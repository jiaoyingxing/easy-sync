import { describe, expect, it } from "vitest";
import { StateManager } from "../src/sync/state-manager";
import { SyncExecutor } from "../src/sync/sync-executor";
import type { SyncAnchorV2, SyncStateEnvelopeV2 } from "../src/sync/state-envelope-v2";
import type { MutationLedgerEntryV1, SyncScope } from "../src/sync/types";
import { makeHarness, scope } from "./helpers/state-manager-v2-harness";
import { emptyScanner, makeMockOneDrive } from "./helpers/sync-safety-harness";

const hashA = "a".repeat(64);
const hashB = "b".repeat(64);
const path = "note/2026-12-16.md";
const previousPath = "note/old-place.md";
const operationId = "1797489281523-9-download";
const folderId = "folder-note";
const oldId = "file-old";
const newId = "file-new";

function anchor(
  anchorId: string,
  remoteId: string | undefined,
  lastPath: string,
  hash: string,
  size: number,
  eTag: string,
): SyncAnchorV2 {
  return {
    anchorId,
    ...(remoteId ? { remoteId } : {}),
    lastPath,
    contentHash: hash,
    size,
    remoteETag: eTag,
    confirmedAt: 1,
    confirmedBy: "equal-read",
  };
}

function committedEnvelope(options: { oldIdentityAlive?: boolean } = {}): SyncStateEnvelopeV2 {
  const items: SyncStateEnvelopeV2["remoteIndex"]["itemsById"] = {
    [folderId]: {
      id: folderId,
      parentId: scope.filesRootId,
      name: "note",
      kind: "folder",
    },
    [newId]: {
      id: newId,
      parentId: folderId,
      name: "2026-12-16.md",
      kind: "file",
      size: 258,
      mtime: 5,
      eTag: "etag-new",
      cTag: "ctag-new",
      contentHash: hashB,
    },
  };
  if (options.oldIdentityAlive) {
    items[oldId] = {
      id: oldId,
      parentId: folderId,
      name: "elsewhere.md",
      kind: "file",
      size: 10,
      mtime: 2,
      eTag: "etag-old",
      cTag: "ctag-old",
      contentHash: hashA,
    };
  }
  return {
    meta: { schemaVersion: 2, lifecycleEpoch: 2, commitSeq: 5, committedAt: 5 },
    scope,
    remoteIndex: {
      schemaVersion: 2,
      filesRootId: scope.filesRootId,
      cursorRevision: 1,
      deltaLink: "delta-1",
      complete: true,
      itemsById: items,
    },
    anchors: {
      schemaVersion: 2,
      byAnchorId: {
        [`file:${oldId}`]: anchor(
          `file:${oldId}`, oldId, path, hashA, 10, "etag-old",
        ),
        [`file:${newId}`]: anchor(
          `file:${newId}`, newId, previousPath, hashB, 258, "etag-new",
        ),
      },
    },
    folderAnchors: { schemaVersion: 2, byAnchorId: {} },
  };
}

function downloadRecord(): MutationLedgerEntryV1 {
  return {
    intent: {
      version: 1,
      operationId,
      planRevision: 1,
      scope,
      action: "download",
      path,
      expectedLocal: { exists: true, hash: hashB, size: 258 },
      expectedRemote: {
        exists: true,
        driveId: newId,
        eTag: "etag-new",
        size: 258,
        sha256Hash: hashB,
      },
      createdAt: 1,
    },
    receipt: {
      version: 1,
      operationId,
      completedAt: 2,
      checkpoint: {
        baseUpserts: [{ path, hash: hashB, size: 258, eTag: "etag-new" }],
        baseRemovals: [],
        remoteUpserts: [],
        remoteDeletes: [],
        pendingConflictRemovals: [],
        pendingDeleteRemovals: [],
      },
    },
  };
}

async function recoveryExecutor(options: {
  oldIdentityAlive?: boolean;
  withLedger?: boolean;
} = {}) {
  const committed = committedEnvelope(options);
  const pluginData: Record<string, unknown> = {
    "easy-sync-bound-account": scope.accountId,
    ...(options.withLedger === false
      ? {}
      : { "easy-sync-v2-mutation-ledger": [downloadRecord()] }),
  };
  const harness = makeHarness({ committed, pluginData });
  const state = new StateManager(harness.plugin);
  await state.load();
  const executor = new SyncExecutor(
    makeMockOneDrive(),
    emptyScanner(),
    state,
    "swift",
  );
  (executor as unknown as { activeSyncScope: SyncScope }).activeSyncScope = scope;
  const commitRecovery = () => (executor as unknown as {
    commitRecoveryCheckpointsWithRepair(args: {
      operationIds: readonly string[];
      operationEpoch: number | undefined;
      result: undefined;
      preserveReviewedSourceCommitSeq: undefined;
    }): Promise<unknown>;
  }).commitRecoveryCheckpointsWithRepair({
    operationIds: [operationId],
    operationEpoch: undefined,
    result: undefined,
    preserveReviewedSourceCommitSeq: undefined,
  });
  return { state, executor, commitRecovery };
}

describe("dead competing anchor recovery through the real state writer", () => {
  it("retires the provable collision through the planning port only on a clean state", async () => {
    const { state, executor } = await recoveryExecutor({ withLedger: false });
    const planningPort = (executor as unknown as {
      convergeDeadFileAnchorCollisionsBeforePlan(args: {
        syncScope: SyncScope;
        committedV2Envelope: SyncStateEnvelopeV2 | null;
        prepareV2MigrationCandidate: boolean;
        localFolderScanComplete: boolean;
        includeFilePath: (path: string) => boolean;
      }): Promise<SyncStateEnvelopeV2 | null>;
    }).convergeDeadFileAnchorCollisionsBeforePlan({
      syncScope: scope,
      committedV2Envelope: state.getCommittedV2Envelope(),
      prepareV2MigrationCandidate: false,
      localFolderScanComplete: true,
      includeFilePath: () => true,
    });

    const converged = await planningPort;
    expect(converged).not.toBeNull();
    expect(converged!.anchors.byAnchorId[`file:${oldId}`]).toBeUndefined();
    expect(converged!.anchors.byAnchorId[`file:${newId}`]).toMatchObject({
      lastPath: previousPath,
      remoteId: newId,
    });
    const second = await (executor as unknown as {
      convergeDeadFileAnchorCollisionsBeforePlan(args: {
        syncScope: SyncScope;
        committedV2Envelope: SyncStateEnvelopeV2 | null;
        prepareV2MigrationCandidate: boolean;
        localFolderScanComplete: boolean;
        includeFilePath: (path: string) => boolean;
      }): Promise<SyncStateEnvelopeV2 | null>;
    }).convergeDeadFileAnchorCollisionsBeforePlan({
      syncScope: scope,
      committedV2Envelope: state.getCommittedV2Envelope(),
      prepareV2MigrationCandidate: false,
      localFolderScanComplete: true,
      includeFilePath: () => true,
    });
    expect(second).toBeNull();
    expect(state.getCommittedV2Envelope()!.anchors.byAnchorId[`file:${oldId}`])
      .toBeUndefined();
    await state.close();
  });

  it("retires the dead claim, commits the verified download receipt, and leaves the ledger empty", async () => {
    const { state, commitRecovery } = await recoveryExecutor();
    expect(state.mutationLedger).toHaveLength(1);

    await commitRecovery();

    expect(state.mutationLedger).toEqual([]);
    const after = state.getCommittedV2Envelope()!;
    expect(after.anchors.byAnchorId[`file:${oldId}`]).toBeUndefined();
    expect(Object.values(after.anchors.byAnchorId)).toHaveLength(1);
    expect(after.anchors.byAnchorId[`file:${newId}`]).toMatchObject({
      remoteId: newId,
      lastPath: path,
      contentHash: hashB,
      size: 258,
      remoteETag: "etag-new",
      confirmedBy: "download-cas",
    });
    expect(after.remoteIndex.itemsById[newId]).toBeDefined();
    expect(after.remoteIndex.itemsById[oldId]).toBeUndefined();
    await state.close();
  });

  it("keeps the record blocked when the competing identity is still live", async () => {
    const { state, commitRecovery } = await recoveryExecutor({ oldIdentityAlive: true });
    const before = state.getCommittedV2Envelope()!;

    await expect(commitRecovery()).rejects.toSatisfy((error: unknown) =>
      error instanceof Error
      && error.name === "MutationRecoveryBlockedError"
      && (error as { summary?: { blockReason?: string } }).summary?.blockReason === "facts-changed",
    );

    expect(state.mutationLedger).toHaveLength(1);
    expect(state.getCommittedV2Envelope()).toEqual(before);
    await state.close();
  });

  it("keeps the planning-time clean-state gate closed while the ledger is open", async () => {
    const { state, commitRecovery } = await recoveryExecutor();
    const planningOutcome = await state.convergeDeadFileAnchorCollisions({
      scope,
    });
    expect(planningOutcome).toEqual({
      status: "blocked",
      retired: 0,
      reason: "state-not-clean",
    });
    // The recovery caller is the only one allowed to bypass the clean-state
    // gate, and it only retires the refused receipt's own path.
    const unrelated = await state.convergeDeadFileAnchorCollisions({
      scope,
      includeFilePath: () => false,
      allowPendingLedger: true,
    });
    expect(unrelated).toEqual({ status: "none", retired: 0 });
    await commitRecovery();
    expect(state.mutationLedger).toEqual([]);
    await state.close();
  });
});
