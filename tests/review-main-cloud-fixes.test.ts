/**
 * Regression coverage for the round-2 / round-3 main-cloud review fixes:
 * P1-1/C2 (book-scoped settings after cloud switch), P1-2 (cleanup vs join
 * race), M3 (RS marker clear is best-effort), M4 (reconciliation token/facts
 * revalidation inside the commit lock), M1 (late continuations after unload).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import EasySyncPlugin from "../src/main";
import { webDavBookIdFromCoordinates } from "../src/cloud/cloud-book";
import {
  compatClearInterval,
  compatClearTimeout,
  compatSetInterval,
  compatSetTimeout,
} from "../src/obsidian-compat";
import {
  reduceDeviceCommunityPluginParticipation,
  type DeviceCommunityPluginParticipationV1,
} from "../src/sync/community-plugin-participation";
import {
  attachParticipationState,
  makePlugin,
  participating,
} from "./helpers/main-sync-entry-harness";

const connection = {
  coordinates: {
    url: "https://nas.example.com",
    username: "alice",
    rootPrefix: "EasySync",
  },
  credentialRevision: 1,
  lastTest: null,
} as never;

const WEBDAV_BOOK_ID = webDavBookIdFromCoordinates({
  url: "https://nas.example.com",
  username: "alice",
  rootPrefix: "EasySync",
});

const ONEDRIVE_MARKER = {
  vaultName: "vault",
  sourceVaultDirId: "rs-source-dir",
  strategy: "moved",
  completedAt: 111,
};

interface MainHarness {
  plugin: EasySyncPlugin;
  persisted: () => Record<string, unknown>;
  setSyncDirection: ReturnType<typeof vi.fn>;
}

function makeMainHarness(initial: Record<string, unknown>): MainHarness {
  const plugin = new EasySyncPlugin();
  plugin.manifest = {
    id: "easy-sync",
    dir: ".obsidian/plugins/easy-sync",
    version: "test",
  } as never;
  let persisted: Record<string, unknown> = structuredClone(initial);
  vi.spyOn(plugin, "loadData").mockImplementation(
    async () => structuredClone(persisted),
  );
  vi.spyOn(plugin, "saveData").mockImplementation(async (next) => {
    persisted = structuredClone(next as Record<string, unknown>);
  });
  const setSyncDirection = vi.fn();
  plugin.syncExecutor = {
    isRunning: false,
    hasActivityInFlight: false,
    setProvider: vi.fn(() => true),
    setSyncDirection,
  } as never;
  plugin.onedrive = { id: "onedrive" } as never;
  vi.spyOn(plugin as never, "ensureStateLoaded").mockResolvedValue(undefined);
  vi.spyOn(plugin as never, "updateStatusBar").mockImplementation(() => undefined);
  Object.defineProperty(plugin, "syncView", { value: null, configurable: true });
  Object.defineProperty(plugin, "settingsTab", { value: null, configurable: true });
  return { plugin, persisted: () => persisted, setSyncDirection };
}

type SwitchLike = {
  switchActiveCloud(provider: "onedrive" | "webdav"): Promise<boolean>;
};

function switcher(plugin: EasySyncPlugin): SwitchLike {
  return plugin as unknown as SwitchLike;
}

describe("P1-1/C2: cloud switch reloads target-book settings", () => {
  it("OneDrive → WebDAV: direction and RS adoption marker come from the WebDAV book and never leak back", async () => {
    const harness = makeMainHarness({
      "cloud-provider": "onedrive",
      "cloud-webdav": connection,
      "sync-direction": "one-way",
      "rs-adoption-marker": ONEDRIVE_MARKER,
      "easy-sync-profiles": {
        [WEBDAV_BOOK_ID]: { "sync-direction": "two-way" },
      },
    });
    const { plugin } = harness;
    plugin.cloudSettings = { provider: "onedrive", webdav: connection };

    await expect(switcher(plugin).switchActiveCloud("webdav")).resolves.toBe(true);

    // Target book has no RS marker and is explicitly two-way: the OneDrive
    // one-way + marker must not survive the switch in memory or the executor.
    expect(plugin.syncDirection).toBe("two-way");
    expect(plugin.rsAdoptionMarker).toBeNull();
    expect(harness.setSyncDirection).toHaveBeenLastCalledWith("two-way");

    let saved = harness.persisted();
    expect(saved["sync-direction"]).toBe("one-way");
    expect(saved["rs-adoption-marker"]).toEqual(ONEDRIVE_MARKER);
    expect(
      (saved["easy-sync-profiles"] as Record<string, Record<string, unknown>>)[
        WEBDAV_BOOK_ID
      ],
    ).toEqual({ "sync-direction": "two-way" });

    // A post-switch save (e.g. the first manual round) must write the target
    // book's own direction, not the previous provider's.
    await plugin.saveSyncSettings();
    saved = harness.persisted();
    expect(saved["sync-direction"]).toBe("one-way");
    expect(saved["rs-adoption-marker"]).toEqual(ONEDRIVE_MARKER);
    expect(
      (saved["easy-sync-profiles"] as Record<string, Record<string, unknown>>)[
        WEBDAV_BOOK_ID
      ],
    ).toEqual({ "sync-direction": "two-way" });
  });

  it("WebDAV → OneDrive: the OneDrive book's direction and marker return, and the WebDAV slice is preserved", async () => {
    const harness = makeMainHarness({
      "cloud-provider": "webdav",
      "cloud-webdav": connection,
      "sync-direction": "two-way",
      "rs-adoption-marker": null,
      "easy-sync-profiles": {
        [WEBDAV_BOOK_ID]: { "sync-direction": "two-way" },
      },
    });
    // The physical top-level OneDrive book keeps one-way + its own marker while
    // WebDAV is active.
    const persisted = harness.persisted();
    persisted["sync-direction"] = "one-way";
    persisted["rs-adoption-marker"] = ONEDRIVE_MARKER;
    const { plugin } = harness;
    plugin.cloudSettings = { provider: "webdav", webdav: connection };
    plugin.syncDirection = "two-way";
    plugin.rsAdoptionMarker = null;

    await expect(switcher(plugin).switchActiveCloud("onedrive")).resolves.toBe(true);

    expect(plugin.syncDirection).toBe("one-way");
    expect(plugin.rsAdoptionMarker).toEqual(ONEDRIVE_MARKER);
    expect(harness.setSyncDirection).toHaveBeenLastCalledWith("one-way");

    // Saving the now-active OneDrive book must keep WebDAV's own direction.
    await plugin.saveSyncSettings();
    const saved = harness.persisted();
    expect(saved["sync-direction"]).toBe("one-way");
    expect(
      (saved["easy-sync-profiles"] as Record<string, Record<string, unknown>>)[
        WEBDAV_BOOK_ID
      ],
    ).toEqual({ "sync-direction": "two-way" });
  });

  it("falls back to new-book defaults when the target settings read fails (fail-closed)", async () => {
    const harness = makeMainHarness({
      "cloud-provider": "onedrive",
      "cloud-webdav": connection,
      "sync-direction": "one-way",
      "rs-adoption-marker": ONEDRIVE_MARKER,
      "easy-sync-profiles": {
        [WEBDAV_BOOK_ID]: { "sync-direction": "one-way" },
      },
    });
    const { plugin } = harness;
    plugin.cloudSettings = { provider: "onedrive", webdav: connection };
    plugin.rsAdoptionMarker = ONEDRIVE_MARKER as never;
    plugin.syncDirection = "one-way";

    // After the switch save has landed, the target-book read throws.
    const loadSyncSnapshot = vi
      .spyOn(plugin, "readPluginDataSnapshot")
      .mockRejectedValue(new Error("target book unreadable"));
    await expect(switcher(plugin).switchActiveCloud("webdav")).resolves.toBe(true);

    expect(loadSyncSnapshot).toHaveBeenCalled();
    // Never keep running with the previous cloud's one-way + adoption marker.
    expect(plugin.syncDirection).toBe("two-way");
    expect(plugin.rsAdoptionMarker).toBeNull();
    expect(harness.setSyncDirection).toHaveBeenLastCalledWith("two-way");
  });

  it("fresh install (loadData() → null) latches the default book and persists one-way across reload (P1-1)", async () => {
    let persisted: Record<string, unknown> | null = null;
    const newPlugin = (): EasySyncPlugin => {
      const plugin = new EasySyncPlugin();
      plugin.manifest = {
        id: "easy-sync",
        dir: ".obsidian/plugins/easy-sync",
        version: "test",
      } as never;
      vi.spyOn(plugin, "loadData").mockImplementation(
        async () => (persisted === null ? null : structuredClone(persisted)),
      );
      vi.spyOn(plugin, "saveData").mockImplementation(async (next) => {
        persisted = structuredClone(next as Record<string, unknown>);
      });
      vi.spyOn(plugin as never, "updateStatusBar")
        .mockImplementation(() => undefined);
      return plugin;
    };

    const first = newPlugin();
    // A brand-new vault: loadData() returns null, so the latch must still bind
    // to the default OneDrive book instead of staying null forever.
    await first.loadSyncSettings();
    expect(first.syncDirection).toBe("two-way");

    // Any settings save must now include the direction of the loaded book.
    await first.saveSyncSettings();
    expect(persisted?.["sync-direction"]).toBe("two-way");

    await expect(first.updateSyncDirection("one-way")).resolves.toBe(true);
    expect(persisted?.["sync-direction"]).toBe("one-way");

    // Simulated restart: the persisted one-way choice survives reload.
    const restarted = newPlugin();
    await restarted.loadSyncSettings();
    expect(restarted.syncDirection).toBe("one-way");
  });
});

describe("M3: RS adoption marker clear is best-effort", () => {
  type MarkerClearRuntime = {
    clearRsAdoptionMarkerAfterAuthorityCommit(): Promise<void>;
  };

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps the marker and resolves when the clear write fails", async () => {
    const plugin = new EasySyncPlugin();
    plugin.state = { isV2StateActive: true } as never;
    plugin.rsAdoptionMarker = { ...ONEDRIVE_MARKER } as never;
    const warn = vi.spyOn(plugin.diag, "warn").mockImplementation(() => undefined);
    const update = vi
      .spyOn(plugin as never, "updatePluginData")
      .mockRejectedValue(new Error("disk full"));

    await expect(
      (plugin as unknown as MarkerClearRuntime)
        .clearRsAdoptionMarkerAfterAuthorityCommit(),
    ).resolves.toBeUndefined();

    expect(update).toHaveBeenCalledOnce();
    expect(plugin.rsAdoptionMarker).toEqual(ONEDRIVE_MARKER);
    expect(warn).toHaveBeenCalledWith(
      "state",
      expect.stringContaining("keeping it for the next round"),
      "disk full",
    );
  });

  it("clears the marker only after a successful write and then arms the completion notice", async () => {
    vi.useFakeTimers();
    const plugin = new EasySyncPlugin();
    plugin.state = { isV2StateActive: true } as never;
    plugin.rsAdoptionMarker = { ...ONEDRIVE_MARKER } as never;
    const show = vi.fn();
    plugin.noticeCenter = { show } as never;
    let written: Record<string, unknown> | null = null;
    vi.spyOn(plugin as never, "updatePluginData").mockImplementation(
      (async (mutator: (data: Record<string, unknown>) => void) => {
      const data: Record<string, unknown> = {
        "rs-adoption-marker": ONEDRIVE_MARKER,
      };
      mutator(data);
      written = data;
      }) as never,
    );

    await (plugin as unknown as MarkerClearRuntime)
      .clearRsAdoptionMarkerAfterAuthorityCommit();

    expect(written).not.toBeNull();
    expect(written!["rs-adoption-marker"]).toBeUndefined();
    expect(plugin.rsAdoptionMarker).toBeNull();

    await vi.advanceTimersByTimeAsync(8_000);
    expect(show).toHaveBeenCalledWith(
      expect.objectContaining({ key: "rs-migration-completed" }),
    );
  });
});

describe("M4: reconciliation revalidates facts and tokens inside the commit lock", () => {
  type CommitRuntime = {
    opLock: string | null;
    commitCommunityPluginParticipationCommands(
      commands: readonly unknown[],
      options: Record<string, unknown>,
    ): Promise<void>;
    reconcileCommunityPluginParticipationFromLocalBundles(input: {
      trigger: string;
      pluginIds?: readonly string[];
      allowedLockHolder?: string;
    }): Promise<{ followUpPluginIds: string[] }>;
  };

  function excludedParticipation(): DeviceCommunityPluginParticipationV1 {
    return reduceDeviceCommunityPluginParticipation(
      reduceDeviceCommunityPluginParticipation(
        {
          schemaVersion: 1,
          kind: "device-community-plugin-participation",
          scopeEnabled: true,
          pluginsById: {},
        },
        { type: "request-join", pluginId: "calendar" },
      ),
      { type: "confirm-excluded", pluginId: "calendar" },
    );
  }

  it("skips the durable write when validateBeforeCommit returns false, inside the shared lock", async () => {
    const plugin = makePlugin();
    const attached = attachParticipationState(plugin, excludedParticipation());
    const runtime = plugin as unknown as CommitRuntime;
    let lockSeen: string | null = null;
    let calls = 0;

    await runtime.commitCommunityPluginParticipationCommands(
      [{ type: "confirm-excluded", pluginId: "calendar" }],
      {
        validateBeforeCommit: async () => {
          calls += 1;
          lockSeen = runtime.opLock;
          return false;
        },
      },
    );

    expect(calls).toBe(1);
    expect(lockSeen).toBe("community-plugin-participation");
    expect(attached.state.updateCommunityPluginParticipationBatch)
      .not.toHaveBeenCalled();
    expect(runtime.opLock).toBeNull();
  });

  it("plans request-exit from stale facts but skips the commit when the bundle is recreated during validation", async () => {
    vi.useFakeTimers();
    try {
      const plugin = makePlugin();
      const attached = attachParticipationState(plugin, participating("calendar"));
      const runtime = plugin as unknown as CommitRuntime;
      let mainExistsCalls = 0;
      plugin.app.vault.adapter.exists = vi.fn(async (path: string) => {
        if (!path.endsWith("/main.js")) return false;
        mainExistsCalls += 1;
        // First observation: the bundle is absent (would request-exit). Second
        // observation inside the lock: main.js is back (partial) → invalid.
        return mainExistsCalls > 1;
      });
      const captured: Array<Record<string, unknown>> = [];
      const commit = vi.fn(async (
        _commands: readonly unknown[],
        options: Record<string, unknown>,
      ) => {
        captured.push(options);
        const validate = options.validateBeforeCommit as
          | (() => Promise<boolean>)
          | undefined;
        if (validate) await validate();
      });
      vi.spyOn(plugin as never, "commitCommunityPluginParticipationCommands")
        .mockImplementation(commit as never);

      const outcome = await runtime
        .reconcileCommunityPluginParticipationFromLocalBundles({
          trigger: "local-reconciliation-queue",
          pluginIds: ["calendar"],
        });

      expect(commit).toHaveBeenCalledOnce();
      expect(captured[0]!.validateBeforeCommit).toEqual(expect.any(Function));
      // The stale request-exit was skipped: participation still says
      // participating, and the plugin is re-queued for a fresh pass.
      expect(attached.current().pluginsById.calendar?.phase).toBe("participating");
      expect(plugin.pendingCommunityPluginReconciliationIds.has("calendar")).toBe(true);
      expect(outcome.followUpPluginIds).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a commit whose reconciliation token was superseded, without writing", async () => {
    const plugin = makePlugin();
    attachParticipationState(plugin, participating("calendar"));
    plugin.pendingCommunityPluginReconciliationIds.set("calendar", 7);
    const observedRoutes: string[] = [];
    plugin.app.vault.adapter.exists = vi.fn(async (path: string) => {
      if (path.endsWith("/main.js") || path.endsWith("/manifest.json")) {
        observedRoutes.push(path);
      }
      return false;
    });
    let captured: Record<string, unknown> | null = null;
    vi.spyOn(plugin as never, "commitCommunityPluginParticipationCommands")
      .mockImplementation((async (_commands: unknown, options: Record<string, unknown>) => {
      captured = options;
      const validate = options.validateBeforeCommit as
        | (() => Promise<boolean>);
      await validate();
      }) as never);

    await (plugin as unknown as CommitRuntime)
      .reconcileCommunityPluginParticipationFromLocalBundles({
        trigger: "local-reconciliation-queue",
        pluginIds: ["calendar"],
      });

    const validate = captured!.validateBeforeCommit as () => Promise<boolean>;
    // A newer reconciliation token lands (e.g. event handler re-queued).
    plugin.pendingCommunityPluginReconciliationIds.set("calendar", 999);
    await expect(validate()).resolves.toBe(false);

    // Still the token captured at observation time and the bundle is still
    // absent → validation passes.
    plugin.pendingCommunityPluginReconciliationIds.set("calendar", 7);
    await expect(validate()).resolves.toBe(true);
  });
});

describe("P1-2: community cleanup excludes concurrent join/restore", () => {
  const cleanupCatalog = {
    version: 1,
    complete: true,
    stale: false,
    revision: 5,
    observedAt: 1,
    sourceDigest: "a".repeat(64),
    scope: {},
    entries: [{
      pluginId: "calendar",
      bundleState: "complete",
      bundleDigest: "b".repeat(64),
      members: [{
        path: ".obsidian/plugins/calendar/main.js",
        remoteId: "id:main",
        parentId: "folder",
        size: 10,
        mtime: 1,
        eTag: "etag:main",
        cTag: "ctag:main",
        sha256Hash: null,
        quickXorHash: null,
      }],
    }],
  };

  function cleanupPlugin() {
    const plugin = makePlugin();
    const attached = attachParticipationState(
      plugin,
      reduceDeviceCommunityPluginParticipation(
        {
          schemaVersion: 1,
          kind: "device-community-plugin-participation",
          scopeEnabled: true,
          pluginsById: {},
        },
        { type: "confirm-excluded", pluginId: "calendar" },
      ),
    );
    plugin.noticeCenter = {
      show: vi.fn(),
      clear: vi.fn(),
      dispose: vi.fn(),
    } as never;
    plugin.app.loadLocalStorage = vi.fn().mockReturnValue(null);
    plugin.app.saveLocalStorage = vi.fn();
    plugin.startCommunityPluginJoinNow = vi.fn() as never;
    return { plugin, attached };
  }

  it("holds the shared lock across the awaited refresh: a concurrent join is rejected as busy and phase stays excluded", async () => {
    const { plugin, attached } = cleanupPlugin();
    let releaseRefresh!: (value: unknown) => void;
    plugin.refreshCommunityPluginRemoteCatalog = vi.fn(
      () => new Promise((resolve) => {
        releaseRefresh = resolve;
      }),
    ) as never;
    const runCleanup = vi.fn().mockResolvedValue({ status: "completed", deleted: 2 });
    plugin.syncExecutor = {
      isRunning: false,
      hasActivityInFlight: false,
      runCommunityPluginCloudCleanup: runCleanup,
      setCommunityPluginSyncPolicy: vi.fn(),
      getMobileDesktopOnlyCommunityPluginIds: vi.fn(() => []),
    } as never;

    const cleanup = plugin.runCommunityPluginCloudCleanup("calendar");
    for (let index = 0; index < 15; index += 1) await Promise.resolve();
    expect(plugin.refreshCommunityPluginRemoteCatalog).toHaveBeenCalledOnce();

    // User clicks "download and sync" / restore while the refresh is awaiting.
    await expect(
      plugin.updateCommunityPluginFilesSelection("calendar", true),
    ).rejects.toThrow(/busy|locked|running/i);
    expect(attached.current().pluginsById.calendar?.phase).toBe("excluded");
    expect(runCleanup).not.toHaveBeenCalled();

    releaseRefresh(cleanupCatalog);
    await expect(cleanup).resolves.toBe(true);
    expect(runCleanup).toHaveBeenCalledWith(
      "calendar",
      { entries: [expect.objectContaining({ driveId: "id:main" })] },
    );
  });

  it("aborts after the refresh when participation changed during the await (no delete call)", async () => {
    const { plugin, attached } = cleanupPlugin();
    plugin.refreshCommunityPluginRemoteCatalog = vi.fn(async () => {
      // A join request that somehow landed while the delta refresh was in
      // flight: the post-refresh revalidation must refuse to clean.
      await attached.state.updateCommunityPluginParticipation({
        type: "request-join",
        pluginId: "calendar",
      });
      return cleanupCatalog;
    }) as never;
    const runCleanup = vi.fn();
    plugin.syncExecutor = {
      isRunning: false,
      hasActivityInFlight: false,
      runCommunityPluginCloudCleanup: runCleanup,
    } as never;

    await expect(plugin.runCommunityPluginCloudCleanup("calendar"))
      .resolves.toBe(false);

    expect(runCleanup).not.toHaveBeenCalled();
    expect(attached.current().pluginsById.calendar?.phase).toBe("join-requested");
    expect(plugin.noticeCenter.show).toHaveBeenCalledWith(
      expect.objectContaining({ key: "cloud-cleanup:busy:calendar" }),
    );
    expect(plugin.opLock).toBeNull();
  });

  it("aborts when an executor activity starts during the refresh", async () => {
    const { plugin } = cleanupPlugin();
    const executor = {
      isRunning: false,
      hasActivityInFlight: false,
      runCommunityPluginCloudCleanup: vi.fn(),
    };
    plugin.syncExecutor = executor as never;
    plugin.refreshCommunityPluginRemoteCatalog = vi.fn(async () => {
      executor.hasActivityInFlight = true;
      return cleanupCatalog;
    }) as never;

    await expect(plugin.runCommunityPluginCloudCleanup("calendar"))
      .resolves.toBe(false);
    expect(executor.runCommunityPluginCloudCleanup).not.toHaveBeenCalled();
    expect(plugin.opLock).toBeNull();
  });
});

describe("M1: unloaded instances never arm timers or continuations", () => {
  type GuardRuntime = {
    unloaded: boolean;
    autoSyncTimer: number | null;
    startAutoSync(): void;
    requestDescendantFileReconstructionContinuation(trigger: string): boolean;
    runScheduledMutationRecovery(): Promise<{ state: string }>;
    requestMutationRecoveryObservation(trigger: string): boolean;
  };

  function unloadedRuntime(): { plugin: EasySyncPlugin; runtime: GuardRuntime } {
    const plugin = new EasySyncPlugin();
    const runtime = plugin as unknown as GuardRuntime;
    runtime.unloaded = true;
    runtime.autoSyncTimer = null;
    // The timer guards must not even look at scheduler internals once dead.
    plugin.state = {
      isV2StateActive: true,
      confirmedDescendantFileReconstruction: true,
      mutationLedger: [{ intent: { operationId: "x" } }],
    } as never;
    return { plugin, runtime };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not arm the update-check, auto-sync or descendant timers after unload", async () => {
    const { plugin, runtime } = unloadedRuntime();
    const reminder = plugin.updateReminderController;
    reminder.scheduleNextUpdateCheck(1_000);
    reminder.runUpdateCheckFlow({ coldStart: true });
    runtime.startAutoSync();
    expect(reminder.updateCheckTimerHandle).toBeNull();
    expect(runtime.autoSyncTimer).toBeNull();
    expect(runtime.requestDescendantFileReconstructionContinuation("foreground"))
      .toBe(false);
    await Promise.resolve();
    expect(reminder.updateCheckTimerHandle).toBeNull();
  });

  it("does not schedule mutation recovery or report a startup observation after unload", async () => {
    const { runtime } = unloadedRuntime();
    expect(runtime.requestMutationRecoveryObservation("foreground")).toBe(false);
    await expect(runtime.runScheduledMutationRecovery()).resolves.toEqual({
      state: "inactive",
    });
  });
});

describe("M2: compat timers are owned by the main window, not whichever window is active", () => {
  interface FakeTimerWindow {
    activeWindow?: unknown;
    timerCount: () => number;
    clearCalls: number[];
    setTimeout: (handler: () => unknown, timeout?: number) => number;
    clearTimeout: (handle: number) => void;
    setInterval: (handler: () => unknown, timeout?: number) => number;
    clearInterval: (handle: number) => void;
  }

  function makeTimerWindow(): FakeTimerWindow {
    const timers = new Map<number, ReturnType<typeof setTimeout>>();
    let nextHandle = 1;
    const window: FakeTimerWindow = {
      timerCount: () => timers.size,
      clearCalls: [],
      setTimeout: (handler, timeout) => {
        const handle = nextHandle++;
        timers.set(
          handle,
          setTimeout(() => {
            timers.delete(handle);
            handler();
          }, timeout),
        );
        return handle;
      },
      clearTimeout: (handle) => {
        window.clearCalls.push(handle);
        const timer = timers.get(handle);
        if (timer !== undefined) {
          clearTimeout(timer);
          timers.delete(handle);
        }
      },
      setInterval: (handler, timeout) => {
        const handle = nextHandle++;
        timers.set(handle, setInterval(handler, timeout));
        return handle;
      },
      clearInterval: (handle) => {
        window.clearCalls.push(handle);
        const timer = timers.get(handle);
        if (timer !== undefined) {
          clearInterval(timer as ReturnType<typeof setInterval>);
          timers.delete(handle);
        }
      },
    };
    return window;
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("clears on the window that created the timer even after activeWindow switches", async () => {
    const mainWindow = makeTimerWindow();
    const popoutWindow = makeTimerWindow();
    const globals = globalThis as { window?: unknown };
    const previousWindow = globals.window;
    globals.window = mainWindow;
    try {
      let fired = false;
      const handle = compatSetTimeout(() => {
        fired = true;
      }, 15);
      // A pop-out becomes the active window between set and clear; the old
      // implementation routed the clear to the popout's handle namespace.
      mainWindow.activeWindow = popoutWindow;
      compatClearTimeout(handle);
      expect(mainWindow.timerCount()).toBe(0);
      expect(popoutWindow.clearCalls).toEqual([]);
      await new Promise((resolve) => setTimeout(resolve, 35));
      expect(fired).toBe(false);

      // A literal `window.setTimeout` (sync-panel-controller / main) pairs
      // with the compat clear too.
      let literalFired = false;
      const literalHandle = mainWindow.setTimeout(() => {
        literalFired = true;
      }, 15);
      compatClearTimeout(literalHandle);
      await new Promise((resolve) => setTimeout(resolve, 35));
      expect(literalFired).toBe(false);
      expect(popoutWindow.clearCalls).toEqual([]);

      // Intervals follow the same owner-window rule.
      let ticks = 0;
      const interval = compatSetInterval(() => {
        ticks += 1;
      }, 5);
      compatClearInterval(interval);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(ticks).toBe(0);
      expect(popoutWindow.clearCalls).toEqual([]);
    } finally {
      if (previousWindow === undefined) {
        delete globals.window;
      } else {
        globals.window = previousWindow;
      }
    }
  });
});
