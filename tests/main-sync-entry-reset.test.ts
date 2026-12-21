// 本地同步重置后的 RS 采用标记一致性（F-E）：
// 重置清掉落盘的 rs-adoption-marker；内存标记若留着，下一轮会被误当成
// Remotely Save 采用轮，直到重载。沿用主同步入口测试同一份 vi.mock
// 前置块与共享夹具。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EasySyncPlugin from "../src/main";
import { okResult, makePlugin } from "./helpers/main-sync-entry-harness";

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
    // 「计划已变、需要重建审阅」这条判定取真实现：替身抄的是同一算式，
    // 但它属于视图层不变量，抄一份就多一处会漂移的副本。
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

vi.mock("../src/ui/confirm-modal", () => ({
  ConfirmModal: class {
    awaitConfirm = vi.fn().mockResolvedValue(true);
  },
  SyncPlanAlertModal: class {
    open = vi.fn();
  },
}));

vi.mock("../src/ui/scope-crossing-prompt-modal", () => ({
  ScopeCrossingPromptModal: class {
    awaitChoice = vi.fn();
  },
}));

const RS_ADOPTION_MARKER = {
  vaultName: "vault",
  sourceVaultDirId: "source-dir",
  strategy: "copied" as const,
  completedAt: 1,
};

function completedState(plugin: EasySyncPlugin): void {
  plugin.state = {
    planReviewActive: false,
    lastSyncTime: 1,
    baseSnapshot: [],
  } as never;
}

describe("RS adoption marker across local reset", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("passes rsAdoptionPending while the marker is live", async () => {
    const plugin = makePlugin();
    plugin.rsAdoptionMarker = RS_ADOPTION_MARKER;
    completedState(plugin);
    vi.spyOn(plugin as never, "checkAccountBinding").mockResolvedValue(true);
    const run = vi.fn().mockResolvedValue(okResult());
    plugin.syncExecutor = { isRunning: false, run } as never;

    await plugin.startManualSync();

    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]?.[4]).toMatchObject({ rsAdoptionPending: true });
  });

  it("clears the in-memory marker when local state reset succeeds", async () => {
    const plugin = makePlugin();
    plugin.rsAdoptionMarker = RS_ADOPTION_MARKER;
    const reset = vi.fn().mockResolvedValue(undefined);
    plugin.syncExecutor = {
      isRunning: false,
      hasActivityInFlight: false,
      invalidateLifecycle: vi.fn(),
    } as never;
    plugin.state = { reset } as never;
    plugin.scanner = { clearScanCache: vi.fn().mockResolvedValue(undefined) } as never;
    vi.spyOn(plugin, "saveSyncSettings").mockResolvedValue(undefined);

    await plugin.resetSyncState();

    expect(reset).toHaveBeenCalledOnce();
    expect(plugin.rsAdoptionMarker).toBeNull();
  });

  it("does not mark the next round as RS adoption after reset", async () => {
    const plugin = makePlugin();
    plugin.rsAdoptionMarker = RS_ADOPTION_MARKER;
    const reset = vi.fn().mockResolvedValue(undefined);
    plugin.syncExecutor = {
      isRunning: false,
      hasActivityInFlight: false,
      invalidateLifecycle: vi.fn(),
    } as never;
    plugin.state = { reset } as never;
    plugin.scanner = { clearScanCache: vi.fn().mockResolvedValue(undefined) } as never;
    vi.spyOn(plugin, "saveSyncSettings").mockResolvedValue(undefined);
    await plugin.resetSyncState();

    completedState(plugin);
    vi.spyOn(plugin as never, "checkAccountBinding").mockResolvedValue(true);
    const run = vi.fn().mockResolvedValue(okResult());
    plugin.syncExecutor = { isRunning: false, run } as never;

    await plugin.startManualSync();

    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]?.[4]).not.toHaveProperty("rsAdoptionPending");
  });

  it("keeps the marker when local state reset fails", async () => {
    const plugin = makePlugin();
    plugin.rsAdoptionMarker = RS_ADOPTION_MARKER;
    const reset = vi.fn().mockRejectedValue(new Error("state cleanup failed"));
    plugin.syncExecutor = {
      isRunning: false,
      hasActivityInFlight: false,
      invalidateLifecycle: vi.fn(),
    } as never;
    plugin.state = {
      mutationLedger: [],
      mutationRecoveryQuarantine: [],
      hasMutationLedgerCorruption: false,
      hasMutationRecoveryQuarantineCorruption: false,
      reset,
    } as never;

    await expect(plugin.resetSyncState()).resolves.toBeUndefined();

    expect(reset).toHaveBeenCalledOnce();
    expect(plugin.rsAdoptionMarker).toEqual(RS_ADOPTION_MARKER);
  });
});
