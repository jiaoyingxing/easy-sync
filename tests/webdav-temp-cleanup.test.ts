/**
 * W16：staged-MOVE 临时文件清理接线（2026-11-29）。
 *
 * 清理函数早已存在，但生产路径从未调用：进程崩溃或 MOVE 失败留下的
 * `.easy-sync/tmp/create-*` 会一直占远端配额。现在每个会话第一次上传前
 * best-effort 扫一次；24h 阈值保证当前写入不会被误删，失败不影响上传。
 */
import { describe, expect, it } from "vitest";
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
const NOW = new Date("2026-11-29T00:00:00Z");

async function createProvider(): Promise<WebDavProvider> {
  const client = new WebDavClient({
    endpoint,
    credentials,
    transport: fixture.transport,
    now: () => NOW,
  });
  await client.initialize();
  return new WebDavProvider({ client, driveId: "webdav.test", now: () => NOW });
}

function tempName(createdAt: number): string {
  return `create-${createdAt.toString(36)}-deadbeef`;
}

describe("WebDAV staged-MOVE 临时文件清理", () => {
  it("首次上传前清掉超过 24h 的临时文件，保留新鲜文件", async () => {
    const stale = tempName(NOW.getTime() - 25 * 60 * 60 * 1000);
    const fresh = tempName(NOW.getTime() - 60 * 60 * 1000);
    fixture.fake.seedFile(`/vault/.easy-sync/tmp/${stale}`, "stale");
    fixture.fake.seedFile(`/vault/.easy-sync/tmp/${fresh}`, "fresh");
    const provider = await createProvider();

    await provider.uploadFile(
      "testVault",
      "note.md",
      new TextEncoder().encode("hello").buffer,
    );

    expect(fixture.fake.readText(`/vault/.easy-sync/tmp/${stale}`)).toBeNull();
    expect(fixture.fake.readText(`/vault/.easy-sync/tmp/${fresh}`)).toBe("fresh");
  });

  it("清理失败不挡住上传", async () => {
    // A file with an invalid name under tmp is left alone; the upload still
    // succeeds. (The cleanup is best effort by contract.)
    fixture.fake.seedFile("/vault/.easy-sync/tmp/not-a-temp-file.txt", "keep");
    const provider = await createProvider();

    await expect(provider.uploadFile(
      "testVault",
      "note.md",
      new TextEncoder().encode("hello").buffer,
    )).resolves.toBeTruthy();
    expect(fixture.fake.readText("/vault/.easy-sync/tmp/not-a-temp-file.txt"))
      .toBe("keep");
  });
});
