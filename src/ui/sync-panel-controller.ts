/**
 * 同步面板与同步生命周期 Notice 控制器（刀 4 外移）。
 *
 * 承接 `EasySyncPlugin` 里“面板激活／聚焦／渲染目标”和“同步进度/结果
 * Notice”这一窄簇。全部协作者经构造端口注入，端口是活读取闭包：构造时
 * 不读取任何值，`syncExecutor` 的晚绑定与测试后置替换 `noticeCenter`／
 * `i18n`／`progressStore`／`syncView` 都按调用时求值。
 *
 * 装配根保留同名转发壳、`syncView` getter、`shouldSuppressSyncNotice`、
 * `refreshSyncNoticeVisibility`、结果判定与更新提醒方法；本模块不 import
 * `../main`，也不接收插件实例。
 */
import type { App, WorkspaceLeaf } from "obsidian";
import {
  compatCancelAnimationFrame,
  compatClearTimeout,
  compatRequestAnimationFrame,
  type AnimationFrameHandle,
  type TimeoutHandle,
} from "../obsidian-compat";
import type { I18n } from "../i18n/index";
import type { SyncExecutor, SyncResult } from "../sync/sync-executor";
import { isCommunityPluginCloudCleanupProgressActive, SyncProgressStore } from "../sync/sync-progress";
import { SyncActionType, type SyncFileErrorFactV1 } from "../sync/types";
import { NOTICE_PRIORITY, type EasySyncNoticeCenter } from "./notice-center";
import {
  SYNC_PROGRESS_NOTICE_KEY,
  SYNC_RESULT_NOTICE_DURATION_MS,
  createNativeSyncProgressNoticeMessage,
  createSyncProgressNoticeMessage,
  formatSyncProgressNoticeLabel,
  resolveSyncNoticeOutcome,
  resolveSyncProgressNoticePresentation,
  type SyncNoticeOutcomeKind,
} from "./sync-notice";
import {
  resolveSyncActivityRevealDelay,
  SyncActivityRevealer,
} from "./sync-status-presentation";
import { SYNC_VIEW_TYPE, type EasySyncSyncView } from "./sync-view";

/** 控制器与装配根之间的 11 个端口：7 个活读取面＋4 个注入协作者。 */
export interface SyncPanelControllerPorts {
  getApp(): App;
  getI18n(): Pick<I18n, "t">;
  getNoticeCenter(): Pick<EasySyncNoticeCenter, "show" | "clear" | "activeKey">;
  getProgressStore(): Pick<
    SyncProgressStore,
    | "state"
    | "setByteProgress"
    | "completeCurrentItem"
    | "addCompletedFile"
    | "revertCompletedFile"
  >;
  getSyncExecutor(): Pick<SyncExecutor, "isRunning"> | null;
  getSyncView(): Pick<EasySyncSyncView, "renderProgress"> | null;
  isNoticeSuppressed(): boolean;
  refreshNoticeVisibility(): void;
  isRunCancelled(result: SyncResult): boolean;
  isRunPlanReviewPaused(result: SyncResult): boolean;
  noteSelfSyncBundleUpdate(
    path: string,
    actionType: SyncActionType,
    success: boolean,
  ): void;
}

export class SyncPanelController {
  private syncNoticeFrame: AnimationFrameHandle | null = null;
  private syncNoticeSignature: string | null = null;
  /** One-shot Notice-stage reveal deadline; cleared with the lifecycle notice
   *  and on unload. The sidebar view's 1s interval is not involved here. */
  private syncNoticeRevealTimer: TimeoutHandle | null = null;
  /** Keeps the last stable Notice stage through a short next stage; reset with
   *  the lifecycle notice. */
  private readonly syncNoticeRevealer = new SyncActivityRevealer();

  constructor(private readonly ports: SyncPanelControllerPorts) {}

  private get app(): App {
    return this.ports.getApp();
  }

  private get i18n(): Pick<I18n, "t"> {
    return this.ports.getI18n();
  }

  private get noticeCenter(): Pick<
    EasySyncNoticeCenter,
    "show" | "clear" | "activeKey"
  > {
    return this.ports.getNoticeCenter();
  }

  private get progressStore(): Pick<
    SyncProgressStore,
    | "state"
    | "setByteProgress"
    | "completeCurrentItem"
    | "addCompletedFile"
    | "revertCompletedFile"
  > {
    return this.ports.getProgressStore();
  }

  private get syncExecutor(): Pick<SyncExecutor, "isRunning"> | null {
    return this.ports.getSyncExecutor();
  }

  private get syncView(): Pick<EasySyncSyncView, "renderProgress"> | null {
    return this.ports.getSyncView();
  }

  /** Bound translator for the copied notice builders. */
  private get t() {
    return this.i18n.t.bind(this.i18n);
  }

  // ---- 注入端口的同名包装；方法体因此可逐字保留 ----

  private shouldSuppressSyncNotice(): boolean {
    return this.ports.isNoticeSuppressed();
  }

  private refreshSyncNoticeVisibility(): void {
    this.ports.refreshNoticeVisibility();
  }

  private isCancelled(result: SyncResult): boolean {
    return this.ports.isRunCancelled(result);
  }

  private isPlanReviewPaused(result: SyncResult): boolean {
    return this.ports.isRunPlanReviewPaused(result);
  }

  private trackSelfSyncBundleUpdate(
    path: string,
    actionType: SyncActionType,
    success: boolean,
  ): void {
    this.ports.noteSelfSyncBundleUpdate(path, actionType, success);
  }

  /**
   * The EasySync leaf every plugin-driven refresh targets. A second EasySync
   * leaf can exist (the user splits the view, or a dev opens it directly):
   * picking "the first one" blindly let a hidden, never-opened duplicate
   * swallow every render while the visible panel froze at the moment the
   * duplicate appeared (2026-09-29 实测). Prefer a leaf the host actually
   * shows; fall back to the first when none is shown.
   *
   * 当前适用上限：多个面板同时可见时只驱动其中一个（先发现即用），其余面板
   * 停在上一次渲染。重开触发＝真机反馈「拆分出第二个 EasySync 面板后其中一侧
   * 不再更新」，届时改为对全部叶渲染。
   */
  primarySyncViewLeaf(): WorkspaceLeaf | null {
    const leaves = this.app.workspace.getLeavesOfType(SYNC_VIEW_TYPE);
    if (leaves.length === 0) return null;
    return leaves.find((leaf) => leaf.view.containerEl?.isShown()) ?? leaves[0];
  }

  /** Open the sync detail view in the left sidebar */
  async activateSyncView(): Promise<void> {
    const existing = this.primarySyncViewLeaf();
    if (existing) {
      await this.app.workspace.revealLeaf(existing);
      this.focusSyncPanel(existing);
      this.refreshSyncNoticeVisibility();
      return;
    }
    const leaf = this.app.workspace.getLeftLeaf(false);
    if (!leaf) return;
    await leaf.setViewState({
      type: SYNC_VIEW_TYPE,
      active: true,
    });
    // setViewState only creates the view: with the sidebar collapsed the panel
    // stayed hidden, so a first entry (no leaf yet) looked like a no-op
    // (2026-10-09 宿主实测). revealLeaf is the host's documented way to bring
    // a sidebar leaf forward — "If the leaf is in a sidebar, the sidebar will
    // be uncollapsed" (obsidian.d.ts, @since 1.7.2).
    await this.app.workspace.revealLeaf(leaf);
    this.focusSyncPanel(leaf);
    this.refreshSyncNoticeVisibility();
  }

  /**
   * 「打开同步面板」的强聚焦（2026-11-10 用户反馈：桌面端点入口像没反应）。
   *
   * 只 revealLeaf 时侧栏虽已展开，但该 leaf 不是活动叶、容器也没拿到焦点；桌面
   * 设置面又是独立窗口，用户看不到变化。按 OpenPlug 的现役写法成对调用：
   * `revealLeaf`（展开侧栏／选中 tab）＋ `setActiveLeaf(leaf, { focus: true })`
   * （设为活动叶并聚焦容器）。移动端由 openSyncPanelFromSettings() 关闭设置面，
   * 同样无害。
   */
  private focusSyncPanel(leaf: WorkspaceLeaf): void {
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
  }

  private clearSyncNoticeRevealTimer(): void {
    if (this.syncNoticeRevealTimer !== null) {
      compatClearTimeout(this.syncNoticeRevealTimer);
      this.syncNoticeRevealTimer = null;
    }
  }

  clearSyncLifecycleNotice(): void {
    this.clearSyncNoticeRevealTimer();
    this.syncNoticeRevealer.reset();
    const activeKey = this.noticeCenter.activeKey;
    this.noticeCenter.clear(SYNC_PROGRESS_NOTICE_KEY);
    if (activeKey?.startsWith("sync-result:")) this.noticeCenter.clear(activeKey);
  }

  /**
   * 装配根保留的 refreshSyncNoticeVisibility 在“侧栏已显示面板”分支要丢签名
   * 并清 Notice；这里承接该分支，避免把私有字段重新暴露给根。
   */
  clearSuppressedSyncNotice(): void {
    this.syncNoticeSignature = null;
    this.clearSyncLifecycleNotice();
  }

  beginSyncNotice(): void {
    compatCancelAnimationFrame(this.syncNoticeFrame);
    this.syncNoticeFrame = null;
    this.clearSyncLifecycleNotice();
    if (this.shouldSuppressSyncNotice()) {
      this.syncNoticeSignature = null;
      return;
    }
    const recovering =
      this.progressStore.state.activityKind === "mutationRecovery";
    const label = this.i18n.t(
      recovering
        ? "progress.recoveringOperations"
        : "notice.sync.start",
    );
    this.syncNoticeSignature = `start:${label}`;
    this.noticeCenter.show({
      key: SYNC_PROGRESS_NOTICE_KEY,
      message: (native) => native
        ? createNativeSyncProgressNoticeMessage(label, 0, false)
        : createSyncProgressNoticeMessage(label, 0, false, false),
      priority: NOTICE_PRIORITY.progress,
      durationMs: 0,
      className: "easy-sync-notice-progress",
      resumable: true,
      category: "ambient",
    });
  }

  scheduleSyncNoticeUpdate(): void {
    if (this.syncNoticeFrame !== null) return;
    this.syncNoticeFrame = compatRequestAnimationFrame(() => {
      this.syncNoticeFrame = null;
      if (
        this.syncExecutor?.isRunning
        || isCommunityPluginCloudCleanupProgressActive(this.progressStore.state)
      ) {
        this.renderSyncNoticeProgress();
      } else if (
        this.progressStore.state.activityKind === "communityPluginCleanup"
      ) {
        this.syncNoticeSignature = null;
        this.noticeCenter.clear(SYNC_PROGRESS_NOTICE_KEY);
      }
    });
  }

  /** Keep the shared progress Notice in step with the cloud-cleanup activity.
   *  Called synchronously from progress notifications (including the finish
   *  callback) so a finished cleanup clears the progress Notice before the
   *  caller shows its result Notice. */
  handleCommunityPluginCloudCleanupProgress(): void {
    const state = this.progressStore.state;
    if (state.activityKind !== "communityPluginCleanup") return;
    if (isCommunityPluginCloudCleanupProgressActive(state)) {
      this.scheduleSyncNoticeUpdate();
      return;
    }
    this.syncNoticeSignature = null;
    this.noticeCenter.clear(SYNC_PROGRESS_NOTICE_KEY);
  }

  renderSyncNoticeProgress(): void {
    this.clearSyncNoticeRevealTimer();
    if (this.shouldSuppressSyncNotice()) {
      this.syncNoticeSignature = null;
      this.clearSyncLifecycleNotice();
      return;
    }
    const progress = this.progressStore.state;
    const now = Date.now();
    const reveal = this.syncNoticeRevealer.resolve(progress, now);
    const presentation = resolveSyncProgressNoticePresentation(
      progress,
      now,
      reveal.presentation,
    );
    const t = this.t;
    const label = formatSyncProgressNoticeLabel(presentation, t);
    const signature = [
      presentation.kind,
      presentation.activity.kind,
      label,
      presentation.percent,
      presentation.determinate,
      presentation.showProgressBar,
    ].join(":");
    if (signature !== this.syncNoticeSignature) {
      this.syncNoticeSignature = signature;
      this.noticeCenter.show({
        key: SYNC_PROGRESS_NOTICE_KEY,
        message: (native) => native
          ? createNativeSyncProgressNoticeMessage(
              label,
              presentation.percent,
              presentation.showProgressBar,
            )
          : createSyncProgressNoticeMessage(
              label,
              presentation.percent,
              presentation.determinate,
              presentation.showProgressBar,
            ),
        priority: NOTICE_PRIORITY.progress,
        durationMs: 0,
        className: "easy-sync-notice-progress",
        resumable: true,
        category: "ambient",
      });
    }
    // The Notice has no 1s tick of its own. A stage that is still inside its
    // readable window schedules one delayed re-render; counts, actions and
    // cancellation are already immediate and never wait here.
    if (
      (
        this.syncExecutor?.isRunning
        || isCommunityPluginCloudCleanupProgressActive(progress)
      )
      && presentation.kind === "stage"
    ) {
      const delay = resolveSyncActivityRevealDelay(progress, now);
      if (delay > 0) {
        this.syncNoticeRevealTimer = window.setTimeout(() => {
          this.syncNoticeRevealTimer = null;
          this.scheduleSyncNoticeUpdate();
        }, delay + 16);
      }
    }
  }

  finishSyncNotice(result: SyncResult): void {
    compatCancelAnimationFrame(this.syncNoticeFrame);
    this.syncNoticeFrame = null;
    this.syncNoticeSignature = null;
    const suppressNotice = this.shouldSuppressSyncNotice();
    this.clearSyncLifecycleNotice();

    const outcome = resolveSyncNoticeOutcome(result, {
      pausedForReview: this.isPlanReviewPaused(result),
      cancelled: this.isCancelled(result),
    }, this.progressStore.state.completedFiles);
    if (
      !outcome
      || suppressNotice
    ) return;

    const messageKeys: Record<SyncNoticeOutcomeKind, string> = {
      completed: "notice.sync.completed",
      conflicts: "notice.sync.conflicts",
      remoteDeletes: "notice.sync.remoteDeletes",
      mixedPending: "notice.sync.mixedPending",
      review: "notice.sync.review",
      cancelled: "notice.sync.cancelled",
      paused: "result.v2RemoteRepositoryMissing",
      failed: "notice.sync.failed",
      authExpired: "notice.sync.authExpired",
    };
    const priorities: Record<SyncNoticeOutcomeKind, number> = {
      completed: NOTICE_PRIORITY.info,
      conflicts: NOTICE_PRIORITY.attention,
      remoteDeletes: NOTICE_PRIORITY.attention,
      mixedPending: NOTICE_PRIORITY.attention,
      review: NOTICE_PRIORITY.attention,
      cancelled: NOTICE_PRIORITY.action,
      paused: NOTICE_PRIORITY.attention,
      failed: NOTICE_PRIORITY.failure,
      authExpired: NOTICE_PRIORITY.critical,
    };
    // Direction 3 (user decision 2026-09-02): automatic sync proceeds when
    // the threshold gate would otherwise pause a large plan; show the
    // one-line summary instead of the durable review flow.
    // 2026-09-15 copy-reduction round R-7: when the run completed, the summary
    // alone replaces the completed notice — the previous double-show made the
    // completed notice flash and get replaced downstream. Non-completed
    // outcomes keep both notices (the outcome carries the real news).
    const thresholdSkippedInAuto =
      result.runFacts?.thresholdSkippedInAuto === true;
    if (!thresholdSkippedInAuto || outcome.kind !== "completed") {
      this.noticeCenter.show({
        key: `sync-result:${outcome.kind}`,
        message: outcome.message ?? this.i18n.t(
          messageKeys[outcome.kind],
          {
            count: outcome.count,
            remoteDeletes: outcome.remoteDeletes ?? 0,
          },
        ),
        priority: priorities[outcome.kind],
        durationMs: SYNC_RESULT_NOTICE_DURATION_MS,
        className: "easy-sync-notice-result",
        category: outcome.kind === "authExpired" ? "safety" : "ambient",
      });
    }

    if (thresholdSkippedInAuto) {
      this.noticeCenter.show({
        key: "sync-result:threshold-skipped-auto",
        message: this.i18n.t("notice.sync.thresholdSkippedInAuto"),
        priority: NOTICE_PRIORITY.info,
        durationMs: SYNC_RESULT_NOTICE_DURATION_MS,
        className: "easy-sync-notice-result",
        category: "ambient",
      });
    }
  }

  /** Forward progress from executor to the store for sync-view display.
   *  Phase and progress are set directly by the executor on the store;
   *  this callback only triggers UI refresh. */
  handleProgress(_current: number, _total: number, _currentFile: string): void {
    // Store already updated by SyncExecutor — just refresh UI
    this.scheduleSyncNoticeUpdate();
  }

  /** Track byte-level progress for the current file download */
  handleFileProgress(downloaded: number, total: number): void {
    this.progressStore?.setByteProgress(downloaded, total);
    // 每个字节块都会到这里：只走轻量数字补丁（同一帧内合并），整屏重建由
    // 状态回调负责。
    this.syncView?.renderProgress();
    this.scheduleSyncNoticeUpdate();
  }

  /** Track a completed file in the progress store */
  handleFileComplete(
    path: string,
    actionType: SyncActionType,
    success: boolean,
    reason?: string,
    fileSize?: number,
    sourcePath?: string,
    /** A3 (2026-10-26): evidence-only failure facts from the executor. Stored
     *  on the progress row (and therefore on the history entry) verbatim; it
     *  never changes the row's status, wording or any decision. */
    error?: SyncFileErrorFactV1,
    /** Explicit executor fact that this row belongs to `result.deferred`.
     *  `true` makes a version-race Download row a visible "未同步" row instead
     *  of an error; `false` marks a non-deferred RetryLater/breaker row. */
    deferred?: boolean,
  ): void {
    const explicitlyDeferred = deferred === true;
    const safelyDeferred = actionType === SyncActionType.RetryLater
      || actionType === SyncActionType.FolderDeferred;
    const deferredRow = explicitlyDeferred
      || (deferred === undefined && safelyDeferred);
    const status = explicitlyDeferred
      ? "skip"
      : success || safelyDeferred
        ? SyncProgressStore.actionToStatus(actionType)
        : "error";
    // Deferred rows are not failures, but the diagnostic report reads
    // `failedAt` as the per-row "when this row was tried" fact (falling back
    // to the round start). Stamp them too so a deferral late in a long round
    // is not reported as if it happened at the round's start.
    const rowTimestamp = Date.now();
    this.progressStore.completeCurrentItem();
    this.progressStore.addCompletedFile({
      path,
      sourcePath,
      status,
      actionType,
      reason,
      fileSize,
      failedAt: status === "error" || deferredRow ? rowTimestamp : undefined,
      ...(error ? { error } : {}),
      ...(deferred !== undefined
        ? { deferred }
        : safelyDeferred
          ? { deferred: true }
          : {}),
    });
    this.trackSelfSyncBundleUpdate(path, actionType, success);
    this.scheduleSyncNoticeUpdate();
    // Surface the completed row immediately: the pool reports each file as its
    // own PUT and receipt land, so the row must not wait for the batch's shared
    // checkpoint or the round end. renderProgress() coalesces per frame and only
    // patches the top numbers plus the diffed completed list.
    this.syncView?.renderProgress();
  }

  /**
   * A row already shown as done is not durable after all: its batch's shared
   * checkpoint failed, or the round was cancelled before that checkpoint
   * committed. Flip the row where it stands and keep the reason — a shown
   * success never disappears silently. The file's own work is still recorded
   * in the mutation receipts; the next round's recovery settles it.
   */
  handleFileReverted(path: string, reason: string): void {
    if (!this.progressStore.revertCompletedFile(path, reason)) return;
    this.scheduleSyncNoticeUpdate();
    this.syncView?.renderProgress();
  }

  /** 装配根 onunload 的清理入口：只清本控制器的 timer／rAF，不 dispose 通知中心。 */
  unload(): void {
    this.clearSyncNoticeRevealTimer();
    compatCancelAnimationFrame(this.syncNoticeFrame);
    this.syncNoticeFrame = null;
  }
}
