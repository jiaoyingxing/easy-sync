import { identityPath } from "./recovery-anchor-v2";
import type { RemoteNodeV2 } from "./remote-index-v2";
import type { LocalFileEntry, LocalFolderEntry } from "./types";

/**
 * How many same-relative-path files may differ before a same-path folder merge
 * asks first. This is a product boundary, not a safety gate: the safety gates
 * are complete facts, the caller's identity/parent checks, and "never delete
 * unconfirmed content".
 */
export const FOLDER_MERGE_MAX_CONFLICTS = 5;
/** How many one-sided files may move before a merge asks first. */
const FOLDER_MERGE_MAX_TRANSFERS = 20;
/** How many bytes may move before a merge asks first. */
export const FOLDER_MERGE_MAX_BYTES = 100 * 1024 * 1024;

type FolderMergeAskReasonV2 = "unrelated" | "conflicts" | "workload";

/** One remote node with its committed path. The caller already resolved the
 *  projection; this module never rebuilds or guesses a remote hierarchy. */
export interface FolderMergeRemoteEntryV2 {
  readonly id: string;
  readonly path: string;
  readonly node: RemoteNodeV2;
}

interface FolderMergeProfileInputV2 {
  /** Local root of the pair. The remote root must be identity-equal. */
  readonly localRootPath: string;
  readonly remoteRootPath: string;
  readonly localFiles: readonly LocalFileEntry[];
  readonly localFolders: readonly LocalFolderEntry[];
  readonly remoteEntries: readonly FolderMergeRemoteEntryV2[];
  readonly includeFilePath?: (path: string) => boolean;
  readonly includeFolderPath?: (path: string) => boolean;
  /**
   * A remote-only file that this device intentionally keeps cloud-only
   * ("released"). It is not downloaded by a merge and does not count as a
   * transfer; it also does not make the remote side "active" for the
   * unrelated-folders rule. Same-path conflicts still count.
   */
  readonly isReleasedRemoteFile?: (
    entry: FolderMergeRemoteEntryV2,
  ) => boolean;
  /** Test/experiment overrides; production uses the exported constants. */
  readonly maxConflicts?: number;
  readonly maxTransfers?: number;
  readonly maxBytes?: number;
}

interface FolderMergeIdenticalPairV2 {
  readonly local: LocalFileEntry;
  readonly remote: FolderMergeRemoteEntryV2;
}

/**
 * The result of comparing the two file sets of one same-path folder pair.
 * `auto` means the caller may adopt one folder identity state-only and let the
 * ordinary file planner reconcile the contents. `ask` means the caller must
 * use the existing shared-folder confirmation (or leave the row for it).
 */
export interface FolderMergeProfileV2 {
  readonly decision: "auto" | "ask";
  readonly askReason?: FolderMergeAskReasonV2;
  /** Same relative identity path, same size, both strong hashes equal. */
  readonly identicalFiles: readonly FolderMergeIdenticalPairV2[];
  /** Same path but content differs, type mismatches, or no strong hash. */
  readonly conflicts: number;
  /** Files that exist only locally (upload candidates). */
  readonly localOnlyFiles: number;
  /** Files that exist only in the cloud and are not released (download candidates). */
  readonly remoteOnlyFiles: number;
  /** Remote-only files intentionally kept cloud-only; never downloaded. */
  readonly releasedRemoteOnlyFiles: number;
  readonly localOnlyFolders: number;
  readonly remoteOnlyFolders: number;
  /** One-sided local files plus one-sided remote (non-released) files. */
  readonly transferFiles: number;
  /** Bytes represented by `transferFiles` plus conflict files. */
  readonly transferBytes: number;
  /** Bytes represented by `transferFiles` only (excludes conflicts). */
  readonly oneSidedBytes: number;
  readonly sameCount: number;
  /** Both sides have at least one non-released file. */
  readonly hasBothSideActiveFiles: boolean;
  /** One side has no active files or folders at all. */
  readonly oneSideEmpty: boolean;
  readonly localFileCount: number;
  readonly remoteFileCount: number;
}

interface RelativeEntry<T> {
  readonly key: string;
  readonly entry: T;
}

/**
 * Compare one same-path local/remote folder pair without reading file content.
 * Local hashes come from the scan; remote hashes come from the committed
 * remote index. A file is "identical" only when both strong hashes exist and
 * match. Missing or weak evidence becomes a conflict; the merge never
 * downloads a body just to prove equality.
 *
 * The function is pure and authorizes no mutation. The caller decides whether
 * `auto` may be applied (stable-id provider, complete facts, parent identity,
 * scope-expansion gate) and how to present `ask`.
 */
export function buildFolderMergeProfileV2(
  input: FolderMergeProfileInputV2,
): FolderMergeProfileV2 {
  const includeFile = input.includeFilePath ?? (() => true);
  const includeFolder = input.includeFolderPath ?? (() => true);
  const localFiles = relativeEntries(
    input.localFiles,
    input.localRootPath,
    (file) => includeFile(file.path),
    (file) => identityPath(file.path),
  );
  const localFolders = relativeEntries(
    input.localFolders,
    input.localRootPath,
    (folder) => includeFolder(folder.path),
    (folder) => identityPath(folder.path),
  );
  const remoteGroups = new Map<
    string,
    {
      files: RelativeEntry<FolderMergeRemoteEntryV2>[];
      folders: RelativeEntry<FolderMergeRemoteEntryV2>[];
    }
  >();
  for (const entry of input.remoteEntries) {
    if (!isAtOrBelow(entry.path, input.remoteRootPath)) continue;
    const key = relativeIdentityPath(entry.path, input.remoteRootPath);
    if (key === "") continue;
    const group = remoteGroups.get(key) ?? { files: [], folders: [] };
    if (entry.node.kind === "file") {
      if (includeFile(entry.path)) group.files.push({ key, entry });
    } else if (includeFolder(entry.path)) {
      group.folders.push({ key, entry });
    }
    remoteGroups.set(key, group);
  }

  const localFileByKey = uniqueByKey(localFiles);
  const localFolderByKey = uniqueByKey(localFolders);
  const remoteFileByKey = uniqueByKey(
    [...remoteGroups.values()].flatMap((group) => group.files),
  );
  const remoteFolderByKey = uniqueByKey(
    [...remoteGroups.values()].flatMap((group) => group.folders),
  );

  let conflicts = 0;
  let localOnlyFiles = 0;
  let remoteOnlyFiles = 0;
  let releasedRemoteOnlyFiles = 0;
  let localOnlyFolders = 0;
  let remoteOnlyFolders = 0;
  let transferBytes = 0;
  let oneSidedBytes = 0;
  let localFileCount = 0;
  let remoteActiveFileCount = 0;
  const identicalFiles: FolderMergeIdenticalPairV2[] = [];
  const keys = new Set([
    ...localFileByKey.keys(),
    ...localFolderByKey.keys(),
    ...remoteFileByKey.keys(),
    ...remoteFolderByKey.keys(),
  ]);

  for (const key of keys) {
    const localFile = localFileByKey.get(key);
    const localFolder = localFolderByKey.get(key);
    const remoteFile = remoteFileByKey.get(key);
    const remoteFolder = remoteFolderByKey.get(key);
    if (localFile) localFileCount += 1;

    if (localFile && remoteFile) {
      const remote = remoteFile.entry;
      if (isIdenticalFile(localFile.entry, remote.node)) {
        identicalFiles.push({ local: localFile.entry, remote });
      } else {
        conflicts += 1;
        transferBytes += Math.max(
          finiteSize(localFile.entry.size),
          finiteSize(remote.node.size),
        );
      }
      if (!isReleasedRemoteFile(remote, input.isReleasedRemoteFile)) {
        remoteActiveFileCount += 1;
      } else {
        // A local file at a released path means the release record is stale;
        // the same-path comparison above already owns the conflict.
        remoteActiveFileCount += 1;
      }
      continue;
    }
    if (localFile && remoteFolder) {
      conflicts += 1;
      transferBytes += finiteSize(localFile.entry.size);
      continue;
    }
    if (localFolder && remoteFile) {
      conflicts += 1;
      transferBytes += finiteSize(remoteFile.entry.node.size);
      if (!isReleasedRemoteFile(remoteFile.entry, input.isReleasedRemoteFile)) {
        remoteActiveFileCount += 1;
      }
      continue;
    }
    if (localFolder && remoteFolder) continue;

    if (localFile) {
      localOnlyFiles += 1;
      transferBytes += finiteSize(localFile.entry.size);
      oneSidedBytes += finiteSize(localFile.entry.size);
      continue;
    }
    if (remoteFile) {
      if (isReleasedRemoteFile(remoteFile.entry, input.isReleasedRemoteFile)) {
        releasedRemoteOnlyFiles += 1;
      } else {
        remoteOnlyFiles += 1;
        remoteActiveFileCount += 1;
        transferBytes += finiteSize(remoteFile.entry.node.size);
        oneSidedBytes += finiteSize(remoteFile.entry.node.size);
      }
      continue;
    }
    if (localFolder) {
      localOnlyFolders += 1;
      continue;
    }
    if (remoteFolder) remoteOnlyFolders += 1;
  }

  const transferFiles = localOnlyFiles + remoteOnlyFiles;
  const hasBothSideActiveFiles = localFileCount > 0 && remoteActiveFileCount > 0;
  const localEntryCount = localFileCount + localFolderByKey.size;
  const remoteEntryCount = remoteActiveFileCount + remoteFolderByKey.size;
  const oneSideEmpty = localEntryCount === 0 || remoteEntryCount === 0;
  const askReason = resolveAskReason({
    oneSideEmpty,
    hasBothSideActiveFiles,
    sameCount: identicalFiles.length,
    conflicts,
    transferFiles,
    transferBytes,
    maxConflicts: input.maxConflicts ?? FOLDER_MERGE_MAX_CONFLICTS,
    maxTransfers: input.maxTransfers ?? FOLDER_MERGE_MAX_TRANSFERS,
    maxBytes: input.maxBytes ?? FOLDER_MERGE_MAX_BYTES,
  });
  return {
    decision: askReason === undefined ? "auto" : "ask",
    ...(askReason !== undefined ? { askReason } : {}),
    identicalFiles,
    conflicts,
    localOnlyFiles,
    remoteOnlyFiles,
    releasedRemoteOnlyFiles,
    localOnlyFolders,
    remoteOnlyFolders,
    transferFiles,
    transferBytes,
    oneSidedBytes,
    sameCount: identicalFiles.length,
    hasBothSideActiveFiles,
    oneSideEmpty,
    localFileCount,
    remoteFileCount: remoteActiveFileCount,
  };
}

function resolveAskReason(input: {
  oneSideEmpty: boolean;
  hasBothSideActiveFiles: boolean;
  sameCount: number;
  conflicts: number;
  transferFiles: number;
  transferBytes: number;
  maxConflicts: number;
  maxTransfers: number;
  maxBytes: number;
}): FolderMergeAskReasonV2 | undefined {
  if (input.oneSideEmpty) return undefined;
  // Zero shared files while both sides have files is the strongest signal for
  // "two unrelated folders that happen to share a name"; ask even when there
  // is no same-path collision.
  if (input.hasBothSideActiveFiles && input.sameCount === 0) return "unrelated";
  if (input.conflicts > input.maxConflicts) return "conflicts";
  if (
    input.transferFiles > input.maxTransfers
    || input.transferBytes > input.maxBytes
  ) return "workload";
  return undefined;
}

function isIdenticalFile(
  local: LocalFileEntry,
  remote: RemoteNodeV2,
): boolean {
  if (remote.kind !== "file") return false;
  if (!Number.isFinite(local.size) || !Number.isFinite(remote.size)) return false;
  if (local.size !== remote.size) return false;
  if (!local.hash || !remote.contentHash) return false;
  return local.hash.toLowerCase() === remote.contentHash.toLowerCase();
}

function isReleasedRemoteFile(
  entry: FolderMergeRemoteEntryV2,
  predicate:
    | ((entry: FolderMergeRemoteEntryV2) => boolean)
    | undefined,
): boolean {
  return entry.node.kind === "file" && predicate?.(entry) === true;
}

function finiteSize(size: number | undefined): number {
  return typeof size === "number" && Number.isFinite(size) && size > 0
    ? size
    : 0;
}

function relativeEntries<T>(
  entries: readonly T[],
  root: string,
  include: (entry: T) => boolean,
  pathOf: (entry: T) => string | undefined,
): RelativeEntry<T>[] {
  const result: RelativeEntry<T>[] = [];
  for (const entry of entries) {
    const path = pathOf(entry);
    if (path === undefined || !isAtOrBelow(path, root)) continue;
    const key = relativeIdentityPath(path, root);
    if (key === "") continue;
    if (!include(entry)) continue;
    result.push({ key, entry });
  }
  return result;
}

function uniqueByKey<T>(
  entries: readonly RelativeEntry<T>[],
): Map<string, RelativeEntry<T>> {
  const result = new Map<string, RelativeEntry<T>>();
  for (const entry of entries) {
    if (!result.has(entry.key)) result.set(entry.key, entry);
  }
  return result;
}

/** Identity-equal relative key; the root itself is empty and not a file. */
function relativeIdentityPath(path: string, root: string): string {
  const pathKey = identityPath(path);
  const rootKey = identityPath(root);
  if (pathKey === rootKey) return "";
  if (!pathKey.startsWith(`${rootKey}/`)) return "";
  return pathKey.slice(rootKey.length + 1);
}

function isAtOrBelow(path: string, root: string): boolean {
  const pathKey = identityPath(path);
  const rootKey = identityPath(root);
  return pathKey === rootKey || pathKey.startsWith(`${rootKey}/`);
}
