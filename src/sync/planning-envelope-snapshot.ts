import type { StateManager } from "./state-manager";
import type { SyncStateEnvelopeV2 } from "./state-envelope-v2";

/**
 * Committed-envelope read for planning (knife 1e, 2026-12-11).
 *
 * The planning window only ever *reads* the committed envelope: convergence
 * passes build successor envelopes, the plan builder projects facts, and the
 * sealer compares snapshots. The state manager replaces `v2Envelope` as a whole
 * and never mutates a published object graph, so the live read-only view is an
 * equivalent snapshot and avoids a whole-envelope `structuredClone` per site.
 *
 * The clone fallback exists for tests and legacy state seams that only provide
 * `getCommittedV2Envelope`; production always takes the peek path.
 *
 * Callers must not mutate the returned object or anything reachable from it,
 * and must not treat it as "current" after an await that may publish a
 * successor — read a fresh view instead.
 */
export function readPlanningCommittedEnvelope(
  state: Pick<
    StateManager,
    "peekCommittedV2Envelope" | "getCommittedV2Envelope"
  >,
): SyncStateEnvelopeV2 | null {
  const seam = state as Partial<
    Pick<StateManager, "peekCommittedV2Envelope" | "getCommittedV2Envelope">
  >;
  if (typeof seam.peekCommittedV2Envelope === "function") {
    return seam.peekCommittedV2Envelope();
  }
  if (typeof seam.getCommittedV2Envelope === "function") {
    return seam.getCommittedV2Envelope();
  }
  return null;
}
