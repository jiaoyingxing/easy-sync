import {
  ButtonComponent,
  ItemView,
  MarkdownRenderChild,
  MarkdownRenderer,
  Notice,
  TFile,
  WorkspaceLeaf,
  setIcon,
  setTooltip,
} from "obsidian";
import {
  compatCancelAnimationFrame,
  compatRequestAnimationFrame,
  describeError,
  getConfigDir,
  hostPlatformFacts,
  normalizeVaultPathKey,
  type AnimationFrameHandle,
  type HostPlatformFacts,
} from "../obsidian-compat";
import { UpdateReminderModal } from "./update-reminder-modal";
import {
  copyVaultRenameName, isVaultRenameIssueCode, openHostVaultManager,
  renderVaultRenamePendingIssue,
} from "./vault-rename-row";
import { renderMissingCloudRepositorySection } from "./cloud-repo-missing";
import { releasePageUrl } from "../update-notes";
import {
  findNativeDrawerBottomAnchor,
  registerHostNativeViewActions,
  renderLegacySyncViewToolbar,
  updateNativeHistoryButtonPresentation,
  updateToolbarCollapseButton,
  usesHostNativeViewActions,
  type SyncViewToolbarActionHandlers,
  type SyncViewToolbarLabels,
} from "./sync-view-toolbar";
import { countOmittedSyncHistorySuccessfulFiles, formatSyncHistoryCounts } from "./sync-view-history";
export { countOmittedSyncHistorySuccessfulFiles, formatSyncHistoryCounts } from "./sync-view-history";
import type EasySyncPlugin from "../main";
import type { CommunityPluginAdoptionRow } from "../main";
import { SyncActionType } from "../sync/types";
import {
  cloudOnlyDeviceRowTitleKey,
  isCloudOnlyDeviceRowCode,
} from "../sync/cloud-only-records";
import type {
  ManualMutationResolutionChoiceV1,
  ManualMutationResolutionSnapshotV1,
  PlanReviewItem,
  SyncPlanItem,
} from "../sync/types";
import type { LocaleStrings } from "../i18n/types";
import type { SharedFolderIdentityResolutionSnapshotV1 } from "../sync/shared-folder-identity-resolution";
import {
  resolveSyncActionPresentation,
  type SyncActionGroup,
} from "../sync/sync-action-presentation";
import {
  type FileProgress,
  isAnySyncActivityRunning,
  isDeferredFileProgress,
  isPreExecutionSyncPhase,
  isProgressResultsVisible,
  resolveRoundProgressCurrent,
  type RemoteScopeRecoveryVerificationProgress,
  type SyncProgressState,
} from "../sync/sync-progress";
import type {
  PendingIssue,
  SyncHistoryEntry,
  SyncHistoryStatus,
} from "../sync/state-manager";
import {
  collectHistoryExcludedFolders,
  isConfigurationSkipAction,
  normalizeHistorySkipPaths,
} from "../sync/skip-baseline";
import {
  pendingIssueExitKind,
  pendingIssueTerminationKey,
  syncItemTerminationSignature,
  type PendingIssueExitKind,
} from "../sync/sync-item-termination";
import {
  formatTransferRate, TRANSFER_RATE_LIVE_SAMPLE_MS,
  transferRateLevel,
  type TransferSignalLevel,
} from "../sync/transfer-rate";
import { lanTransferPhaseIcon } from "../sync/lan-transfer-activity";
import { ConfirmModal } from "./confirm-modal";
import { applyDestructiveButton } from "./destructive-button";
import {
  cloudDeleteDestinationLine,
  localDeleteDestinationLine,
} from "./delete-destination";
import { formatFileSize } from "./file-comparison-modal";
import { EmptyFolderResolutionModal } from "./empty-folder-resolution-modal";
import { ConflictDetailModal } from "./conflict-detail-modal";
import { resolveConflictActionPresentation } from "./conflict-detail-presentation";
import { ConfigSyncModal } from "./config-sync-modal";
import { openFeedbackFlow } from "./feedback-controller";
import { MutationRecoveryResolutionModal } from "./mutation-recovery-resolution-modal";
import {
  RIBBON_STATUS_ICONS,
  resolveRibbonStatus,
  type RibbonStatus,
} from "./ribbon-status";
import {
  handleSidebarAuthEntry,
  resolveAuthEntryPresentation,
} from "./auth-entry-flow";
import {
  formatMutationRecoveryHistory,
  mutationRecoveryBodyPresentation,
  mutationRecoveryPrimaryActionKey,
  mutationRecoveryTopStatusLabel,
  resolvePausedStatusTimestamp,
  shouldAutoSettleIdenticalRecovery,
  type MutationRecoveryDisplayState,
} from "./mutation-recovery-presentation";
import {
  formatSyncHistoryMeta,
  hasUnresolvedVisibleDeferrals,
  isDeferredBookkeepingPendingIssue,
  latestVisibleSyncHistoryEntry,
  resolveSyncHistoryDisplayTimeMs,
} from "./sync-result-presentation";
import type { LocalOnlyEntryRowV1 } from "../sync/local-only-copies";
import { parseCommunityPluginBundlePath } from "../sync/community-plugin-bundle";
import { collectLocalDeleteDecisionCoveredPaths } from "../sync/local-delete-decision";
import { isObsidianManagedConfigPath } from "../obsidian-compat";
import {
  retireOutdatedResolutionRow,
  type ManualResolutionEntryReason,
} from "../sync/manual-resolution-entry";
import { resolveManualResolutionNotice } from "./manual-resolution-presentation";
import {
  resolveSyncActivityMetric,
  resolveSyncActivityMetricAria,
  resolveSyncActivityRevealDelay,
  SyncActivityRevealer,
  translateSyncActivity,
  translateSyncActivityMetric,
  trimSyncActivityLabel,
} from "./sync-status-presentation";
import {
  formatUserClockTime,
  formatUserDateTime,
  formatUserDateTimeFull,
} from "./user-time-format";
import {
  buildSyncPlanMeasuredVirtualOffsets,
  buildSyncPlanVirtualOffsets,
  buildSyncPlanVirtualWindow,
  expandSyncPlanVirtualWindow,
  mountSyncPlanFlowWindow,
  SYNC_PLAN_VIRTUAL_OVERSCAN,
  type SyncPlanVirtualRange,
} from "./sync-plan-virtual-window";

export {
  buildSyncPlanMeasuredVirtualOffsets,
  buildSyncPlanVirtualOffsets,
  buildSyncPlanVirtualWindow,
  expandSyncPlanVirtualWindow,
  SYNC_PLAN_VIRTUAL_OVERSCAN,
};

interface StatusPanelState {
  isLoggedIn: boolean;
  isInitializing: boolean;
  isPending: boolean;
  sessionPending: boolean;
  isRunning: boolean;
  /** 同步入口已持有共享占用（云端检测、运行前准备；执行器尚未开跑）。
   *  与「运行中」同档呈现（同一句现役短语与同一个禁用主动作），但补充事实行
   *  仍按真实运行事实决定——准备期还没有当前文件可显示（2026-10-10 拍板）。 */
  syncEntryInProgress: boolean;
  canCancel: boolean;
  lastSyncTime: number;
  pendingCount: number;
  /** Durable "cloud repository missing" prompt; top status is "需要处理 1". */
  remoteScopeMissing: boolean;
  planReviewActive: boolean;
  planReviewRevision: number;
  planReviewDetailsState: "ready" | "recovering" | "retry";
  planReviewRefreshed: boolean;
  autoSyncPaused: boolean;
  /** 「待同步」：本机有改动、且没有任何自动通道会接手（2026-11-29）。
   *  只在空闲尾部替换「已同步 / 尚未同步」，不压过任何注意或运行态。 */
  localChangesPending: boolean;
  mutationRecovery: MutationRecoveryDisplayState | null;
  latestHistory?: SyncHistoryEntry;
  /** Newest→oldest history snapshot; lets the status line skip recovery-only
   *  rows without depending on `syncHistory[0]` being a visible sync. */
  history?: readonly SyncHistoryEntry[];
  progress: Readonly<SyncProgressState>;
}

type SyncViewBodyMode =
  | "plan"
  | "remoteScope"
  | "progress"
  | "pending"
  | "recovery"
  | "idle";

/** 工具栏「全部展开／折叠」的会话级覆盖。它只由用户点击改变，跨正文重建与
 *  计划修订保持；"default" 表示交回各区域自己的类别默认态。 */
type SyncViewSessionOverride = "default" | "expanded" | "collapsed";
type SyncViewStatusDetailMode = "timestamp" | "current-file" | "recovery";

export function resolveSyncViewStatusDetailMode(input: {
  isRunning: boolean;
  activityKind?: SyncProgressState["activityKind"];
  mutationRecoveryVisible: boolean;
}): SyncViewStatusDetailMode {
  if (input.isRunning && input.activityKind !== "mutationRecovery") {
    return "current-file";
  }
  if (input.mutationRecoveryVisible || input.activityKind === "mutationRecovery") {
    return "recovery";
  }
  return "timestamp";
}

/**
 * 片⑦ E1：静止（时间戳态）detail 槽的文本——时间戳之后拼单向模式常驻标识
 * （已过目文案 `syncView.status.mode.oneway`）。纯文本：不新增控件、不按钮化、
 * 不承担切换入口；无时间戳时标识单独显示；双向不加任何字。
 */
export function resolveSyncViewStatusDetailText(input: {
  timestampText: string;
  oneWay: boolean;
  oneWayIndicator: string;
}): string {
  return input.oneWay
    ? `${input.timestampText}${input.oneWayIndicator}`
    : input.timestampText;
}

export function resolveSyncViewBodyMode(input: {
  planReviewActive: boolean;
  hasSyncState: boolean;
  fullSyncRunning: boolean;
  pendingCount: number;
  remoteScopeMissing?: boolean;
  sideActionResultsVisible: boolean;
  mutationRecoveryVisible?: boolean;
  remoteScopeRecoveryFailureVisible?: boolean;
  updatePromptVisible?: boolean;
}): SyncViewBodyMode {
  if (input.planReviewActive && input.hasSyncState) return "plan";
  if (input.remoteScopeMissing === true && !input.fullSyncRunning) {
    return "remoteScope";
  }
  // Pending rows stay visible even while a full sync round is running, so
  // every row type keeps the "click one, it leaves the list, the rest stay
  // clickable" contract (continuous click-in). The top status panel already
  // shows the round's progress. A full sync round only takes over the body
  // when there is nothing left to act on.
  if (input.pendingCount > 0) return "pending";
  if (input.fullSyncRunning) return "progress";
  if (input.sideActionResultsVisible) return "progress";
  if (input.mutationRecoveryVisible) return "recovery";
  if (input.remoteScopeRecoveryFailureVisible) return "progress";
  // Update reminder row renders at the tail of the decision area and never
  // displaces sync decisions: it only fills the body when nothing more
  // important is showing (方案单 20260915-0025 §四 提示层).
  if (input.updatePromptVisible) return "pending";
  return "idle";
}

/**
 * 失败／部分完成且正文为空时，用户再次点「立即同步」说明他不知道上次发生了
 * 什么。这一次先把同步历史打开并展开那一轮；历史已经打开时不干预——用户
 * 已经知道入口与展开方式，不再替他做决定。
 *
 * 顶部 attention 的来源不止自动暂停：残余延后也会让最新可见轮显示「部分完成」
 * 而不暂停自动同步（2026-12-25.08）。两者任一成立时，都按同一条历史揭示规则处理。
 */
export function shouldRevealHistoryOnRetry(input: {
  historyExpanded: boolean;
  bodyMode: SyncViewBodyMode;
  autoSyncPaused: boolean;
  latestHistoryStatus?: SyncHistoryStatus;
  /** Residual deferrals make a partial latest visible sync attention-worthy
   *  even when no automatic pause is active. */
  residualDeferrals?: boolean;
}): boolean {
  if (input.historyExpanded) return false;
  if (input.bodyMode !== "idle") return false;
  if (!input.autoSyncPaused && input.residualDeferrals !== true) return false;
  return input.latestHistoryStatus === "failed"
    || input.latestHistoryStatus === "partial";
}

/**
 * Which bodies mount the progress panel (bar + completed list).
 *
 * The body mode answers "who owns the clickable rows"; it must not double as
 * "who owns the round result". A pending body keeps its rows and their
 * click-in contract, but a running round that already has a real item total
 * still mounts its completed list above them — the pending section follows.
 * The panel owns the bar in that case, so the bare bar must not paint a
 * second one. `total` only lands once the round has items to list, so the
 * panel never mounts empty during the pre-scan phases; side-action result
 * batches keep their existing mount (they can outlive the running flag).
 */
export function resolveSyncViewProgressPanelVisibility(input: {
  bodyMode: SyncViewBodyMode;
  sideActionResultsVisible: boolean;
  isRunning: boolean;
  progressTotal: number;
}): boolean {
  if (input.bodyMode === "progress") return true;
  if (input.bodyMode !== "pending") return false;
  return input.sideActionResultsVisible
    || (input.isRunning && input.progressTotal > 0);
}

type SyncViewPrimaryActionKind =
  | { kind: "cancel" }
  | { kind: "processing" }
  | { kind: "plan-review-restore"; recovering: boolean }
  | { kind: "plan-review-confirm"; migration: boolean }
  | { kind: "recovery"; actionKey: string }
  | { kind: "sync-now" }
  | { kind: "auth"; labelKey: string; cta: boolean; disabled: boolean };

/** Decide which primary action the fixed top status panel renders. Kept pure
 *  so the branch chain has a behaviour-level test gate (review 2026-09-02
 *  finding ⑧, C9 P1): a logged-in user in a recovery state without a real
 *  action (waiting-network/checking/blocked with recoveryActionKey=null)
 *  must keep a working sync-now button — never a dead login button. */
export function resolveSyncViewPrimaryAction(input: {
  isLoggedIn: boolean;
  isRunning: boolean;
  canCancel: boolean;
  /** The user already requested cancellation and the executor is draining.
   *  The status line says "正在取消…"; the primary action must stop offering
   *  a second cancel and become the disabled processing state. */
  cancelling: boolean;
  planReviewActive: boolean;
  planReviewDetailsState: "ready" | "recovering" | "retry";
  reviewKind: string | null | undefined;
  recoveryActionKey: string | null;
  isInitializing: boolean;
  isPending: boolean;
  devicePending: boolean;
}): SyncViewPrimaryActionKind {
  if (input.isLoggedIn && input.cancelling) return { kind: "processing" };
  if (input.isLoggedIn && input.isRunning && input.canCancel) return { kind: "cancel" };
  if (input.isLoggedIn && input.isRunning) return { kind: "processing" };
  // A recovery record with a real manual review action is the blocker that
  // keeps this plan from executing. Expose its existing review button before
  // the plan confirm so the only exit is not hidden behind the plan body.
  // This reuses the same primary-action slot and the same "review contents"
  // copy the recovery section already owns.
  if (input.isLoggedIn && input.recoveryActionKey) {
    return { kind: "recovery", actionKey: input.recoveryActionKey };
  }
  if (input.isLoggedIn && input.planReviewActive) {
    if (input.planReviewDetailsState !== "ready") {
      return {
        kind: "plan-review-restore",
        recovering: input.planReviewDetailsState === "recovering",
      };
    }
    return { kind: "plan-review-confirm", migration: input.reviewKind === "v2-migration" };
  }
  if (input.isLoggedIn) {
    return { kind: "sync-now" };
  }
  const authEntry = resolveAuthEntryPresentation({
    isInitializing: input.isInitializing,
    isPending: input.isPending,
    isDevicePending: input.devicePending,
  });
  return {
    kind: "auth",
    labelKey: authEntry.labelKey,
    cta: authEntry.cta,
    disabled: authEntry.disabled,
  };
}

/** Cancellable = a full round, an armed sync entry, or the one side action
 *  this panel offers an exit for: a download back to this device. Other side
 *  actions keep their existing disabled "processing" state. */
export function resolveSyncViewCanCancel(input: {
  fullSyncRunning: boolean;
  sideActionRunning: boolean;
  progress: Readonly<SyncProgressState>;
  syncEntryCancellable: boolean;
}): boolean {
  const downloadSideActionRunning = input.sideActionRunning
    && input.progress.activityKind === "sideAction"
    && input.progress.currentActionType === SyncActionType.Download;
  return input.fullSyncRunning
    || downloadSideActionRunning
    || input.syncEntryCancellable;
}

/** The cancel label follows the activity: a cloud-only fetch is a download,
 *  not a sync round. Kept pure so the copy branch has a behaviour test. */
export function resolveSyncViewCancelLabelKey(
  progress: Readonly<SyncProgressState>,
): "syncView.cancelDownload" | "syncView.cancelSync" {
  return progress.activityKind === "sideAction"
    && progress.currentActionType === SyncActionType.Download
    ? "syncView.cancelDownload"
    : "syncView.cancelSync";
}

export function resolveRemoteScopeRecoveryFailurePresentation(
  state: Pick<RemoteScopeRecoveryVerificationProgress, "failureStage" | "firstFailurePath">,
  t: (key: keyof LocaleStrings) => string,
): { title: string; summary: string; path: string | null } | null {
  if (!state.failureStage) return null;
  return {
    title: t("syncView.progress.remoteScopeRecoveryFailureTitle"),
    summary: t("syncView.progress.remoteScopeRecoveryFailureSummary"),
    path: state.firstFailurePath ?? null,
  };
}

interface SyncViewContentKeyInput {
  isLoggedIn: boolean;
  isInitializing: boolean;
  isPending: boolean;
  /** Session present but the account is not verified yet — the status panel
   *  shows "connecting" instead of a healthy ready/synced state. */
  sessionPending?: boolean;
  isRunning: boolean;
  canCancel: boolean;
  /** Sync entry holds the shared operation lock (detection / run preparation);
   *  part of the run key so the panel rebuilds when the window opens or closes. */
  syncEntryInProgress: boolean;
  bodyMode: SyncViewBodyMode;
  progress: Readonly<SyncProgressState>;
  planReviewActive: boolean;
  planReviewDetailsState: "ready" | "recovering" | "retry";
  pendingIssues: PendingIssue[];
  /** Pre-grouped pending issues from doRender — the key builder reuses them
   *  instead of re-running the grouping a second time per render. */
  pendingIssueGroups?: PendingIssueReviewGroup[];
  conflicts: SyncPlanItem[];
  pendingDeletes: SyncPlanItem[];
  adoptionRows: CommunityPluginAdoptionRow[];
  /** 片⑦ 修复：本机独有条目（与待处理区行同源 `plugin.getLocalOnlyRows()`）。
   *  忽略写入与上传成功都只改这份集合——不进指纹时，重建会被跳过，行要等
   *  下一轮同步（historyKey 变化）才消失。 */
  localOnlyRows?: readonly LocalOnlyEntryRowV1[];
  planReviewCounts: { uploads: number; downloads: number; folders?: number; deletes: number; conflicts: number; skipped: number; localOnlyCopies?: number } | null;
  planReviewRevision: number;
  history: SyncHistoryEntry[];
  lastSyncTime: number;
  mutationRecovery: MutationRecoveryDisplayState | null;
  /** 更新提示行（方案单 20260915-0025 §四 提示层）：行只在整屏重建时挂载，
   *  而计划审阅／核对（recovery）体态下模式不随提示出现而翻转——不进指纹时
   *  这两类体态下的出现与消失会被重建跳过（与 localOnlyRows 同族；
   *  2026-10-13 实机坐实：状态层已有新版、侧栏整行不可见）。 */
  updatePrompt?: { latest: string; current: string } | null;
  /** S4 逐项终局判定签名（`syncItemTerminationSignature`）：结论到达的那一轮
   *  可能没有任何其他可见事实变化（记录与待办行都没动），不进指纹时待处理行
   *  的终局句与核对区的终局句会被重建跳过（与 localOnlyRows／updatePrompt 同族）。 */
  itemTerminationKey?: string;
}

interface PendingIssueReviewGroup {
  issue: PendingIssue;
  nestedIssues: PendingIssue[];
}

/** Keep one review entry for nested instances of the same missing-local tree. */
export function groupPendingIssuesForReview(
  issues: readonly PendingIssue[],
): PendingIssueReviewGroup[] {
  // The nested-tree grouping only ever pairs anchored-folder-missing-local
  // issues with each other, so the candidate set is collected once instead of
  // rescanning the whole list per issue (O(n·k) → O(n + k²), k = folder
  // issues). Semantics identical to the previous per-issue full scans.
  const folderIssues = issues.filter((issue) =>
    issue.issueCode === "anchored-folder-missing-local",
  );
  return issues.map((issue, index) => ({ issue, index }))
    .filter(({ issue }) =>
      issue.issueCode !== "anchored-folder-missing-local"
        || !folderIssues.some((candidate) =>
          candidate !== issue && isNestedPath(issue.path, candidate.path),
        ),
    )
    .map(({ issue }) => ({
      issue,
      nestedIssues: issue.issueCode === "anchored-folder-missing-local"
        ? folderIssues.filter((candidate) =>
          candidate !== issue
            && isNestedPath(candidate.path, issue.path),
        )
        : [],
    }));
}

/**
 * Pending issues that still belong in the sidebar's "需要处理" work set.
 * Rows whose side action is already queued disappear immediately, and
 * auto-retried download-race deferral bookkeeping (`transfer-remote-moving`)
 * is not a user decision: it stays in history/诊断报告 as 延后/未同步, while a
 * residual deferred visible sync reports 部分完成 instead of 需要处理 N.
 */
export function selectSidebarPendingIssues<
  T extends Pick<PendingIssue, "path" | "issueCode">,
>(
  issues: readonly T[],
  isSideActionQueued: (path: string) => boolean,
): T[] {
  return issues.filter(
    (issue) => !isSideActionQueued(issue.path)
      && !isDeferredBookkeepingPendingIssue(issue),
  );
}

/** One mountable row of the pending section, in display order. */
interface SyncPendingDisplayRow {
  key: string;
  kind:
    | "adoption"
    | "issue"
    | "batchConflict"
    | "conflict"
    | "pluginConflict"
    | "batchDelete"
    | "delete"
    | "batchLocalOnly"
    | "localOnly"
    | "retainedFolder";
  adoption?: CommunityPluginAdoptionRow;
  issue?: PendingIssue;
  nestedIssues?: PendingIssue[];
  retryable?: boolean;
  item?: SyncPlanItem;
  pluginConflict?: { pluginId: string; items: SyncPlanItem[] };
  deletes?: SyncPlanItem[];
  /** 成批的普通文件冲突：批量行的动作作用在这整份清单上。 */
  conflicts?: readonly SyncPlanItem[];
  /** 同屏可见、但不在批量覆盖范围内的文件冲突数（插件子树/受管设置）。 */
  conflictBatchExcluded?: number;
  /** 片④ 单向模式的本机独有条目（改动副本／本机新建）。 */
  localOnly?: LocalOnlyEntryRowV1;
  /** 成批的本机独有条目：批量行的动作作用在这整份清单上。 */
  localOnlyBatch?: readonly LocalOnlyEntryRowV1[];
}

/**
 * Resolve the pending section into the DOM rows it actually produces, in
 * display order (adoptions → failures → conflicts → batch delete → per-item
 * deletes → skips). Deriving the rows from the whole section keeps every key —
 * and therefore each row's expansion memory and in-flight pin — independent of
 * which rows the current scroll window happens to contain.
 */
export function buildSyncPendingDisplayRows(input: Readonly<{
  adoptionRows: readonly CommunityPluginAdoptionRow[];
  failures: readonly PendingIssueReviewGroup[];
  conflictEntries: readonly BundleConflictReviewEntry[];
  pendingDeletes: readonly SyncPlanItem[];
  skipped: readonly PendingIssueReviewGroup[];
  /** 片④ 本机独有条目；排在逐条删除之后、只读跳过项之前（仍是要处理的动作）。 */
  localOnlyRows?: readonly LocalOnlyEntryRowV1[];
  /** 单向模式保留的云端已删文件夹说明行；无动作，不计入待处理数。 */
  retainedFolders?: readonly PendingIssueReviewGroup[];
  /** 配置目录；用于把插件目录与受管设置排除出批量冲突。 */
  configDir?: string;
}>): SyncPendingDisplayRow[] {
  const rows: SyncPendingDisplayRow[] = [];
  const seen = new Set<string>();
  const push = (row: SyncPendingDisplayRow) => {
    if (seen.has(row.key)) return;
    seen.add(row.key);
    rows.push(row);
  };
  for (const adoption of input.adoptionRows) {
    push({
      key: `adoption:${adoption.pluginId}`,
      kind: "adoption",
      adoption,
    });
  }
  for (const { issue, nestedIssues } of input.failures) {
    push({
      key: pendingIssueTerminationKey(issue),
      kind: "issue",
      issue,
      nestedIssues,
      retryable: true,
    });
  }
  const configDir = input.configDir ?? "";
  const batchConflictItems = collectBatchConflictItems(
    input.conflictEntries,
    configDir,
  );
  if (
    isBatchedConflictSet(
      batchConflictItems.map((item) => `conflict:${item.path}`),
    )
  ) {
    const fileConflictCount = input.conflictEntries.filter(
      (entry) => entry.kind === "file",
    ).length;
    push({
      key: "batch-conflict",
      kind: "batchConflict",
      conflicts: batchConflictItems,
      conflictBatchExcluded: Math.max(
        0,
        fileConflictCount - batchConflictItems.length,
      ),
    });
  }
  for (const entry of input.conflictEntries) {
    if (entry.kind === "file") {
      push({
        key: `conflict:${entry.item.path}`,
        kind: "conflict",
        item: entry.item,
      });
    } else {
      push({
        key: `plugin:${entry.pluginId}`,
        kind: "pluginConflict",
        pluginConflict: { pluginId: entry.pluginId, items: entry.items },
      });
    }
  }
  if (isBatchedDeleteSet(input.pendingDeletes.map((item) => `delete:${item.path}`))) {
    push({
      key: "batch-delete",
      kind: "batchDelete",
      deletes: [...input.pendingDeletes],
    });
  }
  for (const item of input.pendingDeletes) {
    push({ key: `delete:${item.path}`, kind: "delete", item });
  }
  const localOnlyRows = input.localOnlyRows ?? [];
  if (isBatchedLocalOnlySet(localOnlyRows.map((entry) => `localOnly:${entry.targetPath}`))) {
    push({
      key: "batch-localOnly",
      kind: "batchLocalOnly",
      localOnlyBatch: [...localOnlyRows],
    });
  }
  // A retained folder note is context for its local-only rows, so it rides
  // immediately above the first file of that folder. Notes only materialize
  // when this device still shows an actionable (non-ignored) local-only file
  // below them; ignored files keep the folder but drop the reminder.
  const retainedFolderIssues = (input.retainedFolders ?? [])
    .map(({ issue }) => issue)
    .filter((issue) => localOnlyRows.some((entry) =>
      isPathAtOrBelow(entry.targetPath, issue.path)))
    .sort((left, right) => left.path.localeCompare(right.path));
  const retainedFolderByPath = new Map(
    retainedFolderIssues.map((issue) => [issue.path, issue]),
  );
  const localOnlyByRetainedFolder = new Map<string, LocalOnlyEntryRowV1[]>();
  const ungroupedLocalOnlyRows: LocalOnlyEntryRowV1[] = [];
  for (const entry of localOnlyRows) {
    const folder = retainedFolderIssues
      .filter((issue) => isPathAtOrBelow(entry.targetPath, issue.path))
      .sort((left, right) => left.path.length - right.path.length)[0];
    if (!folder) {
      ungroupedLocalOnlyRows.push(entry);
      continue;
    }
    const bucket = localOnlyByRetainedFolder.get(folder.path) ?? [];
    bucket.push(entry);
    localOnlyByRetainedFolder.set(folder.path, bucket);
  }
  for (const issue of retainedFolderIssues) {
    const entries = localOnlyByRetainedFolder.get(issue.path) ?? [];
    if (entries.length === 0) continue;
    push({
      key: `retainedFolder:${issue.path}`,
      kind: "retainedFolder",
      issue: retainedFolderByPath.get(issue.path),
    });
    for (const entry of entries) {
      push({
        key: `localOnly:${entry.targetPath}`,
        kind: "localOnly",
        localOnly: entry,
      });
    }
  }
  for (const entry of ungroupedLocalOnlyRows) {
    push({
      key: `localOnly:${entry.targetPath}`,
      kind: "localOnly",
      localOnly: entry,
    });
  }
  for (const { issue, nestedIssues } of input.skipped) {
    push({
      key: pendingIssueTerminationKey(issue),
      kind: "issue",
      issue,
      nestedIssues,
      retryable: false,
    });
  }
  return rows;
}

/** The single path a pending row stands for, or null for batch, adoption and
 *  plugin-bundle rows (they carry no one path to shorten). */
function pendingDisplayRowPath(row: SyncPendingDisplayRow): string | null {
  switch (row.kind) {
    case "issue":
      return row.issue?.path ?? null;
    case "conflict":
    case "delete":
      return row.item?.path ?? null;
    case "localOnly":
      return row.localOnly?.targetPath ?? null;
    case "retainedFolder":
      return row.issue?.path ?? null;
    default:
      return null;
  }
}

function remoteScopeRecoveryPercent(
  state: Readonly<SyncProgressState>,
): number | null {
  const recovery = state.recoveryVerification;
  if (!recovery || recovery.total <= 0) return null;
  return Math.min(100, Math.max(0, Math.round(
    ((recovery.reused + recovery.verifiedThisRun) / recovery.total) * 100,
  )));
}

const FILE_STATUS_ICONS: Record<FileProgress["status"], string> = {
  upload: "arrow-up",
  download: "arrow-down",
  folder: "folder-plus",
  delete: "trash-2",
  conflict: "triangle-alert",
  skip: "circle-slash-2",
  error: "circle-x",
};

function commonDirPrefix(paths: string[]): string {
  if (paths.length < 2) return "";
  const parts = paths.map((path) => path.split("/"));
  const limit = Math.min(...parts.map((path) => path.length)) - 1;
  let depth = 0;
  for (let index = 0; index < limit; index++) {
    if (!parts.every((path) => path[index] === parts[0][index])) break;
    depth = index + 1;
  }
  return depth > 0 ? `${parts[0].slice(0, depth).join("/")}/` : "";
}

export function trimFilePathPrefix(path: string, prefix: string): string {
  return prefix && path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

interface AdaptivePathLayoutInput {
  path: string;
  availableWidth: number;
  measureTextWidth: (text: string) => number;
}

interface AdaptivePathLayoutDecision {
  displayPath: string;
  directory: string | null;
  directoryKind: "shared" | "isolated" | null;
}

function parentPath(path: string): string {
  const separator = path.lastIndexOf("/");
  return separator >= 0 ? path.slice(0, separator) : "";
}

function pathDepth(path: string): number {
  return path.split("/").filter(Boolean).length;
}

function isNestedPath(path: string, parent: string): boolean {
  return path.length > parent.length && path.startsWith(`${parent}/`);
}

function isPathAtOrBelow(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

function pathExtractionHelps(
  item: AdaptivePathLayoutInput,
  displayPath: string,
): boolean {
  if (item.availableWidth <= 0) return false;
  const fullWidth = item.measureTextWidth(item.path);
  if (fullWidth <= item.availableWidth + 1) return false;
  return item.measureTextWidth(displayPath) + 1 < fullWidth;
}

/** 灰字目录放不下时的显示串：保尾巴而不是保头。头部省略号截断留住的是
 *  各库相同的浅层根前缀，路径越深可见部分越无信息，灰字行退化成一条
 *  「稍宽的空格」却仍占一行（用户 2026-09-24 报告的挤压/行距观感）。这里
 *  反过来保住最深的层段——最区分位置的部分——以「…/」标记被截的头。
 *  availableWidth 与 measureTextWidth 处于同一盒模型域（调用方用目录元素
 *  的 clientWidth／scrollWidth），尾部连最深一段都放不下时原样返回，交给
 *  CSS 头部省略号兜底。 */
export function fitDirectoryTail(
  directory: string,
  availableWidth: number,
  measureTextWidth: (text: string) => number,
): string {
  if (availableWidth <= 0 || directory.endsWith("…")) return directory;
  if (measureTextWidth(directory) <= availableWidth) return directory;
  const parts = directory.split("/").filter(Boolean);
  if (parts.length === 0) return directory;
  for (let from = 1; from < parts.length; from++) {
    const candidate = `…/${parts.slice(from).join("/")}/`;
    if (measureTextWidth(candidate) <= availableWidth) return candidate;
  }
  return directory;
}

/**
 * Derive path summaries from actual rendered width. Shared summaries only
 * span adjacent rows so the existing order remains truthful.
 */
export function buildAdaptivePathLayout(
  items: readonly AdaptivePathLayoutInput[],
): AdaptivePathLayoutDecision[] {
  const decisions = items.map<AdaptivePathLayoutDecision>((item) => ({
    displayPath: item.path,
    directory: null,
    directoryKind: null,
  }));

  let index = 0;
  while (index < items.length) {
    const next = items[index + 1];
    const sharedPrefix = next
      ? commonDirPrefix([items[index].path, next.path])
      : "";
    if (sharedPrefix) {
      let end = index + 1;
      while (
        end + 1 < items.length
        && items[end + 1].path.startsWith(sharedPrefix)
      ) {
        end++;
      }
      const sharedHelps = items
        .slice(index, end + 1)
        .some((item) => pathExtractionHelps(
          item,
          trimFilePathPrefix(item.path, sharedPrefix),
        ));
      if (sharedHelps) {
        for (let itemIndex = index; itemIndex <= end; itemIndex++) {
          decisions[itemIndex] = {
            displayPath: trimFilePathPrefix(
              items[itemIndex].path,
              sharedPrefix,
            ),
            directory: itemIndex === index ? sharedPrefix : null,
            directoryKind: itemIndex === index ? "shared" : null,
          };
        }
        index = end + 1;
        continue;
      }
    }

    const item = items[index];
    const directory = parentPath(item.path);
    if (
      directory
      && pathDepth(directory) >= 2
      && pathExtractionHelps(item, trimFilePathPrefix(
        item.path,
        `${directory}/`,
      ))
    ) {
      decisions[index] = {
        displayPath: trimFilePathPrefix(item.path, `${directory}/`),
        directory: `${directory}/`,
        directoryKind: "isolated",
      };
    }
    index++;
  }

  return decisions;
}

/** One row's path presentation inside a virtualized list. The directory line
 *  is owned by a single row of a run; every row in the run shows only the
 *  remainder. The plan is derived from the full row list, never from the
 *  mounted window, so a window shift cannot change which row owns a directory
 *  or whether a row is shortened at all. */
interface WindowedPathPlanEntry {
  /** 主行显示的路径（摘取后的剩余段）；null＝保持完整路径。 */
  displayPath: string | null;
  /** 灰字目录（含尾斜杠）；null＝这一行不摘取。 */
  directory: string | null;
  /** 这一行是否拥有上方那条灰字目录行。同一段只有段首行拥有。 */
  directoryOwner: boolean;
}

/** Segment count without splitting: the windowed plan only needs "is the depth
 *  at least/most N", and a 50k-row list must stay allocation-light. */
function countPathSegments(path: string): number {
  let segments = 0;
  let inSegment = false;
  for (let index = 0; index < path.length; index++) {
    if (path[index] === "/") {
      if (inSegment) {
        segments++;
        inSegment = false;
      }
    } else {
      inSegment = true;
    }
  }
  return segments + (inSegment ? 1 : 0);
}

/** Two-path common directory prefix without splitting either path. Matches
 *  `commonDirPrefix` for the pair case (it stops before the shorter path's
 *  final segment) and avoids two arrays per row on large lists. */
function commonDirPrefixOfPair(left: string, right: string): string {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left[index] === right[index]) index++;
  if (index === 0) return "";
  const slash = left.lastIndexOf("/", index - 1);
  return slash >= 0 ? left.slice(0, slash + 1) : "";
}

/** Split at the last separator, keeping a folder's trailing slash on the leaf.
 *  `parentPath` cannot serve here because a folder path ends with `/` and its
 *  parent is one level higher than `lastIndexOf("/")` would suggest. */
function splitWindowedPath(
  path: string,
): { directory: string; leaf: string } | null {
  const body = path.endsWith("/") ? path.slice(0, -1) : path;
  const cut = body.lastIndexOf("/");
  if (cut < 0) return null;
  return {
    directory: body.slice(0, cut + 1),
    leaf: path.slice(cut + 1),
  };
}

/**
 * Build the two-line gray-directory plan for a virtualized list.
 *
 * The measured adaptive pass cannot run here: its output depends on adjacent
 * mounted rows, and its extra directory element would sit outside the scroll
 * offset model. This plan is data-only and deterministic:
 *
 * - an adjacent run shares one directory line when the common prefix has at
 *   least two segments and every remainder has at most two segments (one
 *   parent plus the leaf);
 * - otherwise a row whose parent has at least two segments owns its own line;
 * - rows without a path, or with shallow paths, keep the full path.
 *
 * No text width is measured here; the directory text is tail-fitted when the
 * row mounts, which never changes the row height.
 */
export function buildWindowedPathPlan(
  paths: readonly (string | null)[],
): WindowedPathPlanEntry[] {
  const entries = paths.map<WindowedPathPlanEntry>(() => ({
    displayPath: null,
    directory: null,
    directoryOwner: false,
  }));
  let index = 0;
  while (index < paths.length) {
    const path = paths[index];
    if (!path) {
      index++;
      continue;
    }
    const next = paths[index + 1];
    const shared = next ? commonDirPrefixOfPair(path, next) : "";
    if (shared && countPathSegments(shared) >= 2) {
      let end = index + 1;
      while (end + 1 < paths.length && paths[end + 1]?.startsWith(shared)) {
        end++;
      }
      let sharedFits = true;
      for (let cursor = index; cursor <= end; cursor++) {
        const current = paths[cursor];
        if (!current) {
          sharedFits = false;
          break;
        }
        const rest = trimFilePathPrefix(current, shared);
        if (!rest || countPathSegments(rest) > 2) {
          sharedFits = false;
          break;
        }
      }
      if (sharedFits) {
        for (let cursor = index; cursor <= end; cursor++) {
          entries[cursor] = {
            displayPath: trimFilePathPrefix(paths[cursor]!, shared),
            directory: cursor === index ? shared : null,
            directoryOwner: cursor === index,
          };
        }
        index = end + 1;
        continue;
      }
    }
    const parts = splitWindowedPath(path);
    if (parts && countPathSegments(parts.directory) >= 2) {
      entries[index] = {
        displayPath: parts.leaf,
        directory: parts.directory,
        directoryOwner: true,
      };
    }
    index++;
  }
  return entries;
}

/** Per-row content identity: the same five fields the list renders, so a
 *  re-completed path (new entry, same path) produces a different key and the
 *  diff moves the row to the top instead of leaving stale content behind. */
function completedFileRowKey(
  file: Pick<FileProgress, "path" | "sourcePath" | "status" | "actionType" | "reason">,
): string {
  return `${file.path}\u0000${file.sourcePath ?? ""}\u0000${file.status}\u0000${file.actionType ?? ""}\u0000${file.reason ?? ""}`;
}

interface CompletedFileRowsDiff {
  /** Rows to insert at the top, newest first. */
  prepend: FileProgress[];
  /** Rendered paths that must leave the list (re-completed or retired). */
  removePaths: string[];
  /** Ledger state after applying this diff. */
  nextLedger: Map<string, string>;
}

/** Incremental mount diff for the read-only completed-file list.
 *
 *  The visible list is newest first and deduped by path (a later completion
 *  of the same path supersedes the older row). Comparing the previous
 *  path→row-key ledger against the desired order yields the minimal DOM
 *  operations: prepend new rows, remove re-completed or cap-retired rows.
 *  Completed entries are normally append-only, but a shared checkpoint that
 *  fails to commit rewrites the same file's row to failed in place
 *  (sync-progress.revertCompletedFile), so a row key can change without a new
 *  entry arriving. */
export function diffCompletedFileRows(
  ledger: ReadonlyMap<string, string>,
  files: readonly FileProgress[],
): CompletedFileRowsDiff {
  const newestByPath = new Map<string, FileProgress>();
  const order: string[] = [];
  for (let i = files.length - 1; i >= 0; i--) {
    const file = files[i];
    if (newestByPath.has(file.path)) continue;
    newestByPath.set(file.path, file);
    order.push(file.path);
  }

  const prepend: FileProgress[] = [];
  const removePaths: string[] = [];
  const nextLedger = new Map<string, string>();
  for (const path of order) {
    const file = newestByPath.get(path);
    if (!file) continue;
    const key = completedFileRowKey(file);
    nextLedger.set(path, key);
    const previous = ledger.get(path);
    if (previous === key) continue;
    if (previous !== undefined) removePaths.push(path);
    prepend.push(file);
  }
  for (const path of ledger.keys()) {
    if (!nextLedger.has(path)) removePaths.push(path);
  }
  return { prepend, removePaths, nextLedger };
}

/** How many completed rows are mounted at once. The rest stay in the model and
 *  are reported by one summary line: a 200px list cannot show thousands, and
 *  mounting them makes every later append re-lay out the whole list. */
const COMPLETED_ROW_DISPLAY_LIMIT = 300;

export function selectCompletedDisplayRows(
  files: readonly FileProgress[],
  limit = COMPLETED_ROW_DISPLAY_LIMIT,
): { rows: FileProgress[]; omitted: number } {
  const seen = new Set<string>();
  const rows: FileProgress[] = [];
  for (let i = files.length - 1; i >= 0; i--) {
    const file = files[i];
    if (seen.has(file.path)) continue;
    seen.add(file.path);
    if (rows.length < limit) rows.push(file);
  }
  return { rows, omitted: Math.max(0, seen.size - rows.length) };
}

interface SyncPlanDisplayGroup {
  group: SyncActionGroup;
  labelKey: keyof LocaleStrings;
  items: PlanReviewItem[];
}

/** A completed row that only records "excluded by configuration" (size limit
 *  or ignored path). It performs no work, so it never counts toward the run's
 *  progress numbers and the list folds it into one collapsed group
 *  (2026-10-25 拍板). */
function isConfigurationSkipFile(
  file: Pick<FileProgress, "actionType">,
): boolean {
  return isConfigurationSkipAction(file.actionType);
}

export function partitionCompletedProgressRows(
  files: readonly FileProgress[],
): { action: FileProgress[]; skipped: FileProgress[] } {
  const action: FileProgress[] = [];
  const skipped: FileProgress[] = [];
  for (const file of files) {
    (isConfigurationSkipFile(file) ? skipped : action).push(file);
  }
  return { action, skipped };
}

/**
 * The "completed" subtitle counts real actions only. `completedCount` is the
 * executor's true completed total (the retained row list caps successes), and
 * size/ignored-path rows are never trimmed, so counting them in the retained
 * list gives the exact amount to subtract.
 */
export function resolveCompletedActionCount(
  state: Readonly<SyncProgressState>,
): number {
  const skipped = state.completedFiles.reduce(
    (count, file) => count + (isConfigurationSkipFile(file) ? 1 : 0),
    0,
  );
  return Math.max(0, state.completedCount - skipped);
}

/**
 * History fold rows for one round: the rows that round actually emitted (a new
 * skip's first sighting) plus the retained path list, so every entry can expand
 * the same fold even after the sidebar stops re-emitting stable skips
 * (2026-10-25 拍板). `total` keeps the round's true skip count and `omitted`
 * reports the remainder beyond `MAX_HISTORY_SKIP_PATHS`.
 */
export function collectHistorySkipRows(args: {
  files: readonly FileProgress[];
  skipPaths: unknown;
  total?: number;
}): { rows: FileProgress[]; total: number; omitted: number } {
  const byPath = new Map<string, FileProgress>();
  for (const file of partitionCompletedProgressRows(args.files).skipped) {
    byPath.set(file.path, file);
  }
  for (const path of normalizeHistorySkipPaths(args.skipPaths)) {
    if (byPath.has(path)) continue;
    byPath.set(path, {
      path,
      status: "skip",
      actionType: SyncActionType.SkipLargeFile,
    });
  }
  const rows = [...byPath.values()];
  const total = Math.max(args.total ?? 0, rows.length);
  return { rows, total, omitted: Math.max(0, total - rows.length) };
}

export function shouldAutoRebuildPlanReview(
  counts: SyncViewContentKeyInput["planReviewCounts"],
  items: readonly PlanReviewItem[],
): boolean {
  if (!counts || items.length > 0) return false;
  return counts.uploads
    + counts.downloads
    + (counts.folders ?? 0)
    + counts.deletes
    + counts.conflicts
    + counts.skipped > 0;
}

export function resolvePlanReviewDetailsState(
  detailsMissing: boolean,
  recoveryInFlight: boolean,
): "ready" | "recovering" | "retry" {
  if (!detailsMissing) return "ready";
  return recoveryInFlight ? "recovering" : "retry";
}

/**
 * 计划在侧栏展示期间被重新生成过（本会话）。
 *
 * 只对激活类审阅（`reviewKind` 存在）成立：该家族的审阅修订号由 hold 的
 * 幂等暂存守卫维护——计划事实全同则原样返回、不涨号——所以「修订号前进」
 * 就等于「用户正看着的这份计划被换过」，与确认被拒是同一个不变量。普通审阅
 * 的修订号每次重写计划都会 +1（计划没变也涨），口径不同，且其「同步计划已
 * 更新」弹框本就正常出现，不在此列。首次展示（无基线）恒 false。
 */
export function isPlanReviewRefreshedSinceShown(input: {
  reviewKind: string | null | undefined;
  currentRevision: number;
  baselineRevision: number | null;
}): boolean {
  return input.reviewKind != null
    && input.baselineRevision !== null
    && input.currentRevision > input.baselineRevision;
}

/** How many adaptive-path rows one pass plans before the list is scrolled.
 *  The completed list is newest-first and only ~200px tall, so the newest
 *  chunk is all that is visible; the rest is planned in chunks on scroll. This
 *  bounds a per-file pass to a constant instead of the retained row count. */
const ADAPTIVE_PATH_PLAN_CHUNK = 300;

/**
 * Invisible text for the row-height probes. It is only ever set on a detached,
 * hidden probe that is removed right after measuring, and it is kept off the
 * call sites as a literal so the sentence-case UI lint cannot read it as copy.
 */
const PLAN_ROW_PROBE_TEXT = "measure";

interface SyncPlanDisplayRow {
  /** Stable identity for the mounted row; also the key for its open state. */
  key: string;
  item: PlanReviewItem;
  /** Plugin bundle this conflict row stands for: a community plugin, or
   *  EasySync's own three files, when it does. */
  pluginConflict: { pluginId: string; items: SyncPlanItem[] } | null;
}

/**
 * Resolve a group's plan items into the DOM rows they actually produce. One
 * bundle conflict renders a single row for the whole bundle (a community
 * plugin, or EasySync's own files) — the first member in plan order wins —
 * and an item whose conflict or delete detail is missing degrades to a plain
 * row. Deriving the rows from the whole group keeps that choice independent
 * of which items the current scroll window happens to contain.
 */
export function buildSyncPlanDisplayRows(
  items: readonly PlanReviewItem[],
  conflictByPath: ReadonlyMap<string, SyncPlanItem>,
  deleteByPath: ReadonlyMap<string, SyncPlanItem>,
  pluginConflictByPath: ReadonlyMap<string, {
    pluginId: string;
    items: SyncPlanItem[];
  }>,
): SyncPlanDisplayRow[] {
  const rows: SyncPlanDisplayRow[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    let key: string;
    let pluginConflict: SyncPlanDisplayRow["pluginConflict"] = null;
    if (item.type === SyncActionType.Conflict && conflictByPath.has(item.path)) {
      pluginConflict = pluginConflictByPath.get(item.path) ?? null;
      key = pluginConflict
        ? `plugin:${pluginConflict.pluginId}`
        : `conflict:${item.path}`;
    } else if (
      item.type === SyncActionType.ConfirmLocalDelete
      && deleteByPath.has(item.path)
    ) {
      key = `delete:${item.path}`;
    } else {
      key = `row:${item.type}:${item.path}`;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ key, item, pluginConflict });
  }
  return rows;
}

/** The single path a plan row stands for; a plugin-bundle row represents many
 *  files and keeps its name-only presentation. */
function planDisplayRowPath(row: SyncPlanDisplayRow): string | null {
  return row.pluginConflict ? null : row.item.path;
}

/** Folder planner rows whose visible content is a real user decision. They
 *  follow the same default-open rule as conflicts and pending deletes: the
 *  reason and the only exit must not hide behind a collapsed row. File-level
 *  identity rows and device-level rows keep their existing behaviour. */
const FOLDER_DECISION_ISSUE_CODES: ReadonlySet<string> = new Set([
  "unanchored-shared-folder",
  "anchored-folder-missing-local",
  "anchored-folder-missing-remote",
  "folder-location-choice",
  "local-rename-evidence-conflict",
  "local-subtree-changed",
  "remote-subtree-changed",
  "target-occupied",
  "parent-chain-incomplete",
  "released-files-in-folder",
]);

function issueCodeFromRowKey(key: string): string | undefined {
  if (!key.startsWith("issue:")) return undefined;
  const code = key.split(":")[2];
  return code && code.length > 0 ? code : undefined;
}

/** 决策行＝折叠里藏着该条目唯一出口的行（冲突、插件捆绑冲突、插件待决策、
 *  待确认删除、更新提示、文件夹身份/位置决策）；只读行（问题、跳过、普通计划行）
 *  的出口在顶部主动作或自动轮次，不靠行内展开。key 前缀就是行身份族，见两处
 *  build*DisplayRows。 */
export function isDecisionRowKey(key: string): boolean {
  return key.startsWith("conflict:")
    || key.startsWith("delete:")
    || key.startsWith("plugin:")
    || key.startsWith("adoption:")
    // 片④ 本机独有条目：唯一出口（「上传到云端」）只在展开区。
    || key.startsWith("localOnly:")
    // 更新提示行：唯一出口（「去更新」）只在展开区，默认展开（2026-10-28 拍板）。
    || key.startsWith("update:")
    // 文件夹决策行：原因与唯一出口在展开区，默认展开（2026-12-04 用户目测）。
    || FOLDER_DECISION_ISSUE_CODES.has(issueCodeFromRowKey(key) ?? "")
    // 仓库改名行同样把原因和宿主更名出口放在展开区，且没有可替代的顶部动作。
    || isVaultRenameIssueCode(issueCodeFromRowKey(key));
}

/** 成批的待确认删除：同一区域会出现两条及以上逐条删除行——与界面给出批量
 *  删除入口的同一条件。成批时该区域的出口是批量入口，逐条行不再默认展开。 */
export function isBatchedDeleteSet(keys: readonly string[]): boolean {
  let count = 0;
  for (const key of keys) {
    if (!key.startsWith("delete:")) continue;
    count += 1;
    if (count > 1) return true;
  }
  return false;
}

/** 成批的本机独有条目：与批量删除同一判据（≥2 条才给批量入口），批量入口
 *  出现时逐条行不再默认展开——同一屏里一个出口就够了。 */
export function isBatchedLocalOnlySet(keys: readonly string[]): boolean {
  let count = 0;
  for (const key of keys) {
    if (!key.startsWith("localOnly:")) continue;
    count += 1;
    if (count > 1) return true;
  }
  return false;
}

/** 成批的普通文件冲突：≥2 条可批量处理的文件冲突才给批量入口。插件整包与
 *  受管设置不进入这一族（整包中途失败会留下混装三件套；受管设置覆盖前没有
 *  本机留档），逐条行保持原出口。 */
export function isBatchedConflictSet(keys: readonly string[]): boolean {
  let count = 0;
  for (const key of keys) {
    if (!key.startsWith("conflict:")) continue;
    count += 1;
    if (count > 1) return true;
  }
  return false;
}

/** 本条冲突是否允许进入批量：插件目录整棵（含插件 data.json）与 Obsidian
 *  受管设置文件排除，其余普通文件冲突可批量。 */
export function isConflictBatchExcludedPath(
  path: string,
  configDir: string,
): boolean {
  const normalizedDir = normalizeVaultPathKey(configDir).replace(/\/+$/, "");
  if (!normalizedDir) return false;
  const normalizedPath = normalizeVaultPathKey(path);
  const pluginsPrefix = `${normalizedDir}/plugins/`;
  if (
    normalizedPath === `${normalizedDir}/plugins`
    || normalizedPath.startsWith(pluginsPrefix)
  ) return true;
  return isObsidianManagedConfigPath(path, normalizedDir);
}

/** 从待处理冲突条目中取出可批量处理的普通文件冲突（保持原显示顺序）。 */
export function collectBatchConflictItems(
  conflictEntries: readonly BundleConflictReviewEntry[],
  configDir: string,
): SyncPlanItem[] {
  return conflictEntries
    .filter((entry): entry is { kind: "file"; item: SyncPlanItem } =>
      entry.kind === "file"
      && !isConflictBatchExcludedPath(entry.item.path, configDir))
    .map((entry) => entry.item);
}

/** 决策行的类别默认态：决策行默认展开，出口第一眼可见；成批出现的待确认
 *  删除与成批出现的本机独有条目默认收起（这两类各有自己的批量入口）。
 *  只读行不在此列（它们没有行身份，也不会被写成展开态）。 */
export function resolveDecisionRowDefaultOpen(
  key: string,
  options: {
    deleteRowsBatched?: boolean;
    localOnlyRowsBatched?: boolean;
  } = {},
): boolean {
  if (!isDecisionRowKey(key)) return false;
  if (key.startsWith("delete:")) return options.deleteRowsBatched !== true;
  if (key.startsWith("localOnly:")) return options.localOnlyRowsBatched !== true;
  return true;
}

export function buildSyncPlanDisplayGroups(
  items: readonly PlanReviewItem[],
): SyncPlanDisplayGroup[] {
  const groups = new Map<SyncActionGroup, SyncPlanDisplayGroup & { order: number }>();
  for (const item of items) {
    const presentation = resolveSyncActionPresentation(item.type);
    const existing = groups.get(presentation.group);
    if (existing) {
      existing.items.push(item);
      continue;
    }
    groups.set(presentation.group, {
      group: presentation.group,
      labelKey: presentation.groupLabelKey,
      order: presentation.groupOrder,
      items: [item],
    });
  }
  return [...groups.values()]
    .sort((left, right) => left.order - right.order)
    .map(({ order: _order, ...group }) => group);
}

export function resolveFileProgressPresentation(
  file: Pick<FileProgress, "path" | "sourcePath" | "status" | "actionType" | "deferred">,
): { icon: string; labelKey: keyof LocaleStrings | null } {
  const action = file.actionType
    ? resolveSyncActionPresentation(file.actionType)
    : null;
  const result = resolveFileProgressChipKey(file);
  return {
    icon: result === "syncView.fileStatus.error"
      ? FILE_STATUS_ICONS.error
      : file.deferred === true && file.actionType === SyncActionType.Download
        ? "rotate-cw"
        : action?.icon ?? FILE_STATUS_ICONS[file.status],
    labelKey: result,
  };
}

/**
 * History-only compatibility for entries written before `FileProgress.deferred`
 * existed. Old download-race deferrals were persisted as `status:"error"` with
 * no error count (the race was only counted in `entry.deferred`). The report
 * helper treats those rows as deferred when the entry has a deferral count and
 * zero errors; mirror that rule for the sidebar without changing the persisted
 * entry or relabelling a mixed round's real failures.
 */
export function withLegacyDeferredHistoryMarkers(
  entry: Pick<SyncHistoryEntry, "deferred" | "errors" | "files">,
): FileProgress[] {
  const deferredCount = Math.max(0, entry.deferred ?? 0);
  if (deferredCount <= 0 || (entry.errors ?? 0) !== 0) {
    return entry.files;
  }
  return entry.files.map((file) =>
    file.deferred === undefined && file.status === "error"
      ? { ...file, deferred: true }
      : file);
}

function resolveFileProgressChipKey(
  file: Pick<FileProgress, "path" | "sourcePath" | "status" | "actionType" | "deferred">,
): keyof LocaleStrings | null {
  if (
    file.actionType === SyncActionType.AuthExpired
    || file.actionType === SyncActionType.RecreateRemoteScope
  ) {
    return null;
  }
  if (isDeferredFileProgress(file)) return "syncView.fileStatus.notSynced";
  if (
    file.actionType === SyncActionType.RetryLater
    || file.actionType === SyncActionType.FolderDeferred
  ) {
    return "syncView.fileStatus.notSynced";
  }
  if (
    file.actionType === SyncActionType.SkipLargeFile
    || file.actionType === SyncActionType.SkipIgnoredPath
    || file.actionType === SyncActionType.SkipOneDriveInvalidName
  ) {
    return "syncView.fileStatus.skip";
  }
  if (file.status === "error") return "syncView.fileStatus.error";

  switch (file.actionType) {
    case SyncActionType.Upload:
      return "syncView.fileStatus.upload";
    case SyncActionType.Download:
      return "syncView.fileStatus.download";
    case SyncActionType.CreateRemoteFolder:
    case SyncActionType.CreateLocalFolder:
      return "syncView.fileStatus.create";
    case SyncActionType.MoveRemoteFolder:
    case SyncActionType.MoveLocalFolder:
    case SyncActionType.RenameRemote:
    case SyncActionType.MoveLocalFile:
      if (!file.sourcePath || file.sourcePath === file.path) return null;
      return parentPath(file.sourcePath) === parentPath(file.path)
        ? "syncView.fileStatus.rename"
        : "syncView.fileStatus.move";
    case SyncActionType.DeleteRemoteFolder:
    case SyncActionType.DeleteLocalFolder:
    case SyncActionType.DeleteRemote:
    case SyncActionType.DeleteLocal:
      return "syncView.fileStatus.delete";
    case SyncActionType.ConfirmLocalDelete:
      return file.status === "delete"
        ? "syncView.fileStatus.delete"
        : "syncView.fileStatus.pendingConfirmation";
    case SyncActionType.Conflict:
      return file.status === "conflict"
        ? "syncView.fileStatus.conflict"
        : null;
    case undefined:
      if (file.status === "upload") return "syncView.fileStatus.upload";
      if (file.status === "download") return "syncView.fileStatus.download";
      if (file.status === "delete") return "syncView.fileStatus.delete";
      return null;
    default:
      return null;
  }
}

export function formatFileProgressLabel(
  file: Pick<FileProgress, "path" | "sourcePath" | "status" | "actionType" | "deferred">,
  t: (key: string) => string,
): string | null {
  const presentation = resolveFileProgressPresentation(file);
  return presentation.labelKey ? t(presentation.labelKey) : null;
}

export function formatPendingIssueChipLabel(
  issue: Pick<PendingIssue, "actionType" | "issueCode">,
  t: (key: string) => string,
): string | null {
  const actionType = issue.actionType;
  if (
    actionType === SyncActionType.AuthExpired
    || actionType === SyncActionType.RecreateRemoteScope
  ) {
    return null;
  }
  if (
    issue.issueCode !== undefined
    && FOLDER_DECISION_ISSUE_CODES.has(issue.issueCode)
  ) {
    return t("syncView.fileStatus.pendingConfirmation");
  }
  if (
    actionType === SyncActionType.RetryLater
    || actionType === SyncActionType.FolderDeferred
  ) {
    return t("syncView.fileStatus.notSynced");
  }
  if (
    actionType === SyncActionType.SkipLargeFile
    || actionType === SyncActionType.SkipIgnoredPath
    || actionType === SyncActionType.SkipOneDriveInvalidName
  ) {
    return t("syncView.fileStatus.skip");
  }
  return t("syncView.fileStatus.error");
}

/** True when the latest completed round stopped before ordinary planning, so
 *  the visible folder rows were not re-evaluated by that round. Plan-review
 *  pauses are excluded: the body switches to the plan section instead of
 *  showing these rows. */
export function resolveLastRunStalled(
  history: readonly SyncHistoryEntry[],
): boolean {
  const latest = latestVisibleSyncHistoryEntry(history) ?? history[0];
  return latest?.runFacts?.ordinaryPlanning === "not-entered"
    && latest.runFacts.planReviewPaused !== true;
}

/** Folder decision rows keep their "pending confirmation" chip normally; when
 *  the latest round stalled before planning, the truthful chip is "not checked
 *  this round" so the user does not read an old row as fresh. */
export function resolvePendingIssueChipLabel(
  issue: Pick<PendingIssue, "actionType" | "issueCode">,
  stalled: boolean,
  t: (key: string) => string,
): string | null {
  if (
    stalled
    && issue.issueCode !== undefined
    && FOLDER_DECISION_ISSUE_CODES.has(issue.issueCode)
  ) {
    return t("syncView.fileStatus.notRechecked");
  }
  return formatPendingIssueChipLabel(issue, t);
}

/**
 * Body of the shared-folder identity confirmation. The user is asked to answer
 * one question ("merge these two folders?"), so the dialog first shows the
 * merge profile the planner already computed: how much is provably identical,
 * what needs individual review, what only one side has, and how much would
 * move. The counts come from the frozen snapshot, so they cannot drift between
 * opening and confirming.
 */
export function sharedFolderIdentityConfirmLines(
  snapshot: Pick<SharedFolderIdentityResolutionSnapshotV1, "path" | "summary">,
  t: (key: string, params?: Record<string, string | number>) => string,
): string[] {
  const summary = snapshot.summary;
  const merge = summary.merge;
  const lines = [
    t("syncView.sharedFolderIdentity.confirmIntro", { path: snapshot.path }),
    t("syncView.sharedFolderIdentity.confirmSameContent", {
      count: merge.sameContentFiles,
    }),
    t("syncView.sharedFolderIdentity.confirmNeedsReview", {
      count: merge.needsReviewFiles,
    }),
    t("syncView.sharedFolderIdentity.confirmUnique", {
      localOnly: merge.localOnlyFiles,
      remoteOnly: merge.remoteOnlyFiles,
    }),
    t("syncView.sharedFolderIdentity.confirmTransfer", {
      count: merge.transferFiles,
      size: formatFileSize(merge.transferBytes),
    }),
  ];
  if (merge.releasedRemoteOnlyFiles > 0) {
    lines.push(t("syncView.sharedFolderIdentity.confirmReleased", {
      count: merge.releasedRemoteOnlyFiles,
    }));
  }
  if (summary.localFiles === 0 && summary.localFolders === 0) {
    lines.push(t("syncView.sharedFolderIdentity.confirmLocalEmpty"));
  }
  if (summary.remoteFiles === 0 && summary.remoteFolders === 0) {
    lines.push(t("syncView.sharedFolderIdentity.confirmRemoteEmpty"));
  }
  lines.push(t("syncView.sharedFolderIdentity.confirmOutcome"));
  return lines;
}

type BundleConflictReviewEntry =
  | { kind: "file"; item: SyncPlanItem }
  | {
      kind: "bundle";
      pluginId: string;
      items: SyncPlanItem[];
    };

/** Preserve first-seen order while presenting one row per bundle: one for a
 *  community plugin, and one for EasySync's own three bundle files (which
 *  would otherwise show up as bare config paths the user cannot place). */
export function groupBundleConflictReviews(
  conflicts: readonly SyncPlanItem[],
  configDir: string,
): BundleConflictReviewEntry[] {
  const pluginItems = new Map<string, SyncPlanItem[]>();
  for (const item of conflicts) {
    const parsed = parseCommunityPluginBundlePath(item.path, configDir);
    if (!parsed) continue;
    const items = pluginItems.get(parsed.pluginId) ?? [];
    items.push(item);
    pluginItems.set(parsed.pluginId, items);
  }
  const emitted = new Set<string>();
  const result: BundleConflictReviewEntry[] = [];
  for (const item of conflicts) {
    const parsed = parseCommunityPluginBundlePath(item.path, configDir);
    if (!parsed) {
      result.push({ kind: "file", item });
      continue;
    }
    if (emitted.has(parsed.pluginId)) continue;
    emitted.add(parsed.pluginId);
    result.push({
      kind: "bundle",
      pluginId: parsed.pluginId,
      items: pluginItems.get(parsed.pluginId) ?? [item],
    });
  }
  return result;
}

export const SYNC_VIEW_TYPE = "easy-sync-detail";

/** Whether the sidebar's live sampler has anything to observe right now.
 *  A running round/side action, a cloud reading inside its freshness window,
 *  or a LAN transfer actually moving bytes needs the cadence; an idle view or
 *  a connected-but-silent LAN session does not (phase changes refresh it
 *  directly), so an open-but-idle sidebar can leave the host timer list
 *  alone. */
export function shouldRunSyncViewLiveTicker(
  progress: Readonly<SyncProgressState>,
  fullSyncRunning: boolean,
  sideActionRunning: boolean,
  hasLiveTransferSignal: boolean,
): boolean {
  return isAnySyncActivityRunning(progress, fullSyncRunning, sideActionRunning)
    || hasLiveTransferSignal;
}

export function buildSyncViewContentKey(
  historyExpanded: boolean,
  input: SyncViewContentKeyInput,
): string {
  const authKey = `auth:${input.isInitializing ? 1 : 0}:${input.isLoggedIn ? 1 : 0}:${input.isPending ? 1 : 0}:${input.sessionPending ? 1 : 0}`;
  const runKey = `run:${input.isRunning ? 1 : 0}:${input.canCancel ? 1 : 0}:${input.syncEntryInProgress ? 1 : 0}`;
  const recovery = input.mutationRecovery;
  const recoveryKey = recovery
    ? `recovery:${recovery.kind}:${recovery.total}:${recovery.settled}:${recovery.remaining}:${recovery.retryAt ?? ""}:${recovery.blockReason ?? ""}:${recovery.blockedOperationId ?? ""}:${recovery.manualResolutionAvailable ? 1 : 0}:${recovery.firstPath ?? ""}`
    : "recovery:none";
  const historyIds = input.history.map((entry) => {
    const itemRecovery = entry.recovery;
    const scopeRecovery = entry.remoteScopeRecovery;
    const messageKey = JSON.stringify(entry.message ?? "");
    const runFactsKey = entry.runFacts
      ? `${entry.runFacts.termination}:${entry.runFacts.ordinaryPlanning}:${entry.runFacts.userFileChanges}`
      : "legacy";
    const scopeRecoveryKey = scopeRecovery
      ? `${scopeRecovery.operationFingerprint}:${scopeRecovery.protocolPreflight}:${scopeRecovery.total}:${scopeRecovery.verifiedThisRun}:${scopeRecovery.reused}:${scopeRecovery.invalidated}:${scopeRecovery.remaining}:${scopeRecovery.failureStage ?? ""}:${scopeRecovery.firstFailurePath ?? ""}`
      : "";
    // 文件夹排除快照属于当轮历史事实：出现/消失/内容变化都要触发整屏重建。
    const excludedFoldersKey = entry.excludedFolders
      ? `${entry.excludedFoldersTotal ?? entry.excludedFolders.length}:${entry.excludedFolders.join("|")}`
      : "";
    return itemRecovery
      ? `${entry.id}:${entry.status}:${messageKey}:${runFactsKey}:${excludedFoldersKey}:${itemRecovery.state}:${itemRecovery.total}:${itemRecovery.settled}:${itemRecovery.remaining}:${itemRecovery.retryAt ?? ""}:${itemRecovery.blockReason ?? ""}:${scopeRecoveryKey}`
      : `${entry.id}:${entry.status}:${messageKey}:${runFactsKey}:${excludedFoldersKey}:${scopeRecoveryKey}`;
  }).join("|");
  const historyKey = historyExpanded ? `history:open:${historyIds}` : "history:closed";
  // 更新提示行（pending 区尾部、计划审阅与核对体态的内容尾部）都只在整屏
  // 重建时挂载：提示的出现、消失与版本文案变化必须进指纹，否则重建会被跳过
  // （pending 体态已由 localOnlyRows 同族修复，2026-10-13 补齐本行）。
  const updateKey = input.updatePrompt
    ? `update:${input.updatePrompt.latest}:${input.updatePrompt.current}`
    : "update:none";
  // S4 逐项终局判定：结论本身可能就是这一轮唯一的可见变化（记录与待办行
  // 都没动），所以与 updatePrompt 同族进指纹。
  const terminationKey = `termination:${input.itemTerminationKey ?? ""}`;
  if (input.bodyMode === "plan") {
    const counts = input.planReviewCounts
      ? `${input.planReviewCounts.uploads},${input.planReviewCounts.downloads},${input.planReviewCounts.folders ?? 0},${input.planReviewCounts.deletes},${input.planReviewCounts.conflicts},${input.planReviewCounts.skipped},${input.planReviewCounts.localOnlyCopies ?? 0}`
      : "";
    return `plan:${authKey}:${runKey}:${recoveryKey}:${counts}:details:${input.planReviewDetailsState}:revision:${input.planReviewRevision}:${updateKey}:${historyKey}`;
  }
  if (input.bodyMode === "progress") {
    const scopeRecovery = input.progress.recoveryVerification;
    const progressStructure = input.progress.total > 0
      || (scopeRecovery?.total ?? 0) > 0
      ? "determinate"
      : "indeterminate";
    const scopeRecoveryKey = scopeRecovery
      ? `${scopeRecovery.operationFingerprint}:${scopeRecovery.protocolPreflight}:${scopeRecovery.total}:${scopeRecovery.verifiedThisRun}:${scopeRecovery.reused}:${scopeRecovery.invalidated}:${scopeRecovery.remaining}:${scopeRecovery.failureStage ?? ""}:${scopeRecovery.firstFailurePath ?? ""}`
      : "none";
    return `progress:${authKey}:${runKey}:${recoveryKey}:${input.progress.phase}:${progressStructure}:scope-proof:${scopeRecoveryKey}:${historyKey}`;
  }
  if (input.bodyMode === "pending") {
    const issues = (input.pendingIssueGroups ?? groupPendingIssuesForReview(input.pendingIssues))
      .map(({ issue, nestedIssues }) =>
        `${issue.actionType}:${issue.issueCode ?? ""}:${issue.path}:${issue.updatedAt}:${issue.reason ?? ""}:nested:${nestedIssues.map((nested) => nested.path).join(",")}`)
      .join("|");
    const conflicts = input.conflicts
      .map((item) => `${item.type}:${item.path}:${item.reason ?? ""}`)
      .join("|");
    const deletes = input.pendingDeletes
      .map((item) => `${item.type}:${item.path}:${item.reason ?? ""}`)
      .join("|");
    const adoption = (input.adoptionRows ?? [])
      .map((row) =>
        `${row.pluginId}:${row.displayName}:${row.desktopOnly ? 1 : 0}`
      )
      .join("|");
    // 本机独有条目：行事实全进指纹——显示路径、行 key 与忽略键（均取
    // `targetPath`）、原 `path` 与类别。待处理区行会再按 `isSideActionQueued`
    // 过滤，但那份过滤只会与 runKey（isRunning）同时变化——有排队项时
    // `hasSideActionsInFlight` 必为真——所以未过滤集合足够。
    const localOnly = (input.localOnlyRows ?? [])
      .map((row) => `${row.path}:${row.targetPath}:${row.kind}`)
      .join("|");
    // 运行中的完成列表在待处理体态是「整屏重建挂载」的内容（见
    // `resolveSyncViewProgressPanelVisibility`）：这一位只记「该不该挂面板」。
    // 每个完成文件不进指纹——增量补行（appendNewFileRows）负责那些变化，
    // 否则每完成一个文件都整屏重建，用户正在连点的行会被换掉。
    const progressPanel = input.isRunning && input.progress.total > 0 ? 1 : 0;
    return `pending:${authKey}:${runKey}:panel:${progressPanel}:${recoveryKey}:${issues}:${conflicts}:${deletes}:adoption:${adoption}:localOnly:${localOnly}:${updateKey}:${terminationKey}:${historyKey}`;
  }
  if (input.bodyMode === "recovery") {
    return `recovery:${authKey}:${runKey}:${recoveryKey}:${updateKey}:${terminationKey}:${historyKey}`;
  }
  return `idle:${authKey}:${runKey}:${recoveryKey}:${input.lastSyncTime}:${historyKey}`;
}

/** Format byte progress as "downloaded/total unit" with unit shown once. */
function formatByteProgress(downloaded: number, total: number): string {
  if (total >= 1_048_576) return `${(downloaded/1_048_576).toFixed(1)}/${(total/1_048_576).toFixed(1)} MB`;
  if (total >= 1_024) return `${Math.round(downloaded/1_024)}/${Math.round(total/1_024)} KB`;
  return `${downloaded}/${total} B`;
}

export function syncViewProgressPercent(state: Readonly<SyncProgressState>): number {
  if (state.total <= 0) return 0;
  return Math.min(
    100,
    Math.round((resolveRoundProgressCurrent(state) / state.total) * 100),
  );
}

function configureFilePath(
  root: HTMLElement,
  pathEl: HTMLElement,
  path: string,
  adaptive: boolean,
): void {
  pathEl.setText(path);
  pathEl.setAttribute("aria-label", path);
  setTooltip(pathEl, path);
  if (!adaptive) return;
  root.addClass("easy-sync-path-layout-item");
  pathEl.addClass("easy-sync-adaptive-path");
  pathEl.dataset.easySyncFullPath = path;
}

function renderFileRow(
  file: FileProgress,
  list: HTMLElement,
  t: (key: string) => string,
  adaptive: boolean,
): HTMLElement {
  const row = list.createDiv("easy-sync-file-row");
  row.dataset.easySyncCompletedPath = file.path;
  const icon = row.createSpan("easy-sync-file-icon");
  const presentation = resolveFileProgressPresentation(file);
  setIcon(icon, presentation.icon);
  const pathEl = row.createSpan("easy-sync-file-path");
  configureFilePath(row, pathEl, file.path, adaptive);
  const chipLabel = formatFileProgressLabel(file, t);
  if (chipLabel) row.createSpan("easy-sync-tree-chip").setText(chipLabel);
  if (file.reason) row.createDiv("easy-sync-file-reason").setText(file.reason);
  return row;
}

export function shouldExpandAllVisibleDetails(
  openStates: readonly boolean[],
): boolean {
  return openStates.some((open) => !open);
}

/**
 * 工具栏「全部展开／折叠」只批量开合决策面（计划分组、决策行、恢复详情、
 * 历史轮次）。结果折叠组「不同步的大文件」不是决策项：每个历史轮次最多保留
 * 200 条路径，一次全开会把历史区撑成数千行的路径墙（2026-11-17 用户反馈：
 * 批量按钮把该组一起展开，反复点击后内容膨胀）。该组的开合只服从用户对它
 * 自己的点击，不写会话级覆盖，也不参与按钮的「是否已全部展开」判定。
 */
export function isToolbarBulkToggleTarget(details: {
  classList?: { contains(token: string): boolean };
}): boolean {
  return details.classList?.contains("easy-sync-history-skip-group") !== true;
}

/** Font identity used by the text-width cache. A font change invalidates the
 *  measured text widths, not the row identities. */
interface AdaptivePathFontSpec {
  family: string;
  size: string;
  weight: string;
  style: string;
  letterSpacing: string;
  textTransform: string;
}

interface AdaptivePathFont {
  key: string;
  spec: AdaptivePathFontSpec;
}

/** Cached layout facts for one rendered row. Shared-prefix grouping still runs
 *  over the whole scope, but an unchanged row costs cache lookups only. */
interface AdaptivePathRowState {
  root: HTMLElement;
  pathEl: HTMLElement;
  path: string;
  availableWidth: number;
  pathLeft: number;
  appliedText: string;
  directory: string | null;
  directoryEl: HTMLElement | null;
  indent: number;
}

interface AdaptivePathScopeState {
  width: number;
  fontKey: string;
  /** Filled from the first gray directory; -1 means "read on next layout". */
  directoryWidth: number;
  directoryFont?: AdaptivePathFont | null;
}

interface AdaptivePathEntry {
  state: AdaptivePathRowState;
  input: AdaptivePathLayoutInput;
}

export class EasySyncSyncView extends ItemView {
  plugin: EasySyncPlugin;
  private historyExpanded = false;
  /** 失败／部分完成空白态点「立即同步」时显式展开的历史轮；保持到用户收起。 */
  private historyRevealEntryId: string | null = null;
  /** 被用户亲手收起的轮次：默认展开规则在本次侧栏会话内不再把它弹开。 */
  private historyRevealCollapsedIds = new Set<string>();
  private sessionOverride: SyncViewSessionOverride = "default";
  // 组级手势与行级同族：记录用户对单个分组的显式开合（默认展开的分组也必须
  // 记住用户收起过它，否则正文重建会让它弹开）。
  private planGroupExpandedState = new Map<SyncActionGroup, boolean>();
  private collapseToggleButtonEl: HTMLButtonElement | null = null;
  private nativeHistoryButtonEl: HTMLButtonElement | null = null;
  private nativeCollapseButtonEl: HTMLButtonElement | null = null;
  private nativeToolbarRegistered = false;
  private renderedBodyMode: SyncViewBodyMode = "idle";
  /** Latest round stopped before ordinary planning; folder decision rows are
   *  still from an older plan and must say so instead of implying this round
   *  rechecked them. Presentation-only flag, set once per full rebuild. */
  private lastRunStalled = false;
  private renderedPlanReviewRevision = -1;
  private autoRebuiltPlanReviewRevision = -1;
  // 会话级基线：本视图首次展示当前审阅时的修订号（计划正文首次渲染时记下，
  // 审阅结束清零）。它只喂 isPlanReviewRefreshedSinceShown——被重新暂存后
  // 顶部状态行与计划区说明行改说既有的「同步计划已更新」文案。
  private planReviewBaselineRevision: number | null = null;
  private planReviewDetailsRecoveryInFlight = false;
  // P0: incremental render — frame merging + diffed file list
  private renderFrameId: AnimationFrameHandle | null = null;
  /** 同一帧内已经有人请求整屏渲染：轻量帧调度必须让位，否则结构变化会被
   *  只打数字的补丁吞掉。 */
  private fullRenderPending = false;
  private lastContentKey: string | null = null;
  /** S4 终止判据的呈现缓存：本渲染 tick 内「不可重试诊断」已结论的项 key。
   *  判定状态只在轮末变化，同一 tick 内重扫快照纯属浪费（大列表下逐行
   *  扫＝O(行数×结论数)）。doRender 开头置空。 */
  private nonRetryableTerminationKeys: ReadonlySet<string> | null = null;
  /** Recovery disclosure is display-only memory: survives full renders while
   *  the same recovery item is shown, resets when the item/state changes. */
  private recoveryDetailsKey: string | null = null;
  private recoveryDetailsOpen = false;
  /** True once the user toggled the recovery disclosure for the current key.
   *  From then on their gesture beats the session-wide expand/collapse
   *  override (row gesture > session override), matching the other folds. */
  private recoveryDetailsUserSet = false;
  // Cached DOM refs for direct progress-bar updates
  private progressPanelEl: HTMLElement | null = null;
  private progressFillEl: HTMLElement | null = null;
  private progressSubtitleEl: HTMLElement | null = null;
  private fileListEl: HTMLElement | null = null;
  private completedFileRowsLedger: Map<string, string> | null = null;
  private completedMountedRows = new Map<string, HTMLElement>();
  private completedOmittedRowEl: HTMLElement | null = null;
  // 按设置跳过的零动作行：运行中与历史共用同一个折叠组（2026-10-25 拍板），
  // 这里缓存运行中那一份，供增量补行与标题计数使用。
  private progressSkipGroupEl: HTMLElement | null = null;
  private progressSkipListEl: HTMLElement | null = null;
  private progressSkipTitleEl: HTMLElement | null = null;
  private progressSkipRowsLedger: Map<string, string> | null = null;
  // Adaptive path extraction caches: row geometry, text widths and the last
  // applied decision. A pass must never re-measure an unchanged row; restoring
  // every full path and reading it back was one forced layout per row.
  private adaptivePathRowStates = new WeakMap<HTMLElement, AdaptivePathRowState>();
  private adaptivePathScopeStates = new WeakMap<HTMLElement, AdaptivePathScopeState>();
  private adaptivePathTextWidths = new Map<string, Map<string, number>>();
  private adaptivePathDirectoryTexts = new Map<string, string>();
  private adaptivePathMonospaceAdvances = new Map<string, number | null>();
  private adaptivePathProbe: HTMLElement | null = null;
  private adaptivePathProbeFontKey: string | null = null;
  private adaptivePathResizeTimer: number | null = null;
  private adaptivePathScrollScopes = new Set<HTMLElement>();
  private planViewportFrameId: AnimationFrameHandle | null = null;
  private planVirtualRenderers = new Set<() => void>();
  // Windowed decision rows are unmounted while off screen, so their open state
  // and their measured height have to outlive the DOM they were read from.
  private planRowExpandedState = new Map<string, boolean>();
  private planRowHeights = new Map<string, number>();
  private planRowLayoutRevision = 0;
  private planDecisionRowsInFlight = new Set<string>();
  // 当前正文区域里两类"成批"事实（决定逐条行的类别默认态）：成批的待确认删除、
  // 成批的本机独有条目。区域渲染时写下，正文整体重建后回填展开态时读回；正文没有
  // 对应行时该值不产生作用。
  private renderedBatchedRows: {
    deleteRowsBatched: boolean;
    localOnlyRowsBatched: boolean;
  } = { deleteRowsBatched: false, localOnlyRowsBatched: false };
  private pathLayoutObserver: ResizeObserver | null = null;
  private pathLayoutObservedWidth = -1;
  private statusLineEl: HTMLElement | null = null;
  private statusIconEl: HTMLElement | null = null;
  private statusTextEl: HTMLElement | null = null;
  private statusCounterEl: HTMLElement | null = null;
  /** One-shot deadline for the current stage's reveal. */
  private statusRevealTimer: number | null = null;
  /** Demand-driven fast sampler. Armed only while a round/LAN session or a
   *  fresh transfer reading exists; an idle open sidebar arms no timer. */
  private liveTicker: number | null = null;
  /** Keeps the last stable stage visible through a short next stage; null only
   *  for object-created test views before the lazy getter runs. */
  private statusRevealer: SyncActivityRevealer | null = null;
  private lastStableRunningLabel: string | null = null;
  private lastStableRunningStartedAt: number | null = null;
  private statusDetailEl: HTMLElement | null = null;
  private currentFileTextEl: HTMLElement | null = null;
  private currentByteProgressEl: HTMLElement | null = null;
  private statusDetailMode: SyncViewStatusDetailMode | null = null;
  private emptyFolderResolutionOpening = false;
  private sharedFolderIdentityResolutionOpening = false;
  private staleIdentityResolutionOpening = false;
  private scopeCrossingResolutionOpening = false;
  private mutationRecoveryResolutionOpening = false;
  private resolutionRowLocks = new Set<string>();
  private closed = false;
  /** Markdown children of the inline update-notes block. Re-rendering the
   *  block or closing the view unloads them so embeds/links stop tracking. */
  private updateNotesRenderChildren: MarkdownRenderChild[] = [];

  constructor(
    leaf: WorkspaceLeaf,
    plugin: EasySyncPlugin,
    /** UI-mode facts for mobile footer layout; tests may inject a fake,
     *  production keeps the live `Platform`-backed default. */
    private readonly platformFacts: HostPlatformFacts = hostPlatformFacts,
  ) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return SYNC_VIEW_TYPE;
  }

  getDisplayText(): string {
    return this.plugin.i18n.t("syncView.title");
  }

  getIcon(): string {
    return "refresh-cw";
  }

  async onOpen(): Promise<void> {
    this.closed = false;
    await this.plugin.ensureStateLoaded();
    if (this.closed) return;
    // The mobile chip pins above the (in-flow) buttons row: re-anchor it as
    // the list scrolls or the window resizes. Capture scroll on the window —
    // the drawer's scroller is a nested element, and scroll does not bubble.
    this.registerDomEvent(
      window,
      "scroll",
      () => this.scheduleTransferRateFooterPosition(),
      { capture: true, passive: true },
    );
    this.registerDomEvent(window, "resize", () =>
      this.scheduleTransferRateFooterPosition(),
    );
    // Live reading cadence: sample the run's cumulative transfer counters
    // once a second, refresh the indicator in place, and re-evaluate the
    // running stage phrase/counter as the reveal window's fallback driver.
    // The ticker is demand-driven (see `syncLiveTicker`): an open but idle
    // sidebar must not wake the host every second. Polling lives with the
    // only consumer, so main stays interval-free.
    this.register(() => this.stopLiveTicker());
    this.syncLiveTicker();
    this.contentEl.addEventListener(
      "toggle",
      this.handlePathLayoutToggle,
      true,
    );
    this.contentEl.addEventListener(
      "click",
      this.handlePlanRowToggleIntent,
      true,
    );
    window.addEventListener("resize", this.handlePathLayoutResize);
    this.contentEl.ownerDocument.addEventListener(
      "scroll",
      this.handlePlanViewportScroll,
      true,
    );
    if (typeof ResizeObserver !== "undefined") {
      this.pathLayoutObserver = new ResizeObserver((entries) => {
        this.scheduleTransferRateFooterPosition();
        const width = entries[0]?.contentRect.width ?? -1;
        if (Math.abs(width - this.pathLayoutObservedWidth) < 0.5) return;
        this.pathLayoutObservedWidth = width;
        this.scheduleAdaptivePathLayoutAfterResize();
        this.schedulePlanViewportRender();
      });
      this.pathLayoutObserver.observe(this.contentEl);
    }
    this.render();
  }

  async onClose(): Promise<void> {
    this.closed = true;
    this.clearUpdateNotesRenderChildren();
    this.stopLiveTicker();
    if (this.renderFrameId !== null) {
      compatCancelAnimationFrame(this.renderFrameId);
      this.renderFrameId = null;
    }
    if (this.planViewportFrameId !== null) {
      compatCancelAnimationFrame(this.planViewportFrameId);
      this.planViewportFrameId = null;
    }
    this.planVirtualRenderers.clear();
    this.collapseToggleButtonEl = null;
    this.pathLayoutObserver?.disconnect();
    this.pathLayoutObserver = null;
    if (this.adaptivePathResizeTimer !== null) {
      window.clearTimeout(this.adaptivePathResizeTimer);
      this.adaptivePathResizeTimer = null;
    }
    if (this.statusRevealTimer !== null) {
      window.clearTimeout(this.statusRevealTimer);
      this.statusRevealTimer = null;
    }
    this.adaptivePathScrollScopes.clear();
    this.adaptivePathProbe?.remove();
    this.adaptivePathProbe = null;
    this.adaptivePathProbeFontKey = null;
    for (const id of this.transferRateSettleTimeoutIds) window.clearTimeout(id);
    this.transferRateSettleTimeoutIds = [];
    this.removeTransferRateIndicator();
    this.contentEl.removeEventListener(
      "toggle",
      this.handlePathLayoutToggle,
      true,
    );
    this.contentEl.removeEventListener(
      "click",
      this.handlePlanRowToggleIntent,
      true,
    );
    window.removeEventListener("resize", this.handlePathLayoutResize);
    this.contentEl.ownerDocument.removeEventListener(
      "scroll",
      this.handlePlanViewportScroll,
      true,
    );
    this.contentEl.removeClass("is-idle-shift");
    this.contentEl.removeClass("is-idle-return");
  }

  private readonly handlePathLayoutToggle = (event: Event): void => {
    // A toggle only reveals or hides the subtree of that one `<details>`, so
    // re-layout that subtree instead of every scope in the view. Programmatic
    // open/close writes during a rebuild used to run the full pass 15+ times
    // per rebuild (one per decision row), each O(n²) over already-shortened
    // rows.
    const target = event.target as HTMLElement | null;
    const details = target && typeof target.closest === "function"
      ? target.closest("details")
      : null;
    if (details) this.applyAdaptivePathLayoutWithin(details);
    this.updateCollapseTogglePresentation();
  };

  /**
   * Record a decision row's open state from the user's own gesture instead of
   * the `toggle` event: `toggle` also fires for our programmatic writes
   * (`applyPlanRowExpansionIn`, `toggleAllDetails`), which would pin rows the
   * user never touched. Only a summary click can toggle a `<details>`, and our
   * own writes never produce one.
   */
  private readonly handlePlanRowToggleIntent = (event: Event): void => {
    const target = event.target as Element | null;
    if (!target || typeof target.closest !== "function") return;
    const summary = target.closest("summary");
    const host = summary?.parentElement as HTMLDetailsElement | null;
    if (!host || typeof host.open !== "boolean") return;
    const key = host.dataset.easySyncPlanRow;
    if (!key) return;
    this.rememberPlanRowExpansion(key, !host.open);
  };

  private readonly handlePathLayoutResize = (): void => {
    this.scheduleAdaptivePathLayoutAfterResize();
    this.schedulePlanViewportRender();
  };

  /** Width changes invalidate every row's available width. Debounce them so a
   *  drag-resize does not re-plan the whole sidebar once per resize event. */
  private scheduleAdaptivePathLayoutAfterResize(): void {
    if (this.adaptivePathResizeTimer !== null) {
      window.clearTimeout(this.adaptivePathResizeTimer);
    }
    this.adaptivePathResizeTimer = window.setTimeout(() => {
      this.adaptivePathResizeTimer = null;
      this.applyAdaptivePathLayout();
      // 窗口行的灰字目录不在静态测量范围内：宽度变了只重排已挂载目录
      // 文本的尾部截断。文本变化不改行高，所以不需要重挂窗口或重建 offsets。
      this.refreshWindowedPathDirectories();
    }, 100);
  }

  private readonly handlePlanViewportScroll = (event: Event): void => {
    this.schedulePlanViewportRender();
    const target = event.target as HTMLElement | null;
    if (!target || typeof target.closest !== "function") return;
    const scope = target.closest<HTMLElement>(
      ".easy-sync-path-layout.is-limited",
    );
    if (!scope || !this.contentEl.contains(scope)) return;
    this.adaptivePathScrollScopes.add(scope);
  };

  private schedulePlanViewportRender(): void {
    if (this.planViewportFrameId !== null) return;
    this.planViewportFrameId = compatRequestAnimationFrame(() => {
      this.planViewportFrameId = null;
      for (const renderWindow of this.planVirtualRenderers) renderWindow();
      if (this.adaptivePathScrollScopes.size > 0) {
        const scopes = Array.from(this.adaptivePathScrollScopes);
        this.adaptivePathScrollScopes.clear();
        for (const scope of scopes) this.applyAdaptivePathLayoutScope(scope);
      }
    });
  }

  /** Public entry point — merges multiple calls within the same animation frame. */
  render(): void {
    this.fullRenderPending = true;
    this.scheduleRenderFrame();
    this.syncLiveTicker();
  }

  /**
   * 逐文件 / 逐字节的轻量刷新入口：只打补丁顶部计数与「处理中 N」徽标、进度条
   * 宽度、当前文件名与字节进度，完成行走既有增量 diff（`appendNewFileRows`）。
   * 不重算整屏内容指纹、不 `empty()` 重建、不重排计划行——这类每 tick 都会发生
   * 的更新不允许走整屏重建。结构态（轮次结束、面板该挂/该退、体态切换）仍由
   * 状态回调走 `render()`；两条入口共用同一帧调度，同一帧内有整屏请求时整屏
   * 优先，结构变化不会被轻量路径吞掉。
   */
  renderProgress(): void {
    this.scheduleRenderFrame();
    this.syncLiveTicker();
  }

  /** LAN phase changes are rare and no longer have a fallback ticker to
   *  pick them up: refresh the chip now and arm the demand-driven ticker if
   *  the session (or its fresh reading) needs it. */
  refreshTransferIndicator(): void {
    if (this.closed) return;
    this.syncLiveTicker();
    this.refreshTransferRateValue();
    this.refreshRunningPresentation();
  }

  /** Arm the live sampler only while it can observe something new: a
   *  running round/side action, a LAN session, or a transfer reading that is
   *  still inside its freshness window. The last tick disarms it, so an idle
   *  open sidebar arms no recurring timer at all. */
  private syncLiveTicker(): void {
    if (this.closed) {
      this.stopLiveTicker();
      return;
    }
    if (this.liveTicker !== null) return;
    if (!this.shouldRunLiveTicker()) return;
    this.liveTicker = window.setInterval(() => this.runLiveTick(), TRANSFER_RATE_LIVE_SAMPLE_MS);
  }

  private shouldRunLiveTicker(): boolean {
    return shouldRunSyncViewLiveTicker(
      this.plugin.progressStore.state,
      this.plugin.syncExecutor?.isRunning ?? false,
      this.plugin.syncExecutor?.hasSideActionsInFlight ?? false,
      this.hasLiveTransferSignal(),
    );
  }

  /** A LAN session that is merely connected has nothing to sample on each
   *  tick; its phase changes call `refreshTransferIndicator` directly.
   *  Only `transferring` (and the cloud reading, which is already
   *  freshness-bounded by `getTransferRateReading`) needs the cadence. */
  private hasLiveTransferSignal(): boolean {
    const lan = this.plugin.getLanTransferIndicator?.();
    if (lan && lan.phase === "transferring") return true;
    // 2026-12-13: a connected-but-idle LAN session no longer hides the cloud
    // reading, so the cloud number must keep the live cadence in that case.
    return this.plugin.getTransferRateReading() !== null;
  }

  private runLiveTick(): void {
    this.plugin.pollTransferRateTick();
    this.refreshTransferRateValue();
    this.refreshRunningPresentation();
    if (!this.shouldRunLiveTicker()) this.stopLiveTicker();
  }

  private stopLiveTicker(): void {
    if (this.liveTicker === null) return;
    window.clearInterval(this.liveTicker);
    this.liveTicker = null;
  }

  private scheduleRenderFrame(): void {
    if (this.renderFrameId !== null) return;
    this.renderFrameId = compatRequestAnimationFrame(() => {
      this.renderFrameId = null;
      const full = this.fullRenderPending;
      this.fullRenderPending = false;
      try {
        if (full) {
          this.doRender();
          return;
        }
        this.patchProgressOnly();
      } catch (error) {
        // 渲染抛错此前静默死于 rAF 回调：DOM 定格在上一次成功的画面，
        // fullRenderPending 已清、后续每次渲染按同一输入原样重抛——面板冻结
        // 到视图重建（重启）为止，且零日志（2026-10-28 真机：延后行在账本
        // 自愈后面板冻结约 40 分钟、跨 18 轮末 render() 调用，重启才恢复，
        // 触发源因无堆栈而无法指认）。error 级别不受类别开关约束、必达日志；
        // 不做自动重试——同一输入持续抛错会变成每帧热循环，下一次自然渲染
        // 请求（轮末／状态回调）自带重试语义。
        this.plugin.diag?.error(
          "lifecycle",
          "sync view render failed — panel keeps the last successful frame",
          describeError(error),
        );
      }
    });
  }

  /**
   * 运行中的轻量重绘：顶部阶段短语/数字、进度条、当前文件名、在飞徽标与新增
   * 完成行。
   *
   * 任何结构态（轮次结束、进度面板尚未挂载/应该退场、核对体态、相位切换把
   * 总量清零）都不归这里管，直接退回整屏渲染——那条路径由状态回调驱动，
   * 轻量路径只负责运行中的数字、短语与行。
   */
  private patchProgressOnly(): void {
    if (this.closed) return;
    const progress = this.plugin.progressStore.state;
    const now = Date.now();
    const fullSyncRunning = this.plugin.syncExecutor?.isRunning ?? false;
    const sideActionRunning = this.plugin.syncExecutor?.hasSideActionsInFlight ?? false;
    const isRunning = isAnySyncActivityRunning(
      progress,
      fullSyncRunning,
      sideActionRunning,
    );
    const progressTotal = progress.recoveryVerification?.total ?? progress.total;
    const progressBodyMounted = this.renderedBodyMode === "progress"
      || (this.renderedBodyMode === "pending" && this.progressPanelEl !== null);
    // 体态说该挂面板，DOM 里却没有：整屏重建可能落在轮次尚无条目的一瞬
    // （executing 相位清零到首个 setProgress 之间，total=0、完成行为空，
    // `renderProgressPanel` 有意不建空面板）。之后的条目落地只走轻量 tick，
    // 只信 `renderedBodyMode` 就会把这个结构缺口当成已挂载，永远补不回
    // 面板与文件列表——用户看到同步中按钮下方空白，切一次历史触发整屏
    // 重建才恢复（2026-10-28 真机）。这里核对真实 DOM，缺了就退回整屏。
    const progressPanelMissing = this.progressPanelEl === null
      && (progress.total > 0 || progress.completedFiles.length > 0)
      && resolveSyncViewProgressPanelVisibility({
        bodyMode: this.renderedBodyMode,
        sideActionResultsVisible: isProgressResultsVisible(progress, sideActionRunning),
        isRunning,
        progressTotal: progress.total,
      });
    // A visible continuation can enter its next pre-execution phase while the
    // previous pass's determinate bar is still mounted. The store clears the
    // round total for that window, so the stale bar (which still reads 100%
    // from the last pass) must be removed once; completed rows stay because
    // the panel is rebuilt from the retained completedFiles. Without this the
    // light path below would keep patching the old bar in place.
    const staleContinuationBar = isPreExecutionSyncPhase(progress.phase)
      && progress.total <= 0
      && this.progressPanelEl !== null
      && this.progressFillEl !== null;
    // Execution starting again after that rebuild has a retained panel but no
    // fill element yet; the light path cannot create one, so treat a missing
    // bar as a structural gap that needs one full rebuild (same as a missing
    // panel above).
    const progressBarMissing = isRunning
      && progressBodyMounted
      && this.progressFillEl === null
      && progress.total > 0;
    const progressStructureMissing = progressPanelMissing || progressBarMissing;
    // Pre-execution phases have no round total and no body panel, but their
    // stage phrase, count and elapsed still belong to the existing top line.
    // The branch is keyed by the phase, not by "a number exists": the reveal
    // window can hide the number for up to a second, and falling back to a
    // full rebuild on every scan page would recreate the churn this path is
    // meant to avoid. Empty executing/committing rounds have no rows or panel
    // either; they also stay on this light path so a 0-change sync does not
    // rebuild the status panel and buttons just to reach the result.
    const lightStage = isPreExecutionSyncPhase(progress.phase)
      || (
        (progress.phase === "executing" || progress.phase === "committing")
        && progress.total <= 0
        && progress.currentActionType === undefined
        && progress.completedFiles.length === 0
      );
    if (isRunning && (staleContinuationBar || progressStructureMissing)) {
      this.doRender();
      return;
    }
    if (
      isRunning
      && lightStage
      && !progressStructureMissing
      && progress.activityKind !== "mutationRecovery"
      && this.lastContentKey !== null
    ) {
      const runningLabel = this.runningStatusLabel(progress, now);
      if (this.statusTextEl && this.statusTextEl.textContent !== runningLabel) {
        this.statusTextEl.setText(runningLabel);
      }
      this.updateProgressCounter({
        isRunning,
        progress,
        mutationRecovery: this.plugin.getMutationRecoveryDisplayState(),
        now,
      });
      this.scheduleStatusReveal(progress, now);
      return;
    }
    if (
      !isRunning
      || !progressBodyMounted
      || progressStructureMissing
      || progressTotal <= 0
      || progress.activityKind === "mutationRecovery"
      || this.lastContentKey === null
    ) {
      this.doRender();
      return;
    }
    // The fixed-top label is otherwise painted only by full rebuilds; in the
    // pending body mode the phase is not part of the content key, so the top
    // kept the last stage phrase (e.g. 检查云端变更…) for the whole execution
    // while the counter ran on (2026-10-27 真机删除轮).
    const runningLabel = this.runningStatusLabel(progress, now);
    if (this.statusTextEl && this.statusTextEl.textContent !== runningLabel) {
      this.statusTextEl.setText(runningLabel);
    }
    this.updateProgressCounter({
      isRunning,
      progress,
      mutationRecovery: this.plugin.getMutationRecoveryDisplayState(),
      now,
    });
    this.updateCurrentFileDetail(progress);
    this.updateProgressBarWidth(progress);
    // 完成行在插入/原位改写处只对本次新行做路径摘取：整屏重排会重测所有
    // 既有行，每多完成一行就多一遍 O(n) 强制布局。原位翻转（完成→失败）
    // 也是新行，重写时已摘掉它的旧灰字目录，这里只处理新行。
    this.appendNewFileRows(progress.completedFiles);
    this.scheduleStatusReveal(progress, now);
  }

  /**
   * Rebuild the view content from scratch for the current body mode.
   *
   * Contract: `container` is the live content element (`this.contentEl`)
   * threaded by reference, never cloned; every other field is a read-only
   * input sampled by the caller before the rebuild. The phase neither
   * reassigns a host binding nor terminates the host, so it returns void.
   * `this.lastContentKey` is deliberately not written here — the caller
   * records the new content key once both branches have rendered.
   */
  private renderSyncViewFullRebuild(args: {
    container: HTMLElement;
    statusState: StatusPanelState;
    bodyMode: SyncViewBodyMode;
    sideActionResultsVisible: boolean;
    isRunning: boolean;
    progress: SyncProgressState;
    syncState: EasySyncPlugin["state"];
    planReviewCounts: NonNullable<EasySyncPlugin["state"]>["planReviewCounts"];
    planReviewItems: PlanReviewItem[];
    planReviewRefreshed: boolean;
    conflicts: SyncPlanItem[];
    pendingDeletes: SyncPlanItem[];
    pendingIssueGroups: PendingIssueReviewGroup[];
    adoptionRows: CommunityPluginAdoptionRow[];
    updatePrompt: ReturnType<EasySyncPlugin["getUpdatePromptState"]>;
    mutationRecovery: MutationRecoveryDisplayState | null;
    preservedContentScrollTop: number | null;
    preservedHostScrollTop: number | null;
  }): void {
    const {
      container,
      statusState,
      bodyMode,
      sideActionResultsVisible,
      isRunning,
      progress,
      syncState,
      planReviewCounts,
      planReviewItems,
      planReviewRefreshed,
      conflicts,
      pendingDeletes,
      pendingIssueGroups,
      adoptionRows,
      updatePrompt,
      mutationRecovery,
      preservedContentScrollTop,
      preservedHostScrollTop,
    } = args;
    const useNativeViewActions = this.usesNativeViewActionMenu();
    if (useNativeViewActions) this.ensureNativeToolbarActions();
    this.planVirtualRenderers.clear();
    if (this.planViewportFrameId !== null) {
      compatCancelAnimationFrame(this.planViewportFrameId);
      this.planViewportFrameId = null;
    }
    this.progressPanelEl = null;
    this.progressFillEl = null;
    this.progressSubtitleEl = null;
    this.fileListEl = null;
    this.completedFileRowsLedger = null;
    this.progressSkipGroupEl = null;
    this.progressSkipListEl = null;
    this.progressSkipTitleEl = null;
    this.progressSkipRowsLedger = null;
    this.statusLineEl = null;
    this.statusIconEl = null;
    this.statusTextEl = null;
    this.statusCounterEl = null;
    this.statusDetailEl = null;
    this.currentFileTextEl = null;
    this.currentByteProgressEl = null;
    this.statusDetailMode = null;
    this.collapseToggleButtonEl = useNativeViewActions
      ? this.nativeCollapseButtonEl
      : null;
    // A full body rebuild detaches the inline update-notes DOM; unload its
    // markdown children with it. The next update row mounts fresh ones.
    this.clearUpdateNotesRenderChildren();
    const hadView = container.hasClass("easy-sync-view");
    const wasIdleEmpty = hadView && container.hasClass("is-idle-empty");
    const idleEmpty = bodyMode === "idle" && !this.historyExpanded && !isRunning && !statusState.syncEntryInProgress;
    const idleEmptyChanged = hadView && wasIdleEmpty !== idleEmpty;
    container.empty();
    container.addClass("easy-sync-view");
    container.toggleClass("is-idle-empty", idleEmpty);
    // 去程/回程用不同动画名，方向切换必能重新触发；普通重建不动类名。
    if (idleEmptyChanged) {
      container.removeClass("is-idle-shift");
      container.removeClass("is-idle-return");
      container.addClass(idleEmpty ? "is-idle-return" : "is-idle-shift");
    }
    this.lastRunStalled = resolveLastRunStalled(
      syncState?.syncHistory ?? [],
    );

    if (!useNativeViewActions) this.renderToolbar(container);
    this.renderStatusPanel(container, statusState);
    const content = container.createDiv("easy-sync-view-content");

    // While a round runs, a borrowed body (plan review / pending rows /
    // recovery) keeps its rows and their click-in contract, but the round
    // bar still holds its original body-top spot under the status divider.
    // The progress body paints the same bar itself (renderProgressPanel);
    // a pending body with a running round mounts that same panel, so the
    // bare bar must not paint a second one next to it.
    const progressPanelShown = resolveSyncViewProgressPanelVisibility({
      bodyMode,
      sideActionResultsVisible,
      isRunning,
      progressTotal: progress.total,
    });
    if (!progressPanelShown && isRunning) {
      const bar = content.createDiv("easy-sync-progress-bar");
      this.progressFillEl = bar.createDiv("easy-sync-progress-fill");
      this.updateProgressBarWidth(progress);
    }

    if (bodyMode === "plan" && syncState) {
      this.renderPlanReviewSection(
        content,
        planReviewCounts,
        planReviewItems,
        conflicts,
        pendingDeletes,
        planReviewRefreshed,
      );
    } else if (bodyMode === "remoteScope") {
      this.renderRemoteScopeMissingSection(content);
    } else if (bodyMode === "progress") {
      this.renderProgressPanel(content, progress);
      this.renderRemoteScopeRecoveryFailure(
        content,
        progress.recoveryVerification,
      );
    } else if (bodyMode === "pending") {
      if (progressPanelShown) {
        this.renderProgressPanel(content, progress);
        this.renderRemoteScopeRecoveryFailure(
          content,
          progress.recoveryVerification,
        );
      }
      this.renderPendingSection(
        content,
        pendingIssueGroups,
        conflicts,
        pendingDeletes,
        adoptionRows,
        updatePrompt,
      );
    } else if (bodyMode === "recovery" && mutationRecovery) {
      this.renderMutationRecoverySection(content, mutationRecovery);
    }

    // 更新提示行：待处理区自带（`renderPendingSection` 尾部）；计划审阅与核对
    // （recovery）体态此前把它整行吞掉——方案单 §四 要求行位于「冲突/核对/
    // 待审计划行」之后，故这两类体态也在内容末尾补挂（追加在下方，不推挤
    // 上方任何行；2026-10-13 实机坐实 iphone/rs-migration 两库整行不可见）。
    if (updatePrompt && (bodyMode === "plan" || bodyMode === "recovery")) {
      const updateSection = content
        .createDiv("easy-sync-section")
        .createDiv("easy-sync-section-body");
      this.renderUpdateAvailableItem(updateSection, updatePrompt);
    }

    if (this.historyExpanded) {
      this.renderHistorySection(content, syncState?.syncHistory ?? []);
    }

    this.renderTransferRateFooter(container);

    // Re-apply the toolbar state while retaining groups the user opened in
    // this exact reviewed revision.
    this.toggleAllDetails();
    // `toggleAllDetails` owns group and issue rows; a decision row inside a
    // plan group answers to its own remembered state instead.
    this.applyPlanRowExpansion();
    // 显式展开的失败轮要压过会话级「全部折叠」；放在批量开合之后、按钮
    // 呈现之前，让按钮下一动作读到的仍是真实 DOM 状态。
    this.applyHistoryRevealOpenState();
    this.planRowHeights.clear();
    this.planRowLayoutRevision += 1;
    updateNativeHistoryButtonPresentation(
      this.nativeHistoryButtonEl,
      this.historyExpanded,
    );
    this.updateCollapseTogglePresentation();
    this.schedulePlanViewportRender();
    if (preservedContentScrollTop !== null) {
      content.scrollTop = preservedContentScrollTop;
    }
    if (preservedHostScrollTop !== null) {
      container.scrollTop = preservedHostScrollTop;
    }
  }

  private doRender(): void {
    const container = this.contentEl;
    // S4 逐项终局判定按渲染轮次重新取样一次：判定只在轮末变化，同一 tick 内
    // 多行查询不必各自重扫快照（见 nonRetryableItemKeys）。
    this.nonRetryableTerminationKeys = null;
    const progress = this.plugin.progressStore.state;
    const fullSyncRunning = this.plugin.syncExecutor?.isRunning ?? false;
    const sideActionRunning = this.plugin.syncExecutor?.hasSideActionsInFlight ?? false;
    // 可取消＝轮在跑、入口只读准备期已 armed（2026-10-10 R1），或正在取回
    // 已释放文件（2026-12-02：下载也是侧动作，此前只有禁用的「处理中…」）。
    // 其它侧动作保持现役的禁用态，不扩大取消面。
    const canCancel = resolveSyncViewCanCancel({
      fullSyncRunning,
      sideActionRunning,
      progress,
      syncEntryCancellable: this.plugin.isSyncEntryCancellable,
    });
    const isRunning = isAnySyncActivityRunning(
      progress,
      fullSyncRunning,
      sideActionRunning,
    );
    // 同步入口占用（云端检测/运行前准备，执行器尚未开跑）：与运行中同档呈现，
    // 让「点同步→运行开始」这段空窗不再读成空闲（2026-10-10 拍板；同族事实
    // 与状态栏、Ribbon 同源）。
    const syncEntryInProgress = this.plugin.isSyncEntryInProgress;
    const syncState = this.plugin.state;
    // F5：三载体只看活动云端的就绪事实。WebDAV 激活时这些字段是中性值
    // （已登录＝已配置、非冷启动、无待校验会话），面板因此直接进入同步面，
    // 不再因为「没登录过微软」显示登录入口；OneDrive 下逐字等价于旧写法。
    const readiness = this.plugin.activeCloudReadiness();
    const isInitializing = readiness.initializing;
    const isLoggedIn = isInitializing ? false : readiness.loggedIn;
    const isPending = !isInitializing
      && !isLoggedIn
      && readiness.loginPending;
    // Session restored but the account is not verified yet: sync authorization
    // is closed, so the panel must not read as a healthy "synced" state.
    const sessionPending = readiness.sessionPending;
    const conflicts = (syncState?.pendingConflicts ?? [])
      .filter((item) => !this.plugin.syncExecutor?.isSideActionQueued(item.path));
    // S4 设备本地删除决定（2026-10-27）：确认后到删除检查点落定前，路径仍
    // 留在 pendingRemoteDeletes。决定已覆盖且事实仍一致的行不再需要确认，
    // 继续渲染成待确认行会和正在执行的完成行矛盾；过滤发生在同一个数组上，
    // 批量按钮计数、顶部合计和下方逐条行因此同源。每次渲染都从记录重算，
    // 不缓存隐藏结果：决定被消费/撤销（或行事实已变、摘要不再匹配）后，
    // 仍在待确认列表里的路径会重新出现。
    const localDeleteDecisionCoveredPaths =
      collectLocalDeleteDecisionCoveredPaths({
        decisions: syncState?.localDeleteDecisions ?? [],
        items: syncState?.pendingRemoteDeletes ?? [],
        decisionScope: this.plugin.getLocalDeleteDecisionScope?.() ?? null,
      });
    const pendingDeletes = (syncState?.pendingRemoteDeletes ?? [])
      .filter((item) =>
        !this.plugin.syncExecutor?.isSideActionQueued(item.path)
        && !localDeleteDecisionCoveredPaths.has(item.path));
    // Resolution rows (scope-crossing / stale identity / empty folder /
    // folder subtree / folder location / shared folder identity) settle
    // through the same side-action queue; hiding them as soon as their path
    // is queued gives them the same immediate-removal contract as ordinary
    // conflicts (continuous click-in).
    const pendingIssues = selectSidebarPendingIssues(
      syncState?.pendingIssues ?? [],
      (path) => this.plugin.syncExecutor?.isSideActionQueued(path) ?? false,
    );
    const pendingIssueGroups = groupPendingIssuesForReview(pendingIssues);
    const adoptionRows = this.plugin.getCommunityPluginAdoptionRows();
    const remoteScopeMissing =
      syncState?.awaitingV2RemoteScopeDecision === true;
    const planReviewActive =
      (syncState?.planReviewActive ?? false) && !remoteScopeMissing;
    // Retained-folder notes are context for the local-only file rows, not
    // tasks: the files inside are already counted one by one, so counting the
    // note too would inflate "需要处理 N" without adding an exit.
    const retainedFolderIssueCount = pendingIssueGroups.filter(({ issue }) =>
      issue.issueCode === "one-way-folder-retained").length;
    const pendingCount = pendingIssueGroups.length - retainedFolderIssueCount
      + conflicts.length
      + pendingDeletes.length + adoptionRows.length
      + this.plugin.getLocalOnlyRows().filter((entry) =>
        !this.plugin.syncExecutor?.isSideActionQueued(entry.targetPath)).length;
    const sideActionResultsVisible = isProgressResultsVisible(progress, sideActionRunning);
    const mutationRecovery = this.plugin.getMutationRecoveryDisplayState();
    if (!mutationRecovery) {
      this.recoveryDetailsKey = null;
      this.recoveryDetailsOpen = false;
      this.recoveryDetailsUserSet = false;
    }
    // A running full sync owns the surface: the update row would invite a
    // manual host update while EasySync may be writing the very same bundle.
    // Hide it for the whole round (including entry preparation); after the
    // round the ordinary gate re-evaluates from the fresh installed version.
    const updatePrompt = fullSyncRunning || syncEntryInProgress
      ? null
      : this.plugin.getUpdatePromptState();
    const bodyMode = resolveSyncViewBodyMode({
      planReviewActive,
      hasSyncState: Boolean(syncState),
      fullSyncRunning,
      pendingCount,
      remoteScopeMissing,
      sideActionResultsVisible,
      mutationRecoveryVisible: mutationRecovery !== null,
      remoteScopeRecoveryFailureVisible: Boolean(
        progress.recoveryVerification?.failureStage,
      ),
      updatePromptVisible: updatePrompt !== null,
    });
    const preservesContentScroll = this.renderedBodyMode === bodyMode
      && (bodyMode === "plan" || bodyMode === "recovery" || bodyMode === "idle");
    let preservedContentScrollTop = preservesContentScroll
      ? container.querySelector<HTMLElement>(".easy-sync-view-content")?.scrollTop ?? null
      : null;
    let preservedHostScrollTop = preservesContentScroll
      ? container.scrollTop
      : null;
    if (bodyMode === "plan" && syncState) {
      if (this.planReviewBaselineRevision === null) {
        // 本视图第一次展示这份审阅：记下基线。之后修订号前进＝这份计划被换过。
        this.planReviewBaselineRevision = syncState.planReviewRevision;
      }
      if (this.renderedPlanReviewRevision !== syncState.planReviewRevision) {
        // 会话级覆盖有意不在这里重置：用户点过「全部展开／折叠」之后，新计划
        // 里新出现的条目服从该覆盖（否则每轮新计划都把用户的明确选择抹掉）。
        this.planGroupExpandedState.clear();
        // Row identities belong to one plan revision: a path can change action
        // type between revisions, so carrying its open state over would restore
        // it on a row that no longer means the same thing.
        this.planRowExpandedState.clear();
        this.planRowHeights.clear();
        this.planRowLayoutRevision += 1;
        preservedContentScrollTop = null;
        preservedHostScrollTop = null;
        this.renderedPlanReviewRevision = syncState.planReviewRevision;
      }
    } else if (!planReviewActive) {
      // 审阅结束（确认成功/清空/重置）：基线清零，下一份审阅从流程句重新开始。
      this.planReviewBaselineRevision = null;
    }
    const planReviewRefreshed = isPlanReviewRefreshedSinceShown({
      reviewKind: this.plugin.state?.planReviewAuthorization?.reviewKind,
      currentRevision: syncState?.planReviewRevision ?? 0,
      baselineRevision: this.planReviewBaselineRevision,
    });
    this.renderedBodyMode = bodyMode;
    const planReviewCounts = syncState?.planReviewCounts ?? null;
    const planReviewItems = bodyMode === "plan"
      ? syncState?.planReviewItems ?? []
      : [];
    const planReviewDetailsMissing = bodyMode === "plan"
      && shouldAutoRebuildPlanReview(planReviewCounts, planReviewItems);
    if (
      planReviewDetailsMissing
      && syncState
      && this.autoRebuiltPlanReviewRevision !== syncState.planReviewRevision
      && !(this.plugin.syncExecutor?.isRunning ?? false)
    ) {
      this.recoverPlanReviewDetails(syncState.planReviewRevision);
    }
    const planReviewDetailsState = resolvePlanReviewDetailsState(
      planReviewDetailsMissing,
      this.planReviewDetailsRecoveryInFlight,
    );

    // Phase change or not running → full rebuild
    const statusState: StatusPanelState = {
      isLoggedIn,
      isInitializing,
      isPending,
      sessionPending,
      isRunning,
      syncEntryInProgress,
      canCancel,
      lastSyncTime: syncState?.lastSyncTime ?? 0,
      pendingCount,
      remoteScopeMissing,
      planReviewActive,
      planReviewRevision: syncState?.planReviewRevision ?? 0,
      planReviewDetailsState,
      planReviewRefreshed,
      autoSyncPaused: this.plugin.autoSyncPaused,
      localChangesPending: this.plugin.shouldShowPendingLocalChanges(),
      mutationRecovery,
      latestHistory: syncState?.syncHistory[0],
      history: syncState?.syncHistory ?? [],
      progress,
    };
    const contentKey = buildSyncViewContentKey(this.historyExpanded, {
      isLoggedIn,
      isInitializing,
      isPending,
      sessionPending,
      isRunning,
      canCancel,
      syncEntryInProgress,
      bodyMode,
      progress,
      planReviewActive,
      planReviewDetailsState,
      pendingIssues,
      pendingIssueGroups,
      conflicts,
      pendingDeletes,
      adoptionRows,
      // 片⑦ 修复：与待处理区行同一真源（`renderPendingSection` 也读这里）。
      localOnlyRows: this.plugin.getLocalOnlyRows(),
      planReviewCounts,
      planReviewRevision: syncState?.planReviewRevision ?? 0,
      history: syncState?.syncHistory ?? [],
      lastSyncTime: syncState?.lastSyncTime ?? 0,
      mutationRecovery,
      // 与行渲染同一取值源：提示的出现/消失/版本文案变化都进指纹。
      updatePrompt,
      // S4：逐项终局判定的出现/消失/结局变化都进指纹（同族理由见上）。
      itemTerminationKey: syncItemTerminationSignature(
        this.plugin.syncExecutor?.getSyncItemTerminationSnapshot() ?? [],
      ),
    });

    if (this.lastContentKey !== contentKey) {
      this.renderSyncViewFullRebuild({
        container,
        statusState,
        bodyMode,
        sideActionResultsVisible,
        isRunning,
        progress,
        syncState,
        planReviewCounts,
        planReviewItems,
        planReviewRefreshed,
        conflicts,
        pendingDeletes,
        pendingIssueGroups,
        adoptionRows,
        updatePrompt,
        mutationRecovery,
        preservedContentScrollTop,
        preservedHostScrollTop,
      });
    } else {
      // Same visible content — keep DOM, only patch the bits that changed.
      this.updateStatusPanel(statusState);
      if (isRunning) {
        this.updateProgressBarWidth(progress);
        // Pending body included: once the rebuild mounted the progress panel
        // for a running round, this is the only path that keeps its completed
        // list live (the pending fingerprint deliberately ignores per-file
        // changes). `appendNewFileRows` no-ops when no panel is mounted.
        this.appendNewFileRows(progress.completedFiles);
      }
    }

    this.refreshTransferRateValue();
    this.lastContentKey = contentKey;
    this.scheduleAdaptivePathLayout();
  }

  /**
   * Apply the adaptive path extraction in the same task that updated the rows.
   * Deferring to a later animation frame makes the browser paint the full-path
   * rows first and re-paint the extracted rows one frame later — a visible
   * two-frame jump while many rows are refreshed quickly (deletion sync or
   * receiving files).
   *
   * The pass is incremental in what it *measures*: a row's available width and
   * every text width are cached, so an unchanged row costs cache lookups only.
   * The old implementation restored each row's full path and read it back,
   * which is one forced layout per row (O(n²)) and made toggles, window shifts
   * and resize events re-measure every completed/history row.
   */
  private scheduleAdaptivePathLayout(): void {
    this.applyAdaptivePathLayout();
  }

  private applyAdaptivePathLayout(): void {
    const scopes = Array.from(
      this.contentEl.querySelectorAll<HTMLElement>(".easy-sync-path-layout"),
    );
    for (const scope of scopes) this.applyAdaptivePathLayoutScope(scope);
  }

  /** Re-layout only the scopes below one subtree: a toggled `<details>` or a
   *  history body built lazily after the first paint. */
  private applyAdaptivePathLayoutWithin(root: ParentNode): void {
    const rootEl = root as HTMLElement;
    if (typeof rootEl.findAllSelf !== "function") return;
    for (const scope of rootEl.findAllSelf(".easy-sync-path-layout")) {
      this.applyAdaptivePathLayoutScope(scope);
    }
  }

  /**
   * Direct children only, deliberately: the windowed decision rows live one
   * level deeper (`.easy-sync-plan-virtual-window`) and must keep showing their
   * full path, because extracting a gray directory there drifts while the
   * window re-mounts during scrolling. Walking descendants instead of
   * `children` would silently reintroduce that drift.
   */
  private applyAdaptivePathLayoutScope(scope: HTMLElement): void {
    // Closed details still lay their subtree out on demand; measuring a long
    // skipped-group or history body inside one costs seconds per rebuild. The
    // toggle handler re-runs this pass for the subtree when it opens.
    if (typeof scope.closest === "function"
      && scope.closest("details:not([open])")) {
      return;
    }
    const width = scope.clientWidth;
    if (!(width > 0)) return;
    const rows: Array<{ root: HTMLElement; pathEl: HTMLElement; path: string }> = [];
    for (const child of Array.from(scope.children)) {
      if (!child.classList?.contains("easy-sync-path-layout-item")) continue;
      const pathEl = child.querySelector<HTMLElement>(".easy-sync-adaptive-path");
      const path = pathEl?.dataset.easySyncFullPath;
      if (!pathEl || !path) continue;
      rows.push({ root: child as HTMLElement, pathEl, path });
    }
    if (rows.length === 0) {
      for (const child of Array.from(scope.children)) {
        if (child.classList?.contains("easy-sync-path-directory")) child.remove();
      }
      return;
    }

    const font = this.resolveAdaptivePathFont(rows[0].pathEl);
    const fontKey = font?.key ?? "";
    let scopeState = this.adaptivePathScopeStates.get(scope);
    const widthChanged = !scopeState
      || scopeState.width !== width
      || scopeState.fontKey !== fontKey;
    if (!scopeState) {
      scopeState = { width, fontKey, directoryWidth: -1 };
      this.adaptivePathScopeStates.set(scope, scopeState);
    } else {
      scopeState.width = width;
      scopeState.fontKey = fontKey;
    }
    if (widthChanged) {
      scopeState.directoryWidth = -1;
      scopeState.directoryFont = undefined;
    }
    const planRange = this.resolveAdaptivePathRowRange(scope, rows.length);
    const plannedRows = rows.slice(planRange.start, planRange.end);

    const entries: AdaptivePathEntry[] = [];
    for (const row of plannedRows) {
      let state = this.adaptivePathRowStates.get(row.root);
      if (!state || state.path !== row.path || state.pathEl !== row.pathEl) {
        state = {
          root: row.root,
          pathEl: row.pathEl,
          path: row.path,
          availableWidth: row.pathEl.clientWidth,
          pathLeft: row.pathEl.getBoundingClientRect().left,
          appliedText: row.path,
          directory: null,
          directoryEl: null,
          indent: -1,
        };
        this.adaptivePathRowStates.set(row.root, state);
      } else if (widthChanged) {
        state.availableWidth = row.pathEl.clientWidth;
      }
      const rowState = state;
      entries.push({
        state: rowState,
        input: {
          path: row.path,
          availableWidth: rowState.availableWidth,
          measureTextWidth: (text: string) =>
            this.measureAdaptivePathText(row.pathEl, font, text),
        },
      });
    }

    const sequences: AdaptivePathEntry[][] = [];
    let sequence: AdaptivePathEntry[] = [];
    for (const entry of entries) {
      if (
        sequence.length > 0
        && Math.abs(sequence[0].state.pathLeft - entry.state.pathLeft) > 1
      ) {
        sequences.push(sequence);
        sequence = [];
      }
      sequence.push(entry);
    }
    if (sequence.length > 0) sequences.push(sequence);

    for (const items of sequences) {
      const decisions = buildAdaptivePathLayout(items.map((item) => item.input));
      this.applyAdaptivePathDecisions(scope, scopeState, items, decisions);
    }
    // Only a complete plan knows every live directory. A windowed plan leaves
    // the off-window tail's directories alone until a scroll extends the plan.
    if (planRange.start === 0 && planRange.end === rows.length) {
      const liveDirectories = new Set<HTMLElement>();
      for (const row of rows) {
        const state = this.adaptivePathRowStates.get(row.root);
        if (state?.directoryEl) liveDirectories.add(state.directoryEl);
      }
      for (const child of Array.from(scope.children)) {
        if (
          child.classList?.contains("easy-sync-path-directory")
          && !liveDirectories.has(child as HTMLElement)
        ) {
          child.remove();
        }
      }
    }
  }

  /**
   * The completed list is newest-first and only ~200px tall; plan a window
   * around what is visible instead of every retained row. The window moves
   * with the list's own scroll, so a per-file pass stays bounded no matter how
   * many rows the round retained. Other scopes (history round bodies, skip
   * folds) are built once, so a full plan there is a one-time cost.
   */
  private resolveAdaptivePathRowRange(
    scope: HTMLElement,
    rowCount: number,
  ): { start: number; end: number } {
    if (rowCount <= ADAPTIVE_PATH_PLAN_CHUNK) {
      return { start: 0, end: rowCount };
    }
    if (!scope.classList?.contains("is-limited")) {
      return { start: 0, end: rowCount };
    }
    const scrollTop = Number(scope.scrollTop) || 0;
    const clientHeight = Number(scope.clientHeight) || 0;
    const visibleStart = Math.floor(scrollTop / 26);
    const visibleEnd = Math.ceil((scrollTop + clientHeight) / 26);
    const start = Math.max(
      0,
      Math.min(rowCount - 1, visibleStart - ADAPTIVE_PATH_PLAN_CHUNK),
    );
    const end = Math.min(
      rowCount,
      Math.max(start + ADAPTIVE_PATH_PLAN_CHUNK, visibleEnd + ADAPTIVE_PATH_PLAN_CHUNK),
    );
    return { start, end };
  }

  private applyAdaptivePathDecisions(
    scope: HTMLElement,
    scopeState: AdaptivePathScopeState,
    items: readonly AdaptivePathEntry[],
    decisions: readonly AdaptivePathLayoutDecision[],
  ): void {
    for (let index = 0; index < items.length; index++) {
      const { state } = items[index];
      const decision = decisions[index];
      if (state.appliedText !== decision.displayPath) {
        state.pathEl.setText(decision.displayPath);
        state.appliedText = decision.displayPath;
      }
      if (!decision.directory) {
        if (state.directoryEl) {
          state.directoryEl.remove();
          state.directoryEl = null;
          state.directory = null;
        }
        continue;
      }
      let directory = state.directoryEl;
      if (!directory || directory.parentElement !== scope) {
        directory = scope.createDiv("easy-sync-path-directory");
        directory.setAttribute("aria-hidden", "true");
        state.root.before(directory);
        state.directoryEl = directory;
        state.indent = -1;
      }
      if (scopeState.directoryWidth < 0) {
        scopeState.directoryWidth = directory.clientWidth;
      }
      if (state.indent < 0) {
        state.indent = Math.max(
          0,
          state.pathEl.getBoundingClientRect().left
            - directory.getBoundingClientRect().left,
        );
      }
      if (scopeState.directoryFont === undefined) {
        scopeState.directoryFont = this.resolveAdaptivePathFont(directory);
      }
      const directoryFont = scopeState.directoryFont;
      const displayDirectory = this.fitAdaptiveDirectoryText(
        decision.directory,
        scopeState.directoryWidth,
        directoryFont?.key ?? "",
        (text: string) =>
          this.measureAdaptiveDirectoryText(directory, directoryFont, text),
      );
      directory.dataset.easySyncFullDirectory = decision.directory;
      if (directory.textContent !== displayDirectory) {
        directory.setText(displayDirectory);
      }
      if (state.indent > 0) {
        directory.style.setProperty(
          "--easy-sync-path-directory-indent",
          `${state.indent}px`,
        );
      }
      state.directory = decision.directory;
    }
  }

  /** One text width per (font, text). The cache is what keeps a layout pass
   *  away from forced layouts for rows that have not changed. */
  private measureAdaptivePathText(
    source: HTMLElement,
    font: AdaptivePathFont | null,
    text: string,
  ): number {
    const fontKey = font?.key ?? "";
    let bucket = this.adaptivePathTextWidths.get(fontKey);
    if (!bucket) {
      bucket = new Map();
      this.adaptivePathTextWidths.set(fontKey, bucket);
    }
    const cached = bucket.get(text);
    if (cached !== undefined) return cached;
    let width: number;
    if (source.textContent === text) {
      width = source.scrollWidth;
    } else {
      const probe = font ? this.ensureAdaptivePathProbe(source, font) : null;
      if (probe) {
        probe.textContent = text;
        width = probe.scrollWidth;
      } else {
        // No document (unit-test fakes): measure on the live element, exactly
        // like the old implementation. Real views always use the probe.
        const previous = source.textContent ?? "";
        source.setText(text);
        width = source.scrollWidth;
        source.setText(previous);
      }
    }
    bucket.set(text, width);
    if (bucket.size > 20_000) bucket.clear();
    return width;
  }

  /** Directories use the monospace UI family; when it really is monospace the
   *  width is character-count × advance, so tail fitting needs no layout. */
  private measureAdaptiveDirectoryText(
    source: HTMLElement,
    font: AdaptivePathFont | null,
    text: string,
  ): number {
    const advance = this.resolveAdaptiveMonospaceAdvance(source, font);
    // The character-count shortcut is only truthful for printable ASCII,
    // where a monospace face really advances every glyph by one cell. CJK,
    // full-width punctuation and other fallback glyphs are wider than the
    // ASCII advance, so counting them as one cell under-estimates the string
    // and makes `fitDirectoryTail` keep a directory that CSS then clips at
    // the tail (losing the deepest, most useful segments).
    if (advance !== null && /^[\x20-\x7E]*$/.test(text)) {
      return Math.ceil(advance * text.length);
    }
    return this.measureAdaptivePathText(source, font, text);
  }

  private resolveAdaptiveMonospaceAdvance(
    source: HTMLElement,
    font: AdaptivePathFont | null,
  ): number | null {
    const key = font?.key ?? "";
    if (this.adaptivePathMonospaceAdvances.has(key)) {
      return this.adaptivePathMonospaceAdvances.get(key) ?? null;
    }
    const wide = this.measureAdaptivePathText(source, font, "M".repeat(24));
    const narrow = this.measureAdaptivePathText(source, font, "i".repeat(24));
    const advance = wide > 0 && Math.abs(wide - narrow) <= 1
      ? wide / 24
      : null;
    this.adaptivePathMonospaceAdvances.set(key, advance);
    return advance;
  }

  private fitAdaptiveDirectoryText(
    directory: string,
    width: number,
    fontKey: string,
    measureText: (text: string) => number,
  ): string {
    const key = `${fontKey}\u0000${width}\u0000${directory}`;
    const cached = this.adaptivePathDirectoryTexts.get(key);
    if (cached !== undefined) return cached;
    const fitted = fitDirectoryTail(directory, width, measureText);
    this.adaptivePathDirectoryTexts.set(key, fitted);
    if (this.adaptivePathDirectoryTexts.size > 5_000) {
      this.adaptivePathDirectoryTexts.clear();
    }
    return fitted;
  }

  private resolveAdaptivePathFont(el: HTMLElement): AdaptivePathFont | null {
    if (typeof getComputedStyle !== "function") return null;
    const style = getComputedStyle(el);
    const spec: AdaptivePathFontSpec = {
      family: style.fontFamily,
      size: style.fontSize,
      weight: style.fontWeight,
      style: style.fontStyle,
      letterSpacing: style.letterSpacing,
      textTransform: style.textTransform,
    };
    const key = [
      spec.family,
      spec.size,
      spec.weight,
      spec.style,
      spec.letterSpacing,
      spec.textTransform,
    ].join("\u0000");
    return { key, spec };
  }

  private ensureAdaptivePathProbe(
    source: HTMLElement,
    font: AdaptivePathFont,
  ): HTMLElement | null {
    const doc = source.ownerDocument;
    if (!doc?.body) return null;
    let probe = this.adaptivePathProbe;
    if (!probe || probe.ownerDocument !== doc) {
      probe?.remove();
      probe = doc.body.createSpan("easy-sync-path-measure-probe");
      probe.setAttribute("aria-hidden", "true");
      this.adaptivePathProbe = probe;
      this.adaptivePathProbeFontKey = null;
    }
    if (this.adaptivePathProbeFontKey !== font.key) {
      probe.setCssProps({
        "--easy-sync-probe-font-family": font.spec.family,
        "--easy-sync-probe-font-size": font.spec.size,
        "--easy-sync-probe-font-weight": font.spec.weight,
        "--easy-sync-probe-font-style": font.spec.style,
        "--easy-sync-probe-letter-spacing": font.spec.letterSpacing,
        "--easy-sync-probe-text-transform": font.spec.textTransform,
      });
      this.adaptivePathProbeFontKey = font.key;
    }
    return probe;
  }

  /** Returns true when a row was actually written (inserted, rewritten or
   *  removed). Every writer applies adaptive extraction to its own new rows in
   *  the same task; existing rows are never re-measured from here. */
  private appendNewFileRows(files: readonly FileProgress[]): boolean {
    if (files.length === 0 || !this.progressPanelEl) return false;
    const rows = partitionCompletedProgressRows(files);
    let wrote = false;
    if (rows.action.length > 0) {
      wrote = this.appendCompletedActionRows(rows.action) || wrote;
    }
    if (rows.skipped.length > 0) {
      wrote = this.appendProgressSkipRows(rows.skipped) || wrote;
    }
    return wrote;
  }

  private appendCompletedActionRows(files: readonly FileProgress[]): boolean {
    const panel = this.progressPanelEl;
    if (!panel) return false;
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    if (!this.progressSubtitleEl) {
      this.progressSubtitleEl = panel.createDiv("easy-sync-progress-subtitle");
      this.progressSubtitleEl.setText(
        t("syncView.progress.completed", {
          count: resolveCompletedActionCount(this.plugin.progressStore.state),
        }),
      );
    }
    let wrote = false;
    if (!this.fileListEl || !this.completedFileRowsLedger) {
      // Fallback: no rendered list (or a stale ledger) to diff against. The
      // whole list is new; the scope pass still measures only cache misses.
      this.fileListEl?.remove();
      this.fileListEl = null;
      this.renderFileResults(panel, [...files], true);
      if (this.fileListEl) this.applyAdaptivePathLayoutScope(this.fileListEl);
      wrote = true;
    } else {
      const display = selectCompletedDisplayRows(files);
      const topPaths = new Set(display.rows.map((file) => file.path));
      const diff = diffCompletedFileRows(this.completedFileRowsLedger, files);
      this.completedFileRowsLedger = diff.nextLedger;
      const removeSet = new Set(diff.removePaths);
      // A path whose row key changed without being new is an in-place rewrite:
      // the same file's row flipped to failed (its shared checkpoint did not
      // commit) or was re-settled. Replace that row where it stands — moving it
      // to the top would make an old row jump under the user's eyes.
      const rewritten = new Set<string>();
      for (const file of diff.prepend) {
        if (!removeSet.has(file.path) || !topPaths.has(file.path)) continue;
        const existing = this.completedMountedRows.get(file.path);
        if (!existing) continue;
        const replacement = renderFileRow(file, this.fileListEl, t, true);
        this.removeAdjacentPathLayoutDirectory(existing);
        existing.replaceWith(replacement);
        this.completedMountedRows.set(file.path, replacement);
        rewritten.add(file.path);
      }
      // Drop rows that left the mounted page (retired or pushed past it).
      for (const [path, row] of Array.from(this.completedMountedRows)) {
        if (topPaths.has(path) && !(removeSet.has(path) && !rewritten.has(path))) {
          continue;
        }
        this.removeAdjacentPathLayoutDirectory(row);
        row.remove();
        this.completedMountedRows.delete(path);
      }
      // Walk the page from oldest to newest and insert anything missing before
      // its newer neighbour. New completions land at the top; a row entering
      // the page after removals lands above the summary row.
      let anchor: HTMLElement | null = this.completedOmittedRowEl;
      for (let index = display.rows.length - 1; index >= 0; index--) {
        const file = display.rows[index];
        const existing = this.completedMountedRows.get(file.path);
        if (existing) {
          anchor = this.pathLayoutInsertionAnchor(existing);
          continue;
        }
        const row = renderFileRow(file, this.fileListEl, t, true);
        if (anchor) this.fileListEl.insertBefore(row, anchor);
        else this.fileListEl.appendChild(row);
        this.completedMountedRows.set(file.path, row);
        anchor = row;
      }
      wrote = diff.prepend.length > 0 || removeSet.size > 0;
      this.updateCompletedOmittedRow(display.omitted, t);
      if (this.completedOmittedRowEl) {
        this.fileListEl.appendChild(this.completedOmittedRowEl);
      }
      // Re-plan with the row cache: existing rows do no DOM reads, and only
      // rows whose display path actually changed get a write. A shared-prefix
      // group can change when a new row lands next to an existing one, so the
      // whole scope is re-planned instead of just the inserted roots.
      if (wrote) this.applyAdaptivePathLayoutScope(this.fileListEl);
    }
    this.pinProgressSkipFoldLast();
    this.progressSubtitleEl?.setText(
      t("syncView.progress.completed", {
        count: resolveCompletedActionCount(this.plugin.progressStore.state),
      }),
    );
    return wrote;
  }

  /** A row leaving the DOM takes its own gray directory with it. The next row
   *  gets a fresh one from the scope pass when it is inside the planned
   *  window; keeping the old node risked a duplicate. */
  private removeAdjacentPathLayoutDirectory(row: HTMLElement): void {
    const directory = row.previousElementSibling as HTMLElement | null;
    if (directory?.classList.contains("easy-sync-path-directory")) {
      directory.remove();
    }
  }

  /** Inserting before a row's gray directory keeps the directory bound to the
   *  row it describes. */
  private pathLayoutInsertionAnchor(row: HTMLElement): HTMLElement {
    const previous = row.previousElementSibling as HTMLElement | null;
    return previous?.classList.contains("easy-sync-path-directory")
      ? previous
      : row;
  }

  /**
   * 按设置跳过的行在运行中也收进一个折叠组（2026-10-25 拍板）：零动作条目
   * 不进计数、不逐行铺开；组标题承载规则与数量，组内只留图标＋路径。
   */
  private appendProgressSkipRows(files: readonly FileProgress[]): boolean {
    const panel = this.progressPanelEl;
    if (!panel) return false;
    if (
      !this.progressSkipGroupEl
      || !this.progressSkipListEl
      || !this.progressSkipTitleEl
      || !this.progressSkipRowsLedger
    ) {
      const fold = this.createSkipFold(panel, files);
      this.progressSkipGroupEl = fold.group;
      this.progressSkipListEl = fold.list;
      this.progressSkipTitleEl = fold.title;
      this.progressSkipRowsLedger = fold.ledger;
      // The freshly built fold is a brand-new scope: every row in it is new.
      this.applyAdaptivePathLayoutScope(fold.list);
      this.pinProgressSkipFoldLast();
      return true;
    }
    const diff = diffCompletedFileRows(this.progressSkipRowsLedger, files);
    this.progressSkipRowsLedger = diff.nextLedger;
    if (diff.removePaths.length > 0) {
      const removeSet = new Set(diff.removePaths);
      for (const row of Array.from(this.progressSkipListEl.children) as HTMLElement[]) {
        const path = row.dataset.easySyncCompletedPath;
        if (path && removeSet.has(path)) {
          this.removeAdjacentPathLayoutDirectory(row);
          row.remove();
        }
      }
    }
    for (let i = diff.prepend.length - 1; i >= 0; i--) {
      this.appendSkipFoldRow(this.progressSkipListEl, diff.prepend[i], true);
    }
    if (diff.prepend.length > 0 || diff.removePaths.length > 0) {
      this.applyAdaptivePathLayoutScope(this.progressSkipListEl);
    }
    this.progressSkipTitleEl.setText(
      this.plugin.i18n.t("syncView.skipGroup.title", {
        count: diff.nextLedger.size,
      }),
    );
    return diff.prepend.length > 0 || diff.removePaths.length > 0;
  }

  /** 折叠组恒排在动作列表之后：冲突／删除行在跳过项之后结算，列表可能是
   *  后补的，必须把组重新压到面板末尾。 */
  private pinProgressSkipFoldLast(): void {
    if (this.progressSkipGroupEl && this.progressPanelEl) {
      this.progressPanelEl.appendChild(this.progressSkipGroupEl);
    }
  }

  /** 失败／部分完成且正文空白时点「立即同步」：先打开历史（最新失败轮自动展开），
   *  再照常发起同步；历史已打开不干预。 */
  private revealHistoryForRetry(): void {
    const history = this.plugin.state?.syncHistory ?? [];
    // A recovery-only ledger row is not the round the user is retrying; pin the
    // latest ordinary visible sync even if a recovery entry was prepended.
    const latest = latestVisibleSyncHistoryEntry(history) ?? history[0];
    if (!shouldRevealHistoryOnRetry({
      historyExpanded: this.historyExpanded,
      bodyMode: this.renderedBodyMode,
      autoSyncPaused: this.plugin.autoSyncPaused,
      latestHistoryStatus: latest?.status,
      residualDeferrals: hasUnresolvedVisibleDeferrals(latest),
    }) || !latest) return;
    this.historyExpanded = true;
    this.historyRevealEntryId = latest.id;
    this.historyRevealCollapsedIds.delete(latest.id); // 新的显式求助：收起过也重新展开
    this.render();
  }

  private toolbarLabels(): SyncViewToolbarLabels {
    return {
      history: this.plugin.i18n.t("syncView.history.title"),
      settings: this.plugin.i18n.t("syncView.openSettings"),
      feedback: this.plugin.i18n.t("syncView.openFeedback"),
      openScopeManage: this.plugin.i18n.t("syncView.openScopeManage"),
      expandAll: this.plugin.i18n.t("syncView.expandAll"),
      collapseAll: this.plugin.i18n.t("syncView.collapseAll"),
    };
  }

  private toolbarActionHandlers(): SyncViewToolbarActionHandlers {
    return {
      onHistory: () => this.toggleHistoryExpandedFromToolbar(),
      onSettings: () => this.plugin.openPluginSettings(),
      onFeedback: () => openFeedbackFlow(this.plugin),
      onOpenScopeManage: () => { new ConfigSyncModal(this.plugin).open(); },
      onToggleAllDetails: () => this.toggleAllDetailsFromToolbar(),
    };
  }

  private renderToolbar(container: HTMLElement): void {
    this.collapseToggleButtonEl = renderLegacySyncViewToolbar(
      container,
      this.toolbarLabels(),
      {
        historyExpanded: this.historyExpanded,
        expand: this.shouldExpandAllDetails(),
      },
      this.toolbarActionHandlers(),
    ).collapse;
  }

  private usesNativeViewActionMenu(): boolean {
    return usesHostNativeViewActions(this.app, this.platformFacts?.isMobile ?? false);
  }

  /** Register the five sidebar actions through the public ItemView API when
   *  the native mobile interface is active; the host owns the More menu. */
  private ensureNativeToolbarActions(): void {
    if (this.nativeToolbarRegistered) return;
    const buttons = registerHostNativeViewActions(
      (icon, title, callback) => this.addAction(icon, title, callback),
      this.toolbarLabels(),
      this.shouldExpandAllDetails(),
      this.toolbarActionHandlers(),
    );
    this.nativeHistoryButtonEl = buttons.history;
    this.nativeCollapseButtonEl = buttons.collapse;
    this.collapseToggleButtonEl = buttons.collapse;
    this.nativeToolbarRegistered = true;
    updateNativeHistoryButtonPresentation(buttons.history, this.historyExpanded);
    this.updateCollapseTogglePresentation();
  }

  private toggleHistoryExpandedFromToolbar(): void {
    // 用户亲手开关历史即接管：本次显式展开不再强撑。
    this.historyExpanded = !this.historyExpanded;
    this.historyRevealEntryId = null;
    this.render();
  }

  /* The native-phone idle transition animates the whole view-content root,
     so keep the speed chip a direct child of the leaf's content wrapper
     instead of a descendant: the status area can slide/fade across idle ↔
     running without moving or fading the independently pinned chip. */
  private transferRateMount(container: HTMLElement): HTMLElement {
    const body = container.ownerDocument?.body;
    const nativePhone = this.platformFacts.isMobile
      && !!body
      && body.classList.contains("is-mobile")
      && body.classList.contains("is-phone")
      && body.classList.contains("has-native-chrome");
    return nativePhone ? container.parentElement ?? container : container;
  }

  private findTransferRateIndicator(
    container: HTMLElement = this.contentEl,
  ): HTMLElement | null {
    const inside = container.querySelector?.<HTMLElement>(
      ".easy-sync-transfer-rate",
    );
    if (inside) return inside;
    const parent = container.parentElement;
    if (!parent) return null;
    for (const child of Array.from(parent.children ?? [])) {
      if (child.classList?.contains("easy-sync-transfer-rate")) {
        return child as HTMLElement;
      }
    }
    return null;
  }

  private removeTransferRateIndicator(): void {
    this.findTransferRateIndicator()?.remove();
    this.contentEl.querySelector?.(".easy-sync-transfer-rate-tail")?.remove();
  }

  private updateTransferRateIndicator(
    indicator: HTMLElement,
    chip: { icon: string; value: string | null; level: TransferSignalLevel | null },
  ): void {
    for (const level of ["high", "medium", "low", "zero"] as const) {
      indicator.toggleClass(`is-${level}`, chip.level === level);
    }
    let iconEl = indicator.querySelector?.<HTMLElement>(
      ".easy-sync-transfer-rate-icon",
    );
    if (!iconEl) iconEl = indicator.createSpan("easy-sync-transfer-rate-icon");
    setIcon(iconEl, chip.icon);
    const text = chip.value;
    const valueEl = indicator.querySelector?.<HTMLElement>(
      ".easy-sync-transfer-rate-value",
    );
    if (valueEl && text !== null) {
      if (valueEl.textContent !== text) valueEl.setText(text);
    } else if (valueEl) {
      valueEl.remove();
    } else if (text !== null) {
      indicator.createSpan("easy-sync-transfer-rate-value").setText(text);
    }
  }

  /** Passive connection-speed reading. Mobile: a compact fixed chip pinned
   *  (via JS-measured viewport offset) just above the host bottom action
   *  bar; desktop: a panel-footer band at the bottom right. Both carriers
   *  share the same rendering, level classes and color treatment — only
   *  positioning differs. */
  private renderTransferRateFooter(container: HTMLElement): void {
    const chip = this.resolveTransferChip();
    if (!chip) return;
    const mount = this.transferRateMount(container);
    const existing = this.findTransferRateIndicator(container);
    if (existing && existing.parentElement !== mount) existing.remove();
    const indicator = existing && existing.parentElement === mount
      ? existing
      : mount.createDiv("easy-sync-transfer-rate");
    const isMobile = this.platformFacts.isMobile;
    if (isMobile) {
      indicator.addClass("is-mobile-footer");
      if (!container.querySelector?.(".easy-sync-transfer-rate-tail")) {
        container.createSpan({ cls: "easy-sync-transfer-rate-tail", attr: { "aria-hidden": "true" } });
      }
    } else {
      indicator.addClass("is-panel-footer");
    }
    // A full rebuild wipes the view root, not the externally mounted chip:
    // update it in place so its anchor top and pending state survive.
    this.updateTransferRateIndicator(indicator, chip);
    if (indicator === existing) return;
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    setTooltip(indicator, t("syncView.transferRate.title"));
    if (isMobile) {
      // Invisible until the first valid anchor lands (visibility, not
      // display, so the chip's height stays measurable): without this the
      // chip flashes at its CSS fallback position — the "drift to the top
      // right, then snap down" the user saw when opening the drawer
      // instantly, before the buttons row reached its final place.
      indicator.addClass("is-anchor-pending");
      this.positionTransferRateFooter(indicator);
      this.scheduleTransferRateAnchorSettle();
    }
  }

  /** Pin the mobile chip above the host's live bottom controls, wherever the
   *  host places them: the legacy in-page buttons row, or the native bottom
   *  strip that reserves the safe area under the native sidebar bar. Measure
   *  the live position and set the chip's leaf-relative `top` from it. */
  private positionTransferRateFooter(indicator: HTMLElement): void {
    const anchor = this.findTransferRateAnchor();
    if (!anchor) return; // nothing to measure yet — stay anchor-pending
    const anchorRect = anchor.getBoundingClientRect();
    // Measure against the chip's own parent, not the view-content root:
    // idle transitions translate that root, which must not jitter the pin.
    const frameRect = (indicator.parentElement ?? this.contentEl)
      .getBoundingClientRect();
    // The first successful measurement clears the pending-invisible state;
    // from here on only a genuinely off-screen row hides the chip.
    indicator.removeClass("is-anchor-pending");
    const offScreen =
      anchorRect.bottom < frameRect.top
      || anchorRect.top > frameRect.bottom;
    indicator.toggleClass("is-hidden", offScreen);
    if (offScreen) return;
    indicator.style.setProperty(
      "--transfer-rate-top",
      `${Math.max(
        0,
        Math.round(anchorRect.top - frameRect.top - indicator.offsetHeight - 4),
      )}px`,
    );
  }

  private findTransferRateAnchor(): HTMLElement | null {
    const buttons = this.contentEl.querySelector<HTMLElement>(
      ".nav-buttons-container",
    );
    if (buttons) return buttons;
    if (!this.usesNativeViewActionMenu()) return null;
    return findNativeDrawerBottomAnchor(this.contentEl);
  }

  private transferRatePositionFrameId: number | null = null;

  private scheduleTransferRateFooterPosition(): void {
    if (this.transferRatePositionFrameId !== null) return;
    this.transferRatePositionFrameId = compatRequestAnimationFrame(() => {
      this.transferRatePositionFrameId = null;
      const indicator = this.findTransferRateIndicator();
      if (indicator) this.positionTransferRateFooter(indicator);
    });
  }

  private transferRateSettleTimeoutIds: number[] = [];

  /** Drawer-open animations (and the host relocating the buttons row between
   *  narrow/wide layouts) keep moving the anchor after the first
   *  measurement: re-measure on a short bounded schedule so the chip lands
   *  together with the drawer instead of trailing it. */
  private scheduleTransferRateAnchorSettle(): void {
    for (const delay of [80, 200, 450]) {
      this.transferRateSettleTimeoutIds.push(
        window.setTimeout(() => this.scheduleTransferRateFooterPosition(), delay),
      );
    }
  }

  /**
   * One chip, one data shape. The chip's icon+value slot is shared: a cloud
   * reading draws the signal ladder, an active LAN session draws its phase
   * icon (`house-wifi` pairing / `wifi` connected / `wifi-sync` transferring)
   * and reuses the same value slot for the measured rate. null = nothing to
   * show, so the carrier keeps its pre-existing "no reading, no chip" layout.
   *
   * Only a LAN session that has an actual measured value may take the chip
   * from a cloud reading (2026-12-13, revised 2026-12-15). The manager reports
   * `transferring` on the first byte, but the LAN activity's first quotable
   * sample needs 500 ms; an empty `wifi-sync` value slot during that window
   * hid a moving cloud transfer. Pairing, connected, transferring-without-a-
   * value and expired LAN values are phase facts, not speed readings: cloud
   * first, phase icon only when no cloud reading exists.
   */
  private resolveTransferChip(): {
    icon: string;
    value: string | null;
    level: TransferSignalLevel | null;
  } | null {
    const lan = this.plugin.getLanTransferIndicator?.();
    const reading = this.plugin.getTransferRateReading();
    if (lan && lan.phase === "transferring" && lan.kbps !== null) {
      return {
        icon: lanTransferPhaseIcon(lan.phase),
        value: lan.kbps !== null ? formatTransferRate(lan.kbps) : null,
        level: lan.kbps !== null ? transferRateLevel(lan.kbps) : null,
      };
    }
    if (reading) {
      return {
        // Lucide ladder: full bars read as "excellent"; signal-zero means the
        // link moved no bytes at all during attempted transfers.
        icon: reading.level === "high" ? "signal" : `signal-${reading.level}`,
        value: reading.kbps !== null ? formatTransferRate(reading.kbps) : null,
        level: reading.level,
      };
    }
    if (lan) {
      return {
        icon: lanTransferPhaseIcon(lan.phase),
        value: null,
        level: null,
      };
    }
    return null;
  }

  /**
   * Once a second, re-evaluate the running stage phrase and its numeric slot:
   * reveal deadlines, phase counts and the elapsed fallback. This is a light
   * in-place patch only — no render, and no new recurring timer.
   */
  private refreshRunningPresentation(now = Date.now()): void {
    const progress = this.plugin.progressStore.state;
    if (!isAnySyncActivityRunning(
      progress,
      this.plugin.syncExecutor?.isRunning ?? false,
      this.plugin.syncExecutor?.hasSideActionsInFlight ?? false,
    )) return;
    const runningLabel = this.runningStatusLabel(progress, now);
    if (this.statusTextEl && this.statusTextEl.textContent !== runningLabel) {
      this.statusTextEl.setText(runningLabel);
    }
    this.updateProgressCounter({
      isRunning: true,
      progress,
      mutationRecovery: this.plugin.getMutationRecoveryDisplayState(),
      now,
    });
    this.scheduleStatusReveal(progress, now);
  }

  /**
   * Keep at most one pending reveal for the current stage. A stage name or
   * count that has not survived its readable window must not repaint the line;
   * the one-shot fires at the deadline and the next patch re-evaluates. Phase
   * changes and lifecycle exits clear it, and the 1s interval above remains the
   * only recurring timer.
   */
  private scheduleStatusReveal(
    progress: Readonly<SyncProgressState>,
    now = Date.now(),
  ): void {
    if (this.statusRevealTimer !== null) {
      window.clearTimeout(this.statusRevealTimer);
      this.statusRevealTimer = null;
    }
    if (!isAnySyncActivityRunning(
      progress,
      this.plugin.syncExecutor?.isRunning ?? false,
      this.plugin.syncExecutor?.hasSideActionsInFlight ?? false,
    )) return;
    const delay = resolveSyncActivityRevealDelay(progress, now);
    if (delay <= 0) return;
    this.statusRevealTimer = window.setTimeout(() => {
      this.statusRevealTimer = null;
      if (!this.closed) this.renderProgress();
    }, delay + 16);
  }

  /** Live cadence and settled-run paths update the existing indicator
   *  in place — a remove-and-rerender would flash the mobile chip and force
   *  a pointless re-anchor. Renders only when no indicator exists yet.
   *  Both sources (LAN session, cloud reading) go through `resolveTransferChip`,
   *  so a session starting or ending swaps the icon/value without any new
   *  carrier, copy or layout. */
  private refreshTransferRateValue(): void {
    const chip = this.resolveTransferChip();
    if (!chip) {
      this.removeTransferRateIndicator();
      return;
    }
    const indicator = this.findTransferRateIndicator();
    if (!indicator) {
      this.renderTransferRateFooter(this.contentEl);
      return;
    }
    this.updateTransferRateIndicator(indicator, chip);
  }

  private toggleAllDetailsFromToolbar(): void {
    const expand = this.shouldExpandAllDetails();
    // 一次用户动作同时覆盖计划面与待处理面：两处共用同一份会话级覆盖，
    // 新出现的可展开项（含下一轮新计划）都服从它。
    this.sessionOverride = expand ? "expanded" : "collapsed";
    // 工具栏批量手势是更强的用户接管：撤销本次显式展开；展开时也清掉
    // 用户逐轮收起的记忆，让「全部展开」真正铺开所有轮次。
    this.historyRevealEntryId = null;
    if (expand) this.historyRevealCollapsedIds.clear();
    this.planGroupExpandedState.clear();
    // 工具栏是全局手势：行级记忆也一并清空。否则行级选择会压过这次显式
    // 选择，换窗重挂后部分行回到旧状态，按钮看起来失灵／混合（2026-10-29 现场）。
    this.planRowExpandedState.clear();
    // The recovery-file disclosure is a row-level gesture too: an explicit
    // bulk expand/collapse overrides it, so drop the old gesture memory and
    // let the new session override decide on the next rebuild.
    this.recoveryDetailsUserSet = false;
    this.recoveryDetailsOpen = false;
    this.toggleAllDetails();
    this.updateCollapseTogglePresentation();
  }

  private isSessionCollapsed(): boolean {
    return this.sessionOverride === "collapsed";
  }

  private shouldExpandAllDetails(): boolean {
    const details = [
      ...this.contentEl.querySelectorAll<HTMLDetailsElement>(
        ".easy-sync-tree-item",
      ),
    ].filter(isToolbarBulkToggleTarget);
    // 还没有可展开项可读时按会话覆盖回答：默认态与折叠态下「全部展开」才是
    // 用户的下一步动作，只有显式展开过才轮到「全部折叠」。
    if (details.length === 0) return this.sessionOverride !== "expanded";
    return shouldExpandAllVisibleDetails(details.map((detail) => detail.open));
  }

  private updateCollapseTogglePresentation(): void {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    updateToolbarCollapseButton(
      this.collapseToggleButtonEl,
      this.shouldExpandAllDetails(),
      {
        expandAll: t("syncView.expandAll"),
        collapseAll: t("syncView.collapseAll"),
      },
    );
  }

  private toggleAllDetails(): void {
    // 默认态下不在这里铺开或收起任何东西：每个区域按自己的类别默认渲染
    // （含决策项的分组与决策行展开、只读项折叠）。只有用户显式点过工具栏
    // 之后，才由这一份会话级覆盖统一压过类别默认。
    if (this.sessionOverride === "default") return;
    const details = [
      ...this.contentEl.querySelectorAll<HTMLDetailsElement>(".easy-sync-tree-item"),
    ].filter(isToolbarBulkToggleTarget);
    if (this.isSessionCollapsed()) {
      const expandedPlanGroups = new Set(
        [...this.planGroupExpandedState]
          .filter(([, open]) => open)
          .map(([group]) => group),
      );
      for (const d of details) {
        // A recovery-file fold the user opened in this item is a row-level
        // gesture: the collapse override must not close it. Toolbar clicks
        // clear this memory first, so a new bulk collapse still wins.
        if (this.recoveryDetailsUserSet && d.dataset.easySyncRecoveryDetails === "1") {
          if (this.recoveryDetailsOpen) d.setAttribute("open", "");
          else d.removeAttribute("open");
          continue;
        }
        d.removeAttribute("open");
      }
      if (this.renderedBodyMode === "plan") {
        for (const d of details) {
          const group = d.dataset.easySyncPlanGroup as SyncActionGroup | undefined;
          if (group && expandedPlanGroups.has(group)) d.setAttribute("open", "");
        }
      }
    } else {
      for (const d of details) {
        // A full rebuild re-applies the toolbar override, but a plan group the
        // user collapsed after the bulk expand keeps its own group gesture
        // (row/group gesture > session override). The toolbar's own expand
        // click clears this map before calling here, so an explicit
        // "expand all" still opens every group.
        // A recovery-file fold the user collapsed is likewise a row gesture.
        if (this.recoveryDetailsUserSet && d.dataset.easySyncRecoveryDetails === "1") {
          if (!this.recoveryDetailsOpen) d.removeAttribute("open");
          continue;
        }
        if (this.renderedBodyMode === "plan") {
          const group = d.dataset.easySyncPlanGroup as
            | SyncActionGroup
            | undefined;
          if (group && this.planGroupExpandedState.get(group) === false) {
            d.removeAttribute("open");
            continue;
          }
        }
        d.setAttribute("open", "");
      }
    }
    // 程序化批量开合改变了每行的真实高度，但窗口化列表的高度模型不知道：
    // 行内量高缓存与偏移估算仍按旧的开合态记账，挂载窗口会按旧容器高度
    // 原地长高溢出，把更新提示行与历史区盖在下面。行级手势走
    // rememberPlanRowExpansion，正文重建路径结尾也有同一组收尾；这里补齐
    // 第三个程序化写入口，三个入口对齐同一新鲜度规则。
    this.planRowHeights.clear();
    this.planRowLayoutRevision += 1;
    this.schedulePlanViewportRender();
  }

  private renderStatusPanel(
    container: HTMLElement,
    state: StatusPanelState,
  ): void {
    const panel = container.createDiv("easy-sync-status-panel");
    this.statusLineEl = panel.createDiv("easy-sync-status-line");
    this.statusIconEl = this.statusLineEl.createSpan("easy-sync-status-icon");
    this.statusTextEl = this.statusLineEl.createSpan("easy-sync-status-text");
    this.statusDetailEl = panel.createDiv("easy-sync-status-detail");
    this.updateStatusPanel(state);

    const actions = panel.createDiv("easy-sync-primary-actions");
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    const recoveryActionKey = state.mutationRecovery
      ? mutationRecoveryPrimaryActionKey(state.mutationRecovery)
      : null;
    const action = resolveSyncViewPrimaryAction({
      isLoggedIn: state.isLoggedIn,
      // 同步入口占用同样落到运行档：入口只读准备期 armed 后 canCancel 为真，
      // 主动作显示「取消同步」；未 armed 时拿到现役的禁用「处理中…」，而不是
      // 一颗点了只弹 busy 的「立即同步」。
      isRunning: state.isRunning || state.syncEntryInProgress,
      canCancel: state.canCancel,
      cancelling: state.progress.cancelRequested,
      planReviewActive: state.planReviewActive,
      planReviewDetailsState: state.planReviewDetailsState,
      reviewKind: this.plugin.state?.planReviewAuthorization?.reviewKind,
      recoveryActionKey,
      isInitializing: state.isInitializing,
      isPending: state.isPending,
      devicePending: (this.plugin.auth?.deviceAttempt ?? null) !== null,
    });
    this.renderStatusPanelPrimaryAction({
      action,
      actions,
      state,
      t,
      cancelLabelKey: resolveSyncViewCancelLabelKey(state.progress),
    });
  }

  /**
   * Render the status panel's fixed primary action button for the resolved
   * action kind.
   *
   * Contract: `actions` is the live container element the button is appended
   * into (threaded by reference, never cloned); `t` is the plugin-bound
   * translator; `action` and `state` are read-only inputs. The phase neither
   * reassigns a host binding nor terminates the host, so it returns void.
   */
  private renderStatusPanelPrimaryAction(args: {
    action: SyncViewPrimaryActionKind;
    actions: ReturnType<HTMLElement["createDiv"]>;
    state: StatusPanelState;
    t: EasySyncPlugin["i18n"]["t"];
    cancelLabelKey: "syncView.cancelDownload" | "syncView.cancelSync";
  }): void {
    const { action, actions, state, t, cancelLabelKey } = args;
    switch (action.kind) {
      case "cancel": {
        const cancelButton = new ButtonComponent(actions)
          .setButtonText(t(cancelLabelKey));
        // Same button as cancel-sync, same tinted tier and same click handler:
        // only the label follows the activity (2026-11-27 / 2026-12-02).
        applyDestructiveButton(cancelButton);
        cancelButton.onClick(() => {
          void this.plugin.cancelSync();
        });
        break;
      }
      case "processing": {
        new ButtonComponent(actions)
          .setButtonText(t("syncView.conflict.processing"))
          .setDisabled(true);
        break;
      }
      case "plan-review-restore": {
        const recovering = action.recovering;
        const detailsButton = new ButtonComponent(actions)
          .setButtonText(t(
            recovering
              ? "syncPlan.restoringDetails"
              : "syncPlan.restoreDetails",
          ))
          .setCta()
          .setDisabled(recovering);
        if (!recovering) {
          detailsButton.onClick(() => {
            this.recoverPlanReviewDetails(
              state.planReviewRevision,
              true,
            );
          });
        }
        break;
      }
      case "plan-review-confirm": {
        new ButtonComponent(actions)
          .setButtonText(t(
            action.migration
              ? "syncPlan.confirmMigration"
              : "syncPlan.confirmExecute",
          ))
          .setCta()
          .onClick(() => {
            void this.plugin.executePlanReview(state.planReviewRevision);
          });
        break;
      }
      case "recovery": {
        // Only real recovery decisions keep a primary action: keep-side
        // review and scope-recovery retry. Other recovery states render
        // honest status without a choice button (no fake "check again").
        const actionKey = action.actionKey;
        new ButtonComponent(actions)
          .setButtonText(t(actionKey))
          .setCta()
          .setDisabled(state.isInitializing)
          .onClick(() => {
            if (actionKey === "syncView.recovery.reviewDetails") {
              // 恢复区正文不列文件：打开历史即可，最新那轮按默认规则自然展开（F54）。
              this.historyExpanded = true;
              this.render();
              void this.openMutationRecoveryResolution();
              return;
            }
            // retryScopeRecovery: a manual round re-runs remote scope recovery.
            void this.plugin.startManualSync();
          });
        break;
      }
      case "sync-now": {
        // Logged in without a durable plan review or a real recovery decision
        // (e.g. waiting-network/checking recovery with no action): keep the
        // fixed top primary button a working "sync now" button — never swap it
        // for a dead "login" button (review 2026-09-02 finding ⑧, C9 P1).
        // Waiting/exhausted recovery uses the same entry and execution path;
        // only the visible label is "Retry" because it describes the user's
        // next move more honestly than a fresh sync.
        const label = state.mutationRecovery?.kind === "waiting-network"
          ? t("syncView.recovery.retry")
          : t("command.syncNow");
        new ButtonComponent(actions)
          .setButtonText(label)
          .setCta()
          .setDisabled(state.isInitializing)
          .onClick(() => {
            // 失败／部分完成空白态的重试是一次求助：先把历史打开并展开那一轮，
            // 同步仍照常发起。历史已打开时不干预（见 helper）。
            this.revealHistoryForRetry();
            void this.plugin.startManualSync();
          });
        break;
      }
      case "auth": {
        const button = new ButtonComponent(actions)
          .setButtonText(t(action.labelKey));
        if (action.cta) button.setCta();
        if (action.disabled) {
          button.setDisabled(true);
        } else {
          button.onClick(() => {
            void handleSidebarAuthEntry(this.plugin);
          });
        }
        break;
      }
      default: {
        // Exhaustiveness guard: adding a kind to the union without a render
        // branch here is a compile error instead of a silently missing button.
        const neverKind: never = action;
        void neverKind;
        break;
      }
    }
  }

  private recoverPlanReviewDetails(revision: number, force = false): void {
    const state = this.plugin.state;
    if (
      this.closed
      || this.planReviewDetailsRecoveryInFlight
      || (!force && this.autoRebuiltPlanReviewRevision === revision)
      || !state
      || state.planReviewRevision !== revision
      || !shouldAutoRebuildPlanReview(
        state.planReviewCounts ?? null,
        state.planReviewItems ?? [],
      )
    ) return;
    this.autoRebuiltPlanReviewRevision = revision;
    this.planReviewDetailsRecoveryInFlight = true;
    this.render();
    void this.plugin.rebuildPlanReview()
      .catch((error: unknown) => {
        this.plugin.diag.warn("plan", "plan review detail recovery failed", {
          reason: describeError(error),
        });
      })
      .finally(() => {
        this.planReviewDetailsRecoveryInFlight = false;
        if (!this.closed) this.render();
      });
  }

  private updateStatusPanel(state: StatusPanelState): void {
    const now = Date.now();
    const presentation = this.getStatusPresentation(state, now);
    if (presentation.status !== "syncing") this.resetRunningReveal();
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);

    if (this.statusLineEl) {
      this.statusLineEl.removeClass("is-loggedOut", "is-cancelling", "is-syncing", "is-attention", "is-offline", "is-success", "is-ready", "is-pendingChanges");
      this.statusLineEl.addClass(`is-${presentation.status}`);
    }
    if (this.statusIconEl) {
      setIcon(this.statusIconEl, RIBBON_STATUS_ICONS[presentation.status]);
    }
    this.statusTextEl?.setText(presentation.label);

    this.updateProgressCounter({
      isRunning: state.isRunning,
      progress: state.progress,
      mutationRecovery: state.mutationRecovery,
      now,
    });
    this.scheduleStatusReveal(state.progress, now);

    if (!this.statusDetailEl) return;
    const detailMode = resolveSyncViewStatusDetailMode({
      isRunning: state.isRunning,
      activityKind: state.progress.activityKind,
      mutationRecoveryVisible: state.mutationRecovery !== null,
    });
    if (detailMode === "recovery") {
      if (this.statusDetailMode !== "recovery") {
        this.statusDetailEl.empty();
        this.statusDetailEl.removeClass("is-current-file");
        this.statusDetailEl.addClass("is-empty");
        this.currentFileTextEl = null;
        this.currentByteProgressEl = null;
        this.statusDetailMode = "recovery";
      }
      return;
    }
    this.statusDetailEl.removeClass("is-empty");
    if (detailMode === "current-file") {
      this.updateCurrentFileDetail(state.progress);
      return;
    }

    if (this.statusDetailMode !== "timestamp") {
      this.statusDetailEl.empty();
      this.statusDetailEl.removeClass("is-current-file");
      this.currentFileTextEl = null;
      this.currentByteProgressEl = null;
      this.statusDetailMode = "timestamp";
    }
    const timestamp = resolvePausedStatusTimestamp(state);
    const timestampText = timestamp > 0
      ? formatUserDateTime(timestamp, this.plugin.i18n.language)
      : "";
    // 片⑦ E1：常驻标识只属静止的时间戳态（current-file／recovery 两个分支已
    // 提前返回）；纯文本，不新增槽位与控件。
    const detailText = resolveSyncViewStatusDetailText({
      timestampText,
      oneWay: this.plugin.syncDirection === "one-way",
      oneWayIndicator: t("syncView.status.mode.oneway"),
    });
    if (this.statusDetailEl.textContent !== detailText) {
      this.statusDetailEl.setText(detailText);
    }
  }

  private updateByteProgress(progress: Readonly<SyncProgressState>): void {
    if (progress.currentItemTotalBytes > 0) {
      if (!this.currentByteProgressEl && this.statusDetailEl) {
        this.currentByteProgressEl = this.statusDetailEl.createSpan("easy-sync-status-byte-progress");
      }
      this.currentByteProgressEl?.setText(
        formatByteProgress(progress.currentItemBytes, progress.currentItemTotalBytes),
      );
      return;
    }
    if (this.currentByteProgressEl) {
      this.currentByteProgressEl.remove();
      this.currentByteProgressEl = null;
    }
  }

  /**
   * 顶部状态行右侧的数字：运行中＝「已结算/总量」，核对态沿用原有的剩余数。
   * 阶段计数只在阶段名站稳后出现；裸 0 不显示，已用 5 秒后才出现。整屏渲染、
   * 轻量数字补丁与 1 秒 tick 共用这一处规则。
   */
  private updateProgressCounter(input: {
    isRunning: boolean;
    progress: Readonly<SyncProgressState>;
    mutationRecovery: MutationRecoveryDisplayState | null;
    now?: number;
  }): void {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    const now = input.now ?? Date.now();
    const recoveryProgress = input.progress.recoveryVerification;
    // 1. Cloud-scope verification keeps its existing determinate reading.
    if (input.isRunning && recoveryProgress && recoveryProgress.total > 0) {
      this.renderStatusCounter(
        t("syncView.progress.items", {
          current: recoveryProgress.reused + recoveryProgress.verifiedThisRun,
          total: recoveryProgress.total,
        }),
        undefined,
      );
      return;
    }
    // 2. Recovery-only rounds own the slot with their settled/total count.
    if (
      input.progress.activityKind === "mutationRecovery"
      && input.mutationRecovery
      && input.mutationRecovery.remaining > 0
    ) {
      this.renderRecoveryCounter(input.mutationRecovery);
      return;
    }
    // 3. Current phase's own count, or elapsed when it has none. These never
    //    touch the round's current/total or mount the body progress bar.
    const activityMetric = input.isRunning
      ? resolveSyncActivityMetric(input.progress, now)
      : null;
    if (activityMetric) {
      this.renderStatusCounter(
        translateSyncActivityMetric(activityMetric, t, now),
        resolveSyncActivityMetricAria(activityMetric, t, now),
      );
      return;
    }
    // 4. Execution/verification (and the post-transfer commit, which keeps the
    //    settled count) use the existing round counter.
    const progressTotal = this.roundProgressTotal(input.progress);
    if (input.isRunning && progressTotal > 0) {
      // `0/N` is the correct starting reading (2026-11-20 follow-up). The
      // download pipeline's presentation lookahead raises this same number as
      // soon as each file's content is ready, so it no longer waits for a
      // whole checkpoint batch; `current` stays the settled count.
      this.renderStatusCounter(
        t("syncView.progress.items", {
          current: resolveRoundProgressCurrent(input.progress),
          total: progressTotal,
        }),
        undefined,
      );
      return;
    }
    // 5. Fallback while a pending recovery exists outside a recovery-only run.
    if (input.mutationRecovery && input.mutationRecovery.remaining > 0) {
      this.renderRecoveryCounter(input.mutationRecovery);
      return;
    }
    if (this.statusCounterEl) {
      this.statusCounterEl.remove();
      this.statusCounterEl = null;
    }
  }

  private renderRecoveryCounter(state: MutationRecoveryDisplayState): void {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    const total = Math.max(
      state.total,
      state.remaining,
      state.settled,
    );
    const current = Math.max(0, Math.min(state.settled, total));
    this.renderStatusCounter(
      t("syncView.progress.items", { current, total }),
      t("syncView.recovery.progressAria", { current, total }),
    );
  }

  private renderStatusCounter(
    text: string,
    ariaLabel: string | undefined,
  ): void {
    this.ensureStatusCounter();
    const counter = this.statusCounterEl;
    if (!counter) return;
    if (counter.textContent !== text) counter.setText(text);
    if (ariaLabel) counter.setAttribute("aria-label", ariaLabel);
    else counter.removeAttribute?.("aria-label");
  }

  private ensureStatusCounter(): void {
    if (this.statusCounterEl) return;
    const statusLine = this.statusLineEl
      ?? this.contentEl.querySelector<HTMLElement>(".easy-sync-status-line");
    if (!statusLine) return;
    this.statusCounterEl = statusLine.createSpan("easy-sync-status-counter");
  }

  /** Detail 槽的运行中形态：当前文件名 + 字节进度。 */
  private updateCurrentFileDetail(progress: Readonly<SyncProgressState>): void {
    if (!this.statusDetailEl) return;
    this.statusDetailEl.removeClass("is-empty");
    if (this.statusDetailMode !== "current-file" || !this.currentFileTextEl) {
      this.statusDetailEl.empty();
      this.statusDetailEl.addClass("is-current-file");
      this.currentFileTextEl = this.statusDetailEl.createSpan("easy-sync-status-current-file");
      this.currentByteProgressEl = null;
      this.statusDetailMode = "current-file";
    }
    this.currentFileTextEl.setText(progress.currentFile);
    this.updateByteProgress(progress);
  }

  /**
   * A confirmed-delete batch queued behind a running round belongs to the same
   * visible activity: fold its queued size into the round's own total so the
   * XX/XX counter grows at enqueue time instead of needing a second surface.
   */
  private roundProgressTotal(progress: Readonly<SyncProgressState>): number {
    if (progress.activityKind !== "fullSync") return progress.total;
    return progress.total
      + (this.plugin.syncExecutor?.queuedSideActionCount ?? 0);
  }

  /**
   * 进度条宽度：本轮数字（已结算）或云端核验读数，二者同一判据。
   *
   * 三个写入点（进度体挂载、借体裸条挂载、轻量 tick）都走这里：百分比公式
   * 只写一份，避免三处各自算一遍再各自长大。
   */
  private updateProgressBarWidth(progress: Readonly<SyncProgressState>): void {
    if (!this.progressFillEl) return;
    const total = this.roundProgressTotal(progress);
    const percent = remoteScopeRecoveryPercent(progress)
      ?? (total > 0
        ? Math.min(
          100,
          Math.round((resolveRoundProgressCurrent(progress) / total) * 100),
        )
        : 0);
    this.progressFillEl.style.width = `${percent}%`;
  }

  /** Test views bypass the field initializer; create on first use. */
  private getStatusRevealer(): SyncActivityRevealer {
    return this.statusRevealer
      ?? (this.statusRevealer = new SyncActivityRevealer());
  }

  private resetRunningReveal(): void {
    this.getStatusRevealer().reset();
    this.lastStableRunningLabel = null;
    this.lastStableRunningStartedAt = null;
  }

  /**
   * Fixed-top running label (S4 boundary): stage-level short status
   * (scanning / preparing / baseline / checking / planning / verifying) while
   * the round has not started settling items, the generic running phrase once
   * it has. Exact per-action labels stay out of the fixed top. A young next
   * stage keeps the last stable stage; cancellation is immediate.
   */
  private runningStatusLabel(
    progress: Readonly<SyncProgressState>,
    now = Date.now(),
  ): string {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    // Cancellation is a direct user command: the light patch must keep it, not
    // only the full status-panel render.
    if (progress.cancelRequested) return t("syncView.cancelling");
    // The executor has finished but the operation lock still holds the result
    // render: keep the last stable stage for that short window instead of
    // flashing the generic phrase before the success/attention state.
    if (progress.phase === "done" && this.lastStableRunningLabel) {
      return this.lastStableRunningLabel;
    }
    const emptyExecuting = progress.phase === "executing"
      && progress.total <= 0
      && progress.currentActionType === undefined;
    if (progress.phase === "executing" && !emptyExecuting) {
      this.resetRunningReveal();
      return t("syncView.progress");
    }
    if (
      this.lastStableRunningStartedAt
      && this.lastStableRunningStartedAt !== progress.startedAt
    ) {
      this.resetRunningReveal();
    }
    const reveal = this.getStatusRevealer().resolve(progress, now);
    if (!reveal.current) {
      return this.lastStableRunningLabel ?? t("syncView.progress");
    }
    const label = translateSyncActivity(reveal.presentation, t);
    // The counter already carries the stage number; drop the phrase's trailing
    // ellipsis so the line reads "整理同步记录 3/10批" instead of "… 3/10批".
    const displayed = resolveSyncActivityMetric(progress, now)
      ? trimSyncActivityLabel(label)
      : label;
    if (
      reveal.presentation.kind !== "syncing"
      && reveal.presentation.kind !== "starting"
    ) {
      this.lastStableRunningLabel = displayed;
      this.lastStableRunningStartedAt = progress.startedAt;
    }
    return displayed;
  }

  private getStatusPresentation(state: {
    isLoggedIn: boolean;
    isInitializing: boolean;
    isPending: boolean;
    sessionPending: boolean;
    isRunning: boolean;
    syncEntryInProgress: boolean;
    lastSyncTime: number;
    pendingCount: number;
    remoteScopeMissing: boolean;
    planReviewActive: boolean;
    planReviewRefreshed: boolean;
    autoSyncPaused: boolean;
    localChangesPending: boolean;
    mutationRecovery: MutationRecoveryDisplayState | null;
    latestHistory?: SyncHistoryEntry;
    history?: readonly SyncHistoryEntry[];
    progress: Readonly<SyncProgressState>;
  }, now = Date.now()): { status: RibbonStatus; label: string } {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    // `syncHistory[0]` may be a recovery-only ledger row, which is not a
    // user-visible sync. Resolve the latest ordinary round for status truth;
    // callers that only pass `latestHistory` (tests/older call sites) keep the
    // same behavior.
    const latestVisibleHistory = state.history
      ? latestVisibleSyncHistoryEntry(state.history) ?? state.latestHistory
      : state.latestHistory;
    // Cold start, and a restored session whose account is not verified yet,
    // share the same "connecting" presentation — never a ready/synced claim.
    if (state.isInitializing || state.sessionPending) {
      return { status: "ready", label: t("settings.account.desc.connecting") };
    }
    if (!state.isLoggedIn && state.isPending) {
      return { status: "loggedOut", label: t("syncView.status.awaitingLogin") };
    }

    const status = resolveRibbonStatus({
      loggedIn: state.isLoggedIn,
      cancelling: state.progress.cancelRequested,
      syncing: state.isRunning || state.syncEntryInProgress,
      needsAttention: state.pendingCount > 0
        || state.remoteScopeMissing
        || state.planReviewActive
        || state.autoSyncPaused
        || state.mutationRecovery !== null
        || hasUnresolvedVisibleDeferrals(latestVisibleHistory),
      recentSuccess: state.lastSyncTime > 0,
    });
    // The latest round may be a retry-pending observation (a remote read
    // failed before ordinary planning). That overrides the stale "synced"
    // green from the last healthy round: never imply the vault is currently
    // in sync. While the system reports the device has a network, the only
    // known fact is "the cloud was not readable" — share the neutral
    // connecting form with cold start / session-pending; keep the offline
    // presentation only for a system-reported device-level offline. The next
    // healthy round returns to success.
    if (
      status === "success"
      && latestVisibleHistory?.status === "retry-pending"
    ) {
      if (navigator.onLine === false) {
        return { status: "offline", label: t("syncView.status.offline") };
      }
      return { status: "ready", label: t("status.connecting") };
    }
    // 「待同步」(2026-11-29)：只在空闲尾部替换「已同步 / 尚未同步」。注意、
    // 运行、恢复、暂停和取消都保持原档——它们本身已经说明同步没有完成，再叠
    // 一层「待同步」会让顶部同时说两件事。与状态栏同一判据（plugin.
    // shouldShowPendingLocalChanges），三载体的状态词因此不会打架。
    if (
      (status === "success" || status === "ready")
      && state.localChangesPending
    ) {
      return {
        status: "pendingChanges",
        label: t("syncView.status.pendingChanges"),
      };
    }
    switch (status) {
      case "cancelling":
        return { status, label: t("syncView.cancelling") };
      case "syncing":
        return { status, label: this.runningStatusLabel(state.progress, now) };
      case "attention":
        if (state.remoteScopeMissing) {
          return {
            status,
            label: t("syncView.issues.title", { count: 1 }),
          };
        }
        if (state.pendingCount > 0) {
          return { status, label: t("syncView.issues.title", { count: state.pendingCount }) };
        }
        if (state.planReviewActive) {
          // 计划在展示期间被重新生成过：同一槽位改说既有的「已更新」句
          // （弹框标题逐字复用，不新增文案）。
          return {
            status,
            label: t(state.planReviewRefreshed
              ? "syncPlan.reviewUpdatedTitle"
              : "syncPlan.sectionTitle"),
          };
        }
        if (state.mutationRecovery) {
          return {
            status,
            label: mutationRecoveryTopStatusLabel(state.mutationRecovery, t),
          };
        }
        if (latestVisibleHistory && latestVisibleHistory.status !== "success") {
          return {
            status,
            label: t(`syncView.history.status.${latestVisibleHistory.status}`),
          };
        }
        return { status, label: t("syncView.history.status.partial") };
      case "success":
        return { status, label: t("syncView.status.synced") };
      case "loggedOut":
        return { status, label: t("settings.account.desc.notLoggedIn") };
      default:
        return { status, label: t("syncView.never") };
    }
  }

  private renderProgressPanel(
    container: HTMLElement,
    state: Readonly<SyncProgressState>,
  ): void {    // The recovery-failure section is mounted by render() directly under the
    // view content. Keeping it inside this panel stacked two `border-top`
    // rules with only the panel padding between them (visible as a double
    // divider above the section), so this panel now owns progress content
    // only and is skipped entirely when there is none.
    if (state.total <= 0 && state.completedFiles.length === 0) return;
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    const panel = container.createDiv("easy-sync-progress-panel");
    this.progressPanelEl = panel;
    const recoveryPercent = remoteScopeRecoveryPercent(state);
    if (state.total > 0 || recoveryPercent !== null) {
      const bar = panel.createDiv("easy-sync-progress-bar");
      this.progressFillEl = bar.createDiv("easy-sync-progress-fill");
      this.updateProgressBarWidth(state);
    }
    if (state.completedFiles.length > 0) {
      const rows = partitionCompletedProgressRows(state.completedFiles);
      // 「已完成」只算真实动作。按设置跳过是零动作，单独进下方折叠组，
      // 否则标题数会远大于列表里可见的行（2026-10-25 拍板）。
      if (rows.action.length > 0) {
        this.progressSubtitleEl = panel.createDiv("easy-sync-progress-subtitle");
        this.progressSubtitleEl.setText(
          t("syncView.progress.completed", {
            count: resolveCompletedActionCount(state),
          }),
        );
        this.renderFileResults(panel, rows.action, true);
      }
      if (rows.skipped.length > 0) {
        const fold = this.createSkipFold(panel, rows.skipped);
        this.progressSkipGroupEl = fold.group;
        this.progressSkipListEl = fold.list;
        this.progressSkipTitleEl = fold.title;
        this.progressSkipRowsLedger = fold.ledger;
      }
    }
  }

  private renderRemoteScopeRecoveryFailure(
    container: HTMLElement,
    recovery: Readonly<RemoteScopeRecoveryVerificationProgress> | undefined,
  ): void {
    if (!recovery) return;
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    const presentation = resolveRemoteScopeRecoveryFailurePresentation(recovery, t);
    if (!presentation) return;
    const section = this.createSection(container, presentation.title);
    section.createDiv("easy-sync-recovery-summary").setText(presentation.summary);
    if (presentation.path) {
      const facts = section.createEl("dl", "easy-sync-recovery-facts");
      facts.createEl("dt").setText(t("syncView.recovery.field.path"));
      const path = facts.createEl("dd", "easy-sync-recovery-path");
      configureFilePath(facts, path, presentation.path, false);
    }
  }

  private renderMutationRecoverySection(
    container: HTMLElement,
    state: Readonly<MutationRecoveryDisplayState>,
  ): void {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    const presentation = mutationRecoveryBodyPresentation(
      state,
      t,
      (timestamp) => formatUserClockTime(timestamp, this.plugin.i18n.language),
    );
    // The visible heading is intentionally gone: the summary is the first
    // readable line, while the section keeps a programmatic group name so
    // screen readers do not lose the only heading.
    const section = container.createDiv("easy-sync-section");
    section.setAttribute("role", "group");
    section.setAttribute("aria-label", t("syncView.recovery.sectionTitle"));
    const body = section.createDiv("easy-sync-section-body easy-sync-section-content");
    body.createDiv("easy-sync-recovery-summary").setText(presentation.summary);

    const displayedPaths = presentation.paths.slice(0, 200);
    const omittedPaths = presentation.paths.length - displayedPaths.length;
    if (presentation.showFileList && displayedPaths.length > 0) {
      if (displayedPaths.length === 1) {
        const list = body.createDiv("easy-sync-file-list easy-sync-path-layout");
        this.appendRecoveryFileRow(list, displayedPaths[0], t);
        this.applyAdaptivePathLayoutScope(list);
      } else {
        const details = body.createEl("details", {
          cls: "easy-sync-tree-item easy-sync-recovery-details",
        });
        details.dataset.easySyncRecoveryDetails = "1";
        const summary = details.createEl("summary", "easy-sync-tree-row");
        this.addCollapseIcon(summary);
        summary.createSpan("easy-sync-tree-label").setText(
          t("syncView.recovery.details"),
        );
        const list = details.createDiv("easy-sync-file-list easy-sync-path-layout");
        for (const path of displayedPaths) {
          this.appendRecoveryFileRow(list, path, t);
        }
        const detailsKey = [
          state.kind,
          state.blockedOperationId ?? "",
          state.blockReason ?? "",
        ].join("|");
        if (this.recoveryDetailsKey !== detailsKey) {
          this.recoveryDetailsKey = detailsKey;
          this.recoveryDetailsOpen = false;
          this.recoveryDetailsUserSet = false;
        }
        // Same precedence as decision rows: a gesture the user made on this
        // recovery item wins over a non-default session override; before any
        // gesture the override (or the closing default) decides.
        details.open = this.recoveryDetailsUserSet
          ? this.recoveryDetailsOpen
          : this.sessionOverride === "expanded";
        if (details.open) this.applyAdaptivePathLayoutScope(list);
        // `toggle` also fires for our programmatic write above, so record the
        // memory from the summary click only (same contract as decision rows
        // and history rounds); keep the lazy layout on the toggle itself.
        summary.addEventListener("click", () => {
          this.recoveryDetailsOpen = !details.open;
          this.recoveryDetailsUserSet = true;
        });
        details.addEventListener("toggle", () => {
          if (details.open) this.applyAdaptivePathLayoutWithin(details);
        });
      }
    }
    if (omittedPaths > 0) {
      body.createDiv("easy-sync-recovery-next-step").setText(
        t("syncView.recovery.detailsOmitted", { count: omittedPaths }),
      );
    }

    if (presentation.secondaryAction === "open-settings") {
      const link = body.createEl("button", {
        cls: "easy-sync-recovery-inline-action",
        attr: { type: "button" },
        text: t("syncView.recovery.openAccountSettings"),
      });
      link.addEventListener("click", () => this.plugin.openPluginSettings());
    }

    if (presentation.nextStep) {
      body.createDiv("easy-sync-recovery-next-step").setText(
        presentation.nextStep,
      );
    }
  }

  private appendRecoveryFileRow(
    list: HTMLElement,
    path: string,
    t: (key: string) => string,
  ): void {
    const row = list.createDiv("easy-sync-file-row");
    const icon = row.createSpan("easy-sync-file-icon");
    setIcon(icon, "file-question");
    const pathEl = row.createSpan("easy-sync-file-path");
    configureFilePath(row, pathEl, path, true);
    row.createSpan("easy-sync-tree-chip").setText(
      t("syncView.fileStatus.notSynced"),
    );
  }

  /**
   * S4: keys of the items whose terminal outcome is an explicit non-retryable
   * diagnosis (the executor's per-item fact ledger), sampled once per render
   * tick. Presentation-only read: it decides which single terminal line a row
   * or the recovery section shows, and never a sync decision.
   */
  private nonRetryableItemKeys(): ReadonlySet<string> {
    if (this.nonRetryableTerminationKeys === null) {
      this.nonRetryableTerminationKeys = new Set(
        (this.plugin.syncExecutor?.getSyncItemTerminationSnapshot() ?? [])
          .filter((verdict) => verdict.outcome === "non-retryable")
          .map((verdict) => verdict.key),
      );
    }
    return this.nonRetryableTerminationKeys;
  }

  /** 流内窗口壳：转给 `sync-plan-virtual-window` 主题模块挂载保序、不相交的
   *  ranges（可见窗口＋被钉住的行），远距离固定行只多挂它自己那一行。 */
  private mountPlanFlowWindow(
    virtualList: HTMLElement,
    ranges: readonly SyncPlanVirtualRange[],
    offsets: readonly number[],
  ): Array<{ range: SyncPlanVirtualRange; container: HTMLElement }> {
    return mountSyncPlanFlowWindow(virtualList, ranges, offsets);
  }

  private renderPendingSection(
    container: HTMLElement,
    issueGroups: readonly PendingIssueReviewGroup[],
    conflicts: SyncPlanItem[],
    pendingDeletes: SyncPlanItem[],
    adoptionRows: readonly CommunityPluginAdoptionRow[],
    updatePrompt: { latest: string; current: string } | null,
  ): void {
    const section = container
      .createDiv("easy-sync-section")
      .createDiv("easy-sync-section-body");
    section.addClass("easy-sync-path-layout");
    const retainedFolders = issueGroups.filter(({ issue }) =>
      issue.issueCode === "one-way-folder-retained");
    const skipped = issueGroups.filter(({ issue }) =>
      issue.issueCode !== "one-way-folder-retained"
      && (
        issue.actionType === SyncActionType.SkipLargeFile
        || issue.actionType === SyncActionType.SkipIgnoredPath
        || issue.actionType === SyncActionType.SkipOneDriveInvalidName
      ));
    const failures = issueGroups.filter(({ issue }) =>
      issue.issueCode !== "one-way-folder-retained"
      && issue.actionType !== SyncActionType.SkipLargeFile
      && issue.actionType !== SyncActionType.SkipIgnoredPath
      && issue.actionType !== SyncActionType.SkipOneDriveInvalidName);
    const configDir = getConfigDir(this.plugin.app.vault);
    const rows = buildSyncPendingDisplayRows({
      adoptionRows,
      failures,
      conflictEntries: groupBundleConflictReviews(conflicts, configDir),
      pendingDeletes,
      skipped,
      localOnlyRows: this.plugin.getLocalOnlyRows().filter((entry) =>
        !this.plugin.syncExecutor?.isSideActionQueued(entry.targetPath)),
      retainedFolders,
      configDir,
    });
    // 两行灰字目录的计划只依赖全量 rows（不依赖挂载窗口）：换窗不会改变
    // 哪一行拥有目录行，也不会改变行高。目录文本在挂载时才做尾部截断。
    const pathPlan = buildWindowedPathPlan(rows.map(pendingDisplayRowPath));
    // 窗口化挂载（2026-09-16，与计划审阅决策行同一机制）：待处理行数大时
    // 只挂载视口附近的行，滚动按窗口替换。行 key（data-easy-sync-plan-row）
    // 与计划决策行同族——展开记忆、在飞 pin、换窗回填顺序全部沿用；计数
    // 与顶部合计仍来自全量事实，窗口化只改变挂载范围。
    const virtualList = section.createDiv("easy-sync-plan-virtual-list");
    let virtualOffsets: number[] | null = null;
    let offsetsRevision = -1;
    let renderedKey = "";
    let renderDepth = 0;
    // 成批的待确认删除与成批的本机独有条目（各≥2 条，与各自的批量入口同一
    // 条件）逐条默认收起：批量入口就是这一屏的出口。
    const deleteRowsBatched = isBatchedDeleteSet(rows.map((row) => row.key));
    const localOnlyRowsBatched = isBatchedLocalOnlySet(
      rows.map((row) => row.key),
    );
    this.renderedBatchedRows = { deleteRowsBatched, localOnlyRowsBatched };

    const resolveOffsets = (): number[] => {
      if (virtualOffsets && offsetsRevision === this.planRowLayoutRevision) {
        return virtualOffsets;
      }
      const probe = this.measurePlanDecisionRowHeights(section);
      virtualOffsets = buildSyncPlanMeasuredVirtualOffsets(
        rows.map((row, index) => {
          const measured = this.planRowHeights.get(row.key);
          if (measured !== undefined) return measured;
          const base = this.resolvePlanRowOpen(row.key, this.renderedBatchedRows)
            ? probe.expandedRowHeight
            : probe.collapsedRowHeight;
          return base + (pathPlan[index]?.directoryOwner
            ? probe.directoryHeight
            : 0);
        }),
      );
      offsetsRevision = this.planRowLayoutRevision;
      return virtualOffsets;
    };

    // 行 key 在本轮渲染内稳定；窗口挂载用它们把「正在结算的行」钉进窗口
    // （见 expandSyncPlanVirtualWindow）。整屏重建时旧行已随 container.empty()
    // 消失，冻结窗口只会把空列表冻住，所以钉住行而不是冻结整窗。
    const rowKeys = rows.map((row) => row.key);
    const renderPendingWindow = (): void => {
      const offsets = resolveOffsets();
      const listRect = virtualList.getBoundingClientRect();
      const viewportRect = this.resolvePlanViewportRect();
      const windowState = expandSyncPlanVirtualWindow({
        window: buildSyncPlanVirtualWindow({
          offsets,
          listTop: listRect.top,
          viewportTop: viewportRect.top,
          viewportBottom: viewportRect.bottom,
        }),
        rowKeys,
        pinnedKeys: this.planDecisionRowsInFlight,
        offsets,
      });
      const nextKey = `r:${windowState.ranges
        .map((range) => `${range.start}:${range.end}`)
        .join("|")}`;
      // 行高缓存被清空后，占位与槽位会退回探针估算；窗口键未变时早退会
      // 把这套估算冻结住（流内窗口下表现为滚动长度与行位不准）。键未变
      // 也要重挂量一次实高——本窗口每行都有实测高度后才允许提前返回。
      const mountedMeasured = windowState.ranges
        .flatMap((range) => rows.slice(range.start, range.end))
        .every((row) => this.planRowHeights.has(row.key));
      if (nextKey === renderedKey && mountedMeasured) return;
      renderedKey = nextKey;
      virtualList.empty();
      const mounted = this.mountPlanFlowWindow(
        virtualList,
        windowState.ranges,
        offsets,
      );
      if (mounted.length === 0) return;
      const slots: HTMLElement[] = [];
      const entries: WindowedPathPlanEntry[] = [];
      for (const { range, container } of mounted) {
        for (let index = range.start; index < range.end; index++) {
          const slot = this.createWindowRowSlot(container, rows[index].key);
          this.renderPendingRow(slot, rows[index]);
          slots.push(slot);
          entries.push(pathPlan[index]);
        }
      }
      this.applyWindowedPathPlan(slots, entries);
      // Restore the per-row open state before measuring: a row remounted by a
      // window shift has to answer to the same rule as its first mount.
      this.applyPlanRowExpansionIn(virtualList, this.renderedBatchedRows);
      if (this.rememberPlanRowHeights(virtualList) && renderDepth === 0) {
        renderDepth += 1;
        virtualOffsets = null;
        renderPendingWindow();
        renderDepth -= 1;
        return;
      }
    };
    this.planVirtualRenderers.add(renderPendingWindow);
    renderPendingWindow();
    // Update reminder row sits at the very tail of the decision area: sync
    // decisions keep their positions, the row only exists while a newer
    // version is running late (方案单 20260915-0025 §四 提示层).
    if (updatePrompt) this.renderUpdateAvailableItem(section, updatePrompt);
  }

  /** One windowed pending row, dispatched by its display kind. */
  private renderPendingRow(
    container: HTMLElement,
    row: SyncPendingDisplayRow,
  ): void {
    switch (row.kind) {
      case "adoption":
        if (row.adoption) this.renderAdoptionItem(container, row.adoption, row.key);
        return;
      case "issue":
        if (row.issue) {
          this.renderPendingIssue(
            container,
            row.issue,
            row.retryable === true,
            row.nestedIssues ?? [],
            row.key,
          );
        }
        return;
      case "batchConflict":
        if (row.conflicts) {
          this.renderBatchConflictRow(
            container,
            row.conflicts,
            row.conflictBatchExcluded ?? 0,
          );
        }
        return;
      case "conflict":
        if (row.item) this.renderConflictItem(container, row.item, row.key);
        return;
      case "pluginConflict":
        if (row.pluginConflict) {
          this.renderBundleConflictItem(
            container,
            row.pluginConflict,
            row.key,
          );
        }
        return;
      case "batchDelete":
        this.renderBatchDeleteRow(container, row.deletes ?? []);
        return;
      case "delete":
        if (row.item) this.renderDeleteItem(container, row.item, row.key);
        return;
      case "batchLocalOnly":
        if (row.localOnlyBatch) {
          this.renderBatchLocalOnlyRow(container, row.localOnlyBatch);
        }
        return;
      case "localOnly":
        if (row.localOnly) {
          this.renderLocalOnlyItem(container, row.localOnly, row.key);
        }
        return;
      case "retainedFolder":
        if (row.issue) {
          this.renderRetainedFolderRow(container, row.issue, row.key);
        }
        return;
    }
  }

  /**
   * One-way retained folder note: a cloud-deleted folder stays because local
   * content still occupies it. Read-only by design — no button, no decision,
   * no hover/click affordance; the actionable exits stay on the local-only
   * file rows below it.
   */
  private renderRetainedFolderRow(
    container: HTMLElement,
    issue: PendingIssue,
    rowKey?: string,
  ): void {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    const rowEl = container.createDiv("easy-sync-retained-folder-row");
    if (rowKey) rowEl.dataset.easySyncPlanRow = rowKey;
    const header = rowEl.createDiv("easy-sync-retained-folder-header");
    const icon = header.createSpan("easy-sync-tree-status-icon");
    // Same icon and chip as every other FolderDeferred row: retained is a
    // not-synced state, not a new decision category.
    setIcon(icon, "folder-clock");
    // The windowed path plan needs the same full-path contract as every other
    // window row (tooltip, aria-label, data-easy-sync-full-path) before the
    // visible text is shortened to the folder leaf.
    configureFilePath(header, header.createSpan("easy-sync-tree-path"), issue.path, true);
    const chipLabel = formatPendingIssueChipLabel(issue, t);
    if (chipLabel) {
      header.createSpan("easy-sync-tree-chip").setText(chipLabel);
    }
    rowEl.createDiv("easy-sync-item-reason").setText(
      issue.reason ?? t("reason.oneWay.folderRetained"),
    );
  }

  /**
   * 片④ 单向模式的本机独有条目：行主体只承担识别与展开（不是按钮），来源
   * chip 只做识别，唯一出口「上传到云端」在展开区。上传成功由执行器退场条目，
   * 侧栏随之少一行。
   */
  private renderLocalOnlyItem(
    container: HTMLElement,
    entry: LocalOnlyEntryRowV1,
    rowKey?: string,
  ): void {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    const details = container.createEl("details", "easy-sync-tree-item");
    if (rowKey) details.dataset.easySyncPlanRow = rowKey;
    const summary = details.createEl("summary", "easy-sync-tree-row");
    this.addCollapseIcon(summary);
    const icon = summary.createSpan("easy-sync-tree-status-icon");
    setIcon(icon, "arrow-up");
    const pathEl = summary.createSpan("easy-sync-tree-path");
    // 行主体显示要操作的那份文件：改动类＝副本路径（上传目标同一路径），
    // 新建类＝文件自身。chip／两个动作／行 key／忽略键一律不变。
    configureFilePath(details, pathEl, entry.targetPath, true);
    summary.createSpan("easy-sync-tree-chip").setText(
      entry.kind === "edited"
        ? t("syncView.localOnly.chip.edited")
        : t("syncView.localOnly.chip.created"),
    );

    const body = details.createDiv("easy-sync-tree-item-body");
    // 说明句只有改动类有（2026-10-12 文案定稿）：新建类的身份由 chip 承担，
    // 处境由列表级（批量行／审阅句）说一次，行内不重复。
    if (entry.kind === "edited") {
      body.createDiv("easy-sync-item-reason").setText(
        t("syncView.localOnly.reason.edited"),
      );
    }
    const actions = body.createDiv("easy-sync-item-actions");
    // 主次判据（同族先例：采纳行「下载并同步」＝accent／「跳过」＝""，删除行
    // 「确认删除」＝warning／「拒绝」＝""）：上传是这一行的主动作，上强调色；
    // 「留在本机」与「打开文件」是次动作，保持中性。顺序＝上传／留在本机／
    // 打开文件（2026-10-29 用户目审定序）。
    this.createActionChip(
      actions,
      t("syncView.localOnly.upload"),
      "accent",
      () => {
        void this.runItemAction(
          actions,
          () => this.plugin.uploadLocalOnlyEntry(entry.targetPath),
        );
      },
    );
    // 片⑤：留在本机、不再提醒。点击即写入忽略记忆并刷新（行消失即反馈，
    // 成功不加 Notice；写入失败则提示并保留行）。逐条反悔入口未建：设置页
    // 整体清空是现役唯一出口（`tests/sync-view.test.ts` 钉住侧栏不得引用移除 API）。
    this.createActionChip(
      actions,
      t("syncView.localOnly.keep"),
      "",
      () => {
        void this.runItemAction(
          actions,
          () => this.plugin.ignoreLocalOnlyEntry(entry.targetPath),
          () => new Notice(t("notice.localOnly.keepFailed")),
        );
      },
    );
    this.renderOpenFileChip(actions, entry.targetPath);

  }

  /**
   * 批量处置行（三件优化·件②）：≥2 条本机独有条目时出现在这一族的顶部，两个
   * 动作＝逐条行两个动作的并集（两类可用动作完全相同）：上传全部走现役上行链
   * （确认后逐条成功不弹提示，照批量删除先例），全部留在本机＝一次写忽略记忆
   * （零云端写入、零文件改动、不加确认，行消失即反馈）。逐条行的 chip／原因句／
   * 动作／忽略键都不变——这一行只是同一屏多出来的出口。
   */
  private renderBatchLocalOnlyRow(
    container: HTMLElement,
    entries: readonly LocalOnlyEntryRowV1[],
  ): void {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    const rowEl = container.createDiv();
    rowEl.dataset.easySyncPlanRow = "batch-localOnly";
    rowEl.createDiv("easy-sync-item-reason").setText(
      t("syncView.localOnly.batchNote", { count: entries.length }),
    );
    const actions = rowEl.createDiv(
      "easy-sync-plan-execute easy-sync-local-only-batch-actions",
    );
    // 忽略键＝行代表的上传目标路径（与逐条行、side action 同一把键）。
    const targetPaths = entries.map((entry) => entry.targetPath);
    // 主次照逐条行：上传＝强调色，留在本机＝中性。
    const uploadAllButton = new ButtonComponent(actions);
    uploadAllButton
      .setButtonText(t("syncView.localOnly.batchUploadAll"))
      .setCta()
      .onClick(() => {
        void this.runItemAction(actions, async () => {
          const confirmed = await new ConfirmModal(
            this.plugin.app,
            t("syncView.localOnly.batchConfirmTitle", {
              count: targetPaths.length,
            }),
            t("syncView.localOnly.batchConfirmUpload"),
            t("confirm.cancel"),
            {
              steps: [
                t("syncView.localOnly.batchConfirmStep.authoritative"),
                t("syncView.localOnly.batchConfirmStep.sameName"),
              ],
            },
          ).awaitConfirm();
          if (!confirmed) return;
          // 照批量删除：确认后立刻进官方加载态，整批执行期间保持旋转与禁用。
          uploadAllButton.buttonEl.addClass("mod-loading");
          uploadAllButton.setDisabled(true);
          await this.plugin.uploadLocalOnlyEntries(targetPaths);
        });
      });
    new ButtonComponent(actions)
      .setButtonText(t("syncView.localOnly.batchKeepAll"))
      .onClick(() => {
        void this.runItemAction(
          actions,
          () => this.plugin.ignoreLocalOnlyEntries(targetPaths),
          () => new Notice(t("notice.localOnly.keepFailed")),
        );
      });
  }

  /** The batch delete entry: one destructive button for the whole set. */
  private renderBatchDeleteRow(
    container: HTMLElement,
    pendingDeletes: SyncPlanItem[],
  ): void {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    const localDestination = localDeleteDestinationLine(
      this.plugin.app.vault,
      "localFiles",
      t,
    );
    const actions = container.createDiv("easy-sync-plan-execute");
    actions.addClass("easy-sync-primary-actions");
    actions.dataset.easySyncPlanRow = "batch-delete";
    const paths = pendingDeletes.map((item) => item.path);
    // Entry button: it only opens the confirmation gate. The destroy tier
    // belongs to the confirm key inside that modal (2026-11-27), matching the
    // batch-conflict row where both entries stay neutral.
    const confirmAllButton = applyDestructiveButton(
      new ButtonComponent(actions),
    );
    confirmAllButton
      .setButtonText(t("syncView.delete.confirmAll", { count: paths.length }))
      .onClick(() => {
        void this.runItemAction(actions, async () => {
          const confirmed = await new ConfirmModal(
            this.plugin.app,
            t("syncView.delete.confirmAllTitle", { count: paths.length }),
            t("syncView.delete.confirmAction"),
            t("confirm.cancel"),
            {
              message: t("syncView.delete.confirmAllMessage"),
              lines: [localDestination],
              // Deleting the whole pending-delete batch removes user files.
              danger: "destroy",
            },
          ).awaitConfirm();
          if (!confirmed) return;
          // 批量删除确认后立即进入官方 mod-loading 加载态：按钮文字被官方
          // CSS 隐藏并显示旋转圆圈，用户能看出插件正在处理而不是卡死。
          // 窗口重挂后的按钮由下方的在飞行动作类型分支重新挂类，
          // 加载态可持续到整批结束。
          confirmAllButton.buttonEl.addClass("mod-loading");
          confirmAllButton.setDisabled(true);
          await this.plugin.confirmRemoteDeletes(paths);
        });
      });
    // 重挂后恢复加载态：批量删除仍在队列/执行中时，按钮保持官方旋转
    // 加载态与禁用，直到整批结束（hasSideActionsInFlight 归 false）。
    // 批量删除的文件波以 DeleteRemote 上报、文件夹壳以 DeleteLocalFolder
    // 上报；ConfirmLocalDelete 是逐条入口的类型，不会出现在批量里。
    if (
      this.plugin.syncExecutor?.hasSideActionsInFlight
      && this.plugin.progressStore.state.activityKind === "sideAction"
      && (this.plugin.progressStore.state.currentActionType
          === SyncActionType.DeleteRemote
        || this.plugin.progressStore.state.currentActionType
          === SyncActionType.DeleteLocalFolder)
    ) {
      confirmAllButton.buttonEl.addClass("mod-loading");
      confirmAllButton.setDisabled(true);
    }
  }

  /** One update-reminder row, same collapsible tree-item shape as the other
   *  decision rows. 「去更新」 is a stateless handoff to the host's own plugin
   *  detail page (the row must NOT disappear on click — 行不清规则);
   *  「跳过」 opens the snooze modal and the row leaves only after a
   *  confirmed choice. */
  private renderUpdateAvailableItem(
    container: HTMLElement,
    prompt: { latest: string; current: string },
  ): void {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    const details = container.createEl("details", "easy-sync-tree-item");
    // 出口（去更新／暂不）都藏在折叠里：按决策行族收编，默认展开
    // （2026-10-28 用户拍板「避免看不到按钮」）；手动收起由行级记忆保住，
    // 全部展开／折叠沿用会话级覆盖。
    const rowKey = "update:available";
    details.dataset.easySyncPlanRow = rowKey;
    details.open = this.resolvePlanRowOpen(rowKey, {
      deleteRowsBatched: false,
      localOnlyRowsBatched: false,
    });
    const summary = details.createEl("summary", "easy-sync-tree-row");
    this.addCollapseIcon(summary);
    const icon = summary.createSpan("easy-sync-tree-status-icon");
    setIcon(icon, "square-arrow-up");
    // Row title is the plugin's own display name (manifest is the single
    // source of truth for the product proper noun).
    summary.createSpan("easy-sync-tree-path").setText(this.plugin.manifest.name);
    summary.createSpan("easy-sync-tree-chip").setText(t("updateCheck.chip"));
    const body = details.createDiv("easy-sync-tree-item-body");
    body.createDiv("easy-sync-item-reason").setText(
      t("updateCheck.rowBody", {
        latest: prompt.latest,
        current: prompt.current,
      }),
    );
    const actions = body.createDiv("easy-sync-item-actions");
    this.createActionChip(actions, t("updateCheck.goUpdate"), "accent", () => {
      this.plugin.openUpdatePage();
    });
    this.createActionChip(actions, t("updateCheck.skip"), "", () => {
      void (async () => {
        const choice = await new UpdateReminderModal(
          this.plugin.app,
          t("updateCheck.modalTitle"),
          t("updateCheck.modalBody"),
          t("updateCheck.optionSnooze"),
          t("updateCheck.optionSkipVersion"),
          t("updateCheck.confirm"),
          t("updateCheck.cancel"),
        ).awaitSelection();
        if (choice) this.plugin.snoozeUpdateReminder(choice);
      })();
    });
    // 更新内容：完整文稿直接挂在动作行下方（2026-11-27 用户拍板：不做弹窗、
    // 不做预览折叠；整行折叠是唯一隐藏方式）。请求只在行实际渲染时发起，
    // 加载完成由 main 调 refreshUpdateNotes 局部重绘本块。
    const notes = body.createDiv("easy-sync-update-notes");
    notes.dataset.easySyncUpdateNotes = prompt.latest;
    this.renderUpdateNotesBlock(notes, prompt.latest);
  }

  /** One inline release-notes block for the update row. */
  private renderUpdateNotesBlock(container: HTMLElement, latest: string): void {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    container.empty();
    this.clearUpdateNotesRenderChildren();
    container.createDiv("easy-sync-item-reason").setText(
      t("updateCheck.notesSectionTitle"),
    );
    const state = this.plugin.ensureUpdateNotes(latest);
    if (state.status === "loading") {
      container.createDiv("easy-sync-item-reason").setText(
        t("updateCheck.notesLoading"),
      );
      return;
    }
    if (state.status === "error") {
      container.createDiv("easy-sync-item-reason").setText(
        t("updateCheck.notesLoadFailed"),
      );
      const links = container.createDiv("easy-sync-item-actions");
      this.createActionChip(links, t("updateCheck.notesRetry"), "", () => {
        this.plugin.retryUpdateNotes(latest);
      });
      this.createActionChip(
        links,
        t("updateCheck.notesOpenInBrowser"),
        "",
        () => {
          window.open(releasePageUrl(latest), "_blank", "noopener,noreferrer");
        },
      );
      return;
    }
    if (state.status === "empty") {
      container.createDiv("easy-sync-item-reason").setText(
        t("updateCheck.notesEmpty"),
      );
      return;
    }
    for (const note of state.notes) {
      const noteEl = container.createDiv("easy-sync-update-note");
      noteEl.createDiv("easy-sync-item-reason").setText(note.version);
      const bodyEl = noteEl.createDiv("markdown-rendered");
      if (note.body.trim().length === 0) {
        bodyEl.createEl("p", { text: t("updateCheck.notesEmptyRelease") });
        continue;
      }
      const child = new MarkdownRenderChild(bodyEl);
      child.load();
      this.updateNotesRenderChildren.push(child);
      void MarkdownRenderer.render(
        this.app,
        note.body,
        bodyEl,
        "",
        child,
      ).catch(() => undefined);
    }
  }

  /**
   * Local patch for the inline notes block after the notes request settles.
   * Does not trigger a full `render()`: the update row's own content key is
   * unchanged, and a whole-view rebuild would reset the sidebar scroll.
   */
  refreshUpdateNotes(latest: string): void {
    if (this.closed) return;
    const containers = this.containerEl.querySelectorAll<HTMLElement>(
      "[data-easy-sync-update-notes]",
    );
    for (const container of Array.from(containers)) {
      if (container.dataset.easySyncUpdateNotes === latest) {
        this.renderUpdateNotesBlock(container, latest);
        return;
      }
    }
  }

  private clearUpdateNotesRenderChildren(): void {
    for (const child of this.updateNotesRenderChildren.splice(0)) {
      child.unload();
    }
  }

  private renderPendingIssue(
    container: HTMLElement,
    issue: PendingIssue,
    retryable: boolean,
    nestedIssues: readonly PendingIssue[] = [],
    rowKey?: string,
  ): void {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    const details = container.createEl("details", "easy-sync-tree-item");
    if (rowKey) details.dataset.easySyncPlanRow = rowKey;
    const summary = details.createEl("summary", "easy-sync-tree-row");
    this.addCollapseIcon(summary);
    if (isVaultRenameIssueCode(issue.issueCode)) {
      renderVaultRenamePendingIssue({ details, summary, issue, t,
        isMobile: this.platformFacts.isMobile,
        onOpenVaultManager: () => openHostVaultManager(this.plugin.app),
        onCopyName: (name) => copyVaultRenameName(name, this.plugin.noticeCenter, t),
        onResolveExternal: (actions, choice) => {
          void this.runItemAction(actions, () =>
            this.plugin.resolveVaultNameExternalChoice(choice));
        } });
      return;
    }
    // 设备级记录异常行没有路径，不能套用普通文件行的空路径＋文件夹图标＋
    // 「未同步」；标题、图标与状态 chip 仍借用同一组槽位，不新增载体
    // （2026-12-03 用户过目：旧形态看不懂「仅云端文件记录」是什么）。
    const cloudOnlyRecordIssue = isCloudOnlyDeviceRowCode(issue.issueCode);
    const action = resolveSyncActionPresentation(issue.actionType);
    const actionIcon = summary.createSpan("easy-sync-tree-status-icon");
    setIcon(actionIcon, cloudOnlyRecordIssue ? "alert-triangle" : action.icon);
    if (cloudOnlyRecordIssue) {
      summary.createSpan("easy-sync-tree-label").setText(
        t(cloudOnlyDeviceRowTitleKey(issue.issueCode)),
      );
    } else {
      const pathEl = summary.createSpan("easy-sync-tree-path");
      configureFilePath(details, pathEl, issue.path, true);
    }
    const chipLabel = cloudOnlyRecordIssue
      // Reuse the existing deferred-row chip; this is a waiting/blocked state,
      // not a new status vocabulary.
      ? t("syncView.fileStatus.notSynced")
      : resolvePendingIssueChipLabel(issue, this.lastRunStalled, t);
    if (chipLabel) summary.createSpan("easy-sync-tree-chip").setText(chipLabel);
    // scope-crossing 行的出口按当前去向记录分流：有覆盖 hint 的移出行才
    // 渲染撤销/确认双按钮；漂移与设置形态没有去向证据，恢复通用「重新检
    // 查」。判定与行动侧快照共用同一规则（StateManager.getScopeCrossing
    // ExitKind → findScopeCrossingCoveringHintV1），渲染不会许诺不可用的动作。
    const scopeCrossingExitKind = issue.issueCode === "scope-crossing"
      ? this.plugin.state?.getScopeCrossingExitKind(issue.path) ?? null
      : null;

    const body = details.createDiv("easy-sync-tree-item-body");
    if (issue.reason) {
      body.createDiv("easy-sync-item-reason").setText(
        scopeCrossingExitKind === "folder"
          ? t("syncView.scopeCrossing.rowReasonFolder")
          : issue.reason,
      );
    }
    if (
      this.lastRunStalled
      && issue.issueCode !== undefined
      && FOLDER_DECISION_ISSUE_CODES.has(issue.issueCode)
    ) {
      // The row is still actionable, but the latest round did not re-evaluate
      // it. Say why instead of presenting an old reason as this round's result.
      body.createDiv("easy-sync-item-reason").setText(
        t("syncView.pendingIssue.notRecheckedThisRound"),
      );
    }
    if (nestedIssues.length > 0) {
      body.createDiv("easy-sync-item-reason").setText(
        t("syncView.folderSubtree.affectedFolders", {
          count: nestedIssues.length + 1,
        }),
      );
    }
    // Community-plugin identity blocks that carry no in-app exit explain the
    // one action that clears them (repair the manifest / remove the duplicate
    // directory). The generic "report it to the author" diagnosis below is
    // never reached for these codes (their disposition is external), so this
    // is the only guidance the row needs.
    const identityGuidanceKey =
      issue.issueCode === "plugin-manifest-invalid"
        ? "syncView.identityBlock.guidance.manifest-invalid"
        : issue.issueCode === "plugin-identity-collision"
          ? "syncView.identityBlock.guidance.identity-collision"
          : null;
    if (identityGuidanceKey) {
      body.createDiv("easy-sync-item-reason").setText(t(identityGuidanceKey));
    }
    // S4 终止判据（2026-10-16 §六 S4）：这一项连续两轮事实完全相同、且没有
    // 现役人工出口时，行内只补一句终局诊断——同一事实指纹下结论不变，不会
    // 每轮换一个说法；判定来自 executor 的逐项指纹台账（本处只读）。有真实
    // 出口的项不会走到这里（它们由下面的 chip 承接「一次裁决」）。
    if (this.nonRetryableItemKeys().has(pendingIssueTerminationKey(issue))) {
      body.createDiv("easy-sync-item-reason").setText(
        t("syncView.itemTermination.nonRetryable"),
      );
    }
    const actions = body.createDiv("easy-sync-item-actions");
    this.renderOpenFileChip(actions, issue.path);
    if (retryable) {
      this.renderPendingIssueRetryableActions({
        actions,
        issue,
        scopeCrossingExitKind,
        t,
      });
    }
  }

  /**
   * Render the retryable action chips for one pending issue row.
   *
   * Contract: `actions` is the live action container the chips are appended
   * into (threaded by reference, never cloned); `t` is the plugin-bound
   * translator; `issue` and `scopeCrossingExitKind` are read-only inputs. Every
   * branch appends its chip and returns; the caller has no statements after the
   * call, so an early return here ends the row render exactly as the inline
   * block did, and the phase returns void.
   *
   * The handled code lists live in `pendingIssueExitKind` (single source of
   * truth): the S4 termination verdict derives "this row has a live manual
   * exit" from the same call, so a row can never be diagnosed as having no
   * disposition while a chip for it is on screen.
   */
  private renderPendingIssueRetryableActions(args: {
    actions: ReturnType<HTMLElement["createDiv"]>;
    issue: PendingIssue;
    scopeCrossingExitKind: ReturnType<
      NonNullable<EasySyncPlugin["state"]>["getScopeCrossingExitKind"]
    >;
    t: EasySyncPlugin["i18n"]["t"];
  }): void {
    const { actions, issue, scopeCrossingExitKind, t } = args;
    const exitKind: PendingIssueExitKind | null = pendingIssueExitKind(
      issue.issueCode,
      scopeCrossingExitKind,
    );
    switch (exitKind) {
      case "stale-identity":
        this.createActionChip(
          actions,
          t("syncView.staleIdentity.resolve"),
          "accent",
          () => {
            void this.openStaleIdentityResolution(issue.path);
          },
        );
        return;
      case "stale-identity-keep-both":
        this.createActionChip(
          actions,
          t("syncView.staleIdentity.resolveKeepBoth"),
          "accent",
          () => {
            void this.openStaleIdentityResolution(issue.path);
          },
        );
        return;
      case "shared-folder-identity":
        this.createActionChip(
          actions,
          t("syncView.sharedFolderIdentity.resolve"),
          "accent",
          () => {
            void this.openSharedFolderIdentityResolution(issue.path);
          },
        );
        return;
      case "empty-folder-review":
        this.createActionChip(
          actions,
          t("syncView.folderSubtree.review"),
          "accent",
          () => {
            void this.openEmptyFolderResolution(issue.path);
          },
        );
        return;
      case "folder-location":
        this.createActionChip(
          actions,
          t("syncView.folderLocation.resolve"),
          "accent",
          () => {
            void this.openFolderLocationResolution(issue.path);
          },
        );
        return;
      case "scope-crossing":
        this.createActionChip(
          actions,
          t("syncView.scopeCrossing.restore"),
          "accent",
          () => {
            void this.openScopeCrossingRestore(issue.path);
          },
        );
        this.createActionChip(
          actions,
          t("syncView.scopeCrossing.confirm"),
          "accent",
          () => {
            void this.openScopeCrossingConfirm(issue.path);
          },
        );
        return;
      case "released-files-folder":
        // 本机删掉的文件夹里只剩「仅云端」文件。这里只开复核弹框：删云端与
        // 取回都在弹框里由用户选，行本身不做任何自动决定（`DECISIONS`
        // 2026-12-03.06）。
        this.createActionChip(
          actions,
          t("syncView.folderSubtree.review"),
          "accent",
          () => {
            void this.openEmptyFolderResolution(issue.path);
          },
        );
        return;
      case null:
        // 通用重试 chip 不再渲染（2026-09-16 按钮清理）：其余可重试问题行
        // 的行内重试与顶部主动作完全等同（同一完整手动同步入口），轮运行
        // 中点击也仅得 busy 提示——重试统一经顶部「立即同步」；延后类行
        // 由自动轮次收敛。行内保留原因文案与可选「打开文件」。
        return;
    }
  }

  // Per-row short guard. The kind-wide flags above are released before the
  // settlement so other rows of the same kind stay immediately clickable;
  // without this, the same row would accept a second decision while its first
  // settlement is still in flight and silently discard it.
  private lockResolutionRow(key: string): boolean {
    if (this.resolutionRowLocks.has(key)) return false;
    this.resolutionRowLocks.add(key);
    return true;
  }

  private unlockResolutionRow(key: string): void {
    this.resolutionRowLocks.delete(key);
  }

  /**
   * Report why one manual resolution chip did not open. The entry knows the
   * cause; this keeps the caller's own facts-level wording for real changes
   * and stops the entry gates (a running sync, another action, unfinished
   * state work) from being reported as "the facts changed".
   */
  private notifyResolutionEntryUnavailable(
    entry: {
      reason: ManualResolutionEntryReason;
      nameMismatchPath?: string;
    },
    path: string,
    factsChangedKey: string,
    nameMismatchKey?: string,
  ): void {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    const notice = resolveManualResolutionNotice(entry.reason);
    if (notice.kind === "entry") {
      new Notice(t(notice.key));
      return;
    }
    if (notice.kind === "name-mismatch" && nameMismatchKey) {
      new Notice(t(nameMismatchKey, {
        path,
        namePath: entry.nameMismatchPath ?? path,
      }));
      return;
    }
    if (notice.kind === "retired") {
      new Notice(t("notice.staleIdentity.retired", { path }));
      return;
    }
    if (notice.kind === "row-outdated") {
      // Leftover row: resolve it, don't explain it (2026-12-09 user ruling).
      void retireOutdatedResolutionRow({
        path,
        retirePendingIssues: (paths) =>
          this.plugin.state?.retirePendingIssues(paths) ?? Promise.resolve(),
        log: (message, data) => this.plugin.diag.log("state", message, data),
      }).then(() => this.render());
      return;
    }
    new Notice(t(factsChangedKey, { path }));
  }

  private async openStaleIdentityResolution(path: string): Promise<void> {
    if (this.staleIdentityResolutionOpening) return;
    const rowKey = `stale:${path}`;
    if (!this.lockResolutionRow(rowKey)) return;
    this.staleIdentityResolutionOpening = true;
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    try {
      const entry =
        await this.plugin.getStaleIdentityResolutionSnapshot(path);
      if (!entry.snapshot) {
        this.notifyResolutionEntryUnavailable(
          entry,
          path,
          "notice.staleIdentity.changed",
        );
        return;
      }
      const snapshot = entry.snapshot;
      // target-occupied is the one active-forget shape whose user-facing
      // outcome is "keep both folders": the old cloud folder stays where it is
      // and the moved local folder stays where the user put it. Other
      // active-forget shapes keep the neutral "detach old identity" copy
      // because their next plan may merge instead.
      const keepBoth = snapshot.kind === "folder-active-forget"
        && snapshot.issueCode === "target-occupied";
      const confirmed = await new ConfirmModal(
        this.plugin.app,
        t(keepBoth
          ? "syncView.staleIdentity.keepBothTitle"
          : "syncView.staleIdentity.confirmTitle"),
        t(keepBoth
          ? "syncView.staleIdentity.keepBothConfirm"
          : "syncView.staleIdentity.confirm"),
        t("confirm.cancel"),
        {
          ...(keepBoth
            ? {
                message: t("syncView.staleIdentity.keepBothMessage", { path }),
                lines: [t("syncView.staleIdentity.keepBothOutcome")],
              }
            : {
                message: t(
                  snapshot.kind === "folder-active-forget"
                    ? "syncView.staleIdentity.activeForgetMessage"
                    : snapshot.kind === "folder-missing-remote"
                      ? "syncView.staleIdentity.folderMessage"
                      : "syncView.staleIdentity.fileMessage",
                  { path },
                ),
              }),
        },
      ).awaitConfirm();
      if (!confirmed) return;
      // The modal interaction is over — release the shared guard before the
      // settlement so other rows of the same kind stay clickable (same
      // immediate-response contract as ordinary file conflicts).
      this.staleIdentityResolutionOpening = false;
      await this.plugin.retireReviewedStaleIdentity(snapshot);
    } finally {
      this.staleIdentityResolutionOpening = false;
      this.unlockResolutionRow(rowKey);
    }
  }

  private async openSharedFolderIdentityResolution(path: string): Promise<void> {
    if (this.sharedFolderIdentityResolutionOpening) return;
    const rowKey = `shared-folder:${path}`;
    if (!this.lockResolutionRow(rowKey)) return;
    this.sharedFolderIdentityResolutionOpening = true;
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    try {
      const entry =
        await this.plugin.getSharedFolderIdentityResolutionSnapshot(path);
      if (!entry.snapshot) {
        this.notifyResolutionEntryUnavailable(
          entry,
          path,
          "notice.sharedFolderIdentity.changed",
          "notice.sharedFolderIdentity.nameMismatch",
        );
        return;
      }
      const snapshot = entry.snapshot;
      const confirmed = await new ConfirmModal(
        this.plugin.app,
        t("syncView.sharedFolderIdentity.confirmTitle"),
        t("syncView.sharedFolderIdentity.confirm"),
        t("confirm.cancel"),
        {
          lines: sharedFolderIdentityConfirmLines(snapshot, t),
        },
      ).awaitConfirm();
      if (!confirmed) return;
      // The modal interaction is over — release the shared guard before the
      // settlement so other rows of the same kind stay clickable (same
      // immediate-response contract as ordinary file conflicts).
      this.sharedFolderIdentityResolutionOpening = false;
      await this.plugin.confirmReviewedSharedFolderIdentity(snapshot);
    } finally {
      this.sharedFolderIdentityResolutionOpening = false;
      this.unlockResolutionRow(rowKey);
    }
  }

  private async openEmptyFolderResolution(path: string): Promise<void> {
    if (this.emptyFolderResolutionOpening) return;
    const rowKey = `empty-folder:${path}`;
    if (!this.lockResolutionRow(rowKey)) return;
    this.emptyFolderResolutionOpening = true;
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    const deleteDestination = cloudDeleteDestinationLine(
      this.plugin.activeCloudReadiness().provider,
      "folder",
      t,
    );
    try {
      const snapshot = await this.plugin.getEmptyFolderResolutionSnapshot(path);
      if (!snapshot) {
        const subtree = await this.plugin.getFolderSubtreeReviewSnapshot(path);
        if (subtree) {
          const choice = await new EmptyFolderResolutionModal(
            this.plugin.app,
            subtree,
            t,
            deleteDestination,
          ).awaitChoice();
          // The modal interaction is over — release the shared guard before
          // the settlement so other rows stay clickable (same immediate-
          // response contract as ordinary file conflicts).
          this.emptyFolderResolutionOpening = false;
          if (choice?.action === "restore") {
            await this.plugin.restoreReviewedFolderSubtree(subtree);
          }
          if (choice?.action === "delete-subtree") {
            await this.plugin.deleteReviewedFolderSubtree(subtree);
          }
          return;
        }
        new Notice(t("notice.emptyFolder.changed", { path }));
        return;
      }
      const choice = await new EmptyFolderResolutionModal(
        this.plugin.app,
        snapshot,
        t,
        deleteDestination,
      ).awaitChoice();
      if (!choice) return;
      // The modal interaction is over — release the shared guard before the
      // settlement so other rows stay clickable (same immediate-response
      // contract as ordinary file conflicts).
      this.emptyFolderResolutionOpening = false;
      if (choice.action === "restore") {
        await this.plugin.restoreReviewedEmptyFolder(snapshot);
        return;
      }
      if (choice.action === "bind") {
        await this.plugin.bindReviewedEmptyFolderRename(
          snapshot,
          choice.candidatePath,
        );
        return;
      }
      // 删除是单一破坏性确认：第一层弹框的红键即最终授权，删前核对与版本门
      // 由执行链独立承担（2026-09-29 用户拍板撤第二道确认）。
      await this.plugin.deleteReviewedEmptyRemoteFolder(snapshot);
    } finally {
      this.emptyFolderResolutionOpening = false;
      this.unlockResolutionRow(rowKey);
    }
  }

  private async openFolderLocationResolution(path: string): Promise<void> {
    if (this.emptyFolderResolutionOpening) return;
    const rowKey = `folder-location:${path}`;
    if (!this.lockResolutionRow(rowKey)) return;
    this.emptyFolderResolutionOpening = true;
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    const deleteDestination = cloudDeleteDestinationLine(
      this.plugin.activeCloudReadiness().provider,
      "folder",
      t,
    );
    try {
      const snapshot =
        await this.plugin.getFolderLocationResolutionSnapshot(path);
      if (!snapshot) {
        new Notice(t("notice.folderLocation.changed", { path }));
        return;
      }
      const choice = await new EmptyFolderResolutionModal(
        this.plugin.app,
        snapshot,
        t,
        deleteDestination,
      ).awaitChoice();
      if (!choice) return;
      // The modal interaction is over — release the shared guard before the
      // settlement so other rows stay clickable (same immediate-response
      // contract as ordinary file conflicts).
      this.emptyFolderResolutionOpening = false;
      if (choice?.action === "keep-local-location") {
        await this.plugin.resolveReviewedFolderLocation(
          snapshot,
          "keep-local",
        );
      }
      if (choice?.action === "keep-remote-location") {
        await this.plugin.resolveReviewedFolderLocation(
          snapshot,
          "keep-remote",
        );
      }
    } finally {
      this.emptyFolderResolutionOpening = false;
      this.unlockResolutionRow(rowKey);
    }
  }

  private async openScopeCrossingRestore(path: string): Promise<void> {
    if (this.scopeCrossingResolutionOpening) return;
    const rowKey = `scope-crossing:${path}`;
    if (!this.lockResolutionRow(rowKey)) return;
    this.scopeCrossingResolutionOpening = true;
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    try {
      const entry =
        await this.plugin.getScopeCrossingResolutionSnapshot(path);
      if (!entry.snapshot) {
        this.notifyResolutionEntryUnavailable(
          entry,
          path,
          "notice.scopeCrossing.changed",
        );
        return;
      }
      const snapshot = entry.snapshot;
      const confirmed = await new ConfirmModal(
        this.plugin.app,
        t("syncView.scopeCrossing.restoreTitle"),
        t("syncView.scopeCrossing.restore"),
        t("confirm.cancel"),
        {
          message: t("syncView.scopeCrossing.restoreMessage", {
            path: snapshot.fromPath,
          }),
        },
      ).awaitConfirm();
      if (!confirmed) return;
      // The modal interaction is over — release the shared guard before the
      // settlement so other rows of the same kind stay clickable (same
      // immediate-response contract as ordinary file conflicts).
      this.scopeCrossingResolutionOpening = false;
      await this.plugin.restoreScopeCrossingMove(snapshot);
    } finally {
      this.scopeCrossingResolutionOpening = false;
      this.unlockResolutionRow(rowKey);
    }
  }

  private async openScopeCrossingConfirm(path: string): Promise<void> {
    if (this.scopeCrossingResolutionOpening) return;
    const rowKey = `scope-crossing:${path}`;
    if (!this.lockResolutionRow(rowKey)) return;
    this.scopeCrossingResolutionOpening = true;
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    try {
      const entry =
        await this.plugin.getScopeCrossingResolutionSnapshot(path);
      if (!entry.snapshot) {
        this.notifyResolutionEntryUnavailable(
          entry,
          path,
          "notice.scopeCrossing.changed",
        );
        return;
      }
      const snapshot = entry.snapshot;
      const confirmed = await new ConfirmModal(
        this.plugin.app,
        t("syncView.scopeCrossing.confirmTitle"),
        t("syncView.scopeCrossing.confirm"),
        t("confirm.cancel"),
        {
          message: t(
            snapshot.kind === "folder"
              ? "syncView.scopeCrossing.confirmMessageFolder"
              : "syncView.scopeCrossing.confirmMessageFile",
            { path: snapshot.fromPath },
          ),
          // Leaving the sync scope deletes the cloud copy.
          danger: "destroy",
        },
      ).awaitConfirm();
      if (!confirmed) return;
      // The modal interaction is over — release the shared guard before the
      // settlement so other rows of the same kind stay clickable (same
      // immediate-response contract as ordinary file conflicts).
      this.scopeCrossingResolutionOpening = false;
      await this.plugin.confirmScopeCrossingExit(snapshot);
    } finally {
      this.scopeCrossingResolutionOpening = false;
      this.unlockResolutionRow(rowKey);
    }
  }

  private async openMutationRecoveryResolution(): Promise<void> {
    if (this.mutationRecoveryResolutionOpening) return;
    const rowKey = "mutation-recovery";
    if (!this.lockResolutionRow(rowKey)) return;
    this.mutationRecoveryResolutionOpening = true;
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    try {
      const snapshot = await this.plugin.getMutationRecoveryResolutionSnapshot();
      if (!snapshot) {
        new Notice(t("notice.mutationResolution.unavailable"));
        return;
      }
      if (shouldAutoSettleIdenticalRecovery(snapshot)) {
        // Identical facts leave no decision for the user: settle through the
        // existing chain, which rechecks facts and digests before any write.
        this.mutationRecoveryResolutionOpening = false;
        await this.plugin.resolveMutationRecovery(snapshot, "keep-local");
        this.plugin.updateStatusBar();
        this.render();
        return;
      }
      const choice = await new MutationRecoveryResolutionModal(
        this.plugin.app,
        snapshot,
        t,
        this.plugin.i18n.language,
        (filePluginId, path) =>
          this.plugin.getCommunityPluginBundleFileDiff(filePluginId, path),
      ).awaitChoice();
      if (!choice) return;
      if (!await this.confirmMutationResolutionDeletion(snapshot, choice)) return;
      // The modal interaction is over — release the shared guard before the
      // settlement + full sync round so other plugin rows stay clickable
      // (same immediate-response contract as ordinary file conflicts).
      this.mutationRecoveryResolutionOpening = false;
      await this.plugin.resolveMutationRecovery(snapshot, choice);
    } finally {
      this.mutationRecoveryResolutionOpening = false;
      this.unlockResolutionRow(rowKey);
    }
  }

  /** Open the community-plugin bundle review modal for one plugin and apply
   *  the user's keep-local/keep-remote choice to the blocked recovery record. */
  private async openCommunityPluginBundleReview(pluginId: string): Promise<void> {
    if (this.mutationRecoveryResolutionOpening) return;
    const rowKey = `bundle-review:${pluginId}`;
    if (!this.lockResolutionRow(rowKey)) return;
    this.mutationRecoveryResolutionOpening = true;
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    try {
      const snapshotPromise = this.plugin
        .getCommunityPluginBundleReviewSnapshot(pluginId);
      const getFileDiff = (filePluginId: string, path: string) =>
        this.plugin.getCommunityPluginBundleFileDiff(filePluginId, path);
      const choice = await new MutationRecoveryResolutionModal(
        this.plugin.app,
        snapshotPromise,
        t,
        this.plugin.i18n.language,
        getFileDiff,
      ).awaitChoice();
      if (!choice) return;
      const snapshot = await snapshotPromise;
      if (!snapshot?.bundleReview) {
        new Notice(t("notice.mutationResolution.unavailable"));
        return;
      }
      if (!await this.confirmMutationResolutionDeletion(snapshot, choice)) return;
      // The modal interaction is over — release the shared guard before the
      // settlement + full sync round so other plugin rows stay clickable
      // (same immediate-response contract as ordinary file conflicts).
      this.mutationRecoveryResolutionOpening = false;
      await this.plugin.resolveMutationRecovery(snapshot, choice);
    } finally {
      this.mutationRecoveryResolutionOpening = false;
      this.unlockResolutionRow(rowKey);
    }
  }

  private async confirmMutationResolutionDeletion(
    snapshot: Readonly<ManualMutationResolutionSnapshotV1>,
    choice: ManualMutationResolutionChoiceV1,
  ): Promise<boolean> {
    const option = choice === "keep-local"
      ? snapshot.keepLocal
      : snapshot.keepRemote;
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    const provider = this.plugin.activeCloudReadiness().provider;
    const localDestination = localDeleteDestinationLine(
      this.plugin.app.vault,
      "file",
      t,
    );
    const cloudDestination = cloudDeleteDestinationLine(
      provider,
      "file",
      t,
    );
    const localPresent = snapshot.local.filter((fact) => fact.exists);
    const remotePresent = snapshot.remote.filter((fact) => fact.exists);
    const contentDiverged = Boolean(snapshot.sourcePath)
      && localPresent.length === 1
      && remotePresent.length === 1
      && localPresent[0].path !== remotePresent[0].path
      && !(localPresent[0].hash === remotePresent[0].hash
        && localPresent[0].size === remotePresent[0].size);
    if (contentDiverged) {
      // Two-step consolidation: the winner is created on the losing side
      // first, then the losing copy is retired (2026-10-31).
      const keepLocal = choice === "keep-local";
      const local = localPresent[0];
      const remote = remotePresent[0];
      const factSize = (fact: { size?: number }) =>
        formatFileSize(fact.size ?? 0);
      const steps = keepLocal
        ? [
            t("syncView.mutationResolution.deleteConfirmStepUploadLocal", {
              path: local.path,
              size: factSize(local),
            }),
            t("syncView.mutationResolution.deleteConfirmStepDeleteCloud", {
              path: remote.path,
              size: factSize(remote),
            }),
          ]
        : [
            t("syncView.mutationResolution.deleteConfirmStepDownloadCloud", {
              path: remote.path,
              size: factSize(remote),
            }),
            t("syncView.mutationResolution.deleteConfirmStepDeleteLocal", {
              path: local.path,
              size: factSize(local),
            }),
          ];
      return new ConfirmModal(
        this.plugin.app,
        t(keepLocal
          ? "syncView.mutationResolution.deleteConfirmTitleRemote"
          : "syncView.mutationResolution.deleteConfirmTitleLocal", {
          path: keepLocal ? remote.path : local.path,
        }),
        t("syncView.mutationResolution.deleteConfirm"),
        t("confirm.cancel"),
        {
          message: keepLocal ? cloudDestination : localDestination,
          steps,
          // Deletes the only surviving copy on the other side.
          danger: "destroy",
        },
      ).awaitConfirm();
    }
    if (!option.deletesOtherSide) return true;
    // keep-remote on a missing remote deletes the local copy; keep-local on a
    // missing local deletes the cloud copy (2026-10-25). Naming the side that
    // disappears keeps the question and the consequence in one sentence.
    const deletesLocal = choice === "keep-remote";
    const bundle = snapshot.bundleReview;
    // On a move record the losing copy can sit on either record path, not just
    // `snapshot.path` (2026-10-31).
    const deleted = deletesLocal
      ? snapshot.local.find((fact) => fact.exists)
      : snapshot.remote.find((fact) => fact.exists);
    const deletedPath = deleted?.path ?? snapshot.path;
    const title = bundle
      ? t("syncView.mutationResolution.deleteConfirmTitle")
      : t(deletesLocal
        ? "syncView.mutationResolution.deleteConfirmTitleLocal"
        : "syncView.mutationResolution.deleteConfirmTitleRemote", {
        path: deletedPath,
      });
    const message = bundle
      ? t("syncView.mutationResolution.deleteConfirmMessage", {
          path: bundle.displayName ?? bundle.pluginId ?? snapshot.path,
          // Quote the label the bundle buttons actually show.
          choice: t(choice === "keep-local"
            ? "syncView.conflict.keepLocal"
            : "syncView.conflict.keepRemote"),
        })
      : deletesLocal ? localDestination : cloudDestination;
    return new ConfirmModal(
      this.plugin.app,
      title,
      t("syncView.mutationResolution.deleteConfirm"),
      t("confirm.cancel"),
      {
        message,
        // Deletes the only surviving copy on the other side.
        danger: "destroy",
      },
    ).awaitConfirm();
  }

  /**
   * 显式展开的失败轮要压过会话级「全部折叠」：整屏重建末尾在批量开合之后
   * 再把它打开一次。用户亲手收起后 `historyRevealEntryId` 已清空，这里不再
   * 与用户的手势对抗。
   */
  private applyHistoryRevealOpenState(): void {
    const id = this.historyRevealEntryId;
    if (id === null) return;
    const details = [
      ...this.contentEl.querySelectorAll<HTMLDetailsElement>(
        "details.easy-sync-history-run",
      ),
    ].find((element) => element.dataset.easySyncHistoryId === id);
    if (!details) {
      this.historyRevealEntryId = null;
      return;
    }
    if (!details.open) details.open = true;
  }

  private renderHistorySection(container: HTMLElement, history: SyncHistoryEntry[]): void {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    const section = this.createSection(container, t("syncView.history.title"));
    if (history.length === 0) {
      section.createDiv("easy-sync-empty-state").setText(t("syncView.history.empty"));
      return;
    }

    const list = section.createDiv("easy-sync-history-list");
    // Recovery-only ledger rows can be prepended; the default-open / retarget
    // target is the latest ordinary visible sync, not necessarily index 0.
    const latest = latestVisibleSyncHistoryEntry(history) ?? history[0];
    if (
      this.historyRevealEntryId !== null
      && latest
      && latest.id !== this.historyRevealEntryId
      && (latest.status === "failed" || latest.status === "partial")
    ) {
      // 新一轮又失败／部分完成：展开目标切到最新那一轮，旧轮回到默认态。
      this.historyRevealEntryId = latest.id;
    }
    if (
      this.historyRevealEntryId !== null
      && !history.some((entry) => entry.id === this.historyRevealEntryId)
    ) {
      // 轮次已随 10 轮保留窗口退役，不再强撑。
      this.historyRevealEntryId = null;
    }
    const historyIds = new Set(history.map((entry) => entry.id));
    for (const id of this.historyRevealCollapsedIds) {
      if (!historyIds.has(id)) this.historyRevealCollapsedIds.delete(id);
    }
    history.forEach((entry) => {
      const details = list.createEl("details", "easy-sync-history-run easy-sync-tree-item");
      details.dataset.easySyncHistoryId = entry.id;
      const revealed = entry.id === this.historyRevealEntryId;
      // 默认只展开最新一条非成功轮次；用户亲手收起过的轮次在本次侧栏会话内
      // 不再被这条默认规则弹开（收起的语义要能跨正文重建保持）。
      const initiallyOpen = !this.historyRevealCollapsedIds.has(entry.id)
        && (revealed || (entry === latest && entry.status !== "success"));
      details.open = initiallyOpen;
      const summary = details.createEl("summary", "easy-sync-history-summary easy-sync-tree-row");
      this.addCollapseIcon(summary);
      // 只有 summary 点击会让宿主切换 <details>；程序化开合不会产生 click。
      // 点击时 `details.open` 仍是切换前状态：开着即本次会收起。
      summary.addEventListener("click", () => {
        if (details.open) {
          this.historyRevealCollapsedIds.add(entry.id);
          if (this.historyRevealEntryId === entry.id) {
            this.historyRevealEntryId = null;
          }
        } else {
          this.historyRevealCollapsedIds.delete(entry.id);
        }
      });
      const main = summary.createSpan("easy-sync-history-main");
      main.createSpan("easy-sync-history-time").setText(
        formatUserDateTime(resolveSyncHistoryDisplayTimeMs(entry), this.plugin.i18n.language),
      );
      main.createSpan(`easy-sync-history-status is-${entry.status}`).setText(
        t(`syncView.history.status.${entry.status}`),
      );

      const body = details.createDiv("easy-sync-history-detail");
      if (initiallyOpen) {
        this.renderHistoryEntryBody(body, entry);
      } else {
        // 收起轮懒建:首次展开时才挂详情——10 轮×≤100 文件行的全量挂载是
        // 打开历史区的主要 DOM 成本;折叠态 summary 照常渲染,建后保留
        // (再收展零重建)。
        details.addEventListener("toggle", () => {
          if (details.open && body.firstElementChild === null) {
            this.renderHistoryEntryBody(body, entry);
            // 懒建的正文不在首帧渲染里，补一次同一任务内的路径摘取，
            // 否则展开后要等下一次 resize／toggle 才出现灰字目录。
            this.applyAdaptivePathLayoutWithin(body);
          }
        });
      }
    });
  }

  private renderHistoryEntryBody(
    body: HTMLElement,
    entry: SyncHistoryEntry,
  ): void {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    {
      body.createDiv("easy-sync-history-meta").setText(formatSyncHistoryMeta(entry, t));
      const runMessage = (entry.message ?? "").trim();
      if (entry.status !== "success" && runMessage) {
        body.createDiv("easy-sync-history-result").setText(runMessage);
      }
      const counts = formatSyncHistoryCounts(entry, t);
      if (counts) {
        body.createDiv("easy-sync-history-counts").setText(counts);
      } else if (
        entry.status === "success"
        && entry.files.length === 0
        && entry.runFacts?.userFileChanges === "none"
        && !entry.recovery
        && !entry.remoteScopeRecovery
      ) {
        body.createDiv("easy-sync-history-result").setText(
          t("syncView.history.noFileChanges"),
        );
      }
      if (entry.recovery) {
        body.createDiv("easy-sync-history-meta").setText(
          formatMutationRecoveryHistory(entry.recovery, t),
        );
      }
      // 增量呈现（2026-09-16 方案单 §十二）：按设置跳过（超大小）的行归入折叠
      // 组，与运行中共用同一个折叠件；组标题承载性质（设置名），组内行＝图标＋
      // 路径。历史每轮都能展开——行既有当轮发行的，也有从 `skipPaths` 保留的稳定
      // 集合（2026-10-25 追加拍板：运行列表仍只报新面孔，历史不再丢清单）。
      // 其余行（含上传/下载/非法文件名）照旧逐行。
      if (entry.files.length > 0) {
        // Legacy download-race rows were stored as `status:"error"` without a
        // marker; add the presentation marker for this render only.
        const rows = partitionCompletedProgressRows(
          withLegacyDeferredHistoryMarkers(entry),
        );
        if (rows.action.length > 0) {
          // 2026-10-25 用户确认：历史普通文件行也接现役灰字目录（此前"历史
          // 不挂"只是实现现状被追认成约定，不是用户拍板）。高度不设限，行
          // 仍按内容自然展开。
          this.renderFileResults(body, rows.action, false, true);
        }
      }
      const skip = collectHistorySkipRows({
        files: entry.files,
        skipPaths: entry.skipPaths,
        total: entry.skippedLarge,
      });
      if (skip.rows.length > 0) {
        this.createSkipFold(body, skip.rows, skip.total);
      }
      if (skip.omitted > 0) {
        body.createDiv("easy-sync-history-omitted").setText(
          t("syncView.history.skipOmitted", { count: skip.omitted }),
        );
      }
      // 文件夹排除是当轮扫描策略的一部分，不是文件动作，也不进「大型文件
      // 排除」；历史只保留当轮配置的文件夹路径（2026-11-17 用户要求）。
      // 独立折叠组与结果折叠组同形，默认收起且不参与工具栏批量开合。
      const excludedFolders = collectHistoryExcludedFolders(entry);
      if (excludedFolders.paths.length > 0) {
        this.createFolderExclusionFold(
          body,
          excludedFolders.paths,
          excludedFolders.total,
        );
      }
      if (excludedFolders.omitted > 0) {
        body.createDiv("easy-sync-history-omitted").setText(
          t("syncView.history.folderExclusionOmitted", {
            count: excludedFolders.omitted,
          }),
        );
      }
      const omitted = countOmittedSyncHistorySuccessfulFiles(entry);
      if (omitted > 0) {
        body.createDiv("easy-sync-history-omitted").setText(
          t("syncView.history.omitted", { count: omitted }),
        );
      }
    }
  }

  private renderFileResults(
    container: HTMLElement,
    files: FileProgress[],
    limitHeight: boolean,
    adaptive = limitHeight,
  ): void {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    const list = container.createDiv("easy-sync-file-list");
    if (adaptive) list.addClass("easy-sync-path-layout");
    if (limitHeight) {
      list.addClass("is-limited");
      this.fileListEl = list;
      this.completedMountedRows.clear();
      this.completedOmittedRowEl = null;
      const display = selectCompletedDisplayRows(files);
      for (const file of display.rows) {
        const row = renderFileRow(file, list, t, adaptive);
        this.completedMountedRows.set(file.path, row);
      }
      // The ledger keeps every path (not only the mounted page) so a later
      // diff never re-prepends rows that are merely outside the page.
      const ledger = new Map<string, string>();
      for (let i = files.length - 1; i >= 0; i--) {
        const path = files[i].path;
        if (ledger.has(path)) continue;
        ledger.set(path, completedFileRowKey(files[i]));
      }
      this.completedFileRowsLedger = ledger;
      this.updateCompletedOmittedRow(display.omitted, t);
      return;
    }

    // History bodies are built once on expand; keep them complete.
    const renderedPaths = new Set<string>();
    for (let i = files.length - 1; i >= 0; i--) {
      if (renderedPaths.has(files[i].path)) continue;
      renderedPaths.add(files[i].path);
      renderFileRow(files[i], list, t, adaptive);
    }
  }

  /** One summary row after the mounted page; absent when everything fits. */
  private updateCompletedOmittedRow(
    omitted: number,
    t: (key: string, params?: Record<string, string | number>) => string,
  ): void {
    const list = this.fileListEl;
    if (!list) return;
    if (omitted <= 0) {
      this.completedOmittedRowEl?.remove();
      this.completedOmittedRowEl = null;
      return;
    }
    if (!this.completedOmittedRowEl) {
      this.completedOmittedRowEl = list.createDiv(
        "easy-sync-file-list-omitted",
      );
    }
    this.completedOmittedRowEl.setText(
      t("syncView.progress.omitted", { count: omitted }),
    );
    if (this.completedOmittedRowEl.parentElement !== list) {
      list.appendChild(this.completedOmittedRowEl);
    }
  }

  /**
   * 按设置跳过（超大小／忽略路径）的折叠组：运行中的完成列表与历史条目共用
   * 同一个折叠件（2026-10-25 拍板）。组标题＝设置名＋数量，组内行只留图标＋
   * 路径；视觉家族沿用 `.easy-sync-history-skip-*`，两个载体渲染一致。
   * 组内列表是独立的 `easy-sync-path-layout` 测量范围（2026-10-25 用户真机
   * 反馈：长路径要复用现役灰字目录摘取）——不与组外行共享，避免跨组摘取。
   */
  private createSkipFold(
    container: HTMLElement,
    rows: readonly FileProgress[],
    titleCount?: number,
  ): {
    group: HTMLElement;
    list: HTMLElement;
    title: HTMLElement;
    ledger: Map<string, string>;
  } {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    const group = container.createEl(
      "details",
      "easy-sync-history-skip-group easy-sync-tree-item",
    );
    const summary = group.createEl(
      "summary",
      "easy-sync-history-skip-summary easy-sync-tree-row",
    );
    this.addCollapseIcon(summary);
    const title = summary.createSpan("easy-sync-history-skip-title");
    const list = group.createDiv(
      "easy-sync-file-list easy-sync-path-layout",
    );
    // 与动作列表同一套行身份／去重口径：同路径后完成的覆盖先前的。
    const diff = diffCompletedFileRows(new Map(), rows);
    for (const file of diff.prepend) {
      this.appendSkipFoldRow(list, file, false);
    }
    title.setText(
      t("syncView.skipGroup.title", {
        count: titleCount ?? diff.nextLedger.size,
      }),
    );
    return { group, list, title, ledger: diff.nextLedger };
  }

  /** 折叠组里的一行：图标＋路径；数量与理由句归组标题。 */
  private appendSkipFoldRow(
    list: HTMLElement,
    file: FileProgress,
    prepend: boolean,
  ): HTMLElement {
    return this.appendFoldPathRow(
      list,
      file.path,
      resolveFileProgressPresentation(file).icon,
      prepend,
    );
  }

  /** 结果折叠组与文件夹排除组共用的路径行：图标＋路径，且接入现役灰字
   *  目录测量（`easy-sync-path-layout-item`）。 */
  private appendFoldPathRow(
    list: HTMLElement,
    path: string,
    icon: string,
    prepend: boolean,
  ): HTMLElement {
    const row = list.createDiv("easy-sync-file-row");
    row.dataset.easySyncCompletedPath = path;
    const iconEl = row.createSpan("easy-sync-file-icon");
    setIcon(iconEl, icon);
    const pathEl = row.createSpan("easy-sync-file-path");
    configureFilePath(row, pathEl, path, true);
    if (prepend) list.prepend(row);
    return row;
  }

  /**
   * 同步历史的「文件夹排除」折叠组（2026-11-17 用户要求）：只展示当轮生效
   * 的排除文件夹路径，不展开具体文件。视觉壳与「不同步的大文件」同族（复用
   * `.easy-sync-history-skip-group`），因此默认收起、且与结果折叠组一样被
   * `isToolbarBulkToggleTarget` 排除在工具栏批量开合之外。
   */
  private createFolderExclusionFold(
    container: HTMLElement,
    folders: readonly string[],
    total: number,
  ): void {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    const group = container.createEl(
      "details",
      "easy-sync-history-skip-group easy-sync-tree-item",
    );
    const summary = group.createEl(
      "summary",
      "easy-sync-history-skip-summary easy-sync-tree-row",
    );
    this.addCollapseIcon(summary);
    const title = summary.createSpan("easy-sync-history-skip-title");
    const list = group.createDiv(
      "easy-sync-file-list easy-sync-path-layout",
    );
    for (const folder of folders) {
      this.appendFoldPathRow(list, folder, "folder", false);
    }
    title.setText(
      t("syncView.folderExclusion.title", { count: total }),
    );
  }

  /**
   * 件① 单向模式的审阅告知句（三种组合：只一类命中时报一类，两类都命中时报
   * 并集句）。计数来源见 `renderPlanReviewSection` 的注释；没有本机独有内容时
   * 返回 null（双向模式恒 null）。
   */
  private buildOneWayReviewNote(
    counts: { localOnlyCopies?: number } | null,
  ): string | null {
    if (this.plugin.syncDirection !== "one-way") return null;
    const copies = counts?.localOnlyCopies ?? 0;
    const localOnly = this.plugin
      .getLocalOnlyRows()
      .filter((row) => row.kind === "created").length;
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    if (copies <= 0 && localOnly <= 0) return null;
    if (copies <= 0) return t("syncPlan.oneWayNote.localOnly", { localOnly });
    if (localOnly <= 0) return t("syncPlan.oneWayNote.copies", { copies });
    return t("syncPlan.oneWayNote.both", { localOnly, copies });
  }

  private renderRemoteScopeMissingSection(container: HTMLElement): void {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    renderMissingCloudRepositorySection(container, t, {
      onRetry: () => {
        void this.plugin.startManualSync();
      },
      onCreate: () => {
        void this.plugin.openNewCloudRepositoryDialog();
      },
    });
  }

  private renderPlanReviewSection(
    container: HTMLElement,
    counts: { uploads: number; downloads: number; folders?: number; deletes: number; conflicts: number; skipped: number; localOnlyCopies?: number } | null,
    items: PlanReviewItem[],
    conflicts: SyncPlanItem[],
    pendingDeletes: SyncPlanItem[],
    planReviewRefreshed: boolean,
  ): void {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    // The fixed top status row is the only visible label (plan review active is
    // exactly the state that renders it). The section keeps a programmatic group
    // name so screen readers do not lose the region — same shape as recovery.
    const section = container.createDiv("easy-sync-section");
    section.setAttribute("role", "group");
    section.setAttribute("aria-label", t("syncPlan.sectionTitle"));
    const panel = section.createDiv(
      "easy-sync-section-body easy-sync-section-content",
    );
    const activationReviewKind =
      this.plugin.state?.planReviewAuthorization?.reviewKind;
    const hasDecisionRows = items.some((item) =>
      item.type === SyncActionType.Conflict
      || item.type === SyncActionType.ConfirmLocalDelete);
    // 件① 事前告知：单向模式下的本机独有内容数量。两个计数都是冻结事实——
    // 「会另存为副本」数取自随计划封存的审阅计数（localOnlyCopies），「只在本机」
    // 数取自面板同源的那份记录族（忽略记忆已过滤，所以报的就是接下来会列出的行
    // 数）。两类都为 0 时不出现这句话（双向模式恒不出现）。
    const oneWayNote = this.buildOneWayReviewNote(counts);
    const oneWaySuffix = oneWayNote ? ` ${oneWayNote}` : "";
    const renderSummaryLine = (base: string): void => {
      // One slot, two roles: the flow line states what confirming does; the
      // decision note appends only when the plan carries decision rows. Activation
      // reviews defer those rows to after the run (read-only here); ordinary plans
      // decide them inline right now, so each sentence states its real timing.
      const decisionNote = hasDecisionRows
        ? ` ${t("syncPlan.activationDecisionSummary")}`
        : "";
      const text = `${base}${oneWaySuffix}${decisionNote}`;
      panel.createDiv("setting-item-description").setText(text);
    };
    // 首次接上云端的两类审阅（首建／加入已有同步）多一条范围入口：这时计划
    // 只按当前范围算好，用户想先少同步一些，唯一可做的事就是改范围。按钮复用
    // 现役文件行的小动作档（`.easy-sync-action-chip`），落地仍是设置页的现役
    // 范围事务——本屏不新增弹框、摘要行或状态文案；改完关设置窗即触发既有的
    // 一次计划重算（`SyncExclusionEditSession`），新计划照常等待确认。
    const renderAdjustScopeAction = (): void => {
      const actions = panel.createDiv("easy-sync-item-actions");
      this.createActionChip(
        actions,
        t("syncPlan.adjustScope"),
        "accent",
        () => this.plugin.openPluginSettings(),
      );
    };

    if (planReviewRefreshed) {
      // 计划展示期间被重新生成：同一说明槽位改说既有的「已更新」句，单块互斥。
      panel.createDiv("setting-item-description").setText(
        `${t("syncPlan.reviewUpdatedMessage")}${oneWaySuffix}`,
      );
    } else if (activationReviewKind === "v2-migration") {
      renderSummaryLine(t("syncPlan.migrationSummary"));
    } else if (
      activationReviewKind === "v2-cloud-join"
      || activationReviewKind === "v2-first-sync"
    ) {
      // 2026-12-02 拍板：首建与加入共用同一确认闸门句；只说确认后才同步，
      // 不再陈述首次／加入的差异或调整范围（由下方「调整范围」按钮承接）。
      renderSummaryLine(t("syncPlan.cloudJoinSummary"));
    } else if (activationReviewKind === "v2-rs-adoption") {
      renderSummaryLine(t("syncPlan.rsAdoptionSummary"));
    } else if (
      // Ordinary plans only: the note states the confirm boundary and decision-row timing.
      hasDecisionRows
    ) {
      panel.createDiv("setting-item-description").setText(
        `${t("syncPlan.confirmBoundarySummary")}${oneWaySuffix}`,
      );
    } else if (oneWayNote) {
      // 无流程句时由单向告知句自占槽位：这一屏对“有多少本机内容不会上传”不能失声。
      panel.createDiv("setting-item-description").setText(oneWayNote);
    }

    // 范围入口按**审阅类型**判断，不跟着说明句的分支走：改完范围后计划会被
    // 重新生成，同一个说明槽位改说「同步计划已更新」——若按钮挂在流程句分支
    // 里，用户调整一次之后按钮就消失，没法再调第二次。审阅类型在重算期间不变，
    // 因此这条入口在两屏里都在。
    if (
      activationReviewKind === "v2-first-sync"
      || activationReviewKind === "v2-cloud-join"
    ) {
      renderAdjustScopeAction();
    }

    // 明细缺失时不再补一行纯计数（2026-12-02 用户拍板删除）：那行只会在
    // 明细恢复失败的屏上出现，而该屏确认早已禁用、数字拿不了也动不了，属
    // 「不靠旧计数猜测动作」的反面。恢复成功的路径由 `shouldAutoRebuildPlanReview`
    // 自动重算接管；仍失败时这一屏留给「暂时无法显示同步计划明细。」与顶部
    // 「恢复计划明细」出口。计数与明细的唯一展示面是下方的分组行尾。

    if (items.length > 0) {
      this.renderPlanGroups(panel, items, conflicts, pendingDeletes);
    } else if (!counts || Object.values(counts).every((count) => count === 0)) {
      panel.createDiv("easy-sync-empty-state").setText(t("syncPlan.noChanges"));
    } else {
      panel.createDiv("easy-sync-empty-state").setText(t("syncPlan.detailsUnavailable"));
    }

  }

  private renderPlanGroups(
    container: HTMLElement,
    items: PlanReviewItem[],
    conflicts: SyncPlanItem[],
    pendingDeletes: SyncPlanItem[],
  ): void {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    const conflictByPath = new Map(conflicts.map((item) => [item.path, item]));
    const deleteByPath = new Map(pendingDeletes.map((item) => [item.path, item]));
    const pluginConflictByPath = new Map<string, {
      pluginId: string;
      items: SyncPlanItem[];
    }>();
    for (const entry of groupBundleConflictReviews(
      conflicts,
      getConfigDir(this.plugin.app.vault),
    )) {
      if (entry.kind !== "bundle") continue;
      for (const item of entry.items) pluginConflictByPath.set(item.path, entry);
    }
    const groups = buildSyncPlanDisplayGroups(items);
    // 成批的待确认删除按区域判定（与待处理区批量删除入口同一条件）：它们默认
    // 收起，出口是那一组行本身或批量入口，不是每行的展开区。本机独有行不在这份
    // 分组里（它们在待处理区），这一屏按"未成批"记账。
    const deleteRowsBatched = isBatchedDeleteSet(
      items
        .filter((item) => item.type === SyncActionType.ConfirmLocalDelete
          && deleteByPath.has(item.path))
        .map((item) => `delete:${item.path}`),
    );
    this.renderedBatchedRows = {
      deleteRowsBatched,
      localOnlyRowsBatched: false,
    };

    for (const group of groups) {
      const rows = buildSyncPlanDisplayRows(
        group.items,
        conflictByPath,
        deleteByPath,
        pluginConflictByPath,
      );
      const body = this.createTreeGroup(
        container,
        t(group.labelKey),
        group.items.length,
        this.resolvePlanGroupOpen(
          group.group,
          rows.some((row) => isDecisionRowKey(row.key)),
        ),
      );
      body.addClass("easy-sync-path-layout");
      const details = body.parentElement as HTMLDetailsElement;
      details.dataset.easySyncPlanGroup = group.group;
      details.addEventListener("toggle", () => {
        this.planGroupExpandedState.set(group.group, details.open);
      });
      // Conflict and delete rows carry their own buttons, so they have to be
      // mounted to be used — and one expanded row is worth several plain ones.
      // They are windowed the same way, with a measured height per row instead
      // of the flat two-height model the read-only groups use.
      const hasInlineDecisions = group.items.some((item) =>
        item.type === SyncActionType.Conflict
        || item.type === SyncActionType.ConfirmLocalDelete);

      const virtualList = body.createDiv("easy-sync-plan-virtual-list");
      let virtualOffsets: number[] | null = null;
      let offsetsRevision = -1;
      let renderedKey = "";
      let renderDepth = 0;
      // 懒算：收起的分组不生成计划，也不做任何 DOM 读取；打开后同一份
      // 计划服务 offsets 与窗口挂载。
      let pathPlan: WindowedPathPlanEntry[] | null = null;
      const resolvePathPlan = (): WindowedPathPlanEntry[] =>
        pathPlan ??= buildWindowedPathPlan(rows.map(planDisplayRowPath));

      const resolveOffsets = (): number[] => {
        if (virtualOffsets && offsetsRevision === this.planRowLayoutRevision) {
          return virtualOffsets;
        }
        if (hasInlineDecisions) {
          const probe = this.measurePlanDecisionRowHeights(body);
          const plan = resolvePathPlan();
          virtualOffsets = buildSyncPlanMeasuredVirtualOffsets(
            rows.map((row, index) => {
              const measured = this.planRowHeights.get(row.key);
              if (measured !== undefined) return measured;
              const base = this.resolvePlanRowOpen(
                row.key,
                this.renderedBatchedRows,
              )
                ? probe.expandedRowHeight
                : probe.collapsedRowHeight;
              return base + (plan[index]?.directoryOwner
                ? probe.directoryHeight
                : 0);
            }),
          );
        } else {
          const probe = this.measurePlanRowHeights(body);
          virtualOffsets = buildSyncPlanVirtualOffsets(
            rows.map((row) => row.item),
            probe.rowHeight,
            probe.reasonRowHeight,
            resolvePathPlan().map((entry) =>
              entry.directoryOwner ? probe.directoryHeight : 0),
          );
        }
        offsetsRevision = this.planRowLayoutRevision;
        return virtualOffsets;
      };

      let renderInlineDecisions: () => void;
      renderInlineDecisions = (): void => {
        if (!details.open) {
          if (renderedKey) virtualList.empty();
          renderedKey = "";
          return;
        }
        // 与待处理窗口同一规则：把正在结算的行钉进窗口，而不是冻结整组。
        // 冻结在整屏重建路径上会把新建的空列表冻住（旧行已随重建消失）。
        const offsets = resolveOffsets();
        const listRect = virtualList.getBoundingClientRect();
        const viewportRect = this.resolvePlanViewportRect();
        const windowState = expandSyncPlanVirtualWindow({
          window: buildSyncPlanVirtualWindow({
            offsets,
            listTop: listRect.top,
            viewportTop: viewportRect.top,
            viewportBottom: viewportRect.bottom,
          }),
          rowKeys: rows.map((row) => row.key),
          pinnedKeys: this.planDecisionRowsInFlight,
          offsets,
        });
        const nextKey = `r:${windowState.ranges
          .map((range) => `${range.start}:${range.end}`)
          .join("|")}`;
        // 与待处理窗口同一规则：行高缓存被清空后窗口键可能不变，早退会把
        // 占位与槽位冻结在估算值上。键未变也要重挂量一次实高。只读组不用
        // 行高缓存（两档探针高度即模型本身），保持原早退。
        const mountedMeasured = !hasInlineDecisions || windowState.ranges
          .flatMap((range) => rows.slice(range.start, range.end))
          .every((row) => this.planRowHeights.has(row.key));
        if (nextKey === renderedKey && mountedMeasured) return;
        renderedKey = nextKey;
        virtualList.empty();
        const mounted = this.mountPlanFlowWindow(
          virtualList,
          windowState.ranges,
          offsets,
        );
        if (mounted.length === 0) return;
        const plan = resolvePathPlan();
        const slots: HTMLElement[] = [];
        const entries: WindowedPathPlanEntry[] = [];
        for (const { range, container } of mounted) {
          for (let index = range.start; index < range.end; index++) {
            const slot = this.createWindowRowSlot(container, rows[index].key);
            this.renderPlanReviewRow(
              slot,
              rows[index],
              conflictByPath,
              deleteByPath,
            );
            slots.push(slot);
            entries.push(plan[index]);
          }
        }
        this.applyWindowedPathPlan(slots, entries);
        // Restore the per-row open state before measuring: a row remounted by a
        // window shift has to answer to the same rule as its first mount.
        this.applyPlanRowExpansionIn(virtualList, this.renderedBatchedRows);
        if (hasInlineDecisions && this.rememberPlanRowHeights(virtualList) && renderDepth === 0) {
          // The estimates only place the first window; as soon as the real
          // heights are known the window has to be resolved against them.
          renderDepth += 1;
          virtualOffsets = null;
          renderInlineDecisions();
          renderDepth -= 1;
          return;
        }
      };
      this.planVirtualRenderers.add(renderInlineDecisions);
      details.addEventListener("toggle", renderInlineDecisions);
      renderInlineDecisions();
    }
  }

  /** Height of one gray-directory line, measured once per list so the offset
   *  estimate can add it to the rows that own a directory. */
  private measureWindowDirectoryHeight(container: HTMLElement): number {
    const probe = container.createDiv(
      "easy-sync-path-directory easy-sync-window-directory",
    );
    probe.setText("Measure/directory/");
    const height = probe.getBoundingClientRect().height;
    probe.remove();
    return height > 0 ? height : 14;
  }

  private measurePlanRowHeights(container: HTMLElement): {
    rowHeight: number;
    reasonRowHeight: number;
    directoryHeight: number;
  } {
    const directoryHeight = this.measureWindowDirectoryHeight(container);
    const probe = container.createDiv(
      "easy-sync-file-row easy-sync-plan-measure-probe",
    );
    const icon = probe.createSpan("easy-sync-file-icon");
    setIcon(icon, "arrow-up");
    probe.createSpan("easy-sync-file-path").setText("measure.md");
    const rowHeight = probe.getBoundingClientRect().height;
    probe.createDiv("easy-sync-file-reason").setText(PLAN_ROW_PROBE_TEXT);
    const reasonRowHeight = probe.getBoundingClientRect().height;
    probe.remove();
    return {
      rowHeight: rowHeight > 0 ? rowHeight : 20,
      reasonRowHeight: reasonRowHeight > 0 ? reasonRowHeight : 42,
      directoryHeight,
    };
  }

  /**
   * Collapsed and expanded heights of a decision row, measured so a window can
   * be placed before any row is mounted. The probe mirrors the conflict row
   * markup — the tallest of the three decision shapes — so the estimate never
   * under-shoots and leaves blank space while the first window settles.
   */
  private measurePlanDecisionRowHeights(container: HTMLElement): {
    collapsedRowHeight: number;
    expandedRowHeight: number;
    directoryHeight: number;
  } {
    const directoryHeight = this.measureWindowDirectoryHeight(container);
    const probe = container.createEl("details", {
      cls: "easy-sync-tree-item easy-sync-plan-decision-probe",
    });
    const summary = probe.createEl("summary", "easy-sync-tree-row");
    this.addCollapseIcon(summary);
    const icon = summary.createSpan("easy-sync-tree-status-icon");
    setIcon(icon, "triangle-alert");
    configureFilePath(
      probe,
      summary.createSpan("easy-sync-tree-path"),
      "measure.md",
      true,
    );
    summary.createSpan("easy-sync-tree-chip").setText(PLAN_ROW_PROBE_TEXT);
    const collapsedRowHeight = probe.getBoundingClientRect().height;
    const body = probe.createDiv("easy-sync-tree-item-body");
    body.createDiv("easy-sync-item-reason").setText(PLAN_ROW_PROBE_TEXT);
    const actions = body.createDiv("easy-sync-item-actions");
    const variants: Array<"" | "accent"> = ["accent", "accent", ""];
    for (const variant of variants) {
      this.createActionChip(actions, "measure", variant, () => undefined);
    }
    probe.open = true;
    const expandedRowHeight = probe.getBoundingClientRect().height;
    probe.remove();
    const collapsed = collapsedRowHeight > 0 ? collapsedRowHeight : 26;
    return {
      collapsedRowHeight: collapsed,
      expandedRowHeight: expandedRowHeight > collapsed
        ? expandedRowHeight
        : collapsed + 62,
      directoryHeight,
    };
  }

  /** 分组头的默认态：含决策项的分组默认展开（决策出口不该藏在两层折叠后
   *  面），纯只读分组默认折叠；用户手势与会话级覆盖都在此之上。 */
  private resolvePlanGroupOpen(
    group: SyncActionGroup,
    hasDecisionRows: boolean,
  ): boolean {
    const remembered = this.planGroupExpandedState.get(group);
    if (remembered !== undefined) return remembered;
    if (this.sessionOverride === "expanded") return true;
    if (this.sessionOverride === "collapsed") return false;
    return hasDecisionRows;
  }

  /** 决策行开合的解析顺序：行级手势 > 会话级覆盖 > 类别默认。key 是行身份；
   *  类别默认里依赖区域事实的两类（成批的待确认删除、成批的本机独有条目）
   *  由 `batchedRows` 带进来。 */
  private resolvePlanRowOpen(
    rowKey: string,
    batchedRows: {
      deleteRowsBatched: boolean;
      localOnlyRowsBatched: boolean;
    },
  ): boolean {
    const remembered = this.planRowExpandedState.get(rowKey);
    if (remembered !== undefined) return remembered;
    if (this.sessionOverride === "expanded") return true;
    if (this.sessionOverride === "collapsed") return false;
    return resolveDecisionRowDefaultOpen(rowKey, batchedRows);
  }

  /** Re-apply the remembered open state to every mounted decision row. */
  private applyPlanRowExpansion(): void {
    this.applyPlanRowExpansionIn(this.contentEl, this.renderedBatchedRows);
  }

  /**
   * The same rule, scoped to one subtree. A window shift remounts rows, so the
   * mount has to restore their state before any height is measured — otherwise
   * a scrolled-in row comes back collapsed while the offset model still holds
   * its expanded height.
   */
  private applyPlanRowExpansionIn(
    root: ParentNode,
    batchedRows: {
      deleteRowsBatched: boolean;
      localOnlyRowsBatched: boolean;
    },
  ): void {
    const rows = root.querySelectorAll<HTMLElement>("[data-easy-sync-plan-row]");
    for (const row of Array.from(rows)) {
      const key = row.dataset.easySyncPlanRow;
      if (!key || typeof (row as HTMLDetailsElement).open !== "boolean") continue;
      (row as HTMLDetailsElement).open = this.resolvePlanRowOpen(key, batchedRows);
    }
  }

  /** A virtualized row's measurement unit: the optional gray-directory line
   *  plus the row itself. The slot carries the row key, so the height cache
   *  keeps keying by row identity while the directory line is inside the
   *  measured box instead of being an unaccounted sibling. */
  private createWindowRowSlot(container: HTMLElement, key: string): HTMLElement {
    const slot = container.createDiv("easy-sync-plan-row-slot");
    slot.dataset.easySyncPlanSlot = key;
    return slot;
  }

  private resolveWindowRowPathElement(slot: ParentNode): HTMLElement | null {
    return slot.querySelector<HTMLElement>(".easy-sync-adaptive-path")
      ?? slot.querySelector<HTMLElement>(".easy-sync-tree-path")
      ?? slot.querySelector<HTMLElement>(".easy-sync-file-path");
  }

  /**
   * Apply the data-level path plan to the mounted slots.
   *
   * Writes are split into passes (create all directory elements, read all
   * widths, then write text) so a window of ~20 rows costs one layout read per
   * row instead of an interleaved read/write per row. Text fitting never
   * changes a row's height, so the offsets built from the plan stay valid.
   */
  private applyWindowedPathPlan(
    slots: readonly HTMLElement[],
    plan: readonly WindowedPathPlanEntry[],
  ): void {
    if (slots.length === 0) return;
    // Pass 1 (writes): create every directory element first.
    const created: Array<{
      dir: HTMLElement;
      slot: HTMLElement;
      directory: string;
    }> = [];
    for (let index = 0; index < slots.length; index++) {
      const entry = plan[index];
      if (!entry?.directory || !entry.directoryOwner) continue;
      const slot = slots[index];
      const dir = slot.createDiv(
        "easy-sync-path-directory easy-sync-window-directory",
      );
      slot.insertBefore(dir, slot.firstChild);
      dir.setAttribute("aria-hidden", "true");
      dir.dataset.easySyncFullDirectory = entry.directory;
      created.push({ dir, slot, directory: entry.directory });
    }
    // Pass 2 (reads): geometry for every created directory, with no writes in
    // between, so the browser does not recalculate layout for each row.
    const measured = created.map(({ dir, slot, directory }) => {
      const pathEl = this.resolveWindowRowPathElement(slot);
      const dirRect = dir.getBoundingClientRect();
      const pathLeft = pathEl
        ? pathEl.getBoundingClientRect().left
        : dirRect.left;
      const indent = Math.max(0, Math.round(pathLeft - dirRect.left));
      const width = Math.max(0, dir.clientWidth - indent - 4);
      return {
        dir,
        directory,
        indent,
        width,
        font: this.resolveAdaptivePathFont(dir),
      };
    });
    // Pass 3 (text fitting; the monospace fast path does no layout).
    const fittedTexts = measured.map((fit) =>
      this.fitAdaptiveDirectoryText(
        fit.directory,
        fit.width,
        fit.font?.key ?? "",
        (text) => this.measureAdaptiveDirectoryText(fit.dir, fit.font, text),
      ));
    // Pass 4 (writes): indent, fitted directory text, then the main-line text.
    for (let index = 0; index < measured.length; index++) {
      const fit = measured[index];
      if (fit.indent > 0) {
        fit.dir.style.setProperty(
          "--easy-sync-path-directory-indent",
          `${fit.indent}px`,
        );
      }
      const text = fittedTexts[index];
      if (fit.dir.textContent !== text) fit.dir.setText(text);
    }
    for (let index = 0; index < slots.length; index++) {
      const entry = plan[index];
      if (!entry?.displayPath) continue;
      const pathEl = this.resolveWindowRowPathElement(slots[index]);
      if (pathEl) pathEl.setText(entry.displayPath);
    }
  }

  /** Re-fit mounted directory text after a width or font change. Text-only:
   *  it never changes a row's height, so the scroll offset model stays valid
   *  and the window does not need to re-mount on every resize frame. */
  private refreshWindowedPathDirectories(): void {
    const dirs = this.contentEl.querySelectorAll<HTMLElement>(
      ".easy-sync-plan-row-slot > .easy-sync-path-directory",
    );
    const fits: Array<{ dir: HTMLElement; indent: number; text: string }> = [];
    for (const dir of Array.from(dirs)) {
      const directory = dir.dataset.easySyncFullDirectory;
      const slot = dir.parentElement;
      if (!directory || !slot) continue;
      const pathEl = this.resolveWindowRowPathElement(slot);
      const dirRect = dir.getBoundingClientRect();
      const pathLeft = pathEl
        ? pathEl.getBoundingClientRect().left
        : dirRect.left;
      const indent = Math.max(0, Math.round(pathLeft - dirRect.left));
      const width = Math.max(0, dir.clientWidth - indent - 4);
      const font = this.resolveAdaptivePathFont(dir);
      const text = this.fitAdaptiveDirectoryText(
        directory,
        width,
        font?.key ?? "",
        (candidate) => this.measureAdaptiveDirectoryText(dir, font, candidate),
      );
      fits.push({ dir, indent, text });
    }
    for (const fit of fits) {
      if (fit.indent > 0) {
        fit.dir.style.setProperty(
          "--easy-sync-path-directory-indent",
          `${fit.indent}px`,
        );
      }
      if (fit.dir.textContent !== fit.text) fit.dir.setText(fit.text);
    }
  }

  /**
   * Record the user's choice for one decision row. The row is about to
   * re-flow, so its cached height no longer applies.
   */
  private rememberPlanRowExpansion(key: string, open: boolean): void {
    this.planRowExpandedState.set(key, open);
    this.planRowHeights.delete(key);
    this.planRowLayoutRevision += 1;
    this.schedulePlanViewportRender();
  }

  /** Measure the mounted rows and report whether any height changed. */
  private rememberPlanRowHeights(container: HTMLElement): boolean {
    // The slot is the measured box: it contains the optional gray-directory
    // line and the row. Measuring the row alone would leave the directory
    // line outside the scroll offset model.
    const slots = container.querySelectorAll<HTMLElement>(
      "[data-easy-sync-plan-slot]",
    );
    let changed = false;
    for (const slot of Array.from(slots)) {
      const key = slot.dataset.easySyncPlanSlot;
      if (!key) continue;
      const height = slot.getBoundingClientRect().height;
      if (height <= 0 || this.planRowHeights.get(key) === height) continue;
      this.planRowHeights.set(key, height);
      changed = true;
    }
    return changed;
  }

  private resolvePlanViewportRect(): { top: number; bottom: number } {
    const content = this.contentEl.querySelector<HTMLElement>(
      ".easy-sync-view-content",
    );
    const leaf = this.contentEl.closest<HTMLElement>(".workspace-leaf-content");
    const candidate = content
      && content.clientHeight > 0
      && content.scrollHeight > content.clientHeight
      ? content
      : leaf ?? this.contentEl;
    const rect = candidate.getBoundingClientRect();
    const viewportHeight = this.contentEl.ownerDocument.defaultView?.innerHeight
      ?? rect.bottom;
    return {
      top: Math.max(0, rect.top),
      bottom: Math.min(viewportHeight, rect.bottom),
    };
  }

  private renderPlanReviewRow(
    container: HTMLElement,
    row: SyncPlanDisplayRow,
    conflictByPath: ReadonlyMap<string, SyncPlanItem>,
    deleteByPath: ReadonlyMap<string, SyncPlanItem>,
  ): void {
    const { item, pluginConflict } = row;
    if (pluginConflict) {
      this.renderBundleConflictItem(container, pluginConflict, row.key);
      return;
    }
    if (item.type === SyncActionType.Conflict && conflictByPath.has(item.path)) {
      this.renderConflictItem(container, conflictByPath.get(item.path)!, row.key);
      return;
    }
    if (item.type === SyncActionType.ConfirmLocalDelete && deleteByPath.has(item.path)) {
      this.renderDeleteItem(container, deleteByPath.get(item.path)!, row.key);
      return;
    }
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    const action = resolveSyncActionPresentation(item.type);
    const rowEl = container.createDiv("easy-sync-file-row");
    rowEl.dataset.easySyncPlanRow = row.key;
    const icon = rowEl.createSpan("easy-sync-file-icon");
    setIcon(icon, action.icon);
    const pathEl = rowEl.createSpan("easy-sync-file-path");
    configureFilePath(rowEl, pathEl, item.path, true);
    if (item.reason) {
      rowEl.createDiv("easy-sync-file-reason").setText(t(item.reason));
    }
  }

  private renderConflictItem(
    container: HTMLElement,
    item: SyncPlanItem,
    rowKey?: string,
    options: { showKeepActions?: boolean } = {},
  ): void {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    const details = container.createEl("details", "easy-sync-tree-item");
    if (rowKey) details.dataset.easySyncPlanRow = rowKey;
    const summary = details.createEl("summary", "easy-sync-tree-row");
    this.addCollapseIcon(summary);
    const icon = summary.createSpan("easy-sync-tree-status-icon");
    setIcon(icon, "triangle-alert");
    const pathEl = summary.createSpan("easy-sync-tree-path");
    configureFilePath(details, pathEl, item.path, true);
    summary.createSpan("easy-sync-tree-chip").setText(t("syncView.fileStatus.conflict"));
    const body = details.createDiv("easy-sync-tree-item-body");
    body.createDiv("easy-sync-item-reason").setText(
      item.reason ? t(item.reason) : t("syncView.conflict.defaultReason"),
    );
    if (item.local || item.remote) {
      if (item.local) {
        body.createDiv("easy-sync-conflict-meta").setText(
          t("syncView.conflict.metaLine", {
            label: t("conflictDetail.localLabel"),
            time: item.local.mtime
              ? formatUserDateTimeFull(item.local.mtime, this.plugin.i18n.language)
              : "-",
            size: item.local.size != null ? formatFileSize(item.local.size) : "-",
          }),
        );
      }
      if (item.remote) {
        body.createDiv("easy-sync-conflict-meta").setText(
          t("syncView.conflict.metaLine", {
            label: t("conflictDetail.remoteLabel"),
            time: item.remote.mtime
              ? formatUserDateTimeFull(item.remote.mtime, this.plugin.i18n.language)
              : "-",
            size: item.remote.size != null ? formatFileSize(item.remote.size) : "-",
          }),
        );
      }
    }
    const actions = body.createDiv("easy-sync-item-actions");
    const sideActions = resolveConflictActionPresentation({ hasLocal: Boolean(item.local), hasRemote: Boolean(item.remote) });
    if (options.showKeepActions !== false) {
      this.createActionChip(actions, t(sideActions.keepLocal.labelKey), sideActions.keepLocal.chipTone, () => {
        void this.runItemAction(actions, () => this.plugin.resolveConflictKeepLocal(item.path));
      });
      this.createActionChip(actions, t(sideActions.keepRemote.labelKey), sideActions.keepRemote.chipTone, () => {
        void this.runItemAction(actions, () => this.plugin.resolveConflictKeepRemote(item.path));
      });
    }
    this.createActionChip(actions, t("syncView.conflict.viewDetail"), "", () => {
      const modal = new ConflictDetailModal(
        this.plugin,
        item,
        (timestamp) => formatUserDateTimeFull(timestamp, this.plugin.i18n.language),
      );
      modal.setOnResolved(() => {
        this.plugin.updateStatusBar();
        this.render();
      });
      modal.open();
    });
  }

  /**
   * 冲突批量处置行：≥2 条可批量的普通文件冲突时出现在冲突族顶部。两个方向都先
   * 过确认弹框；插件目录整棵与 Obsidian 受管设置不在这一行覆盖范围内，逐条行
   * 保持原出口。批量在飞时按方向恢复加载态，避免侧栏整屏重建后按钮又变可点。
   */
  private renderBatchConflictRow(
    container: HTMLElement,
    conflicts: readonly SyncPlanItem[],
    excludedCount: number,
  ): void {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    const rowEl = container.createDiv();
    rowEl.dataset.easySyncPlanRow = "batch-conflict";
    rowEl.createDiv("easy-sync-item-reason").setText(
      t("syncView.conflict.batchNote", { count: conflicts.length }),
    );
    if (excludedCount > 0) {
      rowEl.createDiv("easy-sync-item-reason").setText(
        t("syncView.conflict.batchExcludedNote", { count: excludedCount }),
      );
    }
    const actions = rowEl.createDiv(
      "easy-sync-plan-execute easy-sync-local-only-batch-actions",
    );
    const paths = conflicts.map((item) => item.path);
    const batchState = this.plugin.conflictBatchState;
    // 入口两颗按钮同色（中性）：批量行只是对等入口，危险色留给确认弹框。
    const keepLocalButton = new ButtonComponent(actions);
    keepLocalButton
      .setButtonText(t("syncView.conflict.batchKeepLocal"))
      .onClick(() => {
        void this.runItemAction(actions, async () => {
          const confirmed = await new ConfirmModal(
            this.plugin.app,
            t("syncView.conflict.batchKeepLocalTitle", {
              count: paths.length,
            }),
            t("syncView.conflict.batchKeepLocal"),
            t("confirm.cancel"),
            {
              steps: [
                t("syncView.conflict.batchKeepLocalStep.cloudOnly"),
                t("syncView.conflict.batchKeepLocalStep.localOnly"),
                t("syncView.conflict.batchKeepLocalStep.both"),
              ],
              // Batch keep-local deletes files that exist only in the cloud.
              danger: "destroy",
            },
          ).awaitConfirm();
          if (!confirmed) return;
          keepLocalButton.buttonEl.addClass("mod-loading");
          keepLocalButton.setDisabled(true);
          await this.plugin.resolveConflictsKeepLocal(paths);
        });
      });
    const keepRemoteButton = new ButtonComponent(actions);
    keepRemoteButton
      .setButtonText(t("syncView.conflict.batchKeepRemote"))
      .onClick(() => {
        void this.runItemAction(actions, async () => {
          const confirmed = await new ConfirmModal(
            this.plugin.app,
            t("syncView.conflict.batchKeepRemoteTitle", {
              count: paths.length,
            }),
            t("syncView.conflict.batchKeepRemote"),
            t("confirm.cancel"),
            {
              steps: [
                t("syncView.conflict.batchKeepRemoteStep.localOnly"),
                t("syncView.conflict.batchKeepRemoteStep.cloudOnly"),
                t("syncView.conflict.batchKeepRemoteStep.both"),
              ],
              // Batch keep-remote deletes files that exist only locally.
              danger: "destroy",
            },
          ).awaitConfirm();
          if (!confirmed) return;
          keepRemoteButton.buttonEl.addClass("mod-loading");
          keepRemoteButton.setDisabled(true);
          await this.plugin.resolveConflictsKeepRemote(paths);
        });
      });
    // 重挂恢复加载态：批量在飞时侧栏可能因进度整屏重建；按方向恢复旋转与禁用。
    if (batchState === "local") {
      keepLocalButton.buttonEl.addClass("mod-loading");
      keepLocalButton.setDisabled(true);
      keepRemoteButton.setDisabled(true);
    } else if (batchState === "remote") {
      keepRemoteButton.buttonEl.addClass("mod-loading");
      keepRemoteButton.setDisabled(true);
      keepLocalButton.setDisabled(true);
    }
  }

  private renderBundleConflictItem(
    container: HTMLElement,
    bundle: { pluginId: string; items: readonly SyncPlanItem[] },
    rowKey?: string,
  ): void {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    // EasySync's own three files reuse this one-row shape so the user sees
    // what the config paths are, but without the bundle review modal: that
    // chain is community-plugin owned and refuses this plugin's directory.
    // The members keep their existing per-file choices underneath.
    const ownBundle = bundle.pluginId === "easy-sync";
    const details = container.createEl("details", "easy-sync-tree-item");
    if (rowKey) details.dataset.easySyncPlanRow = rowKey;
    const summary = details.createEl("summary", "easy-sync-tree-row");
    this.addCollapseIcon(summary);
    const icon = summary.createSpan("easy-sync-tree-status-icon");
    setIcon(icon, "blocks");
    summary.createSpan("easy-sync-tree-path").setText(
      ownBundle ? t("syncView.selfBundleReview.title") : bundle.pluginId,
    );
    summary.createSpan("easy-sync-tree-chip").setText(
      t("syncView.fileStatus.conflict"),
    );
    const body = details.createDiv("easy-sync-tree-item-body");
    body.createDiv("easy-sync-item-reason").setText(
      t(
        ownBundle
          ? "syncView.selfBundleReview.conflictSummary"
          : "syncView.pluginBundleReview.conflictSummary",
        { count: bundle.items.length },
      ),
    );
    if (ownBundle) {
      body.createDiv("easy-sync-item-reason").setText(
        t("syncView.selfBundleReview.unorderedHint"),
      );
      const actions = body.createDiv("easy-sync-item-actions");
      const paths = bundle.items.map((item) => item.path);
      this.createActionChip(
        actions,
        t("syncView.selfBundleReview.keepLocalAll"),
        "accent",
        () => {
          void this.runItemAction(
            actions,
            () => this.plugin.resolveConflictsKeepLocal(paths),
          );
        },
      );
      this.createActionChip(
        actions,
        t("syncView.selfBundleReview.keepRemoteAll"),
        "accent",
        () => {
          void this.runItemAction(
            actions,
            () => this.plugin.resolveConflictsKeepRemote(paths),
          );
        },
      );
      for (const item of bundle.items) {
        this.renderConflictItem(body, item, `conflict:${item.path}`, {
          showKeepActions: false,
        });
      }
      return;
    }
    const actions = body.createDiv("easy-sync-item-actions");
    this.createActionChip(
      actions,
      t("syncView.pluginBundleReview.open"),
      "accent",
      () => {
        void this.openCommunityPluginBundleReview(bundle.pluginId);
      },
    );
  }

  /**
   * One pending new-plugin / reappeared-plugin decision row (slice 2). It uses
   * the same collapsible tree-item shape as the other pending rows (details +
   * collapse icon + summary chips + expandable body with action chips), so the
   * sidebar keeps one consistent format (2026-09-09 用户反馈：原扁平行与其
   * 它行格式对不上). The two chips execute directly — no expand step, no
   * confirmation dialog. The desktop-only marker only appears on desktop;
   * mobile never receives those bundles.
   */
  private renderAdoptionItem(
    container: HTMLElement,
    row: CommunityPluginAdoptionRow,
    rowKey?: string,
  ): void {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    const details = container.createEl("details", "easy-sync-tree-item");
    if (rowKey) details.dataset.easySyncPlanRow = rowKey;
    const summary = details.createEl("summary", "easy-sync-tree-row");
    this.addCollapseIcon(summary);
    const icon = summary.createSpan("easy-sync-tree-status-icon");
    setIcon(icon, "blocks");
    const nameEl = summary.createSpan("easy-sync-tree-path");
    nameEl.setText(row.displayName);
    nameEl.setAttribute("aria-label", row.displayName);
    setTooltip(nameEl, row.displayName);
    summary.createSpan("easy-sync-tree-chip").setText(
      t("syncView.adoption.chip"),
    );
    if (row.desktopOnly) {
      summary.createSpan("easy-sync-tree-chip").setText(
        t("syncView.adoption.desktopOnly"),
      );
    }
    const body = details.createDiv("easy-sync-tree-item-body");
    body.createDiv("easy-sync-item-reason").setText(
      t("syncView.adoption.reason"),
    );
    const actions = body.createDiv("easy-sync-item-actions");
    this.createActionChip(
      actions,
      t("syncView.adoption.download"),
      "accent",
      () => {
        void this.runItemAction(
          actions,
          () => this.plugin.downloadCommunityPluginAdoption(row.pluginId),
        );
      },
    );
    this.createActionChip(actions, t("syncView.adoption.skip"), "", () => {
      void this.runItemAction(
        actions,
        () => this.plugin.skipCommunityPluginAdoption(row.pluginId),
      );
    });
  }

  private renderDeleteItem(
    container: HTMLElement,
    item: SyncPlanItem,
    rowKey?: string,
  ): void {
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    const details = container.createEl("details", "easy-sync-tree-item");
    if (rowKey) details.dataset.easySyncPlanRow = rowKey;
    const summary = details.createEl("summary", "easy-sync-tree-row");
    this.addCollapseIcon(summary);
    const icon = summary.createSpan("easy-sync-tree-status-icon");
    setIcon(icon, "trash-2");
    const pathEl = summary.createSpan("easy-sync-tree-path");
    configureFilePath(details, pathEl, item.path, true);
    summary.createSpan("easy-sync-tree-chip").setText(
      t("syncView.fileStatus.pendingConfirmation"),
    );

    const body = details.createDiv("easy-sync-tree-item-body");
    body.createDiv("easy-sync-item-reason").setText(t("syncView.delete.reason"));
    const actions = body.createDiv("easy-sync-item-actions");
    this.createActionChip(actions, t("syncView.delete.confirm"), "warning", () => {
      void this.runItemAction(actions, () => this.plugin.confirmRemoteDelete(item.path));
    });
    this.createActionChip(actions, t("syncView.delete.reject"), "", () => {
      void this.runItemAction(actions, () => this.plugin.rejectRemoteDelete(item.path));
    });
    this.renderOpenFileChip(actions, item.path);
  }

  private createSection(container: HTMLElement, title: string): HTMLElement {
    const section = container.createDiv("easy-sync-section");
    section.createEl("h4", { cls: "easy-sync-section-title", text: title });
    return section.createDiv("easy-sync-section-body easy-sync-section-content");
  }

  private createTreeGroup(
    container: HTMLElement,
    title: string,
    count: number,
    open: boolean,
  ): HTMLElement {
    const details = container.createEl("details", "easy-sync-tree-item");
    details.open = open;
    const summary = details.createEl("summary", "easy-sync-tree-row");
    this.addCollapseIcon(summary);
    summary.createSpan("easy-sync-tree-label").setText(title);
    summary.createSpan("easy-sync-tree-count").setText(String(count));
    return details.createDiv("easy-sync-tree-group-body");
  }

  private addCollapseIcon(container: HTMLElement): void {
    const icon = container.createSpan("easy-sync-collapse-icon");
    setIcon(icon, "chevron-right");
  }

  private createActionChip(
    container: HTMLElement,
    text: string,
    variant: "" | "accent" | "warning",
    onClick: () => void,
  ): HTMLButtonElement {
    const chip = container.createEl("button", {
      cls: `easy-sync-action-chip${variant ? ` is-${variant}` : ""}`,
      attr: { type: "button" },
      text,
    });
    chip.addEventListener("click", onClick);
    return chip;
  }

  /**
   * 问题行、本机独有行与待确认删除行共用的只读打开动作：此路径当前是
   * 本机的 TFile 才追加中性 chip；文件夹或文件已缺失时不渲染。点击只交
   * 给宿主打开，不结算、不写决定也不入列。
   */
  private renderOpenFileChip(actions: HTMLElement, path: string): void {
    const localFile = this.plugin.app.vault.getAbstractFileByPath(path);
    if (!(localFile instanceof TFile)) return;
    const t = this.plugin.i18n.t.bind(this.plugin.i18n);
    this.createActionChip(actions, t("syncView.issues.openFile"), "", () => {
      void this.plugin.app.workspace.getLeaf(false).openFile(localFile);
    });
  }

  private disableActionButtons(actionsEl: HTMLElement): void {
    for (const button of Array.from(actionsEl.querySelectorAll("button"))) {
      (button).disabled = true;
    }
  }

  private enableActionButtons(actionsEl: HTMLElement): void {
    for (const button of Array.from(actionsEl.querySelectorAll("button"))) {
      // Loading state must never outlive the action that borrowed it: the
      // official spinner is only cleared by a full rebuild otherwise, and a
      // running round only patches the panel's numbers, so a batch confirm
      // refused by the gateway would spin forever (iOS 2026-10-27). This
      // `finally` is the one exit every row action always reaches.
      button.removeClass("mod-loading");
      (button).disabled = false;
    }
  }

  private async runItemAction(
    actionsEl: HTMLElement,
    action: () => Promise<unknown>,
    onFailure?: (error: unknown) => void,
  ): Promise<void> {
    this.disableActionButtons(actionsEl);
    // A windowed decision row is pinned while its action settles: scrolling the
    // window out from under it would take away the row the user is waiting on.
    const rowKey = actionsEl.closest<HTMLElement>("[data-easy-sync-plan-row]")
      ?.dataset.easySyncPlanRow;
    if (rowKey) this.planDecisionRowsInFlight.add(rowKey);
    try {
      await action();
    } catch (error) {
      if (onFailure) {
        // Persisting "keep on this device" is a silent-memory write: without
        // this feedback a failed save became an unhandled rejection and the
        // row simply stayed, looking as if the click was ignored.
        onFailure(error);
        return;
      }
      throw error;
    } finally {
      if (rowKey) this.planDecisionRowsInFlight.delete(rowKey);
      // The row is usually still mounted — the window was frozen — so restore
      // the controls here instead of waiting for a remount that may not come.
      this.enableActionButtons(actionsEl);
      this.plugin.updateStatusBar();
      this.render();
    }
  }
}
