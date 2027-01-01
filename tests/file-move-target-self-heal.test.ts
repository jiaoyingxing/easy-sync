/**
 * Slice 3: a local host-hinted move A→B that overwrites a live synced file at B
 * must heal through one recoverable upload-verify-then-delete settlement when
 * the evidence is complete, and keep today's fail-closed block when it is not.
 */
import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/crypto";
import {
  createRestartedExecutor,
  makeHarness,
  scope,
} from "./helpers/state-v2-activation-harness";
import { StateManager } from "../src/sync/state-manager";
import type { DriveItem } from "../src/onedrive/types";
import type { SyncCallbacks } from "../src/sync/sync-executor";
import {
  SyncActionType,
  type SyncPlan,
  type SyncPlanItem,
} from "../src/sync/types";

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

interface Activated {
  harness: ReturnType<typeof makeHarness>;
  remoteContents: Record<string, string>;
  priorAEtag: string;
  priorBEtag: string;
}

async function activateAB(aContent: string, bContent: string): Promise<Activated> {
  const aHash = await sha256Hex(new TextEncoder().encode(aContent).buffer);
  const bHash = await sha256Hex(new TextEncoder().encode(bContent).buffer);
  const remoteContents: Record<string, string> = {
    "A/doc.md": aContent,
    "B/doc.md": bContent,
  };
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
    remoteFileContents: remoteContents,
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
  return {
    harness,
    remoteContents,
    priorAEtag: harness.remoteItemState.find((item) => item.id === "file-a")!.eTag!,
    priorBEtag: harness.remoteItemState.find((item) => item.id === "file-b")!.eTag!,
  };
}

async function moveLocalAToB(
  harness: ReturnType<typeof makeHarness>,
  content = "alpha",
): Promise<void> {
  await moveLocalPathAt(harness, "A/doc.md", "B/doc.md", content);
}

async function moveLocalPathAt(
  harness: ReturnType<typeof makeHarness>,
  from: string,
  to: string,
  content: string,
): Promise<void> {
  const hash = await sha256Hex(new TextEncoder().encode(content).buffer);
  const bytes = new TextEncoder().encode(content).byteLength;
  for (let index = harness.localEntryState.length - 1; index >= 0; index--) {
    if (harness.localEntryState[index]!.path === from) {
      harness.localEntryState.splice(index, 1);
    }
  }
  const existing = harness.localEntryState.find(
    (entry) => entry.path === to,
  );
  if (existing) Object.assign(existing, { hash, size: bytes, mtime: 2 });
  else {
    harness.localEntryState.push({
      path: to,
      hash,
      size: bytes,
      mtime: 2,
      binary: false,
    });
  }
  harness.files.delete(from);
  harness.files.set(to, content);
}

async function activateTwoPairs() {
  const entries = [
    { folder: "A", folderId: "folder-a", fileId: "file-a", path: "A/doc.md", content: "alpha" },
    { folder: "B", folderId: "folder-b", fileId: "file-b", path: "B/doc.md", content: "old-beta" },
    { folder: "C", folderId: "folder-c", fileId: "file-c", path: "C/doc.md", content: "gamma" },
    { folder: "D", folderId: "folder-d", fileId: "file-d", path: "D/doc.md", content: "old-delta" },
  ];
  const hashes = await Promise.all(entries.map((entry) =>
    sha256Hex(new TextEncoder().encode(entry.content).buffer)));
  const remoteContents: Record<string, string> = {};
  for (const entry of entries) remoteContents[entry.path] = entry.content;
  const harness = makeHarness({
    base: entries.map((entry, index) =>
      baseEntry(entry.path, entry.content, hashes[index]!)),
    local: entries.map((entry, index) =>
      localEntry(entry.path, entry.content, hashes[index]!)),
    localFolders: entries.map((entry) => ({ path: entry.folder })),
    remoteItems: [
      ...entries.map((entry) => folderItem(entry.folderId, entry.folder)),
      ...entries.map((entry, index) =>
        fileItem(entry.fileId, "doc.md", entry.folderId, entry.content, hashes[index]!)),
    ],
    initialFiles: Object.fromEntries(entries.map((entry) => [entry.path, entry.content])),
    remoteFileContents: remoteContents,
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
  return { harness, remoteContents };
}

async function setLocalContent(
  harness: ReturnType<typeof makeHarness>,
  content: string,
): Promise<void> {
  const hash = await sha256Hex(new TextEncoder().encode(content).buffer);
  const bytes = new TextEncoder().encode(content).byteLength;
  const entry = harness.localEntryState.find((item) => item.path === "B/doc.md")!;
  Object.assign(entry, { hash, size: bytes, mtime: 3 });
  harness.files.set("B/doc.md", content);
}

let uploadSequence = 0;

/** Make the fake upload act like the real target overwrite: keep the remote
 *  file's identity and parent, write the new bytes back, and advance the CAS
 *  versions. Tests need this to observe a converging second round. */
function installUploadWriteback(
  harness: ReturnType<typeof makeHarness>,
  remoteContents: Record<string, string>,
): void {
  harness.mutations.uploadFile.mockImplementation(async (
    _vaultName: string,
    path: string,
    content: ArrayBuffer,
    _onProgress?: unknown,
    eTag?: string,
    driveItemId?: string,
  ) => {
    const item = driveItemId
      ? harness.remoteItemState.find((candidate) => candidate.id === driveItemId)
      : harness.remoteItemState.find(
          (candidate) => candidate.file && candidate.name === path.split("/").pop(),
        );
    if (!item) throw new Error(`missing remote upload target for ${path}`);
    if (eTag && item.eTag !== eTag && item.cTag !== eTag) {
      throw new Error("upload precondition failed");
    }
    const hash = await sha256Hex(content);
    item.size = content.byteLength;
    item.file = { hashes: { sha256Hash: hash } };
    item.eTag = `etag-upload-${++uploadSequence}`;
    item.cTag = `ctag-upload-${uploadSequence}`;
    item.lastModifiedDateTime = "2026-12-29T00:00:00.000Z";
    remoteContents[path] = new TextDecoder().decode(content);
    return { ...item, parentReference: { ...item.parentReference } };
  });
}

async function runRound(
  harness: ReturnType<typeof makeHarness>,
  callbacks: SyncCallbacks = {},
) {
  const result = await harness.executor.run("manual", callbacks);
  return {
    result: {
      success: result.success,
      uploaded: result.uploaded,
      downloaded: result.downloaded,
      deleted: result.deleted,
      filesMoved: result.filesMoved,
      conflicts: result.conflicts,
      deferred: result.deferred,
      errors: result.errors,
      message: result.message,
      planReviewPaused: result.runFacts?.planReviewPaused === true,
    },
    pendingIssues: harness.state.pendingIssues.map((issue) => ({
      path: issue.path,
      reason: issue.reason,
    })),
    pendingConflicts: harness.state.pendingConflicts.map((item) => ({
      path: item.path,
      reason: item.reason,
    })),
    hints: [...harness.state.localFileMoveHints],
    localFiles: [...harness.files.keys()].filter((path) =>
      !path.startsWith(".obsidian")),
    remoteFiles: harness.remoteItemState
      .filter((item) => item.file)
      .map((item) => ({
        id: item.id,
        name: item.name,
        parentId: item.parentReference?.id,
        hash: item.file?.hashes?.sha256Hash,
        eTag: item.eTag,
        content: harness.files.get(
          `${item.parentReference?.id === "folder-a" ? "A" : "B"}/${item.name}`,
        ),
      })),
    anchors: harness.state.getCommittedV2Envelope()?.anchors.byAnchorId ?? {},
    ledger: [...harness.state.deletionLedgerEntries],
  };
}

function anchorByRemoteId(
  state: Awaited<ReturnType<typeof runRound>>,
  remoteId: string,
) {
  return Object.values(state.anchors).find(
    (anchor) => anchor.remoteId === remoteId,
  );
}

function activeOccupiedTargetMoveSettlement(
  harness: ReturnType<typeof makeHarness>,
) {
  for (const record of harness.state.mutationLedger) {
    const resolution = record.manualResolution;
    if (
      resolution?.version === 2
      && resolution.kind === "occupied-target-move"
    ) return resolution;
  }
  return null;
}

describe("occupied target file move self-heal", () => {
  it("heals a clean move over a live synced target in one round and settles", async () => {
    const { harness, remoteContents, priorAEtag, priorBEtag } = await activateAB(
      "alpha",
      "old-beta",
    );
    await moveLocalAToB(harness, "alpha");
    expect(await harness.state.recordLocalFileMoveHint("A/doc.md", "B/doc.md"))
      .toBe(true);
    installUploadWriteback(harness, remoteContents);

    const round = await runRound(harness);

    expect(round.result).toMatchObject({
      success: true,
      uploaded: 1,
      downloaded: 0,
      deleted: 1,
      filesMoved: 0,
      conflicts: 0,
      deferred: 0,
      errors: 0,
    });
    expect(round.pendingIssues).toEqual([]);
    expect(round.pendingConflicts).toEqual([]);
    expect(round.hints).toEqual([]);
    expect(round.localFiles).toEqual(["B/doc.md"]);
    expect(harness.files.get("B/doc.md")).toBe("alpha");

    expect(harness.mutations.uploadFile).toHaveBeenCalledOnce();
    const uploadCall = harness.mutations.uploadFile.mock.calls[0]!;
    expect(uploadCall[1]).toBe("B/doc.md");
    expect(uploadCall[4]).toBe(priorBEtag);
    expect(uploadCall[5]).toBe("file-b");
    expect(harness.mutations.deleteItem).toHaveBeenCalledOnce();
    const deleteCall = harness.mutations.deleteItem.mock.calls[0]!;
    expect(deleteCall[1]).toBe("A/doc.md");
    expect(deleteCall[2]).toBe(priorAEtag);
    expect(deleteCall[3]).toBe("file-a");

    expect(round.remoteFiles).toHaveLength(1);
    expect(round.remoteFiles[0]).toMatchObject({
      id: "file-b",
      name: "doc.md",
      parentId: "folder-b",
      hash: await sha256Hex(new TextEncoder().encode("alpha").buffer),
    });
    expect(remoteContents["B/doc.md"]).toBe("alpha");
    expect(anchorByRemoteId(round, "file-a")).toBeUndefined();
    expect(anchorByRemoteId(round, "file-b")).toMatchObject({
      lastPath: "B/doc.md",
      remoteId: "file-b",
      contentHash: await sha256Hex(new TextEncoder().encode("alpha").buffer),
    });
    expect(round.ledger).toEqual([
      expect.objectContaining({
        remoteId: "file-a",
        path: "A/doc.md",
        kind: "file",
      }),
    ]);

    const second = await runRound(harness);
    expect(second.result).toMatchObject({
      success: true,
      uploaded: 0,
      downloaded: 0,
      deleted: 0,
      filesMoved: 0,
      conflicts: 0,
      deferred: 0,
      errors: 0,
    });
    expect(second.pendingIssues).toEqual([]);
    expect(second.pendingConflicts).toEqual([]);
    expect(second.hints).toEqual([]);
    expect(harness.mutations.uploadFile).toHaveBeenCalledOnce();
    expect(harness.mutations.deleteItem).toHaveBeenCalledOnce();
    expect(second.ledger).toHaveLength(1);
  });

  it("keeps the edit made after the move", async () => {
    const { harness, remoteContents } = await activateAB("alpha", "old-beta");
    await moveLocalAToB(harness, "alpha");
    await setLocalContent(harness, "alpha edited");
    expect(await harness.state.recordLocalFileMoveHint("A/doc.md", "B/doc.md"))
      .toBe(true);
    installUploadWriteback(harness, remoteContents);

    const round = await runRound(harness);

    expect(round.result).toMatchObject({
      success: true,
      uploaded: 1,
      deleted: 1,
      deferred: 0,
      errors: 0,
    });
    expect(harness.files.get("B/doc.md")).toBe("alpha edited");
    expect(round.remoteFiles).toHaveLength(1);
    expect(round.remoteFiles[0]).toMatchObject({
      id: "file-b",
      hash: await sha256Hex(new TextEncoder().encode("alpha edited").buffer),
    });
    expect(remoteContents["B/doc.md"]).toBe("alpha edited");
    expect((await runRound(harness)).result).toMatchObject({
      uploaded: 0,
      deleted: 0,
      deferred: 0,
      errors: 0,
    });
  });

  it("heals identical bytes on move evidence, not on content equality", async () => {
    const { harness, remoteContents, priorBEtag } = await activateAB(
      "same-bytes",
      "same-bytes",
    );
    await moveLocalAToB(harness, "same-bytes");
    expect(await harness.state.recordLocalFileMoveHint("A/doc.md", "B/doc.md"))
      .toBe(true);
    installUploadWriteback(harness, remoteContents);

    const round = await runRound(harness);

    expect(round.result).toMatchObject({
      success: true,
      uploaded: 0,
      deleted: 1,
      filesMoved: 0,
      deferred: 0,
      errors: 0,
    });
    expect(round.hints).toEqual([]);
    expect(round.pendingIssues).toEqual([]);
    expect(harness.mutations.uploadFile).not.toHaveBeenCalled();
    expect(harness.mutations.deleteItem).toHaveBeenCalledOnce();
    expect(round.remoteFiles).toHaveLength(1);
    expect(round.remoteFiles[0]).toMatchObject({
      id: "file-b",
      eTag: priorBEtag,
    });
    expect(round.ledger).toEqual([
      expect.objectContaining({ remoteId: "file-a", path: "A/doc.md" }),
    ]);
    expect((await runRound(harness)).result).toMatchObject({
      uploaded: 0,
      deleted: 0,
      deferred: 0,
      errors: 0,
    });
  });

  it("blocks when the source remote drifted from its committed baseline", async () => {
    const { harness, remoteContents, priorBEtag } = await activateAB(
      "alpha",
      "old-beta",
    );
    const edited = "alpha-remote-edit";
    const editedHash = await sha256Hex(new TextEncoder().encode(edited).buffer);
    const remoteA = harness.remoteItemState.find((item) => item.id === "file-a")!;
    remoteA.file = { hashes: { sha256Hash: editedHash } };
    remoteA.size = new TextEncoder().encode(edited).byteLength;
    remoteA.eTag = "etag-file-a-remote-edit";
    remoteA.cTag = "ctag-file-a-remote-edit";
    remoteContents["A/doc.md"] = edited;
    await moveLocalAToB(harness, "alpha");
    expect(await harness.state.recordLocalFileMoveHint("A/doc.md", "B/doc.md"))
      .toBe(true);
    installUploadWriteback(harness, remoteContents);

    const round = await runRound(harness);

    expect(round.result).toMatchObject({
      uploaded: 0,
      downloaded: 0,
      deleted: 0,
      filesMoved: 0,
      deferred: 1,
      errors: 0,
    });
    expect(round.pendingIssues).toEqual([
      { path: "B/doc.md", reason: "reason.identityMove.localTargetOccupied" },
    ]);
    expect(round.pendingConflicts).toEqual([]);
    expect(round.hints).toHaveLength(1);
    expect(harness.mutations.uploadFile).not.toHaveBeenCalled();
    expect(harness.mutations.deleteItem).not.toHaveBeenCalled();
    expect(round.remoteFiles).toHaveLength(2);
    expect(round.remoteFiles).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "file-a" }),
      expect.objectContaining({ id: "file-b", eTag: priorBEtag }),
    ]));
    expect(anchorByRemoteId(round, "file-a")).toMatchObject({ lastPath: "A/doc.md" });
    expect(anchorByRemoteId(round, "file-b")).toMatchObject({ lastPath: "B/doc.md" });
  });

  it("blocks when the target remote drifted from its committed baseline", async () => {
    const { harness, remoteContents, priorAEtag } = await activateAB(
      "alpha",
      "old-beta",
    );
    const edited = "old-beta-edited";
    const editedHash = await sha256Hex(new TextEncoder().encode(edited).buffer);
    const remoteB = harness.remoteItemState.find((item) => item.id === "file-b")!;
    remoteB.file = { hashes: { sha256Hash: editedHash } };
    remoteB.size = new TextEncoder().encode(edited).byteLength;
    remoteB.eTag = "etag-file-b-remote-edit";
    remoteB.cTag = "ctag-file-b-remote-edit";
    remoteContents["B/doc.md"] = edited;
    await moveLocalAToB(harness, "alpha");
    expect(await harness.state.recordLocalFileMoveHint("A/doc.md", "B/doc.md"))
      .toBe(true);
    installUploadWriteback(harness, remoteContents);

    const round = await runRound(harness);

    expect(round.result).toMatchObject({
      uploaded: 0,
      downloaded: 0,
      deleted: 0,
      filesMoved: 0,
      deferred: 1,
      errors: 0,
    });
    expect(round.pendingIssues).toEqual([
      { path: "B/doc.md", reason: "reason.identityMove.localTargetOccupied" },
    ]);
    expect(round.pendingConflicts).toEqual([]);
    expect(round.hints).toHaveLength(1);
    expect(harness.mutations.uploadFile).not.toHaveBeenCalled();
    expect(harness.mutations.deleteItem).not.toHaveBeenCalled();
    expect(round.remoteFiles).toHaveLength(2);
    expect(round.remoteFiles).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "file-a", eTag: priorAEtag }),
      expect.objectContaining({ id: "file-b", eTag: "etag-file-b-remote-edit" }),
    ]));
    expect(anchorByRemoteId(round, "file-b")).toMatchObject({
      lastPath: "B/doc.md",
      contentHash: await sha256Hex(new TextEncoder().encode("old-beta").buffer),
    });
  });

  it("keeps the relation while a persisted reviewed plan is paused and completes after confirmation", async () => {
    const { harness, remoteContents, priorAEtag, priorBEtag } = await activateAB(
      "alpha",
      "old-beta",
    );
    await moveLocalAToB(harness, "alpha");
    expect(await harness.state.recordLocalFileMoveHint("A/doc.md", "B/doc.md"))
      .toBe(true);
    installUploadWriteback(harness, remoteContents);

    let reviewedPlan: SyncPlan | null = null;
    const paused = await runRound(harness, {
      onConfirmThreshold: async (plan) => {
        reviewedPlan = plan;
        await harness.state.setPlanReviewBundle(
          plan.items,
          plan.canonicalReview!.counts,
          plan.scope!,
          plan.canonicalIdentity,
        );
        return false;
      },
    });

    expect(paused.result).toMatchObject({
      uploaded: 0,
      deleted: 0,
      deferred: 0,
      errors: 0,
      planReviewPaused: true,
    });
    expect(paused.hints).toHaveLength(1);
    expect(harness.state.mutationLedger).toEqual([]);
    expect(harness.mutations.uploadFile).not.toHaveBeenCalled();
    expect(harness.mutations.deleteItem).not.toHaveBeenCalled();
    expect(harness.remoteItemState.find((item) => item.id === "file-a")?.eTag)
      .toBe(priorAEtag);
    expect(harness.remoteItemState.find((item) => item.id === "file-b")?.eTag)
      .toBe(priorBEtag);

    expect(reviewedPlan).not.toBeNull();
    expect(reviewedPlan!.items.map((item) => [item.type, item.path])).toEqual([
      [SyncActionType.Upload, "B/doc.md"],
      [SyncActionType.DeleteRemote, "A/doc.md"],
    ]);
    expect(harness.state.planReviewActive).toBe(true);
    const authorization = harness.state.planReviewAuthorization!;
    expect(authorization).toMatchObject({
      revision: harness.state.planReviewRevision,
      canonicalIdentity: reviewedPlan!.canonicalIdentity,
    });
    const reviewedRevision = harness.state.planReviewRevision;
    expect(authorization.canonicalIdentity).toEqual(reviewedPlan!.canonicalIdentity);

    const confirmationReviews = vi.fn(async (plan: SyncPlan) => {
      await harness.state.setPlanReviewBundle(
        plan.items,
        plan.canonicalReview!.counts,
        plan.scope!,
        plan.canonicalIdentity,
      );
      return false;
    });
    const confirmed = await harness.executor.run(
      "manual",
      { onConfirmThreshold: confirmationReviews },
      true,
      authorization,
    );

    expect(confirmationReviews).not.toHaveBeenCalled();
    expect(confirmed).toMatchObject({
      success: true,
      uploaded: 1,
      deleted: 1,
      deferred: 0,
      errors: 0,
    });
    expect(confirmed.runFacts?.planReviewPaused).not.toBe(true);
    expect(harness.state.planReviewActive).toBe(false);
    expect(harness.state.planReviewRevision).toBe(reviewedRevision);
    expect(harness.state.planReviewCanonicalIdentity).toBeNull();

    expect(harness.state.localFileMoveHints).toEqual([]);
    expect(harness.state.mutationLedger).toEqual([]);
    expect(harness.state.deletionLedgerEntries).toEqual([
      expect.objectContaining({ remoteId: "file-a", path: "A/doc.md" }),
    ]);
    expect(harness.state.pendingIssues).toEqual([]);
    expect(harness.state.pendingConflicts).toEqual([]);
    expect(harness.mutations.uploadFile).toHaveBeenCalledOnce();
    expect(harness.mutations.uploadFile.mock.calls[0]![1]).toBe("B/doc.md");
    expect(harness.mutations.uploadFile.mock.calls[0]![4]).toBe(priorBEtag);
    expect(harness.mutations.deleteItem).toHaveBeenCalledOnce();
    expect(harness.mutations.deleteItem.mock.calls[0]![1]).toBe("A/doc.md");
    expect(harness.mutations.deleteItem.mock.calls[0]![2]).toBe(priorAEtag);
    expect(harness.remoteItemState.filter((item) => item.file).map((item) => item.id))
      .toEqual(["file-b"]);
    expect(harness.remoteItemState.find((item) => item.id === "file-b")
      ?.file?.hashes?.sha256Hash)
      .toBe(await sha256Hex(new TextEncoder().encode("alpha").buffer));
    expect(remoteContents["B/doc.md"]).toBe("alpha");
    const anchors = Object.values(
      harness.state.getCommittedV2Envelope()!.anchors.byAnchorId,
    );
    expect(anchors.some((anchor) => anchor.remoteId === "file-a")).toBe(false);
    expect(anchors.find((anchor) => anchor.remoteId === "file-b")).toMatchObject({
      lastPath: "B/doc.md",
      contentHash: await sha256Hex(new TextEncoder().encode("alpha").buffer),
    });
    expect((await runRound(harness)).result).toMatchObject({
      uploaded: 0,
      deleted: 0,
      deferred: 0,
      errors: 0,
    });
  });

  it("keeps the source when the target upload fails and completes on the next round", async () => {
    const { harness, remoteContents } = await activateAB("alpha", "old-beta");
    await moveLocalAToB(harness, "alpha");
    expect(await harness.state.recordLocalFileMoveHint("A/doc.md", "B/doc.md"))
      .toBe(true);
    const baseUpload = async (
      _vaultName: string,
      path: string,
      content: ArrayBuffer,
      _onProgress?: unknown,
      eTag?: string,
      driveItemId?: string,
    ) => {
      const item = harness.remoteItemState.find((candidate) =>
        candidate.id === driveItemId)!;
      if (eTag && item.eTag !== eTag && item.cTag !== eTag) {
        throw new Error("upload precondition failed");
      }
      const hash = await sha256Hex(content);
      item.size = content.byteLength;
      item.file = { hashes: { sha256Hash: hash } };
      item.eTag = `etag-upload-${++uploadSequence}`;
      item.cTag = `ctag-upload-${uploadSequence}`;
      remoteContents[path] = new TextDecoder().decode(content);
      return { ...item, parentReference: { ...item.parentReference } };
    };
    let failures = 1;
    harness.mutations.uploadFile.mockImplementation(async (...args: Parameters<typeof baseUpload>) => {
      if (failures > 0) {
        failures--;
        throw new Error("simulated upload failure");
      }
      return await baseUpload(...args);
    });

    const first = await runRound(harness);

    expect(first.result.success).toBe(false);
    expect(first.result.deleted).toBe(0);
    expect(first.result.uploaded).toBe(0);
    expect(first.result.errors).toBeGreaterThan(0);
    expect(first.hints).toHaveLength(1);
    expect(harness.mutations.deleteItem).not.toHaveBeenCalled();
    expect(first.remoteFiles.map((item) => item.id).sort()).toEqual([
      "file-a",
      "file-b",
    ]);
    expect(first.ledger).toEqual([]);

    const second = await runRound(harness);

    expect(second.result).toMatchObject({
      success: true,
      uploaded: 1,
      deleted: 1,
      deferred: 0,
      errors: 0,
    });
    expect(second.hints).toEqual([]);
    expect(second.pendingIssues).toEqual([]);
    expect(second.remoteFiles).toHaveLength(1);
    expect(second.remoteFiles[0]).toMatchObject({
      id: "file-b",
      hash: await sha256Hex(new TextEncoder().encode("alpha").buffer),
    });
    expect(second.ledger).toEqual([
      expect.objectContaining({ remoteId: "file-a", path: "A/doc.md" }),
    ]);
    expect(harness.mutations.uploadFile).toHaveBeenCalledTimes(2);
    expect(harness.mutations.deleteItem).toHaveBeenCalledOnce();
    expect((await runRound(harness)).result).toMatchObject({
      uploaded: 0,
      deleted: 0,
      deferred: 0,
      errors: 0,
    });
  });

  it("abandons an unstarted settlement and uploads the edited target after a failure", async () => {
    const { harness, remoteContents } = await activateAB("alpha", "old-beta");
    await moveLocalAToB(harness, "alpha");
    expect(await harness.state.recordLocalFileMoveHint("A/doc.md", "B/doc.md"))
      .toBe(true);
    installUploadWriteback(harness, remoteContents);
    const baseUpload = harness.mutations.uploadFile.getMockImplementation()!;
    let failUpload = true;
    harness.mutations.uploadFile.mockImplementation(async (...args) => {
      if (failUpload && args[1] === "B/doc.md") {
        failUpload = false;
        throw new Error("simulated upload failure");
      }
      return await baseUpload(...args);
    });

    const first = await runRound(harness);
    expect(first.result.deleted).toBe(0);
    expect(first.hints).toHaveLength(1);
    expect(harness.state.mutationLedger).toHaveLength(1);

    await setLocalContent(harness, "alpha-edited");
    const second = await runRound(harness);

    expect(second.result).toMatchObject({
      success: true,
      uploaded: 1,
      deleted: 1,
      deferred: 0,
      errors: 0,
    });
    expect(second.hints).toEqual([]);
    expect(harness.state.mutationLedger).toEqual([]);
    expect(second.remoteFiles.map((item) => item.id)).toEqual(["file-b"]);
    expect(second.remoteFiles[0]?.hash)
      .toBe(await sha256Hex(new TextEncoder().encode("alpha-edited").buffer));
    expect(harness.mutations.uploadFile).toHaveBeenCalledTimes(2);
    const lastUploadContent = harness.mutations.uploadFile.mock.calls[1]?.[2];
    expect(new TextDecoder().decode(lastUploadContent as ArrayBuffer))
      .toBe("alpha-edited");
    expect(harness.mutations.deleteItem).toHaveBeenCalledOnce();
    expect(second.ledger).toEqual([
      expect.objectContaining({ remoteId: "file-a", path: "A/doc.md" }),
    ]);
  });

  it("retries a source delete failure without uploading the target again", async () => {
    const { harness, remoteContents } = await activateAB("alpha", "old-beta");
    await moveLocalAToB(harness, "alpha");
    expect(await harness.state.recordLocalFileMoveHint("A/doc.md", "B/doc.md"))
      .toBe(true);
    installUploadWriteback(harness, remoteContents);
    let deleteFailures = 1;
    harness.mutations.deleteItem.mockImplementation(async (...args) => {
      if (deleteFailures > 0) {
        deleteFailures--;
        throw new Error("simulated delete failure");
      }
      const index = harness.remoteItemState.findIndex(
        (item) => item.id === args[3],
      );
      if (index < 0) return;
      harness.remoteItemState.splice(index, 1);
    });

    const first = await runRound(harness);

    expect(first.result.uploaded).toBe(1);
    expect(first.result.deleted).toBe(0);
    expect(first.result.errors).toBeGreaterThan(0);
    expect(first.result.success).toBe(false);
    expect(first.hints).toHaveLength(1);
    const settlement = activeOccupiedTargetMoveSettlement(harness);
    expect(settlement?.steps.map((step) => step.receipt !== null))
      .toEqual([true, false]);
    expect(first.remoteFiles.map((item) => item.id)).toEqual([
      "file-a",
      "file-b",
    ]);
    expect(anchorByRemoteId(first, "file-a")).toBeDefined();
    expect(anchorByRemoteId(first, "file-b")?.contentHash)
      .toBe(await sha256Hex(new TextEncoder().encode("old-beta").buffer));

    const second = await runRound(harness);

    expect(second.result).toMatchObject({
      success: true,
      uploaded: 0,
      deleted: 1,
      deferred: 0,
      errors: 0,
    });
    expect(second.hints).toEqual([]);
    expect(second.pendingIssues).toEqual([]);
    expect(second.remoteFiles.map((item) => item.id)).toEqual(["file-b"]);
    expect(anchorByRemoteId(second, "file-a")).toBeUndefined();
    expect(anchorByRemoteId(second, "file-b")?.contentHash)
      .toBe(await sha256Hex(new TextEncoder().encode("alpha").buffer));
    expect(second.ledger).toEqual([
      expect.objectContaining({ remoteId: "file-a", path: "A/doc.md" }),
    ]);
    expect(harness.mutations.uploadFile).toHaveBeenCalledOnce();
    expect(harness.mutations.deleteItem).toHaveBeenCalledTimes(2);
    expect((await runRound(harness)).result).toMatchObject({
      uploaded: 0,
      deleted: 0,
      deferred: 0,
      errors: 0,
    });
  });

  it("does not delete the source when the verified target drifts before the delete step", async () => {
    const { harness, remoteContents } = await activateAB("alpha", "old-beta");
    await moveLocalAToB(harness, "alpha");
    expect(await harness.state.recordLocalFileMoveHint("A/doc.md", "B/doc.md"))
      .toBe(true);
    installUploadWriteback(harness, remoteContents);
    const baseDelete = harness.mutations.deleteItem.getMockImplementation()!;
    let failDelete = true;
    harness.mutations.deleteItem.mockImplementation(async (...args) => {
      if (failDelete) {
        failDelete = false;
        throw new Error("simulated delete failure");
      }
      return await baseDelete(...args);
    });

    const first = await runRound(harness);
    expect(first.result.uploaded).toBe(1);
    expect(first.result.deleted).toBe(0);
    expect(first.hints).toHaveLength(1);
    const settlement = activeOccupiedTargetMoveSettlement(harness);
    expect(settlement?.steps.map((step) => step.receipt !== null))
      .toEqual([true, false]);

    const thirdParty = "third-party-beta";
    const thirdPartyHash = await sha256Hex(
      new TextEncoder().encode(thirdParty).buffer,
    );
    const remoteB = harness.remoteItemState.find(
      (item) => item.id === "file-b",
    )!;
    remoteB.file = { hashes: { sha256Hash: thirdPartyHash } };
    remoteB.size = new TextEncoder().encode(thirdParty).byteLength;
    remoteB.eTag = "etag-file-b-third-party";
    remoteB.cTag = "ctag-file-b-third-party";
    remoteContents["B/doc.md"] = thirdParty;

    const second = await runRound(harness);

    expect(second.result.success).toBe(false);
    expect(second.hints).toHaveLength(1);
    expect(harness.mutations.deleteItem).toHaveBeenCalledOnce();
    expect(
      harness.remoteItemState
        .filter((item) => item.file)
        .map((item) => item.id)
        .sort(),
    ).toEqual(["file-a", "file-b"]);
    expect(
      harness.remoteItemState.find((item) => item.id === "file-b")
        ?.file?.hashes?.sha256Hash,
    ).toBe(thirdPartyHash);
    expect(activeOccupiedTargetMoveSettlement(harness)?.steps.map(
      (step) => step.receipt !== null,
    )).toEqual([true, false]);
  });

  it("does not delete the source when target verification fails, then settles without a second upload", async () => {
    const { harness, remoteContents } = await activateAB("alpha", "old-beta");
    await moveLocalAToB(harness, "alpha");
    expect(await harness.state.recordLocalFileMoveHint("A/doc.md", "B/doc.md"))
      .toBe(true);
    installUploadWriteback(harness, remoteContents);
    const originalDownload = harness.mutations.downloadFile.getMockImplementation()!;
    let corruptVerification = true;
    harness.mutations.downloadFile.mockImplementation(async (...args) => {
      if (corruptVerification && args[1] === "B/doc.md") {
        return new TextEncoder().encode("corrupt-verification").buffer;
      }
      return await originalDownload(...args);
    });

    const first = await runRound(harness);

    expect(first.result).toMatchObject({
      success: false,
      uploaded: 0,
      deleted: 0,
    });
    expect(first.result.errors).toBeGreaterThan(0);
    expect(first.hints).toHaveLength(1);
    expect(first.ledger).toEqual([]);
    expect(harness.mutations.deleteItem).not.toHaveBeenCalled();
    expect(first.remoteFiles.map((item) => item.id).sort()).toEqual([
      "file-a",
      "file-b",
    ]);
    expect(harness.remoteItemState.find((item) => item.id === "file-b")
      ?.file?.hashes?.sha256Hash)
      .toBe(await sha256Hex(new TextEncoder().encode("alpha").buffer));

    corruptVerification = false;
    harness.mutations.downloadFile.mockImplementation(originalDownload);

    const second = await runRound(harness);
    expect(second.result).toMatchObject({
      success: true,
      uploaded: 1,
      deleted: 1,
      deferred: 0,
      errors: 0,
    });
    expect(second.hints).toEqual([]);
    expect(harness.mutations.uploadFile).toHaveBeenCalledOnce();
    expect(harness.mutations.deleteItem).toHaveBeenCalledOnce();
    expect(second.remoteFiles.map((item) => item.id)).toEqual(["file-b"]);
    expect(second.ledger).toEqual([
      expect.objectContaining({ remoteId: "file-a", path: "A/doc.md" }),
    ]);
    expect((await runRound(harness)).result).toMatchObject({
      uploaded: 0,
      deleted: 0,
      deferred: 0,
      errors: 0,
    });
  });

  it("does not delete an identical target source when target verification fails", async () => {
    const { harness, remoteContents } = await activateAB(
      "same-bytes",
      "same-bytes",
    );
    await moveLocalAToB(harness, "same-bytes");
    expect(await harness.state.recordLocalFileMoveHint("A/doc.md", "B/doc.md"))
      .toBe(true);
    installUploadWriteback(harness, remoteContents);
    const originalDownload = harness.mutations.downloadFile.getMockImplementation()!;
    let corruptVerification = true;
    harness.mutations.downloadFile.mockImplementation(async (...args) => {
      if (corruptVerification && args[1] === "B/doc.md") {
        return new TextEncoder().encode("corrupt-verification").buffer;
      }
      return await originalDownload(...args);
    });

    const first = await runRound(harness);

    expect(first.result).toMatchObject({
      success: false,
      uploaded: 0,
      deleted: 0,
    });
    expect(first.result.errors).toBeGreaterThan(0);
    expect(first.hints).toHaveLength(1);
    expect(harness.mutations.uploadFile).not.toHaveBeenCalled();
    expect(harness.mutations.deleteItem).not.toHaveBeenCalled();
    expect(first.remoteFiles.map((item) => item.id).sort()).toEqual([
      "file-a",
      "file-b",
    ]);
    expect(first.ledger).toEqual([]);

    corruptVerification = false;
    harness.mutations.downloadFile.mockImplementation(originalDownload);

    const second = await runRound(harness);
    expect(second.result).toMatchObject({
      success: true,
      uploaded: 0,
      deleted: 1,
      deferred: 0,
      errors: 0,
    });
    expect(second.hints).toEqual([]);
    expect(second.pendingIssues).toEqual([]);
    expect(harness.mutations.uploadFile).not.toHaveBeenCalled();
    expect(harness.mutations.deleteItem).toHaveBeenCalledOnce();
    expect(second.ledger).toEqual([
      expect.objectContaining({ remoteId: "file-a", path: "A/doc.md" }),
    ]);
  });

  it("recovers a lost upload response only after reading the target back", async () => {
    const { harness, remoteContents } = await activateAB("alpha", "old-beta");
    await moveLocalAToB(harness, "alpha");
    expect(await harness.state.recordLocalFileMoveHint("A/doc.md", "B/doc.md"))
      .toBe(true);
    installUploadWriteback(harness, remoteContents);
    const baseUpload = harness.mutations.uploadFile.getMockImplementation()!;
    let loseResponse = true;
    harness.mutations.uploadFile.mockImplementation(async (...args) => {
      const written = await baseUpload(...args);
      if (loseResponse && args[1] === "B/doc.md") {
        loseResponse = false;
        throw new Error("simulated lost upload response");
      }
      return written;
    });

    const round = await runRound(harness);

    expect(round.result).toMatchObject({
      success: true,
      uploaded: 1,
      deleted: 1,
      deferred: 0,
      errors: 0,
    });
    expect(round.hints).toEqual([]);
    expect(harness.mutations.uploadFile).toHaveBeenCalledOnce();
    expect(harness.mutations.deleteItem).toHaveBeenCalledOnce();
    const uploadOrder = harness.mutations.uploadFile.mock.invocationCallOrder[0]!;
    const deleteOrder = harness.mutations.deleteItem.mock.invocationCallOrder[0]!;
    expect(harness.mutations.downloadFile.mock.invocationCallOrder.some(
      (order) => order > uploadOrder && order < deleteOrder,
    )).toBe(true);
    expect(round.remoteFiles.map((item) => item.id)).toEqual(["file-b"]);
    expect(round.ledger).toEqual([
      expect.objectContaining({ remoteId: "file-a", path: "A/doc.md" }),
    ]);
  });

  it("settles a lost delete response without uploading or deleting twice", async () => {
    const { harness, remoteContents } = await activateAB("alpha", "old-beta");
    await moveLocalAToB(harness, "alpha");
    expect(await harness.state.recordLocalFileMoveHint("A/doc.md", "B/doc.md"))
      .toBe(true);
    installUploadWriteback(harness, remoteContents);
    const baseDelete = harness.mutations.deleteItem.getMockImplementation()!;
    let loseResponse = true;
    harness.mutations.deleteItem.mockImplementation(async (...args) => {
      await baseDelete(...args);
      if (loseResponse) {
        loseResponse = false;
        throw new Error("simulated lost delete response");
      }
    });

    const round = await runRound(harness);

    expect(round.result).toMatchObject({
      success: true,
      uploaded: 1,
      deleted: 1,
      deferred: 0,
      errors: 0,
    });
    expect(round.hints).toEqual([]);
    expect(harness.mutations.uploadFile).toHaveBeenCalledOnce();
    expect(harness.mutations.deleteItem).toHaveBeenCalledOnce();
    expect(round.remoteFiles.map((item) => item.id)).toEqual(["file-b"]);
    expect(round.ledger).toEqual([
      expect.objectContaining({ remoteId: "file-a", path: "A/doc.md" }),
    ]);
    expect((await runRound(harness)).result).toMatchObject({
      uploaded: 0,
      deleted: 0,
      deferred: 0,
      errors: 0,
    });
  });

  it("replays a checkpoint cleanup failure without repeating either mutation", async () => {
    const { harness, remoteContents } = await activateAB("alpha", "old-beta");
    await moveLocalAToB(harness, "alpha");
    expect(await harness.state.recordLocalFileMoveHint("A/doc.md", "B/doc.md"))
      .toBe(true);
    installUploadWriteback(harness, remoteContents);
    const commitState = harness.state as unknown as {
      commitPluginData: (
        buildNext: unknown,
        breakdown?: unknown,
      ) => Promise<void>;
      mutationLedger: ReadonlyArray<{
        manualResolution?: {
          version?: number;
          kind?: string;
          steps?: ReadonlyArray<{ receipt: unknown | null }>;
        };
      }>;
    };
    const originalCommitPluginData = commitState.commitPluginData.bind(
      commitState,
    );
    let failCleanup = true;
    const commitSpy = vi.spyOn(commitState, "commitPluginData");
    commitSpy.mockImplementation(async (buildNext, breakdown) => {
      const settlement = commitState.mutationLedger.find(
        (entry) => entry.manualResolution?.version === 2
          && entry.manualResolution.kind === "occupied-target-move",
      )?.manualResolution;
      if (
        failCleanup
        && settlement?.version === 2
        && settlement.kind === "occupied-target-move"
        && settlement.steps?.every((step) => step.receipt !== null)
      ) {
        failCleanup = false;
        throw new Error("simulated checkpoint cleanup failure");
      }
      return await originalCommitPluginData(buildNext, breakdown);
    });

    let first: Awaited<ReturnType<typeof runRound>>;
    try {
      first = await runRound(harness);
    } finally {
      commitSpy.mockRestore();
    }

    expect(first.result).toMatchObject({
      success: false,
      uploaded: 1,
      deleted: 1,
    });
    expect(first.result.errors).toBeGreaterThan(0);
    expect(first.hints).toHaveLength(1);
    expect(harness.mutations.uploadFile).toHaveBeenCalledOnce();
    expect(harness.mutations.deleteItem).toHaveBeenCalledOnce();
    const committed = harness.state.getCommittedV2Envelope();
    expect(
      Object.values(committed?.anchors.byAnchorId ?? {}).some(
        (item) => item.remoteId === "file-a",
      ),
    ).toBe(false);
    expect(
      Object.values(committed?.anchors.byAnchorId ?? {}).find(
        (item) => item.remoteId === "file-b",
      )?.contentHash,
    ).toBe(await sha256Hex(new TextEncoder().encode("alpha").buffer));

    const second = await runRound(harness);
    expect(second.result).toMatchObject({
      success: true,
      uploaded: 0,
      deleted: 0,
      deferred: 0,
      errors: 0,
    });
    expect(second.hints).toEqual([]);
    expect(harness.state.mutationLedger).toEqual([]);
    expect(harness.mutations.uploadFile).toHaveBeenCalledOnce();
    expect(harness.mutations.deleteItem).toHaveBeenCalledOnce();
  });

  it("resumes a persisted upload failure after a real state reload", async () => {
    const { harness, remoteContents } = await activateAB("alpha", "old-beta");
    await moveLocalAToB(harness, "alpha");
    expect(await harness.state.recordLocalFileMoveHint("A/doc.md", "B/doc.md"))
      .toBe(true);
    installUploadWriteback(harness, remoteContents);
    const baseUpload = harness.mutations.uploadFile.getMockImplementation()!;
    let failUpload = true;
    harness.mutations.uploadFile.mockImplementation(async (...args) => {
      if (failUpload && args[1] === "B/doc.md") {
        failUpload = false;
        throw new Error("simulated upload failure before restart");
      }
      return await baseUpload(...args);
    });

    const first = await runRound(harness);
    expect(first.result.deleted).toBe(0);
    expect(first.hints).toHaveLength(1);
    const settlement = activeOccupiedTargetMoveSettlement(harness);
    expect(settlement?.steps.map((step) => step.receipt === null))
      .toEqual([true, true]);

    await harness.state.close();
    const restartedState = new StateManager(harness.plugin);
    await restartedState.load();
    const restartedExecutor = createRestartedExecutor(harness, restartedState);
    const resumed = await restartedExecutor.run("manual", {});

    expect(resumed).toMatchObject({
      success: true,
      uploaded: 1,
      deleted: 1,
      deferred: 0,
      errors: 0,
    });
    expect(restartedState.localFileMoveHints).toEqual([]);
    expect(restartedState.mutationLedger).toEqual([]);
    expect(restartedState.deletionLedgerEntries).toEqual([
      expect.objectContaining({ remoteId: "file-a", path: "A/doc.md" }),
    ]);
    expect(
      harness.remoteItemState.filter((item) => item.file).map((item) => item.id),
    ).toEqual(["file-b"]);
  });

  it("keeps the failed pair's source while the other pair completes in the same round", async () => {
    const { harness, remoteContents } = await activateTwoPairs();
    await moveLocalPathAt(harness, "A/doc.md", "B/doc.md", "alpha");
    await moveLocalPathAt(harness, "C/doc.md", "D/doc.md", "gamma");
    expect(await harness.state.recordLocalFileMoveHint("A/doc.md", "B/doc.md"))
      .toBe(true);
    expect(await harness.state.recordLocalFileMoveHint("C/doc.md", "D/doc.md"))
      .toBe(true);
    installUploadWriteback(harness, remoteContents);
    const baseUpload = harness.mutations.uploadFile.getMockImplementation()!;
    let failTargetUpload = true;
    harness.mutations.uploadFile.mockImplementation(async (...args) => {
      if (failTargetUpload && args[1] === "B/doc.md") {
        failTargetUpload = false;
        throw new Error("simulated target upload failure");
      }
      return await baseUpload(...args);
    });

    const first = await runRound(harness);

    expect(first.result).toMatchObject({
      success: false,
      uploaded: 1,
      deleted: 1,
    });
    expect(first.result.errors).toBeGreaterThan(0);
    expect(first.hints).toHaveLength(1);
    expect(first.hints[0]).toMatchObject({
      fromPath: "A/doc.md",
      toPath: "B/doc.md",
    });
    expect(first.remoteFiles.map((item) => item.id).sort()).toEqual([
      "file-a",
      "file-b",
      "file-d",
    ]);
    expect(first.ledger).toEqual([
      expect.objectContaining({ remoteId: "file-c", path: "C/doc.md" }),
    ]);
    expect(harness.mutations.uploadFile).toHaveBeenCalledTimes(2);
    expect(harness.mutations.deleteItem).toHaveBeenCalledOnce();

    const second = await runRound(harness);

    expect(second.result).toMatchObject({
      success: true,
      uploaded: 1,
      deleted: 1,
      deferred: 0,
      errors: 0,
    });
    expect(second.hints).toEqual([]);
    expect(second.pendingIssues).toEqual([]);
    expect(second.remoteFiles.map((item) => item.id).sort()).toEqual([
      "file-b",
      "file-d",
    ]);
    expect(second.ledger).toEqual(expect.arrayContaining([
      expect.objectContaining({ remoteId: "file-a", path: "A/doc.md" }),
      expect.objectContaining({ remoteId: "file-c", path: "C/doc.md" }),
    ]));
    expect(harness.mutations.uploadFile).toHaveBeenCalledTimes(3);
    expect(harness.mutations.deleteItem).toHaveBeenCalledTimes(2);
    expect((await runRound(harness)).result).toMatchObject({
      uploaded: 0,
      deleted: 0,
      deferred: 0,
      errors: 0,
    });
  });

  it("keeps a selected target upload out of the ordinary pools when the pair is incomplete", async () => {
    const { harness, priorAEtag, priorBEtag } = await activateAB(
      "alpha",
      "old-beta",
    );
    await moveLocalAToB(harness, "alpha");
    expect(await harness.state.recordLocalFileMoveHint("A/doc.md", "B/doc.md"))
      .toBe(true);
    const alphaHash = await sha256Hex(
      new TextEncoder().encode("alpha").buffer,
    );
    const oldBetaHash = await sha256Hex(
      new TextEncoder().encode("old-beta").buffer,
    );
    const uploadItem: SyncPlanItem = {
      type: SyncActionType.Upload,
      path: "B/doc.md",
      local: {
        path: "B/doc.md",
        hash: alphaHash,
        size: 5,
        mtime: 2,
        binary: false,
      },
      remote: {
        path: "B/doc.md",
        driveId: "file-b",
        parentId: "folder-b",
        size: 8,
        mtime: 1,
        eTag: priorBEtag,
        cTag: "ctag-file-b",
        sha256Hash: oldBetaHash,
      },
      baseEtag: priorBEtag,
    };
    const deleteItem: SyncPlanItem = {
      type: SyncActionType.DeleteRemote,
      path: "A/doc.md",
      remote: {
        path: "A/doc.md",
        driveId: "file-a",
        parentId: "folder-a",
        size: 5,
        mtime: 1,
        eTag: priorAEtag,
        cTag: "ctag-file-a",
        sha256Hash: alphaHash,
      },
    };
    const binding = {
      hint: {
        version: 1 as const,
        scope,
        remoteId: "file-a",
        fromPath: "A/doc.md",
        toPath: "B/doc.md",
        observedAt: 1,
      },
      source: {
        anchorId: "file:file-a",
        remoteId: "file-a",
        path: "A/doc.md",
        eTag: priorAEtag,
        size: 5,
        contentHash: alphaHash,
      },
      target: {
        anchorId: "file:file-b",
        remoteId: "file-b",
        path: "B/doc.md",
        eTag: priorBEtag,
        size: 8,
        contentHash: oldBetaHash,
      },
      localTarget: { path: "B/doc.md", hash: alphaHash, size: 5 },
    };
    const executor = harness.executor as unknown as {
      occupiedTargetMoveSelfHealBindings: typeof binding[];
      occupiedTargetMoveBlockedUploads: SyncPlanItem[];
      occupiedTargetMoveBlockedDeletes: Set<string>;
      prepareOccupiedTargetMoveSelfHealExecution: (
        plan: SyncPlan,
        run: {
          smallUploads: SyncPlanItem[];
          largeUploads: SyncPlanItem[];
          cleanupItems: SyncPlanItem[];
        },
      ) => unknown[];
    };
    executor.occupiedTargetMoveSelfHealBindings = [binding];

    const missingDeleteRun = {
      smallUploads: [uploadItem],
      largeUploads: [],
      cleanupItems: [],
    };
    expect(executor.prepareOccupiedTargetMoveSelfHealExecution(
      { items: [uploadItem], lastTotalFiles: 2, confirmed: true, scope },
      missingDeleteRun,
    )).toEqual([]);
    expect(missingDeleteRun.smallUploads).toEqual([]);
    expect(executor.occupiedTargetMoveBlockedUploads).toEqual([uploadItem]);
    expect(executor.occupiedTargetMoveBlockedDeletes.size).toBe(0);

    const invalidDeleteRun = {
      smallUploads: [uploadItem],
      largeUploads: [],
      cleanupItems: [{ ...deleteItem, remote: { ...deleteItem.remote!, eTag: "drifted-a" } }],
    };
    expect(executor.prepareOccupiedTargetMoveSelfHealExecution(
      {
        items: [uploadItem, invalidDeleteRun.cleanupItems[0]!],
        lastTotalFiles: 2,
        confirmed: true,
        scope,
      },
      invalidDeleteRun,
    )).toEqual([]);
    expect(invalidDeleteRun.smallUploads).toEqual([]);
    expect(invalidDeleteRun.cleanupItems).toHaveLength(1);
    expect(executor.occupiedTargetMoveBlockedUploads).toEqual([uploadItem]);
    expect([...executor.occupiedTargetMoveBlockedDeletes]).toEqual(["a/doc.md"]);
  });

  it("heals two independent overwritten moves in the same round", async () => {
    const { harness, remoteContents } = await activateTwoPairs();
    await moveLocalPathAt(harness, "A/doc.md", "B/doc.md", "alpha");
    await moveLocalPathAt(harness, "C/doc.md", "D/doc.md", "gamma");
    expect(await harness.state.recordLocalFileMoveHint("A/doc.md", "B/doc.md"))
      .toBe(true);
    expect(await harness.state.recordLocalFileMoveHint("C/doc.md", "D/doc.md"))
      .toBe(true);
    installUploadWriteback(harness, remoteContents);

    const round = await runRound(harness);

    expect(round.result).toMatchObject({
      success: true,
      uploaded: 2,
      deleted: 2,
      filesMoved: 0,
      deferred: 0,
      errors: 0,
    });
    expect(round.hints).toEqual([]);
    expect(round.pendingIssues).toEqual([]);
    expect(harness.mutations.uploadFile).toHaveBeenCalledTimes(2);
    expect(harness.mutations.deleteItem).toHaveBeenCalledTimes(2);
    expect(round.remoteFiles.map((item) => item.id).sort()).toEqual([
      "file-b",
      "file-d",
    ]);
    expect(round.ledger).toEqual(expect.arrayContaining([
      expect.objectContaining({ remoteId: "file-a", path: "A/doc.md" }),
      expect.objectContaining({ remoteId: "file-c", path: "C/doc.md" }),
    ]));
    expect(anchorByRemoteId(round, "file-a")).toBeUndefined();
    expect(anchorByRemoteId(round, "file-c")).toBeUndefined();
    expect(anchorByRemoteId(round, "file-b")?.contentHash)
      .toBe(await sha256Hex(new TextEncoder().encode("alpha").buffer));
    expect(anchorByRemoteId(round, "file-d")?.contentHash)
      .toBe(await sha256Hex(new TextEncoder().encode("gamma").buffer));
    expect((await runRound(harness)).result).toMatchObject({
      uploaded: 0,
      deleted: 0,
      deferred: 0,
      errors: 0,
    });
  });

  it("does not treat a locally skipped-large source as a missing file", async () => {
    const { harness, remoteContents } = await activateAB("alpha", "old-beta");
    await moveLocalAToB(harness, "alpha");
    expect(await harness.state.recordLocalFileMoveHint("A/doc.md", "B/doc.md"))
      .toBe(true);
    installUploadWriteback(harness, remoteContents);
    type ScanAll = typeof harness.scanner.scanAll;
    const scanAll = harness.scanner.scanAll as unknown as {
      getMockImplementation(): ((...args: Parameters<ScanAll>) => ReturnType<ScanAll>) | undefined;
      mockImplementation(fn: (...args: Parameters<ScanAll>) => ReturnType<ScanAll>): void;
    };
    const original = scanAll.getMockImplementation()!;
    scanAll.mockImplementation(async (...args) => ({
      ...(await original(...args)),
      skippedLarge: ["A/doc.md"],
    }));

    const round = await runRound(harness);

    expect(round.hints).toHaveLength(1);
    expect(round.result.deferred).toBe(1);
    expect(harness.mutations.uploadFile).not.toHaveBeenCalled();
    expect(harness.mutations.deleteItem).not.toHaveBeenCalled();
  });

  it("does not retire the hint while the local folder scan is incomplete", async () => {
    const { harness, remoteContents } = await activateAB("alpha", "old-beta");
    await moveLocalAToB(harness, "alpha");
    expect(await harness.state.recordLocalFileMoveHint("A/doc.md", "B/doc.md"))
      .toBe(true);
    installUploadWriteback(harness, remoteContents);
    type ScanAll = typeof harness.scanner.scanAll;
    const scanAll = harness.scanner.scanAll as unknown as {
      getMockImplementation(): ((...args: Parameters<ScanAll>) => ReturnType<ScanAll>) | undefined;
      mockImplementation(fn: (...args: Parameters<ScanAll>) => ReturnType<ScanAll>): void;
    };
    const original = scanAll.getMockImplementation()!;
    scanAll.mockImplementation(async (...args) => ({
      ...(await original(...args)),
      folderScanComplete: false,
    }));

    const round = await runRound(harness);

    expect(round.hints).toHaveLength(1);
    expect(harness.mutations.uploadFile).not.toHaveBeenCalled();
    expect(harness.mutations.deleteItem).not.toHaveBeenCalled();
  });

  it("does not retire the hint on a provider without stable identity", async () => {
    const { harness, remoteContents } = await activateAB("alpha", "old-beta");
    await moveLocalAToB(harness, "alpha");
    expect(await harness.state.recordLocalFileMoveHint("A/doc.md", "B/doc.md"))
      .toBe(true);
    installUploadWriteback(harness, remoteContents);
    const executor = harness.executor as unknown as {
      providerKeepsStableIdentity: () => boolean;
    };
    const original = executor.providerKeepsStableIdentity;
    executor.providerKeepsStableIdentity = () => false;
    try {
      const round = await runRound(harness);

      expect(round.hints).toHaveLength(1);
      expect(harness.mutations.uploadFile).not.toHaveBeenCalled();
      expect(harness.mutations.deleteItem).not.toHaveBeenCalled();
    } finally {
      executor.providerKeepsStableIdentity = original;
    }
  });
});
