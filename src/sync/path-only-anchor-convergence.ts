import { identityPath } from "./recovery-anchor-v2";
import { projectRemoteIndexV2, type RemoteNodeV2 } from "./remote-index-v2";
import {
  validateEnvelope,
  type SyncAnchorV2,
  type SyncStateEnvelopeV2,
} from "./state-envelope-v2";
import type { LocalFileEntry, LocalFolderEntry } from "./types";

/** Facts the state-only convergence needs. The caller has already completed a
 *  local scan and a complete remote identity snapshot; this module never reads
 *  the Vault or the provider. */
interface PathOnlyFileAnchorConvergenceInputV2 {
  envelope: SyncStateEnvelopeV2;
  localFiles: readonly LocalFileEntry[];
  localFolders: readonly LocalFolderEntry[];
  localFolderScanComplete: boolean;
  includeFilePath: (path: string) => boolean;
  /** Stable-id providers (OneDrive) address one namespace slot regardless of
   *  case; path-identity providers (WebDAV/S3) do not, so their spelling must
   *  match byte-for-byte (NFC). */
  stableRemoteIdentity: boolean;
  committedAt: number;
}

type PathOnlyFileAnchorConvergenceRejectionV2 =
  | "local-folder-scan-incomplete"
  | "remote-index-incomplete"
  | "local-identity-conflict";

type PathOnlyFileAnchorConvergenceV2 =
  | {
      status: "converged";
      rebound: number;
      retired: number;
      envelope: SyncStateEnvelopeV2;
    }
  | { status: "unchanged"; envelope: SyncStateEnvelopeV2 }
  | { status: "rejected"; reason: PathOnlyFileAnchorConvergenceRejectionV2 };

/**
 * Finish the equal-read binding of file anchors that never received a remote
 * identity. V1→V2 migration and the legacy base controller can leave an anchor
 * with only its path, size, hash and remote eTag; ordinary base upserts then
 * keep that shape because the file is unchanged on both sides.
 *
 * The convergence is state-only and handles exactly two provable facts:
 * - the remote file at the anchor's own path still carries the recorded size
 *   and content hash (or, without a hash, the recorded eTag): bind its remote
 *   id, the same equal-read contract a base upsert uses. Stable-id providers
 *   match the path by identity (case-folding the OneDrive namespace);
 *   path-identity providers require the NFC spelling to match exactly;
 * - neither a local file nor a local folder nor any remote node exists at the
 *   path: retire the dead record.
 *
 * Anything else stays untouched for the ordinary planner or the manual
 * folder-resolution exit. The local side is deliberately not part of the
 * rebind proof: the file may already have moved with its folder, while the
 * remote object is still at the anchored path; binding the identity is what
 * lets the folder move and its receipt proceed.
 */
export function convergePathOnlyFileAnchorsV2(
  input: PathOnlyFileAnchorConvergenceInputV2,
): PathOnlyFileAnchorConvergenceV2 {
  validateEnvelope(input.envelope);
  if (!input.localFolderScanComplete) {
    return { status: "rejected", reason: "local-folder-scan-incomplete" };
  }
  if (input.envelope.remoteIndex.complete !== true) {
    return { status: "rejected", reason: "remote-index-incomplete" };
  }

  const pathById = projectRemoteIndexV2(input.envelope.remoteIndex);
  const remoteByIdentity = new Map<
    string,
    { id: string; path: string; node: RemoteNodeV2 }
  >();
  const ambiguousRemotePaths = new Set<string>();
  for (const [id, path] of pathById) {
    const node = input.envelope.remoteIndex.itemsById[id];
    if (!node) continue;
    const key = identityPath(path);
    if (remoteByIdentity.has(key)) {
      ambiguousRemotePaths.add(key);
      continue;
    }
    remoteByIdentity.set(key, { id, path, node });
  }

  const localFilesByIdentity = new Map<string, LocalFileEntry>();
  for (const file of input.localFiles) {
    if (!input.includeFilePath(file.path)) continue;
    const key = identityPath(file.path);
    const previous = localFilesByIdentity.get(key);
    if (previous && previous.path !== file.path) {
      return { status: "rejected", reason: "local-identity-conflict" };
    }
    localFilesByIdentity.set(key, file);
  }
  const localFolderIdentities = new Set(
    input.localFolders.map((folder) => identityPath(folder.path)),
  );

  const claimedRemoteIds = new Set<string>();
  for (const anchor of Object.values(input.envelope.anchors.byAnchorId)) {
    if (anchor.remoteId) claimedRemoteIds.add(anchor.remoteId);
  }
  for (
    const anchor of Object.values(
      input.envelope.folderAnchors?.byAnchorId ?? {},
    )
  ) {
    claimedRemoteIds.add(anchor.remoteId);
  }

  const nextAnchors: Record<string, SyncAnchorV2> = {
    ...input.envelope.anchors.byAnchorId,
  };
  let rebound = 0;
  let retired = 0;
  const candidates = Object.values(input.envelope.anchors.byAnchorId)
    .filter((anchor) => !anchor.remoteId && input.includeFilePath(anchor.lastPath))
    .sort((left, right) => left.anchorId.localeCompare(right.anchorId));

  for (const anchor of candidates) {
    const key = identityPath(anchor.lastPath);
    if (ambiguousRemotePaths.has(key)) continue;
    const remote = remoteByIdentity.get(key);
    const localFile = localFilesByIdentity.get(key);
    const localFolderExists = localFolderIdentities.has(key);

    if (
      remote
      && remote.node.kind === "file"
      && remotePathMatchesAnchor(
        remote.path,
        anchor.lastPath,
        input.stableRemoteIdentity,
      )
      && !claimedRemoteIds.has(remote.id)
      && remoteFileMatchesAnchor(remote.node, anchor)
    ) {
      nextAnchors[anchor.anchorId] = {
        ...anchor,
        remoteId: remote.id,
        ...(remote.node.eTag !== undefined
          ? { remoteETag: remote.node.eTag }
          : {}),
        ...(remote.node.cTag !== undefined
          ? { remoteCTag: remote.node.cTag }
          : {}),
        confirmedAt: input.committedAt,
        confirmedBy: "equal-read",
      };
      claimedRemoteIds.add(remote.id);
      rebound++;
      continue;
    }

    if (!localFile && !localFolderExists && !remote) {
      delete nextAnchors[anchor.anchorId];
      retired++;
    }
  }

  if (rebound === 0 && retired === 0) {
    return { status: "unchanged", envelope: input.envelope };
  }

  const envelope: SyncStateEnvelopeV2 = {
    ...input.envelope,
    meta: {
      ...input.envelope.meta,
      commitSeq: input.envelope.meta.commitSeq + 1,
      committedAt: input.committedAt,
    },
    anchors: {
      schemaVersion: 2,
      byAnchorId: sortRecord(nextAnchors),
    },
  };
  validateEnvelope(envelope);
  return { status: "converged", rebound, retired, envelope };
}

/** Equal-read version proof for a base anchor: a content hash when the
 *  provider exposes one, otherwise the last recorded remote eTag. */
function remoteFileMatchesAnchor(
  remote: RemoteNodeV2,
  anchor: SyncAnchorV2,
): boolean {
  if (remote.size !== undefined && remote.size !== anchor.size) return false;
  if (remote.contentHash !== undefined) {
    return remote.contentHash.toLowerCase()
      === anchor.contentHash.toLowerCase();
  }
  return remote.eTag !== undefined
    && anchor.remoteETag !== undefined
    && remote.eTag === anchor.remoteETag;
}

function remotePathMatchesAnchor(
  remotePath: string,
  anchorPath: string,
  stableRemoteIdentity: boolean,
): boolean {
  return stableRemoteIdentity
    ? identityPath(remotePath) === identityPath(anchorPath)
    : nfcPath(remotePath) === nfcPath(anchorPath);
}

function nfcPath(path: string): string {
  return path.normalize("NFC");
}

function sortRecord<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(
    Object.entries(record).sort(([left], [right]) => left.localeCompare(right)),
  );
}
