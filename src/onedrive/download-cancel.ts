/**
 * Per-download cancellation (S2, 2026-12-12).
 *
 * The download waterfall's cancel semantics used to be round-wide: its signal
 * means "the host is going away" (`main.ts` sets it when the user pauses or the
 * plugin unloads). A LAN take-over needs a second, deliberate cancel that stops
 * exactly one file — and that cancel must never be read as a transport failure
 * (`noteCdnTierFailure`) or as a host abort (`isUnrequestedAbortError`, which
 * deliberately retries through `requestUrl`).
 *
 * This module owns only that distinction: a controller whose `signal` is linked
 * with the round signal, a flag the waterfall checks before every failure
 * classification, and a small combiner (no `AbortSignal.any`: the mobile WebView
 * floor predates it).
 */

/** Where a download is currently taking its bytes from. */
type DownloadSourceTier =
  | "content"
  | "downloadUrl"
  | "itemMetadata"
  | "contentFallback";

export interface DownloadSwitchControl {
  /** Aborted by `requestSwitch()`. The caller links it with the round signal. */
  readonly signal: AbortSignal;
  /** True once this control asked to change the byte source mid-file. */
  readonly requested: boolean;
  /** Tier currently moving bytes; `null` before the first one starts. */
  readonly activeTier: DownloadSourceTier | null;
  /** Whether `activeTier` may be interrupted (only the streaming CDN fetch). */
  readonly switchable: boolean;
  /** Idempotent: only the first call marks and aborts. */
  requestSwitch(): void;
  /** The waterfall reports each tier as it starts (S2). */
  setTier(tier: DownloadSourceTier, switchable: boolean): void;
}

/** Create one control per download attempt. */
export function createDownloadSwitchControl(): DownloadSwitchControl {
  const controller = new AbortController();
  let requested = false;
  let activeTier: DownloadSourceTier | null = null;
  let switchable = false;
  return {
    signal: controller.signal,
    get requested(): boolean {
      return requested;
    },
    get activeTier(): DownloadSourceTier | null {
      return activeTier;
    },
    get switchable(): boolean {
      return switchable;
    },
    requestSwitch(): void {
      if (requested) return;
      requested = true;
      controller.abort();
    },
    setTier(tier: DownloadSourceTier, canInterrupt: boolean): void {
      activeTier = tier;
      switchable = canInterrupt;
    },
  };
}

/**
 * Abort when either signal aborts.
 *
 * Returns the round signal unchanged when there is no per-download control, so
 * an ordinary download keeps the exact object it had before. The listener is
 * one-shot and never removed: this signature returns only the signal, so a
 * long-lived round signal accumulates one listener per download. Callers that
 * own a one-download lifetime should use {@link combineAbortSignalsDisposable}
 * and dispose it when the download settles.
 */
export function combineAbortSignals(
  round: AbortSignal | null,
  local: AbortSignal | null,
): AbortSignal | null {
  if (local === null) return round;
  if (round === null || round === local) return local;
  if (round.aborted) return round;
  if (local.aborted) return local;
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  round.addEventListener("abort", abort, { once: true });
  local.addEventListener("abort", abort, { once: true });
  return controller.signal;
}

/** Combined signal plus the removal hook for the listeners it added. */
interface DisposableAbortSignal {
  readonly signal: AbortSignal;
  /** Idempotent: removes the listeners from both source signals. */
  dispose(): void;
}

/**
 * Same combination as {@link combineAbortSignals}, but the caller can remove
 * the listeners it added to the long-lived round signal once the per-download
 * lifetime ends. Without this, every take-over-capable download left one
 * `abort` listener on the round signal for the rest of the round.
 */
export function combineAbortSignalsDisposable(
  round: AbortSignal | null,
  local: AbortSignal | null,
): DisposableAbortSignal {
  const passthrough = (signal: AbortSignal | null): DisposableAbortSignal => ({
    signal: signal as AbortSignal,
    dispose: () => undefined,
  });
  if (local === null) return passthrough(round);
  if (round === null || round === local) return passthrough(local);
  if (round.aborted) return passthrough(round);
  if (local.aborted) return passthrough(local);
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  round.addEventListener("abort", abort, { once: true });
  local.addEventListener("abort", abort, { once: true });
  return {
    signal: controller.signal,
    dispose: () => {
      round.removeEventListener("abort", abort);
      local.removeEventListener("abort", abort);
    },
  };
}

/**
 * True when this control asked for a take-over.
 *
 * A function rather than an inline `control?.requested === true`: TypeScript
 * narrows the readonly property to `false` after the first guard in a function
 * scope, which made the later tier guards unreachable-looking.
 */
export function isSwitchRequested(
  control: DownloadSwitchControl | undefined,
): boolean {
  return control?.requested === true;
}
