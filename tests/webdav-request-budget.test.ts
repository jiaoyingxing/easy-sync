import { describe, expect, it } from "vitest";
import { RemoteError } from "../src/remote/errors";
import { WebDavClient } from "../src/providers/webdav/webdav-client";
import { WebDavProvider } from "../src/providers/webdav/webdav-provider";
import {
  createWebDavColdStartHarness,
  WEBDAV_COLD_START_USER_PATH,
  WEBDAV_COLD_START_USER_TEXT,
} from "./helpers/webdav-cold-start-harness";
import {
  installWebDavProbeFixture,
  WEBDAV_TEST_ENDPOINT,
  WEBDAV_TEST_PASSWORD,
  WEBDAV_TEST_USERNAME,
} from "./helpers/webdav-probe-fixture";
import { NUTSTORE_PROFILES } from "./helpers/webdav-sync-executor-harness";

const fixture = installWebDavProbeFixture({ rootPath: "/vault" });
const endpoint = `${WEBDAV_TEST_ENDPOINT}/vault`;
const credentials = {
  username: WEBDAV_TEST_USERNAME,
  password: WEBDAV_TEST_PASSWORD,
};

function makeClient(): WebDavClient {
  return new WebDavClient({ endpoint, credentials, transport: fixture.transport });
}

function seedTree(): void {
  fixture.fake.seedFile("/vault/root.md", "root");
  for (const folder of ["a", "b", "c"]) {
    fixture.fake.seedCollection(`/vault/${folder}`);
    for (let index = 0; index < 10; index += 1) {
      fixture.fake.seedFile(`/vault/${folder}/note-${index}.md`, `${folder}-${index}`);
    }
  }
}

function propfindDelta(client: WebDavClient, before: number): number {
  return (client.requestCountsByMethod.PROPFIND ?? 0) - before;
}

describe("WebDAV 请求计数与扫描重复度", () => {
  it("fullScan 每个集合只列一次，没有同轮重复 PROPFIND", async () => {
    fixture.fake.setProfiles(["strict"]);
    seedTree();
    const client = makeClient();
    await client.initialize();
    const provider = new WebDavProvider({ client });

    // 计数必须覆盖探针：探针与业务请求走同一个 transport 包装。
    expect(client.requestCount).toBe(fixture.fake.requests.length);

    const before = client.requestCountsByMethod.PROPFIND ?? 0;
    const items = await provider.fullScan("vault");
    const propfinds = propfindDelta(client, before);

    expect(items).toHaveLength(34);
    // 根 + a + b + c：每个集合恰好一次 Depth 1 列表。
    expect(propfinds).toBe(4);
    expect(client.requestCount).toBe(fixture.fake.requests.length);
  });

  it("跨轮不假设列表可缓存：第二轮重新列出每个集合", async () => {
    fixture.fake.setProfiles(["strict"]);
    seedTree();
    const client = makeClient();
    await client.initialize();
    const provider = new WebDavProvider({ client });

    const firstBefore = client.requestCountsByMethod.PROPFIND ?? 0;
    await provider.fullScan("vault");
    const first = propfindDelta(client, firstBefore);

    const secondBefore = client.requestCountsByMethod.PROPFIND ?? 0;
    await provider.fullScan("vault");
    const second = propfindDelta(client, secondBefore);

    // 标准 WebDAV 没有集合级 ETag／delta；跨轮缓存无法证明未变，宁可重列。
    expect(first).toBe(4);
    expect(second).toBe(4);
  });

  it("真实引擎稳态轮每个集合只列一次 Depth 1（同轮短缓存暂不需要）", async () => {
    const harness = await createWebDavColdStartHarness({
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: WEBDAV_COLD_START_USER_TEXT,
        "docs/a.md": "alpha",
      },
      localFolders: ["docs"],
    });
    try {
      expect((await harness.runRound("manual")).message)
        .toBe("result.pausedForReview");
      await harness.confirmRound(harness.state.planReviewAuthorization!);
      // Same as the fast-path suite: the round's manifest publication is a
      // round-end background task, not part of the next round's scan. Settle
      // it before taking the steady-round request window, otherwise that
      // publication's control-directory listing can land inside the window
      // whenever the event loop happens to turn during planning.
      await harness.executor.settleBackgroundTasks();

      const before = harness.fake.requests.length;
      const steady = await harness.runRound("manual");
      expect(steady.errors).toBe(0);
      const propfinds = harness.fake.requests
        .slice(before)
        .filter((request) => request.method === "PROPFIND"
          && (request.depth ?? "").toLowerCase() === "1");
      const paths = propfinds.map((request) => request.decodedPath);
      const duplicates = paths.filter(
        (path, index) => paths.indexOf(path) !== index,
      );

      // Depth 0 的 stat 不属于列表；稳态轮的 Depth 1 恰好是
      // root／控制目录／docs 各一次。
      console.log("WEBDAV_STEADY_PROPFINDS", JSON.stringify(paths));
      expect(duplicates).toEqual([]);
    } finally {
      await harness.dispose();
    }
  }, 120_000);
});

describe("WebDAV 轮诊断：重试与失败类别", () => {
  it("持续 500：PROPFIND 用满三次尝试，读数记 2 次重试与 1 次 server", async () => {
    fixture.fake.setProfiles(["strict"]);
    let attempts = 0;
    const transport = async (request: {
      method: string;
      url: string;
    }): Promise<{ status: number; headers: Record<string, string>; body: ArrayBuffer }> => {
      const path = decodeURIComponent(new URL(request.url).pathname);
      if (request.method === "PROPFIND" && path === "/vault/note.md") {
        attempts += 1;
        return { status: 500, headers: {}, body: new ArrayBuffer(0) };
      }
      return await fixture.transport(request as never);
    };
    const client = new WebDavClient({
      endpoint,
      credentials,
      transport: transport as never,
    });
    await client.initialize();
    client.beginRoundStats();

    await expect(client.stat("note.md")).rejects.toBeInstanceOf(RemoteError);

    const stats = client.roundStats();
    expect(attempts).toBe(3);
    expect(stats.retries).toBe(2);
    expect(stats.status.server).toBe(1);
    expect(stats.status.network).toBe(0);
  });

  it("503 BlockedTemporarily 响应体：任何 host 都走通用 503 有界重试，不冒充限流", async () => {
    const candidates: Array<{
      endpoint: string;
      transport: typeof fixture.transport;
    }> = [
      { endpoint, transport: fixture.transport },
      {
        endpoint: "https://dav.jianguoyun.com/vault",
        transport: (request) => fixture.transport({
          ...request,
          url: request.url.replace("https://dav.jianguoyun.com", "https://webdav.test"),
        }),
      },
    ];
    for (const candidate of candidates) {
      fixture.fake.setProfiles(["strict"]);
      const client = new WebDavClient({
        endpoint: candidate.endpoint,
        credentials,
        transport: candidate.transport,
      });
      await client.initialize();
      fixture.fake.setProfiles(["blocked-temporarily"]);
      client.beginRoundStats();

      await expect(client.stat("note.md")).rejects.toBeInstanceOf(RemoteError);

      const stats = client.roundStats();
      // 503 是通用 ServerError：按有界退避重试（2 次），不算限流；host 不影响。
      expect(stats.retries).toBe(2);
      expect(stats.status.rateLimited).toBe(0);
      expect(stats.status.server).toBe(1);
    }
  });
});
describe("WebDAV B3a 32 文件改名请求预算", () => {
  it("32 文件纯本机改名一轮：轻量档去掉逐文件源复核/消失回读，fake 请求 186", async () => {
    const localFiles: Record<string, string> = {
      [WEBDAV_COLD_START_USER_PATH]: WEBDAV_COLD_START_USER_TEXT,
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
      expect((await harness.runRound("manual")).message)
        .toBe("result.pausedForReview");
      await harness.confirmRound(harness.state.planReviewAuthorization!);
      const before = harness.fake.requests.length;
      harness.renameLocalFolder("docs", "renamed");
      const moved = await harness.runRound("manual");
      expect(moved).toMatchObject({
        success: true,
        errors: 0,
        filesMoved: 32,
        foldersCreated: 1,
        deferred: 0,
      });
      const roundRequests = harness.fake.requests.slice(before);
      const requests = roundRequests.length;
      console.log("WEBDAV_B3A_32_REQUESTS", requests);
      // 32 文件原为固定 26＋32×7=250。轻量档 S2（DECISIONS 2026-12-26.04）去掉
      // 逐文件移动前源复核与移动后源消失回读：固定 26＋32×5=186（PROPFIND 19
      // 固定＋32×4=147、MOVE 2 控制＋32、MKCOL 2、PUT 2、GET 1）。Review 收口
      // 保留该取舍：非锁 best-effort MOVE 不再预查源；源被换成集合时由已返回的
      // 目标回读类型报可见冲突，不靠每文件再加一次 PROPFIND 预防。
      // 固定 2 次账本读取仍在；逐文件 rebind 复用。
      expect(requests).toBe(186);
      const byMethod: Record<string, number> = {};
      for (const request of roundRequests) {
        byMethod[request.method] = (byMethod[request.method] ?? 0) + 1;
      }
      expect(byMethod).toMatchObject({
        PROPFIND: 147,
        MKCOL: 2,
        PUT: 2,
        MOVE: 34,
        GET: 1,
      });
      // 每个目标仅两次目标 PROPFIND：client 回读一次＋executor 独立回读一次；
      // provider 不再对同一目标补第三次（旧行为为三次）。
      for (let index = 0; index < 32; index += 1) {
        const target = `/vault/renamed/f${index}.md`;
        const targetReads = roundRequests.filter((request) =>
          request.method === "PROPFIND" && request.decodedPath === target);
        expect(targetReads, target).toHaveLength(2);
      }
      // 固定开销中的两种账本观察（计划阶段 readVerified＋manifest 信任读取）
      // 保持不变；逐文件 identity.json 重绑 PROPFIND 由 32 降为 0（固定仍 2）。
      const ledgerReads = roundRequests.filter((request) =>
        request.method === "PROPFIND"
        && request.decodedPath === "/vault/.easy-sync/identity.json");
      expect(ledgerReads).toHaveLength(2);
    } finally {
      await harness.dispose();
    }
  }, 180_000);
});
