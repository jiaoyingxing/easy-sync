/**
 * Canonical V2 file/folder action candidate.
 *
 * This module owns the pure composition boundary introduced by V2-11. It
 * derives file facts from the committed envelope, plans folder topology and
 * identity moves from the same envelope revision, and returns one new action
 * array. It performs no Vault, Graph, state, review, or mutation I/O.
 */

import {
  applyLocalFileNameLimitToPlanItems,
  applySelfSyncBundleResolutionV2,
  generateFileDecisionPlanStepsV2,
  type SelfSyncBundleResolutionV2,
} from "./file-decision-planner-v2";
import { describeError, isObsidianManagedConfigPath, normalizeVaultPathKey } from "../obsidian-compat";
import type { RemoteNamingPolicy } from "./provider-naming-policy";
import {
  planFolderStateFromViewStepsV2,
  planFolderStateFromViewV2,
  toDeferredFolderPlanItem,
  withoutIdentityActionsInsideOccupiedRenameRoots,
  type FolderStatePlanV2,
} from "./folder-state-v2";
import {
  runPlanningStepsAsync,
  runPlanningStepsSync,
  type PlanningYieldHost,
  type PlanningYieldPoint,
} from "./planning-yield-steps";
import {
  applyAutomaticHandlingPolicy,
  type AutomaticHandlingPolicy,
} from "./automatic-handling-policy";
import { PLAN_REASON, type PlanReason } from "./plan-reason";
import {
  applyOneWayLocalDeletedPullBackPlan,
  applyOneWayLocalOnlyCopyPlan,
  DEFAULT_SYNC_DIRECTION,
  forceRemoteFolderDeleteFollow,
  isExcludedFromOneWaySyncPath,
  suppressOutboundUserContentActions,
  type SyncDirection,
} from "./sync-direction";
import {
  contentDifferenceReceiptMatches,
  createContentDifferenceReceipt,
  resolveContentEquality,
  type ContentEqualityProof,
} from "./content-equality";
import {
  attachBaseAncestorHashesV2,
  upsertBaseStateEnvelopeV2,
} from "./file-state-controller-v2";
import {
  crossPathIdentityConflictItemV2,
  identityMovePendingItem,
  planIdentityRenamesFromStateV2, resolveCloudOnlyPathsForPlanningV2, withoutStaleAnchorBaseEntriesV2,
  settleIdentityMoveVerificationV2,
  type IdentityMoveVerificationV2,
  type IdentityRenameActionV2,
} from "./identity-rename-v2";
import {
  validateEnvelope,
  type SyncStateEnvelopeV2,
} from "./state-envelope-v2";
import { isEasySyncInternalPath } from "./local-scanner";
import {
  isAnchoredDescendantV2,
  projectRemoteNodesV2,
  translateAnchoredPathV2,
  type RemoteNodeV2,
} from "./remote-index-v2";
import {
  canonicalPlannerStateFromEnvelopeAsyncV2,
  canonicalPlannerStateFromEnvelopeV2,
  type CanonicalPlannerStateV2,
} from "./canonical-planner-state-v2";
import {
  applyLocalDeleteDecisions,
  type LocalDeleteDecisionAppliedPath,
  type LocalDeleteDecisionDiagnostic,
  type LocalDeleteDecisionScopeV1,
  type LocalDeleteDecisionV1,
} from "./local-delete-decision";
import {
  CHANGE_THRESHOLD_RATIO,
  SyncActionType,
  sameSyncScope,
  type BaseFileEntry,
  type CanonicalPlanIdentityV2,
  type CanonicalPlanReviewV2,
  type ContentComparisonReceiptV1,
  type ContentVersionToken,
  type ExternalItemId,
  type FolderRenameTargetOccupiedV1,
  type LocalFileEntry,
  type LocalFolderEntry,
  type LocalFolderMoveHintV1,
  type LocalFolderDeleteHintV1,
  type PathIdentityFolderMoveMemberV1,
  type RemoteFileEntry,
  type StrongContentFingerprint,
  type SyncPlanItem,
  type SyncScope,
  type VersionToken,
  type WeakContentFingerprint,
} from "./types";
import {
  folderMovePacingBlockedRoots,
  materializePathIdentityFolderMoveMembers,
  resolveFolderMovePlanNotBefore,
  selectFolderMoveSnapshotIdentityActions,
  type PathIdentityFolderMoveSnapshotScope,
} from "./pending-path-identity-folder-moves";

const MAX_UNANCHORED_DESCENDANT_EVIDENCE = 10;

interface CanonicalPlanFactsV2 {
  envelope: SyncStateEnvelopeV2;
  localFiles: readonly LocalFileEntry[];
  localFolders: readonly LocalFolderEntry[];
  localFolderScanComplete: boolean;
  skippedLarge: readonly string[];
  /**
   * Paths whose bytes are deliberately absent on this device (the user
   * released them; the cloud copy is what remains). Optional: absent keeps
   * every existing caller and fixture byte-identical.
   */
  cloudOnlyPaths?: readonly string[];
  /** Remote ids of the same records, for stable-identity rename planning. */
  cloudOnlyRemoteIds?: readonly string[];
  /** Device large-file exclusion threshold in bytes; absent disables the download gate. */
  maxFileSizeBytes?: number;
  /** Hard single-upload limit for a provider without resumable upload
   *  (WebDAV); providers with upload sessions pass undefined. */
  providerUploadLimitBytes?: number;
  /** 远端命名策略；缺省为 OneDrive 历史口径。 */
  namingPolicy?: RemoteNamingPolicy;
  localFileNameLimitBytes?: number; // 本机文件名每段 UTF-8 字节上限；缺省不启用本地名称预检。
  /** Installed EasySync plugin folder (`manifest.dir`); exempt from the size gate. */
  ownPluginDir?: string;
  localMoveHints?: readonly LocalFolderMoveHintV1[];
  localFolderDeleteHints?: readonly LocalFolderDeleteHintV1[];
  localFileMoveHints?: readonly LocalFolderMoveHintV1[];
  /** Ledger-proven cross-device remote identity relocations. */
  remoteIdentityMoves?: ReadonlyMap<string, { remoteId: string; path: string }>;
  includeFilePath?: (path: string) => boolean;
  includeFolderPath?: (path: string) => boolean;
  preserveFolderPath?: (path: string) => boolean;
  configDir: string;
  automaticDeleteLocalFiles: boolean;
  /**
   * Whether this provider's identity facts may be trusted for automatic deletion
   * (W2b-2). Absent means yes: OneDrive keeps its historical behaviour and every
   * call without this field is byte-identical to before.
   */
  identityConfirmed?: boolean;
  /** Committed sync direction of this round. Absent means two-way. */
  syncDirection?: SyncDirection;
  /**
   * Path-identity providers (WebDAV) cannot move a collection server-side, so
   * a pure local folder rename is decomposed into target folder creates plus
   * one file-level remote move per descendant. Absent keeps every
   * stable-identity caller and every legacy fixture byte-identical.
   */
  pathIdentityFolderMoveDecomposition?: {
    maxBatchFiles: number;
    now?: number;
    /** Folder renames this device started in an earlier round. */
    pending: readonly CanonicalFolderMoveDecompositionV2[];
  };
  /**
   * Stable-id providers execute a one-sided case-only folder rename as the
   * ordinary single folder move (move-remote / move-local). Absent keeps the
   * committed fail-closed conflict for every legacy caller and for path-identity
   * providers, which cannot move a collection.
   */
  allowCaseOnlyFolderRename?: boolean;
  /**
   * Two-way plans outside a scope-expansion round may hand a dead-anchor /
   * live-same-path shadow pair with no descendant file anchors to the existing
   * shared-folder review. Absent keeps the ordinary delete/create reading for
   * one-way and legacy callers.
   */
  allowSamePathSharedFolderReview?: boolean;
  /** Stable-id providers may fold empty remote directory descendants into a locally deleted folder's delete. */
  allowEmptyDescendantFolderDelete?: boolean;
}

/** One path-identity folder rename that is executed file by file. */
interface CanonicalFolderMoveDecompositionV2 {
  sourcePath: string;
  targetPath: string;
  /**
   * Initial members frozen by the first accepted plan. Absent keeps legacy
   * callers and pending records on their old continuation behaviour.
   */
  members?: readonly PathIdentityFolderMoveMemberV1[];
  remainingMemberCount?: number;
  notBefore?: number | null;
}

interface CanonicalPlanViewFactsV2
  extends Omit<CanonicalPlanFactsV2, "envelope"> {
  state: CanonicalPlannerStateV2;
}

interface CanonicalActionCompositionFactsV2
  extends Omit<CanonicalPlanViewFactsV2, "skippedLarge"> {
  fileItems: readonly SyncPlanItem[];
  lastTotalFiles: number;
  /**
   * Remote file facts the candidate builder already projected from the same
   * `state` and include predicate. Passing them lets composition reuse the
   * projection instead of walking the whole remote index a second time
   * (knife 1c, 2026-12-11).
   */
  remoteFileEntries?: readonly RemoteFileEntry[];
}

type CanonicalPlanRejectionReasonV2 =
  NonNullable<FolderStatePlanV2["rejectionReason"]>;

export interface CanonicalPlanCandidateV2 {
  version: 2;
  status: "planned" | "rejected";
  rejectionReason?: CanonicalPlanRejectionReasonV2;
  scope: SyncScope;
  sourceCommitSeq: number;
  items: SyncPlanItem[];
  lastTotalFiles: number;
  folderPlan: FolderStatePlanV2;
  /** Same-path remote identity replacements owned by V2 finalization. */
  identityReplacements: CanonicalIdentityReplacementV2[];
  /** Same-ID remote path changes that need one strict content read before a
   *  public local-move action may enter the executable plan. */
  identityMoveVerifications: CanonicalIdentityMoveVerificationV2[];
  /**
   * Non-executable exact-content candidates below leaf shared folders whose
   * identities are not anchored yet. These candidates may establish common
   * file state only; they never enter the canonical action array.
   */
  unanchoredDescendantEvidence: SyncPlanItem[];
  /**
   * Path-identity folder renames decomposed into file moves. The executor
   * writes one durable pending record per entry before the creates run, and
   * rebinds the folder anchors only after the source subtree holds no file
   * identity any more.
   */
  folderMoveDecompositions: CanonicalFolderMoveDecompositionV2[];
}

interface CanonicalIdentityReplacementV2 {
  anchorId: string;
  previousRemoteId: string;
  remoteId: string;
  path: string;
  local?: LocalFileEntry;
  remote: RemoteFileEntry;
  base: BaseFileEntry;
}

type CanonicalIdentityMoveVerificationV2 = IdentityMoveVerificationV2;

interface PendingContentComparisonV2 {
  path: string;
  contentComparison?: ContentComparisonReceiptV1;
}

interface ContentVerificationResultV2 {
  path: string;
  outcome: "equal" | "different" | "failed";
  proof?: ContentEqualityProof;
  downloaded: boolean;
  error?: string;
}

interface CanonicalContentVerificationV2 {
  candidates: number;
  cachedEvidence: number;
  downloads: number;
  skippedDownloads: number;
  results: ContentVerificationResultV2[];
}

export interface FinalizedCanonicalPlanV2 extends CanonicalPlanCandidateV2 {
  baseUpserts: BaseFileEntry[];
  contentVerification: CanonicalContentVerificationV2;
  requiresThresholdConfirmation: boolean;
}

interface LocalDeleteDecisionReportV2 {
  nextDecisions: LocalDeleteDecisionV1[];
  pruned: LocalDeleteDecisionDiagnostic[];
  rejected: LocalDeleteDecisionDiagnostic[];
  changed: boolean;
}

interface SealedCanonicalPlanV2 extends FinalizedCanonicalPlanV2 {
  canonicalIdentity: CanonicalPlanIdentityV2;
  canonicalReview: CanonicalPlanReviewV2;
  /** Identity of the plan before local-delete decisions converted rows. */
  preDecisionIdentity?: CanonicalPlanIdentityV2;
  preDecisionRequiresThresholdConfirmation?: boolean;
  appliedLocalDeleteDecisions?: LocalDeleteDecisionAppliedPath[];
  localDeleteDecisionReport?: LocalDeleteDecisionReportV2;
}

export interface FinalizeCanonicalPlanInputV2 {
  candidate: CanonicalPlanCandidateV2;
  envelope: SyncStateEnvelopeV2;
  vaultName: string;
  accountId: string;
  configDir: string;
  automaticHandlingPolicy: Readonly<AutomaticHandlingPolicy>;
  /**
   * Committed sync direction. Absent means two-way, which keeps every existing
   * caller and fixture on today's exact output. In one-way mode cloud-bound
   * user-content actions are dropped here (before decision tokens and the
   * review impact count) and the remote delete follow is forced on.
   */
  syncDirection?: SyncDirection;
  baselineReconstructionIncomplete: boolean;
  /**
   * Whether this provider's identity facts may be trusted for automatic deletion
   * (W2b-2). Absent means yes — OneDrive and every legacy caller keep today's
   * exact output. The executor passes `providerConfirmsIdentity()`.
   */
  identityConfirmed?: boolean;
  /**
   * Path-identity providers (WebDAV) keep one-way cloud deletions as
   * confirmation rows instead of force-following them (2026-11-28). A remote
   * rename looks like delete + create here, so an automatic follow could
   * delete the local file when the new path never arrives. Absent keeps every
   * existing caller (OneDrive one-way) byte-identical.
   */
  pathIdentityRemoteDeletesNeedConfirmation?: boolean;
  pendingContentComparisons?: readonly PendingContentComparisonV2[];
  verifiedRemoteContentHashesById?: ReadonlyMap<string, string>;
  resolveLineEndingEquivalentPaths?: (items: readonly SyncPlanItem[]) => Promise<ReadonlySet<string>>; // 单向：仅换行差异免留副本
  /**
   * Optional planner-time ordering for EasySync self-sync bundle conflicts.
   * The executor supplies local/remote manifest versions and (for equal
   * versions) the build stamps from main.js. Runs before content verification
   * and decision-token binding; throwing or returning null keeps the ordinary
   * conflict rows.
   */
  resolveSelfSyncBundleConflict?: (
    items: ReadonlyArray<SyncPlanItem>,
  ) => Promise<SelfSyncBundleResolutionV2 | null>;
  resolveRemoteContentHash: (
    item: Readonly<SyncPlanItem>,
    progress: { current: number; total: number },
  ) => Promise<string>;
  /** Knife-1 (2026-09-08, carrier `20260908-1331`): optional
   *  planner-stage downloadUrl refresh for the *exact* budgeted verification
   *  download set (conflict-candidate downloads below). The planner invokes it
   *  at most once per candidate set before downloading (the both-sides set
   *  and the remote-only set each get one call); implementations
   *  fill `item.remote.downloadUrl` on the planner-owned clones (safe: the
   *  planner clones every candidate) only when returned metadata matched the
   *  planned remote id + eTag (mirror of the Step-3b universal-refresh
   *  contract). Fail-open: absent, throwing, or unfilled items keep the
   *  per-file waterfall refresh exactly as before — no behavior weakening. */
  refreshVerificationDownloadUrls?: (
    items: ReadonlyArray<SyncPlanItem>,
  ) => Promise<void>;
  /** Knife-2 (2026-09-08, carrier `20260908-1331`): optional
   *  bounded read-only window for plan-time content-verification downloads.
   *  When provided, the conflict-candidate downloads below run in windows of
   *  at most `maxFiles` files and `maxBytes` total bytes (a candidate larger
   *  than the byte budget downloads alone), while per-item decisions, budget
   *  accounting and receipts stay serial in the original loop order. Absent =
   *  strictly serial verification downloads (today's behavior). */
  verificationDownloadWindow?: {
    maxFiles: number;
    maxBytes: number;
  };
}

interface SealCanonicalPlanInputV2 {
  finalized: FinalizedCanonicalPlanV2;
  sourceEnvelope: SyncStateEnvelopeV2;
  committedEnvelope: SyncStateEnvelopeV2;
  /** Exact local ancestor hashes attached by the state-controller commit. */
  ancestorHashesByPath?: Readonly<Record<string, string>>;
  /** Public-1.1.3 content verification may refine the first in-memory
   * migration candidate before any V2 envelope has been published. */
  unpublishedMigrationCandidate?: boolean;
  /** Device-local one-shot authorizations, read by the executor and passed in
   *  as a pure input. Absent keeps every existing caller on today's output. */
  localDeleteDecisions?: readonly LocalDeleteDecisionV1[];
  /** Paths present in the raw local scan. Absent means "unknown": no
   *  already-consumed decision path may be pruned. */
  localPathsPresent?: ReadonlySet<string>;
  /** Folder paths present in the raw local scan. Absent means "unknown": no
   *  folder decision path may be pruned. */
  localFolderPathsPresent?: ReadonlySet<string>;
  /** Bound scope for folder decision facts; absent keeps folder records
   *  unconsumed (file records carry their own token). */
  decisionScope?: LocalDeleteDecisionScopeV1;
}
/**
 * Build the complete action candidate directly from canonical V2 state.
 *
 * No path-keyed V1 base/remote projection is accepted from the caller:
 * remote entries and common ancestors are derived from RemoteIndexV2 and
 * anchors in the same committed envelope revision.
 */
export function buildCanonicalPlanCandidateV2(
  input: CanonicalPlanFactsV2,
): CanonicalPlanCandidateV2 {
  return buildCanonicalPlanCandidateFromStateV2({
    ...input,
    state: canonicalPlannerStateFromEnvelopeV2(input.envelope),
  });
}

export function buildCanonicalPlanCandidateFromStateV2(
  input: CanonicalPlanViewFactsV2,
): CanonicalPlanCandidateV2 {
  return runPlanningStepsSync(
    buildCanonicalPlanCandidateFromStateStepsV2(input),
  );
}

export async function buildCanonicalPlanCandidateAsyncV2(
  input: CanonicalPlanFactsV2,
  yieldHost: PlanningYieldHost,
): Promise<CanonicalPlanCandidateV2> {
  const state = await canonicalPlannerStateFromEnvelopeAsyncV2(
    input.envelope,
    yieldHost,
  );
  return buildCanonicalPlanCandidateFromStateAsyncV2(
    { ...input, state },
    yieldHost,
  );
}

export async function buildCanonicalPlanCandidateFromStateAsyncV2(
  input: CanonicalPlanViewFactsV2,
  yieldHost: PlanningYieldHost,
): Promise<CanonicalPlanCandidateV2> {
  return runPlanningStepsAsync(
    buildCanonicalPlanCandidateFromStateStepsV2(input),
    yieldHost,
  );
}

const PLAN_INPUT_FILTER_CHUNK_SIZE = 512;

function* buildCanonicalPlanCandidateFromStateStepsV2(
  input: CanonicalPlanViewFactsV2,
): Generator<PlanningYieldPoint, CanonicalPlanCandidateV2, void> {
  const includeFilePath = input.includeFilePath ?? (() => true);
  const releasedPlanning = resolveCloudOnlyPathsForPlanningV2(input);
  const localFiles: LocalFileEntry[] = [];
  let processed = 0;
  for (const entry of input.localFiles) {
    if (includeFilePath(entry.path)) localFiles.push(entry);
    processed += 1;
    if (processed % PLAN_INPUT_FILTER_CHUNK_SIZE === 0) yield "chunk";
  }
  yield "stage";
  const skippedLarge: string[] = [];
  processed = 0;
  for (const path of input.skippedLarge) {
    if (includeFilePath(path)) skippedLarge.push(path);
    processed += 1;
    if (processed % PLAN_INPUT_FILTER_CHUNK_SIZE === 0) yield "chunk";
  }
  let cloudOnlyPaths: string[] | undefined;
  if (releasedPlanning.paths !== undefined) {
    cloudOnlyPaths = [];
    processed = 0;
    for (const path of releasedPlanning.paths) {
      if (includeFilePath(path)) cloudOnlyPaths.push(path);
      processed += 1;
      if (processed % PLAN_INPUT_FILTER_CHUNK_SIZE === 0) yield "chunk";
    }
  }
  yield "stage";
  const fileFacts = yield* projectCanonicalFileFactsFromStateStepsV2(
    input.state,
    includeFilePath,
  );
  yield "stage";
  const filePlan = yield* generateFileDecisionPlanStepsV2({
    localEntries: localFiles,
    remoteEntries: fileFacts.remoteEntries,
    baseEntries: withoutStaleAnchorBaseEntriesV2(
      fileFacts.baseEntries,
      releasedPlanning.staleAnchorPaths,
    ),
    skippedLarge,
    cloudOnlyPaths,
    configDir: input.configDir,
    maxFileSizeBytes: input.maxFileSizeBytes,
    providerUploadLimitBytes: input.providerUploadLimitBytes,
    namingPolicy: input.namingPolicy,
    ownPluginDir: input.ownPluginDir,
  });
  yield "stage";
  return yield* composeCanonicalActionsStepsV2({
    ...input,
    cloudOnlyPaths: releasedPlanning.paths,
    cloudOnlyRemoteIds: releasedPlanning.remoteIds,
    localFiles,
    fileItems: filePlan.items,
    lastTotalFiles: filePlan.lastTotalFiles,
    remoteFileEntries: fileFacts.remoteEntries,
  });
}

interface CanonicalCarriedFolderMovesInputV2 {
  folderPlan: ReturnType<typeof planFolderStateFromViewV2>;
  state: CanonicalActionCompositionFactsV2["state"];
}

interface CanonicalCarriedFolderMovesV2 {
  carriedFolderMoves: Array<{ sourcePath: string; targetPath: string }>;
  projectedFolderIdentities: Array<{ path: string; remoteId: string }>;
}

/**
 * Collect the folder moves this plan already carries (source→target) and, for
 * every `move-remote`, the projected folder identities that move implies.
 * Extracted verbatim from `composeCanonicalActionsStepsV2`（2026-10-16 第二期类内分解，
 * 逐 token 等价）。
 */
function collectCarriedFolderMovesV2({
  folderPlan,
  state,
}: CanonicalCarriedFolderMovesInputV2): CanonicalCarriedFolderMovesV2 {
  const carriedFolderMoves: Array<{
    sourcePath: string;
    targetPath: string;
  }> = [];
  const projectedFolderIdentities: Array<{
    path: string;
    remoteId: string;
  }> = [];
  for (const item of folderPlan.items) {
    if (
      (item.type === "move-remote" || item.type === "move-local")
      && item.sourcePath
      && item.targetPath
      && item.remoteId
    ) {
      carriedFolderMoves.push({
        sourcePath: item.sourcePath,
        targetPath: item.targetPath,
      });
      if (item.type === "move-remote") {
        projectedFolderIdentities.push(
          ...projectFolderIdentitiesForMove(
            state,
            item.sourcePath,
            item.targetPath,
          ),
        );
      }
    }
  }

  return { carriedFolderMoves, projectedFolderIdentities };
}

interface PathIdentityFolderMoveDecompositionArgsV2 {
  state: CanonicalPlannerStateV2;
  folderPlan: FolderStatePlanV2;
  localFiles: readonly LocalFileEntry[];
  localFolders: readonly LocalFolderEntry[];
  includeFilePath: (path: string) => boolean;
  preserveFolderPath: (path: string) => boolean;
  configDir: string;
  pending: readonly CanonicalFolderMoveDecompositionV2[];
  blockedRoots: ReadonlySet<string>;
}

interface PathIdentityFolderMoveDecompositionResultV2 {
  folderPlan: FolderStatePlanV2;
  decompositions: CanonicalFolderMoveDecompositionV2[];
  plannedFolderCreates: Array<{ path: string; remoteId: string }>;
}

interface AcceptedFolderMoveDecompositionV2 {
  sourcePath: string;
  targetPath: string;
  pending: boolean;
  members?: readonly PathIdentityFolderMoveMemberV1[];
}

/**
 * Turn path-identity folder renames into the action set the provider can
 * actually execute: create the target collections, move every descendant file
 * through the ordinary `RenameRemote` path, and leave the source shells to the
 * executor's post-move settlement. A collection MOVE is forbidden on the
 * servers this path serves (Nutstore answers 403 OperationNotAllowed), so
 * there is no O(1) alternative to decompose.
 *
 * Only a pure subtree is accepted: every descendant file must still be the
 * exact bytes the anchor recorded at the mechanically translated destination,
 * and no unrelated folder action may intersect either root. A single
 * destination collision keeps that file for the ordinary conflict exit while
 * the rest still move; anything structural (content edit, local delete, extra
 * local file, remote change) keeps the whole folder on today's deferred path.
 *
 * Pending entries are continuations: their subtree may already be partial, so
 * the purity gate does not apply; every accepted plan freezes the complete
 * member snapshot (`[]` for an empty folder) and a later batch bounds moves.
 */
function planPathIdentityFolderMoveDecompositionsV2({
  state,
  folderPlan,
  localFiles,
  localFolders,
  includeFilePath,
  preserveFolderPath,
  configDir,
  pending,
  blockedRoots,
}: PathIdentityFolderMoveDecompositionArgsV2): PathIdentityFolderMoveDecompositionResultV2 {
  const unchanged: PathIdentityFolderMoveDecompositionResultV2 = {
    folderPlan,
    decompositions: [],
    plannedFolderCreates: [],
  };
  if (state.folderAnchors === null || state.remoteIndex.complete !== true) {
    return unchanged;
  }
  const localFolderKeys = new Set(
    localFolders.map((folder) => normalizeRemotePathKey(folder.path)),
  );
  const localFileByKey = new Map(
    localFiles.map((entry) => [normalizeRemotePathKey(entry.path), entry]),
  );
  const folderAnchorPaths = state.folderAnchors.map((anchor) => anchor.lastPath);
  const folderAnchorKeys = new Set(folderAnchorPaths.map(normalizeRemotePathKey));
  const remoteFolderKeys = new Set<string>();
  const remoteFileKeys = new Set<string>();
  for (const node of state.remoteNodes) {
    const path = state.remotePathById.get(node.id);
    if (!path) continue;
    (node.kind === "folder" ? remoteFolderKeys : remoteFileKeys)
      .add(normalizeRemotePathKey(path));
  }
  const fileAnchorsBelow = (root: string) =>
    state.fileAnchors.filter((anchor) =>
      isNfcAtOrBelowV2(anchor.lastPath, root));
  const folderAnchorsBelow = (root: string) =>
    folderAnchorPaths.filter((path) => isNfcAtOrBelowV2(path, root));
  const pathOrAncestorProtected = (path: string): boolean => {
    let current = path;
    while (current !== "") {
      if (
        preserveFolderPath(current)
        || isProtectedFolderDeletePath(current, configDir)
      ) return true;
      current = parentFolderPath(current);
    }
    return false;
  };
  /**
   * A rename that touches a preserved folder (out of scope, isolated recovery,
   * community-plugin policy, or the protected config subtree) must stay on the
   * folder layer's deferral: the decomposition only reuses ordinary file
   * moves, it does not carry those preservation semantics.
   */
  const folderSubtreeProtected = (
    sourcePath: string,
    targetPath: string,
  ): boolean =>
    folderAnchorsBelow(sourcePath).some(pathOrAncestorProtected)
    || pathOrAncestorProtected(targetPath);
  /**
   * Every ancestor of the destination must already be a collection, or be a
   * local folder this same plan may create. A remote file on the chain is a
   * type conflict the ordinary folder layer must report.
   */
  const ancestorChainUsable = (path: string): boolean => {
    let parent = parentFolderPath(path);
    while (parent !== "") {
      const key = normalizeRemotePathKey(parent);
      if (remoteFileKeys.has(key)) return false;
      if (!remoteFolderKeys.has(key) && !localFolderKeys.has(key)) return false;
      parent = parentFolderPath(parent);
    }
    return true;
  };
  const translate = (
    candidate: AcceptedFolderMoveDecompositionV2,
    path: string,
  ): string =>
    translateAnchoredPathV2(path, candidate.sourcePath, candidate.targetPath);
  const sameTranslationItem = (
    item: FolderStatePlanV2["items"][number],
    candidate: AcceptedFolderMoveDecompositionV2,
  ): boolean =>
    item.type === "move-remote"
    && Boolean(item.sourcePath)
    && Boolean(item.targetPath)
    && isNfcAtOrBelowV2(item.sourcePath!, candidate.sourcePath)
    && normalizeRemotePathKey(translate(candidate, item.sourcePath!))
      === normalizeRemotePathKey(item.targetPath!);
  const intersectsRoots = (
    item: FolderStatePlanV2["items"][number],
    candidate: AcceptedFolderMoveDecompositionV2,
  ): boolean =>
    [item.path, item.sourcePath, item.targetPath]
      .filter((path): path is string => Boolean(path))
      .some((path) =>
        isNfcAtOrBelowV2(path, candidate.sourcePath)
        || isNfcAtOrBelowV2(path, candidate.targetPath));

  const accepted = new Map<string, AcceptedFolderMoveDecompositionV2>();
  const consumedItemIndexes = new Set<number>();
  const planItems = folderPlan.items;

  for (let index = 0; index < planItems.length; index++) {
    const item = planItems[index];
    if (
      item.type !== "move-remote"
      || !item.remoteId
      || !item.sourcePath
      || !item.targetPath
    ) continue;
    const candidate: AcceptedFolderMoveDecompositionV2 = {
      sourcePath: item.sourcePath,
      targetPath: item.targetPath,
      pending: false,
    };
    const targetKey = normalizeRemotePathKey(candidate.targetPath);
    if (
      isNfcAtOrBelowV2(candidate.targetPath, candidate.sourcePath)
      || isNfcAtOrBelowV2(candidate.sourcePath, candidate.targetPath)
      || !localFolderKeys.has(targetKey)
      || !folderAnchorKeys.has(normalizeRemotePathKey(candidate.sourcePath))
      || remoteFolderKeys.has(targetKey)
      || [...remoteFileKeys].some((key) =>
        key === targetKey || key.startsWith(`${targetKey}/`))
      || !ancestorChainUsable(candidate.targetPath)
      || folderSubtreeProtected(candidate.sourcePath, candidate.targetPath)
    ) continue;
    const anchors = fileAnchorsBelow(candidate.sourcePath);
    const translatedAnchorKeys = new Set(
      anchors.map((anchor) =>
        normalizeRemotePathKey(translate(candidate, anchor.lastPath))),
    );
    let pure = true;
    for (const anchor of anchors) {
      const remote = anchor.remoteId
        ? state.remoteNodeById.get(anchor.remoteId)
        : undefined;
      if (
        !anchor.remoteId
        || !includeFilePath(anchor.lastPath)
        || remote?.kind !== "file"
        || !remoteStillMatchesAnchorV2(remote, anchor)
      ) {
        pure = false;
        break;
      }
      const local = localFileByKey.get(
        normalizeRemotePathKey(translate(candidate, anchor.lastPath)),
      );
      if (
        !local
        || local.size !== anchor.size
        || local.hash.toLowerCase() !== anchor.contentHash.toLowerCase()
      ) {
        pure = false;
        break;
      }
    }
    if (pure) {
      // The destination subtree may not carry a local file the anchors do not
      // account for: that is new content, not a rename.
      for (const [key, entry] of localFileByKey) {
        if (
          isAtOrBelowPath(entry.path, candidate.targetPath)
          && !translatedAnchorKeys.has(key)
        ) {
          pure = false;
          break;
        }
      }
    }
    if (!pure) continue;
    for (let other = 0; other < planItems.length; other++) {
      if (other === index || sameTranslationItem(planItems[other], candidate)) {
        continue;
      }
      if (intersectsRoots(planItems[other], candidate)) {
        pure = false;
        break;
      }
    }
    if (!pure) continue;
    const members = materializePathIdentityFolderMoveMembers(
      anchors,
      candidate.sourcePath,
      candidate.targetPath,
    );
    accepted.set(candidate.sourcePath, { ...candidate, members });
    consumedItemIndexes.add(index);
  }

  for (const entry of pending) {
    if (accepted.has(entry.sourcePath)) continue;
    const candidate: AcceptedFolderMoveDecompositionV2 = {
      sourcePath: entry.sourcePath,
      targetPath: entry.targetPath,
      pending: true,
    };
    if (
      isNfcAtOrBelowV2(candidate.targetPath, candidate.sourcePath)
      || isNfcAtOrBelowV2(candidate.sourcePath, candidate.targetPath)
      || !localFolderKeys.has(normalizeRemotePathKey(candidate.targetPath))
      || !folderAnchorKeys.has(normalizeRemotePathKey(candidate.sourcePath))
      || remoteFileKeys.has(normalizeRemotePathKey(candidate.targetPath))
      || !ancestorChainUsable(candidate.targetPath)
      || folderSubtreeProtected(candidate.sourcePath, candidate.targetPath)
    ) continue;
    const targetKey = normalizeRemotePathKey(candidate.targetPath);
    if (
      remoteFolderKeys.has(targetKey)
      && !folderAnchorsBelow(candidate.targetPath).some((path) =>
        normalizeRemotePathKey(path) === targetKey)
    ) {
      // The target collection exists but carries no identity this device
      // established; the ordinary folder plan must report the collision.
      continue;
    }
    const members = entry.members !== undefined
      ? entry.members
      : materializePathIdentityFolderMoveMembers(
          fileAnchorsBelow(candidate.sourcePath),
          candidate.sourcePath,
          candidate.targetPath,
        );
    accepted.set(candidate.sourcePath, { ...candidate, members });
  }

  if (accepted.size === 0) return unchanged;

  // Every target collection the renamed subtree needs, with the byte-exact
  // local spelling, plus missing ancestors of the target root.
  const createPathByKey = new Map<string, string>();
  const addCreatePath = (path: string): void => {
    const key = normalizeRemotePathKey(path);
    if (remoteFolderKeys.has(key) || createPathByKey.has(key)) return;
    createPathByKey.set(key, path);
  };
  for (const candidate of accepted.values()) {
    if (blockedRoots.has(candidate.sourcePath)) continue;
    for (const path of folderAnchorsBelow(candidate.sourcePath)) {
      addCreatePath(translate(candidate, path));
    }
    let ancestor = parentFolderPath(candidate.targetPath);
    while (ancestor !== "") {
      addCreatePath(ancestor);
      ancestor = parentFolderPath(ancestor);
    }
  }

  const keptItems: FolderStatePlanV2["items"] = [];
  for (let index = 0; index < planItems.length; index++) {
    const item = planItems[index];
    let drop = consumedItemIndexes.has(index);
    if (!drop) {
      for (const candidate of accepted.values()) {
        if (sameTranslationItem(item, candidate)) {
          drop = true;
        } else if (candidate.pending) {
          const paths = [item.path, item.sourcePath, item.targetPath]
            .filter((path): path is string => Boolean(path));
          if (
            (item.type === "move-remote"
              || item.type === "move-local"
              || item.type === "delete-remote"
              || item.type === "delete-local"
              || item.type === "conflict")
            && paths.some((path) =>
              isNfcAtOrBelowV2(path, candidate.sourcePath)
              || isNfcAtOrBelowV2(path, candidate.targetPath))
          ) {
            drop = true;
          }
          if (
            item.type === "create-local"
            && paths.some((path) =>
              isNfcAtOrBelowV2(path, candidate.targetPath))
          ) {
            drop = true;
          }
          if (
            blockedRoots.has(candidate.sourcePath)
            && item.type === "create-remote"
            && (isNfcAtOrBelowV2(item.path, candidate.targetPath)
              || isNfcAtOrBelowV2(candidate.targetPath, item.path))
          ) {
            drop = true;
          }
        }
        if (drop) break;
      }
    }
    if (!drop) keptItems.push(item);
  }
  const plannedCreateKeys = new Set(
    keptItems
      .filter((item) => item.type === "create-remote")
      .map((item) => normalizeRemotePathKey(item.path)),
  );
  const synthesizedCreates: FolderStatePlanV2["items"] = [];
  const plannedFolderCreates: Array<{ path: string; remoteId: string }> = [];
  for (const [key, path] of createPathByKey) {
    if (plannedCreateKeys.has(key)) continue;
    synthesizedCreates.push({
      type: "create-remote",
      path,
      impact: { files: 0, folders: 0, bytes: 0 },
    });
    plannedFolderCreates.push({ path, remoteId: path });
  }
  const decompositions = [...accepted.values()].map(
    ({ sourcePath, targetPath, members }) => ({
      sourcePath,
      targetPath,
      ...(members ? { members } : {}),
    }),
  );
  if (synthesizedCreates.length === 0
    && keptItems.length === planItems.length) {
    return { folderPlan, decompositions, plannedFolderCreates };
  }
  const nextItems = [...keptItems, ...synthesizedCreates];
  const counts = {
    createLocal: 0,
    createRemote: 0,
    moveLocal: 0,
    moveRemote: 0,
    deleteLocal: 0,
    deleteRemote: 0,
    conflicts: 0,
  };
  for (const item of nextItems) {
    switch (item.type) {
      case "create-local": counts.createLocal++; break;
      case "create-remote": counts.createRemote++; break;
      case "move-local": counts.moveLocal++; break;
      case "move-remote": counts.moveRemote++; break;
      case "delete-local": counts.deleteLocal++; break;
      case "delete-remote": counts.deleteRemote++; break;
      case "conflict": counts.conflicts++; break;
    }
  }
  return {
    folderPlan: { ...folderPlan, items: nextItems, counts },
    decompositions,
    plannedFolderCreates,
  };
}

/**
 * Does the committed remote node still carry the content version the anchor
 * recorded? Mirrors the identity layer's own "remote unchanged" gate: a
 * decomposed rename may only carry bytes nobody edited on the cloud.
 */
function remoteStillMatchesAnchorV2(
  remote: RemoteNodeV2,
  anchor: { size: number; contentHash: string; remoteCTag?: string; remoteETag?: string },
): boolean {
  if (remote.size !== anchor.size) return false;
  if (remote.contentHash) {
    return remote.contentHash.toLowerCase() === anchor.contentHash.toLowerCase();
  }
  if (remote.cTag && anchor.remoteCTag) return remote.cTag === anchor.remoteCTag;
  return Boolean(
    remote.eTag
    && anchor.remoteETag
    && remote.eTag === anchor.remoteETag,
  );
}

interface CanonicalPlannedFileMovementsInputV2 {
  identityActions: readonly IdentityRenameActionV2[];
  carriedFolderMoves: readonly { sourcePath: string; targetPath: string }[];
  includeFilePath: (path: string) => boolean;
  remoteFilesById: ReadonlyMap<string, RemoteFileEntry>;
}

/**
 * F29 切片 2（2026-10-25）：本计划真的会发射的文件 `move-local`，按锚点索引到
 * 目标路径。文件夹移动的后代投影闸用它区分两种不符：
 *   · 已被本轮的独立文件移动对账（下一轮后代会落在机械翻译的位置）；
 *   · 没有本轮动作可依赖（墓碑、出范围、内容冲突、被别的文件夹移动携带等）。
 * 过滤条件必须与 `applyIdentityRenameActionsV2` 的发射条件逐条一致，否则会把
 * 「会被吞掉的动作」误当成对账依据：范围、携带、远端事实缺一不可。
 * 例外只有一处：某文件夹移动在本轮真的发射后，它子树里的 `move-local` 会
 * 被押后到下一计划（见 `applyIdentityRenameActionsV2` 的 emittedFolderMoves
 * 分支）；该形态在本门里必先命中后代投影不符而扣下文件夹移动，故不在此列。
 */
function collectPlannedFileMoveTargetsV2({
  identityActions,
  carriedFolderMoves,
  includeFilePath,
  remoteFilesById,
}: CanonicalPlannedFileMovementsInputV2): Map<string, string> {
  const targets = new Map<string, string>();
  for (const action of identityActions) {
    if (action.type !== "move-local") continue;
    if (
      !includeFilePath(action.fromPath)
      || !includeFilePath(action.toPath)
    ) continue;
    if (isFileMoveCarriedByFolderMove(
      action.fromPath,
      action.toPath,
      carriedFolderMoves,
    )) continue;
    if (!remoteFilesById.has(action.remoteId)) continue;
    targets.set(action.anchorId, action.toPath);
  }
  return targets;
}

interface CanonicalPlanIndexesInputV2 {
  state: CanonicalActionCompositionFactsV2["state"];
  input: CanonicalActionCompositionFactsV2;
  folderPlan: ReturnType<typeof planFolderStateFromViewV2>;
}

interface CanonicalPlanIndexFactsV2 {
  remoteIdByPath: Map<string, string>;
  canonicalFolderPathById: Map<string, string>;
  plannedRemoteFolderPaths: Map<string, string>;
  remoteFilesById: Map<
    string,
    ReturnType<typeof projectCanonicalFileFactsFromStateV2>["remoteEntries"][number]
  >;
  plannedRemoteCreates: Set<string>;
}

/**
 * Build the lookup facts the per-item pass needs: folded remote path → id, the
 * canonical (byte-exact) spelling per folder identity, the planned spellings of
 * folders this same plan decided to create/move, the projected remote file facts
 * and the set of planned remote creates. Extracted verbatim from
 * `composeCanonicalActionsStepsV2`（2026-10-16 第二期类内分解，逐 token 等价）。
 */
function buildCanonicalPlanIndexesV2({
  state,
  input,
  folderPlan,
}: CanonicalPlanIndexesInputV2): CanonicalPlanIndexFactsV2 {
  const remoteIdByPath = new Map(
    [...state.remotePathById]
      .map(([id, path]) => [normalizeRemotePathKey(path), id]),
  );
  // Canonical spelling per folder identity — the spelling a receipt must repeat
  // byte-for-byte. Identity resolution folds case/NFC (remoteIdByPath), but the
  // reducer asserts the destination parent path byte-for-byte
  // (`V2 folder parent path changed`), so the byte check needs the index
  // spelling, not the folded key.
  const canonicalFolderPathById = new Map<string, string>();
  for (const [id, path] of state.remotePathById) {
    if (state.remoteNodeById.get(id)?.kind === "folder") {
      canonicalFolderPathById.set(id, path);
    }
  }
  // Folder paths this same plan already decided to create/move: their intended
  // spelling is definitionally authoritative until the create commits, so a
  // child planned under a planned parent is judged against the planned
  // spelling instead of the folded key set.
  const plannedRemoteFolderPaths = new Map<string, string>();
  for (const item of folderPlan.items) {
    if (item.type === "create-remote" || item.type === "move-remote") {
      plannedRemoteFolderPaths.set(
        normalizeRemotePathKey(item.path),
        item.path,
      );
    }
  }
  const remoteFilesById = new Map(
    (input.remoteFileEntries
      ?? projectCanonicalFileFactsFromStateV2(
        state,
        input.includeFilePath ?? (() => true),
      ).remoteEntries
    ).map((entry) => [entry.driveId, entry]),
  );
  const plannedRemoteCreates = new Set(
    folderPlan.items
      .filter((item) => item.type === "create-remote")
      .map((item) => normalizeRemotePathKey(item.path)),
  );

  return {
    remoteIdByPath,
    canonicalFolderPathById,
    plannedRemoteFolderPaths,
    remoteFilesById,
    plannedRemoteCreates,
  };
}

function pathIdentityFolderMoveMemberKey(
  member: PathIdentityFolderMoveMemberV1,
): string {
  return [
    member.anchorId,
    member.remoteId,
    normalizeRemotePathKey(member.sourcePath),
    normalizeRemotePathKey(member.targetPath),
  ].join("\u0000");
}

/**
 * Collect every snapshot-bearing folder-move root (accepted continuations and
 * still-pending continuations alike) so identity moves inside those roots can
 * be restricted to the frozen members. Only accepted decompositions may move
 * members this round; rejected pending records still bound their roots.
 */
function buildFolderMoveSnapshotScopes(
  decompositionInput: CanonicalActionCompositionFactsV2["pathIdentityFolderMoveDecomposition"],
  decomposition: PathIdentityFolderMoveDecompositionResultV2 | null,
): {
  scopes: PathIdentityFolderMoveSnapshotScope[];
  acceptedMemberKeys: Set<string>;
} {
  const acceptedMemberKeys = new Set<string>();
  if (!decompositionInput) return { scopes: [], acceptedMemberKeys };
  const scopesByRoot = new Map<string, CanonicalFolderMoveDecompositionV2>();
  for (const entry of decomposition?.decompositions ?? []) {
    if (entry.members === undefined) continue;
    scopesByRoot.set(`${entry.sourcePath}\u0000${entry.targetPath}`, entry);
    for (const member of entry.members) {
      acceptedMemberKeys.add(pathIdentityFolderMoveMemberKey(member));
    }
  }
  for (const entry of decompositionInput.pending) {
    if (entry.members === undefined) continue;
    const rootKey = `${entry.sourcePath}\u0000${entry.targetPath}`;
    if (!scopesByRoot.has(rootKey)) scopesByRoot.set(rootKey, entry);
  }
  return {
    scopes: [...scopesByRoot.values()].map(
      ({ sourcePath, targetPath, members }) => ({
        sourcePath,
        targetPath,
        members: members!,
      }),
    ),
    acceptedMemberKeys,
  };
}

/**
 * Compose already-prepared file actions with folder and identity actions.
 *
 * The input array is never mutated. This is the only V2 owner for protecting
 * folder subtrees, carrying file identities with folder moves, and ordering
 * file/folder actions into one candidate.
 */
function* composeCanonicalActionsStepsV2(
  input: CanonicalActionCompositionFactsV2,
): Generator<PlanningYieldPoint, CanonicalPlanCandidateV2, void> {
  const rawFolderPlan = yield* planFolderStateFromViewStepsV2({
    state: input.state,
    localFiles: input.localFiles,
    localFolders: input.localFolders,
    localFolderScanComplete: input.localFolderScanComplete,
    localMoveHints: input.localMoveHints,
    localFolderDeleteHints: input.localFolderDeleteHints,
    includeFilePath: input.includeFilePath, cloudOnlyPaths: input.cloudOnlyPaths, cloudOnlyRemoteIds: input.cloudOnlyRemoteIds,
    includeFolderPath: input.includeFolderPath,
    preserveFolderPath: input.preserveFolderPath,
    recreateRemoteDeletedFolderWithLocalContent:
      (input.syncDirection ?? DEFAULT_SYNC_DIRECTION) !== "one-way",
    allowCaseOnlyFolderRename: input.allowCaseOnlyFolderRename,
    allowSamePathSharedFolderReview: input.allowSamePathSharedFolderReview,
    allowEmptyDescendantFolderDelete: input.allowEmptyDescendantFolderDelete,
  });
  // Path-identity providers cannot move a collection. Rewrite a pure local
  // folder rename into target creates plus per-file remote moves before any
  // folder action is applied; the raw plan stays untouched when the shape is
  // not decomposable.
  const decompositionInput = input.pathIdentityFolderMoveDecomposition;
  const decompositionNow = decompositionInput?.now ?? Date.now();
  const blockedFolderMoveSources = folderMovePacingBlockedRoots(
    decompositionInput?.pending ?? [],
    decompositionNow,
  );
  const decomposition = decompositionInput && rawFolderPlan.status === "planned"
    ? planPathIdentityFolderMoveDecompositionsV2({
        state: input.state,
        folderPlan: rawFolderPlan,
        localFiles: input.localFiles,
        localFolders: input.localFolders,
        includeFilePath: input.includeFilePath ?? (() => true),
        preserveFolderPath: input.preserveFolderPath ?? (() => false),
        configDir: input.configDir,
        pending: decompositionInput.pending,
        blockedRoots: blockedFolderMoveSources,
      })
    : null;
  yield "stage";
  const folderPlan = decomposition?.folderPlan ?? rawFolderPlan;
  const plannedFolderCreates = decomposition?.plannedFolderCreates ?? [];
  const folderMoveDecompositions = decomposition?.decompositions ?? [];
  const base: Omit<CanonicalPlanCandidateV2, "status" | "items"> = {
    version: 2,
    scope: { ...input.state.scope },
    sourceCommitSeq: input.state.meta.commitSeq,
    lastTotalFiles: input.lastTotalFiles,
    folderPlan,
    identityReplacements: [],
    identityMoveVerifications: [],
    unanchoredDescendantEvidence: [],
    folderMoveDecompositions,
  };
  if (folderPlan.status !== "planned") {
    return {
      ...base,
      status: "rejected",
      rejectionReason: folderPlan.rejectionReason,
      items: [],
    };
  }

  const state = input.state;
  const includeFilePath = input.includeFilePath ?? (() => true);
  const { carriedFolderMoves, projectedFolderIdentities } = collectCarriedFolderMovesV2({
    folderPlan,
    state,
  });

  yield "stage";
  // 索引与"逐字节规范拼写"来源见 buildCanonicalPlanIndexesV2 的同名注释
  // （folder identity 的规范拼写＝回执必须逐字节复述的那种写法）。
  const {
    remoteIdByPath,
    canonicalFolderPathById,
    plannedRemoteFolderPaths,
    remoteFilesById,
    plannedRemoteCreates,
  } = buildCanonicalPlanIndexesV2({ state, input, folderPlan });
  yield "stage";
  // Knife 1d (2026-12-11): the move-target collector and the action applier
  // below used to run the same whole-vault identity-rename plan independently
  // (≈60k NFC+locale folds each). Plan it once for this candidate and share
  // the action list; both consumers only filter it.
  let identityActions = planIdentityRenamesFromStateV2(
    state,
    input.localFiles,
    {
      projectedFolderIdentities,
      plannedFolderCreates,
      localFileMoveHints: input.localFileMoveHints,
      remoteIdentityMoves: input.remoteIdentityMoves,
      cloudOnlyPaths: input.cloudOnlyPaths,
      cloudOnlyRemoteIds: input.cloudOnlyRemoteIds,
    },
  );
  identityActions = withoutIdentityActionsInsideOccupiedRenameRoots(
    identityActions,
    folderPlan.items,
  );
  yield "stage";
  let heldMemberPathKeys = new Set<string>();
  let remainingMemberCounts: ReadonlyMap<string, number> = new Map();
  {
    const { scopes: snapshotScopes, acceptedMemberKeys } =
      buildFolderMoveSnapshotScopes(decompositionInput, decomposition);
    if (snapshotScopes.length > 0) {
      const anchorById = new Map(
        state.fileAnchors.map((anchor) => [anchor.anchorId, anchor]),
      );
      const localByPathKey = new Map(
        input.localFiles.map((entry) => [
          normalizeRemotePathKey(entry.path),
          entry,
        ]),
      );
      const remoteIdAtPathKey = new Map(
        [...state.remotePathById].map(([id, path]) => [
          normalizeRemotePathKey(path),
          id,
        ]),
      );
      const isMemberMovable = (member: PathIdentityFolderMoveMemberV1): boolean => {
        if (!acceptedMemberKeys.has(pathIdentityFolderMoveMemberKey(member))) {
          return false;
        }
        const anchor = anchorById.get(member.anchorId);
        if (
          !anchor
          || !anchor.remoteId
          || normalizeRemotePathKey(anchor.lastPath)
            !== normalizeRemotePathKey(member.sourcePath)
          || anchor.remoteId !== member.remoteId
          || anchor.size !== member.size
          || anchor.contentHash.toLowerCase()
            !== member.contentHash.toLowerCase()
        ) return false;
        const remote = state.remoteNodeById.get(anchor.remoteId);
        if (
          !remote
          || remote.kind !== "file"
          || !remoteStillMatchesAnchorV2(remote, anchor)
        ) return false;
        const targetKey = normalizeRemotePathKey(member.targetPath);
        if (remoteIdAtPathKey.has(targetKey)) return false;
        const local = localByPathKey.get(targetKey);
        if (
          !local
          || local.size !== member.size
          || local.hash.toLowerCase() !== member.contentHash.toLowerCase()
        ) return false;
        if (localByPathKey.has(normalizeRemotePathKey(member.sourcePath))) {
          return false;
        }
        return true;
      };
      const selection = selectFolderMoveSnapshotIdentityActions(
        identityActions, snapshotScopes, isMemberMovable,
        decompositionInput?.maxBatchFiles ?? 0,
        blockedFolderMoveSources,
      );
      identityActions = selection.actions;
      heldMemberPathKeys = new Set([...selection.heldMemberPaths].map(normalizeRemotePathKey));
      remainingMemberCounts = selection.remainingMemberCounts;
    }
  }
  const nextNotBefore = resolveFolderMovePlanNotBefore({
    entries: folderMoveDecompositions,
    pending: decompositionInput?.pending ?? [],
    remainingMemberCounts,
    blockedRoots: blockedFolderMoveSources,
  });
  const plannedFolderMoveDecompositions = folderMoveDecompositions.map((entry) => ({
    ...entry,
    remainingMemberCount: remainingMemberCounts.get(entry.sourcePath) ?? 0,
    notBefore: nextNotBefore.get(entry.sourcePath) ?? null,
  }));
  const plannedFileMoveByAnchorId = collectPlannedFileMoveTargetsV2({
    identityActions,
    carriedFolderMoves,
    includeFilePath,
    remoteFilesById,
  });
  yield "stage";
  const createItems: SyncPlanItem[] = [];
  const moveItems: SyncPlanItem[] = [];
  const deleteItems: SyncPlanItem[] = [];
  const deferredItems: SyncPlanItem[] = [];
  const protectedRoots = new Set<string>();
  const unanchoredProtectedRoots = new Set<string>();
  const otherProtectedRoots = new Set<string>();

  for (const item of folderPlan.items) {
    applyFolderPlanItemV2({
      item,
      state,
      remoteIdByPath,
      canonicalFolderPathById,
      plannedRemoteFolderPaths,
      plannedRemoteCreates,
      includeFilePath,
      plannedFileMoveByAnchorId,
      configDir: input.configDir,
      automaticDeleteLocalFiles: input.automaticDeleteLocalFiles,
      createItems,
      moveItems,
      deleteItems,
      deferredItems,
      protectedRoots,
      unanchoredProtectedRoots,
      otherProtectedRoots,
    });
  }
  yield "stage";
  // Folder moves that actually survived the folder-plan gates above. Their
  // receipts mechanically reproject the whole committed subtree in one state
  // commit, so a descendant file relocation emitted alongside them would
  // record pre-translation paths the file reducer can no longer match
  // (issue #41: receipted `renameRemote` refused with `V2 remote move is
  // missing its source deletion`). A withheld folder move protects nothing
  // here on purpose: its descendants reconcile first, as before.
  const emittedFolderMoves = moveItems
    .filter((item) =>
      (item.type === SyncActionType.MoveRemoteFolder
        || item.type === SyncActionType.MoveLocalFolder)
      && Boolean(item.renameFrom))
    .map((item) => ({
      sourcePath: item.renameFrom!,
      targetPath: item.path,
    }));

  // The create marker protects the new parent's subtree below. The old cloud
  // paths of the folders being moved need the same hold: without it the file
  // planner could read "old path missing locally" as a remote deletion while
  // the same content is waiting under the new parent. Only hints that still
  // match their committed folder anchor and actually target a marked create
  // participate; unrelated moves keep their ordinary semantics.
  const stagedCreateRoots = folderPlan.items
    .filter((item) => item.type === "create-remote" && item.carriesMovedSubtree)
    .map((item) => item.path);
  const stagedChildFolderPaths = new Set<string>();
  if (stagedCreateRoots.length > 0) {
    for (const hint of input.localMoveHints ?? []) {
      const anchor = state.folderAnchorByRemoteId.get(hint.remoteId);
      if (
        !anchor
        || anchor.lastPath !== hint.fromPath
        || !stagedCreateRoots.some((root) =>
          isAtOrBelowPath(hint.toPath, root))
      ) continue;
      protectedRoots.add(hint.fromPath);
      stagedChildFolderPaths.add(hint.fromPath);
      stagedChildFolderPaths.add(hint.toPath);
    }
  }
  const isStagedChildPath = (path: string | undefined): boolean =>
    Boolean(path)
    && [...stagedChildFolderPaths].some((root) =>
      isAtOrBelowPath(path!, root));
  const isStagedChildItem = (item: SyncPlanItem): boolean =>
    isStagedChildPath(item.path) || isStagedChildPath(item.renameFrom);

  const leafUnanchoredRoots = [...unanchoredProtectedRoots].filter(
    (root) =>
      ![...unanchoredProtectedRoots].some(
        (candidate) =>
          candidate !== root
          && isAtOrBelowPath(candidate, root),
      ),
  );
  const unanchoredEvidenceCandidates = input.fileItems
    .filter((candidate) =>
      candidate.type === SyncActionType.Conflict
      && candidate.reason === PLAN_REASON.newFileBothSides
      && Boolean(candidate.local)
      && Boolean(candidate.remote)
      && candidate.local!.size === candidate.remote!.size
      && leafUnanchoredRoots.some((root) =>
        isAtOrBelowPath(candidate.path, root))
      && ![...otherProtectedRoots].some((root) =>
        isAtOrBelowPath(candidate.path, root)),
    )
    .sort((left, right) =>
      folderPathDepth(right.path) - folderPathDepth(left.path)
      || left.path.localeCompare(right.path))
    .map(clonePlanItem);
  const unanchoredDescendantEvidence = unanchoredEvidenceCandidates.slice(
    0,
    MAX_UNANCHORED_DESCENDANT_EVIDENCE,
  );

  let fileItems = input.fileItems.filter((candidate) =>
    ![candidate.path, candidate.renameFrom]
      .filter((path): path is string => Boolean(path))
      .some((path) =>
        [...protectedRoots].some((root) => isAtOrBelowPath(path, root))
        || heldMemberPathKeys.has(normalizeRemotePathKey(path))),
  );

  // Slice-2: a file whose recorded out-of-scope destination is positively
  // outside the sync scope (and not the vault trash) must not silently fall
  // into the "local disappearance == deletion" path. Hold its remote deletion
  // as a reviewable scope-crossing deferral until the user undoes the move or
  // confirms leaving sync. Trash destinations and destinations that are back
  // in scope keep their ordinary semantics.
  const fileScopeCrossingHoldPaths = collectFileScopeCrossingHolds(
    input.localFileMoveHints ?? [],
    state,
    input.includeFilePath ?? (() => true),
    input.configDir,
  );
  if (fileScopeCrossingHoldPaths.size > 0) {
    const heldFileItems: SyncPlanItem[] = [];
    for (const candidate of fileItems) {
      if (
        candidate.type === SyncActionType.DeleteRemote
        && fileScopeCrossingHoldPaths.has(normalizeRemotePathKey(candidate.path))
      ) {
        deferredItems.push({
          type: SyncActionType.FolderDeferred,
          path: candidate.path,
          reason: "reason.file.scope-crossing",
        });
      } else {
        heldFileItems.push(candidate);
      }
    }
    fileItems = heldFileItems;
  }

  yield "stage";
  const identityResult = applyIdentityRenameActionsV2({
    state,
    localFiles: input.localFiles,
    identityActions,
    includeFilePath,
    carriedFolderMoves,
    emittedFolderMoves,
    remoteFilesById,
    protectedRoots,
    fileItems,
    deferredItems,
  });
  fileItems = identityResult.fileItems;
  const {
    identityItems,
    identityReplacements,
    identityMoveVerifications,
  } = identityResult;

  createItems.sort((left, right) =>
    folderPathDepth(left.path) - folderPathDepth(right.path)
    || left.path.localeCompare(right.path)
    || left.type.localeCompare(right.type));
  moveItems.sort((left, right) =>
    folderPathDepth(left.renameFrom ?? left.path)
      - folderPathDepth(right.renameFrom ?? right.path)
    || left.path.localeCompare(right.path));
  deleteItems.sort((left, right) =>
    folderPathDepth(right.path) - folderPathDepth(left.path)
    || left.path.localeCompare(right.path));
  deferredItems.sort((left, right) => left.path.localeCompare(right.path));
  yield "stage";

  return {
    ...base,
    status: "planned",
    identityReplacements,
    identityMoveVerifications,
    unanchoredDescendantEvidence,
    folderMoveDecompositions: plannedFolderMoveDecompositions,
    items: applyLocalFileNameLimitToPlanItems([
      ...createItems,
      ...moveItems.filter((item) => !isStagedChildItem(item)),
      ...identityItems.filter((item) => !isStagedChildItem(item)),
      ...fileItems,
      ...deleteItems.filter((item) => !isStagedChildItem(item)),
      ...deferredItems.filter((item) => !isStagedChildItem(item)),
    ], input.localFileNameLimitBytes),
  };
}

/**
 * Apply one planned folder action to the composed folder decision arrays.
 *
 * A create, move or delete either joins its action array or becomes a
 * per-action deferral. Move and deferred paths also join the protected-root
 * sets the later file filtering and descendant-evidence steps consult. The
 * caller's containers are threaded by reference and no binding is
 * reassigned, so a terminal per-item outcome is a plain return.
 */
type CanonicalFolderPlanItemV2 = Parameters<typeof applyFolderPlanItemV2>[0]["item"];

interface ApplyCreateRemoteFolderItemInputV2 {
  item: CanonicalFolderPlanItemV2;
  state: Parameters<typeof applyFolderPlanItemV2>[0]["state"];
  remoteIdByPath: ReadonlyMap<string, string>;
  canonicalFolderPathById: ReadonlyMap<string, string>;
  plannedRemoteCreates: ReadonlySet<string>;
  plannedRemoteFolderPaths: ReadonlyMap<string, string>;
  protectedRoots: Set<string>;
  createItems: SyncPlanItem[];
  deferredItems: SyncPlanItem[];
}

/**
 * `create-remote` folder items: resolve the parent identity through the folded
 * key, defer while the parent chain is incomplete, and — A1「乙」(2026-10-16) —
 * withhold the create while the parent path is only a **spelling alias** of the
 * index spelling (the receipt must repeat it byte-for-byte, otherwise the
 * reducer throws `V2 folder parent path changed`). Extracted verbatim from
 * `applyFolderPlanItemV2`（2026-10-16 第二期类内分解，逐 token 等价；块内三处
 * `return;` 原样保留，语义不变）。
 */
function applyCreateRemoteFolderItemV2({
  item,
  state,
  remoteIdByPath,
  canonicalFolderPathById,
  plannedRemoteCreates,
  plannedRemoteFolderPaths,
  protectedRoots,
  createItems,
  deferredItems,
}: ApplyCreateRemoteFolderItemInputV2): void {
  const parent = parentFolderPath(item.path);
  const parentRemoteId = parent === ""
    ? state.scope.filesRootId
    : remoteIdByPath.get(normalizeRemotePathKey(parent));
  const parentNode = parentRemoteId
    ? state.remoteNodeById.get(parentRemoteId)
    : undefined;
  if (
    (!parentRemoteId
      && !plannedRemoteCreates.has(normalizeRemotePathKey(parent)))
    || (parentRemoteId && parent !== "" && parentNode?.kind !== "folder")
  ) {
    deferredItems.push(toDeferredFolderPlanItem(
      item.path,
      "parent-chain-incomplete",
    ));
    return;
  }
  // A1 乙 (2026-10-16): the parent identity above is resolved through the
  // folded key (NFC + case), but the receipt must repeat the index spelling
  // byte-for-byte — `V2 folder parent path changed` is otherwise thrown when
  // the create commits (field shape: index `videos/`, local `Videos/`).
  // Withhold the create while the parent is only a spelling alias (root is
  // exempt; a parent planned in this same plan is not).
  const createParentCanonicalPath = parent === ""
    ? ""
    : parentRemoteId
      ? canonicalFolderPathById.get(parentRemoteId)
        ?? plannedRemoteFolderPaths.get(normalizeRemotePathKey(parent))
      : plannedRemoteFolderPaths.get(normalizeRemotePathKey(parent));
  if (
    createParentCanonicalPath !== undefined
    && createParentCanonicalPath !== parent
  ) {
    deferredItems.push(toDeferredFolderPlanItem(
      item.path,
      "parent-chain-incomplete",
    ));
    return;
  }
  createItems.push({
    type: SyncActionType.CreateRemoteFolder,
    path: item.path,
    ...(item.carriesMovedSubtree
      ? { reviewImpactCount: Math.max(1, item.impact.files + item.impact.folders) }
      : {}),
    folder: {
      parentRemoteId,
      parentPath: parent,
      parentRemoteETag: parentNode?.eTag,
    },
  });
  if (item.carriesMovedSubtree) {
    // Hold every ordinary action under the new parent (including copies that
    // look like rename candidates) until the bounded same-run continuation has
    // created this folder and moved the anchored subtrees into it.
    protectedRoots.add(item.path);
  }
  return;
}

type CanonicalFolderMoveItemV2 =
  Omit<CanonicalFolderPlanItemV2, "remoteId" | "sourcePath" | "targetPath"> & {
    remoteId: string;
    sourcePath: string;
    targetPath: string;
  };

interface ApplyFolderMoveItemInputV2 {
  item: CanonicalFolderMoveItemV2;
  state: Parameters<typeof applyFolderPlanItemV2>[0]["state"];
  remoteIdByPath: ReadonlyMap<string, string>;
  plannedRemoteCreates: ReadonlySet<string>;
  canonicalFolderPathById: ReadonlyMap<string, string>;
  plannedRemoteFolderPaths: ReadonlyMap<string, string>;
  includeFilePath: (path: string) => boolean;
  plannedFileMoveByAnchorId: ReadonlyMap<string, string>;
  moveItems: SyncPlanItem[];
  deferredItems: SyncPlanItem[];
  protectedRoots: Set<string>;
  otherProtectedRoots: Set<string>;
}

/**
 * `move-remote` / `move-local` folder items: defer while the anchor or the
 * destination parent chain is unusable, then — A1「乙」(2026-10-16) — withhold
 * the move while the destination parent path is only a **spelling alias** of the
 * index spelling; otherwise emit the folder move and protect both roots.
 * Extracted verbatim from `applyFolderPlanItemV2`（2026-10-16 第二期类内分解，
 * 逐 token 等价；块内四处 `return;` 原样保留）。
 */
function applyFolderMoveItemV2({
  item,
  state,
  remoteIdByPath,
  plannedRemoteCreates,
  canonicalFolderPathById,
  plannedRemoteFolderPaths,
  includeFilePath,
  plannedFileMoveByAnchorId,
  moveItems,
  deferredItems,
  protectedRoots,
  otherProtectedRoots,
}: ApplyFolderMoveItemInputV2): void {
  const remoteNode = state.remoteNodeById.get(item.remoteId);
  const anchor = state.folderAnchorByRemoteId.get(item.remoteId);
  if (!remoteNode || remoteNode.kind !== "folder" || !anchor) {
    deferredItems.push(toDeferredFolderPlanItem(
      item.path,
      "parent-chain-incomplete",
    ));
    return;
  }
  const parent = parentFolderPath(item.targetPath);
  const parentRemoteId = parent === ""
    ? state.scope.filesRootId
    : remoteIdByPath.get(normalizeRemotePathKey(parent));
  const parentNode = parentRemoteId
    ? state.remoteNodeById.get(parentRemoteId)
    : undefined;
  if (
    (!parentRemoteId
      && !plannedRemoteCreates.has(normalizeRemotePathKey(parent)))
    || (parentRemoteId && parent !== "" && parentNode?.kind !== "folder")
  ) {
    deferredItems.push(toDeferredFolderPlanItem(
      item.path,
      "parent-chain-incomplete",
    ));
    return;
  }
  // A1 乙 (2026-10-16) — same byte-exact spelling gate as the create-remote
  // branch above: the destination parent identity is resolved through the
  // folded key, while the receipt records `item.targetPath` (local spelling)
  // and the reducer asserts the parent path byte-for-byte, so a move whose
  // destination parent is only a spelling alias must not be emitted (field
  // shape: anchor `videos/Notes`, local parent `Videos`). Root is exempt; a
  // parent moved/created in this same plan is judged by the planned spelling.
  const moveParentCanonicalPath = parent === ""
    ? ""
    : parentRemoteId
      ? canonicalFolderPathById.get(parentRemoteId)
        ?? plannedRemoteFolderPaths.get(normalizeRemotePathKey(parent))
      : plannedRemoteFolderPaths.get(normalizeRemotePathKey(parent));
  if (
    moveParentCanonicalPath !== undefined
    && moveParentCanonicalPath !== parent
  ) {
    deferredItems.push(toDeferredFolderPlanItem(
      item.path,
      "parent-chain-incomplete",
    ));
    return;
  }
  // F29 切片 1 (2026-10-16) — descendant projection gate, the same invariant
  // the reducer enforces when it commits this folder-move receipt
  // (`folder-state-reducer-v2.ts`: the receipt's folder upsert is applied to the
  // committed index, and every file anchor below the source path must then
  // project to the mechanical translation). When the cloud re-organized the
  // subtree itself — a descendant re-parented, its identity replaced, or the
  // anchor tombstoned — that assertion is unsatisfiable and the receipt would
  // never commit: the record stays at `receiptPendingCommit` and every later
  // round dies in the recovery step (field case 2026-10-16, Android 1.5.9:
  // whole-vault stall, no exit, reset only). Withhold the move instead: the
  // descendants reconcile through the ordinary file layer first, and the next
  // round emits this move against an aligned subtree, so the folder location
  // still converges — one round later and without a stuck record.
  //
  // Ask the question exactly the way the reducer will: patch the moved node
  // with the receipt facts and project that. For `move-remote` the remote has
  // not moved yet, so the current index alone would answer wrong (every
  // descendant would look diverged). A destination parent created in this same
  // plan has no identity yet — there the gate stays open and the reducer
  // judges the committed result, as before.
  //
  // F29 切片 2 (2026-10-25) — 同轮后代对账. The reducer asserts two families
  // under the source path, and the gate now mirrors both:
  //   · folder anchors (reducer `nextFolderAnchors` loop, root included):
  //     every one must project to the mechanical translation. Any drift here
  //     is terminal — no same-round file action can align a folder identity;
  //   · file anchors (reducer `nextFileAnchors` loop): a mismatch is either
  //     already reconciled by a file `move-local` this same plan really emits
  //     (then the next round's subtree is aligned), or it is terminal
  //     (tombstone, out of scope, content conflict, carried by another folder
  //     move). Terminal is sticky.
  // A move whose only mismatches are covered file anchors is withheld **without**
  // a deferral row and without protecting the roots: the descendants reconcile
  // this round through their own actions, and the next round emits the folder
  // move against an aligned subtree. That is the same convergence as slice 1,
  // minus the user-visible deferral for a transient shape. Everything else
  // keeps the slice-1 deferral (F29-①/②), so a structural mismatch still has
  // the reviewable row.
  if (parentRemoteId !== undefined) {
    const movedName = item.targetPath.slice(item.targetPath.lastIndexOf("/") + 1);
    const patchedPathById = projectRemoteNodesV2(
      state.remoteNodes.map((node) => node.id === item.remoteId
        ? { ...node, parentId: parentRemoteId, name: movedName }
        : node),
      state.scope.filesRootId,
    ).pathById;
    let deferred = false;
    // Folder anchors first, in the reducer's own scope: NFC equality or strict
    // NFC descendant (the plan's case-folded `isAtOrBelowPath` would over-match
    // and the receipt assertion this mirrors is byte-exact).
    for (const folderAnchor of state.folderAnchors ?? []) {
      if (!isNfcAtOrBelowV2(folderAnchor.lastPath, item.sourcePath)) continue;
      const translatedFolder = translateAnchoredPathV2(
        folderAnchor.lastPath,
        item.sourcePath,
        item.targetPath,
      );
      const projectedFolder = patchedPathById.get(folderAnchor.remoteId);
      const folderNode = state.remoteNodeById.get(folderAnchor.remoteId);
      if (
        projectedFolder !== translatedFolder
        || !folderNode
        || folderNode.kind !== "folder"
      ) {
        deferred = true;
        break;
      }
    }
    let coveredFileMismatch = false;
    // Carried descendants (their projection already matches the mechanical
    // translation) have no file action of their own. When the folder move is
    // withheld for one round, they must not be re-decided as ordinary files:
    // the ordinary planner would otherwise download the remote copy to the
    // target path, create the destination directory and block the next
    // round's folder move with `target-occupied`. Protect both spellings for
    // this round only; the moved-out descendant stays unprotected so its own
    // move-local can reconcile the subtree.
    const carriedDescendantPaths = new Set<string>();
    if (!deferred) {
      for (const anchor of state.fileAnchors) {
        if (!isAnchoredDescendantV2(anchor.lastPath, item.sourcePath)) continue;
        const translatedDescendant = translateAnchoredPathV2(
          anchor.lastPath,
          item.sourcePath,
          item.targetPath,
        );
        const projectedDescendant = anchor.remoteId
          ? patchedPathById.get(anchor.remoteId)
          : undefined;
        if (anchor.remoteId && projectedDescendant === translatedDescendant) {
          carriedDescendantPaths.add(anchor.lastPath);
          carriedDescendantPaths.add(translatedDescendant);
          continue;
        }
        const plannedTarget = plannedFileMoveByAnchorId.get(anchor.anchorId);
        if (
          !anchor.remoteId
          || !includeFilePath(anchor.lastPath)
          || plannedTarget === undefined
          || projectedDescendant === undefined
          || normalizeRemotePathKey(plannedTarget)
            !== normalizeRemotePathKey(projectedDescendant)
        ) {
          deferred = true;
          continue;
        }
        coveredFileMismatch = true;
      }
    }
    if (deferred) {
      deferredItems.push(toDeferredFolderPlanItem(
        item.path,
        "remote-subtree-changed",
      ));
      return;
    }
    // Every mismatch is on its way to being aligned by this round's own file
    // moves: hold the folder move silently and let the next round emit it.
    if (coveredFileMismatch) {
      for (const path of carriedDescendantPaths) {
        protectedRoots.add(path);
        otherProtectedRoots.add(path);
      }
      return;
    }
  }
  moveItems.push({
    type: item.type === "move-remote"
      ? SyncActionType.MoveRemoteFolder
      : SyncActionType.MoveLocalFolder,
    path: item.targetPath,
    renameFrom: item.sourcePath,
    reviewImpactCount: Math.max(
      1,
      item.impact.files + item.impact.folders,
    ),
    folder: {
      remoteId: item.remoteId,
      remoteETag: remoteNode.eTag ?? anchor.remoteETag,
      parentRemoteId,
      parentPath: parent,
      parentRemoteETag: parentNode?.eTag,
      sourceParentRemoteId: item.type === "move-remote"
        ? remoteNode.parentId
        : anchor.parentRemoteId,
    },
  });
  for (const root of [
    item.sourcePath,
    item.targetPath,
    ...(item.affectedPaths ?? []),
  ]) {
    protectedRoots.add(root);
    otherProtectedRoots.add(root);
  }
  return;
}

function applyFolderPlanItemV2(args: {
  item: FolderStatePlanV2["items"][number];
  state: CanonicalPlannerStateV2;
  remoteIdByPath: Map<string, string>;
  canonicalFolderPathById: ReadonlyMap<string, string>;
  plannedRemoteFolderPaths: ReadonlyMap<string, string>;
  plannedRemoteCreates: Set<string>;
  includeFilePath: (path: string) => boolean;
  plannedFileMoveByAnchorId: ReadonlyMap<string, string>;
  configDir: string;
  automaticDeleteLocalFiles: boolean;
  createItems: SyncPlanItem[];
  moveItems: SyncPlanItem[];
  deleteItems: SyncPlanItem[];
  deferredItems: SyncPlanItem[];
  protectedRoots: Set<string>;
  unanchoredProtectedRoots: Set<string>;
  otherProtectedRoots: Set<string>;
}): void {
  const {
    item,
    state,
    remoteIdByPath,
    canonicalFolderPathById,
    plannedRemoteFolderPaths,
    plannedRemoteCreates,
    includeFilePath,
    plannedFileMoveByAnchorId,
    configDir,
    automaticDeleteLocalFiles,
    createItems,
    moveItems,
    deleteItems,
    deferredItems,
    protectedRoots,
    unanchoredProtectedRoots,
    otherProtectedRoots,
  } = args;

  if (item.type === "create-remote") {
    applyCreateRemoteFolderItemV2({
      item,
      state,
      remoteIdByPath,
      canonicalFolderPathById,
      plannedRemoteCreates,
      plannedRemoteFolderPaths,
      protectedRoots,
      createItems,
      deferredItems,
    });
    return;
  }

  if (item.type === "create-local" && item.remoteId) {
    const remoteNode = state.remoteNodeById.get(item.remoteId);
    if (!remoteNode || remoteNode.kind !== "folder") {
      deferredItems.push(toDeferredFolderPlanItem(
        item.path,
        "parent-chain-incomplete",
      ));
      return;
    }
    const parentNode = state.remoteNodeById.get(remoteNode.parentId);
    createItems.push({
      type: SyncActionType.CreateLocalFolder,
      path: item.path,
      folder: {
        remoteId: remoteNode.id,
        remoteETag: remoteNode.eTag,
        parentRemoteId: remoteNode.parentId,
        parentPath: parentFolderPath(item.path),
        parentRemoteETag: parentNode?.eTag,
      },
    });
    return;
  }

  if (
    (item.type === "move-remote" || item.type === "move-local")
    && item.remoteId
    && item.sourcePath
    && item.targetPath
  ) {
    applyFolderMoveItemV2({
      // 上方守卫已证明这三个字段存在；TS 只收窄属性访问、不重定对象类型，
      // 故在此显式收窄（避免在搬移块里改写引用方式）。
      item: item as CanonicalFolderMoveItemV2,
      state,
      remoteIdByPath,
      plannedRemoteCreates,
      canonicalFolderPathById,
      plannedRemoteFolderPaths,
      includeFilePath,
      plannedFileMoveByAnchorId,
      moveItems,
      deferredItems,
      protectedRoots,
      otherProtectedRoots,
    });
    return;
  }

  if (
    (item.type === "delete-remote" || item.type === "delete-local")
    && item.remoteId
  ) {
    const anchor = state.folderAnchorByRemoteId.get(item.remoteId);
    const remoteNode = state.remoteNodeById.get(item.remoteId);
    const anchorlessEmptyDescendant = item.type === "delete-remote" && item.emptyDeleteUnderActiveHint === true && !anchor;
    if (
      (!anchor && !anchorlessEmptyDescendant)
      || isProtectedFolderDeletePath(item.path, configDir)
      || (anchorlessEmptyDescendant && (remoteNode?.kind !== "folder" || !remoteNode.parentId || !remoteNode.eTag))
    ) {
      deferredItems.push(toDeferredFolderPlanItem(
        item.path,
        anchor ? "scope-crossing" : "parent-chain-incomplete",
      ));
      return;
    }
    deleteItems.push({
      type: item.type === "delete-remote"
        ? SyncActionType.DeleteRemoteFolder
        : SyncActionType.DeleteLocalFolder,
      path: item.path,
      // A remote-deleted folder only needs user approval while a local
      // folder still exists to be removed. When both sides are already
      // absent, execute the identity retirement directly so the old anchor
      // cannot strand an empty, permanently pending delete.
      requiresConfirmation: item.type === "delete-local"
        && !automaticDeleteLocalFiles
        && item.impact.folders > 0,
      folder: {
        remoteId: item.remoteId,
        remoteETag: remoteNode?.eTag ?? anchor?.remoteETag,
        parentRemoteId: remoteNode?.parentId ?? anchor?.parentRemoteId,
        parentPath: parentFolderPath(item.path),
        sourceParentRemoteId: remoteNode?.parentId
          ?? anchor?.parentRemoteId,
      },
    });
    return;
  }

  for (const root of item.affectedPaths ?? [item.path]) {
    protectedRoots.add(root);
    if (item.reason === "unanchored-shared-folder") {
      unanchoredProtectedRoots.add(root);
    } else {
      otherProtectedRoots.add(root);
    }
  }
  deferredItems.push(toDeferredFolderPlanItem(
    item.path,
    item.reason,
    item.folderRenameTargetOccupied,
  ));
}

/**
 * Apply the identity-rename decisions planned from the same state revision to
 * the composed file and folder decision arrays.
 *
 * Each planned action either joins the plan (rename / move items, same-path
 * identity replacements, move verifications) or becomes a per-action deferral;
 * file items an identity decision owns are dropped from the ordinary file
 * decisions in the same iteration order as before. Returns the updated file
 * items plus the identity products the candidate is composed from.
 */
type IdentityRenameActionItemV2 = ReturnType<typeof planIdentityRenamesFromStateV2>[number];
type VerifyMoveLocalIdentityActionV2 = Extract<
  IdentityRenameActionItemV2,
  { type: "verify-move-local" }
>;

interface ApplyVerifyMoveLocalIdentityActionInputV2 {
  action: VerifyMoveLocalIdentityActionV2;
  state: Parameters<typeof applyIdentityRenameActionsV2>[0]["state"];
  localFiles: Parameters<typeof applyIdentityRenameActionsV2>[0]["localFiles"];
  remoteFilesById: ReadonlyMap<
    string,
    ReturnType<typeof projectCanonicalFileFactsFromStateV2>["remoteEntries"][number]
  >;
  deferredItems: SyncPlanItem[];
  identityMoveVerifications: CanonicalIdentityMoveVerificationV2[];
  fileItems: SyncPlanItem[];
}

/**
 * `verify-move-local` identity actions: defer while the anchor/local/remote facts
 * no longer match, then drop the file items the move blocks and record the
 * verification. Returns the (possibly filtered) file items so the caller can
 * keep its `fileItems` binding. Extracted verbatim from
 * `applyIdentityRenameActionsV2`（2026-10-16 第二期类内分解；块内两处 `continue;`
 * 改为 `return fileItems;`，其余逐字符未改）。
 */
function applyVerifyMoveLocalIdentityActionV2({
  action,
  state,
  localFiles,
  remoteFilesById,
  deferredItems,
  identityMoveVerifications,
  fileItems,
}: ApplyVerifyMoveLocalIdentityActionInputV2): SyncPlanItem[] {
  const anchor = state.fileAnchorById.get(action.anchorId);
  const local = localFiles.find(
    (entry) =>
      normalizeRemotePathKey(entry.path)
      === normalizeRemotePathKey(action.fromPath),
  );
  const remote = remoteFilesById.get(action.remoteId);
  if (
    !anchor
    || anchor.remoteId !== action.remoteId
    || !local
    || local.hash !== action.expectedLocalHash
    || local.size !== action.expectedLocalSize
    || !remote
  ) {
    deferredItems.push(identityMovePendingItem(
      action.toPath,
      "reason.identityMove.factsChanged",
    ));
    return fileItems;
  }
  const blockedPaths = new Set(
    [action.fromPath, action.toPath].map(normalizeRemotePathKey),
  );
  fileItems = fileItems.filter(
    (candidate) =>
      !blockedPaths.has(normalizeRemotePathKey(candidate.path))
      && !blockedPaths.has(
        normalizeRemotePathKey(candidate.renameFrom ?? ""),
      ),
  );
  identityMoveVerifications.push({
    anchorId: action.anchorId,
    remoteId: action.remoteId,
    fromPath: action.fromPath,
    toPath: action.toPath,
    local,
    remote,
    base: {
      path: anchor.lastPath,
      hash: anchor.contentHash,
      size: anchor.size,
      eTag: anchor.remoteETag ?? "",
    },
  });
  return fileItems;
}

type IdentityConflictActionV2 = Extract<IdentityRenameActionItemV2, { type: "conflict" }>;

interface ApplyIdentityConflictActionInputV2 {
  action: IdentityConflictActionV2;
  protectedRoots: ReadonlySet<string>;
  fileItems: SyncPlanItem[];
  deferredItems: SyncPlanItem[];
  /** Local entries of this round: a cross-path identity conflict needs both
   *  sides to become a user decision instead of an executor deferral. */
  localFiles: readonly LocalFileEntry[];
  /** Remote entries of this round, for the same reason (cloud side). */
  remoteFilesById: ReadonlyMap<string, RemoteFileEntry>;
}

/**
 * `conflict` identity actions: keep out of already-protected roots, preserve an
 * existing ordinary decision for the old cloud path when the local identity is
 * only ambiguous, otherwise drop the blocked file items and defer the identity
 * work. Returns the (possibly rewritten) file items so the caller can keep its
 * `fileItems` binding. Extracted verbatim from `applyIdentityRenameActionsV2`
 * （2026-10-16 第二期类内分解；块内四处 `continue;` 改为 `return fileItems;`，
 * 其余逐字符未改）。
 */
function applyIdentityConflictActionV2({
  action,
  protectedRoots,
  fileItems,
  deferredItems,
  localFiles,
  remoteFilesById,
}: ApplyIdentityConflictActionInputV2): SyncPlanItem[] {
  if (
    [...protectedRoots].some((root) =>
      isAtOrBelowPath(action.path, root))
  ) return fileItems;
  if (action.reason === "local-identity-ambiguous") {
    const oldPathKey = normalizeRemotePathKey(action.path);
    const ordinaryOldPathDecision = fileItems.find((candidate) =>
      normalizeRemotePathKey(candidate.path) === oldPathKey
      && (
        candidate.type === SyncActionType.Conflict
        || candidate.type === SyncActionType.DeleteRemote
      )
    );
    if (ordinaryOldPathDecision?.type === SyncActionType.Conflict) {
      // The file planner already keeps the old cloud path behind a normal
      // decision while uploading every distinct local path. Preserve that
      // safe plan instead of turning same-content copies into a global
      // identity deferral.
      return fileItems;
    }
    if (ordinaryOldPathDecision?.type === SyncActionType.DeleteRemote) {
      fileItems = fileItems.filter(
        (candidate) => candidate !== ordinaryOldPathDecision,
      );
      fileItems.push({
        type: SyncActionType.Conflict,
        path: action.path,
        remote: ordinaryOldPathDecision.remote,
        reason: "reason.renameIdentityAmbiguous",
      });
      return fileItems;
    }
  }
  const blockedPaths = new Set(
    [action.path, action.relatedPath, ...(action.relatedPaths ?? [])]
      .filter((path): path is string => Boolean(path))
      .map(normalizeRemotePathKey),
  );
  fileItems = fileItems.filter(
    (candidate) =>
      !blockedPaths.has(normalizeRemotePathKey(candidate.path))
      && !blockedPaths.has(
        normalizeRemotePathKey(candidate.renameFrom ?? ""),
      ),
  );
  const identityReplacementConflict =
    action.reason === "replacement-with-local-relocation"
    || action.reason === "same-path-identity-occupied"
    || action.reason === "remote-identity-missing";
  const crossPath = crossPathIdentityConflictItemV2({
    reason: action.reason,
    path: action.path,
    movedTo: action.relatedPath,
    localFiles,
    remoteFilesById,
  });
  if (crossPath) {
    fileItems.push(crossPath);
    return fileItems;
  }
  deferredItems.push({
    type: SyncActionType.FolderDeferred,
    path: action.path,
    reason: identityReplacementConflict
      ? PLAN_REASON.identityReplacementAmbiguous
      : identityMoveConflictReason(action.reason),
  });
  return fileItems;
}

type ReconcileRemoteIdentityActionV2 = Extract<
  IdentityRenameActionItemV2,
  { type: "reconcile-remote-identity" }
>;

interface ApplyReconcileRemoteIdentityActionInputV2 {
  action: ReconcileRemoteIdentityActionV2;
  state: Parameters<typeof applyIdentityRenameActionsV2>[0]["state"];
  localFiles: Parameters<typeof applyIdentityRenameActionsV2>[0]["localFiles"];
  remoteFilesById: ReadonlyMap<
    string,
    ReturnType<typeof projectCanonicalFileFactsFromStateV2>["remoteEntries"][number]
  >;
  fileItems: SyncPlanItem[];
  deferredItems: SyncPlanItem[];
  identityReplacements: CanonicalIdentityReplacementV2[];
}

/**
 * `reconcile-remote-identity` identity actions: defer while the anchor/remote
 * facts no longer match, otherwise drop the file items at the replaced path and
 * record the identity replacement. Returns the (possibly filtered) file items so
 * the caller can keep its `fileItems` binding. Extracted verbatim from
 * `applyIdentityRenameActionsV2`（2026-10-16 第二期类内分解；块内两处 `continue;`
 * 改为 `return fileItems;`，其余逐字符未改）。
 */
function applyReconcileRemoteIdentityActionV2({
  action,
  state,
  localFiles,
  remoteFilesById,
  fileItems,
  deferredItems,
  identityReplacements,
}: ApplyReconcileRemoteIdentityActionInputV2): SyncPlanItem[] {
  const anchor = state.fileAnchorById.get(action.anchorId);
  const remote = remoteFilesById.get(action.remoteId);
  const local = localFiles.find(
    (entry) =>
      normalizeRemotePathKey(entry.path)
      === normalizeRemotePathKey(action.path),
  );
  if (
    !anchor
    || !anchor.remoteId
    || anchor.remoteId !== action.previousRemoteId
    || !remote
    || remote.eTag !== action.expectedRemoteETag
  ) {
    deferredItems.push({
      type: SyncActionType.RetryLater,
      path: action.path,
      reason: "reason.identityReplacement.verificationPending",
    });
    return fileItems;
  }
  const replacementPath = normalizeRemotePathKey(action.path);
  fileItems = fileItems.filter(
    (candidate) =>
      normalizeRemotePathKey(candidate.path) !== replacementPath
      && normalizeRemotePathKey(candidate.renameFrom ?? "")
        !== replacementPath,
  );
  identityReplacements.push({
    anchorId: action.anchorId,
    previousRemoteId: action.previousRemoteId,
    remoteId: action.remoteId,
    path: action.path,
    ...(local ? { local } : {}),
    remote,
    base: {
      path: anchor.lastPath,
      hash: anchor.contentHash,
      size: anchor.size,
      eTag: anchor.remoteETag ?? "",
    },
  });
  return fileItems;
}

function applyIdentityRenameActionsV2(args: {
  state: CanonicalPlannerStateV2;
  localFiles: readonly LocalFileEntry[];
  identityActions: readonly IdentityRenameActionV2[];
  includeFilePath: (path: string) => boolean;
  carriedFolderMoves: readonly { sourcePath: string; targetPath: string }[];
  emittedFolderMoves: readonly { sourcePath: string; targetPath: string }[];
  remoteFilesById: Map<string, RemoteFileEntry>;
  protectedRoots: Set<string>;
  fileItems: SyncPlanItem[];
  deferredItems: SyncPlanItem[];
  localFileMoveHints?: readonly LocalFolderMoveHintV1[];
  remoteIdentityMoves?: ReadonlyMap<string, { remoteId: string; path: string }>;
  cloudOnlyPaths?: readonly string[];
  cloudOnlyRemoteIds?: readonly string[];
}): {
  fileItems: SyncPlanItem[];
  identityItems: SyncPlanItem[];
  identityReplacements: CanonicalIdentityReplacementV2[];
  identityMoveVerifications: CanonicalIdentityMoveVerificationV2[];
} {
  const {
    state,
    localFiles,
    identityActions,
    includeFilePath,
    carriedFolderMoves,
    emittedFolderMoves,
    remoteFilesById,
    protectedRoots,
    deferredItems,
  } = args;
  let { fileItems } = args;
  const identityItems: SyncPlanItem[] = [];
  const identityReplacements: CanonicalIdentityReplacementV2[] = [];
  const identityMoveVerifications: CanonicalIdentityMoveVerificationV2[] = [];
  for (const action of identityActions) {
    if (action.type === "conflict" && !includeFilePath(action.path)) continue;
    if (
      action.type === "reconcile-remote-identity"
      && !includeFilePath(action.path)
    ) continue;
    if (
      action.type !== "conflict"
      && action.type !== "reconcile-remote-identity"
      && (
        !includeFilePath(action.fromPath)
        || !includeFilePath(action.toPath)
      )
    ) continue;
    if (
      "fromPath" in action
      && isFileMoveCarriedByFolderMove(
        action.fromPath,
        action.toPath,
        carriedFolderMoves,
      )
    ) continue;
    if (
      "fromPath" in action
      && isFileSourceInsideMovedFolder(action.fromPath, emittedFolderMoves)
    ) {
      // The folder move emitted this round reprojects the committed subtree
      // before this file could execute. Defer the descendant's own relocation
      // to the next plan (the folder-move continuation or a later round),
      // which starts from the translated anchor path, and keep ordinary
      // decisions off both paths meanwhile. External files entering the moved
      // folder have a source outside it and stay in this plan unchanged.
      const heldPaths = new Set(
        [action.fromPath, action.toPath].map(normalizeRemotePathKey),
      );
      fileItems = fileItems.filter(
        (candidate) =>
          !heldPaths.has(normalizeRemotePathKey(candidate.path))
          && !heldPaths.has(
            normalizeRemotePathKey(candidate.renameFrom ?? ""),
          ),
      );
      continue;
    }
    if (action.type === "conflict") {
      fileItems = applyIdentityConflictActionV2({
        action,
        protectedRoots,
        fileItems,
        deferredItems,
        localFiles,
        remoteFilesById,
      });
      continue;
    }

    if (action.type === "verify-move-local") {
      fileItems = applyVerifyMoveLocalIdentityActionV2({
        action,
        state,
        localFiles,
        remoteFilesById,
        deferredItems,
        identityMoveVerifications,
        fileItems,
      });
      continue;
    }

    if (action.type === "reconcile-remote-identity") {
      fileItems = applyReconcileRemoteIdentityActionV2({
        action,
        state,
        localFiles,
        remoteFilesById,
        fileItems,
        deferredItems,
        identityReplacements,
      });
      continue;
    }

    const localPath = action.type === "move-remote"
      ? action.toPath
      : action.fromPath;
    const local = localFiles.find(
      (entry) =>
        normalizeRemotePathKey(entry.path)
        === normalizeRemotePathKey(localPath),
    );
    const remote = remoteFilesById.get(action.remoteId);
    if (!local || !remote) {
      deferredItems.push({
        type: SyncActionType.FolderDeferred,
        path: action.toPath,
        reason: "reason.identityMove.factsChanged",
      });
      continue;
    }
    const movedPaths = new Set(
      [action.fromPath, action.toPath].map(normalizeRemotePathKey),
    );
    fileItems = fileItems.filter(
      (candidate) =>
        !movedPaths.has(normalizeRemotePathKey(candidate.path))
        && !movedPaths.has(
          normalizeRemotePathKey(candidate.renameFrom ?? ""),
        ),
    );
    identityItems.push(action.type === "move-remote"
      ? {
          type: SyncActionType.RenameRemote,
          path: action.toPath,
          renameFrom: action.fromPath,
          targetParentRemoteId: action.newParentId,
          local,
          remote,
          baseEtag: action.expectedRemoteETag,
        }
      : {
          type: SyncActionType.MoveLocalFile,
          path: action.toPath,
          renameFrom: action.fromPath,
          local,
          remote,
        });
  }
  return {
    fileItems,
    identityItems,
    identityReplacements,
    identityMoveVerifications,
  };
}

/**
 * Verify common file state below an unanchored shared-folder leaf without
 * authorizing any file or folder action. The caller may publish only returned
 * base upserts, then rebuild the canonical candidate from the new envelope.
 */
export async function finalizeUnanchoredFolderEvidenceV2(
  input: FinalizeCanonicalPlanInputV2,
): Promise<Pick<
  FinalizedCanonicalPlanV2,
  "baseUpserts" | "contentVerification"
>> {
  if (
    input.candidate.status !== "planned"
    || input.candidate.unanchoredDescendantEvidence.length === 0
  ) {
    return {
      baseUpserts: [],
      contentVerification: emptyContentVerification(),
    };
  }
  const finalized = await finalizeCanonicalPlanCandidateV2({
    ...input,
    candidate: {
      ...input.candidate,
      items: input.candidate.unanchoredDescendantEvidence.map(clonePlanItem),
      identityReplacements: [],
      identityMoveVerifications: [],
    },
  });
  return {
    baseUpserts: finalized.baseUpserts,
    contentVerification: finalized.contentVerification,
  };
}

/**
 * Finalize plan-time policy against the exact candidate revision.
 *
 * The caller supplies only the byte-download adapter. Candidate selection,
 * evidence reuse, download budget, automatic delete projection, decision
 * tokens and the change threshold are owned here.
 */
interface SelectContentVerificationCandidatesInputV2 {
  items: SyncPlanItem[];
  baseByPath: ReadonlyMap<string, Parameters<typeof resolveContentEquality>[0]["base"]>;
  pendingByPath: ReadonlyMap<string, Parameters<typeof contentDifferenceReceiptMatches>[0]>;
  input: Parameters<typeof finalizeCanonicalPlanCandidateV2>[0];
  remainingDownloadBudget: number;
}

interface SelectedContentVerificationCandidatesV2 {
  candidates: SyncPlanItem[];
  evidenceCandidates: SyncPlanItem[];
  downloadCandidates: SyncPlanItem[];
  selectedCandidates: SyncPlanItem[];
}

/**
 * Pick the conflict candidates whose content equality is worth verifying: the
 * ones with unknown equality (minus those a pending receipt already explains,
 * whose receipt is stamped onto the item), the evidence-only subset, and the
 * budgeted download subset that follows. Extracted verbatim from
 * `finalizeCanonicalPlanCandidateV2`（2026-10-16 第二期类内分解，逐 token 等价）。
 */
function selectContentVerificationCandidatesV2({
  items,
  baseByPath,
  pendingByPath,
  input,
  remainingDownloadBudget,
}: SelectContentVerificationCandidatesInputV2): SelectedContentVerificationCandidatesV2 {
  const candidates = items.filter((item) => {
    if (
      item.type !== SyncActionType.Conflict
      || (
        item.reason !== PLAN_REASON.newFileBothSides
        && item.reason !== PLAN_REASON.bothSidesModified
      )
      || !item.local
      || !item.remote
      || item.local.size !== item.remote.size
    ) {
      return false;
    }
    const equality = resolveContentEquality({
      local: item.local,
      remote: item.remote,
      base: baseByPath.get(item.path),
      verifiedRemoteHash: input.verifiedRemoteContentHashesById
        ?.get(item.remote.driveId),
    });
    if (equality.status !== "unknown") return true;
    const receipt = pendingByPath.get(item.path);
    if (contentDifferenceReceiptMatches(
      receipt,
      item.local,
      item.remote,
    )) {
      item.contentComparison = receipt;
      return false;
    }
    return true;
  });
  const evidenceCandidates = candidates.filter((item) =>
    resolveContentEquality({
      local: item.local!,
      remote: item.remote!,
      base: baseByPath.get(item.path),
      verifiedRemoteHash: input.verifiedRemoteContentHashesById
        ?.get(item.remote!.driveId),
    }).status !== "unknown");
  const evidencePaths = new Set(
    evidenceCandidates.map((item) => item.path),
  );
  const maxDownloads = input.baselineReconstructionIncomplete
    ? candidates.length
    : remainingDownloadBudget;
  const downloadCandidates = candidates
    .filter((item) => !evidencePaths.has(item.path))
    .slice(0, maxDownloads);
  const selectedCandidates = [
    ...evidenceCandidates,
    ...downloadCandidates,
  ];

  return {
    candidates,
    evidenceCandidates,
    downloadCandidates,
    selectedCandidates,
  };
}

interface VerificationPrefetchInputV2 {
  downloadCandidates: SyncPlanItem[];
  input: Parameters<typeof finalizeCanonicalPlanCandidateV2>[0];
}

/**
 * Knife-1 (2026-09-08, carrier `20260908-1331`): planner-stage
 * downloadUrl refresh for exactly the budgeted verification download set.
 * Called at most once per candidate set, before any content download below;
 * fail-open — a missing or throwing hook leaves every URL unset so the
 * per-file waterfall refresh behaves exactly as before batching. Extracted
 * verbatim from `finalizeCanonicalPlanCandidateV2`（2026-10-16 第二期类内分解，
 * 逐 token 等价）。
 */
async function refreshVerificationDownloadUrlsV2({
  downloadCandidates,
  input,
}: VerificationPrefetchInputV2): Promise<void> {
  if (downloadCandidates.length > 0 && input.refreshVerificationDownloadUrls) {
    try {
      await input.refreshVerificationDownloadUrls(downloadCandidates);
    } catch {
      // Fail-open by contract: never let an optimization hook change the
      // verification outcome; unrefreshed items keep the per-file waterfall.
    }
  }
}

/**
 * Knife-2 (2026-09-08, carrier `20260908-1331`): bounded
 * read-only overlap for the conflict-candidate verification downloads.
 * downloadCandidates is the exact budgeted set the loop below downloads
 * (every member has unknown equality by construction), so we may prefetch
 * them in windows of at most maxFiles files / maxBytes bytes while the
 * per-item decision loop below stays serial and consumes results in its
 * original order. Fail-open: a missing window keeps strictly serial
 * verification downloads (today's behavior); a member missing from the
 * prefetch map falls back to the original serial await. Extracted verbatim from
 * `finalizeCanonicalPlanCandidateV2`（2026-10-16 第二期类内分解，逐 token 等价）。
 */
async function prefetchVerificationDownloadHashesV2({
  downloadCandidates,
  input,
}: VerificationPrefetchInputV2): Promise<
  Map<string, { hash: string } | { error: unknown }>
> {
  const downloadWindow = input.verificationDownloadWindow;
  const prefetchedDownloadHashes = new Map<
    string,
    { hash: string } | { error: unknown }
  >();
  if (
    downloadWindow
    && downloadWindow.maxFiles >= 1
    && downloadWindow.maxBytes >= 1
    && downloadCandidates.length > 1
  ) {
    const windowMembers: SyncPlanItem[] = [];
    let windowBytes = 0;
    let prefetchedCount = 0;
    const flushWindow = async (): Promise<void> => {
      if (windowMembers.length === 0) return;
      await Promise.all(windowMembers.map(async (item, inside) => {
        try {
          const hash = await input.resolveRemoteContentHash(item, {
            current: prefetchedCount + inside + 1,
            total: downloadCandidates.length,
          });
          prefetchedDownloadHashes.set(item.path, { hash });
        } catch (error) {
          prefetchedDownloadHashes.set(item.path, { error });
        }
      }));
      prefetchedCount += windowMembers.length;
      windowMembers.length = 0;
      windowBytes = 0;
    };
    for (const item of downloadCandidates) {
      const bytes = item.remote?.size ?? item.local?.size ?? 0;
      if (
        windowMembers.length >= downloadWindow.maxFiles
        || (windowMembers.length > 0 && windowBytes + bytes > downloadWindow.maxBytes)
      ) {
        await flushWindow();
      }
      windowMembers.push(item);
      windowBytes += bytes;
    }
    await flushWindow();
  }

  return prefetchedDownloadHashes;
}

export async function finalizeCanonicalPlanCandidateV2(
  input: FinalizeCanonicalPlanInputV2,
): Promise<FinalizedCanonicalPlanV2> {
  validateEnvelope(input.envelope);
  assertCandidateMatchesEnvelope(input.candidate, input.envelope);
  if (input.candidate.status !== "planned") {
    return {
      ...input.candidate,
      items: [],
      baseUpserts: [],
      contentVerification: emptyContentVerification(),
      requiresThresholdConfirmation: false,
    };
  }

  let items = input.candidate.items.map(clonePlanItem);
  const includeAll = () => true;
  const baseByPath = new Map(
    projectCanonicalFileFactsV2(input.envelope, includeAll)
      .baseEntries
      .map((entry) => [entry.path, entry]),
  );
  const pendingByPath = new Map(
    (input.pendingContentComparisons ?? []).map((entry) => [
      entry.path,
      entry.contentComparison,
    ]),
  );
  const identityResults: ContentVerificationResultV2[] = [];
  const identityBaseUpserts: BaseFileEntry[] = [];
  const identityItems: SyncPlanItem[] = [];
  const identityReplacements =
    input.candidate.identityReplacements ?? [];
  const identityMoveVerifications =
    input.candidate.identityMoveVerifications ?? [];
  let identityCachedEvidence = 0;
  let identityDownloads = 0;
  let remainingDownloadBudget = input.baselineReconstructionIncomplete
    ? Number.POSITIVE_INFINITY
    : 10;
  const oneWay = (input.syncDirection ?? DEFAULT_SYNC_DIRECTION) === "one-way";
  // 2026-11-28 B：路径身份云端的单向同步保留云端删除确认行。执行器从
  // `profile.identity` 显式传入；规划器不再读后端种类。
  const pathIdentityRemoteDeletesNeedConfirmation =
    input.pathIdentityRemoteDeletesNeedConfirmation === true;

  const identityCandidateCount =
    identityMoveVerifications.length + identityReplacements.length;
  const identityProgressTotal = Math.min(
    identityCandidateCount,
    input.baselineReconstructionIncomplete
      ? identityCandidateCount
      : 10,
  );

  for (const verification of identityMoveVerifications) {
    const counters = await settleIdentityMoveVerificationV2({
      verification,
      cachedRemoteContentHashesById: input.verifiedRemoteContentHashesById,
      resolveRemoteContentHash: input.resolveRemoteContentHash,
      identityItems,
      identityResults,
      identityProgressTotal,
      identityCachedEvidence,
      identityDownloads,
      remainingDownloadBudget,
    });
    identityCachedEvidence = counters.identityCachedEvidence;
    identityDownloads = counters.identityDownloads;
    remainingDownloadBudget = counters.remainingDownloadBudget;
  }

  for (const replacement of identityReplacements) {
    const counters = await settleIdentityReplacementVerificationV2({
      replacement,
      pendingByPath,
      verifiedRemoteContentHashesById: input.verifiedRemoteContentHashesById,
      resolveRemoteContentHash: input.resolveRemoteContentHash,
      configDir: input.configDir,
      identityItems,
      identityBaseUpserts,
      identityResults,
      identityProgressTotal,
      identityCachedEvidence,
      identityDownloads,
      remainingDownloadBudget,
    });
    identityCachedEvidence = counters.identityCachedEvidence;
    identityDownloads = counters.identityDownloads;
    remainingDownloadBudget = counters.remainingDownloadBudget;
  }

  // Self-sync ordering runs after identity settlement has produced its own
  // conflict rows but before content verification and decision-token binding:
  // an ordered pair must not spend the verification budget downloading 2.3 MB
  // of main.js only to be rewritten afterwards. Apply preserves order/length,
  // so the combined array can be split back into its two owners.
  if (input.resolveSelfSyncBundleConflict) {
    try {
      const combined = [...identityItems, ...items];
      const resolution = await input.resolveSelfSyncBundleConflict(combined);
      if (resolution) {
        const resolved = applySelfSyncBundleResolutionV2(
          combined,
          resolution,
        );
        const identityCount = identityItems.length;
        identityItems.splice(
          0,
          identityCount,
          ...resolved.slice(0, identityCount),
        );
        items = resolved.slice(identityCount);
      }
    } catch {
      // Ordering is an aid, never an authority that can block the round:
      // any fetch/parse failure leaves the ordinary conflict rows intact.
    }
  }

  const {
    candidates,
    evidenceCandidates,
    downloadCandidates,
    selectedCandidates,
  } = selectContentVerificationCandidatesV2({
    items,
    baseByPath,
    pendingByPath,
    input,
    remainingDownloadBudget,
  });
  await refreshVerificationDownloadUrlsV2({ downloadCandidates, input });
  const prefetchedDownloadHashes = await prefetchVerificationDownloadHashesV2({
    downloadCandidates,
    input,
  });
  const falseConflicts = new Set<string>();
  const baseUpserts: BaseFileEntry[] = [...identityBaseUpserts];
  const results: ContentVerificationResultV2[] = [];

  for (let index = 0; index < selectedCandidates.length; index++) {
    await settleSelectedCandidateVerificationV2({
      index,
      selectedCandidates,
      baseByPath,
      verifiedRemoteContentHashesById: input.verifiedRemoteContentHashesById,
      prefetchedDownloadHashes,
      resolveRemoteContentHash: input.resolveRemoteContentHash,
      falseConflicts,
      baseUpserts,
      results,
    });
  }

  // One-sided `localDeletedRemoteModified` conflicts cannot enter the ordinary
  // selector (they have no local entry). Verify them against the base with the
  // budget the both-sides pass left over: equal bytes mean the remote only
  // changed its version, so the ordinary local-deletion delete is safe; a
  // different or unprovable payload keeps the user decision.
  const remoteOnlyDeletes = new Set<string>();
  let remoteOnlyCandidateCount = 0;
  let remoteOnlyEvidenceCount = 0;
  let remoteOnlyDownloadCount = 0;
  if (!oneWay) {
    const remoteOnly = selectRemoteOnlyConflictVerificationCandidatesV2({
      items,
      baseByPath,
      pendingByPath,
      configDir: input.configDir,
      verifiedRemoteContentHashesById: input.verifiedRemoteContentHashesById,
      remainingDownloadBudget: input.baselineReconstructionIncomplete
        ? Number.POSITIVE_INFINITY
        : Math.max(0, remainingDownloadBudget - downloadCandidates.length),
    });
    remoteOnlyCandidateCount = remoteOnly.candidates.length;
    remoteOnlyEvidenceCount = remoteOnly.evidenceCandidates.length;
    remoteOnlyDownloadCount = remoteOnly.downloadCandidates.length;
    const remoteOnlySelected = [
      ...remoteOnly.evidenceCandidates,
      ...remoteOnly.downloadCandidates,
    ];
    await refreshVerificationDownloadUrlsV2({
      downloadCandidates: remoteOnly.downloadCandidates,
      input,
    });
    const remoteOnlyPrefetched = await prefetchVerificationDownloadHashesV2({
      downloadCandidates: remoteOnly.downloadCandidates,
      input,
    });
    for (let index = 0; index < remoteOnlySelected.length; index++) {
      await settleRemoteOnlyConflictVerificationV2({
        index,
        selectedCandidates: remoteOnlySelected,
        baseByPath,
        verifiedRemoteContentHashesById: input.verifiedRemoteContentHashesById,
        prefetchedDownloadHashes: remoteOnlyPrefetched,
        resolveRemoteContentHash: input.resolveRemoteContentHash,
        remoteOnlyDeletes,
        results,
      });
    }
  }

  if (falseConflicts.size > 0) {
    items = items.filter((item) => !falseConflicts.has(item.path));
  }
  if (remoteOnlyDeletes.size > 0) {
    items = items.flatMap((item): SyncPlanItem[] => {
      if (item.type !== SyncActionType.Conflict
        || !remoteOnlyDeletes.has(item.path)) return [item];
      return [{
        type: SyncActionType.DeleteRemote,
        path: item.path,
        remote: item.remote,
        reason: "reason.fileDeletedLocally",
      }];
    });
  }
  items = [...identityItems, ...items];
  // 片①／片② 单向同步的单一挂点：改写与抑制都必须发生在决策令牌绑定
  // （bindCanonicalDecisionTokensV2）与审阅影响计数
  // （shouldPauseCanonicalPlanForReviewV2）之前，被拦掉的动作既不产生令牌也不
  // 抬高审阅门槛。顺序＝先把本机改动/无基线同名改写成"留副本＋云端接管"的下载
  // （片②），再丢弃其余出站动作（片①）。单向模式下删除跟随默认强制恒开——
  // 文件级口径即 `autoDeleteLocalFiles = true` 的等效行为；路径身份云端
  // （WebDAV）例外：保留确认行，见下方 2026-11-28 B。
  if (oneWay) {
    items = applyOneWayLocalOnlyCopyPlan(items, input.configDir, "easy-sync", await input.resolveLineEndingEquivalentPaths?.(items));
    items = applyOneWayLocalDeletedPullBackPlan(items, input.configDir);
    items = suppressOutboundUserContentActions(items, input.configDir);
    // W2b-2：身份账本未确认时，单向的「云端删除强制跟随」同样不成立——该模式
    // 的语义是「本机镜像云端」，而镜像的前提是知道哪个远端路径对应哪个身份。
    // 账本刚重建（uuid 全换）时按强制跟随执行，等于把「另一台设备改了名」
    // 直接翻译成本机删除。此时保留确认行，用户看过一次成功同步后自动恢复。
    // 判据是独立的 `identityConfirmed`：单向的强制跟随本来就不依赖用户设置，
    // 拿那个设置当条件会把「设置关着」误判成「身份未确认」。
    if (input.identityConfirmed !== false) {
      // 2026-11-28 B：路径身份云端（WebDAV）的单向同步不强制跟随删除——
      // 云端删除保留确认行（复用双向的待确认删除）。改名因此只会变成
      // 「旧路径待确认删除 + 新路径下载」，不会被无确认地翻译成本机删除。
      if (!pathIdentityRemoteDeletesNeedConfirmation) {
        items = forceRemoteFolderDeleteFollow(items, input.configDir);
      }
    }
  }
  // Two-way mode: the same-content-copy identity hold is a wait, not a user
  // decision. Keep the internal placeholder through the identity layer (the
  // old-path decision is what keeps the copies' uploads from being blocked),
  // then drop only the visible conflict from the finalized plan. One-way keeps
  // the item above so it can still be rewritten to the pull-back download.
  // The next ordinary round either sees the copies anchored (`DeleteRemote`)
  // or recreates the same silent hold when their uploads have not committed.
  if (!oneWay) {
    items = items.filter((item) =>
      !(item.type === SyncActionType.Conflict
        && item.reason === PLAN_REASON.renameIdentityAmbiguous)
    );
    items = suppressParentUnavailableWhenParentCreated(items);
  }
  const identityConfirmed = input.identityConfirmed !== false;
  // 2026-11-28 B：路径身份的单向同步始终保留云端删除确认行；此时也不再需要
  // 「排除块例外」的 preserve 回调——策略本身就不会把确认翻成自动删除。
  const forceOneWayDeleteFollow = oneWay
    && identityConfirmed
    && !pathIdentityRemoteDeletesNeedConfirmation;
  items = applyAutomaticHandlingPolicy(
    items,
    // W2b-2：身份账本未确认时，无论模式与设置如何都不把「云端删除」翻成
    // 「删本机文件」——路径消失不足以证明本机这份文件是被删的，而不是被
    // 另一台设备改名。确认行保留，用户看到一次成功同步后自动恢复。
    forceOneWayDeleteFollow
      ? { ...input.automaticHandlingPolicy, autoDeleteLocalFiles: true }
      : oneWay || !identityConfirmed
        ? { ...input.automaticHandlingPolicy, autoDeleteLocalFiles: false }
        : input.automaticHandlingPolicy,
    input.configDir,
    // 排除块的"本机跟随云端删除"仍按双向裁决（配置白名单目录 owner 也在内）：
    // 强制跟随只落在模式自己的范围上，与上面的目录标记同一判定。
    forceOneWayDeleteFollow
      ? (path) => isExcludedFromOneWaySyncPath(path, input.configDir)
      : undefined,
  );
  items = bindCanonicalDecisionTokensV2(items, {
    envelope: input.envelope,
    vaultName: input.vaultName,
    accountId: input.accountId,
  });
  const requiresThresholdConfirmation =
    shouldPauseCanonicalPlanForReviewV2(
      summarizeCanonicalPlanReviewV2(items).impactCount,
      input.candidate.lastTotalFiles,
    );

  return {
    ...input.candidate,
    items,
    baseUpserts,
    contentVerification: {
      candidates:
        identityCandidateCount
        + candidates.length
        + remoteOnlyCandidateCount,
      cachedEvidence:
        identityCachedEvidence
        + evidenceCandidates.length
        + remoteOnlyEvidenceCount,
      downloads:
        identityDownloads
        + downloadCandidates.length
        + remoteOnlyDownloadCount,
      skippedDownloads:
        identityCandidateCount
        - identityCachedEvidence
        - identityDownloads
        + candidates.length
        - evidenceCandidates.length
        - downloadCandidates.length
        + remoteOnlyCandidateCount
        - remoteOnlyEvidenceCount
        - remoteOnlyDownloadCount,
      results: [...identityResults, ...results],
    },
    requiresThresholdConfirmation,
  };
}

/** Cached remote content hashes by drive id, as supplied by the caller. */
type VerifiedRemoteContentHashesByIdV2 =
  FinalizeCanonicalPlanInputV2["verifiedRemoteContentHashesById"];
/** Budgeted content-hash download adapter, as supplied by the caller. */
type ResolveRemoteContentHashV2 =
  FinalizeCanonicalPlanInputV2["resolveRemoteContentHash"];

/** Download-counter snapshot returned by one identity verification pass. */
interface IdentityVerificationCountersV2 {
  identityCachedEvidence: number;
  identityDownloads: number;
  remainingDownloadBudget: number;
}

/**
 * Settle one identity replacement against the current content evidence: a
 * persisted difference receipt, the recorded hash, the verified-hash lookup
 * or one budgeted download decide equality, then the replacement becomes a
 * base upsert or a download/delete/conflict action. The caller's containers
 * are threaded by reference; the returned counter snapshot replaces the
 * caller's bindings.
 */
async function settleIdentityReplacementVerificationV2(args: {
  replacement: CanonicalIdentityReplacementV2;
  pendingByPath: ReadonlyMap<string, ContentComparisonReceiptV1 | undefined>;
  verifiedRemoteContentHashesById: VerifiedRemoteContentHashesByIdV2;
  resolveRemoteContentHash: ResolveRemoteContentHashV2;
  configDir: string;
  identityItems: SyncPlanItem[];
  identityBaseUpserts: BaseFileEntry[];
  identityResults: ContentVerificationResultV2[];
  identityProgressTotal: number;
  identityCachedEvidence: number;
  identityDownloads: number;
  remainingDownloadBudget: number;
}): Promise<IdentityVerificationCountersV2> {
  const {
    replacement,
    pendingByPath,
    verifiedRemoteContentHashesById,
    resolveRemoteContentHash,
    configDir,
    identityItems,
    identityBaseUpserts,
    identityResults,
    identityProgressTotal,
  } = args;
  let {
    identityCachedEvidence,
    identityDownloads,
    remainingDownloadBudget,
  } = args;
  const counters = (): IdentityVerificationCountersV2 => ({
    identityCachedEvidence,
    identityDownloads,
    remainingDownloadBudget,
  });

  const pendingReceipt = pendingByPath.get(replacement.path);
  let remoteHash = replacement.remote.sha256Hash?.toLowerCase();
  let proof: ContentEqualityProof = remoteHash
    ? "remoteSha256"
    : "insufficientEvidence";
  if (!remoteHash) {
    remoteHash = verifiedRemoteContentHashesById
      ?.get(replacement.remote.driveId)
      ?.toLowerCase();
    if (remoteHash) proof = "verifiedRemoteReceipt";
  }
  let downloadedThisRound = false;
  if (
    !remoteHash
    && replacement.local
    && contentDifferenceReceiptMatches(
      pendingReceipt,
      replacement.local,
      replacement.remote,
    )
  ) {
    remoteHash = pendingReceipt!.remoteHash.toLowerCase();
    proof = "downloadedSha256";
  }
  if (remoteHash) {
    identityCachedEvidence++;
  } else if (remainingDownloadBudget > 0) {
    remainingDownloadBudget--;
    identityDownloads++;
    downloadedThisRound = true;
    try {
      remoteHash = (
        await resolveRemoteContentHash({
          type: SyncActionType.Conflict,
          path: replacement.path,
          local: replacement.local,
          remote: replacement.remote,
          reason: "reason.identityReplacement.verificationPending",
        }, {
          current: identityDownloads,
          total: identityProgressTotal,
        })
      ).toLowerCase();
      proof = "downloadedSha256";
    } catch (error) {
      identityItems.push(identityReplacementPendingItem(replacement.path));
      identityResults.push({
        path: replacement.path,
        outcome: "failed",
        downloaded: true,
        error: describeError(error),
      });
      return counters();
    }
  } else {
    identityItems.push(identityReplacementPendingItem(replacement.path));
    return counters();
  }

  const decision = classifyIdentityReplacementV2(
    replacement,
    remoteHash,
    configDir,
  );
  if ("baseUpsert" in decision) {
    identityBaseUpserts.push(decision.baseUpsert);
  } else {
    identityItems.push(decision.item);
  }
  identityResults.push({
    path: replacement.path,
    outcome: remoteHash === replacement.base.hash
      && replacement.remote.size === replacement.base.size
      ? "equal"
      : "different",
    proof,
    downloaded: downloadedThisRound,
  });
  return counters();
}

/**
 * Settle one selected conflict candidate: reuse a prefetched hash or run the
 * one budgeted download, then record a false-conflict base upsert, a
 * difference receipt on the planner-owned clone, or a failed result. The
 * caller's containers are threaded by reference and no binding is
 * reassigned, so this phase has no value to return.
 */
async function settleSelectedCandidateVerificationV2(args: {
  index: number;
  selectedCandidates: readonly SyncPlanItem[];
  baseByPath: ReadonlyMap<string, BaseFileEntry>;
  verifiedRemoteContentHashesById: VerifiedRemoteContentHashesByIdV2;
  prefetchedDownloadHashes: ReadonlyMap<
    string,
    { hash: string } | { error: unknown }
  >;
  resolveRemoteContentHash: ResolveRemoteContentHashV2;
  falseConflicts: Set<string>;
  baseUpserts: BaseFileEntry[];
  results: ContentVerificationResultV2[];
}): Promise<void> {
  const {
    index,
    selectedCandidates,
    baseByPath,
    verifiedRemoteContentHashesById,
    prefetchedDownloadHashes,
    resolveRemoteContentHash,
    falseConflicts,
    baseUpserts,
    results,
  } = args;

  const item = selectedCandidates[index];
  const local = item.local!;
  const remote = item.remote!;
  let equality = resolveContentEquality({
    local,
    remote,
    base: baseByPath.get(item.path),
    verifiedRemoteHash: verifiedRemoteContentHashesById
      ?.get(remote.driveId),
  });
  let downloadedHash: string | undefined;
  try {
    if (equality.status === "unknown") {
      const prefetched = prefetchedDownloadHashes.get(item.path);
      if (prefetched) {
        if ("error" in prefetched) {
          const failure = prefetched.error;
          throw failure instanceof Error
            ? failure
            : new Error(String(failure));
        }
        downloadedHash = prefetched.hash;
      } else {
        downloadedHash = await resolveRemoteContentHash(item, {
          current: index + 1,
          total: selectedCandidates.length,
        });
      }
      equality = resolveContentEquality({
        local,
        remote,
        base: baseByPath.get(item.path),
        downloadedHash,
      });
    }
    if (equality.status === "equal") {
      falseConflicts.add(item.path);
      baseUpserts.push({
        path: item.path,
        hash: local.hash,
        size: local.size,
        eTag: remote.eTag,
      });
    } else if (downloadedHash) {
      item.contentComparison = createContentDifferenceReceipt(
        local,
        remote,
        downloadedHash,
      );
    }
    results.push({
      path: item.path,
      outcome: equality.status === "equal" ? "equal" : "different",
      proof: equality.proof,
      downloaded: downloadedHash !== undefined,
    });
  } catch (error) {
    results.push({
      path: item.path,
      outcome: "failed",
      downloaded: downloadedHash !== undefined,
      error: describeError(error),
    });
  }
}

interface RemoteOnlyConflictVerificationSelectionV2 {
  candidates: SyncPlanItem[];
  evidenceCandidates: SyncPlanItem[];
  downloadCandidates: SyncPlanItem[];
}

/**
 * Remote-only conflicts (`localDeletedRemoteModified`) have no local entry, so
 * the ordinary equality selector cannot see them. Select them separately: a
 * remote hash (or a verified receipt) is zero-cost evidence; the rest may use
 * the download budget that the both-sides verification left over. A pending
 * difference receipt is bound to the base version and the exact remote
 * version, so an already-proven difference is not downloaded again.
 */
function selectRemoteOnlyConflictVerificationCandidatesV2(args: {
  items: SyncPlanItem[];
  baseByPath: ReadonlyMap<string, BaseFileEntry>;
  pendingByPath: ReadonlyMap<
    string,
    Parameters<typeof contentDifferenceReceiptMatches>[0]
  >;
  configDir: string;
  verifiedRemoteContentHashesById: ReadonlyMap<string, string> | undefined;
  remainingDownloadBudget: number;
}): RemoteOnlyConflictVerificationSelectionV2 {
  const candidates: SyncPlanItem[] = [];
  for (const item of args.items) {
    if (
      item.type !== SyncActionType.Conflict
      || item.reason !== PLAN_REASON.localDeletedRemoteModified
      || item.local
      || !item.remote
    ) continue;
    if (isObsidianManagedConfigPath(item.path, args.configDir)) continue;
    if (isAtOrBelowPath(item.path, `${args.configDir}/plugins`)) continue;
    const base = args.baseByPath.get(item.path);
    if (!base) continue;
    if (contentDifferenceReceiptMatches(
      args.pendingByPath.get(item.path),
      base,
      item.remote,
    )) continue;
    candidates.push(item);
  }
  const evidenceCandidates = candidates.filter((item) =>
    Boolean(
      item.remote!.sha256Hash
      ?? args.verifiedRemoteContentHashesById?.get(item.remote!.driveId),
    ));
  const evidencePaths = new Set(evidenceCandidates.map((item) => item.path));
  const downloadCandidates = candidates
    .filter((item) => !evidencePaths.has(item.path))
    .slice(0, args.remainingDownloadBudget);
  return { candidates, evidenceCandidates, downloadCandidates };
}

/**
 * Settle one remote-only conflict: equal bytes against the base mean the
 * remote did not really change, so the ordinary local-deletion delete is safe
 * and the conflict is replaced in the same round. Different or unprovable
 * bytes keep the conflict; a downloaded difference is stamped on the item so
 * the next round does not pay for the same comparison again.
 */
async function settleRemoteOnlyConflictVerificationV2(args: {
  index: number;
  selectedCandidates: readonly SyncPlanItem[];
  baseByPath: ReadonlyMap<string, BaseFileEntry>;
  verifiedRemoteContentHashesById: ReadonlyMap<string, string> | undefined;
  prefetchedDownloadHashes: ReadonlyMap<
    string,
    { hash: string } | { error: unknown }
  >;
  resolveRemoteContentHash: FinalizeCanonicalPlanInputV2["resolveRemoteContentHash"];
  remoteOnlyDeletes: Set<string>;
  results: ContentVerificationResultV2[];
}): Promise<void> {
  const item = args.selectedCandidates[args.index];
  const base = args.baseByPath.get(item.path);
  const remote = item.remote;
  if (!base || !remote) return;
  let downloadedHash: string | undefined;
  try {
    let equality: "equal" | "different";
    const knownHash = remote.sha256Hash
      ?? args.verifiedRemoteContentHashesById?.get(remote.driveId);
    if (knownHash) {
      equality = remote.size === base.size
        && knownHash.toLowerCase() === base.hash.toLowerCase()
        ? "equal"
        : "different";
    } else {
      const prefetched = args.prefetchedDownloadHashes.get(item.path);
      if (prefetched) {
        if ("error" in prefetched) {
          throw prefetched.error instanceof Error
            ? prefetched.error
            : new Error(String(prefetched.error));
        }
        downloadedHash = prefetched.hash;
      } else {
        downloadedHash = await args.resolveRemoteContentHash(item, {
          current: args.index + 1,
          total: args.selectedCandidates.length,
        });
      }
      equality = remote.size === base.size
        && downloadedHash.toLowerCase() === base.hash.toLowerCase()
        ? "equal"
        : "different";
    }
    if (equality === "equal") {
      args.remoteOnlyDeletes.add(item.path);
    } else if (downloadedHash) {
      item.contentComparison = createContentDifferenceReceipt(
        base,
        remote,
        downloadedHash,
      );
    }
    args.results.push({
      path: item.path,
      outcome: equality,
      proof: downloadedHash ? "downloadedSha256" : "remoteSha256",
      downloaded: downloadedHash !== undefined,
    });
  } catch (error) {
    args.results.push({
      path: item.path,
      outcome: "failed",
      downloaded: downloadedHash !== undefined,
      error: describeError(error),
    });
  }
}

/**
 * A planned folder create commits its own anchor in the same receipt
 * (`folder-state-reducer-v2`). When the file identity move is only waiting for
 * that parent, keep the wait internal; the next ordinary round sees the
 * anchored parent and emits the move. The folder create failure remains the
 * visible, actionable item.
 */
function suppressParentUnavailableWhenParentCreated(
  items: SyncPlanItem[],
): SyncPlanItem[] {
  const createdParents = new Set(
    items
      .filter((item) => item.type === SyncActionType.CreateLocalFolder
        || item.type === SyncActionType.CreateRemoteFolder)
      .map((item) => normalizeRemotePathKey(item.path)),
  );
  if (createdParents.size === 0) return items;
  return items.filter((item) => {
    if (item.type !== SyncActionType.FolderDeferred
      || item.reason !== PLAN_REASON.identityMoveParentUnavailable) return true;
    const parent = parentFolderPath(item.path);
    return parent === "" || !createdParents.has(normalizeRemotePathKey(parent));
  });
}

function classifyIdentityReplacementV2(
  replacement: CanonicalIdentityReplacementV2,
  remoteHash: string,
  configDir: string,
): { baseUpsert: BaseFileEntry } | { item: SyncPlanItem } {
  const { local, remote, base, path } = replacement;
  const normalizedRemoteHash = remoteHash.toLowerCase();
  const remoteMatchesBase =
    remote.size === base.size
    && normalizedRemoteHash === base.hash;
  const remoteWithHash: RemoteFileEntry = {
    ...remote,
    sha256Hash: normalizedRemoteHash,
  };

  if (!local) {
    if (isObsidianManagedConfigPath(path, configDir)) {
      return {
        item: {
          type: SyncActionType.Download,
          path,
          remote: remoteWithHash,
        },
      };
    }
    if (remoteMatchesBase) {
      return {
        item: {
          type: SyncActionType.DeleteRemote,
          path,
          remote: remoteWithHash,
          reason: "reason.fileDeletedLocally",
        },
      };
    }
    return {
      item: {
        type: SyncActionType.Conflict,
        path,
        remote: remoteWithHash,
        reason: "reason.localDeletedRemoteModified",
      },
    };
  }

  const localMatchesBase =
    local.hash === base.hash
    && local.size === base.size;
  const localMatchesRemote =
    local.hash === normalizedRemoteHash
    && local.size === remote.size;

  if (localMatchesRemote) {
    return {
      baseUpsert: {
        path,
        hash: local.hash,
        size: local.size,
        eTag: remote.eTag,
      },
    };
  }
  if (!localMatchesBase && remoteMatchesBase) {
    return {
      item: {
        type: SyncActionType.Upload,
        path,
        local,
        remote: remoteWithHash,
        baseEtag: remote.eTag,
      },
    };
  }
  if (localMatchesBase && !remoteMatchesBase) {
    return {
      item: {
        type: SyncActionType.Download,
        path,
        local,
        remote: remoteWithHash,
      },
    };
  }
  return {
    item: {
      type: SyncActionType.Conflict,
      path,
      local,
      remote: remoteWithHash,
      reason: "reason.bothSidesModified",
    },
  };
}

function identityReplacementPendingItem(path: string): SyncPlanItem {
  return {
    type: SyncActionType.FolderDeferred,
    path,
    reason: "reason.identityReplacement.verificationPending",
  };
}

type IdentityRenameConflictReasonV2 = Extract<
  IdentityRenameActionV2,
  { type: "conflict" }
>["reason"];

function identityMoveConflictReason(
  reason: IdentityRenameConflictReasonV2,
): PlanReason {
  switch (reason) {
    case "local-destination-occupied":
      return "reason.identityMove.localTargetOccupied";
    case "remote-destination-occupied":
      return "reason.identityMove.remoteTargetOccupied";
    case "remote-content-changed":
      return "reason.identityMove.contentChanged";
    case "both-paths-diverged":
      return "reason.identityMove.bothSidesChanged";
    case "local-identity-ambiguous":
      return "reason.identityMove.multipleCandidates";
    case "destination-parent-missing":
      return "reason.identityMove.parentUnavailable";
    default:
      return "reason.identityMove.deferred";
  }
}

/**
 * Seal the only executable V2 plan identity.
 *
 * Content-equality reads may legitimately add exact base anchors after the
 * candidate was finalized. That one transition is accepted only when the
 * committed envelope is exactly the state-controller projection of those
 * upserts and no surviving action overlaps the reconciled paths. Any other
 * revision change fails closed.
 */
export function sealCanonicalPlanV2(
  input: SealCanonicalPlanInputV2,
): SealedCanonicalPlanV2 {
  validateEnvelope(input.sourceEnvelope);
  validateEnvelope(input.committedEnvelope);
  assertCandidateMatchesEnvelope(input.finalized, input.sourceEnvelope);
  if (input.finalized.status !== "planned") {
    throw new Error("Rejected canonical plans cannot be sealed");
  }
  if (!sameEnvelopeScope(input.sourceEnvelope, input.committedEnvelope)) {
    throw new Error("Canonical plan scope changed before sealing");
  }

  const reconciledPaths = new Set(
    input.finalized.baseUpserts.map((entry) =>
      normalizeRemotePathKey(entry.path)),
  );
  for (const item of input.finalized.items) {
    if ([item.path, item.renameFrom]
      .filter((path): path is string => Boolean(path))
      .some((path) => reconciledPaths.has(normalizeRemotePathKey(path)))) {
      throw new Error(
        `Canonical plan still acts on a reconciled path: ${item.path}`,
      );
    }
    if (
      isFolderPlanAction(item.type)
      && [...reconciledPaths].some((path) =>
        isAtOrBelowPath(path, normalizeRemotePathKey(item.path))
        || (
          item.renameFrom !== undefined
          && isAtOrBelowPath(
            path,
            normalizeRemotePathKey(item.renameFrom),
          )
        ))
    ) {
      throw new Error(
        `Canonical folder action overlaps a reconciled path: ${item.path}`,
      );
    }
  }

  const baseEnvelope = upsertBaseStateEnvelopeV2(
    input.sourceEnvelope,
    input.finalized.baseUpserts,
    input.committedEnvelope.meta.committedAt,
    { advanceHistory: !input.unpublishedMigrationCandidate },
  );
  let expectedEnvelope = attachBaseAncestorHashesV2(
    input.sourceEnvelope,
    baseEnvelope,
    input.finalized.baseUpserts,
    input.ancestorHashesByPath ?? {},
    input.committedEnvelope.meta.committedAt,
  );
  if (input.unpublishedMigrationCandidate) {
    if (
      input.sourceEnvelope.meta.commitSeq !== 1
      || input.committedEnvelope.meta.commitSeq !== 1
      || JSON.stringify(input.sourceEnvelope.meta)
        !== JSON.stringify(input.committedEnvelope.meta)
    ) {
      throw new Error(
        "Unpublished migration reconciliation is not the first exact candidate",
      );
    }
    expectedEnvelope = {
      ...expectedEnvelope,
      meta: { ...input.sourceEnvelope.meta },
    };
  }
  if (!sameSealingEnvelope(expectedEnvelope, input.committedEnvelope)) {
    throw new Error(
      "Canonical plan source changed outside its verified base reconciliation",
    );
  }

  const preDecisionItems = orderCanonicalPlanItemsV2(input.finalized.items);
  const sourceCommitSeq = input.committedEnvelope.meta.commitSeq;
  const preDecisionReview = summarizeCanonicalPlanReviewV2(preDecisionItems);
  const preDecisionRequiresThresholdConfirmation =
    shouldPauseCanonicalPlanForReviewV2(
      preDecisionReview.impactCount,
      input.finalized.lastTotalFiles,
    );
  const preDecisionIdentity: CanonicalPlanIdentityV2 = {
    version: 3,
    scope: { ...input.committedEnvelope.scope },
    sourceCommitSeq,
    digest: canonicalPlanDigestV2({
      items: preDecisionItems,
      lastTotalFiles: input.finalized.lastTotalFiles,
      scope: input.committedEnvelope.scope,
      sourceCommitSeq,
    }),
  };
  const remotePathsPresent = new Set(
    canonicalPlannerStateFromEnvelopeV2(input.committedEnvelope)
      .remoteFiles.map((entry) => entry.path),
  );
  // Remote folder presence for folder-decision pruning. Use the current remote
  // index nodes, not the anchors: an anchor may outlive the remote folder it
  // once pointed at, and treating that stale anchor as "still present" would
  // keep a folder decision alive after both sides are gone.
  const committedPlannerState = canonicalPlannerStateFromEnvelopeV2(
    input.committedEnvelope,
  );
  const remoteFolderPathsPresent = new Set<string>();
  for (const [id, node] of committedPlannerState.remoteNodeById) {
    if (node.kind !== "folder") continue;
    const path = committedPlannerState.remotePathById.get(id);
    if (path) remoteFolderPathsPresent.add(path);
  }
  const decisionResult = applyLocalDeleteDecisions({
    items: preDecisionItems,
    decisions: input.localDeleteDecisions ?? [],
    localPathsPresent: input.localPathsPresent,
    remotePathsPresent,
    localFolderPathsPresent: input.localFolderPathsPresent,
    remoteFolderPathsPresent,
    decisionScope: input.decisionScope,
  });
  const items = orderCanonicalPlanItemsV2(decisionResult.items);
  const canonicalReview = summarizeCanonicalPlanReviewV2(items);
  const digest = canonicalPlanDigestV2({
    items,
    lastTotalFiles: input.finalized.lastTotalFiles,
    scope: input.committedEnvelope.scope,
    sourceCommitSeq,
  });
  return {
    ...input.finalized,
    sourceCommitSeq,
    scope: { ...input.committedEnvelope.scope },
    items,
    requiresThresholdConfirmation:
      shouldPauseCanonicalPlanForReviewV2(
        canonicalReview.impactCount,
        input.finalized.lastTotalFiles,
      ),
    canonicalIdentity: {
      version: 3,
      scope: { ...input.committedEnvelope.scope },
      sourceCommitSeq,
      digest,
    },
    canonicalReview,
    preDecisionIdentity,
    preDecisionRequiresThresholdConfirmation,
    appliedLocalDeleteDecisions: decisionResult.applied,
    localDeleteDecisionReport: {
      nextDecisions: decisionResult.nextDecisions,
      pruned: decisionResult.pruned,
      rejected: decisionResult.rejected,
      changed: decisionResult.changed,
    },
  };
}

export function canonicalPlanDigestV2(input: {
  items: readonly SyncPlanItem[];
  lastTotalFiles: number;
  scope: SyncScope;
  sourceCommitSeq: number;
}): string {
  return JSON.stringify({
    // 刀 5b（2026-11-02）：事实形状中性化（位置数组→定键对象）随升版 2→3。
    // 旧形状摘要字符串与新形状必然不等——这就是一次性重审的失效闸门。
    version: 3,
    sourceCommitSeq: input.sourceCommitSeq,
    scope: [
      input.scope.accountId,
      input.scope.driveId,
      input.scope.vaultFolderId,
      input.scope.filesRootId,
    ],
    lastTotalFiles: input.lastTotalFiles,
    items: input.items.map(canonicalPlanItemFactsV2),
  });
}

export function summarizeCanonicalPlanReviewV2(
  items: readonly SyncPlanItem[],
): CanonicalPlanReviewV2 {
  const counts = {
    uploads: 0,
    downloads: 0,
    folders: 0,
    deletes: 0,
    conflicts: 0,
    skipped: 0,
  };
  let localOnlyCopies = 0;
  let impactCount = 0;
  for (const item of items) {
    if (item.type === SyncActionType.Upload) counts.uploads++;
    if (item.type === SyncActionType.Download) counts.downloads++;
    // 片② 单向模式的留副本改写项：只有计划生产链会写这个标记，双向计划里恒为
    // 0——为 0 时不落字段，计数对象对所有非单向调用方保持原形状。
    if (item.localOnlyCopyKind !== undefined) localOnlyCopies++;
    if (
      item.type === SyncActionType.RecreateRemoteScope
      ||
      item.type === SyncActionType.CreateRemoteFolder
      || item.type === SyncActionType.CreateLocalFolder
      || item.type === SyncActionType.MoveRemoteFolder
      || item.type === SyncActionType.MoveLocalFolder
    ) counts.folders++;
    if (
      item.type === SyncActionType.DeleteRemote
      || item.type === SyncActionType.DeleteLocal
      || item.type === SyncActionType.ConfirmLocalDelete
      || item.type === SyncActionType.DeleteRemoteFolder
      || item.type === SyncActionType.DeleteLocalFolder
    ) counts.deletes++;
    if (item.type === SyncActionType.Conflict) counts.conflicts++;
    if (
      item.type === SyncActionType.SkipLargeFile
      || item.type === SyncActionType.SkipIgnoredPath
      || item.type === SyncActionType.SkipOneDriveInvalidName
    ) counts.skipped++;
    if (countsForCanonicalReviewImpact(item.type)) {
      impactCount += Math.max(1, item.reviewImpactCount ?? 1);
    }
  }
  return {
    counts: localOnlyCopies > 0 ? { ...counts, localOnlyCopies } : counts,
    impactCount,
  };
}

export function orderCanonicalPlanItemsV2(
  items: readonly SyncPlanItem[],
): SyncPlanItem[] {
  return items.map(clonePlanItem).sort((left, right) => {
    const priority = canonicalActionPriority(left.type)
      - canonicalActionPriority(right.type);
    if (priority !== 0) return priority;
    if (isFolderCreateAction(left.type) && isFolderCreateAction(right.type)) {
      const depth = folderPathDepth(left.path) - folderPathDepth(right.path);
      if (depth !== 0) return depth;
    }
    if (isFolderMoveAction(left.type) && isFolderMoveAction(right.type)) {
      const depth = folderPathDepth(left.renameFrom ?? left.path)
        - folderPathDepth(right.renameFrom ?? right.path);
      if (depth !== 0) return depth;
    }
    if (isFolderDeleteAction(left.type) && isFolderDeleteAction(right.type)) {
      const depth = folderPathDepth(right.path) - folderPathDepth(left.path);
      if (depth !== 0) return depth;
    }
    return normalizeRemotePathKey(left.path).localeCompare(
      normalizeRemotePathKey(right.path),
    ) || left.type.localeCompare(right.type)
      || (left.renameFrom ?? "").localeCompare(right.renameFrom ?? "");
  });
}

function projectCanonicalFileFactsV2(
  envelope: SyncStateEnvelopeV2,
  includeFilePath: (path: string) => boolean,
): {
  remoteEntries: RemoteFileEntry[];
  baseEntries: BaseFileEntry[];
} {
  return projectCanonicalFileFactsFromStateV2(
    canonicalPlannerStateFromEnvelopeV2(envelope),
    includeFilePath,
  );
}

function projectCanonicalFileFactsFromStateV2(
  state: CanonicalPlannerStateV2,
  includeFilePath: (path: string) => boolean,
): {
  remoteEntries: RemoteFileEntry[];
  baseEntries: BaseFileEntry[];
} {
  return runPlanningStepsSync(
    projectCanonicalFileFactsFromStateStepsV2(state, includeFilePath),
  );
}

const FILE_FACTS_PROJECTION_CHUNK_SIZE = 512;

function* projectCanonicalFileFactsFromStateStepsV2(
  state: CanonicalPlannerStateV2,
  includeFilePath: (path: string) => boolean,
): Generator<
  PlanningYieldPoint,
  { remoteEntries: RemoteFileEntry[]; baseEntries: BaseFileEntry[] },
  void
> {
  const remoteEntries: RemoteFileEntry[] = [];
  let processed = 0;
  for (const entry of state.remoteFiles) {
    if (includeFilePath(entry.path)) remoteEntries.push({ ...entry });
    processed += 1;
    if (processed % FILE_FACTS_PROJECTION_CHUNK_SIZE === 0) yield "chunk";
  }
  remoteEntries.sort(comparePath);
  yield "stage";
  const baseEntries: BaseFileEntry[] = [];
  processed = 0;
  for (const entry of state.baseFiles) {
    if (includeFilePath(entry.path)) baseEntries.push({ ...entry });
    processed += 1;
    if (processed % FILE_FACTS_PROJECTION_CHUNK_SIZE === 0) yield "chunk";
  }
  baseEntries.sort(comparePath);
  return { remoteEntries, baseEntries };
}

function bindCanonicalDecisionTokensV2(
  items: readonly SyncPlanItem[],
  input: {
    envelope: SyncStateEnvelopeV2;
    vaultName: string;
    accountId: string;
  },
): SyncPlanItem[] {
  const ancestorByPath = new Map(
    Object.values(input.envelope.anchors.byAnchorId).map((anchor) => [
      anchor.lastPath,
      anchor.contentHash,
    ]),
  );
  return items.map((item) =>
    item.type === SyncActionType.Conflict
      || item.type === SyncActionType.ConfirmLocalDelete
      ? {
          ...item,
          decisionToken: {
            version: 1,
            vaultName: input.vaultName,
            accountId: input.accountId,
            scope: { ...input.envelope.scope },
            local: item.local
              ? {
                  exists: true,
                  hash: item.local.hash,
                  size: item.local.size,
                }
              : { exists: false },
            remote: item.remote
              ? {
                  exists: true,
                  driveId: item.remote.driveId,
                  eTag: item.remote.eTag,
                }
              : { exists: false },
            ancestorHash: ancestorByPath.get(item.path) ?? null,
          },
        }
      : item,
  );
}

function assertCandidateMatchesEnvelope(
  candidate: CanonicalPlanCandidateV2,
  envelope: SyncStateEnvelopeV2,
): void {
  if (
    candidate.sourceCommitSeq !== envelope.meta.commitSeq
    || candidate.scope.accountId !== envelope.scope.accountId
    || candidate.scope.driveId !== envelope.scope.driveId
    || candidate.scope.vaultFolderId !== envelope.scope.vaultFolderId
    || candidate.scope.filesRootId !== envelope.scope.filesRootId
  ) {
    throw new Error(
      "Canonical plan candidate no longer matches its V2 envelope revision",
    );
  }
}

function clonePlanItem(item: SyncPlanItem): SyncPlanItem {
  return {
    ...item,
    ...(item.local ? { local: { ...item.local } } : {}),
    ...(item.remote ? { remote: { ...item.remote } } : {}),
    ...(item.folder ? { folder: { ...item.folder } } : {}),
    ...(item.decisionToken
      ? { decisionToken: structuredClone(item.decisionToken) }
      : {}),
    ...(item.contentComparison
      ? { contentComparison: { ...item.contentComparison } }
      : {}),
    ...(item.textMergeEvidence
      ? { textMergeEvidence: structuredClone(item.textMergeEvidence) }
      : {}),
    ...(item.folderRenameTargetOccupied
      ? { folderRenameTargetOccupied: { ...item.folderRenameTargetOccupied } }
      : {}),
  };
}

function emptyContentVerification(): CanonicalContentVerificationV2 {
  return {
    candidates: 0,
    cachedEvidence: 0,
    downloads: 0,
    skippedDownloads: 0,
    results: [],
  };
}

export function shouldPauseCanonicalPlanForReviewV2(
  impactCount: number,
  lastTotalFiles: number,
): boolean {
  return lastTotalFiles > 0
    && impactCount / lastTotalFiles > CHANGE_THRESHOLD_RATIO;
}

function countsForCanonicalReviewImpact(type: SyncActionType): boolean {
  return type !== SyncActionType.SkipLargeFile
    && type !== SyncActionType.SkipIgnoredPath
    && type !== SyncActionType.RetryLater
    && type !== SyncActionType.FolderDeferred
    && type !== SyncActionType.RenameRemote
    && type !== SyncActionType.Conflict
    && type !== SyncActionType.ConfirmLocalDelete;
}

/**
 * One sealed item's neutral fact shape (重构刀 5b, 2026-11-02).
 *
 * 刀 5b 前这是位置数组；现为定键对象，键插入顺序固定（序列化确定性）。
 * 值映射纪律：每个叶子值＝原字段表达式逐字值（identity=driveId、
 * versionToken=eTag、contentVersionToken=cTag、strongFingerprint=sha256Hash、
 * weakFingerprint=quickXorHash……），OneDrive 用户数据零变化；变的是键名与
 * 容器形状，随摘要升版 3。中性词汇表指针：src/sync/sync-provider.ts 文件头。
 */
interface CanonicalPlanItemFactsV2 {
  type: string;
  path: string;
  reason: string | null;
  local: {
    path: string;
    hash: string;
    size: number;
    binary: boolean;
  } | null;
  remote: {
    path: string;
    identity: ExternalItemId;
    parentIdentity: ExternalItemId | null;
    size: number;
    versionToken: VersionToken;
    contentVersionToken: ContentVersionToken;
    strongFingerprint: StrongContentFingerprint | null;
    weakFingerprint: WeakContentFingerprint | null;
  } | null;
  folder: {
    identity: ExternalItemId | null;
    parentIdentity: ExternalItemId | null;
    parentPath: string;
    versionToken: VersionToken | null;
    parentVersionToken: VersionToken | null;
    sourceParentIdentity: ExternalItemId | null;
  } | null;
  baseVersionToken: VersionToken | null;
  renameFrom: string | null;
  targetParentRemoteId: ExternalItemId | null;
  requiresConfirmation: boolean;
  reviewImpactCount: number;
  decisionToken: {
    version: number;
    vaultName: string;
    accountId: string;
    scope: {
      accountId: string;
      driveId: string;
      vaultFolderId: string;
      filesRootId: string;
    };
    local: { exists: false } | { exists: true; hash: string; size: number };
    remote:
      | { exists: false }
      | { exists: true; identity: ExternalItemId; versionToken: VersionToken };
    ancestorHash: string | null;
  } | null;
  contentComparison: {
    version: number;
    result: string;
    localHash: string;
    localSize: number;
    remoteIdentity: ExternalItemId;
    remoteVersionToken: VersionToken;
    remoteSize: number;
    remoteHash: string;
  } | null;
  localOnlyCopyKind: string | null;
  /** Cloud path of a cross-path identity conflict; null for every ordinary item. */
  identityMovedTo: string | null;
  folderRenameTargetOccupied: FolderRenameTargetOccupiedV1 | null;
}

function canonicalPlanItemFactsV2(item: SyncPlanItem): CanonicalPlanItemFactsV2 {
  const token = item.decisionToken;
  const comparison = item.contentComparison;
  return {
    type: item.type,
    path: item.path,
    reason: item.reason ?? null,
    local: item.local
      ? {
          path: item.local.path,
          hash: item.local.hash,
          size: item.local.size,
          binary: item.local.binary,
        }
      : null,
    remote: item.remote
      ? {
          path: item.remote.path,
          identity: item.remote.driveId,
          parentIdentity: item.remote.parentId ?? null,
          size: item.remote.size,
          versionToken: item.remote.eTag,
          contentVersionToken: item.remote.cTag,
          strongFingerprint: item.remote.sha256Hash ?? null,
          weakFingerprint: item.remote.quickXorHash ?? null,
        }
      : null,
    folder: item.folder
      ? {
          identity: item.folder.remoteId ?? null,
          parentIdentity: item.folder.parentRemoteId ?? null,
          parentPath: item.folder.parentPath,
          versionToken: item.folder.remoteETag ?? null,
          parentVersionToken: item.folder.parentRemoteETag ?? null,
          sourceParentIdentity: item.folder.sourceParentRemoteId ?? null,
        }
      : null,
    baseVersionToken: item.baseEtag ?? null,
    renameFrom: item.renameFrom ?? null,
    targetParentRemoteId: item.targetParentRemoteId ?? null,
    requiresConfirmation: item.requiresConfirmation ?? false,
    reviewImpactCount: item.reviewImpactCount ?? 1,
    decisionToken: token
      ? {
          version: token.version,
          vaultName: token.vaultName,
          accountId: token.accountId,
          scope: {
            accountId: token.scope.accountId,
            driveId: token.scope.driveId,
            vaultFolderId: token.scope.vaultFolderId,
            filesRootId: token.scope.filesRootId,
          },
          local: token.local.exists
            ? { exists: true, hash: token.local.hash, size: token.local.size }
            : { exists: false },
          remote: token.remote.exists
            ? {
                exists: true,
                identity: token.remote.driveId,
                versionToken: token.remote.eTag,
              }
            : { exists: false },
          ancestorHash: token.ancestorHash,
        }
      : null,
    contentComparison: comparison
      ? {
          version: comparison.version,
          result: comparison.result,
          localHash: comparison.localHash,
          localSize: comparison.localSize,
          remoteIdentity: comparison.remoteDriveId,
          remoteVersionToken: comparison.remoteETag,
          remoteSize: comparison.remoteSize,
          remoteHash: comparison.remoteHash,
        }
      : null,
    // Appended last on purpose: the key list below fixes this order.
    localOnlyCopyKind: item.localOnlyCopyKind ?? null,
    identityMovedTo: item.identityMovedTo ?? null,
    folderRenameTargetOccupied: item.folderRenameTargetOccupied
      ? { ...item.folderRenameTargetOccupied }
      : null,
  };
}

/** Key names of canonicalPlanItemFactsV2, in fixed insertion order. */
const CANONICAL_PLAN_ITEM_FACT_NAMES_V2 = [
  "type",
  "path",
  "reason",
  "local",
  "remote",
  "folder",
  "baseVersionToken",
  "renameFrom",
  "targetParentRemoteId",
  "requiresConfirmation",
  "reviewImpactCount",
  "decisionToken",
  "contentComparison",
  "localOnlyCopyKind",
  "identityMovedTo",
  "folderRenameTargetOccupied",
] as const;

/**
 * Nested fact value paths per top-level key of canonicalPlanItemFactsV2
 * (drift diagnostics only). Each path is addressed from the field's value;
 * the reported name is `${key}.${path.join(".")}`.
 */
const CANONICAL_PLAN_ITEM_FACT_NESTED_PATHS_V2: Readonly<
  Record<string, readonly (readonly string[])[]>
> = {
  local: [["path"], ["hash"], ["size"], ["binary"]],
  remote: [
    ["path"],
    ["identity"],
    ["parentIdentity"],
    ["size"],
    ["versionToken"],
    ["contentVersionToken"],
    ["strongFingerprint"],
    ["weakFingerprint"],
  ],
  folder: [
    ["identity"],
    ["parentIdentity"],
    ["parentPath"],
    ["versionToken"],
    ["parentVersionToken"],
    ["sourceParentIdentity"],
  ],
  decisionToken: [
    ["version"],
    ["vaultName"],
    ["accountId"],
    ["scope", "accountId"],
    ["scope", "driveId"],
    ["scope", "vaultFolderId"],
    ["scope", "filesRootId"],
    ["local"],
    ["remote"],
    ["ancestorHash"],
  ],
  contentComparison: [
    ["version"],
    ["result"],
    ["localHash"],
    ["localSize"],
    ["remoteIdentity"],
    ["remoteVersionToken"],
    ["remoteSize"],
    ["remoteHash"],
  ],
  folderRenameTargetOccupied: [
    ["movedBy"],
    ["fromPath"],
    ["toPath"],
    ["occupantKind"],
  ],
};

/**
 * Fact names the published review projection can show a user (see
 * migration-hold-v2 projectReviewItems). Drift outside this set is invisible
 * in the review the user is asked to confirm. Names follow the neutral
 * version-3 keys; the visible semantic surface is unchanged from v2
 * (type/path/reason/local.hash/remote.eTag/folder identity+versions+path).
 */
const CANONICAL_REVIEW_VISIBLE_FACT_NAMES_V2 = new Set<string>([
  "type",
  "path",
  "reason",
  "local.hash",
  "remote.versionToken",
  "folder.identity",
  "folder.versionToken",
  "folder.parentIdentity",
  "folder.parentPath",
  "folder.parentVersionToken",
]);

const CANONICAL_PLAN_ITEM_FACTS_DRIFT_SAMPLE_LIMIT_V2 = 10;

type CanonicalPlanItemFactsDriftReasonV2 =
  | "unparsable"
  | "shape-mismatch"
  | "sealed-plan-not-reproducible";

interface CanonicalPlanItemFactsDriftSampleV2 {
  kind: "changed" | "added" | "removed";
  type: string;
  path: string;
  /** Changed fact names; empty for a structurally added or removed item. */
  fields: string[];
}

export interface CanonicalPlanItemFactsDriftV2 {
  available: boolean;
  reason: CanonicalPlanItemFactsDriftReasonV2 | null;
  /** Sealed item counts per side; null when a digest could not be read. */
  items: { previous: number; next: number } | null;
  lastTotalFiles: { previous: number; next: number } | null;
  changed: number;
  added: number;
  removed: number;
  samples: CanonicalPlanItemFactsDriftSampleV2[];
  samplesOmitted: number;
  /** True only with at least one change, all of it outside the fields the
   *  published review projection carries. */
  outsideReviewFields: boolean;
}

interface CanonicalPlanDigestFactsV2 {
  scope: SyncScope;
  sourceCommitSeq: number;
  lastTotalFiles: number;
  items: CanonicalPlanItemFactsV2[];
}

/**
 * Diagnostic item-fact drift between the sealed plan of a previous review hold
 * and the freshly sealed plan of this round.
 *
 * The previous side is read back from `canonicalIdentity.digest`, which is the
 * exact JSON serialization of the sealed item facts (never a hash), so the
 * knife needs no new persisted state. The report is bounded and leak-free:
 * paths and field names only, never field values. Names are the neutral
 * version-3 keys of canonicalPlanItemFactsV2 (top-level keys plus nested
 * value paths); the guard test in tests/canonical-plan-v2.test.ts turns red
 * when that layout moves. Digests of the pre-5b version-2 shape read back as
 * `shape-mismatch` (degrade, never throw).
 *
 * This never throws: a caller logging a review drift must not turn a
 * diagnostic into a new failure. `available: false` carries the reason.
 */
export function describeCanonicalPlanItemFactsDriftV2(input: {
  previousDigest: string;
  nextItems: readonly SyncPlanItem[];
  nextDigest: string;
  limit?: number;
}): CanonicalPlanItemFactsDriftV2 {
  try {
    const previous = readCanonicalPlanDigestFactsV2(input.previousDigest);
    if (typeof previous === "string") {
      return unavailableCanonicalPlanItemFactsDriftV2(previous);
    }
    const next = readCanonicalPlanDigestFactsV2(input.nextDigest);
    if (typeof next === "string") {
      return unavailableCanonicalPlanItemFactsDriftV2(next);
    }
    // The sealed plan of this round must be reproducible from the items the
    // caller handed in; otherwise the pairing below would attribute drift to
    // facts that never belonged to the sealed digest.
    const reproduced = canonicalPlanDigestV2({
      items: input.nextItems,
      lastTotalFiles: next.lastTotalFiles,
      scope: next.scope,
      sourceCommitSeq: next.sourceCommitSeq,
    });
    if (reproduced !== input.nextDigest) {
      return unavailableCanonicalPlanItemFactsDriftV2(
        "sealed-plan-not-reproducible",
      );
    }
    return diffCanonicalPlanItemFactsV2({
      previous: previous.items,
      next: input.nextItems.map(canonicalPlanItemFactsV2),
      previousLastTotalFiles: previous.lastTotalFiles,
      nextLastTotalFiles: next.lastTotalFiles,
      limit: input.limit ?? CANONICAL_PLAN_ITEM_FACTS_DRIFT_SAMPLE_LIMIT_V2,
    });
  } catch {
    // Observing a review drift must never add a failure of its own.
    return unavailableCanonicalPlanItemFactsDriftV2("unparsable");
  }
}

function unavailableCanonicalPlanItemFactsDriftV2(
  reason: CanonicalPlanItemFactsDriftReasonV2,
): CanonicalPlanItemFactsDriftV2 {
  return {
    available: false,
    reason,
    items: null,
    lastTotalFiles: null,
    changed: 0,
    added: 0,
    removed: 0,
    samples: [],
    samplesOmitted: 0,
    outsideReviewFields: false,
  };
}

function readCanonicalPlanDigestFactsV2(
  digest: string,
): CanonicalPlanDigestFactsV2 | CanonicalPlanItemFactsDriftReasonV2 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(digest);
  } catch {
    return "unparsable";
  }
  // 刀 5b：version 3 ＝定键对象形。旧 version 2（位置数组形）与新形状都
  // 在这里降级 shape-mismatch，不抛错（一次性重审的漂移诊断守卫）。
  if (
    typeof parsed !== "object"
    || parsed === null
    || Array.isArray(parsed)
    || (parsed as { version?: unknown }).version !== 3
  ) {
    return "shape-mismatch";
  }
  const record = parsed as Record<string, unknown>;
  const scope = readCanonicalPlanDigestScopeV2(record.scope);
  if (
    !scope
    || !Number.isSafeInteger(record.sourceCommitSeq)
    || !Number.isSafeInteger(record.lastTotalFiles)
    || !Array.isArray(record.items)
    || !record.items.every(isCanonicalPlanItemFactsObjectShapeV2)
  ) {
    return "shape-mismatch";
  }
  return {
    scope,
    sourceCommitSeq: Number(record.sourceCommitSeq),
    lastTotalFiles: Number(record.lastTotalFiles),
    items: record.items as CanonicalPlanItemFactsV2[],
  };
}

/**
 * Key-shape guard for one sealed item: an object whose own keys equal
 * CANONICAL_PLAN_ITEM_FACT_NAMES_V2 in the exact serialized order, with
 * string type/path (the pairing key).
 */
function isCanonicalPlanItemFactsObjectShapeV2(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const keys = Object.keys(value);
  if (keys.length !== CANONICAL_PLAN_ITEM_FACT_NAMES_V2.length) return false;
  const entry = value as CanonicalPlanItemFactsV2;
  return CANONICAL_PLAN_ITEM_FACT_NAMES_V2.every(
    (key, index) => keys[index] === key,
  )
    && typeof entry.type === "string"
    && typeof entry.path === "string";
}

function readCanonicalPlanDigestScopeV2(value: unknown): SyncScope | null {
  if (
    !Array.isArray(value)
    || value.length !== 4
    || !value.every((part) => typeof part === "string")
  ) {
    return null;
  }
  return {
    accountId: String(value[0]),
    driveId: String(value[1]),
    vaultFolderId: String(value[2]),
    filesRootId: String(value[3]),
  };
}

function diffCanonicalPlanItemFactsV2(input: {
  previous: CanonicalPlanItemFactsV2[];
  next: CanonicalPlanItemFactsV2[];
  previousLastTotalFiles: number;
  nextLastTotalFiles: number;
  limit: number;
}): CanonicalPlanItemFactsDriftV2 {
  const group = (facts: readonly CanonicalPlanItemFactsV2[]) => {
    const groups = new Map<string, number[]>();
    facts.forEach((entry, index) => {
      const key = `${String(entry.type)}\u0000${String(entry.path)}`;
      const indexes = groups.get(key);
      if (indexes) indexes.push(index);
      else groups.set(key, [index]);
    });
    return groups;
  };
  const sampleOf = (
    kind: CanonicalPlanItemFactsDriftSampleV2["kind"],
    facts: CanonicalPlanItemFactsV2,
    fields: string[],
  ): CanonicalPlanItemFactsDriftSampleV2 => ({
    kind,
    type: String(facts.type),
    path: String(facts.path),
    fields,
  });
  const previousGroups = group(input.previous);
  const nextGroups = group(input.next);
  const samples: CanonicalPlanItemFactsDriftSampleV2[] = [];
  let changed = 0;
  let added = 0;
  let removed = 0;
  let outsideReviewFields = true;
  const pushSample = (
    kind: CanonicalPlanItemFactsDriftSampleV2["kind"],
    facts: CanonicalPlanItemFactsV2,
    fields: string[],
  ): void => {
    if (samples.length < input.limit) {
      samples.push(sampleOf(kind, facts, fields));
    }
  };
  for (const [key, previousIndexes] of previousGroups) {
    const nextIndexes = nextGroups.get(key) ?? [];
    const paired = Math.min(previousIndexes.length, nextIndexes.length);
    for (let position = 0; position < paired; position++) {
      const previousFacts = input.previous[previousIndexes[position]];
      const nextFacts = input.next[nextIndexes[position]];
      const fields = canonicalPlanItemFactChangeNamesV2(previousFacts, nextFacts);
      if (fields.length === 0) continue;
      changed++;
      // The flag stays true only while every changed field is one the review
      // projection cannot show.
      if (fields.some((field) =>
        CANONICAL_REVIEW_VISIBLE_FACT_NAMES_V2.has(field))) {
        outsideReviewFields = false;
      }
      pushSample("changed", previousFacts, fields);
    }
    for (let position = paired; position < previousIndexes.length; position++) {
      removed++;
      // An item appearing or disappearing moves the reviewed (type,path) set,
      // which the projection shows as a whole.
      outsideReviewFields = false;
      pushSample("removed", input.previous[previousIndexes[position]], []);
    }
  }
  for (const [key, nextIndexes] of nextGroups) {
    const previousIndexes = previousGroups.get(key) ?? [];
    for (let position = previousIndexes.length; position < nextIndexes.length;
      position++) {
      added++;
      outsideReviewFields = false;
      pushSample("added", input.next[nextIndexes[position]], []);
    }
  }
  const total = changed + added + removed;
  return {
    available: true,
    reason: null,
    items: { previous: input.previous.length, next: input.next.length },
    lastTotalFiles: {
      previous: input.previousLastTotalFiles,
      next: input.nextLastTotalFiles,
    },
    changed,
    added,
    removed,
    samples,
    samplesOmitted: Math.max(0, total - samples.length),
    outsideReviewFields: total > 0 && outsideReviewFields,
  };
}

function canonicalPlanItemFactChangeNamesV2(
  previous: CanonicalPlanItemFactsV2,
  next: CanonicalPlanItemFactsV2,
): string[] {
  const names: string[] = [];
  for (const name of CANONICAL_PLAN_ITEM_FACT_NAMES_V2) {
    const previousValue = previous[name];
    const nextValue = next[name];
    if (sameCanonicalPlanItemFactValueV2(previousValue, nextValue)) continue;
    const nestedPaths = CANONICAL_PLAN_ITEM_FACT_NESTED_PATHS_V2[name];
    if (
      !nestedPaths
      || typeof previousValue !== "object"
      || previousValue === null
      || typeof nextValue !== "object"
      || nextValue === null
    ) {
      names.push(name);
      continue;
    }
    const changedNestedNames = nestedPaths
      .filter((nestedPath) =>
        !sameCanonicalPlanItemFactValueV2(
          canonicalPlanFactValueAtPathV2(previousValue, nestedPath),
          canonicalPlanFactValueAtPathV2(nextValue, nestedPath),
        ))
      .map((nestedPath) => `${name}.${nestedPath.join(".")}`);
    // A value that differs without any named nested leaf differing can only
    // come from an out-of-table shape; name the whole field so the change is
    // never silently unnamed.
    if (changedNestedNames.length === 0) names.push(name);
    else names.push(...changedNestedNames);
  }
  return names;
}

/** Read a nested fact value by key path; missing keys read as undefined. */
function canonicalPlanFactValueAtPathV2(
  value: object,
  path: readonly string[],
): unknown {
  let current: unknown = value;
  for (const key of path) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function sameCanonicalPlanItemFactValueV2(
  left: unknown,
  right: unknown,
): boolean {
  // Deep equality over the same JSON shape the digest itself serializes.
  return JSON.stringify(left) === JSON.stringify(right);
}

function sameEnvelopeScope(
  left: SyncStateEnvelopeV2,
  right: SyncStateEnvelopeV2,
): boolean {
  return sameSyncScope(left.scope, right.scope);
}

function sameSealingEnvelope(
  left: SyncStateEnvelopeV2,
  right: SyncStateEnvelopeV2,
): boolean {
  if (left === right) return true;
  if (
    left.meta.schemaVersion === right.meta.schemaVersion
    && left.meta.lifecycleEpoch === right.meta.lifecycleEpoch
    && left.meta.commitSeq === right.meta.commitSeq
    && left.meta.committedAt === right.meta.committedAt
    && left.scope.accountId === right.scope.accountId
    && left.scope.driveId === right.scope.driveId
    && left.scope.vaultFolderId === right.scope.vaultFolderId
    && left.scope.filesRootId === right.scope.filesRootId
    && left.remoteIndex === right.remoteIndex
    && left.anchors === right.anchors
    && left.folderAnchors === right.folderAnchors
  ) return true;
  return JSON.stringify(sealingEnvelopeFacts(left))
    === JSON.stringify(sealingEnvelopeFacts(right));
}

function sealingEnvelopeFacts(envelope: SyncStateEnvelopeV2): unknown {
  return {
    meta: [
      envelope.meta.schemaVersion,
      envelope.meta.lifecycleEpoch,
      envelope.meta.commitSeq,
      envelope.meta.committedAt,
    ],
    scope: [
      envelope.scope.accountId,
      envelope.scope.driveId,
      envelope.scope.vaultFolderId,
      envelope.scope.filesRootId,
    ],
    remoteIndex: {
      schemaVersion: envelope.remoteIndex.schemaVersion,
      filesRootId: envelope.remoteIndex.filesRootId,
      cursorRevision: envelope.remoteIndex.cursorRevision,
      deltaLink: envelope.remoteIndex.deltaLink,
      complete: envelope.remoteIndex.complete,
      itemsById: Object.entries(envelope.remoteIndex.itemsById)
        .sort(([leftId], [rightId]) => leftId.localeCompare(rightId)),
    },
    anchors: Object.entries(envelope.anchors.byAnchorId)
      .sort(([leftId], [rightId]) => leftId.localeCompare(rightId)),
    folderAnchors: envelope.folderAnchors
      ? Object.entries(envelope.folderAnchors.byAnchorId)
          .sort(([leftId], [rightId]) => leftId.localeCompare(rightId))
      : null,
  };
}

export function canonicalActionPriority(type: SyncActionType): number {
  switch (type) {
    case SyncActionType.RecreateRemoteScope:
    case SyncActionType.CreateLocalFolder:
    case SyncActionType.CreateRemoteFolder:
      return 0;
    case SyncActionType.MoveLocalFolder:
    case SyncActionType.MoveRemoteFolder:
      return 1;
    case SyncActionType.MoveLocalFile:
    case SyncActionType.RenameRemote:
      return 2;
    case SyncActionType.Upload:
    case SyncActionType.Download:
      return 3;
    case SyncActionType.SkipLargeFile:
    case SyncActionType.SkipIgnoredPath:
    case SyncActionType.SkipOneDriveInvalidName:
      return 4;
    case SyncActionType.RetryLater:
    case SyncActionType.FolderDeferred:
      return 5;
    case SyncActionType.Conflict:
      return 6;
    case SyncActionType.ConfirmLocalDelete:
      return 7;
    case SyncActionType.DeleteLocal:
    case SyncActionType.DeleteRemote:
      return 8;
    case SyncActionType.DeleteLocalFolder:
    case SyncActionType.DeleteRemoteFolder:
      return 9;
    case SyncActionType.AuthExpired:
      return 10;
    default:
      throw new Error(`Unsupported canonical action type: ${String(type)}`);
  }
}

function isFolderCreateAction(type: SyncActionType): boolean {
  return type === SyncActionType.CreateLocalFolder
    || type === SyncActionType.CreateRemoteFolder;
}

function isFolderMoveAction(type: SyncActionType): boolean {
  return type === SyncActionType.MoveLocalFolder
    || type === SyncActionType.MoveRemoteFolder;
}

function isFolderDeleteAction(type: SyncActionType): boolean {
  return type === SyncActionType.DeleteLocalFolder
    || type === SyncActionType.DeleteRemoteFolder;
}

function isFolderPlanAction(type: SyncActionType): boolean {
  return isFolderCreateAction(type)
    || isFolderMoveAction(type)
    || isFolderDeleteAction(type);
}

/**
 * Collect the old-path hold keys of file out-of-scope destination hints that
 * are still bound to a committed file identity and point outside the current
 * sync scope (but not into the vault trash). Mirrors the acceptance rules of
 * the record layer (state-manager) and revalidates the destination against the
 * current scope so a hint whose destination re-entered the scope becomes
 * inert without any state write — including EasySync's own bookkeeping
 * destinations, which are out of scope by construction and therefore never
 * evidence that the file left sync.
 */
function collectFileScopeCrossingHolds(
  hints: readonly LocalFolderMoveHintV1[],
  state: CanonicalPlannerStateV2,
  includeFilePath: (path: string) => boolean,
  configDir: string,
): Set<string> {
  const holds = new Set<string>();
  for (const hint of hints) {
    if (!sameSyncScope(hint.scope, state.scope)) continue;
    if (hint.toPath === ".trash" || hint.toPath.startsWith(".trash/")) continue;
    if (isEasySyncInternalPath(hint.toPath, configDir)) continue;
    const anchored = state.fileAnchors.some((anchor) =>
      anchor.remoteId === hint.remoteId
      && normalizeRemotePathKey(anchor.lastPath)
        === normalizeRemotePathKey(hint.fromPath));
    if (!anchored) continue;
    if (includeFilePath(hint.toPath)) continue;
    holds.add(normalizeRemotePathKey(hint.fromPath));
  }
  return holds;
}

function isFileMoveCarriedByFolderMove(
  fromPath: string,
  toPath: string,
  folderMoves: readonly { sourcePath: string; targetPath: string }[],
): boolean {
  return folderMoves.some((move) => {
    if (
      !isAtOrBelowPath(fromPath, move.sourcePath)
      || normalizeRemotePathKey(fromPath)
        === normalizeRemotePathKey(move.sourcePath)
    ) {
      return false;
    }
    const translated = `${move.targetPath}${fromPath.slice(
      move.sourcePath.length,
    )}`;
    return normalizeRemotePathKey(toPath)
      === normalizeRemotePathKey(translated);
  });
}

/** Strict descendant check for a file source inside a folder being moved. */
function isFileSourceInsideMovedFolder(
  fromPath: string,
  folderMoves: readonly { sourcePath: string; targetPath: string }[],
): boolean {
  return folderMoves.some((move) =>
    isAtOrBelowPath(fromPath, move.sourcePath)
    && normalizeRemotePathKey(fromPath)
      !== normalizeRemotePathKey(move.sourcePath));
}

export function projectFolderIdentitiesForMove(
  state: CanonicalPlannerStateV2,
  sourceRoot: string,
  targetRoot: string,
): Array<{ path: string; remoteId: string }> {
  return (state.folderAnchors ?? [])
    .filter((anchor) => isAtOrBelowPath(anchor.lastPath, sourceRoot))
    .map((anchor) => ({
      path: normalizeRemotePathKey(anchor.lastPath)
        === normalizeRemotePathKey(sourceRoot)
        ? targetRoot
        : `${targetRoot}${anchor.lastPath.slice(sourceRoot.length)}`,
      remoteId: anchor.remoteId,
    }));
}

/** Match OneDrive's case-insensitive namespace while preserving display paths. */
export function normalizeRemotePathKey(path: string): string {
  return normalizeVaultPathKey(path);
}

export function isAtOrBelowPath(path: string, root: string): boolean {
  const normalizedPath = normalizeRemotePathKey(path);
  const normalizedRoot = normalizeRemotePathKey(root);
  return normalizedPath === normalizedRoot
    || normalizedPath.startsWith(`${normalizedRoot}/`);
}

/**
 * 归约层文件夹移动回执的后代范围（`folder-state-reducer-v2` 的 `isAtOrBelow`）：
 * NFC 相等或严格 NFC 后代，根包含在内。刻意不做大小写折叠——它保护的断言是
 * 逐字节的，规划门不能放宽成 `isAtOrBelowPath`。
 */
function isNfcAtOrBelowV2(path: string, root: string): boolean {
  return path.normalize("NFC") === root.normalize("NFC")
    || isAnchoredDescendantV2(path, root);
}

export function isProtectedFolderDeletePath(
  path: string,
  configDir: string,
): boolean {
  // Only the config directory root and the community-plugin subtree keep the
  // folder-delete protection: plugin code/data carries per-device
  // participation semantics, and the root is the scope boundary. Theme and
  // snippet directories are user content (DECISIONS 2026-07-16 does not
  // extend the managed-config protection to them) and follow the ordinary
  // folder delete chain, whose execution still requires an exact empty
  // remote subtree, an If-Match delete into the recycle bin and a read-back.
  if (!isAtOrBelowPath(path, configDir)) return false;
  return normalizeRemotePathKey(path) === normalizeRemotePathKey(configDir)
    || isAtOrBelowPath(path, `${configDir}/plugins`);
}

export function parentFolderPath(path: string): string {
  const separator = path.lastIndexOf("/");
  return separator < 0 ? "" : path.slice(0, separator);
}

export function folderPathDepth(path: string): number {
  return path.split("/").length;
}

function comparePath(
  left: { path: string },
  right: { path: string },
): number {
  return left.path.localeCompare(right.path);
}
