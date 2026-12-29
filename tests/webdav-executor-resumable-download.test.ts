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
const SIDECAR_PATH = `${EXPECTED_TEMP_PATH}.resume.json`;

function resumeSidecarBytes(): ArrayBuffer {
  const encoded = new TextEncoder().encode(JSON.stringify({
    eTag: "big-etag",
    remoteSize: BIG_BYTES,
    received: BIG_BYTES,
  }));
  return encoded.buffer.slice(
    encoded.byteOffset,
    encoded.byteOffset + encoded.byteLength,
  ) as ArrayBuffer;
}

const DESKTOP_FACTS: HostPlatformFacts = {
  isDesktopApp: true,
  isMobileApp: false,
  isIosApp: false,
  isAndroidApp: false,
  isDesktop: true,
  isMobile: false,
  isTablet: false,
};

const MOBILE_APP_FACTS: HostPlatformFacts = {
  isDesktopApp: false,
  isMobileApp: true,
  isIosApp: false,
  isAndroidApp: true,
  isDesktop: false,
  isMobile: true,
  isTablet: false,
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
  shouldContinue?: (() => boolean) | undefined,
) => Promise<{ size: number; hash: string }>;

interface RouteHarness {
  readonly adapter: DataAdapter;
  readonly resumable: ReturnType<typeof vi.fn<ResumableImpl>>;
  readonly downloadFile: ReturnType<typeof vi.fn>;
  readonly downloadFileToPath: ReturnType<typeof vi.fn>;
  readonly cleanupResumeSidecar: ReturnType<typeof vi.fn>;
  readonly files: Map<string, ArrayBuffer>;
  readonly sha: string;
  run(): ReturnType<SyncExecutor["run"]>;
}

async function createRouteHarness(options: {
  size: number;
  platform: HostPlatformFacts;
  /** 续传方法实现；缺省＝一次写满成功（模拟 provider 内部块循环已完成）。 */
  resumableImpl?: ResumableImpl;
  /** 移动端单流实现；缺省＝一次写满成功并返回正确哈希。 */
  downloadToPathImpl?: ResumableImpl;
  /** 续传方法正常返回后、执行器后验校验/二次守卫前调用。 */
  onResumableReturned?: () => Promise<void> | void;
  /** 第二次本地守卫读完后、提交门之前调用（模拟守卫与提交之间的竞态）。 */
  afterSecondLocalGuard?: () => Promise<void> | void;
  /** 续传方法返回后立即取消本轮（模拟下载完整成功后的取消）。 */
  cancelAfterResumable?: boolean;
  /** 成功落位后的侧车清理抛错（验证不把已成功落位改判失败）。 */
  cleanupFails?: boolean;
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
    expectedSha256?: string,
    onProgress?: (downloaded: number, total: number) => void,
  ) => {
    if (options.downloadToPathImpl) {
      return await options.downloadToPathImpl(
        _vaultName,
        _filePath,
        localPath,
        adapter,
        _downloadUrl,
        _driveItemId,
        size,
        expectedSha256,
        onProgress,
      );
    }
    onProgress?.(0, size);
    await adapter.writeBinary(localPath, content.slice(0));
    onProgress?.(size, size);
    return { size, hash: sha };
  });
  let executor!: SyncExecutor;
  let resumableSucceeded = false;
  let secondGuardRead = false;
  const resumable = vi.fn<ResumableImpl>(async (...args) => {
    const result = await (options.resumableImpl ?? (async (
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
      await adapter.writeBinary(`${localPath}.resume.json`, resumeSidecarBytes());
      onProgress?.(size, size);
      return { size, hash: sha };
    }))(...args);
    resumableSucceeded = true;
    await options.onResumableReturned?.();
    if (options.cancelAfterResumable) executor.cancel();
    return result;
  });

  const provider = makeMockOneDrive({
    downloadFile,
    downloadFileToPath,
    downloadFileResumableToPath: resumable,
  });
  const cleanupResumeSidecar = vi.fn(
    async (localPath: string, adapter: DataAdapter) => {
      if (options.cleanupFails) throw new Error("resume sidecar cleanup failed");
      await adapter.remove(`${localPath}.resume.json`);
    },
  );
  const resumableSurface = (provider as unknown as {
    resumableDownload?: { cleanupResumeSidecar?: typeof cleanupResumeSidecar };
  }).resumableDownload;
  if (resumableSurface) resumableSurface.cleanupResumeSidecar = cleanupResumeSidecar;

  executor = new SyncExecutor(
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
      inspectFile: async (path: string) => {
        const inspected = await localStore.inspectFile(path);
        // 后验校验不读本机；下载完成后第一次 inspect 就是第二次本地守卫。
        if (resumableSucceeded && !secondGuardRead && path === REMOTE_PATH) {
          secondGuardRead = true;
          await options.afterSecondLocalGuard?.();
        }
        return inspected;
      },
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
    cleanupResumeSidecar,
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
    expect(harness.files.has(SIDECAR_PATH)).toBe(false);
    expect(harness.cleanupResumeSidecar).toHaveBeenCalledTimes(1);
    expect(harness.cleanupResumeSidecar).toHaveBeenCalledWith(EXPECTED_TEMP_PATH, harness.adapter);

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
        await adapter.writeBinary(`${localPath}.resume.json`, resumeSidecarBytes());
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
    expect(harness.files.has(SIDECAR_PATH)).toBe(true);
    expect(harness.cleanupResumeSidecar).not.toHaveBeenCalled();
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
    expect(harness.cleanupResumeSidecar).not.toHaveBeenCalled();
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
    expect(harness.cleanupResumeSidecar).not.toHaveBeenCalled();
    expect(result.downloaded).toBe(1);
    expect(result.errors).toBe(0);
    const landed = harness.files.get(REMOTE_PATH);
    expect(landed?.byteLength).toBe(BIG_BYTES);
    expect(await sha256Hex(landed as ArrayBuffer)).toBe(harness.sha);
  });

  it("续传 provider 已完整返回、后验哈希校验失败：完整 .part 保留，不落目标", async () => {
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
        const whole = new Uint8Array(size).fill(0x61).buffer as ArrayBuffer;
        await adapter.writeBinary(localPath, whole);
        await adapter.writeBinary(`${localPath}.resume.json`, resumeSidecarBytes());
        // provider 已把整份字节写进 .part，但自报哈希与远端元数据不符。
        return { size, hash: "0".repeat(64) };
      },
    });

    const result = await harness.run();

    expect(result.downloaded).toBe(0);
    expect(result.errors).toBeGreaterThanOrEqual(1);
    expect(harness.files.has(REMOTE_PATH)).toBe(false);
    const part = harness.files.get(EXPECTED_TEMP_PATH);
    expect(part?.byteLength).toBe(BIG_BYTES);
    expect(await sha256Hex(part as ArrayBuffer)).toBe(harness.sha);
    expect(harness.files.has(SIDECAR_PATH)).toBe(true);
    expect(harness.cleanupResumeSidecar).not.toHaveBeenCalled();
  });

  it("续传完整成功后二次本地守卫发现本机改动：转冲突并保留完整 .part", async () => {
    let harness!: RouteHarness;
    harness = await createRouteHarness({
      size: BIG_BYTES,
      platform: DESKTOP_FACTS,
      onResumableReturned: async () => {
        await harness.adapter.writeBinary(
          REMOTE_PATH,
          new Uint8Array(1024).fill(0x62).buffer as ArrayBuffer,
        );
      },
    });

    const result = await harness.run();

    expect(result.downloaded).toBe(0);
    expect(result.conflicts).toBeGreaterThanOrEqual(1);
    expect(harness.files.get(REMOTE_PATH)?.byteLength).toBe(1024);
    const part = harness.files.get(EXPECTED_TEMP_PATH);
    expect(part?.byteLength).toBe(BIG_BYTES);
    expect(await sha256Hex(part as ArrayBuffer)).toBe(harness.sha);
    expect(harness.files.has(SIDECAR_PATH)).toBe(true);
    expect(harness.cleanupResumeSidecar).not.toHaveBeenCalled();
  });

  it("续传完整成功、二次守卫通过后在提交门前本机变化：保留 .part 并转冲突", async () => {
    let harness!: RouteHarness;
    harness = await createRouteHarness({
      size: BIG_BYTES,
      platform: DESKTOP_FACTS,
      afterSecondLocalGuard: async () => {
        await harness.adapter.writeBinary(
          REMOTE_PATH,
          new Uint8Array(1024).fill(0x62).buffer as ArrayBuffer,
        );
      },
    });

    const result = await harness.run();

    // 第二次守卫读到 missing 之后本机文件才出现：提交门前提校验失败，
    // 不能因此删掉已完整下载的 `.part`。
    expect(result.downloaded).toBe(0);
    expect(result.conflicts).toBeGreaterThanOrEqual(1);
    expect(harness.files.get(REMOTE_PATH)?.byteLength).toBe(1024);
    const part = harness.files.get(EXPECTED_TEMP_PATH);
    expect(part?.byteLength).toBe(BIG_BYTES);
    expect(await sha256Hex(part as ArrayBuffer)).toBe(harness.sha);
    expect(harness.files.has(SIDECAR_PATH)).toBe(true);
    expect(harness.cleanupResumeSidecar).not.toHaveBeenCalled();
  });

  it("续传完整成功后被取消：保留完整 .part 供下一轮使用", async () => {
    const harness = await createRouteHarness({
      size: BIG_BYTES,
      platform: DESKTOP_FACTS,
      cancelAfterResumable: true,
    });

    const result = await harness.run();

    expect(result.downloaded).toBe(0);
    expect(harness.files.has(REMOTE_PATH)).toBe(false);
    const part = harness.files.get(EXPECTED_TEMP_PATH);
    expect(part?.byteLength).toBe(BIG_BYTES);
    expect(await sha256Hex(part as ArrayBuffer)).toBe(harness.sha);
    expect(harness.files.has(SIDECAR_PATH)).toBe(true);
    expect(harness.cleanupResumeSidecar).not.toHaveBeenCalled();
  });

  it("续传完整成功后本机已等于远端内容：二次守卫成功收口，不留下无主 .part", async () => {
    let harness!: RouteHarness;
    harness = await createRouteHarness({
      size: BIG_BYTES,
      platform: DESKTOP_FACTS,
      onResumableReturned: async () => {
        await harness.adapter.writeBinary(
          REMOTE_PATH,
          new Uint8Array(BIG_BYTES).fill(0x61).buffer as ArrayBuffer,
        );
      },
    });

    const result = await harness.run();

    expect(result.conflicts).toBe(0);
    expect(result.errors).toBe(0);
    expect(harness.files.get(REMOTE_PATH)?.byteLength).toBe(BIG_BYTES);
    expect(await sha256Hex(harness.files.get(REMOTE_PATH) as ArrayBuffer)).toBe(harness.sha);
    expect(harness.files.has(EXPECTED_TEMP_PATH)).toBe(false);
    expect(harness.files.has(SIDECAR_PATH)).toBe(false);
    expect(harness.cleanupResumeSidecar).toHaveBeenCalledTimes(1);
  });

  it("成功提交后侧车清理失败不把本轮成功改判失败；陈旧侧车留给下次 provider 清理", async () => {
    const harness = await createRouteHarness({
      size: BIG_BYTES,
      platform: DESKTOP_FACTS,
      cleanupFails: true,
    });

    const result = await harness.run();

    expect(result.success).toBe(true);
    expect(result.downloaded).toBe(1);
    expect(result.errors).toBe(0);
    expect(harness.cleanupResumeSidecar).toHaveBeenCalledTimes(1);
    expect(harness.files.get(REMOTE_PATH)?.byteLength).toBe(BIG_BYTES);
    // 清理抛错只记诊断（本夹具无 diag）：落位完成、侧车留在盘上，不阻塞本轮。
    expect(harness.files.has(SIDECAR_PATH)).toBe(true);
  });

  it("移动端单流校验失败仍清理临时文件：.part 保留不外溢到非续传路径", async () => {
    const harness = await createRouteHarness({
      size: BIG_BYTES,
      platform: MOBILE_APP_FACTS,
      downloadToPathImpl: async (
        _vaultName,
        _filePath,
        localPath,
        adapter,
        _downloadUrl,
        _driveItemId,
        size = 0,
      ) => {
        await adapter.writeBinary(
          localPath,
          new Uint8Array(size).fill(0x61).buffer as ArrayBuffer,
        );
        return { size, hash: "0".repeat(64) };
      },
    });

    const result = await harness.run();

    expect(result.downloaded).toBe(0);
    expect(result.errors).toBeGreaterThanOrEqual(1);
    expect(harness.files.has(REMOTE_PATH)).toBe(false);
    expect(harness.files.has(EXPECTED_TEMP_PATH)).toBe(false);
    expect(harness.cleanupResumeSidecar).not.toHaveBeenCalled();
  });
});
