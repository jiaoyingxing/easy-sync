import { describe, expect, it } from "vitest";
import {
  createWebDavColdStartHarness,
  WEBDAV_COLD_START_USER_PATH,
} from "./helpers/webdav-cold-start-harness";
import { NUTSTORE_PROFILES } from "./helpers/webdav-sync-executor-harness";

/**
 * A 第四阶段（2026-12-25 用户拍板）：路径身份 provider 下本地文件夹改名
 * 不再有 32 文件 / 16 MiB 硬门槛，也不再整夹 defer。
 *
 * 33 文件改名拆成全量成员快照 + 每轮全局 32 个成员移动：首轮搬前 32 个，
 * 第 33 个精确 held（两端都留在旧位置，不进入普通上传/删除），下一轮续完；
 * 锚点重绑、旧空壳保留、下一轮与重启都零计划。
 *
 * 通用默认（未挂服务器策略）：首批一律 32，不排等待；即使挂坚果云策略
 * （fresh >36 才降到 22、等待阈值 4/16），33/36 仍按 32 首批，33→1、36→4
 * 继续立即续完，不进入等待窗口。本文件的用例不挂策略，保护未知服务器的
 * 通用行为。
 *
 * 画像必须包含 `no-collection-etag`：真实坚果云集合 PROPFIND 没有 ETag，
 * 只给集合发 ETag 的 fake 会让执行器走不到路径身份安全闸。
 */
describe("A 第四阶段：路径身份 33/36 文件文件夹改名跨轮完成", () => {
  it("33 个文件：首轮 32 + 次轮 1，held 成员留旧路径，pending 清空且下一轮/重启零计划", async () => {
    const localFiles: Record<string, string> = {
      [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n",
    };
    for (let index = 0; index < 33; index++) {
      localFiles[`docs/f${String(index).padStart(2, "0")}.md`]
        = `content-${index}`;
    }
    const harness = await createWebDavColdStartHarness({
      profiles: [...NUTSTORE_PROFILES, "no-collection-etag"],
      localFiles,
      localFolders: ["docs"],
    });
    try {
      expect((await harness.runRound("manual")).message)
        .toBe("result.pausedForReview");
      expect(await harness.confirmRound(harness.state.planReviewAuthorization!))
        .toMatchObject({ success: true, errors: 0, uploaded: 34 });
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("docs", "renamed");

      const beforeFirst = harness.fake.requests.length;
      const first = await harness.runRound("manual");
      console.log("WEBDAV_MULTIROUND_33_ROUND1", JSON.stringify({
        filesMoved: first.filesMoved ?? 0,
        uploaded: first.uploaded,
        deleted: first.deleted,
        deferred: first.deferred,
        requests: harness.fake.requests.length - beforeFirst,
      }));
      expect(first).toMatchObject({
        success: true,
        errors: 0,
        foldersCreated: 1,
        foldersMoved: 0,
        filesMoved: 32,
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
        conflicts: 0,
        deferred: 0,
      });
      expect(harness.remoteText(`${root}/docs/f32.md`)).toBe("content-32");
      expect(harness.remoteText(`${root}/renamed/f32.md`)).toBeNull();
      expect(harness.files.get("renamed/f32.md")).toBe("content-32");
      expect(harness.remoteText(`${root}/renamed/f00.md`)).toBe("content-0");
      expect(harness.remoteText(`${root}/docs/f00.md`)).toBeNull();
      expect(harness.state.pendingPathIdentityFolderMoves).toHaveLength(1);
      expect(harness.state.pendingPathIdentityFolderMoves[0].members)
        .toHaveLength(33);
      // 33→1：剩余 ≤4，不进入等待窗口，下一轮立即续完。
      expect(harness.state.pendingPathIdentityFolderMoves[0].notBefore)
        .toBeUndefined();

      const beforeSecond = harness.fake.requests.length;
      const second = await harness.runRound("manual");
      console.log("WEBDAV_MULTIROUND_33_ROUND2", JSON.stringify({
        filesMoved: second.filesMoved ?? 0,
        uploaded: second.uploaded,
        deleted: second.deleted,
        deferred: second.deferred,
        requests: harness.fake.requests.length - beforeSecond,
      }));
      expect(second).toMatchObject({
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
      expect(harness.remoteText(`${root}/renamed/f32.md`)).toBe("content-32");
      expect(harness.remoteText(`${root}/docs/f32.md`)).toBeNull();
      expect(harness.files.get("renamed/f32.md")).toBe("content-32");
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
      expect(Object.values(
        harness.state.getCommittedV2Envelope()!.folderAnchors!.byAnchorId,
      ).map((anchor) => anchor.lastPath).sort()).toEqual(["renamed"]);
      expect(harness.state.retainedEmptyCollections.map((entry) => entry.path))
        .toEqual(["docs"]);

      expect(await harness.runRound("manual")).toMatchObject({
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
        filesMoved: 0,
        foldersCreated: 0,
        conflicts: 0,
        deferred: 0,
        errors: 0,
      });
      const restarted = await harness.restart();
      expect(await restarted.runRound("manual")).toMatchObject({
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
        filesMoved: 0,
        foldersCreated: 0,
        conflicts: 0,
        deferred: 0,
        errors: 0,
      });
    } finally {
      await harness.dispose();
    }
  }, 180_000);

  it("36 个文件：快照 36 不超过大夹门槛，首轮仍 32、剩 4 不等待并立即续完", async () => {
    const localFiles: Record<string, string> = {
      [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n",
    };
    for (let index = 0; index < 36; index++) {
      localFiles[`docs/f${String(index).padStart(2, "0")}.md`]
        = `content-${index}`;
    }
    const harness = await createWebDavColdStartHarness({
      profiles: [...NUTSTORE_PROFILES, "no-collection-etag"],
      localFiles,
      localFolders: ["docs"],
    });
    try {
      expect((await harness.runRound("manual")).message)
        .toBe("result.pausedForReview");
      expect(await harness.confirmRound(harness.state.planReviewAuthorization!))
        .toMatchObject({ success: true, errors: 0, uploaded: 37 });
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("docs", "renamed");

      const beforeFirst = harness.fake.requests.length;
      const first = await harness.runRound("manual");
      console.log("WEBDAV_MULTIROUND_36_ROUND1", JSON.stringify({
        filesMoved: first.filesMoved ?? 0,
        uploaded: first.uploaded,
        deleted: first.deleted,
        deferred: first.deferred,
        requests: harness.fake.requests.length - beforeFirst,
      }));
      expect(first).toMatchObject({
        success: true,
        errors: 0,
        foldersCreated: 1,
        filesMoved: 32,
        uploaded: 0,
        deleted: 0,
        deferred: 0,
      });
      expect(harness.state.pendingPathIdentityFolderMoves[0].members)
        .toHaveLength(36);
      expect(harness.state.pendingPathIdentityFolderMoves[0].notBefore)
        .toBeUndefined();
      expect(harness.remoteText(`${root}/renamed/f31.md`)).toBe("content-31");
      expect(harness.remoteText(`${root}/docs/f32.md`)).toBe("content-32");
      expect(harness.remoteText(`${root}/renamed/f32.md`)).toBeNull();

      const beforeSecond = harness.fake.requests.length;
      const second = await harness.runRound("manual");
      console.log("WEBDAV_MULTIROUND_36_ROUND2", JSON.stringify({
        filesMoved: second.filesMoved ?? 0,
        uploaded: second.uploaded,
        deleted: second.deleted,
        deferred: second.deferred,
        requests: harness.fake.requests.length - beforeSecond,
      }));
      expect(second).toMatchObject({
        success: true,
        errors: 0,
        foldersCreated: 0,
        filesMoved: 4,
        uploaded: 0,
        deleted: 0,
        deferred: 0,
      });
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
      expect(harness.remoteText(`${root}/renamed/f35.md`)).toBe("content-35");
      expect(harness.remoteText(`${root}/docs/f35.md`)).toBeNull();
      expect(await harness.runRound("manual")).toMatchObject({
        filesMoved: 0,
        uploaded: 0,
        deleted: 0,
        deferred: 0,
        errors: 0,
      });
    } finally {
      await harness.dispose();
    }
  }, 180_000);
});
