import { sha256Hex } from "../crypto";
import { projectDiagnosticData, type DiagEntry } from "./diagnostic-logger";
import {
  diagRunSummarySegmentOf,
  type DiagRunSummarySegment,
} from "./diagnostic-run-summary";
import { isRecord } from "../obsidian-compat";
import {
  SHARED_SYNC_PROTOCOL_PROFILE_DIAGNOSTIC_EVENT,
  type SharedSyncProtocolInconsistencyEvidence,
  type SharedSyncProtocolInconsistencyReason,
} from "./shared-sync-protocol-profile";
import { resolveContentEquality } from "./content-equality";
import type {
  VaultCloudClientDetection,
  VaultSyncPluginDetection,
} from "./cloud-client-environment";
import {
  describeMissingRunSummaries,
  DIAG_RUN_SUMMARY_LIMIT,
  formatDiagRunSummaryTable,
  type DiagRunSummary,
} from "./diagnostic-run-summary";
import {
  isLanDiagnosticLogEntry,
  LAN_DIAGNOSTIC_LOG_LIMIT,
} from "./diagnostic-lan-evidence";
import type { CommunityPluginInventoryItem } from "./community-plugin-inventory";
import {
  isCommunityPluginDataSelected,
  isPluginSelected,
  type CommunityPluginSyncPolicyV1,
} from "./community-plugin-sync-policy";
import type {
  BaseFileEntry,
  FolderMutationActionV2,
  ManualMutationResolutionAuditV1,
  MutationAction,
  MutationIntentV1,
  MutationLedgerEntryV1,
  RemoteFileEntry,
  RemoteFolderEntry,
  SyncFileErrorFactV1,
  SyncActionType,
  SyncPlanItem,
} from "./types";
import type { RemoteNodeV2 } from "./remote-index-v2";
import { buildBlockedUploadRemoteFacts } from "./blocked-upload-version-history";
import type { PendingIssue, SyncHistoryEntry } from "./state-manager";
import {
  collectSyncHistoryDeferredFacts,
  type RemoteScopeRecoveryVerificationProgress,
} from "./sync-progress";

const shortHash = (value?: string): string => value
  ? value.toLowerCase().slice(0, 12)
  : "—";const shortOpaque = (value?: string): string => value
  ? value.slice(0, 12)
  : "—";

interface ConflictDiagnosticEvidence {
  equalityStatus: "equal" | "different" | "unknown";
  equalityProof: string;
  localHash: string;
  localSize?: number;
  localMtime?: number;
  localQuickXor: string;
  remoteSha256: string;
  remoteQuickXor: string;
  remoteSize?: number;
  remoteMtime?: number;
  remoteETag?: string;
  hasDecisionToken: boolean;
}

interface SyncHistoryActionCounts {
  uploaded: number;
  downloaded: number;
  filesMoved: number;
  foldersCreated: number;
  foldersMoved: number;
  foldersDeleted: number;
  filesDeleted: number;
}

type V2StorageAuthorityReportEvidence =
  | {
      kind: "json";
      stateCommitSeq: number;
      lifecycleEpoch: number;
    }
  | {
      kind: "indexeddb";
      databaseFingerprint: string;
      stateCommitSeq: number;
      lifecycleEpoch: number;
    };

export function formatV2StorageAuthorityEvidence(
  input: V2StorageAuthorityReportEvidence | null,
): string {
  if (!input) return "—";
  const revision = `commit ${input.stateCommitSeq} / epoch ${input.lifecycleEpoch}`;
  return input.kind === "indexeddb"
    ? `indexeddb（database fingerprint ${input.databaseFingerprint} / ${revision}）`
    : `json（${revision}）`;
}

/**
 * The generation of the running code, printed next to the manifest version the
 * header carries. The two come from different files (`main.js` vs
 * `manifest.json`), so a plugin folder assembled from two installs shows the
 * split here instead of silently running the older build (2026-10-13 field
 * report: store-installed 1.5.0 under a 1.5.7 version label).
 */
export function formatBuildVersionEvidence(
  bakedVersion: string | null,
  manifestVersion: string,
): string {
  if (!bakedVersion) return "**代码内版本**: 不可用（本构筑物未注入版本）";
  return bakedVersion === manifestVersion
    ? `**代码内版本**: ${bakedVersion}`
    : `**代码内版本**: ${bakedVersion}（与上方版本号 ${manifestVersion} 不一致——插件文件与版本号可能来自不同安装）`;
}

export function formatDiagnosticAutomaticSyncSummary(input: {
  intervalMinutes: number;
  paused: boolean;
  changeDelaySeconds: number;
  startupSyncEnabled: boolean;
  dirtyPending: boolean;
  activity: string;
}): [string, string] {
  // 总开关是三条通道（定时／修改后触发／启动后）的派生态：只看定时会把
  // 「定时 0、其它通道开着」的设备写成「自动同步已关闭」（2026-10-29）。
  const channels: string[] = [];
  if (input.intervalMinutes > 0) {
    channels.push(`每 ${input.intervalMinutes} 分钟`);
  }
  if (input.changeDelaySeconds > 0) channels.push("修改后触发");
  if (input.startupSyncEnabled) channels.push("启动后立即同步");
  if (channels.length === 0) {
    return [
      "**自动同步**: 已关闭",
      "**修改后触发同步**: 未启用（自动同步已关闭）",
    ];
  }
  const masterLine = input.paused
    ? "**自动同步**: 已暂停"
    : `**自动同步**: 运行中（${channels.join("；")}）`;
  const changeLine = input.changeDelaySeconds > 0
    ? `**修改后触发同步**: 本机变化后等待 ${input.changeDelaySeconds} 秒（${input.dirtyPending
      ? "已有待处理变化"
      : "当前无待处理变化"}）/ 当前状态：${input.activity}`
    : "**修改后触发同步**: 已关闭";
  return [masterLine, changeLine];
}

/**
 * A3 (2026-10-26): the six evidence cells of one failure fact, reduced to
 * report text. A missing field renders as "—" and is never guessed — a legacy
 * row without `error` and a failure that produced no evidence look the same.
 * Presentation only: this never feeds a decision.
 */
function projectSyncFileErrorFactCells(
  fact: SyncFileErrorFactV1 | undefined,
  formatSize: (bytes?: number) => string,
  fileSize?: number,
): {
  errorType: string;
  statusCode: string;
  graphCode: string;
  moved: string;
  tier: string;
  attempts: string;
} {
  return {
    errorType: fact?.errorType ?? "—",
    // 0 is a real value here ("no HTTP response at all"), never falsy-fallback.
    statusCode: fact?.statusCode === undefined ? "—" : String(fact.statusCode),
    graphCode: fact?.graphCode ?? "—",
    moved: fact?.transferredBytes === undefined
      ? "—"
      : `${formatSize(fact.transferredBytes)}/${
        fileSize === undefined ? "—" : formatSize(fileSize)
      }`,
    tier: fact?.tier ?? "—",
    attempts: fact?.attempts === undefined ? "—" : String(fact.attempts),
  };
}

/** One-line evidence suffix of a "失败文件明细" row. Never wraps and never
 *  dumps JSON: the six cells stay in a fixed order so two reports can be
 *  diffed line by line. */
export function formatSyncFileErrorFactSuffix(
  fact: SyncFileErrorFactV1 | undefined,
  formatSize: (bytes?: number) => string,
  fileSize?: number,
): string {
  const cells = projectSyncFileErrorFactCells(fact, formatSize, fileSize);
  return `— type=${cells.errorType} status=${cells.statusCode} code=${cells.graphCode}`
    + ` moved=${cells.moved} tier=${cells.tier} retries=${cells.attempts}`;
}

/** The four evidence columns the "待处理项" table adds (A3, 2026-10-26):
 *  error class, bytes already moved, transport tier, retry attempts. */
export function projectSyncFileErrorFactColumns(
  fact: SyncFileErrorFactV1 | undefined,
  formatSize: (bytes?: number) => string,
): {
  errorType: string;
  transferred: string;
  tier: string;
  attempts: string;
} {
  const cells = projectSyncFileErrorFactCells(fact, formatSize);
  return {
    errorType: cells.errorType,
    transferred: fact?.transferredBytes === undefined
      ? "—"
      : formatSize(fact.transferredBytes),
    tier: cells.tier,
    attempts: cells.attempts,
  };
}

export function projectSyncHistoryActionCounts(
  entry: {
    uploaded: number;
    downloaded: number;
    filesMoved?: number;
    foldersCreated?: number;
    foldersMoved?: number;
    foldersDeleted?: number;
    deleted: number;
  },
): SyncHistoryActionCounts {
  return {
    uploaded: entry.uploaded,
    downloaded: entry.downloaded,
    filesMoved: entry.filesMoved ?? 0,
    foldersCreated: entry.foldersCreated ?? 0,
    foldersMoved: entry.foldersMoved ?? 0,
    foldersDeleted: entry.foldersDeleted ?? 0,
    filesDeleted: entry.deleted,
  };
}

/** Build a no-I/O explanation from the same evidence used by sync planning. */
export function buildConflictEvidence(
  item: SyncPlanItem,
  base?: BaseFileEntry,
): ConflictDiagnosticEvidence {
  const equality = item.local && item.remote
    ? resolveContentEquality({ local: item.local, remote: item.remote, base })
    : { status: "unknown" as const, proof: "missingSide" };
  return {
    equalityStatus: equality.status,
    equalityProof: equality.proof,
    localHash: shortHash(item.local?.hash),
    localSize: item.local?.size,
    localMtime: item.local?.mtime,
    localQuickXor: shortOpaque(item.local?.quickXorHash),
    remoteSha256: shortHash(item.remote?.sha256Hash),
    remoteQuickXor: shortOpaque(item.remote?.quickXorHash),
    remoteSize: item.remote?.size,
    remoteMtime: item.remote?.mtime,
    remoteETag: item.remote?.eTag,
    hasDecisionToken: Boolean(item.decisionToken),
  };
}

/** Latest entry of one fixed round-summary kind. The names live in
 *  `diagnostic-run-summary` (shared with the `snapshot` bypass and the 20-round
 *  table) so the report can never drift from the logger's side channel. */
function findLatestRunSummaryEntry(
  entries: readonly DiagEntry[],
  segment: DiagRunSummarySegment,
): DiagEntry | undefined {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (diagRunSummarySegmentOf(entry) === segment) return entry;
  }
  return undefined;
}

export function findLatestPhaseSummary(
  entries: readonly DiagEntry[],
): DiagEntry | undefined {
  return findLatestRunSummaryEntry(entries, "phase");
}

export function findLatestNetworkSummary(
  entries: readonly DiagEntry[],
): DiagEntry | undefined {
  return findLatestRunSummaryEntry(entries, "network");
}

export function findLatestTransferSummary(
  entries: readonly DiagEntry[],
): DiagEntry | undefined {
  return findLatestRunSummaryEntry(entries, "transfer");
}

export function findLatestAutomaticHandlingSummary(
  entries: readonly DiagEntry[],
): DiagEntry | undefined {
  return findLatestRunSummaryEntry(entries, "automatic");
}

const SHARED_PROTOCOL_REASONS = new Set<SharedSyncProtocolInconsistencyReason>([
  "invalid-v2",
  "unsupported-v2",
  "invalid-v3",
  "unsupported-v3",
  "v2-scope-mismatch",
  "v3-only-unbound",
  "recovery-proof-incomplete",
  "binding-mismatch",
  "generation-mismatch",
  "predecessor-mismatch",
  "target-slot-occupied",
]);

/** Read only the fixed, already-redacted protocol profile diagnostic event. */
export function findLatestSharedProtocolProfileSummary(
  entries: readonly DiagEntry[],
): SharedSyncProtocolInconsistencyEvidence | undefined {
  for (const entry of [...entries].reverse()) {
    if (
      entry.cat !== "state"
      || entry.msg !== SHARED_SYNC_PROTOCOL_PROFILE_DIAGNOSTIC_EVENT
      || !isRecord(entry.data)
      || entry.data.status !== "inconsistent"
      || typeof entry.data.reason !== "string"
      || !SHARED_PROTOCOL_REASONS.has(
        entry.data.reason as SharedSyncProtocolInconsistencyReason,
      )
      || !isGenerationSummary(entry.data.v2Generation)
      || !isGenerationSummary(entry.data.v3Generation)
      || (
        entry.data.predecessor !== "match"
        && entry.data.predecessor !== "mismatch"
        && entry.data.predecessor !== "unavailable"
      )
    ) continue;
    return {
      status: "inconsistent",
      reason: entry.data.reason as SharedSyncProtocolInconsistencyReason,
      v2Generation: entry.data.v2Generation,
      v3Generation: entry.data.v3Generation,
      predecessor: entry.data.predecessor,
    };
  }
  return undefined;
}

function isGenerationSummary(value: unknown): value is string {
  return value === "—"
    || (typeof value === "string" && /^[0-9a-f]{12}$/.test(value));
}

interface MutationRecoverySummary {
  total: number;
  intentOnly: number;
  receiptPendingCommit: number;
  byAction: Record<MutationAction | FolderMutationActionV2, number>;
}

/** Summarize durable recovery state without exposing paths or remote IDs. */
export function summarizeMutationRecovery(
  entries: readonly MutationLedgerEntryV1[],
): MutationRecoverySummary {
  const byAction: Record<MutationAction | FolderMutationActionV2, number> = {
    upload: 0,
    download: 0,
    deleteRemote: 0,
    renameRemote: 0,
    moveLocal: 0,
    deleteLocal: 0,
    merge: 0,
    createLocalFolder: 0,
    createRemoteFolder: 0,
    moveLocalFolder: 0,
    moveRemoteFolder: 0,
    deleteLocalFolder: 0,
    deleteRemoteFolder: 0,
  };
  let intentOnly = 0;
  let receiptPendingCommit = 0;
  for (const entry of entries) {
    byAction[entry.intent.action]++;
    if (entry.receipt) receiptPendingCommit++;
    else intentOnly++;
  }
  return {
    total: entries.length,
    intentOnly,
    receiptPendingCommit,
    byAction,
  };
}

/**
 * D3：报告开始那一刻冻结的 StateManager 事实。账本 getter 读的是活的 `data`；
 * 报告在 `diag.snapshot()` 等 await 之后才渲染各节，若那时再读 remoteGeneration／
 * baseSnapshot／mutationLedger 等，后台轮次刚落的账会把两轮混进同一份报告。
 * 这里只留报告真正用到的字段，值在首次 await 之前已经拷成普通数组／对象。
 */
export interface DiagnosticReportStateSnapshot {
  planReviewActive: boolean;
  planReviewRevision: number;
  remoteGeneration: number;
  baseSnapshot: readonly BaseFileEntry[];
  remoteSnapshot: readonly RemoteFileEntry[];
  remoteFolders: readonly RemoteFolderEntry[];
  remoteDeltaLink: string | null;
  isV2AuthoritySelected: boolean;
  isV2StateActive: boolean;
  hasV2StateLoadRecoveryBlock: boolean;
  hasV2RemoteScopeRecovery: boolean;
  mutationLedger: readonly MutationLedgerEntryV1[];
  mutationRecoveryQuarantine: readonly unknown[];
  hasMutationRecoveryQuarantineCorruption: boolean;
  manualMutationResolutionAudit: readonly ManualMutationResolutionAuditV1[];
  /** 冻结时刻的基线条目查询（只收待处理冲突涉及的路径）。 */
  getBaseEntry(path: string): BaseFileEntry | undefined;
}

/**
 * 报告要冻结的 StateManager 形状（结构化类型：真实 manager 的 getter 直接满足）。
 * `state-manager.ts` 不反向依赖本模块，类型导入只用于静态核对。
 */
interface DiagnosticReportStateSource {
  readonly planReviewActive: boolean;
  readonly planReviewRevision: number;
  readonly remoteGeneration: number;
  readonly baseSnapshot: readonly BaseFileEntry[];
  readonly remoteSnapshot: readonly RemoteFileEntry[];
  readonly remoteFolders: readonly RemoteFolderEntry[];
  readonly remoteDeltaLink: string | null;
  readonly isV2AuthoritySelected: boolean;
  readonly isV2StateActive: boolean;
  readonly hasV2StateLoadRecoveryBlock: boolean;
  readonly hasV2RemoteScopeRecovery: boolean;
  readonly mutationLedger: readonly MutationLedgerEntryV1[];
  readonly mutationRecoveryQuarantine: readonly unknown[];
  readonly hasMutationRecoveryQuarantineCorruption: boolean;
  readonly manualMutationResolutionAudit: readonly ManualMutationResolutionAuditV1[];
  readonly syncHistory: readonly SyncHistoryEntry[];
  readonly lastSyncTime: number;
  readonly pendingIssues: readonly PendingIssue[];
  readonly pendingConflicts: readonly SyncPlanItem[];
  readonly pendingRemoteDeletes: readonly SyncPlanItem[];
  getBaseEntry(path: string): BaseFileEntry | undefined;
}

/** D3：报告开始时冻结的整轮事实：账本字段 + 历史/待处理 + 进度核验。 */
interface DiagnosticReportFrozenFacts {
  history: SyncHistoryEntry[];
  lastSyncTime: number;
  pendingIssues: PendingIssue[];
  pendingConflicts: SyncPlanItem[];
  pendingRemoteDeletes: SyncPlanItem[];
  state: DiagnosticReportStateSnapshot;
  remoteScopeRecoverySummary:
    | RemoteScopeRecoveryVerificationProgress
    | undefined;
}

/**
 * D3：在报告首次 await 之前，把本轮要展示的全部事实冻结下来。
 * 只冻结报告真正会读的字段；基线只深拷待处理冲突涉及的条目，避免为一份报告
 * 拷贝整本账的基线。进度核验也在这里并入，免得它在 await 之后读活状态。
 */
export function freezeDiagnosticReportFacts(
  source: DiagnosticReportStateSource | null | undefined,
  progressRecoveryVerification:
    | RemoteScopeRecoveryVerificationProgress
    | null
    | undefined,
): DiagnosticReportFrozenFacts {
  const history = [...(source?.syncHistory ?? [])];
  const pendingIssues = [...(source?.pendingIssues ?? [])];
  const pendingConflicts = (source?.pendingConflicts ?? [])
    .map((item) => structuredClone(item));
  const pendingRemoteDeletes = [...(source?.pendingRemoteDeletes ?? [])];
  const baseSnapshot = [...(source?.baseSnapshot ?? [])];
  const conflictPaths = new Set(pendingConflicts.map((item) => item.path));
  const baseEntryByPath = new Map(
    baseSnapshot
      .filter((entry) => conflictPaths.has(entry.path))
      .map((entry) => [entry.path, structuredClone(entry)] as const),
  );
  const progressScopeRecovery = structuredClone(
    progressRecoveryVerification ?? null,
  );
  return {
    history,
    lastSyncTime: source?.lastSyncTime ?? 0,
    pendingIssues,
    pendingConflicts,
    pendingRemoteDeletes,
    state: {
      planReviewActive: source?.planReviewActive ?? false,
      planReviewRevision: source?.planReviewRevision ?? 0,
      remoteGeneration: source?.remoteGeneration ?? 0,
      baseSnapshot,
      remoteSnapshot: [...(source?.remoteSnapshot ?? [])],
      remoteFolders: [...(source?.remoteFolders ?? [])],
      remoteDeltaLink: source?.remoteDeltaLink ?? null,
      isV2AuthoritySelected: source?.isV2AuthoritySelected ?? false,
      isV2StateActive: source?.isV2StateActive ?? false,
      hasV2StateLoadRecoveryBlock:
        source?.hasV2StateLoadRecoveryBlock ?? false,
      hasV2RemoteScopeRecovery: source?.hasV2RemoteScopeRecovery ?? false,
      mutationLedger: structuredClone(source?.mutationLedger ?? []),
      mutationRecoveryQuarantine: structuredClone(
        source?.mutationRecoveryQuarantine ?? [],
      ),
      hasMutationRecoveryQuarantineCorruption:
        source?.hasMutationRecoveryQuarantineCorruption ?? false,
      manualMutationResolutionAudit: structuredClone(
        source?.manualMutationResolutionAudit ?? [],
      ),
      getBaseEntry: (path) => baseEntryByPath.get(path),
    },
    remoteScopeRecoverySummary:
      progressScopeRecovery
      ?? history.find((entry) => entry.remoteScopeRecovery !== undefined)
        ?.remoteScopeRecovery,
  };
}

interface CommunityPluginSyncDiagnosticSummary {
  files: {
    mode: CommunityPluginSyncPolicyV1["files"]["mode"];
    selected: number;
    ignoredOnDevice: number;
  };
  data: {
    mode: CommunityPluginSyncPolicyV1["data"]["mode"];
    selected: number;
    ignoredOnDevice: number;
  };
  inventory: {
    total: number;
    local: number;
    remote: number;
    localOnly: number;
    remoteOnly: number;
    manifestIssues: number;
  };
  remoteInventoryTrusted: boolean;
  policyFingerprint: string;
}

/** Summarize fine-grained plugin sync without exposing plugin names, IDs or data. */
export async function summarizeCommunityPluginSync(input: {
  policy: Readonly<CommunityPluginSyncPolicyV1>;
  inventory: readonly CommunityPluginInventoryItem[];
  remoteInventoryTrusted: boolean;
}): Promise<CommunityPluginSyncDiagnosticSummary> {
  const effectiveDataIgnoredIds = new Set(
    input.policy.data.ignoredPluginIds ?? [],
  );
  for (const item of input.inventory) {
    if (
      isPluginSelected(input.policy.data, item.id)
      && !isCommunityPluginDataSelected(input.policy, item.id)
    ) {
      effectiveDataIgnoredIds.add(item.id);
    }
  }
  const policyFingerprint = (
    await sha256Hex(new TextEncoder().encode(JSON.stringify({
      version: 1,
      files: {
        mode: input.policy.files.mode,
        pluginIds: [...input.policy.files.pluginIds].sort(),
        ignoredPluginIds: [
          ...(input.policy.files.ignoredPluginIds ?? []),
        ].sort(),
      },
      data: {
        mode: input.policy.data.mode,
        pluginIds: [...input.policy.data.pluginIds].sort(),
        ignoredPluginIds: [
          ...(input.policy.data.ignoredPluginIds ?? []),
        ].sort(),
      },
    })).buffer)
  ).slice(0, 12);
  return {
    files: {
      mode: input.policy.files.mode,
      selected: input.policy.files.mode === "selected"
        ? input.policy.files.pluginIds.filter(
            (pluginId) => isPluginSelected(input.policy.files, pluginId),
          ).length
        : 0,
      ignoredOnDevice: input.policy.files.ignoredPluginIds?.length ?? 0,
    },
    data: {
      mode: input.policy.data.mode,
      selected: input.policy.data.mode === "selected"
        ? input.policy.data.pluginIds.filter(
            (pluginId) =>
              isCommunityPluginDataSelected(input.policy, pluginId),
          ).length
        : 0,
      ignoredOnDevice: effectiveDataIgnoredIds.size,
    },
    inventory: {
      total: input.inventory.length,
      local: input.inventory.filter((item) => item.local).length,
      remote: input.inventory.filter((item) => item.remote).length,
      localOnly: input.inventory.filter((item) => item.local && !item.remote).length,
      remoteOnly: input.inventory.filter((item) => !item.local && item.remote).length,
      manifestIssues: input.inventory.filter((item) => item.manifestIssue).length,
    },
    remoteInventoryTrusted: input.remoteInventoryTrusted,
    policyFingerprint,
  };
}

/** Stable report-safe identity for account, drive, folder, eTag, or build values. */
export async function fingerprintOpaqueValue(value?: string): Promise<string> {
  if (!value) return "—";
  return (await sha256Hex(new TextEncoder().encode(value).buffer)).slice(0, 12);
}

/** Issue #18 round (P3-b4): attribute mid-activation input-digest drift on the
 *  device itself. The report shows which plugin data keys were recently
 *  written — key names and time only, never values (插件数据内容不进报告). */
export function computeChangedPluginDataKeys(
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>>,
): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed: string[] = [];
  for (const key of [...keys].sort((left, right) => left.localeCompare(right))) {
    const left = before[key];
    const right = after[key];
    if (left === right) continue;
    if (JSON.stringify(left ?? null) !== JSON.stringify(right ?? null)) {
      changed.push(key);
    }
  }
  return changed;
}

interface PluginDataWriteRecord {
  at: number;
  keys: string[];
}

export class RecentPluginDataWriteLog {
  private readonly entries: PluginDataWriteRecord[] = [];

  constructor(private readonly capacity = 20) {}

  record(at: number, keys: string[]): void {
    this.entries.push({ at, keys: [...keys] });
    if (this.entries.length > this.capacity) {
      this.entries.splice(0, this.entries.length - this.capacity);
    }
  }

  list(): readonly PluginDataWriteRecord[] {
    return [...this.entries];
  }
}

/** 把最近若干次 data.json 写入压成「同一组键 → 次数／首末次」。
 *
 *  读者要回答的是「哪些键在被反复改写」（写入风暴、键漂移），不是逐条回放
 *  同一次写入。原始记录仍按 20 条环形保留，聚合只发生在渲染这一层。 */
export function formatRecentPluginDataWrites(
  entries: readonly PluginDataWriteRecord[],
): string[] {
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = (at: number): string => {
    const date = new Date(at);
    return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${
      pad(date.getHours())
    }:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  };
  const groups = new Map<string, { count: number; first: number; last: number }>();
  for (const { at, keys } of entries) {
    const label = keys.length > 0 ? keys.join(", ") : "(键值无净变化)";
    const group = groups.get(label);
    if (!group) {
      groups.set(label, { count: 1, first: at, last: at });
      continue;
    }
    group.count++;
    group.first = Math.min(group.first, at);
    group.last = Math.max(group.last, at);
  }
  return [...groups.entries()]
    .sort((left, right) =>
      right[1].count - left[1].count || left[1].first - right[1].first
    )
    .map(([label, group]) =>
      group.count === 1
        ? `- ${label} — ${stamp(group.first)}`
        : `- ${label} — ${group.count} 次（${stamp(group.first)} ~ ${stamp(group.last)}）`
    );
}

/** 两项「云客户端把状态文件改坏」的日志计数（报告「云客户端同步环境」节）。
 *
 *  只读日志文本的错误类别，不判断同步方向或重试；计数为 0 也照样回报，
 *  由调用方决定怎么呈现。 */
export function countJournalAndLockErrors(
  entries: readonly DiagEntry[],
): { journalIntegrity: number; lockErrors: number } {
  const lockErrorPattern = /\b(?:EPERM|EBUSY|EACCES|ENOTEMPTY)\b/;
  const journalIntegrityPattern =
    /already contains different bytes|blocks delta retirement|record digest does not match/;
  let journalIntegrity = 0;
  let lockErrors = 0;
  for (const entry of entries) {
    if (entry.lvl !== "warn" && entry.lvl !== "error") continue;
    if (journalIntegrityPattern.test(entry.msg)) journalIntegrity++;
    if (
      lockErrorPattern.test(entry.msg)
      || (entry.data !== undefined
        && lockErrorPattern.test(
          JSON.stringify(projectDiagnosticData(entry.data)),
        ))
    ) {
      lockErrors++;
    }
  }
  return { journalIntegrity, lockErrors };
}

/** 云客户端同步环境节的报告投影：位置签名判定 + 两项日志计数。
 *
 *  两个计数读的是「近期可读日志窗口」（最近 3 个分段，覆盖完整窗口而非尾窗）。
 *  **空窗口上写「无」等于替设备出一个假的健康结论**，所以窗口为空时降级成
 *  「无法判定」。 */
export function formatCloudClientEnvironmentSection(input: {
  environment: VaultCloudClientDetection;
  syncPlugins: VaultSyncPluginDetection;
  /** 本份报告实际读到的日志条数（0 ⇒ 窗口为空，计数降级）。 */
  windowEntryCount: number;
  journalIntegrityCount: number;
  lockErrorCount: number;
}): string[] {
  const lines = ["## 云客户端同步环境", ""];
  const { environment } = input;
  if (!environment.assessable) {
    lines.push("**仓库位置**: 移动端无法判定（平台不提供仓库本地路径）");
  } else if (environment.detected && environment.service) {
    const serviceName =
      environment.service === "onedrive" ? "OneDrive 客户端" : "iCloud";
    lines.push(
      `**仓库位置**: 位于 ${serviceName}同步范围内（命中签名：${environment.signature}）`,
    );
    lines.push(`**风险**: ${serviceName}正在同步本仓库，与 EasySync 必然冲突，会导致同步反复失败、状态加载受阻或重置不完整。请移出仓库，确保 EasySync 是本仓库唯一的同步工具。`);
  } else {
    lines.push("**仓库位置**: 未命中 OneDrive/iCloud 客户端同步目录签名");
  }
  const syncPlugins = input.syncPlugins;
  const missingPluginSources = [
    ...(syncPlugins.communityAssessable ? [] : ["社区插件启用状态"]),
    ...(syncPlugins.builtInSyncAssessable ? [] : ["内置 Obsidian Sync 状态"]),
  ];
  if (syncPlugins.plugins.length > 0) {
    const names = syncPlugins.plugins.map((plugin) => plugin.name).join("、");
    lines.push(
      `**已启用同步插件**: ${names}（可能与 EasySync 同时改动本仓库${missingPluginSources.length > 0 ? "；另有部分来源无法判定" : ""}）`,
    );
    if (missingPluginSources.length > 0) {
      lines.push(`**未判定的插件来源**: ${missingPluginSources.join("、")}`);
    }
  } else if (missingPluginSources.length > 0) {
    lines.push(
      `**已启用同步插件**: 无法判定（${missingPluginSources.join("、")}不可读）`,
    );
  } else {
    lines.push("**已启用同步插件**: 未检测到已知的同步插件");
  }
  const pushCounts = (): void => {
    lines.push(`**账本完整性异常（近期可读日志窗口内）**: ${input.journalIntegrityCount === 0 ? "无" : `${input.journalIntegrityCount} 条（可能由云客户端改动状态文件引起）`}`);
    lines.push(`**本机文件锁错误（近期可读日志窗口内）**: ${input.lockErrorCount === 0 ? "无" : `${input.lockErrorCount} 条`}`);
    lines.push("");
  };
  if (input.windowEntryCount > 0) {
    pushCounts();
    return lines;
  }
  const reason = "日志窗口为空：还没有产生日志";
  lines.push(`**账本完整性异常**: 无法判定（${reason}）`);
  lines.push(`**本机文件锁错误**: 无法判定（${reason}）`);
  lines.push("");
  return lines;
}

/** 「近期异常日志」最多列出的证据条数；选择器与报告渲染共用，避免两处上限
 *  各写一个数字后漂移。 */
export const REPORT_ANOMALY_LOG_LIMIT = 200;

/**
 * 从可读日志窗口里选出报告证据需要的条目（切片前的完整合并窗口）。
 *
 * 普通 info 行不进入报告证据：只有 warn/error、局域网日志、OneDrive 的
 * `downloadFile` 行和最近一条自动处理摘要需要被报告看到。局域网与
 * downloadFile 行沿用报告展示上限（LAN 40 / 异常 200），warn/error 全带
 * 用于环境计数，避免尾窗把旧告警挤掉。
 */
export function selectReportEvidenceEntries(
  entries: readonly DiagEntry[],
): DiagEntry[] {
  const selected: DiagEntry[] = [];
  let lanCount = 0;
  let downloadCount = 0;
  let automaticCount = 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.lvl === "warn" || entry.lvl === "error") {
      selected.push(entry);
      continue;
    }
    if (isLanDiagnosticLogEntry(entry)) {
      if (lanCount < LAN_DIAGNOSTIC_LOG_LIMIT) {
        selected.push(entry);
        lanCount += 1;
      }
      continue;
    }
    if (
      entry.cat === "onedrive"
      && entry.lvl === "log"
      && entry.msg.includes("downloadFile")
    ) {
      if (downloadCount < REPORT_ANOMALY_LOG_LIMIT) {
        selected.push(entry);
        downloadCount += 1;
      }
      continue;
    }
    if (automaticCount === 0 && diagRunSummarySegmentOf(entry) === "automatic") {
      selected.push(entry);
      automaticCount += 1;
    }
  }
  return selected.reverse();
}

/** Format diag entry data for human-readable report output.
 *  Strings are returned as-is; objects/arrays are JSON-stringified after the
 *  shared safe projection, so a raw `Error` (whose own JSON form is `{}`)
 *  still shows its name/message/stack instead of empty evidence. */
export function formatDiagData(data: unknown): string {
  if (data === undefined || data === null) return "";
  if (typeof data === "string") return data;
  try {
    const serialized = JSON.stringify(projectDiagnosticData(data), null, 2);
    // Functions/symbols have no JSON form; keep a stable marker rather than
    // falling back to the default `[object Object]` stringification.
    return serialized === undefined
      ? "[Unserializable diagnostic data]"
      : serialized;
  } catch {
    // Exotic structures keep a deterministic, readable form.
    try {
      return Object.prototype.toString.call(data);
    } catch {
      return "[Unreadable]";
    }
  }
}

/** 最近几轮的阶段、请求与传输摘要（「最近 20 轮」整节）。
 *
 *  全部来自诊断日志；没有可读轮次时仍保留空窗口说明与「暂无」详情，不再写
 *  「诊断日志未开启」。最新一轮的三段详情只投影**同一轮**自己的摘要：
 *  该轮缺哪段就
 *  写哪段「暂无」，不回退到更早轮次（否则表格标 `missing`、详情却借前几轮
 *  的数据，读者会把两轮拼成一轮）。 */
export function formatRunSummarySection(input: {
  runSummaries: readonly DiagRunSummary[];
  entries: readonly DiagEntry[];
  time: (ts: number) => string;
  size: (bytes?: number) => string;
}): string[] {
  const { entries, runSummaries, time } = input;
  const lines = ["## 最近 20 轮阶段耗时与请求摘要", ""];
  const latestRunSummary = runSummaries[runSummaries.length - 1];
  // The detail block must stay on the newest round. Falling back to
  // `findLatest*Summary(entries)` pulled an earlier round's phase/transfer in
  // while the network segment could be the newest round's — a mixed round
  // labeled as "最新一轮详情". A missing segment is rendered as missing.
  const latestPhaseSummary = latestRunSummary?.phase;
  const latestNetworkSummary = latestRunSummary?.network;
  const latestTransferSummary = latestRunSummary?.transfer;
  lines.push(`**最近 20 轮汇总**（新→旧，最多 ${DIAG_RUN_SUMMARY_LIMIT} 轮）:`);
  lines.push("");
  const missingSummaryNote = describeMissingRunSummaries({
    roundCount: runSummaries.length,
    hasLogEntries: entries.length > 0,
  });
  if (runSummaries.length > 0) {
    for (const tableLine of formatDiagRunSummaryTable(runSummaries, {
      time,
      size: input.size,
    })) {
      lines.push(tableLine);
    }
    if (missingSummaryNote) {
      lines.push("");
      lines.push(`*${missingSummaryNote}*`);
    }
    if (runSummaries.some((round) =>
      !round.phase || !round.network || !round.transfer
    )) {
      lines.push("");
      lines.push("*表中 missing = 该轮没有这条摘要：可能由诊断日志写入失败、该轮未产生，或已滚出最近 3 个日志分段。*");
    }
  } else if (missingSummaryNote) {
    lines.push(`*${missingSummaryNote}*`);
  }
  lines.push("");
  lines.push("**最新一轮详情**:");
  lines.push("");
  if (latestPhaseSummary) {
    lines.push(`**记录时间**: ${time(latestPhaseSummary.ts)}`);
    lines.push("**同步阶段**:");
    lines.push("```json");
    lines.push(formatDiagData(latestPhaseSummary.data));
    lines.push("```");
  } else {
    lines.push("*暂无结构化阶段摘要；完成一轮同步后再生成报告。*");
  }
  if (latestNetworkSummary) {
    lines.push("");
    lines.push(`**OneDrive 请求与令牌获取**（${time(latestNetworkSummary.ts)}）:`);
    lines.push("```json");
    lines.push(formatDiagData(latestNetworkSummary.data));
    lines.push("```");
  } else {
    lines.push("");
    lines.push("*暂无结构化 OneDrive 请求摘要。*");
  }
  if (latestTransferSummary) {
    lines.push("");
    lines.push(`**文件传输与本机处理**（${time(latestTransferSummary.ts)}）:`);
    lines.push("```json");
    lines.push(formatDiagData(latestTransferSummary.data));
    lines.push("```");
  } else {
    lines.push("");
    lines.push("*暂无结构化文件传输摘要。*");
  }
  lines.push("");
  return lines;
}

/** Reset lineage recorded by the reset flow (survives the reset itself because
 *  it lives in the settings domain of plugin data). Lets any later report
 *  organize the device's surviving evidence: attribute logs to before/after
 *  the reset and embed the pre-reset report's core sections. */
export interface DiagnosticResetFacts {
  resetAt: number;
  variant: "normal" | "isolated" | "forced";
  /** File name (vault root) of the pre-reset report captured during that
   *  reset. Absent when the reset-time report generation failed. */
  preResetReportFile?: string;
  pluginVersion: string;
}

const DIAGNOSTIC_RESET_VARIANTS: ReadonlySet<string> = new Set([
  "normal",
  "isolated",
  "forced",
]);

export function parseDiagnosticResetFacts(value: unknown): DiagnosticResetFacts | null {
  if (!isRecord(value)) return null;
  const resetAt = value.resetAt;
  const variant = value.variant;
  const pluginVersion = value.pluginVersion;
  if (typeof resetAt !== "number" || !Number.isFinite(resetAt)) return null;
  if (typeof variant !== "string" || !DIAGNOSTIC_RESET_VARIANTS.has(variant)) return null;
  if (typeof pluginVersion !== "string" || pluginVersion.length === 0) return null;
  const preResetReportFile = value.preResetReportFile;
  if (preResetReportFile !== undefined && typeof preResetReportFile !== "string") return null;
  return {
    resetAt,
    variant: variant as DiagnosticResetFacts["variant"],
    ...(typeof preResetReportFile === "string" && preResetReportFile.length > 0
      ? { preResetReportFile }
      : {}),
    pluginVersion,
  };
}

/** Phase label for one log timestamp relative to the latest reset. Empty when
 *  no reset facts exist (the report keeps its pre-reset-facts shape). */
export function resetPhasePrefix(
  ts: number,
  facts: DiagnosticResetFacts | null,
): string {
  if (!facts) return "";
  return ts < facts.resetAt ? "【重置前】" : "【重置后】";
}

/** Core sections of a pre-reset report that are worth carrying into any later
 *  report: the wiped-state evidence. Anomaly logs are deliberately excluded —
 *  the disk JSONL they come from survives the reset and the current report
 *  already carries them. */
const PRE_RESET_REPORT_CORE_SECTIONS = [
  "## 当前同步概况",
  "## 技术状态证据",
  "## 近期同步记录",
  "## 当前待处理问题",
  "## 自动处理与恢复摘要",
] as const;

/** Embed ceiling for the pre-reset report excerpt. Measured basis: 8 real
 *  reports (2026-09-18~20, three test vaults) had core sections of 2,507–4,751
 *  chars; 16,000 chars keeps ~3x headroom for much heavier vaults while
 *  bounding the attachment size. */
export const PRE_RESET_REPORT_EMBED_CHAR_LIMIT = 16_000;

/** Extract the core sections of a previously generated report. Sections are
 *  matched by their stable top-level headers and run until the next top-level
 *  header (subsections ride along). Returns "" when nothing matches. */
export function extractPreResetReportCore(
  content: string,
  maxChars: number,
): string {
  const lines = content.split("\n");
  const kept: string[] = [];
  let current: string | null = null;
  let buffer: string[] = [];
  const flush = () => {
    if (current === null) return;
    const section = buffer.join("\n").trimEnd();
    if (section.length > 0) {
      if (kept.length > 0) kept.push("");
      kept.push(section);
    }
  };
  for (const line of lines) {
    const header = PRE_RESET_REPORT_CORE_SECTIONS.find((h) => line.startsWith(h));
    if (header) {
      flush();
      current = header;
      buffer = [line];
      continue;
    }
    if (current !== null && /^## /.test(line)) {
      flush();
      current = null;
      buffer = [];
      continue;
    }
    if (current !== null) buffer.push(line);
  }
  flush();
  if (kept.length === 0) return "";
  let joined = kept.join("\n");
  if (maxChars > 0 && joined.length > maxChars) {
    joined = `${joined.slice(0, maxChars).replace(/\n[^\n]*$/, "")}\n\n*（超过嵌入上限，已截断）*`;
  }
  return joined;
}

/**
 * Read the pre-reset report through the caller-supplied reader instead of the
 * Obsidian file index. The reset snapshot is written with `adapter.write`, so
 * on mobile it may not be a registered `TFile` yet when the next report is
 * generated; a missing/unreadable file still degrades to an empty excerpt.
 */
export async function readPreResetReportExcerpt(
  readReport: () => Promise<string>,
  maxChars: number,
): Promise<string> {
  try {
    return extractPreResetReportCore(await readReport(), maxChars);
  } catch {
    return "";
  }
}

interface BlockedUploadEvidenceInput {
  intent: MutationIntentV1;
  receipted: boolean;
  /** 本轮已提交远端索引里该路径的节点（按路径取，形态不依赖 expectedRemote）。 */
  node: RemoteNodeV2 | undefined;
  remoteCurrentPath: string | undefined;
  movedElsewhere: boolean;
}

/**
 * 一条被阻塞的上传记录在阻塞那一刻的两侧事实。
 *
 * 现场判因只需要回答两个问题：①云端现在是不是我们想发的这一版（size／内容指纹
 * 与 intent 的对比）；②它是不是上传前那一版（eTag 与版本差）。2026-12-12 的现场
 * （判例 F54）报告里只有一行计数，缺的就是这份对照；而「上传前云端没有这个文件」
 * 的形态连节点都没进旧取证入口——所以这里按**路径**取节点，两种形态共用同一份
 * 输出，warn 级落盘（诊断报告默认收 warn）。
 *
 * 只做取证：不参与结算、不写任何一侧、不产生用户可见文案。
 */
export function buildBlockedUploadEvidence(
  input: BlockedUploadEvidenceInput,
): { headline: string; payload: Record<string, unknown>; digest: string } {
  const { intent, node, remoteCurrentPath } = input;
  return {
    headline: `blocked upload evidence — ${intent.path}`,
    payload: {
      operationId: intent.operationId,
      path: intent.path,
      receipted: input.receipted,
      intentCreatedAt: intent.createdAt,
      intentExpectedRemoteExisted: intent.expectedRemote.exists,
      remotePresent: node !== undefined,
      remoteMtime: node?.mtime,
      remoteMtimeOlderByMs: node?.mtime === undefined
        ? undefined
        : intent.createdAt - node.mtime,
      remoteCurrentPath: input.movedElsewhere ? remoteCurrentPath ?? null : null,
      ...buildBlockedUploadRemoteFacts(node, intent),
      mutations: 0,
    },
    // 同一记录只在云端事实真的变了时再记一次，避免一条卡住的记录每轮刷屏。
    digest: [
      node?.eTag ?? "-",
      node?.size ?? "-",
      node?.contentHash ?? "-",
      input.movedElsewhere ? "moved" : "at-path",
    ].join("|"),
  };
}

/** Bounded per-item deferred detail in the user-exported report. */
const MAX_DIAGNOSTIC_DEFERRED_ROWS = 200;

interface DiagnosticDeferredSectionInput {
  history: readonly SyncHistoryEntry[];
  fmtShort: (ts: number) => string;
  formatActionLabel: (type?: SyncActionType) => string;
  formatSize: (bytes?: number) => string;
}

/**
 * Render the latest user-visible sync's residual deferred work.
 *
 * Only rows actually persisted in that history entry are listed. When the
 * executor's `deferred` count exceeds those rows (for example a whole-round V2
 * wait), the count and the persisted round summary stay visible without
 * inventing paths. Legacy rows without the explicit marker still use the
 * deferred action types; rows explicitly marked `deferred: false` stay out.
 */
export function formatDiagnosticDeferredSection(
  input: DiagnosticDeferredSectionInput,
): string[] {
  // Recovery-only ledger rows are prepended but are not a user-visible sync.
  // Look past them so a newer recovery summary cannot hide residual deferrals
  // from the latest ordinary sync (same rule as the sidebar/status bar).
  const latest = input.history.find(
    (entry) => !entry.id.startsWith("mutation-recovery-"),
  ) ?? input.history[0];
  if (!latest) return [];
  const { total: deferredTotal, rows } = collectSyncHistoryDeferredFacts(latest);
  const total = Math.max(deferredTotal, rows.length);
  if (total <= 0) return [];

  const listed = rows.slice(0, MAX_DIAGNOSTIC_DEFERRED_ROWS);
  const notListed = rows.length - listed.length;
  const unitemized = Math.max(0, total - rows.length);
  const lines = [
    `### 延后／待继续项（${total}）`,
    "",
    "以下为最近一次同步仍未完成的项目：",
    "",
  ];
  for (const f of listed) {
    const action = input.formatActionLabel(f.actionType);
    const size = input.formatSize(f.fileSize);
    lines.push(`- \`${f.path}\` (${size}) — ${action} (${f.reason ?? "未记录原因"}) — ${input.fmtShort(f.failedAt ?? latest.startedAt)}`);
  }
  if (notListed > 0) {
    lines.push(`- 另有 ${notListed} 项延后未在报告中列出。`);
  }
  if (unitemized > 0) {
    lines.push(`- 另有 ${unitemized} 项延后未记录逐项路径。`);
  }
  const summary = (latest.message ?? "").trim();
  if (summary && (listed.length === 0 || unitemized > 0)) {
    lines.push(`- 本轮摘要：${summary}`);
  }
  lines.push("");
  return lines;
}
