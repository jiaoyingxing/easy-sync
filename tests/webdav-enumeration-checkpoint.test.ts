/**
 * W3：WebDAV 全量枚举的断点续扫（2026-11-29）。
 *
 * 现场与审计口径：WebDAV 没有 delta 游标，旧实现一次 BFS 全量扫描，`onPage`
 * 被忽略；45 个文件夹≈45 次串行 PROPFIND，一页失败就从零开始。本文件钉住
 * provider 的页契约与续扫行为：
 * - 每列完一个文件夹发一页；`nextLink` 编码剩余队列；最后一页没有 nextLink；
 * - 用上一页的 nextLink 续扫时，已读文件夹不再请求；
 * - 损坏/陌生的 token 按「无 token」重扫（只读枚举，重来安全）。
 */
import { describe, expect, it } from "vitest";
import type { DeltaPageSnapshot } from "../src/onedrive/types";
import { WebDavClient } from "../src/providers/webdav/webdav-client";
import { WebDavProvider } from "../src/providers/webdav/webdav-provider";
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

async function createProvider(): Promise<WebDavProvider> {
  const client = new WebDavClient({
    endpoint,
    credentials,
    transport: fixture.transport,
  });
  await client.initialize();
  return new WebDavProvider({ client, driveId: "webdav.test" });
}

function rootListRequests(): number {
  return fixture.fake.requests.filter(
    (request) => request.method === "PROPFIND" && request.decodedPath === "/vault",
  ).length;
}

function seedTree(): void {
  fixture.fake.seedFile("/vault/a/one.md", "one");
  fixture.fake.seedFile("/vault/a/b/two.md", "two");
}

describe("WebDAV 全量枚举：页与断点", () => {
  it("每个文件夹一页；nextLink 指向剩余队列，最后一页没有 nextLink", async () => {
    seedTree();
    const provider = await createProvider();
    const pages: DeltaPageSnapshot[] = [];

    const delta = await provider.getDelta("testVault", undefined, (page) => {
      pages.push(page);
    });

    expect(pages.map((page) => page.values.map((item) => item.id))).toEqual([
      ["a"],
      ["a/b", "a/one.md"],
      ["a/b/two.md"],
    ]);
    expect(pages[0].nextLink).toBeDefined();
    expect(pages[1].nextLink).toBeDefined();
    expect(pages[2].nextLink).toBeUndefined();
    expect(
      delta.value.map((item) => item.id).sort(),
    ).toEqual(["a", "a/b", "a/b/two.md", "a/one.md"]);
  });

  it("用 nextLink 续扫：已读的根目录不再请求，只返回剩余项", async () => {
    seedTree();
    const provider = await createProvider();
    let resumeToken: string | undefined;

    await expect(provider.getDelta("testVault", undefined, (page) => {
      if (page.nextLink !== undefined) resumeToken = page.nextLink;
      throw new Error("tunnel cut after the root page");
    })).rejects.toThrow("tunnel cut after the root page");
    expect(resumeToken).toBeDefined();

    const rootRequestsBefore = rootListRequests();
    const resumed = await provider.getDelta("testVault", resumeToken);

    expect(rootListRequests()).toBe(rootRequestsBefore);
    expect(
      resumed.value.map((item) => item.id).sort(),
    ).toEqual(["a/b", "a/b/two.md", "a/one.md"]);
  });

  it("损坏或陌生的 token 按无 token 处理：从头重扫，不抛错", async () => {
    seedTree();
    const provider = await createProvider();

    const delta = await provider.getDelta(
      "testVault",
      "webdav-enumeration-v1:not-json",
    );

    expect(delta.value).toHaveLength(4);
  });
});
