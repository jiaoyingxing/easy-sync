import { FileSystemAdapter, type Vault } from "obsidian";
import {
  hostPlatformFacts,
  isRecord,
  normalizeVaultPathKey,
  type HostPlatformFacts,
} from "../obsidian-compat";

type VaultCloudClientService = "onedrive" | "icloud";

export interface VaultCloudClientDetection {
  /**
   * Whether the vault base path could be inspected at all. Mobile adapters
   * expose no vault base path, so the environment stays undecidable there.
   */
  assessable: boolean;
  detected: boolean;
  service: VaultCloudClientService | null;
  /** The matched signature in its normalized form, for diagnostics only. */
  signature: string | null;
}

/** One enabled third-party sync plugin that can modify this vault. */
interface EnabledVaultSyncPlugin {
  id: string;
  name: string;
}

export interface VaultSyncPluginDetection {
  /** Whether the current vault's enabled community-plugin set was readable. */
  communityAssessable: boolean;
  /** Whether the built-in Obsidian Sync enablement was readable. */
  builtInSyncAssessable: boolean;
  plugins: EnabledVaultSyncPlugin[];
}

/** Both conflict sources the existing "sync conflict risk" warning exposes. */
export interface VaultSyncConflictSources {
  path: VaultCloudClientDetection;
  plugins: VaultSyncPluginDetection;
}

/**
 * Explicit allowlist only: a name or description containing "sync" is not
 * evidence that a plugin manages the whole vault. Enablement is checked for
 * this vault; installing another sync plugin without enabling it is harmless.
 */
const VAULT_SYNC_PLUGIN_ALLOWLIST: readonly {
  id: string;
  fallbackName: string;
}[] = [
  { id: "nutstore-sync", fallbackName: "Nutstore Sync" },
  { id: "remotely-save", fallbackName: "Remotely Save" },
  { id: "fast-note-sync", fallbackName: "Fast Note Sync" },
  { id: "sync-engine", fallbackName: "Sync Engine" },
  { id: "obsidian-livesync", fallbackName: "Self-hosted LiveSync" },
  { id: "obsidian-git", fallbackName: "Obsidian Git" },
];

interface CloudPathSignature {
  service: VaultCloudClientService;
  match: (normalizedPath: string, segments: readonly string[]) => boolean;
  describe: (normalizedPath: string) => string;
}

/**
 * Path signatures for vaults living inside a desktop cloud client's sync
 * folder. Every signature below is corroborated by at least two independent
 * real-world sources (Microsoft/Apple client behavior, ecosystem detection
 * implementations, or sampled user paths); see the cloud environment research
 * record for the evidence table. Matching is deliberately conservative:
 * a miss only skips a reminder, while a hit must be trustworthy.
 */
const CLOUD_PATH_SIGNATURES: readonly CloudPathSignature[] = [
  {
    service: "onedrive",
    // Windows sync roots: "OneDrive", "OneDrive - <Org>", and custom roots
    // that keep the client's default "OneDrive" folder name anywhere on disk.
    match: (_path, segments) =>
      segments.some((segment) =>
        segment === "onedrive" || segment.startsWith("onedrive - ")),
    describe: () => "OneDrive 目录段",
  },
  {
    service: "onedrive",
    // macOS File Provider mount (macOS 12.1+): "OneDrive-Personal" and
    // "OneDrive-<Org>" under ~/Library/CloudStorage.
    match: (path) =>
      path.includes("/library/cloudstorage/onedrive"),
    describe: (path) =>
      path.slice(path.indexOf("/library/cloudstorage/onedrive")),
  },
  {
    service: "icloud",
    // macOS: the official "iCloud Drive" location for vaults.
    match: (path) =>
      path.includes("/mobile documents/com~apple~clouddocs"),
    describe: (path) =>
      path.slice(path.indexOf("/mobile documents/com~apple~clouddocs")),
  },
  {
    service: "icloud",
    // macOS: the Obsidian iOS app's iCloud container mounted on the Mac.
    match: (path) =>
      path.includes("/mobile documents/icloud~md~obsidian"),
    describe: (path) =>
      path.slice(path.indexOf("/mobile documents/icloud~md~obsidian")),
  },
  {
    service: "icloud",
    // macOS: the CloudStorage variant that some systems expose.
    match: (path) =>
      path.includes("/library/cloudstorage/icloud drive"),
    describe: (path) =>
      path.slice(path.indexOf("/library/cloudstorage/icloud drive")),
  },
  {
    service: "icloud",
    // Windows: iCloud for Windows keeps drive content in "%USERPROFILE%\iCloudDrive".
    match: (_path, segments) =>
      segments.some((segment) => segment === "iclouddrive"),
    describe: () => "iCloudDrive 目录段",
  },
];

/**
 * Classify whether this vault sits inside a desktop cloud client's sync
 * folder. EasySync talks to OneDrive through the Graph API and does not need
 * the client, but a client syncing the same folder concurrently edits, locks
 * and rolls back the vault's files behind the plugin's back — the failure
 * shape behind repeated "state cannot be loaded safely" deadlocks and reset
 * failures on Windows. Pure string classification: no Node APIs, no network,
 * no filesystem access outside the path the platform already handed us.
 */
export function detectVaultCloudClientEnvironment(
  vault: Vault,
  platform: HostPlatformFacts = hostPlatformFacts,
): VaultCloudClientDetection {
  if (!platform.isDesktopApp) {
    return { assessable: false, detected: false, service: null, signature: null };
  }
  if (!(vault.adapter instanceof FileSystemAdapter)) {
    return { assessable: false, detected: false, service: null, signature: null };
  }
  let basePath: unknown;
  try {
    basePath = vault.adapter.getBasePath();
  } catch {
    return { assessable: false, detected: false, service: null, signature: null };
  }
  if (typeof basePath !== "string" || basePath === "") {
    return { assessable: false, detected: false, service: null, signature: null };
  }
  const normalizedPath = normalizeVaultPathKey(basePath);
  const segments = normalizedPath.split("/");
  for (const signature of CLOUD_PATH_SIGNATURES) {
    if (signature.match(normalizedPath, segments)) {
      return {
        assessable: true,
        detected: true,
        service: signature.service,
        signature: signature.describe(normalizedPath),
      };
    }
  }
  return { assessable: true, detected: false, service: null, signature: null };
}

function readEnabledCommunityPluginIds(app: unknown): Set<string> | null {
  if (!isRecord(app) || !isRecord(app.plugins)) return null;
  const enabled = app.plugins.enabledPlugins;
  if (!enabled || typeof enabled !== "object") return null;
  const iterable = enabled as {
    [Symbol.iterator]?: unknown;
  };
  if (typeof iterable[Symbol.iterator] !== "function") return null;
  try {
    return new Set(
      [...(enabled as Iterable<unknown>)]
        .filter((id): id is string => typeof id === "string"),
    );
  } catch {
    return null;
  }
}

function readBuiltInSyncEnabled(app: unknown): boolean | undefined {
  if (!isRecord(app) || !isRecord(app.internalPlugins)) return undefined;
  const internalPlugins = app.internalPlugins;
  const plugins = isRecord(internalPlugins.plugins)
    ? internalPlugins.plugins
    : null;
  const direct = plugins && isRecord(plugins.sync) ? plugins.sync : null;
  if (direct && typeof direct.enabled === "boolean") return direct.enabled;
  const getById = internalPlugins.getPluginById;
  if (typeof getById !== "function") return undefined;
  try {
    const plugin = (getById as (id: string) => unknown).call(
      internalPlugins,
      "sync",
    );
    return isRecord(plugin) && typeof plugin.enabled === "boolean"
      ? plugin.enabled
      : undefined;
  } catch {
    return undefined;
  }
}

function readPluginDisplayName(
  app: unknown,
  id: string,
  fallbackName: string,
): string {
  if (!isRecord(app) || !isRecord(app.plugins)) return fallbackName;
  const manifests = app.plugins.manifests;
  if (!isRecord(manifests) || !isRecord(manifests[id])) return fallbackName;
  const name = manifests[id].name;
  return typeof name === "string" && name.trim().length > 0
    ? name.trim()
    : fallbackName;
}

/**
 * Detect enabled vault-wide sync plugins from Obsidian's plugin registry.
 * Only an explicit, stable ID allowlist is matched; unknown plugins are
 * ignored. The current EasySync id is excluded defensively.
 */
export function detectEnabledVaultSyncPlugins(
  app: unknown,
  selfPluginId?: string,
): VaultSyncPluginDetection {
  const enabledIds = readEnabledCommunityPluginIds(app);
  const builtInSyncEnabled = readBuiltInSyncEnabled(app);
  const plugins: EnabledVaultSyncPlugin[] = [];
  if (builtInSyncEnabled === true) {
    plugins.push({ id: "sync", name: "Obsidian Sync" });
  }
  if (enabledIds) {
    for (const entry of VAULT_SYNC_PLUGIN_ALLOWLIST) {
      if (entry.id === selfPluginId || !enabledIds.has(entry.id)) continue;
      plugins.push({
        id: entry.id,
        name: readPluginDisplayName(app, entry.id, entry.fallbackName),
      });
    }
  }
  return {
    communityAssessable: enabledIds !== null,
    builtInSyncAssessable: builtInSyncEnabled !== undefined,
    plugins,
  };
}

export function detectVaultSyncConflictSources(
  vault: Vault,
  platform: HostPlatformFacts,
  app: unknown,
  selfPluginId?: string,
): VaultSyncConflictSources {
  return {
    path: detectVaultCloudClientEnvironment(vault, platform),
    plugins: detectEnabledVaultSyncPlugins(app, selfPluginId),
  };
}
