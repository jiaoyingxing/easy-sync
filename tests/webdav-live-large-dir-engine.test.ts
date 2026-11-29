import "fake-indexeddb/auto";

import { describe, expect, it } from "vitest";
import type { WebDavClient } from "../src/providers/webdav/webdav-client";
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
 * 真实 WebDAV 大目录端到端（阶段 B 收尾门）。
 *
 * 默认跳过；设置以下环境变量后运行：
 *   EASYSYNC_WEBDAV_LIVE=1
 *   EASYSYNC_WEBDAV_ENDPOINT=http://127.0.0.1:5244/dav/local
 *   EASYSYNC_WEBDAV_USER=...
 *   EASYSYNC_WEBDAV_PASSWORD=...
 *   EASYSYNC_WEBDAV_LIVE_ENGINE_COUNT=1000（可选，默认 1000）
 *
 * 与 `webdav-live-pagination`（协议层、坚果云 `Link` 分页）不同，本用例走
 * 真实引擎：真实 `SyncExecutor`／`StateManager`／`WebDavProvider` 对真实
 * WebDAV 服务器，直接把 N 个文件放进同一个集合。它验收三件事：
 *
 * 1. 单页无 `Link` 的 N+1 条响应被标准 Depth-1 判为完整（不再被 750 条
 *    启发式误判）；
 * 2. 首同步确认轮能上传 N 个文件；
 * 3. 次轮零动作。
 *
 * 本地 vault 与状态仍由测试台的内存实现承载（与 W2b2b2 冷启动夹具同形），
 * 远端与 HTTP 是真实的。本用例只在唯一子集合里写入，结束后整夹删除。
 */
const config = readLiveWebDavConfig();
const count = Math.max(
  751,
  Number(process.env.EASYSYNC_WEBDAV_LIVE_ENGINE_COUNT ?? "1000") || 1000,
);

function endpointFor(base: string, folder: string): string {
  return `${new URL(base).origin}${liveBasePath(base)}/${folder}`;
}

/**
 * 递归删除测试集合：部分服务器（含 OpenList Local 驱动）的集合 DELETE
 * 不递归子目录，必须自底向上清理。`relativePath` 是相对同步根的路径。
 */
async function deleteTree(
  config: NonNullable<ReturnType<typeof readLiveWebDavConfig>>,
  client: WebDavClient,
  relativePath: string,
  rootAbsolute: string,
): Promise<number> {
  const listing = await client.list(relativePath);
  let deleted = 0;
  for (const entry of listing) {
    if (entry.kind === "collection") {
      await deleteTree(config, client, entry.relativePath, rootAbsolute);
      continue;
    }
    const response = await liveRaw(
      config,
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
  const removed = await liveRaw(config, "DELETE", `${directory}/`);
  if (removed.status !== 204 && removed.status !== 404 && removed.status !== 403) {
    throw new Error(`live cleanup failed for ${directory}: HTTP ${removed.status}`);
  }
  return deleted + (removed.status === 204 ? 1 : 0);
}

describe.skipIf(config === null)("live WebDAV large directory (real engine)", () => {
  it("uploads a large single collection, lists it complete, then runs zero-action", async () => {
    if (config === null) throw new Error("live WebDAV config is required");
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const folder = `engine-large-${suffix}`;
    const folderPath = `${liveBasePath(config.endpoint)}/${folder}`;
    const endpoint = endpointFor(config.endpoint, folder);
    const localFiles = Object.fromEntries(
      Array.from({ length: count }, (_, index) => [
        `note-${String(index).padStart(4, "0")}.md`,
        `# note ${index}\n`,
      ]),
    );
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
        // 远端由真实 transport 驱动；这个 fake 只作为夹具的结构占位，不监听。
        server: new FakeWebDavServer({ rootPath: "/" }),
        port: 1,
        transport: createLiveWebDavTransport(),
        endpoint,
        username: config.username,
        password: config.password,
        vaultName: `live-${suffix}`,
        localFiles,
        // 真实服务器上先跑完整轮，让运行时错误直接进断言。
        diag: {
          log: () => undefined,
          warn: () => undefined,
          error: (...args: unknown[]) => {
            console.error("LIVE_ENGINE_DIAG", ...args);
          },
          isEnabled: () => true,
        },
      });
      try {
        const beforeReview = harness.client.requestCountsByMethod;
        const reviewStarted = Date.now();
        const review = await harness.runRound("manual");
        const reviewMs = Date.now() - reviewStarted;
        expect(review.message).toBe("result.pausedForReview");
        const authorization = harness.state.planReviewAuthorization;
        expect(authorization).toBeTruthy();
        const afterReview = harness.client.requestCountsByMethod;

        const confirmStarted = Date.now();
        const confirmed = await harness.confirmRound(authorization ?? undefined);
        const confirmMs = Date.now() - confirmStarted;
        expect(confirmed).toMatchObject({
          success: true,
          errors: 0,
          uploaded: count,
          downloaded: 0,
          deleted: 0,
        });
        // 轮后后台任务（cloud bootstrap 发布等）结算后再计列表请求，
        // 避免把后台写混进「列表成本」。
        await harness.executor.settleBackgroundTasks();
        const afterConfirm = harness.client.requestCountsByMethod;

        // 单页无 Link：N 个文件 + `.easy-sync` 控制目录，必须判完整。
        const listing = await harness.client.list("");
        expect(listing.complete).toBe(true);
        expect(listing.pageCount).toBe(1);
        expect(listing.length).toBe(count + 1);
        const afterListing = harness.client.requestCountsByMethod;

        const secondStarted = Date.now();
        const second = await harness.runRound("manual");
        const secondMs = Date.now() - secondStarted;
        expect(second).toMatchObject({
          success: true,
          errors: 0,
          uploaded: 0,
          downloaded: 0,
          deleted: 0,
        });
        // 次轮也可能在轮后发布 cloud bootstrap；先结算再清理，
        // 避免后台写把测试集合重新写脏。
        await harness.executor.settleBackgroundTasks();
        const afterSecond = harness.client.requestCountsByMethod;

        summary.seeded = count;
        summary.reviewMs = reviewMs;
        summary.confirmMs = confirmMs;
        summary.secondMs = secondMs;
        summary.listing = {
          length: listing.length,
          complete: listing.complete,
          pageCount: listing.pageCount,
          responseEntryCount: listing.responseEntryCount,
        };
        summary.requests = {
          review: requestCountDelta(beforeReview, afterReview),
          confirm: requestCountDelta(afterReview, afterConfirm),
          listing: requestCountDelta(afterConfirm, afterListing),
          second: requestCountDelta(afterListing, afterSecond),
        };
        console.log(`LIVE_ENGINE_RESULT ${JSON.stringify(summary)}`);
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
      console.log(`LIVE_ENGINE_SUMMARY ${JSON.stringify(summary)}`);
    }
  }, 1_800_000);
});
