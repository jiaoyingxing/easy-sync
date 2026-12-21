import type { DataAdapter, PluginManifest } from "obsidian";
import {
  communityPluginManifestObservationMatchesRemote,
  parseCommunityPluginBundleManifest,
  parseCommunityPluginBundlePath,
  readCommunityPluginManifestObservation,
  type CommunityPluginManifestObservationV1,
} from "./community-plugin-bundle";
import type {
  RemoteFileEntry,
  SyncScope,
} from "./types";
import type {
  DeviceCommunityPluginParticipationV1,
  DeviceCommunityPluginPhase,
} from "./community-plugin-participation";
import type { RemoteCommunityPluginCatalogV1 } from "./community-plugin-remote-catalog";

export interface CommunityPluginInventoryItem {
  id: string;
  name: string | null;
  version: string | null;
  local: boolean;
  remote: boolean;
  dataLocally: boolean;
  dataRemotely: boolean;
  desktopOnly: boolean;
  /** True only when the local physical bundle has both `main.js` and a readable
   *  `manifest.json`. Absence means "not proven complete"; the mobile manager
   *  uses this to keep an impossible desktop-only join from being created. */
  localBundleComplete?: true;
  manifestIssue: boolean;
  /** Current device intent. Absent only before the one-time V2 migration. */
  participationPhase?: DeviceCommunityPluginPhase;
  /** Exact persisted reason when the participation phase is blocked. */
  participationBlockedReason?: string;
  /** Last complete remote catalog is retained, but its latest refresh failed. */
  remoteCatalogStale?: boolean;
  /** Historical local common-state evidence; not a claim that either current
   *  side still has data.json. */
  dataHistoricallyPresent?: boolean;
  /**
   * Nothing to manage: no managed code file and no data.json on either side,
   * no in-flight participation intent, and trustworthy remote evidence. The row
   * survives only as this device's memory, so the plugin manager does not list
   * it (issue #38, 2026-12-11). Derived fact, never persisted.
   */
  historyOnly?: true;
}

interface CommunityPluginRemoteManifestEvidence {
  scope: Readonly<SyncScope>;
  observations: readonly Readonly<CommunityPluginManifestObservationV1>[];
}

/**
 * Participation phases that still carry an in-flight or blocked intent: a row
 * in one of them must stay listed even when both sides currently hold no
 * managed file, because a later round may still act on it.
 */
const IN_FLIGHT_PARTICIPATION_PHASES: ReadonlySet<DeviceCommunityPluginPhase> =
  new Set<DeviceCommunityPluginPhase>([
    "join-requested",
    "restoring",
    "participating",
    "exit-requested",
    "blocked",
  ]);

/**
 * A row is "history only" when every side is provably empty — no managed code
 * file and no `data.json` — this device holds no in-flight participation
 * intent, and the remote evidence is trustworthy enough to call the cloud side
 * empty. Such a row has nothing to manage: it cannot be re-joined,
 * re-downloaded or cloud-cleaned, and its only exit (the cloud-cleanup trash)
 * requires a cloud bundle that no longer exists (issue #38, 2026-12-11). Any
 * side reappearing brings the row back automatically, mirroring the
 * cloud-cleanup marker rule.
 */
export function isHistoryOnlyPluginRow(input: Readonly<{
  local: boolean;
  remote: boolean;
  dataRemotely: boolean;
  phase?: DeviceCommunityPluginPhase;
  /** Whether the current remote catalog (or committed remote index) is
   *  trustworthy; without that evidence "no cloud files" is unknown, not
   *  empty, so the row must stay listed. */
  remoteInventoryTrusted: boolean;
}>): boolean {
  if (!input.remoteInventoryTrusted) return false;
  if (input.local || input.remote || input.dataRemotely) return false;
  return input.phase === undefined
    || !IN_FLIGHT_PARTICIPATION_PHASES.has(input.phase);
}

/**
 * Decorate the raw inventory with the presentation facts the plugin manager
 * reads: display name, stale-catalog flag, participation phase and whether the
 * row is history only. Pure — every fact arrives as an argument — so the
 * manager's wording and row visibility can be verified without an
 * assembly-root instance.
 */
export function withCommunityPluginDisplayFacts(input: Readonly<{
  items: readonly CommunityPluginInventoryItem[];
  catalog: Readonly<RemoteCommunityPluginCatalogV1> | null;
  participation: Readonly<DeviceCommunityPluginParticipationV1> | null;
  remoteInventoryTrusted: boolean;
}>): CommunityPluginInventoryItem[] {
  const catalogById = new Map(
    (input.catalog?.entries ?? []).map((entry) => [entry.pluginId, entry]),
  );
  return input.items.map((item) => {
    const entry = input.participation?.pluginsById[item.id];
    const historyOnly = isHistoryOnlyPluginRow({
      local: item.local,
      remote: item.remote,
      dataRemotely: item.dataRemotely,
      ...(entry ? { phase: entry.phase } : {}),
      remoteInventoryTrusted: input.remoteInventoryTrusted,
    });
    return {
      ...item,
      ...(item.name === null && catalogById.get(item.id)?.manifestName
        ? { name: catalogById.get(item.id)!.manifestName! }
        : {}),
      ...(input.catalog?.stale && catalogById.has(item.id)
        ? { remoteCatalogStale: true }
        : {}),
      ...(entry
        ? {
            participationPhase: entry.phase,
            ...(entry.blockedReason
              ? { participationBlockedReason: entry.blockedReason }
              : {}),
          }
        : {}),
      ...(historyOnly ? { historyOnly: true as const } : {}),
    };
  });
}

export async function buildCommunityPluginInventory(
  adapter: DataAdapter,
  configDir: string,
  ownPluginId = "easy-sync",
  retainedPluginIds: readonly string[] = [],
  remoteFiles: readonly RemoteFileEntry[] = [],
  locallyIgnoredPluginIds: readonly string[] = [],
  mobileDesktopOnlyPluginIds: readonly string[] = [],
  historicalDataPluginIds: readonly string[] = [],
  remoteManifestEvidence: Readonly<CommunityPluginRemoteManifestEvidence>
    | null = null,
  historicallyRemotePluginIds: readonly string[] = [],
): Promise<CommunityPluginInventoryItem[]> {
  const pluginRoot = `${configDir}/plugins`;
  const localIds = await listLocalPluginIds(adapter, pluginRoot, ownPluginId);
  const remoteIds = collectRemotePluginIds(
    remoteFiles,
    `${pluginRoot}/`,
    ownPluginId,
  );
  const remoteDataIds = collectRemoteDataIds(
    remoteFiles,
    `${pluginRoot}/`,
    ownPluginId,
  );
  const retainedIds = retainedPluginIds.filter((id) =>
    isSafePluginId(id) && id !== ownPluginId
  );
  const locallyIgnoredIds = new Set(locallyIgnoredPluginIds.filter((id) =>
    isSafePluginId(id) && id !== ownPluginId
  ));
  const mobileDesktopOnlyIds = new Set(
    mobileDesktopOnlyPluginIds.filter((id) =>
      isSafePluginId(id) && id !== ownPluginId
    ),
  );
  const historicalDataIds = new Set(
    historicalDataPluginIds.filter((id) =>
      isSafePluginId(id) && id !== ownPluginId
    ),
  );
  const historicallyRemoteIds = new Set(
    historicallyRemotePluginIds.filter((id) =>
      isSafePluginId(id) && id !== ownPluginId
    ),
  );
  const remoteManifestFacts = await collectRemoteManifestFacts(
    remoteFiles,
    configDir,
    ownPluginId,
    remoteManifestEvidence,
  );
  const allIds = [...new Set([...localIds, ...remoteIds, ...retainedIds])]
    .sort((left, right) => left.localeCompare(right));

  return Promise.all(allIds.map(async (id) => {
    const localDirectory = localIds.has(id);
    const manifest = localDirectory
      ? await readPluginManifest(adapter, `${pluginRoot}/${id}/manifest.json`)
      : null;
    const local = localDirectory
      && !(
        (locallyIgnoredIds.has(id) || mobileDesktopOnlyIds.has(id))
        && manifest === null
      );
    const localMainExists = local && manifest !== null
      ? await adapter.exists(`${pluginRoot}/${id}/main.js`)
      : false;
    const remoteFact = remoteManifestFacts.get(id);
    return {
      id,
      name: manifest?.manifest.name.trim()
        ?? remoteFact?.name
        ?? null,
      version: manifest?.manifest.version?.trim() || null,
      local,
      remote: remoteIds.has(id)
        || (locallyIgnoredIds.has(id) && historicallyRemoteIds.has(id)),
      dataLocally: local
        && await adapter.exists(`${pluginRoot}/${id}/data.json`),
      dataRemotely: remoteDataIds.has(id),
      desktopOnly: manifest?.manifest.isDesktopOnly === true
        || (!local && remoteFact
          ? remoteFact.isDesktopOnly
          : mobileDesktopOnlyIds.has(id)),
      ...(localMainExists ? { localBundleComplete: true as const } : {}),
      manifestIssue: local && manifest === null,
      ...(historicalDataIds.has(id)
        ? { dataHistoricallyPresent: true }
        : {}),
    };
  }));
}

interface RemoteManifestFacts {
  name: string | null;
  isDesktopOnly: boolean;
}

/**
 * Matches current remote manifest members to exact source-bound observations
 * and derives the presentation facts (display name and desktop-only flag)
 * from the observed manifest body. The observation must match the current
 * member by scope, path, remote id, eTag, cTag, size, and hashes; anything
 * else (stale member version, other scope, other drive) is not evidence for
 * the current row.
 */
async function collectRemoteManifestFacts(
  remoteFiles: readonly RemoteFileEntry[],
  configDir: string,
  ownPluginId: string,
  evidence: Readonly<CommunityPluginRemoteManifestEvidence> | null,
): Promise<Map<string, RemoteManifestFacts>> {
  const facts = new Map<string, RemoteManifestFacts>();
  if (!evidence) return facts;

  const remoteManifests = new Map<string, RemoteFileEntry>();
  const ambiguousRemoteIds = new Set<string>();
  for (const remote of remoteFiles) {
    const bundlePath = parseCommunityPluginBundlePath(remote.path, configDir);
    if (
      !bundlePath
      || bundlePath.fileName !== "manifest.json"
      || bundlePath.pluginId === ownPluginId
    ) continue;
    if (remoteManifests.has(bundlePath.pluginId)) {
      ambiguousRemoteIds.add(bundlePath.pluginId);
      remoteManifests.delete(bundlePath.pluginId);
      continue;
    }
    if (!ambiguousRemoteIds.has(bundlePath.pluginId)) {
      remoteManifests.set(bundlePath.pluginId, remote);
    }
  }

  const validated = await Promise.all(
    evidence.observations.map((observation) =>
      readCommunityPluginManifestObservation(observation)
    ),
  );
  const ambiguousIds = new Set<string>();
  for (const observation of validated) {
    if (!observation || observation.pluginId === ownPluginId) continue;
    const remote = remoteManifests.get(observation.pluginId);
    if (
      !remote
      || !communityPluginManifestObservationMatchesRemote(
        observation,
        evidence.scope,
        remote,
      )
    ) continue;
    const parsed = parseCommunityPluginBundleManifest(
      observation.manifestText,
      observation.pluginId,
    );
    const next = { name: parsed.name, isDesktopOnly: parsed.isDesktopOnly };
    if (ambiguousIds.has(observation.pluginId)) continue;
    const existing = facts.get(observation.pluginId);
    if (
      existing !== undefined
      && (existing.name !== next.name
        || existing.isDesktopOnly !== next.isDesktopOnly)
    ) {
      // Two matching observations describing different manifests make the row
      // untrustworthy; keep it neutral instead of guessing.
      facts.delete(observation.pluginId);
      ambiguousIds.add(observation.pluginId);
      continue;
    }
    facts.set(observation.pluginId, next);
  }
  return facts;
}

function collectRemoteDataIds(
  files: readonly RemoteFileEntry[],
  pluginRootPrefix: string,
  ownPluginId: string,
): Set<string> {
  const ids = new Set<string>();
  for (const file of files) {
    if (!file.path.startsWith(pluginRootPrefix)) continue;
    const relative = file.path.slice(pluginRootPrefix.length);
    const parts = relative.split("/");
    if (
      parts.length === 2
      && parts[1] === "data.json"
      && isSafePluginId(parts[0])
      && parts[0] !== ownPluginId
    ) {
      ids.add(parts[0]);
    }
  }
  return ids;
}

async function listLocalPluginIds(
  adapter: DataAdapter,
  pluginRoot: string,
  ownPluginId: string,
): Promise<Set<string>> {
  if (!await adapter.exists(pluginRoot)) return new Set();
  const listed = await adapter.list(pluginRoot);
  const candidates = listed.folders
    .map((path) => path.replace(/\/+$/, "").split("/").pop() ?? "")
    .filter((id) => isSafePluginId(id) && id !== ownPluginId);
  const ids = new Set<string>();
  for (const id of candidates) {
    const root = `${pluginRoot}/${id}`;
    for (const fileName of [
      "main.js",
      "manifest.json",
      "styles.css",
      "data.json",
    ]) {
      if (await adapter.exists(`${root}/${fileName}`)) {
        ids.add(id);
        break;
      }
    }
  }
  return ids;
}

function collectRemotePluginIds(
  files: readonly RemoteFileEntry[],
  pluginRootPrefix: string,
  ownPluginId: string,
): Set<string> {
  const ids = new Set<string>();
  for (const file of files) {
    if (!file.path.startsWith(pluginRootPrefix)) continue;
    const relative = file.path.slice(pluginRootPrefix.length);
    const parts = relative.split("/");
    if (
      parts.length === 2
      && ["main.js", "manifest.json", "styles.css", "data.json"]
        .includes(parts[1])
      && isSafePluginId(parts[0])
      && parts[0] !== ownPluginId
    ) ids.add(parts[0]);
  }
  return ids;
}

async function readPluginManifest(
  adapter: DataAdapter,
  path: string,
): Promise<{ manifest: PluginManifest } | null> {
  try {
    const text = await adapter.read(path);
    // M1: use the same parser as the real bundle path. A hand-rolled check
    // accepted `version: "   "` and a non-string `minAppVersion`, so the
    // manager reported the bundle as usable while execution later refused it.
    const parsed = parseCommunityPluginBundleManifest(text, path);
    // The inventory row still requires a display name; the bundle parser
    // treats a missing/blank name as "no name" instead of failing the bundle.
    if (parsed.name === null) return null;
    return {
      manifest: {
        id: parsed.id,
        name: parsed.name,
        version: parsed.version,
        ...(parsed.minAppVersion !== null
          ? { minAppVersion: parsed.minAppVersion }
          : {}),
        isDesktopOnly: parsed.isDesktopOnly,
      } as PluginManifest,
    };
  } catch {
    return null;
  }
}

function isSafePluginId(value: string): boolean {
  return /^[a-z0-9][a-z0-9_-]*$/i.test(value);
}
