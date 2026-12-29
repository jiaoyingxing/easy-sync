import { describe, expect, it, vi } from "vitest";
import { RemoteError, RemoteErrorType } from "../src/remote/errors";
import type { DriveItem } from "../src/sync/provider-types";
import type { SyncProviderV2 } from "../src/sync/sync-provider";
import type { SyncScope } from "../src/sync/types";
import {
  VaultNameFollowingController,
  acquireFirstRemoteScopeForRound,
  cloneVaultNameRegistry,
  createVaultNameEntry,
  createVaultNameRegistry,
  parseVaultNameRegistry,
  serializeVaultNameRegistry,
  type VaultNameLocalStateStore,
  type VaultNameLocalStateV1,
  type VaultNameRegistryV1,
} from "../src/sync/vault-name-following";

const SCOPE_A: SyncScope = {
  accountId: "account",
  driveId: "drive",
  vaultFolderId: "vault-a",
  filesRootId: "files-a",
};

class FakeNaming {
  registry: { id: string; eTag: string; content: string } | null = null;
  readonly folders = new Map<string, { name: string; eTag: string }>();
  readonly liveFolderIds = new Set<string>();
  readonly children = new Map<string, DriveItem[]>();
  readonly childReadFailures = new Set<string>();
  revisions = 0;
  readCalls = 0;
  updateCalls = 0;
  renameCalls = 0;
  probeCalls = 0;
  probeStatus: "live" | "absent" | "unknown" = "absent";
  freshCreateStatus: "created" | "name-taken" = "created";
  freshCreateCalls = 0;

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

  seedChildren(
    parentId: string,
    children: Array<{ name: string; folder?: boolean }>,
  ): void {
    this.children.set(parentId, children.map((child) => ({
      id: `${parentId}/${child.name}`,
      name: child.name,
      ...(child.folder ? { folder: {} } : { file: {} }),
    })));
  }

  async listFolderChildrenById(id: string): Promise<DriveItem[]> {
    if (this.childReadFailures.has(id)) {
      throw new Error(`cannot list ${id}`);
    }
    return this.children.get(id) ?? [];
  }

  async readVaultNameRegistry() {
    this.readCalls += 1;
    return this.registry ? { ...this.registry } : null;
  }

  async createVaultNameRegistry(content: string) {
    if (this.registry) {
      throw new RemoteError(RemoteErrorType.Conflict, "already exists", 409);
    }
    this.registry = {
      id: "registry-id",
      eTag: `reg-${++this.revisions}`,
      content,
    };
    return { id: this.registry.id, eTag: this.registry.eTag };
  }

  async updateVaultNameRegistry(id: string, eTag: string, content: string) {
    if (!this.registry || this.registry.id !== id) {
      throw new RemoteError(RemoteErrorType.NotFound, "missing", 404);
    }
    if (this.registry.eTag !== eTag) {
      throw new RemoteError(
        RemoteErrorType.PreconditionFailed,
        "stale eTag",
        412,
      );
    }
    this.updateCalls += 1;
    this.registry = {
      id,
      eTag: `reg-${++this.revisions}`,
      content,
    };
    return { id, eTag: this.registry.eTag };
  }

  async listVaultDirectories(): Promise<DriveItem[]> {
    return [...this.folders.entries()].map(([id, folder]) => ({
      id,
      name: folder.name,
      folder: {},
      eTag: folder.eTag,
    }));
  }

  async probeLiveRepositoryForVaultName(_name: string) {
    this.probeCalls += 1;
    return this.probeStatus;
  }

  async observeVaultRepositories(vaultName: string) {
    const status = await this.probeLiveRepositoryForVaultName(vaultName);
    const directories = (await this.listVaultDirectories()).map((item) => ({
      id: item.id,
      displayName: item.name,
      live: this.liveFolderIds.has(item.id),
    }));
    if (status === "live") return { kind: "exact-live" };
    return {
      kind: "complete",
      exactProbe: status === "unknown" ? "unknown" : "absent",
      directories,
    };
  }

  async createFreshVaultScope(name: string) {
    this.freshCreateCalls += 1;
    if (this.freshCreateStatus === "name-taken") return { kind: "name-taken" };
    const id = `fresh-${this.folders.size + 1}`;
    this.seedFolder(id, name);
    return {
      kind: "created",
      scope: {
        driveId: "drive",
        vaultFolderId: id,
        filesRootId: `files-${id}`,
      },
    };
  }

  async readFolder(id: string): Promise<DriveItem | null> {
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
  ): Promise<DriveItem> {
    const folder = this.folders.get(id);
    if (!folder || folder.eTag !== eTag) {
      throw new RemoteError(
        RemoteErrorType.PreconditionFailed,
        "stale folder eTag",
        412,
      );
    }
    this.renameCalls += 1;
    folder.name = newPath.split("/").pop() ?? newPath;
    folder.eTag = `folder-${id}-${++this.revisions}`;
    return { id, name: folder.name, folder: {}, eTag: folder.eTag };
  }

  decoded(): VaultNameRegistryV1 {
    if (!this.registry) throw new Error("No registry seeded");
    return parseVaultNameRegistry(this.registry.content);
  }
}

function fakeProvider(naming: FakeNaming): SyncProviderV2 {
  return {
    vaultNaming: {
      readVaultNameRegistry: () => naming.readVaultNameRegistry(),
      createVaultNameRegistry: (content) => naming.createVaultNameRegistry(content),
      updateVaultNameRegistry: (id, eTag, content) =>
        naming.updateVaultNameRegistry(id, eTag, content),
      listVaultDirectories: () => naming.listVaultDirectories(),
      probeLiveRepositoryForVaultName: (name: string) =>
        naming.probeLiveRepositoryForVaultName(name),
      observeVaultRepositories: (name: string) =>
        naming.observeVaultRepositories(name),
      createFreshVaultScope: (name: string) =>
        naming.createFreshVaultScope(name),
    },
    listFolderChildrenById: (id: string) => naming.listFolderChildrenById(id),
    getDriveItemMetadataById: (id: string) => naming.readFolder(id),
    renameItem: (
      vaultName: string,
      oldPath: string,
      newPath: string,
      id: string,
      eTag: string,
    ) => naming.renameItem(vaultName, oldPath, newPath, id, eTag),
  } as unknown as SyncProviderV2;
}

function localState(
  overrides: Partial<VaultNameLocalStateV1> = {},
): VaultNameLocalStateV1 {
  return {
    version: 1,
    deviceId: "device-a",
    scopeKey: `${SCOPE_A.accountId}|${SCOPE_A.driveId}|${SCOPE_A.vaultFolderId}|${SCOPE_A.filesRootId}`,
    confirmedName: "old",
    confirmedRevision: 1,
    waitNoticeActive: false,
    occupiedNoticeFor: null,
    initiatedTarget: null,
    externalNoticeFor: null,
    ...overrides,
  };
}

function makeStore(initial: VaultNameLocalStateV1 | null) {
  let state: unknown = initial ? structuredClone(initial) : null;
  const writes: VaultNameLocalStateV1[] = [];
  const store: VaultNameLocalStateStore = {
    read: async () => state === null ? null : structuredClone(state),
    write: async (next) => {
      state = structuredClone(next);
      writes.push(structuredClone(next));
    },
  };
  return { store, writes, get state() { return state as VaultNameLocalStateV1 | null; } };
}

function entry(
  name: string,
  devices: Record<string, number>,
  overrides: Partial<ReturnType<typeof createVaultNameEntry>> = {},
) {
  return {
    ...createVaultNameEntry(name),
    devices,
    ...overrides,
  };
}

describe("vault name following", () => {
  it("creates a baseline record for the first stable-identity vault", async () => {
    const naming = new FakeNaming();
    naming.seedFolder(SCOPE_A.vaultFolderId, "old");
    const local = makeStore(null);
    let localName = "old";
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => localName,
      local.store,
    );

    const outcome = await controller.evaluate(SCOPE_A);

    expect(outcome).toEqual({ kind: "proceed" });
    const registry = naming.decoded();
    const saved = registry.vaults[SCOPE_A.vaultFolderId];
    expect(saved.canonicalName).toBe("old");
    expect(saved.revision).toBe(1);
    expect(saved.retainedNames).toEqual([]);
    expect(Object.values(saved.devices)).toEqual([1]);
    expect(local.state?.confirmedName).toBe("old");
    expect(local.state?.confirmedRevision).toBe(1);
  });

  it("propagates a local rename to the cloud and retains the old name while another device is behind", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults[SCOPE_A.vaultFolderId] = entry("old", {
      "device-a": 1,
      "device-b": 1,
    });
    naming.seedRegistry(registry);
    naming.seedFolder(SCOPE_A.vaultFolderId, "old");
    const local = makeStore(localState());
    let localName = "new";
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => localName,
      local.store,
    );

    const outcome = await controller.evaluate(SCOPE_A);

    expect(outcome).toEqual({ kind: "proceed", successNoticeName: "new" });
    const saved = naming.decoded().vaults[SCOPE_A.vaultFolderId];
    expect(saved.canonicalName).toBe("new");
    expect(saved.revision).toBe(2);
    expect(saved.previousName).toBe("old");
    expect(saved.retainedNames).toEqual(["old"]);
    expect(saved.devices).toEqual({ "device-a": 2, "device-b": 1 });
    expect(naming.folders.get(SCOPE_A.vaultFolderId)?.name).toBe("new");
    expect(naming.renameCalls).toBe(1);
    expect(local.state).toMatchObject({
      confirmedName: "new",
      confirmedRevision: 2,
      initiatedTarget: null,
    });
  });

  it("makes a follower wait without mutating files or the folder, notifies once, and follows the latest name", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults[SCOPE_A.vaultFolderId] = entry("new", {
      "device-a": 2,
      "device-b": 1,
    }, {
      revision: 2,
      previousName: "old",
      retainedNames: ["old"],
    });
    naming.seedRegistry(registry);
    naming.seedFolder(SCOPE_A.vaultFolderId, "new");
    const local = makeStore(localState({ deviceId: "device-b" }));
    let localName = "old";
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => localName,
      local.store,
    );

    expect(await controller.evaluate(SCOPE_A)).toEqual({
      kind: "wait-local-rename",
      targetName: "new",
      shouldNotify: true,
    });
    expect(await controller.evaluate(SCOPE_A)).toEqual({
      kind: "wait-local-rename",
      targetName: "new",
      shouldNotify: false,
    });
    expect(naming.renameCalls).toBe(0);
    expect(naming.updateCalls).toBe(0);
    expect(naming.folders.get(SCOPE_A.vaultFolderId)?.name).toBe("new");

    // A third device changes the cloud name again while B is still waiting.
    const otherLocal = makeStore(localState({
      deviceId: "device-a",
      confirmedName: "new",
      confirmedRevision: 2,
    }));
    let otherName = "later";
    const other = new VaultNameFollowingController(
      fakeProvider(naming),
      () => otherName,
      otherLocal.store,
    );
    expect(await other.evaluate(SCOPE_A)).toEqual({
      kind: "proceed",
      successNoticeName: "later",
    });
    expect(await controller.evaluate(SCOPE_A)).toEqual({
      kind: "wait-local-rename",
      targetName: "later",
      shouldNotify: false,
    });

    localName = "later";
    expect(await controller.evaluate(SCOPE_A)).toEqual({ kind: "proceed" });
    expect(naming.decoded().vaults[SCOPE_A.vaultFolderId].devices).toEqual({
      "device-a": 3,
      "device-b": 3,
    });
  });

  it("treats a target name as occupied by case-insensitive active and retained names", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults[SCOPE_A.vaultFolderId] = entry("old", {
      "device-a": 1,
    });
    registry.vaults["vault-b"] = entry("Taken", {
      "device-x": 1,
    });
    naming.seedRegistry(registry);
    naming.seedFolder(SCOPE_A.vaultFolderId, "old");
    naming.seedFolder("vault-b", "Taken");
    const local = makeStore(localState());
    const names = ["taken", "TAKEN"];
    let index = 0;
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => names[index],
      local.store,
    );

    expect(await controller.evaluate(SCOPE_A)).toEqual({
      kind: "rename-occupied",
      targetName: "taken",
      originalName: "old",
      shouldNotify: true,
    });
    expect(await controller.evaluate(SCOPE_A)).toEqual({
      kind: "rename-occupied",
      targetName: "taken",
      originalName: "old",
      shouldNotify: false,
    });
    index = 1;
    expect(await controller.evaluate(SCOPE_A)).toEqual({
      kind: "rename-occupied",
      targetName: "TAKEN",
      originalName: "old",
      shouldNotify: true,
    });
    expect(naming.decoded().vaults[SCOPE_A.vaultFolderId].canonicalName).toBe("old");
    expect(naming.folders.get(SCOPE_A.vaultFolderId)?.name).toBe("old");
    expect(naming.renameCalls).toBe(0);
  });

  it("lets the same vault rename back to its retained previous name as an undo without a new Notice", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults[SCOPE_A.vaultFolderId] = entry("new", {
      "device-a": 2,
      "device-b": 2,
    }, {
      revision: 2,
      previousName: "old",
      retainedNames: ["old"],
    });
    naming.seedRegistry(registry);
    naming.seedFolder(SCOPE_A.vaultFolderId, "new");
    const localA = makeStore(localState({
      deviceId: "device-a",
      confirmedName: "new",
      confirmedRevision: 2,
    }));
    let localNameA = "old";
    const controllerA = new VaultNameFollowingController(
      fakeProvider(naming),
      () => localNameA,
      localA.store,
    );

    const undoOutcome = await controllerA.evaluate(SCOPE_A);

    expect(undoOutcome).toEqual({ kind: "proceed" });
    const afterUndo = naming.decoded().vaults[SCOPE_A.vaultFolderId];
    expect(afterUndo.canonicalName).toBe("old");
    expect(afterUndo.revision).toBe(3);
    expect(afterUndo.previousName).toBe("new");
    expect(afterUndo.retainedNames).toEqual(["new"]);
    expect(afterUndo.devices).toEqual({ "device-a": 3, "device-b": 2 });
    expect(afterUndo.lastChangeWasUndo).toBe(true);

    // B already followed "new"; the undo puts it back into the waiting row
    // with the previous target, but without a brand-new first-discovery Notice.
    const localB = makeStore(localState({
      deviceId: "device-b",
      confirmedName: "new",
      confirmedRevision: 2,
    }));
    let localNameB = "new";
    const controllerB = new VaultNameFollowingController(
      fakeProvider(naming),
      () => localNameB,
      localB.store,
    );
    expect(await controllerB.evaluate(SCOPE_A)).toEqual({
      kind: "wait-local-rename",
      targetName: "old",
      shouldNotify: false,
    });
    localNameB = "old";
    expect(await controllerB.evaluate(SCOPE_A)).toEqual({ kind: "proceed" });
    expect(naming.decoded().vaults[SCOPE_A.vaultFolderId].retainedNames).toEqual([]);
  });

  it("handles a case-only rename of the same vault without treating its own folder as occupied", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults[SCOPE_A.vaultFolderId] = entry("case", { "device-a": 1 });
    naming.seedRegistry(registry);
    naming.seedFolder(SCOPE_A.vaultFolderId, "case");
    const local = makeStore(localState({ confirmedName: "case", confirmedRevision: 1 }));
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "CASE",
      local.store,
    );

    expect(await controller.evaluate(SCOPE_A)).toEqual({
      kind: "proceed",
      successNoticeName: "CASE",
    });
    expect(naming.decoded().vaults[SCOPE_A.vaultFolderId].canonicalName).toBe("CASE");
    expect(naming.folders.get(SCOPE_A.vaultFolderId)?.name).toBe("CASE");
  });

  it("finishes an interrupted intent when the folder was already renamed", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults[SCOPE_A.vaultFolderId] = entry("old", {
      "device-a": 1,
      "device-b": 1,
    }, {
      intent: {
        revision: 2,
        fromName: "old",
        toName: "new",
        undo: false,
        initiatedBy: "device-a",
      },
    });
    naming.seedRegistry(registry);
    naming.seedFolder(SCOPE_A.vaultFolderId, "new");
    const local = makeStore(localState({ deviceId: "device-b" }));
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "old",
      local.store,
    );

    expect(await controller.evaluate(SCOPE_A)).toEqual({
      kind: "wait-local-rename",
      targetName: "new",
      shouldNotify: true,
    });
    expect(naming.decoded().vaults[SCOPE_A.vaultFolderId].intent).toBeNull();
    expect(naming.renameCalls).toBe(0);
  });

  it("stops for a manual cloud rename without mutating and announces it once", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults[SCOPE_A.vaultFolderId] = entry("recorded", { "device-a": 1 });
    naming.seedRegistry(registry);
    naming.seedFolder(SCOPE_A.vaultFolderId, "manual-name");
    const local = makeStore(localState({ confirmedName: "recorded", confirmedRevision: 1 }));
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "recorded",
      local.store,
    );
    const before = naming.registry?.eTag;

    expect(await controller.evaluate(SCOPE_A)).toEqual({
      kind: "external-cloud-rename",
      canonicalName: "recorded",
      liveName: "manual-name",
      shouldNotify: true,
    });
    expect(await controller.evaluate(SCOPE_A)).toEqual({
      kind: "external-cloud-rename",
      canonicalName: "recorded",
      liveName: "manual-name",
      shouldNotify: false,
    });
    expect(naming.renameCalls).toBe(0);
    expect(naming.registry?.eTag).toBe(before);
    expect(naming.folders.get(SCOPE_A.vaultFolderId)?.name).toBe("manual-name");
  });

  it("does not let a device with no local confirmation force the cloud name", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults[SCOPE_A.vaultFolderId] = entry("cloud-name", {
      "device-a": 1,
    });
    naming.seedRegistry(registry);
    naming.seedFolder(SCOPE_A.vaultFolderId, "cloud-name");
    const local = makeStore(null);
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "local-name",
      local.store,
    );

    expect(await controller.evaluate(SCOPE_A)).toEqual({
      kind: "wait-local-rename",
      targetName: "cloud-name",
      shouldNotify: true,
    });
    expect(naming.folders.get(SCOPE_A.vaultFolderId)?.name).toBe("cloud-name");
    expect(naming.renameCalls).toBe(0);
  });

  it("rejects a malformed registry instead of proceeding on guessed identity", () => {
    const registry = cloneVaultNameRegistry(createVaultNameRegistry());
    registry.vaults[SCOPE_A.vaultFolderId] = entry("same", { d: 1 });
    registry.vaults["vault-b"] = entry("SAME", { e: 1 });
    expect(() => parseVaultNameRegistry(serializeVaultNameRegistry(registry)))
      .toThrow("duplicate name claim");
    expect(() => parseVaultNameRegistry("not json")).toThrow();
  });

  it("restores an externally renamed cloud folder by stable identity and keeps the record", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults[SCOPE_A.vaultFolderId] = entry("recorded", { "device-a": 1 });
    naming.seedRegistry(registry);
    naming.seedFolder(SCOPE_A.vaultFolderId, "manual-name");
    const local = makeStore(localState({ confirmedName: "recorded", confirmedRevision: 1 }));
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "recorded",
      local.store,
    );
    await controller.evaluate(SCOPE_A);
    const before = naming.registry?.eTag;

    await expect(controller.resolveExternalCloudRename(SCOPE_A, "restore"))
      .resolves.toBe("resolved");

    expect(naming.folders.get(SCOPE_A.vaultFolderId)?.name).toBe("recorded");
    expect(naming.registry?.eTag).toBe(before);
    expect(naming.decoded().vaults[SCOPE_A.vaultFolderId].canonicalName).toBe("recorded");
    expect(await controller.evaluate(SCOPE_A)).toEqual({ kind: "proceed" });
    expect(local.state?.externalNoticeFor).toBeNull();
  });

  it("adopts an externally renamed folder through a normal intent and makes this device follow locally", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults[SCOPE_A.vaultFolderId] = entry("recorded", { "device-a": 1 });
    naming.seedRegistry(registry);
    naming.seedFolder(SCOPE_A.vaultFolderId, "manual-name");
    const local = makeStore(localState({ confirmedName: "recorded", confirmedRevision: 1 }));
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "recorded",
      local.store,
    );
    await controller.evaluate(SCOPE_A);

    await expect(controller.resolveExternalCloudRename(SCOPE_A, "adopt"))
      .resolves.toBe("resolved");
    const intent = naming.decoded().vaults[SCOPE_A.vaultFolderId].intent;
    expect(intent).toMatchObject({
      revision: 2,
      fromName: "recorded",
      toName: "manual-name",
      confirmInitiator: false,
    });
    expect(intent?.expectedFolderETag).toBeTruthy();

    expect(await controller.evaluate(SCOPE_A)).toEqual({
      kind: "wait-local-rename",
      targetName: "manual-name",
      shouldNotify: true,
    });
    const saved = naming.decoded().vaults[SCOPE_A.vaultFolderId];
    expect(saved).toMatchObject({
      canonicalName: "manual-name",
      revision: 2,
      previousName: "recorded",
      retainedNames: ["recorded"],
      devices: { "device-a": 1 },
    });
    // Adoption did not pretend this device already had the new local name.
    expect(saved.devices["device-a"]).toBe(1);
  });

  it("refuses adopting a reserved name and refuses restoring into an occupied name", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults[SCOPE_A.vaultFolderId] = entry("recorded", { "device-a": 1 });
    registry.vaults["vault-b"] = entry("other", { "device-b": 1 }, {
      retainedNames: ["taken"],
    });
    naming.seedRegistry(registry);
    naming.seedFolder(SCOPE_A.vaultFolderId, "taken");
    naming.seedFolder("vault-b", "other");
    const local = makeStore(localState({ confirmedName: "recorded", confirmedRevision: 1 }));
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "recorded",
      local.store,
    );
    const before = naming.registry?.eTag;

    await expect(controller.resolveExternalCloudRename(SCOPE_A, "adopt"))
      .resolves.toBe("adopt-occupied");
    expect(naming.registry?.eTag).toBe(before);
    expect(naming.folders.get(SCOPE_A.vaultFolderId)?.name).toBe("taken");

    // Another unregistered live directory already holds this vault's canonical name.
    naming.seedFolder(SCOPE_A.vaultFolderId, "manual-2");
    naming.seedFolder("rogue-vault", "recorded");
    await expect(controller.resolveExternalCloudRename(SCOPE_A, "restore"))
      .resolves.toBe("restore-occupied");
    expect(naming.folders.get(SCOPE_A.vaultFolderId)?.name).toBe("manual-2");
  });

  it("cancels a stale intent when the folder version proves another choice already happened", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults[SCOPE_A.vaultFolderId] = entry("recorded", { "device-a": 1 }, {
      intent: {
        revision: 2,
        fromName: "recorded",
        toName: "adopted",
        undo: false,
        initiatedBy: "device-b",
        expectedFolderETag: "folder-vault-a-1",
        confirmInitiator: false,
      },
    });
    naming.seedRegistry(registry);
    naming.seedFolder(SCOPE_A.vaultFolderId, "recorded");
    naming.folders.get(SCOPE_A.vaultFolderId)!.eTag = "folder-vault-a-restored";
    const local = makeStore(localState({ confirmedName: "recorded", confirmedRevision: 1 }));
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "recorded",
      local.store,
    );

    expect(await controller.evaluate(SCOPE_A)).toEqual({ kind: "proceed" });
    const saved = naming.decoded().vaults[SCOPE_A.vaultFolderId];
    expect(saved.intent).toBeNull();
    expect(saved.canonicalName).toBe("recorded");
    expect(naming.folders.get(SCOPE_A.vaultFolderId)?.name).toBe("recorded");
  });

  it("blocks fresh vault names claimed by canonical, retained, intent or live directory names", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults["vault-a"] = entry("Alpha", { d: 1 }, {
      retainedNames: ["Old Beta"],
      intent: {
        revision: 2,
        fromName: "Alpha",
        toName: "Adopting",
        undo: false,
        initiatedBy: "d",
        confirmInitiator: false,
      },
    });
    naming.seedRegistry(registry);
    naming.seedFolder("vault-a", "Alpha");
    naming.seedFolder("unregistered", "Physical");
    const local = makeStore(null);
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "Fresh",
      local.store,
    );

    await expect(controller.inspectFirstSyncVaultName("fresh"))
      .resolves.toMatchObject({ kind: "create-fresh" });
    for (const blocked of ["alpha", "old beta", "ADOPTING", "physical"]) {
      await expect(controller.inspectFirstSyncVaultName(blocked))
        .resolves.toMatchObject({ kind: "unavailable" });
    }
  });

  it("reports an active case-only repository with the real name and forbids fresh creation", async () => {
    const naming = new FakeNaming();
    naming.seedFolder("notes-id", "Notes");
    naming.seedFolder("archive-id", "Archive");
    naming.liveFolderIds.add("notes-id");
    naming.liveFolderIds.add("archive-id");
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "notes",
      makeStore(null).store,
    );

    await expect(controller.inspectFirstSyncVaultName("notes")).resolves.toEqual({
      kind: "offer",
      repositories: ["Notes", "Archive"],
      canCreateFresh: false,
      caseConflictName: "Notes",
    });
  });

  it("names a retained old name only while the owner's current name is active", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults["vault-b"] = entry("Current", { "device-b": 1 }, {
      revision: 2,
      previousName: "Old Name",
      retainedNames: ["Old Name"],
    });
    naming.seedRegistry(registry);
    naming.seedFolder("vault-b", "Current");
    naming.liveFolderIds.add("vault-b");
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "Old Name",
      makeStore(null).store,
    );

    await expect(controller.inspectFirstSyncVaultName("Old Name")).resolves.toMatchObject({
      kind: "unavailable",
      detail: {
        reason: "retained-name",
        oldName: "Old Name",
        currentName: "Current",
      },
    });

    naming.liveFolderIds.delete("vault-b");
    await expect(controller.inspectFirstSyncVaultName("Old Name")).resolves.toMatchObject({
      kind: "unavailable",
      detail: { reason: "generic", name: "Old Name" },
    });
  });

  it("reports an in-flight rename target separately from an ordinary claim", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults["vault-a"] = entry("Alpha", { d: 1 }, {
      retainedNames: ["Old Beta"],
      intent: {
        revision: 2,
        fromName: "Alpha",
        toName: "Adopting",
        undo: false,
        initiatedBy: "d",
        confirmInitiator: false,
      },
    });
    naming.seedRegistry(registry);
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "Adopting",
      makeStore(null).store,
    );

    await expect(controller.inspectFirstSyncVaultName("Adopting")).resolves.toMatchObject({
      kind: "unavailable",
      detail: { reason: "rename-in-progress", name: "Adopting" },
    });
  });

  it("classifies first-sync names by live repository, empty scaffold, then fresh-name claims", async () => {
    const naming = new FakeNaming();
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "Fresh",
      makeStore(null).store,
    );

    naming.probeStatus = "live";
    naming.seedFolder("vault-a", "Fresh");
    await expect(controller.inspectFirstSyncVaultName("Fresh")).resolves.toMatchObject({ kind: "join-existing" });

    naming.probeStatus = "unknown";
    const before = naming.readCalls;
    await expect(controller.inspectFirstSyncVaultName("Fresh")).resolves.toMatchObject({ kind: "unverified" });
    expect(naming.readCalls).toBe(before);

    naming.probeStatus = "absent";
    await expect(controller.inspectFirstSyncVaultName("Fresh")).resolves.toMatchObject({ kind: "resume-incomplete" });

    naming.folders.clear();
    await expect(controller.inspectFirstSyncVaultName("Fresh")).resolves.toMatchObject({ kind: "create-fresh" });
    expect(naming.probeCalls).toBe(4);
  });

  it("classifies a registered unfinished repository with partial files as resumable", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults["vault-a"] = entry("Fresh", {});
    naming.seedRegistry(registry);
    naming.seedFolder("vault-a", "Fresh");
    naming.seedChildren("vault-a", [
      { name: "files", folder: true },
      { name: ".easy-sync", folder: true },
    ]);
    naming.seedChildren("vault-a/files", [{ name: "note.md" }]);
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "Fresh",
      makeStore(null).store,
    );

    await expect(controller.inspectFirstSyncVaultName("Fresh"))
      .resolves.toMatchObject({ kind: "resume-incomplete" });
  });

  it("reuses the reviewed plan's cloud folder identity instead of re-admitting its name", async () => {
    const naming = new FakeNaming();
    naming.seedFolder("vault-a", "Fresh");
    naming.seedChildren("vault-a", [
      { name: "files", folder: true },
      { name: ".easy-sync", folder: true },
    ]);
    // Any non-protocol control state would make name admission refuse this scaffold.
    naming.seedChildren("vault-a/.easy-sync", [{ name: "baseline.json" }]);
    const restoreOptions: unknown[] = [];
    const provider = fakeProvider(naming) as unknown as {
      restoreVaultScopeByIdentity: (name: string, scope: {
        driveId: string;
        vaultFolderId: string;
        filesRootId: string;
      }, options?: unknown) => Promise<{
        driveId: string;
        vaultFolderId: string;
        filesRootId: string;
      }>;
    };
    provider.restoreVaultScopeByIdentity = async (_name, scope, options) => {
      restoreOptions.push(options);
      return { ...scope };
    };
    const controller = new VaultNameFollowingController(
      provider as never,
      () => "Fresh",
      makeStore(null).store,
    );

    await expect(controller.acquireFirstRemoteScope("Fresh", "existing"))
      .resolves.toEqual({ kind: "name-unavailable", reason: "not-joinable" });
    await expect(acquireFirstRemoteScopeForRound({
      provider: provider as never,
      controller,
      vaultName: "Fresh",
      intent: undefined,
      rsAdoptionPending: false,
      pendingScope: {
        driveId: "drive",
        vaultFolderId: "vault-a",
        filesRootId: "files-a",
      },
    })).resolves.toEqual({
      driveId: "drive",
      vaultFolderId: "vault-a",
      filesRootId: "files-a",
    });
    expect(restoreOptions).toEqual([{ allowCaseOnlyVaultName: true }]);
  });

  it("never falls back to name admission when the pending scope identity is gone", async () => {
    const naming = new FakeNaming();
    naming.seedFolder("vault-a", "Fresh");
    const provider = fakeProvider(naming) as unknown as {
      restoreVaultScopeByIdentity: () => Promise<never>;
    };
    provider.restoreVaultScopeByIdentity = async () => {
      throw new Error("folder gone");
    };
    const controller = new VaultNameFollowingController(
      provider as never,
      () => "Fresh",
      makeStore(null).store,
    );
    const acquire = vi.spyOn(controller, "acquireFirstRemoteScope");

    await expect(acquireFirstRemoteScopeForRound({
      provider: provider as never,
      controller,
      vaultName: "Fresh",
      intent: undefined,
      rsAdoptionPending: false,
      pendingScope: {
        driveId: "drive",
        vaultFolderId: "vault-a",
        filesRootId: "files-a",
      },
    })).rejects.toThrow("folder gone");
    expect(acquire).not.toHaveBeenCalled();
  });

  it("resumes a first-sync scaffold that only gained plugin-owned LAN signaling artifacts", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults["vault-a"] = entry("Fresh", {});
    naming.seedRegistry(registry);
    naming.seedFolder("vault-a", "Fresh");
    naming.seedChildren("vault-a", [
      { name: "files", folder: true },
      { name: ".easy-sync", folder: true },
    ]);
    naming.seedChildren("vault-a/.easy-sync", [
      { name: "lan-pairing-v1.json" },
      { name: "lan-presence", folder: true },
      { name: "lan-signal", folder: true },
    ]);
    const provider = fakeProvider(naming) as unknown as {
      initVaultScope: (name: string) => Promise<unknown>;
    };
    provider.initVaultScope = async () => ({
      driveId: "drive",
      vaultFolderId: "vault-a",
      filesRootId: "files-a",
    });
    const controller = new VaultNameFollowingController(
      provider as never,
      () => "Fresh",
      makeStore(null).store,
    );

    await expect(controller.inspectFirstSyncVaultName("Fresh"))
      .resolves.toMatchObject({ kind: "resume-incomplete" });
    await expect(controller.acquireFirstRemoteScope("Fresh", "existing"))
      .resolves.toMatchObject({ kind: "ready" });
  });

  it("still treats LAN artifacts alongside other control state as blocking", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults["vault-a"] = entry("Fresh", {});
    naming.seedRegistry(registry);
    naming.seedFolder("vault-a", "Fresh");
    naming.seedChildren("vault-a", [
      { name: "files", folder: true },
      { name: ".easy-sync", folder: true },
    ]);
    naming.seedChildren("vault-a/.easy-sync", [
      { name: "lan-pairing-v1.json" },
      { name: "baseline.json" },
    ]);
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "Fresh",
      makeStore(null).store,
    );

    await expect(controller.inspectFirstSyncVaultName("Fresh"))
      .resolves.toMatchObject({
        kind: "unavailable",
        detail: { reason: "abnormal-folder" },
      });
  });

  it("does not let LAN artifacts make an unregistered folder with files resumable", async () => {
    const naming = new FakeNaming();
    naming.seedFolder("vault-a", "Fresh");
    naming.seedChildren("vault-a", [
      { name: "files", folder: true },
      { name: ".easy-sync", folder: true },
    ]);
    naming.seedChildren("vault-a/files", [{ name: "note.md" }]);
    naming.seedChildren("vault-a/.easy-sync", [
      { name: "lan-pairing-v1.json" },
    ]);
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "Fresh",
      makeStore(null).store,
    );

    await expect(controller.inspectFirstSyncVaultName("Fresh"))
      .resolves.toMatchObject({
        kind: "unavailable",
        detail: { reason: "unregistered-folder", name: "Fresh" },
      });
  });

  it("does not claim an unregistered same-name directory that already holds files", async () => {
    const naming = new FakeNaming();
    naming.seedFolder("vault-a", "Fresh");
    naming.seedChildren("vault-a", [
      { name: "files", folder: true },
      { name: ".easy-sync", folder: true },
    ]);
    naming.seedChildren("vault-a/files", [{ name: "note.md" }]);
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "Fresh",
      makeStore(null).store,
    );

    await expect(controller.inspectFirstSyncVaultName("Fresh"))
      .resolves.toMatchObject({
        kind: "unavailable",
        detail: { reason: "unregistered-folder", name: "Fresh" },
      });
  });

  it("does not resume a case-variant unfinished directory as the exact name", async () => {
    const naming = new FakeNaming();
    naming.probeStatus = "absent";
    naming.seedFolder("vault-a", "fresh");
    naming.seedChildren("vault-a", [{ name: "files", folder: true }]);
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "Fresh",
      makeStore(null).store,
    );

    await expect(controller.inspectFirstSyncVaultName("Fresh"))
      .resolves.toMatchObject({
        kind: "unavailable",
        detail: { reason: "abnormal-folder" },
      });
  });

  it("resumes a pristine same-name scaffold even when only its files folder exists", async () => {
    const naming = new FakeNaming();
    naming.seedFolder("vault-a", "Fresh");
    naming.seedChildren("vault-a", [{ name: "files", folder: true }]);
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "Fresh",
      makeStore(null).store,
    );

    await expect(controller.inspectFirstSyncVaultName("Fresh"))
      .resolves.toMatchObject({ kind: "resume-incomplete" });
  });

  it("does not claim a same-name directory with an unexpected root entry", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults["vault-a"] = entry("Fresh", {});
    naming.seedRegistry(registry);
    naming.seedFolder("vault-a", "Fresh");
    naming.seedChildren("vault-a", [
      { name: "files", folder: true },
      { name: "notes.md" },
    ]);
    naming.seedChildren("vault-a/files", [{ name: "note.md" }]);
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "Fresh",
      makeStore(null).store,
    );

    await expect(controller.inspectFirstSyncVaultName("Fresh"))
      .resolves.toMatchObject({
        kind: "unavailable",
        detail: { reason: "abnormal-folder" },
      });
  });

  it("refuses to resume a registered unfinished repository carrying old control state", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults["vault-a"] = entry("Fresh", {});
    naming.seedRegistry(registry);
    naming.seedFolder("vault-a", "Fresh");
    naming.seedChildren("vault-a", [
      { name: "files", folder: true },
      { name: ".easy-sync", folder: true },
    ]);
    naming.seedChildren("vault-a/files", [{ name: "note.md" }]);
    naming.seedChildren("vault-a/.easy-sync", [{ name: "baseline.json" }]);
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "Fresh",
      makeStore(null).store,
    );

    await expect(controller.inspectFirstSyncVaultName("Fresh"))
      .resolves.toMatchObject({
        kind: "unavailable",
        detail: { reason: "abnormal-folder" },
      });
  });

  it("refuses to resume a registered directory whose name record is no longer initial", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults["vault-a"] = entry("Fresh", { "device-a": 2 }, {
      revision: 2,
      previousName: "Old",
      retainedNames: ["Old"],
    });
    naming.seedRegistry(registry);
    naming.seedFolder("vault-a", "Fresh");
    naming.seedChildren("vault-a", [
      { name: "files", folder: true },
      { name: ".easy-sync", folder: true },
    ]);
    naming.seedChildren("vault-a/files", [{ name: "note.md" }]);
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "Fresh",
      makeStore(null).store,
    );

    await expect(controller.inspectFirstSyncVaultName("Fresh"))
      .resolves.toMatchObject({
        kind: "unavailable",
        detail: { reason: "abnormal-folder" },
      });
  });

  it("treats a failed same-name scaffold read as unverified, not empty", async () => {
    const naming = new FakeNaming();
    naming.seedFolder("vault-a", "Fresh");
    naming.seedChildren("vault-a", [{ name: "files", folder: true }]);
    naming.childReadFailures.add("vault-a/files");
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "Fresh",
      makeStore(null).store,
    );

    await expect(controller.inspectFirstSyncVaultName("Fresh"))
      .resolves.toMatchObject({ kind: "unverified" });
  });

  it("keeps a name reserved by another vault unavailable even when an empty folder exists", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults["other-vault"] = entry("Fresh", { "device-b": 1 });
    naming.seedRegistry(registry);
    naming.seedFolder("vault-a", "Fresh");
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "Fresh",
      makeStore(null).store,
    );

    await expect(controller.inspectFirstSyncVaultName("Fresh"))
      .resolves.toMatchObject({ kind: "unavailable" });
  });

  it("keeps a reserved-only first-sync name unavailable when the live name probe is absent", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults["vault-a"] = entry("Fresh", { "device-a": 1 });
    naming.seedRegistry(registry);
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "Fresh",
      makeStore(null).store,
    );

    await expect(controller.inspectFirstSyncVaultName("Fresh")).resolves.toMatchObject({
      kind: "unavailable",
      detail: { reason: "generic", name: "Fresh" },
    });
  });

  it("refuses fresh scope creation for a case-variant directory or a claimed name without calling create", async () => {
    const naming = new FakeNaming();
    naming.seedFolder("vault-a", "fresh");
    const registry = createVaultNameRegistry();
    registry.vaults["other-vault"] = entry("Old Name", { "device-b": 1 });
    naming.seedRegistry(registry);
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "Fresh",
      makeStore(null).store,
    );

    await expect(controller.beginFreshVaultScope("Fresh")).resolves.toEqual({
      kind: "name-unavailable",
      reason: "claimed",
    });
    naming.folders.clear();
    await expect(controller.beginFreshVaultScope("Old Name")).resolves.toEqual({
      kind: "name-unavailable",
      reason: "claimed",
    });
    expect(naming.freshCreateCalls).toBe(0);
  });

  it("returns name-taken when the exclusive create loses a directory race", async () => {
    const naming = new FakeNaming();
    naming.freshCreateStatus = "name-taken";
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "Fresh",
      makeStore(null).store,
    );

    await expect(controller.beginFreshVaultScope("Fresh")).resolves.toEqual({
      kind: "name-unavailable",
      reason: "name-taken",
    });
    expect(naming.freshCreateCalls).toBe(1);
    expect(naming.folders.size).toBe(0);
  });

  it("keeps name-listing and join failures as errors instead of claiming the name is occupied", async () => {
    const naming = new FakeNaming();
    naming.listVaultDirectories = async () => {
      throw new Error("network down");
    };
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "Fresh",
      makeStore(null).store,
    );
    await expect(controller.beginFreshVaultScope("Fresh"))
      .rejects.toThrow("network down");
    expect(naming.freshCreateCalls).toBe(0);

    const liveNaming = new FakeNaming();
    liveNaming.probeStatus = "live";
    const provider = fakeProvider(liveNaming) as unknown as {
      initVaultScope: (name: string) => Promise<unknown>;
    };
    provider.initVaultScope = async () => {
      throw new Error("auth expired");
    };
    const liveController = new VaultNameFollowingController(
      provider as never,
      () => "Fresh",
      makeStore(null).store,
    );
    await expect(liveController.acquireFirstRemoteScope("Fresh", "existing"))
      .rejects.toThrow("auth expired");

    const unknownNaming = new FakeNaming();
    unknownNaming.probeStatus = "unknown";
    const unknownController = new VaultNameFollowingController(
      fakeProvider(unknownNaming),
      () => "Fresh",
      makeStore(null).store,
    );
    await expect(unknownController.acquireFirstRemoteScope("Fresh", "existing"))
      .rejects.toThrow("could not be verified");
  });

  it("returns a created first remote scope only through the exclusive provider path", async () => {
    const naming = new FakeNaming();
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "Fresh",
      makeStore(null).store,
    );

    await expect(controller.beginFreshVaultScope("Fresh")).resolves.toEqual({
      kind: "ready",
      scope: {
        driveId: "drive",
        vaultFolderId: "fresh-1",
        filesRootId: "files-fresh-1",
      },
    });
    expect(naming.freshCreateCalls).toBe(1);
  });

  it("removes a reset device from the waiting set and releases confirmed old names", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults[SCOPE_A.vaultFolderId] = entry("new", {
      "device-a": 2,
      "device-b": 1,
    }, {
      revision: 2,
      previousName: "old",
      retainedNames: ["old"],
    });
    naming.seedRegistry(registry);
    naming.seedFolder(SCOPE_A.vaultFolderId, "new");
    const local = makeStore(localState({ deviceId: "device-b" }));
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "old",
      local.store,
    );

    await controller.unregisterCurrentDevice();

    const saved = naming.decoded().vaults[SCOPE_A.vaultFolderId];
    expect(saved.devices).toEqual({ "device-a": 2 });
    expect(saved.retainedNames).toEqual([]);
    expect(local.state?.scopeKey).toBe("");
    expect(local.state?.deviceId).toBe("device-b");
  });
});

describe("vault name following — confirmation and undo guards", () => {
  it("reuses the optimistic registry snapshot after its own writes", async () => {
    const naming = new FakeNaming();
    naming.seedFolder(SCOPE_A.vaultFolderId, "old");
    const local = makeStore(null);
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "old",
      local.store,
    );

    await expect(controller.evaluate(SCOPE_A)).resolves.toEqual({ kind: "proceed" });

    expect(naming.readCalls).toBe(1);
    expect(naming.updateCalls).toBe(1);
    expect(Object.values(naming.decoded().vaults[SCOPE_A.vaultFolderId].devices))
      .toEqual([1]);
  });

  it("treats a third case variant as a normal rename, not an undo", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults[SCOPE_A.vaultFolderId] = entry("vault", { "device-a": 2 }, {
      revision: 2,
      previousName: "Vault",
    });
    naming.seedRegistry(registry);
    naming.seedFolder(SCOPE_A.vaultFolderId, "vault");
    const local = makeStore(localState({
      confirmedName: "vault",
      confirmedRevision: 2,
    }));
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "VAULT",
      local.store,
    );

    const outcome = await controller.evaluate(SCOPE_A);

    expect(outcome).toEqual({ kind: "proceed", successNoticeName: "VAULT" });
    const saved = naming.decoded().vaults[SCOPE_A.vaultFolderId];
    expect(saved.canonicalName).toBe("VAULT");
    expect(saved.lastChangeWasUndo).toBe(false);
  });

  it("clamps a stale local confirmed revision when the shared registry is rebuilt", async () => {
    const naming = new FakeNaming();
    naming.seedFolder(SCOPE_A.vaultFolderId, "same");
    const local = makeStore(localState({
      confirmedName: "same",
      confirmedRevision: 3,
    }));
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "same",
      local.store,
    );

    await expect(controller.evaluate(SCOPE_A)).resolves.toEqual({ kind: "proceed" });

    const saved = naming.decoded().vaults[SCOPE_A.vaultFolderId];
    expect(saved.revision).toBe(1);
    expect(saved.devices).toEqual({ "device-a": 1 });
    expect(local.state?.confirmedRevision).toBe(1);
  });

  it("does not re-add an initiator that reset or unregistered while its intent was in flight", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults[SCOPE_A.vaultFolderId] = entry("old", { "device-b": 1 }, {
      intent: {
        revision: 2,
        fromName: "old",
        toName: "new",
        undo: false,
        initiatedBy: "device-a",
        expectedFolderETag: "folder-vault-a-1",
        confirmInitiator: true,
      },
    });
    naming.seedRegistry(registry);
    naming.seedFolder(SCOPE_A.vaultFolderId, "new");
    const local = makeStore(localState({ deviceId: "device-b" }));
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "old",
      local.store,
    );

    await expect(controller.evaluate(SCOPE_A)).resolves.toMatchObject({
      kind: "wait-local-rename",
    });

    const saved = naming.decoded().vaults[SCOPE_A.vaultFolderId];
    expect(saved.canonicalName).toBe("new");
    expect(saved.devices).not.toHaveProperty("device-a");
    expect(saved.retainedNames).toEqual(["old"]);
  });

  it("hands a missing cloud repository's name registration to the newly created identity", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults[SCOPE_A.vaultFolderId] = entry("安卓手机测试仓库", {
      "device-a": 2,
      "device-b": 2,
    }, {
      revision: 2,
      previousName: "旧名字",
      retainedNames: ["旧名字"],
    });
    naming.seedRegistry(registry);
    const newVaultId = "new-vault-id";
    const newFilesId = "new-files-id";
    naming.seedFolder(newVaultId, "安卓手机测试仓库");
    const local = makeStore(localState({
      confirmedName: "安卓手机测试仓库",
      confirmedRevision: 2,
    }));
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "安卓手机测试仓库",
      local.store,
    );

    await controller.transferMissingVaultRegistration({
      previousVaultId: SCOPE_A.vaultFolderId,
      nextVaultId: newVaultId,
      nextName: "安卓手机测试仓库",
    });

    const transferred = naming.decoded();
    expect(transferred.vaults[SCOPE_A.vaultFolderId]).toBeUndefined();
    expect(transferred.vaults[newVaultId]).toEqual({
      ...entry("安卓手机测试仓库", { "device-a": 2, "device-b": 2 }, {
        revision: 2,
        previousName: "旧名字",
        retainedNames: ["旧名字"],
      }),
    });
    expect(naming.updateCalls).toBe(1);

    const newScope = {
      ...SCOPE_A,
      vaultFolderId: newVaultId,
      filesRootId: newFilesId,
    };
    await expect(controller.evaluate(newScope)).resolves.toEqual({
      kind: "proceed",
    });
  });

  it("treats a legacy percent-encoded folder as its display name at the rename gate", async () => {
    const legacyRaw = encodeURIComponent("中文库");
    const naming = new FakeNaming();
    naming.seedFolder(SCOPE_A.vaultFolderId, legacyRaw);
    const local = makeStore(null);
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "中文库",
      local.store,
    );

    await expect(controller.evaluate(SCOPE_A)).resolves.toEqual({ kind: "proceed" });

    const saved = naming.decoded().vaults[SCOPE_A.vaultFolderId];
    expect(saved.canonicalName).toBe("中文库");
    expect(naming.folders.get(SCOPE_A.vaultFolderId)?.name).toBe(legacyRaw);
    expect(naming.renameCalls).toBe(0);
    expect(local.state).toMatchObject({
      confirmedName: "中文库",
      confirmedRevision: 1,
      waitNoticeActive: false,
    });
  });

  it("normalizes a previously written legacy registry record instead of blocking the gate", async () => {
    const legacyRaw = encodeURIComponent("中文库");
    const naming = new FakeNaming();
    naming.registry = {
      id: "registry-id",
      eTag: "reg-legacy",
      content: JSON.stringify({
        version: 1,
        vaults: {
          [SCOPE_A.vaultFolderId]: {
            canonicalName: legacyRaw,
            revision: 1,
            previousName: null,
            retainedNames: [],
            devices: { "device-a": 1 },
            intent: null,
            lastChangeWasUndo: false,
          },
        },
      }),
    };
    naming.seedFolder(SCOPE_A.vaultFolderId, legacyRaw);
    const local = makeStore(localState({
      confirmedName: "中文库",
      confirmedRevision: 1,
    }));
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "中文库",
      local.store,
    );

    await expect(controller.evaluate(SCOPE_A)).resolves.toEqual({ kind: "proceed" });
    expect(naming.decoded().vaults[SCOPE_A.vaultFolderId].canonicalName).toBe("中文库");
    expect(naming.renameCalls).toBe(0);
  });

  it("counts another vault's legacy-encoded folder as occupying the rename target", async () => {
    const naming = new FakeNaming();
    const registry = createVaultNameRegistry();
    registry.vaults[SCOPE_A.vaultFolderId] = entry("old", { "device-a": 1 });
    naming.seedRegistry(registry);
    naming.seedFolder(SCOPE_A.vaultFolderId, "old");
    naming.seedFolder("legacy-other", encodeURIComponent("新名"));
    const local = makeStore(localState({
      deviceId: "device-a",
      confirmedName: "old",
      confirmedRevision: 1,
    }));
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "新名",
      local.store,
    );

    await expect(controller.evaluate(SCOPE_A)).resolves.toEqual({
      kind: "rename-occupied",
      targetName: "新名",
      originalName: "old",
      shouldNotify: true,
    });
    expect(naming.renameCalls).toBe(0);
    expect(naming.folders.get(SCOPE_A.vaultFolderId)?.name).toBe("old");
  });

  it("rejects fresh creation when only a legacy-encoded live folder owns the name", async () => {
    const naming = new FakeNaming();
    naming.seedFolder("legacy-other", encodeURIComponent("新名字"));
    const controller = new VaultNameFollowingController(
      fakeProvider(naming),
      () => "任何库",
      makeStore(null).store,
    );

    await expect(controller.beginFreshVaultScope("新名字")).resolves.toEqual({
      kind: "name-unavailable",
      reason: "claimed",
    });
    expect(naming.freshCreateCalls).toBe(0);
  });
});
