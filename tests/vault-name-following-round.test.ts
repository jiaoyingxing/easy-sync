import { describe, expect, it, vi } from "vitest";
import { I18n } from "../src/i18n";
import { RemoteError, RemoteErrorType } from "../src/remote/errors";
import { SyncExecutor } from "../src/sync/sync-executor";
import type { SyncProviderV2 } from "../src/sync/sync-provider";
import type { PendingIssue } from "../src/sync/state-manager";
import type { SyncScope } from "../src/sync/types";
import {
  VaultNameFollowingController,
  createVaultNameEntry,
  createVaultNameRegistry,
  serializeVaultNameRegistry,
  type VaultNameLocalStateStore,
  type VaultNameLocalStateV1,
  type VaultNameRegistryV1,
} from "../src/sync/vault-name-following";
import { runVaultNameFollowingGate } from "../src/sync/vault-name-gate";
import type { EasySyncNoticeCenter } from "../src/ui/notice-center";
import {
  makeActiveV2State,
  makeDownloadLocalStore,
  makeMockOneDrive,
  TEST_SYNC_SCOPE,
} from "./helpers/sync-safety-harness";

const SCOPE: SyncScope = {
  ...TEST_SYNC_SCOPE,
  accountId: "account-id",
};

function scopeKey(scope: SyncScope): string {
  return [
    scope.accountId,
    scope.driveId,
    scope.vaultFolderId,
    scope.filesRootId,
  ].join("|");
}

function localState(
  overrides: Partial<VaultNameLocalStateV1> = {},
): VaultNameLocalStateV1 {
  return {
    version: 1,
    deviceId: "device-a",
    scopeKey: scopeKey(SCOPE),
    confirmedName: "old",
    confirmedRevision: 1,
    waitNoticeActive: false,
    occupiedNoticeFor: null,
    initiatedTarget: null,
    externalNoticeFor: null,
    ...overrides,
  };
}

function makeLocalStore(initial: VaultNameLocalStateV1 | null) {
  let state: unknown = initial ? structuredClone(initial) : null;
  const store: VaultNameLocalStateStore = {
    read: async () => state === null ? null : structuredClone(state),
    write: async (next) => {
      state = structuredClone(next);
    },
  };
  return { store, get state() { return state as VaultNameLocalStateV1 | null; } };
}

class FakeNaming {
  registry: { id: string; eTag: string; content: string } | null = null;
  readonly folders = new Map<string, { name: string; eTag: string }>();
  revisions = 0;
  renameCalls = 0;

  seedRegistry(registry: VaultNameRegistryV1): void {
    this.registry = {
      id: "registry-id",
      eTag: `reg-${++this.revisions}`,
      content: serializeVaultNameRegistry(registry),
    };
  }
  seedFolder(id: string, name: string): void {
    this.folders.set(id, { name, eTag: `folder-${id}-1` });
  }
  async readVaultNameRegistry() {
    return this.registry ? { ...this.registry } : null;
  }
  async createVaultNameRegistry(content: string) {
    if (this.registry) {
      throw new RemoteError(RemoteErrorType.Conflict, "exists", 409);
    }
    this.registry = { id: "registry-id", eTag: `reg-${++this.revisions}`, content };
    return { id: this.registry.id, eTag: this.registry.eTag };
  }
  async updateVaultNameRegistry(id: string, eTag: string, content: string) {
    if (!this.registry || this.registry.id !== id) {
      throw new RemoteError(RemoteErrorType.NotFound, "missing", 404);
    }
    if (this.registry.eTag !== eTag) {
      throw new RemoteError(RemoteErrorType.PreconditionFailed, "stale", 412);
    }
    this.registry = { id, eTag: `reg-${++this.revisions}`, content };
    return { id, eTag: this.registry.eTag };
  }
  async listVaultDirectories() {
    return [...this.folders.entries()].map(([id, folder]) => ({
      id,
      name: folder.name,
      folder: {},
      eTag: folder.eTag,
    }));
  }
  async readFolder(id: string) {
    const folder = this.folders.get(id);
    if (!folder) return null;
    return { id, name: folder.name, folder: {}, eTag: folder.eTag };
  }
  async renameItem(
    _vaultName: string,
    _oldPath: string,
    newPath: string,
    id: string,
    eTag: string,
  ) {
    const folder = this.folders.get(id);
    if (!folder || folder.eTag !== eTag) {
      throw new RemoteError(RemoteErrorType.PreconditionFailed, "stale folder", 412);
    }
    this.renameCalls += 1;
    folder.name = newPath.split("/").pop() ?? newPath;
    folder.eTag = `folder-${id}-${++this.revisions}`;
    return { id, name: folder.name, folder: {}, eTag: folder.eTag };
  }
}

function createGateHarness(options: {
  naming: FakeNaming;
  localState: VaultNameLocalStateV1 | null;
  localName: string;
  scanCall?: () => void;
}) {
  const issues: PendingIssue[] = [];
  const reconcilePendingIssues = vi.fn(async (
    next: PendingIssue[],
    resolvedPaths: Iterable<string>,
  ) => {
    const resolved = new Set(resolvedPaths);
    for (let index = issues.length - 1; index >= 0; index -= 1) {
      if (resolved.has(issues[index].path)) issues.splice(index, 1);
    }
    for (const issue of next) {
      const index = issues.findIndex((current) => current.path === issue.path);
      if (index >= 0) issues[index] = issue;
      else issues.push(issue);
    }
  });
  const state = makeActiveV2State([], [], {
    remoteScope: SCOPE,
    pendingIssues: issues,
    reconcilePendingIssues,
  });
  const notices: Array<Record<string, unknown>> = [];
  const noticeCenter = {
    show: (request: Record<string, unknown>) => {
      notices.push(request);
      return true;
    },
  } as unknown as EasySyncNoticeCenter;
  const localStore = makeLocalStore(options.localState);
  const localStoreAccess = localStore;
  const provider = makeMockOneDrive({
    vaultNaming: {
      readVaultNameRegistry: () => options.naming.readVaultNameRegistry(),
      createVaultNameRegistry: (content: string) =>
        options.naming.createVaultNameRegistry(content),
      updateVaultNameRegistry: (id: string, eTag: string, content: string) =>
        options.naming.updateVaultNameRegistry(id, eTag, content),
      listVaultDirectories: () => options.naming.listVaultDirectories(),
      probeLiveRepositoryForVaultName: async () => "absent",
    },
    getDriveItemMetadataById: (id: string) => options.naming.readFolder(id),
    renameItem: (
      vaultName: string,
      oldPath: string,
      newPath: string,
      id: string,
      eTag: string,
    ) => options.naming.renameItem(vaultName, oldPath, newPath, id, eTag),
  }) as unknown as SyncProviderV2;
  const controller = new VaultNameFollowingController(
    provider,
    () => options.localName,
    localStoreAccess.store,
  );
  const localFiles = makeDownloadLocalStore();
  const scanAll = vi.fn(async () => {
    options.scanCall?.();
    return {
      entries: [],
      folders: [],
      folderScanComplete: true,
      folderScanFailures: [],
      skippedLarge: [],
      failedPaths: [],
      skippedCount: 0,
      complete: true,
    };
  });
  const executor = new SyncExecutor(
    provider,
    {
      vault: {
        adapter: localFiles.adapter,
        getFiles: vi.fn().mockReturnValue([]),
        getName: vi.fn().mockReturnValue(options.localName),
      },
      scanAll,
      scanFile: vi.fn().mockResolvedValue(null),
      inspectFile: localFiles.inspectFile,
      shouldSyncFolderPath: vi.fn().mockReturnValue(true),
    } as never,
    state,
    options.localName,
    new I18n("zh-cn"),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    noticeCenter,
  );
  executor.setVaultNameFollowing(controller);
  return {
    executor,
    controller,
    scanAll,
    issues,
    notices,
    localStore: localStoreAccess,
    provider,
  };
}

describe("vault rename following before a sync round", () => {
  it("stops a follower before scanning, keeps one durable row and shows the first-discovery Notice once", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults[SCOPE.vaultFolderId] = {
      ...createVaultNameEntry("new"),
      revision: 2,
      previousName: "old",
      retainedNames: ["old"],
      devices: { "device-a": 2, "device-b": 1 },
    };
    naming.seedRegistry(registry);
    naming.seedFolder(SCOPE.vaultFolderId, "new");
    const gate = createGateHarness({
      naming,
      localName: "old",
      localState: localState({ deviceId: "device-b" }),
    });

    const first = await gate.executor.run("manual", {});

    expect(first.vaultNameFollowingPending).toBe(true);
    expect(first.errors).toBe(0);
    expect(first.uploaded + first.downloaded + first.deleted).toBe(0);
    expect(gate.scanAll).not.toHaveBeenCalled();
    expect(naming.renameCalls).toBe(0);
    expect(gate.issues).toHaveLength(1);
    expect(gate.issues[0]).toMatchObject({
      issueCode: "vault-name-following",
      vaultRename: { targetName: "new" },
    });
    expect(gate.notices).toHaveLength(1);
    expect(gate.notices[0].message).toBe(
      "仓库已在其他设备改名为“new”。\n请打开 EasySync 面板，按提示改名。",
    );

    const second = await gate.executor.run("auto", {});
    expect(second.vaultNameFollowingPending).toBe(true);
    expect(gate.issues).toHaveLength(1);
    expect(gate.notices).toHaveLength(1);
    expect(gate.scanAll).not.toHaveBeenCalled();
  });

  it("fails closed without scanning when the shared registry reports the live baseline name as occupied", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults["other-vault"] = {
      ...createVaultNameEntry("Old"),
      devices: { "other-device": 1 },
    };
    naming.seedRegistry(registry);
    naming.seedFolder(SCOPE.vaultFolderId, "Old");
    const gate = createGateHarness({
      naming,
      localName: "Old",
      localState: localState({ confirmedName: "Old", confirmedRevision: 1 }),
    });

    const result = await gate.executor.run("manual", {});

    expect(result.success).toBe(false);
    expect(result.errors).toBeGreaterThan(0);
    expect(gate.scanAll).not.toHaveBeenCalled();
  });

  it("renames the cloud folder for the initiating device, commits, notifies success and continues the round", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults[SCOPE.vaultFolderId] = {
      ...createVaultNameEntry("old"),
      devices: { "device-a": 1, "device-b": 1 },
    };
    naming.seedRegistry(registry);
    naming.seedFolder(SCOPE.vaultFolderId, "old");
    const gate = createGateHarness({
      naming,
      localName: "new",
      localState: localState({ deviceId: "device-a" }),
    });

    const result = await gate.executor.run("manual", {});

    expect(result.vaultNameFollowingPending).not.toBe(true);
    expect(gate.scanAll).toHaveBeenCalledTimes(1);
    expect(naming.renameCalls).toBe(1);
    expect(naming.folders.get(SCOPE.vaultFolderId)?.name).toBe("new");
    const saved = JSON.parse(naming.registry!.content) as VaultNameRegistryV1;
    expect(saved.vaults[SCOPE.vaultFolderId]).toMatchObject({
      canonicalName: "new",
      revision: 2,
      previousName: "old",
      retainedNames: ["old"],
      intent: null,
    });
    expect(gate.issues).toHaveLength(0);
    expect(gate.notices.map((notice) => notice.key)).toContain("vault-rename-success");
    expect(gate.notices.find((notice) => notice.key === "vault-rename-success")?.message)
      .toBe("云端仓库已改名为“new”。\n其他设备下次同步时会看到改名提示。");
  });

  it("rejects an occupied target before any scan or rename and only emits the occupied row's first Notice", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults[SCOPE.vaultFolderId] = {
      ...createVaultNameEntry("old"),
      devices: { "device-a": 1 },
    };
    registry.vaults["other-vault"] = {
      ...createVaultNameEntry("Taken"),
      devices: { "other-device": 1 },
    };
    naming.seedRegistry(registry);
    naming.seedFolder(SCOPE.vaultFolderId, "old");
    naming.seedFolder("other-vault", "Taken");
    const gate = createGateHarness({
      naming,
      localName: "taken",
      localState: localState({ deviceId: "device-a" }),
    });

    const first = await gate.executor.run("manual", {});
    expect(first.vaultNameFollowingPending).toBe(true);
    expect(gate.scanAll).not.toHaveBeenCalled();
    expect(naming.renameCalls).toBe(0);
    expect(naming.folders.get(SCOPE.vaultFolderId)?.name).toBe("old");
    expect(gate.issues[0]).toMatchObject({
      issueCode: "vault-name-occupied",
      vaultRename: { targetName: "taken", originalName: "old" },
    });
    expect(gate.notices).toHaveLength(1);
    expect(gate.notices[0].message).toBe(
      "“taken”已被云端另一个仓库使用。\n请到 EasySync 面板处理。",
    );

    await gate.executor.run("auto", {});
    expect(gate.notices).toHaveLength(1);
    expect(gate.issues).toHaveLength(1);
    expect(gate.scanAll).not.toHaveBeenCalled();
  });

  it("shows one external-rename row, then resumes after the user restores the original cloud name", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults[SCOPE.vaultFolderId] = {
      ...createVaultNameEntry("recorded"),
      devices: { "device-a": 1 },
    };
    naming.seedRegistry(registry);
    naming.seedFolder(SCOPE.vaultFolderId, "manual-name");
    const options = {
      naming,
      localName: "recorded",
      localState: localState({ confirmedName: "recorded", confirmedRevision: 1 }),
    };
    const gate = createGateHarness(options);

    const first = await gate.executor.run("manual", {});
    expect(first.vaultNameFollowingPending).toBe(true);
    expect(gate.scanAll).not.toHaveBeenCalled();
    expect(gate.issues[0]).toMatchObject({
      issueCode: "vault-name-external",
      vaultRename: { targetName: "manual-name", originalName: "recorded" },
    });
    expect(gate.notices.map((notice) => notice.message)).toEqual([
      "云端仓库名被手动修改。\n请打开 EasySync 面板，选择恢复原名或采用新名。",
    ]);
    await gate.executor.run("manual", {});
    expect(gate.notices).toHaveLength(1);

    await expect(
      gate.controller.resolveExternalCloudRename(SCOPE, "restore"),
    ).resolves.toBe("resolved");
    const restored = await gate.executor.run("manual", {});
    expect(restored.vaultNameFollowingPending).not.toBe(true);
    expect(gate.scanAll).toHaveBeenCalledTimes(1);
    expect(gate.issues).toHaveLength(0);
    expect(naming.folders.get(SCOPE.vaultFolderId)?.name).toBe("recorded");
    expect(naming.renameCalls).toBe(1);
  });

  it("adopts an externally renamed folder through the gate and requires this device to follow before syncing", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults[SCOPE.vaultFolderId] = {
      ...createVaultNameEntry("recorded"),
      devices: { "device-a": 1 },
    };
    naming.seedRegistry(registry);
    naming.seedFolder(SCOPE.vaultFolderId, "manual-name");
    const options = {
      naming,
      localName: "recorded",
      localState: localState({ confirmedName: "recorded", confirmedRevision: 1 }),
    };
    const gate = createGateHarness(options);
    await gate.executor.run("manual", {});
    await expect(
      gate.controller.resolveExternalCloudRename(SCOPE, "adopt"),
    ).resolves.toBe("resolved");

    const waiting = await gate.executor.run("manual", {});
    expect(waiting.vaultNameFollowingPending).toBe(true);
    expect(gate.scanAll).not.toHaveBeenCalled();
    expect(gate.issues[0]).toMatchObject({
      issueCode: "vault-name-following",
      vaultRename: { targetName: "manual-name" },
    });
    const saved = JSON.parse(naming.registry!.content) as VaultNameRegistryV1;
    expect(saved.vaults[SCOPE.vaultFolderId]).toMatchObject({
      canonicalName: "manual-name",
      revision: 2,
      retainedNames: ["recorded"],
      devices: { "device-a": 1 },
    });

    options.localName = "manual-name";
    const followed = await gate.executor.run("manual", {});
    expect(followed.vaultNameFollowingPending).not.toBe(true);
    expect(gate.scanAll).toHaveBeenCalledTimes(1);
    expect(gate.issues).toHaveLength(0);
    const released = JSON.parse(naming.registry!.content) as VaultNameRegistryV1;
    expect(released.vaults[SCOPE.vaultFolderId].retainedNames).toEqual([]);
    expect(released.vaults[SCOPE.vaultFolderId].devices["device-a"]).toBe(2);
  });
});

describe("vault name gate for first-sync scope admission", () => {
  const t = new I18n("zh-cn").t.bind(new I18n("zh-cn"));

  function inactiveState() {
    return {
      isV2StateActive: false,
      remoteScope: null,
      pendingIssues: [],
      reconcilePendingIssues: vi.fn(async () => undefined),
    };
  }

  it("registers a newly created scope even though V2 authority is not active yet", async () => {
    const naming = new FakeNaming();
    naming.seedFolder(SCOPE.vaultFolderId, "Fresh");
    const gate = createGateHarness({
      naming,
      localName: "Fresh",
      localState: null,
    });

    const outcome = await runVaultNameFollowingGate({
      controller: gate.controller,
      state: inactiveState(),
      t,
      showNotice: vi.fn(),
      scopeOverride: SCOPE,
      failClosedOnFallback: true,
    }, { message: "" });

    expect(outcome).toEqual({ terminated: null });
    const saved = (JSON.parse(naming.registry!.content) as VaultNameRegistryV1)
      .vaults[SCOPE.vaultFolderId];
    expect(saved.canonicalName).toBe("Fresh");
    expect(saved.revision).toBe(1);
  });

  it("fails closed when a fresh scope would claim a name already reserved by another vault", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults["vault-a"] = {
      ...createVaultNameEntry("New"),
      revision: 2,
      previousName: "Fresh",
      retainedNames: ["Fresh"],
      devices: { d: 2 },
    };
    naming.seedRegistry(registry);
    naming.seedFolder("vault-a", "New");
    naming.seedFolder(SCOPE.vaultFolderId, "Fresh");
    const gate = createGateHarness({
      naming,
      localName: "Fresh",
      localState: null,
    });

    await expect(runVaultNameFollowingGate({
      controller: gate.controller,
      state: inactiveState(),
      t,
      showNotice: vi.fn(),
      scopeOverride: SCOPE,
      failClosedOnFallback: true,
    }, { message: "" })).rejects.toThrow("Cloud repository name is unavailable");
    expect(naming.folders.get(SCOPE.vaultFolderId)?.name).toBe("Fresh");
  });
});
