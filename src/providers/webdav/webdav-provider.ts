/**
 * WebDAV provider（W2a 合同面）。
 *
 * 把已落地的 `WebDavClient`（PROPFIND 元数据、条件更新、安全新建、MOVE 拒绝
 * 覆盖）与安全的控制面路径判定映射到引擎的 `SyncProviderV2` 合同面；身份
 * 账本、删除／改名／移动与快速路径都由本实现接入引擎。
 *
 * ID 映射（W2a 约定，W2b2a 修正 `getFileMetadata.driveId`）：
 * - 条目 ID＝规范化 vault 相对路径（无前导 `/`），根 ID＝`"/"`；
 * - 父 ID＝父路径，顶层父 ID＝`"/"`；
 * - drive 容器身份＝endpoint origin（S0 `endpointId`，可由 options 覆盖），
 *   `RemoteVaultScope = { driveId, vaultFolderId: "/", filesRootId: "/" }`；
 *   根路径只进 `client.rootPath`／控制面判定，不进 `driveId`。
 * - `getFileMetadata.driveId` 是**条目身份**（与 OneDrive 的 item.id 同义），
 *   值为条目相对路径 `id`；`parentReference.driveId` 与 `RemoteVaultScope`
 *   仍用 origin。
 *
 * 能力缺失时 fail-closed：回收站恢复抛中性 `RemoteError`
 * （`type=Unknown`、`graphCode=capability-missing`），不静默成功；删除／改名／
 * 移动由 W3a 实现，全部要求复核过的强 ETag、控制面拒绝、移动前源复核与移动
 * 后双向回读；列表 `complete=false` 抛 `WebDavListingIncompleteError`，不把
 * 截断当完整；单次 PUT 超过当前平台能力 `maxSinglePutBytes`（桌面 100 MiB／
 * 移动 32 MiB）抛 `WebDavUploadTooLargeError`。
 * 不伪造 sha256／quickXor 等内容指纹；`getFileMetadata.cTag` 只回显 eTag。
 */
import { requireApiVersion, type DataAdapter } from "obsidian";
import type { ProviderCapabilities } from "../../sync/provider-capabilities";
import type {
  ProviderBootstrapGroup,
  ProviderDiagnosticsGroup,
  ProviderFastPathGroup,
  ProviderIdentityLedgerGroup,
  ProviderLanTransferGroup,
  ProviderProfile,
  ProviderProtocolWritesGroup,
  ProviderResumableDownloadGroup,
  SyncProviderV2,
} from "../../sync/sync-provider";
import type {
  DeltaPageCallback,
  DeltaResponse,
  DriveItem,
  OneDriveMetadataReason,
  RemoteItem,
  RemoteItemVersion,
  RemoteMetadataReason,
  RemoteVaultScope,
  TransferProgressCallback,
  UploadResult,
} from "../../sync/provider-types";
import type {
  LanContentHint,
  LanContentSource,
  LanRuntimeCarrierPort,
  LanSourceProvider,
} from "../../sync/lan-content-source";
import { pickLanSourceForDownload } from "../../sync/lan-content-source";
import {
  normalizeLanRouteType,
  type LanDiagnosticReason,
  type LanDiagnostics,
  type LanRouteType,
} from "../../sync/lan-diagnostics";
import { lanAccelerationThresholdBytes } from "../../sync/lan-acceleration";
import { RemoteError, RemoteErrorType } from "../../remote/errors";
import { sha256Hex } from "../../crypto";
import { compatSetTimeout } from "../../obsidian-compat";
import {
  webDavRemoteError,
  webDavUploadExhaustedError,
  webDavUploadRetryDelayMs,
} from "./webdav-errors";
import {
  isWeakETag,
  joinWebDavPath,
  normalizeWebDavPath,
} from "./webdav-probe";
import {
  WebDavClient,
  WebDavPaginationError,
  WebDavPreconditionFailedError,
  WebDavRangeMismatchError,
  WebDavReadbackMismatchError,
  WebDavRootMissingError,
  WebDavTargetExistsError,
  WebDavUnsafeDeleteError,
  type WebDavResourceStat,
} from "./webdav-client";
import {
  assertWebDavUserMutationPath,
  deleteWebDavFileItem,
  moveWebDavItem,
  normalizeWebDavUploadTarget,
  prepareWebDavUploadSafety,
  requireWebDavMutationEtag,
  stashWebDavRemoteBeforeMutation,
} from "./webdav-mutation-support";
import {
  WebDavSharedProtocolStore,
  type WebDavSharedSyncProtocolControlObject,
  type WebDavSharedSyncProtocolObjectsObservation,
} from "./webdav-protocol";
import {
  isWebDavControlPlanePath,
  WEBDAV_CONTROL_DIRECTORY,
} from "./webdav-scope";
import {
  bindIdentity,
  idForPath,
  IdentityLedgerConflictError,
  loadIdentityLedger,
  moveIdentity,
  removeIdentity,
  saveIdentityLedger,
} from "./webdav-identity-ledger";
import {
  MAX_WEBDAV_REMOTE_MANIFEST_BYTES,
  WEBDAV_REMOTE_MANIFEST_PATH,
  WebDavRemoteManifestEtagError,
  WebDavRemoteManifestTooLargeError,
} from "./webdav-remote-manifest";
import type {
  CachedIdentityLedgerObservation,
  RemoteSnapshotManifestReadResult,
  RemoteSnapshotManifestWriteExpected,
} from "../../sync/remote-snapshot-cache";

/** 根条目的合成 ID；顶层条目的父 ID 也用同一个哨兵。 */
const WEBDAV_ROOT_ID = "/";

/**
 * 全量扫描同一层目录的并发 PROPFIND 上限。
 *
 * 2026-11-29 现场（手机 → Tailscale → OpenList/夸克）：六条并发 Depth-1
 * PROPFIND 合计 0.83 秒，串行 1.8 秒；零动作一轮的 85–140 秒几乎全部是
 * 约 45 条串行 PROPFIND。6 与实测样本一致，再高只会挤压后端的连接闸门。
 * 只用于读；上传并发由引擎池决定，本常量不碰写入。
 */
const WEBDAV_LIST_CONCURRENCY = 6;

/**
 * Parent-directory aggregation threshold for `getFileMetadataByPaths`.
 *
 * A Depth-1 listing returns every child of the parent, so it only beats one
 * Depth-0 stat per path when several requested paths share that parent. Three
 * is the smallest group where the listing's extra bytes are paid back by
 * fewer round trips (2026-11-29 request-budget audit W10).
 */
const WEBDAV_METADATA_BATCH_MIN_PATHS = 3;

/**
 * Opaque enumeration checkpoint token. The engine persists it as
 * `RemoteEnumCheckpoint.nextUrl` and hands it back verbatim; only this
 * provider parses it, so the shape stays internal.
 *
 * `frontier` is the current BFS level not yet listed; `next` is the next
 * level's folders discovered so far. Both are kept in serial-BFS order, so a
 * resumed run produces exactly the same item order as an uninterrupted one.
 */
const WEBDAV_ENUMERATION_TOKEN_PREFIX = "webdav-enumeration-v1:";

interface WebDavEnumerationSession {
  readonly frontier: readonly string[];
  readonly next: readonly string[];
}

/** The token carries the remaining BFS queue, so every page repeats the same
 *  folder-path prefix. Store that prefix once and keep only suffixes in the
 *  arrays; old tokens without `fp`/`np` still decode as full ids. */
function commonPathPrefix(values: readonly string[]): string {
  if (values.length < 2) return "";
  let prefix = values[0] ?? "";
  for (let index = 1; index < values.length && prefix.length > 0; index += 1) {
    const value = values[index] ?? "";
    let shared = 0;
    while (
      shared < prefix.length
      && shared < value.length
      && prefix[shared] === value[shared]
    ) shared += 1;
    prefix = prefix.slice(0, shared);
  }
  return prefix;
}

function encodeCompressedIds(values: readonly string[]): {
  readonly prefix?: string;
  readonly values: string[];
} {
  const prefix = commonPathPrefix(values);
  // A short prefix cannot pay for the extra field; keep the plain array.
  if (prefix.length < 4) return { values: [...values] };
  return {
    prefix,
    values: values.map((value) => value.slice(prefix.length)),
  };
}

function encodeWebDavEnumerationToken(
  rootPath: string,
  session: WebDavEnumerationSession,
): string {
  const frontier = encodeCompressedIds(session.frontier);
  const next = encodeCompressedIds(session.next);
  return `${WEBDAV_ENUMERATION_TOKEN_PREFIX}${encodeURIComponent(
    JSON.stringify({
      root: rootPath,
      frontier: frontier.values,
      next: next.values,
      ...(frontier.prefix === undefined ? {} : { fp: frontier.prefix }),
      ...(next.prefix === undefined ? {} : { np: next.prefix }),
    }),
  )}`;
}

function decodeWebDavEnumerationToken(
  rootPath: string,
  token: string | undefined,
): WebDavEnumerationSession | null {
  if (!token || !token.startsWith(WEBDAV_ENUMERATION_TOKEN_PREFIX)) return null;
  try {
    const raw = decodeURIComponent(
      token.slice(WEBDAV_ENUMERATION_TOKEN_PREFIX.length),
    );
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as {
      root?: unknown;
      frontier?: unknown;
      next?: unknown;
      fp?: unknown;
      np?: unknown;
    };
    if (record.root !== rootPath) return null;
    if (!Array.isArray(record.frontier) || !Array.isArray(record.next)) return null;
    if (!record.frontier.every((entry) => typeof entry === "string")) return null;
    if (!record.next.every((entry) => typeof entry === "string")) return null;
    if (record.fp !== undefined && typeof record.fp !== "string") return null;
    if (record.np !== undefined && typeof record.np !== "string") return null;
    const frontierPrefix = record.fp ?? "";
    const nextPrefix = record.np ?? "";
    return {
      frontier: record.frontier.map((entry) => frontierPrefix + entry),
      next: record.next.map((entry) => nextPrefix + entry),
    };
  } catch {
    return null;
  }
}

/** Cloud Bootstrap V2 控制文件（vault 相对路径）。 */
export const WEBDAV_CLOUD_BOOTSTRAP_V2_PATH =
  `${WEBDAV_CONTROL_DIRECTORY}/cloud-bootstrap-v2.json`;

/** Client 尚未 `initialize()`（capabilities 为 null）时构造或读取能力即失败。 */
export class WebDavProviderNotInitializedError extends Error {
  constructor() {
    super(
      "WebDavProvider requires an initialized WebDavClient (capabilities are null); call client.initialize() first",
    );
    this.name = "WebDavProviderNotInitializedError";
  }
}

/**
 * 列表达到服务器单次响应上限（可能是截断）。
 *
 * `path` 是绝对远端路径；`responseEntryCount` 是 multistatus 全部响应条目数
 * （含被列举集合自身），`limit` 是客户端上限。
 */
export class WebDavListingIncompleteError extends Error {
  constructor(
    readonly path: string,
    readonly responseEntryCount: number,
    readonly limit: number,
  ) {
    super(
      `WebDAV listing for ${path} returned ${responseEntryCount} response entries (limit ${limit}); refusing to treat a possibly truncated listing as complete`,
    );
    this.name = "WebDavListingIncompleteError";
  }
}

/** 单次 PUT 内容超过客户端安全阈值；请求未发出。 */
export class WebDavUploadTooLargeError extends Error {
  constructor(
    readonly bytes: number,
    readonly limit: number,
  ) {
    super(
      `WebDAV upload is ${bytes} bytes, above the client single-PUT limit of ${limit} bytes`,
    );
    this.name = "WebDavUploadTooLargeError";
  }
}

/**
 * 桌面 WebDAV 可续传下载的固定块大小（W6，2026-11-29）。
 *
 * 生产传输是宿主 `requestUrl` 整包缓冲，单次 GET 中断拿不到半截字节，所以
 * 只能把大文件切成固定块逐块 Range 读取并 append 到 `.part`。8 MiB 是设计
 * 拍板值，不是测量出的最优值；后续有 live 读数再评估，本切片不做自适应。
 */
export const DESKTOP_RESUMABLE_DOWNLOAD_CHUNK_BYTES = 8 * 1024 * 1024;

/** `<localPath>.resume.json` 的续传侧车：版本、远端大小与已落盘字节数。 */
const WEBDAV_RESUME_SIDECAR_SUFFIX = ".resume.json";

interface WebDavResumeSidecar {
  readonly eTag: string;
  readonly remoteSize: number;
  readonly received: number;
}

/** 落盘后 SHA-256 与调用方提供的期望值不一致。 */
export class WebDavDownloadHashMismatchError extends Error {
  constructor(
    readonly path: string,
    readonly expectedSha256: string,
    readonly actualSha256: string,
  ) {
    super(
      `WebDAV download hash mismatch for ${path}: expected ${expectedSha256}, got ${actualSha256}`,
    );
    this.name = "WebDavDownloadHashMismatchError";
  }
}

/**
 * 调用方的 `shouldContinue()` 在块边界返回 false：本次下载主动停止。
 *
 * `.part` 与侧车保留，下一轮可从已完成块继续；`name` 用 `AbortError` 与
 * 引擎既有的取消识别口径一致。
 */
export class WebDavResumableDownloadCancelledError extends Error {
  constructor(
    readonly path: string,
    readonly received: number,
    readonly total: number,
  ) {
    super(
      `WebDAV resumable download cancelled for ${path} at ${received}/${total} bytes; partial file kept`,
    );
    this.name = "AbortError";
  }
}

/**
 * 提供方没有该能力（删除／改名／移动／恢复）：中性错误，不静默成功。
 *
 * 继承 `RemoteError` 以便引擎既有错误路由直接消费；`graphCode` 固定为
 * `capability-missing`，`message` 说明具体方法。
 */
export class WebDavCapabilityMissingError extends RemoteError {
  constructor(
    readonly method: string,
    target?: string,
  ) {
    super(
      RemoteErrorType.Unknown,
      `WebDAV provider cannot ${method}${target ? ` (${target})` : ""}: capability-missing`,
      0,
      null,
      "capability-missing",
    );
    this.name = "WebDavCapabilityMissingError";
  }
}

/** 轻量档危险动作前留给本机的远端旧版本内容（DECISIONS 2026-12-26.04）。 */
export interface WebDavRemoteStashRequest {
  /** 库内相对路径。 */
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly eTag: string | null;
  readonly reason: "overwrite" | "delete" | "move-target";
}

export type WebDavRemoteSafetyStash = (
  input: WebDavRemoteStashRequest,
) => Promise<void>;

interface WebDavProviderOptions {
  /** 已 `initialize()` 的安全客户端；capabilities 必须非 null。 */
  readonly client: WebDavClient;
  /** 条目与 scope 的 drive 身份；缺省取 `new URL(client.endpoint).origin`
   *  （S0 `endpointId`），不是远端根路径。 */
  readonly driveId?: string;
  /** 上传回读缺 mtime 时的合成时钟；缺省 `new Date()`。 */
  readonly now?: () => Date;
  /** 从画像缓存恢复的 413 学习上界（最小失败大小减一）；不来自探针。 */
  readonly learnedSinglePutLimitBytes?: number;
  /** 本次 413 把上界压得更低时通知调用方持久化；回调失败不改变上传结果。 */
  readonly onSinglePutLimitLearned?: (limitBytes: number) => void;
  /**
   * 轻量档危险动作（覆盖／删除）前的远端旧内容本机留底；未配置时这类
   * best-effort 危险动作拒绝执行（条件能力已证明的路径不需要它）。
   */
  readonly remoteSafetyStash?: WebDavRemoteSafetyStash;
}

/** WebDAV 409 on a write means the parent collection is missing; only that
 *  failure makes the ensured-chain cache stale. 5xx/423/network do not. */
function isMissingParentUploadError(error: unknown): boolean {
  return error instanceof RemoteError && error.statusCode === 409;
}

/** 416（Content-Range 不可满足）：分块路径用它触发「丢弃前缀从 0 重来」。 */
function isWebDavRangeNotSatisfiable(error: unknown): boolean {
  return error instanceof RemoteError
    && (error.type === RemoteErrorType.RangeNotSatisfiable || error.statusCode === 416);
}

/**
 * WebDAV 的 `SyncProviderV2` 实现。
 *
 * 负责合同面映射：扫描用 Depth 1 BFS，元数据用 PROPFIND，传输走安全客户端；
 * 同步规划、执行时序与状态写入仍由引擎持有。
 */
export class WebDavProvider
  implements SyncProviderV2, LanRuntimeCarrierPort {
  private readonly client: WebDavClient;
  private readonly driveId: string;
  private readonly now: () => Date;
  private readonly sharedProtocol: WebDavSharedProtocolStore;
  /** 运行期从 413 学到的最小失败文件大小减一；null＝尚未学到。 */
  private learnedSinglePutLimitBytes: number | null;
  private readonly onSinglePutLimitLearned:
    | ((limitBytes: number) => void)
    | null;
  private readonly remoteSafetyStash: WebDavRemoteSafetyStash | null;
  private abortSignal: AbortSignal | null = null;
  /** 本机是否已确认当前账本内容；构造期 fail-closed 为 false（W2b-2）。 */
  private identityLedgerTrusted = false;
  /** Manifest fast-path identity observation for this round; set by the executor. */
  private fastPathIdentityObservation: CachedIdentityLedgerObservation | null = null;
  /** Last real identity observation, used by the off-path manifest publication. */
  private lastIdentityObservation: CachedIdentityLedgerObservation | null = null;
  /**
   * 本轮已确认不可更新的账本观察（missing／read-only／corrupt）；只用于跳过
   * 同轮后续移动的重复读取。verified 与瞬态失败不缓存，每轮 reset 清空。
   */
  private identityLedgerUnusableThisRound = false;
  /** Successful local file mutations not yet written to the identity ledger.
   *  Binding eagerly would add a GET+PUT per upload and race If-Match; these
   *  are flushed as one conditional update on the next ledger read. Failures
   *  are best-effort and never fail the sync: the ledger is a sidecar. */
  private pendingIdentityBinds = new Set<string>();
  /**
   * path → 记录移除时已观察到的 uuid。刷新时只移除仍指向该 uuid 的路径；
   * 其他设备若已在同一路径建立新文件并写入新 uuid，不得按路径误删。
   */
  private pendingIdentityRemovals = new Map<string, string>();
  private identityFlushInFlight:
    | Promise<CachedIdentityLedgerObservation | null>
    | null = null;
  /** Collections this provider already ensured during the current run (a
   *  first sync repeats MKCOL per file otherwise). Cleared per run and on
   *  upload failure or collection delete so out-of-band deletions re-probe. */
  private ensuredCollectionIds = new Set<string>();
  /**
   * `.easy-sync/tmp` cleanup is a once-per-session best effort: staged-MOVE
   * leaves a temp file only when the process dies or a MOVE fails, and a
   * 24 h threshold means current writes are never touched. Wiring it here
   * (before the first upload) keeps the control directory from accumulating
   * crash residue without adding a request to every round.
   */
  private temporaryCleanupDone = false;
  // ---- 局域网加速（实验性；S2 接线 2026-11-29）----
  // 与 OneDriveClient 的 LAN 面同形：开关/阈值/源/连接 provider/诊断五件套，
  // 云端权威与回退语义逐字一致。字段本身不发起任何连接；连接只由 main 装进
  // 来的 LanSourceProvider 发起。
  private lanContentSource: LanContentSource | null = null;
  private lanSourceProvider: LanSourceProvider | null = null;
  private lanDiagnostics: LanDiagnostics | null = null;
  private lanAccelerationEnabled = false;
  private lanAccelerationThresholdBytes = lanAccelerationThresholdBytes(8);
  constructor(options: WebDavProviderOptions) {
    this.client = options.client;
    this.driveId = options.driveId ?? new URL(options.client.endpoint).origin;
    this.now = options.now ?? (() => new Date());
    this.sharedProtocol = new WebDavSharedProtocolStore(this.client);
    const learned = options.learnedSinglePutLimitBytes;
    this.learnedSinglePutLimitBytes = learned !== undefined
      && Number.isSafeInteger(learned)
      && learned >= 0
      ? learned
      : null;
    this.onSinglePutLimitLearned = options.onSinglePutLimitLearned ?? null;
    this.remoteSafetyStash = options.remoteSafetyStash ?? null;
    // 构造期 fail-closed：未 initialize() 的 client 不允许进入合同面。
    void this.capabilities;
  }

  get capabilities(): ProviderCapabilities {
    const capabilities = this.client.capabilities;
    if (!capabilities) throw new WebDavProviderNotInitializedError();
    return capabilities;
  }

  /**
   * 刀 7.2：静态能力面，从动态 `capabilities` getter 现算。
   *
   * `conditionalDelete` 直接读探针结果；`singlePutLimitBytes` 取平台档位与
   * 运行期从 413 学到的保守上界（最小失败大小减一）的较小者。两者每次访问
   * 都重新求值，不得缓存——客户端可能在能力探针失败后重试，缓存会把一次
   * 失败固化成整轮的错误策略。
   */
  get profile(): ProviderProfile {
    const capabilities = this.capabilities;
    const singlePutLimitBytes = this.learnedSinglePutLimitBytes === null
      ? capabilities.maxSinglePutBytes
      : Math.min(capabilities.maxSinglePutBytes, this.learnedSinglePutLimitBytes);
    return {
      identity: "path",
      changeFeed: "full-scan",
      conditionalDelete: capabilities.conditionalDelete,
      singlePutLimitBytes,
      fileMove: "by-path",
      byteSignal: "whole-body",
      capabilities,
      automaticConflictHandling: "keep-both",
    };
  }

  /** 刀 7.3：WebDAV manifest 快路径可选组；OneDrive 不挂。 */
  get fastPath(): ProviderFastPathGroup {
    return {
      readRemoteSnapshotManifest: (vaultName, ifNoneMatch) =>
        this.readRemoteSnapshotManifest(vaultName, ifNoneMatch),
      writeRemoteSnapshotManifest: (vaultName, content, expected) =>
        this.writeRemoteSnapshotManifest(vaultName, content, expected),
      applyIdentityObservation: (observation) =>
        this.applyRemoteSnapshotFastPathIdentityObservation(observation),
      lastIdentityObservation: () => this.getLastIdentityLedgerObservation(),
      scanFolders: (vaultName, folderPaths) =>
        this.scanWebDavFolders(vaultName, folderPaths),
    };
  }

  /** 刀 7.3：身份账本可选组；`identityLedgerConfirmed` 每次现取。 */
  get identityLedger(): ProviderIdentityLedgerGroup {
    return {
      readVerifiedIdentityLedger: () => this.readVerifiedIdentityLedger(),
      identityLedgerConfirmed: this.identityLedgerConfirmed,
      setIdentityLedgerTrust: (trusted) => this.setIdentityLedgerTrust(trusted),
      readIdentityLedgerForTrust: () => this.readIdentityLedgerForTrust(),
    };
  }

  /** 刀 7.3：WebDAV 请求／列表／重试诊断。能力快照在 profile 上。 */
  get diagnostics(): ProviderDiagnosticsGroup {
    return {
      roundStats: () => this.webDavRoundStats(),
    };
  }

  /** 刀 7.4a：cloud bootstrap V2 可选组。 */
  get bootstrap(): ProviderBootstrapGroup {
    return {
      readCloudBootstrapV2: (vaultName) => this.readCloudBootstrapV2(vaultName),
      readCloudBootstrapV2ById: (id) => this.readCloudBootstrapV2ById(id),
      createCloudBootstrapV2: (vaultName, content) =>
        this.createCloudBootstrapV2(vaultName, content),
      updateCloudBootstrapV2: (id, eTag, content) =>
        this.updateCloudBootstrapV2(id, eTag, content),
    };
  }

  /** 刀 7.4a：共享协议 V2/V3 写面可选组。 */
  get protocolWrites(): ProviderProtocolWritesGroup {
    return {
      readSharedSyncProtocolV2ById: (id) =>
        this.readSharedSyncProtocolV2ById(id),
      createSharedSyncProtocolV2: (vaultName, content) =>
        this.createSharedSyncProtocolV2(vaultName, content),
      overwriteSharedSyncProtocolV2: (id, eTag, content) =>
        this.overwriteSharedSyncProtocolV2(id, eTag, content),
      readSharedSyncProtocolV3ById: (id) =>
        this.readSharedSyncProtocolV3ById(id),
      createSharedSyncProtocolV3: (vaultName, content) =>
        this.createSharedSyncProtocolV3(vaultName, content),
      reuseVerifiedCreateObservation: true,
    };
  }

  /** 刀 7.4a：桌面大文件续传可选组（仅 WebDAV）。 */
  get resumableDownload(): ProviderResumableDownloadGroup {
    return {
      downloadToPath: (...args) => this.downloadFileResumableToPath(...args),
      cleanupResumeSidecar: (localPath, adapter) =>
        this.cleanupResumableSidecar(localPath, adapter),
    };
  }

  /** 刀 7.4a：LAN 优先传输可选组。 */
  get lanTransfer(): ProviderLanTransferGroup {
    return {
      shouldAttempt: (fileSize) => this.shouldAttemptLan(fileSize),
      downloadWithLan: this.downloadFileWithLan.bind(this),
      downloadToPathWithLan: this.downloadFileToPathWithLan.bind(this),
    };
  }

  // ---- 运行度量与中断 ----

  setAbortSignal(signal: AbortSignal | null): void {
    this.abortSignal = signal;
  }

  // ---- 局域网加速安装面（与 OneDriveClient 同形）----

  /** Install/remove the experimental LAN source for the next downloads. */
  setLanContentSource(source: LanContentSource | null): void {
    this.lanContentSource = source;
  }

  /**
   * S5a: register the automatic connection provider.
   *
   * The provider never starts a connection itself; it only asks this seam for
   * a source when a download is about to try LAN. Passing `null` (setting off,
   * or switching to the other cloud) also drops the cached source so a stale
   * channel can never serve downloads it was not installed for.
   */
  setLanSourceProvider(provider: LanSourceProvider | null): void {
    this.lanSourceProvider = provider;
    if (provider === null) {
      this.lanContentSource = null;
    }
  }

  /**
   * Start a background acquisition early. A hint only: no source, no wait and
   * no cloud-call change happens here, so an upload-only machine stays silent.
   */
  prewarmLanSource(expectDownloads: boolean): void {
    if (!expectDownloads) return;
    if (!this.lanAccelerationEnabled) return;
    if (this.lanContentSource !== null) return;
    this.lanSourceProvider?.prewarm?.();
  }

  /** S4: apply the setting immediately; no restart and no extra I/O. */
  setLanAcceleration(config: {
    enabled: boolean;
    thresholdBytes: number;
  } | null): void {
    this.lanAccelerationEnabled = config?.enabled === true;
    this.lanAccelerationThresholdBytes = config === null
      || !Number.isFinite(config.thresholdBytes)
      || config.thresholdBytes < 0
      ? lanAccelerationThresholdBytes(8)
      : config.thresholdBytes;
  }

  setLanDiagnostics(diagnostics: LanDiagnostics | null): void {
    this.lanDiagnostics = diagnostics;
  }

  /**
   * Gate shared with the executor: the switch, an installed source (or a
   * registered provider that can install one) and the per-file threshold must
   * all agree before a LAN attempt is created. The executor uses this so
   * disabled/below-threshold downloads keep the exact cloud call shape.
   *
   * Stays synchronous: a provider is only a promise to try, not a channel.
   */
  shouldAttemptLan(fileSize: number): boolean {
    return this.lanAccelerationEnabled
      && (this.lanContentSource !== null || this.lanSourceProvider !== null)
      && Number.isFinite(fileSize)
      && fileSize >= this.lanAccelerationThresholdBytes;
  }

  beginRunMetrics(): void {
    // W2a 不采集运行度量；引擎接线时由 W2b 提供。
  }

  finishRunMetrics(): null {
    return null;
  }

  // ---- 文件夹创建 ----

  async createFolderPath(
    _vaultName: string,
    folderPath: string,
  ): Promise<DriveItem | null> {
    return await this.createFolderAt(relativeId(folderPath));
  }

  async createFolderByParentId(
    parentDriveItemId: string,
    name: string,
  ): Promise<DriveItem> {
    if (
      name.length === 0
      || name === "."
      || name === ".."
      || name.includes("/")
      || name.includes("\\")
    ) {
      throw new Error(`Invalid WebDAV folder name: ${name}`);
    }
    const parentId = relativeId(parentDriveItemId);
    const id = relativeId(
      parentId === WEBDAV_ROOT_ID ? name : `${parentId}/${name}`,
    );
    return await this.createFolderAt(id);
  }

  // ---- 元数据读 ----

  async getRemoteItemMetadata(
    _vaultName: string,
    itemPath: string,
  ): Promise<RemoteItem | null> {
    return await this.metadataAt(itemPath);
  }

  async getDriveItemMetadataById(
    driveItemId: string,
    _metadataReason?: OneDriveMetadataReason,
  ): Promise<DriveItem | null> {
    return await this.metadataAt(driveItemId);
  }

  async listRemoteItemVersionsById(
    _driveItemId: string,
    _metadataReason?: RemoteMetadataReason,
  ): Promise<RemoteItemVersion[]> {
    return [];
  }

  async restoreDeletedRemoteItemById(driveItemId: string): Promise<void> {
    throw new WebDavCapabilityMissingError(
      "restoreDeletedRemoteItemById",
      driveItemId,
    );
  }

  async getFileMetadataByPaths(
    _vaultName: string,
    filePaths: readonly string[],
    _metadataReason?: OneDriveMetadataReason,
    options: { chunkConcurrency?: number } = {},
  ): Promise<Map<string, DriveItem | null>> {
    const result = new Map<string, DriveItem | null>();
    const byParent = new Map<string, string[]>();
    const singletons: string[] = [];
    for (const filePath of new Set(filePaths)) {
      if (filePath.length === 0) continue;
      const id = relativeId(filePath);
      const parent = parentIdOf(id);
      const absolute = joinWebDavPath(this.client.rootPath, id);
      const parentAbsolute = joinWebDavPath(
        this.client.rootPath,
        parent === WEBDAV_ROOT_ID ? "" : parent,
      );
      // A parent listing deliberately excludes the control plane; aggregating
      // a control object would turn a real file into a false "absent".
      if (
        isWebDavControlPlanePath(this.client.rootPath, absolute)
        || isWebDavControlPlanePath(this.client.rootPath, parentAbsolute)
      ) {
        singletons.push(filePath);
        continue;
      }
      const paths = byParent.get(parent) ?? [];
      paths.push(filePath);
      byParent.set(parent, paths);
    }
    for (const [parent, paths] of [...byParent]) {
      if (paths.length < WEBDAV_METADATA_BATCH_MIN_PATHS) {
        singletons.push(...paths);
        byParent.delete(parent);
      }
    }
    const groups = [...byParent];
    const concurrency = Math.max(
      1,
      Math.min(
        Math.floor(options.chunkConcurrency ?? 1) || 1,
        groups.length || 1,
      ),
    );
    let nextGroup = 0;
    const readGroup = async (): Promise<void> => {
      for (;;) {
        const group = groups[nextGroup];
        nextGroup += 1;
        if (!group) return;
        const [parent, paths] = group;
        try {
          const children = await this.listFolder(parent);
          const byId = new Map(children.map((child) => [child.id, child]));
          for (const path of paths) {
            result.set(path, byId.get(relativeId(path)) ?? null);
          }
        } catch (error) {
          // Root disappearance must not be flattened into "every path is
          // absent": confirmed-delete batch absence reads this map as proof to
          // erase local files. `listFolder` already converts a root 404 into
          // `WebDavRootMissingError`; let it (and the per-path root check in
          // `metadataAt`) escape instead of falling back to null answers.
          if (error instanceof WebDavRootMissingError) throw error;
          // A parent listing that cannot be proven complete falls back to the
          // per-path read; the caller still gets a definite answer or the
          // same error the per-path read would have raised.
          for (const path of paths) {
            result.set(path, await this.metadataAt(path));
          }
        }
      }
    };
    await Promise.all(
      Array.from({ length: concurrency }, () => readGroup()),
    );
    for (const path of singletons) {
      result.set(path, await this.metadataAt(path));
    }
    return result;
  }

  async listFolderChildrenById(driveItemId: string): Promise<DriveItem[]> {
    return await this.listFolder(driveItemId);
  }

  async getFileMetadata(
    _vaultName: string,
    filePath: string,
    _metadataReason?: OneDriveMetadataReason,
  ): Promise<{
    eTag: string;
    cTag: string;
    size: number;
    sha256Hash?: string;
    quickXorHash?: string;
    downloadUrl?: string;
    driveId: string;
    parentId?: string;
    mtime: number;
  } | null> {
    const id = relativeId(filePath);
    const stat = await this.client.stat(this.clientPath(id), {
      requireRootPresent: true,
    });
    if (!stat || stat.kind !== "file") return null;
    const parsedMtime = stat.lastModified ? Date.parse(stat.lastModified) : 0;
    return {
      eTag: stat.eTag ?? "",
      // WebDAV 没有改名不变的内容版本令牌；只回显 eTag，且能力位为 false。
      cTag: stat.eTag ?? "",
      size: stat.size ?? 0,
      // W2b2a：这里的 `driveId` 是**条目身份**（OneDrive 返回 item.id），不是
      // drive 容器身份。WebDAV 条目 ID 是规范化相对路径；`parentReference`
      // 与 `RemoteVaultScope.driveId` 才继续使用 endpoint origin。
      driveId: id,
      parentId: parentIdOf(id),
      mtime: Number.isFinite(parsedMtime) ? parsedMtime : 0,
    };
  }

  // ---- Vault 范围生命周期 ----

  async initVaultScope(
    _vaultName: string,
    options: { createMissing?: boolean } = {},
  ): Promise<RemoteVaultScope> {
    let stat = await this.client.stat("");
    if (!stat) {
      if (options.createMissing === true) {
        stat = await this.client.ensureRootCollection();
      } else {
        throw new WebDavRootMissingError(this.client.rootPath);
      }
    }
    if (stat.kind !== "collection") {
      throw new WebDavRootMissingError(this.client.rootPath);
    }
    return this.vaultScope();
  }

  restoreVaultScope(
    _vaultName: string,
    _scope: RemoteVaultScope,
    _deltaLink: string,
  ): boolean {
    return false;
  }

  /**
   * 按已知身份恢复已提交 scope。W2b2a 起先验证根集合仍存在且是 collection：
   * 根被删除／改名时抛 `WebDavRootMissingError`，不得把「查不到根」当成
   * 「远端为空」继续交给 planner。
   */
  async restoreVaultScopeByIdentity(
    _vaultName: string,
    scope: RemoteVaultScope,
  ): Promise<RemoteVaultScope> {
    const stat = await this.client.stat("");
    if (!stat || stat.kind !== "collection") {
      throw new WebDavRootMissingError(this.client.rootPath);
    }
    return scope;
  }

  invalidateVaultScope(_vaultName: string): void {
    // 无缓存 scope；W2b 接线时再补。
  }

  isDeltaLinkForVault(_vaultName: string, _deltaLink: string): boolean {
    return false;
  }

  // ---- 下载策略（每轮提示） ----

  resetDownloadStrategy(): void {
    // 单流整包，没有降级档位。这里同时清空本轮集合缓存：执行器每轮开始都
    // 会调 `resetDownloadStrategy`，用它作为「新一轮远端前提重新观察」的边界；
    // 上一轮确保过的集合不能跨轮当作仍然存在。
    this.ensuredCollectionIds.clear();
    this.identityLedgerUnusableThisRound = false;
    this.client.beginRoundStats();
  }

  /** 本轮 WebDAV 请求/列表读数；只进诊断摘要，不参与计划判断。 */
  webDavRoundStats(): ReturnType<WebDavClient["roundStats"]> {
    return this.client.roundStats();
  }

  hasDegradedDownloadPathThisRound(): boolean {
    return false;
  }

  // ---- 传输 ----

  async uploadFile(
    _vaultName: string,
    filePath: string,
    content: ArrayBuffer,
    onProgress?: TransferProgressCallback,
    eTag?: string,
    driveItemId?: string,
  ): Promise<UploadResult> {
    const totalBytes = content.byteLength;
    const singlePutLimit = this.profile.singlePutLimitBytes;
    if (singlePutLimit !== undefined && totalBytes > singlePutLimit) {
      if (this.learnedSinglePutLimitBytes !== null) {
        // 已学到的服务器上界：同一轮里早就排上队的更大文件仍可能走到这里。
        // 不发请求，按与真实 413 相同的中性失败交出（下一轮由 planner 跳过），
        // 不把它误报成平台档位或内部异常。
        throw new RemoteError(
          RemoteErrorType.Unknown,
          `WebDAV upload is ${totalBytes} bytes, above the learned server single-PUT limit of ${singlePutLimit} bytes`,
          413,
          null,
          "webdav-payload-too-large",
        );
      }
      throw new WebDavUploadTooLargeError(totalBytes, singlePutLimit);
    }
    if (!this.temporaryCleanupDone) {
      this.temporaryCleanupDone = true;
      try {
        await this.client.cleanupStaleTemporaryFiles();
      } catch {
        // Best effort: residual temp files must never fail a user upload.
      }
    }
    const targetId = relativeId(
      driveItemId && driveItemId.length > 0 ? driveItemId : filePath,
    );
    const parentId = parentIdOf(targetId);
    const bytes = new Uint8Array(content);
    const uploadTarget = normalizeWebDavUploadTarget(eTag, driveItemId);
    const { isUpdate } = uploadTarget;
    // Bounded in-round retry (2026-11-28 field evidence). A WebDAV upload is
    // a conditional write (`If-None-Match: *` for a new file, `If-Match` for
    // an update), so re-sending the same bytes cannot silently overwrite a
    // newer remote version — a racing writer makes the retry answer 412. The
    // whole attempt is retried, which also re-runs the parent MKCOL chain:
    // OpenList returned `423 webdav: locked` for MKCOL as well as PUT.
    for (let attempt = 0; ; attempt++) {
      try {
        const uploaded = await this.uploadFileAttempt(
          targetId,
          parentId,
          bytes,
          totalBytes,
          uploadTarget.eTag,
          isUpdate,
          onProgress,
        );
        this.queueIdentityBind(targetId);
        return uploaded;
      } catch (error) {
        // OpenList's Quark driver can answer a create with 500 after the
        // object was already written. A same-size file at the target is the
        // same read-only evidence the executor uses after retries; settling
        // it here avoids two more full five-call uploads. Updates keep their
        // conditional path (a 500 there is not proof our bytes landed).
        if (
          !isUpdate
          && error instanceof RemoteError
          && error.statusCode === 500
        ) {
          const recovered = await this.recoverAmbiguousCreate(targetId, totalBytes);
          if (recovered !== null) {
            onProgress?.(totalBytes, totalBytes);
            this.queueIdentityBind(targetId);
            return recovered;
          }
        }
        if (
          error instanceof RemoteError
          && (error.statusCode === 413 || error.graphCode === "webdav-payload-too-large")
        ) {
          this.learnSinglePutLimitFromServer(totalBytes);
        }
        const delayMs = webDavUploadRetryDelayMs(error, attempt);
        if (delayMs === null) throw webDavUploadExhaustedError(error);
        // Do NOT drop the parent-chain cache for a transient failure: a 5xx /
        // 423 / network error says nothing about the parent. 2026-11-29 field
        // evidence (OpenList + Quark): the retry loop re-ensured `.obsidian`
        // and `.obsidian/plugins` on every failed PUT, producing 325 MKCOLs
        // for 43 folders (`.obsidian` alone 40 times), each ~1.8 s. Only a
        // WebDAV 409 (missing parent) is proof that the chain must be rebuilt;
        // `uploadFileAttempt` clears the cache for that case.
        await new Promise<void>((resolve) =>
          compatSetTimeout(() => resolve(), delayMs));
      }
    }
  }

  /**
   * 服务器回了 413：它不说真实上限，只能把这次文件大小作为上界。
   *
   * 跳过阈值是“最小已失败大小减一”，因此只有不小于已失败文件的上传才会被
   * 规划跳过，不会猜一个更小、可能误伤可用文件的数字；后续更小的 413 会
   * 继续下调。只在真的压低了上界时通知持久化；无回调也会在本会话生效。
   */
  private learnSinglePutLimitFromServer(failedBytes: number): void {
    if (!Number.isFinite(failedBytes) || failedBytes <= 0) return;
    const upperBound = Math.floor(failedBytes) - 1;
    const previous = this.learnedSinglePutLimitBytes;
    if (previous !== null && previous <= upperBound) return;
    this.learnedSinglePutLimitBytes = Math.max(0, upperBound);
    try {
      this.onSinglePutLimitLearned?.(this.learnedSinglePutLimitBytes);
    } catch {
      // 学习是优化；持久化回调失败不能替换或掩盖原始上传错误。
    }
  }

  /** One upload attempt: parent chain, conditional create/update, readback. */
  private async uploadFileAttempt(
    targetId: string,
    parentId: string,
    bytes: Uint8Array,
    totalBytes: number,
    eTag: string | undefined,
    isUpdate: boolean,
    onProgress: TransferProgressCallback | undefined,
  ): Promise<UploadResult> {
    // Each attempt re-sends the whole file, so the progress bar restarts from
    // zero instead of inheriting the failed attempt's partial position.
    onProgress?.(0, totalBytes);
    // The pre-dispatch progress only parks the UI at 0/size. MKCOL chains and
    // retry backoff move no payload bytes, so the busy clock stays paused until
    // the real PUT request (and the client turns it on around each dispatch).
    onProgress?.setPayloadActive?.(false);
    const payloadActivity = (active: boolean): void => {
      onProgress?.setPayloadActive?.(active);
    };
    if (parentId !== WEBDAV_ROOT_ID) {
      // W2b-4：远端集合必须真实存在，且服务器不会替我们递归——MKCOL 只建
      // 最后一级，父级缺失返回 409（坚果云 L2 已核证）。多级新目录里首批
      // 上传正好踩这一步，所以按层级从浅到深补齐。
      await this.ensureCollectionChain(parentId);
    }
    let result: Awaited<ReturnType<WebDavClient["createFile"]>>;
    try {
      await prepareWebDavUploadSafety(
        {
          client: this.client,
          stash: this.remoteSafetyStash,
          pathOf: (id) => this.clientPath(id),
          mapError: (id, error) => this.mutationError(id, error),
        },
        targetId,
        eTag,
        isUpdate,
      );
      result = isUpdate
        ? await this.client.updateFile(this.clientPath(targetId), bytes, eTag ?? "", {
          payloadActivity,
          allowBestEffort: true,
        })
        : await this.client.createFile(this.clientPath(targetId), bytes, {
          payloadActivity,
          allowBestEffort: true,
        });
    } catch (error) {
      // Only a missing parent proves the ensured-chain cache stale. Clearing
      // it on every failed write (2026-11-28 retry fix) made the retry re-run
      // the whole MKCOL chain on transient 5xx/423 errors and multiplied a
      // high-latency backend's per-file cost.
      if (isMissingParentUploadError(error)) {
        this.ensuredCollectionIds.clear();
        this.client.invalidateEnsuredCollections();
      }
      // The safety client raises its own 412/409 types for a conditional
      // write that lost a race. Fold them into the neutral conflict signal
      // here, exactly like `mutationError` does for delete/move: otherwise the
      // raw class reaches the upload retry budget (2026-12-09 batch D), which
      // only recognises `RemoteError`, and the racing writer surfaces as an
      // untyped failure instead of the ordinary conflict resolution the engine
      // already owns.
      throw this.mutationError(targetId, error);
    }
    const writtenId = relativeId(result.stat.relativePath || targetId);
    onProgress?.(totalBytes, totalBytes);
    return this.toUploadResult(result.stat, writtenId, totalBytes);
  }

  /**
   * A 500 on a create can mean "bytes landed, response failed" (OpenList's
   * Quark create-new pre-check). One stat is the only read this shortcut
   * spends; a missing object, a folder, or a different size falls through to
   * the existing bounded retry. The executor's failed-upload observation
   * applies the same size-only rule, so this does not widen the accepted
   * evidence for path-identity servers.
   */
  private async recoverAmbiguousCreate(
    targetId: string,
    totalBytes: number,
  ): Promise<UploadResult | null> {
    let stat: WebDavResourceStat | null;
    try {
      stat = await this.client.stat(this.clientPath(targetId));
    } catch {
      return null;
    }
    if (stat === null || stat.kind !== "file" || stat.size !== totalBytes) {
      return null;
    }
    return this.toUploadResult(stat, targetId, totalBytes);
  }

  async downloadFile(
    _vaultName: string,
    filePath: string,
    _downloadUrl?: string,
    _driveItemId?: string,
    _fileSize?: number,
    onProgress?: TransferProgressCallback,
  ): Promise<ArrayBuffer> {
    const id = relativeId(filePath);
    // 派发前报到：GET 整包返回时才拿得到字节，调用方要知道「文件大小已知、
    // 传输从这里开始」才能把忙碌窗口画在真实请求上（否则忙时≈0，测速
    // 样本被丢弃 —— 侧栏整轮不出读数，2026-11-29）。
    const declaredSize = _fileSize !== undefined && _fileSize > 0
      ? _fileSize
      : null;
    if (declaredSize !== null) onProgress?.(0, declaredSize);
    onProgress?.setPayloadActive?.(false);
    const { bytes, stat } = await this.client.readFile(this.clientPath(id), {
      payloadActivity: (active) => onProgress?.setPayloadActive?.(active),
    });
    const buffer = toArrayBuffer(bytes);
    const total = stat.size ?? buffer.byteLength;
    if (declaredSize === null) onProgress?.(0, total);
    onProgress?.(total, total);
    return buffer;
  }

  async downloadFileToPath(
    _vaultName: string,
    filePath: string,
    localPath: string,
    adapter: DataAdapter,
    _downloadUrl?: string,
    _driveItemId?: string,
    _fileSize?: number,
    expectedSha256?: string,
    onProgress?: TransferProgressCallback,
  ): Promise<{ size: number; hash: string }> {
    const id = relativeId(filePath);
    const declaredSize = _fileSize !== undefined && _fileSize > 0
      ? _fileSize
      : null;
    if (declaredSize !== null) onProgress?.(0, declaredSize);
    onProgress?.setPayloadActive?.(false);
    const { bytes, stat } = await this.client.readFile(this.clientPath(id), {
      payloadActivity: (active) => onProgress?.setPayloadActive?.(active),
    });
    const buffer = toArrayBuffer(bytes);
    const total = stat.size ?? buffer.byteLength;
    if (declaredSize === null) onProgress?.(0, total);
    // 字节已到手：进度先收口，磁盘写入与哈希属于本地提交，不冒充传输时间。
    onProgress?.(total, total);
    await adapter.writeBinary(localPath, buffer);
    const hash = await sha256Hex(buffer);
    const expected = expectedSha256?.trim().toLowerCase() ?? "";
    if (expected.length > 0 && hash !== expected) {
      throw new WebDavDownloadHashMismatchError(id, expected, hash);
    }
    return { size: buffer.byteLength, hash };
  }

  /**
   * 桌面 WebDAV 大文件的可续传下载（经 `resumableDownload` 能力组接入执行器）。
   *
   * `localPath` 就是 `.part` 载体：每块 Range 读取后 append，成功时整文件落
   * 在 `localPath`，调用方再走既有提交门。`<localPath>.resume.json` 记录强
   * ETag、远端大小与已写字节；只有侧车与当前 stat 的 eTag／尺寸一致且
   * `.part` 大小在 1..remoteSize 时才续传，否则丢弃两者从 0 开始。
   *
   * 没有强 ETag、远端大小未知或空文件时不做 Range：删除残留后走一次整包
   * GET。服务器忽略 Range（200）或拒绝区间（416）分别按「整包重写」与
   * 「丢弃前缀从 0 重来」处理；416 在 0 起点仍出现时退回整包。
   *
   * 失败时保留已完成的 `.part` 与侧车（取消也是）；最终大小／哈希／远端
   * eTag 复核不过时删除两者——坏前缀不能续。成功返回时 `.part` 与侧车都保留，
   * 由执行器在真正落位后调用 `cleanupResumeSidecar` 删侧车；提交失败／守卫失败
   * 等非成功出口两者都留给下一轮续传。
   */
  async downloadFileResumableToPath(
    _vaultName: string,
    filePath: string,
    localPath: string,
    adapter: DataAdapter,
    _downloadUrl?: string,
    _driveItemId?: string,
    fileSize?: number,
    expectedSha256?: string,
    onProgress?: TransferProgressCallback,
    shouldContinue?: () => boolean,
  ): Promise<{ size: number; hash: string }> {
    const id = relativeId(filePath);
    const clientPath = this.clientPath(id);
    const stat = await this.client.stat(clientPath);
    if (!stat) {
      throw webDavRemoteError({ status: 404, now: this.now() });
    }
    if (stat.kind !== "file") {
      throw webDavRemoteError({ status: 405, now: this.now() });
    }
    const declaredSize = fileSize !== undefined && fileSize > 0 ? fileSize : null;
    const total = stat.size ?? declaredSize;
    const sidecarPath = `${localPath}${WEBDAV_RESUME_SIDECAR_SUFFIX}`;
    const strongETag = stat.weakETag === false
      && stat.eTag !== null
      && stat.eTag.trim().length > 0
      ? stat.eTag.trim()
      : null;

    // 没有可版本化的强 ETag、不知道总长、是空文件，或 <1.12.3 宿主没有
    // appendBinary：Range 续传没有意义，删除残留后整包写一次。
    if (
      !requireApiVersion("1.12.3")
      || strongETag === null
      || total === null
      || total <= 0
    ) {
      await this.removeResumeArtifacts(adapter, localPath, sidecarPath);
      return await this.downloadWholeFileToPath(
        id,
        localPath,
        adapter,
        stat,
        declaredSize,
        expectedSha256,
        onProgress,
      );
    }

    const sidecar = await this.readResumeSidecar(adapter, sidecarPath);
    const partBytes = await this.existingPartBytes(adapter, localPath);
    // `.part` 的实际大小才是磁盘事实；侧车里记的 received 只作诊断。
    const canResume = sidecar !== null
      && sidecar.eTag === strongETag
      && sidecar.remoteSize === total
      && partBytes !== null
      && partBytes > 0
      && partBytes <= total;
    if (!canResume) {
      await this.removeResumeArtifacts(adapter, localPath, sidecarPath);
    }
    let received = canResume && partBytes !== null ? partBytes : 0;

    while (received < total) {
      if (shouldContinue !== undefined && !shouldContinue()) {
        // 块边界取消：已完成的块与侧车保留，下一轮可从同一 offset 续。
        throw new WebDavResumableDownloadCancelledError(id, received, total);
      }
      onProgress?.(received, total);
      onProgress?.setPayloadActive?.(false);
      const chunkEnd = Math.min(
        total,
        received + DESKTOP_RESUMABLE_DOWNLOAD_CHUNK_BYTES,
      ) - 1;
      try {
        const chunk = await this.client.readFileRange(
          clientPath,
          { start: received, end: chunkEnd, ifRangeETag: strongETag },
          {
            stat,
            payloadActivity: (active) => onProgress?.setPayloadActive?.(active),
          },
        );
        if (chunk.status === 200) {
          // 服务器忽略 Range 或 If-Range 不匹配：body 是整包，旧前缀作废。
          if (chunk.bytes.byteLength !== total) {
            await this.removeResumeArtifacts(adapter, localPath, sidecarPath);
            throw new WebDavReadbackMismatchError(id, total, chunk.bytes.byteLength);
          }
          await adapter.writeBinary(localPath, toArrayBuffer(chunk.bytes));
          received = chunk.bytes.byteLength;
        } else {
          if (
            chunk.contentRange !== null
            && chunk.contentRange.total !== null
            && chunk.contentRange.total !== total
          ) {
            await this.removeResumeArtifacts(adapter, localPath, sidecarPath);
            throw new WebDavRangeMismatchError(
              id,
              `total ${total} bytes`,
              `Content-Range total ${chunk.contentRange.total} bytes`,
            );
          }
          const buffer = toArrayBuffer(chunk.bytes);
          if (received === 0) {
            // 第一块用 writeBinary：顺带截断可能残留的更长旧前缀。
            await adapter.writeBinary(localPath, buffer);
          } else {
            await adapter.appendBinary(localPath, buffer);
          }
          received += chunk.bytes.byteLength;
        }
        await this.writeResumeSidecar(adapter, sidecarPath, {
          eTag: strongETag,
          remoteSize: total,
          received,
        });
        onProgress?.(received, total);
      } catch (error) {
        if (isWebDavRangeNotSatisfiable(error)) {
          if (received === 0) {
            // 从 0 都拒绝：服务器不按区间供字节，退回整包 GET。
            await this.removeResumeArtifacts(adapter, localPath, sidecarPath);
            return await this.downloadWholeFileToPath(
              id,
              localPath,
              adapter,
              stat,
              declaredSize,
              expectedSha256,
              onProgress,
              strongETag,
            );
          }
          // 416：`.part` 长度与服务端不一致（旧前缀），丢弃后从 0 重来。
          await this.removeResumeArtifacts(adapter, localPath, sidecarPath);
          received = 0;
          continue;
        }
        if (
          error instanceof WebDavRangeMismatchError
          || error instanceof WebDavReadbackMismatchError
        ) {
          // 混版本／长度不符的前缀不能留给下一轮续。
          await this.removeResumeArtifacts(adapter, localPath, sidecarPath);
        }
        throw error;
      }
    }

    const partSize = await this.existingPartBytes(adapter, localPath);
    if (partSize !== total) {
      await this.removeResumeArtifacts(adapter, localPath, sidecarPath);
      throw new WebDavReadbackMismatchError(id, total, partSize);
    }
    // 本切片用整文件读取计算哈希（已知简化）：内存峰值与旧整包路径同量级。
    const buffer = await adapter.readBinary(localPath);
    if (buffer.byteLength !== total) {
      await this.removeResumeArtifacts(adapter, localPath, sidecarPath);
      throw new WebDavReadbackMismatchError(id, total, buffer.byteLength);
    }
    const hash = await sha256Hex(buffer);
    const expected = expectedSha256?.trim().toLowerCase() ?? "";
    if (expected.length > 0 && hash !== expected) {
      await this.removeResumeArtifacts(adapter, localPath, sidecarPath);
      throw new WebDavDownloadHashMismatchError(id, expected, hash);
    }
    // 最后再复核远端版本：下载期间被别的客户端改写时，`.part` 不能交付。
    const after = await this.client.stat(clientPath);
    if (
      !after
      || after.kind !== "file"
      || after.weakETag
      || (after.eTag ?? "").trim() !== strongETag
      || (after.size !== null && after.size !== total)
    ) {
      await this.removeResumeArtifacts(adapter, localPath, sidecarPath);
      throw new RemoteError(
        RemoteErrorType.PreconditionFailed,
        `WebDAV download source changed during transfer: ${id}`,
        412,
        null,
        "webdav-resumable-source-changed",
      );
    }
    // 成功：`.part` 与侧车都留给执行器；提交门消费 `.part` 后由
    // `cleanupResumeSidecar` 删侧车，失败／取消出口则两者都保留供下一轮续传。
    onProgress?.(total, total);
    return { size: total, hash };
  }

  /** 整包 GET 写入 `localPath`；用于无强 ETag／未知大小／416 回退。 */
  private async downloadWholeFileToPath(
    id: string,
    localPath: string,
    adapter: DataAdapter,
    stat: WebDavResourceStat,
    declaredSize: number | null,
    expectedSha256: string | undefined,
    onProgress?: TransferProgressCallback,
    expectedETag: string | null = null,
  ): Promise<{ size: number; hash: string }> {
    if (declaredSize !== null) onProgress?.(0, declaredSize);
    onProgress?.setPayloadActive?.(false);
    const read = await this.client.readFile(this.clientPath(id), {
      stat,
      payloadActivity: (active) => onProgress?.setPayloadActive?.(active),
    });
    const buffer = toArrayBuffer(read.bytes);
    const total = read.stat.size ?? buffer.byteLength;
    if (declaredSize === null) onProgress?.(0, total);
    onProgress?.(total, total);
    await adapter.writeBinary(localPath, buffer);
    const hash = await sha256Hex(buffer);
    const expected = expectedSha256?.trim().toLowerCase() ?? "";
    if (expected.length > 0 && hash !== expected) {
      await this.removePathQuietly(adapter, localPath);
      throw new WebDavDownloadHashMismatchError(id, expected, hash);
    }
    if (expectedETag !== null) {
      const after = await this.client.stat(this.clientPath(id));
      if (
        !after
        || after.kind !== "file"
        || (after.eTag ?? "").trim() !== expectedETag
        || (after.size !== null && after.size !== total)
      ) {
        await this.removePathQuietly(adapter, localPath);
        throw new RemoteError(
          RemoteErrorType.PreconditionFailed,
          `WebDAV download source changed during transfer: ${id}`,
          412,
          null,
          "webdav-resumable-source-changed",
        );
      }
    }
    return { size: buffer.byteLength, hash };
  }

  /** 读取续传侧车；缺失／非法／字段不完整一律当不存在。 */
  private async readResumeSidecar(
    adapter: DataAdapter,
    sidecarPath: string,
  ): Promise<WebDavResumeSidecar | null> {
    try {
      const parsed = JSON.parse(await adapter.read(sidecarPath)) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const record = parsed as Record<string, unknown>;
      if (typeof record.eTag !== "string" || record.eTag.trim().length === 0) return null;
      if (!Number.isSafeInteger(record.remoteSize) || (record.remoteSize as number) < 0) {
        return null;
      }
      if (!Number.isSafeInteger(record.received) || (record.received as number) < 0) {
        return null;
      }
      return {
        eTag: record.eTag.trim(),
        remoteSize: record.remoteSize as number,
        received: record.received as number,
      };
    } catch {
      return null;
    }
  }

  private async existingPartBytes(
    adapter: DataAdapter,
    localPath: string,
  ): Promise<number | null> {
    try {
      const stat = await adapter.stat(localPath);
      return stat !== null && Number.isFinite(stat.size) ? stat.size : null;
    } catch {
      return null;
    }
  }

  private async writeResumeSidecar(
    adapter: DataAdapter,
    sidecarPath: string,
    sidecar: WebDavResumeSidecar,
  ): Promise<void> {
    await adapter.write(sidecarPath, JSON.stringify(sidecar));
  }

  /** 删除 `.part` 与侧车；不存在或不可删都按已清理处理。 */
  private async removeResumeArtifacts(
    adapter: DataAdapter,
    localPath: string,
    sidecarPath: string,
  ): Promise<void> {
    await this.removePathQuietly(adapter, localPath);
    await this.removePathQuietly(adapter, sidecarPath);
  }

  /**
   * 执行器真正落位成功后清理续传侧车；`.part` 已由提交门消费，这里只删侧车。
   * 清理失败只当已清理（陈旧侧车下次会被 provider 的 reset 路径清掉）。
   */
  private async cleanupResumableSidecar(
    localPath: string,
    adapter: DataAdapter,
  ): Promise<void> {
    await this.removePathQuietly(adapter, `${localPath}${WEBDAV_RESUME_SIDECAR_SUFFIX}`);
  }

  private async removePathQuietly(adapter: DataAdapter, path: string): Promise<void> {
    try {
      await adapter.remove(path);
    } catch {
      // 残留不影响正确性（版本侧车不匹配即丢弃），下一次同路径下载会覆盖；
      // 这里不把「删不掉」升级成下载失败。
    }
  }

  // ---- 局域网加速下载（S2；与 OneDriveClient 同语义）----
  //
  // 云端仍是唯一权威：LAN 命中的唯一额外证据是发送端 V2 base 证明的 sha256
  // 加字节长度（WebDAV 没有云端 sha256，`expectedSha256` 为 undefined，这与
  // OneDrive 的「同账号设备互信＋V2 base」是同一信任模型）。任何源失败、
  // 长度或哈希不符、relay 路由都原样回退云端下载，不改变最终提交。

  /** Why this call cannot try LAN; null means "go ahead". */
  private lanSkipReason(hint: LanContentHint): LanDiagnosticReason | null {
    if (!this.lanAccelerationEnabled) return "disabled";
    if (this.lanContentSource === null && this.lanSourceProvider === null) {
      return "no-source";
    }
    if (!(hint.size >= this.lanAccelerationThresholdBytes)) {
      return "below-threshold";
    }
    return null;
  }

  /**
   * S1 (2026-12-12): the source this download may use right now — never a
   * handshake waited for. Same rule as `OneDriveClient.pickLanSource`.
   */
  private pickLanSource(hint: LanContentHint): LanContentSource | null {
    const picked = pickLanSourceForDownload({
      cached: this.lanContentSource,
      provider: this.lanSourceProvider,
      enabled: this.lanAccelerationEnabled,
      diagnostics: this.lanDiagnostics,
      hint,
    });
    if (picked.stale) this.lanContentSource = null;
    return picked.source;
  }

  private recordLanAttempt(snapshot: {
    outcome: "hit" | "fallback" | "rejected" | "skipped";
    reason?: LanDiagnosticReason;
    route: LanRouteType;
    bytes: number;
    elapsedMs: number;
  }): void {
    this.lanDiagnostics?.record({
      ...snapshot,
      at: Date.now(),
    });
  }

  private async readLanRoute(
    source: LanContentSource,
  ): Promise<LanRouteType> {
    try {
      return normalizeLanRouteType(await source.getRouteType?.());
    } catch {
      return "unknown";
    }
  }

  /**
   * S2: LAN-first buffered download. Same fallback rule as OneDrive; the LAN
   * attempt runs before the cloud read so request budgets stay clean.
   *
   * S1 (2026-12-12): only an already-open channel is tried here; the download
   * never waits for a handshake (see `pickLanSource`).
   */
  async downloadFileWithLan(
    vaultName: string,
    filePath: string,
    downloadUrl: string | undefined,
    driveItemId: string | undefined,
    fileSize: number,
    onProgress: TransferProgressCallback | undefined,
    lanHint: LanContentHint,
  ): Promise<ArrayBuffer> {
    const skipReason = this.lanSkipReason(lanHint);
    if (skipReason !== null) {
      // Settings are off or the file is below the threshold: no LAN log and no
      // cloud-call change, only the bounded in-memory diagnostic snapshot.
      this.recordLanAttempt({
        outcome: "skipped",
        reason: skipReason,
        route: "unknown",
        bytes: 0,
        elapsedMs: 0,
      });
    } else {
      // S1 (2026-12-12): never wait for a handshake here; see `pickLanSource`.
      const source = this.pickLanSource(lanHint);
      if (source !== null) {
        const startedAt = Date.now();
        try {
          const result = await source.downloadFile(
            lanHint,
            onProgress,
            this.abortSignal ?? undefined,
          );
          const actual = await sha256Hex(result.bytes);
          const elapsedMs = Date.now() - startedAt;
          const route = await this.readLanRoute(source);
          if (result.bytes.byteLength === lanHint.size
            && actual === result.sha256.toLowerCase()
            && (lanHint.expectedSha256 === undefined
              || actual === lanHint.expectedSha256.toLowerCase())) {
            if (route === "relay") {
              // A relay is not the same-LAN path this feature promises; the
              // cloud download is the fallback, not a slower detour.
              this.recordLanAttempt({
                outcome: "fallback",
                reason: "route-relay",
                route,
                bytes: result.bytes.byteLength,
                elapsedMs,
              });
            } else {
              this.recordLanAttempt({
                outcome: "hit",
                route,
                bytes: result.bytes.byteLength,
                elapsedMs,
              });
              return result.bytes;
            }
          } else {
            this.recordLanAttempt({
              outcome: "rejected",
              reason: "hash-mismatch",
              route,
              bytes: result.bytes.byteLength,
              elapsedMs,
            });
          }
        } catch {
          this.recordLanAttempt({
            outcome: "fallback",
            reason: "source-error",
            route: await this.readLanRoute(source),
            bytes: 0,
            elapsedMs: Date.now() - startedAt,
          });
        }
      }
    }
    return this.downloadFile(
      vaultName,
      filePath,
      downloadUrl,
      driveItemId,
      fileSize,
      onProgress,
    );
  }

  /**
   * S2: LAN-first temp-file download. Same fallback rule; a failed LAN prefix
   * is removed before the cloud writer.
   */
  async downloadFileToPathWithLan(
    vaultName: string,
    filePath: string,
    localPath: string,
    adapter: DataAdapter,
    downloadUrl: string | undefined,
    driveItemId: string | undefined,
    fileSize: number,
    expectedSha256: string | undefined,
    onProgress: TransferProgressCallback | undefined,
    lanHint: LanContentHint,
  ): Promise<{ size: number; hash: string }> {
    const skipReason = this.lanSkipReason(lanHint);
    if (skipReason !== null) {
      this.recordLanAttempt({
        outcome: "skipped",
        reason: skipReason,
        route: "unknown",
        bytes: 0,
        elapsedMs: 0,
      });
    } else {
      // S1 (2026-12-12): same no-wait rule on the temp-file lane.
      const source = this.pickLanSource(lanHint);
      if (source !== null) {
        const startedAt = Date.now();
        try {
          const result = await source.downloadFileToPath(
            lanHint,
            localPath,
            adapter,
            onProgress,
            this.abortSignal ?? undefined,
          );
          const elapsedMs = Date.now() - startedAt;
          const route = await this.readLanRoute(source);
          if (result.size === lanHint.size
            && result.hash.length > 0
            && (lanHint.expectedSha256 === undefined
              || result.hash.toLowerCase() === lanHint.expectedSha256.toLowerCase())) {
            if (route === "relay") {
              await adapter.remove(localPath).catch(() => undefined);
              this.recordLanAttempt({
                outcome: "fallback",
                reason: "route-relay",
                route,
                bytes: result.size,
                elapsedMs,
              });
            } else {
              this.recordLanAttempt({
                outcome: "hit",
                route,
                bytes: result.size,
                elapsedMs,
              });
              return result;
            }
          } else {
            await adapter.remove(localPath).catch(() => undefined);
            this.recordLanAttempt({
              outcome: "rejected",
              reason: "hash-mismatch",
              route,
              bytes: result.size,
              elapsedMs,
            });
          }
        } catch {
          await adapter.remove(localPath).catch(() => undefined);
          this.recordLanAttempt({
            outcome: "fallback",
            reason: "source-error",
            route: await this.readLanRoute(source),
            bytes: 0,
            elapsedMs: Date.now() - startedAt,
          });
        }
      }
    }
    return this.downloadFileToPath(
      vaultName,
      filePath,
      localPath,
      adapter,
      downloadUrl,
      driveItemId,
      fileSize,
      expectedSha256,
      onProgress,
    );
  }

  /**
   * 删除单个文件或空集合。
   *
   * 用户数据必须带调用方复核过的 ETag：文件在支持条件删除的服务器上直接
   * 按 `deleteStrategy` 走 `If-Match`／`If`／文件 LOCK。集合只允许删空壳，且
   * 只认 ETag 类条件删除：坚果云一类没有条件删除能力的服务器，以及
   * `conditionalDelete` 只因文件级 LOCK 为真（`deleteStrategy="lock"`）的
   * 服务器，都拒绝删除集合并保留空壳（`webdav-collection-delete-unavailable`），
   * 由 W3 引擎按「内容已删、空集合保留」结算，不在此处做无条件或集合 LOCK
   * DELETE。
   */
  async deleteItem(
    _vaultName: string,
    itemPath: string,
    matchTag?: string,
    driveItemId?: string,
    kind?: "file" | "collection",
  ): Promise<void> {
    const id = relativeId(driveItemId ?? itemPath);
    this.assertUserPath(id, "delete");

    if (kind === "file") {
      try {
        await deleteWebDavFileItem(
          {
            client: this.client,
            stash: this.remoteSafetyStash,
            pathOf: (pathId) => this.clientPath(pathId),
            mapError: (pathId, error) => this.mutationError(pathId, error),
            queueIdentityRemoval: (pathId) => this.queueIdentityRemoval(pathId),
          },
          id,
          matchTag,
        );
      } catch (error) {
        throw this.mutationError(id, error);
      }
      this.queueIdentityRemoval(id);
      return;
    }

    let stat: WebDavResourceStat | null;
    try {
      stat = await this.client.stat(this.clientPath(id));
    } catch (error) {
      throw this.mutationError(id, error);
    }
    if (!stat) return;

    try {
      if (stat.kind === "collection") {
        // Collection DELETE only accepts ETag-class evidence. `conditionalDelete`
        // can be true solely because file-level LOCK was proven (2026-12-22.02);
        // no collection-level lock was ever probed. Treat that like "no
        // conditional collection DELETE": prove the shell is empty but do not
        // send DELETE. The engine settles "content deleted, empty collection
        // retained" and remembers the shell in plugin data.
        const deleteStrategy = this.client.protocol?.deleteStrategy;
        const etagConditionalDelete = this.profile.conditionalDelete
          && (deleteStrategy === "if-match" || deleteStrategy === "webdav-if");
        if (!etagConditionalDelete) {
          const children = await this.client.list(this.clientPath(id));
          if (!children.complete || children.length > 0) {
            throw new WebDavUnsafeDeleteError(
              `WebDAV collection is not provably empty: ${id}`,
            );
          }
          return;
        }
        const eTag = this.requireMutationEtag(id, matchTag);
        await this.client.deleteEmptyCollection(this.clientPath(id), {
          confirmed: true,
          ifMatch: eTag,
        });
        this.ensuredCollectionIds.delete(id);
        for (const cached of [...this.ensuredCollectionIds]) {
          if (cached.startsWith(`${id}/`)) this.ensuredCollectionIds.delete(cached);
        }
      } else {
        const eTag = this.requireMutationEtag(id, matchTag);
        if (
          this.client.capabilities?.conditionalDelete !== true
          || this.remoteSafetyStash !== null
        ) {
          const backup = await this.stashRemoteBeforeMutation(id, eTag, "delete");
          if (backup === "absent") {
            this.queueIdentityRemoval(id);
            return;
          }
        }
        await this.client.deleteFile(this.clientPath(id), {
          confirmed: true,
          ifMatch: eTag,
          allowBestEffort: true,
        });
      }
    } catch (error) {
      throw this.mutationError(id, error);
    }

    let after: WebDavResourceStat | null;
    try {
      after = await this.client.stat(this.clientPath(id));
    } catch (error) {
      throw this.mutationError(id, error);
    }
    if (after) {
      throw new RemoteError(
        RemoteErrorType.Conflict,
        `WebDAV delete readback still present: ${id}`,
        409,
        null,
        "webdav-delete-readback",
      );
    }
    // Only files participate in the uuid ledger (folders have no stable
    // identity); queue the removal only after the absence readback above.
    if (stat.kind === "file") this.queueIdentityRemoval(id);
  }

  /**
   * 同目录改名：源 ID 优先用 plan 复核过的 `driveItemId`（WebDAV 为相对
   * 路径），目标由 `newPath` 规范化得到。移动前复核源 ETag，移动后回读目标
   * 并确认源已消失；目标已存在或源版本变化都抛中性冲突。
   */
  async renameItem(
    _vaultName: string,
    oldPath: string,
    newPath: string,
    driveItemId: string,
    eTag: string,
  ): Promise<DriveItem> {
    const sourceId = relativeId(driveItemId || oldPath);
    const targetId = relativeId(newPath);
    return await this.moveAt(sourceId, targetId, eTag, "rename", "file");
  }

  /**
   * 按身份移动／改名：`newParentId` 是目标父路径（根为 `/`），`newName` 是
   * 目标名。路径由两者拼接并规范化；文件夹移动走同一 MOVE。
   */
  async moveItemById(
    driveItemId: string,
    eTag: string,
    newName: string,
    newParentId: string,
    kind?: "file" | "collection",
  ): Promise<DriveItem> {
    const sourceId = relativeId(driveItemId);
    const parentId = relativeId(newParentId);
    const name = newName.trim();
    if (
      name.length === 0
      || name === "."
      || name === ".."
      || name.includes("/")
      || name.includes("\\")
    ) {
      throw new RemoteError(
        RemoteErrorType.Conflict,
        `Invalid WebDAV move name: ${newName}`,
        409,
        null,
        "webdav-invalid-move-name",
      );
    }
    const targetId = relativeId(
      parentId === WEBDAV_ROOT_ID ? name : `${parentId}/${name}`,
    );
    return await this.moveAt(sourceId, targetId, eTag, "move", kind);
  }

  /**
   * Read the sidecar identity ledger only when it is verified (strong ETag +
   * proven conditional write) **and this device confirmed that exact content**.
   *
   * Used by the executor to recognize a cross-device move by uuid. Remote
   * `verified` only proves the file is protected by a conditional write; it
   * does not prove this device ever agreed with the uuid→path mapping. A
   * rebuilt ledger (uuid reassigned after loss) is `verified` too, so trusting
   * it alone would turn "another device renamed a file" into local file
   * operations without the user ever seeing it. `setIdentityLedgerTrust`
   * carries the local confirmation (W2b-2 anchor); until it is set,
   * read-only/missing/unconfirmed ledgers return null and are never guessed.
   */
  async readVerifiedIdentityLedger(): Promise<Record<string, string> | null> {
    if (!this.identityLedgerTrusted) return null;
    const flushed = await this.flushPendingIdentityLedger();
    if (flushed !== null) {
      // 本轮已把待办合并写进账本（或确认过无需写）：直接用这次读到的观察，
      // 不再额外 load 一次，避免稳态轮多列一遍控制目录。
      this.recordIdentityObservation(flushed);
      return flushed.state === "verified" && flushed.entries !== null
        ? { ...flushed.entries }
        : null;
    }
    if (this.fastPathIdentityObservation !== null) {
      return this.fastPathIdentityObservation.state === "verified"
        && this.fastPathIdentityObservation.entries !== null
        ? { ...this.fastPathIdentityObservation.entries }
        : null;
    }
    const loaded = await loadIdentityLedger(this.client);
    const observation = identityObservationOf(loaded);
    this.lastIdentityObservation = observation;
    this.recordIdentityObservation(observation);
    return loaded.state === "verified" && loaded.ledger
      ? { ...loaded.ledger.entries }
      : null;
  }

  /** Install/clear the manifest fast-path identity observation for this round. */
  applyRemoteSnapshotFastPathIdentityObservation(
    observation: CachedIdentityLedgerObservation | null,
  ): void {
    this.fastPathIdentityObservation = observation;
  }

  /** Last real identity observation for the off-path manifest publication. */
  getLastIdentityLedgerObservation(): CachedIdentityLedgerObservation | null {
    return this.lastIdentityObservation;
  }

  /**
   * Set whether this device has confirmed the current ledger content.
   *
   * `false` is the construction default (fail-closed): a provider built without
   * a trust decision must not authorize identity inference. Startup bootstrap
   * sets it from the local anchor and its own ledger read; the runtime flips it
   * after a successful round anchors the ledger.
   */
  setIdentityLedgerTrust(trusted: boolean): void {
    this.identityLedgerTrusted = trusted;
  }

  /** Whether identity inference is currently authorized (diagnostics/tests). */
  get identityLedgerConfirmed(): boolean {
    return this.identityLedgerTrusted;
  }

  /**
   * Ledger facts for the local trust decision (W2b-2).
   *
   * Unlike `readVerifiedIdentityLedger`, this ignores the current trust state on
   * purpose: the caller is deciding whether to anchor the content. Only a
   * `verified` ledger (strong ETag + proven conditional write) may be anchored,
   * so `canUpdate` travels with the entries.
   */
  async readIdentityLedgerForTrust(): Promise<{
    readonly state: string;
    readonly canUpdate: boolean;
    readonly entries: Record<string, string> | null;
    readonly eTag: string | null;
  }> {
    const flushed = await this.flushPendingIdentityLedger();
    if (flushed !== null) {
      this.recordIdentityObservation(flushed);
      return { ...flushed };
    }
    if (this.fastPathIdentityObservation !== null) {
      return { ...this.fastPathIdentityObservation };
    }
    const loaded = await loadIdentityLedger(this.client);
    const observation = identityObservationOf(loaded);
    this.lastIdentityObservation = observation;
    this.recordIdentityObservation(observation);
    return observation;
  }

  /** 记录真实账本观察：只缓存确定不可更新；verified 清除旧缓存，瞬态不缓存。 */
  private recordIdentityObservation(observation: CachedIdentityLedgerObservation): void {
    if (identityObservationUpdatable(observation)) {
      this.identityLedgerUnusableThisRound = false;
    } else if (observation.state !== "unavailable" && observation.state !== "unverified") {
      this.identityLedgerUnusableThisRound = true;
    }
  }

  /**
   * Flush file bindings/removals recorded after successful local mutations.
   *
   * One conditional update covers the whole batch; a 412 (another device
   * wrote the ledger) is retried once against the freshly read copy. A failed
   * flush leaves the pending sets for the next read and returns without
   * throwing: the ledger is a recovery hint, never authority over user data.
   */
  private async flushPendingIdentityLedger(): Promise<
    CachedIdentityLedgerObservation | null
  > {
    if (
      this.pendingIdentityBinds.size === 0
      && this.pendingIdentityRemovals.size === 0
    ) return null;
    if (this.identityFlushInFlight !== null) {
      return await this.identityFlushInFlight;
    }
    const run = this.runIdentityLedgerFlush().finally(() => {
      this.identityFlushInFlight = null;
    });
    this.identityFlushInFlight = run;
    return await run;
  }

  private async runIdentityLedgerFlush(): Promise<
    CachedIdentityLedgerObservation | null
  > {
    const removals = [...this.pendingIdentityRemovals.entries()];
    const binds = [...this.pendingIdentityBinds];
    if (removals.length === 0 && binds.length === 0) return null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let loaded: Awaited<ReturnType<typeof loadIdentityLedger>>;
      try {
        loaded = await loadIdentityLedger(this.client);
      } catch {
        return null;
      }
      if (loaded.state === "unavailable") return null;
      if (
        loaded.state !== "verified"
        || loaded.ledger === null
        || loaded.eTag === null
        || !loaded.canUpdate
      ) {
        // read-only / missing / corrupt cannot be updated safely here; keep
        // the pending sets empty so a permanent condition does not retry
        // forever. The next ledger read/rebuild settles from remote truth.
        this.clearPendingIdentityOperations(removals, binds);
        const observation = identityObservationOf(loaded);
        this.lastIdentityObservation = observation;
        return observation;
      }
      let next = loaded.ledger;
      try {
        for (const [path, expectedId] of removals) {
          const id = idForPath(next, path);
          if (id !== null && id === expectedId) next = removeIdentity(next, id);
        }
        for (const path of binds) {
          if (idForPath(next, path) === null) next = bindIdentity(next, path);
        }
      } catch {
        this.clearPendingIdentityOperations(removals, binds);
        return identityObservationOf(loaded);
      }
      if (sameIdentityEntries(next.entries, loaded.ledger.entries)) {
        this.clearPendingIdentityOperations(removals, binds);
        const observation = identityObservationOf(loaded);
        this.lastIdentityObservation = observation;
        return observation;
      }
      try {
        const saved = await saveIdentityLedger(this.client, next, {
          kind: "update",
          eTag: loaded.eTag,
        });
        this.clearPendingIdentityOperations(removals, binds);
        this.fastPathIdentityObservation = null;
        this.lastIdentityObservation = {
          state: saved.state,
          canUpdate: saved.canUpdate,
          entries: saved.state === "verified"
            ? { ...saved.ledger.entries }
            : null,
          eTag: saved.eTag,
        };
        return { ...this.lastIdentityObservation };
      } catch (error) {
        if (error instanceof IdentityLedgerConflictError && attempt === 0) {
          continue;
        }
        return null;
      }
    }
    return null;
  }

  private clearPendingIdentityOperations(
    removals: readonly (readonly [string, string])[],
    binds: readonly string[],
  ): void {
    for (const [path] of removals) this.pendingIdentityRemovals.delete(path);
    for (const path of binds) this.pendingIdentityBinds.delete(path);
  }

  private queueIdentityBind(path: string): void {
    if (isWebDavControlPlanePath(this.client.rootPath, this.clientPath(path))) {
      return;
    }
    this.pendingIdentityBinds.add(path);
  }

  private queueIdentityRemoval(path: string): void {
    if (isWebDavControlPlanePath(this.client.rootPath, this.clientPath(path))) {
      return;
    }
    this.pendingIdentityBinds.delete(path);
    const expectedId = this.knownIdentityIdForPath(path);
    if (expectedId !== null) this.pendingIdentityRemovals.set(path, expectedId);
    else this.pendingIdentityRemovals.delete(path);
  }

  private queueIdentityMove(from: string, to: string): void {
    this.pendingIdentityBinds.delete(from);
    this.pendingIdentityBinds.add(to);
    const expectedId = this.knownIdentityIdForPath(from);
    if (expectedId !== null) this.pendingIdentityRemovals.set(from, expectedId);
    else this.pendingIdentityRemovals.delete(from);
  }

  /**
   * The uuid this device last observed for a path. A delayed removal only
   * applies to that exact binding; without an observation it stays hands-off.
   */
  private knownIdentityIdForPath(path: string): string | null {
    const entries = this.lastIdentityObservation?.entries
      ?? this.fastPathIdentityObservation?.entries
      ?? null;
    if (entries === null) return null;
    for (const [id, boundPath] of Object.entries(entries)) {
      if (boundPath === path) return id;
    }
    return null;
  }

  async downloadBaseline(_vaultName: string): Promise<string | null> {
    return null;
  }

  // ---- Cloud Bootstrap V2 ----

  async readCloudBootstrapV2(
    _vaultName: string,
  ): Promise<{ id: string; eTag: string; content: string } | null> {
    const id = WEBDAV_CLOUD_BOOTSTRAP_V2_PATH;
    try {
      const read = await this.client.readFile(id);
      return {
        id,
        eTag: read.stat.eTag ?? "",
        content: decodeBytes(read.bytes),
      };
    } catch (error) {
      // 404 是「控制文件不存在」的合法首同步状态，不是失败。
      if (isNotFoundError(error)) return null;
      throw error;
    }
  }

  async readCloudBootstrapV2ById(
    id: string,
  ): Promise<{ id: string; eTag: string; content: string }> {
    const targetId = relativeId(id);
    const read = await this.client.readFile(this.clientPath(targetId));
    return {
      id: targetId,
      eTag: read.stat.eTag ?? "",
      content: decodeBytes(read.bytes),
    };
  }

  async createCloudBootstrapV2(
    _vaultName: string,
    content: string,
  ): Promise<{ id: string; eTag: string }> {
    const bytes = new TextEncoder().encode(content);
    // 条件创建不可用时 client.createFile 会走 staged-MOVE 并自行建 tmp；
    // 控制目录本身仍需先确保存在，且不能靠无条件 PUT 猜。
    await this.client.ensureCollection(WEBDAV_CONTROL_DIRECTORY);
    const result = await this.client.createFile(
      WEBDAV_CLOUD_BOOTSTRAP_V2_PATH,
      bytes,
      { contentType: "application/json" },
    );
    return {
      id: WEBDAV_CLOUD_BOOTSTRAP_V2_PATH,
      eTag: result.stat.eTag ?? "",
    };
  }

  async updateCloudBootstrapV2(
    id: string,
    eTag: string,
    content: string,
  ): Promise<{ id: string; eTag: string }> {
    const targetId = relativeId(id);
    const bytes = new TextEncoder().encode(content);
    const result = await this.client.updateFile(
      this.clientPath(targetId),
      bytes,
      eTag,
      { contentType: "application/json" },
    );
    return { id: targetId, eTag: result.stat.eTag ?? "" };
  }

  // ---- 远端快照 manifest（可选合同面） ----

  /**
   * 条件读取 `.easy-sync/remote-manifest-v1.json`。
   *
   * 带 `ifNoneMatch` 时只发一次 GET；304 表示文件本身未变，由执行器决定
   * 是否复用上一轮已提交的远端快照。不带时先 stat 再读，供首次建立令牌。
   * 任何缺失/弱 ETag/超限都返回可回退的结果或抛错，不伪装成“远端为空”。
   */
  async readRemoteSnapshotManifest(
    _vaultName: string,
    ifNoneMatch?: string,
  ): Promise<RemoteSnapshotManifestReadResult> {
    if (ifNoneMatch !== undefined && ifNoneMatch.trim().length > 0) {
      const read = await this.client.readFileConditional(
        WEBDAV_REMOTE_MANIFEST_PATH,
        ifNoneMatch,
      );
      if (read.status === "not-modified") return { status: "not-modified" };
      if (read.status === "missing") return { status: "missing" };
      if (read.bytes.byteLength > MAX_WEBDAV_REMOTE_MANIFEST_BYTES) {
        throw new WebDavRemoteManifestTooLargeError(read.bytes.byteLength);
      }
      return {
        status: "ok",
        content: decodeBytes(read.bytes),
        eTag: read.eTag,
        lastModified: read.lastModified,
      };
    }

    const stat = await this.client.stat(WEBDAV_REMOTE_MANIFEST_PATH);
    if (stat === null || stat.kind !== "file") return { status: "missing" };
    if (stat.size !== null && stat.size > MAX_WEBDAV_REMOTE_MANIFEST_BYTES) {
      throw new WebDavRemoteManifestTooLargeError(stat.size);
    }
    const read = await this.client.readFile(WEBDAV_REMOTE_MANIFEST_PATH, { stat });
    return {
      status: "ok",
      content: decodeBytes(read.bytes),
      eTag: stat.eTag,
      lastModified: stat.lastModified,
    };
  }

  /**
   * 条件创建/更新 manifest。创建沿用 `createFile` 的安全策略（条件 PUT 或
   * staged-MOVE）；更新必须带强 ETag。弱/缺失 ETag 一律拒绝。
   */
  async writeRemoteSnapshotManifest(
    _vaultName: string,
    content: string,
    expected: RemoteSnapshotManifestWriteExpected,
  ): Promise<{ eTag: string }> {
    const bytes = new TextEncoder().encode(content);
    if (bytes.byteLength > MAX_WEBDAV_REMOTE_MANIFEST_BYTES) {
      throw new WebDavRemoteManifestTooLargeError(bytes.byteLength);
    }
    await this.client.ensureCollection(WEBDAV_CONTROL_DIRECTORY);

    const result = expected.kind === "update"
      ? await this.client.updateFile(
          WEBDAV_REMOTE_MANIFEST_PATH,
          bytes,
          expected.eTag,
          { contentType: "application/json" },
        )
      : await this.client.createFile(
          WEBDAV_REMOTE_MANIFEST_PATH,
          bytes,
          { contentType: "application/json" },
        );
    const eTag = result.stat.eTag;
    if (eTag === null || eTag.length === 0) {
      throw new WebDavRemoteManifestEtagError("missing");
    }
    if (isWeakETag(eTag)) throw new WebDavRemoteManifestEtagError("weak");
    return { eTag };
  }

  // ---- 共享同步协议画像（W2b2b1） ----

  /**
   * 读取 `.easy-sync` 的两个固定控制槽位。
   *
   * `expectedV3Slot` 刻意忽略：WebDAV 控制文件很小，始终读取真实字节比
   * identity 跳过更安全；列表截断、重复、collection 或读取失败都抛错。
   */
  async readSharedSyncProtocolObjects(
    _vaultName: string,
    _expectedV3Slot?: { id: string; eTag: string },
  ): Promise<WebDavSharedSyncProtocolObjectsObservation> {
    return await this.sharedProtocol.readObjects();
  }

  /** 按精确 V2 槽位路径读取（其它 ID 在发请求前拒绝）。 */
  async readSharedSyncProtocolV2ById(
    id: string,
  ): Promise<WebDavSharedSyncProtocolControlObject> {
    return await this.sharedProtocol.readById(id, "v2");
  }

  /** 安全创建 V2 predecessor；目标已存在时抛冲突，不覆盖。 */
  async createSharedSyncProtocolV2(
    _vaultName: string,
    content: string,
  ): Promise<{ id: string; eTag: string }> {
    return await this.sharedProtocol.create("v2", content);
  }

  /** V2 repair 的条件覆盖；调用方必须持有当前强 ETag。 */
  async overwriteSharedSyncProtocolV2(
    id: string,
    eTag: string,
    content: string,
  ): Promise<{ id: string; eTag: string }> {
    return await this.sharedProtocol.overwriteV2(id, eTag, content);
  }

  /** 按精确 V3 槽位路径读取（其它 ID 在发请求前拒绝）。 */
  async readSharedSyncProtocolV3ById(
    id: string,
  ): Promise<WebDavSharedSyncProtocolControlObject> {
    return await this.sharedProtocol.readById(id, "v3");
  }

  /** 安全创建 V3 generation 记录；目标已存在时抛冲突，不覆盖。 */
  async createSharedSyncProtocolV3(
    _vaultName: string,
    content: string,
  ): Promise<{ id: string; eTag: string }> {
    return await this.sharedProtocol.create("v3", content);
  }

  // ---- Delta 与全量扫描 ----

  /**
   * WebDAV has no server-side delta cursor, so the only enumeration token is
   * this provider's own checkpoint: a BFS queue of folders not yet listed.
   * A malformed or foreign token is treated as "no token" — enumeration is
   * read-only, restarting is safe, and the engine's projection deduplicates
   * by identity.
   */
  async getDelta(
    _vaultName: string,
    deltaToken?: string,
    onPage?: DeltaPageCallback,
  ): Promise<DeltaResponse> {
    const session = decodeWebDavEnumerationToken(
      this.client.rootPath,
      deltaToken,
    );
    return { value: await this.enumerateAllFolders(session, onPage) };
  }

  async getDeltaByFolderId(
    folderId: string,
    _deltaToken?: string,
    _onPage?: DeltaPageCallback,
  ): Promise<DeltaResponse> {
    return { value: await this.listFolder(folderId) };
  }

  /**
   * Depth-1 BFS over the whole scope.
   *
   * The frontier of one BFS level is listed through a bounded pool of
   * `WEBDAV_LIST_CONCURRENCY` PROPFINDs, and the accumulated children are
   * then appended **in frontier order**. Output is therefore identical to the
   * historical serial queue (same items, same order) while a many-folder
   * vault stops paying one round trip per collection in sequence: six
   * concurrent Depth-1 PROPFINDs measured 0.83 s versus 1.8 s serial, and the
   * zero-action round is dominated by this scan (2026-11-29).
   */
  async fullScan(_vaultName: string): Promise<DriveItem[]> {
    return await this.enumerateAllFolders(null);
  }

  /**
   * Depth-1 scan of a known folder subset, used by the manifest folder diff.
   *
   * A 404 on a non-root folder means it was deleted after the manifest was
   * published; return no children so the caller drops the cached subtree.
   * Root 404 keeps `WebDavRootMissingError` and fails the round closed.
   * The control plane stays excluded exactly as in `fullScan`.
   */
  async scanWebDavFolders(
    _vaultName: string,
    folderPaths: readonly string[],
  ): Promise<DriveItem[]> {
    const ids = [...new Set(folderPaths.map((path) => relativeId(path)))];
    const listings = await mapWithConcurrency(
      ids,
      WEBDAV_LIST_CONCURRENCY,
      async (id) => {
        try {
          return await this.listFolder(id);
        } catch (error) {
          if (id !== WEBDAV_ROOT_ID && isNotFoundError(error)) return [];
          throw error;
        }
      },
    );
    return listings.flat();
  }

  /**
   * BFS over every collection.
   *
   * One BFS level is listed through a bounded pool of
   * `WEBDAV_LIST_CONCURRENCY` PROPFINDs, and each completed batch is one
   * checkpoint page: `values` are that batch's children in frontier order,
   * and `nextLink` encodes the remaining frontier plus the next level's
   * folders discovered so far. A resumed run therefore produces exactly the
   * same item order as an uninterrupted one, while a failure loses at most
   * one batch instead of the whole scan. The final page has no `nextLink`,
   * which tells the engine the checkpoint is no longer needed.
   */
  private async enumerateAllFolders(
    session: WebDavEnumerationSession | null,
    onPage?: DeltaPageCallback,
  ): Promise<DriveItem[]> {
    let frontier = session ? [...session.frontier] : [WEBDAV_ROOT_ID];
    let next = session ? [...session.next] : [];
    const items: DriveItem[] = [];
    let pageUrl = encodeWebDavEnumerationToken(this.client.rootPath, {
      frontier,
      next,
    });
    while (frontier.length > 0) {
      const batch = frontier.splice(0, WEBDAV_LIST_CONCURRENCY);
      const listings = await mapWithConcurrency(
        batch,
        WEBDAV_LIST_CONCURRENCY,
        async (folderId) => await this.listFolder(folderId),
      );
      const children: DriveItem[] = [];
      for (const listing of listings) {
        for (const child of listing) {
          children.push(child);
          if (child.folder) next.push(child.id);
        }
      }
      items.push(...children);
      if (frontier.length === 0) {
        frontier = next;
        next = [];
      }
      if (!onPage) continue;
      const nextLink = frontier.length > 0
        ? encodeWebDavEnumerationToken(this.client.rootPath, { frontier, next })
        : undefined;
      await onPage({
        url: pageUrl,
        values: children,
        ...(nextLink !== undefined ? { nextLink } : {}),
      });
      if (nextLink !== undefined) pageUrl = nextLink;
    }
    return items;
  }

  // ---- 内部映射 ----

  /**
   * 共用的改名／移动执行器。
   *
   * 1. 源／目标都不得落在控制面；
   * 2. 必须持有复核过的强 ETag；
   * 3. 移动前 `PROPFIND` 复核源身份与 ETag；
   * 4. `MOVE Overwrite: F`（目标已存在即拒绝）；
   * 5. 移动后回读目标形态与源消失；任一不符 fail-closed。
   */
  private async moveAt(
    sourceId: string,
    targetId: string,
    eTag: string,
    operation: "rename" | "move",
    expectedKind?: "file" | "collection",
  ): Promise<DriveItem> {
    return await moveWebDavItem(
      {
        client: this.client,
        clientPath: (id) => this.clientPath(id),
        assertUserPath: (id, op) => this.assertUserPath(id, op),
        mapError: (id, error) => this.mutationError(id, error),
        requireEtag: (id, value) => this.requireMutationEtag(id, value),
        metadataAt: (id) => this.metadataAt(id),
        rebindIdentityOnMove: (from, to) => this.rebindIdentityOnMove(from, to),
        queueIdentityMove: (from, to) => this.queueIdentityMove(from, to),
        toDriveItem: (stat, id) => this.toDriveItem(stat, id),
      },
      sourceId,
      targetId,
      eTag,
      operation,
      expectedKind,
    );
  }

  /**
   * Best-effort sidecar identity rebind after a successful user move.
   *
   * Only a verified ledger (strong ETag + proven conditional update) is
   * touched. Missing/read-only/unverified ledgers, a missing binding, a
   * concurrent conflict, or any write failure leave the move successful; the
   * next verification/rebuild settles the record instead of blocking data.
   */
  private async rebindIdentityOnMove(
    fromId: string,
    toId: string,
  ): Promise<void> {
    try {
      if (this.identityLedgerUnusableThisRound) return;
      const loaded = await loadIdentityLedger(this.client);
      const observation = identityObservationOf(loaded);
      this.recordIdentityObservation(observation);
      if (
        loaded.state !== "verified"
        || !loaded.ledger
        || !loaded.eTag
        || !identityObservationUpdatable(observation)
      ) return;
      const id = idForPath(loaded.ledger, fromId);
      if (id === null) return;
      if (idForPath(loaded.ledger, toId) === id) return;
      const next = moveIdentity(loaded.ledger, id, toId);
      this.fastPathIdentityObservation = null;
      this.lastIdentityObservation = null;
      await saveIdentityLedger(this.client, next, {
        kind: "update",
        eTag: loaded.eTag,
      });
    } catch {
      // Data safety first: the remote MOVE already succeeded; a ledger
      // conflict must not turn it into a failed user action.
    }
  }

  private async stashRemoteBeforeMutation(
    id: string,
    eTag: string | null | undefined,
    reason: "overwrite" | "delete" | "move-target",
  ): Promise<"absent" | "stashed"> {
    return await stashWebDavRemoteBeforeMutation(
      {
        client: this.client,
        stash: this.remoteSafetyStash,
        pathOf: (path) => this.clientPath(path),
        mapError: (path, error) => this.mutationError(path, error),
      },
      id,
      eTag,
      reason,
    );
  }

  private requireMutationEtag(
    id: string,
    eTag: string | null | undefined,
  ): string {
    return requireWebDavMutationEtag(id, eTag);
  }

  private assertUserPath(id: string, operation: string): void {
    assertWebDavUserMutationPath(this.client.rootPath, id, operation);
  }

  /** 把安全客户端的条件错误折成引擎可识别的中性冲突。 */
  private mutationError(id: string, error: unknown): unknown {
    if (error instanceof RemoteError) return error;
    if (error instanceof WebDavTargetExistsError) {
      return new RemoteError(
        RemoteErrorType.Conflict,
        `WebDAV target already exists: ${id}`,
        409,
        null,
        "webdav-target-exists",
      );
    }
    if (error instanceof WebDavPreconditionFailedError) {
      return new RemoteError(
        RemoteErrorType.PreconditionFailed,
        `WebDAV precondition failed: ${id}`,
        412,
        null,
        "webdav-precondition-failed",
      );
    }
    if (error instanceof WebDavUnsafeDeleteError) {
      return new RemoteError(
        RemoteErrorType.Conflict,
        `WebDAV delete refused: ${id}`,
        409,
        null,
        "webdav-unsafe-delete",
      );
    }
    if (error instanceof WebDavListingIncompleteError) {
      return new RemoteError(
        RemoteErrorType.Conflict,
        `WebDAV listing incomplete: ${id}`,
        409,
        null,
        "webdav-listing-incomplete",
      );
    }
    return error;
  }

  private async metadataAt(path: string): Promise<DriveItem | null> {
    const id = relativeId(path);
    // Confirmed-delete confirmation reads a null metadata answer as "the remote
    // object is gone". Require root evidence on absence so a root that vanished
    // after scope initialization raises `WebDavRootMissingError` instead of
    // feeding a false absence proof to the per-item / batch delete guards.
    const stat = await this.client.stat(this.clientPath(id), {
      requireRootPresent: true,
    });
    return stat ? this.toDriveItem(stat, id) : null;
  }

  /**
   * Depth 1 列表完整性纪律：`complete=false` 一律抛错（不得把截断当完整，
   * 也不得据此推断删除）；控制面 `.easy-sync/**` 与 `.easy-sync-scope.json`
   * 整棵排除。根集合 404 必须与普通子目录 404 区分：引擎的
   * `tryDeltaOrFullScan` 会把 `RemoteError(NotFound)` 当成「远端为空／新建」
   * 并持久化空快照；根被删除时那会直接变成删除本地基线的确认计划。
   * 因此根 404 改抛 `WebDavRootMissingError`（非 `RemoteError`），让整轮失败
   * 而不是产生删除。
   */
  private async listFolder(folderId: string): Promise<DriveItem[]> {
    const id = relativeId(folderId);
    let listing: Awaited<ReturnType<WebDavClient["list"]>>;
    try {
      // 423/5xx 是服务器临时状态（例如 `webdav: locked`），按既有 WebDAV
      // 重试分类退避重发；预算耗尽后照旧上抛，由引擎整轮失败而不是把
      // 截断／缺页的列表当成完整列表。
      listing = await this.client.list(this.clientPath(id));
    } catch (error) {
      if (id === WEBDAV_ROOT_ID && isNotFoundError(error)) {
        throw new WebDavRootMissingError(this.client.rootPath);
      }
      if (error instanceof WebDavPaginationError) {
        throw new RemoteError(
          RemoteErrorType.Conflict,
          `WebDAV listing pagination refused: ${error.message}`,
          409,
          null,
          "webdav-pagination-invalid",
        );
      }
      throw error;
    }
    if (!listing.complete) {
      throw new WebDavListingIncompleteError(
        joinWebDavPath(this.client.rootPath, id),
        listing.responseEntryCount,
        listing.entryLimit,
      );
    }
    const items: DriveItem[] = [];
    for (const entry of listing) {
      if (isWebDavControlPlanePath(this.client.rootPath, entry.path)) continue;
      items.push(this.toDriveItem(entry, relativeId(entry.relativePath)));
    }
    return items;
  }

  private toDriveItem(stat: WebDavResourceStat, id: string): DriveItem {
    const item: DriveItem = {
      id,
      name: this.nameOfId(id),
      parentReference: {
        driveId: this.driveId,
        id: parentIdOf(id),
      },
    };
    if (stat.kind === "collection") {
      item.folder = {};
    } else {
      item.file = {};
      item.size = stat.size ?? 0;
    }
    if (stat.eTag !== null) item.eTag = stat.eTag;
    if (stat.lastModified !== null) item.lastModifiedDateTime = stat.lastModified;
    return item;
  }

  /**
   * 逐级补齐上传目标的父级链（W2b-4，**只用于上传**）。
   *
   * WebDAV 的 MKCOL 只建最后一级，父级缺失时服务器返回 409，它不会替你递归
   * （坚果云真实 L2 已核证）。从本地新建的多级目录首批上传（远端整条链都不
   * 存在）时，只对直接父级调一次 MKCOL 必然失败。
   *
   * 为什么建夹不这样递归：`createFolderPath`／`createFolderByParentId` 的契约
   * 是「父级缺失就上抛 409，不静默合成」——设计 §13.3 明确要求初始化不递归
   * 猜路径，否则一个拼错的深层路径会悄悄造出一整棵空目录。上传不同：引擎已经
   * 决定要写这个文件，它的父级就是必须存在的前提，补齐是执行这个决定而不是
   * 扩大用户意图。
   *
   * 每一级都走 `ensureCollection`（已存在由客户端按幂等吞掉 405／201），从最浅
   * 一级开始，保证父级先于子级存在。不做存在性预读：多一次 PROPFIND 换不来
   * 更强的保证，只多一轮往返。
   */
  private async ensureCollectionChain(id: string): Promise<void> {
    const segments = id.split("/").filter((segment) => segment.length > 0);
    let current = "";
    for (const segment of segments) {
      current = current === "" ? segment : `${current}/${segment}`;
      if (this.ensuredCollectionIds.has(current)) continue;
      await this.client.ensureCollection(current);
      this.ensuredCollectionIds.add(current);
    }
  }

  /**
   * 真实创建集合（MKCOL）后回读 PROPFIND，返回服务器元数据。
   *
   * 已存在由客户端按幂等处理；父级缺失时 MKCOL 的 409 原样上抛，不合成。
   * 423 与普通 5xx 是服务器的临时状态，按既有 WebDAV 重试分类退避重发；
   * 预算耗尽后原样上抛，引擎按「该项失败」结算，不会拖住整轮（2026-11-29：
   * OpenList 的 `webdav: locked` 过去让一次建夹直接失败）。
   */
  private async createFolderAt(id: string): Promise<DriveItem> {
    if (id !== WEBDAV_ROOT_ID) {
      await this.client.ensureCollection(id);
      this.ensuredCollectionIds.add(id);
    }
    const stat = await this.client.stat(this.clientPath(id));
    if (!stat || stat.kind !== "collection") {
      throw new Error(`WebDAV folder creation did not produce a collection: ${id}`);
    }
    return this.toDriveItem(stat, id);
  }

  private toUploadResult(
    stat: WebDavResourceStat,
    id: string,
    fallbackSize: number,
  ): UploadResult {
    return {
      id,
      name: this.nameOfId(id),
      size: stat.size ?? fallbackSize,
      eTag: stat.eTag ?? undefined,
      lastModifiedDateTime: stat.lastModified ?? this.now().toISOString(),
      parentReference: {
        driveId: this.driveId,
        id: parentIdOf(id),
      },
    };
  }

  private vaultScope(): RemoteVaultScope {
    return {
      driveId: this.driveId,
      vaultFolderId: WEBDAV_ROOT_ID,
      filesRootId: WEBDAV_ROOT_ID,
    };
  }

  private clientPath(id: string): string {
    return id === WEBDAV_ROOT_ID ? "" : id;
  }

  private nameOfId(id: string): string {
    if (id === WEBDAV_ROOT_ID) {
      if (this.client.rootPath === WEBDAV_ROOT_ID) return WEBDAV_ROOT_ID;
      const segments = this.client.rootPath.split("/").filter(Boolean);
      return segments[segments.length - 1] ?? WEBDAV_ROOT_ID;
    }
    const index = id.lastIndexOf("/");
    return index < 0 ? id : id.slice(index + 1);
  }
}

/** 规范化 vault 相对路径；根统一为 `"/"`，条目无前导 `/`。 */
function relativeId(path: string): string {
  const normalized = normalizeWebDavPath(path.length === 0 ? "/" : path);
  return normalized === "/" ? WEBDAV_ROOT_ID : normalized.slice(1);
}

/** 父路径；顶层与根自身都返回根 ID。 */
function parentIdOf(id: string): string {
  if (id === WEBDAV_ROOT_ID) return WEBDAV_ROOT_ID;
  const index = id.lastIndexOf("/");
  return index <= 0 ? WEBDAV_ROOT_ID : id.slice(0, index);
}

/** `Uint8Array` → 独立 `ArrayBuffer`（避免共享底层缓冲区）。 */
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/** 控制面内容按 UTF-8 读取；非法字节由 TextDecoder 的替换字符兜底。 */
function decodeBytes(bytes: Uint8Array): string {
  return new TextDecoder("utf-8").decode(bytes);
}

/** 404 是「不存在」而不是普通失败；其余错误继续上抛。 */
function isNotFoundError(error: unknown): boolean {
  return error instanceof RemoteError
    && (error.type === RemoteErrorType.NotFound || error.statusCode === 404);
}

function identityObservationOf(
  loaded: Awaited<ReturnType<typeof loadIdentityLedger>>,
): CachedIdentityLedgerObservation {
  return {
    state: loaded.state,
    canUpdate: loaded.canUpdate,
    entries: loaded.state === "verified" && loaded.ledger
      ? { ...loaded.ledger.entries }
      : null,
    eTag: loaded.eTag,
  };
}

/** verified＋强 ETag＋条件写可用才允许账本增量重绑。 */
function identityObservationUpdatable(observation: CachedIdentityLedgerObservation): boolean {
  return observation.state === "verified" && observation.canUpdate
    && observation.entries !== null && observation.eTag !== null;
}

/** Entry-map equality for skipping a no-op ledger write after a move rebind. */
function sameIdentityEntries(
  left: Readonly<Record<string, string>>,
  right: Readonly<Record<string, string>>,
): boolean {
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return false;
  for (const key of leftKeys) {
    if (left[key] !== right[key]) return false;
  }
  return true;
}

/**
 * Run `worker` over `items` with at most `limit` calls in flight.
 *
 * Results keep the input order regardless of completion order, so a parallel
 * scan still yields the serial BFS output. The first failure (lowest input
 * index) is rethrown after the in-flight calls settle; no new item is pulled
 * once a failure is known, which keeps the serial fail-fast shape without
 * abandoning already-dispatched requests.
 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const state: { failure: { index: number; error: unknown } | null } = {
    failure: null,
  };
  const recordFailure = (index: number, error: unknown): void => {
    if (state.failure === null || index < state.failure.index) {
      state.failure = { index, error };
    }
  };
  let next = 0;
  const runner = async (): Promise<void> => {
    for (;;) {
      if (state.failure !== null) return;
      const index = next;
      next += 1;
      if (index >= items.length) return;
      try {
        results[index] = await worker(items[index]);
      } catch (error) {
        recordFailure(index, error);
        return;
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(Math.max(1, limit), items.length) },
      () => runner(),
    ),
  );
  if (state.failure !== null) throw state.failure.error;
  return results;
}

// ---- 编译期合同断言 ----
// WebDavProvider 必须持续可赋值给 SyncProviderV2：任一合同方法漂移时这里编译红。
type WebDavProviderImplementsSyncProvider = WebDavProvider extends SyncProviderV2
  ? true
  : never;
const webDavProviderImplementsSyncProvider: WebDavProviderImplementsSyncProvider =
  true;
void webDavProviderImplementsSyncProvider;
