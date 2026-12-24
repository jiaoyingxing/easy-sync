import { describe, expect, it } from "vitest";
import {
  hasResetBlockingMutationRecovery,
  hasUnresolvedMutationRecovery,
  hasUnsettledMutationRecovery,
  type MutationRecoveryGateFacts,
} from "../src/sync/mutation-recovery-gates";

const clean: MutationRecoveryGateFacts = {
  mutationLedger: [],
  mutationRecoveryQuarantine: [],
  hasMutationLedgerCorruption: false,
  hasMutationRecoveryQuarantineCorruption: false,
  hasV2StateLoadRecoveryBlock: false,
};

describe("mutation recovery gate predicates", () => {
  it.each([
    {
      name: "no recovery evidence",
      overrides: {},
      expected: { unsettled: false, unresolved: false, reset: false },
    },
    {
      name: "only a healthy quarantine record",
      overrides: { mutationRecoveryQuarantine: [{ operationId: "old" }] },
      // Healthy quarantine is append-only audit evidence, not pending work:
      // it must not block direction/settings, but reset still asks for it.
      expected: { unsettled: false, unresolved: true, reset: true },
    },
    {
      name: "one active ledger record",
      overrides: { mutationLedger: [{ intent: { operationId: "pending" } }] },
      expected: { unsettled: true, unresolved: true, reset: true },
    },
    {
      name: "a corrupt ledger",
      overrides: { hasMutationLedgerCorruption: true },
      expected: { unsettled: true, unresolved: true, reset: true },
    },
    {
      name: "a corrupt quarantine",
      overrides: { hasMutationRecoveryQuarantineCorruption: true },
      expected: { unsettled: true, unresolved: true, reset: true },
    },
    {
      name: "only a V2 state load block",
      overrides: { hasV2StateLoadRecoveryBlock: true },
      // Reset owns its own load-recovery chain and does not treat load block
      // alone as ledger evidence to dispose.
      expected: { unsettled: true, unresolved: true, reset: false },
    },
  ])("$name", ({ overrides, expected }) => {
    const facts = { ...clean, ...overrides };

    expect(hasUnsettledMutationRecovery(facts)).toBe(expected.unsettled);
    expect(hasUnresolvedMutationRecovery(facts)).toBe(expected.unresolved);
    expect(hasResetBlockingMutationRecovery(facts)).toBe(expected.reset);
  });

  it("treats omitted fields as no evidence (partial state doubles)", () => {
    expect(hasUnsettledMutationRecovery({})).toBe(false);
    expect(hasUnresolvedMutationRecovery({})).toBe(false);
    expect(hasResetBlockingMutationRecovery({})).toBe(false);
  });
});
