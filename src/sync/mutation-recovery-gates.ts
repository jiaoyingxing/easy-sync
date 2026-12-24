/**
 * Mutation-recovery gate predicates read by the assembly root.
 *
 * The three callers deliberately treat a healthy recovery-quarantine record
 * differently; that difference is a contract, not drift:
 * - Direction/settings switches only block on active or unreadable recovery
 *   evidence. A healthy quarantine record is append-only audit evidence that
 *   already left the active ledger and is never replayed or mutated by a
 *   recovery round, so it does not block later sync or settings changes
 *   (`DECISIONS` quarantine contract, 2026-07-27).
 * - Reset and the strict account-binding check still count that healthy
 *   quarantine as unresolved evidence: reset needs an explicit disposition of
 *   the evidence, and a strict binding check must not ignore records bound to
 *   the previous account/scope.
 * - Corrupt ledger/quarantine state and a V2 state load block block all gates.
 *
 * Read-only predicates: they never write back to the ledger or move a
 * quarantine record back into it.
 */
export interface MutationRecoveryGateFacts {
  mutationLedger?: readonly unknown[];
  mutationRecoveryQuarantine?: readonly unknown[];
  hasMutationLedgerCorruption?: boolean;
  hasMutationRecoveryQuarantineCorruption?: boolean;
  hasV2StateLoadRecoveryBlock?: boolean;
}

function hasActiveLedger(facts: MutationRecoveryGateFacts): boolean {
  return (facts.mutationLedger?.length ?? 0) > 0;
}

function hasHealthyQuarantine(facts: MutationRecoveryGateFacts): boolean {
  return (facts.mutationRecoveryQuarantine?.length ?? 0) > 0;
}

function hasCorruptRecoveryEvidence(facts: MutationRecoveryGateFacts): boolean {
  return Boolean(facts.hasMutationLedgerCorruption)
    || Boolean(facts.hasMutationRecoveryQuarantineCorruption);
}

/** 未结算恢复：仍会阻断方向/范围设置切换；健康隔离记录不算。 */
export function hasUnsettledMutationRecovery(
  facts: MutationRecoveryGateFacts,
): boolean {
  return hasActiveLedger(facts)
    || hasCorruptRecoveryEvidence(facts)
    || Boolean(facts.hasV2StateLoadRecoveryBlock);
}

/** 严格账号绑定仍把健康的隔离记录视为需要重新确认的未解决证据。 */
export function hasUnresolvedMutationRecovery(
  facts: MutationRecoveryGateFacts,
): boolean {
  return hasUnsettledMutationRecovery(facts) || hasHealthyQuarantine(facts);
}

/** 重置会要求显式处置健康隔离证据；V2 载入阻塞由重置自身的恢复链处理。 */
export function hasResetBlockingMutationRecovery(
  facts: MutationRecoveryGateFacts,
): boolean {
  return hasActiveLedger(facts)
    || hasCorruptRecoveryEvidence(facts)
    || hasHealthyQuarantine(facts);
}
