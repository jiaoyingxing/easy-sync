// WebDavProvider 的局域网加速下载面（S2 接线，2026-11-29）。
//
// 信任模型与 OneDriveClient 同形：LAN 命中的唯一额外证据＝发送端证明的
// sha256＋字节长度；云端 sha256（expectedSha256）存在时再比对一次。任何源
// 失败、长度或哈希不符、relay 路由都原样回退云端下载——云端权威与最终提交
// 不变，回退路径就是现役 downloadFile／downloadFileToPath 本身。

import { describe, expect, it, vi } from "vitest";
import { WebDavClient } from "../src/providers/webdav/webdav-client";
import { WebDavProvider } from "../src/providers/webdav/webdav-provider";
import type {
  LanContentHint,
  LanContentSource,
} from "../src/sync/lan-content-source";
import type { LanDiagnostics, LanRouteType } from "../src/sync/lan-diagnostics";
import { sha256Hex } from "../src/crypto";
import {
  installWebDavProbeFixture,
  WEBDAV_TEST_ENDPOINT,
  WEBDAV_TEST_PASSWORD,
  WEBDAV_TEST_USERNAME,
} from "./helpers/webdav-probe-fixture";

const fixture = installWebDavProbeFixture({ rootPath: "/vault" });
const endpoint = `${WEBDAV_TEST_ENDPOINT}/vault`;

function textBuffer(text: string): ArrayBuffer {
  const bytes = new TextEncoder().encode(text);
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}

async function makeProvider(): Promise<WebDavProvider> {
  const client = new WebDavClient({
    endpoint,
    credentials: {
      username: WEBDAV_TEST_USERNAME,
      password: WEBDAV_TEST_PASSWORD,
    },
    transport: fixture.transport,
  });
  await client.initialize();
  return new WebDavProvider({ client });
}

interface SourceFixture {
  source: LanContentSource;
  downloadFile: ReturnType<typeof vi.fn>;
  downloadFileToPath: ReturnType<typeof vi.fn>;
}

function makeSource(options: {
  bytes: ArrayBuffer;
  sha256?: string;
  route?: LanRouteType;
  fail?: boolean;
  toPathHash?: string;
}): SourceFixture {
  const downloadFile = vi.fn(async () => {
    if (options.fail) throw new Error("source error");
    return { bytes: options.bytes, sha256: options.sha256 ?? "" };
  });
  const downloadFileToPath = vi.fn(async () => {
    if (options.fail) throw new Error("source error");
    return {
      size: options.bytes.byteLength,
      hash: options.toPathHash ?? options.sha256 ?? "",
    };
  });
  const source: LanContentSource = {
    downloadFile,
    downloadFileToPath,
    getRouteType: async () => options.route ?? "local",
  };
  return { source, downloadFile, downloadFileToPath };
}

function makeDiagnostics(): { sink: LanDiagnostics; record: ReturnType<typeof vi.fn> } {
  const record = vi.fn();
  return { sink: { record } as LanDiagnostics, record };
}

function makeHint(size: number, expectedSha256?: string): LanContentHint {
  return {
    path: "notes/a.md",
    eTag: "etag-1",
    size,
    ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
  };
}

function makeAdapter(): {
  writeBinary: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
} {
  return {
    writeBinary: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
  };
}

/** 开关打开＋阈值放行＋诊断 sink 就位的 provider。 */
async function makeEnabledProvider(): Promise<{
  provider: WebDavProvider;
  record: ReturnType<typeof vi.fn>;
}> {
  const provider = await makeProvider();
  const { sink, record } = makeDiagnostics();
  provider.setLanAcceleration({ enabled: true, thresholdBytes: 1 });
  provider.setLanDiagnostics(sink);
  return { provider, record };
}

describe("WebDavProvider LAN download surface", () => {
  it("attempts LAN only when the switch, a source seam and the threshold all agree", async () => {
    const provider = await makeProvider();
    const source = makeSource({ bytes: textBuffer("a") });

    // 缺省关：不尝试。
    expect(provider.shouldAttemptLan(1_000)).toBe(false);
    provider.setLanAcceleration({ enabled: true, thresholdBytes: 1 });
    // 开了但没有源（也没有可获取 seam）：不尝试。
    expect(provider.shouldAttemptLan(1_000)).toBe(false);
    provider.setLanContentSource(source.source);
    // 阈值以下：不尝试。
    expect(provider.shouldAttemptLan(0)).toBe(false);
    // 三者齐备：尝试。
    expect(provider.shouldAttemptLan(1_000)).toBe(true);
    // 关掉开关同时应清掉已装的源（与 OneDriveClient 同语义）。
    provider.setLanSourceProvider(null);
    expect(provider.shouldAttemptLan(1_000)).toBe(false);
  });

  it("returns LAN bytes on a size-and-attested-hash match without a cloud call", async () => {
    const { provider, record } = await makeEnabledProvider();
    const bytes = textBuffer("lan payload");
    const sha = await sha256Hex(bytes);
    const { source, downloadFile } = makeSource({ bytes, sha256: sha });
    provider.setLanContentSource(source);
    const cloud = vi.spyOn(provider, "downloadFile");

    const result = await provider.downloadFileWithLan(
      "vault",
      "notes/a.md",
      undefined,
      undefined,
      bytes.byteLength,
      undefined,
      makeHint(bytes.byteLength),
    );

    expect(result).toBe(bytes);
    expect(cloud).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledWith(expect.objectContaining({
      outcome: "hit",
      bytes: bytes.byteLength,
    }));
    expect(downloadFile).toHaveBeenCalledTimes(1);
  });

  it("falls back to the cloud read when the attested hash does not match", async () => {
    const { provider, record } = await makeEnabledProvider();
    const bytes = textBuffer("lan payload");
    const { source } = makeSource({
      bytes,
      sha256: "0".repeat(64),
      route: "local",
    });
    provider.setLanContentSource(source);
    const cloud = vi.spyOn(provider, "downloadFile")
      .mockResolvedValue(textBuffer("cloud payload"));

    const result = await provider.downloadFileWithLan(
      "vault",
      "notes/a.md",
      undefined,
      undefined,
      bytes.byteLength,
      undefined,
      makeHint(bytes.byteLength),
    );

    expect(bufferToText(result)).toBe("cloud payload");
    expect(record).toHaveBeenCalledWith(expect.objectContaining({
      outcome: "rejected",
      reason: "hash-mismatch",
    }));
  });

  it("falls back when a cloud sha256 exists and disagrees with the LAN payload", async () => {
    const { provider, record } = await makeEnabledProvider();
    const bytes = textBuffer("lan payload");
    const sha = await sha256Hex(bytes);
    // 自证一致，但云端 sha256 是另一个值：接收端仍拒绝（云端证据优先）。
    const { source } = makeSource({ bytes, sha256: sha });
    provider.setLanContentSource(source);
    const cloud = vi.spyOn(provider, "downloadFile")
      .mockResolvedValue(textBuffer("cloud payload"));

    await provider.downloadFileWithLan(
      "vault",
      "notes/a.md",
      undefined,
      undefined,
      bytes.byteLength,
      undefined,
      makeHint(bytes.byteLength, "f".repeat(64)),
    );

    expect(record).toHaveBeenCalledWith(expect.objectContaining({
      outcome: "rejected",
      reason: "hash-mismatch",
    }));
  });

  it("falls back without surfacing an error when the source fails or the route is a relay", async () => {
    const { provider, record } = await makeEnabledProvider();
    const bytes = textBuffer("lan payload");
    const sha = await sha256Hex(bytes);
    const failing = makeSource({ bytes, sha256: sha, fail: true });
    provider.setLanContentSource(failing.source);
    const cloud = vi.spyOn(provider, "downloadFile")
      .mockResolvedValue(textBuffer("cloud payload"));

    const relayed = makeSource({ bytes, sha256: sha, route: "relay" });
    provider.setLanContentSource(relayed.source);
    await provider.downloadFileWithLan(
      "vault",
      "notes/a.md",
      undefined,
      undefined,
      bytes.byteLength,
      undefined,
      makeHint(bytes.byteLength),
    );
    expect(cloud).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({
      outcome: "fallback",
      reason: "route-relay",
    }));

    provider.setLanContentSource(failing.source);
    await provider.downloadFileWithLan(
      "vault",
      "notes/a.md",
      undefined,
      undefined,
      bytes.byteLength,
      undefined,
      makeHint(bytes.byteLength),
    );
    expect(cloud).toHaveBeenCalledTimes(2);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({
      outcome: "fallback",
      reason: "source-error",
    }));
  });

  it("skips LAN entirely below threshold and keeps the exact cloud call shape", async () => {
    const { provider, record } = await makeEnabledProvider();
    const bytes = textBuffer("lan payload");
    const sha = await sha256Hex(bytes);
    const { source, downloadFile } = makeSource({ bytes, sha256: sha });
    provider.setLanContentSource(source);
    const cloud = vi.spyOn(provider, "downloadFile")
      .mockResolvedValue(textBuffer("cloud payload"));

    await provider.downloadFileWithLan(
      "vault",
      "notes/a.md",
      undefined,
      undefined,
      0,
      undefined,
      makeHint(0),
    );

    expect(downloadFile).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledWith(expect.objectContaining({
      outcome: "skipped",
      reason: "below-threshold",
    }));
  });

  it("writes via the source on a hit and removes the LAN prefix before the cloud writer on a mismatch", async () => {
    const { provider, record } = await makeEnabledProvider();
    const bytes = textBuffer("lan payload");
    const sha = await sha256Hex(bytes);
    const adapter = makeAdapter();

    // 命中：落盘由源完成（fake 记录调用），provider 只核验并返回。
    const hit = makeSource({ bytes, sha256: sha });
    provider.setLanContentSource(hit.source);
    const hitResult = await provider.downloadFileToPathWithLan(
      "vault",
      "notes/a.md",
      "tmp/a.part",
      adapter as never,
      undefined,
      undefined,
      bytes.byteLength,
      undefined,
      undefined,
      makeHint(bytes.byteLength),
    );
    expect(hitResult).toEqual({ size: bytes.byteLength, hash: sha });
    expect(hit.downloadFileToPath).toHaveBeenCalledTimes(1);
    expect(adapter.remove).not.toHaveBeenCalled();

    // 不符：LAN 前缀先移除，再走云端落盘路径。toPath 车道的拒绝判据是
    // 云端 sha256（存在即必比）——发送端自证哈希不一致时同样拒绝。
    const cloud = vi.spyOn(provider, "downloadFileToPath")
      .mockResolvedValue({ size: 12, hash: "cloud-hash" });
    const mismatch = makeSource({
      bytes,
      sha256: sha,
      toPathHash: "0".repeat(64),
    });
    provider.setLanContentSource(mismatch.source);
    await provider.downloadFileToPathWithLan(
      "vault",
      "notes/a.md",
      "tmp/a.part",
      adapter as never,
      undefined,
      undefined,
      bytes.byteLength,
      undefined,
      undefined,
      makeHint(bytes.byteLength, "f".repeat(64)),
    );
    expect(adapter.remove).toHaveBeenCalledWith("tmp/a.part");
    expect(cloud).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({
      outcome: "rejected",
      reason: "hash-mismatch",
    }));
  });
});

function bufferToText(buffer: ArrayBuffer): string {
  return new TextDecoder().decode(new Uint8Array(buffer));
}
