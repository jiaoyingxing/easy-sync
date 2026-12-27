import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { StateManager } from "../src/sync/state-manager";
import {
  envelope,
  makeHarness,
  wideEnvelope,
} from "./helpers/state-manager-v2-harness";

function pluginDataWrites(harness: ReturnType<typeof makeHarness>): number {
  return (
    harness.plugin.updatePluginData as unknown as {
      mock: { calls: unknown[] };
    }
  ).mock.calls.length;
}

function widePaths(count: number): string[] {
  return Array.from(
    { length: count },
    (_, index) => `Notes/wide-${String(index).padStart(5, "0")}.md`,
  );
}

describe("local vault hint persistence", () => {
  it("coalesces a burst of file move hints into one plugin-data write", async () => {
    const files = 40;
    const harness = makeHarness({ committed: wideEnvelope(files) });
    const state = new StateManager(harness.plugin);
    await state.load();
    const paths = widePaths(files);
    const before = pluginDataWrites(harness);

    const recorded = await Promise.all(
      paths.map((path, index) =>
        state.recordLocalFileMoveHint(path, `Archive/wide-${index}.md`, 100 + index),
      ),
    );

    expect(recorded.every(Boolean)).toBe(true);
    expect(state.localFileMoveHints).toHaveLength(files);
    expect(new Set(state.localFileMoveHints.map((hint) => hint.toPath))).toEqual(
      new Set(paths.map((_, index) => `Archive/wide-${index}.md`)),
    );
    expect(pluginDataWrites(harness) - before).toBe(1);
  });

  it("coalesces folder rename and its descendant file events into one write", async () => {
    const harness = makeHarness({ committed: wideEnvelope(12) });
    const state = new StateManager(harness.plugin);
    await state.load();
    const before = pluginDataWrites(harness);

    // Obsidian emits rename for the folder and for every descendant file in
    // one host event burst.
    const recorded = await Promise.all([
      state.recordLocalFolderMoveHint("Notes", "Archive", 1),
      ...widePaths(12).map((path, index) =>
        state.recordLocalFileMoveHint(path, `Archive/wide-${index}.md`, 2 + index),
      ),
    ]);

    expect(recorded.every(Boolean)).toBe(true);
    expect(state.localFolderMoveHints).toEqual([
      expect.objectContaining({ remoteId: "folder-notes", fromPath: "Notes", toPath: "Archive" }),
    ]);
    expect(state.localFileMoveHints).toHaveLength(12);
    expect(pluginDataWrites(harness) - before).toBe(1);
  });

  it("chains same-burst renames of one file and still writes once", async () => {
    const harness = makeHarness({ committed: envelope() });
    const state = new StateManager(harness.plugin);
    await state.load();
    const before = pluginDataWrites(harness);

    const recorded = await Promise.all([
      state.recordLocalFileMoveHint("Notes/a.md", "Notes/renamed.md", 10),
      state.recordLocalFileMoveHint("Notes/renamed.md", "Notes/final.md", 11),
    ]);

    expect(recorded).toEqual([true, true]);
    expect(state.localFileMoveHints).toEqual([
      expect.objectContaining({
        remoteId: "file-a",
        fromPath: "Notes/a.md",
        toPath: "Notes/final.md",
      }),
    ]);
    expect(pluginDataWrites(harness) - before).toBe(1);
  });

  it("resolves unmatched paths without writing plugin data", async () => {
    const harness = makeHarness({ committed: envelope() });
    const state = new StateManager(harness.plugin);
    await state.load();
    const before = pluginDataWrites(harness);

    expect(await state.recordLocalFileMoveHint("Notes/missing.md", "Notes/x.md")).toBe(false);
    expect(await state.recordLocalFolderMoveHint("Missing", "Archive")).toBe(false);
    expect(await state.recordLocalFolderDeleteHint("Missing")).toBe(false);
    expect(pluginDataWrites(harness)).toBe(before);
  });

  it("keeps a queued hint ahead of a later state commit", async () => {
    const harness = makeHarness({ committed: envelope() });
    const state = new StateManager(harness.plugin);
    await state.load();

    const pending = state.recordLocalFileMoveHint("Notes/a.md", "Notes/renamed.md", 10);
    await state.retireLocalMoveHintsByRemoteIds(["file-a"]);
    expect(await pending).toBe(true);
    expect(state.localFileMoveHints).toEqual([]);
  });

  it("prefers a direct anchor over an unrelated chained hint", async () => {
    const committed = envelope();
    committed.anchors.byAnchorId["file:file-b"] = {
      ...committed.anchors.byAnchorId["file:file-a"],
      anchorId: "file:file-b",
      remoteId: "file-b",
      lastPath: "Notes/b.md",
      remoteETag: "etag-b",
    };
    const harness = makeHarness({ committed });
    const state = new StateManager(harness.plugin);
    await state.load();

    expect(await state.recordLocalFileMoveHint("Notes/a.md", "Notes/b.md", 10)).toBe(true);
    expect(await state.recordLocalFileMoveHint("Notes/b.md", "Notes/c.md", 11)).toBe(true);

    expect(state.localFileMoveHints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ remoteId: "file-a", fromPath: "Notes/a.md", toPath: "Notes/b.md" }),
        expect.objectContaining({ remoteId: "file-b", fromPath: "Notes/b.md", toPath: "Notes/c.md" }),
      ]),
    );
  });

  it("rejects a failed hint write without changing stored hints, then accepts a retry", async () => {
    const harness = makeHarness({ committed: envelope() });
    const state = new StateManager(harness.plugin);
    await state.load();
    const update = harness.plugin.updatePluginData as unknown as {
      mockRejectedValueOnce: (error: Error) => void;
    };
    update.mockRejectedValueOnce(new Error("save failed"));

    await expect(
      state.recordLocalFileMoveHint("Notes/a.md", "Notes/renamed.md", 10),
    ).rejects.toThrow("save failed");
    expect(state.localFileMoveHints).toEqual([]);

    expect(await state.recordLocalFileMoveHint("Notes/a.md", "Notes/renamed.md", 11)).toBe(true);
    expect(state.localFileMoveHints).toEqual([
      expect.objectContaining({ remoteId: "file-a", toPath: "Notes/renamed.md" }),
    ]);
  });
});
