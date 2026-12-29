/**
 * #74 end-to-end regression at the state/executor layer: a fresh device joins
 * an existing cloud repository whose name is "testVault", previews the
 * first-sync/cloud-join plan (which registers this device), then the local
 * vault is renamed to "testvault" only. Confirming after a real state reload,
 * or recalculating with the carried pending scope, must reuse that exact scope
 * and let the ordinary vault-name-following gate rename the cloud folder to
 * "testvault". Main's review-recalculation wiring and the OneDrive client's
 * case-only restore acceptance have their own tests.
 *
 * Precondition: the preview already registered this device under the exact
 * same cloud name. A never-registered device whose first registration name
 * differs from the canonical cloud name only by case still stops at
 * `wait-local-rename`; that separate entry is not covered here.
 */
import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import type { DriveItem } from "../src/onedrive/types";
import {
  RemoteError,
  RemoteErrorType,
  RemoteVaultScopeIdentityError,
} from "../src/remote/errors";
import { StateManager } from "../src/sync/state-manager";
import type { SyncProviderV2 } from "../src/sync/sync-provider";
import {
  VaultNameFollowingController,
  type VaultNameLocalStateV1,
  type VaultNameRegistryV1,
} from "../src/sync/vault-name-following";
import { createVaultNameLocalStateStore } from "../src/sync/vault-name-local-store";
import {
  createRestartedExecutor,
  expectNoFileMutations,
  makeHarness,
  scope,
} from "./helpers/state-v2-activation-harness";

class FakeVaultNaming {
  registry: { id: string; eTag: string; content: string } | null = null;
  readonly folder = {
    id: scope.vaultFolderId,
    name: "testVault",
    eTag: "vault-folder-etag-1",
  };
  revisions = 0;
  renameCalls = 0;

  async readVaultNameRegistry() {
    return this.registry ? { ...this.registry } : null;
  }

  async createVaultNameRegistry(content: string) {
    if (this.registry) {
      throw new RemoteError(RemoteErrorType.Conflict, "exists", 409);
    }
    this.registry = {
      id: "registry-id",
      eTag: `registry-etag-${++this.revisions}`,
      content,
    };
    return { id: this.registry.id, eTag: this.registry.eTag };
  }

  async updateVaultNameRegistry(id: string, eTag: string, content: string) {
    if (!this.registry || this.registry.id !== id) {
      throw new RemoteError(RemoteErrorType.NotFound, "missing", 404);
    }
    if (this.registry.eTag !== eTag) {
      throw new RemoteError(RemoteErrorType.PreconditionFailed, "stale", 412);
    }
    this.registry = {
      id,
      eTag: `registry-etag-${++this.revisions}`,
      content,
    };
    return { id, eTag: this.registry.eTag };
  }

  async listVaultDirectories(): Promise<DriveItem[]> {
    return [{
      id: this.folder.id,
      name: this.folder.name,
      folder: {},
      eTag: this.folder.eTag,
    }];
  }

  async probeLiveRepositoryForVaultName(name: string) {
    return name.toLowerCase() === this.folder.name.toLowerCase()
      ? "live" as const
      : "absent" as const;
  }

  async observeVaultRepositories(_vaultName: string) {
    return {
      kind: "complete" as const,
      exactProbe: "absent" as const,
      directories: [{
        id: this.folder.id,
        displayName: this.folder.name,
        live: true,
      }],
    };
  }

  async createFreshVaultScope() {
    return { kind: "name-taken" as const };
  }

  async readFolder(id: string): Promise<DriveItem | null> {
    if (id !== this.folder.id) return null;
    return {
      id,
      name: this.folder.name,
      folder: {},
      parentReference: { id: scope.filesRootId },
      eTag: this.folder.eTag,
    };
  }

  async renameFolder(id: string, newPath: string, eTag: string) {
    if (id !== this.folder.id || eTag !== this.folder.eTag) {
      throw new RemoteError(RemoteErrorType.PreconditionFailed, "stale folder", 412);
    }
    this.renameCalls += 1;
    this.folder.name = newPath.split("/").pop() ?? newPath;
    this.folder.eTag = `vault-folder-etag-${++this.revisions + 1}`;
    return {
      id,
      name: this.folder.name,
      folder: {},
      parentReference: { id: scope.filesRootId },
      eTag: this.folder.eTag,
    };
  }
}

function makeLocalStore(pluginData: Record<string, unknown>) {
  const store = createVaultNameLocalStateStore(
    async () => pluginData,
    async (mutator) => {
      mutator(pluginData);
    },
  );
  return {
    store,
    get state() {
      const state = pluginData["easy-sync-vault-name-following-v1"] ?? null;
      return state as VaultNameLocalStateV1 | null;
    },
  };
}

async function createCaseOnlyRenameSetup() {
    const harness = makeHarness({
      base: [],
      local: [],
      localFolders: [],
      remoteItems: [],
      pluginData: {
        "easy-sync-generation": 0,
        "easy-sync-last-sync-time": 0,
      },
    });
    harness.seedSharedProtocol();
    await harness.state.load();

    const naming = new FakeVaultNaming();
    (harness.client as unknown as { vaultNaming?: unknown }).vaultNaming = naming;
    const originalGetById = vi.mocked(
      harness.client.getDriveItemMetadataById,
    ).getMockImplementation()!;
    vi.mocked(harness.client.getDriveItemMetadataById).mockImplementation(
      async (driveItemId) => {
        if (driveItemId === scope.vaultFolderId) {
          return await naming.readFolder(driveItemId);
        }
        return await originalGetById(driveItemId);
      },
    );
    harness.mutations.renameItem.mockImplementation(async (
      _vaultName,
      _oldPath,
      newPath,
      driveItemId,
      eTag,
    ) => naming.renameFolder(driveItemId, newPath, eTag));

    const restoreVaultScopeByIdentity = vi.fn(async (
      name: string,
      target: { driveId: string; vaultFolderId: string; filesRootId: string },
      options?: { allowCaseOnlyVaultName?: boolean },
    ) => {
      if (
        target.driveId !== scope.driveId
        || target.vaultFolderId !== naming.folder.id
        || target.filesRootId !== scope.filesRootId
      ) {
        throw new RemoteVaultScopeIdentityError("vault-folder-invalid");
      }
      const exact = name === naming.folder.name;
      const caseOnly = options?.allowCaseOnlyVaultName === true
        && name.toLowerCase() === naming.folder.name.toLowerCase();
      if (!exact && !caseOnly) {
        throw new RemoteVaultScopeIdentityError("vault-folder-invalid");
      }
      return { ...target };
    });
    (harness.client as unknown as {
      restoreVaultScopeByIdentity: typeof restoreVaultScopeByIdentity;
    }).restoreVaultScopeByIdentity = restoreVaultScopeByIdentity;

    const localName = { value: "testVault" };
    const localStore = makeLocalStore(harness.pluginData);
    const controller = new VaultNameFollowingController(
      harness.client as unknown as SyncProviderV2,
      () => localName.value,
      localStore.store,
    );
    harness.executor.setVaultNameFollowing(controller);
    const observeSpy = vi.spyOn(naming, "observeVaultRepositories");
    return {
      harness,
      naming,
      localName,
      localStore,
      controller,
      observeSpy,
      restoreVaultScopeByIdentity,
    };
}

async function runCaseOnlyFirstPreview(
  setup: Awaited<ReturnType<typeof createCaseOnlyRenameSetup>>,
) {
    const confirmThreshold = vi.fn().mockResolvedValue(false);
    const firstSyncPreview = vi.fn().mockResolvedValue(false);
    const preview = await setup.harness.executor.run(
      "first",
      {
        onConfirmThreshold: confirmThreshold,
        onFirstSyncPreview: firstSyncPreview,
      },
      false,
      undefined,
      { firstRemoteScopeIntent: "existing" },
    );
    return { preview, confirmThreshold, firstSyncPreview };
}

describe("first-sync case-only local rename", () => {
  it("reuses the pending cloud scope after reload and follows the new cloud name", async () => {
    const setup = await createCaseOnlyRenameSetup();
    const {
      harness,
      naming,
      localName,
      localStore,
      controller,
      observeSpy,
      restoreVaultScopeByIdentity,
    } = setup;
    const { preview, confirmThreshold, firstSyncPreview } =
      await runCaseOnlyFirstPreview(setup);
    expect(preview.message).toBe("result.pausedForReview");
    const previewAuthorization = harness.state.planReviewAuthorization;
    expect(previewAuthorization?.reviewKind).toBe("v2-cloud-join");
    expect(confirmThreshold).toHaveBeenCalledOnce();
    expect(firstSyncPreview).not.toHaveBeenCalled();
    expect(naming.renameCalls).toBe(0);
    expect(naming.folder.name).toBe("testVault");
    expect(localStore.state).toMatchObject({
      confirmedName: "testVault",
      confirmedRevision: 1,
    });
    const deviceId = localStore.state!.deviceId;
    const afterPreview = JSON.parse(
      naming.registry!.content,
    ) as VaultNameRegistryV1;
    expect(afterPreview.vaults[scope.vaultFolderId]).toMatchObject({
      canonicalName: "testVault",
      revision: 1,
      devices: { [deviceId]: 1 },
      intent: null,
    });
    expect(observeSpy).toHaveBeenCalledTimes(1);
    expect(harness.client.initVaultScope).toHaveBeenCalledTimes(1);
    expectNoFileMutations(harness.mutations);

    localName.value = "testvault";
    await harness.state.close();
    const restartedState = new StateManager(harness.plugin);
    await restartedState.load();
    const restartedAuthorization = restartedState.planReviewAuthorization;
    expect(restartedAuthorization).toEqual(previewAuthorization);

    const restartedExecutor = createRestartedExecutor(
      harness,
      restartedState,
      localName.value,
    );
    restartedExecutor.setVaultNameFollowing(controller);
    const confirmed = await restartedExecutor.run(
      "manual",
      {},
      true,
      restartedAuthorization!,
    );

    expect(confirmed).toMatchObject({
      success: true,
      errors: 0,
      uploaded: 0,
      downloaded: 0,
      deleted: 0,
      conflicts: 0,
    });
    expect(restoreVaultScopeByIdentity).toHaveBeenCalledTimes(1);
    expect(restoreVaultScopeByIdentity.mock.calls[0]?.[0]).toBe("testvault");
    expect(restoreVaultScopeByIdentity.mock.calls[0]?.[1]).toEqual({
      driveId: scope.driveId,
      vaultFolderId: scope.vaultFolderId,
      filesRootId: scope.filesRootId,
    });
    expect(restoreVaultScopeByIdentity.mock.calls[0]?.[2])
      .toEqual({ allowCaseOnlyVaultName: true });
    expect(observeSpy).toHaveBeenCalledTimes(1);
    expect(harness.client.initVaultScope).toHaveBeenCalledTimes(1);
    expect(naming.renameCalls).toBe(1);
    expect(naming.folder.name).toBe("testvault");
    const afterConfirm = JSON.parse(
      naming.registry!.content,
    ) as VaultNameRegistryV1;
    expect(afterConfirm.vaults[scope.vaultFolderId]).toMatchObject({
      canonicalName: "testvault",
      revision: 2,
      previousName: "testVault",
      devices: { [deviceId]: 2 },
      intent: null,
    });
    expect(localStore.state).toMatchObject({
      confirmedName: "testvault",
      confirmedRevision: 2,
      waitNoticeActive: false,
      initiatedTarget: null,
      occupiedNoticeFor: null,
      externalNoticeFor: null,
    });
    expect(harness.mutations.uploadFile).not.toHaveBeenCalled();
    expect(harness.mutations.downloadFile).not.toHaveBeenCalled();
    expect(harness.mutations.downloadFileToPath).not.toHaveBeenCalled();
    expect(harness.mutations.deleteItem).not.toHaveBeenCalled();
    expect(harness.mutations.moveItemById).not.toHaveBeenCalled();
    expect(harness.mutations.restoreDeletedRemoteItemById).not.toHaveBeenCalled();
    expect(harness.mutations.renameItem).toHaveBeenCalledOnce();
    expect(harness.mutations.renameItem).toHaveBeenCalledWith(
      "testvault",
      "",
      "testvault",
      scope.vaultFolderId,
      "vault-folder-etag-1",
    );
  });

  it("reuses the carried pending scope during recalculation and follows the new cloud name", async () => {
    const setup = await createCaseOnlyRenameSetup();
    const {
      harness,
      naming,
      localName,
      localStore,
      controller,
      observeSpy,
      restoreVaultScopeByIdentity,
    } = setup;
    const { preview } = await runCaseOnlyFirstPreview(setup);
    expect(preview.message).toBe("result.pausedForReview");
    expect(harness.state.planReviewAuthorization?.reviewKind)
      .toBe("v2-cloud-join");
    const deviceId = localStore.state!.deviceId;
    const cleared = await harness.state.clearPlanReview(
      harness.state.planReviewAuthorization!,
    );
    expect(cleared).toBe(true);

    localName.value = "testvault";
    const confirmThreshold = vi.fn().mockResolvedValue(false);
    const firstSyncPreview = vi.fn().mockResolvedValue(false);
    const recalculationExecutor = createRestartedExecutor(
      harness,
      harness.state,
      localName.value,
    );
    recalculationExecutor.setVaultNameFollowing(controller);
    const recalculated = await recalculationExecutor.run(
      "first",
      {
        onConfirmThreshold: confirmThreshold,
        onFirstSyncPreview: firstSyncPreview,
      },
      false,
      undefined,
      {
        pendingFirstRemoteScope: {
          driveId: scope.driveId,
          vaultFolderId: scope.vaultFolderId,
          filesRootId: scope.filesRootId,
        },
      },
    );

    expect(recalculated.message).toBe("result.pausedForReview");
    expect(confirmThreshold).toHaveBeenCalledOnce();
    expect(firstSyncPreview).not.toHaveBeenCalled();
    expect(restoreVaultScopeByIdentity).toHaveBeenCalledOnce();
    expect(restoreVaultScopeByIdentity.mock.calls[0]?.[0]).toBe("testvault");
    expect(restoreVaultScopeByIdentity.mock.calls[0]?.[1]).toEqual({
      driveId: scope.driveId,
      vaultFolderId: scope.vaultFolderId,
      filesRootId: scope.filesRootId,
    });
    expect(restoreVaultScopeByIdentity.mock.calls[0]?.[2])
      .toEqual({ allowCaseOnlyVaultName: true });
    expect(observeSpy).toHaveBeenCalledTimes(1);
    expect(harness.client.initVaultScope).toHaveBeenCalledTimes(1);
    expect(naming.renameCalls).toBe(1);
    expect(naming.folder.name).toBe("testvault");
    const afterRecalculate = JSON.parse(
      naming.registry!.content,
    ) as VaultNameRegistryV1;
    expect(afterRecalculate.vaults[scope.vaultFolderId]).toMatchObject({
      canonicalName: "testvault",
      revision: 2,
      previousName: "testVault",
      devices: { [deviceId]: 2 },
      intent: null,
    });
    expect(localStore.state).toMatchObject({
      confirmedName: "testvault",
      confirmedRevision: 2,
      waitNoticeActive: false,
      initiatedTarget: null,
      occupiedNoticeFor: null,
      externalNoticeFor: null,
    });
    expect(harness.state.planReviewAuthorization).toMatchObject({
      reviewKind: "v2-cloud-join",
      scope: {
        driveId: scope.driveId,
        vaultFolderId: scope.vaultFolderId,
        filesRootId: scope.filesRootId,
      },
    });
    expect(harness.mutations.uploadFile).not.toHaveBeenCalled();
    expect(harness.mutations.downloadFile).not.toHaveBeenCalled();
    expect(harness.mutations.downloadFileToPath).not.toHaveBeenCalled();
    expect(harness.mutations.deleteItem).not.toHaveBeenCalled();
    expect(harness.mutations.moveItemById).not.toHaveBeenCalled();
    expect(harness.mutations.restoreDeletedRemoteItemById).not.toHaveBeenCalled();
    expect(harness.mutations.renameItem).toHaveBeenCalledOnce();
    expect(harness.mutations.renameItem).toHaveBeenCalledWith(
      "testvault",
      "",
      "testvault",
      scope.vaultFolderId,
      "vault-folder-etag-1",
    );
  });
});
