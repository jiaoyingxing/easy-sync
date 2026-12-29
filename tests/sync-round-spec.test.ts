// 刀 3（轮次显式化）3.1：轮次规格判别联合、旧参数适配与入口前置闸。
//
// 断言面只走公开纯函数与 `run()` 入口，不新增私有成员窥视。11 种生产组合
// 取自 `.tmp/20261205-040905-刀3/inventory.md` §3.0；非法形状的类型负例用
// `@ts-expect-error` 钉住，运行期仍可表达的负例由适配函数抛错。

import { describe, expect, it, vi } from "vitest";
import { SyncExecutor } from "../src/sync/sync-executor";
import type { PlanReviewAuthorization } from "../src/sync/types";
import {
  classifyRoundPreflight,
  legacyRunArgsToRoundSpec,
  roundPreflightResult,
  type SyncRoundOrigin,
  type SyncRoundSpec,
} from "../src/sync/sync-round-spec";
import type { CommunityPluginJoinAuthorization } from "../src/sync/community-plugin-join";
import {
  emptyScanner,
  makeActiveV2State,
  makeMockOneDrive,
} from "./helpers/sync-safety-harness";
import { makeHarness } from "./helpers/state-v2-activation-harness";

const scope = {
  accountId: "account",
  driveId: "drive",
  vaultFolderId: "vault",
  filesRootId: "root",
};

const reviewedAuthorization: PlanReviewAuthorization = {
  revision: 7,
  scope,
  reviewKind: "v2-migration",
};

const joinAuthorization: CommunityPluginJoinAuthorization = {
  pluginId: "dataview",
  operationId: "join-dataview",
  targetCatalogRevision: 3,
  targetBundleDigest: "d".repeat(64),
  scope,
  members: [],
};

interface ProductionCombination {
  name: string;
  mode: SyncRoundOrigin;
  skipConfirmation: boolean;
  authorization?: PlanReviewAuthorization;
  options: Parameters<typeof legacyRunArgsToRoundSpec>[3];
  expectedSpec: SyncRoundSpec;
}

const productionCombinations: ProductionCombination[] = [
  {
    name: "first sync",
    mode: "first",
    skipConfirmation: false,
    options: {},
    expectedSpec: { kind: "sync", origin: "first" },
  },
  {
    name: "ordinary manual sync",
    mode: "manual",
    skipConfirmation: false,
    options: {},
    expectedSpec: { kind: "sync", origin: "manual" },
  },
  {
    name: "confirmed reviewed plan execution",
    mode: "manual",
    skipConfirmation: true,
    authorization: reviewedAuthorization,
    options: { acknowledgeMigrationRisk: true },
    expectedSpec: {
      kind: "sync",
      origin: "manual",
      reviewed: reviewedAuthorization,
      acknowledgeMigrationRisk: true,
    },
  },
  {
    name: "ordinary automatic sync",
    mode: "auto",
    skipConfirmation: false,
    options: {},
    expectedSpec: { kind: "sync", origin: "auto" },
  },
  {
    name: "V2 corrupt-state evidence",
    mode: "first",
    skipConfirmation: false,
    options: { recoverV2CorruptState: true },
    expectedSpec: { kind: "recover-corrupt-state", origin: "first" },
  },
  {
    name: "held remote-scope recovery",
    mode: "manual",
    skipConfirmation: false,
    options: { recoverV2RemoteScope: true },
    expectedSpec: { kind: "recover-remote-scope", origin: "manual" },
  },
  {
    name: "scheduled mutation-ledger observation",
    mode: "auto",
    skipConfirmation: false,
    options: { recoveryOnly: true },
    expectedSpec: { kind: "observe-ledger", origin: "auto" },
  },
  {
    name: "reset observation",
    mode: "manual",
    skipConfirmation: false,
    options: {
      recoveryOnly: true,
      mutationRecoveryObservationOnly: true,
    },
    expectedSpec: { kind: "observe-reset", origin: "manual" },
  },
  {
    name: "Remotely Save adoption",
    mode: "auto",
    skipConfirmation: false,
    options: { rsAdoptionPending: true },
    expectedSpec: {
      kind: "sync",
      origin: "auto",
      rsAdoptionPending: true,
    },
  },
  {
    name: "read-only preview",
    mode: "first",
    skipConfirmation: false,
    options: { readOnlyPreview: true },
    expectedSpec: { kind: "preview", origin: "first" },
  },
  {
    name: "pending first-sync scope recalculation",
    mode: "first",
    skipConfirmation: true,
    options: {
      pendingFirstRemoteScope: {
        driveId: "drive",
        vaultFolderId: "vault",
        filesRootId: "root",
      },
    },
    expectedSpec: {
      kind: "sync",
      origin: "first",
      pendingFirstRemoteScope: {
        driveId: "drive",
        vaultFolderId: "vault",
        filesRootId: "root",
      },
    },
  },
  {
    name: "community plugin join",
    mode: "manual",
    skipConfirmation: false,
    options: { communityPluginJoinAuthorizations: [joinAuthorization] },
    expectedSpec: {
      kind: "sync",
      origin: "manual",
      communityPluginJoins: [joinAuthorization],
    },
  },
];

describe("sync round spec", () => {
  it.each(productionCombinations)(
    "maps the production combination: $name",
    ({ mode, skipConfirmation, authorization, options, expectedSpec }) => {
      const spec = legacyRunArgsToRoundSpec(
        mode,
        skipConfirmation,
        authorization,
        options,
      );

      expect(spec).toEqual(expectedSpec);
    },
  );

  it("drops a persisted RS marker from an observation round spec", () => {
    // dispatchSyncRun merges rsAdoptionPending into every round while the
    // marker is durable. Both observation kinds return before baseline
    // seeding, so the spec must stay an observation round without the marker.
    const spec = legacyRunArgsToRoundSpec(
      "auto",
      false,
      undefined,
      { recoveryOnly: true, rsAdoptionPending: true },
    );

    expect(spec).toEqual({ kind: "observe-ledger", origin: "auto" });
  });

  it("rejects runtime-representable illegal shapes with clear errors", () => {
    expect(() => legacyRunArgsToRoundSpec(
      "manual",
      false,
      undefined,
      { mutationRecoveryObservationOnly: true },
    )).toThrow(
      "Mutation recovery observation-only mode requires recovery-only",
    );
    expect(() => legacyRunArgsToRoundSpec(
      "auto",
      false,
      undefined,
      { recoverV2RemoteScope: true },
    )).toThrow(/cannot originate from an automatic sync/);
    expect(() => legacyRunArgsToRoundSpec(
      "auto",
      false,
      undefined,
      { recoverV2CorruptState: true },
    )).toThrow(/cannot originate from an automatic sync/);
    expect(() => legacyRunArgsToRoundSpec(
      "manual",
      false,
      undefined,
      { readOnlyPreview: true, recoverV2RemoteScope: true },
    )).toThrow(/cannot be combined/);
    expect(() => legacyRunArgsToRoundSpec(
      "manual",
      false,
      undefined,
      { readOnlyPreview: true, recoverV2CorruptState: true },
    )).toThrow(/cannot be combined/);
    expect(() => legacyRunArgsToRoundSpec(
      "manual",
      false,
      undefined,
      { recoveryOnly: true, communityPluginJoinAuthorizations: [joinAuthorization] },
    )).toThrow(/only valid on ordinary sync rounds/);
    expect(() => legacyRunArgsToRoundSpec(
      "manual",
      false,
      undefined,
      {
        recoveryOnly: true,
        mutationRecoveryObservationOnly: true,
        communityPluginJoinAuthorizations: [joinAuthorization],
      },
    )).toThrow(/only valid on ordinary sync rounds/);
    expect(() => legacyRunArgsToRoundSpec(
      "manual",
      false,
      undefined,
      { readOnlyPreview: true, rsAdoptionPending: true },
    )).toThrow(/only valid on ordinary sync rounds/);
    expect(() => legacyRunArgsToRoundSpec(
      "manual",
      false,
      undefined,
      { recoverV2CorruptState: true, recoverV2RemoteScope: true },
    )).toThrow(/cannot be combined/);
  });
});

describe("round preflight", () => {
  const readyFacts = {
    running: false,
    sideActionRunning: false,
    queuedSideActionCount: 0,
    isV2StateActive: true,
    options: {},
  };

  it("classifies busy, recovery-blocked and ready in the legacy order", () => {
    expect(classifyRoundPreflight({
      ...readyFacts,
      running: true,
    })).toEqual({
      status: "already-running",
      messageKey: "result.alreadyRunning",
    });
    expect(classifyRoundPreflight({
      ...readyFacts,
      sideActionRunning: true,
    })).toEqual({
      status: "already-running",
      messageKey: "result.alreadyRunning",
    });
    expect(classifyRoundPreflight({
      ...readyFacts,
      queuedSideActionCount: 2,
    })).toEqual({
      status: "already-running",
      messageKey: "result.alreadyRunning",
    });
    // Busy wins over the recovery-only/V2 check, matching the old inline order.
    expect(classifyRoundPreflight({
      ...readyFacts,
      running: true,
      isV2StateActive: false,
      options: { recoveryOnly: true },
    })).toEqual({
      status: "already-running",
      messageKey: "result.alreadyRunning",
    });
    expect(classifyRoundPreflight({
      ...readyFacts,
      isV2StateActive: false,
      options: { recoveryOnly: true },
    })).toEqual({
      status: "v2-recovery-blocked",
      messageKey: "result.v2RecoveryBlocked",
    });
    expect(classifyRoundPreflight({
      ...readyFacts,
      options: { recoveryOnly: true },
    })).toEqual({ status: "ready" });
  });

  it("returns the exact legacy preflight result shape", () => {
    const alreadyRunning = {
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
      message: "result.alreadyRunning",
    };
    expect(roundPreflightResult(
      { status: "already-running", messageKey: "result.alreadyRunning" },
      "result.alreadyRunning",
    )).toEqual(alreadyRunning);
    expect(roundPreflightResult(
      {
        status: "v2-recovery-blocked",
        messageKey: "result.v2RecoveryBlocked",
      },
      "result.v2RecoveryBlocked",
    )).toEqual({
      ...alreadyRunning,
      errors: 1,
      message: "result.v2RecoveryBlocked",
    });
  });

  it("returns the historical already-running shape from run() while a round is in flight", async () => {
    const harness = makeHarness();
    await harness.state.load();
    let release!: (value: boolean) => void;
    const gate = new Promise<boolean>((resolve) => {
      release = resolve;
    });
    const preview = vi.fn(() => gate);
    const firstRun = harness.executor.run(
      "first",
      { onFirstSyncPreview: preview },
    );
    await vi.waitFor(() => {
      expect(preview).toHaveBeenCalledOnce();
    });

    const busy = await harness.executor.run("auto", {});

    expect(busy).toEqual({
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
      message: "result.alreadyRunning",
    });
    release(false);
    await expect(firstRun).resolves.toMatchObject({
      message: "result.pausedForReview",
    });
  });

  it("returns the historical recovery-blocked shape from run() before the adapter", async () => {
    const executor = new SyncExecutor(
      makeMockOneDrive(),
      emptyScanner(),
      makeActiveV2State([], [], { isV2StateActive: false }),
      "testVault",
    );

    const result = await executor.run(
      "auto",
      {},
      false,
      undefined,
      { recoveryOnly: true },
    );

    expect(result).toEqual({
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
      errors: 1,
      authExpired: false,
      message: "result.v2RecoveryBlocked",
    });
  });

  it("keeps the observation-only error text at the run() boundary", async () => {
    const executor = new SyncExecutor(
      makeMockOneDrive(),
      emptyScanner(),
      makeActiveV2State([], []),
      "testVault",
    );

    await expect(executor.run(
      "manual",
      {},
      false,
      undefined,
      { mutationRecoveryObservationOnly: true },
    )).rejects.toThrow(
      "Mutation recovery observation-only mode requires recovery-only",
    );
  });
});
