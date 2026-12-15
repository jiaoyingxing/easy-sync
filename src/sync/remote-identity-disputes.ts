import type { SyncScope } from "./types";
import { sameSyncScope } from "./types";

/**
 * F49 (2026-12-11): device-local proof records for a repeated remote identity
 * contradiction — the committed remote id is gone while a *different* live
 * object occupies the same path.
 *
 * F56 (2026-12-13) reuses the same store for the file-level delete-local guard:
 * the committed index says a file was deleted while the live cloud still holds
 * it (usually the same id). Both shapes mean "the incremental delta never
 * repaired the index", so both resolve through the same one-shot complete
 * snapshot instead of through a state write from the execution path.
 *
 * This module owns only the store's shape and pure transitions. It never reads
 * or writes plugin data: `StateManager` is the single writer and calls these
 * helpers inside its commit. The records never decide sync actions; they only
 * let the next round force one complete remote snapshot so the index stops
 * carrying a phantom identity (F49) or a phantom deletion (F56).
 *
 * Bounded on purpose: newest 20 entries, entries older than six hours pruned,
 * and one forced snapshot per (path, expected, observed) tuple. The tuple key
 * includes the observed id, so a genuinely new replacement can earn one more
 * snapshot while an actively changing cloud cannot loop full scans.
 */
export const REMOTE_IDENTITY_DISPUTE_MAX_ENTRIES = 20;
export const REMOTE_IDENTITY_DISPUTE_TTL_MS = 6 * 60 * 60 * 1000;

interface RemoteIdentityDisputeV1 {
  path: string;
  expectedRemoteId: string;
  observedRemoteId: string | null;
  rounds: number;
  /** Set when the one-shot complete snapshot was claimed for this tuple. */
  forcedAt: number | null;
  updatedAt: number;
}

export interface RemoteIdentityDisputeStoreV1 {
  schemaVersion: 1;
  scope: SyncScope;
  entries: RemoteIdentityDisputeV1[];
}

interface RemoteIdentityDisputeInputV1 {
  path: string;
  expectedRemoteId: string;
  observedRemoteId: string | null;
}

function remoteIdentityDisputeKey(
  path: string,
  expectedRemoteId: string,
  observedRemoteId: string | null,
): string {
  return `${path}\u0000${expectedRemoteId}\u0000${observedRemoteId ?? ""}`;
}

function isDisputeStoreForScope(
  raw: unknown,
  scope: Readonly<SyncScope>,
): boolean {
  const candidate = raw as Partial<RemoteIdentityDisputeStoreV1> | undefined;
  return Boolean(
    candidate
    && candidate.schemaVersion === 1
    && candidate.scope
    && Array.isArray(candidate.entries)
    && sameSyncScope(candidate.scope, scope),
  );
}

export function readRemoteIdentityDisputeStore(input: {
  raw: unknown;
  scope: Readonly<SyncScope>;
  now: number;
}): RemoteIdentityDisputeStoreV1 {
  if (!isDisputeStoreForScope(input.raw, input.scope)) {
    return { schemaVersion: 1, scope: { ...input.scope }, entries: [] };
  }
  const candidate = input.raw as Partial<RemoteIdentityDisputeStoreV1>;
  return {
    schemaVersion: 1,
    scope: candidate.scope!,
    entries: pruneRemoteIdentityDisputes(candidate.entries ?? [], input.now),
  };
}

function pruneRemoteIdentityDisputes(
  entries: readonly RemoteIdentityDisputeV1[],
  now: number,
): RemoteIdentityDisputeV1[] {
  return entries
    .filter((entry) =>
      entry
      && typeof entry.path === "string"
      && entry.path.length > 0
      && typeof entry.expectedRemoteId === "string"
      && entry.expectedRemoteId.length > 0
      && typeof entry.rounds === "number"
      && entry.rounds >= 1
      && typeof entry.updatedAt === "number"
      && now - entry.updatedAt <= REMOTE_IDENTITY_DISPUTE_TTL_MS)
    .sort((left, right) => left.updatedAt - right.updatedAt)
    .slice(-REMOTE_IDENTITY_DISPUTE_MAX_ENTRIES);
}

/** Bump the matching tuple (or add it) and keep the store bounded. */
export function recordRemoteIdentityDisputeInStore(input: {
  store: RemoteIdentityDisputeStoreV1;
  dispute: RemoteIdentityDisputeInputV1;
  now: number;
}): RemoteIdentityDisputeStoreV1 {
  const { dispute } = input;
  if (!dispute.path || !dispute.expectedRemoteId) return input.store;
  const key = remoteIdentityDisputeKey(
    dispute.path,
    dispute.expectedRemoteId,
    dispute.observedRemoteId,
  );
  const existing = input.store.entries.find((entry) =>
    remoteIdentityDisputeKey(
      entry.path,
      entry.expectedRemoteId,
      entry.observedRemoteId,
    ) === key);
  const entries = existing
    ? input.store.entries.map((entry) => entry === existing
      ? { ...entry, rounds: entry.rounds + 1, updatedAt: input.now }
      : entry)
    : [...input.store.entries, {
        path: dispute.path,
        expectedRemoteId: dispute.expectedRemoteId,
        observedRemoteId: dispute.observedRemoteId,
        rounds: 1,
        forcedAt: null,
        updatedAt: input.now,
      }];
  return {
    ...input.store,
    entries: pruneRemoteIdentityDisputes(entries, input.now),
  };
}

/**
 * Claim the one-shot complete snapshot for tuples proven on at least two
 * rounds. Marks the claimed tuples so the same contradiction never forces a
 * second scan; returns the paths for diagnostics.
 */
export function claimRemoteIdentityDisputesInStore(input: {
  store: RemoteIdentityDisputeStoreV1;
  now: number;
}): { store: RemoteIdentityDisputeStoreV1; paths: string[] } {
  const claimable = input.store.entries.filter((entry) =>
    entry.rounds >= 2 && entry.forcedAt === null);
  if (claimable.length === 0) return { store: input.store, paths: [] };
  const paths = [...new Set(claimable.map((entry) => entry.path))].sort();
  return {
    store: {
      ...input.store,
      entries: input.store.entries.map((entry) => claimable.includes(entry)
        ? { ...entry, forcedAt: input.now }
        : entry),
    },
    paths,
  };
}
