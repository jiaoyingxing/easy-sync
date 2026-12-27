import "fake-indexeddb/auto";

import { describe, expect, it } from "vitest";
import type { WebDavClient } from "../src/providers/webdav/webdav-client";
import { FakeWebDavServer } from "./helpers/fake-webdav";
import {
  createLiveWebDavTransport,
  liveBasePath,
  liveRaw,
  liveSleep,
  readLiveWebDavConfig,
  requestCountDelta,
} from "./helpers/live-webdav";
import { createWebDavColdStartHarness } from "./helpers/webdav-cold-start-harness";

/**
 * 真实 WebDAV 小规模真引擎首同步（免费额度服务器用）。
 *
 * 默认跳过；设置以下环境变量后运行：
 *   EASYSYNC_WEBDAV_LIVE=1
 *   EASYSYNC_WEBDAV_ENDPOINT=https://dav.jianguoyun.com/dav/
 *   EASYSYNC_WEBDAV_USER=...
 *   EASYSYNC_WEBDAV_PASSWORD=...（应用密码）
 *   EASYSYNC_WEBDAV_LIVE_SMALL_COUNT=12（可选，默认 12）
 *
 * 与 `webdav-live-large-dir-engine`（1,000 文件、单页完整性）不同，本用例
 * 只放少量文件，专给 600 请求/30 分钟这类免费额度服务器：一次完整探针 +
 * 首同步审阅 + 确认轮 + 零动作轮，控制在约 150 次请求内。
 *
 * 真：`SyncExecutor`／`StateManager`／`WebDavProvider`／HTTP 到真实服务器。
 * 假：本地 vault 与 V2 状态由冷启动夹具的内存实现承载（与本仓既有引擎用例
 * 同形）。测试只写唯一子集合，结束递归清理；坚果云空集合 DELETE 403 时
 * 保留空壳并在读数里记录。
 */
const config = readLiveWebDavConfig();
const count = Math.max(
  1,
  Number(process.env.EASYSYNC_WEBDAV_LIVE_SMALL_COUNT ?? "12") || 12,
);

function endpointFor(base: string, folder: string): string {
  return `${new URL(base).origin}${liveBasePath(base)}/${folder}`;
}

/** 递归删除测试集合；集合 DELETE 403/404 视为空壳保留。 */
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

describe.skipIf(config === null)("live WebDAV small engine (quota-limited server)", () => {
  it("runs a small first sync, then a zero-action round", async () => {
    if (config === null) throw new Error("live WebDAV config is required");
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const folder = `engine-small-${suffix}`;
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
        vaultName: `live-small-${suffix}`,
        localFiles,
        diag: {
          log: (...args: unknown[]) => {
            if (process.env.EASYSYNC_LIVE_DIAG === "1") {
              const message = typeof args[1] === "string" ? args[1] : "";
              if (/upload|phase summary|webdav|request|round/i.test(message)) {
                console.error("LIVE_DIAG", ...args);
              }
            }
          },
          warn: () => undefined,
          error: (...args: unknown[]) => {
            console.error("LIVE_SMALL_ENGINE_DIAG", ...args);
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
        const confirmCallStart = harness.providerCalls.length;
        const confirmed = await harness.confirmRound(authorization ?? undefined);
        const confirmMs = Date.now() - confirmStarted;
        if (process.env.EASYSYNC_LIVE_REQUEST_TRACE === "1") {
          const calls: Record<string, number> = {};
          for (const call of harness.providerCalls.slice(confirmCallStart)) {
            calls[call.method] = (calls[call.method] ?? 0) + 1;
          }
          console.error("LIVE_CONFIRM_CALLS", JSON.stringify(calls));
        }
        expect(confirmed).toMatchObject({
          success: true,
          errors: 0,
          uploaded: count,
          downloaded: 0,
          deleted: 0,
        });
        await harness.executor.settleBackgroundTasks();
        const afterConfirm = harness.client.requestCountsByMethod;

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
        await harness.executor.settleBackgroundTasks();
        const afterSecond = harness.client.requestCountsByMethod;

        // One-file edit: the manifest token is still fresh, so the round
        // reads the token once, updates the file with If-Match, and reads the
        // new ETag back. No BFS and no protocol re-read should appear.
        const editedPath = "note-0000.md";
        const editedText = `# note 0 edited ${suffix}\n`;
        harness.files.set(editedPath, editedText);
        const editedEntry = harness.localEntryState.find(
          (entry) => entry.path === editedPath,
        );
        expect(editedEntry).toBeDefined();
        editedEntry!.size = new TextEncoder().encode(editedText).byteLength;
        editedEntry!.mtime += 1;
        editedEntry!.hash = "";
        const thirdStarted = Date.now();
        const third = await harness.runRound("manual");
        const thirdMs = Date.now() - thirdStarted;
        expect(third).toMatchObject({
          success: true,
          errors: 0,
          uploaded: 1,
          downloaded: 0,
          deleted: 0,
        });
        const afterThird = harness.client.requestCountsByMethod;
        await harness.executor.settleBackgroundTasks();

        if (process.env.EASYSYNC_LIVE_WAIT_WINDOW === "1") {
          const cache = await harness.state.getWebDavRemoteSnapshotCache();
          if (!cache) throw new Error("missing remote snapshot cache");
          const windowPath = `${folderPath}/note-0001.md`;
          const externalText = `# note 1 external ${suffix}\n`;
          const externalPut = await liveRaw(
            config,
            "PUT",
            windowPath,
            new TextEncoder().encode(externalText),
          );
          expect([201, 204]).toContain(externalPut.status);

          const insideStart = harness.client.requestCountsByMethod;
          const inside = await harness.runRound("manual");
          expect(inside).toMatchObject({
            success: true,
            uploaded: 0,
            downloaded: 0,
          });
          const afterInside = harness.client.requestCountsByMethod;

          const waitMs = Math.max(
            0,
            cache.lastFullScanAt + 30 * 60 * 1000 + 2_000 - Date.now(),
          );
          if (waitMs > 0) await liveSleep(waitMs);

          const expiredStart = harness.client.requestCountsByMethod;
          const expired = await harness.runRound("manual");
          expect(expired).toMatchObject({
            success: true,
            uploaded: 0,
            downloaded: 1,
          });
          const afterExpired = harness.client.requestCountsByMethod;
          summary.window = {
            waitMs,
            insideDownloaded: inside.downloaded,
            insideRequests: requestCountDelta(insideStart, afterInside),
            expiredDownloaded: expired.downloaded,
            expiredRequests: requestCountDelta(expiredStart, afterExpired),
          };
          expect(harness.files.get("note-0001.md")).toBe(externalText);
        }

        summary.seeded = count;
        summary.reviewMs = reviewMs;
        summary.confirmMs = confirmMs;
        summary.secondMs = secondMs;
        summary.thirdMs = thirdMs;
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
          third: requestCountDelta(afterSecond, afterThird),
        };
        console.log(`LIVE_SMALL_ENGINE_RESULT ${JSON.stringify(summary)}`);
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
      console.log(`LIVE_SMALL_ENGINE_SUMMARY ${JSON.stringify(summary)}`);
    }
  }, 1_200_000);
});
