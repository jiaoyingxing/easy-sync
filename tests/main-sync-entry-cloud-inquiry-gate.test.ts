// 首同步云端询问与手动入口验证按活动云端分流（2026-11-29 串线清理 S1）。
//
// 三条行为门（方案单 docs/archive/2026-11/20261129-115540 云端串线清理方案「S1」）：
// 1. WebDAV 激活时首同步不向 OneDrive 发 RS／加入询问（含预取）——OneDrive
//    检测失败不得挡死 WebDAV 首同步；
// 2. WebDAV 激活时手动同步不做 OneDrive 的待验证会话重试（isSessionPending
//    是 OneDrive 的登录机器状态，不是 WebDAV 的门）；
// 3. WebDAV 激活时登录后一次性提示（RS／加入）不向未使用的云端发。
// OneDrive 路径逐字不变由既有 main-sync-entry 家族全数回归兜底。

import { beforeEach, describe, expect, it, vi } from "vitest";
import EasySyncPlugin from "../src/main";
import type { SyncResult } from "../src/sync/sync-executor";
import {
  okResult,
  makePlugin,
} from "./helpers/main-sync-entry-harness";

vi.mock("../src/auth/auth-module", () => ({
  AuthModule: class {
    authState = null;
    isInitializing = true;
    onStateChange = vi.fn();
    initialize = vi.fn().mockResolvedValue(undefined);
    getAccessToken = vi.fn().mockResolvedValue("token");
    checkDeviceCodeNow = vi.fn().mockResolvedValue(undefined);
    refreshNowIfNeeded = vi.fn().mockResolvedValue(undefined);
  },
}));

vi.mock("../src/onedrive/client", () => ({
  OneDriveClient: class {},
}));

vi.mock("../src/sync/local-scanner", async () => {
  const actual = await vi.importActual<typeof import("../src/sync/local-scanner")>(
    "../src/sync/local-scanner",
  );
  return {
    LocalScanner: class {
      setDiag = vi.fn();
      setConfig = vi.fn();
    },
    createFolderSyncScopeSnapshotV1: () => ({
      version: 1,
      includedPaths: [],
      excludedFolders: [],
    }),
    // 内部路径判定取真实现：这条规则带配置目录与插件 ID 参数、覆盖
    // tmp / 状态文件 / 恢复副本整族，替身抄一份必然随规则漂移。
    isEasySyncInternalPath: actual.isEasySyncInternalPath,
    normalizeExcludedFolders: (paths: unknown[]) => paths.filter(
      (path): path is string => typeof path === "string" && path.length > 0,
    ),
  };
});

vi.mock("../src/sync/state-manager", () => ({
  StateManager: class {
    isV2StateActive = false;
    v2StateLoadRecoveryBlock = null;
    planReviewActive = false;
    confirmedDescendantFileReconstruction = false;
    remoteSnapshot: unknown[] = [];
    remoteFolders: unknown[] = [];
    mutationLedger: unknown[] = [];
    close = vi.fn().mockResolvedValue(undefined);
    resetCircuitBreakers = vi.fn().mockResolvedValue(undefined);
  },
  SyncPathMutationRecoveryError: class extends Error {},
  ConservativeResetBlockedError: class extends Error {},
  MAX_MUTATION_CHECKPOINT_BATCH: 64,
}));

vi.mock("../src/sync/diagnostic-logger", () => ({
  DiagnosticLogger: class {
    log = vi.fn();
    warn = vi.fn();
    error = vi.fn();
    setAdapter = vi.fn();
    enableAll = vi.fn();
    clear = vi.fn();
    forceFlush = vi.fn().mockResolvedValue(undefined);
    dispose = vi.fn().mockResolvedValue(undefined);
  },
}));

vi.mock("../src/ui/settings-tab", () => ({
  EasySyncSettingTab: class {},
  createEasySyncSettingTab: () => new (class {})(),
}));

vi.mock("../src/ui/sync-view", async () => {
  const actual = await vi.importActual<typeof import("../src/ui/sync-view")>(
    "../src/ui/sync-view",
  );
  return {
    SYNC_VIEW_TYPE: actual.SYNC_VIEW_TYPE,
    shouldAutoRebuildPlanReview: actual.shouldAutoRebuildPlanReview,
    EasySyncSyncView: class {
      render = vi.fn();
    },
  };
});

vi.mock("../src/ui/ribbon-status", () => ({
  RIBBON_STATUS_ICONS: {},
  resolveRibbonStatus: () => ({
    icon: "cloud",
    label: "idle",
    ariaLabel: "idle",
    tooltip: "idle",
    cssClass: "",
    needsAttention: false,
  }),
}));

/** WebDAV 激活形态：`isWebDavSyncActive` 只判 provider 与坐标非空。 */
function activateWebDav(plugin: EasySyncPlugin): void {
  plugin.cloudSettings = {
    provider: "webdav",
    webdav: { coordinates: { url: "https://dav.example.test" } },
  } as never;
}

/** OneDrive 会话存活的假客户端：三个询问原语各给一只可断言的替身。 */
function attachLiveOneDriveSession(plugin: EasySyncPlugin, behavior: {
  ensureDriveAvailable?: "reject" | "resolve";
  detectRs?: boolean;
} = {}) {
  const ensureDriveAvailable = vi.fn().mockImplementation(() => {
    if (behavior.ensureDriveAvailable === "reject") {
      return Promise.reject(new Error("graph unavailable"));
    }
    return Promise.resolve();
  });
  const detectRemotelySaveRepository = vi.fn().mockResolvedValue(
    behavior.detectRs ?? false,
  );
  const detectExistingEasySyncRepositories = vi.fn().mockResolvedValue({
    kind: "none",
    repositories: [],
  });
  plugin.onedrive = {
    setAbortSignal: vi.fn(),
    ensureDriveAvailable,
    detectRemotelySaveRepository,
    detectExistingEasySyncRepositories,
  } as never;
  return {
    ensureDriveAvailable,
    detectRemotelySaveRepository,
    detectExistingEasySyncRepositories,
  };
}

function attachNoticeSink(plugin: EasySyncPlugin): { show: ReturnType<typeof vi.fn> } {
  const show = vi.fn();
  plugin.noticeCenter = { show, clear: vi.fn(), dispose: vi.fn() } as never;
  return { show };
}

describe("cloud inquiry and verification gates follow the active cloud", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("skips OneDrive cloud inquiries on a WebDAV first sync even with a live OneDrive session", async () => {
    const plugin = makePlugin();
    plugin.i18n = { t: (key: string) => key } as never;
    // 保留 makePlugin 的默认 app（含 workspace 桩，acquireOpLock 的 syncView
    // getter 要读侧栏叶子）；只给 vault 补询问要用的仓库名。
    (plugin.app.vault as { getName?: () => string }).getName = () => "test-vault";
    activateWebDav(plugin);
    // 模拟「从 OneDrive 切过来」：会话仍活着（切换保留会话），账本还没同步过。
    plugin.auth = {
      authState: { isLoggedIn: true, accountId: "onedrive-account" },
    } as never;
    plugin.state = {
      lastSyncTime: 0,
      baseSnapshot: [],
      planReviewActive: false,
    } as never;
    plugin.syncExecutor = { isRunning: false } as never;
    const onedrive = attachLiveOneDriveSession(plugin, {
      ensureDriveAvailable: "reject",
    });
    attachNoticeSink(plugin);
    vi.spyOn(plugin as never, "dispatchV2StateLoadBlockIfPresent")
      .mockResolvedValue(false);
    const ensureWebDavSyncReady = vi.spyOn(plugin as never, "ensureWebDavSyncReady")
      .mockResolvedValue(true);
    vi.spyOn(plugin as never, "activateSyncView").mockResolvedValue(undefined);
    const dispatchSyncRun = vi.spyOn(plugin as never, "dispatchSyncRun")
      .mockResolvedValue(okResult() as SyncResult);

    await plugin.startFirstSync();

    // 询问一台没有在用的云端＝串线：既不该发，检测失败也不该挡死首同步。
    expect(onedrive.ensureDriveAvailable).not.toHaveBeenCalled();
    expect(onedrive.detectRemotelySaveRepository).not.toHaveBeenCalled();
    expect(onedrive.detectExistingEasySyncRepositories).not.toHaveBeenCalled();
    expect(dispatchSyncRun).toHaveBeenCalledTimes(1);
    expect(dispatchSyncRun).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "first" }),
    );
    expect(ensureWebDavSyncReady).toHaveBeenCalledTimes(1);
  });

  it("does not retry a pending OneDrive session before a WebDAV manual sync", async () => {
    const plugin = makePlugin();
    plugin.i18n = { t: (key: string) => key } as never;
    activateWebDav(plugin);
    plugin.auth = {
      authState: { isLoggedIn: true, accountId: "" },
      isSessionPending: true,
      verifyAccountNow: vi.fn().mockResolvedValue(false),
    } as never;
    plugin.state = { lastSyncTime: 1, planReviewActive: false } as never;
    plugin.syncExecutor = { isRunning: false } as never;
    const ensureWebDavSyncReady = vi.spyOn(plugin as never, "ensureWebDavSyncReady")
      .mockResolvedValue(true);
    const dispatchSyncRun = vi.spyOn(plugin as never, "dispatchSyncRun")
      .mockResolvedValue(okResult() as SyncResult);
    vi.spyOn(plugin as never, "dispatchV2StateLoadBlockIfPresent")
      .mockResolvedValue(false);

    await plugin.startManualSync();

    // WebDAV 没有「微软会话待验证」这回事：验证不过不该拦下本轮。
    expect((plugin.auth as { verifyAccountNow: ReturnType<typeof vi.fn> })
      .verifyAccountNow).not.toHaveBeenCalled();
    expect(ensureWebDavSyncReady).toHaveBeenCalledTimes(1);
    expect(dispatchSyncRun).toHaveBeenCalledTimes(1);
    expect(dispatchSyncRun).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "manual" }),
    );
  });

  it("skips login-time repository notices while WebDAV is the active cloud", async () => {
    const plugin = makePlugin();
    plugin.i18n = { t: (key: string) => key } as never;
    plugin.app = {
      vault: { getName: () => "test-vault", adapter: { exists: vi.fn().mockResolvedValue(false) } },
    } as never;
    activateWebDav(plugin);
    plugin.state = {
      lastSyncTime: 0,
      baseSnapshot: [],
      planReviewActive: false,
    } as never;
    const onedrive = attachLiveOneDriveSession(plugin, { detectRs: true });
    const { show } = attachNoticeSink(plugin);

    await (plugin as never as {
      offerPostLoginRepositoryNotices: () => Promise<void>;
    }).offerPostLoginRepositoryNotices();

    // 登录的是未被使用的云端：一次性提示不该替它发问。
    expect(onedrive.detectRemotelySaveRepository).not.toHaveBeenCalled();
    expect(onedrive.detectExistingEasySyncRepositories).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
  });

  it("runs scheduled mutation recovery on WebDAV without any OneDrive account", async () => {
    const plugin = makePlugin();
    plugin.i18n = { t: (key: string) => key } as never;
    activateWebDav(plugin);
    // 从没登录过微软的纯 WebDAV 库：没有 OneDrive accountId。
    plugin.auth = null;
    plugin.state = {
      isV2StateActive: true,
      planReviewActive: false,
      hasMutationLedgerCorruption: false,
      hasMutationRecoveryQuarantineCorruption: false,
      hasV2StateLoadRecoveryBlock: false,
      hasV2RemoteScopeRecovery: false,
      mutationLedger: [
        { intent: { operationId: "pending", path: "notes/a.md" }, receipt: null },
      ],
      boundAccountId: "webdav-credential-id",
    } as never;
    plugin.syncExecutor = { isRunning: false } as never;
    vi.spyOn(plugin as never, "isAutoSyncMasterEnabled").mockReturnValue(true);
    vi.spyOn(plugin as never, "checkAccountBinding").mockResolvedValue(true);
    const dispatchSyncRun = vi.spyOn(plugin as never, "dispatchSyncRun")
      .mockResolvedValue({
        ...okResult(),
        mutationRecovery: { state: "settled", remaining: 0 },
      } as SyncResult);

    const outcome = await (plugin as never as {
      runScheduledMutationRecovery: () => Promise<{ state: string }>;
    }).runScheduledMutationRecovery();

    // F2 修了入口闸、漏了运行体内的 /me 等待闸：WebDAV 的恢复观察不该被它挡死。
    expect(outcome.state).toBe("settled");
    expect(dispatchSyncRun).toHaveBeenCalledTimes(1);
    expect(dispatchSyncRun).toHaveBeenCalledWith(expect.objectContaining({
      mode: "auto",
      options: expect.objectContaining({ recoveryOnly: true }),
    }));
  });

  it("does not block the ribbon click on OneDrive auth initialization while WebDAV is active", async () => {
    const plugin = makePlugin();
    plugin.i18n = { t: (key: string) => key } as never;
    activateWebDav(plugin);
    // OneDrive 会话恢复还在后台跑（isInitializing=true），但活动云端是 WebDAV。
    plugin.auth = { isInitializing: true } as never;
    (plugin as never as { _stateLoaded: boolean })._stateLoaded = true;
    const getRibbonStatus = vi.spyOn(plugin as never, "getRibbonStatus")
      .mockReturnValue("ready");
    const startManualSync = vi.spyOn(plugin as never, "startManualSync")
      .mockResolvedValue(undefined);

    await (plugin as never as { handleRibbonClick: () => Promise<void> })
      .handleRibbonClick();

    expect(getRibbonStatus).toHaveBeenCalled();
    expect(startManualSync).toHaveBeenCalledTimes(1);
  });
});
