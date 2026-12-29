/**
 * 同步轮次规格。
 *
 * 把执行器入口的 `mode`＋`SyncRunOptions` 映射成判别联合 `SyncRoundSpec`，
 * 并在入口拦下类型可表达、业务非法的组合。执行器保存并只按该规格读取
 * 轮次种类；`run()` 的旧参数仅是仍保留的调用兼容壳。本模块只有类型与
 * 纯函数：不 import 任何运行时模块（`SyncRunOptions` 等只为 `import type`），
 * 不依赖界面或具体云端。
 *
 * 兼容策略：`run()` 仍接收旧参数，由适配函数校验并派生规格；执行器内部
 * 已不再回写旧布尔开关，步骤通过 `round.spec` 取得轮次种类与修饰事实。
 *
 * 规则与取舍见 docs/topics/源码结构与分层约束.md §5、
 * docs/archive/2026-12/20261205-043010 刀3 轮次显式化设计稿（待过目）.md §2.2／§2.3。
 */

import type { CommunityPluginJoinAuthorization } from "./community-plugin-join";
import type { RemoteVaultScope } from "./provider-types";
import type { PlanReviewAuthorization } from "./types";
import type { SyncRunOptions } from "./sync-executor";

/** 一轮同步由谁发起。来源不是轮次种类，恢复类轮次只允许手动或首同步。 */
export type SyncRoundOrigin = "first" | "manual" | "auto";

/** 恢复类轮次允许的来源；自动轮不得替用户执行恢复。 */
type AttendedSyncRoundOrigin = Exclude<SyncRoundOrigin, "auto">;

/**
 * 所有轮次共享的字段。
 *
 * `reviewed` 是已经确认的计划审阅授权；`acknowledgeMigrationRisk` 是一次性
 * 允许创建共享 V2 协议的授权。两者不参与轮次判别。
 */
interface SyncRoundBase {
  origin: SyncRoundOrigin;
  reviewed?: PlanReviewAuthorization;
  acknowledgeMigrationRisk?: true;
}

/** 普通同步轮：首同步、手动、自动与已确认计划的执行都在此。 */
type SyncRoundSync = SyncRoundBase & {
  kind: "sync";
  /** Remotely Save 采纳标记；只有普通同步轮可以携带。 */
  rsAdoptionPending?: true;
  /** 首同步入口准入选择的新建/已有路线；只用于本轮建立首个远端范围。 */
  firstRemoteScopeIntent?: "existing" | "fresh";
  pendingFirstRemoteScope?: RemoteVaultScope; // 改范围重算时沿用的待确认范围身份（不持久化）
  /** 设备本地恢复授权；只有普通同步轮可以携带。 */
  communityPluginJoins?: readonly CommunityPluginJoinAuthorization[];
};

/** V2 状态损坏取证：只读远端，只允许手动或首同步发起。 */
type SyncRoundRecoverCorruptState = SyncRoundBase & {
  kind: "recover-corrupt-state";
  origin: AttendedSyncRoundOrigin;
};

/** 恢复被搁置的云端范围：只允许手动或首同步发起。 */
type SyncRoundRecoverRemoteScope = SyncRoundBase & {
  kind: "recover-remote-scope";
  origin: AttendedSyncRoundOrigin;
};

/** 只观察并结算未完成操作账本；即使全部结算也在规划之前返回。 */
type SyncRoundObserveLedger = SyncRoundBase & {
  kind: "observe-ledger";
};

/** 重置前的纯观察恢复：可发布 receipt／checkpoint，但不碰用户文件。 */
type SyncRoundObserveReset = SyncRoundBase & {
  kind: "observe-reset";
};

/** 只读预览：生成并持久化计划，但零文件变更、零 create 请求。 */
type SyncRoundPreview = SyncRoundBase & {
  kind: "preview";
};

/**
 * 一轮同步的判别联合。
 *
 * 形状上非法的组合（自动轮配恢复、预览配恢复、观察轮配社区插件授权、
 * `observe-reset` 缺 `observe-ledger` 语义）由类型拒绝；只需要设备状态
 * 才能判定的组合（恢复观察轮但 V2 未激活）仍留给运行时。
 */
export type SyncRoundSpec =
  | SyncRoundSync
  | SyncRoundRecoverCorruptState
  | SyncRoundRecoverRemoteScope
  | SyncRoundObserveLedger
  | SyncRoundObserveReset
  | SyncRoundPreview;

/** 入口前置闸的三种结局。`ready` 表示可以进入本轮。 */
type RoundPreflight =
  | { status: "already-running"; messageKey: "result.alreadyRunning" }
  | { status: "v2-recovery-blocked"; messageKey: "result.v2RecoveryBlocked" }
  | { status: "ready" };

/**
 * 前置闸需要的只读事实。
 *
 * `queuedSideActionCount` 取执行器侧动作队列长度；`options` 只需要
 * `recoveryOnly`，其余选项不参与闸门判定。
 */
interface RoundPreflightInput {
  running: boolean;
  sideActionRunning: boolean;
  queuedSideActionCount: number;
  isV2StateActive: boolean;
  options: Pick<SyncRunOptions, "recoveryOnly">;
}

/** 前置闸命中时返回的结果形状；与历史内联字面量逐字段相同。 */
interface RoundPreflightSyncResult {
  success: false;
  uploaded: 0;
  downloaded: 0;
  deleted: 0;
  conflicts: 0;
  remoteDeletePending: 0;
  deferred: 0;
  skippedLarge: 0;
  skippedIgnored: 0;
  skippedInvalidName: 0;
  errors: 0 | 1;
  authExpired: false;
  message: string;
}

/**
 * 判定入口前置闸：忙碌优先，其次恢复观察轮要求 V2 已激活。
 *
 * 顺序与旧内联实现一致：忙碌闸先于 `recoveryOnly` 非 V2 闸；
 * `mutationRecoveryObservationOnly` 的非法组合不在这里判定，而由
 * {@link legacyRunArgsToRoundSpec} 在闸门之后抛出。
 */
export function classifyRoundPreflight(
  input: RoundPreflightInput,
): RoundPreflight {
  if (
    input.running
    || input.sideActionRunning
    || input.queuedSideActionCount > 0
  ) {
    return { status: "already-running", messageKey: "result.alreadyRunning" };
  }
  if (input.options.recoveryOnly === true && !input.isV2StateActive) {
    return {
      status: "v2-recovery-blocked",
      messageKey: "result.v2RecoveryBlocked",
    };
  }
  return { status: "ready" };
}

/**
 * 把前置闸命中结果还原成 `run()` 的历史返回字面量。
 *
 * 忙碌闸 `errors` 为 0，V2 恢复阻断为 1；其余字段两态相同。
 */
export function roundPreflightResult(
  preflight: Exclude<RoundPreflight, { status: "ready" }>,
  message: string,
): RoundPreflightSyncResult {
  return {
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
    errors: preflight.status === "v2-recovery-blocked" ? 1 : 0,
    authExpired: false,
    message,
  };
}

/**
 * 把旧的 `run()` 参数映射成轮次规格。
 *
 * 生产中的 11 种组合都能表达；无法表达的非法形状在这里抛出清晰错误：
 * - `mutationRecoveryObservationOnly` 缺 `recoveryOnly`（错误文案保持现文）；
 * - 恢复类轮次配自动来源；
 * - 只读预览与恢复类／观察类开关共现；
 * - 恢复类两个开关同时出现；
 * - 观察类轮次携带社区插件加入授权。
 *
 * `skipConfirmation` 不进入规格：规格只描述“这一轮做什么”，
 * 是否跳过确认仍由 `run()` 的既有位置参数承担。
 */
export function legacyRunArgsToRoundSpec(
  mode: SyncRoundOrigin,
  _skipConfirmation: boolean,
  reviewedAuthorization: PlanReviewAuthorization | undefined,
  options: SyncRunOptions = {},
): SyncRoundSpec {
  const recoveryOnly = options.recoveryOnly === true;
  const observationOnly = options.mutationRecoveryObservationOnly === true;
  const corruptState = options.recoverV2CorruptState === true;
  const remoteScope = options.recoverV2RemoteScope === true;
  const preview = options.readOnlyPreview === true;
  const rsAdoptionPending = options.rsAdoptionPending === true;
  const firstRemoteScopeIntent = options.firstRemoteScopeIntent;
  const joinAuthorizations = options.communityPluginJoinAuthorizations;
  // `rsAdoptionPending` comes from a persisted marker that `dispatchSyncRun`
  // merges into every round. Observation/recovery rounds return before
  // baseline seeding, so dropping it from their spec is behavior-preserving;
  // a preview would consume it, so preview+RS is rejected below instead of
  // silently changing the previewed plan.
  if (observationOnly && !recoveryOnly) {
    throw new Error(
      "Mutation recovery observation-only mode requires recovery-only",
    );
  }
  const base: SyncRoundBase = {
    origin: mode,
    ...(reviewedAuthorization ? { reviewed: reviewedAuthorization } : {}),
    ...(options.acknowledgeMigrationRisk === true
      ? { acknowledgeMigrationRisk: true }
      : {}),
  };
  if (corruptState || remoteScope) {
    if (corruptState && remoteScope) {
      throw new Error(
        "recoverV2CorruptState and recoverV2RemoteScope cannot be combined",
      );
    }
    if (recoveryOnly || preview) {
      throw new Error(
        "V2 recovery rounds cannot be combined with recovery-only or read-only preview",
      );
    }
    if (mode === "auto") {
      throw new Error(
        "V2 recovery rounds cannot originate from an automatic sync",
      );
    }
    return corruptState
      ? { ...base, kind: "recover-corrupt-state", origin: mode }
      : { ...base, kind: "recover-remote-scope", origin: mode };
  }
  if (recoveryOnly) {
    if (preview) {
      throw new Error(
        "recoveryOnly cannot be combined with readOnlyPreview",
      );
    }
    if (joinAuthorizations && joinAuthorizations.length > 0) {
      throw new Error(
        "Community plugin join authorizations are only valid on ordinary sync rounds",
      );
    }
    return observationOnly
      ? { ...base, kind: "observe-reset" }
      : { ...base, kind: "observe-ledger" };
  }
  if (preview) {
    if (rsAdoptionPending) {
      throw new Error(
        "Remotely Save adoption is only valid on ordinary sync rounds",
      );
    }
    if (joinAuthorizations && joinAuthorizations.length > 0) {
      throw new Error(
        "Community plugin join authorizations are only valid on ordinary sync rounds",
      );
    }
    return { ...base, kind: "preview" };
  }
  return {
    ...base,
    kind: "sync",
    ...(rsAdoptionPending ? { rsAdoptionPending: true } : {}),
    ...(firstRemoteScopeIntent ? { firstRemoteScopeIntent } : {}),
    ...(options.pendingFirstRemoteScope ? { pendingFirstRemoteScope: options.pendingFirstRemoteScope } : {}),
    ...(joinAuthorizations && joinAuthorizations.length > 0
      ? { communityPluginJoins: joinAuthorizations }
      : {}),
  };
}

/**
 * Parameters for the single ordinary round that continues after a terminated
 * V2 recovery round: drop every recovery-only marker while keeping ordinary
 * modifiers (RS adoption marker, plugin joins, migration acknowledgement).
 * The caller carries the reviewed authorization and skip-confirmation policy
 * in their existing positions.
 */
export function ordinaryContinuationRunOptions(
  options: SyncRunOptions,
): SyncRunOptions {
  const next = { ...options };
  delete next.readOnlyPreview;
  delete next.recoverV2RemoteScope;
  delete next.recoverV2CorruptState;
  delete next.recoveryOnly;
  delete next.mutationRecoveryObservationOnly;
  return next;
}

/** 只读预览轮。 */
export function roundIsReadOnlyPreview(spec: SyncRoundSpec): boolean {
  return spec.kind === "preview";
}

/** 重置前的纯观察轮。 */
export function roundIsResetObservation(spec: SyncRoundSpec): boolean {
  return spec.kind === "observe-reset";
}

/** 只观察并结算未完成操作账本的轮次（含重置前观察）。 */
export function roundRequestsRecoveryOnly(spec: SyncRoundSpec): boolean {
  return roundKindIsRecoveryOnly(spec.kind);
}

/** The recovery-only kinds: observe the active ledger (optionally for reset). */
export function roundKindIsRecoveryOnly(
  kind: SyncRoundSpec["kind"],
): boolean {
  return kind === "observe-ledger" || kind === "observe-reset";
}

/** 只有普通同步轮可携带社区插件加入授权。 */
export function roundCommunityPluginJoinAuthorizations(
  spec: SyncRoundSpec,
): readonly CommunityPluginJoinAuthorization[] {
  return spec.kind === "sync" ? spec.communityPluginJoins ?? [] : [];
}

/** 只有普通同步轮可携带 Remotely Save 采纳标记。 */
export function roundRsAdoptionPending(spec: SyncRoundSpec): boolean {
  return spec.kind === "sync" && spec.rsAdoptionPending === true;
}
