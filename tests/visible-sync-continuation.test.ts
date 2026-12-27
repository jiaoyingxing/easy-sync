import { describe, expect, it } from "vitest";
import type { SyncResult } from "../src/sync/sync-executor";
import { createFileTransferMetrics } from "../src/sync/executor-metrics";
import {
  aggregateSameVisibleSyncPasses,
  countSameVisibleSyncActions,
  decideSameVisibleSyncContinuation,
  hasBlockingUserDecisionPending,
  hasPendingCommunityPluginOutcome,
  isSameVisibleSyncEntryEligible,
  MAX_SAME_VISIBLE_SYNC_PASSES,
  noteResumableDeferral,
  type SameVisibleSyncContinuationFacts,
  type SameVisibleSyncEntryFacts,
} from "../src/sync/visible-sync-continuation";
import { isSyncResultFullyComplete } from "../src/ui/sync-result-presentation";

function result(overrides: Partial<SyncResult> = {}): SyncResult {
  return {
    success: true,
    uploaded: 0,
    downloaded: 0,
    deleted: 0,
    conflicts: 0,
    remoteDeletePending: 0,
    deferred: 0,
    skippedLarge: 0,
    skippedIgnored: 0,
    skippedInvalidName: 0,
    errors: 0,
    authExpired: false,
    message: "result.synced",
    runFacts: {
      termination: "normal",
      ordinaryPlanning: "entered",
      userFileChanges: "none",
      timing: { startedAt: 1_000, durationMs: 100 },
    },
    ...overrides,
  };
}

function deferredResult(paths: string[], overrides: Partial<SyncResult> = {}): SyncResult {
  const pass = result(overrides);
  for (const path of paths) noteResumableDeferral(pass, path);
  return pass;
}

function continuationFacts(
  overrides: Partial<SameVisibleSyncContinuationFacts> = {},
): SameVisibleSyncContinuationFacts {
  return {
    entryEligible: true,
    result: deferredResult(["hot.md"]),
    unloaded: false,
    cancelRequested: false,
    planReviewPaused: false,
    sideActionsPending: false,
    passesCompleted: 1,
    state: {},
    previousResumablePaths: null,
    noProgressContinuations: 0,
    ...overrides,
  };
}

function entryFacts(
  overrides: Partial<SameVisibleSyncEntryFacts> = {},
): SameVisibleSyncEntryFacts {
  return {
    mode: "auto",
    resultOwner: "sync",
    recoveryOnly: false,
    reviewedAuthorizationPresent: false,
    skipConfirmation: false,
    hasCompletedState: true,
    unloaded: false,
    executorBusy: false,
    rsAdoptionPending: false,
    pendingCommunityPluginJoin: false,
    preparedCommunityPluginJoins: 0,
    options: {},
    state: { isV2StateActive: true },
    ...overrides,
  };
}

describe("resumable deferral proof", () => {
  it("counts the deferral and keeps one runtime path even if a pass reports it twice", () => {
    const pass = result();
    noteResumableDeferral(pass, "hot.md");
    noteResumableDeferral(pass, "hot.md");
    expect(pass.deferred).toBe(2);
    expect(pass.resumableDeferredPaths).toEqual(["hot.md"]);
  });

  it("counts settled actions without folding residual folder notes into progress", () => {
    expect(countSameVisibleSyncActions(result({
      uploaded: 1,
      downloaded: 2,
      deleted: 1,
      foldersCreated: 2,
      foldersMoved: 1,
      foldersDeleted: 1,
      filesMoved: 1,
      foldersRetained: 3,
    }))).toBe(9);
  });
});

describe("same visible sync entry eligibility", () => {
  it("allows ordinary established auto/manual passes only", () => {
    expect(isSameVisibleSyncEntryEligible(entryFacts())).toBe(true);
    expect(isSameVisibleSyncEntryEligible(entryFacts({ mode: "manual" }))).toBe(true);
    expect(isSameVisibleSyncEntryEligible(entryFacts({ mode: "first" }))).toBe(false);
    expect(isSameVisibleSyncEntryEligible(entryFacts({ hasCompletedState: false }))).toBe(false);
    expect(isSameVisibleSyncEntryEligible(entryFacts({ reviewedAuthorizationPresent: true }))).toBe(false);
    expect(isSameVisibleSyncEntryEligible(entryFacts({ skipConfirmation: true }))).toBe(false);
    expect(isSameVisibleSyncEntryEligible(entryFacts({ resultOwner: "reset" }))).toBe(false);
    expect(isSameVisibleSyncEntryEligible(entryFacts({ recoveryOnly: true }))).toBe(false);
    expect(isSameVisibleSyncEntryEligible(entryFacts({ unloaded: true }))).toBe(false);
    expect(isSameVisibleSyncEntryEligible(entryFacts({ executorBusy: true }))).toBe(false);
    expect(isSameVisibleSyncEntryEligible(entryFacts({ rsAdoptionPending: true }))).toBe(false);
    expect(isSameVisibleSyncEntryEligible(entryFacts({ pendingCommunityPluginJoin: true }))).toBe(false);
    expect(isSameVisibleSyncEntryEligible(entryFacts({ preparedCommunityPluginJoins: 1 }))).toBe(false);
    expect(isSameVisibleSyncEntryEligible(entryFacts({
      state: { isV2StateActive: true, planReviewActive: true },
    }))).toBe(false);
    expect(isSameVisibleSyncEntryEligible(entryFacts({
      state: { isV2StateActive: false },
    }))).toBe(false);
    expect(isSameVisibleSyncEntryEligible(entryFacts({
      state: { isV2StateActive: true, hasV2StateLoadRecoveryBlock: true },
    }))).toBe(false);
  });

  it("does not reuse reviewed or specialised run options on a changed plan", () => {
    const deniedOptions = [
      { readOnlyPreview: true },
      { recoverV2RemoteScope: true },
      { recoverV2CorruptState: true },
      { acknowledgeMigrationRisk: true },
      { rsAdoptionPending: true },
      { firstRemoteScopeIntent: "fresh" as const },
      { recoveryOnly: true },
      { mutationRecoveryObservationOnly: true },
      { communityPluginJoinAuthorizations: [{}] },
    ];
    for (const options of deniedOptions) {
      expect(isSameVisibleSyncEntryEligible(entryFacts({ options }))).toBe(false);
    }
  });
});

describe("same visible sync continuation decision", () => {
  it("continues only for proven resumable deferrals with no stop fact", () => {
    const decision = decideSameVisibleSyncContinuation(continuationFacts({
      result: deferredResult(["hot.md"], { downloaded: 1 }),
    }));
    expect(decision).toMatchObject({
      continue: true,
      reason: null,
      resumablePaths: ["hot.md"],
      // No prior resumable set exists yet; the first continuation consumes
      // the single no-progress retry allowance even if unrelated work settled.
      noProgressContinuations: 1,
    });
  });

  it("stops on every non-deferral safety boundary", () => {
    const cases: Array<[Partial<SameVisibleSyncContinuationFacts>, string]> = [
      [{ entryEligible: false }, "entry-ineligible"],
      [{ unloaded: true }, "unloaded"],
      [{ cancelRequested: true }, "cancelled-or-auth"],
      [{ result: deferredResult(["hot.md"], { authExpired: true }) }, "cancelled-or-auth"],
      [{ result: deferredResult(["hot.md"], {
        runFacts: { termination: "cancelled", ordinaryPlanning: "entered", userFileChanges: "none" },
      }) }, "cancelled-or-auth"],
      [{ state: { planReviewActive: true } }, "plan-review"],
      [{ planReviewPaused: true }, "plan-review"],
      [{ state: { mutationLedger: [{}] } }, "mutation-recovery"],
      [{ state: { pendingConflicts: [{}] } }, "user-decision"],
      [{ state: { hasV2StateLoadRecoveryBlock: true } }, "state-recovery"],
      [{ state: { confirmedDescendantFileReconstruction: {} } }, "continuation-handoff"],
      [{ sideActionsPending: true }, "side-action"],
      [{ result: deferredResult(["hot.md"], { errors: 1 }) }, "incomplete-result"],
      [{ result: deferredResult(["hot.md"], { conflicts: 1 }) }, "incomplete-result"],
      [{ result: deferredResult(["hot.md"], { success: false }) }, "incomplete-result"],
      [{ result: deferredResult(["hot.md"], { deferred: 2 }) }, "no-resumable-deferrals"],
    ];
    for (const [overrides, reason] of cases) {
      expect(decideSameVisibleSyncContinuation(
        continuationFacts(overrides),
      )).toMatchObject({ continue: false, reason });
    }
  });

  it("stops when the result carries a handoff or community-plugin outcome", () => {
    expect(decideSameVisibleSyncContinuation(continuationFacts({
      result: deferredResult(["hot.md"], {
        continueAfterConfirmedDescendantFileReconstruction: true,
      }),
    }))).toMatchObject({ continue: false, reason: "continuation-handoff" });
    expect(decideSameVisibleSyncContinuation(continuationFacts({
      result: deferredResult(["hot.md"], {
        communityPluginJoinBlocks: [{ pluginId: "x", reason: "remote-bundle-missing" }],
      }),
    }))).toMatchObject({ continue: false, reason: "plugin-outcome" });
  });

  it("allows one no-progress retry, then stops the hot-file loop honestly", () => {
    const hot = deferredResult(["hot.md"]);
    const first = decideSameVisibleSyncContinuation(continuationFacts({ result: hot }));
    expect(first).toMatchObject({ continue: true, noProgressContinuations: 1 });

    const second = decideSameVisibleSyncContinuation(continuationFacts({
      result: deferredResult(["hot.md"]),
      previousResumablePaths: first.resumablePaths,
      noProgressContinuations: first.noProgressContinuations,
      passesCompleted: 2,
    }));
    expect(second).toMatchObject({ continue: false, reason: "no-progress" });

    // Unrelated settled work does NOT reset the guard: the hot path is still
    // the same and was not resolved.
    const unrelatedWork = decideSameVisibleSyncContinuation(continuationFacts({
      result: deferredResult(["hot.md"], { uploaded: 1 }),
      previousResumablePaths: ["hot.md"],
      noProgressContinuations: 1,
    }));
    expect(unrelatedWork).toMatchObject({
      continue: false,
      reason: "no-progress",
    });

    // Only a strict subset of the previous resumable set (a deferred path
    // actually resolved, with no new deferred path) resets the streak.
    const resolvedOne = decideSameVisibleSyncContinuation(continuationFacts({
      result: deferredResult(["a.md"]),
      previousResumablePaths: ["a.md", "b.md"],
      noProgressContinuations: 1,
    }));
    expect(resolvedOne).toMatchObject({
      continue: true,
      noProgressContinuations: 0,
    });

    // A same-size turnover or a disjoint replacement is not progress.
    const disjoint = decideSameVisibleSyncContinuation(continuationFacts({
      result: deferredResult(["c.md"]),
      previousResumablePaths: ["a.md", "b.md"],
      noProgressContinuations: 1,
    }));
    expect(disjoint).toMatchObject({ continue: false, reason: "no-progress" });

    const grownWithResolvedPath = decideSameVisibleSyncContinuation(
      continuationFacts({
        result: deferredResult(["a.md", "c.md"]),
        previousResumablePaths: ["a.md", "b.md"],
        noProgressContinuations: 1,
      }),
    );
    expect(grownWithResolvedPath).toMatchObject({
      continue: false,
      reason: "no-progress",
    });
  });

  it("stops at the absolute pass cap even while every pass settles unrelated work", () => {
    const atCap = decideSameVisibleSyncContinuation(continuationFacts({
      result: deferredResult(["hot.md"], { uploaded: 1 }),
      previousResumablePaths: ["hot.md"],
      noProgressContinuations: 0,
      passesCompleted: MAX_SAME_VISIBLE_SYNC_PASSES,
    }));
    expect(atCap).toMatchObject({ continue: false, reason: "pass-cap" });

    const belowCap = decideSameVisibleSyncContinuation(continuationFacts({
      result: deferredResult(["hot.md"], { uploaded: 1 }),
      previousResumablePaths: ["hot.md"],
      noProgressContinuations: 0,
      passesCompleted: MAX_SAME_VISIBLE_SYNC_PASSES - 1,
    }));
    expect(belowCap).toMatchObject({ continue: true });
  });

  it("never treats alternating disjoint deferred sets as progress", () => {
    const sets = [["c.md"], ["d.md", "e.md"], ["f.md"], ["g.md", "h.md"]];
    let previous: readonly string[] | null = ["a.md", "b.md"];
    let noProgress = 1;
    for (const paths of sets) {
      const decision = decideSameVisibleSyncContinuation(continuationFacts({
        result: deferredResult(paths),
        previousResumablePaths: previous,
        noProgressContinuations: noProgress,
        passesCompleted: 2,
      }));
      expect(decision).toMatchObject({
        continue: false,
        reason: "no-progress",
      });
      previous = decision.resumablePaths;
      noProgress = decision.noProgressContinuations;
    }
    expect(noProgress).toBe(1);
  });

  it("does not mistake RetryLater/breaker errors for deferred work", () => {
    const breaker = result({
      errors: 1,
      breakerDeferredErrors: 1,
      deferred: 0,
      runFacts: {
        termination: "normal",
        ordinaryPlanning: "entered",
        userFileChanges: "none",
      },
    });
    expect(decideSameVisibleSyncContinuation(
      continuationFacts({ result: breaker }),
    )).toMatchObject({ continue: false, reason: "incomplete-result" });

    const stuck = result({
      errors: 1,
      planningDeferredErrors: 1,
      deferred: 0,
    });
    expect(decideSameVisibleSyncContinuation(
      continuationFacts({ result: stuck }),
    )).toMatchObject({ continue: false, reason: "incomplete-result" });
  });
});

describe("blocking user decisions and plugin outcomes", () => {
  it("allows only the download-race row for a path proven resumable", () => {
    expect(hasBlockingUserDecisionPending({
      pendingConflicts: [],
      pendingRemoteDeletes: [],
      pendingIssues: [{ path: "hot.md", issueCode: "transfer-remote-moving" }],
    }, ["hot.md"])).toBe(false);
    expect(hasBlockingUserDecisionPending({
      pendingConflicts: [],
      pendingRemoteDeletes: [],
      pendingIssues: [{ path: "other.md", issueCode: "transfer-remote-moving" }],
    }, ["hot.md"])).toBe(true);
    expect(hasBlockingUserDecisionPending({
      pendingConflicts: [],
      pendingRemoteDeletes: [],
      pendingIssues: [{ path: "hot.md", issueCode: "scope-crossing" }],
    }, ["hot.md"])).toBe(true);
    expect(hasBlockingUserDecisionPending({
      pendingConflicts: [{}],
      pendingRemoteDeletes: [],
      pendingIssues: [],
    }, ["hot.md"])).toBe(true);
    expect(hasBlockingUserDecisionPending({
      pendingConflicts: [],
      pendingRemoteDeletes: [{}],
      pendingIssues: [],
    }, ["hot.md"])).toBe(true);
  });

  it("recognises every community-plugin outcome Main must persist before another pass", () => {
    expect(hasPendingCommunityPluginOutcome(result({
      communityPluginLocalIgnores: { files: ["a"], data: [] },
    }))).toBe(true);
    expect(hasPendingCommunityPluginOutcome(result({
      communityPluginRestoresCompleted: { files: [], data: ["a"] },
    }))).toBe(true);
    expect(hasPendingCommunityPluginOutcome(result({
      communityPluginJoinBlocks: [{ pluginId: "x", reason: "remote-bundle-missing" }],
    }))).toBe(true);
    expect(hasPendingCommunityPluginOutcome(result({
      communityPluginUploadDowngradesDeferred: ["x"],
    }))).toBe(true);
    expect(hasPendingCommunityPluginOutcome(result())).toBe(false);
  });
});

describe("same visible sync aggregation", () => {
  function metrics(uploadBytes: number, logicalBytes: number, busyMs: number, peak: number) {
    return {
      uploadBytes,
      uploadReadMs: uploadBytes / 10,
      activeUploads: 0,
      peakUploads: peak,
      fileTransfers: {
        upload: {
          ...createFileTransferMetrics(),
          started: 1,
          succeeded: 1,
          logicalBytes,
          busyMs,
          peakConcurrency: peak,
        },
        download: createFileTransferMetrics(),
      },
      mutationPersistence: {
        intentWrites: 0,
        receiptWrites: 0,
        checkpointOperations: 0,
        checkpointCommits: 0,
        checkpointFailures: 0,
        stagesMs: {
          intentPersist: 0,
          receiptPersist: 0,
          checkpointAncestorPublish: 0,
          checkpointV2Commit: 0,
          checkpointLedgerClear: 0,
          checkpointTotal: 0,
        },
      },
      automaticHandling: {
        policy: {
          autoDeleteLocalFiles: false,
          autoMergeText: false,
        },
        deleteLocal: { candidates: 0, completed: 0, failed: 0 },
        textMerge: {
          candidates: 0,
          completed: 0,
          keptManual: 0,
          failed: 0,
          cancelled: 0,
          manualReasons: {},
        },
        mergeRecovery: {
          records: 0,
          receiptCommitted: 0,
          notApplied: 0,
          remoteCommittedLocalRecovered: 0,
          remoteCommittedLocalPending: 0,
          unresolved: 0,
        },
        recoveryPendingAtEnd: { deleteLocal: 0, merge: 0 },
      },
    } as NonNullable<SyncResult["metrics"]>;
  }

  it("sums actions, time and bytes, takes the final residual, and stays incomplete when deferrals remain", () => {
    const first = result({
      uploaded: 1,
      foldersCreated: 1,
      deleted: 1,
      deferred: 2,
      resumableDeferredPaths: ["a.md", "b.md"],
      skippedLarge: 5,
      message: "result.deferred",
      runFacts: {
        termination: "normal",
        ordinaryPlanning: "entered",
        userFileChanges: "performed",
        timing: { startedAt: 1_000, durationMs: 100 },
        convergences: 1,
      },
      metrics: metrics(100, 100, 50, 2),
    });
    const second = result({
      downloaded: 2,
      deleted: 1,
      deferred: 0,
      skippedLarge: 2,
      message: "result.synced",
      runFacts: {
        termination: "normal",
        ordinaryPlanning: "entered",
        userFileChanges: "none",
        timing: { startedAt: 1_150, durationMs: 200 },
      },
      metrics: metrics(50, 50, 25, 1),
    });

    const aggregate = aggregateSameVisibleSyncPasses([first, second]);
    expect(aggregate).toMatchObject({
      success: true,
      uploaded: 1,
      downloaded: 2,
      foldersCreated: 1,
      deleted: 2,
      deferred: 0,
      errors: 0,
      conflicts: 0,
      skippedLarge: 2,
      message: "result.synced",
    });
    expect(aggregate.runFacts).toMatchObject({
      ordinaryPlanning: "entered",
      userFileChanges: "performed",
      timing: { startedAt: 1_000, durationMs: 350 },
      convergences: 1,
    });
    expect(aggregate.metrics).toMatchObject({
      uploadBytes: 150,
      peakUploads: 2,
      fileTransfers: {
        upload: {
          logicalBytes: 150,
          busyMs: 75,
          started: 2,
          succeeded: 2,
        },
      },
    });
    expect(isSyncResultFullyComplete(aggregate)).toBe(true);

    const residual = aggregateSameVisibleSyncPasses([
      first,
      deferredResult(["a.md"], {
        downloaded: 1,
        message: "result.deferred",
        runFacts: {
          termination: "normal",
          ordinaryPlanning: "entered",
          userFileChanges: "performed",
          timing: { startedAt: 1_150, durationMs: 200 },
        },
      }),
    ]);
    expect(residual).toMatchObject({
      success: true,
      deferred: 1,
      downloaded: 1,
      resumableDeferredPaths: ["a.md"],
    });
    expect(isSyncResultFullyComplete(residual)).toBe(false);
  });

  it("carries the previous resumable deferral when the final pass stops in retryable observation", () => {
    const first = deferredResult(["hot.md"], {
      uploaded: 1,
      message: "result.deferred",
      runFacts: {
        termination: "normal",
        ordinaryPlanning: "entered",
        userFileChanges: "performed",
        timing: { startedAt: 1_000, durationMs: 100 },
      },
    });
    const observed = result({
      success: false,
      errors: 1,
      uploaded: 0,
      downloaded: 0,
      deferred: 0,
      message: "result.remoteReadUnavailable",
      disposition: {
        kind: "retryable-observation",
        phase: "remotePrepare",
        code: "ordinary-remote-read-unavailable",
        retry: "next-sync",
        component: "ordinary-remote",
      },
      runFacts: {
        termination: "normal",
        ordinaryPlanning: "not-entered",
        userFileChanges: "unknown",
        timing: { startedAt: 1_150, durationMs: 200 },
      },
    });

    const aggregate = aggregateSameVisibleSyncPasses([first, observed]);

    expect(aggregate).toMatchObject({
      success: false,
      uploaded: 1,
      errors: 1,
      deferred: 1,
      resumableDeferredPaths: ["hot.md"],
      message: "result.remoteReadUnavailable",
      disposition: observed.disposition,
    });
    expect(aggregate.runFacts).toMatchObject({
      termination: "normal",
      ordinaryPlanning: "entered",
      userFileChanges: "performed",
      timing: { startedAt: 1_000, durationMs: 350 },
    });
  });

  it("carries prior deferrals across plan-review and other early final-pass stops", () => {
    const first = result({
      deferred: 2,
      resumableDeferredPaths: ["a.md", "b.md"],
      runFacts: {
        termination: "normal",
        ordinaryPlanning: "entered",
        userFileChanges: "none",
      },
    });
    const review = result({
      success: false,
      errors: 0,
      deferred: 0,
      message: "result.pausedForReview",
      runFacts: {
        termination: "normal",
        ordinaryPlanning: "entered",
        userFileChanges: "none",
        planReviewPaused: true,
      },
    });

    const aggregate = aggregateSameVisibleSyncPasses([first, review]);
    expect(aggregate).toMatchObject({
      success: false,
      deferred: 2,
      resumableDeferredPaths: ["a.md", "b.md"],
      message: "result.pausedForReview",
    });
    expect(aggregate.runFacts?.planReviewPaused).toBe(true);
  });

  it("keeps the final pass's own residual and adds only unresolved earlier paths", () => {
    const first = result({
      deferred: 2,
      resumableDeferredPaths: ["a.md", "b.md"],
      runFacts: {
        termination: "normal",
        ordinaryPlanning: "entered",
        userFileChanges: "none",
      },
    });
    // A failed final pass that did defer b.md (its own residual) but never
    // reproduced a.md must carry a.md as well, without double-counting b.md.
    const failed = deferredResult(["b.md"], {
      success: false,
      errors: 1,
      message: "result.partial",
      runFacts: {
        termination: "normal",
        ordinaryPlanning: "entered",
        userFileChanges: "none",
      },
    });

    const aggregate = aggregateSameVisibleSyncPasses([first, failed]);
    expect(aggregate).toMatchObject({
      success: false,
      errors: 1,
      deferred: 2,
      resumableDeferredPaths: ["b.md", "a.md"],
    });
  });

  it("does not carry resolved paths when the final pass completed normally", () => {
    const first = result({
      deferred: 2,
      resumableDeferredPaths: ["a.md", "b.md"],
      runFacts: {
        termination: "normal",
        ordinaryPlanning: "entered",
        userFileChanges: "none",
      },
    });
    const resolved = result({
      downloaded: 2,
      deferred: 0,
      message: "result.synced",
      runFacts: {
        termination: "normal",
        ordinaryPlanning: "entered",
        userFileChanges: "none",
      },
    });

    const aggregate = aggregateSameVisibleSyncPasses([first, resolved]);
    expect(aggregate).toMatchObject({
      success: true,
      downloaded: 2,
      deferred: 0,
    });
    expect(aggregate.resumableDeferredPaths).toBeUndefined();
    expect(isSyncResultFullyComplete(aggregate)).toBe(true);
  });

  it("returns the single pass unchanged and sums error families only when present", () => {
    const only = result();
    expect(aggregateSameVisibleSyncPasses([only])).toBe(only);

    const aggregate = aggregateSameVisibleSyncPasses([
      result({ errors: 1, breakerDeferredErrors: 1 }),
      result({ errors: 0 }),
    ]);
    expect(aggregate.errors).toBe(1);
    expect(aggregate.breakerDeferredErrors).toBe(1);
    expect(aggregate.success).toBe(false);
  });
});
