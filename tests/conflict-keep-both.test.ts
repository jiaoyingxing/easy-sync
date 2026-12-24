/**
 * 冲突「同时保留」：本机留原路径，云端版本另存为同目录副本，随后按保留本机
 * 提交。验证下载/写副本/上传的顺序结果、撞名换名、已存在副本复用，以及删除类
 * 冲突不进入该动作。
 */
import { describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/crypto";
import { I18n } from "../src/i18n";
import { SyncExecutor } from "../src/sync/sync-executor";
import type { LocalScanner } from "../src/sync/local-scanner";
import type {
  LocalFileEntry,
  RemoteFileEntry,
  SyncPlanItem,
} from "../src/sync/types";
import { SyncActionType } from "../src/sync/types";
import {
  TEST_SYNC_SCOPE,
  makeActiveV2State,
  makeDownloadLocalStore,
  makeMockOneDrive,
  makeNoticeRecorder,
} from "./helpers/sync-safety-harness";

const PATH = "report.pdf";
const LOCAL_TEXT = "local-pdf-bytes";
const CLOUD_TEXT = "cloud-pdf-bytes-different";
const CLOUD_MTIME = new Date(2026, 11, 2, 15, 0).getTime();
const COPY = "report（冲突副本 2026-12-02 1500）.pdf";
const SECOND_COPY = "report（冲突副本 2026-12-02 1500 2）.pdf";

function bytes(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer;
}

function text(buffer: ArrayBuffer | undefined): string {
  return buffer ? new TextDecoder().decode(buffer) : "";
}

async function localEntry(
  path: string,
  content: ArrayBuffer,
): Promise<LocalFileEntry> {
  return {
    path,
    size: content.byteLength,
    mtime: new Date(2026, 11, 2, 14, 0).getTime(),
    hash: await sha256Hex(content),
    binary: true,
  };
}

async function remoteEntry(
  path: string,
  content: ArrayBuffer,
  includeSha256 = true,
): Promise<RemoteFileEntry> {
  return {
    path,
    driveId: `id:${path}`,
    parentId: TEST_SYNC_SCOPE.filesRootId,
    size: content.byteLength,
    mtime: CLOUD_MTIME,
    eTag: `etag:${path}`,
    cTag: `ctag:${path}`,
    ...(includeSha256 ? { sha256Hash: await sha256Hex(content) } : {}),
  };
}

async function makeFixture(options: {
  cloudBytes?: ArrayBuffer;
  downloadedBytes?: ArrayBuffer;
  localBytes?: ArrayBuffer;
  initialCopy?: ArrayBuffer;
  localConflict?: boolean;
  publishHash?: boolean;
} = {}) {
  const localBytes = options.localBytes ?? bytes(LOCAL_TEXT);
  const cloudBytes = options.cloudBytes ?? bytes(CLOUD_TEXT);
  const local = await localEntry(PATH, localBytes);
  const remote = await remoteEntry(
    PATH,
    cloudBytes,
    options.publishHash !== false,
  );
  const localStore = makeDownloadLocalStore();
  localStore.files.set(PATH, localBytes);
  if (options.initialCopy) localStore.files.set(COPY, options.initialCopy);

  const state = makeActiveV2State([], []);
  const conflict: SyncPlanItem = {
    type: SyncActionType.Conflict,
    path: PATH,
    ...(options.localConflict === false ? {} : { local }),
    remote,
    reason: "reason.bothSidesModified",
  };
  state.pendingConflicts.push(conflict);

  const notice = makeNoticeRecorder();
  const downloadFile = vi.fn(async () =>
    (options.downloadedBytes ?? cloudBytes).slice(0));
  const uploadFile = vi.fn(async () => ({
    id: "uploaded-id",
    eTag: "uploaded-etag",
    size: localBytes.byteLength,
  }));
  const getFileMetadata = vi.fn(async () => ({
    eTag: remote.eTag,
    cTag: remote.cTag,
    size: remote.size,
    ...(remote.sha256Hash ? { sha256Hash: remote.sha256Hash } : {}),
    downloadUrl: "https://download.example/report.pdf",
    driveId: remote.driveId,
    parentId: remote.parentId,
    mtime: remote.mtime,
  }));
  const oneDrive = makeMockOneDrive({
    downloadFile,
    uploadFile,
    getFileMetadata,
  });
  const scanner = {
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
  } as unknown as LocalScanner;
  const executor = new SyncExecutor(
    oneDrive,
    scanner,
    state,
    "testVault",
    new I18n("zh-cn"),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    notice.center,
  );
  return {
    executor,
    downloadFile,
    uploadFile,
    getFileMetadata,
    localStore,
    notice,
    localBytes,
    cloudBytes,
  };
}

describe("conflict keep both", () => {
  it("leaves the local file in place, saves the cloud version next to it, then keeps local", async () => {
    const fixture = await makeFixture();
    await fixture.executor.resolveConflictKeepBoth(PATH);

    expect(text(fixture.localStore.files.get(PATH))).toBe(LOCAL_TEXT);
    expect(text(fixture.localStore.files.get(COPY))).toBe(CLOUD_TEXT);
    expect(fixture.downloadFile).toHaveBeenCalledTimes(1);
    expect(fixture.uploadFile).toHaveBeenCalledTimes(1);
    const upload = fixture.uploadFile.mock.calls[0];
    expect(text(upload[2] as ArrayBuffer)).toBe(LOCAL_TEXT);
    expect(fixture.notice.messages.join("\n")).toContain("已同时保留两份");
    expect(fixture.notice.messages.join("\n")).toContain(COPY);
  });

  it("reuses a copy that already holds the same cloud bytes without downloading again", async () => {
    const fixture = await makeFixture({
      initialCopy: bytes(CLOUD_TEXT),
    });
    await fixture.executor.resolveConflictKeepBoth(PATH);

    expect(text(fixture.localStore.files.get(COPY))).toBe(CLOUD_TEXT);
    expect(fixture.downloadFile).not.toHaveBeenCalled();
    expect(fixture.uploadFile).toHaveBeenCalledTimes(1);
  });

  it("moves to the next numeric suffix when the first copy name is taken by other bytes", async () => {
    const fixture = await makeFixture({
      initialCopy: bytes("stale-copy"),
    });
    await fixture.executor.resolveConflictKeepBoth(PATH);

    expect(text(fixture.localStore.files.get(COPY))).toBe("stale-copy");
    expect(text(fixture.localStore.files.get(SECOND_COPY))).toBe(CLOUD_TEXT);
    expect(fixture.downloadFile).toHaveBeenCalledTimes(1);
    expect(fixture.uploadFile).toHaveBeenCalledTimes(1);
  });

  it("does nothing for a delete/modify conflict with no local file", async () => {
    const fixture = await makeFixture({ localConflict: false });
    await fixture.executor.resolveConflictKeepBoth(PATH);

    expect(fixture.downloadFile).not.toHaveBeenCalled();
    expect(fixture.uploadFile).not.toHaveBeenCalled();
    expect(fixture.localStore.files.has(COPY)).toBe(false);
  });

  it("downloads and verifies a provider with no content hash by version token and size", async () => {
    const fixture = await makeFixture({ publishHash: false });
    await fixture.executor.resolveConflictKeepBoth(PATH);

    expect(text(fixture.localStore.files.get(PATH))).toBe(LOCAL_TEXT);
    expect(text(fixture.localStore.files.get(COPY))).toBe(CLOUD_TEXT);
    expect(fixture.downloadFile).toHaveBeenCalledTimes(1);
    expect(fixture.uploadFile).toHaveBeenCalledTimes(1);
    // One metadata read for the reviewed-version guard, one for download
    // verification (provider has no published hash to compare).
    expect(fixture.getFileMetadata.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(fixture.notice.messages.join("\n")).toContain("已同时保留两份");
  });

  it("still rejects a no-hash download whose size does not match the reviewed version", async () => {
    const fixture = await makeFixture({
      publishHash: false,
      downloadedBytes: bytes("short"),
    });
    await fixture.executor.resolveConflictKeepBoth(PATH);

    expect(text(fixture.localStore.files.get(PATH))).toBe(LOCAL_TEXT);
    expect(fixture.localStore.files.has(COPY)).toBe(false);
    expect(fixture.downloadFile).toHaveBeenCalledTimes(1);
    expect(fixture.uploadFile).not.toHaveBeenCalled();
    expect(fixture.notice.messages.join("\n")).toContain("未能同时保留两份");
  });
});
