// 2026-12-21 source-health（task-70）：Review 修复批次从编排器外移的纯策略
// 直接对主题模块做行为断言——不再越过 state-manager / sync-executor 的私有
// 成员。覆盖四类搬动：
// 1. `executor-metrics.ts` 的 `PlanItemProgressTracker`（per-item 进度计数）；
// 2. `executor-errors.ts` 的 408 可重试判定与延迟；
// 3. `file-state-reducer-v2.ts` 的 `buildFileConsolidationCommitV1`（内容分叉
//    move/rename 的两步结算合成，含 moveLocal / renameRemote 两种朝向）；
// 4. `identity-rename-v2.ts` 的 `withoutStaleAnchorBaseEntriesV2`（释放身份旧锚
//    路径的 base 过滤）。

import { describe, expect, it } from "vitest";
import {
  PlanItemProgressTracker,
  type PlanItemProgressCounters,
} from "../src/sync/executor-metrics";
import {
  failedUploadObservationRetryDelayMs,
  isRetryableMutationRecoveryObservationError,
} from "../src/sync/executor-errors";
import {
  buildFileConsolidationCommitV1,
} from "../src/sync/file-state-reducer-v2";
import { withoutStaleAnchorBaseEntriesV2 } from "../src/sync/identity-rename-v2";
import { RemoteError, RemoteErrorType } from "../src/remote/errors";
import { SyncActionType } from "../src/sync/types";
import type {
  BaseFileEntry,
  FileConsolidationSettlementV2,
  MutationIntentV1,
  MutationLedgerEntryV1,
  MutationReceiptV1,
  RemoteFileEntry,
  SyncPlanItem,
  SyncScope,
} from "../src/sync/types";
import type { SyncStateEnvelopeV2 } from "../src/sync/state-envelope-v2";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);

const scope: SyncScope = {
  accountId: "account-1",
  driveId: "drive-1",
  vaultFolderId: "vault-folder-1",
  filesRootId: "files-root-1",
  providerKind: "onedrive",
};

function baseEntry(path: string, hash: string, size = 5): BaseFileEntry {
  return { path, hash, size, eTag: `etag-${hash.slice(0, 4)}` };
}

function remoteEntry(path: string, driveId: string): RemoteFileEntry {
  return {
    path,
    driveId,
    parentId: scope.filesRootId,
    size: 5,
    mtime: 1_000,
    eTag: `etag-${driveId}`,
    cTag: `ctag-${driveId}`,
    sha256Hash: HASH_B,
    quickXorHash: "qx-1",
  };
}

function intentV1(input: {
  operationId: string;
  action: MutationIntentV1["action"];
  path: string;
  sourcePath?: string;
}): MutationIntentV1 {
  return {
    version: 1,
    operationId: input.operationId,
    planRevision: 7,
    scope: { ...scope },
    action: input.action,
    path: input.path,
    ...(input.sourcePath ? { sourcePath: input.sourcePath } : {}),
    expectedLocal: { exists: false },
    expectedRemote: { exists: false },
    createdAt: 100,
  };
}

function receipt(
  intent: MutationIntentV1,
  completedAt: number,
  checkpoint: Partial<MutationReceiptV1["checkpoint"]>,
): MutationReceiptV1 {
  return {
    version: 1,
    operationId: intent.operationId,
    completedAt,
    checkpoint: {
      baseUpserts: [],
      baseRemovals: [],
      remoteUpserts: [],
      remoteDeletes: [],
      pendingConflictRemovals: [],
      pendingDeleteRemovals: [],
      ...checkpoint,
    },
  };
}

function settlement(input: {
  choice: FileConsolidationSettlementV2["choice"];
  first: MutationIntentV1;
  second: MutationIntentV1;
  firstReceipt: MutationReceiptV1;
  secondReceipt: MutationReceiptV1;
}): FileConsolidationSettlementV2 {
  return {
    version: 2,
    kind: "file-consolidation",
    choice: input.choice,
    factsDigest: HASH_C,
    selectedAt: 500,
    externalMutation: true,
    steps: [
      { intent: input.first, receipt: input.firstReceipt },
      { intent: input.second, receipt: input.secondReceipt },
    ],
  };
}

function record(intent: MutationIntentV1): MutationLedgerEntryV1 {
  return { intent, receipt: null };
}

function envelopeWithRemote(remote: RemoteFileEntry): SyncStateEnvelopeV2 {
  return {
    meta: {
      schemaVersion: 2,
      lifecycleEpoch: 2,
      commitSeq: 3,
      committedAt: 3,
    },
    scope: { ...scope },
    remoteIndex: {
      schemaVersion: 2,
      filesRootId: scope.filesRootId,
      cursorRevision: 1,
      deltaLink: "delta-1",
      complete: true,
      itemsById: {
        [remote.driveId]: {
          id: remote.driveId,
          parentId: scope.filesRootId,
          name: remote.path,
          kind: "file",
          size: remote.size,
          mtime: remote.mtime,
          eTag: remote.eTag,
          cTag: remote.cTag,
          contentHash: remote.sha256Hash,
          quickXorHash: remote.quickXorHash,
        },
      },
    },
    anchors: { schemaVersion: 2, byAnchorId: {} },
  };
}

describe("PlanItemProgressTracker（per-item 进度计数，Review E3）", () => {
  const counters = (): PlanItemProgressCounters => ({
    uploaded: 0,
    downloaded: 0,
    deleted: 0,
  });
  const item = (path: string): SyncPlanItem => ({
    type: SyncActionType.Upload,
    path,
  });

  it("increments the owned counter per mark and keeps per-item marks", () => {
    const tracker = new PlanItemProgressTracker();
    const result = counters();
    const a = item("a.md");
    const b = item("b.md");
    expect(tracker.has(a)).toBe(false);

    // Each `mark` writes the item's own counter; the caller owns idempotency
    // through the per-item `has` check (as `settleAppliedMutationRecovery`
    // does before deciding whether to count a replayed checkpoint).
    tracker.mark(result, a, "uploaded");
    tracker.mark(result, b, "uploaded");
    tracker.mark(result, a, "downloaded");
    tracker.mark(result, a, "deleted");
    tracker.mark(result, b, "foldersCreated");
    tracker.mark(result, b, "foldersMoved");
    tracker.mark(result, b, "foldersDeleted");
    tracker.mark(result, b, "filesMoved");

    expect(result).toEqual({
      uploaded: 2,
      downloaded: 1,
      deleted: 1,
      foldersCreated: 1,
      foldersMoved: 1,
      foldersDeleted: 1,
      filesMoved: 1,
    });
    expect(tracker.has(a)).toBe(true);
    expect(tracker.has(b)).toBe(true);
    expect(tracker.has(item("c.md"))).toBe(false);
  });
});

describe("executor-errors 408 重试判定（Review D4）", () => {
  const timeout = (): RemoteError =>
    new RemoteError(RemoteErrorType.Unknown, "request timed out", 408);

  it("treats 408 like the network class for observation retry and delay", () => {
    const error = timeout();
    expect(isRetryableMutationRecoveryObservationError(error)).toBe(true);
    expect(failedUploadObservationRetryDelayMs(error, 0)).toBe(500);
    expect(failedUploadObservationRetryDelayMs(error, 1)).toBe(1_500);
    expect(failedUploadObservationRetryDelayMs(error, 2)).toBeNull();
  });

  it("keeps 423 transient, rate-limit capped and permanent answers final", () => {
    const locked = new RemoteError(RemoteErrorType.Unknown, "locked", 423);
    expect(failedUploadObservationRetryDelayMs(locked, 0)).toBe(500);

    const shortRateLimit = new RemoteError(
      RemoteErrorType.RateLimited,
      "slow down",
      429,
      2,
    );
    expect(failedUploadObservationRetryDelayMs(shortRateLimit, 0)).toBe(2_000);
    const longRateLimit = new RemoteError(
      RemoteErrorType.RateLimited,
      "slow down",
      429,
      60,
    );
    expect(failedUploadObservationRetryDelayMs(longRateLimit, 0)).toBeNull();

    const badRequest = new RemoteError(RemoteErrorType.Unknown, "bad", 400);
    expect(isRetryableMutationRecoveryObservationError(badRequest)).toBe(false);
    expect(failedUploadObservationRetryDelayMs(badRequest, 0)).toBeNull();
  });
});

describe("withoutStaleAnchorBaseEntriesV2（释放身份旧锚 base 过滤）", () => {
  it("returns the same array when no anchor is stale", () => {
    const entries = [baseEntry("old.md", HASH_A), baseEntry("other.md", HASH_B)];
    expect(withoutStaleAnchorBaseEntriesV2(entries, [])).toBe(entries);
  });

  it("drops only base entries committed at stale released-identity anchors", () => {
    const kept = baseEntry("new.md", HASH_A);
    const child = baseEntry("old.md/sub.md", HASH_C);
    const entries = [
      baseEntry("old.md", HASH_B),
      kept,
      child,
    ];
    // Exact path match only: the old anchor's own base row is stale, while a
    // real file at a descendant path keeps its own base.
    expect(
      withoutStaleAnchorBaseEntriesV2(entries, ["old.md", "old.md"]),
    ).toEqual([kept, child]);
  });
});

describe("buildFileConsolidationCommitV1（内容分叉两步结算 commit）", () => {
  const winnerBase = baseEntry("new.md", HASH_A, 11);
  const winnerRemote = remoteEntry("new.md", "remote-new");

  it("renameRemote keep-local: winner at path, loser at sourcePath", () => {
    const outer = intentV1({
      operationId: "op-rename",
      action: "renameRemote",
      path: "new.md",
      sourcePath: "old.md",
    });
    const stepOne = intentV1({
      operationId: "op-rename-1",
      action: "upload",
      path: "new.md",
    });
    const stepTwo = intentV1({
      operationId: "op-rename-2",
      action: "deleteRemote",
      path: "old.md",
    });
    const first = receipt(stepOne, 200, {
      baseUpserts: [winnerBase],
      remoteUpserts: [winnerRemote],
      pendingConflictRemovals: ["conflict-1"],
      pendingDeleteRemovals: ["delete-1"],
    });
    const second = receipt(stepTwo, 400, {
      baseRemovals: ["old.md"],
      remoteDeletes: ["old.md"],
      pendingConflictRemovals: ["conflict-2"],
      pendingDeleteRemovals: ["delete-2"],
    });
    const commit = buildFileConsolidationCommitV1(
      record(outer),
      settlement({ choice: "keep-local", first: stepOne, second: stepTwo, firstReceipt: first, secondReceipt: second }),
      null,
    );

    expect(commit.intent).toEqual({
      version: 1,
      operationId: "op-rename-consolidation",
      planRevision: 7,
      scope: { ...scope },
      action: "upload",
      path: "new.md",
      sourcePath: "old.md",
      expectedLocal: { exists: true, hash: HASH_A, size: 11 },
      expectedRemote: {
        exists: true,
        driveId: "remote-new",
        eTag: "etag-remote-new",
        size: 5,
        sha256Hash: HASH_B,
      },
      createdAt: 500,
    });
    expect(commit.receipt).toEqual({
      version: 1,
      operationId: "op-rename-consolidation",
      completedAt: 400,
      checkpoint: {
        baseUpserts: [winnerBase],
        baseRemovals: ["old.md"],
        remoteUpserts: [winnerRemote],
        remoteDeletes: ["old.md"],
        pendingConflictRemovals: ["conflict-1", "conflict-2"],
        pendingDeleteRemovals: ["delete-1", "delete-2"],
      },
    });
  });

  it("moveLocal keep-local: the local copy sits at sourcePath, the remote loser at path", () => {
    const outer = intentV1({
      operationId: "op-move-local",
      action: "moveLocal",
      path: "new.md",
      sourcePath: "old.md",
    });
    const stepOne = intentV1({
      operationId: "op-move-local-1",
      action: "upload",
      path: "old.md",
    });
    const stepTwo = intentV1({
      operationId: "op-move-local-2",
      action: "deleteRemote",
      path: "new.md",
    });
    const localBase = baseEntry("old.md", HASH_B, 9);
    const remoteUpsert = remoteEntry("old.md", "remote-old");
    const first = receipt(stepOne, 300, {
      baseUpserts: [localBase],
      remoteUpserts: [remoteUpsert],
    });
    const second = receipt(stepTwo, 100, {
      baseRemovals: ["new.md"],
      remoteDeletes: ["new.md"],
    });
    const commit = buildFileConsolidationCommitV1(
      record(outer),
      settlement({ choice: "keep-local", first: stepOne, second: stepTwo, firstReceipt: first, secondReceipt: second }),
      null,
    );

    expect(commit.intent.operationId).toBe("op-move-local-consolidation");
    expect(commit.intent.path).toBe("old.md");
    expect(commit.intent.sourcePath).toBe("new.md");
    expect(commit.intent.expectedLocal).toEqual({
      exists: true,
      hash: HASH_B,
      size: 9,
    });
    expect(commit.receipt.checkpoint.baseUpserts).toEqual([localBase]);
    expect(commit.receipt.checkpoint.remoteUpserts).toEqual([remoteUpsert]);
    expect(commit.receipt.checkpoint.baseRemovals).toEqual(["new.md"]);
    expect(commit.receipt.checkpoint.remoteDeletes).toEqual(["new.md"]);
    expect(commit.receipt.completedAt).toBe(300);
  });

  it("moveLocal keep-remote: reads the remote winner from the envelope at its actual path", () => {
    const outer = intentV1({
      operationId: "op-move-local-remote",
      action: "moveLocal",
      path: "new.md",
      sourcePath: "old.md",
    });
    const stepOne = intentV1({
      operationId: "op-move-local-remote-1",
      action: "download",
      path: "new.md",
    });
    const stepTwo = intentV1({
      operationId: "op-move-local-remote-2",
      action: "deleteLocal",
      path: "old.md",
    });
    const remote = remoteEntry("new.md", "remote-winner");
    const first = receipt(stepOne, 200, {
      baseUpserts: [winnerBase],
      pendingConflictRemovals: ["c-1"],
    });
    const second = receipt(stepTwo, 600, {
      baseRemovals: ["old.md"],
      pendingDeleteRemovals: ["d-1"],
    });
    const commit = buildFileConsolidationCommitV1(
      record(outer),
      settlement({ choice: "keep-remote", first: stepOne, second: stepTwo, firstReceipt: first, secondReceipt: second }),
      envelopeWithRemote(remote),
    );

    expect(commit.intent.path).toBe("new.md");
    expect(commit.intent.sourcePath).toBe("old.md");
    expect(commit.intent.expectedRemote).toEqual({
      exists: true,
      driveId: "remote-winner",
      eTag: "etag-remote-winner",
      size: 5,
      sha256Hash: HASH_B,
    });
    expect(commit.receipt.checkpoint).toEqual({
      baseUpserts: [winnerBase],
      baseRemovals: ["old.md"],
      remoteUpserts: [{
        path: "new.md",
        driveId: "remote-winner",
        parentId: scope.filesRootId,
        size: 5,
        mtime: 1_000,
        eTag: "etag-remote-winner",
        cTag: "ctag-remote-winner",
        sha256Hash: HASH_B,
        quickXorHash: "qx-1",
      }],
      remoteDeletes: ["old.md"],
      pendingConflictRemovals: ["c-1"],
      pendingDeleteRemovals: ["d-1"],
    });
    expect(commit.receipt.completedAt).toBe(600);
  });

  it("keeps the old fail-closed errors and their order for invalid steps", () => {
    const outer = intentV1({
      operationId: "op-bad",
      action: "renameRemote",
      path: "new.md",
      sourcePath: "old.md",
    });
    const stepOne = intentV1({ operationId: "op-bad-1", action: "upload", path: "new.md" });
    const stepTwo = intentV1({ operationId: "op-bad-2", action: "deleteRemote", path: "old.md" });

    // Missing step receipt is reported before path validation.
    expect(() =>
      buildFileConsolidationCommitV1(
        record(outer),
        {
          version: 2,
          kind: "file-consolidation",
          choice: "keep-local",
          factsDigest: HASH_C,
          selectedAt: 500,
          externalMutation: true,
          steps: [
            { intent: stepOne, receipt: receipt(stepOne, 1, {}) },
            { intent: stepTwo, receipt: null },
          ],
        },
        null,
      ),
    ).toThrow("File consolidation steps are incomplete: op-bad");

    // Step paths outside the record's two paths are rejected.
    const wrongStepTwo = intentV1({ operationId: "op-bad-2", action: "deleteRemote", path: "elsewhere.md" });
    expect(() =>
      buildFileConsolidationCommitV1(
        record(outer),
        settlement({
          choice: "keep-local",
          first: stepOne,
          second: wrongStepTwo,
          firstReceipt: receipt(stepOne, 1, { baseUpserts: [winnerBase] }),
          secondReceipt: receipt(wrongStepTwo, 1, {}),
        }),
        null,
      ),
    ).toThrow("File consolidation paths are incomplete: op-bad");

    // keep-remote needs the committed envelope for the remote winner facts.
    expect(() =>
      buildFileConsolidationCommitV1(
        record(outer),
        settlement({
          choice: "keep-remote",
          first: stepOne,
          second: stepTwo,
          firstReceipt: receipt(stepOne, 1, { baseUpserts: [winnerBase] }),
          secondReceipt: receipt(stepTwo, 1, {}),
        }),
        null,
      ),
    ).toThrow("File consolidation requires active V2 authority");
  });
});
