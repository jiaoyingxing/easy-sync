/**
 * W6 C3：桌面 WebDAV 分块 Range 下载的分支选择（2026-11-29）。
 *
 * 执行器的下载路由只在这里判一次：非移动端、远端声明大小 ≥ 8 MiB、且
 * 提供方实现了 `downloadFileResumableToPath` 时走 `.part` 续传分支；其余
 * 情形保持原整包／移动端单流路径。纯函数，无 I/O、无副作用。
 */

/** 桌面续传分支的最小文件大小：小文件的固定分块请求成本高于整包收益。 */
export const DESKTOP_RESUMABLE_DOWNLOAD_MIN_BYTES = 8 * 1024 * 1024;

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
