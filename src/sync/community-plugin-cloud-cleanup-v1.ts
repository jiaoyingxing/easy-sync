import { describeError } from "../obsidian-compat";
import type { RemoteCommunityPluginCatalogV1 } from "./community-plugin-remote-catalog";
import type { SyncProgressStore } from "./sync-progress";
import {
  sameSyncScope,
  SyncActionType,
  type RemoteFileEntry,
  type SyncScope,
} from "./types";

/**
 * LocalStorage marker recording a completed cloud cleanup for one plugin.
 * While the marker is present and this device holds no local plugin files,
 * the row stays hidden. The marker never authorizes deletion on its own;
 * a main-side sweep drops it once the plugin's complete bundle reappears in
 * the cloud, silently un-hiding the row (2026-09-09: 重现即展示, 无需专门提示).
 */
const COMMUNITY_PLUGIN_CLOUD_CLEANUP_MARKER_KEY =
  "easy-sync-community-plugin-cloud-cleanup-v1";

const CLEANUP_FILE_NAMES = new Set(["main.js", "manifest.json", "styles.css"]);

interface CommunityPluginCloudCleanupObjectV1 {
  fileName: "main.js" | "manifest.json" | "styles.css";
  path: string;
  remoteId: string;
  eTag: string;
  size: number;
}

interface CommunityPluginCloudCleanupPlanV1 {
  pluginId: string;
  objects: CommunityPluginCloudCleanupObjectV1[];
}

/** Current metadata of the item living AT a path, as seen by the server. */
interface CommunityPluginCloudCleanupPathMetadataV1 {
  remoteId: string;
  eTag: string;
}

interface CommunityPluginCloudCleanupTransportV1 {
  vaultName: string;
  /** Metadata for the item AT THIS PATH right now (null only for a confirmed
   *  404). The cleanup verifies identities against where the file really
   *  lives — a remembered id alone cannot prove the path is clean
   *  (2026-09-15: stale identities produced a silent no-op "success"). */
  getFileMetadataByPath(
    path: string,
  ): Promise<CommunityPluginCloudCleanupPathMetadataV1 | null>;
  deleteItem(
    vaultName: string,
    path: string,
    eTag: string | undefined,
    driveId: string,
  ): Promise<unknown>;
}

export type CommunityPluginCloudCleanupResultV1 =
  | { status: "completed"; deleted: number }
  | {
      status: "blocked";
      deleted: number;
      reason:
        | "evidence-stale"
        | "remote-changed"
        | "delete-failed"
        | "read-back-failed";
      /** Path the transaction stopped at, when one object is responsible. */
      path?: string;
      error?: string;
    }
  | { status: "failed"; deleted: number; path?: string; error: string };

interface CommunityPluginCloudCleanupMarkerV1 {
  pluginId: string;
  cleanedAt: number;
}

/**
 * Normalize persisted markers: one marker per plugin, keeping the newest
 * cleanedAt, sorted by pluginId. Repeated cleanup runs on the same plugin
 * (e.g. a double click or a retried action) must never stack duplicate
 * markers, which would duplicate later reappearance sweeps.
 */
export function normalizeCommunityPluginCloudCleanupMarkersV1(
  markers: readonly CommunityPluginCloudCleanupMarkerV1[],
): CommunityPluginCloudCleanupMarkerV1[] {
  const latestByPluginId = new Map<string, number>();
  for (const marker of markers) {
    const previous = latestByPluginId.get(marker.pluginId);
    if (previous === undefined || marker.cleanedAt > previous) {
      latestByPluginId.set(marker.pluginId, marker.cleanedAt);
    }
  }
  return [...latestByPluginId.entries()]
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([pluginId, cleanedAt]) => ({ pluginId, cleanedAt }));
}

/** Narrow view of Obsidian's plugin-local storage used by the cleanup
 *  markers; keeps this module independent of the host App type. */
interface CommunityPluginCloudCleanupMarkerStorageV1 {
  loadLocalStorage?(key: string): unknown;
  saveLocalStorage?(key: string, value: unknown): void;
}

interface CommunityPluginCloudCleanupMarkerSweepV1 {
  remaining: CommunityPluginCloudCleanupMarkerV1[];
  /** Plugins whose marker is dropped because their complete bundle reappeared
   *  in the cloud. */
  resurrectedPluginIds: string[];
}

/**
 * Decide which cleanup markers survive one round of reappearance evidence.
 * A marker is dropped as soon as the plugin's bundle is complete again in
 * the cloud: the marker only ever justifies hiding a row while the plugin is
 * genuinely gone from this device's world (no local files, no complete cloud
 * bundle), and once the cloud re-acquires the bundle the row must come back
 * so the user can re-join or clean it again (2026-09-09 用户拍板, no
 * dedicated notice).
 *
 * Participation phases are deliberately not consulted here. The marker
 * (localStorage) and the participation store (device state) have different
 * lifecycles; a reset or migration can drop the phase while the marker
 * survives, and keying retirement on any phase enumeration then traps the
 * row into permanent invisibility with no user-side exit (2026-09-09 现场:
 * phase-less orphaned markers never swept). Failing open toward visibility
 * is safe — an un-hidden row is at worst one inert off toggle, while a
 * stuck-hidden row cannot be managed, re-joined or re-cleaned.
 */
export function planCommunityPluginCloudCleanupMarkerSweepV1(input: Readonly<{
  markers: readonly CommunityPluginCloudCleanupMarkerV1[];
  /** Plugin ids whose complete bundle is in the current cloud catalog. */
  reappearedPluginIds: readonly string[];
}>): CommunityPluginCloudCleanupMarkerSweepV1 {
  const reappeared = new Set(input.reappearedPluginIds);
  const remaining: CommunityPluginCloudCleanupMarkerV1[] = [];
  const resurrectedPluginIds: string[] = [];
  const resurrectedSeen = new Set<string>();
  for (const marker of normalizeCommunityPluginCloudCleanupMarkersV1(
    input.markers,
  )) {
    if (reappeared.has(marker.pluginId)) {
      if (!resurrectedSeen.has(marker.pluginId)) {
        resurrectedSeen.add(marker.pluginId);
        resurrectedPluginIds.push(marker.pluginId);
      }
      continue;
    }
    remaining.push(marker);
  }
  return { remaining, resurrectedPluginIds };
}

export function readCommunityPluginCloudCleanupMarkersV1(
  storage: CommunityPluginCloudCleanupMarkerStorageV1,
): { pluginId: string; cleanedAt: number }[] {
  if (typeof storage.loadLocalStorage !== "function") return [];
  const raw: unknown = storage.loadLocalStorage(
    COMMUNITY_PLUGIN_CLOUD_CLEANUP_MARKER_KEY,
  );
  if (!Array.isArray(raw)) return [];
  return normalizeCommunityPluginCloudCleanupMarkersV1(
    raw.filter(
      (entry): entry is { pluginId: string; cleanedAt: number } =>
        typeof entry === "object"
        && entry !== null
        && typeof (entry as { pluginId?: unknown }).pluginId === "string"
        && typeof (entry as { cleanedAt?: unknown }).cleanedAt === "number",
    ),
  );
}

export function writeCommunityPluginCloudCleanupMarkersV1(
  storage: CommunityPluginCloudCleanupMarkerStorageV1,
  markers: readonly { pluginId: string; cleanedAt: number }[],
): void {
  if (typeof storage.saveLocalStorage !== "function") return;
  storage.saveLocalStorage(
    COMMUNITY_PLUGIN_CLOUD_CLEANUP_MARKER_KEY,
    normalizeCommunityPluginCloudCleanupMarkersV1(markers),
  );
}

/**
 * Silent reappearance sweep against explicit reappearance evidence. The
 * evidence contract differs per caller: the manager-open delta-fresh refresh
 * passes every complete entry (a fresh enumeration IS current server truth);
 * the round-end path passes only entries whose bundle facts postdate the
 * cleanup (see `planCommunityPluginCloudCleanupIndexReappearanceV1`). Dropping
 * the cleanup marker un-hides the row so the user can re-join; callers only
 * log the returned ids (no dedicated notice, 2026-09-09 用户拍板).
 */
export function sweepCommunityPluginCloudCleanupMarkersV1(
  storage: CommunityPluginCloudCleanupMarkerStorageV1,
  reappearedPluginIds: readonly string[],
): string[] {
  const markers = readCommunityPluginCloudCleanupMarkersV1(storage);
  if (markers.length === 0) return [];
  const sweep = planCommunityPluginCloudCleanupMarkerSweepV1({
    markers,
    reappearedPluginIds,
  });
  if (sweep.resurrectedPluginIds.length === 0) return [];
  writeCommunityPluginCloudCleanupMarkersV1(storage, sweep.remaining);
  return sweep.resurrectedPluginIds;
}

/**
 * Decide which index-built catalog entries count as reappearance evidence
 * for one marker-sweep round. The committed index learns about this device's
 * OWN cloud cleanup one delta later: until then it still lists the just
 * deleted bundle, and treating that as reappearance would drop the marker
 * and re-propose the plugin while the deletion decision is still syncing
 * (2026-09-16 用户拍板). Index evidence therefore counts as reappearance
 * only when the bundle's own facts (newest member mtime) postdate the
 * cleanup — a bundle whose facts predate the marker is the pre-cleanup
 * world, not a fresh one. Authoritative fresh enumerations (manager-open
 * delta refresh) bypass this rule: their presence IS current server truth.
 */
export function planCommunityPluginCloudCleanupIndexReappearanceV1(input: Readonly<{
  entries: readonly Readonly<{
    pluginId: string;
    bundleState: "complete" | "partial";
    members: readonly Readonly<{ mtime: number }>[];
  }>[];
  markers: readonly CommunityPluginCloudCleanupMarkerV1[];
}>): string[] {
  const cleanedAtByPluginId = new Map(
    normalizeCommunityPluginCloudCleanupMarkersV1(input.markers).map((
      marker,
    ) => [marker.pluginId, marker.cleanedAt]),
  );
  const reappeared: string[] = [];
  for (const entry of input.entries) {
    if (entry.bundleState !== "complete") continue;
    const cleanedAt = cleanedAtByPluginId.get(entry.pluginId);
    if (cleanedAt === undefined) {
      reappeared.push(entry.pluginId);
      continue;
    }
    let newestMemberMtime = 0;
    for (const member of entry.members) {
      if (member.mtime > newestMemberMtime) newestMemberMtime = member.mtime;
    }
    if (newestMemberMtime > cleanedAt) reappeared.push(entry.pluginId);
  }
  return reappeared;
}

/** Phases that must never enter the cloud-cleanup transaction, whether the
 *  request runs directly or after waiting in the manager queue: active
 *  joins/restores/participations, in-flight exits and blocked restores. */
export function isCommunityPluginCloudCleanupBlockedPhaseV1(
  phase: string | undefined,
): boolean {
  switch (phase) {
    case "join-requested":
    case "restoring":
    case "participating":
    case "exit-requested":
    case "blocked":
      return true;
    default:
      return false;
  }
}

/** Options for the main-side cleanup entry. The manager batch passes
 *  `deferJoinSyncRound` and one tail round starts after the queue settles;
 *  a queued request also carries the cloud binding captured at confirmation
 *  so it cannot delete after the cloud/account changed underneath it. */
export interface CommunityPluginCloudCleanupOptionsV1 {
  deferJoinSyncRound?: boolean;
  /** `null` means the confirmation could not capture a cloud binding and
   *  the queued request must fail closed. */
  expectedCloudBinding?: Readonly<{
    boundAccountId: string;
    scope: SyncScope;
  }> | null;
  /** Manager queue batch identity: the first cleanup in one queue drain
   *  refreshes the fresh full catalog enumeration and later items reuse that
   *  batch snapshot while still re-verifying every object at its path before
   *  deleting. Absent for direct calls, which always refresh per request. */
  catalogBatchId?: string;
}

export const COMMUNITY_PLUGIN_CLEANUP_CATALOG_BATCH_MAX_AGE_MS = 60_000;

export interface CommunityPluginCloudCleanupCatalogBatchV1 {
  id: string;
  catalog: RemoteCommunityPluginCatalogV1;
  refreshedAt: number;
}

/** Reuse the batch's fresh full catalog only while it is the same batch, the
 *  same cloud scope, not marked stale, and inside the bounded freshness
 *  window. Anything else falls back to a fresh enumeration. */
export function selectCommunityPluginCloudCleanupBatchCatalogV1(input: Readonly<{
  cached: CommunityPluginCloudCleanupCatalogBatchV1 | null;
  batchId?: string;
  now: number;
  scope: SyncScope | null;
}>): RemoteCommunityPluginCatalogV1 | null {
  const { cached, batchId, now, scope } = input;
  if (!batchId || !cached || !scope) return null;
  if (cached.id !== batchId || cached.catalog.stale) return null;
  if (!sameSyncScope(cached.catalog.scope, scope)) return null;
  if (now - cached.refreshedAt > COMMUNITY_PLUGIN_CLEANUP_CATALOG_BATCH_MAX_AGE_MS) {
    return null;
  }
  return cached.catalog;
}

/** Resolve the catalog evidence for one cleanup request: reuse the batch's
 *  fresh enumeration while it is valid, otherwise run the caller's fresh
 *  refresh and keep it only as a trusted non-stale batch snapshot. */
export async function resolveCommunityPluginCloudCleanupCatalogV1(input: Readonly<{
  cached: CommunityPluginCloudCleanupCatalogBatchV1 | null;
  batchId?: string;
  scope: SyncScope | null;
  refresh: () => Promise<RemoteCommunityPluginCatalogV1 | null>;
  /** Most recent fresh full enumeration (e.g. the manager-open refresh); only
   *  used to seed a new queue batch inside the bounded freshness window. */
  recentCatalog?: RemoteCommunityPluginCatalogV1 | null;
  recentCatalogRefreshedAt?: number;
}>): Promise<{
  catalog: RemoteCommunityPluginCatalogV1 | null;
  batch: CommunityPluginCloudCleanupCatalogBatchV1 | null;
}> {
  const now = Date.now();
  let effectiveCached = input.cached;
  if (
    input.batchId
    && effectiveCached?.id !== input.batchId
    && input.recentCatalog
    && input.recentCatalogRefreshedAt
    && input.recentCatalogRefreshedAt > 0
    && now - input.recentCatalogRefreshedAt >= 0
    && now - input.recentCatalogRefreshedAt
      <= COMMUNITY_PLUGIN_CLEANUP_CATALOG_BATCH_MAX_AGE_MS
  ) {
    effectiveCached = {
      id: input.batchId,
      catalog: input.recentCatalog,
      refreshedAt: input.recentCatalogRefreshedAt,
    };
  }
  const reused = selectCommunityPluginCloudCleanupBatchCatalogV1({
    cached: effectiveCached,
    batchId: input.batchId,
    now,
    scope: input.scope,
  });
  if (reused) return { catalog: reused, batch: effectiveCached };
  const catalog = await input.refresh();
  const batch = input.batchId && catalog && !catalog.stale
    ? { id: input.batchId, catalog, refreshedAt: now }
    : input.cached;
  return { catalog, batch };
}

type CommunityPluginCloudCleanupProgressStoreV1 = Pick<
  SyncProgressStore,
  | "state"
  | "markStarted"
  | "setPhase"
  | "setProgress"
  | "completeCurrentItem"
  | "addCompletedFile"
  | "finish"
>;

/** Enter the shared progress display for one cleanup request (after the
 *  lock/binding/phase gates, before the fresh catalog refresh). */
export function beginCommunityPluginCloudCleanupProgress(
  progressStore: CommunityPluginCloudCleanupProgressStoreV1 | undefined,
  notify?: () => void,
): void {
  if (!progressStore) return;
  progressStore.markStarted("communityPluginCleanup");
  progressStore.setPhase("checking");
  notify?.();
}

/** Close the cleanup progress activity; idempotent so every exit path can call
 *  it before presenting its result notice. */
export function finishCommunityPluginCloudCleanupProgress(
  progressStore: CommunityPluginCloudCleanupProgressStoreV1 | undefined,
  notify?: () => void,
): void {
  if (
    !progressStore
    || progressStore.state.activityKind !== "communityPluginCleanup"
    || progressStore.state.phase === "done"
  ) return;
  progressStore.finish();
  notify?.();
}

export function isCommunityPluginCloudCleanupBindingCurrentV1(
  expected: NonNullable<
    CommunityPluginCloudCleanupOptionsV1["expectedCloudBinding"]
  > | null | undefined,
  boundAccountId: string,
  scope: SyncScope | null,
): boolean {
  if (expected === null || expected === undefined) return false;
  return scope !== null
    && boundAccountId === expected.boundAccountId
    && sameSyncScope(scope, expected.scope);
}

/**
 * A row is cleanable once this device holds no managed files for the plugin
 * (`local: false`) AND the cloud index still lists it (`remote: true`) AND
 * the device is not actively joining, restoring, participating, exiting or
 * blocked on it. This mirrors the "plugin only in the cloud" status row:
 * an uninstalled, not-participating plugin on this device still has its
 * cloud bundle listed, and only the user's explicit confirmation decides
 * whether to delete it. Active/blocked phases never offer the affordance,
 * even when the local directory is momentarily absent.
 */
export function isCommunityPluginCloudCleanupCandidateV1(input: Readonly<{
  phase?: string;
  local?: boolean;
  remote: boolean;
}>): boolean {
  if (input.local !== false || !input.remote) return false;
  return !isCommunityPluginCloudCleanupBlockedPhaseV1(input.phase);
}

/**
 * Enumerate exactly the managed bundle members of one plugin from the remote
 * index. `data.json`, nested paths, other plugins and EasySync itself never
 * enter the plan (Q3/Q4: data 另立合同, 空壳不删).
 */
export function planCommunityPluginCloudCleanupV1(input: Readonly<{
  pluginId: string;
  configDir: string;
  remoteEntries: readonly RemoteFileEntry[];
  ownPluginId?: string;
}>): CommunityPluginCloudCleanupPlanV1 {
  const ownPluginId = input.ownPluginId ?? "easy-sync";
  if (!isSafePluginId(input.pluginId) || input.pluginId === ownPluginId) {
    return { pluginId: input.pluginId, objects: [] };
  }
  const prefix = `${input.configDir}/plugins/${input.pluginId}/`;
  const objects: CommunityPluginCloudCleanupObjectV1[] = [];
  for (const entry of input.remoteEntries) {
    if (!entry.path.startsWith(prefix) || !entry.driveId) continue;
    const fileName = entry.path.slice(prefix.length);
    if (!CLEANUP_FILE_NAMES.has(fileName)) continue;
    objects.push({
      fileName: fileName as CommunityPluginCloudCleanupObjectV1["fileName"],
      path: entry.path,
      remoteId: entry.driveId,
      eTag: entry.eTag ?? "",
      size: entry.size,
    });
  }
  return { pluginId: input.pluginId, objects };
}

interface CommunityPluginCloudCleanupSettledEventV1 {
  path: string;
  size: number;
  outcome: "deleted" | "skipped" | "blocked" | "failed";
  reason?: string;
  error?: string;
}

interface CommunityPluginCloudCleanupObserverV1 {
  onSettled?(event: CommunityPluginCloudCleanupSettledEventV1): void;
}

/**
 * Delete each planned object with path-verified identity, If-Match and
 * read-back. Every object's identity is checked against the metadata of the
 * item living AT ITS PATH right now: a remembered id that no longer matches
 * the path (stale evidence) blocks the cleanup instead of being treated as
 * "already absent" — the path, not the id, is what the user asked to clean.
 * Already-absent paths are skipped, so an interrupted run is naturally
 * re-entrant: re-planning from fresh evidence continues where the previous
 * run stopped.
 *
 * The three phases keep their safety boundary while cutting round trips:
 * every planned path is preflighted before any delete (a mismatch therefore
 * blocks with zero deletes), verified objects delete in parallel under their
 * own If-Match, and every reported delete is read back in parallel. Any
 * mismatch or failure stops the whole cleanup as blocked — this transaction
 * never touches ordinary sync paths.
 */
export async function executeCommunityPluginCloudCleanupV1(input: Readonly<{
  plan: CommunityPluginCloudCleanupPlanV1;
  transport: CommunityPluginCloudCleanupTransportV1;
  observer?: CommunityPluginCloudCleanupObserverV1;
}>): Promise<CommunityPluginCloudCleanupResultV1> {
  const objects = input.plan.objects;
  const observer = input.observer;
  if (objects.length === 0) return { status: "completed", deleted: 0 };
  const settle = (
    object: CommunityPluginCloudCleanupObjectV1,
    outcome: CommunityPluginCloudCleanupSettledEventV1["outcome"],
    extra: Pick<CommunityPluginCloudCleanupSettledEventV1, "reason" | "error"> = {},
  ): void => {
    observer?.onSettled?.({
      path: object.path,
      size: object.size,
      outcome,
      ...extra,
    });
  };
  const preflight = await Promise.all(objects.map(async (object) => {
    try {
      return {
        object,
        current: await input.transport.getFileMetadataByPath(object.path),
      } as const;
    } catch (error) {
      return { object, error } as const;
    }
  }));
  const toDelete: CommunityPluginCloudCleanupObjectV1[] = [];
  for (const entry of preflight) {
    if ("error" in entry) {
      const error = describeError(entry.error);
      settle(entry.object, "failed", { error });
      return { status: "failed", deleted: 0, path: entry.object.path, error };
    }
    if (entry.current === null) {
      settle(entry.object, "skipped");
      continue;
    }
    if (entry.current.remoteId !== entry.object.remoteId) {
      settle(entry.object, "blocked", { reason: "evidence-stale" });
      return {
        status: "blocked",
        deleted: 0,
        path: entry.object.path,
        reason: "evidence-stale",
      };
    }
    if ((entry.current.eTag ?? "") !== entry.object.eTag) {
      settle(entry.object, "blocked", { reason: "remote-changed" });
      return {
        status: "blocked",
        deleted: 0,
        path: entry.object.path,
        reason: "remote-changed",
      };
    }
    toDelete.push(entry.object);
  }
  if (toDelete.length === 0) return { status: "completed", deleted: 0 };
  const deleted = await Promise.all(toDelete.map(async (object) => {
    try {
      await input.transport.deleteItem(
        input.transport.vaultName,
        object.path,
        object.eTag,
        object.remoteId,
      );
      return { object, ok: true } as const;
    } catch (error) {
      return { object, ok: false, error } as const;
    }
  }));
  const verified = await Promise.all(deleted.map(async (entry) => {
    if (!entry.ok) {
      return {
        object: entry.object,
        outcome: "delete-failed" as const,
        error: entry.error,
      };
    }
    try {
      const verify = await input.transport.getFileMetadataByPath(entry.object.path);
      return verify === null
        ? { object: entry.object, outcome: "deleted" as const }
        : { object: entry.object, outcome: "read-back-failed" as const };
    } catch (error) {
      // The transport returns null only for a confirmed 404 and rethrows every
      // other failure. An escaping error therefore means the path's absence
      // is unproven — reporting the row as a completed deletion would leave
      // an orphan in the cloud while claiming success.
      return {
        object: entry.object,
        outcome: "read-back-failed" as const,
        error,
      };
    }
  }));
  let deletedCount = 0;
  let firstBlock: {
    path: string;
    reason: "delete-failed" | "read-back-failed";
    error?: string;
  } | null = null;
  for (const entry of verified) {
    if (entry.outcome === "deleted") {
      deletedCount++;
      settle(entry.object, "deleted");
      continue;
    }
    const error = "error" in entry && entry.error !== undefined
      ? describeError(entry.error)
      : undefined;
    settle(entry.object, "blocked", {
      reason: entry.outcome,
      ...(error !== undefined ? { error } : {}),
    });
    firstBlock ??= {
      path: entry.object.path,
      reason: entry.outcome,
      ...(error !== undefined ? { error } : {}),
    };
  }
  if (firstBlock) {
    return { status: "blocked", deleted: deletedCount, ...firstBlock };
  }
  return { status: "completed", deleted: deletedCount };
}

interface CommunityPluginCloudCleanupDiagV1 {
  log(category: string, message: string, data?: unknown): void;
  warn(category: string, message: string, data?: unknown): void;
}

/**
 * Executor-facing cleanup runner: plans from the caller's fresh catalog
 * evidence, executes the transaction, and reports the shared progress activity
 * (phase, per-object rows, finish) without the executor owning any of these
 * rules. The executor still supplies the provider transport (file delete uses
 * the provider's known-file fast path).
 */
export async function runCommunityPluginCloudCleanupV1(input: Readonly<{
  pluginId: string;
  configDir: string;
  remoteEntries: readonly RemoteFileEntry[];
  vaultName: string;
  transport: {
    getFileMetadataByPath(
      path: string,
    ): Promise<CommunityPluginCloudCleanupPathMetadataV1 | null>;
    deleteItem(
      vaultName: string,
      path: string,
      eTag: string | undefined,
      remoteId: string,
    ): Promise<unknown>;
  };
  progressStore?: CommunityPluginCloudCleanupProgressStoreV1;
  notifyProgress?: () => void;
  diag?: CommunityPluginCloudCleanupDiagV1;
}>): Promise<CommunityPluginCloudCleanupResultV1> {
  const { pluginId, progressStore, notifyProgress } = input;
  if (
    progressStore
    && progressStore.state.activityKind !== "communityPluginCleanup"
  ) {
    beginCommunityPluginCloudCleanupProgress(progressStore, notifyProgress);
  }
  try {
    const plan = planCommunityPluginCloudCleanupV1({
      pluginId,
      configDir: input.configDir,
      remoteEntries: input.remoteEntries,
    });
    input.diag?.log(
      "execute",
      "community plugin cloud cleanup planned from fresh catalog evidence",
      {
        schemaVersion: 1,
        pluginId,
        evidenceEntries: input.remoteEntries.length,
        plannedPaths: plan.objects.map((object) => object.path),
      },
    );
    if (plan.objects.length === 0) return { status: "completed", deleted: 0 };
    const total = plan.objects.length;
    let settled = 0;
    const settledPaths = new Set<string>();
    if (progressStore) {
      progressStore.setPhase("executing");
      progressStore.setProgress(
        0,
        total,
        plan.objects[0].path,
        SyncActionType.DeleteRemote,
      );
      notifyProgress?.();
    }
    const observer: CommunityPluginCloudCleanupObserverV1 = {
      onSettled(event) {
        settled++;
        settledPaths.add(event.path);
        if (progressStore) {
          progressStore.completeCurrentItem();
          progressStore.addCompletedFile({
            path: event.path,
            status: event.outcome === "deleted"
              ? "delete"
              : event.outcome === "skipped"
                ? "skip"
                : "error",
            actionType: SyncActionType.DeleteRemote,
            fileSize: event.size,
            ...(event.outcome === "blocked" || event.outcome === "failed"
              ? { failedAt: Date.now() }
              : {}),
          });
          const nextPath = plan.objects.find((object) =>
            !settledPaths.has(object.path)
          )?.path ?? "";
          progressStore.setProgress(
            settled,
            total,
            nextPath,
            SyncActionType.DeleteRemote,
          );
        }
        notifyProgress?.();
      },
    };
    const result = await executeCommunityPluginCloudCleanupV1({
      plan,
      transport: {
        vaultName: input.vaultName,
        getFileMetadataByPath: (path) =>
          input.transport.getFileMetadataByPath(path),
        deleteItem: (vaultName, path, eTag, remoteId) =>
          input.transport.deleteItem(vaultName, path, eTag, remoteId),
      },
      observer,
    });
    if (result.status === "completed") {
      input.diag?.log("execute", "community plugin cloud cleanup completed", {
        schemaVersion: 1,
        pluginId,
        deleted: result.deleted,
      });
    } else {
      input.diag?.warn(
        "execute",
        `community plugin cloud cleanup ${result.status}`,
        {
          schemaVersion: 1,
          pluginId,
          deleted: result.deleted,
          reason: result.status === "blocked" ? result.reason : undefined,
          path: result.path,
          error: result.error,
        },
      );
    }
    return result;
  } finally {
    finishCommunityPluginCloudCleanupProgress(progressStore, notifyProgress);
  }
}

function isSafePluginId(value: string): boolean {
  return /^[a-z0-9][a-z0-9_-]*$/i.test(value);
}
