/**
 * 更新提醒控制器（update reminder controller）。
 *
 * 承接更新提示行所需的全部状态与节奏：启动/24h 检查、安装版 manifest 快读、
 * 1s 侧栏可见性轮询、更新说明缓存与「稍后/跳过」 snooze；包括 Review 批次
 * 加入的卸载续段闸（取数/读盘晚到不得写状态、刷新或重排定时器）。
 *
 * 边界：侧栏行渲染、更新页交还宿主与设置/诊断接线仍留在装配根，经同名端口
 * 回调进入；本模块不 import `src/main.ts`，不持有插件实例。所有状态均为本簇
 * 私有，不涉及同步写盘、状态管理器或恢复链。
 *
 * 原 `main.ts` 的字段与 15 个方法逐字搬移（2026-12-21 源码可持续健康收口）；
 * 外部调用面保留同名公开包装，搬前行为测试与新增直接模块测试共同钉住。
 */
import { requestUrl, type App, type PluginManifest } from "obsidian";
import type { DiagnosticLogger } from "../sync/diagnostic-logger";
import type { SyncExecutor } from "../sync/sync-executor";
import {
  fetchLatestStableVersion,
  isUpdateCheckDue,
  isNewerVersion,
  isUpdateReminderSuppressed,
  loadUpdateCheckState,
  parseManifestVersion,
  resolveNextUpdateCheckDelay,
  resolveSkippedUpdateCheckDelay,
  saveUpdateCheckState,
  seedUpdateCheckStateFromLegacyPluginData,
  shouldShowUpdateReminder,
  SNOOZE_DURATION_MS,
  UPDATE_CHECK_COLD_START_INTERVAL_MS,
  UPDATE_CHECK_INTERVAL_MS,
  type UpdateCheckStorage,
  type UpdateReminderSnooze,
} from "../update-check";
import {
  fetchPendingUpdateNotes,
  resolveUpdateNotesDisplayState,
  type UpdateNotesDisplayState,
  type UpdateReleaseNote,
} from "../update-notes";
import {
  getConfigDir,
  getEasySyncInstalledManifestFile,
} from "../obsidian-compat";
import type { EasySyncSyncView } from "./sync-view";

const INSTALLED_MANIFEST_REREAD_MS = 10_000;
const UPDATE_PROMPT_WATCH_INTERVAL_MS = 1_000;
const UPDATE_PROMPT_WATCH_WINDOW_MS = 5 * 60 * 1000;
const UPDATE_PROMPT_WATCH_UPDATE_PAGE_WINDOW_MS = 10 * 60 * 1000;

/** 控制器与装配根之间的活读取口；构造时不快照任何值。 */
export interface UpdateReminderControllerPorts {
  getApp(): App;
  getManifest(): PluginManifest;
  getDiag(): Pick<DiagnosticLogger, "log">;
  getSyncView(): Pick<EasySyncSyncView, "render" | "refreshUpdateNotes"> | null;
  getSettingsTab(): { refreshSyncState(): void } | null;
  getSyncExecutor(): Pick<SyncExecutor, "isRunning"> | null;
  isSyncEntryInProgress(): boolean;
  isUnloaded(): boolean;
}

export class UpdateReminderController {
  constructor(private readonly ports: UpdateReminderControllerPorts) {}

  // ---- 端口的同名 getter；方法体因此可逐字保留 ----

  private get app(): App { return this.ports.getApp(); }
  private get manifest(): PluginManifest { return this.ports.getManifest(); }
  private get diag(): Pick<DiagnosticLogger, "log"> { return this.ports.getDiag(); }
  private get syncView(): Pick<EasySyncSyncView, "render" | "refreshUpdateNotes"> | null {
    return this.ports.getSyncView();
  }
  private get settingsTab(): { refreshSyncState(): void } | null {
    return this.ports.getSettingsTab();
  }
  private get syncExecutor(): Pick<SyncExecutor, "isRunning"> | null {
    return this.ports.getSyncExecutor();
  }
  private get isSyncEntryInProgress(): boolean {
    return this.ports.isSyncEntryInProgress();
  }
  private get unloaded(): boolean { return this.ports.isUnloaded(); }

  /** 当前 24h 检查定时器句柄；供 main 卸载清理与直接模块测试读取。 */
  get updateCheckTimerHandle(): number | null { return this.updateCheckTimer; }

  /** 卸载清理：清 24h 检查定时器与侧栏快读轮询（顺序与旧 main.onunload 相同）。 */
  dispose(): void {
    if (this.updateCheckTimer !== null) {
      window.clearTimeout(this.updateCheckTimer);
      this.updateCheckTimer = null;
    }
    this.stopUpdatePromptWatch();
  }

  /** 设置加载时重读设备侧更新记账；由 main.loadSyncSettings 调用。 */
  loadPersistedUpdateState(data: Record<string, unknown> | null): void {
    const deviceUpdateState = loadUpdateCheckState(this.updateDeviceStorage());
    const legacyUpdateState = seedUpdateCheckStateFromLegacyPluginData(data);
    this.updateLastCheckAt = deviceUpdateState.lastCheckAt
      ?? legacyUpdateState.lastCheckAt;
    this.updateLastKnownLatest = deviceUpdateState.lastKnownLatest
      ?? legacyUpdateState.lastKnownLatest;
    const storedUpdateSnooze = deviceUpdateState.snooze
      ?? legacyUpdateState.snooze;
    if (storedUpdateSnooze) {
      this.updateSnooze = storedUpdateSnooze;
    }
  }

  // ════ Update reminder (方案单 20260915-0025) ════
  // Prompt-only update notice: this plugin never downloads or writes its own
  // bundle (host policy forbids self-install); it only surfaces a sidebar row
  // handing the user to Obsidian's own plugin update page. Every check
  // failure stays silent and touches nothing.

  private updateLastCheckAt: number | null = null;
  private updateLastKnownLatest: string | null = null;
  private updateSnooze: UpdateReminderSnooze | null = null;
  private updateCheckTimer: number | null = null;
  /** Row-visible fast watch for the installed manifest (see the interval
   *  constants above). Armed only while the reminder can actually show; the
   *  deadline keeps it from becoming a permanent background poll. */
  private updatePromptWatchTimer: number | null = null;
  private updatePromptWatchUntil = 0;
  /** Inline release-notes read for the sidebar update row. One cache entry per
   *  published latest; the request itself only starts when the row renders. */
  private updateNotesCache: {
    latest: string;
    notes: readonly UpdateReleaseNote[];
  } | null = null;
  private updateNotesError: { latest: string } | null = null;
  private updateNotesLoad: { latest: string } | null = null;
  /** Version written in the plugin folder's manifest.json; unlike
   *  `this.manifest.version` it advances without a reload. */
  private installedManifestVersion: string | null = null;
  private installedManifestVersionReadAt = 0;
  private installedManifestVersionReading = false;

  /** Sidebar row model, or null when nothing should be shown. Single source
   *  of truth for both the body-mode gate and the row render. */
  getUpdatePromptState(): { latest: string; current: string } | null {
    const latest = this.updateLastKnownLatest;
    if (!latest) {
      this.stopUpdatePromptWatch();
      return null;
    }
    this.refreshInstalledManifestVersion();
    const prompt = this.computeUpdatePromptState();
    if (prompt) {
      this.ensureUpdatePromptWatch();
    } else {
      this.stopUpdatePromptWatch();
    }
    return prompt;
  }

  /** Force one disk re-read from the row's fast watch or a sync event,
   *  bypassing the render-path throttle. Cheap and safe when no prompt can
   *  show (the private read already gates on the two version facts). */
  refreshUpdatePromptFromDisk(): void {
    this.refreshInstalledManifestVersion(true);
  }

  /** Pure read of the current row model; the disk refresh lives in the
   *  public getter so this can be reused when a refresh settles. */
  private computeUpdatePromptState(): { latest: string; current: string } | null {
    const latest = this.updateLastKnownLatest;
    if (!latest) return null;
    const current = this.manifest.version;
    if (!shouldShowUpdateReminder({
      latest,
      current,
      installed: this.installedManifestVersion,
    })) {
      return null;
    }
    if (isUpdateReminderSuppressed(latest, this.updateSnooze, Date.now())) {
      return null;
    }
    return { latest, current };
  }

  /**
   * The running manifest version only advances on reload; the copy on disk
   * advances the moment an update lands (host update awaiting reload, manual
   * copy, self-sync download). Reading it lets the reminder retire as soon as
   * the files are in place instead of pointing at an update the host can no
   * longer offer. Read failures keep the last known value and never suppress.
   */
  refreshInstalledManifestVersion(force = false): void {
    if (this.unloaded || this.installedManifestVersionReading) return;
    // Only the reminder's own gate needs this read: once the running version
    // matches the published release no row can show, so an idle device does
    // no extra folder reads.
    const latest = this.updateLastKnownLatest;
    if (!latest || !isNewerVersion(latest, this.manifest.version)) return;
    const now = Date.now();
    if (!force && now - this.installedManifestVersionReadAt < INSTALLED_MANIFEST_REREAD_MS) {
      return;
    }
    this.installedManifestVersionReadAt = now;
    this.installedManifestVersionReading = true;
    const manifestFile = getEasySyncInstalledManifestFile(
      getConfigDir(this.app.vault),
      this.manifest.id,
      this.manifest.dir,
    );
    let read: Promise<string>;
    try {
      read = this.app.vault.adapter.read(manifestFile);
    } catch {
      this.installedManifestVersionReading = false;
      return;
    }
    void read.then(
      (text) => {
        this.installedManifestVersionReading = false;
        if (this.unloaded) return;
        const version = parseManifestVersion(text);
        if (version === this.installedManifestVersion) return;
        const wasVisible = this.computeUpdatePromptState() !== null;
        this.installedManifestVersion = version;
        if (version !== null && version !== this.manifest.version) {
          this.diag.log("lifecycle", "installed manifest version differs from running", {
            installed: version,
            current: this.manifest.version,
          });
        }
        if ((this.computeUpdatePromptState() !== null) !== wasVisible) {
          this.syncView?.render();
          this.settingsTab?.refreshSyncState();
        }
      },
      () => {
        // Unreadable folder state (plugin being replaced, permissions): the
        // reminder keeps its previous decision and the next read retries.
        this.installedManifestVersionReading = false;
      },
    ).catch(() => {
      // A render torn down mid-read must not surface as an unhandled rejection.
      this.installedManifestVersionReading = false;
    });
  }

  /** 「去更新」：stateless handoff to the host's own plugin detail page.
   *  The sidebar row must stay until the update actually runs or a snooze is
   *  confirmed (行不清规则) — this method intentionally mutates nothing. The
   *  host updater downloads in the background, so keep the fast disk watch
   *  armed for the whole handoff instead of the ordinary short window. */
  openUpdatePage(): void {
    if (this.computeUpdatePromptState() !== null) {
      this.ensureUpdatePromptWatch(UPDATE_PROMPT_WATCH_UPDATE_PAGE_WINDOW_MS);
    }
    window.open(`obsidian://show-plugin?id=${encodeURIComponent(this.manifest.id)}`);
  }

  /** Arm/renew the 1s installed-manifest watch. Only meaningful while the row
   *  can show: kills itself on the first tick where the prompt is gone, when
   *  the deadline passes, or on unload. Ticks are skipped while the document
   *  is hidden; the next visible interaction re-arms through the event hooks. */
  private ensureUpdatePromptWatch(
    windowMs = UPDATE_PROMPT_WATCH_WINDOW_MS,
  ): void {
    if (this.unloaded) return;
    // A full round owns the surface and hides the row; polling its disk
    // version then is pure waste. The round-end render re-arms if needed.
    if (this.syncExecutor?.isRunning === true || this.isSyncEntryInProgress) {
      this.stopUpdatePromptWatch();
      return;
    }
    const until = Date.now() + windowMs;
    this.updatePromptWatchUntil = Math.max(this.updatePromptWatchUntil, until);
    if (this.updatePromptWatchTimer !== null) return;
    this.updatePromptWatchTimer = window.setInterval(() => {
      if (this.unloaded || Date.now() > this.updatePromptWatchUntil) {
        this.stopUpdatePromptWatch();
        return;
      }
      if (
        typeof document !== "undefined"
        && document.visibilityState === "hidden"
      ) {
        return;
      }
      this.refreshUpdatePromptFromDisk();
      if (this.computeUpdatePromptState() === null) {
        this.stopUpdatePromptWatch();
      }
    }, UPDATE_PROMPT_WATCH_INTERVAL_MS);
  }

  stopUpdatePromptWatch(): void {
    if (this.updatePromptWatchTimer !== null) {
      window.clearInterval(this.updatePromptWatchTimer);
      this.updatePromptWatchTimer = null;
    }
    this.updatePromptWatchUntil = 0;
  }

  /** Re-arm the fast watch after an interaction that commonly precedes a host
   *  update (focus/visibility/layout/pointer). No-op when no row can show. */
  armUpdatePromptWatchIfVisible(): void {
    if (this.computeUpdatePromptState() !== null) {
      this.ensureUpdatePromptWatch();
    }
  }

  /**
   * Inline release notes for the update row (2026-11-27). Reads once per
   * published latest, only when the row actually renders; a cached result
   * makes later renders immediate. A failed read is a row-local error with
   * explicit retry / browser exits — never a Notice.
   */
  ensureUpdateNotes(latest: string): UpdateNotesDisplayState {
    const state = resolveUpdateNotesDisplayState({
      latest,
      cache: this.updateNotesCache,
      error: this.updateNotesError,
    });
    if (
      this.updateNotesCache?.latest !== latest
      && this.updateNotesError?.latest !== latest
      && this.updateNotesLoad?.latest !== latest
    ) {
      this.startUpdateNotesLoad(latest);
    }
    return state;
  }

  retryUpdateNotes(latest: string): void {
    if (this.updateNotesLoad?.latest === latest) return;
    this.updateNotesError = null;
    this.startUpdateNotesLoad(latest);
    this.syncView?.refreshUpdateNotes(latest);
  }

  private startUpdateNotesLoad(latest: string): void {
    this.updateNotesLoad = { latest };
    void fetchPendingUpdateNotes(
      (opts) => requestUrl(opts),
      this.manifest.version,
      latest,
    )
      .then((notes) => {
        // The fetch can outlive the plugin (unload during flight): a stale
        // continuation must not write bookkeeping or refresh a dead view.
        if (this.unloaded) return;
        if (notes === null) {
          this.updateNotesError = { latest };
          this.diag.log("lifecycle", "update notes unavailable", { latest });
          return;
        }
        this.updateNotesCache = { latest, notes };
        this.updateNotesError = null;
        this.diag.log("lifecycle", "update notes loaded", {
          latest,
          count: notes.length,
        });
      })
      .catch(() => {
        if (!this.unloaded) this.updateNotesError = { latest };
      })
      .finally(() => {
        if (this.updateNotesLoad?.latest === latest) this.updateNotesLoad = null;
        if (this.unloaded) return;
        // Local patch only: the update row is rebuilt by its own render path,
        // so a notes read must not trigger a full sync-view render (which
        // would also reset the sidebar scroll position).
        this.syncView?.refreshUpdateNotes(latest);
      });
  }

  snoozeUpdateReminder(choice: "snooze" | "skipVersion"): void {
    const latest = this.updateLastKnownLatest;
    if (!latest) return;
    this.updateSnooze = {
      version: latest,
      until: choice === "snooze" ? Date.now() + SNOOZE_DURATION_MS : null,
    };
    saveUpdateCheckState(this.updateDeviceStorage(), {
      snooze: { ...this.updateSnooze },
    });
    this.syncView?.render();
  }

  /** Startup-tail + 24h-cycle check. lastKnownLatest persists the prompt
   *  across restarts even when the throttle skips the network call; a failed
   *  round leaves lastCheckAt untouched and is retried after one hour (still
   *  silent) instead of waiting the regular 24h cycle. A cold start checks
   *  again once the last success is at least one hour old, so a release that
   *  landed while the app was closed does not wait for the full daily window;
   *  the in-session timer keeps the plain 24h cadence. Bookkeeping persists
   *  via the official App localStorage API (not the plugin data file) so a
   *  routine write can never drift a V2 migration input digest mid-activation
   *  (issue #18). */
  runUpdateCheckFlow(options: { coldStart?: boolean } = {}): void {
    void (async () => {
      if (this.unloaded) return;
      const now = Date.now();
      const intervalMs = options.coldStart === true
        ? UPDATE_CHECK_COLD_START_INTERVAL_MS
        : UPDATE_CHECK_INTERVAL_MS;
      let nextDelayMs = UPDATE_CHECK_INTERVAL_MS;
      if (isUpdateCheckDue(this.updateLastCheckAt, now, intervalMs)) {
        const latest = await fetchLatestStableVersion((opts) =>
          requestUrl(opts),
        );
        // The fetch can outlive the plugin (unload during flight); a stale
        // continuation must not write bookkeeping, re-render, or re-arm the
        // 24h timer on a dead instance.
        if (this.unloaded) return;
        if (latest !== null) {
          this.updateLastKnownLatest = latest;
          this.updateLastCheckAt = now;
          saveUpdateCheckState(this.updateDeviceStorage(), {
            lastCheckAt: now,
            lastKnownLatest: latest,
          });
          this.diag.log("lifecycle", "update check found release", {
            latest,
            current: this.manifest.version,
            trigger: options.coldStart === true ? "cold-start" : "timer",
          });
        } else {
          this.diag.log("lifecycle", "update check unavailable; retry scheduled", {
            retryInMs: resolveNextUpdateCheckDelay(null),
          });
        }
        nextDelayMs = resolveNextUpdateCheckDelay(latest);
      } else {
        // Skipped round: wake at the actual throttle boundary instead of
        // pushing the next check a full interval past "now".
        nextDelayMs = resolveSkippedUpdateCheckDelay(
          this.updateLastCheckAt ?? now,
          now,
          intervalMs,
        );
      }
      this.syncView?.render();
      this.scheduleNextUpdateCheck(nextDelayMs);
    })().catch(() => undefined);
  }

  /** Vault-scoped device storage for the update-reminder bookkeeping via the
   *  official App localStorage API — never the synced plugin data file, whose
   *  whole content is bound into the V2 migration input digest. Hosts without
   *  the API (bare test harnesses) keep the state in memory only. */
  private updateDeviceStorage(): UpdateCheckStorage | null {
    if (
      typeof this.app.loadLocalStorage !== "function"
      || typeof this.app.saveLocalStorage !== "function"
    ) {
      return null;
    }
    return {
      getItem: (key) => {
        const value = this.app.loadLocalStorage(key) as unknown;
        return typeof value === "string" ? value : null;
      },
      setItem: (key, value) => this.app.saveLocalStorage(key, value),
    };
  }

  private scheduleNextUpdateCheck(
    delayMs: number = UPDATE_CHECK_INTERVAL_MS,
  ): void {
    if (this.unloaded) return;
    if (this.updateCheckTimer !== null) window.clearTimeout(this.updateCheckTimer);
    this.updateCheckTimer = window.setTimeout(() => {
      this.updateCheckTimer = null;
      this.runUpdateCheckFlow();
    }, delayMs);
  }

}
