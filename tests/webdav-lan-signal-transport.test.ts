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
  LAN_SIGNAL_ACTIVE_PATH,
  LAN_SIGNAL_ROOT,
  LanSignalPreconditionError,
  cleanupExpiredLanSignalSessions,
  createLanPairingRecord,
  createLanSignalSession,
  publishLanSignalOffer,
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

function sdpWithFingerprint(fingerprint: string): string {
  const colonized = fingerprint.match(/.{2}/g)?.join(":").toUpperCase()
    ?? fingerprint;
  return [
    "v=0",
    "o=- 1 2 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    `a=fingerprint:sha-256 ${colonized}`,
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
    "",
  ].join("\r\n");
}

describe("WebDAV LAN 信令传输", { timeout: 30_000 }, () => {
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

  it("listPaths 保留会话目录；过期会话的嵌套文件被发现，且只删过期会话", async () => {
    const transport = await createTransport();
    const pairing = await createLanPairingRecord({ now: 1_000 });
    const expiredId = "a".repeat(32);
    const liveId = "b".repeat(32);

    const expiredOffer = await publishLanSignalOffer(transport, {
      pairing,
      sdp: sdpWithFingerprint("ab".repeat(32)),
      now: 1_000,
      session: createLanSignalSession({
        now: 1_000,
        ttlMs: 10_000,
        sessionId: expiredId,
      }),
    });
    expect(expiredOffer.status).toBe("published");
    const liveOffer = await publishLanSignalOffer(transport, {
      pairing,
      sdp: sdpWithFingerprint("cd".repeat(32)),
      now: 11_000,
      session: createLanSignalSession({ now: 11_000, sessionId: liveId }),
    });
    expect(liveOffer.status).toBe("published");
    // 会话目录里的未知文件不属于清理清单，必须保留。
    const unknownInExpired = `${LAN_SIGNAL_ROOT}/${expiredId}/notes.txt`;
    await transport.writeText(unknownInExpired, "keep me", { createOnly: true });

    const listed = await transport.listPaths(`${LAN_SIGNAL_ROOT}/`);
    expect(listed).toEqual(expect.arrayContaining([
      LAN_SIGNAL_ACTIVE_PATH,
      `${LAN_SIGNAL_ROOT}/${expiredId}`,
      `${LAN_SIGNAL_ROOT}/${liveId}`,
    ]));

    const cleanup = await cleanupExpiredLanSignalSessions(transport, {
      pairing,
      now: 11_000,
    });
    expect(cleanup.removedSessions).toEqual([expiredId]);
    expect(
      await transport.readText(`${LAN_SIGNAL_ROOT}/${expiredId}/offer.json`),
    ).toBeNull();
    expect(await transport.readText(unknownInExpired)).not.toBeNull();
    expect(
      await transport.readText(`${LAN_SIGNAL_ROOT}/${liveId}/offer.json`),
    ).not.toBeNull();
    expect(await transport.readText(LAN_SIGNAL_ACTIVE_PATH)).not.toBeNull();
  });
});
