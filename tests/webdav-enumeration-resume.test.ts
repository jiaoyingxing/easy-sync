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
});
