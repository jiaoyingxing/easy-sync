/**
 * WebDAV 轻量档 S5（DECISIONS 2026-12-26.04）：冲突与确认简化。
 *
 * 两边都改／同时新建自动保留两份继续（另见 webdav-conflict-keep-both 与矩阵）；
 * 本文件钉删除类冲突与确认：
 * - 本机删了、云端又改：先把远端旧内容留底，再自动删远端；
 * - 云端删了、本机又改：保留本机版并自动重新上传；
 * - 首次加入仍走既有审阅（pausedForReview）。
 */
import { describe, expect, it } from "vitest";
import {
  createWebDavColdStartHarness,
  WEBDAV_COLD_START_USER_PATH,
  WEBDAV_COLD_START_USER_TEXT,
} from "./helpers/webdav-cold-start-harness";

const PATH = WEBDAV_COLD_START_USER_PATH;

async function firstSync(
  harness: Awaited<ReturnType<typeof createWebDavColdStartHarness>>,
): Promise<void> {
  // 首次加入审阅保留（S5 明确保留）：新仓库首轮仍暂停等确认。
  expect((await harness.runRound("manual")).message).toBe("result.pausedForReview");
  const result = await harness.confirmRound(
    harness.state.planReviewAuthorization!,
  );
  expect(result).toMatchObject({ success: true, errors: 0, uploaded: 1 });
}

describe("WebDAV 轻量档 S5：删除类冲突自动留底后继续", () => {
  it("本机删了、远端又改：先留底远端新版本，再自动删远端并继续", async () => {
    const harness = await createWebDavColdStartHarness();
    try {
      await firstSync(harness);
      harness.deleteLocal(PATH);
      expect(await harness.putRemote(
        `${harness.fake.rootPath}/${PATH}`,
        "remote edit after local delete\n",
      )).toBeLessThan(300);

      const result = await harness.runRound("manual");
      expect(result).toMatchObject({
        success: true,
        errors: 0,
        conflicts: 0,
        deleted: 1,
      });
      expect(harness.remoteText(`${harness.fake.rootPath}/${PATH}`)).toBeNull();
      expect(harness.stashCalls).toEqual([
        expect.objectContaining({
          path: PATH,
          text: "remote edit after local delete\n",
          reason: "delete",
        }),
      ]);
      const next = await harness.runRound("manual");
      expect(next).toMatchObject({
        success: true,
        errors: 0,
        conflicts: 0,
        deleted: 0,
      });
    } finally {
      await harness.dispose();
    }
  }, 120_000);

  it("远端删了、本机又改：保留本机版并自动重新上传", async () => {
    const harness = await createWebDavColdStartHarness();
    try {
      await firstSync(harness);
      expect(await harness.deleteRemote(
        `${harness.fake.rootPath}/${PATH}`,
      )).toBeLessThan(400);
      harness.setLocalFile(PATH, "local edit after remote delete\n");

      const result = await harness.runRound("manual");
      expect(result).toMatchObject({
        success: true,
        errors: 0,
        conflicts: 0,
        uploaded: 1,
      });
      expect(harness.remoteText(`${harness.fake.rootPath}/${PATH}`))
        .toBe("local edit after remote delete\n");
      expect(harness.files.get(PATH)).toBe("local edit after remote delete\n");
      const next = await harness.runRound("manual");
      expect(next).toMatchObject({
        success: true,
        errors: 0,
        conflicts: 0,
        uploaded: 0,
      });
    } finally {
      await harness.dispose();
    }
  }, 120_000);

  it("首次加入仓库仍暂停审阅（不被冲突简化绕过）", async () => {
    const harness = await createWebDavColdStartHarness();
    try {
      const first = await harness.runRound("manual");
      expect(first.message).toBe("result.pausedForReview");
      expect(harness.files.get(PATH)).toBe(WEBDAV_COLD_START_USER_TEXT);
      expect(harness.remoteText(`${harness.fake.rootPath}/${PATH}`)).toBeNull();
    } finally {
      await harness.dispose();
    }
  }, 120_000);

  it("单向同步不自动上传：云端删、本机改保持冲突且不写远端", async () => {
    const harness = await createWebDavColdStartHarness();
    try {
      await firstSync(harness);
      harness.executor.setSyncDirection("one-way");
      expect(await harness.deleteRemote(
        `${harness.fake.rootPath}/${PATH}`,
      )).toBeLessThan(400);
      harness.setLocalFile(PATH, "local edit after remote delete\n");

      const result = await harness.runRound("manual");
      expect(result).toMatchObject({
        uploaded: 0,
        conflicts: 1,
      });
      expect(harness.remoteText(`${harness.fake.rootPath}/${PATH}`)).toBeNull();
      expect(harness.files.get(PATH)).toBe("local edit after remote delete\n");
    } finally {
      await harness.dispose();
    }
  }, 120_000);

  it("云端空文件被覆盖前也能留底并继续", async () => {
    const harness = await createWebDavColdStartHarness();
    try {
      await firstSync(harness);
      expect(await harness.putRemote(
        `${harness.fake.rootPath}/${PATH}`,
        "",
      )).toBeLessThan(300);
      harness.setLocalFile(PATH, "local edit after remote became empty\n");

      const result = await harness.runRound("manual");
      expect(result).toMatchObject({
        success: true,
        errors: 0,
        uploaded: 1,
        conflicts: 0,
      });
      expect(harness.remoteText(`${harness.fake.rootPath}/${PATH}`))
        .toBe("local edit after remote became empty\n");
      expect(harness.stashCalls).toEqual([
        expect.objectContaining({
          path: PATH,
          text: "",
          reason: "overwrite",
        }),
      ]);
    } finally {
      await harness.dispose();
    }
  }, 120_000);
});
