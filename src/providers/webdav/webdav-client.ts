/**
 * WebDAV 安全客户端（W1 收口／W2 基座）。
 *
 * 这层只回答「在这台服务器上，怎样把一次读写做成安全的最小动作」，不接
 * planner／executor，也不决定计划。设计依据：`S3与WebDAV V1切片设计`
 * §13.2（协议面与错误表）、§13.3（最小闭环）、§15.1–§15.3（条件请求与
 * fail-closed）。
 *
 * 关键取舍（2026-11-19 真实坚果云实测后）：
 * - `If-None-Match: *` 可能被服务器忽略（坚果云直接覆盖已有文件），所以
 *   新建文件在 `conditionalCreate=false` 时走「唯一临时名 PUT → MOVE
 *   Overwrite:F」；MOVE 拒绝覆盖（412 或 409）且目标字节未变才可信任。
 * - `If-Match` 在 PUT 上可用，在 DELETE 上可能被忽略（坚果云陈旧条件删除
 *   仍返回 204）。因此删除必须由调用方显式确认；没有条件删除能力时先在
 *   PROPFIND 复核 ETag，再做删除，并如实承认这不是原子条件删除。
 * - 元数据（ETag／长度）以 PROPFIND 为准：坚果云 HEAD 不回长度与 ETag。
 * - 根集合必须可写：坚果云 `/dav/` 本身不能直接放文件，必须选一个子文件夹。
 */
import type { ProviderCapabilities } from "../../sync/provider-capabilities";
import {
  compatClearTimeout,
  compatSetTimeout,
  hostPlatformFacts,
} from "../../obsidian-compat";
import {
  buildWebDavBasicAuthorization,
  buildWebDavIfHeader,
  buildWebDavUrl,
  decodeWebDavPathname,
  isWeakETag,
  joinWebDavPath,
  normalizeWebDavPath,
  parseWebDavMultiStatus,
  probeWebDavCapabilities,
  assertWebDavProbeSecurity,
  WEBDAV_MIN_TRANSFER_BYTES_PER_SECOND,
  WEBDAV_PROPFIND_BODY,
  WebDavProtocolError,
  type WebDavHttpResponse,
  type WebDavMultiStatusEntry,
  type WebDavPlatform,
  type WebDavCapabilityProfile,
  type WebDavProbeResult,
  type WebDavProbeStage,
  type WebDavProbedCapability,
  type WebDavProtocolFacts,
  type WebDavTransport,
} from "./webdav-probe";
import {
  WEBDAV_DATE_PRECONDITION_SETTLE_MS,
  WEBDAV_LOCK_INFO_BODY,
  WEBDAV_LOCK_TIMEOUT_SECONDS,
  normalizeWebDavETag,
  webDavLockTokenFromResponse,
} from "./webdav-lock";
import {
  classifyWebDavResponse,
  isWebDavCollectionExistsStatus,
  isWebDavMoveSuccessStatus,
  isWebDavSuccessStatus,
  isWebDavTransientStatus,
  webDavRemoteError,
  webDavRequestRetryDelayMs,
} from "./webdav-errors";
import { RemoteError, RemoteErrorType } from "../../remote/errors";

/**
 * 单个目录列表的总响应条目硬上限（含集合自身、跨 `Link` 页累计）。
 *
 * 这是客户端的内存/DoS 护栏，不是服务器能力声明：RFC 4918 §9.1 要求
 * Depth-1 返回集合的全部成员，没有分页/部分响应；服务器显式给出
 * `Link: rel="next"` 时客户端逐页跟随。达到/超过本上限时 `complete=false`，
 * 调用方必须 fail-closed，不得据此推断删除。20,000 按当前 1,001 条 701 KB
 * 的实测线性估算约 14 MB XML，先作为移动端可接受的保守护栏。
 */
export const WEBDAV_LIST_RESPONSE_HARD_CAP = 20_000;

/**
 * 单个目录列表最多跟随的页数。分页只在服务器明确给出 `Link: rel="next"`
 * 时发生；这个上限用于阻止异常服务器用无限 next 链拖住同步轮。
 * 100 页 ≈ 74,900 个直接子项，远高于单目录的可用规模。
 */
export const WEBDAV_LIST_MAX_PAGES = 100;

/** 客户端自有的临时目录；staged-MOVE 只在这里创建临时文件。 */
export const WEBDAV_TEMP_DIRECTORY = ".easy-sync/tmp";

/** staged-MOVE 临时文件名：`create-<base36 时间>-<hex>`。 */
export const WEBDAV_TEMP_FILE_PREFIX = "create-";

/** 临时文件的默认清理阈值（24 小时）；活跃写入不会停留这么久。 */
export const WEBDAV_TEMP_FILE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const WEBDAV_TEMP_FILE_PATTERN = /^([0-9a-z]+)-([0-9a-f]+)$/;

/**
 * 同波并发写回读的最小批大小（与 provider 的父目录聚合阈值同值）。
 * 少于 3 个时逐文件 `PROPFIND Depth 0` 更省；达到 3 个才换一次父目录
 * `Depth 1` 列表。阈值降到 2 会让 3 文件波在第三个 MOVE 完成前提前冲刷，
 * 反而多出一次逐文件 stat（2026-12-03 实测）。
 */
const WEBDAV_READBACK_BATCH_MIN_PATHS = 3;

/**
 * 冲刷时改用父目录列表的最小条目数。立即冲刷仍要 3 个（避免第三个 MOVE
 * 未完成时提前列表）；但定时器/收尾冲刷时 2 个也已经确定，列表最多两次
 * 请求且同时给出两个 ETag，优于两次逐文件 stat。
 */
const WEBDAV_READBACK_LISTING_MIN_PATHS = 2;

/**
 * 等待同波写回读的最长时间。攒到 `WEBDAV_READBACK_BATCH_MIN_PATHS` 个会立即
 * 合批；不足 3 个时最多等这么久，避免一个慢上传把已完成的文件无限扣住。
 * 单文件 PUT+MOVE 在公网约 3 秒，等待窗必须覆盖这个量级，否则计时器每次
 * 只等到 1 个，批量回读永远退化成逐文件 stat。
 */
const WEBDAV_READBACK_BATCH_MAX_WAIT_MS = 3_000;

/**
 * A batched readback listing is retried once after this short wait when a
 * MOVE'd path is not visible yet. One extra listing beats N per-file stats on
 * a gateway that serialises writes; the per-file stat remains the last resort.
 */
const WEBDAV_READBACK_BATCH_RETRY_MS = 400;

interface PendingWebDavReadback {
  /** 相对同步根、已去掉前导斜杠的路径（与 `list` 返回的 relativePath 同形）。 */
  readonly relativePath: string;
  readonly bytes: Uint8Array;
  readonly resolve: (stat: WebDavResourceStat) => void;
  readonly reject: (error: unknown) => void;
}

interface WebDavWriteSlot {
  /** 本次写已走到回读阶段；幂等。 */
  enterReadback(): void;
  /** 本次写结束（成功或失败）；最后一个传输结束时冲刷待回读项。幂等。 */
  finish(): void;
}

/** `note.md` → ""；`folder/note.md` → "folder"。入参无前导斜杠。 */
function readbackParent(relativePath: string): string {
  const slash = relativePath.lastIndexOf("/");
  return slash === -1 ? "" : relativePath.slice(0, slash);
}

/** 响应头大小写不敏感读取（真实 transport 与 fake 的大小写不一致）。 */
function responseHeader(
  response: WebDavHttpResponse,
  name: string,
): string | null {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(response.headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return null;
}

export interface WebDavClientCredentials {
  readonly username: string;
  readonly password: string;
}

interface WebDavClientOptions {
  /** 服务器 URL（必须 HTTPS）；可带集合路径，缺省作为根集合。 */
  readonly endpoint: string;
  /** 同步根集合的绝对路径；缺省取 endpoint 的 pathname。 */
  readonly rootPath?: string;
  readonly credentials: WebDavClientCredentials;
  readonly transport: WebDavTransport;
  readonly requestDeadlineMs?: number;
  /** 宿主平台；只决定静态 `maxSinglePutBytes` 能力位，缺省按宿主判断。 */
  readonly platform?: WebDavPlatform;
  /** 已知能力时跳过首次探针；未给时由 `probe()`／`initialize()` 填充。 */
  readonly capabilities?: Readonly<ProviderCapabilities>;
  /**
   * 上次持久化的能力画像（2026-11-29）。命中时 `initialize()`／`probe()` 只跑
   * 安全子集复核，不再跑完整探针；缺省＝每次完整探测。
   */
  readonly cachedProfile?: WebDavCapabilityProfile | null;
  /** 轻量档：复用匹配画像时不再跑安全子集复核（2026-12-26.04 S3）。 */
  readonly trustCachedProfile?: boolean;
  /**
   * 轻量档信任画像被运行期反证（首写回读不一致）时通知装配层把画像标 stale。
   * 下一次引导因 stale 走完整探针；本客户端同时关闭信任改做读回校验。
   */
  readonly onCapabilityProfileInvalidated?: (reason: string) => void;
  /** 插件版本；参与画像校验。 */
  readonly pluginVersion?: string;
  /** 探针阶段回调（只用于展示「现在在做哪一步」）。 */
  readonly onProbeStage?: (stage: WebDavProbeStage) => void;
  readonly now?: () => Date;
}

export interface WebDavResourceStat {
  /** 服务器上解码后的绝对路径。 */
  readonly path: string;
  /** 相对同步根的路径；根自身为空串。 */
  readonly relativePath: string;
  readonly kind: "file" | "collection";
  readonly size: number | null;
  readonly eTag: string | null;
  /** 弱 ETag 不能用于 If-Match（RFC 7232 强比较）。 */
  readonly weakETag: boolean;
  readonly lastModified: string | null;
}

export interface WebDavWriteResult {
  readonly stat: WebDavResourceStat;
  /** 实际使用的安全策略；诊断需要知道这次是否走了临时名+MOVE 或 best-effort。 */
  readonly strategy:
    | "conditional-put"
    | "staged-move"
    | "conditional-update"
    | "best-effort-create"
    | "best-effort-update";
}

/** 条件 GET 的结果；`not-modified` 只证明这个文件没变，不证明整棵树没变。 */
type WebDavConditionalReadResult =
  | { readonly status: "not-modified" }
  | { readonly status: "missing" }
  | {
      readonly status: "ok";
      readonly bytes: Uint8Array;
      readonly eTag: string | null;
      readonly lastModified: string | null;
    };

/** 单次 Range 读取的请求区间；`end` 为闭区间，省略表示到文件末尾。 */
interface WebDavByteRange {
  readonly start: number;
  /** 闭区间终点；省略表示 `bytes=<start>-`。 */
  readonly end?: number;
  /**
   * `If-Range` 的值；非空时逐字发出。本方法不判断强弱，调用方负责只传
   * 复核过的强 ETag（弱 ETag 不能做 If-Range 强比较）。
   */
  readonly ifRangeETag?: string;
}

/** 解析后的 `Content-Range: bytes <start>-<end>/<total|*>`。 */
interface WebDavContentRange {
  readonly start: number;
  readonly end: number;
  /** `*` 时为 null（服务器不知道总长）。 */
  readonly total: number | null;
}

/** Range GET 的结果：206 分块或 200 整包（服务器忽略 Range／If-Range）。 */
interface WebDavRangeReadResult {
  readonly bytes: Uint8Array;
  readonly stat: WebDavResourceStat;
  readonly status: 200 | 206;
  /** 仅 206 且响应带 Content-Range 时非 null。 */
  readonly contentRange: WebDavContentRange | null;
}

/**
 * 列表结果同时是条目数组，便于现有调用继续用 `length`／`map`；完整性必须
 * 显式读取 `complete`，不能把「返回了 N 条」当成「服务器只有 N 条」。
 */
export interface WebDavListResult extends Array<WebDavResourceStat> {
  /**
   * `true` 表示列表已经完整。无 `Link` 的单页按 RFC 4918 §9.1 视为完整；
   * 服务器用 `Link: rel="next"` 分页时，跟随到没有 next 的最后一页即为完整。
   * 总响应条目达到 `WEBDAV_LIST_RESPONSE_HARD_CAP` 时 false（内存护栏），
   * 调用方必须 fail-closed，不得据此推断删除。
   *
   * 207 中任一条目（含集合自身）不是 2xx 或缺状态时 `list()` 直接抛错，
   * 不通过 `complete=false` 返回部分列表，因此这里只表示分页／上限完整性。
   */
  readonly complete: boolean;
  /** multistatus 的全部 response 条目数（含每页的集合自身）。 */
  readonly responseEntryCount: number;
  readonly entryLimit: number;
  /** 实际发出的 PROPFIND 页数；1 表示没有分页。 */
  readonly pageCount: number;
}

export type WebDavPaginationFailure =
  | "invalid-next-link"
  | "next-link-outside-collection"
  | "pagination-cycle"
  | "pagination-page-limit"
  | "duplicate-entry-across-pages"
  | "conflicting-duplicate-entry";

/**
 * 分页响应不可安全使用：next 链接越出集合、循环、页数超限，或同一路径
 * 在两页给出冲突事实。调用方必须整轮失败，不能按部分列表推断远端删除。
 */
export class WebDavPaginationError extends Error {
  constructor(
    readonly path: string,
    readonly reason: WebDavPaginationFailure,
    detail = "",
  ) {
    super(
      `WebDAV pagination refused for ${path}: ${reason}${detail.length > 0 ? ` (${detail})` : ""}`,
    );
    this.name = "WebDavPaginationError";
  }
}

interface WebDavTemporaryCleanupFailure {
  readonly path: string;
  /** 0 表示传输失败或本地安全前置失败。 */
  readonly status: number;
}

/** `.easy-sync/tmp` 的过期临时文件清理结果；只包含控制面条目。 */
interface WebDavTemporaryCleanupResult {
  readonly directory: string;
  readonly directoryPresent: boolean;
  /** 本次列表是否完整；截断只缩小清理范围，不影响用户路径。 */
  readonly listingComplete: boolean;
  /** 检查过的直接子文件数（不含集合、非本客户端命名的文件）。 */
  readonly scanned: number;
  readonly deleted: readonly string[];
  readonly failures: readonly WebDavTemporaryCleanupFailure[];
}

/** 目标已存在；新建／改名不会覆盖目标。 */
export class WebDavTargetExistsError extends Error {
  constructor(readonly path: string) {
    super(`WebDAV target already exists: ${path}`);
    this.name = "WebDavTargetExistsError";
  }
}

/** 条件删除前置失败；调用方应复核远端事实。 */
export class WebDavPreconditionFailedError extends Error {
  constructor(readonly path: string, message = "WebDAV precondition failed") {
    super(message);
    this.name = "WebDavPreconditionFailedError";
  }
}

/** 服务器没有可安全新建文件的原语（条件创建与 MOVE 都不可用）。 */
export class WebDavUnsafeCreateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebDavUnsafeCreateError";
  }
}

/** 服务器没有可安全更新文件的条件写入能力。 */
export class WebDavUnsafeUpdateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebDavUnsafeUpdateError";
  }
}

/** 删除没有显式确认，或没有可接受的条件证据；调用方不得静默绕过。 */
export class WebDavUnsafeDeleteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebDavUnsafeDeleteError";
  }
}

/** 写入后回读的长度与本次写入不一致。 */
export class WebDavReadbackMismatchError extends Error {
  constructor(
    readonly path: string,
    readonly expectedBytes: number,
    readonly actualBytes: number | null,
  ) {
    super(
      `WebDAV readback mismatch for ${path}: expected ${expectedBytes} bytes, got ${actualBytes ?? "unknown"}`,
    );
    this.name = "WebDavReadbackMismatchError";
  }
}

/**
 * 刚结束的列表条目与随后 GET 到的内容不再一致（大小或响应 ETag 变了）。
 *
 * 只用于把列表元数据当作 stat 复用的读路径：调用方应退回一次独立的
 * `stat` + GET，不能把「新内容 + 旧 ETag」绑定成同一版本。
 */
export class WebDavListingStaleError extends Error {
  constructor(readonly path: string) {
    super(`WebDAV listing entry changed before its content read: ${path}`);
    this.name = "WebDavListingStaleError";
  }
}

/**
 * Range 响应自相矛盾：206 未带／无法解析 `Content-Range`，或 `Content-Range`
 * 与请求区间不符、或 206 body 长度不等于期望长度。分块下载遇到它必须丢弃
 * 已写前缀，不能把混版本或无区间证据的字节继续拼下去。
 */
export class WebDavRangeMismatchError extends Error {
  constructor(
    readonly path: string,
    readonly expected: string,
    readonly actual: string,
  ) {
    super(`WebDAV range response mismatch for ${path}: expected ${expected}, got ${actual}`);
    this.name = "WebDavRangeMismatchError";
  }
}

/** 根集合本身不能直接承载文件（例如坚果云 `/dav/`），必须选子文件夹。 */
export class WebDavRootNotWritableError extends Error {
  constructor(readonly rootPath: string, readonly status: number) {
    super(
      `WebDAV root "${rootPath}" is not writable as a file collection (HTTP ${status}); choose a subfolder as the sync root`,
    );
    this.name = "WebDavRootNotWritableError";
  }
}

/** 根集合不存在且不能只建最后一级。 */
export class WebDavRootMissingError extends Error {
  readonly graphCode = "webdav-root-missing" as const;

  constructor(readonly rootPath: string) {
    super(`WebDAV root collection does not exist: ${rootPath}`);
    this.name = "WebDavRootMissingError";
  }
}

export class WebDavClient {
  readonly endpoint: string;
  readonly baseUrl: string;
  readonly rootPath: string;
  private readonly credentials: WebDavClientCredentials;
  private readonly authorization: string;
  private readonly transport: WebDavTransport;
  private readonly deadlineMs: number;
  private readonly platform: WebDavPlatform;
  private readonly now: () => Date;
  private cachedCapabilities: Readonly<ProviderCapabilities> | null;
  private protocolFacts: Readonly<WebDavProtocolFacts> | null = null;
  private requestTotal = 0;
  private readonly requestByMethod = new Map<string, number>();
  /** Per-round baselines for the diagnostic phase summary. */
  private roundRequestStart = 0;
  private roundRequestByMethodStart = new Map<string, number>();
  private roundListCalls = 0;
  private roundMaxListPages = 0;
  /** Extra attempts spent on transient answers this round (diagnostics only). */
  private roundRetries = 0;
  /** Final failed-request categories this round (diagnostics only). */
  private roundStatus = {
    network: 0,
    rateLimited: 0,
    server: 0,
    locked: 0,
  };
  /**
   * The staged-MOVE temp collections are control-plane state this client
   * created. Ensure them once per session instead of two MKCOLs before every
   * write: a first join does dozens of staged creates (protocol objects,
   * identity ledger, every uploaded file), and Nutstore's 600-request window
   * must not be spent re-proving directories that already exist. A PUT that
   * reports a missing parent clears the flag and recreates them once.
   */
  private stagedMoveDirectoriesReady = false;
  /**
   * Collections this client has already ensured in the current round.
   *
   * `ensureCollection` is idempotent on the server, but every call is still a
   * full round trip; a first sync ensures `.easy-sync` in the protocol layer
   * and again in the staged-MOVE path, plus once per control object. The set
   * is cleared by `beginRoundStats` (a new round re-observes the premise),
   * by a missing-parent write, and after deleting the collection.
   */
  private readonly ensuredCollections = new Set<string>();
  /** Collections this session created (MKCOL 201/204, not "already exists"). */
  private readonly createdCollections = new Set<string>();
  /** 画像命中时只跑的安全子集结果之外，完整探针产出的新画像。 */
  private lastProbeProfile: WebDavCapabilityProfile | null = null;
  private readonly cachedProfile: WebDavCapabilityProfile | null;
  /** 本次引导是否仍允许信任缓存；运行期反证或非信任探针后保持关闭。 */
  private trustedCacheActive: boolean;
  /** 本轮信任缓存还没有完成一次写入回读反证；首个用户写入做 GET 对字节。 */
  private trustedWriteProofPending = false;
  private readonly onCapabilityProfileInvalidated: ((reason: string) => void) | undefined;
  private readonly pluginVersion: string;
  private readonly onProbeStage: ((stage: WebDavProbeStage) => void) | undefined;
  /**
   * Bits the last probe left `false` only because requests failed
   * transiently. The profile still holds the fail-closed `false`, but a
   * write that depends on one re-probes once instead of reporting
   * "unsupported" (2026-11-29 decision B).
   */
  private cachedUncertainCapabilities: ReadonlySet<WebDavProbedCapability> = new Set();
  /** At most one write-triggered re-probe per round. */
  private writeReprobeUsed = false;
  /**
   * Writes that have not reached their post-write readback yet. Concurrent
   * writes of one upload wave use this to share one parent Depth-1 listing
   * instead of one Depth-0 PROPFIND per file; a lone write keeps the old
   * per-file stat.
   */
  private transferringWrites = 0;
  /** Pending post-write readbacks grouped by parent path. */
  private pendingReadbacks = new Map<string, PendingWebDavReadback[]>();
  private readbackFlushTimer: ReturnType<typeof compatSetTimeout> | null = null;
  private readbackFlush: Promise<void> | null = null;

  constructor(options: WebDavClientOptions) {
    const endpointUrl = assertWebDavProbeSecurity(options.endpoint, options.credentials);
    this.endpoint = options.endpoint;
    this.baseUrl = endpointUrl.origin;
    const endpointPath = decodeWebDavPathname(endpointUrl.pathname);
    this.rootPath = normalizeWebDavPath(options.rootPath ?? endpointPath);
    this.credentials = { ...options.credentials };
    this.authorization = buildWebDavBasicAuthorization(
      options.credentials.username,
      options.credentials.password,
    );
    this.transport = async (request) => {
      this.requestTotal += 1;
      this.requestByMethod.set(request.method, (this.requestByMethod.get(request.method) ?? 0) + 1);
      return await options.transport(request);
    };
    this.deadlineMs = Number.isFinite(options.requestDeadlineMs) && (options.requestDeadlineMs ?? 0) > 0
      ? (options.requestDeadlineMs as number)
      : 30_000;
    this.platform = options.platform
      ?? (hostPlatformFacts.isMobileApp ? "mobile" : "desktop");
    this.now = options.now ?? (() => new Date());
    this.cachedCapabilities = options.capabilities ?? null;
    this.cachedProfile = options.cachedProfile ?? null;
    this.trustedCacheActive = options.trustCachedProfile === true;
    this.onCapabilityProfileInvalidated = options.onCapabilityProfileInvalidated;
    this.pluginVersion = options.pluginVersion ?? "";
    this.onProbeStage = options.onProbeStage;
  }

  get capabilities(): Readonly<ProviderCapabilities> | null {
    return this.cachedCapabilities;
  }

  get protocol(): Readonly<WebDavProtocolFacts> | null {
    return this.protocolFacts;
  }

  /** 最近一次探针产出的画像（可直接持久化）；尚未探测时为 null。 */
  get capabilityProfile(): WebDavCapabilityProfile | null {
    return this.lastProbeProfile;
  }

  /** 本客户端实例累计发出的 HTTP 请求数（含探针与失败尝试）。 */
  get requestCount(): number {
    return this.requestTotal;
  }

  /** 按方法累计的请求数；用于 WebDAV 请求预算与诊断读数。 */
  get requestCountsByMethod(): Readonly<Record<string, number>> {
    return Object.fromEntries(this.requestByMethod);
  }

  /** 一轮开始的读数基线；执行器每轮入口调用一次。 */
  beginRoundStats(): void {
    this.roundRequestStart = this.requestTotal;
    this.roundRequestByMethodStart = new Map(this.requestByMethod);
    this.roundListCalls = 0;
    this.roundMaxListPages = 0;
    this.roundRetries = 0;
    this.roundStatus = { network: 0, rateLimited: 0, server: 0, locked: 0 };
    this.writeReprobeUsed = false;
    // 每轮第一个用户写入都验证一次“信任画像说的 writesLand=true 现在仍成立”。
    this.trustedWriteProofPending = this.trustedCacheActive;
    // A round is the boundary at which the remote premise is re-observed:
    // a collection ensured last round must not be assumed to still exist.
    this.ensuredCollections.clear();
    this.createdCollections.clear();
  }

  /** 本机刚证明某集合缺失（写入 404/409）时，撤销同轮的去重提示。 */
  invalidateEnsuredCollections(): void {
    this.ensuredCollections.clear();
  }

  /** 本轮请求数与列表次数；只作诊断，不参与计划或重试判断。 */
  roundStats(): {
    requests: { total: number; byMethod: Record<string, number> };
    listings: { calls: number; maxPages: number };
    retries: number;
    status: {
      network: number;
      rateLimited: number;
      server: number;
      locked: number;
    };
    writeStrategies: {
      update: string | null;
      delete: string | null;
    };
  } {
    const byMethod: Record<string, number> = {};
    for (const [method, count] of this.requestByMethod) {
      const delta = count - (this.roundRequestByMethodStart.get(method) ?? 0);
      if (delta > 0) byMethod[method] = delta;
    }
    return {
      requests: {
        total: Math.max(0, this.requestTotal - this.roundRequestStart),
        byMethod,
      },
      listings: {
        calls: this.roundListCalls,
        maxPages: this.roundMaxListPages,
      },
      retries: this.roundRetries,
      status: { ...this.roundStatus },
      writeStrategies: {
        update: this.protocolFacts?.updateStrategy ?? null,
        delete: this.protocolFacts?.deleteStrategy ?? null,
      },
    };
  }

  /**
   * Count a final failed response for the round's diagnostic summary. Absence
   * (404) and precondition answers (412) are normal outcomes and are not
   * counted; the categories answer "what kept failing" (transport, rate
   * limit, server 5xx, operation lock).
   */
  private noteRoundStatus(response: WebDavHttpResponse): void {
    if (response.status >= 200 && response.status < 300) return;
    if (response.status === 0) {
      this.roundStatus.network += 1;
      return;
    }
    const classification = classifyWebDavResponse({
      status: response.status,
      headers: response.headers,
      bodyText: decodeBody(response.body),
      now: this.now(),
    });
    if (classification.type === RemoteErrorType.RateLimited) {
      this.roundStatus.rateLimited += 1;
    } else if (classification.status === 423) {
      this.roundStatus.locked += 1;
    } else if (classification.type === RemoteErrorType.ServerError) {
      this.roundStatus.server += 1;
    }
  }

  /**
   * 首次使用前的完整初始化：根集合存在→根可写→能力探针。
   * 根可写检查会写一个唯一的点文件并立即删除；根不可写时拒绝继续。
   */
  async initialize(): Promise<WebDavProbeResult> {
    await this.ensureRootCollection();
    await this.ensureRootWritable();
    return await this.probe();
  }

  /** 运行能力探针；结果同时写入 `capabilities` 与 `protocol`。 */
  async probe(): Promise<WebDavProbeResult> {
    const trustRequested = this.trustedCacheActive && !this.writeReprobeUsed;
    const result = await probeWebDavCapabilities({
      endpoint: this.endpoint,
      rootPath: this.rootPath,
      credentials: this.credentials,
      transport: this.transport,
      requestDeadlineMs: this.deadlineMs,
      platform: this.platform,
      now: this.now,
      cachedProfile: this.cachedProfile,
      trustCachedProfile: trustRequested,
      pluginVersion: this.pluginVersion,
      ...(this.onProbeStage ? { onStage: this.onProbeStage } : {}),
    });
    this.cachedCapabilities = result.capabilities;
    this.cachedUncertainCapabilities = new Set(result.uncertainCapabilities);
    this.protocolFacts = result.protocolFacts;
    this.lastProbeProfile = result.profile;
    const trustedReuse = trustRequested
      && result.profileMode === "cached"
      && result.profile === this.cachedProfile;
    if (trustedReuse) {
      this.trustedWriteProofPending = true;
    } else {
      this.trustedCacheActive = false;
      this.trustedWriteProofPending = false;
    }
    if (result.inconclusive) {
      // The root itself did not answer. A session started on an all-false
      // profile would only fail later with misleading capability errors.
      throw new RemoteError(
        RemoteErrorType.NetworkError,
        "WebDAV capability probe was inconclusive because the network did not answer; retry later",
        0,
        null,
        "webdav-probe-inconclusive",
      );
    }
    return result;
  }

  /** 根集合必须存在；不存在时只允许创建最后一级（父级缺失即失败）。 */
  async ensureRootCollection(): Promise<WebDavResourceStat> {
    const current = await this.stat("");
    if (current) {
      if (current.kind !== "collection") {
        throw new WebDavRootMissingError(this.rootPath);
      }
      return current;
    }
    if (this.rootPath === "/") {
      throw new WebDavRootMissingError(this.rootPath);
    }
    const mkcol = await this.send("MKCOL", this.rootPath);
    if (!isWebDavCollectionExistsStatus(mkcol.status)) {
      this.throwFor(mkcol);
    }
    const created = await this.stat("");
    if (!created || created.kind !== "collection") {
      throw new WebDavRootMissingError(this.rootPath);
    }
    return created;
  }

  /**
   * 根集合必须能直接承载文件。坚果云的 `/dav/` 只能建子文件夹、不能直接
   * PUT 文件；这类根必须被拒绝，而不是等到第一次上传才逐个 404。
   */
  async ensureRootWritable(): Promise<void> {
    const probePath = this.resolve(`.easysync-root-probe-${randomSuffix()}`);
    const response = await this.send("PUT", probePath, {
      headers: { "Content-Type": "text/plain; charset=utf-8" },
      body: toArrayBuffer("easysync-root-probe"),
    });
    if (response.status === 404 || response.status === 403) {
      throw new WebDavRootNotWritableError(this.rootPath, response.status);
    }
    if (!isWebDavSuccessStatus(response.status)) {
      this.throwFor(response);
    }
    const cleanup = await this.send("DELETE", probePath);
    if (!isWebDavSuccessStatus(cleanup.status) && cleanup.status !== 404) {
      this.throwFor(cleanup);
    }
  }

  /**
   * PROPFIND Depth 0；不存在返回 null。
   *
   * `requireRootPresent` 供把「null＝对象不存在」当删前证据的元数据读使用：
   * 目标路径缺席时再确认根集合仍在。根自身缺席（或不再是集合）抛
   * `WebDavRootMissingError`，不把「根消失」折成 `null`；默认 false，保持既有
   * `stat("")` 的「缺失可创建」语义不变。
   */
  async stat(
    relativePath = "",
    options: { readonly requireRootPresent?: boolean } = {},
  ): Promise<WebDavResourceStat | null> {
    const absolute = this.resolve(relativePath);
    const result = await this.propfind(absolute, "0");
    if (result.response.status === 404) {
      return await this.absentStatResult(relativePath, options);
    }
    if (result.response.status !== 207) {
      this.throwFor(result.response);
    }
    const self = result.entries.find((entry) => entry.path === absolute) ?? result.entries[0];
    if (!self || self.status === 404) {
      return await this.absentStatResult(relativePath, options);
    }
    if (!isWebDavSuccessStatus(self.status)) {
      // 207 包着非 2xx 条目（例如只有 403 propstat）时资源状态未知；
      // 返回 stat 会把错误条目当成存在，返回 null 又会被当成已删除。
      throw webDavRemoteError({
        status: self.status,
        headers: result.response.headers,
        now: this.now(),
      });
    }
    return this.toStat(self);
  }

  /** Depth-0 缺席结果：默认就是「对象不存在」；元数据读要求根仍在时区分根缺失。 */
  private async absentStatResult(
    relativePath: string,
    options: { readonly requireRootPresent?: boolean },
  ): Promise<null> {
    if (options.requireRootPresent !== true) return null;
    if (this.resolve(relativePath) === this.rootPath) {
      throw new WebDavRootMissingError(this.rootPath);
    }
    const root = await this.stat("");
    if (!root || root.kind !== "collection") {
      throw new WebDavRootMissingError(this.rootPath);
    }
    return null;
  }

  /**
   * PROPFIND Depth 1；只返回根以下的直接子项（不递归）。
   *
   * 服务器显式给出 `Link: …; rel="next"` 时逐页跟随；只接受同 origin、
   * 同一集合路径的 next 链接；跨集合、循环、页数超限、同路径事实冲突都
   * 整轮失败（`WebDavPaginationError`），不把部分列表交给调用方推断删除。
   * 任一响应条目（含集合自身）不是 2xx 时同样整轮失败（`RemoteError`，
   * `webdav-listing-entry-error`），不静默丢弃后声称列表完整；缺状态条目
   * 由解析器抛 `WebDavProtocolError`，在进入本循环前已失败。
   *
   * `complete` 的口径：无 `Link` 的单页按 RFC 4918 §9.1 视为完整（标准要求
   * Depth-1 返回集合的全部成员，没有分页/部分响应机制）；总响应条目达到
   * `WEBDAV_LIST_RESPONSE_HARD_CAP` 时 false，由调用方 fail-closed。
   */
  async list(relativePath = ""): Promise<WebDavListResult> {
    const absolute = this.resolve(relativePath);
    let pageUrl = buildWebDavUrl(this.baseUrl, absolute);
    const visited = new Set<string>();
    const out: WebDavResourceStat[] = [];
    const seenAtPage = new Map<string, { page: number; stat: WebDavResourceStat }>();
    let pageCount = 0;
    let responseEntryCount = 0;

    for (;;) {
      if (pageCount >= WEBDAV_LIST_MAX_PAGES) {
        throw new WebDavPaginationError(
          absolute,
          "pagination-page-limit",
          `more than ${WEBDAV_LIST_MAX_PAGES} pages`,
        );
      }
      if (visited.has(pageUrl)) {
        throw new WebDavPaginationError(absolute, "pagination-cycle", pageUrl);
      }
      visited.add(pageUrl);

      const result = await this.propfindAt(pageUrl, "1");
      if (result.response.status === 404) {
        this.throwFor(result.response);
      }
      if (result.response.status !== 207) {
        this.throwFor(result.response);
      }
      pageCount += 1;
      responseEntryCount += result.entries.length;

      // RFC 4918 §9.1：Depth 1 的 207 必须包含被列举集合自身的响应。缺了它，
      // 空 207／只含一个文件条目的 207 会被下面的循环过滤成 `[] complete=true`，
      // 调用方就会把「文件被当集合列」或「响应没有自身证据」当成空目录快照。
      let sawCollectionSelf = false;
      for (const entry of result.entries) {
        if (!isWebDavSuccessStatus(entry.status)) {
          if (entry.path === absolute) {
            // 集合自身条目报错就是这次列表请求的结果（404 让根缺失／目录
            // 消失走既有分支），不能被当成「空目录」。
            throw webDavRemoteError({
              status: entry.status,
              headers: result.response.headers,
              now: this.now(),
            });
          }
          // 逐项 403/404/5xx 等都不能当作「该子项不存在」而丢弃：缺一项的
          // 列表若返回给调用方，会被当成完整快照并据此推断远端删除。
          // 统一按冲突式列表失败处理（不能是 NotFound：上游会把 NotFound
          // 解释成目录已删除并丢弃缓存子树）。
          throw new RemoteError(
            RemoteErrorType.Conflict,
            `WebDAV listing for ${absolute} contains an unusable response entry for ${entry.path} (HTTP ${entry.status})`,
            409,
            null,
            "webdav-listing-entry-error",
          );
        }
        if (entry.path === absolute) {
          if (!entry.isCollection) {
            throw new WebDavProtocolError(
              `WebDAV Depth-1 listing for ${absolute} returned a non-collection self-entry; refusing to treat it as a directory listing`,
            );
          }
          sawCollectionSelf = true;
          continue;
        }
        // Depth 1 只接受被列举集合的直接子项；越界或嵌套条目不能混进这一层。
        const childPrefix = absolute === "/" ? "/" : `${absolute}/`;
        if (!entry.path.startsWith(childPrefix)) continue;
        const childName = entry.path.slice(childPrefix.length);
        if (childName.length === 0 || childName.includes("/")) continue;
        if (this.relativeOf(entry.path) === null) continue;
        const stat = this.toStat(entry);
        const prior = seenAtPage.get(stat.path);
        if (prior !== undefined && prior.page !== pageCount) {
          // 正常分页不会把同一个子项放进两页；跨页重复只能是服务器异常。
          // 同一页内重复保持旧行为，由控制对象／计划层各自的判重逻辑处理。
          throw new WebDavPaginationError(
            absolute,
            sameWebDavStat(prior.stat, stat)
              ? "duplicate-entry-across-pages"
              : "conflicting-duplicate-entry",
            stat.path,
          );
        }
        seenAtPage.set(stat.path, { page: pageCount, stat });
        out.push(stat);
      }
      if (!sawCollectionSelf) {
        throw new WebDavProtocolError(
          `WebDAV Depth-1 listing for ${absolute} did not include the collection self-entry; refusing to treat it as a complete listing`,
        );
      }

      // 硬上限是内存护栏：达到后不再跟随下一页，也不把已收集部分当完整。
      if (responseEntryCount >= WEBDAV_LIST_RESPONSE_HARD_CAP) break;

      const nextTargets = nextLinkTargets(webDavHeaderValue(result.response.headers, "link"));
      if (nextTargets.length === 0) break;
      if (new Set(nextTargets).size > 1) {
        throw new WebDavPaginationError(
          absolute,
          "invalid-next-link",
          "multiple different next links",
        );
      }
      pageUrl = this.resolveNextPageUrl(pageUrl, nextTargets[0], absolute);
    }

    const complete = responseEntryCount < WEBDAV_LIST_RESPONSE_HARD_CAP;
    this.roundListCalls += 1;
    this.roundMaxListPages = Math.max(this.roundMaxListPages, pageCount);
    return Object.assign(out, {
      complete,
      responseEntryCount,
      entryLimit: WEBDAV_LIST_RESPONSE_HARD_CAP,
      pageCount,
    });
  }

  /**
   * 读取文件内容；长度以 PROPFIND 为准并与 GET 字节数核对。
   *
   * `options.stat` lets a caller that just read the same path reuse that
   * stat instead of paying a second PROPFIND. Control-plane readers (protocol
   * slots, identity ledger) already stat before deciding to read, and a first
   * join reads them several times inside Nutstore's 600-request window.
   */
  async readFile(
    relativePath: string,
    options: {
      readonly stat?: WebDavResourceStat;
      readonly payloadActivity?: (active: boolean) => void;
    } = {},
  ): Promise<{ bytes: Uint8Array; stat: WebDavResourceStat }> {
    const absolute = this.resolve(relativePath);
    const stat = options.stat ?? await this.stat(relativePath);
    if (!stat) {
      throw webDavRemoteError({ status: 404, now: this.now() });
    }
    if (stat.kind !== "file") {
      throw webDavRemoteError({ status: 405, now: this.now() });
    }
    const response = await this.send("GET", absolute, {
      deadlineMs: this.transferDeadlineMs(stat.size ?? 0),
      payloadActivity: options.payloadActivity,
    });
    if (response.status === 404) {
      throw webDavRemoteError({ status: 404, headers: response.headers, now: this.now() });
    }
    if (!isWebDavSuccessStatus(response.status)) {
      this.throwFor(response);
    }
    const bytes = new Uint8Array(response.body);
    if (stat.size !== null && bytes.byteLength !== stat.size) {
      throw new WebDavReadbackMismatchError(absolute, stat.size, bytes.byteLength);
    }
    return { bytes, stat };
  }

  /**
   * 用刚结束的 Depth-1 列表条目代替一次独立 `stat` 读取文件。
   *
   * 省掉的是「列表已给出大小/ETag 之后又问一遍」的那次 PROPFIND。列表与
   * GET 之间仍可能被第三方改写，因此响应带 ETag 时必须与列表条目一致；
   * 大小不符或 ETag 变了抛 `WebDavListingStaleError`，调用方退回
   * `stat` + `readFile`，不能把新字节绑定到旧 ETag。服务器 GET 不回 ETag
   * 时保持与 `readFile(id, { stat })` 相同的「只有大小」证据。
   */
  async readFileFromListing(
    relativePath: string,
    listed: WebDavResourceStat,
  ): Promise<{ bytes: Uint8Array; stat: WebDavResourceStat }> {
    const absolute = this.resolve(relativePath);
    if (listed.kind !== "file") {
      throw webDavRemoteError({ status: 405, now: this.now() });
    }
    const response = await this.send("GET", absolute, {
      deadlineMs: this.transferDeadlineMs(listed.size ?? 0),
    });
    if (response.status === 404) {
      throw webDavRemoteError({ status: 404, headers: response.headers, now: this.now() });
    }
    if (!isWebDavSuccessStatus(response.status)) {
      this.throwFor(response);
    }
    const bytes = new Uint8Array(response.body);
    if (listed.size !== null && bytes.byteLength !== listed.size) {
      throw new WebDavListingStaleError(absolute);
    }
    const readETag = normalizeWebDavETag(responseHeader(response, "etag"));
    if (
      readETag !== null
      && listed.eTag !== null
      && readETag !== listed.eTag
    ) {
      throw new WebDavListingStaleError(absolute);
    }
    return { bytes, stat: listed };
  }

  /**
   * 单次 GET 同时拿到正文和强 ETag，省掉读控制对象前的独立 `stat`。
   *
   * 响应 ETag 就是这次表示的版本证明；服务器不回 ETag（或只回弱 ETag）时
   * 退回 `stat` + 长度核对，与 `readById` 原本的两请求证据一致。只用于小
   * 控制文件，调用方仍按字节上限校验。
   */
  async readFileWithObservedETag(
    relativePath: string,
  ): Promise<{ bytes: Uint8Array; stat: WebDavResourceStat }> {
    const absolute = this.resolve(relativePath);
    const response = await this.send("GET", absolute, {
      deadlineMs: this.deadlineMs,
    });
    if (response.status === 404) {
      throw webDavRemoteError({ status: 404, headers: response.headers, now: this.now() });
    }
    if (!isWebDavSuccessStatus(response.status)) {
      this.throwFor(response);
    }
    const bytes = new Uint8Array(response.body);
    const eTag = normalizeWebDavETag(responseHeader(response, "etag"));
    const relative = this.relativeOf(absolute);
    if (
      relative !== null
      && eTag !== null
      && !isWeakETag(eTag)
    ) {
      return {
        bytes,
        stat: {
          path: absolute,
          relativePath: relative,
          kind: "file",
          size: bytes.byteLength,
          eTag,
          weakETag: false,
          lastModified: responseHeader(response, "last-modified"),
        },
      };
    }
    const stat = await this.stat(relativePath);
    if (!stat) {
      throw webDavRemoteError({ status: 404, now: this.now() });
    }
    if (stat.kind !== "file") {
      throw webDavRemoteError({ status: 405, now: this.now() });
    }
    if (stat.size !== null && bytes.byteLength !== stat.size) {
      throw new WebDavReadbackMismatchError(absolute, stat.size, bytes.byteLength);
    }
    return { bytes, stat };
  }

  /**
   * 条件 GET：不先 stat，直接带 `If-None-Match` 读一个小控制文件。
   *
   * 304 只证明这个文件本身没变；调用方不能据此推断用户文件树或删除。
   * 服务器忽略条件头时返回 200 + 正文，调用方用正文摘要自行比较。ETag
   * 缺失时返回 null，由调用方 fail-closed。
   */
  async readFileConditional(
    relativePath: string,
    ifNoneMatch: string,
  ): Promise<WebDavConditionalReadResult> {
    const absolute = this.resolve(relativePath);
    const response = await this.send("GET", absolute, {
      headers: { "If-None-Match": ifNoneMatch },
      deadlineMs: this.deadlineMs,
    });
    if (response.status === 304) return { status: "not-modified" };
    if (response.status === 404) return { status: "missing" };
    if (!isWebDavSuccessStatus(response.status)) {
      this.throwFor(response);
    }
    return {
      status: "ok",
      bytes: new Uint8Array(response.body),
      eTag: normalizeWebDavETag(responseHeader(response, "etag")),
      lastModified: responseHeader(response, "last-modified"),
    };
  }

  /**
   * 按字节区间读取（桌面 W6 固定分块下载的底座）。
   *
   * - 请求发 `Range: bytes=<start>-<end>`（省略 end 即 `bytes=<start>-`）；
   *   `ifRangeETag` 非空时逐字发出 `If-Range`，强弱由调用方负责。
 * - 206：必须带可解析的 `Content-Range`（RFC 7233：缺失／空值／非法同样拒绝），
 *   其起点、覆盖长度（以及已知的总长）与 body 长度都必须与请求一致，否则抛
 *   `WebDavRangeMismatchError`；没有覆盖证据的 body 不能拼进续传前缀。
   * - 200：服务器忽略 Range 或 If-Range 不匹配，body 是整包；长度与已知
   *   stat.size 不符时抛 `WebDavReadbackMismatchError`。
   * - 416：按 `webDavRemoteError` 的 RangeNotSatisfiable 抛出，由调用方决定
   *   丢弃前缀还是回退整包。
   *
   * 现有 `readFile` 的行为与调用保持不变；本方法只新增能力。
   */
  async readFileRange(
    relativePath: string,
    range: WebDavByteRange,
    options: {
      readonly stat?: WebDavResourceStat;
      readonly payloadActivity?: (active: boolean) => void;
    } = {},
  ): Promise<WebDavRangeReadResult> {
    const absolute = this.resolve(relativePath);
    const stat = options.stat ?? await this.stat(relativePath);
    if (!stat) {
      throw webDavRemoteError({ status: 404, now: this.now() });
    }
    if (stat.kind !== "file") {
      throw webDavRemoteError({ status: 405, now: this.now() });
    }
    if (!Number.isFinite(range.start) || range.start < 0) {
      throw new RangeError(`WebDAV range start must be a non-negative number: ${range.start}`);
    }
    const start = Math.floor(range.start);
    let end: number | null = null;
    if (range.end !== undefined) {
      if (!Number.isFinite(range.end) || Math.floor(range.end) < start) {
        throw new RangeError(`WebDAV range end must be >= start: ${range.end}`);
      }
      end = Math.floor(range.end);
    }
    const headers: Record<string, string> = {
      Range: end === null ? `bytes=${start}-` : `bytes=${start}-${end}`,
    };
    const ifRangeETag = range.ifRangeETag?.trim() ?? "";
    if (ifRangeETag.length > 0) headers["If-Range"] = ifRangeETag;

    // 期望长度优先用请求区间；省略 end 时用已知的远端大小。两者都没有时
    // 只能信任服务器（调用方通常在分块路径里已经持有 stat.size）。
    const expectedLength = end !== null
      ? end - start + 1
      : stat.size !== null && stat.size > start
        ? stat.size - start
        : null;
    const response = await this.send("GET", absolute, {
      headers,
      deadlineMs: this.transferDeadlineMs(expectedLength ?? 0),
      payloadActivity: options.payloadActivity,
    });
    if (response.status === 404) {
      throw webDavRemoteError({ status: 404, headers: response.headers, now: this.now() });
    }
    if (response.status === 416) {
      throw webDavRemoteError({
        status: 416,
        headers: response.headers,
        bodyText: decodeBody(response.body),
        now: this.now(),
        });
    }
    if (response.status !== 200 && response.status !== 206) {
      this.throwFor(response);
    }
    const bytes = new Uint8Array(response.body);
    if (response.status === 200) {
      if (stat.size !== null && bytes.byteLength !== stat.size) {
        throw new WebDavReadbackMismatchError(absolute, stat.size, bytes.byteLength);
      }
      return { bytes, stat, status: 200, contentRange: null };
    }

    const rawContentRange = webDavHeaderValue(response.headers, "content-range");
    if (rawContentRange === undefined || rawContentRange.trim().length === 0) {
      // RFC 7233：206 必须带可解析的 Content-Range。缺少它就不知道这段 body
      // 对应哪个区间，不能当成前缀拼进续传 `.part`。
      throw new WebDavRangeMismatchError(
        absolute,
        "a valid bytes Content-Range",
        rawContentRange === undefined ? "missing Content-Range" : "empty Content-Range",
      );
    }
    const contentRange = parseWebDavContentRange(rawContentRange);
    if (contentRange === null) {
      throw new WebDavRangeMismatchError(
        absolute,
        "a valid bytes Content-Range",
        rawContentRange,
      );
    }
    if (contentRange.start !== start) {
      throw new WebDavRangeMismatchError(
        absolute,
        `Content-Range start ${start}`,
        `start ${contentRange.start}`,
      );
    }
    const covered = contentRange.end - contentRange.start + 1;
    if (expectedLength !== null && covered !== expectedLength) {
      throw new WebDavRangeMismatchError(
        absolute,
        `${expectedLength} bytes`,
        `${covered} bytes in Content-Range`,
      );
    }
    if (stat.size !== null && contentRange.total !== null && contentRange.total !== stat.size) {
      throw new WebDavRangeMismatchError(
        absolute,
        `total ${stat.size} bytes`,
        `total ${contentRange.total} bytes in Content-Range`,
      );
    }
    if (expectedLength !== null && bytes.byteLength !== expectedLength) {
      throw new WebDavRangeMismatchError(
        absolute,
        `${expectedLength} bytes`,
        `${bytes.byteLength} bytes`,
      );
    }
    return { bytes, stat, status: 206, contentRange };
  }

  /**
   * 安全新建文件。
   *
   * - 条件创建可用：直接 `If-None-Match: *`，目标已存在时 412/409；
   * - 否则必须同时具备服务端 MOVE 与「拒绝覆盖」证据：唯一临时名 PUT，
   *   再 MOVE 到目标；MOVE 的 412/409 表示目标已存在，临时文件保留可清理；
   * - 两者都没有：抛 `WebDavUnsafeCreateError`，绝不退回无条件 PUT。
   */
  async createFile(
    relativePath: string,
    bytes: Uint8Array,
    options: {
      readonly contentType?: string;
      readonly payloadActivity?: (active: boolean) => void;
      /** 轻量档：无安全原语时允许 best-effort PUT（用户数据路径显式开启）。 */
      readonly allowBestEffort?: boolean;
    } = {},
  ): Promise<WebDavWriteResult> {
    const absolute = this.resolve(relativePath);
    let capabilities = await this.requireCapabilities();
    if (!capabilities.conditionalCreate && !capabilities.serverSideMove) {
      const uncertain = this.capabilityIsUncertain("conditionalCreate")
        || this.capabilityIsUncertain("serverSideMove");
      if (uncertain) {
        await this.reprobeUncertainCapabilitiesOnce();
        capabilities = await this.requireCapabilities();
        if (
          !capabilities.conditionalCreate
          && !capabilities.serverSideMove
          && (this.capabilityIsUncertain("conditionalCreate")
            || this.capabilityIsUncertain("serverSideMove"))
        ) {
          throw this.capabilityInconclusiveError(
            this.capabilityIsUncertain("conditionalCreate")
              ? "conditionalCreate"
              : "serverSideMove",
          );
        }
      }
    }
    const slot = this.beginWrite();
    try {
      if (capabilities.conditionalCreate) {
        const response = await this.send("PUT", absolute, {
          headers: {
            "If-None-Match": "*",
            "Content-Type": options.contentType ?? "application/octet-stream",
          },
          body: toBuffer(bytes),
          deadlineMs: this.transferDeadlineMs(bytes.byteLength),
          payloadActivity: options.payloadActivity,
        });
        if (response.status === 412 || response.status === 409) {
          throw new WebDavTargetExistsError(absolute);
        }
        if (!isWebDavSuccessStatus(response.status)) {
          this.throwFor(response);
        }
        return {
          stat: await this.settleWriteStat(
            relativePath,
            bytes,
            response,
            slot,
            options.allowBestEffort === true,
          ),
          strategy: "conditional-put",
        };
      }
      if (capabilities.serverSideMove) {
        return {
          stat: await this.createViaMove(absolute, bytes, options, slot),
          strategy: "staged-move",
        };
      }
      if (options.allowBestEffort !== true) {
        throw new WebDavUnsafeCreateError(
          "WebDAV server supports neither conditional create nor a verified non-overwriting MOVE; refusing to create files",
        );
      }
      // 轻量档（DECISIONS 2026-12-26.04）：条件创建与服务端 MOVE 都没有
      // 证明时不再一票否决；目标不在计划里（新建场景），带 If-None-Match
      // best-effort 下发，服务器忽略该头时仍按普通 PUT 建新文件；极窄竞态
      // 下可能覆盖同时出现的目标，属拍板接受的代价。
      const response = await this.send("PUT", absolute, {
        headers: {
          "If-None-Match": "*",
          "Content-Type": options.contentType ?? "application/octet-stream",
        },
        body: toBuffer(bytes),
        deadlineMs: this.transferDeadlineMs(bytes.byteLength),
        payloadActivity: options.payloadActivity,
      });
      if (response.status === 412 || response.status === 409) {
        throw new WebDavTargetExistsError(absolute);
      }
      if (!isWebDavSuccessStatus(response.status)) {
        this.throwFor(response);
      }
      return {
        stat: await this.settleWriteStat(
          relativePath,
          bytes,
          response,
          slot,
          true,
        ),
        strategy: "best-effort-create",
      };
    } finally {
      slot.finish();
    }
  }

  /**
   * 条件更新：必须同时有 `conditionalUpdate` 能力和本次读到的 ETag。
   * 没有 If-Match 证据时拒绝写入，避免把「覆盖」伪装成「更新」。
   */
  async updateFile(
    relativePath: string,
    bytes: Uint8Array,
    ifMatch: string,
    options: {
      readonly contentType?: string;
      readonly payloadActivity?: (active: boolean) => void;
      /** 轻量档：无条件更新原语时允许 best-effort PUT（用户数据路径显式开启）。 */
      readonly allowBestEffort?: boolean;
    } = {},
  ): Promise<WebDavWriteResult> {
    let capabilities = await this.requireCapabilities();
    if (!capabilities.conditionalUpdate && this.capabilityIsUncertain("conditionalUpdate")) {
      await this.reprobeUncertainCapabilitiesOnce();
      capabilities = await this.requireCapabilities();
      if (!capabilities.conditionalUpdate && this.capabilityIsUncertain("conditionalUpdate")) {
        throw this.capabilityInconclusiveError("conditionalUpdate");
      }
    }
    // 请求侧同样规范化 ETag：旧版本持久化的无引号 base/anchor 或调用方直接
    // 传入的无引号值都要与服务器读回的带引号形式一致，不能只在响应侧统一。
    const normalizedIfMatch = normalizeWebDavETag(ifMatch) ?? "";
    if (
      normalizedIfMatch.length === 0
      && (capabilities.conditionalUpdate || options.allowBestEffort !== true)
    ) {
      throw new WebDavUnsafeUpdateError("WebDAV update requires a non-empty If-Match ETag");
    }
    if (!capabilities.conditionalUpdate && options.allowBestEffort !== true) {
      throw new WebDavUnsafeUpdateError(
        "WebDAV server does not honor If-Match; refusing an unconditional overwrite",
      );
    }
    const absolute = this.resolve(relativePath);
    if (!capabilities.conditionalUpdate) {
      // 轻量档（DECISIONS 2026-12-26.04）：条件更新未被证明也照做。调用方
      // （provider）已在写前把远端旧内容留底；这里发 best-effort 条件头或
      // 无条件下发，服务器假成功由 `writesLand` 判据在收尾时用 GET 证伪。
      const slot = this.beginWrite();
      try {
        const headers: Record<string, string> = {
          "Content-Type": options.contentType ?? "application/octet-stream",
        };
        if (normalizedIfMatch.length > 0 && !isWeakETag(normalizedIfMatch)) {
          if (this.protocolFacts?.updateStrategy === "webdav-if") {
            headers["If"] = buildWebDavIfHeader(normalizedIfMatch);
          } else {
            headers["If-Match"] = normalizedIfMatch;
          }
        }
        const response = await this.send("PUT", absolute, {
          headers,
          body: toBuffer(bytes),
          deadlineMs: this.transferDeadlineMs(bytes.byteLength),
          payloadActivity: options.payloadActivity,
        });
        if (response.status === 412 || response.status === 409) {
          throw new WebDavPreconditionFailedError(absolute);
        }
        if (!isWebDavSuccessStatus(response.status)) {
          this.throwFor(response);
        }
        return {
          stat: await this.settleWriteStat(
            relativePath,
            bytes,
            response,
            slot,
            true,
          ),
          strategy: "best-effort-update",
        };
      } finally {
        slot.finish();
      }
    }
    if (this.protocolFacts?.updateStrategy === "lock") {
      return await this.updateFileWithLock(
        absolute,
        relativePath,
        bytes,
        normalizedIfMatch,
        options,
      );
    }
    if (this.protocolFacts?.updateStrategy === "if-unmodified-since") {
      return await this.updateFileByLastModified(
        absolute,
        relativePath,
        bytes,
        normalizedIfMatch,
        options,
      );
    }
    const slot = this.beginWrite();
    try {
      const preconditionHeader: Record<string, string> =
        this.protocolFacts?.updateStrategy === "webdav-if"
          ? { "If": buildWebDavIfHeader(normalizedIfMatch) }
          : { "If-Match": normalizedIfMatch };
      const response = await this.send("PUT", absolute, {
        headers: {
          ...preconditionHeader,
          "Content-Type": options.contentType ?? "application/octet-stream",
        },
        body: toBuffer(bytes),
        deadlineMs: this.transferDeadlineMs(bytes.byteLength),
        payloadActivity: options.payloadActivity,
      });
      if (response.status === 412 || response.status === 409) {
        throw new WebDavPreconditionFailedError(absolute);
      }
      if (!isWebDavSuccessStatus(response.status)) {
        this.throwFor(response);
      }
      return {
        stat: await this.settleWriteStat(
          relativePath,
          bytes,
          response,
          slot,
          options.allowBestEffort === true,
        ),
        strategy: "conditional-update",
      };
    } finally {
      slot.finish();
    }
  }

  /**
   * WebDAV 独占写锁内的更新：LOCK → 复读确认仍是期望 ETag → 带锁令牌 PUT →
   * 回读 → UNLOCK。锁本身阻止别的写者进同一文件；ETag 复读保证取锁前没有
   * 新版本插入。UNLOCK 失败不能静默：没有主错误时把它抛给调用方，主错误
   * 存在时保留原错误并尽力释放锁。
   */
  private async updateFileWithLock(
    absolute: string,
    relativePath: string,
    bytes: Uint8Array,
    expectedETag: string,
    options: {
      readonly contentType?: string;
      readonly payloadActivity?: (active: boolean) => void;
      readonly allowBestEffort?: boolean;
    },
  ): Promise<WebDavWriteResult> {
    const lock = await this.send("LOCK", absolute, {
      headers: {
        "Content-Type": "application/xml; charset=utf-8",
        Depth: "0",
        Timeout: `Second-${WEBDAV_LOCK_TIMEOUT_SECONDS}`,
      },
      body: toArrayBuffer(WEBDAV_LOCK_INFO_BODY),
      deadlineMs: this.deadlineMs,
    });
    if (lock.status === 423) {
      throw new WebDavPreconditionFailedError(absolute, "WebDAV resource is locked");
    }
    if (!isWebDavSuccessStatus(lock.status)) {
      this.throwFor(lock);
    }
    const token = webDavLockTokenFromResponse(lock);
    if (token === null) {
      throw new WebDavPreconditionFailedError(
        absolute,
        "WebDAV LOCK did not return a Lock-Token",
      );
    }
    const releaseLock = async (): Promise<void> => {
      const unlock = await this.send("UNLOCK", absolute, {
        headers: { "Lock-Token": `<${token}>` },
        deadlineMs: this.deadlineMs,
      });
      if (!isWebDavSuccessStatus(unlock.status)) {
        this.throwFor(unlock);
      }
    };
    let result: WebDavWriteResult;
    try {
      const current = await this.stat(relativePath);
      if (
        !current
        || current.kind !== "file"
        || current.weakETag
        || current.eTag !== expectedETag
      ) {
        throw new WebDavPreconditionFailedError(absolute);
      }
      const slot = this.beginWrite();
      let readback: WebDavResourceStat;
      try {
        const response = await this.send("PUT", absolute, {
          headers: {
            "If": `(<${token}>)`,
            "Content-Type": options.contentType ?? "application/octet-stream",
          },
          body: toBuffer(bytes),
          deadlineMs: this.transferDeadlineMs(bytes.byteLength),
          payloadActivity: options.payloadActivity,
        });
        if (response.status === 412 || response.status === 409) {
          throw new WebDavPreconditionFailedError(absolute);
        }
        if (!isWebDavSuccessStatus(response.status)) {
          this.throwFor(response);
        }
        readback = await this.settleWriteStat(
          relativePath,
          bytes,
          response,
          slot,
          options.allowBestEffort === true,
        );
      } finally {
        slot.finish();
      }
      result = { stat: readback, strategy: "conditional-update" };
    } catch (error) {
      try {
        await releaseLock();
      } catch {
        // Keep the primary write error; the lock still expires server-side.
      }
      throw error;
    }
    await releaseLock();
    return result;
  }

  /**
   * `If-Unmodified-Since` 更新：HTTP-date 只有秒级精度，所以先把该版本所在的
   * 那一秒等过去并复读同一 ETag/Last-Modified，再用旧日期作服务端条件。
   * 之后的任何写入时间戳都严格晚于该日期，服务端应返回 412；复读期间版本
   * 已经变了则直接按条件失败处理，不发写请求。
   */
  private async updateFileByLastModified(
    absolute: string,
    relativePath: string,
    bytes: Uint8Array,
    expectedETag: string,
    options: {
      readonly contentType?: string;
      readonly payloadActivity?: (active: boolean) => void;
      readonly allowBestEffort?: boolean;
    },
  ): Promise<WebDavWriteResult> {
    const first = await this.stat(relativePath);
    if (!first || first.kind !== "file" || first.weakETag || first.eTag !== expectedETag) {
      throw new WebDavPreconditionFailedError(absolute);
    }
    const lastModified = first.lastModified;
    if (lastModified === null || lastModified.length === 0) {
      throw new WebDavUnsafeUpdateError(
        "WebDAV server did not provide Last-Modified for the date precondition",
      );
    }
    await new Promise<void>((resolve) =>
      compatSetTimeout(() => resolve(), WEBDAV_DATE_PRECONDITION_SETTLE_MS));
    const recheck = await this.stat(relativePath);
    if (
      !recheck
      || recheck.kind !== "file"
      || recheck.eTag !== expectedETag
      || recheck.lastModified !== lastModified
    ) {
      throw new WebDavPreconditionFailedError(
        absolute,
        "WebDAV last-modified precondition evidence changed before write",
      );
    }
    const slot = this.beginWrite();
    try {
      const response = await this.send("PUT", absolute, {
        headers: {
          "If-Unmodified-Since": lastModified,
          "Content-Type": options.contentType ?? "application/octet-stream",
        },
        body: toBuffer(bytes),
        deadlineMs: this.transferDeadlineMs(bytes.byteLength),
        payloadActivity: options.payloadActivity,
      });
      if (response.status === 412 || response.status === 409) {
        throw new WebDavPreconditionFailedError(absolute);
      }
      if (!isWebDavSuccessStatus(response.status)) {
        this.throwFor(response);
      }
      return {
        stat: await this.settleWriteStat(
          relativePath,
          bytes,
          response,
          slot,
          options.allowBestEffort === true,
        ),
        strategy: "conditional-update",
      };
    } finally {
      slot.finish();
    }
  }

  /**
   * 删除文件。`confirmed` 必须是调用方明确的人工确认；本层不把「有 ETag」
   * 当成原子条件删除的证据。
   *
   * - 有条件删除能力：必须带 If-Match，412 立即失败；
   * - 无该能力：先 PROPFIND 复核 ETag，再发无条件 DELETE；这是设计允许的
   *   降级路径，但仍是 check-then-delete，调用方必须已获得用户确认。复核
   *   比对 ETag 只有在协议事实 `etagTracksContent` 为 true（探针证明过 ETag
   *   随内容变化）时才成立；常量或未证明的 ETag 上，别的设备刚改过的新版本
   *   与陈旧引用同值，比对会放行删除——此时 fail-closed 拒绝，不发 DELETE。
   */
  async deleteFile(
    relativePath: string,
    options: {
      readonly ifMatch?: string | null;
      readonly confirmed: boolean;
      /** 轻量档：无原子删除能力时允许 best-effort DELETE（用户数据路径显式开启）。 */
      readonly allowBestEffort?: boolean;
    },
  ): Promise<void> {
    if (options.confirmed !== true) {
      throw new WebDavUnsafeDeleteError(
        "WebDAV deletion requires explicit user confirmation; refusing an implicit delete",
      );
    }
    if (this.capabilityIsUncertain("conditionalDelete")) {
      // Prefer the atomic path when the only reason for `false` was a
      // network gap. If it still cannot be proven, fall through to the
      // lightweight best-effort path below.
      await this.reprobeUncertainCapabilitiesOnce();
    }
    const capabilities = await this.requireCapabilities();
    const absolute = this.resolve(relativePath);
    const ifMatch = normalizeWebDavETag(options.ifMatch) ?? "";
    if (capabilities.conditionalDelete && this.protocolFacts?.deleteStrategy === "lock") {
      if (!ifMatch) {
        throw new WebDavUnsafeDeleteError(
          "WebDAV server supports conditional delete; a reviewed If-Match ETag is required",
        );
      }
      return await this.deleteFileWithLock(absolute, relativePath, ifMatch);
    }
    const headers: Record<string, string> = {};
    if (capabilities.conditionalDelete) {
      if (!ifMatch) {
        throw new WebDavUnsafeDeleteError(
          "WebDAV server supports conditional delete; a reviewed If-Match ETag is required",
        );
      }
      if (this.protocolFacts?.deleteStrategy === "webdav-if") {
        headers["If"] = buildWebDavIfHeader(ifMatch);
      } else {
        headers["If-Match"] = ifMatch;
      }
    } else if (options.allowBestEffort === true) {
      // 轻量档（DECISIONS 2026-12-26.04）：未证明条件删除也照删。调用方
      // （provider）已先下载远端旧内容留底；条件头 best-effort 下发，服务器
      // 忽略时仍是普通 DELETE，极窄竞态由拍板接受。
      if (ifMatch.length > 0 && !isWeakETag(ifMatch)) {
        if (this.protocolFacts?.deleteStrategy === "webdav-if") {
          headers["If"] = buildWebDavIfHeader(ifMatch);
        } else {
          headers["If-Match"] = ifMatch;
        }
      }
    } else if (ifMatch.length > 0) {
      // 控制面／严格路径保留原 check-then-delete 证据门：
      if (this.protocolFacts?.etagTracksContent !== true) {
        throw new WebDavUnsafeDeleteError(
          "WebDAV server's strong ETag is not proven to change with the content; refusing a check-then-delete whose version check would always match",
        );
      }
      const current = await this.stat(relativePath);
      if (!current) return;
      if (current.eTag !== ifMatch) {
        throw new WebDavPreconditionFailedError(absolute, "WebDAV ETag changed before delete");
      }
    }
    const response = await this.send("DELETE", absolute, { headers });
    if (response.status === 404) return;
    if (response.status === 412 || response.status === 409) {
      throw new WebDavPreconditionFailedError(absolute);
    }
    if (!isWebDavSuccessStatus(response.status)) {
      this.throwFor(response);
    }
  }

  /** LOCK → 复读期望 ETag → 带锁令牌 DELETE；删除成功后锁随资源消失。 */
  private async deleteFileWithLock(
    absolute: string,
    relativePath: string,
    expectedETag: string,
  ): Promise<void> {
    const lock = await this.send("LOCK", absolute, {
      headers: {
        "Content-Type": "application/xml; charset=utf-8",
        Depth: "0",
        Timeout: `Second-${WEBDAV_LOCK_TIMEOUT_SECONDS}`,
      },
      body: toArrayBuffer(WEBDAV_LOCK_INFO_BODY),
      deadlineMs: this.deadlineMs,
    });
    if (lock.status === 423) {
      throw new WebDavPreconditionFailedError(absolute, "WebDAV resource is locked");
    }
    if (!isWebDavSuccessStatus(lock.status)) this.throwFor(lock);
    const token = webDavLockTokenFromResponse(lock);
    if (token === null) {
      throw new WebDavPreconditionFailedError(absolute, "WebDAV LOCK did not return a Lock-Token");
    }
    let failure: Error | null = null;
    try {
      const current = await this.stat(relativePath);
      if (
        !current
        || current.kind !== "file"
        || current.weakETag
        || current.eTag !== expectedETag
      ) {
        throw new WebDavPreconditionFailedError(absolute);
      }
      const response = await this.send("DELETE", absolute, {
        headers: { "If": `(<${token}>)` },
      });
      if (response.status === 412 || response.status === 409) {
        throw new WebDavPreconditionFailedError(absolute);
      }
      if (response.status !== 404 && !isWebDavSuccessStatus(response.status)) {
        this.throwFor(response);
      }
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
    }
    try {
      const unlock = await this.send("UNLOCK", absolute, {
        headers: { "Lock-Token": `<${token}>` },
        deadlineMs: this.deadlineMs,
      });
      if (
        !isWebDavSuccessStatus(unlock.status)
        && unlock.status !== 404
        && unlock.status !== 409
      ) {
        this.throwFor(unlock);
      }
    } catch (unlockError) {
      if (failure === null) {
        throw unlockError instanceof Error ? unlockError : new Error(String(unlockError));
      }
    }
    if (failure !== null) throw failure;
  }

  /**
   * 服务端改名／移动；目标已存在时 412 或 409 均不覆盖。
   *
   * `ifMatch` 是调用方已复核的源 ETag，按本次探针证明的源条件原语发送：
   * `If-Match` 或 RFC 4918 `If`。`updateStrategy="lock"` 时只有 `lockMove=true`
   * 才能走 LOCK → 复读 ETag → 带令牌 MOVE → 解锁；`If-Unmodified-Since` 不授予
   * MOVE 源条件，遇到时在发请求前拒绝，不发未证明的 `If-Match`。412／409 先
   * 回查目标：目标存在按「拒绝覆盖」分类，目标不存在则按源条件失败分类——两者
   * 都是 fail-closed。
   *
   * `kind` 从源 `stat` 取（provider 的 `moveAt` 已传）；`lock` 策略下缺省时先做
   * 一次只读 `stat`。LOCK 移动只实测过文件级锁，集合没有源条件证据：集合在发
   * 任何 LOCK／MOVE 前 fail-closed，不能先发文件 LOCK 再因 `kind !== "file"`
   * 失败。现役路径身份文件夹移动由更高层 defer，本检查只守住 client 边界。
   */
  async moveFile(
    fromRelativePath: string,
    toRelativePath: string,
    options: {
      readonly ifMatch?: string | null;
      readonly kind?: WebDavResourceStat["kind"];
    } = {},
  ): Promise<WebDavResourceStat> {
    let capabilities = await this.requireCapabilities();
    if (!capabilities.serverSideMove && this.capabilityIsUncertain("serverSideMove")) {
      await this.reprobeUncertainCapabilitiesOnce();
      capabilities = await this.requireCapabilities();
      if (!capabilities.serverSideMove && this.capabilityIsUncertain("serverSideMove")) {
        throw this.capabilityInconclusiveError("serverSideMove");
      }
    }
    if (this.protocolFacts?.moveWorks !== true) {
      throw new Error(
        "WebDAV server has no verified working MOVE; refusing a move that could lose the source",
      );
    }
    const from = this.resolve(fromRelativePath);
    const to = this.resolve(toRelativePath);
    const headers: Record<string, string> = {
      Destination: buildWebDavUrl(this.baseUrl, to),
      Overwrite: "F",
    };
    const ifMatch = normalizeWebDavETag(options.ifMatch) ?? "";
    const strongIfMatch = ifMatch.length > 0 && !isWeakETag(ifMatch);
    const strategy = this.protocolFacts?.updateStrategy ?? "none";
    if (
      strongIfMatch
      && strategy === "lock"
      && this.protocolFacts?.lockMove === true
    ) {
      const kind = options.kind ?? (await this.stat(fromRelativePath))?.kind;
      if (kind !== "file") {
        throw new Error(
          "WebDAV LOCK move covers files only; refusing a collection or unknown-kind MOVE without a proven collection-level source precondition",
        );
      }
      return await this.moveFileWithLock(
        from,
        to,
        fromRelativePath,
        toRelativePath,
        ifMatch,
      );
    }
    // 轻量档（DECISIONS 2026-12-26.04）：源条件未证明（none／IUS／lockMove
    // 不成立）不再一票否决，改 best-effort MOVE：源条件头能发则发、不证明
    // 也发；目标先查（已存在即冲突，避免覆盖）；Overwrite: F 照发。
    if (strongIfMatch) {
      if (strategy === "webdav-if") {
        headers["If"] = buildWebDavIfHeader(ifMatch);
      } else if (strategy === "if-match" || strategy === "none" || strategy === "if-unmodified-since") {
        headers["If-Match"] = ifMatch;
      }
    }
    const needsTargetCheck = !capabilities.serverSideMove
      || strategy === "none"
      || strategy === "if-unmodified-since"
      || (strategy === "lock" && this.protocolFacts?.lockMove !== true)
      || !strongIfMatch;
    if (needsTargetCheck) {
      const target = await this.stat(toRelativePath);
      if (target) throw new WebDavTargetExistsError(to);
    }
    const response = await this.send("MOVE", from, { headers });
    await this.throwOnMoveFailure(response, from, to, toRelativePath);
    const stat = await this.stat(toRelativePath);
    if (!stat) {
      throw new WebDavReadbackMismatchError(to, 1, null);
    }
    return stat;
  }

  private async throwOnMoveFailure(
    response: WebDavHttpResponse,
    from: string,
    to: string,
    toRelativePath: string,
  ): Promise<void> {
    if (response.status === 412 || response.status === 409) {
      const currentTarget = await this.stat(toRelativePath);
      if (currentTarget) throw new WebDavTargetExistsError(to);
      if (response.status === 409) {
        throw new RemoteError(
          RemoteErrorType.Conflict,
          `WebDAV move conflict (destination parent missing or server rejected): ${to}`,
          409,
          null,
          "webdav-move-conflict",
        );
      }
      throw new WebDavPreconditionFailedError(from, "WebDAV move source precondition failed");
    }
    if (!isWebDavMoveSuccessStatus(response.status)) this.throwFor(response);
  }

  /** LOCK → 复读期望 ETag → 带锁令牌 MOVE；移动后优先在目标路径解锁。 */
  private async moveFileWithLock(
    from: string,
    to: string,
    fromRelativePath: string,
    toRelativePath: string,
    expectedETag: string,
  ): Promise<WebDavResourceStat> {
    const lock = await this.send("LOCK", from, {
      headers: {
        "Content-Type": "application/xml; charset=utf-8",
        Depth: "0",
        Timeout: `Second-${WEBDAV_LOCK_TIMEOUT_SECONDS}`,
      },
      body: toArrayBuffer(WEBDAV_LOCK_INFO_BODY),
      deadlineMs: this.deadlineMs,
    });
    if (lock.status === 423) {
      throw new WebDavPreconditionFailedError(from, "WebDAV resource is locked");
    }
    if (!isWebDavSuccessStatus(lock.status)) this.throwFor(lock);
    const token = webDavLockTokenFromResponse(lock);
    if (token === null) {
      throw new WebDavPreconditionFailedError(from, "WebDAV LOCK did not return a Lock-Token");
    }
    let failure: Error | null = null;
    let result: WebDavResourceStat | null = null;
    let moved = false;
    try {
      const current = await this.stat(fromRelativePath);
      if (
        !current
        || current.kind !== "file"
        || current.weakETag
        || current.eTag !== expectedETag
      ) {
        throw new WebDavPreconditionFailedError(from);
      }
      const response = await this.send("MOVE", from, {
        headers: {
          Destination: buildWebDavUrl(this.baseUrl, to),
          Overwrite: "F",
          "If": `(<${token}>)`,
        },
      });
      await this.throwOnMoveFailure(response, from, to, toRelativePath);
      // MOVE 已成功：源锁随资源移到目标。之后任何回读失败都必须优先解目标
      // 锁，否则目标会带着 600 秒锁阻断下一次写入；`moved` 必须在目标 stat
      // 之前置位。
      moved = true;
      result = await this.stat(toRelativePath);
      if (!result) throw new WebDavReadbackMismatchError(to, 1, null);
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
    }
    let unlockFailure: Error | null = null;
    const lockTokenHeader = { "Lock-Token": `<${token}>` };
    try {
      if (moved) {
        const targetUnlock = await this.send("UNLOCK", to, {
          headers: lockTokenHeader,
          deadlineMs: this.deadlineMs,
        });
        if (!isWebDavSuccessStatus(targetUnlock.status)) {
          const sourceUnlock = await this.send("UNLOCK", from, {
            headers: lockTokenHeader,
            deadlineMs: this.deadlineMs,
          });
          if (!isWebDavSuccessStatus(sourceUnlock.status)) {
            if (sourceUnlock.status !== 404 && sourceUnlock.status !== 409) {
              this.throwFor(sourceUnlock);
            }
            throw new Error(
              `WebDAV UNLOCK after MOVE failed: ${targetUnlock.status}/${sourceUnlock.status}`,
            );
          }
        }
      } else {
        const sourceUnlock = await this.send("UNLOCK", from, {
          headers: lockTokenHeader,
          deadlineMs: this.deadlineMs,
        });
        if (!isWebDavSuccessStatus(sourceUnlock.status)) {
          if (sourceUnlock.status !== 404 && sourceUnlock.status !== 409) {
            this.throwFor(sourceUnlock);
          }
          throw new Error(`WebDAV UNLOCK after MOVE failed: ${sourceUnlock.status}`);
        }
      }
    } catch (unlockError) {
      unlockFailure = unlockError instanceof Error ? unlockError : new Error(String(unlockError));
    }
    if (failure !== null) throw failure;
    if (unlockFailure !== null) throw unlockFailure;
    if (result === null) throw new WebDavReadbackMismatchError(to, 1, null);
    return result;
  }

  /** 创建集合；已存在（405 或 201）按成功处理，父级缺失按 Conflict 失败。 */
  async ensureCollection(relativePath: string): Promise<void> {
    const key = relativePath.replace(/^\/+|\/+$/g, "");
    if (this.ensuredCollections.has(key)) return;
    const absolute = this.resolve(relativePath);
    const response = await this.send("MKCOL", absolute);
    if (isWebDavCollectionExistsStatus(response.status)) {
      this.ensuredCollections.add(key);
      // A 201 only proves "newly created" when this server reports an existing
      // collection as 405 (`mkcolSingleLevel`). Servers that answer 201 for an
      // already-existing collection (`mkcol-existing-201`) make 201 ambiguous:
      // recording that as "created this session" would let
      // `cleanupStaleTemporaryFiles` skip listing `.easy-sync/tmp` and leave a
      // previous session's staged temp files behind. When in doubt we do not
      // claim creation and the cleanup lists the directory.
      if (
        response.status !== 405
        && this.protocolFacts?.mkcolSingleLevel === true
      ) {
        this.createdCollections.add(key);
      }
      return;
    }
    this.throwFor(response);
  }

  /** Staged-MOVE 的临时集合：同一会话只确认一次，缺失时按 404/409 自愈。 */
  private async ensureStagedMoveDirectories(): Promise<void> {
    if (this.stagedMoveDirectoriesReady) return;
    await this.ensureCollection(".easy-sync");
    await this.ensureCollection(".easy-sync/tmp");
    this.stagedMoveDirectoriesReady = true;
  }

  /**
   * 直接发 MKCOL 并返回原始状态码（0 表示传输失败）。
   * scope 标记初始化需要区分 201／405／403 来选择标准或回退形态。
   */
  async mkcol(relativePath: string): Promise<number> {
    const response = await this.send("MKCOL", this.resolve(relativePath));
    return response.status;
  }

  /**
   * 删除空集合；任何子项都会拒绝（不递归删除）。
   *
   * 用户数据删除必须带 `ifMatch`，并按本次证明的删除原语发条件头：
   * `If-Match`（`deleteStrategy="if-match"`）或 RFC 4918 `If`
   * （`deleteStrategy="webdav-if"`）。`conditionalDelete=true` 但没给可用 ETag
   * 时拒绝，绝不发无条件 DELETE。`deleteStrategy="lock"` 只证明过文件级 LOCK，
   * 没有集合级锁证据：集合删除 fail-closed，不发 LOCK／DELETE。
   * 没有 ETag 类条件删除能力且调用方省略 `ifMatch` 时，只用于控制面／测试
   * 清理：先确认集合为空再 DELETE（check-then-delete，设计允许的降级）。
   * 顶层集合可能被服务器禁止删除（坚果云的「sandbox」），此时如实抛错。
   */
  async deleteEmptyCollection(
    relativePath: string,
    options: { readonly confirmed: boolean; readonly ifMatch?: string | null },
  ): Promise<void> {
    if (options.confirmed !== true) {
      throw new WebDavUnsafeDeleteError(
        "WebDAV collection deletion requires explicit user confirmation",
      );
    }
    const children = await this.list(relativePath);
    if (!children.complete) {
      throw new WebDavUnsafeDeleteError(
        `WebDAV listing for ${relativePath} reached the ${children.entryLimit}-entry server limit and may be truncated; refusing to treat it as an empty collection`,
      );
    }
    if (children.length > 0) {
      throw new WebDavUnsafeDeleteError(
        `WebDAV collection is not empty: ${relativePath}`,
      );
    }
    if (this.capabilityIsUncertain("conditionalDelete")) {
      await this.reprobeUncertainCapabilitiesOnce();
    }
    const capabilities = await this.requireCapabilities();
    const headers: Record<string, string> = {};
    const ifMatch = normalizeWebDavETag(options.ifMatch) ?? "";
    if (capabilities.conditionalDelete) {
      if (ifMatch.length === 0) {
        throw new WebDavUnsafeDeleteError(
          "WebDAV server supports conditional delete; a reviewed collection ETag is required",
        );
      }
      if (this.protocolFacts?.deleteStrategy === "lock") {
        throw new WebDavUnsafeDeleteError(
          "WebDAV conditional delete is proven through file-level LOCK only; no collection-level lock evidence exists, refusing an unprotected collection DELETE",
        );
      }
      if (this.protocolFacts?.deleteStrategy === "webdav-if") {
        headers["If"] = buildWebDavIfHeader(ifMatch);
      } else {
        headers["If-Match"] = ifMatch;
      }
    } else if (ifMatch.length > 0) {
      if (this.protocolFacts?.etagTracksContent !== true) {
        throw new WebDavUnsafeDeleteError(
          "WebDAV server's strong ETag is not proven to change with the content; refusing a collection check-then-delete whose version check would always match",
        );
      }
      const current = await this.stat(relativePath);
      if (!current) return;
      if (current.eTag !== ifMatch) {
        throw new WebDavPreconditionFailedError(
          this.resolve(relativePath),
          "WebDAV collection ETag changed before delete",
        );
      }
    }
    const response = await this.send("DELETE", this.resolve(relativePath), {
      headers,
    });
    if (response.status === 404) return;
    if (response.status === 412 || response.status === 409) {
      throw new WebDavPreconditionFailedError(this.resolve(relativePath));
    }
    if (!isWebDavSuccessStatus(response.status)) {
      this.throwFor(response);
    }
    // The collection is gone; any later create in this round must re-ensure it.
    const key = relativePath.replace(/^\/+|\/+$/g, "");
    this.ensuredCollections.delete(key);
    this.createdCollections.delete(key);
    for (const ensured of [...this.ensuredCollections]) {
      if (ensured.startsWith(`${key}/`)) this.ensuredCollections.delete(ensured);
    }
  }

  /**
   * 清理 `.easy-sync/tmp` 下由本客户端命名且已过期的 staged-MOVE 临时文件。
   *
   * 边界：只检查 `.easy-sync/tmp` 的直接子文件；只接受
   * `create-<base36 时间>-<hex>`；名字里的时间或 `getlastmodified` 任一超过
   * 阈值才删除。集合、其他名字的文件、临时目录之外的路径一律不碰。目录不存在
   * （或不是集合）时 no-op。
   */
  async cleanupStaleTemporaryFiles(
    options: { readonly olderThanMs?: number } = {},
  ): Promise<WebDavTemporaryCleanupResult> {
    const directory = WEBDAV_TEMP_DIRECTORY;
    const olderThanMs = Number.isFinite(options.olderThanMs) && (options.olderThanMs ?? 0) > 0
      ? (options.olderThanMs as number)
      : WEBDAV_TEMP_FILE_MAX_AGE_MS;
    if (this.createdCollections.has(directory)) {
      // `createdCollections` only holds collections whose MKCOL 201/204 was
      // proven to mean "newly created" (strict MKCOL answers 405 when it already
      // exists), so this directory cannot hold a stale temp file from an earlier
      // run. Skip the listing.
      return {
        directory,
        directoryPresent: true,
        listingComplete: true,
        scanned: 0,
        deleted: [],
        failures: [],
      };
    }
    // The listing itself proves the directory exists and is a collection; a
    // separate stat only repeated the same question (same rule as the
    // protocol-directory observation).
    let listing: WebDavListResult;
    try {
      listing = await this.list(directory);
    } catch (error) {
      if (error instanceof RemoteError && error.statusCode === 404) {
        return {
          directory,
          directoryPresent: false,
          listingComplete: true,
          scanned: 0,
          deleted: [],
          failures: [],
        };
      }
      throw error;
    }
    const now = this.now().getTime();
    const prefix = `${directory}/`;
    const deleted: string[] = [];
    const failures: WebDavTemporaryCleanupFailure[] = [];
    let scanned = 0;
    for (const entry of listing) {
      if (entry.kind !== "file") continue;
      if (!entry.relativePath.startsWith(prefix)) continue;
      const name = entry.relativePath.slice(prefix.length);
      if (name.length === 0 || name.includes("/")) continue;
      if (!name.startsWith(WEBDAV_TEMP_FILE_PREFIX)) continue;
      const match = WEBDAV_TEMP_FILE_PATTERN.exec(name.slice(WEBDAV_TEMP_FILE_PREFIX.length));
      if (!match) continue;
      scanned += 1;
      const nameCreatedAt = Number.parseInt(match[1], 36);
      const lastModified = entry.lastModified === null ? Number.NaN : Date.parse(entry.lastModified);
      const staleByName = Number.isFinite(nameCreatedAt) && now - nameCreatedAt >= olderThanMs;
      const staleByMtime = Number.isFinite(lastModified) && now - lastModified >= olderThanMs;
      if (!staleByName && !staleByMtime) continue;
      try {
        await this.deleteFile(entry.relativePath, { confirmed: true, ifMatch: entry.eTag });
        deleted.push(entry.relativePath);
      } catch (error) {
        failures.push({ path: entry.relativePath, status: remoteStatusOf(error) });
      }
    }
    return {
      directory,
      directoryPresent: true,
      listingComplete: listing.complete,
      scanned,
      deleted,
      failures,
    };
  }

  private async createViaMove(
    absolute: string,
    bytes: Uint8Array,
    options: {
      readonly contentType?: string;
      readonly payloadActivity?: (active: boolean) => void;
    },
    slot: WebDavWriteSlot,
  ): Promise<WebDavResourceStat> {
    await this.ensureStagedMoveDirectories();
    const temp = this.resolve(`.easy-sync/tmp/create-${randomSuffix()}`);
    const putTemp = () => this.send("PUT", temp, {
      headers: { "Content-Type": options.contentType ?? "application/octet-stream" },
      body: toBuffer(bytes),
      deadlineMs: this.transferDeadlineMs(bytes.byteLength),
      payloadActivity: options.payloadActivity,
    });
    let put = await putTemp();
    if (put.status === 404 || put.status === 409) {
      // The temp collections were removed out-of-band (another client cleaned
      // `.easy-sync/tmp`, or the control directory was reset). Recreate once
      // and retry; a second failure is a real conflict.
      this.stagedMoveDirectoriesReady = false;
      this.ensuredCollections.clear();
      await this.ensureStagedMoveDirectories();
      put = await putTemp();
    }
    if (!isWebDavSuccessStatus(put.status)) {
      this.throwFor(put);
    }
    try {
      const move = await this.send("MOVE", temp, {
        headers: {
          Destination: buildWebDavUrl(this.baseUrl, absolute),
          Overwrite: "F",
        },
      });
      if (move.status === 412 || move.status === 409) {
        throw new WebDavTargetExistsError(absolute);
      }
      if (!isWebDavMoveSuccessStatus(move.status)) {
        this.throwFor(move);
      }
    } catch (error) {
      await this.deleteQuietly(temp);
      throw error;
    }
    const relative = this.relativeOf(absolute);
    if (relative === null) {
      throw new WebDavReadbackMismatchError(absolute, bytes.byteLength, null);
    }
    return await this.readback(relative, bytes, slot);
  }

  /**
   * Begin a write and count it as "still transferring" until it reaches its
   * post-write readback. Concurrent writes of one upload wave can then share
   * one parent Depth-1 listing instead of issuing one Depth-0 PROPFIND per
   * file; a lone write keeps the old per-path stat.
   */
  private beginWrite(): WebDavWriteSlot {
    this.transferringWrites += 1;
    let settled = false;
    const leave = (flush: boolean): void => {
      if (settled) return;
      settled = true;
      this.transferringWrites = Math.max(0, this.transferringWrites - 1);
      if (flush && this.transferringWrites === 0) {
        void this.flushPendingReadbacks();
      }
    };
    return {
      enterReadback: () => leave(false),
      finish: () => leave(true),
    };
  }

  /**
   * 轻量档写收尾：优先用 PUT 响应自带的 ETag／Last-Modified 构造返回 stat，
   * 不再逐文件发 PROPFIND 回读；只有服务器不返回 ETag、或探针未证明
   * `writesLand`（可能 2xx 假成功）时才补读。
   */
  private async settleWriteStat(
    relativePath: string,
    bytes: Uint8Array,
    response: WebDavHttpResponse,
    slot: WebDavWriteSlot,
    useResponseFastPath: boolean,
  ): Promise<WebDavResourceStat> {
    const proofRequired = this.trustedWriteProofPending;
    if (this.protocolFacts?.writesLand !== true || proofRequired) {
      let verified: WebDavResourceStat | null;
      try {
        verified = await this.verifyWrittenBytes(relativePath, bytes);
      } catch (error) {
        if (proofRequired && error instanceof WebDavReadbackMismatchError) {
          this.invalidateTrustedProfile("write-readback-mismatch");
          await this.reprobeAfterTrustedInvalidation();
        }
        throw error;
      }
      if (proofRequired) this.trustedWriteProofPending = false;
      if (verified !== null) return verified;
      return await this.readback(relativePath, bytes, slot);
    }
    if (useResponseFastPath) {
      const fromResponse = this.writeStatFromResponse(relativePath, bytes, response);
      if (fromResponse !== null) return fromResponse;
    }
    return await this.readback(relativePath, bytes, slot);
  }

  /**
   * 信任画像的“写落盘”在运行期被回读证伪：本实例立即退回逐写读回（不再
   * 走响应快路径），并通知装配层把磁盘画像标 stale，下一次引导完整重探。
   */
  private invalidateTrustedProfile(reason: string): void {
    if (!this.trustedCacheActive && !this.trustedWriteProofPending) return;
    this.trustedCacheActive = false;
    this.trustedWriteProofPending = false;
    if (this.protocolFacts) {
      this.protocolFacts = { ...this.protocolFacts, writesLand: false };
    }
    this.onCapabilityProfileInvalidated?.(reason);
  }

  /** 反证后只重探一次当前事实；失败保持 fail-closed，不改写原错误。 */
  private async reprobeAfterTrustedInvalidation(): Promise<void> {
    this.writeReprobeUsed = true;
    try {
      await this.probe();
    } catch {
      // 写入错误已经要交给上层；重探失败只让本轮剩余写继续走读回校验。
    }
  }

  private writeStatFromResponse(
    relativePath: string,
    bytes: Uint8Array,
    response: WebDavHttpResponse,
  ): WebDavResourceStat | null {
    const eTag = normalizeWebDavETag(webDavHeaderValue(response.headers, "etag"));
    if (eTag === null) return null;
    const lastModified = webDavHeaderValue(response.headers, "last-modified")?.trim();
    return {
      path: this.resolve(relativePath),
      relativePath: relativePath.replace(/^\/+/, ""),
      kind: "file",
      size: bytes.byteLength,
      eTag,
      weakETag: isWeakETag(eTag),
      lastModified: lastModified && lastModified.length > 0
        ? lastModified
        : this.now().toISOString(),
    };
  }

  private async verifyWrittenBytes(
    relativePath: string,
    bytes: Uint8Array,
  ): Promise<WebDavResourceStat | null> {
    const absolute = this.resolve(relativePath);
    const response = await this.send("GET", absolute, {
      deadlineMs: this.transferDeadlineMs(bytes.byteLength),
    });
    if (!isWebDavSuccessStatus(response.status)) {
      this.throwFor(response);
    }
    const got = new Uint8Array(response.body);
    if (got.byteLength !== bytes.byteLength) {
      throw new WebDavReadbackMismatchError(absolute, bytes.byteLength, got.byteLength);
    }
    for (let index = 0; index < got.byteLength; index++) {
      if (got[index] !== bytes[index]) {
        throw new WebDavReadbackMismatchError(absolute, bytes.byteLength, got.byteLength);
      }
    }
    return this.writeStatFromResponse(relativePath, bytes, response);
  }

  /**
   * 危险动作（覆盖／删除）前取远端旧内容用于本机留底（DECISIONS
   * 2026-12-26.04）。只发一次 GET；响应带 ETag 且与调用方复核值不同则按
   * 条件失败处理，避免在已知变更上继续。404 返回 null（远端已不在）。
   */
  async downloadForSafetyBackup(
    relativePath: string,
    expectedETag?: string | null,
  ): Promise<{ bytes: Uint8Array; eTag: string | null; size: number | null } | null> {
    const absolute = this.resolve(relativePath);
    const response = await this.send("GET", absolute, {});
    if (response.status === 404) return null;
    if (!isWebDavSuccessStatus(response.status)) {
      this.throwFor(response);
    }
    const eTag = normalizeWebDavETag(webDavHeaderValue(response.headers, "etag"));
    const expected = normalizeWebDavETag(expectedETag) ?? "";
    if (expected.length > 0 && eTag !== null && eTag !== expected) {
      throw new WebDavPreconditionFailedError(
        relativePath,
        "WebDAV resource changed before the destructive operation",
      );
    }
    const bytes = new Uint8Array(response.body);
    return { bytes, eTag, size: bytes.byteLength };
  }

  /**
   * Post-write readback.
   *
   * A single write (or two) keeps the original per-file `PROPFIND Depth 0`.
   * When at least three writes are in flight in one wave, the readbacks are
   * grouped by parent and settled by one `Depth 1` listing. The listing
   * returns the same server-side metadata the per-file stat would; a missing
   * path, an incomplete listing, or a failed listing falls back to the
   * per-file stat. The size gate is unchanged.
   *
   * Safety boundary: this changes *when* the same server stat is read, not
   * what proves the upload. A batched readback can observe a third-party
   * write that lands between our MOVE and the listing; the per-file readback
   * has the same window, just smaller. The wait is therefore bounded, and a
   * missing entry is re-read individually rather than inferred.
   */
  private async readback(
    relativePath: string,
    bytes: Uint8Array,
    slot: WebDavWriteSlot,
  ): Promise<WebDavResourceStat> {
    slot.enterReadback();
    const normalized = relativePath.replace(/^\/+/, "");
    const parent = readbackParent(normalized);
    const pending = this.pendingReadbacks.get(parent);
    const shouldBatch = this.transferringWrites > 0
      || (pending !== undefined && pending.length > 0);
    if (!shouldBatch) {
      return await this.readbackStat(normalized, bytes);
    }
    return await new Promise<WebDavResourceStat>((resolve, reject) => {
      const entries = pending ?? [];
      entries.push({ relativePath: normalized, bytes, resolve, reject });
      this.pendingReadbacks.set(parent, entries);
      if (entries.length >= WEBDAV_READBACK_BATCH_MIN_PATHS
        || this.transferringWrites === 0) {
        void this.flushPendingReadbacks();
      } else {
        this.scheduleReadbackFlush();
      }
    });
  }

  private async readbackStat(
    relativePath: string,
    bytes: Uint8Array,
  ): Promise<WebDavResourceStat> {
    const stat = await this.stat(relativePath);
    if (!stat) {
      throw new WebDavReadbackMismatchError(this.resolve(relativePath), bytes.byteLength, null);
    }
    if (stat.size !== null && stat.size !== bytes.byteLength) {
      throw new WebDavReadbackMismatchError(this.resolve(relativePath), bytes.byteLength, stat.size);
    }
    return stat;
  }

  private scheduleReadbackFlush(): void {
    if (this.readbackFlushTimer !== null) return;
    this.readbackFlushTimer = compatSetTimeout(() => {
      this.readbackFlushTimer = null;
      void this.flushPendingReadbacks();
    }, WEBDAV_READBACK_BATCH_MAX_WAIT_MS);
  }

  private async flushPendingReadbacks(): Promise<void> {
    if (this.readbackFlush !== null) return this.readbackFlush;
    if (this.readbackFlushTimer !== null) {
      compatClearTimeout(this.readbackFlushTimer);
      this.readbackFlushTimer = null;
    }
    const groups = [...this.pendingReadbacks];
    this.pendingReadbacks.clear();
    if (groups.length === 0) return;
    const flushing = (async () => {
      await Promise.all(groups.map(async ([parent, entries]) => {
        if (entries.length === 0) return;
        if (entries.length < WEBDAV_READBACK_LISTING_MIN_PATHS) {
          await Promise.all(entries.map((entry) =>
            this.resolveReadbackWithStat(entry)));
          return;
        }
        try {
          const settleFrom = (
            listing: WebDavResourceStat[],
          ): PendingWebDavReadback[] => {
            const byPath = new Map(
              listing.map((entry) => [entry.relativePath, entry]),
            );
            const missing: PendingWebDavReadback[] = [];
            for (const entry of entries) {
              const stat = byPath.get(entry.relativePath);
              if (!stat) {
                missing.push(entry);
                continue;
              }
              this.settleReadback(entry, stat);
            }
            return missing;
          };
          const first = await this.list(parent);
          if (!first.complete) throw new Error("readback listing incomplete");
          let missing = settleFrom(first);
          if (missing.length > 0) {
            // Some gateways make a MOVE visible a moment after answering it.
            // One short re-list is cheaper than one PROPFIND per missing file
            // (Nutstore serialises writes; 12 wave files measured 35 PROPFIND
            // on the 2026-12-03 live run). A still-missing entry keeps the
            // per-file stat fallback below.
            await new Promise<void>((resolve) =>
              compatSetTimeout(resolve, WEBDAV_READBACK_BATCH_RETRY_MS));
            try {
              const retry = await this.list(parent);
              if (retry.complete) missing = settleFrom(retry);
            } catch {
              // Keep the first listing's missing set; the stat fallback wins.
            }
          }
          await Promise.all(missing.map((entry) =>
            this.resolveReadbackWithStat(entry)));
        } catch {
          await Promise.all(entries.map((entry) =>
            this.resolveReadbackWithStat(entry)));
        }
      }));
    })();
    this.readbackFlush = flushing;
    try {
      await flushing;
    } finally {
      if (this.readbackFlush === flushing) this.readbackFlush = null;
      if (this.pendingReadbacks.size > 0) void this.flushPendingReadbacks();
    }
  }

  private async resolveReadbackWithStat(entry: PendingWebDavReadback): Promise<void> {
    try {
      entry.resolve(await this.readbackStat(entry.relativePath, entry.bytes));
    } catch (error) {
      entry.reject(error);
    }
  }

  private settleReadback(
    entry: PendingWebDavReadback,
    stat: WebDavResourceStat,
  ): void {
    if (stat.kind !== "file"
      || (stat.size !== null && stat.size !== entry.bytes.byteLength)) {
      entry.reject(new WebDavReadbackMismatchError(
        this.resolve(entry.relativePath),
        entry.bytes.byteLength,
        stat.size,
      ));
      return;
    }
    entry.resolve(stat);
  }

  private async deleteQuietly(absolutePath: string): Promise<void> {
    try {
      await this.send("DELETE", absolutePath);
    } catch {
      // 临时文件清理是尽力而为；残留由下一轮 `.easy-sync/tmp` 清扫处理。
    }
  }

  private async requireCapabilities(): Promise<Readonly<ProviderCapabilities>> {
    if (this.cachedCapabilities) return this.cachedCapabilities;
    const result = await this.probe();
    return result.capabilities;
  }

  /**
   * Re-probe when the last probe could not prove a bit the write depends on.
   *
   * `cachedCapabilities` keeps the fail-closed `false`; this only decides
   * whether that `false` is a server answer or a network gap. At most one
   * re-probe per round: a link that is still down must not make every file
   * pay a full probe. A still-uncertain bit then fails as a retryable
   * network error, never as "the server does not support it".
   */
  private async reprobeUncertainCapabilitiesOnce(): Promise<void> {
    if (this.writeReprobeUsed) return;
    this.writeReprobeUsed = true;
    await this.probe();
  }

  private capabilityIsUncertain(key: WebDavProbedCapability): boolean {
    return this.cachedUncertainCapabilities.has(key);
  }

  private capabilityInconclusiveError(key: WebDavProbedCapability): RemoteError {
    return new RemoteError(
      RemoteErrorType.NetworkError,
      `WebDAV capability "${key}" could not be verified because the network did not answer; retry later`,
      0,
      null,
      "webdav-capability-inconclusive",
    );
  }

  private async propfind(
    absolutePath: string,
    depth: "0" | "1",
  ): Promise<{ response: WebDavHttpResponse; entries: WebDavMultiStatusEntry[] }> {
    return await this.propfindAt(buildWebDavUrl(this.baseUrl, absolutePath), depth);
  }

  private async propfindAt(
    url: string,
    depth: "0" | "1",
  ): Promise<{ response: WebDavHttpResponse; entries: WebDavMultiStatusEntry[] }> {
    const response = await this.sendUrl("PROPFIND", url, {
      headers: {
        Depth: depth,
        "Content-Type": "application/xml; charset=utf-8",
      },
      body: toArrayBuffer(WEBDAV_PROPFIND_BODY),
    });
    if (response.status !== 207) {
      return { response, entries: [] };
    }
    const text = decodeBody(response.body);
    return {
      response,
      entries: parseWebDavMultiStatus(text, this.baseUrl),
    };
  }

  /**
   * 大文件传输的 soft deadline。`requestUrl` 不能真正中断，deadline 只是
   * 客户端停止等待的兜底；按 256 KiB/s 的保守下限加 30 秒余量，避免 64/100
   * MiB 在默认 30 秒处被误判为网络失败。实测 32–64 MiB 约 1.1–1.7 MiB/s。
   */
  private transferDeadlineMs(bytes: number): number {
    if (!Number.isFinite(bytes) || bytes <= 0) return this.deadlineMs;
    const transferMs = Math.ceil(
      (bytes / WEBDAV_MIN_TRANSFER_BYTES_PER_SECOND) * 1000,
    );
    return Math.max(this.deadlineMs, transferMs + 30_000);
  }

  private async send(
    method: string,
    absolutePath: string,
    options: {
      readonly headers?: Readonly<Record<string, string>>;
      readonly body?: ArrayBuffer;
      readonly deadlineMs?: number;
      readonly payloadActivity?: (active: boolean) => void;
    } = {},
  ): Promise<WebDavHttpResponse> {
    return await this.sendUrl(method, buildWebDavUrl(this.baseUrl, absolutePath), options);
  }

  private async sendUrl(
    method: string,
    url: string,
    options: {
      readonly headers?: Readonly<Record<string, string>>;
      readonly body?: ArrayBuffer;
      readonly deadlineMs?: number;
      readonly payloadActivity?: (active: boolean) => void;
    } = {},
  ): Promise<WebDavHttpResponse> {
    const attempts = webDavRequestAttempts(method);
    for (let attempt = 0; ; attempt++) {
      // The payload window covers only the real GET/PUT dispatch. Backoff
      // between transient attempts (and the caller's MKCOL/session/readback
      // waits) stays outside the busy clock.
      let response: WebDavHttpResponse;
      options.payloadActivity?.(true);
      try {
        response = await this.sendUrlOnce(method, url, options);
      } finally {
        options.payloadActivity?.(false);
      }
      if (attempt + 1 >= attempts) {
        this.noteRoundStatus(response);
        return response;
      }
      if (!isWebDavTransientStatus(response.status)) {
        this.noteRoundStatus(response);
        return response;
      }
      const delayMs = webDavRequestRetryDelayMs(
        {
          status: response.status,
          headers: response.headers,
          bodyText: decodeBody(response.body),
            },
        attempt,
        this.now(),
      );
      if (delayMs === null) {
        this.noteRoundStatus(response);
        return response;
      }
      this.roundRetries += 1;
      await new Promise<void>((resolve) =>
        compatSetTimeout(() => resolve(), delayMs));
    }
  }

  private async sendUrlOnce(
    method: string,
    url: string,
    options: {
      readonly headers?: Readonly<Record<string, string>>;
      readonly body?: ArrayBuffer;
      readonly deadlineMs?: number;
    },
  ): Promise<WebDavHttpResponse> {
    try {
      return await this.transport({
        method,
        url,
        headers: { Authorization: this.authorization, ...options.headers },
        body: options.body,
        deadlineMs: options.deadlineMs ?? this.deadlineMs,
      });
    } catch {
      return { status: 0, headers: {}, body: new ArrayBuffer(0) };
    }
  }

  private throwFor(response: WebDavHttpResponse): never {
    throw webDavRemoteError({
      status: response.status,
      headers: response.headers,
      bodyText: decodeBody(response.body),
      now: this.now(),
    });
  }

  private resolve(relativePath: string): string {
    const relative = normalizeWebDavPath(relativePath === "" ? "/" : relativePath);
    return relative === "/" ? this.rootPath : joinWebDavPath(this.rootPath, relative);
  }

  private relativeOf(absolutePath: string): string | null {
    if (absolutePath === this.rootPath) return "";
    if (this.rootPath === "/") {
      return absolutePath === "/" ? "" : absolutePath.replace(/^\//, "");
    }
    const prefix = `${this.rootPath}/`;
    return absolutePath.startsWith(prefix) ? absolutePath.slice(prefix.length) : null;
  }

  /**
   * 校验服务器给的 next 链接：必须仍是同一个 HTTPS origin、同一个集合路径，
   * 不能带凭据或 fragment。query 由服务器决定（坚果云是 `?mk=…`），不猜格式。
   */
  private resolveNextPageUrl(
    currentUrl: string,
    target: string,
    expectedPath: string,
  ): string {
    let url: URL;
    try {
      url = new URL(target, currentUrl);
    } catch {
      throw new WebDavPaginationError(expectedPath, "invalid-next-link", target);
    }
    if (url.protocol !== "https:" || url.origin !== this.baseUrl) {
      throw new WebDavPaginationError(expectedPath, "next-link-outside-collection", target);
    }
    if (url.username.length > 0 || url.password.length > 0 || url.hash.length > 0) {
      throw new WebDavPaginationError(expectedPath, "invalid-next-link", target);
    }
    let decoded: string;
    try {
      decoded = normalizeWebDavPath(decodeWebDavPathname(url.pathname));
    } catch {
      throw new WebDavPaginationError(expectedPath, "invalid-next-link", target);
    }
    if (decoded !== expectedPath) {
      throw new WebDavPaginationError(expectedPath, "next-link-outside-collection", target);
    }
    return url.href;
  }

  /**
   * 把 PROPFIND multistatus 条目转成内部 stat；集合/文件类型与长度由客户端
   * 统一归一化，调用方不直接读 XML 字段。
   */
  private toStat(entry: WebDavMultiStatusEntry): WebDavResourceStat {
    return {
      path: entry.path,
      relativePath: this.relativeOf(entry.path) ?? "",
      kind: entry.isCollection ? "collection" : "file",
      size: entry.contentLength,
      eTag: normalizeWebDavETag(entry.eTag),
      weakETag: entry.eTag !== null && isWeakETag(entry.eTag),
      lastModified: entry.lastModified,
    };
  }
}

/** 大小写不敏感地取一个响应头；多个同名头由宿主用逗号合并。 */
function webDavHeaderValue(
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}

/**
 * 解析 `Link` 头里的 `rel="next"` 目标（RFC 8288）。
 * 只收集 next；同头里的 prev/last 等不关心。
 */
function nextLinkTargets(header: string | undefined): string[] {
  if (!header) return [];
  const targets: string[] = [];
  const linkPattern = /<([^>]*)>([^,]*)/g;
  let match: RegExpExecArray | null;
  while ((match = linkPattern.exec(header)) !== null) {
    const params = match[2] ?? "";
    const relMatch = /(?:^|;)\s*rel\s*=\s*(?:"([^"]*)"|([^;\s,]+))/i.exec(params);
    const relations = (relMatch?.[1] ?? relMatch?.[2] ?? "")
      .toLowerCase()
      .split(/\s+/)
      .filter((relation) => relation.length > 0);
    if (relations.includes("next")) targets.push(match[1]);
  }
  return targets;
}

/** 同一路径跨页出现时，只有全部事实一致才允许去重。 */
function sameWebDavStat(left: WebDavResourceStat, right: WebDavResourceStat): boolean {
  return left.path === right.path
    && left.relativePath === right.relativePath
    && left.kind === right.kind
    && left.size === right.size
    && left.eTag === right.eTag
    && left.weakETag === right.weakETag
    && left.lastModified === right.lastModified;
}

/** `Content-Range: bytes <start>-<end>/<total|*>`；不可解析时返回 null。 */
function parseWebDavContentRange(raw: string): WebDavContentRange | null {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(raw.trim());
  if (!match) return null;
  const start = Number.parseInt(match[1], 10);
  const end = Number.parseInt(match[2], 10);
  const total = match[3] === "*" ? null : Number.parseInt(match[3], 10);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null;
  if (total !== null && (!Number.isSafeInteger(total) || total <= end)) return null;
  return { start, end, total };
}

/** 中性 RemoteError → HTTP 状态；安全前置失败按 0 记录。 */
function remoteStatusOf(error: unknown): number {
  if (error instanceof RemoteError && Number.isFinite(error.statusCode)) {
    return error.statusCode;
  }
  return 0;
}

/**
 * Client-level retry depth by method.
 *
 * GET/HEAD get one extra attempt: their bodies can be large and a timeout is
 * already expensive. Listings and small mutations get two extra attempts, the
 * same shape the upload loop proved on OpenList's instant 423 lock (a listing
 * cut by two transient answers would otherwise fail a whole folder).
 * PUT is deliberately single-shot here: `WebDavProvider.uploadFile` retries
 * the whole conditional attempt and adjudicates a lost response by reading
 * the remote; a second layer would multiply attempts and blur that
 * adjudication. Control-plane PUTs (scope marker, identity ledger) keep the
 * single attempt for the same reason: their callers own the retry semantics.
 */
function webDavRequestAttempts(method: string): number {
  switch (method.toUpperCase()) {
    case "PROPFIND":
    case "DELETE":
    case "MOVE":
    case "MKCOL":
      return 3;
    case "GET":
    case "HEAD":
      return 2;
    default:
      return 1;
  }
}

function decodeBody(body: ArrayBuffer): string {
  try {
    return new TextDecoder("utf-8").decode(new Uint8Array(body));
  } catch {
    return "";
  }
}

function toArrayBuffer(text: string): ArrayBuffer {
  return toBuffer(new TextEncoder().encode(text));
}

function toBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function randomSuffix(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return `${Date.now().toString(36)}-${hex}`;
}
