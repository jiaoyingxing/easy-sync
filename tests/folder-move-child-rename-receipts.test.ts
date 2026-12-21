// Issue #41 — a folder rename with per-file renames in the same round.
//
// A host folder rename hint plus content-paired child renames previously
// planned `MoveRemoteFolder` and child `RenameRemote` items in one round. The
// folder receipt reprojects the subtree first, so each child receipt's source
// path no longer matched the committed index and the checkpoint was refused
// with `V2 remote move is missing its source deletion`. The plan now settles
// the folder identity first; the executor's bounded descendant continuation
// then moves the children from the translated anchors in the same manual run.
import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/crypto";
import type { DriveItem } from "../src/onedrive/types";
import {
  makeHarness,
  scope,
} from "./helpers/state-v2-activation-harness";
import type {
  BaseFileEntry,
  LocalFileEntry,
} from "../src/sync/types";

const COUNT = 3;

async function setupFolderRenameHarness() {
  const contents: string[] = [];
  const hashes: string[] = [];
  for (let i = 1; i <= COUNT; i++) {
    const content = `note-content-${i}`;
    contents.push(content);
    hashes.push(await sha256Hex(new TextEncoder().encode(content).buffer));
  }
  const local: LocalFileEntry[] = contents.map((content, index) => ({
    path: `Notes/a${index + 1}.md`,
    size: new TextEncoder().encode(content).byteLength,
    mtime: 1,
    hash: hashes[index]!,
    binary: false,
  }));
  const base: BaseFileEntry[] = local.map((entry, index) => ({
    path: entry.path,
    hash: entry.hash,
    size: entry.size,
    eTag: `etag-a${index + 1}`,
  }));
  const remoteItems: DriveItem[] = [
    {
      id: "folder-notes",
      name: "Notes",
      folder: { childCount: COUNT },
      parentReference: { id: scope.filesRootId },
      eTag: "etag-folder-notes",
      cTag: "ctag-folder-notes",
    },
    ...contents.map((content, index): DriveItem => ({
      id: `file-${index + 1}`,
      name: `a${index + 1}.md`,
      size: new TextEncoder().encode(content).byteLength,
      file: { hashes: { sha256Hash: hashes[index]! } },
      parentReference: { id: "folder-notes" },
      lastModifiedDateTime: "2026-12-01T00:00:00.000Z",
      eTag: `etag-a${index + 1}`,
      cTag: `ctag-a${index + 1}`,
    })),
  ];
  const initialFiles: Record<string, string> = {};
  for (let i = 1; i <= COUNT; i++) {
    initialFiles[`Notes/a${i}.md`] = contents[i - 1]!;
  }
  const harness = makeHarness({
    base,
    local,
    localFolders: [{ path: "Notes" }],
    remoteItems,
    initialFiles,
    remoteFileContents: { ...initialFiles },
  });
  await harness.state.load();
  const activation = await harness.executor.run(
    "manual",
    {},
    false,
    undefined,
    { activateV2State: true },
  );
  expect(activation.success).toBe(true);
  return harness;
}

describe("folder rename with same-round child renames", () => {
  it("settles the folder move first and renames the children from translated anchors in one run", async () => {
    const harness = await setupFolderRenameHarness();

    // Local folder Notes -> Archive, every child aN.md -> bN.md. Only the
    // folder rename produces a host hint: the children have no file-level
    // hint and can only be paired by their unique content.
    harness.localFolderPaths.delete("Notes");
    harness.localFolderPaths.add("Archive");
    for (const entry of harness.localEntryState) {
      const match = /^Notes\/a(\d+)\.md$/.exec(entry.path);
      if (!match) continue;
      const oldPath = entry.path;
      const newPath = `Archive/b${match[1]}.md`;
      harness.files.set(newPath, harness.files.get(oldPath)!);
      harness.files.delete(oldPath);
      entry.path = newPath;
    }
    expect(await harness.state.recordLocalFolderMoveHint("Notes", "Archive"))
      .toBe(true);

    const synced = await harness.executor.run("manual");
    expect(synced).toMatchObject({
      success: true,
      foldersMoved: 1,
      filesMoved: COUNT,
      uploaded: 0,
      downloaded: 0,
      deleted: 0,
      conflicts: 0,
      deferred: 0,
      errors: 0,
    });
    expect(harness.state.mutationLedger).toEqual([]);
    expect(
      harness.remoteItemState
        .filter((item) => item.file)
        .map((item) => `${item.name}@${item.parentReference?.id}`),
    ).toEqual(["b1.md@folder-notes", "b2.md@folder-notes", "b3.md@folder-notes"]);
    expect(
      [...harness.files.entries()]
        .filter(([path]) => path.startsWith("Archive/"))
        .sort(([left], [right]) => left.localeCompare(right)),
    ).toEqual([
      ["Archive/b1.md", "note-content-1"],
      ["Archive/b2.md", "note-content-2"],
      ["Archive/b3.md", "note-content-3"],
    ]);
    expect(harness.remoteItemState.some((item) =>
      item.id === "folder-notes" && item.name === "Archive")).toBe(true);
    expect(harness.state.mutationLedger).toEqual([]);

    const settled = await harness.executor.run("manual");
    expect(settled).toMatchObject({
      success: true,
      uploaded: 0,
      downloaded: 0,
      deleted: 0,
      foldersMoved: 0,
      filesMoved: 0,
      conflicts: 0,
      deferred: 0,
      errors: 0,
    });
    expect(harness.state.mutationLedger).toEqual([]);
    expect(harness.mutations.moveItemById).toHaveBeenCalledTimes(COUNT + 1);
    expect(harness.mutations.renameItem).not.toHaveBeenCalled();
    expect(harness.mutations.deleteItem).not.toHaveBeenCalled();
    expect(harness.fileManager.trashFile).not.toHaveBeenCalled();
    expect(harness.state.mutationLedger).toEqual([]);
  });
});
