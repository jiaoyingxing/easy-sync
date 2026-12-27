import { identityPath } from "./recovery-anchor-v2";
import { projectRemoteIndexV2, type RemoteNodeV2 } from "./remote-index-v2";
import {
  validateEnvelope,
  type FolderAnchorV2,
  type SyncAnchorV2,
  type SyncStateEnvelopeV2,
} from "./state-envelope-v2";
import type {
  LocalFileEntry,
  LocalFolderEntry,
  RemoteFileEntry,
} from "./types";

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

/**
 * Bind path-only file anchors from the previous committed remote snapshot
 * before that snapshot's entries are replaced.
 *
 * A path-only anchor whose remote file is gone cannot be rebound by
 * `convergePathOnlyFileAnchorsV2`: its proof branch needs the remote file at
 * the anchor path, and after a remote deletion there is nothing left to read.
 * The previous committed remote snapshot may still carry the path, version
 * and identity that the anchor's equal-read baseline recorded. When the new
 * snapshot no longer occupies the anchor path, that previous entry is the last
 * safe identity source for a later followed delete's ledger row.
 *
 * This is state-only and uses the same equal-read proof as convergence:
 * - stable-id providers match paths by the folded identity path;
 * - the previous entry must carry the anchor's size and content hash, or its
 *   recorded eTag when no strong hash exists;
 * - the anchor path must be empty in the new snapshot (a replacement at the
 *   path stays for the ordinary planner, never bound here) and the previous
 *   remote identity must no longer be present anywhere in the new snapshot
 *   (a moved live identity keeps the ordinary move rules, never bound here);
 * - the previous path must resolve to exactly one entry and the remote id must
 *   not already belong to another file or folder anchor;
 * - the caller must prove each candidate old id absent by a live by-id read
 *   outside this pure helper; unconfirmed ids fail closed. The incoming
 *   snapshot's folder ids also count as live identities, so an old file id
 *   reused by an unanchored folder cannot be bound;
 * - path-identity providers (WebDAV) never enter this path because the caller
 *   enables the replacement hook only when `providerKeepsStableIdentity()` is
 *   true; the helper only handles stable ids.
 */
interface PathOnlyFileAnchorRemovalCandidateInputV2 {
  anchors: Readonly<Record<string, SyncAnchorV2>>;
  /** Previous committed remote entries, before this snapshot replacement. */
  previousRemoteEntries: readonly RemoteFileEntry[];
  /** Incoming complete remote snapshot entries. */
  nextRemoteEntries: readonly RemoteFileEntry[];
  /** Incoming remote folder paths; a folder at the anchor path is occupied. */
  nextRemoteFolderPaths?: readonly string[];
  /** Incoming remote folder identities; a folder reusing an old file id blocks binding. */
  nextRemoteFolderIds?: readonly string[];
  folderAnchors?: readonly Readonly<Pick<FolderAnchorV2, "remoteId">>[];
}

interface PathOnlyFileAnchorRemovalBindingInputV2
  extends PathOnlyFileAnchorRemovalCandidateInputV2 {
  committedAt: number;
  /** Old remote ids independently proven absent by a live by-id read. Only
   *  these ids may be bound; a missing entry fails closed. */
  confirmedAbsentRemoteIds: ReadonlySet<string>;
}

interface PathOnlyFileAnchorRemovalBindingResultV2 {
  status: "changed" | "unchanged";
  anchors: Readonly<Record<string, SyncAnchorV2>>;
  bound: number;
}

/** List the old identities that could be bound, so the caller can do the
 *  provider-side live check for only those ids. This applies every pure guard
 *  except the live proof; binding still fails closed until the caller passes
 *  the proven-absent ids back. */
export function collectPathOnlyFileAnchorRemovalCandidatesV2(
  input: PathOnlyFileAnchorRemovalCandidateInputV2,
): Array<{ anchorId: string; remoteId: string }> {
  return findPathOnlyFileAnchorRemovalCandidatesV2(input).map(
    ({ anchor, remote }) => ({
      anchorId: anchor.anchorId,
      remoteId: remote.driveId,
    }),
  );
}

export function bindPathOnlyFileAnchorsFromRemovedRemoteV2(
  input: PathOnlyFileAnchorRemovalBindingInputV2,
): PathOnlyFileAnchorRemovalBindingResultV2 {
  const nextAnchors: Record<string, SyncAnchorV2> = { ...input.anchors };
  let bound = 0;
  for (const { anchor, remote } of findPathOnlyFileAnchorRemovalCandidatesV2(input)) {
    if (!input.confirmedAbsentRemoteIds.has(remote.driveId)) continue;
    nextAnchors[anchor.anchorId] = {
      ...anchor,
      remoteId: remote.driveId,
      ...(remote.eTag ? { remoteETag: remote.eTag } : {}),
      ...(remote.cTag ? { remoteCTag: remote.cTag } : {}),
      confirmedAt: input.committedAt,
      confirmedBy: "equal-read",
    };
    bound++;
  }
  return bound === 0
    ? { status: "unchanged", anchors: input.anchors, bound: 0 }
    : { status: "changed", anchors: nextAnchors, bound };
}

interface PathOnlyFileAnchorRemovalCandidateV2 {
  anchor: SyncAnchorV2;
  remote: RemoteFileEntry;
}

function findPathOnlyFileAnchorRemovalCandidatesV2(
  input: PathOnlyFileAnchorRemovalCandidateInputV2,
): PathOnlyFileAnchorRemovalCandidateV2[] {
  const previousByIdentity = new Map<string, RemoteFileEntry[]>();
  for (const entry of input.previousRemoteEntries) {
    const key = identityPath(entry.path);
    const entries = previousByIdentity.get(key) ?? [];
    entries.push(entry);
    previousByIdentity.set(key, entries);
  }
  const occupiedPathKeys = new Set<string>([
    ...input.nextRemoteEntries.map((entry) => identityPath(entry.path)),
    ...(input.nextRemoteFolderPaths ?? []).map((path) => identityPath(path)),
  ]);
  const nextRemoteIds = new Set(
    [
      ...input.nextRemoteEntries.map((entry) => entry.driveId),
      ...(input.nextRemoteFolderIds ?? []),
    ],
  );
  const claimedRemoteIds = new Set<string>();
  for (const anchor of Object.values(input.anchors)) {
    if (anchor.remoteId) claimedRemoteIds.add(anchor.remoteId);
  }
  for (const folder of input.folderAnchors ?? []) {
    claimedRemoteIds.add(folder.remoteId);
  }

  const found: PathOnlyFileAnchorRemovalCandidateV2[] = [];
  const candidates = Object.values(input.anchors)
    .filter((anchor) => !anchor.remoteId)
    .sort((left, right) => left.anchorId.localeCompare(right.anchorId));
  for (const anchor of candidates) {
    const pathKey = identityPath(anchor.lastPath);
    if (occupiedPathKeys.has(pathKey)) continue;
    const previous = previousByIdentity.get(pathKey) ?? [];
    // Two old entries at one folded path cannot prove one identity; leave it.
    if (previous.length !== 1) continue;
    const remote = previous[0];
    if (
      !remote.driveId
      || nextRemoteIds.has(remote.driveId)
      || claimedRemoteIds.has(remote.driveId)
      || !remoteSnapshotEntryMatchesAnchor(remote, anchor)
    ) continue;
    claimedRemoteIds.add(remote.driveId);
    found.push({ anchor, remote });
  }
  return found;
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

/** The previous committed snapshot has the same strong-version proof. */
function remoteSnapshotEntryMatchesAnchor(
  remote: RemoteFileEntry,
  anchor: SyncAnchorV2,
): boolean {
  if (remote.size !== anchor.size) return false;
  if (remote.sha256Hash !== undefined) {
    return remote.sha256Hash.toLowerCase()
      === anchor.contentHash.toLowerCase();
  }
  return anchor.remoteETag !== undefined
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
