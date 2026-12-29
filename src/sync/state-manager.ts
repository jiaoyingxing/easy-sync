/**
 * StateManager — Sync state persistence and recovery
 *
 * Owns this device's sync authority: one V2 envelope (committed through the
 * active IndexedDB store and mirrored by the manifest), the mutation receipt
 * and checkpoint ledgers, and the pending conflict/delete lists. PluginData
 * carries the settings-domain and plan-review projections.
 *
 * Key design: unresolved mutation evidence blocks the operations that would
 * build on unproven facts (planning recovers the ledger first, and
 * remote-scope recovery refuses to start while the ledger is non-empty). A
 * settled round commits its checkpoint, and the next round starts from the
 * committed envelope.
 */

import type { DataAdapter } from "obsidian";
import { sha256Hex } from "../crypto";
import {
  compatClearTimeout,
  compatSetTimeout,
  describeError,
  getEasySyncPaths,
  getEasySyncLegacyPaths,
  getConfigDir, hostPlatformFacts, isEasySyncSelfSyncFilePath,
  isRecord,
  isStringRecord,
  yieldToHost,
  type TimeoutHandle,
} from "../obsidian-compat";
import {
  ensureEasySyncRuntimeLayoutMigration,
  clearEasySyncLegacyRuntimeLayout,
  noteHealthySyncAndCleanupEasySyncRuntimeLayout,
  toLayoutMigrationConflict,
  type EasySyncLayoutMigrationStorage,
  type EasySyncRuntimeLayoutMigrationConflict,
} from "./runtime-layout-migration";
import { AncestorStoreV2 } from "./ancestor-store-v2";
import {
  mergeRuntimeCleanupRoots,
  runLocalStorageCleanup as runLocalStorageCleanupTask,
  type LocalStorageCleanupResult,
  type RuntimeCleanupRoot,
} from "./local-storage-cleanup";
import { PLAN_REASON } from "./plan-reason";
import { AnchorPathLookup } from "./anchor-path-lookup";
import { insertHintSortedByRemoteId, LocalHintWriteBatcher } from "./local-hint-batch";
import { queueWaitObservation } from "./queue-wait-observation";
import type { TransferRateFactsV1 } from "./transfer-rate";
import {
  findScopeCrossingCoveringHintV1,
} from "./scope-crossing-resolution";
import type { DriveItem } from "../onedrive/types";
import {
  createEmptyCommunityPluginAdoptionMemory,
  readCommunityPluginAdoptionMemory,
  type CommunityPluginAdoptionMemoryV1,
} from "./community-plugin-adoption-memory";
import {
  migrateLegacyCommunityPluginParticipation,
  readDeviceCommunityPluginParticipation,
  reduceDeviceCommunityPluginParticipation,
  type DeviceCommunityPluginParticipationCommand,
  type DeviceCommunityPluginParticipationV1,
  type LegacyCommunityPluginParticipationMigrationInput,
} from "./community-plugin-participation";
import {
  isFolderPathInSyncScopeSnapshot,
  readFolderSyncScopeSnapshotV1,
  type FolderSyncScopeSnapshotV1,
} from "./local-scanner";
import {
  attachBaseAncestorHashesV2,
  projectStatePathViewV2,
  remoteIndexNodesEqualV2,
  removeBaseStateEnvelopeV2,
  replaceBaseStateEnvelopeV2,
  replaceRemoteStateEnvelopeV2,
  upsertBaseStateEnvelopeV2,
  type StatePathViewV2,
} from "./file-state-controller-v2";
import {
  buildFileConsolidationCommitV1,
  buildOccupiedTargetMoveCommitV1,
  inspectReceiptedRenameAnchorCollisionV2,
  reduceFileStateEnvelopeV2,
  reduceFileStateEnvelopeV2Deletions,
  reduceFileStateEnvelopeV2Upserts,
} from "./file-state-reducer-v2";
import {
  projectRemoteIndexV2,
  type RemoteIndexV2,
  type RemoteNodeV2,
} from "./remote-index-v2";
import {
  normalizeHistoryExcludedFolders,
  normalizeHistorySkipPaths,
  normalizeSizeExclusionBaseline,
} from "./skip-baseline";
import {
  areIndependentConservativeResetRecords,
  conservativeResetAnchorMatchesHintProvenMove,
  conservativeResetRecordPaths,
  conservativeResetRecordRemoteIds,
  isConservativeResetOrdinaryRecord,
  isOrdinaryFileRecoveryRecord,
  MutationReceiptEvidenceError,
} from "./conservative-reset-recovery";
import {
  acceptConfirmedDescendantFolderAnchorsV2,
  acceptScopeExpansionFolderAnchorsV2,
  isFolderMutationIntent,
  reduceFolderStateEnvelopeV2,
  type ConfirmedDescendantFolderRejectionReasonV2,
} from "./folder-state-reducer-v2";
import { rebindPathIdentityFolderAnchorsV2 } from "./folder-anchor-rebind-v2";
import {
  applyConvergedFolderAnchorSpellingV2,
  deriveConvergedFolderAnchorSpellingsV2,
  deriveMovedFolderAnchorRebindsV2,
  deriveSameDestinationFolderAnchorRebindsV2,
  type ConvergedFolderAnchorSpellingV2,
} from "./folder-anchor-spelling-convergence";
import {
  collectPathOnlyFileAnchorRemovalCandidatesV2,
  convergePathOnlyFileAnchorsV2,
} from "./path-only-anchor-convergence";
import {
  convergeDeadFileAnchorCollisionsV2,
} from "./dead-file-anchor-collision";
import {
  findOccupiedTargetMoveSelfHealBindingsV2,
  type OccupiedTargetMoveSelfHealBindingV2,
} from "./occupied-target-move-self-heal";
import { convergeReleasedFileAnchorPathsV2 } from "./identity-rename-v2";
import {
  convergeDeadFolderFactsAsyncV2,
  convergeDeadFolderFactsV2,
} from "./dead-folder-convergence";
import {
  convergeSamePathFolderFusionsV2,
} from "./same-path-folder-fusion";
import {
  convergeSamePathFolderReplacementsAsyncV2,
  convergeSamePathFolderReplacementsV2,
} from "./same-path-folder-replacement";
import {
  claimRemoteIdentityDisputesInStore,
  readRemoteIdentityDisputeStore,
  recordRemoteIdentityDisputeInStore,
  type RemoteIdentityDisputeStoreV1,
} from "./remote-identity-disputes";
import {
  applyPathIdentityFolderSpellingConvergenceV2,
  derivePathIdentityFolderSpellingConvergencesV2,
  type PathIdentityFolderSpellingConvergenceV2,
} from "./path-identity-folder-spelling-convergence";
import type {
  SharedFolderIdentityResolutionSnapshotV1,
} from "./shared-folder-identity-resolution";
import {
  retireReviewedStaleIdentityV2,
  type StaleIdentityResolutionSnapshotV1,
} from "./stale-identity-resolution";
import {
  acceptReviewedFolderSubtreeRestoreV2,
  type FolderSubtreeReviewSnapshotV1,
} from "./empty-folder-resolution";
import {
  ANCESTOR_HISTORY_RETENTION_MS,
  StateEnvelopeV2LoadError,
  StateEnvelopeV2Store,
  validateEnvelope,
  type RemoteScopeRecoveryV2,
  type FolderAnchorV2,
  type SyncAnchorV2,
  type SyncAncestorVersionV2,
  type StateEnvelopeV2CorruptionEvidence,
  type StateEnvelopeV2CorruptionKind,
  type StateEnvelopeV2LoadFailureReason,
  type SyncStateEnvelopeV2,
} from "./state-envelope-v2";
import {
  sameStateV2AuthorityManifest,
  StateV2AuthorityWitnessLoadError,
  StateV2AuthorityWitnessStore,
  type StateV2IndexedDbStorageAuthority,
  type StateV2AuthorityWitness,
  type StateV2AuthorityWitnessLoadFailureReason,
} from "./state-v2-authority-witness";
import {
  deriveStateV2ActiveIndexedDbDatabaseId,
  StateV2IndexedDbActiveStateError,
  type StateV2IndexedDbActiveStore,
} from "./state-v2-indexeddb-active";
import {
  addBuildPhaseMs,
  isIndexedDbRollbackFormRecoveryError,
  StateV2IndexedDbRecoveryStore,
  stateV2IndexedDbRecoveryEnvelopeDigest,
  type StateV2CommitBuildTimings,
} from "./state-v2-indexeddb-recovery";
import { isIndexedDbVaultInstanceId } from "./indexeddb-vault-namespace";
import {
  createEmptyLocalOnlyIgnoreMemory,
  readLocalOnlyIgnoreMemory,
  reduceLocalOnlyIgnoreMemory,
  sameLocalOnlyIgnoreMemory,
  type LocalOnlyIgnoreMemoryV1,
} from "./local-only-ignore-memory";
import {
  createEmptyRetainedEmptyCollections,
  normalizeRetainedEmptyCollections,
  readRetainedEmptyCollections,
  type RetainedEmptyCollectionV1,
  type RetainedEmptyCollectionsV1,
} from "./retained-empty-collections";
import {
  createEmptyPendingPathIdentityFolderMoves,
  normalizePathIdentityFolderMoveNotBefore,
  normalizePathIdentityFolderMoveMembers,
  normalizePendingPathIdentityFolderMoves,
  pendingPathIdentityFolderMoveKey,
  readPendingPathIdentityFolderMoves,
  type PathIdentityFolderMoveMemberV1,
  type PendingPathIdentityFolderMoveV1,
  type PendingPathIdentityFolderMovesV1,
} from "./pending-path-identity-folder-moves";
import {
  createIdentityLedgerSnapshot,
  readIdentityLedgerSnapshot,
  type IdentityLedgerSnapshotV1,
} from "./identity-ledger-snapshot";
import {
  readWebDavLedgerRebuildMarker,
  type WebDavLedgerRebuildMarkerV1,
} from "./webdav-ledger-trust";
import {
  emptyLocalOnlyCopiesV1,
  readLocalOnlyCopiesV1,
  reconcileLocalOnlyEntriesV1,
  retireLocalOnlyEntriesV1,
  sameLocalOnlyFamilyV1,
  upsertLocalOnlyCopyEntryV1,
  type LocalOnlyCopiesV1,
  type LocalOnlyCopyEntryV1,
  type LocalOnlyCreatedEntryV1,
} from "./local-only-copies";
import {
  bumpCloudOnlyRevisionV1,
  cloudOnlyContentMatches,
  cloudOnlyReplacementContentProvablyMatchesV1,
  emptyCloudOnlyRecordsV1,
  isNewerCloudOnlyRecordsV1,
  readCloudOnlyRecordsV1,
  removeCloudOnlyEntriesByRemoteIdV1,
  removeCloudOnlyEntriesV1,
  sameCloudOnlyRecordsV1,
  upsertCloudOnlyEntriesV1,
  type CloudOnlyEntryV1,
  type CloudOnlyRecordsV1,
} from "./cloud-only-records";
import {
  assertCloudOnlySidecarLocation,
  loadCloudOnlyRecordsFromCarriersV1,
  writeCloudOnlyRecordsSidecarV1,
  type CloudOnlyCarrierReadV1,
  type CloudOnlySidecarPathsV1,
} from "./cloud-only-sidecar";
import {
  deletionLedgerCutoffV1,
  deletionLedgerEntryLineV1,
  deletionLedgerLogHeaderLineV1,
  emptyDeletionLedgerV1,
  pruneDeletionLedgerV1,
  readDeletionLedgerV1,
  readDeletionLedgerSidecarV1,
  serializeDeletionLedgerLogV1,
  type DeletionLedgerEntryV1,
  type DeletionLedgerV1,
} from "./deletion-ledger";
import { pruneExpiredLocalArchiveDirectoriesV1 } from "./local-archive";
import {
  resolveRecoveryPathIdentityV1,
  type RecoveryPathIdentityV1,
} from "./recovery-path-identity";
import {
  StateV2ScopeTransitionError,
  StateV2ScopeTransitionStore,
  type StateV2ScopeTransitionFailureReason,
} from "./state-v2-scope-transition";
import {
  retainFileProgress,
  type FileProgress,
  type RemoteScopeRecoveryVerificationSummary,
} from "./sync-progress";
import {
  commitReviewedStateV2MigrationCandidate,
  readStateV2Manifest,
  sameStateV2MigrationCandidate,
  StateV2ManifestLoadError,
  type StateV2Manifest,
  type StateV2ManifestLoadFailureReason,
  type StateV2MigrationResult,
} from "./state-v2-migration";
import {
  isActiveMigrationHoldV2,
  migrationHoldReviewKindV2,
  MigrationHoldV2Store,
  type MigrationHoldV2,
} from "./migration-hold-v2";
import {
  CorruptStateRecoveryHoldV2Store,
  type CorruptStateRecoveryHoldV2,
} from "./corrupt-state-recovery-hold-v2";
import {
  CorruptStatePublicationV2Error,
  CorruptStatePublicationV2Store,
  type CorruptStatePublicationV2FailureReason,
} from "./corrupt-state-publication-v2";
import {
  type SharedSyncProtocolBinding,
} from "./sync-protocol-v3";
import {
  isSharedSyncProtocolBindingV2,
  type SharedSyncProtocolBindingV2,
} from "./sync-protocol-v2";
import {
  remoteScopeRecoveryProtocolBindingDigest,
  type FirstSyncVerificationEvidenceOperationV2,
  type RemoteScopeRecoveryEvidenceOperationV1,
  type RemoteScopeRecoveryEvidenceReceiptV1,
  type RemoteScopeRecoveryEvidenceStore,
  type RemoteScopeRecoveryEvidenceStoreFactory,
  type RemoteScopeRecoveryEvidenceSummaryV1,
  type RemoteScopeRecoveryRemoteVersionV1,
} from "./remote-scope-recovery-evidence-store";
import {
  createPublic113BackupSnapshot,
  createPublic113MigrationInput,
  public113BackupSnapshotDigest,
  public113BackupSnapshotSemanticallyMatches,
  public113MigrationInputDigestMatches,
  public113MigrationInputDigestV2,
  type Public113MigrationInput,
} from "./public-1-1-3-state-import";
import {
  finalizePublic113PluginDataCutover,
  KEY_PUBLIC_113_CUTOVER,
  readPublic113CutoverMarker,
  type Public113CutoverMarkerV2,
} from "./public-1-1-3-cutover";
import {
  readCloudBootstrapPublicationCheckpointV2,
  type CloudBootstrapPublicationCheckpointV2,
} from "./cloud-bootstrap-v2";
import {
  readCommunityPluginManifestObservations,
  type CommunityPluginManifestObservationV1,
} from "./community-plugin-bundle";
import {
  readRemoteCommunityPluginCatalog,
  type RemoteCommunityPluginCatalogV1,
} from "./community-plugin-remote-catalog";
import type {
  Public113IndexedDbCandidateStoreFactory,
} from "./indexeddb-public-1-1-3-state";
import type {
  CanonicalPlannerStateV2,
} from "./canonical-planner-state-v2";
import { hasPendingLocalRecoveryJournal } from "./local-recovery-journal";
import { MergeReadyStore } from "./merge-ready-store";

/** M14: minimal plugin-data store contract — EasySyncPlugin satisfies this. */
export interface PluginDataStore {
  loadData(): Promise<Record<string, unknown> | null>;
  updatePluginData(mutator: (data: Record<string, unknown>) => void): Promise<void>;
  app: {
    vault: { adapter: DataAdapter; configDir: string };
    /** Official App localStorage API (same surface the update-check keys
     *  use): vault-scoped, outside the synced plugin data file. Optional —
     *  bare test harnesses omit it. */
    loadLocalStorage?(key: string): unknown;
    saveLocalStorage?(key: string, value: string): void;
  };
  layoutMigrationStorage?: EasySyncLayoutMigrationStorage;
  manifest: { dir?: string; id: string };
  diag?: {
    warn: (category: string, message: string, detail?: unknown) => void;
    log?: (category: string, message: string, detail?: unknown) => void;
    isEnabled?: (category: string) => boolean;
  };
  indexedDbVaultInstanceId?: string;
  readIndexedDbVaultInstanceId?: () => string | null;
  /** Reset rescue only (F14): rotate the Vault instance identity to orphan
   *  engine-unreadable IndexedDB storage. Supplied by the plugin onload
   *  capture; must keep the captured binding and the live read in agreement. */
  rotateIndexedDbVaultInstanceId?: () => string | null;
  createPublic113IndexedDbCandidateStore?:
    Public113IndexedDbCandidateStoreFactory;
  createStateV2IndexedDbActiveStore?: (
    databaseId: string,
    recovery: StateV2IndexedDbRecoveryStore,
  ) => StateV2IndexedDbActiveStore;
  createRemoteScopeRecoveryEvidenceStore?:
    RemoteScopeRecoveryEvidenceStoreFactory;
  // F1 云端分账：当前账本的 sidecar 子目录（相对插件目录）。null／缺省＝
  // 原地存放（OneDrive 与所有既有调用点）。
  readonly activeCloudBookDirectory?: string | null;
}

/**
 * Highest number of independent receipted mutations one
 * `commitMutationCheckpoints` call may publish, and therefore also the size
 * cap of one bulk-delete cleanup wave in the executor. A wave that exceeds it
 * could only fail after its DELETEs already happened, so the executor derives
 * its wave size from this exact number and pre-checks every wave against it.
 */
export const MAX_MUTATION_CHECKPOINT_BATCH = 64;

export interface MutationCheckpointCommitMetrics {
  operations: number;
  ancestorPublishMs: number;
  v2CommitMs: number;
  ledgerClearMs: number;
  totalMs: number;
  breakdown: V2CommitBreakdown;
}

/**
 * Observation-only phase decomposition of one checkpoint commit's wall clock.
 *
 * Every bucket is written by instrumentation and read only by the
 * `v2 commit breakdown` diagnostic line: no builder, reducer, recovery,
 * durability or user-visible decision branches on a value here, and none of it
 * is persisted or fed back into state. The buckets are measured so that they
 * add up to `totalMs`, which is what leaves a batch's checkpoint cost with no
 * unexplained remainder:
 *
 * - `queueMs` — waiting for `v2StateCommitQueue` (and, for the ledger clear,
 *   the plugin-data queue).
 * - `buildMs` — receipt/record preparation and its deep clones, the envelope
 *   builder (reducers plus `validateEnvelope`), and the row diff the recovery
 *   delta is computed from.
 * - `canonicalMs` — every canonical serialization and digest the commit pays:
 *   the content-facts comparison, envelope digests, recovery record digests.
 * - `recoveryMs` — durable side-record I/O: base ancestor content objects, the
 *   recovery delta and commit witness (staged write, exact read-back, rename),
 *   or the whole-envelope JSON publication when JSON authority is active.
 * - `idbMs` — the strict IndexedDB transaction plus the metadata reads before
 *   and after it.
 * - `ledgerMs` — the ledger-clear reduction and its in-memory comparisons.
 * - `pluginDataMs` — the `data.json` write and the ledger backup beside it.
 */
export interface V2CommitBreakdown {
  queueMs: number;
  buildMs: number;
  canonicalMs: number;
  recoveryMs: number;
  idbMs: number;
  ledgerMs: number;
  pluginDataMs: number;
  totalMs: number;
  /**
   * Five-way split of `buildMs` (record preparation, deep clones, reducer
   * derivation, validation, recovery row diff). The buckets sum to `buildMs`;
   * `reduceMs` also carries the builder glue that no other bucket measures, so
   * the split never leaves an unexplained remainder.
   */
  build: StateV2CommitBuildTimings;
}

function createV2CommitBreakdown(): V2CommitBreakdown {
  return {
    queueMs: 0,
    buildMs: 0,
    canonicalMs: 0,
    recoveryMs: 0,
    idbMs: 0,
    ledgerMs: 0,
    pluginDataMs: 0,
    totalMs: 0,
    build: {
      prepareMs: 0,
      cloneMs: 0,
      reduceMs: 0,
      validateMs: 0,
      diffMs: 0,
    },
  };
}

/** Whole, non-negative milliseconds — the shape every diagnostic line uses. */
function roundV2CommitBreakdown(
  source: V2CommitBreakdown,
): V2CommitBreakdown {
  return {
    queueMs: Math.max(0, Math.round(source.queueMs)),
    buildMs: Math.max(0, Math.round(source.buildMs)),
    canonicalMs: Math.max(0, Math.round(source.canonicalMs)),
    recoveryMs: Math.max(0, Math.round(source.recoveryMs)),
    idbMs: Math.max(0, Math.round(source.idbMs)),
    ledgerMs: Math.max(0, Math.round(source.ledgerMs)),
    pluginDataMs: Math.max(0, Math.round(source.pluginDataMs)),
    totalMs: Math.max(0, Math.round(source.totalMs)),
    build: {
      prepareMs: Math.max(0, Math.round(source.build.prepareMs)),
      cloneMs: Math.max(0, Math.round(source.build.cloneMs)),
      reduceMs: Math.max(0, Math.round(source.build.reduceMs)),
      validateMs: Math.max(0, Math.round(source.build.validateMs)),
      diffMs: Math.max(0, Math.round(source.build.diffMs)),
    },
  };
}

/**
 * Sweep the part of `buildMs` that no build phase measured into `reduceMs`, so
 * the five reported sub-buckets always add up to the bucket they decompose.
 * That remainder is the builder's own glue (envelope spreads and meta
 * advances); it is never a validation, clone, diff or preparation cost.
 * Measurement only.
 */
function finaliseV2BuildBreakdown(breakdown: V2CommitBreakdown): void {
  const measured = breakdown.build.prepareMs
    + breakdown.build.cloneMs
    + breakdown.build.reduceMs
    + breakdown.build.validateMs
    + breakdown.build.diffMs;
  breakdown.build.reduceMs += breakdown.buildMs - measured;
}

export type V2StateLoadBlockReason =
  | StateEnvelopeV2LoadFailureReason
  | StateV2ManifestLoadFailureReason
  | StateV2AuthorityWitnessLoadFailureReason
  | StateV2ScopeTransitionFailureReason
  | CorruptStatePublicationV2FailureReason
  | "authority-witness-manifest-missing"
  | "authority-witness-mismatch"
  | "authority-witness-save-failed"
  | "legacy-v2-downgrade-artifacts-present"
  | "manifest-presence-unreadable"
  | "manifest-disappeared"
  | "manifest-envelope-missing"
  | "manifest-envelope-behind"
  | "indexeddb-authority-load-failed"
  | "indexeddb-authority-recovery-failed"
  | "migration-authority-commit-interrupted"
  | "migration-hold-unreadable"
  | "envelope-remote-index-corrupt"
  | "envelope-anchors-corrupt"
  | "envelope-remote-index-and-anchors-corrupt"
  | "corrupt-state-recovery-hold-unreadable"
  | "corrupt-state-recovery-hold-mismatch"
  | "public-1.1.3-cutover-backup-unreadable"
  | "public-1.1.3-cutover-marker-mismatch"
  | "public-1.1.3-cutover-finalization-failed"
  | "v2-mutation-ledger-migration-failed"
  | "layout-migration-conflict"
  | "v2-state-load-failed";

interface V2StateLoadBlock {
  version: 2;
  kind: "v2-state-load-block";
  authority: "v2" | "v1-precommit" | "unknown";
  reason: V2StateLoadBlockReason;
  detectedAt: number;
  detail?: string;
}
import {
  type LocalFileEntry,
  type LocalFolderEntry,
  type RemoteFileEntry,
  type RemoteFolderEntry,
  type BaseFileEntry,
  type SyncPlanItem,
  type SyncDecisionToken,
  type PlanReviewCounts,
  type PlanReviewItem,
  type RemoteSyncState,
  type SyncScope,
  type PlanReviewAuthorization,
  type CanonicalPlanIdentityV2,
  type MutationIntent,
  type MutationIntentV1,
  type MutationReceiptV1,
  type MutationLedgerEntryV1,
  type ManualMutationResolutionV1,
  type FileConsolidationStepV2,
  type FileConsolidationSettlementV2,
  type OccupiedTargetMoveSettlementV2,
  type CommunityPluginBundleSettlementV2,
  type ManualMutationResolutionAuditV1,
  type ReceiptedRenameAnchorCollisionEvidenceV1,
  type MutationRecoveryHistory,
  type SyncRunFacts,
  type SyncFileErrorFactV1,
  type LocalFolderMoveHintV1,
  type LocalFolderDeleteHintV1,
  type V2ActivationReviewKind,
  SyncActionType,
  planDigest,
  sameCanonicalPlanIdentityV2,
  sameSyncScope, type FolderRenameTargetOccupiedIssueCodeV1,
} from "./types";
import { BaseContentCache, isTextFile } from "./base-content-cache";
import {
  parseWebDavRemoteSnapshotCache,
  serializeWebDavRemoteSnapshotCache,
  type WebDavRemoteSnapshotCacheV1,
} from "./remote-snapshot-cache";
import {
  type LocalDeleteDecisionKind,
  type LocalDeleteDecisionV1,
  readLocalDeleteDecisions,
  serializeLocalDeleteDecisionHashes,
  parseLocalDeleteDecisionHashes,
} from "./local-delete-decision";

export class SyncPathMutationRecoveryError extends Error {
  constructor(message = "Cannot change sync paths while mutation recovery is unresolved") {
    super(message);
    this.name = "SyncPathMutationRecoveryError";
  }
}

/** Exact recovery evidence cannot be reduced to the conservative reset capsule. */
export class ConservativeResetBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConservativeResetBlockedError";
  }
}

interface StateV2PreparedActivationInput {
  candidate: SyncStateEnvelopeV2;
  canonicalIdentity: CanonicalPlanIdentityV2;
  source: Public113MigrationInput;
  purpose?: "zero-plan" | "legacy-mutation-recovery";
  now?: number;
}

interface SyncExclusionFolderSnapshot {
  hadPendingReview: boolean;
  remoteFolderPaths: string[];
}

interface SyncScopeExpansionMarkerV1 {
  version: 1;
  kind: "sync-scope-expansion";
  revision: number;
  previousSettingsFingerprint: string;
  targetSettingsFingerprint: string;
  source: {
    scope: SyncScope;
    commitSeq: number;
    lifecycleEpoch: number;
    anchorFingerprint: string;
  };
  folders: RemoteFolderEntry[];
  folderScopeTransition?: {
    previous: FolderSyncScopeSnapshotV1;
    target: FolderSyncScopeSnapshotV1;
  };
  requiresCompleteRemoteIdentitySnapshot: boolean;
  createdAt: number;
}

interface SyncPathSettingsScopeChangeV1 {
  previousSettingsFingerprint: string;
  targetSettingsFingerprint: string;
  expandedFolderPaths: readonly string[];
  /** All source folder paths that remain in the final settings scope. */
  includedFolderPaths?: readonly string[];
  folderScopeTransition?: {
    previous: FolderSyncScopeSnapshotV1;
    target: FolderSyncScopeSnapshotV1;
  };
  requiresCompleteRemoteIdentitySnapshot?: boolean;
  retireLocalFolderMoveHintRemoteIds?: readonly string[];
  /** Exact unresolved uploads retained until this narrower scope is durable. */
  retainedMutationRecoveryScopeExit?: readonly Readonly<
    MutationLedgerEntryV1
  >[];
  now?: number;
}

type SyncScopeExpansionPreparation =
  | { status: "none" }
  | { status: "blocked"; revision: number }
  | { status: "ready"; revision: number };

type SyncScopeExpansionAcceptance =
  | { status: "none" | "blocked" | "stale"; accepted: 0 }
  | { status: "accepted"; accepted: number };

type ReviewedSharedFolderIdentityAcceptance =
  | { status: "blocked" | "stale"; accepted: 0 }
  | { status: "accepted"; accepted: number };

type ReviewedStaleIdentityRetirement =
  | {
      status: "blocked" | "stale";
      retiredFileAnchors: 0;
      retiredFolderAnchors: 0;
    }
  | {
      status: "accepted";
      retiredFileAnchors: number;
      retiredFolderAnchors: number;
    };

type ReviewedFolderSubtreeRestoreAcceptance =
  | {
      status: "blocked" | "stale";
      retiredFileAnchors: 0;
      retiredFolderAnchors: 0;
    }
  | {
      status: "accepted";
      retiredFileAnchors: number;
      retiredFolderAnchors: number;
    };

type ConfirmedDescendantFolderAcceptance =
  | { status: "none" | "blocked"; accepted: 0; evidenceFiles: 0 }
  | {
      status: "rejected";
      reason: ConfirmedDescendantFolderRejectionReasonV2;
      accepted: 0;
      evidenceFiles: 0;
    }
  | { status: "accepted"; accepted: number; evidenceFiles: number;
      /** F24: remote ids whose provably retired same-path anchor was
       *  superseded in the same state commit (audit trail). */
      supersededFolderRemoteIds?: string[] };

type ConfirmedDescendantFileEvidenceAcceptance =
  | { status: "none" | "blocked"; accepted: 0 }
  | { status: "accepted"; accepted: number };

interface ConfirmedDescendantFileReconstructionRootV1 {
  path: string;
  remoteId: string;
  confirmedGeneration: number;
}

interface ConfirmedDescendantFileReconstructionCheckpointV1 {
  version: 1;
  kind: "confirmed-descendant-file-reconstruction";
  scope: SyncScope;
  lifecycleEpoch: number;
  sourceCommitSeq: number;
  roots: ConfirmedDescendantFileReconstructionRootV1[];
  startedAt: number;
}

type ConfirmedDescendantFileReconstructionPreparation =
  | { status: "none" | "blocked"; roots: [] }
  | {
      status: "ready";
      roots: ConfirmedDescendantFileReconstructionRootV1[];
    };

interface V2MigrationAuthorizationInput {
  authorization: PlanReviewAuthorization;
  candidate: SyncStateEnvelopeV2;
  canonicalIdentity: CanonicalPlanIdentityV2;
}

interface MutationRecoveryQuarantineEntryV2 {
  version: 2;
  kind: "mutation-recovery-quarantine";
  operationId: string;
  reason: "receipted-upload-version-unreachable";
  quarantinedAt: number;
  scope: SyncScope;
  sourceCommitSeq: number;
  remoteId: string;
  evidence: {
    localMissing: true;
    completeRemoteIndex: true;
    remotePathMissing: true;
    remoteIdMissing: true;
    graphItemMissing: true;
  };
  record: MutationLedgerEntryV1;
}

interface Public113AncestorPreparation {
  hashesByPath: Readonly<Record<string, string>>;
  sourceEntries: number;
  published: number;
  rejected: number;
  unavailable: number;
}

/** Bounded, best-effort ancestor backfill outcome. */
interface AncestorBackfillResultV1 {
  candidates: number;
  verified: number;
  published: number;
  bytes: number;
  skippedReason: string | null;
}

/** Audit of a user-authorized forced reset that terminated unresolved
 * mutation tracking (user resolution; remote data is never touched). */
interface MutationForceResetAuditV1 {
  at: number;
  ledgerCount: number;
  quarantineCount: number;
  corrupt: boolean;
}

/** Plugin data keys for state persistence */
const KEY_BASE_SNAPSHOT = "easy-sync-base-snapshot";
const KEY_SIZE_EXCLUSION_BASELINE = "easy-sync-size-exclusion-baseline";
const KEY_PENDING_CONFLICTS = "easy-sync-pending-conflicts";
const KEY_PENDING_DELETES = "easy-sync-pending-remote-deletes";
const KEY_PENDING_ISSUES = "easy-sync-pending-issues";
const INDEXED_DB_JOURNAL_REBUILD_BUDGET_KEY =
  "easy-sync-indexeddb-journal-rebuild-budget-v1";
const INDEXED_DB_JOURNAL_REBUILD_BUDGET_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Runtime leftovers are cheap to rescan; once an hour is enough. */
const LOCAL_STORAGE_RUNTIME_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
/** Ancestor sweep walks the object directory; daily is enough. */
const LOCAL_STORAGE_ANCESTOR_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const KEY_LAST_SYNC_TIME = "easy-sync-last-sync-time";
const KEY_PLAN_REVIEW_ACTIVE = "easy-sync-plan-review-active";
const KEY_PLAN_REVIEW_COUNTS = "easy-sync-plan-review-counts";
const KEY_PLAN_REVIEW_ITEMS = "easy-sync-plan-review-items";
const KEY_PLAN_REVIEW_DIGEST = "easy-sync-plan-review-digest";
const KEY_PLAN_REVIEW_REVISION = "easy-sync-plan-review-revision";
const KEY_PLAN_REVIEW_SCOPE = "easy-sync-plan-review-scope";
const KEY_PLAN_REVIEW_CANONICAL_IDENTITY =
  "easy-sync-plan-review-canonical-identity-v2";
const KEY_SYNC_HISTORY = "easy-sync-history";
const KEY_GENERATION = "easy-sync-generation";
const KEY_BOUND_ACCOUNT = "easy-sync-bound-account";
const KEY_PUBLIC_MUTATION_LEDGER = "easy-sync-mutation-ledger";
const KEY_MUTATION_LEDGER = "easy-sync-v2-mutation-ledger";
const KEY_MANUAL_MUTATION_RESOLUTION_AUDIT =
  "easy-sync-v2-manual-mutation-resolution-audit";
/** Lightweight audit of a user-authorized forced reset that terminated all
 * unresolved mutation tracking (user resolution; no vault file is touched). */
const KEY_FORCE_RESET_AUDIT = "easy-sync-v2-force-reset-audit";
const KEY_V2_RECOVERY_QUARANTINE = "easy-sync-v2-recovery-quarantine";
const KEY_LOCAL_FOLDER_MOVE_HINTS = "easy-sync-local-folder-move-hints";
const KEY_LOCAL_FILE_MOVE_HINTS = "easy-sync-local-file-move-hints";
const KEY_LOCAL_FOLDER_DELETE_HINTS = "easy-sync-local-folder-delete-hints";
/**
 * Device-local one-shot authorizations for the cloud-deletion follow direction.
 * Kept out of the V2 shared envelope: another device must never inherit this
 * device's confirmation. The records are consumed per path after the delete
 * checkpoint settles.
 */
const KEY_LOCAL_DELETE_DECISIONS = "easy-sync-local-delete-decisions";
/** 片② 本机独有条目记录：原路径 ↔ 本机改动副本（片④ 消费、片⑤ 联动）。 */
const KEY_LOCAL_ONLY_COPIES = "easy-sync-local-only-copies";
/**
 * 「仅云端」记录：本机故意不保留字节的文件。设备本地事实，不进 V2 信封。
 *
   * 这里只是 `data.json` 镜像；权威副本是同名 sidecar
   * （{@link EASY_SYNC_STORAGE_LAYOUT} 的 `cloudOnlyRecordsFile`）。镜像存在是
   * 为了让 `loadData()` 一次读就能拿到记录，sidecar 用于在 `data.json` 被删、
   * 被宿主重写或损坏时恢复。丢失记录会让下一轮把已释放文件当成本地删除，所以
   * 读取失败的判定与 sidecar 回退都在 {@link resolveCloudOnlyRecordsCarrier} 里。
 */
const KEY_CLOUD_ONLY_RECORDS = "easy-sync-cloud-only-records";
/** 删除记录簿（设备本地记录族，不进 V2 信封、不进同步）。 */
const KEY_DELETION_LEDGER = "easy-sync-deletion-ledger";
/** The ledger is an append-only JSONL sidecar now; these thresholds bound the
 *  dead-line growth without paying a rewrite on every healthy round. */
const DELETION_LEDGER_COMPACT_EXPIRED_THRESHOLD = 1_000;
const DELETION_LEDGER_COMPACT_DEAD_LINES_THRESHOLD = 200;
/** 片⑤ 忽略记忆：「留在本机，不再提醒」的本机清单（只影响提醒）。 */
const KEY_LOCAL_ONLY_IGNORE_MEMORY = "easy-sync-local-only-ignore-memory";
const KEY_RETAINED_EMPTY_COLLECTIONS = "easy-sync-retained-empty-collections";
const KEY_PENDING_PATH_IDENTITY_FOLDER_MOVES =
  "easy-sync-pending-path-identity-folder-moves";
const KEY_IDENTITY_LEDGER_SNAPSHOT = "easy-sync-identity-ledger-snapshot";
/** F49: device-local proof records for a repeated folder identity contradiction. */
const KEY_REMOTE_IDENTITY_DISPUTES = "easy-sync-remote-identity-disputes";
/** W2b-2: set while a rebuilt WebDAV identity ledger still awaits one successful round. */
const KEY_WEBDAV_LEDGER_REBUILD = "easy-sync-webdav-ledger-rebuild";
const KEY_COMMUNITY_PLUGIN_ENABLEMENT_STATE = "community-plugin-enablement-state";
const KEY_COMMUNITY_PLUGIN_MANIFEST_OBSERVATIONS =
  "community-plugin-manifest-observations";
const KEY_REMOTE_COMMUNITY_PLUGIN_CATALOG =
  "remote-community-plugin-catalog";
const KEY_COMMUNITY_PLUGIN_ADOPTION_MEMORY =
  "community-plugin-adoption-memory";
const KEY_CLOUD_BOOTSTRAP_CHECKPOINT_V2 =
  "easy-sync-cloud-bootstrap-checkpoint-v2";
const KEY_CONFIRMED_DESCENDANT_FILE_RECONSTRUCTION =
  "easy-sync-confirmed-descendant-file-reconstruction";
const KEY_SYNC_PATH_SETTINGS_REVISION =
  "easy-sync-sync-path-settings-revision";
const KEY_SYNC_PATH_SETTINGS_FINGERPRINT =
  "easy-sync-sync-path-settings-fingerprint";
const KEY_SYNC_SCOPE_EXPANSION =
  "easy-sync-sync-scope-expansion";
export type SyncHistoryStatus = "success" | "partial" | "cancelled" | "authExpired" | "failed" | "retry-pending" | "paused";

/**
 * Persisted progress of one partially-read remote delta enumeration
 * (join 弱网「稍后重试」案C, 2026-09-19). Mirrors the large-file `.part`
 * checkpoint philosophy: partial progress is never authoritative — it only
 * records where the read may resume; the authoritative remote snapshot is
 * still published exactly once the enumeration completes.
 */
export interface RemoteEnumCheckpoint {
  /** Identity of the sync scope this session belongs to; a mismatch discards. */
  scopeFingerprint: string;
  /** URL the next resume must request (Graph nextLink, or the first page). */
  nextUrl: string;
  /** DriveItems collected so far; appended page by page, deduplicated by the
   *  authoritative projection (latestById) at completion. */
  items: DriveItem[];
  startedAt: number;
  updatedAt: number;
}

/** One successfully read page. The durable checkpoint appends only these
 *  page slices instead of rewriting the whole accumulated item list. */
export interface RemoteEnumCheckpointPage {
  values: DriveItem[];
  nextUrl: string;
  updatedAt: number;
}

const REMOTE_ENUM_JOURNAL_KIND = "easy-sync-remote-enum-journal";
const REMOTE_ENUM_JOURNAL_SCHEMA_VERSION = 1;

/** Read the legacy single-JSON-object checkpoint. Kept so an upgrade can
 *  resume from a file written by an older build. */
function parseLegacyRemoteEnumCheckpoint(
  raw: string,
): RemoteEnumCheckpoint | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    typeof parsed !== "object"
    || parsed === null
    || typeof (parsed as RemoteEnumCheckpoint).scopeFingerprint !== "string"
    || !(parsed as RemoteEnumCheckpoint).scopeFingerprint
    || typeof (parsed as RemoteEnumCheckpoint).nextUrl !== "string"
    || !(parsed as RemoteEnumCheckpoint).nextUrl
    || !Array.isArray((parsed as RemoteEnumCheckpoint).items)
    || typeof (parsed as RemoteEnumCheckpoint).startedAt !== "number"
    || typeof (parsed as RemoteEnumCheckpoint).updatedAt !== "number"
  ) return null;
  return parsed as RemoteEnumCheckpoint;
}

/** Replay the append-only page journal.
 *
 *  The first line is a header; every following non-empty line is one page
 *  (`values`, `nextUrl`, `updatedAt`). A malformed tail line is a torn append
 *  and is ignored; a malformed line before the tail invalidates the whole
 *  journal (resume would otherwise skip pages). */
function parseRemoteEnumJournal(
  raw: string,
): RemoteEnumCheckpoint | null {
  const lines = raw.split(/\r?\n/);
  if (lines.length === 0) return null;
  let header: unknown;
  try {
    header = JSON.parse(lines[0] ?? "");
  } catch {
    return null;
  }
  if (
    typeof header !== "object"
    || header === null
    || (header as { kind?: unknown }).kind !== REMOTE_ENUM_JOURNAL_KIND
    || (header as { schemaVersion?: unknown }).schemaVersion
      !== REMOTE_ENUM_JOURNAL_SCHEMA_VERSION
    || typeof (header as { scopeFingerprint?: unknown }).scopeFingerprint
      !== "string"
    || !(header as { scopeFingerprint: string }).scopeFingerprint
    || typeof (header as { startedAt?: unknown }).startedAt !== "number"
  ) return null;

  const items: DriveItem[] = [];
  let nextUrl = "";
  let updatedAt = 0;
  let pages = 0;
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (!line.trim()) continue;
    let page: unknown;
    try {
      page = JSON.parse(line);
    } catch {
      // A torn final append has no complete line after it. Anything earlier
      // means a middle page is lost, so the caller must re-scan from scratch.
      if (lines.slice(index + 1).every((remaining) => !remaining.trim())) break;
      return null;
    }
    if (
      typeof page !== "object"
      || page === null
      || !Array.isArray((page as { values?: unknown }).values)
      || typeof (page as { nextUrl?: unknown }).nextUrl !== "string"
      || !(page as { nextUrl: string }).nextUrl
      || typeof (page as { updatedAt?: unknown }).updatedAt !== "number"
    ) return null;
    items.push(...(page as { values: DriveItem[] }).values);
    nextUrl = (page as { nextUrl: string }).nextUrl;
    updatedAt = (page as { updatedAt: number }).updatedAt;
    pages += 1;
  }
  if (pages === 0 || !nextUrl) return null;
  return {
    scopeFingerprint: (header as { scopeFingerprint: string }).scopeFingerprint,
    nextUrl,
    items,
    startedAt: (header as { startedAt: number }).startedAt,
    updatedAt,
  };
}

export interface SyncHistoryEntry {
  id: string;
  mode: "manual" | "auto" | "first";
  status: SyncHistoryStatus;
  startedAt: number;
  endedAt: number;
  uploaded: number;
  downloaded: number;
  foldersCreated?: number;
  foldersMoved?: number;
  foldersDeleted?: number;
  filesMoved?: number;
  deleted: number;
  /** Historical compatibility sum: real conflicts + cloud-deleted files
   *  awaiting local confirmation. Kept as-is for old readers. */
  conflicts: number;
  /** The cloud-deletion part of `conflicts` this round (A2, 2026-10-26).
   *  Optional: absent on entries written before the split. When present the
   *  report table reads it directly instead of re-counting retained rows. */
  remoteDeletePending?: number;
  deferred?: number;
  skipped: number;
  skippedLarge?: number;
  skippedIgnored?: number;
  skippedInvalidName?: number;
  /** Configuration-skip paths settled this round, capped and de-duplicated.
   *  Lets every history entry expand the same fold even on rounds where the
   *  sidebar no longer re-emits stable skips (2026-10-25 拍板). Absent on
   *  entries written before this field and on rounds with nothing skipped. */
  skipPaths?: string[];
  /** Folder exclusions applied to the round's local scan, capped and
   *  de-duplicated. Display-only snapshot for the history fold; absent on
   *  older entries and on rounds without folder exclusions. */
  excludedFolders?: string[];
  /** True unique folder count before the retention cap; present only when
   *  the retained path list was truncated. */
  excludedFoldersTotal?: number;
  errors: number;
  message: string;
  files: FileProgress[];
  uploadBytes?: number;
  uploadReadMs?: number;
  /**
   * @deprecated Summed per-call upload wall clock from older builds. It
   * divided throughput by the pool depth, so no new entry writes it; the
   * round's transfer facts (`transferRates`) use the busy wall clock. Kept
   * optional so history entries from older builds still parse.
   */
  uploadNetworkMs?: number;
  peakUploads?: number;
  /** Passive connection-speed reading derived from this run's byte transfers. */
  transferRates?: TransferRateFactsV1;
  /** Aggregated status of one continuing mutation-recovery event. */
  recovery?: MutationRecoveryHistory;
  /** Aggregated GET-only scope proof; not included in file action counts. */
  remoteScopeRecovery?: RemoteScopeRecoveryVerificationSummary;
  /** Explicit executor-owned facts. Missing only on legacy history entries. */
  runFacts?: SyncRunFacts;
}

export interface PendingIssue {
  path: string;
  actionType: SyncActionType;
  /** Stable, localization-independent route for a supported resolution UI. */
  issueCode?:
    | "anchored-folder-missing-local"
    | "anchored-folder-missing-remote"
    | "identity-replacement-ambiguous"
    | "unanchored-shared-folder"
    | "folder-location-choice"
    | "local-rename-evidence-conflict"
    | "local-subtree-changed"
    | "remote-subtree-changed"
    | "target-occupied" | FolderRenameTargetOccupiedIssueCodeV1
    | "parent-chain-incomplete"
    | "scope-crossing"
    | "transfer-network"
    | "transfer-remote-moving"
    | "one-way-folder-retained"
    /** 「仅云端」记录不可读或已丢失。这不是某个文件的失败，而是这台设备的
     *  释放清单不可信：本轮所有云端删除都被暂停，直到记录恢复或用户运行
     *  「恢复所有仅云端文件」。路径固定为空串——它描述的是整台设备的状态，
     *  不是某一行文件。 */
    | "cloud-only-records-unreadable"
    /** 自动补名单被「范围外缺席」阻断：有已释放文件本机没有、又在排除范围里，
     *  补名单无法证明云端副本的安全。路径固定为空串；只用于设备级说明行。 */
    | "cloud-only-records-blocked-by-scope"
    /** 本机删掉的文件夹里只剩「仅云端」文件：普通删除走不过空壳门，云端删除
     *  永远被延后。这不是失败，是一个等用户决定的岔口——删云端（进回收站，
     *  可找回）还是取回本机。判定在 `sync-executor.ts` 的
     *  `executeDeleteRemoteFolderItem`，出口见按需下载专题「文件夹」。 */
    | "released-files-in-folder"
      /** Community-plugin identity blocks that no code path can auto-resolve.
       *  They are deterministic (nothing was written; only a fact change — a
       *  repaired manifest, a renamed/removed directory, one side re-installed
       *  as the same plugin — can clear them), so they are filed as
       *  external-dependency rows instead of "this build cannot finish it"
       *  diagnoses. The drift shape normally becomes a whole-bundle review row
       *  before execution; the code here only covers the execution-time
       *  backstop (the review guard could not read the cloud manifest). */
    | "plugin-manifest-invalid"
    | "plugin-identity-collision"
    | "plugin-identity-drift"
    | "vault-name-following"
    | "vault-name-occupied"
    | "vault-name-external";
  reason?: string;
  updatedAt: number;
  fileSize?: number;
  /** M17: content hash/etag at time of failure — used to detect version changes */
  localHash?: string;
  remoteETag?: string;
  /** M17: consecutive failures with same version. >= 3 → circuit breaker. */
  consecutiveFailures?: number;
  /**
   * The real failure reason a breaker-deferred row keeps showing (2026-11-30).
   *
   * The breaker sentence replaces `reason` once the row is deferred, which
   * used to erase the actual cause for every round after the third failure.
   * The first breaker round copies the cause here; later rounds re-read this
   * field (never the rendered sentence, which would nest). Copy only — the
   * breaker, the pause gate and planning do not read it.
   */
  breakerCause?: string;
  /**
   * This row is the engine's own bounded breaker back-off (2026-11-30).
   *
   * The termination tracker used to recognise these rows by comparing the
   * stored `reason` against the raw `reason.circuitBreaker` key prefix — but
   * `reason` is a **rendered** sentence by the time it is persisted, so the
   * comparison never matched in production and the tracker filed every
   * breaker row as a non-retryable diagnosis ("this version cannot finish
   * it… report it to the author"), contradicting the row's own "manual sync
   * retries immediately". A structured flag removes the translation
   * dependency. Copy/classification only: the breaker's own arming still
   * reads `consecutiveFailures` + `issueCode`.
   */
  breakerDeferral?: boolean;
  /** Evidence-only failure facts of the last attempt (A3, 2026-10-26). Absent
   *  on rows written before the field existed; never read by the breaker,
   *  the pause gate or planning (see `SyncFileErrorFactV1`). */
  error?: SyncFileErrorFactV1;
  /** Structured names for the vault-name following/occupied rows. */
  vaultRename?: { targetName: string; originalName?: string };
}

/** Top-level plugin data structure */
interface PluginData {
  [KEY_BASE_SNAPSHOT]: Record<string, BaseFileEntry>;
  // Mirror of the last completed plan's SkipLargeFile settled paths
  // (2026-09-16 方案单 §十二). Optional: absent on untouched stores and
  // normalizes to an empty baseline.
  [KEY_SIZE_EXCLUSION_BASELINE]?: string[];
  [KEY_PENDING_CONFLICTS]: SyncPlanItem[];
  [KEY_PENDING_DELETES]: SyncPlanItem[];
  [KEY_PENDING_ISSUES]: PendingIssue[];
  [KEY_LAST_SYNC_TIME]: number;
  [KEY_PLAN_REVIEW_ACTIVE]: boolean;
  [KEY_PLAN_REVIEW_COUNTS]: PlanReviewCounts | null;
  [KEY_PLAN_REVIEW_ITEMS]: PlanReviewItem[];
  [KEY_PLAN_REVIEW_DIGEST]: string;
  [KEY_PLAN_REVIEW_REVISION]: number;
  [KEY_PLAN_REVIEW_SCOPE]: SyncScope | null;
  [KEY_PLAN_REVIEW_CANONICAL_IDENTITY]: CanonicalPlanIdentityV2 | null;
  [KEY_SYNC_HISTORY]: SyncHistoryEntry[];
  [KEY_GENERATION]: number;
  [KEY_BOUND_ACCOUNT]: string;
  [KEY_PUBLIC_MUTATION_LEDGER]: MutationLedgerEntryV1[];
  [KEY_MUTATION_LEDGER]: MutationLedgerEntryV1[];
  [KEY_MANUAL_MUTATION_RESOLUTION_AUDIT]: ManualMutationResolutionAuditV1[];
  [KEY_V2_RECOVERY_QUARANTINE]: MutationRecoveryQuarantineEntryV2[];
  [KEY_FORCE_RESET_AUDIT]: MutationForceResetAuditV1 | null;
  [KEY_LOCAL_FOLDER_MOVE_HINTS]: LocalFolderMoveHintV1[];
  [KEY_LOCAL_FILE_MOVE_HINTS]: LocalFolderMoveHintV1[];
  [KEY_LOCAL_FOLDER_DELETE_HINTS]: LocalFolderDeleteHintV1[];
  [KEY_LOCAL_DELETE_DECISIONS]: LocalDeleteDecisionV1[];
  [KEY_LOCAL_ONLY_COPIES]: LocalOnlyCopiesV1;
  // Mirror only; the sidecar under `state/` is authoritative (see the key).
  [KEY_CLOUD_ONLY_RECORDS]: CloudOnlyRecordsV1 | null;
  [KEY_DELETION_LEDGER]: DeletionLedgerV1;
  [KEY_LOCAL_ONLY_IGNORE_MEMORY]: LocalOnlyIgnoreMemoryV1;
  [KEY_RETAINED_EMPTY_COLLECTIONS]: RetainedEmptyCollectionsV1;
  [KEY_PENDING_PATH_IDENTITY_FOLDER_MOVES]: PendingPathIdentityFolderMovesV1;
  [KEY_IDENTITY_LEDGER_SNAPSHOT]: IdentityLedgerSnapshotV1 | null;
  // F49: optional device-local proof records for a repeated folder identity
  // contradiction; absent on untouched stores.
  [KEY_REMOTE_IDENTITY_DISPUTES]?: RemoteIdentityDisputeStoreV1;
  [KEY_WEBDAV_LEDGER_REBUILD]: WebDavLedgerRebuildMarkerV1 | null;
  [KEY_COMMUNITY_PLUGIN_MANIFEST_OBSERVATIONS]:
    CommunityPluginManifestObservationV1[];
  [KEY_REMOTE_COMMUNITY_PLUGIN_CATALOG]:
    RemoteCommunityPluginCatalogV1 | null;
  [KEY_COMMUNITY_PLUGIN_ADOPTION_MEMORY]:
    CommunityPluginAdoptionMemoryV1 | null;
  [KEY_CLOUD_BOOTSTRAP_CHECKPOINT_V2]:
    CloudBootstrapPublicationCheckpointV2 | null;
  [KEY_CONFIRMED_DESCENDANT_FILE_RECONSTRUCTION]:
    ConfirmedDescendantFileReconstructionCheckpointV1 | null;
  [KEY_SYNC_PATH_SETTINGS_REVISION]: number;
  [KEY_SYNC_PATH_SETTINGS_FINGERPRINT]: string;
  [KEY_SYNC_SCOPE_EXPANSION]: SyncScopeExpansionMarkerV1 | null;
  [KEY_PUBLIC_113_CUTOVER]: Public113CutoverMarkerV2 | null;
}

const DEFAULT_DATA: PluginData = {
  [KEY_BASE_SNAPSHOT]: {},
  [KEY_SIZE_EXCLUSION_BASELINE]: [],
  [KEY_PENDING_CONFLICTS]: [],
  [KEY_PENDING_DELETES]: [],
  [KEY_PENDING_ISSUES]: [],
  [KEY_LAST_SYNC_TIME]: 0,
  [KEY_PLAN_REVIEW_ACTIVE]: false,
  [KEY_PLAN_REVIEW_COUNTS]: null,
  [KEY_PLAN_REVIEW_ITEMS]: [],
  [KEY_PLAN_REVIEW_DIGEST]: "",
  [KEY_PLAN_REVIEW_REVISION]: 0,
  [KEY_PLAN_REVIEW_SCOPE]: null,
  [KEY_PLAN_REVIEW_CANONICAL_IDENTITY]: null,
  [KEY_SYNC_HISTORY]: [],
  [KEY_GENERATION]: 0,
  [KEY_BOUND_ACCOUNT]: "",
  [KEY_PUBLIC_MUTATION_LEDGER]: [],
  [KEY_MUTATION_LEDGER]: [],
    [KEY_MANUAL_MUTATION_RESOLUTION_AUDIT]: [],
    [KEY_V2_RECOVERY_QUARANTINE]: [],
    [KEY_FORCE_RESET_AUDIT]: null,
    [KEY_LOCAL_FOLDER_MOVE_HINTS]: [],
    [KEY_LOCAL_FILE_MOVE_HINTS]: [],
    [KEY_LOCAL_FOLDER_DELETE_HINTS]: [],
    [KEY_LOCAL_DELETE_DECISIONS]: [],
    [KEY_LOCAL_ONLY_COPIES]: emptyLocalOnlyCopiesV1(),
  [KEY_CLOUD_ONLY_RECORDS]: null,
  // Device-local proof memory for F49/F56. Reset clears it; a normal load
  // preserves it so the two-round contradiction survives a reload.
  [KEY_REMOTE_IDENTITY_DISPUTES]: undefined,
  [KEY_DELETION_LEDGER]: emptyDeletionLedgerV1(),
    [KEY_LOCAL_ONLY_IGNORE_MEMORY]: createEmptyLocalOnlyIgnoreMemory(),
    [KEY_RETAINED_EMPTY_COLLECTIONS]: createEmptyRetainedEmptyCollections(),
    [KEY_PENDING_PATH_IDENTITY_FOLDER_MOVES]:
      createEmptyPendingPathIdentityFolderMoves(),
    [KEY_IDENTITY_LEDGER_SNAPSHOT]: null,
    [KEY_WEBDAV_LEDGER_REBUILD]: null,
    [KEY_COMMUNITY_PLUGIN_MANIFEST_OBSERVATIONS]: [],
    [KEY_REMOTE_COMMUNITY_PLUGIN_CATALOG]: null,
    [KEY_COMMUNITY_PLUGIN_ADOPTION_MEMORY]: null,
    [KEY_CLOUD_BOOTSTRAP_CHECKPOINT_V2]: null,
    [KEY_CONFIRMED_DESCENDANT_FILE_RECONSTRUCTION]: null,
    [KEY_SYNC_PATH_SETTINGS_REVISION]: 0,
    [KEY_SYNC_PATH_SETTINGS_FINGERPRINT]: "",
    [KEY_SYNC_SCOPE_EXPANSION]: null,
    [KEY_PUBLIC_113_CUTOVER]: null,
};

function createDefaultData(generation = 0, planRevision = 0): PluginData {
  return {
    ...DEFAULT_DATA,
    [KEY_BASE_SNAPSHOT]: {},
    [KEY_SIZE_EXCLUSION_BASELINE]: [],
    [KEY_PENDING_CONFLICTS]: [],
    [KEY_PENDING_DELETES]: [],
    [KEY_PENDING_ISSUES]: [],
    [KEY_PLAN_REVIEW_ITEMS]: [],
    [KEY_PLAN_REVIEW_DIGEST]: "",
    [KEY_PLAN_REVIEW_REVISION]: planRevision,
    [KEY_PLAN_REVIEW_SCOPE]: null,
    [KEY_PLAN_REVIEW_CANONICAL_IDENTITY]: null,
    [KEY_SYNC_HISTORY]: [],
    [KEY_GENERATION]: generation,
    [KEY_BOUND_ACCOUNT]: "",
    [KEY_PUBLIC_MUTATION_LEDGER]: [],
    [KEY_MUTATION_LEDGER]: [],
    [KEY_MANUAL_MUTATION_RESOLUTION_AUDIT]: [],
    [KEY_V2_RECOVERY_QUARANTINE]: [],
    [KEY_LOCAL_FOLDER_MOVE_HINTS]: [],
    [KEY_LOCAL_FILE_MOVE_HINTS]: [],
    [KEY_LOCAL_FOLDER_DELETE_HINTS]: [],
    [KEY_LOCAL_DELETE_DECISIONS]: [],
    [KEY_LOCAL_ONLY_COPIES]: emptyLocalOnlyCopiesV1(),
    [KEY_CLOUD_ONLY_RECORDS]: null,
    [KEY_REMOTE_IDENTITY_DISPUTES]: undefined,
    [KEY_DELETION_LEDGER]: emptyDeletionLedgerV1(),
    [KEY_LOCAL_ONLY_IGNORE_MEMORY]: createEmptyLocalOnlyIgnoreMemory(),
    [KEY_RETAINED_EMPTY_COLLECTIONS]: createEmptyRetainedEmptyCollections(),
    [KEY_PENDING_PATH_IDENTITY_FOLDER_MOVES]:
      createEmptyPendingPathIdentityFolderMoves(),
    [KEY_IDENTITY_LEDGER_SNAPSHOT]: null,
    [KEY_WEBDAV_LEDGER_REBUILD]: null,
    [KEY_COMMUNITY_PLUGIN_MANIFEST_OBSERVATIONS]: [],
    [KEY_REMOTE_COMMUNITY_PLUGIN_CATALOG]: null,
    [KEY_COMMUNITY_PLUGIN_ADOPTION_MEMORY]: null,
    [KEY_CLOUD_BOOTSTRAP_CHECKPOINT_V2]: null,
    [KEY_CONFIRMED_DESCENDANT_FILE_RECONSTRUCTION]: null,
    [KEY_SYNC_PATH_SETTINGS_REVISION]: 0,
    [KEY_SYNC_PATH_SETTINGS_FINGERPRINT]: "",
    [KEY_SYNC_SCOPE_EXPANSION]: null,
    [KEY_PUBLIC_113_CUTOVER]: null,
  };
}

function classifyV2StateLoadError(error: unknown): V2StateLoadBlockReason {
  if (error instanceof StateEnvelopeV2LoadError) return error.reason;
  if (error instanceof StateV2ManifestLoadError) return error.reason;
  if (error instanceof StateV2AuthorityWitnessLoadError) return error.reason;
  if (error instanceof CorruptStatePublicationV2Error) return error.reason;
  return "v2-state-load-failed";
}

function stateLoadErrorDetail(error: unknown): string {
  const describe = (value: unknown): string => value instanceof Error
    ? `${value.name}: ${value.message}`
    : String(value);
  const primary = describe(error);
  const cause = error instanceof StateV2AuthorityWitnessLoadError
    ? error.cause
    : undefined;
  return cause === undefined ? primary : `${primary}; cause=${describe(cause)}`;
}

function corruptionLoadBlockReason(
  corruption: StateEnvelopeV2CorruptionKind,
): V2StateLoadBlockReason {
  switch (corruption) {
    case "remote-index":
      return "envelope-remote-index-corrupt";
    case "anchors":
      return "envelope-anchors-corrupt";
    case "remote-index-and-anchors":
      return "envelope-remote-index-and-anchors-corrupt";
  }
}

function protocolBindingForManifest(
  hold: MigrationHoldV2 | null,
  manifest: StateV2Manifest,
): SharedSyncProtocolBinding | undefined {
  if (
    !hold?.protocolBinding
    || !sameSyncScope(hold.scope, manifest.scope)
    || hold.candidate.meta.commitSeq !== manifest.stateCommitSeq
    || hold.candidate.meta.lifecycleEpoch !== manifest.lifecycleEpoch
  ) {
    return undefined;
  }
  return structuredClone(hold.protocolBinding);
}

const CONTENT_FACT_VOLATILE_KEYS = new Set([
  "commitSeq",
  "committedAt",
  "deltaLink",
  "cursorRevision",
  "updatedAt",
  "consecutiveFailures",
  "downloadUrl",
]);

/** Canonical content view of a V2 envelope: bookkeeping fields that advance
 *  on every publication are excluded, so republishing identical content
 *  (rotated delta cursor, rewritten commit meta) compares equal. */
function contentFactsCanonicalJson(value: unknown): string {
  const canonical = (entry: unknown): unknown => {
    if (entry === null || typeof entry !== "object") {
      return typeof entry === "number" && Number.isNaN(entry) ? "NaN" : entry;
    }
    if (Array.isArray(entry)) return entry.map(canonical);
    const record = entry as Record<string, unknown>;
    const next: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      if (CONTENT_FACT_VOLATILE_KEYS.has(key)) continue;
      const canonicalEntry = canonical(record[key]);
      if (canonicalEntry !== undefined) next[key] = canonicalEntry;
    }
    return next;
  };
  return JSON.stringify(canonical(value));
}

interface StateV2StorageAuthorityEvidenceBase {
  /** Raw envelope publication sequence (bookkeeping). */
  stateCommitSeq: number;
  /** Sequence of the last commit whose content facts changed; identical
   *  republishing (rotated delta cursor, rewritten commit meta) does not
   *  advance it. */
  contentFactCommitSeq: number;
  lifecycleEpoch: number;
}

type StateV2StorageAuthorityEvidence =
  | (StateV2StorageAuthorityEvidenceBase & {
      kind: "json";
      databaseId: null;
    })
  | (StateV2StorageAuthorityEvidenceBase & {
      kind: "indexeddb";
      databaseId: string;
    });

/** Options a `commitV2State` builder can use to skip duplicate work it has
 *  already proven. They never relax a revision, scope, receipt or validation
 *  conclusion; they only avoid recomputing a fact the builder already knows. */
interface V2CommitOptions {
  /** The returned envelope already passed `validateEnvelope` unchanged. */
  candidateValidated?: boolean;
  /** The returned envelope provably changed content facts, not only
   *  bookkeeping fields. Builders set this while they run. */
  contentFactsChanged?: boolean;
  /** Cheap builder-specific classifier for content-fact equality; when it
   *  answers true/false the whole-envelope canonical comparison is skipped.
   *  Returning undefined keeps the canonical fallback. */
  classifyContentFacts?: (
    previous: SyncStateEnvelopeV2,
    candidate: SyncStateEnvelopeV2,
  ) => boolean;
}

export class StateManager {
  private hintCommitBatcher = new LocalHintWriteBatcher<PluginData, boolean>(
    (build) => this.commitPluginData(build),
  );
  private data: PluginData;
  private pluginDataCommitQueue: Promise<void> = Promise.resolve();
  /** True when the last `prepareSyncScopeExpansion` observed a device-local
   *  scope-expansion marker, even if it retired it as stale/already-applied.
   *  The executor uses it to keep same-path folder fusion away from a folder
   *  that is re-entering scope. */
  private lastScopeExpansionMarkerObserved = false;

  get hadScopeExpansionMarker(): boolean {
    return this.lastScopeExpansionMarkerObserved;
  }
  /** Device-local deletion ledger, physically an append-only JSONL sidecar.
   *  It is deliberately outside `PluginData`: embedding it made every
   *  plugin-data write (checkpoints, round end, uploads, downloads) serialize
   *  the whole ledger, and a bulk delete re-wrote a growing ledger once per
   *  wave (O(N²) bytes). The family below is the in-memory view; the log is
   *  the durable one. */
  private deletionLedger: DeletionLedgerV1 = emptyDeletionLedgerV1();
  private deletionLedgerLoaded = false;
  private deletionLedgerLoadPromise: Promise<void> | null = null;
  /** Lines currently in the log (including dead/duplicate ones), used to
   *  decide when a compaction is worth one rewrite. */
  private deletionLedgerLineCount = 0;
  /** Set when the log exists but cannot be read. Writes stay blocked for the
   *  session so a temporary read failure cannot overwrite recoverable clues. */
  private deletionLedgerWriteBlocked = false;
  /** One diagnostic per load when the host adapter lacks append(): the
   *  fallback is still correct but rewrites the log, so field evidence can
   *  tell a slow bulk delete from a missing host primitive. */
  private deletionLedgerAppendFallbackWarned = false;
  /** Bumped by `load()` so an in-flight lazy-load task from the previous
   *  session cannot publish stale entries (or a stale write-block) into the
   *  new one (reset / self-heal reload). */
  private deletionLedgerEpoch = 0;
  /** Serializes append/compact/migrate. Folder deletes run concurrently
   *  (`Promise.all`) and each may record its own clue, so two first-time
   *  writers must never race a header write into the same file. */
  private deletionLedgerWriteQueue: Promise<void> = Promise.resolve();
  /** A crash can leave a torn last line without a newline; the next append
   *  must start on a fresh line or the first new entry merges into it and is
   *  lost by the parser. */
  private deletionLedgerNeedsNewline = false;
  private remoteState: RemoteSyncState | null = null;
  /** Paths whose enumeration checkpoint is already an append-only journal in
   *  this session. The first save materializes header + accumulated items;
   *  later pages append one line instead of rewriting the whole list. */
  private remoteEnumJournalReady = new Set<string>();
  private v2Envelope: SyncStateEnvelopeV2 | null = null;
  /** Lazily built `NFC(lastPath) -> first committed anchor` lookups; the
   *  committed envelope is replaced as a whole and is the generation marker. */
  private readonly fileAnchorLookup = new AnchorPathLookup<SyncAnchorV2>(
    (envelope) => (envelope as SyncStateEnvelopeV2).anchors.byAnchorId,
  );
  private readonly folderAnchorLookup = new AnchorPathLookup<FolderAnchorV2>(
    (envelope) => (envelope as SyncStateEnvelopeV2).folderAnchors?.byAnchorId,
  );
  private v2PathView: StatePathViewV2 | null = null;
  /** Exact-path lookup for the cached path view's base entries. `getBaseEntry`
   *  is called per decision/evidence row and per changed base entry; scanning
   *  the sorted base array each time was O(rows × anchors). */
  private baseEntryLookup: {
    view: StatePathViewV2;
    byPath: Map<string, BaseFileEntry>;
  } | null = null;
  private lastContentFactCommitSeq: number | null = null;
  /** Diagnostic-only clone cost for knife 0; reset by the executor per planning phase. */
  private envelopeCloneCount = 0;
  private envelopeCloneMs = 0;
  private v2Store: StateEnvelopeV2Store | null = null;
  private v2IndexedDbStore: StateV2IndexedDbActiveStore | null = null;
  private remoteScopeRecoveryEvidenceStore:
    RemoteScopeRecoveryEvidenceStore | null = null;
  private v2AuthorityWitnessStore: StateV2AuthorityWitnessStore | null = null;
  private v2ScopeTransitionStore: StateV2ScopeTransitionStore | null = null;
  private v2StateCommitQueue: Promise<void> = Promise.resolve();
  /**
   * 仅云端记录族的一次读改写必须独占当前快照：侧栏释放、轮末对账与
   * 执行器清理会并发调用，若各自从旧 `this.data` 计算再写盘，后写者会静默
   * 盖掉先写者的记录（下一轮可能把已释放文件的云端副本当普通删除处理）。
   * 队列覆盖所有公开变更入口；内部实现只在队内调用。
   */
  private cloudOnlyRecordsMutationQueue: Promise<void> = Promise.resolve();
  private migrationHoldStore: MigrationHoldV2Store | null = null;
  private migrationHold: MigrationHoldV2 | null = null;
  private v2CorruptRecoveryHoldStore:
    CorruptStateRecoveryHoldV2Store | null = null;
  private v2CorruptRecoveryHold:
    CorruptStateRecoveryHoldV2 | null = null;
  private v2CorruptPublicationStore:
    CorruptStatePublicationV2Store | null = null;
  private v2StateLoadBlock: V2StateLoadBlock | null = null;
  private v2CorruptionEvidence: StateEnvelopeV2CorruptionEvidence | null = null;
  private legacyStateAllowed = true;
  private mutationLedgerCorrupt = false;
  private mutationRecoveryQuarantineCorrupt = false;
  /**
   * 「仅云端」记录在本会话里不可信：载体存在过、却读不出来，或该设备用过
   * 本功能而记录空了。消费方据此抑制本轮所有云端删除——无法区分哪条路径是
   * 被释放的，所以只有全部不删是安全选择。
   */
  private cloudOnlyRecordsCorruptThisLoad = false;
  /** Transient: auto-recovery blocked by out-of-scope absences; not persisted. */
  cloudOnlyRecoveryBlockedByScope = false;
  /**
   * 记录族属于另一个云端（账号／仓库切换）。它仍然可读，只是不是当前 scope
   * 的事实；自动重建绝不能覆盖它，否则切回原云端时记录就真丢了。
   */
  private cloudOnlyRecordsScopeMismatchThisLoad = false;
  /**
   * 记录从未在本设备出现过（首次安装、从没用过本功能）。与上一条区分开：
   * 这时没有任何已释放文件，普通语义完全成立，不需要 fail-closed。
   */
  private cloudOnlyRecordsNeverSeenThisLoad = true;
  /**
   * Paths currently being re-downloaded (「下载回来」). While one is in flight
   * the planners must treat it as an ordinary remote file with no local copy,
   * so the normal download path can fetch it — but the release record stays
   * until the commit succeeds. If the round fails, the entry simply resumes
   * suppressing decisions and nothing was lost.
   */
  private readonly cloudOnlyHydratingPaths = new Set<string>();
  private communityPluginEnablementRetiredThisLoad = false;
  private ancestorStoreV2: AncestorStoreV2 | null = null;
  /** Device-local maintenance throttles; deliberately not persisted. */
  private lastRuntimeCleanupAt = 0;
  private lastAncestorCleanupAt = 0;
  /** One deferred maintenance pass; the timer keeps it off the round result. */
  private localStorageCleanupTimer: TimeoutHandle | null = null;
  /** A running sweep gates ancestor publication until it settles. */
  private ancestorMaintenanceTask: Promise<void> | null = null;
  private pendingV2AncestorContent = new Map<string, string | ArrayBuffer>();
  readonly baseContentCache = new BaseContentCache();
  /**
   * Regenerable state directories that the most recent reset could not remove
   * (e.g. a cloud client holding handles inside its sync root). Populated by
   * the shared directory cleanup; empty after any reset whose cleanup fully
   * succeeded. Disclosed to the user so the leftovers stay manually removable.
   */
  lastResetLeftoverDirectories: readonly string[] = [];

  constructor(private plugin: PluginDataStore) {
    this.data = createDefaultData();
  }

  /**
   * 当前账本的 sidecar 路径集（F1 云端分账）。
   *
   * **唯一取得点**：`getEasySyncPaths` 的所有调用都走这里，账本目录由插件
   * 按活动云端给出。插件没实现这个 seam（测试替身、窄适配器）时退回原地
   * 路径——与改造前逐字一致，缺省行为零变化。
   */
  private bookPaths(): ReturnType<typeof getEasySyncPaths> {
    return getEasySyncPaths(
      this.plugin.app.vault,
      this.plugin.manifest.id,
      this.plugin.activeCloudBookDirectory ?? null,
    );
  }

  /** Monotonically increasing counter — detects mid-sync resets or concurrent runs */
  get remoteGeneration(): number {
    return this.data[KEY_GENERATION];
  }

  /**
   * Settle the release-record carrier for this session.
   *
   * Three outcomes, and the difference between them is the whole safety story:
   *
   * - **records**: the family is loaded and planning may suppress decisions for
   *   those paths.
   * - **never seen**: no carrier anywhere and the device has never used the
   *   feature. Ordinary rules apply; nothing was ever released here.
   * - **corrupt**: a carrier exists but cannot be read, or the device has used
   *   the feature and the records are gone. The consumer must then suppress
   *   every cloud delete for the round, because it cannot tell which paths were
   *   released.
   *
   * The sidecar is authoritative. A `data.json` mirror is only adopted when the
   * sidecar has nothing at all, which is the upgrade path for a build that
   * wrote the mirror before the sidecar existed.
   */
  private async resolveCloudOnlyRecordsCarrier(): Promise<void> {
    this.cloudOnlyRecordsCorruptThisLoad = false;
    this.cloudOnlyRecordsScopeMismatchThisLoad = false;
    this.cloudOnlyRecordsNeverSeenThisLoad = true;
    const scope = this.v2Envelope?.scope
      ?? this.remoteState?.scope
      ?? null;
    const mirror = this.data[KEY_CLOUD_ONLY_RECORDS];
    if (!scope) {
      // No active cloud: nothing to compare against. Keep whatever the mirror
      // parsed (it may still drive the file-list projection) and defer all
      // safety judgement to the round that has a scope.
      if (mirror) {
        this.cloudOnlyRecordsNeverSeenThisLoad = !mirror.everEnabled;
      }
      return;
    }
    const paths = this.bookPaths();
    const carrier = {
      file: paths.cloudOnlyRecordsFile,
      nextFile: `${paths.cloudOnlyRecordsFile}.next`,
      previousFile: `${paths.cloudOnlyRecordsFile}.previous`,
    };
    let read: CloudOnlyCarrierReadV1;
    try {
      read = await loadCloudOnlyRecordsFromCarriersV1({
        adapter: this.plugin.app.vault.adapter,
        paths: carrier,
        scope,
      });
    } catch (error) {
      read = { kind: "unreadable", detail: String(error) };
    }
    if (read.kind === "records") {
      this.cloudOnlyRecordsNeverSeenThisLoad = false;
      // The carrier walk already picked the newest readable generation. The
      // mirror is this device's witness of how far it got: if the mirror holds
      // a NEWER generation than every readable carrier, the newest records were
      // lost and the mirror must not be rolled back (`DECISIONS` 2026-12-03.04).
      if (mirror && isNewerCloudOnlyRecordsV1(mirror, read.records)) {
        this.data = { ...this.data, [KEY_CLOUD_ONLY_RECORDS]: mirror };
        this.cloudOnlyRecordsCorruptThisLoad = true;
        this.plugin.diag?.warn(
          "state",
          "cloud-only records rolled back — the mirror holds a newer generation than any readable carrier; cloud deletes are suppressed this session",
          {
            mirrorRevision: mirror.revision,
            carrierRevision: read.records.revision,
          },
        );
        return;
      }
      this.data = { ...this.data, [KEY_CLOUD_ONLY_RECORDS]: read.records };
      // Repair the mirror when the sidecar is ahead of it (a previous write
      // may have landed only on the sidecar). Same content, same generation.
      if (!sameCloudOnlyRecordsV1(mirror ?? read.records, read.records)) {
        await this.commitPluginData((current) => ({
          ...current,
          [KEY_CLOUD_ONLY_RECORDS]: read.records,
        })).catch(() => undefined);
      }
      return;
    }
    if (read.kind === "scope-mismatch") {
      // Records belong to another cloud or book. They are not this round's
      // facts, but they prove the feature has been used, so the empty view is
      // suspicious rather than clean.
      this.data = { ...this.data, [KEY_CLOUD_ONLY_RECORDS]: null };
      this.cloudOnlyRecordsNeverSeenThisLoad = !read.records.everEnabled;
      this.cloudOnlyRecordsScopeMismatchThisLoad = true;
      this.cloudOnlyRecordsCorruptThisLoad =
        read.records.everEnabled && read.records.entries.length > 0;
      return;
    }
    if (read.kind === "unreadable") {
      this.data = { ...this.data, [KEY_CLOUD_ONLY_RECORDS]: null };
      this.cloudOnlyRecordsNeverSeenThisLoad = false;
      this.cloudOnlyRecordsCorruptThisLoad = true;
      this.plugin.diag?.warn(
        "state",
        "cloud-only records carrier is unreadable — cloud deletes are suppressed this session",
        { detail: read.detail },
      );
      return;
    }
    // Nothing on disk. The mirror is the only remaining evidence: if it says
    // the feature was used, the records were lost, not never created.
    if (mirror) {
      this.data = { ...this.data, [KEY_CLOUD_ONLY_RECORDS]: mirror };
      this.cloudOnlyRecordsNeverSeenThisLoad = !mirror.everEnabled;
      this.cloudOnlyRecordsCorruptThisLoad =
        mirror.everEnabled && mirror.entries.length === 0;
      if (mirror.entries.length > 0) {
        // Re-publish the authoritative carrier from the mirror instead of
        // keeping the family only in memory.
        await this.writeCloudOnlyRecordsCarrier(mirror).catch((error) => {
          this.plugin.diag?.warn(
            "state",
            "cloud-only records sidecar repair failed",
            { detail: String(error) },
          );
        });
      }
      return;
    }
    this.data = { ...this.data, [KEY_CLOUD_ONLY_RECORDS]: null };
  }

  /**
   * Paths that must be planned as deliberately absent. Empty when unreadable.
   *
   * A path being fetched back STAYS in this set, and that is load-bearing
   * (2026-12-01 data loss): removing it made the planner see (no local, remote,
   * base) — the exact shape of a local deletion — and delete the cloud copy of
   * a file the user had only asked to download. The fetch itself is not a plan
   * input at all: it is one queued side action that never runs the planner.
   */
  get cloudOnlyPaths(): readonly string[] {
    const family = this.data[KEY_CLOUD_ONLY_RECORDS];
    if (!family || this.cloudOnlyRecordsCorruptThisLoad) return [];
    return family.entries.map((entry) => entry.path);
  }

  /** Cloud identities of the same records, for stable-identity rename planning. */
  get cloudOnlyRemoteIds(): readonly string[] {
    const family = this.data[KEY_CLOUD_ONLY_RECORDS];
    if (!family || this.cloudOnlyRecordsCorruptThisLoad) return [];
    return family.entries.map((entry) => entry.remoteId);
  }

  get cloudOnlyRecords(): CloudOnlyRecordsV1 | null {
    return this.data[KEY_CLOUD_ONLY_RECORDS];
  }

  /**
   * True when the planner must not authorise any cloud deletion: a carrier was
   * unreadable, or this device has used the feature and the records are gone.
   * The consumer treats it as "suppress every `DeleteRemote` this round" —
   * strictly broader than the cloud-only paths themselves, because an
   * unreadable family cannot name the paths it lost.
   */
  get cloudOnlyRecordsCorrupt(): boolean {
    return this.cloudOnlyRecordsCorruptThisLoad;
  }

  /** True when the readable record family belongs to another cloud scope. */
  get cloudOnlyRecordsScopeMismatch(): boolean {
    return this.cloudOnlyRecordsScopeMismatchThisLoad;
  }

  /** True when no carrier existed and the feature was never used here. */
  get cloudOnlyRecordsNeverSeen(): boolean {
    return this.cloudOnlyRecordsNeverSeenThisLoad;
  }

  /** Sidecar paths for the active book. */
  private cloudOnlySidecarPaths(): CloudOnlySidecarPathsV1 {
    const paths = this.bookPaths();
    return {
      file: paths.cloudOnlyRecordsFile,
      nextFile: `${paths.cloudOnlyRecordsFile}.next`,
      previousFile: `${paths.cloudOnlyRecordsFile}.previous`,
    };
  }

  /** Write the sidecar first (verified), then the `data.json` mirror. */
  private async writeCloudOnlyRecordsCarrier(
    records: CloudOnlyRecordsV1,
  ): Promise<void> {
    const paths = this.cloudOnlySidecarPaths();
    assertCloudOnlySidecarLocation(paths);
    await writeCloudOnlyRecordsSidecarV1({
      adapter: this.plugin.app.vault.adapter,
      paths,
      records,
    });
    await this.commitPluginData((current) => ({
      ...current,
      [KEY_CLOUD_ONLY_RECORDS]: records,
    }));
  }

  /**
   * Commit one content change: bump the generation, write the sidecar (which
   * refuses to overwrite a newer on-disk generation), then the mirror.
   *
   * Every mutation goes through here so the four carriers always agree on the
   * revision (`DECISIONS` 2026-12-03.04). Repairs do not: they keep whatever
   * generation they read, which is why they call the low-level writer directly.
   */
  private async commitCloudOnlyRecordsChange(
    current: CloudOnlyRecordsV1 | null,
    next: CloudOnlyRecordsV1,
  ): Promise<CloudOnlyRecordsV1> {
    const bumped = bumpCloudOnlyRevisionV1(current, next);
    await this.writeCloudOnlyRecordsCarrier(bumped);
    this.data = { ...this.data, [KEY_CLOUD_ONLY_RECORDS]: bumped };
    return bumped;
  }

  /**
   * Run one family read-modify-write after every previously queued family
   * mutation has settled. The returned promise still rejects for its caller;
   * the tail itself always resolves so one failed write cannot wedge later
   * operations.
   */
  private enqueueCloudOnlyRecordsMutation<T>(
    task: () => Promise<T>,
  ): Promise<T> {
    const run = this.cloudOnlyRecordsMutationQueue.then(task);
    this.cloudOnlyRecordsMutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Record one released file. The sidecar write happens before anything is
   * deleted locally, so a failure here must abort the release instead of
   * leaving an unrecorded absent file.
   */
  async recordCloudOnlyFile(entry: CloudOnlyEntryV1): Promise<void> {
    await this.recordCloudOnlyFiles([entry]);
  }

  /**
   * Record a whole folder release in one family generation.
   *
   * Same contract as {@link recordCloudOnlyFile}: the write must be known to
   * have succeeded before the caller deletes any bytes. Rejected as a whole
   * when one path is ineligible or the ceiling would be crossed.
   */
  async recordCloudOnlyFiles(
    entries: readonly CloudOnlyEntryV1[],
  ): Promise<void> {
    if (entries.length === 0) return;
    await this.enqueueCloudOnlyRecordsMutation(async () => {
      const scope = this.v2Envelope?.scope ?? this.remoteState?.scope ?? null;
      if (!scope) throw new Error("Cannot record cloud-only files without an active scope");
      if (this.cloudOnlyRecordsCorruptThisLoad) {
        throw new Error("Cloud-only records are unreadable; refusing to add releases");
      }
      const current = this.data[KEY_CLOUD_ONLY_RECORDS]
        ?? emptyCloudOnlyRecordsV1(scope);
      const next = upsertCloudOnlyEntriesV1(current, entries);
      if (!next) {
        throw new Error(
          "Cloud-only records rejected: a path is not eligible or the family is full",
        );
      }
      if (sameCloudOnlyRecordsV1(current, next)) return;
      await this.commitCloudOnlyRecordsChange(current, next);
      this.cloudOnlyRecordsNeverSeenThisLoad = false;
    });
  }

  /** Drop release records by path (hydration, local recovery, subtree delete). */
  async removeCloudOnlyFiles(paths: readonly string[]): Promise<void> {
    await this.enqueueCloudOnlyRecordsMutation(async () => {
      const current = this.data[KEY_CLOUD_ONLY_RECORDS];
      if (!current) return;
      const next = removeCloudOnlyEntriesV1(current, paths);
      if (next === current) return;
      await this.commitCloudOnlyRecordsChange(current, next);
    });
  }

  /** Drop release records by cloud identity (rename follow, deleted remotely). */
  async removeCloudOnlyFilesByRemoteId(remoteIds: readonly string[]): Promise<void> {
    await this.enqueueCloudOnlyRecordsMutation(async () => {
      const current = this.data[KEY_CLOUD_ONLY_RECORDS];
      if (!current) return;
      const next = removeCloudOnlyEntriesByRemoteIdV1(current, remoteIds);
      if (next === current) return;
      await this.commitCloudOnlyRecordsChange(current, next);
    });
  }

  /** Replace the whole family (reconcile results, scope adoption). */
  async replaceCloudOnlyRecords(family: CloudOnlyRecordsV1): Promise<void> {
    await this.enqueueCloudOnlyRecordsMutation(
      () => this.replaceCloudOnlyRecordsUnlocked(family),
    );
  }

  private async replaceCloudOnlyRecordsUnlocked(
    family: CloudOnlyRecordsV1,
  ): Promise<void> {
    const current = this.data[KEY_CLOUD_ONLY_RECORDS];
    if (current && sameCloudOnlyRecordsV1(current, family)) return;
    // Reconcile results describe the same facts, so they must not be able to
    // roll the generation backwards; the bump keeps every carrier monotonic.
    await this.commitCloudOnlyRecordsChange(current, family);
    this.cloudOnlyRecordsCorruptThisLoad = false;
    this.cloudOnlyRecordsScopeMismatchThisLoad = false;
    this.cloudOnlyRecordsNeverSeenThisLoad = !family.everEnabled;
  }

  /**
   * Align release records with the committed facts. State-only: no local or
   * cloud mutation happens here.
   *
   * Three facts can drift while a file is released:
   * - the cloud identity still exists but at another path (rename/move), so the
   *   record would keep explaining an old absence and paint a phantom row;
   * - the bytes are back locally (restored by hand, or written by a path that
   *   never went through `fetchReleasedFile`), so the record protects nothing;
   * - the cloud identity is gone AND a different object now sits at the same
   *   path (another device deleted and re-uploaded). When the occupant provably
   *   carries the same bytes (a shared strong hash or cTag — never eTag alone,
   *   which is not cross-object content evidence), the record follows the
   *   replacement identity: the file the user released is still that file, and
   *   a same-path folder adoption must not download it back (`DECISIONS`
   *   2026-12-03.10 point 7). With different or unprovable content the record
   *   retires so the new file syncs normally (`DECISIONS` 2026-12-03.04).
   *   Neither branch authorises a delete — the old object is provably absent.
   *
   * A cloud identity that is merely absent (and whose path is still free) is
   * NOT touched: "missing" is a state the user resolves explicitly, and
   * dropping the record would remove the only explanation for the absence (and
   * unblock a later `DeleteRemote`).
   *
   * Returns whether the family changed. An unreadable family is left alone —
   * this pass cannot name what it lost.
   */
  async reconcileCloudOnlyRecords(
    isLocalFile: (path: string) => boolean,
    isReleasing?: (path: string) => boolean,
  ): Promise<boolean> {
    return this.enqueueCloudOnlyRecordsMutation(async () => {
      const current = this.data[KEY_CLOUD_ONLY_RECORDS];
      if (!current || this.cloudOnlyRecordsCorruptThisLoad) return false;
      const remoteSnapshot = this.remoteSnapshot;
    const remoteById = new Map<string, RemoteFileEntry>();
    for (const remote of remoteSnapshot) {
      remoteById.set(remote.driveId, remote);
    }
    // Same-path replacement is only provable against a COMPLETE index: an
    // absent identity inside a partial listing says nothing, and the path might
    // look free only because the listing stopped early.
    const remoteByPath = this.hasCompleteRemoteFileIndex
      ? new Map(remoteSnapshot.map((entry) => [entry.path, entry]))
      : null;
    const now = Date.now();
    let changed = false;
    const entries: CloudOnlyEntryV1[] = [];
    // 删除记录簿只在真有一条记录「云端已无」时才读：正常设备一次都不解析。
    let deletedByThisDevice: Set<string> | null = null;
    const wasDeletedByThisDevice = async (
      remoteId: string,
    ): Promise<boolean> => {
      if (!deletedByThisDevice) {
        await this.ensureDeletionLedgerLoaded();
        deletedByThisDevice = new Set(
          this.deletionLedger.entries.map((entry) => entry.remoteId),
        );
      }
      return deletedByThisDevice.has(remoteId);
    };
    // An occupant claimed by another record is that record's identity; reusing
    // it here would give two entries the same path, which the strict read
    // rejects and would turn the whole family unreadable.
    const recordRemoteIds = new Set(
      current.entries.map((entry) => entry.remoteId),
    );
    for (const entry of current.entries) {
      // A folder release writes every record before deleting any bytes. While
      // that batch is in flight the file is still on disk, but the absence it
      // is about to create is already recorded. Treating "local file exists"
      // as an abandoned release here would drop the record moments before the
      // delete lands — producing an unexplained absence and a cloud delete.
      if (isReleasing?.(entry.path) === true) {
        entries.push(entry);
        continue;
      }
      let local = false;
      try {
        local = isLocalFile(entry.path);
      } catch {
        // An unreadable local check says nothing about the file; keep the
        // record, which is the safe direction.
        local = false;
      }
      if (local) {
        changed = true;
        continue;
      }
      let remote = remoteById.get(entry.remoteId);
      let rebound = false;
      if (!remote) {
        const occupant = remoteByPath?.get(entry.path);
        if (occupant && occupant.driveId !== entry.remoteId) {
          // Same bytes at the same path are still the file this device
          // released; the cloud only replaced its identity (for example when a
          // folder was re-adopted at the same path). Follow the new identity so
          // the next round keeps suppressing it instead of downloading it back.
          // Cross-identity evidence is narrow on purpose: a shared strong hash
          // or cTag, never eTag alone. Unproven content retires the record
          // below, which keeps the 2026-12-03.04 behaviour.
          if (
            recordRemoteIds.has(occupant.driveId)
            || !cloudOnlyReplacementContentProvablyMatchesV1(entry, occupant)
          ) {
            changed = true;
            continue;
          }
          remote = occupant;
          rebound = true;
        }
      }
      if (!remote) {
        // 本设备亲手删掉的云端副本：删除记录簿里有同一个 id 的线索。记录
        // 原本解释的缺席已经是「我们自己删的」，继续留着只会画一条永远删
        // 不掉的「云端已没有」行；这也是「删除已回读确认、进程在清记录前
        // 退出」窗口的自愈出口（`DECISIONS` 2026-12-03.09）。
        if (await wasDeletedByThisDevice(entry.remoteId)) {
          changed = true;
          continue;
        }
        entries.push(entry);
        continue;
      }
      const factsChanged = rebound || remote.path !== entry.path
        || remote.size !== entry.size
        || remote.eTag !== entry.eTag
        || (remote.cTag || undefined) !== entry.cTag
        || (remote.sha256Hash || undefined) !== entry.sha256Hash;
      if (!factsChanged) {
        entries.push(entry);
        continue;
      }
      changed = true;
      entries.push({
        version: 1,
        remoteId: remote.driveId,
        path: remote.path,
        size: remote.size,
        eTag: remote.eTag,
        ...(remote.cTag ? { cTag: remote.cTag } : {}),
        ...(remote.sha256Hash ? { sha256Hash: remote.sha256Hash } : {}),
        // 只是改名/移动时内容没变，释放前本机时间仍然描述这份内容；真被别的
        // 设备改过才丢弃它，让列表按新的云端时间排位、取回按云端时间落盘。
        ...(entry.localMtime !== undefined
          && cloudOnlyContentMatches(entry, remote)
          ? { localMtime: entry.localMtime }
          : {}),
        ...(entry.localCtime !== undefined
          && cloudOnlyContentMatches(entry, remote)
          ? { localCtime: entry.localCtime }
          : {}),
        recordedAt: entry.recordedAt,
        lastRemoteSeenAt: now,
        source: entry.source,
        ...(entry.unresolved ? { unresolved: entry.unresolved } : {}),
      });
    }
      if (!changed) return false;
      entries.sort((left, right) =>
        left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
      await this.replaceCloudOnlyRecordsUnlocked({ ...current, entries });
      return true;
    });
  }

  /**
   * Mark a released path as "being fetched back".
   *
   * Callers must pair this with {@link finishCloudOnlyHydration} in a `finally`.
   * The exclusion is deliberately in-memory only: a crash loses it, which is
   * the safe direction — the record resumes suppressing and the next attempt
   * starts over.
   */
  beginCloudOnlyHydration(path: string): void {
    this.cloudOnlyHydratingPaths.add(path);
  }

  /**
   * Finish a hydration attempt.
   *
   * On success the record is removed; on failure it stays, which restores the
   * suppression for that path. Removing the record is a separate awaited write,
   * so "downloaded but record still present" is recoverable: the next round
   * sees a local file plus a record and treats the release as abandoned.
   */
  async finishCloudOnlyHydration(path: string, ok: boolean): Promise<void> {
    this.cloudOnlyHydratingPaths.delete(path);
    if (!ok) return;
    await this.removeCloudOnlyFiles([path]);
  }

  /** True when a hydration is in flight for this path (single-flight guard). */
  isCloudOnlyHydrating(path: string): boolean {
    return this.cloudOnlyHydratingPaths.has(path);
  }

  /** Await any background commit-witness append before shutdown. A failure
   *  leaves the IndexedDB authority intact; the next load's recovery
   *  reconciliation repairs the missing witness. */
  async settleIndexedDbWitness(): Promise<void> {
    await this.v2IndexedDbStore?.settleRecoveryWitness();
  }

  async close(): Promise<void> {
    await this.settleIndexedDbWitness().catch(() => undefined);
    await this.v2IndexedDbStore?.close();
    await this.remoteScopeRecoveryEvidenceStore?.close();
    this.v2IndexedDbStore = null;
    this.remoteScopeRecoveryEvidenceStore = null;
  }

  consumeCommunityPluginEnablementRetiredThisLoad(): boolean {
    const retired = this.communityPluginEnablementRetiredThisLoad;
    this.communityPluginEnablementRetiredThisLoad = false;
    return retired;
  }

  /** Bump the generation counter and persist immediately. Called by reset() before clearing
   *  state (to abort any in-flight sync), and by sync completion (to signal success). */
  async incrementRemoteGeneration(): Promise<void> {
    await this.save((current) => ({
      ...current,
      [KEY_GENERATION]: current[KEY_GENERATION] + 1,
    }));
  }

  /** Healthy round-end mark in one atomic commit (W3 2026-10-24): the round
   *  end used to pay two full plugin-data commits for these two scalars on
   *  every round. Merged here the pair is indivisible — where the old
   *  sequence could be interrupted between the timestamp and the bump. */
  async setLastSyncTimeAndIncrementGeneration(time: number): Promise<void> {
    await this.save((current) => ({
      ...current,
      [KEY_LAST_SYNC_TIME]: time,
      [KEY_GENERATION]: current[KEY_GENERATION] + 1,
    }));
  }

  /** Load all state from plugin data */
  async load(): Promise<void> {
    await this.loadStateAuthority();
    // Runs after every authority exit path (V2, legacy, blocked) so the plan
    // always has a settled three-state answer about the release records before
    // the first sync round reads them.
    await this.resolveCloudOnlyRecordsCarrier();
  }

  /**
   * Load the state authority (V2 manifest/envelope, or the legacy runtime).
   *
   * Every probe here is fail-closed: an unreadable presence, witness or
   * migration control record records a load block instead of letting a later
   * phase guess the authority.
   */
  private async loadStateAuthority(): Promise<void> {
    if (this.localStorageCleanupTimer !== null) {
      compatClearTimeout(this.localStorageCleanupTimer);
      this.localStorageCleanupTimer = null;
    }
    this.ancestorMaintenanceTask = null;
    await this.v2IndexedDbStore?.close();
    await this.remoteScopeRecoveryEvidenceStore?.close();
    this.v2Envelope = null;
    this.fileAnchorLookup.reset(); this.folderAnchorLookup.reset();
    this.v2PathView = null;
    this.baseEntryLookup = null;
    this.v2Store = null;
    this.v2IndexedDbStore = null;
    this.remoteScopeRecoveryEvidenceStore = null;
    this.v2AuthorityWitnessStore = null;
    this.v2ScopeTransitionStore = null;
    this.migrationHoldStore = null;
    this.migrationHold = null;
    this.v2CorruptRecoveryHoldStore = null;
    this.v2CorruptRecoveryHold = null;
    this.v2CorruptPublicationStore = null;
    this.v2StateLoadBlock = null;
    this.v2CorruptionEvidence = null;
    this.legacyStateAllowed = true;
    this.mutationLedgerCorrupt = false;
    this.mutationRecoveryQuarantineCorrupt = false;
    this.remoteState = null;
    this.ancestorStoreV2 = null;
    this.pendingV2AncestorContent.clear();
    this.deletionLedger = emptyDeletionLedgerV1();
    this.deletionLedgerLoaded = false;
    this.deletionLedgerLoadPromise = null;
    this.deletionLedgerLineCount = 0;
    this.deletionLedgerWriteBlocked = false;
    this.deletionLedgerAppendFallbackWarned = false;
    this.deletionLedgerNeedsNewline = false;
    this.deletionLedgerEpoch += 1;
    const layoutPaths = this.bookPaths();
    const legacyLayoutPaths = getEasySyncLegacyPaths(
      this.plugin.app.vault,
      this.plugin.manifest.id,
    );
    let layoutMigrationConflict: EasySyncRuntimeLayoutMigrationConflict | null =
      null;
    try {
      await ensureEasySyncRuntimeLayoutMigration(
        this.plugin.app.vault.adapter,
        layoutPaths,
        legacyLayoutPaths,
        this.plugin.layoutMigrationStorage,
      );
    } catch (error) {
      const conflict = toLayoutMigrationConflict(error);
      if (!conflict) throw error;
      // The migration only moves EasySync's own sidecars, so a conflict must
      // not abort the load: the envelope read, the block decision and the
      // mutation-ledger key migration below all still have to run. Recording it
      // here and blocking at a clean exit is what keeps
      // `migrateActiveMutationLedgerKeyIfRequired` — which bails out as soon as
      // a block exists — reachable.
      layoutMigrationConflict = conflict;
    }
    const saved = await this.plugin.loadData();
    if (saved) {
      await this.applyLoadedPluginData(saved);
    }
    // One-time upgrade: move the legacy data.json ledger into the append-only
    // sidecar before any other consumer reads it. A failure keeps the legacy
    // key in `this.data` (and therefore in every later save) and retries on
    // the next load; clues are never dropped to gain the write reduction.
    await this.migrateLegacyDeletionLedgerSidecar();
    // A deferred migration (unreadable adapter, blocked write) must not hide
    // the clues from this session's recovery list: merge the legacy family
    // into the in-memory view. The next load retries the file write.
    this.mergeLegacyDeletionLedgerIntoMemory();
    await this.retireCommunityPluginEnablementPluginData(saved ?? {});
    const paths = this.bookPaths();
    const adapter = this.plugin.app.vault.adapter;
    // Real Obsidian adapters expose exists(). Narrow compatibility/test
    // adapters that do not cannot reliably distinguish this new optional file
    // from another read target, so they remain on the legacy path.
    const activateLegacyState = async (): Promise<void> => {
      this.legacyStateAllowed = true;
      await this.baseContentCache.load(
        adapter,
        paths.baseContentFile,
        getEasySyncLegacyPaths(
          this.plugin.app.vault,
          this.plugin.manifest.id,
        ).baseContentFile,
      );
      this.remoteState = await this.loadRemoteState();
      this.applyLayoutMigrationConflictBlock(layoutMigrationConflict, "unknown");
    };
    if (typeof (adapter as Partial<DataAdapter>).exists === "function") {
      const loadInputs = await this.prepareV2StateLoadInputs({ paths, adapter });
      if (loadInputs.blocked) return;
      const {
        manifestPresent,
        authorityWitness,
        recoveredCorruptManifest,
        migrationHoldUnreadable,
        authorityWitnessStore,
        corruptRecoveryHoldStore,
      } = loadInputs;
      if (manifestPresent) {
        await this.activateCommittedV2Envelope({
          paths,
          adapter,
          authorityWitness,
          recoveredCorruptManifest,
          migrationHoldUnreadable,
          authorityWitnessStore,
          corruptRecoveryHoldStore,
          layoutMigrationConflict,
        });
        return;
      }

      if (authorityWitness) {
        this.legacyStateAllowed = false;
        this.setV2StateLoadBlock(
          "authority-witness-manifest-missing",
          "v2",
        );
        return;
      }
      let legacyDowngradeArtifactsPresent: boolean;
      try {
        legacyDowngradeArtifactsPresent =
          await adapter.exists(paths.stateV2RetiredManifestFile)
          || await adapter.exists(paths.stateV2RollbackFile);
      } catch {
        this.legacyStateAllowed = false;
        this.setV2StateLoadBlock(
          "manifest-presence-unreadable",
          "unknown",
        );
        return;
      }
      if (legacyDowngradeArtifactsPresent) {
        this.legacyStateAllowed = false;
        this.setV2StateLoadBlock(
          "legacy-v2-downgrade-artifacts-present",
          "unknown",
        );
        return;
      }
      await activateLegacyState();
      return;
    } else {
      this.v2ScopeTransitionStore = null;
      this.migrationHoldStore = null;
      this.migrationHold = null;
    }
    await activateLegacyState();
  }

  /**
   * Build the V2 stores and read the inputs that decide the state authority.
   *
   * Every probe is fail-closed: an unreadable presence, witness or migration
   * hold records a load block and hands the round back to the caller instead
   * of letting a later phase guess the authority. A corrupt publication is
   * recovered before the manifest-presence gate, so the recovered manifest
   * replaces the committed one that the transaction left momentarily absent.
   */
  private async prepareV2StateLoadInputs(args: {
    paths: ReturnType<typeof getEasySyncPaths>;
    adapter: DataAdapter;
  }): Promise<
    | { blocked: true }
    | {
        blocked: false;
        manifestPresent: boolean;
        authorityWitness: StateV2AuthorityWitness | null;
        recoveredCorruptManifest: StateV2Manifest | null;
        migrationHoldUnreadable: boolean;
        authorityWitnessStore: StateV2AuthorityWitnessStore;
        corruptRecoveryHoldStore: CorruptStateRecoveryHoldV2Store;
      }
  > {
    const { paths, adapter } = args;
    this.v2AuthorityWitnessStore = this.createV2AuthorityWitnessStore(paths);
    this.v2ScopeTransitionStore = this.createV2ScopeTransitionStore(paths);
    this.v2CorruptPublicationStore =
      this.createV2CorruptPublicationStore(paths);
    this.migrationHoldStore = new MigrationHoldV2Store(
      adapter,
      {
        committed: paths.stateV2MigrationHoldFile,
        next: paths.stateV2MigrationHoldNextFile,
      },
      {
        onLegacyHoldRetired: ({ path, phase }) => {
          this.plugin.diag?.warn(
            "state",
            "V2 migration hold retired — legacy v2 identity",
            {
              path,
              phase,
              mutations: 0,
            },
          );
        },
      },
    );
    this.v2CorruptRecoveryHoldStore =
      new CorruptStateRecoveryHoldV2Store(
        adapter,
        {
          committed: paths.stateV2CorruptRecoveryFile,
          next: paths.stateV2CorruptRecoveryNextFile,
        },
      );
    let corruptPublicationPresent: boolean;
    let scopeTransitionPresent: boolean;
    try {
      corruptPublicationPresent =
        await this.v2CorruptPublicationStore.hasControlRecord();
      scopeTransitionPresent =
        await adapter.exists(paths.stateV2ScopeTransitionFile)
        || await adapter.exists(paths.stateV2ScopeTransitionNextFile);
    } catch (error) {
      this.legacyStateAllowed = false;
      this.setV2StateLoadBlock(
        classifyV2StateLoadError(error),
        "v2",
        error,
      );
      return { blocked: true };
    }
    if (corruptPublicationPresent && scopeTransitionPresent) {
      this.legacyStateAllowed = false;
      this.setV2StateLoadBlock(
        "corrupt-state-publication-state-ambiguous",
        "v2",
      );
      return { blocked: true };
    }
    if (!corruptPublicationPresent) {
      try {
        await this.v2ScopeTransitionStore.recover();
      } catch (error) {
        this.legacyStateAllowed = false;
        this.setV2StateLoadBlock(
          error instanceof StateV2ScopeTransitionError
            ? error.reason
            : "scope-transition-state-ambiguous",
          "v2",
        );
        return { blocked: true };
      }
    }
    let manifestPresent: boolean;
    try {
      manifestPresent = await adapter.exists(paths.stateV2ManifestFile);
    } catch {
      // If manifest presence itself is unreadable, neither V1 nor V2 writes
      // are safe. Treat the authority as unknown and block before scan.
      this.legacyStateAllowed = false;
      this.setV2StateLoadBlock(
        "manifest-presence-unreadable",
        "unknown",
      );
      return { blocked: true };
    }
    let authorityWitness: StateV2AuthorityWitness | null;
    try {
      authorityWitness = await this.v2AuthorityWitnessStore.load();
    } catch (error) {
      this.legacyStateAllowed = false;
      this.setV2StateLoadBlock(
        classifyV2StateLoadError(error),
        manifestPresent ? "v2" : "unknown",
        error,
      );
      return { blocked: true };
    }
    let recoveredCorruptManifest: StateV2Manifest | null = null;
    if (corruptPublicationPresent) {
      // The committed manifest may be momentarily absent after the
      // transaction has retired the source slot but before promoting the
      // exact staged target. The source-bound publication journal owns this
      // gap, so recover it before applying the ordinary manifest-presence
      // authority gate.
      try {
        const recovered =
          await this.v2CorruptPublicationStore.recover();
        if (recovered) {
          this.legacyStateAllowed = false;
          this.remoteState = null;
          await this.v2CorruptRecoveryHoldStore.clear();
          this.v2CorruptRecoveryHold = null;
          await this.v2CorruptPublicationStore.finalize(recovered.record);
          recoveredCorruptManifest = recovered.manifest;
          manifestPresent = true;
          authorityWitness = await this.v2AuthorityWitnessStore.load();
        }
      } catch (error) {
        this.legacyStateAllowed = false;
        this.remoteState = null;
        this.setV2StateLoadBlock(
          classifyV2StateLoadError(error),
          "v2",
          error,
        );
        return { blocked: true };
      }
    }
    let migrationHoldUnreadable = false;
    try {
      this.migrationHold = await this.migrationHoldStore.load();
      if (this.migrationHold?.communityPluginEnablement) {
        this.communityPluginEnablementRetiredThisLoad = true;
        this.migrationHold =
          await this.migrationHoldStore
            .retireCommunityPluginEnablementCarrier();
      }
    } catch {
      this.legacyStateAllowed = false;
      this.setV2StateLoadBlock(
        "migration-hold-unreadable",
        manifestPresent ? "v2" : "v1-precommit",
      );
      if (!manifestPresent) return { blocked: true };
      migrationHoldUnreadable = true;
    }
    return {
      blocked: false,
      manifestPresent,
      authorityWitness,
      recoveredCorruptManifest,
      migrationHoldUnreadable,
      authorityWitnessStore: this.v2AuthorityWitnessStore,
      corruptRecoveryHoldStore: this.v2CorruptRecoveryHoldStore,
    };
  }

  /**
   * Select the committed V2 envelope and activate it.
   *
   * A present manifest is durable evidence that the manifest-last authority
   * transaction selected V2, so no later parse or load failure may expose the
   * V1 runtime again: every failure records a block and ends the load. This
   * method always returns — it never falls through to the legacy path.
   */
  private async activateCommittedV2Envelope(args: {
    paths: ReturnType<typeof getEasySyncPaths>;
    adapter: DataAdapter;
    authorityWitness: StateV2AuthorityWitness | null;
    recoveredCorruptManifest: StateV2Manifest | null;
    migrationHoldUnreadable: boolean;
    authorityWitnessStore: StateV2AuthorityWitnessStore;
    corruptRecoveryHoldStore: CorruptStateRecoveryHoldV2Store;
    layoutMigrationConflict: EasySyncRuntimeLayoutMigrationConflict | null;
  }): Promise<void> {
    const {
      paths,
      adapter,
      recoveredCorruptManifest,
      migrationHoldUnreadable,
      authorityWitnessStore,
      corruptRecoveryHoldStore,
      layoutMigrationConflict,
    } = args;
    let { authorityWitness } = args;
    // File existence is already durable evidence that the manifest-last
    // authority transaction selected V2. Never allow a later parse/load
    // failure to expose the V1 runtime again.
    this.legacyStateAllowed = false;
    this.remoteState = null;
    let manifest = recoveredCorruptManifest;
    if (!manifest) {
      try {
        manifest = await readStateV2Manifest(
          adapter,
          paths.stateV2ManifestFile,
        );
      } catch (error) {
        this.setV2StateLoadBlock(
          classifyV2StateLoadError(error),
          "v2",
          error,
        );
        return;
      }
    }
    if (!manifest) {
      this.setV2StateLoadBlock("manifest-disappeared", "v2");
      return;
    }
    if (
      authorityWitness
      && !sameStateV2AuthorityManifest(authorityWitness, manifest)
    ) {
      this.setV2StateLoadBlock("authority-witness-mismatch", "v2");
      return;
    }

    const store = this.createV2Store(paths);
    this.v2Store = store;
    let committed: SyncStateEnvelopeV2 | null;
    if (authorityWitness?.storageAuthority) {
      try {
        const selected = await this.loadSelectedIndexedDbStorage(
          paths,
          manifest,
          authorityWitness,
        );
        committed = selected.envelope;
        authorityWitness = selected.witness;
        this.v2IndexedDbStore = selected.store;
      } catch (error) {
        this.setV2StateLoadBlock(
          "indexeddb-authority-recovery-failed",
          "v2",
          error,
        );
        return;
      }
    } else {
      try {
        committed = await store.load(manifest.scope);
      } catch (error) {
        let failure: unknown = error;
        if (
          error instanceof StateEnvelopeV2LoadError
          && error.reason === "envelope-unsupported"
        ) {
          try {
            committed = await store.repairCursorOnly(manifest.scope);
          } catch (repairError) {
            failure = repairError;
            committed = null;
          }
        } else {
          committed = null;
        }
        if (!committed) {
          await this.settleFailedCommittedV2EnvelopeLoad({
            error,
            failure,
            migrationHoldUnreadable,
            store,
            manifest,
            corruptRecoveryHoldStore,
          });
          return;
        }
      }
    }
    if (!committed) {
      this.setV2StateLoadBlock("manifest-envelope-missing", "v2");
      return;
    }
    if (
      committed.meta.commitSeq < manifest.stateCommitSeq
      || committed.meta.lifecycleEpoch < manifest.lifecycleEpoch
    ) {
      this.setV2StateLoadBlock("manifest-envelope-behind", "v2");
      return;
    }
    if (migrationHoldUnreadable) {
      // The committed envelope remains the selected read-only V2 state,
      // but a corrupt migration control record cannot be used to recreate
      // a missing protocol-bound witness or finalize cutover metadata.
      this.activateV2Envelope(committed);
      return;
    }
    if (!authorityWitness) {
      try {
        authorityWitness = await authorityWitnessStore.publishActive(
          manifest,
          Date.now(),
          protocolBindingForManifest(this.migrationHold, manifest),
        );
      } catch (error) {
        this.setV2StateLoadBlock(
          "authority-witness-save-failed",
          "v2",
          error,
        );
        return;
      }
    }
    this.activateV2Envelope(committed);
    const cutoverFailure =
      await this.finalizePublic113CutoverIfRequired(paths);
    if (cutoverFailure) {
      this.setV2StateLoadBlock(cutoverFailure, "v2");
      return;
    }
    try {
      await this.migrateActiveMutationLedgerKeyIfRequired();
    } catch (error) {
      this.setV2StateLoadBlock(
        "v2-mutation-ledger-migration-failed",
        "v2",
        error,
      );
      return;
    }
    try {
      authorityWitness = await this.maybeSelectIndexedDbStorage(
        paths,
        manifest,
        authorityWitness,
        committed,
      );
    } catch (error) {
      this.setV2StateLoadBlock(
        "indexeddb-authority-load-failed",
        "v2",
        error,
      );
      return;
    }
    this.applyLayoutMigrationConflictBlock(layoutMigrationConflict, "v2");
    return;
  }
  /**
   * Settle a committed-envelope load that produced no usable envelope.
   *
   * The primary read and the cursor-only repair both failed, so this decides
   * the block: corruption evidence is inspected only while no migration hold
   * or corrupt record already speaks for the failure, and a recovery hold
   * that cannot be read — or that does not match that evidence — is refused
   * instead of resumed. Every path records a V2 load block, so the load ends
   * under V2 authority and never falls back to the legacy runtime.
   */
  private async settleFailedCommittedV2EnvelopeLoad(args: {
    error: unknown;
    failure: unknown;
    migrationHoldUnreadable: boolean;
    store: StateEnvelopeV2Store;
    manifest: StateV2Manifest;
    corruptRecoveryHoldStore: CorruptStateRecoveryHoldV2Store;
  }): Promise<void> {
    const {
      error,
      failure,
      migrationHoldUnreadable,
      store,
      manifest,
      corruptRecoveryHoldStore,
    } = args;
    if (
      error instanceof StateEnvelopeV2LoadError
      && error.reason === "envelope-unsupported"
      && !migrationHoldUnreadable
      && !isActiveMigrationHoldV2(this.migrationHold)
      && !this.mutationLedgerCorrupt
      && !this.mutationRecoveryQuarantineCorrupt
      && this.mutationLedger.length === 0
      && this.data[KEY_V2_RECOVERY_QUARANTINE].length === 0
    ) {
      try {
        this.v2CorruptionEvidence =
          await store.inspectCorruptCommitted({
            expectedScope: manifest.scope,
            minimumCommitSeq: manifest.stateCommitSeq,
            minimumLifecycleEpoch: manifest.lifecycleEpoch,
          });
      } catch {
        this.v2CorruptionEvidence = null;
      }
    }
    try {
      this.v2CorruptRecoveryHold =
        await corruptRecoveryHoldStore.load();
    } catch {
      this.setV2StateLoadBlock(
        "corrupt-state-recovery-hold-unreadable",
        "v2",
      );
      return;
    }
    if (
      this.v2CorruptRecoveryHold
      && (
        !this.v2CorruptionEvidence
        || this.v2CorruptRecoveryHold.sourceDigest
          !== this.v2CorruptionEvidence.sourceDigest
        || this.v2CorruptRecoveryHold.sourceCommitSeq
          !== this.v2CorruptionEvidence.sourceCommitSeq
        || this.v2CorruptRecoveryHold.sourceLifecycleEpoch
          !== this.v2CorruptionEvidence.sourceLifecycleEpoch
        || this.v2CorruptRecoveryHold.corruption
          !== this.v2CorruptionEvidence.corruption
        || !sameSyncScope(
          this.v2CorruptRecoveryHold.scope,
          this.v2CorruptionEvidence.scope,
        )
      )
    ) {
      this.setV2StateLoadBlock(
        "corrupt-state-recovery-hold-mismatch",
        "v2",
      );
      return;
    }
    this.setV2StateLoadBlock(
      this.v2CorruptionEvidence
        ? corruptionLoadBlockReason(
            this.v2CorruptionEvidence.corruption,
          )
        : classifyV2StateLoadError(failure),
      "v2",
      failure,
    );
    return;
  }

  /**
   * Apply one persisted plugin-data record onto the in-memory state.
   *
   * Every field degrades to a safe default instead of throwing: a corrupt
   * ledger falls back to its checksummed backup (still-inconsistent copies
   * stay fail-closed corrupt), a corrupt adoption memory degrades to empty,
   * and the quarantine flag records a malformed record for later gating.
   */
  private async applyLoadedPluginData(
    saved: Record<string, unknown>,
  ): Promise<void> {
    const savedRemoteIdentityDisputes = saved[KEY_REMOTE_IDENTITY_DISPUTES];
    const rawPublicMutationLedger = saved[KEY_PUBLIC_MUTATION_LEDGER];
    const publicMutationLedger = parseMutationLedger(
      rawPublicMutationLedger,
    );
    const rawMutationLedger = saved[KEY_MUTATION_LEDGER];
    let mutationLedger = parseMutationLedger(rawMutationLedger);
    this.mutationLedgerCorrupt = isMalformedMutationLedger(
      rawPublicMutationLedger,
      publicMutationLedger,
    ) || isMalformedMutationLedger(
      rawMutationLedger,
      mutationLedger,
    ) || mutationLedgersDisagree(publicMutationLedger, mutationLedger);
    if (this.mutationLedgerCorrupt) {
      // Ledger redundancy: one corrupt ledger copy falls back to the
      // checksummed backup written on every ledger change. Restoration is
      // best-effort; a still-inconsistent ledger stays fail-closed corrupt.
      const restored = await this.tryRestoreMutationLedgerFromBackup();
      if (restored) {
        saved[KEY_MUTATION_LEDGER] = restored;
        mutationLedger = parseMutationLedger(restored);
        this.mutationLedgerCorrupt = isMalformedMutationLedger(
          restored,
          mutationLedger,
        ) || isMalformedMutationLedger(
          rawPublicMutationLedger,
          publicMutationLedger,
        ) || mutationLedgersDisagree(publicMutationLedger, mutationLedger);
        if (!this.mutationLedgerCorrupt) {
          this.plugin.diag?.warn(
            "state",
            "mutation ledger restored from its checksummed backup",
            { mutations: 0 },
          );
        }
      }
    }
    const rawRecoveryQuarantine = saved[KEY_V2_RECOVERY_QUARANTINE];
    const recoveryQuarantine = parseMutationRecoveryQuarantine(
      rawRecoveryQuarantine,
    );
    this.mutationRecoveryQuarantineCorrupt =
      rawRecoveryQuarantine !== undefined
      && (
        !Array.isArray(rawRecoveryQuarantine)
        || recoveryQuarantine.length !== rawRecoveryQuarantine.length
      );
    const communityPluginManifestObservations =
      await readCommunityPluginManifestObservations(
        saved[KEY_COMMUNITY_PLUGIN_MANIFEST_OBSERVATIONS],
      );
    const remoteCommunityPluginCatalog =
      await readRemoteCommunityPluginCatalog(
        saved[KEY_REMOTE_COMMUNITY_PLUGIN_CATALOG],
      );
    let communityPluginAdoptionMemory:
      CommunityPluginAdoptionMemoryV1 | null = null;
    const rawAdoptionMemory = saved[KEY_COMMUNITY_PLUGIN_ADOPTION_MEMORY];
    if (rawAdoptionMemory !== undefined && rawAdoptionMemory !== null) {
      try {
        communityPluginAdoptionMemory = readCommunityPluginAdoptionMemory(
          rawAdoptionMemory,
          this.plugin.manifest.id,
        );
      } catch {
        // A corrupt adoption-memory record degrades to empty: skipped
        // plugins may be proposed again and pending rows are re-discovered
        // on the next round. It must never block state loading.
        communityPluginAdoptionMemory = null;
      }
    }
    // A persisted review whose canonical identity is still version 2 cannot
    // authorise a plan under the v3 identity gate. Keep the review from being
    // shown as a stale confirmation: retire the bundle and let the next sync
    // produce a fresh review. This runs only when the identity field exists in
    // its legacy shape; reviews that never carried an identity are untouched.
    const legacyPlanReview = isLegacyCanonicalPlanIdentityRecord(
      saved[KEY_PLAN_REVIEW_CANONICAL_IDENTITY],
    );
    const savedPlanReviewRevision =
      Number.isSafeInteger(saved[KEY_PLAN_REVIEW_REVISION])
      && Number(saved[KEY_PLAN_REVIEW_REVISION]) >= 0
        ? Number(saved[KEY_PLAN_REVIEW_REVISION])
        : 0;
    if (legacyPlanReview) {
      let retirementPersisted = true;
      try {
        await this.plugin.updatePluginData((data) => {
          data[KEY_PLAN_REVIEW_ACTIVE] = false;
          data[KEY_PLAN_REVIEW_COUNTS] = null;
          data[KEY_PLAN_REVIEW_ITEMS] = [];
          data[KEY_PLAN_REVIEW_DIGEST] = "";
          data[KEY_PLAN_REVIEW_REVISION] =
            Number.isSafeInteger(data[KEY_PLAN_REVIEW_REVISION])
            && Number(data[KEY_PLAN_REVIEW_REVISION]) >= 0
              ? Number(data[KEY_PLAN_REVIEW_REVISION]) + 1
              : 1;
          data[KEY_PLAN_REVIEW_SCOPE] = null;
          data[KEY_PLAN_REVIEW_CANONICAL_IDENTITY] = null;
        });
      } catch {
        retirementPersisted = false;
        // The in-memory retirement still keeps this load safe; the next data
        // write persists the cleared bundle. Surface the split in the payload
        // instead of swallowing it silently.
      }
      this.plugin.diag?.warn(
        "plan",
        "plan review retired — legacy v2 identity",
        {
          revision: savedPlanReviewRevision,
          mutations: 0,
          persisted: retirementPersisted,
        },
      );
    }
    this.data = {
      [KEY_BASE_SNAPSHOT]: saved[KEY_BASE_SNAPSHOT] ?? {},
      [KEY_SIZE_EXCLUSION_BASELINE]: normalizeSizeExclusionBaseline(
        saved[KEY_SIZE_EXCLUSION_BASELINE],
      ),
      [KEY_PENDING_CONFLICTS]: saved[KEY_PENDING_CONFLICTS] ?? [],
      [KEY_PENDING_DELETES]: saved[KEY_PENDING_DELETES] ?? [],
      [KEY_PENDING_ISSUES]: Array.isArray(saved[KEY_PENDING_ISSUES])
        ? saved[KEY_PENDING_ISSUES]
        : [],
      [KEY_LAST_SYNC_TIME]: saved[KEY_LAST_SYNC_TIME] ?? 0,
      [KEY_PLAN_REVIEW_ACTIVE]: legacyPlanReview
        ? false
        : saved[KEY_PLAN_REVIEW_ACTIVE] ?? false,
      [KEY_PLAN_REVIEW_COUNTS]: legacyPlanReview
        ? null
        : saved[KEY_PLAN_REVIEW_COUNTS] ?? null,
      [KEY_PLAN_REVIEW_ITEMS]: legacyPlanReview
        ? []
        : saved[KEY_PLAN_REVIEW_ITEMS] ?? [],
      [KEY_PLAN_REVIEW_DIGEST]: legacyPlanReview
        ? ""
        : saved[KEY_PLAN_REVIEW_DIGEST] ?? "",
      [KEY_PLAN_REVIEW_REVISION]: legacyPlanReview
        ? savedPlanReviewRevision + 1
        : savedPlanReviewRevision,
      [KEY_PLAN_REVIEW_SCOPE]: legacyPlanReview
        ? null
        : isCachedSyncScope(saved[KEY_PLAN_REVIEW_SCOPE])
          ? saved[KEY_PLAN_REVIEW_SCOPE]
          : null,
      [KEY_PLAN_REVIEW_CANONICAL_IDENTITY]: legacyPlanReview
        ? null
        : parseCanonicalPlanIdentityV2(
          saved[KEY_PLAN_REVIEW_CANONICAL_IDENTITY],
        ),
      [KEY_SYNC_HISTORY]: Array.isArray(saved[KEY_SYNC_HISTORY])
        ? saved[KEY_SYNC_HISTORY]
        : [],
      [KEY_GENERATION]: saved[KEY_GENERATION] ?? 0,
      [KEY_BOUND_ACCOUNT]: saved[KEY_BOUND_ACCOUNT] ?? "",
      [KEY_PUBLIC_MUTATION_LEDGER]: publicMutationLedger,
      [KEY_MUTATION_LEDGER]: mutationLedger,
      [KEY_MANUAL_MUTATION_RESOLUTION_AUDIT]:
        parseManualMutationResolutionAudit(
          saved[KEY_MANUAL_MUTATION_RESOLUTION_AUDIT],
        ),
      [KEY_V2_RECOVERY_QUARANTINE]: recoveryQuarantine,
      [KEY_FORCE_RESET_AUDIT]: readMutationForceResetAudit(
        saved[KEY_FORCE_RESET_AUDIT],
      ),
      [KEY_LOCAL_FOLDER_MOVE_HINTS]: parseLocalFolderMoveHints(
        saved[KEY_LOCAL_FOLDER_MOVE_HINTS],
      ),
      [KEY_LOCAL_FILE_MOVE_HINTS]: parseLocalFolderMoveHints(
        saved[KEY_LOCAL_FILE_MOVE_HINTS],
      ),
      [KEY_LOCAL_FOLDER_DELETE_HINTS]: parseLocalFolderDeleteHints(
        saved[KEY_LOCAL_FOLDER_DELETE_HINTS],
      ),
      [KEY_LOCAL_DELETE_DECISIONS]: readLocalDeleteDecisions(
        saved[KEY_LOCAL_DELETE_DECISIONS],
      ),
      [KEY_LOCAL_ONLY_COPIES]:
        readLocalOnlyCopiesV1(saved[KEY_LOCAL_ONLY_COPIES])
        ?? emptyLocalOnlyCopiesV1(),
      // The mirror only supplies what this session can plan with; the
      // authoritative copy is the sidecar, resolved later by
      // `resolveCloudOnlyRecordsCarrier` once the active scope is known. A
      // mirror that fails its strict read becomes `null` here and the carrier
      // step either recovers from the sidecar or marks the session corrupt.
      [KEY_CLOUD_ONLY_RECORDS]:
        readCloudOnlyRecordsV1(saved[KEY_CLOUD_ONLY_RECORDS]),
      [KEY_REMOTE_IDENTITY_DISPUTES]:
        savedRemoteIdentityDisputes
        && typeof savedRemoteIdentityDisputes === "object"
          ? savedRemoteIdentityDisputes as RemoteIdentityDisputeStoreV1
          : undefined,
      [KEY_DELETION_LEDGER]:
        readDeletionLedgerV1(saved[KEY_DELETION_LEDGER])
        ?? emptyDeletionLedgerV1(),
      [KEY_LOCAL_ONLY_IGNORE_MEMORY]:
        readLocalOnlyIgnoreMemory(saved[KEY_LOCAL_ONLY_IGNORE_MEMORY])
        ?? createEmptyLocalOnlyIgnoreMemory(),
      [KEY_RETAINED_EMPTY_COLLECTIONS]:
        readRetainedEmptyCollections(saved[KEY_RETAINED_EMPTY_COLLECTIONS])
        ?? createEmptyRetainedEmptyCollections(),
      [KEY_PENDING_PATH_IDENTITY_FOLDER_MOVES]:
        readPendingPathIdentityFolderMoves(
          saved[KEY_PENDING_PATH_IDENTITY_FOLDER_MOVES],
        ) ?? createEmptyPendingPathIdentityFolderMoves(),
      [KEY_IDENTITY_LEDGER_SNAPSHOT]:
        readIdentityLedgerSnapshot(saved[KEY_IDENTITY_LEDGER_SNAPSHOT]),
      [KEY_WEBDAV_LEDGER_REBUILD]:
        readWebDavLedgerRebuildMarker(saved[KEY_WEBDAV_LEDGER_REBUILD]),
      [KEY_COMMUNITY_PLUGIN_MANIFEST_OBSERVATIONS]:
        communityPluginManifestObservations,
      [KEY_REMOTE_COMMUNITY_PLUGIN_CATALOG]:
        remoteCommunityPluginCatalog,
      [KEY_COMMUNITY_PLUGIN_ADOPTION_MEMORY]:
        communityPluginAdoptionMemory,
      [KEY_CLOUD_BOOTSTRAP_CHECKPOINT_V2]:
        readCloudBootstrapPublicationCheckpointV2(
          saved[KEY_CLOUD_BOOTSTRAP_CHECKPOINT_V2],
        ),
      [KEY_CONFIRMED_DESCENDANT_FILE_RECONSTRUCTION]:
        readConfirmedDescendantFileReconstructionCheckpointV1(
          saved[KEY_CONFIRMED_DESCENDANT_FILE_RECONSTRUCTION],
        ),
      [KEY_SYNC_PATH_SETTINGS_REVISION]:
        Number.isSafeInteger(saved[KEY_SYNC_PATH_SETTINGS_REVISION])
        && Number(saved[KEY_SYNC_PATH_SETTINGS_REVISION]) >= 0
          ? Number(saved[KEY_SYNC_PATH_SETTINGS_REVISION])
          : 0,
      [KEY_SYNC_PATH_SETTINGS_FINGERPRINT]:
        typeof saved[KEY_SYNC_PATH_SETTINGS_FINGERPRINT] === "string"
          ? saved[KEY_SYNC_PATH_SETTINGS_FINGERPRINT]
          : "",
      [KEY_SYNC_SCOPE_EXPANSION]: readSyncScopeExpansionMarkerV1(
        saved[KEY_SYNC_SCOPE_EXPANSION],
      ),
      [KEY_PUBLIC_113_CUTOVER]: readPublic113CutoverMarker(
        saved[KEY_PUBLIC_113_CUTOVER],
      ),
    } as PluginData;
  }

  /**
   * Schedule one maintenance pass after the current round has visibly
   * settled. The delay is deliberate: the round result renders first, and the
   * pass then runs in the background instead of extending the sync's
   * perceived duration. A second schedule is coalesced.
   */
  scheduleLocalStorageCleanup(trigger: "startup" | "healthy"): void {
    if (this.localStorageCleanupTimer !== null) return;
    const delay = trigger === "startup" ? 2_000 : 500;
    this.localStorageCleanupTimer = compatSetTimeout(() => {
      this.localStorageCleanupTimer = null;
      void this.runLocalStorageCleanup(trigger);
    }, delay);
  }

  /**
   * Device-local storage maintenance.
   *
   * Startup runs only the runtime cleanup: ancestors need a committed envelope
   * and are left to the healthy-round tail so no publication can race the
   * sweep. Healthy rounds run both, each under its own throttle. Every failure
   * is contained here: housekeeping must never turn a healthy sync into a
   * failed one.
   */
  async runLocalStorageCleanup(
    trigger: "startup" | "healthy",
  ): Promise<LocalStorageCleanupResult | null> {
    const now = Date.now();
    const runtimeDue = trigger === "startup"
      || now - this.lastRuntimeCleanupAt >= LOCAL_STORAGE_RUNTIME_CLEANUP_INTERVAL_MS;
    const ancestorDue = trigger === "healthy"
      && now - this.lastAncestorCleanupAt >= LOCAL_STORAGE_ANCESTOR_CLEANUP_INTERVAL_MS;
    if (!runtimeDue && !ancestorDue) return null;

    try {
      if (runtimeDue) await this.removeRetiredAncestorManifestArtifacts();
      const runtimeRoots = runtimeDue
        ? await this.collectRuntimeCleanupRoots()
        : [];
      const mergeProtection = this.collectPendingMergeProtection();
      let ancestorSkip: string | null = "not-due";
      let ancestorPaths: { directory: string } | null = null;
      let reachableAncestorHashes: ReadonlySet<string> | undefined;
      if (ancestorDue) {
        ancestorSkip = await this.ancestorCleanupSkipReason();
        if (ancestorSkip === null) {
          const paths = this.bookPaths();
          ancestorPaths = { directory: paths.ancestorsV2Dir };
          reachableAncestorHashes = this.collectReachableAncestorHashes();
        }
      }

      const legacy = getEasySyncLegacyPaths(
        this.plugin.app.vault,
        this.plugin.manifest.id,
      );
      const ancestorRuns = ancestorDue && ancestorSkip === null;
      const cleanupTask = runLocalStorageCleanupTask({
        adapter: this.plugin.app.vault.adapter,
        runtimeRoots,
        legacyLocalArchiveDir: runtimeDue
          ? `${legacy.tmpDir}/local-archive`
          : undefined,
        ancestorPaths: ancestorPaths ?? undefined,
        reachableAncestorHashes,
        protectedAncestorHashes: ancestorDue
          ? this.collectProtectedConflictAncestorHashes()
          : undefined,
        pendingMergeKeys: mergeProtection.keys,
        hasAnyPendingMerge: mergeProtection.hasAny,
        now,
      });
      if (ancestorRuns) {
        // A concurrent sync may publish an ancestor while this sweep is
        // deciding what is unreachable. Publication waits for the sweep; the
        // sweep itself is bounded per run, so this gate stays short.
        this.ancestorMaintenanceTask = cleanupTask.then(
          () => undefined,
          () => undefined,
        );
      }
      const result = await cleanupTask.finally(() => {
        if (ancestorRuns) this.ancestorMaintenanceTask = null;
      });

      if (runtimeDue) this.lastRuntimeCleanupAt = now;
      if (ancestorRuns) this.lastAncestorCleanupAt = now;
      this.plugin.diag?.log?.("state", "local storage cleanup", {
        trigger,
        runtime: result.runtime,
        ancestors: result.ancestors,
        ancestorSkip: ancestorSkip ?? undefined,
      });
      return result;
    } catch (error) {
      this.plugin.diag?.warn(
        "state",
        "local storage cleanup failed",
        describeError(error),
      );
      return null;
    }
  }

  /**
   * The ancestor manifest was retired; old devices may still have the current
   * or legacy copy. Remove both as best-effort housekeeping. The object
   * directory remains the only ancestor store.
   */
  private async removeRetiredAncestorManifestArtifacts(): Promise<void> {
    const adapter = this.plugin.app.vault.adapter;
    const legacy = getEasySyncLegacyPaths(
      this.plugin.app.vault,
      this.plugin.manifest.id,
    );
    const current = this.bookPaths();
    for (const path of new Set([
      current.ancestorManifestV2File,
      current.ancestorManifestV2NextFile,
      legacy.ancestorManifestV2File,
      legacy.ancestorManifestV2NextFile,
    ])) {
      try {
        if (await adapter.exists(path)) await adapter.remove(path);
      } catch {
        // Housekeeping only; a stale manifest cannot affect sync or merge.
      }
    }
  }

  private async collectRuntimeCleanupRoots(): Promise<RuntimeCleanupRoot[]> {
    const adapter = this.plugin.app.vault.adapter;
    const shared = getEasySyncPaths(
      this.plugin.app.vault,
      this.plugin.manifest.id,
    );
    const active = this.bookPaths();
    const roots: RuntimeCleanupRoot[] = [
      { runtimeDir: shared.tmpDir, mode: "active" },
      { runtimeDir: active.tmpDir, mode: "active" },
    ];
    const profilesRoot = `${active.pluginDir}/state/profiles`;
    try {
      if (await adapter.exists(profilesRoot)) {
        const listed = await adapter.list(profilesRoot);
        for (const folder of listed.folders ?? []) {
          const runtimeDir = `${folder.replace(/\\/g, "/").replace(/\/+$/, "")}/runtime`;
          try {
            if (await adapter.exists(runtimeDir)) {
              roots.push({ runtimeDir, mode: "inactive" });
            }
          } catch {
            // One unreadable book must not hide the others.
          }
        }
      }
    } catch {
      // Book discovery is best effort; the shared and active roots still run.
    }
    return mergeRuntimeCleanupRoots(roots);
  }

  private collectPendingMergeProtection(): {
    keys: Set<string>;
    hasAny: boolean;
  } {
    const keys = new Set<string>();
    let hasAny = false;
    const addIntent = (intent: MutationIntent | undefined) => {
      if (!intent || intent.action !== "merge" || intent.version !== 1) return;
      hasAny = true;
      if (intent.target) {
        keys.add(
          `${intent.operationId}|${intent.target.hash.toLowerCase()}|${intent.target.size}`,
        );
      }
    };
    const addRecord = (record: MutationLedgerEntryV1) => {
      addIntent(record.intent);
      const manual = record.manualResolution;
      if (!manual) return;
      if ("intent" in manual) addIntent(manual.intent);
      if ("members" in manual) {
        for (const member of manual.members) addIntent(member.intent);
      }
      if ("steps" in manual) {
        for (const step of manual.steps) addIntent(step.intent);
      }
    };
    for (const record of this.mutationLedger) addRecord(record);
    for (const entry of this.mutationRecoveryQuarantine) {
      addRecord(entry.record);
    }
    return { keys, hasAny };
  }

  private collectReachableAncestorHashes(): ReadonlySet<string> {
    const hashes = new Set<string>();
    const envelope = this.v2Envelope;
    if (!envelope) return hashes;
    const now = Date.now();
    const historyCutoff = now - ANCESTOR_HISTORY_RETENTION_MS;
    for (const anchor of Object.values(envelope.anchors.byAnchorId)) {
      if (anchor.ancestorHash) hashes.add(anchor.ancestorHash.toLowerCase());
      for (const version of anchor.previousAncestorHashes ?? []) {
        // A future `at` from clock skew must not protect an object forever;
        // treat it as "now" for the retention cutoff.
        if (Math.min(version.at, now) >= historyCutoff) {
          hashes.add(version.hash.toLowerCase());
        }
      }
    }
    return hashes;
  }

  private collectProtectedConflictAncestorHashes(): ReadonlySet<string> {
    const hashes = new Set<string>();
    for (const item of this.data[KEY_PENDING_CONFLICTS]) {
      const tokenHash = item.decisionToken?.ancestorHash;
      if (typeof tokenHash === "string") hashes.add(tokenHash.toLowerCase());
      const evidenceHash = item.textMergeEvidence?.ancestorHash;
      if (typeof evidenceHash === "string") {
        hashes.add(evidenceHash.toLowerCase());
      }
    }
    return hashes;
  }

  /**
   * Ancestor cleanup runs only at the healthy-round tail. Any unresolved
   * authority artifact (journal, publication slot, pending mutation, recovery
   * hold, uncommitted ancestor) blocks the sweep; terminal migration holds are
   * inert. A pending conflict is handled by protecting its recorded ancestor
   * hashes instead.
   */
  private async ancestorCleanupSkipReason(): Promise<string | null> {
    const envelope = this.v2Envelope;
    if (!envelope || this.legacyStateAllowed || this.v2StateLoadBlock) {
      return "v2-unavailable";
    }
    if (
      this.mutationLedgerCorrupt
      || this.mutationRecoveryQuarantineCorrupt
      || this.mutationLedger.length > 0
      || this.mutationRecoveryQuarantine.length > 0
    ) {
      return "pending-mutation";
    }
    if (this.planReviewActive) return "plan-review";
    if (this.pendingV2AncestorContent.size > 0) return "pending-ancestor";
    if (
      isActiveMigrationHoldV2(this.migrationHold)
      || this.v2CorruptRecoveryHold
      || this.v2CorruptionEvidence
      || envelope.remoteScopeRecovery
    ) {
      return "recovery-hold";
    }

    const paths = this.bookPaths();
    const adapter = this.plugin.app.vault.adapter;
    try {
      if (
        await adapter.exists(paths.stateV2NextFile)
        || await adapter.exists(paths.stateV2PreviousFile)
        || await adapter.exists(paths.stateV2RecoveryFile)
        || await adapter.exists(paths.stateV2ScopeTransitionFile)
        || await adapter.exists(paths.stateV2ScopeTransitionNextFile)
      ) {
        return "publication-pending";
      }
    } catch {
      return "publication-unreadable";
    }
    if (this.v2Store) {
      try {
        if (await this.v2Store.hasRecoveryJournal()) return "publication-journal";
      } catch {
        return "publication-journal-unreadable";
      }
    }

    try {
      if (await this.hasPendingLocalRecovery(paths)) return "local-recovery";
    } catch {
      return "local-recovery-unreadable";
    }
    return null;
  }

  /** The executor journals under the shared runtime tmpDir; a WebDAV book's
   * tmpDir follows the active book, and maintenance must see either slot. */
  private async hasPendingLocalRecovery(
    paths: ReturnType<typeof getEasySyncPaths>,
  ): Promise<boolean> {
    return hasPendingLocalRecoveryJournal(
      this.plugin.app.vault.adapter,
      getEasySyncPaths(this.plugin.app.vault, this.plugin.manifest.id).tmpDir,
      paths.tmpDir,
    );
  }

  /** Record one fully healthy round and retire old layout files after the
   * small, local-only migration grace period. Cleanup never affects sync. */
  async noteHealthySync(): Promise<void> {
    const legacy = getEasySyncLegacyPaths(
      this.plugin.app.vault,
      this.plugin.manifest.id,
    );
    await noteHealthySyncAndCleanupEasySyncRuntimeLayout(
      this.plugin.app.vault.adapter,
      legacy,
      this.plugin.layoutMigrationStorage,
    );
    await this.pruneExpiredRecoveryClues();
    this.scheduleLocalStorageCleanup("healthy");
  }

  /** 健康轮 30 天摘除：记录簿条目与留档夹目录各自独立、失败不上抛。记录簿只更新
   *  内存并按阈值压实（过期 ≥1,000 条或死行 ≥200 行），无阈值命中时零写盘。 */
  private async pruneExpiredRecoveryClues(now = Date.now()): Promise<void> {
    try {
      await this.ensureDeletionLedgerLoaded();
      await this.enqueueDeletionLedgerWrite(async () => {
        const epoch = this.deletionLedgerEpoch;
        if (this.deletionLedgerWriteBlocked) return;
        const current = this.deletionLedger;
        const live = pruneDeletionLedgerV1(current, { now });
        const expired = current.entries.length - live.entries.length;
        // `lineCount` includes the header line, so the live line count is
        // entries + 1.
        const deadLines = Math.max(
          0,
          this.deletionLedgerLineCount - (live.entries.length + 1),
        );
        if (
          expired >= DELETION_LEDGER_COMPACT_EXPIRED_THRESHOLD
          || deadLines >= DELETION_LEDGER_COMPACT_DEAD_LINES_THRESHOLD
        ) {
          await this.compactDeletionLedgerUnqueued(live);
          if (epoch !== this.deletionLedgerEpoch) return;
          this.deletionLedgerLineCount = live.entries.length + 1;
          this.deletionLedgerNeedsNewline = false;
        }
        if (epoch !== this.deletionLedgerEpoch) return;
        this.deletionLedger = live;
      });
    } catch (error) {
      this.plugin.diag?.warn(
        "state",
        "deletion ledger prune failed",
        describeError(error),
      );
    }
    try {
      const paths = this.bookPaths();
      const outcome = await pruneExpiredLocalArchiveDirectoriesV1({
        adapter: this.plugin.app.vault.adapter,
        pluginDir: paths.pluginDir,
        cutoff: deletionLedgerCutoffV1(now),
      });
      if (outcome.failed.length > 0) {
        this.plugin.diag?.warn(
          "state",
          "some expired local archives could not be removed",
          outcome.failed,
        );
      }
    } catch (error) {
      this.plugin.diag?.warn(
        "state",
        "local archive prune failed",
        describeError(error),
      );
    }
  }

  /** Load the append-only deletion-ledger log once per state load; the
   *  recovery index and delete path await this, and the sync plan never reads it.
   *  A complete `.next` compaction snapshot is merged in (newer `deletedAt`
   *  wins); a torn or invalid one is ignored. */
  async ensureDeletionLedgerLoaded(): Promise<void> {
    if (this.deletionLedgerLoaded) return;
    if (this.deletionLedgerLoadPromise) return this.deletionLedgerLoadPromise;
    const epoch = this.deletionLedgerEpoch;
    const task = (async () => {
      const read = await readDeletionLedgerSidecarV1(
        this.plugin.app.vault.adapter,
        this.deletionLedgerPath(),
      );
      if (epoch !== this.deletionLedgerEpoch) return;
      if (read.status === "unreadable") {
        this.deletionLedger = emptyDeletionLedgerV1();
        this.deletionLedgerLineCount = 0;
        this.deletionLedgerLoaded = true;
        this.deletionLedgerWriteBlocked = true;
        this.plugin.diag?.warn(
          "state",
          "deletion ledger sidecar could not be read; writes are blocked for this session",
          { error: describeError(read.error) },
        );
        return;
      }
      const loaded = read.log ?? {
        entries: [],
        lines: 0,
        malformedLines: 0,
        needsNewline: false,
      };
      this.deletionLedger = {
        schemaVersion: 1,
        kind: "easy-sync-deletion-ledger",
        entries: loaded.entries,
      };
      this.deletionLedgerLineCount = loaded.lines;
      this.deletionLedgerNeedsNewline = loaded.needsNewline;
      if (loaded.malformedLines > 0) {
        this.plugin.diag?.warn(
          "state",
          "deletion ledger sidecar skipped malformed lines",
          { malformedLines: loaded.malformedLines, mutations: 0 },
        );
      }
      this.deletionLedgerLoaded = true;
    })();
    this.deletionLedgerLoadPromise = task;
    try {
      await task;
    } finally {
      if (this.deletionLedgerLoadPromise === task) {
        this.deletionLedgerLoadPromise = null;
      }
    }
  }

  /** 删除记录簿：每执行一次「删除云端内容」记一条可恢复线索（远端 item id
   *  是官方回收站唯一入口）。身份＝远端 id，重放＝更新。 */
  get deletionLedgerEntries(): readonly DeletionLedgerEntryV1[] {
    return this.deletionLedger.entries;
  }

  async recordCloudDeletion(entry: DeletionLedgerEntryV1): Promise<void> {
    await this.appendDeletionLedgerEntries([entry]);
  }

  /**
   * Deletion-ledger half of a cleanup wave: one append for the whole wave.
   * The ledger only serves the recovery clue, so a lost wave may cost one
   * clue but never blocks the already-applied delete.
   */
  async recordCloudDeletions(
    entries: readonly DeletionLedgerEntryV1[],
  ): Promise<void> {
    if (entries.length === 0) return;
    await this.appendDeletionLedgerEntries(entries);
  }

  /** Receipts stay fail-closed in plugin data; the ledger half is a separate
   *  append-only line batch. SC-15 only requires the receipts before the
   *  checkpoint, and the caller retries the receipt half alone if the ledger
   *  append fails (a ledger-only failure stays non-fatal). */
  async recordMutationReceiptsAndCloudDeletions(
    receipts: readonly MutationReceiptV1[],
    deletions: readonly DeletionLedgerEntryV1[],
  ): Promise<void> {
    if (receipts.length === 0 && deletions.length === 0) return;
    if (receipts.length > 0) {
      if (this.v2StateLoadBlock || !this.v2Envelope || this.legacyStateAllowed) {
        throw new Error("Mutation receipt requires active V2 authority");
      }
      if (this.mutationLedgerCorrupt) {
        throw new Error("Mutation recovery ledger is corrupt");
      }
      await this.commitPluginData((current) =>
        this.applyMutationReceipts(current, receipts));
    }
    if (deletions.length > 0) {
      await this.appendDeletionLedgerEntries(deletions);
    }
  }

  private deletionLedgerPath(): string {
    return this.bookPaths().deletionLedgerFile;
  }

  /** Serialize every ledger write. `then(task, task)` keeps the chain alive
   *  after a failed write (the caller still receives its own rejection). */
  private enqueueDeletionLedgerWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = this.deletionLedgerWriteQueue.then(task, task);
    this.deletionLedgerWriteQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Append entries as JSONL in one I/O call, then publish to memory. A failed
   *  append leaves memory unchanged ("clue lost"); all appends are serialized. */
  private async appendDeletionLedgerEntries(
    entries: readonly DeletionLedgerEntryV1[],
  ): Promise<void> {
    if (entries.length === 0) return;
    await this.enqueueDeletionLedgerWrite(async () => {
      const epoch = this.deletionLedgerEpoch;
      await this.ensureDeletionLedgerLoaded();
      if (this.deletionLedgerWriteBlocked) {
        throw new Error(
          "Deletion ledger writes are blocked after an unreadable sidecar",
        );
      }
      // One map pass per batch: a replayed identical entry is not a write,
      // a stale replay never rolls back a newer record, and the array is
      // rebuilt once (O(N + batch), not N copies per wave).
      const byId = new Map(
        this.deletionLedger.entries.map((entry) => [entry.remoteId, entry]),
      );
      const pending: DeletionLedgerEntryV1[] = [];
      for (const entry of entries) {
        const existing = byId.get(entry.remoteId);
        if (
          existing
          && existing.deletedAt === entry.deletedAt
          && existing.path === entry.path
          && existing.kind === entry.kind
        ) continue;
        if (existing && existing.deletedAt > entry.deletedAt) continue;
        pending.push(entry);
        byId.set(entry.remoteId, entry);
      }
      if (pending.length === 0) return;
      const adapter = this.plugin.app.vault.adapter as {
        exists?: (path: string) => Promise<boolean>;
        read: (path: string) => Promise<string>;
        write: (path: string, data: string) => Promise<void>;
        append?: (path: string, data: string) => Promise<void>;
      };
      const path = this.deletionLedgerPath();
      const hasExists = typeof adapter.exists === "function";
      const exists = hasExists ? await adapter.exists!(path) : true;
      const lines = `${this.deletionLedgerNeedsNewline ? "\n" : ""}${
        pending.map(deletionLedgerEntryLineV1).join("\n")
      }\n`;
      try {
        if (typeof adapter.append === "function") {
          if (hasExists && !exists) {
            // append creates the file; the header and the first batch are one
            // write, so no two writers can race a separate header write.
            await adapter.append(
              path,
              `${deletionLedgerLogHeaderLineV1()}\n${lines}`,
            );
          } else {
            await adapter.append(path, lines);
          }
        } else {
          if (!this.deletionLedgerAppendFallbackWarned) {
            this.deletionLedgerAppendFallbackWarned = true;
            this.plugin.diag?.warn(
              "state",
              "host adapter has no append(); deletion ledger falls back to a rewrite per wave",
              { mutations: 0 },
            );
          }
          // A failed read must fail this append: treating it as an empty file
          // would overwrite every recoverable clue. Only a proven-absent file
          // starts from an empty snapshot.
          const existing = exists ? await adapter.read(path) : "";
          const header = existing.length === 0
            ? `${deletionLedgerLogHeaderLineV1()}\n`
            : "";
          const separator = existing.length > 0 && !existing.endsWith("\n")
            ? "\n"
            : "";
          await adapter.write(path, `${existing}${header}${separator}${lines}`);
        }
      } catch (error) {
        // A failed append may have landed a torn tail; force a leading newline
        // next time so a later batch can never glue onto those bytes.
        this.deletionLedgerNeedsNewline = true;
        throw error;
      }
      this.deletionLedgerNeedsNewline = false;
      // A load() that ran while the write was in flight owns the new session;
      // do not publish this write's entries (or line count) into it.
      if (epoch !== this.deletionLedgerEpoch) return;
      this.deletionLedger = {
        schemaVersion: 1,
        kind: "easy-sync-deletion-ledger",
        entries: [...byId.values()],
      };
      this.deletionLedgerLineCount += pending.length;
    });
  }

  /** Windows refuses an overwrite rename; the verified `.next` snapshot lands
   *  through write(), and a failed fallback keeps `.next` for the next load. */
  private async compactDeletionLedgerUnqueued(family: DeletionLedgerV1): Promise<void> {
    const adapter = this.plugin.app.vault.adapter;
    const path = this.deletionLedgerPath();
    const nextPath = `${path}.next`;
    const serialized = serializeDeletionLedgerLogV1(family);
    try {
      await adapter.write(nextPath, serialized);
      if (await adapter.read(nextPath) !== serialized) throw new Error("deletion ledger compaction failed exact read-back");
    } catch (error) {
      await adapter.remove(nextPath).catch(() => undefined);
      throw error;
    }
    try {
      await adapter.rename(nextPath, path);
    } catch (renameError) {
      try {
        const staged = await adapter.read(nextPath);
        if (staged !== serialized) throw renameError;
        await adapter.write(path, staged);
        if (await adapter.read(path) !== staged) throw renameError;
      } catch { throw renameError; }
      await adapter.remove(nextPath).catch(() => undefined);
    }
    if (await adapter.read(path) !== serialized) throw new Error("deletion ledger compaction failed after rename");
  }

  /** One-time upgrade from the legacy `data.json` key. A failed write keeps
   *  the key in `this.data` (and therefore every later save) and retries on
   *  the next load; the file is only trusted after a successful rename. */
  private async migrateLegacyDeletionLedgerSidecar(): Promise<void> {
    const legacy = readDeletionLedgerV1(this.data[KEY_DELETION_LEDGER]);
    if (!legacy || legacy.entries.length === 0) return;
    try {
      await this.ensureDeletionLedgerLoaded();
      if (this.deletionLedgerWriteBlocked) return;
      const epoch = this.deletionLedgerEpoch;
      const merged = await this.enqueueDeletionLedgerWrite(
        async (): Promise<DeletionLedgerV1 | null> => {
          if (this.deletionLedgerWriteBlocked) return null;
          const byId = new Map(
            this.deletionLedger.entries.map((entry) => [entry.remoteId, entry]),
          );
          for (const entry of legacy.entries) {
            const existing = byId.get(entry.remoteId);
            if (existing && existing.deletedAt > entry.deletedAt) continue;
            byId.set(entry.remoteId, entry);
          }
          const next: DeletionLedgerV1 = {
            schemaVersion: 1,
            kind: "easy-sync-deletion-ledger",
            entries: [...byId.values()],
          };
          await this.compactDeletionLedgerUnqueued(next);
          if (epoch !== this.deletionLedgerEpoch) return null;
          this.deletionLedger = next;
          this.deletionLedgerLineCount = next.entries.length + 1;
          this.deletionLedgerNeedsNewline = false;
          return next;
        },
      );
      if (!merged || epoch !== this.deletionLedgerEpoch) return;
      await this.save((current) =>
        current[KEY_DELETION_LEDGER].entries.length === 0
          ? current
          : { ...current, [KEY_DELETION_LEDGER]: emptyDeletionLedgerV1() });
      this.plugin.diag?.log?.(
        "state",
        "deletion ledger migrated to append-only sidecar",
        { entries: merged.entries.length },
      );
    } catch (error) {
      this.plugin.diag?.warn(
        "state",
        "deletion ledger sidecar migration deferred; legacy key retained",
        { error: describeError(error) },
      );
    }
  }

  /** Keep the current session's recovery list complete when the one-time
   *  migration deferred (the legacy key stays in `data.json` until it
   *  succeeds). After a successful migration the key is empty, so this is a
   *  no-op. */
  private mergeLegacyDeletionLedgerIntoMemory(): void {
    const legacy = readDeletionLedgerV1(this.data[KEY_DELETION_LEDGER]);
    if (!legacy || legacy.entries.length === 0) return;
    const byId = new Map(
      this.deletionLedger.entries.map((entry) => [entry.remoteId, entry]),
    );
    for (const entry of legacy.entries) {
      const existing = byId.get(entry.remoteId);
      if (existing && existing.deletedAt > entry.deletedAt) continue;
      byId.set(entry.remoteId, entry);
    }
    this.deletionLedger = {
      schemaVersion: 1,
      kind: "easy-sync-deletion-ledger",
      entries: [...byId.values()],
    };
    this.deletionLedgerLoaded = true;
  }

  private setV2StateLoadBlock(
    reason: V2StateLoadBlockReason,
    authority: V2StateLoadBlock["authority"],
    error?: unknown,
  ): void {
    this.v2StateLoadBlock = {
      version: 2,
      kind: "v2-state-load-block",
      authority,
      reason,
      detectedAt: Date.now(),
      ...(error === undefined
        ? {}
        : { detail: stateLoadErrorDetail(error) }),
    };
  }

  /**
   * Block a load that survived a runtime-layout conflict. Called only from the
   * loader's clean exits. When the loader already recorded a more specific
   * block, keep that block and surface the conflict evidence through
   * diagnostics instead of silently dropping it.
   */
  private applyLayoutMigrationConflictBlock(
    conflict: EasySyncRuntimeLayoutMigrationConflict | null,
    authority: "v2" | "unknown",
  ): void {
    if (!conflict) return;
    if (this.v2StateLoadBlock) {
      this.plugin.diag?.warn(
        "state",
        "runtime layout migration conflict blocked behind an existing state load block",
        {
          sourcePath: conflict.sourcePath,
          targetPath: conflict.targetPath,
          blockedBy: this.v2StateLoadBlock.reason,
          authority,
        },
      );
      return;
    }
    this.setV2StateLoadBlock("layout-migration-conflict", authority, conflict);
  }

  private async finalizePublic113CutoverIfRequired(
    paths: ReturnType<typeof getEasySyncPaths>,
    now = Date.now(),
  ): Promise<
    | "public-1.1.3-cutover-backup-unreadable"
    | "public-1.1.3-cutover-marker-mismatch"
    | "public-1.1.3-cutover-finalization-failed"
    | null
  > {
    const adapter = this.plugin.app.vault.adapter;
    let backupSnapshot: unknown;
    try {
      if (!await adapter.exists(paths.stateV1BackupFile)) return null;
      const backup = JSON.parse(
        await adapter.read(paths.stateV1BackupFile),
      ) as unknown;
      if (
        !isRecord(backup)
        || backup.schemaVersion !== 1
        || !("snapshot" in backup)
      ) {
        return "public-1.1.3-cutover-backup-unreadable";
      }
      backupSnapshot = backup.snapshot;
    } catch {
      return "public-1.1.3-cutover-backup-unreadable";
    }

    const sourceStateDigest =
      isRecord(backupSnapshot)
      && typeof backupSnapshot.sourceStateDigest === "string"
      && /^[a-f0-9]{64}$/.test(backupSnapshot.sourceStateDigest)
        ? backupSnapshot.sourceStateDigest
        : await public113BackupSnapshotDigest(backupSnapshot);
    let rawPluginData: Record<string, unknown>;
    try {
      rawPluginData = await this.plugin.loadData() ?? {};
    } catch {
      return "public-1.1.3-cutover-finalization-failed";
    }
    const rawMarker = rawPluginData[KEY_PUBLIC_113_CUTOVER];
    const existingMarker = readPublic113CutoverMarker(rawMarker);
    if (
      (rawMarker !== undefined && rawMarker !== null && !existingMarker)
      || (
        existingMarker
        && existingMarker.sourceStateDigest !== sourceStateDigest
      )
    ) {
      return "public-1.1.3-cutover-marker-mismatch";
    }
    const liveLegacyBase = rawPluginData[KEY_BASE_SNAPSHOT];
    const liveLegacyBaseEmpty =
      !isRecord(liveLegacyBase)
      || Object.keys(liveLegacyBase).length === 0;
    const publicLedgerEmpty =
      !Array.isArray(rawPluginData[KEY_PUBLIC_MUTATION_LEDGER])
      || rawPluginData[KEY_PUBLIC_MUTATION_LEDGER].length === 0;
    const activeLedgerPresent =
      Array.isArray(rawPluginData[KEY_MUTATION_LEDGER]);
    if (
      existingMarker
      && liveLegacyBaseEmpty
      && publicLedgerEmpty
      && activeLedgerPresent
    ) {
      this.data = {
        ...this.data,
        [KEY_PUBLIC_113_CUTOVER]: existingMarker,
      };
      return null;
    }

    try {
      await this.commitPluginData((current) =>
        finalizePublic113PluginDataCutover({
          pluginData: current as unknown as Record<string, unknown>,
          sourceStateDigest,
          finalizedAt: now,
        }).pluginData as unknown as PluginData
      );
      return null;
    } catch {
      return "public-1.1.3-cutover-finalization-failed";
    }
  }

  private async migrateActiveMutationLedgerKeyIfRequired(): Promise<void> {
    if (!this.v2Envelope || this.v2StateLoadBlock) return;
    const publicLedger = this.data[KEY_PUBLIC_MUTATION_LEDGER];
    const activeLedger = this.data[KEY_MUTATION_LEDGER];
    if (publicLedger.length === 0) return;
    if (mutationLedgersDisagree(publicLedger, activeLedger)) {
      throw new Error("Public and V2 mutation ledgers disagree");
    }
    await this.commitPluginData((current) => ({
      ...current,
      [KEY_PUBLIC_MUTATION_LEDGER]: [],
      [KEY_MUTATION_LEDGER]: selectActiveMutationLedger(
        publicLedger,
        activeLedger,
      ),
    }));
  }

  /** Persist device-local PluginData through the shared serialized queue.
   *  Public 1.1.3 base-content.json is read-only migration evidence; active
   *  V2 ancestors are published through AncestorStoreV2 instead. */
  private save(buildNext: (current: PluginData) => PluginData): Promise<void> {
    return this.commitPluginData(buildNext);
  }

  /** Publish a complete PluginData candidate only after its durable write succeeds. */
  private commitPluginData(
    buildNext: (current: PluginData) => PluginData,
    breakdown?: V2CommitBreakdown,
  ): Promise<void> {
    // Measurement only: the queue wait belongs to the same bucket as the
    // reduction the caller asked for (`ledgerMs`), the durable write to
    // `pluginDataMs`.
    const releaseQueue = queueWaitObservation.enter("pluginDataCommit");
    const enqueuedAt = performance.now();
    const task = this.pluginDataCommitQueue.then(async () => {
      const queueWaitMs = performance.now() - enqueuedAt;
      const queueWarning = queueWaitObservation.noteDequeue(
        "pluginDataCommit",
        queueWaitMs,
      );
      if (queueWarning) {
        this.plugin.diag?.warn(
          "state",
          "state queue wait exceeded",
          { ...queueWarning },
        );
      }
      if (breakdown) breakdown.ledgerMs += queueWaitMs;
      const buildStartedAt = performance.now();
      const next = buildNext(this.data);
      if (breakdown) breakdown.ledgerMs += performance.now() - buildStartedAt;
      if (next === this.data) return;
      const ledgerChanged = next[KEY_MUTATION_LEDGER]
        !== this.data[KEY_MUTATION_LEDGER];
      const persistStartedAt = performance.now();
      await this.persistPluginData(next);
      this.data = next;
      if (ledgerChanged) {
        // Ledger redundancy: keep one checksummed backup in lockstep with
        // every ledger change so a corrupt primary copy can be restored.
        // Best-effort internally; never fails the data commit.
        await this.writeMutationLedgerBackup(next[KEY_MUTATION_LEDGER]);
      }
      if (breakdown) {
        breakdown.pluginDataMs += performance.now() - persistStartedAt;
      }
    });
    this.pluginDataCommitQueue = task.catch(() => undefined);
    task.then(releaseQueue, releaseQueue);
    return task;
  }

  private mutationLedgerBackupPath(): string {
    const paths = this.bookPaths();
    return `${paths.stateV2File}.ledger-backup`;
  }

  private async writeMutationLedgerBackup(
    entries: readonly MutationLedgerEntryV1[],
  ): Promise<void> {
    try {
      const payload = {
        version: 1,
        updatedAt: Date.now(),
        digest: await sha256Hex(
          new TextEncoder().encode(JSON.stringify(entries)).buffer,
        ),
        entries,
      };
      await this.plugin.app.vault.adapter.write(
        this.mutationLedgerBackupPath(),
        JSON.stringify(payload),
      );
    } catch (error) {
      this.plugin.diag?.warn(
        "state",
        "mutation ledger backup write failed",
        describeError(error),
      );
    }
  }

  private async tryRestoreMutationLedgerFromBackup():
    Promise<MutationLedgerEntryV1[] | null> {
    try {
      const raw = await this.plugin.app.vault.adapter.read(
        this.mutationLedgerBackupPath(),
      );
      const parsed: unknown = JSON.parse(raw);
      if (
        !isRecord(parsed)
        || parsed.version !== 1
        || !Array.isArray(parsed.entries)
        || typeof parsed.digest !== "string"
      ) return null;
      if (
        await sha256Hex(
          new TextEncoder().encode(JSON.stringify(parsed.entries)).buffer,
        ) !== parsed.digest
      ) {
        return null;
      }
      const entries = parseMutationLedger(parsed.entries);
      if (isMalformedMutationLedger(parsed.entries, entries)) return null;
      return entries;
    } catch {
      return null;
    }
  }

  private persistPluginData(snapshot: PluginData): Promise<void> {
    return this.plugin.updatePluginData((data) => {
      const snapshotRecord = snapshot as unknown as Record<string, unknown>;
      for (const key of Object.keys(snapshot)) {
        data[key] = snapshotRecord[key];
      }
      // The 1.2.7 enablement projection is read-only compatibility input.
      // Never let the in-memory compatibility default resurrect it.
      delete data[KEY_COMMUNITY_PLUGIN_ENABLEMENT_STATE];
    });
  }

  /**
   * Retire the public 1.2.7 device-local enablement projection and stale
   * review items without touching either local or remote
   * community-plugins.json. Generic mutation ledgers are intentionally left
   * intact so response-unknown work can still be settled by evidence.
   */
  private async retireCommunityPluginEnablementPluginData(
    raw: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    const configDir = getConfigDir(this.plugin.app.vault).replace(/\/+$/, "");
    const path = `${configDir}/community-plugins.json`;
    const hadLegacyState = raw[KEY_COMMUNITY_PLUGIN_ENABLEMENT_STATE]
      !== undefined;
    const hasPendingPathState = [
      KEY_PENDING_CONFLICTS,
      KEY_PENDING_DELETES,
      KEY_PENDING_ISSUES,
      KEY_PLAN_REVIEW_ITEMS,
    ].some((key) =>
      Array.isArray(raw[key])
      && (raw[key] as Array<{ path?: unknown }>).some(
        (item) => item?.path === path,
      )
    );
    if (!hadLegacyState && !hasPendingPathState) return;
    await this.plugin.updatePluginData((data) => {
      delete data[KEY_COMMUNITY_PLUGIN_ENABLEMENT_STATE];
      for (const key of [
        KEY_PENDING_CONFLICTS,
        KEY_PENDING_DELETES,
        KEY_PENDING_ISSUES,
      ]) {
        if (Array.isArray(data[key])) {
          data[key] = (data[key] as Array<{ path?: unknown }>).filter(
            (item) => item?.path !== path,
          );
        }
      }
      const reviewedPathRetired = Array.isArray(data[KEY_PLAN_REVIEW_ITEMS])
        && (data[KEY_PLAN_REVIEW_ITEMS] as Array<{ path?: unknown }>).some(
          (item) => item?.path === path,
        );
      if (reviewedPathRetired) {
        data[KEY_PLAN_REVIEW_ACTIVE] = false;
        data[KEY_PLAN_REVIEW_COUNTS] = null;
        data[KEY_PLAN_REVIEW_ITEMS] = [];
        data[KEY_PLAN_REVIEW_DIGEST] = "";
        data[KEY_PLAN_REVIEW_REVISION] =
          Number.isSafeInteger(data[KEY_PLAN_REVIEW_REVISION])
            ? Number(data[KEY_PLAN_REVIEW_REVISION]) + 1
            : 1;
        data[KEY_PLAN_REVIEW_SCOPE] = null;
        data[KEY_PLAN_REVIEW_CANONICAL_IDENTITY] = null;
      }
    });
    this.communityPluginEnablementRetiredThisLoad = true;
    this.data[KEY_PENDING_CONFLICTS] =
      this.data[KEY_PENDING_CONFLICTS].filter((item) => item.path !== path);
    this.data[KEY_PENDING_DELETES] =
      this.data[KEY_PENDING_DELETES].filter((item) => item.path !== path);
    this.data[KEY_PENDING_ISSUES] =
      this.data[KEY_PENDING_ISSUES].filter((item) => item.path !== path);
    // This retirement runs during load(), before the commit queue has
    // anything to serialize against, so the direct write is intentional. The
    // in-memory revision must mirror the +1 the callback just persisted: a
    // later full save would otherwise roll the monotonic CAS sequence back.
    if (this.data[KEY_PLAN_REVIEW_ITEMS].some((item) => item.path === path)) {
      const retiredRevision =
        Number.isSafeInteger(this.data[KEY_PLAN_REVIEW_REVISION])
          ? this.data[KEY_PLAN_REVIEW_REVISION] + 1
          : 1;
      this.data = {
        ...clearPlanReviewData(this.data),
        [KEY_PLAN_REVIEW_REVISION]: retiredRevision,
      };
    }
  }

  private async loadRemoteState(): Promise<RemoteSyncState | null> {
    const adapter = this.plugin.app.vault.adapter;
    const legacyPath = getEasySyncLegacyPaths(
      this.plugin.app.vault,
      this.plugin.manifest.id,
    ).remoteStateFile;
    for (const path of [this.remoteStatePath, legacyPath]) {
      try {
        const json = await adapter.read(path);
        return parseRemoteState(JSON.parse(json));
      } catch {
        // Try the public 1.1.3 path only when the new path is absent/unreadable.
      }
    }
    return null;
  }

  private get remoteStatePath(): string {
    return this.bookPaths().remoteStateFile;
  }

  private activateV2Envelope(
    envelope: SyncStateEnvelopeV2,
    contentFactChanged = true,
  ): void {
    this.v2Envelope = envelope;
    this.fileAnchorLookup.reset(); this.folderAnchorLookup.reset();
    this.v2PathView = null;
    this.baseEntryLookup = null;
    if (contentFactChanged || this.lastContentFactCommitSeq === null) {
      this.lastContentFactCommitSeq = envelope.meta.commitSeq;
    }
  }

  private getV2PathView(): StatePathViewV2 | null {
    if (!this.v2Envelope) return null;
    this.v2PathView ??= projectStatePathViewV2(this.v2Envelope);
    return this.v2PathView;
  }

  private createV2Store(
    paths: ReturnType<typeof getEasySyncPaths>,
  ): StateEnvelopeV2Store {
    const ancestorStore = this.createAncestorStoreV2(paths);
    this.ancestorStoreV2 = ancestorStore;
    return new StateEnvelopeV2Store(
      this.plugin.app.vault.adapter,
      {
        committed: paths.stateV2File,
        next: paths.stateV2NextFile,
        previous: paths.stateV2PreviousFile,
        recovery: paths.stateV2RecoveryFile,
      },
      (hash) => ancestorStore.has(hash),
    );
  }

  private createV2IndexedDbRecoveryStore(
    paths: ReturnType<typeof getEasySyncPaths>,
  ): StateV2IndexedDbRecoveryStore {
    return new StateV2IndexedDbRecoveryStore(
      this.plugin.app.vault.adapter,
      paths.stateV2IndexedDbRecoveryDir,
      (path, error) => {
        this.plugin.diag?.warn(
          "state",
          "discarded an unreadable IndexedDB recovery staging record",
          { path, error: describeError(error) },
        );
      },
    );
  }

  private createV2IndexedDbActiveStore(
    databaseId: string,
    recovery: StateV2IndexedDbRecoveryStore,
  ): StateV2IndexedDbActiveStore | null {
    return this.plugin.createStateV2IndexedDbActiveStore?.(
      databaseId,
      recovery,
    ) ?? null;
  }

  private currentIndexedDbVaultInstanceId(): string | null {
    const captured = this.plugin.indexedDbVaultInstanceId;
    if (!isIndexedDbVaultInstanceId(captured)) return null;
    const readCurrent = this.plugin.readIndexedDbVaultInstanceId;
    if (!readCurrent) return captured;
    try {
      return readCurrent() === captured ? captured : null;
    } catch {
      return null;
    }
  }

  /**
   * One automatic journal rebuild per window per vault (2026-09-21 拍板:
   * 24h 限 1 次,超出转人工). Stored via the official App localStorage API —
   * vault-scoped, outside the synced plugin data file, never bound into
   * migration input digests. Hosts without the API (bare test harnesses)
   * skip the budget; the rollback form itself is the gate.
   */
  private consumeIndexedDbJournalRebuildBudget(): boolean {
    const app = this.plugin.app;
    if (
      typeof app.loadLocalStorage !== "function"
      || typeof app.saveLocalStorage !== "function"
    ) {
      return true;
    }
    const raw = app.loadLocalStorage(INDEXED_DB_JOURNAL_REBUILD_BUDGET_KEY);
    const last = typeof raw === "string" ? Number(raw) : Number.NaN;
    if (
      Number.isFinite(last)
      && last > 0
      && Date.now() - last < INDEXED_DB_JOURNAL_REBUILD_BUDGET_WINDOW_MS
    ) {
      return false;
    }
    app.saveLocalStorage(
      INDEXED_DB_JOURNAL_REBUILD_BUDGET_KEY,
      String(Date.now()),
    );
    return true;
  }

  private async loadSelectedIndexedDbStorage(
    paths: ReturnType<typeof getEasySyncPaths>,
    manifest: StateV2Manifest,
    witness: StateV2AuthorityWitness,
  ): Promise<{
    envelope: SyncStateEnvelopeV2;
    store: StateV2IndexedDbActiveStore;
    witness: StateV2AuthorityWitness;
  }> {
    const selected = witness.storageAuthority;
    if (!selected || !this.v2AuthorityWitnessStore) {
      throw new Error("V2 IndexedDB storage authority is not selected");
    }
    const vaultInstanceId = this.currentIndexedDbVaultInstanceId();
    if (!vaultInstanceId) {
      throw new Error("V2 IndexedDB Vault instance identity is unavailable");
    }
    const recovery = this.createV2IndexedDbRecoveryStore(paths);
    let active: StateV2IndexedDbActiveStore;
    let envelope: SyncStateEnvelopeV2;
    let currentWitness = witness;
    const sameVaultInstance = selected.schemaVersion === 2
      && selected.vaultInstanceId === vaultInstanceId;
    if (!sameVaultInstance) {
      ({
        envelope,
        store: active,
        witness: currentWitness,
      } = await this.rebuildSelectedIndexedDbStorage({
        recovery,
        manifest,
        witness,
        selected,
        vaultInstanceId,
      }));
    } else {
      const selectedStore = this.createV2IndexedDbActiveStore(
        selected.databaseId,
        recovery,
      );
      if (!selectedStore) {
        throw new Error("V2 IndexedDB active-state factory is unavailable");
      }
      active = selectedStore;
      try {
        envelope = await active.load();
      } catch (error) {
        if (
          !(error instanceof StateV2IndexedDbActiveStateError)
          || error.reason !== "missing"
        ) {
          await active.close();
          throw error;
        }
        ({
          envelope,
          store: active,
          witness: currentWitness,
        } = await this.rebuildSelectedIndexedDbStorage({
          recovery,
          manifest,
          witness,
          selected,
          vaultInstanceId,
          previousStore: active,
          deletePrevious: true,
        }));
      }
    }
    try {
      await active.reconcileLoadedRecoveryDelta();
    } catch (error) {
      if (
        !isIndexedDbRollbackFormRecoveryError(error)
        || !this.consumeIndexedDbJournalRebuildBudget()
      ) {
        throw error;
      }
      this.plugin.diag?.warn(
        "state",
        "IndexedDB active store sits behind the witnessed recovery journal — rebuilding from the journal (auto-heal)",
        {
          databaseId: selected.databaseId,
          form: describeError(error),
        },
      );
      await active.close().catch(() => undefined);
      ({ envelope, store: active, witness: currentWitness } =
        await this.rebuildSelectedIndexedDbStorage({
          recovery,
          manifest,
          witness: currentWitness,
          selected,
          vaultInstanceId,
          previousStore: active,
          deletePrevious: true,
        }));
      await active.reconcileLoadedRecoveryDelta();
    }
    const inspection = await active.inspect();
    const binding = currentWitness.storageAuthority;
    if (
      !binding
      || binding.databaseId !== active.databaseId
      || !sameSyncScope(envelope.scope, manifest.scope)
      || envelope.meta.commitSeq < manifest.stateCommitSeq
      || envelope.meta.lifecycleEpoch < manifest.lifecycleEpoch
      || inspection.commitSeq !== envelope.meta.commitSeq
      || inspection.lifecycleEpoch !== envelope.meta.lifecycleEpoch
      || !inspection.stateDigest
      || (
        envelope.meta.commitSeq === binding.stateCommitSeq
        && inspection.stateDigest !== binding.stateDigest
      )
      || this.currentIndexedDbVaultInstanceId() !== vaultInstanceId
    ) {
      await active.close();
      throw new Error(
        "V2 IndexedDB loaded state does not match its authority witness",
      );
    }
    // Housekeeping failure must not fail the load, but never be silent: every
    // "witness without delta" lock-out starts here and used to be swallowed.
    await active.compactRecoveryIfNeeded().catch((error: unknown) => {
      this.plugin.diag?.warn(
        "state",
        "V2 IndexedDB recovery compaction failed; the next load may need recovery",
        describeError(error),
      );
    });
    return { envelope, store: active, witness: currentWitness };
  }

  private async rebuildSelectedIndexedDbStorage(input: {
    recovery: StateV2IndexedDbRecoveryStore;
    manifest: StateV2Manifest;
    witness: StateV2AuthorityWitness;
    selected: StateV2IndexedDbStorageAuthority;
    vaultInstanceId: string;
    previousStore?: StateV2IndexedDbActiveStore;
    deletePrevious?: boolean;
  }): Promise<{
    envelope: SyncStateEnvelopeV2;
    store: StateV2IndexedDbActiveStore;
    witness: StateV2AuthorityWitness;
  }> {
    const rebuilt = await input.recovery.rebuild();
    const rebuiltDigest =
      await stateV2IndexedDbRecoveryEnvelopeDigest(rebuilt);
    if (
      !sameSyncScope(rebuilt.scope, input.manifest.scope)
      || rebuilt.meta.commitSeq < input.selected.stateCommitSeq
      || rebuilt.meta.lifecycleEpoch < input.selected.lifecycleEpoch
      || (
        rebuilt.meta.commitSeq === input.selected.stateCommitSeq
        && rebuiltDigest !== input.selected.stateDigest
      )
    ) {
      await input.previousStore?.close();
      throw new Error(
        "V2 IndexedDB recovery does not match selected authority",
      );
    }
    const replacementId =
      await deriveStateV2ActiveIndexedDbDatabaseId({
        vaultInstanceId: input.vaultInstanceId,
        stateDigest: rebuiltDigest,
        previousDatabaseId: input.selected.databaseId,
      });
    if (replacementId === input.selected.databaseId) {
      await input.previousStore?.close();
      throw new Error(
        "V2 IndexedDB replacement identity did not advance",
      );
    }
    const replacement = this.createV2IndexedDbActiveStore(
      replacementId,
      input.recovery,
    );
    if (!replacement) {
      await input.previousStore?.close();
      throw new Error("V2 IndexedDB recovery factory is unavailable");
    }
    try {
      await replacement.initialize(rebuilt);
      const nextStorage: StateV2IndexedDbStorageAuthority = {
        schemaVersion: 2,
        kind: "indexeddb",
        vaultInstanceId: input.vaultInstanceId,
        databaseId: replacementId,
        stateCommitSeq: rebuilt.meta.commitSeq,
        lifecycleEpoch: rebuilt.meta.lifecycleEpoch,
        stateDigest: rebuiltDigest,
        selectedAt: Math.max(Date.now(), input.selected.selectedAt),
      };
      const nextWitness =
        await this.v2AuthorityWitnessStore!.replaceIndexedDbStorage({
          expectedManifest: input.manifest,
          expectedRevision: input.witness.revision,
          expectedStorageAuthority: input.selected,
          nextStorageAuthority: nextStorage,
        });
      if (input.previousStore) {
        if (input.deletePrevious) await input.previousStore.delete();
        else await input.previousStore.close();
      }
      return {
        envelope: rebuilt,
        store: replacement,
        witness: nextWitness,
      };
    } catch (error) {
      await replacement.close();
      await input.previousStore?.close();
      throw error;
    }
  }

  private async maybeSelectIndexedDbStorage(
    paths: ReturnType<typeof getEasySyncPaths>,
    manifest: StateV2Manifest,
    witness: StateV2AuthorityWitness,
    envelope: SyncStateEnvelopeV2,
  ): Promise<StateV2AuthorityWitness> {
    const vaultInstanceId = this.currentIndexedDbVaultInstanceId();
    if (
      witness.storageAuthority
      || !this.plugin.createStateV2IndexedDbActiveStore
      || !this.v2AuthorityWitnessStore
      || !vaultInstanceId
    ) {
      return witness;
    }
    const stateDigest =
      await stateV2IndexedDbRecoveryEnvelopeDigest(envelope);
    const databaseId = await deriveStateV2ActiveIndexedDbDatabaseId({
      vaultInstanceId,
      stateDigest,
    });
    const recovery = this.createV2IndexedDbRecoveryStore(paths);
    const active = this.createV2IndexedDbActiveStore(
      databaseId,
      recovery,
    );
    if (!active) return witness;
    try {
      await active.initialize(envelope);
    } catch {
      return this.closePreparedIndexedDbAndConfirmJsonAuthority(
        active,
        witness,
        "V2 IndexedDB authority changed while initialization failed",
      );
    }
    if (this.currentIndexedDbVaultInstanceId() !== vaultInstanceId) {
      return this.closePreparedIndexedDbAndConfirmJsonAuthority(
        active,
        witness,
        "V2 IndexedDB authority changed with the Vault identity",
      );
    }
    const storageAuthority: StateV2IndexedDbStorageAuthority = {
      schemaVersion: 2,
      kind: "indexeddb",
      vaultInstanceId,
      databaseId,
      stateCommitSeq: envelope.meta.commitSeq,
      lifecycleEpoch: envelope.meta.lifecycleEpoch,
      stateDigest,
      selectedAt: Date.now(),
    };
    let selected: StateV2AuthorityWitness;
    try {
      selected = await this.v2AuthorityWitnessStore.selectIndexedDbStorage({
        expectedManifest: manifest,
        expectedRevision: witness.revision,
        storageAuthority,
      });
    } catch (error) {
      const reread = await this.v2AuthorityWitnessStore.load();
      if (
        reread
        && reread.storageAuthority
        && JSON.stringify(reread.storageAuthority)
          === JSON.stringify(storageAuthority)
      ) {
        selected = reread;
      } else if (
        reread
        && JSON.stringify(reread) === JSON.stringify(witness)
      ) {
        await active.close().catch(() => undefined);
        return reread;
      } else {
        await active.close().catch(() => undefined);
        this.v2Envelope = null;
        this.fileAnchorLookup.reset(); this.folderAnchorLookup.reset();
        this.v2PathView = null;
        this.baseEntryLookup = null;
        throw error;
      }
    }
    const confirmed = await this.v2AuthorityWitnessStore.load();
    if (
      !confirmed
      || JSON.stringify(confirmed) !== JSON.stringify(selected)
      || this.currentIndexedDbVaultInstanceId() !== vaultInstanceId
    ) {
      await active.close();
      this.v2Envelope = null;
      this.fileAnchorLookup.reset(); this.folderAnchorLookup.reset();
      this.v2PathView = null;
      this.baseEntryLookup = null;
      throw new Error(
        "V2 IndexedDB Vault identity changed during authority selection",
      );
    }
    this.v2IndexedDbStore = active;
    return confirmed;
  }

  /**
   * A derived candidate ID is retry-stable and can be prepared concurrently.
   * Never delete it merely because this instance stayed on JSON: another
   * instance may already have selected the same physical database. JSON is a
   * safe fallback only while the complete authority witness is unchanged.
   */
  private async closePreparedIndexedDbAndConfirmJsonAuthority(
    active: StateV2IndexedDbActiveStore,
    witness: StateV2AuthorityWitness,
    changedMessage: string,
  ): Promise<StateV2AuthorityWitness> {
    await active.close().catch(() => undefined);
    const reread = await this.v2AuthorityWitnessStore!.load();
    if (
      reread
      && JSON.stringify(reread) === JSON.stringify(witness)
    ) {
      return reread;
    }
    this.v2Envelope = null;
    this.fileAnchorLookup.reset(); this.folderAnchorLookup.reset();
    this.v2PathView = null;
    this.baseEntryLookup = null;
    throw new Error(changedMessage);
  }

  private async publishV2Candidate(
    current: SyncStateEnvelopeV2,
    candidate: SyncStateEnvelopeV2,
    candidateValidated = false,
    breakdown?: V2CommitBreakdown,
  ): Promise<void> {
    if (this.v2IndexedDbStore) {
      if (!this.currentIndexedDbVaultInstanceId()) {
        throw new Error(
          "V2 IndexedDB Vault identity changed after activation",
        );
      }
      await this.v2IndexedDbStore.commit(current, candidate, {
        nextValidated: candidateValidated,
        timings: breakdown,
      });
      return;
    }
    if (!this.v2Store) {
      throw new Error("V2 state controller is not active");
    }
    // JSON authority publishes the whole envelope through its own staged
    // write/rename; the recovery bucket is where every durable side-record
    // publication of a commit lands (see V2CommitBreakdown).
    const publishStartedAt = performance.now();
    await this.v2Store.publish(candidate);
    if (breakdown) {
      breakdown.recoveryMs += performance.now() - publishStartedAt;
    }
  }

  private async selectJsonV2Storage(
    manifest: StateV2Manifest,
    witness: StateV2AuthorityWitness,
  ): Promise<StateV2AuthorityWitness> {
    const storageAuthority = witness.storageAuthority;
    if (!storageAuthority) return witness;
    if (
      !this.v2Store
      || !this.v2IndexedDbStore
      || !this.v2Envelope
      || !this.v2AuthorityWitnessStore
    ) {
      throw new Error("V2 IndexedDB storage demotion is not ready");
    }
    await this.v2Store.replaceFromVerifiedExternalAuthority(
      this.v2Envelope,
    );
    const materialized = await this.v2Store.load(manifest.scope);
    if (
      !materialized
      || JSON.stringify(materialized)
        !== JSON.stringify(this.v2Envelope)
    ) {
      throw new Error(
        "V2 JSON storage did not materialize the selected IndexedDB state",
      );
    }
    let jsonWitness: StateV2AuthorityWitness;
    try {
      jsonWitness = await this.v2AuthorityWitnessStore.selectJsonStorage({
        expectedManifest: manifest,
        expectedRevision: witness.revision,
        expectedStorageAuthority: storageAuthority,
      });
    } catch (error) {
      const reread = await this.v2AuthorityWitnessStore.load();
      if (
        reread
        && !reread.storageAuthority
        && sameStateV2AuthorityManifest(reread, manifest)
      ) {
        jsonWitness = reread;
      } else {
        throw error;
      }
    }
    await this.v2IndexedDbStore.delete();
    this.v2IndexedDbStore = null;
    return jsonWitness;
  }

  private createAncestorStoreV2(
    paths = this.bookPaths(),
  ): AncestorStoreV2 {
    return new AncestorStoreV2(
      this.plugin.app.vault.adapter,
      { directory: paths.ancestorsV2Dir },
    );
  }

  private createV2AuthorityWitnessStore(
    paths: ReturnType<typeof getEasySyncPaths>,
  ): StateV2AuthorityWitnessStore {
    return new StateV2AuthorityWitnessStore(
      this.plugin.app.vault.adapter,
      { committed: paths.stateV2AuthorityWitnessFile, next: paths.stateV2AuthorityWitnessNextFile },
      (facts) => this.plugin.diag?.warn("state", "V2 authority witness restored from an interrupted publication", { ...facts }),
    );
  }

  private createV2ScopeTransitionStore(
    paths: ReturnType<typeof getEasySyncPaths>,
  ): StateV2ScopeTransitionStore {
    return new StateV2ScopeTransitionStore(
      this.plugin.app.vault.adapter,
      {
        stateCommitted: paths.stateV2File,
        stateNext: paths.stateV2NextFile,
        statePrevious: paths.stateV2PreviousFile,
        stateRecovery: paths.stateV2RecoveryFile,
        manifestCommitted: paths.stateV2ManifestFile,
        manifestNext: paths.stateV2ManifestNextFile,
        witness: {
          committed: paths.stateV2AuthorityWitnessFile,
          next: paths.stateV2AuthorityWitnessNextFile,
        },
        transitionCommitted: paths.stateV2ScopeTransitionFile,
        transitionNext: paths.stateV2ScopeTransitionNextFile,
      },
    );
  }

  private createV2CorruptPublicationStore(
    paths: ReturnType<typeof getEasySyncPaths>,
  ): CorruptStatePublicationV2Store {
    return new CorruptStatePublicationV2Store(
      this.plugin.app.vault.adapter,
      {
        stateCommitted: paths.stateV2File,
        stateNext: paths.stateV2NextFile,
        statePrevious: paths.stateV2PreviousFile,
        stateRecovery: paths.stateV2RecoveryFile,
        manifestCommitted: paths.stateV2ManifestFile,
        manifestNext: paths.stateV2ManifestNextFile,
        witness: {
          committed: paths.stateV2AuthorityWitnessFile,
          next: paths.stateV2AuthorityWitnessNextFile,
        },
        scopeTransitionCommitted: paths.stateV2ScopeTransitionFile,
        scopeTransitionNext: paths.stateV2ScopeTransitionNextFile,
        forensicSourcePrefix: paths.stateV2CorruptSourcePrefix,
        publicationCommitted: paths.stateV2CorruptPublicationFile,
        publicationNext: paths.stateV2CorruptPublicationNextFile,
      },
    );
  }

  private commitV2State(
    buildNext: (current: SyncStateEnvelopeV2) => SyncStateEnvelopeV2,
    options: V2CommitOptions = {},
    breakdown?: V2CommitBreakdown,
  ): Promise<boolean> {
    let changed = false;
    // Measurement only: `enqueuedAt` and the marks below never feed a decision.
    const releaseQueue = queueWaitObservation.enter("v2Commit");
    const enqueuedAt = performance.now();
    const task = this.v2StateCommitQueue.then(async () => {
      const queueWaitMs = performance.now() - enqueuedAt;
      const queueWarning = queueWaitObservation.noteDequeue(
        "v2Commit",
        queueWaitMs,
      );
      if (queueWarning) {
        this.plugin.diag?.warn(
          "state",
          "state queue wait exceeded",
          { ...queueWarning },
        );
      }
      if (breakdown) breakdown.queueMs += queueWaitMs;
      if (this.v2StateLoadBlock) {
        throw new Error("V2 state writes are blocked until load recovery completes");
      }
      if (!this.v2Store || !this.v2Envelope) {
        throw new Error("V2 state controller is not active");
      }
      if (this.v2Envelope.remoteScopeRecovery) {
        throw new Error(
          "V2 state writes are blocked during remote scope recovery",
        );
      }
      const buildStartedAt = performance.now();
      const candidate = buildNext(this.v2Envelope);
      if (breakdown) breakdown.buildMs += performance.now() - buildStartedAt;
      if (candidate === this.v2Envelope) return;
      // W4 probe (2026-10-24): the content-facts comparison canonicalizes
      // the WHOLE envelope (old and new) per commit — the suspected CPU
      // ceiling on large vaults. Measurement-only, diagnostics-gated; it must
      // never influence the commit. Numbers decide whether W4 optimization
      // (touched-subtree comparison) is worth its high-risk gate.
      const diag = this.plugin.diag;
      const probeOn = diag?.isEnabled?.("state") === true;
      const commitStartedAt = probeOn ? performance.now() : 0;
      const canonicalizeStartedAt = commitStartedAt;
      const breakdownCanonicalStartedAt = performance.now();
      // A builder may already know its result changed content facts (not just
      // bookkeeping fields); in that case the canonical whole-envelope
      // comparison would always answer "changed" and can be skipped.
      const contentFactsProven = options.contentFactsChanged === true;
      const classifiedContentFacts = contentFactsProven
        ? undefined
        : options.classifyContentFacts?.(this.v2Envelope, candidate);
      const contentFactChanged =
        contentFactsProven
          || (classifiedContentFacts
            ?? (contentFactsCanonicalJson(this.v2Envelope)
              !== contentFactsCanonicalJson(candidate)));
      const canonicalizeFinishedAt = probeOn ? performance.now() : 0;
      if (breakdown) {
        breakdown.canonicalMs += performance.now() - breakdownCanonicalStartedAt;
      }
      await this.publishV2Candidate(
        this.v2Envelope,
        candidate,
        options.candidateValidated === true,
        breakdown,
      );
      this.activateV2Envelope(candidate, contentFactChanged);
      if (probeOn) {
        // totalMs is the commit's whole cost (canonicalize + durable publish
        // + activation) so the probe answers the share question directly.
        diag?.log?.("state", "V2 content-facts canonicalization", {
          elapsedMs: Number(
            (canonicalizeFinishedAt - canonicalizeStartedAt).toFixed(3),
          ),
          totalMs: Number(
            (performance.now() - commitStartedAt).toFixed(3),
          ),
          remoteItems: Object.keys(candidate.remoteIndex.itemsById ?? {})
            .length,
          anchors: Object.keys(candidate.anchors.byAnchorId ?? {}).length,
          // True when the builder proved the change, i.e. this commit paid zero
          // whole-envelope canonicalizations instead of two. The probe must
          // stay measurement-only: nothing reads this back.
          wholeEnvelopeComparisonSkipped:
            contentFactsProven || classifiedContentFacts !== undefined,
        });
      }
      changed = true;
    });
    this.v2StateCommitQueue = task.catch(() => undefined);
    task.then(releaseQueue, releaseQueue);
    return task.then(() => changed);
  }

  async stageV2RemoteScopeRecovery(input: {
    observedScope: SyncScope | null;
    now?: number;
  }): Promise<RemoteScopeRecoveryV2> {
    let staged: RemoteScopeRecoveryV2 | null = null;
    const task = this.v2StateCommitQueue.then(async () => {
      if (this.v2StateLoadBlock) {
        throw new Error("V2 state writes are blocked until load recovery completes");
      }
      if (!this.v2Store || !this.v2Envelope) {
        throw new Error("V2 state controller is not active");
      }
      if (
        this.mutationLedgerCorrupt
        || this.mutationRecoveryQuarantineCorrupt
        || this.mutationLedger.length > 0
      ) {
        throw new Error(
          "V2 remote scope recovery cannot start while mutation recovery is unresolved",
        );
      }
      const current = this.v2Envelope;
      if (current.remoteScopeRecovery) {
        const sameObservation =
          current.remoteScopeRecovery.observedScope === null
            ? input.observedScope === null
            : sameSyncScope(
                current.remoteScopeRecovery.observedScope,
                input.observedScope,
              );
        if (!sameObservation) {
          throw new Error(
            "V2 remote scope recovery observation changed before completion",
          );
        }
        staged = structuredClone(current.remoteScopeRecovery);
        return;
      }
      if (
        input.observedScope
        && (
          input.observedScope.accountId !== current.scope.accountId
          || sameSyncScope(input.observedScope, current.scope)
        )
      ) {
        throw new Error("V2 remote scope recovery observation is invalid");
      }
      const now = input.now ?? Date.now();
      const recovery: RemoteScopeRecoveryV2 = {
        schemaVersion: 1,
        kind: "v2-remote-scope-recovery",
        reason: "committed-scope-unreachable",
        sourceCommitSeq: current.meta.commitSeq,
        observedScope: input.observedScope
          ? { ...input.observedScope }
          : null,
        observedAt: now,
      };
      const candidate: SyncStateEnvelopeV2 = {
        ...structuredClone(current),
        meta: {
          ...current.meta,
          commitSeq: current.meta.commitSeq + 1,
          committedAt: now,
        },
        remoteScopeRecovery: recovery,
      };
      await this.publishV2Candidate(current, candidate);
      this.activateV2Envelope(candidate);
      staged = structuredClone(recovery);
    });
    this.v2StateCommitQueue = task.catch(() => undefined);
    await task;
    if (!staged) {
      throw new Error("V2 remote scope recovery was not staged");
    }
    return staged;
  }

  /**
   * Replace only the GET-only path observation attached to an existing scope
   * hold. The committed scope, RemoteIndex and anchors stay unchanged. A
   * caller must still build a complete recovery candidate before authority can
   * move to the newly observed scope.
   */
  async refreshV2RemoteScopeRecoveryObservation(input: {
    observedScope: SyncScope | null;
    now?: number;
  }): Promise<RemoteScopeRecoveryV2> {
    let refreshed: RemoteScopeRecoveryV2 | null = null;
    const task = this.v2StateCommitQueue.then(async () => {
      if (this.v2StateLoadBlock) {
        throw new Error(
          "V2 remote scope recovery observation cannot refresh during load recovery",
        );
      }
      if (
        !this.v2Store
        || !this.v2Envelope
        || !this.v2Envelope.remoteScopeRecovery
      ) {
        throw new Error("V2 remote scope recovery observation is not active");
      }
      if (
        this.mutationLedgerCorrupt
        || this.mutationRecoveryQuarantineCorrupt
        || this.mutationLedger.length > 0
        || await this.v2Store.hasRecoveryJournal()
      ) {
        throw new Error(
          "V2 remote scope recovery observation cannot refresh while recovery is unresolved",
        );
      }
      const current = this.v2Envelope;
      const existing = current.remoteScopeRecovery;
      if (!existing) {
        throw new Error("V2 remote scope recovery observation is not active");
      }
      if (
        input.observedScope
        && (
          input.observedScope.accountId !== current.scope.accountId
          || sameSyncScope(input.observedScope, current.scope)
        )
      ) {
        throw new Error(
          "V2 remote scope recovery refresh observation is invalid",
        );
      }
      const sameObservation =
        existing.observedScope === null
          ? input.observedScope === null
          : sameSyncScope(
              existing.observedScope,
              input.observedScope,
            );
      if (sameObservation) {
        refreshed = structuredClone(existing);
        return;
      }
      const now = input.now ?? Date.now();
      const recovery: RemoteScopeRecoveryV2 = {
        ...structuredClone(existing),
        sourceCommitSeq: current.meta.commitSeq,
        observedScope: input.observedScope
          ? { ...input.observedScope }
          : null,
        observedAt: now,
      };
      if (input.observedScope) delete recovery.scopeBootstrap;
      const candidate: SyncStateEnvelopeV2 = {
        ...structuredClone(current),
        meta: {
          ...current.meta,
          commitSeq: current.meta.commitSeq + 1,
          committedAt: now,
        },
        remoteScopeRecovery: recovery,
      };
      await this.publishV2Candidate(current, candidate);
      this.activateV2Envelope(candidate);
      refreshed = structuredClone(recovery);
    });
    this.v2StateCommitQueue = task.catch(() => undefined);
    await task;
    if (!refreshed) {
      throw new Error("V2 remote scope recovery observation was not refreshed");
    }
    return refreshed;
  }

  /**
   * Persist the user's explicit confirmation to create a new cloud repository
   * after the committed scope went missing. This is the authorization checked
   * by the idempotent create-missing replay; it no longer needs a generic sync
   * plan review. Any legacy single-action review is cleared with the commit.
   */
  async confirmV2RemoteScopeNewRepository(
    now = Date.now(),
  ): Promise<SyncStateEnvelopeV2> {
    let confirmed: SyncStateEnvelopeV2 | null = null;
    const task = this.v2StateCommitQueue.then(async () => {
      if (
        this.v2StateLoadBlock
        || !this.v2Store
        || !this.v2Envelope
      ) {
        throw new Error("V2 new cloud repository confirmation is not available");
      }
      const current = this.v2Envelope;
      const recovery = current.remoteScopeRecovery;
      if (
        !recovery
        || recovery.observedScope !== null
        || this.mutationLedgerCorrupt
        || this.mutationRecoveryQuarantineCorrupt
        || this.mutationLedger.length > 0
        || await this.v2Store.hasRecoveryJournal()
      ) {
        throw new Error("V2 new cloud repository confirmation is not safe");
      }
      if (recovery.scopeBootstrap?.phase === "confirmed") {
        confirmed = structuredClone(current);
        return;
      }
      const requestedAt = Math.min(
        now,
        recovery.scopeBootstrap?.requestedAt ?? now,
      );
      const nextRecovery: RemoteScopeRecoveryV2 = {
        ...structuredClone(recovery),
        sourceCommitSeq: current.meta.commitSeq,
        scopeBootstrap: {
          schemaVersion: 1,
          kind: "v2-remote-scope-bootstrap-review",
          phase: "confirmed",
          reviewSourceCommitSeq: current.meta.commitSeq,
          requestedAt,
          confirmedAt: Math.max(now, requestedAt),
        },
      };
      const candidate: SyncStateEnvelopeV2 = {
        ...structuredClone(current),
        meta: {
          ...current.meta,
          commitSeq: current.meta.commitSeq + 1,
          committedAt: Math.max(now, current.meta.committedAt),
        },
        remoteScopeRecovery: nextRecovery,
      };
      await this.publishV2Candidate(current, candidate);
      this.activateV2Envelope(candidate);
      confirmed = structuredClone(candidate);
      await this.clearStoredPlanReview();
    });
    this.v2StateCommitQueue = task.catch(() => undefined);
    await task;
    if (!confirmed) {
      throw new Error("V2 new cloud repository confirmation was not saved");
    }
    return confirmed;
  }

  /**
   * Remove a scope hold only after the caller has re-read and validated the
   * exact committed Graph identities. No V1 state is involved; the existing
   * V2 scope/index/anchors remain authoritative and the following ordinary
   * sync round revalidates current file facts.
   */
  async resolveV2RemoteScopeRecoveryToCommittedScope(
    provenScope: SyncScope,
    now = Date.now(),
  ): Promise<SyncStateEnvelopeV2> {
    let resolved: SyncStateEnvelopeV2 | null = null;
    const task = this.v2StateCommitQueue.then(async () => {
      if (this.v2StateLoadBlock) {
        throw new Error(
          "V2 remote scope recovery cannot resolve during load recovery",
        );
      }
      if (
        !this.v2Store
        || !this.v2Envelope
        || !this.v2Envelope.remoteScopeRecovery
      ) {
        throw new Error("V2 remote scope recovery is not active");
      }
      if (
        !sameSyncScope(provenScope, this.v2Envelope.scope)
        || this.mutationLedgerCorrupt
        || this.mutationRecoveryQuarantineCorrupt
        || this.mutationLedger.length > 0
        || await this.v2Store.hasRecoveryJournal()
      ) {
        throw new Error(
          "V2 committed scope restoration proof is not safe",
        );
      }
      const current = this.v2Envelope;
      const candidate = structuredClone(current);
      candidate.meta = {
        ...current.meta,
        commitSeq: current.meta.commitSeq + 1,
        committedAt: now,
      };
      delete candidate.remoteScopeRecovery;
      await this.publishV2Candidate(current, candidate);
      this.activateV2Envelope(candidate);
      resolved = structuredClone(candidate);

      // The old review and pending decisions predate the period in which the
      // committed Graph identities were unreachable. Their exact V2 plan
      // identity is already stale after the state publication; clear the UI
      // projection before continuing the ordinary round.
      await this.commitPluginData((pluginData) => ({
        ...clearPlanReviewData(pluginData),
        [KEY_PENDING_CONFLICTS]: [],
        [KEY_PENDING_DELETES]: [],
        [KEY_PENDING_ISSUES]: [],
        [KEY_LOCAL_DELETE_DECISIONS]: [],
        [KEY_LOCAL_FOLDER_MOVE_HINTS]: [],
        [KEY_LOCAL_FILE_MOVE_HINTS]: [],
        [KEY_GENERATION]: pluginData[KEY_GENERATION] + 1,
      }));
    });
    this.v2StateCommitQueue = task.catch(() => undefined);
    await task;
    if (!resolved) {
      throw new Error("V2 committed scope recovery was not resolved");
    }
    return resolved;
  }

  /**
   * Atomically replace a held V2 scope with an already proven recovery
   * candidate. The transition store owns envelope/manifest/witness recovery;
   * this controller activates only the fully reloaded target generation.
   */
  async commitV2RemoteScopeRecoveryCandidate(
    candidate: SyncStateEnvelopeV2,
    now = Date.now(),
    nextProtocolBinding?: SharedSyncProtocolBinding,
  ): Promise<SyncStateEnvelopeV2> {
    let committed: SyncStateEnvelopeV2 | null = null;
    const task = this.v2StateCommitQueue.then(async () => {
      if (this.v2StateLoadBlock) {
        throw new Error("V2 scope recovery cannot commit during load recovery");
      }
      if (
        !this.v2Store
        || !this.v2Envelope
        || !this.v2Envelope.remoteScopeRecovery
        || !this.v2ScopeTransitionStore
        || !this.v2AuthorityWitnessStore
      ) {
        throw new Error("V2 scope recovery controller is not ready");
      }
      if (
        this.mutationLedgerCorrupt
        || this.mutationRecoveryQuarantineCorrupt
        || this.mutationLedger.length > 0
        || await this.v2Store.hasRecoveryJournal()
      ) {
        throw new Error(
          "V2 scope recovery cannot commit while mutation or state recovery is unresolved",
        );
      }
      const paths = this.bookPaths();
      const sourceManifest = await readStateV2Manifest(
        this.plugin.app.vault.adapter,
        paths.stateV2ManifestFile,
      );
      let sourceWitness = await this.v2AuthorityWitnessStore.load();
      if (
        !sourceManifest
        || sourceWitness?.status !== "active"
        || !sameStateV2AuthorityManifest(sourceWitness, sourceManifest)
        || !sameSyncScope(sourceManifest.scope, this.v2Envelope.scope)
      ) {
        throw new Error(
          "V2 scope recovery manifest or authority witness changed",
        );
      }
      sourceWitness = await this.selectJsonV2Storage(
        sourceManifest,
        sourceWitness,
      );
      const sourceEnvelope = structuredClone(this.v2Envelope);
      await this.v2ScopeTransitionStore.commit({
        sourceEnvelope,
        candidate,
        sourceManifest,
        sourceWitness,
        ...(nextProtocolBinding
          ? { nextProtocolBinding }
          : {}),
        now,
      });
      const store = this.createV2Store(paths);
      const reloaded = await store.load(candidate.scope);
      if (
        !reloaded
        || JSON.stringify(reloaded) !== JSON.stringify(candidate)
      ) {
        throw new Error("V2 scope recovery candidate failed final reload");
      }
      this.v2Store = store;
      this.activateV2Envelope(reloaded);
      this.legacyStateAllowed = false;
      this.remoteState = null;
      committed = structuredClone(reloaded);
      const targetManifest = await readStateV2Manifest(
        this.plugin.app.vault.adapter,
        paths.stateV2ManifestFile,
      );
      const targetWitness = await this.v2AuthorityWitnessStore.load();
      if (
        !targetManifest
        || !targetWitness
        || !sameStateV2AuthorityManifest(targetWitness, targetManifest)
      ) {
        throw new Error(
          "V2 scope recovery target authority could not be reloaded",
        );
      }
      await this.maybeSelectIndexedDbStorage(
        paths,
        targetManifest,
        targetWitness,
        reloaded,
      );

      // All device-local decisions were bound to the unreachable source
      // scope. They cannot authorize the target scope; discard them only after
      // the target authority is durable and readable.
      await this.commitPluginData((current) => ({
        ...clearPlanReviewData(current),
        [KEY_PENDING_CONFLICTS]: [],
        [KEY_PENDING_DELETES]: [],
        [KEY_PENDING_ISSUES]: [],
        [KEY_LOCAL_DELETE_DECISIONS]: [],
        [KEY_LOCAL_FOLDER_MOVE_HINTS]: [],
        [KEY_LOCAL_FILE_MOVE_HINTS]: [],
        [KEY_GENERATION]: current[KEY_GENERATION] + 1,
      }));
    });
    this.v2StateCommitQueue = task.catch(() => undefined);
    await task;
    if (!committed) {
      throw new Error("V2 scope recovery candidate was not committed");
    }
    return committed;
  }

  /**
   * Expose public 1.1.3 state as a capability-free migration value.
   *
   * The returned object has no writer and is detached from StateManager's
   * mutable in-memory state. Production migration planning must use this
   * snapshot instead of advancing V1 state while it discovers live facts.
   */
  async readPublic113MigrationInput(): Promise<Public113MigrationInput> {
    if (this.v2Envelope || !this.legacyStateAllowed) {
      throw new Error("Public 1.1.3 migration input is unavailable after V2 activation");
    }
    const pluginData = await this.plugin.loadData() ?? {};
    let baseContentStatus: Public113MigrationInput["baseContentStatus"] =
      "missing";
    let baseContentRaw: string | null = null;
    let baseContentEntries: Record<string, string> = {};
    const baseContentPath = this.bookPaths().baseContentFile;
    const legacyBaseContentPath = getEasySyncLegacyPaths(
      this.plugin.app.vault,
      this.plugin.manifest.id,
    ).baseContentFile;
    try {
      const readablePath = await this.plugin.app.vault.adapter.exists(baseContentPath)
        ? baseContentPath
        : legacyBaseContentPath;
      if (await this.plugin.app.vault.adapter.exists(readablePath)) {
        try {
          baseContentRaw =
            await this.plugin.app.vault.adapter.read(readablePath);
          const parsed: unknown = JSON.parse(baseContentRaw);
          if (isStringRecord(parsed)) {
            baseContentStatus = "valid";
            baseContentEntries = structuredClone(parsed);
          } else {
            baseContentStatus = "invalid";
          }
        } catch {
          baseContentStatus = baseContentRaw === null
            ? "unreadable"
            : "invalid";
        }
      }
    } catch {
      baseContentStatus = "unreadable";
    }
    return createPublic113MigrationInput({
      lifecycleEpoch: this.data[KEY_GENERATION],
      pluginData,
      remoteState: this.remoteState,
      baseEntries: Object.values(this.data[KEY_BASE_SNAPSHOT]),
      baseContentEntries,
      baseContentRaw,
      baseContentStatus,
    });
  }

  /**
   * 迁移输入漂移的开发向事实：只报「哪个顶层字段/键变了」，不含值。
   * 2026-11-28 现场的两次拒绝只有一句「input changed」，无法从报告指认
   * 变更来源；这条日志让下一次报告直接给出键名，避免继续靠猜。
   */
  private describePublic113MigrationInputDrift(
    source: Readonly<Public113MigrationInput>,
    current: Readonly<Public113MigrationInput>,
  ): Record<string, unknown> {
    const keys = new Set([
      ...Object.keys(source.pluginData),
      ...Object.keys(current.pluginData),
    ]);
    const changedKeys: string[] = [];
    for (const key of keys) {
      if (
        JSON.stringify(source.pluginData[key])
        !== JSON.stringify(current.pluginData[key])
      ) changedKeys.push(key);
    }
    return {
      lifecycleEpoch: source.lifecycleEpoch !== current.lifecycleEpoch,
      remoteState:
        JSON.stringify(source.remoteState) !== JSON.stringify(current.remoteState),
      baseEntries:
        JSON.stringify(source.baseEntries) !== JSON.stringify(current.baseEntries),
      baseContent: source.baseContentRaw !== current.baseContentRaw,
      baseContentStatus: source.baseContentStatus !== current.baseContentStatus,
      pluginDataKeys: changedKeys.slice(0, 12).sort(),
      pluginDataKeyCount: changedKeys.length,
      mutations: 0,
    };
  }

  /**
   * Distinguish real public-1.1.3 participation from current-version defaults.
   * Settings and account binding are deliberately not evidence because the
   * current build can persist both before its first sync.
   */
  hasPublic113MigrationEvidence(
    input: Readonly<Public113MigrationInput>,
  ): boolean {
    return input.remoteState !== null
      || input.baseEntries.length > 0
      || input.baseContentStatus !== "missing"
      || this.data[KEY_GENERATION] > 0
      || this.data[KEY_LAST_SYNC_TIME] > 0
      || this.data[KEY_PLAN_REVIEW_ACTIVE]
      || this.mutationLedger.length > 0
      || this.data[KEY_PENDING_CONFLICTS].length > 0
      || this.data[KEY_PENDING_ISSUES].length > 0
      || this.data[KEY_PENDING_DELETES].length > 0;
  }

  /**
   * Prepare the inactive public-1.1.3 candidate and return its source-bound
   * planner view directly from IndexedDB rows. JSON remains the only authority;
   * this method performs no manifest, PluginData, Graph or Vault mutation.
   */
  async preparePublic113IndexedDbPlannerState(
    candidate: SyncStateEnvelopeV2,
    source: Public113MigrationInput,
    now = Date.now(),
    onProgress?: (current: number, total: number) => void,
  ): Promise<CanonicalPlannerStateV2 | null> {
    const factory = this.plugin.createPublic113IndexedDbCandidateStore;
    if (!factory) return null;
    const requestedSourceDigest = await public113MigrationInputDigestV2(source);
    const currentSource = await this.readPublic113MigrationInput();
    if (
      await public113MigrationInputDigestV2(currentSource)
      !== requestedSourceDigest
    ) {
      this.plugin.diag?.warn(
        "state",
        "public 1.1.3 migration input drifted before IndexedDB planner preparation",
        this.describePublic113MigrationInputDrift(source, currentSource),
      );
      throw new Error(
        "Public 1.1.3 input changed before IndexedDB planner preparation",
      );
    }
    const store = factory(requestedSourceDigest);
    if (typeof store.loadPreparedPlannerView !== "function") {
      await store.close();
      return null;
    }
    try {
      await store.stageCandidate(candidate, {
        sourceStateDigest: requestedSourceDigest,
        now,
        onProgress,
      });
      const view = await store.loadPreparedPlannerView(
        requestedSourceDigest,
      );
      const postPreparationSource = await this.readPublic113MigrationInput();
      const postPreparationDigest =
        await public113MigrationInputDigestV2(postPreparationSource);
      if (postPreparationDigest !== requestedSourceDigest) {
        await store.delete();
        throw new Error(
          "Public 1.1.3 input changed during IndexedDB planner preparation",
        );
      }
      return view.state;
    } finally {
      await store.close();
    }
  }

  /**
   * Publish only base-content values that exactly match the public 1.1.3
   * base hash and byte size. The returned hashes are safe for a pure
   * migration candidate to reference; rejected or failed objects simply keep
   * automatic merge unavailable for that path.
   */
  async preparePublic113MigrationAncestors(
    source: Public113MigrationInput,
  ): Promise<Public113AncestorPreparation> {
    if (this.v2Envelope || !this.legacyStateAllowed) {
      throw new Error(
        "Public 1.1.3 ancestors are unavailable after V2 activation",
      );
    }
    const baseByPath = new Map(
      source.baseEntries.map((entry) => [entry.path, entry]),
    );
    const hashesByPath: Record<string, string> = {};
    let rejected = 0;
    let unavailable = 0;
    const store = this.createAncestorStoreV2();
    this.ancestorStoreV2 = store;
    const entries = (
      source.baseContentStatus === "valid"
        ? Object.entries(source.baseContentEntries)
        : []
    ).sort(([left], [right]) => left.localeCompare(right));
    for (const [path, content] of entries) {
      const base = baseByPath.get(path);
      const bytes = new TextEncoder().encode(content).buffer;
      if (
        !base
        || bytes.byteLength !== base.size
        || await sha256Hex(bytes) !== base.hash
      ) {
        rejected++;
        continue;
      }
      try {
        const hash = await store.putText(bytes);
        if (hash === base.hash) hashesByPath[path] = hash;
        else unavailable++;
      } catch {
        unavailable++;
      }
    }
    return {
      hashesByPath,
      sourceEntries: entries.length,
      published: Object.keys(hashesByPath).length,
      rejected,
      unavailable,
    };
  }

  /**
   * Reconcile non-authoritative migration artifacts before a candidate is
   * reviewed or published. A manifest or authority witness is never removed:
   * either one immediately closes the V1 writer. With neither present, stale
   * envelope/backup files are only prepared state and may be discarded so a
   * newly reviewed candidate does not become permanently wedged behind them.
   */
  private async reconcilePreManifestMigrationArtifacts(input: {
    candidate: SyncStateEnvelopeV2;
    source: Public113MigrationInput;
    forceReplace?: boolean;
  }): Promise<string> {
    if (this.v2Envelope || !this.legacyStateAllowed || this.v2StateLoadBlock) {
      throw new Error("Pre-manifest migration artifacts are not writable");
    }
    const currentSource = await this.readPublic113MigrationInput();
    const [sourceDigest, currentDigest] = await Promise.all([
      public113MigrationInputDigestV2(input.source),
      public113MigrationInputDigestV2(currentSource),
    ]);
    if (sourceDigest !== currentDigest) {
      this.plugin.diag?.warn(
        "state",
        "public 1.1.3 migration input drifted before review",
        this.describePublic113MigrationInputDrift(input.source, currentSource),
      );
      throw new Error("Public 1.1.3 migration input changed before review");
    }

    const paths = this.bookPaths();
    const adapter = this.plugin.app.vault.adapter;
    let manifestPresent: boolean;
    let witnessPresent: boolean;
    try {
      manifestPresent = await adapter.exists(paths.stateV2ManifestFile);
      witnessPresent =
        await adapter.exists(paths.stateV2AuthorityWitnessFile)
        || await adapter.exists(paths.stateV2AuthorityWitnessNextFile);
    } catch {
      this.legacyStateAllowed = false;
      this.remoteState = null;
      this.setV2StateLoadBlock("manifest-presence-unreadable", "unknown");
      throw new Error("Migration authority presence became unreadable");
    }
    if (manifestPresent || witnessPresent) {
      this.legacyStateAllowed = false;
      this.remoteState = null;
      this.setV2StateLoadBlock(
        manifestPresent
          ? "migration-authority-commit-interrupted"
          : "authority-witness-manifest-missing",
        "v2",
      );
      throw new Error("V2 migration authority is already durable");
    }

    const store = this.createV2Store(paths);
    let preparedEnvelope: SyncStateEnvelopeV2 | null = null;
    let preparedEnvelopeReadable = true;
    try {
      preparedEnvelope = await store.load(input.candidate.scope);
    } catch {
      preparedEnvelopeReadable = false;
    }
    const backupMatches = await this.preManifestBackupMatches(
      paths.stateV1BackupFile,
      createPublic113BackupSnapshot(input.source, sourceDigest),
    );
    if (
      input.forceReplace
      || !preparedEnvelopeReadable
      || (
        preparedEnvelope
        && !sameStateV2MigrationCandidate(
          preparedEnvelope,
          input.candidate,
        )
      )
      || backupMatches === false
    ) {
      await this.discardPreManifestMigrationArtifacts(paths);
    }
    return sourceDigest;
  }

  private async preManifestBackupMatches(
    path: string,
    snapshot: unknown,
  ): Promise<boolean | null> {
    const adapter = this.plugin.app.vault.adapter;
    if (!await adapter.exists(path)) return null;
    try {
      const backup = JSON.parse(await adapter.read(path)) as unknown;
      return isRecord(backup)
        && backup.schemaVersion === 1
        && Number.isFinite(backup.createdAt)
        && "snapshot" in backup
        && public113BackupSnapshotSemanticallyMatches(
          backup.snapshot,
          snapshot,
        );
    } catch {
      return false;
    }
  }

  private async discardPreManifestMigrationArtifacts(
    paths: ReturnType<typeof getEasySyncPaths>,
  ): Promise<void> {
    const adapter = this.plugin.app.vault.adapter;
    for (const path of [
      paths.stateV2File,
      paths.stateV2NextFile,
      paths.stateV2PreviousFile,
      paths.stateV2RecoveryFile,
      paths.stateV2ManifestNextFile,
      paths.stateV1BackupFile,
    ]) {
      if (await adapter.exists(path)) {
        try {
          await adapter.remove(path);
        } catch {
          // Best-effort discard: leftover artifacts are harmless to the
          // already-settled manifest, and suspended Android mounts reject
          // deletes intermittently (F31), so cleanup never blocks the
          // newly activated V2 state.
        }
      }
    }
  }

  private async blockIfMigrationManifestBecameDurable(
    paths: ReturnType<typeof getEasySyncPaths>,
  ): Promise<void> {
    const adapter = this.plugin.app.vault.adapter;
    let manifestPresent: boolean;
    try {
      manifestPresent = await adapter.exists(paths.stateV2ManifestFile);
    } catch {
      this.legacyStateAllowed = false;
      this.remoteState = null;
      this.setV2StateLoadBlock("manifest-presence-unreadable", "unknown");
      return;
    }
    if (!manifestPresent) return;
    this.legacyStateAllowed = false;
    this.remoteState = null;
    this.setV2StateLoadBlock(
      "migration-authority-commit-interrupted",
      "v2",
    );
  }

  /**
   * Activate the exact caller-proven, sealed zero-plan candidate.
   *
   * The production orchestrator owns the complete scan and zero-plan gate.
   * This method owns the original public-1.1.3 backup, envelope -> manifest
   * transaction, and in-memory owner switch. It never prepares or writes a V1
   * remote/base state as an activation prerequisite.
   */
  async activatePreparedV2MigrationCandidate(
    input: StateV2PreparedActivationInput,
  ): Promise<StateV2MigrationResult> {
    if (this.v2Envelope || !this.legacyStateAllowed) {
      throw new Error("V2 file state is already active");
    }
    const purpose = input.purpose ?? "zero-plan";
    const legacyMutationLedger = parseMutationLedger(
      input.source.pluginData[KEY_PUBLIC_MUTATION_LEDGER],
    );
    if (
      this.mutationLedgerCorrupt
      || this.mutationRecoveryQuarantineCorrupt
      || (
        purpose === "zero-plan"
        && this.mutationLedger.length > 0
      )
      || (
        purpose === "legacy-mutation-recovery"
        && (
          this.mutationLedger.length === 0
          || legacyMutationLedger.length
            !== this.mutationLedger.length
          || !sameMutationLedger(legacyMutationLedger, this.mutationLedger)
        )
      )
    ) {
      throw new Error(
        "Cannot activate V2 from the current mutation recovery state",
      );
    }
    if (
      input.source.kind !== "public-1.1.3-read-only-input"
      || input.source.lifecycleEpoch !== this.data[KEY_GENERATION]
      || input.candidate.meta.lifecycleEpoch !== input.source.lifecycleEpoch + 1
    ) {
      throw new Error("Public 1.1.3 migration input changed before V2 activation");
    }

    const paths = this.bookPaths();
    const sourceStateDigest =
      await this.reconcilePreManifestMigrationArtifacts({
      candidate: input.candidate,
      source: input.source,
    });
    let result: StateV2MigrationResult;
    try {
      result = await commitReviewedStateV2MigrationCandidate(
        this.plugin.app.vault.adapter,
        {
          committed: paths.stateV2File,
          next: paths.stateV2NextFile,
          previous: paths.stateV2PreviousFile,
          recovery: paths.stateV2RecoveryFile,
          manifest: paths.stateV2ManifestFile,
          manifestNext: paths.stateV2ManifestNextFile,
          v1Backup: paths.stateV1BackupFile,
        },
        {
          candidate: input.candidate,
          canonicalIdentity: input.canonicalIdentity,
          v1Snapshot: createPublic113BackupSnapshot(
            input.source,
            sourceStateDigest,
          ),
          ancestorExists: (hash) =>
            (this.ancestorStoreV2 ?? this.createAncestorStoreV2()).has(hash),
          now: input.now,
        },
      );
    } catch (error) {
      await this.blockIfMigrationManifestBecameDurable(paths);
      throw error;
    }
    if (result.status !== "committed" && result.status !== "already-committed") {
      await this.blockIfMigrationManifestBecameDurable(paths);
      return result;
    }
    if (!result.manifest || !result.envelope || result.pending.length > 0) {
      throw new Error("V2 migration committed without a complete activation state");
    }

    const store = this.createV2Store(paths);
    const committed = await store.load(result.manifest.scope);
    if (
      !committed
      || committed.meta.commitSeq < result.manifest.stateCommitSeq
      || committed.meta.lifecycleEpoch < result.manifest.lifecycleEpoch
    ) {
      throw new Error("V2 activation could not load its committed envelope");
    }
    this.v2Store = store;
    this.activateV2Envelope(committed);
    this.remoteState = null;
    this.legacyStateAllowed = false;
    let authorityWitness: StateV2AuthorityWitness;
    try {
      const witnessStore = this.v2AuthorityWitnessStore
        ?? this.createV2AuthorityWitnessStore(paths);
      this.v2AuthorityWitnessStore = witnessStore;
      authorityWitness = await witnessStore.publishActive(
        result.manifest,
        input.now ?? Date.now(),
      );
    } catch (error) {
      this.setV2StateLoadBlock(
        "authority-witness-save-failed",
        "v2",
        error,
      );
      throw error;
    }
    const cutoverFailure = await this.finalizePublic113CutoverIfRequired(
      paths,
      input.now ?? Date.now(),
    );
    if (cutoverFailure) {
      this.setV2StateLoadBlock(cutoverFailure, "v2");
      throw new Error(
        "Public 1.1.3 control state could not be finalized after V2 activation",
      );
    }
    try {
      await this.migrateActiveMutationLedgerKeyIfRequired();
    } catch (error) {
      this.setV2StateLoadBlock(
        "v2-mutation-ledger-migration-failed",
        "v2",
        error,
      );
      throw error;
    }
    try {
      await this.maybeSelectIndexedDbStorage(
        paths,
        result.manifest,
        authorityWitness,
        committed,
      );
    } catch (error) {
      this.setV2StateLoadBlock(
        "indexeddb-authority-load-failed",
        "v2",
        error,
      );
      throw error;
    }
    return result;
  }

  // ---- Mutation recovery ledger ----

  get mutationLedger(): readonly MutationLedgerEntryV1[] {
    const publicLedger = this.data[KEY_PUBLIC_MUTATION_LEDGER];
    const activeLedger = this.data[KEY_MUTATION_LEDGER];
    if (this.v2Envelope || !this.legacyStateAllowed) {
      // Existing V2 builds used the public key for active recovery. Keep the
      // evidence visible while a load block prevents its one-time migration.
      return selectActiveMutationLedger(publicLedger, activeLedger);
    }
    return publicLedger;
  }

  get manualMutationResolutionAudit():
    readonly ManualMutationResolutionAuditV1[] {
    return this.data[KEY_MANUAL_MUTATION_RESOLUTION_AUDIT];
  }

  /**
   * Bind the one published incomplete scope shape to the already committed
   * V2 authority without rewriting the retained public-1.1.3 evidence.
   *
   * Public 1.1.3 accepted an empty accountId in mutation intents. It remains
   * recoverable only after this device has committed V2 for the exact same
   * drive/vault/root identities and the cutover marker binds the source
   * backup. Non-empty account mismatches and every other scope mismatch stay
   * blocked.
   */
  prepareMutationRecoveryRecord(
    record: MutationLedgerEntryV1,
    scope: SyncScope,
  ): MutationLedgerEntryV1 | null {
    if (sameSyncScope(record.intent.scope, scope)) return record;
    if (
      !this.v2Envelope
      || !sameSyncScope(this.v2Envelope.scope, scope)
      || !this.data[KEY_PUBLIC_113_CUTOVER]
      || record.intent.version !== 1
      || record.intent.scope.accountId !== ""
      || record.intent.scope.driveId !== scope.driveId
      || record.intent.scope.vaultFolderId !== scope.vaultFolderId
      || record.intent.scope.filesRootId !== scope.filesRootId
    ) {
      return null;
    }
    const rebound = structuredClone(record);
    rebound.intent.scope = {
      ...rebound.intent.scope,
      accountId: scope.accountId,
    };
    return rebound;
  }

  get mutationRecoveryQuarantine():
    readonly MutationRecoveryQuarantineEntryV2[] {
    return this.data[KEY_V2_RECOVERY_QUARANTINE];
  }

  get localFolderMoveHints(): readonly LocalFolderMoveHintV1[] {
    return this.data[KEY_LOCAL_FOLDER_MOVE_HINTS];
  }

  get localFileMoveHints(): readonly LocalFolderMoveHintV1[] {
    return this.data[KEY_LOCAL_FILE_MOVE_HINTS];
  }

  get localFolderDeleteHints(): readonly LocalFolderDeleteHintV1[] {
    return this.data[KEY_LOCAL_FOLDER_DELETE_HINTS];
  }

  /**
   * 片② 本机独有条目记录：哪一份本机改动留在了哪个副本里。片④ 据此出侧栏
   * 条目、片⑤ 联动忽略；本片只负责写入与损坏降级（损坏＝空清单，重新提醒）。
   */
  get localOnlyCopyEntries(): readonly LocalOnlyCopyEntryV1[] {
    return this.data[KEY_LOCAL_ONLY_COPIES].entries;
  }

  /**
   * Append/replace the copy records written by one one-way round. Idempotent on
   * (原路径, 副本路径), so a replay after a crash cannot duplicate a record.
   */
  async upsertLocalOnlyCopies(
    entries: readonly LocalOnlyCopyEntryV1[],
  ): Promise<void> {
    if (entries.length === 0) return;
    await this.commitPluginData((current) => ({
      ...current,
      [KEY_LOCAL_ONLY_COPIES]: entries.reduce(
        (family, entry) => upsertLocalOnlyCopyEntryV1(family, entry),
        current[KEY_LOCAL_ONLY_COPIES] ?? emptyLocalOnlyCopiesV1(),
      ),
    }));
  }

  /**
   * 片⑤ 忽略记忆：「留在本机，不再提醒」的本机清单。只影响侧栏条目与计数
   * （单一真源在插件侧的行投影里过滤），不参与任何同步判定。
   */
  get localOnlyIgnoreMemory(): LocalOnlyIgnoreMemoryV1 {
    return this.data[KEY_LOCAL_ONLY_IGNORE_MEMORY];
  }

  /** 记住"不再提醒"这一条（键＝行代表的上传目标路径）。 */
  async ignoreLocalOnlyPath(path: string): Promise<void> {
    await this.commitPluginData((current) => {
      const family = current[KEY_LOCAL_ONLY_IGNORE_MEMORY]
        ?? createEmptyLocalOnlyIgnoreMemory();
      const next = reduceLocalOnlyIgnoreMemory(family, {
        type: "ignore",
        path,
      });
      if (sameLocalOnlyIgnoreMemory(next, family)) return current;
      return { ...current, [KEY_LOCAL_ONLY_IGNORE_MEMORY]: next };
    });
  }

  /**
   * 保留空集合记忆：本机删文件夹后，服务器因没有条件集合删除而留下的空壳。
   * 只用于扫描抑制与删除结算，不参与身份、内容或同步方向判断。
   */
  get retainedEmptyCollections(): readonly RetainedEmptyCollectionV1[] {
    return this.data[KEY_RETAINED_EMPTY_COLLECTIONS].entries;
  }

  /** 记住一个刚结算的保留空壳（同一路径覆盖旧记录）。 */
  async recordRetainedEmptyCollection(
    path: string,
    eTag: string | null,
  ): Promise<void> {
    await this.commitPluginData((current) => {
      const family = current[KEY_RETAINED_EMPTY_COLLECTIONS]
        ?? createEmptyRetainedEmptyCollections();
      const next = normalizeRetainedEmptyCollections([
        ...family.entries.filter((entry) => entry.path !== path),
        { path, eTag, recordedAt: Date.now() },
      ]);
      return { ...current, [KEY_RETAINED_EMPTY_COLLECTIONS]: next };
    });
  }

  /** 本地重建/远端变化后清除一个保留空壳；不存在时零写入。 */
  async clearRetainedEmptyCollection(path: string): Promise<void> {
    await this.commitPluginData((current) => {
      const family = current[KEY_RETAINED_EMPTY_COLLECTIONS]
        ?? createEmptyRetainedEmptyCollections();
      if (!family.entries.some((entry) => entry.path === path)) return current;
      return {
        ...current,
        [KEY_RETAINED_EMPTY_COLLECTIONS]: normalizeRetainedEmptyCollections(
          family.entries.filter((entry) => entry.path !== path),
        ),
      };
    });
  }

  /** 扫描期批量失效（远端空壳消失、出现子项或版本变化）时一次写回。 */
  async replaceRetainedEmptyCollections(
    entries: readonly RetainedEmptyCollectionV1[],
  ): Promise<void> {
    await this.commitPluginData((current) => {
      const family = current[KEY_RETAINED_EMPTY_COLLECTIONS]
        ?? createEmptyRetainedEmptyCollections();
      const next = normalizeRetainedEmptyCollections(entries);
      if (JSON.stringify(next) === JSON.stringify(family)) return current;
      return { ...current, [KEY_RETAINED_EMPTY_COLLECTIONS]: next };
    });
  }

  /**
   * 路径身份文件夹改名拆解的跨轮续做记录。只在本机插件数据里，绑定当前同步
   * 作用域；读取方必须再用已提交 envelope 复核源锚点、目标集合与剩余文件。
   */
  get pendingPathIdentityFolderMoves(): readonly PendingPathIdentityFolderMoveV1[] {
    const entries = this.data[KEY_PENDING_PATH_IDENTITY_FOLDER_MOVES].entries;
    const scope = this.v2Envelope?.scope;
    return scope
      ? entries.filter((entry) => sameSyncScope(entry.scope, scope))
      : [];
  }

  /** 记下一个已开始执行拆解的文件夹改名；源路径不存在锚点时零写入。 */
  async recordPendingPathIdentityFolderMove(input: {
    sourcePath: string;
    targetPath: string;
    members?: readonly PathIdentityFolderMoveMemberV1[];
    observedAt?: number;
    notBefore?: number | null;
  }): Promise<boolean> {
    if (
      this.v2StateLoadBlock
      || !this.v2Envelope?.folderAnchors
      || !input.sourcePath
      || !input.targetPath
      || input.sourcePath === input.targetPath
    ) return false;
    const providedMembers = normalizePathIdentityFolderMoveMembers(
      input.members,
      input.sourcePath,
      input.targetPath,
    );
    if (providedMembers === null) return false;
    // `null` is the explicit "clear the wait" instruction; only a present,
    // non-null but invalid value refuses the write.
    const clearNotBefore = input.notBefore === null;
    const providedNotBefore = clearNotBefore
      ? null
      : normalizePathIdentityFolderMoveNotBefore(input.notBefore);
    if (providedNotBefore === null && !clearNotBefore) return false;
    const sourceKey = input.sourcePath.normalize("NFC");
    const anchored = Object.values(
      this.v2Envelope.folderAnchors.byAnchorId,
    ).some((anchor) => anchor.lastPath.normalize("NFC") === sourceKey);
    if (!anchored) return false;
    const scope = { ...this.v2Envelope.scope };
    const key = pendingPathIdentityFolderMoveKey(scope, input.sourcePath);
    await this.commitPluginData((current) => {
      const family = current[KEY_PENDING_PATH_IDENTITY_FOLDER_MOVES]
        ?? createEmptyPendingPathIdentityFolderMoves();
      // A continuation re-record without a snapshot must not erase the
      // original members; only the first accepted plan supplies them.
      const existing = family.entries.find((candidate) =>
        pendingPathIdentityFolderMoveKey(candidate.scope, candidate.sourcePath)
          === key);
      const members = providedMembers ?? existing?.members;
      // undefined keeps the existing wait; null explicitly clears it.
      const notBefore = providedNotBefore === undefined
        ? existing?.notBefore
        : providedNotBefore ?? undefined;
      const entry: PendingPathIdentityFolderMoveV1 = {
        version: 1,
        scope,
        sourcePath: input.sourcePath,
        targetPath: input.targetPath,
        observedAt: input.observedAt ?? Date.now(),
        ...(members ? { members } : {}),
        ...(notBefore !== undefined ? { notBefore } : {}),
      };
      const next = normalizePendingPathIdentityFolderMoves([
        ...family.entries.filter((candidate) =>
          pendingPathIdentityFolderMoveKey(candidate.scope, candidate.sourcePath)
            !== key),
        entry,
      ]);
      if (JSON.stringify(next) === JSON.stringify(family)) return current;
      return { ...current, [KEY_PENDING_PATH_IDENTITY_FOLDER_MOVES]: next };
    });
    // The source anchor existed before the write (checked above); an unchanged
    // record is a re-observation of a continuation, not a failure.
    return true;
  }

  /** 拆解收口（或放弃）后清除一个续做记录；不存在时零写入。 */
  async clearPendingPathIdentityFolderMove(sourcePath: string): Promise<void> {
    const scope = this.v2Envelope?.scope;
    if (!scope) return;
    const key = pendingPathIdentityFolderMoveKey(scope, sourcePath);
    await this.commitPluginData((current) => {
      const family = current[KEY_PENDING_PATH_IDENTITY_FOLDER_MOVES]
        ?? createEmptyPendingPathIdentityFolderMoves();
      const kept = family.entries.filter((entry) =>
        pendingPathIdentityFolderMoveKey(entry.scope, entry.sourcePath) !== key);
      if (kept.length === family.entries.length) return current;
      return {
        ...current,
        [KEY_PENDING_PATH_IDENTITY_FOLDER_MOVES]:
          normalizePendingPathIdentityFolderMoves(kept),
      };
    });
  }

  /**
   * 只保存最近一次 verified 身份账本的 path 投影，用于跨设备移动识别。
   * 不参与授权；执行器必须先用本地/远端观察复核才会转成 planner relocation。
   */
  get identityLedgerSnapshot(): IdentityLedgerSnapshotV1 | null {
    return this.data[KEY_IDENTITY_LEDGER_SNAPSHOT];
  }

  async replaceIdentityLedgerSnapshot(
    scope: SyncScope,
    entries: Record<string, string>,
  ): Promise<void> {
    await this.commitPluginData((current) => {
      const existing = current[KEY_IDENTITY_LEDGER_SNAPSHOT];
      const next = createIdentityLedgerSnapshot(scope, entries);
      if (
        existing
        && sameSyncScope(existing.scope, next.scope)
        && JSON.stringify(existing.entries) === JSON.stringify(next.entries)
      ) return current;
      return { ...current, [KEY_IDENTITY_LEDGER_SNAPSHOT]: next };
    });
  }

  /**
   * 「WebDAV 身份账本重建未确认」标记（W2b-2）。
   *
   * 只在启动引导真的重建了账本（远端缺失／损坏，uuid 全部换新）时写入；
   * 有一轮真的成功同步后清除。存在期间该 scope 的跨设备身份推断与自动删除
   * 保持关闭，也不需要任何新界面。
   */
  get webDavLedgerRebuildMarker(): WebDavLedgerRebuildMarkerV1 | null {
    return this.data[KEY_WEBDAV_LEDGER_REBUILD];
  }

  /** 写入（或清除）该标记；内容不变时零写入。 */
  async replaceWebDavLedgerRebuildMarker(
    marker: WebDavLedgerRebuildMarkerV1 | null,
  ): Promise<void> {
    await this.commitPluginData((current) => {
      const existing = current[KEY_WEBDAV_LEDGER_REBUILD];
      if (JSON.stringify(existing) === JSON.stringify(marker)) return current;
      return { ...current, [KEY_WEBDAV_LEDGER_REBUILD]: marker };
    });
  }

  /**
   * 件② 批量行「全部留在本机」：同一把键（行代表的上传目标路径）一次写入整批
   * 忽略，只落一次盘。语义与逐条完全相同——只影响提醒。
   */
  async ignoreLocalOnlyPaths(paths: readonly string[]): Promise<void> {
    if (paths.length === 0) return;
    await this.commitPluginData((current) => {
      const family = current[KEY_LOCAL_ONLY_IGNORE_MEMORY]
        ?? createEmptyLocalOnlyIgnoreMemory();
      const next = paths.reduce(
        (memory, path) =>
          reduceLocalOnlyIgnoreMemory(memory, { type: "ignore", path }),
        family,
      );
      if (sameLocalOnlyIgnoreMemory(next, family)) return current;
      return { ...current, [KEY_LOCAL_ONLY_IGNORE_MEMORY]: next };
    });
  }

  /**
   * 件③ 设置页反转入口「放回同步面板」：一次清空整份忽略记忆（现役 clear-ignore
   * 命令按当前清单批量施加）。只影响提醒：文件仍在原处、片② 记录照常维护。
   */
  async clearAllLocalOnlyIgnorePaths(): Promise<void> {
    await this.commitPluginData((current) => {
      const family = current[KEY_LOCAL_ONLY_IGNORE_MEMORY]
        ?? createEmptyLocalOnlyIgnoreMemory();
      const next = family.ignoredPaths.reduce(
        (memory, path) =>
          reduceLocalOnlyIgnoreMemory(memory, { type: "clear-ignore", path }),
        family,
      );
      if (sameLocalOnlyIgnoreMemory(next, family)) return current;
      return { ...current, [KEY_LOCAL_ONLY_IGNORE_MEMORY]: next };
    });
  }

  /**
   * 移除一条忽略（store 的移除 API）。逐条反悔界面未建（2026-10-23 用户
   * 拍板暂不补）；现役消费方＝设置页整体清空与关闭模式时的点名告知（片⑥）。
   */
  async clearLocalOnlyIgnorePath(path: string): Promise<void> {
    await this.commitPluginData((current) => {
      const family = current[KEY_LOCAL_ONLY_IGNORE_MEMORY]
        ?? createEmptyLocalOnlyIgnoreMemory();
      const next = reduceLocalOnlyIgnoreMemory(family, {
        type: "clear-ignore",
        path,
      });
      if (sameLocalOnlyIgnoreMemory(next, family)) return current;
      return { ...current, [KEY_LOCAL_ONLY_IGNORE_MEMORY]: next };
    });
  }

  /** 片④ 新建类条目：本机独有、云端没有的文件。 */
  get localOnlyCreatedEntries(): readonly LocalOnlyCreatedEntryV1[] {
    return this.data[KEY_LOCAL_ONLY_COPIES].created;
  }

  /**
   * 片④ 每轮核对（单向模式）：把"哪些路径还是本机独有"这一事实写回同一个记录
   * 族——改动类只在副本仍本机独有时保留，新建类＝本机独有路径里不属于任何副本
   * 的那些。读侧（侧栏与桌面状态栏）因此只需读这一份记录，不重新扫描。
   */
  async reconcileLocalOnlyEntries(
    localOnlyPaths: ReadonlySet<string>,
    now = Date.now(),
  ): Promise<void> {
    await this.commitPluginData((current) => {
      const family = current[KEY_LOCAL_ONLY_COPIES] ?? emptyLocalOnlyCopiesV1();
      const next = reconcileLocalOnlyEntriesV1(family, {
        localOnlyPaths,
        now,
      });
      if (
        sameLocalOnlyFamilyV1(next, family)
      ) return current;
      return { ...current, [KEY_LOCAL_ONLY_COPIES]: next };
    });
  }

  /** 上传成功或路径作废：把对应条目退场（记录随条目一起消失）。 */
  async retireLocalOnlyEntries(input: {
    paths?: readonly string[];
    copyPaths?: readonly string[];
  }): Promise<void> {
    await this.commitPluginData((current) => {
      const family = current[KEY_LOCAL_ONLY_COPIES] ?? emptyLocalOnlyCopiesV1();
      const next = retireLocalOnlyEntriesV1(family, input);
      if (sameLocalOnlyFamilyV1(next, family)) return current;
      return { ...current, [KEY_LOCAL_ONLY_COPIES]: next };
    });
  }

  /**
   * Render-time, read-only: which exit kind one scope-crossing pending row
   * can act on right now, or null when the row carries no covering move hint
   * (drift and settings forms). Shares the covering-hint rule with the
   * action-time resolution snapshot so the rendered buttons never promise an
   * action the row cannot take.
   */
  getScopeCrossingExitKind(path: string): "folder" | "file" | null {
    const envelope = this.peekCommittedV2Envelope();
    if (!envelope) return null;
    return findScopeCrossingCoveringHintV1(path, {
      envelope,
      folderMoveHints: this.data[KEY_LOCAL_FOLDER_MOVE_HINTS],
      fileMoveHints: this.data[KEY_LOCAL_FILE_MOVE_HINTS],
    })?.kind ?? null;
  }

  /**
   * Retain a TFolder rename as device-local identity evidence. The event is
   * accepted only when its source path is already bound to one committed V2
   * folder ID. The planner still has to prove complete local/remote facts.
   */
  async recordLocalFolderMoveHint(
    fromPath: string,
    toPath: string,
    observedAt = Date.now(),
  ): Promise<boolean> {
    const envelope = this.v2Envelope;
    if (
      this.v2StateLoadBlock
      || !envelope?.folderAnchors
      || !isVaultRelativeMutationPath(fromPath)
      || !isVaultRelativeMutationPath(toPath)
      || normalizeFolderIdentityPath(fromPath) === normalizeFolderIdentityPath(toPath)
    ) return false;

    return this.hintCommitBatcher.queue((current) => {
      const directAnchor = this.folderAnchorLookup.at(envelope, fromPath);
      const chained = directAnchor
        ? undefined
        : current[KEY_LOCAL_FOLDER_MOVE_HINTS].find(
          (hint) => sameSyncScope(hint.scope, envelope.scope)
            && hint.toPath.normalize("NFC") === fromPath.normalize("NFC"),
        );
      const remoteId = directAnchor?.remoteId ?? chained?.remoteId;
      if (!remoteId) return { next: current, result: false };
      const originalFrom = chained?.fromPath ?? fromPath;
      const retained = current[KEY_LOCAL_FOLDER_MOVE_HINTS].filter(
        (hint) => hint.remoteId !== remoteId,
      );
      if (normalizeFolderIdentityPath(originalFrom) === normalizeFolderIdentityPath(toPath)) {
        return retained.length === current[KEY_LOCAL_FOLDER_MOVE_HINTS].length
          ? { next: current, result: true }
          : { next: { ...current, [KEY_LOCAL_FOLDER_MOVE_HINTS]: retained }, result: true };
      }
      const next: LocalFolderMoveHintV1 = {
        version: 1,
        scope: { ...envelope.scope },
        remoteId,
        fromPath: originalFrom,
        toPath,
        observedAt,
      };
      return {
        next: {
          ...current,
          [KEY_LOCAL_FOLDER_MOVE_HINTS]: insertHintSortedByRemoteId(retained, next),
        },
        result: true,
      };
    });
  }

  /**
   * Retain a TFolder delete as device-local deletion-gesture evidence
   * (P1). Mirrors {@link recordLocalFolderMoveHint}: the evidence binds the
   * committed folder ID to the deleted path and never authorizes a mutation
   * alone — the planner consumes it only while that anchor is still active,
   * the local scan confirms the folder is gone and the cloud copy still sits
   * at the anchor path. An unanchored folder delete records nothing and falls
   * back to the ordinary scan reconciliation.
   */
  async recordLocalFolderDeleteHint(
    path: string,
    observedAt = Date.now(),
  ): Promise<boolean> {
    const envelope = this.v2Envelope;
    if (
      this.v2StateLoadBlock
      || !envelope?.folderAnchors
      || !isVaultRelativeMutationPath(path)
    ) return false;

    return this.hintCommitBatcher.queue((current) => {
      const anchor = this.folderAnchorLookup.at(envelope, path);
      if (!anchor?.remoteId) return { next: current, result: false };
      const retained = current[KEY_LOCAL_FOLDER_DELETE_HINTS].filter(
        (hint) => hint.remoteId !== anchor.remoteId,
      );
      const next: LocalFolderDeleteHintV1 = {
        version: 1,
        scope: { ...envelope.scope },
        remoteId: anchor.remoteId,
        path,
        observedAt,
      };
      return {
        next: {
          ...current,
          [KEY_LOCAL_FOLDER_DELETE_HINTS]: insertHintSortedByRemoteId(retained, next),
        },
        result: true,
      };
    });
  }

  /**
   * Retain a TFile rename as device-local identity evidence, mirroring
   * {@link recordLocalFolderMoveHint}. Slice-2: a file whose destination lies
   * out of the sync scope would otherwise be silently deleted from the cloud
   * (local disappearance == deletion at the scan layer). The hint keeps the
   * old path's remote copy safe until the user chooses undo or confirm-exit.
   * The event is accepted only when its source path is already bound to one
   * committed V2 file identity.
   */
  async recordLocalFileMoveHint(
    fromPath: string,
    toPath: string,
    observedAt = Date.now(),
  ): Promise<boolean> {
    const envelope = this.v2Envelope;
    if (
      this.v2StateLoadBlock
      || !envelope?.anchors
      || !isVaultRelativeMutationPath(fromPath)
      || !isVaultRelativeMutationPath(toPath)
      || normalizeFolderIdentityPath(fromPath)
        === normalizeFolderIdentityPath(toPath)
    ) return false;

    return this.hintCommitBatcher.queue((current) => {
      const directAnchor = this.fileAnchorLookup.at(envelope, fromPath);
      const chained = directAnchor
        ? undefined
        : current[KEY_LOCAL_FILE_MOVE_HINTS].find(
          (hint) => sameSyncScope(hint.scope, envelope.scope)
            && hint.toPath.normalize("NFC") === fromPath.normalize("NFC"),
        );
      const remoteId = directAnchor?.remoteId ?? chained?.remoteId;
      if (!remoteId) return { next: current, result: false };
      const originalFrom = chained?.fromPath ?? fromPath;

      const retained = current[KEY_LOCAL_FILE_MOVE_HINTS].filter(
        (hint) => hint.remoteId !== remoteId,
      );
      if (normalizeFolderIdentityPath(originalFrom) === normalizeFolderIdentityPath(toPath)) {
        return retained.length === current[KEY_LOCAL_FILE_MOVE_HINTS].length
          ? { next: current, result: true }
          : { next: { ...current, [KEY_LOCAL_FILE_MOVE_HINTS]: retained }, result: true };
      }
      const next: LocalFolderMoveHintV1 = {
        version: 1,
        scope: { ...envelope.scope },
        remoteId,
        fromPath: originalFrom,
        toPath,
        observedAt,
      };
      return {
        next: {
          ...current,
          [KEY_LOCAL_FILE_MOVE_HINTS]: insertHintSortedByRemoteId(retained, next),
        },
        result: true,
      };
    });
  }

  /**
   * Retire device-local move evidence (folder and file hint lists) and
   * deletion-gesture evidence by bound remote ids. Idempotent; used by
   * reviewed scope-crossing exits and by scope-narrowing consumers that
   * already retire folder hints.
   */
  async retireLocalMoveHintsByRemoteIds(remoteIds: Iterable<string>): Promise<void> {
    const retired = new Set(remoteIds);
    if (retired.size === 0) return;
    await this.commitPluginData((current) => {
      const folderRetained = current[KEY_LOCAL_FOLDER_MOVE_HINTS].filter(
        (hint) => !retired.has(hint.remoteId),
      );
      const fileRetained = current[KEY_LOCAL_FILE_MOVE_HINTS].filter(
        (hint) => !retired.has(hint.remoteId),
      );
      const deleteRetained = current[KEY_LOCAL_FOLDER_DELETE_HINTS].filter(
        (hint) => !retired.has(hint.remoteId),
      );
      if (
        folderRetained.length === current[KEY_LOCAL_FOLDER_MOVE_HINTS].length
        && fileRetained.length === current[KEY_LOCAL_FILE_MOVE_HINTS].length
        && deleteRetained.length === current[KEY_LOCAL_FOLDER_DELETE_HINTS].length
      ) return current;
      return {
        ...current,
        [KEY_LOCAL_FOLDER_MOVE_HINTS]: folderRetained,
        [KEY_LOCAL_FILE_MOVE_HINTS]: fileRetained,
        [KEY_LOCAL_FOLDER_DELETE_HINTS]: deleteRetained,
      };
    });
  }

  get hasMutationLedgerCorruption(): boolean {
    return this.mutationLedgerCorrupt;
  }

  get hasMutationRecoveryQuarantineCorruption(): boolean {
    return this.mutationRecoveryQuarantineCorrupt;
  }

  /**
   * Atomically retire one receipted upload that is proven absent from both
   * sides while retaining its complete recovery evidence under V2 authority.
   *
   * This is not a checkpoint: no external mutation is claimed and the V2
   * envelope is intentionally unchanged. PluginData publication moves the
   * exact record from the active ledger into the append-only quarantine in one
   * durable write, so a failed save leaves the ledger blocking as before.
   */
  async quarantineUnreachableUploadReceipt(input: {
    record: MutationLedgerEntryV1;
    remoteId: string;
    localMissing: true;
    graphItemMissing: true;
    now?: number;
  }): Promise<MutationRecoveryQuarantineEntryV2> {
    const pathView = this.getV2PathView();
    if (
      this.v2StateLoadBlock
      || !this.v2Envelope
      || !pathView
      || !this.v2Store
      || this.legacyStateAllowed
    ) {
      throw new Error("V2 mutation quarantine requires active V2 authority");
    }
    if (
      this.mutationLedgerCorrupt
      || this.mutationRecoveryQuarantineCorrupt
    ) {
      throw new Error("V2 mutation quarantine state is corrupt");
    }
    const { record } = input;
    const recordIndex = findUniqueMutationLedgerRecordIndex(
      this.data[KEY_MUTATION_LEDGER],
      record.intent.operationId,
    );
    const durableRecord = recordIndex < 0
      ? undefined
      : this.data[KEY_MUTATION_LEDGER][recordIndex];
    const preparedDurableRecord = durableRecord
      ? this.prepareMutationRecoveryRecord(
          durableRecord,
          this.v2Envelope.scope,
        )
      : null;
    if (
      !durableRecord
      || !preparedDurableRecord
      || JSON.stringify(preparedDurableRecord) !== JSON.stringify(record)
      || record.intent.action !== "upload"
      || !record.receipt
      || !isOrdinaryFileRecoveryRecord(record, this.v2Envelope.scope)
      || !sameSyncScope(record.intent.scope, this.v2Envelope.scope)
      || this.v2Envelope.remoteIndex.complete !== true
    ) {
      throw new Error("Only a bound receipted V2 upload may be quarantined");
    }
    const upserts = record.receipt.checkpoint.remoteUpserts.filter(
      (entry) =>
        entry.path === record.intent.path
        && entry.driveId === input.remoteId,
    );
    if (upserts.length !== 1) {
      throw new Error("V2 mutation quarantine remote identity is ambiguous");
    }
    if (
      pathView.remoteEntries.some(
        (entry) =>
          entry.path === record.intent.path
          || entry.driveId === input.remoteId,
      )
    ) {
      throw new Error("V2 mutation quarantine remote identity is still present");
    }

    const entry: MutationRecoveryQuarantineEntryV2 = {
      version: 2,
      kind: "mutation-recovery-quarantine",
      operationId: record.intent.operationId,
      reason: "receipted-upload-version-unreachable",
      quarantinedAt: input.now ?? Date.now(),
      scope: { ...this.v2Envelope.scope },
      sourceCommitSeq: this.v2Envelope.meta.commitSeq,
      remoteId: input.remoteId,
      evidence: {
        localMissing: input.localMissing,
        completeRemoteIndex: true,
        remotePathMissing: true,
        remoteIdMissing: true,
        graphItemMissing: input.graphItemMissing,
      },
      record: structuredClone(durableRecord),
    };
    await this.commitPluginData((current) => {
      const activeIndex = findUniqueMutationLedgerRecordIndex(
        current[KEY_MUTATION_LEDGER],
        record.intent.operationId,
      );
      const active = activeIndex < 0
        ? undefined
        : current[KEY_MUTATION_LEDGER][activeIndex];
      const existing = current[KEY_V2_RECOVERY_QUARANTINE].find(
        (candidate) => candidate.operationId === record.intent.operationId,
      );
      if (!active) {
        if (
          existing
          && JSON.stringify(existing.record) === JSON.stringify(durableRecord)
        ) return current;
        throw new Error(
          `Mutation intent missing for quarantine: ${record.intent.operationId}`,
        );
      }
      if (JSON.stringify(active) !== JSON.stringify(durableRecord)) {
        throw new Error(
          `Mutation changed before quarantine: ${record.intent.operationId}`,
        );
      }
      if (existing) {
        throw new Error(
          `Mutation quarantine already exists: ${record.intent.operationId}`,
        );
      }
      return {
        ...current,
        [KEY_MUTATION_LEDGER]: current[KEY_MUTATION_LEDGER].filter(
          (_candidate, index) => index !== activeIndex,
        ),
        [KEY_V2_RECOVERY_QUARANTINE]: [
          ...current[KEY_V2_RECOVERY_QUARANTINE],
          entry,
        ],
      };
    });
    return structuredClone(
      this.data[KEY_V2_RECOVERY_QUARANTINE].find(
        (candidate) => candidate.operationId === record.intent.operationId,
      ) ?? entry,
    );
  }

  /** User-authorized forced reset (last-resort escape; DECISIONS 2026-08-29).
   *  Ledger-independent preconditions run before evidence is cleared; a failed
   *  reset restores the evidence without writing an audit. */
  async forceReset(): Promise<MutationForceResetAuditV1> {
    const audit: MutationForceResetAuditV1 = {
      at: Date.now(),
      ledgerCount: this.mutationLedger.length,
      quarantineCount: this.mutationRecoveryQuarantine.length,
      corrupt:
        this.mutationLedgerCorrupt
        || this.mutationRecoveryQuarantineCorrupt,
    };
    // A pending local recovery journal blocks reset independently of the ledger.
    if (await this.hasPendingLocalRecovery(this.bookPaths())) {
      throw new ConservativeResetBlockedError(
        "Cannot reset while a local file recovery journal is pending",
      );
    }
    const evidence = structuredClone({
      publicLedger: this.data[KEY_PUBLIC_MUTATION_LEDGER],
      ledger: this.data[KEY_MUTATION_LEDGER],
      quarantine: this.data[KEY_V2_RECOVERY_QUARANTINE],
      ledgerCorrupt: this.mutationLedgerCorrupt,
      quarantineCorrupt: this.mutationRecoveryQuarantineCorrupt,
    });
    await this.commitPluginData((current) => ({
      ...current,
      // Both ledger slots are terminated: legacy evidence lives in the public
      // key and the reset guard reads whichever slot `mutationLedger` selects.
      [KEY_PUBLIC_MUTATION_LEDGER]: [],
      [KEY_MUTATION_LEDGER]: [],
      [KEY_V2_RECOVERY_QUARANTINE]: [],
    }));
    this.mutationLedgerCorrupt = false;
    this.mutationRecoveryQuarantineCorrupt = false;
    try {
      await this.reset();
    } catch (error) {
      await this.commitPluginData((current) => ({
        ...current,
        [KEY_PUBLIC_MUTATION_LEDGER]: evidence.publicLedger,
        [KEY_MUTATION_LEDGER]: evidence.ledger,
        [KEY_V2_RECOVERY_QUARANTINE]: evidence.quarantine,
      })).catch(() => undefined);
      this.mutationLedgerCorrupt = evidence.ledgerCorrupt;
      this.mutationRecoveryQuarantineCorrupt = evidence.quarantineCorrupt;
      throw error;
    }
    await this.commitPluginData((current) => ({
      ...current,
      [KEY_FORCE_RESET_AUDIT]: audit,
    }));
    return audit;
  }

  /** Last user-authorized forced-reset audit, if any. */
  get forceResetAudit(): MutationForceResetAuditV1 | null {
    const value = this.data[KEY_FORCE_RESET_AUDIT];
    return value && typeof value === "object"
      && typeof (value as { at?: unknown }).at === "number"
      && typeof (value as { ledgerCount?: unknown }).ledgerCount === "number"
      && typeof (value as { quarantineCount?: unknown }).quarantineCount
        === "number"
      && typeof (value as { corrupt?: unknown }).corrupt === "boolean"
      ? {
          at: (value as { at: number }).at,
          ledgerCount: (value as { ledgerCount: number }).ledgerCount,
          quarantineCount:
            (value as { quarantineCount: number }).quarantineCount,
          corrupt: (value as { corrupt: boolean }).corrupt,
        }
      : null;
  }

  /**
   * Best-effort item-level remote change history from the persisted commit
   * delta chain (diagnostic/confirmation evidence, never runtime authority).
   * The chain is append-only today; callers must bound results with `limit`.
   */
  async remoteNodeHistory(
    driveId: string,
    limit?: number,
  ): Promise<Array<{
    commitSeq: number;
    updatedAt: number;
    kind: "upsert" | "delete";
    node: RemoteNodeV2 | null;
  }>> {
    const paths = this.bookPaths();
    const store = this.createV2IndexedDbRecoveryStore(paths);
    return store.remoteNodeHistory(driveId, limit ?? 64);
  }

  async beginMutationIntent(intent: MutationIntent): Promise<void> {
    if (this.v2StateLoadBlock || !this.v2Envelope || this.legacyStateAllowed) {
      throw new Error("Mutation intent requires active V2 authority");
    }
    if (this.mutationLedgerCorrupt) throw new Error("Mutation recovery ledger is corrupt");
    await this.commitPluginData((current) => {
      if (current[KEY_MUTATION_LEDGER].some((entry) => entry.intent.operationId === intent.operationId)) {
        throw new Error(`Duplicate mutation operation: ${intent.operationId}`);
      }
      if (current[KEY_MUTATION_LEDGER].some((entry) => entry.intent.path === intent.path)) {
        throw new Error(`Mutation already pending for path: ${intent.path}`);
      }
      return {
        ...current,
        [KEY_MUTATION_LEDGER]: [
          ...current[KEY_MUTATION_LEDGER],
          { intent, receipt: null },
        ],
      };
    });
  }

  /**
   * Persist one cleanup wave's intents in a single device-local write.
   *
   * Admission is identical to `beginMutationIntent` (no duplicate operation,
   * no already-pending path); the whole wave is validated before the one
   * write, so a rejected wave leaves the durable ledger untouched. Batching
   * exists only to remove the per-file whole-`data.json` rewrite from bulk
   * deletes — the durability contract is unchanged: every intent of the wave
   * is durable before the wave's first mutation starts.
   */
  async beginMutationIntents(intents: readonly MutationIntent[]): Promise<void> {
    if (intents.length === 0) return;
    if (this.v2StateLoadBlock || !this.v2Envelope || this.legacyStateAllowed) {
      throw new Error("Mutation intent requires active V2 authority");
    }
    if (this.mutationLedgerCorrupt) throw new Error("Mutation recovery ledger is corrupt");
    const operationIds = new Set<string>();
    const paths = new Set<string>();
    for (const intent of intents) {
      if (operationIds.has(intent.operationId)) {
        throw new Error(`Duplicate mutation operation: ${intent.operationId}`);
      }
      if (paths.has(intent.path)) {
        throw new Error(`Mutation already pending for path: ${intent.path}`);
      }
      operationIds.add(intent.operationId);
      paths.add(intent.path);
    }
    await this.commitPluginData((current) => {
      const ledger = current[KEY_MUTATION_LEDGER];
      for (const intent of intents) {
        if (ledger.some((entry) => entry.intent.operationId === intent.operationId)) {
          throw new Error(`Duplicate mutation operation: ${intent.operationId}`);
        }
        if (ledger.some((entry) => entry.intent.path === intent.path)) {
          throw new Error(`Mutation already pending for path: ${intent.path}`);
        }
      }
      return {
        ...current,
        [KEY_MUTATION_LEDGER]: [
          ...ledger,
          ...intents.map((intent) => ({ intent, receipt: null })),
        ],
      };
    });
  }

  /**
   * Persist one whole-plugin choice before any member mutation. The exact
   * predecessor ledger and ordinary conflict decisions remain in place until
   * the bundle reaches its final checkpoint.
   */
  async beginCommunityPluginBundleSettlement(
    expectedRecords: readonly Readonly<MutationLedgerEntryV1>[],
    expectedConflicts: readonly Readonly<SyncPlanItem>[],
    entry: Readonly<MutationLedgerEntryV1>,
  ): Promise<boolean> {
    if (this.v2StateLoadBlock || !this.v2Envelope || this.legacyStateAllowed) {
      throw new Error("Plugin bundle settlement requires active V2 authority");
    }
    if (
      this.mutationLedgerCorrupt
      || this.data[KEY_PUBLIC_MUTATION_LEDGER].length > 0
      || !isCommunityPluginBundleSettlementEntry(entry)
      || !sameSyncScope(entry.intent.scope, this.v2Envelope.scope)
    ) {
      throw new Error("Plugin bundle settlement evidence is invalid");
    }
    const settlement = entry.manualResolution;
    const expectedOperationIds = expectedRecords
      .map((record) => record.intent.operationId)
      .sort((left, right) => left.localeCompare(right));
    const allowedPredecessorPaths = new Set([
      `${settlement.pluginRoot}/main.js`,
      `${settlement.pluginRoot}/manifest.json`,
      `${settlement.pluginRoot}/styles.css`,
    ]);
    if (
      JSON.stringify(expectedOperationIds)
        !== JSON.stringify(settlement.predecessorOperationIds)
      || expectedRecords.some((record) =>
        record.intent.version !== 1
        || record.intent.action !== "upload"
        || record.intent.stateEffect !== undefined
        || record.intent.sourcePath !== undefined
        || record.receipt !== null
        || record.manualResolution !== undefined
        || !sameSyncScope(record.intent.scope, settlement.intent.scope)
        || !allowedPredecessorPaths.has(record.intent.path))
      || expectedConflicts.length !== settlement.conflictDecisions.length
    ) {
      throw new Error("Plugin bundle settlement evidence is invalid");
    }
    let persisted = false;
    await this.commitPluginData((current) => {
      const existing = current[KEY_MUTATION_LEDGER].find(
        (candidate) =>
          candidate.intent.operationId === entry.intent.operationId,
      );
      const currentPredecessors = settlement.predecessorOperationIds.map(
        (operationId) => current[KEY_MUTATION_LEDGER].find(
          (candidate) => candidate.intent.operationId === operationId,
        ),
      );
      const unexpectedBundleRecord = current[KEY_MUTATION_LEDGER].find(
        (candidate) =>
          candidate !== existing
          && candidate.manualResolution?.version === 2
          && candidate.manualResolution.kind === "community-plugin-bundle-settlement"
          && candidate.manualResolution.pluginRoot === settlement.pluginRoot,
      );
      if (
        currentPredecessors.some((record) => !record)
        || !sameMutationLedger(
          currentPredecessors as MutationLedgerEntryV1[],
          expectedOperationIds.map((operationId) => expectedRecords.find(
            (record) => record.intent.operationId === operationId,
          )!),
        )
        || unexpectedBundleRecord
        || (existing && JSON.stringify(existing) !== JSON.stringify(entry))
      ) {
        throw new Error("Plugin bundle settlement predecessors changed");
      }
      for (const expected of expectedConflicts) {
        const active = current[KEY_PENDING_CONFLICTS].find(
          (candidate) => candidate.path === expected.path,
        );
        const bound = settlement.conflictDecisions.find(
          (candidate) => candidate.path === expected.path,
        );
        if (
          !active
          || !bound
          || JSON.stringify(active) !== JSON.stringify(expected)
          || JSON.stringify(bound.decisionToken)
            !== JSON.stringify(expected.decisionToken)
        ) {
          throw new Error("Plugin bundle settlement conflicts changed");
        }
      }
      persisted = true;
      if (existing) return current;
      return {
        ...current,
        [KEY_MUTATION_LEDGER]: [
          ...current[KEY_MUTATION_LEDGER],
          structuredClone(entry),
        ],
      };
    });
    return persisted;
  }

  /** Persist verified bundle-member receipts without losing earlier progress. */
  async recordCommunityPluginBundleSettlementReceipts(
    expectedEntry: Readonly<MutationLedgerEntryV1>,
    receipts: readonly Readonly<MutationReceiptV1>[],
  ): Promise<boolean> {
    if (this.v2StateLoadBlock || !this.v2Envelope || this.legacyStateAllowed) {
      throw new Error("Plugin bundle receipts require active V2 authority");
    }
    if (
      this.mutationLedgerCorrupt
      || !isCommunityPluginBundleSettlementEntry(expectedEntry)
    ) {
      throw new Error("Plugin bundle receipt evidence is invalid");
    }
    const settlement = expectedEntry.manualResolution;
    const receiptByOperationId = new Map(
      receipts.map((receipt) => [receipt.operationId, receipt]),
    );
    if (
      receipts.length === 0
      || receiptByOperationId.size !== receipts.length
      || receipts.some((receipt) => !settlement.members.some(
        (member) => member.intent.operationId === receipt.operationId,
      ))
      || receipts.some((receipt) => {
        const member = settlement.members.find(
          (candidate) => candidate.intent.operationId === receipt.operationId,
        );
        return Boolean(member?.receipt
          && JSON.stringify(member.receipt) !== JSON.stringify(receipt));
      })
    ) throw new Error("Plugin bundle receipts are invalid");
    const nextEntry: MutationLedgerEntryV1 = {
      ...expectedEntry,
      manualResolution: {
        ...settlement,
        members: settlement.members.map((member) => ({
          ...member,
          receipt: receiptByOperationId.has(member.intent.operationId)
            ? structuredClone(receiptByOperationId.get(member.intent.operationId)!)
            : member.receipt,
        })),
      },
    };
    if (!isCommunityPluginBundleSettlementEntry(nextEntry)) {
      throw new Error("Plugin bundle receipts are invalid");
    }
    let persisted = false;
    await this.commitPluginData((current) => {
      const index = current[KEY_MUTATION_LEDGER].findIndex(
        (candidate) =>
          candidate.intent.operationId === expectedEntry.intent.operationId,
      );
      if (index < 0) throw new Error("Plugin bundle settlement is missing");
      const active = current[KEY_MUTATION_LEDGER][index];
      if (JSON.stringify(active) === JSON.stringify(nextEntry)) {
        persisted = true;
        return current;
      }
      if (JSON.stringify(active) !== JSON.stringify(expectedEntry)) {
        throw new Error("Plugin bundle settlement changed before receipt");
      }
      const entries = [...current[KEY_MUTATION_LEDGER]];
      entries[index] = nextEntry;
      persisted = true;
      return { ...current, [KEY_MUTATION_LEDGER]: entries };
    });
    return persisted;
  }

  /**
   * Publish all reviewed member checkpoints as one V2 revision, then retire
   * the coordinator, its exact predecessors, and its exact conflicts.
   */
  async commitCommunityPluginBundleSettlementCheckpoint(
    expectedEntry: Readonly<MutationLedgerEntryV1>,
  ): Promise<void> {
    if (this.v2StateLoadBlock || !this.v2Envelope || this.legacyStateAllowed) {
      throw new Error("Plugin bundle checkpoint requires active V2 authority");
    }
    if (
      this.mutationLedgerCorrupt
      || !isCommunityPluginBundleSettlementEntry(expectedEntry)
      || !sameSyncScope(expectedEntry.intent.scope, this.v2Envelope.scope)
    ) {
      throw new Error("Plugin bundle checkpoint evidence is invalid");
    }
    const settlement = expectedEntry.manualResolution;
    if (settlement.members.some((member) => !member.receipt)) {
      throw new Error("Plugin bundle receipts are incomplete");
    }
    const assertCurrentEvidence = (
      current: Readonly<PluginData>,
    ): void => {
      const activeIndex = findUniqueMutationLedgerRecordIndex(
        current[KEY_MUTATION_LEDGER],
        expectedEntry.intent.operationId,
      );
      const active = activeIndex < 0
        ? undefined
        : current[KEY_MUTATION_LEDGER][activeIndex];
      if (JSON.stringify(active) !== JSON.stringify(expectedEntry)) {
        throw new Error("Plugin bundle settlement changed before checkpoint");
      }
      for (const operationId of settlement.predecessorOperationIds) {
        const predecessorIndex = findUniqueMutationLedgerRecordIndex(
          current[KEY_MUTATION_LEDGER],
          operationId,
        );
        const predecessor = predecessorIndex < 0
          ? undefined
          : current[KEY_MUTATION_LEDGER][predecessorIndex];
        if (
          !predecessor
          || predecessor.receipt !== null
          || predecessor.manualResolution !== undefined
        ) {
          throw new Error("Plugin bundle predecessor changed before checkpoint");
        }
      }
      for (const conflict of settlement.conflictDecisions) {
        const activeConflict = current[KEY_PENDING_CONFLICTS].find(
          (candidate) => candidate.path === conflict.path,
        );
        if (
          !activeConflict?.decisionToken
          || JSON.stringify(activeConflict.decisionToken)
            !== JSON.stringify(conflict.decisionToken)
        ) {
          throw new Error("Plugin bundle conflict changed before checkpoint");
        }
      }
    };
    assertCurrentEvidence(this.data);
    const records = settlement.members.map((member) => ({
      intent: member.intent,
      receipt: member.receipt!,
    }));
    for (const record of records) {
      assertRemoteUpsertsHaveParentIdentity(record.receipt.checkpoint.remoteUpserts);
    }
    const baseUpserts = records.flatMap(
      (record) => record.receipt.checkpoint.baseUpserts,
    );
    const ancestorHashes = await this.publishPendingV2Ancestors(baseUpserts);
    await this.commitV2State((current) => {
      let reduced = current;
      let changed = false;
      let committedAt = current.meta.committedAt;
      for (const record of records) {
        const before = reduced;
        let next = reduceFileStateEnvelopeV2(before, record);
        if (Object.keys(ancestorHashes).length > 0) {
          next = attachBaseAncestorHashesV2(
            before,
            next,
            record.receipt.checkpoint.baseUpserts,
            ancestorHashes,
          );
        }
        if (next !== before) changed = true;
        reduced = next;
        committedAt = Math.max(committedAt, record.receipt.completedAt);
      }
      if (!changed) return current;
      const candidate: SyncStateEnvelopeV2 = {
        ...reduced,
        meta: {
          ...reduced.meta,
          commitSeq: current.meta.commitSeq + 1,
          committedAt,
        },
      };
      validateEnvelope(candidate);
      return candidate;
    });
    this.clearPendingV2AncestorContent(baseUpserts);
    const retiredOperationIds = new Set([
      expectedEntry.intent.operationId,
      ...settlement.predecessorOperationIds,
    ]);
    const retiredConflictPaths = new Set(
      settlement.conflictDecisions.map((conflict) => conflict.path),
    );
    await this.commitPluginData((current) => {
      assertCurrentEvidence(current);
      const retiredIndexes = new Set([...retiredOperationIds].map(
        (operationId) => findUniqueMutationLedgerRecordIndex(
          current[KEY_MUTATION_LEDGER],
          operationId,
        ),
      ));
      return {
        ...current,
        [KEY_MUTATION_LEDGER]: current[KEY_MUTATION_LEDGER].filter(
          (_candidate, index) => !retiredIndexes.has(index),
        ),
        [KEY_PENDING_CONFLICTS]: current[KEY_PENDING_CONFLICTS].filter(
          (conflict) => !retiredConflictPaths.has(conflict.path),
        ),
      };
    });
  }

  /**
   * Attach one current-facts-bound user decision without replacing the
   * original recovery evidence. Older compatible builds ignore the optional
   * child and therefore continue to fail closed on the outer record.
   */
  async attachManualMutationResolution(
    expectedRecord: Readonly<MutationLedgerEntryV1>,
    resolution: Readonly<ManualMutationResolutionV1 | FileConsolidationSettlementV2>,
  ): Promise<boolean> {
    if (this.v2StateLoadBlock || !this.v2Envelope || this.legacyStateAllowed) {
      throw new Error("Manual mutation resolution requires active V2 authority");
    }
    const v1Resolution = "kind" in resolution ? null : resolution;
    const valid = v1Resolution
      ? isManualMutationResolution(
        v1Resolution,
        expectedRecord.intent,
        expectedRecord.receipt,
      )
      : isFileConsolidationSettlementV2(
        resolution,
        expectedRecord.intent,
        expectedRecord.receipt,
      );
    if (
      this.mutationLedgerCorrupt
      || !valid
      || !sameSyncScope(expectedRecord.intent.scope, this.v2Envelope.scope)
      || (v1Resolution
        && v1Resolution.intent.operationId === expectedRecord.intent.operationId)
    ) {
      throw new Error("Manual mutation resolution evidence is invalid");
    }
    if (v1Resolution?.recoveryEvidence) {
      const collision = inspectReceiptedRenameAnchorCollisionV2(
        this.v2Envelope,
        expectedRecord,
      );
      if (
        !collision
        || JSON.stringify(collision.evidence) !== JSON.stringify(v1Resolution.recoveryEvidence)
      ) {
        throw new Error("Manual mutation resolution evidence is invalid");
      }
    }
    let attached = false;
    await this.commitPluginData((current) => {
      const index = findUniqueMutationLedgerRecordIndex(
        current[KEY_MUTATION_LEDGER],
        expectedRecord.intent.operationId,
      );
      if (index < 0) return current;
      const active = current[KEY_MUTATION_LEDGER][index];
      if (
        active.manualResolution
        || JSON.stringify(active) !== JSON.stringify(expectedRecord)
      ) return current;
      const entries = [...current[KEY_MUTATION_LEDGER]];
      entries[index] = {
        ...active,
        manualResolution: structuredClone(resolution),
      };
      attached = true;
      return { ...current, [KEY_MUTATION_LEDGER]: entries };
    });
    return attached;
  }

  /**
   * Replace one stale reviewed continuation with a fresh current-facts-bound
   * decision. The whole record, including its previous manual resolution, must
   * still be byte-identical to the reviewed expectation; otherwise the ledger
   * is left untouched. Whole-bundle settlements (version 2) are not accepted
   * here — they keep their own continuation contract.
   */
  async replaceManualMutationResolution(
    expectedRecord: Readonly<MutationLedgerEntryV1>,
    resolution: Readonly<ManualMutationResolutionV1 | FileConsolidationSettlementV2>,
  ): Promise<boolean> {
    if (this.v2StateLoadBlock || !this.v2Envelope || this.legacyStateAllowed) {
      throw new Error("Manual mutation replacement requires active V2 authority");
    }
    const v1Resolution = "kind" in resolution ? null : resolution;
    const valid = v1Resolution
      ? isManualMutationResolution(
        v1Resolution,
        expectedRecord.intent,
        expectedRecord.receipt,
      )
      : isFileConsolidationSettlementV2(
        resolution,
        expectedRecord.intent,
        expectedRecord.receipt,
      );
    if (
      this.mutationLedgerCorrupt
      || !valid
      || !sameSyncScope(expectedRecord.intent.scope, this.v2Envelope.scope)
      || (v1Resolution
        && (v1Resolution.intent.operationId === expectedRecord.intent.operationId
          || v1Resolution.recoveryEvidence !== undefined))
    ) {
      throw new Error("Manual mutation replacement evidence is invalid");
    }
    let replaced = false;
    await this.commitPluginData((current) => {
      const index = findUniqueMutationLedgerRecordIndex(
        current[KEY_MUTATION_LEDGER],
        expectedRecord.intent.operationId,
      );
      if (index < 0) return current;
      const active = current[KEY_MUTATION_LEDGER][index];
      if (
        !active.manualResolution
        || JSON.stringify(active) !== JSON.stringify(expectedRecord)
      ) return current;
      const entries = [...current[KEY_MUTATION_LEDGER]];
      entries[index] = {
        ...active,
        manualResolution: structuredClone(resolution),
      };
      replaced = true;
      return { ...current, [KEY_MUTATION_LEDGER]: entries };
    });
    return replaced;
  }

  async recordManualMutationResolutionReceipt(
    sourceOperationId: string,
    receipt: Readonly<MutationReceiptV1>,
  ): Promise<void> {
    if (this.v2StateLoadBlock || !this.v2Envelope || this.legacyStateAllowed) {
      throw new Error("Manual mutation receipt requires active V2 authority");
    }
    if (this.mutationLedgerCorrupt) {
      throw new Error("Mutation recovery ledger is corrupt");
    }
    await this.commitPluginData((current) => {
      const index = findUniqueMutationLedgerRecordIndex(
        current[KEY_MUTATION_LEDGER],
        sourceOperationId,
      );
      if (index < 0) {
        throw new Error(`Mutation intent missing: ${sourceOperationId}`);
      }
      const active = current[KEY_MUTATION_LEDGER][index];
      const manual = active.manualResolution;
      if (
        !manual
        || manual.version !== 1
        || receipt.operationId !== manual.intent.operationId
      ) {
        throw new Error(`Manual mutation intent missing: ${sourceOperationId}`);
      }
      if (manual.receipt) {
        if (JSON.stringify(manual.receipt) === JSON.stringify(receipt)) return current;
        throw new Error(`Manual mutation receipt changed: ${sourceOperationId}`);
      }
      const entries = [...current[KEY_MUTATION_LEDGER]];
      entries[index] = {
        ...active,
        manualResolution: {
          ...manual,
          receipt: structuredClone(receipt),
        },
      };
      return { ...current, [KEY_MUTATION_LEDGER]: entries };
    });
  }

  /**
   * Persist one reviewed create/delete step of a file-consolidation
   * settlement (2026-10-31). Steps are ordered: index 0 creates the winner on
   * the losing side, index 1 retires the losing copy. The shared V2 envelope
   * is not touched until both receipts exist.
   */
  async recordFileConsolidationStepReceipt(
    sourceOperationId: string,
    stepIndex: 0 | 1,
    receipt: Readonly<MutationReceiptV1>,
  ): Promise<void> {
    if (this.v2StateLoadBlock || !this.v2Envelope || this.legacyStateAllowed) {
      throw new Error("File consolidation receipt requires active V2 authority");
    }
    if (this.mutationLedgerCorrupt) {
      throw new Error("Mutation recovery ledger is corrupt");
    }
    await this.commitPluginData((current) => {
      const index = findUniqueMutationLedgerRecordIndex(
        current[KEY_MUTATION_LEDGER],
        sourceOperationId,
      );
      if (index < 0) {
        throw new Error(`Mutation intent missing: ${sourceOperationId}`);
      }
      const active = current[KEY_MUTATION_LEDGER][index];
      const manual = active.manualResolution;
      if (!manual || manual.version !== 2 || manual.kind !== "file-consolidation") {
        throw new Error(`File consolidation settlement missing: ${sourceOperationId}`);
      }
      const step = manual.steps[stepIndex];
      if (!step || receipt.operationId !== step.intent.operationId) {
        throw new Error(`File consolidation step missing: ${sourceOperationId}`);
      }
      if (step.receipt) {
        if (JSON.stringify(step.receipt) === JSON.stringify(receipt)) return current;
        throw new Error(`File consolidation step receipt changed: ${sourceOperationId}`);
      }
      const steps: [FileConsolidationStepV2, FileConsolidationStepV2] = [
        manual.steps[0],
        manual.steps[1],
      ];
      steps[stepIndex] = { ...step, receipt: structuredClone(receipt) };
      const entries = [...current[KEY_MUTATION_LEDGER]];
      entries[index] = { ...active, manualResolution: { ...manual, steps } };
      return { ...current, [KEY_MUTATION_LEDGER]: entries };
    });
  }

  /**
   * Persist one automatic occupied-target move settlement before its first
   * mutation. The entry carries both step intents, the reviewed plan identity
   * and the retained A→B relation hint; nothing is executed here.
   */
  async beginOccupiedTargetMoveSettlement(
    entry: Readonly<MutationLedgerEntryV1>,
  ): Promise<void> {
    if (this.v2StateLoadBlock || !this.v2Envelope || this.legacyStateAllowed) {
      throw new Error(
        "Occupied-target move settlement requires active V2 authority",
      );
    }
    if (
      this.mutationLedgerCorrupt
      || this.data[KEY_PUBLIC_MUTATION_LEDGER].length > 0
      || !isOccupiedTargetMoveSettlementEntry(entry)
      || !sameSyncScope(entry.intent.scope, this.v2Envelope.scope)
    ) {
      throw new Error("Occupied-target move settlement evidence is invalid");
    }
    const settlement = entry.manualResolution;
    const sourceRemote = settlement.steps[1].intent.expectedRemote;
    if (!sourceRemote.exists) {
      throw new Error("Occupied-target move settlement source is invalid");
    }
    await this.commitPluginData((current) => {
      const ledger = current[KEY_MUTATION_LEDGER];
      const existing = ledger.find(
        (record) => record.intent.operationId === entry.intent.operationId,
      );
      if (existing) {
        if (JSON.stringify(existing) === JSON.stringify(entry)) return current;
        throw new Error(
          `Occupied-target move settlement changed: ${entry.intent.operationId}`,
        );
      }
      const endpointKeys = new Set([
        normalizeFolderIdentityPath(settlement.sourcePath),
        normalizeFolderIdentityPath(settlement.targetPath),
      ]);
      const overlapping = ledger.find((record) => {
        const paths = [
          record.intent.path,
          ...(record.intent.sourcePath ? [record.intent.sourcePath] : []),
          ...conservativeResetRecordPaths(record),
        ];
        return paths.some((path) =>
          endpointKeys.has(normalizeFolderIdentityPath(path)));
      });
      if (overlapping) {
        throw new Error(
          `Occupied-target move settlement overlaps a pending mutation: ${overlapping.intent.operationId}`,
        );
      }
      const relation = current[KEY_LOCAL_FILE_MOVE_HINTS].find((hint) =>
        sameSyncScope(hint.scope, settlement.scope)
        && hint.remoteId === sourceRemote.driveId
        && normalizeFolderIdentityPath(hint.fromPath)
          === normalizeFolderIdentityPath(settlement.sourcePath)
        && normalizeFolderIdentityPath(hint.toPath)
          === normalizeFolderIdentityPath(settlement.targetPath));
      if (!relation) {
        throw new Error(
          `Occupied-target move relation hint is missing: ${settlement.targetPath}`,
        );
      }
      return {
        ...current,
        [KEY_MUTATION_LEDGER]: [...ledger, structuredClone(entry)],
      };
    });
  }

  /**
   * Persist one verified step receipt of an occupied-target move settlement.
   * The shared V2 envelope is untouched until both receipts exist.
   */
  async recordOccupiedTargetMoveStepReceipt(
    sourceOperationId: string,
    stepIndex: 0 | 1,
    receipt: Readonly<MutationReceiptV1>,
  ): Promise<void> {
    if (this.v2StateLoadBlock || !this.v2Envelope || this.legacyStateAllowed) {
      throw new Error(
        "Occupied-target move receipt requires active V2 authority",
      );
    }
    if (this.mutationLedgerCorrupt) {
      throw new Error("Mutation recovery ledger is corrupt");
    }
    await this.commitPluginData((current) => {
      const index = findUniqueMutationLedgerRecordIndex(
        current[KEY_MUTATION_LEDGER],
        sourceOperationId,
      );
      if (index < 0) {
        throw new Error(`Mutation intent missing: ${sourceOperationId}`);
      }
      const active = current[KEY_MUTATION_LEDGER][index];
      const settlement = active.manualResolution;
      if (
        !settlement
        || settlement.version !== 2
        || settlement.kind !== "occupied-target-move"
      ) {
        throw new Error(
          `Occupied-target move settlement missing: ${sourceOperationId}`,
        );
      }
      const step = settlement.steps[stepIndex];
      if (!step || receipt.operationId !== step.intent.operationId) {
        throw new Error(
          `Occupied-target move step missing: ${sourceOperationId}`,
        );
      }
      if (stepIndex === 1 && settlement.steps[0].receipt === null) {
        throw new Error(
          `Occupied-target move upload step is not proven: ${sourceOperationId}`,
        );
      }
      if (step.receipt) {
        if (JSON.stringify(step.receipt) === JSON.stringify(receipt)) {
          return current;
        }
        throw new Error(
          `Occupied-target move step receipt changed: ${sourceOperationId}`,
        );
      }
      const steps: [
        OccupiedTargetMoveSettlementV2["steps"][0],
        OccupiedTargetMoveSettlementV2["steps"][1],
      ] = [settlement.steps[0], settlement.steps[1]];
      steps[stepIndex] = { ...step, receipt: structuredClone(receipt) };
      const entries = [...current[KEY_MUTATION_LEDGER]];
      entries[index] = {
        ...active,
        manualResolution: { ...settlement, steps },
      };
      return { ...current, [KEY_MUTATION_LEDGER]: entries };
    });
  }

  /**
   * Publish the combined target-upload + source-delete checkpoint and retire
   * the automatic settlement and its retained relation hint. The reducer only
   * sees the merged receipt after both durable step receipts exist.
   */
  async commitOccupiedTargetMoveSettlementCheckpoint(
    sourceOperationId: string,
  ): Promise<void> {
    if (this.v2StateLoadBlock || !this.v2Envelope || this.legacyStateAllowed) {
      throw new Error(
        "Occupied-target move checkpoint requires active V2 authority",
      );
    }
    if (this.mutationLedgerCorrupt) {
      throw new Error("Mutation recovery ledger is corrupt");
    }
    const recordIndex = findUniqueMutationLedgerRecordIndex(
      this.data[KEY_MUTATION_LEDGER],
      sourceOperationId,
    );
    const record = recordIndex < 0
      ? undefined
      : this.data[KEY_MUTATION_LEDGER][recordIndex];
    const settlement = record?.manualResolution;
    if (
      !record
      || !settlement
      || settlement.version !== 2
      || settlement.kind !== "occupied-target-move"
    ) {
      throw new Error(
        `Occupied-target move receipt missing: ${sourceOperationId}`,
      );
    }
    const commit = buildOccupiedTargetMoveCommitV1(record, settlement);
    const checkpoint = commit.receipt.checkpoint;
    assertRemoteUpsertsHaveParentIdentity(checkpoint.remoteUpserts);
    const ancestorHashes = await this.publishPendingV2Ancestors(
      checkpoint.baseUpserts,
    );
    await this.commitV2State((current) => {
      const reduced = reduceFileStateEnvelopeV2(current, {
        intent: commit.intent,
        receipt: commit.receipt,
      });
      return Object.keys(ancestorHashes).length === 0
        ? reduced
        : attachBaseAncestorHashesV2(
            current,
            reduced,
            checkpoint.baseUpserts,
            ancestorHashes,
          );
    });
    this.clearPendingV2AncestorContent(checkpoint.baseUpserts);
    await this.commitPluginData((current) => {
      const activeIndex = findUniqueMutationLedgerRecordIndex(
        current[KEY_MUTATION_LEDGER],
        sourceOperationId,
      );
      const active = activeIndex < 0
        ? undefined
        : current[KEY_MUTATION_LEDGER][activeIndex];
      if (!active) {
        throw new Error(
          `Occupied-target move intent missing: ${sourceOperationId}`,
        );
      }
      if (JSON.stringify(active.manualResolution) !== JSON.stringify(settlement)) {
        throw new Error(
          `Occupied-target move changed before checkpoint: ${sourceOperationId}`,
        );
      }
      const hintRemovals = new Set(checkpoint.fileMoveHintRemovals ?? []);
      const conflictRemovals = new Set(checkpoint.pendingConflictRemovals);
      const deleteRemovals = new Set(checkpoint.pendingDeleteRemovals);
      return {
        ...current,
        [KEY_PENDING_CONFLICTS]: current[KEY_PENDING_CONFLICTS].filter(
          (item) => !conflictRemovals.has(item.path),
        ),
        [KEY_PENDING_DELETES]: current[KEY_PENDING_DELETES].filter(
          (item) => !deleteRemovals.has(item.path),
        ),
        [KEY_MUTATION_LEDGER]: current[KEY_MUTATION_LEDGER].filter(
          (_entry, index) => index !== activeIndex,
        ),
        [KEY_LOCAL_FILE_MOVE_HINTS]: current[KEY_LOCAL_FILE_MOVE_HINTS].filter(
          (hint) => !hintRemovals.has(hint.remoteId),
        ),
      };
    });
  }

  /**
   * Drop an automatic settlement proven unstarted (both step receipts absent)
   * so the retained hint can be re-planned against changed local bytes. The
   * caller owns that non-application proof.
   */
  async abandonUnstartedOccupiedTargetMoveSettlement(
    sourceOperationId: string,
  ): Promise<boolean> {
    if (this.v2StateLoadBlock || !this.v2Envelope || this.legacyStateAllowed) {
      throw new Error(
        "Occupied-target move abandon requires active V2 authority",
      );
    }
    if (this.mutationLedgerCorrupt) {
      throw new Error("Mutation recovery ledger is corrupt");
    }
    let abandoned = false;
    await this.commitPluginData((current) => {
      const index = findUniqueMutationLedgerRecordIndex(
        current[KEY_MUTATION_LEDGER],
        sourceOperationId,
      );
      if (index < 0) return current;
      const active = current[KEY_MUTATION_LEDGER][index];
      const settlement = active.manualResolution;
      if (
        !settlement
        || settlement.version !== 2
        || settlement.kind !== "occupied-target-move"
        || active.receipt !== null
        || settlement.steps.some((step) => step.receipt !== null)
      ) {
        throw new Error(
          `Occupied-target move is not unstarted: ${sourceOperationId}`,
        );
      }
      abandoned = true;
      return {
        ...current,
        [KEY_MUTATION_LEDGER]: current[KEY_MUTATION_LEDGER].filter(
          (_entry, activeIndex) => activeIndex !== index,
        ),
      };
    });
    return abandoned;
  }

  /** Publish a reviewed continuation checkpoint, then retire its outer block. */
  async commitManualMutationResolutionCheckpoint(
    sourceOperationId: string,
  ): Promise<void> {
    if (this.v2StateLoadBlock || !this.v2Envelope || this.legacyStateAllowed) {
      throw new Error("Manual mutation checkpoint requires active V2 authority");
    }
    const recordIndex = findUniqueMutationLedgerRecordIndex(
      this.data[KEY_MUTATION_LEDGER],
      sourceOperationId,
    );
    const record = recordIndex < 0
      ? undefined
      : this.data[KEY_MUTATION_LEDGER][recordIndex];
    const manual = record?.manualResolution;
    if (!record || !manual) {
      throw new Error(`Manual mutation receipt missing: ${sourceOperationId}`);
    }
    let commitIntent: MutationIntentV1;
    let commitReceipt: MutationReceiptV1;
    if (manual.version === 1) {
      if (!manual.receipt) {
        throw new Error(`Manual mutation receipt missing: ${sourceOperationId}`);
      }
      if (!sameSyncScope(manual.intent.scope, this.v2Envelope.scope)) {
        throw new Error(`Manual mutation scope no longer matches: ${sourceOperationId}`);
      }
      commitIntent = manual.intent;
      commitReceipt = manual.receipt;
    } else if (manual.kind === "file-consolidation") {
      const commit = buildFileConsolidationCommitV1(record, manual, this.v2Envelope);
      commitIntent = commit.intent;
      commitReceipt = commit.receipt;
    } else {
      throw new Error(`Manual mutation receipt missing: ${sourceOperationId}`);
    }
    const checkpoint = commitReceipt.checkpoint;
    assertRemoteUpsertsHaveParentIdentity(checkpoint.remoteUpserts);
    const ancestorHashes = await this.publishPendingV2Ancestors(
      checkpoint.baseUpserts,
    );
    await this.commitV2State((current) => {
      const reduced = reduceFileStateEnvelopeV2(current, {
        intent: commitIntent,
        receipt: commitReceipt,
      });
      return Object.keys(ancestorHashes).length === 0
        ? reduced
        : attachBaseAncestorHashesV2(
            current,
            reduced,
            checkpoint.baseUpserts,
            ancestorHashes,
          );
    });
    this.clearPendingV2AncestorContent(checkpoint.baseUpserts);
    const audit: ManualMutationResolutionAuditV1 = {
      version: 1,
      sourceOperationId,
      resolutionOperationId: commitIntent.operationId,
      path: commitIntent.path,
      choice: manual.choice,
      action: commitIntent.action,
      externalMutation: manual.version === 1 ? manual.externalMutation : true,
      selectedAt: manual.selectedAt,
      completedAt: commitReceipt.completedAt,
    };
    await this.commitPluginData((current) => {
      const activeIndex = findUniqueMutationLedgerRecordIndex(
        current[KEY_MUTATION_LEDGER],
        sourceOperationId,
      );
      const active = activeIndex < 0
        ? undefined
        : current[KEY_MUTATION_LEDGER][activeIndex];
      if (!active) {
        if (current[KEY_MANUAL_MUTATION_RESOLUTION_AUDIT].some(
          (entry) => entry.resolutionOperationId === commitIntent.operationId,
        )) return current;
        throw new Error(`Manual mutation intent missing: ${sourceOperationId}`);
      }
      if (JSON.stringify(active.manualResolution) !== JSON.stringify(manual)) {
        throw new Error(`Manual mutation changed before checkpoint: ${sourceOperationId}`);
      }
      return {
        ...current,
        [KEY_PENDING_CONFLICTS]: current[KEY_PENDING_CONFLICTS].filter(
          (item) => !checkpoint.pendingConflictRemovals.includes(item.path),
        ),
        [KEY_PENDING_DELETES]: current[KEY_PENDING_DELETES].filter(
          (item) => !checkpoint.pendingDeleteRemovals.includes(item.path),
        ),
        [KEY_MUTATION_LEDGER]: current[KEY_MUTATION_LEDGER].filter(
          (_entry, index) => index !== activeIndex,
        ),
        [KEY_MANUAL_MUTATION_RESOLUTION_AUDIT]: [
          ...current[KEY_MANUAL_MUTATION_RESOLUTION_AUDIT].filter(
            (entry) => entry.resolutionOperationId !== audit.resolutionOperationId,
          ),
          audit,
        ].slice(-20),
      };
    });
  }

  /**
   * B3a：路径身份小文件夹改名拆解后的状态收口。逐文件移动已经完成、目标
   * 文件夹已创建/观察，但 folder anchor 仍指向旧路径；把源子树 folder
   * anchor 翻译到目标路径并把 `remoteId` 改成目标路径。只写状态，不产生
   * 任何 provider mutation；源文件锚点未清、目标 folder 缺失等前置不成立
   * 时由纯函数抛错，整次提交失败关闭。
   */
  async rebindPathIdentityFolderAnchorsAfterMove(input: {
    sourcePath: string;
    targetPath: string;
    completedAt?: number;
  }): Promise<boolean> {
    if (this.v2StateLoadBlock || !this.v2Envelope || this.legacyStateAllowed) {
      throw new Error("Folder anchor rebind requires active V2 authority");
    }
    if (this.mutationLedgerCorrupt) {
      throw new Error("Mutation recovery ledger is corrupt");
    }
    return await this.commitV2State((current) =>
      rebindPathIdentityFolderAnchorsV2(current, {
        sourcePath: input.sourcePath,
        targetPath: input.targetPath,
        completedAt: input.completedAt ?? Date.now(),
      }));
  }

  /**
   * Settle one stuck upload whose remote object was replaced by an identical
   * object under a new Graph identity. State-only: the envelope anchor is
   * rebound through the equal-read controller (identity lineage advance,
   * stable anchorId, eTag/path-collision CAS) and the exact ledger record is
   * retired with its stale pending delete in the same commit. No Vault or
   * Graph mutation is performed. A record changed since review returns false
   * and leaves the envelope publication in place for the next recovery round.
   * `remote` is the live batch's replacement object: publishing it first lets
   * the equal-read controller bind the new identity, while recovery-time
   * callers (which already observed it) omit it.
   */
  async settleReplacedIdentityUploadResolved(input: {
    expectedRecord: Readonly<MutationLedgerEntryV1>;
    entry: BaseFileEntry;
    oldRemoteId: string;
    remote?: RemoteFileEntry;
  }): Promise<boolean> {
    if (this.v2StateLoadBlock || !this.v2Envelope || this.legacyStateAllowed) {
      throw new Error("Replaced-identity rebind requires active V2 authority");
    }
    if (this.mutationLedgerCorrupt) {
      throw new Error("Mutation recovery ledger is corrupt");
    }
    if (input.remote) {
      if (
        input.remote.path !== input.entry.path
        || input.remote.eTag !== input.entry.eTag
      ) {
        throw new Error(
          "Replaced-identity rebind remote does not match the base entry",
        );
      }
      if (!input.remote.parentId) {
        throw new Error("Replaced-identity rebind remote is missing its parent");
      }
      await this.applyRemoteMutations([input.remote], []);
    }
    await this.commitV2State((current) =>
      upsertBaseStateEnvelopeV2(current, [input.entry]));
    const operationId = input.expectedRecord.intent.operationId;
    const audit: ManualMutationResolutionAuditV1 = {
      version: 1,
      sourceOperationId: operationId,
      resolutionOperationId: `${operationId}-identical-rebind`,
      path: input.entry.path,
      choice: "keep-local",
      action: "upload",
      externalMutation: false,
      selectedAt: Date.now(),
      completedAt: Date.now(),
    };
    let retired = false;
    await this.commitPluginData((current) => {
      const index = findUniqueMutationLedgerRecordIndex(
        current[KEY_MUTATION_LEDGER],
        operationId,
      );
      if (index < 0) return current;
      if (JSON.stringify(current[KEY_MUTATION_LEDGER][index])
        !== JSON.stringify(input.expectedRecord)) return current;
      retired = true;
      return {
        ...current,
        [KEY_MUTATION_LEDGER]: current[KEY_MUTATION_LEDGER].filter(
          (_entry, entryIndex) => entryIndex !== index,
        ),
        [KEY_PENDING_DELETES]: current[KEY_PENDING_DELETES].filter(
          (item) => !(
            item.path === input.entry.path
            && item.decisionToken?.remote.exists === true
            && item.decisionToken.remote.driveId === input.oldRemoteId
          ),
        ),
        [KEY_MANUAL_MUTATION_RESOLUTION_AUDIT]: [
          ...current[KEY_MANUAL_MUTATION_RESOLUTION_AUDIT].filter(
            (entry) => entry.resolutionOperationId !== audit.resolutionOperationId,
          ),
          audit,
        ].slice(-20),
      };
    });
    return retired;
  }

  /**
   * Zero-write settlement for one blocked folder recovery record (2026-09-13
   * 用户拍板: auto-settled by the recovery batch — reviewing the record
   * decided nothing). Folder intents have no keep-side content decision
   * (files carry the data; folders do not), so the honest exit retires the
   * record — no mutation, no envelope rewrite — and lets ordinary planning
   * take over conservatively (deferred/stale-identity flows own the folder
   * afterwards). State-only, mirroring
   * `settleReplacedIdentityUploadResolved`: the exact-record CAS settles
   * only the classified record; everything else stays untouched.
   */
  async settleFolderMutationRecoveryAsObserved(input: {
    expectedRecord: Readonly<MutationLedgerEntryV1>;
  }): Promise<boolean> {
    if (this.v2StateLoadBlock || !this.v2Envelope || this.legacyStateAllowed) {
      throw new Error("Folder recovery settlement requires active V2 authority");
    }
    if (this.mutationLedgerCorrupt) {
      throw new Error("Mutation recovery ledger is corrupt");
    }
    const record = input.expectedRecord;
    if (!isFolderMutationIntent(record.intent)) {
      throw new Error("Only a folder mutation record may settle as observed");
    }
    if (!sameSyncScope(record.intent.scope, this.v2Envelope.scope)) {
      throw new Error(`Folder recovery settlement scope no longer matches: ${record.intent.operationId}`);
    }
    if (this.v2Envelope.remoteIndex.complete !== true) {
      throw new Error("Folder recovery settlement requires a complete remote observation");
    }
    return await this.retireMutationRecordAsObserved(
      record,
      this.observedSettlementAudit(record),
    );
  }

  /**
   * Zero-write retirement for one blocked record whose effects are already
   * whatever the current two-sided facts say: exact-record CAS, one
   * `as-observed` audit entry, ledger removal only. It never writes the
   * envelope, the Vault or Graph; callers stay responsible for proving their
   * own shape and path class before invoking it.
   */
  private async retireMutationRecordAsObserved(
    record: Readonly<MutationLedgerEntryV1>,
    audit: ManualMutationResolutionAuditV1,
  ): Promise<boolean> {
    let retired = false;
    await this.commitPluginData((current) => {
      const index = findUniqueMutationLedgerRecordIndex(
        current[KEY_MUTATION_LEDGER],
        record.intent.operationId,
      );
      if (index < 0) return current;
      if (
        JSON.stringify(current[KEY_MUTATION_LEDGER][index])
        !== JSON.stringify(record)
      ) {
        // A same-id drift must be loud, not a silent no-op: the caller would
        // otherwise keep the record blocked forever with no trace of why
        // (2026-09-20 死路现场）。Fail-closed on the ledger is unchanged —
        // nothing is written either way.
        throw new Error(
          `Recovery settlement record no longer matches the stored entry (CAS): ${record.intent.operationId}`,
        );
      }
      retired = true;
      return {
        ...current,
        [KEY_MUTATION_LEDGER]: current[KEY_MUTATION_LEDGER].filter(
          (_entry, entryIndex) => entryIndex !== index,
        ),
        [KEY_MANUAL_MUTATION_RESOLUTION_AUDIT]: [
          ...current[KEY_MANUAL_MUTATION_RESOLUTION_AUDIT].filter(
            (entry) =>
              entry.resolutionOperationId !== audit.resolutionOperationId,
          ),
          audit,
        ].slice(-20),
      };
    });
    if (retired) this.pendingV2AncestorContent.delete(record.intent.path);
    return retired;
  }

  /** Shared `as-observed` audit shape for zero-write retirement exits. */
  private observedSettlementAudit(
    record: Readonly<MutationLedgerEntryV1>,
  ): ManualMutationResolutionAuditV1 {
    return {
      version: 1,
      sourceOperationId: record.intent.operationId,
      resolutionOperationId: `${record.intent.operationId}-auto-observed-settle`,
      path: record.intent.path,
      choice: "as-observed",
      action: record.intent.action,
      externalMutation: false,
      selectedAt: Date.now(),
      completedAt: Date.now(),
    };
  }

  /**
   * Zero-write exit for one blocked **receipted** ordinary-file record on the
   * EasySync self-sync bundle (main.js / manifest.json / styles.css).
   *
   * The self-update bundle has no manual keep-side review (2026-08-05) and no
   * plugin-ownership channel (2026-08-23.03 / 2026-09-23（四）); before this
   * exit, a receipt whose remote version was superseded could only be cleared
   * by forced reset (field case 2026-12-01, iOS 1.7.4, manifest.json). The
   * record's receipt proves the upload request was answered; whether it landed
   * or was later overwritten, the path's next state is fully re-derived from
   * the current two-sided facts by ordinary planning — including the existing
   * self-sync bundle ordering (manifest version, then main.js build stamp).
   *
   * Every gate is fail-closed: active V2 authority, intact ledger, receipt
   * present, upload/download only, ordinary bounded record, exact self-sync
   * path under the host-reported install folder, matching scope and a complete
   * remote observation. The settle removes the record and writes one audit
   * entry; it never touches the envelope, the Vault or Graph.
   */
  async settleSelfSyncBundleRecordAsObserved(input: {
    expectedRecord: Readonly<MutationLedgerEntryV1>;
  }): Promise<boolean> {
    if (this.v2StateLoadBlock || !this.v2Envelope || this.legacyStateAllowed) {
      throw new Error(
        "Self-sync recovery settlement requires active V2 authority",
      );
    }
    if (this.mutationLedgerCorrupt) {
      throw new Error("Mutation recovery ledger is corrupt");
    }
    const record = input.expectedRecord;
    const intent = record.intent;
    if (isFolderMutationIntent(intent) || intent.version !== 1) {
      throw new Error(
        "Only a receipted upload/download self-sync bundle record may settle as observed",
      );
    }
    const fileIntent: MutationIntentV1 = intent;
    if (
      (fileIntent.action !== "upload" && fileIntent.action !== "download")
      || fileIntent.stateEffect !== undefined
      || fileIntent.sourcePath !== undefined
      || fileIntent.target !== undefined
      || record.receipt === null
      || record.manualResolution !== undefined
    ) {
      throw new Error(
        "Only a receipted upload/download self-sync bundle record may settle as observed",
      );
    }
    if (!sameSyncScope(intent.scope, this.v2Envelope.scope)) {
      throw new Error(
        `Self-sync recovery settlement scope no longer matches: ${intent.operationId}`,
      );
    }
    if (this.v2Envelope.remoteIndex.complete !== true) {
      throw new Error(
        "Self-sync recovery settlement requires a complete remote observation",
      );
    }
    if (!isOrdinaryFileRecoveryRecord(record, this.v2Envelope.scope)) {
      throw new Error(
        "Self-sync recovery settlement requires an ordinary file recovery record",
      );
    }
    if (
      !isEasySyncSelfSyncFilePath(
        intent.path,
        this.plugin.app.vault.configDir,
        this.plugin.manifest.id,
        this.plugin.manifest.dir,
      )
    ) {
      throw new Error(
        `Self-sync recovery settlement path is not the EasySync bundle: ${intent.path}`,
      );
    }
    return await this.retireMutationRecordAsObserved(
      record,
      this.observedSettlementAudit(record),
    );
  }

  async recordMutationReceipt(receipt: MutationReceiptV1): Promise<void> {
    if (this.v2StateLoadBlock || !this.v2Envelope || this.legacyStateAllowed) {
      throw new Error("Mutation receipt requires active V2 authority");
    }
    if (this.mutationLedgerCorrupt) throw new Error("Mutation recovery ledger is corrupt");
    await this.commitPluginData((current) => {
      const index = findUniqueMutationLedgerRecordIndex(
        current[KEY_MUTATION_LEDGER],
        receipt.operationId,
      );
      if (index < 0) throw new Error(`Mutation intent missing: ${receipt.operationId}`);
      const entries = [...current[KEY_MUTATION_LEDGER]];
      const candidate = { ...entries[index], receipt };
      const preparedCandidate = this.prepareMutationRecoveryRecord(
        candidate,
        this.v2Envelope!.scope,
      );
      if (
        requiresOrdinaryFileRecoverySemanticGate(candidate)
        && (
          !preparedCandidate
          || !isOrdinaryFileRecoveryRecord(
            preparedCandidate,
            this.v2Envelope!.scope,
          )
        )
      ) {
        // The refusal reason must be self-describing in diagnostics: a scope
        // mismatch between the intent and the committed envelope and a
        // record-shape rejection have different root causes and fixes.
        const gateReason = !preparedCandidate
          ? "scope does not match the committed envelope"
          : "record shape is not an ordinary file recovery record";
        throw new MutationReceiptEvidenceError(
          `Mutation receipt evidence is invalid (${gateReason}): ${receipt.operationId}`,
        );
      }
      entries[index] = candidate;
      return { ...current, [KEY_MUTATION_LEDGER]: entries };
    });
  }

  /**
   * Receipt half of a cleanup wave: one device-local write for every receipted
   * member. Each receipt passes the same admission gates as
   * `recordMutationReceipt`; the wave is applied progressively inside the
   * single write, so a rejected member aborts the whole write and leaves the
   * previous durable ledger in place.
   */
  async recordMutationReceipts(
    receipts: readonly MutationReceiptV1[],
  ): Promise<void> {
    if (receipts.length === 0) return;
    if (this.v2StateLoadBlock || !this.v2Envelope || this.legacyStateAllowed) {
      throw new Error("Mutation receipt requires active V2 authority");
    }
    if (this.mutationLedgerCorrupt) throw new Error("Mutation recovery ledger is corrupt");
    await this.commitPluginData((current) =>
      this.applyMutationReceipts(current, receipts));
  }

  /**
   * Per-record fallback for a batch whose evidence gate refused at least one
   * member. Valid receipts stay durable and the refused operation ids are
   * returned so the executor can settle or isolate exactly those records.
   * Only an evidence refusal is absorbed; storage failures still throw.
   */
  async recordMutationReceiptsResilient(
    receipts: readonly MutationReceiptV1[],
  ): Promise<ReadonlySet<string>> {
    const refused = new Set<string>();
    for (const receipt of receipts) {
      try {
        await this.recordMutationReceipt(receipt);
      } catch (error) {
        if (!(error instanceof MutationReceiptEvidenceError)) throw error;
        refused.add(receipt.operationId);
      }
    }
    return refused;
  }

  private applyMutationReceipts(
    current: PluginData,
    receipts: readonly MutationReceiptV1[],
  ): PluginData {
    let entries = current[KEY_MUTATION_LEDGER];
    for (const receipt of receipts) {
      const index = findUniqueMutationLedgerRecordIndex(
        entries,
        receipt.operationId,
      );
      if (index < 0) throw new Error(`Mutation intent missing: ${receipt.operationId}`);
      const candidate = { ...entries[index], receipt };
      const preparedCandidate = this.prepareMutationRecoveryRecord(
        candidate,
        this.v2Envelope!.scope,
      );
      if (
        requiresOrdinaryFileRecoverySemanticGate(candidate)
        && (
          !preparedCandidate
          || !isOrdinaryFileRecoveryRecord(
            preparedCandidate,
            this.v2Envelope!.scope,
          )
        )
      ) {
        const gateReason = !preparedCandidate
          ? "scope does not match the committed envelope"
          : "record shape is not an ordinary file recovery record";
        throw new MutationReceiptEvidenceError(
          `Mutation receipt evidence is invalid (${gateReason}): ${receipt.operationId}`,
        );
      }
      entries = entries.map((entry, entryIndex) =>
        entryIndex === index ? candidate : entry,
      );
    }
    return { ...current, [KEY_MUTATION_LEDGER]: entries };
  }

  /**
   * Atomically re-spell one receipted rename's destination paths — intent.path
   * plus the receipt's base/upsert path — to the committed index spelling of
   * the moved identity. Every source-side path and every other field stays
   * byte-identical.
   *
   * The upload parent rebase can rewrite its receipt alone because parentId
   * lives outside the receipt-shape contract; a rename's receipt paths are
   * pinned to the intent by `assertFileReceiptShape`, so both durable halves
   * must move in one write. Two writes would open a crash window in which the
   * record is invalid under the shared admission gate.
   *
   * Fail-closed by construction: the expected path and receipt must still be
   * the exact durable ones this decision was made from, and the rewritten
   * record must still pass the ordinary-file recovery gate (which keeps the
   * canonical source/target shape and the action/source pairing) before it is
   * written.
   */
  async rebaseReceiptedRenameSpelling(input: {
    expected: Readonly<MutationLedgerEntryV1>;
    path: string;
    receipt: MutationReceiptV1;
  }): Promise<void> {
    if (this.v2StateLoadBlock || !this.v2Envelope || this.legacyStateAllowed) {
      throw new Error("Mutation spelling rebase requires active V2 authority");
    }
    if (this.mutationLedgerCorrupt) throw new Error("Mutation recovery ledger is corrupt");
    const operationId = input.expected.intent.operationId;
    await this.commitPluginData((current) => {
      const index = findUniqueMutationLedgerRecordIndex(
        current[KEY_MUTATION_LEDGER],
        operationId,
      );
      if (index < 0) throw new Error(`Mutation intent missing: ${operationId}`);
      const active = current[KEY_MUTATION_LEDGER][index];
      if (
        active.intent.path !== input.expected.intent.path
        || JSON.stringify(active.receipt) !== JSON.stringify(input.expected.receipt)
      ) {
        throw new Error(`Mutation changed before its spelling rebase: ${operationId}`);
      }
      const entries = [...current[KEY_MUTATION_LEDGER]];
      const candidate: MutationLedgerEntryV1 = {
        ...active,
        intent: { ...active.intent, path: input.path },
        receipt: input.receipt,
      };
      const preparedCandidate = this.prepareMutationRecoveryRecord(
        candidate,
        this.v2Envelope!.scope,
      );
      if (
        requiresOrdinaryFileRecoverySemanticGate(candidate)
        && (
          !preparedCandidate
          || !isOrdinaryFileRecoveryRecord(
            preparedCandidate,
            this.v2Envelope!.scope,
          )
        )
      ) {
        throw new Error(
          `Mutation spelling rebase evidence is invalid: ${operationId}`,
        );
      }
      entries[index] = candidate;
      return { ...current, [KEY_MUTATION_LEDGER]: entries };
    });
  }

  async abandonMutationIntent(operationId: string): Promise<void> {
    if (this.v2StateLoadBlock || !this.v2Envelope || this.legacyStateAllowed) {
      throw new Error("Mutation abandon requires active V2 authority");
    }
    let abandonedPath: string | null = null;
    await this.commitPluginData((data) => {
      const currentIndex = findUniqueMutationLedgerRecordIndex(
        data[KEY_MUTATION_LEDGER],
        operationId,
      );
      const current = currentIndex < 0
        ? undefined
        : data[KEY_MUTATION_LEDGER][currentIndex];
      if (!current) return data;
      if (current.manualResolution) {
        throw new Error(`Cannot abandon reviewed mutation: ${operationId}`);
      }
      if (current.receipt) throw new Error(`Cannot abandon receipted mutation: ${operationId}`);
      const preparedCurrent = this.prepareMutationRecoveryRecord(
        current,
        this.v2Envelope!.scope,
      );
      if (
        requiresOrdinaryFileRecoverySemanticGate(current)
        && (
          !preparedCurrent
          || !isOrdinaryFileRecoveryRecord(
            preparedCurrent,
            this.v2Envelope!.scope,
          )
        )
      ) {
        throw new Error(`Mutation abandon evidence is invalid: ${operationId}`);
      }
      abandonedPath = current.intent.path;
      return {
        ...data,
        [KEY_MUTATION_LEDGER]: data[KEY_MUTATION_LEDGER].filter(
          (_entry, index) => index !== currentIndex,
        ),
      };
    });
    if (abandonedPath) this.pendingV2AncestorContent.delete(abandonedPath);
  }

  /**
   * Retire exact intent-only uploads after their owning paths are explicitly
   * leaving this device's sync scope. No local or remote file is changed; a
   * later re-entry must discover current facts through an ordinary scan.
   */
  async retireUnreceiptedMutationIntentsForScopeExit(
    expectedRecords: readonly Readonly<MutationLedgerEntryV1>[],
  ): Promise<number> {
    if (expectedRecords.length === 0) return 0;
    if (this.v2StateLoadBlock || !this.v2Envelope || this.legacyStateAllowed) {
      throw new Error("Mutation scope exit requires active V2 authority");
    }
    if (
      this.mutationLedgerCorrupt
      || this.mutationRecoveryQuarantineCorrupt
      || this.data[KEY_PUBLIC_MUTATION_LEDGER].length > 0
    ) {
      throw new Error("Mutation scope exit recovery state is not safe");
    }
    const operationIds = new Set<string>();
    for (const record of expectedRecords) {
      const intent = record.intent;
      if (
        isFolderMutationIntent(intent)
        || intent.version !== 1
        || intent.action !== "upload"
        || intent.sourcePath !== undefined
        || intent.stateEffect !== undefined
        || !intent.expectedLocal.exists
        || record.receipt !== null
        || record.manualResolution !== undefined
        || !sameSyncScope(intent.scope, this.v2Envelope.scope)
        || operationIds.has(intent.operationId)
      ) {
        throw new Error("Mutation scope exit evidence is invalid");
      }
      operationIds.add(intent.operationId);
    }
    const retiredPaths: string[] = [];
    await this.commitPluginData((current) => {
      for (const expected of expectedRecords) {
        const activeIndex = findUniqueMutationLedgerRecordIndex(
          current[KEY_MUTATION_LEDGER],
          expected.intent.operationId,
        );
        const active = activeIndex < 0
          ? undefined
          : current[KEY_MUTATION_LEDGER][activeIndex];
        if (!active || JSON.stringify(active) !== JSON.stringify(expected)) {
          throw new Error("Mutation changed before scope exit");
        }
        retiredPaths.push(active.intent.path);
      }
      return {
        ...current,
        [KEY_MUTATION_LEDGER]: current[KEY_MUTATION_LEDGER].filter(
          (entry) => !operationIds.has(entry.intent.operationId),
        ),
      };
    });
    for (const path of retiredPaths) this.pendingV2AncestorContent.delete(path);
    return retiredPaths.length;
  }

  /** Publish a receipted mutation's base/remote/pending checkpoint, then clear it. */
  async commitMutationCheckpoint(
    operationId: string,
  ): Promise<MutationCheckpointCommitMetrics> {
    return this.commitMutationCheckpoints([operationId]);
  }

  /**
   * Retire the PluginData half of a file checkpoint whose authoritative V2
   * base effect was already published before a crash. This deliberately does
   * not replay the receipt into the current remote index: a complete identity
   * rebuild may already contain newer Graph facts.
   */
  async retireMutationCheckpointIfReflected(
    operationId: string,
    remoteObservationCommitSeq: number,
  ): Promise<boolean> {
    await this.v2StateCommitQueue;
    await this.pluginDataCommitQueue;
    if (this.v2StateLoadBlock || !this.v2Envelope || this.legacyStateAllowed) {
      return false;
    }
    const expectedIndex = findUniqueMutationLedgerRecordIndex(
      this.data[KEY_MUTATION_LEDGER],
      operationId,
    );
    const expectedDurable = expectedIndex < 0
      ? undefined
      : this.data[KEY_MUTATION_LEDGER][expectedIndex];
    const expected = expectedDurable
      ? this.prepareMutationRecoveryRecord(
          expectedDurable,
          this.v2Envelope.scope,
        )
      : null;
    if (
      !expected?.receipt
      || isFolderMutationIntent(expected.intent)
      || expected.manualResolution !== undefined
    ) return false;
    const paths = this.bookPaths();
    const sourceAuthority = await this.assertConservativeResetAuthority(
      paths,
      this.v2Envelope,
    );
    let admitted = false;
    await this.commitV2State((current) => {
      if (
        current.meta.commitSeq !== remoteObservationCommitSeq
        || !fileMutationCheckpointIsReflected(current, expected)
      ) return current;
      admitted = true;
      return {
        ...current,
        meta: {
          ...current.meta,
          commitSeq: current.meta.commitSeq + 1,
          committedAt: Math.max(current.meta.committedAt, Date.now()),
        },
      };
    });
    if (!admitted) return false;
    await this.assertConservativeResetAuthority(
      paths,
      this.v2Envelope,
      sourceAuthority,
    );
    const checkpoint = expected.receipt.checkpoint;
    const conflictRemovals = new Set(checkpoint.pendingConflictRemovals);
    const deleteRemovals = new Set(checkpoint.pendingDeleteRemovals);
    let retired = false;
    await this.commitPluginData((current) => {
      const activeIndex = findUniqueMutationLedgerRecordIndex(
        current[KEY_MUTATION_LEDGER],
        operationId,
      );
      const active = activeIndex < 0
        ? undefined
        : current[KEY_MUTATION_LEDGER][activeIndex];
      if (!active) {
        retired = true;
        return current;
      }
      if (
        JSON.stringify(active) !== JSON.stringify(expectedDurable)
        || !fileMutationCheckpointIsReflected(
          this.v2Envelope!,
          this.prepareMutationRecoveryRecord(
            active,
            this.v2Envelope!.scope,
          ) ?? active,
        )
      ) {
        throw new Error(`Mutation checkpoint changed before retirement: ${operationId}`);
      }
      retired = true;
      return {
        ...current,
        [KEY_PENDING_CONFLICTS]: current[KEY_PENDING_CONFLICTS].filter(
          (item) => !conflictRemovals.has(item.path),
        ),
        [KEY_PENDING_DELETES]: current[KEY_PENDING_DELETES].filter(
          (item) => !deleteRemovals.has(item.path),
        ),
        [KEY_MUTATION_LEDGER]: current[KEY_MUTATION_LEDGER].filter(
          (_entry, index) => index !== activeIndex,
        ),
      };
    });
    if (retired) {
      for (const base of checkpoint.baseUpserts) {
        this.pendingV2AncestorContent.delete(base.path);
      }
    }
    return retired;
  }

  /** Publish independent receipted mutations in one V2 revision, then clear them together. */
  async commitMutationCheckpoints(
    operationIds: readonly string[],
  ): Promise<MutationCheckpointCommitMetrics> {
    const totalStartedAt = Date.now();
    // One observation record per commit; `v2 commit breakdown` is its only
    // consumer. Nothing below reads these numbers back into a decision.
    const breakdown = createV2CommitBreakdown();
    const totalPerfStartedAt = performance.now();
    if (this.v2StateLoadBlock || !this.v2Envelope || this.legacyStateAllowed) {
      throw new Error("Mutation checkpoint requires active V2 authority");
    }
    if (
      operationIds.length === 0
      || operationIds.length > MAX_MUTATION_CHECKPOINT_BATCH
    ) {
      throw new Error(
        `Mutation checkpoint batch must contain 1 to ${MAX_MUTATION_CHECKPOINT_BATCH} operations`,
      );
    }
    if (new Set(operationIds).size !== operationIds.length) {
      throw new Error("Mutation checkpoint batch contains duplicate operations");
    }
    const recordBuildStartedAt = performance.now();
    const records = operationIds.map((operationId) => {
      const recordIndex = findUniqueMutationLedgerRecordIndex(
        this.data[KEY_MUTATION_LEDGER],
        operationId,
      );
      const record = recordIndex < 0
        ? undefined
        : this.data[KEY_MUTATION_LEDGER][recordIndex];
      if (!record?.receipt) {
        throw new Error(`Mutation receipt missing: ${operationId}`);
      }
      assertRemoteUpsertsHaveParentIdentity(record.receipt.checkpoint.remoteUpserts);
      const recoveryRecord = this.prepareMutationRecoveryRecord(
        record,
        this.v2Envelope!.scope,
      );
      if (!recoveryRecord) {
        throw new Error(
          `Mutation scope no longer matches: ${record.intent.operationId}`,
        );
      }
      if (
        requiresOrdinaryFileRecoverySemanticGate(recoveryRecord)
        && !isOrdinaryFileRecoveryRecord(
          recoveryRecord,
          this.v2Envelope!.scope,
        )
      ) {
        throw new Error(
          `Mutation checkpoint evidence is invalid: ${record.intent.operationId}`,
        );
      }
      return recoveryRecord;
    });
    this.assertIndependentMutationCheckpointBatch(records);
    addBuildPhaseMs(breakdown, "prepareMs", performance.now() - recordBuildStartedAt);
    const checkpoints = records.map((record) => record.receipt!.checkpoint);
    const baseUpserts = checkpoints.flatMap((checkpoint) => checkpoint.baseUpserts);
    const ancestorStartedAt = Date.now();
    const ancestorPerfStartedAt = performance.now();
    const ancestorHashes = records.some((record) => isFolderMutationIntent(record.intent))
      ? {}
      : await this.publishPendingV2Ancestors(baseUpserts);
    const ancestorPublishMs = Date.now() - ancestorStartedAt;
    breakdown.recoveryMs += performance.now() - ancestorPerfStartedAt;
    const v2CommitStartedAt = Date.now();
    // The builder marks the options only at the two return points that have
    // just validated the exact envelope object it returns, so the IndexedDB
    // owner can skip its own duplicate validation of that unmodified object.
    const commitOptions: V2CommitOptions = {};
    await this.commitV2State((current) => {
      // `buildMs` already measures this whole builder, so only the five-way
      // split is attributed here: the reducer sink carries every validation
      // the reducers and the ancestor attachment run themselves, the explicit
      // candidate validation is timed on its own, and the rest of the region's
      // wall clock is the reducer derivation (identity projections, row merges,
      // sorts). Measurement only — nothing below reads these numbers back.
      const reduceRegionStartedAt = performance.now();
      const reducerValidation = { validateMs: 0 };
      let candidateValidationMs = 0;
      const closeReduceRegion = (): void => {
        const elapsed = performance.now() - reduceRegionStartedAt;
        breakdown.build.validateMs += reducerValidation.validateMs
          + candidateValidationMs;
        breakdown.build.reduceMs += Math.max(
          0,
          elapsed - reducerValidation.validateMs - candidateValidationMs,
        );
      };
      // A cleanup wave is N plain file deletions: one batched reduce applies
      // them in a single projection instead of N full-vault reduces.
      const batchedDeletions = reduceFileStateEnvelopeV2Deletions(
        current,
        records,
        reducerValidation,
      );
      if (batchedDeletions) {
        // A new envelope from the batched reducer was validated by it and
        // only appears after removing at least one remote node or anchor row.
        // Rows are part of the content facts, so the canonical comparison
        // must answer "changed".
        if (batchedDeletions !== current) {
          commitOptions.contentFactsChanged = true;
        }
        commitOptions.candidateValidated = true;
        closeReduceRegion();
        return batchedDeletions;
      }
      // A small-upload batch or a download commit group is N independent
      // ordinary-file upserts: one projection and one validation replace N
      // full-vault reduces. Any non-upsert shape returns null and keeps the
      // per-record path below.
      let batchedUpserts = reduceFileStateEnvelopeV2Upserts(
        current,
        records,
        reducerValidation,
      );
      if (batchedUpserts) {
        if (Object.keys(ancestorHashes).length > 0) {
          batchedUpserts = attachBaseAncestorHashesV2(
            current,
            batchedUpserts,
            records.flatMap(
              (record) => record.receipt!.checkpoint.baseUpserts,
            ),
            ancestorHashes,
            undefined,
            reducerValidation,
          );
        }
        if (batchedUpserts !== current) {
          commitOptions.contentFactsChanged = true;
        }
        commitOptions.candidateValidated = true;
        closeReduceRegion();
        return batchedUpserts;
      }
      let reduced = current;
      let changed = false;
      let committedAt = current.meta.committedAt;
      for (const record of records) {
        const before = reduced;
        const checkpoint = record.receipt!.checkpoint;
        let next = isFolderMutationIntent(record.intent)
          ? reduceFolderStateEnvelopeV2(before, record, reducerValidation)
          : reduceFileStateEnvelopeV2(before, record, reducerValidation);
        if (Object.keys(ancestorHashes).length > 0) {
          next = attachBaseAncestorHashesV2(
            before,
            next,
            checkpoint.baseUpserts,
            ancestorHashes,
            undefined,
            reducerValidation,
          );
        }
        if (next !== before) changed = true;
        reduced = next;
        committedAt = Math.max(committedAt, record.receipt!.completedAt);
      }
      if (!changed) {
        closeReduceRegion();
        return current;
      }
      // Both reducers return their input envelope unchanged when their derived
      // rows equal the committed ones (`sameFileState` / the folder reducers'
      // own `return envelope` early exits). Reaching this point therefore means
      // at least one remote node, file anchor or folder anchor row differs, and
      // every one of those rows is a content fact (only `commitSeq`,
      // `committedAt`, the delta cursor and the remote-entry bookkeeping keys
      // are volatile). The canonical whole-envelope comparison would answer
      // "changed" by construction, so the builder proves it instead of paying
      // two full-envelope canonicalizations per batch.
      commitOptions.contentFactsChanged = true;
      const candidate: SyncStateEnvelopeV2 = {
        ...reduced,
        meta: {
          ...reduced.meta,
          commitSeq: current.meta.commitSeq + 1,
          committedAt,
        },
      };
      const candidateValidateStartedAt = performance.now();
      validateEnvelope(candidate);
      candidateValidationMs = performance.now() - candidateValidateStartedAt;
      commitOptions.candidateValidated = true;
      closeReduceRegion();
      return candidate;
    }, commitOptions, breakdown);
    const v2CommitMs = Date.now() - v2CommitStartedAt;
    this.clearPendingV2AncestorContent(baseUpserts);
    const conflictRemovals = new Set(
      checkpoints.flatMap((checkpoint) => checkpoint.pendingConflictRemovals),
    );
    const deleteRemovals = new Set(
      checkpoints.flatMap((checkpoint) => checkpoint.pendingDeleteRemovals),
    );
    const folderIssuePaths = new Set(
      records
        .filter((record) => isFolderMutationIntent(record.intent))
        .map((record) => record.intent.path),
    );
    const reviewedSubtreeIssueRoots = records
      .filter((record) => isFolderMutationIntent(record.intent)
        && record.intent.reviewedSubtreeDelete !== undefined)
      .map((record) => record.intent.path);
    const folderMoveHintRemovals = new Set(
      checkpoints.flatMap((checkpoint) => checkpoint.folderMoveHintRemovals ?? []),
    );
    const fileMoveHintRemovals = new Set(
      checkpoints.flatMap((checkpoint) => checkpoint.fileMoveHintRemovals ?? []),
    );
    const ledgerClearStartedAt = Date.now();
    await this.commitPluginData((current) => {
      const recordIndexes = new Set(records.map((expected) => {
        const index = findUniqueMutationLedgerRecordIndex(
          current[KEY_MUTATION_LEDGER],
          expected.intent.operationId,
        );
        const active = index < 0
          ? null
          : this.prepareMutationRecoveryRecord(
              current[KEY_MUTATION_LEDGER][index],
              this.v2Envelope!.scope,
            );
        if (
          !active
          || JSON.stringify(active) !== JSON.stringify(expected)
        ) {
          throw new Error(
            `Mutation changed before checkpoint cleanup: ${expected.intent.operationId}`,
          );
        }
        return index;
      }));
      return {
        ...current,
        [KEY_PENDING_CONFLICTS]: current[KEY_PENDING_CONFLICTS].filter(
          (item) => !conflictRemovals.has(item.path),
        ),
        [KEY_PENDING_DELETES]: current[KEY_PENDING_DELETES].filter(
          (item) => !deleteRemovals.has(item.path),
        ),
        [KEY_PENDING_ISSUES]: current[KEY_PENDING_ISSUES].filter(
          (issue) => !folderIssuePaths.has(issue.path)
            && !reviewedSubtreeIssueRoots.some((root) =>
              isFolderIdentityPathAtOrBelow(issue.path, root)),
        ),
        [KEY_MUTATION_LEDGER]: current[KEY_MUTATION_LEDGER].filter(
          (_entry, index) => !recordIndexes.has(index),
        ),
        [KEY_LOCAL_FOLDER_MOVE_HINTS]: current[KEY_LOCAL_FOLDER_MOVE_HINTS].filter(
          (hint) => !folderMoveHintRemovals.has(hint.remoteId),
        ),
        [KEY_LOCAL_FILE_MOVE_HINTS]: current[KEY_LOCAL_FILE_MOVE_HINTS].filter(
          (hint) => !fileMoveHintRemovals.has(hint.remoteId),
        ),
        [KEY_LOCAL_FOLDER_DELETE_HINTS]: current[KEY_LOCAL_FOLDER_DELETE_HINTS].filter(
          (hint) => !folderMoveHintRemovals.has(hint.remoteId),
        ),
      };
    }, breakdown);
    const ledgerClearMs = Date.now() - ledgerClearStartedAt;
    breakdown.totalMs = performance.now() - totalPerfStartedAt;
    finaliseV2BuildBreakdown(breakdown);
    const roundedBreakdown = roundV2CommitBreakdown(breakdown);
    this.plugin.diag?.log?.("state", "v2 commit breakdown", {
      operations: records.length,
      ...roundedBreakdown,
    });
    return {
      operations: records.length,
      ancestorPublishMs,
      v2CommitMs,
      ledgerClearMs,
      totalMs: Date.now() - totalStartedAt,
      breakdown: roundedBreakdown,
    };
  }

  private assertIndependentMutationCheckpointBatch(
    records: readonly MutationLedgerEntryV1[],
  ): void {
    if (records.length <= 1) return;
    if (records.some(
      (record) => isFolderMutationIntent(record.intent) || record.manualResolution,
    )) {
      throw new Error(
        "Mutation checkpoint batches support only independent file operations",
      );
    }
    const pathOwners = new Map<string, string>();
    const remoteIdOwners = new Map<string, string>();
    for (const record of records) {
      const operationId = record.intent.operationId;
      const checkpoint = record.receipt!.checkpoint;
      const paths = new Set([
        record.intent.path,
        record.intent.sourcePath,
        ...checkpoint.baseUpserts.map((entry) => entry.path),
        ...checkpoint.baseRemovals,
        ...checkpoint.remoteUpserts.map((entry) => entry.path),
        ...checkpoint.remoteDeletes,
        ...checkpoint.pendingConflictRemovals,
        ...checkpoint.pendingDeleteRemovals,
      ].filter((path): path is string => Boolean(path)));
      for (const path of paths) {
        const key = path.toLowerCase();
        const owner = pathOwners.get(key);
        if (owner && owner !== operationId) {
          throw new Error(`Mutation checkpoint batch paths overlap: ${path}`);
        }
        pathOwners.set(key, operationId);
      }
      for (const remote of checkpoint.remoteUpserts) {
        const owner = remoteIdOwners.get(remote.driveId);
        if (owner && owner !== operationId) {
          throw new Error(
            `Mutation checkpoint batch remote identities overlap: ${remote.driveId}`,
          );
        }
        remoteIdOwners.set(remote.driveId, operationId);
      }
    }
  }

  // ---- Base Snapshot (per-file persistence) ----

  get baseSnapshot(): BaseFileEntry[] {
    const pathView = this.getV2PathView();
    if (pathView) return pathView.baseEntries;
    return Object.values(this.data[KEY_BASE_SNAPSHOT]);
  }

  getBaseEntry(path: string): BaseFileEntry | undefined {
    const pathView = this.getV2PathView();
    if (!pathView) return this.data[KEY_BASE_SNAPSHOT][path];
    if (this.baseEntryLookup?.view !== pathView) {
      const byPath = new Map<string, BaseFileEntry>();
      for (const entry of pathView.baseEntries) {
        // First match wins, exactly like `baseEntries.find(...)`.
        if (!byPath.has(entry.path)) byPath.set(entry.path, entry);
      }
      this.baseEntryLookup = { view: pathView, byPath };
    }
    return this.baseEntryLookup.byPath.get(path);
  }

  /** Update a single file's base entry immediately (per-file persistence) */
  async updateBaseEntry(entry: BaseFileEntry): Promise<void> {
    await this.upsertBaseEntries([entry]);
  }

  /** Update multiple base entries with a single persistence write. */
  async upsertBaseEntries(
    entries: BaseFileEntry[],
  ): Promise<Readonly<Record<string, string>>> {
    if (!this.v2Envelope) {
      throw new Error("Base state update requires an active V2 state controller");
    }
    const ancestorHashes = await this.publishPendingV2Ancestors(entries);
    await this.commitV2State((current) => attachBaseAncestorHashesV2(
      current,
      upsertBaseStateEnvelopeV2(current, entries),
      entries,
      ancestorHashes,
    ));
    this.clearPendingV2AncestorContent(entries);
    return ancestorHashes;
  }

  /**
   * Commit exact-content evidence, retire its false conflict, and drop the
   * now-stale plan review. The V2 state commit and the PluginData projection
   * are two separate persistence writes: a crash between them leaves the
   * committed evidence with the conflict row still pending.
   */
  async reconcileIdenticalConflict(entry: BaseFileEntry): Promise<void> {
    if (!this.v2Envelope) {
      throw new Error("Conflict reconciliation requires an active V2 state controller");
    }
    const ancestorHashes = await this.publishPendingV2Ancestors([entry]);
    const changed = await this.commitV2State((current) => attachBaseAncestorHashesV2(
      current,
      upsertBaseStateEnvelopeV2(current, [entry]),
      [entry],
      ancestorHashes,
    ));
    this.clearPendingV2AncestorContent([entry]);
    await this.commitPluginData((current) => {
      const hasPending = current[KEY_PENDING_CONFLICTS].some(
        (item) => item.path === entry.path,
      );
      if (!hasPending && !changed) return current;
      return {
        ...current,
        [KEY_PENDING_CONFLICTS]: hasPending
          ? current[KEY_PENDING_CONFLICTS].filter(
            (item) => item.path !== entry.path,
          )
          : current[KEY_PENDING_CONFLICTS],
        [KEY_PLAN_REVIEW_ACTIVE]: false,
        [KEY_PLAN_REVIEW_COUNTS]: null,
        [KEY_PLAN_REVIEW_ITEMS]: [],
        [KEY_PLAN_REVIEW_DIGEST]: "",
        [KEY_PLAN_REVIEW_SCOPE]: null,
        [KEY_PLAN_REVIEW_CANONICAL_IDENTITY]: null,
      };
    });
  }

  /** Remove a file from the base snapshot */
  async removeBaseEntry(path: string): Promise<void> {
    if (!this.v2Envelope) {
      throw new Error("Base state removal requires an active V2 state controller");
    }
    await this.commitV2State((current) =>
      removeBaseStateEnvelopeV2(current, [path]),
    );
    this.pendingV2AncestorContent.delete(path);
  }

  // ---- Base Content Cache (for three-way merge) ----

  /**
   * Text below the host config directory never needs an ancestor: automatic
   * text merge excludes the whole subtree, and the recovery UI does not expose
   * it. Without this gate every community-plugin bundle update writes another
   * 1–2 MiB ancestor that no reader can ever use.
   *
   * Use the live config dir instead of a hard-coded ".obsidian" (custom config
   * dirs are supported). Compare without case folding: on a case-sensitive
   * host a user folder named ".OBSIDIAN" is ordinary content, not config.
   */
  private isConfigDirAncestorPath(path: string): boolean {
    const configDir = getConfigDir(this.plugin.app.vault)
      .replace(/\\/g, "/")
      .replace(/\/+$/, "");
    if (configDir.length === 0) return false;
    const normalizedPath = path.replace(/\\/g, "/");
    return normalizedPath === configDir
      || normalizedPath.startsWith(`${configDir}/`);
  }

  cacheBaseContent(path: string, content: string | ArrayBuffer): void {
    if (!this.v2Envelope || !isTextFile(path)) return;
    if (this.isConfigDirAncestorPath(path)) return;
    const copy = typeof content === "string"
      ? content
      : content.slice(0);
    const size = typeof copy === "string"
      ? new TextEncoder().encode(copy).byteLength
      : copy.byteLength;
    if (size > 2 * 1024 * 1024) return;
    this.pendingV2AncestorContent.set(path, copy);
  }

  async getBaseContent(path: string): Promise<string | undefined> {
    if (!this.v2Envelope) return this.baseContentCache.get(path);
    const anchor = Object.values(this.v2Envelope.anchors.byAnchorId).find(
      (entry) => entry.lastPath === path,
    );
    if (
      !anchor?.ancestorHash
      || anchor.ancestorHash !== anchor.contentHash
      || !this.ancestorStoreV2
    ) return undefined;
    return (await this.ancestorStoreV2.getText(anchor.ancestorHash))
      ?? undefined;
  }

  /** Previous confirmed baselines for one path, newest first, within the
   *  retention window. The caller skips versions whose object is missing. */
  ancestorHistoryForPath(path: string): readonly SyncAncestorVersionV2[] {
    const anchor = Object.values(this.v2Envelope?.anchors.byAnchorId ?? {})
      .find((entry) => entry.lastPath === path);
    if (!anchor?.previousAncestorHashes) return [];
    const cutoff = Date.now() - ANCESTOR_HISTORY_RETENTION_MS;
    return anchor.previousAncestorHashes.filter(
      (version) => version.at >= cutoff,
    );
  }

  async getBaseContentByHash(hash: string): Promise<string | undefined> {
    if (!this.v2Envelope || !this.ancestorStoreV2) return undefined;
    return (await this.ancestorStoreV2.getText(hash)) ?? undefined;
  }

  /**
   * Best-effort, bounded backfill of ancestors for anchors whose local bytes
   * still exactly match the committed version.
   *
   * Several state paths publish an anchor without staging its content: the
   * V1→V2 migration, the unchanged-eTag reconcile, path-only convergence,
   * remote/corrupt recovery candidates, same-path folder fusion, released-file
   * fetch and restore. The merge and the recovery snapshot then silently lose
   * that file's local baseline. This runs after the round's checkpoints settle,
   * when the envelope is the round's final state.
   *
   * Only exact byte matches are accepted, so a conflict, a deleted/renamed
   * path, a released (cloud-only) file, a non-text/oversized file or a config-
   * directory file can never be backfilled. The ancestor-cleanup safety gate is
   * reused: an unresolved mutation, recovery hold, pending publication, active
   * plan review or pending ancestor defers the work to a later healthy round.
   */
  async backfillVerifiedAncestors(options?: {
    maxEntries?: number;
    maxBytes?: number;
    maxMs?: number;
  }): Promise<AncestorBackfillResultV1> {
    const empty: AncestorBackfillResultV1 = {
      candidates: 0,
      verified: 0,
      published: 0,
      bytes: 0,
      skippedReason: null,
    };
    const envelope = this.v2Envelope;
    if (!envelope) return { ...empty, skippedReason: "v2-unavailable" };
    // The released-path exclusion would silently become empty if this family is
    // unreadable; defer instead of backfilling a file the user is releasing.
    if (this.cloudOnlyRecordsCorruptThisLoad) {
      return { ...empty, skippedReason: "cloud-only-unreadable" };
    }
    const released = new Set(this.cloudOnlyPaths);
    const pendingConflictPaths = new Set(
      this.data[KEY_PENDING_CONFLICTS].map((item) => item.path),
    );
    const candidates = Object.values(envelope.anchors.byAnchorId)
      .filter((anchor) => {
        if (
          typeof anchor.ancestorHash === "string"
          && anchor.ancestorHash === anchor.contentHash
        ) return false;
        if (!anchor.lastPath || typeof anchor.remoteETag !== "string") return false;
        if (!isTextFile(anchor.lastPath)) return false;
        if (anchor.size > 2 * 1024 * 1024) return false;
        if (this.isConfigDirAncestorPath(anchor.lastPath)) return false;
        if (released.has(anchor.lastPath)) return false;
        if (pendingConflictPaths.has(anchor.lastPath)) return false;
        return true;
      })
      .sort((left, right) => left.lastPath.localeCompare(right.lastPath));
    if (candidates.length === 0) return empty;

    const skippedReason = await this.ancestorCleanupSkipReason();
    if (skippedReason) {
      return { ...empty, candidates: candidates.length, skippedReason };
    }

    const maxEntries = options?.maxEntries
      ?? (hostPlatformFacts.isMobileApp ? 64 : 200);
    const maxBytes = options?.maxBytes
      ?? (hostPlatformFacts.isMobileApp ? 8 * 1024 * 1024 : 16 * 1024 * 1024);
    const maxMs = options?.maxMs ?? 5000;
    const startedAt = Date.now();
    const adapter = this.plugin.app.vault.adapter;
    const entries: BaseFileEntry[] = [];
    let bytesRead = 0;
    for (const anchor of candidates) {
      if (
        entries.length >= maxEntries
        || bytesRead >= maxBytes
        || Date.now() - startedAt >= maxMs
      ) break;
      const eTag = anchor.remoteETag;
      if (typeof eTag !== "string") continue;
      let bytes: ArrayBuffer;
      try {
        bytes = await adapter.readBinary(anchor.lastPath);
      } catch {
        continue;
      }
      if (bytes.byteLength !== anchor.size) continue;
      if (bytesRead + bytes.byteLength > maxBytes) break;
      let hash: string;
      try {
        hash = await sha256Hex(bytes);
      } catch {
        continue;
      }
      if (hash !== anchor.contentHash) continue;
      bytesRead += bytes.byteLength;
      this.cacheBaseContent(anchor.lastPath, bytes);
      entries.push({
        path: anchor.lastPath,
        hash: anchor.contentHash,
        size: anchor.size,
        eTag,
      });
    }
    if (entries.length === 0) {
      return { ...empty, candidates: candidates.length };
    }
    try {
      const hashes = await this.publishPendingV2Ancestors(entries);
      if (Object.keys(hashes).length > 0) {
        await this.commitV2State((current) =>
          attachBaseAncestorHashesV2(current, current, entries, hashes));
      }
      this.clearPendingV2AncestorContent(entries);
      return {
        candidates: candidates.length,
        verified: entries.length,
        published: Object.keys(hashes).length,
        bytes: bytesRead,
        skippedReason: null,
      };
    } catch (error) {
      this.clearPendingV2AncestorContent(entries);
      throw error;
    }
  }

  private async publishPendingV2Ancestors(
    entries: readonly BaseFileEntry[],
  ): Promise<Readonly<Record<string, string>>> {
    if (!this.v2Envelope || entries.length === 0) return {};
    // Never publish an object while a background sweep is deciding what is
    // unreachable: the sweep would see the new object but not its commit yet.
    if (this.ancestorMaintenanceTask) {
      await this.ancestorMaintenanceTask.catch(() => undefined);
    }
    const store = this.ancestorStoreV2 ?? this.createAncestorStoreV2();
    this.ancestorStoreV2 = store;
    const hashes: Record<string, string> = {};
    for (const entry of entries) {
      const content = this.pendingV2AncestorContent.get(entry.path);
      if (content === undefined) continue;
      const bytes = typeof content === "string"
        ? new TextEncoder().encode(content).buffer
        : content;
      if (
        bytes.byteLength !== entry.size
        || await sha256Hex(bytes) !== entry.hash
      ) continue;
      try {
        const hash = await store.putText(bytes);
        if (hash === entry.hash) hashes[entry.path] = hash;
      } catch {
        // Ancestor availability is optional. Never attach a dangling hash or
        // roll back an otherwise proven common-state checkpoint.
      }
    }
    return hashes;
  }

  private clearPendingV2AncestorContent(
    entries: readonly BaseFileEntry[],
  ): void {
    for (const entry of entries) {
      this.pendingV2AncestorContent.delete(entry.path);
    }
  }

  /** Batch-remove multiple files from the base snapshot in a single save.
   *  ponytail: mirrors upsertBaseEntries — collect all paths, one persist. */
  async removeBaseEntries(paths: string[]): Promise<void> {
    if (!this.v2Envelope) {
      throw new Error("Base state removal requires an active V2 state controller");
    }
    await this.commitV2State((current) =>
      removeBaseStateEnvelopeV2(current, paths),
    );
    for (const path of paths) this.pendingV2AncestorContent.delete(path);
  }

  /** Replace the entire base snapshot (used after first sync or full scan sync) */
  async setBaseSnapshot(entries: BaseFileEntry[]): Promise<void> {
    if (!this.v2Envelope) {
      throw new Error("Base snapshot replacement requires an active V2 state controller");
    }
    const ancestorHashes = await this.publishPendingV2Ancestors(entries);
    await this.commitV2State((current) => attachBaseAncestorHashesV2(
      current,
      replaceBaseStateEnvelopeV2(current, entries),
      entries,
      ancestorHashes,
    ));
    this.clearPendingV2AncestorContent(entries);
  }

  // ---- Remote Snapshot / Delta ----

  get hasRemoteState(): boolean {
    if (this.v2Envelope) return true;
    return this.remoteState !== null;
  }

  get remoteSnapshot(): RemoteFileEntry[] {
    const pathView = this.getV2PathView();
    if (pathView) return pathView.remoteEntries;
    return Object.values(this.remoteState?.entries ?? {});
  }

  get remoteDeltaLink(): string | null {
    const pathView = this.getV2PathView();
    if (pathView) return pathView.deltaLink;
    return this.remoteState?.deltaLink ?? null;
  }

  get remoteFolders(): RemoteFolderEntry[] {
    const pathView = this.getV2PathView();
    if (pathView) return pathView.remoteFolders;
    return Object.values(this.remoteState?.folders ?? {});
  }

  get hasCompleteRemoteFolderIndex(): boolean {
    if (this.getV2PathView()) return true;
    return this.remoteState?.folderIndexComplete === true;
  }

  /**
   * True only when the committed remote index is known to enumerate the whole
   * scope. A path absent from an incomplete index proves nothing, so callers
   * that want to call a cloud copy "gone" must gate on this.
   */
  get hasCompleteRemoteFileIndex(): boolean {
    if (this.getV2PathView()) {
      return this.v2Envelope?.remoteIndex.complete === true;
    }
    // V1 keeps no completeness flag; a persisted snapshot is the only signal.
    // Released files are a V2-path feature, so this branch is a safe fallback.
    return this.remoteState !== null;
  }

  /**
   * Freeze the capability-free cloud folder facts that the existing exclusion
   * picker may show for one modal session. Active V2 uses only the complete
   * committed identity tree. A public-1.1.3 migration uses only the exact
   * durable candidate whose source digest and reviewed authorization still
   * match at read time.
   */
  async createSyncExclusionFolderSnapshot(
    currentAccountId: string,
  ): Promise<SyncExclusionFolderSnapshot> {
    const hadPendingReview = this.planReviewActive;
    const empty = (): SyncExclusionFolderSnapshot => ({
      hadPendingReview,
      remoteFolderPaths: [],
    });
    if (
      !currentAccountId
      || this.v2StateLoadBlock
      || this.mutationLedgerCorrupt
      || this.mutationRecoveryQuarantineCorrupt
      || (
        this.boundAccountId.length > 0
        && this.boundAccountId !== currentAccountId
      )
    ) {
      return empty();
    }

    const migrationHold = this.activeV2MigrationHold;
    if (migrationHold) {
      const authorization = this.planReviewAuthorization;
      if (
        !authorization
        || authorization.reviewKind !== migrationHoldReviewKindV2(migrationHold)
        || migrationHold.scope.accountId !== currentAccountId
        || !await this.isCurrentV2MigrationAuthorization({
          authorization,
          candidate: migrationHold.candidate,
          canonicalIdentity: migrationHold.canonicalIdentity,
        })
      ) {
        return empty();
      }
      const currentHold = this.activeV2MigrationHold;
      if (
        !currentHold
        || currentHold.revision !== authorization.revision
        || !sameCanonicalPlanIdentityV2(
          currentHold.canonicalIdentity,
          authorization.canonicalIdentity,
        )
      ) {
        return empty();
      }
      try {
        return {
          hadPendingReview,
          remoteFolderPaths: projectStatePathViewV2(
            currentHold.candidate,
          ).remoteFolders.map((folder) => folder.path),
        };
      } catch {
        return empty();
      }
    }

    const pathView = this.getV2PathView();
    if (
      !this.v2Envelope
      || !pathView
      || this.v2Envelope.remoteIndex.complete !== true
      || this.v2Envelope.scope.accountId !== currentAccountId
      || this.v2Envelope.remoteScopeRecovery
    ) {
      return empty();
    }
    if (hadPendingReview) {
      const authorization = this.planReviewAuthorization;
      if (
        !authorization?.canonicalIdentity
        || authorization.reviewKind !== undefined
        || !sameSyncScope(authorization.scope, this.v2Envelope.scope)
        || authorization.canonicalIdentity.sourceCommitSeq
          !== this.v2Envelope.meta.commitSeq
      ) {
        return empty();
      }
    }
    return {
      hadPendingReview,
      remoteFolderPaths: pathView.remoteFolders.map(
        (folder) => folder.path,
      ),
    };
  }

  get remoteScope(): SyncScope | null {
    const pathView = this.getV2PathView();
    if (pathView) return pathView.scope;
    return this.remoteState?.scope ?? null;
  }

  getCommunityPluginManifestObservations():
    CommunityPluginManifestObservationV1[] {
    return structuredClone(
      this.data[KEY_COMMUNITY_PLUGIN_MANIFEST_OBSERVATIONS],
    );
  }

  async setCommunityPluginManifestObservations(
    observations: readonly Readonly<CommunityPluginManifestObservationV1>[],
  ): Promise<void> {
    const next = await readCommunityPluginManifestObservations(observations);
    if (next.length !== observations.length) {
      throw new Error("Community plugin manifest observation is invalid");
    }
    await this.commitPluginData((current) =>
      JSON.stringify(current[KEY_COMMUNITY_PLUGIN_MANIFEST_OBSERVATIONS])
        === JSON.stringify(next)
        ? current
        : {
            ...current,
            [KEY_COMMUNITY_PLUGIN_MANIFEST_OBSERVATIONS]: next,
          },
    );
  }

  getRemoteCommunityPluginCatalog(): RemoteCommunityPluginCatalogV1 | null {
    const current = this.data[KEY_REMOTE_COMMUNITY_PLUGIN_CATALOG];
    return current ? structuredClone(current) : null;
  }

  async setRemoteCommunityPluginCatalog(
    catalog: Readonly<RemoteCommunityPluginCatalogV1>,
  ): Promise<void> {
    const next = await readRemoteCommunityPluginCatalog(catalog);
    if (!next) throw new Error("Remote community-plugin catalog is invalid");
    await this.commitPluginData((current) =>
      JSON.stringify(current[KEY_REMOTE_COMMUNITY_PLUGIN_CATALOG])
          === JSON.stringify(next)
        ? current
        : {
            ...current,
            [KEY_REMOTE_COMMUNITY_PLUGIN_CATALOG]: next,
          },
    );
  }

  getCommunityPluginAdoptionMemory(): CommunityPluginAdoptionMemoryV1 {
    const stored = this.data[KEY_COMMUNITY_PLUGIN_ADOPTION_MEMORY];
    return stored
      ? structuredClone(stored)
      : createEmptyCommunityPluginAdoptionMemory();
  }

  async updateCommunityPluginAdoptionMemory(
    memory: Readonly<CommunityPluginAdoptionMemoryV1>,
  ): Promise<void> {
    const next = readCommunityPluginAdoptionMemory(
      memory,
      this.plugin.manifest.id,
    );
    await this.commitPluginData((current) =>
      JSON.stringify(current[KEY_COMMUNITY_PLUGIN_ADOPTION_MEMORY])
        === JSON.stringify(next)
        ? current
        : {
            ...current,
            [KEY_COMMUNITY_PLUGIN_ADOPTION_MEMORY]: next,
          },
    );
  }

  getCloudBootstrapPublicationCheckpointV2():
    CloudBootstrapPublicationCheckpointV2 | null {
    const current = this.data[KEY_CLOUD_BOOTSTRAP_CHECKPOINT_V2];
    return current ? { ...current, scope: { ...current.scope } } : null;
  }

  async setCloudBootstrapPublicationCheckpointV2(
    checkpoint: Readonly<CloudBootstrapPublicationCheckpointV2> | null,
  ): Promise<void> {
    const next = checkpoint
      ? readCloudBootstrapPublicationCheckpointV2(checkpoint)
      : null;
    if (checkpoint && !next) {
      throw new Error("Cloud bootstrap publication checkpoint is invalid");
    }
    await this.commitPluginData((current) =>
      JSON.stringify(current[KEY_CLOUD_BOOTSTRAP_CHECKPOINT_V2])
        === JSON.stringify(next)
        ? current
        : {
            ...current,
            [KEY_CLOUD_BOOTSTRAP_CHECKPOINT_V2]: next,
          },
    );
  }

  async setRemoteState(
    entries: RemoteFileEntry[],
    deltaLink: string | null,
    scope: SyncScope | null = null,
    folders: RemoteFolderEntry[] = [],
    options: {
      bindPathOnlyAnchorsFromRemovedRemote?: boolean;
      /** Provider-side live check for only the candidate old ids. Any id not
       *  returned as absent stays unbound. */
      confirmAbsentRemoteIds?: (
        remoteIds: readonly string[],
      ) => Promise<ReadonlySet<string>>;
    } = {},
  ): Promise<void> {
    const current = this.v2Envelope;
    if (!current) {
      throw new Error("Remote state replacement requires an active V2 state controller");
    }
    if (!scope) throw new Error("V2 remote state requires a complete sync scope");
    let confirmedAbsentRemoteIds: ReadonlySet<string> | undefined;
    if (options.bindPathOnlyAnchorsFromRemovedRemote === true) {
      const projection = projectStatePathViewV2(current);
      const candidates = collectPathOnlyFileAnchorRemovalCandidatesV2({
        anchors: current.anchors.byAnchorId,
        previousRemoteEntries: projection.remoteEntries,
        nextRemoteEntries: entries,
        nextRemoteFolderPaths: folders.map((folder) => folder.path),
        nextRemoteFolderIds: folders.map((folder) => folder.driveId),
        folderAnchors: Object.values(current.folderAnchors?.byAnchorId ?? {}),
      });
      const remoteIds = [
        ...new Set(candidates.map((candidate) => candidate.remoteId)),
      ];
      confirmedAbsentRemoteIds = new Set<string>();
      if (remoteIds.length > 0 && options.confirmAbsentRemoteIds) {
        try {
          const confirmed = await options.confirmAbsentRemoteIds(remoteIds);
          // Only the candidate ids requested above may be accepted as proven
          // absent; an unexpected extra id cannot widen the binding set.
          confirmedAbsentRemoteIds = new Set(
            remoteIds.filter((remoteId) => confirmed.has(remoteId)),
          );
        } catch (error) {
          this.plugin.diag?.warn(
            "state",
            "path-only anchor removal live check failed — leaving candidate remote ids unbound",
            { candidates: remoteIds.length, error: describeError(error), mutations: 0 },
          );
        }
      }
    }
    await this.commitV2State((latest) =>
      replaceRemoteStateEnvelopeV2(latest, {
        entries,
        folders,
        deltaLink,
        scope,
        ...(options.bindPathOnlyAnchorsFromRemovedRemote === true
          ? {
              bindPathOnlyAnchorsFromRemovedRemote: true,
              confirmedAbsentRemoteIds: confirmedAbsentRemoteIds ?? new Set<string>(),
            }
          : {}),
      }),
      {
        classifyContentFacts: (previous, candidate) =>
          previous.remoteIndex.schemaVersion
            !== candidate.remoteIndex.schemaVersion
          || candidate.anchors !== previous.anchors
          || candidate.folderAnchors !== previous.folderAnchors
          || !remoteIndexNodesEqualV2(
            previous.remoteIndex,
            candidate.remoteIndex,
          ),
      },
    );
  }

  async clearRemoteState(): Promise<void> {
    if (this.v2StateLoadBlock) {
      throw new Error("Cannot change remote state while V2 load recovery is unresolved");
    }
    if (!this.v2Envelope) {
      throw new Error("Remote state clearing requires an active V2 state controller");
    }
    await this.commitV2State((current) =>
      replaceRemoteStateEnvelopeV2(current, {
        entries: [],
        folders: [],
        deltaLink: null,
        scope: current.scope,
      }),
    );
  }

  /**
   * Persisted progress of a partially-read remote enumeration (join 弱网
   * 「稍后重试」案C, 2026-09-19). Pure regenerable cache in runtime/cache: any
   * absence, corruption or staleness degrades to a full re-read — never to
   * wrong data — so reads are fail-open and writes are best-effort from the
   * caller. Scope/TTL validation lives with the executor, which owns the
   * enumeration session.
   *
   * The durable shape is an append-only JSONL page journal (2026-12-04):
   * loading replays every complete page; a legacy whole-object JSON file is
   * accepted once and upgraded on the next append.
   */
  async getRemoteEnumCheckpoint(): Promise<RemoteEnumCheckpoint | null> {
    try {
      const adapter = this.plugin.app.vault.adapter;
      const path = this.bookPaths().remoteEnumCheckpointFile;
      if (!await adapter.exists(path)) return null;
      const raw = await adapter.read(path);
      const legacy = parseLegacyRemoteEnumCheckpoint(raw);
      if (legacy) {
        // An upgrade can resume from the old whole-object shape once; the
        // next append converts it to the journal.
        this.remoteEnumJournalReady.delete(path);
        return legacy;
      }
      const journal = parseRemoteEnumJournal(raw);
      if (journal) {
        this.remoteEnumJournalReady.add(path);
        return journal;
      }
      this.remoteEnumJournalReady.delete(path);
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Append one successfully enumerated page.
   *
   * The journal is a header line plus one line per page, so total written
   * bytes stay linear in the number of items instead of re-serializing every
   * item already seen on each page. The first call (or the first call after
   * upgrading a legacy checkpoint) writes one snapshot line containing the
   * items accumulated so far; the caller passes the same session it would
   * have given to `saveRemoteEnumCheckpoint`, so no page is lost.
   */
  async appendRemoteEnumPage(
    checkpoint: RemoteEnumCheckpoint,
    page: RemoteEnumCheckpointPage,
  ): Promise<void> {
    const adapter = this.plugin.app.vault.adapter;
    const paths = this.bookPaths();
    try {
      await adapter.mkdir(paths.tmpDir).catch(() => {});
      await adapter.mkdir(`${paths.tmpDir}/cache`).catch(() => {});
    } catch {
      // Directory creation is best-effort; adapter writes re-report real errors.
    }
    if (typeof adapter.append !== "function") {
      await this.saveRemoteEnumCheckpoint(checkpoint);
      return;
    }
    const path = paths.remoteEnumCheckpointFile;
    if (!this.remoteEnumJournalReady.has(path)) {
      const snapshotWritten = await this.initializeRemoteEnumJournal(
        adapter,
        path,
        checkpoint,
      );
      this.remoteEnumJournalReady.add(path);
      // The snapshot already contains the current page; appending it again
      // would duplicate its items on replay.
      if (snapshotWritten) return;
    }
    await adapter.append(
      path,
      `${JSON.stringify({
        nextUrl: page.nextUrl,
        updatedAt: page.updatedAt,
        values: page.values,
      })}\n`,
    );
  }

  /** Materialize header + accumulated snapshot unless the file is already a
   *  readable journal. Returns true when the snapshot itself is the current
   *  page's durable record. */
  private async initializeRemoteEnumJournal(
    adapter: DataAdapter,
    path: string,
    checkpoint: RemoteEnumCheckpoint,
  ): Promise<boolean> {
    let raw: string | null = null;
    try {
      if (await adapter.exists(path)) raw = await adapter.read(path);
    } catch {
      raw = null;
    }
    if (raw && parseRemoteEnumJournal(raw)) return false;
    const header = {
      kind: REMOTE_ENUM_JOURNAL_KIND,
      schemaVersion: REMOTE_ENUM_JOURNAL_SCHEMA_VERSION,
      scopeFingerprint: checkpoint.scopeFingerprint,
      startedAt: checkpoint.startedAt,
    };
    const snapshot = {
      nextUrl: checkpoint.nextUrl,
      updatedAt: checkpoint.updatedAt,
      values: checkpoint.items,
    };
    await adapter.write(path, `${JSON.stringify(header)}\n${JSON.stringify(snapshot)}\n`);
    return true;
  }

  async saveRemoteEnumCheckpoint(checkpoint: RemoteEnumCheckpoint): Promise<void> {
    const adapter = this.plugin.app.vault.adapter;
    const paths = this.bookPaths();
    try {
      await adapter.mkdir(paths.tmpDir).catch(() => {});
      await adapter.mkdir(`${paths.tmpDir}/cache`).catch(() => {});
    } catch {
      // Directory creation is best-effort; adapter.write re-reports real errors.
    }
    await adapter.write(paths.remoteEnumCheckpointFile, JSON.stringify(checkpoint));
    this.remoteEnumJournalReady.delete(paths.remoteEnumCheckpointFile);
  }

  async clearRemoteEnumCheckpoint(): Promise<void> {
    try {
      const adapter = this.plugin.app.vault.adapter;
      const path = this.bookPaths().remoteEnumCheckpointFile;
      if (await adapter.exists(path)) await adapter.remove(path);
      this.remoteEnumJournalReady.delete(path);
    } catch {
      // A leftover checkpoint is harmless (fail-open cache); removal is
      // best-effort so a reset/upgrade path never blocks on it.
    }
  }

  /**
   * Device-local token for the WebDAV manifest fast path.
   *
   * This is not authority: it only says which committed remote index and
   * control observation the last complete verification produced. Any read,
   * parse or validation failure returns null and makes the executor fall back
   * to a real scan.
   */
  async getWebDavRemoteSnapshotCache(): Promise<WebDavRemoteSnapshotCacheV1 | null> {
    try {
      const adapter = this.plugin.app.vault.adapter;
      const path = this.bookPaths().remoteSnapshotCacheFile;
      if (!await adapter.exists(path)) return null;
      return parseWebDavRemoteSnapshotCache(await adapter.read(path));
    } catch {
      return null;
    }
  }

  async saveWebDavRemoteSnapshotCache(
    cache: WebDavRemoteSnapshotCacheV1,
  ): Promise<void> {
    const adapter = this.plugin.app.vault.adapter;
    const paths = this.bookPaths();
    try {
      await adapter.mkdir(paths.tmpDir).catch(() => {});
      await adapter.mkdir(`${paths.tmpDir}/cache`).catch(() => {});
    } catch {
      // Directory creation is best-effort; adapter.write re-reports real errors.
    }
    await adapter.write(
      paths.remoteSnapshotCacheFile,
      serializeWebDavRemoteSnapshotCache(cache),
    );
  }

  async clearWebDavRemoteSnapshotCache(): Promise<void> {
    try {
      const adapter = this.plugin.app.vault.adapter;
      const path = this.bookPaths().remoteSnapshotCacheFile;
      if (await adapter.exists(path)) await adapter.remove(path);
    } catch {
      // A leftover token is harmless; the executor revalidates it every round.
    }
  }

  /** Commit a device-local sync-path change through the shared PluginData writer.
   *  Durable base history is preserved; stale review state and out-of-scope
   *  pending items are retired in the same physical write as the settings. */
  async commitSyncPathSettingsChange(
    isPathInScope: (path: string) => boolean,
    persistSettings: (data: Record<string, unknown>) => void,
    _selectedCommunityPluginIds?: readonly string[],
    scopeChange?: Readonly<SyncPathSettingsScopeChangeV1>,
  ): Promise<void> {
    const retainedScopeExit =
      scopeChange?.retainedMutationRecoveryScopeExit ?? [];
    const allowsRetainedScopeExit = this
      .isExactRetainedMutationRecoveryScopeExit(
        this.data,
        retainedScopeExit,
        isPathInScope,
      );
    const allowsUnrelatedScopeChange = retainedScopeExit.length === 0
      && this.isExactRetainedMutationRecoveryInScope(
        this.data,
        isPathInScope,
      );
    const retainedInScopeRecovery = allowsUnrelatedScopeChange
      ? structuredClone(this.mutationLedger)
      : [];
    if (
      this.v2StateLoadBlock
      || this.mutationLedgerCorrupt
      || this.mutationRecoveryQuarantineCorrupt
      || (this.mutationLedger.length > 0
        && !allowsRetainedScopeExit
        && !allowsUnrelatedScopeChange)
    ) {
      throw new SyncPathMutationRecoveryError();
    }
    const sourceEnvelope = this.v2Envelope;
    const sourceFoldersByPath = new Map(
      this.remoteFolders.map((folder) => [folder.path, folder]),
    );
    const sourceFolderAnchors = sourceEnvelope?.folderAnchors
      ? Object.values(sourceEnvelope.folderAnchors.byAnchorId)
      : [];
    const expandedFolderEntries = scopeChange && sourceEnvelope
      && sourceEnvelope.remoteIndex.complete === true
      ? [...new Set(scopeChange.expandedFolderPaths)]
          .map((path) => sourceFoldersByPath.get(path))
          .filter((folder): folder is RemoteFolderEntry => Boolean(folder))
      : [];
    const expandedFolders = expandedFolderEntries
      .filter((folder) => !sourceFolderAnchors.some(
        (anchor) =>
          anchor.remoteId === folder.driveId
          && anchor.lastPath === folder.path
          && anchor.parentRemoteId === folder.parentId,
      ))
      .sort(compareRemoteFolderPath);
    // inspectSyncScopeExpansion fingerprints the envelope while omitting the
    // authorized folders it finds exactly anchored. Mirror that basis here:
    // with a folder-scope transition those folders materialize back into the
    // authorized set, so an unsymmetrized fingerprint always reads as stale
    // and silently kills the required complete remote rebuild.
    const expansionOmittedAnchorIds = new Set(
      (scopeChange?.folderScopeTransition
        ? expandedFolderEntries
        : []
      ).filter((folder) => sourceFolderAnchors.some(
        (anchor) =>
          anchor.remoteId === folder.driveId
          && anchor.lastPath === folder.path
          && anchor.parentRemoteId === folder.parentId,
      )).map((folder) => folder.driveId),
    );
    const sourceAnchorFingerprint = sourceEnvelope
      ? await syncScopeExpansionAnchorFingerprint(
          sourceEnvelope,
          expansionOmittedAnchorIds,
        )
      : "";
    const scopeExpansionSource = sourceEnvelope
      && sourceEnvelope.remoteIndex.complete === true
      ? {
          scope: { ...sourceEnvelope.scope },
          commitSeq: sourceEnvelope.meta.commitSeq,
          lifecycleEpoch: sourceEnvelope.meta.lifecycleEpoch,
          anchorFingerprint: sourceAnchorFingerprint,
        }
      : null;
    const nextRevision = scopeChange
      ? this.data[KEY_SYNC_PATH_SETTINGS_REVISION] + 1
      : this.data[KEY_SYNC_PATH_SETTINGS_REVISION];
    const newScopeExpansion: SyncScopeExpansionMarkerV1 | null =
      scopeChange
      && scopeExpansionSource
      && (
        expandedFolders.length > 0
        || scopeChange.requiresCompleteRemoteIdentitySnapshot === true
      )
        ? {
            version: 1,
            kind: "sync-scope-expansion",
            revision: nextRevision,
            previousSettingsFingerprint:
              scopeChange.previousSettingsFingerprint,
            targetSettingsFingerprint:
              scopeChange.targetSettingsFingerprint,
            source: scopeExpansionSource,
            folders: expandedFolders.map((folder) => ({ ...folder })),
            ...(scopeChange.folderScopeTransition
              ? {
                  folderScopeTransition: {
                    previous: structuredClone(
                      scopeChange.folderScopeTransition.previous,
                    ),
                    target: structuredClone(
                      scopeChange.folderScopeTransition.target,
                    ),
                  },
                }
              : {}),
            requiresCompleteRemoteIdentitySnapshot:
              scopeChange.requiresCompleteRemoteIdentitySnapshot === true,
            createdAt: scopeChange.now ?? Date.now(),
          }
        : null;
    await this.commitPluginData((current) => {
      if (
        retainedScopeExit.length > 0
        && !this.isExactRetainedMutationRecoveryScopeExit(
          current,
          retainedScopeExit,
          isPathInScope,
        )
      ) {
        throw new SyncPathMutationRecoveryError(
          "Mutation changed before sync scope exit checkpoint",
        );
      }
      if (
        retainedInScopeRecovery.length > 0
        && current[KEY_MUTATION_LEDGER].length > 0
        && (!sameMutationLedger(
          current[KEY_MUTATION_LEDGER],
          retainedInScopeRecovery,
        ) || !this.isExactRetainedMutationRecoveryInScope(
          current,
          isPathInScope,
        ))
      ) {
        throw new SyncPathMutationRecoveryError(
          "Mutation changed before unrelated sync scope checkpoint",
        );
      }
      const retiredLocalFolderMoveHintRemoteIds = new Set(
        scopeChange?.retireLocalFolderMoveHintRemoteIds ?? [],
      );
      const scopeExpansion = scopeChange
        ? composeSyncScopeExpansionMarker({
            existing: current[KEY_SYNC_SCOPE_EXPANSION],
            next: newScopeExpansion,
            source: scopeExpansionSource,
            scopeChange,
            currentRevision: current[KEY_SYNC_PATH_SETTINGS_REVISION],
            currentSettingsFingerprint:
              current[KEY_SYNC_PATH_SETTINGS_FINGERPRINT],
            nextRevision,
          })
        : current[KEY_SYNC_SCOPE_EXPANSION];
      const next: PluginData = {
        ...current,
        [KEY_PENDING_CONFLICTS]: current[KEY_PENDING_CONFLICTS].filter(
          (item) => isPathInScope(item.path),
        ),
        [KEY_PENDING_DELETES]: current[KEY_PENDING_DELETES].filter(
          (item) => isPathInScope(item.path),
        ),
        [KEY_PENDING_ISSUES]: current[KEY_PENDING_ISSUES].filter(
          (item) => isPathInScope(item.path),
        ),
        [KEY_PLAN_REVIEW_ACTIVE]: false,
        [KEY_PLAN_REVIEW_COUNTS]: null,
        [KEY_PLAN_REVIEW_ITEMS]: [],
        [KEY_PLAN_REVIEW_DIGEST]: "",
        [KEY_PLAN_REVIEW_REVISION]: current[KEY_PLAN_REVIEW_REVISION] + 1,
        [KEY_PLAN_REVIEW_SCOPE]: null,
        [KEY_PLAN_REVIEW_CANONICAL_IDENTITY]: null,
        [KEY_LOCAL_FOLDER_MOVE_HINTS]:
          retiredLocalFolderMoveHintRemoteIds.size === 0
            ? current[KEY_LOCAL_FOLDER_MOVE_HINTS]
            : current[KEY_LOCAL_FOLDER_MOVE_HINTS].filter(
                (hint) =>
                  !retiredLocalFolderMoveHintRemoteIds.has(hint.remoteId),
              ),
        [KEY_LOCAL_FILE_MOVE_HINTS]:
          retiredLocalFolderMoveHintRemoteIds.size === 0
            ? current[KEY_LOCAL_FILE_MOVE_HINTS]
            : current[KEY_LOCAL_FILE_MOVE_HINTS].filter(
                (hint) =>
                  !retiredLocalFolderMoveHintRemoteIds.has(hint.remoteId),
              ),
        [KEY_LOCAL_FOLDER_DELETE_HINTS]:
          retiredLocalFolderMoveHintRemoteIds.size === 0
            ? current[KEY_LOCAL_FOLDER_DELETE_HINTS]
            : current[KEY_LOCAL_FOLDER_DELETE_HINTS].filter(
                (hint) =>
                  !retiredLocalFolderMoveHintRemoteIds.has(hint.remoteId),
              ),
        ...(scopeChange
          ? {
              [KEY_SYNC_PATH_SETTINGS_REVISION]: nextRevision,
              [KEY_SYNC_PATH_SETTINGS_FINGERPRINT]:
                scopeChange.targetSettingsFingerprint,
              [KEY_SYNC_SCOPE_EXPANSION]: scopeExpansion,
            }
          : {}),
      };
      persistSettings(next as unknown as Record<string, unknown>);
      return next;
    });
  }

  get syncPathSettingsFingerprint(): string {
    return this.data[KEY_SYNC_PATH_SETTINGS_FINGERPRINT];
  }

  private isExactRetainedMutationRecoveryScopeExit(
    data: Readonly<PluginData>,
    expectedRecords: readonly Readonly<MutationLedgerEntryV1>[],
    isPathInScope: (path: string) => boolean,
  ): boolean {
    if (
      expectedRecords.length === 0
      || !this.v2Envelope
      || this.legacyStateAllowed
      || data[KEY_PUBLIC_MUTATION_LEDGER].length > 0
      || !sameMutationLedger(
        data[KEY_MUTATION_LEDGER],
        expectedRecords,
      )
    ) return false;
    const operationIds = new Set<string>();
    return expectedRecords.every((record) => {
      const intent = record.intent;
      if (
        isFolderMutationIntent(intent)
        || intent.version !== 1
        || intent.action !== "upload"
        || intent.sourcePath !== undefined
        || intent.stateEffect !== undefined
        || !intent.expectedLocal.exists
        || record.receipt !== null
        || record.manualResolution !== undefined
        || !sameSyncScope(intent.scope, this.v2Envelope!.scope)
        || operationIds.has(intent.operationId)
        || isPathInScope(intent.path)
      ) return false;
      operationIds.add(intent.operationId);
      return true;
    });
  }

  /**
   * Permit a settings transaction to pass an unresolved ordinary file
   * mutation only when the target scope still includes every path protected by
   * that exact ledger. Folder, bundle and manual-settlement transactions keep
   * their existing global settings lock until their dedicated owner settles.
   */
  private isExactRetainedMutationRecoveryInScope(
    data: Readonly<PluginData>,
    isPathInScope: (path: string) => boolean,
  ): boolean {
    const records = data[KEY_MUTATION_LEDGER];
    if (
      records.length === 0
      || !this.v2Envelope
      || this.legacyStateAllowed
      || data[KEY_PUBLIC_MUTATION_LEDGER].length > 0
    ) return false;
    const operationIds = new Set<string>();
    return records.every((record) => {
      const intent = record.intent;
      if (
        intent.version !== 1
        || intent.stateEffect !== undefined
        || record.manualResolution !== undefined
        || !sameSyncScope(intent.scope, this.v2Envelope!.scope)
        || operationIds.has(intent.operationId)
        || !isPathInScope(intent.path)
        || (intent.sourcePath !== undefined
          && !isPathInScope(intent.sourcePath))
      ) return false;
      operationIds.add(intent.operationId);
      return true;
    });
  }

  get activeSyncScopeExpansion(): SyncScopeExpansionMarkerV1 | null {
    const marker = this.data[KEY_SYNC_SCOPE_EXPANSION];
    return marker ? structuredClone(marker) : null;
  }

  async prepareSyncScopeExpansion(
    scope: Readonly<SyncScope>,
  ): Promise<SyncScopeExpansionPreparation> {
    const marker = this.data[KEY_SYNC_SCOPE_EXPANSION];
    if (!marker) {
      this.lastScopeExpansionMarkerObserved = false;
      return { status: "none" };
    }
    this.lastScopeExpansionMarkerObserved = true;
    const state = await this.inspectSyncScopeExpansion(marker, scope);
    if (
      state === "drifted"
      && this.scopeExpansionRequirementStillInForce(marker, scope)
    ) {
      // The marker drifted (another state commit changed the anchor
      // fingerprint, or the envelope went backwards), but the settings that
      // demanded a complete remote snapshot are still in force. Keep the
      // requirement and let this round rebuild the index instead of planning
      // against the previous scope's one.
      this.plugin.diag?.warn(
        "state",
        "device-local sync scope expansion marker drifted; keeping its required complete remote snapshot",
        {
          revision: marker.revision,
          requiresCompleteRemoteIdentitySnapshot: true,
          mutations: 0,
        },
      );
      return (await this.scopeExpansionBlockedByUnsettledState())
        ? { status: "blocked", revision: marker.revision }
        : { status: "ready", revision: marker.revision };
    }
    if (
      state === "already-applied"
      || state === "stale"
      || state === "drifted"
    ) {
      if (state === "stale" || state === "drifted") {
        // A silent retire here previously hid the one defect shape where a
        // required complete remote rebuild was dropped without any trace.
        this.plugin.diag?.warn(
          "state",
          state === "stale"
            ? "device-local sync scope expansion marker retired as stale before its consuming round"
            : "device-local sync scope expansion marker retired after drifting; no complete snapshot was owed",
          {
            revision: marker.revision,
            requiresCompleteRemoteIdentitySnapshot:
              marker.requiresCompleteRemoteIdentitySnapshot === true,
            mutations: 0,
          },
        );
      }
      await this.clearSyncScopeExpansion(marker.revision);
      return { status: "none" };
    }
    return state === "blocked"
      ? { status: "blocked", revision: marker.revision }
      : { status: "ready", revision: marker.revision };
  }

  async acceptSyncScopeExpansionFolders(input: {
    expectedRevision: number;
    scope: Readonly<SyncScope>;
    localFiles: readonly LocalFileEntry[];
    localFolders: readonly LocalFolderEntry[];
    localFolderScanComplete: boolean;
    remoteIdentityComplete: boolean;
    sourceBoundCommunityPluginJoinRoots?: readonly Readonly<{
      path: string;
      remoteId: string;
    }>[];
    now?: number;
  }): Promise<SyncScopeExpansionAcceptance> {
    const marker = this.data[KEY_SYNC_SCOPE_EXPANSION];
    if (!marker || marker.revision !== input.expectedRevision) {
      return { status: "none", accepted: 0 };
    }
    const state = await this.inspectSyncScopeExpansion(marker, input.scope);
    if (state === "blocked") return { status: "blocked", accepted: 0 };
    if (state === "already-applied") {
      await this.clearSyncScopeExpansion(marker.revision);
      return { status: "accepted", accepted: 0 };
    }
    if (state === "stale" || state === "drifted") {
      if (
        state === "drifted"
        && this.scopeExpansionRequirementStillInForce(marker, input.scope)
      ) {
        // Drifted marker with the settings unchanged: its only remaining debt
        // is the complete remote snapshot. Settle that debt with this round's
        // complete facts instead of dropping the requirement.
        if (await this.scopeExpansionBlockedByUnsettledState()) {
          return { status: "blocked", accepted: 0 };
        }
        if (!input.localFolderScanComplete || !input.remoteIdentityComplete) {
          return { status: "blocked", accepted: 0 };
        }
        await this.clearSyncScopeExpansion(marker.revision);
        return { status: "accepted", accepted: 0 };
      }
      await this.clearSyncScopeExpansion(marker.revision);
      return { status: "stale", accepted: 0 };
    }
    if (!input.localFolderScanComplete || !input.remoteIdentityComplete) {
      return { status: "blocked", accepted: 0 };
    }

    const envelope = this.v2Envelope;
    if (!envelope) {
      await this.clearSyncScopeExpansion(marker.revision);
      return { status: "stale", accepted: 0 };
    }
    const authorizedFolders = materializeSyncScopeExpansionFolders(
      marker,
      envelope,
    );
    const acceptanceFolders = materializeSourceBoundScopeExpansionFolders(
      marker,
      envelope,
      authorizedFolders,
      input.localFolders,
      input.sourceBoundCommunityPluginJoinRoots ?? [],
    );
    if (!acceptanceFolders) {
      await this.clearSyncScopeExpansion(marker.revision);
      return { status: "stale", accepted: 0 };
    }
    if (
      marker.requiresCompleteRemoteIdentitySnapshot
      && authorizedFolders.length === 0
    ) {
      await this.clearSyncScopeExpansion(marker.revision);
      return { status: "accepted", accepted: 0 };
    }
    const reduced = acceptScopeExpansionFolderAnchorsV2({
      envelope,
      localFiles: input.localFiles,
      localFolders: input.localFolders,
      localFolderScanComplete: input.localFolderScanComplete,
      remoteIdentityComplete: input.remoteIdentityComplete,
      authorizedFolders: acceptanceFolders,
      confirmedAt: input.now ?? Date.now(),
    });
    if (reduced.status !== "accepted") {
      await this.clearSyncScopeExpansion(marker.revision);
      return { status: "stale", accepted: 0 };
    }
    const expectedCommitSeq = envelope.meta.commitSeq;
    await this.commitV2State((current) => {
      if (
        !sameSyncScope(current.scope, marker.source.scope)
        || current.meta.lifecycleEpoch !== marker.source.lifecycleEpoch
        || current.meta.commitSeq !== expectedCommitSeq
      ) {
        throw new Error("Sync scope expansion source changed before state commit");
      }
      return acceptScopeExpansionFolderAnchorsV2({
        envelope: current,
        localFiles: input.localFiles,
        localFolders: input.localFolders,
        localFolderScanComplete: input.localFolderScanComplete,
        remoteIdentityComplete: input.remoteIdentityComplete,
        authorizedFolders: acceptanceFolders,
        confirmedAt: input.now ?? Date.now(),
      }).envelope;
    });
    await this.clearSyncScopeExpansion(marker.revision);
    return { status: "accepted", accepted: reduced.accepted };
  }

  /**
   * Commit folder mappings that complete current facts already determine: a
   * local folder and exactly one cloud folder at the same path under a known
   * parent. This is the incremental form of the first-generation bootstrap; it
   * is state-only authority and authorizes no file or folder mutation. The
   * caller derives the candidates from a complete local scan and a complete
   * remote index, and this method re-validates them against the committed
   * envelope before one CAS commit.
   */
  async acceptDerivedFolderMappings(input: {
    scope: Readonly<SyncScope>;
    localFiles: readonly LocalFileEntry[];
    localFolders: readonly LocalFolderEntry[];
    localFolderScanComplete: boolean;
    remoteIdentityComplete: boolean;
    authorizedFolders: readonly RemoteFolderEntry[];
    now?: number;
  }): Promise<{
    status: "accepted" | "none" | "blocked";
    accepted: number;
    reason?: string;
  }> {
    if (input.authorizedFolders.length === 0) {
      return { status: "none", accepted: 0 };
    }
    const envelope = this.v2Envelope;
    if (
      !envelope
      || !sameSyncScope(envelope.scope, input.scope)
      || await this.confirmedDescendantEvidenceBlocked(input.scope)
    ) {
      return { status: "blocked", accepted: 0, reason: "state-not-clean" };
    }
    const confirmedAt = input.now ?? Date.now();
    const reduced = acceptScopeExpansionFolderAnchorsV2({
      envelope,
      localFiles: input.localFiles,
      localFolders: input.localFolders,
      localFolderScanComplete: input.localFolderScanComplete,
      remoteIdentityComplete: input.remoteIdentityComplete,
      authorizedFolders: input.authorizedFolders,
      confirmedAt,
    });
    if (reduced.status !== "accepted") {
      return { status: "blocked", accepted: 0, reason: reduced.reason };
    }
    const expectedCommitSeq = envelope.meta.commitSeq;
    const staleCommit = new Error(
      "Derived folder mappings changed before state commit",
    );
    try {
      await this.commitV2State((current) => {
        if (
          current.meta.commitSeq !== expectedCommitSeq
          || !sameSyncScope(current.scope, input.scope)
        ) {
          throw staleCommit;
        }
        const currentReduction = acceptScopeExpansionFolderAnchorsV2({
          envelope: current,
          localFiles: input.localFiles,
          localFolders: input.localFolders,
          localFolderScanComplete: input.localFolderScanComplete,
          remoteIdentityComplete: input.remoteIdentityComplete,
          authorizedFolders: input.authorizedFolders,
          confirmedAt,
        });
        if (
          currentReduction.status !== "accepted"
          || currentReduction.accepted !== reduced.accepted
        ) {
          throw staleCommit;
        }
        return currentReduction.envelope;
      });
    } catch (error) {
      if (error === staleCommit) {
        return { status: "blocked", accepted: 0, reason: "facts-changed" };
      }
      throw error;
    }
    return { status: "accepted", accepted: reduced.accepted };
  }

  /**
   * Move stale folder anchors to the path both sides already use. Three
   * state-only slices share this path: case-only spelling rename, non-case
   * same-final-destination rename, and moved-parent identity rebind after the
   * old parent was replaced. In all three local and remote already agree, but
   * the committed anchor keeps the old path and every round repeats the same
   * conflict or deferred delete. No Vault or Graph write happens here.
   *
   * The candidate slice is derived from current facts outside the commit and
   * every subtree anchor is re-projected against the committed remote index
   * inside the CAS callback, so a changed envelope rejects instead of
   * half-rebinding. No Vault or Graph write happens on any path.
   */
  async convergeFolderAnchorSpellings(input: {
    scope: Readonly<SyncScope>;
    localFiles: readonly LocalFileEntry[];
    localFolders: readonly LocalFolderEntry[];
    localFolderScanComplete: boolean;
    includeFolderPath?: (path: string) => boolean;
    preserveFolderPath?: (path: string) => boolean;
    now?: number;
  }): Promise<{
    status: "accepted" | "none" | "blocked";
    converged: number;
    folderAnchors: number;
    fileAnchors: number;
    reason?: string;
  }> {
    const envelope = this.v2Envelope;
    if (!envelope || !sameSyncScope(envelope.scope, input.scope)) {
      return {
        status: "blocked",
        converged: 0,
        folderAnchors: 0,
        fileAnchors: 0,
        reason: "scope-changed",
      };
    }
    const deriveInput = {
      envelope,
      localFiles: input.localFiles,
      localFolders: input.localFolders,
      localFolderScanComplete: input.localFolderScanComplete,
      ...(input.includeFolderPath
        ? { includeFolderPath: input.includeFolderPath }
        : {}),
      ...(input.preserveFolderPath
        ? { preserveFolderPath: input.preserveFolderPath }
        : {}),
    };
    // Three disjoint state-only rebinds share one apply (case spelling,
    // same-destination, moved-parent); nested candidates collapse to the root.
    const reviews = [
      ...deriveConvergedFolderAnchorSpellingsV2(deriveInput),
      ...deriveSameDestinationFolderAnchorRebindsV2(deriveInput),
      ...deriveMovedFolderAnchorRebindsV2(deriveInput),
    ]
      .sort((left, right) =>
        left.fromPath.split("/").length - right.fromPath.split("/").length
        || left.fromPath.localeCompare(right.fromPath))
      .filter((review, index, all) => !all.slice(0, index).some((outer) =>
        review.fromPath !== outer.fromPath
        && isSameOrDescendantPath(review.fromPath, outer.fromPath)));
    if (reviews.length === 0) {
      return {
        status: "none",
        converged: 0,
        folderAnchors: 0,
        fileAnchors: 0,
      };
    }
    if (await this.confirmedDescendantEvidenceBlocked(input.scope)) {
      return {
        status: "blocked",
        converged: 0,
        folderAnchors: 0,
        fileAnchors: 0,
        reason: "state-not-clean",
      };
    }
    const confirmedAt = input.now ?? Date.now();
    const preview = applyConvergedFolderSpellingReviewsV2(
      envelope,
      reviews,
      confirmedAt,
    );
    if (!preview) {
      return {
        status: "blocked",
        converged: 0,
        folderAnchors: 0,
        fileAnchors: 0,
        reason: "facts-changed",
      };
    }
    const expectedCommitSeq = envelope.meta.commitSeq;
    const staleCommit = new Error(
      "Folder anchor spelling convergence changed before state commit",
    );
    try {
      await this.commitV2State((current) => {
        if (
          current.meta.commitSeq !== expectedCommitSeq
          || current.meta.lifecycleEpoch !== envelope.meta.lifecycleEpoch
          || !sameSyncScope(current.scope, input.scope)
        ) throw staleCommit;
        const applied = applyConvergedFolderSpellingReviewsV2(
          current,
          reviews,
          confirmedAt,
        );
        if (
          !applied
          || applied.envelope.meta.commitSeq !== preview.envelope.meta.commitSeq
        ) throw staleCommit;
        return applied.envelope;
      });
    } catch (error) {
      if (error === staleCommit) {
        return {
          status: "blocked",
          converged: 0,
          folderAnchors: 0,
          fileAnchors: 0,
          reason: "facts-changed",
        };
      }
      throw error;
    }
    return {
      status: "accepted",
      converged: reviews.length,
      folderAnchors: preview.folderAnchors,
      fileAnchors: preview.fileAnchors,
    };
  }

  /**
   * Finish the equal-read binding of file anchors that never received a remote
   * identity. The derivation and the CAS commit both run against complete
   * local and remote facts; the commit is state-only and has no Vault or
   * provider side effect. A path-only anchor whose path exists on neither side
   * is a dead record and is retired in the same commit.
   */
  async convergePathOnlyFileAnchors(input: {
    scope: Readonly<SyncScope>;
    localFiles: readonly LocalFileEntry[];
    localFolders: readonly LocalFolderEntry[];
    localFolderScanComplete: boolean;
    includeFilePath: (path: string) => boolean;
    stableRemoteIdentity: boolean;
    now?: number;
  }): Promise<{
    status: "accepted" | "none" | "blocked";
    rebound: number;
    retired: number;
    reason?: string;
  }> {
    const envelope = this.v2Envelope;
    if (!envelope || !sameSyncScope(envelope.scope, input.scope)) {
      return {
        status: "blocked",
        rebound: 0,
        retired: 0,
        reason: "scope-changed",
      };
    }
    const committedAt = input.now ?? Date.now();
    const converge = (current: SyncStateEnvelopeV2) =>
      convergePathOnlyFileAnchorsV2({
        envelope: current,
        localFiles: input.localFiles,
        localFolders: input.localFolders,
        localFolderScanComplete: input.localFolderScanComplete,
        includeFilePath: input.includeFilePath,
        stableRemoteIdentity: input.stableRemoteIdentity,
        committedAt,
      });
    const preview = converge(envelope);
    if (preview.status === "rejected") {
      return {
        status: "blocked",
        rebound: 0,
        retired: 0,
        reason: preview.reason,
      };
    }
    if (preview.status === "unchanged") {
      return { status: "none", rebound: 0, retired: 0 };
    }
    if (await this.confirmedDescendantEvidenceBlocked(input.scope)) {
      return {
        status: "blocked",
        rebound: 0,
        retired: 0,
        reason: "state-not-clean",
      };
    }
    const expectedCommitSeq = envelope.meta.commitSeq;
    const expectedLifecycleEpoch = envelope.meta.lifecycleEpoch;
    const staleCommit = new Error(
      "Path-only file anchor convergence changed before state commit",
    );
    try {
      await this.commitV2State((current) => {
        if (
          current.meta.commitSeq !== expectedCommitSeq
          || current.meta.lifecycleEpoch !== expectedLifecycleEpoch
          || !sameSyncScope(current.scope, input.scope)
        ) throw staleCommit;
        const applied = converge(current);
        if (
          applied.status !== "converged"
          || applied.rebound !== preview.rebound
          || applied.retired !== preview.retired
        ) throw staleCommit;
        return applied.envelope;
      });
    } catch (error) {
      if (error === staleCommit) {
        return {
          status: "blocked",
          rebound: 0,
          retired: 0,
          reason: "facts-changed",
        };
      }
      throw error;
    }
    return {
      status: "accepted",
      rebound: preview.rebound,
      retired: preview.retired,
    };
  }

  /**
   * Retire provably dead file anchors blocking ordinary convergence: a live
   * identity already owns the path, or a bound host move hint targets the sole
   * dead claim. The pure rule in `dead-file-anchor-collision.ts` owns the
   * evidence gates; this method previews it, checks the planning clean-state
   * gate, and commits through the normal envelope CAS.
   *
   * `allowPendingLedger` is for the recovery caller: a receipted download may
   * already have applied its bytes locally while the ledger still holds the
   * record. Planning callers omit it so the ordinary state-cleanliness gate
   * (no ledger, review, scope recovery or migration hold) stays in front.
   */
  async convergeDeadFileAnchorCollisions(input: {
    scope: Readonly<SyncScope>;
    includeFilePath?: (path: string) => boolean;
    allowPendingLedger?: boolean;
    now?: number;
    localFiles?: readonly LocalFileEntry[];
  }): Promise<{
    status: "accepted" | "none" | "blocked";
    retired: number;
    reason?: string;
  }> {
    const envelope = this.v2Envelope;
    if (!envelope || !sameSyncScope(envelope.scope, input.scope)) {
      return { status: "blocked", retired: 0, reason: "scope-changed" };
    }
    const committedAt = input.now ?? Date.now();
    const converge = (current: SyncStateEnvelopeV2) =>
      convergeDeadFileAnchorCollisionsV2({
        envelope: current,
        includeFilePath: input.includeFilePath,
        committedAt,
        localFiles: input.localFiles,
        localFileMoveHints: this.localFileMoveHints,
      });
    const preview = converge(envelope);
    if (preview.status === "unchanged") {
      return { status: "none", retired: 0 };
    }
    if (
      input.allowPendingLedger !== true
      && await this.confirmedDescendantEvidenceBlocked(input.scope)
    ) {
      return {
        status: "blocked",
        retired: 0,
        reason: "state-not-clean",
      };
    }
    const expectedCommitSeq = envelope.meta.commitSeq;
    const expectedLifecycleEpoch = envelope.meta.lifecycleEpoch;
    const staleCommit = new Error(
      "Dead file anchor collision convergence changed before state commit",
    );
    try {
      await this.commitV2State((current) => {
        if (
          current.meta.commitSeq !== expectedCommitSeq
          || current.meta.lifecycleEpoch !== expectedLifecycleEpoch
          || !sameSyncScope(current.scope, input.scope)
        ) throw staleCommit;
        const applied = converge(current);
        if (
          applied.status !== "converged"
          || applied.retired !== preview.retired
        ) throw staleCommit;
        return applied.envelope;
      });
    } catch (error) {
      if (error === staleCommit) {
        return {
          status: "blocked",
          retired: 0,
          reason: "facts-changed",
        };
      }
      throw error;
    }
    return { status: "accepted", retired: preview.retired };
  }

  /**
   * Select the host A→B file-move bindings whose local move overwrote a live
   * synced target and whose evidence is complete (`DECISIONS` 2026-12-29.03).
   * This is read-only: the device-local hint stays persisted as the relation
   * until the two-step settlement commits (or a target-verified single delete
   * finishes). The ordinary planner owns the upload/delete plan, its baselines
   * and its CAS guards; the executor owns the transaction and the hint's
   * eventual removal. `findOccupiedTargetMoveSelfHealBindingsV2` owns the
   * facts; this method owns the clean-state gate and pins the selection to the
   * committed envelope snapshot it evaluated.
   */
  async selectOccupiedTargetMoveSelfHealBindings(input: {
    scope: Readonly<SyncScope>;
    localFiles: readonly LocalFileEntry[];
    localFolders?: readonly LocalFolderEntry[];
    skippedLargePaths?: readonly string[];
    includeFilePath?: (path: string) => boolean;
    maxFileSizeBytes?: number;
    configDir?: string;
    ownPluginDir?: string;
  }): Promise<{
    status: "selected" | "none" | "blocked";
    bindings: OccupiedTargetMoveSelfHealBindingV2[];
    reason?: string;
  }> {
    const envelope = this.v2Envelope;
    if (!envelope || !sameSyncScope(envelope.scope, input.scope)) {
      return { status: "blocked", bindings: [], reason: "scope-changed" };
    }
    const select = (
      current: SyncStateEnvelopeV2,
      hints: readonly LocalFolderMoveHintV1[],
    ): OccupiedTargetMoveSelfHealBindingV2[] =>
      findOccupiedTargetMoveSelfHealBindingsV2({
        envelope: current,
        localFiles: input.localFiles,
        localFolders: input.localFolders,
        localFileMoveHints: hints,
        includeFilePath: input.includeFilePath,
        skippedLargePaths: input.skippedLargePaths,
        cloudOnlyPaths: this.cloudOnlyPaths,
        cloudOnlyRemoteIds: this.cloudOnlyRemoteIds,
        cloudOnlyRecordsUnreadable: this.cloudOnlyRecordsCorrupt,
        maxFileSizeBytes: input.maxFileSizeBytes,
        configDir: input.configDir,
        ownPluginDir: input.ownPluginDir,
      });
    const expectedCommitSeq = envelope.meta.commitSeq;
    const expectedLifecycleEpoch = envelope.meta.lifecycleEpoch;
    if (select(envelope, this.localFileMoveHints).length === 0) {
      return { status: "none", bindings: [] };
    }
    if (await this.confirmedDescendantEvidenceBlocked(input.scope)) {
      return { status: "blocked", bindings: [], reason: "state-not-clean" };
    }
    const latest = this.v2Envelope;
    if (
      !latest
      || latest.meta.commitSeq !== expectedCommitSeq
      || latest.meta.lifecycleEpoch !== expectedLifecycleEpoch
      || !sameSyncScope(latest.scope, input.scope)
    ) {
      return { status: "blocked", bindings: [], reason: "facts-changed" };
    }
    const bindings = select(latest, this.localFileMoveHints);
    return bindings.length > 0
      ? { status: "selected", bindings }
      : { status: "blocked", bindings: [], reason: "facts-changed" };
  }

  /**
   * Align a released file anchor's path to its stable remote identity's
   * current path before planning. A released file has no local bytes, so this
   * is a state-only projection: no file content, remote id or move action is
   * written. Evidence gates and the pure rule live in
   * `convergeReleasedFileAnchorPathsV2`; this method only checks the clean
   * state gate and commits the preview through the envelope CAS.
   */
  async convergeReleasedFileAnchorPaths(input: {
    scope: Readonly<SyncScope>;
    localFiles: readonly LocalFileEntry[];
    includeFilePath: (path: string) => boolean;
    now?: number;
  }): Promise<{
    status: "accepted" | "none" | "blocked";
    rebound: number;
    reason?: string;
  }> {
    const envelope = this.v2Envelope;
    if (!envelope || !sameSyncScope(envelope.scope, input.scope)) {
      return { status: "blocked", rebound: 0, reason: "scope-changed" };
    }
    const committedAt = input.now ?? Date.now();
    const releasedRemoteIds = this.cloudOnlyRemoteIds;
    const converge = (current: SyncStateEnvelopeV2) =>
      convergeReleasedFileAnchorPathsV2({
        envelope: current,
        releasedRemoteIds,
        localFiles: input.localFiles,
        includeFilePath: input.includeFilePath,
        committedAt,
      });
    const preview = converge(envelope);
    if (preview.status === "unchanged") {
      return { status: "none", rebound: 0 };
    }
    if (await this.confirmedDescendantEvidenceBlocked(input.scope)) {
      return {
        status: "blocked",
        rebound: 0,
        reason: "state-not-clean",
      };
    }
    const expectedCommitSeq = envelope.meta.commitSeq;
    const expectedLifecycleEpoch = envelope.meta.lifecycleEpoch;
    const staleCommit = new Error(
      "Released file anchor path convergence changed before state commit",
    );
    try {
      await this.commitV2State((current) => {
        if (
          current.meta.commitSeq !== expectedCommitSeq
          || current.meta.lifecycleEpoch !== expectedLifecycleEpoch
          || !sameSyncScope(current.scope, input.scope)
        ) throw staleCommit;
        const applied = converge(current);
        if (
          applied.status !== "converged"
          || applied.rebound !== preview.rebound
        ) throw staleCommit;
        return applied.envelope;
      });
    } catch (error) {
      if (error === staleCommit) {
        return {
          status: "blocked",
          rebound: 0,
          reason: "facts-changed",
        };
      }
      throw error;
    }
    return { status: "accepted", rebound: preview.rebound };
  }

  /**
   * Fuse a local folder with the live cloud folder at the same path when the
   * committed folder anchor is provably dead. State-only: no Vault or provider
   * write. See `same-path-folder-fusion.ts` for the factual gates and the
   * few-differences threshold; the caller gates this to stable-id providers.
   */
  async convergeSamePathFolderFusions(input: {
    scope: Readonly<SyncScope>;
    localFiles: readonly LocalFileEntry[];
    localFolders: readonly LocalFolderEntry[];
    localFolderScanComplete: boolean;
    includeFilePath: (path: string) => boolean;
    includeFolderPath: (path: string) => boolean;
    preserveFolderPath?: (path: string) => boolean;
    now?: number;
  }): Promise<{
    status: "accepted" | "none" | "blocked";
    fused: number;
    reason?: string;
  }> {
    const envelope = this.v2Envelope;
    if (!envelope || !sameSyncScope(envelope.scope, input.scope)) {
      return { status: "blocked", fused: 0, reason: "scope-changed" };
    }
    const committedAt = input.now ?? Date.now();
    // Release records live in the device-local cloud-only family, not in the
    // V2 envelope. A remote-only released file must not count as a transfer in
    // the merge profile; an unreadable family is treated as "released" so the
    // profile never silently assumes those bytes are safe to move.
    const releasedPaths = new Set(this.cloudOnlyPaths);
    const releasedRemoteIds = new Set(this.cloudOnlyRemoteIds);
    const releaseRecordsUnreadable = this.cloudOnlyRecordsCorrupt;
    const isReleasedRemoteFile = (entry: { id: string; path: string }): boolean =>
      releaseRecordsUnreadable
      || releasedRemoteIds.has(entry.id)
      || releasedPaths.has(entry.path);
    const converge = (current: SyncStateEnvelopeV2) =>
      convergeSamePathFolderFusionsV2({
        envelope: current,
        localFiles: input.localFiles,
        localFolders: input.localFolders,
        localFolderScanComplete: input.localFolderScanComplete,
        includeFilePath: input.includeFilePath,
        includeFolderPath: input.includeFolderPath,
        ...(input.preserveFolderPath
          ? { preserveFolderPath: input.preserveFolderPath }
          : {}),
        isReleasedRemoteFile,
        committedAt,
      });
    const preview = converge(envelope);
    if (preview.status === "rejected") {
      return { status: "blocked", fused: 0, reason: preview.reason };
    }
    if (preview.status === "unchanged") {
      return { status: "none", fused: 0 };
    }
    if (await this.confirmedDescendantEvidenceBlocked(input.scope)) {
      return { status: "blocked", fused: 0, reason: "state-not-clean" };
    }
    const expectedCommitSeq = envelope.meta.commitSeq;
    const expectedLifecycleEpoch = envelope.meta.lifecycleEpoch;
    const staleCommit = new Error(
      "Same-path folder fusion changed before state commit",
    );
    try {
      await this.commitV2State((current) => {
        if (
          current.meta.commitSeq !== expectedCommitSeq
          || current.meta.lifecycleEpoch !== expectedLifecycleEpoch
          || !sameSyncScope(current.scope, input.scope)
        ) throw staleCommit;
        const applied = converge(current);
        if (
          applied.status !== "changed"
          || applied.fused !== preview.fused
        ) throw staleCommit;
        return applied.envelope;
      });
    } catch (error) {
      if (error === staleCommit) {
        return { status: "blocked", fused: 0, reason: "facts-changed" };
      }
      throw error;
    }
    return { status: "accepted", fused: preview.fused };
  }

  /**
   * Retire a dead same-path folder lineage when a *different* live folder now
   * occupies the same path and the local folder is gone (F49). State-only: the
   * live folder is adopted as an unanchored remote folder and the ordinary
   * planner downloads it; nothing is deleted or guessed. See
   * `same-path-folder-replacement.ts` for the factual gates; the caller gates
   * this to stable-id providers.
   */
  async convergeSamePathFolderReplacements(input: {
    scope: Readonly<SyncScope>;
    localFiles: readonly LocalFileEntry[];
    localFolders: readonly LocalFolderEntry[];
    localFolderScanComplete: boolean;
    includeFilePath: (path: string) => boolean;
    includeFolderPath: (path: string) => boolean;
    preserveFolderPath?: (path: string) => boolean;
    now?: number;
  }): Promise<{
    status: "accepted" | "none" | "blocked";
    replaced: number;
    retiredFolderAnchors: number;
    retiredFileAnchors: number;
    reason?: string;
  }> {
    const envelope = this.v2Envelope;
    if (!envelope || !sameSyncScope(envelope.scope, input.scope)) {
      return {
        status: "blocked",
        replaced: 0,
        retiredFolderAnchors: 0,
        retiredFileAnchors: 0,
        reason: "scope-changed",
      };
    }
    const committedAt = input.now ?? Date.now();
    const converge = (current: SyncStateEnvelopeV2) =>
      convergeSamePathFolderReplacementsV2({
        envelope: current,
        localFiles: input.localFiles,
        localFolders: input.localFolders,
        localFolderScanComplete: input.localFolderScanComplete,
        includeFilePath: input.includeFilePath,
        includeFolderPath: input.includeFolderPath,
        ...(input.preserveFolderPath
          ? { preserveFolderPath: input.preserveFolderPath }
          : {}),
        committedAt,
      });
    const preview = await convergeSamePathFolderReplacementsAsyncV2({
      envelope,
      localFiles: input.localFiles,
      localFolders: input.localFolders,
      localFolderScanComplete: input.localFolderScanComplete,
      includeFilePath: input.includeFilePath,
      includeFolderPath: input.includeFolderPath,
      ...(input.preserveFolderPath
        ? { preserveFolderPath: input.preserveFolderPath }
        : {}),
      committedAt,
    }, yieldToHost);
    if (preview.status === "rejected") {
      return {
        status: "blocked",
        replaced: 0,
        retiredFolderAnchors: 0,
        retiredFileAnchors: 0,
        reason: preview.reason,
      };
    }
    if (preview.status === "unchanged") {
      return {
        status: "none",
        replaced: 0,
        retiredFolderAnchors: 0,
        retiredFileAnchors: 0,
      };
    }
    if (await this.confirmedDescendantEvidenceBlocked(input.scope)) {
      return {
        status: "blocked",
        replaced: 0,
        retiredFolderAnchors: 0,
        retiredFileAnchors: 0,
        reason: "state-not-clean",
      };
    }
    const expectedCommitSeq = envelope.meta.commitSeq;
    const expectedLifecycleEpoch = envelope.meta.lifecycleEpoch;
    const staleCommit = new Error(
      "Same-path folder replacement changed before state commit",
    );
    try {
      await this.commitV2State((current) => {
        if (
          current.meta.commitSeq !== expectedCommitSeq
          || current.meta.lifecycleEpoch !== expectedLifecycleEpoch
          || !sameSyncScope(current.scope, input.scope)
        ) throw staleCommit;
        const applied = converge(current);
        if (
          applied.status !== "changed"
          || applied.replaced !== preview.replaced
          || applied.retiredFolderAnchors !== preview.retiredFolderAnchors
          || applied.retiredFileAnchors !== preview.retiredFileAnchors
        ) throw staleCommit;
        return applied.envelope;
      });
    } catch (error) {
      if (error === staleCommit) {
        return {
          status: "blocked",
          replaced: 0,
          retiredFolderAnchors: 0,
          retiredFileAnchors: 0,
          reason: "facts-changed",
        };
      }
      throw error;
    }
    return {
      status: "accepted",
      replaced: preview.replaced,
      retiredFolderAnchors: preview.retiredFolderAnchors,
      retiredFileAnchors: preview.retiredFileAnchors,
    };
  }

  /**
   * F49 (2026-12-11): remember one proven folder-identity contradiction — the
   * committed remote id is gone while a *different* live object occupies the
   * same path. Device-local repair state, never synced authority: it only
   * decides whether the next round should force one complete remote snapshot so
   * the index stops carrying the phantom identity.
   *
   * Bounded on purpose: newest 20 entries, entries older than six hours pruned,
   * and one forced snapshot per (path, expected, observed) tuple. The tuple key
   * includes the observed id, so a genuinely new replacement can earn one more
   * snapshot while an actively changing cloud cannot loop full scans.
   */
  async recordRemoteIdentityDispute(input: {
    scope: Readonly<SyncScope>;
    path: string;
    expectedRemoteId: string;
    observedRemoteId: string | null;
    now?: number;
  }): Promise<void> {
    if (!input.path || !input.expectedRemoteId) return;
    const now = input.now ?? Date.now();
    await this.save((current) => {
      const store = readRemoteIdentityDisputeStore({
        raw: current[KEY_REMOTE_IDENTITY_DISPUTES],
        scope: input.scope,
        now,
      });
      return {
        ...current,
        [KEY_REMOTE_IDENTITY_DISPUTES]: recordRemoteIdentityDisputeInStore({
          store,
          dispute: input,
          now,
        }),
      };
    });
  }

  /**
   * Claim the one-shot complete remote snapshot for contradictions that were
   * proven on at least two rounds. Marks the claimed tuples so the same
   * contradiction never forces a second scan; returns the paths for diagnostics.
   */
  async claimRemoteIdentityDisputesForSnapshot(input: {
    scope: Readonly<SyncScope>;
    now?: number;
  }): Promise<{ paths: string[] }> {
    const now = input.now ?? Date.now();
    let paths: string[] = [];
    await this.save((current) => {
      const store = readRemoteIdentityDisputeStore({
        raw: current[KEY_REMOTE_IDENTITY_DISPUTES],
        scope: input.scope,
        now,
      });
      const claimed = claimRemoteIdentityDisputesInStore({ store, now });
      paths = claimed.paths;
      return claimed.paths.length === 0
        ? current
        : { ...current, [KEY_REMOTE_IDENTITY_DISPUTES]: claimed.store };
    });
    return { paths };
  }

  /**
   * Retire dead folder/file anchors and planner-derived folder rows when a
   * complete observation proves the path is gone on both sides. State-only:
   * no Vault or provider write. The caller has already restricted issuePaths
   * to folder-identity rows; this method never guesses identity from names.
   *
   * Retiring a folder root also settles everything the dead lineage left
   * behind: pending conflicts/deletes/issues below the proven roots, the three
   * device-local hint families bound to the retired identities, and any
   * path-identity folder-move continuation whose source or target sits below a
   * dead root. Release records are the one exception: a released file (or a
   * `released-files-in-folder` row) below a candidate root is an explicit user
   * decision, so that root and its evidence stay untouched.
   */
  async retireDeadFolderFacts(input: {
    scope: Readonly<SyncScope>;
    issuePaths: readonly string[];
    localFiles: readonly LocalFileEntry[];
    localFolders: readonly LocalFolderEntry[];
    localFolderScanComplete: boolean;
    includeFilePath: (path: string) => boolean;
    includeFolderPath: (path: string) => boolean;
    preserveFolderPath?: (path: string) => boolean;
    now?: number;
  }): Promise<{
    status: "accepted" | "none" | "blocked";
    retiredFolderAnchors: number;
    retiredFileAnchors: number;
    retiredIssuePaths: string[];
    retiredFolderRemoteIds: string[];
    retiredFolderPaths: string[];
    retiredFileRemoteIds: string[];
    reason?: string;
  }> {
    const empty = {
      retiredFolderAnchors: 0,
      retiredFileAnchors: 0,
      retiredIssuePaths: [] as string[],
      retiredFolderRemoteIds: [] as string[],
      retiredFolderPaths: [] as string[],
      retiredFileRemoteIds: [] as string[],
    };
    const envelope = this.v2Envelope;
    if (!envelope || !sameSyncScope(envelope.scope, input.scope)) {
      return { status: "blocked", ...empty, reason: "scope-changed" };
    }
    // An unreadable release family cannot name what it protects. Retiring
    // anchors under that uncertainty could let the ordinary planner download
    // or delete a file the user deliberately released, so keep everything and
    // retry once the family is readable again.
    if (this.cloudOnlyRecordsCorrupt) {
      return {
        status: "blocked",
        ...empty,
        reason: "released-records-unreadable",
      };
    }
    const releasedPaths = [
      ...this.cloudOnlyPaths,
      ...this.data[KEY_PENDING_ISSUES]
        .filter((issue) =>
          issue.actionType === SyncActionType.FolderDeferred
          && issue.issueCode === "released-files-in-folder")
        .map((issue) => issue.path),
    ];
    const releasedRemoteIds = new Set(this.cloudOnlyRemoteIds);
    const releasedPrefixes = new Set<string>();
    const addAncestors = (path: string): void => {
      let prefix = normalizeFolderIdentityPath(path);
      while (prefix.length > 0) {
        releasedPrefixes.add(prefix);
        const separator = prefix.lastIndexOf("/");
        if (separator < 0) break;
        prefix = prefix.slice(0, separator);
      }
    };
    for (const releasedPath of releasedPaths) addAncestors(releasedPath);
    // A release record whose path drifted still protects the folder that
    // holds its current anchor path.
    for (const anchor of Object.values(envelope.anchors.byAnchorId)) {
      if (anchor.remoteId !== undefined
        && releasedRemoteIds.has(anchor.remoteId)) {
        addAncestors(anchor.lastPath);
      }
    }
    const releasedPreserved = (path: string): boolean =>
      releasedPrefixes.has(normalizeFolderIdentityPath(path));
    const preserveReleasedOrCaller = (path: string): boolean =>
      input.preserveFolderPath?.(path) === true || releasedPreserved(path);
    const committedAt = input.now ?? Date.now();
    const converge = (current: SyncStateEnvelopeV2) =>
      convergeDeadFolderFactsV2({
        envelope: current,
        issuePaths: input.issuePaths,
        localFiles: input.localFiles,
        localFolders: input.localFolders,
        localFolderScanComplete: input.localFolderScanComplete,
        includeFilePath: input.includeFilePath,
        includeFolderPath: input.includeFolderPath,
        preserveFolderPath: preserveReleasedOrCaller,
        committedAt,
      });
    const preview = await convergeDeadFolderFactsAsyncV2({
      envelope,
      issuePaths: input.issuePaths,
      localFiles: input.localFiles,
      localFolders: input.localFolders,
      localFolderScanComplete: input.localFolderScanComplete,
      includeFilePath: input.includeFilePath,
      includeFolderPath: input.includeFolderPath,
      preserveFolderPath: preserveReleasedOrCaller,
      committedAt,
    }, yieldToHost);
    if (preview.status === "rejected") {
      return { status: "blocked", ...empty, reason: preview.reason };
    }
    if (preview.status === "unchanged") {
      return { status: "none", ...empty };
    }
    if (await this.confirmedDescendantEvidenceBlocked(input.scope)) {
      return { status: "blocked", ...empty, reason: "state-not-clean" };
    }

    // Clean before the V2 commit on purpose: if any cleanup write fails, the
    // anchors (and usually the trigger rows) are still there, so the next
    // round re-derives the same dead facts and retries. Every cleanup below is
    // idempotent, so a retry after a later commit failure is harmless.
    try {
      const retiredRemoteIds = [
        ...preview.retiredFolderRemoteIds,
        ...preview.retiredFileRemoteIds,
      ];
      if (retiredRemoteIds.length > 0) {
        await this.retireLocalMoveHintsByRemoteIds(retiredRemoteIds);
      }
      if (preview.retiredFolderPaths.length > 0) {
        await this.retirePendingPathIdentityFolderMovesBelowRoots(
          preview.retiredFolderPaths,
          envelope.scope,
        );
        await this.retirePendingStateForPaths((path) =>
          preview.retiredFolderPaths.some((root) =>
            isFolderIdentityPathAtOrBelow(path, root)));
      }
      if (preview.retiredIssuePaths.length > 0) {
        await this.retirePendingIssues(preview.retiredIssuePaths);
      }
    } catch (error) {
      throw new Error(
        "Dead folder fact cleanup failed after a provably dead lineage: "
        + (error instanceof Error ? error.message : String(error)),
      );
    }

    if (
      preview.retiredFolderAnchors > 0
      || preview.retiredFileAnchors > 0
    ) {
      const expectedCommitSeq = envelope.meta.commitSeq;
      const expectedLifecycleEpoch = envelope.meta.lifecycleEpoch;
      const staleCommit = new Error(
        "Dead folder fact convergence changed before state commit",
      );
      try {
        await this.commitV2State((current) => {
          if (
            current.meta.commitSeq !== expectedCommitSeq
            || current.meta.lifecycleEpoch !== expectedLifecycleEpoch
            || !sameSyncScope(current.scope, input.scope)
          ) throw staleCommit;
          const applied = converge(current);
          if (
            applied.status !== "changed"
            || applied.retiredFolderAnchors !== preview.retiredFolderAnchors
            || applied.retiredFileAnchors !== preview.retiredFileAnchors
            || JSON.stringify(applied.retiredIssuePaths)
              !== JSON.stringify(preview.retiredIssuePaths)
            || JSON.stringify(applied.retiredFolderRemoteIds)
              !== JSON.stringify(preview.retiredFolderRemoteIds)
            || JSON.stringify(applied.retiredFolderPaths)
              !== JSON.stringify(preview.retiredFolderPaths)
            || JSON.stringify(applied.retiredFileRemoteIds)
              !== JSON.stringify(preview.retiredFileRemoteIds)
          ) throw staleCommit;
          return applied.envelope;
        });
      } catch (error) {
        if (error === staleCommit) {
          return { status: "blocked", ...empty, reason: "facts-changed" };
        }
        throw error;
      }
    }
    return {
      status: "accepted",
      retiredFolderAnchors: preview.retiredFolderAnchors,
      retiredFileAnchors: preview.retiredFileAnchors,
      retiredIssuePaths: preview.retiredIssuePaths,
      retiredFolderRemoteIds: preview.retiredFolderRemoteIds,
      retiredFolderPaths: preview.retiredFolderPaths,
      retiredFileRemoteIds: preview.retiredFileRemoteIds,
    };
  }

  /**
   * Drop path-identity folder-move continuations whose source or target now
   * sits below a provably dead root. The record only means something while
   * the source lineage still exists; a dead root makes the continuation a
   * stale hint that would otherwise keep hiding folder-layer facts.
   */
  private async retirePendingPathIdentityFolderMovesBelowRoots(
    roots: readonly string[],
    scope: Readonly<SyncScope>,
  ): Promise<void> {
    if (roots.length === 0) return;
    const current = this.data[KEY_PENDING_PATH_IDENTITY_FOLDER_MOVES];
    if (!current || current.entries.length === 0) return;
    await this.commitPluginData((data) => {
      const family = data[KEY_PENDING_PATH_IDENTITY_FOLDER_MOVES];
      if (!family || family.entries.length === 0) return data;
      const kept = family.entries.filter((entry) =>
        !sameSyncScope(entry.scope, scope)
        || !roots.some((root) =>
          isFolderIdentityPathAtOrBelow(entry.sourcePath, root)
          || isFolderIdentityPathAtOrBelow(entry.targetPath, root)));
      if (kept.length === family.entries.length) return data;
      return {
        ...data,
        [KEY_PENDING_PATH_IDENTITY_FOLDER_MOVES]:
          normalizePendingPathIdentityFolderMoves(kept),
      };
    });
  }

  /**
   * Re-claim path-identity folder anchors after both sides already use the
   * same new spelling. WebDAV/S3 change the item id with the path, so the old
   * anchor id is gone and the ordinary active-forget button can never rebuild
   * its snapshot. This is the state-only continuation: every anchored
   * descendant must exist on both sides under the translated path; no Vault or
   * remote write happens, and the ordinary plan reconciles content afterwards.
   */
  async convergePathIdentityFolderSpellings(input: {
    scope: Readonly<SyncScope>;
    localFiles: readonly LocalFileEntry[];
    localFolders: readonly LocalFolderEntry[];
    localFolderScanComplete: boolean;
    includeFolderPath?: (path: string) => boolean;
    preserveFolderPath?: (path: string) => boolean;
    now?: number;
  }): Promise<{
    status: "accepted" | "none" | "blocked";
    converged: number;
    folderAnchors: number;
    fileAnchors: number;
    reason?: string;
  }> {
    const envelope = this.v2Envelope;
    if (!envelope || !sameSyncScope(envelope.scope, input.scope)) {
      return {
        status: "blocked",
        converged: 0,
        folderAnchors: 0,
        fileAnchors: 0,
        reason: "scope-changed",
      };
    }
    const reviews = derivePathIdentityFolderSpellingConvergencesV2({
      envelope,
      localFiles: input.localFiles,
      localFolders: input.localFolders,
      localFolderScanComplete: input.localFolderScanComplete,
      ...(input.includeFolderPath
        ? { includeFolderPath: input.includeFolderPath }
        : {}),
      ...(input.preserveFolderPath
        ? { preserveFolderPath: input.preserveFolderPath }
        : {}),
    });
    if (reviews.length === 0) {
      return {
        status: "none",
        converged: 0,
        folderAnchors: 0,
        fileAnchors: 0,
      };
    }
    if (await this.confirmedDescendantEvidenceBlocked(input.scope)) {
      return {
        status: "blocked",
        converged: 0,
        folderAnchors: 0,
        fileAnchors: 0,
        reason: "state-not-clean",
      };
    }
    const confirmedAt = input.now ?? Date.now();
    const preview = applyPathIdentityFolderSpellingReviewsV2(
      envelope,
      reviews,
      confirmedAt,
    );
    if (!preview) {
      return {
        status: "blocked",
        converged: 0,
        folderAnchors: 0,
        fileAnchors: 0,
        reason: "facts-changed",
      };
    }
    const expectedCommitSeq = envelope.meta.commitSeq;
    const staleCommit = new Error(
      "Path-identity folder spelling convergence changed before state commit",
    );
    try {
      await this.commitV2State((current) => {
        if (
          current.meta.commitSeq !== expectedCommitSeq
          || current.meta.lifecycleEpoch !== envelope.meta.lifecycleEpoch
          || !sameSyncScope(current.scope, input.scope)
        ) throw staleCommit;
        const applied = applyPathIdentityFolderSpellingReviewsV2(
          current,
          reviews,
          confirmedAt,
        );
        if (
          !applied
          || applied.envelope.meta.commitSeq !== preview.envelope.meta.commitSeq
        ) throw staleCommit;
        return applied.envelope;
      });
    } catch (error) {
      if (error === staleCommit) {
        return {
          status: "blocked",
          converged: 0,
          folderAnchors: 0,
          fileAnchors: 0,
          reason: "facts-changed",
        };
      }
      throw error;
    }
    return {
      status: "accepted",
      converged: reviews.length,
      folderAnchors: preview.folderAnchors,
      fileAnchors: preview.fileAnchors,
    };
  }

  /**
   * Commit an exact folder chain that the user explicitly reviewed as one
   * shared identity. The review is authority only for these folders: it does
   * not create a file/folder mutation or broaden the current sync scope.
   */
  async acceptReviewedSharedFolderIdentity(input: {
    reviewed: Readonly<SharedFolderIdentityResolutionSnapshotV1>;
    localFiles: readonly LocalFileEntry[];
    localFolders: readonly LocalFolderEntry[];
    localFolderScanComplete: boolean;
    remoteIdentityComplete: boolean;
    now?: number;
  }): Promise<ReviewedSharedFolderIdentityAcceptance> {
    const envelope = this.v2Envelope;
    if (
      !envelope
      || envelope.meta.commitSeq !== input.reviewed.sourceCommitSeq
      || !sameSyncScope(envelope.scope, input.reviewed.scope)
      || await this.confirmedDescendantEvidenceBlocked(input.reviewed.scope)
    ) {
      return { status: "blocked", accepted: 0 };
    }
    const confirmedAt = input.now ?? Date.now();
    const reduced = acceptScopeExpansionFolderAnchorsV2({
      envelope,
      localFiles: input.localFiles,
      localFolders: input.localFolders,
      localFolderScanComplete: input.localFolderScanComplete,
      remoteIdentityComplete: input.remoteIdentityComplete,
      authorizedFolders: input.reviewed.folders,
      allowRetiredAnchorSupersede: true,
      confirmedAt,
    });
    if (reduced.status !== "accepted") {
      return { status: "stale", accepted: 0 };
    }

    const expectedCommitSeq = envelope.meta.commitSeq;
    const staleCommit = new Error(
      "Reviewed shared-folder identity changed before state commit",
    );
    try {
      await this.commitV2State((current) => {
        if (
          current.meta.commitSeq !== expectedCommitSeq
          || !sameSyncScope(current.scope, input.reviewed.scope)
        ) {
          throw staleCommit;
        }
        const currentReduction = acceptScopeExpansionFolderAnchorsV2({
          envelope: current,
          localFiles: input.localFiles,
          localFolders: input.localFolders,
          localFolderScanComplete: input.localFolderScanComplete,
          remoteIdentityComplete: input.remoteIdentityComplete,
          authorizedFolders: input.reviewed.folders,
          allowRetiredAnchorSupersede: true,
          confirmedAt,
        });
        if (
          currentReduction.status !== "accepted"
          || currentReduction.accepted !== reduced.accepted
        ) {
          throw staleCommit;
        }
        return currentReduction.envelope;
      });
    } catch (error) {
      if (error === staleCommit) {
        return { status: "stale", accepted: 0 };
      }
      throw error;
    }
    return { status: "accepted", accepted: reduced.accepted };
  }

  /**
   * Retire an exact stale file/folder identity lineage after explicit review.
   * This updates V2 authority only: no Vault or Graph object is changed, and
   * all current objects return to the ordinary canonical planner afterwards.
   */
  async retireReviewedStaleIdentity(input: {
    reviewed: Readonly<StaleIdentityResolutionSnapshotV1>;
    now?: number;
  }): Promise<ReviewedStaleIdentityRetirement> {
    const envelope = this.v2Envelope;
    if (
      !envelope
      || envelope.meta.commitSeq !== input.reviewed.sourceCommitSeq
      || envelope.meta.lifecycleEpoch !== input.reviewed.sourceLifecycleEpoch
      || await this.confirmedDescendantEvidenceBlocked(input.reviewed.scope)
    ) {
      return {
        status: "blocked",
        retiredFileAnchors: 0,
        retiredFolderAnchors: 0,
      };
    }
    const retiredAt = input.now ?? Date.now();
    const preview = retireReviewedStaleIdentityV2(
      envelope,
      input.reviewed,
      retiredAt,
    );
    if (preview.status !== "accepted") {
      return {
        status: "stale",
        retiredFileAnchors: 0,
        retiredFolderAnchors: 0,
      };
    }

    const expectedCommitSeq = envelope.meta.commitSeq;
    const staleCommit = new Error(
      "Reviewed stale identity changed before state commit",
    );
    try {
      await this.commitV2State((current) => {
        if (
          current.meta.commitSeq !== expectedCommitSeq
          || current.meta.lifecycleEpoch !== input.reviewed.sourceLifecycleEpoch
          || !sameSyncScope(current.scope, input.reviewed.scope)
        ) throw staleCommit;
        const currentRetirement = retireReviewedStaleIdentityV2(
          current,
          input.reviewed,
          retiredAt,
        );
        if (
          currentRetirement.status !== "accepted"
          || currentRetirement.retiredFileAnchors
            !== preview.retiredFileAnchors
          || currentRetirement.retiredFolderAnchors
            !== preview.retiredFolderAnchors
        ) throw staleCommit;
        return currentRetirement.envelope;
      });
    } catch (error) {
      if (error === staleCommit) {
        return {
          status: "stale",
          retiredFileAnchors: 0,
          retiredFolderAnchors: 0,
        };
      }
      throw error;
    }

    const roots = uniqueIdentityPaths([
      input.reviewed.path,
      ...input.reviewed.relatedPaths,
    ]);
    const retiredFolderRemoteIds = new Set(
      input.reviewed.folderAnchors.map((anchor) => anchor.remoteId),
    );
    await this.commitPluginData((current) => {
      const isRetiredPath = (path: string): boolean => roots.some((root) =>
        isFolderIdentityPathAtOrBelow(path, root));
      const cleared = clearPlanReviewData({
        ...current,
        [KEY_PENDING_CONFLICTS]: current[KEY_PENDING_CONFLICTS].filter(
          (item) => !isRetiredPath(item.path),
        ),
        [KEY_PENDING_DELETES]: current[KEY_PENDING_DELETES].filter(
          (item) => !isRetiredPath(item.path),
        ),
        [KEY_PENDING_ISSUES]: current[KEY_PENDING_ISSUES].filter(
          (item) => !isRetiredPath(item.path),
        ),
        [KEY_LOCAL_FOLDER_MOVE_HINTS]: current[KEY_LOCAL_FOLDER_MOVE_HINTS]
          .filter((hint) => !retiredFolderRemoteIds.has(hint.remoteId)),
      });
      return {
        ...cleared,
        [KEY_PLAN_REVIEW_REVISION]: current[KEY_PLAN_REVIEW_REVISION] + 1,
      };
    });
    return {
      status: "accepted",
      retiredFileAnchors: preview.retiredFileAnchors,
      retiredFolderAnchors: preview.retiredFolderAnchors,
    };
  }

  /**
   * Accept one exact "restore from cloud" subtree review as a state-only
   * transition. The complete remote index remains authoritative; only the old
   * common anchors below the reviewed root are retired so the ordinary V2
   * planner can recreate local folders and download files with its existing
   * durable mutation chain.
   */
  async acceptReviewedFolderSubtreeRestore(input: {
    reviewed: Readonly<FolderSubtreeReviewSnapshotV1>;
    now?: number;
  }): Promise<ReviewedFolderSubtreeRestoreAcceptance> {
    const envelope = this.v2Envelope;
    if (
      !envelope
      || envelope.meta.commitSeq !== input.reviewed.sourceCommitSeq
      || envelope.meta.lifecycleEpoch !== input.reviewed.sourceLifecycleEpoch
      || await this.confirmedDescendantEvidenceBlocked(input.reviewed.scope)
    ) {
      return {
        status: "blocked",
        retiredFileAnchors: 0,
        retiredFolderAnchors: 0,
      };
    }
    const committedAt = input.now ?? Date.now();
    const preview = acceptReviewedFolderSubtreeRestoreV2(
      envelope,
      input.reviewed,
      committedAt,
    );
    if (preview.status !== "accepted") {
      return {
        status: "stale",
        retiredFileAnchors: 0,
        retiredFolderAnchors: 0,
      };
    }

    const expectedCommitSeq = envelope.meta.commitSeq;
    const staleCommit = new Error(
      "Reviewed folder subtree changed before state commit",
    );
    try {
      await this.commitV2State((current) => {
        if (
          current.meta.commitSeq !== expectedCommitSeq
          || current.meta.lifecycleEpoch !== input.reviewed.sourceLifecycleEpoch
          || !sameSyncScope(current.scope, input.reviewed.scope)
        ) throw staleCommit;
        const currentAcceptance = acceptReviewedFolderSubtreeRestoreV2(
          current,
          input.reviewed,
          committedAt,
        );
        if (
          currentAcceptance.status !== "accepted"
          || currentAcceptance.retiredFileAnchors
            !== preview.retiredFileAnchors
          || currentAcceptance.retiredFolderAnchors
            !== preview.retiredFolderAnchors
        ) throw staleCommit;
        return currentAcceptance.envelope;
      });
    } catch (error) {
      if (error === staleCommit) {
        return {
          status: "stale",
          retiredFileAnchors: 0,
          retiredFolderAnchors: 0,
        };
      }
      throw error;
    }

    const retiredFolderRemoteIds = new Set(
      input.reviewed.members
        .filter((member) => member.kind === "folder")
        .map((member) => member.remoteId),
    );
    await this.commitPluginData((current) => {
      const isReviewedPath = (path: string): boolean =>
        isFolderIdentityPathAtOrBelow(path, input.reviewed.path);
      const cleared = clearPlanReviewData({
        ...current,
        [KEY_PENDING_CONFLICTS]: current[KEY_PENDING_CONFLICTS].filter(
          (item) => !isReviewedPath(item.path),
        ),
        [KEY_PENDING_DELETES]: current[KEY_PENDING_DELETES].filter(
          (item) => !isReviewedPath(item.path),
        ),
        [KEY_PENDING_ISSUES]: current[KEY_PENDING_ISSUES].filter(
          (item) => !isReviewedPath(item.path),
        ),
        [KEY_LOCAL_FOLDER_MOVE_HINTS]: current[KEY_LOCAL_FOLDER_MOVE_HINTS]
          .filter((hint) => !retiredFolderRemoteIds.has(hint.remoteId)),
      });
      return {
        ...cleared,
        [KEY_PLAN_REVIEW_REVISION]: current[KEY_PLAN_REVIEW_REVISION] + 1,
      };
    });
    return {
      status: "accepted",
      retiredFileAnchors: preview.retiredFileAnchors,
      retiredFolderAnchors: preview.retiredFolderAnchors,
    };
  }

  /**
   * Publish exact common file state that may subsequently prove a missing
   * folder-identity chain. This remains a StateManager-owned, state-only
   * checkpoint and is blocked by the same recovery facts as folder repair.
   */
  async acceptConfirmedDescendantFileEvidence(input: {
    scope: Readonly<SyncScope>;
    sourceCommitSeq: number;
    entries: readonly BaseFileEntry[];
  }): Promise<ConfirmedDescendantFileEvidenceAcceptance> {
    const envelope = this.v2Envelope;
    if (
      !envelope
      || envelope.meta.commitSeq !== input.sourceCommitSeq
      || await this.confirmedDescendantEvidenceBlocked(input.scope)
    ) {
      return { status: "blocked", accepted: 0 };
    }
    const changedEntries = input.entries.filter(
      (entry) => !sameBaseEntry(this.getBaseEntry(entry.path), entry),
    );
    if (changedEntries.length === 0) {
      return { status: "none", accepted: 0 };
    }

    const ancestorHashes =
      await this.publishPendingV2Ancestors(changedEntries);
    try {
      if (
        this.v2Envelope?.meta.commitSeq !== input.sourceCommitSeq
        || await this.confirmedDescendantEvidenceBlocked(input.scope)
      ) {
        return { status: "blocked", accepted: 0 };
      }
      await this.commitV2State((current) => {
        if (
          current.meta.commitSeq !== input.sourceCommitSeq
          || !sameSyncScope(current.scope, input.scope)
        ) {
          throw new Error(
            "Confirmed descendant file source changed before state commit",
          );
        }
        return attachBaseAncestorHashesV2(
          current,
          upsertBaseStateEnvelopeV2(current, changedEntries),
          changedEntries,
          ancestorHashes,
        );
      });
    } finally {
      this.clearPendingV2AncestorContent(changedEntries);
    }
    return { status: "accepted", accepted: changedEntries.length };
  }

  /**
   * Repair a missing folder-identity chain only when a currently confirmed
   * file anchor proves the same local and remote ancestry. This is a
   * state-only checkpoint: it never authorizes or performs file/folder
   * mutations and cannot claim an unknown empty folder.
   */
  async acceptConfirmedDescendantFolderAnchors(input: {
    scope: Readonly<SyncScope>;
    localFiles: readonly LocalFileEntry[];
    localFolders: readonly LocalFolderEntry[];
    localFolderScanComplete: boolean;
    remoteIdentityComplete: boolean;
    includeFilePath?: (path: string) => boolean;
    includeFolderPath?: (path: string) => boolean;
    recordReconstructionCheckpoint?: boolean;
    now?: number;
  }): Promise<ConfirmedDescendantFolderAcceptance> {
    const envelope = this.v2Envelope;
    if (
      !envelope
      || await this.confirmedDescendantEvidenceBlocked(input.scope)
    ) {
      return {
        status: "blocked",
        accepted: 0,
        evidenceFiles: 0,
      };
    }

    const confirmedAt = input.now ?? Date.now();
    const reduced = acceptConfirmedDescendantFolderAnchorsV2({
      envelope,
      localFiles: input.localFiles,
      localFolders: input.localFolders,
      localFolderScanComplete: input.localFolderScanComplete,
      remoteIdentityComplete: input.remoteIdentityComplete,
      includeFilePath: input.includeFilePath,
      includeFolderPath: input.includeFolderPath,
      confirmedAt,
    });
    if (reduced.status === "rejected") {
      return {
        status: "rejected",
        reason: reduced.reason,
        accepted: 0,
        evidenceFiles: 0,
      };
    }
    if (reduced.accepted === 0) {
      return {
        status: "none",
        accepted: 0,
        evidenceFiles: 0,
      };
    }

    const expectedCommitSeq = envelope.meta.commitSeq;
    const previousFolderAnchorIds = new Set(
      Object.keys(envelope.folderAnchors!.byAnchorId),
    );
    const addedFolderAnchors = Object.values(
      reduced.envelope.folderAnchors!.byAnchorId,
    ).filter((anchor) => !previousFolderAnchorIds.has(anchor.anchorId));
    const reconstructionRoots = addedFolderAnchors
      .filter((anchor) =>
        !addedFolderAnchors.some((candidate) =>
          candidate.anchorId !== anchor.anchorId
          && isSameOrDescendantPath(anchor.lastPath, candidate.lastPath),
        ),
      )
      .sort((left, right) => left.lastPath.localeCompare(right.lastPath))
      .map((anchor) => ({
        path: anchor.lastPath,
        remoteId: anchor.remoteId,
        confirmedGeneration: anchor.confirmedGeneration,
      }));
    await this.commitV2State((current) => {
      if (
        current.meta.commitSeq !== expectedCommitSeq
        || !sameSyncScope(current.scope, input.scope)
      ) {
        throw new Error(
          "Confirmed descendant folder source changed before state commit",
        );
      }
      const currentReduction = acceptConfirmedDescendantFolderAnchorsV2({
        envelope: current,
        localFiles: input.localFiles,
        localFolders: input.localFolders,
        localFolderScanComplete: input.localFolderScanComplete,
        remoteIdentityComplete: input.remoteIdentityComplete,
        includeFilePath: input.includeFilePath,
        includeFolderPath: input.includeFolderPath,
        confirmedAt,
      });
      if (
        currentReduction.status !== "accepted"
        || currentReduction.accepted !== reduced.accepted
        || currentReduction.evidenceFiles !== reduced.evidenceFiles
        || JSON.stringify(currentReduction.supersededFolderRemoteIds ?? [])
          !== JSON.stringify(reduced.supersededFolderRemoteIds ?? [])
      ) {
        throw new Error(
          "Confirmed descendant folder evidence changed before state commit",
        );
      }
      return currentReduction.envelope;
    });
    if (input.recordReconstructionCheckpoint !== false) {
      await this.setConfirmedDescendantFileReconstructionCheckpoint({
        version: 1,
        kind: "confirmed-descendant-file-reconstruction",
        scope: { ...input.scope },
        lifecycleEpoch: reduced.envelope.meta.lifecycleEpoch,
        sourceCommitSeq: reduced.envelope.meta.commitSeq,
        roots: reconstructionRoots,
        startedAt: confirmedAt,
      });
    }
    return {
      status: "accepted",
      accepted: reduced.accepted,
      evidenceFiles: reduced.evidenceFiles,
      ...(reduced.supersededFolderRemoteIds
        ? { supersededFolderRemoteIds: reduced.supersededFolderRemoteIds }
        : {}),
    };
  }

  /**
   * Resume the non-authoritative file-baseline work opened by a confirmed
   * folder-chain repair. A pre-checkpoint build may be recognized only from
   * a same-generation nested anchor cohort plus more than one normal
   * verification batch below that exact subtree.
   */
  async prepareConfirmedDescendantFileReconstruction(input: {
    scope: Readonly<SyncScope>;
    localFolders: readonly LocalFolderEntry[];
    candidateItems: readonly SyncPlanItem[];
    now?: number;
  }): Promise<ConfirmedDescendantFileReconstructionPreparation> {
    const envelope = this.v2Envelope;
    if (!envelope) {
      return { status: "blocked", roots: [] };
    }
    const active =
      this.data[KEY_CONFIRMED_DESCENDANT_FILE_RECONSTRUCTION];
    const relevantConflicts = input.candidateItems.filter((item) =>
      item.type === SyncActionType.Conflict
      && item.reason === PLAN_REASON.newFileBothSides
      && Boolean(item.local)
      && Boolean(item.remote),
    );
    // One normal verification batch's download budget: more than one batch of
    // `newFileBothSides` conflicts is the multi-batch cohort this gate exists
    // for.
    const MULTI_BATCH_CONFLICTS = 10;
    // Keep the stable active-V2 hot path free of even local recovery-journal
    // probes. Only a durable continuation or a multi-batch legacy cohort can
    // enter the reconstruction safety gate.
    if (!active && relevantConflicts.length <= MULTI_BATCH_CONFLICTS) {
      return { status: "none", roots: [] };
    }
    if (await this.confirmedDescendantEvidenceBlocked(input.scope)) {
      return { status: "blocked", roots: [] };
    }
    const localFolderPaths = new Set(
      input.localFolders.map((folder) =>
        normalizeFolderIdentityPath(folder.path)),
    );
    if (active) {
      if (
        this.confirmedDescendantFileReconstructionMatches(
          active,
          envelope,
          localFolderPaths,
        )
      ) {
        return {
          status: "ready",
          roots: structuredClone(active.roots),
        };
      }
      await this.setConfirmedDescendantFileReconstructionCheckpoint(null);
      return { status: "none", roots: [] };
    }

    if (!envelope.folderAnchors) {
      return { status: "none", roots: [] };
    }
    const cohorts = new Map<number, FolderAnchorV2[]>();
    for (const anchor of Object.values(envelope.folderAnchors.byAnchorId)) {
      const cohort = cohorts.get(anchor.confirmedGeneration) ?? [];
      cohort.push(anchor);
      cohorts.set(anchor.confirmedGeneration, cohort);
    }
    const inferredRoots: ConfirmedDescendantFileReconstructionRootV1[] = [];
    for (const cohort of cohorts.values()) {
      if (cohort.length < 2) continue;
      const roots = cohort.filter((anchor) =>
        !cohort.some((candidate) =>
          candidate.anchorId !== anchor.anchorId
          && isSameOrDescendantPath(anchor.lastPath, candidate.lastPath),
        ),
      );
      for (const root of roots) {
        if (
          relevantConflicts.filter((item) =>
            isSameOrDescendantPath(item.path, root.lastPath),
          ).length <= MULTI_BATCH_CONFLICTS
        ) continue;
        inferredRoots.push({
          path: root.lastPath,
          remoteId: root.remoteId,
          confirmedGeneration: root.confirmedGeneration,
        });
      }
    }
    const roots = deduplicateReconstructionRoots(inferredRoots).slice(0, 32);
    if (roots.length === 0) return { status: "none", roots: [] };
    const checkpoint: ConfirmedDescendantFileReconstructionCheckpointV1 = {
      version: 1,
      kind: "confirmed-descendant-file-reconstruction",
      scope: { ...input.scope },
      lifecycleEpoch: envelope.meta.lifecycleEpoch,
      sourceCommitSeq: envelope.meta.commitSeq,
      roots,
      startedAt: input.now ?? Date.now(),
    };
    if (
      !this.confirmedDescendantFileReconstructionMatches(
        checkpoint,
        envelope,
        localFolderPaths,
      )
    ) {
      return { status: "none", roots: [] };
    }
    await this.setConfirmedDescendantFileReconstructionCheckpoint(checkpoint);
    return {
      status: "ready",
      roots: structuredClone(roots),
    };
  }

  async completeConfirmedDescendantFileReconstruction(
    scope: Readonly<SyncScope>,
  ): Promise<boolean> {
    const active =
      this.data[KEY_CONFIRMED_DESCENDANT_FILE_RECONSTRUCTION];
    if (!active || !sameSyncScope(active.scope, scope)) return false;
    await this.setConfirmedDescendantFileReconstructionCheckpoint(null);
    return true;
  }

  get confirmedDescendantFileReconstruction():
    ConfirmedDescendantFileReconstructionCheckpointV1 | null {
    const active =
      this.data[KEY_CONFIRMED_DESCENDANT_FILE_RECONSTRUCTION];
    return active ? structuredClone(active) : null;
  }

  private confirmedDescendantFileReconstructionMatches(
    checkpoint: Readonly<ConfirmedDescendantFileReconstructionCheckpointV1>,
    envelope: Readonly<SyncStateEnvelopeV2>,
    localFolderPaths: ReadonlySet<string>,
  ): boolean {
    if (
      !sameSyncScope(checkpoint.scope, envelope.scope)
      || checkpoint.lifecycleEpoch !== envelope.meta.lifecycleEpoch
      || checkpoint.sourceCommitSeq > envelope.meta.commitSeq
      || !envelope.folderAnchors
    ) return false;
    return checkpoint.roots.every((root) => {
      const anchor = Object.values(envelope.folderAnchors!.byAnchorId).find(
        (candidate) =>
          candidate.remoteId === root.remoteId
          && candidate.lastPath === root.path
          && candidate.confirmedGeneration === root.confirmedGeneration,
      );
      const remote = envelope.remoteIndex.itemsById[root.remoteId];
      return Boolean(
        anchor
        && remote?.kind === "folder"
        && remote.parentId === anchor.parentRemoteId
        && (
          anchor.remoteETag === undefined
          || remote.eTag === anchor.remoteETag
        )
        && localFolderPaths.has(normalizeFolderIdentityPath(root.path)),
      );
    });
  }

  private async setConfirmedDescendantFileReconstructionCheckpoint(
    checkpoint:
      Readonly<ConfirmedDescendantFileReconstructionCheckpointV1> | null,
  ): Promise<void> {
    const next = checkpoint
      ? readConfirmedDescendantFileReconstructionCheckpointV1(checkpoint)
      : null;
    if (checkpoint && !next) {
      throw new Error(
        "Confirmed descendant file reconstruction checkpoint is invalid",
      );
    }
    await this.commitPluginData((current) =>
      JSON.stringify(
        current[KEY_CONFIRMED_DESCENDANT_FILE_RECONSTRUCTION],
      ) === JSON.stringify(next)
        ? current
        : {
            ...current,
            [KEY_CONFIRMED_DESCENDANT_FILE_RECONSTRUCTION]: next,
          },
    );
  }

  private async confirmedDescendantEvidenceBlocked(
    scope: Readonly<SyncScope>,
  ): Promise<boolean> {
    const envelope = this.v2Envelope;
    return (
      !envelope
      || Boolean(this.v2StateLoadBlock)
      || !sameSyncScope(scope, envelope.scope)
      || this.mutationLedgerCorrupt
      || this.mutationRecoveryQuarantineCorrupt
      || this.mutationLedger.length > 0
      || this.data[KEY_V2_RECOVERY_QUARANTINE].length > 0
      || Boolean(envelope.remoteScopeRecovery)
      || Boolean(this.data[KEY_PLAN_REVIEW_ACTIVE])
      || Boolean(this.data[KEY_SYNC_SCOPE_EXPANSION])
      || this.activeV2MigrationHold !== null
      || this.v2CorruptRecoveryHold !== null
      || await this.hasV2RecoveryJournal()
    );
  }

  private async inspectSyncScopeExpansion(
    marker: Readonly<SyncScopeExpansionMarkerV1>,
    scope: Readonly<SyncScope>,
  ): Promise<"ready" | "blocked" | "stale" | "drifted" | "already-applied"> {
    const envelope = this.v2Envelope;
    if (
      !envelope
      || this.v2StateLoadBlock
      || !sameSyncScope(scope, marker.source.scope)
      || !sameSyncScope(envelope.scope, marker.source.scope)
      || envelope.meta.lifecycleEpoch !== marker.source.lifecycleEpoch
      || this.data[KEY_SYNC_PATH_SETTINGS_REVISION] !== marker.revision
      || this.data[KEY_SYNC_PATH_SETTINGS_FINGERPRINT]
        !== marker.targetSettingsFingerprint
    ) return "stale";

    // The marker still belongs to the same settings and cloud, but the state it
    // was composed against moved underneath it. That invalidates its folder
    // evidence; whether it also invalidates its requirement depends on whether
    // it still owes a complete remote identity snapshot (see
    // `scopeExpansionRequirementStillInForce`).
    if (envelope.meta.commitSeq < marker.source.commitSeq) return "drifted";

    if (await this.scopeExpansionBlockedByUnsettledState()) return "blocked";

    const authorizedFolders = materializeSyncScopeExpansionFolders(
      marker,
      envelope,
    );
    const exactAcceptedRemoteIds = new Set<string>();
    for (const folder of authorizedFolders) {
      const exact = Object.values(
        envelope.folderAnchors?.byAnchorId ?? {},
      ).some((anchor) =>
        anchor.remoteId === folder.driveId
        && anchor.lastPath === folder.path
        && anchor.parentRemoteId === folder.parentId
      );
      if (exact) exactAcceptedRemoteIds.add(folder.driveId);
    }
    if (
      exactAcceptedRemoteIds.size > 0
      && exactAcceptedRemoteIds.size !== authorizedFolders.length
    ) return "stale";

    const currentFingerprint = await syncScopeExpansionAnchorFingerprint(
      envelope,
      exactAcceptedRemoteIds,
    );
    if (currentFingerprint !== marker.source.anchorFingerprint) return "drifted";
    return (
      !marker.requiresCompleteRemoteIdentitySnapshot
      && exactAcceptedRemoteIds.size === authorizedFolders.length
    )
      ? "already-applied"
      : "ready";
  }

  /**
   * Settled-state gate shared by the scope-expansion checks: a scope change or
   * expansion must not consume itself while recovery, review or quarantine
   * state is still open.
   */
  private async scopeExpansionBlockedByUnsettledState(): Promise<boolean> {
    return this.mutationLedgerCorrupt
      || this.mutationRecoveryQuarantineCorrupt
      || this.mutationLedger.length > 0
      || this.data[KEY_V2_RECOVERY_QUARANTINE].length > 0
      || Boolean(this.v2Envelope?.remoteScopeRecovery)
      || this.data[KEY_PLAN_REVIEW_ACTIVE]
      || this.activeV2MigrationHold !== null
      || this.v2CorruptRecoveryHold !== null
      || await this.hasV2RecoveryJournal();
  }

  /**
   * A scope-expansion marker that drifted (commit sequence or anchor
   * fingerprint) is retired as stale. That is only safe when its requirement
   * is moot. A marker that still owes a **complete remote identity snapshot**
   * is not moot while the settings that created it are still in force:
   * dropping it lets the round plan against the old scope's index — the
   * 2026-12-14 field log retired such a marker and then deleted a cloud copy
   * the excluded-then-reincluded scope had not seen.
   */
  private scopeExpansionRequirementStillInForce(
    marker: Readonly<SyncScopeExpansionMarkerV1>,
    scope: Readonly<SyncScope>,
  ): boolean {
    const envelope = this.v2Envelope;
    return marker.requiresCompleteRemoteIdentitySnapshot === true
      && envelope != null
      && !this.v2StateLoadBlock
      && sameSyncScope(scope, marker.source.scope)
      && sameSyncScope(envelope.scope, marker.source.scope)
      && envelope.meta.lifecycleEpoch === marker.source.lifecycleEpoch
      && this.data[KEY_SYNC_PATH_SETTINGS_REVISION] === marker.revision
      && this.data[KEY_SYNC_PATH_SETTINGS_FINGERPRINT]
        === marker.targetSettingsFingerprint;
  }

  private clearSyncScopeExpansion(expectedRevision: number): Promise<void> {
    return this.commitPluginData((current) => {
      const marker = current[KEY_SYNC_SCOPE_EXPANSION];
      if (!marker || marker.revision !== expectedRevision) return current;
      return {
        ...current,
        [KEY_SYNC_SCOPE_EXPANSION]: null,
      };
    });
  }

  async applyRemoteMutations(
    upserts: RemoteFileEntry[],
    deletedPaths: string[],
  ): Promise<void> {
    assertRemoteUpsertsHaveParentIdentity(upserts);
    if (!this.v2Envelope) {
      throw new Error("Remote state mutation requires an active V2 state controller");
    }
    await this.commitV2State((current) => {
      const projection = projectStatePathViewV2(current);
      const nextEntries = new Map(
        projection.remoteEntries.map((entry) => [entry.path, entry]),
      );
      for (const path of deletedPaths) nextEntries.delete(path);
      for (const entry of upserts) nextEntries.set(entry.path, entry);
      return replaceRemoteStateEnvelopeV2(current, {
        entries: [...nextEntries.values()],
        folders: projection.remoteFolders,
        deltaLink: current.remoteIndex.deltaLink,
        scope: current.scope,
      });
    });
  }

  /** Convert a LocalFileEntry + RemoteFileEntry pair into a BaseFileEntry */
  static toBaseEntry(local: LocalFileEntry, remote: RemoteFileEntry): BaseFileEntry {
    return {
      path: local.path,
      hash: local.hash,
      size: local.size,
      eTag: remote.eTag,
    };
  }

  // ---- Pending Conflicts ----

  get pendingConflicts(): SyncPlanItem[] {
    return this.data[KEY_PENDING_CONFLICTS];
  }

  async addPendingConflict(item: SyncPlanItem): Promise<void> {
    await this.upsertPendingConflicts([item]);
  }

  async upsertPendingConflicts(items: SyncPlanItem[]): Promise<void> {
    await this.save((current) => {
      // W2 2026-10-24: round ends re-upsert unresolved rows whose content is
      // byte-identical (decisionToken derives deterministically). Keep
      // `current` when the merge changes nothing so the commit short-circuit
      // skips the full data.json write.
      const next = upsertPlanItems(current[KEY_PENDING_CONFLICTS], items);
      return next === current[KEY_PENDING_CONFLICTS]
        ? current
        : { ...current, [KEY_PENDING_CONFLICTS]: next };
    });
  }

  async removePendingConflict(path: string): Promise<void> {
    await this.save((current) => ({
      ...current,
      [KEY_PENDING_CONFLICTS]: current[KEY_PENDING_CONFLICTS].filter(
        (i) => i.path !== path,
      ),
    }));
  }

  async prunePendingConflicts(activePaths: Iterable<string>): Promise<void> {
    const active = new Set(activePaths);
    await this.save((current) => {
      const next = current[KEY_PENDING_CONFLICTS].filter((item) =>
        active.has(item.path),
      );
      return next.length === current[KEY_PENDING_CONFLICTS].length
        ? current
        : { ...current, [KEY_PENDING_CONFLICTS]: next };
    });
  }

  // ---- Pending Remote Deletes ----

  get pendingRemoteDeletes(): SyncPlanItem[] {
    return this.data[KEY_PENDING_DELETES];
  }

  async addPendingDelete(item: SyncPlanItem): Promise<void> {
    await this.upsertPendingDeletes([item]);
  }

  async upsertPendingDeletes(items: SyncPlanItem[]): Promise<void> {
    await this.save((current) => {
      // W2 2026-10-24: same byte-identical round-end re-upsert short-circuit
      // as upsertPendingConflicts.
      const next = upsertPlanItems(current[KEY_PENDING_DELETES], items);
      return next === current[KEY_PENDING_DELETES]
        ? current
        : { ...current, [KEY_PENDING_DELETES]: next };
    });
  }

  async removePendingDelete(path: string): Promise<void> {
    await this.save((current) => {
      const decisions = withoutLocalDeleteDecisionPaths(
        current[KEY_LOCAL_DELETE_DECISIONS],
        new Set([path]),
      );
      return {
        ...current,
        [KEY_PENDING_DELETES]: current[KEY_PENDING_DELETES].filter(
          (i) => i.path !== path,
        ),
        ...(decisions.changed
          ? { [KEY_LOCAL_DELETE_DECISIONS]: decisions.records }
          : {}),
      };
    });
  }

  async prunePendingDeletes(activePaths: Iterable<string>): Promise<void> {
    const active = new Set(activePaths);
    await this.save((current) => {
      const next = current[KEY_PENDING_DELETES].filter((item) =>
        active.has(item.path),
      );
      return next.length === current[KEY_PENDING_DELETES].length
        ? current
        : { ...current, [KEY_PENDING_DELETES]: next };
    });
  }

  // ---- Local delete decisions ----

  get localDeleteDecisions(): LocalDeleteDecisionV1[] {
    return this.data[KEY_LOCAL_DELETE_DECISIONS];
  }

  /**
   * Merge one confirmation into the device-local record for its scope.
   *
   * Re-confirming a path supersedes its previous fact hash. The record token
   * is scope-derived, so separate confirmations in the same vault/account/scope
   * share one record and one data.json key.
   */
  async addLocalDeleteDecisions(input: {
    kind?: LocalDeleteDecisionKind;
    recordToken: string;
    paths: readonly string[];
    hashes: readonly string[];
    now?: number;
  }): Promise<void> {
    const kind: LocalDeleteDecisionKind = input.kind ?? "file";
    if (
      input.recordToken.length === 0
      || input.paths.length !== input.hashes.length
      || input.paths.length === 0
    ) {
      throw new Error("Local delete decision paths and hashes must align");
    }
    const paths = [...input.paths];
    if (new Set(paths).size !== paths.length) {
      throw new Error("Local delete decision paths must be unique");
    }
    const incoming = new Map<string, string>();
    for (let index = 0; index < paths.length; index++) {
      incoming.set(paths[index], input.hashes[index]);
    }
    const now = input.now ?? Date.now();
    await this.save((current) => {
      const nextRecords: LocalDeleteDecisionV1[] = [];
      let existing: LocalDeleteDecisionV1 | null = null;
      for (const record of current[KEY_LOCAL_DELETE_DECISIONS]) {
        if (record.token === input.recordToken) {
          if (record.kind !== kind) continue;
          const hashes = parseLocalDeleteDecisionHashes(record.planDigest);
          if (!hashes || hashes.length !== record.paths.length) {
            // An unreadable record can never authorize anything; replace it.
            continue;
          }
          existing = record;
          continue;
        }
        const hashes = parseLocalDeleteDecisionHashes(record.planDigest);
        if (!hashes || hashes.length !== record.paths.length) {
          nextRecords.push(record);
          continue;
        }
        const keepPaths: string[] = [];
        const keepHashes: string[] = [];
        for (let index = 0; index < record.paths.length; index++) {
          if (incoming.has(record.paths[index])) continue;
          keepPaths.push(record.paths[index]);
          keepHashes.push(hashes[index]);
        }
        if (keepPaths.length > 0) {
          nextRecords.push({
            ...record,
            paths: keepPaths,
            planDigest: serializeLocalDeleteDecisionHashes(keepHashes),
          });
        }
      }
      const mergedPaths: string[] = [];
      const mergedHashes: string[] = [];
      if (existing) {
        const hashes = parseLocalDeleteDecisionHashes(existing.planDigest);
        if (hashes && hashes.length === existing.paths.length) {
          for (let index = 0; index < existing.paths.length; index++) {
            if (incoming.has(existing.paths[index])) continue;
            mergedPaths.push(existing.paths[index]);
            mergedHashes.push(hashes[index]);
          }
        }
      }
      for (const [path, hash] of incoming) {
        mergedPaths.push(path);
        mergedHashes.push(hash);
      }
      nextRecords.push({
        kind,
        token: input.recordToken,
        paths: mergedPaths,
        planDigest: serializeLocalDeleteDecisionHashes(mergedHashes),
        createdAt: existing?.createdAt ?? now,
      });
      if (
        JSON.stringify(nextRecords)
          === JSON.stringify(current[KEY_LOCAL_DELETE_DECISIONS])
      ) return current;
      return { ...current, [KEY_LOCAL_DELETE_DECISIONS]: nextRecords };
    });
  }

  /** Remove paths from every decision record (reject, retire, out-of-scope). */
  async removeLocalDeleteDecisionPaths(
    paths: Iterable<string>,
  ): Promise<void> {
    const removed = new Set(paths);
    if (removed.size === 0) return;
    await this.save((current) => {
      const next: LocalDeleteDecisionV1[] = [];
      let changed = false;
      for (const record of current[KEY_LOCAL_DELETE_DECISIONS]) {
        const hashes = parseLocalDeleteDecisionHashes(record.planDigest);
        if (!hashes || hashes.length !== record.paths.length) {
          next.push(record);
          continue;
        }
        const keepPaths: string[] = [];
        const keepHashes: string[] = [];
        for (let index = 0; index < record.paths.length; index++) {
          if (removed.has(record.paths[index])) {
            changed = true;
            continue;
          }
          keepPaths.push(record.paths[index]);
          keepHashes.push(hashes[index]);
        }
        if (keepPaths.length > 0) {
          next.push({
            ...record,
            paths: keepPaths,
            planDigest: serializeLocalDeleteDecisionHashes(keepHashes),
          });
        }
      }
      if (!changed) return current;
      return { ...current, [KEY_LOCAL_DELETE_DECISIONS]: next };
    });
  }

  /**
   * Remove successfully deleted paths from their decision records after the
   * delete checkpoint settled. The stored hash of every remaining path stays
   * byte-identical, so a changed failed path cannot inherit the confirmation.
   */
  async settleLocalDeleteDecisions(
    settled: ReadonlyArray<{ token: string; path: string }>,
  ): Promise<void> {
    if (settled.length === 0) return;
    const byToken = new Map<string, Set<string>>();
    for (const entry of settled) {
      const paths = byToken.get(entry.token) ?? new Set<string>();
      paths.add(entry.path);
      byToken.set(entry.token, paths);
    }
    await this.save((current) => {
      const next: LocalDeleteDecisionV1[] = [];
      let changed = false;
      for (const record of current[KEY_LOCAL_DELETE_DECISIONS]) {
        const removed = byToken.get(record.token);
        if (!removed || removed.size === 0) {
          next.push(record);
          continue;
        }
        const hashes = parseLocalDeleteDecisionHashes(record.planDigest);
        if (!hashes || hashes.length !== record.paths.length) {
          next.push(record);
          continue;
        }
        const keepPaths: string[] = [];
        const keepHashes: string[] = [];
        for (let index = 0; index < record.paths.length; index++) {
          if (removed.has(record.paths[index])) {
            changed = true;
            continue;
          }
          keepPaths.push(record.paths[index]);
          keepHashes.push(hashes[index]);
        }
        if (keepPaths.length > 0) {
          next.push({
            ...record,
            paths: keepPaths,
            planDigest: serializeLocalDeleteDecisionHashes(keepHashes),
          });
        }
      }
      if (!changed) return current;
      return { ...current, [KEY_LOCAL_DELETE_DECISIONS]: next };
    });
  }

  // ---- Pending file issues ----

  get pendingIssues(): PendingIssue[] {
    return this.data[KEY_PENDING_ISSUES];
  }

  /** Mirror of the paths settled as SkipLargeFile in the last completed plan
   *  (2026-09-16 方案单 §十二: skip rows render incrementally). Pure
   *  bookkeeping — never a rule owner for the exclusion itself. */
  getSizeExclusionBaseline(): readonly string[] {
    return normalizeSizeExclusionBaseline(
      this.data[KEY_SIZE_EXCLUSION_BASELINE],
    );
  }

  async commitSizeExclusionBaseline(paths: readonly string[]): Promise<void> {
    // W8 2026-10-25: the round-end mirror is overwritten wholesale after
    // every completed plan. Keep the current value when the settled path set
    // is unchanged (order and duplicates carry no meaning — the consumer
    // reads it back into a Set), so an idle round skips the full data.json
    // write instead of emitting a `keys: []` commit.
    const next = [...normalizeSizeExclusionBaseline(paths)];
    await this.commitPluginData((pluginData) => {
      const existing = normalizeSizeExclusionBaseline(
        pluginData[KEY_SIZE_EXCLUSION_BASELINE],
      );
      const existingPaths = new Set(existing);
      if (
        existing.length === next.length
        && next.every((path) => existingPaths.has(path))
      ) {
        return pluginData;
      }
      return { ...pluginData, [KEY_SIZE_EXCLUSION_BASELINE]: next };
    });
  }

  async reconcilePendingIssues(
    issues: PendingIssue[],
    resolvedPaths: Iterable<string>,
  ): Promise<void> {
    const resolved = new Set(resolvedPaths);
    await this.save((current) => {
      const byPath = new Map(
        current[KEY_PENDING_ISSUES].map((issue) => [issue.path, { ...issue }]),
      );
      for (const path of resolved) {
        byPath.delete(path);
      }
      for (const issue of issues) {
        const nextIssue = { ...issue };
        const existing = byPath.get(issue.path);
        if (issue.actionType === SyncActionType.FolderDeferred) {
          delete nextIssue.consecutiveFailures;
          byPath.set(issue.path, nextIssue);
          continue;
        }
        // M17: merge consecutive failures — same version increments counter.
        // === handles undefined correctly: both undefined → same version.
        if (
          existing
          && issue.localHash === existing.localHash
          && (issue.remoteETag ?? "") === (existing.remoteETag ?? "")
        ) {
          nextIssue.consecutiveFailures = (existing.consecutiveFailures ?? 1) + 1;
        } else if (existing && (issue.localHash !== existing.localHash || issue.remoteETag !== existing.remoteETag)) {
          // Network failures are a property of the link, not of the bytes:
          // a file whose transfer keeps timing out across rebuilds (e.g. a
          // plugin re-bundled during a slow-network window) must keep
          // accumulating so the breaker can back it off. The same holds for
          // transfer-remote-moving (2026-09-28): every attempt of a hot file
          // (recording part, in-flight photo) sees a newer remote version,
          // so a version reset would never let the breaker arm. Version
          // change still resets the counter for content-class failures.
          nextIssue.consecutiveFailures = issue.issueCode === "transfer-network"
            || issue.issueCode === "transfer-remote-moving"
            ? (existing.consecutiveFailures ?? 1) + 1
            : 1;
        }
        // Breaker deferral rounds (RetryLater) are not fresh evidence about
        // the link — keep the last real failure time so the backoff window
        // can expire and grant the next real attempt.
        if (
          issue.actionType === SyncActionType.RetryLater
          && issue.issueCode !== undefined
          && issue.issueCode === existing?.issueCode
          && (issue.issueCode === "transfer-network"
            || issue.issueCode === "transfer-remote-moving")
        ) {
          nextIssue.updatedAt = existing.updatedAt;
        }
        byPath.set(issue.path, nextIssue);
      }
      const next = [...byPath.values()];
      return samePendingIssues(current[KEY_PENDING_ISSUES], next)
        ? current
        : { ...current, [KEY_PENDING_ISSUES]: next };
    });
  }

  /** Reset all M17 circuit breaker counters. Call after auth scope change
   *  (re-login with broader permissions) so old failures don't block retries. */
  async resetCircuitBreakers(): Promise<void> {
    await this.save((current) => {
      const nextIssues = current[KEY_PENDING_ISSUES].map((issue) => ({ ...issue }));
      let changed = false;
      for (const issue of nextIssues) {
        if (issue.consecutiveFailures && issue.consecutiveFailures > 0) {
          issue.consecutiveFailures = 0;
          changed = true;
        }
      }
      return changed ? { ...current, [KEY_PENDING_ISSUES]: nextIssues } : current;
    });
  }

  /** Retire pending issue rows the fresh plan no longer produces: by exact
   *  (path, issueCode) when `activeIssueCodesByPath` is given (a planned path
   *  missing the row's code retires it — F44), otherwise by path; rows without
   *  a code and execution-phase rows keep the old rules. */
  async prunePendingIssues(
    activePaths: Iterable<string>,
    options: {
      onlyIssueCodes?: ReadonlySet<string>;
      activeIssueCodesByPath?: ReadonlyMap<string, ReadonlySet<string>>;
    } = {},
  ): Promise<void> {
    const active = new Set(activePaths);
    const restrict = options.onlyIssueCodes;
    const liveCodes = options.activeIssueCodesByPath;
    await this.save((current) => {
      const next = current[KEY_PENDING_ISSUES].filter((issue) => {
        if (!restrict) return active.has(issue.path);
        if (!restrict.has(issue.issueCode ?? "")) {
          // Execution-phase rows keep retry semantics; pre-code rows follow path.
          return issue.actionType !== SyncActionType.FolderDeferred
            || issue.issueCode !== undefined
            || active.has(issue.path);
        }
        const codes = liveCodes?.get(issue.path);
        if (codes !== undefined) return codes.has(issue.issueCode ?? "");
        return active.has(issue.path);
      });
      return next.length === current[KEY_PENDING_ISSUES].length
        ? current
        : { ...current, [KEY_PENDING_ISSUES]: next };
    });
  }

  /** Retire only the reviewed issue rows that one explicit side action settled. */
  async retirePendingIssues(paths: Iterable<string>): Promise<void> {
    const retired = new Set(paths);
    if (retired.size === 0) return;
    await this.save((current) => {
      const next = current[KEY_PENDING_ISSUES].filter((issue) =>
        !retired.has(issue.path),
      );
      return next.length === current[KEY_PENDING_ISSUES].length
        ? current
        : { ...current, [KEY_PENDING_ISSUES]: next };
    });
  }

  /**
   * Retire operational state that no longer belongs to this device's file
   * scope. This is deliberately separate from durable sync history: an old
   * failure remains auditable, but it must not keep the current UI blocked
   * after the user excludes the owning path.
   */
  async retirePendingStateForPaths(
    shouldRetire: (path: string) => boolean,
    invalidatePlanReview = false,
  ): Promise<void> {
    await this.save((current) => {
      const pendingConflicts = current[KEY_PENDING_CONFLICTS].filter(
        (item) => !shouldRetire(item.path),
      );
      const pendingDeletes = current[KEY_PENDING_DELETES].filter(
        (item) => !shouldRetire(item.path),
      );
      const pendingIssues = current[KEY_PENDING_ISSUES].filter(
        (item) => !shouldRetire(item.path),
      );
      const reviewedPathRetired = current[KEY_PLAN_REVIEW_ITEMS].some(
        (item) => shouldRetire(item.path),
      );
      const retiredDecisionPaths = new Set(
        current[KEY_LOCAL_DELETE_DECISIONS]
          .flatMap((record) => record.paths)
          .filter((path) => shouldRetire(path)),
      );
      const decisions = withoutLocalDeleteDecisionPaths(
        current[KEY_LOCAL_DELETE_DECISIONS],
        retiredDecisionPaths,
      );
      const clearReview = invalidatePlanReview || reviewedPathRetired;
      const changed =
        pendingConflicts.length !== current[KEY_PENDING_CONFLICTS].length
        || pendingDeletes.length !== current[KEY_PENDING_DELETES].length
        || pendingIssues.length !== current[KEY_PENDING_ISSUES].length
        || decisions.changed
        || clearReview;
      if (!changed) return current;
      return {
        ...current,
        [KEY_PENDING_CONFLICTS]: pendingConflicts,
        [KEY_PENDING_DELETES]: pendingDeletes,
        [KEY_PENDING_ISSUES]: pendingIssues,
        ...(decisions.changed
          ? { [KEY_LOCAL_DELETE_DECISIONS]: decisions.records }
          : {}),
        ...(clearReview
          ? {
              [KEY_PLAN_REVIEW_ACTIVE]: false,
              [KEY_PLAN_REVIEW_COUNTS]: null,
              [KEY_PLAN_REVIEW_ITEMS]: [],
              [KEY_PLAN_REVIEW_DIGEST]: "",
              [KEY_PLAN_REVIEW_REVISION]:
                current[KEY_PLAN_REVIEW_REVISION] + 1,
              [KEY_PLAN_REVIEW_SCOPE]: null,
              [KEY_PLAN_REVIEW_CANONICAL_IDENTITY]: null,
            }
          : {}),
      };
    });
  }

  // ---- Plan Review ----

  get planReviewActive(): boolean {
    if (isActiveMigrationHoldV2(this.migrationHold)) {
      return true;
    }
    return this.data[KEY_PLAN_REVIEW_ACTIVE];
  }

  get planReviewCounts(): PlanReviewCounts | null {
    return isActiveMigrationHoldV2(this.migrationHold)
      ? structuredClone(this.migrationHold.canonicalReview.counts)
      : this.data[KEY_PLAN_REVIEW_COUNTS];
  }

  get planReviewItems(): PlanReviewItem[] {
    return isActiveMigrationHoldV2(this.migrationHold)
      ? structuredClone(this.migrationHold.items)
      : this.data[KEY_PLAN_REVIEW_ITEMS];
  }

  get planReviewRevision(): number {
    return isActiveMigrationHoldV2(this.migrationHold)
      ? this.migrationHold.revision
      : this.data[KEY_PLAN_REVIEW_REVISION];
  }

  get planReviewScope(): SyncScope | null {
    return isActiveMigrationHoldV2(this.migrationHold)
      ? { ...this.migrationHold.scope }
      : this.data[KEY_PLAN_REVIEW_SCOPE];
  }

  get planReviewCanonicalIdentity(): CanonicalPlanIdentityV2 | null {
    if (isActiveMigrationHoldV2(this.migrationHold)) {
      return structuredClone(this.migrationHold.canonicalIdentity);
    }
    const identity = this.data[KEY_PLAN_REVIEW_CANONICAL_IDENTITY];
    return identity ? structuredClone(identity) : null;
  }

  get planReviewAuthorization(): PlanReviewAuthorization | null {
    if (
      !this.planReviewActive
      || this.planReviewRevision < 1
      || !this.planReviewScope
    ) return null;
    const canonicalIdentity = this.planReviewCanonicalIdentity;
    if (
      canonicalIdentity
      && (
        !sameSyncScope(canonicalIdentity.scope, this.planReviewScope)
        || canonicalIdentity.digest !== this.planReviewDigest
      )
    ) return null;
    return {
      revision: this.planReviewRevision,
      scope: { ...this.planReviewScope },
      ...(canonicalIdentity ? { canonicalIdentity } : {}),
      ...(isActiveMigrationHoldV2(this.migrationHold)
        ? { reviewKind: migrationHoldReviewKindV2(this.migrationHold) }
        : {}),
    };
  }

  get activeV2MigrationHold(): MigrationHoldV2 | null {
    return isActiveMigrationHoldV2(this.migrationHold)
      ? structuredClone(this.migrationHold)
      : null;
  }

  async stageV2MigrationHold(input: {
    candidate: SyncStateEnvelopeV2;
    source: Public113MigrationInput;
    reviewKind: V2ActivationReviewKind;
    plan: {
      items: SyncPlanItem[];
      lastTotalFiles: number;
      canonicalIdentity?: CanonicalPlanIdentityV2;
      canonicalReview?: { counts: PlanReviewCounts; impactCount: number };
    };
    now?: number;
  }): Promise<MigrationHoldV2> {
    if (this.v2StateLoadBlock) {
      throw new Error("Cannot stage migration while V2 load recovery is unresolved");
    }
    if (!this.migrationHoldStore) {
      throw new Error("V2 migration hold storage is unavailable");
    }
    if (this.v2Envelope || !this.legacyStateAllowed) {
      throw new Error("Cannot stage a new migration hold after V2 activation");
    }
    if (!input.plan.canonicalIdentity || !input.plan.canonicalReview) {
      throw new Error("V2 migration hold requires a sealed canonical plan");
    }
    const currentHold = this.activeV2MigrationHold;
    const sourceStateDigest =
      await this.reconcilePreManifestMigrationArtifacts({
        candidate: input.candidate,
        source: input.source,
        forceReplace: Boolean(
          currentHold
          && (
            !await public113MigrationInputDigestMatches(
              input.source,
              currentHold.sourceStateDigest,
            )
            || migrationHoldReviewKindV2(currentHold) !== input.reviewKind
            || !sameCanonicalPlanIdentityV2(
              currentHold.canonicalIdentity,
              input.plan.canonicalIdentity,
            )
            || !sameStateV2MigrationCandidate(
              currentHold.candidate,
              input.candidate,
            )
          )
        ),
      });
    const hold = await this.migrationHoldStore.publishPending({
      candidate: input.candidate,
      sourceStateDigest,
      reviewKind: input.reviewKind,
      canonicalIdentity: input.plan.canonicalIdentity,
      canonicalReview: input.plan.canonicalReview,
      items: input.plan.items,
      lastTotalFiles: input.plan.lastTotalFiles,
      now: input.now,
    });
    this.migrationHold = hold;
    return structuredClone(hold);
  }

  async confirmV2MigrationHold(input: {
    authorization: PlanReviewAuthorization;
    candidate: SyncStateEnvelopeV2;
    canonicalIdentity: CanonicalPlanIdentityV2;
    protocolBinding: SharedSyncProtocolBinding;
    now?: number;
  }): Promise<MigrationHoldV2 | null> {
    if (!await this.isCurrentV2MigrationAuthorization(input)) return null;
    const hold = this.activeV2MigrationHold;
    if (!hold || !this.migrationHoldStore) return null;
    const confirmed = await this.migrationHoldStore.confirm(
      hold.revision,
      hold.canonicalIdentity,
      input.protocolBinding,
      input.now,
    );
    if (confirmed) this.migrationHold = confirmed;
    return confirmed ? structuredClone(confirmed) : null;
  }

  async checkpointPendingFirstSyncProtocolBinding(input: {
    authorization: PlanReviewAuthorization;
    candidate: SyncStateEnvelopeV2;
    canonicalIdentity: CanonicalPlanIdentityV2;
    protocolBinding: SharedSyncProtocolBindingV2;
    now?: number;
  }): Promise<MigrationHoldV2 | null> {
    if (
      input.authorization.reviewKind !== "v2-first-sync"
      && input.authorization.reviewKind !== "v2-rs-adoption"
      || !isSharedSyncProtocolBindingV2(input.protocolBinding)
      || !await this.isCurrentV2MigrationAuthorization(input)
    ) {
      return null;
    }
    const hold = this.activeV2MigrationHold;
    if (
      !hold
      || hold.phase !== "pending"
      || (
        migrationHoldReviewKindV2(hold) !== "v2-first-sync"
        && migrationHoldReviewKindV2(hold) !== "v2-rs-adoption"
      )
      || !this.migrationHoldStore
    ) {
      return null;
    }
    const checkpointed =
      await this.migrationHoldStore.checkpointPendingProtocolBinding(
        hold.revision,
        hold.canonicalIdentity,
        input.protocolBinding,
        input.now,
      );
    if (checkpointed) this.migrationHold = checkpointed;
    return checkpointed ? structuredClone(checkpointed) : null;
  }

  /**
   * Revalidate a pending public-1.1.3 migration review without acquiring any
   * remote capability. The executor calls this before shared protocol I/O;
   * confirmV2MigrationHold calls it again afterwards so a local source change
   * during the remote request still cannot commit the hold.
   */
  async isCurrentV2MigrationAuthorization(
    input: V2MigrationAuthorizationInput,
  ): Promise<boolean> {
    const hold = this.activeV2MigrationHold;
    if (!this.matchesPendingV2MigrationAuthorization(input, hold)) {
      return false;
    }
    const source = await this.readPublic113MigrationInput();
    const currentHold = this.activeV2MigrationHold;
    return (
      this.matchesPendingV2MigrationAuthorization(input, currentHold)
      && await public113MigrationInputDigestMatches(
        source,
        currentHold.sourceStateDigest,
      )
    );
  }

  private matchesPendingV2MigrationAuthorization(
    input: V2MigrationAuthorizationInput,
    hold: MigrationHoldV2 | null,
  ): hold is MigrationHoldV2 {
    return Boolean(
      hold
      && hold.phase === "pending"
      && this.migrationHoldStore
      && input.authorization.reviewKind === migrationHoldReviewKindV2(hold)
      && input.authorization.revision === hold.revision
      && sameSyncScope(input.authorization.scope, hold.scope)
      && sameCanonicalPlanIdentityV2(
        input.authorization.canonicalIdentity,
        hold.canonicalIdentity,
      )
      && sameCanonicalPlanIdentityV2(
        input.canonicalIdentity,
        hold.canonicalIdentity,
      )
      && sameStateV2MigrationCandidate(input.candidate, hold.candidate)
    );
  }

  async commitConfirmedV2MigrationHold(
    expected: Pick<MigrationHoldV2, "revision" | "canonicalIdentity">,
    now = Date.now(),
    purpose: "ordinary" | "legacy-mutation-recovery" = "ordinary",
  ): Promise<{
    migration: StateV2MigrationResult;
    hold: MigrationHoldV2;
  }> {
    const hold = this.activeV2MigrationHold;
    const legacyMutationRecovery =
      purpose === "legacy-mutation-recovery";
    if (
      !hold
      || hold.phase !== "confirmed"
      || hold.revision !== expected.revision
      || !sameCanonicalPlanIdentityV2(
        hold.canonicalIdentity,
        expected.canonicalIdentity,
      )
      || this.v2Envelope
      || !this.legacyStateAllowed
      || this.mutationLedgerCorrupt
      || this.mutationRecoveryQuarantineCorrupt
      || (
        !legacyMutationRecovery
        && this.mutationLedger.length > 0
      )
      || (
        legacyMutationRecovery
        && this.mutationLedger.length === 0
      )
      || !hold.protocolBinding
    ) {
      throw new Error(
        "V2 migration hold cannot commit authority from the current state",
      );
    }
    const source = await this.readPublic113MigrationInput();
    if (
      hold.candidate.meta.lifecycleEpoch !== source.lifecycleEpoch + 1
      || !await public113MigrationInputDigestMatches(
        source,
        hold.sourceStateDigest,
      )
    ) {
      throw new Error(
        "V2 migration hold cannot commit after the public 1.1.3 input changed",
      );
    }
    const paths = this.bookPaths();
    await this.reconcilePreManifestMigrationArtifacts({
      candidate: hold.candidate,
      source,
    });
    if (!await public113MigrationInputDigestMatches(
      source,
      hold.sourceStateDigest,
    )) {
      throw new Error(
        "V2 migration hold source changed before authority commit",
      );
    }
    const indexedDbFactory =
      this.plugin.createPublic113IndexedDbCandidateStore;
    if (indexedDbFactory) {
      const indexedDbStore = indexedDbFactory(
        hold.sourceStateDigest,
      );
      try {
        await indexedDbStore.stageCandidate(hold.candidate, {
          sourceStateDigest: hold.sourceStateDigest,
          now,
        });
      } finally {
        await indexedDbStore.close();
      }
      const postStagingSource =
        await this.readPublic113MigrationInput();
      if (!await public113MigrationInputDigestMatches(
        postStagingSource,
        hold.sourceStateDigest,
      )) {
        throw new Error(
          "V2 migration hold source changed during IndexedDB staging",
        );
      }
    }
    let migration: StateV2MigrationResult;
    try {
      migration = await commitReviewedStateV2MigrationCandidate(
        this.plugin.app.vault.adapter,
        {
          committed: paths.stateV2File,
          next: paths.stateV2NextFile,
          previous: paths.stateV2PreviousFile,
          recovery: paths.stateV2RecoveryFile,
          manifest: paths.stateV2ManifestFile,
          manifestNext: paths.stateV2ManifestNextFile,
          v1Backup: paths.stateV1BackupFile,
        },
        {
          candidate: hold.candidate,
          canonicalIdentity: hold.canonicalIdentity,
          v1Snapshot: createPublic113BackupSnapshot(
            source,
            hold.sourceStateDigest,
          ),
          ancestorExists: (hash) =>
            (this.ancestorStoreV2 ?? this.createAncestorStoreV2()).has(hash),
          now,
        },
      );
    } catch (error) {
      await this.blockIfMigrationManifestBecameDurable(paths);
      throw error;
    }
    if (
      (migration.status !== "committed"
        && migration.status !== "already-committed")
      || !migration.manifest
      || !migration.envelope
    ) {
      await this.blockIfMigrationManifestBecameDurable(paths);
      throw new Error(
        `V2 migration authority commit failed: ${migration.reason ?? "unknown"}`,
      );
    }
    const store = this.createV2Store(paths);
    const committed = await store.load(migration.manifest.scope);
    if (
      !committed
      || committed.meta.commitSeq < migration.manifest.stateCommitSeq
      || committed.meta.lifecycleEpoch < migration.manifest.lifecycleEpoch
    ) {
      throw new Error(
        "V2 migration authority commit could not reload its envelope",
      );
    }
    this.v2Store = store;
    this.activateV2Envelope(committed);
    this.remoteState = null;
    this.legacyStateAllowed = false;
    let authorityWitness: StateV2AuthorityWitness;
    try {
      const witnessStore = this.v2AuthorityWitnessStore
        ?? this.createV2AuthorityWitnessStore(paths);
      this.v2AuthorityWitnessStore = witnessStore;
      authorityWitness = await witnessStore.publishActive(
        migration.manifest,
        now,
        hold.protocolBinding,
      );
    } catch (error) {
      this.setV2StateLoadBlock(
        "authority-witness-save-failed",
        "v2",
        error,
      );
      throw error;
    }
    const cutoverFailure = await this.finalizePublic113CutoverIfRequired(
      paths,
      now,
    );
    if (cutoverFailure) {
      this.setV2StateLoadBlock(cutoverFailure, "v2");
      throw new Error(
        "Public 1.1.3 control state could not be finalized after authority commit",
      );
    }
    try {
      await this.maybeSelectIndexedDbStorage(
        paths,
        migration.manifest,
        authorityWitness,
        committed,
      );
    } catch (error) {
      this.setV2StateLoadBlock(
        "indexeddb-authority-load-failed",
        "v2",
        error,
      );
      throw error;
    }

    const transitioned = await this.transitionV2MigrationHold(
      expected,
      "authority-committed",
      now,
    );
    if (!transitioned) {
      throw new Error(
        "V2 authority committed but migration hold phase did not advance",
      );
    }
    return { migration, hold: transitioned };
  }

  async transitionV2MigrationHold(
    expected: Pick<MigrationHoldV2, "revision" | "canonicalIdentity">,
    phase: "authority-committed" | "completed",
    now?: number,
  ): Promise<MigrationHoldV2 | null> {
    if (!this.migrationHoldStore) return null;
    if (phase === "completed") {
      // The active hold masks the public-1.1.3 review. Retire that stale
      // authorization before making the hold inactive so no crash can expose
      // it again after authority has moved to V2.
      await this.clearStoredPlanReview();
    }
    const next = await this.migrationHoldStore.transition(
      expected.revision,
      expected.canonicalIdentity,
      phase,
      now,
    );
    if (next) this.migrationHold = next;
    return next ? structuredClone(next) : null;
  }

  async setPlanReviewBundle(
    items: SyncPlanItem[],
    counts: PlanReviewCounts,
    scope: SyncScope,
    canonicalIdentity?: CanonicalPlanIdentityV2,
  ): Promise<void> {
    if (
      canonicalIdentity
      && (
        !sameSyncScope(canonicalIdentity.scope, scope)
        || !Number.isSafeInteger(canonicalIdentity.sourceCommitSeq)
        || canonicalIdentity.sourceCommitSeq < 0
        || canonicalIdentity.digest.length === 0
      )
    ) {
      throw new Error(
        "Canonical plan review identity is incomplete or does not match the active scope",
      );
    }
    const conflicts = items.filter((item) => item.type === SyncActionType.Conflict);
    const deletes = items.filter((item) =>
      item.type === SyncActionType.ConfirmLocalDelete
      || (
        item.type === SyncActionType.DeleteLocalFolder
        && item.requiresConfirmation
      ));
    await this.commitPluginData((current) => ({
      ...current,
      [KEY_PENDING_CONFLICTS]: upsertPlanItems(
        current[KEY_PENDING_CONFLICTS],
        conflicts,
      ),
      [KEY_PENDING_DELETES]: upsertPlanItems(
        current[KEY_PENDING_DELETES],
        deletes,
      ),
      [KEY_PLAN_REVIEW_ACTIVE]: true,
      [KEY_PLAN_REVIEW_COUNTS]: counts,
      [KEY_PLAN_REVIEW_ITEMS]: items.map(({ type, path, reason, local, remote, folder }) => ({
        type,
        path,
        reason,
        localHash: local?.hash,
        remoteETag: remote?.eTag,
        folderRemoteId: folder?.remoteId,
        folderRemoteETag: folder?.remoteETag,
        folderParentRemoteId: folder?.parentRemoteId,
        folderParentPath: folder?.parentPath,
        folderParentRemoteETag: folder?.parentRemoteETag,
      })),
      [KEY_PLAN_REVIEW_DIGEST]:
        canonicalIdentity?.digest ?? planDigest(items),
      [KEY_PLAN_REVIEW_REVISION]: current[KEY_PLAN_REVIEW_REVISION] + 1,
      [KEY_PLAN_REVIEW_SCOPE]: { ...scope },
      [KEY_PLAN_REVIEW_CANONICAL_IDENTITY]:
        canonicalIdentity ? structuredClone(canonicalIdentity) : null,
    }));
  }

  get planReviewDigest(): string {
    return isActiveMigrationHoldV2(this.migrationHold)
      ? this.migrationHold.canonicalIdentity.digest
      : this.data[KEY_PLAN_REVIEW_DIGEST] ?? "";
  }

  private clearStoredPlanReview(): Promise<void> {
    return this.commitPluginData((current) => {
      if (!current[KEY_PLAN_REVIEW_ACTIVE]) return current;
      return clearPlanReviewData(current);
    });
  }

  async clearPlanReview(expected?: PlanReviewAuthorization): Promise<boolean> {
    const hold = this.activeV2MigrationHold;
    if (hold) {
      return await this.settleActiveV2MigrationHoldPlanReview({
        hold,
        expected,
      });
    }
    const corruptRecoveryHold = this.v2CorruptRecoveryHold;
    if (corruptRecoveryHold) {
      const currentAuthorization = this.planReviewAuthorization;
      if (
        expected
        && (
          !currentAuthorization
          || currentAuthorization.revision !== expected.revision
          || !sameSyncScope(currentAuthorization.scope, expected.scope)
          || !sameCanonicalPlanIdentityV2(
            currentAuthorization.canonicalIdentity,
            expected.canonicalIdentity,
          )
          || !sameCanonicalPlanIdentityV2(
            corruptRecoveryHold.canonicalIdentity,
            expected.canonicalIdentity,
          )
        )
      ) {
        return false;
      }
      if (!this.v2CorruptRecoveryHoldStore) return false;
      // Retire the reusable authorization before deleting its source-bound
      // candidate. A crash between the two leaves a harmless hold that can
      // only be shown for review again; it cannot expose a runnable plan.
      await this.clearStoredPlanReview();
      await this.v2CorruptRecoveryHoldStore.clear();
      this.v2CorruptRecoveryHold = null;
      return true;
    }
    let cleared = false;
    await this.commitPluginData((current) => {
      if (expected && (
        !current[KEY_PLAN_REVIEW_ACTIVE]
        || current[KEY_PLAN_REVIEW_REVISION] !== expected.revision
        || !sameSyncScope(current[KEY_PLAN_REVIEW_SCOPE], expected.scope)
        || !sameCanonicalPlanIdentityV2(
          current[KEY_PLAN_REVIEW_CANONICAL_IDENTITY],
          expected.canonicalIdentity,
        )
      )) return current;
      cleared = true;
      return clearPlanReviewData(current);
    });
    return cleared;
  }

  /**
   * Settle the plan review against an active V2 migration hold.
   *
   * A review that does not match the hold is refused; otherwise the hold is
   * advanced to completed (or cancelled after its public-1.1.3 source-bound
   * artifacts are retired), retiring the stored review first. Returns whether
   * the review was cleared and the hold transition committed.
   */
  private async settleActiveV2MigrationHoldPlanReview(args: {
    hold: MigrationHoldV2;
    expected?: PlanReviewAuthorization;
  }): Promise<boolean> {
    const { hold, expected } = args;
    if (
      expected
      && (
        expected.reviewKind !== migrationHoldReviewKindV2(hold)
        || expected.revision !== hold.revision
        || !sameSyncScope(expected.scope, hold.scope)
        || !sameCanonicalPlanIdentityV2(
          expected.canonicalIdentity,
          hold.canonicalIdentity,
        )
      )
    ) {
      return false;
    }
    if (!this.migrationHoldStore) return false;
    if (hold.phase === "authority-committed") {
      await this.clearStoredPlanReview();
      const completed = await this.migrationHoldStore.transition(
        hold.revision,
        hold.canonicalIdentity,
        "completed",
      );
      if (!completed) return false;
      this.migrationHold = completed;
      return true;
    }
    if (hold.phase === "confirmed" && this.v2Envelope) {
      const authority = await this.migrationHoldStore.transition(
        hold.revision,
        hold.canonicalIdentity,
        "authority-committed",
      );
      if (!authority) return false;
      await this.clearStoredPlanReview();
      const completed = await this.migrationHoldStore.transition(
        authority.revision,
        authority.canonicalIdentity,
        "completed",
      );
      if (!completed) return false;
      this.migrationHold = completed;
      return true;
    }
    // After an authority-commit interruption the manifest is durably in
    // place (F31 write-channel substitution even lands it on a true
    // refusal), which blocks the legacy runtime and keeps the confirmed
    // hold for the recovery round. That state is a committed V2 gate:
    // cancellation is refused and activation stays the only way forward.
    if (
      hold.phase === "confirmed"
      && this.v2StateLoadRecoveryBlock?.reason
        === "migration-authority-commit-interrupted"
    ) {
      return false;
    }
    // An older 1.1.3 review is deliberately left untouched while the V2
    // migration hold is merely being prepared. Once the user explicitly
    // cancels that hold, retire the stale review before publishing the
    // cancellation so a crash cannot expose the old authorization again.
    const source = await this.readPublic113MigrationInput();
    await this.reconcilePreManifestMigrationArtifacts({
      candidate: hold.candidate,
      source,
      forceReplace: true,
    });
    const indexedDbFactory =
      this.plugin.createPublic113IndexedDbCandidateStore;
    if (indexedDbFactory) {
      const indexedDbStore = indexedDbFactory(
        hold.sourceStateDigest,
      );
      try {
        await indexedDbStore.delete();
      } finally {
        await indexedDbStore.close();
      }
    }
    await this.clearStoredPlanReview();
    const cancelled = await this.migrationHoldStore.transition(
      hold.revision,
      hold.canonicalIdentity,
      "cancelled",
    );
    if (!cancelled) return false;
    this.migrationHold = cancelled;
    return true;
  }

  // ---- Sync Time ----

  get lastSyncTime(): number {
    return this.data[KEY_LAST_SYNC_TIME];
  }

  async setLastSyncTime(time: number): Promise<void> {
    await this.save((current) => ({ ...current, [KEY_LAST_SYNC_TIME]: time }));
  }

  // ---- Account binding ----

  get boundAccountId(): string {
    return this.data[KEY_BOUND_ACCOUNT] ?? "";
  }

  /** False after the V2 manifest commits. Legacy V1 writers must fail closed. */
  get legacyAutoSyncAllowed(): boolean {
    return this.legacyStateAllowed;
  }

  /** Durable manifest authority may remain V2 even when its envelope cannot load. */
  get isV2AuthoritySelected(): boolean {
    return this.v2Envelope !== null
      || this.v2StateLoadBlock?.authority === "v2";
  }

  get v2StateLoadRecoveryBlock(): V2StateLoadBlock | null {
    return this.v2StateLoadBlock
      ? { ...this.v2StateLoadBlock }
      : null;
  }

  get hasV2StateLoadRecoveryBlock(): boolean {
    return this.v2StateLoadBlock !== null;
  }

  get v2CorruptStateRecoveryEvidence(): Omit<
    StateEnvelopeV2CorruptionEvidence,
    "rawEnvelope"
  > | null {
    if (!this.v2CorruptionEvidence) return null;
    const {
      rawEnvelope: _rawEnvelope,
      ...evidence
    } = this.v2CorruptionEvidence;
    return structuredClone(evidence);
  }

  /**
   * Preserve the exact damaged committed bytes before any live recovery
   * observation. The content-addressed forensic copy is not authority and
   * cannot activate a candidate; it only makes the source evidence durable.
   */
  async prepareV2CorruptStateRecoverySource():
    Promise<StateEnvelopeV2CorruptionEvidence> {
    const source = this.v2CorruptionEvidence;
    if (
      !source
      || this.v2StateLoadBlock?.authority !== "v2"
      || !this.v2StateLoadBlock.reason.startsWith("envelope-")
      || !this.v2StateLoadBlock.reason.endsWith("-corrupt")
    ) {
      throw new Error("No stable V2 corrupt-state source is available");
    }
    await this.assertV2CorruptStateRecoverySourceCurrent(
      source.sourceDigest,
    );
    const paths = this.bookPaths();
    const adapter = this.plugin.app.vault.adapter;
    const committed =
      `${paths.stateV2CorruptSourcePrefix}${source.sourceDigest}.json`;
    const staged = `${committed}.next`;
    const inspect = async (
      path: string,
    ): Promise<"missing" | "exact" | "different"> => {
      if (!await adapter.exists(path)) return "missing";
      try {
        return await adapter.read(path) === source.rawEnvelope
          ? "exact"
          : "different";
      } catch {
        return "different";
      }
    };

    const committedState = await inspect(committed);
    if (committedState === "different") {
      throw new Error(
        "V2 corrupt-state forensic target contains different bytes",
      );
    }
    if (committedState === "missing") {
      const stagedState = await inspect(staged);
      if (stagedState === "different") {
        throw new Error(
          "V2 corrupt-state forensic staging contains different bytes",
        );
      }
      if (stagedState === "missing") {
        try {
          await adapter.write(staged, source.rawEnvelope);
        } catch (error) {
          if (await inspect(staged) !== "exact") throw error;
        }
      }
      if (await inspect(staged) !== "exact") {
        throw new Error(
          "V2 corrupt-state forensic staging failed exact read-back",
        );
      }
      try {
        await adapter.rename(staged, committed);
      } catch (error) {
        if (await inspect(committed) !== "exact") throw error;
      }
      if (await inspect(committed) !== "exact") {
        throw new Error(
          "V2 corrupt-state forensic copy failed exact publication",
        );
      }
    }
    const remainingStagedState = await inspect(staged);
    if (remainingStagedState === "different") {
      throw new Error(
        "V2 corrupt-state forensic staging contains different bytes",
      );
    }
    if (remainingStagedState === "exact") {
      try {
        await adapter.remove(staged);
      } catch {
        // The immutable committed copy is sufficient. A matching staged copy
        // is harmless and can be cleaned on the next explicit attempt.
      }
    }
    await this.assertV2CorruptStateRecoverySourceCurrent(
      source.sourceDigest,
    );
    return structuredClone(source);
  }

  /** Abort a recovery attempt if the selected corrupt authority changed. */
  async assertV2CorruptStateRecoverySourceCurrent(
    sourceDigest: string,
  ): Promise<void> {
    const source = this.v2CorruptionEvidence;
    if (!source || source.sourceDigest !== sourceDigest) {
      throw new Error("V2 corrupt-state recovery source changed");
    }
    const paths = this.bookPaths();
    const raw = await this.plugin.app.vault.adapter.read(paths.stateV2File);
    if (
      raw !== source.rawEnvelope
      || await sha256Hex(new TextEncoder().encode(raw).buffer)
        !== source.sourceDigest
    ) {
      throw new Error("V2 corrupt-state committed bytes changed");
    }
  }

  /** Return only ancestor objects whose exact content-addressed bytes exist. */
  async verifyV2AncestorHashes(
    hashes: readonly string[],
  ): Promise<string[]> {
    const store = this.ancestorStoreV2 ?? this.createAncestorStoreV2();
    this.ancestorStoreV2 = store;
    const verified: string[] = [];
    for (const hash of [...new Set(hashes)].sort()) {
      if (await store.has(hash)) verified.push(hash);
    }
    return verified;
  }

  get activeV2CorruptStateRecoveryHold():
    CorruptStateRecoveryHoldV2 | null {
    return this.v2CorruptRecoveryHold
      ? structuredClone(this.v2CorruptRecoveryHold)
      : null;
  }

  async stageV2CorruptStateRecoveryHold(input: {
    source: StateEnvelopeV2CorruptionEvidence;
    candidate: SyncStateEnvelopeV2;
    canonicalIdentity: CorruptStateRecoveryHoldV2["canonicalIdentity"];
    canonicalReview: CorruptStateRecoveryHoldV2["canonicalReview"];
    lastTotalFiles: number;
    items: readonly SyncPlanItem[];
    now?: number;
  }): Promise<CorruptStateRecoveryHoldV2> {
    if (
      !this.v2CorruptRecoveryHoldStore
      || !this.v2CorruptionEvidence
      || input.source.sourceDigest
        !== this.v2CorruptionEvidence.sourceDigest
    ) {
      throw new Error("V2 corrupt-state recovery source is unavailable");
    }
    await this.prepareV2CorruptStateRecoverySource();
    const hold = await this.v2CorruptRecoveryHoldStore.publishPending({
      sourceDigest: input.source.sourceDigest,
      sourceCommitSeq: input.source.sourceCommitSeq,
      sourceLifecycleEpoch: input.source.sourceLifecycleEpoch,
      corruption: input.source.corruption,
      scope: input.source.scope,
      candidate: input.candidate,
      canonicalIdentity: input.canonicalIdentity,
      canonicalReview: input.canonicalReview,
      lastTotalFiles: input.lastTotalFiles,
      items: input.items,
      now: input.now,
    });
    this.v2CorruptRecoveryHold = hold;
    return structuredClone(hold);
  }

  async confirmV2CorruptStateRecoveryHold(
    authorization: PlanReviewAuthorization,
  ): Promise<CorruptStateRecoveryHoldV2 | null> {
    const hold = this.v2CorruptRecoveryHold;
    const currentAuthorization = this.planReviewAuthorization;
    if (
      !hold
      || !this.v2CorruptRecoveryHoldStore
      || !authorization.canonicalIdentity
      || !currentAuthorization
      || currentAuthorization.revision !== authorization.revision
      || !sameSyncScope(currentAuthorization.scope, authorization.scope)
      || !sameCanonicalPlanIdentityV2(
        currentAuthorization.canonicalIdentity,
        authorization.canonicalIdentity,
      )
      || !sameCanonicalPlanIdentityV2(
        hold.canonicalIdentity,
        authorization.canonicalIdentity,
      )
    ) return null;
    await this.assertV2CorruptStateRecoverySourceCurrent(
      hold.sourceDigest,
    );
    const confirmed = await this.v2CorruptRecoveryHoldStore.confirm(
      hold.canonicalIdentity,
    );
    this.v2CorruptRecoveryHold = confirmed;
    return confirmed ? structuredClone(confirmed) : null;
  }

  /**
   * Publish an exact, already-confirmed corrupt-state candidate through the
   * dedicated envelope → manifest → witness transaction.
   *
   * This method changes only V2 authority files. The reviewed plan remains in
   * PluginData so the ordinary V2 executor can revalidate and execute it after
   * the repaired state is active.
   */
  async publishConfirmedV2CorruptStateRecovery(
    authorization: PlanReviewAuthorization,
    now = Date.now(),
  ): Promise<SyncStateEnvelopeV2> {
    let published: SyncStateEnvelopeV2 | null = null;
    const task = this.v2StateCommitQueue.then(async () => {
      const hold = this.v2CorruptRecoveryHold;
      const currentAuthorization = this.planReviewAuthorization;
      if (
        !hold
        || hold.phase !== "confirmed"
        || !this.v2CorruptionEvidence
        || !this.v2CorruptPublicationStore
        || !this.v2CorruptRecoveryHoldStore
        || !this.v2AuthorityWitnessStore
        || this.v2StateLoadBlock?.authority !== "v2"
        || !this.v2StateLoadBlock.reason.startsWith("envelope-")
        || !this.v2StateLoadBlock.reason.endsWith("-corrupt")
        || !currentAuthorization
        || !authorization.canonicalIdentity
        || currentAuthorization.revision !== authorization.revision
        || !sameSyncScope(currentAuthorization.scope, authorization.scope)
        || !sameCanonicalPlanIdentityV2(
          currentAuthorization.canonicalIdentity,
          authorization.canonicalIdentity,
        )
        || !sameCanonicalPlanIdentityV2(
          hold.canonicalIdentity,
          authorization.canonicalIdentity,
        )
      ) {
        throw new Error(
          "V2 corrupt-state publication authorization is no longer current",
        );
      }
      if (
        this.mutationLedgerCorrupt
        || this.mutationRecoveryQuarantineCorrupt
        || this.mutationLedger.length > 0
        || this.data[KEY_V2_RECOVERY_QUARANTINE].length > 0
      ) {
        throw new Error(
          "V2 corrupt-state publication cannot overlap mutation recovery",
        );
      }
      await this.prepareV2CorruptStateRecoverySource();
      await this.assertV2CorruptStateRecoverySourceCurrent(
        hold.sourceDigest,
      );
      const paths = this.bookPaths();
      const manifest = await readStateV2Manifest(
        this.plugin.app.vault.adapter,
        paths.stateV2ManifestFile,
      );
      const witness = await this.v2AuthorityWitnessStore.load();
      if (
        !manifest
        || !witness
        || witness.status !== "active"
        || !sameStateV2AuthorityManifest(witness, manifest)
        || !sameSyncScope(manifest.scope, hold.scope)
      ) {
        throw new Error(
          "V2 corrupt-state manifest or authority witness changed",
        );
      }
      const recovered = await this.v2CorruptPublicationStore.commit({
        confirmedHold: hold,
        sourceManifest: manifest,
        sourceWitness: witness,
        now,
      });
      await this.v2CorruptRecoveryHoldStore.clear();
      this.v2CorruptRecoveryHold = null;
      await this.v2CorruptPublicationStore.finalize(recovered.record);

      const store = this.createV2Store(paths);
      const reloaded = await store.load(recovered.manifest.scope);
      if (
        !reloaded
        || JSON.stringify(reloaded)
          !== JSON.stringify(recovered.envelope)
      ) {
        throw new Error(
          "V2 corrupt-state candidate failed final authority reload",
        );
      }
      this.v2Store = store;
      this.activateV2Envelope(reloaded);
      this.v2StateLoadBlock = null;
      this.v2CorruptionEvidence = null;
      this.legacyStateAllowed = false;
      this.remoteState = null;
      published = structuredClone(reloaded);
    });
    this.v2StateCommitQueue = task.catch(() => undefined);
    await task;
    if (!published) {
      throw new Error("V2 corrupt-state publication did not complete");
    }
    return published;
  }

  async clearV2CorruptStateRecoveryReview(): Promise<void> {
    await this.clearPlanReview();
  }

  /** Current builds can use the manifest-selected V2 file state controller. */
  get isV2StateActive(): boolean {
    return this.v2Envelope !== null;
  }

  /** Internal diagnostic input; fingerprint databaseId before external output. */
  get activeV2StorageAuthorityEvidence():
    StateV2StorageAuthorityEvidence | null {
    if (!this.v2Envelope) return null;
    const common = {
      stateCommitSeq: this.v2Envelope.meta.commitSeq,
      contentFactCommitSeq:
        this.lastContentFactCommitSeq ?? this.v2Envelope.meta.commitSeq,
      lifecycleEpoch: this.v2Envelope.meta.lifecycleEpoch,
    };
    return this.v2IndexedDbStore
      ? {
          ...common,
          kind: "indexeddb",
          databaseId: this.v2IndexedDbStore.databaseId,
        }
      : {
          ...common,
          kind: "json",
          databaseId: null,
        };
  }

  get activeV2RemoteScopeRecovery(): RemoteScopeRecoveryV2 | null {
    return this.v2Envelope?.remoteScopeRecovery
      ? structuredClone(this.v2Envelope.remoteScopeRecovery)
      : null;
  }

  get hasV2RemoteScopeRecovery(): boolean {
    return this.v2Envelope?.remoteScopeRecovery !== undefined;
  }

  /** The committed cloud repository is missing at both its old identity and
   *  its current vault path, and the user has not yet confirmed creating a new
   *  one. This is the durable prompt state; retrying the connection only
   *  re-observes the cloud and never confirms the new-repository action. */
  get awaitingV2RemoteScopeDecision(): boolean {
    const recovery = this.v2Envelope?.remoteScopeRecovery;
    return recovery !== undefined
      && recovery.observedScope === null
      && recovery.scopeBootstrap?.phase !== "confirmed";
  }

  /** Immutable publication input for a cloud recovery hint. */
  getCommittedV2Envelope(): SyncStateEnvelopeV2 | null {
    const startedAt = performance.now();
    const clone = this.v2Envelope ? structuredClone(this.v2Envelope) : null;
    this.envelopeCloneCount += 1;
    this.envelopeCloneMs += performance.now() - startedAt;
    return clone;
  }

  /** Diagnostic-only clone cost for knife 0; the executor consumes it once per round. */
  takeEnvelopeCloneStats(): { clones: number; ms: number } {
    const stats = {
      clones: this.envelopeCloneCount,
      ms: this.envelopeCloneMs,
    };
    this.envelopeCloneCount = 0;
    this.envelopeCloneMs = 0;
    return stats;
  }

  /**
   * Live read-only view of the committed V2 envelope, for call sites that
   * extract a fact and return without writing anything.
   *
   * The manager only ever replaces `this.v2Envelope` as a whole
   * (`activateV2Envelope`); it never mutates the object graph in place, so a
   * captured reference stays internally consistent. The caller contract is
   * therefore: **never mutate the returned object or anything reachable from
   * it** (that would corrupt committed state), and do not keep using it as
   * "the current state" after an await that may publish a successor — read a
   * fresh view instead. Callers that need a mutable, detached copy (or that
   * compare two snapshots taken around an await) keep using
   * `getCommittedV2Envelope`, which still deep-clones.
   */
  peekCommittedV2Envelope(): Readonly<SyncStateEnvelopeV2> | null {
    return this.v2Envelope;
  }

  /**
   * Live read-only view of the committed remote index of the active V2
   * envelope. The caller must not retain it across awaits that may publish a
   * successor envelope; the returned objects are never mutated in place by
   * this manager, so a captured reference stays internally consistent.
   */
  getCommittedRemoteIndex(): Readonly<RemoteIndexV2> | null {
    const index = this.v2Envelope?.remoteIndex;
    return index && index.complete === true ? index : null;
  }

  /**
   * 只读：某个库内路径当前绑定的文件身份的远端 id（committed 文件锚点里最后
   * 一次已知的 driveItem id）。删除记录簿的「跟随删除」侧要的就是它，而且必须
   * 在归约按 `checkpoint.baseRemovals` 删锚点之前取——之后没有任何入口还能把它
   * 找回来。没有信封、没有绑定、或绑定没有 id 时返回 undefined。
   */
  remoteIdForPath(path: string): string | undefined {
    return this.committedAnchorAtPath(path)?.remoteId;
  }

  /**
   * 只读：找回读面的路径 → 历史身份。直接命中 committed 锚点时就是它本身；
   * 新路径还没有锚点（刚改名／刚改上层文件夹名、同步尚未提交）时，沿设备本地
   * 的改名提示解析回同一个云端对象。采信条件与同步层一致（同步范围、锚点仍
   * 绑定原路径、目的地在回收站之外、每身份一条、无歧义）；解析不唯一时返回
   * `pending-rename`，读面据此说明“刚改过名”，不按内容猜身份。
   *
   * 零写动作：不写状态、不消费提示、不触发同步。
   */
  recoveryIdentityForPath(
    path: string,
  ): RecoveryPathIdentityV1 | undefined {
    const envelope = this.v2Envelope;
    if (!envelope) return undefined;
    return resolveRecoveryPathIdentityV1({
      path,
      scope: envelope.scope,
      fileAnchors: Object.values(envelope.anchors.byAnchorId),
      folderAnchors: envelope.folderAnchors
        ? Object.values(envelope.folderAnchors.byAnchorId)
        : [],
      fileMoveHints: this.data[KEY_LOCAL_FILE_MOVE_HINTS],
      folderMoveHints: this.data[KEY_LOCAL_FOLDER_MOVE_HINTS],
    });
  }

  /**
   * 只读：某个库内路径当前同步基线的展示事实（内容 hash／体积／确认时刻）。
   * 「找回」条目的同步历史基线来源要这三个值；内容仍走 `getBaseContent`
   * （它自带「祖先库确有该内容」的可得性门）。无信封、无该路径锚点时 undefined。
   */
  baselineFactsForPath(
    path: string,
  ): { hash: string; size: number; at: number } | undefined {
    const anchor = this.committedAnchorAtPath(path);
    if (!anchor) return undefined;
    return {
      hash: anchor.contentHash,
      size: anchor.size,
      at: anchor.confirmedAt,
    };
  }

  /**
   * 只读：某个库内路径当前 committed 锚点记录的远端 eTag（形状 `"{GUID},N"`，
   * 尾号是该文件的写入序号，也等于当前版本号 `N.0`）。找回读面用它把「当前版本」
   * 从可恢复版本列表里排除——当前版本既取不到内容（版本内容端点 400），本来也
   * 就是库里当前那份。无信封、无该路径锚点、或锚点没有 eTag 时 undefined。
   */
  remoteETagForPath(path: string): string | undefined {
    return this.committedAnchorAtPath(path)?.remoteETag;
  }

  /**
   * 只读：某个库内路径当前 committed 锚点记录的远端 cTag（内容版本；只改名／
   * 改 metadata 不会改变它）。回收站恢复会把 eTag 换成新值而保留 cTag，删除
   * 确认的恢复快路径因此用它证明「恢复出来的就是本机上次同步的那一版」。
   * 无信封、无该路径锚点、或锚点没有 cTag 时 undefined。
   */
  remoteCTagForPath(path: string): string | undefined {
    return this.committedAnchorAtPath(path)?.remoteCTag;
  }

  /** First committed anchor whose NFC path equals the requested path, with
   *  the same first-match semantics as the old per-call `Object.values(...)
   *  .find(...)`. */
  private committedAnchorAtPath(path: string): SyncAnchorV2 | undefined {
    const envelope = this.v2Envelope;
    if (!envelope) return undefined;
    return this.fileAnchorLookup.at(envelope, path);
  }

  /**
   * Device-local community-plugin intent from the selected V2 authority.
   * This state says nothing about whether every other device has exited.
   */
  getCommunityPluginParticipation():
    DeviceCommunityPluginParticipationV1 | null {
    const value = this.v2Envelope?.communityPluginParticipation;
    return value
      ? readDeviceCommunityPluginParticipation(value, this.plugin.manifest.id)
      : null;
  }

  /** One-time legacy-policy migration. An existing V2 owner always wins. */
  async initializeCommunityPluginParticipation(
    input: Readonly<LegacyCommunityPluginParticipationMigrationInput>,
    now = Date.now(),
  ): Promise<{
    changed: boolean;
    state: DeviceCommunityPluginParticipationV1;
  }> {
    let published: DeviceCommunityPluginParticipationV1 | null = null;
    const changed = await this.commitV2State((current) => {
      if (current.communityPluginParticipation) {
        published = readDeviceCommunityPluginParticipation(
          current.communityPluginParticipation,
          this.plugin.manifest.id,
        );
        return current;
      }
      const migrated = migrateLegacyCommunityPluginParticipation({
        ...input,
        ownPluginId: this.plugin.manifest.id,
      });
      published = migrated;
      return {
        ...current,
        meta: {
          ...current.meta,
          commitSeq: current.meta.commitSeq + 1,
          committedAt: now,
        },
        communityPluginParticipation: migrated,
      };
    });
    if (!published) {
      throw new Error("Community-plugin participation migration did not run");
    }
    return { changed, state: structuredClone(published) };
  }

  async updateCommunityPluginParticipation(
    command: Readonly<DeviceCommunityPluginParticipationCommand>,
    now = Date.now(),
  ): Promise<boolean> {
    return this.updateCommunityPluginParticipationBatch([command], now);
  }

  async updateCommunityPluginParticipationBatch(
    commands: readonly Readonly<DeviceCommunityPluginParticipationCommand>[],
    now = Date.now(),
  ): Promise<boolean> {
    if (commands.length === 0) return false;
    return this.commitV2State((current) => {
      if (!current.communityPluginParticipation) {
        throw new Error(
          "Community-plugin participation must be migrated before update",
        );
      }
      let next = current.communityPluginParticipation;
      for (const command of commands) {
        next = reduceDeviceCommunityPluginParticipation(
          next,
          command,
          this.plugin.manifest.id,
        );
      }
      if (
        JSON.stringify(next)
          === JSON.stringify(current.communityPluginParticipation)
      ) return current;
      return {
        ...current,
        meta: {
          ...current.meta,
          commitSeq: current.meta.commitSeq + 1,
          committedAt: now,
        },
        communityPluginParticipation: next,
      };
    });
  }

  async getActiveV2ProtocolBinding():
    Promise<SharedSyncProtocolBinding | null> {
    if (
      !this.v2Envelope
      || !this.v2AuthorityWitnessStore
      || this.v2StateLoadBlock
    ) return null;
    const witness = await this.v2AuthorityWitnessStore.load();
    return witness?.protocolBinding
      ? structuredClone(witness.protocolBinding)
      : null;
  }

  async upgradeActiveV2ProtocolBinding(input: {
    expectedBinding: SharedSyncProtocolBinding;
    nextBinding: SharedSyncProtocolBinding;
    now?: number;
  }): Promise<void> {
    const task = this.v2StateCommitQueue.then(async () => {
      if (
        !this.v2Envelope
        || this.v2StateLoadBlock
        || this.v2Envelope.remoteScopeRecovery
        || this.activeSyncScopeExpansion
        || !this.v2AuthorityWitnessStore
        || !this.v2Store
        || this.mutationLedgerCorrupt
        || this.mutationRecoveryQuarantineCorrupt
        || this.mutationLedger.length > 0
        || this.mutationRecoveryQuarantine.length > 0
        || await this.v2Store.hasRecoveryJournal()
      ) {
        throw new Error("V2 protocol binding upgrade is not safe");
      }
      const durablePluginData = await this.plugin.loadData() ?? {};
      const publicRaw = durablePluginData[KEY_PUBLIC_MUTATION_LEDGER];
      const activeRaw = durablePluginData[KEY_MUTATION_LEDGER];
      const durablePublicLedger = parseMutationLedger(publicRaw);
      const durableActiveLedger = parseMutationLedger(activeRaw);
      if (
        isMalformedMutationLedger(publicRaw, durablePublicLedger)
        || isMalformedMutationLedger(activeRaw, durableActiveLedger)
        || mutationLedgersDisagree(durablePublicLedger, durableActiveLedger)
        || selectActiveMutationLedger(durablePublicLedger, durableActiveLedger).length > 0
      ) {
        throw new Error("V2 protocol binding upgrade has durable mutation recovery");
      }
      const paths = this.bookPaths();
      const manifest = await readStateV2Manifest(
        this.plugin.app.vault.adapter,
        paths.stateV2ManifestFile,
      );
      const witness = await this.v2AuthorityWitnessStore.load();
      if (
        !manifest
        || witness?.status !== "active"
        || !sameStateV2AuthorityManifest(witness, manifest)
      ) throw new Error("V2 protocol binding authority changed");
      await this.v2AuthorityWitnessStore.upgradeProtocolBinding({
        expectedManifest: manifest,
        expectedRevision: witness.revision,
        expectedBinding: input.expectedBinding,
        nextBinding: input.nextBinding,
        now: input.now,
      });
    });
    this.v2StateCommitQueue = task.catch(() => undefined);
    await task;
  }

  /**
   * Open and durably probe the disposable evidence cache for the exact
   * active-authority/observed-scope/protocol tuple.
   */
  async beginRemoteScopeRecoveryEvidence(
    observedScope: SyncScope,
    protocolBinding: SharedSyncProtocolBinding,
    now = Date.now(),
  ): Promise<RemoteScopeRecoveryEvidenceOperationV1> {
    const source = this.v2Envelope;
    if (
      !source
      || !source.remoteScopeRecovery
      || !source.remoteScopeRecovery.observedScope
      || !sameSyncScope(
        source.remoteScopeRecovery.observedScope,
        observedScope,
      )
    ) {
      throw new Error(
        "Remote scope recovery evidence source is not the active hold",
      );
    }
    const vaultInstanceId = this.currentIndexedDbVaultInstanceId();
    const factory = this.plugin.createRemoteScopeRecoveryEvidenceStore;
    if (!vaultInstanceId || !factory) {
      throw new Error(
        "Remote scope recovery evidence persistence is unavailable",
      );
    }
    const store = this.remoteScopeRecoveryEvidenceStore
      ?? factory(vaultInstanceId);
    this.remoteScopeRecoveryEvidenceStore = store;
    const sourceStateDigest =
      await stateV2IndexedDbRecoveryEnvelopeDigest(source);
    const protocolBindingDigest =
      await remoteScopeRecoveryProtocolBindingDigest(protocolBinding);
    return store.begin({
      vaultInstanceId,
      sourceDatabaseId:
        this.v2IndexedDbStore?.databaseId ?? "json-authority",
      sourceStateDigest,
      sourceCommitSeq: source.meta.commitSeq,
      sourceLifecycleEpoch: source.meta.lifecycleEpoch,
      sourceScope: structuredClone(source.scope),
      observedScope: structuredClone(observedScope),
      protocolBindingDigest,
    }, now);
  }

  /**
   * Open the disposable proof cache for an exact pre-commit first-sync cohort.
   * This cache never selects authority or permits a mutation; callers must
   * fall back to downloading the remote body when it is unavailable.
   */
  async beginFirstSyncVerificationEvidence(
    scope: SyncScope,
    source: Public113MigrationInput | null,
    protocolBinding: unknown,
    now = Date.now(),
  ): Promise<FirstSyncVerificationEvidenceOperationV2> {
    const vaultInstanceId = this.currentIndexedDbVaultInstanceId();
    const factory = this.plugin.createRemoteScopeRecoveryEvidenceStore;
    if (!vaultInstanceId || !factory) {
      throw new Error("First-sync verification evidence persistence is unavailable");
    }
    const store = this.remoteScopeRecoveryEvidenceStore
      ?? factory(vaultInstanceId);
    this.remoteScopeRecoveryEvidenceStore = store;
    const protocolBindingDigest =
      await remoteScopeRecoveryProtocolBindingDigest(protocolBinding ?? null);
    return store.beginFirstSyncVerification({
      operationKind: "first-sync-verification",
      vaultInstanceId,
      scope: structuredClone(scope),
      protocolBindingDigest,
      sourceCohort: source
        ? {
            kind: "public-1.1.3",
            sourceStateDigest:
              await public113MigrationInputDigestV2(source),
          }
        : { kind: "fresh" },
    }, now);
  }

  async readValidFirstSyncVerificationEvidence(
    operationId: string,
    versions: readonly RemoteScopeRecoveryRemoteVersionV1[],
  ): Promise<{
    receiptsByRemoteId: ReadonlyMap<
      string,
      RemoteScopeRecoveryEvidenceReceiptV1
    >;
    invalidated: number;
  }> {
    if (!this.remoteScopeRecoveryEvidenceStore) {
      throw new Error("First-sync verification evidence store is not open");
    }
    return this.remoteScopeRecoveryEvidenceStore.readValidReceipts(
      operationId,
      versions,
    );
  }

  async putVerifiedFirstSyncVerificationEvidence(
    receipt: RemoteScopeRecoveryEvidenceReceiptV1,
  ): Promise<void> {
    if (!this.remoteScopeRecoveryEvidenceStore) {
      throw new Error("First-sync verification evidence store is not open");
    }
    await this.remoteScopeRecoveryEvidenceStore.putVerified(receipt);
  }

  async readValidRemoteScopeRecoveryEvidence(
    operationId: string,
    versions: readonly RemoteScopeRecoveryRemoteVersionV1[],
  ): Promise<{
    receiptsByRemoteId: ReadonlyMap<
      string,
      RemoteScopeRecoveryEvidenceReceiptV1
    >;
    invalidated: number;
  }> {
    if (!this.remoteScopeRecoveryEvidenceStore) {
      throw new Error("Remote scope recovery evidence store is not open");
    }
    return this.remoteScopeRecoveryEvidenceStore.readValidReceipts(
      operationId,
      versions,
    );
  }

  async putVerifiedRemoteScopeRecoveryEvidence(
    receipt: RemoteScopeRecoveryEvidenceReceiptV1,
  ): Promise<void> {
    if (!this.remoteScopeRecoveryEvidenceStore) {
      throw new Error("Remote scope recovery evidence store is not open");
    }
    await this.remoteScopeRecoveryEvidenceStore.putVerified(receipt);
  }

  async summarizeRemoteScopeRecoveryEvidence(
    operationId: string,
  ): Promise<RemoteScopeRecoveryEvidenceSummaryV1> {
    if (!this.remoteScopeRecoveryEvidenceStore) {
      return { operationId, receipts: 0, updatedAt: 0 };
    }
    return this.remoteScopeRecoveryEvidenceStore.summarize(operationId);
  }

  async retireRemoteScopeRecoveryEvidence(operationId: string): Promise<void> {
    await this.remoteScopeRecoveryEvidenceStore?.retire(operationId);
  }

  async retireFirstSyncVerificationEvidence(operationId: string): Promise<void> {
    await this.remoteScopeRecoveryEvidenceStore?.retire(operationId);
  }

  async retireAllFirstSyncVerificationEvidence(): Promise<number> {
    const vaultInstanceId = this.currentIndexedDbVaultInstanceId();
    const factory = this.plugin.createRemoteScopeRecoveryEvidenceStore;
    if (!vaultInstanceId || !factory) return 0;
    const store = this.remoteScopeRecoveryEvidenceStore
      ?? factory(vaultInstanceId);
    this.remoteScopeRecoveryEvidenceStore = store;
    return store.retireFirstSyncVerificationOperations();
  }

  async hasV2RecoveryJournal(): Promise<boolean> {
    return this.v2Store ? this.v2Store.hasRecoveryJournal() : false;
  }

  /** Bind the vault to an account. Once bound, only this account can sync. */
  async bindAccount(accountId: string): Promise<void> {
    if (this.v2StateLoadBlock) {
      throw new Error("Cannot bind account while V2 load recovery is unresolved");
    }
    if (this.data[KEY_BOUND_ACCOUNT] === accountId) return;
    await this.save((current) => current[KEY_BOUND_ACCOUNT] === accountId
      ? current
      : { ...current, [KEY_BOUND_ACCOUNT]: accountId });
  }

  get syncHistory(): SyncHistoryEntry[] {
    return this.data[KEY_SYNC_HISTORY];
  }

  async addSyncHistory(entry: SyncHistoryEntry): Promise<void> {
    const {
      skipPaths: rawSkipPaths,
      excludedFolders: rawExcludedFolders,
      excludedFoldersTotal: rawExcludedFoldersTotal,
      ...rest
    } = entry;
    const skipPaths = normalizeHistorySkipPaths(rawSkipPaths);
    const excludedFolders = normalizeHistoryExcludedFolders(rawExcludedFolders);
    const excludedFoldersTotal = Math.max(
      excludedFolders.total,
      typeof rawExcludedFoldersTotal === "number"
        && Number.isFinite(rawExcludedFoldersTotal)
        && rawExcludedFoldersTotal > 0
        ? Math.trunc(rawExcludedFoldersTotal)
        : 0,
    );
    const normalized = {
      ...rest,
      files: retainFileProgress(entry.files),
      ...(skipPaths.length > 0 ? { skipPaths } : {}),
      ...(excludedFolders.paths.length > 0
        ? {
            excludedFolders: excludedFolders.paths,
            ...(excludedFoldersTotal > excludedFolders.paths.length
              ? { excludedFoldersTotal }
              : {}),
          }
        : {}),
    };
    await this.save((current) => ({
      ...current,
      [KEY_SYNC_HISTORY]: [
        normalized,
        ...current[KEY_SYNC_HISTORY].filter((item) => item.id !== entry.id),
      ].slice(0, 10),
    }));
  }

  // ---- Reset ----

  /**
   * Clear this device's complete sync authority, baselines and records.
   *
   * Main drains and invalidates live work before entering here. A local file
   * replacement journal (shared runtime or active-book tmpDir) remains owned
   * by the normal executor, and unresolved mutation evidence continues to block
   * reset. Diagnostic logs, plugin assets, user files and all cloud objects
   * stay outside this cleanup.
   */
  async reset(): Promise<void> {
    if (
      this.mutationLedgerCorrupt
      || this.mutationRecoveryQuarantineCorrupt
      || this.mutationLedger.length > 0
      || this.mutationRecoveryQuarantine.length > 0
    ) {
      throw new Error("Cannot reset while mutation recovery is unresolved");
    }
    // Drain queued V2/PluginData commits before deleting any artifact so a
    // queued write can never land after (or recreate) deleted storage. This
    // mirrors resetPreservingIsolatedMutationRecovery and keeps the invariant
    // owned here instead of by caller discipline.
    await this.v2StateCommitQueue;
    await this.pluginDataCommitQueue;
    // Cloud-only family mutations share one serialized tail; drain it too so
    // a queued release record cannot persist after reset deleted the family.
    await this.cloudOnlyRecordsMutationQueue;
    // An in-flight deletion-ledger append must not recreate the sidecar after
    // the artifact cleanup below deletes it.
    await this.deletionLedgerWriteQueue.catch(() => undefined);
    const paths = this.bookPaths();
    const adapter = this.plugin.app.vault.adapter;
    if (await this.hasPendingLocalRecovery(paths)) {
      throw new ConservativeResetBlockedError(
        "Cannot reset while a local file recovery journal is pending",
      );
    }

    const indexedDbStore = await this.indexedDbStoreForLocalReset(paths);
    const vaultInstanceId = this.currentIndexedDbVaultInstanceId();
    const evidenceStore = this.remoteScopeRecoveryEvidenceStore
      ?? (
        vaultInstanceId && this.plugin.createRemoteScopeRecoveryEvidenceStore
          ? this.plugin.createRemoteScopeRecoveryEvidenceStore(vaultInstanceId)
          : null
      );
    const publicCandidate = this.migrationHold
      && this.plugin.createPublic113IndexedDbCandidateStore
      ? this.plugin.createPublic113IndexedDbCandidateStore(
          this.migrationHold.sourceStateDigest,
        )
      : null;
    const nextPlanReviewRevision = this.data[KEY_PLAN_REVIEW_REVISION] + 1;
    // The release records survive a reset on purpose: `reset()` is the user's
    // "start the sync state over" action, not "give up the files I released".
    // Wiping them would make the next round plan a cloud delete for every
    // released file, because their local absence would no longer be explained.
    // The sidecar file is untouched by the artifact cleanup below (which
    // deletes an explicit list), and the in-memory family is carried over here.
    const retainedCloudOnlyRecords = this.data[KEY_CLOUD_ONLY_RECORDS];
    await this.save(() => ({
      ...createDefaultData(0, nextPlanReviewRevision),
      [KEY_CLOUD_ONLY_RECORDS]: retainedCloudOnlyRecords,
    }));

    // F14 "reset must win": an engine-level unreadable IndexedDB database
    // fails every operation including deleteDatabase, so a failing delete
    // would leave this user-authorized reset permanently half-done. When an
    // IndexedDB-level cleanup fails, rotate the Vault instance identity once
    // and orphan the unreadable storage in place — never deleted, never
    // selected again — instead of failing the reset. Healthy databases never
    // rotate: their normal delete is the contract that clears local records.
    let orphaningRescueUsed = false;
    const rescueByOrphaningUnreadableDatabases = async (
      trigger: string,
    ): Promise<boolean> => {
      if (orphaningRescueUsed) return false;
      const rotate = this.plugin.rotateIndexedDbVaultInstanceId;
      if (!rotate) return false;
      const previousInstanceId = this.currentIndexedDbVaultInstanceId();
      const newInstanceInstanceId = rotate();
      if (!newInstanceInstanceId) return false;
      orphaningRescueUsed = true;
      // Abandon every live handle bound to the orphaned namespace so no later
      // step reads or writes through the corrupted storage again.
      await this.v2IndexedDbStore?.close().catch(() => undefined);
      this.v2IndexedDbStore = null;
      await this.remoteScopeRecoveryEvidenceStore?.close().catch(
        () => undefined,
      );
      this.remoteScopeRecoveryEvidenceStore = null;
      this.plugin.diag?.warn(
        "state",
        "local reset orphaned unreadable IndexedDB storage by rotating the Vault instance identity",
        { trigger, previousInstanceId, newInstanceInstanceId },
      );
      return true;
    };

    try {
      // The committed manifest is the local V2 cutover point. Remove it before
      // deleting the selected database so an interruption cannot silently
      // select a missing authority. A retry may finish any remaining cleanup.
      await this.removeLocalSyncArtifact(paths.stateV2ManifestFile);
      if (indexedDbStore) {
        try {
          await indexedDbStore.delete();
        } catch (error) {
          if (
            !orphaningRescueUsed
            && !(await rescueByOrphaningUnreadableDatabases(
              "v2-active-state-delete",
            ))
          ) {
            throw error;
          }
        } finally {
          if (indexedDbStore === this.v2IndexedDbStore) {
            this.v2IndexedDbStore = null;
          }
        }
      }
      if (publicCandidate) {
        try {
          await publicCandidate.delete();
        } catch (error) {
          if (
            !orphaningRescueUsed
            && !(await rescueByOrphaningUnreadableDatabases(
              "public-1-1-3-candidate-delete",
            ))
          ) {
            throw error;
          }
        } finally {
          await publicCandidate.close();
        }
      }
      if (evidenceStore) {
        try {
          await evidenceStore.delete();
        } catch (error) {
          if (
            !orphaningRescueUsed
            && !(await rescueByOrphaningUnreadableDatabases(
              "remote-scope-evidence-delete",
            ))
          ) {
            throw error;
          }
        }
        if (evidenceStore === this.remoteScopeRecoveryEvidenceStore) {
          this.remoteScopeRecoveryEvidenceStore = null;
        }
      }
      await this.removeRemainingLocalSyncArtifacts(paths);
      await clearEasySyncLegacyRuntimeLayout(
        adapter,
        getEasySyncLegacyPaths(
          this.plugin.app.vault,
          this.plugin.manifest.id,
        ),
      );
    } catch (error) {
      await this.load().catch(() => undefined);
      throw error;
    }
    await this.load();
  }

  /**
   * Rebuild every regenerable local state around an exact ordered set of
   * independent ordinary-file recoveries. The active V2 owner, ledger and
   * union of committed file identities remain authoritative; no second
   * planner or recovery record is introduced.
   */
  async resetPreservingIsolatedMutationRecovery(
    expectedEntries: readonly Readonly<MutationLedgerEntryV1>[],
  ): Promise<void> {
    const retainedEntries = structuredClone([...expectedEntries]);
    if (retainedEntries.length === 0) {
      throw new ConservativeResetBlockedError(
        "Cannot conservatively reset without mutation recovery evidence",
      );
    }
    const paths = this.bookPaths();
    const adapter = this.plugin.app.vault.adapter;
    if (await this.hasPendingLocalRecovery(paths)) {
      throw new ConservativeResetBlockedError(
        "Cannot reset while a local file recovery journal is pending",
      );
    }
    const vaultInstanceId = this.currentIndexedDbVaultInstanceId();
    const evidenceStore = this.remoteScopeRecoveryEvidenceStore
      ?? (
        vaultInstanceId && this.plugin.createRemoteScopeRecoveryEvidenceStore
          ? this.plugin.createRemoteScopeRecoveryEvidenceStore(vaultInstanceId)
          : null
      );
    await this.v2StateCommitQueue;
    await this.pluginDataCommitQueue;
    // Symmetric with reset(): do not let a queued cloud-only family write
    // resurrect its sidecar after the conservative cleanup below.
    await this.cloudOnlyRecordsMutationQueue;
    // Same reason as reset(): settle an in-flight ledger append before the
    // artifact cleanup deletes the sidecar.
    await this.deletionLedgerWriteQueue.catch(() => undefined);

    const capsule = this.isolatedMutationRecoveryIdentityCapsule(
      retainedEntries,
    );
    if (!capsule) {
      throw new ConservativeResetBlockedError(
        `Cannot conservatively reset without an exact V2 file identity capsule (${
          this.describeIsolatedResetCapsuleRejection(retainedEntries)
        })`,
      );
    }
    const retainedMerges = retainedEntries.filter((record) =>
      record.intent.action === "merge");
    if (retainedMerges.length > 1) {
      throw new ConservativeResetBlockedError(
        "Conservative reset cannot preserve multiple merge payloads",
      );
    }
    const retainedMerge = retainedMerges[0];
    const mergeReady = retainedMerge
      && retainedMerge.intent.version === 1
      && retainedMerge.intent.target
      ? {
          operationId: retainedMerge.intent.operationId,
          target: structuredClone(retainedMerge.intent.target),
        }
      : null;
    const mergeReadyStore = new MergeReadyStore(adapter, paths.tmpDir);
    if (
      mergeReady
      && !await mergeReadyStore.read(
        mergeReady.operationId,
        mergeReady.target,
      )
    ) {
      throw new ConservativeResetBlockedError(
        "Conservative reset merge payload is missing or changed",
      );
    }
    const referencedAncestorHashes = new Set(
      capsule.fileAnchors
        .map((anchor) => anchor.ancestorHash)
        .filter((hash): hash is string => hash !== undefined),
    );
    const retainedAncestorHashes = new Set(
      await this.verifyV2AncestorHashes([...referencedAncestorHashes]),
    );
    for (const anchor of capsule.fileAnchors) {
      if (
        anchor.ancestorHash
        && !retainedAncestorHashes.has(anchor.ancestorHash)
      ) {
        delete anchor.ancestorHash;
      }
    }
    const durablePluginData = await this.plugin.loadData() ?? {};
    const durablePublicRaw = durablePluginData[KEY_PUBLIC_MUTATION_LEDGER];
    const durableActiveRaw = durablePluginData[KEY_MUTATION_LEDGER];
    const durablePublicLedger = parseMutationLedger(durablePublicRaw);
    const durableActiveLedger = parseMutationLedger(durableActiveRaw);
    const durableQuarantineRaw =
      durablePluginData[KEY_V2_RECOVERY_QUARANTINE];
    const durableQuarantine = parseMutationRecoveryQuarantine(
      durableQuarantineRaw,
    );
    if (
      isMalformedMutationLedger(durablePublicRaw, durablePublicLedger)
      || isMalformedMutationLedger(durableActiveRaw, durableActiveLedger)
      || mutationLedgersDisagree(durablePublicLedger, durableActiveLedger)
      || durablePublicLedger.length > 0
      || JSON.stringify(durableActiveLedger)
        !== JSON.stringify(retainedEntries)
      || durablePluginData[KEY_BOUND_ACCOUNT]
        !== this.v2Envelope?.scope.accountId
      || (
        durableQuarantineRaw !== undefined
        && (
          !Array.isArray(durableQuarantineRaw)
          || durableQuarantine.length !== durableQuarantineRaw.length
        )
      )
      || durableQuarantine.length > 0
    ) {
      throw new ConservativeResetBlockedError(
        "Conservative reset recovery evidence changed before authority commit",
      );
    }

    const sourceAuthority = await this.assertConservativeResetAuthority(
      paths,
      this.v2Envelope!,
    );

    const now = Date.now();
    await this.commitV2State((current) => {
      const liveCapsule = this.isolatedMutationRecoveryIdentityCapsule(
        retainedEntries,
        current,
      );
      if (!liveCapsule) {
        throw new ConservativeResetBlockedError(
          "Conservative reset identity capsule changed before authority commit",
        );
      }
      for (const anchor of liveCapsule.fileAnchors) {
        if (
          anchor.ancestorHash
          && !retainedAncestorHashes.has(anchor.ancestorHash)
        ) {
          delete anchor.ancestorHash;
        }
      }
      if (sameConservativeResetEnvelope(current, liveCapsule)) {
        return current;
      }
      const {
        remoteScopeRecovery: _remoteScopeRecovery,
        communityPluginParticipation: _communityPluginParticipation,
        ...retained
      } = current;
      const candidate: SyncStateEnvelopeV2 = {
        ...retained,
        meta: {
          ...current.meta,
          lifecycleEpoch: current.meta.lifecycleEpoch + 1,
          commitSeq: current.meta.commitSeq + 1,
          committedAt: now,
        },
        remoteIndex: {
          schemaVersion: 2,
          filesRootId: current.scope.filesRootId,
          cursorRevision: 0,
          deltaLink: null,
          complete: true,
          itemsById: {},
        },
        anchors: {
          schemaVersion: 2,
          byAnchorId: Object.fromEntries(
            liveCapsule.fileAnchors.map((anchor) => [
              anchor.anchorId,
              structuredClone(anchor),
            ]),
          ),
        },
        folderAnchors: {
          schemaVersion: 2,
          byAnchorId: Object.fromEntries(
            liveCapsule.folderAnchors.map((anchor) => [
              anchor.anchorId,
              structuredClone(anchor),
            ]),
          ),
        },
      };
      validateEnvelope(candidate);
      return candidate;
    });
    const committedEnvelope = this.v2Envelope;
    if (!committedEnvelope) {
      throw new Error("Conservative reset lost its V2 authority");
    }
    await this.assertConservativeResetAuthority(
      paths,
      committedEnvelope,
      sourceAuthority,
    );

    const nextPlanReviewRevision = this.data[KEY_PLAN_REVIEW_REVISION] + 1;
    await this.commitPluginData((current) => {
      if (
        current[KEY_BOUND_ACCOUNT] !== this.v2Envelope?.scope.accountId
        || JSON.stringify(current[KEY_PUBLIC_MUTATION_LEDGER]) !== "[]"
        || JSON.stringify(current[KEY_MUTATION_LEDGER])
          !== JSON.stringify(retainedEntries)
        || current[KEY_V2_RECOVERY_QUARANTINE].length > 0
      ) {
        throw new ConservativeResetBlockedError(
          "Conservative reset recovery evidence changed during state cleanup",
        );
      }
      const next = createDefaultData(0, nextPlanReviewRevision);
      next[KEY_BOUND_ACCOUNT] = current[KEY_BOUND_ACCOUNT];
      next[KEY_MUTATION_LEDGER] = structuredClone(retainedEntries);
      next[KEY_SYNC_PATH_SETTINGS_REVISION] =
        current[KEY_SYNC_PATH_SETTINGS_REVISION];
      next[KEY_SYNC_PATH_SETTINGS_FINGERPRINT] =
        current[KEY_SYNC_PATH_SETTINGS_FINGERPRINT];
      next[KEY_PUBLIC_113_CUTOVER] = current[KEY_PUBLIC_113_CUTOVER];
      // Same reason as the full reset: the release records are not sync state,
      // so rebuilding around recovered mutations must not erase them.
      next[KEY_CLOUD_ONLY_RECORDS] = current[KEY_CLOUD_ONLY_RECORDS];
      return next;
    });

    try {
      if (this.v2IndexedDbStore && this.v2Envelope) {
        await this.createV2IndexedDbRecoveryStore(paths)
          .compact(this.v2Envelope);
      }
      if (evidenceStore) {
        await evidenceStore.delete();
        if (evidenceStore === this.remoteScopeRecoveryEvidenceStore) {
          this.remoteScopeRecoveryEvidenceStore = null;
        }
      }
      await this.removeRegenerableLocalSyncArtifacts(
        paths,
        retainedAncestorHashes,
        mergeReady !== null,
      );
      await clearEasySyncLegacyRuntimeLayout(
        adapter,
        getEasySyncLegacyPaths(
          this.plugin.app.vault,
          this.plugin.manifest.id,
        ),
      );
    } catch (error) {
      await this.load().catch(() => undefined);
      throw error;
    }
    await this.load();
    const reloaded = this.v2Envelope;
    if (
      !reloaded
      || this.v2StateLoadBlock
      || this.legacyStateAllowed
      || !sameSyncScope(reloaded.scope, retainedEntries[0].intent.scope)
      || JSON.stringify(this.mutationLedger)
        !== JSON.stringify(retainedEntries)
      || !sameConservativeResetEnvelope(reloaded, capsule)
    ) {
      throw new Error(
        "Conservative reset failed its final authority reload",
      );
    }
    await this.assertConservativeResetAuthority(
      paths,
      reloaded,
      sourceAuthority,
    );
    if (
      mergeReady
      && !await mergeReadyStore.read(
        mergeReady.operationId,
        mergeReady.target,
      )
    ) {
      throw new Error(
        "Conservative reset lost its retained merge payload",
      );
    }
  }

  private async assertConservativeResetAuthority(
    paths: ReturnType<typeof getEasySyncPaths>,
    expectedEnvelope: Readonly<SyncStateEnvelopeV2>,
    expectedBinding?: Readonly<{
      manifest: StateV2Manifest;
      witness: StateV2AuthorityWitness;
      storageKind: "json" | "indexeddb";
      databaseId: string | null;
      vaultInstanceId: string | null;
    }>,
  ): Promise<{
    manifest: StateV2Manifest;
    witness: StateV2AuthorityWitness;
    storageKind: "json" | "indexeddb";
    databaseId: string | null;
    vaultInstanceId: string | null;
  }> {
    if (
      !this.v2Store
      || !this.v2AuthorityWitnessStore
      || this.v2StateLoadBlock
    ) {
      throw new ConservativeResetBlockedError(
        "Conservative reset V2 authority is unavailable",
      );
    }
    const manifest = await readStateV2Manifest(
      this.plugin.app.vault.adapter,
      paths.stateV2ManifestFile,
    );
    const witness = await this.v2AuthorityWitnessStore.load();
    if (
      !manifest
      || !witness
      || witness.status !== "active"
      || !sameStateV2AuthorityManifest(witness, manifest)
      || !sameSyncScope(manifest.scope, expectedEnvelope.scope)
      || expectedEnvelope.meta.commitSeq < manifest.stateCommitSeq
      || expectedEnvelope.meta.lifecycleEpoch < manifest.lifecycleEpoch
    ) {
      throw new ConservativeResetBlockedError(
        "Conservative reset manifest or authority witness changed",
      );
    }

    const selected = witness.storageAuthority;
    let binding: {
      manifest: StateV2Manifest;
      witness: StateV2AuthorityWitness;
      storageKind: "json" | "indexeddb";
      databaseId: string | null;
      vaultInstanceId: string | null;
    };
    if (this.v2IndexedDbStore) {
      const vaultInstanceId = this.currentIndexedDbVaultInstanceId();
      if (
        !vaultInstanceId
        || !selected
        || selected.schemaVersion !== 2
        || selected.databaseId !== this.v2IndexedDbStore.databaseId
        || selected.vaultInstanceId !== vaultInstanceId
      ) {
        throw new ConservativeResetBlockedError(
          "Conservative reset IndexedDB authority binding changed",
        );
      }
      const [inspection, digest] = await Promise.all([
        this.v2IndexedDbStore.inspect(),
        stateV2IndexedDbRecoveryEnvelopeDigest(expectedEnvelope),
      ]);
      if (
        inspection.phase !== "ready"
        || inspection.databaseId !== selected.databaseId
        || inspection.commitSeq !== expectedEnvelope.meta.commitSeq
        || inspection.lifecycleEpoch !== expectedEnvelope.meta.lifecycleEpoch
        || inspection.stateDigest !== digest
      ) {
        throw new Error(
          "Conservative reset IndexedDB authority state changed",
        );
      }
      binding = {
        manifest: structuredClone(manifest),
        witness: structuredClone(witness),
        storageKind: "indexeddb",
        databaseId: selected.databaseId,
        vaultInstanceId,
      };
    } else {
      if (selected) {
        throw new ConservativeResetBlockedError(
          "Conservative reset JSON authority is no longer selected",
        );
      }
      const durableEnvelope = await this.v2Store.load(manifest.scope);
      if (
        !durableEnvelope
        || JSON.stringify(durableEnvelope)
          !== JSON.stringify(expectedEnvelope)
      ) {
        throw new Error(
          "Conservative reset JSON authority state changed",
        );
      }
      binding = {
        manifest: structuredClone(manifest),
        witness: structuredClone(witness),
        storageKind: "json",
        databaseId: null,
        vaultInstanceId: null,
      };
    }
    if (
      expectedBinding
      && (
        JSON.stringify(binding.manifest)
          !== JSON.stringify(expectedBinding.manifest)
        || JSON.stringify(binding.witness)
          !== JSON.stringify(expectedBinding.witness)
        || binding.storageKind !== expectedBinding.storageKind
        || binding.databaseId !== expectedBinding.databaseId
        || binding.vaultInstanceId !== expectedBinding.vaultInstanceId
      )
    ) {
      throw new ConservativeResetBlockedError(
        "Conservative reset authority changed during the transaction",
      );
    }
    return binding;
  }

  private isolatedMutationRecoveryIdentityCapsule(
    expectedEntries: readonly Readonly<MutationLedgerEntryV1>[],
    envelope = this.v2Envelope,
  ): {
    fileAnchors: SyncAnchorV2[];
    folderAnchors: FolderAnchorV2[];
  } | null {
    const scope = expectedEntries[0]?.intent.scope;
    if (
      expectedEntries.length === 0
      || !scope
      || !envelope
      || this.v2StateLoadBlock
      || this.legacyStateAllowed
      || envelope.remoteScopeRecovery
      || this.activeSyncScopeExpansion
      || isActiveMigrationHoldV2(this.migrationHold)
      || this.v2CorruptRecoveryHold
      || this.mutationLedgerCorrupt
      || this.mutationRecoveryQuarantineCorrupt
      || this.mutationRecoveryQuarantine.length > 0
      || JSON.stringify(this.mutationLedger)
        !== JSON.stringify(expectedEntries)
      || !sameSyncScope(scope, envelope.scope)
      || this.data[KEY_BOUND_ACCOUNT] !== envelope.scope.accountId
    ) return null;

    if (expectedEntries.some((record) =>
      !isConservativeResetOrdinaryRecord(record, envelope.scope))) {
      return null;
    }
    const currentPathByRemoteId = projectRemoteIndexV2(
      envelope.remoteIndex,
    );
    if (!areIndependentConservativeResetRecords(
      expectedEntries,
      currentPathByRemoteId,
      Object.values(envelope.anchors.byAnchorId),
    )) return null;

    const anchors = Object.values(envelope.anchors.byAnchorId);
    const claims = expectedEntries.map((record) => ({
      record,
      pathKeys: new Set(conservativeResetRecordPaths(record).map(
        (path) => normalizeFolderIdentityPath(path),
      )),
      remoteIds: conservativeResetRecordRemoteIds(record),
      anchorIds: new Set<string>(),
    }));

    // deleteLocal intentionally carries expectedRemote=false. Its unique old
    // committed anchor supplies the exact Graph identity which the ordinary
    // recovery owner must prove absent before the record may settle.
    for (const claim of claims) {
      const intent = claim.record.intent;
      if (
        intent.version !== 1
        || intent.action !== "deleteLocal"
        || !intent.expectedLocal.exists
        || claim.remoteIds.size > 0
      ) continue;
      const expectedLocal = intent.expectedLocal;
      const candidates = anchors.filter((anchor) =>
        anchor.remoteId !== undefined
        && normalizeFolderIdentityPath(anchor.lastPath)
          === normalizeFolderIdentityPath(intent.path)
        && anchor.contentHash === expectedLocal.hash
        && anchor.size === expectedLocal.size);
      if (candidates.length === 0 && claim.record.receipt !== null) continue;
      if (candidates.length !== 1 || !candidates[0].remoteId) return null;
      claim.remoteIds.add(candidates[0].remoteId);
    }

    const remoteIdOwner = new Map<string, number>();
    for (const [index, claim] of claims.entries()) {
      for (const remoteId of claim.remoteIds) {
        if (remoteIdOwner.has(remoteId)) return null;
        remoteIdOwner.set(remoteId, index);
        const currentPath = currentPathByRemoteId.get(remoteId);
        if (currentPath) {
          claim.pathKeys.add(normalizeFolderIdentityPath(currentPath));
        }
      }
    }
    for (const anchor of anchors) {
      if (!anchor.remoteId) continue;
      const owner = remoteIdOwner.get(anchor.remoteId);
      if (owner === undefined) continue;
      claims[owner].anchorIds.add(anchor.anchorId);
      claims[owner].pathKeys.add(
        normalizeFolderIdentityPath(anchor.lastPath),
      );
    }

    const pathOwner = new Map<string, number>();
    for (const [index, claim] of claims.entries()) {
      for (const pathKey of claim.pathKeys) {
        if (pathOwner.has(pathKey)) return null;
        pathOwner.set(pathKey, index);
      }
    }
    // A distinct committed anchor occupying any owned source/target/current
    // path is not safe to preserve as a second baseline. It also closes the
    // indirect overlap A.path <-> anchor.remoteId <-> B.id.
    for (const anchor of anchors) {
      const pathOwnerIndex = pathOwner.get(
        normalizeFolderIdentityPath(anchor.lastPath),
      );
      if (
        pathOwnerIndex !== undefined
        && !claims[pathOwnerIndex].anchorIds.has(anchor.anchorId)
      ) return null;
    }

    for (const claim of claims) {
      const intent = claim.record.intent;
      if (intent.version !== 1) return null;
      const claimedAnchors = anchors.filter((anchor) =>
        claim.anchorIds.has(anchor.anchorId));
      if (claimedAnchors.length > 1) return null;
      const [anchor] = claimedAnchors;
      if (
        anchor
        && !anchorMatchesConservativeResetRecord(anchor, claim.record)
      ) return null;
      if (claim.record.receipt === null) {
        if (
          intent.action === "upload"
          && (
            !intent.expectedRemote.exists
            || !anchor
            || anchor.remoteId !== intent.expectedRemote.driveId
            || normalizeFolderIdentityPath(anchor.lastPath)
              !== normalizeFolderIdentityPath(intent.path)
          )
        ) return null;
        if (
          intent.action === "download"
          && intent.expectedLocal.exists
          && !anchor
        ) return null;
        if (
          intent.action === "deleteRemote"
          && !anchor
        ) return null;
        if (
          (intent.action === "renameRemote"
            || intent.action === "moveLocal")
          && (
            !intent.sourcePath
            || !anchor
            || normalizeFolderIdentityPath(anchor.lastPath)
              !== normalizeFolderIdentityPath(intent.sourcePath)
          )
        ) return null;
        if (
          (intent.action === "deleteLocal" || intent.action === "merge")
          && (
            !anchor
            || normalizeFolderIdentityPath(anchor.lastPath)
              !== normalizeFolderIdentityPath(intent.path)
          )
        ) return null;
      } else if (
        ((intent.action === "upload" && intent.expectedRemote.exists)
          || (intent.action === "download" && intent.expectedLocal.exists)
          || intent.action === "renameRemote"
          || intent.action === "moveLocal"
          || intent.action === "merge")
        && !anchor
      ) return null;
    }

    const retainedAnchorIds = new Set(
      claims.flatMap((claim) => [...claim.anchorIds]),
    );
    const fileAnchors = anchors
      .filter((anchor) => retainedAnchorIds.has(anchor.anchorId))
      .map((anchor) => structuredClone(anchor));

    return {
      fileAnchors,
      // Folder identity is rebuilt from the complete remote index before
      // recovery/planning. The shared protected-path boundary keeps both the
      // old and current parent shells out of the folder planner, so retaining
      // a stale or incomplete folder-anchor chain would add no safety.
      folderAnchors: [],
    };
  }

  /**
   * Diagnostic-only discrimination for a failed conservative-reset capsule.
   * It reuses the admission predicate as the single rule source and never
   * re-decides capsule admissibility.
   */
  private describeIsolatedResetCapsuleRejection(
    entries: readonly Readonly<MutationLedgerEntryV1>[],
  ): string {
    const envelope = this.v2Envelope;
    if (!envelope) return "no committed V2 envelope";
    const inadmissible = entries.find((record) =>
      !isConservativeResetOrdinaryRecord(record, envelope.scope));
    if (inadmissible) {
      return `record is not admissible for conservative reset (${inadmissible.intent.operationId})`;
    }
    return "authority holds or record identity closure failed";
  }

  private async removeRegenerableLocalSyncArtifacts(
    paths: ReturnType<typeof getEasySyncPaths>,
    retainedAncestorHashes: ReadonlySet<string>,
    retainMergeReady = false,
  ): Promise<void> {
    const adapter = this.plugin.app.vault.adapter;
    const root = await adapter.list(paths.pluginDir);
    const dynamicArtifacts = root.files.filter((path) =>
      path.startsWith(paths.stateV2CorruptSourcePrefix)
      || path.startsWith(paths.stateV2ReactivationArchivePrefix)
    );
    for (const path of [
      paths.remoteStateFile,
      paths.stateV2RetiredManifestFile,
      paths.stateV2RollbackFile,
      paths.stateV2MigrationHoldFile,
      paths.stateV2MigrationHoldNextFile,
      paths.stateV2ScopeTransitionFile,
      paths.stateV2ScopeTransitionNextFile,
      paths.stateV2CorruptRecoveryFile,
      paths.stateV2CorruptRecoveryNextFile,
      paths.stateV2CorruptPublicationFile,
      paths.stateV2CorruptPublicationNextFile,
      paths.stateV1BackupFile,
      paths.baseContentFile,
      paths.deletionLedgerFile,
      `${paths.deletionLedgerFile}.next`,
      paths.ancestorManifestV2File,
      paths.ancestorManifestV2NextFile,
      paths.scanCacheFile,
      ...dynamicArtifacts,
    ]) {
      await this.removeLocalSyncArtifact(path);
    }
    if (retainedAncestorHashes.size > 0) {
      await this.createAncestorStoreV2(paths).sweep(
        retainedAncestorHashes,
        new Set(),
        new Set(),
      );
    }
    await this.removeStateDirectoriesIgnoringLocks([
      ...(retainedAncestorHashes.size === 0 ? [paths.ancestorsV2Dir] : []),
      ...(retainMergeReady ? [] : [paths.tmpDir]),
    ]);
  }

  private async indexedDbStoreForLocalReset(
    paths: ReturnType<typeof getEasySyncPaths>,
  ): Promise<StateV2IndexedDbActiveStore | null> {
    if (this.v2IndexedDbStore) return this.v2IndexedDbStore;
    const factory = this.plugin.createStateV2IndexedDbActiveStore;
    const vaultInstanceId = this.currentIndexedDbVaultInstanceId();
    if (!factory || !vaultInstanceId || !this.v2AuthorityWitnessStore) {
      return null;
    }
    let witness: StateV2AuthorityWitness | null;
    try {
      witness = await this.v2AuthorityWitnessStore.load();
    } catch {
      return null;
    }
    const authority = witness?.storageAuthority;
    if (
      !authority
      || authority.schemaVersion !== 2
      || authority.vaultInstanceId !== vaultInstanceId
    ) {
      return null;
    }
    return factory(
      authority.databaseId,
      this.createV2IndexedDbRecoveryStore(paths),
    );
  }

  private async removeRemainingLocalSyncArtifacts(
    paths: ReturnType<typeof getEasySyncPaths>,
  ): Promise<void> {
    const adapter = this.plugin.app.vault.adapter;
    const root = await adapter.list(paths.pluginDir);
    const dynamicArtifacts = root.files.filter((path) =>
      path.startsWith(paths.stateV2CorruptSourcePrefix)
      || path.startsWith(paths.stateV2ReactivationArchivePrefix)
    );
    const files = [
      paths.remoteStateFile,
      paths.stateV2File,
      paths.stateV2NextFile,
      paths.stateV2PreviousFile,
      paths.stateV2RecoveryFile,
      paths.stateV2ManifestNextFile,
      paths.stateV2AuthorityWitnessFile,
      paths.stateV2AuthorityWitnessNextFile,
      paths.stateV2RetiredManifestFile,
      paths.stateV2RollbackFile,
      paths.stateV2MigrationHoldFile,
      paths.stateV2MigrationHoldNextFile,
      paths.stateV2ScopeTransitionFile,
      paths.stateV2ScopeTransitionNextFile,
      paths.stateV2CorruptRecoveryFile,
      paths.stateV2CorruptRecoveryNextFile,
      paths.stateV2CorruptPublicationFile,
      paths.stateV2CorruptPublicationNextFile,
      paths.stateV1BackupFile,
      paths.baseContentFile,
      paths.deletionLedgerFile,
      `${paths.deletionLedgerFile}.next`,
      paths.ancestorManifestV2File,
      paths.ancestorManifestV2NextFile,
      paths.scanCacheFile,
      ...dynamicArtifacts,
    ];
    for (const path of [...new Set(files)]) {
      await this.removeLocalSyncArtifact(path);
    }
    await this.removeStateDirectoriesIgnoringLocks([
      paths.ancestorsV2Dir,
      paths.stateV2IndexedDbRecoveryDir,
      paths.tmpDir,
    ]);
  }

  /**
   * Remove regenerable state directories without letting one locked entry
   * abort the remaining cleanup. On the full-reset path the manifest and the
   * selected database are already gone by the time directory cleanup runs; a
   * conservative reset keeps them and re-reads the manifest for its authority
   * check afterwards. Either way a cloud client holding handles inside its
   * sync root (Windows EPERM) must not strand the cleanup half-done: the
   * recovery journal left behind would permanently block every fresh
   * activation with stale future records. Surviving directories are recorded
   * for user-facing disclosure and stay retryable by hand.
   */
  private async removeStateDirectoriesIgnoringLocks(
    directories: readonly string[],
  ): Promise<void> {
    const adapter = this.plugin.app.vault.adapter;
    const leftovers: Array<{ path: string; code?: string }> = [];
    for (const directory of directories) {
      if (!await adapter.exists(directory)) continue;
      try {
        await adapter.rmdir(directory, true);
      } catch (error) {
        leftovers.push({
          path: directory,
          code: (error as { code?: string })?.code,
        });
      }
    }
    this.lastResetLeftoverDirectories = leftovers.map((entry) => entry.path);
    if (leftovers.length > 0) {
      this.plugin.diag?.warn(
        "state",
        "local sync state reset left directories behind",
        leftovers,
      );
    }
  }

  private async removeLocalSyncArtifact(path: string): Promise<void> {
    const adapter = this.plugin.app.vault.adapter;
    if (!await adapter.exists(path)) return;
    try {
      await adapter.remove(path);
      return;
    } catch (error) {
      // A shared-storage mount may refuse deletion while the file is open.
      // Move it to the runtime quarantine area so the recognized state path
      // is clear; runtime cleanup owns its retention and retry.
      const quarantineDir = `${this.bookPaths().tmpDir}/quarantine`;
      const quarantine =
        `${quarantineDir}/${path.slice(path.lastIndexOf("/") + 1)}.${Date.now()}`;
      try {
        if (!await adapter.exists(quarantineDir)) {
          await adapter.mkdir(quarantineDir);
        }
        await adapter.rename(path, quarantine);
      } catch {
        throw error;
      }
      try {
        await adapter.remove(quarantine);
        return;
      } catch {
        // Still locked; the runtime TTL sweep retries later.
      }
      this.plugin.diag?.warn(
        "state",
        "local sync artifact quarantined after delete failed",
        { path, quarantine, error: describeError(error) },
      );
    }
  }
}

function sameBaseEntry(
  left: BaseFileEntry | undefined,
  right: BaseFileEntry,
): boolean {
  return left?.hash === right.hash
    && left.size === right.size
    && left.eTag === right.eTag;
}

export function fileMutationCheckpointIsReflected(
  envelope: Readonly<SyncStateEnvelopeV2>,
  record: Readonly<MutationLedgerEntryV1>,
): boolean {
  if (
    !record.receipt
    || isFolderMutationIntent(record.intent)
    || record.manualResolution !== undefined
    || !sameSyncScope(record.intent.scope, envelope.scope)
    || envelope.remoteIndex.complete !== true
  ) return false;
  if (!isOrdinaryFileRecoveryRecord(record, envelope.scope)) return false;
  const checkpoint = record.receipt.checkpoint;
  const anchors = Object.values(envelope.anchors.byAnchorId);
  const anchorsAtPath = (path: string): SyncAnchorV2[] => anchors.filter(
    (anchor) => normalizeFolderIdentityPath(anchor.lastPath)
      === normalizeFolderIdentityPath(path),
  );
  for (const base of checkpoint.baseUpserts) {
    const candidates = anchorsAtPath(base.path).filter((anchor) =>
      anchor.contentHash === base.hash
        && anchor.size === base.size
        && anchor.remoteETag === base.eTag);
    if (candidates.length !== 1) return false;
    const remote = checkpoint.remoteUpserts.find((entry) =>
      normalizeFolderIdentityPath(entry.path)
        === normalizeFolderIdentityPath(base.path));
    const expectedRemoteId = remote?.driveId
      ?? (record.intent.expectedRemote.exists
        ? record.intent.expectedRemote.driveId
        : undefined);
    if (!expectedRemoteId || candidates[0].remoteId !== expectedRemoteId) {
      return false;
    }
  }
  for (const path of checkpoint.baseRemovals) {
    if (anchorsAtPath(path).length > 0) return false;
  }
  if (checkpoint.baseUpserts.length === 0) {
    const pathById = projectRemoteIndexV2(envelope.remoteIndex);
    for (const remote of checkpoint.remoteUpserts) {
      const node = envelope.remoteIndex.itemsById[remote.driveId];
      if (
        !node
        || node.kind !== "file"
        || normalizeFolderIdentityPath(pathById.get(remote.driveId) ?? "")
          !== normalizeFolderIdentityPath(remote.path)
        || node.eTag !== remote.eTag
        || node.size !== remote.size
        || (
          remote.sha256Hash !== undefined
          && node.contentHash?.toLowerCase()
            !== remote.sha256Hash.toLowerCase()
        )
      ) return false;
    }
  }
  return true;
}

function sameConservativeResetEnvelope(
  envelope: Readonly<SyncStateEnvelopeV2>,
  capsule: Readonly<{
    fileAnchors: readonly Readonly<SyncAnchorV2>[];
    folderAnchors: readonly Readonly<FolderAnchorV2>[];
  }>,
): boolean {
  const sorted = <T extends { anchorId: string }>(
    values: readonly Readonly<T>[],
  ): Readonly<T>[] => [...values].sort((left, right) =>
    left.anchorId.localeCompare(right.anchorId));
  return envelope.remoteIndex.cursorRevision === 0
    && envelope.remoteIndex.deltaLink === null
    && envelope.remoteIndex.complete === true
    && envelope.remoteIndex.filesRootId === envelope.scope.filesRootId
    && Object.keys(envelope.remoteIndex.itemsById).length === 0
    && envelope.remoteScopeRecovery === undefined
    && envelope.communityPluginParticipation === undefined
    && JSON.stringify(sorted(Object.values(envelope.anchors.byAnchorId)))
      === JSON.stringify(sorted(capsule.fileAnchors))
    && JSON.stringify(sorted(Object.values(
      envelope.folderAnchors?.byAnchorId ?? {},
    ))) === JSON.stringify(sorted(capsule.folderAnchors));
}

function anchorMatchesConservativeResetRecord(
  anchor: Readonly<SyncAnchorV2>,
  record: Readonly<MutationLedgerEntryV1>,
): boolean {
  const intent = record.intent;
  if (intent.version !== 1) return false;
  const pathMatches = (left: string, right: string): boolean =>
    normalizeFolderIdentityPath(left) === normalizeFolderIdentityPath(right);
  const localVersionMatches = (): boolean => intent.expectedLocal.exists
    && anchor.contentHash === intent.expectedLocal.hash
    && anchor.size === intent.expectedLocal.size;
  const remoteVersionMatches = (): boolean => intent.expectedRemote.exists
    && anchor.remoteId === intent.expectedRemote.driveId
    && anchor.remoteETag === intent.expectedRemote.eTag
    && anchor.size === intent.expectedRemote.size
    && (
      intent.expectedRemote.sha256Hash === undefined
      || anchor.contentHash
        === intent.expectedRemote.sha256Hash.toLowerCase()
    );

  let preState = false;
  switch (intent.action) {
    case "upload":
      preState = pathMatches(anchor.lastPath, intent.path)
        && remoteVersionMatches();
      break;
    case "download":
      preState = pathMatches(anchor.lastPath, intent.path)
        && intent.expectedRemote.exists
        && anchor.remoteId === intent.expectedRemote.driveId
        && localVersionMatches();
      break;
    case "deleteRemote":
      preState = pathMatches(anchor.lastPath, intent.path)
        && remoteVersionMatches();
      break;
    case "deleteLocal":
      preState = pathMatches(anchor.lastPath, intent.path)
        && localVersionMatches();
      break;
    case "renameRemote":
    case "moveLocal":
      preState = Boolean(intent.sourcePath)
        && pathMatches(anchor.lastPath, intent.sourcePath!)
        && intent.expectedRemote.exists
        && anchor.remoteId === intent.expectedRemote.driveId
        && anchor.remoteETag === intent.expectedRemote.eTag
        && localVersionMatches();
      break;
    case "merge":
      preState = pathMatches(anchor.lastPath, intent.path)
        && intent.expectedRemote.exists
        && anchor.remoteId === intent.expectedRemote.driveId;
      break;
  }
  if (preState) return true;
  if (!record.receipt) return false;
  // F46 hint-proven move: the base lives at the target path while the
  // committed anchor still sits at the source.
  if (conservativeResetAnchorMatchesHintProvenMove(anchor, record)) return true;

  const base = record.receipt.checkpoint.baseUpserts.find((entry) =>
    pathMatches(entry.path, anchor.lastPath));
  if (!base
    || anchor.contentHash !== base.hash
    || anchor.size !== base.size
    || anchor.remoteETag !== base.eTag) return false;
  const remote = record.receipt.checkpoint.remoteUpserts.find((entry) =>
    pathMatches(entry.path, anchor.lastPath));
  if (remote) {
    return anchor.remoteId === remote.driveId
      && anchor.remoteETag === remote.eTag;
  }
  return intent.action === "download"
    && intent.expectedRemote.exists
    && anchor.remoteId === intent.expectedRemote.driveId;
}

function readMutationForceResetAudit(
  value: unknown,
): MutationForceResetAuditV1 | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as {
    at?: unknown;
    ledgerCount?: unknown;
    quarantineCount?: unknown;
    corrupt?: unknown;
  };
  return typeof candidate.at === "number"
    && Number.isFinite(candidate.at)
    && typeof candidate.ledgerCount === "number"
    && Number.isSafeInteger(candidate.ledgerCount)
    && typeof candidate.quarantineCount === "number"
    && Number.isSafeInteger(candidate.quarantineCount)
    && typeof candidate.corrupt === "boolean"
    ? {
        at: candidate.at,
        ledgerCount: candidate.ledgerCount,
        quarantineCount: candidate.quarantineCount,
        corrupt: candidate.corrupt,
      }
    : null;
}

function parseLocalFolderMoveHints(value: unknown): LocalFolderMoveHintV1[] {
  if (!Array.isArray(value)) return [];
  const byRemoteId = new Map<string, LocalFolderMoveHintV1>();
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const hint = raw as Partial<LocalFolderMoveHintV1>;
    if (
      hint.version !== 1
      || !isCachedSyncScope(hint.scope)
      || typeof hint.remoteId !== "string"
      || hint.remoteId.length === 0
      || !isVaultRelativeMutationPath(hint.fromPath)
      || !isVaultRelativeMutationPath(hint.toPath)
      || normalizeFolderIdentityPath(hint.fromPath)
        === normalizeFolderIdentityPath(hint.toPath)
      || typeof hint.observedAt !== "number"
      || !Number.isFinite(hint.observedAt)
    ) continue;
    const existing = byRemoteId.get(hint.remoteId);
    if (!existing || existing.observedAt < hint.observedAt) {
      byRemoteId.set(hint.remoteId, {
        version: 1,
        scope: { ...hint.scope },
        remoteId: hint.remoteId,
        fromPath: hint.fromPath,
        toPath: hint.toPath,
        observedAt: hint.observedAt,
      });
    }
  }
  return [...byRemoteId.values()]
    .sort((left, right) => left.remoteId.localeCompare(right.remoteId));
}

function normalizeFolderIdentityPath(path: string): string {
  return path.normalize("NFC").toLocaleLowerCase("en-US");
}

function parseLocalFolderDeleteHints(value: unknown): LocalFolderDeleteHintV1[] {
  if (!Array.isArray(value)) return [];
  const byRemoteId = new Map<string, LocalFolderDeleteHintV1>();
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const hint = raw as Partial<LocalFolderDeleteHintV1>;
    if (
      hint.version !== 1
      || !isCachedSyncScope(hint.scope)
      || typeof hint.remoteId !== "string"
      || hint.remoteId.length === 0
      || !isVaultRelativeMutationPath(hint.path)
      || typeof hint.observedAt !== "number"
      || !Number.isFinite(hint.observedAt)
    ) continue;
    const existing = byRemoteId.get(hint.remoteId);
    if (!existing || existing.observedAt < hint.observedAt) {
      byRemoteId.set(hint.remoteId, {
        version: 1,
        scope: { ...hint.scope },
        remoteId: hint.remoteId,
        path: hint.path,
        observedAt: hint.observedAt,
      });
    }
  }
  return [...byRemoteId.values()]
    .sort((left, right) => left.remoteId.localeCompare(right.remoteId));
}

function uniqueIdentityPaths(paths: readonly string[]): string[] {
  const byIdentity = new Map<string, string>();
  for (const path of paths) {
    const identity = normalizeFolderIdentityPath(path);
    if (!byIdentity.has(identity)) byIdentity.set(identity, path);
  }
  return [...byIdentity.values()].sort((left, right) => left.localeCompare(right));
}

function isFolderIdentityPathAtOrBelow(path: string, root: string): boolean {
  const normalizedPath = normalizeFolderIdentityPath(path);
  const normalizedRoot = normalizeFolderIdentityPath(root);
  return normalizedPath === normalizedRoot
    || normalizedPath.startsWith(`${normalizedRoot}/`);
}

function isSameOrDescendantPath(path: string, root: string): boolean {
  const normalizedPath = path.normalize("NFC");
  const normalizedRoot = root.normalize("NFC");
  return normalizedPath === normalizedRoot
    || normalizedPath.startsWith(`${normalizedRoot}/`);
}

function deduplicateReconstructionRoots(
  roots: readonly ConfirmedDescendantFileReconstructionRootV1[],
): ConfirmedDescendantFileReconstructionRootV1[] {
  const byPath = new Map<string, ConfirmedDescendantFileReconstructionRootV1>();
  for (const root of [...roots].sort((left, right) =>
    left.path.localeCompare(right.path))) {
    const pathKey = normalizeFolderIdentityPath(root.path);
    if (
      [...byPath.values()].some((candidate) =>
        isSameOrDescendantPath(root.path, candidate.path),
      )
    ) continue;
    byPath.set(pathKey, { ...root });
  }
  return [...byPath.values()];
}

function readConfirmedDescendantFileReconstructionCheckpointV1(
  value: unknown,
): ConfirmedDescendantFileReconstructionCheckpointV1 | null {
  if (!value || typeof value !== "object") return null;
  const candidate =
    value as Partial<ConfirmedDescendantFileReconstructionCheckpointV1>;
  if (
    candidate.version !== 1
    || candidate.kind !== "confirmed-descendant-file-reconstruction"
    || !isCachedSyncScope(candidate.scope)
    || !Number.isSafeInteger(candidate.lifecycleEpoch)
    || Number(candidate.lifecycleEpoch) < 1
    || !Number.isSafeInteger(candidate.sourceCommitSeq)
    || Number(candidate.sourceCommitSeq) < 1
    || typeof candidate.startedAt !== "number"
    || !Number.isFinite(candidate.startedAt)
    || !Array.isArray(candidate.roots)
    || candidate.roots.length === 0
    || candidate.roots.length > 32
  ) return null;
  const roots: ConfirmedDescendantFileReconstructionRootV1[] = [];
  const paths = new Set<string>();
  const remoteIds = new Set<string>();
  for (const raw of candidate.roots) {
    if (!raw || typeof raw !== "object") return null;
    const root =
      raw as Partial<ConfirmedDescendantFileReconstructionRootV1>;
    if (
      !isVaultRelativeMutationPath(root.path)
      || typeof root.remoteId !== "string"
      || root.remoteId.length === 0
      || !Number.isSafeInteger(root.confirmedGeneration)
      || Number(root.confirmedGeneration) < 1
    ) return null;
    const pathKey = normalizeFolderIdentityPath(root.path);
    if (paths.has(pathKey) || remoteIds.has(root.remoteId)) return null;
    paths.add(pathKey);
    remoteIds.add(root.remoteId);
    roots.push({
      path: root.path,
      remoteId: root.remoteId,
      confirmedGeneration: Number(root.confirmedGeneration),
    });
  }
  return {
    version: 1,
    kind: "confirmed-descendant-file-reconstruction",
    scope: { ...candidate.scope },
    lifecycleEpoch: Number(candidate.lifecycleEpoch),
    sourceCommitSeq: Number(candidate.sourceCommitSeq),
    roots: deduplicateReconstructionRoots(roots),
    startedAt: candidate.startedAt,
  };
}

function parseRemoteState(value: unknown): RemoteSyncState | null {
  if (!value || typeof value !== "object") return null;
  const state = value as Partial<RemoteSyncState>;
  if (state.version !== 1) return null;
  if (typeof state.generation !== "number") (state as Record<string, unknown>).generation = 0;
  const rawScope = (state).scope;
  if (rawScope !== undefined && rawScope !== null && !isCachedSyncScope(rawScope)) return null;
  if (state.deltaLink !== null && typeof state.deltaLink !== "string") return null;
  if (!state.entries || typeof state.entries !== "object" || Array.isArray(state.entries)) {
    return null;
  }
  for (const [path, entry] of Object.entries(state.entries)) {
    if (!isRemoteEntry(entry) || entry.path !== path) return null;
  }
  const rawFolders = (state).folders;
  if (rawFolders !== undefined && (
    !rawFolders
    || typeof rawFolders !== "object"
    || Array.isArray(rawFolders)
  )) return null;
  const folders = (rawFolders ?? {});
  for (const [driveId, folder] of Object.entries(folders)) {
    if (!isRemoteFolderEntry(folder) || folder.driveId !== driveId) return null;
  }
  const rawFolderIndexComplete = (
    state
  ).folderIndexComplete;
  if (
    rawFolderIndexComplete !== undefined
    && typeof rawFolderIndexComplete !== "boolean"
  ) return null;
  return {
    version: 1,
    generation: state.generation ?? 0,
    scope: rawScope ?? null,
    deltaLink: state.deltaLink ?? null,
    entries: state.entries,
    folders,
    folderIndexComplete: rawFolderIndexComplete === true,
  };
}

function isLegacyCanonicalPlanIdentityRecord(value: unknown): boolean {
  return isRecord(value) && value.version === 2;
}

function parseCanonicalPlanIdentityV2(
  value: unknown,
): CanonicalPlanIdentityV2 | null {
  // 刀 5b：封存身份升版 3。持久化的旧版本（2）身份在此读为 null——相关审阅
  // 授权经 sameCanonicalPlanIdentityV2 的 ===3 门整体失效（一次性重审）。
  if (
    !isRecord(value)
    || value.version !== 3
    || !Number.isSafeInteger(value.sourceCommitSeq)
    || Number(value.sourceCommitSeq) < 0
    || typeof value.digest !== "string"
    || value.digest.length === 0
    || !isCachedSyncScope(value.scope)
  ) return null;
  return {
    version: 3,
    sourceCommitSeq: Number(value.sourceCommitSeq),
    digest: value.digest,
    scope: { ...value.scope },
  };
}

/**
 * 设备缓存／恢复账本里的历史 scope 判据。
 *
 * public 1.1.3 升级、mutation ledger 与 bootstrap fallback 路径会保留
 * `accountId` 为空串的历史 scope；它们不是 envelope/authority 身份，不能用
 * 中央严格 `isSyncScope`（要求四元非空）判 corrupt。这里刻意保留原宽松
 * 语义（四元只要求 string，允许空串），同时补 S0 新字段校验：新字段若存在
 * 仍必须是合法值，非法 providerKind／非 string 字段继续被拒绝。
 */
function isCachedSyncScope(value: unknown): value is SyncScope {
  if (!value || typeof value !== "object") return false;
  const scope = value as Partial<SyncScope>;
  return typeof scope.accountId === "string"
    && typeof scope.driveId === "string"
    && typeof scope.vaultFolderId === "string"
    && typeof scope.filesRootId === "string"
    && (scope.providerKind === undefined
      || scope.providerKind === "onedrive"
      || scope.providerKind === "s3"
      || scope.providerKind === "webdav")
    && optionalCachedScopeString(scope.endpointId)
    && optionalCachedScopeString(scope.containerId)
    && optionalCachedScopeString(scope.rootPath)
    && optionalCachedScopeString(scope.credentialBindingId);
}

function optionalCachedScopeString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function parseMutationLedger(value: unknown): MutationLedgerEntryV1[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(isMutationLedgerEntry)) return [];
  const operationIds = new Set<string>();
  for (const entry of value) {
    if (operationIds.has(entry.intent.operationId)) return [];
    operationIds.add(entry.intent.operationId);
  }
  return value;
}

function findUniqueMutationLedgerRecordIndex(
  records: readonly Readonly<MutationLedgerEntryV1>[],
  operationId: string,
): number {
  let found = -1;
  for (const [index, record] of records.entries()) {
    if (record.intent.operationId !== operationId) continue;
    if (found >= 0) {
      throw new Error(`Duplicate mutation operation: ${operationId}`);
    }
    found = index;
  }
  return found;
}

function requiresOrdinaryFileRecoverySemanticGate(
  record: Readonly<MutationLedgerEntryV1>,
): boolean {
  return record.intent.version === 1
    && record.intent.stateEffect === undefined
    && record.manualResolution === undefined;
}

function isMalformedMutationLedger(
  raw: unknown,
  parsed: readonly MutationLedgerEntryV1[],
): boolean {
  return raw !== undefined
    && (!Array.isArray(raw) || parsed.length !== raw.length);
}

function sameMutationLedger(
  left: readonly MutationLedgerEntryV1[],
  right: readonly MutationLedgerEntryV1[],
): boolean {
  return left.length === right.length
    && JSON.stringify(left) === JSON.stringify(right);
}

function mutationLedgersDisagree(
  publicLedger: readonly MutationLedgerEntryV1[],
  activeLedger: readonly MutationLedgerEntryV1[],
): boolean {
  return publicLedger.length > 0
    && activeLedger.length > 0
    && !sameMutationLedger(publicLedger, activeLedger);
}

function selectActiveMutationLedger(
  publicLedger: MutationLedgerEntryV1[],
  activeLedger: MutationLedgerEntryV1[],
): MutationLedgerEntryV1[] {
  return activeLedger.length === 0 && publicLedger.length > 0
    ? publicLedger
    : activeLedger;
}

function parseManualMutationResolutionAudit(
  value: unknown,
): ManualMutationResolutionAuditV1[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(isManualMutationResolutionAudit)) {
    return [];
  }
  return value.slice(-20);
}

function parseMutationRecoveryQuarantine(
  value: unknown,
): MutationRecoveryQuarantineEntryV2[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value)
    || !value.every(isMutationRecoveryQuarantineEntryV2)
  ) return [];
  const operationIds = new Set<string>();
  for (const entry of value) {
    if (operationIds.has(entry.operationId)) return [];
    operationIds.add(entry.operationId);
  }
  return value;
}

function isMutationRecoveryQuarantineEntryV2(
  value: unknown,
): value is MutationRecoveryQuarantineEntryV2 {
  if (!isRecord(value) || !isRecord(value.evidence)) return false;
  const record = value.record;
  return value.version === 2
    && value.kind === "mutation-recovery-quarantine"
    && typeof value.operationId === "string"
    && value.operationId.length > 0
    && value.reason === "receipted-upload-version-unreachable"
    && typeof value.quarantinedAt === "number"
    && Number.isFinite(value.quarantinedAt)
    && isCachedSyncScope(value.scope)
    && Number.isSafeInteger(value.sourceCommitSeq)
    && Number(value.sourceCommitSeq) >= 1
    && typeof value.remoteId === "string"
    && value.remoteId.length > 0
    && value.evidence.localMissing === true
    && value.evidence.completeRemoteIndex === true
    && value.evidence.remotePathMissing === true
    && value.evidence.remoteIdMissing === true
    && value.evidence.graphItemMissing === true
    && isMutationLedgerEntry(record)
    && record.intent.operationId === value.operationId
    && record.intent.action === "upload"
    && record.receipt !== null
    && sameSyncScope(record.intent.scope, value.scope)
    && record.receipt.checkpoint.remoteUpserts.some(
      (entry) =>
        entry.path === record.intent.path
        && entry.driveId === value.remoteId,
    );
}

function isMutationLedgerEntry(value: unknown): value is MutationLedgerEntryV1 {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<MutationLedgerEntryV1>;
  if (isCommunityPluginBundleSettlementEntry(value)) return true;
  return isMutationIntent(entry.intent)
    && (entry.receipt === null || isMutationReceipt(entry.receipt, entry.intent.operationId))
    && (entry.manualResolution === undefined
      || isManualMutationResolution(entry.manualResolution, entry.intent, entry.receipt)
      || isFileConsolidationSettlementV2(
        entry.manualResolution,
        entry.intent,
        entry.receipt,
      )
      || isOccupiedTargetMoveSettlementV2(
        entry.manualResolution,
        entry.intent,
        entry.receipt,
      ));
}

/**
 * Ordered two-step settlement for a content-diverged move record
 * (2026-10-31). Step 1 creates the winning content at the kept copy's actual
 * path; step 2 retires the losing copy at its actual path. Both intents must
 * reference the record's two paths (either orientation: `renameRemote` has the
 * local copy at `path`, `moveLocal` has it at `sourcePath`), and their
 * operation ids must be distinct from the outer record.
 */
function isFileConsolidationSettlementV2(
  value: unknown,
  sourceIntent?: MutationIntent,
  sourceReceipt?: MutationReceiptV1 | null,
): value is FileConsolidationSettlementV2 {
  if (!isRecord(value) || !sourceIntent) return false;
  if (
    value.version !== 2
    || value.kind !== "file-consolidation"
    || (value.choice !== "keep-local" && value.choice !== "keep-remote")
    || typeof value.factsDigest !== "string"
    || !/^[0-9a-f]{64}$/i.test(value.factsDigest)
    || typeof value.selectedAt !== "number"
    || !Number.isFinite(value.selectedAt)
    || value.externalMutation !== true
    || !Array.isArray(value.steps)
    || value.steps.length !== 2
  ) return false;
  if (
    sourceIntent.version !== 1
    || (sourceIntent.action !== "renameRemote"
      && sourceIntent.action !== "moveLocal")
    || typeof sourceIntent.sourcePath !== "string"
    || sourceIntent.sourcePath === sourceIntent.path
    || (sourceReceipt !== null && sourceReceipt !== undefined)
  ) return false;
  const first: unknown = value.steps[0];
  const second: unknown = value.steps[1];
  if (!isRecord(first) || !isRecord(second)) return false;
  const firstIntent: unknown = first.intent;
  const secondIntent: unknown = second.intent;
  if (
    !isMutationIntent(firstIntent, true)
    || !isMutationIntent(secondIntent, true)
    || firstIntent.version !== 1
    || secondIntent.version !== 1
  ) return false;
  const stepOne = firstIntent;
  const stepTwo = secondIntent;
  if (
    !sameSyncScope(stepOne.scope, sourceIntent.scope)
    || !sameSyncScope(stepTwo.scope, sourceIntent.scope)
    || stepOne.sourcePath !== undefined
    || stepTwo.sourcePath !== undefined
  ) return false;
  if (
    (first.receipt !== null && !isMutationReceipt(first.receipt, stepOne.operationId))
    || (second.receipt !== null && !isMutationReceipt(second.receipt, stepTwo.operationId))
  ) return false;
  const operationIds = [
    sourceIntent.operationId,
    stepOne.operationId,
    stepTwo.operationId,
  ];
  if (new Set(operationIds).size !== operationIds.length) return false;
  const sourcePath = sourceIntent.sourcePath;
  const targetPath = sourceIntent.path;
  // The steps carry the actually kept / retired paths. They must be exactly
  // the record's two paths, in the orientation the current facts produced
  // (2026-12-21 review, P1 executor-a: a content-diverged moveLocal record
  // keeps the local copy at sourcePath and the remote copy at path).
  const winnerPath = stepOne.path;
  const loserPath = stepTwo.path;
  const stepPaths = new Set([winnerPath, loserPath]);
  if (
    winnerPath === loserPath
    || stepPaths.size !== 2
    || !stepPaths.has(sourcePath)
    || !stepPaths.has(targetPath)
  ) return false;
  if (value.choice === "keep-local") {
    // Upload the local copy at its own path, then delete the remote copy at
    // the other path.
    return stepOne.action === "upload"
      && stepOne.expectedLocal.exists
      && !stepOne.expectedRemote.exists
      && stepTwo.action === "deleteRemote"
      && !stepTwo.expectedLocal.exists
      && stepTwo.expectedRemote.exists;
  }
  // Download the remote copy to its own path, then delete the local copy at
  // the other path.
  return stepOne.action === "download"
    && !stepOne.expectedLocal.exists
    && stepOne.expectedRemote.exists
    && stepTwo.action === "deleteLocal"
    && stepTwo.expectedLocal.exists
      && !stepTwo.expectedRemote.exists;
}

/**
 * Automatic occupied-target move settlement: the outer intent is a
 * non-executable coordinator carrying both endpoints (so recovery protects
 * both paths), while the two ordered steps are the ordinary target upload and
 * source delete. Only the combined checkpoint may advance the shared state.
 */
function isOccupiedTargetMoveSettlementV2(
  value: unknown,
  sourceIntent?: MutationIntent,
  sourceReceipt?: MutationReceiptV1 | null,
): value is OccupiedTargetMoveSettlementV2 {
  if (!isRecord(value) || !sourceIntent) return false;
  if (
    value.version !== 2
    || value.kind !== "occupied-target-move"
    || !isCachedSyncScope(value.scope)
    || !Number.isSafeInteger(value.planRevision)
    || typeof value.sourcePath !== "string"
    || typeof value.targetPath !== "string"
    || !isVaultRelativeMutationPath(value.sourcePath)
    || !isVaultRelativeMutationPath(value.targetPath)
    || value.sourcePath === value.targetPath
    || !Array.isArray(value.steps)
    || value.steps.length !== 2
  ) return false;
  if (
    sourceIntent.version !== 1
    || sourceIntent.action !== "upload"
    || sourceIntent.stateEffect !== undefined
    || sourceReceipt !== null && sourceReceipt !== undefined
    || !sameSyncScope(sourceIntent.scope, value.scope)
    || sourceIntent.planRevision !== value.planRevision
    || sourceIntent.path !== value.targetPath
    || sourceIntent.sourcePath !== value.sourcePath
    || !sourceIntent.expectedLocal.exists
    || !sourceIntent.expectedRemote.exists
  ) return false;
  const canonical = value.canonicalIdentity;
  if (
    !isRecord(canonical)
    || canonical.version !== 3
    || !isCachedSyncScope(canonical.scope)
    || !sameSyncScope(canonical.scope, value.scope)
    || !Number.isSafeInteger(canonical.sourceCommitSeq)
    || Number(canonical.sourceCommitSeq) < 1
    || typeof canonical.digest !== "string"
    || canonical.digest.length === 0
  ) return false;
  const first: unknown = value.steps[0];
  const second: unknown = value.steps[1];
  if (!isRecord(first) || !isRecord(second)) return false;
  if (
    !isMutationIntent(first.intent, true)
    || !isMutationIntent(second.intent, true)
    || first.intent.version !== 1
    || second.intent.version !== 1
  ) return false;
  const upload = first.intent;
  const remove = second.intent;
  if (
    upload.action !== "upload"
    || remove.action !== "deleteRemote"
    || upload.stateEffect !== undefined
    || remove.stateEffect !== undefined
    || upload.sourcePath !== undefined
    || remove.sourcePath !== undefined
    || upload.path !== value.targetPath
    || remove.path !== value.sourcePath
    || !sameSyncScope(upload.scope, value.scope)
    || !sameSyncScope(remove.scope, value.scope)
    || upload.planRevision !== value.planRevision
    || remove.planRevision !== value.planRevision
    || !upload.expectedLocal.exists
    || !upload.expectedRemote.exists
    || remove.expectedLocal.exists
    || !remove.expectedRemote.exists
    || JSON.stringify(upload.expectedLocal)
      !== JSON.stringify(sourceIntent.expectedLocal)
    || JSON.stringify(upload.expectedRemote)
      !== JSON.stringify(sourceIntent.expectedRemote)
  ) return false;
  if (
    (first.receipt !== null && !isMutationReceipt(first.receipt, upload.operationId))
    || (second.receipt !== null && !isMutationReceipt(second.receipt, remove.operationId))
  ) return false;
  const operationIds = [
    sourceIntent.operationId,
    upload.operationId,
    remove.operationId,
  ];
  return new Set(operationIds).size === operationIds.length;
}

function isOccupiedTargetMoveSettlementEntry(
  value: unknown,
): value is MutationLedgerEntryV1 & {
  intent: MutationIntentV1;
  receipt: null;
  manualResolution: OccupiedTargetMoveSettlementV2;
} {
  if (!isRecord(value) || value.receipt !== null) return false;
  const intent = value.intent;
  return isMutationIntent(intent)
    && isOccupiedTargetMoveSettlementV2(
      value.manualResolution,
      intent,
      null,
    );
}

function isCommunityPluginBundleSettlementEntry(
  value: unknown,
): value is MutationLedgerEntryV1 & {
  intent: MutationIntentV1;
  receipt: null;
  manualResolution: CommunityPluginBundleSettlementV2;
} {
  if (!isRecord(value)) return false;
  const intent = value.intent;
  const settlement = value.manualResolution;
  const predecessorOperationIds = isRecord(settlement)
    ? settlement.predecessorOperationIds
    : undefined;
  const conflictDecisions = isRecord(settlement)
    ? settlement.conflictDecisions
    : undefined;
  const members = isRecord(settlement) ? settlement.members : undefined;
  if (
    value.receipt !== null
    || !isRecord(intent)
    || !isRecord(settlement)
    || settlement.version !== 2
    || settlement.kind !== "community-plugin-bundle-settlement"
    || (settlement.choice !== "keep-local" && settlement.choice !== "keep-remote")
    || settlement.externalMutation !== true
    || settlement.receipt !== null
    || typeof settlement.factsDigest !== "string"
    || !/^[0-9a-f]{64}$/i.test(settlement.factsDigest)
    || typeof settlement.selectedAt !== "number"
    || !Number.isFinite(settlement.selectedAt)
    || typeof settlement.pluginId !== "string"
    || settlement.pluginId.length === 0
    || settlement.pluginId === "easy-sync"
    || settlement.pluginId.includes("/")
    || settlement.pluginId.includes("\\")
    || typeof settlement.pluginRoot !== "string"
    || !isVaultRelativeMutationPath(settlement.pluginRoot)
    || !settlement.pluginRoot.endsWith(`/plugins/${settlement.pluginId}`)
    || JSON.stringify(settlement.intent) !== JSON.stringify(intent)
    || !isMutationIntent(intent, true)
    || intent.version !== 1
    || intent.action !== (settlement.choice === "keep-local" ? "upload" : "download")
    || intent.stateEffect !== "settlement-only"
    || intent.path !== settlement.pluginRoot
    || intent.sourcePath !== undefined
    || intent.target !== undefined
    || intent.expectedLocal.exists
    || intent.expectedRemote.exists
    || !Array.isArray(predecessorOperationIds)
    || !Array.isArray(conflictDecisions)
    || !Array.isArray(members)
  ) return false;
  const predecessors = predecessorOperationIds as string[];
  if (
    new Set(predecessors).size !== predecessors.length
    || predecessors.some((operationId) =>
      typeof operationId !== "string" || operationId.length === 0)
    || [...predecessors].sort((left, right) => left.localeCompare(right))
      .some((operationId, index) => operationId !== predecessors[index])
  ) return false;
  const allowedPaths = new Set([
    `${settlement.pluginRoot}/main.js`,
    `${settlement.pluginRoot}/manifest.json`,
    `${settlement.pluginRoot}/styles.css`,
  ]);
  const memberPaths = new Set<string>();
  const memberOperationIds = new Set<string>([intent.operationId]);
  const memberIntents: MutationIntent[] = [];
  const memberRecords = members as Array<Record<string, unknown>>;
  for (const member of memberRecords) {
    if (!isRecord(member) || !isMutationIntent(member.intent, true)) return false;
    const memberIntent = member.intent;
    memberIntents.push(memberIntent);
    if (
      memberIntent.version !== 1
      || memberIntent.stateEffect !== "bundle-settlement"
      || memberIntent.sourcePath !== undefined
      || !sameSyncScope(memberIntent.scope, intent.scope)
      || memberIntent.planRevision !== intent.planRevision
      || !allowedPaths.has(memberIntent.path)
      || memberPaths.has(memberIntent.path)
      || memberOperationIds.has(memberIntent.operationId)
      || (member.receipt !== null
        && !isMutationReceipt(member.receipt, memberIntent.operationId))
    ) return false;
    const validAction = settlement.choice === "keep-local"
      ? memberIntent.expectedLocal.exists
        ? memberIntent.action === "upload"
          && memberIntent.target === undefined
        : memberIntent.action === "deleteRemote"
          && memberIntent.expectedRemote.exists
          && memberIntent.target === undefined
      : memberIntent.expectedRemote.exists
        ? memberIntent.action === "download"
          && typeof memberIntent.expectedRemote.sha256Hash === "string"
          && memberIntent.target === undefined
        : memberIntent.action === "deleteLocal"
          && memberIntent.expectedLocal.exists
          && memberIntent.target === undefined;
    if (!validAction) return false;
    memberPaths.add(memberIntent.path);
    memberOperationIds.add(memberIntent.operationId);
  }
  if (
    !memberPaths.has(`${settlement.pluginRoot}/main.js`)
    || !memberPaths.has(`${settlement.pluginRoot}/manifest.json`)
    || [...memberPaths].sort((left, right) => left.localeCompare(right))
      .some((path, index) => path !== memberIntents[index]?.path)
  ) return false;
  const conflictPaths = new Set<string>();
  const conflictRecords = conflictDecisions as Array<Record<string, unknown>>;
  for (const conflict of conflictRecords) {
    // Check the element shape before reading any field: a persisted `null`
    // (or primitive) must degrade to a rejected ledger, not a TypeError.
    if (!isRecord(conflict)) return false;
    const decisionToken: unknown = conflict.decisionToken;
    if (
      typeof conflict.path !== "string"
      || !memberPaths.has(conflict.path)
      || conflictPaths.has(conflict.path)
      || !isSyncDecisionToken(decisionToken)
      || !sameSyncScope(decisionToken.scope, intent.scope)
    ) return false;
    const memberIntentMatchesPath = memberIntents.find(
      (candidateIntent) => candidateIntent.path === conflict.path,
    )!;
    const localMatches = JSON.stringify(decisionToken.local)
      === JSON.stringify(memberIntentMatchesPath.expectedLocal);
    const remoteToken = decisionToken.remote as {
      exists?: unknown;
      driveId?: unknown;
      eTag?: unknown;
    };
    const remoteMatches = memberIntentMatchesPath.expectedRemote.exists
      ? remoteToken.exists === true
        && remoteToken.driveId
          === memberIntentMatchesPath.expectedRemote.driveId
        && remoteToken.eTag
          === memberIntentMatchesPath.expectedRemote.eTag
      : remoteToken.exists === false;
    if (!localMatches || !remoteMatches) return false;
    conflictPaths.add(conflict.path);
  }
  return [...conflictPaths].sort((left, right) => left.localeCompare(right))
    .every((path, index) =>
      path === conflictRecords[index]?.path);
}

function isSyncDecisionToken(value: unknown): value is SyncDecisionToken {
  if (!isRecord(value) || !isRecord(value.local) || !isRecord(value.remote)) {
    return false;
  }
  const local = value.local;
  const remote = value.remote;
  return value.version === 1
    && typeof value.vaultName === "string"
    && typeof value.accountId === "string"
    && isCachedSyncScope(value.scope)
    && (value.ancestorHash === null || typeof value.ancestorHash === "string")
    && (local.exists === false || (
      local.exists === true
      && typeof local.hash === "string"
      && typeof local.size === "number"
      && Number.isFinite(local.size)
    ))
    && (remote.exists === false || (
      remote.exists === true
      && typeof remote.driveId === "string"
      && remote.driveId.length > 0
      && typeof remote.eTag === "string"
      && remote.eTag.length > 0
    ));
}

function isManualMutationResolution(
  value: unknown,
  sourceIntent?: MutationIntent,
  sourceReceipt?: MutationReceiptV1 | null,
): value is ManualMutationResolutionV1 {
  if (!isRecord(value)) return false;
  if (
    value.version !== 1
    || (value.choice !== "keep-local" && value.choice !== "keep-remote")
    || typeof value.factsDigest !== "string"
    || !/^[0-9a-f]{64}$/i.test(value.factsDigest)
    || typeof value.selectedAt !== "number"
    || !Number.isFinite(value.selectedAt)
    || typeof value.externalMutation !== "boolean"
    || !isMutationIntent(value.intent, true)
    || value.intent.version !== 1
    || (value.intent.stateEffect !== undefined
      && value.intent.stateEffect !== "settlement-only")
    || !(value.intent.action === "upload"
      || value.intent.action === "download"
      || value.intent.action === "deleteRemote"
      || value.intent.action === "renameRemote"
      || value.intent.action === "moveLocal"
      || value.intent.action === "deleteLocal")
  ) return false;
  if (
    value.receipt !== null
    && !isMutationReceipt(value.receipt, value.intent.operationId)
  ) return false;
  if (
    value.recoveryEvidence !== undefined
    && !isReceiptedRenameAnchorCollisionEvidence(value.recoveryEvidence)
  ) return false;
  if (!value.externalMutation && value.receipt === null) return false;
  const hasSourcePath = typeof value.intent.sourcePath === "string";
  const settlementOnly = value.intent.stateEffect === "settlement-only";
  const isCollisionRecovery = Boolean(
    value.recoveryEvidence
    && value.externalMutation
    && value.choice === "keep-local"
    && hasSourcePath
    && value.intent.action === "upload"
    && value.intent.expectedLocal.exists
    && !value.intent.expectedRemote.exists,
  );
  const semanticActionMatches = !value.externalMutation
    ? (
        (value.intent.action === "upload"
          && value.intent.expectedLocal.exists
          && value.intent.expectedRemote.exists
          && (!hasSourcePath || value.intent.sourcePath !== value.intent.path))
        || (value.intent.action === "deleteLocal"
          && !hasSourcePath
          && !value.intent.expectedLocal.exists
          && !value.intent.expectedRemote.exists)
      )
    : hasSourcePath
      ? isCollisionRecovery || (
        value.recoveryEvidence === undefined
          && (
            (value.intent.expectedLocal.exists
              && value.intent.expectedRemote.exists
              && (
                (value.choice === "keep-local" && value.intent.action === "renameRemote")
                || (value.choice === "keep-remote" && value.intent.action === "moveLocal")
              ))
            // One surviving copy (2026-10-31): the other side is empty at
            // both record paths, so the settlement is the plain operation on
            // the surviving copy's path.
            || (!value.intent.expectedLocal.exists
              && value.intent.expectedRemote.exists
              && (
                (value.choice === "keep-remote" && value.intent.action === "download")
                || (value.choice === "keep-local" && value.intent.action === "deleteRemote")
              ))
            || (value.intent.expectedLocal.exists
              && !value.intent.expectedRemote.exists
              && (
                (value.choice === "keep-local" && value.intent.action === "upload")
                || (value.choice === "keep-remote" && value.intent.action === "deleteLocal")
              ))
          )
      )
      : value.choice === "keep-local"
        ? value.intent.expectedLocal.exists
          ? value.intent.action === "upload"
          : value.intent.expectedRemote.exists
            && value.intent.action === "deleteRemote"
        : value.intent.expectedRemote.exists
          ? value.intent.action === "download"
          : value.intent.expectedLocal.exists
            && value.intent.action === "deleteLocal";
  if (!semanticActionMatches) return false;
  if (value.recoveryEvidence !== undefined && !isCollisionRecovery) return false;
  if (settlementOnly && (
    !sourceIntent
    || sourceIntent.version !== 1
    || sourceIntent.action !== "download"
    || sourceIntent.sourcePath !== undefined
    || sourceIntent.stateEffect !== undefined
    || !sourceIntent.expectedRemote.exists
  )) return false;
  if (!sourceIntent) return true;
  if (
    sourceIntent.version !== 1
    || sourceIntent.operationId === value.intent.operationId
    || !sameSyncScope(sourceIntent.scope, value.intent.scope)
  ) return false;
  const sourcePaths = [...new Set([
    sourceIntent.path,
    sourceIntent.sourcePath,
  ].filter((path): path is string => Boolean(path)))].sort();
  const resolutionPaths = [...new Set([
    value.intent.path,
    value.intent.sourcePath,
  ].filter((path): path is string => Boolean(path)))].sort();
  // A one-surviving-copy settlement touches only the surviving copy's path;
  // the other record path is empty on both sides (2026-10-31). The digest
  // and the executor's live recheck still bind the choice to the reviewed
  // facts, so a subset is allowed — but never a path outside the record.
  const resolutionCoversOnlyRecordPaths = resolutionPaths.length > 0
    && resolutionPaths.every((path) => sourcePaths.includes(path));
  if (!resolutionCoversOnlyRecordPaths) return false;
  if (!isCollisionRecovery) return true;
  if (
    sourceIntent.action !== "renameRemote"
    || !sourceIntent.sourcePath
    || !sourceIntent.expectedLocal.exists
    || !sourceIntent.expectedRemote.exists
    || !sourceReceipt
  ) return false;
  const checkpoint = sourceReceipt.checkpoint;
  return sourceReceipt.operationId === sourceIntent.operationId
    && checkpoint.baseUpserts.length === 1
    && checkpoint.baseUpserts[0]?.path === sourceIntent.path
    && checkpoint.baseRemovals.length === 1
    && checkpoint.baseRemovals[0] === sourceIntent.sourcePath
    && checkpoint.remoteUpserts.length === 1
    && checkpoint.remoteUpserts[0]?.path === sourceIntent.path
    && checkpoint.remoteUpserts[0]?.driveId === sourceIntent.expectedRemote.driveId
    && checkpoint.remoteDeletes.length === 1
    && checkpoint.remoteDeletes[0] === sourceIntent.sourcePath;
}

function isReceiptedRenameAnchorCollisionEvidence(
  value: unknown,
): value is ReceiptedRenameAnchorCollisionEvidenceV1 {
  if (!isRecord(value)) return false;
  const staleRemoteIds = value.staleRemoteIds as string[];
  return value.kind === "receipted-rename-target-anchor-collision"
    && Number.isSafeInteger(value.lifecycleEpoch)
    && (value.lifecycleEpoch as number) >= 0
    && Number.isSafeInteger(value.sourceCommitSeq)
    && (value.sourceCommitSeq as number) >= 1
    && typeof value.sourceAnchorId === "string"
    && value.sourceAnchorId.length > 0
    && typeof value.targetAnchorId === "string"
    && value.targetAnchorId.length > 0
    && value.sourceAnchorId !== value.targetAnchorId
    && Array.isArray(staleRemoteIds)
    && staleRemoteIds.length > 0
    && staleRemoteIds.every((remoteId) =>
      typeof remoteId === "string" && remoteId.length > 0)
    && new Set(staleRemoteIds).size === staleRemoteIds.length
    && [...staleRemoteIds].sort().every(
      (remoteId, index) => remoteId === staleRemoteIds[index],
    );
}

function isManualMutationResolutionAudit(
  value: unknown,
): value is ManualMutationResolutionAuditV1 {
  if (!isRecord(value)) return false;
  return value.version === 1
    && typeof value.sourceOperationId === "string"
    && value.sourceOperationId.length > 0
    && typeof value.resolutionOperationId === "string"
    && value.resolutionOperationId.length > 0
    && isVaultRelativeMutationPath(value.path)
    && (value.choice === "keep-local" || value.choice === "keep-remote")
    && (value.action === "upload"
      || value.action === "download"
      || value.action === "deleteRemote"
      || value.action === "renameRemote"
      || value.action === "moveLocal"
      || value.action === "deleteLocal")
    && typeof value.externalMutation === "boolean"
    && typeof value.selectedAt === "number"
    && Number.isFinite(value.selectedAt)
    && typeof value.completedAt === "number"
    && Number.isFinite(value.completedAt);
}

function isMutationIntent(
  value: unknown,
  allowSettlementOnly = false,
): value is MutationIntent {
  if (!value || typeof value !== "object") return false;
  const intent = value as Partial<MutationIntent>;
  if (
    intent.version === 2
    && (intent.action === "createLocalFolder"
      || intent.action === "createRemoteFolder"
      || intent.action === "moveLocalFolder"
      || intent.action === "moveRemoteFolder"
      || intent.action === "deleteLocalFolder"
      || intent.action === "deleteRemoteFolder")
  ) {
    const folderIntent = value as Partial<Extract<MutationIntent, { version: 2 }>>;
    const isMove = folderIntent.action === "moveLocalFolder"
      || folderIntent.action === "moveRemoteFolder";
    const needsIdentity = folderIntent.action !== "createRemoteFolder";
    return typeof folderIntent.operationId === "string"
      && Number.isSafeInteger(folderIntent.planRevision)
      && isCachedSyncScope(folderIntent.scope)
      && isVaultRelativeMutationPath(folderIntent.path)
      && (!isMove || isVaultRelativeMutationPath(folderIntent.sourcePath))
      && (!needsIdentity || typeof folderIntent.folderId === "string")
      && isFolderLocalExpectation(folderIntent.expectedLocal)
      && (folderIntent.expectedSourceLocal === undefined
        || isFolderLocalExpectation(folderIntent.expectedSourceLocal))
      && isFolderRemoteExpectation(folderIntent.expectedRemote)
      && isFolderParentExpectation(folderIntent.expectedParent)
      && (folderIntent.reviewedSubtreeDelete === undefined
        || (folderIntent.action === "deleteRemoteFolder"
          && isReviewedFolderSubtreeDeleteBinding(
            folderIntent.reviewedSubtreeDelete,
          )))
      && (folderIntent.reviewedLocationMove === undefined
        || ((folderIntent.action === "moveLocalFolder"
          || folderIntent.action === "moveRemoteFolder")
          && folderIntent.reviewedSubtreeDelete === undefined
          && isReviewedFolderLocationMoveBinding(
            folderIntent.reviewedLocationMove,
          )))
      && typeof folderIntent.createdAt === "number";
  }
  const fileIntent = value as Partial<MutationIntentV1>;
  const localOnlyDownload = fileIntent.stateEffect === "local-only";
  const settlementOnly = fileIntent.stateEffect === "settlement-only";
  const bundleSettlement = fileIntent.stateEffect === "bundle-settlement";
  return fileIntent.version === 1
    && typeof fileIntent.operationId === "string"
    && Number.isSafeInteger(fileIntent.planRevision)
    && isCachedSyncScope(fileIntent.scope)
    && (fileIntent.action === "upload"
      || fileIntent.action === "download"
      || fileIntent.action === "deleteRemote"
      || fileIntent.action === "renameRemote"
      || fileIntent.action === "moveLocal"
      || fileIntent.action === "deleteLocal"
      || fileIntent.action === "merge")
    && typeof fileIntent.path === "string"
    && (fileIntent.sourcePath === undefined || typeof fileIntent.sourcePath === "string")
    && (fileIntent.stateEffect === undefined
      || localOnlyDownload
      || (allowSettlementOnly && (settlementOnly || bundleSettlement)))
    && isMutationLocalExpectation(fileIntent.expectedLocal)
    && isMutationRemoteExpectation(fileIntent.expectedRemote)
    && (fileIntent.target === undefined || isMutationVersion(fileIntent.target))
    && ((fileIntent.action !== "renameRemote" && fileIntent.action !== "moveLocal")
      || isVaultRelativeMutationPath(fileIntent.sourcePath))
    && (!localOnlyDownload || (
      fileIntent.action === "download"
      && isVaultRelativeMutationPath(fileIntent.sourcePath)
      && fileIntent.expectedLocal?.exists === false
      && isExistingMutationRemoteExpectation(fileIntent.expectedRemote)
      && isMutationVersion({
        hash: fileIntent.expectedRemote.sha256Hash,
        size: fileIntent.expectedRemote.size,
      })
    ))
    && (!settlementOnly || (
      (fileIntent.action === "upload"
        || fileIntent.action === "download"
        || fileIntent.action === "deleteRemote"
        || fileIntent.action === "deleteLocal")
      && fileIntent.sourcePath === undefined
      && fileIntent.target === undefined
    ))
    && (!bundleSettlement || (
      (fileIntent.action === "upload"
        || fileIntent.action === "download"
        || fileIntent.action === "deleteRemote"
        || fileIntent.action === "deleteLocal")
      && fileIntent.sourcePath === undefined
      && fileIntent.target === undefined
    ))
    && (fileIntent.action !== "merge"
      || (isExistingMutationLocalExpectation(fileIntent.expectedLocal)
        && isExistingMutationRemoteExpectation(fileIntent.expectedRemote)
        && isMutationVersion(fileIntent.target)))
    && typeof fileIntent.createdAt === "number";
}

function isFolderLocalExpectation(value: unknown): boolean {
  return Boolean(value && typeof value === "object"
    && typeof (value as { exists?: unknown }).exists === "boolean");
}

function isFolderRemoteExpectation(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const expected = value as {
    exists?: unknown;
    driveId?: unknown;
    parentId?: unknown;
    eTag?: unknown;
  };
  return expected.exists === false
    || (expected.exists === true
      && typeof expected.driveId === "string"
      && typeof expected.parentId === "string"
      && (expected.eTag === undefined || typeof expected.eTag === "string"));
}

function isFolderParentExpectation(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const expected = value as {
    driveId?: unknown;
    path?: unknown;
    eTag?: unknown;
  };
  return typeof expected.driveId === "string"
    && typeof expected.path === "string"
    && (expected.eTag === undefined || typeof expected.eTag === "string");
}

function isReviewedFolderSubtreeDeleteBinding(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const binding = value as {
    version?: unknown;
    sourceCommitSeq?: unknown;
    sourceLifecycleEpoch?: unknown;
    rootCTag?: unknown;
    memberCount?: unknown;
  };
  return binding.version === 1
    && Number.isSafeInteger(binding.sourceCommitSeq)
    && (binding.sourceCommitSeq as number) >= 0
    && Number.isSafeInteger(binding.sourceLifecycleEpoch)
    && (binding.sourceLifecycleEpoch as number) >= 0
    && (binding.rootCTag === undefined
      || (typeof binding.rootCTag === "string"
        && binding.rootCTag.length > 0
        && binding.rootCTag.length <= 512))
    && Number.isSafeInteger(binding.memberCount)
    && (binding.memberCount as number) > 1;
}

function isReviewedFolderLocationMoveBinding(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const binding = value as {
    version?: unknown;
    sourceCommitSeq?: unknown;
    sourceLifecycleEpoch?: unknown;
    sourceAnchorPath?: unknown;
  };
  return binding.version === 1
    && Number.isSafeInteger(binding.sourceCommitSeq)
    && (binding.sourceCommitSeq as number) >= 0
    && Number.isSafeInteger(binding.sourceLifecycleEpoch)
    && (binding.sourceLifecycleEpoch as number) >= 0
    && isVaultRelativeMutationPath(binding.sourceAnchorPath);
}

function isVaultRelativeMutationPath(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && !value.startsWith("/")
    && !value.endsWith("/")
    && !value.includes("\\")
    && value.split("/").every((segment) =>
      Boolean(segment) && segment !== "." && segment !== "..");
}

function isExistingMutationLocalExpectation(
  value: unknown,
): value is Extract<MutationIntentV1["expectedLocal"], { exists: true }> {
  return Boolean(value && typeof value === "object" && (value as { exists?: unknown }).exists === true);
}

function isExistingMutationRemoteExpectation(
  value: unknown,
): value is Extract<MutationIntentV1["expectedRemote"], { exists: true }> {
  return Boolean(value && typeof value === "object" && (value as { exists?: unknown }).exists === true);
}

function isMutationVersion(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const version = value as { hash?: unknown; size?: unknown };
  return typeof version.hash === "string"
    && /^[0-9a-f]{64}$/i.test(version.hash)
    && Number.isSafeInteger(version.size)
    && (version.size as number) >= 0;
}

function isMutationLocalExpectation(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const expected = value as { exists?: unknown; hash?: unknown; size?: unknown };
  return expected.exists === false
    || (expected.exists === true
      && typeof expected.hash === "string"
      && typeof expected.size === "number");
}

function isMutationRemoteExpectation(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const expected = value as {
    exists?: unknown;
    driveId?: unknown;
    eTag?: unknown;
    size?: unknown;
    sha256Hash?: unknown;
  };
  return expected.exists === false
    || (expected.exists === true
      && typeof expected.driveId === "string"
      && typeof expected.eTag === "string"
      && typeof expected.size === "number"
      && (expected.sha256Hash === undefined || typeof expected.sha256Hash === "string"));
}

function isMutationReceipt(value: unknown, operationId: string): value is MutationReceiptV1 {
  if (!value || typeof value !== "object") return false;
  const receipt = value as Partial<MutationReceiptV1>;
  if (
    receipt.version !== 1
    || receipt.operationId !== operationId
    || typeof receipt.completedAt !== "number"
    || !receipt.checkpoint
    || typeof receipt.checkpoint !== "object"
  ) return false;
  const checkpoint = receipt.checkpoint;
  return Array.isArray(checkpoint.baseUpserts)
    && checkpoint.baseUpserts.every(isBaseEntry)
    && Array.isArray(checkpoint.baseRemovals)
    && checkpoint.baseRemovals.every((path) => typeof path === "string")
    && Array.isArray(checkpoint.remoteUpserts)
    && checkpoint.remoteUpserts.every(isRemoteEntry)
    && Array.isArray(checkpoint.remoteDeletes)
    && checkpoint.remoteDeletes.every((path) => typeof path === "string")
    && Array.isArray(checkpoint.pendingConflictRemovals)
    && checkpoint.pendingConflictRemovals.every((path) => typeof path === "string")
    && Array.isArray(checkpoint.pendingDeleteRemovals)
    && checkpoint.pendingDeleteRemovals.every((path) => typeof path === "string")
    && (checkpoint.folderUpserts === undefined
      || (Array.isArray(checkpoint.folderUpserts)
        && checkpoint.folderUpserts.every(isRemoteFolderEntry)))
    && (checkpoint.folderDeletes === undefined
      || (Array.isArray(checkpoint.folderDeletes)
        && checkpoint.folderDeletes.every((entry) =>
          Boolean(entry && typeof entry === "object")
          && isVaultRelativeMutationPath((entry as { path?: unknown }).path)
          && typeof (entry as { driveId?: unknown }).driveId === "string")))
    && (checkpoint.folderMoveHintRemovals === undefined
      || (Array.isArray(checkpoint.folderMoveHintRemovals)
        && checkpoint.folderMoveHintRemovals.every(
          (driveId) => typeof driveId === "string",
        )))
    && (checkpoint.fileMoveHintRemovals === undefined
      || (Array.isArray(checkpoint.fileMoveHintRemovals)
        && checkpoint.fileMoveHintRemovals.every(
          (driveId) => typeof driveId === "string",
        )))
    && (checkpoint.contentAlignedFromRemote === undefined
      || typeof checkpoint.contentAlignedFromRemote === "boolean");
}

function isBaseEntry(value: unknown): value is BaseFileEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<BaseFileEntry>;
  return typeof entry.path === "string"
    && typeof entry.hash === "string"
    && typeof entry.size === "number"
    && typeof entry.eTag === "string";
}

function isRemoteEntry(value: unknown): value is RemoteFileEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<RemoteFileEntry>;
  return typeof entry.path === "string"
    && typeof entry.driveId === "string"
    && (entry.parentId === undefined || typeof entry.parentId === "string")
    && typeof entry.size === "number"
    && typeof entry.mtime === "number"
    && typeof entry.eTag === "string"
    && typeof entry.cTag === "string"
    && (entry.sha256Hash === undefined || typeof entry.sha256Hash === "string")
    && (entry.quickXorHash === undefined || typeof entry.quickXorHash === "string");
}

function assertRemoteUpsertsHaveParentIdentity(entries: RemoteFileEntry[]): void {
  const incomplete = entries.find((entry) => !entry.parentId);
  if (incomplete) {
    throw new Error(`Remote cache upsert is missing parent identity: ${incomplete.path}`);
  }
}

function isRemoteFolderEntry(value: unknown): value is RemoteFolderEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<RemoteFolderEntry>;
  return typeof entry.path === "string"
    && typeof entry.driveId === "string"
    && typeof entry.parentId === "string"
    && typeof entry.name === "string"
    && (entry.eTag === undefined || typeof entry.eTag === "string")
    && (entry.cTag === undefined || typeof entry.cTag === "string");
}

function readSyncScopeExpansionMarkerV1(
  value: unknown,
): SyncScopeExpansionMarkerV1 | null {
  if (
    !isRecord(value)
    || value.version !== 1
    || value.kind !== "sync-scope-expansion"
    || !Number.isSafeInteger(value.revision)
    || Number(value.revision) < 1
    || typeof value.previousSettingsFingerprint !== "string"
    || typeof value.targetSettingsFingerprint !== "string"
    || value.targetSettingsFingerprint.length === 0
    || !isRecord(value.source)
    || !isCachedSyncScope(value.source.scope)
    || !Number.isSafeInteger(value.source.commitSeq)
    || Number(value.source.commitSeq) < 1
    || !Number.isSafeInteger(value.source.lifecycleEpoch)
    || Number(value.source.lifecycleEpoch) < 1
    || typeof value.source.anchorFingerprint !== "string"
    || value.source.anchorFingerprint.length === 0
    || !Array.isArray(value.folders)
    || !value.folders.every(isRemoteFolderEntry)
    || (
      value.requiresCompleteRemoteIdentitySnapshot !== undefined
      && typeof value.requiresCompleteRemoteIdentitySnapshot !== "boolean"
    )
    || typeof value.createdAt !== "number"
    || !Number.isFinite(value.createdAt)
  ) return null;
  const folderScopeTransition = value.folderScopeTransition === undefined
    ? undefined
    : isRecord(value.folderScopeTransition)
      ? {
          previous: readFolderSyncScopeSnapshotV1(
            value.folderScopeTransition.previous,
          ),
          target: readFolderSyncScopeSnapshotV1(
            value.folderScopeTransition.target,
          ),
        }
      : null;
  if (
    folderScopeTransition === null
    || folderScopeTransition?.previous === null
    || folderScopeTransition?.target === null
  ) return null;
  const validatedFolderScopeTransition = folderScopeTransition
    ? {
        previous: folderScopeTransition.previous,
        target: folderScopeTransition.target,
      }
    : undefined;
  const requiresCompleteRemoteIdentitySnapshot =
    value.requiresCompleteRemoteIdentitySnapshot === true;
  if (
    value.folders.length === 0
    && !requiresCompleteRemoteIdentitySnapshot
  ) return null;
  const folders = value.folders.map((folder) => ({ ...folder }));
  if (
    new Set(folders.map((folder) => folder.path)).size !== folders.length
    || new Set(folders.map((folder) => folder.driveId)).size !== folders.length
  ) return null;
  return {
    version: 1,
    kind: "sync-scope-expansion",
    revision: Number(value.revision),
    previousSettingsFingerprint: value.previousSettingsFingerprint,
    targetSettingsFingerprint: value.targetSettingsFingerprint,
    source: {
      scope: { ...value.source.scope },
      commitSeq: Number(value.source.commitSeq),
      lifecycleEpoch: Number(value.source.lifecycleEpoch),
      anchorFingerprint: value.source.anchorFingerprint,
    },
    folders: folders.sort(compareRemoteFolderPath),
    ...(validatedFolderScopeTransition
      ? {
          folderScopeTransition: validatedFolderScopeTransition,
        }
      : {}),
    requiresCompleteRemoteIdentitySnapshot,
    createdAt: value.createdAt,
  };
}

async function syncScopeExpansionAnchorFingerprint(
  envelope: Readonly<SyncStateEnvelopeV2>,
  omitExactRemoteIds: ReadonlySet<string> = new Set(),
): Promise<string> {
  const serialized = JSON.stringify({
    files: Object.values(envelope.anchors.byAnchorId)
      .sort((left, right) => left.anchorId.localeCompare(right.anchorId)),
    folders: Object.values(envelope.folderAnchors?.byAnchorId ?? {})
      .filter((anchor) => !omitExactRemoteIds.has(anchor.remoteId))
      .sort((left, right) => left.anchorId.localeCompare(right.anchorId)),
  });
  return sha256Hex(new TextEncoder().encode(serialized).buffer);
}

function materializeSyncScopeExpansionFolders(
  marker: Readonly<SyncScopeExpansionMarkerV1>,
  envelope: Readonly<SyncStateEnvelopeV2>,
): RemoteFolderEntry[] {
  const transition = marker.folderScopeTransition;
  const foldersByRemoteId = new Map<string, RemoteFolderEntry>();
  for (const folder of marker.folders) {
    if (
      transition
      && !isFolderPathInSyncScopeSnapshot(transition.target, folder.path)
    ) continue;
    foldersByRemoteId.set(folder.driveId, { ...folder });
  }
  if (transition) {
    for (const folder of projectStatePathViewV2(envelope).remoteFolders) {
      if (
        isFolderPathInSyncScopeSnapshot(transition.previous, folder.path)
        || !isFolderPathInSyncScopeSnapshot(transition.target, folder.path)
      ) continue;
      foldersByRemoteId.set(folder.driveId, { ...folder });
    }
  }
  return [...foldersByRemoteId.values()].sort(compareRemoteFolderPath);
}

function materializeSourceBoundScopeExpansionFolders(
  marker: Readonly<SyncScopeExpansionMarkerV1>,
  envelope: Readonly<SyncStateEnvelopeV2>,
  authorizedFolders: readonly Readonly<RemoteFolderEntry>[],
  localFolders: readonly Readonly<LocalFolderEntry>[],
  joinRoots: readonly Readonly<{ path: string; remoteId: string }>[],
): RemoteFolderEntry[] | null {
  if (joinRoots.length === 0) {
    return authorizedFolders.map((folder) => ({ ...folder }));
  }
  const localPaths = new Set(localFolders.map((folder) => folder.path));
  const remoteFolders = projectStatePathViewV2(envelope).remoteFolders;
  const remoteFoldersById = new Map(
    remoteFolders.map((folder) => [folder.driveId, folder]),
  );
  const acceptanceById = new Map(
    authorizedFolders.map((folder) => [folder.driveId, { ...folder }]),
  );
  for (const root of joinRoots) {
    const remoteRoot = remoteFoldersById.get(root.remoteId);
    const rootWasAuthorized = authorizedFolders.some((folder) =>
      folder.driveId === root.remoteId && folder.path === root.path
    );
    if (
      !remoteRoot
      || remoteRoot.path !== root.path
      || !rootWasAuthorized
      || (
        marker.folderScopeTransition
        && !isFolderPathInSyncScopeSnapshot(
          marker.folderScopeTransition.target,
          remoteRoot.path,
        )
      )
    ) return null;
    // A reviewed remote-only plugin join authorizes the bundle download, not
    // a premature local identity for its still-absent root. It does prove the
    // exact ancestor chain used by those bundle members. Accept only parents
    // that are already present locally and remain inside the target scope;
    // the root is anchored later from the committed descendant files.
    if (!localPaths.has(root.path)) acceptanceById.delete(root.remoteId);
    let parentId = remoteRoot.parentId;
    while (parentId !== envelope.scope.filesRootId) {
      const parent = remoteFoldersById.get(parentId);
      if (
        !parent
        || !localPaths.has(parent.path)
        || (
          marker.folderScopeTransition
          && !isFolderPathInSyncScopeSnapshot(
            marker.folderScopeTransition.target,
            parent.path,
          )
        )
      ) return null;
      acceptanceById.set(parent.driveId, { ...parent });
      parentId = parent.parentId;
    }
  }
  return [...acceptanceById.values()].sort(compareRemoteFolderPath);
}

function composeSyncScopeExpansionMarker(input: Readonly<{
  existing: SyncScopeExpansionMarkerV1 | null;
  next: SyncScopeExpansionMarkerV1 | null;
  source: SyncScopeExpansionMarkerV1["source"] | null;
  scopeChange: Readonly<SyncPathSettingsScopeChangeV1>;
  currentRevision: number;
  currentSettingsFingerprint: string;
  nextRevision: number;
}>): SyncScopeExpansionMarkerV1 | null {
  const existing = input.existing;
  if (!existing) return input.next;
  const source = input.source;
  const continuous = Boolean(
    source
    && existing.revision === input.currentRevision
    && existing.targetSettingsFingerprint
      === input.scopeChange.previousSettingsFingerprint
    && input.currentSettingsFingerprint
      === input.scopeChange.previousSettingsFingerprint
    && sameSyncScope(existing.source.scope, source.scope)
    // Device-local participation may advance the V2 envelope between two
    // settings changes without changing any file/folder identity. The anchor
    // fingerprint below is the strict continuity proof; only reject a source
    // that moved backwards or changed that identity set.
    && existing.source.commitSeq <= source.commitSeq
    && existing.source.lifecycleEpoch === source.lifecycleEpoch
    && existing.source.anchorFingerprint === source.anchorFingerprint,
  );
  if (!continuous || !source) return input.next;

  const folderScopeTransition = existing.folderScopeTransition
    && input.scopeChange.folderScopeTransition
    ? {
        previous: structuredClone(existing.folderScopeTransition.previous),
        target: structuredClone(input.scopeChange.folderScopeTransition.target),
      }
    : input.next?.folderScopeTransition
      ? structuredClone(input.next.folderScopeTransition)
      : existing.folderScopeTransition
        ? structuredClone(existing.folderScopeTransition)
        : undefined;
  const includedFolderPaths = input.scopeChange.includedFolderPaths
    ? new Set(input.scopeChange.includedFolderPaths)
    : null;
  const foldersByRemoteId = new Map<string, RemoteFolderEntry>();
  for (const folder of [...existing.folders, ...(input.next?.folders ?? [])]) {
    if (
      folderScopeTransition
        ? !isFolderPathInSyncScopeSnapshot(
            folderScopeTransition.target,
            folder.path,
          )
        : includedFolderPaths && !includedFolderPaths.has(folder.path)
    ) continue;
    foldersByRemoteId.set(folder.driveId, { ...folder });
  }
  const folders = [...foldersByRemoteId.values()].sort(compareRemoteFolderPath);
  const requiresCompleteRemoteIdentitySnapshot =
    existing.requiresCompleteRemoteIdentitySnapshot
    || input.next?.requiresCompleteRemoteIdentitySnapshot === true;
  if (folders.length === 0 && !requiresCompleteRemoteIdentitySnapshot) {
    return null;
  }
  return {
    version: 1,
    kind: "sync-scope-expansion",
    revision: input.nextRevision,
    previousSettingsFingerprint: existing.previousSettingsFingerprint,
    targetSettingsFingerprint: input.scopeChange.targetSettingsFingerprint,
    source,
    folders,
    ...(folderScopeTransition ? { folderScopeTransition } : {}),
    requiresCompleteRemoteIdentitySnapshot,
    createdAt: Math.min(existing.createdAt, input.next?.createdAt ?? Infinity),
  };
}

function compareRemoteFolderPath(
  left: Readonly<RemoteFolderEntry>,
  right: Readonly<RemoteFolderEntry>,
): number {
  const leftDepth = left.path.split("/").length;
  const rightDepth = right.path.split("/").length;
  return leftDepth - rightDepth
    || left.path.localeCompare(right.path)
    || left.driveId.localeCompare(right.driveId);
}

function upsertPlanItems(
  existing: SyncPlanItem[],
  incoming: SyncPlanItem[],
): SyncPlanItem[] {
  const byPath = new Map(existing.map((item) => [item.path, item]));
  for (const item of incoming) {
    byPath.set(item.path, item);
  }
  const next = [...byPath.values()];
  // W2 2026-10-24: round ends re-upsert unresolved rows whose content is
  // byte-identical (decisionToken derives deterministically). Keep the
  // original array reference when nothing actually changed so the commit
  // short-circuit skips the full data.json write.
  return JSON.stringify(next) === JSON.stringify(existing)
    ? existing
    : next;
}

function withoutLocalDeleteDecisionPaths(
  records: readonly LocalDeleteDecisionV1[],
  removed: ReadonlySet<string>,
): { records: LocalDeleteDecisionV1[]; changed: boolean } {
  const next: LocalDeleteDecisionV1[] = [];
  let changed = false;
  for (const record of records) {
    const hashes = parseLocalDeleteDecisionHashes(record.planDigest);
    if (!hashes || hashes.length !== record.paths.length) {
      next.push(record);
      continue;
    }
    const keepPaths: string[] = [];
    const keepHashes: string[] = [];
    for (let index = 0; index < record.paths.length; index++) {
      if (removed.has(record.paths[index])) {
        changed = true;
        continue;
      }
      keepPaths.push(record.paths[index]);
      keepHashes.push(hashes[index]);
    }
    if (keepPaths.length > 0) {
      next.push({
        ...record,
        paths: keepPaths,
        planDigest: serializeLocalDeleteDecisionHashes(keepHashes),
      });
    }
  }
  return { records: next, changed };
}

function clearPlanReviewData(current: PluginData): PluginData {
  return {
    ...current,
    [KEY_PLAN_REVIEW_ACTIVE]: false,
    [KEY_PLAN_REVIEW_COUNTS]: null,
    [KEY_PLAN_REVIEW_ITEMS]: [],
    [KEY_PLAN_REVIEW_DIGEST]: "",
    [KEY_PLAN_REVIEW_SCOPE]: null,
    [KEY_PLAN_REVIEW_CANONICAL_IDENTITY]: null,
  };
}

/** Apply every reviewed path-identity re-claim in order; any rejection voids
 *  the whole batch so a later root never commits alone. */
function applyPathIdentityFolderSpellingReviewsV2(
  envelope: SyncStateEnvelopeV2,
  reviews: readonly PathIdentityFolderSpellingConvergenceV2[],
  confirmedAt: number,
): {
  envelope: SyncStateEnvelopeV2;
  folderAnchors: number;
  fileAnchors: number;
} | null {
  let current = envelope;
  let folderAnchors = 0;
  let fileAnchors = 0;
  for (const review of reviews) {
    const applied = applyPathIdentityFolderSpellingConvergenceV2(
      current,
      review,
      confirmedAt,
    );
    if (applied.status !== "accepted") return null;
    current = applied.envelope;
    folderAnchors += applied.convergedFolderAnchors;
    fileAnchors += applied.convergedFileAnchors;
  }
  return { envelope: current, folderAnchors, fileAnchors };
}

/** Apply every reviewed spelling convergence in order; any rejection voids
 *  the whole batch so a later root never commits alone. */
function applyConvergedFolderSpellingReviewsV2(
  envelope: SyncStateEnvelopeV2,
  reviews: readonly ConvergedFolderAnchorSpellingV2[],
  confirmedAt: number,
): {
  envelope: SyncStateEnvelopeV2;
  folderAnchors: number;
  fileAnchors: number;
} | null {
  let current = envelope;
  let folderAnchors = 0;
  let fileAnchors = 0;
  for (const review of reviews) {
    const applied = applyConvergedFolderAnchorSpellingV2(
      current,
      review,
      confirmedAt,
    );
    if (applied.status !== "accepted") return null;
    current = applied.envelope;
    folderAnchors += applied.convergedFolderAnchors;
    fileAnchors += applied.convergedFileAnchors;
  }
  return { envelope: current, folderAnchors, fileAnchors };
}

function samePendingIssues(left: PendingIssue[], right: PendingIssue[]): boolean {
  return left.length === right.length
    && right.every((issue, index) => {
      const current = left[index];
      return current?.path === issue.path
        && current.actionType === issue.actionType
        && current.issueCode === issue.issueCode
        && current.reason === issue.reason
        && current.updatedAt === issue.updatedAt
        && JSON.stringify(current.vaultRename ?? null) === JSON.stringify(issue.vaultRename ?? null);
    });
}
