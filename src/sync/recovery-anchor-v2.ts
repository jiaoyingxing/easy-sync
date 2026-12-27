import { advanceAncestorHistoryV2 } from "./ancestor-history-v2";
import {
  normalizeVaultPathKey,
  resetVaultPathKeyCache,
} from "../obsidian-compat";
import type {
  RemoteIndexProjectionV2,
  RemoteNodeV2,
} from "./remote-index-v2";
import {
  advanceRemoteIdentityLineageV2,
  type SyncAnchorV2,
} from "./state-envelope-v2";

/** Pure anchor primitives shared by the two capability-free recovery builders. */
export function applyVerifiedRemoteHashes(
  projection: RemoteIndexProjectionV2,
  hashes: Readonly<Record<string, string>>,
): boolean {
  for (const [id, rawHash] of Object.entries(hashes)) {
    const node = projection.index.itemsById[id];
    const hash = rawHash.toLowerCase();
    if (!node || node.kind !== "file" || !isSha256(hash)) return false;
    if (node.contentHash && node.contentHash !== hash) return false;
    node.contentHash = hash;
  }
  return true;
}

export function refreshedFileAnchor(
  prior: SyncAnchorV2,
  remote: RemoteNodeV2,
  path: string,
  contentHash: string,
  size: number,
  now: number,
): SyncAnchorV2 {
  const contentChanged = prior.contentHash !== contentHash;
  const previousAncestorHashes = advanceAncestorHistoryV2(
    prior,
    contentHash,
    now,
  );
  const next: SyncAnchorV2 = {
    ...structuredClone(prior),
    remoteId: remote.id,
    lastPath: path,
    contentHash,
    size,
    remoteETag: remote.eTag,
    remoteCTag: remote.cTag,
    remoteIdentityLineage: advanceRemoteIdentityLineageV2(prior, {
      remoteId: remote.id,
      path,
      contentHash,
      size,
      remoteETag: remote.eTag,
      confirmedAt: now,
      confirmedBy: "equal-read",
    }),
    confirmedAt: now,
    confirmedBy: "equal-read",
  };
  if (previousAncestorHashes) {
    next.previousAncestorHashes = previousAncestorHashes;
  } else {
    delete next.previousAncestorHashes;
  }
  // A changed content version cannot keep the old baseline reference; the
  // round-tail backfill repopulates it from the verified local bytes.
  if (contentChanged) delete next.ancestorHash;
  return next;
}

export function exactNodeEquality(
  remote: RemoteNodeV2,
  hash: string,
  size: number,
): boolean {
  return remote.kind === "file"
    && remote.contentHash === hash.toLowerCase()
    && remote.size === size;
}

/**
 * Fold a path the way every identity comparison in planning expects
 * (NFC + `en-US` locale lower-case).
 *
 * Knife 1d (2026-12-11): the pre-plan convergence passes, identity-rename
 * planning and the canonical plan each fold the same committed paths on every
 * round; long CJK paths make `toLocaleLowerCase` expensive enough that the
 * repeated work is measurable. The fold is a pure function of the path string,
 * so results are cached per path; the executor clears the cache at the start of
 * each planning phase to keep the table bounded by one round's live paths
 * instead of growing with every rename in the session.
 *
 * 2026-12-26: the table is the shared one in `normalizeVaultPathKey`, so the
 * two folds that answer the same question for vault paths cost one fold.
 * A backslash is the only input they disagree on (the vault key maps it to
 * "/"), so that case stays on the uncached formula.
 */
export function identityPath(path: string): string {
  return path.includes("\\")
    ? path.normalize("NFC").toLocaleLowerCase("en-US")
    : normalizeVaultPathKey(path);
}

/** Drop the per-round identity-path fold table (executor planning entry). */
export function resetIdentityPathCache(): void {
  resetVaultPathKeyCache();
}

export function uniqueAnchorId<T>(
  preferred: string,
  record: Readonly<Record<string, T>>,
): string {
  if (!(preferred in record)) return preferred;
  let suffix = 2;
  while (`${preferred}:${suffix}` in record) suffix++;
  return `${preferred}:${suffix}`;
}

export function sortRecord<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(
    Object.entries(record).sort(([left], [right]) =>
      left.localeCompare(right)),
  );
}

function isSha256(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value);
}
