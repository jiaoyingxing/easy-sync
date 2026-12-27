// Same-visible-sync loop through the real dispatch/handle/history path.
// Module mocks mirror tests/main-sync-entry-automatic-runs.test.ts so the
// assembly root can be constructed without host/network dependencies.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EasySyncPlugin from "../src/main";
import type { SyncResult } from "../src/sync/sync-executor";
import type { SyncHistoryEntry } from "../src/sync/state-manager";
import { SyncActionType } from "../src/sync/types";
import {
  MAX_SAME_VISIBLE_SYNC_PASSES,
  noteResumableDeferral,
} from "../src/sync/visible-sync-continuation";

const confirmModalAwaitConfirm = vi.hoisted(() => vi.fn());
const scopeCrossingPromptAwaitChoice = vi.hoisted(() => vi.fn());
const scopeCrossingPromptMockArgs = vi.hoisted(() => [] as unknown[][]);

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
      renderProgress = vi.fn();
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
    awaitConfirm = confirmModalAwaitConfirm;
  },
  SyncPlanAlertModal: class {
    open = vi.fn();
  },
}));

vi.mock("../src/ui/scope-crossing-prompt-modal", () => ({
  ScopeCrossingPromptModal: class {
    awaitChoice = scopeCrossingPromptAwaitChoice;
    constructor(...args: unknown[]) {
      scopeCrossingPromptMockArgs.push(args);
    }
  },
}));

type RunHandler = (
  pass: number,
  plugin: EasySyncPlugin,
) => Promise<SyncResult>;

function passResult(overrides: Partial<SyncResult> = {}): SyncResult {
  return {
    success: true,
    uploaded: 0,
    downloaded: 0,
    deleted: 0,
    conflicts: 0,
    remoteDeletePending: 0,
    deferred: 0,
    skippedLarge: 0,
    skippedIgnored: 0,
    skippedInvalidName: 0,
    errors: 0,
    authExpired: false,
    message: "result.synced",
    runFacts: {
      termination: "normal",
      ordinaryPlanning: "entered",
      userFileChanges: "none",
      timing: { startedAt: 1_000, durationMs: 100 },
    },
    ...overrides,
  };
}

function deferredPass(
  paths: readonly string[],
  overrides: Partial<SyncResult> = {},
): SyncResult {
  const pass = passResult(overrides);
  for (const path of paths) noteResumableDeferral(pass, path);
  return pass;
}

function setup(runHandler: RunHandler) {
  const plugin = new EasySyncPlugin();
  plugin.i18n = { t: (key: string) => key } as never;
  plugin.auth = { authState: { isLoggedIn: true } } as never;
  plugin.autoSyncPaused = false;
  const history: SyncHistoryEntry[] = [];
  const addSyncHistory = vi.fn(async (entry: SyncHistoryEntry) => {
    history.unshift(entry);
  });
  plugin.state = {
    isV2StateActive: true,
    hasV2StateLoadRecoveryBlock: false,
    hasV2RemoteScopeRecovery: false,
    hasMutationLedgerCorruption: false,
    hasMutationRecoveryQuarantineCorruption: false,
    mutationLedger: [],
    planReviewActive: false,
    pendingConflicts: [],
    pendingRemoteDeletes: [],
    pendingIssues: [],
    syncHistory: history,
    lastSyncTime: 1,
    baseSnapshot: [{}],
    addSyncHistory,
  } as never;
  let pass = 0;
  const run = vi.fn(async () => {
    pass += 1;
    return runHandler(pass, plugin);
  });
  plugin.syncExecutor = {
    isRunning: false,
    hasSideActionsInFlight: false,
    run,
  } as never;
  const spy = (name: string, impl: () => unknown = () => undefined) =>
    vi.spyOn(plugin as never, name as never).mockImplementation(impl as never);
  spy("ensureStateLoaded", async () => undefined);
  spy("showVaultCloudClientWarningOnce", async () => undefined);
  spy("preparePublic113MigrationSettings", async () => undefined);
  spy("reconcileCommunityPluginParticipationFromLocalBundles", async () => undefined);
  spy("prepareCommunityPluginJoinsForSync", async () => ({ authorizations: [] }));
  spy("beginSyncNotice");
  spy("finishSyncNotice");
  spy("clearRibbonSuccess");
  spy("showRibbonSuccess");
  spy("updateStatusBar");
  spy("syncRoundCommunityPluginCatalogUpdate", async () => undefined);
  spy("maybeNoticeCommunityPluginAutoUpdates");
  spy("saveSyncSettings", async () => undefined);
  spy("checkAccountBinding", async () => true);
  return { plugin, run, history, addSyncHistory };
}

async function dispatchManual(
  plugin: EasySyncPlugin,
  request: {
    mode?: "manual" | "auto" | "first";
    skipConfirmation?: boolean;
    reviewedAuthorization?: unknown;
  } = {},
) {
  return (plugin as never as {
    dispatchSyncRun: (value: typeof request) => Promise<SyncResult | null>;
  }).dispatchSyncRun({ mode: "manual", ...request });
}

describe("same visible sync dispatch loop", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    confirmModalAwaitConfirm.mockReset();
    confirmModalAwaitConfirm.mockResolvedValue(true);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs a second full pass after a download-race deferral and records one aggregated history row", async () => {
    const { plugin, run, history } = setup(async (pass, current) => {
      if (pass === 1) {
        current.progressStore.setPhase("executing");
        current.progressStore.setProgress(1, 2, "done.md", SyncActionType.Upload);
        current.progressStore.addCompletedFile({
          path: "done.md",
          status: "upload",
          actionType: SyncActionType.Upload,
        });
        current.progressStore.finish("syncView.failure.unknown");
        return deferredPass(["hot.md"], {
          uploaded: 1,
          message: "result.deferred",
          runFacts: {
            termination: "normal",
            ordinaryPlanning: "entered",
            userFileChanges: "performed",
            timing: { startedAt: 1_000, durationMs: 100 },
          },
        });
      }
      current.progressStore.setPhase("executing");
      current.progressStore.setProgress(0, 2, "");
      current.progressStore.setProgress(1, 2, "hot.md", SyncActionType.Download);
      current.progressStore.addCompletedFile({
        path: "hot.md",
        status: "download",
        actionType: SyncActionType.Download,
      });
      current.progressStore.finish("syncView.failure.unknown");
      return passResult({
        downloaded: 1,
        runFacts: {
          termination: "normal",
          ordinaryPlanning: "entered",
          userFileChanges: "none",
          timing: { startedAt: 1_100, durationMs: 200 },
        },
      });
    });

    const result = await dispatchManual(plugin);

    expect(run).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      uploaded: 1,
      downloaded: 1,
      deferred: 0,
      success: true,
    });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      mode: "manual",
      status: "success",
      uploaded: 1,
      downloaded: 1,
      deferred: 0,
      message: "result.synced",
      runFacts: {
        userFileChanges: "performed",
        timing: { startedAt: 1_000, durationMs: 300 },
      },
    });
    expect(history[0].files.map((file) => file.path)).toEqual([
      "done.md",
      "hot.md",
    ]);
    expect(plugin.progressStore.state).toMatchObject({
      phase: "done",
      current: 2,
      total: 3,
      completedCount: 2,
    });
    expect(plugin.progressStore.state.completedFiles.map((file) => file.path)).toEqual([
      "done.md",
      "hot.md",
    ]);
  });

  it("stops the hot-file loop after a no-progress retry and records one honest partial row", async () => {
    const { plugin, run, history } = setup(async (_pass, current) => {
      current.progressStore.setPhase("executing");
      current.progressStore.addCompletedFile({
        path: "hot.md",
        status: "error",
        actionType: SyncActionType.Upload,
        reason: "本机文件在同步前已变化",
        deferred: true,
      });
      current.progressStore.finish("syncView.failure.unknown");
      return deferredPass(["hot.md"], {
        message: "result.deferred",
        runFacts: {
          termination: "normal",
          ordinaryPlanning: "entered",
          userFileChanges: "none",
        },
      });
    });

    const result = await dispatchManual(plugin);

    expect(run).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ deferred: 1, success: true });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      status: "partial",
      deferred: 1,
      uploaded: 0,
      downloaded: 0,
    });
    // Pass 2's residual row replaces pass 1's deferred/error row; one path
    // remains visible in the one history row.
    expect(history[0].files.map((file) => file.path)).toEqual(["hot.md"]);
    expect(plugin.progressStore.state.phase).toBe("done");
  });

  it("does not start another pass after a cancellation request survives the pass boundary", async () => {
    const { plugin, run, history } = setup(async (_pass, current) => {
      current.progressStore.setPhase("executing");
      current.progressStore.setProgress(1, 2, "hot.md", SyncActionType.Download);
      current.progressStore.addCompletedFile({
        path: "done.md",
        status: "upload",
        actionType: SyncActionType.Upload,
      });
      current.progressStore.requestCancel();
      current.progressStore.finish("result.cancelled");
      return deferredPass(["hot.md"], {
        uploaded: 1,
        message: "result.deferred",
      });
    });

    await dispatchManual(plugin);

    expect(run).toHaveBeenCalledOnce();
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      status: "partial",
      deferred: 1,
      uploaded: 1,
    });
    expect(plugin.progressStore.state.cancelRequested).toBe(false);
    expect(plugin.progressStore.state.phase).toBe("done");
  });

  it("never reuses a reviewed authorization for a changed plan on a continuation pass", async () => {
    const { plugin, run, history } = setup(async (_pass, current) => {
      current.progressStore.setPhase("executing");
      current.progressStore.finish("syncView.failure.unknown");
      return deferredPass(["hot.md"], { message: "result.deferred" });
    });

    await dispatchManual(plugin, {
      skipConfirmation: true,
      reviewedAuthorization: { reviewId: "reviewed-plan" },
    });

    expect(run).toHaveBeenCalledOnce();
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      status: "partial",
      deferred: 1,
    });
  });

  it("stops before another pass when a waitForRunningRound side action is queued", async () => {
    const { plugin, run, history } = setup(async (_pass, current) => {
      current.progressStore.setPhase("executing");
      // A cloud-only fetch/delete queued during pass 1 waits for the running
      // round; a continuation pass would preflight as alreadyRunning.
      current.syncExecutor.hasSideActionsInFlight = true;
      return deferredPass(["hot.md"], {
        uploaded: 1,
        message: "result.deferred",
      });
    });

    const result = await dispatchManual(plugin);

    expect(run).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      success: true,
      uploaded: 1,
      deferred: 1,
      message: "result.deferred",
    });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      status: "partial",
      uploaded: 1,
      deferred: 1,
    });
  });

  it("drops an alreadyRunning-rejected continuation pass and keeps pass 1's real result", async () => {
    const { plugin, run, history } = setup(async (pass, current) => {
      current.progressStore.setPhase("executing");
      if (pass === 1) {
        current.progressStore.addCompletedFile({
          path: "done.md",
          status: "upload",
          actionType: SyncActionType.Upload,
        });
        current.progressStore.addCompletedFile({
          path: "hot.md",
          status: "skip",
          actionType: SyncActionType.Upload,
          reason: "remote version is still moving",
          deferred: true,
        });
        return deferredPass(["hot.md"], {
          uploaded: 1,
          message: "result.deferred",
        });
      }
      // Shape returned by classifyRoundPreflight when a side action won the
      // race after the side-action guard saw the queue empty.
      return {
        success: false,
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
        conflicts: 0,
        remoteDeletePending: 0,
        deferred: 0,
        skippedLarge: 0,
        skippedIgnored: 0,
        skippedInvalidName: 0,
        errors: 0,
        authExpired: false,
        message: "result.alreadyRunning",
      };
    });

    const result = await dispatchManual(plugin);

    expect(run).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      success: true,
      uploaded: 1,
      deferred: 1,
      message: "result.deferred",
    });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      status: "partial",
      uploaded: 1,
      deferred: 1,
      message: "result.deferred",
    });
    expect(history[0].files.map((file) => file.path)).toEqual([
      "done.md",
      "hot.md",
    ]);
    expect(history[0].files[1]).toMatchObject({ deferred: true });
  });

  it("keeps the no-progress guard armed when every pass settles unrelated work", async () => {
    const { plugin, run, history } = setup(async (_pass, current) => {
      current.progressStore.setPhase("executing");
      return deferredPass(["hot.md"], {
        uploaded: 1,
        message: "result.deferred",
      });
    });

    const result = await dispatchManual(plugin);

    expect(run).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      success: true,
      uploaded: 2,
      deferred: 1,
      message: "result.deferred",
    });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      status: "partial",
      uploaded: 2,
      deferred: 1,
    });
  });

  it("carries earlier resumable deferrals when the final pass stops before mutation", async () => {
    const { plugin, run, history } = setup(async (pass, current) => {
      current.progressStore.setPhase("executing");
      if (pass === 1) {
        current.progressStore.addCompletedFile({
          path: "hot.md",
          status: "skip",
          actionType: SyncActionType.Upload,
          reason: "remote version is still moving",
          deferred: true,
        });
        return deferredPass(["hot.md"], {
          uploaded: 1,
          message: "result.deferred",
        });
      }
      return {
        ...passResult({
          uploaded: 0,
          deferred: 1,
          message: "result.deferred",
        }),
        deferredBeforeMutation: true,
      };
    });

    const result = await dispatchManual(plugin);

    expect(run).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      success: true,
      uploaded: 1,
      deferred: 2,
      resumableDeferredPaths: ["hot.md"],
    });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      status: "partial",
      uploaded: 1,
      deferred: 2,
    });
    expect(history[0].files.map((file) => file.path)).toEqual(["hot.md"]);
    expect(history[0].files[0]).toMatchObject({ deferred: true });
  });

  it("caps internal passes at MAX_SAME_VISIBLE_SYNC_PASSES even while progress continues", async () => {
    const initialPaths = Array.from(
      { length: MAX_SAME_VISIBLE_SYNC_PASSES },
      (_, index) => `hot-${index}.md`,
    );
    const { plugin, run, history } = setup(async (pass, current) => {
      current.progressStore.setPhase("executing");
      // A strict subset each pass (resolving one deferred path) would otherwise
      // reset the no-progress guard forever.
      return deferredPass(initialPaths.slice(0, initialPaths.length - pass + 1), {
        uploaded: 1,
        message: "result.deferred",
      });
    });

    const result = await dispatchManual(plugin);

    expect(run).toHaveBeenCalledTimes(MAX_SAME_VISIBLE_SYNC_PASSES);
    expect(result).toMatchObject({
      success: true,
      uploaded: MAX_SAME_VISIBLE_SYNC_PASSES,
      deferred: 1,
      resumableDeferredPaths: ["hot-0.md"],
      message: "result.deferred",
    });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      status: "partial",
      uploaded: MAX_SAME_VISIBLE_SYNC_PASSES,
      deferred: 1,
    });
  });

  it("does not call a final retryable observation contradictory or pause auto after pass 1 work", async () => {
    const { plugin, run, history } = setup(async (pass, current) => {
      current.progressStore.setPhase("executing");
      if (pass === 1) {
        current.progressStore.addCompletedFile({
          path: "done.md",
          status: "upload",
          actionType: SyncActionType.Upload,
        });
        current.progressStore.addCompletedFile({
          path: "hot.md",
          status: "skip",
          actionType: SyncActionType.Upload,
          reason: "本机文件在同步前已变化",
          deferred: true,
        });
        return deferredPass(["hot.md"], {
          uploaded: 1,
          message: "result.deferred",
          runFacts: {
            termination: "normal",
            ordinaryPlanning: "entered",
            userFileChanges: "performed",
          },
        });
      }
      return passResult({
        success: false,
        errors: 1,
        message: "result.remoteReadUnavailable",
        disposition: {
          kind: "retryable-observation",
          phase: "remotePrepare",
          code: "ordinary-remote-read-unavailable",
          retry: "next-sync",
          component: "ordinary-remote",
        },
        runFacts: {
          termination: "normal",
          ordinaryPlanning: "not-entered",
          userFileChanges: "unknown",
        },
      });
    });
    const stopAutoSync = vi.spyOn(plugin, "stopAutoSync").mockImplementation(() => undefined);
    const diagError = vi.spyOn(plugin.diag, "error");

    const result = await dispatchManual(plugin);

    expect(run).toHaveBeenCalledTimes(2);
    expect(plugin.autoSyncPaused).toBe(false);
    expect(stopAutoSync).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      success: false,
      uploaded: 1,
      errors: 1,
      deferred: 1,
      resumableDeferredPaths: ["hot.md"],
      message: "result.remoteReadUnavailable",
    });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      status: "partial",
      uploaded: 1,
      errors: 1,
      deferred: 1,
      message: "result.remoteReadUnavailable",
      runFacts: {
        termination: "normal",
        ordinaryPlanning: "entered",
        userFileChanges: "performed",
      },
    });
    expect(history[0].files.map((file) => file.path)).toEqual([
      "done.md",
      "hot.md",
    ]);
    expect(history[0].files[1]).toMatchObject({ deferred: true });
    expect(diagError).not.toHaveBeenCalledWith(
      "execute",
      expect.stringContaining("contradicted"),
      expect.anything(),
    );
  });

  it("carries a residual deferred path through a final retryable observation even with no pass-1 action", async () => {
    const { plugin, run, history } = setup(async (pass, current) => {
      current.progressStore.setPhase("executing");
      if (pass === 1) {
        current.progressStore.addCompletedFile({
          path: "hot.md",
          status: "skip",
          actionType: SyncActionType.Upload,
          reason: "本机文件在同步前已变化",
          deferred: true,
        });
        return deferredPass(["hot.md"], {
          message: "result.deferred",
        });
      }
      return passResult({
        success: false,
        errors: 1,
        message: "result.remoteReadUnavailable",
        disposition: {
          kind: "retryable-observation",
          phase: "remotePrepare",
          code: "ordinary-remote-read-unavailable",
          retry: "next-sync",
          component: "ordinary-remote",
        },
        runFacts: {
          termination: "normal",
          ordinaryPlanning: "not-entered",
          userFileChanges: "unknown",
        },
      });
    });
    const stopAutoSync = vi.spyOn(plugin, "stopAutoSync").mockImplementation(() => undefined);

    const result = await dispatchManual(plugin);

    expect(run).toHaveBeenCalledTimes(2);
    expect(plugin.autoSyncPaused).toBe(false);
    expect(stopAutoSync).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      uploaded: 0,
      errors: 1,
      deferred: 1,
      resumableDeferredPaths: ["hot.md"],
      message: "result.remoteReadUnavailable",
    });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      status: "partial",
      uploaded: 0,
      errors: 1,
      deferred: 1,
      message: "result.remoteReadUnavailable",
    });
    expect(history[0].files.map((file) => file.path)).toEqual(["hot.md"]);
    expect(history[0].files[0]).toMatchObject({ deferred: true });
  });

  it("records earlier committed work when the final pass pauses for plan review", async () => {
    const { plugin, run, history } = setup(async (pass, current) => {
      current.progressStore.setPhase("executing");
      if (pass === 1) {
        current.progressStore.addCompletedFile({
          path: "done.md",
          status: "upload",
          actionType: SyncActionType.Upload,
        });
        current.progressStore.addCompletedFile({
          path: "hot.md",
          status: "skip",
          actionType: SyncActionType.Upload,
          reason: "本机文件在同步前已变化",
          deferred: true,
        });
        return deferredPass(["hot.md"], {
          uploaded: 1,
          message: "result.deferred",
        });
      }
      return passResult({
        success: false,
        message: "result.pausedForReview",
        runFacts: {
          termination: "normal",
          ordinaryPlanning: "entered",
          userFileChanges: "none",
          planReviewPaused: true,
        },
      });
    });
    const stopAutoSync = vi.spyOn(plugin, "stopAutoSync").mockImplementation(() => undefined);

    const result = await dispatchManual(plugin);

    expect(run).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      uploaded: 1,
      deferred: 1,
      message: "result.pausedForReview",
    });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      status: "partial",
      uploaded: 1,
      deferred: 1,
      message: "result.pausedForReview",
      runFacts: expect.objectContaining({ planReviewPaused: true }),
    });
    expect(history[0].files.map((file) => file.path)).toEqual([
      "done.md",
      "hot.md",
    ]);
    expect(plugin.autoSyncPaused).toBe(true);
    expect(stopAutoSync).toHaveBeenCalled();
  });

  it("records earlier committed work when the final pass waits on vault name following", async () => {
    const { plugin, run, history } = setup(async (pass, current) => {
      current.progressStore.setPhase("executing");
      if (pass === 1) {
        current.progressStore.addCompletedFile({
          path: "done.md",
          status: "upload",
          actionType: SyncActionType.Upload,
        });
        current.progressStore.addCompletedFile({
          path: "hot.md",
          status: "skip",
          actionType: SyncActionType.Upload,
          reason: "本机文件在同步前已变化",
          deferred: true,
        });
        return deferredPass(["hot.md"], {
          uploaded: 1,
          message: "result.deferred",
        });
      }
      return passResult({
        success: false,
        message: "result.vaultRenamePending",
        vaultNameFollowingPending: true,
        runFacts: {
          termination: "normal",
          ordinaryPlanning: "not-entered",
          userFileChanges: "none",
        },
      });
    });
    const stopAutoSync = vi.spyOn(plugin, "stopAutoSync").mockImplementation(() => undefined);

    const result = await dispatchManual(plugin);

    expect(run).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      uploaded: 1,
      deferred: 1,
      vaultNameFollowingPending: true,
      message: "result.vaultRenamePending",
    });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      status: "partial",
      uploaded: 1,
      deferred: 1,
      message: "result.vaultRenamePending",
    });
    expect(history[0].files.map((file) => file.path)).toEqual([
      "done.md",
      "hot.md",
    ]);
    expect(stopAutoSync).toHaveBeenCalled();
  });

  it("clears a self-bundle failure when a later continuation pass settles the same path", async () => {
    const selfPath = ".obsidian/plugins/easy-sync/main.js";
    const { plugin, run } = setup(async (pass, current) => {
      current.progressStore.setPhase("executing");
      const track = (plugin as never as {
        trackSelfSyncBundleUpdate: (
          path: string,
          actionType: SyncActionType,
          success: boolean,
        ) => void;
      }).trackSelfSyncBundleUpdate.bind(plugin);
      if (pass === 1) {
        track(selfPath, SyncActionType.Download, false);
        return deferredPass(["hot.md"], {
          uploaded: 1,
          message: "result.deferred",
        });
      }
      track(selfPath, SyncActionType.Download, true);
      return passResult({ uploaded: 1, message: "result.synced" });
    });
    const maybeNotice = (plugin as never as {
      maybeNoticeCommunityPluginAutoUpdates: ReturnType<typeof vi.fn>;
    }).maybeNoticeCommunityPluginAutoUpdates;

    await dispatchManual(plugin);

    expect(run).toHaveBeenCalledTimes(2);
    const selfUpdate = maybeNotice.mock.calls.at(-1)?.[1] as {
      downloaded: boolean;
      manifestDownloaded: boolean;
      failed: boolean;
    };
    expect(selfUpdate).toMatchObject({
      downloaded: true,
      manifestDownloaded: false,
      failed: false,
    });
  });

  it("keeps the update prompt when the manifest landed but another self-bundle member failed", async () => {
    const manifestPath = ".obsidian/plugins/easy-sync/manifest.json";
    const mainPath = ".obsidian/plugins/easy-sync/main.js";
    const { plugin, run } = setup(async (_pass, current) => {
      current.progressStore.setPhase("executing");
      const track = (plugin as never as {
        trackSelfSyncBundleUpdate: (
          path: string,
          actionType: SyncActionType,
          success: boolean,
        ) => void;
      }).trackSelfSyncBundleUpdate.bind(plugin);
      track(manifestPath, SyncActionType.Download, true);
      track(mainPath, SyncActionType.Download, false);
      return passResult({ message: "result.synced" });
    });
    const refresh = vi.spyOn(
      plugin as unknown as { refreshUpdatePromptFromDisk: () => void },
      "refreshUpdatePromptFromDisk",
    ).mockImplementation(() => undefined);
    const maybeNotice = (plugin as never as {
      maybeNoticeCommunityPluginAutoUpdates: ReturnType<typeof vi.fn>;
    }).maybeNoticeCommunityPluginAutoUpdates;

    await dispatchManual(plugin);

    expect(run).toHaveBeenCalledTimes(1);
    // A partially landed bundle must not retire the prompt before the round
    // settles; otherwise neither the prompt nor the restart notice remains.
    expect(refresh).not.toHaveBeenCalled();
    const selfUpdate = maybeNotice.mock.calls.at(-1)?.[1] as {
      downloaded: boolean;
      manifestDownloaded: boolean;
      failed: boolean;
    };
    expect(selfUpdate).toMatchObject({
      downloaded: true,
      manifestDownloaded: true,
      failed: true,
    });
  });

  it("re-anchors the local-change watermark for a continuation pass so pass-2 coverage clears pending", async () => {
    const { plugin, run } = setup(async (pass, current) => {
      current.progressStore.setPhase("executing");
      if (pass === 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
        const watermark = (plugin as never as {
          localChangeWatermark: { mark: () => void };
        }).localChangeWatermark;
        watermark.mark();
        return deferredPass(["hot.md"], {
          uploaded: 1,
          message: "result.deferred",
        });
      }
      // The healthy final pass advances lastSyncTime after its full scan.
      plugin.state.lastSyncTime = Date.now() + 1_000;
      return passResult({ uploaded: 1, message: "result.synced" });
    });
    vi.spyOn(plugin as never, "persistLocalChangeWatermark" as never)
      .mockResolvedValue(undefined);
    const watermark = (plugin as never as {
      localChangeWatermark: { hasPendingChange: boolean };
    }).localChangeWatermark;

    await dispatchManual(plugin);

    expect(run).toHaveBeenCalledTimes(2);
    expect(watermark.hasPendingChange).toBe(false);
  });
});
