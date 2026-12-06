import {
  ANCESTOR_HISTORY_RETENTION_MS,
  MAX_ANCESTOR_HISTORY_VERSIONS,
  type SyncAnchorV2,
  type SyncAncestorVersionV2,
} from "./state-envelope-v2";

/**
 * Advance the bounded local-history list when an anchor moves to a new
 * confirmed content version.
 *
 * Only a baseline that actually matched the prior `contentHash` is recorded;
 * a stale `ancestorHash` left by an older recovery path is not history. The
 * list is deduped by hash, the current hash is removed (A→B→A must not show
 * the current version as history), and entries older than the retention window
 * are dropped. An unchanged content version keeps (and prunes) the list.
 */
export function advanceAncestorHistoryV2(
  prior: Pick<
    SyncAnchorV2,
    | "contentHash"
    | "ancestorHash"
    | "size"
    | "confirmedAt"
    | "previousAncestorHashes"
  > | undefined,
  nextContentHash: string,
  now: number,
): SyncAncestorVersionV2[] | undefined {
  if (!prior) return undefined;
  const cutoff = now - ANCESTOR_HISTORY_RETENTION_MS;
  const existing = (prior.previousAncestorHashes ?? [])
    .filter((entry) => entry.at >= cutoff);
  if (prior.contentHash === nextContentHash) {
    return existing.length > 0 ? existing : undefined;
  }
  const additions = typeof prior.ancestorHash === "string"
    && prior.ancestorHash === prior.contentHash
    ? [{ hash: prior.ancestorHash, size: prior.size, at: prior.confirmedAt }]
    : [];
  const merged = [...existing, ...additions]
    .filter((entry) => entry.hash !== nextContentHash)
    .sort((left, right) => right.at - left.at);
  const history: SyncAncestorVersionV2[] = [];
  const seen = new Set<string>();
  for (const entry of merged) {
    if (seen.has(entry.hash)) continue;
    seen.add(entry.hash);
    history.push(entry);
    if (history.length >= MAX_ANCESTOR_HISTORY_VERSIONS) break;
  }
  return history.length > 0 ? history : undefined;
}
