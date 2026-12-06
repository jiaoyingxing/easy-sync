/**
 * 已释放文件没有本机字节，指向它的链接全部退化为「未解析链接」。
 * 只读 `resolvedLinks` 的旧实现因此永远数到 0；这里钉住两类索引合并后的口径，
 * 以及宿主自己的链接解析规则（按文件名查找、无扩展名只补 `.md`）。
 */
import { describe, expect, it } from "vitest";
import { countReferencesToMissingPath } from "../src/sync/cloud-only-references";

function countFor(
  target: string,
  unresolved: Record<string, Record<string, number>> = {},
  resolved: Record<string, Record<string, number>> = {},
): number | undefined {
  return countReferencesToMissingPath(
    { resolvedLinks: resolved, unresolvedLinks: unresolved },
    target,
  );
}

const target = "attachments/report.pdf";

describe("cloud-only reference counting", () => {
  it("reports unknown when either link index is missing", () => {
    expect(countReferencesToMissingPath(undefined, target)).toBeUndefined();
    expect(countReferencesToMissingPath(
      { resolvedLinks: {} },
      target,
    )).toBeUndefined();
    expect(countReferencesToMissingPath(
      { unresolvedLinks: {} },
      target,
    )).toBeUndefined();
  });

  it("counts a released attachment through its unresolved bare name", () => {
    // The released file is gone, so this link cannot be in resolvedLinks.
    expect(countFor(target, { "notes/a.md": { "report.pdf": 1 } })).toBe(1);
  });

  it("does not treat an extension-less link as a non-Markdown reference", () => {
    // Obsidian appends `.md` when the link has no extension; `[[report]]`
    // never resolves to `report.pdf`.
    expect(countFor(target, { "notes/a.md": { "report": 1 } })).toBe(0);
  });

  it("accepts the vault path and the source-relative path", () => {
    expect(countFor(target, { "notes/a.md": { [target]: 1 } })).toBe(1);
    expect(countFor(target, {
      "notes/a.md": { "../attachments/report.pdf": 1 },
    })).toBe(1);
  });

  it("accepts the host's path-suffix fallback but not a longer path", () => {
    expect(countFor("a/attachments/report.pdf", {
      "notes/a.md": { "attachments/report.pdf": 1 },
    })).toBe(1);
    expect(countFor(target, {
      "notes/a.md": { "x/attachments/report.pdf": 1 },
    })).toBe(0);
  });

  it("keeps a ./ path relative instead of falling back to the name", () => {
    expect(countFor("notes/report.pdf", {
      "notes/a.md": { "./report.pdf": 1 },
    })).toBe(1);
    expect(countFor(target, {
      "notes/a.md": { "./report.pdf": 1 },
    })).toBe(0);
  });

  it("matches markdown links without the .md extension", () => {
    expect(countFor("notes/a.md", { "other/b.md": { "a": 1 } })).toBe(1);
  });

  it("strips aliases and heading/block subpaths", () => {
    expect(countFor(target, {
      "notes/a.md": { "report.pdf#page=2|report": 1 },
    })).toBe(1);
  });

  it("counts each note once even when it links the file repeatedly", () => {
    expect(countFor(target, {
      "notes/a.md": { "report.pdf": 2, [target]: 1 },
      "notes/b.md": { "../attachments/report.pdf": 1 },
    })).toBe(2);
  });

  it("keeps resolved links working for a file that is back on disk", () => {
    expect(countFor(target, {}, { "notes/a.md": { [target]: 1 } })).toBe(1);
  });

  it("does not count a similarly named or differently located file", () => {
    expect(countFor(target, {
      "notes/a.md": { "report2.pdf": 1 },
      "notes/b.md": { "other/report.pdf": 1 },
    })).toBe(0);
  });

  it("ignores links whose source is the released path itself", () => {
    expect(countFor(target, { [target]: { "report.pdf": 1 } })).toBe(0);
  });
});
