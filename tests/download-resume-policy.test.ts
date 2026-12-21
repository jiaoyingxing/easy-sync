// W6 C3：桌面分块 Range 续传的分支判据（2026-11-29）。
//
// 只判三件事：非移动端、远端声明大小 ≥ 8 MiB、提供方实现了可续传方法。
// 手机继续走单流整包（2026-10-28 回退结论），小文件固定分块请求成本高于收益。
import { describe, expect, it } from "vitest";
import {
  DESKTOP_RESUMABLE_DOWNLOAD_MIN_BYTES,
  DOWNLOAD_TEMP_SEGMENT_SAFE_BYTES,
  downloadTempPathForVaultFile,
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

describe("downloadTempPathForVaultFile", () => {
  const tmpDir = "/vault/.easy-sync/tmp";
  const bytes = (value: string) => new TextEncoder().encode(value).byteLength;

  it("keeps the legacy path for ordinary vault paths", () => {
    expect(downloadTempPathForVaultFile(tmpDir, "Notes/note.md"))
      .toBe(`${tmpDir}/downloads/Notes/note.md.part`);
  });

  it("keeps the legacy path at the safe segment boundary", () => {
    const name = `${"a".repeat(DOWNLOAD_TEMP_SEGMENT_SAFE_BYTES - 3)}.md`;
    expect(bytes(name)).toBe(DOWNLOAD_TEMP_SEGMENT_SAFE_BYTES);
    expect(downloadTempPathForVaultFile(tmpDir, `Notes/${name}`))
      .toBe(`${tmpDir}/downloads/Notes/${name}.part`);
    const over = `${"a".repeat(DOWNLOAD_TEMP_SEGMENT_SAFE_BYTES - 2)}.md`;
    expect(downloadTempPathForVaultFile(tmpDir, `Notes/${over}`))
      .toMatch(/^\/vault\/\.easy-sync\/tmp\/downloads\/[0-9a-fx]{16,18}\.part$/);
  });

  it("uses a flat short hash when a segment plus temp suffixes would exceed 255 bytes", () => {
    const longestSuffix = ".receipt-ready";
    const name = `${"汉".repeat(78)}.md`; // 237 UTF-8 bytes
    expect(bytes(`${name}.part${longestSuffix}`)).toBeGreaterThan(255);
    const temp = downloadTempPathForVaultFile(tmpDir, `05 处理/${name}`);
    expect(temp).toMatch(/^\/vault\/\.easy-sync\/tmp\/downloads\/[0-9a-fx]{16,18}\.part$/);
    for (const suffix of ["", ".ready", ".receipt-ready", ".merge-ready", ".resume.json"]) {
      expect(bytes(`${temp.slice(tmpDir.length + 1)}${suffix}`.split("/").pop()!))
        .toBeLessThanOrEqual(255);
    }
    // Deterministic for the same source path, distinct for a different one.
    expect(downloadTempPathForVaultFile(tmpDir, `05 处理/${name}`)).toBe(temp);
    expect(downloadTempPathForVaultFile(tmpDir, `05 处理/${name}x`)).not.toBe(temp);
  });

  it("hashes when only an ancestor directory segment is too long", () => {
    const folder = "目".repeat(79); // 237 UTF-8 bytes
    const temp = downloadTempPathForVaultFile(tmpDir, `${folder}/note.md`);
    expect(temp).toMatch(/^\/vault\/\.easy-sync\/tmp\/downloads\/[0-9a-fx]{16,18}\.part$/);
    expect(temp).not.toContain(folder);
  });

  it("handles the reported 295-byte basename", () => {
    const name = "“侯王若能守之”,作为一方之主，就要好好地遵守自然 规律。至于如何遵守自然规律，读《道德经》读到现在，就是两 个字，叫作守虚。第一，要谦虚；第二，要没有自己的意见；第 三，不坚持任何事情，一切看着办。.md";
    expect(bytes(name)).toBe(295);
    const temp = downloadTempPathForVaultFile(tmpDir, `05 处理/${name}`);
    expect(temp).toMatch(/^\/vault\/\.easy-sync\/tmp\/downloads\/[0-9a-fx]{16,18}\.part$/);
  });
});
