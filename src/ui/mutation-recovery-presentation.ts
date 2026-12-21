import type { LocaleStrings } from "../i18n/types";
import { manualResolutionExitAllowedFor } from "../sync/manual-resolution-entry";
import type {
  ManualMutationResolutionChoiceV1,
  ManualMutationResolutionSnapshotV1,
  MutationRecoveryBlockReason,
  MutationRecoveryHistory,
} from "../sync/types";

type MutationRecoveryDisplayKind =
  | "checking"
  | "waiting-network"
  | "blocked";

export interface MutationRecoveryDisplayState {
  kind: MutationRecoveryDisplayKind;
  total: number;
  settled: number;
  remaining: number;
  retryAt: number | null;
  firstPath: string | null;
  /** Display-only snapshot of unresolved paths, blocked record first.
   *  Optional so older callers/tests remain valid; the sidebar treats
   *  missing/empty as "path unavailable". */
  paths?: readonly string[];
  /** Display-only: scheduler exhausted. In-memory; never persisted. */
  exhausted?: boolean;
  blockReason: MutationRecoveryBlockReason | null;
  blockedOperationId: string | null;
  /** Synchronous path/intent eligibility only; no remote fact is inferred here. */
  manualResolutionAvailable?: boolean;
  /** True when the recovery block paused auto-sync (non-isolated block). */
  paused?: boolean;
}

type Translator = (
  key: string,
  params?: Record<string, string | number>,
) => string;

const BLOCK_REASON_KEYS: Record<
  MutationRecoveryBlockReason,
  keyof LocaleStrings
> = {
  "facts-changed": "mutationRecovery.reason.factsChanged",
  "scope-changed": "mutationRecovery.reason.scopeChanged",
  "account-changed": "mutationRecovery.reason.accountChanged",
  "evidence-corrupt": "mutationRecovery.reason.evidenceCorrupt",
  "state-unavailable": "mutationRecovery.reason.stateUnavailable",
  "automatic-budget-exhausted":
    "mutationRecovery.reason.automaticBudgetExhausted",
  unknown: "mutationRecovery.reason.unknown",
};

export function shouldAutoSettleIdenticalRecovery(
  snapshot: Readonly<ManualMutationResolutionSnapshotV1>,
): boolean {
  // Ordinary identical facts leave no keep-side decision for the user.
  // Whole-bundle reviews carry their own member-level identity semantics
  // and must keep their explicit confirmation flow.
  return snapshot.identical && snapshot.bundleReview === undefined;
}

interface OrdinaryResolutionAction {
  choice: ManualMutationResolutionChoiceV1;
  labelKey: keyof LocaleStrings;
  /** Shared footer-button variant: `cta` restores the file, `destructive-primary`
   *  removes the only surviving copy on one side (deletes user content), null
   *  keeps both directions neutral. Never a raw host class name — the phone
   *  host demotes the legacy warning class to a neutral fill. */
  variant: "cta" | "destructive-primary" | null;
}

/**
 * Action labels for the ordinary review (2026-10-25 user report; move-style
 * shapes added 2026-10-31).
 *
 * The old labels named the SIDE ("keep local" / "keep cloud"). That wording is
 * false as soon as the chosen side holds no file: "keeping" an empty side
 * deletes the copy on the other side, which is what a recovery review of a
 * vanished local download actually did. Labels therefore name the resulting
 * operation, and button colour names the consequence instead of the side.
 *
 * Both sides present keeps the side wording with an explicit "version" noun
 * (there "keep" is true and the decision is which version wins). Move records
 * use the same matrix over their two paths: identical content keeps the side
 * wording (a location choice with no data loss), diverged content uses the
 * version wording (the two-step settlement creates the winner on the other
 * side), and one surviving copy names the operation. Whole-bundle reviews keep
 * their own contract.
 *
 * DOM order is secondary first and the CTA last, matching
 * `addEasySyncFooterButton`; the host's mobile column-reverse then shows the
 * primary on top and the destructive action below it.
 */
export function resolveOrdinaryResolutionActions(
  snapshot: Readonly<ManualMutationResolutionSnapshotV1>,
): OrdinaryResolutionAction[] | null {
  if (snapshot.bundleReview !== undefined) return null;
  const available = (actions: OrdinaryResolutionAction[]) => actions.filter(
    (action) => (action.choice === "keep-local"
      ? snapshot.keepLocal.available
      : snapshot.keepRemote.available),
  );

  if (snapshot.sourcePath !== undefined) {
    const localPresent = snapshot.local.filter((fact) => fact.exists);
    const remotePresent = snapshot.remote.filter((fact) => fact.exists);
    if (localPresent.length === 1 && remotePresent.length === 1) {
      const sameContent = localPresent[0].hash === remotePresent[0].hash
        && localPresent[0].size === remotePresent[0].size;
      // Same surviving path on both sides (the move completed, only the bytes
      // diverged): there is no location decision, so the labels always name
      // the version. Different paths keep the location wording when the
      // content is identical (2026-11-11 field report).
      const locationChoice = localPresent[0].path !== remotePresent[0].path
        && sameContent;
      return available([
        {
          choice: "keep-local",
          labelKey: locationChoice
            ? "syncView.mutationResolution.keepLocal"
            : "syncView.mutationResolution.keepLocalVersion",
          variant: null,
        },
        {
          choice: "keep-remote",
          labelKey: locationChoice
            ? "syncView.mutationResolution.keepRemote"
            : "syncView.mutationResolution.keepRemoteVersion",
          variant: null,
        },
      ]);
    }
    if (localPresent.length === 0 && remotePresent.length === 1) {
      return available([
        {
          choice: "keep-local",
          labelKey: "syncView.mutationResolution.action.deleteRemote",
          variant: "destructive-primary",
        },
        {
          choice: "keep-remote",
          labelKey: "syncView.mutationResolution.action.download",
          variant: "cta",
        },
      ]);
    }
    if (remotePresent.length === 0 && localPresent.length === 1) {
      return available([
        {
          choice: "keep-remote",
          labelKey: "syncView.mutationResolution.action.deleteLocal",
          variant: "destructive-primary",
        },
        {
          choice: "keep-local",
          labelKey: "syncView.mutationResolution.action.upload",
          variant: "cta",
        },
      ]);
    }
    return null;
  }

  const local = snapshot.local[0];
  const remote = snapshot.remote[0];
  if (!local || !remote) return null;
  if (local.exists && remote.exists) {
    return [
      {
        choice: "keep-local",
        labelKey: "syncView.mutationResolution.keepLocalVersion",
        variant: null,
      },
      {
        choice: "keep-remote",
        labelKey: "syncView.mutationResolution.keepRemoteVersion",
        variant: null,
      },
    ];
  }
  if (!local.exists && remote.exists) {
    return [
      {
        choice: "keep-local",
        labelKey: "syncView.mutationResolution.action.deleteRemote",
        variant: "destructive-primary",
      },
      {
        choice: "keep-remote",
        labelKey: "syncView.mutationResolution.action.download",
        variant: "cta",
      },
    ];
  }
  if (local.exists && !remote.exists) {
    return [
      {
        choice: "keep-remote",
        labelKey: "syncView.mutationResolution.action.deleteLocal",
        variant: "destructive-primary",
      },
      {
        choice: "keep-local",
        labelKey: "syncView.mutationResolution.action.upload",
        variant: "cta",
      },
    ];
  }
  // Neither side holds the file: identical facts, settled before this surface.
  return null;
}

/**
 * Timestamp the paused status line names.
 *
 * A continuing recovery event rewrites its history row in place, and that row
 * keeps the original round's `endedAt` so its 耗时 stays that round's real
 * duration (F54, field report 2026-12-12). The moment the event was last
 * observed lives in `recovery.updatedAt`; "paused since" has to name that one,
 * otherwise the frozen `endedAt` would date the pause back to the round that
 * first recorded the event.
 */
export function resolvePausedStatusTimestamp(input: {
  autoSyncPaused: boolean;
  latestHistory?: {
    endedAt: number;
    recovery?: { updatedAt: number };
  };
  lastSyncTime: number;
}): number {
  if (!input.autoSyncPaused || !input.latestHistory) return input.lastSyncTime;
  return input.latestHistory.recovery?.updatedAt ?? input.latestHistory.endedAt;
}

export function mutationRecoveryBlockReasonText(
  reason: MutationRecoveryBlockReason | null | undefined,
  t: Translator,
): string {
  const key = BLOCK_REASON_KEYS[reason ?? "unknown"]
    ?? BLOCK_REASON_KEYS.unknown;
  return t(key);
}

export function mutationRecoveryStatusLabel(
  state: Readonly<MutationRecoveryDisplayState>,
  t: Translator,
): string {
  if (state.kind === "checking") return t("syncView.recovery.checking");
  // The scheduler's `exhausted` state stops automatic retries. `main` keeps
  // the legacy `waiting-network` kind for that snapshot (the sidebar already
  // overrides it at the top slot), so every carrier must apply the same
  // exhausted → blocked mapping here instead of promising a retry that will
  // never happen.
  if (state.exhausted === true || state.kind === "blocked") {
    return t("syncView.recovery.blocked");
  }
  return t("syncView.recovery.waitingNetwork");
}

export function mutationRecoveryTopStatusLabel(
  state: Readonly<MutationRecoveryDisplayState>,
  t: Translator,
): string {
  if (state.kind === "checking") {
    return t("syncView.recovery.checkingTop");
  }
  // Budget exhaustion is no longer an implicit network wait: the scheduler
  // has stopped automatic retries, so the row belongs to the blocked family.
  if (state.exhausted === true) {
    return t("syncView.recovery.blocked");
  }
  return mutationRecoveryStatusLabel(state, t);
}

interface MutationRecoveryBodyPresentation {
  summary: string;
  /** Paths this state chooses to show. V3–V6 deliberately return none. */
  paths: readonly string[];
  showFileList: boolean;
  nextStep: string | null;
  actionKey: keyof LocaleStrings | null;
  secondaryAction: "open-settings" | null;
}

export function mutationRecoveryPrimaryActionKey(
  state: Readonly<MutationRecoveryDisplayState>,
): keyof LocaleStrings | null {
  // Only real user actions survive the existence test: a keep-side review
  // for facts-changed ordinary-file records, and a scope-recovery retry for
  // scope-changed (a manual round re-runs scope recovery and can reach plan
  // review). Every other recovery state is honest status without a choice
  // button. The blocked-folder settlement deliberately has NO top-slot
  // button: its exit lives on the pending-list row / recovery-section body
  // next to the record itself (2026-09-13 UI 裁决), and folderSettleAvailable
  // only switches the next-step pointer below.
  if (
    state.kind === "blocked"
    && manualResolutionExitAllowedFor(state.blockReason)
    && state.manualResolutionAvailable === true
  ) {
    return "syncView.recovery.reviewDetails";
  }
  if (state.kind === "blocked" && state.blockReason === "scope-changed") {
    return "syncView.recovery.retryScopeRecovery";
  }
  return null;
}

/**
 * Body copy for one recovery state.
 *
 * `options.nonRetryable` (S4 终止判据接线, docs 2026-10-16 §六 S4): the blocked
 * record's facts were identical across two consecutive observed rounds and it
 * has no live exit, so the "temporarily cannot be confirmed automatically"
 * line is false — it is replaced by the one terminal diagnosis line. The
 * caller resolves that flag from the executor's verdict; no eligibility rule
 * is re-derived here, and every other state keeps its copy untouched.
 */
export function mutationRecoveryBodyPresentation(
  state: Readonly<MutationRecoveryDisplayState>,
  t: Translator,
  formatTime: (timestamp: number) => string,
): MutationRecoveryBodyPresentation {
  const paths = state.paths ?? [];
  const exhausted = state.exhausted === true;
  if (state.kind === "checking") {
    return {
      summary: t("syncView.recovery.summary.checking"),
      paths,
      showFileList: true,
      nextStep: null,
      actionKey: mutationRecoveryPrimaryActionKey(state),
      secondaryAction: null,
    };
  }
  if (state.kind === "waiting-network") {
    if (exhausted) {
      return {
        summary: t("syncView.recovery.body.exhausted"),
        paths: [],
        showFileList: false,
        nextStep: t("syncView.recovery.nextStep.blocked"),
        actionKey: null,
        secondaryAction: null,
      };
    }
    return {
      summary: state.retryAt === null
        ? t("syncView.recovery.summary.waitingNetwork")
        : t("syncView.recovery.summary.waitingNetworkAt", {
          time: formatTime(state.retryAt),
        }),
      paths,
      showFileList: true,
      nextStep: null,
      actionKey: null,
      secondaryAction: null,
    };
  }

  const actionKey = mutationRecoveryPrimaryActionKey(state);
  if (actionKey === "syncView.recovery.reviewDetails") {
    return {
      summary: t("syncView.recovery.body.review"),
      paths: [],
      showFileList: false,
      nextStep: null,
      actionKey,
      secondaryAction: null,
    };
  }
  if (state.blockReason === "scope-changed") {
    return {
      summary: t("syncView.recovery.body.scopeChanged"),
      paths: [],
      showFileList: false,
      nextStep: t("syncView.recovery.nextStep.scope"),
      actionKey,
      secondaryAction: null,
    };
  }
  if (state.blockReason === "account-changed") {
    return {
      summary: t("syncView.recovery.body.accountChanged"),
      paths: [],
      showFileList: false,
      nextStep: t("syncView.recovery.nextStep.accountChanged"),
      actionKey,
      secondaryAction: "open-settings",
    };
  }
  return {
    summary: t("syncView.recovery.summary.interrupted"),
    paths,
    showFileList: true,
    nextStep: t("syncView.recovery.nextStep.blocked"),
    actionKey,
    secondaryAction: null,
  };
}

export function mutationRecoveryStatusDetail(
  state: Readonly<MutationRecoveryDisplayState>,
  t: Translator,
  formatTime: (timestamp: number) => string,
): string {
  if (state.exhausted === true && state.kind !== "checking") {
    // A retry timestamp may still ride on the legacy waiting-network snapshot,
    // but no automatic retry is scheduled after exhaustion: report the stable
    // block reason and affected count, never "next check at …".
    const reason = mutationRecoveryBlockReasonText(
      state.blockReason ?? "automatic-budget-exhausted",
      t,
    );
    return state.firstPath
      ? t("syncView.recovery.detail.blockedPath", {
          reason,
          remaining: state.remaining,
          path: state.firstPath,
        })
      : t("syncView.recovery.detail.blocked", {
          reason,
          remaining: state.remaining,
        });
  }
  if (state.kind === "waiting-network" && state.retryAt !== null) {
    return t("syncView.recovery.detail.retryAt", {
      remaining: state.remaining,
      time: formatTime(state.retryAt),
    });
  }
  if (state.kind === "blocked") {
    const reason = mutationRecoveryBlockReasonText(state.blockReason, t);
    return state.firstPath
      ? t("syncView.recovery.detail.blockedPath", {
          reason,
          remaining: state.remaining,
          path: state.firstPath,
        })
      : t("syncView.recovery.detail.blocked", {
          reason,
          remaining: state.remaining,
        });
  }
  return t("syncView.recovery.detail.pending", {
    remaining: state.remaining,
  });
}

export function formatMutationRecoveryHistory(
  recovery: Readonly<MutationRecoveryHistory>,
  t: Translator,
): string {
  switch (recovery.state) {
    case "waiting-network":
      return t("syncView.history.recovery.waitingNetwork", {
        remaining: recovery.remaining,
        total: recovery.total,
      });
    case "recovered":
      return t("syncView.history.recovery.recovered", {
        settled: recovery.settled,
      });
    case "blocked":
      return t("syncView.history.recovery.blocked", {
        reason: mutationRecoveryBlockReasonText(recovery.blockReason, t),
        remaining: recovery.remaining,
      });
    default:
      return t("syncView.history.recovery.blocked", {
        reason: mutationRecoveryBlockReasonText("unknown", t),
        remaining: Number.isFinite(recovery.remaining)
          ? recovery.remaining
          : 1,
      });
  }
}
