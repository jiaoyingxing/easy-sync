import { describe, expect, it } from "vitest";
import { readPlanningCommittedEnvelope } from "../src/sync/planning-envelope-snapshot";
import type { StateManager } from "../src/sync/state-manager";
import type { SyncStateEnvelopeV2 } from "../src/sync/state-envelope-v2";

const envelope = { meta: { commitSeq: 1 } } as unknown as SyncStateEnvelopeV2;

function seam(overrides: Partial<
  Pick<StateManager, "peekCommittedV2Envelope" | "getCommittedV2Envelope">
>) {
  return overrides as Pick<
    StateManager,
    "peekCommittedV2Envelope" | "getCommittedV2Envelope"
  >;
}

describe("planning committed-envelope snapshot", () => {
  it("prefers the live read-only view over a clone", () => {
    const seen: string[] = [];
    const state = seam({
      peekCommittedV2Envelope: () => {
        seen.push("peek");
        return envelope;
      },
      getCommittedV2Envelope: () => {
        seen.push("clone");
        return envelope;
      },
    });

    expect(readPlanningCommittedEnvelope(state)).toBe(envelope);
    expect(seen).toEqual(["peek"]);
  });

  it("falls back to getCommittedV2Envelope when peek is absent", () => {
    const state = seam({
      getCommittedV2Envelope: () => envelope,
    });

    expect(readPlanningCommittedEnvelope(state)).toBe(envelope);
  });

  it("returns null when the seam exposes neither reader", () => {
    expect(readPlanningCommittedEnvelope(seam({}))).toBeNull();
  });
});
