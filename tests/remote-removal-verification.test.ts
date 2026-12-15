// F57 行为钉：已提交远端索引里的条目，只有「云端确实没有」才允许被丢掉。
//
// 现场来源：某设备索引丢了 7 条仍然活着的条目（云端 id／eTag 与锚点逐字一致、另一台
// 开了自动跟随删除的设备上一直在），于是计划反复产「删本机」，用户点哪个出口都收不掉。
// 本轮把这类丢失挡在写入之前：被移除但本机仍在的条目，先按路径看一眼云端。

import { describe, expect, it } from "vitest";
import {
  keepRemovalsTheCloudStillHas,
} from "../src/sync/remote-removal-verification";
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
