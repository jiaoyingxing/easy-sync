/**
 * Slice 2: a dead target file anchor must not keep blocking a host-hinted move
 * forever. These tests go through the real V2 state machine and executor; they
 * only cover the shape where the old target identity is provably gone.
 */
import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/crypto";
import { makeHarness, scope } from "./helpers/state-v2-activation-harness";
import type { DriveItem } from "../src/onedrive/types";
import type { SyncExecutor } from "../src/sync/sync-executor";

function folderItem(id: string, name: string): DriveItem {
  return {
    id,
    name,
    folder: {},
    parentReference: { id: scope.filesRootId },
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

async function activateAB(aContent: string, bContent: string) {
  const aHash = await sha256Hex(new TextEncoder().encode(aContent).buffer);
  const bHash = await sha256Hex(new TextEncoder().encode(bContent).buffer);
  const harness = makeHarness({
    base: [
      baseEntry("A/doc.md", aContent, aHash),
      baseEntry("B/doc.md", bContent, bHash),
    ],
    local: [
      localEntry("A/doc.md", aContent, aHash),
      localEntry("B/doc.md", bContent, bHash),
    ],
    localFolders: [{ path: "A" }, { path: "B" }],
    remoteItems: [
      folderItem("folder-a", "A"),
      folderItem("folder-b", "B"),
      fileItem("file-a", "doc.md", "folder-a", aContent, aHash),
      fileItem("file-b", "doc.md", "folder-b", bContent, bHash),
    ],
    initialFiles: { "A/doc.md": aContent, "B/doc.md": bContent },
    remoteFileContents: { "A/doc.md": aContent, "B/doc.md": bContent },
  });
  await harness.state.load();
  const activation = await harness.executor.run(
    "manual",
    {},
    false,
    undefined,
    { activateV2State: true },
  );
  expect(
    activation.success,
    `activation errors: ${activation.errors} ${activation.message ?? ""}`,
  ).toBe(true);
  return harness;
}

async function moveLocalAToB(
  harness: ReturnType<typeof makeHarness>,
  content = "alpha",
): Promise<void> {
  const hash = await sha256Hex(new TextEncoder().encode(content).buffer);
  const bytes = new TextEncoder().encode(content).byteLength;
  for (let index = harness.localEntryState.length - 1; index >= 0; index--) {
    if (harness.localEntryState[index]!.path === "A/doc.md") {
      harness.localEntryState.splice(index, 1);
    }
  }
  const existing = harness.localEntryState.find(
    (entry) => entry.path === "B/doc.md",
  );
  if (existing) {
    Object.assign(existing, { hash, size: bytes, mtime: 2 });
  } else {
    harness.localEntryState.push({
      path: "B/doc.md",
      hash,
      size: bytes,
      mtime: 2,
      binary: false,
    });
  }
  harness.files.delete("A/doc.md");
  harness.files.set("B/doc.md", content);
}

async function runRound(harness: ReturnType<typeof makeHarness>) {
  const result = await harness.executor.run("manual", {});
  return {
    result: {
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
    },
    pendingIssues: harness.state.pendingIssues.map((issue) => ({
      path: issue.path,
      reason: issue.reason,
    })),
    pendingConflicts: harness.state.pendingConflicts.map((item) => ({
      path: item.path,
      reason: item.reason,
    })),
    remoteFiles: harness.remoteItemState
      .filter((item) => item.file)
      .map((item) => ({
        id: item.id,
        name: item.name,
        parentId: item.parentReference?.id,
      })),
  };
}

function envelopeAnchors(harness: ReturnType<typeof makeHarness>) {
  return harness.state.getCommittedV2Envelope()?.anchors.byAnchorId ?? {};
}

function anchorByRemoteId(
  harness: ReturnType<typeof makeHarness>,
  remoteId: string,
) {
  return Object.values(envelopeAnchors(harness)).find(
    (anchor) => anchor.remoteId === remoteId,
  );
}

describe("dead move target anchors", () => {
  it("retires the dead target anchor and completes the hinted move in one round", async () => {
    const harness = await activateAB("alpha", "old-beta");
    for (let index = harness.remoteItemState.length - 1; index >= 0; index--) {
      if (harness.remoteItemState[index]!.id === "file-b") {
        harness.remoteItemState.splice(index, 1);
      }
    }
    await moveLocalAToB(harness);
    expect(await harness.state.recordLocalFileMoveHint("A/doc.md", "B/doc.md"))
      .toBe(true);

    const round = await runRound(harness);

    expect(round.result.errors).toBe(0);
    expect(round.result.filesMoved).toBe(1);
    expect(round.result.deferred).toBe(0);
    expect(round.pendingIssues).toEqual([]);
    expect(round.pendingConflicts).toEqual([]);
    expect(round.remoteFiles).toEqual([
      { id: "file-a", name: "doc.md", parentId: "folder-b" },
    ]);
    expect(anchorByRemoteId(harness, "file-b")).toBeUndefined();
    expect(anchorByRemoteId(harness, "file-a")).toMatchObject({
      lastPath: "B/doc.md",
      remoteId: "file-a",
    });

    const second = await runRound(harness);
    expect(second.result).toMatchObject({
      success: true,
      uploaded: 0,
      downloaded: 0,
      deleted: 0,
      filesMoved: 0,
      deferred: 0,
      conflicts: 0,
      errors: 0,
    });
  });

  it("keeps a live target anchor when the occupancy cannot self-heal", async () => {
    const harness = await activateAB("alpha", "old-beta");
    // The cloud target changed after its committed baseline: the dead-target
    // rule must not retire it, and the occupied-target self-heal must not act.
    const remoteB = harness.remoteItemState.find((item) => item.id === "file-b")!;
    remoteB.file = {
      hashes: { sha256Hash: await sha256Hex(new TextEncoder().encode("old-beta-edited").buffer) },
    };
    remoteB.eTag = "etag-file-b-changed";
    await moveLocalAToB(harness);
    expect(await harness.state.recordLocalFileMoveHint("A/doc.md", "B/doc.md"))
      .toBe(true);

    const round = await runRound(harness);

    expect(round.result.errors).toBe(0);
    expect(round.result.filesMoved).toBe(0);
    expect(round.result.uploaded).toBe(0);
    expect(round.result.deleted).toBe(0);
    expect(round.result.deferred).toBe(1);
    expect(round.remoteFiles).toContainEqual({
      id: "file-b",
      name: "doc.md",
      parentId: "folder-b",
    });
    expect(anchorByRemoteId(harness, "file-b")).toMatchObject({
      lastPath: "B/doc.md",
      remoteId: "file-b",
    });
    expect(anchorByRemoteId(harness, "file-a")).toMatchObject({
      lastPath: "A/doc.md",
      remoteId: "file-a",
    });
  });

  it("does not retire the dead target without the host move hint", async () => {
    const harness = await activateAB("alpha", "old-beta");
    for (let index = harness.remoteItemState.length - 1; index >= 0; index--) {
      if (harness.remoteItemState[index]!.id === "file-b") {
        harness.remoteItemState.splice(index, 1);
      }
    }
    await moveLocalAToB(harness);

    await runRound(harness);

    expect(anchorByRemoteId(harness, "file-b")).toMatchObject({
      lastPath: "B/doc.md",
      remoteId: "file-b",
    });
  });
});
