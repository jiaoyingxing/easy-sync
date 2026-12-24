import type { LocaleStrings } from "../i18n/types";
import { isSuccessfulFileProgress } from "../sync/sync-progress";
import type { SyncHistoryEntry } from "../sync/state-manager";
import { resolveSyncPendingAttentionCounts } from "./sync-result-presentation";

export function formatSyncHistoryCounts(
  entry: SyncHistoryEntry,
  t: (key: string) => string,
): string {
  const pending = resolveSyncPendingAttentionCounts(
    entry.conflicts,
    entry.files,
    // New history entries carry the executor's direct split; legacy entries
    // omit it and keep the retained-row inference.
    entry.remoteDeletePending,
  );
  const values: Array<[keyof LocaleStrings, number]> = [
    ["syncAction.group.upload", entry.uploaded],
    ["syncAction.group.download", entry.downloaded],
    ["syncAction.summary.fileMoves", entry.filesMoved ?? 0],
    ["syncAction.summary.foldersCreated", entry.foldersCreated ?? 0],
    ["syncAction.summary.foldersMoved", entry.foldersMoved ?? 0],
    ["syncAction.summary.foldersDeleted", entry.foldersDeleted ?? 0],
    ["syncAction.summary.filesDeleted", entry.deleted],
    ["syncAction.group.conflict", pending.conflicts],
    ["syncAction.summary.remoteDeletesPending", pending.remoteDeletes],
    ["syncAction.summary.deferred", entry.deferred ?? 0],
    ["syncAction.summary.skipped", entry.skipped],
    ["syncAction.summary.errors", entry.errors],
  ];
  return values
    .filter(([, count]) => count > 0)
    .map(([key, count]) => `${t(key)} ${count}`)
    .join(t("general.listSeparator"));
}

export function countOmittedSyncHistorySuccessfulFiles(
  entry: SyncHistoryEntry,
): number {
  const successfulActionTotal = entry.uploaded + entry.downloaded
    + (entry.filesMoved ?? 0) + (entry.foldersCreated ?? 0)
    + (entry.foldersMoved ?? 0) + (entry.foldersDeleted ?? 0)
    + entry.deleted;
  const retainedSuccessfulTotal = entry.files
    .filter(isSuccessfulFileProgress)
    .length;
  return Math.max(0, successfulActionTotal - retainedSuccessfulTotal);
}
