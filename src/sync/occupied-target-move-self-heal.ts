import { isPathOverSizeLimit } from "../obsidian-compat";
import { remoteMatchesAnchor } from "./identity-rename-v2";
import { identityPath } from "./recovery-anchor-v2";
import { projectRemoteIndexV2 } from "./remote-index-v2";
import {
  validateEnvelope,
  type SyncAnchorV2,
  type SyncStateEnvelopeV2,
} from "./state-envelope-v2";
import {
  sameSyncScope,
  type LocalFileEntry,
  type LocalFolderEntry,
  type LocalFolderMoveHintV1,
} from "./types";

/** Source-bound A→B facts selected by the evidence gate. The caller keeps the
 *  hint and carries this binding into execution; it is never a second planner
 *  input. */
export interface OccupiedTargetMoveSelfHealBindingV2 {
  hint: LocalFolderMoveHintV1;
  source: {
    anchorId: string;
    remoteId: string;
    path: string;
    eTag: string;
    size: number;
    contentHash: string;
  };
  target: {
    anchorId: string;
    remoteId: string;
    path: string;
    eTag: string;
    size: number;
    contentHash: string;
  };
  localTarget: { path: string; hash: string; size: number };
}

/**
 * Evidence the occupied-target file-move self-heal may act on. The caller owns
 * the scan, index and state-cleanliness gates; this pure rule only reads the
 * committed envelope, the local scan, the device-local hints and the release
 * records. It never reads the Vault or the provider and never mutates state
 * (`DECISIONS` 2026-12-29.03).
 */
interface OccupiedTargetMoveSelfHealInputV2 {
  envelope: SyncStateEnvelopeV2;
  localFiles: readonly LocalFileEntry[];
  localFolders?: readonly LocalFolderEntry[];
  localFileMoveHints: readonly LocalFolderMoveHintV1[];
  includeFilePath?: (path: string) => boolean;
  /** Local files the scan refused to read because they exceed the size ceiling. */
  skippedLargePaths?: readonly string[];
  cloudOnlyPaths?: readonly string[];
  cloudOnlyRemoteIds?: readonly string[];
  /** An unreadable release-record family cannot prove the target is not released. */
  cloudOnlyRecordsUnreadable?: boolean;
  maxFileSizeBytes?: number;
  configDir?: string;
  ownPluginDir?: string;
}

/**
 * Select the source-bound A→B bindings whose host-hinted local move overwrote
 * a committed live synced target. The hint itself stays persisted as the
 * device-local relation until the upload/delete settlement commits; the
 * selected binding is what lets the ordinary planner see the move as the two
 * reviewed actions it already contains, while the executor keeps them in one
 * recoverable transaction (`DECISIONS` 2026-12-29.03, SC-18).
 *
 * The gate intentionally handles one exact shape: a clean local move that
 * overwrote a committed live file at the destination. Missing, duplicated or
 * unbound hints, any competing hint at either path, a target anchor that is
 * itself moving, a drifted or released baseline, a missing/dead/ambiguous
 * remote endpoint, and any incomplete or out-of-scope local evidence leave the
 * hint untouched (current fail-closed behaviour).
 */
export function findOccupiedTargetMoveSelfHealBindingsV2(
  input: OccupiedTargetMoveSelfHealInputV2,
): OccupiedTargetMoveSelfHealBindingV2[] {
  const { envelope } = input;
  if (envelope.remoteIndex.complete !== true) return [];
  validateEnvelope(envelope);
  if (input.cloudOnlyRecordsUnreadable) return [];

  const cloudOnlyRemoteIds = new Set(input.cloudOnlyRemoteIds ?? []);
  const cloudOnlyPaths = new Set(
    (input.cloudOnlyPaths ?? []).map(identityPath),
  );
  const skippedLargePaths = new Set(
    (input.skippedLargePaths ?? []).map(identityPath),
  );
  const included = (path: string): boolean =>
    input.includeFilePath ? input.includeFilePath(path) : true;
  const pathById = projectRemoteIndexV2(envelope.remoteIndex);
  const anchors = Object.values(envelope.anchors.byAnchorId);
  const anchorByPath = new Map<string, SyncAnchorV2>();
  const anchorByRemoteId = new Map<string, SyncAnchorV2>();
  for (const anchor of anchors) {
    anchorByPath.set(identityPath(anchor.lastPath), anchor);
    if (anchor.remoteId) anchorByRemoteId.set(anchor.remoteId, anchor);
  }

  // Mirror the identity planner's hint binding: same scope, non-trash, bound
  // to the committed anchor still projected at the hint's source. Keep every
  // row so duplicate data fails closed instead of silently picking the first.
  const boundHintsByRemoteId = new Map<string, LocalFolderMoveHintV1[]>();
  const claimsByDestination = new Map<string, LocalFolderMoveHintV1[]>();
  for (const hint of input.localFileMoveHints) {
    if (!sameSyncScope(hint.scope, envelope.scope)) continue;
    if (hint.toPath === ".trash" || hint.toPath.startsWith(".trash/")) continue;
    const boundAnchor = anchorByRemoteId.get(hint.remoteId);
    if (
      !boundAnchor
      || identityPath(hint.fromPath) !== identityPath(boundAnchor.lastPath)
    ) continue;
    const rows = boundHintsByRemoteId.get(hint.remoteId) ?? [];
    rows.push(hint);
    boundHintsByRemoteId.set(hint.remoteId, rows);
    const destinationKey = identityPath(hint.toPath);
    const claims = claimsByDestination.get(destinationKey) ?? [];
    claims.push(hint);
    claimsByDestination.set(destinationKey, claims);
  }

  const localFileByPath = new Map(
    input.localFiles.map((entry) => [identityPath(entry.path), entry] as const),
  );
  const localFolderKeys = new Set(
    (input.localFolders ?? []).map((folder) => identityPath(folder.path)),
  );
  const configDir = input.configDir ?? "";
  const configRoot = identityPath(configDir).replace(/^\/+|\/+$/g, "");
  const ownPluginRoot = identityPath(input.ownPluginDir ?? "")
    .replace(/^\/+|\/+$/g, "");
  const underManagedRoot = (path: string, root: string): boolean =>
    root.length > 0 && (path === root || path.startsWith(`${root}/`));
  // Config-tree / EasySync-installed files have dedicated plan-level guards
  // (managed config files, community-plugin bundles and self-sync ordering).
  // Keep this ordinary-file self-heal out of those managed surfaces instead of
  // bypassing their guards by removing an upload from the normal pools.
  const isManagedPath = (path: string): boolean => {
    const key = identityPath(path);
    return underManagedRoot(key, configRoot)
      || underManagedRoot(key, ownPluginRoot);
  };
  const overSizeLimit = (path: string, size: number | undefined): boolean =>
    isPathOverSizeLimit(
      path,
      size,
      input.maxFileSizeBytes,
      configDir,
      input.ownPluginDir,
    );

  const selected: OccupiedTargetMoveSelfHealBindingV2[] = [];
  for (const [remoteId, hints] of boundHintsByRemoteId) {
    if (hints.length !== 1) continue;
    const hint = hints[0];
    const sourceAnchor = anchorByRemoteId.get(remoteId);
    if (!sourceAnchor?.remoteId) continue;
    const sourceKey = identityPath(hint.fromPath);
    const targetKey = identityPath(hint.toPath);
    if (sourceKey === targetKey) continue;
    if (anchorByPath.get(sourceKey) !== sourceAnchor) continue;
    const targetAnchor = anchorByPath.get(targetKey);
    if (!targetAnchor?.remoteId) continue;
    if (targetAnchor.anchorId === sourceAnchor.anchorId) continue;
    if (targetAnchor.remoteId === sourceAnchor.remoteId) continue;
    if (boundHintsByRemoteId.has(targetAnchor.remoteId)) continue;
    const targetClaims = claimsByDestination.get(targetKey) ?? [];
    if (targetClaims.length !== 1 || targetClaims[0] !== hint) continue;
    if ((claimsByDestination.get(sourceKey)?.length ?? 0) > 0) continue;
    if (!included(hint.fromPath) || !included(hint.toPath)) continue;
    if (isManagedPath(hint.fromPath) || isManagedPath(hint.toPath)) continue;
    if (localFolderKeys.has(sourceKey) || localFolderKeys.has(targetKey)) continue;
    if (skippedLargePaths.has(sourceKey) || skippedLargePaths.has(targetKey)) continue;
    if (localFileByPath.has(sourceKey)) continue;
    const localAtTarget = localFileByPath.get(targetKey);
    if (!localAtTarget) continue;
    if (overSizeLimit(localAtTarget.path, localAtTarget.size)) continue;

    const sourceRemotePath = pathById.get(sourceAnchor.remoteId);
    const targetRemotePath = pathById.get(targetAnchor.remoteId);
    if (!sourceRemotePath || !targetRemotePath) continue;
    if (identityPath(sourceRemotePath) !== sourceKey) continue;
    if (identityPath(targetRemotePath) !== targetKey) continue;
    const sourceNode = envelope.remoteIndex.itemsById[sourceAnchor.remoteId];
    const targetNode = envelope.remoteIndex.itemsById[targetAnchor.remoteId];
    if (sourceNode?.kind !== "file" || targetNode?.kind !== "file") continue;
    if (!remoteMatchesAnchor(sourceNode, sourceAnchor)) continue;
    if (!remoteMatchesAnchor(targetNode, targetAnchor)) continue;
    if (overSizeLimit(sourceRemotePath, sourceNode.size)) continue;
    if (overSizeLimit(targetRemotePath, targetNode.size)) continue;
    if (
      cloudOnlyRemoteIds.has(sourceAnchor.remoteId)
      || cloudOnlyRemoteIds.has(targetAnchor.remoteId)
    ) continue;
    if (cloudOnlyPaths.has(sourceKey) || cloudOnlyPaths.has(targetKey)) continue;
    selected.push({
      hint,
      source: {
        anchorId: sourceAnchor.anchorId,
        remoteId: sourceAnchor.remoteId,
        path: sourceAnchor.lastPath,
        eTag: sourceNode.eTag ?? sourceAnchor.remoteETag ?? "",
        size: sourceNode.size ?? sourceAnchor.size,
        contentHash: sourceAnchor.contentHash,
      },
      target: {
        anchorId: targetAnchor.anchorId,
        remoteId: targetAnchor.remoteId,
        path: targetAnchor.lastPath,
        eTag: targetNode.eTag ?? targetAnchor.remoteETag ?? "",
        size: targetNode.size ?? targetAnchor.size,
        contentHash: targetAnchor.contentHash,
      },
      localTarget: {
        path: localAtTarget.path,
        hash: localAtTarget.hash,
        size: localAtTarget.size,
      },
    });
  }
  return selected;
}

/** Compatibility projection for the pure evidence-gate tests: the persisted
 *  relation is still the plain hint row. */
export function findOccupiedTargetMoveSelfHealHintsV2(
  input: OccupiedTargetMoveSelfHealInputV2,
): LocalFolderMoveHintV1[] {
  return findOccupiedTargetMoveSelfHealBindingsV2(input).map(
    (binding) => binding.hint,
  );
}
