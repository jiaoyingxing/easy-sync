// 实测探针：2026-12-05 诊断报告事实记录中的五项机制，
// 直接在当前源码上运行真实实现，不模拟内部结论。
import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import type { Vault } from "obsidian";
import { StateManager } from "../src/sync/state-manager";
import { MutationReceiptEvidenceError } from "../src/sync/conservative-reset-recovery";
import { SyncExecutor } from "../src/sync/sync-executor";
import { LocalScanner } from "../src/sync/local-scanner";
import { RemoteError, RemoteErrorType } from "../src/remote/errors";
import { isOrdinaryFileRecoveryRecord } from "../src/sync/conservative-reset-recovery";
import type {
  LocalFileEntry,
  MutationIntentV1,
  MutationLedgerEntryV1,
  MutationReceiptV1,
} from "../src/sync/types";
import { sha256Hex } from "../src/crypto";
import {
  hashB,
  makeHarness,
  scope,
  uploadMutation,
  uploadMutationAt,
} from "./helpers/state-manager-v2-harness";
import {
  TEST_SYNC_SCOPE,
  driveItem,
  makeActiveV2State,
  makeMockAdapter,
  makeMockOneDrive,
} from "./helpers/sync-safety-harness";

describe("实测：批量回执写入的原子性", () => {  it("同一批里一条回执被拒，排在前面的有效回执也不会落盘", async () => {
    const harness = makeHarness();
    const state = new StateManager(harness.plugin);
    await state.load();
    const first = uploadMutationAt(1);
    const second = uploadMutationAt(2);
    await state.beginMutationIntent(first.intent);
    await state.beginMutationIntent(second.intent);
    // 形状门拒绝：base upsert 的 path 不等于 intent.path。
    const rejected: MutationReceiptV1 = structuredClone(second.receipt);
    rejected.checkpoint.baseUpserts[0]!.path = "Wrong/path.md";

    await expect(
      state.recordMutationReceipts([first.receipt, rejected]),
    ).rejects.toThrow("Mutation receipt evidence is invalid");

    // 整批回滚：连排在前面的有效回执也没有进入内存账本。
    expect(state.mutationLedger.map((record) => record.receipt)).toEqual([
      null,
      null,
    ]);
    // 也没有进入持久账本：重新加载后仍是两条 intent-only 记录。
    const reloaded = new StateManager(harness.plugin);
    await reloaded.load();
    expect(reloaded.mutationLedger.map((record) => record.receipt)).toEqual([
      null,
      null,
    ]);

    // 对照：把同一条有效回执单独写入则成功，说明它被挡住只因同批还有坏成员。
    await state.recordMutationReceipt(first.receipt);
    expect(state.mutationLedger[0]?.receipt).toEqual(first.receipt);
    expect(state.mutationLedger[1]?.receipt).toBeNull();
  });

  it("真实上传轮次里身份被替换的回执被拒后，按状态重绑结算而不是整轮 blocked", async () => {
    const encoder = new TextEncoder();
    const oldBytes = encoder.encode("old");
    const newBytes = encoder.encode("new");
    const oldHash = await sha256Hex(oldBytes);
    const newHash = await sha256Hex(newBytes);
    const path = "note.md";
    const oldRemote = {
      path,
      driveId: "old-id",
      parentId: TEST_SYNC_SCOPE.filesRootId,
      size: oldBytes.byteLength,
      mtime: 1,
      eTag: "etag-old",
      cTag: "ctag-old",
      sha256Hash: oldHash,
    };
    const newRemote = {
      ...oldRemote,
      driveId: "new-id",
      mtime: 2,
      eTag: "etag-new",
      cTag: "ctag-new",
      sha256Hash: newHash,
    };
    const state = makeActiveV2State(
      [oldRemote],
      [{ path, hash: oldHash, size: oldBytes.byteLength, eTag: "etag-old" }],
      { staleFileAnchors: [{ path, remoteId: "old-id", eTag: "etag-old" }] },
    );
    const gateError = new MutationReceiptEvidenceError(
      "Mutation receipt evidence is invalid (record shape is not an ordinary file recovery record): live-identity-replaced",
    );
    (state as unknown as {
      recordMutationReceipts: (receipts: readonly MutationReceiptV1[]) => Promise<void>;
    }).recordMutationReceipts = vi.fn(async () => {
      throw gateError;
    });
    (state as unknown as {
      recordMutationReceipt: (receipt: MutationReceiptV1) => Promise<void>;
    }).recordMutationReceipt = vi.fn(async () => {
      throw gateError;
    });
    (state as unknown as {
      recordMutationReceiptsResilient: (
        receipts: readonly MutationReceiptV1[],
      ) => Promise<ReadonlySet<string>>;
    }).recordMutationReceiptsResilient = vi.fn(async (receipts) =>
      new Set(receipts.map((receipt) => receipt.operationId)));
    const uploadFile = vi.fn().mockResolvedValue({
      id: newRemote.driveId,
      eTag: newRemote.eTag,
      cTag: newRemote.cTag,
      size: newRemote.size,
      parentReference: { id: TEST_SYNC_SCOPE.filesRootId },
      file: { hashes: { sha256Hash: newHash } },
      lastModifiedDateTime: new Date(2).toISOString(),
    });
    const local: LocalFileEntry = {
      path,
      hash: newHash,
      size: newBytes.byteLength,
      mtime: 3,
      binary: false,
    };
    const executor = new SyncExecutor(
      makeMockOneDrive({
        uploadFile,
        getFileMetadata: vi.fn().mockResolvedValue(newRemote),
        getDriveItemMetadataById: vi.fn().mockResolvedValue(null),
        getDelta: vi.fn().mockResolvedValue({
          value: [driveItem(path, oldHash, {
            id: oldRemote.driveId,
            eTag: oldRemote.eTag,
            cTag: oldRemote.cTag,
          })],
          "@odata.deltaLink": "https://graph.example/delta-live-identity",
        }),
      }),
      {
        vault: {
          adapter: makeMockAdapter({
            readBinary: vi.fn().mockResolvedValue(newBytes.buffer),
          }),
          getFiles: vi.fn().mockReturnValue([]),
          getName: vi.fn().mockReturnValue("testVault"),
        },
        scanAll: vi.fn().mockResolvedValue({
          entries: [local],
          folders: [],
          folderScanComplete: true,
          skippedLarge: [],
          failedPaths: [],
          skippedCount: 0,
          complete: true,
        }),
        inspectFile: vi.fn().mockResolvedValue({ status: "present", entry: local }),
        shouldSyncFolderPath: vi.fn().mockReturnValue(true),
      } as never,
      state,
      "testVault",
    );

    const result = await executor.run("manual", {});

    expect(uploadFile).toHaveBeenCalledOnce();
    expect(result.success).toBe(true);
    expect(result.mutationRecovery).toBeUndefined();
    expect(state.mutationLedger).toEqual([]);
    expect(state.baseSnapshot).toContainEqual({
      path,
      hash: newHash,
      size: newBytes.byteLength,
      eTag: "etag-new",
    });
    expect(
      Object.values(state.getCommittedV2Envelope().anchors.byAnchorId)
        .find((anchor) => anchor.lastPath === path)?.remoteId,
    ).toBe("new-id");
  });

  it("批写被拒后逐条重写：有效回执被接受，身份替换记录走重绑", async () => {
    const first = uploadMutationAt(1);
    const second = uploadMutationAt(2);
    const gateError = new MutationReceiptEvidenceError(
      "Mutation receipt evidence is invalid (record shape is not an ordinary file recovery record): batch-fallback",
    );
    const host = {
      state: {
        mutationLedger: [
          { intent: first.intent, receipt: null },
          { intent: second.intent, receipt: null },
        ],
        recordMutationReceipts: vi.fn(async () => {
          throw gateError;
        }),
        recordMutationReceiptsResilient: vi.fn(async () =>
          new Set([second.intent.operationId])),
      },
      diag: { warn: vi.fn(), log: vi.fn(), error: vi.fn() },
      trySettleReplacedIdentityUpload: vi.fn(
        async (record: MutationLedgerEntryV1) =>
          record.intent.operationId === second.intent.operationId,
      ),
      isolatableMutationRecoveryRecords: vi.fn(() => null),
      detachUploadEffects: vi.fn(),
      run: { isolatedNewRecoveryOperationIds: [] as string[] },
      result: {} as Record<string, unknown>,
      syncScope: scope,
    };
    const helper = (
      SyncExecutor.prototype as unknown as {
        recordUploadBatchReceiptsWithIdentityRebind(
          this: unknown,
          args: {
            receipts: readonly MutationReceiptV1[];
            operationEpoch: number;
            run: { isolatedNewRecoveryOperationIds: string[] };
            result: Record<string, unknown>;
            syncScope: typeof scope;
          },
        ): Promise<ReadonlySet<string>>;
      }
    ).recordUploadBatchReceiptsWithIdentityRebind;

    const detached = await helper.call(host, {
      receipts: [first.receipt, second.receipt],
      operationEpoch: 1,
      run: host.run,
      result: host.result,
      syncScope: host.syncScope,
    });

    expect([...detached]).toEqual([second.intent.operationId]);
    expect(host.state.recordMutationReceiptsResilient).toHaveBeenCalledOnce();
    expect(host.trySettleReplacedIdentityUpload).toHaveBeenCalledOnce();
    expect(host.trySettleReplacedIdentityUpload.mock.calls[0]?.[0])
      .toMatchObject({
        intent: { operationId: second.intent.operationId },
      });
    expect(host.diag.warn).toHaveBeenCalled();
  });

  it("批写被拒且无法重绑时仍按原门错误失败关闭", async () => {
    const mutation = uploadMutationAt(1);
    const gateError = new MutationReceiptEvidenceError(
      "Mutation receipt evidence is invalid (record shape is not an ordinary file recovery record): batch-fallback-refused",
    );
    const host = {
      state: {
        mutationLedger: [{ intent: mutation.intent, receipt: null }],
        recordMutationReceipts: vi.fn(async () => {
          throw gateError;
        }),
        recordMutationReceiptsResilient: vi.fn(async () =>
          new Set([mutation.intent.operationId])),
      },
      diag: { warn: vi.fn(), log: vi.fn(), error: vi.fn() },
      trySettleReplacedIdentityUpload: vi.fn(async () => false),
      isolatableMutationRecoveryRecords: vi.fn(() => null),
      detachUploadEffects: vi.fn(),
      run: { isolatedNewRecoveryOperationIds: [] as string[] },
      result: {} as Record<string, unknown>,
      syncScope: scope,
    };
    const helper = (
      SyncExecutor.prototype as unknown as {
        recordUploadBatchReceiptsWithIdentityRebind(
          this: unknown,
          args: {
            receipts: readonly MutationReceiptV1[];
            operationEpoch: number;
            run: { isolatedNewRecoveryOperationIds: string[] };
            result: Record<string, unknown>;
            syncScope: typeof scope;
          },
        ): Promise<ReadonlySet<string>>;
      }
    ).recordUploadBatchReceiptsWithIdentityRebind;

    await expect(helper.call(host, {
      receipts: [mutation.receipt],
      operationEpoch: 1,
      run: host.run,
      result: host.result,
      syncScope: host.syncScope,
    })).rejects.toBe(gateError);
  });

  it("批写被拒、无法重绑但记录可隔离时，不再让整轮失败", async () => {
    const mutation = uploadMutationAt(1);
    const gateError = new MutationReceiptEvidenceError(
      "Mutation receipt evidence is invalid (record shape is not an ordinary file recovery record): batch-fallback-isolate",
    );
    const record: MutationLedgerEntryV1 = {
      intent: mutation.intent,
      receipt: null,
    };
    const host = {
      state: {
        mutationLedger: [record],
        recordMutationReceipts: vi.fn(async () => {
          throw gateError;
        }),
        recordMutationReceiptsResilient: vi.fn(async () =>
          new Set([mutation.intent.operationId])),
      },
      diag: { warn: vi.fn(), log: vi.fn(), error: vi.fn() },
      trySettleReplacedIdentityUpload: vi.fn(async () => false),
      isolatableMutationRecoveryRecords: vi.fn(() => ({
        records: [record],
        capsuleCounts: { "ordinary-file-bounded-receipt": 1 },
      })),
      detachUploadEffects: vi.fn(),
      run: { isolatedNewRecoveryOperationIds: [] as string[] },
      result: {} as Record<string, unknown>,
      syncScope: scope,
    };
    const helper = (
      SyncExecutor.prototype as unknown as {
        recordUploadBatchReceiptsWithIdentityRebind(
          this: unknown,
          args: {
            receipts: readonly MutationReceiptV1[];
            operationEpoch: number;
            run: { isolatedNewRecoveryOperationIds: string[] };
            result: Record<string, unknown>;
            syncScope: typeof scope;
          },
        ): Promise<ReadonlySet<string>>;
      }
    ).recordUploadBatchReceiptsWithIdentityRebind;

    const detached = await helper.call(host, {
      receipts: [mutation.receipt],
      operationEpoch: 1,
      run: host.run,
      result: host.result,
      syncScope: host.syncScope,
    });

    expect([...detached]).toEqual([mutation.intent.operationId]);
    expect(host.run.isolatedNewRecoveryOperationIds)
      .toEqual([mutation.intent.operationId]);
    expect(host.result.mutationRecovery).toMatchObject({
      state: "blocked",
      blockReason: "state-unavailable",
      isolated: true,
    });
  });

  it("真实上传轮次里回执批写被拒且无法重绑时，记录被隔离而不是整轮失败", async () => {
    const content = new Uint8Array([1, 2, 3]).buffer;
    const hash = await sha256Hex(content);
    const local: LocalFileEntry = {
      path: "new.md",
      hash,
      size: content.byteLength,
      mtime: 1,
      binary: false,
    };
    const ledger: MutationLedgerEntryV1[] = [];
    const gateError = new MutationReceiptEvidenceError(
      "Mutation receipt evidence is invalid (record shape is not an ordinary file recovery record): upload-gate-e2e",
    );
    const state = makeActiveV2State([], [], {
      mutationLedger: ledger,
    });
    // 夹具在 overrides 之后会重装这两个方法，故在返回后替换。
    (state as unknown as {
      recordMutationReceipts: (receipts: readonly MutationReceiptV1[]) => Promise<void>;
    }).recordMutationReceipts = vi.fn(async () => {
      // 真实 StateManager 在拒收前，intent 已由 beginMutationIntents 落账；
      // 夹具的 beginMutationIntents 已把它写进 ledger，这里只制造拒收。
      throw gateError;
    });
    // 单条路径必须与批写同样拒收，才能覆盖真实 StateManager 的门。
    (state as unknown as {
      recordMutationReceipt: (receipt: MutationReceiptV1) => Promise<void>;
    }).recordMutationReceipt = vi.fn(async () => {
      throw gateError;
    });
    (state as unknown as {
      recordMutationReceiptsResilient: (
        receipts: readonly MutationReceiptV1[],
      ) => Promise<ReadonlySet<string>>;
    }).recordMutationReceiptsResilient = vi.fn(async (receipts) =>
      new Set(receipts.map((receipt) => receipt.operationId)));
    const uploadedRemote = {
      path: local.path,
      driveId: "uploaded-file",
      parentId: TEST_SYNC_SCOPE.filesRootId,
      size: local.size,
      mtime: 2,
      eTag: "etag-uploaded",
      cTag: "ctag-uploaded",
      sha256Hash: hash,
    };
    let uploaded = false;
    const uploadFile = vi.fn().mockImplementation(async () => {
      uploaded = true;
      return {
        id: uploadedRemote.driveId,
        eTag: uploadedRemote.eTag,
        cTag: uploadedRemote.cTag,
        size: local.size,
        parentReference: { id: TEST_SYNC_SCOPE.filesRootId },
        file: { hashes: { sha256Hash: hash } },
      };
    });
    const executor = new SyncExecutor(
      makeMockOneDrive({
        uploadFile,
        getFileMetadata: vi.fn(async () =>
          uploaded ? uploadedRemote : null),
        getDelta: vi.fn(async () => ({
          value: uploaded
            ? [driveItem(local.path, hash, {
                id: uploadedRemote.driveId,
                eTag: uploadedRemote.eTag,
                cTag: uploadedRemote.cTag,
              })]
            : [],
          "@odata.deltaLink": "https://graph.example/delta-gate-e2e",
        })),
      }),
      {
        vault: {
          adapter: makeMockAdapter({
            readBinary: vi.fn().mockResolvedValue(content),
          }),
          getFiles: vi.fn().mockReturnValue([]),
          getName: vi.fn().mockReturnValue("testVault"),
        },
        scanAll: vi.fn().mockResolvedValue({
          entries: [local],
          folders: [],
          folderScanComplete: true,
          skippedLarge: [],
          failedPaths: [],
          skippedCount: 0,
          complete: true,
        }),
        inspectFile: vi.fn().mockResolvedValue({ status: "present", entry: local }),
        shouldSyncFolderPath: vi.fn().mockReturnValue(true),
      } as never,
      state,
      "testVault",
    );

    const result = await executor.run("manual", {});

    expect(uploadFile).toHaveBeenCalledOnce();
    expect(result.success).toBe(true);
    expect(result.errors).toBe(0);
    expect(result.mutationRecovery).toMatchObject({
      state: "blocked",
      blockReason: "state-unavailable",
      isolated: true,
      total: 1,
      settled: 0,
      remaining: 1,
    });
    expect(state.mutationLedger).toHaveLength(1);
    expect(state.mutationLedger[0]?.receipt).toBeNull();
    // The refused receipt's staged base effect stays out of the shared
    // checkpoint; the next recovery pass owns the record.
    expect(state.baseSnapshot).toEqual([]);

    // Next ordinary round: recovery re-derives the record from stable facts,
    // the receipt gate refuses it again, and the record is isolated as
    // facts-changed instead of stopping the vault.
    const second = await executor.run("manual", {});
    expect(second.success).toBe(true);
    expect(second.mutationRecovery).toMatchObject({
      state: "blocked",
      blockReason: "facts-changed",
      isolated: true,
    });
    expect(second.deferred).toBe(0);
    expect(second.conflicts).toBe(0);
    expect(uploadFile).toHaveBeenCalledOnce();
  });});

describe("实测：轮级失败分类与暂停门", () => {
  it("回执门错误被归类为 blocked/state-unavailable，网络错误被归类为 network-unavailable", () => {
    const entry: MutationLedgerEntryV1 = {
      intent: uploadMutation().intent,
      receipt: null,
    };
    const makeHost = () => ({
      state: {
        isV2StateActive: true,
        mutationLedger: [entry],
        hasMutationLedgerCorruption: false,
      },
      activeRound: { flags: {} as { unexpectedFailure?: boolean } },
      diag: { warn: vi.fn(), error: vi.fn(), log: vi.fn() },
      t: (key: string) => key,
      failureReason: (error: Error) => error.message,
      canContinue: () => true,
      invalidateLifecycle: vi.fn(),
      markCancelled: vi.fn(),
    });
    const classify = (
      SyncExecutor.prototype as unknown as {
        classifyRoundFailure(this: unknown, args: {
          error: unknown;
          result: Record<string, unknown>;
          operationEpoch: number;
          recoveryRecordsAtStart: number;
        }): void;
      }
    ).classifyRoundFailure;
    const makeResult = () => ({
      success: false,
      uploaded: 0,
      downloaded: 0,
      deleted: 0,
      conflicts: 0,
      deferred: 0,
      skippedLarge: 0,
      skippedIgnored: 0,
      errors: 0,
      authExpired: false,
      message: "",
    });

    const gateHost = makeHost();
    const gateResult = makeResult();
    classify.call(gateHost, {
      error: new Error(
        "Mutation receipt evidence is invalid (record shape is not an ordinary file recovery record): upload-new",
      ),
      result: gateResult,
      operationEpoch: 1,
      recoveryRecordsAtStart: 1,
    });
    expect(gateResult.mutationRecovery).toMatchObject({
      state: "blocked",
      blockReason: "state-unavailable",
      total: 1,
      settled: 0,
      remaining: 1,
    });
    expect(gateHost.activeRound.flags.unexpectedFailure).toBe(true);

    const networkHost = makeHost();
    const networkResult = makeResult();
    classify.call(networkHost, {
      error: new RemoteError(
        RemoteErrorType.NetworkError,
        "request failed: net::ERR_TLS_CERT_ALTNAME_INVALID",
      ),
      result: networkResult,
      operationEpoch: 1,
      recoveryRecordsAtStart: 1,
    });
    expect(networkResult.mutationRecovery).toMatchObject({
      state: "network-unavailable",
      total: 1,
      remaining: 1,
    });
    // 暂停门只把 blocked 当作暂停输入；这个形状在 main.ts 走
    // retryableMutationRecovery 分支（继续自动同步）。
    expect(networkResult.mutationRecovery).not.toHaveProperty("blockReason");
  });
});

describe("实测：隔离准入的 facts-changed 与 for-live-receipt 两档", () => {
  it("恢复轮只放 facts-changed；live 回执拒收档还放 state-unavailable；自同步路径仍拒绝", () => {
    const mutation = uploadMutation();
    const entry: MutationLedgerEntryV1 = {
      intent: mutation.intent,
      receipt: mutation.receipt,
    };
    const host = {
      state: {
        mutationLedger: [entry],
        getCommittedV2Envelope: () => null,
      },
      scanner: {
        vault: { configDir: ".obsidian" },
        pluginId: "easy-sync",
        ownPluginDir: ".obsidian/plugins/easy-sync",
      },
      shouldIncludeRemotePath: () => true,
      verifiedReceiptRefusedAbsorption: new Set<string>(),
    };
    const isolate = (
      SyncExecutor.prototype as unknown as {
        isolatableMutationRecoveryRecords(
          this: unknown,
          summary: Record<string, unknown>,
          syncScope: typeof scope,
          options: {
            allowManagedConfigPaths: boolean;
            allowStateUnavailable?: boolean;
          },
        ): unknown | null;
      }
    ).isolatableMutationRecoveryRecords;
    const summary = {
      state: "blocked",
      total: 1,
      settled: 0,
      remaining: 1,
      retryAfterSeconds: null,
      blockReason: "facts-changed",
      blockedOperationId: mutation.intent.operationId,
    };

    const admitted = isolate.call(host, summary, scope, {
      allowManagedConfigPaths: false,
    });
    expect(admitted).not.toBeNull();
    expect(admitted).toMatchObject({
      capsuleCounts: { "ordinary-file-bounded-receipt": 1 },
    });

    // Recovery-time callers keep the historical facts-changed-only admission.
    const refusedAtRecovery = isolate.call(
      host,
      { ...summary, blockReason: "state-unavailable" },
      scope,
      { allowManagedConfigPaths: false },
    );
    expect(refusedAtRecovery).toBeNull();

    // The live receipt-refusal path may isolate the same bounded record.
    const liveAdmitted = isolate.call(
      host,
      { ...summary, blockReason: "state-unavailable" },
      scope,
      { allowManagedConfigPaths: false, allowStateUnavailable: true },
    );
    expect(liveAdmitted).not.toBeNull();

    // Self-sync artifacts stay global even on the live path.
    const selfSyncEntry: MutationLedgerEntryV1 = {
      intent: {
        ...mutation.intent,
        operationId: "upload-self-sync",
        path: ".obsidian/plugins/easy-sync/main.js",
      },
      receipt: null,
    };
    const selfSyncRefused = isolate.call(
      {
        ...host,
        state: {
          mutationLedger: [selfSyncEntry],
          getCommittedV2Envelope: () => null,
        },
      },
      {
        ...summary,
        blockReason: "state-unavailable",
        blockedOperationId: "upload-self-sync",
      },
      scope,
      { allowManagedConfigPaths: false, allowStateUnavailable: true },
    );
    expect(selfSyncRefused).toBeNull();
  });
});

describe("实测：扫描缓存按 mtime+size 复用旧 hash", () => {
  it("内容变了但大小和 mtime 不变时，第二轮仍复用上一轮 hash；mtime 一变才重算", async () => {
    const bytesA = new TextEncoder().encode("test");
    const bytesB = new TextEncoder().encode("tes2");
    expect(bytesA.byteLength).toBe(bytesB.byteLength);
    let bytes: ArrayBuffer = bytesA.buffer;
    const stat = { size: bytesA.byteLength, mtime: 1 };
    let cacheJson = JSON.stringify({ format: 1, entries: {} });
    const adapter = {
      read: vi.fn(async () => cacheJson),
      write: vi.fn(async (_path: string, value: string) => {
        cacheJson = value;
      }),
      stat: vi.fn(async () => stat),
      readBinary: vi.fn(async () => bytes),
      list: vi.fn(async () => ({ files: [], folders: [] })),
    };
    const vault = {
      adapter,
      getFiles: vi.fn(() => [{ path: "note.md", stat }]),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, {
      excludePaths: [],
      includePaths: [],
      maxFileSize: 50 * 1024 * 1024,
      includePluginCode: false,
      includePluginData: false,
    });

    const first = await scanner.scanAll();
    const firstHash = first.entries[0]!.hash;
    expect(adapter.readBinary).toHaveBeenCalledTimes(1);

    // 内容换成同尺寸的另一份，mtime 保持 1：cacheProbe 的 mtime+size 命中。
    bytes = bytesB.buffer;
    const second = await scanner.scanAll();
    expect(second.entries[0]!.hash).toBe(firstHash);
    expect(second.metrics?.cacheHits).toBe(1);
    expect(adapter.readBinary).toHaveBeenCalledTimes(1);

    // 对照：mtime 前进后缓存失配，重新读盘并算出不同的 hash。
    stat.mtime = 2;
    const third = await scanner.scanAll();
    expect(third.entries[0]!.hash).not.toBe(firstHash);
    expect(adapter.readBinary).toHaveBeenCalledTimes(2);
  });
});

describe("实测：活回执门与未回执恢复分类器的身份口径差", () => {
  const replacedIdentityIntent = (): {
    intent: MutationIntentV1;
    receipt: MutationReceiptV1;
  } => {
    const base = uploadMutation();
    const intent: MutationIntentV1 = {
      ...base.intent,
      operationId: "upload-id-replaced",
      expectedRemote: {
        exists: true,
        driveId: "old-drive-id",
        eTag: "etag-old",
        size: base.remote.size,
        sha256Hash: hashB,
      },
    };
    const receipt: MutationReceiptV1 = {
      ...base.receipt,
      operationId: intent.operationId,
      checkpoint: {
        ...base.receipt.checkpoint,
        baseUpserts: [{
          path: intent.path,
          hash: hashB,
          size: base.remote.size,
          eTag: "etag-new",
        }],
        remoteUpserts: [{
          ...base.remote,
          driveId: "new-drive-id",
          eTag: "etag-new",
        }],
      },
    };
    return { intent, receipt };
  };

  it("活回执门拒绝写盘后的新 driveId；只把身份改回旧 id 就放行", async () => {
    const { intent, receipt } = replacedIdentityIntent();
    expect(isOrdinaryFileRecoveryRecord({ intent, receipt }, scope))
      .toBe(false);
    expect(isOrdinaryFileRecoveryRecord({
      intent: {
        ...intent,
        expectedRemote: { ...intent.expectedRemote, driveId: "new-drive-id" },
      },
      receipt,
    }, scope)).toBe(true);

    const harness = makeHarness();
    const state = new StateManager(harness.plugin);
    await state.load();
    await state.beginMutationIntent(intent);
    await expect(state.recordMutationReceipt(receipt)).rejects.toThrow(
      "Mutation receipt evidence is invalid",
    );
    expect(state.mutationLedger[0]?.receipt).toBeNull();
  });

  it("同一情形不写回执时，未回执分类器按内容匹配结算，不重新上传", async () => {
    const content = new Uint8Array([1, 2, 3]).buffer;
    const hash = await sha256Hex(content);
    const local: LocalFileEntry = {
      path: "note.md",
      hash,
      size: content.byteLength,
      mtime: 2,
      binary: false,
    };
    const scopeWithAccount = {
      ...TEST_SYNC_SCOPE,
      accountId: "account-id",
    };
    const state = makeActiveV2State([], [], {
      mutationLedger: [{
        intent: {
          version: 1,
          operationId: "op-upload-id-replaced",
          planRevision: 1,
          scope: scopeWithAccount,
          action: "upload",
          path: local.path,
          expectedLocal: { exists: true, hash, size: local.size },
          expectedRemote: {
            exists: true,
            driveId: "old-drive-id",
            eTag: "etag-old",
            size: local.size,
            sha256Hash: hash,
          },
          createdAt: 1,
        },
        receipt: null,
      }],
    });
    const remote = {
      path: local.path,
      driveId: "new-drive-id",
      parentId: TEST_SYNC_SCOPE.filesRootId,
      size: local.size,
      mtime: 3,
      eTag: "etag-new",
      cTag: "ctag-new",
      sha256Hash: hash,
    };
    const uploadFile = vi.fn();
    const getDelta = vi.fn().mockResolvedValue({
      value: [driveItem(local.path, hash, {
        id: remote.driveId,
        eTag: remote.eTag,
        cTag: remote.cTag,
      })],
      "@odata.deltaLink": "https://graph.example/delta-id-replaced",
    });
    const executor = new SyncExecutor(
      makeMockOneDrive({
        uploadFile,
        getFileMetadata: vi.fn().mockResolvedValue(remote),
        // 旧身份已经不存在：分类器允许在内容匹配时结算。
        getDriveItemMetadataById: vi.fn().mockResolvedValue(null),
        getDelta,
      }),
      {
        vault: {
          adapter: makeMockAdapter({
            readBinary: vi.fn().mockResolvedValue(content),
          }),
          getFiles: vi.fn().mockReturnValue([]),
          getName: vi.fn().mockReturnValue("testVault"),
        },
        scanAll: vi.fn().mockResolvedValue({
          entries: [local],
          folders: [],
          folderScanComplete: true,
          skippedLarge: [],
          failedPaths: [],
          skippedCount: 0,
          complete: true,
        }),
        inspectFile: vi.fn().mockResolvedValue({ status: "present", entry: local }),
        shouldSyncFolderPath: vi.fn().mockReturnValue(true),
      } as never,
      state,
      "testVault",
    );

    const result = await executor.run("manual", {});

    expect(result.success).toBe(true);
    expect(uploadFile).not.toHaveBeenCalled();
    expect(state.mutationLedger).toEqual([]);
    expect(state.remoteSnapshot).toContainEqual(expect.objectContaining({
      path: remote.path,
      driveId: remote.driveId,
      sha256Hash: hash,
    }));
  });
});
