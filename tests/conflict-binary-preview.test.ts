import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  binaryPreviewKind,
  conflictPreviewTempName,
  conflictThumbnailTempName,
  isBinaryLikePath,
  shouldStackPreview,
} from "../src/ui/conflict-binary-preview";

describe("conflict binary preview", () => {
  it("routes common media extensions to a native element", () => {
    expect(binaryPreviewKind("photo.JPG")).toBe("image");
    expect(binaryPreviewKind("vector.svg")).toBe("image");
    expect(binaryPreviewKind("voice.m4a")).toBe("audio");
    expect(binaryPreviewKind("clip.mp4")).toBe("video");
    expect(binaryPreviewKind("archive.zip")).toBe("none");
    expect(binaryPreviewKind("README")).toBe("none");
  });

  it("keeps remote-only documents off the text download path", () => {
    expect(isBinaryLikePath("项目/报告.pdf")).toBe(true);
    expect(isBinaryLikePath("项目/方案.docx")).toBe(true);
    expect(isBinaryLikePath("项目/素材.zip")).toBe(true);
    expect(isBinaryLikePath("附件/照片.jpg")).toBe(true);
    expect(isBinaryLikePath("笔记/说明.md")).toBe(false);
    expect(isBinaryLikePath("代码/main.ts")).toBe(false);
  });

  it("stacks two previews when a column would lose readable width or height", () => {
    // Phone content width: 156px per column, below the 180px floor.
    expect(shouldStackPreview(324, 4, [0.46, 0.46])).toBe(true);
    expect(shouldStackPreview(324, 4, [1.33, 1.33])).toBe(true);
    // Desktop: 251px columns and tall enough for both normal aspects.
    expect(shouldStackPreview(506, 4, [0.46, 1.33])).toBe(false);
    // A panoramic pair becomes too short at half width.
    expect(shouldStackPreview(506, 4, [4, 4])).toBe(true);
  });

  it("builds a safe temp name that keeps the extension for the OS app", () => {
    expect(conflictPreviewTempName("附件/a:b?.png", "云端"))
      .toBe("a_b_ (云端).png");
    expect(conflictPreviewTempName("notes/plan", "cloud"))
      .toBe("plan (cloud)");
  });

  it("names the thumbnail by its rendered image type, not the original extension", () => {
    expect(conflictThumbnailTempName("附件/photo.jpg", "image/png"))
      .toBe("photo (cloud-thumb).png");
    expect(conflictThumbnailTempName("项目/季度报告.pdf", "image/jpeg"))
      .toBe("季度报告 (cloud-thumb).jpg");
  });

  it("wires the on-demand cloud thumbnail into binary conflicts", () => {
    const modal = readFileSync("src/ui/conflict-detail-modal.ts", "utf8");
    const preview = readFileSync("src/ui/conflict-binary-preview.ts", "utf8");
    const styles = readFileSync("styles.css", "utf8");
    const zh = readFileSync("src/i18n/zh-cn.ts", "utf8");
    const en = readFileSync("src/i18n/en.ts", "utf8");

    expect(modal).toContain("getDriveItemThumbnail(remote.driveId)");
    expect(modal).toContain("renderConflictPreview(args.body, {");
    expect(modal).toContain("binaryPreviewKind(this.item.path)");
    expect(modal).toContain("previewTempFiles");
    expect(preview).toContain("conflictThumbnailTempName");
    expect(styles).toContain(".easy-sync-binary-preview-grid.is-single");
    expect(styles).toContain(".easy-sync-binary-preview-grid.is-stacked");
    expect(styles).toMatch(
      /\.easy-sync-binary-preview-grid\s*\{[^}]*grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\);/s,
    );
    expect(styles).toMatch(
      /\.easy-sync-binary-preview-media\s*\{[^}]*width:\s*100%;/s,
    );
    expect(styles).toContain(
      "body.is-phone .easy-sync-conflict-detail .easy-sync-modal-footer",
    );
    expect(styles).toMatch(
      /body\.is-phone \.easy-sync-metadata-table:not\(\.easy-sync-comparison-path-table\):not\(\.easy-sync-bundle-overview\) td:first-child\s*\{[^}]*white-space:\s*nowrap;/s,
    );
    expect(zh).toContain('"conflictDetail.time": "时间"');
    expect(zh).toContain('"conflictDetail.size": "大小"');
    expect(en).toContain('"conflictDetail.time": "Time"');
    expect(en).toContain('"conflictDetail.size": "Size"');
    expect(zh).not.toContain('"conflictDetail.openLocal"');
    expect(en).not.toContain('"conflictDetail.openRemote"');
  });
});
