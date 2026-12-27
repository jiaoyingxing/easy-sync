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

import type { App, Plugin, TAbstractFile, TFolder } from "obsidian";
import { addIcon, getIconIds, Menu, Notice, TFile } from "obsidian";
import type { I18n } from "../i18n";
import { describeError } from "../obsidian-compat";
import type { DiagnosticLogger } from "../sync/diagnostic-logger";
import {
  CLOUD_ONLY_MAX_ENTRIES,
  emptyCloudOnlyRecordsV1,
  isCloudOnlyEligiblePath,
  upsertCloudOnlyEntryV1,
  type CloudOnlyEntryV1,
} from "../sync/cloud-only-records";
import {
  cloudOnlyDownloadSizeTier,
  evaluateCloudOnlyEvictionV1,
  resolveCloudOnlyReleaseIconId,
} from "../sync/cloud-only-eviction";
import { countReferencesToMissingPath } from "../sync/cloud-only-references";
import { isPathExcludedByFolders, type LocalScanner } from "../sync/local-scanner";
import type { StateManager } from "../sync/state-manager";
import type { SyncExecutor } from "../sync/sync-executor";
import type { LocalScopeMark, RemoteFileEntry } from "../sync/types";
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
    | "isPathOverMaxFileSize"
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
/** Folder marks are derived; rebuild at most once per window per refresh. */
const FOLDER_MARK_TTL_MS = 500;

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
  /**
   * A sync-path settings transaction has already published the new scope but
   * has not committed its expansion marker yet. The committed index still
   * describes the previous scope, so it proves nothing about the new one.
   */
  scopeTransitionPending: boolean;
  hasCompleteRemoteFileIndex: boolean;
  inScope: boolean;
  remotePresent: boolean;
}>): boolean {
  return !input.hydrating
    && !input.scopeExpansionPending
    && !input.scopeTransitionPending
    && input.hasCompleteRemoteFileIndex
    && input.inScope
    && !input.remotePresent;
}

/** Ancestor folder paths of one vault path, outermost first. */
function folderAncestors(path: string): string[] {
  const parts = path.split("/");
  const ancestors: string[] = [];
  for (let index = 1; index < parts.length; index += 1) {
    ancestors.push(parts.slice(0, index).join("/"));
  }
  return ancestors;
}

/** Last segment of a folder path, for confirmation copy. */
function folderDisplayName(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1) || trimmed;
}

/** Total size of a batch, in the same units the detail card uses. */
function formatReleaseBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

interface CloudOnlyFolderMarksInput {
  /** Released paths (one record each). */
  recordPaths: readonly string[];
  /** Cloud paths in the committed remote index for the current scope. */
  remotePaths: readonly string[];
  /** Files that really exist on disk right now. */
  localPaths: readonly string[];
  /** The remote index is complete for the current scope. */
  completeRemoteIndex: boolean;
  /** A scope expansion is pending, so the remote index is stale by design. */
  scopeExpansionPending: boolean;
}

/**
 * Per-pass lookups shared by every release decision.
 *
 * A folder can hold thousands of files; asking the state manager and the
 * workspace once per file would turn a menu pre-check into O(n²).
 */
interface CloudOnlyEvictionContext {
  remoteByPath: Map<string, RemoteFileEntry>;
  released: Set<string>;
  open: Set<string>;
  pending: Set<string>;
}

/**
 * Folders whose whole file subtree is released, derived from the same
 * per-file records the rows use.
 *
 * A folder is marked only when the proof is complete: it has at least one
 * cloud file, no file exists under it on disk, every cloud path under it has a
 * record (so every row is the healthy "released" state), and no record under
 * it points outside the cloud index (a cloud-missing row keeps the folder
 * unmarked rather than summarising it as healthy). Nothing is stored: the mark
 * disappears the moment a file lands or a record retires.
 *
 * Returns folder path → released file count.
 */
export function cloudOnlyFolderMarks(
  input: CloudOnlyFolderMarksInput,
): Map<string, number> {
  const marks = new Map<string, number>();
  if (!input.completeRemoteIndex || input.scopeExpansionPending) return marks;
  const remote = new Set(input.remotePaths);
  const remoteCount = new Map<string, number>();
  const blueCount = new Map<string, number>();
  const recordCount = new Map<string, number>();
  const localCount = new Map<string, number>();
  const bump = (map: Map<string, number>, folder: string): void => {
    map.set(folder, (map.get(folder) ?? 0) + 1);
  };
  for (const path of input.remotePaths) {
    for (const folder of folderAncestors(path)) bump(remoteCount, folder);
  }
  for (const path of input.recordPaths) {
    for (const folder of folderAncestors(path)) bump(recordCount, folder);
    if (!remote.has(path)) continue;
    for (const folder of folderAncestors(path)) bump(blueCount, folder);
  }
  for (const path of input.localPaths) {
    for (const folder of folderAncestors(path)) bump(localCount, folder);
  }
  for (const [folder, count] of remoteCount) {
    if (count === 0) continue;
    if ((localCount.get(folder) ?? 0) !== 0) continue;
    if ((blueCount.get(folder) ?? 0) !== count) continue;
    if ((recordCount.get(folder) ?? 0) !== count) continue;
    marks.set(folder, count);
  }
  return marks;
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
  /** Derived folder marks, rebuilt at most every {@link FOLDER_MARK_TTL_MS}. */
  private folderMarkCache: { at: number; marks: Map<string, number> } | null = null;
  /**
   * A sync-path settings transaction has published the new scope (the scanner
   * already answers for it) but has not committed the scope-expansion marker
   * yet. Until the marker lands, the committed remote index still describes the
   * previous scope, so none of its absences may be read as "cloud deleted".
   */
  private scopeTransitionPending = false;
  /**
   * Paths a folder release is deleting right now. The batch writes every
   * record before deleting, so reconcile must not read "file still here" as
   * "release abandoned" inside that window: it would drop the record and the
   * following delete would leave an unexplained absence — the shape that
   * deletes the cloud copy.
   */
  private readonly cloudOnlyReleasingPaths = new Set<string>();

  constructor(private readonly ports: CloudOnlyControllerPorts) {}

  /**
   * Open/close the settings-transaction window in which the scope the scanner
   * answers for is ahead of the committed index (see
   * {@link scopeTransitionPending}). Both calls are idempotent; `main` pairs
   * them around the whole commit so a thrown transaction cannot leave the gate
   * closed.
   */
  beginScopeTransition(): void {
    this.scopeTransitionPending = true;
  }

  endScopeTransition(): void {
    this.scopeTransitionPending = false;
  }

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
    | "isPathOverMaxFileSize"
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
    this.folderMarkCache = null;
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
        const reportReleasedMoveBlocked = (): void => {
          this.showCloudOnlyNotice(
            this.i18n.t("cloudOnly.notice.releasedMoveBlocked"),
          );
        };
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
              const scopeExclusion = this.cloudOnlyScopeExclusion(
                entry.path,
                entry.size,
              );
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
                ...(scopeExclusion ? { scopeExclusion } : {}),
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
          onReleasedFileDragBlocked: reportReleasedMoveBlocked,
          onReleasedRenameBlocked: reportReleasedMoveBlocked,
          onReleasedFolderMutationBlocked: reportReleasedMoveBlocked,
          getStatusLabel: (rowState, scopeExclusion) => {
            const key = rowState === "downloading"
              ? "cloudOnly.status.downloading"
              : rowState === "missing"
                ? "cloudOnly.status.missing"
                : scopeExclusion === "folder"
                  ? "cloudOnly.status.releasedScopeExcluded"
                  : scopeExclusion === "size"
                    ? "cloudOnly.status.releasedSizeExcluded"
                    : "cloudOnly.status.released";
            return this.i18n.t(key);
          },
          getScopeMark: (input) => this.scopeMarkFor(input),
          getScopeMarkLabel: (mark) => this.scopeMarkLabel(mark),
          getFolderReleaseMark: (path) => this.folderReleaseMark(path),
          getReleasedFolders: () => this.folderReleaseMarks(),
          onFolderContextMenu: (path, event) => {
            this.openReleasedFolderMenu(path, event);
          },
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
    const scopeExclusion = this.cloudOnlyScopeExclusion(
      record.path,
      record.size,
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
          ...(scopeExclusion ? { scopeExclusion } : {}),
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
    try {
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
      this.refreshExplorer();
      this.showCloudOnlyNotice(
        this.i18n.t("cloudOnly.notice.recordRemoved", { name: path }),
      );
    } catch (error) {
      // Called from a menu item with `void` and from the detail card's outer
      // catch: a storage/probe failure must surface as feedback, not become an
      // unhandled rejection while the row silently stays.
      this.diag.warn("state", "cloud-only record removal failed", {
        path,
        error: describeError(error),
      });
      this.refreshExplorer();
      this.showCloudOnlyNotice(
        this.i18n.t("cloudOnly.notice.removeRecordFailed", { name: path }),
      );
    }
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
        (path) => this.cloudOnlyReleasingPaths.has(path),
      );
      if (!changed) return;
      this.folderMarkCache = null;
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
    // A missing cloud copy has no bytes to fetch: offering download here could
    // only fail or open a card whose sole action is removing the placeholder.
    // Resolve the missing proof before adding the download entry, and reuse it
    // below for the remove-record group.
    const missing = this.cloudOnlyRecordLooksMissing(path);
    if (!missing) {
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
    }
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
            // The method reports its own failures, but keep the promise
            // handled for any unexpected synchronous/early throw.
            void this.removeCloudOnlyRecord(path).catch((error) => {
              this.diag.warn("state", "cloud-only record removal failed", {
                path,
                error: describeError(error),
              });
              this.showCloudOnlyNotice(
                this.i18n.t("cloudOnly.notice.removeRecordFailed", { name: path }),
              );
            });
          });
      });
    }
    menu.showAtMouseEvent(event);
  }

  /** Why a released row is outside the scope now: folder exclusion wins over
   *  the size ceiling; default filename exclusions name no user-facing reason. */
  private cloudOnlyScopeExclusion(
    path: string,
    size: number,
  ): "folder" | "size" | undefined {
    if (this.scanner?.isPathInUserExcludedFolder?.(path) === true) {
      return "folder";
    }
    if (this.scanner?.isPathOverMaxFileSize?.(path, size) === true) {
      return "size";
    }
    return undefined;
  }

  /** `missing` as the list shows it: a complete index for the current scope,
   *  no pending scope expansion, and the path itself inside that scope. */
  private cloudOnlyRecordLooksMissing(
    path: string,
    scopeExpansionPending = this.state?.activeSyncScopeExpansion != null,
  ): boolean {
    const state = this.state;
    if (!state) return false;
    // The released size is the only size this row has: the path is outside the
    // scope when its folder is excluded OR when the device ceiling was lowered
    // below the released size. Both answers must match the release menu, so
    // the scanner's size-aware predicate is used instead of path scope alone.
    const record = state.cloudOnlyRecords?.entries.find(
      (entry) => entry.path === path,
    );
    const outsideSyncScope = record
      ? this.scanner?.isPathOutsideSyncScope?.(path, record.size) === true
      : this.scanner?.shouldSyncPath?.(path) !== true;
    return cloudOnlyRemoteIsMissing({
      hydrating: state.isCloudOnlyHydrating(path),
      scopeExpansionPending,
      scopeTransitionPending: this.scopeTransitionPending,
      hasCompleteRemoteFileIndex: state.hasCompleteRemoteFileIndex === true,
      inScope: !outsideSyncScope,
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
    this.refreshExplorer();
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
    this.refreshExplorer();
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
      this.refreshExplorer();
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
   * Base paths whose absence cannot be explained because the path is outside
   * the current scope.
   *
   * Recovery may rebuild only what it can prove. An out-of-scope path is
   * invisible to the scope-filtered remote index, so treating it as "nothing
   * to explain" and clearing the brake would let an ordinary round delete its
   * cloud copy once the path returns to scope. The safe direction is to keep
   * the brake and leave the family unreadable until the path is back in scope
   * (2026-12-14 / 2026-12-10).
   */
  private cloudOnlyRecoveryBlockedByScope(): string[] {
    const state = this.state;
    const scanner = this.scanner;
    if (!state || !scanner?.isPathOutsideSyncScope) return [];
    const blocked: string[] = [];
    for (const base of state.baseSnapshot) {
      if (!isCloudOnlyEligiblePath(base.path)) continue;
      if (this.app.vault.getAbstractFileByPath(base.path) !== null) continue;
      if (scanner.isPathOutsideSyncScope(base.path, base.size)) {
        blocked.push(base.path);
      }
    }
    return blocked;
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
    if (!state.cloudOnlyRecordsCorrupt) {
      state.cloudOnlyRecoveryBlockedByScope = false;
      return;
    }
    if (state.cloudOnlyRecordsScopeMismatch) {
      state.cloudOnlyRecoveryBlockedByScope = false;
      return;
    }
    if (state.hasCompleteRemoteFileIndex !== true) {
      state.cloudOnlyRecoveryBlockedByScope = false;
      return;
    }
    const blockedByScope = this.cloudOnlyRecoveryBlockedByScope();
    state.cloudOnlyRecoveryBlockedByScope = blockedByScope.length > 0;
    if (blockedByScope.length > 0) {
      this.diag.warn(
        "state",
        "cloud-only recovery refused: out-of-scope absences cannot be proven",
        { count: blockedByScope.length, first: blockedByScope[0] },
      );
      return;
    }
    this.cloudOnlyAutoRecoveryRunning = true;
    try {
      const paths = this.cloudOnlyRecoveryCandidatePaths();
      if (!await this.rebuildCloudOnlyRecoveryRecords(paths)) return;
      // The rebuilt family is authoritative. A round may have filed the
      // device-level row against the old state before this ran; drop it now
      // that the rows themselves explain every remaining absence.
      await state.reconcilePendingIssues([], [""]);
      this.syncView?.render();
      this.refreshExplorer();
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
      this.refreshExplorer();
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
    await this.downloadReleasedPaths(this.cloudOnlyRecoveryCandidatePaths());
  }

  /** Fetch every released file at or below one folder (the folder menu entry). */
  public async downloadReleasedFilesUnder(folderPath: string): Promise<void> {
    const prefix = this.folderPrefix(folderPath);
    if (!prefix) return;
    await this.downloadReleasedPaths(
      this.cloudOnlyRecoveryCandidatePaths().filter((path) =>
        path.startsWith(prefix)),
    );
  }

  private async downloadReleasedPaths(paths: readonly string[]): Promise<void> {
    const state = this.state;
    const executor = this.syncExecutor;
    if (!state || !executor) return;
    // A second gesture while a path is already queued/running must not claim
    // that hydration again: its duplicate executor call is a no-op, and the
    // late "failure" would clear the first download's in-flight marker.
    const requested = paths.filter((path) => !state.isCloudOnlyHydrating(path));
    if (requested.length === 0) return;
    const corrupt = state.cloudOnlyRecordsCorrupt;
    for (const path of requested) state.beginCloudOnlyHydration(path);
    // Same rule as the single fetch: every requested row shows the downloading
    // stage while it waits in the queue, not only once its bytes start moving.
    this.refreshExplorer();
    try {
      const outcomes = await Promise.all(
        requested.map((path) => executor.fetchReleasedFile(path)),
      );
      let landed = 0;
      let cancelled = 0;
      for (let index = 0; index < requested.length; index += 1) {
        const outcome = outcomes[index] ?? { status: "failed" as const };
        const ok =
          outcome.status === "downloaded" || outcome.status === "already-local";
        if (ok) landed += 1;
        if (outcome.status === "cancelled") cancelled += 1;
        await state.finishCloudOnlyHydration(requested[index], ok);
      }
      // Every unlanded path needs a record of its own: either bytes came back,
      // or the path keeps an explicit "not on this device" entry. A failed
      // download that leaves no record would look like a local deletion to the
      // next round (`DECISIONS` 2026-12-03.04).
      if (corrupt) await this.rebuildCloudOnlyRecoveryRecords(requested);
      this.showCloudOnlyNotice(
        this.i18n.t(
          landed === requested.length
            ? "cloudOnly.notice.downloadedAll"
            : cancelled > 0
              // The user stopped the batch; completed files stay on disk and
              // every unlanded file keeps its release record.
              ? "cloudOnly.notice.downloadCancelled"
              : "cloudOnly.notice.downloadFailed",
          { count: requested.length },
        ),
      );
      if (landed < requested.length) {
        this.diag.warn("execute", "some cloud-only downloads did not land", {
          requested: requested.length,
          landed,
          cancelled,
        });
      }
    } finally {
      // Any path left over was already settled above; this only runs on a
      // thrown error, where nothing landed.
      for (const path of requested) {
        if (state.isCloudOnlyHydrating(path)) {
          await state.finishCloudOnlyHydration(path, false);
        }
      }
      this.refreshExplorer();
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
   * `context` lets a folder batch reuse one set of lookups for every file.
   */
  public evaluateEvictionFor(
    file: TFile,
    state: StateManager,
    localHash?: string,
    context?: CloudOnlyEvictionContext,
  ): { ok: true } | { ok: false; reason: string } {
    // A partially loaded state (auth not settled, V2 not active, narrow test
    // double) cannot answer "is this pair settled". Refusing keeps the menu
    // entry hidden instead of offering an action that would then fail.
    if (typeof state.getBaseEntry !== "function") {
      return { ok: false, reason: "no-committed-base" };
    }
    const facts = context ?? this.evictionContext(state);
    const base = state.getBaseEntry(file.path);
    const remote = facts.remoteByPath.get(file.path);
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
      alreadyReleased: facts.released.has(file.path),
      recordsUnreadable: state.cloudOnlyRecordsCorrupt,
      openInLeaf: facts.open.has(file.path),
      pendingWorkOnPath: facts.pending.has(file.path),
    });
  }

  /**
   * Short, human reason for a blocked release, used as the disabled menu item's
   * title. Kept to one clause so it reads inside a menu row.
   */
  public evictionBlockedReason(reason: string): string {
    switch (reason) {
      case "document-file":
        return this.i18n.t("cloudOnly.blocked.document");
      case "unreadable-local":
        return this.i18n.t("cloudOnly.blocked.unreadableLocal");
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

  /**
   * One lookup pass for every release decision in this gesture.
   *
   * `open` mirrors "the host is displaying this file" (a file must not vanish
   * under its leaf); `pending` covers conflicts, pending deletes and unsettled
   * mutations. Both are read once so a folder pre-check stays O(n).
   */
  private evictionContext(state: StateManager): CloudOnlyEvictionContext {
    const remoteByPath = new Map(
      (state.remoteSnapshot ?? []).map((entry) => [entry.path, entry]),
    );
    const released = new Set(state.cloudOnlyPaths ?? []);
    const open = new Set<string>();
    this.app.workspace.iterateAllLeaves((leaf) => {
      const view = leaf.view as { file?: { path?: string } | null };
      if (view.file?.path) open.add(view.file.path);
    });
    const pending = new Set<string>([
      ...(state.pendingIssues ?? []).map((issue) => issue.path),
      ...(state.pendingConflicts ?? []).map((item) => item.path),
    ]);
    return { remoteByPath, released, open, pending };
  }

  /**
   * Add the release entry for a file or a folder to the host file menu.
   *
   * Policy lives here rather than in the assembly root so the file and folder
   * entries stay one rule: WebDAV gets no entry, an eligible target gets the
   * action, and an ineligible one stays visible but disabled with the reason
   * (hiding it made the feature read as broken — 2026-12-01 field feedback).
   */
  public addReleaseMenu(
    menu: Menu,
    target: TAbstractFile | { path: string },
    state: StateManager | null,
    iconId: string,
  ): void {
    if (!state || this.isWebDavSyncActive()) return;
    if (target instanceof TFile) {
      const eligibility = this.evaluateEvictionFor(target, state);
      menu.addItem((item) => {
        const title = eligibility.ok
          ? this.i18n.t("cloudOnly.menu.release")
          : this.i18n.t("cloudOnly.menu.releaseBlocked", {
              reason: this.evictionBlockedReason(eligibility.reason),
            });
        item.setTitle(title).setIcon(iconId).setSection("easy-sync");
        if (!eligibility.ok) {
          item.setDisabled(true);
          return;
        }
        item.onClick(() => {
          void this.releaseLocalFileToCloud(target, state).catch((error) => {
            this.diag.warn("execute", "release local file failed", {
              path: target.path,
              error: describeError(error),
            });
            this.showCloudOnlyNotice(this.i18n.t("cloudOnly.notice.releaseFailed"));
          });
        });
      });
      return;
    }
    const plan = this.planFolderRelease(target, state);
    const releasedHere = this.releasedPathsUnder(target.path).length;
    const fullyReleased = plan.candidates.length === 0
      && releasedHere > 0
      && this.computeFolderReleaseMarks().has(target.path);
    menu.addItem((item) => {
      const eligible = plan.candidates.length > 0;
      const title = eligible
        ? this.i18n.t("cloudOnly.menu.releaseFolder", {
            count: plan.candidates.length,
          })
        : fullyReleased
          ? this.i18n.t("cloudOnly.menu.releaseFolderAll")
          : this.i18n.t("cloudOnly.menu.releaseFolderBlocked", {
              reason: this.folderReleaseBlockedReason(plan, target.path),
            });
      item.setTitle(title).setIcon(iconId).setSection("easy-sync");
      if (!eligible) {
        item.setDisabled(true);
        return;
      }
      item.onClick(() => {
        void this.releaseFolderToCloud(target, state);
      });
    });
    if (releasedHere > 0) {
      menu.addItem((item) => {
        item
          .setTitle(this.i18n.t("cloudOnly.menu.downloadFolder", {
            count: releasedHere,
          }))
          .setIcon("cloud-download")
          .setSection("easy-sync")
          .onClick(() => {
            void this.downloadReleasedFilesUnder(target.path);
          });
      });
    }
  }

  /** Context menu for a projected folder row (the host has no row of its own). */
  public openReleasedFolderMenu(path: string, event: MouseEvent): void {
    const state = this.state;
    if (!state) return;
    const menu = new Menu();
    this.addReleaseMenu(
      menu,
      { path },
      state,
      resolveCloudOnlyReleaseIconId({ getIconIds, addIcon }),
    );
    menu.showAtMouseEvent(event);
  }

  /** Why a folder has no releasable file; one clause, for the disabled title. */
  private folderReleaseBlockedReason(
    plan: { skipped: Map<string, number> },
    path: string,
  ): string {
    if (this.scanner?.isPathInUserExcludedFolder?.(path) === true) {
      return this.i18n.t("cloudOnly.blocked.outOfScope");
    }
    const skipped = [...plan.skipped.entries()].filter(([, count]) => count > 0);
    if (skipped.length > 0
      && skipped.every(([reason]) => reason === "out-of-scope")) {
      return this.i18n.t("cloudOnly.blocked.outOfScope");
    }
    if (skipped.some(([reason]) => reason === "records-unreadable")) {
      return this.i18n.t("cloudOnly.blocked.recordsUnreadable");
    }
    return this.i18n.t("cloudOnly.folderRelease.empty");
  }

  /** Released paths strictly below one folder. */
  private releasedPathsUnder(path: string): string[] {
    const prefix = this.folderPrefix(path);
    if (!prefix) return [];
    return (this.state?.cloudOnlyPaths ?? []).filter((released) =>
      released.startsWith(prefix));
  }

  /**
   * Cheap pre-check for a folder: which files pass every rule that does not
   * need the local bytes, plus why the rest were skipped.
   */
  public planFolderRelease(
    folder: Pick<TFolder, "path">,
    state: StateManager,
  ): {
    candidates: TFile[];
    skipped: Map<string, number>;
    totalBytes: number;
  } {
    const prefix = this.folderPrefix(folder.path);
    const candidates: TFile[] = [];
    const skipped = new Map<string, number>();
    let totalBytes = 0;
    if (!prefix) return { candidates, skipped, totalBytes };
    const context = this.evictionContext(state);
    for (const file of this.app.vault.getFiles()) {
      if (!file.path.startsWith(prefix)) continue;
      const eligibility = this.evaluateEvictionFor(
        file,
        state,
        undefined,
        context,
      );
      if (!eligibility.ok) {
        skipped.set(
          eligibility.reason,
          (skipped.get(eligibility.reason) ?? 0) + 1,
        );
        continue;
      }
      candidates.push(file);
      totalBytes += file.stat.size;
    }
    return { candidates, skipped, totalBytes };
  }

  /**
   * Release every eligible file under one folder.
   *
   * Same safety order as the single-file action — hash the real bytes, write
   * every record in one family generation, then delete — with three additions:
   * a batch that cannot fit the record ceiling is refused before anything is
   * touched; `beginCloudOnlyRelease` keeps reconcile from clearing records
   * while the batch is still deleting; and files whose delete failed get their
   * record removed again immediately, so a half-finished batch cannot leave a
   * released-looking row for bytes that are still here.
   */
  public async releaseFolderToCloud(
    folder: Pick<TFolder, "path">,
    state: StateManager,
  ): Promise<void> {
    const plan = this.planFolderRelease(folder, state);
    if (plan.candidates.length === 0) {
      this.showCloudOnlyNotice(
        this.i18n.t("cloudOnly.notice.releaseFolderNothing"),
      );
      return;
    }
    const currentCount = state.cloudOnlyRecords?.entries.length ?? 0;
    if (currentCount + plan.candidates.length > CLOUD_ONLY_MAX_ENTRIES) {
      this.showCloudOnlyNotice(this.i18n.t("cloudOnly.notice.releaseLimit"));
      return;
    }
    const context = this.evictionContext(state);
    const ready: Array<{ file: TFile; entry: CloudOnlyEntryV1 }> = [];
    const skipped = new Map(plan.skipped);
    for (const file of plan.candidates) {
      const inspection = this.scanner
        ? await this.scanner.inspectFile(file.path)
        : null;
      if (!inspection || inspection.status !== "present" || !inspection.entry) {
        skipped.set(
          "unreadable-local",
          (skipped.get("unreadable-local") ?? 0) + 1,
        );
        continue;
      }
      const eligibility = this.evaluateEvictionFor(
        file,
        state,
        inspection.entry.hash,
        context,
      );
      if (!eligibility.ok) {
        skipped.set(
          eligibility.reason,
          (skipped.get(eligibility.reason) ?? 0) + 1,
        );
        continue;
      }
      const remote = context.remoteByPath.get(file.path);
      if (!remote) continue;
      ready.push({ file, entry: this.buildReleaseEntry(file, remote) });
    }
    if (ready.length === 0) {
      this.showCloudOnlyNotice(
        this.i18n.t("cloudOnly.notice.releaseFolderNothing"),
      );
      return;
    }
    const totalBytes = ready.reduce((sum, item) => sum + item.entry.size, 0);
    const skips = this.describeFolderReleaseSkips(skipped);
    const confirmed = await new ConfirmModal(
      this.app,
      this.i18n.t("cloudOnly.confirm.releaseFolder.title"),
      this.i18n.t("cloudOnly.confirm.release.confirm"),
      this.i18n.t("cloudOnly.detail.cancel"),
      (key, params) => this.i18n.t(key, params),
      {
        message: this.i18n.t("cloudOnly.confirm.releaseFolder.message", {
          name: folderDisplayName(folder.path),
          count: ready.length,
          size: formatReleaseBytes(totalBytes),
        }),
        lines: [
          this.i18n.t("cloudOnly.confirm.releaseFolder.kept"),
          ...(skips
            ? [
                this.i18n.t("cloudOnly.confirm.releaseFolder.skipped", {
                  count: skips.count,
                  reasons: skips.text,
                }),
              ]
            : []),
        ],
        danger: "destroy",
      },
    ).awaitConfirm();
    if (!confirmed) return;

    const paths = ready.map((item) => item.file.path);
    const failed: string[] = [];
    let released = 0;
    this.beginCloudOnlyRelease(paths);
    try {
      await state.recordCloudOnlyFiles(ready.map((item) => item.entry));
    } catch (error) {
      this.endCloudOnlyRelease(paths);
      this.diag.warn("state", "folder release record write failed", {
        folder: folder.path,
        error: describeError(error),
      });
      this.showCloudOnlyNotice(this.i18n.t("cloudOnly.notice.releaseFailed"));
      return;
    }
    try {
      for (const item of ready) {
        try {
          // Same deliberate permanent-removal exception as the single-file
          // release below: releasing exists to free space, so the bytes must
          // leave this device rather than move into the in-vault trash.
          // Vault.delete(file) is exactly adapter.remove(file.path) on the
          // host; calling the adapter directly keeps that behavior while not
          // suggesting the preferred FileManager.trashFile path.
          await this.app.vault.adapter.remove(item.file.path);
          this.noteSelfLocalPath(item.file.path);
          released += 1;
        } catch (error) {
          failed.push(item.file.path);
          this.diag.warn("execute", "folder release delete failed", {
            path: item.file.path,
            error: describeError(error),
          });
        }
      }
      if (failed.length > 0) {
        // Only drop the record for a path whose bytes are provably still
        // here. A rejected delete may still have removed the file; dropping
        // its record then would leave an unexplained absence — the shape that
        // deletes the cloud copy. A record for a present file is harmless:
        // the next reconcile clears it.
        const stillPresent: string[] = [];
        for (const path of failed) {
          let present = true;
          try {
            present = this.app.vault.getAbstractFileByPath(path) !== null;
          } catch {
            present = true;
          }
          if (present) stillPresent.push(path);
        }
        if (stillPresent.length > 0) {
          try {
            await state.removeCloudOnlyFiles(stillPresent);
          } catch (error) {
            this.diag.warn("state", "folder release record rollback failed", {
              error: describeError(error),
            });
          }
        }
      }
    } finally {
      this.endCloudOnlyRelease(paths);
      this.folderMarkCache = null;
      this.cloudOnlyExplorer?.refresh();
    }
    this.showCloudOnlyNotice(
      released === ready.length
        ? this.i18n.t("cloudOnly.notice.releasedFolder", { count: released })
        : this.i18n.t("cloudOnly.notice.releasedFolderPartial", {
            count: released,
            failed: ready.length - released,
          }),
    );
    this.diag.log("execute", "released folder to cloud-only", {
      folder: folder.path,
      requested: ready.length,
      released,
      failed: failed.length,
    });
  }

  /**
   * The folder mark shown on the host's own folder row.
   *
   * Derived, never stored: see {@link cloudOnlyFolderMarks}. Returns `null`
   * when the proof is incomplete, so the row simply looks ordinary.
   */
  public folderReleaseMark(path: string): { label: string } | null {
    if (this.isWebDavSyncActive()) return null;
    const count = this.folderReleaseMarks().get(path);
    if (count === undefined) return null;
    return {
      label: this.i18n.t("cloudOnly.folderMark.label", { count }),
    };
  }

  /**
   * Keep a folder shell when the host deletes a folder that still holds
   * released files.
   *
   * A released **file** has no vault object, so the host offers no Delete for
   * it: its virtual row owns the destructive entry. A folder with the same
   * content is a real `TFolder`, so the host's Delete removes it like any
   * other folder, taking away the container the virtual rows live in. The same
   * happens to a **mixed** folder (some files released, some still local): the
   * rows inside belong to the released files, and the user's delete is about
   * the local tree, not about those cloud copies.
   *
   * Rebuild the shell (and the folders those rows need) and explain the two
   * valid gestures instead of letting a local-only gesture turn into cloud
   * work. The membership test below is deliberately read from the records, not
   * from the derived folder marks: marks need a complete remote index and are
   * empty during a scope transition, which is exactly when this protection
   * must not lapse.
   *
   * Returns `true` when this deletion was such a folder and the shell was
   * restored; the caller must then skip its ordinary delete bookkeeping.
   */
  public keepReleasedFolderOnDelete(path: string): boolean {
    const folder = path.replace(/\/+$/, "");
    if (!folder || folder === "/") return false;
    if (this.isWebDavSyncActive()) return false;
    const family = this.state?.cloudOnlyRecords;
    if (!family || this.state?.cloudOnlyRecordsCorrupt) return false;
    const prefix = `${folder}/`;
    if (!family.entries.some((entry) => entry.path.startsWith(prefix))) {
      return false;
    }
    // The decision must be synchronous: the delete event's bookkeeping runs
    // immediately after this call, and an await here would reorder it.
    void this.restoreReleasedFolderShell(folder);
    return true;
  }

  /** Rebuild the empty (hidden) shell of one fully released folder. */
  public async restoreReleasedFolderShell(folder: string): Promise<void> {
    const entries = this.state?.cloudOnlyRecords?.entries ?? [];
    const prefix = `${folder}/`;
    const directories = new Set<string>([folder]);
    for (const entry of entries) {
      if (!entry.path.startsWith(prefix)) continue;
      const parts = entry.path.split("/");
      for (let index = 1; index < parts.length; index += 1) {
        directories.add(parts.slice(0, index).join("/"));
      }
    }
    const ordered = [...directories].sort((left, right) => {
      const depth = left.split("/").length - right.split("/").length;
      return depth !== 0 ? depth : left.localeCompare(right);
    });
    for (const directory of ordered) {
      try {
        if (this.app.vault.getAbstractFileByPath(directory) !== null) continue;
        await this.app.vault.createFolder(directory);
      } catch (error) {
        // Keep going: the cloud must not be touched because one shell could
        // not be rebuilt. The warning names the folder for a later repair.
        this.diag.warn("lifecycle", "released folder shell could not be restored", {
          path: directory,
          error: describeError(error),
        });
      }
    }
    this.folderMarkCache = null;
    this.cloudOnlyExplorer?.refresh();
    this.showCloudOnlyNotice(this.i18n.t("cloudOnly.notice.folderKept"));
    this.diag.log("lifecycle", "kept released folder shell after host delete", {
      path: folder,
      directories: ordered.length,
    });
  }

  /**
   * Adopt "deleted while its folder was excluded" files as cloud-only rows.
   *
   * `main` calls this inside the sync-path settings transaction, right after
   * the candidate scope is published (so the scanner answers for it) and
   * before the change commits. A path that was under a folder exclusion, is in
   * scope now, still has a committed anchor and a cloud copy, but has no local
   * file, was deleted by the user while sync was not looking. The user's rule
   * (2026-12-14) is that such a delete must leave the cloud alone: record it as
   * `never-downloaded`, so the planner suppresses every action for it, the file
   * list shows a cloud-only row, and nothing is fetched automatically.
   *
   * Returns the number of adopted paths. Throws when the record write is
   * rejected: the settings transaction then aborts instead of un-excluding
   * paths whose cloud copies would suddenly become deletable.
   */
  public async adoptOutOfScopeDeletes(
    previousExcludedFolders: readonly string[],
  ): Promise<number> {
    if (previousExcludedFolders.length === 0) return 0;
    if (this.isWebDavSyncActive()) return 0;
    const state = this.state;
    if (!state || state.cloudOnlyRecordsCorrupt) return 0;
    const envelope = state.peekCommittedV2Envelope();
    if (!envelope) return 0;
    const existing = new Set(state.cloudOnlyPaths ?? []);
    const remoteByPath = new Map(
      (state.remoteSnapshot ?? []).map((entry) => [entry.path, entry]),
    );
    const now = Date.now();
    const entries: CloudOnlyEntryV1[] = [];
    for (const anchor of Object.values(envelope.anchors?.byAnchorId ?? {})) {
      const path = anchor.lastPath;
      const remoteId = anchor.remoteId;
      if (!path || !remoteId || existing.has(path)) continue;
      // Only a path that was outside a folder exclusion can have been deleted
      // while sync was not responsible for it.
      if (!isPathExcludedByFolders(path, previousExcludedFolders)) continue;
      if (this.scanner?.shouldSyncPath?.(path) !== true) continue;
      if (this.app.vault.getAbstractFileByPath(path) !== null) continue;
      const remote = remoteByPath.get(path);
      const eTag = remote?.eTag ?? anchor.remoteETag;
      if (!eTag) continue;
      const cTag = remote?.cTag ?? anchor.remoteCTag;
      entries.push({
        version: 1,
        remoteId,
        path,
        size: remote?.size ?? anchor.size,
        eTag,
        ...(cTag ? { cTag } : {}),
        // The anchor's content hash is the strong (SHA-256) baseline; only a
        // shape that actually is one may claim the record's hash field.
        ...(anchor.contentHash && /^[0-9a-f]{64}$/i.test(anchor.contentHash)
          ? { sha256Hash: anchor.contentHash.toLowerCase() }
          : {}),
        recordedAt: now,
        lastRemoteSeenAt: now,
        source: "never-downloaded",
      });
    }
    if (entries.length === 0) return 0;
    await state.recordCloudOnlyFiles(entries);
    // A folder deleted while excluded has no local container for its rows.
    // The cloud folder was never deleted, so recreating it locally restores
    // exactly the shape the user expects: the folder plus "仅云端" rows.
    await this.restoreMissingFoldersFor(entries.map((entry) => entry.path));
    this.folderMarkCache = null;
    this.cloudOnlyExplorer?.refresh();
    this.showCloudOnlyNotice(
      this.i18n.t("cloudOnly.notice.adoptedOutOfScopeDeletes", {
        count: entries.length,
      }),
    );
    this.diag.log("state", "adopted out-of-scope deletes as cloud-only rows", {
      count: entries.length,
      first: entries[0]?.path,
    });
    return entries.length;
  }

  /** Recreate the (in-scope) folders that hold the adopted rows. */
  private async restoreMissingFoldersFor(
    paths: readonly string[],
  ): Promise<void> {
    const directories = new Set<string>();
    for (const path of paths) {
      const parts = path.split("/");
      for (let index = 1; index < parts.length; index += 1) {
        directories.add(parts.slice(0, index).join("/"));
      }
    }
    const ordered = [...directories]
      .filter((directory) => {
        try {
          return this.app.vault.getAbstractFileByPath(directory) === null;
        } catch {
          return false;
        }
      })
      .sort((left, right) => {
        const depth = left.split("/").length - right.split("/").length;
        return depth !== 0 ? depth : left.localeCompare(right);
      });
    for (const directory of ordered) {
      try {
        await this.app.vault.createFolder(directory);
      } catch (error) {
        // Keep going: one missing shell costs a row, not the protection.
        this.diag.warn("lifecycle", "adopted delete folder shell failed", {
          path: directory,
          error: describeError(error),
        });
      }
    }
  }

  private folderReleaseMarks(): Map<string, number> {
    const now = Date.now();
    if (
      this.folderMarkCache
      && now - this.folderMarkCache.at < FOLDER_MARK_TTL_MS
    ) {
      return this.folderMarkCache.marks;
    }
    const marks = this.computeFolderReleaseMarks();
    this.folderMarkCache = { at: now, marks };
    return marks;
  }

  private computeFolderReleaseMarks(): Map<string, number> {
    const state = this.state;
    const usable = state != null
      && !state.cloudOnlyRecordsCorrupt
      && state.hasCompleteRemoteFileIndex
      && state.activeSyncScopeExpansion == null
      && !this.scopeTransitionPending;
    const marks = usable
      ? cloudOnlyFolderMarks({
          recordPaths: (state.cloudOnlyRecords?.entries ?? [])
            .map((entry) => entry.path),
          remotePaths: state.remoteSnapshot.map((entry) => entry.path),
          localPaths: this.app.vault.getFiles().map((file) => file.path),
          completeRemoteIndex: true,
          scopeExpansionPending: false,
        })
      : new Map<string, number>();
    return marks;
  }

  private folderPrefix(path: string): string {
    const trimmed = path.replace(/\/+$/, "");
    if (!trimmed) return "";
    return `${trimmed}/`;
  }

  private beginCloudOnlyRelease(paths: readonly string[]): void {
    for (const path of paths) this.cloudOnlyReleasingPaths.add(path);
  }

  private endCloudOnlyRelease(paths: readonly string[]): void {
    for (const path of paths) this.cloudOnlyReleasingPaths.delete(path);
  }

  private buildReleaseEntry(
    file: TFile,
    remote: RemoteFileEntry,
  ): CloudOnlyEntryV1 {
    const now = Date.now();
    // 释放前本机时间：列表按「修改时间／创建时间」排序时，虚拟行要靠它停在
    // 原位；取回时也靠修改时间把同一份内容放回同一格（创建时间由宿主按建立
    // 时刻重盖，取回后的创建时间排序仍会移动）。无效值不写，退回云端时间。
    const localMtime = file.stat.mtime;
    const localCtime = file.stat.ctime;
    return {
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
    };
  }

  private describeFolderReleaseSkips(
    skipped: Map<string, number>,
  ): { count: number; text: string } | null {
    const entries = [...skipped.entries()].filter(([, count]) => count > 0);
    if (entries.length === 0) return null;
    entries.sort((left, right) => right[1] - left[1]);
    const separator = this.i18n.t("general.listSeparator");
    return {
      count: entries.reduce((sum, [, count]) => sum + count, 0),
      text: entries
        .map(([reason, count]) =>
          this.i18n.t("cloudOnly.folderRelease.skipItem", {
            reason: this.evictionBlockedReason(reason),
            count,
          }))
        .join(separator),
    };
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
    // The in-flight mark keeps reconcile from clearing this record in the
    // (small) window between the write and the delete.
    this.beginCloudOnlyRelease([file.path]);
    try {
      await state.recordCloudOnlyFile(this.buildReleaseEntry(file, remote));
      // Permanent delete, not `trashFile` — the one deliberate exception to this
      // codebase's "never bypass the user's trash preference" rule (2026-12-01
      // user decision). Releasing exists to free space; sending the bytes to
      // `.trash/` inside the same vault, or to the OS bin on the same disk,
      // would leave them where they were and make the feature a lie. The user
      // confirmed the delete itself one step above ("将会直接删除") — the copy
      // no longer spells out "not in the trash" since 2026-12-01; the tradeoff
      // was accepted deliberately, see `D2026-12-01`.
      //
      // Vault.delete(file) is exactly `await adapter.remove(file.path)` on the
      // host (verified live 2026-12-18), so the adapter call preserves the same
      // host notification path without suggesting the trash preference route.
      await this.app.vault.adapter.remove(file.path);
      this.noteSelfLocalPath(file.path);
    } finally {
      this.endCloudOnlyRelease([file.path]);
    }
    // The base entry stays: it is what tells the next round that this path was
    // known and settled, and the release record is what explains its absence.
    this.folderMarkCache = null;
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
