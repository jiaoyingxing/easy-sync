/**
 * Regression coverage for round-2 community-plugin M3: the restricted-plugin
 * "one confirmation" path must enable plugin files participation and the data
 * policy as one logical commit.
 *
 * The manager computes the data-policy patch and calls the single main method
 * `enableCommunityPluginFilesWithSyncPathSettings`; main commits the settings
 * transition first, then the `request-join` participation batch as the final
 * authority, and compensates the settings back to their previous value when
 * that final write fails. These tests drive the real main plugin + a fake
 * state/settings layer, plus the real modal helper, and prove that a busy or
 * failing confirmation never leaves the files switch on with data off.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Notice } from "obsidian";
import EasySyncPlugin from "../src/main";
import { ConfigSyncModal } from "../src/ui/config-sync-modal";
import { SequentialSettingsUpdateQueue } from "../src/ui/sequential-settings-update-queue";
import { SyncPathSettingsUpdateError } from "../src/sync/sync-path-settings-error";
import {
  cloneCommunityPluginSyncPolicy,
  isPluginSelected,
} from "../src/sync/community-plugin-sync-policy";
import { enableCommunityPluginDataWithFiles } from "../src/sync/community-plugin-selection-update";
import { createEmptyCommunityPluginAdoptionMemory } from "../src/sync/community-plugin-adoption-memory";
import {
  createEmptyDeviceCommunityPluginParticipation,
  reduceDeviceCommunityPluginParticipation,
  type DeviceCommunityPluginParticipationV1,
} from "../src/sync/community-plugin-participation";
import {
  attachParticipationState,
  makePlugin,
} from "./helpers/main-sync-entry-harness";

const CALENDAR = "calendar";
const CLEANUP_MARKER = { pluginId: CALENDAR, cleanedAt: 1 };

interface M3State {
  commitSyncPathSettingsChange: ReturnType<typeof vi.fn>;
  updateCommunityPluginParticipationBatch: ReturnType<typeof vi.fn>;
  updateCommunityPluginParticipation: ReturnType<typeof vi.fn>;
}

type M3PluginInternals = {
  opLock: string | null;
  releaseOpLock(): void;
};

function excludedParticipation(): DeviceCommunityPluginParticipationV1 {
  return {
    schemaVersion: 1,
    kind: "device-community-plugin-participation",
    scopeEnabled: true,
    pluginsById: {
      [CALENDAR]: { pluginId: CALENDAR, phase: "excluded" },
    },
  };
}

function makeCommunityM3Harness(
  initial: DeviceCommunityPluginParticipationV1 = excludedParticipation(),
) {
  const plugin = makePlugin();
  plugin.manifest = {
    id: "easy-sync",
    dir: ".obsidian/plugins/easy-sync",
    version: "test",
  } as never;
  const attached = attachParticipationState(plugin, initial);
  const state = attached.state as unknown as M3State;
  const originalBatch = state.updateCommunityPluginParticipationBatch;

  let durableSettings: Record<string, unknown> = {};
  const commitSettings = vi.fn(async (
    _isPathInScope: (path: string) => boolean,
    persistSettings: (data: Record<string, unknown>) => void,
  ) => {
    const data: Record<string, unknown> = {};
    persistSettings(data);
    durableSettings = structuredClone(data);
  });
  state.commitSyncPathSettingsChange = commitSettings;

  let adoption = {
    ...createEmptyCommunityPluginAdoptionMemory(),
    ignoredPluginIds: [CALENDAR],
    pendingPluginIds: [CALENDAR],
  };
  state.getCommunityPluginAdoptionMemory = () => structuredClone(adoption);
  state.updateCommunityPluginAdoptionMemory = vi.fn(async (next: unknown) => {
    adoption = structuredClone(next as typeof adoption);
  });

  let markers: { pluginId: string; cleanedAt: number }[] = [{
    ...CLEANUP_MARKER,
  }];
  const appStorage = plugin.app as unknown as {
    loadLocalStorage: (key: string) => unknown;
    saveLocalStorage: (key: string, value: unknown) => void;
  };
  appStorage.loadLocalStorage = vi.fn(() => structuredClone(markers));
  appStorage.saveLocalStorage = vi.fn((_key: string, value: unknown) => {
    markers = structuredClone(value as typeof markers);
  });

  const scheduleJoinSync = vi.spyOn(
    plugin as never,
    "scheduleCommunityPluginJoinSync",
  ).mockImplementation(() => undefined);
  const startJoinNow = vi.spyOn(
    plugin as never,
    "startCommunityPluginJoinNow",
  ).mockImplementation(() => undefined);

  return {
    plugin,
    attached,
    state,
    originalBatch,
    commitSettings,
    scheduleJoinSync,
    startJoinNow,
    durableSettings: () => structuredClone(durableSettings),
    adoptionMemory: () => structuredClone(adoption),
    markers: () => structuredClone(markers),
  };
}

function oneConfirmPatch(plugin: EasySyncPlugin, pluginId = CALENDAR) {
  const next = enableCommunityPluginDataWithFiles(
    {
      filesEnabled: plugin.syncCommunityPlugins,
      dataEnabled: plugin.syncPluginData,
      policy: cloneCommunityPluginSyncPolicy(plugin.communityPluginSyncPolicy),
    },
    pluginId,
    [pluginId],
    plugin.manifest.id,
  );
  return {
    syncCommunityPlugins: next.filesEnabled,
    syncPluginData: next.dataEnabled,
    communityPluginSyncPolicy: next.policy,
  };
}

function isDataEffectivelyEnabled(
  plugin: EasySyncPlugin,
  pluginId = CALENDAR,
): boolean {
  return plugin.syncPluginData
    && plugin.isCommunityPluginFilesParticipationEnabled(pluginId)
    && isPluginSelected(plugin.communityPluginSyncPolicy.data, pluginId);
}

function durableDataPolicy(
  durable: Record<string, unknown>,
): { mode: string; pluginIds: string[] } {
  return (durable["community-plugin-sync-policy"] as {
    data: { mode: string; pluginIds: string[] };
  }).data;
}

type ModalInternals = {
  confirmPluginDataSelection(
    item: { id: string; name?: string; local?: boolean },
    enablePluginFiles: boolean,
  ): Promise<void>;
  settingsUpdateQueue: SequentialSettingsUpdateQueue;
  busyPluginRows: Set<string>;
  pendingPluginValues: Map<string, boolean>;
};

function makeModal(plugin: EasySyncPlugin) {
  const modal = Object.create(ConfigSyncModal.prototype) as ConfigSyncModal;
  Object.assign(modal as object, {
    plugin,
    destroyed: false,
    inventory: [{ id: CALENDAR, name: "Calendar", local: true }],
    confirmingDataRows: new Set<string>(),
    busyPluginRows: new Set<string>(),
    pendingPluginValues: new Map<string, boolean>(),
    settingsUpdateQueue: new SequentialSettingsUpdateQueue(),
    renderPluginListArea: vi.fn(),
    confirmExperimentalPluginData: vi.fn().mockResolvedValue(true),
  });
  return modal as unknown as ModalInternals;
}

describe("community M3: restricted-plugin one-confirm atomic files+data", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    Notice.created.length = 0;
  });

  it("commits request-join and the data policy together under one lock", async () => {
    const harness = makeCommunityM3Harness();
    const patch = oneConfirmPatch(harness.plugin);

    await harness.plugin.enableCommunityPluginFilesWithSyncPathSettings(
      CALENDAR,
      patch,
      { deferJoinSyncRound: true },
    );

    // Both switches are on and visible from the same committed state.
    expect(harness.attached.current().pluginsById[CALENDAR]?.phase)
      .toBe("join-requested");
    expect(harness.plugin.syncPluginData).toBe(true);
    expect(harness.plugin.isCommunityPluginFilesParticipationEnabled(CALENDAR))
      .toBe(true);
    expect(isDataEffectivelyEnabled(harness.plugin)).toBe(true);

    // One settings transition, one participation batch: no sequential
    // second settings write that can bounce off a busy round.
    expect(harness.commitSettings).toHaveBeenCalledOnce();
    expect(harness.durableSettings()["sync-plugin-data"]).toBe(true);
    expect(durableDataPolicy(harness.durableSettings())).toEqual({
      mode: "selected",
      pluginIds: [CALENDAR],
      restoringPluginIds: [CALENDAR],
    });
    expect(harness.state.updateCommunityPluginParticipationBatch)
      .toHaveBeenCalledOnce();
    expect(harness.state.updateCommunityPluginParticipation)
      .toHaveBeenCalledWith(expect.objectContaining({
        type: "request-join",
        pluginId: CALENDAR,
      }));

    // The deferred manager timing is preserved: no immediate round.
    expect(harness.scheduleJoinSync).toHaveBeenCalledWith("manager-toggle");
    expect(harness.startJoinNow).not.toHaveBeenCalled();

    // The adoption ignore/pending row and the cleanup marker are only revoked
    // after both writes landed.
    expect(harness.adoptionMemory())
      .toEqual(createEmptyCommunityPluginAdoptionMemory());
    expect(harness.markers()).toEqual([]);
    expect((harness.plugin as unknown as M3PluginInternals).opLock).toBeNull();
  });

  it("rolls the settings transition back when the final participation write fails", async () => {
    const harness = makeCommunityM3Harness();
    const patch = oneConfirmPatch(harness.plugin);
    harness.state.updateCommunityPluginParticipationBatch =
      vi.fn().mockRejectedValue(new Error("v2 write failed"));

    await expect(
      harness.plugin.enableCommunityPluginFilesWithSyncPathSettings(
        CALENDAR,
        patch,
        { deferJoinSyncRound: true },
      ),
    ).rejects.toThrow("v2 write failed");

    // No half state: files participation is still off and the data policy
    // was compensated back to its previous (disabled) value in memory and in
    // the durable settings payload.
    expect(harness.attached.current().pluginsById[CALENDAR]?.phase)
      .toBe("excluded");
    expect(harness.plugin.syncPluginData).toBe(false);
    expect(harness.plugin.isCommunityPluginFilesParticipationEnabled(CALENDAR))
      .toBe(false);
    expect(isDataEffectivelyEnabled(harness.plugin)).toBe(false);
    expect(durableDataPolicy(harness.durableSettings()).mode).toBe("all");
    expect(harness.durableSettings()["sync-plugin-data"]).toBe(false);

    // Candidate commit + compensation commit; the failed participation write
    // was attempted once and the join tail never ran.
    expect(harness.commitSettings).toHaveBeenCalledTimes(2);
    expect(harness.state.updateCommunityPluginParticipationBatch)
      .toHaveBeenCalledOnce();
    expect(harness.scheduleJoinSync).not.toHaveBeenCalled();
    expect(harness.startJoinNow).not.toHaveBeenCalled();
    expect(harness.markers()).toEqual([CLEANUP_MARKER]);
    expect(harness.adoptionMemory()).toEqual({
      ...createEmptyCommunityPluginAdoptionMemory(),
      ignoredPluginIds: [CALENDAR],
      pendingPluginIds: [CALENDAR],
    });
    expect((harness.plugin as unknown as M3PluginInternals).opLock).toBeNull();
  });

  it("never writes participation when the settings transition itself fails", async () => {
    const harness = makeCommunityM3Harness();
    const patch = oneConfirmPatch(harness.plugin);
    harness.commitSettings.mockRejectedValueOnce(
      new Error("settings disk failed"),
    );

    await expect(
      harness.plugin.enableCommunityPluginFilesWithSyncPathSettings(
        CALENDAR,
        patch,
        { deferJoinSyncRound: true },
      ),
    ).rejects.toThrow("settings disk failed");

    expect(harness.attached.current().pluginsById[CALENDAR]?.phase)
      .toBe("excluded");
    expect(harness.plugin.syncPluginData).toBe(false);
    expect(harness.plugin.isCommunityPluginFilesParticipationEnabled(CALENDAR))
      .toBe(false);
    expect(harness.state.updateCommunityPluginParticipationBatch)
      .not.toHaveBeenCalled();
    expect(harness.commitSettings).toHaveBeenCalledOnce();
    expect(harness.scheduleJoinSync).not.toHaveBeenCalled();
    expect(harness.markers()).toEqual([CLEANUP_MARKER]);
    expect((harness.plugin as unknown as M3PluginInternals).opLock).toBeNull();
  });

  it("rejects busy with zero writes while sync activity or another lock holder is active", async () => {
    const harness = makeCommunityM3Harness();
    const patch = oneConfirmPatch(harness.plugin);
    const executor = harness.plugin.syncExecutor as unknown as {
      hasActivityInFlight: boolean;
    };

    executor.hasActivityInFlight = true;
    await expect(
      harness.plugin.enableCommunityPluginFilesWithSyncPathSettings(
        CALENDAR,
        patch,
        { deferJoinSyncRound: true },
      ),
    ).rejects.toMatchObject({ code: "busy" });
    expect(harness.commitSettings).not.toHaveBeenCalled();
    expect(harness.state.updateCommunityPluginParticipationBatch)
      .not.toHaveBeenCalled();
    executor.hasActivityInFlight = false;

    // P1-2: the cloud-cleanup transaction holds the shared participation
    // lock across its refresh and tail; the one-confirm path must bounce as
    // busy instead of joining under the cleanup.
    const internals = harness.plugin as unknown as M3PluginInternals;
    internals.opLock = "community-plugin-participation";
    await expect(
      harness.plugin.enableCommunityPluginFilesWithSyncPathSettings(
        CALENDAR,
        patch,
        { deferJoinSyncRound: true },
      ),
    ).rejects.toMatchObject({ code: "busy" });

    expect(harness.commitSettings).not.toHaveBeenCalled();
    expect(harness.state.updateCommunityPluginParticipationBatch)
      .not.toHaveBeenCalled();
    expect(harness.attached.current().pluginsById[CALENDAR]?.phase)
      .toBe("excluded");
    expect(harness.plugin.syncPluginData).toBe(false);
    expect(harness.scheduleJoinSync).not.toHaveBeenCalled();
    expect(internals.opLock).toBe("community-plugin-participation");
    internals.opLock = null;
  });

  it("commits only the data policy when files participation is already enabled", async () => {
    const initial = reduceDeviceCommunityPluginParticipation(
      createEmptyDeviceCommunityPluginParticipation(true),
      { type: "request-join", pluginId: CALENDAR, operationId: "join-1" },
    );
    const harness = makeCommunityM3Harness(initial);
    const patch = oneConfirmPatch(harness.plugin);

    await harness.plugin.enableCommunityPluginFilesWithSyncPathSettings(
      CALENDAR,
      patch,
      { deferJoinSyncRound: true },
    );

    expect(harness.attached.current().pluginsById[CALENDAR]?.phase)
      .toBe("join-requested");
    expect(harness.plugin.syncPluginData).toBe(true);
    expect(isDataEffectivelyEnabled(harness.plugin)).toBe(true);
    expect(harness.state.updateCommunityPluginParticipationBatch)
      .not.toHaveBeenCalled();
    expect(harness.commitSettings).toHaveBeenCalledOnce();
    // No new join: the deferred round tail and the adoption/marker cleanup
    // belong to the join request that already landed earlier.
    expect(harness.scheduleJoinSync).not.toHaveBeenCalled();
    expect(harness.markers()).toEqual([CLEANUP_MARKER]);
    expect((harness.plugin as unknown as M3PluginInternals).opLock).toBeNull();
  });

  it("refuses to start a join whose patch does not actually enable that plugin's data", async () => {
    const harness = makeCommunityM3Harness();
    const patch = oneConfirmPatch(harness.plugin);
    // Simulate a stale manager inventory: the computed patch no longer
    // selects the plugin for data, so the one-confirm contract cannot be met.
    patch.communityPluginSyncPolicy.data = {
      mode: "selected",
      pluginIds: [],
    };

    await expect(
      harness.plugin.enableCommunityPluginFilesWithSyncPathSettings(
        CALENDAR,
        patch,
        { deferJoinSyncRound: true },
      ),
    ).rejects.toThrow(/data policy was not enabled/i);

    // Validation runs before any durable write: both switches stay off.
    expect(harness.attached.current().pluginsById[CALENDAR]?.phase)
      .toBe("excluded");
    expect(harness.plugin.syncPluginData).toBe(false);
    expect(harness.commitSettings).not.toHaveBeenCalled();
    expect(harness.state.updateCommunityPluginParticipationBatch)
      .not.toHaveBeenCalled();
    expect(harness.scheduleJoinSync).not.toHaveBeenCalled();
    expect(harness.markers()).toEqual([CLEANUP_MARKER]);
    expect((harness.plugin as unknown as M3PluginInternals).opLock).toBeNull();
  });
});

describe("community M3: manager one-confirm helper", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    Notice.created.length = 0;
  });

  it("drives the single combined commit from the real modal helper", async () => {
    const harness = makeCommunityM3Harness();
    const modal = makeModal(harness.plugin);
    const combined = vi.spyOn(
      harness.plugin,
      "enableCommunityPluginFilesWithSyncPathSettings",
    );
    const updateFiles = vi.spyOn(
      harness.plugin,
      "updateCommunityPluginFilesSelection",
    );
    const updateSettings = vi.spyOn(
      harness.plugin,
      "updateSyncPathSettings",
    );

    await modal.confirmPluginDataSelection(
      { id: CALENDAR, name: "Calendar", local: true },
      true,
    );
    await modal.settingsUpdateQueue.whenIdle();

    // One combined main call; the old sequential files-then-settings calls
    // are not used by the one-confirm path anymore.
    expect(combined).toHaveBeenCalledOnce();
    const [pluginId, patch, options] = combined.mock.calls[0]!;
    expect(pluginId).toBe(CALENDAR);
    expect(patch.syncPluginData).toBe(true);
    expect(patch.syncCommunityPlugins).toBe(true);
    expect(options).toEqual({ deferJoinSyncRound: true });
    expect(updateFiles).not.toHaveBeenCalled();
    expect(updateSettings).not.toHaveBeenCalled();

    expect(harness.attached.current().pluginsById[CALENDAR]?.phase)
      .toBe("join-requested");
    expect(harness.plugin.syncPluginData).toBe(true);
    expect(isDataEffectivelyEnabled(harness.plugin)).toBe(true);
    expect(harness.commitSettings).toHaveBeenCalledOnce();
    expect(harness.scheduleJoinSync).toHaveBeenCalledWith("manager-toggle");
    expect((harness.plugin as unknown as M3PluginInternals).opLock).toBeNull();
  });

  it("leaves both switches off and reports failure when the participation write fails", async () => {
    Notice.created.length = 0;
    const harness = makeCommunityM3Harness();
    harness.state.updateCommunityPluginParticipationBatch =
      vi.fn().mockRejectedValue(new Error("v2 write failed"));
    const modal = makeModal(harness.plugin);

    await modal.confirmPluginDataSelection(
      { id: CALENDAR, name: "Calendar", local: true },
      true,
    );
    await modal.settingsUpdateQueue.whenIdle();
    // Let any stray rejection surface before asserting none was swallowed.
    await Promise.resolve();

    expect(harness.attached.current().pluginsById[CALENDAR]?.phase)
      .toBe("excluded");
    expect(harness.plugin.syncPluginData).toBe(false);
    expect(harness.plugin.isCommunityPluginFilesParticipationEnabled(CALENDAR))
      .toBe(false);
    expect(isDataEffectivelyEnabled(harness.plugin)).toBe(false);
    expect(harness.durableSettings()["sync-plugin-data"]).toBe(false);
    expect(harness.commitSettings).toHaveBeenCalledTimes(2);
    expect(harness.scheduleJoinSync).not.toHaveBeenCalled();
    expect(harness.markers()).toEqual([CLEANUP_MARKER]);
    expect((harness.plugin as unknown as M3PluginInternals).opLock).toBeNull();

    // The modal queue caught the failure and surfaced the existing failed
    // notice; the row is no longer busy/pending.
    expect(Notice.created.map((entry) => entry.message)).toContain(
      harness.plugin.i18n.t("notice.syncPathSettings.failed"),
    );
    expect(modal.busyPluginRows.size).toBe(0);
    expect(modal.pendingPluginValues.size).toBe(0);
  });

  it("queues the combined commit behind an in-flight round and applies both once idle", async () => {
    const harness = makeCommunityM3Harness();
    const internals = harness.plugin as unknown as M3PluginInternals;
    internals.opLock = "sync";
    const modal = makeModal(harness.plugin);

    await modal.confirmPluginDataSelection(
      { id: CALENDAR, name: "Calendar", local: true },
      true,
    );
    await Promise.resolve();

    // Queued, not bounced: nothing has been written yet.
    expect(harness.commitSettings).not.toHaveBeenCalled();
    expect(harness.attached.current().pluginsById[CALENDAR]?.phase)
      .toBe("excluded");
    expect(harness.plugin.syncPluginData).toBe(false);

    internals.opLock = null;
    internals.releaseOpLock();
    await modal.settingsUpdateQueue.whenIdle();

    expect(harness.attached.current().pluginsById[CALENDAR]?.phase)
      .toBe("join-requested");
    expect(harness.plugin.syncPluginData).toBe(true);
    expect(isDataEffectivelyEnabled(harness.plugin)).toBe(true);
    expect(harness.scheduleJoinSync).toHaveBeenCalledWith("manager-toggle");
    expect((harness.plugin as unknown as M3PluginInternals).opLock).toBeNull();
  });
});
