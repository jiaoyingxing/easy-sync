import { advanceAncestorHistoryV2 } from "./ancestor-history-v2";
import {
  buildFolderMergeProfileV2,
  FOLDER_MERGE_MAX_CONFLICTS,
  type FolderMergeProfileV2,
  type FolderMergeRemoteEntryV2,
} from "./folder-merge-profile";
import { identityPath } from "./recovery-anchor-v2";
import {
  projectRemoteIndexV2,
  type RemoteNodeV2,
} from "./remote-index-v2";
import {
  validateEnvelope,
  type FolderAnchorV2,
  type SyncAnchorV2,
  type SyncStateEnvelopeV2,
} from "./state-envelope-v2";
import type { LocalFileEntry, LocalFolderEntry } from "./types";

/**
 * Backward-compatible name for the merge profile's same-path conflict boundary.
 * The real boundary now lives in `folder-merge-profile.ts` and also counts
 * one-sided transfers and bytes.
 */
export const SAME_PATH_FOLDER_FUSE_MAX_CONFLICTS = FOLDER_MERGE_MAX_CONFLICTS;

type SamePathFolderFusionResultV2 =
  | {
      status: "changed";
      envelope: SyncStateEnvelopeV2;
      fused: number;
    }
  | { status: "unchanged"; envelope: SyncStateEnvelopeV2 }
  | {
      status: "rejected";
      reason:
        | "local-folder-scan-incomplete"
        | "remote-index-incomplete"
        | "local-identity-conflict"
        | "remote-identity-conflict";
    };

interface SamePathFolderFusionInputV2 {
  envelope: SyncStateEnvelopeV2;
  localFiles: readonly LocalFileEntry[];
  localFolders: readonly LocalFolderEntry[];
  localFolderScanComplete: boolean;
  includeFilePath: (path: string) => boolean;
  includeFolderPath: (path: string) => boolean;
  preserveFolderPath?: (path: string) => boolean;
  /** Test/experiment overrides; production uses the profile defaults. */
  maxConflicts?: number;
  maxTransfers?: number;
  maxBytes?: number;
  /**
   * A remote-only file this device intentionally keeps cloud-only. The
   * executor must treat an unreadable release-record family as "released"
   * rather than "not released", so a merge never silently re-downloads it.
   */
  isReleasedRemoteFile?: (entry: FolderMergeRemoteEntryV2) => boolean;
  committedAt: number;
}

interface FusionCandidateV2 {
  /** Local folder path (may differ from the cloud spelling by case/NFC). */
  path: string;
  remoteId: string;
  /** Cloud spelling; the adopted folder anchor records this path. */
  remotePath: string;
  remoteNode: RemoteNodeV2;
  profile: FolderMergeProfileV2;
}

/**
 * Fuse a local folder with the live cloud folder at the same identity path when
 * the committed folder anchor is provably dead. This is the "same path and name
 * = same folder" rule: the old lineage is retired, the live cloud folder becomes
 * the folder identity, identical files get a fresh common base, and the ordinary
 * planner handles uploads, downloads and the remaining file conflicts.
 *
 * The merge profile decides whether the pair may be adopted automatically:
 * one empty side, some identical evidence, and a bounded workload. A pair with
 * files on both sides but no identical file, more than the conflict boundary,
 * or an over-budget transfer is left unchanged so the planner can emit the
 * existing shared-folder confirmation.
 *
 * The function is state-only. It never reads or writes file content and never
 * deletes a folder on either side. It refuses to run when:
 * - the local/remote observation is incomplete;
 * - there is no stale anchor (missing-mapping derivation owns the no-anchor
 *   shape), the live folder is already the anchor, or the old remote id moved
 *   elsewhere;
 * - the live folder's parent identity changed (a real move, not a write-off);
 * - a live descendant anchor points outside the live same-path folder;
 * - the merge profile asks first.
 *
 * Stable-id providers only; the executor gates this pass.
 */
export function convergeSamePathFolderFusionsV2(
  input: SamePathFolderFusionInputV2,
): SamePathFolderFusionResultV2 {
  if (!input.localFolderScanComplete) {
    return { status: "rejected", reason: "local-folder-scan-incomplete" };
  }
  if (input.envelope.remoteIndex.complete !== true) {
    return { status: "rejected", reason: "remote-index-incomplete" };
  }
  validateEnvelope(input.envelope);
  if (!input.envelope.folderAnchors) {
    return { status: "unchanged", envelope: input.envelope };
  }

  const pathById = projectRemoteIndexV2(input.envelope.remoteIndex);
  const remoteFoldersByIdentity = new Map<
    string,
    { id: string; path: string; node: RemoteNodeV2 }
  >();
  const remotePathsByIdentity = new Map<string, string>();
  const remoteEntries: FolderMergeRemoteEntryV2[] = [];
  for (const [id, path] of pathById) {
    const node = input.envelope.remoteIndex.itemsById[id];
    if (!node) continue;
    const key = identityPath(path);
    const previous = remotePathsByIdentity.get(key);
    if (previous !== undefined && previous !== path) {
      return { status: "rejected", reason: "remote-identity-conflict" };
    }
    remotePathsByIdentity.set(key, path);
    remoteEntries.push({ id, path, node });
    if (node.kind === "folder") {
      remoteFoldersByIdentity.set(key, { id, path, node });
    }
  }
  const localFoldersByIdentity = new Map<string, LocalFolderEntry>();
  for (const folder of input.localFolders) {
    const key = identityPath(folder.path);
    if (localFoldersByIdentity.has(key)) {
      return { status: "rejected", reason: "local-identity-conflict" };
    }
    localFoldersByIdentity.set(key, folder);
  }
  const localFilesByIdentity = new Map<string, LocalFileEntry>();
  for (const file of input.localFiles) {
    const key = identityPath(file.path);
    if (localFilesByIdentity.has(key) || localFoldersByIdentity.has(key)) {
      return { status: "rejected", reason: "local-identity-conflict" };
    }
    localFilesByIdentity.set(key, file);
  }

  const folderAnchors = Object.values(input.envelope.folderAnchors.byAnchorId);
  const fileAnchors = Object.values(input.envelope.anchors.byAnchorId);
  const candidates: FusionCandidateV2[] = [];
  const preserve = input.preserveFolderPath ?? (() => false);

  // Index the folder anchors once. Scanning them per local folder re-folded
  // every anchor path (NFC + locale lower-case), which made this pass quadratic
  // in folder count and dominated zero-change rounds on large CJK vaults
  // (issue #39 / F51). Buckets stay arrays so the defensive "exactly one anchor
  // at this identity" rule is unchanged even if validation ever loosens.
  const folderAnchorsByIdentity = new Map<string, FolderAnchorV2[]>();
  const anchoredFolderRemoteIds = new Set<string>();
  for (const anchor of folderAnchors) {
    const identity = identityPath(anchor.lastPath);
    const bucket = folderAnchorsByIdentity.get(identity);
    if (bucket) bucket.push(anchor);
    else folderAnchorsByIdentity.set(identity, [anchor]);
    anchoredFolderRemoteIds.add(anchor.remoteId);
  }

  // Identity keys are already computed for the conflict check above; iterate
  // that map so every local folder path is folded once per pass.
  for (const [key, localFolder] of localFoldersByIdentity) {
    const path = localFolder.path;
    if (!input.includeFolderPath(path) || preserve(path)) continue;
    const remote = remoteFoldersByIdentity.get(key);
    if (!remote) continue;
    if (!input.includeFolderPath(remote.path) || preserve(remote.path)) {
      continue;
    }
    const anchorsAtPath = folderAnchorsByIdentity.get(key);
    if (!anchorsAtPath || anchorsAtPath.length !== 1) continue;
    const staleAnchor = anchorsAtPath[0];
    if (staleAnchor.remoteId === remote.id) continue;
    // A live old id at another path is a real move; leave it to the planner.
    if (input.envelope.remoteIndex.itemsById[staleAnchor.remoteId] !== undefined) {
      continue;
    }
    // The live folder must not already be owned by another anchor.
    if (anchoredFolderRemoteIds.has(remote.id)) continue;
    // A changed parent identity is a real move, not a same-path write-off —
    // unless the parent was replaced in place and its live identity is already
    // confirmed at the same path. Whole-tree delete/restore replaces every id,
    // including the parent's; the child still sits at the same path under the
    // same logical parent. Waiting for the parent's own fusion/mapping is only
    // useful when that pass can actually hand the child a confirmed parent.
    if (
      staleAnchor.parentRemoteId !== remote.node.parentId
      && !parentReplacedInPlace({
        staleAnchor,
        liveParentId: remote.node.parentId,
        pathById,
        folderAnchors,
        remoteIndex: input.envelope.remoteIndex,
        filesRootId: input.envelope.scope.filesRootId,
      })
    ) continue;
    // Every still-live descendant anchor must already sit inside the live
    // folder; otherwise the old lineage is not wholly contained and fusing
    // would discard a real moved object.
    if (!liveDescendantsStayInside({
      localPath: path,
      liveRemotePath: remote.path,
      folderAnchors,
      fileAnchors,
      pathById,
    })) continue;

    const profile = buildFolderMergeProfileV2({
      localRootPath: path,
      remoteRootPath: remote.path,
      localFiles: input.localFiles,
      localFolders: input.localFolders,
      remoteEntries,
      includeFilePath: input.includeFilePath,
      includeFolderPath: input.includeFolderPath,
      ...(input.isReleasedRemoteFile
        ? { isReleasedRemoteFile: input.isReleasedRemoteFile }
        : {}),
      ...(input.maxConflicts !== undefined
        ? { maxConflicts: input.maxConflicts }
        : {}),
      ...(input.maxTransfers !== undefined
        ? { maxTransfers: input.maxTransfers }
        : {}),
      ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
    });
    if (profile.decision !== "auto") continue;
    // A live file that is already anchored outside this subtree would collide
    // with the fresh equal-read anchor we are about to write.
    if (profile.identicalFiles.some(({ remote: live }) =>
      fileAnchors.some((anchor) =>
        anchor.remoteId === live.id
        && !isAtOrBelowIdentity(anchor.lastPath, path)))) continue;

    candidates.push({
      path,
      remoteId: remote.id,
      remotePath: remote.path,
      remoteNode: remote.node,
      profile,
    });
  }
  if (candidates.length === 0) {
    return { status: "unchanged", envelope: input.envelope };
  }

  // An outer fusion retires the inner folder's anchors; nested candidates are
  // covered by the outer one.
  const roots = candidates.filter((candidate) => !candidates.some((other) =>
    other !== candidate
    && isDescendantIdentity(candidate.path, other.path)));
  roots.sort((left, right) =>
    pathDepth(left.path) - pathDepth(right.path)
    || left.path.localeCompare(right.path));

  const nextCommitSeq = input.envelope.meta.commitSeq + 1;
  const nextFolderAnchors: Record<string, FolderAnchorV2> = {
    ...input.envelope.folderAnchors.byAnchorId,
  };
  const nextFileAnchors: Record<string, SyncAnchorV2> = {
    ...input.envelope.anchors.byAnchorId,
  };
  for (const anchor of folderAnchors) {
    if (roots.some((root) => isAtOrBelowIdentity(anchor.lastPath, root.path))) {
      delete nextFolderAnchors[anchor.anchorId];
    }
  }
  for (const anchor of fileAnchors) {
    if (roots.some((root) => isAtOrBelowIdentity(anchor.lastPath, root.path))) {
      delete nextFileAnchors[anchor.anchorId];
    }
  }
  for (const root of roots) {
    const anchorId = `folder:${root.remoteId}`;
    if (nextFolderAnchors[anchorId]) continue;
    nextFolderAnchors[anchorId] = {
      anchorId,
      remoteId: root.remoteId,
      lastPath: root.remotePath,
      parentRemoteId: root.remoteNode.parentId,
      ...(root.remoteNode.eTag !== undefined
        ? { remoteETag: root.remoteNode.eTag }
        : {}),
      confirmedGeneration: nextCommitSeq,
      confirmedAt: input.committedAt,
    };
    for (const pair of root.profile.identicalFiles) {
      const anchorId = `file:${pair.remote.id}`;
      if (nextFileAnchors[anchorId]) continue;
      const contentHash = pair.remote.node.contentHash!;
      const prior = fileAnchors.find((anchor) =>
        anchor.remoteId === pair.remote.id)
        ?? fileAnchors.find((anchor) =>
          anchor.lastPath === pair.local.path
          || anchor.lastPath === pair.remote.path);
      const previousAncestorHashes = advanceAncestorHistoryV2(
        prior,
        contentHash,
        input.committedAt,
      );
      nextFileAnchors[anchorId] = {
        anchorId,
        remoteId: pair.remote.id,
        // Record the cloud projection, not the local spelling: the folder
        // anchor this file now belongs to records the cloud path, and a
        // later case-only folder move receipt translates every descendant
        // anchored below that source path byte-for-byte (smoke shape:
        // cloud `Notes`, local `NOTES`, fused anchor `Notes`). A local
        // spelling here made the planner read the untouched subtree as
        // `local-rename-evidence-conflict`.
        lastPath: pair.remote.path,
        contentHash,
        size: pair.remote.node.size!,
        ...(pair.remote.node.eTag !== undefined
          ? { remoteETag: pair.remote.node.eTag }
          : {}),
        ...(pair.remote.node.cTag !== undefined
          ? { remoteCTag: pair.remote.node.cTag }
          : {}),
        ...(prior?.contentHash === contentHash && prior.ancestorHash
          ? { ancestorHash: prior.ancestorHash }
          : {}),
        ...(previousAncestorHashes ? { previousAncestorHashes } : {}),
        confirmedAt: input.committedAt,
        confirmedBy: "equal-read",
      };
    }
  }

  const next: SyncStateEnvelopeV2 = {
    ...input.envelope,
    meta: {
      ...input.envelope.meta,
      commitSeq: nextCommitSeq,
      committedAt: input.committedAt,
    },
    anchors: {
      schemaVersion: 2,
      byAnchorId: sortRecord(nextFileAnchors),
    },
    folderAnchors: {
      schemaVersion: 2,
      byAnchorId: sortRecord(nextFolderAnchors),
    },
  };
  validateEnvelope(next);
  return { status: "changed", envelope: next, fused: roots.length };
}

/**
 * Whether a child's recorded parent id was replaced in place by the live
 * parent at the same path.
 *
 * The old id must be gone from the complete index (it did not move
 * elsewhere). For a child at the files root the live parent must be the stable
 * files root. Otherwise the live parent must project to the child's parent
 * path and must already be the confirmed folder identity at that path. An
 * unconfirmed parent keeps the existing "wait for the parent" behaviour.
 */
function parentReplacedInPlace(args: {
  staleAnchor: FolderAnchorV2;
  liveParentId: string;
  pathById: ReadonlyMap<string, string>;
  folderAnchors: readonly FolderAnchorV2[];
  remoteIndex: SyncStateEnvelopeV2["remoteIndex"];
  filesRootId: string;
}): boolean {
  if (
    args.remoteIndex.itemsById[args.staleAnchor.parentRemoteId] !== undefined
  ) {
    return false;
  }
  const parentPath = parentFolderPathOf(args.staleAnchor.lastPath);
  if (parentPath === "") {
    return args.liveParentId === args.filesRootId;
  }
  const liveParentPath = args.pathById.get(args.liveParentId);
  if (
    liveParentPath === undefined
    || identityPath(liveParentPath) !== identityPath(parentPath)
  ) {
    return false;
  }
  const liveParent = args.remoteIndex.itemsById[args.liveParentId];
  if (liveParent?.kind !== "folder") return false;
  return args.folderAnchors.some((anchor) =>
    anchor.remoteId === args.liveParentId
    && identityPath(anchor.lastPath) === identityPath(parentPath));
}

function parentFolderPathOf(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const index = trimmed.lastIndexOf("/");
  return index < 0 ? "" : trimmed.slice(0, index);
}

function liveDescendantsStayInside(args: {
  localPath: string;
  liveRemotePath: string;
  folderAnchors: readonly FolderAnchorV2[];
  fileAnchors: readonly SyncAnchorV2[];
  pathById: ReadonlyMap<string, string>;
}): boolean {
  for (const anchor of args.folderAnchors) {
    if (!isAtOrBelowIdentity(anchor.lastPath, args.localPath)) continue;
    const livePath = args.pathById.get(anchor.remoteId);
    if (livePath !== undefined
      && !isAtOrBelowIdentity(livePath, args.liveRemotePath)) return false;
  }
  for (const anchor of args.fileAnchors) {
    if (!isAtOrBelowIdentity(anchor.lastPath, args.localPath)) continue;
    if (!anchor.remoteId) continue;
    const livePath = args.pathById.get(anchor.remoteId);
    if (livePath !== undefined
      && !isAtOrBelowIdentity(livePath, args.liveRemotePath)) return false;
  }
  return true;
}

function isDescendantIdentity(path: string, root: string): boolean {
  const pathKey = identityPath(path);
  const rootKey = identityPath(root);
  return pathKey !== rootKey && pathKey.startsWith(`${rootKey}/`);
}

function isAtOrBelowIdentity(path: string, root: string): boolean {
  const pathKey = identityPath(path);
  const rootKey = identityPath(root);
  return pathKey === rootKey || pathKey.startsWith(`${rootKey}/`);
}

function pathDepth(path: string): number {
  return path.split("/").length;
}

function sortRecord<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(
    Object.entries(record).sort(([left], [right]) => left.localeCompare(right)),
  );
}
