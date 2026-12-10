/**
 * 仅云端文件控制器（刀 4 外移）。
 *
 * 承载「释放本地空间」主题的整条 UI 与动作链：文件列表投影、详情卡、右键菜单、
 * 记录对账与自动重建、单文件/批量取回、删除云端副本、释放本地文件。
 *
 * 边界：
 * - 放 `src/ui/` 是因为本簇直接依赖文件列表投影与详情弹框（动态 import）、
 *   `ConfirmModal` 与用户时间格式；放 `src/sync/` 会触发 `engine-imports-ui`。
 * - 状态写入仍只经 `StateManager` 的公开事务方法；本控制器不复制状态、不拆
 *   写入者。
 * - 所有根协作者与晚绑定字段都经端口 getter 现取，构造时不拍快照。
 * - 版本找回（`registerRecoveryUi`／`RecoveryModal`）不属于本主题，留在装配根。
 */

import type { App, Plugin } from "obsidian";
import { Menu, Notice, TFile } from "obsidian";
import type { I18n } from "../i18n";
import { describeError } from "../obsidian-compat";
import type { DiagnosticLogger } from "../sync/diagnostic-logger";
import {
  emptyCloudOnlyRecordsV1,
  isCloudOnlyEligiblePath,
  upsertCloudOnlyEntryV1,
} from "../sync/cloud-only-records";
import {
  cloudOnlyDownloadSizeTier,
  evaluateCloudOnlyEvictionV1,
} from "../sync/cloud-only-eviction";
import { countReferencesToMissingPath } from "../sync/cloud-only-references";
import type { LocalScanner } from "../sync/local-scanner";
import type { StateManager } from "../sync/state-manager";
import type { SyncExecutor } from "../sync/sync-executor";
import type { LocalScopeMark } from "../sync/types";
import { ConfirmModal } from "./confirm-modal";
import { cloudDeleteDestinationLine } from "./delete-destination";
import { formatUserDateTime } from "./user-time-format";

/** 文件列表投影句柄；宿主内部接口不稳，可整体重装。 */
interface CloudOnlyExplorerHandle {
  refresh(): void;
  /** 单个真实行变化后只重算这一行（不整表重排）。 */
  refreshPath(path: string): void;
  /** `false` = 宿主换掉/销毁了我们补丁的那个视图，调用方需整体重装。 */
  refreshIfLive(): boolean;
  uninstall(): void;
}

/**
 * 装配根注入的能力。全部是活读取口或回调：插件构造后仍会替换
 * `state`／`diag`／`scanner`／`syncExecutor`，测试也会换桩。
 */
interface CloudOnlyControllerPorts {
  getApp(): App;
  getState(): StateManager | null;
  getSyncExecutor(): Pick<
    SyncExecutor,
    "fetchReleasedFile" | "deleteReleasedCloudCopy" | "releasedFileIsGoneFromCloud"
  > | null;
  getScanner(): Pick<
    LocalScanner,
    | "inspectFile"
    | "resolveLocalScopeMark"
    | "shouldSyncPath"
    | "isPathInUserExcludedFolder"
    | "isPathOutsideSyncScope"
  > | null;
  getDiag(): Pick<DiagnosticLogger, "log" | "warn">;
  getI18n(): Pick<I18n, "t" | "language">;
  isUnloaded(): boolean;
  isWebDavActive(): boolean;
  getCloudReadiness(): { provider: "onedrive" | "webdav" };
  activateSyncView(): Promise<void>;
  getSyncView(): { render(): void } | null;
  noteSelfLocalPath(path: string): void;
}

/** 结果 Notice 的精确文案去重窗口。 */
const CLOUD_ONLY_NOTICE_DEDUPE_MS = 5_000;

/**
 * The single "the cloud copy is really gone" rule.
 *
 * `hasCompleteRemoteFileIndex` is complete for the **current sync scope**, not
 * for the whole cloud: paths outside the scope are absent from the filtered
 * snapshot by construction. A scope expansion also leaves the committed index
 * describing the previous scope until the next complete round. Absence in
 * either case proves nothing, so the row must keep its released state.
 */
export function cloudOnlyRemoteIsMissing(input: Readonly<{
  hydrating: boolean;
  scopeExpansionPending: boolean;
  hasCompleteRemoteFileIndex: boolean;
  inScope: boolean;
  remotePresent: boolean;
}>): boolean {
  return !input.hydrating
    && !input.scopeExpansionPending
    && input.hasCompleteRemoteFileIndex
    && input.inScope
    && !input.remotePresent;
}

/**
 * 仅云端文件主题的唯一控制器。
 *
 * 21 个方法从装配根整体搬入；方法体内除两处动态 import 相对路径外与旧实现
 * 逐字一致（由 `.tmp/<本轮>/verify-cloud-only-controller.mjs` 校验）。
 */
export class CloudOnlyController {
  private cloudOnlyExplorer: CloudOnlyExplorerHandle | null = null;
  private cloudOnlyExplorerLoad: Promise<void> | null = null;
  /** Single-flight guard for the automatic records-lost recovery. */
  private cloudOnlyAutoRecoveryRunning = false;
  /** Texts of cloud-only result notices shown inside the dedupe window.
   *  Exact-match only: distinct results keep their own notices. */
  private readonly recentCloudOnlyNotices = new Map<string, number>();

  constructor(private readonly ports: CloudOnlyControllerPorts) {}

  private get app(): App { return this.ports.getApp(); }
  private get state(): StateManager | null { return this.ports.getState(); }
  private get syncExecutor(): Pick<
    SyncExecutor,
    "fetchReleasedFile" | "deleteReleasedCloudCopy" | "releasedFileIsGoneFromCloud"
  > | null { return this.ports.getSyncExecutor(); }
  private get scanner(): Pick<
    LocalScanner,
    | "inspectFile"
    | "resolveLocalScopeMark"
    | "shouldSyncPath"
    | "isPathInUserExcludedFolder"
    | "isPathOutsideSyncScope"
  > | null {
    return this.ports.getScanner();
  }
  private get diag(): Pick<DiagnosticLogger, "log" | "warn"> {
    return this.ports.getDiag();
  }
  private get i18n(): Pick<I18n, "t" | "language"> {
    return this.ports.getI18n();
  }
  private get unloaded(): boolean { return this.ports.isUnloaded(); }
  private get syncView(): { render(): void } | null {
    return this.ports.getSyncView();
  }
  private isWebDavSyncActive(): boolean { return this.ports.isWebDavActive(); }
  private activeCloudReadiness(): { provider: "onedrive" | "webdav" } {
    return this.ports.getCloudReadiness();
  }
  private activateSyncView(): Promise<void> {
    return this.ports.activateSyncView();
  }
  private noteSelfLocalPath(path: string): void {
    this.ports.noteSelfLocalPath(path);
  }

  /** 重投当前文件列表投影；没有安装时是空操作。 */
  refreshExplorer(): void {
    this.cloudOnlyExplorer?.refresh();
  }

  /** 单个真实行变化（库 modify / create）后只重算该行的排除标记。 */
  refreshExplorerFile(path: string): void {
    this.cloudOnlyExplorer?.refreshPath(path);
  }

  /**
   * 布局变化：已安装则先确认句柄仍挂在活视图上；宿主重建了视图就整体重装。
   * 移动端抽屉延迟创建时由这里补装。
   */
  handleLayoutChange(): void {
    if (this.unloaded) return;
    if (this.cloudOnlyExplorer) {
      if (this.cloudOnlyExplorer.refreshIfLive()) return;
      this.cloudOnlyExplorer.uninstall();
      this.cloudOnlyExplorer = null;
    }
    void this.ensureCloudOnlyExplorer();
  }

  /**
   * 文件列表投影的宿主生命周期与库事件（此前由装配根直接注册）。
   *
   * 投影现在同时承担「仅云端」虚拟行和真实行的同步排除标记，两套装饰的
   * 生命周期归同一个 owner，装配根只留一句接线。
   * - 布局就绪安装；移动端／折叠侧栏的文件列表延迟创建，安装会报 `no-view`，
   *   由 `layout-change` 再试（已安装是幂等的）。
   * - 库内 create／modify 不在这里重复注册：装配根已有一组 vault listener，
   *   由它转发 `refreshExplorerFile`，避免同一次事件跑两遍。
   */
  registerWorkspaceLifecycle(plugin: Plugin): void {
    plugin.app.workspace.onLayoutReady(() => {
      if (!this.unloaded) void this.ensureCloudOnlyExplorer();
    });
    plugin.registerEvent(plugin.app.workspace.on("layout-change", () => {
      this.handleLayoutChange();
    }));
  }

  /** 真实行的排除标记：规则 owner 在扫描器的只读接缝。 */
  private scopeMarkFor(
    input: Readonly<{ path: string; folder: boolean; size?: number }>,
  ): LocalScopeMark | null {
    return this.scanner?.resolveLocalScopeMark(input.path, {
      folder: input.folder,
      size: input.size,
    }) ?? null;
  }

  /** 标记图标的 tooltip／aria 文本；图标本身不可点，文字是唯一解释。 */
  private scopeMarkLabel(mark: LocalScopeMark): string {
    return this.i18n.t(
      mark === "excluded-folder"
        ? "settings.syncExclusion.markFolder"
        : "settings.syncExclusion.markLargeFile",
    );
  }

  /** 卸载文件列表投影；可重复调用。 */
  unload(): void {
    try {
      this.cloudOnlyExplorer?.uninstall();
    } catch {
      // Unload must not throw; a failed restore leaves only an inert row.
    }
    this.cloudOnlyExplorer = null;
  }

  /**
   * Load and install the file-list projection once.
   *
   * The module is dynamically imported so it never joins the startup bundle:
   * `check-startup-budget` treats every static import as startup cost, and this
   * one is host-internal UI that a plugin must always be able to drop.
   */
  public async ensureCloudOnlyExplorer(): Promise<void> {
    if (this.unloaded || this.cloudOnlyExplorer) return;
    if (this.cloudOnlyExplorerLoad) return this.cloudOnlyExplorerLoad;
    this.cloudOnlyExplorerLoad = (async () => {
      try {
        const module = await import("./cloud-only-file-explorer");
        if (this.unloaded) return;
        const handle = module.installCloudOnlyFileExplorer({
          app: this.app,
          getRecords: () => {
            const state = this.state;
            const scopeExpansionPending =
              state?.activeSyncScopeExpansion != null;
            const remoteByPath = new Map(
              (state?.remoteSnapshot ?? []).map((entry) => [
                entry.path,
                entry,
              ]),
            );
            return (state?.cloudOnlyRecords?.entries ?? []).map((entry) => {
              const remote = remoteByPath.get(entry.path);
              const downloading = state?.isCloudOnlyHydrating(entry.path) === true;
              // "Missing" is only claimed against a complete index for the
              // CURRENT scope, with no pending scope expansion; an excluded
              // path is absent from the snapshot by construction.
              const missing = this.cloudOnlyRecordLooksMissing(
                entry.path,
                scopeExpansionPending,
              );
              const scopeExcluded =
                this.scanner?.isPathInUserExcludedFolder?.(entry.path) === true;
              return {
                path: entry.path,
                size: entry.size,
                // 释放前本机时间优先：虚拟行因此停在释放前的位置（「修改时间」
                // 排序不会因为释放而跳位）。旧记录没有这份时间，退回云端 mtime；
                // 两者都没有时不传，宿主按 0 处理（排序末尾），不拿释放时刻冒充。
                ...(entry.localMtime !== undefined
                  ? { mtime: entry.localMtime }
                  : remote?.mtime !== undefined
                    ? { mtime: remote.mtime }
                    : {}),
                ...(entry.localCtime !== undefined
                  ? { ctime: entry.localCtime }
                  : {}),
                state: downloading
                  ? "downloading" as const
                  : missing
                    ? "missing" as const
                    : "released" as const,
                ...(scopeExcluded ? { scopeExcluded: true } : {}),
              };
            });
          },
          // A single click never downloads. The live stage decides where it
          // leads: while a fetch is running the sync panel owns the details, so
          // the click goes there; otherwise the detail card opens.
          onActivate: (path) => {
            if (this.state?.isCloudOnlyHydrating(path)) {
              void this.activateSyncView();
              return;
            }
            void this.showCloudOnlyDetails(path);
          },
          // The context menu's download entry is the explicit "I want this
          // file now" gesture. Large files still go through the detail card
          // first, where the highlighted size carries the warning. Double
          // click is not a download gesture (2026-12-04: mis-touch).
          onContextMenu: (path, event) => {
            this.openCloudOnlyContextMenu(path, event);
          },
          getStatusLabel: (rowState, scopeExcluded) => {
            const key = rowState === "downloading"
              ? "cloudOnly.status.downloading"
              : rowState === "missing"
                ? "cloudOnly.status.missing"
                : scopeExcluded
                  ? "cloudOnly.status.releasedScopeExcluded"
                  : "cloudOnly.status.released";
            return this.i18n.t(key);
          },
          getScopeMark: (input) => this.scopeMarkFor(input),
          getScopeMarkLabel: (mark) => this.scopeMarkLabel(mark),
          onError: (stage, error) => {
            this.diag.warn("lifecycle", "cloud-only file-list projection", {
              stage,
              error: describeError(error),
            });
          },
        });
        if (!handle.installed) {
          if (handle.unavailable === "no-view") {
            // The file explorer is not mounted yet — the normal state on mobile
            // and with a collapsed sidebar. Do NOT cache a failure here: the
            // `layout-change` listener calls us again once the drawer exists.
            this.diag.log(
              "lifecycle",
              "cloud-only projection deferred: file explorer not mounted yet",
            );
            return;
          }
          // A view exists but its shape is not the one this build expects. That
          // is a host change, not a timing problem; retrying cannot help.
          this.diag.log(
            "lifecycle",
            "cloud-only file-list projection unsupported by this host build",
          );
          return;
        }
        this.cloudOnlyExplorer = handle;
        this.diag.log("lifecycle", "cloud-only file-list projection installed");
      } catch (error) {
        this.diag.warn(
          "lifecycle",
          "cloud-only file-list projection failed to load",
          { error: describeError(error) },
        );
      }
    })().finally(() => {
      this.cloudOnlyExplorerLoad = null;
    });
    return this.cloudOnlyExplorerLoad;
  }

  /**
   * Show the detail card for a released file. Nothing is transferred until the
   * user chooses "download" on the card; a cloud-missing row offers only the
   * removal of its placeholder.
   */
  public async showCloudOnlyDetails(path: string): Promise<void> {
    const state = this.state;
    const record = state?.cloudOnlyRecords?.entries.find(
      (entry) => entry.path === path,
    );
    if (!record) return;
    // The card's "cloud time" is the file's own remote mtime, not
    // `lastRemoteSeenAt` (that field records when we last confirmed the cloud
    // facts and is refreshed by reconcile rounds). A cloud-missing record has
    // no live entry, so the row stays absent.
    const remote = state?.remoteSnapshot?.find(
      (entry) => entry.path === record.path,
    );
    try {
      const { CloudOnlyDetailModal } = await import(
        "./cloud-only-detail-modal"
      );
      const choice = await new CloudOnlyDetailModal(
        this.app,
        {
          path: record.path,
          size: record.size,
          ...(remote && Number.isFinite(remote.mtime) && remote.mtime > 0
            ? {
                remoteTimeLabel: formatUserDateTime(
                  remote.mtime,
                  this.i18n.language,
                ),
              }
            : {}),
          // Counting references needs the metadata cache; when it is not ready
          // the field stays absent and the card says "unknown" rather than 0.
          ...this.countCloudOnlyReferences(path),
          providerLabel: this.isWebDavSyncActive() ? "WebDAV" : "OneDrive",
          missing: this.cloudOnlyRecordLooksMissing(path),
          ...(this.scanner?.isPathInUserExcludedFolder?.(path) === true
            ? { scopeExcluded: true }
            : {}),
        },
        (key, params) => this.i18n.t(key, params),
      ).awaitChoice();
      if (choice.action === "download") {
        await this.downloadReleasedFile(path);
      } else if (choice.action === "remove") {
        await this.removeCloudOnlyRecord(path);
      }
    } catch (error) {
      this.diag.warn("lifecycle", "cloud-only detail card failed", {
        error: describeError(error),
      });
    }
  }

  /**
   * Forget the placeholder of a released file whose cloud copy is gone.
   *
   * The record exists to explain one absence and to block a mistaken
   * `DeleteRemote`. When the cloud copy really is gone it protects nothing —
   * but the committed snapshot can be a round behind, so the absence is proven
   * live first. If the file is actually still there, the record stays and the
   * row returns to its released state.
   */
  private async removeCloudOnlyRecord(path: string): Promise<void> {
    const state = this.state;
    const executor = this.syncExecutor;
    if (!state || !executor) return;
    if (state.isCloudOnlyHydrating(path)) return;
    const confirmed = await new ConfirmModal(
      this.app,
      this.i18n.t("cloudOnly.confirm.removeRecord.title"),
      this.i18n.t("cloudOnly.confirm.removeRecord.confirm"),
      this.i18n.t("cloudOnly.detail.cancel"),
      (key, params) => this.i18n.t(key, params),
      {
        message: this.i18n.t("cloudOnly.confirm.removeRecord.message", {
          name: path,
        }),
      },
    ).awaitConfirm();
    if (!confirmed) return;
    // Proof, not a snapshot read: dropping this record while the cloud copy
    // still exists would let the next round read the absence as a local
    // deletion and delete the file.
    const gone = await executor.releasedFileIsGoneFromCloud(path);
    if (!gone) {
      this.showCloudOnlyNotice(
        this.i18n.t("cloudOnly.notice.stillInCloud", { name: path }),
      );
      this.cloudOnlyExplorer?.refresh();
      return;
    }
    await state.removeCloudOnlyFiles([path]);
    this.cloudOnlyExplorer?.refresh();
    this.showCloudOnlyNotice(
      this.i18n.t("cloudOnly.notice.recordRemoved", { name: path }),
    );
  }

  /**
   * Bring release records back in line with the facts after a round or a state
   * load: follow a cloud rename/move, and drop a record whose file is back on
   * disk. A cloud-absent record is left alone — "no longer in the cloud" is a
   * state the user resolves explicitly, and the record is the only explanation
   * for the absence.
   *
   * State-only: this never writes the Vault or the cloud.
   */
  public async reconcileCloudOnlyRecords(reason: string): Promise<void> {
    const state = this.state;
    if (!state) return;
    try {
      const changed = await state.reconcileCloudOnlyRecords(
        (path) => this.app.vault.getAbstractFileByPath(path) !== null,
      );
      if (!changed) return;
      this.cloudOnlyExplorer?.refresh();
      this.diag.log("state", `cloud-only records reconciled — ${reason}`);
    } catch (error) {
      this.diag.warn("state", "cloud-only record reconciliation failed", {
        reason,
        error: describeError(error),
      });
    }
  }

  /**
   * Reference count for the detail card.
   *
   * A released file is absent from disk, so links to it are unresolved; the
   * counter therefore has to read `unresolvedLinks` as well as `resolvedLinks`
   * (see `countReferencesToMissingPath`). `{}` means "unknown" — claiming "0
   * references" from an unready cache would be a fabricated fact, and the card
   * is explicit about the difference.
   */
  private countCloudOnlyReferences(
    path: string,
  ): { referenceCount?: number } {
    try {
      const count = countReferencesToMissingPath(
        this.app.metadataCache,
        path,
      );
      return count === undefined ? {} : { referenceCount: count };
    } catch {
      return {};
    }
  }

  /** Native menu for a released row. */
  public openCloudOnlyContextMenu(path: string, event: MouseEvent): void {
    const menu = new Menu();
    const downloading = this.state?.isCloudOnlyHydrating(path) === true;
    menu.addItem((item) => {
      item
        .setTitle(
          this.i18n.t(
            downloading ? "cloudOnly.menu.downloading" : "cloudOnly.menu.download",
          ),
        )
        .setIcon("download")
        .setDisabled(downloading)
        .onClick(() => {
          if (downloading) return;
          this.requestReleasedFileDownload(path);
        });
    });
    menu.addItem((item) => {
      item
        .setTitle(this.i18n.t("cloudOnly.menu.showDetails"))
        .setIcon("info")
        .onClick(() => {
          void this.showCloudOnlyDetails(path);
        });
    });
    menu.addItem((item) => {
      item
        .setTitle(this.i18n.t("cloudOnly.menu.copyPath"))
        .setIcon("clipboard")
        .onClick(() => {
          // Clipboard API is absent in some mobile WebViews and can reject
          // (permission / user-activation); a missing API must not turn the
          // menu click into a synchronous TypeError.
          const clipboard = navigator?.clipboard;
          if (!clipboard?.writeText) return;
          void clipboard.writeText(path).catch(() => undefined);
        });
    });
    const missing = this.cloudOnlyRecordLooksMissing(path);
    const canDeleteCloudCopy =
      this.activeCloudReadiness().provider === "onedrive" && !missing;
    if (canDeleteCloudCopy || missing) {
      // Everything above reads or transfers; the bottom group removes
      // something. A separator keeps the destructive action from reading like
      // one more download/info entry (2026-12-03 user review).
      menu.addSeparator();
    }
    if (canDeleteCloudCopy) {
      // The cloud copy exists and this device holds no bytes by design, so
      // the only thing this can delete is the user's remaining copy. The
      // item stays a warning and the dialog behind it is the destructive
      // level; the menu itself only starts that flow.
      menu.addItem((item) => {
        item
          .setTitle(this.i18n.t("cloudOnly.menu.delete"))
          .setIcon("trash-2")
          .setWarning(true)
          .setDisabled(downloading)
          .onClick(() => {
            if (downloading) return;
            void this.confirmDeleteReleasedCloudCopy(path);
          });
      });
    }
    if (missing) {
      // The cloud copy is gone; the only remaining action is forgetting the
      // placeholder. Offered here as well as on the card because the menu is
      // the muscle-memory path for row actions.
      menu.addItem((item) => {
        item
          .setTitle(this.i18n.t("cloudOnly.menu.removeRecord"))
          .setIcon("list-x")
          .setWarning(true)
          .onClick(() => {
            void this.removeCloudOnlyRecord(path);
          });
      });
    }
    menu.showAtMouseEvent(event);
  }

  /** `missing` as the list shows it: a complete index for the current scope,
   *  no pending scope expansion, and the path itself inside that scope. */
  private cloudOnlyRecordLooksMissing(
    path: string,
    scopeExpansionPending = this.state?.activeSyncScopeExpansion != null,
  ): boolean {
    const state = this.state;
    if (!state) return false;
    return cloudOnlyRemoteIsMissing({
      hydrating: state.isCloudOnlyHydrating(path),
      scopeExpansionPending,
      hasCompleteRemoteFileIndex: state.hasCompleteRemoteFileIndex === true,
      inScope: this.scanner?.shouldSyncPath?.(path) === true,
      remotePresent: (state.remoteSnapshot ?? []).some(
        (entry) => entry.path === path,
      ),
    });
  }

  /**
   * Show one cloud-only action result, collapsing only an identical one.
   *
   * Two concurrent gestures (two rows, or a row while the batch runs) can
   * finish with the same generic sentence — cancelled or failed — and used to
   * stack two identical toasts (2026-12-03 field screenshot). The rule is
   * exact-text dedupe inside one notice lifetime: the same sentence is shown
   * once, while different results keep their own notices as before. Nothing
   * here preempts sync progress or other notices; it is plain click feedback.
   */
  public showCloudOnlyNotice(message: string): void {
    const now = Date.now();
    for (const [text, shownAt] of this.recentCloudOnlyNotices) {
      if (now - shownAt >= CLOUD_ONLY_NOTICE_DEDUPE_MS) {
        this.recentCloudOnlyNotices.delete(text);
      }
    }
    if (this.recentCloudOnlyNotices.has(message)) return;
    this.recentCloudOnlyNotices.set(message, now);
    new Notice(message);
  }

  /** Path of the active leaf's file, when it is a released one. */
  public activeFileReleasedPath(): string | null {
    const state = this.state;
    if (!state) return null;
    const active = this.app.workspace.getActiveFile();
    if (!active) return null;
    return state.cloudOnlyPaths.includes(active.path) ? active.path : null;
  }

  /**
   * Start a released-file download from a gesture that bypasses the detail card
   * (row context menu, command palette).
   *
   * The card is the only surface that states a large file's size — the size
   * highlight (≥50 MB orange, ≥500 MB red) is the replacement for the removed
   * confirmation modal (§2026-12-02.04). A direct gesture that silently starts
   * a large transfer would skip that warning, so large files route through the
   * card instead; the card's own download button then starts the transfer.
   * Small files keep the one-step behavior.
   */
  public requestReleasedFileDownload(path: string): void {
    const record = this.state?.cloudOnlyRecords?.entries.find(
      (entry) => entry.path === path,
    );
    if (record && cloudOnlyDownloadSizeTier(record.size) !== "normal") {
      void this.showCloudOnlyDetails(path);
      return;
    }
    void this.downloadReleasedFile(path);
  }

  /**
   * Confirmation and result wording for the released row's 「删除」 action.
   *
   * The dialog states the two facts a user cannot infer from the row: the
   * deletion cannot be undone from this device, and where the cloud provider
   * puts a deleted file. The reference count is only shown when it is known and
   * non-zero — an unknown count must not be presented as "nothing uses it".
   *
   * The delete itself is the executor's side action: a durable `DeleteRemote`
   * intent, If-Match, read-back and the deletion ledger. This method never
   * touches provider bytes, so the confirmation cannot become a second delete
   * path.
   */
  private async confirmDeleteReleasedCloudCopy(path: string): Promise<void> {
    const state = this.state;
    const executor = this.syncExecutor;
    if (!state || !executor) return;
    if (state.isCloudOnlyHydrating(path)) return;
    if (this.cloudOnlyRecordLooksMissing(path)) return;
    if (this.activeCloudReadiness().provider !== "onedrive") return;
    const record = state.cloudOnlyRecords?.entries.find(
      (entry) => entry.path === path,
    );
    if (!record) return;
    const references = this.countCloudOnlyReferences(path);
    const name = path.includes("/")
      ? path.slice(path.lastIndexOf("/") + 1)
      : path;
    const t = (key: string, params?: Record<string, string | number>) =>
      this.i18n.t(key, params);
    const confirmed = await new ConfirmModal(
      this.app,
      this.i18n.t("cloudOnly.confirm.delete.title", { name }),
      this.i18n.t("cloudOnly.confirm.delete.confirm"),
      this.i18n.t("cloudOnly.detail.cancel"),
      t,
      {
        message: this.i18n.t("cloudOnly.confirm.delete.message"),
        lines: [
          cloudDeleteDestinationLine("onedrive", "file", t),
          ...(references.referenceCount !== undefined
            && references.referenceCount > 0
            ? [
                this.i18n.t("cloudOnly.confirm.delete.referenced", {
                  count: references.referenceCount,
                }),
              ]
            : []),
        ],
        danger: "destroy",
      },
    ).awaitConfirm();
    if (!confirmed) return;
    const result = await executor.deleteReleasedCloudCopy(path);
    this.cloudOnlyExplorer?.refresh();
    switch (result.status) {
      case "deleted":
        this.showCloudOnlyNotice(
          this.i18n.t("cloudOnly.notice.deleted", { name: path }),
        );
        return;
      case "local-present":
        this.showCloudOnlyNotice(
          this.i18n.t("cloudOnly.notice.deleteRefusedLocal"),
        );
        return;
      case "cloud-missing":
        this.showCloudOnlyNotice(
          this.i18n.t("cloudOnly.notice.cloudMissing"),
        );
        return;
      case "cloud-changed":
        this.showCloudOnlyNotice(
          this.i18n.t("cloudOnly.notice.deleteChanged"),
        );
        return;
      case "cancelled":
        this.showCloudOnlyNotice(
          this.i18n.t("cloudOnly.notice.deleteCancelled"),
        );
        return;
      case "record-missing":
        // Another path reconciled the row away while the menu was open;
        // nothing was deleted and there is no row left to report on.
        return;
      case "failed":
        this.showCloudOnlyNotice(
          this.i18n.t(
            result.reason
              ? "cloudOnly.notice.deleteFailedWithReason"
              : "cloudOnly.notice.deleteFailed",
            { reason: result.reason ?? "" },
          ),
        );
        return;
    }
  }

  /**
   * Fetch one released file back.
   *
   * The transfer itself belongs to the executor's side-action lane: one queued
   * action, the shared progress row, the scope and recovery checks the queue
   * already performs. Running a whole sync round for one file was the wrong
   * base — a round plans every path, and the fetch is just "move this file from
   * the cloud to this device".
   *
   * The record may only be retired on a *bytes* fact (`downloaded` /
   * `already-local`), never on "the round did not fail". 2026-12-01 field data
   * loss: pressing download on a released attachment removed the cloud copy.
   * That is fixed in the planner, and this method keeps its half of the rule —
   * a fetch that put no bytes on disk must leave the record (and its row) alone.
   */
  public async downloadReleasedFile(path: string): Promise<void> {
    const state = this.state;
    const executor = this.syncExecutor;
    if (!state || !executor) return;
    if (state.isCloudOnlyHydrating(path)) return;
    state.beginCloudOnlyHydration(path);
    // The icon must flip the moment the request is accepted, not when the
    // transfer or the round ends: the row's state is part of the answer to
    // "did my tap do anything". The panel owns the detail; this is the coarse
    // stage only.
    this.cloudOnlyExplorer?.refresh();
    let ok = false;
    try {
      const result = await executor.fetchReleasedFile(path);
      ok = result.status === "downloaded" || result.status === "already-local";
      this.showCloudOnlyNotice(
        this.i18n.t(
          ok
            ? "cloudOnly.notice.downloaded"
            : result.status === "cancelled"
              // A user cancel is not a failure: say what stayed in the cloud
              // instead of the generic "the download did not finish".
              ? "cloudOnly.notice.downloadCancelled"
              : result.status === "remote-missing"
                ? "cloudOnly.notice.cloudMissing"
                : result.reason
                  // The reason is the executor's already-localized short cause
                  // (network, auth, disk, version moved). Without it the user
                  // sees "download failed" and neither side can tell what broke.
                  ? "cloudOnly.notice.downloadFailedWithReason"
                  : "cloudOnly.notice.downloadFailed",
          { name: path, reason: result.reason ?? "" },
        ),
      );
      if (result.status === "remote-missing") {
        // The record claims a cloud copy that is no longer there. Keep the
        // record so the row does not disappear, and say so instead of
        // reporting a generic transfer failure.
        this.diag.warn("execute", "cloud-only download had nothing to fetch", {
          name: path,
        });
      }
    } finally {
      await state.finishCloudOnlyHydration(path, ok);
      this.cloudOnlyExplorer?.refresh();
    }
  }

  /**
   * Paths this device should ask back from the cloud.
   *
   * Two sources, deliberately independent of the suppression set:
   * - the release records themselves (the ordinary case);
   * - when the records cannot be trusted, every path the committed base still
   *   remembers as "was synced, is not here any more" (`DECISIONS`
   *   2026-12-03.04). That is exactly the set whose absences the records used
   *   to explain, so asking for all of them back is the command's own meaning
   *   rather than a new mechanism.
   *
   * A healthy device returns just the recorded paths, so nothing changes there.
   */
  public cloudOnlyRecoveryCandidatePaths(): string[] {
    const state = this.state;
    if (!state) return [];
    if (!state.cloudOnlyRecordsCorrupt) return [...state.cloudOnlyPaths];
    // The records are untrustworthy: the base is the only remaining witness of
    // what used to live here. An unprovable listing yields nothing rather than
    // a guessed set.
    if (state.hasCompleteRemoteFileIndex !== true) return [];
    const remotePaths = new Set(state.remoteSnapshot.map((entry) => entry.path));
    const paths: string[] = [];
    for (const base of state.baseSnapshot) {
      if (!isCloudOnlyEligiblePath(base.path)) continue;
      if (!remotePaths.has(base.path)) continue;
      if (this.app.vault.getAbstractFileByPath(base.path) !== null) continue;
      paths.push(base.path);
    }
    return [...new Set(paths)].sort();
  }

  /**
   * Rebuild a lost/unreadable release family from the committed base and a
   * complete remote index.
   *
   * The records are the explanation for every intentional local absence.
   * Rebuilding them restores that explanation; the bytes do not need to come
   * back. Each candidate becomes an ordinary cloud-only row, so the file list
   * remains the visible inventory and the existing per-file actions can fetch
   * or delete a cloud copy later. Nothing is downloaded here: a download would
   * spend the space saving the user asked for only to re-create the same
   * absence.
   *
   * Scope-mismatch families are deliberately excluded: those records belong to
   * another cloud and must not be overwritten. An incomplete remote index is
   * also excluded, with no waiting row; the next completed round retries.
   */
  public async autoRecoverCloudOnlyRecords(): Promise<void> {
    const state = this.state;
    if (!state || this.cloudOnlyAutoRecoveryRunning) return;
    if (!state.cloudOnlyRecordsCorrupt) return;
    if (state.cloudOnlyRecordsScopeMismatch) return;
    if (state.hasCompleteRemoteFileIndex !== true) return;
    this.cloudOnlyAutoRecoveryRunning = true;
    try {
      const paths = this.cloudOnlyRecoveryCandidatePaths();
      if (!await this.rebuildCloudOnlyRecoveryRecords(paths)) return;
      // The rebuilt family is authoritative. A round may have filed the
      // device-level row against the old state before this ran; drop it now
      // that the rows themselves explain every remaining absence.
      await state.reconcilePendingIssues([], [""]);
      this.syncView?.render();
      this.cloudOnlyExplorer?.refresh();
      if (paths.length === 0) return;
      this.showCloudOnlyNotice(
        this.i18n.t("cloudOnly.notice.recordsRebuilt", {
          count: paths.length,
        }),
      );
    } catch (error) {
      this.diag.warn("execute", "automatic cloud-only recovery failed", {
        error: describeError(error),
      });
    } finally {
      this.cloudOnlyAutoRecoveryRunning = false;
      this.cloudOnlyExplorer?.refresh();
    }
  }

  /**
   * Fetch every released file back.
   *
   * The documented escape hatch for lost or unreadable records: rather than
   * guessing which absences were deliberate, ask for everything back, after
   * which the ordinary rules are safe again.
   *
   * Every path is enqueued before the first one starts, so the side-action
   * queue serialises them under one progress total instead of opening a new
   * batch per file. Each path settles on its own bytes fact; a path whose cloud
   * copy is gone keeps its record (and its row).
   */
  public async downloadAllReleasedFiles(): Promise<void> {
    const state = this.state;
    const executor = this.syncExecutor;
    if (!state || !executor) return;
    const corrupt = state.cloudOnlyRecordsCorrupt;
    const paths = this.cloudOnlyRecoveryCandidatePaths();
    if (paths.length === 0) return;
    for (const path of paths) state.beginCloudOnlyHydration(path);
    // Same rule as the single fetch: every requested row shows the downloading
    // stage while it waits in the queue, not only once its bytes start moving.
    this.cloudOnlyExplorer?.refresh();
    try {
      const outcomes = await Promise.all(
        paths.map((path) => executor.fetchReleasedFile(path)),
      );
      let landed = 0;
      let cancelled = 0;
      for (let index = 0; index < paths.length; index += 1) {
        const outcome = outcomes[index] ?? { status: "failed" as const };
        const ok =
          outcome.status === "downloaded" || outcome.status === "already-local";
        if (ok) landed += 1;
        if (outcome.status === "cancelled") cancelled += 1;
        await state.finishCloudOnlyHydration(paths[index], ok);
      }
      // Every unlanded path needs a record of its own: either bytes came back,
      // or the path keeps an explicit "not on this device" entry. A failed
      // download that leaves no record would look like a local deletion to the
      // next round (`DECISIONS` 2026-12-03.04).
      if (corrupt) await this.rebuildCloudOnlyRecoveryRecords(paths);
      this.showCloudOnlyNotice(
        this.i18n.t(
          landed === paths.length
            ? "cloudOnly.notice.downloadedAll"
            : cancelled > 0
              // The user stopped the batch; completed files stay on disk and
              // every unlanded file keeps its release record.
              ? "cloudOnly.notice.downloadCancelled"
              : "cloudOnly.notice.downloadFailed",
          { count: paths.length },
        ),
      );
      if (landed < paths.length) {
        this.diag.warn("execute", "some cloud-only downloads did not land", {
          requested: paths.length,
          landed,
          cancelled,
        });
      }
    } finally {
      // Any path left over was already settled above; this only runs on a
      // thrown error, where nothing landed.
      for (const path of paths) {
        if (state.isCloudOnlyHydrating(path)) {
          await state.finishCloudOnlyHydration(path, false);
        }
      }
      this.cloudOnlyExplorer?.refresh();
    }
  }

  /**
   * Rebuild an authoritative release family from the committed base and the
   * remote index.
   *
   * Two callers share it: the automatic records-lost recovery (write every
   * candidate as a cloud-only entry, no download) and the manual bulk fetch
   * (a landed file is back on disk and needs no entry, so only the remaining
   * absences are written). Nothing is written while a manual batch was
   * cancelled before it touched them, because a cancelled run is not an answer
   * about any path.
   *
   * A fresh family is written even with zero entries: the old carrier is
   * unreadable, so leaving it in place would keep cloud deletion paused
   * forever even though nothing is left to explain. An empty valid family with
   * `everEnabled` is the truthful state — the feature was used and no release
   * remains — and it lets ordinary cloud deletion resume.
   */
  public async rebuildCloudOnlyRecoveryRecords(
    requested: readonly string[],
  ): Promise<boolean> {
    const state = this.state;
    if (!state) return false;
    const remoteByPath = new Map(
      state.remoteSnapshot.map((entry) => [entry.path, entry]),
    );
    const entries: Array<Parameters<typeof state.recordCloudOnlyFile>[0]> = [];
    for (const path of requested) {
      if (this.app.vault.getAbstractFileByPath(path) !== null) continue;
      const remote = remoteByPath.get(path);
      if (!remote) continue; // Cloud copy is gone; nothing to explain.
      const now = Date.now();
      entries.push({
        version: 1,
        remoteId: remote.driveId,
        path,
        size: remote.size,
        eTag: remote.eTag,
        ...(remote.cTag ? { cTag: remote.cTag } : {}),
        ...(remote.sha256Hash ? { sha256Hash: remote.sha256Hash } : {}),
        recordedAt: now,
        lastRemoteSeenAt: now,
        source: "never-downloaded",
      });
    }
    const scope = state.remoteScope;
    if (!scope) return false;
    let family = emptyCloudOnlyRecordsV1(scope);
    family = { ...family, everEnabled: true };
    for (const entry of entries) {
      const next = upsertCloudOnlyEntryV1(family, entry);
      // All-or-nothing: a partially rebuilt family would leave some known
      // absences unprotected while clearing the corrupt flag, authorising the
      // ordinary round to delete their cloud copies. Abort and keep the brake.
      if (!next) {
        this.diag.warn(
          "state",
          "cloud-only recovery record rebuild refused: candidate could not be recorded",
          { path: entry.path, requested: requested.length },
        );
        return false;
      }
      family = next;
    }
    try {
      await state.replaceCloudOnlyRecords(family);
      return true;
    } catch (error) {
      this.diag.warn("state", "cloud-only recovery record write failed", {
        error: describeError(error),
      });
      return false;
    }
  }

  /**
   * Decide whether this file may be released right now, without side effects.
   * Used by both the menu (to decide whether to show the entry) and the action
   * (to re-check right before deleting) — the same rule object in both places,
   * so a menu that appears can never disagree with what the action does.
   *
   * `localHash` is optional because reading and hashing the file costs I/O.
   * The menu passes `undefined` and skips the byte comparison (it only needs a
   * "maybe usable" answer); the action hashes the real bytes before deleting.
   */
  public evaluateEvictionFor(
    file: TFile,
    state: StateManager,
    localHash?: string,
  ): { ok: true } | { ok: false; reason: string } {
    // A partially loaded state (auth not settled, V2 not active, narrow test
    // double) cannot answer "is this pair settled". Refusing keeps the menu
    // entry hidden instead of offering an action that would then fail.
    if (typeof state.getBaseEntry !== "function") {
      return { ok: false, reason: "no-committed-base" };
    }
    const base = state.getBaseEntry(file.path);
    const remote = state.remoteSnapshot?.find(
      (entry) => entry.path === file.path,
    );
    return evaluateCloudOnlyEvictionV1({
      path: file.path,
      size: file.stat.size,
      localHash,
      stableIdentity: !this.isWebDavSyncActive(),
      baseHash: base?.hash,
      baseSize: base?.size,
      // A path outside the sync scope is absent from the filtered remote
      // snapshot by construction; the eligibility must say that before it
      // compares the pair, or it reports "cloud copy changed" for a path the
      // plugin never observed.
      outsideSyncScope:
        this.scanner?.isPathOutsideSyncScope?.(file.path, file.stat.size) === true,
      // The record has to describe the cloud as it is now. Comparing the
      // version token is enough: a changed eTag/cTag means the pair is not
      // settled, whatever the bytes say.
      remoteMatchesBase: Boolean(base && remote && remote.eTag === base.eTag),
      alreadyReleased: state.cloudOnlyPaths.includes(file.path),
      recordsUnreadable: state.cloudOnlyRecordsCorrupt,
      openInLeaf: this.isFileOpenInAnyLeaf(file),
      pendingWorkOnPath: this.hasPendingWorkOnPath(file.path, state),
    });
  }

  /**
   * Short, human reason for a blocked release, used as the disabled menu item's
   * title. Kept to one clause so it reads inside a menu row.
   */
  public evictionBlockedReason(reason: string): string {
    switch (reason) {
      case "below-min-size":
        return this.i18n.t("cloudOnly.blocked.tooSmall");
      case "markdown-note":
        return this.i18n.t("cloudOnly.blocked.note");
      case "out-of-scope":
        return this.i18n.t("cloudOnly.blocked.outOfScope");
      case "path-not-eligible":
        return this.i18n.t("cloudOnly.blocked.reserved");
      case "no-committed-base":
        return this.i18n.t("cloudOnly.blocked.noBaseline");
      case "local-differs-from-base":
        return this.i18n.t("cloudOnly.blocked.localChanged");
      case "remote-moved-since-base":
        return this.i18n.t("cloudOnly.blocked.remoteChanged");
      case "open-in-a-leaf":
        return this.i18n.t("cloudOnly.blocked.openNow");
      case "pending-work-on-path":
        return this.i18n.t("cloudOnly.blocked.pendingWork");
      case "already-released":
        return this.i18n.t("cloudOnly.blocked.alreadyReleased");
      case "records-unreadable":
        return this.i18n.t("cloudOnly.blocked.recordsUnreadable");
      case "not-stable-identity":
        return this.i18n.t("cloudOnly.blocked.webdav");
      default:
        return this.i18n.t("cloudOnly.blocked.generic");
    }
  }

  /** A file the host is currently displaying must not vanish under its leaf. */
  private isFileOpenInAnyLeaf(file: TFile): boolean {
    let open = false;
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (open) return;
      const view = leaf.view as { file?: { path?: string } | null };
      if (view.file?.path === file.path) open = true;
    });
    return open;
  }

  /** Conflicts, pending deletes and unsettled mutations all mean "not settled". */
  private hasPendingWorkOnPath(path: string, state: StateManager): boolean {
    return state.pendingIssues.some((issue) => issue.path === path)
      || state.pendingConflicts.some((item) => item.path === path);
  }

  /**
   * Release this file's local bytes, keeping the cloud copy.
   *
   * Order is the whole safety property: **record first, delete second**. A
   * crash between the two leaves a record with the local file still present,
   * which the next round treats as "release abandoned" and clears. The reverse
   * order would leave an unexplained local absence — the shape that deletes
   * the cloud copy.
   */
  public async releaseLocalFileToCloud(
    file: TFile,
    state: StateManager,
  ): Promise<void> {
    // Hash the real bytes before deciding: the menu could only do a cheap
    // pre-check, and this is the point where an unsynced local edit would be
    // destroyed if it went unnoticed.
    const inspection = this.scanner
      ? await this.scanner.inspectFile(file.path)
      : null;
    // Anything other than a clean read means we do not know what the local
    // bytes are; releasing on a guess is exactly the loss this rule prevents.
    if (!inspection || inspection.status !== "present" || !inspection.entry) {
      this.showCloudOnlyNotice(
        this.i18n.t("cloudOnly.notice.notEligible"),
      );
      return;
    }
    const localHash = inspection.entry.hash;
    const eligibility = this.evaluateEvictionFor(file, state, localHash);
    if (!eligibility.ok) {
      this.showCloudOnlyNotice(
        this.i18n.t("cloudOnly.notice.notEligible"),
      );
      this.diag.log("execute", "release refused", {
        path: file.path,
        reason: eligibility.reason,
      });
      return;
    }
    const remote = state.remoteSnapshot?.find(
      (entry) => entry.path === file.path,
    );
    if (!remote) {
      this.showCloudOnlyNotice(
        this.i18n.t("cloudOnly.notice.notEligible"),
      );
      return;
    }
    const base = state.getBaseEntry(file.path);
    // Confirmation before anything irreversible (2026-12-01 user decision:
    // two sentences, nothing else). The first sentence states the scope — this
    // device's bytes are deleted, the cloud copy and other devices are not —
    // and stands in for the longer "permanent delete / trash / cloud copy
    // stays" wording it replaced: four short paragraphs said the same thing
    // twice. The reference line appears only when the count is known and
    // non-zero; an unknown count must not be presented as "no other note uses
    // this".
    const references = this.countCloudOnlyReferences(file.path);
    const confirmed = await new ConfirmModal(
      this.app,
      this.i18n.t("cloudOnly.confirm.release.title"),
      this.i18n.t("cloudOnly.confirm.release.confirm"),
      this.i18n.t("cloudOnly.detail.cancel"),
      (key, params) => this.i18n.t(key, params),
      {
        message: this.i18n.t("cloudOnly.confirm.release.message", {
          name: file.name,
        }),
        lines: [
          ...(references.referenceCount !== undefined
            && references.referenceCount > 0
            ? [
                this.i18n.t("cloudOnly.confirm.release.referenced", {
                  count: references.referenceCount,
                }),
              ]
            : []),
        ],
        danger: "destroy",
      },
    ).awaitConfirm();
    if (!confirmed) return;
    const now = Date.now();
    // 释放前本机时间：列表按「修改时间／创建时间」排序时，虚拟行要靠它停在
    // 原位；取回时也靠修改时间把同一份内容放回同一格（创建时间由宿主按建立
    // 时刻重盖，取回后的创建时间排序仍会移动）。无效值不写，退回云端时间。
    const localMtime = file.stat.mtime;
    const localCtime = file.stat.ctime;
    await state.recordCloudOnlyFile({
      version: 1,
      remoteId: remote.driveId,
      path: file.path,
      size: remote.size,
      eTag: remote.eTag,
      ...(remote.cTag ? { cTag: remote.cTag } : {}),
      ...(remote.sha256Hash ? { sha256Hash: remote.sha256Hash } : {}),
      ...(Number.isFinite(localMtime) && localMtime > 0 ? { localMtime } : {}),
      ...(Number.isFinite(localCtime) && localCtime > 0 ? { localCtime } : {}),
      recordedAt: now,
      lastRemoteSeenAt: now,
      source: "evicted",
    });
    // Permanent delete, not `trashFile` — the one deliberate exception to this
    // codebase's "never bypass the user's trash preference" rule (2026-12-01
    // user decision). Releasing exists to free space; sending the bytes to
    // `.trash/` inside the same vault, or to the OS bin on the same disk,
    // would leave them where they were and make the feature a lie. The user
    // confirmed the delete itself one step above ("将会直接删除") — the copy
    // no longer spells out "not in the trash" since 2026-12-01; the tradeoff
    // was accepted deliberately, see `D2026-12-01`.
    //
    // `vault.delete` (not `adapter.remove`) so the host index, the metadata
    // cache and the delete event all stay in step.
    //
    // This is the only place in the plugin that intentionally ignores the
    // `obsidianmd/prefer-file-manager-trash-file` guideline, and the exception
    // is the feature itself: "release space" and "move to trash" are
    // contradictory. The rule still reports a warning here on purpose — it is
    // the reviewer's reminder that this call is deliberate, not an oversight.
    await this.app.vault.delete(file);
    this.noteSelfLocalPath(file.path);
    // The base entry stays: it is what tells the next round that this path was
    // known and settled, and the release record is what explains its absence.
    void base;
    this.cloudOnlyExplorer?.refresh();
    this.showCloudOnlyNotice(
      this.i18n.t("cloudOnly.notice.released", { name: file.name }),
    );
    this.diag.log("execute", "released local file to cloud-only", {
      path: file.path,
      size: remote.size,
    });
  }
}
