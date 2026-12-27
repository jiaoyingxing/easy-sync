/**
 * Pure file decision planner.
 *
 * V2-10 extracted the proven three-way decision rules from the legacy
 * SyncEngine class. V2-14 removed that production facade and V2-16b removed
 * the production pre-manifest adapter; this module now serves only the
 * canonical V2 planner and the frozen public-1.1.3 test fixture.
 * It owns no adapter, Graph client, state store, mutation, or runtime cache.
 *
 * The snapshot-shaped input remains only for the frozen public-1.1.3 fixture.
 * The V2-11 canonical planner derives these facts from one committed envelope revision
 * and keeps the observable decisions under the same behavior contract.
 */

import {
  isEasySyncSelfSyncFilePath,
  isPathOverSizeLimit,
  normalizeVaultPathKey,
  type HostPlatformFacts,
} from "../obsidian-compat";
import {
  compareEasySyncBuildStamps,
  parseEasySyncBuildStamp,
} from "../build-version";
import { compareCommunityPluginVersions } from "./community-plugin-bundle";
import {
  runPlanningStepsSync,
  type PlanningYieldPoint,
} from "./planning-yield-steps";

import {
  type BaseFileEntry,
  type LocalFileEntry,
  type RemoteFileEntry,
  SyncActionType,
  type SyncPlan,
  type SyncPlanItem,
} from "./types";
import {
  DEFAULT_REMOTE_NAMING_POLICY,
  type RemoteNamingPolicy,
} from "./provider-naming-policy";
import { PLAN_REASON } from "./plan-reason";

/**
 * True when any path segment has a name OneDrive can never store (Graph
 * rejects such items with 400 even when the URL is correctly percent-encoded,
 * so the path can never exist remotely). The remote index can therefore never
 * contain this path and no remote-targeting action can ever succeed for it.
 */
export function hasOneDriveInvalidNamePath(
  path: string,
  policy: RemoteNamingPolicy = DEFAULT_REMOTE_NAMING_POLICY,
): boolean {
  return path.split("/").some(
    (segment) => policy.describeInvalidName(segment) !== null,
  );
}

/** POSIX-style mobile filesystems (Android FUSE/ext4, iOS APFS) cap one name
 * component at 255 UTF-8 bytes. */
export const MOBILE_LOCAL_FILE_NAME_MAX_UTF8_BYTES = 255;

/** Only the mobile apps opt into the local name preflight; desktop keeps its
 * existing path rules and every fixture without this fact stays byte-identical. */
export function localFileNameLimitBytesFor(
  platform: Pick<HostPlatformFacts, "isAndroidApp" | "isIosApp">,
): number | undefined {
  return platform.isAndroidApp || platform.isIosApp
    ? MOBILE_LOCAL_FILE_NAME_MAX_UTF8_BYTES
    : undefined;
}

/** True when any vault-relative path segment exceeds the platform's UTF-8
 * filename byte limit. Pure: the caller supplies the device limit. */
export function hasTooLongLocalNamePath(
  path: string,
  limitBytes: number,
): boolean {
  const encoder = new TextEncoder();
  return path.split("/").some(
    (segment) => encoder.encode(segment).byteLength > limitBytes,
  );
}

/** Turn one planned local file/folder materialisation or relocation that this
 * device provably cannot store into the existing visible skip family (no
 * transfer, no local write/rename, no error count, no automatic-sync pause).
 * `MoveLocalFile`/`MoveLocalFolder` are included because a remote rename or
 * move onto an over-limit path emits a local rename; the folder move still
 * carries its descendants, so only the folder row becomes the skip. Other
 * actions are returned untouched; undefined limits leave every existing caller
 * unchanged. */
export function toLocalFileNameLimitSkipItem(
  item: SyncPlanItem,
  limitBytes: number | undefined,
): SyncPlanItem {
  if (
    limitBytes === undefined
    || (
      item.type !== SyncActionType.Download
      && item.type !== SyncActionType.CreateLocalFolder
      && item.type !== SyncActionType.MoveLocalFile
      && item.type !== SyncActionType.MoveLocalFolder
    )
    || !hasTooLongLocalNamePath(item.path, limitBytes)
  ) return item;
  return {
    type: SyncActionType.SkipOneDriveInvalidName,
    path: item.path,
    reason: PLAN_REASON.localFileNameTooLong,
    ...(item.remote ? { remote: item.remote } : {}),
  };
}

/** Apply the local-name preflight to a finished plan item list. Absent limit
 * returns a shallow copy with the exact prior item behaviour. */
export function applyLocalFileNameLimitToPlanItems(
  items: readonly SyncPlanItem[],
  limitBytes: number | undefined,
): SyncPlanItem[] {
  if (limitBytes === undefined) return [...items];
  return items.map((item) => toLocalFileNameLimitSkipItem(item, limitBytes));
}

export interface FileDecisionFactsV2 {
  localEntries: readonly LocalFileEntry[];
  remoteEntries: readonly RemoteFileEntry[];
  baseEntries: readonly BaseFileEntry[];
  skippedLarge: readonly string[];
  /**
   * Paths whose bytes are deliberately not on this device (the user released
   * them to free space; the cloud copy is all that is left). Their local
   * absence is not a deletion signal, so every decision for these paths is
   * suppressed. Optional and defaulting to empty keeps every existing caller
   * and fixture byte-identical.
   */
  cloudOnlyPaths?: readonly string[];
  configDir: string;
  /**
   * Installed EasySync plugin folder (`manifest.dir`) when known. The device
   * size gate never applies to the self-sync bundle while the device keeps
   * self-sync on; a low threshold must not cut the plugin-update path in
   * either direction.
   */
  ownPluginDir?: string;
  /**
   * Large-file exclusion threshold in bytes (device setting). Absent or
   * non-finite disables the download-side gate — the gate may only narrow
   * the executable set, so missing evidence never widens exclusion.
   */
  maxFileSizeBytes?: number;
  /**
   * Hard single-upload limit for a provider without resumable upload
   * (WebDAV). Providers with upload sessions pass undefined: their
   * `maxSinglePutBytes` is a session cutover, not a cap.
   */
  providerUploadLimitBytes?: number;
  /** 远端命名策略；缺省为 OneDrive 历史口径。 */
  namingPolicy?: RemoteNamingPolicy;
}

export function remoteContentMatchesBase(
  remote: RemoteFileEntry | undefined,
  base: BaseFileEntry,
): boolean {
  return Boolean(
    remote?.sha256Hash
      && remote.size === base.size
      && remote.sha256Hash.toLowerCase() === base.hash,
  );
}

const OBSIDIAN_MANAGED_CONFIG_FILES = new Set([
  "app.json",
  "appearance.json",
  "hotkeys.json",
  "core-plugins.json",
  "community-plugins.json",
  "bookmarks.json",
]);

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

/**
 * EasySync self-sync never treats a missing remote bundle file as authority
 * to delete the running local plugin. The next canonical action restores the
 * cloud copy from the locally present bundle.
 */
export function protectEasySyncSelfSyncPlan(
  items: readonly SyncPlanItem[],
  configDir: string,
  pluginId = "easy-sync",
  installedPluginDir?: string,
): SyncPlanItem[] {
  return items.map((item) => {
    if (
      item.local
      && !item.remote
      && isEasySyncSelfSyncFilePath(
        item.path,
        configDir,
        pluginId,
        installedPluginDir,
      )
      && (
        item.type === SyncActionType.Conflict
        || item.type === SyncActionType.ConfirmLocalDelete
      )
    ) {
      return {
        type: SyncActionType.Upload,
        path: item.path,
        local: item.local,
      };
    }
    return item;
  });
}

/**
 * Ordered outcome for one EasySync self-sync bundle conflict. `paths` are the
 * exact conflict rows that were ordered; one-sided bundle items are checked
 * for compatibility but not rewritten.
 */
export interface SelfSyncBundleResolutionV2 {
  direction: "local" | "remote";
  paths: string[];
}

interface SelfSyncBundleResolutionInputV2 {
  items: readonly SyncPlanItem[];
  /** Exact self-sync file paths under the real install folder. */
  bundlePaths: readonly string[];
  localManifestVersion: string | null;
  remoteManifestVersion: string | null;
  /** Needed only when the manifest versions are equal (or unparseable). */
  localMainText?: string;
  remoteMainText?: string;
}

/**
 * Order a self-sync bundle conflict by official version first, then by the
 * build stamp baked into main.js. Returns null when the two sides cannot be
 * ordered, so the caller keeps the existing per-file conflict rows instead of
 * guessing (mtime is deliberately never an input: it is device-local and
 * user-changeable, see 同步证据分层与裁决原理).
 *
 * Compatibility is bundle-wide: a local win is refused when any other member
 * already plans a Download (that would mix the two builds), and a remote win
 * is refused when any member already plans an Upload. Any other action type
 * (delete/retire) also refuses the whole bundle.
 */
export function planSelfSyncBundleResolutionV2(
  input: SelfSyncBundleResolutionInputV2,
): SelfSyncBundleResolutionV2 | null {
  const bundleKeys = new Set(input.bundlePaths.map(normalizeVaultPathKey));
  const bundleItems = input.items.filter((item) =>
    bundleKeys.has(normalizeVaultPathKey(item.path)));
  const conflicts = bundleItems.filter((item) =>
    item.type === SyncActionType.Conflict);
  if (conflicts.length === 0) return null;

  let uploads = 0;
  let downloads = 0;
  for (const item of bundleItems) {
    if (item.type === SyncActionType.Upload) uploads += 1;
    else if (item.type === SyncActionType.Download) downloads += 1;
    else if (item.type !== SyncActionType.Conflict) return null;
  }

  const direction = decideSelfSyncBundleDirectionV2(input);
  if (direction === null) return null;
  if (direction === "local" && downloads > 0) return null;
  if (direction === "remote" && uploads > 0) return null;
  return { direction, paths: conflicts.map((item) => item.path) };
}

function decideSelfSyncBundleDirectionV2(
  input: SelfSyncBundleResolutionInputV2,
): "local" | "remote" | null {
  if (input.localManifestVersion && input.remoteManifestVersion) {
    const versionComparison = compareCommunityPluginVersions(
      input.localManifestVersion,
      input.remoteManifestVersion,
    );
    if (versionComparison !== null && versionComparison !== 0) {
      return versionComparison > 0 ? "local" : "remote";
    }
  }

  // Same (or unparseable) manifest version: the only remaining official
  // signal is the build stamp inside main.js. A stamped build is newer than
  // an unstamped one because stamps only exist from this feature onward.
  if (!input.localMainText || !input.remoteMainText) return null;
  const localStamp = parseEasySyncBuildStamp(input.localMainText);
  const remoteStamp = parseEasySyncBuildStamp(input.remoteMainText);
  if (localStamp && remoteStamp) {
    const stampComparison = compareEasySyncBuildStamps(localStamp, remoteStamp);
    if (stampComparison === 0) return null;
    return stampComparison > 0 ? "local" : "remote";
  }
  if (localStamp) return "local";
  if (remoteStamp) return "remote";
  return null;
}

/**
 * Rewrite only the ordered conflict rows to the winning direction. A local win
 * becomes an Upload conditioned on the exact NEW remote eTag that was compared
 * in the conflict (using the older base token here would make the upload fail
 * its If-Match and immediately re-queue the same conflict). A remote win
 * becomes the ordinary Download of that same remote version.
 */
export function applySelfSyncBundleResolutionV2(
  items: readonly SyncPlanItem[],
  resolution: SelfSyncBundleResolutionV2,
): SyncPlanItem[] {
  const targetKeys = new Set(resolution.paths.map(normalizeVaultPathKey));
  return items.map((item) => {
    if (!targetKeys.has(normalizeVaultPathKey(item.path))) return item;
    if (item.type !== SyncActionType.Conflict) return item;
    if (resolution.direction === "local") {
      if (!item.local || !item.remote) return item;
      return {
        type: SyncActionType.Upload,
        path: item.path,
        local: item.local,
        remote: item.remote,
        baseEtag: item.remote.eTag,
      };
    }
    if (!item.remote) return item;
    return {
      type: SyncActionType.Download,
      path: item.path,
      ...(item.local ? { local: item.local } : {}),
      remote: item.remote,
    };
  });
}

/**
 * Generate the file portion of a sync plan from complete three-way facts.
 */
export function generateFileDecisionPlanV2(
  facts: FileDecisionFactsV2,
): SyncPlan {
  return runPlanningStepsSync(generateFileDecisionPlanStepsV2(facts));
}

const FILE_DECISION_CHUNK_SIZE = 512;

export function* generateFileDecisionPlanStepsV2(
  facts: FileDecisionFactsV2,
): Generator<PlanningYieldPoint, SyncPlan, void> {
  const {
    localEntries,
    remoteEntries,
    baseEntries,
    skippedLarge,
    cloudOnlyPaths,
    configDir,
    ownPluginDir,
    maxFileSizeBytes,
    providerUploadLimitBytes,
    namingPolicy = DEFAULT_REMOTE_NAMING_POLICY,
  } = facts;
  const localMap = new Map<string, LocalFileEntry>();
  const remoteMap = new Map<string, RemoteFileEntry>();
  const baseMap = new Map<string, BaseFileEntry>();
  let processed = 0;
  for (const entry of localEntries) {
    localMap.set(entry.path, entry);
    processed += 1;
    if (processed % FILE_DECISION_CHUNK_SIZE === 0) yield "chunk";
  }
  processed = 0;
  for (const entry of remoteEntries) {
    remoteMap.set(entry.path, entry);
    processed += 1;
    if (processed % FILE_DECISION_CHUNK_SIZE === 0) yield "chunk";
  }
  processed = 0;
  for (const entry of baseEntries) {
    baseMap.set(entry.path, entry);
    processed += 1;
    if (processed % FILE_DECISION_CHUNK_SIZE === 0) yield "chunk";
  }
  yield "stage";
  const cloudOnlySet = new Set(cloudOnlyPaths ?? []);
  // Both sides feed one size gate: the scan reports local files it refused to
  // read, and the remote index reports cloud files this device refuses to
  // fetch. A path over the ceiling is out of scope on either side, so it never
  // reaches a delete/conflict/rename decision; the final loop still emits the
  // zero-action summary row the sync view folds.
  const sizeGated = new Set(skippedLarge);
  processed = 0;
  for (const entry of remoteEntries) {
    if (isPathOverSizeLimit(
      entry.path,
      entry.size,
      maxFileSizeBytes,
      configDir,
      ownPluginDir,
    )) {
      sizeGated.add(entry.path);
    }
    processed += 1;
    if (processed % FILE_DECISION_CHUNK_SIZE === 0) yield "chunk";
  }
  yield "stage";

  const plan: SyncPlanItem[] = [];

  // Match files that disappeared locally with files that appeared locally by
  // SHA-256 hash, producing identity-preserving same-directory remote renames.
  const renames = detectRenames(
    localMap,
    remoteMap,
    baseMap,
    sizeGated,
    cloudOnlySet,
  );
  const renamedOldPaths = new Set(renames.keys());
  const renamedNewPaths = new Set(
    [...renames.values()].map((rename) => rename.newPath),
  );
  const unresolvedRelocationOldPaths = detectUnresolvedRelocations(
    localMap,
    remoteMap,
    baseMap,
    sizeGated,
    cloudOnlySet,
    renamedOldPaths,
  );
  yield "stage";

  for (const [oldPath, { newPath, localEntry, remoteEntry }] of renames) {
    if (hasOneDriveInvalidNamePath(newPath, namingPolicy)) {
      // Renaming the remote item to this path would fail forever with 400 and
      // leave an unreceipted intent that mutation recovery can never settle.
      // Surface a visible skip with a rename hint instead; the remote old path
      // stays marked as a rename source so it is never treated as a local
      // deletion, and renaming the local file to a storable name resumes the
      // ordinary rename plan next round.
      plan.push({
        type: SyncActionType.SkipOneDriveInvalidName,
        path: newPath,
        local: localEntry,
        remote: remoteEntry,
        reason: "reason.fileNameNotSyncable",
      });
      continue;
    }
    plan.push({
      type: SyncActionType.RenameRemote,
      path: newPath,
      renameFrom: oldPath,
      local: localEntry,
      remote: remoteEntry,
    });
  }

  const allPaths = new Set<string>();
  processed = 0;
  for (const entry of localEntries) {
    allPaths.add(entry.path);
    processed += 1;
    if (processed % FILE_DECISION_CHUNK_SIZE === 0) yield "chunk";
  }
  processed = 0;
  for (const entry of remoteEntries) {
    allPaths.add(entry.path);
    processed += 1;
    if (processed % FILE_DECISION_CHUNK_SIZE === 0) yield "chunk";
  }
  processed = 0;
  for (const entry of baseEntries) {
    allPaths.add(entry.path);
    processed += 1;
    if (processed % FILE_DECISION_CHUNK_SIZE === 0) yield "chunk";
  }
  yield "stage";

  processed = 0;
  for (const path of allPaths) {
    processed += 1;
    if (processed % FILE_DECISION_CHUNK_SIZE === 0) yield "chunk";
    // A deliberately-absent local file (released to free space) is neither a
    // deletion nor a conflict: the cloud copy is the only copy this device
    // intends to keep. Checked before every other skip so it always wins.
    //
    // Fetching one back is NOT expressed here. It is one queued side action
    // that never reaches this planner; making the round download it was the
    // roundabout path that, in its first form, removed the path from this set
    // and destroyed the cloud copy (2026-12-01 field data loss).
    if (cloudOnlySet.has(path)) continue;
    // Oversized files are intentionally absent from localEntries. They must
    // never be mistaken for a local deletion; the same set also carries cloud
    // files this device refuses to fetch.
    if (sizeGated.has(path)) continue;
    if (renamedOldPaths.has(path) || renamedNewPaths.has(path)) continue;
    // A path OneDrive can never store can never exist remotely, so no upload,
    // conflict or delete decision can ever succeed for it. Skip it visibly
    // instead of planning an upload that fails with 400 forever and re-blocks
    // mutation recovery. Renaming the local file to a storable name resumes
    // ordinary decisions next round.
    if (hasOneDriveInvalidNamePath(path, namingPolicy)) {
      plan.push({
        type: SyncActionType.SkipOneDriveInvalidName,
        path,
        local: localMap.get(path),
        reason: "reason.fileNameNotSyncable",
      });
      continue;
    }

    const local = localMap.get(path);
    const remote = remoteMap.get(path);
    const base = baseMap.get(path);

    if (unresolvedRelocationOldPaths.has(path) && remote && base) {
      plan.push({
        type: SyncActionType.Conflict,
        path,
        remote,
        reason: "reason.renameIdentityAmbiguous",
      });
      continue;
    }

    const item = classifyFileDecision(
      path,
      local,
      remote,
      base,
      configDir,
    );
    if (item) {
      // A provider without resumable upload cannot take a file over its
      // single-PUT limit at all; planning it as Upload would fail every
      // round (and pause auto-sync on a non-network error). Skip it with a
      // reason the UI can show instead. The self-sync bundle stays exempt.
      if (
        item.type === SyncActionType.Upload
        && local
        && Number.isFinite(providerUploadLimitBytes)
        && Number.isFinite(local.size)
        && local.size > (providerUploadLimitBytes as number)
        && !isEasySyncSelfSyncFilePath(path, configDir, undefined, ownPluginDir)
      ) {
        plan.push({
          type: SyncActionType.SkipLargeFile,
          path,
          reason: "reason.providerUploadLimit",
        });
      } else {
        plan.push(item);
      }
    }
  }

  yield "stage";
  for (const path of sizeGated) {
    // A path can be both oversized and cloud-only. Emitting the large-file row
    // here would surface a "skipped" entry for a file the user deliberately
    // released, so the cloud-only set keeps it out of the visible plan.
    if (cloudOnlySet.has(path)) continue;
    plan.push({
      type: SyncActionType.SkipLargeFile,
      path,
      reason: "reason.fileExceedsSizeLimit",
    });
  }

  return {
    items: orderSyncPlanItemsV2(plan),
    lastTotalFiles: baseEntries.length,
    confirmed: false,
  };
}

function classifyFileDecision(
  path: string,
  local: LocalFileEntry | undefined,
  remote: RemoteFileEntry | undefined,
  base: BaseFileEntry | undefined,
  configDir: string,
): SyncPlanItem | null {
  const download = (localEntry?: LocalFileEntry): SyncPlanItem =>
    localEntry
      ? { type: SyncActionType.Download, path, local: localEntry, remote }
      : { type: SyncActionType.Download, path, remote };
  if (!base) {
    if (local && remote) {
      return {
        type: SyncActionType.Conflict,
        path,
        local,
        remote,
        reason: "reason.newFileBothSides",
      };
    }
    if (local && !remote) {
      return { type: SyncActionType.Upload, path, local };
    }
    if (remote && !local) {
      return download();
    }
    return null;
  }

  const localChanged = local && (
    local.hash !== base.hash
    || local.size !== base.size
  );
  const remoteChanged = remote && (
    remote.sha256Hash
      ? !remoteContentMatchesBase(remote, base)
      : remote.eTag !== base.eTag
  );

  if (!local && remote) {
    if (isObsidianManagedConfigPath(path, configDir)) {
      return download();
    }
    if (remoteChanged) {
      return {
        type: SyncActionType.Conflict,
        path,
        remote,
        reason: "reason.localDeletedRemoteModified",
      };
    }
    return {
      type: SyncActionType.DeleteRemote,
      path,
      remote,
      reason: "reason.fileDeletedLocally",
    };
  }

  if (local && !remote) {
    if (isObsidianManagedConfigPath(path, configDir)) {
      return { type: SyncActionType.Upload, path, local };
    }
    if (localChanged) {
      return {
        type: SyncActionType.Conflict,
        path,
        local,
        reason: "reason.remoteDeletedLocalModified",
      };
    }
    return {
      type: SyncActionType.ConfirmLocalDelete,
      path,
      local,
      reason: "reason.fileDeletedFromRemote",
    };
  }

  if (!local && !remote) return null;

  if (local && remote) {
    if (localChanged && remoteChanged) {
      return {
        type: SyncActionType.Conflict,
        path,
        local,
        remote,
        reason: "reason.bothSidesModified",
      };
    }
    if (localChanged && !remoteChanged) {
      return {
        type: SyncActionType.Upload,
        path,
        local,
        remote,
        baseEtag: base.eTag,
      };
    }
    if (!localChanged && remoteChanged) {
      return download(local);
    }
  }

  return null;
}

interface RenameDecision {
  newPath: string;
  localEntry: LocalFileEntry;
  remoteEntry: RemoteFileEntry;
}

function detectRenames(
  localMap: ReadonlyMap<string, LocalFileEntry>,
  remoteMap: ReadonlyMap<string, RemoteFileEntry>,
  baseMap: ReadonlyMap<string, BaseFileEntry>,
  skippedSet: ReadonlySet<string>,
  cloudOnlySet: ReadonlySet<string>,
): Map<string, RenameDecision> {
  const renames = new Map<string, RenameDecision>();
  const disappearedByHash = new Map<
    string,
    Array<{ path: string; base: BaseFileEntry }>
  >();

  for (const [path, base] of baseMap) {
    if (localMap.has(path)) continue;
    if (!remoteMap.has(path)) continue;
    if (skippedSet.has(path)) continue;
    if (cloudOnlySet.has(path)) continue;
    if (base.size === 0) continue;
    const entries = disappearedByHash.get(base.hash) ?? [];
    entries.push({ path, base });
    disappearedByHash.set(base.hash, entries);
  }

  const appearedByHash = new Map<
    string,
    Array<{ path: string; local: LocalFileEntry }>
  >();
  for (const [path, local] of localMap) {
    if (baseMap.has(path)) continue;
    if (remoteMap.has(path)) continue;
    if (skippedSet.has(path)) continue;
    if (cloudOnlySet.has(path)) continue;
    if (local.size === 0) continue;
    const entries = appearedByHash.get(local.hash) ?? [];
    entries.push({ path, local });
    appearedByHash.set(local.hash, entries);
  }

  for (const [hash, disappeared] of disappearedByHash) {
    const appeared = appearedByHash.get(hash);
    if (!appeared) continue;
    if (disappeared.length !== 1 || appeared.length !== 1) continue;

    const oldPath = disappeared[0].path;
    const newPath = appeared[0].path;
    if (parentPath(oldPath) !== parentPath(newPath)) continue;

    const remote = remoteMap.get(oldPath)!;
    if (!remoteVersionMatchesBase(remote, disappeared[0].base)) continue;
    renames.set(oldPath, {
      newPath,
      localEntry: appeared[0].local,
      remoteEntry: remote,
    });
  }

  return renames;
}

/**
 * Preserve the old remote object when content evidence suggests a move/copy,
 * but destination identity is not a unique safe same-directory rename.
 */
function detectUnresolvedRelocations(
  localMap: ReadonlyMap<string, LocalFileEntry>,
  remoteMap: ReadonlyMap<string, RemoteFileEntry>,
  baseMap: ReadonlyMap<string, BaseFileEntry>,
  skippedSet: ReadonlySet<string>,
  cloudOnlySet: ReadonlySet<string>,
  resolvedOldPaths: ReadonlySet<string>,
): Set<string> {
  const protectedPaths = new Set<string>();
  for (const [oldPath, base] of baseMap) {
    if (
      resolvedOldPaths.has(oldPath)
      || localMap.has(oldPath)
      || skippedSet.has(oldPath)
      || cloudOnlySet.has(oldPath)
      || base.size === 0
    ) continue;
    const remote = remoteMap.get(oldPath);
    if (!remote || !remoteVersionMatchesBase(remote, base)) continue;
    const candidates = [...localMap.values()].filter((local) =>
      !baseMap.has(local.path)
      && !remoteMap.has(local.path)
      && !skippedSet.has(local.path)
      && !cloudOnlySet.has(local.path)
      && local.hash === base.hash
      && local.size === base.size,
    );
    if (candidates.length > 0) protectedPaths.add(oldPath);
  }
  return protectedPaths;
}

function parentPath(path: string): string {
  return path.includes("/")
    ? path.substring(0, path.lastIndexOf("/"))
    : "";
}

export function orderSyncPlanItemsV2(
  items: readonly SyncPlanItem[],
): SyncPlanItem[] {
  const priority: Record<SyncActionType, number> = {
    [SyncActionType.RecreateRemoteScope]: 0,
    [SyncActionType.CreateLocalFolder]: 0,
    [SyncActionType.CreateRemoteFolder]: 0,
    [SyncActionType.MoveLocalFolder]: 0,
    [SyncActionType.MoveRemoteFolder]: 0,
    [SyncActionType.MoveLocalFile]: 0,
    [SyncActionType.Upload]: 0,
    [SyncActionType.Download]: 0,
    [SyncActionType.RenameRemote]: 0,
    [SyncActionType.SkipLargeFile]: 1,
    [SyncActionType.SkipIgnoredPath]: 1,
    [SyncActionType.SkipOneDriveInvalidName]: 1,
    [SyncActionType.RetryLater]: 2,
    [SyncActionType.FolderDeferred]: 2,
    [SyncActionType.Conflict]: 3,
    [SyncActionType.ConfirmLocalDelete]: 4,
    [SyncActionType.DeleteLocal]: 5,
    [SyncActionType.DeleteRemote]: 5,
    [SyncActionType.DeleteLocalFolder]: 5,
    [SyncActionType.DeleteRemoteFolder]: 5,
    [SyncActionType.AuthExpired]: 6,
  };

  return [...items].sort(
    (left, right) =>
      (priority[left.type] ?? 99) - (priority[right.type] ?? 99),
  );
}

function remoteVersionMatchesBase(
  remote: RemoteFileEntry,
  base: BaseFileEntry,
): boolean {
  return remote.sha256Hash
    ? remoteContentMatchesBase(remote, base)
    : remote.eTag === base.eTag;
}
