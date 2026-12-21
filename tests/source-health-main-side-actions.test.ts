import { describe, expect, it, vi } from "vitest";
import {
  SideActionController,
  type SideActionControllerPorts,
} from "../src/ui/side-action-controller";

function makeController(options: {
  opLock?: string | null;
  syncDirection?: "one-way" | "two-way";
  stateOverrides?: Record<string, unknown>;
} = {}) {
  let opLock = options.opLock ?? null;
  let autoSyncPaused = false;
  let conflictBatchDirection: "local" | "remote" | null = null;
  let syncDirection = options.syncDirection ?? "two-way";
  const state: Record<string, unknown> = {
    isV2StateActive: true,
    hasV2StateLoadRecoveryBlock: false,
    hasV2RemoteScopeRecovery: false,
    pendingIssues: [],
    pendingConflicts: [],
    pendingRemoteDeletes: [],
    planReviewActive: false,
    syncHistory: [],
    remoteScope: { filesRootId: "files-root" },
    boundAccountId: "account-1",
    localOnlyCopyEntries: [],
    localOnlyCreatedEntries: [],
    localOnlyIgnoreMemory: {},
    ignoreLocalOnlyPaths: vi.fn(async () => undefined),
    clearAllLocalOnlyIgnorePaths: vi.fn(async () => undefined),
    ...options.stateOverrides,
  };
  const resolveConflictKeepLocal = vi.fn(async () => undefined);
  const resolveConflictsKeepLocal = vi.fn(async () => {
    seenDirectionInExecutor = conflictBatchDirection;
  });
  let seenDirectionInExecutor: "local" | "remote" | null = null;
  const executor = {
    isRunning: false,
    hasSideActionsInFlight: false,
    canResolveMutationRecovery: vi.fn(() => false),
    resolveConflictKeepLocal,
    resolveConflictsKeepLocal,
  };
  const noticeCenter = { show: vi.fn() };
  const render = vi.fn();
  const refreshSyncState = vi.fn();
  const updateStatusBar = vi.fn();
  const saveSyncSettings = vi.fn(async () => undefined);
  const startAutoSync = vi.fn();
  const ports: SideActionControllerPorts = {
    getApp: () => ({ vault: { getName: () => "TestVault" } }) as never,
    getState: () => state as never,
    getSyncExecutor: () => executor as never,
    getOpLock: () => opLock,
    getI18n: () => ({ t: (key: string) => key }) as never,
    getNoticeCenter: () => noticeCenter as never,
    getSyncView: () => ({ render }) as never,
    getSettingsTab: () => ({ refreshSyncState }),
    getDiag: () => ({ warn: vi.fn(), log: vi.fn() }) as never,
    isAutoSyncPaused: () => autoSyncPaused,
    setAutoSyncPaused: (value) => {
      autoSyncPaused = value;
    },
    getSyncDirection: () => syncDirection,
    getConflictBatchDirection: () => conflictBatchDirection,
    setConflictBatchDirection: (value) => {
      conflictBatchDirection = value;
    },
    ensureStateLoaded: vi.fn(async () => undefined),
    checkAccountBinding: vi.fn(async () => true),
    updateStatusBar,
    getMutationRecoveryDisplayState: () => null,
    saveSyncSettings,
    startAutoSync,
    opHolderNameKey: (holder) => holder,
  };
  const controller = new SideActionController(ports);
  return {
    controller,
    state,
    executor,
    noticeCenter,
    render,
    refreshSyncState,
    updateStatusBar,
    resolveConflictKeepLocal,
    seenDirection: () => seenDirectionInExecutor,
    batchDirection: () => conflictBatchDirection,
    setOpLock: (value: string | null) => {
      opLock = value;
    },
    setSyncDirection: (value: "one-way" | "two-way") => {
      syncDirection = value;
    },
  };
}

describe("SideActionController: direct module behavior", () => {
  it("dispatches a conflict resolution through the shared gateway and refreshes surfaces", async () => {
    const harness = makeController();
    await expect(harness.controller.resolveConflictKeepLocal("Notes/a.md"))
      .resolves.toBe(true);
    expect(harness.resolveConflictKeepLocal).toHaveBeenCalledWith("Notes/a.md");
    expect(harness.updateStatusBar).toHaveBeenCalledTimes(1);
    expect(harness.render).toHaveBeenCalledTimes(1);
    expect(harness.refreshSyncState).toHaveBeenCalledTimes(1);
  });

  it("keeps the conflict-batch direction set while the batch runs and clears it after", async () => {
    const harness = makeController();
    await expect(
      harness.controller.resolveConflictsKeepLocal(["b.md", "a.md", "b.md"]),
    ).resolves.toBe(true);
    expect(harness.executor.resolveConflictsKeepLocal).toHaveBeenCalledWith([
      "a.md",
      "b.md",
    ]);
    expect(harness.seenDirection()).toBe("local");
    expect(harness.batchDirection()).toBeNull();
  });

  it("rejects a busy gateway with a notice and never calls the executor", async () => {
    const harness = makeController({ opLock: "reset" });
    await expect(harness.controller.resolveConflictKeepLocal("Notes/a.md"))
      .resolves.toBe(false);
    expect(harness.resolveConflictKeepLocal).not.toHaveBeenCalled();
    expect(harness.noticeCenter.show).toHaveBeenCalledWith(expect.objectContaining({
      key: "side-action-gateway:busy:Notes/a.md",
      priority: expect.any(Number),
    }));
  });

  it("derives the local delete decision scope from the committed V2 scope", () => {
    const harness = makeController();
    expect(harness.controller.getLocalDeleteDecisionScope()).toEqual({
      vaultName: "TestVault",
      accountId: "account-1",
      scope: { filesRootId: "files-root" },
    });
    harness.setSyncDirection("two-way");
    expect(harness.controller.getLocalDeleteDecisionScope()).not.toBeNull();
  });

  it("writes local-only ignore memory only in one-way mode and refreshes surfaces", async () => {
    const harness = makeController({ syncDirection: "two-way" });
    await harness.controller.ignoreLocalOnlyEntries(["a.md"]);
    expect(harness.state.ignoreLocalOnlyPaths).not.toHaveBeenCalled();
    harness.setSyncDirection("one-way");
    await harness.controller.ignoreLocalOnlyEntries(["a.md"]);
    expect(harness.state.ignoreLocalOnlyPaths).toHaveBeenCalledWith(["a.md"]);
    expect(harness.updateStatusBar).toHaveBeenCalledTimes(1);
  });
});
