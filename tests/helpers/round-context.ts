/**
 * 直接调用执行器私有 helper 的测试专用轮次上下文（刀 3 3.5b2a）。
 *
 * 生产轮次由 `SyncExecutor.run()` → `beginRound()` 安装，`finishRound()` 丢弃。
 * 既有用例直接调用 `tryDeltaOrFullScan`、`tryReuseWebDavRemoteSnapshot`、
 * `settleMissingV2RemoteScope`、`projectCompleteRemoteSnapshot` 等私有入口时
 * 没有这条生命周期，必须在构造执行器后显式安装同形上下文。
 *
 * 只用于这类测试；生产代码不得引用本模块。
 */

import type { SyncResult } from "../../src/sync/sync-executor";
import { SyncRoundContext } from "../../src/sync/sync-round-context";
import type { SyncRoundSpec } from "../../src/sync/sync-round-spec";
import {
  DEFAULT_AUTOMATIC_HANDLING_POLICY,
  type AutomaticHandlingPolicy,
} from "../../src/sync/automatic-handling-policy";
import { createAutomaticHandlingMetrics } from "../../src/sync/executor-metrics";

export type TestRoundContext = SyncRoundContext<unknown, unknown, unknown>;

/** 按上下文分组覆盖字段；未给出的组保持 `SyncRoundContext` 默认值。 */
export interface TestRoundContextOverrides {
  spec?: SyncRoundSpec;
  result?: Partial<SyncResult>;
  policy?: Partial<AutomaticHandlingPolicy>;
  operationEpoch?: number;
  scope?: Partial<TestRoundContext["scope"]>;
  local?: Partial<TestRoundContext["local"]>;
  remote?: Partial<TestRoundContext["remote"]>;
  protocol?: Partial<TestRoundContext["protocol"]>;
  webDav?: Partial<TestRoundContext["webDav"]>;
  recovery?: Partial<TestRoundContext["recovery"]>;
  execution?: Partial<TestRoundContext["execution"]>;
  planning?: Partial<TestRoundContext["planning"]>;
  facts?: Partial<TestRoundContext["facts"]>;
  verification?: Partial<TestRoundContext["verification"]>;
  runtime?: Partial<TestRoundContext["runtime"]>;
  flags?: Partial<TestRoundContext["flags"]>;
}

/** 与 `SyncExecutor.createRoundResult()` 的初始字面量逐字段相同。 */
function createTestRoundResult(): SyncResult {
  return {
    success: false, uploaded: 0, downloaded: 0, foldersCreated: 0,
    foldersMoved: 0, foldersDeleted: 0, filesMoved: 0, deleted: 0,
    conflicts: 0, remoteDeletePending: 0, deferred: 0, skippedLarge: 0,
    skippedIgnored: 0, skippedInvalidName: 0, errors: 0, authExpired: false,
    message: "",
    runFacts: {
      termination: "normal", ordinaryPlanning: "not-entered",
      userFileChanges: "unknown",
    },
  };
}

/**
 * 建立与 `beginRound` 同形的测试上下文。
 *
 * 默认规格是普通手动同步轮，`operationEpoch` 为 0；分组覆盖按对象浅合并，
 * 用于补 `scope.syncScope`、`planning.plan` 等直接调用所需的事实。
 */
export function createTestRoundContext(
  overrides: TestRoundContextOverrides = {},
): TestRoundContext {
  const result: SyncResult = {
    ...createTestRoundResult(),
    ...overrides.result,
    runFacts: {
      ...createTestRoundResult().runFacts,
      ...overrides.result?.runFacts,
    },
  };
  const policy: AutomaticHandlingPolicy = {
    ...DEFAULT_AUTOMATIC_HANDLING_POLICY,
    ...overrides.policy,
  };
  const round = new SyncRoundContext(
    overrides.spec ?? { kind: "sync", origin: "manual" },
    {
      result,
      operationEpoch: overrides.operationEpoch ?? 0,
      automaticHandlingPolicy: policy,
      automaticHandlingMetrics: createAutomaticHandlingMetrics(policy),
      collectNetworkMetrics: false,
    },
  );
  if (overrides.scope) Object.assign(round.scope, overrides.scope);
  if (overrides.local) Object.assign(round.local, overrides.local);
  if (overrides.remote) Object.assign(round.remote, overrides.remote);
  if (overrides.protocol) Object.assign(round.protocol, overrides.protocol);
  if (overrides.webDav) Object.assign(round.webDav, overrides.webDav);
  if (overrides.recovery) Object.assign(round.recovery, overrides.recovery);
  if (overrides.execution) Object.assign(round.execution, overrides.execution);
  if (overrides.planning) Object.assign(round.planning, overrides.planning);
  if (overrides.facts) Object.assign(round.facts, overrides.facts);
  if (overrides.verification) {
    Object.assign(round.verification, overrides.verification);
  }
  if (overrides.runtime) Object.assign(round.runtime, overrides.runtime);
  if (overrides.flags) Object.assign(round.flags, overrides.flags);
  return round;
}

interface ExecutorRoundSlot {
  round: TestRoundContext | null;
}

/**
 * 安装测试上下文并返回执行器本身（便于在构造表达式上直接包裹）。
 *
 * 通过私有字段的同形断言写入；生产轮次仍由 `beginRound` 安装。
 */
export function installTestRound<T extends object>(
  executor: T,
  round: TestRoundContext = createTestRoundContext(),
): T {
  (executor as unknown as ExecutorRoundSlot).round = round;
  return executor;
}

/** 清除测试上下文；生产 `finishRound` 在轮末做同样的事。 */
export function clearTestRound(executor: object): void {
  (executor as unknown as ExecutorRoundSlot).round = null;
}
