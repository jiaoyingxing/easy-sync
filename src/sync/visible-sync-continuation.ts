/**
 * Same-visible-sync continuation (DECISIONS 2026-12-25.08).
 *
 * One user-visible sync may run several internal scan→plan→execute passes.
 * This module owns only the pure parts: proving which deferrals are safe to
 * re-observe, stopping on every non-deferral fact, preventing a no-progress
 * tight loop, and folding per-pass results into one visible result. Main owns
 * the loop; every pass still runs the full executor pipeline and its own
 * safety gates. Nothing here persists state or grants mutation authority.
 */

import type { SyncMode, SyncResult, SyncRunOptions } from "./sync-executor";

type SyncResultMetrics = NonNullable<SyncResult["metrics"]>;
type TransferDirection = keyof SyncResultMetrics["fileTransfers"];

/**
 * Absolute ceiling on internal passes for one user-visible sync.
 *
 * The no-progress guard below stops a tight loop when nothing moves, but a
 * hot file can keep deferring while unrelated work keeps completing. This cap
 * is the independent backstop that guarantees one visible sync can never hold
 * the vault in an unbounded scan→plan→execute loop.
 */
export const MAX_SAME_VISIBLE_SYNC_PASSES = 6;

/**
 * Record a deferral whose only cause is a stale plan premise: no file mutation
 * was applied, and the next full observation can re-plan it. The path list is
 * runtime-only proof for Main; persisted history keeps using `deferred`.
 */
export function noteResumableDeferral(
  result: Pick<SyncResult, "deferred" | "resumableDeferredPaths">,
  path: string,
): void {
  result.deferred++;
  if (!result.resumableDeferredPaths) result.resumableDeferredPaths = [];
  if (!result.resumableDeferredPaths.includes(path)) {
    result.resumableDeferredPaths.push(path);
  }
}

/** Count only actions that really settled user-visible work. */
export function countSameVisibleSyncActions(
  result: Pick<
    SyncResult,
    | "uploaded"
    | "downloaded"
    | "deleted"
    | "foldersCreated"
    | "foldersMoved"
    | "foldersDeleted"
    | "filesMoved"
  >,
): number {
  return result.uploaded
    + result.downloaded
    + result.deleted
    + (result.foldersCreated ?? 0)
    + (result.foldersMoved ?? 0)
    + (result.foldersDeleted ?? 0)
    + (result.filesMoved ?? 0);
}

export interface SameVisibleSyncEntryFacts {
  mode: SyncMode;
  resultOwner: "sync" | "reset" | undefined;
  recoveryOnly: boolean;
  reviewedAuthorizationPresent: boolean;
  skipConfirmation: boolean;
  hasCompletedState: boolean;
  unloaded: boolean;
  executorBusy: boolean;
  rsAdoptionPending: boolean;
  pendingCommunityPluginJoin: boolean;
  preparedCommunityPluginJoins: number;
  options: SyncRunOptions;
  state: {
    isV2StateActive?: boolean;
    planReviewActive?: boolean;
    hasV2StateLoadRecoveryBlock?: boolean;
    hasV2RemoteScopeRecovery?: boolean;
    confirmedDescendantFileReconstruction?: unknown;
    awaitingV2RemoteScopeDecision?: boolean;
  } | null;
}

/**
 * Only an ordinary, already-established sync may continue across passes.
 * First sync, reviewed plans, migration/RS adoption, recovery-only work and
 * community-plugin joins must each keep their own user-decision boundary.
 */
export function isSameVisibleSyncEntryEligible(
  facts: SameVisibleSyncEntryFacts,
): boolean {
  const options = facts.options;
  return facts.mode !== "first"
    && facts.resultOwner !== "reset"
    && !facts.recoveryOnly
    && !facts.reviewedAuthorizationPresent
    && !facts.skipConfirmation
    && facts.hasCompletedState
    && !facts.unloaded
    && !facts.executorBusy
    && !facts.rsAdoptionPending
    && !facts.pendingCommunityPluginJoin
    && facts.preparedCommunityPluginJoins === 0
    && !facts.state?.planReviewActive
    && facts.state?.isV2StateActive === true
    && !facts.state?.hasV2StateLoadRecoveryBlock
    && !facts.state?.hasV2RemoteScopeRecovery
    && !facts.state?.confirmedDescendantFileReconstruction
    && !facts.state?.awaitingV2RemoteScopeDecision
    && options.readOnlyPreview !== true
    && options.recoverV2RemoteScope !== true
    && options.recoverV2CorruptState !== true
    && options.acknowledgeMigrationRisk !== true
    && options.rsAdoptionPending !== true
    && options.firstRemoteScopeIntent === undefined
    && options.recoveryOnly !== true
    && options.mutationRecoveryObservationOnly !== true
    && (options.communityPluginJoinAuthorizations?.length ?? 0) === 0;
}

export interface SameVisibleSyncContinuationFacts {
  entryEligible: boolean;
  result: SyncResult;
  unloaded: boolean;
  cancelRequested: boolean;
  planReviewPaused: boolean;
  /** A queued or in-flight side action would make another pass preflight as
   *  `alreadyRunning`; stop honestly instead of starting a rejected pass. */
  sideActionsPending: boolean;
  /** Completed internal passes, including the one whose result is decided. */
  passesCompleted: number;
  state?: {
    planReviewActive?: boolean;
    mutationLedger?: readonly unknown[];
    pendingConflicts?: readonly unknown[];
    pendingRemoteDeletes?: readonly unknown[];
    pendingIssues?: readonly { path: string; issueCode?: string }[];
    hasV2StateLoadRecoveryBlock?: boolean;
    hasV2RemoteScopeRecovery?: boolean;
    confirmedDescendantFileReconstruction?: unknown;
  } | null;
  previousResumablePaths: readonly string[] | null;
  noProgressContinuations: number;
}

interface SameVisibleSyncContinuationDecision {
  continue: boolean;
  /** Machine-readable stop reason for diagnostics/tests; never user copy. */
  reason: string | null;
  resumablePaths: string[];
  /** State for the next decision; only meaningful when `continue` is true. */
  noProgressContinuations: number;
}

/**
 * Decide whether Main may start another full pass for this visible sync.
 * A pass is eligible only when every counted deferral is in the proven
 * resumable set. Unknown/mixed deferrals stay on the existing next-round path.
 */
export function decideSameVisibleSyncContinuation(
  facts: SameVisibleSyncContinuationFacts,
): SameVisibleSyncContinuationDecision {
  const { result } = facts;
  const resumablePaths = [...(result.resumableDeferredPaths ?? [])];
  const stop = (
    reason: string,
    noProgressContinuations = facts.noProgressContinuations,
  ): SameVisibleSyncContinuationDecision => ({
    continue: false,
    reason,
    resumablePaths,
    noProgressContinuations,
  });

  if (!facts.entryEligible) return stop("entry-ineligible");
  if (facts.unloaded) return stop("unloaded");
  if (
    facts.cancelRequested
    || result.authExpired
    || result.runFacts?.termination === "cancelled"
  ) return stop("cancelled-or-auth");
  if (facts.sideActionsPending) return stop("side-action");
  const state = facts.state;
  if (state?.planReviewActive || facts.planReviewPaused) {
    return stop("plan-review");
  }
  if (
    result.mutationRecovery !== undefined
    || (state?.mutationLedger?.length ?? 0) > 0
  ) {
    return stop("mutation-recovery");
  }
  if (hasBlockingUserDecisionPending(state, resumablePaths)) {
    return stop("user-decision");
  }
  if (
    state?.hasV2StateLoadRecoveryBlock === true
    || state?.hasV2RemoteScopeRecovery === true
    || result.stateReloadRequired === true
    || result.stateReloadTransient === true
    || result.vaultNameFollowingPending === true
    || result.firstRemoteScopeNameUnavailable === true
  ) return stop("state-recovery");
  if (
    Boolean(state?.confirmedDescendantFileReconstruction)
    || result.continueAfterStateOnlyMigrationRecovery === true
    || result.continueAfterV2CorruptStateRecovery === true
    || result.continueAfterConfirmedDescendantFileReconstruction === true
  ) return stop("continuation-handoff");
  if (hasPendingCommunityPluginOutcome(result)) return stop("plugin-outcome");
  if (result.errors > 0 || result.conflicts > 0 || !result.success) {
    return stop("incomplete-result");
  }
  if (
    result.deferred <= 0
    || resumablePaths.length === 0
    || resumablePaths.length !== result.deferred
  ) return stop("no-resumable-deferrals");

  if (facts.passesCompleted >= MAX_SAME_VISIBLE_SYNC_PASSES) {
    return stop("pass-cap");
  }

  // Progress means the previous resumable set actually shrank without any new
  // deferred path: the current set must be a strict subset of the previous
  // one. Unrelated settled actions no longer reset the guard (a hot file can
  // keep deferring while other work completes), and a disjoint set that merely
  // changes length is not progress either.
  const previous = facts.previousResumablePaths;
  const previousSet = new Set(previous ?? []);
  const resolvedPreviousDeferral = previous !== null
    && resumablePaths.length < previous.length
    && resumablePaths.every((path) => previousSet.has(path));
  let noProgressContinuations = facts.noProgressContinuations;
  if (resolvedPreviousDeferral) {
    noProgressContinuations = 0;
  } else if (noProgressContinuations >= 1) {
    // One retry without progress is allowed so a one-off race can still settle;
    // a second consecutive no-progress pass stops the visible sync honestly.
    return stop("no-progress");
  } else {
    noProgressContinuations += 1;
  }

  return {
    continue: true,
    reason: null,
    resumablePaths,
    noProgressContinuations,
  };
}

/**
 * The download-race pending row is the one issue a resumable pass may leave
 * behind: it describes the same stale plan premise the next scan replaces.
 * Every other pending decision belongs to the user or to a structural wait.
 */
export function hasBlockingUserDecisionPending(
  state: {
    pendingConflicts?: readonly unknown[];
    pendingRemoteDeletes?: readonly unknown[];
    pendingIssues?: readonly { path: string; issueCode?: string }[];
  } | null | undefined,
  resumablePaths: readonly string[],
): boolean {
  if (
    (state?.pendingConflicts?.length ?? 0) > 0
    || (state?.pendingRemoteDeletes?.length ?? 0) > 0
  ) return true;
  const resumable = new Set(resumablePaths);
  return (state?.pendingIssues ?? []).some((issue) => !(
    issue.issueCode === "transfer-remote-moving"
    && resumable.has(issue.path)
  ));
}

/** Any outcome Main has not persisted yet must stay in its original pass. */
export function hasPendingCommunityPluginOutcome(
  result: Pick<
    SyncResult,
    | "communityPluginLocalIgnores"
    | "communityPluginRestoresCompleted"
    | "communityPluginJoinBlocks"
    | "communityPluginUploadDowngradesDeferred"
  >,
): boolean {
  return (result.communityPluginLocalIgnores?.files.length ?? 0) > 0
    || (result.communityPluginLocalIgnores?.data.length ?? 0) > 0
    || (result.communityPluginRestoresCompleted?.files.length ?? 0) > 0
    || (result.communityPluginRestoresCompleted?.data.length ?? 0) > 0
    || (result.communityPluginJoinBlocks?.length ?? 0) > 0
    || (result.communityPluginUploadDowngradesDeferred?.length ?? 0) > 0;
}

/**
 * Whether the final pass actually re-observed its plan. Only a normal,
 * completed pass makes `last.deferred` authoritative for everything the
 * visible sync previously left deferred. Early stops (retryable observation,
 * plan review, cancellation, mutation recovery, state/name recovery, plugin
 * outcomes, thrown/failed runs) may never reach the prior deferred work.
 */
function finalPassReobservedDeferredWork(result: SyncResult): boolean {
  if (!result.success || result.authExpired) return false;
  if (result.deferredBeforeMutation === true) return false;
  if (result.runFacts?.termination === "cancelled") return false;
  if (result.runFacts?.planReviewPaused === true) return false;
  if (result.runFacts?.ordinaryPlanning !== "entered") return false;
  if (result.mutationRecovery !== undefined) return false;
  if (result.stateReloadRequired === true) return false;
  if (result.stateReloadTransient === true) return false;
  if (result.vaultNameFollowingPending === true) return false;
  if (result.firstRemoteScopeNameUnavailable === true) return false;
  if (
    result.continueAfterStateOnlyMigrationRecovery === true
    || result.continueAfterV2CorruptStateRecovery === true
    || result.continueAfterConfirmedDescendantFileReconstruction === true
  ) return false;
  if (hasPendingCommunityPluginOutcome(result)) return false;
  return true;
}

/**
 * Fold the passes of one visible sync into one result. Action counts, timing
 * and byte-derived metrics accumulate; the final scan's skip set, stop facts
 * and `last.message` stay authoritative for the last pass. Residual conflicts
 * come from the last pass; prior resumable deferrals are carried only when the
 * final pass stopped before re-observing them.
 *
 * If the final pass stopped before it could reproduce the previous pass's
 * resumable deferrals, those paths are carried forward instead of being
 * silently dropped from the visible sync's residual count/report.
 */
export function aggregateSameVisibleSyncPasses(
  passes: readonly SyncResult[],
): SyncResult {
  const last = passes[passes.length - 1];
  if (!last) throw new Error("cannot aggregate an empty visible sync");
  if (passes.length === 1) return last;

  const sum = (
    key:
      | "uploaded"
      | "downloaded"
      | "deleted"
      | "foldersCreated"
      | "foldersMoved"
      | "foldersDeleted"
      | "filesMoved"
      | "errors",
  ): number => passes.reduce((total, pass) => total + (pass[key] ?? 0), 0);
  const optionalSum = (
    key:
      | "identityBlockedErrors"
      | "breakerDeferredErrors"
      | "networkFailureErrors"
      | "planningDeferredErrors",
  ): number | undefined => {
    const values = passes
      .map((pass) => pass[key])
      .filter((value): value is number => typeof value === "number");
    return values.length > 0
      ? values.reduce((total, value) => total + value, 0)
      : undefined;
  };
  const errors = sum("errors");
  const authExpired = passes.some((pass) => pass.authExpired);
  const cancelled = passes.some((pass) =>
    pass.runFacts?.termination === "cancelled");
  const runFacts = last.runFacts ? { ...last.runFacts } : undefined;
  if (runFacts) {
    const timing = combineTiming(passes);
    if (timing) runFacts.timing = timing;
    runFacts.termination = cancelled ? "cancelled" : runFacts.termination;
    if (passes.some((pass) =>
      pass.runFacts?.ordinaryPlanning === "entered")) {
      runFacts.ordinaryPlanning = "entered";
    }
    const changes = passes.map((pass) => pass.runFacts?.userFileChanges);
    runFacts.userFileChanges = changes.includes("performed")
      ? "performed"
      : changes.includes("unknown")
        ? "unknown"
        : "none";
    if (passes.some((pass) => pass.runFacts?.planReviewPaused === true)) {
      runFacts.planReviewPaused = true;
    }
    if (passes.some((pass) => pass.runFacts?.thresholdSkippedInAuto === true)) {
      runFacts.thresholdSkippedInAuto = true;
    }
    const convergences = passes.reduce(
      (total, pass) => total + (pass.runFacts?.convergences ?? 0),
      0,
    );
    if (convergences > 0) runFacts.convergences = convergences;
  }

  const lastResumablePaths = last.resumableDeferredPaths ?? [];
  const previousResumablePaths = passes[passes.length - 2]
    ?.resumableDeferredPaths ?? [];
  const carriedResumablePaths = finalPassReobservedDeferredWork(last)
    ? []
    : [...new Set(previousResumablePaths.filter(
        (path) => !lastResumablePaths.includes(path),
      ))];
  const resumableDeferredPaths = [
    ...new Set([...lastResumablePaths, ...carriedResumablePaths]),
  ];
  const deferred = (last.deferred ?? 0) + carriedResumablePaths.length;

  const aggregate: SyncResult = {
    ...last,
    success: last.success && errors === 0 && !authExpired && !cancelled,
    uploaded: sum("uploaded"),
    downloaded: sum("downloaded"),
    foldersCreated: sum("foldersCreated"),
    foldersMoved: sum("foldersMoved"),
    foldersDeleted: sum("foldersDeleted"),
    filesMoved: sum("filesMoved"),
    deleted: sum("deleted"),
    errors,
    authExpired,
    deferred,
    ...(resumableDeferredPaths.length > 0
      ? { resumableDeferredPaths }
      : {}),
    metrics: mergeExecutionMetrics(passes),
    ...(runFacts ? { runFacts } : {}),
  };
  const identityBlockedErrors = optionalSum("identityBlockedErrors");
  if (identityBlockedErrors !== undefined) {
    aggregate.identityBlockedErrors = identityBlockedErrors;
  }
  const breakerDeferredErrors = optionalSum("breakerDeferredErrors");
  if (breakerDeferredErrors !== undefined) {
    aggregate.breakerDeferredErrors = breakerDeferredErrors;
  }
  const networkFailureErrors = optionalSum("networkFailureErrors");
  if (networkFailureErrors !== undefined) {
    aggregate.networkFailureErrors = networkFailureErrors;
  }
  const planningDeferredErrors = optionalSum("planningDeferredErrors");
  if (planningDeferredErrors !== undefined) {
    aggregate.planningDeferredErrors = planningDeferredErrors;
  }
  return aggregate;
}

function combineTiming(
  passes: readonly SyncResult[],
): { startedAt: number; durationMs: number } | undefined {
  const timings = passes
    .map((pass) => pass.runFacts?.timing)
    .filter((timing): timing is { startedAt: number; durationMs: number } =>
      timing !== undefined);
  if (timings.length === 0) return undefined;
  const startedAt = Math.min(...timings.map((timing) => timing.startedAt));
  const endedAt = Math.max(
    ...timings.map((timing) => timing.startedAt + timing.durationMs),
  );
  return { startedAt, durationMs: Math.max(0, endedAt - startedAt) };
}

function mergeExecutionMetrics(
  passes: readonly SyncResult[],
): SyncResult["metrics"] {
  const metrics = passes
    .map((pass) => pass.metrics)
    .filter((entry): entry is SyncResultMetrics => entry !== undefined);
  if (metrics.length === 0) return undefined;
  const merged = structuredClone(metrics[0]);
  merged.uploadBytes = metrics.reduce((total, m) => total + m.uploadBytes, 0);
  merged.uploadReadMs = metrics.reduce(
    (total, m) => total + m.uploadReadMs,
    0,
  );
  merged.peakUploads = Math.max(...metrics.map((m) => m.peakUploads));
  merged.activeUploads = metrics[metrics.length - 1].activeUploads;
  for (const direction of ["upload", "download"] as const) {
    const target = merged.fileTransfers[direction];
    const sources = metrics.map((m) => m.fileTransfers[direction]);
    target.started = sumTransfer(sources, "started");
    target.succeeded = sumTransfer(sources, "succeeded");
    target.failed = sumTransfer(sources, "failed");
    target.cancelled = sumTransfer(sources, "cancelled");
    target.skipped = sumTransfer(sources, "skipped");
    target.logicalBytes = sumTransfer(sources, "logicalBytes");
    target.busyMs = sumTransfer(sources, "busyMs");
    target.peakConcurrency = Math.max(...sources.map((s) => s.peakConcurrency));
    target.activeConcurrency = sources[sources.length - 1].activeConcurrency;
    for (const stage of TRANSFER_STAGES) {
      target.stagesMs[stage] = sources.reduce(
        (total, source) => total + source.stagesMs[stage],
        0,
      );
    }
  }
  merged.automaticHandling = structuredClone(
    metrics[metrics.length - 1].automaticHandling,
  );
  return merged;
}

const TRANSFER_STAGES = [
  "sourceRead",
  "contentTransfer",
  "contentHash",
  "remoteVersionVerify",
  "localVersionGuard",
  "localCommit",
] as const;

function sumTransfer(
  sources: readonly SyncResultMetrics["fileTransfers"][TransferDirection][],
  key:
    | "started"
    | "succeeded"
    | "failed"
    | "cancelled"
    | "skipped"
    | "logicalBytes"
    | "busyMs",
): number {
  return sources.reduce((total, source) => total + source[key], 0);
}
