/**
 * Shared streaming-download guards for every CDN body reader (fetch sites
 * and the Node-https multi-range streams alike). Moved verbatim from
 * client.ts on 2026-09-14 so the multi-range downloader can reuse the exact
 * stall/slow semantics without a client.ts import cycle.
 *
 * 2026-12-21 source-health: the response-level guards that used to live in
 * client.ts now sit beside them, still verbatim and pure: `browserFetch`
 * (active-window fetch), `withTimeout`/`withAbortableTimeout` (request
 * deadlines), `readContentAsObject` (GET /content 401 -> object-level
 * Unauthorized), `contentRangeStart` / `discardResponseBody` and
 * `fetchStreamedResumeResponse` (streamed 206 resume proof: a visible
 * wrong-start 206 is discarded and re-fetched from byte 0; a hidden
 * Content-Range keeps the old 206 + length contract).
 *
 * The zero-progress watchdog guards both the response-header wait and each
 * body read: firing aborts the linked signal (releasing the underlying
 * connection) and rejects the guarded promise with a retryable stall error;
 * the total budget and user cancel keep working through the outer signal
 * link. The slow-connection gate evaluates the achieved rate over
 * non-overlapping windows at each body chunk; aborts the attempt (retryable
 * via the stalled marker) while the reconnect budget lasts, then accepts
 * the current connection for the rest of the download. A judged-slow window
 * is still kept when the file can finish inside the download's remaining
 * budget (2026-11-10) — the gate abandons only connections that cannot
 * deliver the file before the deadline. */

import {
  compatClearTimeout,
  compatSetTimeout,
  describeError,
  isAbortError,
  isRecord,
  TimeoutHandle,
} from "../obsidian-compat";
import { OneDriveError, OneDriveErrorType, SyntheticRequestTimeoutError } from "./types";

/** Zero-progress watchdog for streaming downloads (60 s, user-decided
 *  2026-09-14). 2026-09-13 real failure: four stalled downloads burned their
 *  full 300–450 s budgets with zero bytes. The watchdog aborts an attempt
 *  when neither response headers nor body bytes arrive for this long, so the
 *  waterfall retries on a fresh connection while budget remains. Reopen at a
 *  larger window if real links show legitimate >60 s stalls being killed. */
const DOWNLOAD_STALL_WATCHDOG_MS = 60_000;
/** Slow-connection gate (user-decided 2026-09-14; decision function replaced
 *  2026-09-15 by the evidence-driven design — 2026-09-15 research, docs/temp/
 *  20260915-2310). The 2026-09-15 iPhone evidence showed the absolute 512 KiB/s
 *  line self-destructs on genuinely slow links: every large file burned its
 *  full reconnect budget (3×15–30s plus metadata round trips) on connections
 *  that never improved, because ANY rate below the line aborted. The predicate
 *  is now relative: a window is slow only when it is both under the ceiling
 *  and dramatically below what this link recently proved (p75 × k), with a
 *  completion-imminence exemption so a nearly finished file is never
 *  abandoned. The window length, reconnect budget, accept semantics and error
 *  shape are unchanged from the 2026-09-14 design. Desktop ten-connection
 *  sample (84 KiB/s – 1.3 MiB/s) still hunts the tail: collapsed connections
 *  stay far below 0.45 × p75 and are abandoned; mid-rate ones are accepted
 *  earlier than before. Reopen at a different factor if real links show legit
 *  rates being killed (or stalls being kept). */
const DOWNLOAD_SLOW_RATE_BYTES_PER_SECOND = 512 * 1024;
export const DOWNLOAD_SLOW_RATE_WINDOW_MS = 15_000;
export const DOWNLOAD_SLOW_ABORT_LIMIT = 3;
/** Relative-judgment factor: a window is slow when rate < factor × baseline.
 *  2026-09-15 reconnect outcomes (105→90→106, ratios ~0.86 must NOT abort)
 *  and genuine collapses (148→44→5, ratios ~0.3 must abort) sit an order of
 *  magnitude apart; 0.45 separates them with margin either way. */
const DOWNLOAD_SLOW_RELATIVE_FACTOR = 0.45;
/** Reconnect cost estimate for the completion-imminence exemption: the next
 *  tier's metadata round trip observed at 2–20s on real slow links, taken at
 *  the conservative (high) end so the exemption prefers keeping connections. */
const DOWNLOAD_SLOW_RECONNECT_COST_MS = 10_000;
/** Baseline ring size: the last completed window rates this link produced.
 *  p75 tolerates up to 2 of 8 outlier bursts; per-round lifetime keeps a
 *  stale baseline from outliving the network it described. */
const DOWNLOAD_SLOW_BASELINE_SAMPLES = 8;

export interface SlowLinkEvidence {
  record(rateBytesPerSecond: number): void;
  /** p75 of the previously recorded window rates; null before the first
   *  sample (the judging window is excluded — self-comparison is degenerate). */
  baseline(): number | null;
}

export function createSlowLinkEvidence(): SlowLinkEvidence {
  const samples: number[] = [];
  return {
    record(rateBytesPerSecond: number): void {
      samples.push(rateBytesPerSecond);
      if (samples.length > DOWNLOAD_SLOW_BASELINE_SAMPLES) samples.shift();
    },
    baseline(): number | null {
      if (samples.length === 0) return null;
      const sorted = [...samples].sort((a, b) => a - b);
      const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.75) - 1);
      return sorted[index];
    },
  };
}

interface SlowConnectionGateOptions {
  /** Shared per-round link evidence; without it the gate falls back to the
   *  legacy absolute-threshold rule (every window is judged against the
   *  absolute line instead of the link's own baseline). */
  evidence?: SlowLinkEvidence;
  /** Expected total transfer size; enables the completion-imminence
   *  exemption when known. Multi-stream windows pass their window size. */
  totalSize?: number;
  /** Remaining time of the download's own waterfall deadline. A connection
   *  whose measured rate still finishes the file inside that window is never
   *  abandoned: a reconnect discards the received prefix, pays a fresh
   *  metadata round trip, and the fallback tiers are usually slower than the
   *  CDN (2026-11-10 iOS 3.6 MiB replay: 80 KiB/s steady, aborted at ~1.2 MiB
   *  by the cold absolute rule, then 15–21 KiB/s on /content until the
   *  deadline — the file could never finish). Omitted by callers with no
   *  per-file budget (multi-stream windows), which keep the old judgment. */
  budgetLeftMs?: () => number;
}

export interface DownloadStallWatchdog {
  signal: AbortSignal;
  readonly slowGate?: SlowConnectionGate;
  guard<T>(pending: Promise<T>): Promise<T>;
  dispose(): void;
}

export interface SlowConnectionGate {
  beginAttempt(): void;
  evaluate(totalBytes: number): void;
}

export function createSlowConnectionGate(
  label: string,
  options: SlowConnectionGateOptions = {},
): SlowConnectionGate {
  let windowStart: number | null = null;
  let windowBytes = 0;
  let aborts = 0;
  let accepted = false;
  let priorAbortRateBytesPerSecond: number | null = null;
  return {
    beginAttempt(): void {
      windowStart = null;
      windowBytes = 0;
    },
    evaluate(totalBytes: number): void {
      if (accepted) return;
      const now = Date.now();
      if (windowStart === null) {
        windowStart = now;
        windowBytes = totalBytes;
        return;
      }
      const elapsedMs = now - windowStart;
      if (elapsedMs < DOWNLOAD_SLOW_RATE_WINDOW_MS) return;
      const rateBytesPerSecond = (totalBytes - windowBytes) / (elapsedMs / 1000);
      windowStart = now;
      windowBytes = totalBytes;
      // Judge against prior evidence only: the judging window must not be
      // compared with itself. Cold start (no sample yet) is an absolute-only
      // judgment, which is exactly what the budget exemption may rescue.
      const baseline = options.evidence?.baseline() ?? null;
      options.evidence?.record(rateBytesPerSecond);
      // A collapse against the link's own evidence is a real signal (the
      // 2026-09-14/15 samples: 148→44→5 KiB/s must abort even mid-budget);
      // only an absolute-only judgment can be rescued by the budget exemption
      // below. Comparable windows were already accepted by `isSlow`.
      const relativeCollapse = baseline !== null
        && rateBytesPerSecond < DOWNLOAD_SLOW_RELATIVE_FACTOR * baseline;
      const isSlow = rateBytesPerSecond < DOWNLOAD_SLOW_RATE_BYTES_PER_SECOND
        && (baseline === null || relativeCollapse);
      if (!isSlow) return;
      if (
        !relativeCollapse
        && finishesWithinBudget(
          options.totalSize,
          totalBytes,
          rateBytesPerSecond,
          options.budgetLeftMs?.(),
        )
      ) return;
      if (isCompletionImminent(options.totalSize, totalBytes, rateBytesPerSecond)) return;
      if (aborts >= DOWNLOAD_SLOW_ABORT_LIMIT) {
        accepted = true;
        return;
      }
      aborts++;
      const priorRateBytesPerSecond = priorAbortRateBytesPerSecond;
      priorAbortRateBytesPerSecond = rateBytesPerSecond;
      throw Object.assign(
        new OneDriveError(
          OneDriveErrorType.NetworkError,
          `Download too slow — ${Math.round(rateBytesPerSecond / 1024)} KiB/s sustained ${Math.round(elapsedMs / 1000)}s (reconnect ${aborts}/${DOWNLOAD_SLOW_ABORT_LIMIT}): ${label}`,
        ),
        {
          stalled: true,
          // Phase-1 telemetry (2026-09-15 乙路): before/after pairing across
          // consecutive aborts, consumed by downloadErrorData diagnostics.
          slowGateRateKiBps: Math.round(rateBytesPerSecond / 1024),
          ...(priorRateBytesPerSecond !== null
            ? { slowGatePriorRateKiBps: Math.round(priorRateBytesPerSecond / 1024) }
            : {}),
        },
      );
    },
  };
}

/** Completion-imminence exemption: never abandon a connection whose remaining
 *  transfer finishes sooner than a reconnect would cost (metadata round trip
 *  plus re-downloading the bytes a restart discards, assuming the next
 *  connection is no faster than the current one — conservative). Disabled
 *  while the size is unknown. Revisit the dropped-bytes term if range resume
 *  (甲路, 20260915-2310) stops restarts from discarding bytes. */
function isCompletionImminent(
  totalSize: number | undefined,
  receivedBytes: number,
  rateBytesPerSecond: number,
): boolean {
  if (!totalSize || totalSize <= 0 || rateBytesPerSecond <= 0) return false;
  const remainingMs = ((totalSize - receivedBytes) / rateBytesPerSecond) * 1000;
  const reconnectCostMs = DOWNLOAD_SLOW_RECONNECT_COST_MS
    + (receivedBytes / rateBytesPerSecond) * 1000;
  return remainingMs <= reconnectCostMs;
}

/** Budget exemption (2026-11-10): the broader form of completion-imminence.
 *  Whatever the rate looks like against the absolute ceiling, a connection
 *  that can still deliver the whole file inside this download's remaining
 *  budget is the round's best bet — aborting it trades a certain (if slow)
 *  success for a restart that discards every landed byte and a fallback
 *  channel measured slower than the one being abandoned. It deliberately does
 *  NOT rescue a window that collapsed relative to the link's own evidence
 *  (`relativeCollapse` in the caller): a decaying connection is what the
 *  reconnect budget exists for. Disabled while size or budget is unknown. */
function finishesWithinBudget(
  totalSize: number | undefined,
  receivedBytes: number,
  rateBytesPerSecond: number,
  budgetLeftMs: number | undefined,
): boolean {
  if (!totalSize || totalSize <= 0 || rateBytesPerSecond <= 0) return false;
  if (budgetLeftMs === undefined || !Number.isFinite(budgetLeftMs)) return false;
  const remainingMs = ((totalSize - receivedBytes) / rateBytesPerSecond) * 1000;
  return remainingMs <= Math.max(0, budgetLeftMs);
}

export function createDownloadStallWatchdog(
  outerSignal: AbortSignal | null | undefined,
  label: string,
  slowGate?: SlowConnectionGate,
): DownloadStallWatchdog {
  const controller = new AbortController();
  const onOuterAbort = (): void => controller.abort();
  if (outerSignal) {
    if (outerSignal.aborted) controller.abort();
    else outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }
  slowGate?.beginAttempt();
  let timer: TimeoutHandle | null = null;
  let rejectCurrent: ((error: Error) => void) | null = null;
  return {
    signal: controller.signal,
    slowGate,
    guard<T>(pending: Promise<T>): Promise<T> {
      if (timer !== null) compatClearTimeout(timer);
      const gate = new Promise<never>((_, reject) => { rejectCurrent = reject; });
      timer = compatSetTimeout(() => {
        timer = null;
        // Reject the gate BEFORE aborting: abort settles the guarded promise
        // with an AbortError synchronously, and the race must observe the
        // stall error first or the failure looks like a user cancel.
        rejectCurrent?.(Object.assign(
          new OneDriveError(
            OneDriveErrorType.NetworkError,
            `Download stalled — no progress for ${DOWNLOAD_STALL_WATCHDOG_MS} ms: ${label}`,
          ),
          { stalled: true },
        ));
        controller.abort();
      }, DOWNLOAD_STALL_WATCHDOG_MS);
      return Promise.race([pending, gate]).finally(() => {
        if (timer !== null) {
          compatClearTimeout(timer);
          timer = null;
        }
      });
    },
    dispose(): void {
      if (timer !== null) {
        compatClearTimeout(timer);
        timer = null;
      }
      rejectCurrent = null;
      outerSignal?.removeEventListener("abort", onOuterAbort);
    },
  };
}

/** 刀 2 错误路由类型化：请求超时分类器从 client.ts 迁入（2026-11-01，路由
 *  面改判别码后只认类型化超时），与 requestErrorMessage 同域——超时包装与
 *  标记位路由的规则负责点集中在这里，client 与多流下载器共用。 */
export function isRequestTimeoutError(error: unknown): boolean {
  return error instanceof SyntheticRequestTimeoutError;
}

/** Wrap an uncancellable request timeout into a typed NetworkError, carrying
 *  the deadline milliseconds in `OneDriveError.requestTimeoutMs` so downstream
 *  routing reads the marker instead of matching message text. */
export function rethrowUncancellableRequestTimeout(error: unknown): void {
  if (isRequestTimeoutError(error)) {
    const requestTimeoutMs = error instanceof SyntheticRequestTimeoutError
      ? error.timeoutMs
      : null;
    throw new OneDriveError(
      OneDriveErrorType.NetworkError,
      requestErrorMessage(error),
      0,
      null,
      null,
      null,
      requestTimeoutMs,
    );
  }
}

export function isUncancellableRequestTimeout(error: unknown): boolean {
  return error instanceof SyntheticRequestTimeoutError
    || (error instanceof OneDriveError && error.requestTimeoutMs !== null);
}

export function requestErrorMessage(rawError: unknown): string {
  const message = describeError(rawError);
  return message.replace(/https?:\/\/\S+/g, "[redacted-url]");
}

// ---- Moved verbatim from client.ts (2026-12-21 source-health) ----
/**
 * Fetch one streamed download, validating a resumed 206 before its body is
 * stitched onto an on-disk prefix.
 *
 * The buffered sibling (`downloadUrlFetch`) already refuses a 206 whose visible
 * `Content-Range` starts anywhere but the requested offset. Streaming used to
 * accept any 206 while a prefix existed: a broken endpoint that answers a
 * Range request with `bytes 0-…/total` and only the remaining byte count would
 * be appended after the prefix, yielding a same-size corrupt file that a
 * hash-less OneDrive plan cannot detect. A visible wrong start now discards
 * that body and re-fetches the whole file from byte 0. When the renderer hides
 * `Content-Range` (documented CDN CORS behaviour) the 206 status plus the body
 * length/hash contract stays the available evidence, exactly as before.
 */
export async function fetchStreamedResumeResponse(
  url: string,
  init: { headers?: Record<string, string>; cache: RequestCache },
  resumeOffset: number,
  watchdog: DownloadStallWatchdog,
): Promise<Response> {
  const request = (withRange: boolean): Promise<Response> => watchdog.guard(
    browserFetch(url, {
      method: "GET",
      ...(init.headers !== undefined || withRange
        ? {
          headers: {
            ...(init.headers ?? {}),
            ...(withRange ? { Range: `bytes=${resumeOffset}-` } : {}),
          },
        }
        : {}),
      cache: init.cache,
      signal: watchdog.signal,
    }),
  );
  const res = await request(resumeOffset > 0);
  if (resumeOffset <= 0 || res.status !== 206) return res;
  const visibleRange = res.headers.get("Content-Range");
  const start = contentRangeStart(visibleRange);
  if (start === null || start === resumeOffset) return res;
  await discardResponseBody(res);
  return await request(false);
}

// ---- Moved verbatim from client.ts (2026-12-21 source-health) ----
/** `Content-Range: bytes <start>-<end>/<total>` → its start; null when the
 *  header is absent or not a byte range (a CDN that ignores the Range request
 *  answers 200 without one, and a cross-origin renderer response may not
 *  expose the header at all). */
export function contentRangeStart(raw: string | null): number | null {
  if (!raw) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(raw.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  return Number.isSafeInteger(start) && end >= start ? start : null;
}

/** Release a response body we are not going to read (the range answer that
 *  cannot be stitched). Cancelling frees the connection instead of leaving a
 *  whole-file body streaming behind the fresh request. */
export async function discardResponseBody(res: Response): Promise<void> {
  try { await res.body?.cancel(); } catch { /* body already closed */ }
}

// ---- Moved verbatim from client.ts (2026-12-21 source-health) ----
/**
 * Request-deadline wrapper for Graph calls. A timeout rejects with
 * `SyntheticRequestTimeoutError`; that type plus its `source`/`timeoutMs`
 * fields are a contract upper layers branch on, so they must never degrade to
 * a generic `Error`. Every other rejection is normalized through `toErrorLike`
 * because `requestUrl` can reject with plain Graph error records whose status
 * fields downstream classification reads. `compatSetTimeout` keeps the timer
 * on the same active-window source as the rest of the plugin. The wrapped
 * promise is never cancelled: its handlers stay attached, so a late
 * settlement is ignored once this outer promise has settled and cannot become
 * an unhandled rejection.
 *
 * Intentionally not merged with `withTimeout` in `src/update-check.ts`: that
 * copy rejects with `Error("update-check-timeout")`, passes rejection reasons
 * through untouched and uses `window.setTimeout`; its only caller swallows
 * every failure, so it has no error-identity or normalization contract. A
 * shared shell would need an injected error factory, rejection normalizer and
 * timer provider just to reproduce two unrelated contracts, while risking
 * that one caller silently inherits the other's semantics.
 */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = compatSetTimeout(
      () => reject(new SyntheticRequestTimeoutError(ms)),
      ms,
    );
    promise.then(
      (value) => {
        compatClearTimeout(timer);
        resolve(value);
      },
      (error) => {
        compatClearTimeout(timer);
        reject(toErrorLike(error));
      },
    );
  });
}

export function withAbortableTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  ms: number,
  outerSignal: AbortSignal | null | undefined,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort();
    if (outerSignal) {
      if (outerSignal.aborted) {
        controller.abort();
      } else {
        outerSignal.addEventListener("abort", onAbort, { once: true });
      }
    }
    const timer = compatSetTimeout(() => {
      timedOut = true;
      controller.abort();
    }, ms);
    run(controller.signal).then(
      (value) => {
        compatClearTimeout(timer);
        outerSignal?.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        compatClearTimeout(timer);
        outerSignal?.removeEventListener("abort", onAbort);
        if (timedOut && isAbortError(error)) {
          // 刀 2：客户端 deadline 到点＝SyntheticRequestTimeoutError（消息
          // 逐字节不变；此前是裸 Error，只能靠文本前缀识别）。
          reject(new SyntheticRequestTimeoutError(ms));
          return;
        }
        reject(toErrorLike(error));
      },
    );
  });
}

/** Linked-signal zero-progress watchdog and per-download slow-connection
 *  gate live in download-stream-guards.ts (verbatim move, 2026-09-14) so the
 *  Node-https multi-range streams share the exact stall/slow semantics. */

export function browserFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const currentWindow = typeof window !== "undefined" ? (window.activeWindow ?? window) : null;
  if (currentWindow && typeof currentWindow.fetch === "function") {
    return currentWindow.fetch(input, init);
  }
  throw new TypeError("fetch unavailable");
}

function toErrorLike(error: unknown): Error {
  if (error instanceof Error) return error;
  const wrapped = new Error(String(error));
  if (isRecord(error)) Object.assign(wrapped, error);
  return wrapped;
}

// ---- Moved verbatim from client.ts (2026-12-21 source-health) ----
/**
 * A GET `/content` 401 is the endpoint refusing this object's bytes, not proof
 * that the whole login session expired: `/content` answers 401 even with a
 * healthy token (App Folder files). Letting `AuthExpired` escape a control,
 * protocol, baseline or version read would pause automatic sync and tell the
 * user to log in again for one unreadable object. Map it to the object-level
 * `Unauthorized` class the download waterfall already uses; ordinary Graph
 * endpoints keep classifying 401 as `AuthExpired`.
 */
export async function readContentAsObject<T>(
  label: string,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof OneDriveError
      && error.type === OneDriveErrorType.AuthExpired) {
      throw new OneDriveError(
        OneDriveErrorType.Unauthorized,
        `${label} content download rejected`,
        error.statusCode,
        error.retryAfterSeconds,
        error.graphCode,
        error.graphError,
      );
    }
    throw error;
  }
}
