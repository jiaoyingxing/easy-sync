// F57 行为钉：已提交远端索引里的条目，只有「云端确实没有」才允许被丢掉。
//
// 现场来源：某设备索引丢了 7 条仍然活着的条目（云端 id／eTag 与锚点逐字一致、另一台
// 开了自动跟随删除的设备上一直在），于是计划反复产「删本机」，用户点哪个出口都收不掉。
// 本轮把这类丢失挡在写入之前：被移除但本机仍在的条目，先按路径看一眼云端。

import { describe, expect, it } from "vitest";
import {
  keepFolderRemovalsTheCloudStillHas,
  keepRemovalsTheCloudStillHas,
  retainMissingAncestorFolders,
} from "../src/sync/remote-removal-verification";
import { projectRemoteIndexV2 } from "../src/sync/remote-index-v2";
import {
  addShapeDevice,
  createShapeWorld,
  roundHadZeroActions,
} from "./helpers/sync-shape-sequence-harness";

const pathOf = (entry: { path: string }) => entry.path;

function verify(
  input: {
    next?: string[];
    committed?: string[];
    local?: string[];
    live?: string[];
    readFails?: boolean;
  } = {},
) {
  const next = input.next ?? [];
  const committed = input.committed ?? [];
  const local = new Set(input.local ?? []);
  const live = new Set(input.live ?? []);
  const reads: string[][] = [];
  return {
    reads,
    run: () => keepRemovalsTheCloudStillHas({
      nextEntries: next.map((path) => ({ path, driveId: path })),
      committedEntries: committed.map((path) => ({ path, driveId: path })),
      isPathIncluded: () => true,
      isLocalPresent: async (path) => local.has(path),
      readLive: async (paths) => {
        reads.push([...paths]);
        if (input.readFails === true) throw new Error("network down");
        return new Map(paths.map((path) => [path, live.has(path) ? { eTag: "x" } : null]));
      },
    }),
  };
}

describe("keepRemovalsTheCloudStillHas", () => {
  it("keeps a removal the cloud still holds", async () => {
    const harness = verify({
      committed: ["笔记/a.md", "笔记/b.md"],
      local: ["笔记/a.md"],
      live: ["笔记/a.md"],
    });
    const result = await harness.run();

    expect(harness.reads).toEqual([["笔记/a.md"]]);
    expect(result.kept.map(pathOf)).toEqual(["笔记/a.md"]);
    expect(result.entries.map(pathOf)).toEqual(["笔记/a.md"]);
  });

  it("lets the removal through when the cloud really no longer has it", async () => {
    const harness = verify({ committed: ["笔记/a.md"], local: ["笔记/a.md"], live: [] });
    const result = await harness.run();

    expect(harness.reads).toEqual([["笔记/a.md"]]);
    expect(result.kept).toEqual([]);
    expect(result.entries).toEqual([]);
  });

  it("spends no cloud read on removals whose local file is gone", async () => {
    const harness = verify({ committed: ["笔记/a.md"], local: [], live: ["笔记/a.md"] });
    const result = await harness.run();

    expect(harness.reads).toEqual([]);
    expect(result.entries).toEqual([]);
  });

  it("treats an oversized removal batch as a bulk change", async () => {
    const committed = Array.from(
      { length: 500 },
      (_unused, index) => `笔记/${index}.md`,
    );
    const harness = verify({ committed, local: committed, live: committed });
    const result = await harness.run();

    expect(result.skippedForVolume).toBe(true);
    expect(harness.reads).toEqual([]);
    expect(result.entries).toEqual([]);
  });

  it("applies the verification limit to local-present candidates, not every removed entry", async () => {
    // Only entries whose local copy still exists need the live check. A big
    // batch made of remote-only paths must not exempt the one local file from
    // verification when the cloud still holds it.
    const committed = Array.from(
      { length: 201 },
      (_unused, index) => `笔记/${index}.md`,
    );
    const local = [committed[0]!];
    const harness = verify({
      committed,
      local,
      live: local,
    });

    const result = await harness.run();

    expect(harness.reads).toEqual([local]);
    expect(result.skippedForVolume).toBe(false);
    expect(result.kept.map(pathOf)).toEqual(local);
    expect(result.entries.map(pathOf)).toEqual(local);
  });

  it("commits as before when the cloud read fails", async () => {
    const harness = verify({
      committed: ["笔记/a.md"],
      local: ["笔记/a.md"],
      live: ["笔记/a.md"],
      readFails: true,
    });
    const result = await harness.run();

    expect(result.kept).toEqual([]);
    expect(result.entries).toEqual([]);
  });

  it("does nothing when the commit removes no entry", async () => {
    const harness = verify({ next: ["笔记/a.md"], committed: ["笔记/a.md"], local: ["笔记/a.md"] });
    const result = await harness.run();

    expect(harness.reads).toEqual([]);
    expect(result.entries.map(pathOf)).toEqual(["笔记/a.md"]);
  });
});

function verifyFolders(
  input: {
    next?: Array<string | { path: string; driveId?: string }>;
    committed?: Array<string | { path: string; driveId?: string }>;
    local?: string[];
    live?: Record<string, boolean | null>;
    liveThrows?: string[];
    localThrows?: string[];
  } = {},
) {
  const normalize = (folders: Array<string | { path: string; driveId?: string }>) =>
    folders.map((folder) => ({
      path: typeof folder === "string" ? folder : folder.path,
      driveId: typeof folder === "string" ? folder : folder.driveId ?? folder.path,
    }));
  const next = normalize(input.next ?? []);
  const committed = normalize(input.committed ?? []);
  const local = new Set(input.local ?? []);
  const reads: string[] = [];
  return {
    reads,
    run: () => keepFolderRemovalsTheCloudStillHas({
      nextFolders: next,
      committedFolders: committed,
      isLocalFolderPresent: async (path) => {
        if (input.localThrows?.includes(path)) throw new Error("local stat failed");
        return local.has(path);
      },
      readLiveFolder: async (folder) => {
        reads.push(folder.driveId);
        if (input.liveThrows?.includes(folder.driveId)) {
          throw new Error("remote read failed");
        }
        return input.live?.[folder.driveId] ?? null;
      },
    }),
  };
}

describe("keepFolderRemovalsTheCloudStillHas", () => {
  it("keeps a folder removal the cloud still holds", async () => {
    const harness = verifyFolders({
      committed: ["笔记", "笔记/sub"],
      local: ["笔记", "笔记/sub"],
      live: { "笔记": true, "笔记/sub": true },
    });
    const result = await harness.run();

    expect(harness.reads).toEqual(["笔记", "笔记/sub"]);
    expect(result.kept.map(pathOf)).toEqual(["笔记", "笔记/sub"]);
    expect(result.folders.map(pathOf)).toEqual(["笔记", "笔记/sub"]);
    expect(result.checked).toBe(2);
  });

  it("lets the removal through when the cloud really no longer has the folder", async () => {
    const harness = verifyFolders({
      committed: ["笔记"],
      local: ["笔记"],
      live: { "笔记": false },
    });
    const result = await harness.run();

    expect(harness.reads).toEqual(["笔记"]);
    expect(result.kept).toEqual([]);
    expect(result.folders).toEqual([]);
    expect(result.checked).toBe(1);
  });

  it("spends no cloud read on folders whose local folder is gone", async () => {
    const harness = verifyFolders({
      committed: ["笔记"],
      local: [],
      live: { "笔记": true },
    });
    const result = await harness.run();

    expect(harness.reads).toEqual([]);
    expect(result.kept).toEqual([]);
    expect(result.checked).toBe(0);
  });

  it("keeps a folder when the cloud answer is unknown or the read fails", async () => {
    const harness = verifyFolders({
      committed: ["笔记", "笔记/sub"],
      local: ["笔记", "笔记/sub"],
      live: { "笔记": null },
      liveThrows: ["笔记/sub"],
    });
    const result = await harness.run();

    expect(harness.reads).toEqual(["笔记", "笔记/sub"]);
    expect(result.kept.map(pathOf)).toEqual(["笔记", "笔记/sub"]);
    expect(result.skippedForVolume).toBe(false);
  });

  it("treats an unknown local folder inspection as presence and verifies the cloud", async () => {
    const harness = verifyFolders({
      committed: ["笔记"],
      local: [],
      localThrows: ["笔记"],
      live: { "笔记": true },
    });
    const result = await harness.run();

    expect(harness.reads).toEqual(["笔记"]);
    expect(result.kept.map(pathOf)).toEqual(["笔记"]);
  });

  it("treats an oversized folder removal batch as a bulk change", async () => {
    const committed = Array.from(
      { length: 201 },
      (_unused, index) => `笔记/${index}`,
    );
    const harness = verifyFolders({
      committed,
      local: committed,
      live: Object.fromEntries(committed.map((path) => [path, true])),
    });
    const result = await harness.run();

    expect(result.skippedForVolume).toBe(true);
    expect(harness.reads).toEqual([]);
    expect(result.kept).toEqual([]);
    expect(result.folders).toEqual([]);
  });

  it("does not treat a moved or renamed folder identity as a removal", async () => {
    const harness = verifyFolders({
      next: [{ path: "笔记2", driveId: "folder-1" }],
      committed: [{ path: "笔记", driveId: "folder-1" }],
      local: ["笔记"],
      live: { "folder-1": true },
    });
    const result = await harness.run();

    expect(harness.reads).toEqual([]);
    expect(result.kept).toEqual([]);
    expect(result.folders.map(pathOf)).toEqual(["笔记2"]);
  });

  it("does not keep a removed folder whose path is still occupied up to case folding", async () => {
    const harness = verifyFolders({
      next: [{ path: "notes", driveId: "folder-new" }],
      committed: [{ path: "Notes", driveId: "folder-old" }],
      local: ["Notes"],
      live: { "folder-old": true },
    });
    const result = await harness.run();

    expect(harness.reads).toEqual([]);
    expect(result.kept).toEqual([]);
    expect(result.folders.map((folder) => folder.driveId)).toEqual(["folder-new"]);
  });

});

const ancestorFolder = (path: string, driveId: string, parentId: string) => ({
  path,
  driveId,
  parentId,
});

describe("retainMissingAncestorFolders", () => {
  const root = "files-root";
  const notes = ancestorFolder("笔记", "folder-notes", root);
  const sub = ancestorFolder("笔记/sub", "folder-sub", "folder-notes");
  const other = ancestorFolder("其他", "folder-other", root);

  it("restores missing parent and grandparent folders for a kept file", () => {
    const retained = retainMissingAncestorFolders({
      entries: [{ parentId: "folder-sub" }],
      folders: [],
      committedFolders: [notes, sub, other],
      filesRootId: root,
    });

    expect(retained.map(pathOf).sort()).toEqual(["笔记", "笔记/sub"]);
  });

  it("walks through a present parent to restore its missing ancestor without duplicating it", () => {
    const retained = retainMissingAncestorFolders({
      entries: [{ parentId: "folder-sub" }],
      folders: [sub],
      committedFolders: [notes, sub],
      filesRootId: root,
    });

    expect(retained.map(pathOf)).toEqual(["笔记/sub", "笔记"]);
    expect(retained[0]).toBe(sub);
  });

  it("restores shared ancestors once for several kept files", () => {
    const retained = retainMissingAncestorFolders({
      entries: [{ parentId: "folder-sub" }, { parentId: "folder-sub" }, { parentId: "folder-notes" }],
      folders: [],
      committedFolders: [notes, sub],
      filesRootId: root,
    });

    expect(retained).toHaveLength(2);
  });

  it("does not restore folders that are not ancestors of any kept file", () => {
    const retained = retainMissingAncestorFolders({
      entries: [{ parentId: "folder-sub" }],
      folders: [],
      committedFolders: [notes, sub, other],
      filesRootId: root,
    });

    expect(retained.map((folder) => folder.driveId)).not.toContain("folder-other");
  });

  it("refuses to restore an ancestor whose path is already occupied by another identity", () => {
    const replacement = ancestorFolder("笔记", "folder-replacement", root);
    const retained = retainMissingAncestorFolders({
      entries: [{ parentId: "folder-notes" }],
      folders: [replacement],
      committedFolders: [notes],
      filesRootId: root,
    });

    expect(retained.map((folder) => folder.driveId)).toEqual(["folder-replacement"]);
  });

  it("does not append a partial ancestor chain when a higher ancestor is unavailable", () => {
    const retained = retainMissingAncestorFolders({
      entries: [{ parentId: "folder-sub" }],
      folders: [],
      committedFolders: [sub],
      filesRootId: root,
    });

    expect(retained).toEqual([]);
  });

  it("restores missing ancestors for a retained folder with no file entries", () => {
    const retained = retainMissingAncestorFolders({
      entries: [],
      folders: [sub],
      committedFolders: [notes, sub],
      filesRootId: root,
    });

    expect(retained.map(pathOf)).toEqual(["笔记/sub", "笔记"]);
  });

  it("does nothing when no retained item has a parent chain to restore", () => {
    const folders = [notes];
    const retained = retainMissingAncestorFolders({
      entries: [{}, { parentId: root }],
      folders,
      committedFolders: [notes, sub],
      filesRootId: root,
    });

    expect(retained).toEqual(folders);
    expect(retained).not.toBe(folders);
  });
});

describe("recovered deletion claim in the incremental feed (F57)", () => {
  it("keeps the live file instead of manufacturing a delete-local row", async () => {
    const world = createShapeWorld({
      files: { "笔记/a.md": "a", "笔记/b.md": "b" },
    });
    const device = await addShapeDevice(world, "device-f57");
    await device.runRound();

    const ids = world.snapshot().ids;
    const fileId = ids.get("笔记/a.md");
    const folderId = ids.get("笔记");
    expect(fileId).toBeDefined();
    expect(folderId).toBeDefined();

    // The field shape: the incremental feed claims a file was deleted while the
    // cloud still holds it byte-for-byte.
    const provider = (device.executor as unknown as {
      provider: {
        getDelta: (
          vaultName: string,
          deltaLink?: string,
        ) => Promise<{ value: unknown[]; "@odata.deltaLink": string }>;
      };
    }).provider;
    const original = provider.getDelta.bind(provider);
    provider.getDelta = async (vaultName: string, deltaLink?: string) => deltaLink
      ? {
          value: [{
            id: fileId,
            name: "a.md",
            deleted: { state: "deleted" },
            parentReference: { id: folderId },
          }],
          "@odata.deltaLink": "https://graph.example/f57",
        }
      : original(vaultName, undefined);

    const round = await device.runRound();
    expect(round.deleted).toBe(0);
    expect(round.errors).toBe(0);
    expect(device.hasLocalFile("笔记/a.md")).toBe(true);
    expect(device.state.pendingRemoteDeletes).toHaveLength(0);
    expect(device.remoteView().files.has("笔记/a.md")).toBe(true);

    const settled = await device.runRound();
    expect(roundHadZeroActions(settled)).toBe(true);
    expect(device.state.pendingRemoteDeletes).toHaveLength(0);
  }, 120_000);
});

describe("recovered folder deletion claim in the incremental feed (F-A P1)", () => {
  it("keeps a live folder and its kept children instead of failing the remote commit", async () => {
    const world = createShapeWorld({
      files: { "笔记/a.md": "a", "笔记/sub/b.md": "b" },
    });
    const device = await addShapeDevice(world, "device-fa-folder");
    await device.runRound();

    const ids = world.snapshot().ids;
    const folderId = ids.get("笔记");
    const subFolderId = ids.get("笔记/sub");
    const fileId = ids.get("笔记/a.md");
    const subFileId = ids.get("笔记/sub/b.md");
    expect(folderId).toBeDefined();
    expect(subFolderId).toBeDefined();
    expect(fileId).toBeDefined();
    expect(subFileId).toBeDefined();

    const provider = (device.executor as unknown as {
      provider: {
        getDelta: (
          vaultName: string,
          deltaLink?: string,
        ) => Promise<{ value: unknown[]; "@odata.deltaLink": string }>;
      };
    }).provider;
    const original = provider.getDelta.bind(provider);
    // The same loss event claims the live folder tree and both live files were
    // deleted. The cloud still holds every one of them.
    provider.getDelta = async (vaultName: string, deltaLink?: string) => deltaLink
      ? {
          value: [
            { id: folderId, name: "", deleted: { state: "deleted" } },
            { id: subFolderId, name: "", deleted: { state: "deleted" } },
            { id: fileId, name: "", deleted: { state: "deleted" } },
            { id: subFileId, name: "", deleted: { state: "deleted" } },
          ],
          "@odata.deltaLink": "https://graph.example/fa-folder-loss",
        }
      : original(vaultName, undefined);

    const round = await device.runRound();
    expect(round.errors).toBe(0);
    expect(round.deleted).toBe(0);
    expect(device.hasLocalFile("笔记/a.md")).toBe(true);
    expect(device.hasLocalFile("笔记/sub/b.md")).toBe(true);
    expect(device.state.pendingRemoteDeletes).toHaveLength(0);
    const view = device.remoteView();
    expect(view.files.has("笔记/a.md")).toBe(true);
    expect(view.files.has("笔记/sub/b.md")).toBe(true);
    expect(view.folders).toEqual(expect.arrayContaining(["笔记", "笔记/sub"]));
    const envelope = device.state.getCommittedV2Envelope();
    expect(envelope).not.toBeNull();
    expect(() => projectRemoteIndexV2(envelope!.remoteIndex)).not.toThrow();

    const settled = await device.runRound();
    expect(settled.errors).toBe(0);
    expect(roundHadZeroActions(settled)).toBe(true);
    expect(device.state.pendingRemoteDeletes).toHaveLength(0);
    expect(device.remoteView().folders).toEqual(expect.arrayContaining(["笔记", "笔记/sub"]));
  }, 120_000);

  it("keeps a live empty folder claimed deleted while it still exists locally", async () => {
    const world = createShapeWorld({ files: {}, folders: ["空笔记"] });
    const device = await addShapeDevice(world, "device-fa-empty-folder");
    await device.runRound();

    const folderId = world.snapshot().ids.get("空笔记");
    expect(folderId).toBeDefined();
    const provider = (device.executor as unknown as {
      provider: {
        getDelta: (
          vaultName: string,
          deltaLink?: string,
        ) => Promise<{ value: unknown[]; "@odata.deltaLink": string }>;
      };
    }).provider;
    const original = provider.getDelta.bind(provider);
    provider.getDelta = async (vaultName: string, deltaLink?: string) => deltaLink
      ? {
          value: [{ id: folderId, name: "", deleted: { state: "deleted" } }],
          "@odata.deltaLink": "https://graph.example/fa-empty-folder-loss",
        }
      : original(vaultName, undefined);

    const round = await device.runRound();
    expect(round.errors).toBe(0);
    expect(round.deleted).toBe(0);
    expect(device.remoteView().folders).toContain("空笔记");
    expect(device.state.pendingRemoteDeletes).toHaveLength(0);
    const settled = await device.runRound();
    expect(settled.errors).toBe(0);
    expect(roundHadZeroActions(settled)).toBe(true);
    expect(device.remoteView().folders).toContain("空笔记");
  }, 120_000);

  it("restores the ancestor folder of a kept child even when the local folder entry is missing", async () => {
    const world = createShapeWorld({ files: { "笔记/a.md": "a" } });
    const device = await addShapeDevice(world, "device-fa-kept-ancestor");
    await device.runRound();
    device.localFolders.delete("笔记");

    const ids = world.snapshot().ids;
    const folderId = ids.get("笔记");
    const fileId = ids.get("笔记/a.md");
    expect(folderId).toBeDefined();
    expect(fileId).toBeDefined();
    const provider = (device.executor as unknown as {
      provider: {
        getDelta: (
          vaultName: string,
          deltaLink?: string,
        ) => Promise<{ value: unknown[]; "@odata.deltaLink": string }>;
      };
    }).provider;
    const original = provider.getDelta.bind(provider);
    provider.getDelta = async (vaultName: string, deltaLink?: string) => deltaLink
      ? {
          value: [
            { id: folderId, name: "", deleted: { state: "deleted" } },
            { id: fileId, name: "", deleted: { state: "deleted" } },
          ],
          "@odata.deltaLink": "https://graph.example/fa-kept-ancestor",
        }
      : original(vaultName, undefined);

    const round = await device.runRound();
    expect(round.errors).toBe(0);
    expect(round.deleted).toBe(0);
    expect(device.hasLocalFile("笔记/a.md")).toBe(true);
    const view = device.remoteView();
    expect(view.files.has("笔记/a.md")).toBe(true);
    expect(view.folders).toContain("笔记");
    expect(() => projectRemoteIndexV2(
      device.state.getCommittedV2Envelope()!.remoteIndex,
    )).not.toThrow();
    const settled = await device.runRound();
    expect(settled.errors).toBe(0);
    expect(roundHadZeroActions(settled)).toBe(true);
    expect(device.remoteView().folders).toContain("笔记");
  }, 120_000);

  it("keeps a live folder when the cloud liveness read fails (unknown stays conservative)", async () => {
    const world = createShapeWorld({ files: { "笔记/a.md": "a" } });
    const device = await addShapeDevice(world, "device-fa-unknown-live");
    await device.runRound();

    const ids = world.snapshot().ids;
    const folderId = ids.get("笔记");
    const fileId = ids.get("笔记/a.md");
    expect(folderId).toBeDefined();
    expect(fileId).toBeDefined();
    const provider = (device.executor as unknown as {
      provider: {
        getDelta: (
          vaultName: string,
          deltaLink?: string,
        ) => Promise<{ value: unknown[]; "@odata.deltaLink": string }>;
        getDriveItemMetadataById: (id: string) => Promise<unknown>;
      };
    }).provider;
    const originalDelta = provider.getDelta.bind(provider);
    provider.getDelta = async (vaultName: string, deltaLink?: string) => deltaLink
      ? {
          value: [
            { id: folderId, name: "", deleted: { state: "deleted" } },
            { id: fileId, name: "", deleted: { state: "deleted" } },
          ],
          "@odata.deltaLink": "https://graph.example/fa-unknown-live",
        }
      : originalDelta(vaultName, undefined);
    const originalById = provider.getDriveItemMetadataById.bind(provider);
    provider.getDriveItemMetadataById = async (id: string) => {
      if (id === folderId) throw new Error("cloud liveness read failed");
      return originalById(id);
    };

    const round = await device.runRound();
    expect(round.errors).toBe(0);
    expect(round.deleted).toBe(0);
    expect(device.remoteView().folders).toContain("笔记");
    expect(device.remoteView().files.has("笔记/a.md")).toBe(true);
    const settled = await device.runRound();
    expect(settled.errors).toBe(0);
    expect(roundHadZeroActions(settled)).toBe(true);
    expect(device.remoteView().folders).toContain("笔记");
  }, 120_000);

  it("drops a truly deleted remote folder and keeps the existing delete-local confirmation plan", async () => {
    const world = createShapeWorld({ files: { "笔记/a.md": "a" } });
    const device = await addShapeDevice(world, "device-fa-real-delete");
    await device.runRound();

    world.deleteRemoteFolder("笔记");
    const round = await device.runRound();
    expect(round.errors).toBe(0);
    expect(device.remoteView().folders).not.toContain("笔记");
    expect(device.remoteView().files.has("笔记/a.md")).toBe(false);
    // The local copy is not silently deleted, and the ordinary confirmation
    // row for a cloud-side deletion is still produced.
    expect(device.hasLocalFile("笔记/a.md")).toBe(true);
    expect(round.remoteDeletePending).toBe(1);
    expect(round.conflicts).toBe(1);
  }, 120_000);
});
