/**
 * W1+W2 行为用例（2026-11-29）：
 *
 * W1 请求级重试——现场（2026-11-28 手机 → Cloudflare quick tunnel →
 * OpenList → 夸克）里，上传已有整轮重试，但读取、列目录、删除、移动、
 * 建目录仍是一次失败就整轮失败。本文件用 fake WebDAV ＋ 注入 transport
 * 证明：一次 502/530/423 之后这些请求会自己恢复；确定性 4xx 与长
 * `Retry-After` 不被无界重试。
 *
 * W2 体检三态——体检把「网络没答上来」误记成「服务器不支持」时，
 * 整场同步的覆盖写/新建/改名会失败。这里证明：瞬态失败只把能力记为
 * 「待确认」，写入前重探一次；网络恢复就继续，仍不通才报网络错误，
 * 不冒充「云端不支持」。
 */
import { describe, expect, it } from "vitest";
import { RemoteError, RemoteErrorType } from "../src/remote/errors";
import { WebDavClient } from "../src/providers/webdav/webdav-client";
import {
  probeWebDavCapabilities,
  type WebDavHttpRequest,
  type WebDavHttpResponse,
  type WebDavTransport,
} from "../src/providers/webdav/webdav-probe";
import {
  createLoopbackWebDavTransport,
  FakeWebDavServer,
} from "./helpers/fake-webdav";
import {
  installWebDavProbeFixture,
  WEBDAV_TEST_ENDPOINT,
  WEBDAV_TEST_PASSWORD,
  WEBDAV_TEST_USERNAME,
} from "./helpers/webdav-probe-fixture";
import {
  createWebDavColdStartHarness,
  WEBDAV_COLD_START_PASSWORD,
  WEBDAV_COLD_START_ROOT_PATH,
  WEBDAV_COLD_START_USERNAME,
} from "./helpers/webdav-cold-start-harness";

const fixture = installWebDavProbeFixture({ rootPath: "/vault" });
const endpoint = `${WEBDAV_TEST_ENDPOINT}/vault`;
const credentials = {
  username: WEBDAV_TEST_USERNAME,
  password: WEBDAV_TEST_PASSWORD,
};
const USER_ROOT = "/vault";
const PROBE_BASE_PATH = /\/\.easy-sync-probe-[^/]+-base\.md$/;

function abs(path: string): string {
  return `${USER_ROOT}/${path}`;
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

interface Fault {
  readonly match: (request: WebDavHttpRequest) => boolean;
  readonly statuses: readonly number[];
  readonly repeatLast?: boolean;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

/**
 * Answers selected requests with synthetic statuses without reaching the
 * fake server, exactly like a tunnel that drops the request.
 */
class FaultInjector {
  readonly requests: WebDavHttpRequest[] = [];
  private faults: Array<Fault & { index: number }> = [];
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

  count(method: string, path: string): number {
    const upper = method.toUpperCase();
    return this.requests.filter(
      (request) => request.method.toUpperCase() === upper && pathOf(request) === path,
    ).length;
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
      return {
        status,
        headers: fault.headers ?? {},
        body: new TextEncoder().encode(fault.body ?? "").buffer,
      };
    }
    return await this.delegate(request);
  };
}

function makeClient(transport: WebDavTransport): WebDavClient {
  return new WebDavClient({
    endpoint,
    credentials,
    transport,
    now: () => new Date("2026-11-29T00:00:00Z"),
  });
}

function runProbe(transport: WebDavTransport) {
  return probeWebDavCapabilities({
    endpoint: WEBDAV_TEST_ENDPOINT,
    rootPath: USER_ROOT,
    credentials,
    transport,
    randomSuffix: () => "fixed",
    now: () => new Date("2026-11-29T00:00:00Z"),
  });
}

const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);
const textOf = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

describe("W1 请求级重试：读取/列表/删除/移动/建目录", () => {
  it("PROPFIND 一次 502 后重试成功", async () => {
    const injector = new FaultInjector(fixture.transport);
    const client = makeClient(injector.transport);
    await client.initialize();
    await client.createFile("note.md", bytesOf("v1"));
    const before = injector.count("PROPFIND", abs("note.md"));

    injector.arm({
      match: (request) => request.method === "PROPFIND" && pathOf(request) === abs("note.md"),
      statuses: [502],
    });
    const stat = await client.stat("note.md");

    expect(stat?.kind).toBe("file");
    expect(injector.count("PROPFIND", abs("note.md")) - before).toBe(2);
  });

  it("GET 一次 530 后重试成功", async () => {
    const injector = new FaultInjector(fixture.transport);
    const client = makeClient(injector.transport);
    await client.initialize();
    await client.createFile("note.md", bytesOf("v1"));
    const before = injector.count("GET", abs("note.md"));

    injector.arm({
      match: (request) => request.method === "GET" && pathOf(request) === abs("note.md"),
      statuses: [530],
    });
    const read = await client.readFile("note.md");

    expect(textOf(read.bytes)).toBe("v1");
    expect(injector.count("GET", abs("note.md")) - before).toBe(2);
  });

  it("DELETE 一次 423 后重试成功", async () => {
    const injector = new FaultInjector(fixture.transport);
    const client = makeClient(injector.transport);
    await client.initialize();
    await client.createFile("note.md", bytesOf("v1"));
    const stat = await client.stat("note.md");
    const before = injector.count("DELETE", abs("note.md"));

    injector.arm({
      match: (request) => request.method === "DELETE" && pathOf(request) === abs("note.md"),
      statuses: [423],
    });
    await client.deleteFile("note.md", { confirmed: true, ifMatch: stat!.eTag });

    expect(await client.stat("note.md")).toBeNull();
    expect(injector.count("DELETE", abs("note.md")) - before).toBe(2);
  });

  it("MOVE 一次 423 后重试成功", async () => {
    const injector = new FaultInjector(fixture.transport);
    const client = makeClient(injector.transport);
    await client.initialize();
    await client.createFile("from.md", bytesOf("v1"));
    const before = injector.count("MOVE", abs("from.md"));

    injector.arm({
      match: (request) => request.method === "MOVE" && pathOf(request) === abs("from.md"),
      statuses: [423],
    });
    const moved = await client.moveFile("from.md", "to.md");

    expect(moved.relativePath).toBe("to.md");
    expect(injector.count("MOVE", abs("from.md")) - before).toBe(2);
  });

  it("MKCOL 连续 423、502 后第三次成功", async () => {
    const injector = new FaultInjector(fixture.transport);
    const client = makeClient(injector.transport);
    await client.initialize();

    injector.arm({
      match: (request) => request.method === "MKCOL" && pathOf(request) === abs("folder"),
      statuses: [423, 502],
    });
    await client.ensureCollection("folder");

    expect(injector.count("MKCOL", abs("folder"))).toBe(3);
  });

  it("确定性 4xx 不重试", async () => {
    const injector = new FaultInjector(fixture.transport);
    const client = makeClient(injector.transport);
    await client.initialize();

    injector.arm({
      match: (request) => request.method === "PROPFIND" && pathOf(request) === abs("note.md"),
      statuses: [403],
    });
    const error = await client.stat("note.md").catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RemoteError);
    expect((error as RemoteError).type).toBe(RemoteErrorType.Forbidden);
    expect(injector.count("PROPFIND", abs("note.md"))).toBe(1);
  });

  it("带长 Retry-After 的通用 503 不就地等待（尊重响应头，不冒充某个厂商的限流）", async () => {
    const injector = new FaultInjector(fixture.transport);
    const client = makeClient(injector.transport);
    await client.initialize();

    injector.arm({
      match: (request) => request.method === "PROPFIND" && pathOf(request) === abs("note.md"),
      statuses: [503],
      headers: { "Retry-After": "1800" },
      body: "BlockedTemporarily",
    });
    const error = await client.stat("note.md").catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RemoteError);
    // 未知服务器：503 保持 ServerError（不凭响应体猜厂商），但 Retry-After 仍被尊重。
    expect((error as RemoteError).type).toBe(RemoteErrorType.ServerError);
    expect((error as RemoteError).retryAfterSeconds).toBe(1800);
    expect(injector.count("PROPFIND", abs("note.md"))).toBe(1);
  });

  it("PUT 仍由上传整轮重试负责，客户端不再叠一层", async () => {
    const injector = new FaultInjector(fixture.transport);
    const client = makeClient(injector.transport);
    await client.initialize();

    injector.arm({
      match: (request) => request.method === "PUT" && pathOf(request) === abs("note.md"),
      statuses: [502],
    });
    const error = await client.createFile("note.md", bytesOf("v1"))
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RemoteError);
    expect(injector.count("PUT", abs("note.md"))).toBe(1);
  });
});

describe("W2 体检三态：瞬态失败不冒充「不支持」", () => {
  it("条件更新证明连续 502：能力记为待确认，创建与删除结论不受影响", async () => {
    const injector = new FaultInjector(fixture.transport);
    injector.arm({
      match: (request) =>
        request.method === "PUT"
        && PROBE_BASE_PATH.test(pathOf(request))
        && (headerValue(request, "if-match") !== null || headerValue(request, "if") !== null),
      statuses: [502],
      repeatLast: true,
    });
    const result = await runProbe(injector.transport);

    expect(result.capabilities.conditionalUpdate).toBe(false);
    expect(result.uncertainCapabilities).toContain("conditionalUpdate");
    expect(result.uncertainCapabilities).not.toContain("conditionalCreate");
    expect(result.uncertainCapabilities).not.toContain("conditionalDelete");
    expect(result.inconclusive).toBe(false);
  });

  it("根读取一次 502 后重试：体检结论与能力都不受影响", async () => {
    const injector = new FaultInjector(fixture.transport);
    let authorizedRootReads = 0;
    injector.arm({
      match: (request) => {
        if (request.method !== "PROPFIND") return false;
        if (pathOf(request) !== USER_ROOT) return false;
        if (headerValue(request, "authorization") === null) return false;
        // The residual check reads the root with Depth 1 after the facts
        // are fixed; only the capability-era Depth 0 read is under test.
        if (headerValue(request, "depth") !== "0") return false;
        authorizedRootReads += 1;
        return authorizedRootReads === 1;
      },
      statuses: [502],
    });
    const result = await runProbe(injector.transport);

    expect(result.uncertainCapabilities).toEqual([]);
    expect(result.capabilities).toMatchObject({
      conditionalCreate: true,
      conditionalUpdate: true,
      conditionalDelete: true,
      serverSideMove: true,
    });
    expect(authorizedRootReads).toBe(2);
  });

  it("根读取持续 502：体检判为不可结论，四个能力全部待确认", async () => {
    const injector = new FaultInjector(fixture.transport);
    injector.arm({
      match: (request) =>
        request.method === "PROPFIND"
        && pathOf(request) === USER_ROOT
        && headerValue(request, "authorization") !== null,
      statuses: [502],
      repeatLast: true,
    });
    const result = await runProbe(injector.transport);

    expect(result.inconclusive).toBe(true);
    expect([...result.uncertainCapabilities].sort()).toEqual(
      ["conditionalCreate", "conditionalDelete", "conditionalUpdate", "serverSideMove"].sort(),
    );
  });

  it("写入前重探：网络恢复后条件更新继续", async () => {
    const injector = new FaultInjector(fixture.transport);
    injector.arm({
      match: (request) =>
        request.method === "PUT"
        && PROBE_BASE_PATH.test(pathOf(request))
        && (headerValue(request, "if-match") !== null || headerValue(request, "if") !== null),
      statuses: [502],
      repeatLast: true,
    });
    const client = makeClient(injector.transport);
    const probe = await client.initialize();
    expect(probe.uncertainCapabilities).toContain("conditionalUpdate");

    injector.clear();
    const created = await client.createFile("note.md", bytesOf("v1"));
    const updated = await client.updateFile(
      "note.md",
      bytesOf("v2"),
      created.stat.eTag!,
    );

    expect(updated.strategy).toBe("conditional-update");
    expect(textOf((await client.readFile("note.md")).bytes)).toBe("v2");
  });

  it("重探仍失败：报网络不可用，不报「云端不支持」", async () => {
    const injector = new FaultInjector(fixture.transport);
    injector.arm({
      match: (request) =>
        request.method === "PUT"
        && PROBE_BASE_PATH.test(pathOf(request))
        && (headerValue(request, "if-match") !== null || headerValue(request, "if") !== null),
      statuses: [502],
      repeatLast: true,
    });
    const client = makeClient(injector.transport);
    await client.initialize();
    const created = await client.createFile("note.md", bytesOf("v1"));

    const error = await client.updateFile(
      "note.md",
      bytesOf("v2"),
      created.stat.eTag!,
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RemoteError);
    expect((error as RemoteError).type).toBe(RemoteErrorType.NetworkError);
    expect((error as RemoteError).graphCode).toBe("webdav-capability-inconclusive");
  });

  it("待确认的新建能力不挡服务端 MOVE 回退", async () => {
    const injector = new FaultInjector(fixture.transport);
    injector.arm({
      match: (request) =>
        request.method === "PUT"
        && PROBE_BASE_PATH.test(pathOf(request))
        && headerValue(request, "if-none-match") !== null,
      statuses: [502],
      repeatLast: true,
    });
    const client = makeClient(injector.transport);
    const probe = await client.initialize();

    expect(probe.capabilities.serverSideMove).toBe(true);
    expect(probe.uncertainCapabilities).toContain("conditionalCreate");
    const created = await client.createFile("note.md", bytesOf("v1"));
    expect(created.strategy).toBe("staged-move");
    expect(textOf((await client.readFile("note.md")).bytes)).toBe("v1");
  });
});

describe("W1 引擎级：远端枚举一次瞬态失败不打断整轮", () => {
  it("首轮枚举 PROPFIND 一次 502 后自动重试，确认成功，第二轮零动作", async () => {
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
      injector.arm({
        match: (request) =>
          request.method === "PROPFIND"
          && pathOf(request) === WEBDAV_COLD_START_ROOT_PATH
          && headerValue(request, "depth") === "1",
        statuses: [502],
      });

      const round = await harness.runRound("manual");
      expect(round.message).toBe("result.pausedForReview");
      const confirmed = await harness.confirmRound(
        harness.state.planReviewAuthorization!,
      );
      expect(confirmed).toMatchObject({ success: true, errors: 0 });

      injector.clear();
      const next = await harness.runRound("manual");
      expect(next).toMatchObject({ uploaded: 0, errors: 0 });
    } finally {
      await harness.closeState();
      await harness.dispose();
      await fake.stop();
    }
  }, 120_000);
});
