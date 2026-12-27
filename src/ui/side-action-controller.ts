/**
 * 侧栏一次性动作控制器（side action controller）。
 *
 * 承接侧栏「解决冲突／确认删除／上传仅云端项／忽略」等一次性动作的共享网关：
 * 忙碌与恢复块闸、账号绑定、执行器 side-action 队列、失败 Notice，以及冲突单条/
 * 批量/等价判等、远端与本地删除确认记录、仅云端条目的上传与忽略记忆。Review
 * 装配根的既有自包含簇（2026-12-21 源码可持续健康收口搬出）；reviewed 行入口
 * 与聚合快照仍留装配根，不随本簇搬动。
 *
 * 边界：写盘、删除、上传与恢复时序仍由 SyncExecutor／StateManager 承担，
 * 本模块只做入口判定与派发；不持有插件实例，端口全是活读取口；`conflictBatchDirection`
 * 仍由装配根持有（侧栏加载态与自动同步让路都读它）。`runSideActionIntent`
 * 方法体逐字搬移，装配根保留同名包装以维持测试接缝与现有调用顺序。
 */
import type { App } from "obsidian";
import type { I18n } from "../i18n/index";
import { describeError } from "../obsidian-compat";
import type { DiagnosticLogger } from "../sync/diagnostic-logger";
import {
  isSyncDecisionTokenLike,
  localDeleteDecisionPathHash,
  localDeleteDecisionRecordToken,
  localFolderDeleteDecisionPathHash,
  localFolderDeleteDecisionRecordToken,
  type LocalDeleteDecisionScopeV1,
} from "../sync/local-delete-decision";
import { projectLocalOnlyEntryRowsV1 } from "../sync/local-only-copies";
import type { StateManager } from "../sync/state-manager";
import { countLocalOnlyRowFacts } from "../sync/sync-mode-transition";
import type { SyncDirection } from "../sync/sync-direction";
import type {
  ReviewedContentEqualityProof,
  SyncExecutor,
} from "../sync/sync-executor";
import { vaultNameSideActionBlockedNotice } from "../sync/vault-name-following";
import type { MutationRecoveryDisplayState } from "./mutation-recovery-presentation";
import { NOTICE_PRIORITY, type EasySyncNoticeCenter } from "./notice-center";
import { latestVisibleSyncHistoryEntry } from "./sync-result-presentation";
import type { EasySyncSyncView } from "./sync-view";

/** 控制器与装配根之间的活读取口；构造时不快照任何值。 */
export interface SideActionControllerPorts {
  getApp(): Pick<App, "vault">;
  getState(): StateManager | null;
  getSyncExecutor(): SyncExecutor | null;
  getOpLock(): string | null;
  getI18n(): Pick<I18n, "t">;
  getNoticeCenter(): Pick<EasySyncNoticeCenter, "show">;
  getSyncView(): Pick<EasySyncSyncView, "render"> | null;
  getSettingsTab(): { refreshSyncState(): void } | null;
  getDiag(): Pick<DiagnosticLogger, "warn" | "log">;
  isAutoSyncPaused(): boolean;
  setAutoSyncPaused(value: boolean): void;
  getSyncDirection(): SyncDirection;
  getConflictBatchDirection(): "local" | "remote" | null;
  setConflictBatchDirection(value: "local" | "remote" | null): void;
  ensureStateLoaded(): Promise<void>;
  checkAccountBinding(): Promise<boolean>;
  updateStatusBar(): void;
  getMutationRecoveryDisplayState(): MutationRecoveryDisplayState | null;
  saveSyncSettings(): Promise<void>;
  startAutoSync(): void;
  opHolderNameKey(lock: string): string;
}

export class SideActionController {
  constructor(private readonly ports: SideActionControllerPorts) {}

  // ---- 端口的同名 getter／包装；方法体因此可逐字保留 ----

  private get app(): Pick<App, "vault"> { return this.ports.getApp(); }
  private get state(): StateManager | null { return this.ports.getState(); }
  private get syncExecutor(): SyncExecutor | null { return this.ports.getSyncExecutor(); }
  private get opLock(): string | null { return this.ports.getOpLock(); }
  private get i18n(): Pick<I18n, "t"> { return this.ports.getI18n(); }
  private get noticeCenter(): Pick<EasySyncNoticeCenter, "show"> { return this.ports.getNoticeCenter(); }
  private get syncView(): Pick<EasySyncSyncView, "render"> | null { return this.ports.getSyncView(); }
  private get settingsTab(): { refreshSyncState(): void } | null { return this.ports.getSettingsTab(); }
  private get diag(): Pick<DiagnosticLogger, "warn" | "log"> { return this.ports.getDiag(); }
  private get autoSyncPaused(): boolean { return this.ports.isAutoSyncPaused(); }
  private set autoSyncPaused(value: boolean) { this.ports.setAutoSyncPaused(value); }
  private get syncDirection(): SyncDirection { return this.ports.getSyncDirection(); }
  private get conflictBatchDirection(): "local" | "remote" | null {
    return this.ports.getConflictBatchDirection();
  }
  private set conflictBatchDirection(value: "local" | "remote" | null) {
    this.ports.setConflictBatchDirection(value);
  }

  private ensureStateLoaded(): Promise<void> { return this.ports.ensureStateLoaded(); }
  private checkAccountBinding(): Promise<boolean> { return this.ports.checkAccountBinding(); }
  private updateStatusBar(): void { this.ports.updateStatusBar(); }
  private getMutationRecoveryDisplayState(): MutationRecoveryDisplayState | null {
    return this.ports.getMutationRecoveryDisplayState();
  }
  private saveSyncSettings(): Promise<void> { return this.ports.saveSyncSettings(); }
  private startAutoSync(): void { this.ports.startAutoSync(); }
  private opHolderNameKey(lock: string): string { return this.ports.opHolderNameKey(lock); }

  async runSideActionIntent(
    path: string,
    failureKey:
      | "notice.conflict.failed"
      | "notice.delete.failed"
      | "notice.emptyFolder.failed"
      | "notice.folderLocation.failed"
      | "notice.folderSubtree.failed"
      | "notice.sharedFolderIdentity.failed"
      | "notice.staleIdentity.failed"
      | "notice.scopeCrossing.failed"
      | "notice.mutationResolution.failed",
    action: (executor: SyncExecutor, state: StateManager) => Promise<void>,
    requireIdleSideActions = false,
    /** A confirmed batch waits for a round that is already running instead of
     *  bouncing off it: the executor drains that round before it takes the
     *  side-action queue (iOS 2026-10-27, 2,000 confirmed rows dropped by a
     *  1–5 s round). Every other blocker keeps the ordinary busy notice. */
    tolerateRunningRound = false,
  ): Promise<boolean> {
    const executor = this.syncExecutor;
    const state = this.state;
    if (!executor || !state) return false;

    const rejectBusy = (): boolean => {
      if (
        (
          this.opLock === null
          || (tolerateRunningRound && this.opLock === "sync")
        )
        && (tolerateRunningRound || !executor.isRunning)
        && (!requireIdleSideActions || !executor.hasSideActionsInFlight)
      ) {
        return false;
      }
      // The reason must name the actual blocker: a running round, the exact
      // lock holder, or another in-flight side action. One generic sentence
      // for all three read as a lie while the bar looked idle.
      const reason = executor.isRunning && !tolerateRunningRound
        ? this.i18n.t("result.alreadyRunning")
        : this.opLock !== null
          ? this.i18n.t("result.lockBusyWithHolder", {
              holder: this.i18n.t(this.opHolderNameKey(this.opLock)),
            })
          : this.i18n.t("result.lockBusy");
      this.noticeCenter.show({
        key: `side-action-gateway:busy:${path}`,
        message: this.i18n.t(failureKey, {
          path,
          reason,
        }),
        priority: NOTICE_PRIORITY.attention,
        className: "easy-sync-notice-action",
      });
      return true;
    };

    try {
      await this.ensureStateLoaded();
      if (rejectBusy()) return false;
      if (state.hasV2StateLoadRecoveryBlock) {
        this.noticeCenter.show({
          key: "side-action-gateway:v2-state-load-blocked",
          message: this.i18n.t("result.v2StateLoadBlocked"),
          priority: NOTICE_PRIORITY.critical,
          className: "easy-sync-notice-action",
          category: "safety",
        });
        return false;
      }
      if (state.hasV2RemoteScopeRecovery) {
        this.noticeCenter.show({
          key: "side-action-gateway:v2-scope-recovery-pending",
          message: this.i18n.t("result.v2ScopeRecoveryPending"),
          priority: NOTICE_PRIORITY.critical,
          className: "easy-sync-notice-action",
          category: "safety",
        });
        return false;
      }
      if (state.isV2StateActive === false) {
        this.noticeCenter.show({
          key: "side-action-gateway:v2-migration-required",
          message: this.i18n.t("notice.v2MigrationRequired"),
          priority: NOTICE_PRIORITY.attention,
          className: "easy-sync-notice-action",
          category: "safety",
        });
        return false;
      }
      const blockedNotice = vaultNameSideActionBlockedNotice(this.i18n.t.bind(this.i18n), state.pendingIssues);
      if (blockedNotice) { this.noticeCenter.show(blockedNotice); return false; }
      if (!await this.checkAccountBinding()) return false;
      if (rejectBusy()) return false;
      const hadPendingDecision =
        (state.pendingIssues?.length ?? 0) > 0
        || (state.pendingConflicts?.length ?? 0) > 0
        || (state.pendingRemoteDeletes?.length ?? 0) > 0;
      await action(executor, state);
      await this.maybeResumeAutoSyncAfterResolvedDecisions(
        state,
        executor,
        hadPendingDecision,
      );
      this.updateStatusBar();
      this.syncView?.render();
      this.settingsTab?.refreshSyncState();
      return true;
    } catch (error) {
      const reason = describeError(error);
      this.diag.warn("execute", `side-action gateway failed — ${path}`, reason);
      this.noticeCenter.show({
        key: `side-action-gateway:failed:${path}`,
        message: this.i18n.t(failureKey, { path, reason }),
        priority: NOTICE_PRIORITY.failure,
        className: "easy-sync-notice-action",
      });
      this.updateStatusBar();
      this.syncView?.render();
      this.settingsTab?.refreshSyncState();
      return false;
    }
  }

  /**
   * Legacy conflict-owned automatic pause cleanup. New runs never pause on
   * conflicts (2026-09-01 decision), but a pause persisted by an older build
   * may still exist when pending decisions settle. Release it only when the
   * latest conflicted history entry is the sole pause owner — every other
   * blocker (errors, review, recovery, auth) keeps the pause intact.
   */
  private async maybeResumeAutoSyncAfterResolvedDecisions(
    state: StateManager,
    executor: SyncExecutor,
    hadPendingDecision: boolean,
  ): Promise<void> {
    if (
      !hadPendingDecision
      || !this.autoSyncPaused
      || executor.isRunning
      || executor.hasSideActionsInFlight
      || state.planReviewActive
      || (state.pendingIssues?.length ?? 0) > 0
      || (state.pendingConflicts?.length ?? 0) > 0
      || (state.pendingRemoteDeletes?.length ?? 0) > 0
      || state.hasV2StateLoadRecoveryBlock
      || state.hasV2RemoteScopeRecovery
      || this.getMutationRecoveryDisplayState() !== null
    ) return;

    const latestHistory = latestVisibleSyncHistoryEntry(state.syncHistory);
    if (
      !latestHistory
      || latestHistory.status !== "partial"
      || latestHistory.errors !== 0
      || latestHistory.conflicts <= 0
      || (latestHistory.recovery !== undefined
        && latestHistory.recovery.state !== "recovered")
    ) return;

    this.autoSyncPaused = false;
    try {
      await this.saveSyncSettings();
    } catch (error) {
      this.autoSyncPaused = true;
      this.diag.warn(
        "state",
        "failed to release legacy conflict-owned automatic pause after pending decisions settled",
        error,
      );
      return;
    }
    this.startAutoSync();
    this.diag.log(
      "execute",
      "released legacy conflict-owned automatic pause after pending decisions settled",
      { historyId: latestHistory.id, mutations: 0 },
    );
  }

  resolveConflictKeepLocal(path: string): Promise<boolean> {
    return this.runSideActionIntent(
      path,
      "notice.conflict.failed",
      (executor) => executor.resolveConflictKeepLocal(path),
    );
  }

  /** Keep the local path and save the cloud version as a same-folder copy. */
  resolveConflictKeepBoth(path: string): Promise<boolean> {
    return this.runSideActionIntent(
      path,
      "notice.conflict.failed",
      (executor) => executor.resolveConflictKeepBoth(path),
    );
  }

  resolveConflictKeepRemote(path: string): Promise<boolean> {
    return this.runSideActionIntent(
      path,
      "notice.conflict.failed",
      (executor) => executor.resolveConflictKeepRemote(path),
    );
  }

  /** 冲突批量在飞方向；侧栏重挂时按它恢复对应按钮的加载态。 */
  get conflictBatchState(): "local" | "remote" | null {
    return this.conflictBatchDirection;
  }

  /**
   * 冲突批量：整批只过一次 side-action 忙碌门，逐项仍走现役逐条安全链。
   * 方向先落位再进等待，自动同步在准备期就能看见并让路。
   */
  resolveConflictsKeepLocal(paths: readonly string[]): Promise<boolean> {
    return this.runConflictBatch(paths, "local");
  }

  resolveConflictsKeepRemote(paths: readonly string[]): Promise<boolean> {
    return this.runConflictBatch(paths, "remote");
  }

  private async runConflictBatch(
    paths: readonly string[],
    direction: "local" | "remote",
  ): Promise<boolean> {
    const requested = [...new Set(paths)].sort((left, right) =>
      left.localeCompare(right));
    if (requested.length === 0 || this.conflictBatchDirection !== null) {
      return false;
    }
    this.conflictBatchDirection = direction;
    try {
      return await this.runSideActionIntent(
        requested[0],
        "notice.conflict.failed",
        (executor) => direction === "local"
          ? executor.resolveConflictsKeepLocal(requested)
          : executor.resolveConflictsKeepRemote(requested),
      );
    } finally {
      this.conflictBatchDirection = null;
    }
  }

  reconcileIdenticalConflict(
    path: string,
    proof: ReviewedContentEqualityProof,
  ): Promise<boolean> {
    return this.runSideActionIntent(
      path,
      "notice.conflict.failed",
      (executor) => executor.reconcileIdenticalConflict(path, proof),
    );
  }

  /**
   * Confirm one cloud-deletion follow row.
   *
   * Both file and folder rows write their device-local decision record and
   * join the same side-action batch; the record is the crash/failure net and
   * is pruned once the queued batch deletes the rows.
   */
  async confirmRemoteDelete(path: string): Promise<boolean> {
    await this.ensureStateLoaded();
    return this.confirmLocalDeletePaths([path]);
  }

  /**
   * Write the device-local confirmation facts for the requested rows, then
   * enqueue the whole batch into the side-action queue (files first, folders
   * after). A round that is already running is waited out inside the queued
   * task - no second plan round is started. The decision records are the
   * crash/failure net only: if the queued batch never runs, the next plan
   * converts the same rows; once the batch deletes them the records prune.
   */
  private async confirmLocalDeletePaths(
    paths: readonly string[],
  ): Promise<boolean> {
    const state = this.state;
    if (!state) return false;
    // A running sync round must not drop a confirmed batch (the 2,000-row iOS
    // case), but any other operation lock (reset, auth, another lifecycle
    // owner) still closes this entry. Reading/writing the decision is local
    // and does not take the side-action queue.
    if (this.opLock !== null && this.opLock !== "sync") {
      const holder = this.i18n.t(this.opHolderNameKey(this.opLock));
      this.noticeCenter.show({
        key: `local-delete-decision:busy:${paths[0] ?? ""}`,
        message: this.i18n.t("notice.delete.failed", {
          reason: this.i18n.t("result.lockBusyWithHolder", { holder }),
        }),
        priority: NOTICE_PRIORITY.attention,
        className: "easy-sync-notice-action",
      });
      return false;
    }
    const pendingRows = Array.isArray(state.pendingRemoteDeletes)
      ? state.pendingRemoteDeletes
      : [];
    const requested = new Set(paths);
    const pending = pendingRows.filter((item) => requested.has(item.path));
    if (pending.length === 0) return false;
    // Decisions are a V2 plan input. Every pre-V2 or recovery-blocked case
    // keeps the existing side-action exit, so a record can never be written
    // in a state whose plan path cannot consume it.
    const canUseDecisions = state.isV2StateActive === true
      && state.hasV2StateLoadRecoveryBlock !== true
      && state.hasV2RemoteScopeRecovery !== true;
    const decisionScope = canUseDecisions
      ? this.getLocalDeleteDecisionScope()
      : null;
    const folderRecordToken = decisionScope
      ? localFolderDeleteDecisionRecordToken(decisionScope)
      : null;
    const decisionGroups = new Map<string, {
      kind: "file" | "folder";
      paths: string[];
      hashes: string[];
    }>();
    for (const item of pending) {
      if (!canUseDecisions) continue;
      if (item.folder) {
        // A folder row carries a committed anchor instead of a file decision
        // token. Only the row the user actually saw (requiresConfirmation)
        // can be recorded, and only inside the bound scope.
        const hash = decisionScope && item.requiresConfirmation === true
          ? localFolderDeleteDecisionPathHash(item, decisionScope)
          : null;
        if (!folderRecordToken || hash === null) continue;
        const group = decisionGroups.get(folderRecordToken) ?? {
          kind: "folder" as const,
          paths: [],
          hashes: [],
        };
        group.paths.push(item.path);
        group.hashes.push(hash);
        decisionGroups.set(folderRecordToken, group);
        continue;
      }
      const token = item.decisionToken;
      if (!isSyncDecisionTokenLike(token)) continue;
      const recordToken = localDeleteDecisionRecordToken(token);
      const group = decisionGroups.get(recordToken) ?? {
        kind: "file" as const,
        paths: [],
        hashes: [],
      };
      group.paths.push(item.path);
      group.hashes.push(localDeleteDecisionPathHash(token, item.path));
      decisionGroups.set(recordToken, group);
    }
    if (decisionGroups.size > 0) {
      try {
        for (const [recordToken, group] of decisionGroups) {
          await state.addLocalDeleteDecisions({
            kind: group.kind,
            recordToken,
            paths: group.paths,
            hashes: group.hashes,
          });
        }
      } catch (error) {
        const reason = describeError(error);
        this.diag.warn(
          "state",
          "failed to record a local delete decision",
          reason,
        );
        this.noticeCenter.show({
          key: "local-delete-decision:failed",
          message: this.i18n.t("notice.delete.failed", { reason }),
          priority: NOTICE_PRIORITY.failure,
          className: "easy-sync-notice-action",
        });
        return false;
      }
    }
    // 确认＝入列（2026-10-27 用户拍板）：整批一次送入现役 side-action 队列，
    // 文件先、文件夹后；正有轮在跑时批次排在轮后，由队列任务等待执行，不再
    // 开第二轮计划。决定记录只在入列失败/崩溃后由计划兜底，不在本路径执行。
    const enqueueOk = await this.runSideActionIntent(
      pending[0].path,
      "notice.delete.failed",
      (executor) =>
        executor.confirmRemoteDeletes(pending.map((item) => item.path)),
      false,
      true,
    );
    if (!enqueueOk && decisionGroups.size === 0) return false;
    this.updateStatusBar();
    this.syncView?.render();
    this.settingsTab?.refreshSyncState();
    return true;
  }

  /**
   * Bound scope for device-local folder decision facts. It uses the same
   * committed scope the plan seals against; a missing state/scope keeps the
   * folder row on its existing side-action exit.
   */
  getLocalDeleteDecisionScope(): LocalDeleteDecisionScopeV1 | null {
    const state = this.state;
    if (!state?.isV2StateActive) return null;
    const scope = state.remoteScope;
    const accountId = state.boundAccountId;
    if (!scope || !accountId) return null;
    return {
      vaultName: this.app.vault.getName(),
      accountId,
      scope,
    };
  }

  /** 片④ 单向模式：把一条本机独有条目上传到云端（侧栏「上传到云端」）。 */
  uploadLocalOnlyEntry(targetPath: string): Promise<boolean> {
    return this.runSideActionIntent(
      targetPath,
      "notice.delete.failed",
      (executor) => executor.uploadLocalOnlyEntry(targetPath),
    );
  }

  /**
   * 件② 批量行「全部上传」：逐条走现役上行链，逐条成功提示关掉（同
   * `confirmRemoteDeletes` 先例）。确认弹框已经在侧栏问过，这里不另弹总入队
   * 提示——行上的加载态与逐条失败提示已经说明系统在处理。
   */
  uploadLocalOnlyEntries(targetPaths: readonly string[]): Promise<boolean> {
    const requestedPaths = [...new Set(targetPaths)];
    if (requestedPaths.length === 0) return Promise.resolve(false);
    return this.runSideActionIntent(
      requestedPaths[0],
      "notice.delete.failed",
      (executor) => executor.uploadLocalOnlyEntries(requestedPaths),
    );
  }

  /** 件② 批量行「全部留在本机」：一次写入整批忽略记忆（只影响提醒）。 */
  async ignoreLocalOnlyEntries(targetPaths: readonly string[]): Promise<void> {
    const state = this.state;
    if (!state || this.syncDirection !== "one-way") return;
    await state.ignoreLocalOnlyPaths(targetPaths);
    this.updateStatusBar();
    this.syncView?.render();
    this.settingsTab?.refreshSyncState();
  }

  /**
   * 件③ 反转入口的两个事实：面板看不见、但仍在记录族里的被忽略条目数
   * （记录已退场的旧忽略项不计——它们本来就不会回来）。
   */
  getIgnoredLocalOnlyCount(): number {
    const state = this.state;
    if (!state || this.syncDirection !== "one-way") return 0;
    return countLocalOnlyRowFacts({
      rows: projectLocalOnlyEntryRowsV1({
        copies: state.localOnlyCopyEntries,
        created: state.localOnlyCreatedEntries,
      }),
      memory: state.localOnlyIgnoreMemory,
    }).dismissed;
  }

  /** 件③ 反转入口「放回同步面板」：清空忽略记忆，条目回到同步面板。 */
  async clearLocalOnlyIgnores(): Promise<void> {
    const state = this.state;
    if (!state || this.syncDirection !== "one-way") return;
    const returning = this.getIgnoredLocalOnlyCount();
    if (returning === 0) return;
    await state.clearAllLocalOnlyIgnorePaths();
    this.noticeCenter.show({
      key: "local-only-ignored:reminded",
      message: this.i18n.t("notice.localOnly.reminded", { count: returning }),
      priority: NOTICE_PRIORITY.action,
    });
    this.updateStatusBar();
    this.syncView?.render();
    this.settingsTab?.refreshSyncState();
  }

  async confirmRemoteDeletes(paths: readonly string[]): Promise<boolean> {
    const requestedPaths = [...new Set(paths)];
    if (requestedPaths.length === 0) return false;
    // 批量删除确认后先弹一条总入队提示，避免用户误以为系统卡死。提示走
    // ambient 过滤（遵循「通知横幅」设置），用户关闭提示时不弹；处理中
    // 不再重复提示，进度由侧栏顶部进度展示承接。
    this.noticeCenter.show({
      key: "side-action:batch-delete:queueing",
      message: this.i18n.t("notice.delete.queueing"),
      priority: NOTICE_PRIORITY.action,
      category: "ambient",
      className: "easy-sync-notice-action",
    });
    await this.ensureStateLoaded();
    return this.confirmLocalDeletePaths(requestedPaths);
  }
}
