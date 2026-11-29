/**
 * W10：父目录聚合元数据（2026-11-29）。
 *
 * 旧实现 `getFileMetadataByPaths` 逐路径 Depth-0：同一目录的 64 个文件就是
 * 64 次 PROPFIND。现在同一父目录下 ≥3 个请求合并成一次 Depth-1；少于阈值
 * 或控制面路径仍走逐路径读取；列表失败回退逐路径，不改变调用方拿到的答案。
 */
import { describe, expect, it } from "vitest";
import { WebDavClient } from "../src/providers/webdav/webdav-client";
import { WebDavProvider } from "../src/providers/webdav/webdav-provider";
import type {
  WebDavHttpRequest,
  WebDavHttpResponse,
  WebDavTransport,
} from "../src/providers/webdav/webdav-probe";
import {
  installWebDavProbeFixture,
  WEBDAV_TEST_ENDPOINT,
  WEBDAV_TEST_PASSWORD,
  WEBDAV_TEST_USERNAME,
} from "./helpers/webdav-probe-fixture";

const fixture = installWebDavProbeFixture({ rootPath: "/vault" });
const endpoint = `${WEBDAV_TEST_ENDPOINT}/vault`;
const credentials = {
  username: WEBDAV_TEST_USERNAME,
  password: WEBDAV_TEST_PASSWORD,
};

type Fault = {
  readonly match: (request: WebDavHttpRequest) => boolean;
  readonly statuses: readonly number[];
  readonly repeatLast?: boolean;
};

class FaultInjector {
  private faults: Array<Fault & { index: number }> = [];
  private readonly delegate: WebDavTransport;

  constructor(delegate: WebDavTransport) {
    this.delegate = delegate;
  }

  arm(fault: Fault): void {
    this.faults.push({ ...fault, index: 0 });
  }

  readonly transport: WebDavTransport = async (
    request: WebDavHttpRequest,
  ): Promise<WebDavHttpResponse> => {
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

async function createProvider(
  transport: WebDavTransport = fixture.transport,
): Promise<WebDavProvider> {
  const client = new WebDavClient({
    endpoint,
    credentials,
    transport,
    now: () => new Date("2026-11-29T00:00:00Z"),
  });
  await client.initialize();
  return new WebDavProvider({ client, driveId: "webdav.test" });
}

function pathOf(request: WebDavHttpRequest): string {
  return decodeURIComponent(new URL(request.url).pathname);
}

function requestsTo(method: string, path: string, depth?: string): number {
  return fixture.fake.requests.filter(
    (request) =>
      request.method === method
      && request.decodedPath === path
      && (depth === undefined || request.depth === depth),
  ).length;
}

function seedFolder(folder: string, names: readonly string[]): void {
  for (const name of names) {
    fixture.fake.seedFile(`/vault/${folder}/${name}`, name);
  }
}

describe("WebDAV 父目录聚合元数据", () => {
  it("同目录 3 个文件只发一次 Depth-1，不再逐文件 Depth-0", async () => {
    seedFolder("dir", ["a.md", "b.md", "c.md"]);
    const provider = await createProvider();
    fixture.fake.requests.length = 0;

    const result = await provider.getFileMetadataByPaths("testVault", [
      "dir/a.md",
      "dir/b.md",
      "dir/c.md",
    ]);

    expect([...result.keys()].sort()).toEqual(["dir/a.md", "dir/b.md", "dir/c.md"]);
    expect(result.get("dir/a.md")?.id).toBe("dir/a.md");
    expect(requestsTo("PROPFIND", "/vault/dir", "1")).toBe(1);
    expect(requestsTo("PROPFIND", "/vault/dir/a.md", "0")).toBe(0);
  });

  it("少于阈值仍走逐路径 Depth-0", async () => {
    seedFolder("dir", ["a.md", "b.md"]);
    const provider = await createProvider();
    fixture.fake.requests.length = 0;

    const result = await provider.getFileMetadataByPaths("testVault", [
      "dir/a.md",
      "dir/b.md",
    ]);

    expect(result.get("dir/b.md")?.id).toBe("dir/b.md");
    expect(requestsTo("PROPFIND", "/vault/dir", "1")).toBe(0);
    expect(requestsTo("PROPFIND", "/vault/dir/a.md", "0")).toBe(1);
    expect(requestsTo("PROPFIND", "/vault/dir/b.md", "0")).toBe(1);
  });

  it("控制面路径不聚合（列表会排除它们，聚合会制造假缺席）", async () => {
    seedFolder(".easy-sync", ["a.json", "b.json", "c.json"]);
    const provider = await createProvider();
    fixture.fake.requests.length = 0;

    const result = await provider.getFileMetadataByPaths("testVault", [
      ".easy-sync/a.json",
      ".easy-sync/b.json",
      ".easy-sync/c.json",
    ]);

    expect(result.get(".easy-sync/a.json")?.id).toBe(".easy-sync/a.json");
    expect(requestsTo("PROPFIND", "/vault/.easy-sync", "1")).toBe(0);
    expect(requestsTo("PROPFIND", "/vault/.easy-sync/a.json", "0")).toBe(1);
  });

  it("父目录列表持续失败时回退逐路径，答案仍完整", async () => {
    seedFolder("dir", ["a.md", "b.md", "c.md"]);
    const injector = new FaultInjector(fixture.transport);
    const provider = await createProvider(injector.transport);
    fixture.fake.requests.length = 0;

    let failedDepthOneAttempts = 0;
    injector.arm({
      match: (request) => {
        if (
          request.method !== "PROPFIND"
          || pathOf(request) !== "/vault/dir"
          || request.headers.Depth !== "1"
        ) return false;
        failedDepthOneAttempts += 1;
        return true;
      },
      statuses: [502],
      repeatLast: true,
    });
    const result = await provider.getFileMetadataByPaths("testVault", [
      "dir/a.md",
      "dir/b.md",
      "dir/c.md",
    ]);

    expect([...result.values()].filter(Boolean)).toHaveLength(3);
    // 客户端读请求预算 3 次；耗尽后回退逐路径 Depth-0。
    // Injected failures never reach the fake server, so count them here.
    expect(failedDepthOneAttempts).toBe(3);
    expect(requestsTo("PROPFIND", "/vault/dir/a.md", "0")).toBe(1);
  });
});
