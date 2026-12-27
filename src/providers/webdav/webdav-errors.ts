/**
 * WebDAV 响应 → 中性错误分类（W1 后续切片）。
 *
 * 分类表逐行对应设计 §13.2；本模块只做分类与重试延迟决策，不发请求、
 * 不决定用户可见文案。`RemoteErrorType` 沿用 B3 的 12 类词汇，额外状态码
 * 信息放在 `statusCode` 与 `graphCode`（中性含义：provider 稳定错误码）。
 *
 * 两个原则：
 * - 只有 2xx 是成功；207 只属于 PROPFIND，由调用方判断。
 * - 423 与 409 都按 Conflict 分类，但保留不同 code，便于上层提示「被锁」
 *   而不是「父集合缺失」。423 的重试指令是 `backoff`：它是服务器的临时
 *   操作锁（OpenList 在 0s 内返回 `webdav: locked`），不是内容分歧。
 */
import { RemoteError, RemoteErrorType } from "../../remote/errors";
import { parseRetryAfterValue } from "../../retry-after";

type WebDavRetryDirective = "none" | "backoff" | "respect-retry-after";

interface WebDavErrorClassification {
  readonly type: RemoteErrorType;
  /** 稳定错误码；不把响应体 HTML 当错误码。 */
  readonly code: string;
  readonly status: number;
  readonly retry: WebDavRetryDirective;
  readonly retryAfterSeconds: number | null;
  /** 开发向消息；用户可见文案由上层按 type／code 生成。 */
  readonly message: string;
}

interface WebDavErrorResponseInput {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly bodyText?: string;
  readonly now?: Date;
}

/** 2xx 成功；WebDAV 的 207 只在 PROPFIND 语境下由调用方接受。 */
export function isWebDavSuccessStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

/** MOVE 的成功码是 201／204（设计 §13.2）；200 不算。 */
export function isWebDavMoveSuccessStatus(status: number): boolean {
  return status === 201 || status === 204;
}

/** MKCOL 的「已存在」兼容形态：严格服务器 405，部分服务器回 201。 */
export function isWebDavCollectionExistsStatus(status: number): boolean {
  return status === 201 || status === 204 || status === 405;
}

/** 坚果云等 WebDAV 服务的临时封禁体：状态仍是 503，但语义是限流。 */
const BLOCKED_TEMPORARILY_BODY_PATTERN =
  /BlockedTemporarily|Too many requests are received recently/i;

/**
 * 503 限流体通常不带 `Retry-After`。坚果云免费版是 600 次/30 分钟，
 * 这里用 30 分钟作为保守冷却；有 `Retry-After` 时仍以响应头为准。
 */
const BLOCKED_TEMPORARILY_DEFAULT_RETRY_AFTER_SECONDS = 30 * 60;

function isBlockedTemporarilyResponse(
  status: number,
  bodyText: string | undefined,
): boolean {
  return status === 503
    && typeof bodyText === "string"
    && BLOCKED_TEMPORARILY_BODY_PATTERN.test(bodyText);
}

/** 分类一个 HTTP 状态；0 表示传输层失败／超时。 */
export function classifyWebDavResponse(
  input: WebDavErrorResponseInput,
): WebDavErrorClassification {
  const status = Number.isFinite(input.status) ? input.status : 0;
  const blockedTemporarily = isBlockedTemporarilyResponse(status, input.bodyText);
  const code = blockedTemporarily
    ? "webdav-blocked-temporarily"
    : webDavErrorCode(status);
  const parsedRetryAfter = parseWebDavRetryAfter(
    headerValue(input.headers, "retry-after"),
    input.now ?? new Date(),
  );
  const retryAfterSeconds = blockedTemporarily && parsedRetryAfter === null
    ? BLOCKED_TEMPORARILY_DEFAULT_RETRY_AFTER_SECONDS
    : parsedRetryAfter;
  const mapped = blockedTemporarily ? RemoteErrorType.RateLimited : statusType(status);
  const retry = mapped === RemoteErrorType.RateLimited
    ? "respect-retry-after"
    : status === 0 || status === 408 || status === 423 || status >= 500
      ? "backoff"
      : "none";
  return {
    type: mapped,
    code,
    status,
    retry,
    retryAfterSeconds,
    message: `WebDAV request failed with HTTP ${status}${code.length > 0 ? ` (${code})` : ""}`,
  };
}

/** 把分类结果折成中性 `RemoteError`，供引擎既有错误路由消费。 */
export function webDavRemoteError(input: WebDavErrorResponseInput): RemoteError {
  const classification = classifyWebDavResponse(input);
  return new RemoteError(
    classification.type,
    classification.message,
    classification.status,
    classification.retryAfterSeconds,
    classification.code,
  );
}

/** `Retry-After` 支持秒数与 HTTP 日期两种形态；无效值返回 null。 */
export function parseWebDavRetryAfter(value: string | null | undefined, now: Date): number | null {
  const parsed = parseRetryAfterValue(value, {
    seconds: "digits",
    httpDate: true,
  });
  if (parsed === null) return null;
  if (parsed.kind === "seconds") {
    return Number.isFinite(parsed.seconds) ? parsed.seconds : null;
  }
  const seconds = Math.ceil((parsed.atMs - now.getTime()) / 1000);
  return seconds > 0 ? seconds : 0;
}

/**
 * Bounded in-round retry schedule for one upload write attempt.
 *
 * Field evidence (2026-11-28, OpenList + Quark behind a flaky Cloudflare
 * quick tunnel): a 3.3 MB PUT was cut mid-body (502 at the tunnel), small
 * notes hit OpenList's `object not found` 500 pre-check quirk, and MKCOLs
 * returned `423 webdav: locked` within 0s. None of those write attempts was
 * retried, so every one of them cost a file its round. Two extra attempts
 * with a short backoff clear the operation lock and the single dropped
 * connection without inflating a round whose link is genuinely down.
 */
const WEBDAV_UPLOAD_RETRY_DELAYS_MS = [400, 1_200] as const;

/**
 * A server-supplied `Retry-After` is authoritative, but an upload must not
 * hold one file's slot for minutes: the engine's upload pool already pauses
 * the whole direction for rate limits, so this cap only guards a stray
 * `Retry-After` attached to a plain 5xx.
 */
const WEBDAV_UPLOAD_RETRY_AFTER_CAP_MS = 30_000;

/** 507 (quota) and 501 (unsupported method) are permanent for this write. */
function isRetryableWebDavUploadStatus(status: number): boolean {
  if (status === 0 || status === 408 || status === 423) return true;
  return status >= 500 && status !== 501 && status !== 507;
}

/**
 * Statuses whose final answer still says "the server did not apply this
 * request, or never answered":
 *
 * - 0/408: transport failure or timeout — no response to trust;
 * - 423: the server's temporary operation lock (`webdav: locked`), rejected
 *   before touching the resource;
 * - 429: rate limited, request not executed;
 * - 5xx except 501 (method not implemented) and 507 (quota): server-side
 *   failure. A 5xx can arrive after a write landed, so callers that retry a
 *   mutation must still treat the retry's answer as a new fact, never as a
 *   replacement for the first attempt's outcome.
 *
 * The capability probe uses this to tell "the server said no" apart from
 * "the network did not answer": only the former is evidence for a `false`
 * capability bit.
 */
export function isWebDavTransientStatus(status: number): boolean {
  if (status === 0 || status === 408 || status === 423 || status === 429) {
    return true;
  }
  return status >= 500 && status !== 501 && status !== 507;
}

/**
 * Bounded inline retry schedule for client requests other than uploads.
 *
 * Field evidence (2026-11-28): the same tunnel that cut a 3.3 MB PUT also
 * answered ordinary reads/MKCOLs with 502/530, and OpenList returned 423
 * `webdav: locked` for MKCOL. Those requests had no retry at all, so one
 * dropped packet failed a whole folder listing or mutation. Uploads keep
 * their own whole-attempt loop (`webDavUploadRetryDelayMs`); this schedule
 * covers reads, listings, deletes, moves and MKCOL.
 */
const WEBDAV_REQUEST_RETRY_DELAYS_MS = [400, 1_200] as const;

/**
 * A server-supplied wait is honored inline only when it is short. Longer
 * waits belong to the engine's rate-limit path, which pauses the whole
 * direction and reports `Retry-After`; holding one request for minutes would
 * stall a round without telling the user why.
 */
const WEBDAV_REQUEST_RETRY_AFTER_CAP_SECONDS = 5;

/**
 * Delay before retrying one idempotent client request, or null when the
 * response is a definitive answer.
 *
 * `attempt` is zero-based: `[0]` = first retry, `[1]` = second retry.
 */
export function webDavRequestRetryDelayMs(
  input: WebDavErrorResponseInput,
  attempt: number,
  now: Date,
): number | null {
  const scheduleDelayMs = WEBDAV_REQUEST_RETRY_DELAYS_MS[attempt];
  if (scheduleDelayMs === undefined) return null;
  if (!isWebDavTransientStatus(input.status)) return null;
  const classification = classifyWebDavResponse({ ...input, now });
  if (classification.retry === "respect-retry-after") {
    const seconds = classification.retryAfterSeconds;
    // No directive (429/509 without Retry-After) is the engine's rate-limit
    // signal, not a request-level blip: let the whole direction pause/halve
    // instead of spending this request's retry budget.
    if (seconds === null) return null;
    if (seconds > WEBDAV_REQUEST_RETRY_AFTER_CAP_SECONDS) return null;
    return Math.max(scheduleDelayMs, seconds * 1_000);
  }
  return scheduleDelayMs;
}

/**
 * Delay before retrying a failed upload write, or null when this failure is
 * permanent for the round.
 *
 * Retried: transport failure/timeout (0/408), the transient operation lock
 * (423), and plain 5xx (500/502/503/530/…). Never retried: 401/403/404/405/
 * 409/412/416 (permission, path, precondition and method faults), 501/507,
 * and rate limits — 429/509 and Nutstore's BlockedTemporarily response must
 * reach the engine's upload pool, which pauses the whole direction for
 * `Retry-After` and halves concurrency instead of burning one file's slot.
 */
export function webDavUploadRetryDelayMs(
  error: unknown,
  attempt: number,
): number | null {
  if (!(error instanceof RemoteError)) return null;
  const status = error.statusCode;
  if (
    error.type === RemoteErrorType.RateLimited
    || error.type === RemoteErrorType.InsufficientStorage
    || !isRetryableWebDavUploadStatus(status)
  ) return null;
  const scheduleDelayMs = WEBDAV_UPLOAD_RETRY_DELAYS_MS[attempt];
  if (scheduleDelayMs === undefined) return null;
  const retryAfterMs = error.retryAfterSeconds !== null
    && Number.isFinite(error.retryAfterSeconds)
    && error.retryAfterSeconds > 0
    ? error.retryAfterSeconds * 1_000
    : 0;
  return Math.min(
    Math.max(scheduleDelayMs, retryAfterMs),
    WEBDAV_UPLOAD_RETRY_AFTER_CAP_MS,
  );
}

/**
 * Upload-boundary classification of an exhausted 423.
 *
 * The client keeps `423 -> Conflict/locked` for delete and move (a locked
 * target is a real conflict there), but an upload write is a conditional,
 * repeatable PUT: once the bounded retry budget is spent the lock is a
 * transient server condition, not content divergence. Reporting it as a
 * Conflict would route the upload into the engine's race recovery, which
 * re-sends an *unconditional* PUT — exactly the step that turned the field
 * incident's lock into data-risking retries. ServerError is retryable, so the
 * failed intent is resolved read-only and the next round re-plans.
 */
export function webDavUploadExhaustedError(error: unknown): unknown {
  if (!(error instanceof RemoteError) || error.statusCode !== 423) return error;
  return new RemoteError(
    RemoteErrorType.ServerError,
    `${error.message} — upload lock did not clear within the retry budget`,
    error.statusCode,
    error.retryAfterSeconds,
    "webdav-upload-locked",
  );
}

function statusType(status: number): RemoteErrorType {
  switch (status) {
    case 401:
      return RemoteErrorType.AuthExpired;
    case 403:
      return RemoteErrorType.Forbidden;
    case 404:
      return RemoteErrorType.NotFound;
    case 405:
      // 方法不允许＝服务器能力缺陷，不做普通失败重试。
      return RemoteErrorType.Unknown;
    case 409:
      return RemoteErrorType.Conflict;
    case 412:
      return RemoteErrorType.PreconditionFailed;
    case 416:
      return RemoteErrorType.RangeNotSatisfiable;
    case 423:
      return RemoteErrorType.Conflict;
    case 429:
    case 509:
      // 509 Bandwidth Limit Exceeded is a quota/rate limit, not a plain 5xx:
      // the engine's upload pool pauses the direction for Retry-After and
      // halves concurrency instead of retrying the same file three times.
      return RemoteErrorType.RateLimited;
    case 507:
      return RemoteErrorType.InsufficientStorage;
    case 0:
    case 408:
      return RemoteErrorType.NetworkError;
    default:
      return status >= 500 ? RemoteErrorType.ServerError : RemoteErrorType.Unknown;
  }
}

function webDavErrorCode(status: number): string {
  switch (status) {
    case 401:
      return "authentication-required";
    case 405:
      return "method-not-allowed";
    case 413:
      // The server refused this body size (RFC 9110). It is a permanent
      // answer for this file; a smaller file or a different server may work.
      return "webdav-payload-too-large";
    case 423:
      return "locked";
    case 509:
      return "bandwidth-limit";
    default:
      return status === 0 ? "network-error" : `http-${status}`;
  }
}

function headerValue(
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
): string | null {
  if (!headers) return null;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return null;
}
