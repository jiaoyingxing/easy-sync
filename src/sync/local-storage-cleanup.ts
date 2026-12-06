/**
 * Device-local maintenance for the plugin's hidden config tree.
 *
 * Obsidian's Vault index never contains `.obsidian`, so `vault.getFiles()`
 * cannot see any of this. Every walk here starts from a path derived by
 * `getEasySyncPaths` (or a book-scoped runtime under it) and uses the vault
 * adapter's `list`/`stat`/`remove`, the same mobile-safe mechanism the
 * storage-cleanup reference uses for the config tree.
 *
 * Cost discipline:
 * - `list` is cheap; `stat` is not. Runtime walks stat only files whose path
 *   can actually be cleaned, and ancestor walks stat only objects that are
 *   both unreachable and outside the pending-conflict protection set. The
 *   common healthy vault therefore stats zero ancestors.
 * - Ancestor deletions are bounded per run; the rest stay protected by the
 *   grace set and are retried on the next maintenance run.
 * - Unknown files, user archives, logs and state are never touched.
 */

import type { DataAdapter } from "obsidian";
import { AncestorStoreV2 } from "./ancestor-store-v2";
import { LocalRecoveryJournal } from "./local-recovery-journal";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** User-decided resume window for interrupted downloads. */
export const DOWNLOAD_TEMP_TTL_MS = 7 * DAY;
/** Crash leftovers of one completed transaction (restore/archive staging). */
export const TRANSACTION_TEMP_TTL_MS = 24 * HOUR;
/** Existing conflict-preview prune window; also the backstop here. */
export const CONFLICT_PREVIEW_TTL_MS = HOUR;
/** These caches are invalid after 1 h / 5 min; one day is a safe cleanup floor. */
export const INVALID_CACHE_TTL_MS = 24 * HOUR;
/** Age grace for unreferenced ancestor objects. */
export const ANCESTOR_ORPHAN_TTL_MS = 7 * DAY;
/**
 * Per-run deletion cap. One healthy round should never spend an unbounded
 * amount of time deleting a pathological backlog; the remainder is protected
 * again by the grace set and retried on the next run.
 */
const MAX_ANCESTOR_DELETIONS_PER_RUN = 1_000;

const MAX_SCAN_DEPTH = 64;
const MAX_SCAN_ERRORS = 50;

const DOWNLOAD_TEMP_NAME = /\.part(?:\.resume\.json|\.ready|\.receipt-ready|\.merge-ready)?$/;
const ANCESTOR_OBJECT_NAME = /^([a-f0-9]{64})\.txt$/i;
const ANCESTOR_STAGED_NAME = /^\.[a-f0-9]{64}\.next$/i;

export interface RuntimeCleanupRoot {
  /** Adapter path of one `runtime/` directory. */
  runtimeDir: string;
  /**
   * Inactive cloud books keep their recovery journal and merge payloads:
   * only their temporary and invalid-cache families are cleaned.
   */
  mode: "active" | "inactive";
}

interface AncestorCleanupPaths {
  directory: string;
}

interface LocalStorageCleanupInput {
  adapter: DataAdapter;
  runtimeRoots: readonly RuntimeCleanupRoot[];
  /** Legacy self-sync conflict staging (`<pluginDir>/tmp/local-archive`). */
  legacyLocalArchiveDir?: string;
  ancestorPaths?: AncestorCleanupPaths;
  /** Current committed anchors' `ancestorHash` values, any casing. */
  reachableAncestorHashes?: ReadonlySet<string>;
  /** Pending-conflict decision/evidence ancestor hashes, any casing. */
  protectedAncestorHashes?: ReadonlySet<string>;
  /** `<operationId>|<hash>|<size>` of merge intents still in the ledger. */
  pendingMergeKeys?: ReadonlySet<string>;
  /** True when any merge intent exists, even without a usable target. */
  hasAnyPendingMerge?: boolean;
  /** Test seam; defaults to `MAX_ANCESTOR_DELETIONS_PER_RUN`. */
  maxAncestorDeletions?: number;
  now?: number;
}

interface RuntimeCleanupSummary {
  scannedFiles: number;
  removedFiles: number;
  freedBytes: number;
  failures: number;
}

interface AncestorCleanupSummary {
  scannedFiles: number;
  removedFiles: number;
  freedBytes: number;
  stagedRemoved: number;
  deferredFiles: number;
  failures: number;
  skippedReason?: string;
}

export interface LocalStorageCleanupResult {
  runtime: RuntimeCleanupSummary;
  ancestors: AncestorCleanupSummary;
}

interface StatLike {
  mtime: number;
  size: number;
}

interface ListedFile {
  path: string;
  relativePath: string;
}

interface ScanState {
  failures: number;
}

/** Deduplicate roots; an active copy wins over an inactive copy. */
export function mergeRuntimeCleanupRoots(
  roots: readonly RuntimeCleanupRoot[],
): RuntimeCleanupRoot[] {
  const byPath = new Map<string, RuntimeCleanupRoot>();
  for (const root of roots) {
    const runtimeDir = normalizePath(root.runtimeDir);
    const existing = byPath.get(runtimeDir);
    if (!existing || (existing.mode === "inactive" && root.mode === "active")) {
      byPath.set(runtimeDir, { runtimeDir, mode: root.mode });
    }
  }
  return [...byPath.values()];
}

export async function runLocalStorageCleanup(
  input: LocalStorageCleanupInput,
): Promise<LocalStorageCleanupResult> {
  const now = input.now ?? Date.now();
  const runtime = await cleanRuntime(input, now);
  const ancestors = await cleanAncestors(input, now);
  return { runtime, ancestors };
}

async function cleanRuntime(
  input: LocalStorageCleanupInput,
  now: number,
): Promise<RuntimeCleanupSummary> {
  const summary: RuntimeCleanupSummary = {
    scannedFiles: 0,
    removedFiles: 0,
    freedBytes: 0,
    failures: 0,
  };
  const pendingMergeKeys = input.pendingMergeKeys ?? new Set<string>();
  const hasAnyPendingMerge = input.hasAnyPendingMerge === true;
  const roots = mergeRuntimeCleanupRoots(input.runtimeRoots);

  for (const root of roots) {
    await cleanRuntimeRoot({
      adapter: input.adapter,
      root,
      now,
      pendingMergeKeys,
      hasAnyPendingMerge,
      summary,
    });
  }

  if (input.legacyLocalArchiveDir) {
    const state: ScanState = { failures: 0 };
    const files = await listFilesRecursive(
      input.adapter,
      input.legacyLocalArchiveDir,
      state,
    );
    for (const file of files) {
      summary.scannedFiles += 1;
      const stat = await statFile(input.adapter, file.path, state);
      if (!stat) continue;
      await removeWhenExpired({
        adapter: input.adapter,
        path: file.path,
        stat,
        ttlMs: TRANSACTION_TEMP_TTL_MS,
        now,
        summary,
      });
    }
    summary.failures += state.failures;
  }

  return summary;
}

async function cleanRuntimeRoot(args: {
  adapter: DataAdapter;
  root: RuntimeCleanupRoot;
  now: number;
  pendingMergeKeys: ReadonlySet<string>;
  hasAnyPendingMerge: boolean;
  summary: RuntimeCleanupSummary;
}): Promise<void> {
  const { adapter, root, now, summary } = args;
  const state: ScanState = { failures: 0 };
  const files = await listFilesRecursive(adapter, root.runtimeDir, state);

  const recoveryPending = root.mode === "active"
    ? await readPendingRecovery(adapter, root.runtimeDir)
    : false;
  const mergeMetadataPath = `${normalizePath(root.runtimeDir)}/merge-ready/metadata.json`;
  const mergeProtection = root.mode === "active"
    ? await readMergeProtection(
      adapter,
      mergeMetadataPath,
      args.pendingMergeKeys,
      args.hasAnyPendingMerge,
    )
    : true;

  for (const file of files) {
    summary.scannedFiles += 1;
    const ttl = runtimeTtlFor({
      relativePath: file.relativePath,
      rootMode: root.mode,
      recoveryPending,
      mergeProtection,
    });
    if (ttl === null) continue;
    // `stat` is paid only for a path whose family can actually be removed.
    const stat = await statFile(adapter, file.path, state);
    if (!stat) continue;
    await removeWhenExpired({
      adapter,
      path: file.path,
      stat,
      ttlMs: ttl,
      now,
      summary,
    });
  }
  summary.failures += state.failures;
}

function runtimeTtlFor(args: {
  relativePath: string;
  rootMode: RuntimeCleanupRoot["mode"];
  recoveryPending: boolean;
  mergeProtection: boolean;
}): number | null {
  const { relativePath, rootMode, recoveryPending, mergeProtection } = args;

  if (relativePath.startsWith("downloads/")) {
    return DOWNLOAD_TEMP_NAME.test(basename(relativePath))
      ? DOWNLOAD_TEMP_TTL_MS
      : null;
  }
  if (relativePath.startsWith("recovery-copy/")) {
    return TRANSACTION_TEMP_TTL_MS;
  }
  if (relativePath.startsWith("local-archive/")) {
    return TRANSACTION_TEMP_TTL_MS;
  }
  if (relativePath.startsWith("quarantine/")) {
    return TRANSACTION_TEMP_TTL_MS;
  }
  if (relativePath.startsWith("conflict-preview/")) {
    return CONFLICT_PREVIEW_TTL_MS;
  }
  if (relativePath === "cache/remote-enum-checkpoint.json"
    || relativePath === "cache/remote-snapshot-cache.json") {
    return INVALID_CACHE_TTL_MS;
  }
  if (relativePath.startsWith("merge-ready/")) {
    if (rootMode !== "active") return null;
    return mergeProtection ? null : TRANSACTION_TEMP_TTL_MS;
  }
  if (relativePath.startsWith("recovery/")) {
    if (rootMode !== "active" || recoveryPending) return null;
    return TRANSACTION_TEMP_TTL_MS;
  }
  return null;
}

async function readPendingRecovery(
  adapter: DataAdapter,
  runtimeDir: string,
): Promise<boolean> {
  try {
    return await new LocalRecoveryJournal(adapter, runtimeDir)
      .hasPendingRecovery();
  } catch {
    // An unreadable journal is not proof of an orphan.
    return true;
  }
}

async function readMergeProtection(
  adapter: DataAdapter,
  metadataPath: string,
  pendingMergeKeys: ReadonlySet<string>,
  hasAnyPendingMerge: boolean,
): Promise<boolean> {
  if (!hasAnyPendingMerge) return false;
  try {
    const raw = await adapter.read(metadataPath);
    const value = JSON.parse(raw) as Partial<{
      version: number;
      operationId: string;
      hash: string;
      size: number;
    }>;
    if (
      value.version === 1
      && typeof value.operationId === "string"
      && typeof value.hash === "string"
      && typeof value.size === "number"
    ) {
      return pendingMergeKeys.has(
        `${value.operationId}|${value.hash.toLowerCase()}|${value.size}`,
      );
    }
  } catch {
    // Metadata missing/corrupt: keep the pair while any merge ledger entry
    // could still be its owner.
  }
  return true;
}

async function listFilesRecursive(
  adapter: DataAdapter,
  directory: string,
  state: ScanState,
): Promise<ListedFile[]> {
  const out: ListedFile[] = [];
  const root = normalizePath(directory);
  try {
    if (!await adapter.exists(root)) return out;
  } catch {
    state.failures += 1;
    return out;
  }
  await walk(adapter, root, root, 0, state, out);
  return out;
}

async function walk(
  adapter: DataAdapter,
  root: string,
  directory: string,
  depth: number,
  state: ScanState,
  out: ListedFile[],
): Promise<void> {
  if (depth > MAX_SCAN_DEPTH || state.failures >= MAX_SCAN_ERRORS) return;
  let listed: { files: string[]; folders: string[] };
  try {
    listed = await adapter.list(directory);
  } catch {
    state.failures += 1;
    return;
  }
  for (const path of listed.files ?? []) {
    const normalized = normalizePath(path);
    out.push({
      path: normalized,
      relativePath: normalized.slice(root.length + 1),
    });
  }
  for (const folder of listed.folders ?? []) {
    await walk(adapter, root, normalizePath(folder), depth + 1, state, out);
  }
}

async function cleanAncestors(
  input: LocalStorageCleanupInput,
  now: number,
): Promise<AncestorCleanupSummary> {
  const summary: AncestorCleanupSummary = {
    scannedFiles: 0,
    removedFiles: 0,
    freedBytes: 0,
    stagedRemoved: 0,
    deferredFiles: 0,
    failures: 0,
  };
  if (!input.ancestorPaths || !input.reachableAncestorHashes) {
    summary.skippedReason = "not-requested";
    return summary;
  }

  const { adapter, ancestorPaths } = input;
  const cutoff = now - ANCESTOR_ORPHAN_TTL_MS;
  const reachable = lowerCaseHashes(input.reachableAncestorHashes);
  const protectedHashes = lowerCaseHashes(
    input.protectedAncestorHashes ?? new Set<string>(),
  );

  const state: ScanState = { failures: 0 };
  let files: ListedFile[] | null;
  try {
    if (!await adapter.exists(ancestorPaths.directory)) return summary;
    files = await listDirectFiles(adapter, ancestorPaths.directory, state);
  } catch {
    summary.failures += 1;
    return summary;
  }
  if (files === null) {
    summary.failures += state.failures;
    return summary;
  }

  const young = new Set<string>();  const candidates: Array<{ hash: string; size: number }> = [];
  const staged: ListedFile[] = [];

  for (const file of files) {
    const name = basename(file.relativePath);
    if (ANCESTOR_STAGED_NAME.test(name)) {
      summary.scannedFiles += 1;
      staged.push(file);
      continue;
    }
    const match = ANCESTOR_OBJECT_NAME.exec(name);
    if (!match) continue;
    summary.scannedFiles += 1;
    const hash = match[1].toLowerCase();
    // Current and conflict-protected objects never need a stat: they are
    // passed to `sweep` in a protected set.
    if (reachable.has(hash) || protectedHashes.has(hash)) continue;
    const stat = await statFile(adapter, file.path, state);
    if (!stat || stat.mtime > cutoff) {
      young.add(hash);
    } else {
      candidates.push({ hash, size: stat.size });
    }
  }

  for (const file of staged) {
    const stat = await statFile(adapter, file.path, state);
    if (!stat || stat.mtime > cutoff) continue;
    try {
      await adapter.remove(file.path);
      summary.stagedRemoved += 1;
      summary.freedBytes += stat.size;
    } catch {
      summary.failures += 1;
    }
  }

  if (candidates.length === 0) {
    summary.failures += state.failures;
    return summary;
  }

  const maxDeletions = Math.max(
    1,
    Math.floor(input.maxAncestorDeletions ?? MAX_ANCESTOR_DELETIONS_PER_RUN),
  );
  candidates.sort((left, right) => left.hash.localeCompare(right.hash));
  const selected = candidates.slice(0, maxDeletions);
  const deferred = candidates.slice(maxDeletions);
  const grace = new Set(young);
  for (const candidate of deferred) grace.add(candidate.hash);
  summary.deferredFiles = deferred.length;
  const sizes = new Map(selected.map((candidate) => [candidate.hash, candidate.size]));

  try {
    const store = new AncestorStoreV2(adapter, ancestorPaths);
    const removed = await store.sweep(reachable, protectedHashes, grace);
    summary.removedFiles = removed.length;
    for (const hash of removed) {
      summary.freedBytes += sizes.get(hash) ?? 0;
    }
  } catch {
    summary.failures += 1;
    summary.skippedReason = "ancestor-sweep-failed";
  }
  summary.failures += state.failures;
  return summary;
}

async function listDirectFiles(
  adapter: DataAdapter,
  directory: string,
  state: ScanState,
): Promise<ListedFile[] | null> {
  let listed: { files: string[]; folders: string[] };
  try {
    listed = await adapter.list(directory);
  } catch {
    state.failures += 1;
    return null;
  }
  const root = normalizePath(directory);
  return (listed.files ?? []).map((path) => {
    const normalized = normalizePath(path);
    return {
      path: normalized,
      relativePath: normalized.slice(root.length + 1),
    };
  });
}

async function statFile(
  adapter: DataAdapter,
  path: string,
  state: ScanState,
): Promise<StatLike | null> {
  try {
    const stat = await adapter.stat(path);
    return stat ? { mtime: stat.mtime, size: stat.size } : null;
  } catch {
    state.failures += 1;
    return null;
  }
}

async function removeWhenExpired(args: {
  adapter: DataAdapter;
  path: string;
  stat: StatLike;
  ttlMs: number;
  now: number;
  summary: RuntimeCleanupSummary;
}): Promise<boolean> {
  const { adapter, path, stat, ttlMs, now, summary } = args;
  const cutoff = now - ttlMs;
  if (stat.mtime > cutoff) return false;

  // Re-stat immediately before removal: a concurrent prepare/resume may have
  // replaced the file with fresh bytes since the directory walk.
  let current: StatLike | null = null;
  try {
    const latest = await adapter.stat(path);
    current = latest ? { mtime: latest.mtime, size: latest.size } : null;
  } catch {
    summary.failures += 1;
    return false;
  }
  if (!current || current.mtime > cutoff || current.size !== stat.size) {
    return false;
  }

  try {
    await adapter.remove(path);
    summary.removedFiles += 1;
    summary.freedBytes += current.size;
    return true;
  } catch {
    summary.failures += 1;
    return false;
  }
}

function lowerCaseHashes(hashes: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const hash of hashes) out.add(hash.toLowerCase());
  return out;
}

function basename(path: string): string {
  const normalized = normalizePath(path);
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/+$/, "");
}
