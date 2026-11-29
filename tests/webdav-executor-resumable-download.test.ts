// W6 C3：下载路由（2026-11-29）。
//
// 钉住执行器 `executeDownloadItem` 的第三条分支：桌面 + 远程 ≥ 8 MiB +
// 提供方实现 `downloadFileResumableToPath` 时，下载走 `.part` 续传
// （临时路径是既有 `getDownloadTempPath` 形状）；小文件、移动端仍走原路径，
// 且网络失败留下的 `.part` 不被删除（下一轮可续）。
//
// 用 mock 提供方 + 内存本地库直接构造执行器：本轮只验证路由与提交门，
// Range／侧车协议本身由 provider 用例覆盖。
import { describe, expect, it, vi } from "vitest";
import type { DataAdapter } from "obsidian";
import { sha256Hex } from "../src/crypto";
import {
  getEasySyncPaths,
  type HostPlatformFacts,
} from "../src/obsidian-compat";
import { SyncExecutor } from "../src/sync/sync-executor";
import type { LocalScanner } from "../src/sync/local-scanner";
import type { RemoteFileEntry } from "../src/sync/types";
import {
  TEST_SYNC_SCOPE,
  makeActiveV2State,
  makeDownloadLocalStore,
  makeMockOneDrive,
} from "./helpers/sync-safety-harness";

const MIB = 1024 * 1024;
/** > 8 MiB：下载窗口不预取（`ADAPTIVE_DOWNLOAD_MAX_BYTES` = 8 MiB），逐项执行。 */
const BIG_BYTES = 9 * MIB;
const SMALL_BYTES = 1 * MIB;
const REMOTE_PATH = "big.bin";
const PATHS = getEasySyncPaths({ configDir: ".obsidian" });
const EXPECTED_TEMP_PATH = `${PATHS.tmpDir}/downloads/${REMOTE_PATH}.part`;

const DESKTOP_FACTS: HostPlatformFacts = {
  isDesktopApp: true,
  isMobileApp: false,
  isIosApp: false,
  isAndroidApp: false,
  isDesktop: true,
  isMobile: false,
};

const MOBILE_APP_FACTS: HostPlatformFacts = {
  isDesktopApp: false,
  isMobileApp: true,
  isIosApp: false,
  isAndroidApp: true,
  isDesktop: false,
  isMobile: true,
};

type ResumableImpl = (
  vaultName: string,
  filePath: string,
  localPath: string,
  adapter: DataAdapter,
  downloadUrl: string | undefined,
  driveItemId: string | undefined,
  fileSize: number,
  expectedSha256: string | undefined,
  onProgress: ((downloaded: number, total: number) => void) | undefined,
  shouldContinue: (() => boolean) | undefined,
) => Promise<{ size: number; hash: string }>;

interface RouteHarness {
  readonly adapter: DataAdapter;
  readonly resumable: ReturnType<typeof vi.fn<ResumableImpl>>;
  readonly downloadFile: ReturnType<typeof vi.fn>;
  readonly downloadFileToPath: ReturnType<typeof vi.fn>;
  readonly files: Map<string, ArrayBuffer>;
  readonly sha: string;
  run(): ReturnType<SyncExecutor["run"]>;
}

async function createRouteHarness(options: {
  size: number;
  platform: HostPlatformFacts;
  /** 续传方法实现；缺省＝一次写满成功（模拟 provider 内部块循环已完成）。 */
  resumableImpl?: ResumableImpl;
}): Promise<RouteHarness> {
  const content = new Uint8Array(options.size).fill(0x61).buffer as ArrayBuffer;
  const sha = await sha256Hex(content);
  const remote: RemoteFileEntry = {
    path: REMOTE_PATH,
    driveId: "big-id",
    parentId: TEST_SYNC_SCOPE.filesRootId,
    size: options.size,
    mtime: 1,
    eTag: "big-etag",
    cTag: "big-ctag",
    sha256Hash: sha,
  };
  const localStore = makeDownloadLocalStore();
  const state = makeActiveV2State([remote], []);

  const downloadFile = vi.fn(async (
    _vaultName: string,
    _filePath: string,
    _downloadUrl?: string,
    _driveItemId?: string,
    size = 0,
    onProgress?: (downloaded: number, total: number) => void,
  ) => {
    onProgress?.(0, size);
    onProgress?.(size, size);
    return content.slice(0);
  });
  const downloadFileToPath = vi.fn(async (
    _vaultName: string,
    _filePath: string,
    localPath: string,
    adapter: DataAdapter,
    _downloadUrl?: string,
    _driveItemId?: string,
    size = 0,
    _expectedSha256?: string,
    onProgress?: (downloaded: number, total: number) => void,
  ) => {
    onProgress?.(0, size);
    await adapter.writeBinary(localPath, content.slice(0));
    onProgress?.(size, size);
    return { size, hash: sha };
  });
  const resumable = vi.fn<ResumableImpl>(
    options.resumableImpl ?? (async (
      _vaultName,
      _filePath,
      localPath,
      adapter,
      _downloadUrl,
      _driveItemId,
      size,
      _expectedSha256,
      onProgress,
    ) => {
      onProgress?.(0, size);
      await adapter.writeBinary(localPath, content.slice(0));
      onProgress?.(size, size);
      return { size, hash: sha };
    }),
  );

  const provider = makeMockOneDrive({
    downloadFile,
    downloadFileToPath,
    downloadFileResumableToPath: resumable,
  });

  const executor = new SyncExecutor(
    provider,
    {
      vault: {
        adapter: localStore.adapter,
        configDir: ".obsidian",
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
      getMaxFileSize: vi.fn().mockReturnValue(500 * MIB),
    } as unknown as LocalScanner,
    state,
    "testVault",
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    options.platform,
  );

  return {
    adapter: localStore.adapter,
    resumable,
    downloadFile,
    downloadFileToPath,
    files: localStore.files,
    sha,
    run: () => executor.run("manual", {}),
  };
}

describe("桌面 WebDAV 续传下载的执行器路由（W6 C3）", () => {
  it("桌面 ≥ 8 MiB：走 downloadFileResumableToPath，临时路径是 .part 形状，文件最终落位", async () => {
    const harness = await createRouteHarness({
      size: BIG_BYTES,
      platform: DESKTOP_FACTS,
    });

    const result = await harness.run();

    expect(harness.resumable).toHaveBeenCalledTimes(1);
    const args = harness.resumable.mock.calls[0];
    expect(args[0]).toBe("testVault");
    expect(args[1]).toBe(REMOTE_PATH);
    expect(args[2]).toBe(EXPECTED_TEMP_PATH);
    expect(args[3]).toBe(harness.adapter);
    expect(args[6]).toBe(BIG_BYTES);
    expect(args[7]).toBe(harness.sha);
    expect(typeof args[8]).toBe("function");
    expect(typeof args[9]).toBe("function");
    // 桌面整包方法不再被调用；续传完成后临时文件由提交门消费掉。
    expect(harness.downloadFile).not.toHaveBeenCalled();
    expect(harness.files.has(EXPECTED_TEMP_PATH)).toBe(false);

    expect(result.downloaded).toBe(1);
    expect(result.errors).toBe(0);
    const landed = harness.files.get(REMOTE_PATH);
    expect(landed?.byteLength).toBe(BIG_BYTES);
    expect(await sha256Hex(landed as ArrayBuffer)).toBe(harness.sha);
  });

  it("续传网络失败：下载项失败，已写的 .part 保留（下一轮可续）", async () => {
    const harness = await createRouteHarness({
      size: BIG_BYTES,
      platform: DESKTOP_FACTS,
      resumableImpl: async (
        _vaultName,
        _filePath,
        localPath,
        adapter,
        _downloadUrl,
        _driveItemId,
        size = 0,
      ) => {
        // 半截前缀先落盘，再按网络失败抛出：`.part` 必须留在原地。
        await adapter.writeBinary(
          localPath,
          new Uint8Array(Math.floor(size / 2)).buffer,
        );
        throw new Error("network down");
      },
    });

    const result = await harness.run();

    expect(harness.resumable).toHaveBeenCalled();
    expect(result.downloaded).toBe(0);
    expect(result.errors).toBeGreaterThanOrEqual(1);
    expect(harness.files.has(REMOTE_PATH)).toBe(false);
    const part = harness.files.get(EXPECTED_TEMP_PATH);
    expect(part?.byteLength).toBe(Math.floor(BIG_BYTES / 2));
  });

  it("已有 .part 不被删除，原样交给续传方法（下一轮从已完成块继续）", async () => {
    let seenPartBytes: number | null = null;
    const harness = await createRouteHarness({
      size: BIG_BYTES,
      platform: DESKTOP_FACTS,
      resumableImpl: async (
        _vaultName,
        _filePath,
        localPath,
        adapter,
        _downloadUrl,
        _driveItemId,
        size = 0,
        _expectedSha256,
        onProgress,
      ) => {
        // 执行器不许删已有 `.part`：provider 看到的就是上一轮留下的前缀。
        const existing = await adapter.stat(localPath);
        seenPartBytes = existing?.size ?? null;
        const whole = new Uint8Array(size).fill(0x61).buffer as ArrayBuffer;
        await adapter.writeBinary(localPath, whole);
        onProgress?.(size, size);
        return { size, hash: await sha256Hex(whole) };
      },
    });
    await harness.adapter.writeBinary(
      EXPECTED_TEMP_PATH,
      new Uint8Array(4096).fill(0x62).buffer as ArrayBuffer,
    );

    const result = await harness.run();

    expect(seenPartBytes).toBe(4096);
    expect(result.downloaded).toBe(1);
    expect(result.errors).toBe(0);
    const landed = harness.files.get(REMOTE_PATH);
    expect(landed?.byteLength).toBe(BIG_BYTES);
    expect(await sha256Hex(landed as ArrayBuffer)).toBe(harness.sha);
  });

  it("桌面 < 8 MiB：续传方法不被调用，仍走原整包路径", async () => {
    const harness = await createRouteHarness({
      size: SMALL_BYTES,
      platform: DESKTOP_FACTS,
    });

    const result = await harness.run();

    expect(harness.resumable).not.toHaveBeenCalled();
    expect(harness.downloadFile).toHaveBeenCalled();
    expect(result.downloaded).toBe(1);
    expect(result.errors).toBe(0);
    const landed = harness.files.get(REMOTE_PATH);
    expect(landed?.byteLength).toBe(SMALL_BYTES);
    expect(await sha256Hex(landed as ArrayBuffer)).toBe(harness.sha);
  });

  it("移动 App + 大文件：续传方法不被调用，仍是单流 downloadFileToPath", async () => {
    const harness = await createRouteHarness({
      size: BIG_BYTES,
      platform: MOBILE_APP_FACTS,
    });

    const result = await harness.run();

    expect(harness.resumable).not.toHaveBeenCalled();
    expect(harness.downloadFileToPath).toHaveBeenCalled();
    expect(result.downloaded).toBe(1);
    expect(result.errors).toBe(0);
    const landed = harness.files.get(REMOTE_PATH);
    expect(landed?.byteLength).toBe(BIG_BYTES);
    expect(await sha256Hex(landed as ArrayBuffer)).toBe(harness.sha);
  });
});
