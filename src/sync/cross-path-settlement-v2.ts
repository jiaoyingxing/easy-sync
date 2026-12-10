/**
 * Cross-path identity conflict settlement.
 *
 * A cloud object the identity layer proved moved (`identityMovedTo`) can carry
 * a conflict at the tracked row's old path: this device's file still sits at
 * that path while the cloud version lives at the moved-to path. Settling it
 * means putting one of the two versions onto the identity's current location,
 * together with the local file that represents it.
 *
 * This module answers, from plain facts, WHAT the settlement is: which
 * direction's write chain wins, in what order it must act, and which path each
 * step touches. It performs no Vault, provider, state or mutation I/O and
 * receives no executor member (no port, no closures, no live handle) — the
 * executor observes the facts, runs the steps with the ordinary conflict write
 * helpers and builds the durable receipt. The receipt shape itself stays in
 * `identity-rename-v2` (`buildCrossPathMoveCheckpointV1`): one `moveLocal`
 * intent whose target is the moved-to path and whose source is the old path.
 */

import type {
  LocalFileEntry,
  RemoteFileEntry,
} from "./types";

export type CrossPathSettlementDirectionV1 = "local" | "remote";

/** The settlement's own decline vocabulary. These are not plan reasons: they
 *  name why this decision refused, and the executor maps each to its copy. */
export const CROSS_PATH_SETTLEMENT_DECLINE = {
  targetOccupied: "target-occupied",
  localChanged: "local-changed",
} as const;

/** Keep-local's ordered write chain: move the local file first, then publish
 *  its bytes. The move comes first so a refused conditional upload can be
 *  undone by moving back; nothing is left behind. */
type CrossPathLocalStepsV1 = readonly [
  { kind: "move-local"; from: string; to: string },
  {
    kind: "publish-local-bytes";
    /** The identity's current location (the moved-to path). */
    path: string;
    /** Conditional-upload preconditions: reviewed cloud version and object. */
    eTag: string;
    driveId: string;
    parentId?: string;
  },
];

/** Keep-remote's ordered write chain: archive, obtain the reviewed cloud
 *  bytes, materialize them at the moved-to path, then retire the old local
 *  copy. Archive precedes the retirement so a failed archive never loses the
 *  only local copy; materialization precedes it because a base anchor with no
 *  local file reads as a local deletion and would delete the cloud object on
 *  the next round. */
type CrossPathRemoteStepsV1 = readonly [
  { kind: "archive-local"; path: string },
  { kind: "download-cloud"; path: string },
  { kind: "materialize-cloud"; path: string },
  { kind: "delete-local"; path: string },
];

type CrossPathSettlementDeclineReasonV1 =
  (typeof CROSS_PATH_SETTLEMENT_DECLINE)[keyof typeof CROSS_PATH_SETTLEMENT_DECLINE];

type CrossPathSettlementPlanV1 =
  | { status: "declined"; reason: CrossPathSettlementDeclineReasonV1 }
  | { status: "settle"; direction: "local"; steps: CrossPathLocalStepsV1 }
  | { status: "settle"; direction: "remote"; steps: CrossPathRemoteStepsV1 };

interface CrossPathSettlementFactsV1 {
  direction: CrossPathSettlementDirectionV1;
  /** The reviewed conflict row's path (the identity's old tracked location). */
  path: string;
  /** The cloud identity's current location (`identityMovedTo`). */
  targetPath: string;
  local: LocalFileEntry;
  remote: RemoteFileEntry;
  /** A local file already at `targetPath` was never reviewed, so replacing it
   *  is not authorized by this decision: the settlement declines. */
  targetOccupied: boolean;
  /** The reviewed local bytes as they are right now (size + SHA-256), read by
   *  the caller only when keep-local needs this proof. */
  localProof: Readonly<{ size: number; hash: string }> | null;
}

/**
 * Decide one cross-path identity conflict from facts alone.
 *
 * The target location must stay free in both directions; then the two
 * directions differ only in which side wins and in the order above. A local
 * proof that no longer matches the reviewed version declines keep-local, so a
 * changed file is never published under the reviewed authorization.
 */
export function planCrossPathSettlementV1(
  facts: CrossPathSettlementFactsV1,
): CrossPathSettlementPlanV1 {
  if (facts.targetOccupied) {
    return { status: "declined", reason: CROSS_PATH_SETTLEMENT_DECLINE.targetOccupied };
  }
  if (facts.direction === "remote") {
    return {
      status: "settle",
      direction: "remote",
      steps: [
        { kind: "archive-local", path: facts.path },
        { kind: "download-cloud", path: facts.targetPath },
        { kind: "materialize-cloud", path: facts.targetPath },
        { kind: "delete-local", path: facts.path },
      ],
    };
  }
  const proof = facts.localProof;
  if (
    !proof
    || proof.size !== facts.local.size
    || proof.hash !== facts.local.hash
  ) {
    return { status: "declined", reason: CROSS_PATH_SETTLEMENT_DECLINE.localChanged };
  }
  return {
    status: "settle",
    direction: "local",
    steps: [
      { kind: "move-local", from: facts.path, to: facts.targetPath },
      {
        kind: "publish-local-bytes",
        path: facts.targetPath,
        eTag: facts.remote.eTag,
        driveId: facts.remote.driveId,
        parentId: facts.remote.parentId,
      },
    ],
  };
}
