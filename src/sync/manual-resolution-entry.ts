/**
 * Why a manual resolution entry (the "确认" chip on one pending row) cannot
 * open right now. The entry getters used to answer this question with `null`
 * alone, so every caller reported the one cause it could name — "facts
 * changed" — even when a sync round was merely running or the state layer was
 * still busy recovering.
 *
 * This file owns that classification and the sibling rule naming the block
 * reasons under which the fixed recovery review exit may be offered — one
 * rule for the engine's verdict and for the sidebar's button, so the two can
 * never disagree. The callers own wording.
 */
import type { MutationRecoveryBlockReason } from "./types";

export type ManualResolutionEntryReason =
  /** The entry may open. */
  | "ready"
  /** An ordinary sync round is running. */
  | "round-running"
  /** Another resolution action from the same queue is in flight. */
  | "action-in-flight"
  /** This device has not prepared V2 sync state yet. */
  | "state-unprepared"
  /** Sync state cannot be loaded safely; the ordinary recovery flow owns it. */
  | "state-load-blocked"
  /** Remote scope recovery is still pending. */
  | "scope-recovery"
  /** Recovery evidence is unreadable, so the review facts cannot be trusted. */
  | "evidence-corrupt"
  /** The reviewed facts are no longer current, or cannot be re-derived. */
  | "facts-changed"
  /**
   * The row's whole tracked lineage is provably gone on both sides (complete
   * scan + complete remote index). The side action already retired the dead
   * row and anchors state-only; there is nothing left to resolve.
   */
  | "already-gone"
  /**
   * The row itself is out of date: its issue code no longer matches anything
   * the current plan produces for that path (or the row is already gone from
   * the pending list). Nothing is wrong with the user's files — the row is a
   * leftover from an earlier round, and the current plan has moved on.
   *
   * 2026-12-09 user ruling: this must be *resolvable*, not merely hidden. The
   * caller retires the stale row state-only and re-renders, so the chip
   * actually disappears because the work is done — not because it was covered
   * up. Re-deriving on the next round re-adds anything that is still real.
   */
  | "row-outdated"
  /**
   * The local and remote names are identity-equal but not byte-equal (letter
   * case or Unicode normalisation only), so the pair can never be confirmed as
   * one folder while it stays like this.
   */
  | "name-mismatch";

export interface ManualResolutionEntrySnapshot<T> {
  snapshot: T | null;
  reason: ManualResolutionEntryReason;
  /**
   * Set with `name-mismatch`: the folder in the reviewed chain whose local and
   * cloud names differ, so the user can rename the right one.
   */
  nameMismatchPath?: string;
}

/**
 * Entry-gate classification. The flag set mirrors the guards the entry getters
 * already applied — the returned reason is the only new information, so who
 * may open an entry does not change here.
 */
export function classifyManualResolutionEntry(flags: {
  running: boolean;
  sideActionsInFlight: boolean;
  v2StateActive: boolean;
  mutationLedgerCorruption: boolean;
  stateLoadRecoveryBlock: boolean;
  remoteScopeRecovery: boolean;
}): ManualResolutionEntryReason {
  if (flags.running) return "round-running";
  if (flags.sideActionsInFlight) return "action-in-flight";
  if (!flags.v2StateActive) return "state-unprepared";
  if (flags.mutationLedgerCorruption) return "evidence-corrupt";
  if (flags.stateLoadRecoveryBlock) return "state-load-blocked";
  if (flags.remoteScopeRecovery) return "scope-recovery";
  return "ready";
}

/**
 * Whether a review that failed to build failed only because the row it was
 * opened from is out of date — the row is gone from the pending list
 * (`pending-missing`), or its stored issue code no longer matches anything the
 * current plan produces for that path (`deferred-row-mismatch`).
 *
 * Those are the two "leftover row" shapes. Everything else (live facts changed,
 * incomplete scans, rejected plans) still needs the user to see the honest
 * notice, so this predicate is deliberately narrow.
 *
 * 2026-12-09 user ruling: an outdated row must be *resolvable*, not hidden. The
 * caller retires it state-only and re-renders; the next round re-derives
 * anything that is still real.
 */
export function isOutdatedResolutionReview(review: {
  status: string;
  unavailableReason?: string;
}): boolean {
  return review.status === "pending-missing"
    || (
      review.status === "snapshot-unavailable"
      && review.unavailableReason === "deferred-row-mismatch"
    );
}

/**
 * Retire one outdated manual-resolution row and report the outcome. The state
 * write is injected so this rule stays free of the state layer's types.
 */
export async function retireOutdatedResolutionRow(args: {
  path: string;
  retirePendingIssues: (paths: readonly string[]) => Promise<void>;
  log: (message: string, data: Record<string, unknown>) => void;
}): Promise<void> {
  const { path, retirePendingIssues, log } = args;
  try {
    await retirePendingIssues([path]);
    log("retired an outdated manual-resolution row", { path, mutations: 0 });
  } catch (error) {
    log("retiring an outdated row failed", { path, error: String(error) });
  }
}

/**
 * Block reasons under which the fixed recovery review exit may be offered.
 * facts-changed is the classified shape. state-unavailable also qualifies:
 * that stamp describes how the LAST round ended, not what the record is, and
 * the resolution flow re-inspects both sides and refuses on any uncertainty
 * at decision time — offering the exit there only stops a transient crash
 * stamp from freezing a resolvable record behind "export or reset" (field
 * reports 2026-09-28). Corrupt evidence, account change, and scope recovery
 * keep their own dedicated exits, and eligibility itself stays gated by
 * canResolveMutationRecovery.
 */
export function manualResolutionExitAllowedFor(
  blockReason: MutationRecoveryBlockReason | null | undefined,
): boolean {
  return blockReason === "facts-changed"
    || blockReason === "state-unavailable";
}
