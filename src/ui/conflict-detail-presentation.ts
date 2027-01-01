/**
 * Conflict detail presentation policy.
 *
 * This module is the single mapping owner between comparison evidence and
 * user-facing copy keys. It does not perform I/O, render DOM, or decide which
 * conflict action is safe to execute.
 */

import type {
  DisplayDiffResult,
} from "../diff-engine";
import { PLAN_REASON } from "../sync/plan-reason";

type Translate = (
  key: string,
  params?: Record<string, string | number>,
) => string;

/**
 * Decide whether the conflict detail may fetch the remote side on open.
 *
 * A known finite size above the text-diff budget cannot produce a line diff,
 * so the download is deferred to the explicit "check content" action. A
 * missing or non-finite size keeps the existing best-effort auto-download.
 */
export function shouldAutoLoadRemoteComparison(
  remoteSize: number | null | undefined,
  limit: number,
): boolean {
  if (remoteSize == null || !Number.isFinite(remoteSize)) return true;
  return remoteSize <= limit;
}

/**
 * Decide whether the conflict's local side is known absent.
 *
 * A conflict whose local side is already deleted has no local bytes to read:
 * the comparison must start from an empty local side instead of treating the
 * read failure as "local unreadable", which used to hide the remote content
 * the user opened the detail modal to see. A conflict that still carries a
 * local fact keeps the honest read-failure path.
 */
export function conflictHasMissingLocalSide(
  item: { local?: unknown; remote?: unknown },
): boolean {
  return item.local === undefined && item.remote !== undefined;
}

/**
 * Decide whether the detail footer offers "同时保留" in place of the ordinary
 * defer action. It is a two-sided, two-way, ordinary-user-file action: a
 * delete/modify conflict has no second file to copy, one-way mode already has
 * its own local-change copy path, and plugin/config surfaces must never gain a
 * copy inside their controlled directories.
 *
 * The copy-creating keep-both uses the provider-neutral download → same-folder
 * copy → upload chain, currently verified for OneDrive and WebDAV. The active
 * cloud's provider gates that ordinary path, so an unverified provider keeps
 * the defer action instead of failing after the click. A cross-path identity
 * conflict carries `identityMovedTo`: its keep-both only retires the tracking
 * identity (zero content writes, `settleCrossPathKeepBoth`), so it stays
 * provider-agnostic and offered everywhere.
 */
const CONFLICT_KEEP_BOTH_COPY_PROVIDERS: ReadonlySet<string> = new Set([
  "onedrive",
  "webdav",
]);

export function canOfferConflictKeepBoth(input: {
  hasLocal: boolean;
  hasRemote: boolean;
  twoWay: boolean;
  excludedPath: boolean;
  provider: string;
  identityMovedTo?: boolean;
}): boolean {
  return input.hasLocal
    && input.hasRemote
    && input.twoWay
    && !input.excludedPath
    && (CONFLICT_KEEP_BOTH_COPY_PROVIDERS.has(input.provider)
      || input.identityMovedTo === true);
}

export type ConflictDetailSummaryEvidence =
  | { kind: "comparison-unavailable" }
  | { kind: "reason" }
  | { kind: "content-different" }
  | { kind: "bytes-different-no-line-diff" }
  | { kind: "text-diff"; diff: DisplayDiffResult };

type ConflictActionLabelKey =
  | "syncView.conflict.keepLocal"
  | "syncView.conflict.keepRemote"
  | "syncView.mutationResolution.action.upload"
  | "syncView.mutationResolution.action.download"
  | "syncView.mutationResolution.action.deleteLocal"
  | "syncView.mutationResolution.action.deleteRemote";

export interface ConflictSideActionPresentation {
  labelKey: ConflictActionLabelKey;
  chipTone: "accent" | "warning";
  detailVariant: "cta" | "destructive-primary" | null;
  detailClassName:
    | "easy-sync-detail-action-local"
    | "easy-sync-detail-action-remote"
    | null;
}

interface ConflictActionPresentation {
  keepLocal: ConflictSideActionPresentation;
  keepRemote: ConflictSideActionPresentation;
  showKeepConsequence: boolean;
}

/**
 * Name the two conflict decisions by what they actually do.
 *
 * Both sides present: the decision is which version wins, so the existing
 * "保留本机 / 保留云端" wording and side tints stay. One side absent: "保留"
 * would describe an empty side as if a file were kept; the action really
 * uploads, downloads or deletes the only remaining copy, so the buttons reuse
 * the mutation-resolution operation names and action-true variants. The
 * generic "other side will be overwritten" sentence is also suppressed there
 * because nothing is overwritten. Neither side present keeps the historical
 * fallback for a stale row.
 */
export function resolveConflictActionPresentation(input: {
  hasLocal: boolean;
  hasRemote: boolean;
}): ConflictActionPresentation {
  if (input.hasLocal && !input.hasRemote) {
    return {
      keepLocal: {
        labelKey: "syncView.mutationResolution.action.upload",
        chipTone: "accent",
        detailVariant: "cta",
        detailClassName: null,
      },
      keepRemote: {
        labelKey: "syncView.mutationResolution.action.deleteLocal",
        chipTone: "warning",
        detailVariant: "destructive-primary",
        detailClassName: null,
      },
      showKeepConsequence: false,
    };
  }
  if (!input.hasLocal && input.hasRemote) {
    return {
      keepLocal: {
        labelKey: "syncView.mutationResolution.action.deleteRemote",
        chipTone: "warning",
        detailVariant: "destructive-primary",
        detailClassName: null,
      },
      keepRemote: {
        labelKey: "syncView.mutationResolution.action.download",
        chipTone: "accent",
        detailVariant: "cta",
        detailClassName: null,
      },
      showKeepConsequence: false,
    };
  }
  return {
    keepLocal: {
      labelKey: "syncView.conflict.keepLocal",
      chipTone: "accent",
      detailVariant: null,
      detailClassName: "easy-sync-detail-action-local",
    },
    keepRemote: {
      labelKey: "syncView.conflict.keepRemote",
      chipTone: "accent",
      detailVariant: null,
      detailClassName: "easy-sync-detail-action-remote",
    },
    showKeepConsequence: true,
  };
}

function summarizeConflictReason(
  reason: string | undefined,
  t: Translate,
  fallbackKey: string,
): string {
  if (reason === PLAN_REASON.bothSidesModified) {
    return t("conflictDetail.summaryBothModified");
  }
  return reason ? t(reason) : t(fallbackKey);
}

function summarizeDifferentContent(
  reason: string | undefined,
  t: Translate,
): string {
  if (reason === PLAN_REASON.newFileBothSides) {
    return t("conflictDetail.summaryBothExistDifferent");
  }
  return summarizeConflictReason(reason, t, "conflictDetail.summaryDifferent");
}

/** Select one honest headline from the current phase, evidence, and plan reason. */
export function summarizeConflictDetail(
  evidence: ConflictDetailSummaryEvidence,
  reason: string | undefined,
  t: Translate,
): string {
  if (evidence.kind === "comparison-unavailable") {
    return t("conflictDetail.summaryComparisonUnavailable");
  }
  if (evidence.kind === "bytes-different-no-line-diff") {
    return t("conflictDetail.summaryBytesDifferentNoLineDiff");
  }
  if (evidence.kind === "reason") {
    return summarizeConflictReason(reason, t, "syncView.conflict.defaultReason");
  }
  if (evidence.kind === "content-different") {
    return summarizeDifferentContent(reason, t);
  }

  const { diff } = evidence;
  if (diff.complete && diff.removedCount > 0 && diff.addedCount === 0) {
    return t("conflictDetail.summaryLocalExtra", {
      count: diff.removedCount,
    });
  }
  if (diff.complete && diff.addedCount > 0 && diff.removedCount === 0) {
    return t("conflictDetail.summaryRemoteExtra", {
      count: diff.addedCount,
    });
  }
  return summarizeDifferentContent(reason, t);
}
