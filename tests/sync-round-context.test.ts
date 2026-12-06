// 刀 3（轮次显式化）3.2：轮次上下文的默认值、每轮隔离与规格保存。
//
// 上下文是每轮新建的数据容器；执行器字段搬迁后的轮外访问器由执行器侧
// 常量测试与全量行为测试共同兜底。本文件不越过公开容器接口。

import { describe, expect, it } from "vitest";
import { SyncRoundContext } from "../src/sync/sync-round-context";
import type { SyncRoundSpec } from "../src/sync/sync-round-spec";
import { createAutomaticHandlingMetrics } from "../src/sync/executor-metrics";

const spec: SyncRoundSpec = { kind: "sync", origin: "manual" };
const makeContext = () => new SyncRoundContext(spec, {
  operationEpoch: 1,
  automaticHandlingPolicy: {
    autoDeleteLocalFiles: false,
    mergeNonOverlappingText: true,
  },
  automaticHandlingMetrics: createAutomaticHandlingMetrics({
    autoDeleteLocalFiles: false,
    mergeNonOverlappingText: true,
  }),
  collectNetworkMetrics: false,
});

describe("sync round context", () => {
  it("starts every themed group from the historical defaults", () => {
    const round = makeContext();

    expect(round.spec).toBe(spec);
    expect(round.scope.activeSyncScope).toBeNull();
    expect(round.local.lastScanMetrics).toBeUndefined();
    expect(round.remote.completeRemoteItems).toBeNull();
    expect(round.remote.startGeneration).toBe(0);
    expect(round.protocol.fastPathObjects).toBeNull();
    expect(round.protocol.observation).toBeNull();
    expect(round.protocol.lastObservedObjects).toBeNull();
    expect(round.webDav.fastPathEntries).toBeNull();
    expect(round.webDav.rootCheckDeferredByFastPath).toBe(false);
    expect(round.webDav.incrementalCandidate).toBeNull();
    expect(round.webDav.remoteSnapshotFastPathHit).toBe(false);
    expect(round.recovery.remotePreviewRequired).toBe(false);
    expect(round.recovery.localVersionRecoveredDuringLedger).toBe(false);
    expect(round.execution.convergences).toBe(0);
    expect(round.execution.deferrableUnconfirmedUploadOperationIds.size)
      .toBe(0);
  });

  it("keeps two consecutive rounds isolated from each other", () => {
    const first = makeContext();
    first.scope.activeSyncScope = {
      accountId: "account",
      driveId: "drive",
      vaultFolderId: "vault",
      filesRootId: "root",
    };
    first.remote.startGeneration = 7;
    first.protocol.fastPathObjects = { slot: "first-round" };
    first.protocol.observation = { status: "ready" };
    first.protocol.lastObservedObjects = { slot: "first-round-last" };
    first.webDav.fastPathEntries = {
      entries: [],
      scope: {
        accountId: "account",
        driveId: "drive",
        vaultFolderId: "vault",
        filesRootId: "root",
      },
    };
    first.webDav.rootCheckDeferredByFastPath = true;
    first.webDav.incrementalCandidate = { candidate: "first-round" };
    first.webDav.remoteSnapshotFastPathHit = true;
    first.recovery.remotePreviewRequired = true;
    first.recovery.localVersionRecoveredDuringLedger = true;
    first.execution.convergences = 4;
    first.execution.deferrableUnconfirmedUploadOperationIds.add("op-1");

    const second = makeContext();

    expect(second.scope.activeSyncScope).toBeNull();
    expect(second.remote.startGeneration).toBe(0);
    expect(second.protocol.fastPathObjects).toBeNull();
    expect(second.protocol.observation).toBeNull();
    expect(second.protocol.lastObservedObjects).toBeNull();
    expect(second.webDav.fastPathEntries).toBeNull();
    expect(second.webDav.rootCheckDeferredByFastPath).toBe(false);
    expect(second.webDav.incrementalCandidate).toBeNull();
    expect(second.webDav.remoteSnapshotFastPathHit).toBe(false);
    expect(second.recovery.remotePreviewRequired).toBe(false);
    expect(second.recovery.localVersionRecoveredDuringLedger).toBe(false);
    expect(second.execution.convergences).toBe(0);
    expect(second.execution.deferrableUnconfirmedUploadOperationIds.size)
      .toBe(0);

    // The first round keeps its own values; isolation is by new instance,
    // not by blanking the previous one.
    expect(first.scope.activeSyncScope?.filesRootId).toBe("root");
    expect(first.protocol.fastPathObjects).toEqual({ slot: "first-round" });
    expect(first.execution.convergences).toBe(4);
    expect(first.execution.deferrableUnconfirmedUploadOperationIds.has("op-1"))
      .toBe(true);
  });

  it("does not share mutable collections between rounds", () => {
    const first = makeContext();
    const second = makeContext();

    first.execution.deferrableUnconfirmedUploadOperationIds.add("op-1");

    expect(second.execution.deferrableUnconfirmedUploadOperationIds.size)
      .toBe(0);
  });
});
