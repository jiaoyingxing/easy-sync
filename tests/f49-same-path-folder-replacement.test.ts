// F49 行为钉：云端同名文件夹删后原路径重建（全部新 id、同字节）＋本机删掉整夹。
// 现行（修复前）裁决：先建空夹、再按“同内容跟随删除”删掉重建出来的文件、留下空夹。
// 修复后：旧 lineage 计划前 state-only 退休，live 文件夹当无锚对象，文件夹与文件都下载回来；
// 不删任何替代对象，下一轮零动作。
//
// 现场来源：GitHub issue #36 第二次报告（判例 F49）；复现与修法见
// docs/archive/2026-12/20261211-094921 F49 执行期文件夹延后修法（观测回流与规划补口）.md

import { describe, expect, it, vi } from "vitest";
import {
  addShapeDevice,
  createShapeWorld,
  describePending,
  roundHadZeroActions,
} from "./helpers/sync-shape-sequence-harness";

const FOLDER = "WeChat";

describe("F49 same-path folder replacement with no local folder", () => {
  it("retires the dead lineage and downloads the live folder back without deleting anything", async () => {
    const world = createShapeWorld({
      files: {
        [`${FOLDER}/a.md`]: "a",
        [`${FOLDER}/sub/b.md`]: "b",
      },
      folders: [`${FOLDER}/sub`],
    });
    const device = await addShapeDevice(world, "device-a");
    const first = await device.runRound();
    expect(first.errors).toBe(0);
    expect(first.deferred).toBe(0);

    await device.deleteLocalFolder(FOLDER);
    world.recreateRemoteFolderAt(FOLDER);
    const replacementIds = world.snapshot().ids;

    const second = await device.runRound();
    // The replaced cloud content must never be treated as "the user deleted
    // it": no remote deletion and no empty shell left behind.
    expect(second.deleted).toBe(0);
    expect(second.foldersDeleted ?? 0).toBe(0);
    expect(second.uploaded).toBe(0);
    expect(second.deferred).toBe(0);
    expect([...device.localFolders]
      .filter((path) => path === FOLDER || path.startsWith(`${FOLDER}/`))
      .sort()).toEqual([FOLDER, `${FOLDER}/sub`].sort());
    expect([...device.localBytes.keys()].sort()).toEqual(
      [`${FOLDER}/a.md`, `${FOLDER}/sub/b.md`].sort(),
    );
    // The restored files must be byte-identical to the live cloud content.
    expect(world.snapshot().files.size).toBe(2);
    expect(device.pendingIssues()).toHaveLength(0);
    // The replacement folder identity is now tracked by a folder anchor.
    expect(replacementIds.get(FOLDER)).toBeDefined();
    expect(world.snapshot().folders.sort()).toEqual([FOLDER, `${FOLDER}/sub`].sort());

    const third = await device.runRound();
    expect(roundHadZeroActions(third)).toBe(true);
    expect(device.pendingIssues()).toHaveLength(0);
    // Round 2's plan must not have produced anything left for round 3.
    expect(describePending(device)).toEqual([]);
  }, 120_000);

  it("forces one complete remote snapshot when a stale index keeps repeating the contradiction", async () => {
    // No files: this harness deletes files by path without the real Graph
    // If-Match guard, so a file-bearing world would lose them in the first
    // stale round, before the bounded repair could run. The folder loop and its
    // repair are identical either way; the download path is pinned by the test
    // above.
    const world = createShapeWorld({
      files: {},
      folders: [`${FOLDER}`, `${FOLDER}/sub`],
    });
    const device = await addShapeDevice(world, "device-b");
    await device.runRound();
    await device.deleteLocalFolder(FOLDER);
    world.recreateRemoteFolderAt(FOLDER);

    // Simulate the field failure: the incremental delta never reports the
    // replacement (empty), while a complete observation sees the live tree.
    const provider = (device.executor as unknown as {
      provider: {
        getDelta: (
          vaultName: string,
          deltaLink?: string,
        ) => Promise<{ value: unknown[]; "@odata.deltaLink": string }>;
      };
    }).provider;
    const original = provider.getDelta.bind(provider);
    let completeCalls = 0;
    provider.getDelta = vi.fn(async (vaultName: string, deltaLink?: string) => {
      if (deltaLink) {
        return { value: [], "@odata.deltaLink": "https://graph.example/f49-stale" };
      }
      completeCalls += 1;
      return original(vaultName, undefined);
    });

    const firstStale = await device.runRound();
    expect(firstStale.errors).toBe(0);
    expect(firstStale.deferred).toBeGreaterThan(0);
    expect(device.pendingIssues()).toHaveLength(0);
    expect(device.state.recordRemoteIdentityDispute).toHaveBeenCalled();

    const secondStale = await device.runRound();
    expect(secondStale.deferred).toBeGreaterThan(0);

    const repaired = await device.runRound();
    const forcing = device.recentDiagnostics.some((entry) =>
      entry.message.includes("forcing a complete remote snapshot"));
    expect(forcing).toBe(true);
    expect(completeCalls).toBe(1);
    // After the complete snapshot the dead lineage is retired before planning,
    // so the live folder is adopted instead of deleted or left deferred.
    expect(repaired.deleted).toBe(0);
    expect([...device.localFolders]
      .filter((path) => path === FOLDER || path.startsWith(`${FOLDER}/`))
      .sort()).toEqual([FOLDER, `${FOLDER}/sub`].sort());
    expect(device.pendingIssues()).toHaveLength(0);

    const settled = await device.runRound();
    expect(roundHadZeroActions(settled)).toBe(true);
  }, 120_000);
});
