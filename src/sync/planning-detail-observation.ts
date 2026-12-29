/**
 * Planning-phase cost detail for `sync run phase summary` (knife 0, 2026-12-11).
 *
 * The summary historically reported one `planning` bucket. This observation
 * splits that bucket into the pre-plan convergence passes, the plan pipeline
 * (step13/14/15), the review/preview/activation segment and the envelope read
 * costs (whole-envelope clones, validation and path-projection cache hits).
 * It is diagnostic-only: no value feeds a planning decision, and every entry is
 * a stage name, a millisecond count or a boolean — never a path or content.
 */
interface PlanningPassDetailV1 {
  name: string;
  ms: number;
  /** The pass committed a state-only fix (envelope or device-local hint state). */
  changed: boolean;
}

interface PlanningEnvelopeReadDetailV1 {
  clones: number;
  cloneMs: number;
  validateHits: number;
  validateMisses: number;
  projectionHits: number;
  projectionMisses: number;
}

interface PlanningDetailSnapshotV1 {
  schemaVersion: 1;
  passes: PlanningPassDetailV1[];
  /** Named planning segments (step13, step14, step15, review, persistence…). */
  phasesMs: Record<string, number>;
  planBuild: {
    calls: number;
    ms: number;
    settlementMs: number;
    settlementRetired: number;
  };
  envelope: PlanningEnvelopeReadDetailV1;
}

/** Mutable per-round collector; snapshotted once in `finishRound`. */
export class PlanningDetailObservation {
  private readonly passes: PlanningPassDetailV1[] = [];
  private readonly phasesMs: Record<string, number> = {};
  private planBuildCalls = 0;
  private planBuildMs = 0;
  private settlementMs = 0;
  private settlementRetired = 0;

  recordPass(name: string, startedAt: number, changed: boolean): void {
    this.passes.push({
      name,
      ms: roundMs(performance.now() - startedAt),
      changed,
    });
  }

  recordPhase(name: string, startedAt: number): void {
    this.phasesMs[name] = roundMs(performance.now() - startedAt);
  }

  recordPlanBuild(startedAt: number): void {
    this.planBuildCalls += 1;
    this.planBuildMs += performance.now() - startedAt;
  }

  recordSettlement(startedAt: number, retired: number): void {
    this.settlementMs += performance.now() - startedAt;
    this.settlementRetired += retired;
  }

  snapshot(envelope: PlanningEnvelopeReadDetailV1): PlanningDetailSnapshotV1 {
    return {
      schemaVersion: 1,
      passes: this.passes,
      phasesMs: this.phasesMs,
      planBuild: {
        calls: this.planBuildCalls,
        ms: roundMs(this.planBuildMs),
        settlementMs: roundMs(this.settlementMs),
        settlementRetired: this.settlementRetired,
      },
      envelope: {
        ...envelope,
        cloneMs: roundMs(envelope.cloneMs),
      },
    };
  }
}

function roundMs(value: number): number {
  return Number(value.toFixed(1));
}
