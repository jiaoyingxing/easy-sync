/**
 * 状态栏与 Ribbon 呈现控制器（刀 4 外移）。
 *
 * 承接状态栏项重建、按帧合并刷新、Ribbon 图标／tooltip 更新、Ribbon 状态
 * 判定与 5 秒成功徽标。状态栏宿主元素、移动端强显、Ribbon 点击分发与
 * `openPluginSettings`／`startManualSync` 等装配根接线仍留在 `main.ts`。
 *
 * 所有协作者经构造端口注入；端口全部是箭头闭包，构造时不读取
 * `statusBarEl`／`syncExecutor`／`state`／`progressStore`／`i18n` 等值。
 */
import { setIcon, setTooltip } from "obsidian";
import type { AuthModule } from "../auth/auth-module";
import type { I18n } from "../i18n/index";
import {
  compatCancelAnimationFrame,
  compatClearTimeout,
  compatRequestAnimationFrame,
  compatSetTimeout,
  type AnimationFrameHandle,
  type TimeoutHandle,
} from "../obsidian-compat";
import type { SyncExecutor } from "../sync/sync-executor";
import type { SyncProgressStore } from "../sync/sync-progress";
import { isAnySyncActivityRunning } from "../sync/sync-progress";
import type { MutationRecoveryDisplayState } from "./mutation-recovery-presentation";
import {
  RIBBON_STATUS_ICONS,
  resolveRibbonStatus,
  resolveRibbonStatusLabel,
  type RibbonOwnStatus,
  type StatusBarStatusGroup,
} from "./ribbon-status";
import { formatUserClockTime } from "./user-time-format";
import {
  hasUnresolvedVisibleDeferrals,
  isDeferredBookkeepingPendingIssue,
  latestVisibleSyncHistoryEntry,
} from "./sync-result-presentation";

const RIBBON_SUCCESS_DURATION_MS = 5_000;

/** 控制器与装配根之间的 16 个构造闭包：13 个外部面＋3 个注入协作者。 */
export interface StatusRibbonControllerPorts {
  getStatusBarEl(): HTMLElement | null;
  getState(): import("../sync/state-manager").StateManager | null;
  getProgressStore(): Pick<SyncProgressStore, "state">;
  getI18n(): Pick<I18n, "t" | "language">;
  getSyncExecutor(): Pick<SyncExecutor, "isRunning" | "hasSideActionsInFlight"> | null;
  getAuth(): Pick<AuthModule, "isInitializing"> | null;
  isStateLoaded(): boolean;
  isAutoSyncPaused(): boolean;
  getOpLock(): string | null;
  opHolderStatusKey(lock: string): string;
  isSyncEntryInProgress(): boolean;
  refreshSettingsSyncState(): void;
  shouldShowPendingLocalChanges(): boolean;
  activeCloudReadiness(): {
    provider: "onedrive" | "webdav";
    initializing: boolean;
    loggedIn: boolean;
    loginPending: boolean;
    sessionPending: boolean;
  };
  getLocalOnlyEntryCount(): number;
  getMutationRecoveryDisplayState(): MutationRecoveryDisplayState | null;
}

export class StatusRibbonController {
  private statusBarFrame: AnimationFrameHandle | null = null;
  /** Last painted tuple. Status-bar updates are rAF-coalesced but still fire
   *  on many events with the same visible state; rebuilding the segment and
   *  its icon SVG again is pure host work. */
  private statusBarRenderSignature = "";
  private ribbonEl: HTMLElement | null = null;
  /** Last painted (status, label); same guard as the status bar. */
  private ribbonRenderSignature = "";
  private ribbonSuccessTimer: TimeoutHandle | null = null;
  private ribbonSuccessVisible = false;

  constructor(private readonly ports: StatusRibbonControllerPorts) {}

  // ---- 端口的同名 getter／包装；方法体因此可逐字保留 ----

  private get statusBarEl(): HTMLElement | null {
    return this.ports.getStatusBarEl();
  }

  private get state(): import("../sync/state-manager").StateManager | null {
    return this.ports.getState();
  }

  private get progressStore(): Pick<SyncProgressStore, "state"> {
    return this.ports.getProgressStore();
  }

  private get i18n(): Pick<I18n, "t" | "language"> {
    return this.ports.getI18n();
  }

  private get t() {
    return this.i18n.t.bind(this.i18n);
  }

  private get syncExecutor(): Pick<
    SyncExecutor,
    "isRunning" | "hasSideActionsInFlight"
  > | null {
    return this.ports.getSyncExecutor();
  }

  private get auth(): Pick<AuthModule, "isInitializing"> | null {
    return this.ports.getAuth();
  }

  private get _stateLoaded(): boolean {
    return this.ports.isStateLoaded();
  }

  private get autoSyncPaused(): boolean {
    return this.ports.isAutoSyncPaused();
  }

  /**
   * Pending issue rows that still represent work/decisions. Auto-retried
   * download-race bookkeeping (`transfer-remote-moving`) is excluded: a residual
   * deferral is reported by the deferral branch below, not as 需要处理.
   */
  private actionablePendingIssueCount(): number {
    return (this.state?.pendingIssues ?? [])
      .filter((issue) => !isDeferredBookkeepingPendingIssue(issue)).length;
  }

  private get opLock(): string | null {
    return this.ports.getOpLock();
  }

  private opHolderStatusKey(lock: string): string {
    return this.ports.opHolderStatusKey(lock);
  }

  private get isSyncEntryInProgress(): boolean {
    return this.ports.isSyncEntryInProgress();
  }

  private refreshSettingsSyncStateSoon(): void {
    this.ports.refreshSettingsSyncState();
  }

  private shouldShowPendingLocalChanges(): boolean {
    return this.ports.shouldShowPendingLocalChanges();
  }

  private activeCloudReadiness(): {
    provider: "onedrive" | "webdav";
    initializing: boolean;
    loggedIn: boolean;
    loginPending: boolean;
    sessionPending: boolean;
  } {
    return this.ports.activeCloudReadiness();
  }

  private getLocalOnlyEntryCount(): number {
    return this.ports.getLocalOnlyEntryCount();
  }

  private getMutationRecoveryDisplayState(): MutationRecoveryDisplayState | null {
    return this.ports.getMutationRecoveryDisplayState();
  }

  /** onload 一次性登记宿主 Ribbon 元素；只加类与复位签名，不重复注册。 */
  attachRibbon(el: HTMLElement): void {
    this.ribbonEl = el;
    this.ribbonEl.addClass("easy-sync-ribbon");
    this.ribbonRenderSignature = "";
  }

  /** `initStatusBar` 的一次性复位；不清元素，只让下一次渲染重新落笔。 */
  resetStatusBarRenderSignature(): void {
    this.statusBarRenderSignature = "";
  }

  /**
   * Rebuild the status bar item: icon-only (slice 3, 2026-08-26 ③ 方案 A,
   * isomorphic with the official Obsidian Sync item) — host
   * `status-bar-item-segment` > icon container (`status-bar-item-icon`,
   * filled via setIcon), **no text span**. The full status text is carried by
   * setTooltip + `aria-label` (same wording, 无障碍一致), so hover / screen
   * readers still get the state without any permanent text.
   * `empty()` only clears child nodes, so the item classes are managed
   * explicitly here: the full `.is-*` set is cleared first, then the current
   * group class is added (same first-clear/add-current pattern as the sidebar
   * status line, sync-view.ts). The connecting branch carries no group and
   * therefore no `.is-*` class (default grey).
   *
   * 「待同步」(2026-11-29) 也遵守这条：右下角是纯图标位，字只属侧栏；用户
   * 当日更正——状态栏不放可见短词，改由橙色时钟 + tooltip/aria 说明。
   */
  renderStatusBarItem(
    el: HTMLElement,
    iconId: string,
    group: StatusBarStatusGroup | null,
    text: string,
  ): void {
    const signature = `${iconId}\u0000${group ?? ""}\u0000${text}`;
    if (this.statusBarRenderSignature === signature) return;
    el.empty();
    // Must list every StatusBarStatusGroup value: the group class is added
    // below from `group`, so one left behind here keeps tinting the icon after
    // the status it represents has already cleared.
    el.removeClass(
      "is-loggedOut",
      "is-cancelling",
      "is-syncing",
      "is-attention",
      "is-offline",
      "is-success",
      "is-ready",
      "is-pendingChanges",
    );
    if (group) {
      el.addClass(`is-${group}`);
    }
    const segment = el.createDiv({ cls: "status-bar-item-segment" });
    const iconEl = segment.createDiv({ cls: "status-bar-item-icon" });
    setIcon(iconEl, iconId);
    setTooltip(el, text);
    el.setAttr("aria-label", text);
    // Record only after the paint succeeds so a throw retries next time.
    this.statusBarRenderSignature = signature;
  }

  /** Public entry point — merges multiple calls within the same animation
   *  frame. Progress callbacks fire once per plan item, and each uncoalesced
   *  run rebuilt the status bar item, the ribbon and (when open) the whole
   *  settings page; the sidebar and Notice updates already coalesce the same
   *  way (sync-view `render()`, 控制器的 `syncNoticeFrame`). */
  updateStatusBar(): void {
    if (this.statusBarFrame !== null) return;
    this.statusBarFrame = compatRequestAnimationFrame(() => {
      this.statusBarFrame = null;
      this.doUpdateStatusBar();
    });
  }

  doUpdateStatusBar(): void {
    this.updateRibbon();
    this.refreshSettingsSyncStateSoon();
    if (!this.statusBarEl) return;
    const t = this.t;
    const fullSyncRunning = this.syncExecutor?.isRunning ?? false;
    const sideActionRunning = this.syncExecutor?.hasSideActionsInFlight ?? false;
    const isRunning = isAnySyncActivityRunning(this.progressStore.state, fullSyncRunning, sideActionRunning);

    // Auth still initializing in background -> show "Connecting…" with a plain
    // cloud icon (no alarming color while the auth outcome is still unknown).
    // F5：WebDAV 激活时 `initializing` 恒为 false——OneDrive 的会话恢复不该
    // 让一台走 WebDAV 的设备显示「连接中」。
    const readiness = this.activeCloudReadiness();
    if (readiness.initializing) {
      this.renderStatusBarItem(
        this.statusBarEl,
        RIBBON_STATUS_ICONS.ready,
        null,
        t("status.connecting"),
      );
      return;
    }

    if (!readiness.loggedIn) {
      this.renderStatusBarItem(
        this.statusBarEl,
        RIBBON_STATUS_ICONS.loggedOut,
        "loggedOut",
        t("status.notLoggedIn"),
      );
      return;
    }

    // Session restored but the account is not verified yet (transient restore
    // or refresh failure). Sync authorization is fail-closed until the account
    // is bound, so do not claim the vault is ready or in sync — reuse the same
    // "connecting" presentation as the initializing state.
    if (readiness.sessionPending) {
      this.renderStatusBarItem(
        this.statusBarEl,
        RIBBON_STATUS_ICONS.ready,
        null,
        t("status.connecting"),
      );
      return;
    }

    // Cancelling is its own wide-status presentation and both other carriers
    // switch to it the moment the request lands (`resolveRibbonStatus` ranks
    // cancelling ahead of syncing). Keeping the bar on the rotating "syncing…"
    // form through the drain window made it the only carrier still claiming
    // work is moving (2026-09-29 三载体一致性门实测；is-cancelling 着色规则自
    // 2026-08-26 起就是备位，本轮启用，文案复用侧栏现役短句).
    if (this.progressStore.state.cancelRequested) {
      this.renderStatusBarItem(
        this.statusBarEl,
        RIBBON_STATUS_ICONS.cancelling,
        "cancelling",
        t("syncView.cancelling"),
      );
      return;
    }

    if (isRunning) {
      this.renderStatusBarItem(
        this.statusBarEl,
        RIBBON_STATUS_ICONS.syncing,
        "syncing",
        this.progressStore.state.activityKind === "mutationRecovery"
          ? t("status.recovering")
          : t("status.syncing"),
      );
      return;
    }

    // The shared operation lock is held without a running round (reset
    // preflight, settings commit, participation reconciliation). Without
    // this branch the bar looks idle while every side action bounces off
    // the busy gateway (2026-09-20 实测「正在运行/空闲」对不上).
    if (this.opLock !== null) {
      this.renderStatusBarItem(
        this.statusBarEl,
        RIBBON_STATUS_ICONS.syncing,
        "syncing",
        t(this.opHolderStatusKey(this.opLock)),
      );
      return;
    }

    // Plan review active (sync paused, user needs to confirm in sidebar)
    if (this.state?.planReviewActive) {
      this.renderStatusBarItem(
        this.statusBarEl,
        RIBBON_STATUS_ICONS.attention,
        "attention",
        t("status.planReview"),
      );
      return;
    }

    const conflicts = this.state?.pendingConflicts?.length ?? 0;
    const deletes = this.state?.pendingRemoteDeletes?.length ?? 0;
    if (conflicts > 0 && deletes > 0) {
      this.renderStatusBarItem(
        this.statusBarEl,
        RIBBON_STATUS_ICONS.attention,
        "attention",
        t("status.conflictsAndDeletes", { conflicts, deletes }),
      );
      return;
    }
    if (conflicts > 0) {
      this.renderStatusBarItem(
        this.statusBarEl,
        RIBBON_STATUS_ICONS.attention,
        "attention",
        t("status.conflicts", { count: conflicts }),
      );
      return;
    }
    if (deletes > 0) {
      this.renderStatusBarItem(
        this.statusBarEl,
        RIBBON_STATUS_ICONS.attention,
        "attention",
        t("status.pendingDeletes", { count: deletes }),
      );
      return;
    }
    // The wide status has four attention members (plan review, pending items,
    // a blocking recovery and an active automatic pause); the bar must cover
    // each one it can render specifically or it silently falls through to the
    // green ready claim below. Pending items are counted here with the
    // sidebar's own phrase, so the two carriers read the same fact the same
    // way — the bar itself stays a reminder, not a second information surface.
    // 本机独有条目（片④）与待处理问题同属"需要注意"这一档：两者都用侧栏那句
    // 合计文案，两个载体的读法一致（不新增文案、不另立一档）。
    const issues = this.actionablePendingIssueCount()
      + this.getLocalOnlyEntryCount();
    if (issues > 0) {
      this.renderStatusBarItem(
        this.statusBarEl,
        RIBBON_STATUS_ICONS.attention,
        "attention",
        t("syncView.issues.title", { count: issues }),
      );
      return;
    }

    const recovery = this.getMutationRecoveryDisplayState();
    // An exhausted scheduler has no retry left; `main` keeps the legacy
    // waiting-network kind for that snapshot, so the carrier maps it to the
    // stable blocked wording instead of "waiting for the network".
    if (
      recovery?.kind === "blocked"
      || (recovery?.kind === "waiting-network" && recovery.exhausted === true)
    ) {
      this.renderStatusBarItem(
        this.statusBarEl,
        RIBBON_STATUS_ICONS.attention,
        "attention",
        t("status.recoveryBlocked"),
      );
      return;
    }
    if (recovery?.kind === "waiting-network") {
      this.renderStatusBarItem(
        this.statusBarEl,
        RIBBON_STATUS_ICONS.attention,
        "attention",
        t("status.waitingForNetwork"),
      );
      return;
    }
    if (recovery?.kind === "checking") {
      this.renderStatusBarItem(
        this.statusBarEl,
        RIBBON_STATUS_ICONS.syncing,
        "syncing",
        t("status.recovering"),
      );
      return;
    }

    const lastSync = this.state?.lastSyncTime;
    // Recovery-only ledger rows are prepended but are not a user-visible sync;
    // a newer recovery entry must not hide the latest visible sync's state.
    const latestRound = latestVisibleSyncHistoryEntry(this.state?.syncHistory)
      ?? this.state?.syncHistory?.[0];
    if (latestRound?.status === "retry-pending") {
      // The latest round was a retry-pending observation (a remote read failed
      // before ordinary planning). A green "last sync" here would mislead the
      // user into believing the vault is currently in sync. The system offline
      // flag is the only honest source for a "no network" claim: while the
      // device reports having a network, the only known fact is "the cloud was
      // not readable", which shares the neutral connecting form with auth
      // initialization / session-pending. The next healthy round returns to
      // the ready state.
      if (navigator.onLine === false) {
        this.renderStatusBarItem(
          this.statusBarEl,
          RIBBON_STATUS_ICONS.offline,
          "offline",
          t("status.offline"),
        );
      } else {
        this.renderStatusBarItem(
          this.statusBarEl,
          RIBBON_STATUS_ICONS.ready,
          null,
          t("status.connecting"),
        );
      }
      return;
    }
    // The wide status reads an active automatic pause as "attention" (ribbon
    // and sidebar both use `autoSyncPaused`). While it is set every automatic
    // entry stays silent and only a user-initiated round resumes it, so the bar
    // is the one signal left and must not claim the vault is healthy
    // (2026-09-29: cancelled round → orange sidebar, green bar). Recovery and
    // retry-pending keep their more specific forms above; the sentence is the
    // settings page's own wording for this flag, so no new copy is introduced.
    if (this.autoSyncPaused) {
      this.renderStatusBarItem(
        this.statusBarEl,
        RIBBON_STATUS_ICONS.attention,
        "attention",
        t("settings.autoSync.desc.paused"),
      );
      return;
    }
    // Residual deferrals are unfinished visible work: the old healthy
    // `lastSyncTime` must not repaint them green. Keep partial copy, and keep
    // this ahead of pendingChanges so the bar agrees with the sidebar.
    if (latestRound && hasUnresolvedVisibleDeferrals(latestRound)) {
      this.renderStatusBarItem(
        this.statusBarEl,
        RIBBON_STATUS_ICONS.attention,
        "attention",
        t(`syncView.history.status.${latestRound.status}`),
      );
      return;
    }

    // 「待同步」(2026-11-29)：本机改动没有任何自动通道会接手时，状态栏不再
    // 声称「上次同步 / 已就绪」的绿色，改亮橙色时钟（纯图标——右下角不承接
    // 文字，完整句进 tooltip / aria；「待同步」三个字只属侧栏）。橙色沿用
    // 现役「需要你处理」语义：此刻只有手动同步能把它传上去。点击仍走
    // handleRibbonClick 的就绪分支（开始手动同步），不新增交互。
    if (this.shouldShowPendingLocalChanges()) {
      this.renderStatusBarItem(
        this.statusBarEl,
        RIBBON_STATUS_ICONS.pendingChanges,
        "pendingChanges",
        t("status.pendingChanges"),
      );
      return;
    }

    if (lastSync) {
      this.renderStatusBarItem(
        this.statusBarEl,
        RIBBON_STATUS_ICONS.ready,
        "ready",
        t("status.lastSync", {
          time: formatUserClockTime(lastSync, this.i18n.language, {
            seconds: true,
          }),
        }),
      );
    } else {
      this.renderStatusBarItem(
        this.statusBarEl,
        RIBBON_STATUS_ICONS.ready,
        "ready",
        t("status.ready"),
      );
    }
  }

  updateRibbon(): void {
    if (!this.ribbonEl) return;
    // F5：走 WebDAV 时不看 OneDrive 的会话恢复——冷启动期间 Ribbon 也要能
    // 立刻反映当前云端；OneDrive 下的守卫逐字不变（`auth` 未建好仍跳过）。
    if (this.activeCloudReadiness().provider === "onedrive"
      && (this.auth?.isInitializing ?? true)) return;
    if (!this._stateLoaded) return;
    const status = this.getRibbonStatus();
    const recovery = this.getMutationRecoveryDisplayState();
    const hasHigherPriorityAttention =
      (this.state?.planReviewActive ?? false)
      || this.actionablePendingIssueCount() > 0
      || (this.state?.pendingConflicts.length ?? 0) > 0
      || (this.state?.pendingRemoteDeletes.length ?? 0) > 0
      || this.getLocalOnlyEntryCount() > 0;
    const label =
      status === "attention"
      && recovery
      && !hasHigherPriorityAttention
        ? this.i18n.t(
            recovery.kind === "waiting-network" && recovery.exhausted !== true
              ? "ribbon.waitingForNetwork"
              : "ribbon.recoveryBlocked",
          )
        : resolveRibbonStatusLabel(
            status,
            this.progressStore.state,
            this.i18n.t.bind(this.i18n),
          );
    const signature = `${status}\u0000${label}`;
    if (this.ribbonRenderSignature === signature) return;
    setIcon(this.ribbonEl, RIBBON_STATUS_ICONS[status]);
    setTooltip(this.ribbonEl, label);
    this.ribbonEl.setAttr("aria-label", label);
    this.ribbonEl.dataset.easySyncStatus = status;
    this.ribbonRenderSignature = signature;
  }

  getRibbonStatus(): RibbonOwnStatus {
    const fullSyncRunning = this.syncExecutor?.isRunning ?? false;
    const sideActionRunning = this.syncExecutor?.hasSideActionsInFlight ?? false;
    return resolveRibbonStatus({
      loggedIn: this.activeCloudReadiness().loggedIn,
      cancelling: this.progressStore.state.cancelRequested,
      // 同步入口占用（检测/准备期）并入运行档：Ribbon 是「点同步」的入口本身，
      // 整段窗口保持「立即同步」会让用户以为没点上（2026-10-10 拍板）。
      syncing: isAnySyncActivityRunning(this.progressStore.state, fullSyncRunning, sideActionRunning)
        || this.isSyncEntryInProgress,
      needsAttention: this.autoSyncPaused
        || (this.state?.planReviewActive ?? false)
        || this.actionablePendingIssueCount() > 0
        || (this.state?.pendingConflicts.length ?? 0) > 0
        || (this.state?.pendingRemoteDeletes.length ?? 0) > 0
        // 片④ 本机独有条目与其它"需要处理"同档：三个载体（侧栏／状态栏／
        // Ribbon）读同一份记录，图标档位一致。
        || this.getLocalOnlyEntryCount() > 0
        || this.getMutationRecoveryDisplayState() !== null,
      recentSuccess: this.ribbonSuccessVisible,
    });
  }

  showRibbonSuccess(): void {
    this.clearRibbonSuccess();
    this.ribbonSuccessVisible = true;
    this.ribbonSuccessTimer = compatSetTimeout(() => {
      this.ribbonSuccessVisible = false;
      this.ribbonSuccessTimer = null;
      this.updateStatusBar();
    }, RIBBON_SUCCESS_DURATION_MS);
  }

  clearRibbonSuccess(): void {
    compatClearTimeout(this.ribbonSuccessTimer);
    this.ribbonSuccessTimer = null;
    this.ribbonSuccessVisible = false;
  }

  /** onunload 的生命周期清理；只清本控制器的 timer／rAF，不触碰宿主元素。 */
  clearSuccessTimer(): void {
    compatClearTimeout(this.ribbonSuccessTimer);
    this.ribbonSuccessTimer = null;
  }

  cancelPendingStatusFrame(): void {
    compatCancelAnimationFrame(this.statusBarFrame);
    this.statusBarFrame = null;
  }
}
