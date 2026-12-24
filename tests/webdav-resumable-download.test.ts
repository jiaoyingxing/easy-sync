import { createHash } from "node:crypto";
import { requireApiVersion } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import { RemoteErrorType } from "../src/remote/errors";
import { webdavCapabilities } from "../src/providers/webdav/webdav-probe";
import { WebDavClient, WebDavRangeMismatchError } from "../src/providers/webdav/webdav-client";
import {
  DESKTOP_RESUMABLE_DOWNLOAD_CHUNK_BYTES,
  WebDavDownloadHashMismatchError,
  WebDavProvider,
  WebDavResumableDownloadCancelledError,
} from "../src/providers/webdav/webdav-provider";
import {
  createMemoryAdapter,
  FakeRangeWebDavServer,
  fileText,
} from "./helpers/webdav-range-fixture";

const ENDPOINT = "https://webdav.test/vault";
const REMOTE_PATH = "/vault/big.bin";
const credentials = { username: "user", password: "app-password" };
const LOCAL_PATH = ".easy-sync/tmp/downloads/big.bin.part";
const SIDECAR_PATH = `${LOCAL_PATH}.resume.json`;
const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);

function makeProvider(server: FakeRangeWebDavServer): WebDavProvider {
  const client = new WebDavClient({
    endpoint: ENDPOINT,
    credentials,
    transport: server.transport,
    capabilities: webdavCapabilities(),
  });
  return new WebDavProvider({
    client,
    now: () => new Date("2026-11-29T00:00:00.000Z"),
  });
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function seedResume(
  files: Map<string, Uint8Array>,
  part: string,
  sidecar: { eTag: string; remoteSize: number; received: number },
): void {
  files.set(LOCAL_PATH, bytesOf(part));
  files.set(SIDECAR_PATH, bytesOf(JSON.stringify(sidecar)));
}

describe("WebDAV 可续传下载（W6 C2）", () => {
  it("完整下载：单块 206 写 writeBinary，成功后保留 .part 与侧车（待执行器落位后清理）", async () => {
    const server = new FakeRangeWebDavServer();
    const remote = bytesOf("0123456789");
    server.setFile(REMOTE_PATH, remote, '"v1"');
    const provider = makeProvider(server);
    const { adapter, files, operations } = createMemoryAdapter();
    const progress: Array<[number, number]> = [];

    const result = await provider.downloadFileResumableToPath(
      "vault",
      "big.bin",
      LOCAL_PATH,
      adapter,
      undefined,
      undefined,
      10,
      undefined,
      (downloaded, total) => progress.push([downloaded, total]),
    );

    expect(result).toEqual({ size: 10, hash: sha256(remote) });
    expect(fileText(files, LOCAL_PATH)).toBe("0123456789");
    expect(files.has(SIDECAR_PATH)).toBe(true);
    expect(operations.filter((entry) => entry.op === "writeBinary")).toHaveLength(1);
    expect(operations.filter((entry) => entry.op === "appendBinary")).toHaveLength(0);
    const requests = server.getRequests();
    expect(requests).toHaveLength(1);
    expect(requests[0].range).toBe("bytes=0-9");
    expect(requests[0].ifRange).toBe('"v1"');
    expect(progress[0]).toEqual([0, 10]);
    expect(progress.at(-1)).toEqual([10, 10]);
  });

  it("1.11.4–1.12.2 没有 appendBinary：不走 Range 续写，改整包一次写完", async () => {
    vi.mocked(requireApiVersion).mockReturnValue(false);
    try {
      const server = new FakeRangeWebDavServer();
      const remote = bytesOf("0123456789abcdefghij");
      server.setFile(REMOTE_PATH, remote, '"v2"');
      const provider = makeProvider(server);
      const { adapter, files, operations } = createMemoryAdapter();
      seedResume(files, "0123456789", {
        eTag: '"v2"',
        remoteSize: 20,
        received: 10,
      });

      const result = await provider.downloadFileResumableToPath(
        "vault",
        "big.bin",
        LOCAL_PATH,
        adapter,
        undefined,
        undefined,
        20,
      );

      expect(result).toEqual({ size: 20, hash: sha256(remote) });
      expect(fileText(files, LOCAL_PATH)).toBe("0123456789abcdefghij");
      expect(files.has(SIDECAR_PATH)).toBe(false);
      expect(operations.filter((entry) => entry.op === "appendBinary")).toHaveLength(0);
      expect(operations.filter((entry) => entry.op === "writeBinary")).toHaveLength(1);
    } finally {
      vi.mocked(requireApiVersion).mockReturnValue(true);
    }
  });

  it("有效侧车从 .part 实际大小续传，append 而不是整包重写", async () => {
    const server = new FakeRangeWebDavServer();
    const remote = bytesOf("0123456789abcdefghij");
    server.setFile(REMOTE_PATH, remote, '"v2"');
    const provider = makeProvider(server);
    const { adapter, files, operations } = createMemoryAdapter();
    seedResume(files, "0123456789", {
      eTag: '"v2"',
      remoteSize: 20,
      received: 10,
    });
    const progress: Array<[number, number]> = [];

    const result = await provider.downloadFileResumableToPath(
      "vault",
      "big.bin",
      LOCAL_PATH,
      adapter,
      undefined,
      undefined,
      20,
      undefined,
      (downloaded, total) => progress.push([downloaded, total]),
    );

    expect(result).toEqual({ size: 20, hash: sha256(remote) });
    expect(fileText(files, LOCAL_PATH)).toBe("0123456789abcdefghij");
    expect(files.has(SIDECAR_PATH)).toBe(true);
    expect(operations.filter((entry) => entry.op === "appendBinary")).toHaveLength(1);
    expect(operations.filter((entry) => entry.op === "writeBinary")).toHaveLength(0);
    expect(server.getRequests().map((request) => request.range)).toEqual(["bytes=10-19"]);
    expect(progress[0]).toEqual([10, 20]);
    expect(progress.at(-1)).toEqual([20, 20]);
  });

  it("Content-Range 不符：删除坏前缀与侧车并抛错", async () => {
    const server = new FakeRangeWebDavServer({
      contentRange: (start, end, total) => `bytes ${start + 1}-${end}/${total}`,
    });
    server.setFile(REMOTE_PATH, bytesOf("0123456789abcdefghij"), '"v2"');
    const provider = makeProvider(server);
    const { adapter, files } = createMemoryAdapter();
    seedResume(files, "0123456789", {
      eTag: '"v2"',
      remoteSize: 20,
      received: 10,
    });

    await expect(
      provider.downloadFileResumableToPath(
        "vault",
        "big.bin",
        LOCAL_PATH,
        adapter,
        undefined,
        undefined,
        20,
      ),
    ).rejects.toBeInstanceOf(WebDavRangeMismatchError);
    expect(files.has(LOCAL_PATH)).toBe(false);
    expect(files.has(SIDECAR_PATH)).toBe(false);
  });

  it("服务器忽略 Range（200）时丢弃旧前缀，从 0 重写整包", async () => {
    const server = new FakeRangeWebDavServer({ ignoreRange: true });
    const remote = bytesOf("0123456789abcdefghij");
    server.setFile(REMOTE_PATH, remote, '"v2"');
    const provider = makeProvider(server);
    const { adapter, files, operations } = createMemoryAdapter();
    seedResume(files, "0123456789", {
      eTag: '"v2"',
      remoteSize: 20,
      received: 10,
    });

    const result = await provider.downloadFileResumableToPath(
      "vault",
      "big.bin",
      LOCAL_PATH,
      adapter,
      undefined,
      undefined,
      20,
    );

    expect(result).toEqual({ size: 20, hash: sha256(remote) });
    expect(fileText(files, LOCAL_PATH)).toBe("0123456789abcdefghij");
    expect(files.has(SIDECAR_PATH)).toBe(true);
    expect(operations.filter((entry) => entry.op === "appendBinary")).toHaveLength(0);
    expect(operations.filter((entry) => entry.op === "writeBinary")).toHaveLength(1);
    const requests = server.getRequests();
    expect(requests).toHaveLength(1);
    expect(requests[0].range).toBe("bytes=10-19");
    expect(requests[0].status).toBe(200);
  });

  it("416 丢弃前缀后从 0 重来", async () => {
    const server = new FakeRangeWebDavServer({
      rangeStatus: (start) => (start > 0 ? 416 : undefined),
    });
    const remote = bytesOf("0123456789abcdefghij");
    server.setFile(REMOTE_PATH, remote, '"v2"');
    const provider = makeProvider(server);
    const { adapter, files } = createMemoryAdapter();
    seedResume(files, "0123456789", {
      eTag: '"v2"',
      remoteSize: 20,
      received: 10,
    });

    const result = await provider.downloadFileResumableToPath(
      "vault",
      "big.bin",
      LOCAL_PATH,
      adapter,
      undefined,
      undefined,
      20,
    );

    expect(result).toEqual({ size: 20, hash: sha256(remote) });
    expect(fileText(files, LOCAL_PATH)).toBe("0123456789abcdefghij");
    expect(files.has(SIDECAR_PATH)).toBe(true);
    expect(server.getRequests().map((request) => [request.range, request.status])).toEqual([
      ["bytes=10-19", 416],
      ["bytes=0-19", 206],
    ]);
  });

  it("侧车 eTag 不匹配时不续传，从 0 开始", async () => {
    const server = new FakeRangeWebDavServer();
    server.setFile(REMOTE_PATH, bytesOf("0123456789abcdefghij"), '"v2"');
    const provider = makeProvider(server);
    const { adapter, files } = createMemoryAdapter();
    seedResume(files, "0123456789", {
      eTag: '"v1"',
      remoteSize: 20,
      received: 10,
    });

    await provider.downloadFileResumableToPath(
      "vault",
      "big.bin",
      LOCAL_PATH,
      adapter,
      undefined,
      undefined,
      20,
    );

    expect(server.getRequests().map((request) => request.range)).toEqual(["bytes=0-19"]);
    expect(fileText(files, LOCAL_PATH)).toBe("0123456789abcdefghij");
  });

  it("侧车 remoteSize 不匹配或 .part 超长时从 0 开始", async () => {
    for (const sidecar of [
      { eTag: '"v2"', remoteSize: 999, received: 10 },
      { eTag: '"v2"', remoteSize: 20, received: 30 },
    ]) {
      const server = new FakeRangeWebDavServer();
      server.setFile(REMOTE_PATH, bytesOf("0123456789abcdefghij"), '"v2"');
      const provider = makeProvider(server);
      const { adapter, files } = createMemoryAdapter();
      files.set(LOCAL_PATH, bytesOf("0123456789abcdefghij0123456789"));
      files.set(SIDECAR_PATH, bytesOf(JSON.stringify(sidecar)));

      await provider.downloadFileResumableToPath(
        "vault",
        "big.bin",
        LOCAL_PATH,
        adapter,
        undefined,
        undefined,
        20,
      );

      expect(server.getRequests().map((request) => request.range)).toEqual(["bytes=0-19"]);
      expect(fileText(files, LOCAL_PATH)).toBe("0123456789abcdefghij");
    }
  });

  it("哈希不符时删除 .part 与侧车并抛错", async () => {
    const server = new FakeRangeWebDavServer();
    server.setFile(REMOTE_PATH, bytesOf("0123456789"), '"v1"');
    const provider = makeProvider(server);
    const { adapter, files } = createMemoryAdapter();
    seedResume(files, "01234", { eTag: '"v1"', remoteSize: 10, received: 5 });

    await expect(
      provider.downloadFileResumableToPath(
        "vault",
        "big.bin",
        LOCAL_PATH,
        adapter,
        undefined,
        undefined,
        10,
        "0".repeat(64),
      ),
    ).rejects.toBeInstanceOf(WebDavDownloadHashMismatchError);
    expect(files.has(LOCAL_PATH)).toBe(false);
    expect(files.has(SIDECAR_PATH)).toBe(false);
  });

  it("shouldContinue=false 在块边界停止并保留前缀与侧车", async () => {
    const server = new FakeRangeWebDavServer();
    server.setFile(REMOTE_PATH, bytesOf("0123456789abcdefghij"), '"v2"');
    const provider = makeProvider(server);
    const { adapter, files } = createMemoryAdapter();
    seedResume(files, "012345678901", {
      eTag: '"v2"',
      remoteSize: 20,
      received: 12,
    });

    await expect(
      provider.downloadFileResumableToPath(
        "vault",
        "big.bin",
        LOCAL_PATH,
        adapter,
        undefined,
        undefined,
        20,
        undefined,
        undefined,
        () => false,
      ),
    ).rejects.toMatchObject({
      name: "AbortError",
      received: 12,
      total: 20,
    });
    expect(files.get(LOCAL_PATH)).toHaveLength(12);
    expect(files.has(SIDECAR_PATH)).toBe(true);
    expect(server.getRequests()).toHaveLength(0);
  });

  it("固定 8 MiB 块：在第一块后取消，前缀与侧车保留", async () => {
    const total = DESKTOP_RESUMABLE_DOWNLOAD_CHUNK_BYTES + 4;
    const remote = new Uint8Array(total);
    remote.fill(7);
    const server = new FakeRangeWebDavServer();
    server.setFile(REMOTE_PATH, remote, '"v1"');
    const provider = makeProvider(server);
    const { adapter, files } = createMemoryAdapter();
    let checks = 0;

    await expect(
      provider.downloadFileResumableToPath(
        "vault",
        "big.bin",
        LOCAL_PATH,
        adapter,
        undefined,
        undefined,
        total,
        undefined,
        undefined,
        () => {
          checks += 1;
          return checks <= 1;
        },
      ),
    ).rejects.toBeInstanceOf(WebDavResumableDownloadCancelledError);

    const requests = server.getRequests();
    expect(requests).toHaveLength(1);
    expect(requests[0].range).toBe(`bytes=0-${DESKTOP_RESUMABLE_DOWNLOAD_CHUNK_BYTES - 1}`);
    expect(files.get(LOCAL_PATH)).toHaveLength(DESKTOP_RESUMABLE_DOWNLOAD_CHUNK_BYTES);
    const sidecar = JSON.parse(
      new TextDecoder().decode(files.get(SIDECAR_PATH)!),
    ) as { received: number; remoteSize: number; eTag: string };
    expect(sidecar).toEqual({
      eTag: '"v1"',
      remoteSize: total,
      received: DESKTOP_RESUMABLE_DOWNLOAD_CHUNK_BYTES,
    });
  });

  it("无强 ETag 时删除残留并走一次整包 GET", async () => {
    const server = new FakeRangeWebDavServer();
    const remote = bytesOf("0123456789");
    server.setFile(REMOTE_PATH, remote, 'W/"v1"');
    const provider = makeProvider(server);
    const { adapter, files } = createMemoryAdapter();
    seedResume(files, "01234", { eTag: 'W/"v1"', remoteSize: 10, received: 5 });

    const result = await provider.downloadFileResumableToPath(
      "vault",
      "big.bin",
      LOCAL_PATH,
      adapter,
      undefined,
      undefined,
      10,
    );

    expect(result).toEqual({ size: 10, hash: sha256(remote) });
    expect(fileText(files, LOCAL_PATH)).toBe("0123456789");
    expect(files.has(SIDECAR_PATH)).toBe(false);
    const requests = server.getRequests();
    expect(requests).toHaveLength(1);
    expect(requests[0].range).toBeNull();
  });

  it("下载期间远端 eTag 变化时删除 .part 与侧车并抛 412 类错误", async () => {
    const server = new FakeRangeWebDavServer();
    server.setFile(REMOTE_PATH, bytesOf("0123456789"), '"v1"');
    const provider = makeProvider(server);
    const { adapter, files } = createMemoryAdapter();
    server.setOptions({
      onGet: (_request, index) => {
        if (index === 1) server.setETag(REMOTE_PATH, '"v2"');
      },
    });

    await expect(
      provider.downloadFileResumableToPath(
        "vault",
        "big.bin",
        LOCAL_PATH,
        adapter,
        undefined,
        undefined,
        10,
      ),
    ).rejects.toMatchObject({
      type: RemoteErrorType.PreconditionFailed,
      statusCode: 412,
    });
    expect(files.has(LOCAL_PATH)).toBe(false);
    expect(files.has(SIDECAR_PATH)).toBe(false);
  });

  it("已有完整 .part 时不再发 GET，校验通过后直接成功", async () => {
    const server = new FakeRangeWebDavServer();
    const remote = bytesOf("0123456789");
    server.setFile(REMOTE_PATH, remote, '"v1"');
    const provider = makeProvider(server);
    const { adapter, files } = createMemoryAdapter();
    seedResume(files, "0123456789", {
      eTag: '"v1"',
      remoteSize: 10,
      received: 10,
    });

    const result = await provider.downloadFileResumableToPath(
      "vault",
      "big.bin",
      LOCAL_PATH,
      adapter,
      undefined,
      undefined,
      10,
    );

    expect(result).toEqual({ size: 10, hash: sha256(remote) });
    expect(server.getRequests()).toHaveLength(0);
    expect(fileText(files, LOCAL_PATH)).toBe("0123456789");
    expect(files.has(SIDECAR_PATH)).toBe(true);
  });

  it("成功返回保留 .part 与侧车：下一次调用在相同 eTag+size 下直接完成、不发 GET", async () => {
    const server = new FakeRangeWebDavServer();
    const remote = bytesOf("0123456789abcdefghij");
    server.setFile(REMOTE_PATH, remote, '"v2"');
    const provider = makeProvider(server);
    const { adapter, files } = createMemoryAdapter();
    seedResume(files, "0123456789", {
      eTag: '"v2"',
      remoteSize: 20,
      received: 10,
    });

    const first = await provider.downloadFileResumableToPath(
      "vault",
      "big.bin",
      LOCAL_PATH,
      adapter,
      undefined,
      undefined,
      20,
    );
    expect(first).toEqual({ size: 20, hash: sha256(remote) });
    expect(files.has(LOCAL_PATH)).toBe(true);
    expect(files.has(SIDECAR_PATH)).toBe(true);
    expect(server.getRequests().map((request) => request.range)).toEqual(["bytes=10-19"]);

    // 首轮 provider 已完整成功、但执行器未成功落位（未 cleanup）：下一轮不得
    // 从 0 重下，完整前缀 + 同 eTag/size 侧车足以直接完成。
    const second = await provider.downloadFileResumableToPath(
      "vault",
      "big.bin",
      LOCAL_PATH,
      adapter,
      undefined,
      undefined,
      20,
    );
    expect(second).toEqual({ size: 20, hash: sha256(remote) });
    expect(server.getRequests().map((request) => request.range)).toEqual(["bytes=10-19"]);

    // 真正成功落位后执行器调用 cleanup：只删侧车，.part 已由提交门消费。
    expect(typeof provider.resumableDownload.cleanupResumeSidecar).toBe("function");
    await provider.resumableDownload.cleanupResumeSidecar!(LOCAL_PATH, adapter);
    expect(files.has(SIDECAR_PATH)).toBe(false);
  });
});
