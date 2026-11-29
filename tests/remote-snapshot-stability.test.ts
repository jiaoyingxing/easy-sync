/**
 * 光标无关的完整快照稳定性比较（W4，2026-11-29）。
 *
 * OneDrive 用 delta 游标证明「取证期间远端树没变」；WebDAV 没有游标，只能
 * 用两次完整扫描的事实比较。本文件钉住比较口径：身份/父级/名称/类型/大小/
 * eTag 变化都算变化；只有时间戳变化不算（服务器可能无内容变化也 bump）；
 * 缺失事实与存在事实永不相等。
 */
import { describe, expect, it } from "vitest";
import type { DriveItem } from "../src/onedrive/types";
import { countChangedRemoteSnapshotItems } from "../src/sync/remote-snapshot-stability";

function file(
  id: string,
  overrides: Partial<DriveItem> = {},
): DriveItem {
  return {
    id,
    name: id.split("/").pop() ?? id,
    file: {},
    size: 3,
    parentReference: { id: "parent" },
    eTag: `"etag-${id}"`,
    ...overrides,
  };
}

function folder(id: string, overrides: Partial<DriveItem> = {}): DriveItem {
  return {
    id,
    name: id.split("/").pop() ?? id,
    folder: {},
    parentReference: { id: "parent" },
    ...overrides,
  };
}

describe("countChangedRemoteSnapshotItems", () => {
  it("identical snapshots (including duplicate ids) report zero changes", () => {
    const before = [file("a.md"), file("a.md"), folder("dir")];
    const after = [file("a.md"), folder("dir")];
    expect(countChangedRemoteSnapshotItems(before, after)).toBe(0);
  });

  it("counts content, size, rename, move, kind and added/removed items", () => {
    const before = [
      file("content.md", { eTag: '"v1"' }),
      file("size.md", { size: 3 }),
      file("renamed.md", { name: "old.md" }),
      file("moved.md", { parentReference: { id: "old-parent" } }),
      file("kind.md"),
      file("removed.md"),
      folder("kept-dir"),
    ];
    const after = [
      file("content.md", { eTag: '"v2"' }),
      file("size.md", { size: 4 }),
      file("renamed.md", { name: "new.md" }),
      file("moved.md", { parentReference: { id: "new-parent" } }),
      folder("kind.md"),
      file("added.md"),
      folder("kept-dir"),
    ];
    expect(countChangedRemoteSnapshotItems(before, after)).toBe(7);
  });

  it("ignores lastModifiedDateTime-only changes", () => {
    const before = [file("a.md", { lastModifiedDateTime: "2026-01-01T00:00:00Z" })];
    const after = [file("a.md", { lastModifiedDateTime: "2026-01-02T00:00:00Z" })];
    expect(countChangedRemoteSnapshotItems(before, after)).toBe(0);
  });

  it("treats a disappearing eTag as a change", () => {
    const before = [file("a.md")];
    const after = [file("a.md", { eTag: undefined })];
    expect(countChangedRemoteSnapshotItems(before, after)).toBe(1);
  });

  it("ignores deleted markers and non-file/non-folder entries", () => {
    const before = [file("a.md")];
    const after = [
      file("a.md"),
      { id: "gone.md", name: "gone.md", deleted: { state: "deleted" } },
      { id: "odd", name: "odd" },
    ];
    expect(countChangedRemoteSnapshotItems(before, after)).toBe(0);
  });
});
