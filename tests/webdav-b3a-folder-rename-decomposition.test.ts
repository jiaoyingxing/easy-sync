import { describe, expect, it, vi } from "vitest";
import {
  createWebDavColdStartHarness,
  WEBDAV_COLD_START_USER_PATH,
} from "./helpers/webdav-cold-start-harness";
import { NUTSTORE_PROFILES } from "./helpers/webdav-sync-executor-harness";
import type { SyncResult } from "../src/sync/sync-executor";

/**
 * B3a（2026-11-24 用户拍板；A 首片 2026-12-24 落初始成员快照；A 第四阶段
 * 2026-12-25 去掉 32 文件/16 MiB 整夹门槛，改为全量快照 + 每轮全局 32 个
 * 成员自动分批）：路径身份 provider 下的纯本机文件夹改名，拆成「目标集合
 * 创建 + 每个后代文件一条 RenameRemote」。
 *
 * 真实坚果云集合 MOVE 返回 403，且集合 ID 就是路径，稳定 ID 的文件夹移动
 * 回执无法套用。拆解后每个文件仍是既有文件级事务：源复核、MOVE、目标回读、
 * 锚点重绑与恢复全部复用；文件夹锚点在最后一个文件移动完成后统一翻译到
 * 目标路径，旧集合空壳按「保留空集合」记忆隐藏，不会重建本机。
 */
async function firstSync(
  harness: Awaited<ReturnType<typeof createWebDavColdStartHarness>>,
  expectedUploads: number,
): Promise<void> {
  expect((await harness.runRound("manual")).message)
    .toBe("result.pausedForReview");
  const result = await harness.confirmRound(
    harness.state.planReviewAuthorization!,
  );
  expect(result).toMatchObject({
    success: true,
    errors: 0,
    uploaded: expectedUploads,
  });
}

function expectZeroPlan(result: SyncResult): void {
  expect(result).toMatchObject({
    uploaded: 0,
    downloaded: 0,
    deleted: 0,
    filesMoved: 0,
    foldersMoved: 0,
    foldersCreated: 0,
    foldersDeleted: 0,
    conflicts: 0,
    deferred: 0,
    errors: 0,
  });
}

function folderAnchorPaths(
  harness: Awaited<ReturnType<typeof createWebDavColdStartHarness>>,
): string[] {
  const envelope = harness.state.getCommittedV2Envelope();
  expect(envelope?.folderAnchors).toBeTruthy();
  return Object.values(envelope!.folderAnchors!.byAnchorId)
    .map((anchor) => anchor.lastPath)
    .sort();
}

function retainedPaths(
  harness: Awaited<ReturnType<typeof createWebDavColdStartHarness>>,
): string[] {
  return harness.state.retainedEmptyCollections
    .map((entry) => entry.path)
    .sort();
}

describe("B3a 路径身份小文件夹改名拆解", () => {
  it("2 文件嵌套改名：目标建夹、逐文件 MOVE、锚点重绑、空壳保留、下一轮与重启零计划", async () => {
    let harness = await createWebDavColdStartHarness({
      profiles: [...NUTSTORE_PROFILES, "no-collection-etag"],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n",
        "docs/a.md": "alpha",
        "docs/sub/b.md": "beta",
      },
      localFolders: ["docs", "docs/sub"],
    });
    try {
      await firstSync(harness, 3);
      const root = harness.fake.rootPath;
      expect(harness.remoteSnapshot(`${root}/docs`))
        .toMatchObject({ kind: "collection" });

      harness.renameLocalFolder("docs", "renamed");
      const actions: string[] = [];
      const moved = await harness.runRound("manual", {
        onFileComplete: (path, actionType) => {
          actions.push(`${actionType}:${path}`);
        },
      });
      expect(moved).toMatchObject({
        success: true,
        errors: 0,
        uploaded: 0,
        downloaded: 0,
        foldersCreated: 2,
        foldersMoved: 0,
        foldersDeleted: 0,
        filesMoved: 2,
        deleted: 0,
        conflicts: 0,
        deferred: 0,
      });
      // 计划审阅/完成行的形状：先建目标集合（父先子后），再逐文件改名。
      expect(actions).toEqual([
        "createRemoteFolder:renamed",
        "createRemoteFolder:renamed/sub",
        "renameRemote:renamed/a.md",
        "renameRemote:renamed/sub/b.md",
      ]);

      expect(harness.remoteText(`${root}/docs/a.md`)).toBeNull();
      expect(harness.remoteText(`${root}/docs/sub/b.md`)).toBeNull();
      expect(harness.remoteText(`${root}/renamed/a.md`)).toBe("alpha");
      expect(harness.remoteText(`${root}/renamed/sub/b.md`)).toBe("beta");
      // 服务器不允许集合删除：旧集合空壳仍在远端，但没有文件。
      expect(harness.remoteSnapshot(`${root}/docs`))
        .toMatchObject({ kind: "collection" });
      expect(harness.remoteSnapshot(`${root}/docs/sub`))
        .toMatchObject({ kind: "collection" });

      expect(folderAnchorPaths(harness)).toEqual([
        "renamed",
        "renamed/sub",
      ]);
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
      expect(retainedPaths(harness)).toEqual(["docs", "docs/sub"]);
      expect(harness.files.get("renamed/a.md")).toBe("alpha");
      expect(harness.files.get("renamed/sub/b.md")).toBe("beta");

      expectZeroPlan(await harness.runRound("manual"));

      harness = await harness.restart();
      expectZeroPlan(await harness.runRound("manual"));
    } finally {
      await harness.dispose();
    }
  }, 120_000);

  it("总字节超过 16 MiB（16 MiB+1）：不再按字节门槛 defer，逐文件 MOVE 一轮完成", async () => {
    const big = "x".repeat(16 * 1024 * 1024 + 1);
    const harness = await createWebDavColdStartHarness({
      profiles: [...NUTSTORE_PROFILES, "no-collection-etag"],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello",
        "docs/big.bin": big,
        "docs/small.md": "small",
      },
      localFolders: ["docs"],
    });
    try {
      await firstSync(harness, 3);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("docs", "renamed");
      const moved = await harness.runRound("manual");
      expect(moved).toMatchObject({
        success: true,
        errors: 0,
        foldersCreated: 1,
        foldersMoved: 0,
        filesMoved: 2,
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
        conflicts: 0,
        deferred: 0,
      });
      // MOVE 不传内容：大于 16 MiB 的文件同样复用逐文件事务，字节数不变。
      expect(harness.remoteBytes(`${root}/renamed/big.bin`)?.byteLength)
        .toBe(16 * 1024 * 1024 + 1);
      expect(harness.remoteText(`${root}/renamed/small.md`)).toBe("small");
      expect(harness.remoteSnapshot(`${root}/docs/big.bin`)).toBeNull();
      expect(harness.remoteSnapshot(`${root}/docs/small.md`)).toBeNull();
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
      expect(folderAnchorPaths(harness)).toEqual(["renamed"]);
      expect(retainedPaths(harness)).toEqual(["docs"]);
      expectZeroPlan(await harness.runRound("manual"));
    } finally {
      await harness.dispose();
    }
  }, 180_000);

  it("跨设备整夹改名：不自动执行文件夹级移动，两侧字节都保留", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...NUTSTORE_PROFILES, "no-collection-etag"],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello",
        "docs/a.md": "alpha",
      },
      localFolders: ["docs"],
    });
    try {
      await firstSync(harness, 2);
      const root = harness.fake.rootPath;
      const remoteMoveStatus = await harness.moveRemote(
        `${root}/docs`,
        `${root}/renamed`,
      );
      expect(remoteMoveStatus).toBeGreaterThanOrEqual(200);
      expect(remoteMoveStatus).toBeLessThan(300);

      // 路径身份没有稳定 folder id，跨设备整夹改名仍不进文件级拆解：
      // 不执行任何文件夹级移动，也不删除任何一侧；冲突/延后至少一项可见。
      const moved = await harness.runRound("manual");
      expect(moved).toMatchObject({
        success: true,
        errors: 0,
        foldersMoved: 0,
        filesMoved: 0,
        uploaded: 0,
        deleted: 0,
      });
      expect(moved.conflicts + moved.deferred).toBeGreaterThan(0);
      expect(harness.remoteText(`${root}/renamed/a.md`)).toBe("alpha");
      expect(harness.files.get("docs/a.md")).toBe("alpha");
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);

      const again = await harness.runRound("manual");
      expect(again).toMatchObject({
        success: true,
        errors: 0,
        foldersMoved: 0,
        filesMoved: 0,
        deleted: 0,
      });
      expect(harness.files.get("docs/a.md")).toBe("alpha");
      expect(harness.remoteText(`${root}/renamed/a.md`)).toBe("alpha");
    } finally {
      await harness.dispose();
    }
  }, 120_000);

  it("一个文件移动失败：其余完成、失败项保留两侧；重启后只续做剩余并收口", async () => {
    let harness = await createWebDavColdStartHarness({
      profiles: [...NUTSTORE_PROFILES, "no-collection-etag"],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello",
        "docs/a.md": "alpha",
        "docs/sub/b.md": "beta",
      },
      localFolders: ["docs", "docs/sub"],
    });
    try {
      await firstSync(harness, 3);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("docs", "renamed");
      harness.fake.failMoveFor(`${root}/docs/a.md`, 409);

      const partial = await harness.runRound("manual");
      expect(partial).toMatchObject({
        success: true,
        errors: 0,
        foldersCreated: 2,
        foldersMoved: 0,
        filesMoved: 1,
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
        conflicts: 0,
        deferred: 1,
      });
      // 失败文件两侧都保留；成功的文件已在目标。
      expect(harness.remoteText(`${root}/docs/a.md`)).toBe("alpha");
      expect(harness.remoteText(`${root}/renamed/a.md`)).toBeNull();
      expect(harness.remoteText(`${root}/renamed/sub/b.md`)).toBe("beta");
      expect(harness.files.get("renamed/a.md")).toBe("alpha");
      expect(harness.files.get("renamed/sub/b.md")).toBe("beta");
      // 源子树仍有文件身份：文件夹锚点不得提前重绑，续做记录保留。
      expect(folderAnchorPaths(harness)).toEqual([
        "docs",
        "docs/sub",
        "renamed",
        "renamed/sub",
      ]);
      const pendingAfterFailure = harness.state.pendingPathIdentityFolderMoves;
      expect(pendingAfterFailure).toHaveLength(1);
      expect(pendingAfterFailure[0].members).toHaveLength(2);
      expect(pendingAfterFailure[0].members!.map((member) => [
        member.sourcePath,
        member.targetPath,
        member.remoteId,
      ]).sort()).toEqual([
        ["docs/a.md", "renamed/a.md", "docs/a.md"],
        ["docs/sub/b.md", "renamed/sub/b.md", "docs/sub/b.md"],
      ]);
      expect(pendingAfterFailure[0].members!.every((member) =>
        member.anchorId.length > 0
        && member.contentHash.length === 64
        && member.size > 0)).toBe(true);
      // A continuation re-record without a snapshot must keep the members.
      expect(await harness.state.recordPendingPathIdentityFolderMove({
        sourcePath: "docs",
        targetPath: "renamed",
      })).toBe(true);
      expect(harness.state.pendingPathIdentityFolderMoves[0].members)
        .toHaveLength(2);
      expect(retainedPaths(harness)).toEqual([]);

      harness = await harness.restart();
      harness.fake.clearMoveFailures();
      const continuation = await harness.runRound("manual");
      expect(continuation).toMatchObject({
        success: true,
        errors: 0,
        foldersCreated: 0,
        foldersMoved: 0,
        filesMoved: 1,
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
        conflicts: 0,
        deferred: 0,
      });
      expect(harness.remoteText(`${root}/docs/a.md`)).toBeNull();
      expect(harness.remoteText(`${root}/renamed/a.md`)).toBe("alpha");
      expect(folderAnchorPaths(harness)).toEqual([
        "renamed",
        "renamed/sub",
      ]);
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
      expect(retainedPaths(harness)).toEqual(["docs", "docs/sub"]);

      expectZeroPlan(await harness.runRound("manual"));
    } finally {
      await harness.dispose();
    }
  }, 120_000);
});

describe("B3a 边界：保持失败关闭的形状", () => {
  it("移入新建父目录：第一轮建父夹，第二轮完成拆解，第三轮零计划", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...NUTSTORE_PROFILES, "no-collection-etag"],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello",
        "docs/a.md": "alpha",
        "docs/sub/b.md": "beta",
      },
      localFolders: ["docs", "docs/sub"],
    });
    try {
      await firstSync(harness, 3);
      const root = harness.fake.rootPath;
      harness.localFolderPaths.add("container");
      harness.renameLocalFolder("docs", "container/docs");

      // 第一轮：目标父目录是本机新建的，先只建父集合；移动留到下一轮。
      const first = await harness.runRound("manual");
      expect(first).toMatchObject({
        success: true,
        errors: 0,
        foldersCreated: 1,
        filesMoved: 0,
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
      });
      expect(first.deferred).toBeGreaterThan(0);
      expect(harness.remoteSnapshot(`${root}/container`))
        .toMatchObject({ kind: "collection" });
      expect(harness.remoteText(`${root}/docs/a.md`)).toBe("alpha");
      expect(harness.remoteText(`${root}/container/docs/a.md`)).toBeNull();
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);

      // 第二轮：父级已提交，拆解正常执行。
      const second = await harness.runRound("manual");
      expect(second).toMatchObject({
        success: true,
        errors: 0,
        foldersCreated: 2,
        filesMoved: 2,
        deferred: 0,
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
      });
      expect(harness.remoteText(`${root}/container/docs/a.md`)).toBe("alpha");
      expect(harness.remoteText(`${root}/container/docs/sub/b.md`)).toBe("beta");
      expect(harness.remoteText(`${root}/docs/a.md`)).toBeNull();
      expect(folderAnchorPaths(harness)).toEqual([
        "container",
        "container/docs",
        "container/docs/sub",
      ]);
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
      expect(retainedPaths(harness)).toEqual(["docs", "docs/sub"]);

      expectZeroPlan(await harness.runRound("manual"));
    } finally {
      await harness.dispose();
    }
  }, 120_000);

  it("仅大小写改名：保持 defer，远端与两侧内容都不动", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...NUTSTORE_PROFILES, "no-collection-etag"],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello",
        "docs/a.md": "alpha",
      },
      localFolders: ["docs"],
    });
    try {
      await firstSync(harness, 2);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("docs", "Docs");
      const first = await harness.runRound("manual");
      expect(first).toMatchObject({
        success: true,
        errors: 0,
        foldersCreated: 0,
        filesMoved: 0,
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
      });
      expect(first.deferred).toBeGreaterThan(0);
      expect(harness.remoteText(`${root}/docs/a.md`)).toBe("alpha");
      expect(harness.files.get("Docs/a.md")).toBe("alpha");
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);

      const again = await harness.runRound("manual");
      expect(again).toMatchObject({
        success: true,
        errors: 0,
        foldersCreated: 0,
        filesMoved: 0,
      });
      expect(again.deferred).toBeGreaterThan(0);
      expect(harness.remoteText(`${root}/docs/a.md`)).toBe("alpha");
    } finally {
      await harness.dispose();
    }
  }, 120_000);

  it("改名同时编辑内容：编辑内容落位、旧路径清理、文件夹身份不冒充移动", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...NUTSTORE_PROFILES, "no-collection-etag"],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello",
        "docs/a.md": "alpha",
      },
      localFolders: ["docs"],
    });
    try {
      await firstSync(harness, 2);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("docs", "renamed");
      harness.files.set("renamed/a.md", "alpha edited");
      const entry = harness.localEntryState.find(
        (candidate) => candidate.path === "renamed/a.md",
      );
      expect(entry).toBeDefined();
      entry!.hash = "";
      entry!.size = new TextEncoder().encode("alpha edited").byteLength;

      // 没有宿主文件夹改名提示时，改内容的后代让整夹身份无法证明。当前安全
      // 结局是非身份移动：先把编辑后的内容建到目标并核验，再清理旧远端路径；
      // 旧文件夹锚点保持 defer，不会伪装成一次整夹身份移动。
      const moved = await harness.runRound("manual");
      expect(moved).toMatchObject({
        success: true,
        errors: 0,
        filesMoved: 0,
        uploaded: 1,
        downloaded: 0,
        deleted: 1,
        conflicts: 0,
      });
      expect(harness.remoteText(`${root}/docs/a.md`)).toBeNull();
      expect(harness.remoteText(`${root}/renamed/a.md`)).toBe("alpha edited");
      expect(harness.files.get("renamed/a.md")).toBe("alpha edited");
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
    } finally {
      await harness.dispose();
    }
  }, 120_000);
});

describe("B3a 自动收尾：零动作完整轮后结束跟随", () => {
  it("另一设备向旧文件夹新增文件：剩余文件移动并下载新文件后，下一轮零动作自动结束跟随，不删不搬", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...NUTSTORE_PROFILES, "no-collection-etag"],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello",
        "docs/a.md": "alpha",
      },
      localFolders: ["docs"],
    });
    try {
      await firstSync(harness, 2);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("docs", "renamed");
      harness.fake.failMoveFor(`${root}/docs/a.md`, 409);
      const partial = await harness.runRound("manual");
      expect(partial).toMatchObject({
        success: true,
        errors: 0,
        deferred: 1,
        filesMoved: 0,
      });
      expect(harness.state.pendingPathIdentityFolderMoves).toHaveLength(1);
      expect(harness.remoteText(`${root}/docs/a.md`)).toBe("alpha");

      // 另一台设备在旧文件夹里放了一个新文件；原文件移动恢复后，这一轮
      // 仍有真实进展（移动 1、下载 1），所以不得在本轮自动收尾。
      harness.fake.clearMoveFailures();
      expect(await harness.putRemote(`${root}/docs/new.md`, "new")).toBe(201);
      const progressed = await harness.runRound("manual");
      expect(progressed).toMatchObject({
        success: true,
        errors: 0,
        downloaded: 1,
        filesMoved: 1,
        deleted: 0,
        conflicts: 0,
        deferred: 0,
      });
      expect(harness.state.pendingPathIdentityFolderMoves).toHaveLength(1);
      expect(harness.files.get("docs/new.md")).toBe("new");
      expect(harness.remoteText(`${root}/docs/new.md`)).toBe("new");
      expect(harness.remoteText(`${root}/renamed/new.md`)).toBeNull();
      expect(harness.remoteText(`${root}/renamed/a.md`)).toBe("alpha");

      // 下一轮对这次改名零动作：自动结束跟随（只清 pending）。新文件留在
      // 旧文件夹、原名文件在目标文件夹；不删除、不搬运、不重绑。
      const stalled = await harness.runRound("manual");
      expect(stalled).toMatchObject({
        success: true,
        errors: 0,
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
        filesMoved: 0,
        foldersCreated: 0,
        conflicts: 0,
        deferred: 0,
      });
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
      expect(harness.files.get("docs/new.md")).toBe("new");
      expect(harness.files.get("renamed/a.md")).toBe("alpha");
      expect(harness.remoteText(`${root}/docs/new.md`)).toBe("new");
      expect(harness.remoteText(`${root}/docs/a.md`)).toBeNull();
      expect(harness.remoteText(`${root}/renamed/new.md`)).toBeNull();
      expect(harness.remoteText(`${root}/renamed/a.md`)).toBe("alpha");
      expect(retainedPaths(harness)).toEqual([]);

      // 收尾后按两个普通文件夹继续，不再反复续做或产生删除。
      expectZeroPlan(await harness.runRound("manual"));
    } finally {
      await harness.dispose();
    }
  }, 120_000);
});

describe("A 首片：初始成员快照与只搬快照成员", () => {
  it("32 文件一轮成功：首轮 pending 带 32 成员，结算后零 pending，重启零计划", async () => {
    const localFiles: Record<string, string> = {
      [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n",
    };
    for (let index = 0; index < 32; index++) {
      localFiles[`docs/f${index}.md`] = `content-${index}`;
    }
    const harness = await createWebDavColdStartHarness({
      profiles: [...NUTSTORE_PROFILES, "no-collection-etag"],
      localFiles,
      localFolders: ["docs"],
    });
    try {
      await firstSync(harness, 33);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("docs", "renamed");
      let snapshotMemberCount = -1;
      const moved = await harness.runRound("manual", {
        onFileComplete: () => {
          if (snapshotMemberCount >= 0) return;
          snapshotMemberCount = harness.state.pendingPathIdentityFolderMoves[0]
            ?.members?.length ?? 0;
        },
      });
      expect(moved).toMatchObject({
        success: true,
        errors: 0,
        uploaded: 0,
        downloaded: 0,
        foldersCreated: 1,
        foldersMoved: 0,
        filesMoved: 32,
        deleted: 0,
        conflicts: 0,
        deferred: 0,
      });
      expect(snapshotMemberCount).toBe(32);
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
      expect(folderAnchorPaths(harness)).toEqual(["renamed"]);
      expect(retainedPaths(harness)).toEqual(["docs"]);
      expectZeroPlan(await harness.runRound("manual"));
      const restarted = await harness.restart();
      expectZeroPlan(await restarted.runRound("manual"));
    } finally {
      await harness.dispose();
    }
  }, 180_000);

  it("半途新本地成员留旧路径：只续原快照成员，新成员按普通上传，下一轮自动收尾", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...NUTSTORE_PROFILES, "no-collection-etag"],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n",
        "docs/a.md": "alpha",
        "docs/b.md": "beta",
      },
      localFolders: ["docs"],
    });
    try {
      await firstSync(harness, 3);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("docs", "renamed");
      harness.fake.failMoveFor(`${root}/docs/a.md`, 409);
      const partial = await harness.runRound("manual");
      expect(partial).toMatchObject({
        success: true,
        errors: 0,
        filesMoved: 1,
        deferred: 1,
      });
      expect(harness.state.pendingPathIdentityFolderMoves).toHaveLength(1);

      harness.fake.clearMoveFailures();
      harness.setLocalFile("docs/new.md", "new local");
      const actions: string[] = [];
      const progressed = await harness.runRound("manual", {
        onFileComplete: (path, actionType) => {
          actions.push(`${actionType}:${path}`);
        },
      });
      expect(progressed).toMatchObject({
        success: true,
        errors: 0,
        uploaded: 1,
        downloaded: 0,
        deleted: 0,
        filesMoved: 1,
        conflicts: 0,
        deferred: 0,
      });
      expect(actions).toContain("renameRemote:renamed/a.md");
      expect(actions.some((action) => action.endsWith(":renamed/new.md")))
        .toBe(false);
      expect(harness.remoteText(`${root}/docs/new.md`)).toBe("new local");
      expect(harness.remoteText(`${root}/renamed/new.md`)).toBeNull();
      expect(harness.remoteText(`${root}/docs/a.md`)).toBeNull();
      expect(harness.remoteText(`${root}/renamed/a.md`)).toBe("alpha");
      expect(harness.state.pendingPathIdentityFolderMoves).toHaveLength(1);
      expect(harness.state.pendingPathIdentityFolderMoves[0].members)
        .toHaveLength(2);

      const stalled = await harness.runRound("manual");
      expect(stalled).toMatchObject({
        success: true,
        errors: 0,
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
        filesMoved: 0,
        conflicts: 0,
        deferred: 0,
      });
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
      expect(harness.remoteText(`${root}/docs/new.md`)).toBe("new local");
      expect(harness.remoteText(`${root}/renamed/new.md`)).toBeNull();
    } finally {
      await harness.dispose();
    }
  }, 120_000);

  it("原成员本地改版（带 file move hint）不移动；普通文件同步仍可收敛", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...NUTSTORE_PROFILES, "no-collection-etag"],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n",
        "docs/a.md": "alpha",
        "docs/b.md": "beta",
      },
      localFolders: ["docs"],
    });
    try {
      await firstSync(harness, 3);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("docs", "renamed");
      harness.fake.failMoveFor(`${root}/docs/a.md`, 409);
      expect(await harness.runRound("manual")).toMatchObject({
        filesMoved: 1,
        deferred: 1,
      });
      harness.fake.clearMoveFailures();
      // 真实宿主的逐文件改名事件证据：即使有 hint，被改版的原成员也不得移动。
      expect(await harness.state.recordLocalFileMoveHint(
        "docs/a.md",
        "renamed/a.md",
      )).toBe(true);
      harness.setLocalFile("renamed/a.md", "alpha edited");
      const actions: string[] = [];
      const next = await harness.runRound("manual", {
        onFileComplete: (path, actionType) => {
          actions.push(`${actionType}:${path}`);
        },
      });
      expect(next.filesMoved).toBe(0);
      expect(actions.some((action) =>
        action.startsWith("renameRemote:"))).toBe(false);
      // 普通文件规划接管（上传 edited 副本、旧远端按删除处理）；不是 identity move。
      expect(harness.files.get("renamed/a.md")).toBe("alpha edited");
      expect(harness.remoteText(`${root}/renamed/a.md`))
        .not.toBe("alpha");
      expect(harness.remoteText(`${root}/docs/a.md`))
        .not.toBe("alpha");
    } finally {
      await harness.dispose();
    }
  }, 120_000);

  it("原成员远端改版后不移动", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...NUTSTORE_PROFILES, "no-collection-etag"],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n",
        "docs/a.md": "alpha",
      },
      localFolders: ["docs"],
    });
    try {
      await firstSync(harness, 2);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("docs", "renamed");
      harness.fake.failMoveFor(`${root}/docs/a.md`, 409);
      expect(await harness.runRound("manual")).toMatchObject({
        filesMoved: 0,
        deferred: 1,
      });
      harness.fake.clearMoveFailures();
      expect(await harness.putRemote(`${root}/docs/a.md`, "alpha remote edited"))
        .toBe(204);
      const next = await harness.runRound("manual");
      expect(next.filesMoved).toBe(0);
      expect(harness.remoteText(`${root}/renamed/a.md`)).toBeNull();
      expect(harness.remoteText(`${root}/docs/a.md`))
        .toBe("alpha remote edited");
    } finally {
      await harness.dispose();
    }
  }, 120_000);

  it("目标位置已有远端占位：不移动、不覆盖", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...NUTSTORE_PROFILES, "no-collection-etag"],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n",
        "docs/a.md": "alpha",
        "docs/b.md": "beta",
      },
      localFolders: ["docs"],
    });
    try {
      await firstSync(harness, 3);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("docs", "renamed");
      harness.fake.failMoveFor(`${root}/docs/a.md`, 409);
      expect(await harness.runRound("manual")).toMatchObject({
        filesMoved: 1,
        deferred: 1,
      });
      harness.fake.clearMoveFailures();
      expect(await harness.putRemote(`${root}/renamed/a.md`, "occupier"))
        .toBe(201);
      const next = await harness.runRound("manual");
      expect(next.filesMoved).toBe(0);
      expect(harness.remoteText(`${root}/renamed/a.md`)).toBe("occupier");
      expect(harness.remoteText(`${root}/docs/a.md`)).toBe("alpha");
      expect(harness.files.get("renamed/a.md")).toBe("alpha");
    } finally {
      await harness.dispose();
    }
  }, 120_000);

  it("首轮快照写入返回 false：零 mutation、deferred>0、无 pending；恢复后重试成功", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...NUTSTORE_PROFILES, "no-collection-etag"],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n",
        "docs/a.md": "alpha",
      },
      localFolders: ["docs"],
    });
    try {
      await firstSync(harness, 2);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("docs", "renamed");
      const requestStart = harness.fake.requests.length;
      const spy = vi.spyOn(
        harness.state,
        "recordPendingPathIdentityFolderMove",
      ).mockResolvedValueOnce(false);
      let failed;
      try {
        failed = await harness.runRound("manual");
      } finally {
        spy.mockRestore();
      }
      expect(failed).toMatchObject({
        success: true,
        errors: 0,
        uploaded: 0,
        downloaded: 0,
        filesMoved: 0,
        foldersCreated: 0,
        foldersMoved: 0,
        deleted: 0,
        conflicts: 0,
      });
      expect(failed.deferred).toBeGreaterThan(0);
      const roundRequests = harness.fake.requests.slice(requestStart);
      // 控制面的建设性写入（.easy-sync/**）不算用户对象 mutation；用户路径
      // 不得出现任何 MOVE/MKCOL/PUT/DELETE。
      expect(roundRequests.filter((request) =>
        ["MOVE", "MKCOL", "PUT", "DELETE"].includes(request.method)
        && !request.decodedPath.startsWith(`${root}/.easy-sync`)))
        .toEqual([]);
      expect(harness.remoteText(`${root}/docs/a.md`)).toBe("alpha");
      expect(harness.remoteSnapshot(`${root}/renamed`)).toBeNull();
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);

      const retry = await harness.runRound("manual");
      expect(retry).toMatchObject({
        success: true,
        errors: 0,
        filesMoved: 1,
        deferred: 0,
      });
      expect(harness.remoteText(`${root}/renamed/a.md`)).toBe("alpha");
    } finally {
      await harness.dispose();
    }
  }, 120_000);

  it("legacy pending 无 members：首次接受按当前锚点物化快照并续做收口", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...NUTSTORE_PROFILES, "no-collection-etag"],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n",
        "docs/a.md": "alpha",
        "docs/b.md": "beta",
      },
      localFolders: ["docs"],
    });
    try {
      await firstSync(harness, 3);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("docs", "renamed");
      harness.fake.failMoveFor(`${root}/docs/a.md`, 409);
      expect(await harness.runRound("manual")).toMatchObject({
        filesMoved: 1,
        deferred: 1,
      });
      expect(harness.state.pendingPathIdentityFolderMoves).toHaveLength(1);
      await harness.state.clearPendingPathIdentityFolderMove("docs");
      expect(await harness.state.recordPendingPathIdentityFolderMove({
        sourcePath: "docs",
        targetPath: "renamed",
      })).toBe(true);
      const legacy = harness.state.pendingPathIdentityFolderMoves;
      expect(legacy).toHaveLength(1);
      expect(legacy[0].members).toBeUndefined();
      harness.fake.clearMoveFailures();
      let materialized: readonly {
        anchorId: string;
        sourcePath: string;
        targetPath: string;
        remoteId: string;
      }[] | undefined;
      const continued = await harness.runRound("manual", {
        onFileComplete: () => {
          materialized = harness.state.pendingPathIdentityFolderMoves[0]?.members;
        },
      });
      expect(continued).toMatchObject({
        success: true,
        errors: 0,
        filesMoved: 1,
        deferred: 0,
      });
      expect(harness.remoteText(`${root}/renamed/a.md`)).toBe("alpha");
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
      expect(materialized).toHaveLength(1);
      expect(materialized![0]).toMatchObject({
        anchorId: "file:docs/a.md",
        sourcePath: "docs/a.md",
        targetPath: "renamed/a.md",
        remoteId: "docs/a.md",
      });
    } finally {
      await harness.dispose();
    }
  }, 120_000);

  it("新本地成员不会被卷进原成员的 identity move", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...NUTSTORE_PROFILES, "no-collection-etag"],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n",
        "docs/a.md": "alpha",
        "docs/b.md": "beta",
      },
      localFolders: ["docs"],
    });
    try {
      await firstSync(harness, 3);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("docs", "renamed");
      harness.fake.failMoveFor(`${root}/docs/a.md`, 409);
      expect(await harness.runRound("manual")).toMatchObject({
        filesMoved: 1,
        deferred: 1,
      });
      harness.fake.clearMoveFailures();
      // 原成员本地副本消失，目标子树里出现同内容的新本地成员：旧逻辑会
      // 把 a.md 的远端 identity 移到 renamed/new.md；快照白名单不得允许。
      harness.deleteLocal("renamed/a.md");
      harness.setLocalFile("renamed/new.md", "alpha");
      const actions: string[] = [];
      const next = await harness.runRound("manual", {
        onFileComplete: (path, actionType) => {
          actions.push(`${actionType}:${path}`);
        },
      });
      expect(next.filesMoved).toBe(0);
      expect(actions.some((action) => action.startsWith("renameRemote:")))
        .toBe(false);
      expect(harness.files.get("renamed/new.md")).toBe("alpha");
    } finally {
      await harness.dispose();
    }
  }, 120_000);

  it("首轮快照写入抛错：零用户 mutation、deferred>0、无 pending", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...NUTSTORE_PROFILES, "no-collection-etag"],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n",
        "docs/a.md": "alpha",
      },
      localFolders: ["docs"],
    });
    try {
      await firstSync(harness, 2);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("docs", "renamed");
      const requestStart = harness.fake.requests.length;
      const spy = vi.spyOn(
        harness.state,
        "recordPendingPathIdentityFolderMove",
      ).mockRejectedValueOnce(new Error("injected pending write failure"));
      let failed;
      try {
        failed = await harness.runRound("manual");
      } finally {
        spy.mockRestore();
      }
      expect(failed).toMatchObject({
        success: true,
        errors: 0,
        uploaded: 0,
        downloaded: 0,
        filesMoved: 0,
        foldersCreated: 0,
        deleted: 0,
      });
      expect(failed.deferred).toBeGreaterThan(0);
      const roundRequests = harness.fake.requests.slice(requestStart);
      expect(roundRequests.filter((request) =>
        ["MOVE", "MKCOL", "PUT", "DELETE"].includes(request.method)
        && !request.decodedPath.startsWith(`${root}/.easy-sync`)))
        .toEqual([]);
      expect(harness.remoteText(`${root}/docs/a.md`)).toBe("alpha");
      expect(harness.remoteSnapshot(`${root}/renamed`)).toBeNull();
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
    } finally {
      await harness.dispose();
    }
  }, 120_000);
});
