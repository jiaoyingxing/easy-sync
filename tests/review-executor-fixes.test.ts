// 2026-12-21 全仓深审 executor 修复回归：
// - P1 executor-a 内容分叉 move 的人工恢复（moveLocal / 本机仍在 source）
// - P1 executor-b 保留空壳 + 新远端空子文件夹
// - P2 E2 两侧都不存在的僵尸待确认冲突行
// - P2 E3 并发已落地恢复的共享计数漏计
// - P2 E4 执行期转待确认冲突的成功完成行
// - P2 D4 408 可重试缺口
import "fake-indexeddb/auto";

import { describe, expect, it, vi } from "vitest";
import {
  makeManualResolutionHarness,
  makeActiveV2State,
  makeMockAdapter,
  makeMockOneDrive,
  TEST_SYNC_SCOPE,
} from "./helpers/sync-safety-harness";
import {
  manifest,
  paths as statePaths,
  makeHarness as makeStateHarness,
} from "./helpers/state-manager-v2-harness";
import {
  createWebDavColdStartHarness,
  WEBDAV_COLD_START_USER_PATH,
} from "./helpers/webdav-cold-start-harness";
import { NUTSTORE_PROFILES } from "./helpers/webdav-sync-executor-harness";
import {
  failedUploadObservationRetryDelayMs,
  isNetworkClassFailure,
  isRetryableMutationRecoveryObservationError,
  SyncExecutor,
} from "../src/sync/sync-executor";
import type { SyncResult } from "../src/sync/sync-executor";
import { StateManager } from "../src/sync/state-manager";
import { SyncActionType } from "../src/sync/types";
import type {
  BaseFileEntry,
  FileConsolidationSettlementV2,
  LocalFileEntry,
  ManualMutationResolutionSnapshotV1,
  ManualMutationResolutionV1,
  MutationIntentV1,
  MutationLedgerEntryV1,
  MutationReceiptV1,
  RemoteFileEntry,
  SyncPlanItem,
} from "../src/sync/types";
import type { LocalScanner } from "../src/sync/local-scanner";
import { OneDriveError, OneDriveErrorType } from "../src/onedrive/types";
import { RemoteError, RemoteErrorType } from "../src/remote/errors";
import { projectRemoteIndexV2 } from "../src/sync/remote-index-v2";
import type { SyncStateEnvelopeV2 } from "../src/sync/state-envelope-v2";
import { sha256Hex } from "../src/crypto";

const encoder = new TextEncoder();

function bytesOf(text: string): ArrayBuffer {
  const bytes = encoder.encode(text);
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}

function sha256HexOfText(text: string): Promise<string> {
  return sha256Hex(bytesOf(text));
}

function makeRoundExecutor(args: {
  state: StateManager;
  entries: LocalFileEntry[];
  contents?: Record<string, string>;
  provider?: Record<string, unknown>;
}): SyncExecutor {
  return new SyncExecutor(
    makeMockOneDrive(args.provider ?? {}),
    {
      vault: {
        adapter: makeMockAdapter({
          readBinary: vi.fn(async (path: string) => {
            const text = args.contents?.[path];
            if (text === undefined) throw new Error(`missing local: ${path}`);
            return bytesOf(text);
          }),
        }),
        getFiles: vi.fn().mockReturnValue([]),
        getName: vi.fn().mockReturnValue("testVault"),
      },
      scanAll: vi.fn().mockResolvedValue({
        entries: args.entries,
        folders: [],
        folderScanComplete: true,
        folderScanFailures: [],
        skippedLarge: [],
        failedPaths: [],
        skippedCount: 0,
        complete: true,
      }),
      inspectFile: vi.fn(async (path: string) => {
        const entry = args.entries.find((candidate) => candidate.path === path);
        return entry
          ? { status: "present" as const, entry }
          : { status: "missing" as const };
      }),
      shouldSyncFolderPath: vi.fn().mockReturnValue(true),
    } as unknown as LocalScanner,
    args.state,
    "testVault",
  );
}

async function waitUntil(assertion: () => void, attempts = 40): Promise<void> {
  let lastError: unknown;
  for (let index = 0; index < attempts; index++) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
  throw lastError;
}

describe("P2 E2 — zombie pending conflict when both sides are gone", () => {
  it("retires a local-only conflict row after the local copy is deleted", async () => {
    const path = "local-only.md";
    const localBytes = bytesOf("local copy");
    const localHash = await sha256Hex(localBytes);
    const local: LocalFileEntry = {
      path,
      hash: localHash,
      size: localBytes.byteLength,
      mtime: 1,
      binary: false,
    };
    const scope = { ...TEST_SYNC_SCOPE, accountId: "account-id" };
    const removePendingConflict = vi.fn().mockResolvedValue(undefined);
    const addPendingConflict = vi.fn().mockResolvedValue(undefined);
    const state = makeActiveV2State([], [], {
      pendingConflicts: [{
        type: SyncActionType.Conflict,
        path,
        local,
        reason: "reason.remoteDeletedLocalModified",
        decisionToken: {
          version: 1,
          vaultName: "testVault",
          accountId: "account-id",
          scope,
          local: { exists: true, hash: localHash, size: local.size },
          remote: { exists: false },
          ancestorHash: null,
        },
      }],
      removePendingConflict,
      addPendingConflict,
    });
    // The local copy is gone now: only the row's stale snapshot remains.
    const executor = makeRoundExecutor({ state, entries: [] });

    await executor.resolveConflictKeepLocal(path);
    await waitUntil(() => expect(executor.isSideActionQueued(path)).toBe(false));

    expect(removePendingConflict).toHaveBeenCalledWith(path);
    expect(addPendingConflict).not.toHaveBeenCalled();
  });
});

describe("P2 E4 — execution-phase pending conflict completion semantics", () => {
  it("emits a conflict completion, not an upload success row, when an upload turns into a pending conflict", async () => {
    const path = "raced.md";
    const localText = "local";
    const remoteText = "cloud";
    const localHash = await sha256HexOfText(localText);
    const remoteHash = await sha256HexOfText(remoteText);
    const local: LocalFileEntry = {
      path,
      hash: localHash,
      size: bytesOf(localText).byteLength,
      mtime: 1,
      binary: false,
    };
    const remoteBefore: RemoteFileEntry = {
      path,
      driveId: "remote-raced",
      parentId: TEST_SYNC_SCOPE.filesRootId,
      size: bytesOf("old-cloud").byteLength,
      mtime: 1,
      eTag: "etag-old",
      cTag: "ctag-old",
      sha256Hash: "11".repeat(32),
    };
    const base: BaseFileEntry = {
      path,
      hash: "11".repeat(32),
      size: remoteBefore.size,
      eTag: remoteBefore.eTag,
    };
    const state = makeActiveV2State([remoteBefore], [base]);
    const uploadFile = vi.fn().mockRejectedValue(
      new OneDriveError(OneDriveErrorType.PreconditionFailed, "raced", 412),
    );
    const freshRemote = {
      driveId: remoteBefore.driveId,
      parentId: remoteBefore.parentId,
      size: bytesOf(remoteText).byteLength,
      mtime: 2,
      eTag: "etag-new",
      cTag: "ctag-new",
      sha256Hash: remoteHash,
    };
    const executor = makeRoundExecutor({
      state,
      entries: [local],
      contents: { [path]: localText },
      provider: {
        uploadFile,
        getFileMetadata: vi.fn(async (_vault: string, candidate: string) =>
          candidate === path ? freshRemote : null),
      },
    });
    const onFileComplete = vi.fn();

    const result = await executor.run("manual", { onFileComplete });

    expect(result.conflicts).toBe(1);
    expect(result.uploaded).toBe(0);
    expect(uploadFile).toHaveBeenCalledOnce();
    expect(state.pendingConflicts).toEqual([
      expect.objectContaining({ path, type: SyncActionType.Conflict }),
    ]);
    // The only completion row for this path is the conflict row. The old
    // behavior emitted a successful Upload row for the same pending conflict.
    const completions = onFileComplete.mock.calls.filter(
      (call) => call[0] === path,
    );
    expect(completions).toHaveLength(1);
    expect(completions[0]![1]).toBe(SyncActionType.Conflict);
    expect(completions[0]![2]).toBe(true);
  });
});

describe("P2 E3 — concurrent applied-mutation recovery counters", () => {
  it("counts both recovered applied uploads even when their recoveries overlap", async () => {
    const localTexts: Record<string, string> = {
      "lost-a.md": "alpha",
      "lost-b.md": "beta",
    };
    const entries: LocalFileEntry[] = [];
    for (const [path, text] of Object.entries(localTexts)) {
      const bytes = bytesOf(text);
      entries.push({
        path,
        hash: await sha256HexOfText(text),
        size: bytes.byteLength,
        mtime: 1,
        binary: false,
      });
    }
    const state = makeActiveV2State([], []);
    const seen = new Set<string>();
    const waiters: Array<() => void> = [];
    const remoteFor = (path: string) => {
      const entry = entries.find((candidate) => candidate.path === path)!;
      return {
        path,
        driveId: `uploaded-${path}`,
        parentId: TEST_SYNC_SCOPE.filesRootId,
        size: entry.size,
        mtime: 2,
        eTag: `etag-${path}`,
        cTag: `ctag-${path}`,
        sha256Hash: entry.hash,
      };
    };
    const getFileMetadata = vi.fn(async (_vault: string, path: string) => {
      if (!seen.has(path)) {
        seen.add(path);
        // Hold both recovery observations until both workers are in flight so
        // the two "applied" settlements overlap like the production pool.
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
          if (waiters.length === 2) {
            for (const release of waiters.splice(0)) release();
          }
        });
      }
      return remoteFor(path);
    });
    const uploadFile = vi.fn().mockRejectedValue(
      new OneDriveError(OneDriveErrorType.NetworkError, "response lost"),
    );
    const executor = makeRoundExecutor({
      state,
      entries,
      contents: localTexts,
      provider: {
        uploadFile,
        getFileMetadata,
        getDelta: vi.fn().mockResolvedValue({
          value: [],
          "@odata.deltaLink": "https://graph.example/delta-lost-uploads",
        }),
      },
    });

    const result = await executor.run("auto", {});

    expect(uploadFile).toHaveBeenCalledTimes(2);
    expect(seen.size).toBe(2);
    expect(result.errors).toBe(0);
    expect(result.uploaded).toBe(2);
    expect(state.mutationLedger).toEqual([]);
    expect(state.baseSnapshot.map((entry) => entry.path).sort()).toEqual([
      "lost-a.md",
      "lost-b.md",
    ]);
  });

  it("counts folder-create, cleanup-delete and folder-delete settlements once each even after a sibling already bumped the shared counter", async () => {
    const state = makeActiveV2State([], []);
    const executor = makeRoundExecutor({ state, entries: [] });
    const epoch = (executor as unknown as {
      lifecycle: { capture(): number };
    }).lifecycle.capture();
    const settle = (
      item: SyncPlanItem,
      result: SyncResult,
      overrides: Partial<{
        isFolderCreate: (candidate: SyncPlanItem) => boolean;
        isFolderMove: (candidate: SyncPlanItem) => boolean;
        isFolderDelete: (candidate: SyncPlanItem) => boolean;
        automaticHandlingPolicy: {
          autoDeleteLocalFiles: boolean;
          mergeNonOverlappingText: boolean;
        };
      }> = {},
    ) => (executor as unknown as {
      settleAppliedMutationRecovery(args: Record<string, unknown>): Promise<{
        cancelled: boolean;
      }>;
    }).settleAppliedMutationRecovery({
      operationEpoch: epoch,
      result,
      transferMetrics: null,
      transferOutcome: null,
      item,
      metrics: {
        uploadBytes: 0,
        automaticHandling: { deleteLocal: { completed: 0 } },
      },
      fileSize: 1,
      automaticHandlingPolicy: {
        autoDeleteLocalFiles: false,
        mergeNonOverlappingText: false,
      },
      automaticDeleteCompleted: false,
      isFolderCreate: (candidate: SyncPlanItem) =>
        candidate.type === SyncActionType.CreateRemoteFolder,
      isFolderMove: () => false,
      isFolderDelete: (candidate: SyncPlanItem) =>
        candidate.type === SyncActionType.DeleteRemoteFolder,
      resolvedIssuePaths: new Set<string>(),
      ...overrides,
    });
    const emptyResult = (): SyncResult => ({
      success: false,
      uploaded: 0,
      downloaded: 0,
      deleted: 0,
      conflicts: 0,
      remoteDeletePending: 0,
      deferred: 0,
      skippedLarge: 0,
      skippedIgnored: 0,
      skippedInvalidName: 0,
      errors: 0,
      authExpired: false,
      message: "",
    });

    // Two folder creates settle one after the other while the shared counter
    // already reflects the first worker: the second must still count.
    const createResult = emptyResult();
    const createA: SyncPlanItem = {
      type: SyncActionType.CreateRemoteFolder,
      path: "a",
    };
    const createB: SyncPlanItem = {
      type: SyncActionType.CreateRemoteFolder,
      path: "b",
    };
    await settle(createA, createResult);
    expect(createResult.foldersCreated).toBe(1);
    await settle(createB, createResult);
    expect(createResult.foldersCreated).toBe(2);
    // Settling the same item again is idempotent.
    await settle(createA, createResult);
    expect(createResult.foldersCreated).toBe(2);

    // Cleanup delete wave: two DeleteLocal items settling back to back.
    const deleteResult = emptyResult();
    const deleteA: SyncPlanItem = {
      type: SyncActionType.DeleteLocal,
      path: "gone-a.md",
    };
    const deleteB: SyncPlanItem = {
      type: SyncActionType.DeleteLocal,
      path: "gone-b.md",
    };
    await settle(deleteA, deleteResult);
    await settle(deleteB, deleteResult);
    expect(deleteResult.deleted).toBe(2);

    // Folder delete branch follows the same shared rule.
    const folderDeleteResult = emptyResult();
    await settle(
      { type: SyncActionType.DeleteRemoteFolder, path: "dir-a" },
      folderDeleteResult,
    );
    await settle(
      { type: SyncActionType.DeleteRemoteFolder, path: "dir-b" },
      folderDeleteResult,
    );
    expect(folderDeleteResult.foldersDeleted).toBe(2);
  });
});

describe("P2 D4 — HTTP 408 is retryable like the rest of the network class", () => {
  const timeoutError = () =>
    new RemoteError(RemoteErrorType.Unknown, "request timed out", 408);

  it("classifies 408 as retryable in the mutation-recovery observation and failed-upload helpers", () => {
    const error = timeoutError();
    expect(isNetworkClassFailure(error)).toBe(true);
    expect(isRetryableMutationRecoveryObservationError(error)).toBe(true);
    expect(failedUploadObservationRetryDelayMs(error, 0)).toBe(500);
    expect(failedUploadObservationRetryDelayMs(error, 1)).toBe(1_500);
    expect(failedUploadObservationRetryDelayMs(error, 2)).toBeNull();
    // A permanent answer keeps its final classification.
    const badRequest = new RemoteError(RemoteErrorType.Unknown, "bad request", 400);
    expect(isNetworkClassFailure(badRequest)).toBe(false);
    expect(isRetryableMutationRecoveryObservationError(badRequest)).toBe(false);
    expect(failedUploadObservationRetryDelayMs(badRequest, 0)).toBeNull();
  });

  it("keeps the next automatic round after a 408 on the ordinary remote read", async () => {
    const state = makeActiveV2State([], []);
    const executor = makeRoundExecutor({
      state,
      entries: [],
      provider: {
        getDelta: vi.fn().mockRejectedValue(
          new OneDriveError(OneDriveErrorType.Unknown, "request timed out", 408),
        ),
      },
    });

    const result = await executor.run("auto", {});

    expect(result).toMatchObject({
      success: false,
      errors: 1,
      message: "result.remoteReadUnavailable",
      disposition: {
        kind: "retryable-observation",
        phase: "remotePrepare",
        code: "ordinary-remote-read-unavailable",
        retry: "next-sync",
        component: "ordinary-remote",
      },
    });
    expect(result.uploaded).toBe(0);
    expect(result.downloaded).toBe(0);
    expect(state.mutationLedger).toEqual([]);
  });
});

describe("P1 executor-b — retained empty collection with a new remote empty subfolder", () => {
  it("invalidates the retained shell when another device adds an empty child folder", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...NUTSTORE_PROFILES, "no-collection-etag"],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello webdav\n",
        "docs/a.md": "alpha",
      },
      localFolders: ["docs"],
    });
    try {
      expect((await harness.runRound("manual")).message)
        .toBe("result.pausedForReview");
      const initial = await harness.confirmRound(
        harness.state.planReviewAuthorization!,
      );
      expect(initial).toMatchObject({ success: true, errors: 0, uploaded: 2 });

      // Local folder deleted; Nutstore keeps an empty remote shell remembered
      // as a retained empty collection.
      harness.deleteLocal("docs/a.md");
      harness.localFolderPaths.delete("docs");
      const deleted = await harness.runRound("manual");
      expect(deleted).toMatchObject({
        success: true,
        errors: 0,
        foldersDeleted: 1,
      });
      expect(harness.remoteSnapshot(`${harness.fake.rootPath}/docs`))
        .toMatchObject({ kind: "collection" });
      expect(harness.state.retainedEmptyCollections
        .some((entry) => entry.path === "docs")).toBe(true);

      // Another device adds an empty subfolder below the retained shell.
      harness.fake.seedCollection(`${harness.fake.rootPath}/docs/sub`);

      const revived = await harness.runRound("manual");
      const diagText = JSON.stringify(harness.diagErrors);
      expect(diagText).not.toContain("Remote hierarchy missing parent");
      expect(revived.errors).toBe(0);
      expect(revived.success).toBe(true);
      expect(harness.state.retainedEmptyCollections
        .some((entry) => entry.path === "docs")).toBe(false);
      expect(harness.localFolderPaths.has("docs")).toBe(true);
      expect(harness.localFolderPaths.has("docs/sub")).toBe(true);

      // The next round has no hierarchy failure and stays converged.
      const next = await harness.runRound("manual");
      expect(JSON.stringify(harness.diagErrors))
        .not.toContain("Remote hierarchy missing parent");
      expect(next).toMatchObject({
        success: true,
        errors: 0,
        foldersCreated: 0,
        foldersDeleted: 0,
      });
    } finally {
      await harness.dispose();
    }
  }, 120_000);
});

describe("P1 executor-a — content-diverged move manual recovery", () => {
  const moveScope = { ...TEST_SYNC_SCOPE, accountId: "account-id" };

  async function executorScenario() {
    return await makeManualResolutionHarness({
      sourcePath: "old.md",
      path: "new.md",
      action: "moveLocal",
      local: { "old.md": "local" },
      remote: { "new.md": "cloud" },
    });
  }

  type ExecutorPrivate = {
    lifecycle: { capture(): number };
    buildManualMutationResolution(
      record: MutationLedgerEntryV1,
      snapshot: ManualMutationResolutionSnapshotV1,
      choice: "keep-local" | "keep-remote",
    ): Promise<ManualMutationResolutionV1 | FileConsolidationSettlementV2 | null>;
    executeManualMutationIntentWithCanonicalExecutor(
      intent: MutationIntentV1,
      operationEpoch: number,
    ): Promise<MutationReceiptV1["checkpoint"]>;
  };

  async function buildScenario(choice: "keep-local" | "keep-remote") {
    const harness = await executorScenario();
    // Capture before the steps run: step 2 deletes the losing copy.
    const remoteBefore = harness.remoteFiles.get("new.md")!.entry;
    const record = structuredClone(
      harness.state.mutationLedger[0],
    ) as MutationLedgerEntryV1;
    const snapshot = await harness.executor.getMutationRecoveryResolutionSnapshot();
    expect(snapshot).not.toBeNull();
    const priv = harness.executor as unknown as ExecutorPrivate;
    const resolution = await priv.buildManualMutationResolution(
      record,
      snapshot!,
      choice,
    );
    expect(resolution).not.toBeNull();
    const settlement = resolution as FileConsolidationSettlementV2;
    const epoch = priv.lifecycle.capture();
    const receipts: MutationReceiptV1[] = [];
    for (const step of settlement.steps) {
      const checkpoint = await priv.executeManualMutationIntentWithCanonicalExecutor(
        step.intent,
        epoch,
      );
      receipts.push({
        version: 1,
        operationId: step.intent.operationId,
        completedAt: Date.now(),
        checkpoint,
      });
    }
    return {
      harness,
      record,
      snapshot: snapshot!,
      settlement,
      receipts,
      remoteBefore,
    };
  }

  function moveLocalEnvelope(
    remote: RemoteFileEntry,
  ): SyncStateEnvelopeV2 {
    return {
      meta: {
        schemaVersion: 2,
        lifecycleEpoch: 2,
        commitSeq: 3,
        committedAt: 3,
      },
      scope: moveScope,
      remoteIndex: {
        schemaVersion: 2,
        filesRootId: moveScope.filesRootId,
        cursorRevision: 1,
        deltaLink: "delta-1",
        complete: true,
        itemsById: {
          [remote.driveId]: {
            id: remote.driveId,
            parentId: moveScope.filesRootId,
            name: "new.md",
            kind: "file",
            size: remote.size,
            mtime: remote.mtime,
            eTag: remote.eTag,
            cTag: remote.cTag,
            contentHash: remote.sha256Hash,
          },
        },
      },
      anchors: {
        schemaVersion: 2,
        byAnchorId: {
          [`file:${remote.driveId}`]: {
            anchorId: `file:${remote.driveId}`,
            remoteId: remote.driveId,
            lastPath: "old.md",
            contentHash: remote.sha256Hash,
            size: remote.size,
            remoteETag: remote.eTag,
            confirmedAt: 1,
            confirmedBy: "equal-read",
          },
        },
      },
    };
  }

  async function commitIntoRealState(args: {
    record: MutationLedgerEntryV1;
    settlement: FileConsolidationSettlementV2;
    receipts: MutationReceiptV1[];
    remote: RemoteFileEntry;
  }): Promise<StateManager> {
    const harness = makeStateHarness();
    harness.files.set(
      statePaths.stateV2ManifestFile,
      JSON.stringify({ ...manifest(), scope: moveScope }),
    );
    harness.files.set(
      statePaths.stateV2File,
      JSON.stringify(moveLocalEnvelope(args.remote)),
    );
    const state = new StateManager(harness.plugin);
    await state.load();
    await state.beginMutationIntent(args.record.intent);
    expect(state.mutationLedger).toHaveLength(1);

    await expect(state.attachManualMutationResolution(
      structuredClone(state.mutationLedger[0]),
      args.settlement,
    )).resolves.toBe(true);
    for (const [index, receipt] of args.receipts.entries()) {
      await state.recordFileConsolidationStepReceipt(
        args.record.intent.operationId,
        index as 0 | 1,
        receipt,
      );
    }
    await state.commitManualMutationResolutionCheckpoint(
      args.record.intent.operationId,
    );
    return state;
  }

  it("keeps the local copy at the source path for keep-local on a moveLocal record", async () => {
    const scenario = await buildScenario("keep-local");
    const { settlement, receipts, remoteBefore } = scenario;
    const localHash = await sha256HexOfText("local");

    expect(settlement).toMatchObject({
      version: 2,
      kind: "file-consolidation",
      choice: "keep-local",
    });
    expect(settlement.steps[0].intent).toMatchObject({
      action: "upload",
      path: "old.md",
      expectedLocal: { exists: true, hash: localHash, size: 5 },
      expectedRemote: { exists: false },
    });
    expect(settlement.steps[1].intent).toMatchObject({
      action: "deleteRemote",
      path: "new.md",
      expectedLocal: { exists: false },
      expectedRemote: {
        exists: true,
        driveId: remoteBefore.driveId,
        eTag: remoteBefore.eTag,
      },
    });
    expect(settlement.steps.some((step) => step.intent.sourcePath !== undefined))
      .toBe(false);

    // The real step receipts follow the kept/loser paths, not the record's
    // fixed path/sourcePath roles.
    expect(receipts[0].checkpoint.baseUpserts).toEqual([
      expect.objectContaining({ path: "old.md", hash: localHash }),
    ]);
    expect(receipts[0].checkpoint.remoteUpserts).toEqual([
      expect.objectContaining({ path: "old.md" }),
    ]);
    expect(receipts[1].checkpoint.baseRemovals).toEqual(["new.md"]);
    expect(receipts[1].checkpoint.remoteDeletes).toEqual(["new.md"]);

    const state = await commitIntoRealState({
      record: scenario.record,
      settlement,
      receipts,
      remote: remoteBefore,
    });

    expect(state.mutationLedger).toEqual([]);
    expect(state.baseSnapshot).toEqual([
      expect.objectContaining({ path: "old.md", hash: localHash }),
    ]);
    expect(state.remoteSnapshot).toEqual([
      expect.objectContaining({ path: "old.md" }),
    ]);
    expect(state.manualMutationResolutionAudit.slice(-1)[0]).toMatchObject({
      choice: "keep-local",
      path: "old.md",
      action: "upload",
    });
  });

  it("keeps the remote copy at the target path for keep-remote on a moveLocal record", async () => {
    const scenario = await buildScenario("keep-remote");
    const { settlement, receipts, remoteBefore } = scenario;
    const remoteHash = await sha256HexOfText("cloud");
    const localHash = await sha256HexOfText("local");

    expect(settlement).toMatchObject({
      version: 2,
      kind: "file-consolidation",
      choice: "keep-remote",
    });
    expect(settlement.steps[0].intent).toMatchObject({
      action: "download",
      path: "new.md",
      expectedLocal: { exists: false },
      expectedRemote: {
        exists: true,
        driveId: remoteBefore.driveId,
        eTag: remoteBefore.eTag,
      },
    });
    expect(settlement.steps[1].intent).toMatchObject({
      action: "deleteLocal",
      path: "old.md",
      expectedLocal: { exists: true, hash: localHash, size: 5 },
      expectedRemote: { exists: false },
    });
    expect(settlement.steps.some((step) => step.intent.sourcePath !== undefined))
      .toBe(false);

    expect(receipts[0].checkpoint.baseUpserts).toEqual([
      expect.objectContaining({ path: "new.md", hash: remoteHash }),
    ]);
    expect(receipts[1].checkpoint.baseRemovals).toEqual(["old.md"]);

    const state = await commitIntoRealState({
      record: scenario.record,
      settlement,
      receipts,
      remote: remoteBefore,
    });

    expect(state.mutationLedger).toEqual([]);
    expect(state.baseSnapshot).toEqual([
      expect.objectContaining({ path: "new.md", hash: remoteHash }),
    ]);
    const committed = state.getCommittedV2Envelope()!;
    const remotePaths = [...projectRemoteIndexV2(committed.remoteIndex).values()];
    expect(remotePaths).toEqual(["new.md"]);
    expect(state.manualMutationResolutionAudit.slice(-1)[0]).toMatchObject({
      choice: "keep-remote",
      path: "new.md",
      action: "upload",
    });
  });
});
