/**
 * W3 引擎级：枚举断点在真实 SyncExecutor／StateManager 上的续扫（2026-11-29）。
 *
 * 现场病根：WebDAV 旧实现忽略 `onPage`，45 个文件夹的 BFS 一页失败就从零
 * 开始。本用例用 fake WebDAV ＋ 注入 transport：
 * 1. 首轮在根页之后、子文件夹处持续 502 → 本轮失败，但检查点已落盘；
 * 2. 第二轮把「根目录 Depth 1」永久 502，只放开子文件夹 → 若引擎真的从
 *    检查点续扫，就不会再请求根目录，本轮应能完成并进入审阅；
 * 3. 确认轮成功、检查点清空。
 */
import { describe, expect, it } from "vitest";
import type {
  WebDavHttpRequest,
  WebDavHttpResponse,
  WebDavTransport,
} from "../src/providers/webdav/webdav-probe";
import {
  createLoopbackWebDavTransport,
  FakeWebDavServer,
} from "./helpers/fake-webdav";
import {
  createWebDavColdStartHarness,
  WEBDAV_COLD_START_PASSWORD,
  WEBDAV_COLD_START_ROOT_PATH,
  WEBDAV_COLD_START_USERNAME,
} from "./helpers/webdav-cold-start-harness";

interface Fault {
  readonly match: (request: WebDavHttpRequest) => boolean;
  readonly statuses: readonly number[];
  readonly repeatLast?: boolean;
}

class FaultInjector {
  private faults: Array<Fault & { index: number }> = [];
  readonly requests: WebDavHttpRequest[] = [];
  private readonly delegate: WebDavTransport;

  constructor(delegate: WebDavTransport) {
    this.delegate = delegate;
  }

  arm(fault: Fault): void {
    this.faults.push({ ...fault, index: 0 });
  }

  clear(): void {
    this.faults = [];
  }

  readonly transport: WebDavTransport = async (
    request: WebDavHttpRequest,
  ): Promise<WebDavHttpResponse> => {
    this.requests.push(request);
    for (const fault of this.faults) {
      if (!fault.match(request)) continue;
      const index = fault.repeatLast
        ? Math.min(fault.index, fault.statuses.length - 1)
        : fault.index;
      const status = fault.statuses[index];
      if (status === undefined) continue;
      fault.index += 1;
      return { status, headers: {}, body: new ArrayBuffer(0) };
    }
    return await this.delegate(request);
  };
}

function pathOf(request: WebDavHttpRequest): string {
  return decodeURIComponent(new URL(request.url).pathname);
}

function headerValue(
  request: WebDavHttpRequest,
  name: string,
): string | null {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(request.headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return null;
}

describe("WebDAV 枚举断点：跨轮续扫", () => {
  it("根页后子文件夹失败 → 检查点落盘；下一轮不再请求根目录并完成", async () => {
    const fake = new FakeWebDavServer({
      rootPath: WEBDAV_COLD_START_ROOT_PATH,
      username: WEBDAV_COLD_START_USERNAME,
      password: WEBDAV_COLD_START_PASSWORD,
    });
    const started = await fake.start();
    const injector = new FaultInjector(
      createLoopbackWebDavTransport({ port: started.port }),
    );
    const harness = await createWebDavColdStartHarness({
      server: fake,
      port: started.port,
      transport: injector.transport,
      profiles: ["strict"],
    });
    try {
      // Seed after session creation: the probe/bootstrap already saw an empty
      // root, while the first round enumerates this nested tree.
      fake.seedFile(`${WEBDAV_COLD_START_ROOT_PATH}/sub/deep.md`, "deep");

      injector.arm({
        match: (request) =>
          request.method === "PROPFIND"
          && pathOf(request) === `${WEBDAV_COLD_START_ROOT_PATH}/sub`
          && headerValue(request, "depth") === "1",
        statuses: [502],
        repeatLast: true,
      });
      const failed = await harness.runRound("manual");
      expect(failed.success).toBe(false);
      const checkpoint = await harness.state.getRemoteEnumCheckpoint();
      expect(checkpoint).not.toBeNull();
      expect(checkpoint!.items.map((item) => item.id)).toContain("sub");

      injector.clear();
      // If the resume re-lists the root, this permanent failure ends the round.
      injector.arm({
        match: (request) =>
          request.method === "PROPFIND"
          && pathOf(request) === WEBDAV_COLD_START_ROOT_PATH
          && headerValue(request, "depth") === "1",
        statuses: [502],
        repeatLast: true,
      });
      const resumed = await harness.runRound("manual");
      expect(resumed.message).toBe("result.pausedForReview");

      // The confirmation is a separate round with its own enumeration; the
      // root-injection proof has served its purpose.
      injector.clear();
      const confirmed = await harness.confirmRound(
        harness.state.planReviewAuthorization!,
      );
      expect(confirmed).toMatchObject({ success: true, errors: 0 });
      expect(await harness.state.getRemoteEnumCheckpoint()).toBeNull();
    } finally {
      await harness.closeState();
      await harness.dispose();
      await fake.stop();
    }
  }, 120_000);

  it("appends one page per journal line instead of rewriting all seen items", async () => {
    const fake = new FakeWebDavServer({
      rootPath: WEBDAV_COLD_START_ROOT_PATH,
      username: WEBDAV_COLD_START_USERNAME,
      password: WEBDAV_COLD_START_PASSWORD,
    });
    const started = await fake.start();
    const injector = new FaultInjector(
      createLoopbackWebDavTransport({ port: started.port }),
    );
    const harness = await createWebDavColdStartHarness({
      server: fake,
      port: started.port,
      transport: injector.transport,
      profiles: ["strict"],
    });
    try {
      // Seven top-level folders make the BFS emit two successful pages before
      // the seventh folder fails. The journal must carry the root page plus
      // the six-folder batch page, not a rewritten union of both.
      for (let index = 1; index <= 7; index += 1) {
        fake.seedFile(
          `${WEBDAV_COLD_START_ROOT_PATH}/f${index}/a.md`,
          `a${index}`,
        );
      }
      injector.arm({
        match: (request) =>
          request.method === "PROPFIND"
          && pathOf(request) === `${WEBDAV_COLD_START_ROOT_PATH}/f7`
          && headerValue(request, "depth") === "1",
        statuses: [502],
        repeatLast: true,
      });
      const failed = await harness.runRound("manual");
      expect(failed.success).toBe(false);

      const journalPath = [...harness.files.keys()].find((path) =>
        path.endsWith("runtime/cache/remote-enum-checkpoint.json"));
      expect(journalPath).toBeTruthy();
      const raw = harness.files.get(journalPath!) ?? "";
      const lines = raw.trimEnd().split(/\r?\n/);
      expect(lines).toHaveLength(3);
      const header = JSON.parse(lines[0]!) as {
        kind?: string;
        schemaVersion?: number;
      };
      expect(header).toMatchObject({
        kind: "easy-sync-remote-enum-journal",
        schemaVersion: 1,
      });
      const firstPage = JSON.parse(lines[1]!) as { values: unknown[] };
      const secondPage = JSON.parse(lines[2]!) as { values: unknown[] };
      expect(firstPage.values).toHaveLength(7);
      expect(secondPage.values).toHaveLength(6);

      const checkpoint = await harness.state.getRemoteEnumCheckpoint();
      expect(checkpoint?.items).toHaveLength(13);
      expect(checkpoint?.nextUrl).toBeTruthy();
    } finally {
      await harness.closeState();
      await harness.dispose();
      await fake.stop();
    }
  }, 120_000);

  it("upgrades a legacy JSON checkpoint and keeps appending pages", async () => {
    const fake = new FakeWebDavServer({
      rootPath: WEBDAV_COLD_START_ROOT_PATH,
      username: WEBDAV_COLD_START_USERNAME,
      password: WEBDAV_COLD_START_PASSWORD,
    });
    const started = await fake.start();
    const harness = await createWebDavColdStartHarness({
      server: fake,
      port: started.port,
      transport: createLoopbackWebDavTransport({ port: started.port }),
      profiles: ["strict"],
    });
    try {
      const first = { id: "legacy-1", name: "legacy-1" } as never;
      const second = { id: "legacy-2", name: "legacy-2" } as never;
      const legacy = {
        scopeFingerprint: "legacy-scope",
        nextUrl: "legacy-next",
        items: [first],
        startedAt: 1,
        updatedAt: 2,
      };
      await harness.state.saveRemoteEnumCheckpoint(legacy);
      expect((await harness.state.getRemoteEnumCheckpoint())?.items).toHaveLength(1);

      await harness.state.appendRemoteEnumPage(
        { ...legacy, nextUrl: "journal-next", updatedAt: 3 },
        { values: [first], nextUrl: "journal-next", updatedAt: 3 },
      );
      const journalPath = [...harness.files.keys()].find((path) =>
        path.endsWith("runtime/cache/remote-enum-checkpoint.json"));
      expect(journalPath).toBeTruthy();
      let lines = (harness.files.get(journalPath!) ?? "").trimEnd().split(/\r?\n/);
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0]!) as { kind?: string }).toMatchObject({
        kind: "easy-sync-remote-enum-journal",
      });
      expect((await harness.state.getRemoteEnumCheckpoint())?.items).toHaveLength(1);

      await harness.state.appendRemoteEnumPage(
        {
          ...legacy,
          items: [first, second],
          nextUrl: "journal-next-2",
          updatedAt: 4,
        },
        { values: [second], nextUrl: "journal-next-2", updatedAt: 4 },
      );
      lines = (harness.files.get(journalPath!) ?? "").trimEnd().split(/\r?\n/);
      expect(lines).toHaveLength(3);
      const checkpoint = await harness.state.getRemoteEnumCheckpoint();
      expect(checkpoint?.items).toHaveLength(2);
      expect(checkpoint?.nextUrl).toBe("journal-next-2");

      // A crash can leave a torn final append. The last complete page remains
      // resumable; the torn tail is ignored.
      harness.files.set(
        journalPath!,
        `${harness.files.get(journalPath!)}${"{\"nextUrl\":\"torn"}`,
      );
      const afterTornTail = await harness.state.getRemoteEnumCheckpoint();
      expect(afterTornTail?.items).toHaveLength(2);
      expect(afterTornTail?.nextUrl).toBe("journal-next-2");
    } finally {
      await harness.closeState();
      await harness.dispose();
      await fake.stop();
    }
  }, 120_000);
});
