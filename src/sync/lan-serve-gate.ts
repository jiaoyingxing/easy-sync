/**
 * Sender-side LAN serve gate (S5a, experimental).
 *
 * The sender must prove that the local file it is about to serve is exactly the
 * cloud version the receiver asked for. This is the single implementation used
 * by the automatic connection manager; no caller may relax it.
 *
 * Order (all must hold, first failure wins):
 *   1. sync state/scanner ready;
 *   2. a V2 base receipt exists for the path;
 *   3. `base.eTag === request.eTag`;
 *   4. `base.size === request.size`;
 *   5. the path is inside the current sync scope;
 *   6. the freshly read cloud metadata eTag still equals `request.eTag`;
 *   7. one local read produces both the bytes and their sha256, which must
 *      equal `base.hash`.
 *
 * The bytes read for the hash are the bytes sent: there is no second read and
 * therefore no window in which the served content could differ from the
 * attested content. The receiver independently verifies the bytes against
 * `sha256 = base.hash`; the existing post-download eTag re-read confirms the
 * cloud version. This module performs no I/O by itself and knows no provider.
 */
import type { BaseFileEntry } from "./types";

/** One receiver request: authorized path plus its cloud version and size. */
export interface LanServeRequest {
  path: string;
  eTag: string;
  size: number;
}

/** Bytes plus the sender's V2 base hash attestation. */
export interface LanServeResult {
  bytes: ArrayBuffer;
  sha256: string;
}

/** Either a served payload or a stable, non-secret refusal reason. */
export type LanServeOutcome = LanServeResult | { error: string };

/** Provider-neutral seams the gate needs; no Vue/Graph/WebRTC object is held. */
export interface LanServeGateDeps {
  /** True when sync state and the local scanner are ready to answer. */
  isReady(): boolean;
  /** Current V2 base receipt for a vault-relative path. */
  getBaseEntry(path: string): BaseFileEntry | undefined;
  /** Current sync-scope predicate (exclusions, plugin internals apply). */
  shouldSyncPath(path: string): boolean;
  /** Fresh cloud metadata eTag, or null when the provider has no version. */
  readRemoteETag(path: string): Promise<string | null>;
  /**
   * Read the exact bytes to serve and hash those same bytes.
   *
   * `null` means the file is missing, outside the configured size limit or
   * unreadable. The gate never retries or repairs a refusal.
   */
  readLocalFile(
    path: string,
  ): Promise<{ bytes: ArrayBuffer; sha256: string } | null>;
  /**
   * Resolves when this device's own upload of `path` settles; null when no
   * upload is in flight. Serving during an upload would read a base/eTag that
   * has not been committed yet, so the gate waits for the local side to finish
   * instead of sending the receiver to the cloud. Optional for providers whose
   * writes are atomic and for tests.
   */
  waitForPathUpload?(path: string): Promise<void> | null;
}

/** Per-request feedback the gate can send while it is waiting. */
interface LanServeGateContext {
  /** Tell the receiver that this request is parked, not dead. */
  reportPending?(retryAfterMs: number): void;
  /** How long the sender is willing to wait for an in-flight upload. */
  uploadWaitMs?: number;
}

/**
 * Run the checks and, when they all pass, return the exact bytes plus the
 * sender's base-hash attestation. Any mismatch returns `{ error }`; nothing is
 * retried or repaired here.
 *
 * A path whose local upload is still running is parked first. That is the LAN
 * equivalent of "the sender is busy": the upload itself continues in parallel,
 * and the receiver is told to keep waiting instead of falling back to cloud.
 */
export async function resolveLanServeFile(
  deps: LanServeGateDeps,
  request: LanServeRequest,
  context: LanServeGateContext = {},
): Promise<LanServeOutcome> {
  const waiting = deps.waitForPathUpload?.(request.path) ?? null;
  if (waiting !== null) {
    context.reportPending?.(context.uploadWaitMs ?? 45_000);
    try {
      await waiting;
    } catch {
      return { error: "local upload did not settle" };
    }
  }
  if (!deps.isReady()) {
    return { error: "sync state is not ready" };
  }
  const base = deps.getBaseEntry(request.path);
  if (base === undefined) {
    return { error: "file has no synced base entry" };
  }
  if (base.eTag !== request.eTag) {
    return { error: "cloud version does not match the base receipt" };
  }
  if (base.size !== request.size) {
    return { error: "size does not match the base receipt" };
  }
  if (!deps.shouldSyncPath(request.path)) {
    return { error: "path is outside the sync scope" };
  }
  const remoteETag = await deps.readRemoteETag(request.path);
  if (remoteETag === null || remoteETag !== request.eTag) {
    return { error: "cloud version changed" };
  }
  const local = await deps.readLocalFile(request.path);
  if (local === null) {
    return { error: "local file is not available" };
  }
  if (local.sha256 !== base.hash) {
    return { error: "local file changed since the last sync" };
  }
  return { bytes: local.bytes, sha256: base.hash };
}
