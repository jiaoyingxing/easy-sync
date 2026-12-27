import { ProgressBarComponent } from "obsidian";
import type { SyncResult } from "../sync/sync-executor";
import {
  isSyncResultFullyComplete,
  isMissingCloudRepositoryPausedResult,
  resolveSyncPendingAttentionCounts,
} from "./sync-result-presentation";
import {
  resolveRoundProgressCurrent,
  syncProgressPercent,
  type FileProgress,
  type RemoteScopeRecoveryVerificationProgress,
  type SyncProgressState,
} from "../sync/sync-progress";
import type { EasySyncNoticeMessage } from "./notice-center";
import {
  resolveSyncActivityMetric,
  resolveVisibleSyncActivityPresentation,
  translateSyncActivity,
  translateSyncActivityMetric,
  trimSyncActivityLabel,
  type SyncActivityMetric,
  type SyncActivityPresentation,
  type SyncStatusTranslator,
} from "./sync-status-presentation";

/** 同步结果 Notice 的停留时长（进度 Notice 用 0＝常驻到生命周期结束）。 */
export const SYNC_RESULT_NOTICE_DURATION_MS = 2_000;

/** 同步生命周期进度 Notice 的稳定 key；同类更新复用同一通知槽。 */
export const SYNC_PROGRESS_NOTICE_KEY = "sync-progress";

export type SyncNoticeOutcomeKind =
  | "completed"
  | "conflicts"
  | "remoteDeletes"
  | "mixedPending"
  | "review"
  | "cancelled"
  | "paused"
  | "failed"
  | "authExpired";

interface SyncNoticeOutcome {
  kind: SyncNoticeOutcomeKind;
  count: number;
  remoteDeletes?: number;
  message?: string;
}

export function shouldSuppressSyncNoticeForVisibleSidebar(input: {
  leftSidebarCollapsed: boolean;
  easySyncViewVisibleInLeftSidebar: boolean;
}): boolean {
  return !input.leftSidebarCollapsed
    && input.easySyncViewVisibleInLeftSidebar;
}

type SyncProgressNoticeKind =
  | "starting"
  | "stage"
  | "verify"
  | "recovery"
  | "progress"
  | "cancelling";

interface SyncProgressNoticePresentation {
  kind: SyncProgressNoticeKind;
  activity: SyncActivityPresentation;
  /** Stage-count reading for the same single text slot; never sets a bar. */
  metric?: SyncActivityMetric;
  showProgressBar: boolean;
  determinate: boolean;
  percent: number;
  current: number;
  total: number;
  recoveryVerification?: RemoteScopeRecoveryVerificationProgress;
}

export function resolveSyncProgressNoticePresentation(
  progress: Readonly<SyncProgressState>,
  now = Date.now(),
  activityOverride?: SyncActivityPresentation,
): SyncProgressNoticePresentation {
  const activity = activityOverride
    ?? resolveVisibleSyncActivityPresentation(progress, now);
  const activityMetric = resolveSyncActivityMetric(progress, now);
  // The notice has one text slot. Only a real stage count joins the stage
  // phrase; elapsed time stays in the sidebar counter (no extra 1s tick).
  const metric = activityMetric?.kind === "count" ? activityMetric : undefined;
  const recoveryVerification = progress.recoveryVerification;
  const recoveryCurrent = recoveryVerification
    ? recoveryVerification.reused + recoveryVerification.verifiedThisRun
    : 0;
  const recoveryDeterminate = Boolean(
    recoveryVerification && recoveryVerification.total > 0,
  );
  const current = recoveryDeterminate
    ? recoveryCurrent
    : resolveRoundProgressCurrent(progress);
  const total = recoveryDeterminate
    ? recoveryVerification!.total
    : progress.total;
  const determinate = total > 0;
  const percent = !determinate
    ? 0
    : recoveryDeterminate || progress.phase === "verifying"
      ? Math.min(100, Math.max(0, Math.round((current / total) * 100)))
      : syncProgressPercent(progress);
  let kind: SyncProgressNoticeKind = "stage";
  if (activity.kind === "cancelling") {
    kind = "cancelling";
  } else if (activity.kind === "starting") {
    kind = "starting";
  } else if (recoveryDeterminate) {
    kind = "recovery";
  } else if (determinate && progress.phase === "verifying") {
    // Verification is long on first sync / rebuild; the notice is the only
    // surface without the adjacent item counter, so mirror the executing and
    // recovery kinds and carry the counts. The sidebar phase phrase stays
    // count-free on purpose (see sync-view "non-duplicative" contract).
    kind = "verify";
  } else if (determinate && progress.phase === "executing") {
    kind = "progress";
  }
  return {
    kind,
    activity,
    ...(metric ? { metric } : {}),
    // Pre-execution stages currently expose status only. Show the bar only
    // after verification or file execution provides a concrete item total.
    showProgressBar: determinate
      && (recoveryDeterminate
        || progress.phase === "verifying"
        || progress.phase === "executing"),
    determinate,
    percent,
    current,
    total,
    ...(recoveryVerification ? { recoveryVerification } : {}),
  };
}

export function formatSyncProgressNoticeLabel(
  presentation: SyncProgressNoticePresentation,
  t: SyncStatusTranslator,
): string {
  switch (presentation.kind) {
    case "cancelling":
      return t("notice.sync.cancelling");
    case "progress":
      if (presentation.activity.kind !== "syncing") {
        return t("notice.sync.actionProgress", {
          action: trimSyncActivityLabel(
            translateSyncActivity(presentation.activity, t),
          ),
          current: presentation.current,
          total: presentation.total,
        });
      }
      return t("notice.sync.progress", {
        current: presentation.current,
        total: presentation.total,
      });
    case "recovery": {
      const recovery = presentation.recoveryVerification!;
      return t("notice.sync.remoteScopeRecovery", {
        current: recovery.reused + recovery.verifiedThisRun,
        total: recovery.total,
      });
    }
    case "verify":
      return t("notice.sync.verifyProgress", {
        current: presentation.current,
        total: presentation.total,
      });
    case "stage": {
      const stage = translateSyncActivity(presentation.activity, t);
      if (presentation.metric) {
        return t("notice.sync.stageMetric", {
          stage: trimSyncActivityLabel(stage),
          metric: translateSyncActivityMetric(presentation.metric, t),
        });
      }
      return t("notice.sync.stage", {
        stage,
      });
    }
    case "starting":
    default:
      return t("notice.sync.start");
  }
}

export function resolveSyncNoticeOutcome(
  result: SyncResult,
  context: { pausedForReview?: boolean; cancelled?: boolean } = {},
  completedFiles: readonly Pick<FileProgress, "actionType">[] = [],
): SyncNoticeOutcome | null {
  if (result.authExpired) return { kind: "authExpired", count: 0 };
  if (context.pausedForReview) return { kind: "review", count: 0 };
  if (context.cancelled) return { kind: "cancelled", count: 0 };
  if (result.vaultNameFollowingPending === true) return null;
  if (isMissingCloudRepositoryPausedResult(result)) {
    return {
      kind: "paused",
      count: 0,
      ...(result.message ? { message: result.message } : {}),
    };
  }
  if (result.errors > 0 || !result.success) {
    return {
      kind: "failed",
      count: 0,
      ...(result.remoteScopeRecovery?.failureStage && result.message
        ? { message: result.message }
        : {}),
    };
  }
  if (result.conflicts > 0) {
    const pending = resolveSyncPendingAttentionCounts(
      result.conflicts,
      completedFiles,
      // Executor's direct split wins when present; legacy results without it
      // keep the retained-row inference.
      result.remoteDeletePending,
    );
    if (pending.remoteDeletes > 0 && pending.conflicts === 0) {
      return { kind: "remoteDeletes", count: pending.remoteDeletes };
    }
    if (pending.remoteDeletes > 0) {
      return {
        kind: "mixedPending",
        count: pending.conflicts,
        remoteDeletes: pending.remoteDeletes,
      };
    }
    return { kind: "conflicts", count: result.conflicts };
  }
  if (isSyncResultFullyComplete(result)) {
    return { kind: "completed", count: 0 };
  }
  return null;
}

export function createSyncProgressNoticeMessage(
  label: string,
  percent: number,
  determinate: boolean,
  showProgressBar = true,
): EasySyncNoticeMessage {
  if (typeof document === "undefined") return label;
  const fragment = createFragment();
  const content = createDiv();
  content.className = "easy-sync-notice-progress-content";
  if (!showProgressBar) {
    content.classList.add("is-text-only");
  }

  const labelEl = createDiv();
  labelEl.className = "easy-sync-notice-progress-label";
  labelEl.textContent = label;
  content.appendChild(labelEl);

  if (showProgressBar) {
    const progressHost = createDiv();
    progressHost.className = "easy-sync-notice-progress-native";
    progressHost.setAttribute("aria-hidden", "true");
    new ProgressBarComponent(progressHost)
      .setValue(determinate ? Math.min(100, Math.max(0, percent)) : 0);
    content.appendChild(progressHost);
  }
  fragment.appendChild(content);
  return fragment;
}

/**
 * Native mobile notices accept only text, official buttons and one bare
 * `<progress>` element. Keep this shape free of wrappers, classes and styles.
 */
export function createNativeSyncProgressNoticeMessage(
  label: string,
  percent: number,
  showProgressBar: boolean,
): EasySyncNoticeMessage {
  if (!showProgressBar || typeof activeDocument === "undefined") return label;
  const fragment = createFragment();
  fragment.appendChild(activeDocument.createTextNode(label));
  const progress = activeDocument.createElement("progress");
  progress.setAttribute("max", "100");
  progress.setAttribute(
    "value",
    String(Math.min(100, Math.max(0, percent))),
  );
  fragment.appendChild(progress);
  return fragment;
}
