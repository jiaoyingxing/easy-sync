import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  FeedbackImageError,
  formatFeedbackBytes,
  inferFeedbackImageMime,
  isSupportedFeedbackImageMime,
  prepareFeedbackImage,
} from "../src/feedback/feedback-images";

describe("feedback images", () => {
  it("infers image type from File.type with extension fallback", () => {
    expect(inferFeedbackImageMime({ name: "a.png", type: "image/png" })).toBe("image/png");
    expect(inferFeedbackImageMime({ name: "a.jpg", type: "" })).toBe("image/jpeg");
    expect(inferFeedbackImageMime({ name: "a.webp", type: "" })).toBe("image/webp");
    expect(inferFeedbackImageMime({ name: "a.txt", type: "" })).toBe("");
  });

  it("accepts only png/jpeg/webp", () => {
    expect(isSupportedFeedbackImageMime("image/png")).toBe(true);
    expect(isSupportedFeedbackImageMime("image/jpeg")).toBe(true);
    expect(isSupportedFeedbackImageMime("image/webp")).toBe(true);
    expect(isSupportedFeedbackImageMime("image/gif")).toBe(false);
  });

  it("formats byte sizes for screenshot chips", () => {
    expect(formatFeedbackBytes(512)).toBe("512 B");
    expect(formatFeedbackBytes(1536)).toBe("2 KB");
    expect(formatFeedbackBytes(1.5 * 1024 * 1024)).toBe("1.5 MB");
  });

  it("keeps a small image byte-for-byte", async () => {
    const file = new File([new Uint8Array([1, 2, 3, 4])], "shot.png", { type: "image/png" });
    const prepared = await prepareFeedbackImage(file);
    expect(prepared.name).toBe("shot.png");
    expect(prepared.mime).toBe("image/png");
    expect(Array.from(prepared.bytes)).toEqual([1, 2, 3, 4]);
  });

  it("rejects unsupported image types with a typed error", async () => {
    const file = new File([new Uint8Array([1])], "anim.gif", { type: "image/gif" });
    await expect(prepareFeedbackImage(file)).rejects.toSatisfy((error: unknown) =>
      error instanceof FeedbackImageError && error.kind === "unsupported");
  });

  it("creates the compression canvas through Obsidian's createEl helper", () => {
    // 商店审核 SOURCE CODE Warning（obsidianmd/prefer-create-el）：不能再走
    // activeDocument.createElement("canvas")。
    const source = readFileSync(
      new URL("../src/feedback/feedback-images.ts", import.meta.url),
      "utf8",
    );
    expect(source).toContain('createEl("canvas")');
    expect(source).not.toMatch(/createElement\s*\(\s*["']canvas["']/u);
  });
});
