/**
 * Slice 1: a locally deleted folder with only empty remote directory children
 * must stop recreating local shells and finish the deletion in the folder phase.
 * Only empty directories are in scope; any file content keeps today's protection.
 */
import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/crypto";
import { makeHarness, scope } from "./helpers/state-v2-activation-harness";
import type { DriveItem } from "../src/onedrive/types";
import type { SyncExecutor } from "../src/sync/sync-executor";

function folderItem(
  id: string,
  name: string,
  parentId = scope.filesRootId,
): DriveItem {
  return {
    id,
    name,
    folder: {},
    parentReference: { id: parentId },
    eTag: `etag-${id}`,
    cTag: `ctag-${id}`,
  };
}

function fileItem(
  id: string,
  name: string,
  parentId: string,
  content: string,
  hash: string,
): DriveItem {
  return {
    id,
    name,
    size: new TextEncoder().encode(content).byteLength,
    file: { hashes: { sha256Hash: hash } },
    parentReference: { id: parentId },
    lastModifiedDateTime: "2026-12-01T00:00:00.000Z",
    eTag: `etag-${id}`,
    cTag: `ctag-${id}`,
  };
}

function baseEntry(path: string, content: string, hash: string) {
  return {
    path,
    hash,
    size: new TextEncoder().encode(content).byteLength,
    eTag: `etag-${path}`,
  };
}

function localEntry(path: string, content: string, hash: string) {
  return {
    path,
    hash,
    size: new TextEncoder().encode(content).byteLength,
    mtime: 1,
    binary: false,
  };
}

async function activate(input: Parameters<typeof makeHarness>[0]) {
  const harness = makeHarness(input);
  await harness.state.load();
  const result = await harness.executor.run(
    "manual",
    {},
    false,
    undefined,
    { activateV2State: true },
  );
  expect(
    result.success,
    `activation errors: ${result.errors} ${result.message ?? ""}`,
  ).toBe(true);
  return harness;
}

function deleteLocalFolderContents(
  harness: ReturnType<typeof makeHarness>,
  path: string,
): void {
  for (let index = harness.localEntryState.length - 1; index >= 0; index--) {
    const entryPath = harness.localEntryState[index]!.path;
    if (entryPath === path || entryPath.startsWith(`${path}/`)) {
      harness.localEntryState.splice(index, 1);
    }
  }
  for (const filePath of [...harness.files.keys()]) {
    if (filePath === path || filePath.startsWith(`${path}/`)) {
      harness.files.delete(filePath);
    }
  }
  for (const folderPath of [...harness.localFolderPaths]) {
    if (folderPath === path || folderPath.startsWith(`${path}/`)) {
      harness.localFolderPaths.delete(folderPath);
    }
  }
}

function summarize(result: Awaited<ReturnType<SyncExecutor["run"]>>) {
  return {
    success: result.success,
    uploaded: result.uploaded,
    downloaded: result.downloaded,
    deleted: result.deleted,
    filesMoved: result.filesMoved,
    foldersCreated: result.foldersCreated,
    foldersDeleted: result.foldersDeleted,
    conflicts: result.conflicts,
    deferred: result.deferred,
    errors: result.errors,
    message: result.message,
  };
}

async function runRound(harness: ReturnType<typeof makeHarness>) {
  const result = await harness.executor.run("manual", {});
  return {
    result: summarize(result),
    pendingIssues: harness.state.pendingIssues.map((issue) => ({
      path: issue.path,
      reason: issue.reason,
    })),
    pendingConflicts: harness.state.pendingConflicts.map((item) => ({
      path: item.path,
      reason: item.reason,
    })),
    localFiles: [...harness.files.keys()].filter((path) => !path.startsWith(".obsidian")),
    localFolders: [...harness.localFolderPaths].filter((path) => !path.startsWith(".obsidian")),
    remoteItems: harness.remoteItemState
      .filter((item) => !item.id.includes("state"))
      .map((item) => ({
        id: item.id,
        name: item.name,
        parentId: item.parentReference?.id,
        file: Boolean(item.file),
      })),
  };
}

async function activateDeletedNotes(
  remoteItems: DriveItem[],
  recordHint = true,
) {
  const harness = await activate({
    base: [],
    local: [],
    localFolders: [{ path: "Notes" }],
    remoteItems: [folderItem("folder-notes", "Notes")],
    initialFiles: {},
    remoteFileContents: {},
  });
  harness.remoteItemState.push(...remoteItems);
  deleteLocalFolderContents(harness, "Notes");
  if (recordHint) {
    expect(await harness.state.recordLocalFolderDeleteHint("Notes")).toBe(true);
  }
  return harness;
}

describe("empty remote directory descendants of a deleted folder", () => {
  it("removes the empty child and parent in the normal folder phase without recreating local shells", async () => {
    const content = "old-note";
    const hash = await sha256Hex(new TextEncoder().encode(content).buffer);
    const harness = await activate({
      base: [baseEntry("Notes/a.md", content, hash)],
      local: [localEntry("Notes/a.md", content, hash)],
      localFolders: [{ path: "Notes" }],
      remoteItems: [
        folderItem("folder-notes", "Notes"),
        fileItem("file-a", "a.md", "folder-notes", content, hash),
      ],
      initialFiles: { "Notes/a.md": content },
      remoteFileContents: { "Notes/a.md": content },
    });
    harness.remoteItemState.push(
      folderItem("folder-sub", "sub", "folder-notes"),
    );
    deleteLocalFolderContents(harness, "Notes");
    expect(await harness.state.recordLocalFolderDeleteHint("Notes")).toBe(true);

    const round = await runRound(harness);

    expect(round.result.errors).toBe(0);
    expect(round.result.deleted).toBe(1);
    expect(round.result.foldersDeleted).toBe(2);
    expect(round.result.foldersCreated).toBe(0);
    expect(round.result.deferred).toBe(0);
    expect(round.pendingIssues).toEqual([]);
    expect(round.pendingConflicts).toEqual([]);
    expect(round.localFolders).toEqual([]);
    expect(round.remoteItems).toEqual([]);

    const second = await runRound(harness);
    expect(second.result).toMatchObject({
      success: true,
      uploaded: 0,
      downloaded: 0,
      deleted: 0,
      filesMoved: 0,
      foldersCreated: 0,
      foldersDeleted: 0,
      conflicts: 0,
      deferred: 0,
      errors: 0,
    });
  });

  it("also removes nested empty directories under an initially empty parent", async () => {
    const harness = await activateDeletedNotes([
      folderItem("folder-sub", "sub", "folder-notes"),
      folderItem("folder-deep", "deep", "folder-sub"),
    ]);

    const round = await runRound(harness);

    expect(round.result.errors).toBe(0);
    expect(round.result.foldersDeleted).toBe(3);
    expect(round.result.deferred).toBe(0);
    expect(round.pendingIssues).toEqual([]);
    expect(round.localFolders).toEqual([]);
    expect(round.remoteItems).toEqual([]);
  });

  it("keeps a remote folder with file content and does not delete it", async () => {
    const content = "remote-new";
    const hash = await sha256Hex(new TextEncoder().encode(content).buffer);
    const bytes = new TextEncoder().encode(content);
    const harness = await activateDeletedNotes([
      folderItem("folder-sub", "sub", "folder-notes"),
      fileItem("file-new", "new.md", "folder-sub", content, hash),
    ]);
    harness.mutations.downloadFile.mockImplementation(async (
      _vaultName: string,
      path: string,
    ) => {
      if (path === "Notes/sub/new.md") return bytes.buffer.slice(0);
      throw new Error(`unexpected download: ${path}`);
    });

    const round = await runRound(harness);
    const after = await runRound(harness);

    expect(round.result.errors).toBe(0);
    expect(round.result.downloaded).toBe(1);
    expect(round.result.foldersDeleted).toBe(0);
    expect(round.result.deferred).toBeGreaterThan(0);
    expect(after.result.errors).toBe(0);
    expect(after.result.foldersDeleted).toBe(0);
    expect(after.remoteItems).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "folder-notes", name: "Notes", file: false }),
      expect.objectContaining({ id: "folder-sub", name: "sub", file: false }),
      expect.objectContaining({ id: "file-new", name: "new.md", file: true }),
    ]));
    expect(after.localFiles).toContain("Notes/sub/new.md");
  });

  it("does not remove empty remote folders when there is no local delete hint", async () => {
    const harness = await activateDeletedNotes([
      folderItem("folder-sub", "sub", "folder-notes"),
    ], false);

    const round = await runRound(harness);

    expect(round.result.errors).toBe(0);
    expect(round.result.foldersDeleted).toBe(0);
    expect(round.remoteItems).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "folder-sub", name: "sub", file: false }),
    ]));
  });

  it("leaves the remote empty child alone when the deleted local parent is present again", async () => {
    const harness = await activateDeletedNotes([
      folderItem("folder-sub", "sub", "folder-notes"),
    ]);
    // A host or user may recreate the parent as an empty folder; the slice
    // keeps its hands off that state until the evidence is extended (1b).
    harness.localFolderPaths.add("Notes");

    const round = await runRound(harness);

    expect(round.result.errors).toBe(0);
    expect(round.result.foldersDeleted).toBe(0);
    expect(round.remoteItems).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "folder-sub", name: "sub", file: false }),
    ]));
  });
});
