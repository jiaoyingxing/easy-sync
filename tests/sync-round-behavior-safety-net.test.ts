// 刀 3（轮次显式化）3.0 保护网：用行为断言钉住现有测试覆盖不足的同步轮次。
//
// 每个用例只断言“这一轮是什么、结果与其它轮次有何不同”——不看源码文本、
// 不新增私有成员窥视接缝。设计稿见
// docs/archive/2026-12/20261205-043010 刀3 轮次显式化设计稿（待过目）.md §3.0；
// 11 种轮次的覆盖盘点在本机临时区 round-coverage.md。
//
// 已有充分覆盖的轮次（首同步、普通手动、已确认计划执行、损坏取证、held-scope
// 恢复、定时账本观察、reset 前置观察、只读预览、社区插件加入）不在本文件重复；
// 这里只补盘点后确认缺失的四条缺口（5 条用例，RS 带一条对照）。

import { describe, it, expect, vi } from "vitest";
import { sha256Hex } from "../src/crypto";
import { SyncExecutor } from "../src/sync/sync-executor";
import type {
  BaseFileEntry,
  LocalFileEntry,
  RemoteFileEntry,
} from "../src/sync/types";
import {
  TEST_SYNC_SCOPE,
  emptyScanner,
  makeActiveV2State,
  makeMockAdapter,
  makeMockOneDrive,
} from "./helpers/sync-safety-harness";
import {
  expectNoFileMutations,
  localA,
  makeHarness,
  paths,
  remoteItems,
} from "./helpers/state-v2-activation-harness";

const hashA = "a".repeat(64);
const weakA = "weak-a";

async function makeThresholdRound() {
  const base: BaseFileEntry = {
    path: "a.md",
    hash: hashA,
    size: 10,
    eTag: "etag-a",
  };
  const remote: RemoteFileEntry = {
    path: "a.md",
    driveId: "file-a",
    parentId: TEST_SYNC_SCOPE.filesRootId,
    size: 10,
    mtime: 1,
    eTag: "etag-a",
    cTag: "ctag-a",
    sha256Hash: hashA,
  };
  const local: LocalFileEntry = {
    path: "a.md",
    hash: hashA,
    size: 10,
    mtime: 1,
    binary: false,
  };
  const newContent = new Uint8Array([1, 2, 3, 4, 5]).buffer;
  const newLocal: LocalFileEntry = {
    path: "new.md",
    hash: await sha256Hex(newContent),
    quickXorHash: weakA,
    size: newContent.byteLength,
    mtime: 2,
    binary: false,
  };
  const uploadFile = vi.fn().mockResolvedValue({
    id: "uploaded-new",
    eTag: "etag-new",
    size: newLocal.size,
    name: newLocal.path,
    parentReference: { id: TEST_SYNC_SCOPE.filesRootId },
  });
  const state = makeActiveV2State([remote], [base]);
  const scanAll = vi.fn().mockResolvedValue({
    entries: [local, newLocal],
    folders: [],
    folderScanComplete: true,
    skippedLarge: [],
    failedPaths: [],
    skippedCount: 0,
    complete: true,
  });
  const adapter = makeMockAdapter({
    readBinary: vi.fn(async (path: string) =>
      path === newLocal.path
        ? newContent
        : new Uint8Array(newLocal.size).buffer),
  });
  const executor = new SyncExecutor(
    makeMockOneDrive({ uploadFile }),
    Object.assign(emptyScanner(), {
      vault: {
        adapter,
        getFiles: vi.fn().mockReturnValue([]),
        getName: vi.fn().mockReturnValue("testVault"),
      },
      scanAll,
      inspectFile: vi.fn(async (path: string) => {
        const entry = [local, newLocal].find(
          (candidate) => candidate.path === path,
        );
        return entry
          ? { status: "present" as const, entry }
          : { status: "missing" as const };
      }),
      shouldSyncFolderPath: vi.fn().mockReturnValue(true),
    }),
    state,
    "testVault",
  );
  return { executor, state, scanAll, uploadFile };
}

describe("sync round kinds behavior safety net", () => {
  it("skips the 50% review gate in an automatic round while the same plan pauses a manual round", async () => {
    // 1 个基线文件 + 1 个新本机文件：impactCount / lastTotalFiles = 1 / 1，
    // 越过 50% 阈值。手动轮必须停下来等确认；自动轮按方向 3 的既有拍板
    // 继续执行，并以 runFacts.thresholdSkippedInAuto 留下结构化证据。
    const manual = await makeThresholdRound();
    const manualConfirm = vi.fn().mockResolvedValue(false);
    const manualResult = await manual.executor.run("manual", {
      onConfirmThreshold: manualConfirm,
    });

    expect(manualResult.message).toBe("result.pausedForReview");
    expect(manualResult.runFacts?.planReviewPaused).toBe(true);
    expect(manualConfirm).toHaveBeenCalledOnce();
    expect(manualConfirm.mock.calls[0]?.[0]).toMatchObject({
      items: [expect.objectContaining({ path: "new.md" })],
    });
    expect(manual.uploadFile).not.toHaveBeenCalled();

    const automatic = await makeThresholdRound();
    const automaticResult = await automatic.executor.run("auto", {});

    expect(automaticResult.success).toBe(true);
    expect(automaticResult.uploaded).toBe(1);
    expect(automaticResult.runFacts?.thresholdSkippedInAuto).toBe(true);
    expect(automatic.uploadFile).toHaveBeenCalledOnce();
    expect(automatic.uploadFile.mock.calls[0]?.[1]).toBe("new.md");
  });

  it("rejects recoverV2RemoteScope on an automatic round at the entry", async () => {
    // 3.0 钉住的是旧行为（静默忽略后 held-scope 阻断）；3.1 按设计稿 §2.3
    // 把恢复类配自动轮改为入口拒绝。扫描、远端读取与恢复动作都不应开始。
    const scanAll = vi.fn().mockResolvedValue({
      entries: [],
      folders: [],
      folderScanComplete: true,
      skippedLarge: [],
      failedPaths: [],
      skippedCount: 0,
      complete: true,
    });
    const getDelta = vi.fn().mockResolvedValue({
      value: [],
      "@odata.deltaLink": "delta-token",
    });
    const state = makeActiveV2State([], [], {
      hasV2RemoteScopeRecovery: true,
      activeV2RemoteScopeRecovery: {
        reason: "committed-scope-unreachable",
        observedScope: { ...TEST_SYNC_SCOPE, accountId: "account-id" },
      },
    });
    const executor = new SyncExecutor(
      makeMockOneDrive({ getDelta }),
      Object.assign(emptyScanner(), {
        scanAll,
        shouldSyncFolderPath: vi.fn().mockReturnValue(true),
      }),
      state,
      "testVault",
    );

    await expect(executor.run(
      "auto",
      {},
      false,
      undefined,
      { recoverV2RemoteScope: true },
    )).rejects.toThrow(
      "V2 recovery rounds cannot originate from an automatic sync",
    );

    expect(scanAll).not.toHaveBeenCalled();
    expect(getDelta).not.toHaveBeenCalled();
    expect(state.hasV2RemoteScopeRecovery).toBe(true);
  });

  it("seeds an identical-content baseline only for a pending Remotely Save adoption round", async () => {
    // RS 采纳：迁移事务已把异库内容搬进 files/，但本机没有基线。采纳轮把
    // 同内容路径（本机与远端弱指纹一致）直接播种成基线，计划里只剩真实
    // 差异（这里为零）；同一份状态配普通轮不会走这条播种分支。
    const localWeak: LocalFileEntry = { ...localA, quickXorHash: weakA };
    const remoteWeak = remoteItems(hashA).map((item) =>
      item.file
        ? {
            ...item,
            file: {
              hashes: { ...item.file.hashes, quickXorHash: weakA },
            },
          }
        : item);
    const adoption = makeHarness({
      base: [],
      local: [localWeak],
      localFolders: [{ path: "Notes" }],
      remoteItems: remoteWeak,
      pluginData: {
        "easy-sync-generation": 0,
        "easy-sync-last-sync-time": 0,
      },
    });
    await adoption.state.load();
    const preview = vi.fn().mockResolvedValue(false);

    const paused = await adoption.executor.run(
      "first",
      { onFirstSyncPreview: preview },
      false,
      undefined,
      { rsAdoptionPending: true },
    );

    expect(paused.message).toBe("result.pausedForReview");
    expect(preview).toHaveBeenCalledOnce();
    expect(preview.mock.calls[0]?.[0]).toMatchObject({
      reviewKind: "v2-rs-adoption",
      items: [],
    });
    expect(adoption.state.planReviewAuthorization?.reviewKind)
      .toBe("v2-rs-adoption");
    expect(adoption.diag.log).toHaveBeenCalledWith(
      "state",
      "Remotely Save adoption seeded 1 identical-content baseline path(s)",
    );
    expect(adoption.state.isV2StateActive).toBe(false);
    expect(adoption.files.has(paths.stateV2ManifestFile)).toBe(false);
    expectNoFileMutations(adoption.mutations);

    const executed = await adoption.executor.run(
      "manual",
      {},
      true,
      adoption.state.planReviewAuthorization!,
      { rsAdoptionPending: true, acknowledgeMigrationRisk: true },
    );

    expect(executed).toMatchObject({
      success: true,
      uploaded: 0,
      downloaded: 0,
      deleted: 0,
      conflicts: 0,
      errors: 0,
    });
    expect(adoption.state.isV2StateActive).toBe(true);
    expect(adoption.state.baseSnapshot).toEqual([
      expect.objectContaining({
        path: localWeak.path,
        hash: localWeak.hash,
        size: localWeak.size,
      }),
    ]);
    expectNoFileMutations(adoption.mutations);
  });

  it("does not seed a Remotely Save baseline in an ordinary first-sync round on the same state", async () => {
    // 对照组：同样的空基线与同内容文件，不配 RS 采纳标记时 classify 成
    // v2-first-sync，且不会走 RS 的播种分支。
    const localWeak: LocalFileEntry = { ...localA, quickXorHash: weakA };
    const remoteWeak = remoteItems(hashA).map((item) =>
      item.file
        ? {
            ...item,
            file: {
              hashes: { ...item.file.hashes, quickXorHash: weakA },
            },
          }
        : item);
    const ordinary = makeHarness({
      base: [],
      local: [localWeak],
      localFolders: [{ path: "Notes" }],
      remoteItems: remoteWeak,
      pluginData: {
        "easy-sync-generation": 0,
        "easy-sync-last-sync-time": 0,
      },
    });
    await ordinary.state.load();
    const preview = vi.fn().mockResolvedValue(false);

    const paused = await ordinary.executor.run(
      "manual",
      { onConfirmThreshold: preview },
    );

    expect(paused.message).toBe("result.pausedForReview");
    expect(preview).toHaveBeenCalledOnce();
    expect(preview.mock.calls[0]?.[0]).toMatchObject({
      reviewKind: "v2-first-sync",
    });
    expect(ordinary.state.planReviewAuthorization?.reviewKind)
      .toBe("v2-first-sync");
    expect(ordinary.diag.log).not.toHaveBeenCalledWith(
      "state",
      expect.stringContaining("Remotely Save adoption seeded"),
    );
    expectNoFileMutations(ordinary.mutations);
  });

  it("rejects mutationRecoveryObservationOnly without recoveryOnly at the runtime boundary", async () => {
    // 类型允许、业务非法的组合。3.0 只钉现状：运行时抛错且不开始任何
    // 扫描/Graph 工作。3.1 若改成类型拒绝，本用例同步删除。
    const scanAll = vi.fn();
    const getDelta = vi.fn();
    let thrown: unknown;
    const executor = new SyncExecutor(
      makeMockOneDrive({ getDelta }),
      Object.assign(emptyScanner(), { scanAll }),
      makeActiveV2State([], []),
      "testVault",
    );

    try {
      await executor.run(
        "manual",
        {},
        false,
        undefined,
        { mutationRecoveryObservationOnly: true },
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message)
      .toBe("Mutation recovery observation-only mode requires recovery-only");
    expect(scanAll).not.toHaveBeenCalled();
    expect(getDelta).not.toHaveBeenCalled();
  });

  it("stamps the actual round kind on the runtime result without persisting it", async () => {
    const ordinary = await makeThresholdRound();
    const manualConfirm = vi.fn().mockResolvedValue(false);
    const paused = await ordinary.executor.run("manual", {
      onConfirmThreshold: manualConfirm,
    });

    expect(paused.message).toBe("result.pausedForReview");
    expect(paused.roundKind).toBe("sync");
    expect(paused.runFacts).not.toHaveProperty("roundKind");

    const observation = await makeThresholdRound();
    const observed = await observation.executor.run(
      "auto",
      {},
      false,
      undefined,
      { recoveryOnly: true },
    );

    expect(observed.roundKind).toBe("observe-ledger");
    expect(observed.runFacts).not.toHaveProperty("roundKind");
    expect(observation.uploadFile).not.toHaveBeenCalled();
  });
});
