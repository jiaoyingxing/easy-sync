import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import { projectRemoteIndexV2 } from "../src/sync/remote-index-v2";
import type { SyncStateEnvelopeV2 } from "../src/sync/state-envelope-v2";
import {
  findRemoteItemByPath,
  hashB,
  makeHarness,
  scope as harnessScope,
} from "./helpers/state-v2-activation-harness";

type Harness = ReturnType<typeof makeHarness>;
type MutableState = {
  getCommittedV2Envelope(): SyncStateEnvelopeV2;
  commitV2State(
    build: (current: SyncStateEnvelopeV2) => SyncStateEnvelopeV2,
  ): Promise<boolean>;
};

async function activateV2(harness: Harness): Promise<void> {
  await harness.state.load();
  const activated = await harness.executor.run(
    "manual",
    {},
    false,
    undefined,
    { activateV2State: true },
  );
  expect(activated.success).toBe(true);
}

/**
 * Reproduce the migration-era shape: the committed base remembers the path,
 * hash, size and eTag, but the path-only anchor has no remote identity. The
 * previous committed remote snapshot still contains the matching entry.
 */
async function makeAnchorPathOnly(
  harness: Harness,
  path: string,
  options: { previousRemoteContentHash?: string } = {},
): Promise<void> {
  const state = harness.state as unknown as MutableState;
  await state.commitV2State((current) => {
    const next = structuredClone(current);
    const anchorId = Object.keys(next.anchors.byAnchorId).find(
      (id) => next.anchors.byAnchorId[id].lastPath === path,
    );
    if (!anchorId) throw new Error("expected the synced file anchor");
    const anchor = next.anchors.byAnchorId[anchorId];
    delete next.anchors.byAnchorId[anchorId];
    anchor.anchorId = `file-path:${path}`;
    delete anchor.remoteId;
    next.anchors.byAnchorId[anchor.anchorId] = anchor;
    if (options.previousRemoteContentHash !== undefined) {
      const pathById = projectRemoteIndexV2(next.remoteIndex);
      for (const [id, remotePath] of pathById) {
        if (remotePath !== path) continue;
        const node = next.remoteIndex.itemsById[id];
        if (node?.kind === "file") {
          node.contentHash = options.previousRemoteContentHash;
        }
      }
    }
    next.meta = {
      ...next.meta,
      commitSeq: next.meta.commitSeq + 1,
      committedAt: Date.now(),
    };
    return next;
  });
}

async function removeRemoteFile(harness: Harness, path: string): Promise<void> {
  const remote = findRemoteItemByPath(harness.remoteItemState, path);
  expect(remote).not.toBeNull();
  const index = harness.remoteItemState.indexOf(remote!);
  harness.remoteItemState.splice(index, 1);
}

async function forceNextRemoteSnapshot(harness: Harness): Promise<void> {
  await (harness.state as unknown as MutableState).commitV2State((current) => ({
    ...current,
    remoteIndex: { ...current.remoteIndex, deltaLink: null },
    meta: {
      ...current.meta,
      commitSeq: current.meta.commitSeq + 1,
      committedAt: Date.now(),
    },
  }));
}

function followedDeletionWarnings(harness: Harness): string[] {
  return harness.diag.warn.mock.calls
    .map((call) => String(call[1] ?? ""))
    .filter((message) =>
      message.includes("followed cloud deletion has no recoverable identity"));
}

describe("followed cloud deletion ledger identity recovery", () => {
  it("binds a path-only anchor from the removed remote snapshot before automatic follow-delete", async () => {
    const harness = makeHarness();
    await activateV2(harness);
    await makeAnchorPathOnly(harness, "Notes/a.md");
    harness.executor.setAutomaticHandlingPolicy({
      autoDeleteLocalFiles: true,
      mergeNonOverlappingText: true,
    });
    await removeRemoteFile(harness, "Notes/a.md");

    const result = await harness.executor.run("manual");

    expect(result).toMatchObject({
      success: true,
      deleted: 1,
      errors: 0,
    });
    expect(harness.localEntryState.some((entry) => entry.path === "Notes/a.md"))
      .toBe(false);
    expect(harness.state.deletionLedgerEntries).toContainEqual({
      remoteId: "file-a",
      path: "Notes/a.md",
      deletedAt: expect.any(Number),
      kind: "file",
    });
    expect(followedDeletionWarnings(harness)).toEqual([]);
  });

  it("does not bind a path-only anchor whose previous remote version no longer matches, and still allows deletion", async () => {
    const harness = makeHarness();
    await activateV2(harness);
    await makeAnchorPathOnly(harness, "Notes/a.md", {
      previousRemoteContentHash: hashB,
    });
    harness.executor.setAutomaticHandlingPolicy({
      autoDeleteLocalFiles: true,
      mergeNonOverlappingText: true,
    });
    await removeRemoteFile(harness, "Notes/a.md");

    const result = await harness.executor.run("manual");

    expect(result).toMatchObject({
      success: true,
      deleted: 1,
      errors: 0,
    });
    expect(harness.localEntryState.some((entry) => entry.path === "Notes/a.md"))
      .toBe(false);
    expect(harness.state.deletionLedgerEntries).toEqual([]);
    expect(followedDeletionWarnings(harness)).toHaveLength(1);
  });

  it("keeps recording ledger rows for an ordinary bound stable-id anchor", async () => {
    const harness = makeHarness();
    await activateV2(harness);
    harness.executor.setAutomaticHandlingPolicy({
      autoDeleteLocalFiles: true,
      mergeNonOverlappingText: true,
    });
    await removeRemoteFile(harness, "Notes/a.md");

    const result = await harness.executor.run("manual");

    expect(result).toMatchObject({
      success: true,
      deleted: 1,
      errors: 0,
    });
    expect(harness.state.deletionLedgerEntries).toContainEqual({
      remoteId: "file-a",
      path: "Notes/a.md",
      deletedAt: expect.any(Number),
      kind: "file",
    });
    expect(followedDeletionWarnings(harness)).toEqual([]);
  });

  it("keeps the bound identity available to a later manual follow-delete confirmation", async () => {
    const harness = makeHarness();
    await activateV2(harness);
    await makeAnchorPathOnly(harness, "Notes/a.md");
    await removeRemoteFile(harness, "Notes/a.md");

    const pending = await harness.executor.run("manual");

    expect(pending).toMatchObject({ success: true, deleted: 0, errors: 0 });
    expect(harness.state.pendingRemoteDeletes).toEqual([
      expect.objectContaining({
        type: "confirmLocalDelete",
        path: "Notes/a.md",
      }),
    ]);
    expect(followedDeletionWarnings(harness)).toEqual([]);

    await harness.executor.confirmRemoteDelete("Notes/a.md", false);

    expect(harness.localEntryState.some((entry) => entry.path === "Notes/a.md"))
      .toBe(false);
    expect(harness.state.deletionLedgerEntries).toContainEqual({
      remoteId: "file-a",
      path: "Notes/a.md",
      deletedAt: expect.any(Number),
      kind: "file",
    });
    expect(followedDeletionWarnings(harness)).toEqual([]);
  });

  it("keeps the existing folder follow-delete ledger rows unchanged", async () => {
    const harness = makeHarness();
    await activateV2(harness);
    harness.executor.setAutomaticHandlingPolicy({
      autoDeleteLocalFiles: true,
      mergeNonOverlappingText: true,
    });
    harness.remoteItemState.splice(0);

    const result = await harness.executor.run("manual");

    expect(result).toMatchObject({
      success: true,
      deleted: 1,
      foldersDeleted: 1,
      errors: 0,
    });
    expect(harness.state.deletionLedgerEntries).toEqual([
      {
        remoteId: "file-a",
        path: "Notes/a.md",
        deletedAt: expect.any(Number),
        kind: "file",
      },
      {
        remoteId: "folder-notes",
        path: "Notes",
        deletedAt: expect.any(Number),
        kind: "folder",
      },
    ]);
  });

  it("does not bind when the old remote file is still live in an excluded folder; delete still lands", async () => {
    const harness = makeHarness();
    await activateV2(harness);
    await makeAnchorPathOnly(harness, "Notes/a.md");
    harness.remoteItemState.push({
      id: "folder-archive",
      name: "Archive",
      folder: {},
      parentReference: { id: "folder-notes" },
      eTag: "etag-archive",
    });
    const remote = findRemoteItemByPath(harness.remoteItemState, "Notes/a.md");
    expect(remote).not.toBeNull();
    remote!.parentReference = { id: "folder-archive" };
    vi.mocked(harness.scanner.shouldSyncPath).mockImplementation(
      (path: string) => !path.startsWith("Notes/Archive/"),
    );
    await forceNextRemoteSnapshot(harness);
    harness.executor.setAutomaticHandlingPolicy({
      autoDeleteLocalFiles: true,
      mergeNonOverlappingText: true,
    });

    const result = await harness.executor.run("manual");

    expect(result).toMatchObject({ success: true, deleted: 1, errors: 0 });
    expect(harness.remoteItemState.some((item) => item.id === "file-a"))
      .toBe(true);
    expect(harness.localEntryState.some((entry) => entry.path === "Notes/a.md"))
      .toBe(false);
    expect(harness.state.deletionLedgerEntries).toEqual([]);
    expect(followedDeletionWarnings(harness)).toHaveLength(1);
    expect(harness.client.getDriveItemMetadataById).toHaveBeenCalledWith("file-a");
  });

  it("does not bind when the old remote file moved out of the synced files root", async () => {
    const harness = makeHarness();
    await activateV2(harness);
    await makeAnchorPathOnly(harness, "Notes/a.md");
    harness.remoteItemState.push(
      {
        id: harnessScope.filesRootId,
        name: "files",
        folder: {},
        parentReference: { id: harnessScope.vaultFolderId },
        eTag: "etag-root",
      },
      {
        id: "folder-outside",
        name: "Outside",
        folder: {},
        parentReference: { id: harnessScope.vaultFolderId },
        eTag: "etag-outside",
      },
    );
    const remote = findRemoteItemByPath(harness.remoteItemState, "Notes/a.md");
    expect(remote).not.toBeNull();
    remote!.parentReference = { id: "folder-outside" };
    await forceNextRemoteSnapshot(harness);
    harness.executor.setAutomaticHandlingPolicy({
      autoDeleteLocalFiles: true,
      mergeNonOverlappingText: true,
    });

    const result = await harness.executor.run("manual");

    expect(result).toMatchObject({ success: true, deleted: 1, errors: 0 });
    expect(harness.remoteItemState.some((item) => item.id === "file-a"))
      .toBe(true);
    expect(harness.localEntryState.some((entry) => entry.path === "Notes/a.md"))
      .toBe(false);
    expect(harness.state.deletionLedgerEntries).toEqual([]);
    expect(followedDeletionWarnings(harness)).toHaveLength(1);
    expect(harness.client.getDriveItemMetadataById).toHaveBeenCalledWith("file-a");
  });

  it("does not bind when the by-id live check fails; delete still lands", async () => {
    const harness = makeHarness();
    await activateV2(harness);
    await makeAnchorPathOnly(harness, "Notes/a.md");
    await removeRemoteFile(harness, "Notes/a.md");
    const originalMetadata =
      harness.client.getDriveItemMetadataById.getMockImplementation()!;
    harness.client.getDriveItemMetadataById.mockImplementation(async (
      ...args: Parameters<typeof originalMetadata>
    ) => {
      if (args[0] === "file-a") throw new Error("metadata unavailable");
      return originalMetadata(...args);
    });
    harness.executor.setAutomaticHandlingPolicy({
      autoDeleteLocalFiles: true,
      mergeNonOverlappingText: true,
    });

    const result = await harness.executor.run("manual");

    expect(result).toMatchObject({ success: true, deleted: 1, errors: 0 });
    expect(harness.localEntryState.some((entry) => entry.path === "Notes/a.md"))
      .toBe(false);
    expect(harness.state.deletionLedgerEntries).toEqual([]);
    expect(followedDeletionWarnings(harness)).toHaveLength(1);
  });

  it("leaves the path-only anchor unbound when the live-check callback rejects", async () => {
    const harness = makeHarness();
    await activateV2(harness);
    await makeAnchorPathOnly(harness, "Notes/a.md");

    await expect(harness.state.setRemoteState(
      [],
      "delta-confirm-rejected",
      harnessScope,
      [],
      {
        bindPathOnlyAnchorsFromRemovedRemote: true,
        confirmAbsentRemoteIds: async () => {
          throw new Error("live check unavailable");
        },
      },
    )).resolves.toBeUndefined();

    const committed = (harness.state as unknown as MutableState)
      .getCommittedV2Envelope();
    expect(committed.remoteIndex.deltaLink).toBe("delta-confirm-rejected");
    expect(Object.values(committed.anchors.byAnchorId)[0].remoteId)
      .toBeUndefined();
  });
});
