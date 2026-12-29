import { Platform, type Vault } from "obsidian";

export const DEFAULT_CONFIG_DIR = `.${"obsidian"}`;

/**
 * Platform facts the plugin acts on, split by what each flag actually means:
 *
 * - App/runtime facts (`isDesktopApp`, `isMobileApp`, `isIosApp`,
 *   `isAndroidApp`) describe where the code is running. They are the only
 *   correct gate for device behaviour and host capabilities.
 * - UI-mode facts (`isDesktop`, `isMobile`, `isTablet`) describe how the host
 *   lays out its UI. `app.emulateMobile()` flips these on a desktop app, so
 *   they must never stand in for "is this a phone"; `isTablet` splits the
 *   host's mobile UI into tablet (desktop-level layout) and phone shapes.
 *
 * Consumers take this interface as an optional constructor/parameter default
 * so tests can construct a fake platform (e.g. `isMobile: true` with
 * `isMobileApp: false`) without mutating the global singleton or calling the
 * host's `emulateMobile()`.
 */
export interface HostPlatformFacts {
  /** Running the Electron desktop app. */
  readonly isDesktopApp: boolean;
  /** Running the Capacitor mobile app. */
  readonly isMobileApp: boolean;
  /** Running the iOS app. */
  readonly isIosApp: boolean;
  /** Running the Android app. */
  readonly isAndroidApp: boolean;
  /** Host UI is in desktop mode (layout only — not a device fact). */
  readonly isDesktop: boolean;
  /** Host UI is in mobile mode (layout only — not a device fact). */
  readonly isMobile: boolean;
  /**
   * Host UI is in tablet shape (mobile mode with a large viewport; layout
   * only — the host recomputes it on resize/rotation). Phones report false.
   */
  readonly isTablet: boolean;
}

/**
 * Default platform facts: lazy getters over the host `Platform` singleton.
 *
 * Deliberately a live read rather than `{ ...Platform }`: a snapshot would
 * freeze at module load, which both diverges from the host's current state and
 * would silently change the default path of every existing caller/test that
 * flips `Platform` flags. The object is frozen — it exposes no writable state,
 * and production always observes the real host. Inject a plain object to
 * simulate another platform.
 */
export const hostPlatformFacts: HostPlatformFacts = Object.freeze({
  get isDesktopApp(): boolean {
    return Platform.isDesktopApp;
  },
  get isMobileApp(): boolean {
    return Platform.isMobileApp;
  },
  get isIosApp(): boolean {
    return Platform.isIosApp;
  },
  get isAndroidApp(): boolean {
    return Platform.isAndroidApp;
  },
  get isDesktop(): boolean {
    return Platform.isDesktop;
  },
  get isMobile(): boolean {
    return Platform.isMobile;
  },
  get isTablet(): boolean {
    return Platform.isTablet;
  },
});

/**
 * Version of the local EasySync path contract. This is deliberately separate
 * from V2 generation, remote scope and the IndexedDB authority revision.
 */
export const EASY_SYNC_STORAGE_LAYOUT_VERSION = 2 as const;
export const EASY_SYNC_LEGACY_STORAGE_LAYOUT_VERSION = 1 as const;

const EASY_SYNC_STORAGE_ROOT = {
  dataFile: "data.json",
  manifestFile: "manifest.json",
  selfSyncMainFile: "main.js",
  selfSyncStylesFile: "styles.css",
} as const;

const EASY_SYNC_STORAGE_LAYOUT = {
  version: EASY_SYNC_STORAGE_LAYOUT_VERSION,
  root: EASY_SYNC_STORAGE_ROOT,
  sidecars: {
    remoteStateFile: "state/legacy/remote-state.json",
    stateV2File: "state/v2/state-v2.json",
    stateV2NextFile: "state/v2/state-v2.next.json",
    stateV2PreviousFile: "state/v2/state-v2.previous.json",
    stateV2RecoveryFile: "state/v2/state-v2.recovery.json",
    stateV2ManifestFile: "state/v2/state-v2.manifest.json",
    stateV2ManifestNextFile: "state/v2/state-v2.manifest.next.json",
    stateV2AuthorityWitnessFile: "state/v2/state-v2.authority.json",
    stateV2AuthorityWitnessNextFile: "state/v2/state-v2.authority.next.json",
    stateV2IndexedDbRecoveryDir: "state/v2/indexeddb-recovery",
    stateV2RetiredManifestFile: "state/v2/state-v2.manifest.retired.json",
    stateV2RollbackFile: "state/v2/state-v2.rollback.json",
    stateV2ReactivationArchivePrefix: "state/v2/state-v2.reactivation-archive-",
    stateV2MigrationHoldFile: "state/v2/state-v2.migration-hold.json",
    stateV2MigrationHoldNextFile: "state/v2/state-v2.migration-hold.next.json",
    stateV2ScopeTransitionFile: "state/v2/state-v2.scope-transition.json",
    stateV2ScopeTransitionNextFile: "state/v2/state-v2.scope-transition.next.json",
    stateV2CorruptSourcePrefix: "state/v2/state-v2.corrupt-source-",
    stateV2CorruptRecoveryFile: "state/v2/state-v2.corrupt-recovery.json",
    stateV2CorruptRecoveryNextFile: "state/v2/state-v2.corrupt-recovery.next.json",
    stateV2CorruptPublicationFile: "state/v2/state-v2.corrupt-publication.json",
    stateV2CorruptPublicationNextFile: "state/v2/state-v2.corrupt-publication.next.json",
    stateV1BackupFile: "state/legacy/state-v1.backup.json",
    baseContentFile: "state/legacy/base-content.json",
    deletionLedgerFile: "state/legacy/deletion-ledger.jsonl",
    cloudOnlyRecordsFile: "state/cloud-only-records.json",
    ancestorsV2Dir: "objects/ancestors-v2",
    // Retired manifest: no longer written or read. Kept only so legacy
    // exclusion, migration and device-local cleanup can still name it.
    ancestorManifestV2File: "objects/ancestor-manifest-v2.json",
    ancestorManifestV2NextFile: "objects/ancestor-manifest-v2.next.json",
    logsDir: "logs",
    tmpDir: "runtime",
    scanCacheFile: "runtime/cache/scan-cache.json",
    remoteEnumCheckpointFile: "runtime/cache/remote-enum-checkpoint.json",
    remoteSnapshotCacheFile: "runtime/cache/remote-snapshot-cache.json",
  },
} as const;

const EASY_SYNC_LEGACY_STORAGE_LAYOUT = {
  version: EASY_SYNC_LEGACY_STORAGE_LAYOUT_VERSION,
  root: EASY_SYNC_STORAGE_ROOT,
  sidecars: {
    remoteStateFile: "remote-state.json",
    stateV2File: "state-v2.json",
    stateV2NextFile: "state-v2.next.json",
    stateV2PreviousFile: "state-v2.previous.json",
    stateV2RecoveryFile: "state-v2.recovery.json",
    stateV2ManifestFile: "state-v2.manifest.json",
    stateV2ManifestNextFile: "state-v2.manifest.next.json",
    stateV2AuthorityWitnessFile: "state-v2.authority.json",
    stateV2AuthorityWitnessNextFile: "state-v2.authority.next.json",
    stateV2IndexedDbRecoveryDir: "state-v2-indexeddb-recovery",
    stateV2RetiredManifestFile: "state-v2.manifest.retired.json",
    stateV2RollbackFile: "state-v2.rollback.json",
    stateV2ReactivationArchivePrefix: "state-v2.reactivation-archive-",
    stateV2MigrationHoldFile: "state-v2.migration-hold.json",
    stateV2MigrationHoldNextFile: "state-v2.migration-hold.next.json",
    stateV2ScopeTransitionFile: "state-v2.scope-transition.json",
    stateV2ScopeTransitionNextFile: "state-v2.scope-transition.next.json",
    stateV2CorruptSourcePrefix: "state-v2.corrupt-source-",
    stateV2CorruptRecoveryFile: "state-v2.corrupt-recovery.json",
    stateV2CorruptRecoveryNextFile: "state-v2.corrupt-recovery.next.json",
    stateV2CorruptPublicationFile: "state-v2.corrupt-publication.json",
    stateV2CorruptPublicationNextFile: "state-v2.corrupt-publication.next.json",
    stateV1BackupFile: "state-v1.backup.json",
    baseContentFile: "base-content.json",
    deletionLedgerFile: "state/legacy/deletion-ledger.jsonl",
    // Same spelling in both layouts on purpose: this file was introduced after
    // the 1.1.3 cutover, so there is no legacy copy to migrate from.
    cloudOnlyRecordsFile: "state/cloud-only-records.json",
    ancestorsV2Dir: "ancestors-v2",
    ancestorManifestV2File: "ancestor-manifest-v2.json",
    ancestorManifestV2NextFile: "ancestor-manifest-v2.next.json",
    logsDir: "logs",
    tmpDir: "tmp",
    scanCacheFile: "scan-cache.json",
    remoteEnumCheckpointFile: "remote-enum-checkpoint.json",
    remoteSnapshotCacheFile: "remote-snapshot-cache.json",
  },
} as const;

export type TimeoutHandle = number;
export type IntervalHandle = number;
export type AnimationFrameHandle = number;

type TimerWindow = Pick<Window, "setTimeout" | "clearTimeout" | "setInterval" | "clearInterval">;
type AnimationWindow = Pick<Window, "requestAnimationFrame" | "cancelAnimationFrame">;
const fallbackWindow = typeof window !== "undefined" ? window : null;

export function getConfigDir(vault: Pick<Vault, "configDir">): string {
  return vault.configDir || DEFAULT_CONFIG_DIR;
}

const VAULT_PATH_KEY_CACHE_LIMIT = 200_000;
const vaultPathKeyCache = new Map<string, string>();

/**
 * Cross-device path identity used by EasySync and OneDrive. Display casing is
 * preserved elsewhere, but identity follows OneDrive's case-insensitive NFC
 * namespace so a path cannot bypass protection on Windows or macOS and then
 * collide when another device syncs it. The fold pins en-US: the anchor is
 * the cloud namespace's casing rule, never the host locale (Turkish I→ı
 * and friends would drift identity across devices or locale changes).
 *
 * The fold is a pure function of the path string, so results are kept in a
 * per-path table (2026-12-26). A zero-change round folds the same committed
 * paths from the scope predicate, the host-index-invisible check, remote
 * keys and identity comparisons; on long CJK paths `toLocaleLowerCase` was
 * the hottest call of the planning stretch that blocks the UI thread.
 * `identityPath` reads the same table. The executor drops it at each
 * planning entry (`resetVaultPathKeyCache`), and passing the limit drops it
 * once instead of growing with the session.
 */
export function normalizeVaultPathKey(path: string): string {
  const cached = vaultPathKeyCache.get(path);
  if (cached !== undefined) return cached;
  const folded = path.replace(/\\/g, "/").normalize("NFC").toLocaleLowerCase("en-US");
  if (vaultPathKeyCache.size >= VAULT_PATH_KEY_CACHE_LIMIT) {
    vaultPathKeyCache.clear();
  }
  vaultPathKeyCache.set(path, folded);
  return folded;
}

/** Drop the per-round path fold table (executor planning entry). */
export function resetVaultPathKeyCache(): void {
  vaultPathKeyCache.clear();
}

/** Every sidecar key of the current storage layout, in declaration order.
 *  Exported for the test-side completeness gate
 *  `tests/easy-sync-storage-layout.test.ts`, which proves no key was silently
 *  left out of the migration table. */
export const EASY_SYNC_SIDECAR_KEYS = Object.keys(
  EASY_SYNC_STORAGE_LAYOUT.sidecars,
) as ReadonlyArray<keyof typeof EASY_SYNC_STORAGE_LAYOUT.sidecars>;

/** The same key list for the migration-source (1.1.3) layout. The two sets must
 *  stay identical: a key present on only one side cannot be mapped. */
export const EASY_SYNC_LEGACY_SIDECAR_KEYS = Object.keys(
  EASY_SYNC_LEGACY_STORAGE_LAYOUT.sidecars,
) as ReadonlyArray<keyof typeof EASY_SYNC_LEGACY_STORAGE_LAYOUT.sidecars>;

export interface EasySyncPathSet {
  configDir: string;
  pluginRoot: string;
  pluginDir: string;
  pluginDirPrefix: string;
  storageLayoutVersion: number;
  dataFile: string;
  remoteStateFile: string;
  stateV2File: string;
  stateV2NextFile: string;
  stateV2PreviousFile: string;
  stateV2RecoveryFile: string;
  stateV2ManifestFile: string;
  stateV2ManifestNextFile: string;
  stateV2AuthorityWitnessFile: string;
  stateV2AuthorityWitnessNextFile: string;
  stateV2IndexedDbRecoveryDir: string;
  stateV2RetiredManifestFile: string;
  stateV2RollbackFile: string;
  stateV2ReactivationArchivePrefix: string;
  stateV2MigrationHoldFile: string;
  stateV2MigrationHoldNextFile: string;
  stateV2ScopeTransitionFile: string;
  stateV2ScopeTransitionNextFile: string;
  stateV2CorruptSourcePrefix: string;
  stateV2CorruptRecoveryFile: string;
  stateV2CorruptRecoveryNextFile: string;
  stateV2CorruptPublicationFile: string;
  stateV2CorruptPublicationNextFile: string;
  stateV1BackupFile: string;
  baseContentFile: string;
  deletionLedgerFile: string;
  /** Authoritative「仅云端」record family (device-local; never synced). */
  cloudOnlyRecordsFile: string;
  ancestorsV2Dir: string;
  /** Retired inventory; kept for legacy exclusion, migration and cleanup. */
  ancestorManifestV2File: string;
  ancestorManifestV2NextFile: string;
  logsDir: string;
  tmpDir: string;
  scanCacheFile: string;
  remoteEnumCheckpointFile: string;
  remoteSnapshotCacheFile: string;
  manifestFile: string;
}

function buildEasySyncPaths(
  vaultOrConfigDir: Pick<Vault, "configDir"> | string,
  pluginId: string,
  layout: typeof EASY_SYNC_STORAGE_LAYOUT | typeof EASY_SYNC_LEGACY_STORAGE_LAYOUT,
  /**
   * 账本实例的存放子目录（相对插件目录）；null／缺省＝原地存放。
   *
   * F1 云端分账：一台设备只容得下一本同步账时，切到另一个云端等于让第二个
   * 远端的文件写进第一本的账。落点按云端实例分开，靠的就是这个参数。
   *
   * 刻意只挂在**当前布局**上（旧布局是只读迁移源，永远是 OneDrive 那一本）。
   * OneDrive 传 null，路径逐字不变——老用户升级零迁移，出问题只退回旧行为。
   */
  bookDirectory: string | null = null,
): EasySyncPathSet {
  const configDir = typeof vaultOrConfigDir === "string"
    ? vaultOrConfigDir
    : getConfigDir(vaultOrConfigDir);
  const pluginRoot = `${configDir}/plugins/`;
  const pluginDir = `${pluginRoot}${pluginId}`;
  // `data.json` 与 `manifest.json` 由宿主按插件 id 固定，挪不动也不该挪；
  // 其余 sidecar 才按账本分目录。
  const sidecarBase = bookDirectory ? `${pluginDir}/${bookDirectory}` : pluginDir;
  const path = (relativePath: string): string => `${sidecarBase}/${relativePath}`;
  const sidecars = layout.sidecars;
  return {
    configDir,
    pluginRoot,
    pluginDir,
    pluginDirPrefix: `${pluginDir}/`,
    storageLayoutVersion: layout.version,
    dataFile: `${pluginDir}/${layout.root.dataFile}`,
    remoteStateFile: path(sidecars.remoteStateFile),
    stateV2File: path(sidecars.stateV2File),
    stateV2NextFile: path(sidecars.stateV2NextFile),
    stateV2PreviousFile: path(sidecars.stateV2PreviousFile),
    stateV2RecoveryFile: path(sidecars.stateV2RecoveryFile),
    stateV2ManifestFile: path(sidecars.stateV2ManifestFile),
    stateV2ManifestNextFile: path(sidecars.stateV2ManifestNextFile),
    stateV2AuthorityWitnessFile: path(sidecars.stateV2AuthorityWitnessFile),
    stateV2AuthorityWitnessNextFile: path(sidecars.stateV2AuthorityWitnessNextFile),
    stateV2IndexedDbRecoveryDir: path(sidecars.stateV2IndexedDbRecoveryDir),
    stateV2RetiredManifestFile: path(sidecars.stateV2RetiredManifestFile),
    stateV2RollbackFile: path(sidecars.stateV2RollbackFile),
    stateV2ReactivationArchivePrefix: path(sidecars.stateV2ReactivationArchivePrefix),
    stateV2MigrationHoldFile: path(sidecars.stateV2MigrationHoldFile),
    stateV2MigrationHoldNextFile: path(sidecars.stateV2MigrationHoldNextFile),
    stateV2ScopeTransitionFile: path(sidecars.stateV2ScopeTransitionFile),
    stateV2ScopeTransitionNextFile: path(sidecars.stateV2ScopeTransitionNextFile),
    stateV2CorruptSourcePrefix: path(sidecars.stateV2CorruptSourcePrefix),
    stateV2CorruptRecoveryFile: path(sidecars.stateV2CorruptRecoveryFile),
    stateV2CorruptRecoveryNextFile: path(sidecars.stateV2CorruptRecoveryNextFile),
    stateV2CorruptPublicationFile: path(sidecars.stateV2CorruptPublicationFile),
    stateV2CorruptPublicationNextFile: path(sidecars.stateV2CorruptPublicationNextFile),
    stateV1BackupFile: path(sidecars.stateV1BackupFile),
    baseContentFile: path(sidecars.baseContentFile),
    ancestorsV2Dir: path(sidecars.ancestorsV2Dir),
    ancestorManifestV2File: path(sidecars.ancestorManifestV2File),
    ancestorManifestV2NextFile: path(sidecars.ancestorManifestV2NextFile),
    logsDir: path(sidecars.logsDir),
    tmpDir: path(sidecars.tmpDir),
    scanCacheFile: path(sidecars.scanCacheFile),
    remoteEnumCheckpointFile: path(sidecars.remoteEnumCheckpointFile),
    remoteSnapshotCacheFile: path(sidecars.remoteSnapshotCacheFile),
    deletionLedgerFile: path(sidecars.deletionLedgerFile),
    cloudOnlyRecordsFile: path(sidecars.cloudOnlyRecordsFile),
    manifestFile: `${pluginDir}/${layout.root.manifestFile}`,
  };
}

/**
 * Path sets are pure functions of (configDir, pluginId, layout, bookDirectory)
 * and are read-only after construction, yet callers ask for them per file
 * (`isExcluded` asked four times per path). Cache the immutable result: the
 * scan loop is the hot consumer and a repeated 30-string construction per
 * file is host CPU spent on nothing.
 */
const EASY_SYNC_PATHS_CACHE_LIMIT = 64;
const easySyncPathsCache = new Map<string, EasySyncPathSet>();

function cachedEasySyncPaths(
  configDir: string,
  pluginId: string,
  layout:
    | typeof EASY_SYNC_STORAGE_LAYOUT
    | typeof EASY_SYNC_LEGACY_STORAGE_LAYOUT,
  bookDirectory: string | null,
): EasySyncPathSet {
  const key = `${configDir}\u0000${pluginId}\u0000${layout.version}\u0000${
    bookDirectory ?? ""
  }`;
  const cached = easySyncPathsCache.get(key);
  if (cached !== undefined) return cached;
  const built = Object.freeze(
    buildEasySyncPaths(configDir, pluginId, layout, bookDirectory),
  );
  easySyncPathsCache.set(key, built);
  if (easySyncPathsCache.size > EASY_SYNC_PATHS_CACHE_LIMIT) {
    const oldest = easySyncPathsCache.keys().next().value;
    if (oldest !== undefined) easySyncPathsCache.delete(oldest);
  }
  return built;
}

/**
 * 当前存储布局下的一份账本路径。
 *
 * `bookDirectory` 见 `buildEasySyncPaths`：null／缺省＝原地（OneDrive 与所有
 * 既有调用点逐字不变），非空＝该云端实例自己的账本目录。**旧布局永远没有
 * 账本子目录**——它是只读迁移源，永远只描述 OneDrive 那一本账。
 */
export function getEasySyncPaths(
  vaultOrConfigDir: Pick<Vault, "configDir"> | string,
  pluginId = "easy-sync",
  bookDirectory: string | null = null,
): EasySyncPathSet {
  const configDir = typeof vaultOrConfigDir === "string"
    ? vaultOrConfigDir
    : getConfigDir(vaultOrConfigDir);
  return cachedEasySyncPaths(
    configDir,
    pluginId,
    EASY_SYNC_STORAGE_LAYOUT,
    bookDirectory,
  );
}

/** Paths emitted by public 1.1.3 / v1 builds, used only during local migration. */
export function getEasySyncLegacyPaths(
  vaultOrConfigDir: Pick<Vault, "configDir"> | string,
  pluginId = "easy-sync",
): EasySyncPathSet {
  const configDir = typeof vaultOrConfigDir === "string"
    ? vaultOrConfigDir
    : getConfigDir(vaultOrConfigDir);
  return cachedEasySyncPaths(
    configDir,
    pluginId,
    EASY_SYNC_LEGACY_STORAGE_LAYOUT,
    null,
  );
}

const EASY_SYNC_SELF_SYNC_FILE_NAMES: ReadonlySet<string> = new Set([
  EASY_SYNC_STORAGE_LAYOUT.root.selfSyncMainFile,
  EASY_SYNC_STORAGE_LAYOUT.root.manifestFile,
  EASY_SYNC_STORAGE_LAYOUT.root.selfSyncStylesFile,
]);

/** Exact EasySync bundle files owned by the self-sync feature.
 *
 *  `installedPluginDir` is the host-reported `manifest.dir`; pass it when the
 *  call site knows the running folder, because a manual install may live in a
 *  folder that is not named after the manifest id (`EasySync` vs `easy-sync`).
 */
export function isEasySyncSelfSyncFilePath(
  path: string,
  configDir = DEFAULT_CONFIG_DIR,
  pluginId = "easy-sync",
  installedPluginDir?: string,
): boolean {
  const pluginDir = installedPluginDir?.trim()
    ? installedPluginDir.replace(/\/+$/, "")
    : getEasySyncPaths(configDir, pluginId).pluginDir;
  const prefix = normalizeVaultPathKey(`${pluginDir}/`);
  const normalizedPath = normalizeVaultPathKey(path);
  if (!normalizedPath.startsWith(prefix)) return false;
  const relativePath = normalizedPath.slice(prefix.length);
  return !relativePath.includes("/")
    && EASY_SYNC_SELF_SYNC_FILE_NAMES.has(relativePath);
}

const OBSIDIAN_MANAGED_CONFIG_FILES: ReadonlySet<string> = new Set([
  "app.json",
  "appearance.json",
  "hotkeys.json",
  "core-plugins.json",
  "community-plugins.json",
  "bookmarks.json",
]);

/** Obsidian configuration whitelist single-file objects under `<configDir>/`. */
export function isObsidianManagedConfigPath(
  path: string,
  configDir: string,
): boolean {
  // These files are live host-owned state. Their absence is not a durable
  // delete signal, so the present side restores the missing side.
  const normalizedDir = normalizeVaultPathKey(configDir)
    .replace(/^\/+|\/+$/g, "");
  const normalizedPath = normalizeVaultPathKey(path);
  if (!normalizedDir || !normalizedPath.startsWith(`${normalizedDir}/`)) return false;
  return OBSIDIAN_MANAGED_CONFIG_FILES.has(
    normalizedPath.slice(normalizedDir.length + 1),
  );
}

/**
 * The config-whitelist owner surface that is a *directory subtree* rather than
 * a single managed file: the 「主题与代码片段」row of the sync-scope settings
 * (`docs/topics/同步范围边界.md` 功能矩阵, `<configDir>/themes/` +
 * `<configDir>/snippets/`). It travels with the managed config files because
 * both are one row each on the same settings screen, so a mode rule that keeps
 * 「配置」 untouched has to cover them together (2026-10-12 review: leaving
 * these two out made one-way mode revert local CSS edits and hide new snippets
 * from uploads).
 */
const CONFIG_WHITELIST_DIRECTORIES: ReadonlySet<string> = new Set([
  "themes",
  "snippets",
]);

/**
 * True for a path inside a whitelisted config *directory* subtree, including
 * the directory itself (folder plan items target the directory path exactly).
 * Matches on the normalized relative remainder, so `<configDir>/themes/x.css`
 * counts while a vault-level `themes/x.css` does not.
 */
export function isObsidianConfigWhitelistDirectoryPath(
  path: string,
  configDir: string,
): boolean {
  const normalizedDir = normalizeVaultPathKey(configDir)
    .replace(/^\/+|\/+$/g, "");
  const normalizedPath = normalizeVaultPathKey(path);
  if (!normalizedDir || !normalizedPath.startsWith(`${normalizedDir}/`)) {
    return false;
  }
  const remainder = normalizedPath.slice(normalizedDir.length + 1);
  const firstSegment = remainder.split("/")[0];
  return CONFIG_WHITELIST_DIRECTORIES.has(firstSegment);
}

const COMMUNITY_PLUGIN_MANAGED_FILE_NAMES: ReadonlySet<string> = new Set([
  "main.js",
  "manifest.json",
  "styles.css",
  "data.json",
]);

/** Shared plugin-id grammar for bundle paths, manifest ids and scope exemption. */
export const COMMUNITY_PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/i;

/** One community-plugin managed file (`<configDir>/plugins/<id>/<file>`):
 *  the code bundle members and plugin data. */
function isCommunityPluginManagedPath(
  path: string,
  configDir: string,
): boolean {
  const normalizedDir = normalizeVaultPathKey(configDir)
    .replace(/^\/+|\/+$/g, "");
  const normalizedPath = normalizeVaultPathKey(path);
  const prefix = `${normalizedDir}/plugins/`;
  if (!normalizedDir || !normalizedPath.startsWith(prefix)) return false;
  const parts = normalizedPath.slice(prefix.length).split("/");
  if (parts.length !== 2) return false;
  return COMMUNITY_PLUGIN_ID_PATTERN.test(parts[0])
    && COMMUNITY_PLUGIN_MANAGED_FILE_NAMES.has(parts[1]);
}

/** Plugin code/data and managed configuration are functional objects under
 *  their own switches, not user content; the device large-file ceiling must
 *  not silently exclude them (2026-12-30). Scope predicates still decide
 *  whether they participate at all. */
function isPathExemptFromSizeLimit(
  path: string,
  configDir: string,
  installedPluginDir?: string,
): boolean {
  return isEasySyncSelfSyncFilePath(
    path,
    configDir,
    undefined,
    installedPluginDir,
  )
    || isCommunityPluginManagedPath(path, configDir)
    || isObsidianManagedConfigPath(path, configDir)
    || isObsidianConfigWhitelistDirectoryPath(path, configDir);
}

/** Device large-file ceiling as a scope rule (2026-12-14): a path over it is
 *  outside the sync scope. Missing size is fail-open; plugin code/data and
 *  managed configuration are exempt (2026-12-30) so a low content ceiling
 *  cannot silently cut functional sync objects. Both the scanner and the pure
 *  planner already import this module, so the shared predicate adds no
 *  startup module. */
export function isPathOverSizeLimit(
  path: string,
  size: number | undefined,
  maxFileSize: number | undefined,
  configDir: string,
  installedPluginDir?: string,
): boolean {
  return typeof size === "number"
    && Number.isFinite(size)
    && typeof maxFileSize === "number"
    && Number.isFinite(maxFileSize)
    && size > maxFileSize
    && !isPathExemptFromSizeLimit(path, configDir, installedPluginDir);
}

/**
 * `manifest.json` under the actually installed plugin folder.
 *
 * The update reminder needs the on-disk version of this very plugin. Looking it
 * up by plugin id alone misses manual installs whose folder is not named after
 * the manifest id (`EasySync` vs `easy-sync`), so the host-reported
 * `manifest.dir` wins whenever present. The fallback keeps every existing
 * call site (community bundles and id-derived folders) byte-identical.
 */
export function getEasySyncInstalledManifestFile(
  configDir: string,
  pluginId = "easy-sync",
  installedPluginDir?: string,
): string {
  const installedDir = installedPluginDir?.trim()
    ? installedPluginDir.trim().replace(/\\/g, "/").replace(/\/+$/, "")
    : getEasySyncPaths(configDir, pluginId).pluginDir;
  return `${installedDir}/manifest.json`;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isStringRecord(value: unknown): value is Record<string, string> {
  if (!isRecord(value)) return false;
  return Object.values(value).every((entry) => typeof entry === "string");
}

/**
 * Human-readable error text. This is the shared extraction of the previously
 * inlined `error instanceof Error ? error.message : String(error)` expression
 * and preserves that exact string form: Error message as-is, everything else
 * via `String(...)`.
 */
export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getCurrentWindow(): Window | null {
  return typeof window !== "undefined" ? (window.activeWindow ?? window) : null;
}

function hasTimerMethods(value: unknown): value is TimerWindow {
  return typeof value === "object"
    && value !== null
    && typeof (value as TimerWindow).setTimeout === "function"
    && typeof (value as TimerWindow).clearTimeout === "function"
    && typeof (value as TimerWindow).setInterval === "function"
    && typeof (value as TimerWindow).clearInterval === "function";
}

function hasAnimationMethods(value: unknown): value is AnimationWindow {
  return typeof value === "object"
    && value !== null
    && typeof (value as AnimationWindow).requestAnimationFrame === "function"
    && typeof (value as AnimationWindow).cancelAnimationFrame === "function";
}

function getTimerWindow(): TimerWindow {
  // M2: timers always live on the main `window`, never on `activeWindow`.
  // Resolving `activeWindow` separately at set and clear time let window A
  // create a timer that window B's clear could not remove (the handle then
  // fires on a dead owner or is mis-cleared), and mixed literal `window`
  // call sites could not pair with the compat clear at all. Official 1.15.1+
  // guidance is also explicit: a timer set on a pop-out's `activeWindow` never
  // fires once that window closes, so use `window.setTimeout`. rAF stays on
  // the active window (animation is owned by the visible document).
  const mainWindow = typeof window !== "undefined" ? window : null;
  if (hasTimerMethods(mainWindow)) return mainWindow;
  if (hasTimerMethods(fallbackWindow)) return fallbackWindow;
  throw new Error("Timer APIs unavailable");
}

function getAnimationWindow(): AnimationWindow | null {
  const currentWindow = getCurrentWindow();
  if (hasAnimationMethods(currentWindow)) return currentWindow;
  return hasAnimationMethods(fallbackWindow) ? fallbackWindow : null;
}

export function compatSetTimeout(
  handler: () => unknown,
  timeout?: number,
): TimeoutHandle {
  return getTimerWindow().setTimeout(handler, timeout);
}

export function compatClearTimeout(handle: TimeoutHandle | null | undefined): void {
  if (handle == null) return;
  getTimerWindow().clearTimeout(handle);
}

/** Yield one full macrotask without the browser's nested-timer clamp.
 *
 *  `setTimeout(0)` is clamped to ~4 ms once timers are nested a few levels;
 *  a warm scan yielding every 50 examined files would turn that into seconds
 *  of wall clock on a 100k-file vault. A MessageChannel task is a normal
 *  macrotask (the host stays repaintable) without the timer clamp. Hosts
 *  without MessageChannel fall back to the previous zero-delay timer.
 *
 *  The plugin and the host UI share one thread, so any CPU stretch of a sync
 *  round that never yields is a freeze for as long as it runs. Every stretch
 *  that splits at a step boundary takes this in between: the local scan, the
 *  executor's convergence passes and the plan build / finalize steps.
 */
export function yieldToHost(): Promise<void> {
  if (typeof MessageChannel === "undefined") {
    return new Promise<void>((resolve) => {
      compatSetTimeout(() => resolve(), 0);
    });
  }
  return new Promise<void>((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      channel.port2.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

/** 规划让出时发现用户已取消；沿调用链抛到主 catch，按取消而非失败收尾。 */
export class SyncPlanningCancelledError extends Error {
  constructor() {
    super("sync cancelled during planning");
    this.name = "SyncPlanningCancelledError";
  }
}

/**
 * 给规划内核与规划期大哈希用的取消感知让出口：先真正让出宿主，再看本轮
 * 是否已取消；取消后立即中断生成器，不再跑完剩余规划/哈希后才在下一个
 * 固定检查点停下。同步调用方（测试/纯函数）仍用同步步骤，不经此口。
 */
export function createCancellablePlanningYield(
  yieldHost: () => Promise<void>,
  isCancelled: () => boolean,
): () => Promise<void> {
  return async (): Promise<void> => {
    await yieldHost();
    if (isCancelled()) throw new SyncPlanningCancelledError();
  };
}

export function compatSetInterval(
  handler: () => unknown,
  timeout?: number,
): IntervalHandle {
  return getTimerWindow().setInterval(handler, timeout);
}

export function compatClearInterval(handle: IntervalHandle | null | undefined): void {
  if (handle == null) return;
  getTimerWindow().clearInterval(handle);
}

export function compatRequestAnimationFrame(
  callback: FrameRequestCallback,
): AnimationFrameHandle {
  const compatWindow = getAnimationWindow();
  if (compatWindow) {
    return compatWindow.requestAnimationFrame(callback);
  }
  return getTimerWindow().setTimeout(() => callback(Date.now()), 16);
}

export function compatCancelAnimationFrame(handle: AnimationFrameHandle | null | undefined): void {
  if (handle == null) return;
  const compatWindow = getAnimationWindow();
  if (compatWindow) {
    compatWindow.cancelAnimationFrame(handle);
    return;
  }
  getTimerWindow().clearTimeout(handle);
}

/**
 * Abort-signal and sleep primitives shared by every layer that can be
 * cancelled mid-flight (the remote clients and the engine's IndexedDB staging
 * alike), so no layer has to reach into another one for them.
 */
export function abortError(): Error {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/**
 * An `AbortError` this engine did not request: the host or transport cancelled
 * the request on its own. Obsidian mobile aborts in-flight WebView requests
 * when the app is backgrounded, so the rejection arrives while our own abort
 * signal never fired (2026-12-06 field: switching back showed a raw
 * "AbortError" sync failure and paused auto sync). A real user/engine cancel
 * always carries `signal.aborted`, so callers must not read this shape as
 * cancellation.
 */
export function isUnrequestedAbortError(
  error: unknown,
  signal: AbortSignal | null | undefined,
): boolean {
  return isAbortError(error) && signal?.aborted !== true;
}

/** Throw when the signal is aborted. Without a message the caller gets the
 *  default `abortError()`; passing a message selects the DOMException shape
 *  used by the IndexedDB staging paths so their error text is preserved. */
export function throwIfAborted(
  signal: AbortSignal | null | undefined,
  message?: string,
): void {
  if (!signal?.aborted) return;
  throw message === undefined ? abortError() : new DOMException(message, "AbortError");
}

export function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => compatSetTimeout(() => resolve(), ms));
}

export function sleepWithAbort(ms: number, signal: AbortSignal | null): Promise<void> {
  if (!signal) return sleep(ms);
  throwIfAborted(signal);
  return new Promise<void>((resolve, reject) => {
    const timer = compatSetTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      compatClearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
