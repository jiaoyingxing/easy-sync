import { projectRemoteIndexV2, type RemoteNodeV2 } from "./remote-index-v2";
import {
  runPlanningStepsAsync,
  runPlanningStepsSync,
  type PlanningYieldHost,
  type PlanningYieldPoint,
} from "./planning-yield-steps";
import {
  type FolderAnchorV2,
  type SyncAnchorV2,
  type SyncStateEnvelopeV2,
} from "./state-envelope-v2";
import {
  canonicalPlannerStateFromEnvelopeV2,
  type CanonicalPlannerStateV2,
} from "./canonical-planner-state-v2";
import {
  planIdentityRenamesFromStateV2,
  type IdentityRenameActionV2,
} from "./identity-rename-v2";
import { identityPath } from "./recovery-anchor-v2";
import { PLAN_REASON, type PlanReason } from "./plan-reason";
import {
  sameSyncScope,
  SyncActionType,
  type FolderRenameTargetOccupiedV1,
  type LocalFileEntry,
  type LocalFolderEntry,
  type LocalFolderDeleteHintV1,
  type LocalFolderMoveHintV1,
  type RemoteFolderEntry,
  type SyncPlanItem,
} from "./types";

type FolderPlanActionV2 =
  | "create-local"
  | "create-remote"
  | "move-local"
  | "move-remote"
  | "delete-local"
  | "delete-remote"
  | "conflict";

export type FolderPlanConflictReasonV2 =
  | "folder-anchors-uninitialized"
  | "anchored-folder-missing-local"
  | "anchored-folder-missing-remote"
  | "both-sides-moved"
  | "local-subtree-changed"
  | "remote-subtree-changed"
  | "target-occupied"
  | "rename-target-occupied"
  | "scope-crossing"
  | "parent-chain-incomplete"
  | "type-conflict"
  | "unanchored-shared-folder"
  | "local-rename-evidence-conflict";

interface FolderPlanImpactV2 {
  files: number;
  folders: number;
  bytes: number;
}

interface FolderPlanItemV2 {
  type: FolderPlanActionV2;
  path: string;
  sourcePath?: string;
  targetPath?: string;
  remoteId?: string;
  reason?: FolderPlanConflictReasonV2;
  /** Real-name proof for the two ordinary stable-id rename collision shapes. */
  folderRenameTargetOccupied?: FolderRenameTargetOccupiedV1;
  /** Complete snapshot roots whose ordinary file actions must be held together. */
  affectedPaths?: string[];
  /**
   * Internal topology marker (2026-11-27): this `create-remote` folder is a new
   * parent that already contains locally moved, anchored subtrees. The canonical
   * plan withholds their ordinary file actions so one bounded same-run
   * continuation can create the parent first and then move the old folders.
   * Never user-visible; only the executor continuation consumes it.
   */
  carriesMovedSubtree?: boolean;
  /**
   * Internal marker for a remote empty-directory descendant scheduled under an
   * active local folder delete hint. Only this shape may execute a folder
   * delete without its own folder anchor; never user-visible.
   */
  emptyDeleteUnderActiveHint?: boolean;
  impact: FolderPlanImpactV2;
}

interface FolderPlanCountsV2 {
  createLocal: number;
  createRemote: number;
  moveLocal: number;
  moveRemote: number;
  deleteLocal: number;
  deleteRemote: number;
  conflicts: number;
}

export interface FolderStatePlanV2 {
  version: 1;
  status: "planned" | "rejected";
  rejectionReason?: "local-folder-scan-incomplete" | "local-normalized-path-conflict"
    | "folder-anchors-uninitialized";
  items: FolderPlanItemV2[];
  counts: FolderPlanCountsV2;
  /** Conservative, de-duplicated impact for the existing review threshold. */
  reviewImpact: FolderPlanImpactV2 & { actions: number };
  mutations: [];
}

interface FolderStatePlanInputV2 {
  envelope: SyncStateEnvelopeV2;
  localFiles: readonly LocalFileEntry[];
  localFolders: readonly LocalFolderEntry[];
  localFolderScanComplete: boolean;
  localMoveHints?: readonly LocalFolderMoveHintV1[];
  /** Deletion-gesture evidence from Obsidian's TFolder delete event (P1).
   *  Valid hints let the planner mirror the deletion instead of failing
   *  closed into the rename-ambiguity review for an anchored missing
   *  folder; they never authorize a mutation on their own. */
  localFolderDeleteHints?: readonly LocalFolderDeleteHintV1[];
  includeFilePath?: (path: string) => boolean;
  includeFolderPath?: (path: string) => boolean;
  /** Remote-only device scope that must not become a folder mutation/conflict. */
  preserveFolderPath?: (path: string) => boolean;
  /**
   * 双向模式下，云端已经删掉、本机还在而且子树里仍有本机独有内容的文件夹，
   * 按「本机内容为准」在云端重建，而不是跟随删除。单向模式不适用（那里由
   * 执行期的「保留目录」语义承接，本地独有内容不会被自动上传）。
   * 缺省 false＝保持原有「跟随删除」判定。
   */
  recreateRemoteDeletedFolderWithLocalContent?: boolean;
  /**
   * 稳定 ID provider 的单侧仅大小写文件夹改名是否按普通文件夹移动执行：
   * 本机只改大小写、云端未动时发 `move-remote`；云端只改大小写、本机未动时发
   * `move-local`。后代内容未变时由同一个文件夹回执携带整棵子树；路径身份
   * provider（WebDAV）与缺省调用保持原来的可见冲突。
   */
  allowCaseOnlyFolderRename?: boolean;
  /**
   * 双向、无范围扩张标记时，允许把“旧锚点已死、云端同路径有 live shadow”
   * 且没有后代文件锚点的形状交给共享文件夹确认。单向同步和范围扩张轮保持
   * 现役 delete/create 判定，避免把重新进入范围的替换 id 当成合并问题。
   */
  allowSamePathSharedFolderReview?: boolean;
  /**
   * 稳定身份 provider 下，本机删除意图已绑定的文件夹消失、且云端该文件夹下
   * 只剩空目录时，允许把这些空目录作为删除候选随父夹收口，而不是重建本机
   * 空壳。缺省 false：旧调用方与路径身份 provider 保持原行为。
   */
  allowEmptyDescendantFolderDelete?: boolean;
  /**
   * Paths whose bytes were deliberately released on this device. A released
   * file keeps its committed anchor and still exists in the cloud, but it must
   * not be counted as missing local content when an anchored folder moves.
   */
  cloudOnlyPaths?: readonly string[];
  /** Stable cloud ids of those released files; unlike record paths they
   *  survive a remote rename before the local records and anchors catch up. */
  cloudOnlyRemoteIds?: readonly string[];
}

interface FolderStatePlanViewInputV2
  extends Omit<FolderStatePlanInputV2, "envelope"> {
  state: CanonicalPlannerStateV2;
}

interface PlannedCandidate extends FolderPlanItemV2 {
  coverage: Array<{ side: "local" | "remote"; root: string }>;
}

/** Build initial same-path anchors for a brand-new envelope generation. */
export function buildInitialFolderAnchorsV2(input: {
  envelope: Pick<SyncStateEnvelopeV2, "remoteIndex">;
  localFiles: readonly LocalFileEntry[];
  localFolders: readonly LocalFolderEntry[];
  confirmedGeneration: number;
  confirmedAt: number;
}): Record<string, FolderAnchorV2> {
  if (!Number.isSafeInteger(input.confirmedGeneration) || input.confirmedGeneration < 1) {
    throw new Error("Folder anchor generation is invalid");
  }
  const localFolderPaths = new Set(input.localFolders.map((entry) => nfcPath(entry.path)));
  const localFilePaths = new Set(input.localFiles.map((entry) => identityPath(entry.path)));
  const pathById = projectRemoteIndexV2(input.envelope.remoteIndex);
  const anchors: Record<string, FolderAnchorV2> = {};

  for (const node of Object.values(input.envelope.remoteIndex.itemsById)) {
    if (node.kind !== "folder") continue;
    const remotePath = pathById.get(node.id);
    if (!remotePath
      || !localFolderPaths.has(nfcPath(remotePath))
      || localFilePaths.has(identityPath(remotePath))) continue;
    const anchorId = `folder:${node.id}`;
    anchors[anchorId] = {
      anchorId,
      remoteId: node.id,
      lastPath: remotePath,
      parentRemoteId: node.parentId,
      remoteETag: node.eTag,
      confirmedGeneration: input.confirmedGeneration,
      confirmedAt: input.confirmedAt,
    };
  }
  return sortRecord(anchors);
}

/**
 * Incremental form of `buildInitialFolderAnchorsV2`: derive the folder
 * mappings that are missing but fully determined by current facts — a local
 * folder and exactly one cloud folder at the same path, under an already
 * confirmed parent. The bootstrap derives the whole first generation from
 * complete observations; a later round only needs the branches whose parent is
 * already known, so the walk starts at the files root and only descends through
 * confirmed or freshly derived folders.
 *
 * Never crosses an unknown parent, a spelling alias, an occupied path, a
 * preserved path or a path that is a local file. The result is authority for a
 * state-only anchor commit only; it authorizes no file or folder mutation.
 */
interface MissingFolderMappingInputV2 {
  envelope: Pick<SyncStateEnvelopeV2, "remoteIndex" | "folderAnchors" | "scope">;
  localFiles: readonly LocalFileEntry[];
  localFolders: readonly LocalFolderEntry[];
  localFolderScanComplete: boolean;
  includeFolderPath?: (path: string) => boolean;
  preserveFolderPath?: (path: string) => boolean;
  /** A target another anchored folder is moving into is not a new mapping. */
  localMoveHints?: readonly LocalFolderMoveHintV1[];
}

export function deriveMissingFolderMappingCandidatesV2(
  input: MissingFolderMappingInputV2,
): RemoteFolderEntry[] {
  return runPlanningStepsSync(
    deriveMissingFolderMappingCandidatesStepsV2(input),
  );
}

export async function deriveMissingFolderMappingCandidatesAsyncV2(
  input: MissingFolderMappingInputV2,
  yieldHost: PlanningYieldHost,
): Promise<RemoteFolderEntry[]> {
  return runPlanningStepsAsync(
    deriveMissingFolderMappingCandidatesStepsV2(input),
    yieldHost,
  );
}

const MISSING_FOLDER_MAPPING_CHUNK_SIZE = 512;

function* deriveMissingFolderMappingCandidatesStepsV2(
  input: MissingFolderMappingInputV2,
): Generator<PlanningYieldPoint, RemoteFolderEntry[], void> {
  if (!input.localFolderScanComplete) return [];
  if (input.envelope.remoteIndex.complete !== true) return [];
  if (!input.envelope.folderAnchors) return [];

  const pathById = projectRemoteIndexV2(input.envelope.remoteIndex);
  const childrenByParent = new Map<string, RemoteNodeV2[]>();
  let processed = 0;
  for (const node of Object.values(input.envelope.remoteIndex.itemsById)) {
    processed += 1;
    if (processed % MISSING_FOLDER_MAPPING_CHUNK_SIZE === 0) yield "chunk";
    if (node.kind !== "folder" || !pathById.has(node.id)) continue;
    const siblings = childrenByParent.get(node.parentId) ?? [];
    siblings.push(node);
    childrenByParent.set(node.parentId, siblings);
  }
  yield "stage";
  if (childrenByParent.size === 0) return [];
  const localFolderPaths = new Set(
    input.localFolders.map((entry) => nfcPath(entry.path)),
  );
  const localFilePaths = new Set<string>();
  processed = 0;
  for (const entry of input.localFiles) {
    localFilePaths.add(identityPath(entry.path));
    processed += 1;
    if (processed % MISSING_FOLDER_MAPPING_CHUNK_SIZE === 0) yield "chunk";
  }
  yield "stage";
  const anchoredByRemoteId = new Map<string, FolderAnchorV2>();
  const anchoredPaths = new Set<string>();
  for (const anchor of Object.values(input.envelope.folderAnchors.byAnchorId)) {
    anchoredByRemoteId.set(anchor.remoteId, anchor);
    anchoredPaths.add(identityPath(anchor.lastPath));
  }
  const include = input.includeFolderPath ?? (() => true);
  const preserve = input.preserveFolderPath ?? (() => false);
  const hintedTargetRoots = (input.localMoveHints ?? [])
    .filter((hint) => sameSyncScope(hint.scope, input.envelope.scope)
      && Object.values(input.envelope.folderAnchors?.byAnchorId ?? {})
        .some((anchor) => anchor.remoteId === hint.remoteId
          && nfcPath(anchor.lastPath) === nfcPath(hint.fromPath)))
    .map((hint) => identityPath(hint.toPath));
  const candidates: RemoteFolderEntry[] = [];
  const visited = new Set<string>();
  let visitedProcessed = 0;

  const visit = function* (parentId: string): Generator<PlanningYieldPoint, void, void> {
    const children = (childrenByParent.get(parentId) ?? [])
      .slice()
      .sort((left, right) =>
        left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
    for (const child of children) {
      visitedProcessed += 1;
      if (visitedProcessed % MISSING_FOLDER_MAPPING_CHUNK_SIZE === 0) yield "chunk";
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      const path = pathById.get(child.id);
      if (path === undefined) continue;
      if (preserve(path)) continue;
      const pathKey = identityPath(path);
      if (hintedTargetRoots.some((root) =>
        pathKey === root || pathKey.startsWith(`${root}/`))) continue;
      const existing = anchoredByRemoteId.get(child.id);
      if (existing) {
        // A confirmed parent keeps its branch walkable; a drifted anchor is a
        // boundary and its subtree stays untouched.
        if (nfcPath(existing.lastPath) === nfcPath(path)) yield* visit(child.id);
        continue;
      }
      if (anchoredPaths.has(identityPath(path))) continue;
      if (!include(path)) continue;
      if (!localFolderPaths.has(nfcPath(path))) continue;
      if (localFilePaths.has(identityPath(path))) continue;
      // Missing mapping is the first identity registration under a confirmed
      // parent, not a comparison of two tracked identities. It deliberately
      // keeps the path+parent rule; the merge profile applies when a stale
      // lineage already exists (same-path fusion / confirmed adoption).
      candidates.push({
        path,
        driveId: child.id,
        parentId: child.parentId,
        name: child.name,
        ...(child.eTag !== undefined ? { eTag: child.eTag } : {}),
        ...(child.cTag !== undefined ? { cTag: child.cTag } : {}),
      });
      yield* visit(child.id);
    }
  };
  yield* visit(input.envelope.scope.filesRootId);

  return candidates.sort((left, right) =>
    pathDepth(left.path) - pathDepth(right.path)
    || left.path.localeCompare(right.path));
}

/**
 * Produce S5 directory candidates only. It deliberately has no adapter,
 * Graph client, mutation intent or state writer.
 */
export function planFolderStateV2(input: FolderStatePlanInputV2): FolderStatePlanV2 {
  return planFolderStateFromViewV2({
    ...input,
    state: canonicalPlannerStateFromEnvelopeV2(input.envelope),
  });
}

export function planFolderStateFromViewV2(
  input: FolderStatePlanViewInputV2,
): FolderStatePlanV2 {
  return runPlanningStepsSync(planFolderStateFromViewStepsV2(input));
}

export function* planFolderStateFromViewStepsV2(
  input: FolderStatePlanViewInputV2,
): Generator<PlanningYieldPoint, FolderStatePlanV2, void> {
  if (!input.localFolderScanComplete) {
    return rejectedPlan("local-folder-scan-incomplete");
  }
  if (input.state.folderAnchors === null) {
    return rejectedPlan("folder-anchors-uninitialized");
  }

  const includeFilePath = input.includeFilePath ?? (() => true);
  const includeFolderPath = input.includeFolderPath ?? (() => true);
  const preserveFolderPath = input.preserveFolderPath ?? (() => false);
  const releasedRemoteIds = new Set(input.cloudOnlyRemoteIds ?? []);
  const releasedPaths = new Set(
    (input.cloudOnlyPaths ?? []).map((path) => identityPath(path)),
  );
  const isReleasedFileAnchor = (anchor: SyncAnchorV2): boolean =>
    isReleasedFileAnchorV2(anchor, releasedRemoteIds, releasedPaths);
  const remotePathById = input.state.remotePathById;
  const localFoldersByIdentity = new Map<string, string>();
  const localFoldersExact = new Set<string>();
  for (const folder of input.localFolders) {
    const key = identityPath(folder.path);
    const previous = localFoldersByIdentity.get(key);
    if (previous && previous !== folder.path) {
      return rejectedPlan("local-normalized-path-conflict");
    }
    localFoldersByIdentity.set(key, folder.path);
    localFoldersExact.add(nfcPath(folder.path));
  }
  const localFilesByIdentity = new Map<string, LocalFileEntry>();
  let processed = 0;
  for (const entry of input.localFiles) {
    localFilesByIdentity.set(identityPath(entry.path), entry);
    processed += 1;
    if (processed % FOLDER_EVIDENCE_CHUNK_SIZE === 0) yield "chunk";
  }
  yield "stage";
  const remoteFoldersByIdentity = new Map<string, { id: string; path: string }>();
  const remoteFilesByIdentity = new Map<string, { id: string; path: string }>();
  processed = 0;
  for (const node of input.state.remoteNodes) {
    processed += 1;
    if (processed % FOLDER_EVIDENCE_CHUNK_SIZE === 0) yield "chunk";
    const path = remotePathById.get(node.id);
    if (!path) continue;
    if (node.kind === "folder") {
      remoteFoldersByIdentity.set(identityPath(path), { id: node.id, path });
    } else {
      remoteFilesByIdentity.set(identityPath(path), { id: node.id, path });
    }
  }
  yield "stage";

  const anchors = input.state.folderAnchors
    .filter((anchor) => {
      if (!preserveFolderPath(anchor.lastPath)) return true;
      const remotePath = remotePathById.get(anchor.remoteId);
      return remotePath !== undefined && !preserveFolderPath(remotePath);
    })
    .sort((left, right) => pathDepth(left.lastPath) - pathDepth(right.lastPath)
      || left.lastPath.localeCompare(right.lastPath));
  const anchorByRemoteId = new Map(
    anchors.map((anchor) => [anchor.remoteId, anchor]),
  );
  const validLocalMoveHints = (input.localMoveHints ?? []).filter((hint) => {
    const hintedAnchor = anchorByRemoteId.get(hint.remoteId);
    return hintedAnchor
      && sameSyncScope(hint.scope, input.state.scope)
      && nfcPath(hintedAnchor.lastPath) === nfcPath(hint.fromPath);
  });
  const validLocalDeleteHints = (input.localFolderDeleteHints ?? []).filter((hint) => {
    const hintedAnchor = anchorByRemoteId.get(hint.remoteId);
    return hintedAnchor
      && sameSyncScope(hint.scope, input.state.scope)
      && nfcPath(hintedAnchor.lastPath) === nfcPath(hint.path);
  });
  const deleteHintRemoteIds = new Set(
    validLocalDeleteHints.map((hint) => hint.remoteId),
  );
  const anchoredRemoteIds = new Set(anchors.map((anchor) => anchor.remoteId));
  const anchoredLastPaths = new Set(anchors.map((anchor) => identityPath(anchor.lastPath)));
  const occupiedAnchoredLocalIdentities = new Set(
    anchors
      .map((anchor) => identityPath(anchor.lastPath))
      .filter((path) => localFoldersByIdentity.has(path)),
  );
  const consumedLocalPaths = new Set<string>();
  const candidates: PlannedCandidate[] = [];
  let unresolvedLocalIdentity = false;
  let unresolvedRemoteIdentity = false;
  const inferredLocalByRemoteId = new Map<string, string>();
  const localEvidenceConflicts = new Set<string>();
  const localScopeCrossings = new Map<string, string>();
  /** Identity keys the undecided anchors freeze: anchor paths, their rename
   *  suspects (byte-overlap evidence) and the undecidable empty shells from
   *  the missing-local branch. Seeded empty — an undecided anchor with no
   *  suspect evidence freezes only its own path. */
  const frozenLocalKeys = new Set<string>();
  /** Identity keys the missing-remote branch froze (the anchor's own path and
   *  its inferred local destination). */
  const frozenRemoteKeys = new Set<string>();
  /** Anchored folders whose local move evidence lands inside the vault trash:
   *  the trash move is a deletion gesture, mirrored as delete-remote below. */
  const localTrashDeletes = new Map<string, string>();
  yield "stage";

  resolveAnchorLocalEvidenceV2({
    anchors,
    localFoldersExact,
    localFoldersByIdentity,
    validLocalMoveHints,
    isReleasedFileAnchor,
    includeFilePath,
    includeFolderPath,
    occupiedAnchoredLocalIdentities,
    input,
    localEvidenceConflicts,
    localTrashDeletes,
    localScopeCrossings,
    inferredLocalByRemoteId,
  });
  yield "stage";

  const {
    unclaimedLocalFolders,
    unclaimedFileCounts,
    unclaimedRenameSuspects,
  } = yield* buildUnclaimedFolderEvidenceSteps({
    input,
    anchoredLastPaths,
    inferredLocalByRemoteId,
    includeFilePath,
    includeFolderPath,
  });
  yield "stage";
  const emptyDescendantDeletes = collectEmptyRemoteDescendantDeletesV2({
    input,
    anchors,
    deleteHintRemoteIds,
    inferredLocalByRemoteId,
    localFoldersByIdentity,
    remotePathById,
    remoteFoldersByIdentity,
    remoteFilesByIdentity,
    includeFolderPath,
    preserveFolderPath,
  });

  const anchoredFolderPlanning = planAnchoredFolderCandidatesV2({
    anchors,
    input,
    remotePathById,
    localFoldersByIdentity,
    localFilesByIdentity,
    remoteFoldersByIdentity,
    remoteFilesByIdentity,
    validLocalMoveHints,
    deleteHintRemoteIds,
    includeFilePath,
    includeFolderPath,
    inferredLocalByRemoteId,
    localEvidenceConflicts,
    localScopeCrossings,
    localTrashDeletes,
    isReleasedFileAnchor,
    unclaimedLocalFolders,
    unclaimedFileCounts,
    unclaimedRenameSuspects,
    frozenLocalKeys,
    frozenRemoteKeys,
    candidates,
    consumedLocalPaths,
  });
  unresolvedLocalIdentity = anchoredFolderPlanning.unresolvedLocalIdentity;
  unresolvedRemoteIdentity = anchoredFolderPlanning.unresolvedRemoteIdentity;
  yield "stage";
  for (const folder of emptyDescendantDeletes.folders.values()) {
    if (candidates.some((candidate) => candidate.remoteId === folder.remoteId)) {
      continue;
    }
    const candidate = actionCandidate(
      "delete-remote",
      folder.path,
      folder.path,
      undefined,
      folder.remoteId,
      [{ side: "remote", root: folder.path }],
      input,
      remotePathById,
    );
    candidates.push({ ...candidate, emptyDeleteUnderActiveHint: true });
  }

  planUnanchoredLocalFolderCandidatesV2({
    input,
    preserveFolderPath,
    includeFolderPath,
    consumedLocalPaths,
    anchoredLastPaths,
    remoteFoldersByIdentity,
    remoteFilesByIdentity,
    anchoredRemoteIds,
    unresolvedLocalIdentity,
    renameAmbiguityKeys: frozenLocalKeys,
    remotePathById,
    candidates,
  });
  yield "stage";

  planUnanchoredRemoteFolderCandidatesV2({
    input,
    preserveFolderPath,
    includeFolderPath,
    anchoredRemoteIds,
    remoteFoldersByIdentity,
    localFoldersByIdentity,
    localFilesByIdentity,
    unresolvedRemoteIdentity,
    remoteAmbiguityKeys: frozenRemoteKeys,
    remotePathById,
    emptyDeleteKeys: emptyDescendantDeletes.keys,
    candidates,
  });
  yield "stage";

  // A create receipt writes the new folder anchor in the same checkpoint
  // (`folder-state-reducer-v2`), so a move whose destination parent is a
  // planned create converges on the next ordinary round. Do not turn that
  // one-round wait into a user decision; the destructive stale-identity exit
  // on the conflict row is not a safe answer to a transient parent create.
  suppressParentChainConflictsCoveredByPlannedCreates(candidates);
  suppressDerivedFolderDecisionsCoveredByHigherConflict(candidates);

  const collapsed = collapseCoveredMoves(candidates)
    .sort(comparePlanCandidate);
  yield "stage";
  // A new unanchored parent can be the destination of one or more folders the
  // host moved this session. The folder plan itself has no remote identity for
  // that parent yet, so it can only create it; mark the create so the canonical
  // plan holds all descendant file actions instead of uploading copies or
  // deleting the old cloud paths, and so the executor can run the bounded
  // create → move → descendant continuation in the same visible round.
  const carriesMovedSubtree = (item: FolderPlanItemV2): boolean => {
    if (item.type !== "create-remote") return false;
    return validLocalMoveHints.some((hint) => {
      const anchor = anchorByRemoteId.get(hint.remoteId);
      return Boolean(
        anchor
        && anchor.lastPath === hint.fromPath
        && input.state.fileAnchors.some((entry) =>
          isDescendant(entry.lastPath, hint.fromPath)
          && includeFilePath(entry.lastPath))
        && isAtOrBelow(hint.toPath, item.path)
        && !isAtOrBelow(hint.fromPath, item.path)
        && localFoldersExact.has(nfcPath(hint.toPath))
        && includeFolderPath(hint.toPath),
      );
    });
  };
  return {
    version: 1,
    status: "planned",
    items: collapsed.map(({ coverage: _coverage, ...item }) => (
      carriesMovedSubtree(item)
        ? { ...item, carriesMovedSubtree: true }
        : item
    )),
    counts: countActions(collapsed),
    reviewImpact: calculateReviewImpact(collapsed, input, remotePathById),
    mutations: [],
  };
}

interface UnclaimedFolderEvidenceInputV2 {
  input: FolderStatePlanViewInputV2;
  anchoredLastPaths: ReadonlySet<string>;
  inferredLocalByRemoteId: ReadonlyMap<string, string>;
  includeFilePath: (path: string) => boolean;
  includeFolderPath: (path: string) => boolean;
}

interface UnclaimedFolderEvidenceV2 {
  unclaimedLocalFolders: LocalFolderEntry[];
  unclaimedFileCounts: Map<string, number>;
  unclaimedRenameSuspects: (anchor: FolderAnchorV2) => string[];
}

/**
 * Classify the unclaimed local folders once per plan: which ones nobody claimed
 * yet, how many descendant files each holds, and a lazy per-anchor rename-suspect
 * collector. Extracted verbatim from `planFolderStateFromViewV2`（2026-10-16 第二期
 * 类内分解，逐 token 等价）。
 */
const FOLDER_EVIDENCE_CHUNK_SIZE = 512;

function* buildUnclaimedFolderEvidenceSteps({
  input, anchoredLastPaths, inferredLocalByRemoteId, includeFilePath, includeFolderPath,
}: UnclaimedFolderEvidenceInputV2): Generator<PlanningYieldPoint, UnclaimedFolderEvidenceV2, void> {
  const claimedLocalPaths = new Set([
    ...anchoredLastPaths,
    ...[...inferredLocalByRemoteId.values()].map(identityPath),
  ]);
  const unclaimedLocalFolders = input.localFolders.filter(
    (folder) => includeFolderPath(folder.path)
      && !claimedLocalPaths.has(identityPath(folder.path)),
  );
  // P2: classify the unclaimed local folders once per plan so the anchored
  // missing-folder decision below can stop treating every unrelated new
  // folder as rename evidence. A folder is a rename *suspect* when a
  // descendant file anchor's exact bytes (hash+size) reappear inside its
  // subtree; a folder holding no descendant bytes at all is *undecidable*
  // (empty shells have nothing to compare) and stays fail-closed. Folders
  // with content but zero overlap carry no rename signal at all.
  const unclaimedIdentityByPath = new Map(
    unclaimedLocalFolders.map((folder) => [identityPath(folder.path), folder.path]),
  );
  const localFilesByContent = new Map<string, LocalFileEntry[]>();
  let processed = 0;
  for (const file of input.localFiles) {
    if (includeFilePath(file.path)) {
      const key = `${file.hash}:${file.size}`;
      const bucket = localFilesByContent.get(key);
      if (bucket) bucket.push(file);
      else localFilesByContent.set(key, [file]);
    }
    processed += 1;
    if (processed % FOLDER_EVIDENCE_CHUNK_SIZE === 0) yield "chunk";
  }
  yield "stage";
  const unclaimedFileCounts = new Map<string, number>();
  processed = 0;
  for (const file of input.localFiles) {
    if (includeFilePath(file.path)) {
      let current = identityPath(file.path);
      for (;;) {
        const separator = current.lastIndexOf("/");
        current = separator < 0 ? "" : current.slice(0, separator);
        if (current === "") break;
        if (unclaimedIdentityByPath.has(current)) {
          unclaimedFileCounts.set(current, (unclaimedFileCounts.get(current) ?? 0) + 1);
        }
      }
    }
    processed += 1;
    if (processed % FOLDER_EVIDENCE_CHUNK_SIZE === 0) yield "chunk";
  }
  /** Suspect collection is deliberately lazy (per missing anchor) so the
   *  per-anchor descendant scan is only paid by anchors that actually need
   *  the ambiguity decision — fully reconciled 50k-folder libraries never
   *  reach here and keep their linear planning cost. */
  const unclaimedRenameSuspects = (
    anchor: FolderAnchorV2,
  ): string[] => {
    const suspects = new Set<string>();
    for (const fileAnchor of input.state.fileAnchors) {
      if (!isDescendant(fileAnchor.lastPath, anchor.lastPath)
        || !includeFilePath(fileAnchor.lastPath)) continue;
      const bucket = fileAnchor.contentHash
        ? localFilesByContent.get(`${fileAnchor.contentHash}:${fileAnchor.size}`)
        : undefined;
      if (!bucket) continue;
      for (const file of bucket) {
        let current = identityPath(file.path);
        for (;;) {
          const separator = current.lastIndexOf("/");
          current = separator < 0 ? "" : current.slice(0, separator);
          if (current === "") break;
          const original = unclaimedIdentityByPath.get(current);
          if (original !== undefined) suspects.add(original);
        }
      }
    }
    return [...suspects].sort();
  };

  return { unclaimedLocalFolders, unclaimedFileCounts, unclaimedRenameSuspects };
}

interface UnanchoredLocalFolderPlanInputV2 {
  input: FolderStatePlanViewInputV2;
  preserveFolderPath: (path: string) => boolean;
  includeFolderPath: (path: string) => boolean;
  consumedLocalPaths: ReadonlySet<string>;
  anchoredLastPaths: ReadonlySet<string>;
  remoteFoldersByIdentity: ReadonlyMap<string, { id: string; path: string }>;
  remoteFilesByIdentity: ReadonlyMap<string, { id: string; path: string }>;
  anchoredRemoteIds: ReadonlySet<string>;
  unresolvedLocalIdentity: boolean;
  /** Identity keys of the folders an undecided anchor might have been renamed
   *  into (byte-level content overlap with its descendants). Only these (and
   *  only while some anchor is actually undecided) keep the fail-closed freeze;
   *  unrelated one-sided folders create normally (2026-11-11 freeze scope). */
  renameAmbiguityKeys: ReadonlySet<string>;
  remotePathById: FolderStatePlanViewInputV2["state"]["remotePathById"];
  candidates: PlannedCandidate[];
}

/**
 * Local folders nobody claimed: a remote file at the same identity is a type
 * conflict, an unanchored remote folder is a shared-folder conflict, and an
 * empty remote side becomes `create-remote` (unless the local identity is still
 * unresolved). Extracted verbatim from `planFolderStateFromViewV2`（2026-10-16
 * 第二期类内分解，逐 token 等价）。
 */
function planUnanchoredLocalFolderCandidatesV2({
  input, preserveFolderPath, includeFolderPath, consumedLocalPaths, anchoredLastPaths,
  remoteFoldersByIdentity, remoteFilesByIdentity, anchoredRemoteIds,
  unresolvedLocalIdentity, renameAmbiguityKeys, remotePathById, candidates,
}: UnanchoredLocalFolderPlanInputV2): void {
  for (const folder of input.localFolders) {
    if (preserveFolderPath(folder.path)) continue;
    if (!includeFolderPath(folder.path)) continue;
    const key = identityPath(folder.path);
    if (consumedLocalPaths.has(key) || anchoredLastPaths.has(key)) continue;
    const remoteFolder = remoteFoldersByIdentity.get(key);
    const remoteFile = remoteFilesByIdentity.get(key);
    if (remoteFile) {
      candidates.push(conflictCandidate(
        folder.path,
        "type-conflict",
        remoteFile.id,
        [{ side: "local", root: folder.path }],
        input,
        remotePathById,
      ));
    } else if (remoteFolder) {
      if (!anchoredRemoteIds.has(remoteFolder.id)) {
        candidates.push(conflictCandidate(
          folder.path,
          "unanchored-shared-folder",
          remoteFolder.id,
          [
            { side: "local", root: folder.path },
            { side: "remote", root: remoteFolder.path },
          ],
          input,
          remotePathById,
        ));
      }
    } else {
      // The identity freeze covers only folders an undecided anchor might
      // have been renamed into. Unrelated local-only folders used to be
      // globally suppressed here (1.6.9 field report 20261111: deferrals
      // 42→106 across eight rounds because every fresh folder waited on one
      // stale ambiguity); they now create normally while the suspect keeps
      // its review conflict.
      if (unresolvedLocalIdentity && renameAmbiguityKeys.has(key)) continue;
      candidates.push(actionCandidate(
        "create-remote",
        folder.path,
        undefined,
        folder.path,
        undefined,
        [{ side: "local", root: folder.path }],
        input,
        remotePathById,
      ));
    }
  }
}

interface UnanchoredRemoteFolderPlanInputV2 {
  input: FolderStatePlanViewInputV2;
  preserveFolderPath: (path: string) => boolean;
  includeFolderPath: (path: string) => boolean;
  anchoredRemoteIds: ReadonlySet<string>;
  remoteFoldersByIdentity: ReadonlyMap<string, { id: string; path: string }>;
  localFoldersByIdentity: ReadonlyMap<string, string>;
  localFilesByIdentity: ReadonlyMap<string, LocalFileEntry>;
  unresolvedRemoteIdentity: boolean;
  /** Identity keys of the local folders an undecided remote-missing anchor
   *  may have moved to. Only these keep the fail-closed freeze (2026-11-11
   *  freeze scope, mirror direction). */
  remoteAmbiguityKeys: ReadonlySet<string>;
  remotePathById: FolderStatePlanViewInputV2["state"]["remotePathById"];
  /** Empty remote directories already planned for deletion under a delete hint. */
  emptyDeleteKeys: ReadonlySet<string>;
  candidates: PlannedCandidate[];
}

/**
 * Remote folders nobody claimed: a local file at the same identity is a type
 * conflict, otherwise the folder becomes `create-local` unless the remote
 * identity is still unresolved. Extracted verbatim from
 * `planFolderStateFromViewV2`（2026-10-16 第二期类内分解，逐 token 等价）。
 */
function planUnanchoredRemoteFolderCandidatesV2({
  input, preserveFolderPath, includeFolderPath, anchoredRemoteIds, remoteFoldersByIdentity,
  localFoldersByIdentity, localFilesByIdentity, unresolvedRemoteIdentity,
  remoteAmbiguityKeys, remotePathById, emptyDeleteKeys,
  candidates,
}: UnanchoredRemoteFolderPlanInputV2): void {
  for (const [key, remoteFolder] of remoteFoldersByIdentity) {
    if (emptyDeleteKeys.has(key)) continue;
    if (preserveFolderPath(remoteFolder.path)) continue;
    if (!includeFolderPath(remoteFolder.path)) continue;
    if (anchoredRemoteIds.has(remoteFolder.id) || localFoldersByIdentity.has(key)) continue;
    const localFile = localFilesByIdentity.get(key);
    if (localFile) {
      candidates.push(conflictCandidate(
        remoteFolder.path,
        "type-conflict",
        remoteFolder.id,
        [{ side: "remote", root: remoteFolder.path }],
        input,
        remotePathById,
      ));
    } else {
      // Mirror of the local-side freeze scope: only the folders the missing
      // remote anchor may have been renamed into keep waiting; unrelated
      // remote-only folders download normally.
      if (unresolvedRemoteIdentity && remoteAmbiguityKeys.has(key)) continue;
      candidates.push(actionCandidate(
        "create-local",
        remoteFolder.path,
        undefined,
        remoteFolder.path,
        remoteFolder.id,
        [{ side: "remote", root: remoteFolder.path }],
        input,
        remotePathById,
      ));
    }
  }
}

interface EmptyRemoteDescendantDeleteCandidateV2 {
  path: string;
  remoteId: string;
}

/**
 * Remote empty directories below a folder whose local deletion is still
 * evidenced by a bound delete hint. The local root is absent and has no local
 * descendants in this shape, so these directories are not recreated; their
 * later child-first delete receipts finish the parent deletion in the same
 * folder phase. Any remote file under a directory keeps it out of this set.
 */
function collectEmptyRemoteDescendantDeletesV2(args: {
  input: FolderStatePlanViewInputV2;
  anchors: readonly FolderAnchorV2[];
  deleteHintRemoteIds: ReadonlySet<string>;
  inferredLocalByRemoteId: ReadonlyMap<string, string>;
  localFoldersByIdentity: ReadonlyMap<string, string>;
  remotePathById: ReadonlyMap<string, string>;
  remoteFoldersByIdentity: ReadonlyMap<string, { id: string; path: string }>;
  remoteFilesByIdentity: ReadonlyMap<string, { id: string; path: string }>;
  includeFolderPath: (path: string) => boolean;
  preserveFolderPath: (path: string) => boolean;
}): {
  folders: ReadonlyMap<string, EmptyRemoteDescendantDeleteCandidateV2>;
  keys: ReadonlySet<string>;
} {
  const folders = new Map<string, EmptyRemoteDescendantDeleteCandidateV2>();
  if (args.input.allowEmptyDescendantFolderDelete !== true) {
    return { folders, keys: new Set() };
  }
  const remoteFileKeys = [...args.remoteFilesByIdentity.keys()];
  for (const anchor of args.anchors) {
    if (!args.deleteHintRemoteIds.has(anchor.remoteId)) continue;
    if (args.inferredLocalByRemoteId.has(anchor.remoteId)) continue;
    if (args.preserveFolderPath(anchor.lastPath)) continue;
    if (args.localFoldersByIdentity.has(identityPath(anchor.lastPath))) continue;
    if (!args.includeFolderPath(anchor.lastPath)) continue;
    const remotePath = args.remotePathById.get(anchor.remoteId);
    if (!remotePath || nfcPath(remotePath) !== nfcPath(anchor.lastPath)) continue;
    if (!args.remoteFoldersByIdentity.has(identityPath(remotePath))) continue;
    if (args.input.localFolders.some((folder) =>
      isAtOrBelow(folder.path, anchor.lastPath))) continue;
    if (args.input.localFiles.some((file) =>
      isAtOrBelow(file.path, anchor.lastPath))) continue;
    for (const folder of args.remoteFoldersByIdentity.values()) {
      if (!isDescendant(folder.path, anchor.lastPath)) continue;
      if (!args.includeFolderPath(folder.path)
        || args.preserveFolderPath(folder.path)) continue;
      const key = identityPath(folder.path);
      if (folders.has(key)) continue;
      if (remoteFileKeys.some((fileKey) => isAtOrBelow(fileKey, key))) continue;
      folders.set(key, { path: folder.path, remoteId: folder.id });
    }
  }
  return { folders, keys: new Set(folders.keys()) };
}

interface AnchorLocalEvidenceInputV2 {
  anchors: readonly FolderAnchorV2[];
  localFoldersExact: ReadonlySet<string>;
  localFoldersByIdentity: ReadonlyMap<string, string>;
  validLocalMoveHints: readonly LocalFolderMoveHintV1[];
  isReleasedFileAnchor: (anchor: SyncAnchorV2) => boolean;
  includeFilePath: (path: string) => boolean;
  includeFolderPath: (path: string) => boolean;
  occupiedAnchoredLocalIdentities: ReadonlySet<string>;
  input: FolderStatePlanViewInputV2;
  localEvidenceConflicts: Set<string>;
  localTrashDeletes: Map<string, string>;
  localScopeCrossings: Map<string, string>;
  inferredLocalByRemoteId: Map<string, string>;
}

/**
 * Whether a committed file anchor describes bytes deliberately absent on this
 * device. Identity is authoritative; the recorded path and committed anchor
 * path cover the two sides while a cloud rename is being reconciled.
 */
function isReleasedFileAnchorV2(
  anchor: Readonly<SyncAnchorV2>,
  releasedRemoteIds: ReadonlySet<string>,
  releasedPaths: ReadonlySet<string>,
): boolean {
  return Boolean(anchor.remoteId && releasedRemoteIds.has(anchor.remoteId))
    || releasedPaths.has(identityPath(anchor.lastPath));
}

/**
 * Resolve each anchored folder's local evidence before the anchored candidate
 * pass: the exact local path at the committed location, the local
 * rename-evidence conflict, the projected move-hint targets, vault-trash
 * deletes versus scope crossings, and the inferred local path. The mutable
 * sets and maps are passed by reference and receive this pass's evidence.
 */
function resolveAnchorLocalEvidenceV2({
  anchors, localFoldersExact, localFoldersByIdentity, validLocalMoveHints,
  isReleasedFileAnchor, includeFilePath, includeFolderPath, occupiedAnchoredLocalIdentities, input,
  localEvidenceConflicts, localTrashDeletes, localScopeCrossings, inferredLocalByRemoteId,
}: AnchorLocalEvidenceInputV2): void {
  for (const anchor of anchors) {
    const localAtOldPath = localFoldersExact.has(nfcPath(anchor.lastPath))
      ? anchor.lastPath
      : undefined;
    const identityEquivalentLocal = localFoldersByIdentity.get(identityPath(anchor.lastPath));
    if (
      !localAtOldPath
      && identityEquivalentLocal
      && nfcPath(identityEquivalentLocal) !== nfcPath(anchor.lastPath)
    ) {
      // A local case-only rename while the cloud still sits at the anchored
      // spelling is the mirror of the cloud-side case rename: the folder
      // identity is unchanged, the subtree contents are compared by identity,
      // and the ordinary folder move receipt carries the new spelling. Only a
      // local FILE at the old identity keeps the fail-closed conflict.
      const remotePath = input.state.remotePathById.get(anchor.remoteId);
      const remoteUnchanged = remotePath !== undefined
        && remotePath === anchor.lastPath;
      const localFileAtOldIdentity = input.localFiles.some((entry) =>
        identityPath(entry.path) === identityPath(anchor.lastPath));
      const localSubtree = compareLocalSubtreeToAnchors(
        anchor.lastPath,
        identityEquivalentLocal,
        input.state,
        input.localFiles,
        input.localFolders,
        includeFilePath,
        includeFolderPath,
        isReleasedFileAnchor,
      );
      if (
        input.allowCaseOnlyFolderRename === true
        && remoteUnchanged
        && !localFileAtOldIdentity
        && localSubtree.topologyMatches
        && localSubtree.contentMatches
      ) {
        inferredLocalByRemoteId.set(anchor.remoteId, identityEquivalentLocal);
        continue;
      }
      localEvidenceConflicts.add(anchor.remoteId);
      continue;
    }
    const projectedHintTargets = new Set(
      validLocalMoveHints
        .flatMap((hint) => {
          if (nfcPath(hint.fromPath) === nfcPath(anchor.lastPath)) {
            return [hint.toPath];
          }
          if (isDescendant(anchor.lastPath, hint.fromPath)) {
            return [translatePath(anchor.lastPath, hint.fromPath, hint.toPath)];
          }
          return [];
        }),
    );
    const scopeCrossingTargets = [...projectedHintTargets].filter(
      (path) => !includeFolderPath(path),
    );
    if (scopeCrossingTargets.length > 0) {
      if (scopeCrossingTargets.every(isVaultTrashDestinationPath)) {
        // All observed destinations are inside the vault trash. Deleting into
        // the Obsidian recycle bin is indistinguishable from a rename at the
        // event layer, but its semantics are deletion; treat it as such
        // (delete-remote below) instead of failing closed as a scope crossing.
        // A non-trash excluded destination (a user archive directory, a scope
        // that later excluded the old path) stays fail-closed below.
        localTrashDeletes.set(anchor.remoteId, scopeCrossingTargets[0]);
      } else {
        localScopeCrossings.set(anchor.remoteId, scopeCrossingTargets[0]);
      }
      continue;
    }
    const hintedTargets = new Set(
      [...projectedHintTargets]
        .filter((path) => localFoldersExact.has(nfcPath(path))),
    );
    if (hintedTargets.size > 1) {
      localEvidenceConflicts.add(anchor.remoteId);
      continue;
    }
    const hintedPath = hintedTargets.size === 1 ? [...hintedTargets][0] : undefined;
    const inferred = localAtOldPath
      ?? hintedPath
      ?? inferMovedLocalFolder(
        anchor,
        input.state.fileAnchors,
        input.localFiles,
        localFoldersExact,
        occupiedAnchoredLocalIdentities,
        includeFilePath,
        isReleasedFileAnchor,
      );
    if (inferred) inferredLocalByRemoteId.set(anchor.remoteId, inferred);
  }
}

/**
 * Resolve every anchored folder's local and remote location and emit its
 * candidate: a mirrored trash/remote deletion, a scope-crossing conflict, a
 * rename-ambiguity conflict, a remote/local move, or nothing when the anchor
 * is already reconciled. Anchors whose local identity stays unresolved flip
 * the returned flags so the later shared-folder passes stay fail-closed.
 */
function planAnchoredFolderCandidatesV2(args: {
  anchors: readonly FolderAnchorV2[];
  input: FolderStatePlanViewInputV2;
  remotePathById: ReadonlyMap<string, string>;
  localFoldersByIdentity: ReadonlyMap<string, string>;
  localFilesByIdentity: ReadonlyMap<string, LocalFileEntry>;
  remoteFoldersByIdentity: ReadonlyMap<string, { id: string; path: string }>;
  remoteFilesByIdentity: ReadonlyMap<string, { id: string; path: string }>;
  validLocalMoveHints: readonly LocalFolderMoveHintV1[];
  deleteHintRemoteIds: ReadonlySet<string>;
  includeFilePath: (path: string) => boolean;
  includeFolderPath: (path: string) => boolean;
  inferredLocalByRemoteId: ReadonlyMap<string, string>;
  localEvidenceConflicts: ReadonlySet<string>;
  localScopeCrossings: ReadonlyMap<string, string>;
  localTrashDeletes: ReadonlyMap<string, string>;
  isReleasedFileAnchor: (anchor: SyncAnchorV2) => boolean;
  unclaimedLocalFolders: readonly LocalFolderEntry[];
  unclaimedFileCounts: ReadonlyMap<string, number>;
  unclaimedRenameSuspects: (anchor: FolderAnchorV2) => string[];
  /** Receives the local-side freeze scope (missing-local branch). */
  frozenLocalKeys: Set<string>;
  /** Receives the remote-side freeze scope (missing-remote branch). */
  frozenRemoteKeys: Set<string>;
  candidates: PlannedCandidate[];
  consumedLocalPaths: Set<string>;
}): {
  unresolvedLocalIdentity: boolean;
  unresolvedRemoteIdentity: boolean;
} {
  const {
    anchors,
    input,
    remotePathById,
    localFoldersByIdentity,
    localFilesByIdentity,
    remoteFoldersByIdentity,
    remoteFilesByIdentity,
    validLocalMoveHints,
    deleteHintRemoteIds,
    includeFilePath,
    includeFolderPath,
    inferredLocalByRemoteId,
    localEvidenceConflicts,
    localScopeCrossings,
    localTrashDeletes,
    isReleasedFileAnchor,
    unclaimedLocalFolders,
    unclaimedFileCounts,
    unclaimedRenameSuspects,
    frozenLocalKeys,
    frozenRemoteKeys,
    candidates,
    consumedLocalPaths,
  } = args;
  let unresolvedLocalIdentity = false;
  let unresolvedRemoteIdentity = false;
  const anchoredRemoteIds = new Set(anchors.map((anchor) => anchor.remoteId));

  for (const anchor of anchors) {
    const remoteNode = input.state.remoteNodeById.get(anchor.remoteId);
    const remotePath = remoteNode?.kind === "folder"
      ? remotePathById.get(anchor.remoteId)
      : undefined;
    const inferredLocalPath = inferredLocalByRemoteId.get(anchor.remoteId);
    if (inferredLocalPath) consumedLocalPaths.add(identityPath(inferredLocalPath));

    const trashDeleteTarget = localTrashDeletes.get(anchor.remoteId);
    if (trashDeleteTarget !== undefined && remotePath !== undefined) {
      planAnchoredFolderTrashDeleteV2({
        anchor,
        trashDeleteTarget,
        remotePath,
        includeFolderPath,
        input,
        remotePathById,
        candidates,
      });
      continue;
    }

    const localScopeCrossingTarget = localScopeCrossings.get(anchor.remoteId);
    if (localScopeCrossingTarget) {
      candidates.push(conflictCandidate(
        anchor.lastPath,
        "scope-crossing",
        anchor.remoteId,
        [
          { side: "local", root: localScopeCrossingTarget },
          ...(remotePath ? [{ side: "remote" as const, root: remotePath }] : []),
        ],
        input,
        remotePathById,
      ));
      continue;
    }

    if (localEvidenceConflicts.has(anchor.remoteId)) {
      unresolvedLocalIdentity = true;
      frozenLocalKeys.add(identityPath(anchor.lastPath));
      candidates.push(conflictCandidate(
        anchor.lastPath,
        "local-rename-evidence-conflict",
        anchor.remoteId,
        [
          { side: "local", root: anchor.lastPath },
          ...(remotePath ? [{ side: "remote" as const, root: remotePath }] : []),
        ],
        input,
        remotePathById,
      ));
      continue;
    }

    if (!remotePath) {
      const missingRemote = planAnchoredFolderMissingRemoteV2({
        anchor,
        inferredLocalPath,
        includeFolderPath,
        includeFilePath,
        remoteFoldersByIdentity,
        anchoredRemoteIds,
        input,
        remotePathById,
        unresolvedRemoteIdentity,
        candidates,
      });
      unresolvedRemoteIdentity = missingRemote.unresolvedRemoteIdentity;
      if (unresolvedRemoteIdentity) {
        frozenRemoteKeys.add(identityPath(anchor.lastPath));
        if (inferredLocalPath) {
          frozenRemoteKeys.add(identityPath(inferredLocalPath));
        }
      }
      continue;
    }
    if (!inferredLocalPath) {
      const descendantAnchors = input.state.fileAnchors.filter((fileAnchor) =>
        isDescendant(fileAnchor.lastPath, anchor.lastPath)
        && includeFilePath(fileAnchor.lastPath));
      const onlyReleasedBytes = descendantAnchors.length > 0
        && descendantAnchors.every((fileAnchor) =>
          isReleasedFileAnchor(fileAnchor))
        && !input.localFiles.some((file) =>
          includeFilePath(file.path) && isAtOrBelow(file.path, anchor.lastPath));
      const remoteTargetKey = identityPath(remotePath);
      if (
        onlyReleasedBytes
        && nfcPath(remotePath) !== nfcPath(anchor.lastPath)
        && includeFolderPath(anchor.lastPath)
        && includeFolderPath(remotePath)
      ) {
        // The cloud folder identity still exists at its new path while this
        // device has only released bytes under the old one (the empty shell
        // may be absent, with the projection rendering a stand-in). Materialise
        // a local shell at the cloud position: the create receipt rebinds the
        // existing folder anchor without downloading any descendant file.
        if (
          localFoldersByIdentity.has(remoteTargetKey)
          || localFilesByIdentity.has(remoteTargetKey)
        ) {
          candidates.push(conflictCandidate(
            anchor.lastPath,
            "target-occupied",
            anchor.remoteId,
            [{ side: "remote", root: remotePath }],
            input,
            remotePathById,
          ));
        } else {
          candidates.push(actionCandidate(
            "create-local",
            remotePath,
            undefined,
            remotePath,
            anchor.remoteId,
            [{ side: "remote", root: remotePath }],
            input,
            remotePathById,
          ));
        }
        continue;
      }
      const missingLocal = planAnchoredFolderMissingLocalV2({
        anchor,
        remotePath,
        includeFolderPath,
        candidates,
        input,
        remotePathById,
        deleteHintRemoteIds,
        unclaimedRenameSuspects,
        unclaimedLocalFolders,
        unclaimedFileCounts,
        unresolvedLocalIdentity,
        frozenLocalKeys,
      });
      unresolvedLocalIdentity = missingLocal.unresolvedLocalIdentity;
      continue;
    }

    const localMoved = nfcPath(inferredLocalPath) !== nfcPath(anchor.lastPath);
    const remoteMoved = nfcPath(remotePath) !== nfcPath(anchor.lastPath);
    if (!localMoved && !remoteMoved) continue;

    if (!includeFolderPath(anchor.lastPath)
      || !includeFolderPath(inferredLocalPath)
      || !includeFolderPath(remotePath)) {
      candidates.push(conflictCandidate(
        anchor.lastPath,
        "scope-crossing",
        anchor.remoteId,
        [
          { side: "local", root: inferredLocalPath },
          { side: "remote", root: remotePath },
        ],
        input,
        remotePathById,
      ));
      continue;
    }
    if (localMoved && remoteMoved) {
      candidates.push(conflictCandidate(
        anchor.lastPath,
        "both-sides-moved",
        anchor.remoteId,
        [
          { side: "local", root: inferredLocalPath },
          { side: "remote", root: remotePath },
        ],
        input,
        remotePathById,
      ));
      continue;
    }

    const {
      localUnchanged,
      localTopologyMoveSafe,
      localCompositionSafe,
      remoteUnchanged,
      remoteTopologyMoveSafe,
    } = inspectAnchoredFolderSubtreesV2({
      anchor,
      inferredLocalPath,
      remotePath,
      localMoved,
      remoteMoved,
      validLocalMoveHints,
      isReleasedFileAnchor,
      includeFilePath,
      includeFolderPath,
      input,
      remotePathById,
    });
    // A cloud root move to a different identity path is proven by the committed
    // folder's remote ID, so a changed local subtree must not withhold it: the
    // local folder is still at its anchored path and the protected folder
    // checkpoint moves it first. The bounded descendant plan then hands local
    // edits, additions, deletions and two-sided conflicts to the ordinary file
    // rules from translated anchors. A spelling-only alias (same identityPath,
    // e.g. only case or Unicode-fold changes) is not a different path: it keeps
    // its prior fail-closed subtree gate, where changed descendants stay a
    // conflict. Contents still have to prove a locally originated move, where
    // only an exact TFolder hint or an unchanged subtree can establish it.
    const remoteSpellingOnly =
      identityPath(anchor.lastPath) === identityPath(remotePath);
    const remoteRootMoveProved =
      remoteMoved && !localMoved && !remoteSpellingOnly;
    if (!remoteRootMoveProved
      && !localUnchanged
      && !localTopologyMoveSafe
      && !localCompositionSafe) {
      candidates.push(conflictCandidate(
        anchor.lastPath,
        "local-subtree-changed",
        anchor.remoteId,
        [{ side: "local", root: inferredLocalPath }],
        input,
        remotePathById,
      ));
      continue;
    }
    if (!remoteUnchanged && !remoteTopologyMoveSafe) {
      candidates.push(conflictCandidate(
        anchor.lastPath,
        "remote-subtree-changed",
        anchor.remoteId,
        [{ side: "remote", root: remotePath }],
        input,
        remotePathById,
      ));
      continue;
    }

    if (remoteMoved) {
      planAnchoredFolderRemoteMoveV2({
        anchor,
        remotePath,
        inferredLocalPath,
        localFoldersByIdentity,
        localFilesByIdentity,
        input,
        remotePathById,
        candidates,
      });
      continue;
    }

    planAnchoredFolderLocalMoveV2({
      anchor,
      inferredLocalPath,
      remotePath,
      remoteFoldersByIdentity,
      remoteFilesByIdentity,
      input,
      remotePathById,
      candidates,
    });
  }

  return { unresolvedLocalIdentity, unresolvedRemoteIdentity };
}

interface AnchoredFolderLocalMoveInputV2 {
  anchor: FolderAnchorV2;
  inferredLocalPath: string;
  remotePath: string;
  remoteFoldersByIdentity: ReadonlyMap<string, { id: string; path: string }>;
  remoteFilesByIdentity: ReadonlyMap<string, { id: string; path: string }>;
  input: FolderStatePlanViewInputV2;
  remotePathById: FolderStatePlanViewInputV2["state"]["remotePathById"];
  candidates: PlannedCandidate[];
}

/**
 * The local folder moved (the remote one did not): refuse when the remote target
 * path is occupied or its parent chain is incomplete, otherwise mirror the move
 * remotely. Extracted verbatim from `planAnchoredFolderCandidatesV2`
 * （2026-10-16 第二期类内分解；块内两处 `continue;` 改为 `return;`，块尾 `continue;`
 * 由循环自然结束接管，其余逐字符未改）。
 */
function planAnchoredFolderLocalMoveV2({
  anchor, inferredLocalPath, remotePath, remoteFoldersByIdentity, remoteFilesByIdentity,
  input, remotePathById, candidates,
}: AnchoredFolderLocalMoveInputV2): void {
  const targetKey = identityPath(inferredLocalPath);
  const occupiedRemote = remoteFoldersByIdentity.get(targetKey)
    ?? remoteFilesByIdentity.get(targetKey);
  // Case-only rename: the destination identity is the anchored folder itself.
  const selfOccupied = occupiedRemote?.id === anchor.remoteId
    && input.allowCaseOnlyFolderRename === true;
  if (occupiedRemote && !selfOccupied) {
    const renamed = input.allowCaseOnlyFolderRename === true
      && identityPath(anchor.lastPath) !== identityPath(inferredLocalPath);
    const renameOccupied: FolderRenameTargetOccupiedV1 | undefined = renamed
      ? {
          movedBy: "local",
          fromPath: anchor.lastPath,
          toPath: inferredLocalPath,
          occupantKind: remoteFoldersByIdentity.has(targetKey)
            ? "folder"
            : "file",
        }
      : undefined;
    candidates.push(conflictCandidate(
      renameOccupied ? inferredLocalPath : anchor.lastPath,
      renameOccupied ? "rename-target-occupied" : "target-occupied",
      anchor.remoteId,
      [
        { side: "local", root: inferredLocalPath },
        { side: "remote", root: remotePath },
      ],
      input,
      remotePathById,
      renameOccupied,
    ));
    return;
  }
  if (!remoteParentExists(inferredLocalPath, remoteFoldersByIdentity)
    && !plannedParentMoveExists("move-remote", inferredLocalPath, candidates)) {
    candidates.push(conflictCandidate(
      anchor.lastPath,
      "parent-chain-incomplete",
      anchor.remoteId,
      [{ side: "local", root: inferredLocalPath }],
      input,
      remotePathById,
    ));
    return;
  }
  candidates.push(actionCandidate(
    "move-remote",
    inferredLocalPath,
    anchor.lastPath,
    inferredLocalPath,
    anchor.remoteId,
    [{ side: "remote", root: anchor.lastPath }],
    input,
    remotePathById,
  ));
}

interface AnchoredFolderSubtreeInspectionInputV2 {
  anchor: FolderAnchorV2;
  inferredLocalPath: string;
  remotePath: string;
  localMoved: boolean;
  remoteMoved: boolean;
  validLocalMoveHints: readonly LocalFolderMoveHintV1[];
  isReleasedFileAnchor: (anchor: SyncAnchorV2) => boolean;
  includeFilePath: (path: string) => boolean;
  includeFolderPath: (path: string) => boolean;
  input: FolderStatePlanViewInputV2;
  remotePathById: FolderStatePlanViewInputV2["state"]["remotePathById"];
}

interface AnchoredFolderSubtreeInspectionV2 {
  localUnchanged: boolean;
  localTopologyMoveSafe: boolean;
  localCompositionSafe: boolean;
  remoteUnchanged: boolean;
  remoteTopologyMoveSafe: boolean;
}

/**
 * Inspect both subtrees for one anchor whose sides moved: whether the local and
 * remote subtrees still match the committed anchors, and whether a locally
 * originated move is still safe on identity grounds (exact TFolder evidence /
 * supported move hints). The remote folder ID is the root evidence for a cloud
 * move: changed descendants (on either side) do not withhold that root move —
 * the caller reconciles them after the folder checkpoint. Extracted from
 * `planAnchoredFolderCandidatesV2`（2026-10-16 第二期类内分解）.
 */
function inspectAnchoredFolderSubtreesV2({
  anchor, inferredLocalPath, remotePath, localMoved, remoteMoved, validLocalMoveHints,
  isReleasedFileAnchor, includeFilePath, includeFolderPath, input, remotePathById,
}: AnchoredFolderSubtreeInspectionInputV2): AnchoredFolderSubtreeInspectionV2 {
  const localSubtreeComparison = compareLocalSubtreeToAnchors(
    anchor.lastPath,
    inferredLocalPath,
    input.state,
    input.localFiles,
    input.localFolders,
    includeFilePath,
    includeFolderPath,
    isReleasedFileAnchor,
  );
  const localUnchanged = localSubtreeComparison.contentMatches;
  const hasExactLocalMoveHint = validLocalMoveHints.some(
    (hint) => hint.remoteId === anchor.remoteId
      && nfcPath(hint.fromPath) === nfcPath(anchor.lastPath)
      && nfcPath(hint.toPath) === nfcPath(inferredLocalPath),
  );
  const hasSupportedLocalMoveHint = hasExactLocalMoveHint
    || validLocalMoveHints.some((hint) => (
      isDescendant(anchor.lastPath, hint.fromPath)
      && nfcPath(translatePath(
        anchor.lastPath,
        hint.fromPath,
        hint.toPath,
      )) === nfcPath(inferredLocalPath)
    ));
  // Exact TFolder evidence settles the root identity independently from its
  // current members. The canonical folder root protects every descendant
  // until the folder checkpoint, then the ordinary planner reads the new
  // active topology and reconciles added, removed, or changed members.
  const localTopologyMoveSafe = !localUnchanged
    && localMoved
    && !remoteMoved
    && hasExactLocalMoveHint;
  const localCompositionSafe = !localUnchanged
    && localMoved
    && !remoteMoved
    && hasSupportedLocalMoveHint
    && localSubtreeDiffIsAnchoredIncomingMoves(
      anchor,
      inferredLocalPath,
      input.state,
      input.localFiles,
      input.localFolders,
      includeFilePath,
      includeFolderPath,
      isReleasedFileAnchor,
    );
  const remoteUnchanged = remoteSubtreeMatchesAnchors(
    anchor.lastPath,
    remotePath,
    input.state,
    remotePathById,
    includeFilePath,
    includeFolderPath,
  );
  // The remote folder ID is the exact identity evidence for its root move.
  // Descendant changes do not invalidate that root identity: the protected
  // folder checkpoint moves the local tree first, then the ordinary planner
  // re-reads and reconciles the descendants under the committed target.
  const remoteTopologyMoveSafe = !remoteUnchanged
    && remoteMoved
    && !localMoved;

  return {
    localUnchanged,
    localTopologyMoveSafe,
    localCompositionSafe,
    remoteUnchanged,
    remoteTopologyMoveSafe,
  };
}

interface AnchoredFolderRemoteMoveInputV2 {
  anchor: FolderAnchorV2;
  remotePath: string;
  inferredLocalPath: string;
  localFoldersByIdentity: ReadonlyMap<string, string>;
  localFilesByIdentity: ReadonlyMap<string, LocalFileEntry>;
  input: FolderStatePlanViewInputV2;
  remotePathById: FolderStatePlanViewInputV2["state"]["remotePathById"];
  candidates: PlannedCandidate[];
}

/**
 * The cloud folder moved while the local one did not: refuse when the local
 * target path is occupied or its parent chain is incomplete, otherwise mirror
 * the move locally. Extracted verbatim from `planAnchoredFolderCandidatesV2`
 * （2026-10-16 第二期类内分解；块内两处 `continue;` 改为 `return;`，块尾一处
 * `continue;` 由调用点接管，其余逐字符未改）。
 */
function planAnchoredFolderRemoteMoveV2({
  anchor, remotePath, inferredLocalPath, localFoldersByIdentity, localFilesByIdentity,
  input, remotePathById, candidates,
}: AnchoredFolderRemoteMoveInputV2): void {
  const targetKey = identityPath(remotePath);
  const localFolderAtTarget = localFoldersByIdentity.get(targetKey);
  const localFolderIsSource = input.allowCaseOnlyFolderRename === true
    && localFolderAtTarget !== undefined
    && identityPath(localFolderAtTarget) === identityPath(anchor.lastPath);
  if (
    (!localFolderIsSource && localFoldersByIdentity.has(targetKey))
    || localFilesByIdentity.has(targetKey)
  ) {
    const renamed = input.allowCaseOnlyFolderRename === true
      && identityPath(anchor.lastPath) !== identityPath(remotePath);
    const renameOccupied: FolderRenameTargetOccupiedV1 | undefined = renamed
      ? {
          movedBy: "remote",
          fromPath: anchor.lastPath,
          toPath: remotePath,
          occupantKind: !localFolderIsSource
            && localFoldersByIdentity.has(targetKey)
            ? "folder"
            : "file",
        }
      : undefined;
    candidates.push(conflictCandidate(
      anchor.lastPath,
      renameOccupied ? "rename-target-occupied" : "target-occupied",
      anchor.remoteId,
      [
        { side: "local", root: inferredLocalPath },
        { side: "remote", root: remotePath },
      ],
      input,
      remotePathById,
      renameOccupied,
    ));
    return;
  }
  if (!localParentExists(remotePath, localFoldersByIdentity)
    && !plannedParentMoveExists("move-local", remotePath, candidates)) {
    candidates.push(conflictCandidate(
      anchor.lastPath,
      "parent-chain-incomplete",
      anchor.remoteId,
      [{ side: "remote", root: remotePath }],
      input,
      remotePathById,
    ));
    return;
  }
  candidates.push(actionCandidate(
    "move-local",
    remotePath,
    anchor.lastPath,
    remotePath,
    anchor.remoteId,
    [{ side: "local", root: anchor.lastPath }],
    input,
    remotePathById,
  ));
}

interface AnchoredFolderTrashDeleteInputV2 {
  anchor: FolderAnchorV2;
  trashDeleteTarget: string;
  remotePath: string;
  includeFolderPath: (path: string) => boolean;
  input: FolderStatePlanViewInputV2;
  remotePathById: FolderStatePlanViewInputV2["state"]["remotePathById"];
  candidates: PlannedCandidate[];
}

/**
 * The local folder was moved into the vault trash while the cloud copy still
 * exists: mirror the deletion remotely (or, when the anchor's old path has left
 * the sync scope, stay fail-closed as a scope crossing). Extracted verbatim from
 * `planAnchoredFolderCandidatesV2`（2026-10-16 第二期类内分解；仅把块尾的
 * `continue;` 留在调用点）。
 */
function planAnchoredFolderTrashDeleteV2({
  anchor, trashDeleteTarget, remotePath, includeFolderPath, input, remotePathById,
  candidates,
}: AnchoredFolderTrashDeleteInputV2): void {
  if (!includeFolderPath(anchor.lastPath)) {
    // The anchor's old path has since left the sync scope (e.g. a scope
    // narrowing). Scope narrowing never deletes cloud content, so stay
    // fail-closed as a scope crossing for the existing review surface.
    candidates.push(conflictCandidate(
      anchor.lastPath,
      "scope-crossing",
      anchor.remoteId,
      [
        { side: "local", root: trashDeleteTarget },
        { side: "remote", root: remotePath },
      ],
      input,
      remotePathById,
    ));
  } else {
    // Local folder was moved into the vault trash == local deletion.
    // Mirror it on the remote like the file layer already does; the
    // deletion chain (If-Match → OneDrive recycle bin → read-back) is the
    // established safety net. The remote-gone case never reaches this
    // function (the caller guards remotePath and continues), so there is no
    // fall-through here.
    candidates.push(actionCandidate(
      "delete-remote",
      anchor.lastPath,
      anchor.lastPath,
      undefined,
      anchor.remoteId,
      [
        { side: "local", root: trashDeleteTarget },
        { side: "remote", root: remotePath },
      ],
      input,
      remotePathById,
    ));
  }
}

interface AnchoredFolderMissingRemoteInputV2 {
  anchor: FolderAnchorV2;
  inferredLocalPath: string | undefined;
  includeFolderPath: (path: string) => boolean;
  includeFilePath: (path: string) => boolean;
  remoteFoldersByIdentity: ReadonlyMap<string, { id: string; path: string }>;
  anchoredRemoteIds: ReadonlySet<string>;
  input: FolderStatePlanViewInputV2;
  remotePathById: FolderStatePlanViewInputV2["state"]["remotePathById"];
  unresolvedRemoteIdentity: boolean;
  candidates: PlannedCandidate[];
}

/**
 * The tracked cloud folder is gone (or unreadable) while the local side still
 * has evidence: scope crossing stays fail-closed, a divergent inferred local
 * path marks the remote identity unresolved, a live same-path folder with
 * descendant anchors hands over to the unanchored shared-folder chain, and
 * otherwise the folder is retired locally. Extracted verbatim from
 * `planAnchoredFolderCandidatesV2`（2026-10-16 第二期类内分解；块内两处
 * `continue;` 改为返回值，其余逐字符未改）。
 */
function planAnchoredFolderMissingRemoteV2({
  anchor, inferredLocalPath, includeFolderPath, includeFilePath, remoteFoldersByIdentity, anchoredRemoteIds,
  input, remotePathById, unresolvedRemoteIdentity, candidates,
}: AnchoredFolderMissingRemoteInputV2): { unresolvedRemoteIdentity: boolean } {
  if (
    !includeFolderPath(anchor.lastPath)
    || (inferredLocalPath !== undefined && !includeFolderPath(inferredLocalPath))
  ) {
    candidates.push(conflictCandidate(
      anchor.lastPath,
      "scope-crossing",
      anchor.remoteId,
      inferredLocalPath ? [{ side: "local", root: inferredLocalPath }] : [],
      input,
      remotePathById,
    ));
    return { unresolvedRemoteIdentity };
  }
  // F24 (GitHub #21): the tracked cloud folder is gone, but a *different*
  // live folder may now sit at the same path while the local folder never
  // moved. When that folder still carries descendant file anchors, the
  // dead end is real (the kept members make the shell non-empty, so the
  // existing delete row can neither be confirmed nor rejected) and the
  // same-path pair belongs to the established unanchored shared-folder
  // chain: descendant-evidence reconstruction first, explicit
  // confirmation as the fallback. Without descendant anchors there is no
  // evidence machinery to hand it to, so the ordinary remote-deletion
  // reading (and its scope-expansion family behaviours) stays untouched.
  // The remote index is complete here (planner-state precondition), so
  // absence by exact id is proof of retirement; a live anchor at the path
  // keeps this closed.
  const shadowFolder = remoteFoldersByIdentity.get(
    identityPath(anchor.lastPath),
  );
  if (inferredLocalPath && nfcPath(inferredLocalPath) !== nfcPath(anchor.lastPath)) {
    unresolvedRemoteIdentity = true;
    candidates.push(conflictCandidate(
      anchor.lastPath,
      "anchored-folder-missing-remote",
      anchor.remoteId,
      [{ side: "local", root: inferredLocalPath }],
      input,
      remotePathById,
    ));
  } else if (
    inferredLocalPath
    && shadowFolder
    && !anchoredRemoteIds.has(shadowFolder.id)
    // A two-way same-path pair belongs to the shared-folder question even when
    // the dead lineage has no descendant file anchor. The caller only enables
    // this outside a scope-expansion round; one-way sync keeps the ordinary
    // delete/create reading. The merge profile decides whether the pair can be
    // adopted automatically; otherwise this row asks the user.
    && (
      input.allowSamePathSharedFolderReview === true
      || input.state.fileAnchors.some((fileAnchor) =>
        isDescendant(fileAnchor.lastPath, anchor.lastPath))
    )
  ) {
    candidates.push(conflictCandidate(
      anchor.lastPath,
      "unanchored-shared-folder",
      shadowFolder.id,
      [
        { side: "local", root: inferredLocalPath },
        { side: "remote", root: shadowFolder.path },
      ],
      input,
      remotePathById,
    ));
  } else if (
    input.recreateRemoteDeletedFolderWithLocalContent === true
    && inferredLocalPath
    && subtreeKeepsLocalContentV2(
      inferredLocalPath,
      input.localFiles,
      input.state.fileAnchors,
      includeFilePath,
    )
  ) {
    // 云端文件夹已被删，但本机这棵子树里还有云端没有的内容（本机新建，或内容
    // 已经改过）。跟随删除会把那些内容连根拔掉；只保留又会让其中的新内容没有
    // 云端父目录可挂（上传 404、子文件夹 parent-chain-incomplete）。这里改成
    // 「按本机内容重建」：先在云端把这条路径建回来，一个文件都不删、不覆盖；
    // 未改的后代照旧跟随删除，新内容下一轮走普通上传。远端只多一个同名文件夹。
    candidates.push(actionCandidate(
      "create-remote",
      anchor.lastPath,
      undefined,
      inferredLocalPath,
      undefined,
      [{ side: "local", root: inferredLocalPath }],
      input,
      remotePathById,
    ));
  } else {
    candidates.push(actionCandidate(
      "delete-local",
      anchor.lastPath,
      anchor.lastPath,
      undefined,
      anchor.remoteId,
      inferredLocalPath
        ? [{ side: "local", root: inferredLocalPath }]
        : [],
      input,
      remotePathById,
    ));
  }
  return { unresolvedRemoteIdentity };
}

/**
 * 云端文件夹已删时，判断本机子树里是否还有「这一轮不会被跟随删除」的内容：
 * 没有任何已提交锚点的本机文件（本机新建），或内容已与锚点不同的文件（本机
 * 改过）。这两种文件会被文件层保留为上传或冲突，所以它们所在的文件夹必须在
 * 云端继续存在，不能按删除跟随。
 *
 * 只在完整本机扫描与完整远端索引下调用；读不到的事实不作推断——`localFiles`
 * 里没有的文件就是不参与本次判断。
 */
function subtreeKeepsLocalContentV2(
  root: string,
  localFiles: readonly LocalFileEntry[],
  fileAnchors: ReadonlyArray<{
    lastPath: string;
    remoteId?: string;
    contentHash: string;
  }>,
  includeFilePath: (path: string) => boolean,
): boolean {
  const anchorHashByPath = new Map<string, string>();
  for (const anchor of fileAnchors) {
    if (!anchor.remoteId) continue;
    anchorHashByPath.set(identityPath(anchor.lastPath), anchor.contentHash);
  }
  return localFiles.some((file) => {
    if (!isAtOrBelow(file.path, root)) return false;
    if (!includeFilePath(file.path)) return false;
    const anchorHash = anchorHashByPath.get(identityPath(file.path));
    return anchorHash === undefined || anchorHash !== file.hash;
  });
}

/**
 * Plan the candidates for one anchor whose remote folder still exists but
 * whose local identity stayed unresolved: the scope-crossing conflict, the
 * deletion-gesture mirrored delete-remote, the rename-ambiguity conflict over
 * unclaimed local folders, or the fail-closed retirement. Every outcome ends
 * this anchor for the current pass, so the caller always continues to the
 * next anchor; the returned flag carries the local-identity verdict back to
 * the shared fail-closed flags.
 */
function planAnchoredFolderMissingLocalV2(args: {
  anchor: FolderAnchorV2;
  remotePath: string;
  includeFolderPath: (path: string) => boolean;
  candidates: PlannedCandidate[];
  input: FolderStatePlanViewInputV2;
  remotePathById: ReadonlyMap<string, string>;
  deleteHintRemoteIds: ReadonlySet<string>;
  unclaimedRenameSuspects: (anchor: FolderAnchorV2) => string[];
  unclaimedLocalFolders: readonly LocalFolderEntry[];
  unclaimedFileCounts: ReadonlyMap<string, number>;
  unresolvedLocalIdentity: boolean;
  /** Collects the identity keys of folders this ambiguity freezes, so the
   *  unanchored pass can scope its fail-closed suppression to them
   *  (2026-11-11 freeze scope). */
  frozenLocalKeys?: Set<string>;
}): { unresolvedLocalIdentity: boolean } {
  const {
    anchor,
    remotePath,
    includeFolderPath,
    candidates,
    input,
    remotePathById,
    deleteHintRemoteIds,
    unclaimedRenameSuspects,
    unclaimedLocalFolders,
    unclaimedFileCounts,
  } = args;
  let { unresolvedLocalIdentity } = args;
  if (!includeFolderPath(anchor.lastPath) || !includeFolderPath(remotePath)) {
    candidates.push(conflictCandidate(
      anchor.lastPath,
      "scope-crossing",
      anchor.remoteId,
      [{ side: "remote", root: remotePath }],
      input,
      remotePathById,
    ));
    return { unresolvedLocalIdentity };
  }
  // P1: the user deleted this folder inside the app — the deletion-gesture
  // evidence binds the same committed folder ID. Mirror the deletion
  // (delete-remote below) instead of failing closed into the rename
  // ambiguity review; the executor's empty-shell and CAS guards still
  // verify every write, and the cloud copy removal goes through the
  // established If-Match → recycle-bin → read-back chain.
  if (deleteHintRemoteIds.has(anchor.remoteId)) {
    candidates.push(actionCandidate(
      "delete-remote",
      anchor.lastPath,
      anchor.lastPath,
      undefined,
      anchor.remoteId,
      [{ side: "remote", root: remotePath }],
      input,
      remotePathById,
    ));
    return { unresolvedLocalIdentity };
  }
  // Unclaimed local folders are only potential rename candidates when the
  // remote folder still exists at the anchor's last-known path.  When the
  // folder has moved on remote (path differs), unclaimed locals are
  // unrelated and must not block anchor retirement.
  const remotePathMatchesAnchor = nfcPath(remotePath) === nfcPath(anchor.lastPath);
  // P2: a folder counts as rename evidence only when it carries content
  // overlap with the anchored tree (a descendant file anchor's exact bytes
  // reappearing inside it); empty shells are undecidable and stay
  // fail-closed. Unrelated folders with disjoint content no longer block
  // the mirrored deletion.
  const renameSuspects = remotePathMatchesAnchor
    ? unclaimedRenameSuspects(anchor)
    : [];
  const undecidableEmpty = remotePathMatchesAnchor
    ? unclaimedLocalFolders.filter((folder) =>
        (unclaimedFileCounts.get(identityPath(folder.path)) ?? 0) === 0)
    : [];
  if (renameSuspects.length > 0 || undecidableEmpty.length > 0) {
    unresolvedLocalIdentity = true;
    args.frozenLocalKeys?.add(identityPath(anchor.lastPath));
    for (const folder of renameSuspects) {
      args.frozenLocalKeys?.add(identityPath(folder));
    }
    for (const folder of undecidableEmpty) {
      args.frozenLocalKeys?.add(identityPath(folder.path));
    }
    candidates.push(conflictCandidate(
      anchor.lastPath,
      "anchored-folder-missing-local",
      anchor.remoteId,
      [
        { side: "remote", root: remotePath },
        ...(renameSuspects ?? []).map((folder) => ({
          side: "local" as const,
          root: folder,
        })),
        ...undecidableEmpty.map((folder) => ({
          side: "local" as const,
          root: folder.path,
        })),
      ],
      input,
      remotePathById,
    ));
  } else {
    candidates.push(actionCandidate(
      "delete-remote",
      anchor.lastPath,
      anchor.lastPath,
      undefined,
      anchor.remoteId,
      [{ side: "remote", root: remotePath }],
      input,
      remotePathById,
    ));
  }
  return { unresolvedLocalIdentity };
}

function inferMovedLocalFolder(
  anchor: FolderAnchorV2,
  fileAnchors: readonly Readonly<SyncAnchorV2>[],
  localFiles: readonly LocalFileEntry[],
  localFoldersExact: ReadonlySet<string>,
  occupiedAnchoredLocalIdentities: ReadonlySet<string>,
  includeFilePath: (path: string) => boolean,
  isReleasedFileAnchor: (anchor: SyncAnchorV2) => boolean,
): string | undefined {
  const descendants = fileAnchors
    .filter((entry) => isDescendant(entry.lastPath, anchor.lastPath)
      && includeFilePath(entry.lastPath)
      && !isReleasedFileAnchor(entry));
  if (descendants.length === 0) return undefined;

  let candidates: Set<string> | null = null;
  for (const entry of descendants) {
    const relative = relativePath(entry.lastPath, anchor.lastPath);
    const suffix = `/${relative}`;
    const roots = new Set(
      localFiles
        .filter((file) => file.hash === entry.contentHash && file.size === entry.size)
        .flatMap((file) => nfcPath(file.path).endsWith(nfcPath(suffix))
          ? [file.path.slice(0, file.path.length - suffix.length)]
          : [])
        .filter((root) => root.length > 0
          && localFoldersExact.has(nfcPath(root))
          && !occupiedAnchoredLocalIdentities.has(identityPath(root))),
    );
    if (candidates === null) {
      candidates = roots;
    } else {
      const currentCandidates: Set<string> = candidates;
      candidates = new Set(
        [...currentCandidates].filter((candidate) => roots.has(candidate)),
      );
    }
    if (candidates.size === 0) return undefined;
  }
  return candidates && candidates.size === 1 ? [...candidates][0] : undefined;
}

function compareLocalSubtreeToAnchors(
  oldRoot: string,
  currentRoot: string,
  state: CanonicalPlannerStateV2,
  localFiles: readonly LocalFileEntry[],
  localFolders: readonly LocalFolderEntry[],
  includeFilePath: (path: string) => boolean,
  includeFolderPath: (path: string) => boolean,
  isReleasedFileAnchor: (anchor: SyncAnchorV2) => boolean,
): { topologyMatches: boolean; contentMatches: boolean } {
  const expectedFiles = new Map<string, SyncAnchorV2>();
  for (const anchor of state.fileAnchors) {
    if (
      isDescendant(anchor.lastPath, oldRoot)
      && includeFilePath(anchor.lastPath)
      && !isReleasedFileAnchor(anchor)
    ) {
      expectedFiles.set(identityPath(relativePath(anchor.lastPath, oldRoot)), anchor);
    }
  }
  const actualFiles = localFiles.filter(
    (entry) => isDescendant(entry.path, currentRoot) && includeFilePath(entry.path),
  );
  if (actualFiles.length !== expectedFiles.size) {
    return { topologyMatches: false, contentMatches: false };
  }
  let contentMatches = true;
  for (const file of actualFiles) {
    const anchor = expectedFiles.get(identityPath(relativePath(file.path, currentRoot)));
    if (!anchor) return { topologyMatches: false, contentMatches: false };
    if (anchor.contentHash !== file.hash || anchor.size !== file.size) {
      contentMatches = false;
    }
  }

  const expectedFolders = new Set(
    (state.folderAnchors ?? [])
      .filter((anchor) => isDescendant(anchor.lastPath, oldRoot)
        && includeFolderPath(anchor.lastPath))
      .map((anchor) => identityPath(relativePath(anchor.lastPath, oldRoot))),
  );
  const actualFolders = new Set(
    localFolders
      .filter((folder) => isDescendant(folder.path, currentRoot)
        && includeFolderPath(folder.path))
      .map((folder) => identityPath(relativePath(folder.path, currentRoot))),
  );
  if (!sameStringSet(expectedFolders, actualFolders)) {
    return { topologyMatches: false, contentMatches: false };
  }
  return { topologyMatches: true, contentMatches };
}

/**
 * A direct TFolder rename may share one plan with files moved into that folder,
 * but only when every extra local file is an unchanged, uniquely anchored V2
 * identity. Carried descendants must still match their committed relative
 * paths exactly; edits, copies, new files, moves out, and folder-shape changes
 * remain fail-closed.
 */
function localSubtreeDiffIsAnchoredIncomingMoves(
  folderAnchor: FolderAnchorV2,
  currentRoot: string,
  state: CanonicalPlannerStateV2,
  localFiles: readonly LocalFileEntry[],
  localFolders: readonly LocalFolderEntry[],
  includeFilePath: (path: string) => boolean,
  includeFolderPath: (path: string) => boolean,
  isReleasedFileAnchor: (anchor: SyncAnchorV2) => boolean,
): boolean {
  const oldRoot = folderAnchor.lastPath;
  const expectedFiles = new Map<string, SyncAnchorV2>();
  for (const anchor of state.fileAnchors) {
    if (
      isDescendant(anchor.lastPath, oldRoot)
      && includeFilePath(anchor.lastPath)
      && !isReleasedFileAnchor(anchor)
    ) {
      expectedFiles.set(identityPath(relativePath(anchor.lastPath, oldRoot)), anchor);
    }
  }

  const incomingMoves = new Map(
    planIdentityRenamesFromStateV2(
      state,
      localFiles,
      {
        projectedFolderIdentities: projectFolderIdentitiesForMove(
          state,
          oldRoot,
          currentRoot,
        ),
      },
    )
      .flatMap((action) => action.type === "move-remote"
        && !isDescendant(action.fromPath, oldRoot)
        && isDescendant(action.toPath, currentRoot)
        ? [[identityPath(action.toPath), action] as const]
        : []),
  );
  const matchedExpected = new Set<string>();
  const matchedIncoming = new Set<string>();
  for (const file of localFiles) {
    if (!isDescendant(file.path, currentRoot) || !includeFilePath(file.path)) continue;
    const relative = identityPath(relativePath(file.path, currentRoot));
    const expected = expectedFiles.get(relative);
    if (expected) {
      if (expected.contentHash !== file.hash || expected.size !== file.size) return false;
      matchedExpected.add(relative);
      continue;
    }
    const incoming = incomingMoves.get(identityPath(file.path));
    if (!incoming) return false;
    matchedIncoming.add(identityPath(file.path));
  }
  if (matchedExpected.size !== expectedFiles.size
    || matchedIncoming.size !== incomingMoves.size) return false;

  const expectedFolders = new Set(
    (state.folderAnchors ?? [])
      .filter((anchor) => isDescendant(anchor.lastPath, oldRoot)
        && includeFolderPath(anchor.lastPath))
      .map((anchor) => identityPath(relativePath(anchor.lastPath, oldRoot))),
  );
  const actualFolders = new Set(
    localFolders
      .filter((folder) => isDescendant(folder.path, currentRoot)
        && includeFolderPath(folder.path))
      .map((folder) => identityPath(relativePath(folder.path, currentRoot))),
  );
  return sameStringSet(expectedFolders, actualFolders);
}

export function projectFolderIdentitiesForMove(
  state: CanonicalPlannerStateV2,
  sourceRoot: string,
  targetRoot: string,
): Array<{ path: string; remoteId: string }> {
  return (state.folderAnchors ?? [])
    .filter((anchor) => isAtOrBelow(anchor.lastPath, sourceRoot))
    .map((anchor) => ({
      path: nfcPath(anchor.lastPath) === nfcPath(sourceRoot)
        ? targetRoot
        : translatePath(anchor.lastPath, sourceRoot, targetRoot),
      remoteId: anchor.remoteId,
    }));
}

function remoteSubtreeMatchesAnchors(
  oldRoot: string,
  currentRoot: string,
  state: CanonicalPlannerStateV2,
  remotePathById: ReadonlyMap<string, string>,
  includeFilePath: (path: string) => boolean,
  includeFolderPath: (path: string) => boolean,
): boolean {
  const anchoredFileById = new Map(
    state.fileAnchors
      .filter((anchor): anchor is SyncAnchorV2 & { remoteId: string } =>
        Boolean(anchor.remoteId)
        && isDescendant(anchor.lastPath, oldRoot)
        && includeFilePath(anchor.lastPath))
      .map((anchor) => [anchor.remoteId, anchor]),
  );
  const anchoredFolderById = new Map(
    (state.folderAnchors ?? [])
      .filter((anchor) => isDescendant(anchor.lastPath, oldRoot)
        && includeFolderPath(anchor.lastPath))
      .map((anchor) => [anchor.remoteId, anchor]),
  );
  const actualFolderRelatives = new Set<string>();
  const expectedFolderRelatives = new Set<string>();
  for (const anchor of anchoredFolderById.values()) {
    if (includeFolderPath(anchor.lastPath)) {
      expectedFolderRelatives.add(identityPath(relativePath(anchor.lastPath, oldRoot)));
    }
  }

  let actualFileCount = 0;
  for (const node of state.remoteNodes) {
    const path = remotePathById.get(node.id);
    if (!path || !isDescendant(path, currentRoot)) continue;
    const relative = identityPath(relativePath(path, currentRoot));
    if (node.kind === "file" && includeFilePath(path)) {
      actualFileCount++;
      const anchor = anchoredFileById.get(node.id);
      const sameContentVersion = node.contentHash
        ? anchor?.contentHash === node.contentHash
        : Boolean(anchor?.remoteETag) && anchor?.remoteETag === node.eTag;
      if (!anchor
        || identityPath(relativePath(anchor.lastPath, oldRoot)) !== relative
        || !sameContentVersion
        || anchor.size !== node.size) return false;
    } else if (node.kind === "folder" && includeFolderPath(path)) {
      const anchor = anchoredFolderById.get(node.id);
      if (!anchor
        || identityPath(relativePath(anchor.lastPath, oldRoot)) !== relative) return false;
      actualFolderRelatives.add(relative);
    }
  }
  return actualFileCount === anchoredFileById.size
    && sameStringSet(expectedFolderRelatives, actualFolderRelatives);
}

function actionCandidate(
  type: Exclude<FolderPlanActionV2, "conflict">,
  path: string,
  sourcePath: string | undefined,
  targetPath: string | undefined,
  remoteId: string | undefined,
  coverage: PlannedCandidate["coverage"],
  input: FolderStatePlanViewInputV2,
  remotePathById: ReadonlyMap<string, string>,
): PlannedCandidate {
  return {
    type,
    path,
    sourcePath,
    targetPath,
    remoteId,
    affectedPaths: uniqueCoveragePaths(coverage),
    impact: impactForCoverage(coverage, input, remotePathById),
    coverage,
  };
}

function conflictCandidate(
  path: string,
  reason: FolderPlanConflictReasonV2,
  remoteId: string | undefined,
  coverage: PlannedCandidate["coverage"],
  input: FolderStatePlanViewInputV2,
  remotePathById: ReadonlyMap<string, string>,
  folderRenameTargetOccupied?: FolderRenameTargetOccupiedV1,
): PlannedCandidate {
  return {
    type: "conflict",
    path,
    remoteId,
    reason,
    ...(folderRenameTargetOccupied
      ? { folderRenameTargetOccupied }
      : {}),
    affectedPaths: uniqueCoveragePaths(coverage),
    impact: impactForCoverage(coverage, input, remotePathById),
    coverage,
  };
}

function uniqueCoveragePaths(coverage: PlannedCandidate["coverage"]): string[] {
  return [...new Set(coverage.map((item) => item.root))]
    .sort((left, right) => left.localeCompare(right));
}

function impactForCoverage(
  coverage: PlannedCandidate["coverage"],
  input: FolderStatePlanViewInputV2,
  remotePathById: ReadonlyMap<string, string>,
): FolderPlanImpactV2 {
  const files = new Set<string>();
  const folders = new Set<string>();
  let bytes = 0;
  const byteKeys = new Set<string>();
  for (const item of coverage) {
    if (item.side === "local") {
      for (const folder of input.localFolders) {
        if (isAtOrBelow(folder.path, item.root)) folders.add(`local:${identityPath(folder.path)}`);
      }
      for (const file of input.localFiles) {
        if (!isDescendant(file.path, item.root)) continue;
        const key = `local:${identityPath(file.path)}`;
        files.add(key);
        if (!byteKeys.has(key)) {
          byteKeys.add(key);
          bytes += file.size;
        }
      }
    } else {
      for (const node of input.state.remoteNodes) {
        const path = remotePathById.get(node.id);
        if (!path) continue;
        if (node.kind === "folder" && isAtOrBelow(path, item.root)) {
          folders.add(`remote:${node.id}`);
        } else if (node.kind === "file" && isDescendant(path, item.root)) {
          const key = `remote:${node.id}`;
          files.add(key);
          if (!byteKeys.has(key)) {
            byteKeys.add(key);
            bytes += node.size ?? 0;
          }
        }
      }
    }
  }
  return { files: files.size, folders: folders.size, bytes };
}

function calculateReviewImpact(
  items: readonly PlannedCandidate[],
  input: FolderStatePlanViewInputV2,
  remotePathById: ReadonlyMap<string, string>,
): FolderStatePlanV2["reviewImpact"] {
  const impact = impactForCoverage(items.flatMap((item) => item.coverage), input, remotePathById);
  return { actions: items.length, ...impact };
}

/**
 * FolderPlanConflictReasonV2 → closed plan reason vocabulary (one-to-one).
 * Kept here so the stable plan taxonomy lives beside the folder planner.
 */
const FOLDER_PLAN_CONFLICT_REASON: Record<FolderPlanConflictReasonV2, PlanReason> = {
  "folder-anchors-uninitialized": PLAN_REASON.folderAnchorsUninitialized,
  "anchored-folder-missing-local": PLAN_REASON.folderAnchoredFolderMissingLocal,
  "anchored-folder-missing-remote": PLAN_REASON.folderAnchoredFolderMissingRemote,
  "both-sides-moved": PLAN_REASON.folderBothSidesMoved,
  "local-subtree-changed": PLAN_REASON.folderLocalSubtreeChanged,
  "remote-subtree-changed": PLAN_REASON.folderRemoteSubtreeChanged,
  "target-occupied": PLAN_REASON.folderTargetOccupied,
  "rename-target-occupied": PLAN_REASON.folderRenameTargetOccupied,
  "scope-crossing": PLAN_REASON.folderScopeCrossing,
  "parent-chain-incomplete": PLAN_REASON.folderParentChainIncomplete,
  "type-conflict": PLAN_REASON.folderTypeConflict,
  "unanchored-shared-folder": PLAN_REASON.folderUnanchoredSharedFolder,
  "local-rename-evidence-conflict": PLAN_REASON.folderLocalRenameEvidenceConflict,
};

/** Build the canonical deferred item, preserving the structured rename facts. */
export function toDeferredFolderPlanItem(
  path: string,
  reason?: FolderPlanConflictReasonV2,
  folderRenameTargetOccupied?: FolderRenameTargetOccupiedV1,
): SyncPlanItem {
  return {
    type: SyncActionType.FolderDeferred,
    path,
    reason: reason
      ? FOLDER_PLAN_CONFLICT_REASON[reason]
      : PLAN_REASON.folderDeferred,
    ...(folderRenameTargetOccupied
      ? { folderRenameTargetOccupied }
      : {}),
  };
}

/**
 * A rename blocked by a target occupant is a whole-folder stop: no file-level
 * identity action may independently move content into or out of either root.
 */
export function withoutIdentityActionsInsideOccupiedRenameRoots<
  T extends IdentityRenameActionV2,
>(
  actions: readonly T[],
  items: readonly {
    folderRenameTargetOccupied?: FolderRenameTargetOccupiedV1;
  }[],
): T[] {
  const roots = items.flatMap((item) => {
    const facts = item.folderRenameTargetOccupied;
    return facts ? [facts.fromPath, facts.toPath] : [];
  });
  if (roots.length === 0) return [...actions];
  return actions.filter((action) => {
    const paths = "fromPath" in action
      ? [action.fromPath, action.toPath]
      : action.type === "conflict"
        ? [action.path, action.relatedPath, ...(action.relatedPaths ?? [])]
        : [action.path];
    return !paths.some((path) => path !== undefined
      && roots.some((root) => isAtOrBelow(path, root)));
  });
}

function collapseCoveredMoves(items: readonly PlannedCandidate[]): PlannedCandidate[] {
  const kept: PlannedCandidate[] = [];
  for (const item of [...items].sort(compareMoveCoverage)) {
    if (
      (item.type === "move-local" || item.type === "move-remote")
      && item.sourcePath
      && item.targetPath
      && kept.some((parent) =>
        parent.type === item.type
        && Boolean(parent.sourcePath)
        && Boolean(parent.targetPath)
        && isDescendant(item.sourcePath!, parent.sourcePath!)
        && nfcPath(item.targetPath!) === nfcPath(
          translatePath(item.sourcePath!, parent.sourcePath!, parent.targetPath!),
        ))
    ) continue;
    kept.push(item);
  }
  return kept;
}

function countActions(items: readonly FolderPlanItemV2[]): FolderPlanCountsV2 {
  return {
    createLocal: items.filter((item) => item.type === "create-local").length,
    createRemote: items.filter((item) => item.type === "create-remote").length,
    moveLocal: items.filter((item) => item.type === "move-local").length,
    moveRemote: items.filter((item) => item.type === "move-remote").length,
    deleteLocal: items.filter((item) => item.type === "delete-local").length,
    deleteRemote: items.filter((item) => item.type === "delete-remote").length,
    conflicts: items.filter((item) => item.type === "conflict").length,
  };
}

function rejectedPlan(
  reason: NonNullable<FolderStatePlanV2["rejectionReason"]>,
): FolderStatePlanV2 {
  return {
    version: 1,
    status: "rejected",
    rejectionReason: reason,
    items: [],
    counts: {
      createLocal: 0,
      createRemote: 0,
      moveLocal: 0,
      moveRemote: 0,
      deleteLocal: 0,
      deleteRemote: 0,
      conflicts: 0,
    },
    reviewImpact: { actions: 0, files: 0, folders: 0, bytes: 0 },
    mutations: [],
  };
}

function localParentExists(
  path: string,
  localFoldersByIdentity: ReadonlyMap<string, string>,
): boolean {
  const parent = parentPath(path);
  return parent === "" || localFoldersByIdentity.has(identityPath(parent));
}

function remoteParentExists(
  path: string,
  remoteFoldersByIdentity: ReadonlyMap<string, { id: string; path: string }>,
): boolean {
  const parent = parentPath(path);
  return parent === "" || remoteFoldersByIdentity.has(identityPath(parent));
}

function suppressParentChainConflictsCoveredByPlannedCreates(
  candidates: PlannedCandidate[],
): void {
  const plannedRemoteCreates = new Set(
    candidates
      .filter((candidate) => candidate.type === "create-remote")
      .map((candidate) => identityPath(candidate.targetPath ?? candidate.path)),
  );
  const plannedLocalCreates = new Set(
    candidates
      .filter((candidate) => candidate.type === "create-local")
      .map((candidate) => identityPath(candidate.targetPath ?? candidate.path)),
  );
  if (plannedRemoteCreates.size === 0 && plannedLocalCreates.size === 0) return;
  for (let index = candidates.length - 1; index >= 0; index--) {
    const candidate = candidates[index];
    if (candidate.type !== "conflict"
      || candidate.reason !== "parent-chain-incomplete") continue;
    const covered = candidate.coverage.some((entry) => {
      const parent = parentPath(entry.root);
      if (!parent) return false;
      const planned = entry.side === "local"
        ? plannedRemoteCreates
        : plannedLocalCreates;
      return planned.has(identityPath(parent));
    });
    if (covered) candidates.splice(index, 1);
  }
}

/**
 * F68 (2026-12-18): one folder conflict already covers a local destination
 * subtree; conflicts and unanchored creates inside it are only consequences of
 * that decision, not additional decisions for the user. Showing them side by
 * side bogs the pending list down with indistinguishable exits — the derived
 * `parent-chain-incomplete` rows have no folder anchor at their own path, so
 * their stale-identity chip cannot even open a snapshot (`no-folder-anchor`).
 * Hiding them here is safe: after the covering conflict is resolved, the next
 * plan re-reads the same facts and emits the creates/conflicts it still needs.
 * Only a same-side (local) coverage root can cover another candidate; remote
 * coverage never hides a local decision.
 */
function suppressDerivedFolderDecisionsCoveredByHigherConflict(
  candidates: PlannedCandidate[],
): void {
  const conflicts = candidates.filter((candidate) => candidate.type === "conflict");
  if (conflicts.length === 0) return;
  const localRootsOf = (candidate: PlannedCandidate): string[] =>
    candidate.coverage
      .filter((entry) => entry.side === "local")
      .map((entry) => entry.root);
  // Only a *disputed destination* can cover other decisions. A conflict at
  // the very path it is about (e.g. unanchored-shared-folder, whose local
  // coverage equals its own path) still lets ordinary new children plan; the
  // canonical parent-chain gate stays the authority for those.
  const destinationRootsOf = (candidate: PlannedCandidate): string[] => {
    const occupied = candidate.folderRenameTargetOccupied;
    if (occupied) return [occupied.toPath];
    return localRootsOf(candidate).filter((root) =>
      !isAtOrBelow(root, candidate.path));
  };
  const destinationRoots = conflicts.flatMap(destinationRootsOf);
  if (destinationRoots.length === 0) return;
  for (let index = candidates.length - 1; index >= 0; index--) {
    const candidate = candidates[index];
    if (candidate.type === "create-remote" || candidate.type === "create-local") {
      const path = candidate.targetPath ?? candidate.path;
      if (destinationRoots.some((root) => isAtOrBelow(path, root))) {
        candidates.splice(index, 1);
      }
      continue;
    }
    if (candidate.type !== "conflict"
      || candidate.reason !== "parent-chain-incomplete") continue;
    const roots = localRootsOf(candidate);
    if (roots.length === 0) continue;
    const covered = conflicts.some((other) => {
      if (other === candidate) return false;
      const otherRoots = destinationRootsOf(other);
      return otherRoots.some((root) =>
        roots.every((path) => isAtOrBelow(path, root))
        && roots.some((path) => nfcPath(path) !== nfcPath(root)));
    });
    if (covered) candidates.splice(index, 1);
  }
}

function plannedParentMoveExists(
  type: "move-local" | "move-remote",
  path: string,
  candidates: readonly PlannedCandidate[],
): boolean {
  const parent = parentPath(path);
  return parent !== "" && candidates.some(
    (candidate) => candidate.type === type
      && candidate.targetPath !== undefined
      && identityPath(candidate.targetPath) === identityPath(parent),
  );
}

function sameStringSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every((value) => right.has(value));
}

function compareMoveCoverage(left: PlannedCandidate, right: PlannedCandidate): number {
  return pathDepth(left.sourcePath ?? left.path) - pathDepth(right.sourcePath ?? right.path)
    || comparePlanCandidate(left, right);
}

function comparePlanCandidate(left: FolderPlanItemV2, right: FolderPlanItemV2): number {
  return left.path.localeCompare(right.path) || left.type.localeCompare(right.type);
}

function parentPath(path: string): string {
  const index = path.lastIndexOf("/");
  return index < 0 ? "" : path.slice(0, index);
}

/** Obsidian's fixed vault trash directory (".trash") at any depth.
 *  The scanner hard-excludes it with the same case-sensitive prefix rule, so a
 *  path inside it can never be a sync target: moving a folder there is the
 *  standard delete gesture (the trash move is just a rename at the event
 *  layer), which the file layer already mirrors as a remote deletion. */
function isVaultTrashDestinationPath(path: string): boolean {
  return path === ".trash" || path.startsWith(".trash/");
}

function relativePath(path: string, root: string): string {
  return path.slice(root.length + 1);
}

function translatePath(path: string, fromRoot: string, toRoot: string): string {
  return `${toRoot}/${relativePath(path, fromRoot)}`;
}

function isDescendant(path: string, root: string): boolean {
  return nfcPath(path).startsWith(`${nfcPath(root)}/`);
}

function isAtOrBelow(path: string, root: string): boolean {
  return nfcPath(path) === nfcPath(root) || isDescendant(path, root);
}

function pathDepth(path: string): number {
  return path.split("/").length;
}

function nfcPath(path: string): string {
  return path.normalize("NFC");
}

function sortRecord<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(
    Object.entries(record).sort(([left], [right]) => left.localeCompare(right)),
  );
}
