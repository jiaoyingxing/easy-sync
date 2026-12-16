/**
 * 一轮同步的上下文（刀 3 / 3.2）。
 *
 * 每轮在 `run()` 入口新建、在 finally／异常收尾丢弃。承载只在“一轮之内”
 * 有效的执行器字段：本轮生效范围、扫描度量、完整远端快照、协议观察缓存、
 * WebDAV 快速路径与本轮执行计数。下一轮从默认值重新开始，不继承任何值。
 *
 * 字段按主题分组，不散成二十几个平铺字段；跨轮记忆（连续观察失败计数、
 * 并发池记忆、后台发布 tail 等）留在持有它的模块或执行器，不放进这里。
 *
 * 本模块只有类型与纯数据容器，不 import 界面或具体云端；协议对象与 WebDAV
 * 增量候选用泛型参数承载，执行器以真实类型实例化。
 *
 * 规则见 docs/topics/源码结构与分层约束.md §5 与
 * docs/archive/2026-12/20261205-043010 刀3 轮次显式化设计稿（待过目）.md §2.4。
 */

import type { AutomaticHandlingPolicy } from "./automatic-handling-policy";
import type {
  CanonicalPlanCandidateV2,
  FinalizedCanonicalPlanV2,
} from "./canonical-plan-v2";
import type { CanonicalPlannerStateV2 } from "./canonical-planner-state-v2";
import type { CommunityPluginJoinAuthorization } from "./community-plugin-join";
import type { CommunityPluginSyncPolicyV1 } from "./community-plugin-sync-policy";
import type { MigrationHoldV2 } from "./migration-hold-v2";
import type { PlanningDetailObservation } from "./planning-detail-observation";
import type { StateManager } from "./state-manager";
import type { SyncStateEnvelopeV2 } from "./state-envelope-v2";
import type { SharedSyncProtocolBindingV2 } from "./sync-protocol-v2";
import type { SharedSyncProtocolBindingV3 } from "./sync-protocol-v3";
import type { SyncResult } from "./sync-executor";
import type { SyncPlan } from "./types";
import type {
  AutomaticHandlingMetrics,
  SyncRunPhase,
  SyncRunPhaseDurations,
} from "./executor-metrics";
import type { DriveItem } from "./provider-types";
import type { LocalScanMetrics } from "./local-scanner";
import type {
  BaseFileEntry,
  LocalFileEntry,
  LocalFolderEntry,
  MutationLedgerEntryV1,
  RemoteFileEntry,
  SyncScope,
  V2ActivationReviewKind,
} from "./types";
import type { SyncRoundSpec } from "./sync-round-spec";

/** 本轮生效的云端范围；`null` 表示本轮还没解析出范围。 */
interface SyncRoundScopeState {
  activeSyncScope: SyncScope | null;
  syncScope: SyncScope | null;
  committedScope: SyncScope | null;
  restoredCommittedScopeFromDeltaCache: boolean;
}

/** 本机扫描度量；不参与任何决策，只进入轮末诊断。 */
interface SyncRoundLocalState {
  lastScanMetrics?: LocalScanMetrics;
  localEntries: LocalFileEntry[];
  localFolders: LocalFolderEntry[];
  localFolderScanComplete: boolean;
  planningLocalEntries: LocalFileEntry[];
  folderScanFailures: string[];
}

/** 远端事实：完整快照与轮初远端代次。 */
interface SyncRoundRemoteState {
  completeRemoteItems: DriveItem[] | null;
  startGeneration: number;
  remoteEntries: RemoteFileEntry[];
  baseEntries: BaseFileEntry[];
  cloudBaselineJson: string | null;
  seededBaseEntries: BaseFileEntry[];
  eTagUpdates: BaseFileEntry[];
  migrationRemoteItems: DriveItem[] | null;
}

/** 共享协议控制面观察缓存：只在没有协议写入的本轮内复用。 */
interface SyncRoundProtocolState<TObjects, TObservation> {
  fastPathObjects: TObjects | null;
  observation: TObservation | null;
  lastObservedObjects: TObjects | null;
  activationReviewKind: V2ActivationReviewKind | null;
  freshSharedProtocolBinding: SharedSyncProtocolBindingV3 | null;
  firstSyncVerificationProtocolBinding: unknown;
}

/** WebDAV manifest 快速路径的本轮候选与命中事实。 */
interface SyncRoundWebDavState<TCandidate> {
  fastPathEntries: {
    entries: RemoteFileEntry[];
    scope: SyncScope;
  } | null;
  rootCheckDeferredByFastPath: boolean;
  incrementalCandidate: TCandidate | null;
  remoteSnapshotFastPathHit: boolean;
}

/** 恢复类步骤在同一轮内留给后续步骤的事实。 */
interface SyncRoundRecoveryState {
  remotePreviewRequired: boolean;
  localVersionRecoveredDuringLedger: boolean;
  protectedMutationRecoveryRecords: MutationLedgerEntryV1[];
}

/** 本轮执行计数与可延后操作集合。 */
interface SyncRoundExecutionState {
  convergences: number;
  deferrableUnconfirmedUploadOperationIds: Set<string>;
  communityPluginSyncPolicy: CommunityPluginSyncPolicyV1 | null;
  migrationAuthorityCommittedThisRun: boolean;
  migrationExecutionHold: MigrationHoldV2 | null;
}

/** 本轮计划与 V2 信封事实。 */
interface SyncRoundPlanningState {
  canonicalPlanCandidate: CanonicalPlanCandidateV2 | null;
  migrationCandidateEnvelope: SyncStateEnvelopeV2 | null;
  migrationPlannerState: CanonicalPlannerStateV2 | null;
  committedV2Envelope: SyncStateEnvelopeV2 | null;
  canonicalSourceEnvelope: SyncStateEnvelopeV2 | null;
  finalizedCanonicalPlan: FinalizedCanonicalPlanV2 | null;
  plan: SyncPlan & { scope: SyncScope };
  configDir: string;
  joinAuthorizationsByPluginId: Map<
    string,
    Readonly<CommunityPluginJoinAuthorization>
  >;
}

/** `beginRound` 派生、后续步骤共享的轮级事实。 */
interface SyncRoundFactsState {
  prepareV2MigrationCandidate: boolean;
  public113MigrationInput: Awaited<
    ReturnType<StateManager["readPublic113MigrationInput"]>
  > | null;
  public113MigrationEvidence: boolean;
  takeOverPublic113MutationLedger: boolean;
  attemptV2Activation: boolean;
  resumeCommittedV2Migration: boolean;
  recoveryOnly: boolean;
  mutationRecordsAtRunStart: number;
  recoveryRecordsAtStart: number;
  pendingFirstSyncProtocolBinding: SharedSyncProtocolBindingV2 | null;
}

/** 首同步验证会话的可变句柄。 */
interface SyncRoundVerificationState {
  firstSyncVerificationOperationId: string | null;
  verifiedFirstSyncRemoteHashesById: ReadonlyMap<string, string>;
}

/** 本轮输出。 */
interface SyncRoundOutputState {
  result: SyncResult;
}

/** 轮级运行时常量与阶段计时的宿主。 */
interface SyncRoundRuntimeState {
  operationEpoch: number;
  automaticHandlingPolicy: AutomaticHandlingPolicy;
  automaticHandlingMetrics: AutomaticHandlingMetrics;
  phasesMs: SyncRunPhaseDurations;
  runStartedAt: number;
  collectNetworkMetrics: boolean;
  /** Planning cost detail (knife 0); null until the planning phase starts. */
  planningDetail: PlanningDetailObservation | null;
}

/** 收尾需要读取的轮级布尔事实。 */
interface SyncRoundFlags {
  unexpectedFailure: boolean;
  runMetricsStarted: boolean;
}

/** `beginRound` 建立上下文时必须带入的运行时常量。 */
interface SyncRoundContextInput {
  result: SyncResult;
  operationEpoch: number;
  automaticHandlingPolicy: AutomaticHandlingPolicy;
  automaticHandlingMetrics: AutomaticHandlingMetrics;
  collectNetworkMetrics: boolean;
}

/**
 * 每轮新建的同步上下文。
 *
 * 泛型：
 * - `TProtocolObjects`：共享协议控制面对象快照；
 * - `TProtocolObservation`：共享协议观察结果；
 * - `TWebDavIncrementalCandidate`：WebDAV manifest 增量候选。
 */
export class SyncRoundContext<
  TProtocolObjects = unknown,
  TProtocolObservation = unknown,
  TWebDavIncrementalCandidate = unknown,
> {
  readonly scope: SyncRoundScopeState = {
    activeSyncScope: null,
    syncScope: null,
    committedScope: null,
    restoredCommittedScopeFromDeltaCache: false,
  };
  readonly local: SyncRoundLocalState = {
    localEntries: [],
    localFolders: [],
    localFolderScanComplete: false,
    planningLocalEntries: [],
    folderScanFailures: [],
  };
  readonly remote: SyncRoundRemoteState = {
    completeRemoteItems: null,
    startGeneration: 0,
    remoteEntries: [],
    baseEntries: [],
    cloudBaselineJson: null,
    seededBaseEntries: [],
    eTagUpdates: [],
    migrationRemoteItems: null,
  };
  readonly protocol: SyncRoundProtocolState<
    TProtocolObjects,
    TProtocolObservation
  > = {
    fastPathObjects: null,
    observation: null,
    lastObservedObjects: null,
    activationReviewKind: null,
    freshSharedProtocolBinding: null,
    firstSyncVerificationProtocolBinding: null,
  };
  readonly webDav: SyncRoundWebDavState<TWebDavIncrementalCandidate> = {
    fastPathEntries: null,
    rootCheckDeferredByFastPath: false,
    incrementalCandidate: null,
    remoteSnapshotFastPathHit: false,
  };
  readonly recovery: SyncRoundRecoveryState = {
    remotePreviewRequired: false,
    localVersionRecoveredDuringLedger: false,
    protectedMutationRecoveryRecords: [],
  };
  readonly execution: SyncRoundExecutionState = {
    convergences: 0,
    deferrableUnconfirmedUploadOperationIds: new Set<string>(),
    communityPluginSyncPolicy: null,
    migrationAuthorityCommittedThisRun: false,
    migrationExecutionHold: null,
  };
  readonly planning: SyncRoundPlanningState = {
    canonicalPlanCandidate: null,
    migrationCandidateEnvelope: null,
    migrationPlannerState: null,
    committedV2Envelope: null,
    canonicalSourceEnvelope: null,
    finalizedCanonicalPlan: null,
    plan: {
      items: [], lastTotalFiles: 0, confirmed: false,
      scope: { accountId: "", driveId: "", vaultFolderId: "", filesRootId: "" },
    },
    configDir: "",
    joinAuthorizationsByPluginId: new Map(),
  };
  readonly facts: SyncRoundFactsState = {
    prepareV2MigrationCandidate: false,
    public113MigrationInput: null,
    public113MigrationEvidence: false,
    takeOverPublic113MutationLedger: false,
    attemptV2Activation: false,
    resumeCommittedV2Migration: false,
    recoveryOnly: false,
    mutationRecordsAtRunStart: 0,
    recoveryRecordsAtStart: 0,
    pendingFirstSyncProtocolBinding: null,
  };
  readonly verification: SyncRoundVerificationState = {
    firstSyncVerificationOperationId: null,
    verifiedFirstSyncRemoteHashesById: new Map<string, string>(),
  };
  readonly output: SyncRoundOutputState;
  readonly runtime: SyncRoundRuntimeState;
  readonly flags: SyncRoundFlags = {
    unexpectedFailure: false,
    runMetricsStarted: false,
  };
  private activePhase: SyncRunPhase | null = "recovery";
  private activePhaseStartedAt = 0;

  /**
   * @param spec 本轮规格；上下文只读保存，供后续步骤按种类分支时使用。
   * @param input 本轮运行时常量；由 `beginRound` 在策略派生后传入。
   */
  constructor(
    readonly spec: SyncRoundSpec,
    input: SyncRoundContextInput,
  ) {
    this.output = { result: input.result };
    this.runtime = {
      operationEpoch: input.operationEpoch,
      automaticHandlingPolicy: input.automaticHandlingPolicy,
      automaticHandlingMetrics: input.automaticHandlingMetrics,
      phasesMs: {
        recovery: 0,
        scan: 0,
        remotePrepare: 0,
        baseline: 0,
        remoteChanges: 0,
        planning: 0,
        reviewWait: 0,
        transfer: 0,
        commit: 0,
      },
      runStartedAt: 0,
      collectNetworkMetrics: input.collectNetworkMetrics,
      planningDetail: null,
    };
  }

  /** 从历史 `runStartedAt` 时刻开始本轮阶段计时。 */
  startPhaseTracking(startedAt: number): void {
    this.runtime.runStartedAt = startedAt;
    this.activePhaseStartedAt = startedAt;
  }

  /** 结束当前阶段并累计耗时；与旧 `finishActivePhase` 逐字同义。 */
  finishActivePhase(): void {
    if (!this.activePhase) return;
    this.runtime.phasesMs[this.activePhase] += Math.max(
      0,
      Date.now() - this.activePhaseStartedAt,
    );
    this.activePhase = null;
  }

  /** 切换阶段；与旧 `enterPhase` 逐字同义。 */
  enterPhase(nextPhase: SyncRunPhase): void {
    this.finishActivePhase();
    this.activePhase = nextPhase;
    this.activePhaseStartedAt = Date.now();
  }

  /** 审阅等待期间记 `reviewWait`，结束后恢复原阶段；与旧闭包逐字同义。 */
  async waitForReview(review: () => Promise<boolean>): Promise<boolean> {
    const priorPhase = this.activePhase;
    this.enterPhase("reviewWait");
    try {
      return await review();
    } finally {
      if (priorPhase) this.enterPhase(priorPhase);
    }
  }
}

/** Freeze the executor's measured span on the result before it reaches Main. */
export function stampSyncRunTiming(result: SyncResult, startedAt: number): number {
  const durationMs = Math.max(0, Date.now() - startedAt);
  if (result.runFacts) {
    result.runFacts.timing = { startedAt, durationMs };
  }
  return durationMs;
}
