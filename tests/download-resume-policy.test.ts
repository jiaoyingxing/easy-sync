// W6 C3：桌面分块 Range 续传的分支判据（2026-11-29）。
//
// 只判三件事：非移动端、远端声明大小 ≥ 8 MiB、提供方实现了可续传方法。
// 手机继续走单流整包（2026-10-28 回退结论），小文件固定分块请求成本高于收益。
import { describe, expect, it } from "vitest";
import {
  DESKTOP_RESUMABLE_DOWNLOAD_MIN_BYTES,
  shouldUseDesktopResumableDownload,
} from "../src/sync/download-resume-policy";

const MIB = 1024 * 1024;

describe("shouldUseDesktopResumableDownload", () => {
  it("桌面 + 大文件 + 提供方有方法 → true", () => {
    expect(shouldUseDesktopResumableDownload({
      isMobileApp: false,
      size: 10 * MIB,
      hasResumableDownload: true,
    })).toBe(true);
  });

  it("移动 App 即使大文件也不走续传", () => {
    expect(shouldUseDesktopResumableDownload({
      isMobileApp: true,
      size: 100 * MIB,
      hasResumableDownload: true,
    })).toBe(false);
  });

  it("小于 8 MiB 走原整包路径", () => {
    expect(shouldUseDesktopResumableDownload({
      isMobileApp: false,
      size: DESKTOP_RESUMABLE_DOWNLOAD_MIN_BYTES - 1,
      hasResumableDownload: true,
    })).toBe(false);
  });

  it("提供方未实现可续传方法时退回原路径", () => {
    expect(shouldUseDesktopResumableDownload({
      isMobileApp: false,
      size: 10 * MIB,
      hasResumableDownload: false,
    })).toBe(false);
  });

  it("8 MiB 边界包含在内", () => {
    expect(DESKTOP_RESUMABLE_DOWNLOAD_MIN_BYTES).toBe(8 * MIB);
    expect(shouldUseDesktopResumableDownload({
      isMobileApp: false,
      size: DESKTOP_RESUMABLE_DOWNLOAD_MIN_BYTES,
      hasResumableDownload: true,
    })).toBe(true);
    expect(shouldUseDesktopResumableDownload({
      isMobileApp: false,
      size: DESKTOP_RESUMABLE_DOWNLOAD_MIN_BYTES - 1,
      hasResumableDownload: true,
    })).toBe(false);
  });

  it("大小未知（0）不续传", () => {
    expect(shouldUseDesktopResumableDownload({
      isMobileApp: false,
      size: 0,
      hasResumableDownload: true,
    })).toBe(false);
  });
});
