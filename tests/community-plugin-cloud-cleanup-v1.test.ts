import { describe, expect, it, vi } from "vitest";
import {
  COMMUNITY_PLUGIN_CLEANUP_CATALOG_BATCH_MAX_AGE_MS,
  executeCommunityPluginCloudCleanupV1,
  isCommunityPluginCloudCleanupBindingCurrentV1,
  isCommunityPluginCloudCleanupBlockedPhaseV1,
  isCommunityPluginCloudCleanupCandidateV1,
  normalizeCommunityPluginCloudCleanupMarkersV1,
  planCommunityPluginCloudCleanupMarkerSweepV1,
  planCommunityPluginCloudCleanupIndexReappearanceV1,
  planCommunityPluginCloudCleanupV1,
  readCommunityPluginCloudCleanupMarkersV1,
  resolveCommunityPluginCloudCleanupCatalogV1,
  runCommunityPluginCloudCleanupV1,
  selectCommunityPluginCloudCleanupBatchCatalogV1,
  sweepCommunityPluginCloudCleanupMarkersV1,
  writeCommunityPluginCloudCleanupMarkersV1,
} from "../src/sync/community-plugin-cloud-cleanup-v1";
import { SyncProgressStore } from "../src/sync/sync-progress";
import { SyncActionType, type RemoteFileEntry } from "../src/sync/types";

function remote(
  path: string,
  overrides: Partial<RemoteFileEntry> = {},
): RemoteFileEntry {
  return {
    path,
    driveId: `id:${path}`,
    parentId: "plugin-folder-id",
    size: 10,
    mtime: 1,
    eTag: `etag:${path}`,
    cTag: `ctag:${path}`,
    ...overrides,
  };
}

describe("community plugin cloud cleanup", () => {
  it("plans only the three managed bundle members for one cleanable plugin", () => {
    const plan = planCommunityPluginCloudCleanupV1({
      pluginId: "calendar",
      configDir: ".obsidian",
      remoteEntries: [
        remote(".obsidian/plugins/calendar/main.js"),
        remote(".obsidian/plugins/calendar/manifest.json"),
        remote(".obsidian/plugins/calendar/styles.css"),
        remote(".obsidian/plugins/calendar/data.json"),
        remote(".obsidian/plugins/calendar/extra/file.txt"),
        remote(".obsidian/plugins/dataview/main.js"),
        remote(".obsidian/plugins/easy-sync/main.js"),
      ],
    });
    expect(plan.objects.map((object) => object.fileName)).toEqual([
      "main.js",
      "manifest.json",
      "styles.css",
    ]);
    expect(
      plan.objects.every((object) => !object.path.includes("data.json")),
    ).toBe(true);
  });

  it("classifies cleanable rows by local deletion evidence", () => {
    // This device removed the plugin locally and the cloud still holds it.
    expect(isCommunityPluginCloudCleanupCandidateV1({
      phase: "excluded",
      local: false,
      remote: true,
    })).toBe(true);
    // Same local evidence with no participation record yet on this device
    // (never-participated or pre-V2-migration undefined) is still the
    // "plugin files only in the cloud" row the user can decide to clean.
    expect(isCommunityPluginCloudCleanupCandidateV1({
      phase: "never-participated",
      local: false,
      remote: true,
    })).toBe(true);
    expect(isCommunityPluginCloudCleanupCandidateV1({
      phase: undefined,
      local: false,
      remote: true,
    })).toBe(true);
    // Sync toggled off while the plugin stays installed locally.
    expect(isCommunityPluginCloudCleanupCandidateV1({
      phase: "excluded",
      local: true,
      remote: true,
    })).toBe(false);
    // Active participation, in-flight joins/restores/exits and blocked
    // restores never show the cleanup affordance, even if the local
    // directory is currently absent.
    expect(isCommunityPluginCloudCleanupCandidateV1({
      phase: "participating",
      local: false,
      remote: true,
    })).toBe(false);
    expect(isCommunityPluginCloudCleanupCandidateV1({
      phase: "join-requested",
      local: false,
      remote: true,
    })).toBe(false);
    expect(isCommunityPluginCloudCleanupCandidateV1({
      phase: "restoring",
      local: false,
      remote: true,
    })).toBe(false);
    expect(isCommunityPluginCloudCleanupCandidateV1({
      phase: "exit-requested",
      local: false,
      remote: true,
    })).toBe(false);
    expect(isCommunityPluginCloudCleanupCandidateV1({
      phase: "blocked",
      local: false,
      remote: true,
    })).toBe(false);
    expect(isCommunityPluginCloudCleanupCandidateV1({
      phase: "excluded",
      local: false,
      remote: false,
    })).toBe(false);
  });

  it("accepts a queued cleanup binding only while account, scope and phase are unchanged", () => {
    const scope = {
      accountId: "account-1",
      driveId: "drive-1",
      vaultFolderId: "vault-1",
      filesRootId: "files-1",
    };
    const expected = {
      boundAccountId: "account-1",
      scope,
    };
    expect(isCommunityPluginCloudCleanupBindingCurrentV1(
      expected,
      "account-1",
      { ...scope },
    )).toBe(true);
    expect(isCommunityPluginCloudCleanupBindingCurrentV1(
      expected,
      "account-2",
      { ...scope },
    )).toBe(false);
    expect(isCommunityPluginCloudCleanupBindingCurrentV1(
      expected,
      "account-1",
      { ...scope, filesRootId: "files-2" },
    )).toBe(false);
    expect(isCommunityPluginCloudCleanupBindingCurrentV1(
      expected,
      "account-1",
      null,
    )).toBe(false);
    expect(isCommunityPluginCloudCleanupBindingCurrentV1(
      null,
      "account-1",
      { ...scope },
    )).toBe(false);
    expect(isCommunityPluginCloudCleanupBindingCurrentV1(
      undefined,
      "account-1",
      { ...scope },
    )).toBe(false);
    expect(isCommunityPluginCloudCleanupBlockedPhaseV1("excluded")).toBe(false);
    expect(isCommunityPluginCloudCleanupBlockedPhaseV1("join-requested")).toBe(true);
    expect(isCommunityPluginCloudCleanupBlockedPhaseV1("blocked")).toBe(true);
  });

  it("deletes each planned object with If-Match and verifies absence by path read-back", async () => {
    const plan = planCommunityPluginCloudCleanupV1({
      pluginId: "calendar",
      configDir: ".obsidian",
      remoteEntries: [
        remote(".obsidian/plugins/calendar/main.js"),
        remote(".obsidian/plugins/calendar/manifest.json"),
      ],
    });
    const pathMetadata = new Map<string, { remoteId: string; eTag: string } | null>([
      [plan.objects[0]!.path, {
        remoteId: plan.objects[0]!.remoteId,
        eTag: plan.objects[0]!.eTag,
      }],
      [plan.objects[1]!.path, {
        remoteId: plan.objects[1]!.remoteId,
        eTag: plan.objects[1]!.eTag,
      }],
    ]);
    const getFileMetadataByPath = vi.fn(async (path: string) =>
      pathMetadata.get(path) ?? null);
    const deleteItem = vi.fn(async (
      _vaultName: string,
      path: string,
      eTag: string | undefined,
    ) => {
      if (eTag !== pathMetadata.get(path)?.eTag) {
        throw new Error("412 precondition failed");
      }
      pathMetadata.set(path, null);
    });
    const result = await executeCommunityPluginCloudCleanupV1({
      plan,
      transport: {
        vaultName: "testVault",
        getFileMetadataByPath,
        deleteItem,
      },
    });
    expect(result).toEqual({ status: "completed", deleted: 2 });
    expect(deleteItem).toHaveBeenCalledTimes(2);
    expect(deleteItem.mock.calls.every((call) => call[2] !== undefined))
      .toBe(true);

    // Re-entrant run with an empty plan performs zero deletes.
    const rerun = await executeCommunityPluginCloudCleanupV1({
      plan: planCommunityPluginCloudCleanupV1({
        pluginId: "calendar",
        configDir: ".obsidian",
        remoteEntries: [],
      }),
      transport: {
        vaultName: "testVault",
        getFileMetadataByPath,
        deleteItem,
      },
    });
    expect(rerun).toEqual({ status: "completed", deleted: 0 });
    expect(deleteItem).toHaveBeenCalledTimes(2);
  });

  it("blocks instead of claiming success when the planned identity is stale but the path still holds a different item", async () => {
    // 2026-09-15 regression: the old id-only pre-check treated "id absent"
    // as "path clean" and reported a no-op cleanup as completed while the
    // real file stayed in the cloud.
    const plan = planCommunityPluginCloudCleanupV1({
      pluginId: "calendar",
      configDir: ".obsidian",
      remoteEntries: [
        remote(".obsidian/plugins/calendar/main.js"),
      ],
    });
    const getFileMetadataByPath = vi.fn(async () => ({
      remoteId: "current-item-id",
      eTag: "etag:current",
    }));
    const deleteItem = vi.fn();
    const result = await executeCommunityPluginCloudCleanupV1({
      plan,
      transport: {
        vaultName: "testVault",
        getFileMetadataByPath,
        deleteItem,
      },
    });
    expect(result).toEqual({
      status: "blocked",
      deleted: 0,
      path: ".obsidian/plugins/calendar/main.js",
      reason: "evidence-stale",
    });
    expect(deleteItem).not.toHaveBeenCalled();
  });

  it("skips paths that are genuinely absent and completes", async () => {
    const plan = planCommunityPluginCloudCleanupV1({
      pluginId: "calendar",
      configDir: ".obsidian",
      remoteEntries: [
        remote(".obsidian/plugins/calendar/main.js"),
      ],
    });
    const getFileMetadataByPath = vi.fn(async () => null);
    const deleteItem = vi.fn();
    const result = await executeCommunityPluginCloudCleanupV1({
      plan,
      transport: {
        vaultName: "testVault",
        getFileMetadataByPath,
        deleteItem,
      },
    });
    expect(result).toEqual({ status: "completed", deleted: 0 });
    expect(deleteItem).not.toHaveBeenCalled();
  });

  it("blocks before any delete when the remote eTag changed", async () => {
    const plan = planCommunityPluginCloudCleanupV1({
      pluginId: "calendar",
      configDir: ".obsidian",
      remoteEntries: [
        remote(".obsidian/plugins/calendar/main.js"),
      ],
    });
    const getFileMetadataByPath = vi.fn(async () => ({
      remoteId: plan.objects[0]!.remoteId,
      eTag: "etag:changed",
    }));
    const deleteItem = vi.fn();
    const result = await executeCommunityPluginCloudCleanupV1({
      plan,
      transport: {
        vaultName: "testVault",
        getFileMetadataByPath,
        deleteItem,
      },
    });
    expect(result).toEqual({
      status: "blocked",
      deleted: 0,
      path: ".obsidian/plugins/calendar/main.js",
      reason: "remote-changed",
    });
    expect(deleteItem).not.toHaveBeenCalled();
  });

  it("blocks when path read-back still sees the object after delete", async () => {
    const plan = planCommunityPluginCloudCleanupV1({
      pluginId: "calendar",
      configDir: ".obsidian",
      remoteEntries: [
        remote(".obsidian/plugins/calendar/main.js"),
      ],
    });
    const getFileMetadataByPath = vi.fn(async () => ({
      remoteId: plan.objects[0]!.remoteId,
      eTag: plan.objects[0]!.eTag,
    }));
    const deleteItem = vi.fn(async () => undefined);
    const result = await executeCommunityPluginCloudCleanupV1({
      plan,
      transport: {
        vaultName: "testVault",
        getFileMetadataByPath,
        deleteItem,
      },
    });
    expect(result).toEqual({
      status: "blocked",
      deleted: 0,
      path: ".obsidian/plugins/calendar/main.js",
      reason: "read-back-failed",
    });
  });

  it("blocks when the conditional delete fails", async () => {
    const plan = planCommunityPluginCloudCleanupV1({
      pluginId: "calendar",
      configDir: ".obsidian",
      remoteEntries: [
        remote(".obsidian/plugins/calendar/main.js"),
      ],
    });
    const getFileMetadataByPath = vi.fn(async () => ({
      remoteId: plan.objects[0]!.remoteId,
      eTag: plan.objects[0]!.eTag,
    }));
    const deleteItem = vi.fn(async () => {
      throw new Error("412 precondition failed");
    });
    const result = await executeCommunityPluginCloudCleanupV1({
      plan,
      transport: {
        vaultName: "testVault",
        getFileMetadataByPath,
        deleteItem,
      },
    });
    expect(result.status).toBe("blocked");
    if (result.status === "blocked") {
      expect(result.reason).toBe("delete-failed");
      expect(result.path).toBe(".obsidian/plugins/calendar/main.js");
    }
    expect(result.deleted).toBe(0);
  });

  it("fails with the responsible path when the path metadata read errors", async () => {
    const plan = planCommunityPluginCloudCleanupV1({
      pluginId: "calendar",
      configDir: ".obsidian",
      remoteEntries: [
        remote(".obsidian/plugins/calendar/main.js"),
      ],
    });
    const getFileMetadataByPath = vi.fn(async () => {
      throw new Error("network down");
    });
    const deleteItem = vi.fn();
    const result = await executeCommunityPluginCloudCleanupV1({
      plan,
      transport: {
        vaultName: "testVault",
        getFileMetadataByPath,
        deleteItem,
      },
    });
    expect(result).toEqual({
      status: "failed",
      deleted: 0,
      path: ".obsidian/plugins/calendar/main.js",
      error: "network down",
    });
    expect(deleteItem).not.toHaveBeenCalled();
  });
});

describe("community plugin cloud cleanup parallel transaction", () => {
  it("preflights every planned object before any delete so a later mismatch blocks with zero deletes", async () => {
    const plan = planCommunityPluginCloudCleanupV1({
      pluginId: "calendar",
      configDir: ".obsidian",
      remoteEntries: [
        remote(".obsidian/plugins/calendar/main.js"),
        remote(".obsidian/plugins/calendar/manifest.json"),
      ],
    });
    const pathMetadata = new Map<string, { remoteId: string; eTag: string } | null>([
      [plan.objects[0]!.path, {
        remoteId: plan.objects[0]!.remoteId,
        eTag: plan.objects[0]!.eTag,
      }],
      [plan.objects[1]!.path, {
        remoteId: plan.objects[1]!.remoteId,
        eTag: "etag:changed",
      }],
    ]);
    const getFileMetadataByPath = vi.fn(async (path: string) =>
      pathMetadata.get(path) ?? null);
    const deleteItem = vi.fn(async () => undefined);
    const result = await executeCommunityPluginCloudCleanupV1({
      plan,
      transport: {
        vaultName: "testVault",
        getFileMetadataByPath,
        deleteItem,
      },
    });
    expect(result).toEqual({
      status: "blocked",
      deleted: 0,
      path: plan.objects[1]!.path,
      reason: "remote-changed",
    });
    // The old sequential loop deleted the first object before reaching the
    // mismatching second one; whole-plan preflight keeps zero deletes.
    expect(deleteItem).not.toHaveBeenCalled();
  });

  it("deletes verified objects concurrently and reads each one back before completing", async () => {
    const plan = planCommunityPluginCloudCleanupV1({
      pluginId: "calendar",
      configDir: ".obsidian",
      remoteEntries: [
        remote(".obsidian/plugins/calendar/main.js"),
        remote(".obsidian/plugins/calendar/manifest.json"),
        remote(".obsidian/plugins/calendar/styles.css"),
      ],
    });
    const pathMetadata = new Map<string, { remoteId: string; eTag: string } | null>(
      plan.objects.map((object) => [object.path, {
        remoteId: object.remoteId,
        eTag: object.eTag,
      }]),
    );
    let inFlightDeletes = 0;
    let peakDeletes = 0;
    let releaseDeletes!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseDeletes = resolve;
    });
    const deleteItem = vi.fn(async (
      _vaultName: string,
      path: string,
      eTag: string | undefined,
    ) => {
      expect(eTag).toBe(pathMetadata.get(path)?.eTag);
      inFlightDeletes++;
      peakDeletes = Math.max(peakDeletes, inFlightDeletes);
      await gate;
      inFlightDeletes--;
      pathMetadata.set(path, null);
    });
    const getFileMetadataByPath = vi.fn(async (path: string) =>
      pathMetadata.get(path) ?? null);
    const events: Array<{ path: string; outcome: string }> = [];
    const execution = executeCommunityPluginCloudCleanupV1({
      plan,
      transport: {
        vaultName: "testVault",
        getFileMetadataByPath,
        deleteItem,
      },
      observer: {
        onSettled: (event) => {
          events.push({ path: event.path, outcome: event.outcome });
        },
      },
    });
    await vi.waitFor(() => expect(deleteItem).toHaveBeenCalledTimes(3));
    expect(peakDeletes).toBe(3);
    expect(getFileMetadataByPath).toHaveBeenCalledTimes(3);
    releaseDeletes();
    await expect(execution).resolves.toEqual({ status: "completed", deleted: 3 });
    expect(getFileMetadataByPath).toHaveBeenCalledTimes(6);
    expect(events).toHaveLength(3);
    expect(events.every((event) => event.outcome === "deleted")).toBe(true);
  });

  it("reports cleanup phases, rows and finish through the shared progress store", async () => {
    const progress = new SyncProgressStore();
    const pathMetadata = new Map<string, { remoteId: string; eTag: string } | null>([
      [".obsidian/plugins/calendar/main.js", {
        remoteId: "id:main",
        eTag: "etag:main",
      }],
      [".obsidian/plugins/calendar/manifest.json", {
        remoteId: "id:manifest",
        eTag: "etag:manifest",
      }],
    ]);
    const result = await runCommunityPluginCloudCleanupV1({
      pluginId: "calendar",
      configDir: ".obsidian",
      remoteEntries: [
        remote(".obsidian/plugins/calendar/main.js", {
          driveId: "id:main",
          eTag: "etag:main",
        }),
        remote(".obsidian/plugins/calendar/manifest.json", {
          driveId: "id:manifest",
          eTag: "etag:manifest",
        }),
      ],
      vaultName: "testVault",
      transport: {
        getFileMetadataByPath: async (path) =>
          pathMetadata.get(path) ?? null,
        deleteItem: async (_vaultName, path) => {
          pathMetadata.set(path, null);
        },
      },
      progressStore: progress,
      diag: { log: vi.fn(), warn: vi.fn() },
    });
    expect(result).toEqual({ status: "completed", deleted: 2 });
    expect(progress.state.activityKind).toBe("communityPluginCleanup");
    expect(progress.state.phase).toBe("done");
    expect(progress.state.current).toBe(2);
    expect(progress.state.total).toBe(2);
    expect(progress.state.completedFiles
      .map((file) => `${file.status}:${file.actionType}:${file.path}`)
      .sort()).toEqual([
        `delete:${SyncActionType.DeleteRemote}:.obsidian/plugins/calendar/main.js`,
        `delete:${SyncActionType.DeleteRemote}:.obsidian/plugins/calendar/manifest.json`,
      ].sort());
  });
});

describe("community plugin cleanup catalog batch reuse", () => {
  const scope = {
    accountId: "account-1",
    driveId: "drive-1",
    vaultFolderId: "vault-1",
    filesRootId: "files-1",
  };
  const catalog = {
    version: 1,
    complete: true,
    stale: false,
    revision: 1,
    observedAt: 1,
    sourceDigest: "a".repeat(64),
    scope: { ...scope },
    entries: [],
  } as never;

  it("reuses the batch catalog only for the same batch, scope and freshness window", () => {
    const cached = { id: "batch-1", catalog, refreshedAt: 1_000 };
    expect(selectCommunityPluginCloudCleanupBatchCatalogV1({
      cached,
      batchId: "batch-1",
      now: 1_000 + COMMUNITY_PLUGIN_CLEANUP_CATALOG_BATCH_MAX_AGE_MS,
      scope,
    })).toBe(catalog);
    expect(selectCommunityPluginCloudCleanupBatchCatalogV1({
      cached,
      batchId: "batch-1",
      now: 1_001 + COMMUNITY_PLUGIN_CLEANUP_CATALOG_BATCH_MAX_AGE_MS,
      scope,
    })).toBeNull();
    expect(selectCommunityPluginCloudCleanupBatchCatalogV1({
      cached,
      batchId: "batch-2",
      now: 1_001,
      scope,
    })).toBeNull();
    expect(selectCommunityPluginCloudCleanupBatchCatalogV1({
      cached,
      batchId: "batch-1",
      now: 1_001,
      scope: { ...scope, filesRootId: "files-2" },
    })).toBeNull();
    expect(selectCommunityPluginCloudCleanupBatchCatalogV1({
      cached: { ...cached, catalog: { ...catalog, stale: true } as never },
      batchId: "batch-1",
      now: 1_001,
      scope,
    })).toBeNull();
    expect(selectCommunityPluginCloudCleanupBatchCatalogV1({
      cached,
      batchId: undefined,
      now: 1_001,
      scope,
    })).toBeNull();
  });

  it("refreshes once per batch and keeps stale refreshes out of the cache", async () => {
    const fresh = { ...catalog, revision: 2 } as never;
    const refresh = vi.fn().mockResolvedValue(fresh);
    const first = await resolveCommunityPluginCloudCleanupCatalogV1({
      cached: null,
      batchId: "batch-1",
      scope,
      refresh,
    });
    expect(first.catalog).toBe(fresh);
    expect(first.batch).toMatchObject({ id: "batch-1", catalog: fresh });
    const second = await resolveCommunityPluginCloudCleanupCatalogV1({
      cached: first.batch,
      batchId: "batch-1",
      scope,
      refresh,
    });
    expect(second.catalog).toBe(fresh);
    expect(refresh).toHaveBeenCalledTimes(1);

    const stale = { ...catalog, stale: true } as never;
    refresh.mockResolvedValueOnce(stale);
    const third = await resolveCommunityPluginCloudCleanupCatalogV1({
      cached: first.batch,
      batchId: "batch-2",
      scope: { ...scope, filesRootId: "files-3" },
      refresh,
    });
    expect(third.catalog).toBe(stale);
    expect(third.batch).toBe(first.batch);
  });

  it("seeds a new queue batch from a recent fresh enumeration without refreshing", async () => {
    const now = Date.now();
    const refresh = vi.fn();
    const result = await resolveCommunityPluginCloudCleanupCatalogV1({
      cached: null,
      batchId: "batch-recent",
      scope,
      refresh,
      recentCatalog: catalog,
      recentCatalogRefreshedAt: now - 1_000,
    });
    expect(refresh).not.toHaveBeenCalled();
    expect(result.catalog).toBe(catalog);
    expect(result.batch).toMatchObject({
      id: "batch-recent",
      catalog,
      refreshedAt: now - 1_000,
    });
  });

  it("ignores a recent fresh enumeration once it falls outside the freshness window", async () => {
    const fresh = { ...catalog, revision: 3 } as never;
    const refresh = vi.fn().mockResolvedValue(fresh);
    const now = Date.now();
    const result = await resolveCommunityPluginCloudCleanupCatalogV1({
      cached: null,
      batchId: "batch-old",
      scope,
      refresh,
      recentCatalog: catalog,
      recentCatalogRefreshedAt:
        now - COMMUNITY_PLUGIN_CLEANUP_CATALOG_BATCH_MAX_AGE_MS - 1,
    });
    expect(refresh).toHaveBeenCalledOnce();
    expect(result.catalog).toBe(fresh);
  });
});

describe("community plugin cleanup marker storage helpers", () => {
  it("reads, normalizes and sweeps markers through the injected storage", () => {
    const store = new Map<string, unknown>();
    const storage = {
      loadLocalStorage: (key: string) => store.get(key),
      saveLocalStorage: (key: string, value: unknown) => {
        store.set(key, value);
      },
    };
    writeCommunityPluginCloudCleanupMarkersV1(storage, [
      { pluginId: "calendar", cleanedAt: 2 },
      { pluginId: "calendar", cleanedAt: 1 },
    ]);
    expect(readCommunityPluginCloudCleanupMarkersV1(storage)).toEqual([
      { pluginId: "calendar", cleanedAt: 2 },
    ]);
    expect(sweepCommunityPluginCloudCleanupMarkersV1(storage, ["calendar"]))
      .toEqual(["calendar"]);
    expect(readCommunityPluginCloudCleanupMarkersV1(storage)).toEqual([]);
  });
});

describe("cloud cleanup markers: normalization and resurrection sweep", () => {
  it("normalizes duplicate markers to one per plugin, keeping the newest", () => {
    expect(normalizeCommunityPluginCloudCleanupMarkersV1([
      { pluginId: "zeta", cleanedAt: 5 },
      { pluginId: "calendar", cleanedAt: 2 },
      { pluginId: "calendar", cleanedAt: 1 },
      { pluginId: "calendar", cleanedAt: 3 },
      { pluginId: "zeta", cleanedAt: 4 },
    ])).toEqual([
      { pluginId: "calendar", cleanedAt: 3 },
      { pluginId: "zeta", cleanedAt: 5 },
    ]);
  });

  it("drops a marker once the plugin's complete bundle reappears, whatever this device remembers", () => {
    const sweep = planCommunityPluginCloudCleanupMarkerSweepV1({
      markers: [
        { pluginId: "calendar", cleanedAt: 1 },
        { pluginId: "calendar", cleanedAt: 2 },
        { pluginId: "other", cleanedAt: 3 },
      ],
      reappearedPluginIds: ["calendar"],
    });
    expect(sweep.resurrectedPluginIds).toEqual(["calendar"]);
    expect(sweep.remaining).toEqual([{ pluginId: "other", cleanedAt: 3 }]);
  });

  it("keeps the marker while the bundle is still gone from the cloud", () => {
    const sweep = planCommunityPluginCloudCleanupMarkerSweepV1({
      markers: [{ pluginId: "calendar", cleanedAt: 1 }],
      reappearedPluginIds: [],
    });
    expect(sweep.remaining).toEqual([
      { pluginId: "calendar", cleanedAt: 1 },
    ]);
    expect(sweep.resurrectedPluginIds).toEqual([]);
  });

  it("lists each resurrected plugin once even with duplicate markers", () => {
    const sweep = planCommunityPluginCloudCleanupMarkerSweepV1({
      markers: [
        { pluginId: "calendar", cleanedAt: 1 },
        { pluginId: "calendar", cleanedAt: 2 },
      ],
      reappearedPluginIds: ["calendar"],
    });
    expect(sweep.resurrectedPluginIds).toEqual(["calendar"]);
    expect(sweep.remaining).toEqual([]);
  });
});

describe("index-based reappearance evidence freshness", () => {
  const baseMarker = { pluginId: "calendar", cleanedAt: 1_000 };

  function indexEntry(
    pluginId: string,
    bundleState: "complete" | "partial",
    maxMtime: number,
  ): {
    pluginId: string;
    bundleState: "complete" | "partial";
    members: readonly { mtime: number }[];
  } {
    return {
      pluginId,
      bundleState,
      members: [{ mtime: maxMtime }, { mtime: maxMtime - 5 }],
    };
  }

  it("keeps a just-cleaned plugin out of reappearance while the index still shows the pre-cleanup bundle", async () => {
    // 2026-09-16: our own cloud deletion reaches the committed index one
    // delta later; in that window the index still lists the deleted bundle.
    // That is NOT a reappearance and must not drop the cleanup marker.
    const plan = planCommunityPluginCloudCleanupIndexReappearanceV1({
      entries: [indexEntry("calendar", "complete", 500)],
      markers: [baseMarker],
    });
    expect(plan).toEqual([]);
  });

  it("counts index evidence as reappearance once it postdates the cleanup", async () => {
    const plan = planCommunityPluginCloudCleanupIndexReappearanceV1({
      entries: [indexEntry("calendar", "complete", 2_000)],
      markers: [baseMarker],
    });
    expect(plan).toEqual(["calendar"]);
  });

  it("passes plugins without markers through unchanged", async () => {
    const plan = planCommunityPluginCloudCleanupIndexReappearanceV1({
      entries: [
        indexEntry("calendar", "complete", 500),
        indexEntry("other", "complete", 10),
      ],
      markers: [baseMarker],
    });
    expect(plan).toEqual(["other"]);
  });

  it("ignores partial bundles and plugins without markers", async () => {
    const plan = planCommunityPluginCloudCleanupIndexReappearanceV1({
      entries: [indexEntry("calendar", "partial", 2_000)],
      markers: [baseMarker],
    });
    expect(plan).toEqual([]);
  });
});
