/**
 * Executor error classes and pure error-routing helpers — moved verbatim out
 * of `sync-executor.ts` (分解刀 4, pure move + export; 2026-12-21 source
 * health moved the 408 retry predicates here). `sync-executor.ts` imports
 * every member; no logic, message text or field changed.
 */

import type { SyncScope, MutationRecoveryRunSummary } from "./types";
import type { RemoteVaultScopeIdentityFailureReason } from "../onedrive/types";
import { RemoteError, RemoteErrorType } from "../remote/errors";

export class IncrementalRemoteHierarchyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IncrementalRemoteHierarchyError";
  }
}

/**
 * Signature of a same-path vault folder replacement: a complete remote
 * snapshot no longer contains the committed files-root identity but still
 * contains items outside it. A delta cursor can survive that replacement, so
 * ordinary planning must resolve the live path identity instead of rebuilding
 * against the dead root. The message keeps the historical hierarchy text for
 * logs that already match on it.
 */
export class RemoteFilesRootReplacedError extends Error {
  constructor(readonly firstOutsideId: string) {
    super(`Remote hierarchy outside known files root: ${firstOutsideId}`);
    this.name = "RemoteFilesRootReplacedError";
  }
}

export class MutationRecoveryBlockedError extends Error {
  constructor(
    readonly summary: MutationRecoveryRunSummary,
    cause: Error,
  ) {
    super(cause.message);
    this.name = "MutationRecoveryBlockedError";
  }
}

export type V2CommittedScopeLossReason =
  | "graph-not-found"
  | RemoteVaultScopeIdentityFailureReason;

export class V2CommittedScopeUnreachableError extends Error {
  constructor(
    readonly observedScope: SyncScope | null,
    readonly causeReason: V2CommittedScopeLossReason,
  ) {
    super("Committed V2 remote scope is unreachable");
    this.name = "V2CommittedScopeUnreachableError";
  }
}

/** Marks a failure that happened before the reviewed target was mutated. */
export class MutationNotAppliedError extends Error {
  constructor(
    readonly original: unknown,
    readonly noticeAlreadyShown = false,
  ) {
    super(original instanceof Error ? original.message : "Reviewed mutation was not applied");
    this.name = "MutationNotAppliedError";
  }
}

/** A selected plugin bundle upload would move the remote bundle to an older
 *  version. Typed so recovery routing can recognise the downgrade without
 *  matching the user-visible message; the message stays byte-identical
 *  because `error-presentation.ts` presents it by prefix. */
export class CommunityPluginBundleDowngradeError extends Error {
  constructor(readonly pluginId: string) {
    super(`Selected plugin upload would downgrade remote bundle: ${pluginId}`);
    this.name = "CommunityPluginBundleDowngradeError";
  }
}

/** Local CAS failed before commitDownloadedTempFile touched the target. */
export class LocalCommitPreconditionError extends Error {}

/**
 * The local write itself did not land: our own truncation, a write that left
 * the reviewed version in place, or content we cannot attribute. Still a
 * precondition error for every caller that defers.
 *
 * `localStateUncertain` marks the sub-cases where the attempt may have left the
 * local file modified (rollback failed, or the read-back was unattributable or
 * missing). Only when it is false may a user-facing message say the file was
 * not changed (`DECISIONS` 2026-09-23 point 9③④⑤).
 */
export class LocalWriteNotLandedError extends LocalCommitPreconditionError {
  constructor(message: string, readonly localStateUncertain = false) {
    super(message);
    this.name = "LocalWriteNotLandedError";
  }
}

/** Local file changed after DeleteLocal was planned but before deletion began. */
export class LocalVersionChangedBeforeDeleteError extends Error {
  constructor(path: string) {
    super(`Local version changed before deletion: ${path}`);
    this.name = "LocalVersionChangedBeforeDeleteError";
  }
}

/** The downloaded bytes belong to a remote version that is no longer current. */
export class DownloadRemoteVersionChangedError extends Error {
  constructor(path: string) {
    super(`Remote version changed during download: ${path}`);
    this.name = "DownloadRemoteVersionChangedError";
  }
}

/** Attach the bundle member a selected-plugin preflight failed on. The plan's
 *  own row is `main.js`, so without this the manifest's failure reads as the
 *  main bundle's failure. Evidence only: classification keeps using the
 *  original error instance (2026-12-12). */
export function withBundleMember<T>(error: T, memberPath: string): T {
  if (error instanceof Error) {
    (error as Error & { bundleMember?: string }).bundleMember = memberPath;
  }
  return error;
}

export function bundleMemberOf(error: unknown): string | null {
  const member = error instanceof Error
    ? (error as { bundleMember?: unknown }).bundleMember
    : undefined;
  return typeof member === "string" ? member : null;
}

/** A local folder create was invoked but its result could not be confirmed
 *  after bounded settle re-reads. The failure-classification chain still
 *  re-reads both sides before deciding not-applied vs checkpoint. */
export class LocalFolderCreateUnconfirmedError extends Error {
  constructor(path: string) {
    super(`Local folder create read-back failed: ${path}`);
    this.name = "LocalFolderCreateUnconfirmedError";
  }
}

/** Bounded read-only observation retries for one failed upload intent. The
 *  first probe after a failed PUT is the only step that can settle the
 *  intent in the same round; a degraded link (2026-11-28 field: the tunnel
 *  answered 530 on recovery probes) deserves two short re-reads before the
 *  record is deferred, but an unreachable server must not hold the round. */
const FAILED_UPLOAD_OBSERVATION_RETRY_DELAYS_MS = [500, 1_500] as const;
/** A rate-limited probe honours Retry-After only while it stays short; a long
 *  cooldown belongs to the cross-round recovery scheduler, not to one item. */
const FAILED_UPLOAD_OBSERVATION_RETRY_AFTER_CAP_MS = 5_000;

/**
 * A transient Graph read failure proves nothing about the mutation outcome,
 * but it also does not invalidate the independent evidence available for
 * later ledger records. Keep the failed intent pending and continue read-only
 * recovery. Request-level retry budgets are already exhausted before a 429 or
 * retryable 5xx reaches this cross-round classifier.
 */
export function isRetryableMutationRecoveryObservationError(
  error: unknown,
): error is RemoteError {
  return error instanceof RemoteError
    && (
      error.type === RemoteErrorType.NetworkError
      || error.type === RemoteErrorType.RateLimited
      || error.type === RemoteErrorType.ServerError
      // 408 is classified as Unknown by HTTP status (see isNetworkClassFailure);
      // the observation is transient just like a dropped link (review D4).
      || error.statusCode === 408
    );
}

/**
 * Delay before re-reading the remote path of a failed upload, or null when
 * this answer is final for the round.
 *
 * Retried: transport failure/timeout, a plain 5xx, and a WebDAV operation
 * lock (423 — an OpenList/Quark lock is a transient server condition even
 * for a read; delete/move recovery keeps its stricter contract). Rate limits
 * are retried only while Retry-After stays under the in-round cap; a long
 * cooldown belongs to the cross-round recovery scheduler. Permission and
 * path answers are final.
 */
export function failedUploadObservationRetryDelayMs(
  error: unknown,
  attempt: number,
): number | null {
  const scheduleDelayMs = FAILED_UPLOAD_OBSERVATION_RETRY_DELAYS_MS[attempt];
  if (scheduleDelayMs === undefined || !(error instanceof RemoteError)) {
    return null;
  }
  if (error.statusCode === 423) return scheduleDelayMs;
  // 408 is transient for the same reason it is network-class: the request
  // never produced a remote answer (review D4).
  if (error.statusCode === 408) return scheduleDelayMs;
  if (
    error.type === RemoteErrorType.NetworkError
    || error.type === RemoteErrorType.ServerError
  ) return scheduleDelayMs;
  if (error.type !== RemoteErrorType.RateLimited) return null;
  const retryAfter = error.retryAfterSeconds;
  if (
    retryAfter === null
    || !Number.isFinite(retryAfter)
    || retryAfter < 0
  ) return scheduleDelayMs;
  const retryAfterMs = retryAfter * 1_000;
  return retryAfterMs <= FAILED_UPLOAD_OBSERVATION_RETRY_AFTER_CAP_MS
    ? Math.max(scheduleDelayMs, retryAfterMs)
    : null;
}

/** Stable, human-readable text for values stored in error slots.
 *  Preserves primitive formatting exactly and JSON-serializes objects. */
export function describeThrownValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (
    typeof value === "number"
    || typeof value === "boolean"
    || typeof value === "bigint"
  ) return String(value);
  try {
    const serialized = JSON.stringify(value);
    if (serialized !== undefined) return serialized;
  } catch {
    // circular or otherwise unserializable — fall through
  }
  return Object.prototype.toString.call(value);
}
