// 删除「仅云端」文件的云端副本（`DECISIONS` 2026-12-03.09）。
//
// 这是本工作线唯一的破坏性入口：本机按设计没有字节，删掉云端副本后本机
// 无法恢复，只有云端回收站与删除记录簿两层。这一组钉住四条边界：
// 1. 只有实时核验通过（记录可读、本机仍缺席、路径与 id 指向同一对象、内容
//    仍是释放时那一版）才真的发 DELETE；
// 2. 删除复用 DeleteRemote 形状（intent → 删除 → 回读 → 记录簿 → checkpoint），
//    成功后记录与行一起退休；
// 3. 任何一侧变化都保留记录并给出具名结果，绝不静默「云端删了、记录还在」；
// 4. 「已回读确认删除、但进程在清记录前退出」由删除记录簿在下一轮对账时退休。

import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/crypto";
import {
  makeHarness,
  prepareReviewedFolderSubtreeHarness,
  remoteFolderTree,
  scope,
} from "./helpers/state-v2-activation-harness";

async function prepareWithRecord() {
  const prepared = await prepareReviewedFolderSubtreeHarness();
  await prepared.harness.state.recordCloudOnlyFile({
    version: 1,
    remoteId: "drawing",
    path: prepared.filePath,
    size: new TextEncoder().encode(prepared.content).byteLength,
    eTag: "etag-drawing",
    cTag: "ctag-drawing",
    sha256Hash: prepared.hash,
    recordedAt: 1,
    lastRemoteSeenAt: 1,
    source: "evicted",
  });
  expect(prepared.harness.state.cloudOnlyPaths).toEqual([prepared.filePath]);
  return prepared;
}

/**
 * One released file in a conflict-free vault: no pending folder decision can
 * stop the remote index from refreshing, which is what the crash-window test
 * needs (production reconciles after a completed round).
 */
async function prepareCleanReleasedFile() {
  const content = "released drawing";
  const bytes = new TextEncoder().encode(content);
  const hash = await sha256Hex(bytes);
  const filePath = "drawing.md";
  const folderPaths = [
    ".obsidian",
    ".obsidian/plugins",
    ".obsidian/plugins/easy-sync",
  ];
  const folders = remoteFolderTree(folderPaths);
  const harness = makeHarness({
    base: [{ path: filePath, size: bytes.byteLength, hash, eTag: "etag-drawing" }],
    local: [{
      path: filePath,
      size: bytes.byteLength,
      mtime: 1,
      hash,
      binary: false,
    }],
    localFolders: folderPaths.map((path) => ({ path })),
    remoteItems: [
      ...folders,
      {
        id: "drawing",
        name: "drawing.md",
        file: { hashes: { sha256Hash: hash } },
        size: bytes.byteLength,
        parentReference: { id: scope.filesRootId },
        eTag: "etag-drawing",
        cTag: "ctag-drawing",
      },
    ],
    initialFiles: { [filePath]: content },
    remoteFileContents: { [filePath]: content },
  });
  await harness.state.load();
  expect(await harness.executor.run(
    "manual",
    {},
    false,
    undefined,
    { activateV2State: true },
  )).toMatchObject({ success: true });
  // Release: the record explains the deliberate local absence before the
  // bytes disappear (the order main uses).
  await harness.state.recordCloudOnlyFile({
    version: 1,
    remoteId: "drawing",
    path: filePath,
    size: bytes.byteLength,
    eTag: "etag-drawing",
    cTag: "ctag-drawing",
    sha256Hash: hash,
    recordedAt: 2,
    lastRemoteSeenAt: 2,
    source: "evicted",
  });
  harness.localEntryState.splice(0);
  harness.files.delete(filePath);
  // With the record readable the ordinary round must not delete the cloud copy.
  expect(await harness.executor.run("manual")).toMatchObject({
    success: true,
    deleted: 0,
  });
  expect(harness.state.cloudOnlyPaths).toEqual([filePath]);
  return { harness, filePath, size: bytes.byteLength, hash };
}

function drawingItem(harness: ReturnType<typeof makeHarness>) {
  return harness.remoteItemState.find((item) => item.id === "drawing");
}

describe("delete the cloud copy behind a released row", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("deletes by exact identity, records the clue, and retires the record", async () => {
    const { harness, filePath } = await prepareWithRecord();

    const result = await harness.executor.deleteReleasedCloudCopy(filePath);

    expect(result.status).toBe("deleted");
    // The DELETE used the live eTag and the recorded identity (If-Match and
    // the by-id target), not just the path.
    expect(harness.mutations.deleteItem).toHaveBeenCalledTimes(1);
    expect(harness.mutations.deleteItem).toHaveBeenCalledWith(
      "testVault",
      filePath,
      "etag-drawing",
      "drawing",
      "file",
    );
    // Read-back proved absence, so the row and its explanation retire.
    expect(harness.state.cloudOnlyPaths).toEqual([]);
    expect(drawingItem(harness)).toBeUndefined();
    // The cloud recycle bin entry is the only recovery clue left; it must be
    // durable before the user is told the file was deleted.
    expect(harness.state.deletionLedgerEntries).toEqual([
      expect.objectContaining({
        remoteId: "drawing",
        path: filePath,
        kind: "file",
      }),
    ]);
    // The committed base and remote index no longer claim the file exists.
    expect(harness.state.baseSnapshot.some((entry) => entry.path === filePath))
      .toBe(false);
    expect(harness.state.remoteSnapshot.some((entry) => entry.path === filePath))
      .toBe(false);
  });

  it("deletes when the path is excluded from sync but the user explicitly asks", async () => {
    // A folder exclusion is not "the local state is uncertain"; the explicit
    // delete is a side action and the same identity/content gates still run.
    const { harness, filePath } = await prepareWithRecord();
    const inspectFile = harness.scanner.inspectFile as unknown as {
      mockImplementation: (
        impl: (
          path: string,
          options?: { allowExcludedForReleasedFile?: boolean },
        ) => Promise<unknown>,
      ) => void;
    };
    inspectFile.mockImplementation(async (_path, options) =>
      options?.allowExcludedForReleasedFile
        ? { status: "missing" }
        : { status: "uncertain", reason: "excluded" });

    const result = await harness.executor.deleteReleasedCloudCopy(filePath);

    expect(result.status).toBe("deleted");
    expect(harness.state.cloudOnlyPaths).toEqual([]);
    expect(harness.mutations.deleteItem).toHaveBeenCalledWith(
      "testVault",
      filePath,
      "etag-drawing",
      "drawing",
      "file",
    );
  });

  it("refuses while the bytes are back on this device", async () => {
    const { harness, filePath, content } = await prepareWithRecord();
    harness.files.set(filePath, content);
    harness.localEntryState.push({
      path: filePath,
      size: content.length,
      mtime: 2,
      hash: "f".repeat(64),
      binary: false,
    });

    const result = await harness.executor.deleteReleasedCloudCopy(filePath);

    expect(result.status).toBe("local-present");
    expect(harness.mutations.deleteItem).not.toHaveBeenCalled();
    // A record that describes an absence which no longer exists is the next
    // reconcile's problem; the delete must not act on it.
    expect(harness.state.cloudOnlyPaths).toEqual([filePath]);
    expect(drawingItem(harness)).toBeDefined();
  });

  it("stops when another device changed the released content, and refreshes the row facts", async () => {
    const { harness, filePath } = await prepareWithRecord();
    const item = drawingItem(harness)!;
    item.eTag = "etag-rewritten";
    item.size = 999;
    item.file = { hashes: { sha256Hash: "ab".repeat(32) } };

    const result = await harness.executor.deleteReleasedCloudCopy(filePath);

    expect(result.status).toBe("cloud-changed");
    expect(harness.mutations.deleteItem).not.toHaveBeenCalled();
    expect(harness.state.cloudOnlyPaths).toEqual([filePath]);
    // The next confirmation must describe the version that actually exists,
    // otherwise the user confirms facts that are already stale.
    expect(harness.state.cloudOnlyRecords?.entries[0]).toMatchObject({
      path: filePath,
      size: 999,
      eTag: "etag-rewritten",
      sha256Hash: "ab".repeat(32),
    });
  });

  it("refuses when the path now holds a different object", async () => {
    const { harness, filePath } = await prepareWithRecord();
    const item = drawingItem(harness)!;
    const index = harness.remoteItemState.indexOf(item);
    harness.remoteItemState.splice(index, 1, {
      ...item,
      id: "drawing-replacement",
    });

    const result = await harness.executor.deleteReleasedCloudCopy(filePath);

    // A new object at the old path was never released; deleting it under the
    // old record would remove a file the user never chose to delete.
    expect(result.status).toBe("cloud-changed");
    expect(harness.mutations.deleteItem).not.toHaveBeenCalled();
    expect(harness.state.cloudOnlyPaths).toEqual([filePath]);
  });

  it("refuses when the released identity moved away from the row path", async () => {
    const { harness, filePath } = await prepareWithRecord();
    drawingItem(harness)!.name = "drawing-moved.md";

    const result = await harness.executor.deleteReleasedCloudCopy(filePath);

    // The item still exists elsewhere; the next reconcile renames the row
    // instead of deleting a cloud object at a path it no longer occupies.
    expect(result.status).toBe("cloud-changed");
    expect(harness.mutations.deleteItem).not.toHaveBeenCalled();
    expect(harness.state.cloudOnlyPaths).toEqual([filePath]);
  });

  it("keeps the record when the cloud copy is already gone", async () => {
    const { harness, filePath } = await prepareWithRecord();
    harness.remoteItemState.splice(
      harness.remoteItemState.indexOf(drawingItem(harness)!),
      1,
    );

    const result = await harness.executor.deleteReleasedCloudCopy(filePath);

    expect(result.status).toBe("cloud-missing");
    expect(harness.mutations.deleteItem).not.toHaveBeenCalled();
    // "Missing" stays a state the user resolves explicitly (remove record),
    // exactly like the ordinary missing row.
    expect(harness.state.cloudOnlyPaths).toEqual([filePath]);
  });

  it("does nothing when the row's record disappeared first", async () => {
    const { harness, filePath } = await prepareWithRecord();
    await harness.state.removeCloudOnlyFiles([filePath]);

    const result = await harness.executor.deleteReleasedCloudCopy(filePath);

    expect(result.status).toBe("record-missing");
    expect(harness.mutations.deleteItem).not.toHaveBeenCalled();
    expect(drawingItem(harness)).toBeDefined();
  });

  it("stays silent while the release records are unreadable", async () => {
    const { harness, filePath } = await prepareWithRecord();
    vi.spyOn(harness.state, "cloudOnlyRecordsCorrupt", "get")
      .mockReturnValue(true);

    const result = await harness.executor.deleteReleasedCloudCopy(filePath);

    expect(result.status).toBe("failed");
    expect(harness.mutations.deleteItem).not.toHaveBeenCalled();
    expect(drawingItem(harness)).toBeDefined();
  });

  it("retires a record whose object this device already deleted, from the ledger clue", async () => {
    // Crash window: the DELETE landed and was written to the deletion ledger,
    // but the process exited before the receipt/checkpoint. The next round's
    // mutation recovery settles the intent; the release-record reconcile then
    // must not leave a "cloud gone" row that can never be cleared.
    const { harness, filePath, size, hash } = await prepareCleanReleasedFile();
    await harness.state.beginMutationIntent({
      version: 1,
      operationId: "released-delete-crash",
      planRevision: 1,
      scope,
      action: "deleteRemote",
      path: filePath,
      expectedLocal: { exists: false },
      expectedRemote: {
        exists: true,
        driveId: "drawing",
        eTag: "etag-drawing",
        size,
        sha256Hash: hash,
      },
      createdAt: Date.now(),
    });
    await harness.state.recordCloudDeletion({
      remoteId: "drawing",
      path: filePath,
      deletedAt: Date.now(),
      kind: "file",
    });
    harness.remoteItemState.splice(
      harness.remoteItemState.indexOf(drawingItem(harness)!),
      1,
    );

    const round = await harness.executor.run("manual");
    expect(round.errors).toBe(0);
    expect(harness.state.mutationLedger).toEqual([]);
    expect(harness.state.remoteSnapshot.some((entry) => entry.path === filePath))
      .toBe(false);
    const changed = await harness.state.reconcileCloudOnlyRecords(
      (path) => harness.files.has(path),
    );

    expect(changed).toBe(true);
    expect(harness.state.cloudOnlyPaths).toEqual([]);
  });

  it("keeps a missing record when the deletion ledger has a different object", async () => {
    // Negative control for the crash-window rule: without a ledger clue for
    // this exact identity, "missing" remains the user's explicit state and the
    // record stays.
    const { harness, filePath, size, hash } = await prepareCleanReleasedFile();
    await harness.state.beginMutationIntent({
      version: 1,
      operationId: "released-delete-crash",
      planRevision: 1,
      scope,
      action: "deleteRemote",
      path: filePath,
      expectedLocal: { exists: false },
      expectedRemote: {
        exists: true,
        driveId: "drawing",
        eTag: "etag-drawing",
        size,
        sha256Hash: hash,
      },
      createdAt: Date.now(),
    });
    await harness.state.recordCloudDeletion({
      remoteId: "some-other-item",
      path: filePath,
      deletedAt: Date.now(),
      kind: "file",
    });
    harness.remoteItemState.splice(
      harness.remoteItemState.indexOf(drawingItem(harness)!),
      1,
    );

    const round = await harness.executor.run("manual");
    expect(round.errors).toBe(0);
    expect(harness.state.remoteSnapshot.some((entry) => entry.path === filePath))
      .toBe(false);
    const changed = await harness.state.reconcileCloudOnlyRecords(
      (path) => harness.files.has(path),
    );

    expect(harness.state.cloudOnlyPaths).toEqual([filePath]);
    expect(changed).toBe(false);
  });
});
