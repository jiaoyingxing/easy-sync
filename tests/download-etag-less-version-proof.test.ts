/**
 * C4 (2026-12-08)：空 ETag 不是版本证明。
 *
 * WebDAV 元数据把缺失的 ETag 映射成 `""`，提供方也不发内容哈希，于是
 * `verifyDownloadedPayload` 的复核变成 `"" === ""`：PROPFIND 与 GET 之间
 * 被别处改写成同尺寸的另一版时，下载仍被当成「计划看到的那一版」接受。
 *
 * 本文件钉住诚实口径：
 * - 空 ETag ＝「没有版本令牌」，只能得到 unproven/unknown，不能算相等证据；
 * - 无 ETag 服务器的正常下载仍然成功（不升级成硬失败）；
 * - 非空 ETag 漂移仍按原来的下载竞态推迟（不同 ≠ 未知）。
 */
import { describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/crypto";
import type { LocalScanner } from "../src/sync/local-scanner";
import type { RemoteFileEntry } from "../src/sync/types";
import { SyncExecutor } from "../src/sync/sync-executor";
import {
  TEST_SYNC_SCOPE,
  makeActiveV2State,
  makeDownloadLocalStore,
  makeMockOneDrive,
} from "./helpers/sync-safety-harness";

const CONTENT_V1 = new TextEncoder().encode("AAAA").buffer;
const CONTENT_V2 = new TextEncoder().encode("BBBB").buffer;

function remoteEntry(eTag: string): RemoteFileEntry {
  return {
    path: "note.md",
    driveId: "note-id",
    parentId: TEST_SYNC_SCOPE.filesRootId,
    size: CONTENT_V1.byteLength,
    mtime: 1,
    eTag,
  };
}

function makeFixture(options: {
  remoteETag: string;
  statETag: string;
  downloadBody: ArrayBuffer;
}) {
  const localStore = makeDownloadLocalStore();
  const remote = remoteEntry(options.remoteETag);
  const state = makeActiveV2State([remote], []);
  const warns: string[] = [];
  const errors: string[] = [];
  const diag = {
    log: vi.fn(),
    warn: vi.fn((...args: unknown[]) => {
      warns.push(args.map((arg) => String(arg)).join(" "));
    }),
    error: vi.fn((...args: unknown[]) => {
      errors.push(args.map((arg) => String(arg)).join(" "));
    }),
    isEnabled: vi.fn(() => true),
  };
  const provider = makeMockOneDrive({
    beginRunMetrics: vi.fn(),
    startRunMetrics: vi.fn(),
    finishRunMetrics: vi.fn(() => null),
    downloadFile: vi.fn(async () => options.downloadBody.slice(0)),
    downloadFileToPath: vi.fn(async (
      _vault: string,
      _remotePath: string,
      localPath: string,
      adapter: { writeBinary: (path: string, body: ArrayBuffer) => Promise<void> },
    ) => {
      await adapter.writeBinary(localPath, options.downloadBody.slice(0));
      return {
        size: options.downloadBody.byteLength,
        hash: await sha256Hex(options.downloadBody),
      };
    }),
    getFileMetadata: vi.fn(async () => ({
      eTag: options.statETag,
      cTag: options.statETag,
      size: options.downloadBody.byteLength,
      driveId: remote.driveId,
      parentId: remote.parentId,
      mtime: 1,
    })),
  });
  const executor = new SyncExecutor(
    provider,
    {
      vault: {
        adapter: localStore.adapter,
        getFiles: vi.fn().mockReturnValue([]),
        getName: vi.fn().mockReturnValue("testVault"),
      },
      scanAll: vi.fn().mockResolvedValue({
        entries: [],
        folders: [],
        folderScanComplete: true,
        folderScanFailures: [],
        skippedLarge: [],
        failedPaths: [],
        skippedCount: 0,
        complete: true,
      }),
      scanFile: vi.fn().mockResolvedValue(null),
      inspectFile: localStore.inspectFile,
      shouldSyncFolderPath: vi.fn().mockReturnValue(true),
    } as unknown as LocalScanner,
    state,
    "testVault",
    undefined,
    undefined,
    diag as never,
  );
  return { executor, state, localStore, warns, errors };
}

describe("C4: empty ETag is no version proof", () => {
  it("same-size rewrite between stat and GET stays unproven instead of equal", async () => {
    const fixture = makeFixture({
      remoteETag: "",
      statETag: "",
      downloadBody: CONTENT_V2,
    });

    const result = await fixture.executor.run("manual");

    // The download itself is legitimate on an ETag-less server: the bytes are
    // a complete remote version and nothing local was overwritten that the
    // plan did not already choose.
    expect(result).toMatchObject({ success: true, errors: 0, deferred: 0, downloaded: 1 });
    expect(fixture.localStore.files.get("note.md")).toEqual(CONTENT_V2);
    expect(fixture.state.baseSnapshot).toMatchObject([{
      path: "note.md",
      eTag: "",
      hash: await sha256Hex(CONTENT_V2),
    }]);

    // The version proof is explicitly unknown — the empty token is not
    // accepted as equality evidence.
    expect(fixture.warns.some((line) => line.includes("download version unproven")))
      .toBe(true);
    expect(fixture.warns.some((line) =>
      line.includes("remote version changed during download"))).toBe(false);
  });

  it("a normal download from an ETag-less server still succeeds", async () => {
    const fixture = makeFixture({
      remoteETag: "",
      statETag: "",
      downloadBody: CONTENT_V1,
    });

    const result = await fixture.executor.run("manual");

    expect(result).toMatchObject({ success: true, errors: 0, deferred: 0, downloaded: 1 });
    expect(fixture.localStore.files.get("note.md")).toEqual(CONTENT_V1);
    expect(fixture.state.baseSnapshot).toMatchObject([{
      path: "note.md",
      eTag: "",
      hash: await sha256Hex(CONTENT_V1),
    }]);
    expect(fixture.warns.some((line) => line.includes("download version unproven")))
      .toBe(true);
  });

  it("a non-empty ETag drift is still the download race, not unknown", async () => {
    const fixture = makeFixture({
      remoteETag: "etag-v1",
      statETag: "etag-v2",
      downloadBody: CONTENT_V1,
    });

    const result = await fixture.executor.run("manual");

    expect(result).toMatchObject({ success: true, errors: 0, deferred: 1, downloaded: 0 });
    expect(result.resumableDeferredPaths).toEqual(["note.md"]);
    expect(fixture.localStore.files.has("note.md")).toBe(false);
    expect(fixture.state.baseSnapshot).toEqual([]);
    expect(fixture.warns.some((line) => line.includes("download deferred")))
      .toBe(true);
  });
});
