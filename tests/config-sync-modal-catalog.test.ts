import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigSyncModal } from "../src/ui/config-sync-modal";
import { SequentialSettingsUpdateQueue } from "../src/ui/sequential-settings-update-queue";

// The danger confirm dialog is the user's intent gate; the flow under
// test starts after it resolves affirmative.
vi.mock("../src/ui/confirm-modal", () => ({
  ConfirmModal: class {
    awaitConfirm(): Promise<boolean> {
      return Promise.resolve(true);
    }
  },
}));

/**
 * Behavior contract for the community-plugin manager's remote catalog refresh:
 * an in-flight sync round defers the refresh once (notice + automatic retry
 * after the round), while a refresh failure stays silent — the manager shows
 * the last trusted catalog and the next manager open retries.
 *
 * Construction pattern mirrors settings-tab.test.ts modal tests: prototype
 * instance with mocks injected for plugin services and render entry points.
 */
function createManagerModal(overrides: {
  hasActivityInFlight?: boolean;
  refreshResult?: Promise<null> | Promise<never>;
  ensureNames?: ReturnType<typeof vi.fn>;
} = {}) {
  const refresh = vi.fn()
    .mockReturnValue(overrides.refreshResult ?? Promise.resolve(null));
  const ensureNames = overrides.ensureNames
    ?? vi.fn().mockResolvedValue(undefined);
  const modal = Object.create(ConfigSyncModal.prototype) as ConfigSyncModal;
  Object.assign(modal as object, {
    plugin: {
      app: {},
      i18n: { t: (key: string) => key },
      syncExecutor: {
        hasActivityInFlight: overrides.hasActivityInFlight ?? false,
      },
      refreshCommunityPluginRemoteCatalog: refresh,
      ensureCommunityPluginDisplayNames: ensureNames,
    },
    destroyed: false,
    listScrollEl: null,
    inventory: [],
    remoteInventoryAvailable: false,
    inventoryLoading: true,
    inventoryLoadFailed: false,
    catalogRefreshSkippedWhileSyncing: false,
    renderCommunityPluginManager: vi.fn(),
    requestCommunityPluginInventoryRefresh: vi.fn(),
    renderPluginListArea: vi.fn(),
  });
  return { modal, refresh, ensureNames };
}

describe("community plugin manager catalog refresh visibility", () => {
  it("skips the refresh while a sync round is in flight and marks the follow-up", async () => {
    const { modal, refresh } = createManagerModal({
      hasActivityInFlight: true,
    });
    await (modal as unknown as {
      openCommunityPluginManager(column: "files" | "data"): Promise<void>;
    }).openCommunityPluginManager("files");
    expect(modal.catalogRefreshSkippedWhileSyncing).toBe(true);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("refreshes immediately when no sync round is in flight", async () => {
    const { modal, refresh } = createManagerModal({
      hasActivityInFlight: false,
    });
    await (modal as unknown as {
      openCommunityPluginManager(column: "files" | "data"): Promise<void>;
    }).openCommunityPluginManager("files");
    expect(modal.catalogRefreshSkippedWhileSyncing).toBe(false);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("fills remote-only display names after the catalog refresh settles", async () => {
    const { modal, ensureNames } = createManagerModal();
    await (modal as unknown as {
      openCommunityPluginManager(column: "files" | "data"): Promise<void>;
    }).openCommunityPluginManager("files");
    await Promise.resolve();
    await Promise.resolve();
    expect(ensureNames).toHaveBeenCalledOnce();
  });

  it("does not read display names while a sync round is in flight", async () => {
    const { modal, ensureNames } = createManagerModal({
      hasActivityInFlight: true,
    });
    await (modal as unknown as {
      openCommunityPluginManager(column: "files" | "data"): Promise<void>;
    }).openCommunityPluginManager("files");
    await Promise.resolve();
    await Promise.resolve();
    expect(ensureNames).not.toHaveBeenCalled();
  });

  it("retries the skipped refresh once the in-flight sync ends (revision arrives)", async () => {
    const { modal, refresh } = createManagerModal();
    modal.catalogRefreshSkippedWhileSyncing = true;
    (modal as unknown as {
      handleCommunityPluginInventoryRevision(_revision: number): void;
    }).handleCommunityPluginInventoryRevision(1);
    expect(refresh).toHaveBeenCalledOnce();
    expect(modal.catalogRefreshSkippedWhileSyncing).toBe(false);
  });

  it("keeps waiting when the revision arrives while sync is still running", async () => {
    const { modal, refresh } = createManagerModal();
    modal.catalogRefreshSkippedWhileSyncing = true;
    (modal.plugin as unknown as {
      syncExecutor: { hasActivityInFlight: boolean };
    }).syncExecutor.hasActivityInFlight = true;
    (modal as unknown as {
      handleCommunityPluginInventoryRevision(_revision: number): void;
    }).handleCommunityPluginInventoryRevision(1);
    expect(refresh).not.toHaveBeenCalled();
    expect(modal.catalogRefreshSkippedWhileSyncing).toBe(true);
  });

  it("keeps a failed refresh silent: no row, no flag — the next manager open retries", async () => {
    const { modal, refresh } = createManagerModal();
    modal.catalogRefreshSkippedWhileSyncing = true;
    refresh.mockReturnValue(Promise.reject(new Error("delta failed")));
    (modal as unknown as {
      refreshRemoteCatalogOnce(): void;
    }).refreshRemoteCatalogOnce();
    await Promise.resolve();
    await Promise.resolve();
    expect(refresh).toHaveBeenCalledOnce();
    // The marker is cleared before the retry attempt; this assertion only pins
    // the state after the failed follow-up (production does not re-queue it).
    expect(modal.catalogRefreshSkippedWhileSyncing).toBe(true);
    expect(modal.renderPluginListArea).not.toHaveBeenCalled();
  });
});

describe("community plugin cleanup confirm row visibility", () => {
  const SCOPE = {
    accountId: "account-1",
    driveId: "drive-1",
    vaultFolderId: "vault-1",
    filesRootId: "files-1",
  };

  function createCleanupModal(
    cleanupImplementation: () => Promise<boolean>,
  ) {
    const modal = Object.create(ConfigSyncModal.prototype) as ConfigSyncModal;
    const cleanup = vi.fn(cleanupImplementation);
    const startSync = vi.fn();
    Object.assign(modal as object, {
      plugin: {
        app: {},
        i18n: { t: (key: string) => key },
        state: {
          boundAccountId: "account-1",
          remoteScope: SCOPE,
        },
        runSettingsMutationWhenSyncIdle: (run: () => Promise<void>) => run(),
        runCommunityPluginCloudCleanup: cleanup,
        startCommunityPluginJoinNow: startSync,
      },
      destroyed: false,
      cleanedPluginIds: new Set<string>(),
      pendingCommunityPluginCloudCleanupSync: false,
      settingsUpdateQueue: new SequentialSettingsUpdateQueue(),
      renderPluginListArea: vi.fn(),
      requestCommunityPluginInventoryRefresh: vi.fn(),
    });
    return { modal, cleanup, startSync };
  }

  async function confirm(
    modal: ConfigSyncModal,
    pluginId = "calendar",
  ): Promise<void> {
    await (modal as unknown as {
      confirmCommunityPluginCloudCleanup(
        item: { id: string },
        displayName: string,
      ): Promise<void>;
    }).confirmCommunityPluginCloudCleanup({ id: pluginId }, pluginId);
  }

  it("removes the row from the list immediately after confirmation and keeps it hidden on success", async () => {
    const { modal, cleanup, startSync } = createCleanupModal(
      () => Promise.resolve(true),
    );
    let hiddenAtCallTime = false;
    cleanup.mockImplementation(async () => {
      hiddenAtCallTime = (modal as unknown as {
        cleanedPluginIds: Set<string>;
      }).cleanedPluginIds.has("calendar");
      return true;
    });
    await confirm(modal);
    // 确认即放行: the row is optimistically hidden BEFORE the transaction
    // resolves, reusing the existing hiding mechanism.
    expect(hiddenAtCallTime).toBe(true);
    expect((modal as unknown as {
      cleanedPluginIds: Set<string>;
    }).cleanedPluginIds.has("calendar")).toBe(true);
    expect(modal.renderPluginListArea).toHaveBeenCalled();
    expect(modal.requestCommunityPluginInventoryRefresh).toHaveBeenCalled();
    // Manager queue owns the immediate-sync tail so a batch starts one round
    // only after every confirmed cleanup settled.
    expect(cleanup).toHaveBeenCalledWith("calendar", {
      deferJoinSyncRound: true,
      expectedCloudBinding: {
        boundAccountId: "account-1",
        scope: SCOPE,
      },
      catalogBatchId: expect.any(String),
    });
    expect(startSync).toHaveBeenCalledTimes(1);
  });

  it("restores the row when the cleanup reports failure or blockage", async () => {
    const { modal, startSync } = createCleanupModal(
      () => Promise.resolve(false),
    );
    await confirm(modal);
    expect((modal as unknown as {
      cleanedPluginIds: Set<string>;
    }).cleanedPluginIds.has("calendar")).toBe(false);
    expect(modal.renderPluginListArea).toHaveBeenCalled();
    expect(modal.requestCommunityPluginInventoryRefresh).not.toHaveBeenCalled();
    expect(startSync).not.toHaveBeenCalled();
  });

  it("keeps the confirmed row hidden while a sync-idle wait defers the cleanup", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { modal, cleanup, startSync } = createCleanupModal(
      () => Promise.resolve(true),
    );
    const plugin = (modal as unknown as {
      plugin: {
        runSettingsMutationWhenSyncIdle: (run: () => Promise<void>) => Promise<void>;
      };
    }).plugin;
    const runWhenIdle = vi.fn(async (run: () => Promise<void>) => {
      await gate;
      return run();
    });
    plugin.runSettingsMutationWhenSyncIdle = runWhenIdle;

    const pending = confirm(modal);
    await vi.waitFor(() => expect(runWhenIdle).toHaveBeenCalledTimes(1));
    expect(cleanup).not.toHaveBeenCalled();
    expect((modal as unknown as {
      cleanedPluginIds: Set<string>;
    }).cleanedPluginIds.has("calendar")).toBe(true);

    release();
    await pending;
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(startSync).toHaveBeenCalledTimes(1);
  });

  it("restores the row and reports the failure when the queued mutation rejects", async () => {
    const { modal, cleanup, startSync } = createCleanupModal(
      () => Promise.resolve(true),
    );
    const failure = new Error("unloaded");
    const plugin = (modal as unknown as {
      plugin: {
        runSettingsMutationWhenSyncIdle: (run: () => Promise<void>) => Promise<void>;
      };
    }).plugin;
    plugin.runSettingsMutationWhenSyncIdle = vi.fn().mockRejectedValue(failure);
    const showError = vi.fn();
    (modal as unknown as {
      showSyncPathSettingsError: (error: unknown) => void;
    }).showSyncPathSettingsError = showError;

    await confirm(modal);
    expect(cleanup).not.toHaveBeenCalled();
    expect(showError).toHaveBeenCalledWith(failure);
    expect((modal as unknown as {
      cleanedPluginIds: Set<string>;
    }).cleanedPluginIds.has("calendar")).toBe(false);
    expect(startSync).not.toHaveBeenCalled();
  });

  it("finishes a confirmed cleanup after the modal closes and still flushes one tail sync", async () => {
    const resolvers: Array<(ok: boolean) => void> = [];
    const { modal, cleanup, startSync } = createCleanupModal(
      () => new Promise<boolean>((resolve) => resolvers.push(resolve)),
    );
    const pending = confirm(modal);
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(1));
    (modal as unknown as { destroyed: boolean }).destroyed = true;
    resolvers.shift()!(true);
    await pending;
    expect((modal as unknown as {
      cleanedPluginIds: Set<string>;
    }).cleanedPluginIds.has("calendar")).toBe(true);
    expect(startSync).toHaveBeenCalledTimes(1);
  });

  it("passes a missing cloud binding as null so the main side fails closed", async () => {
    const { modal, cleanup } = createCleanupModal(() => Promise.resolve(false));
    (modal as unknown as { plugin: { state?: unknown } }).plugin.state = undefined;
    await confirm(modal);
    expect(cleanup).toHaveBeenCalledWith("calendar", {
      deferJoinSyncRound: true,
      expectedCloudBinding: null,
      catalogBatchId: expect.any(String),
    });
    expect((modal as unknown as {
      cleanedPluginIds: Set<string>;
    }).cleanedPluginIds.has("calendar")).toBe(false);
  });

  it("runs confirmed cleanups serially and flushes one tail sync after the queue drains", async () => {
    const resolvers: Array<(ok: boolean) => void> = [];
    const { modal, cleanup, startSync } = createCleanupModal(
      () => new Promise<boolean>((resolve) => resolvers.push(resolve)),
    );
    const first = confirm(modal, "calendar");
    const second = confirm(modal, "tasks");
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(1));
    expect(cleanup).toHaveBeenLastCalledWith(
      "calendar",
      expect.objectContaining({
        deferJoinSyncRound: true,
        catalogBatchId: expect.any(String),
      }),
    );
    expect((modal as unknown as {
      cleanedPluginIds: Set<string>;
    }).cleanedPluginIds.has("tasks")).toBe(true);
    expect(startSync).not.toHaveBeenCalled();

    resolvers.shift()!(true);
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(2));
    expect(cleanup).toHaveBeenLastCalledWith(
      "tasks",
      expect.objectContaining({ deferJoinSyncRound: true }),
    );
    expect(startSync).not.toHaveBeenCalled();

    resolvers.shift()!(false);
    await Promise.all([first, second]);
    // Only the successful row stays hidden; the failed row returns and the
    // batch still triggers its single tail sync for the successful delete.
    expect((modal as unknown as {
      cleanedPluginIds: Set<string>;
    }).cleanedPluginIds.has("calendar")).toBe(true);
    expect((modal as unknown as {
      cleanedPluginIds: Set<string>;
    }).cleanedPluginIds.has("tasks")).toBe(false);
    expect(startSync).toHaveBeenCalledTimes(1);
  });

  it("shares one catalog batch id across a queue drain and starts a new one after idle", async () => {
    const resolvers: Array<(ok: boolean) => void> = [];
    const { modal, cleanup } = createCleanupModal(
      () => new Promise<boolean>((resolve) => resolvers.push(resolve)),
    );
    const first = confirm(modal, "calendar");
    const second = confirm(modal, "tasks");
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(1));
    const firstBatchId = (cleanup.mock.calls[0]![1] as {
      catalogBatchId: string;
    }).catalogBatchId;
    resolvers.shift()!(true);
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(2));
    const secondBatchId = (cleanup.mock.calls[1]![1] as {
      catalogBatchId: string;
    }).catalogBatchId;
    expect(secondBatchId).toBe(firstBatchId);
    resolvers.shift()!(true);
    await Promise.all([first, second]);
    await vi.waitFor(() => expect(
      (modal as never as { activeCleanupCatalogBatchId: string | null })
        .activeCleanupCatalogBatchId,
    ).toBeNull());

    const third = confirm(modal, "other");
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(3));
    const thirdBatchId = (cleanup.mock.calls[2]![1] as {
      catalogBatchId: string;
    }).catalogBatchId;
    expect(thirdBatchId).not.toBe(firstBatchId);
    resolvers.shift()!(true);
    await third;
  });
});

describe("community plugin manager render coalescing", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function createCoalescingModal() {
    const modal = Object.create(ConfigSyncModal.prototype) as ConfigSyncModal;
    Object.assign(modal as object, {
      plugin: { app: {}, i18n: { t: (key: string) => key } },
      destroyed: false,
      searchQuery: "",
      searchRenderDebounce: null,
      lastInventoryReloadCompletedAt: 0,
      inventoryReloadGateTimer: null,
      inventoryRevisionRefreshRunning: false,
      inventoryRevisionRefreshPending: false,
      catalogRefreshSkippedWhileSyncing: false,
      view: "community-plugin-files" as const,
      renderPluginListArea: vi.fn(),
      reloadCommunityPluginManager: vi.fn(async () => {}),
      getManagerColumn: vi.fn(() => "files" as const),
    });
    return modal;
  }

  function reloadCalls(modal: ConfigSyncModal): ReturnType<typeof vi.fn> {
    return (modal as unknown as {
      reloadCommunityPluginManager: ReturnType<typeof vi.fn>;
    }).reloadCommunityPluginManager;
  }

  it("coalesces search keystrokes into one list re-render after the quiet gap", async () => {
    vi.useFakeTimers();
    const modal = createCoalescingModal();
    const handle = (modal as unknown as {
      handleSearchInput(value: string): void;
    });
    handle.handleSearchInput("a");
    handle.handleSearchInput("ap");
    handle.handleSearchInput("app");
    await vi.advanceTimersByTimeAsync(0);
    expect(modal.renderPluginListArea).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(modal.renderPluginListArea).toHaveBeenCalledTimes(1);
    expect(modal.searchQuery).toBe("app");
  });

  it("does not re-render the list after the modal is destroyed", async () => {
    vi.useFakeTimers();
    const modal = createCoalescingModal();
    modal.destroyed = true;
    (modal as unknown as {
      handleSearchInput(value: string): void;
    }).handleSearchInput("a");
    await vi.advanceTimersByTimeAsync(200);
    expect(modal.renderPluginListArea).not.toHaveBeenCalled();
  });

  it("gates inventory-event rebuilds to one full remount per quiet interval", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-18T00:00:00Z"));
    const modal = createCoalescingModal();
    // The previous reload just completed — directory events streamed inside
    // the quiet window must coalesce instead of remounting the list each time.
    modal.lastInventoryReloadCompletedAt = Date.now();
    const handle = (modal as unknown as {
      handleCommunityPluginInventoryRevision(_revision: number): void;
    });
    handle.handleCommunityPluginInventoryRevision(1);
    handle.handleCommunityPluginInventoryRevision(2);
    handle.handleCommunityPluginInventoryRevision(3);
    await vi.advanceTimersByTimeAsync(0);
    expect(reloadCalls(modal)).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(reloadCalls(modal)).toHaveBeenCalledTimes(1);
    expect(modal.inventoryRevisionRefreshPending).toBe(false);
  });

  it("rebuilds immediately when the last reload is outside the quiet window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-18T00:00:00Z"));
    const modal = createCoalescingModal();
    modal.lastInventoryReloadCompletedAt = Date.now() - 1000;
    (modal as unknown as {
      handleCommunityPluginInventoryRevision(_revision: number): void;
    }).handleCommunityPluginInventoryRevision(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(reloadCalls(modal)).toHaveBeenCalledTimes(1);
  });
});
