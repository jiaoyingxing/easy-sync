import { canonicalPlannerStateFromEnvelopeV2 } from "./canonical-planner-state-v2";
import type { CanonicalPlannerStateV2 } from "./canonical-planner-state-v2";
import {
  buildFolderMergeProfileV2,
  type FolderMergeRemoteEntryV2,
} from "./folder-merge-profile";
import { planFolderStateV2 } from "./folder-state-v2";
import { identityPath } from "./recovery-anchor-v2";
import type { RemoteNodeV2 } from "./remote-index-v2";
import type { SyncStateEnvelopeV2 } from "./state-envelope-v2";
import type {
  LocalFileEntry,
  LocalFolderEntry,
  LocalFolderMoveHintV1,
  LocalFolderDeleteHintV1,
  RemoteFolderEntry,
  SyncScope,
} from "./types";

/**
 * Facts the user can check before answering "are these the same folder?".
 * Counts only cover the syncable subtree (the same include/preserve predicates
 * the planner uses), are recursive, and exclude the target folder itself.
 */
interface SharedFolderIdentitySummaryV1 {
  localFiles: number;
  localFolders: number;
  remoteFiles: number;
  remoteFolders: number;
  /** Facts the confirmation dialog shows to explain why it asks. */
  merge: {
    /** Same relative path, same size, both strong hashes equal. */
    sameContentFiles: number;
    /** Same path but different content, type mismatch, or no strong hash. */
    needsReviewFiles: number;
    /** Files that exist only locally. */
    localOnlyFiles: number;
    /** Files that exist only in the cloud and are not released. */
    remoteOnlyFiles: number;
    /** One-sided files that would be uploaded or downloaded. */
    transferFiles: number;
    /** Bytes represented by `transferFiles` only. */
    transferBytes: number;
    /** Remote-only files intentionally kept cloud-only. */
    releasedRemoteOnlyFiles: number;
  };
}

export interface SharedFolderIdentityResolutionSnapshotV1 {
  version: 1;
  revision: string;
  path: string;
  scope: SyncScope;
  sourceCommitSeq: number;
  folders: RemoteFolderEntry[];
  summary: SharedFolderIdentitySummaryV1;
}

/**
 * Outcome of one review attempt. `name-mismatch` is the one unavailable cause
 * the user can act on: the planner matched the pair by identity (letter case
 * and Unicode form do not matter there), so the same-name pair keeps being
 * reported while this entry can never confirm it — renaming one side to match
 * the other exactly is the only way out.
 */
type SharedFolderIdentityResolutionOutcomeV1 =
  | { status: "ready"; snapshot: SharedFolderIdentityResolutionSnapshotV1 }
  | { status: "name-mismatch"; path: string }
  | { status: "unavailable" };

interface SharedFolderIdentityResolutionFactsV1 {
  envelope: SyncStateEnvelopeV2;
  localFiles: readonly LocalFileEntry[];
  localFolders: readonly LocalFolderEntry[];
  localFolderScanComplete: boolean;
  localMoveHints?: readonly LocalFolderMoveHintV1[];
  localFolderDeleteHints?: readonly LocalFolderDeleteHintV1[];
  includeFilePath?: (path: string) => boolean;
  includeFolderPath?: (path: string) => boolean;
  preserveFolderPath?: (path: string) => boolean;
  /** The same review gate the production planner used to produce the row.
   *  A no-descendant same-path pair is only a shared-folder question when the
   *  live plan had this flag on; re-planning without it turns the row into an
   *  ordinary mirror-delete and the entry can never open. */
  allowSamePathSharedFolderReview?: boolean;
  /** A remote-only file this device intentionally keeps cloud-only. */
  isReleasedRemoteFile?: (entry: FolderMergeRemoteEntryV2) => boolean;
}

/**
 * Freeze the exact local/remote folder chain shown to the user before an
 * explicit identity confirmation. Same paths alone never call this function:
 * the production folder planner must still report the selected path as an
 * unanchored shared folder under the current complete facts.
 */
export function buildSharedFolderIdentityResolutionSnapshotV1(
  path: string,
  facts: SharedFolderIdentityResolutionFactsV1,
): SharedFolderIdentityResolutionOutcomeV1 {
  if (!facts.localFolderScanComplete) return { status: "unavailable" };

  const state = canonicalPlannerStateFromEnvelopeV2(facts.envelope);
  const plan = planFolderStateV2({
    envelope: facts.envelope,
    localFiles: facts.localFiles,
    localFolders: facts.localFolders,
    localFolderScanComplete: facts.localFolderScanComplete,
    localMoveHints: facts.localMoveHints,
    localFolderDeleteHints: facts.localFolderDeleteHints,
    includeFilePath: facts.includeFilePath,
    includeFolderPath: facts.includeFolderPath,
    preserveFolderPath: facts.preserveFolderPath,
    allowSamePathSharedFolderReview:
      facts.allowSamePathSharedFolderReview === true,
  });
  if (plan.status !== "planned") return { status: "unavailable" };

  const selected = plan.items.find((item) =>
    item.type === "conflict"
      && item.path === path
      && item.reason === "unanchored-shared-folder",
  );
  if (!selected?.remoteId) return { status: "unavailable" };

  const localFolderPaths = new Set(
    facts.localFolders.map((folder) => folder.path),
  );
  const folders: RemoteFolderEntry[] = [];
  for (const item of plan.items
    .filter((candidate) =>
      candidate.type === "conflict"
        && candidate.reason === "unanchored-shared-folder"
        && isSameOrAncestorPath(candidate.path, path),
    )
    .sort((left, right) =>
      pathDepth(left.path) - pathDepth(right.path)
        || left.path.localeCompare(right.path),
    )) {
    if (!item.remoteId || !localFolderPaths.has(item.path)) {
      return { status: "unavailable" };
    }
    const remote = state.remoteNodeById.get(item.remoteId);
    const remotePath = state.remotePathById.get(item.remoteId);
    if (remote?.kind !== "folder" || remotePath === undefined) {
      return { status: "unavailable" };
    }
    if (remotePath !== item.path) {
      return identityPath(remotePath) === identityPath(item.path)
        ? { status: "name-mismatch", path: item.path }
        : { status: "unavailable" };
    }
    if (!remote.eTag) return { status: "unavailable" };
    folders.push({
      path: item.path,
      driveId: remote.id,
      parentId: remote.parentId,
      name: remote.name,
      eTag: remote.eTag,
      ...(remote.cTag ? { cTag: remote.cTag } : {}),
    });
  }
  if (
    folders.length === 0
    || folders[folders.length - 1]?.path !== path
  ) return { status: "unavailable" };

  const summary = summarizeIdentityFacts(path, facts, state);
  const snapshot = {
    version: 1 as const,
    path,
    scope: { ...state.scope },
    sourceCommitSeq: state.meta.commitSeq,
    folders,
    summary,
  };
  return {
    status: "ready",
    snapshot: {
      ...snapshot,
      revision: JSON.stringify({
        lifecycleEpoch: state.meta.lifecycleEpoch,
        ...snapshot,
      }),
    },
  };
}

/**
 * Count the facts that let the user judge whether the same-name pair is one
 * folder. The merge profile owns the content comparison (strong hash equality,
 * missing evidence as a review item, one-sided transfers and released files) so
 * the dialog and the planner cannot drift apart.
 */
function summarizeIdentityFacts(
  path: string,
  facts: SharedFolderIdentityResolutionFactsV1,
  state: CanonicalPlannerStateV2,
): SharedFolderIdentitySummaryV1 {
  const root = path.replace(/\/+$/, "");
  const includeFile = facts.includeFilePath ?? (() => true);
  const includeFolder = facts.includeFolderPath ?? (() => true);
  const preserveFolder = facts.preserveFolderPath ?? (() => false);

  const localFilesByRelativePath = new Map<string, LocalFileEntry>();
  for (const file of facts.localFiles) {
    if (!isDescendantPath(file.path, root) || !includeFile(file.path)) continue;
    localFilesByRelativePath.set(relativeChildPath(file.path, root), file);
  }
  const remoteFilesByRelativePath = new Map<string, RemoteNodeV2>();
  const remoteEntries: FolderMergeRemoteEntryV2[] = [];
  for (const node of state.remoteNodes) {
    if (node.kind !== "file") continue;
    const remotePath = state.remotePathById.get(node.id);
    if (!remotePath) continue;
    remoteEntries.push({ id: node.id, path: remotePath, node });
    if (!isDescendantPath(remotePath, root) || !includeFile(remotePath)) continue;
    remoteFilesByRelativePath.set(relativeChildPath(remotePath, root), node);
  }

  let localFolders = 0;
  for (const folder of facts.localFolders) {
    if (!isDescendantPath(folder.path, root)) continue;
    if (!includeFolder(folder.path) || preserveFolder(folder.path)) continue;
    localFolders++;
  }
  let remoteFolders = 0;
  for (const node of state.remoteNodes) {
    if (node.kind !== "folder") continue;
    const remotePath = state.remotePathById.get(node.id);
    if (!remotePath || !isDescendantPath(remotePath, root)) continue;
    if (!includeFolder(remotePath) || preserveFolder(remotePath)) continue;
    remoteFolders++;
  }

  const profile = buildFolderMergeProfileV2({
    localRootPath: root,
    remoteRootPath: root,
    localFiles: facts.localFiles,
    localFolders: facts.localFolders,
    remoteEntries,
    ...(facts.includeFilePath
      ? { includeFilePath: facts.includeFilePath }
      : {}),
    ...(facts.includeFolderPath
      ? { includeFolderPath: facts.includeFolderPath }
      : {}),
    ...(facts.isReleasedRemoteFile
      ? { isReleasedRemoteFile: facts.isReleasedRemoteFile }
      : {}),
  });

  return {
    localFiles: localFilesByRelativePath.size,
    localFolders,
    remoteFiles: remoteFilesByRelativePath.size,
    remoteFolders,
    merge: {
      sameContentFiles: profile.identicalFiles.length,
      needsReviewFiles: profile.conflicts,
      localOnlyFiles: profile.localOnlyFiles,
      remoteOnlyFiles: profile.remoteOnlyFiles,
      transferFiles: profile.transferFiles,
      transferBytes: profile.oneSidedBytes,
      releasedRemoteOnlyFiles: profile.releasedRemoteOnlyFiles,
    },
  };
}

function isDescendantPath(candidate: string, root: string): boolean {
  return candidate.startsWith(`${root}/`);
}

function relativeChildPath(candidate: string, root: string): string {
  return candidate.slice(root.length + 1);
}

function isSameOrAncestorPath(candidate: string, path: string): boolean {
  return candidate === path || path.startsWith(`${candidate}/`);
}

function pathDepth(path: string): number {
  return path.split("/").filter(Boolean).length;
}
