import "fake-indexeddb/auto";

import { describe, expect, it } from "vitest";
import type { WebDavClient } from "../src/providers/webdav/webdav-client";
import type { WebDavTransport } from "../src/providers/webdav/webdav-probe";
import { FakeWebDavServer } from "./helpers/fake-webdav";
import {
  createLiveWebDavTransport,
  liveBasePath,
  liveRaw,
  readLiveWebDavConfig,
  requestCountDelta,
} from "./helpers/live-webdav";
import { createWebDavColdStartHarness } from "./helpers/webdav-cold-start-harness";

/**
 * 真实 WebDAV 小规模 A 验证：32 文件单轮改名＋33 文件跨 32 批次两轮
 * （32＋1）自动续做＋成员快照。
 *
 * 默认跳过；设置 EASYSYNC_WEBDAV_LIVE=1 及 endpoint／user／password 后运行。
 * 与 `webdav-live-engine-small` 同形：只写账号根部下唯一子集合，控制
 * 请求量在免费额度内，结束递归清理；坚果云空集合 DELETE 403/404 时保留
 * 空壳并记录清理结果。真实读数只代表这一次账号／时段，不外推所有服务器。
 */
const config = readLiveWebDavConfig();
const FILE_COUNT = 32;

/** 递归删除测试集合；集合 DELETE 403/404 视为空壳保留。 */
async function deleteTree(
  liveConfig: NonNullable<ReturnType<typeof readLiveWebDavConfig>>,
  client: WebDavClient,
  relativePath: string,
  rootAbsolute: string,
): Promise<number> {
  const listing = await client.list(relativePath);
  let deleted = 0;
  for (const entry of listing) {
    if (entry.kind === "collection") {
      await deleteTree(liveConfig, client, entry.relativePath, rootAbsolute);
      continue;
    }
    const response = await liveRaw(
      liveConfig,
      "DELETE",
      `${rootAbsolute}/${entry.relativePath}`,
    );
    if (response.status !== 204 && response.status !== 404) {
      throw new Error(
        `live cleanup failed for ${entry.relativePath}: HTTP ${response.status}`,
      );
    }
    deleted += 1;
  }
  const directory = relativePath.length === 0
    ? rootAbsolute
    : `${rootAbsolute}/${relativePath}`;
  const removed = await liveRaw(liveConfig, "DELETE", `${directory}/`);
  if (removed.status !== 204 && removed.status !== 404 && removed.status !== 403) {
    throw new Error(`live cleanup failed for ${directory}: HTTP ${removed.status}`);
  }
  return deleted + (removed.status === 204 ? 1 : 0);
}

function requestTotal(delta: Readonly<Record<string, number>>): number {
  return Object.values(delta).reduce((sum, count) => sum + count, 0);
}

describe.skipIf(config === null)("live WebDAV A first slice (32/33 files + member snapshot)", () => {
  it("commits a 32-file folder rename on a real server and reports request counts", async () => {
    if (config === null) throw new Error("live WebDAV config is required");
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    // 坚果云 sandbox 名长度有限；32 场景用短前缀以容纳更长测试目录。
    const folder = `a32-${suffix}`;
    const folderPath = `${liveBasePath(config.endpoint)}/${folder}`;
    const endpoint = `${new URL(config.endpoint).origin}${folderPath}`;
    const expectedByPath = new Map<string, string>();
    const localFiles: Record<string, string> = {
      "note.md": `# root note ${suffix}\n`,
    };
    expectedByPath.set("note.md", localFiles["note.md"]!);
    for (let index = 0; index < FILE_COUNT; index++) {
      const path = `docs/f${String(index).padStart(2, "0")}.md`;
      const text = `# note ${index} ${suffix}\n`;
      localFiles[path] = text;
      expectedByPath.set(path, text);
    }
    const summary: Record<string, unknown> = {
      endpoint,
      count: FILE_COUNT,
      seeded: 0,
      cleanupStatus: null,
    };
    let folderCreated = false;
    let harness: Awaited<ReturnType<typeof createWebDavColdStartHarness>> | null = null;

    try {
      const mkcol = await liveRaw(config, "MKCOL", folderPath);
      expect([201, 405]).toContain(mkcol.status);
      folderCreated = true;

      harness = await createWebDavColdStartHarness({
        server: new FakeWebDavServer({ rootPath: "/" }),
        port: 1,
        transport: createLiveWebDavTransport({
          trace: process.env.EASYSYNC_LIVE_REQUEST_TRACE === "1"
            ? (line) => console.error("LIVE_REQUEST", line)
            : undefined,
        }),
        endpoint,
        username: config.username,
        password: config.password,
        vaultName: `live-a32-${suffix}`,
        localFiles,
        localFolders: ["docs"],
        diag: {
          log: () => undefined,
          warn: () => undefined,
          error: (...args: unknown[]) => {
            console.error("LIVE_A32_DIAG", ...args);
          },
          isEnabled: () => true,
        },
      });
      try {
        const reviewStarted = Date.now();
        const review = await harness.runRound("manual");
        expect(review.message).toBe("result.pausedForReview");
        const authorization = harness.state.planReviewAuthorization;
        expect(authorization).toBeTruthy();
        const reviewMs = Date.now() - reviewStarted;
        const reviewRequests = requestCountDelta(
          {},
          harness.client.requestCountsByMethod,
        );

        const confirmStarted = Date.now();
        const afterReview = harness.client.requestCountsByMethod;
        const confirmed = await harness.confirmRound(authorization ?? undefined);
        const confirmMs = Date.now() - confirmStarted;
        expect(confirmed).toMatchObject({
          success: true,
          errors: 0,
          uploaded: FILE_COUNT + 1,
          downloaded: 0,
          deleted: 0,
        });
        await harness.executor.settleBackgroundTasks();
        const afterConfirm = harness.client.requestCountsByMethod;

        harness.renameLocalFolder("docs", "renamed");
        let snapshotMemberCount = -1;
        const renameStarted = Date.now();
        const renamed = await harness.runRound("manual", {
          onFileComplete: () => {
            if (snapshotMemberCount >= 0) return;
            snapshotMemberCount = harness!.state.pendingPathIdentityFolderMoves[0]
              ?.members?.length ?? 0;
          },
        });
        const renameMs = Date.now() - renameStarted;
        await harness.executor.settleBackgroundTasks();
        const afterRename = harness.client.requestCountsByMethod;
        const renameRequests = requestCountDelta(afterConfirm, afterRename);
        expect(renamed).toMatchObject({
          success: true,
          errors: 0,
          uploaded: 0,
          downloaded: 0,
          foldersCreated: 1,
          foldersMoved: 0,
          filesMoved: FILE_COUNT,
          deleted: 0,
          conflicts: 0,
          deferred: 0,
        });
        expect(snapshotMemberCount).toBe(FILE_COUNT);
        expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);

        const nextStarted = Date.now();
        const next = await harness.runRound("manual");
        const nextMs = Date.now() - nextStarted;
        const afterNext = harness.client.requestCountsByMethod;
        expect(next).toMatchObject({
          success: true,
          errors: 0,
          uploaded: 0,
          downloaded: 0,
          filesMoved: 0,
          foldersCreated: 0,
          foldersMoved: 0,
          deleted: 0,
          conflicts: 0,
          deferred: 0,
        });
        expect(requestTotal(requestCountDelta(afterRename, afterNext)))
          .toBeGreaterThan(0);

        const verifyStarted = Date.now();
        for (let index = 0; index < FILE_COUNT; index++) {
          const name = `f${String(index).padStart(2, "0")}.md`;
          const moved = await liveRaw(
            config,
            "GET",
            `${folderPath}/renamed/${name}`,
          );
          expect(moved.status).toBe(200);
          expect(moved.body).toBe(`# note ${index} ${suffix}\n`);
          const old = await liveRaw(config, "GET", `${folderPath}/docs/${name}`);
          expect(old.status).toBe(404);
        }
        const verifyOriginal = await liveRaw(
          config,
          "GET",
          `${folderPath}/note.md`,
        );
        expect(verifyOriginal.status).toBe(200);
        expect(verifyOriginal.body).toBe(`# root note ${suffix}\n`);
        const verifyMs = Date.now() - verifyStarted;

        summary.seeded = FILE_COUNT + 1;
        summary.reviewMs = reviewMs;
        summary.confirmMs = confirmMs;
        summary.renameMs = renameMs;
        summary.nextMs = nextMs;
        summary.verifyMs = verifyMs;
        summary.snapshotMemberCount = snapshotMemberCount;
        // 真实 GET 不经过 harness 的 client 计数；单列以便合计。
        summary.requests = {
          review: reviewRequests,
          confirm: requestCountDelta(afterReview, afterConfirm),
          rename: renameRequests,
          renameTotal: requestTotal(renameRequests),
          next: requestCountDelta(afterRename, afterNext),
          verifyRaw: FILE_COUNT * 2 + 1,
        };
        summary.verifiedFiles = FILE_COUNT;
        summary.oldPaths404 = FILE_COUNT;
        console.log(`LIVE_A32_RESULT ${JSON.stringify(summary)}`);
      } finally {
        await harness.executor.settleBackgroundTasks().catch(() => undefined);
        if (folderCreated) {
          try {
            summary.cleanupDeleted = await deleteTree(
              config,
              harness.client,
              "",
              folderPath,
            );
          } catch (error) {
            summary.cleanupError = error instanceof Error
              ? error.message
              : String(error);
          }
        }
        await harness.dispose();
      }
    } finally {
      if (!harness && folderCreated) {
        const removed = await liveRaw(config, "DELETE", `${folderPath}/`);
        summary.cleanupStatus = removed.status;
      }
      console.log(`LIVE_A32_SUMMARY ${JSON.stringify(summary)}`);
    }
  }, 1_200_000);

  it("commits a 33-file folder rename across two real rounds (32 + 1)", async () => {
    if (config === null) throw new Error("live WebDAV config is required");
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const count = 33;
    const folder = `a33-${suffix}`;
    const folderPath = `${liveBasePath(config.endpoint)}/${folder}`;
    const endpoint = `${new URL(config.endpoint).origin}${folderPath}`;
    const localFiles: Record<string, string> = {
      "note.md": `# root note ${suffix}\n`,
    };
    for (let index = 0; index < count; index++) {
      localFiles[`docs/f${String(index).padStart(2, "0")}.md`] =
        `# note ${index} ${suffix}\n`;
    }
    const summary: Record<string, unknown> = {
      endpoint,
      count,
      seeded: 0,
      cleanupStatus: null,
    };
    let folderCreated = false;
    let harness: Awaited<ReturnType<typeof createWebDavColdStartHarness>> | null = null;
    try {
      const mkcol = await liveRaw(config, "MKCOL", folderPath);
      expect([201, 405]).toContain(mkcol.status);
      folderCreated = true;
      harness = await createWebDavColdStartHarness({
        server: new FakeWebDavServer({ rootPath: "/" }),
        port: 1,
        transport: createLiveWebDavTransport({
          trace: process.env.EASYSYNC_LIVE_REQUEST_TRACE === "1"
            ? (line) => console.error("LIVE_REQUEST", line)
            : undefined,
        }),
        endpoint,
        username: config.username,
        password: config.password,
        vaultName: `live-a33-${suffix}`,
        localFiles,
        localFolders: ["docs"],
        diag: {
          log: () => undefined,
          warn: () => undefined,
          error: (...args: unknown[]) => {
            console.error("LIVE_A33_DIAG", ...args);
          },
          isEnabled: () => true,
        },
      });
      try {
        const reviewStarted = Date.now();
        const review = await harness.runRound("manual");
        expect(review.message).toBe("result.pausedForReview");
        const authorization = harness.state.planReviewAuthorization;
        expect(authorization).toBeTruthy();
        const reviewMs = Date.now() - reviewStarted;
        const reviewRequests = requestCountDelta(
          {},
          harness.client.requestCountsByMethod,
        );
        const afterReview = harness.client.requestCountsByMethod;
        const confirmStarted = Date.now();
        const confirmed = await harness.confirmRound(authorization ?? undefined);
        const confirmMs = Date.now() - confirmStarted;
        expect(confirmed).toMatchObject({
          success: true,
          errors: 0,
          uploaded: count + 1,
          downloaded: 0,
          deleted: 0,
        });
        await harness.executor.settleBackgroundTasks();
        const afterConfirm = harness.client.requestCountsByMethod;

        harness.renameLocalFolder("docs", "renamed");
        let snapshotMemberCount = -1;
        const round1Started = Date.now();
        const round1 = await harness.runRound("manual", {
          onFileComplete: () => {
            if (snapshotMemberCount >= 0) return;
            snapshotMemberCount = harness!.state.pendingPathIdentityFolderMoves[0]
              ?.members?.length ?? 0;
          },
        });
        const round1Ms = Date.now() - round1Started;
        await harness.executor.settleBackgroundTasks();
        const afterRound1 = harness.client.requestCountsByMethod;
        expect(round1).toMatchObject({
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
        expect(snapshotMemberCount).toBe(count);
        expect(harness.state.pendingPathIdentityFolderMoves).toHaveLength(1);
        expect(harness.state.pendingPathIdentityFolderMoves[0].members)
          .toHaveLength(count);

        const round2Started = Date.now();
        const round2 = await harness.runRound("manual");
        const round2Ms = Date.now() - round2Started;
        await harness.executor.settleBackgroundTasks();
        const afterRound2 = harness.client.requestCountsByMethod;
        expect(round2).toMatchObject({
          success: true,
          errors: 0,
          uploaded: 0,
          downloaded: 0,
          filesMoved: 1,
          deleted: 0,
          conflicts: 0,
          deferred: 0,
        });
        expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);

        const nextStarted = Date.now();
        const next = await harness.runRound("manual");
        const nextMs = Date.now() - nextStarted;
        const afterNext = harness.client.requestCountsByMethod;
        expect(next).toMatchObject({
          success: true,
          errors: 0,
          uploaded: 0,
          downloaded: 0,
          filesMoved: 0,
          foldersCreated: 0,
          foldersMoved: 0,
          deleted: 0,
          conflicts: 0,
          deferred: 0,
        });
        expect(requestTotal(requestCountDelta(afterRound2, afterNext)))
          .toBeGreaterThan(0);

        const verifyStarted = Date.now();
        for (let index = 0; index < count; index++) {
          const name = `f${String(index).padStart(2, "0")}.md`;
          const moved = await liveRaw(
            config,
            "GET",
            `${folderPath}/renamed/${name}`,
          );
          expect(moved.status).toBe(200);
          expect(moved.body).toBe(`# note ${index} ${suffix}\n`);
          const old = await liveRaw(config, "GET", `${folderPath}/docs/${name}`);
          expect(old.status).toBe(404);
        }
        const verifyOriginal = await liveRaw(
          config,
          "GET",
          `${folderPath}/note.md`,
        );
        expect(verifyOriginal.status).toBe(200);
        expect(verifyOriginal.body).toBe(`# root note ${suffix}\n`);
        const verifyMs = Date.now() - verifyStarted;

        const round1Requests = requestCountDelta(afterConfirm, afterRound1);
        const round2Requests = requestCountDelta(afterRound1, afterRound2);
        summary.seeded = count + 1;
        summary.reviewMs = reviewMs;
        summary.confirmMs = confirmMs;
        summary.round1Ms = round1Ms;
        summary.round2Ms = round2Ms;
        summary.nextMs = nextMs;
        summary.verifyMs = verifyMs;
        summary.snapshotMemberCount = snapshotMemberCount;
        summary.requests = {
          review: reviewRequests,
          confirm: requestCountDelta(afterReview, afterConfirm),
          round1: round1Requests,
          round1Total: requestTotal(round1Requests),
          round2: round2Requests,
          round2Total: requestTotal(round2Requests),
          renameTotal: requestTotal(round1Requests) + requestTotal(round2Requests),
          next: requestCountDelta(afterRound2, afterNext),
          verifyRaw: count * 2 + 1,
        };
        summary.verifiedFiles = count;
        summary.oldPaths404 = count;
        console.log(`LIVE_A33_RESULT ${JSON.stringify(summary)}`);
      } finally {
        await harness.executor.settleBackgroundTasks().catch(() => undefined);
        if (folderCreated) {
          try {
            summary.cleanupDeleted = await deleteTree(
              config,
              harness.client,
              "",
              folderPath,
            );
          } catch (error) {
            summary.cleanupError = error instanceof Error
              ? error.message
              : String(error);
          }
        }
        await harness.dispose();
      }
    } finally {
      if (!harness && folderCreated) {
        const removed = await liveRaw(config, "DELETE", `${folderPath}/`);
        summary.cleanupStatus = removed.status;
      }
      console.log(`LIVE_A33_SUMMARY ${JSON.stringify(summary)}`);
    }
  }, 1_800_000);

  it("real partial MOVE failure + mid-flight remote new member: only snapshot members move, auto-finalize leaves both", async () => {
    if (config === null) throw new Error("live WebDAV config is required");
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    // 坚果云 sandbox 名有长度上限；恢复用例用短前缀（engine-a24-… 也在此内）。
    const folder = `a24r-${suffix}`;
    const folderPath = `${liveBasePath(config.endpoint)}/${folder}`;
    const endpoint = `${new URL(config.endpoint).origin}${folderPath}`;
    const names = ["a", "b", "c", "d"];
    const localFiles: Record<string, string> = {
      "note.md": `# root note ${suffix}\n`,
    };
    for (const name of names) {
      localFiles[`docs/${name}.md`] = `# ${name} ${suffix}\n`;
    }
    const extraText = `# extra from another device ${suffix}\n`;
    const summary: Record<string, unknown> = {
      endpoint,
      count: names.length,
      seeded: 0,
      cleanupStatus: null,
    };
    let folderCreated = false;
    let harness: Awaited<ReturnType<typeof createWebDavColdStartHarness>> | null = null;

    try {
      const mkcol = await liveRaw(config, "MKCOL", folderPath);
      expect([201, 405]).toContain(mkcol.status);
      folderCreated = true;
      const baseTransport = createLiveWebDavTransport();
      let failArmed = true;
      const failPath = `${folderPath}/docs/a.md`;
      const transport: WebDavTransport = async (request) => {
        if (
          failArmed
          && request.method === "MOVE"
          && new URL(request.url).pathname === failPath
        ) {
          // 合成的一次失败：不发送到服务器，模拟服务器拒绝这一条文件 MOVE。
          return { status: 409, headers: {}, body: new ArrayBuffer(0) };
        }
        return baseTransport(request);
      };
      harness = await createWebDavColdStartHarness({
        server: new FakeWebDavServer({ rootPath: "/" }),
        port: 1,
        transport,
        endpoint,
        username: config.username,
        password: config.password,
        vaultName: `live-a24-resume-${suffix}`,
        localFiles,
        localFolders: ["docs"],
        diag: {
          log: () => undefined,
          warn: () => undefined,
          error: (...args: unknown[]) => {
            console.error("LIVE_A24_RESUME_DIAG", ...args);
          },
          isEnabled: () => true,
        },
      });
      try {
        const review = await harness.runRound("manual");
        expect(review.message).toBe("result.pausedForReview");
        const authorization = harness.state.planReviewAuthorization;
        expect(authorization).toBeTruthy();
        expect(await harness.confirmRound(authorization ?? undefined)).toMatchObject({
          success: true,
          errors: 0,
          uploaded: names.length + 1,
        });
        await harness.executor.settleBackgroundTasks();

        harness.renameLocalFolder("docs", "renamed");
        const beforePartial = harness.client.requestCountsByMethod;
        const partial = await harness.runRound("manual");
        await harness.executor.settleBackgroundTasks();
        const afterPartial = harness.client.requestCountsByMethod;
        expect(partial.success).toBe(true);
        expect(partial.errors).toBe(0);
        expect(partial.deferred).toBeGreaterThan(0);
        expect(partial.filesMoved).toBeGreaterThan(0);
        expect(partial.filesMoved).toBeLessThan(names.length);
        const pendingAfterPartial = harness.state.pendingPathIdentityFolderMoves;
        expect(pendingAfterPartial).toHaveLength(1);
        expect(pendingAfterPartial[0].members).toHaveLength(names.length);
        const movedDuringPartial = partial.filesMoved;
        expect((await liveRaw(config, "GET", `${folderPath}/docs/a.md`)).status)
          .toBe(200);
        expect((await liveRaw(config, "GET", `${folderPath}/renamed/a.md`)).status)
          .toBe(404);

        // 另一台设备在旧文件夹新增一个文件；随后本机清除注入失败并续做。
        failArmed = false;
        const putExtra = await liveRaw(
          config,
          "PUT",
          `${folderPath}/docs/extra.md`,
          extraText,
        );
        expect([201, 204]).toContain(putExtra.status);
        const beforeResume = harness.client.requestCountsByMethod;
        const resumed = await harness.runRound("manual");
        await harness.executor.settleBackgroundTasks();
        const afterResume = harness.client.requestCountsByMethod;
        expect(resumed).toMatchObject({
          success: true,
          errors: 0,
          uploaded: 0,
          downloaded: 1,
          deleted: 0,
          filesMoved: names.length - movedDuringPartial,
          conflicts: 0,
          deferred: 0,
        });
        expect(harness.state.pendingPathIdentityFolderMoves).toHaveLength(1);
        expect(harness.files.get("docs/extra.md")).toBe(extraText);
        expect(harness.files.get("renamed/extra.md")).toBeUndefined();
        expect((await liveRaw(config, "GET", `${folderPath}/docs/extra.md`)).status)
          .toBe(200);
        expect((await liveRaw(config, "GET", `${folderPath}/renamed/extra.md`)).status)
          .toBe(404);

        // 下一轮零动作：自动结束跟随，只清本地续做记录；两侧按普通文件夹并存。
        const beforeStalled = harness.client.requestCountsByMethod;
        const stalled = await harness.runRound("manual");
        await harness.executor.settleBackgroundTasks();
        const afterStalled = harness.client.requestCountsByMethod;
        expect(stalled).toMatchObject({
          success: true,
          errors: 0,
          uploaded: 0,
          downloaded: 0,
          deleted: 0,
          filesMoved: 0,
          foldersCreated: 0,
          foldersMoved: 0,
          conflicts: 0,
          deferred: 0,
        });
        expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
        expect(harness.files.get("docs/extra.md")).toBe(extraText);
        for (const name of names) {
          expect(harness.files.get(`renamed/${name}.md`)).toBe(`# ${name} ${suffix}\n`);
          expect((await liveRaw(
            config,
            "GET",
            `${folderPath}/renamed/${name}.md`,
          )).body).toBe(`# ${name} ${suffix}\n`);
          expect((await liveRaw(config, "GET", `${folderPath}/docs/${name}.md`)).status)
            .toBe(404);
        }
        expect((await liveRaw(config, "GET", `${folderPath}/docs/extra.md`)).body)
          .toBe(extraText);
        expect((await liveRaw(config, "GET", `${folderPath}/note.md`)).status)
          .toBe(200);

        summary.seeded = names.length + 1;
        summary.snapshotMembers = pendingAfterPartial[0].members?.length ?? -1;
        summary.partial = {
          filesMoved: movedDuringPartial,
          deferred: partial.deferred,
          requests: requestCountDelta(beforePartial, afterPartial),
          total: requestTotal(requestCountDelta(beforePartial, afterPartial)),
        };
        summary.resume = {
          filesMoved: resumed.filesMoved,
          downloaded: resumed.downloaded,
          requests: requestCountDelta(beforeResume, afterResume),
          total: requestTotal(requestCountDelta(beforeResume, afterResume)),
        };
        summary.stalled = {
          requests: requestCountDelta(beforeStalled, afterStalled),
          total: requestTotal(requestCountDelta(beforeStalled, afterStalled)),
        };
        summary.verifiedRenamed = names.length;
        summary.oldPaths404 = names.length;
        summary.extraStayedOld = true;
        console.log(`LIVE_A24_RESUME_RESULT ${JSON.stringify(summary)}`);
      } finally {
        await harness.executor.settleBackgroundTasks().catch(() => undefined);
        if (folderCreated) {
          try {
            summary.cleanupDeleted = await deleteTree(
              config,
              harness.client,
              "",
              folderPath,
            );
          } catch (error) {
            summary.cleanupError = error instanceof Error
              ? error.message
              : String(error);
          }
        }
        await harness.dispose();
      }
    } finally {
      if (!harness && folderCreated) {
        const removed = await liveRaw(config, "DELETE", `${folderPath}/`);
        summary.cleanupStatus = removed.status;
      }
      console.log(`LIVE_A24_RESUME_SUMMARY ${JSON.stringify(summary)}`);
    }
  }, 1_200_000);

  it("commits a 64-file folder rename while default 3-minute waiting rounds run (22 + wait + 32 + 10)", async () => {
    if (config === null) throw new Error("live WebDAV config is required");
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const count = 64;
    const folder = `a64-${suffix}`;
    const folderPath = `${liveBasePath(config.endpoint)}/${folder}`;
    const endpoint = `${new URL(config.endpoint).origin}${folderPath}`;
    const localFiles: Record<string, string> = {
      "note.md": `# root note ${suffix}\n`,
    };
    for (let index = 0; index < count; index++) {
      localFiles[`docs/f${String(index).padStart(2, "0")}.md`] =
        `# note ${index} ${suffix}\n`;
    }
    const summary: Record<string, unknown> = {
      endpoint,
      count,
      seeded: 0,
      cleanupStatus: null,
    };
    let folderCreated = false;
    let harness: Awaited<ReturnType<typeof createWebDavColdStartHarness>> | null = null;
    try {
      const mkcol = await liveRaw(config, "MKCOL", folderPath);
      expect([201, 405]).toContain(mkcol.status);
      folderCreated = true;
      harness = await createWebDavColdStartHarness({
        server: new FakeWebDavServer({ rootPath: "/" }),
        port: 1,
        transport: createLiveWebDavTransport({
          trace: process.env.EASYSYNC_LIVE_REQUEST_TRACE === "1"
            ? (line) => console.error("LIVE_REQUEST", line)
            : undefined,
        }),
        endpoint,
        username: config.username,
        password: config.password,
        vaultName: `live-a64-${suffix}`,
        localFiles,
        localFolders: ["docs"],
        diag: {
          log: () => undefined,
          warn: () => undefined,
          error: (...args: unknown[]) => {
            console.error("LIVE_A64_DIAG", ...args);
          },
          isEnabled: () => true,
        },
      });
      try {
        const reviewStarted = Date.now();
        const review = await harness.runRound("manual");
        expect(review.message).toBe("result.pausedForReview");
        const authorization = harness.state.planReviewAuthorization;
        expect(authorization).toBeTruthy();
        const reviewMs = Date.now() - reviewStarted;
        const reviewRequests = requestCountDelta(
          {},
          harness.client.requestCountsByMethod,
        );
        const afterReview = harness.client.requestCountsByMethod;
        const confirmStarted = Date.now();
        const confirmed = await harness.confirmRound(authorization ?? undefined);
        const confirmMs = Date.now() - confirmStarted;
        expect(confirmed).toMatchObject({
          success: true,
          errors: 0,
          uploaded: count + 1,
          downloaded: 0,
          deleted: 0,
        });
        await harness.executor.settleBackgroundTasks();
        const afterConfirm = harness.client.requestCountsByMethod;

        harness.renameLocalFolder("docs", "renamed");
        const round1Started = Date.now();
        const round1 = await harness.runRound("manual");
        const round1Ms = Date.now() - round1Started;
        await harness.executor.settleBackgroundTasks();
        const afterRound1 = harness.client.requestCountsByMethod;
        expect(round1).toMatchObject({
          success: true,
          errors: 0,
          uploaded: 0,
          downloaded: 0,
          foldersCreated: 1,
          foldersMoved: 0,
          filesMoved: 22,
          deleted: 0,
          conflicts: 0,
          deferred: 0,
        });
        const pendingAfterRound1 = harness.state.pendingPathIdentityFolderMoves;
        expect(pendingAfterRound1).toHaveLength(1);
        expect(pendingAfterRound1[0].members).toHaveLength(count);
        const firstNotBefore = pendingAfterRound1[0].notBefore ?? 0;
        expect(firstNotBefore).toBeGreaterThan(Date.now());

        // 模拟默认自动同步：等待期内每 3 分钟跑一个普通等待轮（不是只跑一个）。
        // 每轮都应 0 move、不误清 pending/notBefore；扫描请求计入同一额度窗口。
        const waitingRounds: Array<Record<string, unknown>> = [];
        const waitingRequestsByMethod: Record<string, number> = {};
        let waitingRequestsTotal = 0;
        let waitingMsTotal = 0;
        let afterWaiting = afterRound1;
        const waitingWindowStarted = Date.now();
        let nextAutoWaitAt = Date.now() + 3 * 60 * 1000;
        while (true) {
          const waitUntil = Math.min(nextAutoWaitAt, firstNotBefore - 2_000);
          if (waitUntil <= Date.now() + 500) break;
          await new Promise((resolve) => setTimeout(resolve, waitUntil - Date.now()));
          if (Date.now() >= firstNotBefore - 2_000) break;
          const waitRoundStarted = Date.now();
          const waiting = await harness.runRound("manual");
          const waitRoundMs = Date.now() - waitRoundStarted;
          await harness.executor.settleBackgroundTasks();
          const afterWaitRound = harness.client.requestCountsByMethod;
          const waitRoundRequests = requestCountDelta(afterWaiting, afterWaitRound);
          expect(waiting).toMatchObject({
            success: true,
            errors: 0,
            uploaded: 0,
            downloaded: 0,
            filesMoved: 0,
            foldersCreated: 0,
            foldersMoved: 0,
            deleted: 0,
            conflicts: 0,
            deferred: 0,
          });
          const pendingWaiting = harness.state.pendingPathIdentityFolderMoves;
          expect(pendingWaiting).toHaveLength(1);
          expect(pendingWaiting[0].members).toHaveLength(count);
          expect(pendingWaiting[0].notBefore).toBe(firstNotBefore);
          const waitRoundTotal = requestTotal(waitRoundRequests);
          waitingRounds.push({
            atMs: waitRoundStarted - waitingWindowStarted,
            ms: waitRoundMs,
            requests: waitRoundRequests,
            total: waitRoundTotal,
          });
          waitingRequestsTotal += waitRoundTotal;
          waitingMsTotal += waitRoundMs;
          for (const [method, amount] of Object.entries(waitRoundRequests)) {
            waitingRequestsByMethod[method] =
              (waitingRequestsByMethod[method] ?? 0) + amount;
          }
          afterWaiting = afterWaitRound;
          nextAutoWaitAt += 3 * 60 * 1000;
          if (waitingRounds.length >= 14) break;
        }
        expect(waitingRounds.length).toBeGreaterThanOrEqual(8);

        // 等到 notBefore + 1.5s；期间不再发同步请求（自动节奏已在上面的循环里）。
        const remainingWaitMs = Math.max(
          0,
          firstNotBefore - Date.now() + 1_500,
        );
        await new Promise((resolve) => setTimeout(resolve, remainingWaitMs));
        const waitMs = Date.now() - waitingWindowStarted;

        const round2Started = Date.now();
        const round2 = await harness.runRound("manual");
        const round2Ms = Date.now() - round2Started;
        await harness.executor.settleBackgroundTasks();
        const afterRound2 = harness.client.requestCountsByMethod;
        expect(round2).toMatchObject({
          success: true,
          errors: 0,
          uploaded: 0,
          downloaded: 0,
          filesMoved: 32,
          deleted: 0,
          conflicts: 0,
          deferred: 0,
        });
        const pendingAfterRound2 = harness.state.pendingPathIdentityFolderMoves;
        expect(pendingAfterRound2).toHaveLength(1);
        expect(pendingAfterRound2[0].members).toHaveLength(count);
        expect(pendingAfterRound2[0].notBefore).toBeUndefined();

        const round3Started = Date.now();
        const round3 = await harness.runRound("manual");
        const round3Ms = Date.now() - round3Started;
        await harness.executor.settleBackgroundTasks();
        const afterRound3 = harness.client.requestCountsByMethod;
        expect(round3).toMatchObject({
          success: true,
          errors: 0,
          uploaded: 0,
          downloaded: 0,
          filesMoved: 10,
          deleted: 0,
          conflicts: 0,
          deferred: 0,
        });
        expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);

        const nextStarted = Date.now();
        const next = await harness.runRound("manual");
        const nextMs = Date.now() - nextStarted;
        await harness.executor.settleBackgroundTasks();
        const afterNext = harness.client.requestCountsByMethod;
        expect(next).toMatchObject({
          success: true,
          errors: 0,
          uploaded: 0,
          downloaded: 0,
          filesMoved: 0,
          foldersCreated: 0,
          foldersMoved: 0,
          deleted: 0,
          conflicts: 0,
          deferred: 0,
        });
        expect(requestTotal(requestCountDelta(afterRound3, afterNext)))
          .toBeGreaterThan(0);

        const verifyStarted = Date.now();
        for (let index = 0; index < count; index++) {
          const name = `f${String(index).padStart(2, "0")}.md`;
          const moved = await liveRaw(
            config,
            "GET",
            `${folderPath}/renamed/${name}`,
          );
          expect(moved.status).toBe(200);
          expect(moved.body).toBe(`# note ${index} ${suffix}\n`);
          const old = await liveRaw(config, "GET", `${folderPath}/docs/${name}`);
          expect(old.status).toBe(404);
        }
        const verifyOriginal = await liveRaw(
          config,
          "GET",
          `${folderPath}/note.md`,
        );
        expect(verifyOriginal.status).toBe(200);
        expect(verifyOriginal.body).toBe(`# root note ${suffix}\n`);
        const verifyMs = Date.now() - verifyStarted;

        const round1Requests = requestCountDelta(afterConfirm, afterRound1);
        const round2Requests = requestCountDelta(afterWaiting, afterRound2);
        const round3Requests = requestCountDelta(afterRound2, afterRound3);
        const nextRequests = requestCountDelta(afterRound3, afterNext);
        const reviewTotal = requestTotal(reviewRequests);
        const confirmTotal = requestTotal(requestCountDelta(afterReview, afterConfirm));
        const round1Total = requestTotal(round1Requests);
        const round2Total = requestTotal(round2Requests);
        const round3Total = requestTotal(round3Requests);
        const nextTotal = requestTotal(nextRequests);
        const verifyRaw = count * 2 + 1;
        summary.seeded = count + 1;
        summary.reviewMs = reviewMs;
        summary.confirmMs = confirmMs;
        summary.round1Ms = round1Ms;
        summary.waitMs = waitMs;
        summary.waitingRoundsCount = waitingRounds.length;
        summary.waitingMsTotal = waitingMsTotal;
        summary.waitingRounds = waitingRounds;
        summary.round2Ms = round2Ms;
        summary.round3Ms = round3Ms;
        summary.nextMs = nextMs;
        summary.verifyMs = verifyMs;
        summary.snapshotMemberCount = pendingAfterRound1[0].members?.length ?? 0;
        summary.requests = {
          review: reviewRequests,
          confirm: requestCountDelta(afterReview, afterConfirm),
          round1: round1Requests,
          round1Total,
          waiting: waitingRequestsByMethod,
          waitingTotal: waitingRequestsTotal,
          round2: round2Requests,
          round2Total,
          round3: round3Requests,
          round3Total,
          next: nextRequests,
          nextTotal,
          verifyRaw,
        };
        summary.window0Total = reviewTotal + confirmTotal + round1Total
          + waitingRequestsTotal;
        summary.window1ActualNewRequests = round2Total + round3Total
          + nextTotal + verifyRaw;
        summary.window1WithAllWaitingScans = summary.window1ActualNewRequests
          + waitingRequestsTotal;
        summary.renameTotal = round1Total + round2Total + round3Total;
        summary.verifiedFiles = count;
        summary.oldPaths404 = count;
        console.log(`LIVE_A64_RESULT ${JSON.stringify(summary)}`);
      } finally {
        await harness.executor.settleBackgroundTasks().catch(() => undefined);
        if (folderCreated) {
          try {
            summary.cleanupDeleted = await deleteTree(
              config,
              harness.client,
              "",
              folderPath,
            );
          } catch (error) {
            summary.cleanupError = error instanceof Error
              ? error.message
              : String(error);
          }
        }
        await harness.dispose();
      }
    } finally {
      if (!harness && folderCreated) {
        const removed = await liveRaw(config, "DELETE", `${folderPath}/`);
        summary.cleanupStatus = removed.status;
      }
      console.log(`LIVE_A64_SUMMARY ${JSON.stringify(summary)}`);
    }
  }, 3_600_000);
});
