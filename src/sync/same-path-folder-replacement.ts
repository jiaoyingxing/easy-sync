import { identityPath } from "./recovery-anchor-v2";
import {
  runPlanningStepsAsync,
  runPlanningStepsSync,
  type PlanningYieldHost,
  type PlanningYieldPoint,
} from "./planning-yield-steps";
import {
  projectRemoteIndexV2,
  type RemoteNodeV2,
} from "./remote-index-v2";
import {
  validateEnvelope,
  type FolderAnchorV2,
  type SyncAnchorV2,
  type SyncStateEnvelopeV2,
} from "./state-envelope-v2";
import type { LocalFileEntry, LocalFolderEntry } from "./types";

/**
 * Same-path folder **replacement with no local folder** (F49, GitHub #36).
 *
 * The committed folder anchor's remote object is provably gone from the complete
 * remote index, while a *different* live folder now sits at the same identity
 * path, and the local folder is gone too. Retire the dead lineage (root folder
 * anchor plus its retired descendant folder/file anchors) state-only, so the
 * ordinary planner meets the live folder as an unanchored remote folder and
 * downloads it back.
 *
 * This is the local-absent twin of `convergeSamePathFolderFusionsV2`: fusion
 * needs a local folder to fuse with; this shape has none and the planner would
 * otherwise emit a dead-anchor `delete-local` next to a `create-local` for the
 * same path (field reproduction 2026-12-11: empty folder came back, re-created
 * files were deleted). No content write, no deletion, no identity guess — the
 * live folder is adopted only as "what is there now".
 *
 * It refuses to run when:
 * - the local folder scan or the remote index is incomplete;
 * - the anchor's remote id is still in the index (the object is alive);
 * - no different live folder sits at the same identity path (a dead path is the
 *   three-ends-gone convergence's job);
 * - the live folder is already owned by another anchor (a real move/merge);
 * - a local file or folder still sits at the anchor path (local-present shapes
 *   belong to the fusion or the ordinary planner);
 * - a descendant anchor still tracks a local object, or its live remote object
 *   moved outside the adopted subtree (the dead lineage is not wholly dead).
 *
 * A descendant anchor that is still bound to a live object *inside* the adopted
 * subtree is retired with the root: the subtree is re-downloaded and re-anchored
 * by the ordinary plan, so retiring it cannot lose tracking of anything else.
 *
 * Stable-id providers only; the executor gates this pass.
 */
type SamePathFolderReplacementResultV2 =
  | {
      status: "changed";
      envelope: SyncStateEnvelopeV2;
      replaced: number;
      retiredFolderAnchors: number;
      retiredFileAnchors: number;
      replacedPaths: string[];
    }
  | { status: "unchanged"; envelope: SyncStateEnvelopeV2 }
  | {
      status: "rejected";
      reason:
        | "local-folder-scan-incomplete"
        | "remote-index-incomplete"
        | "local-identity-conflict"
        | "remote-identity-conflict";
    };

interface SamePathFolderReplacementInputV2 {
  envelope: SyncStateEnvelopeV2;
  localFiles: readonly LocalFileEntry[];
  localFolders: readonly LocalFolderEntry[];
  localFolderScanComplete: boolean;
  includeFilePath: (path: string) => boolean;
  includeFolderPath: (path: string) => boolean;
  preserveFolderPath?: (path: string) => boolean;
  committedAt: number;
}

export function convergeSamePathFolderReplacementsV2(
  input: SamePathFolderReplacementInputV2,
): SamePathFolderReplacementResultV2 {
  return runPlanningStepsSync(
    convergeSamePathFolderReplacementsStepsV2(input),
  );
}

export async function convergeSamePathFolderReplacementsAsyncV2(
  input: SamePathFolderReplacementInputV2,
  yieldHost: PlanningYieldHost,
): Promise<SamePathFolderReplacementResultV2> {
  return runPlanningStepsAsync(
    convergeSamePathFolderReplacementsStepsV2(input),
    yieldHost,
  );
}

const FOLDER_REPLACEMENT_CHUNK_SIZE = 512;

function* convergeSamePathFolderReplacementsStepsV2(
  input: SamePathFolderReplacementInputV2,
): Generator<PlanningYieldPoint, SamePathFolderReplacementResultV2, void> {
  if (!input.localFolderScanComplete) {
    return { status: "rejected", reason: "local-folder-scan-incomplete" };
  }
  if (input.envelope.remoteIndex.complete !== true) {
    return { status: "rejected", reason: "remote-index-incomplete" };
  }
  validateEnvelope(input.envelope);
  if (!input.envelope.folderAnchors) {
    return { status: "unchanged", envelope: input.envelope };
  }
  const folderAnchors = Object.values(input.envelope.folderAnchors.byAnchorId);
  // 即使没有可退休的锚点，也要先走完下面的身份冲突校验；提前返回会把
  // 本地/远端同名身份碰撞当成 unchanged 放给后续规划。

  const pathById = projectRemoteIndexV2(input.envelope.remoteIndex);
  const remoteFoldersByIdentity = new Map<
    string,
    { id: string; path: string; node: RemoteNodeV2 }
  >();
  const remotePathsByIdentity = new Map<string, string>();
  let processed = 0;
  for (const [id, path] of pathById) {
    const node = input.envelope.remoteIndex.itemsById[id];
    if (!node) continue;
    const key = identityPath(path);
    const previous = remotePathsByIdentity.get(key);
    if (previous !== undefined && previous !== path) {
      return { status: "rejected", reason: "remote-identity-conflict" };
    }
    remotePathsByIdentity.set(key, path);
    if (node.kind === "folder") {
      remoteFoldersByIdentity.set(key, { id, path, node });
    }
    processed += 1;
    if (processed % FOLDER_REPLACEMENT_CHUNK_SIZE === 0) yield "chunk";
  }
  yield "stage";

  const localFolderKeys = new Set<string>();
  processed = 0;
  for (const folder of input.localFolders) {
    const key = identityPath(folder.path);
    if (localFolderKeys.has(key)) {
      return { status: "rejected", reason: "local-identity-conflict" };
    }
    localFolderKeys.add(key);
    processed += 1;
    if (processed % FOLDER_REPLACEMENT_CHUNK_SIZE === 0) yield "chunk";
  }
  yield "stage";
  const localFileKeys = new Set<string>();
  processed = 0;
  for (const file of input.localFiles) {
    const key = identityPath(file.path);
    if (localFileKeys.has(key) || localFolderKeys.has(key)) {
      return { status: "rejected", reason: "local-identity-conflict" };
    }
    localFileKeys.add(key);
    processed += 1;
    if (processed % FOLDER_REPLACEMENT_CHUNK_SIZE === 0) yield "chunk";
  }
  yield "stage";
  const localPathExists = (path: string): boolean => {
    const key = identityPath(path);
    return localFileKeys.has(key) || localFolderKeys.has(key);
  };

  const fileAnchors = Object.values(input.envelope.anchors.byAnchorId);
  const preserve = input.preserveFolderPath ?? (() => false);
  const candidates: FolderAnchorV2[] = [];

  processed = 0;
  for (const anchor of folderAnchors) {
    processed += 1;
    if (processed % FOLDER_REPLACEMENT_CHUNK_SIZE === 0) yield "chunk";
    const path = anchor.lastPath;
    if (!input.includeFolderPath(path) || preserve(path)) continue;
    // The recorded remote object must be provably gone; a live id means the
    // anchor still owns a real folder and every existing rule keeps priority.
    if (input.envelope.remoteIndex.itemsById[anchor.remoteId] !== undefined) {
      continue;
    }
    const live = remoteFoldersByIdentity.get(identityPath(path));
    // A dead path is the three-ends-gone convergence's job, not this pass.
    if (!live) continue;
    if (!input.includeFolderPath(live.path) || preserve(live.path)) continue;
    // The live folder must not already belong to another anchor: that is a real
    // move/merge and the planner owns it.
    if (folderAnchors.some((other) => other.remoteId === live.id)) continue;
    // Any local object at the path means the local side is present; fusion and
    // the ordinary planner own those shapes.
    if (localPathExists(path)) continue;
    if (!lineageCanBeRetired({
      anchor,
      livePath: live.path,
      folderAnchors,
      fileAnchors,
      pathById,
      remoteIndex: input.envelope.remoteIndex,
      localPathExists,
    })) continue;
    candidates.push(anchor);
  }
  if (candidates.length === 0) {
    return { status: "unchanged", envelope: input.envelope };
  }

  // An outer replacement retires the inner folder's anchors; nested candidates
  // are covered by the outer one (same containment rule as same-path fusion).
  const roots = candidates.filter((candidate) => !candidates.some((other) =>
    other !== candidate
    && isDescendantIdentity(candidate.lastPath, other.lastPath)));
  roots.sort((left, right) =>
    pathDepth(left.lastPath) - pathDepth(right.lastPath)
    || left.lastPath.localeCompare(right.lastPath));

  const nextCommitSeq = input.envelope.meta.commitSeq + 1;
  const nextFolderAnchors: Record<string, FolderAnchorV2> = {
    ...input.envelope.folderAnchors.byAnchorId,
  };
  const nextFileAnchors: Record<string, SyncAnchorV2> = {
    ...input.envelope.anchors.byAnchorId,
  };
  let retiredFolderAnchors = 0;
  let retiredFileAnchors = 0;
  for (const anchor of folderAnchors) {
    if (!roots.some((root) => isAtOrBelowIdentity(anchor.lastPath, root.lastPath))) {
      continue;
    }
    if (nextFolderAnchors[anchor.anchorId] === undefined) continue;
    delete nextFolderAnchors[anchor.anchorId];
    retiredFolderAnchors += 1;
  }
  for (const anchor of fileAnchors) {
    if (!roots.some((root) => isAtOrBelowIdentity(anchor.lastPath, root.lastPath))) {
      continue;
    }
    if (nextFileAnchors[anchor.anchorId] === undefined) continue;
    delete nextFileAnchors[anchor.anchorId];
    retiredFileAnchors += 1;
  }

  const next: SyncStateEnvelopeV2 = {
    ...input.envelope,
    meta: {
      ...input.envelope.meta,
      commitSeq: nextCommitSeq,
      committedAt: input.committedAt,
    },
    anchors: {
      schemaVersion: 2,
      byAnchorId: sortRecord(nextFileAnchors),
    },
    folderAnchors: {
      schemaVersion: 2,
      byAnchorId: sortRecord(nextFolderAnchors),
    },
  };
  validateEnvelope(next);
  return {
    status: "changed",
    envelope: next,
    replaced: roots.length,
    retiredFolderAnchors,
    retiredFileAnchors,
    replacedPaths: roots.map((root) => root.lastPath).sort(),
  };
}

/**
 * Whether the candidate root's descendants are safe to retire with it:
 * - a descendant with a local object keeps the root (its local side is real);
 * - a descendant whose remote id is live must project *inside* the adopted
 *   live folder (a live object outside/elsewhere is a real move, not a
 *   replacement, so the root is kept).
 */
function lineageCanBeRetired(args: {
  anchor: FolderAnchorV2;
  livePath: string;
  folderAnchors: readonly FolderAnchorV2[];
  fileAnchors: readonly SyncAnchorV2[];
  pathById: ReadonlyMap<string, string>;
  remoteIndex: SyncStateEnvelopeV2["remoteIndex"];
  localPathExists: (path: string) => boolean;
}): boolean {
  const liveInside = (remoteId: string | undefined): boolean => {
    if (!remoteId) return true;
    if (args.remoteIndex.itemsById[remoteId] === undefined) return true;
    const livePath = args.pathById.get(remoteId);
    return livePath !== undefined
      && isAtOrBelowIdentity(livePath, args.livePath);
  };
  for (const anchor of args.folderAnchors) {
    if (anchor.anchorId === args.anchor.anchorId) continue;
    if (!isAtOrBelowIdentity(anchor.lastPath, args.anchor.lastPath)) continue;
    if (args.localPathExists(anchor.lastPath)) return false;
    if (!liveInside(anchor.remoteId)) return false;
  }
  for (const anchor of args.fileAnchors) {
    if (!isAtOrBelowIdentity(anchor.lastPath, args.anchor.lastPath)) continue;
    if (args.localPathExists(anchor.lastPath)) return false;
    if (!liveInside(anchor.remoteId)) return false;
  }
  return true;
}

function isDescendantIdentity(path: string, root: string): boolean {
  const pathKey = identityPath(path);
  const rootKey = identityPath(root);
  return pathKey !== rootKey && pathKey.startsWith(`${rootKey}/`);
}

function isAtOrBelowIdentity(path: string, root: string): boolean {
  const pathKey = identityPath(path);
  const rootKey = identityPath(root);
  return pathKey === rootKey || pathKey.startsWith(`${rootKey}/`);
}

function pathDepth(path: string): number {
  return path.split("/").length;
}

function sortRecord<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(
    Object.entries(record).sort(([left], [right]) => left.localeCompare(right)),
  );
}
