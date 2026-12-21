import { describe, expect, it, vi } from "vitest";
import { StateManager, type PluginDataStore } from "../src/sync/state-manager";
import { getEasySyncPaths } from "../src/obsidian-compat";
import {
  deletionLedgerLogHeaderLineV1,
  parseDeletionLedgerLogV1,
  serializeDeletionLedgerLogV1,
} from "../src/sync/deletion-ledger";
import {
  createEmptyCommunityPluginAdoptionMemory,
  reduceCommunityPluginAdoptionMemory,
} from "../src/sync/community-plugin-adoption-memory";
import { SyncActionType } from "../src/sync/types";
import { createCommunityPluginManifestObservation } from "../src/sync/community-plugin-bundle";
import { buildRemoteCommunityPluginCatalog } from "../src/sync/community-plugin-remote-catalog";
import { localArchiveStampV1 } from "../src/sync/local-archive";
import type { DriveItem } from "../src/onedrive/types";
import type {
  BaseFileEntry,
  FolderMutationIntentV2,
  MutationIntentV1,
  MutationReceiptV1,
  RemoteFileEntry,
  RemoteFolderEntry,
  SyncPlanItem,
} from "../src/sync/types";

const TEST_SCOPE = {
  accountId: "account-id",
  driveId: "drive-id",
  vaultFolderId: "vault-folder-id",
  filesRootId: "files-root-id",
};

function conflict(path: string): SyncPlanItem {
  return { type: SyncActionType.Conflict, path };
}

function pendingDelete(path: string): SyncPlanItem {
  return { type: SyncActionType.ConfirmLocalDelete, path };
}

function makeState() {
  const saveData = vi.fn().mockResolvedValue(undefined);
  const writeRemoteState = vi.fn().mockResolvedValue(undefined);
  const plugin: PluginDataStore = {
    loadData: vi.fn().mockResolvedValue({ "sync-interval": 7 }),
    updatePluginData: vi.fn().mockImplementation(
      async (mutator: (data: Record<string, unknown>) => void) => {
        const data = (await plugin.loadData()) ?? {};
        mutator(data);
        await saveData(data);
      },
    ),
    manifest: { id: "easy-sync", dir: ".obsidian/plugins/easy-sync" },
    app: {
      vault: {
        adapter: {
          exists: vi.fn().mockResolvedValue(false),
          read: vi.fn().mockRejectedValue(new Error("missing")),
          write: writeRemoteState,
          remove: vi.fn().mockResolvedValue(undefined),
          rename: vi.fn().mockResolvedValue(undefined),
          list: vi.fn().mockResolvedValue({ files: [], folders: [] }),
          rmdir: vi.fn().mockResolvedValue(undefined),
          stat: vi.fn().mockResolvedValue(null),
          readBinary: vi.fn().mockRejectedValue(new Error("missing")),
          writeBinary: vi.fn().mockResolvedValue(undefined),
        },
      },
    },
  };
  return {
    state: new StateManager(plugin),
    plugin,
    saveData,
    writeRemoteState,
  };
}

describe("StateManager batch persistence", () => {
  it("keeps public 1.1.3 base and remote evidence read-only before V2 activation", async () => {
    const entry: BaseFileEntry = {
      path: "note.md",
      hash: "aa".repeat(32),
      size: 10,
      eTag: "etag-note",
    };
    const remote: RemoteFileEntry = {
      path: "note.md",
      driveId: "item-note",
      parentId: TEST_SCOPE.filesRootId,
      size: 10,
      mtime: 1,
      eTag: "etag-note",
      cTag: "ctag-note",
    };
    const operations: Array<(state: StateManager) => Promise<unknown>> = [
      (state) => state.upsertBaseEntries([entry]),
      (state) => state.reconcileIdenticalConflict(entry),
      (state) => state.removeBaseEntry(entry.path),
      (state) => state.removeBaseEntries([entry.path]),
      (state) => state.setBaseSnapshot([entry]),
      (state) => state.setRemoteState([remote], "delta-1", TEST_SCOPE),
      (state) => state.clearRemoteState(),
      (state) => state.applyRemoteMutations([remote], []),
    ];

    for (const operation of operations) {
      const { state, saveData, writeRemoteState } = makeState();
      await expect(operation(state)).rejects.toThrow("active V2 state");
      expect(saveData).not.toHaveBeenCalled();
      expect(writeRemoteState).not.toHaveBeenCalled();
      expect(state.baseSnapshot).toEqual([]);
      expect(state.remoteSnapshot).toEqual([]);
    }

    const { state } = makeState();
    state.cacheBaseContent(
      entry.path,
      new TextEncoder().encode("migration preview must stay read-only").buffer,
    );
    await expect(state.getBaseContent(entry.path)).resolves.toBeUndefined();
  });

  it("owns the disposable remote plugin catalog and drops corrupt cache on load", async () => {
    const { state, plugin, saveData } = makeState();
    const items: DriveItem[] = [
      {
        id: "config",
        name: ".obsidian",
        folder: {},
        parentReference: { id: TEST_SCOPE.filesRootId },
      },
      {
        id: "plugins",
        name: "plugins",
        folder: {},
        parentReference: { id: "config" },
      },
      {
        id: "calendar-root",
        name: "calendar",
        folder: {},
        parentReference: { id: "plugins" },
      },
      {
        id: "calendar-main",
        name: "main.js",
        size: 4,
        file: { hashes: {} },
        parentReference: { id: "calendar-root" },
        eTag: "etag-main",
        cTag: "ctag-main",
      },
      {
        id: "calendar-manifest",
        name: "manifest.json",
        size: 8,
        file: { hashes: {} },
        parentReference: { id: "calendar-root" },
        eTag: "etag-manifest",
        cTag: "ctag-manifest",
      },
    ];
    const catalog = await buildRemoteCommunityPluginCatalog({
      scope: TEST_SCOPE,
      configDir: ".obsidian",
      items,
      manifestObservations: [],
      observedAt: 10,
      previous: null,
    });

    await state.load();
    await state.setRemoteCommunityPluginCatalog(catalog);
    await state.setRemoteCommunityPluginCatalog(catalog);

    expect(state.getRemoteCommunityPluginCatalog()).toEqual(catalog);
    expect(saveData).toHaveBeenCalledTimes(1);
    expect(saveData).toHaveBeenCalledWith(expect.objectContaining({
      "remote-community-plugin-catalog": catalog,
    }));

    vi.mocked(plugin.loadData).mockResolvedValue({
      "remote-community-plugin-catalog": catalog,
    });
    const validReopen = new StateManager(plugin);
    await validReopen.load();
    expect(validReopen.getRemoteCommunityPluginCatalog()).toEqual(catalog);

    vi.mocked(plugin.loadData).mockResolvedValue({
      "remote-community-plugin-catalog": {
        ...catalog,
        sourceDigest: "0".repeat(64),
      },
    });
    const reopened = new StateManager(plugin);
    await reopened.load();
    expect(reopened.getRemoteCommunityPluginCatalog()).toBeNull();
  });

  it("owns disposable manifest observations and discards corrupt cached evidence on load", async () => {
    const { state, plugin, saveData } = makeState();
    vi.mocked(plugin.loadData).mockResolvedValue({
      "community-plugin-manifest-observations": [{
        version: 1,
        scope: TEST_SCOPE,
        pluginId: "calendar",
        source: {
          path: ".obsidian/plugins/calendar/manifest.json",
          remoteId: "manifest-id",
          eTag: "etag-1",
          cTag: "ctag-1",
          size: 40,
          sha256Hash: null,
          quickXorHash: null,
          contentHash: "0".repeat(64),
        },
        manifestText: JSON.stringify({
          id: "calendar",
          version: "1.0.0",
          isDesktopOnly: true,
        }),
      }],
    });

    await state.load();

    expect(state.getCommunityPluginManifestObservations()).toEqual([]);
    expect(saveData).not.toHaveBeenCalled();

    const manifestText = JSON.stringify({
      id: "calendar",
      version: "1.0.0",
      isDesktopOnly: true,
    });
    const content = new TextEncoder().encode(manifestText).buffer;
    const observation = await createCommunityPluginManifestObservation(
      TEST_SCOPE,
      "calendar",
      {
        path: ".obsidian/plugins/calendar/manifest.json",
        driveId: "manifest-id",
        parentId: "plugin-folder-id",
        size: content.byteLength,
        mtime: 1,
        eTag: "etag-1",
        cTag: "ctag-1",
      },
      content,
    );

    await state.setCommunityPluginManifestObservations([observation]);
    await state.setCommunityPluginManifestObservations([observation]);

    expect(state.getCommunityPluginManifestObservations()).toEqual([
      observation,
    ]);
    expect(saveData).toHaveBeenCalledTimes(1);
    expect(saveData).toHaveBeenCalledWith(expect.objectContaining({
      "community-plugin-manifest-observations": [observation],
    }));
  });

  it("owns the device-local community-plugin adoption memory and degrades corrupt records to empty", async () => {
    const { state, plugin, saveData } = makeState();
    await state.load();
    expect(state.getCommunityPluginAdoptionMemory()).toEqual({
      schemaVersion: 1,
      kind: "community-plugin-adoption-memory",
      ignoredPluginIds: [],
      pendingPluginIds: [],
    });

    const next = reduceCommunityPluginAdoptionMemory(
      createEmptyCommunityPluginAdoptionMemory(),
      { type: "ignore", pluginId: "plugin-a" },
    );
    await state.updateCommunityPluginAdoptionMemory(next);
    await state.updateCommunityPluginAdoptionMemory(next);
    expect(saveData).toHaveBeenCalledTimes(1);
    expect(saveData).toHaveBeenCalledWith(expect.objectContaining({
      "community-plugin-adoption-memory": next,
    }));
    expect(state.getCommunityPluginAdoptionMemory()).toEqual(next);

    vi.mocked(plugin.loadData).mockResolvedValue({
      "community-plugin-adoption-memory": next,
    });
    const validReopen = new StateManager(plugin);
    await validReopen.load();
    expect(validReopen.getCommunityPluginAdoptionMemory()).toEqual(next);

    vi.mocked(plugin.loadData).mockResolvedValue({
      "community-plugin-adoption-memory": {
        ...next,
        ignoredPluginIds: ["plugin-a", "plugin-a"],
      },
    });
    const corruptReopen = new StateManager(plugin);
    await corruptReopen.load();
    expect(corruptReopen.getCommunityPluginAdoptionMemory()).toEqual(
      createEmptyCommunityPluginAdoptionMemory(),
    );
  });

  it("commits sync-path settings with scoped pending state and invalidates the reviewed plan", async () => {
    const { state, saveData } = makeState();
    await state.upsertPendingConflicts([
      conflict("Notes/keep.md"),
      conflict("Private/drop.md"),
    ]);
    await state.upsertPendingDeletes([
      pendingDelete("Notes/delete.md"),
      pendingDelete("Private/delete.md"),
    ]);
    await state.reconcilePendingIssues([
      {
        path: "Notes/retry.md",
        actionType: SyncActionType.Upload,
        updatedAt: 1,
      },
      {
        path: "Private/retry.md",
        actionType: SyncActionType.Upload,
        updatedAt: 1,
      },
    ], []);
    await state.setPlanReviewBundle(
      [conflict("Notes/keep.md"), conflict("Private/drop.md")],
      { uploads: 0, downloads: 0, deletes: 0, conflicts: 2, skipped: 0 },
      TEST_SCOPE,
    );
    const priorRevision = state.planReviewRevision;
    saveData.mockClear();

    await state.commitSyncPathSettingsChange(
      (path) => !path.toLocaleLowerCase().startsWith("private/"),
      (data) => {
        data["sync-excluded-folders"] = ["Private"];
      },
    );

    expect(state.pendingConflicts.map((item) => item.path)).toEqual(["Notes/keep.md"]);
    expect(state.pendingRemoteDeletes.map((item) => item.path)).toEqual(["Notes/delete.md"]);
    expect(state.pendingIssues.map((item) => item.path)).toEqual(["Notes/retry.md"]);
    expect(state.planReviewActive).toBe(false);
    expect(state.planReviewItems).toEqual([]);
    expect(state.planReviewRevision).toBe(priorRevision + 1);
    expect(saveData).toHaveBeenCalledTimes(1);
    expect(saveData).toHaveBeenCalledWith(expect.objectContaining({
      "sync-excluded-folders": ["Private"],
      "easy-sync-pending-conflicts": [expect.objectContaining({ path: "Notes/keep.md" })],
      "easy-sync-pending-remote-deletes": [expect.objectContaining({ path: "Notes/delete.md" })],
      "easy-sync-plan-review-active": false,
    }));
  });

  it("retires out-of-scope operational state without deleting sync history", async () => {
    const { state, saveData } = makeState();
    const pluginPath = ".obsidian/plugins/yolo/main.js";
    const notePath = "Notes/keep.md";
    await state.upsertPendingConflicts([
      conflict(pluginPath),
      conflict(notePath),
    ]);
    await state.upsertPendingDeletes([
      pendingDelete(pluginPath),
      pendingDelete(notePath),
    ]);
    await state.reconcilePendingIssues([{
      path: pluginPath,
      actionType: SyncActionType.Download,
      reason: "local write failed",
      updatedAt: 1,
    }, {
      path: notePath,
      actionType: SyncActionType.Upload,
      reason: "network",
      updatedAt: 1,
    }], []);
    await state.setPlanReviewBundle(
      [conflict(pluginPath), conflict(notePath)],
      { uploads: 0, downloads: 0, deletes: 0, conflicts: 2, skipped: 0 },
      TEST_SCOPE,
    );
    await state.addSyncHistory({
      id: "historical-yolo-failure",
      mode: "manual",
      status: "partial",
      startedAt: 1,
      endedAt: 2,
      uploaded: 0,
      downloaded: 0,
      deleted: 0,
      conflicts: 0,
      skipped: 0,
      errors: 1,
      message: "partial",
      files: [{ path: pluginPath, status: "error" }],
    });
    const priorRevision = state.planReviewRevision;
    saveData.mockClear();

    await state.retirePendingStateForPaths(
      (path) => path.startsWith(".obsidian/plugins/yolo/"),
    );

    expect(state.pendingConflicts.map((item) => item.path)).toEqual([notePath]);
    expect(state.pendingRemoteDeletes.map((item) => item.path)).toEqual([notePath]);
    expect(state.pendingIssues.map((item) => item.path)).toEqual([notePath]);
    expect(state.planReviewActive).toBe(false);
    expect(state.planReviewItems).toEqual([]);
    expect(state.planReviewRevision).toBe(priorRevision + 1);
    expect(state.syncHistory[0]?.files).toEqual([
      { path: pluginPath, status: "error" },
    ]);
    expect(saveData).toHaveBeenCalledTimes(1);
  });

  it("does not publish scoped pending state when the combined settings write fails", async () => {
    const { state, saveData } = makeState();
    await state.upsertPendingConflicts([
      conflict("Notes/keep.md"),
      conflict("Private/drop.md"),
    ]);
    await state.setPlanReviewBundle(
      [conflict("Private/drop.md")],
      { uploads: 0, downloads: 0, deletes: 0, conflicts: 1, skipped: 0 },
      TEST_SCOPE,
    );
    const priorRevision = state.planReviewRevision;
    saveData.mockRejectedValueOnce(new Error("disk full"));

    await expect(state.commitSyncPathSettingsChange(
      (path) => !path.startsWith("Private/"),
      (data) => {
        data["sync-excluded-folders"] = ["Private"];
      },
    )).rejects.toThrow("disk full");

    expect(state.pendingConflicts.map((item) => item.path)).toEqual([
      "Notes/keep.md",
      "Private/drop.md",
    ]);
    expect(state.planReviewActive).toBe(true);
    expect(state.planReviewRevision).toBe(priorRevision);
  });

  it("retires consumed folder move evidence with the local sync-path decision", async () => {
    const { state, plugin, saveData } = makeState();
    vi.mocked(plugin.loadData).mockResolvedValue({
      "easy-sync-local-folder-move-hints": [{
        version: 1,
        scope: TEST_SCOPE,
        remoteId: "plugin-folder-id",
        fromPath: ".obsidian/plugins/calendar",
        toPath: ".trash/.obsidian/plugins/calendar",
        observedAt: 1,
      }],
    });
    await state.load();
    saveData.mockClear();

    await state.commitSyncPathSettingsChange(
      () => true,
      (data) => {
        data["community-plugin-sync-policy"] = {
          version: 1,
          files: { mode: "all", pluginIds: [], ignoredPluginIds: ["calendar"] },
          data: { mode: "none", pluginIds: [] },
        };
      },
      undefined,
      {
        previousSettingsFingerprint: "before",
        targetSettingsFingerprint: "after",
        expandedFolderPaths: [],
        retireLocalFolderMoveHintRemoteIds: ["plugin-folder-id"],
      },
    );

    expect(state.localFolderMoveHints).toEqual([]);
    expect(saveData).toHaveBeenCalledTimes(1);
    expect(saveData).toHaveBeenCalledWith(expect.objectContaining({
      "easy-sync-local-folder-move-hints": [],
      "community-plugin-sync-policy": expect.objectContaining({
        files: expect.objectContaining({
          ignoredPluginIds: ["calendar"],
        }),
      }),
    }));
  });

  it("does not reconcile an identical conflict into public 1.1.3 state", async () => {
    const { state, saveData } = makeState();
    const path = "same.md";
    await state.upsertPendingConflicts([conflict(path)]);
    await state.setPlanReviewBundle(
      [conflict(path)],
      { uploads: 0, downloads: 0, deletes: 0, conflicts: 1, skipped: 0 },
      TEST_SCOPE,
    );
    saveData.mockClear();

    const entry: BaseFileEntry = {
      path,
      hash: "aa".repeat(32),
      size: 12,
      eTag: "etag-same",
    };
    await expect(state.reconcileIdenticalConflict(entry))
      .rejects.toThrow("active V2 state");

    expect(state.baseSnapshot).toEqual([]);
    expect(state.pendingConflicts).toEqual([conflict(path)]);
    expect(state.planReviewActive).toBe(true);
    expect(state.planReviewItems).toEqual([conflict(path)]);
    expect(saveData).not.toHaveBeenCalled();
  });

  it("keeps a public mutation receipt until V2 can commit its checkpoint", async () => {
    const { state, plugin } = makeState();
    const intent: MutationIntentV1 = {
      version: 1,
      operationId: "op-1",
      planRevision: 3,
      scope: TEST_SCOPE,
      action: "upload",
      path: "note.md",
      expectedLocal: { exists: true, hash: "aa".repeat(32), size: 10 },
      expectedRemote: { exists: false },
      createdAt: 1,
    };
    const remote: RemoteFileEntry = {
      path: "note.md",
      driveId: "item-note",
      parentId: "files-root-id",
      size: 10,
      mtime: 2,
      eTag: "etag-new",
      cTag: "ctag-new",
      sha256Hash: "aa".repeat(32),
    };
    const receipt: MutationReceiptV1 = {
      version: 1,
      operationId: intent.operationId,
      completedAt: 2,
      checkpoint: {
        baseUpserts: [{ path: "note.md", hash: "aa".repeat(32), size: 10, eTag: "etag-new" }],
        baseRemovals: [],
        remoteUpserts: [remote],
        remoteDeletes: [],
        pendingConflictRemovals: ["note.md"],
        pendingDeleteRemovals: ["note.md"],
      },
    };
    vi.mocked(plugin.loadData).mockResolvedValue({
      "easy-sync-mutation-ledger": [{ intent, receipt }],
    });
    await state.load();
    await state.upsertPendingConflicts([conflict("note.md")]);
    await state.upsertPendingDeletes([pendingDelete("note.md")]);

    expect(state.mutationLedger).toEqual([{ intent, receipt }]);
    expect(state.baseSnapshot).toEqual([]);
    await expect(state.commitMutationCheckpoint(intent.operationId))
      .rejects.toThrow("active V2 authority");
    expect(state.mutationLedger).toEqual([{ intent, receipt }]);
    expect(state.baseSnapshot).toEqual([]);
    expect(state.remoteSnapshot).toEqual([]);
    expect(state.pendingConflicts).toEqual([conflict("note.md")]);
    expect(state.pendingRemoteDeletes).toEqual([pendingDelete("note.md")]);
  });

  it("degrades a persisted bundle settlement whose conflict list holds null", async () => {
    const pluginRoot = ".obsidian/plugins/some-plugin";
    const intent: MutationIntentV1 = {
      version: 1,
      operationId: "bundle-outer",
      planRevision: 1,
      scope: TEST_SCOPE,
      action: "upload",
      path: pluginRoot,
      stateEffect: "settlement-only",
      expectedLocal: { exists: false },
      expectedRemote: { exists: false },
      createdAt: 1,
    };
    const member = (path: string, operationId: string) => ({
      intent: {
        version: 1,
        operationId,
        planRevision: 1,
        scope: TEST_SCOPE,
        action: "upload",
        path,
        stateEffect: "bundle-settlement",
        expectedLocal: { exists: true, hash: "aa".repeat(32), size: 1 },
        expectedRemote: { exists: false },
        createdAt: 1,
      } as MutationIntentV1,
      receipt: null,
    });
    const { state, plugin } = makeState();
    vi.mocked(plugin.loadData).mockResolvedValue({
      "easy-sync-mutation-ledger": [{
        intent,
        receipt: null,
        manualResolution: {
          version: 2,
          kind: "community-plugin-bundle-settlement",
          choice: "keep-local",
          factsDigest: "cc".repeat(32),
          selectedAt: 2,
          externalMutation: true,
          intent,
          receipt: null,
          pluginId: "some-plugin",
          pluginRoot,
          predecessorOperationIds: [],
          conflictDecisions: [null],
          members: [
            member(`${pluginRoot}/main.js`, "member-main"),
            member(`${pluginRoot}/manifest.json`, "member-manifest"),
          ],
        },
      }],
    });

    // A null conflict element is malformed, not a reason to throw: the whole
    // ledger copy degrades to the (absent) checksummed backup.
    await expect(state.load()).resolves.toBeUndefined();
    expect(state.hasMutationLedgerCorruption).toBe(true);
    expect(state.mutationLedger).toEqual([]);
  });

  it("loads only merge intents with an exact target version", async () => {
    const intent: MutationIntentV1 = {
      version: 1,
      operationId: "merge-1",
      planRevision: 2,
      scope: TEST_SCOPE,
      action: "merge",
      path: "note.md",
      expectedLocal: { exists: true, hash: "aa".repeat(32), size: 10 },
      expectedRemote: {
        exists: true,
        driveId: "item-note",
        eTag: "etag-old",
        size: 11,
        sha256Hash: "bb".repeat(32),
      },
      target: { hash: "cc".repeat(32), size: 12 },
      createdAt: 1,
    };
    const loadState = async (candidate: MutationIntentV1) => {
      const plugin: PluginDataStore = {
        loadData: vi.fn().mockResolvedValue({
          "easy-sync-mutation-ledger": [{ intent: candidate, receipt: null }],
        }),
        updatePluginData: vi.fn().mockResolvedValue(undefined),
        manifest: { id: "easy-sync", dir: ".obsidian/plugins/easy-sync" },
        app: {
          vault: {
            adapter: {
              read: vi.fn().mockRejectedValue(new Error("missing")),
              write: vi.fn().mockResolvedValue(undefined),
            },
          },
        },
      };
      const state = new StateManager(plugin);
      await state.load();
      return state;
    };

    const valid = await loadState(intent);
    expect(valid.hasMutationLedgerCorruption).toBe(false);
    expect(valid.mutationLedger).toEqual([{ intent, receipt: null }]);

    const corrupt = await loadState({
      ...intent,
      target: { hash: "not-a-sha256", size: -1 },
    });
    expect(corrupt.hasMutationLedgerCorruption).toBe(true);
    expect(corrupt.mutationLedger).toEqual([]);
  });

  it("loads V2 folder move/delete checkpoints and their consumed local hints", async () => {
    const intent: FolderMutationIntentV2 = {
      version: 2,
      operationId: "folder-move-1",
      planRevision: 4,
      scope: TEST_SCOPE,
      action: "moveRemoteFolder",
      path: "Archive",
      sourcePath: "Notes",
      folderId: "folder-notes",
      expectedLocal: { exists: true },
      expectedRemote: {
        exists: true,
        driveId: "folder-notes",
        parentId: TEST_SCOPE.filesRootId,
        eTag: "etag-notes",
      },
      expectedParent: {
        driveId: TEST_SCOPE.filesRootId,
        path: "",
      },
      createdAt: 1,
    };
    const receipt: MutationReceiptV1 = {
      version: 1,
      operationId: intent.operationId,
      completedAt: 2,
      checkpoint: {
        baseUpserts: [],
        baseRemovals: [],
        remoteUpserts: [],
        remoteDeletes: [],
        pendingConflictRemovals: [],
        pendingDeleteRemovals: [],
        folderUpserts: [{
          path: "Archive",
          driveId: "folder-notes",
          parentId: TEST_SCOPE.filesRootId,
          name: "Archive",
          eTag: "etag-archive",
          cTag: "ctag-archive",
        }],
        folderMoveHintRemovals: ["folder-notes"],
      },
    };
    const plugin: PluginDataStore = {
      loadData: vi.fn().mockResolvedValue({
        "easy-sync-mutation-ledger": [{ intent, receipt }],
        "easy-sync-local-folder-move-hints": [{
          version: 1,
          scope: TEST_SCOPE,
          remoteId: "folder-notes",
          fromPath: "Notes",
          toPath: "Archive",
          observedAt: 1,
        }],
      }),
      updatePluginData: vi.fn().mockResolvedValue(undefined),
      manifest: { id: "easy-sync", dir: ".obsidian/plugins/easy-sync" },
      app: {
        vault: {
          adapter: {
            read: vi.fn().mockRejectedValue(new Error("missing")),
            write: vi.fn().mockResolvedValue(undefined),
          },
        },
      },
    };
    const state = new StateManager(plugin);

    await state.load();

    expect(state.hasMutationLedgerCorruption).toBe(false);
    expect(state.mutationLedger).toEqual([{ intent, receipt }]);
    expect(state.localFolderMoveHints).toHaveLength(1);

    const legacyFolder = { ...receipt.checkpoint.folderUpserts![0] };
    delete legacyFolder.cTag;
    const legacyReceipt: MutationReceiptV1 = {
      ...receipt,
      checkpoint: {
        ...receipt.checkpoint,
        folderUpserts: [legacyFolder],
      },
    };
    const legacyPlugin: PluginDataStore = {
      ...plugin,
      loadData: vi.fn().mockResolvedValue({
        "easy-sync-mutation-ledger": [{ intent, receipt: legacyReceipt }],
      }),
    };
    const legacyState = new StateManager(legacyPlugin);

    await legacyState.load();

    expect(legacyState.hasMutationLedgerCorruption).toBe(false);
    expect(legacyState.mutationLedger).toEqual([{
      intent,
      receipt: legacyReceipt,
    }]);
  });

  it("rejects a folder checkpoint with a malformed content tag", async () => {
    const intent: FolderMutationIntentV2 = {
      version: 2,
      operationId: "folder-delete-invalid-ctag",
      planRevision: 4,
      scope: TEST_SCOPE,
      action: "deleteRemoteFolder",
      path: "Archive",
      folderId: "folder-archive",
      expectedLocal: { exists: false },
      expectedRemote: {
        exists: true,
        driveId: "folder-archive",
        parentId: TEST_SCOPE.filesRootId,
        eTag: "etag-archive",
      },
      createdAt: 1,
    };
    const plugin: PluginDataStore = {
      loadData: vi.fn().mockResolvedValue({
        "easy-sync-mutation-ledger": [{
          intent,
          receipt: {
            version: 1,
            operationId: intent.operationId,
            completedAt: 2,
            checkpoint: {
              baseUpserts: [],
              baseRemovals: [],
              remoteUpserts: [],
              remoteDeletes: [],
              pendingConflictRemovals: [],
              pendingDeleteRemovals: [],
              folderUpserts: [{
                path: "Archive",
                driveId: "folder-archive",
                parentId: TEST_SCOPE.filesRootId,
                name: "Archive",
                eTag: "etag-archive",
                cTag: 42,
              }],
            },
          },
        }],
      }),
      updatePluginData: vi.fn().mockResolvedValue(undefined),
      manifest: { id: "easy-sync", dir: ".obsidian/plugins/easy-sync" },
      app: {
        vault: {
          adapter: {
            read: vi.fn().mockRejectedValue(new Error("missing")),
            write: vi.fn().mockResolvedValue(undefined),
          },
        },
      },
    };
    const state = new StateManager(plugin);

    await state.load();

    expect(state.hasMutationLedgerCorruption).toBe(true);
    expect(state.mutationLedger).toEqual([]);
  });

  it("rejects a fresh remote cache mutation without a parent identity", async () => {
    const { state } = makeState();
    const incomplete: RemoteFileEntry = {
      path: "note.md",
      driveId: "item-note",
      size: 10,
      mtime: 2,
      eTag: "etag-new",
      cTag: "ctag-new",
    };

    await expect(state.applyRemoteMutations([incomplete], []))
      .rejects.toThrow("parent identity");

    expect(state.remoteSnapshot).toEqual([]);
  });

  it("keeps a malformed public receipt blocked before V2 activation", async () => {
    const { state, plugin } = makeState();
    const intent: MutationIntentV1 = {
      version: 1,
      operationId: "op-incomplete-parent",
      planRevision: 1,
      scope: TEST_SCOPE,
      action: "upload",
      path: "note.md",
      expectedLocal: { exists: true, hash: "aa".repeat(32), size: 10 },
      expectedRemote: { exists: false },
      createdAt: 1,
    };
    const receipt: MutationReceiptV1 = {
      version: 1,
      operationId: intent.operationId,
      completedAt: 2,
      checkpoint: {
        baseUpserts: [],
        baseRemovals: [],
        remoteUpserts: [{
          path: "note.md",
          driveId: "item-note",
          size: 10,
          mtime: 2,
          eTag: "etag-new",
          cTag: "ctag-new",
        }],
        remoteDeletes: [],
        pendingConflictRemovals: [],
        pendingDeleteRemovals: [],
      },
    };
    vi.mocked(plugin.loadData).mockResolvedValue({
      "easy-sync-mutation-ledger": [{ intent, receipt }],
    });
    await state.load();

    await expect(state.commitMutationCheckpoint(intent.operationId))
      .rejects.toThrow("active V2 authority");

    expect(state.mutationLedger).toEqual([{ intent, receipt }]);
    expect(state.remoteSnapshot).toEqual([]);
  });

  it("does not consume a public receipt before V2 activation", async () => {
    const { state, saveData, plugin } = makeState();
    const intent: MutationIntentV1 = {
      version: 1,
      operationId: "op-failed-checkpoint",
      planRevision: 1,
      scope: TEST_SCOPE,
      action: "download",
      path: "note.md",
      expectedLocal: { exists: false },
      expectedRemote: {
        exists: true,
        driveId: "item-note",
        eTag: "etag-note",
        size: 10,
        sha256Hash: "aa".repeat(32),
      },
      createdAt: 1,
    };
    const receipt: MutationReceiptV1 = {
      version: 1,
      operationId: intent.operationId,
      completedAt: 2,
      checkpoint: {
        baseUpserts: [{ path: "note.md", hash: "aa".repeat(32), size: 10, eTag: "etag-note" }],
        baseRemovals: [],
        remoteUpserts: [],
        remoteDeletes: [],
        pendingConflictRemovals: [],
        pendingDeleteRemovals: [],
      },
    };
    vi.mocked(plugin.loadData).mockResolvedValue({
      "easy-sync-mutation-ledger": [{ intent, receipt }],
    });
    await state.load();
    saveData.mockClear();

    await expect(state.commitMutationCheckpoint(intent.operationId))
      .rejects.toThrow("active V2 authority");

    expect(state.mutationLedger).toEqual([{ intent, receipt }]);
    expect(state.baseSnapshot).toEqual([]);
    expect(saveData).not.toHaveBeenCalled();
  });

  it("does not publish a base snapshot before V2 activation", async () => {
    const { state, saveData } = makeState();
    const entry: BaseFileEntry = {
      path: "failed.md",
      hash: "aa".repeat(32),
      size: 10,
      eTag: "etag-failed",
    };
    await expect(state.upsertBaseEntries([entry]))
      .rejects.toThrow("active V2 state");

    expect(state.baseSnapshot).toEqual([]);
    expect(saveData).not.toHaveBeenCalled();
    await state.setLastSyncTime(123);
    expect(state.lastSyncTime).toBe(123);
    expect(saveData.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({
      "easy-sync-base-snapshot": {},
      "easy-sync-last-sync-time": 123,
    }));
  });

  it("keeps pending lists and scalar state unchanged when persistence fails", async () => {
    const { state, saveData } = makeState();
    saveData.mockRejectedValueOnce(new Error("disk full"));

    await expect(state.upsertPendingConflicts([conflict("failed.md")]))
      .rejects.toThrow("disk full");
    expect(state.pendingConflicts).toEqual([]);

    saveData.mockRejectedValueOnce(new Error("disk full"));
    await expect(state.setLastSyncTime(456)).rejects.toThrow("disk full");
    expect(state.lastSyncTime).toBe(0);
  });

  it("commits the healthy round-end mark (timestamp + generation) in one save", async () => {
    // W3 2026-10-24: the round end used to pay two full plugin-data commits
    // for two scalars (setLastSyncTime then incrementRemoteGeneration) on
    // every round — ~960 writes/day on an idle vault at the 3-minute
    // default. The combined method must write both keys atomically in a
    // single save call.
    const { state, saveData } = makeState();
    const savesBefore = saveData.mock.calls.length;
    const generationBefore = state.remoteGeneration;

    await state.setLastSyncTimeAndIncrementGeneration(1_800_000_123_456);

    expect(saveData.mock.calls.length).toBe(savesBefore + 1);
    expect(state.lastSyncTime).toBe(1_800_000_123_456);
    expect(state.remoteGeneration).toBe(generationBefore + 1);
    const written = saveData.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(written["easy-sync-last-sync-time"]).toBe(1_800_000_123_456);
    expect(written["easy-sync-generation"]).toBe(generationBefore + 1);
  });

  it("skips the disk write when upserted pending rows are byte-identical", async () => {
    // W2 2026-10-24: unresolved conflict/delete rows are re-upserted at every
    // round end with byte-identical content (decisionToken is derived
    // deterministically), paying a full data.json write per round while they
    // sit unresolved. An unchanged merge must keep the original array
    // reference so the commit short-circuit skips the write.
    const { state, saveData } = makeState();
    const row = conflict("pending.md");
    await state.upsertPendingConflicts([row]);
    const writesAfterFirst = saveData.mock.calls.length;
    expect(state.pendingConflicts).toHaveLength(1);

    // Same path, same derived facts: no write may happen.
    await state.upsertPendingConflicts([conflict("pending.md")]);
    expect(saveData.mock.calls.length).toBe(writesAfterFirst);

    // A genuinely different row still writes.
    await state.upsertPendingConflicts([{
      ...row,
      local: { ...row.local, hash: "bb".repeat(32) },
    }]);
    expect(saveData.mock.calls.length).toBe(writesAfterFirst + 1);
  });

  it("skips the disk write when the size-exclusion baseline is unchanged", async () => {
    // W8 2026-10-25: the round-end mirror was overwritten unconditionally,
    // paying one full data.json write per idle round with zero content
    // change (observed as `keys: []` in the live write log). Same set,
    // different order or duplicates must keep the stored baseline.
    const { state, saveData } = makeState();
    await state.commitSizeExclusionBaseline(["a.md", "b.md"]);
    const writesAfterFirst = saveData.mock.calls.length;
    expect(state.getSizeExclusionBaseline()).toEqual(["a.md", "b.md"]);

    await state.commitSizeExclusionBaseline(["b.md", "a.md", "a.md"]);
    expect(saveData.mock.calls.length).toBe(writesAfterFirst);
    expect(state.getSizeExclusionBaseline()).toEqual(["a.md", "b.md"]);

    // A real set change still writes.
    await state.commitSizeExclusionBaseline(["b.md"]);
    expect(saveData.mock.calls.length).toBe(writesAfterFirst + 1);
    expect(state.getSizeExclusionBaseline()).toEqual(["b.md"]);
  });

  it("restores the persisted size-exclusion baseline across load", async () => {
    // The baseline is a persisted mirror (2026-09-16 方案单 §十二): reloading
    // the plugin must not re-render the previous round's settled skip rows,
    // and the W8 unchanged-set short-circuit has to see the old value on the
    // first round after a reload.
    const { state, plugin } = makeState();
    vi.mocked(plugin.loadData).mockResolvedValue({
      "easy-sync-size-exclusion-baseline": ["large-video.mp4"],
    });

    await state.load();

    expect(state.getSizeExclusionBaseline()).toEqual(["large-video.mp4"]);
  });

  it("does not append preview content to the public ancestor cache", async () => {
    const { state } = makeState();
    const content = new TextEncoder().encode("base line 1\nbase line 2").buffer;

    state.cacheBaseContent("note.md", content);

    await expect(state.getBaseContent("note.md"))
      .resolves.toBeUndefined();
  });

  it("upserts a large conflict batch with one save", async () => {
    const { state, saveData } = makeState();
    const items = [
      ...Array.from({ length: 1000 }, (_, index) => conflict(`note-${index}.md`)),
      { ...conflict("note-0.md"), reason: "reason.updated" },
    ];

    await state.upsertPendingConflicts(items);

    expect(state.pendingConflicts).toHaveLength(1000);
    expect(state.pendingConflicts[0].reason).toBe("reason.updated");
    expect(saveData).toHaveBeenCalledTimes(1);
  });

  it("persists plan conflicts, deletes, and counts atomically", async () => {
    const { state, saveData } = makeState();
    const upload: SyncPlanItem = {
      type: SyncActionType.Upload,
      path: "upload.md",
      local: {
        path: "upload.md",
        size: 10,
        mtime: 1,
        hash: "aa".repeat(32),
        binary: false,
      },
    };
    const items = [
      upload,
      conflict("conflict.md"),
      pendingDelete("deleted.md"),
      {
        type: SyncActionType.SkipLargeFile,
        path: "large.bin",
        reason: "reason.fileExceedsSizeLimit",
      },
    ];

    await state.setPlanReviewBundle(
      items,
      { uploads: 1, downloads: 0, deletes: 1, conflicts: 1, skipped: 1 },
      TEST_SCOPE,
    );

    expect(state.planReviewActive).toBe(true);
    expect(state.planReviewRevision).toBe(1);
    expect(state.planReviewScope).toEqual(TEST_SCOPE);
    expect(state.pendingConflicts.map((item) => item.path)).toEqual(["conflict.md"]);
    expect(state.pendingRemoteDeletes.map((item) => item.path)).toEqual(["deleted.md"]);
    expect(state.planReviewCounts).toEqual({
      uploads: 1,
      downloads: 0,
      deletes: 1,
      conflicts: 1,
      skipped: 1,
    });
    expect(state.planReviewItems).toEqual([
      { type: SyncActionType.Upload, path: "upload.md", localHash: "aa".repeat(32), remoteETag: undefined, reason: undefined },
      { type: SyncActionType.Conflict, path: "conflict.md", localHash: undefined, remoteETag: undefined, reason: undefined },
      { type: SyncActionType.ConfirmLocalDelete, path: "deleted.md", localHash: undefined, remoteETag: undefined, reason: undefined },
      {
        type: SyncActionType.SkipLargeFile,
        path: "large.bin",
        reason: "reason.fileExceedsSizeLimit",
        localHash: undefined,
        remoteETag: undefined,
      },
    ]);
    expect(saveData).toHaveBeenCalledTimes(1);
    expect(saveData.mock.calls[0][0]).toEqual(expect.objectContaining({
      "easy-sync-plan-review-active": true,
      "easy-sync-plan-review-revision": 1,
      "easy-sync-plan-review-scope": TEST_SCOPE,
      "easy-sync-plan-review-digest": state.planReviewDigest,
    }));
  });

  it("restores the previous review bundle when persistence fails", async () => {
    const { state } = makeState();
    const oldConflict = conflict("old.md");
    await state.setPlanReviewBundle(
      [oldConflict],
      { uploads: 0, downloads: 0, deletes: 0, conflicts: 1, skipped: 0 },
      TEST_SCOPE,
    );
    const oldDigest = state.planReviewDigest;
    const oldItems = state.planReviewItems;
    const oldCounts = state.planReviewCounts;
    const oldRevision = state.planReviewRevision;
    const oldScope = state.planReviewScope;
    const oldConflicts = state.pendingConflicts;
    const store = (state as unknown as {
      plugin: PluginDataStore;
    }).plugin;
    store.updatePluginData = vi.fn().mockRejectedValue(new Error("disk full"));

    await expect(state.setPlanReviewBundle(
      [{
        type: SyncActionType.Upload,
        path: "new.md",
        local: {
          path: "new.md",
          size: 1,
          mtime: 1,
          hash: "aa".repeat(32),
          binary: false,
        },
      }],
      { uploads: 1, downloads: 0, deletes: 0, conflicts: 0, skipped: 0 },
      { ...TEST_SCOPE, driveId: "drive-new" },
    )).rejects.toThrow("disk full");

    expect(state.planReviewActive).toBe(true);
    expect(state.planReviewDigest).toBe(oldDigest);
    expect(state.planReviewItems).toEqual(oldItems);
    expect(state.planReviewCounts).toEqual(oldCounts);
    expect(state.planReviewRevision).toBe(oldRevision);
    expect(state.planReviewScope).toEqual(oldScope);
    expect(state.pendingConflicts).toEqual(oldConflicts);
  });

  it("increments plan revisions and refuses a stale clear authorization", async () => {
    const { state } = makeState();
    const counts = { uploads: 0, downloads: 0, deletes: 0, conflicts: 0, skipped: 0 };

    await state.setPlanReviewBundle([], counts, TEST_SCOPE);
    const first = state.planReviewAuthorization;
    await state.setPlanReviewBundle([], counts, TEST_SCOPE);
    const second = state.planReviewAuthorization;

    expect(first?.revision).toBe(1);
    expect(second?.revision).toBe(2);
    await expect(state.clearPlanReview(first ?? undefined)).resolves.toBe(false);
    expect(state.planReviewActive).toBe(true);
    await expect(state.clearPlanReview(second ?? undefined)).resolves.toBe(true);
    expect(state.planReviewActive).toBe(false);
    expect(state.planReviewRevision).toBe(2);
    expect(state.planReviewScope).toBeNull();
  });

  it("binds a V2 review revision to the sealed canonical identity", async () => {
    const { state, saveData } = makeState();
    const counts = {
      uploads: 0,
      downloads: 0,
      deletes: 0,
      conflicts: 0,
      skipped: 0,
    };
    const canonicalIdentity = {
      version: 3 as const,
      scope: TEST_SCOPE,
      sourceCommitSeq: 12,
      digest: "sealed-plan-12",
    };

    await state.setPlanReviewBundle(
      [],
      counts,
      TEST_SCOPE,
      canonicalIdentity,
    );
    const authorization = state.planReviewAuthorization;

    expect(state.planReviewDigest).toBe("sealed-plan-12");
    expect(state.planReviewCanonicalIdentity).toEqual(canonicalIdentity);
    expect(authorization).toEqual({
      revision: 1,
      scope: TEST_SCOPE,
      canonicalIdentity,
    });
    expect(saveData.mock.calls[0][0]).toEqual(expect.objectContaining({
      "easy-sync-plan-review-canonical-identity-v2": canonicalIdentity,
    }));

    await expect(state.clearPlanReview({
      ...authorization!,
      canonicalIdentity: {
        ...canonicalIdentity,
        digest: "different-plan",
      },
    })).resolves.toBe(false);
    expect(state.planReviewActive).toBe(true);
    await expect(state.clearPlanReview(authorization!)).resolves.toBe(true);
  });

  it("does not replace the public remote snapshot before V2 activation", async () => {
    const { state, saveData, writeRemoteState } = makeState();
    const remote: RemoteFileEntry = {
      path: "note.md",
      driveId: "item-note",
      parentId: "files-root-id",
      size: 10,
      mtime: 1,
      eTag: "etag",
      cTag: "ctag",
    };

    const scope = {
      accountId: "account-id",
      driveId: "drive-id",
      vaultFolderId: "vault-folder-id",
      filesRootId: "files-root-id",
    };
    const folder: RemoteFolderEntry = {
      path: "Empty",
      driveId: "empty-folder-id",
      parentId: "files-root-id",
      name: "Empty",
    };
    await expect(state.setRemoteState(
      [remote],
      "https://graph.example/delta-1",
      scope,
      [folder],
    )).rejects.toThrow("active V2 state");

    expect(state.hasRemoteState).toBe(false);
    expect(state.remoteSnapshot).toEqual([]);
    expect(state.remoteDeltaLink).toBeNull();
    expect(state.remoteScope).toBeNull();
    expect(state.remoteFolders).toEqual([]);
    expect(state.hasCompleteRemoteFolderIndex).toBe(false);
    expect(saveData).not.toHaveBeenCalled();
    expect(writeRemoteState).not.toHaveBeenCalled();
  });

  it("loads a legacy remote cache without a files root identity", async () => {
    const remote: RemoteFileEntry = {
      path: "note.md",
      driveId: "item-note",
      size: 10,
      mtime: 1,
      eTag: "etag",
      cTag: "ctag",
    };
    const plugin: PluginDataStore = {
      loadData: vi.fn().mockResolvedValue({}),
      updatePluginData: vi.fn().mockResolvedValue(undefined),
      manifest: { id: "easy-sync", dir: ".obsidian/plugins/easy-sync" },
      app: {
        vault: {
          adapter: {
            read: vi.fn().mockResolvedValue(JSON.stringify({
              version: 1,
              generation: 0,
              deltaLink: "https://graph.example/legacy",
              entries: { "note.md": remote },
            })),
            write: vi.fn().mockResolvedValue(undefined),
          },
        },
      },
    };
    const state = new StateManager(plugin);

    await state.load();

    expect(state.hasRemoteState).toBe(true);
    expect(state.remoteScope).toBeNull();
    expect(state.remoteSnapshot).toEqual([remote]);
    expect(state.remoteFolders).toEqual([]);
    expect(state.hasCompleteRemoteFolderIndex).toBe(false);
  });

  it("ignores a corrupt persisted remote cache", async () => {
    const saveData = vi.fn().mockResolvedValue(undefined);
    const plugin: PluginDataStore = {
      loadData: vi.fn().mockResolvedValue({}),
      updatePluginData: vi.fn().mockImplementation(
        async (mutator) => { const d = (await plugin.loadData()) ?? {}; mutator(d); await saveData(d); },
      ),
      manifest: { id: "easy-sync", dir: ".obsidian/plugins/easy-sync" },
      app: {
        vault: {
          adapter: {
            read: vi.fn().mockResolvedValue(JSON.stringify({
          version: 99,
          deltaLink: "expired",
          entries: { "stale.md": { path: "stale.md" } },
            })),
            write: vi.fn().mockResolvedValue(undefined),
          },
        },
      },
    };
    const state = new StateManager(plugin);

    await state.load();

    expect(state.hasRemoteState).toBe(false);
    expect(state.remoteSnapshot).toEqual([]);
    expect(state.remoteDeltaLink).toBeNull();
  });

  it("keeps ten runs, every issue, and at most one hundred successful files per run", async () => {
    const { state } = makeState();
    const files = [
      { path: "early-error.md", status: "error" as const },
      { path: "early-skip.bin", status: "skip" as const },
      ...Array.from({ length: 120 }, (_, index) => ({
      path: `note-${index}.md`,
      status: "upload" as const,
      })),
      { path: "late-conflict.md", status: "conflict" as const },
    ];

    for (let index = 0; index < 12; index++) {
      await state.addSyncHistory({
        id: String(index),
        mode: "manual",
        status: "success",
        startedAt: index,
        endedAt: index + 1,
        uploaded: 120,
        downloaded: 0,
        deleted: 0,
        conflicts: 0,
        skipped: 0,
        errors: 0,
        message: "synced",
        files,
      });
    }

    expect(state.syncHistory).toHaveLength(10);
    expect(state.syncHistory[0].id).toBe("11");
    expect(state.syncHistory[0].files).toHaveLength(103);
    expect(state.syncHistory[0].files.map((file) => file.path)).toContain("early-error.md");
    expect(state.syncHistory[0].files.map((file) => file.path)).toContain("early-skip.bin");
    expect(state.syncHistory[0].files.map((file) => file.path)).toContain("late-conflict.md");
    expect(state.syncHistory[0].files.filter((file) => file.status === "upload")).toHaveLength(100);
    expect(state.syncHistory[0].files.find((file) => file.path === "note-0.md")).toBeUndefined();
    expect(state.syncHistory[0].files.find((file) => file.path === "note-20.md")).toBeDefined();
    expect(state.syncHistory[9].id).toBe("2");
  });

  it("upserts file issues by path and removes resolved or stale entries", async () => {
    const { state } = makeState();

    await state.reconcilePendingIssues([
      {
        path: "upload.md",
        actionType: SyncActionType.Upload,
        reason: "network",
        updatedAt: 1,
      },
      {
        path: "large.bin",
        actionType: SyncActionType.SkipLargeFile,
        reason: "too large",
        updatedAt: 1,
      },
    ], []);
    await state.reconcilePendingIssues([
      {
        path: "upload.md",
        actionType: SyncActionType.Upload,
        reason: "rate limited",
        updatedAt: 2,
      },
    ], ["large.bin"]);

    expect(state.pendingIssues).toEqual([
      {
        path: "upload.md",
        actionType: SyncActionType.Upload,
        reason: "rate limited",
        updatedAt: 2,
        consecutiveFailures: 2,
      },
    ]);

    await state.prunePendingIssues([]);
    expect(state.pendingIssues).toEqual([]);
  });

  it("keeps accumulating version-changed failures for transfer-remote-moving while content classes reset", async () => {
    // 2026-09-28 热文件（录音分片／在传照片）：每一次失败尝试的都是更新的
    // 远端版本，若按内容类策略重置计数，熔断永远武装不起来。云端文件持续
    // 更新与持续弱网同属「重试值得但每轮都烧预算」的形态，跨版本累计。
    const { state } = makeState();

    await state.reconcilePendingIssues([{
      path: "hot.m4a",
      actionType: SyncActionType.Download,
      issueCode: "transfer-remote-moving",
      reason: "下载期间云端文件已更新，将重新核对",
      remoteETag: "v1",
      consecutiveFailures: 1,
      updatedAt: 1,
    }], []);
    await state.reconcilePendingIssues([{
      path: "hot.m4a",
      actionType: SyncActionType.Download,
      issueCode: "transfer-remote-moving",
      reason: "下载期间云端文件已更新，将重新核对",
      remoteETag: "v2",
      consecutiveFailures: 1,
      updatedAt: 2,
    }], []);
    await state.reconcilePendingIssues([{
      path: "hot.m4a",
      actionType: SyncActionType.Download,
      issueCode: "transfer-remote-moving",
      reason: "下载期间云端文件已更新，将重新核对",
      remoteETag: "v3",
      consecutiveFailures: 1,
      updatedAt: 3,
    }], []);

    expect(state.pendingIssues).toEqual([{
      path: "hot.m4a",
      actionType: SyncActionType.Download,
      issueCode: "transfer-remote-moving",
      reason: "下载期间云端文件已更新，将重新核对",
      remoteETag: "v3",
      consecutiveFailures: 3,
      updatedAt: 3,
    }]);

    // 对照边界：无 issueCode 的内容类失败在版本变化时仍重置计数（现役策略）。
    await state.reconcilePendingIssues([{
      path: "plain.md",
      actionType: SyncActionType.Download,
      reason: "version moved",
      remoteETag: "v1",
      consecutiveFailures: 1,
      updatedAt: 4,
    }], []);
    await state.reconcilePendingIssues([{
      path: "plain.md",
      actionType: SyncActionType.Download,
      reason: "version moved",
      remoteETag: "v2",
      consecutiveFailures: 1,
      updatedAt: 5,
    }], []);

    expect(
      state.pendingIssues.find((issue) => issue.path === "plain.md")
        ?.consecutiveFailures,
    ).toBe(1);
  });

  it("RetryLater deferral rows keep the last real failure time for remote-moving backoff", async () => {
    // 延后轮不是关于链路的新证据：updatedAt 必须锚在最后一次真实失败上，
    // 否则退避窗口被每轮延后永久刷新，文件永远等不到真实尝试
    // （现役 transfer-network 同款保障）。
    const { state } = makeState();

    await state.reconcilePendingIssues([{
      path: "hot.m4a",
      actionType: SyncActionType.Download,
      issueCode: "transfer-remote-moving",
      reason: "下载期间云端文件已更新，将重新核对",
      remoteETag: "v9",
      consecutiveFailures: 3,
      updatedAt: 1000,
    }], []);
    await state.reconcilePendingIssues([{
      path: "hot.m4a",
      actionType: SyncActionType.RetryLater,
      issueCode: "transfer-remote-moving",
      reason: "这个文件已连续多轮同步失败，本轮自动同步暂时跳过；手动同步会立即重试",
      remoteETag: "v9",
      consecutiveFailures: 1,
      updatedAt: 2000,
    }], []);

    expect(state.pendingIssues).toEqual([{
      path: "hot.m4a",
      actionType: SyncActionType.RetryLater,
      issueCode: "transfer-remote-moving",
      reason: "这个文件已连续多轮同步失败，本轮自动同步暂时跳过；手动同步会立即重试",
      remoteETag: "v9",
      consecutiveFailures: 4,
      updatedAt: 1000,
    }]);
  });

  it("prunes only planner-derived issue rows when an issue-code restriction is set", async () => {
    const { state } = makeState();

    await state.reconcilePendingIssues([
      {
        path: "missing-local-folder",
        actionType: SyncActionType.FolderDeferred,
        issueCode: "anchored-folder-missing-local",
        reason: "folder missing",
        updatedAt: 1,
      },
      {
        path: "stale-location.md",
        actionType: SyncActionType.FolderDeferred,
        issueCode: "folder-location-choice",
        reason: "location needs a decision",
        updatedAt: 1,
      },
      {
        path: "retry.md",
        actionType: SyncActionType.RetryLater,
        reason: "network",
        updatedAt: 1,
      },
      {
        path: "large.bin",
        actionType: SyncActionType.SkipLargeFile,
        reason: "too large",
        updatedAt: 1,
      },
    ], []);

    await state.prunePendingIssues(["stale-location.md"], {
      onlyIssueCodes: new Set([
        "anchored-folder-missing-local",
        "anchored-folder-missing-remote",
        "identity-replacement-ambiguous",
        "unanchored-shared-folder",
        "folder-location-choice",
      ]),
    });

    expect(state.pendingIssues).toEqual([
      {
        path: "stale-location.md",
        actionType: SyncActionType.FolderDeferred,
        issueCode: "folder-location-choice",
        reason: "location needs a decision",
        updatedAt: 1,
      },
      {
        path: "retry.md",
        actionType: SyncActionType.RetryLater,
        reason: "network",
        updatedAt: 1,
      },
      {
        path: "large.bin",
        actionType: SyncActionType.SkipLargeFile,
        reason: "too large",
        updatedAt: 1,
      },
    ]);
  });

  it("increments consecutive failures even when remoteETag is missing", async () => {
    const { state } = makeState();

    await state.reconcilePendingIssues([
      {
        path: "upload.md",
        actionType: SyncActionType.Upload,
        reason: "network",
        updatedAt: 1,
        localHash: "aa".repeat(32),
      },
    ], []);
    await state.reconcilePendingIssues([
      {
        path: "upload.md",
        actionType: SyncActionType.Upload,
        reason: "network",
        updatedAt: 2,
        localHash: "aa".repeat(32),
      },
    ], []);

    expect(state.pendingIssues).toEqual([
      {
        path: "upload.md",
        actionType: SyncActionType.Upload,
        reason: "network",
        updatedAt: 2,
        localHash: "aa".repeat(32),
        consecutiveFailures: 2,
      },
    ]);
  });

  it("keeps accumulating network failures across version changes", async () => {
    const { state } = makeState();

    await state.reconcilePendingIssues([
      {
        path: "plugin.main.js",
        actionType: SyncActionType.Upload,
        reason: "network",
        issueCode: "transfer-network",
        updatedAt: 1,
        localHash: "aa".repeat(32),
        remoteETag: "etag-1",
        consecutiveFailures: 2,
      },
    ], []);
    await state.reconcilePendingIssues([
      {
        path: "plugin.main.js",
        actionType: SyncActionType.Upload,
        reason: "network",
        issueCode: "transfer-network",
        updatedAt: 2,
        localHash: "bb".repeat(32),
        remoteETag: "etag-2",
        consecutiveFailures: 1,
      },
    ], []);

    expect(state.pendingIssues).toEqual([
      {
        path: "plugin.main.js",
        actionType: SyncActionType.Upload,
        reason: "network",
        issueCode: "transfer-network",
        updatedAt: 2,
        localHash: "bb".repeat(32),
        remoteETag: "etag-2",
        consecutiveFailures: 3,
      },
    ]);
  });

  it("resets the counter when a content failure arrives with a changed version", async () => {
    const { state } = makeState();

    await state.reconcilePendingIssues([
      {
        path: "broken.md",
        actionType: SyncActionType.Upload,
        reason: "bad content",
        updatedAt: 1,
        localHash: "aa".repeat(32),
        consecutiveFailures: 5,
      },
    ], []);
    await state.reconcilePendingIssues([
      {
        path: "broken.md",
        actionType: SyncActionType.Upload,
        reason: "bad content",
        updatedAt: 2,
        localHash: "bb".repeat(32),
        consecutiveFailures: 1,
      },
    ], []);

    expect(state.pendingIssues).toEqual([
      {
        path: "broken.md",
        actionType: SyncActionType.Upload,
        reason: "bad content",
        updatedAt: 2,
        localHash: "bb".repeat(32),
        consecutiveFailures: 1,
      },
    ]);
  });

  it("keeps the last real failure time across network breaker deferral rounds", async () => {
    const { state } = makeState();

    await state.reconcilePendingIssues([
      {
        path: "plugin.main.js",
        actionType: SyncActionType.Upload,
        reason: "network",
        issueCode: "transfer-network",
        updatedAt: 1000,
        localHash: "aa".repeat(32),
        remoteETag: "etag-1",
        consecutiveFailures: 3,
      },
    ], []);
    await state.reconcilePendingIssues([
      {
        path: "plugin.main.js",
        actionType: SyncActionType.RetryLater,
        reason: "deferral round",
        issueCode: "transfer-network",
        updatedAt: 2000,
        localHash: "aa".repeat(32),
        remoteETag: "etag-1",
        consecutiveFailures: 1,
      },
    ], []);

    expect(state.pendingIssues).toEqual([
      {
        path: "plugin.main.js",
        actionType: SyncActionType.RetryLater,
        reason: "deferral round",
        issueCode: "transfer-network",
        updatedAt: 1000,
        localHash: "aa".repeat(32),
        remoteETag: "etag-1",
        consecutiveFailures: 4,
      },
    ]);
  });

  it("does not count stable user-decision deferrals as transfer failures", async () => {
    const { state } = makeState();
    const issue = {
      path: "old.md",
      actionType: SyncActionType.FolderDeferred,
      reason: "needs a decision",
      updatedAt: 1,
    };

    await state.reconcilePendingIssues([issue], []);
    await state.reconcilePendingIssues([{ ...issue, updatedAt: 2 }], []);

    expect(state.pendingIssues).toEqual([{
      ...issue,
      updatedAt: 2,
    }]);
  });

  it("loads persisted sync history after a plugin restart", async () => {
    const savedEntry = {
      id: "saved",
      mode: "auto" as const,
      status: "partial" as const,
      startedAt: 1,
      endedAt: 2,
      uploaded: 1,
      downloaded: 0,
      deleted: 0,
      conflicts: 0,
      skipped: 0,
      errors: 1,
      message: "partial",
      files: [{ path: "failed.md", status: "error" as const }],
    };
    const saveData = vi.fn().mockResolvedValue(undefined);
    const plugin: PluginDataStore = {
      loadData: vi.fn().mockResolvedValue({ "easy-sync-history": [savedEntry] }),
      updatePluginData: vi.fn().mockImplementation(
        async (mutator) => { const d = (await plugin.loadData()) ?? {}; mutator(d); await saveData(d); },
      ),
      manifest: { id: "easy-sync", dir: ".obsidian/plugins/easy-sync" },
      app: {
        vault: {
          adapter: {
            read: vi.fn().mockRejectedValue(new Error("missing")),
          },
        },
      },
    };
    const state = new StateManager(plugin);

    await state.load();

    expect(state.syncHistory).toEqual([savedEntry]);
  });
});

describe("StateManager reset generation contract", () => {
  it("reset clears the generation with the rest of the local sync records", async () => {
    const { state, saveData } = makeState();
    await state.load();

    // Simulate existing state: generation 7
    for (let i = 0; i < 7; i++) {
      await state.incrementRemoteGeneration();
    }
    expect(state.remoteGeneration).toBe(7);

    // Reset returns the device to an unclassified local state.
    await state.reset();
    expect(state.remoteGeneration).toBe(0);

    // Repeating the idempotent cleanup stays fresh.
    await state.reset();
    expect(state.remoteGeneration).toBe(0);
  });

  it("starts at zero on fresh install", () => {
    const { state } = makeState();
    expect(state.remoteGeneration).toBe(0);
  });
});

describe("local-only copy records (仅接收片②)", () => {
  const entry = {
    version: 1 as const,
    path: "note.md",
    copyPath: "note（副本 2026-10-11 2345）.md",
    kind: "edited" as const,
    recordedAt: 1,
  };

  it("round-trips the new record family through plugin data", async () => {
    const { state, plugin, saveData } = makeState();
    vi.mocked(plugin.loadData).mockResolvedValue({
      "easy-sync-local-only-copies": {
        schemaVersion: 1,
        kind: "local-only-copies",
        entries: [entry],
      },
    });
    await state.load();
    expect(state.localOnlyCopyEntries).toEqual([entry]);

    saveData.mockClear();
    await state.upsertLocalOnlyCopies([
      {
        ...entry,
        copyPath: "note（副本 2026-10-12 0830）.md",
        recordedAt: 2,
      },
    ]);
    expect(state.localOnlyCopyEntries.map((item) => item.copyPath)).toEqual([
      "note（副本 2026-10-11 2345）.md",
      "note（副本 2026-10-12 0830）.md",
    ]);
    expect(saveData).toHaveBeenCalledWith(expect.objectContaining({
      "easy-sync-local-only-copies": {
        schemaVersion: 1,
        kind: "local-only-copies",
        entries: [
          entry,
          {
            ...entry,
            copyPath: "note（副本 2026-10-12 0830）.md",
            recordedAt: 2,
          },
        ],
        // 片④ 起同一个键还承载"本机新建"类条目。
        created: [],
      },
    }));
  });

  it("degrades corrupt records to an empty list instead of failing the load", async () => {
    for (const corrupt of [
      "nope",
      { schemaVersion: 7, kind: "local-only-copies", entries: [entry] },
      { schemaVersion: 1, kind: "something-else", entries: [entry] },
      { schemaVersion: 1, kind: "local-only-copies", entries: [{ path: "x" }] },
      { schemaVersion: 1, kind: "local-only-copies", entries: "nope" },
      [entry],
      null,
    ]) {
      const { plugin, state } = makeState();
      vi.mocked(plugin.loadData).mockResolvedValue({
        "easy-sync-local-only-copies": corrupt,
      });
      await state.load();
      expect(state.localOnlyCopyEntries).toEqual([]);
    }
  });
});

describe("local-only created entries (仅接收片④)", () => {
  const copy = {
    version: 1 as const,
    path: "note.md",
    copyPath: "note（副本 2026-10-11 2345）.md",
    kind: "edited" as const,
    recordedAt: 1,
  };

  it("reconciles and retires the family through plugin data", async () => {
    const { state, plugin, saveData } = makeState();
    vi.mocked(plugin.loadData).mockResolvedValue({
      "easy-sync-local-only-copies": {
        schemaVersion: 1,
        kind: "local-only-copies",
        entries: [copy],
        created: [{ version: 1, path: "stale.md", recordedAt: 1 }],
      },
    });
    await state.load();
    expect(state.localOnlyCopyEntries).toEqual([copy]);
    expect(state.localOnlyCreatedEntries).toEqual([
      { version: 1, path: "stale.md", recordedAt: 1 },
    ]);

    saveData.mockClear();
    await state.reconcileLocalOnlyEntries(
      new Set([copy.copyPath, "new-note.md"]),
      42,
    );
    expect(state.localOnlyCopyEntries).toEqual([copy]);
    expect(state.localOnlyCreatedEntries).toEqual([
      { version: 1, path: "new-note.md", recordedAt: 42 },
    ]);
    expect(saveData).toHaveBeenCalledWith(expect.objectContaining({
      "easy-sync-local-only-copies": {
        schemaVersion: 1,
        kind: "local-only-copies",
        entries: [copy],
        created: [{ version: 1, path: "new-note.md", recordedAt: 42 }],
      },
    }));

    // 同一事实再核一次不重写（时间戳保留、无多余写入）。
    saveData.mockClear();
    await state.reconcileLocalOnlyEntries(
      new Set([copy.copyPath, "new-note.md"]),
      99,
    );
    expect(state.localOnlyCreatedEntries).toEqual([
      { version: 1, path: "new-note.md", recordedAt: 42 },
    ]);
    expect(saveData).not.toHaveBeenCalled();

    // 上传成功：条目与记录一起退场。
    await state.retireLocalOnlyEntries({
      paths: ["new-note.md"],
      copyPaths: [copy.copyPath],
    });
    expect(state.localOnlyCopyEntries).toEqual([]);
    expect(state.localOnlyCreatedEntries).toEqual([]);
  });

  it("degrades a corrupt created array instead of failing the load", async () => {
    for (const created of [
      "nope",
      [{ path: "x" }],
      [null, { version: 2, path: "x", recordedAt: 1 }],
    ]) {
      const { plugin, state } = makeState();
      vi.mocked(plugin.loadData).mockResolvedValue({
        "easy-sync-local-only-copies": {
          schemaVersion: 1,
          kind: "local-only-copies",
          entries: [],
          created,
        },
      });
      await state.load();
      expect(state.localOnlyCreatedEntries).toEqual([]);
    }
  });
});

describe("local-only ignore memory (仅接收片⑤)", () => {
  const copyPath = "notes/note（副本 2026-10-11 2345）.md";

  it("round-trips the ignore memory and survives a reload", async () => {
    const { state, plugin, saveData } = makeState();
    vi.mocked(plugin.loadData).mockResolvedValue({});
    await state.load();
    expect(state.localOnlyIgnoreMemory).toEqual({
      schemaVersion: 1,
      kind: "local-only-ignore-memory",
      ignoredPaths: [],
    });

    saveData.mockClear();
    await state.ignoreLocalOnlyPath(copyPath);
    expect(state.localOnlyIgnoreMemory.ignoredPaths).toEqual([copyPath]);
    expect(saveData).toHaveBeenCalledWith(expect.objectContaining({
      "easy-sync-local-only-ignore-memory": {
        schemaVersion: 1,
        kind: "local-only-ignore-memory",
        ignoredPaths: [copyPath],
      },
    }));

    // 跨重启：同一份 plugin data 再载入仍然忽略（持久化路径断言）。
    const persisted = vi.mocked(saveData).mock.calls.at(-1)?.[0] as
      Record<string, unknown>;
    const restarted = makeState();
    vi.mocked(restarted.plugin.loadData).mockResolvedValue(persisted);
    await restarted.state.load();
    expect(restarted.state.localOnlyIgnoreMemory.ignoredPaths)
      .toEqual([copyPath]);

    // 移除 API（本片不接界面）。
    await restarted.state.clearLocalOnlyIgnorePath(copyPath);
    expect(restarted.state.localOnlyIgnoreMemory.ignoredPaths).toEqual([]);
  });

  it("ignores a whole batch in one write, canonically (件② 批量行)", async () => {
    const { state, plugin, saveData } = makeState();
    vi.mocked(plugin.loadData).mockResolvedValue({});
    await state.load();

    // 空清单＝零写入（不产生无变化提交）。
    saveData.mockClear();
    await state.ignoreLocalOnlyPaths([]);
    expect(saveData).not.toHaveBeenCalled();

    await state.ignoreLocalOnlyPaths([
      " notes/b.md ",
      "notes/a.md",
      "notes/a.md",
    ]);
    // 一批只落一次盘；键＝行代表的上传目标路径（与逐条同一把键，规范化去重）。
    expect(saveData).toHaveBeenCalledTimes(1);
    expect(state.localOnlyIgnoreMemory.ignoredPaths).toEqual([
      "notes/a.md",
      "notes/b.md",
    ]);

    // 重复整批：没有任何新忽略项时不产生第二次写入。
    saveData.mockClear();
    await state.ignoreLocalOnlyPaths(["notes/a.md", "notes/b.md"]);
    expect(saveData).not.toHaveBeenCalled();
  });

  it("clears the whole ignore memory in one write (件③ 反转入口)", async () => {
    const { state, plugin, saveData } = makeState();
    vi.mocked(plugin.loadData).mockResolvedValue({});
    await state.load();
    await state.ignoreLocalOnlyPaths(["notes/a.md", "notes/b.md"]);
    expect(state.localOnlyIgnoreMemory.ignoredPaths).toHaveLength(2);

    saveData.mockClear();
    await state.clearAllLocalOnlyIgnorePaths();
    expect(saveData).toHaveBeenCalledTimes(1);
    expect(state.localOnlyIgnoreMemory.ignoredPaths).toEqual([]);

    // 已经空的记忆：不产生无变化写入（重复点按钮不会反复落盘）。
    saveData.mockClear();
    await state.clearAllLocalOnlyIgnorePaths();
    expect(saveData).not.toHaveBeenCalled();
  });

  it("degrades a corrupt ignore memory to reminding about everything again", async () => {
    for (const corrupt of [
      "nope",
      {
        schemaVersion: 1,
        kind: "local-only-ignore-memory",
        ignoredPaths: ["b.md", "a.md"],
      },
      {
        schemaVersion: 9,
        kind: "local-only-ignore-memory",
        ignoredPaths: [],
      },
      {
        schemaVersion: 1,
        kind: "local-only-ignore-memory",
        ignoredPaths: "nope",
      },
    ]) {
      const { state, plugin } = makeState();
      vi.mocked(plugin.loadData).mockResolvedValue({
        "easy-sync-local-only-ignore-memory": corrupt,
      });
      await state.load();
      expect(state.localOnlyIgnoreMemory).toEqual({
        schemaVersion: 1,
        kind: "local-only-ignore-memory",
        ignoredPaths: [],
      });
    }
  });
});

describe("cloud deletion ledger (文件版本找回刀一之二)", () => {
  const KEY = "easy-sync-deletion-ledger";
  const entry = {
    remoteId: "item-1",
    path: "notes/deleted.md",
    deletedAt: 1_700_000_000_000,
    kind: "file" as const,
  };

  function ledgerData(entries: Array<Record<string, unknown>>) {
    return {
      [KEY]: {
        schemaVersion: 1,
        kind: "easy-sync-deletion-ledger",
        entries,
      },
    };
  }

  it("round-trips the record family through the append-only sidecar", async () => {
    const { state, plugin, saveData } = makeState();
    vi.mocked(plugin.loadData).mockResolvedValue(ledgerData([entry]));
    await state.load();
    expect(state.deletionLedgerEntries).toEqual([entry]);

    saveData.mockClear();
    await state.recordCloudDeletion({
      remoteId: "item-2",
      path: "notes/folder",
      deletedAt: 2,
      kind: "folder",
    });
    const appended = {
      remoteId: "item-2",
      path: "notes/folder",
      deletedAt: 2,
      kind: "folder",
    };
    expect(state.deletionLedgerEntries).toEqual([entry, appended]);
    expect(saveData).not.toHaveBeenCalled();

    // 同 id 重放＝更新，不重复。
    await state.recordCloudDeletion({
      remoteId: "item-2",
      path: "notes/renamed",
      deletedAt: 3,
      kind: "folder",
    });
    expect(state.deletionLedgerEntries).toEqual([
      entry,
      { remoteId: "item-2", path: "notes/renamed", deletedAt: 3, kind: "folder" },
    ]);
    expect(saveData).not.toHaveBeenCalled();
  });

  it("skips the durable write when a replayed deletion changes nothing", async () => {
    const { state, plugin, writeRemoteState } = makeState();
    vi.mocked(plugin.loadData).mockResolvedValue(ledgerData([entry]));
    await state.load();

    writeRemoteState.mockClear();
    await state.recordCloudDeletion(entry);
    expect(writeRemoteState).not.toHaveBeenCalled();
  });

  it("clears the record family with the rest of the local sync records on reset", async () => {
    const { state, plugin } = makeState();
    vi.mocked(plugin.loadData).mockResolvedValue(ledgerData([entry]));
    await state.load();
    expect(state.deletionLedgerEntries).toEqual([entry]);

    // 记录族随「重置同步状态」清空（留档夹是用户内容，不在此列）。
    await state.reset();
    expect(state.deletionLedgerEntries).toEqual([]);
  });

  it("degrades a corrupt record family to an empty list instead of failing the load", async () => {
    for (const corrupt of [
      "nope",
      ledgerData([{ path: "x" }]),
      {
        schemaVersion: 7,
        kind: "easy-sync-deletion-ledger",
        entries: [entry],
      },
      {
        schemaVersion: 1,
        kind: "local-only-copies",
        entries: [entry],
      },
      {
        schemaVersion: 1,
        kind: "easy-sync-deletion-ledger",
        entries: "nope",
      },
      [entry],
      null,
    ]) {
      const { state, plugin } = makeState();
      vi.mocked(plugin.loadData).mockResolvedValue({ [KEY]: corrupt });
      await state.load();
      expect(state.deletionLedgerEntries).toEqual([]);
    }
  });
});

describe("deletion ledger 30-day prune in the healthy round", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const PLUGIN_DIR = ".obsidian/plugins/easy-sync";
  const ARCHIVE_ROOT = `${PLUGIN_DIR}/archive`;

  type AdapterSpies = {
    exists: ReturnType<typeof vi.fn>;
    list: ReturnType<typeof vi.fn>;
    rmdir: ReturnType<typeof vi.fn>;
  };

  function adapterSpies(plugin: PluginDataStore): AdapterSpies {
    return plugin.app.vault.adapter as unknown as AdapterSpies;
  }

  function ledgerEntry(remoteId: string, deletedAt: number) {
    return { remoteId, path: `${remoteId}.md`, deletedAt, kind: "file" as const };
  }

  function archiveListing(folders: string[], plugin: PluginDataStore): AdapterSpies {
    const adapter = adapterSpies(plugin);
    adapter.exists.mockImplementation(async (target: string) =>
      target === ARCHIVE_ROOT);
    adapter.list.mockImplementation(async (target: string) =>
      target === ARCHIVE_ROOT
        ? { files: [], folders: folders.map((name) => `${ARCHIVE_ROOT}/${name}`) }
        : { files: [], folders: [] });
    return adapter;
  }

  /** File-backed adapter for the append-only sidecar: exists/read/write/
   *  remove/rename operate on one map, so tests can assert what the log
   *  actually contains and how many bytes each append costs. With
   *  `refuseOverwriteRename`, rename models Windows desktop Obsidian, which
   *  rejects an existing destination ("Destination file already exists!")
   *  instead of overwriting it. */
  function ledgerState(
    options: { refuseOverwriteRename?: boolean } = {},
  ) {
    const base = makeState();
    const files = new Map<string, string>();
    const exists = vi.fn(async (target: string) => files.has(target));
    const read = vi.fn(async (target: string) => {
      const value = files.get(target);
      if (value === undefined) throw new Error(`missing ${target}`);
      return value;
    });
    const write = vi.fn(async (target: string, data: string) => {
      files.set(target, data);
    });
    const remove = vi.fn(async (target: string) => {
      files.delete(target);
    });
    const rename = vi.fn(async (from: string, to: string) => {
      const value = files.get(from);
      if (value === undefined) throw new Error(`missing ${from}`);
      if (options.refuseOverwriteRename && files.has(to)) {
        throw new Error("Destination file already exists!");
      }
      files.delete(from);
      files.set(to, value);
    });
    const list = vi.fn(async () => ({ files: [], folders: [] }));
    const rmdir = vi.fn(async () => undefined);
    // Mutate the live adapter the StateManager already holds (a spread copy
    // would leave the state under test on the old mocks and make append-path
    // assertions false-green).
    const adapter = base.plugin.app.vault.adapter as unknown as {
      exists: typeof exists;
      read: typeof read;
      write: typeof write;
      remove: typeof remove;
      rename: typeof rename;
      list: typeof list;
      rmdir: typeof rmdir;
      append?: (target: string, data: string) => Promise<void>;
    };
    adapter.exists = exists;
    adapter.read = read;
    adapter.write = write;
    adapter.remove = remove;
    adapter.rename = rename;
    adapter.list = list;
    adapter.rmdir = rmdir;
    return {
      ...base,
      files,
      adapter,
      ledgerPath: getEasySyncPaths(".obsidian").deletionLedgerFile,
    };
  }

  it("prunes expired records and expired archive folders, keeping the rest", async () => {
    const { state, plugin, saveData, files, ledgerPath } = ledgerState();
    const now = Date.now();
    const expiredRecord = ledgerEntry("expired", now - 31 * DAY);
    const freshRecord = ledgerEntry("fresh", now - 29 * DAY);
    vi.mocked(plugin.loadData).mockResolvedValue({
      "easy-sync-deletion-ledger": {
        schemaVersion: 1,
        kind: "easy-sync-deletion-ledger",
        entries: [expiredRecord, freshRecord],
      },
    });
    await state.load();

    // One-time migration: the legacy key is emptied in plugin data and the
    // sidecar holds every clue (the expired one included, until a compaction).
    expect(state.deletionLedgerEntries).toEqual([expiredRecord, freshRecord]);
    expect(files.get(ledgerPath)).toContain(expiredRecord.remoteId);
    expect(files.get(ledgerPath)).toContain(freshRecord.remoteId);
    expect(saveData).toHaveBeenCalledTimes(1);

    const expiredFolder = localArchiveStampV1(now - 31 * DAY);
    const freshFolder = localArchiveStampV1(now - 2 * DAY);
    const adapter = archiveListing(
      [expiredFolder, freshFolder, "manual-backup", "2024-13-01 0000"],
      plugin,
    );

    saveData.mockClear();
    await state.noteHealthySync();

    // 记录簿：窗口外的摘掉，窗口内的原样保留；低于压实阈值时不写盘。
    expect(state.deletionLedgerEntries).toEqual([freshRecord]);
    expect(saveData).not.toHaveBeenCalled();
    expect(files.get(ledgerPath)).toContain(expiredRecord.remoteId);
    // 留档夹：旧戳目录连同内容整目录删除；新戳与认不出的名字都不动。
    expect(adapter.rmdir).toHaveBeenCalledTimes(1);
    expect(adapter.rmdir).toHaveBeenCalledWith(
      `${ARCHIVE_ROOT}/${expiredFolder}`,
      true,
    );
    expect(adapter.rmdir).not.toHaveBeenCalledWith(
      `${ARCHIVE_ROOT}/${freshFolder}`,
      true,
    );
    expect(adapter.rmdir).not.toHaveBeenCalledWith(
      `${ARCHIVE_ROOT}/manual-backup`,
      true,
    );
    expect(adapter.rmdir).not.toHaveBeenCalledWith(
      `${ARCHIVE_ROOT}/2024-13-01 0000`,
      true,
    );
  });

  it("writes nothing when no record and no archive folder left the window", async () => {
    const { state, plugin, saveData, files, ledgerPath } = ledgerState();
    const now = Date.now();
    vi.mocked(plugin.loadData).mockResolvedValue({
      "easy-sync-deletion-ledger": {
        schemaVersion: 1,
        kind: "easy-sync-deletion-ledger",
        entries: [ledgerEntry("fresh", now - 1000)],
      },
    });
    await state.load();
    const adapter = archiveListing(
      [localArchiveStampV1(now - 2 * DAY)],
      plugin,
    );
    const sidecarAfterLoad = files.get(ledgerPath);

    saveData.mockClear();
    await state.noteHealthySync();

    expect(saveData).not.toHaveBeenCalled();
    expect(files.get(ledgerPath)).toBe(sidecarAfterLoad);
    expect(adapter.rmdir).not.toHaveBeenCalled();
  });

  it("never lets housekeeping failures escape the healthy round", async () => {
    const { state, plugin, saveData, files, ledgerPath, adapter } =
      ledgerState();
    const now = Date.now();
    vi.mocked(plugin.loadData).mockResolvedValue({
      "easy-sync-deletion-ledger": {
        schemaVersion: 1,
        kind: "easy-sync-deletion-ledger",
        entries: [ledgerEntry("expired", now - 31 * DAY)],
      },
    });
    await state.load();
    saveData.mockClear();
    const sidecarAfterLoad = files.get(ledgerPath);
    adapter.exists.mockRejectedValue(new Error("adapter broken"));
    adapter.list.mockRejectedValue(new Error("adapter broken"));

    // 留档夹一步失败不上抛，也不挡住记录簿在内存里的摘除。
    await expect(state.noteHealthySync()).resolves.toBeUndefined();
    expect(state.deletionLedgerEntries).toEqual([]);
    expect(saveData).not.toHaveBeenCalled();
    // 低于压实阈值：日志保持原样，内存只在读面过滤。
    expect(files.get(ledgerPath)).toBe(sidecarAfterLoad);
  });

  it("appends one line per delete and never rewrites plugin data", async () => {
    const { state, saveData, files, ledgerPath } = ledgerState();
    const now = Date.now();

    await state.recordCloudDeletion(ledgerEntry("one", now));
    await state.recordCloudDeletion(ledgerEntry("two", now));

    expect(state.deletionLedgerEntries.map((entry) => entry.remoteId)).toEqual([
      "one",
      "two",
    ]);
    const log = files.get(ledgerPath) ?? "";
    expect(log.trim().split("\n")).toHaveLength(3);
    expect(log.startsWith("{\"schemaVersion\":1")).toBe(true);
    expect(saveData).not.toHaveBeenCalled();
  });

  it("compacts the log when dead lines cross the threshold", async () => {
    const { state, plugin, saveData, files, ledgerPath } = ledgerState({
      refuseOverwriteRename: true,
    });
    const now = Date.now();
    const expired = Array.from({ length: 1_000 }, (_, index) =>
      ledgerEntry(`expired-${index}`, now - 31 * DAY));
    const fresh = ledgerEntry("fresh", now - DAY);
    vi.mocked(plugin.loadData).mockResolvedValue({
      "easy-sync-deletion-ledger": {
        schemaVersion: 1,
        kind: "easy-sync-deletion-ledger",
        entries: [...expired, fresh],
      },
    });
    await state.load();
    expect(files.get(ledgerPath)!.trim().split("\n")).toHaveLength(1_002);
    saveData.mockClear();

    await state.noteHealthySync();

    expect(state.deletionLedgerEntries).toEqual([fresh]);
    const lines = files.get(ledgerPath)!.trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("fresh");
    expect(files.get(ledgerPath)).toBe(serializeDeletionLedgerLogV1({
      schemaVersion: 1,
      kind: "easy-sync-deletion-ledger",
      entries: [fresh],
    }));
    expect(files.has(`${ledgerPath}.next`)).toBe(false);
    expect(saveData).not.toHaveBeenCalled();
  });

  it("keeps the old ledger when the overwrite-refusal fallback write fails", async () => {
    const { state, plugin, files, ledgerPath, adapter } = ledgerState({
      refuseOverwriteRename: true,
    });
    const warn = vi.fn();
    plugin.diag = { warn, log: vi.fn() };
    const now = Date.now();
    const dead = Array.from({ length: 201 }, (_, index) =>
      ledgerEntry(`fallback-dead-${index}`, now - 31 * DAY));
    files.set(ledgerPath, serializeDeletionLedgerLogV1({
      schemaVersion: 1,
      kind: "easy-sync-deletion-ledger",
      entries: dead,
    }));
    const before = files.get(ledgerPath);
    const fallbackWrites: string[] = [];
    adapter.write.mockImplementation(async (target: string, data: string) => {
      if (target === ledgerPath) {
        fallbackWrites.push(data);
        throw new Error("disk full");
      }
      files.set(target, data);
    });

    await state.noteHealthySync();

    // The fallback really tried to land the staged bytes, never overwrote the
    // old ledger, and the prune still sees the original rename refusal.
    expect(fallbackWrites).toHaveLength(1);
    expect(fallbackWrites[0]).toBe(files.get(`${ledgerPath}.next`));
    expect(files.get(ledgerPath)).toBe(before);
    expect(files.has(`${ledgerPath}.next`)).toBe(true);
    expect(state.deletionLedgerEntries).toHaveLength(dead.length);
    expect(warn).toHaveBeenCalledWith(
      "state",
      "deletion ledger prune failed",
      "Destination file already exists!",
    );
  });

  it("recovers the complete .next snapshot after a fallback overwrite tears the main log", async () => {
    const { state, plugin, files, ledgerPath, adapter } = ledgerState({
      refuseOverwriteRename: true,
    });
    const warn = vi.fn();
    plugin.diag = { warn, log: vi.fn() };
    const now = Date.now();
    const dead = Array.from({ length: 200 }, (_, index) =>
      ledgerEntry(`torn-dead-${index}`, now - 31 * DAY));
    const fresh = [
      ledgerEntry("torn-fresh-a", now - 2 * DAY),
      ledgerEntry("torn-fresh-b", now - DAY),
    ];
    files.set(ledgerPath, serializeDeletionLedgerLogV1({
      schemaVersion: 1,
      kind: "easy-sync-deletion-ledger",
      entries: [...dead, ...fresh],
    }));
    const nextPath = `${ledgerPath}.next`;
    adapter.write.mockImplementation(async (target: string, data: string) => {
      if (target === ledgerPath) {
        // Simulate a disk-full fallback overwrite: only a prefix lands.
        files.set(target, data.slice(0, 12));
        throw new Error("disk full");
      }
      files.set(target, data);
    });

    await state.noteHealthySync();

    // The main log is torn and holds no complete entry; the staged snapshot
    // is still the complete durable copy.
    expect(files.get(ledgerPath)).toHaveLength(12);
    expect(files.has(nextPath)).toBe(true);
    expect(parseDeletionLedgerLogV1(files.get(ledgerPath)!).entries).toEqual([]);

    const reopened = new StateManager(plugin);
    await reopened.load();
    await reopened.ensureDeletionLedgerLoaded();
    expect(reopened.deletionLedgerEntries.map((entry) => entry.remoteId).sort())
      .toEqual(["torn-fresh-a", "torn-fresh-b"]);
  });

  it("merges a stale .next snapshot without rolling back newer main-log records", async () => {
    const { state, files, ledgerPath } = ledgerState();
    const now = Date.now();
    const nextPath = `${ledgerPath}.next`;
    files.set(ledgerPath, serializeDeletionLedgerLogV1({
      schemaVersion: 1,
      kind: "easy-sync-deletion-ledger",
      entries: [
        ledgerEntry("shared", now - DAY),
        ledgerEntry("main-only", now - DAY),
      ],
    }));
    files.set(nextPath, serializeDeletionLedgerLogV1({
      schemaVersion: 1,
      kind: "easy-sync-deletion-ledger",
      entries: [
        ledgerEntry("shared", now - 3 * DAY),
        ledgerEntry("next-only", now - 2 * DAY),
      ],
    }));

    await state.ensureDeletionLedgerLoaded();

    const entries = state.deletionLedgerEntries;
    expect(entries.map((entry) => entry.remoteId).sort()).toEqual([
      "main-only",
      "next-only",
      "shared",
    ]);
    expect(entries.find((entry) => entry.remoteId === "shared")!.deletedAt)
      .toBe(now - DAY);
  });

  it("ignores a torn or malformed .next snapshot and keeps the main log", async () => {
    const { state, files, ledgerPath } = ledgerState();
    const now = Date.now();
    files.set(ledgerPath, serializeDeletionLedgerLogV1({
      schemaVersion: 1,
      kind: "easy-sync-deletion-ledger",
      entries: [ledgerEntry("kept", now - DAY)],
    }));
    files.set(
      `${ledgerPath}.next`,
      `${deletionLedgerLogHeaderLineV1()}\nnot-json\n`,
    );

    await state.ensureDeletionLedgerLoaded();

    expect(state.deletionLedgerEntries.map((entry) => entry.remoteId))
      .toEqual(["kept"]);
  });

  it("merges the legacy key into an existing sidecar without losing the newer record", async () => {
    const { state, plugin, files, ledgerPath, saveData } = ledgerState({
      refuseOverwriteRename: true,
    });
    const now = Date.now();
    files.set(ledgerPath, serializeDeletionLedgerLogV1({
      schemaVersion: 1,
      kind: "easy-sync-deletion-ledger",
      entries: [ledgerEntry("shared", now - DAY)],
    }));
    vi.mocked(plugin.loadData).mockResolvedValue({
      "easy-sync-deletion-ledger": {
        schemaVersion: 1,
        kind: "easy-sync-deletion-ledger",
        entries: [
          ledgerEntry("shared", now - 2 * DAY),
          ledgerEntry("legacy-only", now - DAY),
        ],
      },
    });

    await state.load();

    const parsed = parseDeletionLedgerLogV1(files.get(ledgerPath)!);
    expect(parsed.entries.map((entry) => entry.remoteId).sort()).toEqual([
      "legacy-only",
      "shared",
    ]);
    // 同 id 保留 sidecar 较新的 deletedAt；迁移后旧键清空。
    expect(parsed.entries.find((entry) => entry.remoteId === "shared")!.deletedAt)
      .toBe(now - DAY);
    expect(files.has(`${ledgerPath}.next`)).toBe(false);
    expect(saveData).toHaveBeenCalledWith(expect.objectContaining({
      "easy-sync-deletion-ledger": expect.objectContaining({ entries: [] }),
    }));
  });

  it("keeps bulk-delete append cost linear in new entries", async () => {
    const { state, files, ledgerPath, adapter } = ledgerState();
    let appendedBytes = 0;
    const append = vi.fn(async (target: string, data: string) => {
      appendedBytes += data.length;
      files.set(target, `${files.get(target) ?? ""}${data}`);
    });
    (adapter as unknown as { append: typeof append }).append = append;
    const now = Date.now();

    const waves = 157;
    const perWave = 64;
    for (let wave = 0; wave < waves; wave += 1) {
      const entries = Array.from({ length: perWave }, (_, index) =>
        ledgerEntry(`bulk-${wave}-${index}`, now));
      await state.recordCloudDeletions(entries);
    }

    const entries = waves * perWave;
    expect(state.deletionLedgerEntries).toHaveLength(entries);
    // Every wave is one append carrying only its new lines (the first one also
    // creates the header); no growing snapshot rewrite and no separate header
    // write that a concurrent writer could truncate.
    expect(append).toHaveBeenCalledTimes(waves);
    expect(adapter.write).not.toHaveBeenCalled();
    expect(appendedBytes).toBeLessThan(entries * 140);
    expect(appendedBytes).toBeGreaterThan(entries * 80);
    expect(files.get(ledgerPath)!.trim().split("\n")).toHaveLength(entries + 1);
  });

  it("blocks writes for the session when the sidecar exists but cannot be read", async () => {
    const { state, plugin, adapter } = ledgerState();
    const warn = vi.fn();
    plugin.diag = { warn, log: vi.fn() };
    adapter.exists.mockResolvedValue(true);
    adapter.read.mockRejectedValue(new Error("permission denied"));

    await expect(
      state.recordCloudDeletion(ledgerEntry("blocked", Date.now())),
    ).rejects.toThrow("blocked");
    expect(state.deletionLedgerEntries).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      "state",
      expect.stringContaining("writes are blocked"),
      expect.anything(),
    );
  });

  it("serializes two first-time appends and keeps both clues", async () => {
    const { state, files, ledgerPath, adapter } = ledgerState();
    const append = vi.fn(async (target: string, data: string) => {
      files.set(target, `${files.get(target) ?? ""}${data}`);
    });
    (adapter as unknown as { append: typeof append }).append = append;
    const now = Date.now();

    await Promise.all([
      state.recordCloudDeletion(ledgerEntry("a", now)),
      state.recordCloudDeletion(ledgerEntry("b", now)),
    ]);

    const lines = files.get(ledgerPath)!.trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("\"schemaVersion\":1");
    expect(state.deletionLedgerEntries.map((entry) => entry.remoteId).sort())
      .toEqual(["a", "b"]);
  });

  it("starts a new line after a torn tail instead of merging the next entry", async () => {
    const { state, files, ledgerPath } = ledgerState();
    files.set(
      ledgerPath,
      `${deletionLedgerLogHeaderLineV1()}\n{"remoteId":"torn"`,
    );

    await state.recordCloudDeletion(ledgerEntry("fresh", Date.now()));

    const parsed = parseDeletionLedgerLogV1(files.get(ledgerPath)!);
    expect(parsed.entries.map((entry) => entry.remoteId)).toEqual(["fresh"]);
    expect(files.get(ledgerPath)!.endsWith("\n")).toBe(true);
  });

  it("starts a new line after an append failure that tore the tail", async () => {
    const { state, files, ledgerPath, adapter } = ledgerState();
    const now = Date.now();
    const append = vi.fn(async (target: string, data: string) => {
      const existing = files.get(target) ?? "";
      // Persist only a prefix of the batch, then fail like a full disk.
      files.set(target, `${existing}${data.slice(0, 24)}`);
      throw new Error("disk full");
    });
    (adapter as unknown as { append: typeof append }).append = append;

    await expect(state.recordCloudDeletion(ledgerEntry("lost", now)))
      .rejects.toThrow("disk full");
    expect(state.deletionLedgerEntries).toEqual([]);

    append.mockImplementation(async (target: string, data: string) => {
      files.set(target, `${files.get(target) ?? ""}${data}`);
    });
    await state.recordCloudDeletion(ledgerEntry("fresh", now));

    const parsed = parseDeletionLedgerLogV1(files.get(ledgerPath)!);
    expect(parsed.entries.map((entry) => entry.remoteId)).toEqual(["fresh"]);
  });

  it("keeps memory unchanged when the append fails", async () => {
    const { state, adapter } = ledgerState();
    adapter.append = vi.fn(async () => {
      throw new Error("disk full");
    }) as never;

    await expect(
      state.recordCloudDeletion(ledgerEntry("lost", Date.now())),
    ).rejects.toThrow("disk full");
    expect(state.deletionLedgerEntries).toEqual([]);
  });

  it("fails the fallback append instead of overwriting an unreadable log", async () => {
    const { state, files, ledgerPath, adapter } = ledgerState();
    const family = {
      schemaVersion: 1 as const,
      kind: "easy-sync-deletion-ledger" as const,
      entries: [ledgerEntry("kept", Date.now())],
    };
    files.set(ledgerPath, serializeDeletionLedgerLogV1(family));
    await state.ensureDeletionLedgerLoaded();
    const before = files.get(ledgerPath);
    adapter.read.mockRejectedValue(new Error("locked"));

    await expect(
      state.recordCloudDeletion(ledgerEntry("new", Date.now())),
    ).rejects.toThrow("locked");
    expect(files.get(ledgerPath)).toBe(before);
  });

  it("does not publish a lazy-load result that finished after a newer load()", async () => {
    const { state, plugin, files, ledgerPath, adapter } = ledgerState();
    files.set(ledgerPath, serializeDeletionLedgerLogV1({
      schemaVersion: 1,
      kind: "easy-sync-deletion-ledger",
      entries: [ledgerEntry("stale", Date.now())],
    }));
    let release: (() => void) | undefined;
    const originalRead = adapter.read.getMockImplementation()!;
    adapter.read.mockImplementation(async (target: string) => {
      if (target !== ledgerPath) return originalRead(target);
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return files.get(ledgerPath)!;
    });
    vi.mocked(plugin.loadData).mockResolvedValue({});

    const pending = state.ensureDeletionLedgerLoaded();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await state.load();
    release!();
    await pending;

    expect(state.deletionLedgerEntries).toEqual([]);
  });

  it("deletes the sidecar on reset", async () => {
    const { state, files, ledgerPath } = ledgerState();
    files.set(ledgerPath, serializeDeletionLedgerLogV1({
      schemaVersion: 1,
      kind: "easy-sync-deletion-ledger",
      entries: [ledgerEntry("reset-me", Date.now())],
    }));
    await state.load();
    expect(files.has(ledgerPath)).toBe(true);

    await state.reset();

    expect(files.has(ledgerPath)).toBe(false);
    expect(state.deletionLedgerEntries).toEqual([]);
  });

  it("removes the .next checkpoint when compaction fails", async () => {
    const { state, plugin, files, ledgerPath, adapter } = ledgerState();
    const warn = vi.fn();
    plugin.diag = { warn, log: vi.fn() };
    const now = Date.now();
    const expired = Array.from({ length: 1_001 }, (_, index) =>
      ledgerEntry(`dead-${index}`, now - 31 * DAY));
    vi.mocked(plugin.loadData).mockResolvedValue({
      "easy-sync-deletion-ledger": {
        schemaVersion: 1,
        kind: "easy-sync-deletion-ledger",
        entries: expired,
      },
    });
    await state.load();
    const before = files.get(ledgerPath);
    adapter.write.mockImplementation(async (target: string, data: string) => {
      if (target.endsWith(".next")) {
        files.set(target, data.slice(0, 10));
        throw new Error("disk full");
      }
      files.set(target, data);
    });

    await state.noteHealthySync();

    expect(files.has(`${ledgerPath}.next`)).toBe(false);
    expect(files.get(ledgerPath)).toBe(before);
    expect(state.deletionLedgerEntries).toHaveLength(expired.length);
    // Compaction rethrows to the prune, which only warns; the healthy round ends.
    expect(warn).toHaveBeenCalledWith(
      "state",
      "deletion ledger prune failed",
      expect.anything(),
    );
  });

  it("compacts on dead lines even when the expired count is below its threshold", async () => {
    const { state, files, ledgerPath } = ledgerState({
      refuseOverwriteRename: true,
    });
    const now = Date.now();
    const dead = Array.from({ length: 201 }, (_, index) =>
      ledgerEntry(`dead-only-${index}`, now - 31 * DAY));
    files.set(ledgerPath, serializeDeletionLedgerLogV1({
      schemaVersion: 1,
      kind: "easy-sync-deletion-ledger",
      entries: dead,
    }));

    await state.noteHealthySync();

    expect(state.deletionLedgerEntries).toEqual([]);
    expect(files.get(ledgerPath)!.trim().split("\n")).toHaveLength(1);
  });

  it("shares one lazy load between concurrent readers", async () => {
    const { state, files, ledgerPath, adapter } = ledgerState();
    files.set(ledgerPath, serializeDeletionLedgerLogV1({
      schemaVersion: 1,
      kind: "easy-sync-deletion-ledger",
      entries: [ledgerEntry("shared-load", Date.now())],
    }));

    await Promise.all([
      state.ensureDeletionLedgerLoaded(),
      state.ensureDeletionLedgerLoaded(),
    ]);

    expect(adapter.read.mock.calls.filter(([target]) => target === ledgerPath))
      .toHaveLength(1);
    expect(state.deletionLedgerEntries).toHaveLength(1);
  });

  it("retains the legacy key when migration fails and retries on the next load", async () => {
    const { state, plugin, files, ledgerPath, adapter } = ledgerState();
    vi.mocked(plugin.loadData).mockResolvedValue({
      "easy-sync-deletion-ledger": {
        schemaVersion: 1,
        kind: "easy-sync-deletion-ledger",
        entries: [ledgerEntry("legacy-retry", Date.now())],
      },
    });
    const write = adapter.write.getMockImplementation()!;
    adapter.write.mockImplementation(async (target: string, data: string) => {
      if (target.endsWith(".next")) throw new Error("disk full");
      await write(target, data);
    });

    await state.load();
    expect(files.has(ledgerPath)).toBe(false);
    expect(files.has(`${ledgerPath}.next`)).toBe(false);
    // The recovery list still sees the legacy clue for this session.
    expect(state.deletionLedgerEntries.map((entry) => entry.remoteId))
      .toEqual(["legacy-retry"]);

    adapter.write.mockImplementation(write);
    await state.load();
    expect(files.has(ledgerPath)).toBe(true);
    expect(parseDeletionLedgerLogV1(files.get(ledgerPath)!).entries)
      .toHaveLength(1);
  });
});

describe("device-local local delete decisions", () => {
  it("merges a re-confirmation, settles one path and keeps the other hash byte-identical", async () => {
    const { state } = makeState();
    await state.load();
    const firstHash = "1".repeat(16);
    const secondHash = "2".repeat(16);

    await state.addLocalDeleteDecisions({
      recordToken: "local-delete:scope",
      paths: ["a.md", "b.md"],
      hashes: [firstHash, secondHash],
    });
    expect(state.localDeleteDecisions).toEqual([{
      kind: "file",
      token: "local-delete:scope",
      paths: ["a.md", "b.md"],
      planDigest: JSON.stringify([firstHash, secondHash]),
      createdAt: expect.any(Number),
    }]);

    // Re-confirming the same path replaces only that path's fact hash.
    await state.addLocalDeleteDecisions({
      recordToken: "local-delete:scope",
      paths: ["a.md"],
      hashes: ["3".repeat(16)],
    });
    expect(state.localDeleteDecisions[0].paths).toEqual(["b.md", "a.md"]);
    expect(JSON.parse(state.localDeleteDecisions[0].planDigest))
      .toEqual([secondHash, "3".repeat(16)]);

    await state.settleLocalDeleteDecisions([
      { token: "local-delete:scope", path: "a.md" },
    ]);
    expect(state.localDeleteDecisions).toEqual([{
      kind: "file",
      token: "local-delete:scope",
      paths: ["b.md"],
      planDigest: JSON.stringify([secondHash]),
      createdAt: expect.any(Number),
    }]);

    await state.removeLocalDeleteDecisionPaths(["b.md"]);
    expect(state.localDeleteDecisions).toEqual([]);
  });

  it("does not let a rejected path inherit the confirmation of another record path", async () => {
    const { state } = makeState();
    await state.load();
    await state.addLocalDeleteDecisions({
      recordToken: "local-delete:scope",
      paths: ["a.md"],
      hashes: ["1".repeat(16)],
    });
    await state.removeLocalDeleteDecisionPaths(["a.md"]);
    expect(state.localDeleteDecisions).toEqual([]);
  });

  it("drops a malformed persisted record instead of authorizing from it", async () => {
    const { state, plugin } = makeState();
    vi.mocked(plugin.loadData).mockResolvedValue({
      "easy-sync-local-delete-decisions": [{
        token: "broken",
        paths: ["a.md", "b.md"],
        planDigest: JSON.stringify(["1".repeat(16)]),
        createdAt: 1,
      }],
    });
    await state.load();
    expect(state.localDeleteDecisions).toEqual([]);
  });

  it("retires a persisted plan review whose identity is still version 2", async () => {
    const { state, plugin, saveData } = makeState();
    vi.mocked(plugin.loadData).mockResolvedValue({
      "easy-sync-plan-review-active": true,
      "easy-sync-plan-review-counts": {
        uploads: 1,
        downloads: 0,
        deletes: 0,
        conflicts: 0,
        skipped: 0,
      },
      "easy-sync-plan-review-items": [{
        type: SyncActionType.Upload,
        path: "a.md",
      }],
      "easy-sync-plan-review-digest": JSON.stringify(["legacy"]),
      "easy-sync-plan-review-revision": 41,
      "easy-sync-plan-review-scope": TEST_SCOPE,
      "easy-sync-plan-review-canonical-identity-v2": {
        version: 2,
        scope: TEST_SCOPE,
        sourceCommitSeq: 12,
        digest: "legacy-plan-digest",
      },
    });

    await state.load();

    expect(state.planReviewActive).toBe(false);
    expect(state.planReviewCounts).toBeNull();
    expect(state.planReviewItems).toEqual([]);
    expect(state.planReviewDigest).toBe("");
    expect(state.planReviewRevision).toBe(42);
    expect(state.planReviewScope).toBeNull();
    expect(state.planReviewCanonicalIdentity).toBeNull();
    expect(state.planReviewAuthorization).toBeNull();
    expect(saveData).toHaveBeenCalled();
    expect(saveData.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({
      "easy-sync-plan-review-active": false,
      "easy-sync-plan-review-revision": 42,
      "easy-sync-plan-review-canonical-identity-v2": null,
    }));
  });

  it("keeps an already-v3 persisted plan review active", async () => {
    const canonicalIdentity = {
      version: 3 as const,
      scope: TEST_SCOPE,
      sourceCommitSeq: 12,
      digest: "sealed-plan-digest",
    };
    const { state, plugin } = makeState();
    vi.mocked(plugin.loadData).mockResolvedValue({
      "easy-sync-plan-review-active": true,
      "easy-sync-plan-review-counts": {
        uploads: 0,
        downloads: 0,
        deletes: 0,
        conflicts: 1,
        skipped: 0,
      },
      "easy-sync-plan-review-items": [{
        type: SyncActionType.Conflict,
        path: "a.md",
      }],
      "easy-sync-plan-review-digest": canonicalIdentity.digest,
      "easy-sync-plan-review-revision": 7,
      "easy-sync-plan-review-scope": TEST_SCOPE,
      "easy-sync-plan-review-canonical-identity-v2": canonicalIdentity,
    });

    await state.load();

    expect(state.planReviewActive).toBe(true);
    expect(state.planReviewRevision).toBe(7);
    expect(state.planReviewCanonicalIdentity).toEqual(canonicalIdentity);
    expect(state.planReviewAuthorization).toEqual({
      revision: 7,
      scope: TEST_SCOPE,
      canonicalIdentity,
    });
  });
});
