/**
 * W6 C3：桌面 WebDAV 分块 Range 下载的分支选择（2026-11-29）。
 *
 * 执行器的下载路由只在这里判一次：非移动端、远端声明大小 ≥ 8 MiB、且
 * 提供方实现了 `downloadFileResumableToPath` 时走 `.part` 续传分支；其余
 * 情形保持原整包／移动端单流路径。成功收口后的续传侧车清理也归这里：
 * provider 成功返回时保留 `.part` 与侧车，执行器真正落位后再调用 cleanup；
 * 清理失败只回报警告，不得把已成功的落位改判失败。
 */

import type { DataAdapter } from "obsidian";
import type { DiagnosticLogger } from "./diagnostic-logger";
import type { ProviderResumableDownloadGroup } from "./sync-provider";
import { stableHash64 } from "./sync-idle-observation";

/** 桌面续传分支的最小文件大小：小文件的固定分块请求成本高于整包收益。 */
export const DESKTOP_RESUMABLE_DOWNLOAD_MIN_BYTES = 8 * 1024 * 1024;

/**
 * 下载暂存文件沿用 `<tmpDir>/downloads/<vault path>.part` 时，路径各段必须
 * 给调用方追加的最长后缀留出余量。当前最长为 `.part.receipt-ready`（19 字节），
 * 因此单段原路径不得超过 255 - 19 = 236 个 UTF-8 字节；超过时改用扁平的
 * 稳定哈希短名，避免 Android/iOS 等按字节限制文件名的文件系统在临时文件上
 * 先失败，也避免原名在 236–255 字节之间时目标本身可写而暂存件不可写。
 */
export const DOWNLOAD_TEMP_SEGMENT_SAFE_BYTES = 255 - 19;

/**
 * Pure path rule for the download temp carrier. Ordinary names keep the
 * historical path (and therefore its resume/cleanup compatibility); any path
 * with a long segment falls back to a flat deterministic short name under
 * `downloads/`. Hash collisions are only an availability concern: every
 * download still verifies the bytes and hash before commit, so they can never
 * authorise a wrong write.
 */
export function downloadTempPathForVaultFile(
  tmpDir: string,
  filePath: string,
): string {
  const encoder = new TextEncoder();
  const fitsLegacyPath = filePath.split("/").every(
    (segment) => encoder.encode(segment).byteLength
      <= DOWNLOAD_TEMP_SEGMENT_SAFE_BYTES,
  );
  // `stableHash64` may render negative lanes with a leading `-`; keep that
  // sign information in a filename-safe token (both signs of a lane can
  // otherwise collapse to the same digits).
  const base = fitsLegacyPath
    ? filePath
    : stableHash64(filePath).replace(/-/g, "x");
  return `${tmpDir}/downloads/${base}.part`;
}

export function shouldUseDesktopResumableDownload(input: {
  /** 宿主是 Capacitor 移动 App；手机继续走单流整包（2026-10-28 回退结论）。 */
  readonly isMobileApp: boolean;
  /** 远端声明大小；未知大小（0）不走续传。 */
  readonly size: number;
  /** 提供方是否实现了可续传下载方法（能力探测，typeof 守卫）。 */
  readonly hasResumableDownload: boolean;
}): boolean {
  return !input.isMobileApp
    && input.size >= DESKTOP_RESUMABLE_DOWNLOAD_MIN_BYTES
    && input.hasResumableDownload;
}

/**
 * 执行器成功收口后调用：provider 成功返回时保留的 `.part` 已由提交门消费／
 * 清理，这里补删续传侧车。清理失败只回报警告，不把已成功的落位改判失败；
 * 陈旧侧车下次会被 provider 的 reset 路径清掉。
 */
export async function cleanupResumableSidecarAfterSuccess(input: {
  readonly group: Pick<ProviderResumableDownloadGroup, "cleanupResumeSidecar"> | undefined;
  readonly localPath: string | null;
  readonly adapter: DataAdapter;
  readonly diag?: DiagnosticLogger;
}): Promise<void> {
  const cleanup = input.group?.cleanupResumeSidecar;
  if (!cleanup || !input.localPath) return;
  try {
    await cleanup.call(input.group, input.localPath, input.adapter);
  } catch (error) {
    input.diag?.warn(
      "execute",
      `resumable sidecar cleanup failed — ${input.localPath}`,
      error,
    );
  }
}
