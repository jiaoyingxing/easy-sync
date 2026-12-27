import {
  classifyRetryableObservationResult,
  type SyncResult,
} from "../sync/sync-executor";
import type { FileProgress } from "../sync/sync-progress";
import type {
  PendingIssue,
  SyncHistoryEntry,
  SyncHistoryStatus,
} from "../sync/state-manager";
import { SyncActionType, type SyncRunFacts } from "../sync/types";
import type { LocaleStrings } from "../i18n/types";
import en from "../i18n/en";
import zhCN from "../i18n/zh-cn";

interface SyncPendingAttentionCounts {
  conflicts: number;
  remoteDeletes: number;
}

type SyncResultTranslator = (
  key: keyof LocaleStrings,
  params?: Record<string, string | number>,
) => string;

const MISSING_CLOUD_REPOSITORY_MESSAGE_KEY = "result.v2RemoteRepositoryMissing" as const;

/**
 * The known "committed cloud repository is unreachable, waiting for the user's
 * retry or new-repository decision" hold. The executor reports it as
 * `success: false, errors: 0, deferred >= 1` with the missing-repository
 * message and (because it stops before planning) no file actions at all, so
 * every existing `!success -> failed` consumer misread it as a failure.
 *
 * This is deliberately narrower than "any deferred round": genuine errors,
 * partial action results and ordinary deferred/partial rounds must keep their
 * existing failed/partial classification. The message is compared against both
 * locales as well as the raw key so persisted history stays recognizable after
 * a language switch and existing test doubles that return translation keys
 * keep working.
 */
export function isMissingCloudRepositoryPausedResult(
  result: Pick<
    SyncResult,
    | "success"
    | "errors"
    | "deferred"
    | "authExpired"
    | "message"
    | "uploaded"
    | "downloaded"
    | "deleted"
    | "conflicts"
    | "foldersCreated"
    | "foldersMoved"
    | "foldersDeleted"
    | "filesMoved"
    | "runFacts"
  >,
): boolean {
  if (
    result.success
    || result.authExpired
    || result.errors !== 0
    || result.deferred < 1
  ) return false;
  if (
    result.uploaded !== 0
    || result.downloaded !== 0
    || result.deleted !== 0
    || result.conflicts !== 0
    || (result.foldersCreated ?? 0) !== 0
    || (result.foldersMoved ?? 0) !== 0
    || (result.foldersDeleted ?? 0) !== 0
    || (result.filesMoved ?? 0) !== 0
  ) return false;
  if (result.runFacts && result.runFacts.ordinaryPlanning !== "not-entered") {
    return false;
  }
  return result.message === MISSING_CLOUD_REPOSITORY_MESSAGE_KEY
    || result.message === en[MISSING_CLOUD_REPOSITORY_MESSAGE_KEY]
    || result.message === zhCN[MISSING_CLOUD_REPOSITORY_MESSAGE_KEY];
}

/**
 * The executor intentionally keeps ConfirmLocalDelete in the historical
 * `conflicts` control count. User-facing surfaces recover the exact meaning
 * from the concrete action type without changing that compatibility contract.
 *
 * `remoteDeletePending` is the executor's direct split (A2, 2026-10-26). New
 * history entries pass it so the numbers stay right even when the retained
 * `files` rows no longer carry every ConfirmLocalDelete row (success rows have
 * a 100-entry retention cap). Legacy entries omit it and fall back to counting
 * the action rows — the pre-existing inference, kept verbatim.
 */
export function resolveSyncPendingAttentionCounts(
  totalConflicts: number,
  files: readonly Pick<FileProgress, "actionType">[],
  remoteDeletePending?: number,
): SyncPendingAttentionCounts {
  const total = Math.max(0, totalConflicts);
  if (typeof remoteDeletePending === "number" && Number.isFinite(remoteDeletePending)) {
    const direct = Math.min(total, Math.max(0, remoteDeletePending));
    return {
      conflicts: total - direct,
      remoteDeletes: direct,
    };
  }
  const remoteDeletes = Math.min(
    total,
    files.filter(
      (file) => file.actionType === SyncActionType.ConfirmLocalDelete,
    ).length,
  );
  return {
    conflicts: total - remoteDeletes,
    remoteDeletes,
  };
}

/**
 * Refine only the executor's ordinary conflict summary. Explicit recovery,
 * review, cancellation and failure messages remain authoritative.
 */
export function formatSyncResultMessage(
  result: SyncResult,
  files: readonly Pick<FileProgress, "actionType">[],
  t: SyncResultTranslator,
): string {
  if (result.conflicts <= 0) return result.message;
  const genericConflictMessage = t("result.conflictsPending", {
    conflicts: result.conflicts,
  });
  if (result.message !== genericConflictMessage) return result.message;

  const pending = resolveSyncPendingAttentionCounts(
    result.conflicts,
    files,
    // Executor's direct split wins when present; legacy results without it
    // keep the action-row inference above.
    result.remoteDeletePending,
  );
  if (pending.remoteDeletes === 0) return result.message;
  if (pending.conflicts === 0) {
    return t("result.remoteDeletesPending", {
      deletes: pending.remoteDeletes,
    });
  }
  return t("result.conflictsAndRemoteDeletesPending", {
    conflicts: pending.conflicts,
    deletes: pending.remoteDeletes,
  });
}

/**
 * A run is visibly complete when no action remains failed, conflicted, or
 * deferred. Skips produced by the user's own configuration (size exclusion,
 * ignored paths) are expected zero-action outcomes — 2026-09-16 拍板与跳过项
 * 退出待处理账本同层同据 — so they do not read as incompleteness here; their
 * per-file rows and the round message still carry the detail. This
 * presentation contract deliberately does not change executor control flow
 * or automatic-sync policy.
 */
export function isSyncResultFullyComplete(result: SyncResult): boolean {
  return result.success
    && !result.authExpired
    && result.errors === 0
    && result.conflicts === 0
    && result.deferred === 0;
}

/**
 * A finished visible sync with residual deferrals is not healthy even when the
 * latest pending decisions were later resolved. `lastSyncTime` only names the
 * last healthy sync, so it cannot make these rows green. A conflicts-only
 * partial row without residual deferrals still releases its old pause through
 * the ordinary settled-decision path.
 */
export function hasUnresolvedVisibleDeferrals(
  entry: Pick<SyncHistoryEntry, "status" | "deferred"> | null | undefined,
): boolean {
  return entry !== null
    && entry !== undefined
    && entry.status !== "success"
    && entry.status !== "retry-pending"
    && (entry.deferred ?? 0) > 0;
}

/**
 * Whether a pending-issue row is only bookkeeping for an auto-retried deferral
 * rather than a user decision or an unrecoverable failure.
 *
 * Deliberately narrow: the download-version-race row
 * (`transfer-remote-moving`, download action) that has not been converted into
 * a breaker back-off. It has no user exit (`pendingIssueExitKind` returns null)
 * and is classified as `retryable-external` by
 * `resolvePendingIssueDisposition`; the executor keeps the row so its breaker
 * bookkeeping can accumulate across rounds. Counting it as "需要处理" makes a
 * residual deferred visible sync look like actionable failures and hides the
 * honest 部分完成 state. Breaker rows (`RetryLater` / `breakerDeferral`) and
 * other retryable rows (`transfer-network`) keep their existing pending
 * treatment: a breaker round must not fall through to a green "已同步".
 */
export function isDeferredBookkeepingPendingIssue(
  issue: Pick<PendingIssue, "issueCode">
    & Partial<Pick<PendingIssue, "actionType" | "breakerDeferral">>
    | null
    | undefined,
): boolean {
  return issue?.issueCode === "transfer-remote-moving"
    && issue.actionType === SyncActionType.Download
    && issue.breakerDeferral !== true;
}

/**
 * Recovery-only history rows are written when the mutation ledger settles;
 * they are not a user-visible sync round. `createMutationRecoveryHistoryEntry`
 * gives them the `mutation-recovery-` id and `addSyncHistory` prepends them
 * like any other row, so `syncHistory[0]` can be newer than the latest
 * ordinary visible sync.
 */
export function isRecoveryOnlySyncHistoryEntry(
  entry: Pick<SyncHistoryEntry, "id"> | null | undefined,
): boolean {
  return typeof entry?.id === "string"
    && entry.id.startsWith("mutation-recovery-");
}

/** Latest ordinary (user-visible) sync entry, skipping recovery-only rows. */
export function latestVisibleSyncHistoryEntry(
  history: readonly SyncHistoryEntry[] | null | undefined,
): SyncHistoryEntry | undefined {
  return history?.find((entry) => !isRecoveryOnlySyncHistoryEntry(entry));
}

/** `hasUnresolvedVisibleDeferrals` against the latest ordinary visible sync. */
export function hasUnresolvedVisibleDeferralsInHistory(
  history: readonly SyncHistoryEntry[] | null | undefined,
): boolean {
  return hasUnresolvedVisibleDeferrals(latestVisibleSyncHistoryEntry(history));
}

export function resolveSyncHistoryStatus(
  result: SyncResult,
  context: { cancelled?: boolean; completedFileCount?: number } = {},
): SyncHistoryStatus {
  if (context.cancelled || result.runFacts?.termination === "cancelled") {
    return "cancelled";
  }
  if (result.authExpired) return "authExpired";
  const observation = classifyRetryableObservationResult(result, context);
  // A run that stopped before ordinary planning on a transient remote read is
  // a neutral retry-pending round, not a failure: auto-sync keeps retrying and
  // no file action was produced (P0-UX / 08-21 observation contract).
  if (observation.kind === "valid") return "retry-pending";
  if (result.errors > 0) {
    const completedActions =
      result.uploaded
      + result.downloaded
      + result.deleted
      + (result.foldersCreated ?? 0)
      + (result.foldersMoved ?? 0)
      + (result.foldersDeleted ?? 0)
      + (result.filesMoved ?? 0)
      + (context.completedFileCount ?? 0);
    return completedActions > 0 ? "partial" : "failed";
  }
  if (isMissingCloudRepositoryPausedResult(result)) {
    return "paused";
  }
  if (!result.success) return "failed";
  return isSyncResultFullyComplete(result) ? "success" : "partial";
}

type SyncHistoryTimingEntry = Pick<SyncHistoryEntry, "runFacts">;

function resolveSyncRunTiming(
  runFacts: Pick<SyncRunFacts, "timing"> | undefined,
): { startedAt: number; durationMs: number } | null {
  const timing = runFacts?.timing;
  if (!timing
    || !Number.isFinite(timing.startedAt) || timing.startedAt <= 0
    || !Number.isFinite(timing.durationMs) || timing.durationMs < 0) {
    return null;
  }
  return timing;
}

/** Prefer the executor's measured span over timestamps taken outside the run. */
export function resolveSyncHistoryRecordSpan(
  runFacts: Pick<SyncRunFacts, "timing"> | undefined,
  fallbackStartedAt: number,
  fallbackEndedAt: number,
): { startedAt: number; endedAt: number } {
  const timing = resolveSyncRunTiming(runFacts);
  if (!timing) return { startedAt: fallbackStartedAt, endedAt: fallbackEndedAt };
  return {
    startedAt: timing.startedAt,
    endedAt: timing.startedAt + timing.durationMs,
  };
}

/** Only the executor-measured span may be shown as a round's duration. */
export function resolveSyncHistoryDurationMs(
  entry: SyncHistoryTimingEntry,
): number | null {
  const measured = resolveSyncRunTiming(entry.runFacts);
  return measured ? measured.durationMs : null;
}

/** One row time everywhere: the finish time used by the sidebar history. */
export function resolveSyncHistoryDisplayTimeMs(
  entry: Pick<SyncHistoryEntry, "startedAt" | "endedAt">,
): number {
  return Number.isFinite(entry.endedAt) && entry.endedAt > 0
    ? entry.endedAt
    : entry.startedAt;
}

export function formatSyncHistoryDurationSeconds(
  entry: SyncHistoryTimingEntry,
): string {
  const durationMs = resolveSyncHistoryDurationMs(entry);
  return durationMs === null ? "—" : `${Math.round(durationMs / 1000)}s`;
}

export function formatSyncHistoryMeta(
  entry: Pick<SyncHistoryEntry, "mode" | "runFacts">,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  const mode = t(`syncView.history.mode.${entry.mode}`);
  const durationMs = resolveSyncHistoryDurationMs(entry);
  return durationMs === null
    ? t("syncView.history.metaUnknown", { mode })
    : t("syncView.history.meta", {
        mode,
        seconds: Math.max(0, Math.round(durationMs / 1000)),
      });
}
