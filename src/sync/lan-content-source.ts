/**
 * Provider-neutral LAN content-source seam (S2a, experimental).
 *
 * The cloud stays the sole authority. The sender serves only a file whose V2
 * base entry binds the local sha256 to the cloud eTag the receiver asked for;
 * the receiver verifies the downloaded sha256 against that attested hash and
 * the existing post-download eTag re-read confirms the cloud version. No cloud
 * sha256/sidecar is required; the V2 base is the upload/sync receipt.
 */
import type { DataAdapter } from "obsidian";
import type { LanDiagnostics, LanRouteType } from "./lan-diagnostics";

export interface LanContentHint {
  /** Vault-relative path the receiver is downloading. */
  readonly path: string;
  /** Cloud version token from the receiver's authorized plan entry. */
  readonly eTag: string;
  /** Exact byte size from the plan entry. */
  readonly size: number;
  /** Optional cloud sha256 when the provider supplies one. */
  readonly expectedSha256?: string;
}

export interface LanContentResult {
  /** Downloaded bytes. */
  readonly bytes: ArrayBuffer;
  /** Sender-attested sha256 (its V2 base hash for this path/eTag). */
  readonly sha256: string;
}

export interface LanContentSource {
  /** Return the whole payload plus the sender's attested sha256. */
  downloadFile(
    hint: LanContentHint,
    onProgress?: (downloaded: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<LanContentResult>;

  /** Write to the caller's temp path; return size and the attested sha256. */
  downloadFileToPath(
    hint: LanContentHint,
    localPath: string,
    adapter: DataAdapter,
    onProgress?: (downloaded: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<{ size: number; hash: string }>;

  /** Selected ICE candidate type for diagnostics; never an address. */
  getRouteType?(): Promise<LanRouteType>;

  /**
   * False when the cached channel can no longer carry a request (closed or
   * silent). The client drops such a source before spending a LAN attempt on
   * it; absence means "no opinion" and keeps older providers compatible.
   */
  isHealthy?(): boolean;
}

/**
 * S5a: automatic connection provider (desktop watcher / mobile acquirer).
 *
 * The client holds only this narrow seam: when the user switch is on and a file
 * reaches the threshold, the download entry asks for a live source once and
 * then reuses it for every later file. Returning `null` means "no source right
 * now" and the caller keeps the unchanged cloud path.
 */
export interface LanSourceProvider {
  /**
   * Return a live source, acquiring one only when no reusable channel exists.
   * Must resolve within its own bounded window and must never throw.
   */
  acquire(hint: LanContentHint): Promise<LanContentSource | null>;
  /**
   * Begin acquiring without waiting. The sync entry calls this when a round
   * starts so the handshake overlaps scanning and planning; by the time the
   * first download asks, the channel is often already open.
   */
  prewarm?(): void;
  /** Stop all background polling and drop any cached source immediately. */
  stop(): void;
}

/**
 * The source one download may use right now (S1, 2026-12-12).
 *
 * A download never waits for a handshake. A healthy installed channel is used
 * immediately; otherwise the acquisition keeps running in the background and
 * this file goes to the cloud. That is what makes the feature strictly
 * additive: a device that cannot reach any sender loses no time at all.
 *
 * `stale` reports a cached source whose channel is gone (the peer closed, the
 * network changed) so the caller can drop it before it reaches a later file.
 */
export function pickLanSourceForDownload(input: {
  cached: LanContentSource | null;
  provider: LanSourceProvider | null;
  enabled: boolean;
  diagnostics: LanDiagnostics | null;
  hint: LanContentHint;
}): { source: LanContentSource | null; stale: boolean } {
  const { cached, provider, enabled, diagnostics, hint } = input;
  if (cached !== null && cached.isHealthy?.() !== false) {
    return { source: cached, stale: false };
  }
  if (enabled && provider !== null) {
    // `acquire` never throws (provider contract) and the manager dedupes
    // in-flight attempts plus its own failure cooldown; the result is not
    // awaited because this file does not depend on it.
    void provider.acquire(hint).catch(() => undefined);
  }
  recordLanSkip(diagnostics);
  return { source: null, stale: cached !== null };
}

/**
 * Wait for a source, used only after an installed channel broke mid-transfer
 * (S1, 2026-12-12). A download's first attempt never comes through here.
 */
export async function waitLanSourceForRetry(input: {
  cached: LanContentSource | null;
  provider: LanSourceProvider | null;
  diagnostics: LanDiagnostics | null;
  hint: LanContentHint;
}): Promise<{ source: LanContentSource | null; error?: unknown }> {
  const { cached, provider, diagnostics, hint } = input;
  if (cached !== null && cached.isHealthy?.() !== false) return { source: cached };
  if (provider === null) return { source: null };
  try {
    const acquired = await provider.acquire(hint);
    if (acquired === null) recordLanSkip(diagnostics);
    return { source: acquired };
  } catch (error) {
    diagnostics?.record({
      outcome: "fallback",
      reason: "source-error",
      route: "unknown",
      bytes: 0,
      elapsedMs: 0,
      at: Date.now(),
    });
    return { source: null, error };
  }
}

function recordLanSkip(diagnostics: LanDiagnostics | null): void {
  diagnostics?.record({
    outcome: "skipped",
    reason: "no-source",
    route: "unknown",
    bytes: 0,
    elapsedMs: 0,
    at: Date.now(),
  });
}
