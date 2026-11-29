/**
 * WebDAV LAN 信令传输（2026-11-29）。
 *
 * 信令合同本身 provider-neutral；本文件钉住 WebDAV 的落点：控制面路径、
 * createOnly／eTag CAS、412 折成信号竞争、TTL 清理用的 list、删除的 CAS
 * 与「已不存在」语义。
 */
import { describe, expect, it } from "vitest";
import { WebDavClient } from "../src/providers/webdav/webdav-client";
import { createWebDavLanSignalTransport } from "../src/providers/webdav/webdav-lan-signal-transport";
import {
  LAN_PAIRING_PATH,
  LAN_SIGNAL_ROOT,
  LanSignalPreconditionError,
} from "../src/sync/lan-signaling";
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

async function createTransport() {
  const client = new WebDavClient({
    endpoint,
    credentials,
    transport: fixture.transport,
  });
  await client.initialize();
  return createWebDavLanSignalTransport(client);
}

describe("WebDAV LAN 信令传输", () => {
  it("createOnly → 读取 → eTag CAS 更新；陈旧 eTag 与重复创建按竞争失败", async () => {
    const transport = await createTransport();

    const created = await transport.writeText(
      LAN_PAIRING_PATH,
      '{"room":"a"}',
      { createOnly: true },
    );
    expect(created.eTag.length).toBeGreaterThan(0);
    expect(await transport.readText(LAN_PAIRING_PATH)).toMatchObject({
      path: LAN_PAIRING_PATH,
      text: '{"room":"a"}',
    });

    const updated = await transport.writeText(
      LAN_PAIRING_PATH,
      '{"room":"b"}',
      { ifMatch: created.eTag },
    );
    expect(updated.eTag).not.toBe(created.eTag);
    expect((await transport.readText(LAN_PAIRING_PATH))?.text)
      .toBe('{"room":"b"}');

    await expect(transport.writeText(
      LAN_PAIRING_PATH,
      '{"room":"stale"}',
      { ifMatch: created.eTag },
    )).rejects.toBeInstanceOf(LanSignalPreconditionError);
    await expect(transport.writeText(
      LAN_PAIRING_PATH,
      '{"room":"duplicate"}',
      { createOnly: true },
    )).rejects.toBeInstanceOf(LanSignalPreconditionError);
  });

  it("信号目录按需建立；listPaths 返回控制面文件；删除按 CAS 且幂等", async () => {
    const transport = await createTransport();
    const activePath = `${LAN_SIGNAL_ROOT}/active.json`;
    await transport.writeText(activePath, "{}", { createOnly: true });

    expect(await transport.listPaths(LAN_SIGNAL_ROOT))
      .toContain(activePath);
    expect(await transport.delete(activePath)).toBe(true);
    expect(await transport.delete(activePath)).toBe(false);
    expect(await transport.readText(activePath)).toBeNull();
  });

  it("拒绝控制面之外的路径与无前置条件的写入", async () => {
    const transport = await createTransport();
    await expect(transport.writeText(
      ".obsidian/not-a-signal.json",
      "{}",
      { createOnly: true },
    )).rejects.toThrow(/outside the control plane/);
    await expect(transport.writeText(LAN_PAIRING_PATH, "{}"))
      .rejects.toThrow(/createOnly or ifMatch/);
  });
});
