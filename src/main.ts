import { structuredCloneImplementation } from "./structured-clone-compat";
import { addIcon, apiVersion, EventRef, getIconIds, Menu, Notice, Plugin, TFile, TFolder, WorkspaceLeaf } from "obsidian";

import { AuthModule, type AuthPluginContext } from "./auth/auth-module";
import {
  AuthError,
  AuthErrorType,
  isAccountCredentialBindingV1,
} from "./auth/types";
import { createAuthBrowserLauncher } from "./auth/auth-browser";
import {
  compatClearInterval,
  compatClearTimeout,
  compatSetInterval,
  compatSetTimeout,
  describeError,
  getConfigDir,
  getEasySyncInstalledManifestFile,
  getEasySyncPaths,
  hostPlatformFacts,
  IntervalHandle,
  isEasySyncSelfSyncFilePath,
  isRecord,
  normalizeVaultPathKey,
  TimeoutHandle,
  type HostPlatformFacts,
} from "./obsidian-compat";
import { OneDriveClient } from "./onedrive/client";
import { DriveQuotaCache, type DriveQuotaSnapshot } from "./onedrive/drive-quota";
import { OneDriveDriveUnavailableError } from "./onedrive/types";
import {
  createFolderSyncScopeSnapshotV1,
  isEasySyncInternalPath,
  LocalScanner,
  normalizeExcludedFolders,
} from "./sync/local-scanner";
import { resolveCloudOnlyReleaseIconId } from "./sync/cloud-only-eviction";
import {
  ConservativeResetBlockedError,
  StateManager,
  SyncPathMutationRecoveryError,
  type PluginDataStore,
  type V2StateLoadBlockReason,
} from "./sync/state-manager";
import { queueWaitObservation } from "./sync/queue-wait-observation";
import {
  IndexedDbPublic113StateStore,
  public113IndexedDbDatabaseName,
} from "./sync/indexeddb-public-1-1-3-state";
import { StateV2IndexedDbActiveStore } from "./sync/state-v2-indexeddb-active";
import { detectVaultCloudClientEnvironment } from "./sync/cloud-client-environment";
import {
  IndexedDbRemoteScopeRecoveryEvidenceStore,
} from "./sync/remote-scope-recovery-evidence-store";
import {
  loadOrCreateIndexedDbVaultInstanceId,
  readIndexedDbVaultInstanceId,
  rotateIndexedDbVaultInstanceId,
} from "./sync/indexeddb-vault-namespace";
import {
  classifyRetryableObservationResult,
  SyncExecutor,
  type SyncCallbacks,
  type SyncMode,
  type SyncResult,
  type SyncRunOptions,
  type ReviewedContentEqualityProof,
} from "./sync/sync-executor";
import { legacyRunArgsToRoundSpec, ordinaryContinuationRunOptions, roundKindIsRecoveryOnly } from "./sync/sync-round-spec";
import {
  aggregateSameVisibleSyncPasses,
  countSameVisibleSyncActions,
  decideSameVisibleSyncContinuation,
  isSameVisibleSyncEntryEligible,
} from "./sync/visible-sync-continuation";
import * as mutationRecoveryGates from "./sync/mutation-recovery-gates";
import {
  VaultNameFollowingController,
  type FirstSyncVaultNameDecision,
} from "./sync/vault-name-following";
import { createVaultNameLocalStateStore } from "./sync/vault-name-local-store";
import {
  resolveFirstSyncVaultNameForEntry,
  runVaultNameExternalChoice,
} from "./ui/vault-rename-row";
import { openVaultJoinRepositoryList, presentRunLevelVaultNameUnavailable, presentVaultNameUnavailableFlow } from "./ui/vault-name-unavailable-flow";
import { SyncPathSettingsUpdateError } from "./sync/sync-path-settings-error";
import type {
  EmptyFolderResolutionSnapshotV1,
  FolderLocationResolutionChoiceV1,
  FolderLocationResolutionSnapshotV1,
  FolderSubtreeReviewSnapshotV1,
} from "./sync/empty-folder-resolution";
import { manualResolutionExitAllowedFor, type ManualResolutionEntrySnapshot } from "./sync/manual-resolution-entry";
import type {
  SharedFolderIdentityResolutionSnapshotV1,
} from "./sync/shared-folder-identity-resolution";
import type {
  StaleIdentityResolutionSnapshotV1,
} from "./sync/stale-identity-resolution";
import type {
  ScopeCrossingResolutionSnapshotV1,
} from "./sync/scope-crossing-resolution";
import {
  collectSyncHistoryDeferredFacts,
  isAnySyncActivityRunning,
  SyncProgressStore,
  type FileProgress,
} from "./sync/sync-progress";
import { resolveSyncActionPresentation } from "./sync/sync-action-presentation";
import {
  DiagnosticLogger,
  type DiagCategory,
  type DiagEntry,
} from "./sync/diagnostic-logger";
import { type DiagRunSummary } from "./sync/diagnostic-run-summary";
import {
  EasySyncSettingTab,
  createEasySyncSettingTab,
  resolveAccountDisplayName,
} from "./ui/settings-tab";
import {
  EasySyncSyncView,
  shouldAutoRebuildPlanReview,
  SYNC_VIEW_TYPE,
} from "./ui/sync-view";
import {
  type RibbonOwnStatus,
} from "./ui/ribbon-status";
import { ConfirmModal, SyncPlanAlertModal } from "./ui/confirm-modal";
import { CloudOnlyController } from "./ui/cloud-only-controller";
import { WebDavConnectionController } from "./ui/webdav-connection-controller";
import { StatusRibbonController } from "./ui/status-ribbon-controller";
import { resolveMobileStatusBarBottomOffset } from "./ui/mobile-status-bar-offset";
import type { UpdateNotesDisplayState } from "./update-notes";
import { UpdateReminderController } from "./ui/update-reminder-controller";
import { SideActionController } from "./ui/side-action-controller";
import { CloudActivationController } from "./ui/cloud-activation-controller";
import { RsMigrationOfferModal } from "./ui/rs-migration-offer-modal";
import { RsMigrationFailureModal } from "./ui/rs-migration-failure-modal";
import { VaultJoinOfferModal } from "./ui/vault-join-offer-modal";
import { VaultCloudClientWarningModal } from "./ui/vault-cloud-client-warning-modal";
import { EMPTY_CLOUD_SETTINGS, readCloudSettings, withSavedWebDavConnection, writeCloudSettings, type CloudSettingsV1 } from "./cloud/cloud-settings";
import {
  cloudBookDirectory,
  liftCloudBookView,
  pushCloudBookView,
  resolveActiveCloudBookId,
} from "./cloud/cloud-book";
import { ScopeCrossingPromptModal } from "./ui/scope-crossing-prompt-modal";
import { RecoveryModal } from "./ui/recovery-modal";
import { formatUserClockTime } from "./ui/user-time-format";
import type {
  MutationRecoveryBlockReason,
  MutationRecoveryHistory,
  MutationRecoveryRunSummary,
  ManualMutationResolutionChoiceV1,
  ManualMutationResolutionSnapshotV1,
  PlanReviewAuthorization,
  RemoteFileEntry,
  ScanConfig,
  SyncFileErrorFactV1,
  SyncPlan,
} from "./sync/types";
import {
  DEFAULT_MAX_FILE_SIZE_MB,
  normalizeMaxFileSizeMb,
  UNLIMITED_MAX_FILE_SIZE_MB,
} from "./sync/types";
import {
  DEFAULT_LAN_ACCELERATION_ENABLED,
  DEFAULT_LAN_ACCELERATION_THRESHOLD_MB,
  normalizeLanAccelerationThresholdMb,
} from "./sync/lan-acceleration";
import { LanDiagnostics } from "./sync/lan-diagnostics";
import {
  LanRuntimeController,
  type LanSignalTransportFactories,
} from "./sync/lan-runtime-controller";
import {
  RsMigrationController,
  type RsAdoptionMarker,
  type RsMigrationNoticeKind,
} from "./sync/rs-migration-controller";
import {
  formatLanDiagnosticsSection,
  formatLanLogSection,
  isLanDiagnosticLogEntry,
  LAN_DIAGNOSTIC_LOG_LIMIT,
} from "./sync/diagnostic-lan-evidence";
import {
  sameCanonicalPlanIdentityV2,
  sameSyncScope,
  SyncActionType,
} from "./sync/types";
import { I18n, presentKnownError } from "./i18n/index";
import { OperationLifecycle } from "./sync/operation-lifecycle";
import { EasySyncNoticeCenter, NOTICE_PRIORITY, type EasySyncNotificationPopupsLevel } from "./ui/notice-center";
import {
  SYNC_RESULT_NOTICE_DURATION_MS,
  shouldSuppressSyncNoticeForVisibleSidebar,
} from "./ui/sync-notice";
import { SyncPanelController } from "./ui/sync-panel-controller";
import {
  formatSyncHistoryDurationSeconds,
  formatSyncResultMessage,
  isDeferredBookkeepingPendingIssue,
  isSyncResultFullyComplete,
  latestVisibleSyncHistoryEntry,
  resolveSyncPendingAttentionCounts,
  resolveSyncHistoryDisplayTimeMs, resolveSyncHistoryRecordSpan,
  resolveSyncHistoryStatus,
} from "./ui/sync-result-presentation";
import {
  AutoSyncDirtyHint,
  DEFAULT_AUTO_SYNC_CHANGE_DELAY_SECONDS,
  DEFAULT_AUTO_SYNC_INTERVAL_MINUTES,
  DEFAULT_AUTO_SYNC_ON_STARTUP,
  LOCAL_DIRTY_DEBOUNCE_MS,
  normalizeAutoSyncChangeDelaySeconds,
  normalizeAutoSyncIntervalMinutes,
  normalizeAutoSyncOnStartup,
} from "./sync/auto-sync-dirty-hint";
import { LocalHintCaptureGate } from "./sync/local-hint-capture-gate";
import { LocalChangeWatermark } from "./sync/local-change-watermark";
import { SelfLocalOperations } from "./sync/self-local-operations";
import {
  MutationRecoveryScheduler,
  type MutationRecoveryAttemptOutcome,
  type MutationRecoverySchedulerSnapshot,
} from "./sync/mutation-recovery-scheduler";
import {
  formatMutationRecoveryHistory,
  mutationRecoveryStatusDetail,
  mutationRecoveryStatusLabel,
  type MutationRecoveryDisplayState,
} from "./ui/mutation-recovery-presentation";
import { readBakedBuildVersion } from "./build-version";
import { sha256Hex } from "./crypto";
import {
  buildConflictEvidence,
  computeChangedPluginDataKeys,
  type DiagnosticResetFacts,
  readPreResetReportExcerpt,
  findLatestAutomaticHandlingSummary,
  findLatestSharedProtocolProfileSummary,
  fingerprintOpaqueValue,
  formatBuildVersionEvidence,
  formatCloudClientEnvironmentSection,
  formatDiagnosticAutomaticSyncSummary,
  formatDiagnosticDeferredSection,
  formatRecentPluginDataWrites,
  formatSyncFileErrorFactSuffix,
  formatV2StorageAuthorityEvidence,
  formatDiagData,
  formatRunSummarySection,
  freezeDiagnosticReportFacts,
  countJournalAndLockErrors,
  parseDiagnosticResetFacts,
  PRE_RESET_REPORT_EMBED_CHAR_LIMIT,
  projectSyncFileErrorFactColumns,
  projectSyncHistoryActionCounts,
  resetPhasePrefix,
  RecentPluginDataWriteLog,
  summarizeCommunityPluginSync,
  summarizeMutationRecovery,
  type DiagnosticReportStateSnapshot,
} from "./sync/diagnostic-report-evidence";
import {
  deriveTransferRateFacts,
  formatTransferRate,
  transferDirectionKBps,
  TransferRateSampler,
  type TransferRateReading,
} from "./sync/transfer-rate";
import type { LanTransferIndicator } from "./sync/lan-transfer-activity";
import {
  DEFAULT_AUTOMATIC_HANDLING_POLICY,
  readAutomaticHandlingPolicy,
  type AutomaticHandlingPolicy,
} from "./sync/automatic-handling-policy";
import {
  DEFAULT_SYNC_DIRECTION,
  readSyncDirection,
  type SyncDirection,
} from "./sync/sync-direction";
import {
  projectLocalOnlyEntryRowsV1,
  type LocalOnlyEntryRowV1,
} from "./sync/local-only-copies";
import { isLocalOnlyPathIgnored } from "./sync/local-only-ignore-memory";
import type { LocalDeleteDecisionScopeV1 } from "./sync/local-delete-decision";
import type { LocalFileEntry } from "./sync/types";
import {
  countLocalOnlyEditedFacts,
  countLocalOnlyRowFacts,
} from "./sync/sync-mode-transition";
import {
  clearCompletedCommunityPluginRestores,
  cloneCommunityPluginSyncPolicy,
  createEffectiveCommunityPluginSyncPolicy,
  DEFAULT_COMMUNITY_PLUGIN_SYNC_POLICY,
  isPluginSelected,
  normalizePluginIds,
  normalizeCommunityPluginSyncSettings,
  readCommunityPluginSyncPolicy,
  sameCommunityPluginSyncPolicy,
  stripPluginFromScopeSelection,
  type CommunityPluginRestoreSet,
  type CommunityPluginSyncPolicyV1,
  type PluginScopeSelection,
} from "./sync/community-plugin-sync-policy";
import {
  applyCommunityPluginLocalIgnores,
  classifyCommunityPluginManagedPath,
  type CommunityPluginLocalIgnores,
} from "./sync/community-plugin-deletion-boundary";
import {
  buildCommunityPluginInventory,
  withCommunityPluginDisplayFacts,
  type CommunityPluginInventoryItem,
} from "./sync/community-plugin-inventory";
import {
  createEmptyDeviceCommunityPluginParticipation,
  isDeviceCommunityPluginEnabled,
  reduceDeviceCommunityPluginParticipation,
  type DeviceCommunityPluginParticipationCommand,
  type DeviceCommunityPluginParticipationV1,
} from "./sync/community-plugin-participation";
import {
  buildRemoteCommunityPluginCatalog,
  buildRemoteCommunityPluginCatalogFromIndex,
  COMMUNITY_PLUGIN_CATALOG_STALE_FAILURE_THRESHOLD,
  markRemoteCommunityPluginCatalogStale,
  mergeRemoteCommunityPluginCatalogKeepingSuperset,
  remoteCommunityPluginCatalogEntries,
  remoteCommunityPluginCatalogEntryEntries,
  shouldMarkCommunityPluginCatalogStale,
  type RemoteCommunityPluginCatalogV1,
} from "./sync/community-plugin-remote-catalog";
import type { SyncProviderV2 } from "./sync/sync-provider";
import {
  deriveCommunityPluginAdoptionCandidates,
  resolveCommunityPluginPlatformFacts,
} from "./sync/community-plugin-adoption-discovery";
import {
  reduceCommunityPluginAdoptionMemory,
  type CommunityPluginAdoptionMemoryCommand,
} from "./sync/community-plugin-adoption-memory";
import { tryEnableDownloadedCommunityPlugin } from "./community-plugin-host-enable";
import {
  ensureCommunityPluginDisplayFacts,
} from "./sync/community-plugin-display-facts";
import {
  buildCommunityPluginUpdateFacts,
  type CommunityPluginAutoUpdateCandidate,
} from "./sync/community-plugin-update-facts";
import {
  communityPluginJoinBlockRequiresTargetRebind,
  isCommunityPluginJoinBlockDeterministic,
  isCommunityPluginJoinBlockRecheckable,
  planCommunityPluginJoins,
  type CommunityPluginJoinAuthorization,
  type CommunityPluginJoinBlock,
  type CommunityPluginLocalBundleFact,
} from "./sync/community-plugin-join";
import {
  planCommunityPluginLocalReconciliation,
} from "./sync/community-plugin-local-reconciliation";
import {
  COMMUNITY_PLUGIN_CLOUD_CLEANUP_MARKER_KEY,
  normalizeCommunityPluginCloudCleanupMarkersV1,
  planCommunityPluginCloudCleanupIndexReappearanceV1,
  planCommunityPluginCloudCleanupMarkerSweepV1,
} from "./sync/community-plugin-cloud-cleanup-v1";
import { StartupPerformanceTracker } from "./startup-performance";
import {
  appendStartupTimingObservation,
  buildStartupTimingObservation,
  formatStartupTimingSection,
  readStartupTimingObservations,
} from "./startup-timing-observation";

/** Android-only body class: the host 1.15 mobile shell flattens host button
 *  tokens (see styles.css). Desktop / iOS never get this class. */
const EASY_SYNC_ANDROID_CLASS = "easy-sync-android";

/** Plugin data keys for sync settings */
const KEY_SYNC_INTERVAL = "sync-interval";
const KEY_AUTO_SYNC_CHANGE_DELAY_SECONDS = "auto-sync-change-delay-seconds";
const KEY_AUTO_SYNC_RESTORE_INTERVAL = "auto-sync-restore-interval";
const KEY_AUTO_SYNC_RESTORE_CHANGE_DELAY_SECONDS =
  "auto-sync-restore-change-delay-seconds";
const KEY_AUTO_SYNC_ON_STARTUP = "auto-sync-on-startup";
const KEY_AUTO_SYNC_RESTORE_ON_STARTUP = "auto-sync-restore-on-startup";
const KEY_SYNC_PLUGIN_FILES = "sync-plugin-files";
const KEY_MAX_FILE_SIZE_MB = "sync-max-file-size-mb";
const KEY_DIAG_LOG = "sync-diagnostic-logging";
const KEY_SYNC_EDITOR = "sync-editor";
const KEY_SYNC_APPEARANCE = "sync-appearance";
const KEY_SYNC_THEMES = "sync-themes";
const KEY_SYNC_HOTKEYS = "sync-hotkeys";
const KEY_SYNC_CORE_PLUGINS = "sync-core-plugins";
const KEY_SYNC_BOOKMARKS = "sync-bookmarks";
const KEY_SYNC_COMMUNITY_PLUGINS = "sync-community-plugins";
const KEY_SYNC_PLUGIN_DATA = "sync-plugin-data";
/** S4 experimental LAN acceleration settings (persisted in data.json). */
const KEY_LAN_ACCELERATION = "lan-acceleration";
const KEY_LAN_ACCELERATION_THRESHOLD_MB = "lan-acceleration-threshold-mb";

const KEY_COMMUNITY_PLUGIN_SYNC_POLICY = "community-plugin-sync-policy";
const KEY_SYNC_EXCLUDED_FOLDERS = "sync-excluded-folders";
const KEY_AUTO_SYNC_PAUSED = "auto-sync-paused";
/** 最近一次同步范围内的本机改动（ms）。设备本地 UI 事实，不参与云端同步；
 *  只服务「待同步」提醒在重启后的连续性（2026-11-29）。 */
const KEY_LOCAL_CHANGE_AT = "local-change-at";
/**
 * 切换活动云端后「首轮必须手动」的标记（设备本地，F3-c）。
 *
 * 切换办公云端时另一本账的基线可能已经过时，自动轮若先跑会替用户做一次
 * 没人看过的全量比对；用户拍板第一次必须由他自己点、看过计划再执行。
 * 成功跑完一轮手动同步即清掉（失败的尝试不算，重启后仍然跳过自动轮）。
 * 刻意不复用 `autoSyncPaused`：那是「出问题了」的暂停语义，这里是「请先
 * 手动跑一次」的引导语义，两者的界面文案与出口都不同。
 */
const KEY_ACTIVATION_FIRST_MANUAL = "easy-sync-activation-first-manual";
const KEY_LAST_RESET_FACTS = "last-reset-facts";
const KEY_RS_ADOPTION_MARKER = "rs-adoption-marker";
/** 云端连接设置（C1 形状）：非秘密坐标与最近一次测试结论。 */
const KEY_CLOUD_PROVIDER = "cloud-provider";
const KEY_CLOUD_WEBDAV = "cloud-webdav";

function parseRsAdoptionMarker(value: unknown): RsAdoptionMarker | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.vaultName !== "string"
    || candidate.vaultName.length === 0
    || typeof candidate.sourceVaultDirId !== "string"
    || candidate.sourceVaultDirId.length === 0
    || (candidate.strategy !== "moved" && candidate.strategy !== "copied")
    || typeof candidate.completedAt !== "number"
  ) return null;
  return {
    vaultName: candidate.vaultName,
    sourceVaultDirId: candidate.sourceVaultDirId,
    strategy: candidate.strategy,
    completedAt: candidate.completedAt,
  };
}
const KEY_LEGACY_AUTO_MERGE = "sync-auto-merge";
const KEY_AUTOMATIC_HANDLING_POLICY = "sync-auto-conflict-policy";
/** Committed sync direction (双向同步／单向同步). Absent means two-way. */
const KEY_SYNC_DIRECTION = "sync-direction";
const KEY_NOTIFICATION_POPUPS = "notification-popups";
/** 状态图标开关（显示页）：桌面控制本插件状态项的显隐，移动端控制宿主隐藏
 *  状态栏的强显。落盘键沿用历史名 `mobile-status-bar`——改名会让所有设备上
 *  的既有选择失效；语义升级见 `applyStatusIcon()`。 */
const KEY_STATUS_ICON = "mobile-status-bar";
const KEY_ACKNOWLEDGED_RULES = "acknowledged-rules";
/** 本设备「今日不再提醒」的本地日期（YYYY-MM-DD）；跨日或重置后重新提示。 */
const KEY_VAULT_CLOUD_CLIENT_WARNING_SNOOZE_DATE =
  "vault-cloud-client-warning-snooze-date";
const KEY_PROFILE_CACHE = "easy-sync-profile-cache";
/** Vault-local binding between the verified account and the local credential
 *  lineage. Account id + random lineage label only; never a token. */
const KEY_ACCOUNT_CREDENTIAL_BINDING = "easy-sync-account-credential-binding-v1";
/** One-shot notice memory: plugin bundles whose upload the downgrade guard
 *  already told the user about. A marker is dropped once the deferral is gone
 *  (plan no longer uploads the bundle), so a future real misalignment can
 *  notify again. Never authorizes any mutation. */
const KEY_UPLOAD_DOWNGRADE_NOTICE = "easy-sync-upload-downgrade-notice-v1";
const DESCENDANT_FILE_RECONSTRUCTION_CONTINUATION_DELAY_MS = 250;
const COMMUNITY_PLUGIN_FILE_DELETE_UNINSTALL_DELAY_MS = 150;
const DESCENDANT_FILE_RECONSTRUCTION_RETRY_DELAYS_MS =
  [5_000, 15_000, 30_000] as const;
/** Consecutive catalog refresh failures reset after this quiet window. */
const COMMUNITY_PLUGIN_CATALOG_REFRESH_FAILURE_WINDOW_MS = 10 * 60 * 1000;

/** Bounded in-session V2 state reloads before the durable pause engages. */
const V2_STATE_RELOAD_MAX_ATTEMPTS = 4;
const V2_STATE_RELOAD_BACKOFF_MS = [2_000, 8_000, 30_000];

/**
 * Reasons that can succeed on a later reload (transient IO) keep retrying
 * with bounded backoff; durable corruption/identity evidence keeps the
 * existing fail-closed pause and diagnostic export.
 */
function isTransientV2StateLoadBlockReason(
  reason: V2StateLoadBlockReason,
): boolean {
  switch (reason) {
    case "envelope-unreadable":
    case "publication-journal-unreadable":
    case "manifest-unreadable":
    case "manifest-presence-unreadable":
    case "migration-hold-unreadable":
    case "authority-witness-presence-unreadable":
    case "authority-witness-unreadable":
    case "authority-witness-save-failed":
    case "scope-transition-unreadable":
    case "corrupt-state-publication-presence-unreadable":
    case "corrupt-state-publication-unreadable":
    case "corrupt-state-recovery-hold-unreadable":
    case "indexeddb-authority-load-failed":
    case "indexeddb-authority-recovery-failed":
    case "migration-authority-commit-interrupted":
    case "public-1.1.3-cutover-backup-unreadable":
    case "public-1.1.3-cutover-finalization-failed":
    case "v2-mutation-ledger-migration-failed":
    case "v2-state-load-failed":
      return true;
    default:
      return false;
  }
}

export interface SyncPathSettings {
  syncPluginFiles: boolean;
  syncEditorSettings: boolean;
  syncAppearance: boolean;
  syncThemes: boolean;
  syncHotkeys: boolean;
  syncCorePlugins: boolean;
  syncBookmarks: boolean;
  syncCommunityPlugins: boolean;
  syncPluginData: boolean;
  communityPluginSyncPolicy: CommunityPluginSyncPolicyV1;
  excludedFolders: string[];
}

function syncPathSettingsFingerprint(
  settings: Readonly<SyncPathSettings>,
): string {
  const policy = settings.communityPluginSyncPolicy;
  return JSON.stringify({
    version: 1,
    syncPluginFiles: settings.syncPluginFiles,
    syncEditorSettings: settings.syncEditorSettings,
    syncAppearance: settings.syncAppearance,
    syncThemes: settings.syncThemes,
    syncHotkeys: settings.syncHotkeys,
    syncCorePlugins: settings.syncCorePlugins,
    syncBookmarks: settings.syncBookmarks,
    syncCommunityPlugins: settings.syncCommunityPlugins,
    syncPluginData: settings.syncPluginData,
    communityPluginSyncPolicy: {
      version: 1,
      files: {
        mode: policy.files.mode,
        pluginIds: [...policy.files.pluginIds].sort(),
        ignoredPluginIds: [...(policy.files.ignoredPluginIds ?? [])].sort(),
        restoringPluginIds:
          [...(policy.files.restoringPluginIds ?? [])].sort(),
      },
      data: {
        mode: policy.data.mode,
        pluginIds: [...policy.data.pluginIds].sort(),
        ignoredPluginIds: [...(policy.data.ignoredPluginIds ?? [])].sort(),
        restoringPluginIds:
          [...(policy.data.restoringPluginIds ?? [])].sort(),
      },
    },
    excludedFolders: [...settings.excludedFolders].sort(),
  });
}

function selectedPluginIds(
  selection: Readonly<PluginScopeSelection>,
): string[] {
  return selection.pluginIds.filter(
    (pluginId) => isPluginSelected(selection, pluginId),
  );
}

function pluginSelectionExpands(
  previous: Readonly<PluginScopeSelection>,
  candidate: Readonly<PluginScopeSelection>,
): boolean {
  if (candidate.mode === "none") return false;
  if (candidate.mode === "selected") {
    return selectedPluginIds(candidate).some(
      (pluginId) => !isPluginSelected(previous, pluginId),
    );
  }
  if (previous.mode !== "all") return true;
  const candidateIgnored = new Set(candidate.ignoredPluginIds ?? []);
  return (previous.ignoredPluginIds ?? []).some(
    (pluginId) => !candidateIgnored.has(pluginId),
  );
}

function pluginDataSelectionExpands(
  previous: Readonly<CommunityPluginSyncPolicyV1>,
  candidate: Readonly<CommunityPluginSyncPolicyV1>,
): boolean {
  if (
    candidate.files.mode === "none"
    || candidate.data.mode === "none"
  ) return false;
  const candidateFiniteSelection =
    candidate.files.mode === "selected"
      ? candidate.files
      : candidate.data.mode === "selected"
        ? candidate.data
        : null;
  if (candidateFiniteSelection) {
    return selectedPluginIds(candidateFiniteSelection).some(
      (pluginId) =>
        isPluginSelected(candidate.files, pluginId)
        && isPluginSelected(candidate.data, pluginId)
        && (
          !isPluginSelected(previous.files, pluginId)
          || !isPluginSelected(previous.data, pluginId)
        ),
    );
  }
  if (
    previous.files.mode !== "all"
    || previous.data.mode !== "all"
  ) return true;
  const candidateIgnored = new Set([
    ...(candidate.files.ignoredPluginIds ?? []),
    ...(candidate.data.ignoredPluginIds ?? []),
  ]);
  return [
    ...(previous.files.ignoredPluginIds ?? []),
    ...(previous.data.ignoredPluginIds ?? []),
  ].some((pluginId) => !candidateIgnored.has(pluginId));
}

function syncPathSettingsExpandFileScope(
  previous: Readonly<SyncPathSettings>,
  candidate: Readonly<SyncPathSettings>,
): boolean {
  if (
    (!previous.syncPluginFiles && candidate.syncPluginFiles)
    || (!previous.syncEditorSettings && candidate.syncEditorSettings)
    || (!previous.syncAppearance && candidate.syncAppearance)
    || (!previous.syncThemes && candidate.syncThemes)
    || (!previous.syncHotkeys && candidate.syncHotkeys)
    || (!previous.syncCorePlugins && candidate.syncCorePlugins)
    || (!previous.syncBookmarks && candidate.syncBookmarks)
  ) return true;

  const previousCommunityPolicy = createEffectiveCommunityPluginSyncPolicy(
    previous.communityPluginSyncPolicy,
    previous.syncCommunityPlugins,
    previous.syncPluginData,
  );
  const candidateCommunityPolicy = createEffectiveCommunityPluginSyncPolicy(
    candidate.communityPluginSyncPolicy,
    candidate.syncCommunityPlugins,
    candidate.syncPluginData,
  );
  if (
    pluginSelectionExpands(
      previousCommunityPolicy.files,
      candidateCommunityPolicy.files,
    )
    || pluginDataSelectionExpands(
      previousCommunityPolicy,
      candidateCommunityPolicy,
    )
  ) return true;

  return previous.excludedFolders.some((previousExcluded) => {
    const previousKey = previousExcluded.toLowerCase();
    return !candidate.excludedFolders.some((candidateExcluded) => {
      const candidateKey = candidateExcluded.toLowerCase();
      return previousKey === candidateKey
        || previousKey.startsWith(`${candidateKey}/`);
    });
  });
}

type ConservativeResetEntries = Parameters<
  StateManager["resetPreservingIsolatedMutationRecovery"]
>[0];

type ResetMutationRecoveryDisposition =
  | { kind: "settled" }
  | { kind: "isolated"; entries: ConservativeResetEntries }
  | { kind: "blocked" };

interface MutationRecoveryRunContext {
  priorTotal: number;
  priorRemaining: number;
  newRemaining: number;
}

/** Facts from the internal passes of one visible sync that Main's post-run
 *  handling still needs after the loop aggregates them:
 *  - retryable-observation validity is judged on the final pass, because the
 *    earlier passes legitimately completed work;
 *  - a plan-review/name-wait stop must still record earlier committed work. */
interface VisibleContinuationOutcomeContext {
  passCount: number;
  committedActions: number;
  finalPassResult: SyncResult;
  /** New file/mutation progress rows produced by the final pass itself (the
   *  rows retained from earlier passes are not this pass's evidence). */
  finalPassCompletedRows: number;
}

function clonePluginData(data: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(data)) as Record<string, unknown>;
}

function measurePluginDataWrite(data: Record<string, unknown>): {
  serializedBytes: number;
  topLevelKeys: number;
  largestKeys: Array<{ key: string; bytes: number }>;
} {
  const encoder = new TextEncoder();
  const serializedBytes = encoder.encode(JSON.stringify(data)).byteLength;
  const largestKeys = Object.entries(data)
    .map(([key, value]) => {
      const serialized = JSON.stringify(value);
      return { key, bytes: serialized === undefined ? 0 : encoder.encode(serialized).byteLength };
    })
    .sort((left, right) => right.bytes - left.bytes)
    .slice(0, 5);
  return { serializedBytes, topLevelKeys: Object.keys(data).length, largestKeys };
}

/** Notification popups level normalization: unknown/legacy values fall back to "all". */
function normalizeNotificationPopupsLevel(
  value: unknown,
): EasySyncNotificationPopupsLevel {
  return value === "important" || value === "off" ? value : "all";
}

/** One pending new-plugin row for the sidebar adoption section (slice 2). */
export interface CommunityPluginAdoptionRow {
  pluginId: string;
  /** Trusted manifest display name; falls back to the plugin id. */
  displayName: string;
  /** True only when a source-bound observation says the bundle is desktop-only. */
  desktopOnly: boolean;
}

/** Safety recheck interval while deferred settings mutations wait for sync
 *  to go idle (releaseOpLock is the primary trigger; this covers busy windows
 *  that end without one, e.g. side actions). */
const DEFERRED_SETTINGS_MUTATION_RECHECK_MS = 1_000;

/** Handle for a sync-path settings mutation deferred behind an in-flight
 *  round: `cancel()` reverts a still-queued mutation (false once it started
 *  applying), `isQueued()` tells the manager row whether the queued
 *  affordance applies. */
export type DeferredSettingsMutationHandle = Promise<void> & {
  cancel: () => boolean;
  isQueued: () => boolean;
};

type DiagnosticReportRenderContext = {
  lines: string[];
  reportI18n: I18n;
  fmt: (ts: number) => string;
  fmtShort: (ts: number) => string;
  /** 带年份的完整时刻（年月日时分秒）；只用于报告顶部生成时间。 */
  fmtFull: (ts: number) => string;
  formatActionLabel: (type?: SyncActionType) => string;
  /** 字节数的人类可读写法，报告各节共用一份（不在节内重复定义）。 */
  formatSize: (bytes?: number) => string;
  now: Date;
  auth: AuthModule["authState"] | undefined;
  /** 报告开始时冻结的账本事实（同名字段与真实 getter 对齐）；各节不读 live StateManager。 */
  reportState: DiagnosticReportStateSnapshot | null;
  /** 同步历史（新→旧）；报告开始时冻结的快照，无状态时为空数组。 */
  history: StateManager["syncHistory"];
  /** 报告开始时冻结的上一轮同步时间；不随后续后台轮次变化。 */
  lastSyncTime: number;
  /** 报告开始时冻结的待处理快照；各节只读这一份，不读 live StateManager。 */
  pendingIssues: NonNullable<EasySyncPlugin["state"]>["pendingIssues"];
  pendingConflicts: NonNullable<EasySyncPlugin["state"]>["pendingConflicts"];
  pendingRemoteDeletes: NonNullable<EasySyncPlugin["state"]>["pendingRemoteDeletes"];
  resetFacts: DiagnosticResetFacts | null;
  platformLabel: string;
  automaticActivity: string;
  buildFingerprint: string;
  communityPluginInventory: CommunityPluginInventoryItem[];
  communityPluginSummary: Awaited<ReturnType<typeof summarizeCommunityPluginSync>>;
  mutationRecoveryDisplay: ReturnType<EasySyncPlugin["getMutationRecoveryDisplayState"]>;
  mutationRecoveryScheduler: MutationRecoveryScheduler["snapshot"];
  storageLayoutVersion: ReturnType<typeof getEasySyncPaths>["storageLayoutVersion"];
  v2RemoteScopeRecovery:
    | NonNullable<EasySyncPlugin["state"]>["activeV2RemoteScopeRecovery"]
    | undefined;
  v2StateLoadBlock:
    | NonNullable<EasySyncPlugin["state"]>["v2StateLoadRecoveryBlock"]
    | undefined;
  v2StorageAuthority: NonNullable<EasySyncPlugin["state"]>["activeV2StorageAuthorityEvidence"];
  accountFingerprint: Awaited<ReturnType<typeof fingerprintOpaqueValue>>;
  driveFingerprint: Awaited<ReturnType<typeof fingerprintOpaqueValue>>;
  vaultFingerprint: Awaited<ReturnType<typeof fingerprintOpaqueValue>>;
  filesRootFingerprint: Awaited<ReturnType<typeof fingerprintOpaqueValue>>;
  v2DatabaseFingerprint: Awaited<ReturnType<typeof fingerprintOpaqueValue>>;
  /** 一次日志快照（500 条窗口 + 窗口外的轮次摘要）；各节只读同一份。 */
  diagAll: DiagEntry[];
  runSummaries: DiagRunSummary[];
  remoteScopeRecoverySummary:
    | StateManager["syncHistory"][number]["remoteScopeRecovery"]
    | NonNullable<EasySyncPlugin["progressStore"]>["state"]["recoveryVerification"];
};

/** 宿主未公开的菜单分组名单机制：addSections 把给定名单插进 Host 已声明
 *  名单中默认组（""）的位置。只用于声明专属分组渲染位置，不作其他用途。 */
interface MenuWithSectionList extends Menu {
  addSections?: (sectionNames: string[]) => Menu;
}

type FirstSyncEntryDecision = { kind: "continue"; firstScope: "existing" | "fresh" } | { kind: "abort" };

export default class EasySyncPlugin extends Plugin {
  auth: AuthModule | null = null;
  onedrive: OneDriveClient | null = null;
  scanner: LocalScanner | null = null;
  state: StateManager | null = null;
  syncExecutor: SyncExecutor | null = null;
  /** Cross-device cloud repository-name gate set once the OneDrive client exists. */
  private vaultNameFollowing: VaultNameFollowingController | null = null;
  progressStore: SyncProgressStore = new SyncProgressStore();
  noticeCenter: EasySyncNoticeCenter = new EasySyncNoticeCenter();
  i18n: I18n = new I18n("en");
  /** Platform facts this plugin instance acts on (device runtime + UI mode).
   *  Per-instance injection point for tests; production keeps the live
   *  `Platform`-backed defaults. Never a module-level mutable switch. */
  platformFacts: HostPlatformFacts = hostPlatformFacts;

  /** Bound translator for builders/modals that expect a plain I18nFn. */
  private get t() {
    return this.i18n.t.bind(this.i18n);
  }
  diag: DiagnosticLogger = new DiagnosticLogger();
  // Connection-speed reading: session-local EWMA over real transferred
  // bytes. Raw per-round facts persist only embedded in sync-history
  // entries (2026-10-24: the separate persisted window was retired — its
  // reload seed could never pass the 10s freshness window).
  private transferRateSampler = new TransferRateSampler();

  // M14: single serialized write queue for PluginData — prevents
  // StateManager.save() / saveSyncSettings() / auth profile writes
  // from racing on loadData → modify → saveData cycles.
  private pluginDataQueue: Promise<void> = Promise.resolve();
  /** Forensic record of recent committed plugin data writes (key names only).
   *  Surfaced in the diagnostic report so a mid-activation migration-input
   *  digest drift can be attributed on the device itself (issue #18). */
  private readonly pluginDataWriteLog = new RecentPluginDataWriteLog();
  private pluginDataCache: Record<string, unknown> | null | undefined;
  /** 账本视图缓存：唯一持有者是 `pluginDataBookView`，按（账本 id、物理对象
   *  身份）判定新鲜度，物理形状一变即重建。 */
  private pluginDataViewCache: {
    readonly bookId: string;
    readonly raw: Record<string, unknown>;
    readonly view: Readonly<Record<string, unknown>>;
  } | null = null;
  private pluginDataLoadPromise: Promise<Record<string, unknown> | null> | null = null;
  /** Background settings read started by `onload`. The host's plugin-load
   *  phase must stay registration-only (official load-time guide), so the
   *  data-file read/parse is awaited by state/sync consumers instead of by
   *  `onload` itself. A rejection is kept for those consumers: acting on
   *  defaults before the user's settings are known is the unsafe direction. */
  private settingsLoadPromise: Promise<void> | null = null;

  syncInterval = 3;
  autoSyncChangeDelaySeconds = DEFAULT_AUTO_SYNC_CHANGE_DELAY_SECONDS;
  /** 启动后立即同步通道（默认开）：每次插件加载后补一轮，见
   *  `noteStartupReadinessSettled`；缺失键的默认值由 `loadSyncSettings`
   *  按当时总开关状态派生，不直接取默认常量。 */
  autoSyncOnStartup = DEFAULT_AUTO_SYNC_ON_STARTUP;
  /** Per-channel settings remembered when the master switch turned everything
   *  off; the master's on flip restores them instead of imposing defaults. */
  autoSyncRestoreInterval = DEFAULT_AUTO_SYNC_INTERVAL_MINUTES;
  autoSyncRestoreChangeDelaySeconds = DEFAULT_AUTO_SYNC_CHANGE_DELAY_SECONDS;
  autoSyncRestoreOnStartup = DEFAULT_AUTO_SYNC_ON_STARTUP;
  /** EasySync self-sync (device-local scope switch, default on): its own
   *  `main.js` / `manifest.json` / `styles.css` are in scope so running builds
   *  reach the other devices by default. The stored boolean wins, so a user who
   *  turns it off keeps it off across reloads; every change goes through
   *  `updateSyncPathSettings` (the shared scope transaction). */
  syncPluginFiles = true;
  syncMaxFileSizeMb = DEFAULT_MAX_FILE_SIZE_MB;
  automaticHandlingPolicy: AutomaticHandlingPolicy = {
    ...DEFAULT_AUTOMATIC_HANDLING_POLICY,
  };
  /**
   * Committed sync direction (双向上限的设备级二选一)：设置页「同步模式」行读写它，
   * 计划层与执行器按它切换抑制／改写与强制跟随语义；缺省与未知值都按双向处理
   * （`readSyncDirection`）。单向模式的入口、门槛与切换事务见
   * `src/ui/settings-tab.ts` 与 `updateSyncDirection`。
   */
  syncDirection: SyncDirection = DEFAULT_SYNC_DIRECTION;
  /**
   * 上面这份账本级内存设置（同步方向、RS 采用标记等）是从哪一本账读出来的。
   * 换账本后若还没重读（例如切换保存与重读之间的并发保存），`saveSyncSettings`
   * 不得把上一本账的方向写进新账本。
   */
  private bookScopedSettingsBookId: string | null = null;
  syncEditorSettings = false;
  syncAppearance = false;
  syncThemes = false;
  syncHotkeys = false;
  syncCorePlugins = false;
  syncBookmarks = false;
  syncCommunityPlugins = false;
  syncPluginData = false;
  communityPluginSyncPolicy = cloneCommunityPluginSyncPolicy(
    DEFAULT_COMMUNITY_PLUGIN_SYNC_POLICY,
  );
  excludedFolders: string[] = [];
  diagLogEnabled = false;
  autoSyncPaused = false;
  /** 切换活动云端后，自动轮在第一次成功的手动同步之前一律让路（F3-c）。 */
  activationFirstManualPending = false;
  lastResetFacts: DiagnosticResetFacts | null = null;
  rsAdoptionMarker: RsAdoptionMarker | null = null;
  notificationPopups: EasySyncNotificationPopupsLevel = "all";
  /**
   * 云端连接设置（C1）：OneDrive 用户保持默认值且不写盘；WebDAV 的坐标与最近
   * 一次测试结论文档在 `KEY_CLOUD_WEBDAV`。秘密只在 SecretStorage。
   */
  cloudSettings: CloudSettingsV1 = EMPTY_CLOUD_SETTINGS;
  /**
   * 本机是否保存了 WebDAV 密码。设置页渲染是同步的，读 SecretStorage 是异步的，
   * 所以由设置加载与配置提交两处更新这个缓存；它是「有没有」的布尔，不含秘密。
   */
  hasSavedWebDavPassword = false;
  /**
   * WebDAV 同步运行时（W2b-1）：首次真正参与同步时才创建，之后复用已引导的
   * provider。改配置、切换云端或登出时必须 `invalidate()`，否则会拿着旧
   * 坐标/密码继续跑。
   */
  private webdavRuntime: ReturnType<typeof import("./cloud/webdav-runtime").createWebDavRuntime> | null = null;
  /** 状态图标开关（「显示」页，默认开）。桌面＝本插件状态项的显隐；移动端 UI
   *  形态＝宿主隐藏状态栏的强显（2026-11-29 起跨端同一个开关）。 */
  statusIcon = true;
  /** S4 局域网加速（实验性，默认开）：只影响下载字节来源。 */
  lanAccelerationEnabled = DEFAULT_LAN_ACCELERATION_ENABLED;
  lanAccelerationThresholdMb = DEFAULT_LAN_ACCELERATION_THRESHOLD_MB;
  /** 设置页「最近一次局域网尝试」的唯一来源；纯内存，不落盘、不进同步历史。 */
  readonly lanDiagnostics = new LanDiagnostics();
  /** 仅云端文件控制器（刀 4 外移）；端口全是 getter，不构造时快照。 */
  readonly cloudOnlyController = new CloudOnlyController({
    getApp: () => this.app,
    getState: () => this.state,
    getSyncExecutor: () => this.syncExecutor,
    getScanner: () => this.scanner,
    getDiag: () => this.diag,
    getI18n: () => this.i18n,
    isUnloaded: () => this.unloaded,
    isWebDavActive: () => this.isWebDavSyncActive(),
    getCloudReadiness: () => this.activeCloudReadiness(),
    activateSyncView: () => this.activateSyncView(),
    getSyncView: () => this.syncView,
    noteSelfLocalPath: (path) => this.noteSelfLocalPath(path),
  });
  /** 局域网运行时控制器（刀 4 外移）；端口全是 getter，不构造时快照。 */
  readonly lanController = new LanRuntimeController({
    getOneDrive: () => this.onedrive,
    getWebDavConnection: () => this.webdavRuntime?.peek() ?? null,
    isWebDavActive: () => this.isWebDavSyncActive(),
    isUnloaded: () => this.unloaded,
    isEnabled: () => this.lanAccelerationEnabled,
    getThresholdMb: () => this.lanAccelerationThresholdMb,
    getDiagnostics: () => this.lanDiagnostics,
    getPlatform: () => this.platformFacts,
    getDiag: () => this.diag,
    getState: () => this.state,
    getScanner: () => this.scanner,
    getVaultName: () => this.app.vault.getName(),
    readBinary: (path) => this.app.vault.adapter.readBinary(path),
    saveSecret: this.saveSecret.bind(this),
    loadSignalTransports: () => this.loadLanSignalTransports(),
    refreshTransferIndicator: () =>
      this.syncView?.refreshTransferIndicator(),
  });
  /** RS 迁移控制器（刀 4 外移）；设备标记仍归装配根，端口全为活读取口。 */
  readonly rsMigrationController = new RsMigrationController({
    getOneDrive: () => this.onedrive,
    getState: () => this.state,
    getMarker: () => this.rsAdoptionMarker,
    setMarker: (marker) => {
      this.rsAdoptionMarker = marker;
    },
    persistMarker: (marker) =>
      this.updatePluginData((data) => {
        data[KEY_RS_ADOPTION_MARKER] = marker;
      }),
    hasCompletedSyncState: () => this.hasCompletedSyncState(),
    getCloudInquiryDeps: () => this.firstSyncCloudInquiryDeps(),
    getVaultName: () => this.app.vault.getName(),
    getDiag: () => this.diag,
    isEntryCancellationAborted: () =>
      this.entryCancelController?.signal.aborted === true,
    endEntryCancellation: () => this.endEntryCancellation(),
    isDriveUnavailableError: (error) =>
      error instanceof OneDriveDriveUnavailableError,
    logDriveUnavailable: (error) => this.logRsDriveUnavailable(error),
    showNotice: (kind) => this.showRsMigrationNotice(kind),
    showOfferModal: (vaultName) => this.showRsMigrationOfferModal(vaultName),
    showFailureModal: (destinationBlocked) =>
      this.showRsMigrationFailureModal(destinationBlocked),
  });
  /** 同步面板与生命周期 Notice 控制器（刀 4 外移）；端口全是活读取口。 */
  readonly syncPanelController = new SyncPanelController({
    getApp: () => this.app,
    getI18n: () => this.i18n,
    getNoticeCenter: () => this.noticeCenter,
    getProgressStore: () => this.progressStore,
    getSyncExecutor: () => this.syncExecutor,
    getSyncView: () => this.syncView,
    isNoticeSuppressed: () => this.shouldSuppressSyncNotice(),
    refreshNoticeVisibility: () => this.refreshSyncNoticeVisibility(),
    isRunCancelled: (result) => this.isCancelled(result),
    isRunPlanReviewPaused: (result) => this.isPlanReviewPaused(result),
    noteSelfSyncBundleUpdate: (path, actionType, success) =>
      this.trackSelfSyncBundleUpdate(path, actionType, success),
  });
  /** 更新提醒控制器（源码可持续健康外移）；端口全是活读取闭包。 */
  readonly updateReminderController = new UpdateReminderController({
    getApp: () => this.app,
    getManifest: () => this.manifest,
    getDiag: () => this.diag,
    getSyncView: () => this.syncView,
    getSettingsTab: () => this.settingsTab,
    getSyncExecutor: () => this.syncExecutor,
    isSyncEntryInProgress: () => this.isSyncEntryInProgress,
    isUnloaded: () => this.unloaded,
  });
  /** 侧栏一次性动作控制器（源码可持续健康外移）；端口全是活读取口。 */
  readonly sideActionController = new SideActionController({
    getApp: () => this.app,
    getState: () => this.state,
    getSyncExecutor: () => this.syncExecutor,
    getOpLock: () => this.opLock,
    getI18n: () => this.i18n,
    getNoticeCenter: () => this.noticeCenter,
    getSyncView: () => this.syncView,
    getSettingsTab: () => this.settingsTab,
    getDiag: () => this.diag,
    isAutoSyncPaused: () => this.autoSyncPaused,
    setAutoSyncPaused: (value) => {
      this.autoSyncPaused = value;
    },
    getSyncDirection: () => this.syncDirection,
    getConflictBatchDirection: () => this.conflictBatchDirection,
    setConflictBatchDirection: (value) => {
      this.conflictBatchDirection = value;
    },
    ensureStateLoaded: () => this.ensureStateLoaded(),
    checkAccountBinding: () => this.checkAccountBinding(),
    updateStatusBar: () => this.updateStatusBar(),
    getMutationRecoveryDisplayState: () =>
      this.getMutationRecoveryDisplayState(),
    saveSyncSettings: () => this.saveSyncSettings(),
    startAutoSync: () => this.startAutoSync(),
    opHolderNameKey: (lock) => this.opHolderNameKey(lock),
  });
  /** WebDAV 连接配置控制器（刀 4 外移）；端口全是活读取闭包。 */
  readonly webDavConnectionController = new WebDavConnectionController({
    getApp: () => this.app,
    getPluginId: () => this.manifest.id,
    getPluginVersion: () => this.manifest.version,
    getI18n: () => this.i18n,
    getDiag: () => this.diag,
    getNoticeCenter: () => this.noticeCenter,
    getWebDavConnection: () => this.cloudSettings.webdav, getLocalCommittedScope: () => this.state?.remoteScope ?? null,
    isWebDavProviderActive: () => this.cloudSettings.provider === "webdav",
    getHasSavedPassword: () => this.hasSavedWebDavPassword,
    setHasSavedPassword: (value) => {
      this.hasSavedWebDavPassword = value;
    },
    applyWebDavConnection: (connection) => {
      // 激活由保存并测试成功后的 `switchActiveCloud` 完成（F3-c/A8）：
      // 写连接本身不改「当前活动云端」，规则在 cloud-settings 的单一纯函数里。
      this.cloudSettings = withSavedWebDavConnection(
        this.cloudSettings,
        connection,
      );
    },
    restoreCloudSettings: (previous) => {
      this.cloudSettings = {
        provider: previous.provider,
        webdav: previous.webdav,
      };
    },
    saveSyncSettings: () => this.saveSyncSettings(),
    invalidateRuntime: () =>
      this.cloudActivationController.invalidateWebDavRuntime(),
    shouldConfirmActivation: () => this.shouldConfirmCloudActivation(),
    confirmActivation: (options) => this.confirmCloudActivation(options),
    switchActiveCloud: (provider) => this.switchActiveCloud(provider),
    isSyncPathBusy: () => this.isSyncPathBusy(),
    showSyncModeBusyNotice: () => this.showSyncModeBusyNotice(),
    refreshSettings: () => {
      this.settingsTab?.refreshSyncState();
    },
    refreshStatusBar: () => this.updateStatusBar(),
  });
  /** 云端激活与切换控制器（刀 4 外移）；端口全是活读取闭包。 */
  readonly cloudActivationController = new CloudActivationController({
    getCloudSettings: () => this.cloudSettings,
    setCloudSettings: (next) => {
      this.cloudSettings = next;
    },
    getActivationFirstManualPending: () => this.activationFirstManualPending,
    setActivationFirstManualPending: (value) => {
      this.activationFirstManualPending = value;
    },
    getWebDavRuntime: () => this.webdavRuntime,
    setWebDavRuntime: (next) => {
      this.webdavRuntime = next;
    },
    isWebDavActive: () => this.isWebDavSyncActive(),
    getAuth: () => this.auth,
    getSyncExecutor: () => this.syncExecutor,
    getOneDrive: () => this.onedrive,
    getState: () => this.state,
    ensureStateLoaded: () => this.ensureStateLoaded(),
    hasCompletedSyncState: () => this.hasCompletedSyncState(),
    saveSyncSettings: () => this.saveSyncSettings(),
    isSyncPathBusy: () => this.isSyncPathBusy(),
    reloadStateForActiveBook: () => this.reloadStateForActiveBook(),
    refreshSettings: () => {
      this.settingsTab?.refreshSyncState();
    },
    showSyncBusyHint: () => this.showSyncBusyHint(),
    showSyncModeBusyNotice: () => this.showSyncModeBusyNotice(),
    notifyOneDriveActivationFailed: () => {
      this.noticeCenter?.show({
        key: "onedrive-activation-failed",
        message: this.i18n.t("settings.cloudConfig.saveFailed"),
        priority: NOTICE_PRIORITY.attention,
      });
    },
    getApp: () => this.app,
    getI18n: () => this.i18n,
    getDiag: () => this.diag,
    readCapabilityProfile: () =>
      this.webDavConnectionController.readWebDavCapabilityProfile(),
    writeCapabilityProfile: (profile) =>
      this.webDavConnectionController.writeWebDavCapabilityProfile(profile),
    reportSyncUnavailable: (error) =>
      this.webDavConnectionController.reportWebDavSyncUnavailable(error),
    getPluginVersion: () => this.manifest.version,
    applyLanAccelerationRuntime: () =>
      this.lanController.applyAccelerationRuntime(),
    applyLanSourceOwnership: () => this.lanController.applySourceOwnership(),
  });
  /** 状态栏与 Ribbon 呈现控制器（刀 4 外移）；端口全是活读取口。 */
  readonly statusRibbonController = new StatusRibbonController({
    getStatusBarEl: () => this.statusBarEl,
    getState: () => this.state,
    getProgressStore: () => this.progressStore,
    getI18n: () => this.i18n,
    getSyncExecutor: () => this.syncExecutor,
    getAuth: () => this.auth,
    isStateLoaded: () => this._stateLoaded,
    isAutoSyncPaused: () => this.autoSyncPaused,
    getOpLock: () => this.opLock,
    opHolderStatusKey: (lock) => this.opHolderStatusKey(lock),
    isSyncEntryInProgress: () => this.isSyncEntryInProgress,
    refreshSettingsSyncState: () => this.refreshSettingsSyncStateSoon(),
    shouldShowPendingLocalChanges: () => this.shouldShowPendingLocalChanges(),
    activeCloudReadiness: () => this.activeCloudReadiness(),
    getLocalOnlyEntryCount: () => this.getLocalOnlyEntryCount(),
    getMutationRecoveryDisplayState: () =>
      this.getMutationRecoveryDisplayState(),
  });
  /** 设置页「规则」行的已读记忆（本设备；清空该字段即恢复显示）。 */
  acknowledgedRules: string[] = [];
  private opLock: string | null = null;
  /** 冲突批量在飞方向（null＝空闲）。自动同步只对这条批量让路；侧栏据此恢复
   *  加载态。 */
  private conflictBatchDirection: "local" | "remote" | null = null;
  /** 入口只读准备期的取消范围（2026-10-10 R1）：非空＝armed，期间两个云端仓库
   *  检测可被「取消同步」中止；进入弹框/写事务前清空（见 endEntryCancellation）。 */
  private entryCancelController: AbortController | null = null;
  /** 本会话已答过首同步入口询问（RS 迁移、新建/加入）：按库名＋账号记，
   *  计划生成时置位；换库名、重置或退出登录即失效。纯内存，不落盘。 */
  private firstSyncEntryAnswered: { vaultName: string; accountId: string; firstScope?: "existing" | "fresh" } | null = null;
  /** 本会话已经提示过（模态或 Notice）；检测失败不置位，下一轮可重试。 */
  private vaultCloudClientWarningShown = false;
  /** 本设备「今日不再提醒」的本地日期；空串＝未设置。 */
  private vaultCloudClientWarningSnoozeDate = "";
  /** 卸载即置位：晚到的 onLayoutReady 回调（vault 监听挂载）据此退场。 */
  private unloaded = false;
  private deferredSettingsMutations: Array<{
    started: boolean;
    cancelled: boolean;
    run: () => Promise<void>;
    resolve: () => void;
    reject: (error: unknown) => void;
  }> = [];
  private deferredSettingsMutationTimer: TimeoutHandle | null = null;
  private autoSyncTimer: IntervalHandle | null = null;
  private descendantFileReconstructionTimer: TimeoutHandle | null = null;
  private descendantFileReconstructionFailures = 0;
  private readonly autoSyncDirtyHint = new AutoSyncDirtyHint(
    () => this.runAutomaticSync("dirty"), LOCAL_DIRTY_DEBOUNCE_MS,
  );
  /**
   * 「待同步」的事实层（2026-11-29）：自动通道关闭时也要能记住本机改过。
   * 与 `autoSyncDirtyHint` 不同，它不受自动同步设置门控；落盘值让重启后
   * 仍能说出"改过但没同步"。
   */
  private readonly localChangeWatermark = new LocalChangeWatermark();
  /** Paths this plugin is changing itself; see `SelfLocalOperations`. */
  private readonly selfLocalOperations =
    new SelfLocalOperations(EasySyncPlugin.SELF_LOCAL_EVENT_TTL_MS);
  private static readonly SELF_LOCAL_EVENT_TTL_MS = 30_000;
  /** Busy-retry wheel for this session's single startup round: the first
   *  attempt fires as soon as auth and state are both ready, and hands further
   *  attempts here when the sync surface is busy (same semantics as the local
   *  change hint, but with its own one-shot intent). */
  private readonly startupSyncRetryHint = new AutoSyncDirtyHint(
    () => this.runAutomaticSync("startup"),
  );
  private startupSyncAuthSettled = false;
  private startupSyncStateSettled = false;
  private startupSyncDispatched = false;
  private readonly mutationRecoveryScheduler = new MutationRecoveryScheduler(
    () => this.runScheduledMutationRecovery(),
    () => {
      void this.handleMutationRecoveryBudgetExhausted();
    },
    Math.random,
    (snapshot) => {
      void this.handleMutationRecoverySchedulerState(snapshot);
    },
  );
  private mutationRecoveryBlockReason: MutationRecoveryBlockReason | null = null;
  private v2StateReloadInFlight = false;
  private v2StateReloadAttempts = 0;
  private v2StateReloadRetryTimer: TimeoutHandle | null = null;
  /** One automatic continuation after a state reload settles a transient IndexedDB failure. */
  private readonly stateReloadRetryHint = new AutoSyncDirtyHint(() => this.runAutomaticSync("state-reload-recovery"), 1_000);
  private readonly localHintCaptureGate = new LocalHintCaptureGate();
  private statusBarEl: HTMLElement | null = null;
  private mobileStatusBarObserver: MutationObserver | null = null;
  private mobileStatusBarResizeHandler: (() => void) | null = null;
  private mobileStatusBarRecomputeTimer: TimeoutHandle | null = null;
  private mobileStatusBarLayoutRef: EventRef | null = null;
  private mobileStatusBarLayoutRetryArmed = false;
  /** Delayed "migration completed" notice; cleared on unload so a queued
   *  reminder cannot surface after the plugin is gone. */
  private rsMigrationCompletionNoticeTimer: TimeoutHandle | null = null;
  private settingsTab: EasySyncSettingTab | null = null;
  /** 登录页云盘容量 chip 的内存缓存（按账号键控；不落盘，见 drive-quota.ts）。 */
  private readonly driveQuotaCache = new DriveQuotaCache();
  /** Status-bar-driven settings repaint limiter: skip hidden pages entirely
   *  and coalesce visible ones to one repaint per second. */
  private settingsSyncRefreshTimer: TimeoutHandle | null = null;
  private settingsSyncRefreshAt = 0;
  private stateLoadPromise: Promise<void> | null = null;
  private readonly operationLifecycle = new OperationLifecycle();
  private readonly startupPerformance = new StartupPerformanceTracker();
  private communityPluginInventoryRevision = 0;
  private communityPluginInventoryRefreshTimer: TimeoutHandle | null = null;
  private communityPluginLocalReconciliationTimer: TimeoutHandle | null = null;
  private readonly communityPluginInventoryRevisionListeners = new Set<
    (revision: number) => void
  >();
  private communityPluginLocalReconciliationQueue: Promise<void> =
    Promise.resolve();
  private readonly pendingCommunityPluginReconciliationIds =
    new Map<string, number>();
  private communityPluginReconciliationToken = 0;
  private communityPluginReconciliationRetryOnLockRelease = false;
  private communityPluginParticipation:
    DeviceCommunityPluginParticipationV1 | null = null;
  private communityPluginParticipationInitializationPromise:
    Promise<DeviceCommunityPluginParticipationV1 | null> | null = null;
  private communityPluginParticipationOperationSequence = 0;
  /**
   * Platform/name facts cached during the round-end reconcile for pending
   * adoption rows. Filled from the round's fresh catalog and observations;
   * entries stay until the next reconcile (missing after a restart resolves
   * on the first settled round).
   */
  private communityPluginAdoptionPlatformFacts = new Map<
    string,
    { name: string | null; isDesktopOnly: boolean | null }
  >();
  private remoteCommunityPluginCatalogRefreshPromise:
    Promise<RemoteCommunityPluginCatalogV1 | null> | null = null;
  /** One in-flight manager-open display-facts probe; concurrent opens share it. */
  private communityPluginDisplayNamesPromise: Promise<void> | null = null;
  /** Consecutive catalog refresh failures since the last success (memory
   *  only; the persisted catalog keeps its own `lastRefreshFailedAt`). */
  private communityPluginCatalogRefreshConsecutiveFailures = 0;
  private communityPluginCatalogLastRefreshFailureAt = 0;

  /** Set to true after state.load() completes. Public so settings-tab
   *  can guard the "Reset" button with it. */
  _stateLoaded = false;

  // ---- Operation Lock ----

  /** Acquire the shared operation lock. Returns null on success, or the
   *  holder's operation name if already held. */
  private acquireOpLock(operation: string): string | null {
    if (this.opLock !== null) return this.opLock;
    this.opLock = operation;
    // The held window (reset preflight crawl, settings commit) runs with no
    // round and no other bar-refresh trigger, so the occupied phrase must be
    // rendered here — waiting for an unrelated refresh leaves the bar on its
    // pre-lock copy for the whole window (2026-09-20 回填实测).
    this.updateStatusBar();
    // 侧栏同样从这一份事实读「同步入口占用」（检测/准备期），所以它的重绘
    // 时机也挂在这里——只刷状态栏会让面板停在点同步前的样子（2026-10-10）。
    this.syncView?.render();
    return null;
  }

  private releaseOpLock(): void {
    this.opLock = null;
    this.updateStatusBar();
    this.syncView?.render();
    this.retryCommunityPluginLocalReconciliationIfIdle();
    this.drainDeferredSettingsMutations();
  }

  /** Status-bar phrase for one held-lock moment. The lock holder must be
   *  visible while every side action bounces off the busy gateway — an idle
   *  bar next to "another operation" notices is how the 2026-09-20 dead-end
   *  window looked from the outside. */
  private opHolderStatusKey(holder: string) {
    switch (holder) {
      // 同步持有者说现役「同步中…」：默认句「其他操作进行中」会被读成"别的
      // 操作占着"，而这正是用户自己点的同步（2026-10-10）。
      case "sync": return "status.syncing";
      case "reset": return "status.occupiedReset";
      case "sync-path-settings": return "status.occupiedPathSettings";
      case "community-plugin-participation":
        return "status.occupiedPluginCheck";
      case "logout": return "status.occupiedLogout";
      default: return "status.occupied";
    }
  }

  /** User-facing holder name shared by the busy notice and the diagnostic
   *  report (single mapping for both surfaces). */
  private opHolderNameKey(holder: string) {
    switch (holder) {
      case "sync": return "opHolder.sync";
      case "reset": return "opHolder.reset";
      case "sync-path-settings": return "opHolder.pathSettings";
      case "community-plugin-participation": return "opHolder.pluginCheck";
      case "logout": return "opHolder.logout";
      default: return "opHolder.other";
    }
  }

  /** Whether a sync round / side action currently blocks sync-path settings
   *  commits (the same conditions the commit guards reject with "busy"). */
  private isSyncPathBusy(): boolean {
    return this.opLock !== null
      || this.syncExecutor?.hasActivityInFlight === true;
  }

  /**
   * User-initiated sync-path settings mutations (manager toggles, adoption
   * download) must never bounce off an in-flight round: while the commit
   * guards would reject with "busy", the mutation waits here and applies in
   * order once sync is idle again (2026-09-09 卡手反馈). The queue is
   * in-memory on purpose — the toggled row stays pending until the commit
   * lands, and a restart simply shows the truthful (unchanged) state.
   *
   * Returns a `cancel()` handle (2026-09-09 反悔拍板): cancelling a
   * still-queued mutation settles its promise without running it, so the
   * manager row can revert; once the mutation started applying, cancel is a
   * no-op returning false (the commit then lands normally). The idle fast
   * path has nothing to cancel and returns false as well. `isQueued()`
   * distinguishes "waiting for sync to go idle" from "applying now" so the
   * manager row only renders the queued affordance for the former.
   */
  runSettingsMutationWhenSyncIdle(
    run: () => Promise<void>,
  ): DeferredSettingsMutationHandle {
    // One async hop for both paths. A run that returns a non-promise, or that
    // throws synchronously, must still reach the drain as a promise: the drain
    // removes an item from the queue before awaiting it, so an escape here
    // would drop that settings change for good and leave its row loading.
    const execute = async (): Promise<void> => {
      await run();
    };
    if (!this.isSyncPathBusy()) {
      return Object.assign(execute(), {
        cancel: () => false,
        isQueued: () => false,
      });
    }
    let resolveGate!: () => void;
    let rejectGate!: (error: unknown) => void;
    const gate = new Promise<void>((resolve, reject) => {
      resolveGate = resolve;
      rejectGate = reject;
    });
    const item = {
      started: false,
      cancelled: false,
      run: () => {
        item.started = true;
        if (item.cancelled) return Promise.resolve();
        return execute();
      },
      resolve: () => resolveGate(),
      reject: (error: unknown) => rejectGate(error),
    };
    this.deferredSettingsMutations.push(item);
    this.armDeferredSettingsMutationRecheck();
    const promise = gate as DeferredSettingsMutationHandle;
    promise.cancel = () => {
      if (item.started || item.cancelled) return false;
      item.cancelled = true;
      resolveGate();
      return true;
    };
    promise.isQueued = () => !item.started;
    return promise;
  }

  private armDeferredSettingsMutationRecheck(): void {
    if (this.deferredSettingsMutationTimer !== null) return;
    this.deferredSettingsMutationTimer = compatSetTimeout(() => {
      this.deferredSettingsMutationTimer = null;
      this.drainDeferredSettingsMutations();
    }, DEFERRED_SETTINGS_MUTATION_RECHECK_MS);
  }

  private drainDeferredSettingsMutations(): void {
    const next = this.deferredSettingsMutations.shift();
    if (!next) return;
    if (this.isSyncPathBusy()) {
      this.deferredSettingsMutations.unshift(next);
      this.armDeferredSettingsMutationRecheck();
      return;
    }
    void next.run().then(next.resolve, next.reject).finally(() => {
      this.drainDeferredSettingsMutations();
    });
  }

  // ---- Lifecycle ----

  async onload(): Promise<void> {
    if (this.platformFacts.isAndroidApp && typeof document !== "undefined") {
      document.body.classList.add(EASY_SYNC_ANDROID_CLASS);
    }
    this.startupPerformance.begin(
      this.platformFacts.isMobileApp ? "mobile" : "desktop",
    );
    this.startupPerformance.setHostFacts({
      apiVersion,
      pluginVersion: this.manifest.version,
      visibilityAtOnload:
        typeof document === "undefined" ? "" : document.visibilityState,
    });
    this.startupPerformance.markStage("onload:begin");
    this.diag.log("lifecycle", "====== onload start ======");
    this.diag.log(
      "lifecycle",
      `structuredClone implementation: ${structuredCloneImplementation}`,
    );
    this.diag.setAdapter(this.app.vault.adapter, getConfigDir(this.app.vault));

    // ════ ① Fast init (all synchronous / negligible I/O) ════

    const lang = I18n.detectLanguage(this.app as unknown as { vault: { getConfig(key: string): string } });
    this.i18n = new I18n(lang);
    this.startupPerformance.markStage("onload:i18n");
    // Start the settings read now (the I/O overlaps every registration below)
    // but do not await it: onload is the host's plugin-load phase, and the
    // official load-time guide keeps data reads out of it. Consumers that
    // decide from settings await `ensureSettingsLoaded()` first.
    void this.beginSettingsLoad();
    this.startupPerformance.markStage("onload:settings-kickoff");

    // ════ ② Auth (create, register callback, then background-init) ════

    const authBrowser = createAuthBrowserLauncher({
      isDesktopApp: this.platformFacts.isDesktopApp,
    });
    const authCtx: AuthPluginContext = {
      secretStorage: {
        set: (key, value) => this.saveSecret(key, value),
        get: (key) => this.loadSecret(key),
        remove: (key) => this.removeSecret(key),
      },
      registerProtocolHandler: (action, handler) => {
        this.registerObsidianProtocolHandler(action, handler);
      },
      openUrl: authBrowser.openUrl.bind(authBrowser),
      // User profile cache: avoid network call on every cold start
      profileCache: {
        get: async () => {
          // Startup-only read of two primitive fields: take the shared cache
          // instead of paying a whole-object clone on the cold path.
          const data = await this.readPluginDataSnapshot();
          const cached = data?.[KEY_PROFILE_CACHE];
          if (!isRecord(cached)) return null;
          return typeof cached.displayName === "string" && typeof cached.accountId === "string"
            ? {
              displayName: cached.displayName,
              // Caches written before the account name existed simply have none.
              accountName: typeof cached.accountName === "string" ? cached.accountName : "",
              accountId: cached.accountId,
            }
            : null;
        },
        set: async (profile) => {
          await this.updatePluginData((data) => {
            data[KEY_PROFILE_CACHE] = profile;
          });
        },
        clear: async () => {
          await this.updatePluginData((data) => {
            delete data[KEY_PROFILE_CACHE];
          });
        },
      },
      // Verified-account binding: vault-local, account id + random lineage
      // label. The refresh token stays in SecretStorage and never enters here.
      accountBinding: {
        get: async () => {
          const data = await this.readPluginDataSnapshot();
          const value = data?.[KEY_ACCOUNT_CREDENTIAL_BINDING];
          return isAccountCredentialBindingV1(value) ? value : null;
        },
        set: async (binding) => {
          await this.updatePluginData((data) => {
            data[KEY_ACCOUNT_CREDENTIAL_BINDING] = binding;
          });
        },
        clear: async (expectedCredentialId?: string) => {
          await this.updatePluginData((data) => {
            const current = data[KEY_ACCOUNT_CREDENTIAL_BINDING];
            if (expectedCredentialId) {
              if (!isAccountCredentialBindingV1(current)) return;
              if (current.credentialId !== expectedCredentialId) return;
            }
            delete data[KEY_ACCOUNT_CREDENTIAL_BINDING];
          });
        },
      },
      // Durable vault identity for the one-time legacy bootstrap. Read-only
      // and synchronous: an unloaded state yields empty values and the
      // bootstrap stays off.
      vaultIdentity: {
        // The legacy bootstrap trusts the durable vault identity only when the
        // account binding and the loaded sync scope agree; an inconsistent or
        // not-yet-loaded state yields no identity and keeps the session closed.
        getBoundAccountId: () => {
          const bound = this.state?.boundAccountId ?? "";
          const scopeAccount = this.state?.remoteScope?.accountId ?? "";
          return bound && scopeAccount && bound === scopeAccount ? bound : null;
        },
        getBoundDriveId: () => this.state?.remoteScope?.driveId ?? null,
      },
      diag: this.diag,
    };
    this.auth = new AuthModule(authCtx, (key, params) => this.i18n.t(key, params));
    // Foreground verification retries are lifecycle-driven; a hidden page
    // leaves the chain parked until the host brings it back.
    this.auth.setVerificationRetryActive(document.visibilityState !== "hidden");

    // CRITICAL: register callback BEFORE initialize() so UI updates
    // when the background token refresh completes
    this.auth.onStateChange(() => {
      this.updateStatusBar();
      this.syncView?.render();
      this.settingsTab?.refreshAuthState();
      // F3-c：已确认「切回 OneDrive」的话，登录成功这一刻才真正切换。
      this.handleOneDriveActivationProgress();
      // /me binding can turn an earlier account-changed block into stale
      // evidence (the same account is back, or the block was written before
      // verification finished). Release it first, then let the ordinary
      // scheduler observe the remaining records.
      void this.resumeRecoveryAfterAccountVerification().finally(() => {
        this.requestMutationRecoveryObservation("auth-state");
      });
      this.requestDescendantFileReconstructionContinuation("auth-state");
    });

    // ════ ③ Scanner + state (no state load yet) ════

    let indexedDbVaultInstanceId =
      loadOrCreateIndexedDbVaultInstanceId(this.app);
    if (!indexedDbVaultInstanceId) {
      this.diag.warn(
        "state",
        "Vault-local IndexedDB namespace is unavailable; new selection is disabled and an existing binding will fail closed",
      );
    }

    const stateStore: PluginDataStore = {
      loadData: () => this.loadPluginData(),
      updatePluginData: (mutator) => this.updatePluginData(mutator),
      app: this.app,
      layoutMigrationStorage: this.app,
      manifest: this.manifest,
      // State diagnostics (incl. the W4 canonicalization probe) read this
      // channel; without it every `this.plugin.diag` site stays silent. The
      // store contract takes plain strings (no logger import), so the live
      // logger is narrowed here.
      diag: {
        warn: (category, message, detail) =>
          this.diag.warn(category as DiagCategory, message, detail),
        log: (category, message, detail) =>
          this.diag.log(category as DiagCategory, message, detail),
        isEnabled: (category) =>
          this.diag.isEnabled(category as DiagCategory),
      },
      // Read live instead of a construction-time snapshot: a reset-time
      // rotation (orphaned unreadable IndexedDB storage) must keep the
      // captured identity and the live read in agreement.
      get indexedDbVaultInstanceId() {
        return indexedDbVaultInstanceId ?? undefined;
      },
      ...(indexedDbVaultInstanceId
        ? {
            readIndexedDbVaultInstanceId: () =>
              readIndexedDbVaultInstanceId(this.app),
            rotateIndexedDbVaultInstanceId: () => {
              const rotated = rotateIndexedDbVaultInstanceId(this.app);
              if (rotated) indexedDbVaultInstanceId = rotated;
              return rotated;
            },
            createPublic113IndexedDbCandidateStore: (sourceStateDigest) => {
              // The identity is non-null inside this branch; the guard keeps
              // the fail-closed contract for any future reordering.
              if (!indexedDbVaultInstanceId) {
                throw new Error(
                  "IndexedDB Vault instance identity is unavailable",
                );
              }
              return new IndexedDbPublic113StateStore(
                public113IndexedDbDatabaseName(
                  indexedDbVaultInstanceId,
                  sourceStateDigest,
                ),
              );
            },
            createStateV2IndexedDbActiveStore: (databaseId, recovery) =>
              new StateV2IndexedDbActiveStore(databaseId, recovery),
            createRemoteScopeRecoveryEvidenceStore: (vaultInstanceId) =>
              new IndexedDbRemoteScopeRecoveryEvidenceStore(vaultInstanceId),
          }
        : {}),
    };
    // F1 云端分账的账本目录是**动态**接缝：StateManager 每次读写 sidecar 都
    // 问一次「此刻活动的是哪一本账」。这里必须用 getter 转发而不是传快照——
    // 切换云端后 `reloadStateForActiveBook` 会重跑 `state.load()`，那一次读盘
    // 必须落到新账本的目录；构造期快照会让 WebDAV 继续读写 OneDrive 的 V2
    // envelope，首轮同步随即以「scope 与已提交 envelope 不一致」整轮拒绝。
    Object.defineProperty(stateStore, "activeCloudBookDirectory", {
      get: () => this.activeCloudBookDirectory,
      enumerable: true,
    });
    this.state = new StateManager(stateStore);
    // Reset circuit breakers on fresh OAuth login — old failures may
    // be due to stale auth scope and are no longer predictive.
    authCtx.onFreshLogin = () => {
      void this.state!.resetCircuitBreakers().catch((error) => {
        // The diagnostic report serializes a raw Error as `{}` (F14).
        this.diag.warn(
          "state",
          "failed to reset circuit breakers after fresh login",
          error instanceof Error
            ? `${error.name}: ${error.message}`
            : String(error),
        );
      });
      void this.offerPostLoginRepositoryNotices();
    };
    // Loaded in the background after UI registration so Ribbon state is accurate.

    // The manifest tells the host where this install actually lives. A manual
    // install may use a folder name that is not `easy-sync`; the scanner must
    // treat that real directory as EasySync's own, or its `data.json` becomes
    // an ordinary sync-scoped file and every plan review write invalidates the
    // plan that was just reviewed.
    this.scanner = new LocalScanner(
      this.app.vault,
      undefined,
      this.manifest.id,
      this.manifest.dir,
    );
    this.scanner.setDiag(this.diag);
    // Settings are still loading in the background (kicked off before the
    // scanner existed): apply the values known so far so the scanner starts
    // with a complete config. The settings read re-applies the real values
    // once it settles, so this is not the only restore point.
    this.applySyncPathSettings();
    this.applyMaxFileSize();
    this.onedrive = new OneDriveClient(
      () => this.auth!.getAccessToken(),
      this.diag,
      getConfigDir(this.app.vault),
      this.manifest.id,
      this.platformFacts,
    );
    this.vaultNameFollowing = new VaultNameFollowingController(
      this.onedrive, () => this.app.vault.getName(),
      createVaultNameLocalStateStore(() => this.readPluginDataSnapshot(),
        (mutator) => this.updatePluginData(mutator)));
    // S4: the diagnostics recorder and the (default-off) runtime gate are
    // installed before any sync can start; the settings read re-applies them.
    this.onedrive.setLanDiagnostics?.(this.lanDiagnostics);
    this.lanController.applyAccelerationRuntime();
    this.syncExecutor = new SyncExecutor(
      this.onedrive,
      this.scanner,
      this.state,
      this.app.vault.getName(),
      this.i18n,
      this.progressStore,
      this.diag,
      this.app.fileManager,
      () => {
        this.updateStatusBar();
        // 侧栏动作的字节进度也按每块触发：同样只走轻量数字补丁。
        this.syncView?.renderProgress();
        // Same visible-page/1s gate as the status-bar path: this callback
        // fires per transport chunk, and a hidden settings page must not be
        // rebuilt for each one.
        this.refreshSettingsSyncStateSoon();
      },
      this.operationLifecycle,
      this.noticeCenter,
      this.platformFacts,
      (path, event) => this.noteSelfLocalPath(path, event),
    );
    this.syncExecutor.setAutomaticHandlingPolicy(this.automaticHandlingPolicy);
    this.syncExecutor.setSyncDirection(this.syncDirection);
    this.syncExecutor.setCommunityPluginSyncPolicy(
      this.getEffectiveCommunityPluginSyncPolicy(),
    );
    this.syncExecutor.setVaultNameFollowing(this.vaultNameFollowing);
    this.startupPerformance.markStage("onload:core-ready");

    // ════ ④ Register UI (Obsidian is usable from here on) ════

    this.settingsTab = createEasySyncSettingTab(this);
    this.addSettingTab(this.settingsTab);
    this.registerView(
      SYNC_VIEW_TYPE,
      (leaf: WorkspaceLeaf) => new EasySyncSyncView(leaf, this, this.platformFacts),
    );
    this.registerEvent(this.app.workspace.on(
      "layout-change",
      () => this.refreshSyncNoticeVisibility(),
    ));
    this.registerEvent(this.app.workspace.on(
      "active-leaf-change",
      () => this.refreshSyncNoticeVisibility(),
    ));
    const ribbonEl = this.addRibbonIcon(
      "cloud",
      this.i18n.t("syncView.title"),
      () => this.handleRibbonClick(),
    );
    this.statusRibbonController.attachRibbon(ribbonEl);
    this.statusBarEl = this.addStatusBarItem();
    this.initStatusBar();
    this.updateStatusBar(); // Shows "Connecting…" while auth initializes
    // Mobile status-bar visibility is a persisted setting; it is applied by
    // the settings-load continuation (a default flip here would flash the bar
    // for users who turned it off).
    this.addCommand({
      id: "start-sync",
      name: this.i18n.t("command.syncNow"),
      // Same glyph as the ribbon's "syncing" state (RIBBON_STATUS_ICONS.syncing):
      // the command is the manual form of exactly that action.
      icon: "refresh-cw",
      callback: () => {
        void this.startManualSync();
      },
    });
    this.addCommand({
      id: "show-detail",
      name: this.i18n.t("command.showDetail"),
      // activateSyncView opens the view in the left sidebar (getLeftLeaf).
      icon: "panel-left",
      callback: () => {
        void this.activateSyncView();
      },
    });
    this.registerRecoveryUi();
    this.startupPerformance.markUiReady();

    // First layout-ready callback: record the host wait separately from the
    // plugin's own onload segment. Push-only, guarded against a late callback
    // after unload; it never awaits anything.
    this.app.workspace.onLayoutReady(() => {
      if (this.unloaded) return;
      this.startupPerformance.markLayoutReady();
    });

    // Update reminder: prompt-only, silent, 24h-throttled check at the
    // startup tail (方案单 20260915-0025 §四 检查层). Registered separately
    // from the auth chain so neither can fail the other.
    this.app.workspace.onLayoutReady(() => {
      // The check's throttle bookkeeping comes from the settings read; wait
      // for it so a slow cold read cannot degrade into "due" and refetch.
      void this.ensureSettingsLoaded()
        .then(() => {
          // M1: the settings read can outlive the plugin; a late continuation
          // must not fetch, render, or re-arm the 24h timer on a dead instance.
          if (this.unloaded) return;
          // The reminder can show from persisted lastKnownLatest before the
          // network round runs; read the installed copy first so an update
          // that landed while Obsidian was closed never flashes the row.
          this.refreshInstalledManifestVersion(true);
          this.runUpdateCheckFlow({ coldStart: true });
        })
        .catch(() => undefined);
    });

    // 文件列表投影：动态导入，不占启动闭包。生命周期（布局就绪安装、布局
    // 变化重装、行内容变化重投）由投影自己的控制器承接。
    this.cloudOnlyController.registerWorkspaceLifecycle(this);

    // ════ ⑤ Background auth init + state load ════    // Official load-time guide: heavy startup work belongs in onLayoutReady,
    // which runs only after Obsidian finishes loading. Deferring keeps the
    // envelope materialization from competing with Obsidian's own layout
    // rendering for the main thread during the interaction-blocked loading
    // phase, so the app becomes usable sooner.
    this.app.workspace.onLayoutReady(() => {
      this.startupPerformance.markStage("auth:start");
      void this.auth!.initialize()
        .then(() => {
          // M1: unload during background auth init — do not settle readiness,
          // schedule joins, or arm the startup sync round on a dead instance.
          if (this.unloaded) return;
          const authState = this.auth?.authState;
          this.startupPerformance.markAuthReady({
            outcome: "ready",
            loggedIn: authState?.isLoggedIn === true,
            accountVerified:
              typeof authState?.accountId === "string"
              && authState.accountId.length > 0,
          });
          this.emitColdStartSummaryIfReady();
          this.schedulePersistedCommunityPluginJoinSync("auth-ready");
          this.noteStartupReadinessSettled("auth");
        })
        .catch((e) => {
          if (this.unloaded) return;
          this.startupPerformance.markAuthReady({
            outcome: "failed",
            loggedIn: false,
            accountVerified: false,
          });
          this.emitColdStartSummaryIfReady();
          this.diag.warn("lifecycle", "background auth init failed", e);
          // A failed auth init still settles the readiness pair: the startup
          // round then runs and is consumed as "not logged in" (runAutomaticSync),
          // which is the honest outcome — there is nothing to sync yet.
          this.noteStartupReadinessSettled("auth");
        });
      // onStateChange callback fires when complete → UI auto-refreshes
      this.startupPerformance.markStage("state:start");
      void this.ensureStateLoaded()
        .then(() => {
          // M1: state load can outlive the plugin (unload during cold start or
          // a cloud switch); drop every late continuation and timer.
          if (this.unloaded) return;
          const state = this.state;
          const block = state?.v2StateLoadRecoveryBlock ?? null;
          this.startupPerformance.markStateReady({
            outcome: "ready",
            activeV2: state?.isV2StateActive === true,
            authorityBlocked: block !== null,
            blockReason: block?.reason ?? null,
            remoteFiles: state?.remoteSnapshot.length ?? 0,
            remoteFolders: state?.remoteFolders.length ?? 0,
            mutationLedger: state?.mutationLedger.length ?? 0,
            pendingReview: state?.planReviewActive === true,
          });
          this.emitColdStartSummaryIfReady();
          this.updateStatusBar();
          // 文件列表投影在 onLayoutReady 就装好了，那时状态还没加载完，
          // `getRecords()` 只能拿到空表。状态就绪后必须重投一次，否则
          // 冷启动后已释放文件要等到某个无关的库事件才出现。
          this.cloudOnlyController.refreshExplorer();
          // 状态加载读的是上次提交的云端索引：重启期间发生的云端改名、
          // 或用户手动放回的文件，都要在列表读它之前先对齐记录。
          void this.cloudOnlyController.reconcileCloudOnlyRecords("state-loaded").then(() => {
            if (this.unloaded) return;
            // 记录族读不出来时不再停下来等用户点按钮：按基线+完整云端
            // 索引把所有候选补成仅云端记录，不下载。
            void this.cloudOnlyController.autoRecoverCloudOnlyRecords();
          });
          // Auth may bind /me before the state finishes loading; retry the
          // release here so a persisted account-changed block is not left
          // waiting for the next session.
          void this.resumeRecoveryAfterAccountVerification().finally(() => {
            this.requestMutationRecoveryObservation("state-loaded");
          });
          this.requestDescendantFileReconstructionContinuation("state-loaded");
          void this.scheduleCommunityPluginLocalReconciliation("state-loaded");
          this.schedulePersistedCommunityPluginJoinSync("state-loaded");
          this.noteStartupReadinessSettled("state");
          // Device-local maintenance is independent of sync authority. It is
          // deferred past the first paint and coalesced by StateManager, so a
          // first-launch scan never delays the UI or the startup sync.
          if (typeof this.state?.scheduleLocalStorageCleanup === "function") {
            this.state.scheduleLocalStorageCleanup("startup");
          }
        })
        .catch((e) => {
          if (this.unloaded) return;
          this.startupPerformance.markStateReady({
            outcome: "failed",
            activeV2: false,
            authorityBlocked: true,
            blockReason: "state-load-rejected",
            remoteFiles: 0,
            remoteFolders: 0,
            mutationLedger: 0,
            pendingReview: false,
          });
          this.emitColdStartSummaryIfReady();
          this.diag.warn("state", "background state load failed", e);
          // Deliberately NOT reporting state readiness here: with the state
          // load rejected there is nothing to plan against, and
          // `ensureStateLoaded` (awaited by the round) would keep re-throwing
          // the cached rejection, turning the busy-retry wheel into a 7s
          // failure loop. A failed load is owned by the self-heal path and by
          // the interval/manual rounds instead.
        });
    });

    // ════ ⑥ Auto-sync timer (skips until auth is ready) ════

    // Vault listeners attach in onLayoutReady (see the method comment): the
    // host's initialization calls `create` for every existing file, which must
    // not read as a local change.
    this.registerVaultLifecycleListeners();
    this.registerDomEvent(document, "visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        // Backgrounding can end in a hard kill before the batch window fires;
        // push the pending diagnostic lines to disk now (2026-10-13 F26).
        void this.diag.forceFlush();
        this.auth?.setVerificationRetryActive(false);
        return;
      }
      if (document.visibilityState === "visible") {
        this.auth?.setVerificationRetryActive(true);
        this.requestMutationRecoveryObservation("foreground");
        this.requestDescendantFileReconstructionContinuation("foreground");
        void this.scheduleCommunityPluginLocalReconciliation("foreground");
        this.schedulePersistedCommunityPluginJoinSync("foreground");
        // Returning to the app often follows an update outside it; re-read the
        // installed copy so the reminder retires without waiting for a reload.
        this.refreshInstalledManifestVersion(true);
        this.armUpdatePromptWatchIfVisible();
        // Device-code login: check the token endpoint immediately on return
        // instead of waiting for the next (possibly throttled) poll tick.
        void this.auth?.checkDeviceCodeNow();
        // Silent token refresh: recover a session whose token expired during
        // offline/sleep periods without waiting for the next sync round.
        void this.auth?.refreshNowIfNeeded();
        // A peer that wants to download writes its request at the start of its
        // own round; returning to this window is the best moment to look.
        this.lanController.pokeWatcher();
        // Mobile: establish the LAN channel before the next download instead
        // of starting the first file on the cloud while the handshake runs.
        // The desktop manager's prewarm() is a no-op.
        this.lanController.prewarm();
      }
    });
    this.registerDomEvent(window, "focus", () => {
      this.refreshInstalledManifestVersion(true);
      this.armUpdatePromptWatchIfVisible();
      this.auth?.setVerificationRetryActive(true);
      void this.auth?.checkDeviceCodeNow();
      void this.auth?.refreshNowIfNeeded();
      this.lanController.pokeWatcher();
    });
    // Layout changes are the host's cheapest "the surface under the user
    // changed" signal: closing a settings modal/page, revealing the sidebar or
    // returning from another view commonly lands here. Re-evaluate the row
    // without waiting for a sync round; the read is gated on the version facts
    // and costs nothing while no prompt can show.
    this.registerEvent(this.app.workspace.on("layout-change", () => {
      this.refreshInstalledManifestVersion(true);
      this.armUpdatePromptWatchIfVisible();
    }));
    // Any tap/click is a cheap re-arm for the mobile same-window update path:
    // the host updater is reached through taps, and the fast watch only lives
    // around this user activity instead of polling all day.
    this.registerDomEvent(document, "pointerdown", () => {
      this.armUpdatePromptWatchIfVisible();
    }, true);
    this.registerDomEvent(window, "online", () => {
      // Connectivity restored (e.g. laptop wake or network reconnection):
      // give the silent token refresh a fresh chance immediately, clearing
      // any transient backoff. The verification chain restarts as well.
      this.auth?.setVerificationRetryActive(true);
      void this.auth?.refreshNowIfNeeded(true);
      this.lanController.pokeWatcher();
      // Mobile: a network change is another good moment to establish the
      // channel before the next download; desktop remains a no-op.
      this.lanController.prewarm();
    });
    this.registerDomEvent(window, "offline", () => {
      // Mirror the online listener: the retry-pending presentation splits on
      // the system offline flag, so re-render the status bar immediately
      // instead of waiting for the next sync round.
      this.updateStatusBar();
    });
    // `startAutoSync()` runs from the settings-load continuation: its gates
    // read persisted interval/pause values, and arming timers from defaults
    // would briefly contradict the user's saved configuration.

    this.startupPerformance.markOnloadReturned();
    this.diag.log("lifecycle", "onload complete (auth initializing in background)");
  }

  // ════ 文件版本找回入口（文件菜单项＋命令） ════
  // 两个入口都打开同一个找回弹框，不带路径的进入总列表。
  // 菜单项只对文件出现（文件夹没有"版本"可找回），且不按 `source` 过滤——
  // 官方不枚举 source 值（桌面右键／更多选项／标签页头各不相同）。

  /** addSections 未进公开类型但长期是宿主声明分组位置的机制；宿主一旦
   *  收掉它，可选调用安全失效＝专属分组退回官方默认的沉底现状，不崩。 */
  private declareSection(section: string, menu: Menu): void {
    (menu as MenuWithSectionList).addSections?.([section]);
  }

  private registerRecoveryUi(): void {
    // Use the host's own CloudUpload glyph when it ships one, and register a
    // correctly-scaled fallback only when it does not. The previous version
    // registered a copy unconditionally under a private id, which shadowed the
    // host icon and rendered nothing: `addIcon` builds custom icons in a
    // 100×100 viewBox with no default paint, so a 24-unit Lucide path drew a
    // quarter-size black blob. Resolved once, at registration time.
    const releaseIconId = resolveCloudOnlyReleaseIconId({
      getIconIds,
      addIcon,
    });
    this.addCommand({
      id: "open-recovery",
      name: this.i18n.t("recovery.command"),
      // Same glyph as the file-menu entry that opens this same panel (main.ts,
      // `setIcon("history")` on recovery.menuItem): one action, one icon.
      icon: "history",
      callback: () => this.openRecoveryEntry(),
    });
    // Commands are the only entry until the file-list projection lands: a
    // released file has no row anywhere, so without these two the user could
    // not get it back at all.
    this.addCommand({
      id: "download-cloud-only-file",
      name: this.i18n.t("cloudOnly.command.download"),
      // Same glyph the file explorer paints on a row that is downloading.
      icon: "download",
      checkCallback: (checking) => {
        const path = this.cloudOnlyController.activeFileReleasedPath();
        if (!path) return false;
        if (!checking) this.cloudOnlyController.requestReleasedFileDownload(path);
        return true;
      },
    });
    this.addCommand({
      id: "download-all-cloud-only-files",
      name: this.i18n.t("cloudOnly.command.downloadAll"),
      // Bulk form of the row download above; the doubled-arrow glyph reads as
      // "many files" against the single-file `download`.
      icon: "cloud-download",
      checkCallback: (checking) => {
        // 可用性不来自抑制集（`DECISIONS` 2026-12-03.04）：记录不可信时抑制集
        // 是空的，而那条设备级说明行指的就是这条命令。它与抑制集解耦，才能
        // 在唯一需要它的场合可用。
        if (this.cloudOnlyController.cloudOnlyRecoveryCandidatePaths().length === 0) return false;
        if (!checking) void this.cloudOnlyController.downloadAllReleasedFiles();
        return true;
      },
    });
    this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => {
      if (!(file instanceof TFile) && !(file instanceof TFolder)) return;
      // 专属分组（不用官方 action 组）＝与系统动作分开、不混入宿主功能
      // （2026-10-20 用户拍板独立分组）。宿主文件菜单按分组名单渲染，名单外
      // 的分组名（只 setSection）会被追加到名单末尾沉底；addSections 把给定
      // 名单插进宿主名单中默认组（""）的位置——紧邻 danger 组（重命名/删除
      // 所在组）之前＝专属落到重命名/删除之上。
      this.declareSection("easy-sync", menu);
      if (file instanceof TFile) {
        menu.addItem((item) => {
          item
            .setTitle(this.i18n.t("recovery.menuItem"))
            .setIcon("history")
            .setSection("easy-sync")
            .onClick(() => this.openRecoveryEntry(file.path));
        });
      }
      // 释放入口的文件／文件夹两种形态共用同一套策略，落在控制器里：
      // 永远显示、不合格置灰写明原因，WebDAV 不提供（`2026-12-13` 拍板）。
      this.cloudOnlyController.addReleaseMenu(menu, file, this.state, releaseIconId);
    }));
  }

  /**
   * 找回弹框门面：只组装现役依赖（库适配器／插件目录／临时目录／同步状态／
   * 活动云端）并打开；一切读写都由弹框内部按用户动作发起。
   *
   * WebDAV 没有版本历史与回收站，不能再把 OneDrive 客户端交给弹框——否则
   * 用户会在 WebDAV 库里看到 OneDrive 的版本／回收站并试图恢复。这里改用
   * 只读的 WebDAV 云适配器（版本空、内容/恢复抛 capability-missing），并
   * 让弹框隐藏云端来源、只留本机留档与同步快照。
   */
  openRecoveryEntry(path?: string): void {
    void this.openRecoveryEntryAsync(path).catch((error) => {
      this.diag.warn(
        "execute",
        "open recovery entry failed",
        describeError(error),
      );
    });
  }

  private async openRecoveryEntryAsync(path?: string): Promise<void> {
    const state = this.state;
    if (!state) return;
    const webdav = this.isWebDavSyncActive();
    const cloud = webdav
      ? (await import("./cloud/webdav-recovery-cloud")).createWebDavRecoveryCloud()
      : this.onedrive;
    if (!cloud) return;
    const { pluginDir, tmpDir } = getEasySyncPaths(
      this.app.vault,
      this.manifest.id,
    );
    new RecoveryModal(this.app, {
      i18n: this.i18n,
      noticeCenter: this.noticeCenter,
      adapter: this.app.vault.adapter,
      pluginDir,
      tmpDir,
      state,
      cloud,
      ...(webdav ? { cloudRecoveryAvailable: false } : {}),
      ...(path === undefined ? {} : { path }),
    }, this.platformFacts).open();
  }

  // ════ Update reminder (方案单 20260915-0025) ════
  // Prompt-only update notice: this plugin never downloads or writes its own
  // bundle (host policy forbids self-install); it only surfaces a sidebar row
  // handing the user to Obsidian's own plugin update page. The reminder state
  // machine and its timers now live in `UpdateReminderController`; the methods
  // below keep the public wiring surface and delegate without changing order.

  /** Own-bundle downloads observed in the round currently executing. Reset
   *  when the round starts and consumed once at its end; the restart notice
   *  and the fast prompt refresh both read them. */
  private selfSyncBundleDownloadedThisRound = false;
  private selfSyncManifestDownloadedThisRound = false;
  /** Paths whose self-bundle download failed in the visible sync. A later
   *  internal pass may successfully settle the same path, so membership is
   *  removed on success; only paths still failed suppress the restart notice. */
  private selfSyncBundleFailedPathsThisRound = new Set<string>();

  /** Sidebar row model, or null when nothing should be shown. Single source
   *  of truth for both the body-mode gate and the row render. */
  getUpdatePromptState(): { latest: string; current: string } | null {
    return this.updateReminderController.getUpdatePromptState();
  }

  /** Force one disk re-read from the row's fast watch or a sync event. */
  refreshUpdatePromptFromDisk(): void {
    this.updateReminderController.refreshUpdatePromptFromDisk();
  }

  openUpdatePage(): void {
    this.updateReminderController.openUpdatePage();
  }

  ensureUpdateNotes(latest: string): UpdateNotesDisplayState {
    return this.updateReminderController.ensureUpdateNotes(latest);
  }

  retryUpdateNotes(latest: string): void {
    this.updateReminderController.retryUpdateNotes(latest);
  }

  snoozeUpdateReminder(choice: "snooze" | "skipVersion"): void {
    this.updateReminderController.snoozeUpdateReminder(choice);
  }

  private runUpdateCheckFlow(options: { coldStart?: boolean } = {}): void {
    this.updateReminderController.runUpdateCheckFlow(options);
  }

  private refreshInstalledManifestVersion(force = false): void {
    this.updateReminderController.refreshInstalledManifestVersion(force);
  }

  private armUpdatePromptWatchIfVisible(): void {
    this.updateReminderController.armUpdatePromptWatchIfVisible();
  }

  private stopUpdatePromptWatch(): void {
    this.updateReminderController.stopUpdatePromptWatch();
  }

  onunload(): void {
    if (typeof document !== "undefined") {
      document.body.classList.remove(EASY_SYNC_ANDROID_CLASS);
    }
    // The projection patches host methods, so it must be restored before
    // anything else can observe a half-removed plugin.
    this.cloudOnlyController.unload();
    this.cloudActivationController.dispose();
    this.unloaded = true;
    this.updateReminderController.dispose();
    this.startupPerformance.cancel();
    this.diag.log("lifecycle", "unloading");
    this.lanController.unload();
    if (this.syncExecutor) {
      this.syncExecutor.invalidateLifecycle("unload");
    } else {
      this.operationLifecycle.invalidate("unload");
    }
    // Sever the UI gateway immediately. The invalidated executor object stays
    // alive only for already-captured async work to drain safely.
    this.syncExecutor = null;
    this.vaultNameFollowing = null;
    this.communityPluginInventoryRevisionListeners.clear();
    this.pendingCommunityPluginReconciliationIds.clear();
    this.communityPluginReconciliationRetryOnLockRelease = false;
    this.deferredSettingsMutations.splice(0).forEach((mutation) => {
      mutation.reject(
        new Error("EasySync unloaded before the queued settings mutation ran"),
      );
    });
    compatClearTimeout(this.deferredSettingsMutationTimer);
    this.deferredSettingsMutationTimer = null;
    compatClearTimeout(this.communityPluginInventoryRefreshTimer);
    this.communityPluginInventoryRefreshTimer = null;
    compatClearTimeout(this.communityPluginLocalReconciliationTimer);
    this.communityPluginLocalReconciliationTimer = null;
    compatClearTimeout(this.v2StateReloadRetryTimer);
    this.v2StateReloadRetryTimer = null;
    compatClearTimeout(this.scopeCrossingPromptTimer);
    this.scopeCrossingPromptTimer = null;
    compatClearTimeout(this.settingsSyncRefreshTimer);
    this.settingsSyncRefreshTimer = null;
    this.stopAutoSync();
    this.auth?.dispose();
    this.cancelDescendantFileReconstructionContinuation();
    this.disableMobileStatusBar();
    this.statusRibbonController.clearSuccessTimer();
    compatClearTimeout(this.rsMigrationCompletionNoticeTimer);
    this.rsMigrationCompletionNoticeTimer = null;
    this.syncPanelController.unload();
    this.statusRibbonController.cancelPendingStatusFrame();
    this.noticeCenter.dispose();
    void this.state?.close().catch(() => undefined);
    void this.diag.dispose().catch(() => undefined);
    // Auth token stays in SecretStorage across sessions
  }

  /**
   * Vault lifecycle listeners attach only once the workspace is ready.
   *
   * Obsidian's vault initialization calls `create` for every existing file
   * (official load-time guide, "Listening to `vault.on('create')`"). Attached
   * in `onload`, that host init flood read as local modifications and scheduled
   * an auto-sync round on every cold start (archived design 20260802-103406
   * §4.5/§6.1「Vault 初始化 create 洪峰不形成 dirty hint」；宿主实测 2026-10-14：
   * 静态库冷启动 onload 后 43ms 即打出 dirty hint）。`onLayoutReady` runs
   * immediately when the layout is already ready, so plugin reload / late
   * enable keep the previous timing. The unload gate keeps the "unload cleans
   * every resource" invariant for a callback that runs after teardown.
   */
  private registerVaultLifecycleListeners(): void {
    this.app.workspace.onLayoutReady(() => {
      if (this.unloaded) return;
      this.registerEvent(this.app.vault.on("create", (file) => {
        this.handleLocalVaultChange(file, "create");
      }));
      this.registerEvent(this.app.vault.on("modify", (file) => {
        this.handleLocalVaultChange(file, "modify");
      }));
      this.registerEvent(this.app.vault.on("delete", (file) => {
        void this.handleLocalVaultDelete(file);
      }));
      this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
        void this.handleLocalVaultRename(file, oldPath);
      }));
    });
  }

  // ---- Public API for UI callbacks ----

  get syncView(): EasySyncSyncView | null {
    const leaf = this.syncPanelController.primarySyncViewLeaf();
    if (!leaf) return null;
    const view = leaf.view as unknown as Partial<EasySyncSyncView>;
    // Hot reload can leave an old ItemView instance without the new prototype.
    return typeof view.render === "function" ? view as EasySyncSyncView : null;
  }

  /** Open the sync detail view in the left sidebar */
  async activateSyncView(): Promise<void> {
    return await this.syncPanelController.activateSyncView();
  }

  /**
   * Settings-page entry to the sync panel.
   *
   * Desktop: the 1.13+ settings surface is its own window in front of the main
   * window, so close it first — revealing the panel while settings still covers
   * the main window reads as a no-op (2026-11-10 user feedback; same order as
   * OpenPlug's settings entry comment).
   *
   * Mobile: the settings surface is a full-screen modal too, but reveal first
   * and close after. The drawer opens behind the modal; closing first shows a
   * frame of empty workspace before the panel appears (2026-10-09 real-device
   * feedback). `activateSyncView` still reveals and focuses the panel.
   */
  async openSyncPanelFromSettings(): Promise<void> {
    if (this.platformFacts.isMobile) {
      await this.activateSyncView();
      this.closePluginSettings();
      return;
    }
    this.closePluginSettings();
    await this.activateSyncView();
  }

  /** 打开 WebDAV 配置弹窗（C3 入口）；实现已迁 `WebDavConnectionController`。 */
  async openWebDavConfig(): Promise<void> {
    return await this.webDavConnectionController.openWebDavConfig();
  }

  /** 侧栏一次性动作入口仍在装配根保留同名包装：reviewed 行与测试 spy 经此进入。 */
  private async runSideActionIntent(
    path: string,
    failureKey:
      | "notice.conflict.failed"
      | "notice.delete.failed"
      | "notice.emptyFolder.failed"
      | "notice.folderLocation.failed"
      | "notice.folderSubtree.failed"
      | "notice.sharedFolderIdentity.failed"
      | "notice.staleIdentity.failed"
      | "notice.scopeCrossing.failed"
      | "notice.mutationResolution.failed",
    action: (executor: SyncExecutor, state: StateManager) => Promise<void>,
    requireIdleSideActions = false,
    tolerateRunningRound = false,
  ): Promise<boolean> {
    return await this.sideActionController.runSideActionIntent(
      path,
      failureKey,
      action,
      requireIdleSideActions,
      tolerateRunningRound,
    );
  }

  resolveConflictKeepLocal(path: string): Promise<boolean> {
    return this.sideActionController.resolveConflictKeepLocal(path);
  }

  /** Keep the local path and save the cloud version as a same-folder copy. */
  resolveConflictKeepBoth(path: string): Promise<boolean> {
    return this.sideActionController.resolveConflictKeepBoth(path);
  }

  resolveConflictKeepRemote(path: string): Promise<boolean> {
    return this.sideActionController.resolveConflictKeepRemote(path);
  }

  /** 冲突批量在飞方向；侧栏重挂时按它恢复对应按钮的加载态。 */
  get conflictBatchState(): "local" | "remote" | null {
    return this.conflictBatchDirection;
  }

  resolveConflictsKeepLocal(paths: readonly string[]): Promise<boolean> {
    return this.sideActionController.resolveConflictsKeepLocal(paths);
  }

  resolveConflictsKeepRemote(paths: readonly string[]): Promise<boolean> {
    return this.sideActionController.resolveConflictsKeepRemote(paths);
  }

  reconcileIdenticalConflict(
    path: string,
    proof: ReviewedContentEqualityProof,
  ): Promise<boolean> {
    return this.sideActionController.reconcileIdenticalConflict(path, proof);
  }

  async confirmRemoteDelete(path: string): Promise<boolean> {
    return await this.sideActionController.confirmRemoteDelete(path);
  }

  getLocalDeleteDecisionScope(): LocalDeleteDecisionScopeV1 | null {
    return this.sideActionController.getLocalDeleteDecisionScope();
  }

  /** 片④ 单向模式：把一条本机独有条目上传到云端（侧栏「上传到云端」）。 */
  uploadLocalOnlyEntry(targetPath: string): Promise<boolean> {
    return this.sideActionController.uploadLocalOnlyEntry(targetPath);
  }

  uploadLocalOnlyEntries(targetPaths: readonly string[]): Promise<boolean> {
    return this.sideActionController.uploadLocalOnlyEntries(targetPaths);
  }

  /** 件② 批量行「全部留在本机」：一次写入整批忽略记忆（只影响提醒）。 */
  async ignoreLocalOnlyEntries(targetPaths: readonly string[]): Promise<void> {
    return await this.sideActionController.ignoreLocalOnlyEntries(targetPaths);
  }

  getIgnoredLocalOnlyCount(): number {
    return this.sideActionController.getIgnoredLocalOnlyCount();
  }

  /** 件③ 反转入口「放回同步面板」：清空忽略记忆，条目回到同步面板。 */
  async clearLocalOnlyIgnores(): Promise<void> {
    return await this.sideActionController.clearLocalOnlyIgnores();
  }

  async confirmRemoteDeletes(paths: readonly string[]): Promise<boolean> {
    return await this.sideActionController.confirmRemoteDeletes(paths);
  }

  async getEmptyFolderResolutionSnapshot(
    path: string,
  ): Promise<EmptyFolderResolutionSnapshotV1 | null> {
    await this.ensureStateLoaded();
    if (!this.syncExecutor || !this.state?.isV2StateActive) return null;
    return this.syncExecutor.getEmptyFolderResolutionSnapshot(path);
  }

  async getFolderSubtreeReviewSnapshot(
    path: string,
  ): Promise<FolderSubtreeReviewSnapshotV1 | null> {
    await this.ensureStateLoaded();
    if (!this.syncExecutor || !this.state?.isV2StateActive) return null;
    return this.syncExecutor.getFolderSubtreeReviewSnapshot(path);
  }

  async getFolderLocationResolutionSnapshot(
    path: string,
  ): Promise<FolderLocationResolutionSnapshotV1 | null> {
    await this.ensureStateLoaded();
    if (!this.syncExecutor || !this.state?.isV2StateActive) return null;
    return this.syncExecutor.getFolderLocationResolutionSnapshot(path);
  }

  async getSharedFolderIdentityResolutionSnapshot(
    path: string,
  ): Promise<ManualResolutionEntrySnapshot<SharedFolderIdentityResolutionSnapshotV1>> {
    await this.ensureStateLoaded();
    if (!this.syncExecutor || !this.state?.isV2StateActive) {
      return { snapshot: null, reason: "state-unprepared" };
    }
    return this.syncExecutor.getSharedFolderIdentityResolutionSnapshot(path);
  }

  async getStaleIdentityResolutionSnapshot(
    path: string,
  ): Promise<ManualResolutionEntrySnapshot<StaleIdentityResolutionSnapshotV1>> {
    await this.ensureStateLoaded();
    if (!this.syncExecutor || !this.state?.isV2StateActive) {
      return { snapshot: null, reason: "state-unprepared" };
    }
    return this.syncExecutor.getStaleIdentityResolutionSnapshot(path);
  }

  async getScopeCrossingResolutionSnapshot(
    path: string,
  ): Promise<ManualResolutionEntrySnapshot<ScopeCrossingResolutionSnapshotV1>> {
    await this.ensureStateLoaded();
    if (!this.syncExecutor || !this.state?.isV2StateActive) {
      return { snapshot: null, reason: "state-unprepared" };
    }
    return this.syncExecutor.getScopeCrossingResolutionSnapshot(path);
  }

  async getMutationRecoveryResolutionSnapshot():
    Promise<ManualMutationResolutionSnapshotV1 | null> {
    await this.ensureStateLoaded();
    const executor = this.syncExecutor;
    const display = this.getMutationRecoveryDisplayState();
    if (
      !executor
      || executor.isRunning
      || executor.hasSideActionsInFlight
      || !this.state?.isV2StateActive
      || display?.kind !== "blocked"
      || !manualResolutionExitAllowedFor(display.blockReason)
    ) return null;
    if (!await this.checkAccountBinding()) return null;
    return executor.getMutationRecoveryResolutionSnapshot(
      display.blockedOperationId ?? undefined,
    );
  }

  async getCommunityPluginBundleReviewSnapshot(
    pluginId: string,
  ): Promise<ManualMutationResolutionSnapshotV1 | null> {
    await this.ensureStateLoaded();
    const executor = this.syncExecutor;
    if (
      !executor
      || executor.isRunning
      || executor.hasSideActionsInFlight
      || !this.state?.isV2StateActive
    ) return null;
    if (!await this.checkAccountBinding()) return null;
    return executor.getCommunityPluginBundleReviewSnapshot(pluginId);
  }

  /**
   * Read-only single-file diff for one reviewed community-plugin bundle
   * member (used by the bundle sub-dialog). Never mutates state.
   */
  async getCommunityPluginBundleFileDiff(
    pluginId: string,
    path: string,
  ): Promise<Awaited<
    ReturnType<SyncExecutor["getCommunityPluginBundleFileDiff"]>
  >> {
    await this.ensureStateLoaded();
    const executor = this.syncExecutor;
    if (
      !executor
      || executor.isRunning
      || executor.hasSideActionsInFlight
      || !this.state?.isV2StateActive
    ) return null;
    if (!await this.checkAccountBinding()) return null;
    return executor.getCommunityPluginBundleFileDiff(pluginId, path);
  }

  async resolveMutationRecovery(
    reviewed: Readonly<ManualMutationResolutionSnapshotV1>,
    choice: ManualMutationResolutionChoiceV1,
  ): Promise<boolean> {
    let resolved = false;
    const admitted = await this.runSideActionIntent(
      reviewed.path,
      "notice.mutationResolution.failed",
      async (executor) => {
        resolved = await executor.resolveMutationRecovery(reviewed, choice);
      },
      true,
    );
    if (!admitted || !resolved || !this.state) return false;
    this.mutationRecoveryBlockReason = null;
    await this.startManualSync();
    return true;
  }

  /**
   * User-authorized forced reset: the single last-resort escape for
   * recoveries that cannot converge on their own (the abandoned-operation
   * exit was retired; see DECISIONS 2026-08-29 提示与出口收束).
   */
  private async confirmForcedReset(): Promise<boolean> {
    const t = this.t;
    return new ConfirmModal(
      this.app,
      t("settings.reset.forceTitle"),
      t("settings.reset.forceConfirm"),
      t("confirm.cancel"),
      {
        message: t("settings.reset.forceMessage"),
        warning: t("settings.reset.forceWarning"),
        // Second gate of the same reset flow, and heavier than the first: it
        // also terminates tracking of unresolved operations. Accept key = the
        // dialog's only action → solid tier (2026-11-27 second pass). The
        // extra severity lives in the copy, not in the colour.
        danger: "destroy",
      },
    ).awaitConfirm();
  }

  restoreReviewedEmptyFolder(
    reviewed: Readonly<EmptyFolderResolutionSnapshotV1>,
  ): Promise<boolean> {
    return this.runSideActionIntent(
      reviewed.path,
      "notice.emptyFolder.failed",
      (executor) => executor.restoreReviewedEmptyFolder(reviewed),
    );
  }

  async restoreReviewedFolderSubtree(
    reviewed: Readonly<FolderSubtreeReviewSnapshotV1>,
  ): Promise<boolean> {
    let accepted = false;
    const admitted = await this.runSideActionIntent(
      reviewed.path,
      "notice.folderSubtree.failed",
      async (executor) => {
        accepted = await executor.restoreReviewedFolderSubtree(reviewed);
      },
    );
    return admitted && accepted;
  }

  async resolveReviewedFolderLocation(
    reviewed: Readonly<FolderLocationResolutionSnapshotV1>,
    choice: FolderLocationResolutionChoiceV1,
  ): Promise<boolean> {
    let resolved = false;
    const admitted = await this.runSideActionIntent(
      reviewed.path,
      "notice.folderLocation.failed",
      async (executor) => {
        resolved = await executor.resolveReviewedFolderLocation(
          reviewed,
          choice,
        );
      },
    );
    return admitted && resolved;
  }

  async deleteReviewedFolderSubtree(
    reviewed: Readonly<FolderSubtreeReviewSnapshotV1>,
  ): Promise<boolean> {
    let deleted = false;
    const admitted = await this.runSideActionIntent(
      reviewed.path,
      "notice.folderSubtree.failed",
      async (executor) => {
        deleted = await executor.deleteReviewedFolderSubtree(reviewed);
      },
    );
    return admitted && deleted;
  }

  async bindReviewedEmptyFolderRename(
    reviewed: Readonly<EmptyFolderResolutionSnapshotV1>,
    candidatePath: string,
  ): Promise<boolean> {
    let bound = false;
    const admitted = await this.runSideActionIntent(
      reviewed.path,
      "notice.emptyFolder.failed",
      async (executor) => {
        bound = await executor.bindReviewedEmptyFolderRename(
          reviewed,
          candidatePath,
        );
      },
    );
    return admitted && bound;
  }

  async confirmReviewedSharedFolderIdentity(
    reviewed: Readonly<SharedFolderIdentityResolutionSnapshotV1>,
  ): Promise<boolean> {
    let accepted = false;
    const admitted = await this.runSideActionIntent(
      reviewed.path,
      "notice.sharedFolderIdentity.failed",
      async (executor) => {
        accepted = await executor.confirmReviewedSharedFolderIdentity(reviewed);
      },
    );
    return admitted && accepted;
  }

  async retireReviewedStaleIdentity(
    reviewed: Readonly<StaleIdentityResolutionSnapshotV1>,
  ): Promise<boolean> {
    let retired = false;
    const admitted = await this.runSideActionIntent(
      reviewed.path,
      "notice.staleIdentity.failed",
      async (executor) => {
        retired = await executor.retireReviewedStaleIdentity(reviewed);
      },
    );
    return admitted && retired;
  }

  async restoreScopeCrossingMove(
    reviewed: Readonly<ScopeCrossingResolutionSnapshotV1>,
  ): Promise<boolean> {
    let restored = false;
    const admitted = await this.runSideActionIntent(
      reviewed.rowPath,
      "notice.scopeCrossing.failed",
      async (executor) => {
        restored = await executor.restoreScopeCrossingMove(reviewed);
      },
    );
    return admitted && restored;
  }

  async confirmScopeCrossingExit(
    reviewed: Readonly<ScopeCrossingResolutionSnapshotV1>,
  ): Promise<boolean> {
    let confirmed = false;
    const admitted = await this.runSideActionIntent(
      reviewed.rowPath,
      "notice.scopeCrossing.failed",
      async (executor) => {
        confirmed = await executor.confirmScopeCrossingExit(reviewed);
      },
    );
    return admitted && confirmed;
  }

  deleteReviewedEmptyRemoteFolder(
    reviewed: Readonly<EmptyFolderResolutionSnapshotV1>,
  ): Promise<boolean> {
    return this.runSideActionIntent(
      reviewed.path,
      "notice.emptyFolder.failed",
      (executor) => executor.deleteReviewedEmptyRemoteFolder(reviewed),
    );
  }

  rejectRemoteDelete(path: string): Promise<boolean> {
    return this.runSideActionIntent(
      path,
      "notice.delete.failed",
      (executor) => executor.rejectRemoteDelete(path),
    );
  }

  dismissConflict(path: string): Promise<boolean> {
    return this.runSideActionIntent(
      path,
      "notice.conflict.failed",
      async (_executor, state) => state.removePendingConflict(path),
      true,
    );
  }

  private createSyncCallbacks(mode: SyncMode): SyncCallbacks {
    return {
      onProgress: (current, total, currentFile) => {
        this.handleProgress(current, total, currentFile);
        this.updateStatusBar();
        // 逐项数字走轻量路径（每文件都会打一次）：顶部计数、进度条、当前
        // 文件名、在飞徽标与新增完成行，不整屏重建。
        this.syncView?.renderProgress();
      },
      onFileProgress: (downloaded, total) => {
        this.handleFileProgress(downloaded, total);
      },
      onFileComplete: (path, actionType, success, reason, fileSize, sourcePath, error, deferred) => {
        this.handleFileComplete(
          path,
          actionType,
          success,
          reason,
          fileSize,
          sourcePath,
          error,
          deferred,
        );
      },
      onFileReverted: (path, reason) => {
        this.handleFileReverted(path, reason);
      },
      onFirstSyncPreview: mode === "first"
        ? async (plan) => this.showPlanAlert("firstSync", plan)
        : undefined,
      onConfirmThreshold: mode === "auto"
        ? async () => false
        : async (plan) => this.showPlanAlert("threshold", plan),
      onStateChange: () => {
        this.updateStatusBar();
        this.syncView?.render();
      },
    };
  }

  /**
   * Warn once per session when the vault sits inside a desktop cloud client's
   * sync folder. The client edits, locks and rolls back vault files behind
   * the plugin's back — the failure shape behind repeated "state cannot be
   * loaded safely" deadlocks and failed resets. Manual / first-sync rounds
   * use the modal and wait for dismissal before the sync starts; automatic
   * rounds keep the lightweight notice and never block. The local-day snooze
   * suppresses both carriers. Detection is pure string classification.
   */
  private async showVaultCloudClientWarningOnce(mode: SyncMode): Promise<void> {
    if (this.vaultCloudClientWarningShown) return;
    if (this.vaultCloudClientWarningSnoozeDate === this.localDateKey()) {
      this.vaultCloudClientWarningShown = true;
      return;
    }
    try {
      const detection = detectVaultCloudClientEnvironment(
        this.app.vault,
        this.platformFacts,
      );
      if (!detection.detected || !detection.service) {
        this.vaultCloudClientWarningShown = true;
        return;
      }
      this.diag.log(
        "state",
        "vault located inside a cloud client sync folder",
        { service: detection.service, signature: detection.signature },
      );
      const message = this.i18n.t(
        `notice.vaultCloudClient.${detection.service}`,
      );
      let presented = false;
      if (mode !== "auto" && !this.hasOpenModal()) {
        presented = await this.presentVaultCloudClientWarningModal(message);
      }
      if (!presented) {
        presented = this.noticeCenter.show({
          key: "vault-cloud-client-warning",
          message,
          priority: NOTICE_PRIORITY.attention,
          durationMs: 10_000,
          category: "safety",
        });
      }
      if (presented) this.vaultCloudClientWarningShown = true;
    } catch (error) {
      this.diag.warn(
        "state",
        "vault cloud client detection failed",
        describeError(error),
      );
    }
  }

  /** True while any host modal is open; the warning must not stack on it. */
  private hasOpenModal(): boolean {
    return document.querySelector(".modal-container") !== null;
  }

  /** Open the manual/first-sync warning and wait for dismissal; false means
   *  fall back to the notice. The session flag is set before the wait so a
   *  second sync entry cannot stack a duplicate modal; it is rolled back when
   *  the modal fails to open. */
  private async presentVaultCloudClientWarningModal(
    message: string,
  ): Promise<boolean> {
    const previousShown = this.vaultCloudClientWarningShown;
    this.vaultCloudClientWarningShown = true;
    try {
      const modal = new VaultCloudClientWarningModal(
        this.app,
        this.i18n.t("vaultCloudClientWarning.title"),
        message,
        this.i18n.t("vaultCloudClientWarning.snoozeToday"),
        () => {
          this.snoozeVaultCloudClientWarningForToday();
        },
      );
      await modal.awaitDismiss();
      return true;
    } catch (error) {
      this.vaultCloudClientWarningShown = previousShown;
      this.diag.warn(
        "state",
        "vault cloud client warning modal failed to open",
        describeError(error),
      );
      return false;
    }
  }

  /** Local calendar day key; the snooze follows the device's local midnight. */
  private localDateKey(now = new Date()): string {
    const month = String(now.getMonth() + 1).padStart(2, "0");
    const day = String(now.getDate()).padStart(2, "0");
    return `${now.getFullYear()}-${month}-${day}`;
  }

  /** Persist "today no reminder"; a failed write leaves the in-memory day
   *  active for this session but rolls back so the next session can retry. */
  private snoozeVaultCloudClientWarningForToday(): void {
    const today = this.localDateKey();
    if (this.vaultCloudClientWarningSnoozeDate === today) return;
    const previous = this.vaultCloudClientWarningSnoozeDate;
    this.vaultCloudClientWarningSnoozeDate = today;
    void this.saveSyncSettings().catch((error) => {
      this.vaultCloudClientWarningSnoozeDate = previous;
      this.diag.warn(
        "state",
        "vault cloud client warning snooze save failed",
        describeError(error),
      );
    });
  }

  private async dispatchSyncRun(request: {
    mode: SyncMode;
    skipConfirmation?: boolean;
    reviewedAuthorization?: PlanReviewAuthorization;
    options?: SyncRunOptions;
    logLabel?: string;
    renderAfter?: boolean;
    resultOwner?: "sync" | "reset";
  }): Promise<SyncResult | null> {
    if (!this.syncExecutor) return null;
    await this.localHintCaptureGate.wait();
    const requestedSpec = legacyRunArgsToRoundSpec(
      request.mode, request.skipConfirmation ?? false,
      request.reviewedAuthorization, request.options);
    const requestedRecoveryOnly = roundKindIsRecoveryOnly(requestedSpec.kind);
    // LAN acceleration starts its handshake here, before the scan and plan, so
    // a same-network peer is usually connected by the time the first download
    // needs bytes. Only the receive-only mobile platform prewarms: desktop
    // competes with its own sender role and must stay free to answer.
    if (!requestedRecoveryOnly) {
      // S2（2026-11-29）：按活动云端预热——WebDAV 激活时预热 WebDAV provider，
      // 不再向未使用的 OneDrive 发信令获取。
      this.lanController.prewarmForRun();
    }
    await this.showVaultCloudClientWarningOnce(request.mode);
    await this.preparePublic113MigrationSettings(request.options);
    if (!requestedRecoveryOnly) {
      await this.reconcileCommunityPluginParticipationFromLocalBundles({
        trigger: "sync",
        allowedLockHolder: "sync",
      });
    }
    // Community-plugin auto-update baseline: which plugins already
    // participated before this round. Bundle downloads of plugins outside
    // this set are explicit accepts (fresh join / restore / new install) and
    // must not surface as silent auto updates.
    const autoUpdateBaselinePluginIds =
      this.collectAutoUpdateBaselinePluginIds();
    const preparedCommunityPluginJoins = requestedRecoveryOnly
      ? { authorizations: [] }
      : await this.prepareCommunityPluginJoinsForSync(
          request.reviewedAuthorization,
        );
    let runOptions: SyncRunOptions = {
      ...(request.options ?? {}),
      // The durable adoption marker (not just the offer-round option) drives
      // seeding on EVERY round until authority commits — review confirm and
      // resume rounds must re-derive the exact reviewed plan (anchors
      // included) or the drift guard would correctly re-stage instead of
      // executing.
      ...(this.rsAdoptionMarker ? { rsAdoptionPending: true } : {}),
      ...(preparedCommunityPluginJoins.authorizations.length > 0
        ? {
            communityPluginJoinAuthorizations:
              preparedCommunityPluginJoins.authorizations,
          }
        : {}),
    };
    const priorRecoveryIds = this.state?.isV2StateActive
      ? new Set(
          (this.state.mutationLedger ?? []).map(
            (entry) => entry.intent.operationId,
          ),
        )
      : new Set<string>();
    // An already-running side action owns the shared progress store. Marking a
    // full-sync activity here would survive the executor's `alreadyRunning`
    // rejection (that return happens before its try/finally) and leave the top
    // status showing the previous run's counter/current file while the body
    // correctly shows the recovery state (iOS 2026-11-06 field screenshots).
    const executorBusy = this.syncExecutor.isRunning
      || this.syncExecutor.hasSideActionsInFlight;
    if (executorBusy) {
      this.diag.log("execute", "sync dispatch skipped progress mark — executor busy", {
        mode: request.mode,
        recoveryOnly: requestedRecoveryOnly,
        mutations: 0,
      });
    } else {
      this.progressStore.markStarted(
        requestedRecoveryOnly
          ? "mutationRecovery"
          : "fullSync",
      );
      this.selfSyncBundleDownloadedThisRound = false;
      this.selfSyncManifestDownloadedThisRound = false;
      this.selfSyncBundleFailedPathsThisRound.clear();
      // The row is hidden for the round; stop the fast poll and let the
      // explicit manifest/round-end events do the only reads that matter.
      this.stopUpdatePromptWatch();
      // 「待同步」覆盖判据锚在本轮扫描开始时：这之后才发生的编辑不算被
      // 这一轮带走（2026-11-29）。
      this.localChangeWatermark.markRoundStarted();
      this.beginSyncNotice();
    }
    const sameVisibleSyncEntryEligible = isSameVisibleSyncEntryEligible({
      mode: request.mode,
      resultOwner: request.resultOwner,
      recoveryOnly: requestedRecoveryOnly,
      reviewedAuthorizationPresent: request.reviewedAuthorization !== undefined,
      skipConfirmation: request.skipConfirmation === true,
      hasCompletedState: this.hasCompletedSyncState(),
      unloaded: this.unloaded,
      executorBusy,
      rsAdoptionPending: this.rsAdoptionMarker !== null,
      pendingCommunityPluginJoin: this.hasPendingCommunityPluginJoin(),
      preparedCommunityPluginJoins:
        preparedCommunityPluginJoins.authorizations.length,
      options: runOptions,
      state: this.state,
    });
    let previousResumablePaths: readonly string[] | null = null;
    let noProgressContinuations = 0;
    const passResults: SyncResult[] = [];
    let result!: SyncResult;
    let visibleContinuation: VisibleContinuationOutcomeContext | undefined;
    let carriedDeferredRows = new Map<string, FileProgress>();
    let finalPassCompletedRows = 0;
    if (sameVisibleSyncEntryEligible) this.progressStore.holdVisibleContinuation();
    try {
      while (true) {
        let continuedAfterStateOnlyRecovery = false;
        let retainReviewedAuthorization = false;
        const completedRowsBeforePass = this.progressStore.state.completedCount;
        do {
          const run = this.syncExecutor.run(
            request.mode,
            this.createSyncCallbacks(request.mode),
            continuedAfterStateOnlyRecovery && !retainReviewedAuthorization
              ? false
              : request.skipConfirmation ?? false,
            continuedAfterStateOnlyRecovery && !retainReviewedAuthorization
              ? undefined
              : request.reviewedAuthorization,
            runOptions,
          );
          // `run` marks the executor running synchronously. Refresh the fixed
          // primary action once here so "取消同步" is reachable during the
          // pre-execution phases; later phase changes stay on the light patch.
          this.syncView?.render();
          result = await run;
          if (
            result.continueAfterStateOnlyMigrationRecovery
            && !continuedAfterStateOnlyRecovery
          ) {
            this.diag.log(
              "state",
              "public 1.1.3 mutation ledger settled under V2 authority; continuing with one ordinary V2 round",
              { mutations: 0 },
            );
            continuedAfterStateOnlyRecovery = true;
            retainReviewedAuthorization = false;
            continue;
          }
          if (
            result.continueAfterV2CorruptStateRecovery
            && !continuedAfterStateOnlyRecovery
          ) {
            this.diag.log(
              "state",
              "V2 corrupt state republished; continuing with one ordinary V2 round under the same reviewed authorization",
              { mutations: 0 },
            );
            continuedAfterStateOnlyRecovery = true;
            retainReviewedAuthorization = true;
            runOptions = ordinaryContinuationRunOptions(runOptions);
            continue;
          }
          break;
        } while (true as boolean);
        finalPassCompletedRows = Math.max(
          0,
          this.progressStore.state.completedCount - completedRowsBeforePass,
        );
        // A continuation pass can lose a race to a side action that queued
        // after the previous pass finished. Its preflight rejection is not a
        // failed visible sync: keep the already-committed previous pass's real
        // result so history, notice and status describe that work, not
        // `alreadyRunning`.
        if (
          passResults.length > 0
          && result.message === this.i18n.t("result.alreadyRunning")
        ) {
          this.diag.log(
            "execute",
            "continuation pass was rejected as already running; keeping the previous pass result",
            {
              completedPasses: passResults.length,
              mutations: 0,
            },
          );
          result = passResults[passResults.length - 1];
          this.progressStore.restoreCarriedDeferredFiles(
            result.resumableDeferredPaths, carriedDeferredRows);
          break;
        }
        passResults.push(result);
        const decision = decideSameVisibleSyncContinuation({
          entryEligible: sameVisibleSyncEntryEligible,
          result,
          unloaded: this.unloaded,
          cancelRequested: this.progressStore.state.cancelRequested,
          planReviewPaused: this.isPlanReviewPaused(result),
          sideActionsPending: this.syncExecutor.hasSideActionsInFlight,
          passesCompleted: passResults.length,
          state: this.state,
          previousResumablePaths,
          noProgressContinuations,
        });
        if (!decision.continue) break;
        this.diag.log("execute", "same visible sync continues after resumable deferrals", {
          pass: passResults.length, deferred: result.deferred, paths: decision.resumablePaths, mutations: 0,
        });
        previousResumablePaths = decision.resumablePaths;
        noProgressContinuations = decision.noProgressContinuations;
        // Remember the deferred rows discarded for the next re-observation so
        // that, if the final pass stops before re-observing these paths, the
        // carried residual can still be itemized in history/report.
        carriedDeferredRows = new Map(
          this.progressStore.state.completedFiles
            .filter((file) =>
              file.deferred === true
              && decision.resumablePaths.includes(file.path))
            .map((file) => [file.path, file]),
        );
        this.progressStore.discardCompletedFilesForPaths(
          decision.resumablePaths,
        );
        this.progressStore.beginVisibleContinuationPass();
        // The next pass starts a fresh full scan. Re-anchor the "pending local
        // changes" watermark here so edits that this pass actually scans and
        // uploads can settle at the healthy round end instead of remaining
        // falsely pending until another sync.
        this.localChangeWatermark.markRoundStarted();
        runOptions = {};
      }
      visibleContinuation = passResults.length > 1
        ? {
            passCount: passResults.length,
            committedActions: passResults.reduce(
              (total, pass) => total + countSameVisibleSyncActions(pass),
              0,
            ),
            finalPassResult: passResults[passResults.length - 1],
            finalPassCompletedRows,
          }
        : undefined;
      if (passResults.length > 1) {
        result = aggregateSameVisibleSyncPasses(passResults);
      }
      if (visibleContinuation) {
        this.progressStore.restoreCarriedDeferredFiles(
          result.resumableDeferredPaths,
          carriedDeferredRows,
          new Set(visibleContinuation.finalPassResult.resumableDeferredPaths ?? []),
        );
      }
    } finally {
      if (sameVisibleSyncEntryEligible) {
        this.progressStore.finishVisibleContinuation(
          this.i18n.t("syncView.failure.unknown"),
        );
      }
    }
    const recoveryOnly = roundKindIsRecoveryOnly(result.roundKind
      ?? legacyRunArgsToRoundSpec(request.mode, false, undefined, runOptions).kind);
    if (this.unloaded) { // A round can outlive the plugin: stop its tail.
      this.diag.log("lifecycle", "sync round finished into an unloaded plugin; post-run bookkeeping and auto-sync arming skipped", { mode: request.mode, mutations: 0 });
      return result;
    }
    // The round just ended, which is exactly when a peer's request is most
    // likely to be waiting: look once now instead of waiting out the timer.
    this.lanController.pokeWatcher();
    if (this.rsAdoptionMarker && this.state?.isV2StateActive === true) {
      await this.clearRsAdoptionMarkerAfterAuthorityCommit();
    }
    const localIgnores = result.communityPluginLocalIgnores;
    if (
      this.state?.isV2StateActive === true
      && localIgnores
      && (localIgnores.files.length > 0 || localIgnores.data.length > 0)
    ) {
      try {
        await this.persistCommunityPluginLocalIgnores(localIgnores);
      } catch (error) {
        result.success = false;
        result.errors += 1;
        result.message = this.i18n.t(
          "result.communityPluginLocalIgnoreFailed",
        );
        this.diag.error(
          "state",
          "failed to persist device-local community plugin exclusions",
          error,
        );
      }
    }
    const completedRestores = result.communityPluginRestoresCompleted;
    const joinBlocks = result.communityPluginJoinBlocks ?? [];
    const hasCommunityPluginJoinOutcome = joinBlocks.length > 0
      || (completedRestores?.files.length ?? 0) > 0
      || (completedRestores?.data.length ?? 0) > 0;
    if (hasCommunityPluginJoinOutcome) {
      try {
        await this.persistCommunityPluginJoinOutcomes(
          completedRestores ?? { files: [], data: [] },
          joinBlocks,
        );
      } catch (error) {
        result.success = false;
        result.errors += 1;
        this.diag.error(
          "state",
          "failed to persist community plugin join outcome",
          error,
        );
      }
    }
    if (
      request.resultOwner !== "reset"
      && !recoveryOnly
      && (completedRestores?.files.length ?? 0) > 0
    ) {
      // Slice 3: no-restart enablement for the explicit downloads of this
      // settled round. The set only ever contains user-taken joins/restores
      // (automatic updates never enter it), so enablement state semantics
      // stay untouched elsewhere. Every failure falls back to a notice;
      // the round result is never modified here.
      try {
        await this.enableCommunityPluginDownloads(completedRestores!.files);
      } catch (error) {
        this.diag.warn(
          "state",
          "community plugin auto-enable step failed — manual enablement after restart still applies",
          describeError(error),
        );
      }
    }
    this.maybeNoticeCommunityPluginUploadDowngrades(
      result.communityPluginUploadDowngradesDeferred,
    );
    result.message = formatSyncResultMessage(
      result,
      this.progressStore.state.completedFiles,
      this.i18n.t.bind(this.i18n),
    );
    if (request.logLabel) {
      this.diag.log("execute", `${request.logLabel}: ${result.message}`, undefined, { urgent: true });
    }
    const remainingRecoveryIds = new Set(
      this.state?.isV2StateActive
        ? (this.state.mutationLedger ?? []).map(
            (entry) => entry.intent.operationId,
          )
        : [],
    );
    const recoveryContext: MutationRecoveryRunContext = {
      priorTotal: priorRecoveryIds.size,
      priorRemaining: [...priorRecoveryIds].filter(
        (operationId) => remainingRecoveryIds.has(operationId),
      ).length,
      newRemaining: [...remainingRecoveryIds].filter(
        (operationId) => !priorRecoveryIds.has(operationId),
      ).length,
    };
    let reconstructionContinuationDelay =
      DESCENDANT_FILE_RECONSTRUCTION_CONTINUATION_DELAY_MS;
    let scheduleReconstructionContinuation = false;
    if (result.continueAfterConfirmedDescendantFileReconstruction) {
      if (result.descendantFileReconstructionRetryableFailure) {
        this.descendantFileReconstructionFailures++;
        const retryDelay =
          DESCENDANT_FILE_RECONSTRUCTION_RETRY_DELAYS_MS[
            this.descendantFileReconstructionFailures - 1
          ];
        if (retryDelay === undefined) {
          delete result.continueAfterConfirmedDescendantFileReconstruction;
          delete result.descendantFileReconstructionRetryableFailure;
          this.diag.warn(
            "state",
            "descendant file baseline automatic retry budget exhausted",
            {
              attempts: this.descendantFileReconstructionFailures,
              mutations: 0,
            },
          );
        } else {
          reconstructionContinuationDelay = retryDelay;
          scheduleReconstructionContinuation = true;
        }
      } else {
        this.descendantFileReconstructionFailures = 0;
        delete result.continueAfterConfirmedDescendantFileReconstruction;
        delete result.descendantFileReconstructionRetryableFailure;
        this.diag.warn(
          "state",
          "ignored a successful descendant file reconstruction continuation; successful work must remain in one visible sync",
          { mutations: 0 },
        );
      }
    } else if (!this.state?.confirmedDescendantFileReconstruction) {
      this.descendantFileReconstructionFailures = 0;
    }
    if (request.resultOwner === "reset") {
      // Reset owns the visible outcome and must not persist ordinary sync
      // outcomes or change the user's automatic-sync pause state. Keep the
      // canonical recovery history because it is the existing durable fact
      // that makes a blocked manual resolution reachable in the sidebar.
      this.mutationRecoveryBlockReason =
        result.mutationRecovery?.state === "blocked"
          ? result.mutationRecovery.blockReason ?? "unknown"
          : null;
      if (result.mutationRecovery) {
        await this.recordSyncHistory(
          result,
          request.mode,
          recoveryOnly,
          recoveryContext,
        );
      }
      this.clearSyncLifecycleNotice();
      this.clearRibbonSuccess();
      this.updateStatusBar();
      this.syncView?.render();
    } else {
      await this.handleSyncResult(
        result,
        request.mode,
        recoveryOnly,
        recoveryContext,
        visibleContinuation,
      );
    }
    // W2b-2：一轮真的成功了，才算本机「见过一次成功同步」，清掉重建待确认标记。
    //
    // 条件是「这轮确实读写到远端」：成功、非恢复观察轮、非 reset 归属；首轮
    // 计划暂停（什么都没执行）不清——账本可能刚重建，先让用户看到计划。
    // 清除失败只影响下一轮的身份推断，不改这一轮的结论。
    if (
      request.resultOwner !== "reset"
      && !recoveryOnly
      && result.success
      && result.runFacts?.planReviewPaused !== true
      && this.isWebDavSyncActive()
    ) {
      void this.webdavRuntime?.confirmAfterSuccessfulRound().catch(() => false);
    }
    if (
      request.resultOwner !== "reset"
      && !recoveryOnly
    ) {
      await this.syncRoundCommunityPluginCatalogUpdate();
    }
    this.advanceCommunityPluginInventoryRevision();
    // Consume the round's own-bundle facts even on reset/recovery rounds so a
    // later ordinary round can never inherit them. The disk refresh applies to
    // every owner: the row must retire whenever the files actually landed.
    const selfSyncBundleUpdate = this.consumeSelfSyncBundleUpdateFact();
    if (selfSyncBundleUpdate.downloaded && !selfSyncBundleUpdate.failed) {
      this.refreshUpdatePromptFromDisk();
    }
    if (
      request.resultOwner !== "reset"
      && !recoveryOnly
    ) {
      this.maybeNoticeCommunityPluginAutoUpdates(
        autoUpdateBaselinePluginIds,
        selfSyncBundleUpdate,
      );
    }
    if (
      scheduleReconstructionContinuation
      && result.continueAfterConfirmedDescendantFileReconstruction
    ) {
      this.requestDescendantFileReconstructionContinuation(
        `${request.mode}-slice`,
        reconstructionContinuationDelay,
      );
    }
    this.reflectFirstRemoteScopeNameUnavailable(result);
    if (request.renderAfter) this.syncView?.render();
    return result;
  }

  /** Every sync entry (first, manual recovery, automatic) reaches the same
   *  name-unavailable exit after a run-level first-scope refusal. */
  private reflectFirstRemoteScopeNameUnavailable(
    result: Pick<SyncResult, "firstRemoteScopeNameUnavailable" | "firstRemoteScopeNameUnavailableReason"> | null,
  ): void {
    if (!result?.firstRemoteScopeNameUnavailable) return;
    this.firstSyncEntryAnswered = null;
    void presentRunLevelVaultNameUnavailable(
      this,
      result.firstRemoteScopeNameUnavailableReason,
    );
  }

  /**
   * Snapshot of plugins that participated before this sync round starts.
   * Read after the local-bundle reconciliation but before joins/restores are
   * planned, so a plugin that only appears mid-round (fresh accept) is never
   * counted as an existing participant.
   */
  private collectAutoUpdateBaselinePluginIds(): ReadonlySet<string> {
    const participation = this.communityPluginParticipation;
    const ids = new Set<string>();
    if (!participation) return ids;
    for (const [pluginId, entry] of Object.entries(
      participation.pluginsById,
    )) {
      if (entry.phase === "participating") ids.add(pluginId);
    }
    return ids;
  }

  /**
   * Surface silent community-plugin auto updates of one finished round: an
   * already-participating plugin whose bundle files were downloaded over the
   * local copies. Obsidian keeps running the old in-memory plugin code, so the
   * new version only takes effect after a restart — the notice says so instead
   * of leaving the user wondering why nothing changed. Explicit accepts
   * (fresh join / restore / new install) carry their own semantics and are
   * excluded by the participating-before baseline.
   *
   * Rendered at attention level so the「通知横幅＝仅重要」setting still shows
   * it (ambient notices below attention are filtered there); only「关闭」hides
   * it, and the round history row stays the durable record.
   */
  private maybeNoticeCommunityPluginAutoUpdates(
    baseline: ReadonlySet<string>,
    selfSyncUpdate?: {
      downloaded: boolean;
      manifestDownloaded: boolean;
      failed: boolean;
    },
  ): void {
    const progress = this.progressStore.state;
    if (progress.startedAt <= 0) return;
    const configDir = getConfigDir(this.app.vault);
    const ownBundle = selfSyncUpdate?.downloaded && !selfSyncUpdate.failed
      ? { manifestDownloaded: selfSyncUpdate.manifestDownloaded }
      : null;
    const candidates = baseline.size === 0
      ? []
      : buildCommunityPluginUpdateFacts({
          files: progress.completedFiles,
          configDir,
          participatingBeforePluginIds: [...baseline],
          ownPluginId: this.manifest.id,
        });
    if (!ownBundle && candidates.length === 0) return;
    void this.presentCommunityPluginUpdateNotice(
      candidates,
      configDir,
      ownBundle,
    );
  }

  private async presentCommunityPluginUpdateNotice(
    candidates: readonly CommunityPluginAutoUpdateCandidate[],
    configDir: string,
    ownBundle: { manifestDownloaded: boolean } | null = null,
  ): Promise<void> {
    const t = this.t;
    const labels: string[] = [];
    let anyVersioned = false;
    // EasySync itself leads the list: its restart requirement is the one the
    // user is most likely to conflate with "the sync did not land".
    if (ownBundle) {
      if (ownBundle.manifestDownloaded) anyVersioned = true;
      labels.push(await this.describeUpdatedPluginBundle(
        this.manifest.id,
        configDir,
        ownBundle.manifestDownloaded,
        this.manifest.dir,
      ));
    }
    for (const candidate of candidates) {
      if (candidate.manifestDownloaded) anyVersioned = true;
      labels.push(await this.describeUpdatedPluginBundle(
        candidate.pluginId,
        configDir,
        candidate.manifestDownloaded,
      ));
    }
    const separator = this.i18n.language === "zh-cn" ? "、" : ", ";
    this.noticeCenter.show({
      key: "sync-result:community-plugin-updates",
      message: t(
        anyVersioned
          ? "notice.communityPlugins.updatedRestart"
          : "notice.communityPlugins.updatedRestartNoVersion",
        { plugins: labels.join(separator) },
      ),
      priority: NOTICE_PRIORITY.attention,
      category: "ambient",
    });
  }

  /** Display label for one updated plugin: "Name v1.2.3" when the freshly
   *  written manifest is readable, otherwise just the plugin id. */
  private async describeUpdatedPluginBundle(
    pluginId: string,
    configDir: string,
    readVersion: boolean,
    installedPluginDir?: string,
  ): Promise<string> {
    try {
      const manifestPath = getEasySyncInstalledManifestFile(
        configDir,
        pluginId,
        installedPluginDir,
      );
      const parsed: unknown = JSON.parse(
        await this.app.vault.adapter.read(manifestPath),
      );
      if (!parsed || typeof parsed !== "object") return pluginId;
      const manifest = parsed as { name?: unknown; version?: unknown };
      const name = typeof manifest.name === "string"
        && manifest.name.trim().length > 0
        ? manifest.name.trim()
        : pluginId;
      if (
        readVersion
        && typeof manifest.version === "string"
        && manifest.version.trim().length > 0
      ) {
        return `${name} v${manifest.version.trim()}`;
      }
      return name;
    } catch {
      return pluginId;
    }
  }

  /**
   * Persist the automatic pause and the current settings shape before a
   * public-1.1.3 run snapshots PluginData for its migration hold.
   *
   * handleSyncResult persists the same values after a plan is held. Without
   * this preflight, that deterministic post-run write makes the hold's full
   * source digest stale before the user can confirm it. Read-only preview must
   * remain mutation-free, and active V2 never enters this compatibility path.
   */
  private async preparePublic113MigrationSettings(
    options: SyncRunOptions | undefined,
  ): Promise<void> {
    if (
      options?.readOnlyPreview === true
      || !this.state?.legacyAutoSyncAllowed
      || this.state.isV2StateActive
    ) return;
    if (!this.autoSyncPaused) {
      this.autoSyncPaused = true;
      this.stopAutoSync();
    }
    await this.saveSyncSettings();
  }

  /**
   * Restore V2 state authority in-session after a run failed inside the
   * IndexedDB state/recovery layer. `load()` re-runs the startup
   * reconciliation — a missing commit witness is confirmed from the committed
   * database, and a delta whose transaction never committed is retired — so
   * the next round starts from the real authority instead of failing on the
   * same recovery collision until the app restarts. Read-only with respect to
   * user files: this never applies, retries or deletes a mutation.
   */
  private async reloadV2StateAfterFailedRun(): Promise<boolean> {
    if (!this.state || this.v2StateReloadInFlight) return false;
    this.v2StateReloadInFlight = true;
    try {
      await this.state.load();
      this.diag.log(
        "state",
        "V2 state reloaded after an incomplete run",
        { mutations: 0 },
      );
      return !this.state.hasV2StateLoadRecoveryBlock;
    } catch (error) {
      this.diag.warn(
        "state",
        "V2 state reload after an incomplete run did not settle",
        describeError(error),
      );
      return false;
    } finally {
      this.v2StateReloadInFlight = false;
    }
  }

  /**
   * One bounded in-session V2 state reload (self-heal). load() re-derives the
   * load block from scratch, so a transient failure clears itself without any
   * user action; surviving transient reasons keep a bounded backoff retry,
   * and only a durable block stays paused for diagnostics.
   */
  private async attemptV2StateReloadSelfHeal(): Promise<void> {
    if (
      this.v2StateReloadInFlight
      || this.v2StateReloadRetryTimer
      || !this.state?.hasV2StateLoadRecoveryBlock
    ) return;
    this.v2StateReloadInFlight = true;
    this.v2StateReloadAttempts += 1;
    const attempt = this.v2StateReloadAttempts;
    try {
      await this.state.load();
    } catch (error) {
      this.diag?.warn(
        "state",
        `V2 state reload self-heal attempt ${attempt} failed`,
        describeError(error),
      );
    } finally {
      this.v2StateReloadInFlight = false;
    }
    if (this.unloaded) return;
    if (!this.state?.hasV2StateLoadRecoveryBlock) {
      this.v2StateReloadAttempts = 0;
      this.diag?.log(
        "state",
        "V2 state load block cleared by in-session reload",
        { attempts: attempt, mutations: 0 },
      );
      if (this.mutationRecoveryBlockReason === "state-unavailable") {
        this.mutationRecoveryBlockReason = null;
        this.autoSyncPaused = false;
        await this.saveSyncSettings().catch((error) => {
          this.diag?.error(
            "state",
            "failed to persist auto sync resume after V2 state reload",
            error,
          );
        });
        this.startAutoSync();
      }
      this.updateStatusBar();
      this.syncView?.render();
      return;
    }
    const block = this.state.v2StateLoadRecoveryBlock;
    if (!block) return;
    if (
      this.v2StateReloadAttempts < V2_STATE_RELOAD_MAX_ATTEMPTS
      && isTransientV2StateLoadBlockReason(block.reason)
    ) {
      this.v2StateReloadRetryTimer = compatSetTimeout(() => {
        this.v2StateReloadRetryTimer = null;
        void this.attemptV2StateReloadSelfHeal();
      }, V2_STATE_RELOAD_BACKOFF_MS[
        Math.min(
          this.v2StateReloadAttempts - 1,
          V2_STATE_RELOAD_BACKOFF_MS.length - 1,
        )
      ]);
      this.diag?.log(
        "state",
        `V2 state load block retry scheduled — attempt=${attempt} reason=${block.reason}`,
        { mutations: 0 },
      );
    } else {
      this.diag?.warn(
        "state",
        `V2 state load block survived ${attempt} reload attempt(s) — reason=${block.reason}`,
        { mutations: 0 },
      );
    }
  }

  /**
   * A manifest-selected V2 state that cannot load must still enter the normal
   * result/diagnostic path. Stable identity/anchor corruption gets one
   * explicit manual GET-only evidence pass after account verification;
   * automatic runs and all other load failures stop before scan or Graph.
   */
  private async dispatchV2StateLoadBlockIfPresent(
    mode: SyncMode,
    logLabel: string,
  ): Promise<boolean> {
    if (!this.state?.hasV2StateLoadRecoveryBlock) return false;
    // Self-heal first: a bounded in-session reload re-derives the block from
    // scratch, so a transient failure clears without user action and the
    // round continues normally.
    await this.attemptV2StateReloadSelfHeal();
    if (!this.state.hasV2StateLoadRecoveryBlock) return false;
    // From here the block flow owns the entry: on success it presents the
    // block result itself, and on failure it presents the "did not start"
    // notice. Keeping the rejection inside this segment means a caller's
    // entry catch can never replace that result notice with a second one.
    try {
      if (mode !== "auto") await this.activateSyncView();
      const recoverV2CorruptState =
        mode !== "auto"
        && this.state.v2CorruptStateRecoveryEvidence !== null;
      if (recoverV2CorruptState && !await this.checkAccountBinding()) {
        return true;
      }
      const reviewedAuthorization =
        recoverV2CorruptState && this.state.planReviewActive
          ? this.state.planReviewAuthorization ?? undefined
          : undefined;
      await this.dispatchSyncRun({
        mode,
        skipConfirmation: reviewedAuthorization !== undefined,
        reviewedAuthorization,
        options: recoverV2CorruptState
          ? { recoverV2CorruptState: true }
          : undefined,
        logLabel,
        renderAfter: true,
      });
    } catch (error) {
      this.presentSyncEntryFailure(error, "v2 state load block flow");
    }
    return true;
  }

  /** Execute a sync after the user has reviewed the plan in the sidebar.
   *  The reviewed digest may become stale before execution; in that case the
   *  executor sends the replacement plan back through the normal alert path. */
  async executePlanReview(expectedRevision?: number): Promise<void> {
    if (!this.syncExecutor || !this.state) return;
    if (this.acquireOpLock("sync")) {
      this.showSyncBusyHint();
      return;
    }
    try {
    await this.ensureStateLoaded();
    if (
      (expectedRevision !== undefined
        && this.state.planReviewRevision !== expectedRevision)
      || shouldAutoRebuildPlanReview(
        this.state.planReviewCounts ?? null,
        this.state.planReviewItems ?? [],
      )
    ) {
      this.syncView?.render();
      return;
    }
    if (await this.dispatchV2StateLoadBlockIfPresent(
      "manual",
      "blocked plan review execution result",
    )) return;
    if (this.state.hasV2RemoteScopeRecovery) {
      if (!await this.checkAccountBinding()) return;
      const reviewedAuthorization =
        this.state.planReviewAuthorization ?? undefined;
      const createsRemoteScope = (this.state.planReviewItems ?? []).some(
        (item) => item.type === SyncActionType.RecreateRemoteScope,
      );
      if (createsRemoteScope || this.state.awaitingV2RemoteScopeDecision) {
        if (
          !await this.confirmNewRepositoryCreation(
            "syncPlan.remoteScopeNewRepositoryMessage",
          )
        ) return;
        await this.confirmAndRunNewCloudRepository();
        return;
      }
      await this.dispatchSyncRun({
        mode: "manual",
        skipConfirmation: reviewedAuthorization !== undefined,
        reviewedAuthorization,
        options: { recoverV2RemoteScope: true },
        logLabel: "remote scope recovery result",
        renderAfter: true,
      });
      return;
    }
    if (!this.state.planReviewActive) return;
    if (!await this.checkAccountBinding()) return;
    const reviewedAuthorization = this.state.planReviewAuthorization ?? undefined;
    const acknowledgeMigrationRisk =
      reviewedAuthorization?.reviewKind === "v2-migration";
    const createFirstV2Protocol =
      reviewedAuthorization?.reviewKind === "v2-first-sync"
      || reviewedAuthorization?.reviewKind === "v2-rs-adoption";
    if (
      acknowledgeMigrationRisk
      && !await this.acknowledgeV2MigrationRisk()
    ) return;
    await this.dispatchSyncRun({
      mode: "manual",
      skipConfirmation: true,
      reviewedAuthorization,
      options: acknowledgeMigrationRisk || createFirstV2Protocol
        ? { acknowledgeMigrationRisk: true }
        : undefined,
      logLabel: "plan review execution result",
      renderAfter: true,
    });
    } catch (error) {
      this.presentSyncEntryFailure(error, "plan review execution");
    } finally {
      this.releaseOpLock();
    }
  }

  /**
   * The sidebar's "新建云端仓库" action: retrying the connection never reaches
   * this gate. Only the typed confirmation may persist the new-repository
   * choice and start the idempotent create-missing transaction.
   */
  async openNewCloudRepositoryDialog(): Promise<void> {
    if (!this.syncExecutor || !this.state) return;
    if (this.acquireOpLock("sync")) {
      this.showSyncBusyHint();
      return;
    }
    try {
      await this.ensureStateLoaded();
      if (await this.dispatchV2StateLoadBlockIfPresent(
        "manual",
        "blocked new cloud repository result",
      )) return;
      if (!this.state.awaitingV2RemoteScopeDecision) {
        this.syncView?.render();
        return;
      }
      if (!await this.checkAccountBinding()) return;
      if (
        !await this.confirmNewRepositoryCreation(
          "syncPlan.remoteScopeNewRepositoryMessage",
        )
      ) return;
      await this.confirmAndRunNewCloudRepository();
    } catch (error) {
      this.presentSyncEntryFailure(error, "new cloud repository creation");
    } finally {
      this.releaseOpLock();
    }
  }

  /** Caller already owns the sync lock and passed the typed gate. */
  private async confirmAndRunNewCloudRepository(): Promise<void> {
    if (!this.state) return;
    await this.clearLegacyRemoteScopeReview();
    await this.state.confirmV2RemoteScopeNewRepository();
    await this.dispatchSyncRun({
      mode: "manual",
      skipConfirmation: false,
      options: { recoverV2RemoteScope: true },
      logLabel: "new cloud repository creation result",
      renderAfter: true,
    });
  }

  private async clearLegacyRemoteScopeReview(): Promise<void> {
    if (!this.state?.planReviewActive) return;
    const items = this.state.planReviewItems ?? [];
    if (
      items.length === 1
      && items[0]?.type === SyncActionType.RecreateRemoteScope
    ) {
      await this.state.clearPlanReview();
    }
  }

  async rebuildPlanReview(): Promise<void> {
    if (!this.state || !this.syncExecutor || this.syncExecutor.isRunning) return;
    await this.ensureStateLoaded();
    if (
      this.state.v2CorruptStateRecoveryEvidence
      && this.state.activeV2CorruptStateRecoveryHold
    ) {
      await this.state.clearV2CorruptStateRecoveryReview();
      await this.startFirstSync();
      return;
    }
    if (
      this.state.hasV2StateLoadRecoveryBlock
      || this.state.hasV2RemoteScopeRecovery
    ) {
      await this.startFirstSync();
      return;
    }
    await this.state.clearPlanReview();
    // 只重算计划，不重放首同步入口询问：新建/加入与 RS 迁移在生成这份
    // 待确认计划时已经问过，改设置（如调整范围）不应让同一仓库再选一次。
    await this.startFirstSync({}, { skipInquiry: true });
  }

  hasCompletedSyncState(): boolean {
    const baseCount = this.state?.baseSnapshot?.length ?? 0;
    return (this.state?.lastSyncTime ?? 0) > 0
      || baseCount > 0;
  }

  /** 同步入口占用：任意持锁者都占入口。手动同步在第一步 acquireOpLock，
   *  非 sync 持有者（重置／登出／参与核对／突变恢复／路径设置）同样让点击
   *  在入口弹回 busy 提示——三个载体（侧栏状态行、桌面状态栏、Ribbon）若只
   *  认 sync 持有者，这段就被呈现成空闲、面板挂着「立即同步」而点击全部
   *  弹回（2026-10-28 真机：需要处理行在场，点击无轮次、无拒绝日志）。
   *  sync 持有者的准备期（云端仓库检测、账号核对、运行前准备）实测 6.5 秒
   *  以上，这段本就按占用呈现（2026-10-10 拍板），现在对全部持有者同档。 */
  get isSyncEntryInProgress(): boolean {
    return this.opLock !== null;
  }

  /** 入口只读准备期是否可取消（2026-10-10 R1）：armed 期间侧栏主动作显示现役
   *  「取消同步」；弹框询问与写事务期间为假（那时各自的出口在弹框本身）。 */
  get isSyncEntryCancellable(): boolean {
    return this.entryCancelController !== null;
  }

  /**
   * 当前云端的身份，只看已生效的设置与本地算力，不发请求。
   *
   * 用于「这台设备连的是哪份远端」的一致性判断；WebDAV 的指纹必须与
   * `buildWebDavScopeFields` 同源，否则同一份远端会算出两个身份。
   */
  private async activeCloudIdentityId(): Promise<string | null> {
    if (this.isWebDavSyncActive()) {
      const webdav = this.cloudSettings?.webdav;
      if (!webdav) return null;
      // 必须与运行时／连接测试算出同一个指纹，否则同一份远端会被绑定闸
      // 判成「换了一个云端」。换算规则集中在 `resolveRootPath`（地址自带
      // 路径 + 用户根前缀）；`resolveWebDavScopeEndpoint` 要求 endpoint 只要
      // origin——它拒绝「endpoint 带路径又同时给 rootPath」的组合，那是它的
      // 安全规则，不要绕。
      const { buildWebDavScopeFields } = await import(
        "./providers/webdav/webdav-scope"
      );
      const { resolveRootPath } = await import("./cloud/cloud-connection-test");
      try {
        const fields = await buildWebDavScopeFields({
          endpoint: new URL(webdav.coordinates.url).origin,
          rootPath: resolveRootPath(webdav.coordinates),
          username: webdav.coordinates.username,
        });
        return fields.credentialBindingId;
      } catch {
        // 坐标不合法等于「没有可用身份」，交给入口自己报配置问题。
        return null;
      }
    }
    return this.auth?.authState.accountId ?? null;
  }

  /**
   * 当前设备连的是哪份远端；不相等即视为换了一份云端。
   *
   * 首次同步会静默登记，之后只允许同一份远端继续。不相等 → Notice ＋ 拦下。
   * 返回 true＝可以继续同步。
   */
  private async checkAccountBinding(options: {
    suppressNotice?: boolean;
    allowInitialBind?: boolean;
  } = {}): Promise<boolean> {
    // F2：身份来源按云端分派。原先这里第一句读的是 `authState.accountId`，
    // WebDAV 用户永远没有它，于是整条同步路径在入口就被关死。
    const currentId = await this.activeCloudIdentityId();
    if (!currentId) return false; // 这个云端还没配好／没登录

    const bound = this.state?.boundAccountId;
    if (!bound) {
      if (options.allowInitialBind === false) return false;
      // First sync ever — bind to this account
      this.operationLifecycle.invalidate("account-binding-change");
      await this.state?.bindAccount(currentId);
      return true;
    }
    if (bound !== currentId) {
      if (!options.suppressNotice) {
        this.noticeCenter.show({
          key: "account-mismatch",
          message: this.i18n.t("notice.accountMismatch", {
            bound: `${bound.slice(0, 8)}…`,
            current: `${currentId.slice(0, 8)}…`,
          }),
          priority: NOTICE_PRIORITY.critical,
          category: "safety",
        });
      }
      this.diag.warn("lifecycle", `account mismatch — bound=${bound.slice(0, 8)}, current=${currentId.slice(0, 8)}`);
      return false;
    }
    return true;
  }

  /**
   * 当前是否应走 WebDAV 引擎。
   *
   * 判据只看设置：`cloudProvider === "webdav"` 且坐标在位。与界面入口无关
   * ——入口始终可见（2026-11-21 撤掉构建期白名单），运行期分流只认已生效的
   * 云端设置。
   */
  private isWebDavSyncActive(): boolean {
    return this.cloudSettings.provider === "webdav"
      && this.cloudSettings.webdav !== null;
  }

  /** F5：三个状态载体只消费这一份事实；实现已迁控制器。 */
  activeCloudReadiness(): {
    provider: "onedrive" | "webdav";
    initializing: boolean;
    loggedIn: boolean;
    loginPending: boolean;
    sessionPending: boolean;
  } {
    return this.cloudActivationController.activeCloudReadiness();
  }

  /** 冲突详情比较的只读下载口：仅当前 WebDAV 运行时已引导时才有 provider。 */
  activeWebDavConflictReadProvider(): Pick<SyncProviderV2, "downloadFile"> | null {
    return this.webdavRuntime?.peek()?.provider ?? null;
  }

  private async ensureWebDavSyncReady(): Promise<boolean> {
    return await this.cloudActivationController.ensureWebDavSyncReady();
  }

  private async checkAccountBindingForSync(): Promise<boolean> {
    if (!this.hasUnresolvedMutationRecovery()) {
      return this.checkAccountBinding();
    }
    // A restored session reports logged-in before its account is bound (/me
    // or the paired identity token). That pending window is not evidence of a
    // different account: refuse the round without an account-changed block.
    if (!this.auth?.authState.accountId) return false;
    const matches = await this.checkAccountBinding({
      suppressNotice: true,
      allowInitialBind: false,
    });
    if (!matches) {
      await this.pauseForMutationRecoveryBlock("account-changed");
    }
    return matches;
  }

  /** Ensure StateManager has been loaded from disk.
   *  Idempotent — only calls load() on the first invocation. */
  async ensureStateLoaded(): Promise<void> {
    // Settings decide direction, scope, pause and limits. Every state/sync
    // consumer joins the same background read first, so a manual entry that
    // lands before it settles cannot plan against defaults.
    await this.ensureSettingsLoaded();
    if (this._stateLoaded || !this.state) return;
    this.stateLoadPromise ??= this.state.load().then(async () => {
      // M1: a load that settles after unload must not show notices, seed
      // participation, or continue with status/settings work.
      if (this.unloaded) return;
      if (this.state?.consumeCommunityPluginEnablementRetiredThisLoad()) {
        this.noticeCenter.show({
          key: "community-plugin-enablement-retired",
          message: this.i18n.t("notice.communityPlugins.enablementRetired"),
          priority: NOTICE_PRIORITY.info,
          category: "safety",
        });
      }
      try {
        await this.ensureCommunityPluginParticipationInitialized();
      } catch (error) {
        if (this.unloaded) return;
        // File/content sync can remain available, but the community-plugin
        // scope fails closed until its device-local intent can be loaded.
        this.applyCommunityPluginParticipationProjection(
          createEmptyDeviceCommunityPluginParticipation(false),
        );
        this.diag.warn(
          "state",
          "community plugin participation initialization failed",
          describeError(error),
        );
      }
      if (this.unloaded) return;
      this._stateLoaded = true;
      // A pause persisted by an older build because of pending conflicts
      // (conflicts no longer pause automatic sync, 2026-09-01) is stale once
      // the loaded state proves no real pause owner is present. Release it
      // only when conflicts are the sole remaining decision; errors, review,
      // recovery and pending deletes keep the pause intact.
      await this.releaseLegacyConflictOnlyPauseIfSafe();
      // 「待同步」可能来自落盘水位线（重启路径）：与 lastSyncTime 的比较要等
      // 状态就绪，这里补一次状态栏刷新（2026-11-29）。
      this.updateStatusBar();
    }).finally(() => {
      this.stateLoadPromise = null;
    });
    await this.stateLoadPromise;
  }

  /**
   * Release a legacy automatic pause that only owned pending-conflict
   * decisions. Uses the loaded typed state, never raw plugin-data keys, so
   * every real pause owner (errors / review / recovery / pending deletes)
   * keeps the pause. Conflict items alone never pause under the 2026-09-01
   * decision, so a remaining conflict-only pause is safe to clear.
   */
  private async releaseLegacyConflictOnlyPauseIfSafe(): Promise<void> {
    const state = this.state;
    if (
      !this.autoSyncPaused
      || !state
      || !state.isV2StateActive
      || state.planReviewActive
      || state.hasV2StateLoadRecoveryBlock
      || state.hasV2RemoteScopeRecovery
      || (state.mutationLedger?.length ?? 0) > 0
      || (state.pendingRemoteDeletes?.length ?? 0) > 0
      || (state.pendingIssues?.length ?? 0) > 0
      || (state.pendingConflicts?.length ?? 0) === 0
    ) return;
    const latestHistory = latestVisibleSyncHistoryEntry(state.syncHistory);
    const historyIsConflictOnly = !latestHistory
      || (
        latestHistory.errors === 0
        && latestHistory.conflicts > 0
      );
    if (!historyIsConflictOnly) return;
    this.autoSyncPaused = false;
    try {
      await this.saveSyncSettings();
    } catch (error) {
      this.autoSyncPaused = true;
      this.diag.warn(
        "state",
        "failed to persist release of a legacy conflict-only automatic pause",
        error,
      );
      return;
    }
    this.startAutoSync();
    this.diag.log(
      "state",
      "released a legacy conflict-only automatic pause after state load (conflicts no longer pause auto sync)",
      { mutations: 0 },
    );
  }

  private showRsMigrationNotice(kind: RsMigrationNoticeKind): void {
    if (kind === "detect") {
      this.noticeCenter?.show({
        key: "rs-migration-detect",
        message: this.i18n.t("rsMigration.detectNotice"),
        priority: NOTICE_PRIORITY.info,
      });
      return;
    }
    if (kind === "no-one-drive") {
      this.noticeCenter?.show({
        key: "rs-migration-no-onedrive",
        message: this.i18n.t("rsMigration.noOneDriveNotice"),
        priority: NOTICE_PRIORITY.attention,
        durationMs: 12_000,
      });
      return;
    }
    this.noticeCenter?.show({
      key: "rs-migration-detect-failed",
      message: this.i18n.t("rsMigration.detectFailedNotice"),
      priority: NOTICE_PRIORITY.attention,
      durationMs: 8_000,
    });
  }

  private showRsMigrationOfferModal(vaultName: string): Promise<
    { action: "migrate" } | { action: "fresh-sync" } | { action: "dismiss" }
  > {
    return new RsMigrationOfferModal(this.app, {
      title: this.i18n.t("rsMigration.offerTitle"),
      body: this.i18n.t("rsMigration.offerBody", { vault: vaultName }),
      migrate: {
        title: this.i18n.t("rsMigration.offerMigrateTitle"),
        description: this.i18n.t("rsMigration.offerMigrateDesc"),
      },
      fresh: {
        title: this.i18n.t("rsMigration.offerFreshTitle"),
        description: this.i18n.t("rsMigration.offerFreshDesc"),
      },
      crossDeviceNote: this.i18n.t("rsMigration.offerCrossDeviceNote"),
    }).awaitAction();
  }

  private showRsMigrationFailureModal(destinationBlocked: boolean): Promise<
    { action: "retry" } | { action: "fresh-sync" } | { action: "dismiss" }
  > {
    return new RsMigrationFailureModal(this.app, {
      title: this.i18n.t(
        destinationBlocked
          ? "rsMigration.unavailableTitle"
          : "rsMigration.failureTitle",
      ),
      body: destinationBlocked
        ? this.i18n.t("rsMigration.failureBodyDestination")
        : this.i18n.t("rsMigration.failureBody"),
      ...(destinationBlocked
        ? {}
        : { retryLabel: this.i18n.t("rsMigration.failureRetry") }),
      freshLabel: this.i18n.t("rsMigration.failureFreshSync"),
    }).awaitAction();
  }

  private logRsDriveUnavailable(error: unknown): void {
    if (!(error instanceof OneDriveDriveUnavailableError)) return;
    this.diag.warn(
      "state",
      "OneDrive drive is unavailable for this account; first sync deferred",
      {
        mutations: 0,
        accountType: this.auth?.authState.userType ?? null,
        grantedScopes: this.auth?.authState.grantedScopes ?? null,
        statusCode: error.detail?.statusCode ?? null,
        graphCode: error.detail?.graphError?.code ?? null,
        graphMessage: error.detail?.graphError?.message ?? null,
        graphInnerCode: error.detail?.graphError?.innerCode ?? null,
        requestId: error.detail?.graphError?.requestId ?? null,
        drivesProbe: error.detail?.drivesProbe ?? null,
        drivesCount: error.detail?.drivesCount ?? null,
        driveTypes: error.detail?.driveTypes ?? null,
        drivesGraphCode: error.detail?.drivesGraphCode ?? null,
        drivesRequestId: error.detail?.drivesRequestId ?? null,
        drivesError: error.detail?.drivesError ?? null,
      },
    );
  }

  /** Login-time repository notices, migration first: when a paired Remotely
   *  Save repository exists its notice wins the one-shot slot; otherwise the
   *  EasySync join notice may appear.
   *  WebDAV 激活时不发：两条提示都是 OneDrive 云端的首同步机器，登录一台
   *  未使用的云端不该替它发问（2026-11-29 串线清理 S1）。 */
  private async offerPostLoginRepositoryNotices(): Promise<void> {
    if (this.isWebDavSyncActive()) return;
    const rsNoticeShown =
      await this.rsMigrationController.offerNoticeAfterFreshLogin();
    if (!rsNoticeShown) await this.offerVaultJoinNoticeAfterFreshLogin();
  }

  /** One-shot login-time hint for the EasySync join offer: a fresh login
   *  that has never synced may be told the cloud already holds EasySync
   *  repositories under other names, so the first sync can join one. Silent
   *  and side-effect free — detection errors never surface here (the offer
   *  itself is a gain, not a safety gate). */
  private async offerVaultJoinNoticeAfterFreshLogin(): Promise<void> {
    try {
      if (!this.onedrive || !this.state || !this.vaultNameFollowing) return;
      if (
        this.rsAdoptionMarker
        || this.hasCompletedSyncState()
        || this.state.planReviewActive
      ) return;
      const vaultName = this.app.vault.getName();
      const decision = await this.vaultNameFollowing
        .inspectFirstSyncVaultName(vaultName);
      if (decision.kind !== "offer") return;
      this.noticeCenter?.show({
        key: "vault-join-detect",
        message: this.i18n.t("vaultJoin.detectNotice", {
          count: decision.repositories.length,
        }),
        priority: NOTICE_PRIORITY.info,
      });
    } catch (error) {
      this.diag.warn(
        "state",
        "EasySync repository detection after login failed",
        describeError(error),
      );
    }
  }

  /** 首同步前两次云端询问的资格门与依赖（依赖就绪＋从未同步＋已登录＋无待审计划）：
   *  RS 检测、加入检测与其预取共用同一份判据，避免各处复制后漂移。返回 null＝本轮
   *  不做询问；非 null 时给出已验证非空的客户端（TS 收窄不跨方法，这里显式交接）。
   *  云端询问是 OneDrive 的首同步机器：WebDAV 激活时不向未使用的云端发问，
   *  检测失败也不能挡死 WebDAV 的首同步（2026-11-29 串线清理 S1）。 */
  private firstSyncCloudInquiryDeps(): { onedrive: OneDriveClient } | null {
    if (this.isWebDavSyncActive()) return null;
    if (!this.onedrive || !this.syncExecutor || !this.state) return null;
    if (this.hasCompletedSyncState()) return null;
    if (this.state.planReviewActive) return null;
    if (this.auth?.authState.isLoggedIn !== true) return null;
    return { onedrive: this.onedrive };
  }

  /** 名称观察与 RS 旧仓检测并发预取；放弃消费时不留未处理拒绝。 */
  private prefetchFirstSyncNameInspection(): Promise<FirstSyncVaultNameDecision> | null {
    if (!this.firstSyncCloudInquiryDeps() || this.rsAdoptionMarker) return null;
    if (!this.vaultNameFollowing) return null;
    const inspection = this.vaultNameFollowing.inspectFirstSyncVaultName(this.app.vault.getName());
    inspection.catch(() => {});
    return inspection;
  }

  /** 入口只读准备期的取消范围（2026-10-10 R1）：armed 期间两个云端仓库检测可被
   *  「取消同步」中止；弹框询问、搬迁写事务与轮内取消各归各自现役负责点。 */
  private beginEntryCancellation(): AbortController {
    const controller = new AbortController();
    this.entryCancelController = controller;
    this.onedrive?.setAbortSignal(controller.signal);
    this.updateStatusBar();
    this.syncView?.render();
    return controller;
  }

  private endEntryCancellation(): void {
    if (this.entryCancelController === null) return;
    this.entryCancelController = null;
    // 轮内取消由 executor 每轮自持一份信号；这里必须清空，避免留下一枚已中止的
    // 信号让后续所有云端请求立刻失败。
    this.onedrive?.setAbortSignal(null);
    this.updateStatusBar();
    this.syncView?.render();
  }

  /** First-sync join offer (carrier 20261003-2128 §五.3, R1). One observation
   *  decides the route; this method only presents the existing choices. */
  private async maybeOfferExistingVaultJoin(
    prefetched?: Promise<FirstSyncVaultNameDecision> | null,
  ): Promise<FirstSyncEntryDecision> {
    const deps = this.firstSyncCloudInquiryDeps();
    if (!deps || !this.vaultNameFollowing) return { kind: "continue", firstScope: "existing" };
    const vaultName = this.app.vault.getName();
    const decision = await this.firstSyncVaultNameDecision(vaultName, prefetched);
    if (decision.observationDegraded) {
      this.diag.warn(
        "state",
        "EasySync repository name observation was degraded; using the exact-name fallback",
        { mutations: 0 },
      );
    }
    if (decision.kind === "join-existing" || decision.kind === "resume-incomplete") return { kind: "continue", firstScope: "existing" };
    if (decision.kind === "create-fresh") return { kind: "continue", firstScope: "fresh" };
    if (decision.kind === "unavailable") {
      await presentVaultNameUnavailableFlow(this, decision.detail);
      return { kind: "abort" };
    }
    if (decision.kind !== "offer") return { kind: "abort" };
    const repositories = decision.repositories;
    if (!decision.canCreateFresh) {
      await presentVaultNameUnavailableFlow(this, {
        reason: "case-conflict",
        conflictName: decision.caseConflictName,
      }, repositories);
      return { kind: "abort" };
    }
    this.diag.log(
      "state",
      "EasySync join offer shown for a never-synced vault",
      { repositories: repositories.length, mutations: 0 },
    );
    for (;;) {
      const offer = await new VaultJoinOfferModal(this.app, {
        title: this.i18n.t("vaultJoin.offerTitle", { vault: vaultName }),
        titleParams: { vault: vaultName },
        body: this.i18n.t("vaultJoin.offerBody"),
        join: {
          title: this.i18n.t("vaultJoin.offerJoinTitle"),
          description: this.i18n.t("vaultJoin.offerJoinDesc"),
        },
        fresh: {
          title: this.i18n.t("vaultJoin.offerFreshTitle"),
          description: this.i18n.t("vaultJoin.offerFreshDesc"),
        },
      }).awaitAction();
      if (offer.action === "fresh-sync") {
        // 新建仓库会把用户带到一条与云端既有仓库互不相通的新线上，且这个
        // 选择后面很难纠正（改名不清同步状态，首同步询问不会再出现），所以
        // 要一次逐字手输确认（2026-12-01 拍板）。取消＝回到本选择页。
        const created = await this.confirmNewRepositoryCreation();
        if (!created) continue;
        return { kind: "continue", firstScope: "fresh" };
      }
      if (offer.action === "dismiss") return { kind: "abort" };
      await openVaultJoinRepositoryList(this, repositories);
    }
  }

  private firstSyncVaultNameDecision(
    name: string,
    prefetched?: Promise<FirstSyncVaultNameDecision> | null,
  ) {
    return resolveFirstSyncVaultNameForEntry({
      controller: this.vaultNameFollowing, app: this.app, name, t: this.t,
      noticeCenter: this.noticeCenter, diag: this.diag, isCancelled: () => this.entryCancelController?.signal.aborted === true,
      inspection: prefetched ?? undefined,
    });
  }
  /** User chose restore/adopt for a cloud folder renamed outside EasySync. */
  async resolveVaultNameExternalChoice(choice: "restore" | "adopt"): Promise<void> {
    const controller = this.vaultNameFollowing;
    const scope = this.state?.remoteScope ?? null;
    if (!controller || !scope) return;
    await runVaultNameExternalChoice(choice, {
      controller,
      scope,
      acquireSyncLock: () => this.acquireOpLock("sync") !== null,
      releaseSyncLock: () => this.releaseOpLock(),
      showBusy: () => this.showSyncBusyHint(),
      ensureStateLoaded: () => this.ensureStateLoaded(),
      state: this.state,
      t: this.t,
      showNotice: (request) => this.noticeCenter.show(request),
      diagWarn: (error) => {
        this.diag.warn("state", "external vault-name choice failed", describeError(error));
      },
      startManualSync: () => this.startManualSync(),
    });
  }

  /** Whether this session already answered the first-sync entry questions for
   *  the current vault/account. Set when a first-sync entry passes its
   *  inquiries (manual and automatic paths both do this before dispatch), so
   *  later re-entries must not ask again. In-memory on purpose; reset/logout
   *  clear it, and a different vault name or account makes it inapplicable. */
  private firstSyncEntryInquiryAnswered(): boolean {
    const answered = this.firstSyncEntryAnswered;
    return Boolean(
      answered
      && answered.vaultName === this.app.vault.getName()
      && answered.accountId === (this.state?.boundAccountId ?? ""),
    );
  }

  /** Start a first sync (manual trigger from settings).
   *
   *  `entryOptions.skipInquiry` is internal to plan-review recalculation: the
   *  entry-level choices (Remotely Save adoption, vault join/create) were
   *  already answered for the review being recalculated, so a settings change
   *  must not replay them. Normal first-sync entries keep asking. */
  async startFirstSync(
    options: SyncRunOptions = {},
    entryOptions: { skipInquiry?: boolean } = {},
  ): Promise<void> {
    if (!this.syncExecutor) return;
    if (this.acquireOpLock("sync")) {
      this.showSyncBusyHint();
      return;
    }
    try {
    await this.ensureStateLoaded();
    if (await this.dispatchV2StateLoadBlockIfPresent(
      "first",
      "blocked first sync result",
    )) return;
    if (this.isWebDavSyncActive()) {
      if (!await this.ensureWebDavSyncReady()) return;
    } else if (!await this.checkAccountBindingForSync()) {
      return;
    }
    const recoverV2RemoteScope =
      this.state?.hasV2RemoteScopeRecovery === true;
    if (
      recoverV2RemoteScope
      && this.state?.awaitingV2RemoteScopeDecision
    ) {
      await this.clearLegacyRemoteScopeReview();
    }
    if (this.state?.planReviewActive && !recoverV2RemoteScope) {
      await this.activateSyncView();
      this.syncView?.render();
      return;
    }
    // 面板先开：用户点完同步马上能在侧栏看到「同步进行中…」，而不是等云端
    // 仓库检测（实测 6.5 秒以上）跑完才把面板弹出来（2026-10-10 拍板）。
    await this.activateSyncView();
    let rsMigration: "migrated" | "fresh" | "abort" = "fresh";
    let firstScopeIntent: "existing" | "fresh" | undefined;
    if (
      entryOptions.skipInquiry !== true
      && !this.firstSyncEntryInquiryAnswered()
    ) {
      // 只读准备期＝可取消窗口（2026-10-10 R1）：两个云端仓库检测并发（R4），
      // 期间侧栏主动作显示现役「取消同步」；进入弹框/写事务前由各自负责点收回。
      const entryCancel = this.beginEntryCancellation();
      try {
        const nameInspection = this.prefetchFirstSyncNameInspection();
        rsMigration = await this.rsMigrationController.maybeRunOffer();
        if (rsMigration === "abort") return;
        if (rsMigration !== "migrated") {
          const vaultJoin = await this.maybeOfferExistingVaultJoin(nameInspection);
          if (vaultJoin.kind === "abort") return;
          firstScopeIntent = vaultJoin.firstScope;
        }
        // 取消落在最后一段（检测已结束、还没派发）：本轮作废，不进入同步。
        if (entryCancel.signal.aborted) return;
      } finally {
        this.endEntryCancellation();
      }
    } else {
      firstScopeIntent = this.firstSyncEntryAnswered?.firstScope;
    }
    // 入口问题（或计划重算的续做）已经通过：本会话后续手动/自动入口
    // 不再重问；重置、退出登录、换库名或换账号会让它失效。
    this.firstSyncEntryAnswered = {
      vaultName: this.app.vault.getName(),
      accountId: this.state?.boundAccountId ?? "",
      ...(firstScopeIntent ? { firstScope: firstScopeIntent } : {}),
    };
    await this.dispatchSyncRun({
      mode: "first",
      options: {
        ...options,
        ...(rsMigration === "migrated" ? { rsAdoptionPending: true } : {}),
        ...(firstScopeIntent && options?.readOnlyPreview !== true
          ? { firstRemoteScopeIntent: firstScopeIntent }
          : {}),
        ...(recoverV2RemoteScope
          ? { recoverV2RemoteScope: true }
          : {}),
      },
      logLabel: "first sync result",
    });
    } catch (error) {
      // A rejection here means the run never started (executor.run owns
      // in-run errors); the lock is still released by the finally below.
      this.presentSyncEntryFailure(error, "first sync");
    } finally {
      this.releaseOpLock();
    }
  }

  /** One-shot feedback for sync-entry clicks while sync work already holds
   *  the operation lock; reuses the executor's own "already running" phrase.
   *  Feedback category (no explicit category) shows at every popups level.
   *  Each bounce also names the current holder in the log — a dead-click
   *  report with zero rejection lines cannot otherwise say WHO held the
   *  entry (2026-10-28 真机窗口持锁者只能靠排除法反推). */
  private showSyncBusyHint(): void {
    this.diag?.log(
      "state",
      "sync entry click bounced — operation lock held",
      { holder: this.opLock },
    );
    this.noticeCenter?.show({
      key: "sync-busy-hint",
      message: this.i18n.t("result.alreadyRunning"),
      priority: NOTICE_PRIORITY.action,
      durationMs: 2_000,
    });
  }

  /** Unified presentation for a sync entry that was rejected before the run
   *  could start: one diagnostic line keeps the cause, one failure Notice
   *  gives the user feedback. Feedback category (no explicit category) shows
   *  at every popups level; the single key updates in place on repeats. */
  private presentSyncEntryFailure(error: unknown, context: string): void {
    const detail = presentKnownError(describeError(error), this.i18n.t.bind(this.i18n), this.i18n.language as "en" | "zh-cn") ?? describeError(error);
    this.diag?.error(
      "state",
      `sync entry did not start (${context})`,
      describeError(error),
    );
    this.noticeCenter?.show({
      key: "sync-entry-failed",
      message: this.i18n.t("result.syncNotStarted", {
        message: detail,
      }),
      priority: NOTICE_PRIORITY.failure,
    });
  }

  /** Start a manual sync */
  async startManualSync(): Promise<void> {
    if (!this.syncExecutor) return;
    if (!this.hasCompletedSyncState() && !(this.state?.planReviewActive ?? false)) {
      await this.startFirstSync();
      return;
    }
    if (this.acquireOpLock("sync")) {
      // A run (or other sync work) is already in flight. Ribbon / command
      // entries give no other signal, so surface one-shot feedback instead of
      // a silent return; same key updates in place on repeated clicks.
      this.showSyncBusyHint();
      return;
    }
    try {
    await this.ensureStateLoaded();
    if (await this.dispatchV2StateLoadBlockIfPresent(
      "manual",
      "blocked manual sync result",
    )) return;
    if (this.isWebDavSyncActive()) {
      // WebDAV 不走 OneDrive 的账号绑定闸（没有 Graph accountId）；改走运行时
      // 引导，失败即不进入本轮。isSessionPending 是 OneDrive 的登录机器状态，
      // 不得挡下 WebDAV 的手动同步（2026-11-29 串线清理 S1）。
      if (!await this.ensureWebDavSyncReady()) return;
    } else {
      // 从 WebDAV 切回 OneDrive：执行器上还挂着 WebDAV provider 时必须换回来，
      // 否则会用错误的云端跑 OneDrive 配置。
      this.cloudActivationController.restoreOneDriveProviderIfNeeded();
      // A pending session used to make this entry return silently. Give the
      // click one live verification attempt; the existing busy state covers the
      // wait, and the background retry chain continues if it cannot bind. No
      // separate failure surface is added: the root cause (a transient provider
      // outage) is handled by the retry mechanism, not by compensation UI.
      if (this.auth?.isSessionPending) {
        const verified = await this.auth.verifyAccountNow({ allowBootstrap: true });
        if (!verified) return;
      }
      if (!await this.checkAccountBindingForSync()) return;
    }

    // 改名之后先判一次：能不能直接沿用已提交的云端目录（2026-12-01）。
    // 改名不清同步状态，`hasCompletedSyncState()` 仍为真，所以首同步询问与
    // 登录提示都不会再出现；不同步这一步，用户就永远没有"加入"的入口。
    // V2 stable-identity vaults decide names inside the round gate before scan/plan.
    if (!(this.vaultNameFollowing !== null && this.state?.isV2StateActive === true)
      && !await this.resolveRenamedVaultBeforeSync()) return;

    // If a plan review is pending, execute it directly — but keep the
    // reviewed bundle in state until SyncExecutor re-validates its digest.
    const recoverV2RemoteScope =
      this.state?.hasV2RemoteScopeRecovery === true;
    const awaitingRemoteScopeDecision =
      this.state?.awaitingV2RemoteScopeDecision === true;
    if (awaitingRemoteScopeDecision) {
      await this.clearLegacyRemoteScopeReview();
    }
    const skipConfirmation = awaitingRemoteScopeDecision
      ? false
      : (this.state?.planReviewActive ?? false);
    const reviewedAuthorization = skipConfirmation
      ? this.state?.planReviewAuthorization ?? undefined
      : undefined;
    const acknowledgeMigrationRisk =
      reviewedAuthorization?.reviewKind === "v2-migration";
    const createFirstV2Protocol =
      reviewedAuthorization?.reviewKind === "v2-first-sync"
      || reviewedAuthorization?.reviewKind === "v2-rs-adoption";
    if (
      acknowledgeMigrationRisk
      && !await this.acknowledgeV2MigrationRisk()
    ) return;

    await this.dispatchSyncRun({
      mode: "manual",
      skipConfirmation,
      reviewedAuthorization,
      options: {
        ...(recoverV2RemoteScope
          ? { recoverV2RemoteScope: true }
          : {}),
        ...(acknowledgeMigrationRisk || createFirstV2Protocol
          ? { acknowledgeMigrationRisk: true }
          : {}),
      },
      logLabel: "manual sync result",
    });
    } catch (error) {
      this.presentSyncEntryFailure(error, "manual sync");
    } finally {
      this.releaseOpLock();
    }
  }

  /**
   * 库改名之后、手动同步之前的一次判定（2026-12-01，2026-12-02 收窄为纯改名）。
   *
   * 只在意一种处境：这台设备同步过（有已提交的云端目录），但当前库名和那个
   * 目录的名字对不上。**这个场景真实可达的唯一路径是在文件资源管理器里改库
   * 文件夹名后重开 Obsidian**——Obsidian 的库名取自文件夹名，且同步状态存在
   * 与库名无关的 localStorage 键上，所以重开后名字变了、状态还在。而在
   * Obsidian 内部改名会被宿主直接拒绝（「不能重命名正在打开的仓库」）；从库
   * 列表改名则会新建一个文件夹、变成一个没有状态的新库。
   *
   * 判定结果只有两种走向：
   *
   * - `free`（本机名下没有别的仓库占位）：纯改名。把 storage 名绑到云端真名，
   *   本轮继续正常同步。**没有任何界面**——用户不需要重置，也不需要被问一句
   *   已经确定的事。
   * - `occupied`（本机名下已有另一条同步线）：绝不自动跟随（会把本机内容推进
   *   别人的仓库），**也不给"加入"按钮**——真正接管另一个 scope 要换掉已提交
   *   envelope 并退役全部锚点，是独立的高风险改动。这里只留痕，让既有恢复链
   *   按它自己的语义停车。
   *
   * 曾经设计过一屏「要加入这个仓库吗？」，已废弃：名字改到与云端一致时，首同步
   * 的同名快通道本就命中并静默认领，那一屏问的是已经确定的事（2026-12-02）。
   *
   * 边界：只在 V2 活跃且没有未结算账本时介入；其余情况原样返回 true，让既有
   * 恢复链按它自己的语义处理。不改云端、不改任何文件名、不改用户的库名。
   */
  private async resolveRenamedVaultBeforeSync(): Promise<boolean> {
    const client = this.onedrive;
    const state = this.state;
    if (!client || !state || typeof client.resolveCommittedScopeAfterRename !== "function") {
      return true;
    }
    if (!state.isV2StateActive || state.mutationLedger.length > 0) return true;
    const committed = state.remoteScope;
    if (!committed) return true;
    try {
      const outcome = await client.resolveCommittedScopeAfterRename(
        this.app.vault.getName(),
        {
          driveId: committed.driveId,
          vaultFolderId: committed.vaultFolderId,
          filesRootId: committed.filesRootId,
        },
      );
      if (outcome.kind === "unreachable") return true;
      if (outcome.kind === "free") {
        if (outcome.cloudName !== this.app.vault.getName()) {
          this.diag.log(
            "state",
            "vault was renamed; continuing on the committed cloud directory",
            {
              cloudNameLength: outcome.cloudName.length,
              localNameLength: this.app.vault.getName().length,
              mutations: 0,
            },
          );
        }
        return true;
      }
      // occupied：本机现在这个名字，云端已被**另一条同步线**占着。既不能自动
      // 跟随（会把本机内容推进别人的仓库），也不给"加入"按钮——真正接管另一个
      // scope 需要换掉已提交 envelope 并退役全部锚点，属独立的高风险改动。
      // 这里只如实留痕，让既有恢复链按它的语义停车，不假装已经给了选择。
      this.diag.warn(
        "state",
        "vault name now matches a different cloud repository; keeping the existing recovery path",
        {
          cloudNameLength: outcome.cloudName.length,
          occupyingIdLength: outcome.occupiedVaultFolderId.length,
          mutations: 0,
        },
      );
      return true;
    } catch (error) {
      // 判定本身失败不改变现役行为：交给既有恢复链。
      this.diag.warn(
        "state",
        "rename resolution failed; keeping the existing recovery path",
        describeError(error),
      );
      return true;
    }
  }

  /** 「作为新仓库同步」的逐字门槛（2026-12-01）。门槛本体用共享
   *  `TypedGateModal`，与切云端／切单向同一形态：短语逐字一致前「新建」
   *  不可用，Esc／点外部＝取消（返回 false，调用方回到选择页）。 */
  private async confirmNewRepositoryCreation(
    messageKey:
      | "vaultJoin.createGateMessage"
      | "syncPlan.remoteScopeNewRepositoryMessage" =
        "vaultJoin.createGateMessage",
  ): Promise<boolean> {
    const { TypedGateModal, typedGateViews } = await import(
      "./ui/typed-gate-modal"
    );
    return new TypedGateModal(
      this.app,
      typedGateViews(this.i18n.t.bind(this.i18n), {
        title: "vaultJoin.createGateTitle",
        message: messageKey,
        input: "vaultJoin.createGateInput",
        phrase: "vaultJoin.createGatePhrase",
        confirm: "vaultJoin.createGateConfirm",
        cancel: "confirm.cancel",
      }),
    ).awaitDecision();
  }

  private async acknowledgeV2MigrationRisk(): Promise<boolean> {
    const t = this.t;
    return new ConfirmModal(
      this.app,
      t("syncPlan.migrationConfirmTitle"),
      t("syncPlan.migrationConfirm"),
      t("confirm.cancel"),
      {
        message: t("syncPlan.migrationConfirmMessage"),
      },
    ).awaitConfirm();
  }

  /**
   * Persist the plan's conflict and delete items to state, then show
   * a lightweight alert. Sync pauses until the user clicks "确认执行"
   * in the sidebar. Returns false to indicate the sync should pause.
   */
  private async showPlanAlert(
    kind: "firstSync" | "threshold",
    plan: SyncPlan,
  ): Promise<boolean> {
    const t = this.t;

    const canonicalReview = plan.canonicalReview;
    if (!canonicalReview) {
      throw new Error(
        "Cannot persist a plan review without canonical review counts",
      );
    }
    const counts = canonicalReview.counts;
    if (!plan.scope) {
      throw new Error("Cannot persist a plan review without a complete sync scope");
    }
    // Capture the previous canonical identity before it is overwritten by
    // setPlanReviewBundle below. When the plan did not actually change the
    // regenerated alert can be skipped entirely — the sidebar still holds the
    // same review from the previous round.
    const previousIdentity = this.state?.planReviewCanonicalIdentity ?? null;
    if (plan.reviewKind !== undefined) {
      const hold = this.state!.activeV2MigrationHold;
      if (
        !hold
        || !sameSyncScope(hold.scope, plan.scope)
        || !sameCanonicalPlanIdentityV2(
          hold.canonicalIdentity,
          plan.canonicalIdentity,
        )
      ) {
        throw new Error(
          "Cannot display a V2 activation review without its durable hold",
        );
      }
    } else {
      await this.state!.setPlanReviewBundle(
        plan.items,
        counts,
        plan.scope,
        plan.canonicalIdentity,
      );
    }

    // Refresh sidebar to show plan review section
    this.updateStatusBar();
    this.syncView?.render();

    // When a regenerated plan is byte-for-byte identical to the review that
    // was already sitting in the sidebar there is nothing new to show. The
    // user still needs to confirm in the sidebar, so we still pause.
    if (
      kind === "threshold"
      && previousIdentity
      && plan.canonicalIdentity
      && sameCanonicalPlanIdentityV2(previousIdentity, plan.canonicalIdentity)
    ) {
      this.diag?.log(
        "state",
        "regenerated plan review is identical — skipping repeat alert",
        { mutations: 0 },
      );
      return false;
    }

    const firstTime = kind === "firstSync";
    // First-use education (no competing sync tools / not a backup) moved to
    // the login gate; the plan alert stays single-purpose.
    const messages = firstTime
      ? [t("syncPlan.readyMessage")]
      : [t("syncPlan.reviewUpdatedMessage")];
    const modal = new SyncPlanAlertModal(
      this.app,
      t(firstTime
        ? "syncPlan.readyTitle"
        : "syncPlan.reviewUpdatedTitle"),
      messages,
      t("syncPlan.viewButton"),
      () => { void this.activateSyncView(); },
    );
    modal.open();

    // Always return false — sync pauses for sidebar confirmation
    return false;
  }

  // ---- Progress helpers ----

  private shouldSuppressSyncNotice(): boolean {
    const leftSidebar = this.app.workspace.leftSplit;
    if (!leftSidebar) return false;
    const easySyncViewVisibleInLeftSidebar = this.app.workspace
      .getLeavesOfType(SYNC_VIEW_TYPE)
      .some((leaf) => {
        const parent = leaf.parent;
        const belongsToLeftSidebar = parent === leftSidebar
          || parent.parent === leftSidebar;
        return belongsToLeftSidebar && leaf.view.containerEl.isShown();
      });
    return shouldSuppressSyncNoticeForVisibleSidebar({
      leftSidebarCollapsed: leftSidebar.collapsed,
      easySyncViewVisibleInLeftSidebar,
    });
  }

  private clearSyncLifecycleNotice(): void {
    this.syncPanelController.clearSyncLifecycleNotice();
  }

  private refreshSyncNoticeVisibility(): void {
    if (this.shouldSuppressSyncNotice()) {
      this.syncPanelController.clearSuppressedSyncNotice();
      return;
    }
    if (this.syncExecutor?.isRunning) this.renderSyncNoticeProgress();
  }

  private beginSyncNotice(): void {
    this.syncPanelController.beginSyncNotice();
  }

  private scheduleSyncNoticeUpdate(): void {
    this.syncPanelController.scheduleSyncNoticeUpdate();
  }

  private renderSyncNoticeProgress(): void {
    this.syncPanelController.renderSyncNoticeProgress();
  }

  /** Structured run-fact checks for sync results. Localised-message
   *  comparisons remain only as a fallback for results without runFacts
   *  (review 2026-09-02 finding ⑥: runFacts is the primary signal). */
  private isCancelled(result: SyncResult): boolean {
    return result.runFacts?.termination === "cancelled"
      || result.message === this.i18n.t("result.cancelled");
  }

  private isPlanReviewPaused(result: SyncResult): boolean {
    return result.runFacts?.planReviewPaused === true
      || result.message === this.i18n.t("result.pausedForReview");
  }

  private finishSyncNotice(result: SyncResult): void {
    this.syncPanelController.finishSyncNotice(result);
  }

  /** Forward progress from executor to the store for sync-view display.
   *  Phase and progress are set directly by the executor on the store;
   *  this callback only triggers UI refresh. */
  private handleProgress(_current: number, _total: number, _currentFile: string): void {
    this.syncPanelController.handleProgress(_current, _total, _currentFile);
  }

  /** Track byte-level progress for the current file download */
  private handleFileProgress(downloaded: number, total: number): void {
    this.syncPanelController.handleFileProgress(downloaded, total);
  }

  /** Track a completed file in the progress store */
  private handleFileComplete(
    path: string,
    actionType: SyncActionType,
    success: boolean,
    reason?: string,
    fileSize?: number,
    sourcePath?: string,
    /** A3 (2026-10-26): evidence-only failure facts from the executor. Stored
     *  on the progress row (and therefore on the history entry) verbatim; it
     *  never changes the row's status, wording or any decision. */
    error?: SyncFileErrorFactV1,
    /** Explicit executor fact: true for rows counted in `result.deferred`,
     *  false for non-deferred RetryLater/breaker rows, absent on legacy rows. */
    deferred?: boolean,
  ): void {
    this.syncPanelController.handleFileComplete(
      path,
      actionType,
      success,
      reason,
      fileSize,
      sourcePath,
      error,
      deferred,
    );
  }

  /**
   * Record EasySync's own bundle arriving over the ordinary sync path.
   *
   * Only full-sync downloads count: a side-action "keep cloud" choice is an
   * explicit user decision and carries its own semantics. The reminder is
   * refreshed once at round end only when no bundle path is still failed: if
   * manifest.json landed but another member is still deferred, retiring the
   * prompt mid-round would leave neither the prompt nor the restart notice.
   * Failure is tracked per path so a later continuation pass that successfully
   * settles the same member clears it instead of leaving the round poisoned.
   */
  private trackSelfSyncBundleUpdate(
    path: string,
    actionType: SyncActionType,
    success: boolean,
  ): void {
    if (actionType !== SyncActionType.Download) return;
    if (this.progressStore.state.activityKind !== "fullSync") return;
    if (
      !isEasySyncSelfSyncFilePath(
        path,
        getConfigDir(this.app.vault),
        this.manifest.id,
        this.manifest.dir,
      )
    ) {
      return;
    }
    const selfSyncKey = normalizeVaultPathKey(path);
    if (!success) {
      this.selfSyncBundleFailedPathsThisRound.add(selfSyncKey);
      return;
    }
    this.selfSyncBundleFailedPathsThisRound.delete(selfSyncKey);
    this.selfSyncBundleDownloadedThisRound = true;
    if (selfSyncKey.endsWith("/manifest.json")) {
      this.selfSyncManifestDownloadedThisRound = true;
    }
  }

  /** Read-and-clear the round's own-bundle facts; the caller owns announcing
   *  them. Consume-once keeps an executor-busy rejection or a reset-owned
   *  round from re-emitting the previous round's facts. */
  private consumeSelfSyncBundleUpdateFact(): {
    downloaded: boolean;
    manifestDownloaded: boolean;
    failed: boolean;
  } {
    const fact = {
      downloaded: this.selfSyncBundleDownloadedThisRound,
      manifestDownloaded: this.selfSyncManifestDownloadedThisRound,
      failed: this.selfSyncBundleFailedPathsThisRound.size > 0,
    };
    this.selfSyncBundleDownloadedThisRound = false;
    this.selfSyncManifestDownloadedThisRound = false;
    this.selfSyncBundleFailedPathsThisRound.clear();
    return fact;
  }

  /**
   * A row already shown as done is not durable after all: its batch's shared
   * checkpoint failed, or the round was cancelled before that checkpoint
   * committed. Flip the row where it stands and keep the reason — a shown
   * success never disappears silently. The file's own work is still recorded
   * in the mutation receipts; the next round's recovery settles it.
   */
  private handleFileReverted(path: string, reason: string): void {
    this.syncPanelController.handleFileReverted(path, reason);
  }

  async cancelSync(): Promise<void> {
    this.cancelDescendantFileReconstructionContinuation();
    const entryCancel = this.entryCancelController;
    if (entryCancel) {
      // 入口只读准备期（2026-10-10 R1）：中止两个云端仓库检测，本轮直接作废
      // ——等价于用户在询问弹框里按 ✕，复用现役取消回执句。写事务不在此列
      // （arm 在进入弹框/事务前已收回）。
      this.diag.log(
        "execute",
        "sync entry cancelled during repository preparation",
        { mutations: 0 },
      );
      entryCancel.abort();
      this.noticeCenter?.show({
        key: "sync-entry-cancelled",
        message: this.i18n.t("notice.sync.cancelled"),
        priority: NOTICE_PRIORITY.attention,
        durationMs: 6_000,
      });
      return;
    }
    if (!this.syncExecutor?.hasActivityInFlight) return;
    this.progressStore.requestCancel();
    this.scheduleSyncNoticeUpdate();
    this.syncExecutor.invalidateLifecycle("cancel");
    this.diag.log("execute", "sync activity cancellation requested, waiting for drain...");
    this.updateStatusBar();
    this.syncView?.render();

    const deadline = Date.now() + 30_000;
    while (this.syncExecutor.hasActivityInFlight && Date.now() < deadline) {
      await new Promise<void>((resolve) => compatSetTimeout(() => resolve(), 100));
    }

    if (this.syncExecutor.hasActivityInFlight) {
      this.diag.warn("execute", "sync activity did not drain within 30s timeout");
    } else {
      this.diag.log("execute", "sync activity drained after cancellation");
    }

    this.updateStatusBar();
    this.syncView?.render();
  }

  private async invalidateAndDrainSyncActivity(reason: string): Promise<boolean> {
    this.cancelDescendantFileReconstructionContinuation();
    const executor = this.syncExecutor;
    if (!executor) {
      this.operationLifecycle.invalidate(reason);
      return true;
    }

    if (executor.isRunning) {
      this.progressStore.requestCancel();
    }
    executor.invalidateLifecycle(reason);

    const deadline = Date.now() + 30_000;
    while ((executor.hasActivityInFlight || this.opLock !== null) && Date.now() < deadline) {
      await new Promise<void>((resolve) => compatSetTimeout(() => resolve(), 100));
    }
    if (executor.hasActivityInFlight || this.opLock !== null) {
      this.diag.warn("lifecycle", `${reason} blocked because old sync work did not drain within 30s`);
      return false;
    }
    return true;
  }

  /** Reset sync state safely — cancels running sync, acquires lock, clears state. */
  async resetSyncState(): Promise<void> {
    // Reset is the exit users are pointed at when a load fails, so this
    // pre-flight is best effort: letting it reject would seal off the very path
    // that recovers from a failed load. The load inside the try below decides
    // what the reset may act on: a settings failure fails closed with the
    // normal notice path, a state failure is reported and the reset proceeds.
    await this.ensureStateLoaded().catch(() => undefined);
    if (!await this.invalidateAndDrainSyncActivity("reset")) {
      this.noticeCenter.show({
        key: "reset-lock-busy",
        message: this.i18n.t("result.lockBusy"),
        priority: NOTICE_PRIORITY.attention,
      });
      return;
    }
    // A completed round may still be publishing its recovery hint off the
    // critical path; let it finish before the reset invalidates the state it
    // was derived from (a hint write must never land after this decision).
    // Optional guard keeps test doubles and older runtime holders valid.
    if (typeof this.syncExecutor?.settleBackgroundTasks === "function") {
      await this.syncExecutor.settleBackgroundTasks().catch(() => undefined);
    }
    const holder = this.acquireOpLock("reset");
    if (holder) {
      this.noticeCenter.show({
        key: "reset-lock-busy",
        message: this.i18n.t("result.lockBusy"),
        priority: NOTICE_PRIORITY.attention,
      });
      return;
    }
    try {
      // The pre-flight above is best effort; this is the load the reset acts
      // on. A failed settings read must fail closed here: the reset re-saves
      // the in-memory settings at the end, so persisting defaults over the
      // user's settings would be worse than a visible failure. A failed state
      // read is the case reset exists for: report it and let the reset run.
      try {
        await this.ensureStateLoaded();
      } catch (error) {
        try {
          await this.ensureSettingsLoaded();
        } catch (settingsError) {
          this.diag.error(
            "state",
            "local sync state reset failed",
            settingsError instanceof Error
              ? `${settingsError.name}: ${settingsError.message}`
              : String(settingsError),
          );
          this.noticeCenter.show({
            key: "reset-failed",
            message: this.i18n.t("settings.reset.failed"),
            priority: NOTICE_PRIORITY.attention,
            durationMs: 10_000,
          });
          return;
        }
        this.diag.warn(
          "state",
          "reset proceeding after the local state load failed",
          error instanceof Error
            ? `${error.name}: ${error.message}`
            : String(error),
        );
      }
      // The reset is definitely starting: capture a pre-reset report for
      // every variant (normal / isolated / forced). Best-effort by contract —
      // a failed report never blocks the exit. resetSnapshot=true keeps this
      // file the raw pre-reset evidence (no prior-reset history embedded).
      const preResetReportFile = await this.generateDiagnosticReport(true);
      let isolatedRecoveries: ConservativeResetEntries | null = null;
      let forceReset = false;
      if (this.hasResetBlockingRecovery()) {
        const disposition = await this.settleResetBlockingRecovery();
        if (disposition.kind === "blocked") {
          // Third tier: the conservative preflight cannot settle the
          // unresolved evidence. Instead of aborting (a reset dead-end in the
          // exact field where reset is needed most), disclose consequences
          // and let the user authorize a forced reset. Remote data is never
          // touched; only local tracking is terminated (audited).
          if (!await this.confirmForcedReset()) {
            return;
          }
          forceReset = true;
        }
        if (disposition.kind === "isolated") {
          isolatedRecoveries = disposition.entries;
        }
      }
      try {
        if (forceReset) {
          await this.state?.forceReset();
        } else if (isolatedRecoveries) {
          try {
            await this.state?.resetPreservingIsolatedMutationRecovery(
              isolatedRecoveries,
            );
          } catch (error) {
            if (!(error instanceof ConservativeResetBlockedError)) throw error;
            // The conservative reset refused to preserve the isolated
            // evidence (e.g. an unreceipted create upload is not admissible
            // for a reset capsule). Escalate to the same user-authorized
            // forced-reset contract as the blocked disposition — without
            // this the isolated path is a reset dead end (issue #17).
            this.diag.warn(
              "state",
              "conservative local reset kept unresolved recovery evidence",
              describeError(error),
            );
            if (!await this.confirmForcedReset()) {
              this.showMutationRecoveryResetBlockedNotice();
              return;
            }
            // The forced reset is what actually executes here; the marker's
            // variant must reflect the operation, not the original intent.
            forceReset = true;
            await this.state?.forceReset();
          }
        } else {
          await this.state?.reset();
        }
      } catch (error) {
        if (error instanceof ConservativeResetBlockedError) {
          this.diag.warn(
            "state",
            "conservative local reset kept unresolved recovery evidence",
            describeError(error),
          );
          this.showMutationRecoveryResetBlockedNotice();
          return;
        }
        // The diagnostic report serializes details as JSON, which turns a raw
        // Error into `{}` (F14). Extract the name and message so the real
        // error text reaches the report.
        this.diag.error(
          "state",
          "local sync state reset failed",
          error instanceof Error
            ? `${error.name}: ${error.message}`
            : String(error),
        );
        this.noticeCenter.show({
          key: "reset-failed",
          message: this.i18n.t("settings.reset.failed"),
          priority: NOTICE_PRIORITY.attention,
          durationMs: 10_000,
        });
        return;
      }
      // Reset leaves the follow set; network failure must not block the recovery exit.
      await this.vaultNameFollowing?.unregisterCurrentDevice().catch((error) => {
        this.diag.warn("state", "reset continued after vault-name deregistration failed", describeError(error));
      });
      // The provider may still hold the pre-reset folder identities: reset
      // clears the local baseline but the client caches resolved scopes for
      // the session. Reset is the user's exit from a dead cloud scope, so drop
      // that cache and let the next round resolve the live path again instead
      // of reusing the old root (2026-11-26 field: cloud vault rebuilt, reset
      // appeared ineffective because the old filesRootId kept coming back).
      this.onedrive?.invalidateVaultScope(this.app.vault.getName());
      // 重置会丢弃本地基线，改名绑定（"继续用原目录"的已确认结论）随之失效，
      // 否则重置后仍会被旧绑定拽回原来的云端目录。
      this.onedrive?.forgetRenameBinding(this.app.vault.getName());
      // V2 participation is part of the discarded local baseline. Keep the
      // user's current sync settings, then let the next V2 join rebuild a new
      // participation projection from those settings and current file facts.
      this.communityPluginParticipation = null;
      this.communityPluginParticipationInitializationPromise = null;
      // 重置已清掉落盘的 RS 采用标记：内存同步清空，避免重置后下一轮仍按 RS 采用处理。
      this.rsAdoptionMarker = null;
      // Reset lineage lives in the settings domain (survives the reset) so
      // any later report can attribute its logs and embed the pre-reset
      // snapshot. Recorded only after the reset has actually happened.
      this.lastResetFacts = {
        resetAt: Date.now(),
        variant: forceReset ? "forced" : isolatedRecoveries ? "isolated" : "normal",
        ...(preResetReportFile !== undefined ? { preResetReportFile } : {}),
        pluginVersion: this.manifest.version,
      };
      // 规则行的「已读」记忆随重置一并清空（2026-10-12 用户裁决）：重置是用户的大扫除出口，设置页的规则随之重新显示——不再单设恢复入口、零新增文案。
      this.acknowledgedRules = [];
      // 「今日不再提醒」也随重置清空，让云同步环境提醒按当前事实重新出现。
      this.vaultCloudClientWarningSnoozeDate = "";
      // 重置丢弃本机基线，「待同步」的水位线一并清空：重置后的重新加入由各自的入口承接，不再让旧改动时间在状态栏上继续亮着。
      this.localChangeWatermark.clear();
      try {
        await this.saveSyncSettings();
        await this.scanner?.clearScanCache();
      } catch (error) {
        // The diagnostic report serializes a raw Error as `{}` (F14).
        this.diag.error(
          "state",
          "local reset maintenance failed",
          error instanceof Error
            ? `${error.name}: ${error.message}`
            : String(error),
        );
        this.noticeCenter.show({
          key: "reset-failed",
          message: this.i18n.t("settings.reset.failed"),
          priority: NOTICE_PRIORITY.attention,
          durationMs: 10_000,
        });
        return;
      }
      this.noticeCenter.show({
        key: "reset-complete",
        message: this.i18n.t("settings.reset.done"),
        priority: NOTICE_PRIORITY.action,
      });
      // A reset starts a new sync history: the next first-sync entry must be
      // free to ask the entry questions again.
      this.firstSyncEntryAnswered = null;
      const leftoverDirectories =
        this.state?.lastResetLeftoverDirectories ?? [];
      if (leftoverDirectories.length === 1) {
        this.noticeCenter.show({
          key: "reset-leftover-directories",
          message: this.i18n.t("settings.reset.leftoverDirectoryOne", {
            directory: leftoverDirectories[0],
          }),
          priority: NOTICE_PRIORITY.attention,
          durationMs: 15_000,
        });
      } else if (leftoverDirectories.length > 1) {
        this.noticeCenter.show({
          key: "reset-leftover-directories",
          message: this.i18n.t("settings.reset.leftoverDirectoryMany", {
            count: leftoverDirectories.length,
          }),
          priority: NOTICE_PRIORITY.attention,
          durationMs: 15_000,
        });
      }
      this.updateStatusBar();
      this.syncView?.render();
    } catch (error) {
      // Unexpected failures outside the guarded sub-steps above still report
      // through the same notice path: the reset entry must never reject into
      // a caller with no handler (the button would look dead).
      this.diag.error(
        "state",
        "local sync state reset failed",
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error),
      );
      this.noticeCenter.show({
        key: "reset-failed",
        message: this.i18n.t("settings.reset.failed"),
        priority: NOTICE_PRIORITY.attention,
        durationMs: 10_000,
      });
    } finally {
      this.releaseOpLock();
    }
  }

  /**
   * A reset owns the shared operation lock for one recovery-only observation.
   * The canonical executor may settle existing evidence, but it cannot enter
   * ordinary planning. Any remaining, corrupt, quarantined, or unavailable
   * evidence keeps the reset fail-closed and retryable.
   */
  private async settleResetBlockingRecovery():
    Promise<ResetMutationRecoveryDisposition> {
    const state = this.state;
    if (!state || !this.hasResetBlockingRecovery()) {
      return { kind: "settled" };
    }
    if (
      !this.syncExecutor
      || !state.isV2StateActive
      || state.hasV2StateLoadRecoveryBlock
      || state.hasV2RemoteScopeRecovery
      || state.hasMutationLedgerCorruption
      || state.hasMutationRecoveryQuarantineCorruption
      || (state.mutationRecoveryQuarantine?.length ?? 0) > 0
      || (state.mutationLedger?.length ?? 0) === 0
    ) return { kind: "blocked" };

    try {
      if (!await this.checkAccountBinding({
        suppressNotice: true,
        allowInitialBind: false,
      })) return { kind: "blocked" };

      this.diag.log(
        "execute",
        "reset preflight started one recovery-only observation",
        {
          remaining: state.mutationLedger.length,
          mutations: 0,
        },
      );
      const result = await this.dispatchSyncRun({
        mode: "manual",
        options: {
          recoveryOnly: true,
          mutationRecoveryObservationOnly: true,
        },
        logLabel: "reset preflight mutation recovery result",
        resultOwner: "reset",
      });
      // The reset owns the final user-facing outcome. Remove the ordinary
      // recovery result (for example, "continuing sync") before showing the
      // reset-specific success or retained-evidence notice.
      this.clearSyncLifecycleNotice();
      const settled = result?.mutationRecovery?.state === "settled"
        && !this.hasResetBlockingRecovery();
      if (settled) return { kind: "settled" };
      const remaining = state.mutationLedger;
      if (
        result?.mutationRecovery?.state === "blocked"
        && result.mutationRecovery.isolated === true
        && result.mutationRecovery.blockReason === "facts-changed"
        && remaining.length > 0
        && result.mutationRecovery.blockedOperationId !== undefined
        && remaining.some((record) => record.intent.operationId
          === result.mutationRecovery?.blockedOperationId)
      ) {
        return {
          kind: "isolated",
          entries: structuredClone(remaining),
        };
      }
      this.diag.warn(
        "execute",
        "reset preflight kept unresolved mutation recovery evidence",
        {
          remaining: state.mutationLedger.length,
          recoveryState: result?.mutationRecovery?.state ?? "unavailable",
          mutations: 0,
        },
      );
      return { kind: "blocked" };
    } catch (error) {
      this.clearSyncLifecycleNotice();
      this.diag.warn(
        "execute",
        "reset preflight mutation recovery failed",
        describeError(error),
      );
      return { kind: "blocked" };
    }
  }

  private hasResetBlockingRecovery(): boolean {
    return this.state !== null
      && mutationRecoveryGates.hasResetBlockingMutationRecovery(this.state);
  }

  private hasUnresolvedMutationRecovery(): boolean {
    return this.state !== null
      && mutationRecoveryGates.hasUnresolvedMutationRecovery(this.state);
  }

  private showMutationRecoveryResetBlockedNotice(): void {
    this.noticeCenter.show({
      key: "reset-mutation-recovery-blocked",
      message: this.i18n.t("notice.sync.recoveryResetBlocked"),
      priority: NOTICE_PRIORITY.attention,
      durationMs: 10_000,
      category: "safety",
    });
    this.updateStatusBar();
    this.syncView?.render();
  }

  /** Log out safely — cancels running sync, acquires lock, clears auth. */
  async logoutUser(): Promise<void> {
    if (!await this.invalidateAndDrainSyncActivity("logout")) {
      this.noticeCenter.show({
        key: "logout-lock-busy",
        message: this.i18n.t("result.lockBusy"),
        priority: NOTICE_PRIORITY.attention,
      });
      return;
    }
    const holder = this.acquireOpLock("logout");
    if (holder) {
      this.noticeCenter.show({
        key: "logout-lock-busy",
        message: this.i18n.t("result.lockBusy"),
        priority: NOTICE_PRIORITY.attention,
      });
      return;
    }
    try {
      await this.vaultNameFollowing?.unregisterCurrentDevice().catch((error) => {
        this.diag.warn("state", "logout continued after vault-name deregistration failed", describeError(error));
      });
      await this.auth?.logout();
    } finally {
      this.firstSyncEntryAnswered = null;
      this.releaseOpLock();
    }
  }

  private async handleSyncResult(
    result: SyncResult,
    mode: SyncMode,
    recoveryOnly = false,
    recoveryContext: MutationRecoveryRunContext = {
      priorTotal: 0,
      priorRemaining: 0,
      newRemaining: 0,
    },
    continuation?: VisibleContinuationOutcomeContext,
  ): Promise<void> {
    let stateReloadSettled = false;
    if (result.stateReloadRequired && !recoveryOnly) {
      // Settle the recovery tail / advanced-database state before the result
      // handling below reads `this.state`, so the next round observed by the
      // user starts from the reconciled authority. Recovery-only runs keep
      // their own ledger expectations and are left untouched.
      stateReloadSettled = await this.reloadV2StateAfterFailedRun();
    }
    if (result.success) this.stateReloadRetryHint.cancel();
    // 「待同步」结算（2026-11-29）：健康轮会把 lastSyncTime 推进到本轮开始
    // 之后；只有那时才开始覆盖本轮开始前的改动。失败 / 取消轮不动水位线。
    this.settleLocalChangeWatermark();
    // 本轮提交的云端索引可能改了已释放文件的路径，用户也可能在这期间把
    // 文件放回了本地；先把记录对齐，再让列表按新事实重投。云端只缺不存的
    // 记录不动——那是用户要显式处理的「云端已没有」。
    await this.cloudOnlyController.reconcileCloudOnlyRecords("round");
    // A round may have discovered an unreadable/lost family. Rebuild it in the
    // background; the user sees the file rows immediately instead of a
    // blocking prompt, and no bytes are downloaded.
    void this.cloudOnlyController.autoRecoverCloudOnlyRecords();
    // 已释放行的粗状态里有一个「云端已没有」，它来自本轮刚提交的云端索引；
    // 在这里先重投一次，下面的分支再早退也不会让图标停在上一个状态。
    this.cloudOnlyController.refreshExplorer();
    const harmlessRejectedRun = result.message === this.i18n.t("result.alreadyRunning");
    const retryableMutationRecovery =
      result.mutationRecovery?.state === "network-unavailable"
      && !result.authExpired
      && !this.isCancelled(result)
      && !(this.state?.planReviewActive ?? false);
    const isolatedMutationRecovery =
      result.mutationRecovery?.state === "blocked"
      && result.mutationRecovery.isolated === true
      && result.errors === 0
      && !result.authExpired
      && !this.isCancelled(result)
      && (
        recoveryOnly
        || (
          result.success
          && result.conflicts === 0
          && result.deferred === 0
          && !this.isPlanReviewPaused(result)
          && !(this.state?.planReviewActive ?? false)
        )
      );
    const blockedMutationRecovery =
      result.mutationRecovery?.state === "blocked"
      && result.mutationRecovery.isolated !== true
      && !result.authExpired
      && !this.isCancelled(result);

    if (isolatedMutationRecovery) {
      this.clearSyncLifecycleNotice();
      this.mutationRecoveryBlockReason =
        result.mutationRecovery?.blockReason ?? "unknown";
      await this.recordSyncHistory(
        result,
        mode,
        recoveryOnly,
        recoveryContext,
      );
      if (!recoveryOnly && result.success && this.autoSyncPaused) {
        this.autoSyncPaused = false;
        await this.saveSyncSettings();
        this.startAutoSync();
      }
      this.clearRibbonSuccess();
      this.updateStatusBar();
      this.syncView?.render();
      return;
    }

    if (retryableMutationRecovery) {
      this.clearSyncLifecycleNotice();
      this.mutationRecoveryBlockReason = null;
      await this.recordSyncHistory(
        result,
        mode,
        recoveryOnly,
        recoveryContext,
      );
      if (
        !recoveryOnly
        && this.isAutoSyncMasterEnabled()
        && (!this.autoSyncPaused || this.pausedBlockedRecoveryLacksManualExit())
      ) {
        this.mutationRecoveryScheduler.continueAfterExternalFailure(
          result.mutationRecovery?.retryAfterSeconds ?? null,
        );
      }
      this.clearRibbonSuccess();
      this.updateStatusBar();
      this.syncView?.render();
      return;
    }

    if (blockedMutationRecovery) {
      this.clearSyncLifecycleNotice();
      this.mutationRecoveryBlockReason =
        result.mutationRecovery?.blockReason ?? "unknown";
      this.autoSyncPaused = true;
      this.stopAutoSync();
      await this.saveSyncSettings();
      await this.recordSyncHistory(
        result,
        mode,
        recoveryOnly,
        recoveryContext,
      );
      this.showMutationRecoveryBlockedNotice();
      this.diag.warn(
        "execute",
        `automatic mutation recovery stopped: ${this.mutationRecoveryBlockReason}`,
      );
      this.clearRibbonSuccess();
      this.updateStatusBar();
      this.syncView?.render();
      return;
    }

    if (recoveryOnly && result.mutationRecovery?.state === "settled") {
      this.clearSyncLifecycleNotice();
      this.mutationRecoveryBlockReason = null;
      await this.recordSyncHistory(
        result,
        mode,
        true,
        recoveryContext,
      );
      this.showMutationRecoveryRecoveredNotice(
        result.mutationRecovery.settled,
      );
      this.clearRibbonSuccess();
      this.updateStatusBar();
      this.syncView?.render();
      return;
    }

    // Continuation passes may have completed real work before the final pass
    // stopped in remote preparation. Judge retryable-observation validity on
    // that final pass itself (its own action/deferral counts are zero); the
    // earlier pass's completed rows are accounted for in the aggregate
    // history status instead of being misread as a contradiction of the
    // final pass's disposition.
    const observationResult = continuation?.finalPassResult ?? result;
    const observationClassification = classifyRetryableObservationResult(
      observationResult,
      {
        completedFileCount: continuation
          ? continuation.finalPassCompletedRows
          : this.progressStore.state.completedCount,
      },
    );
    const retryableObservation =
      observationClassification.kind === "valid"
      && !(this.state?.planReviewActive ?? false);
    if (
      observationClassification.kind === "contradictory"
      || (
        observationClassification.kind === "valid"
        && !retryableObservation
      )
    ) {
      this.diag.error(
        "execute",
        "retryable observation disposition contradicted the sync result; preserving fail-closed pause",
        {
          success: observationResult.success,
          errors: observationResult.errors,
          uploaded: observationResult.uploaded,
          downloaded: observationResult.downloaded,
          deleted: observationResult.deleted,
          conflicts: observationResult.conflicts,
          deferred: observationResult.deferred,
          termination: observationResult.runFacts?.termination ?? "unknown",
          ordinaryPlanning: observationResult.runFacts?.ordinaryPlanning ?? "unknown",
          completedFiles: continuation
            ? continuation.finalPassCompletedRows
            : this.progressStore.state.completedFiles.length,
          ...(continuation ? { passes: continuation.passCount } : {}),
        },
      );
    }
    if (retryableObservation) {
      this.finishSyncNotice(result);
      await this.recordSyncHistory(
        result,
        mode,
        recoveryOnly,
        recoveryContext,
        continuation,
      );
      this.diag.warn(
        "execute",
        `sync stopped before ordinary planning; the next normal sync will observe again (${result.disposition?.component ?? "unknown"})`,
      );
      this.clearRibbonSuccess();
      this.updateStatusBar();
      this.syncView?.render();
      return;
    }

    const retryingDescendantFileReconstruction =
      result.continueAfterConfirmedDescendantFileReconstruction === true
      && result.descendantFileReconstructionRetryableFailure === true;
    if (result.vaultNameFollowingPending === true) {
      // Gate owns this wait; leave auto sync eligible to re-enter it after a host rename.
      this.finishSyncNotice(result);
      if (
        continuation
        && (continuation.committedActions > 0 || result.deferred > 0)
      ) {
        // Earlier passes in this visible sync committed work or left residual
        // deferrals before the name wait stopped the final pass. Record that
        // truthfully instead of losing the only history of it.
        await this.recordSyncHistory(
          result,
          mode,
          recoveryOnly,
          recoveryContext,
          continuation,
        );
      }
      this.stopAutoSync();
      this.clearRibbonSuccess();
      this.updateStatusBar();
      this.syncView?.render();
      return;
    }
    // Errors that must not pause the whole auto-sync round stay visible in
    // `errors` (history and failure details stay honest); each exempt family
    // has its own decision:
    // - deterministic community-plugin identity blocks: nothing was written,
    //   and only an observed-fact change can clear the block;
    // - M17 breaker deferrals: the breaker protecting the round must not fail
    //   it (its own message promises "自动同步将约每 15 分钟重试一次");
    // - network-class transfer failures (2026-10-16 user decision): a dropped
    //   link is an environmental transient — the item rows and the failure
    //   notice stay, and the next round retries under the M17 network backoff
    //   arm. Pausing would silence that very arm and leave the vault stopped
    //   until a manual sync, which is what a long-lived machine hit after its
    //   network came back.
    // - plan-layer deferrals (2026-10-18 user decision): a `RetryLater` item
    //   the plan itself produced for an identity-replacement verification
    //   ("nothing was changed this round") is by design settled by *the next
    //   round's* verification — pausing for a manual sync would contradict
    //   the deferral's own semantics and the F30 rule that only unknown
    //   outcomes stop the vault. The failure row and the notice stay.
    // Conflicts no longer pause automatic sync either: they stay a visible
    // pending decision (sidebar/ribbon still show them) while the rest of the
    // vault keeps syncing (user decision 2026-09-01, 20260901-221059).
    // The gate asks whether *every* counted error belongs to an exempt family,
    // not whether one family accounts for all of them: a round mixing exempt
    // families (a breaker-deferred item plus a fresh dropped link, or a
    // blocked identity item plus either, or a plan deferral plus any of them)
    // is still all-exempt, while any error outside the families keeps the
    // round pausing. The sum is compared for equality, so an over-count (a
    // deferred item that never reached execution) pauses instead of slipping
    // through.
    const exemptErrorFamilies =
      (result.identityBlockedErrors ?? 0)
      + (result.breakerDeferredErrors ?? 0)
      + (result.networkFailureErrors ?? 0)
      + (result.planningDeferredErrors ?? 0);
    // A host IndexedDB connection lost or bare idb transaction abort after
    // background suspension is a transient state-layer failure, not an unknown
    // mutation outcome. Once state reload succeeds with no other blocker, keep
    // the auto channel alive for one continuation. Pending hint is the one-shot
    // gate: the continuation runs with it pending, so a second failure pauses
    // normally; success cancels it.
    const continueAfterTransientIndexedDbFailure =
      !this.stateReloadRetryHint.pending
      && stateReloadSettled
      && result.stateReloadTransient === true
      && result.errors === 1
      && !result.authExpired
      && !this.isCancelled(result)
      && !this.isPlanReviewPaused(result)
      && !(this.state?.planReviewActive ?? false)
      && !this.autoSyncPaused
      && this.isAutoSyncMasterEnabled()
      && this.hasCompletedSyncState()
      && !this.unloaded;
    const exemptFailuresOnly = exemptErrorFamilies > 0
      && exemptErrorFamilies === result.errors;
    const failureExemptionApplies = exemptFailuresOnly || continueAfterTransientIndexedDbFailure;
    const pauseAutoSync =
      !retryableMutationRecovery
      && !retryingDescendantFileReconstruction
      && (
      ((!result.success && !harmlessRejectedRun) && !failureExemptionApplies)
      || (result.errors > 0 && !failureExemptionApplies)
      || result.authExpired
      || this.isCancelled(result)
      || this.isPlanReviewPaused(result)
      || (this.state?.planReviewActive ?? false)
      );
    this.finishSyncNotice(result);
    await this.recordSyncHistory(
      result,
      mode,
      recoveryOnly,
      recoveryContext,
      continuation,
    );
    if (pauseAutoSync) {
      this.autoSyncPaused = true;
      this.stopAutoSync();
      await this.saveSyncSettings();
      this.diag.warn("execute", `auto sync paused after incomplete run: ${result.message}`);
      this.clearRibbonSuccess();
      this.updateStatusBar();
      this.syncView?.render();
      // This pause belongs to the V2 load block: record the owner and start the
      // bounded self-heal so the same transition can release it.
      if (this.mutationRecoveryBlockReason === null && this.state?.hasV2StateLoadRecoveryBlock) {
        this.mutationRecoveryBlockReason = "state-unavailable"; void this.attemptV2StateReloadSelfHeal();
      }
      return;
    }
    if (continueAfterTransientIndexedDbFailure) {
      this.diag.log("state", "scheduling one automatic continuation after a transient IndexedDB failure", { mutations: 0 });
      this.stateReloadRetryHint.mark();
    }
    if (result.success && result.deferred === 0 && this.autoSyncPaused) {
      this.autoSyncPaused = false;
      await this.saveSyncSettings();
      this.startAutoSync();
    }
    // F3-c：切换后首轮须手动——成功且已结算至少一项动作即算履行；全部延后、
    // 什么都没结算则不算（延后项只表示部分项目安全留到下一轮）。
    const settledRoundWork = result.uploaded + result.downloaded + result.deleted
      + (result.filesMoved ?? 0) + (result.foldersCreated ?? 0) + (result.foldersMoved ?? 0) + (result.foldersDeleted ?? 0) > 0;
    if (this.activationFirstManualPending && !recoveryOnly && result.success
      && (result.deferred === 0 || settledRoundWork) && !pauseAutoSync) {
      this.activationFirstManualPending = false;
      if (result.deferred > 0) this.diag.log("execute", "activation first-manual cleared by a round that settled real cloud work", { deferred: result.deferred, uploaded: result.uploaded, downloaded: result.downloaded, deleted: result.deleted });
      await this.saveSyncSettings();
      if (this.isAutoSyncMasterEnabled()) this.startAutoSync();
    }
    // Reset the auto-sync timer after a successful auto-sync so the
    // full interval gap is guaranteed (prevents back-to-back cycles on
    // slow mobile networks where sync duration approaches the interval).
    // Use the timer-only reset here: re-arming a persisted community-plugin
    // join would let a permanently blocked join re-trigger "修改后同步" at the
    // end of every sync (~10s loop) even with no user edits.
    if (result.success && mode === "auto") this.resetAutoSyncTimer();
    if (isSyncResultFullyComplete(result)) this.showRibbonSuccess();
    else this.clearRibbonSuccess();
    this.updateStatusBar();
    this.syncView?.render();
  }

  private async recordSyncHistory(
    result: SyncResult,
    mode: SyncMode,
    recoveryOnly: boolean,
    recoveryContext: MutationRecoveryRunContext,
    continuation?: VisibleContinuationOutcomeContext,
  ): Promise<void> {
    if (!this.state) return;
    const progress = this.progressStore.state;
    if (
      progress.startedAt <= 0
      || result.message === this.i18n.t("result.alreadyRunning")
    ) {
      return;
    }
    const endedAt = Date.now();
    const recordSpan = resolveSyncHistoryRecordSpan(result.runFacts, progress.startedAt, endedAt);
    const planReviewPaused = this.isPlanReviewPaused(result);
    // A plan-review pause / vault-name wait normally has no history row because
    // the round did nothing before it stopped. A visible continuation can have
    // committed real work or left residual deferrals in earlier passes first;
    // in that case the row is recorded as a truthful partial outcome instead
    // of silently losing the only history of it.
    const stoppedAfterContinuationWork = continuation !== undefined
      && (continuation.committedActions > 0 || result.deferred > 0)
      && (
        planReviewPaused
        || result.vaultNameFollowingPending === true
      );
    // A plan-review pause is not an ordinary history row, but the recovery
    // evidence observed by this round must still be written. Skipping it left
    // a settled row at blocked/account-changed, and later ledger churn
    // resurrected the stale reason (2026-11-08 field case).
    const priorRecoveryWithoutEntry =
      planReviewPaused && result.mutationRecovery === undefined
        ? undefined
        : await this.updatePriorMutationRecoveryHistory(
            result,
            recoveryContext,
            endedAt,
          );
    if (planReviewPaused && !stoppedAfterContinuationWork) return;

    const stoppedInsidePriorRecovery =
      recoveryContext.priorTotal > 0
      && recoveryContext.priorRemaining > 0
      && (
        result.mutationRecovery !== undefined
        || this.isCancelled(result)
      );
    if (recoveryOnly || stoppedInsidePriorRecovery) {
      if (priorRecoveryWithoutEntry) {
        await this.createMutationRecoveryHistoryEntry(priorRecoveryWithoutEntry, progress.startedAt, result.runFacts);
      }
      return;
    }

    const status = stoppedAfterContinuationWork
      && result.errors === 0
      && !result.authExpired
      && !this.isCancelled(result)
      ? "partial"
      : resolveSyncHistoryStatus(result, {
          cancelled: this.isCancelled(result),
          completedFileCount: progress.completedCount,
        });
    const newRecovery = recoveryContext.newRemaining > 0
      && result.mutationRecovery
      ? this.buildMutationRecoveryHistory(
          result.mutationRecovery,
          {
            total: Math.max(
              recoveryContext.newRemaining,
              result.mutationRecovery.total,
            ),
            settled: result.mutationRecovery.settled,
            remaining: recoveryContext.newRemaining,
          },
          endedAt,
        )
      : undefined;
    const transferRateFacts = deriveTransferRateFacts({
      endedAt,
      fileTransfers: result.metrics?.fileTransfers,
    });
    // 整包提供方的读数已经由累计通道（达标传输的字节/在飞并集）给出；轮末
    // 再折一次全流量平均值（含小文件延迟）只会把刚显示的真实吞吐拉低。
    if (
      transferRateFacts
      && !this.syncExecutor?.providerReportsWholeBodyTransfers()
    ) {
      this.transferRateSampler.addRoundFacts(transferRateFacts);
    }
    try {
      await this.state.addSyncHistory({
        id: `${recordSpan.startedAt}-${recordSpan.endedAt}`,
        mode,
        status,
        startedAt: recordSpan.startedAt,
        endedAt: recordSpan.endedAt,
        uploaded: result.uploaded,
        downloaded: result.downloaded,
        foldersCreated: result.foldersCreated,
        foldersMoved: result.foldersMoved,
        foldersDeleted: result.foldersDeleted,
        filesMoved: result.filesMoved,
        deleted: result.deleted,
        conflicts: result.conflicts,
        remoteDeletePending: result.remoteDeletePending,
        deferred: result.deferred,
        skipped: result.skippedLarge + result.skippedIgnored
          + result.skippedInvalidName,
        skippedLarge: result.skippedLarge,
        skippedIgnored: result.skippedIgnored,
        skippedInvalidName: result.skippedInvalidName,
        skipPaths: result.skippedPaths,
        ...(this.excludedFolders.length > 0
          ? { excludedFolders: [...this.excludedFolders] }
          : {}),
        // Retryable-observation rounds are presented as neutral entries without
        // failure counts; executor result.errors stays untouched (classifier
        // contract requires errors > 0 on the result itself).
        errors: status === "retry-pending" ? 0 : result.errors,
        message: result.message,
        files: [...progress.completedFiles],
        uploadBytes: result.metrics?.uploadBytes,
        uploadReadMs: result.metrics?.uploadReadMs,
        peakUploads: result.metrics?.peakUploads,
        transferRates: transferRateFacts ?? undefined,
        recovery: newRecovery ?? priorRecoveryWithoutEntry,
        remoteScopeRecovery: result.remoteScopeRecovery,
        runFacts: result.runFacts
          ? structuredClone(result.runFacts)
          : undefined,
      });
    } catch (error) {
      this.diag.warn(
        "state",
        `sync history save failed: ${describeError(error)}`,
      );
    }
  }

  /**
   * Write the fate of the recovery evidence this round observed, keeping the
   * recovery row consistent with the ledger even when the round ends before
   * an ordinary history row exists. Returns the row to create later when the
   * round started with records but no active evidence row existed.
   */
  private async updatePriorMutationRecoveryHistory(
    result: SyncResult,
    recoveryContext: MutationRecoveryRunContext,
    endedAt: number,
  ): Promise<MutationRecoveryHistory | undefined> {
    const state = this.state;
    if (!state) return undefined;
    const activeRecoveryEntry = state.syncHistory.find(
      (entry) => entry.recovery?.state !== undefined
        && entry.recovery.state !== "recovered",
    );
    const priorRecoverySettled = Math.max(
      0,
      recoveryContext.priorTotal - recoveryContext.priorRemaining,
    );
    let priorRecoveryWithoutEntry: MutationRecoveryHistory | undefined;
    if (recoveryContext.priorTotal > 0 && activeRecoveryEntry) {
      const previous = activeRecoveryEntry.recovery!;
      const total = Math.max(previous.total, recoveryContext.priorTotal);
      const priorRecovery: MutationRecoveryHistory =
        recoveryContext.priorRemaining === 0
          ? {
              state: "recovered",
              total,
              settled: total,
              remaining: 0,
              updatedAt: endedAt,
            }
          : this.buildMutationRecoveryHistory(
              result.mutationRecovery,
              {
                total,
                settled: Math.max(
                  previous.settled,
                  total - recoveryContext.priorRemaining,
                  priorRecoverySettled,
                ),
                remaining: recoveryContext.priorRemaining,
              },
              endedAt,
            );
      try {
        // 首轮 endedAt 冻结（F54）：最近一次观察由 recovery.updatedAt 承载。
        await state.addSyncHistory({
          ...activeRecoveryEntry,
          status: priorRecovery.state === "recovered"
            ? "success"
            : "partial",
          errors: priorRecovery.state === "blocked"
            ? Math.max(1, activeRecoveryEntry.errors)
            : priorRecovery.state === "recovered"
              ? 0
              : activeRecoveryEntry.errors,
          recovery: priorRecovery,
        });
      } catch (error) {
        this.diag.warn(
          "state",
          `sync recovery history update failed: ${describeError(error)}`,
        );
      }
    } else if (recoveryContext.priorTotal > 0) {
      priorRecoveryWithoutEntry = this.buildMutationRecoveryHistory(
        result.mutationRecovery,
        {
          total: recoveryContext.priorTotal,
          settled: priorRecoverySettled,
          remaining: recoveryContext.priorRemaining,
        },
        endedAt,
      );
    }
    return priorRecoveryWithoutEntry;
  }

  private buildMutationRecoveryHistory(
    summary: MutationRecoveryRunSummary | undefined,
    counts: { total: number; settled: number; remaining: number },
    updatedAt: number,
  ): MutationRecoveryHistory {
    if (summary?.state === "settled" || counts.remaining === 0) {
      return {
        state: "recovered",
        total: counts.total,
        settled: Math.max(counts.total, counts.settled),
        remaining: 0,
        updatedAt,
      };
    }
    if (summary?.state === "blocked") {
      return {
        state: "blocked",
        ...counts,
        updatedAt,
        blockReason:
          summary.blockReason
          ?? this.mutationRecoveryBlockReason
          ?? "unknown",
        ...(summary.blockedOperationId
          ? { blockedOperationId: summary.blockedOperationId }
          : {}),
      };
    }
    // Per-round history is persisted text, so it follows the same rule as the
    // live carriers: while automatic sync is paused nothing retries, and a
    // "waiting for the network" line would contradict the paused body above
    // it (2026-10-13 fix round).
    if (this.autoSyncPaused) {
      // The real reason must survive: the in-memory block reason is cleared by
      // retryable rounds and after a restart, and falling straight through to
      // "unknown" would both misreport the cause and (through the reason-keyed
      // review gate) hide the record's review exit for good
      // (2026-10-13 review finding).
      const priorReason = (this.state?.syncHistory ?? []).find(
        (entry) => entry.recovery?.state !== undefined
          && entry.recovery.state !== "recovered",
      )?.recovery?.blockReason;
      return {
        state: "blocked",
        ...counts,
        updatedAt,
        blockReason:
          summary?.blockReason
          ?? this.mutationRecoveryBlockReason
          ?? priorReason
          ?? "unknown",
        ...(summary?.blockedOperationId
          ? { blockedOperationId: summary.blockedOperationId }
          : {}),
      };
    }
    const retryAt =
      this.mutationRecoveryScheduler.snapshot.nextObservationAt ?? undefined;
    return {
      state: "waiting-network",
      ...counts,
      updatedAt,
      ...(retryAt !== undefined ? { retryAt } : {}),
    };
  }

  getMutationRecoveryDisplayState(): MutationRecoveryDisplayState | null {
    const state = this.state;
    if (!state?.isV2StateActive) return null;
    const mutationLedger = state.mutationLedger ?? [];
    const recoveryQuarantine = state.mutationRecoveryQuarantine ?? [];
    const ledgerRemaining = mutationLedger.length;
    const corruptEvidence =
      state.hasMutationLedgerCorruption
      || state.hasMutationRecoveryQuarantineCorruption;
    const remaining = ledgerRemaining > 0
      ? ledgerRemaining
      : corruptEvidence
        ? Math.max(1, recoveryQuarantine.length)
        : 0;
    if (remaining === 0) return null;

    const historyRecovery = (state.syncHistory ?? []).find(
      (entry) => entry.recovery?.state !== undefined
        && entry.recovery.state !== "recovered",
    )?.recovery;
    const total = Math.max(remaining, historyRecovery?.total ?? remaining);
    const scheduler = this.mutationRecoveryScheduler.snapshot;
    const progress = this.progressStore.state;
    const checking =
      scheduler.state === "running"
      || (
        progress.activityKind === "mutationRecovery"
        && isAnySyncActivityRunning(
          progress,
          this.syncExecutor?.isRunning ?? false,
          this.syncExecutor?.hasSideActionsInFlight ?? false,
        )
      );
    const retryAt = scheduler.state === "scheduled"
      ? scheduler.nextObservationAt
      : null;
    const waitingForNetwork =
      (retryAt !== null && retryAt > Date.now())
      || scheduler.state === "exhausted"
      || historyRecovery?.state === "waiting-network";
    // An active automatic pause silences every automatic entry, so the
    // waiting-for-network copy ("it will try again once the network is back")
    // is a promise nothing can keep; report the pause first and keep the retry
    // wording for the states that really retry (2026-10-13 field case: a
    // paused stuck record read as a network wait for ten days).
    const pausedOrBlocked =
      this.autoSyncPaused
      || this.mutationRecoveryBlockReason !== null
      || corruptEvidence
      || historyRecovery?.state === "blocked";
    const kind = checking
      ? "checking"
      : pausedOrBlocked
        ? "blocked"
        : waitingForNetwork
          ? "waiting-network"
          : "checking";
    const blockReason = kind === "blocked"
      ? this.mutationRecoveryBlockReason
        ?? (corruptEvidence ? "evidence-corrupt" : null)
        ?? historyRecovery?.blockReason
        ?? "unknown"
      : null;
    const blockedOperationId = kind === "blocked"
      ? historyRecovery?.blockedOperationId
        ?? mutationLedger[0]?.intent.operationId
        ?? null
      : null;
    const firstBlockedRecord = blockedOperationId
      ? mutationLedger.find(
          (entry) => entry.intent.operationId === blockedOperationId,
        )
      : undefined;
    const paths: string[] = [];
    const seenPaths = new Set<string>();
    const pushPath = (path: string | undefined | null): void => {
      if (!path || seenPaths.has(path)) return;
      seenPaths.add(path);
      paths.push(path);
    };
    pushPath(firstBlockedRecord?.intent.path);
    for (const entry of mutationLedger) pushPath(entry.intent.path);
    for (const entry of recoveryQuarantine) pushPath(entry.record.intent.path);
    return {
      kind,
      total,
      settled: Math.max(
        historyRecovery?.settled ?? 0,
        total - remaining,
      ),
      remaining,
      retryAt,
      firstPath: firstBlockedRecord?.intent.path
        ?? mutationLedger[0]?.intent.path
        ?? null,
      paths,
      exhausted: scheduler.state === "exhausted",
      blockReason,
      blockedOperationId,
      paused: this.autoSyncPaused,
      manualResolutionAvailable: kind === "blocked"
        && manualResolutionExitAllowedFor(blockReason)
        && this.syncExecutor?.canResolveMutationRecovery(
          blockedOperationId ?? undefined,
        ) === true,
    };
  }

  private async handleMutationRecoverySchedulerState(
    snapshot: MutationRecoverySchedulerSnapshot,
  ): Promise<void> {
    if (
      snapshot.state === "scheduled"
      && snapshot.nextObservationAt !== null
    ) {
      if (this.autoSyncPaused) {
        // A paused vault keeps the paused/blocked shape: "retry once the
        // network is back" is a promise no automatic entry can keep while the
        // pause silences them all (2026-10-13 review finding — this write path
        // was reaching past the pause and putting the network row back).
        await this.updateActiveMutationRecoveryHistory((recovery) => ({
          ...recovery,
          state: "blocked",
          retryAt: undefined,
          blockReason:
            recovery.blockReason
            ?? this.mutationRecoveryBlockReason
            ?? "unknown",
          updatedAt: Date.now(),
        }));
        this.noticeCenter.clear("sync-result:recovery-waiting");
      } else {
        await this.updateActiveMutationRecoveryHistory((recovery) => ({
          ...recovery,
          state: "waiting-network",
          retryAt: snapshot.nextObservationAt ?? undefined,
          updatedAt: Date.now(),
        }));
        this.showMutationRecoveryWaitingNotice();
      }
    } else {
      this.noticeCenter.clear("sync-result:recovery-waiting");
    }
    this.updateStatusBar();
    this.syncView?.render();
  }

  private async updateActiveMutationRecoveryHistory(
    update: (recovery: MutationRecoveryHistory) => MutationRecoveryHistory,
  ): Promise<void> {
    const state = this.state;
    if (!state) return;
    const entry = (state.syncHistory ?? []).find(
      (candidate) => candidate.recovery?.state !== undefined
        && candidate.recovery.state !== "recovered",
    );
    const display = this.getMutationRecoveryDisplayState();
    const seed = entry?.recovery ?? (display
      ? {
          state: display.kind === "blocked"
            ? "blocked" as const
            : "waiting-network" as const,
          total: display.total,
          settled: display.settled,
          remaining: display.remaining,
          updatedAt: Date.now(),
          ...(display.retryAt !== null
            ? { retryAt: display.retryAt }
            : {}),
          ...(display.blockReason !== null
            ? { blockReason: display.blockReason }
            : {}),
          ...(display.blockedOperationId !== null
            ? { blockedOperationId: display.blockedOperationId }
            : {}),
        }
      : null);
    if (!seed) return;
    const recovery = update(seed);
    if (!entry) {
      await this.createMutationRecoveryHistoryEntry(recovery);
      return;
    }
    const existingRecovery = entry.recovery;
    if (
      existingRecovery
      && recovery.state === existingRecovery.state
      && recovery.total === existingRecovery.total
      && recovery.settled === existingRecovery.settled
      && recovery.remaining === existingRecovery.remaining
      && recovery.retryAt === existingRecovery.retryAt
      && recovery.blockReason === existingRecovery.blockReason
      && recovery.blockedOperationId === existingRecovery.blockedOperationId
    ) return;
    try {
      await state.addSyncHistory({
        ...entry,
        status: recovery.state === "recovered"
          ? "success"
          : "partial",
        errors: recovery.state === "blocked"
          ? Math.max(1, entry.errors)
          : recovery.state === "recovered"
            ? 0
            : entry.errors,
        recovery,
      });
    } catch (error) {
      this.diag.warn(
        "state",
        `sync recovery history refresh failed: ${describeError(error)}`,
      );
    }
  }

  private async createMutationRecoveryHistoryEntry(recovery: MutationRecoveryHistory, startedAtHint?: number, runFacts?: SyncResult["runFacts"]): Promise<void> {
    const state = this.state;
    if (!state) return;
    const now = Date.now();
    // A recovery event may predate this row (history cleared, upgrade, or a
    // scheduler-created first row). Its displayed duration is this round's
    // real span, not the age of the oldest unresolved intent.
    const span = resolveSyncHistoryRecordSpan(runFacts, startedAtHint && startedAtHint > 0 ? startedAtHint : now, now);
    try {
      await state.addSyncHistory({
        id: `mutation-recovery-${span.startedAt}`,
        mode: "auto",
        status: recovery.state === "recovered" ? "success" : "partial",
        startedAt: span.startedAt,
        endedAt: span.endedAt,
        uploaded: 0,
        downloaded: 0,
        foldersCreated: 0,
        foldersMoved: 0,
        foldersDeleted: 0,
        filesMoved: 0,
        deleted: 0,
        conflicts: 0,
        deferred: 0,
        skipped: 0,
        skippedLarge: 0,
        skippedIgnored: 0,
        skippedInvalidName: 0,
        errors: recovery.state === "blocked" ? 1 : 0,
        message: this.i18n.t(
          recovery.state === "blocked"
            ? "result.v2RecoveryBlocked"
            : recovery.state === "recovered"
              ? "notice.sync.recoveryRecovered"
              : "progress.recoveringOperations",
          recovery.state === "recovered"
            ? { settled: recovery.settled }
            : undefined,
        ),
        files: [],
        ...(runFacts ? { runFacts: structuredClone(runFacts) } : {}),
        recovery,
      });
    } catch (error) {
      this.diag.warn(
        "state",
        `sync recovery history create failed: ${describeError(error)}`,
      );
    }
  }

  private showMutationRecoveryWaitingNotice(): void {
    if (this.shouldSuppressSyncNotice()) {
      this.noticeCenter.clear("sync-result:recovery-waiting");
      return;
    }
    const recovery = this.getMutationRecoveryDisplayState();
    if (
      !recovery
      || recovery.kind !== "waiting-network"
      || recovery.retryAt === null
    ) return;
    this.noticeCenter.show({
      key: "sync-result:recovery-waiting",
      message: this.i18n.t("notice.sync.recoveryWaiting", {
        remaining: recovery.remaining,
        time: formatUserClockTime(recovery.retryAt, this.i18n.language, {
          seconds: true,
        }),
      }),
      priority: NOTICE_PRIORITY.action,
      durationMs: 5_000,
      className: "easy-sync-notice-result",
      category: "ambient",
    });
  }

  private showMutationRecoveryRecoveredNotice(settled: number): void {
    if (this.shouldSuppressSyncNotice()) return;
    this.noticeCenter.show({
      key: "sync-result:recovery-recovered",
      message: this.i18n.t("notice.sync.recoveryRecovered", { settled }),
      priority: NOTICE_PRIORITY.info,
      durationMs: SYNC_RESULT_NOTICE_DURATION_MS,
      className: "easy-sync-notice-result",
      category: "ambient",
    });
  }

  private showMutationRecoveryBlockedNotice(): void {
    if (this.shouldSuppressSyncNotice()) return;
    // Honest, action-aware copy: point at the real entry when a keep-side
    // review exists, at the real account action when the account changed,
    // and at the honest status otherwise. No generic "please handle" prompt.
    const display = this.getMutationRecoveryDisplayState();
    const key = display?.manualResolutionAvailable
      ? "notice.sync.recoveryBlockedReview"
      : display?.blockReason === "account-changed"
        ? "notice.sync.recoveryAccountChanged"
        : "notice.sync.recoveryBlocked";
    this.noticeCenter.show({
      key: "sync-result:recovery-blocked",
      message: this.i18n.t(key),
      priority: NOTICE_PRIORITY.attention,
      durationMs: 8_000,
      className: "easy-sync-notice-result",
      category: "safety",
    });
  }

  private async pauseForMutationRecoveryBlock(
    reason: MutationRecoveryBlockReason,
  ): Promise<void> {
    if (this.unloaded) return;
    this.mutationRecoveryBlockReason = reason;
    this.autoSyncPaused = true;
    this.stopAutoSync();
    // Structured, persisted failure evidence: every pause reason lands in the
    // diagnostic log instead of existing only as a transient UI state.
    this.diag.warn("execute", "mutation recovery paused (persisted reason)", {
      reason,
      remaining: this.state?.mutationLedger?.length ?? 0,
      mutations: 0,
    });
    try {
      await this.saveSyncSettings();
    } catch (error) {
      this.diag.error(
        "state",
        "failed to persist automatic pause after mutation recovery block",
        error,
      );
    }
    const display = this.getMutationRecoveryDisplayState();
    if (display) {
      await this.updateActiveMutationRecoveryHistory((previous) => ({
        state: "blocked",
        total: Math.max(previous.total, display.total),
        settled: Math.max(previous.settled, display.settled),
        remaining: display.remaining,
        updatedAt: Date.now(),
        blockReason: reason,
        blockedOperationId: previous.blockedOperationId,
      }));
    }
    this.showMutationRecoveryBlockedNotice();
    this.clearRibbonSuccess();
    this.updateStatusBar();
    this.syncView?.render();
  }

  /**
   * Release an account-changed recovery block once the account is bound
   * again (/me or the paired identity token). Two cases land here:
   *
   * - the bound identity is back (the user switched back, as the panel copy
   *   promises);
   * - the block was written while the session was still verifying (the
   *   empty-account race fixed on 2026-11-08).
   *
   * Only the account-changed reason is released, only while its evidence row
   * is still the newest history row, and never across plan review (that pause
   * has its own release rule). Remaining records go back to the ordinary
   * scheduler; this method never settles them itself.
   */
  private async resumeRecoveryAfterAccountVerification(): Promise<void> {
    const state = this.state;
    if (!state || !this._stateLoaded) return;
    const currentId = this.auth?.authState?.accountId;
    if (!currentId) return;
    if (state.boundAccountId !== currentId) return;
    if (
      state.hasMutationLedgerCorruption
      || state.hasMutationRecoveryQuarantineCorruption
      || state.hasV2StateLoadRecoveryBlock
      || state.hasV2RemoteScopeRecovery
    ) return;
    const activeEntry = (state.syncHistory ?? []).find(
      (entry) => entry.recovery?.state !== undefined
        && entry.recovery.state !== "recovered",
    );
    const reason = this.mutationRecoveryBlockReason
      ?? activeEntry?.recovery?.blockReason
      ?? null;
    if (reason !== "account-changed") return;
    // A force reset intentionally terminates tracking while keeping the
    // blocked evidence row for audit; a later /me must not rewrite it.
    const resetAt = state.forceResetAudit?.at ?? 0;
    if (resetAt > (activeEntry?.recovery?.updatedAt ?? 0)) return;
    // Another cause would have written a newer row, so only the newest
    // evidence may own the pause. The row itself is still the active recovery
    // evidence and is updated either way.
    const newest = state.syncHistory[0];
    const isNewest = !activeEntry || !newest || newest.id === activeEntry.id;
    const ownedPause = isNewest && this.pauseIsRecoveryBlockOwned();
    const remaining = (state.mutationLedger ?? []).length;
    this.mutationRecoveryBlockReason = null;
    if (activeEntry) {
      const updatedAt = Date.now();
      await this.updateActiveMutationRecoveryHistory((previous) => (
        remaining > 0
          ? {
              state: "waiting-network",
              total: Math.max(previous.total, remaining),
              settled: previous.settled,
              remaining,
              updatedAt,
            }
          : {
              state: "recovered",
              total: previous.total,
              settled: previous.total,
              remaining: 0,
              updatedAt,
            }
      ));
    }
    if (ownedPause && !state.planReviewActive && this.autoSyncPaused) {
      this.autoSyncPaused = false;
      await this.saveSyncSettings();
      this.startAutoSync();
    }
    this.diag.warn(
      "execute",
      "account verified; released stale account-changed recovery block",
      { remaining, mutations: 0 },
    );
    this.updateStatusBar();
    this.syncView?.render();
  }

  // ---- Auto-sync ----

  /**
   * B4 (2026-09-28 用户拍板): while a mutation-recovery pause is active,
   * bounded scheduler observations may continue ONLY when the stuck record
   * has no manual exit — the configuration-path class whose automatic
   * settlement is the sole outlet (F16, field case E). Records with a manual
   * exit keep the user in charge; the scheduler budget (bounded backoff,
   * exhaustion) is unchanged.
   *
   * Facts only, never the presentation ladder (2026-10-13 fix round): the
   * display kind used to close this gate on itself — once the fast-retry
   * budget ran out, the kind flipped to the waiting-for-network form, the
   * gate read "not blocked", and the record's only automatic channel was
   * gone for good. The pause must also not be a precondition: after a
   * restart the pause is persisted while a memory-only block reason is not,
   * and the record would start every session with no channel at all.
   */
  private pausedBlockedRecoveryLacksManualExit(): boolean {
    if (!this.state?.isV2StateActive) return false;
    if (this.state.mutationLedger.length === 0) return false;
    // "No manual exit" is a fact about the record, never about the pause or
    // its recorded reason: the reason is memory-only (lost across restarts) and
    // is cleared by retryable rounds, so keying this channel on it would
    // silently strand exactly the records the gate exists for. An executor
    // that cannot answer the eligibility gate offers no manual exit by
    // definition, so the bounded observation proceeds.
    //
    // Asked per record on purpose (2026-10-13 review finding): the first ledger
    // row and the row the carriers report as blocked can differ, and either
    // mistake is bad — keying on the wrong row would leave a no-exit record
    // without a channel, or keep auto-resolving behind a resolvable record.
    // One record without a manual exit is enough to keep the channel alive.
    return this.state.mutationLedger.some(
      (record) => this.syncExecutor?.canResolveMutationRecovery?.(
        record.intent.operationId,
      ) !== true,
    );
  }

  /**
   * The pause a mutation-recovery block set, as opposed to a pause another
   * cause owns (an incomplete round, a cancelled round, a legacy
   * conflict-only pause). Only the former may be ended by a settling
   * observation: the documented rule is that every other pause is released by
   * a user-initiated round. The in-memory block reason is the freshest owner
   * signal within one session; the persisted recovery row is the fallback
   * after a restart, when that reason is gone.
   */
  private pauseIsRecoveryBlockOwned(): boolean {
    if (this.mutationRecoveryBlockReason !== null) return true;
    const active = (this.state?.syncHistory ?? []).find(
      (entry) => entry.recovery?.state !== undefined
        && entry.recovery.state !== "recovered",
    );
    return active?.recovery?.state === "blocked";
  }

  /**
   * Persisted V2 mutation intent is itself a recovery trigger. This gate only
   * arms the timer-only scheduler; the scheduler cannot inspect or mutate
   * sync state and still re-enters through the shared operation lock.
   */
  private requestMutationRecoveryObservation(trigger: string): boolean {
    if (this.unloaded) return false;
    if (!this.isAutoSyncMasterEnabled()) return false;
    if (this._stateLoaded && this.state?.hasV2StateLoadRecoveryBlock) {
      void this.attemptV2StateReloadSelfHeal();
      return false;
    }
    if (
      (this.autoSyncPaused && !this.pausedBlockedRecoveryLacksManualExit())
      || !this._stateLoaded
      // WebDAV 没有 OneDrive 登录态与 accountId：它的授权由运行时引导负责，
      // 这里只要求「云端类型已配置」。OneDrive 仍按原闸（登录＋/me 绑定）。
      || (!this.isWebDavSyncActive()
        && (!this.auth?.authState.isLoggedIn
          // Sync authorization is fail-closed until /me binds the account. An
          // empty id is "still verifying", never "a different account"; letting
          // it reach the account check would persist a false account-changed
          // block.
          || !this.auth?.authState.accountId))
      || !this.state?.isV2StateActive
      || this.state.planReviewActive
    ) return false;
    if (
      this.state.hasMutationLedgerCorruption
      || this.state.hasMutationRecoveryQuarantineCorruption
    ) {
      void this.pauseForMutationRecoveryBlock("evidence-corrupt");
      return false;
    }
    if (this.state.hasV2RemoteScopeRecovery) {
      void this.pauseForMutationRecoveryBlock("scope-changed");
      return false;
    }
    if (this.state.mutationLedger.length === 0) return false;
    const canWakeExhaustedRecovery =
      trigger === "foreground"
      || trigger === "auth-state"
      || trigger === "interval"
      || trigger === "auto-start";
    const scheduled =
      this.mutationRecoveryScheduler.budgetExhausted
      && canWakeExhaustedRecovery
        ? this.mutationRecoveryScheduler.requestObservationAfterExhaustion()
        : this.mutationRecoveryScheduler.requestObservation();
    if (scheduled) {
      this.diag.log(
        "execute",
        `mutation recovery observation scheduled — trigger=${trigger}`,
        {
          remaining: this.state.mutationLedger.length,
          mutations: 0,
        },
      );
    }
    return scheduled;
  }

  /**
   * One scheduler observation. The executor may settle existing intent but
   * recoveryOnly guarantees that this run returns before ordinary planning.
   */
  private async runScheduledMutationRecovery():
    Promise<MutationRecoveryAttemptOutcome> {
    if (this.unloaded) return { state: "inactive" };
    if (
      !this.isAutoSyncMasterEnabled()
      || (this.autoSyncPaused && !this.pausedBlockedRecoveryLacksManualExit())
      || (!this.isWebDavSyncActive() && !this.auth?.authState.isLoggedIn)
      || !this.syncExecutor
    ) return { state: "inactive" };
    if (this.opLock !== null || this.syncExecutor.isRunning) {
      return { state: "busy" };
    }
    // 冲突批量在飞：恢复观察也属于自动链，让路；调度器按自己的节拍再试。
    if (this.conflictBatchDirection !== null) return { state: "busy" };
    if (this.acquireOpLock("mutation-recovery")) return { state: "busy" };
    const recoveryContinuation = {
      settled: false,
      continueAfterIsolatedRecovery: false,
    };
    try {
      return await this.runScheduledMutationRecoveryObservation({
        continuation: recoveryContinuation,
      });
    } catch (error) {
      this.diag.warn(
        "execute",
        "scheduled mutation recovery setup failed",
        describeError(error),
      );
      if (
        this.state?.isV2StateActive
        && this.state.mutationLedger.length > 0
      ) {
        await this.pauseForMutationRecoveryBlock("state-unavailable");
      }
      return { state: "blocked" };
    } finally {
      this.releaseOpLock();
      if (
        (recoveryContinuation.settled || recoveryContinuation.continueAfterIsolatedRecovery)
        && this.isAutoSyncMasterEnabled()
        && !this.autoSyncPaused
      ) {
        this.diag.log(
          "execute",
          recoveryContinuation.settled
            ? "mutation recovery settled; continuing through a new canonical V2 round"
            : "isolated mutation recovery retained; continuing unrelated canonical work",
          { mutations: 0 },
        );
        void this.runAutomaticSync("recovery-continuation");
      }
    }
  }

  private async runScheduledMutationRecoveryObservation(args: {
    continuation: { settled: boolean; continueAfterIsolatedRecovery: boolean };
  }): Promise<MutationRecoveryAttemptOutcome> {
    const { continuation } = args;
    await this.ensureStateLoaded();
    if (
      !this.state?.isV2StateActive
      || this.state.mutationLedger.length === 0
    ) return { state: "inactive" };
    if (this.state.planReviewActive) return { state: "inactive" };
    if (
      this.state.hasMutationLedgerCorruption
      || this.state.hasMutationRecoveryQuarantineCorruption
    ) {
      await this.pauseForMutationRecoveryBlock("evidence-corrupt");
      return { state: "blocked" };
    }
    if (this.state.hasV2StateLoadRecoveryBlock) {
      if (this.v2StateReloadInFlight || this.v2StateReloadRetryTimer) {
        return { state: "inactive" };
      }
      await this.attemptV2StateReloadSelfHeal();
      if (this.state.hasV2StateLoadRecoveryBlock) {
        await this.pauseForMutationRecoveryBlock("state-unavailable");
        return { state: "blocked" };
      }
      // Block cleared by the reload; fall through to the ordinary flow.
    }
    if (this.state.hasV2RemoteScopeRecovery) {
      await this.pauseForMutationRecoveryBlock("scope-changed");
      return { state: "blocked" };
    }
    // Wait for /me instead of treating an unverified session as a mismatch.
    // The auth-state notification that follows binding re-enters here.
    // WebDAV 的身份来自地址＋用户名指纹，不依赖微软会话：这道 /me 等待闸只属于
    // OneDrive——F2 修了入口闸、漏了这一道，曾让 WebDAV 的中断自动恢复永远
    // inactive（2026-11-29 串线清理 S1 补漏）。
    if (!this.isWebDavSyncActive() && !this.auth?.authState.accountId) {
      return { state: "inactive" };
    }
    if (!await this.checkAccountBinding({
      suppressNotice: true,
      allowInitialBind: false,
    })) {
      await this.pauseForMutationRecoveryBlock("account-changed");
      return { state: "blocked" };
    }

    this.diag.log("execute", "scheduled mutation recovery observation started", {
      remaining: this.state.mutationLedger.length,
      mutations: 0,
    });
    // Captured before the round: the observation itself rewrites the recovery
    // history row, so ownership of the active pause must be read while the
    // pre-round evidence is still intact (2026-10-13 review finding).
    const recoveryOwnedPause = this.autoSyncPaused && this.pauseIsRecoveryBlockOwned();
    const result = await this.dispatchSyncRun({
      mode: "auto",
      options: { recoveryOnly: true },
      logLabel: "scheduled mutation recovery result",
    });
    if (this.unloaded) return { state: "blocked" };
    const recovery = result?.mutationRecovery;
    if (!recovery) {
      if (this.state.mutationLedger.length > 0) await this.pauseForMutationRecoveryBlock("state-unavailable");
      return { state: "blocked" };
    }
    if (recovery.state === "network-unavailable") {
      return {
        state: "retry",
        retryAfterSeconds: recovery.retryAfterSeconds,
      };
    }
    if (recovery.state === "blocked" && recovery.isolated === true) {
      continuation.continueAfterIsolatedRecovery = true;
      return { state: "inactive" };
    }
    if (recovery.state === "blocked") return { state: "blocked" };
    continuation.settled = recovery.remaining === 0;
    if (!continuation.settled) {
      await this.pauseForMutationRecoveryBlock("state-unavailable");
      return { state: "blocked" };
    }
    if (this.autoSyncPaused && recoveryOwnedPause) {
      // B4: a scheduled observation that settles a paused no-exit block
      // ends the pause the same way an isolated recovery does — the
      // finally below then continues through a fresh canonical round.
      // A pause another cause owns keeps its own release rule: settling a
      // record is not evidence about that cause (2026-10-13 review finding).
      this.autoSyncPaused = false;
      await this.saveSyncSettings();
      this.startAutoSync();
    } else if (this.autoSyncPaused) {
      this.diag.log(
        "execute",
        "mutation recovery settled but the active pause belongs to another cause; pause retained",
        { remaining: this.state.mutationLedger.length, mutations: 0 },
      );
    }
    return { state: "settled" };
  }

  private async handleMutationRecoveryBudgetExhausted(): Promise<void> {
    if (
      this.autoSyncPaused
      || !this.state?.isV2StateActive
      || this.state.mutationLedger.length === 0
    ) return;
    this.diag.warn(
      "execute",
      "fast mutation recovery budget exhausted; waiting for an external observation trigger",
      {
        remaining: this.state.mutationLedger.length,
        mutations: 0,
      },
    );
    this.mutationRecoveryBlockReason = null;
    await this.updateActiveMutationRecoveryHistory((previous) => ({
      ...previous,
      // The scheduler will not retry automatically until an external trigger
      // arrives; a waiting-network history row would promise a retry the
      // status bar, Ribbon and report already present as blocked.
      state: "blocked",
      retryAt: undefined,
      blockReason: "automatic-budget-exhausted",
      updatedAt: Date.now(),
    }));
    this.clearRibbonSuccess();
    this.updateStatusBar();
    this.syncView?.render();
  }

  private markLocalDirtyHint(path: string, oldPath?: string): void {
    const currentIncluded = this.scanner?.shouldSyncPath(path) === true;
    const previousIncluded = oldPath !== undefined
      && this.scanner?.shouldSyncPath(oldPath) === true;
    if (!currentIncluded && !previousIncluded) return;
    // 「待同步」先记事实，再走自动通道的门（2026-11-29）：修改后触发关闭时
    // 自动通道不排轮，但状态栏仍要说得出「改过、还没同步」。
    this.noteLocalChangeObserved();
    if (!this.canScheduleLocalChangeAutoSync()) return;
    if (this.autoSyncDirtyHint.mark()) {
      this.diag.log("execute", "local dirty hint scheduled normal auto sync", {
        debounceMs: this.autoSyncChangeDelaySeconds * 1_000,
        scopeMatch: currentIncluded ? "current" : "previous",
      });
    }
  }

  /** See `SelfLocalOperations`: records / withdraws the plugin's own local
   *  changes so their host events neither arm a round nor light the clock. */
  private noteSelfLocalPath(
    path: string | readonly string[],
    event: "begin" | "merged" | "not-landed" = "begin",
  ): void {
    this.selfLocalOperations.apply(path, event, (merged) =>
      this.markLocalDirtyHint(merged));
  }

  private consumeSelfLocalPath(path: string): boolean {
    return this.selfLocalOperations.consume(path);
  }
  private markLocalDirtyFolderHint(path: string, oldPath?: string): void {
    const currentIncluded =
      this.scanner?.shouldSyncFolderPath(path) === true;
    const previousIncluded = oldPath !== undefined
      && this.scanner?.shouldSyncFolderPath(oldPath) === true;
    if (!currentIncluded && !previousIncluded) return;
    this.noteLocalChangeObserved();
    if (!this.canScheduleLocalChangeAutoSync()) return;
    if (this.autoSyncDirtyHint.mark()) {
      this.diag.log("execute", "local dirty hint scheduled normal auto sync", {
        debounceMs: this.autoSyncChangeDelaySeconds * 1_000,
        scopeMatch: currentIncluded ? "current" : "previous",
      });
    }
  }

  private handleLocalVaultChange(
    file: { path: string },
    kind: "create" | "modify" = "modify",
  ): void {
    // A file can cross the size ceiling without any tree re-sort; re-evaluate
    // only this row. Folder excludes ride the same hook, so one vault listener
    // (this one) owns the signal instead of a second set in the projection.
    this.cloudOnlyController.refreshExplorerFile(file.path);
    // The plugin's own write / rename / folder create: the checkpoint that
    // represents it is already committed by the step that made it, so the
    // host's event is not a new local change (2026-12 user report: every
    // downloaded file lit "local changes not synced").
    if (this.consumeSelfLocalPath(file.path)) return;
    if (file instanceof TFolder) {
      this.markLocalDirtyFolderHint(file.path);
    } else {
      this.markLocalDirtyHint(file.path);
    }
    if (kind === "create" || kind === "modify") {
      this.invalidateCommunityPluginLocalReconciliationForPath(file.path);
    }
    this.scheduleCommunityPluginInventoryRevisionForPaths(
      kind,
      { path: file.path, isFolder: file instanceof TFolder },
    );
  }

  private async handleLocalVaultDelete(file: { path: string }): Promise<void> {
    // The erase was the plugin's own follow-delete/cleanup: its committed
    // checkpoint already accounts for it, and arming the local-change hint
    // here only produced an extra automatic round after every deletion batch
    // (2026-10-28 iOS mixed-batch report).
    if (this.consumeSelfLocalPath(file.path)) return;
    // A folder whose whole file subtree is released has no bytes of its own;
    // the host still offers Delete for it and would remove the container the
    // virtual rows live in. Put the shell back before any delete bookkeeping
    // runs, so a local-only gesture can never become cloud work.
    if (
      file instanceof TFolder
      && this.cloudOnlyController.keepReleasedFolderOnDelete(file.path)
    ) {
      return;
    }
    if (!(file instanceof TFolder)) {
      this.markLocalDirtyHint(file.path);
      this.scheduleCommunityPluginInventoryRevisionForPaths(
        "delete",
        { path: file.path, isFolder: false },
      );
      const pluginId = this.parseCommunityPluginManagedPathPluginId(file.path);
      if (pluginId && !file.path.endsWith("/data.json")) {
        this.queueCommunityPluginLocalReconciliation(pluginId);
        this.scheduleCommunityPluginLocalReconciliationFollowUp();
      }
      return;
    }

    // Retain the deletion-gesture evidence before the dirty marker can arm a
    // round. The hint binds the committed folder ID; the planner consumes it
    // only after the scan re-confirms the folder is gone and the cloud copy
    // still sits at the anchor path. Unanchored folders record nothing.
    await this.localHintCaptureGate.track(this.captureLocalFolderDeleteHint(file.path));
    const pluginId = this.parseCommunityPluginRootPath(file.path);
    if (!pluginId) {
      this.markLocalDirtyFolderHint(file.path);
      this.scheduleCommunityPluginInventoryRevisionForPaths(
        "delete",
        { path: file.path, isFolder: true },
      );
      return;
    }

    this.markLocalDirtyFolderHint(file.path);
    this.queueCommunityPluginLocalReconciliation(pluginId);
    await this.flushCommunityPluginLocalReconciliation();
  }

  private async captureLocalFolderDeleteHint(path: string): Promise<void> {
    try {
      await this.ensureStateLoaded();
      const state = this.state;
      if (!state) return;
      const recorded = await state.recordLocalFolderDeleteHint(path);
      if (recorded) {
        this.diag.log("state", "local folder delete hint bound to committed V2 identity", {
          path,
        });
      }
    } catch (error) {
      this.diag.warn(
        "state",
        `local folder delete hint was not retained: ${path}`,
        describeError(error),
      );
    }
  }

  private queueCommunityPluginLocalReconciliation(pluginId: string): void {
    this.pendingCommunityPluginReconciliationIds.set(
      pluginId,
      ++this.communityPluginReconciliationToken,
    );
  }

  private scheduleCommunityPluginLocalReconciliationFollowUp(): void {
    compatClearTimeout(this.communityPluginLocalReconciliationTimer);
    this.communityPluginLocalReconciliationTimer = compatSetTimeout(() => {
      this.communityPluginLocalReconciliationTimer = null;
      void this.flushCommunityPluginLocalReconciliation();
    }, COMMUNITY_PLUGIN_FILE_DELETE_UNINSTALL_DELAY_MS);
  }

  private invalidateCommunityPluginLocalReconciliationForPath(
    path: string,
  ): void {
    const pluginId = this.parseCommunityPluginManagedPathPluginId(path);
    if (!pluginId) return;
    if (
      !this.syncCommunityPlugins
      && this.communityPluginParticipation?.scopeEnabled !== true
    ) return;
    this.communityPluginReconciliationToken += 1;
    this.pendingCommunityPluginReconciliationIds.delete(pluginId);
    const phase =
      this.communityPluginParticipation?.pluginsById[pluginId]?.phase;
    if (
      phase === "exit-requested"
      || phase === "never-participated"
      || phase === undefined
    ) {
      this.queueCommunityPluginLocalReconciliation(pluginId);
      void this.flushCommunityPluginLocalReconciliation();
    }
  }

  private async scheduleCommunityPluginLocalReconciliation(
    trigger: string,
  ): Promise<void> {
    const participation = this.communityPluginParticipation;
    if (!participation?.scopeEnabled) return;
    for (const entry of Object.values(participation.pluginsById)) {
      if (
        entry.phase === "participating"
        || entry.phase === "exit-requested"
      ) {
        this.queueCommunityPluginLocalReconciliation(entry.pluginId);
      }
    }
    for (const pluginId of await this.listLocalCommunityPluginIdsForParticipation()) {
      const phase = participation.pluginsById[pluginId]?.phase;
      if (phase === undefined || phase === "never-participated") {
        this.queueCommunityPluginLocalReconciliation(pluginId);
      }
    }
    if (this.pendingCommunityPluginReconciliationIds.size === 0) {
      return;
    }
    this.diag?.log(
      "state",
      "scheduled community plugin local participation reconciliation",
      { trigger, mutations: 0 },
    );
    return this.flushCommunityPluginLocalReconciliation();
  }

  private async listLocalCommunityPluginIdsForParticipation():
    Promise<string[]> {
    const configDir = getConfigDir(this.app.vault).replace(/\/+$/, "");
    const pluginRoot = `${configDir}/plugins`;
    const adapter = this.app.vault.adapter;
    try {
      if (!await adapter.exists(pluginRoot)) return [];
      const listed = await adapter.list(pluginRoot);
      return normalizePluginIds(
        listed.folders.map((path) =>
          path.replace(/\/+$/, "").split("/").pop() ?? ""
        ),
        this.manifest.id,
      );
    } catch (error) {
      this.diag.warn(
        "state",
        "community plugin local participation inventory unavailable",
        describeError(error),
      );
      return [];
    }
  }

  private flushCommunityPluginLocalReconciliation(): Promise<void> {
    const operationEpoch = this.operationLifecycle.capture();
    const attempt = this.communityPluginLocalReconciliationQueue.then(async () => {
      if (this.pendingCommunityPluginReconciliationIds.size === 0) return;
      if (!this.operationLifecycle.isCurrent(operationEpoch)) return;
      await this.ensureStateLoaded();
      if (!this.operationLifecycle.isCurrent(operationEpoch)) return;
      const pending = [...this.pendingCommunityPluginReconciliationIds];
      if (
        this.state?.isV2StateActive !== true
        || typeof this.state.getCommunityPluginParticipation !== "function"
      ) {
        for (const [pluginId, token] of pending) {
          if (
            this.pendingCommunityPluginReconciliationIds.get(pluginId)
              === token
          ) {
            this.pendingCommunityPluginReconciliationIds.delete(pluginId);
          }
        }
        return;
      }
      const outcome =
        await this.reconcileCommunityPluginParticipationFromLocalBundles({
          pluginIds: pending.map(([pluginId]) => pluginId),
          trigger: "local-reconciliation-queue",
        });
      const followUp = new Set(outcome.followUpPluginIds);
      for (const [pluginId, token] of pending) {
        if (
          !followUp.has(pluginId)
          && this.pendingCommunityPluginReconciliationIds.get(pluginId)
            === token
        ) {
          this.pendingCommunityPluginReconciliationIds.delete(pluginId);
        }
      }
      if (followUp.size > 0) {
        this.scheduleCommunityPluginLocalReconciliationFollowUp();
      }
    });

    this.communityPluginLocalReconciliationQueue = attempt.catch((error) => {
      // A concurrent sync or recovery can temporarily own the settings
      // transaction. The ordinary sync-time detector remains the durable
      // fallback; never turn a Vault event rejection into an unhandled task.
      this.diag.warn(
        "lifecycle",
        "community plugin local participation reconciliation deferred",
        describeError(error),
      );
      if (
        error instanceof SyncPathSettingsUpdateError
        && error.code === "busy"
      ) {
        this.communityPluginReconciliationRetryOnLockRelease = true;
      }
      // Durable partial changes are signalled by commitCommunityPluginParticipationCommands; advancing on a pure refusal re-renders the open tab and loops.
      this.retryCommunityPluginLocalReconciliationIfIdle();
    });
    return this.communityPluginLocalReconciliationQueue;
  }

  private retryCommunityPluginLocalReconciliationIfIdle(): void {
    if (this.pendingCommunityPluginReconciliationIds.size === 0) {
      this.communityPluginReconciliationRetryOnLockRelease = false;
      return;
    }
    if (
      !this.communityPluginReconciliationRetryOnLockRelease
      || this.opLock !== null
      || this.syncExecutor?.hasActivityInFlight === true
    ) return;
    this.communityPluginReconciliationRetryOnLockRelease = false;
    void this.flushCommunityPluginLocalReconciliation();
  }

  private parseCommunityPluginRootPath(path: string): string | null {
    const configDir = getConfigDir(this.app.vault).replace(/\/+$/, "");
    const prefix = `${configDir}/plugins/`;
    if (!path.startsWith(prefix)) return null;
    const pluginId = path.slice(prefix.length);
    if (pluginId.includes("/")) return null;
    const normalized = normalizePluginIds([pluginId], this.manifest.id);
    return normalized.length === 1 && normalized[0] === pluginId
      ? pluginId
      : null;
  }

  private parseCommunityPluginManagedPathPluginId(path: string): string | null {
    const configDir = getConfigDir(this.app.vault).replace(/\/+$/, "");
    const prefix = `${configDir}/plugins/`;
    if (!path.startsWith(prefix)) return null;
    const parts = path.slice(prefix.length).split("/");
    if (parts.length < 1 || parts.length > 2) return null;
    if (
      parts.length === 2
      && !["main.js", "manifest.json", "styles.css", "data.json"].includes(
        parts[1],
      )
    ) return null;
    const pluginId = normalizePluginIds([parts[0]], this.manifest.id)[0];
    return pluginId === parts[0] ? pluginId : null;
  }

  private async handleLocalVaultRename(
    file: { path: string },
    oldPath: string,
  ): Promise<void> {
    // The plugin's own move: the committed checkpoint already accounts for it,
    // so neither spelling is a new local change. Both are registered because
    // the host reports the event once, under whichever spelling it resolves.
    if (this.consumeSelfLocalPath(file.path) || this.consumeSelfLocalPath(oldPath)) {
      return;
    }
    if (file instanceof TFolder) {
      // The folder identity hint is the durable evidence used by the next
      // scan. Never let the dirty timer overtake that persistence attempt.
      const recorded = await this.localHintCaptureGate.track(this.captureLocalFolderMoveHint(oldPath, file.path));
      const previousPluginId = this.parseCommunityPluginRootPath(oldPath);
      const currentPluginId = this.parseCommunityPluginRootPath(file.path);
      if (currentPluginId) {
        this.invalidateCommunityPluginLocalReconciliationForPath(file.path);
      }
      if (previousPluginId && currentPluginId !== previousPluginId) {
        this.queueCommunityPluginLocalReconciliation(previousPluginId);
        await this.flushCommunityPluginLocalReconciliation();
      } else {
        this.scheduleCommunityPluginInventoryRevisionForPaths(
          "rename",
          { path: oldPath, isFolder: true },
          { path: file.path, isFolder: true },
        );
      }
      this.markLocalDirtyFolderHint(file.path, oldPath);
      if (
        recorded
        && this.isOutOfScopeMoveDestination(file.path, "folder")
      ) {
        this.enqueueScopeCrossingPrompt("folder", oldPath, file.path);
      }
      return;
    }
    // Retain the file's rename destination as device-local identity evidence
    // before scheduling. In-scope destinations may prove an identity move even
    // when the local bytes changed; out-of-scope destinations still open the
    // scope-crossing exit. The dirty timer must never overtake this persistence
    // attempt.
    const crossesScope = this.isOutOfScopeMoveDestination(file.path, "file");
    const recorded = await this.localHintCaptureGate.track(this.captureLocalFileMoveHint(oldPath, file.path));
    this.invalidateCommunityPluginLocalReconciliationForPath(file.path);
    this.scheduleCommunityPluginInventoryRevisionForPaths(
      "rename",
      { path: oldPath, isFolder: false },
      { path: file.path, isFolder: false },
    );
    this.markLocalDirtyHint(file.path, oldPath);
    if (recorded && crossesScope) {
      this.enqueueScopeCrossingPrompt("file", oldPath, file.path);
    }
  }

  private async captureLocalFolderMoveHint(
    oldPath: string,
    newPath: string,
  ): Promise<boolean> {
    try {
      await this.ensureStateLoaded();
      const state = this.state;
      if (!state) return false;
      const recorded = await state.recordLocalFolderMoveHint(oldPath, newPath);
      if (recorded) {
        this.diag.log("state", "local folder move hint bound to committed V2 identity", {
          fromPath: oldPath,
          toPath: newPath,
        });
      }
      return recorded;
    } catch (error) {
      this.diag.warn(
        "state",
        `local folder move hint was not retained: ${oldPath} -> ${newPath}`,
        describeError(error),
      );
      return false;
    }
  }

  /**
   * Retain a TFile rename as device-local identity evidence bound to the
   * renamed object's committed V2 identity. In-scope destinations let the
   * planner preserve that identity even when the content changed; out-of-scope
   * destinations keep the cloud copy safe behind the scope-crossing exit. The
   * vault trash keeps its deletion semantics, and EasySync's own bookkeeping
   * renames (download recovery copies, state / logs / tmp paths) are never
   * evidence of a user move: they reach the same vault events as a real rename.
   */
  private async captureLocalFileMoveHint(
    oldPath: string,
    newPath: string,
  ): Promise<boolean> {
    try {
      if (newPath === ".trash" || newPath.startsWith(".trash/")) return false;
      if (isEasySyncInternalPath(newPath, getConfigDir(this.app.vault))) return false;
      if (this.scanner == null) return false;
      await this.ensureStateLoaded();
      const state = this.state;
      if (!state) return false;
      const recorded = await state.recordLocalFileMoveHint(oldPath, newPath);
      if (recorded) {
        this.diag.log("state", "local file move hint bound to committed V2 identity", {
          fromPath: oldPath,
          toPath: newPath,
        });
      }
      return recorded;
    } catch (error) {
      this.diag.warn(
        "state",
        `local file move hint was not retained: ${oldPath} -> ${newPath}`,
        describeError(error),
      );
      return false;
    }
  }

  // ---- Slice-2: immediate scope-crossing prompt (debounced queue) ----

  private scopeCrossingPromptQueue: Array<{
    kind: "folder" | "file";
    fromPath: string;
    toPath: string;
  }> = [];
  private scopeCrossingPromptTimer: number | null = null;
  private scopeCrossingPromptShowing = false;

  /**
   * Whether a rename destination is a path the user moved something to, and
   * that path lies outside the sync scope. This is the single rule behind both
   * the immediate prompt and the recorded move evidence.
   *
   * EasySync's own bookkeeping paths (the download recovery copies, state /
   * logs / tmp) are out of scope by construction, but the plugin renames into
   * them itself — a download that replaces an existing file first renames it to
   * `<path>.easy-sync-recovery`. Those renames reach the same vault events as a
   * user move, so they must never be read as "the user moved this out of sync".
   * The vault trash is excluded because its deletion semantics are unchanged.
   */
  private isOutOfScopeMoveDestination(
    path: string,
    kind: "folder" | "file",
  ): boolean {
    if (path === ".trash" || path.startsWith(".trash/")) return false;
    if (this.scanner == null) return false;
    if (isEasySyncInternalPath(path, getConfigDir(this.app.vault))) return false;
    return kind === "folder"
      ? this.scanner.shouldSyncFolderPath(path) === false
      : this.scanner.shouldSyncPath(path) === false;
  }

  /** Debounce burst moves into one prompt; never pile modals on top of each
   *  other — a dismissed prompt falls back to the pending-row surface. */
  private enqueueScopeCrossingPrompt(
    kind: "folder" | "file",
    fromPath: string,
    toPath: string,
  ): void {
    this.scopeCrossingPromptQueue.push({ kind, fromPath, toPath });
    if (this.scopeCrossingPromptTimer !== null) return;
    this.scopeCrossingPromptTimer = window.setTimeout(() => {
      this.scopeCrossingPromptTimer = null;
      void this.fireScopeCrossingPrompt();
    }, 700);
  }

  private async fireScopeCrossingPrompt(): Promise<void> {
    if (this.unloaded) return;
    if (this.scopeCrossingPromptShowing) return;
    const batch = this.scopeCrossingPromptQueue.splice(0);
    if (batch.length === 0) return;
    this.scopeCrossingPromptShowing = true;
    const t = this.t;
    try {
      const first = batch[0];
      const choice = await new ScopeCrossingPromptModal(
        this.app,
        t("syncView.scopeCrossing.promptTitle"),
        t(
          first.kind === "folder"
            ? "syncView.scopeCrossing.promptMessageFolder"
            : "syncView.scopeCrossing.promptMessageFile",
          { path: first.fromPath },
        ),
        batch.length > 1
          ? t("syncView.scopeCrossing.promptBatch", {
            count: String(batch.length - 1),
            paths: batch.slice(1).map((item) => item.fromPath).join(", "),
          })
          : null,
        t("syncView.scopeCrossing.restore"),
        t("syncView.scopeCrossing.confirm"),
      ).awaitChoice();
      if (choice === "restore") {
        for (const item of batch) {
          await this.restoreScopeCrossingPromptMove(
            item.kind,
            item.fromPath,
            item.toPath,
          );
        }
      } else if (choice === "confirm") {
        for (const item of batch) {
          await this.confirmScopeCrossingPromptMove(
            item.kind,
            item.fromPath,
            item.toPath,
          );
        }
      }
      // choice === null: dismissed — the pending-row fallback keeps the
      // decision available without deleting or moving anything.
    } finally {
      this.scopeCrossingPromptShowing = false;
    }
    if (this.scopeCrossingPromptQueue.length > 0) {
      this.scopeCrossingPromptTimer = window.setTimeout(() => {
        this.scopeCrossingPromptTimer = null;
        void this.fireScopeCrossingPrompt();
      }, 100);
    }
  }

  private findScopeCrossingHintRemoteId(
    state: StateManager,
    kind: "folder" | "file",
    fromPath: string,
    toPath: string,
  ): string | null {
    const hints = kind === "folder"
      ? state.localFolderMoveHints
      : state.localFileMoveHints;
    const hint = hints.find((candidate) =>
      candidate.fromPath === fromPath && candidate.toPath === toPath);
    return hint?.remoteId ?? null;
  }

  private async restoreScopeCrossingPromptMove(
    kind: "folder" | "file",
    fromPath: string,
    toPath: string,
  ): Promise<void> {
    const t = this.t;
    try {
      await this.ensureStateLoaded();
      const state = this.state;
      if (!state) return;
      const vault = this.app.vault;
      const origin = vault.getAbstractFileByPath(fromPath);
      const originOccupied = origin !== undefined && origin !== null;
      const source = vault.getAbstractFileByPath(toPath);
      if (kind === "folder") {
        if (!(source instanceof TFolder) || originOccupied) {
          new Notice(t("notice.scopeCrossing.changed"));
          return;
        }
      } else if (!(source instanceof TFile) || originOccupied) {
        new Notice(t("notice.scopeCrossing.changed"));
        return;
      }
      await vault.rename(source, fromPath);
      const remoteId = this.findScopeCrossingHintRemoteId(
        state,
        kind,
        fromPath,
        toPath,
      );
      if (remoteId) await state.retireLocalMoveHintsByRemoteIds([remoteId]);
      new Notice(t("notice.scopeCrossing.restored", { path: fromPath }));
    } catch {
      new Notice(t("notice.scopeCrossing.changed"));
    }
  }

  private async confirmScopeCrossingPromptMove(
    kind: "folder" | "file",
    fromPath: string,
    toPath: string,
  ): Promise<void> {
    const t = this.t;
    try {
      await this.ensureStateLoaded();
      const state = this.state;
      if (!state) return;
      const remoteId = this.findScopeCrossingHintRemoteId(
        state,
        kind,
        fromPath,
        toPath,
      );
      if (remoteId) await state.retireLocalMoveHintsByRemoteIds([remoteId]);
      new Notice(t("notice.scopeCrossing.confirmed", { path: fromPath }));
    } catch {
      new Notice(t("notice.scopeCrossing.changed"));
    }
  }

  /** Shared activity-gated entry for periodic reconciliation, dirty hints,
   *  recovery continuations and the once-per-session startup round. */
  private async runAutomaticSync(
    trigger:
      | "interval"
      | "dirty"
      | "recovery-continuation"
      | "startup"
      | "state-reload-recovery",
  ): Promise<boolean> {
    if (this.unloaded) return true;
    if (this.autoSyncPaused) return true;
    // F3-c：切换活动云端后的第一轮必须由用户手动发起（他自己点、看过计划
    // 再执行）；成功跑完一轮手动同步后标记才清，见同步收尾处。
    if (this.activationFirstManualPending) return true;
    if (trigger === "dirty") {
      // Persisted join intents ride the dirty hint as their automatic
      // settlement path; they follow the master switch like every other
      // automatic surface instead of running with auto sync fully off.
      if (this.hasPendingCommunityPluginJoin()) {
        if (!this.isAutoSyncMasterEnabled()) return true;
      } else if (this.autoSyncChangeDelaySeconds <= 0) {
        return true;
      }
    } else if (trigger === "recovery-continuation" || trigger === "state-reload-recovery") {
      // Inherits the round that started it; follows the master switch only.
      if (!this.isAutoSyncMasterEnabled()) return true;
    } else if (trigger === "startup") {
      // 启动轮是第三通道，和定时／修改后触发一样按自己的开关放行：总开关是
      // 三条通道的派生态，只看它会让「启动后立即同步」关掉、其它通道开着的
      // 设备每次打开 Obsidian 照样补一轮。
      if (!this.isAutoSyncMasterEnabled() || !this.autoSyncOnStartup) return true;
    } else if (this.syncInterval <= 0) {
      return true;
    }
    // WebDAV 没有 OneDrive 登录态：它的「可用」由运行时引导决定（下面在锁内
    // 用 `ensureWebDavSyncReady` 判定）。OneDrive 仍按原登录闸直接让路。
    const webDavActive = this.isWebDavSyncActive();
    if (!webDavActive && !this.auth?.authState.isLoggedIn) return true;
    if (!this.syncExecutor) return false;
    if (
      this.opLock !== null
      || this.syncExecutor.isRunning
      || this.syncExecutor.hasSideActionsInFlight
    ) return false;
    // 冲突批量在飞时自动轮让路：批量可能持续很久，整轮同步若中途启动会把
    // 正在批量的行交给下一轮计划（含自愈侧的删云端）。只让这一条批量；
    // 逐条 side action 同样在飞时不启动（2026-11-06 iOS 现场：恢复核对侧动作
    // 与定时轮重叠，整轮被执行器判 alreadyRunning，顶部却挂着上一轮计数）。
    if (this.conflictBatchDirection !== null) return false;
    if (this.acquireOpLock("sync")) return false;
    let dispatched = false;
    try {
      await this.ensureStateLoaded();
      if (this.unloaded || !this.syncExecutor) return true;
      if (await this.dispatchV2StateLoadBlockIfPresent(
        "auto",
        `blocked auto sync result (${trigger})`,
      )) {
        dispatched = true;
        return true;
      }
      if (webDavActive) {
        // WebDAV：引导失败（根不可写、需要接管、密码缺失…）就不进入本轮。
        // 自动轮不弹通知——用户没在等结果，失败原因留在诊断里，由手动轮或
        // 状态栏给出一句可读的结论。
        if (!await this.ensureWebDavSyncReady()) {
          this.diag.warn(
            "execute",
            "auto sync skipped — WebDAV runtime is not ready",
            { trigger },
          );
          return true;
        }
        if (
          trigger !== "recovery-continuation"
          && this.state?.isV2StateActive
          && this.state.mutationLedger.length > 0
        ) {
          this.requestMutationRecoveryObservation(trigger);
          return true;
        }
        if (this.state?.planReviewActive) {
          this.diag.log(
            "execute",
            `auto sync skipped — plan review pending (${trigger})`,
          );
          return true;
        }
        this.diag.log("execute", `auto sync started — trigger=${trigger}`);
        dispatched = true;
        await this.dispatchSyncRun({ mode: "auto" });
        return true;
      }
      if (!await this.checkAccountBinding()) return true;
      if (
        trigger !== "recovery-continuation"
        && this.state?.isV2StateActive
        && this.state.mutationLedger.length > 0
      ) {
        this.requestMutationRecoveryObservation(trigger);
        return true;
      }
      if (this.state?.planReviewActive) {
        this.diag.log("execute", `auto sync skipped — plan review pending (${trigger})`);
        return true;
      }
      if (trigger === "startup" && !this.hasCompletedSyncState()) {
        // 2026-10-13 拍板：启动轮只替已加入的库把第一轮提前，绝不放行首同步
        // 分支（迁移询问与加入选择弹框不在启动时出现；定时轮与修改后触发仍按
        // 现役行为承接首同步）。
        this.diag.log(
          "execute",
          "auto sync skipped — startup round never runs the first-sync flow",
        );
        return true;
      }
      if (!this.hasCompletedSyncState()) {
        // A first sync triggered automatically still deserves the adoption
        // decision (plan §1): the modal shows while the app is foregrounded,
        // which is the only state in which timers run.
        // 与手动首同步同一套只读准备期（R4 并发 + R1 可取消）：自动触发同样让
        // 用户可以从侧栏取消这段等待。本会话已经生成过首同步计划时不再重问。
        let rsMigration: "migrated" | "fresh" | "abort" = "fresh";
        let firstScopeIntent: "existing" | "fresh" | undefined;
        if (!this.firstSyncEntryInquiryAnswered()) {
          const entryCancel = this.beginEntryCancellation();
          try {
            const nameInspection = this.prefetchFirstSyncNameInspection();
            rsMigration = await this.rsMigrationController.maybeRunOffer();
            if (rsMigration === "abort") return true;
            if (rsMigration !== "migrated") {
              const vaultJoin = await this.maybeOfferExistingVaultJoin(nameInspection);
              if (vaultJoin.kind === "abort") return true;
              firstScopeIntent = vaultJoin.firstScope;
            }
            if (entryCancel.signal.aborted) return true;
          } finally {
            this.endEntryCancellation();
          }
        } else {
          firstScopeIntent = this.firstSyncEntryAnswered?.firstScope;
        }
        // 自动入口同样登记：后续手动/自动入口不再重放这些询问。
        this.firstSyncEntryAnswered = {
          vaultName: this.app.vault.getName(),
          accountId: this.state?.boundAccountId ?? "",
          ...(firstScopeIntent ? { firstScope: firstScopeIntent } : {}),
        };
        this.diag.log("execute", `auto sync started — trigger=${trigger}`);
        dispatched = true;
        await this.dispatchSyncRun({
          mode: "auto",
          ...(rsMigration === "migrated" || firstScopeIntent
            ? {
                options: {
                  ...(rsMigration === "migrated" ? { rsAdoptionPending: true } : {}),
                  ...(firstScopeIntent ? { firstRemoteScopeIntent: firstScopeIntent } : {}),
                },
              }
            : {}),
        });
        return true;
      }
      this.diag.log("execute", `auto sync started — trigger=${trigger}`);
      dispatched = true;
      await this.dispatchSyncRun({ mode: "auto" });
      return true;
    } catch (error) {
      this.diag.warn(
        "execute",
        `auto sync setup failed — trigger=${trigger}`,
        describeError(error),
      );
      // Only consume a dirty hint after the executor actually received it.
      // A transient setup failure must keep the in-memory hint for retry.
      return dispatched;
    } finally {
      this.releaseOpLock();
    }
  }

  /**
   * Resume a persisted or retryable source-bound subtree baseline repair.
   * Successful work stays inside its originating visible sync; this scheduler
   * is only for lifecycle recovery or bounded retries after a real failure.
   */
  private requestDescendantFileReconstructionContinuation(
    trigger: string,
    delayMs = DESCENDANT_FILE_RECONSTRUCTION_CONTINUATION_DELAY_MS,
  ): boolean {
    if (this.unloaded) return false;
    if (trigger === "foreground") {
      this.descendantFileReconstructionFailures = 0;
    }
    if (
      this.descendantFileReconstructionTimer
      || !this.state?.confirmedDescendantFileReconstruction
      || this.state.hasV2StateLoadRecoveryBlock
      || this.state.planReviewActive
      || (!this.isWebDavSyncActive() && !this.auth?.authState.isLoggedIn)
      // 自动面静默（2026-10-29）：重建续跑是一轮自动同步，与其它自动轮同规
      // ——总开关关或已暂停时不开；检查点与失败重试阶梯原样保留，由下一次
      // 手动轮（计划层会接手）或恢复后的自动轮补完。
      || this.autoSyncPaused
      || !this.isAutoSyncMasterEnabled()
    ) return false;
    this.descendantFileReconstructionTimer = compatSetTimeout(() => {
      this.descendantFileReconstructionTimer = null;
      void this.runDescendantFileReconstructionContinuation();
    }, delayMs);
    this.diag.log(
      "state",
      "scheduled descendant file baseline reconstruction continuation",
      { trigger, delayMs, mutations: 0 },
    );
    return true;
  }

  private cancelDescendantFileReconstructionContinuation(): void {
    compatClearTimeout(this.descendantFileReconstructionTimer);
    this.descendantFileReconstructionTimer = null;
    this.descendantFileReconstructionFailures = 0;
  }

  private async runDescendantFileReconstructionContinuation(): Promise<void> {
    if (this.unloaded || !this.syncExecutor) return;
    if (!this.state?.confirmedDescendantFileReconstruction) return;
    // 计时器可能在总开关关闭/暂停之前就已排定：真正开跑前再按自动面静默规则
    // 让一次（stopAutoSync 也会取消计时器，这里兜住已进入回调的竞态）。
    if (this.autoSyncPaused || !this.isAutoSyncMasterEnabled()) return;
    if (
      this.opLock !== null
      || this.conflictBatchDirection !== null
      || !this.syncExecutor
      || this.syncExecutor.isRunning
    ) {
      this.requestDescendantFileReconstructionContinuation("activity-busy", 1_000);
      return;
    }
    if (this.acquireOpLock("sync")) {
      this.requestDescendantFileReconstructionContinuation("lock-busy", 1_000);
      return;
    }
    try {
      await this.ensureStateLoaded();
      if (this.unloaded || !this.syncExecutor) return;
      if (
        !this.state?.confirmedDescendantFileReconstruction
        || this.state.hasV2StateLoadRecoveryBlock
        || this.state.planReviewActive
        || (!this.isWebDavSyncActive() && !this.auth?.authState.isLoggedIn)
        || this.autoSyncPaused
        || !this.isAutoSyncMasterEnabled()
      ) return;
      if (this.isWebDavSyncActive()) {
        if (!await this.ensureWebDavSyncReady()) return;
      } else if (!await this.checkAccountBindingForSync()) return;
      await this.dispatchSyncRun({
        mode: "auto",
        logLabel: "descendant file baseline continuation result",
      });
    } catch (error) {
      this.diag.warn(
        "state",
        "descendant file baseline continuation setup failed",
        describeError(error),
      );
    } finally {
      this.releaseOpLock();
    }
  }

  /** Only clear + restart the interval-auto-sync timer. Intentionally does NOT
   *  arm the persisted community-plugin join: after a successful auto run we
   *  only reset the interval gap, whereas arming the join here lets a
   *  permanently blocked join (e.g. remote-bundle-missing, which stays
   *  recheckable forever) re-arm the local-change debounce at the end of every
   *  sync — a ~10s infinite loop with no user edits. Join rechecks stay driven
   *  by real lifecycle entries (start / foreground / settings / resume) and by
   *  the next interval sync. */
  private resetAutoSyncTimer(): void {
    if (this.unloaded) return;
    if (this.autoSyncTimer) {
      compatClearInterval(this.autoSyncTimer);
      this.autoSyncTimer = null;
    }
    if (this.autoSyncPaused) return;
    if (this.syncInterval <= 0) return;
    this.autoSyncTimer = compatSetInterval(() => {
      void this.runAutomaticSync("interval");
    }, this.syncInterval * 60 * 1000);
  }

  startAutoSync(): void {
    if (this.unloaded) return;
    this.resetAutoSyncTimer();
    if (this.autoSyncPaused) return;
    if (!this.isAutoSyncMasterEnabled()) return;
    this.schedulePersistedCommunityPluginJoinSync("auto-start");
    this.requestMutationRecoveryObservation("auto-start");
  }

  stopAutoSync(): void {
    if (this.autoSyncTimer) {
      compatClearInterval(this.autoSyncTimer);
      this.autoSyncTimer = null;
    }
    this.stateReloadRetryHint.cancel();
    this.autoSyncDirtyHint.cancel();
    this.startupSyncRetryHint.cancel();
    this.mutationRecoveryScheduler.cancel();
    this.cancelDescendantFileReconstructionContinuation();
  }

  /**
   * 启动后立即同步（2026-10-13）：每次插件加载只补一轮，解决冷启动后到第一个
   * 定时周期之间的覆盖空白。发轮点＝登录与状态双双就绪（取较晚者）——状态先就绪
   * 时登录还在后台恢复，提前发轮会被「未登录静默跳过」消费掉且不重来。轮次本身
   * 只对已加入的库生效（见 `runAutomaticSync` 的 startup 分支）；暂停、待确认计划、
   * 账本非空等让路规则与其它自动轮同源。
   *
   * 状态加载失败分支**不**报到（见该分支注释）：无状态可规划，且 `ensureStateLoaded`
   * 的失败缓存会让重试轮变成 7 秒一次的失败循环；登录失败分支仍报到（如实按"未登录"
   * 消费掉这一轮，不重试）。
   */
  private noteStartupReadinessSettled(signal: "auth" | "state"): void {
    if (signal === "auth") this.startupSyncAuthSettled = true;
    else this.startupSyncStateSettled = true;
    if (!this.startupSyncAuthSettled || !this.startupSyncStateSettled) return;
    if (this.startupSyncDispatched) return;
    this.startupSyncDispatched = true;
    void this.runAutomaticSync("startup").then(
      (consumed) => {
        // 忙时（返回 false）不丢这一轮：交给重试轮在静默窗口后再试，直到某一轮
        // 真正被消费（起跑、或按规则让路）为止。
        if (!consumed) this.startupSyncRetryHint.mark();
      },
      () => {
        this.startupSyncRetryHint.mark();
      },
    );
  }

  private schedulePersistedCommunityPluginJoinSync(trigger: string): void {
    if (!this.hasPendingCommunityPluginJoin()) return;
    this.scheduleCommunityPluginJoinSync(trigger);
  }

  private scheduleCommunityPluginJoinSync(trigger = "settings"): void {
    if (this.unloaded) return;
    if (this.autoSyncDirtyHint.mark()) {
      this.diag?.log(
        "state",
        "scheduled persisted community plugin join through the shared dirty trigger",
        { trigger, mutations: 0 },
      );
    }
  }

  private hasPendingCommunityPluginJoin(): boolean {
    const participation = this.communityPluginParticipation;
    return participation?.scopeEnabled === true
      && Object.values(participation.pluginsById).some((entry) =>
        entry.phase === "join-requested"
        || entry.phase === "restoring"
        // Deterministic blocks (a desktop-only bundle on mobile) are not work
        // that another automatic round can settle: they stay visible on the
        // plugin row and are rechecked by ordinary/manual rounds through
        // prepareCommunityPluginJoinsForSync(). Keeping them in this pending
        // set only makes every automatic-sync path keep re-planning the same
        // impossible join.
        || (entry.phase === "blocked"
          && isCommunityPluginJoinBlockRecheckable(entry.blockedReason)
          && !isCommunityPluginJoinBlockDeterministic(entry.blockedReason))
      );
  }

  restartAutoSync(): void {
    this.stopAutoSync();
    this.startAutoSync();
  }

  /** Re-render the settings page rows after settings changed outside the tab
   *  (e.g. the auto-sync modal flipping a channel that owns the master
   *  switch's derived on/off display). */
  refreshSettingsTab(): void {
    this.settingsTab?.refreshSyncState();
  }

  /** 登录页 OneDrive 账号行详情 chip 的只读快照；账号未绑定时不返回。 */
  readDriveQuotaSnapshot(): DriveQuotaSnapshot | null {
    return this.driveQuotaCache.read(this.auth?.authState.accountId ?? "");
  }

  /** 登录页渲染时调用：TTL 内或在途时复用，失败静默（只留诊断）。
   *  这是展示路径，不是同步门禁——读数不代表下一次写入一定成功。 */
  refreshDriveQuota(): Promise<DriveQuotaSnapshot | null> {
    const auth = this.auth;
    if (
      !auth
      || auth.authState.isLoggedIn !== true
      || auth.isInitializing
      || auth.isPending
    ) return Promise.resolve(null);
    const accountId = auth.authState.accountId;
    if (!accountId) return Promise.resolve(null);
    const onedrive = this.onedrive;
    if (!onedrive) return Promise.resolve(null);
    return this.driveQuotaCache.refresh(
      accountId,
      () => onedrive.getDriveQuota().catch((error) => {
        this.diag.log(
          "onedrive",
          "drive quota read failed",
          error instanceof Error ? error.message : String(error),
        );
        return null;
      }),
    );
  }

  /** Status-bar updates are frequent; the settings page is a full re-render.
   *  A hidden page (the tab stays constructed after close) does not need it at
   *  all, and a visible one only needs progress facts at human cadence. */
  private refreshSettingsSyncStateSoon(): void {
    if (this.unloaded) return;
    const tab = this.settingsTab;
    if (!tab) return;
    const container = tab.containerEl as HTMLElement | undefined;
    if (
      container
      && typeof container.isShown === "function"
      && !container.isShown()
    ) return;
    const now = Date.now();
    const wait = 1_000 - (now - this.settingsSyncRefreshAt);
    if (wait <= 0) {
      this.settingsSyncRefreshAt = now;
      tab.refreshSyncState();
      return;
    }
    if (this.settingsSyncRefreshTimer !== null) return;
    this.settingsSyncRefreshTimer = compatSetTimeout(() => {
      this.settingsSyncRefreshTimer = null;
      const current = this.settingsTab;
      if (!current) return;
      const currentContainer = current.containerEl as HTMLElement | undefined;
      if (
        currentContainer
        && typeof currentContainer.isShown === "function"
        && !currentContainer.isShown()
      ) return;
      this.settingsSyncRefreshAt = Date.now();
      current.refreshSyncState();
    }, wait);
  }

  /** 设置页「规则」行是否已被「我知道了」收起（本设备记忆；重置同步状态会一并清空）。 */
  isSettingRuleAcknowledged(ruleId: string): boolean {
    return this.acknowledgedRules.includes(ruleId);
  }

  /** 收起一条「规则」行：先改内存再落盘，失败回滚（调用方补提示）。 */
  async acknowledgeSettingRule(ruleId: string): Promise<void> {
    if (this.acknowledgedRules.includes(ruleId)) return;
    const previous = this.acknowledgedRules;
    this.acknowledgedRules = [...previous, ruleId];
    try {
      await this.saveSyncSettings();
    } catch (error) {
      this.acknowledgedRules = previous;
      throw error;
    }
  }

  /** The outer auto-sync master switch: on while any automatic channel
   *  (scheduled, change-triggered, startup) is enabled. */
  isAutoSyncMasterEnabled(): boolean {
    return this.hasInSessionAutoSyncChannel() || this.autoSyncOnStartup;
  }

  /**
   * 本次会话内有没有会自动开轮的通道（定时轮 / 修改后触发）。
   *
   * 与 `isAutoSyncMasterEnabled()` 回答的不是同一个问题：总开关是设置页的
   * 派生态，还包含「启动后立即同步」；那一轮只在打开库时发生，不会接手
   * 运行中的新改动。注意：**「待同步」不读这个判据**——它看的是"有没有已经
   * 排上队的自动轮"（`shouldShowPendingLocalChanges`），所以只开定时、等待
   * 下一轮时也会亮。
   */
  hasInSessionAutoSyncChannel(): boolean {
    return this.syncInterval > 0 || this.autoSyncChangeDelaySeconds > 0;
  }

  /**
   * The master switch controls every channel together: turning it off
   * remembers the per-channel settings and zeroes them, turning it back on
   * restores what it turned off (defaults when nothing was remembered), so
   * a deliberately disabled channel never silently re-enables.
   */
  async setAutoSyncMasterEnabled(enabled: boolean): Promise<void> {
    const previous = {
      interval: this.syncInterval,
      delay: this.autoSyncChangeDelaySeconds,
      onStartup: this.autoSyncOnStartup,
      restoreInterval: this.autoSyncRestoreInterval,
      restoreDelay: this.autoSyncRestoreChangeDelaySeconds,
      restoreOnStartup: this.autoSyncRestoreOnStartup,
      paused: this.autoSyncPaused,
    };
    if (enabled) {
      this.syncInterval =
        normalizeAutoSyncIntervalMinutes(this.autoSyncRestoreInterval);
      this.setAutoSyncChangeDelaySeconds(
        normalizeAutoSyncChangeDelaySeconds(
          this.autoSyncRestoreChangeDelaySeconds,
        ),
      );
      this.setAutoSyncOnStartup(this.autoSyncRestoreOnStartup);
    } else {
      this.autoSyncRestoreInterval = previous.interval;
      this.autoSyncRestoreChangeDelaySeconds = previous.delay;
      this.autoSyncRestoreOnStartup = previous.onStartup;
      this.syncInterval = 0;
      this.setAutoSyncChangeDelaySeconds(0);
      this.setAutoSyncOnStartup(false);
    }
    this.autoSyncPaused = false;
    try {
      await this.saveSyncSettings();
    } catch (error) {
      this.syncInterval = previous.interval;
      this.setAutoSyncChangeDelaySeconds(previous.delay);
      this.setAutoSyncOnStartup(previous.onStartup);
      this.autoSyncRestoreInterval = previous.restoreInterval;
      this.autoSyncRestoreChangeDelaySeconds = previous.restoreDelay;
      this.autoSyncRestoreOnStartup = previous.restoreOnStartup;
      this.autoSyncPaused = previous.paused;
      this.diag.warn(
        "state",
        "failed to persist the auto sync master switch",
        describeError(error),
      );
      new Notice(this.i18n.t("notice.settingsSaveFailed"));
      return;
    }
    this.restartAutoSync();
  }

  private canScheduleLocalChangeAutoSync(): boolean {
    return this.autoSyncChangeDelaySeconds > 0
      && !this.autoSyncPaused;
  }

  /**
   * 「待同步」的展示判据（2026-11-29 拍板：橙＝需要你介入）。
   *
   * 一条规则覆盖所有自动同步组合：**没有已经排上队的自动轮、又有未同步改动
   * 就亮**。"排上队"＝修改后触发的 debounce 已武装（`autoSyncDirtyHint.pending`），
   * 那一轮马上会把改动带走，亮一下再灭既闪又抢走「需要注意」的橙色。
   *
   * 因此：总开关/定时/启动轮都不直接参与（总开关是设置页派生态）；只开定时时，
   * 等待期内没有排上队，照常亮（最多等一个周期，用户可等可点）；只开启动轮
   * 或全关时一直亮到同步；单向同步整条不呈现（那个模式下本机改动本来就不
   * 上传，另有「本机独有」入口承接）；状态未加载时也不猜。
   */
  shouldShowPendingLocalChanges(): boolean {
    if (this.syncDirection === "one-way") return false;
    if (!this._stateLoaded) return false;
    if (this.autoSyncDirtyHint.pending) return false;
    return this.localChangeWatermark.hasPendingChange;
  }

  /** 观察到一个同步范围内的本机改动（创建 / 修改 / 删除 / 改名）。 */
  private noteLocalChangeObserved(): void {
    const wasPending = this.localChangeWatermark.hasPendingChange;
    const wasVisible = this.shouldShowPendingLocalChanges();
    this.localChangeWatermark.mark();
    // 落盘只在「干净 → 有改动」时写一次；后续编辑沿用同一水位线。
    if (!wasPending) {
      void this.persistLocalChangeWatermark();
    }
    if (this.shouldShowPendingLocalChanges() !== wasVisible) {
      this.updateStatusBar();
      this.syncView?.render();
    }
  }

  /**
   * 一轮结束后结算「待同步」：健康轮（`lastSyncTime` 已推进到本轮开始之后）
   * 覆盖它开始前就存在的改动；轮中才发生的改动继续留着。
   */
  private settleLocalChangeWatermark(): void {
    const lastSync = this.state?.lastSyncTime ?? 0;
    if (this.localChangeWatermark.settleAfterHealthyRound(lastSync)) {
      void this.persistLocalChangeWatermark();
    }
  }

  /** 落盘只写一个顶层键；没有未同步改动时删除键，保持在默认数据形状上。 */
  private async persistLocalChangeWatermark(): Promise<void> {
    const pending = this.localChangeWatermark.hasPendingChange;
    const value = this.localChangeWatermark.lastChangeAt;
    try {
      await this.updatePluginData((data) => {
        if (pending && value > 0) data[KEY_LOCAL_CHANGE_AT] = value;
        else delete data[KEY_LOCAL_CHANGE_AT];
      });
    } catch (error) {
      this.diag.warn(
        "state",
        "pending local-change watermark was not persisted",
        describeError(error),
      );
    }
  }

  setAutoSyncOnStartup(value: unknown): void {
    this.autoSyncOnStartup = normalizeAutoSyncOnStartup(value);
  }

  setAutoSyncChangeDelaySeconds(value: unknown): void {
    const wasVisible = this.shouldShowPendingLocalChanges();
    this.autoSyncChangeDelaySeconds =
      normalizeAutoSyncChangeDelaySeconds(value);
    if (this.autoSyncChangeDelaySeconds === 0) {
      this.autoSyncDirtyHint.cancel();
      this.autoSyncDirtyHint.setDelayMs(LOCAL_DIRTY_DEBOUNCE_MS);
      this.schedulePersistedCommunityPluginJoinSync(
        "local-change-trigger-disabled",
      );
    } else {
      this.autoSyncDirtyHint.setDelayMs(
        this.autoSyncChangeDelaySeconds * 1_000,
      );
    }
    // 取消已排队的轮（或从关闭切回开启）会改变「待同步」的显示：立刻重画，
    // 不等下一次改动（2026-11-29）。判据只在这里被设置项影响，所以刷新点
    // 也只需这一处。
    if (this.shouldShowPendingLocalChanges() !== wasVisible) {
      this.updateStatusBar();
      this.syncView?.render();
    }
  }

  // ---- Settings persistence ----

  /**
   * Start (or join) the one background settings read for this plugin instance.
   *
   * The read begins in `onload` so its I/O overlaps UI registration, but the
   * host never waits for it: plugin load stays registration-only, per the
   * official load-time guide. Settings-derived UI and timers are applied only
   * after the values are known. A rejection is retained so every consumer that
   * would act on settings fails closed instead of silently using defaults.
   */
  private beginSettingsLoad(): Promise<void> {
    if (this.settingsLoadPromise) return this.settingsLoadPromise;
    const load = this.loadSyncSettings().then(() => {
      this.startupPerformance.markStage("settings:loaded");
      if (this.unloaded) return;
      // onload built the executor/scanner with defaults; propagate the real
      // values now. Direction and handling policy are data-safety inputs, so
      // every sync entry additionally waits for this read to settle.
      this.applySyncPathSettings();
      this.applyMaxFileSize();
      this.syncExecutor?.setAutomaticHandlingPolicy(this.automaticHandlingPolicy);
      this.syncExecutor?.setSyncDirection(this.syncDirection);
      this.syncExecutor?.setCommunityPluginSyncPolicy(
        this.getEffectiveCommunityPluginSyncPolicy(),
      );
      this.applyStatusIcon();
      // Presentation refresh is best-effort: a rendering failure must not
      // turn a successful settings read into a closed sync entry.
      try {
        this.updateStatusBar();
        this.syncView?.render();
        this.settingsTab?.refreshSyncState();
      } catch (error) {
        this.diag.warn(
          "lifecycle",
          "settings loaded but the startup UI refresh failed",
          describeError(error),
        );
      }
      this.startAutoSync();
    }).catch((error) => {
      this.startupPerformance.markStage("settings:failed");
      this.diag.warn(
        "lifecycle",
        "background settings load failed; sync entries stay closed until reload",
        describeError(error),
      );
      throw error;
    });
    // Consumers attach when they need settings; mark the rejection handled
    // here so a failed read cannot surface as an unhandled rejection first.
    void load.catch(() => undefined);
    this.settingsLoadPromise = load;
    return load;
  }

  /** Join the background settings read; rejects when it failed (fail-closed). */
  private async ensureSettingsLoaded(): Promise<void> {
    await this.beginSettingsLoad();
  }

  async loadSyncSettings(): Promise<void> {
    // Read-only access to the shared cache: the settings assignments below
    // normalize/copy every retained value, so no whole-object clone is needed
    // on the cold path. `loadPluginData()` keeps returning defensive copies
    // for callers that may mutate.
    const data = await this.readPluginDataSnapshot();
    this.setAutoSyncChangeDelaySeconds(
      data?.[KEY_AUTO_SYNC_CHANGE_DELAY_SECONDS],
    );
    if (data) {
      if (typeof data[KEY_SYNC_INTERVAL] === "number") {
        this.syncInterval =
          normalizeAutoSyncIntervalMinutes(data[KEY_SYNC_INTERVAL]);
      }
      if (typeof data[KEY_AUTO_SYNC_RESTORE_INTERVAL] === "number") {
        this.autoSyncRestoreInterval =
          normalizeAutoSyncIntervalMinutes(data[KEY_AUTO_SYNC_RESTORE_INTERVAL]);
      }
      if (typeof data[KEY_AUTO_SYNC_RESTORE_CHANGE_DELAY_SECONDS] === "number") {
        this.autoSyncRestoreChangeDelaySeconds =
          normalizeAutoSyncChangeDelaySeconds(
            data[KEY_AUTO_SYNC_RESTORE_CHANGE_DELAY_SECONDS],
          );
      }
      // 启动通道缺失时按当时的总开关状态派生（2026-10-13 拍板）：无条件取默认
      // 开启会把曾经主动关掉自动同步的设备重新打开；显式布尔值（含用户关过之后
      // 随保存落盘的 false）优先。
      if (typeof data[KEY_AUTO_SYNC_ON_STARTUP] === "boolean") {
        this.autoSyncOnStartup = data[KEY_AUTO_SYNC_ON_STARTUP];
      } else {
        this.autoSyncOnStartup =
          this.syncInterval > 0 || this.autoSyncChangeDelaySeconds > 0;
      }
      if (typeof data[KEY_AUTO_SYNC_RESTORE_ON_STARTUP] === "boolean") {
        this.autoSyncRestoreOnStartup = data[KEY_AUTO_SYNC_RESTORE_ON_STARTUP];
      }
      this.notificationPopups = normalizeNotificationPopupsLevel(
        data[KEY_NOTIFICATION_POPUPS],
      );
      // 「待同步」的重启连续性：改动时间晚于上次健康同步时继续提示。
      this.localChangeWatermark.hydrate(data[KEY_LOCAL_CHANGE_AT]);
      if (typeof data[KEY_STATUS_ICON] === "boolean") {
        this.statusIcon = data[KEY_STATUS_ICON];
      }
      // Explicit saved booleans win: a device that turned the switch off
      // stays off. A missing key keeps the product default (on since
      // 2026-11-24); an unknown saved threshold still falls back to 8 MiB.
      this.lanAccelerationEnabled =
        typeof data[KEY_LAN_ACCELERATION] === "boolean"
          ? data[KEY_LAN_ACCELERATION]
          : DEFAULT_LAN_ACCELERATION_ENABLED;
      this.lanAccelerationThresholdMb = normalizeLanAccelerationThresholdMb(
        data[KEY_LAN_ACCELERATION_THRESHOLD_MB],
      );
      if (Array.isArray(data[KEY_ACKNOWLEDGED_RULES])) {
        this.acknowledgedRules = data[KEY_ACKNOWLEDGED_RULES]
          .filter((ruleId): ruleId is string => typeof ruleId === "string");
      }
      if (
        typeof data[KEY_VAULT_CLOUD_CLIENT_WARNING_SNOOZE_DATE] === "string"
      ) {
        this.vaultCloudClientWarningSnoozeDate =
          data[KEY_VAULT_CLOUD_CLIENT_WARNING_SNOOZE_DATE];
      }
      if (typeof data[KEY_SYNC_PLUGIN_FILES] === "boolean") this.syncPluginFiles = data[KEY_SYNC_PLUGIN_FILES];
      if (typeof data[KEY_DIAG_LOG] === "boolean") this.diagLogEnabled = data[KEY_DIAG_LOG];
      if (typeof data[KEY_SYNC_EDITOR] === "boolean") this.syncEditorSettings = data[KEY_SYNC_EDITOR];
      if (typeof data[KEY_SYNC_APPEARANCE] === "boolean") this.syncAppearance = data[KEY_SYNC_APPEARANCE];
      if (typeof data[KEY_SYNC_THEMES] === "boolean") this.syncThemes = data[KEY_SYNC_THEMES];
      if (typeof data[KEY_SYNC_HOTKEYS] === "boolean") this.syncHotkeys = data[KEY_SYNC_HOTKEYS];
      if (typeof data[KEY_SYNC_CORE_PLUGINS] === "boolean") this.syncCorePlugins = data[KEY_SYNC_CORE_PLUGINS];
      if (typeof data[KEY_SYNC_BOOKMARKS] === "boolean") this.syncBookmarks = data[KEY_SYNC_BOOKMARKS];
      this.syncCommunityPlugins =
        data[KEY_SYNC_COMMUNITY_PLUGINS] === true;
      // The data switch's own key is its single stored source. The
      // files-precondition is owned by the participation projection clamp
      // and the effective policy (scanner and executor both require the
      // files selection to hit); gating here against the legacy files key
      // would clamp on a value participation-era persistence no longer
      // maintains and reset the switch on every restart.
      this.syncPluginData = data[KEY_SYNC_PLUGIN_DATA] === true;
      const communityPluginSyncSettings =
        normalizeCommunityPluginSyncSettings(
          readCommunityPluginSyncPolicy(
            data[KEY_COMMUNITY_PLUGIN_SYNC_POLICY],
            this.syncCommunityPlugins,
            this.syncPluginData,
            this.manifest.id,
          ),
          this.syncCommunityPlugins,
          this.syncPluginData,
          this.manifest.id,
        );
      this.communityPluginSyncPolicy = communityPluginSyncSettings.policy;
      this.excludedFolders = normalizeExcludedFolders(
        Array.isArray(data[KEY_SYNC_EXCLUDED_FOLDERS])
          ? data[KEY_SYNC_EXCLUDED_FOLDERS]
          : [],
        getConfigDir(this.app.vault),
      );
      if (typeof data[KEY_AUTO_SYNC_PAUSED] === "boolean") this.autoSyncPaused = data[KEY_AUTO_SYNC_PAUSED];
      // 切换后的「首轮须手动」标记跟这台设备走：换设备不该因为它替用户
      // 决定什么时候跑第一轮。
      this.activationFirstManualPending =
        data[KEY_ACTIVATION_FIRST_MANUAL] === true;
      this.lastResetFacts = parseDiagnosticResetFacts(data[KEY_LAST_RESET_FACTS]);
      this.rsAdoptionMarker = parseRsAdoptionMarker(data[KEY_RS_ADOPTION_MARKER]);
      this.syncMaxFileSizeMb = normalizeMaxFileSizeMb(data[KEY_MAX_FILE_SIZE_MB]);
      this.updateReminderController.loadPersistedUpdateState(data);
      this.automaticHandlingPolicy = readAutomaticHandlingPolicy(
        data[KEY_AUTOMATIC_HANDLING_POLICY],
        data[KEY_LEGACY_AUTO_MERGE],
      );
      // `data` 是**当前账本**的视图，而「当前账本」由云端字段决定（F1 分账）。
      // 所以云端字段必须先读：先读其余账本键会拿到上一本账的视图（切换云端
      // 后的第一次加载会因此读到另一个云端的同步模式与基线）。
      this.cloudSettings = readCloudSettings(data, {
        provider: KEY_CLOUD_PROVIDER,
        webdav: KEY_CLOUD_WEBDAV,
      });
      this.syncDirection = readSyncDirection(data[KEY_SYNC_DIRECTION]);
    } else {
      // P1-1：全新安装（`loadData()` 返回 null）按新账默认值运行。
      this.cloudSettings = EMPTY_CLOUD_SETTINGS;
      this.syncDirection = DEFAULT_SYNC_DIRECTION;
      this.rsAdoptionMarker = null;
    }
    // P1-1：latch 属于加载时的账本；null 数据同样是 OneDrive 默认账，
    // 让 `saveSyncSettings` 照常落盘 `sync-direction`（fresh install 重启不丢）。
    this.bookScopedSettingsBookId = this.activeCloudBookId;
    // The read is background work now: a plugin that unloaded while it was in
    // flight must not push settings into a torn-down session.
    if (this.unloaded) return;
    this.applySyncPathSettings();
    this.applyMaxFileSize();
    this.applyDiagnosticSetting();
    this.applyNotificationPopups();
    // 密码是否在本机：设置页渲染是同步的，读 SecretStorage 是异步的，所以在
    // 设置加载尾部探测一次（只在已配置 WebDAV 时读，OneDrive 用户零额外读取）。
    // 走 `cloud-secrets` 的轻量模块（不拉 WebDAV 客户端），默认启动面不增重。
    if (this.cloudSettings.webdav) {
      void import("./cloud/cloud-secrets")
        .then(({ createCloudSecrets }) =>
          createCloudSecrets(this.app.secretStorage ?? null).readWebDavPassword())
        .then((password: string | null) => {
          if (this.unloaded) return;
          this.hasSavedWebDavPassword = password !== null;
          this.settingsTab?.refreshSyncState();
        })
        .catch(() => undefined);
    }
    this.lanController.applyAccelerationRuntime();
  }

  applyLanAccelerationRuntime(): void {
    this.lanController.applyAccelerationRuntime();
  }

  private async loadLanSignalTransports(): Promise<LanSignalTransportFactories> {
    const [
      { createOneDriveLanSignalTransport },
      { createWebDavLanSignalTransport },
    ] = await Promise.all([
      import("./onedrive/lan-signal-transport"),
      import("./providers/webdav/webdav-lan-signal-transport"),
    ]);
    return {
      oneDrive: (client, vaultName) =>
        createOneDriveLanSignalTransport(
          client as OneDriveClient,
          vaultName,
        ),
      webDav: (client) =>
        createWebDavLanSignalTransport(
          client as Parameters<typeof createWebDavLanSignalTransport>[0],
        ),
    };
  }

  /** M14: serialized PluginData write. All callers (StateManager, settings,
   *  auth profile) mutate through this queue — no interleaved load-modify-save. */
  private async updatePluginData(mutator: (data: Record<string, unknown>) => void): Promise<void> {
    // Observation only: how long this write waited behind the physical queue.
    const releaseQueue = queueWaitObservation.enter("pluginDataSave");
    const enqueuedAt = performance.now();
    const task = this.pluginDataQueue.then(async () => {
      const queueWarning = queueWaitObservation.noteDequeue(
        "pluginDataSave",
        performance.now() - enqueuedAt,
      );
      if (queueWarning) {
        this.diag.warn("state", "state queue wait exceeded", {
          ...queueWarning,
        });
      }
      const startupWriteStartedAt = this.startupPerformance.isCollecting
        ? performance.now()
        : 0;
      const diagnosticsEnabled = this.diag.isEnabled("state");
      const totalStartedAt = diagnosticsEnabled ? performance.now() : 0;
      const committed = await this.ensurePluginDataCache();
      // The private synchronous mutator never escapes this candidate. Keeping
      // the old cache until saveData succeeds preserves failure atomicity while
      // avoiding a second whole-object clone after the physical write.
      //
      // F1 云端分账：mutator 看到的是**当前账本的视图**，写回的只有当前账
      // 本那一份。物理对象先深拷一份再摊平，所以失败时缓存原封不动（与
      // 之前同一条原子性保证）；摊平/压回都只做顶层键的重排，不复制值。
      const physical = committed === null ? {} : clonePluginData(committed);
      const bookId = resolveActiveCloudBookId(physical, {
        provider: KEY_CLOUD_PROVIDER,
        webdav: KEY_CLOUD_WEBDAV,
      });
      const view = liftCloudBookView(physical, bookId);
      mutator(view);
      const data = pushCloudBookView(physical, view, bookId);
      const prepareFinishedAt = diagnosticsEnabled ? performance.now() : 0;
      const measurementStartedAt = prepareFinishedAt;
      const measurement = diagnosticsEnabled ? measurePluginDataWrite(data) : null;
      const measurementFinishedAt = diagnosticsEnabled ? performance.now() : 0;
      const startedAt = diagnosticsEnabled ? performance.now() : 0;
      let saveMs = 0;
      let publishMs = 0;
      let success = false;
      try {
        const saveStartedAt = diagnosticsEnabled ? performance.now() : 0;
        try {
          await this.saveData(data);
        } finally {
          if (diagnosticsEnabled) saveMs = performance.now() - saveStartedAt;
        }
        const publishStartedAt = diagnosticsEnabled ? performance.now() : 0;
        this.pluginDataCache = data;
        this.pluginDataWriteLog.record(
          Date.now(),
          computeChangedPluginDataKeys(committed ?? {}, data),
        );
        if (diagnosticsEnabled) publishMs = performance.now() - publishStartedAt;
        success = true;
      } finally {
        if (success && startupWriteStartedAt > 0) {
          this.startupPerformance.recordPluginDataWrite(
            performance.now() - startupWriteStartedAt,
          );
        }
        if (measurement) {
          const finishedAt = performance.now();
          this.diag.log("state", "plugin data write", {
            ...measurement,
            elapsedMs: Number((finishedAt - startedAt).toFixed(3)),
            prepareMs: Number((prepareFinishedAt - totalStartedAt).toFixed(3)),
            measurementMs: Number((measurementFinishedAt - measurementStartedAt).toFixed(3)),
            saveMs: Number(saveMs.toFixed(3)),
            publishMs: Number(publishMs.toFixed(3)),
            totalMs: Number((finishedAt - totalStartedAt).toFixed(3)),
            success,
          });
        }
      }
    });
    this.pluginDataQueue = task.catch(() => undefined);
    if (releaseQueue) task.then(releaseQueue, releaseQueue);
    return task;
  }

  async loadPluginData(): Promise<Record<string, unknown> | null> {
    const data = await this.readPluginDataSnapshot();
    return data === null ? null : clonePluginData(data);
  }

  /**
   * Read-only view of the cached plugin data for startup consumers that only
   * read (settings, auth profile cache). Skips the defensive whole-object
   * clone `loadPluginData()` pays on every call; the returned object must not
   * be mutated. Writes go through `updatePluginData`, which clones first.
   *
   * F1 云端分账：返回的是**当前活动账本**的视图。账本键（基线、账本、
   * 历史、同步模式……）来自当前云端自己的那一份；设备键（同步类别、间隔、
   * 通知、诊断）与云端身份字段在所有账本间共用。视图按账本 id 缓存，只要
   * 不切换账本，读路径仍然是零拷贝。
   */
  async readPluginDataSnapshot(): Promise<Readonly<Record<string, unknown>> | null> {
    const raw = await this.ensurePluginDataCache();
    if (raw === null) return null;
    return this.pluginDataBookView(raw);
  }

  /**
   * 当前活动的账本 id（永不显示给用户；只决定读写哪一份账）。
   *
   * 判据取**物理数据里持久化的云端字段**，不取内存设置：账本视图是在
   * 「读磁盘」这条路上摊平的，与 `loadSyncSettings` 的赋值顺序无关。若这里
   * 反读内存设置，就会形成「设置还没赋值 → 拿了上一本账 → 设置随后从这本
   * 账里读」的循环。
   */
  get activeCloudBookId(): string {
    return resolveActiveCloudBookId(
      this.pluginDataCache ?? {},
      { provider: KEY_CLOUD_PROVIDER, webdav: KEY_CLOUD_WEBDAV },
    );
  }

  /** 账本 sidecar 子目录（相对插件目录）；null＝原地（OneDrive）。 */
  get activeCloudBookDirectory(): string | null {
    return cloudBookDirectory(this.activeCloudBookId);
  }

  /**
   * 缓存视图。键是账本 id：物理形状一变（写盘、切换）就重建。
   *
   * 这里刻意不 clone——契约与 `readPluginDataSnapshot` 原来的契约一致
   * （只读，写走 `updatePluginData`），而多拷一份会让每个设置读取都付一次
   * 全量浅拷贝。
   */
  private pluginDataBookView(
    raw: Record<string, unknown>,
  ): Readonly<Record<string, unknown>> {
    const bookId = this.activeCloudBookId;
    if (this.pluginDataViewCache?.bookId === bookId
      && this.pluginDataViewCache.raw === raw) {
      return this.pluginDataViewCache.view;
    }
    const view = liftCloudBookView(raw, bookId);
    this.pluginDataViewCache = { bookId, raw, view };
    return view;
  }

  private async ensurePluginDataCache(): Promise<Record<string, unknown> | null> {
    if (this.pluginDataCache !== undefined) return this.pluginDataCache;
    const startedAt = performance.now();
    let topLevelKeys: number | null = null;
    this.pluginDataLoadPromise ??= this.loadData()
      .then((data: unknown) => {
        // The host's loadData() parses a fresh JSON object per call and the
        // cache is the only owner; cloning it here would pay a second full
        // serialization before the settings/state consumers even start.
        this.pluginDataCache = isRecord(data) ? data : null;
        topLevelKeys = this.pluginDataCache === null
          ? 0
          : Object.keys(this.pluginDataCache).length;
        return this.pluginDataCache;
      })
      .finally(() => {
        this.startupPerformance.recordPluginDataRead(
          performance.now() - startedAt,
          topLevelKeys,
        );
        this.startupPerformance.markStage("plugin-data:read");
        this.pluginDataLoadPromise = null;
      });
    return this.pluginDataLoadPromise;
  }

  private emitColdStartSummaryIfReady(): void {
    const summary = this.startupPerformance.takeCompletedSummary();
    if (!summary) return;
    this.diag.log("lifecycle", "plugin cold start summary", summary);
    // Diagnostics-only, fire-and-forget: the JSONL window can roll a startup
    // line out under sync activity, while the bounded observation file keeps
    // the last 40 sessions for "restart a few times and compare". Off means
    // no file read, no write, no directory touch.
    if (!this.diagLogEnabled) return;
    const record = buildStartupTimingObservation(summary);
    void appendStartupTimingObservation(
      this.app.vault.adapter,
      this.startupLogsDir(),
      record,
    ).then((written) => {
      if (!written) {
        this.diag.warn(
          "lifecycle",
          "startup timing observation could not be written",
        );
      }
    });
  }

  private startupLogsDir(): string {
    return getEasySyncPaths(
      getConfigDir(this.app.vault),
      this.manifest.id,
    ).logsDir;
  }

  async saveSyncSettings(): Promise<void> {
    await this.updatePluginData((data) => {
      data[KEY_SYNC_INTERVAL] = this.syncInterval;
      data[KEY_AUTO_SYNC_CHANGE_DELAY_SECONDS] =
        this.autoSyncChangeDelaySeconds;
      data[KEY_AUTO_SYNC_RESTORE_INTERVAL] = this.autoSyncRestoreInterval;
      data[KEY_AUTO_SYNC_RESTORE_CHANGE_DELAY_SECONDS] =
        this.autoSyncRestoreChangeDelaySeconds;
      data[KEY_AUTO_SYNC_ON_STARTUP] = this.autoSyncOnStartup;
      data[KEY_AUTO_SYNC_RESTORE_ON_STARTUP] = this.autoSyncRestoreOnStartup;
      data[KEY_DIAG_LOG] = this.diagLogEnabled;
      this.writeSyncPathSettingsData(data, this.captureSyncPathSettings());
      data[KEY_AUTO_SYNC_PAUSED] = this.autoSyncPaused;
      if (this.localChangeWatermark.hasPendingChange) {
        data[KEY_LOCAL_CHANGE_AT] = this.localChangeWatermark.lastChangeAt;
      } else {
        delete data[KEY_LOCAL_CHANGE_AT];
      }
      data[KEY_ACTIVATION_FIRST_MANUAL] = this.activationFirstManualPending;
      data[KEY_MAX_FILE_SIZE_MB] = this.syncMaxFileSizeMb;
      data[KEY_AUTOMATIC_HANDLING_POLICY] = { ...this.automaticHandlingPolicy };
      // 只有内存里的方向确实属于当前这本账时才落盘：换账本后尚未重读的
      // 间隙里，绝不能用上一本账的方向覆盖新账本自己的设置。
      if (this.bookScopedSettingsBookId === this.activeCloudBookId) {
        data[KEY_SYNC_DIRECTION] = this.syncDirection;
      }
      data[KEY_NOTIFICATION_POPUPS] = this.notificationPopups;
      data[KEY_STATUS_ICON] = this.statusIcon;
      data[KEY_LAN_ACCELERATION] = this.lanAccelerationEnabled;
      data[KEY_LAN_ACCELERATION_THRESHOLD_MB] =
        this.lanAccelerationThresholdMb;
      data[KEY_ACKNOWLEDGED_RULES] = this.acknowledgedRules;
      data[KEY_VAULT_CLOUD_CLIENT_WARNING_SNOOZE_DATE] =
        this.vaultCloudClientWarningSnoozeDate;
      data[KEY_LAST_RESET_FACTS] = this.lastResetFacts;
      writeCloudSettings(data, this.cloudSettings, {
        provider: KEY_CLOUD_PROVIDER,
        webdav: KEY_CLOUD_WEBDAV,
      });
    });
  }

  private captureSyncPathSettings(): SyncPathSettings {
    return {
      syncPluginFiles: this.syncPluginFiles,
      syncEditorSettings: this.syncEditorSettings,
      syncAppearance: this.syncAppearance,
      syncThemes: this.syncThemes,
      syncHotkeys: this.syncHotkeys,
      syncCorePlugins: this.syncCorePlugins,
      syncBookmarks: this.syncBookmarks,
      syncCommunityPlugins: this.syncCommunityPlugins,
      syncPluginData: this.syncPluginData,
      communityPluginSyncPolicy: cloneCommunityPluginSyncPolicy(
        this.communityPluginSyncPolicy,
      ),
      excludedFolders: [...this.excludedFolders],
    };
  }

  private writeSyncPathSettingsData(
    data: Record<string, unknown>,
    settings: Readonly<SyncPathSettings>,
  ): void {
    data[KEY_SYNC_PLUGIN_FILES] = settings.syncPluginFiles;
    data[KEY_SYNC_EDITOR] = settings.syncEditorSettings;
    data[KEY_SYNC_APPEARANCE] = settings.syncAppearance;
    data[KEY_SYNC_THEMES] = settings.syncThemes;
    data[KEY_SYNC_HOTKEYS] = settings.syncHotkeys;
    data[KEY_SYNC_CORE_PLUGINS] = settings.syncCorePlugins;
    data[KEY_SYNC_BOOKMARKS] = settings.syncBookmarks;
    data[KEY_SYNC_PLUGIN_DATA] = settings.syncPluginData;
    if (!this.communityPluginParticipation) {
      data[KEY_SYNC_COMMUNITY_PLUGINS] = settings.syncCommunityPlugins;
      data[KEY_COMMUNITY_PLUGIN_SYNC_POLICY] = cloneCommunityPluginSyncPolicy(
        settings.communityPluginSyncPolicy,
      );
    } else {
      const legacy = readCommunityPluginSyncPolicy(
        data[KEY_COMMUNITY_PLUGIN_SYNC_POLICY],
        false,
        false,
        this.manifest.id,
      );
      data[KEY_COMMUNITY_PLUGIN_SYNC_POLICY] = {
        ...legacy,
        data: cloneCommunityPluginSyncPolicy(
          settings.communityPluginSyncPolicy,
        ).data,
      };
    }
    data[KEY_SYNC_EXCLUDED_FOLDERS] = [...settings.excludedFolders];
  }

  private publishSyncPathSettings(settings: Readonly<SyncPathSettings>): void {
    this.syncPluginFiles = settings.syncPluginFiles;
    this.syncEditorSettings = settings.syncEditorSettings;
    this.syncAppearance = settings.syncAppearance;
    this.syncThemes = settings.syncThemes;
    this.syncHotkeys = settings.syncHotkeys;
    this.syncCorePlugins = settings.syncCorePlugins;
    this.syncBookmarks = settings.syncBookmarks;
    this.syncCommunityPlugins = settings.syncCommunityPlugins;
    this.syncPluginData = settings.syncPluginData;
    this.communityPluginSyncPolicy = cloneCommunityPluginSyncPolicy(
      settings.communityPluginSyncPolicy,
    );
    this.excludedFolders = [...settings.excludedFolders];
    this.applySyncPathSettings();
    // Folder exclusions changed (or settings were reverted): re-evaluate the
    // file list's exclusion badges against the published scope.
    this.cloudOnlyController.refreshExplorer();
    if (typeof this.syncExecutor?.setCommunityPluginSyncPolicy === "function") {
      this.syncExecutor.setCommunityPluginSyncPolicy(
        this.getEffectiveCommunityPluginSyncPolicy(),
      );
    }
  }

  private getEffectiveCommunityPluginSyncPolicy(
    settings: Readonly<SyncPathSettings> = this.captureSyncPathSettings(),
  ): CommunityPluginSyncPolicyV1 {
    return createEffectiveCommunityPluginSyncPolicy(
      settings.communityPluginSyncPolicy,
      settings.syncCommunityPlugins,
      settings.syncPluginData,
    );
  }

  async createSyncExclusionFolderSnapshot(): Promise<{
    hadPendingReview: boolean;
    remoteFolderPaths: string[];
  }> {
    await this.ensureStateLoaded();
    if (!this.state) {
      return { hadPendingReview: false, remoteFolderPaths: [] };
    }
    return await this.state.createSyncExclusionFolderSnapshot(
      this.auth?.authState.accountId ?? "",
    );
  }

  /**
   * Build the normalized next sync-path settings for `patch` against the
   * current committed settings. Shared by the plain settings commit and the
   * restricted-plugin one-confirm path so both normalize the community-plugin
   * policy identically.
   */
  private buildSyncPathSettingsCandidate(
    previous: Readonly<SyncPathSettings>,
    patch: Partial<SyncPathSettings>,
  ): SyncPathSettings {
    const candidate: SyncPathSettings = {
      ...previous,
      ...patch,
      excludedFolders: normalizeExcludedFolders(
        patch.excludedFolders ?? previous.excludedFolders,
        getConfigDir(this.app.vault),
      ),
    };
    if (patch.communityPluginSyncPolicy) {
      candidate.communityPluginSyncPolicy = readCommunityPluginSyncPolicy(
        patch.communityPluginSyncPolicy,
        false,
        false,
        this.manifest.id,
      );
    } else {
      candidate.communityPluginSyncPolicy = cloneCommunityPluginSyncPolicy(
        previous.communityPluginSyncPolicy,
      );
    }
    const normalizedCommunityPluginSettings =
      normalizeCommunityPluginSyncSettings(
        candidate.communityPluginSyncPolicy,
        candidate.syncCommunityPlugins,
        candidate.syncPluginData,
        this.manifest.id,
      );
    candidate.syncCommunityPlugins =
      normalizedCommunityPluginSettings.filesEnabled;
    candidate.syncPluginData =
      normalizedCommunityPluginSettings.dataEnabled;
    candidate.communityPluginSyncPolicy =
      normalizedCommunityPluginSettings.policy;
    if (this.communityPluginParticipation) {
      candidate.syncCommunityPlugins =
        this.communityPluginParticipation.scopeEnabled;
      candidate.communityPluginSyncPolicy.files =
        cloneCommunityPluginSyncPolicy(
          this.communityPluginSyncPolicy,
        ).files;
      candidate.syncPluginData = candidate.syncCommunityPlugins
        && candidate.syncPluginData;
    }
    return candidate;
  }

  async updateSyncPathSettings(
    patch: Partial<SyncPathSettings>,
    operationEpoch?: number,
    options: Readonly<{ allowedLockHolder?: string }> = {},
  ): Promise<void> {
    const previous = this.captureSyncPathSettings();
    const candidate = this.buildSyncPathSettingsCandidate(previous, patch);
    if (
      previous.syncPluginFiles === candidate.syncPluginFiles
      && previous.syncEditorSettings === candidate.syncEditorSettings
      && previous.syncAppearance === candidate.syncAppearance
      && previous.syncThemes === candidate.syncThemes
      && previous.syncHotkeys === candidate.syncHotkeys
      && previous.syncCorePlugins === candidate.syncCorePlugins
      && previous.syncBookmarks === candidate.syncBookmarks
      && previous.syncCommunityPlugins === candidate.syncCommunityPlugins
      && previous.syncPluginData === candidate.syncPluginData
      && sameCommunityPluginSyncPolicy(
        previous.communityPluginSyncPolicy,
        candidate.communityPluginSyncPolicy,
      )
      && previous.excludedFolders.length === candidate.excludedFolders.length
      && previous.excludedFolders.every(
        (path, index) => path === candidate.excludedFolders[index],
      )
    ) return;

    await this.ensureStateLoaded();
    if (
      operationEpoch !== undefined
      && !this.operationLifecycle.isCurrent(operationEpoch)
    ) return;
    if (this.syncExecutor?.hasActivityInFlight) {
      throw new SyncPathSettingsUpdateError("busy");
    }
    if (
      this.state?.hasV2StateLoadRecoveryBlock
      || this.state?.hasV2RemoteScopeRecovery
      || this.state?.hasMutationLedgerCorruption
      || this.state?.hasMutationRecoveryQuarantineCorruption
    ) {
      throw new SyncPathSettingsUpdateError("recovery");
    }
    const lockHolder = this.acquireOpLock("sync-path-settings");
    const ownsLock = lockHolder === null;
    if (!ownsLock && lockHolder !== options.allowedLockHolder) {
      throw new SyncPathSettingsUpdateError("busy");
    }

    try {
      if (
        operationEpoch !== undefined
        && !this.operationLifecycle.isCurrent(operationEpoch)
      ) return;
      await this.commitSyncPathSettingsCandidate(previous, candidate, {
        operationEpoch,
      });
    } catch (error) {
      if (error instanceof SyncPathMutationRecoveryError) {
        throw new SyncPathSettingsUpdateError("recovery");
      }
      throw error;
    } finally {
      // A caller that already owns the shared lock (community-plugin cloud
      // cleanup, P1-2) keeps it across its own remaining tail; only the
      // acquisition performed here is released.
      if (ownsLock) this.releaseOpLock();
    }
  }

  private async persistCommunityPluginLocalIgnores(
    ignores: Readonly<CommunityPluginLocalIgnores>,
  ): Promise<void> {
    const legacyIgnores: CommunityPluginLocalIgnores = {
      files: [],
      data: [...ignores.data],
      ...(ignores.folderMoveHintRemoteIds
        ? { folderMoveHintRemoteIds: [...ignores.folderMoveHintRemoteIds] }
        : {}),
    };
    const previous = this.captureSyncPathSettings();
    const communityPluginSyncPolicy = applyCommunityPluginLocalIgnores(
      previous.communityPluginSyncPolicy,
      legacyIgnores,
      this.manifest.id,
    );
    if (sameCommunityPluginSyncPolicy(
      previous.communityPluginSyncPolicy,
      communityPluginSyncPolicy,
    )) return;
    if (
      this.state?.hasV2StateLoadRecoveryBlock
      || this.state?.hasV2RemoteScopeRecovery
      || this.state?.hasMutationLedgerCorruption
      || this.state?.hasMutationRecoveryQuarantineCorruption
      || (this.state?.mutationLedger.length ?? 0) > 0
    ) {
      throw new SyncPathSettingsUpdateError("recovery");
    }
    await this.commitSyncPathSettingsCandidate(previous, {
      ...previous,
      communityPluginSyncPolicy,
    }, {
      retireLocalFolderMoveHintRemoteIds:
        legacyIgnores.folderMoveHintRemoteIds ?? [],
    });
  }

  private async persistCompletedCommunityPluginRestores(
    completed: Readonly<CommunityPluginRestoreSet>,
  ): Promise<void> {
    const previous = this.captureSyncPathSettings();
    const communityPluginSyncPolicy =
      clearCompletedCommunityPluginRestores(
        previous.communityPluginSyncPolicy,
        completed,
        this.manifest.id,
      );
    if (sameCommunityPluginSyncPolicy(
      previous.communityPluginSyncPolicy,
      communityPluginSyncPolicy,
    )) return;
    if (
      this.state?.hasV2StateLoadRecoveryBlock
      || this.state?.hasV2RemoteScopeRecovery
      || this.state?.hasMutationLedgerCorruption
      || this.state?.hasMutationRecoveryQuarantineCorruption
      || (this.state?.mutationLedger.length ?? 0) > 0
    ) {
      throw new SyncPathSettingsUpdateError("recovery");
    }
    await this.commitSyncPathSettingsCandidate(previous, {
      ...previous,
      communityPluginSyncPolicy,
    });
  }

  /**
   * Dedicated cloud cleanup for a community plugin this device no longer
   * holds locally. Gated on the device-local participation phase: active
   * joins/restores/participations, in-flight exits and blocked restores
   * never enter the transaction. Deletion is authorized by the remote catalog
   * this call refreshes — planning against stale committed identities once
   * produced a silent no-op reported as success (2026-09-15). When sync
   * activity is in flight the refresh returns the current scope-validated
   * catalog instead of re-listing, and the executor transaction re-verifies
   * every identity before deleting. Records the cleanup marker that keeps the
   * row hidden until the bundle reappears, and reports completion or blockage
   * through the notice center.
   */
  async runCommunityPluginCloudCleanup(pluginId: string): Promise<boolean> {
    await this.ensureStateLoaded();
    const state = this.state;
    const executor = this.syncExecutor;
    const cleanupLock = "community-plugin-participation";
    const showBusy = (): false => {
      this.noticeCenter.show({
        key: `cloud-cleanup:busy:${pluginId}`,
        message: this.i18n.t("result.lockBusy"),
        priority: NOTICE_PRIORITY.attention,
        className: "easy-sync-notice-action",
      });
      return false;
    };
    // 守卫同时覆盖轮次内活动与其它操作锁（旧实现只看 executor.isRunning）。
    if (!state?.isV2StateActive || !executor || this.isSyncPathBusy()) {
      return showBusy();
    }
    // P1-2：清理会删云端文件，必须与参与变更（加入/恢复）互斥。取得与范围／
    // 参与事务同一把操作锁并持有到后处理结束：期间 `request-join` 只能排队
    // 或被 busy 拒绝，「刷新期间重新加入、随后被旧快照清云端包」不再可达。
    if (this.acquireOpLock(cleanupLock) !== null) {
      return showBusy();
    }
    let cleanupCompleted = false;
    try {
      const expectedParticipation = state.getCommunityPluginParticipation?.();
      const expectedPhase = expectedParticipation?.pluginsById[pluginId]?.phase;
      if (this.isCommunityPluginCloudCleanupBlockedPhase(expectedPhase)) {
        return false;
      }
      let evidenceEntries: RemoteFileEntry[];
      try {
        const catalog = await this.refreshCommunityPluginRemoteCatalog();
        if (!catalog || catalog.stale) {
          throw new Error("no trusted remote catalog evidence for cloud cleanup");
        }
        const entry = catalog.entries.find(
          (candidate) => candidate.pluginId === pluginId,
        );
        evidenceEntries = entry
          ? remoteCommunityPluginCatalogEntryEntries(entry)
          : [];
      } catch (error) {
        this.diag?.warn(
          "state",
          "community plugin cloud cleanup stopped before planning: no fresh catalog evidence",
          describeError(error),
        );
        this.noticeCenter.show({
          key: `cloud-cleanup:failed:${pluginId}`,
          message: this.i18n.t("notice.communityPlugins.cloudCleanupFailed", {
            plugin: pluginId,
          }),
          priority: NOTICE_PRIORITY.attention,
          className: "easy-sync-notice-action",
        });
        return false;
      }
      // 刷新是 await：期间可能来了加入/恢复请求、对账、同步活动、切云端或
      // 卸载。执行清理前按同一份参与快照与阶段复验；不一致即按 busy 退出。
      const currentParticipation = state.getCommunityPluginParticipation?.();
      if (
        this.unloaded
        || this.state !== state
        || this.syncExecutor !== executor
        || executor.hasActivityInFlight === true
        || JSON.stringify(currentParticipation)
          !== JSON.stringify(expectedParticipation)
        || this.isCommunityPluginCloudCleanupBlockedPhase(
          currentParticipation?.pluginsById[pluginId]?.phase,
        )
      ) {
        this.diag?.log(
          "state",
          "community plugin cloud cleanup aborted after refresh revalidation",
          {
            pluginId,
            phase: currentParticipation?.pluginsById[pluginId]?.phase ?? null,
            mutations: 0,
          },
        );
        if (this.unloaded) return false;
        return showBusy();
      }
      const result = await executor.runCommunityPluginCloudCleanup(
        pluginId,
        { entries: evidenceEntries },
      );
      if (result.status === "failed") {
        this.noticeCenter.show({
          key: `cloud-cleanup:failed:${pluginId}`,
          message: this.i18n.t("notice.communityPlugins.cloudCleanupFailed", {
            plugin: pluginId,
          }),
          priority: NOTICE_PRIORITY.attention,
          className: "easy-sync-notice-action",
        });
        return false;
      }
      if (result.status === "blocked") {
        this.noticeCenter.show({
          key: `cloud-cleanup:blocked:${pluginId}`,
          message: this.i18n.t("notice.communityPlugins.cloudCleanupBlocked", {
            plugin: pluginId,
          }),
          priority: NOTICE_PRIORITY.attention,
          className: "easy-sync-notice-action",
        });
        return false;
      }
      const markers = this.readCommunityPluginCloudCleanupMarkers();
      markers.push({ pluginId, cleanedAt: Date.now() });
      this.writeCommunityPluginCloudCleanupMarkers(markers);
      // 下面的后处理仍在清理锁内：如果先放锁，刚并发提交的 request-join
      // 会被这里旧的 confirm-excluded 覆盖，用户的重加入意图静默丢失。
      try {
        await this.excludeCommunityPluginFromSyncPolicy(pluginId, {
          allowedLockHolder: cleanupLock,
        });
      } catch (error) {
        // The cloud objects are already deleted; a local policy update failure
        // must not turn a successful cleanup into a reported failure. The
        // excluded row and counts catch up on the next inventory refresh.
        this.diag?.warn(
          "state",
          "cloud cleanup succeeded but the local plugin sync policy could not be updated",
          describeError(error),
        );
      }
      // 清理成功即退出参与并撤侧栏待定行（2026-09-16 用户拍板）：否则参与层
      // 可能随后把已双侧删除的插件翻成 blocked/remote-bundle-missing 残留，发
      // 现通道也会借合并目录里的过期条目重新提议安装。Best-effort —— 失败只
      // 记日志，不回滚已完成的清理。
      try {
        await this.commitCommunityPluginParticipationCommand({
          type: "confirm-excluded",
          pluginId,
        }, {
          allowedLockHolder: cleanupLock,
          expectedParticipation: currentParticipation ?? undefined,
        });
      } catch (error) {
        this.diag?.warn(
          "state",
          "community plugin participation exit after cloud cleanup failed",
          describeError(error),
        );
      }
      try {
        await this.persistCommunityPluginAdoptionCommand({
          type: "remove-pending",
          pluginId,
        });
      } catch (error) {
        this.diag?.warn(
          "state",
          "community plugin pending adoption row removal after cloud cleanup failed",
          describeError(error),
        );
      }
      cleanupCompleted = true;
      this.noticeCenter.show({
        key: `cloud-cleanup:done:${pluginId}`,
        message: this.i18n.t("notice.communityPlugins.cloudCleanupDone", {
          plugin: pluginId,
        }),
        priority: NOTICE_PRIORITY.info,
        className: "easy-sync-notice-action",
      });
      return true;
    } finally {
      this.releaseOpLock();
      // 清理成功即触发一轮同步（2026-09-16 用户拍板）：云端删除由清理事务直接
      // 完成，但本机索引消费删除墓碑、基线收敛不应等下一个间隔轮。走现役一次
      // 性动作的立即同步尾（忙/锁/首同步未定时回退脏标记调度），与采用行
      // 「下载并同步」同形。必须在放锁之后调用：持锁时它只会退成脏标记调度。
      if (cleanupCompleted) this.startCommunityPluginJoinNow();
    }
  }

  /** 清理入口与刷新后复验共用：这些阶段绝不允许进入云端清理事务。 */
  private isCommunityPluginCloudCleanupBlockedPhase(
    phase: string | undefined,
  ): boolean {
    return phase === "join-requested"
      || phase === "restoring"
      || phase === "participating"
      || phase === "exit-requested"
      || phase === "blocked";
  }

  /**
   * Cloud-cleanup thorough removal: drop the plugin from both sides of the
   * local community-plugin sync policy (files and data) so its rows disappear
   * and counts stop including it. Cloud data.json and local data files are
   * untouched; a local reinstall re-shows the row (no permanent blocklist).
   */
  private async excludeCommunityPluginFromSyncPolicy(
    pluginId: string,
    options: Readonly<{ allowedLockHolder?: string }> = {},
  ): Promise<void> {
    const policy = cloneCommunityPluginSyncPolicy(
      this.communityPluginSyncPolicy,
    );
    policy.files = stripPluginFromScopeSelection(policy.files, pluginId);
    policy.data = stripPluginFromScopeSelection(policy.data, pluginId);
    await this.updateSyncPathSettings({
      syncCommunityPlugins: this.syncCommunityPlugins,
      syncPluginData: this.syncPluginData,
      communityPluginSyncPolicy: policy,
    }, undefined, options);
  }

  private readCommunityPluginCloudCleanupMarkers():
    { pluginId: string; cleanedAt: number }[] {
    if (typeof this.app.loadLocalStorage !== "function") return [];
    const raw: unknown = this.app.loadLocalStorage(
      COMMUNITY_PLUGIN_CLOUD_CLEANUP_MARKER_KEY,
    );
    if (!Array.isArray(raw)) return [];
    return normalizeCommunityPluginCloudCleanupMarkersV1(
      raw.filter((
        entry,
      ): entry is { pluginId: string; cleanedAt: number } =>
        isRecord(entry)
        && typeof entry.pluginId === "string"
        && typeof entry.cleanedAt === "number"
      ),
    );
  }

  /**
   * Read-only view of persisted cloud-cleanup markers for the settings UI:
   * rows of cleaned plugins stay hidden until the sweep drops the marker
   * once the complete bundle reappears in the cloud, or the user explicitly
   * re-joins the plugin on this device.
   */
  getCommunityPluginCloudCleanupMarkers():
    readonly { pluginId: string; cleanedAt: number }[] {
    return this.readCommunityPluginCloudCleanupMarkers();
  }

  private writeCommunityPluginCloudCleanupMarkers(
    markers: readonly { pluginId: string; cleanedAt: number }[],
  ): void {
    if (typeof this.app.saveLocalStorage !== "function") return;
    this.app.saveLocalStorage(
      COMMUNITY_PLUGIN_CLOUD_CLEANUP_MARKER_KEY,
      normalizeCommunityPluginCloudCleanupMarkersV1(markers),
    );
  }

  /**
   * Silent reappearance sweep against explicit reappearance evidence. The
   * evidence contract differs per caller: the manager-open delta-fresh
   * refresh passes every complete entry (a fresh enumeration IS current
   * server truth); the round-end path passes only entries whose bundle
   * facts postdate the cleanup (see
   * `planCommunityPluginCloudCleanupIndexReappearanceV1`). Dropping the
   * cleanup marker here un-hides the row so the user can re-join; no
   * dedicated notice is shown (2026-09-09 用户拍板：重现即展示, 无需为重现
   * 专门提示).
   */
  private sweepCommunityPluginCloudCleanupMarkers(
    reappearedPluginIds: readonly string[],
  ): void {
    const markers = this.readCommunityPluginCloudCleanupMarkers();
    if (markers.length === 0) return;
    const sweep = planCommunityPluginCloudCleanupMarkerSweepV1({
      markers,
      reappearedPluginIds,
    });
    if (sweep.resurrectedPluginIds.length === 0) return;
    this.writeCommunityPluginCloudCleanupMarkers(sweep.remaining);
    this.diag?.log(
      "state",
      "community plugin cleanup markers dropped on bundle reappearance evidence",
      {
        schemaVersion: 1,
        pluginIds: sweep.resurrectedPluginIds,
      },
    );
  }

  private readUploadDowngradeNoticeMarkers(): { pluginId: string; noticedAt: number }[] {
    if (typeof this.app.loadLocalStorage !== "function") return [];
    const raw: unknown = this.app.loadLocalStorage(KEY_UPLOAD_DOWNGRADE_NOTICE);
    if (!Array.isArray(raw)) return [];
    return raw.filter((
      entry,
    ): entry is { pluginId: string; noticedAt: number } =>
      isRecord(entry)
      && typeof entry.pluginId === "string"
      && typeof entry.noticedAt === "number"
    );
  }

  private writeUploadDowngradeNoticeMarkers(
    markers: readonly { pluginId: string; noticedAt: number }[],
  ): void {
    if (typeof this.app.saveLocalStorage !== "function") return;
    this.app.saveLocalStorage(KEY_UPLOAD_DOWNGRADE_NOTICE, [...markers]);
  }

  /**
   * One-shot notice for community-plugin upload downgrades deferred to user
   * review by the plan-level guard. While versions stay misaligned the guard
   * defers the same bundle on every round; notifying on every round would be
   * noise, and never notifying leaves the user without any hint that an upload
   * is intentionally blocked. Each plugin is notified once until the deferral
   * is gone (the plan stops uploading that bundle), then its marker is dropped
   * so a future misalignment can notify again. Pure notice; never mutates.
   *
   * Each plugin gets its own `Notice` on purpose (user decision 2026-12-03):
   * when several downgrades land in one round, the shared single-slot center
   * would keep only the last one while every marker already claims "notified".
   * This family is a deliberate exception to the one-floating-notice rule.
   */
  private maybeNoticeCommunityPluginUploadDowngrades(
    deferredPluginIds: readonly string[] | undefined,
  ): void {
    const markers = this.readUploadDowngradeNoticeMarkers();
    const active = new Set(deferredPluginIds ?? []);
    // Retire markers whose plugin is no longer deferred this round: the guard
    // runs every round, so a plugin absent from `deferredPluginIds` has
    // converged and may notify again if a future misalignment reappears.
    const retained = markers.filter((marker) => active.has(marker.pluginId));
    const noticed = new Set(retained.map((marker) => marker.pluginId));
    const next: { pluginId: string; noticedAt: number }[] = [...retained];
    for (const pluginId of active) {
      if (noticed.has(pluginId)) continue;
      next.push({ pluginId, noticedAt: Date.now() });
      new Notice(
        this.i18n.t(
          "notice.communityPlugins.uploadDowngradeDeferred",
          { plugin: pluginId },
        ),
      );
    }
    const changed = next.length !== markers.length
      || next.some((marker, index) =>
        marker.pluginId !== markers[index]?.pluginId
        || marker.noticedAt !== markers[index]?.noticedAt);
    if (changed) {
      this.writeUploadDowngradeNoticeMarkers(next);
    }
  }

  private async persistCommunityPluginJoinOutcomes(
    completed: Readonly<CommunityPluginRestoreSet>,
    blocks: readonly Readonly<CommunityPluginJoinBlock>[],
  ): Promise<void> {
    const state = this.state;
    const participation = state?.getCommunityPluginParticipation?.() ?? null;
    if (!state?.isV2StateActive || !participation) {
      await this.persistCompletedCommunityPluginRestores(completed);
      return;
    }
    for (const block of blocks) {
      const current = state.getCommunityPluginParticipation()
        ?.pluginsById[block.pluginId];
      if (
        !current
        || (
          current.phase !== "join-requested"
          && current.phase !== "restoring"
          && !(current.phase === "participating" && !block.operationId)
        )
        || (block.operationId && current.operationId !== block.operationId)
      ) continue;
      await state.updateCommunityPluginParticipation({
        type: "block",
        pluginId: block.pluginId,
        reason: block.reason,
        operationId: block.operationId,
      });
    }
    for (const pluginId of completed.files) {
      const current = state.getCommunityPluginParticipation()
        ?.pluginsById[pluginId];
      if (current?.phase !== "restoring") continue;
      await state.updateCommunityPluginParticipation({
        type: "confirm-participating",
        pluginId,
        localBundleDigest: current.targetBundleDigest,
      });
    }
    const committed = state.getCommunityPluginParticipation();
    if (committed) this.applyCommunityPluginParticipationProjection(committed);
    const legacyCompleted = {
      files: [],
      data: completed.data,
    };
    if (
      legacyCompleted.files.length > 0
      || legacyCompleted.data.length > 0
    ) {
      await this.persistCompletedCommunityPluginRestores(legacyCompleted);
    }
  }

  /**
   * No-restart host enablement (slice 3) for the explicit plugin downloads
   * completed by this settled round. Enabled downloads are silent; every
   * fallback surfaces one aggregated notice telling the user to enable the
   * plugin manually after a restart. Never throws per plugin — the caller's
   * try/catch only covers presentation failures.
   */
  private async enableCommunityPluginDownloads(
    pluginIds: readonly string[],
  ): Promise<void> {
    const fallbackIds: string[] = [];
    for (const pluginId of pluginIds) {
      const outcome = await tryEnableDownloadedCommunityPlugin(
        this.app,
        pluginId,
      );
      if (outcome.kind === "fallback") fallbackIds.push(pluginId);
    }
    if (fallbackIds.length === 0) return;
    const t = this.t;
    const configDir = getConfigDir(this.app.vault);
    const labels: string[] = [];
    for (const pluginId of fallbackIds) {
      labels.push(await this.describeUpdatedPluginBundle(
        pluginId,
        configDir,
        false,
      ));
    }
    const separator = this.i18n.language === "zh-cn" ? "、" : ", ";
    this.noticeCenter?.show({
      key: "sync-result:community-plugin-enable-fallback",
      message: t("notice.communityPlugins.enableFallbackRestart", {
        plugins: labels.join(separator),
      }),
      priority: NOTICE_PRIORITY.info,
    });
  }

  private async commitSyncPathSettingsCandidate(
    previous: Readonly<SyncPathSettings>,
    candidate: Readonly<SyncPathSettings>,
    options: Readonly<{
      retireLocalFolderMoveHintRemoteIds?: readonly string[];
      operationEpoch?: number;
    }> = {},
  ): Promise<void> {
    if (!this.state || !this.scanner) {
      throw new Error("Sync path state is unavailable");
    }
    const assertOperationCurrent = (): void => {
      if (
        options.operationEpoch !== undefined
        && !this.operationLifecycle.isCurrent(options.operationEpoch)
      ) {
        throw new Error("Operation lifecycle was invalidated");
      }
    };
    try {
      await this.runSyncPathSettingsCandidateCommit({
        previous,
        candidate,
        state: this.state,
        assertOperationCurrent,
        options,
      });
    } catch (error) {
      if (
        options.operationEpoch === undefined
        || this.operationLifecycle.isCurrent(options.operationEpoch)
      ) {
        this.publishSyncPathSettings(previous);
      }
      throw error;
    }
  }

  private async runSyncPathSettingsCandidateCommit(args: {
    previous: Readonly<SyncPathSettings>;
    candidate: Readonly<SyncPathSettings>;
    state: StateManager;
    assertOperationCurrent: () => void;
    options: Readonly<{
      retireLocalFolderMoveHintRemoteIds?: readonly string[];
    }>;
  }): Promise<void> {
    const { previous, candidate, state, assertOperationCurrent, options } = args;
    const migrationHold = state.activeV2MigrationHold;
    if (migrationHold) {
      const migrationAuthorization = state.planReviewAuthorization;
      if (!migrationAuthorization) {
        throw new Error(
          "Cannot change sync paths without a valid migration review",
        );
      }
      assertOperationCurrent();
      const retired = await state.clearPlanReview(
        migrationAuthorization,
      );
      assertOperationCurrent();
      if (!retired || state.activeV2MigrationHold) {
        throw new Error(
          "Cannot change sync paths while the migration review remains active",
        );
      }
    }
    const previousSettingsFingerprint =
      syncPathSettingsFingerprint(previous);
    const targetSettingsFingerprint =
      syncPathSettingsFingerprint(candidate);
    const requiresCompleteRemoteIdentitySnapshot =
      syncPathSettingsExpandFileScope(previous, candidate);
    const { configDir } = getEasySyncPaths(
      this.app.vault,
      this.manifest.id,
    );
    const previousFolderScope = createFolderSyncScopeSnapshotV1(
      this.buildSyncPathScanConfig(previous),
      configDir,
      this.manifest.id,
    );
    const targetFolderScope = createFolderSyncScopeSnapshotV1(
      this.buildSyncPathScanConfig(candidate),
      configDir,
      this.manifest.id,
    );
    const v2RemoteFolderPaths =
      state.isV2StateActive
      && state.hasCompleteRemoteFolderIndex
        ? state.remoteFolders.map((folder) => folder.path)
        : [];
    const previousIncludedFolderPaths = new Set(
      v2RemoteFolderPaths.filter(
        (path) => this.scanner!.shouldSyncFolderPath(path),
      ),
    );
    assertOperationCurrent();
    // The scanner answers for the NEW scope as soon as settings are published,
    // while the committed index still describes the previous one: no absence
    // read in this window may be repainted as "cloud deleted".
    this.cloudOnlyController.beginScopeTransition();
    try {
      this.publishSyncPathSettings(candidate);
      // Deletes made while a folder was excluded become cloud-only rows, never
      // cloud deletes; run before the change commits (scanner = new scope).
      await this.cloudOnlyController.adoptOutOfScopeDeletes(previous.excludedFolders);
      const expandedFolderPaths = v2RemoteFolderPaths.filter(
        (path) =>
          !previousIncludedFolderPaths.has(path)
          && this.scanner!.shouldSyncFolderPath(path),
      );
      const includedFolderPaths = v2RemoteFolderPaths.filter(
        (path) => this.scanner!.shouldSyncFolderPath(path),
      );
      const filesPolicy =
        this.getEffectiveCommunityPluginSyncPolicy(candidate).files;
      assertOperationCurrent();
      await state.commitSyncPathSettingsChange(
        (path) => this.scanner!.shouldSyncPath(path),
        (data) => {
          assertOperationCurrent();
          this.writeSyncPathSettingsData(data, candidate);
        },
        filesPolicy.mode === "all"
          ? undefined
          : filesPolicy.mode === "selected"
            ? filesPolicy.pluginIds.filter(
                (pluginId) => isPluginSelected(filesPolicy, pluginId),
              )
            : [],
        {
          previousSettingsFingerprint,
          targetSettingsFingerprint,
          expandedFolderPaths,
          includedFolderPaths,
          folderScopeTransition: {
            previous: previousFolderScope,
            target: targetFolderScope,
          },
          requiresCompleteRemoteIdentitySnapshot,
          retireLocalFolderMoveHintRemoteIds:
            options.retireLocalFolderMoveHintRemoteIds,
        },
      );
    } finally {
      this.cloudOnlyController.endScopeTransition();
    }
    assertOperationCurrent();
    this.advanceCommunityPluginInventoryRevision();
    this.updateStatusBar();
    this.syncView?.render();
    this.settingsTab?.refreshSyncState();
    // Marker committed: re-project the rows decorated inside that window.
    this.cloudOnlyController.refreshExplorer();
  }

  async updateExcludedFolders(excludedFolders: readonly string[]): Promise<void> {
    await this.updateSyncPathSettings({
      excludedFolders: [...excludedFolders],
    });
  }

  async updateAutomaticHandlingPolicy(
    policy: Readonly<AutomaticHandlingPolicy>,
  ): Promise<void> {
    const previous = this.automaticHandlingPolicy;
    this.automaticHandlingPolicy = { ...policy };
    try {
      await this.saveSyncSettings();
    } catch (error) {
      this.automaticHandlingPolicy = previous;
      throw error;
    }
    this.syncExecutor?.setAutomaticHandlingPolicy(this.automaticHandlingPolicy);
    if (this.state?.planReviewActive) {
      await this.state.clearPlanReview();
    }
    this.updateStatusBar();
    this.syncView?.render();
    this.settingsTab?.refreshSyncState();
  }

  private buildSyncPathScanConfig(
    settings: Readonly<SyncPathSettings>,
  ): Partial<ScanConfig> {
    const paths = new Set<string>();
    const effectiveCommunityPluginPolicy =
      this.getEffectiveCommunityPluginSyncPolicy(settings);
    const { configDir, pluginDir } = getEasySyncPaths(this.app.vault, this.manifest.id);
    const pluginDirPrefix = `${pluginDir}/`;

    // EasySync self-sync (device-local switch; the scope transaction owns
    // off→on expansion and the complete remote identity snapshot)
    if (settings.syncPluginFiles) paths.add(pluginDirPrefix);

    // Editor
    if (settings.syncEditorSettings) paths.add(`${configDir}/app.json`);

    // Appearance settings
    if (settings.syncAppearance) paths.add(`${configDir}/appearance.json`);

    // Themes & snippets
    if (settings.syncThemes) {
      paths.add(`${configDir}/themes/`);
      paths.add(`${configDir}/snippets/`);
    }

    // Hotkeys
    if (settings.syncHotkeys) paths.add(`${configDir}/hotkeys.json`);

    // Core plugins (built-in enable states only, no code files)
    if (settings.syncCorePlugins) paths.add(`${configDir}/core-plugins.json`);

    // Bookmarks
    if (settings.syncBookmarks) paths.add(`${configDir}/bookmarks.json`);

    // Community plugins (enable list + code files, no data.json).
    // Selected mode keeps the plugin root observable while the scanner owns
    // the per-plugin file filter.
    if (settings.syncCommunityPlugins) {
      paths.add(`${configDir}/plugins/`);
    }

    // Plugin data (data.json only)
    if (settings.syncPluginData) {
      paths.add(`${configDir}/plugins/`);
    }

    return {
      includePaths: [...paths],
      excludedFolders: [...settings.excludedFolders],
      includeOwnPluginCode: settings.syncPluginFiles,
      includePluginCode: settings.syncCommunityPlugins,
      includePluginData: settings.syncPluginData,
      pluginCodeSelection: {
        ...effectiveCommunityPluginPolicy.files,
        pluginIds: [...effectiveCommunityPluginPolicy.files.pluginIds],
        ...(effectiveCommunityPluginPolicy.files.ignoredPluginIds
          ? {
              ignoredPluginIds: [
                ...effectiveCommunityPluginPolicy.files.ignoredPluginIds,
              ],
            }
          : {}),
      },
      pluginDataSelection: {
        ...effectiveCommunityPluginPolicy.data,
        pluginIds: [...effectiveCommunityPluginPolicy.data.pluginIds],
        ...(effectiveCommunityPluginPolicy.data.ignoredPluginIds
          ? {
              ignoredPluginIds: [
                ...effectiveCommunityPluginPolicy.data.ignoredPluginIds,
              ],
            }
          : {}),
      },
    };
  }

  /** Apply the single effective local/remote path policy to the scanner. */
  applySyncPathSettings(): void {
    this.scanner?.setConfig(
      this.buildSyncPathScanConfig(this.captureSyncPathSettings()),
    );
  }

  getCommunityPluginParticipation():
    DeviceCommunityPluginParticipationV1 | null {
    return this.communityPluginParticipation
      ? structuredClone(this.communityPluginParticipation)
      : null;
  }

  isCommunityPluginFilesParticipationEnabled(pluginId: string): boolean {
    return this.communityPluginParticipation
      ? isDeviceCommunityPluginEnabled(
          this.communityPluginParticipation,
          pluginId,
        )
      : this.syncCommunityPlugins
        && isPluginSelected(this.communityPluginSyncPolicy.files, pluginId);
  }

  private async retireExcludedCommunityPluginPendingState(
    participation: Readonly<DeviceCommunityPluginParticipationV1>,
    invalidatePlanReview = false,
  ): Promise<void> {
    const state = this.state;
    if (!state) return;
    const retireAll = !participation.scopeEnabled;
    const retiredPluginIds = new Set(
      Object.values(participation.pluginsById)
        .filter((entry) =>
          entry.phase === "excluded"
          || entry.phase === "never-participated"
          || entry.phase === "exit-requested"
        )
        .map((entry) => entry.pluginId),
    );
    if (
      !retireAll
      && retiredPluginIds.size === 0
      && !invalidatePlanReview
    ) return;
    const configDir = getConfigDir(this.app.vault);
    await state.retirePendingStateForPaths((path) => {
      const managed = classifyCommunityPluginManagedPath(
        path,
        configDir,
        this.manifest.id,
      );
      return Boolean(
        managed
        && managed.kind !== "enablement"
        && (retireAll || retiredPluginIds.has(managed.pluginId)),
      );
    }, invalidatePlanReview);
  }

  async ensureCommunityPluginParticipationInitialized():
    Promise<DeviceCommunityPluginParticipationV1 | null> {
    const state = this.state;
    if (
      !state?.isV2StateActive
      || typeof state.getCommunityPluginParticipation !== "function"
    ) return null;
    const existing = state.getCommunityPluginParticipation();
    if (existing) {
      this.applyCommunityPluginParticipationProjection(existing);
      await this.resumeExcludedCommunityPluginCodeRecoveryScopeExit(existing);
      await this.retireExcludedCommunityPluginPendingState(existing);
      return this.getCommunityPluginParticipation();
    }
    if (typeof state.initializeCommunityPluginParticipation !== "function") {
      return null;
    }
    if (this.communityPluginParticipationInitializationPromise) {
      return this.communityPluginParticipationInitializationPromise;
    }
    this.communityPluginParticipationInitializationPromise = (async () => {
      const inventory =
        await this.buildCommunityPluginInventoryFromLoadedState();
      const completeLocalBundlePluginIds: string[] = [];
      const incompleteLocalBundlePluginIds: string[] = [];
      const pluginRoot = `${getConfigDir(this.app.vault)}/plugins`;
      for (const item of inventory) {
        if (!item.local) continue;
        const complete = !item.manifestIssue
          && await this.app.vault.adapter.exists(
            `${pluginRoot}/${item.id}/main.js`,
          );
        (complete
          ? completeLocalBundlePluginIds
          : incompleteLocalBundlePluginIds).push(item.id);
      }
      const historicalPluginIds = (state.baseSnapshot ?? []).flatMap(
        (entry) => {
          const managed = classifyCommunityPluginManagedPath(
            entry.path,
            getConfigDir(this.app.vault),
            this.manifest.id,
          );
          return managed?.kind === "files" ? [managed.pluginId] : [];
        },
      );
      const initialized = await state.initializeCommunityPluginParticipation({
        filesEnabled: this.syncCommunityPlugins,
        selection: this.communityPluginSyncPolicy.files,
        knownPluginIds: inventory.map((item) => item.id),
        completeLocalBundlePluginIds,
        incompleteLocalBundlePluginIds,
        historicallyParticipatedPluginIds: historicalPluginIds,
      });
      this.applyCommunityPluginParticipationProjection(initialized.state);
      await this.resumeExcludedCommunityPluginCodeRecoveryScopeExit(
        initialized.state,
      );
      await this.retireExcludedCommunityPluginPendingState(initialized.state);
      return this.getCommunityPluginParticipation();
    })().finally(() => {
      this.communityPluginParticipationInitializationPromise = null;
    });
    return this.communityPluginParticipationInitializationPromise;
  }

  private async resumeExcludedCommunityPluginCodeRecoveryScopeExit(
    participation: Readonly<DeviceCommunityPluginParticipationV1>,
  ): Promise<boolean> {
    const state = this.state;
    if (
      !state
      || !this.scanner
      || !this.syncExecutor
      || (state.mutationLedger?.length ?? 0) === 0
    ) return false;
    const isPluginExcluded = (pluginId: string): boolean =>
      !participation.scopeEnabled
      || !isDeviceCommunityPluginEnabled(participation, pluginId);
    const records = this.syncExecutor
      .inspectSelectedPluginCodeUploadRecoveriesForScopeExit(
        isPluginExcluded,
      );
    if (!records || records.length === 0) return false;
    const settings = this.captureSyncPathSettings();
    const targetSettingsFingerprint = syncPathSettingsFingerprint(settings);
    if (state.syncPathSettingsFingerprint !== targetSettingsFingerprint) {
      const filesPolicy =
        this.getEffectiveCommunityPluginSyncPolicy(settings).files;
      const remoteFolderPaths = state.isV2StateActive
        && state.hasCompleteRemoteFolderIndex
          ? state.remoteFolders.map((folder) => folder.path)
          : [];
      await state.commitSyncPathSettingsChange(
        (path) => this.scanner!.shouldSyncPath(path),
        (data) => this.writeSyncPathSettingsData(data, settings),
        filesPolicy.mode === "all"
          ? undefined
          : filesPolicy.mode === "selected"
            ? filesPolicy.pluginIds.filter(
                (pluginId) => isPluginSelected(filesPolicy, pluginId),
              )
            : [],
        {
          previousSettingsFingerprint: state.syncPathSettingsFingerprint,
          targetSettingsFingerprint,
          expandedFolderPaths: [],
          includedFolderPaths: remoteFolderPaths.filter(
            (path) => this.scanner!.shouldSyncFolderPath(path),
          ),
          requiresCompleteRemoteIdentitySnapshot: false,
          retainedMutationRecoveryScopeExit: records,
        },
      );
    }
    if (
      JSON.stringify(state.getCommunityPluginParticipation())
        !== JSON.stringify(participation)
      || state.syncPathSettingsFingerprint !== targetSettingsFingerprint
    ) {
      throw new Error("Community-plugin scope exit is not durably committed");
    }
    const retired = await this.syncExecutor
      .retireSelectedPluginCodeUploadRecoveriesForScopeExit(
        isPluginExcluded,
      );
    if (!retired || (state.mutationLedger?.length ?? 0) > 0) {
      throw new Error("Community-plugin scope exit recovery remains pending");
    }
    this.diag?.log(
      "state",
      "resumed durable community plugin scope exit before retiring old recovery evidence",
      { records: records.length, mutations: 0 },
    );
    return true;
  }

  private async observeCommunityPluginLocalBundleFacts(
    pluginIds: readonly string[],
  ): Promise<Map<string, CommunityPluginLocalBundleFact>> {
    const configDir = getConfigDir(this.app.vault).replace(/\/+$/, "");
    const adapter = this.app.vault.adapter;
    const facts = new Map<string, CommunityPluginLocalBundleFact>();
    for (const pluginId of [...new Set(pluginIds)].sort()) {
      const root = `${configDir}/plugins/${pluginId}`;
      const [mainExists, manifestExists, stylesExists] = await Promise.all([
        adapter.exists(`${root}/main.js`),
        adapter.exists(`${root}/manifest.json`),
        adapter.exists(`${root}/styles.css`),
      ]);
      facts.set(
        pluginId,
        mainExists && manifestExists
          ? "complete"
          : mainExists || manifestExists || stylesExists
            ? "partial"
            : "absent",
      );
    }
    return facts;
  }

  private async reconcileCommunityPluginParticipationFromLocalBundles(
    input: Readonly<{
      trigger: string;
      pluginIds?: readonly string[];
      allowedLockHolder?: string;
    }>,
  ): Promise<{ followUpPluginIds: string[] }> {
    const state = this.state;
    if (
      !state?.isV2StateActive
      || typeof state.getCommunityPluginParticipation !== "function"
    ) return { followUpPluginIds: [] };
    const participation =
      await this.ensureCommunityPluginParticipationInitialized();
    if (!participation?.scopeEnabled) return { followUpPluginIds: [] };
    const requested = input.pluginIds
      ? new Set(normalizePluginIds(input.pluginIds, this.manifest.id))
      : null;
    const candidatePluginIds = new Set<string>();
    for (const entry of Object.values(participation.pluginsById)) {
      if (
        (entry.phase === "participating"
          || entry.phase === "exit-requested")
        && (!requested || requested.has(entry.pluginId))
      ) {
        candidatePluginIds.add(entry.pluginId);
      }
    }
    const localPluginIds = requested
      ? [...requested]
      : await this.listLocalCommunityPluginIdsForParticipation();
    const autoParticipatePluginIds: string[] = [];
    for (const pluginId of localPluginIds) {
      const phase = participation.pluginsById[pluginId]?.phase;
      if (phase === undefined || phase === "never-participated") {
        candidatePluginIds.add(pluginId);
        autoParticipatePluginIds.push(pluginId);
      }
    }
    if (candidatePluginIds.size === 0) return { followUpPluginIds: [] };
    // M4: capture the reconciliation tokens this observation is based on. A
    // vault create/modify/delete during the observation bumps the token (and
    // may re-queue); the commit must then revalidate inside its lock.
    const observedReconciliationTokens = new Map<string, number>();
    for (const pluginId of candidatePluginIds) {
      const token = this.pendingCommunityPluginReconciliationIds.get(pluginId);
      if (token !== undefined) {
        observedReconciliationTokens.set(pluginId, token);
      }
    }
    const localBundleFacts = await this.observeCommunityPluginLocalBundleFacts(
      [...candidatePluginIds],
    );
    const planned = planCommunityPluginLocalReconciliation({
      participation,
      localBundleFacts,
      operationId: (pluginId) =>
        `exit-${pluginId}-${Date.now()}-${
          ++this.communityPluginParticipationOperationSequence
        }`,
      autoParticipatePluginIds,
    });
    if (planned.commands.length === 0) return planned;
    const commandedPluginIds = new Set(
      planned.commands.flatMap((command) =>
        command.type === "set-scope-enabled" ? [] : [command.pluginId]
      ),
    );
    let commitSkipped = false;
    await this.commitCommunityPluginParticipationCommands(
      planned.commands,
      {
        allowedLockHolder: input.allowedLockHolder,
        expectedParticipation: participation,
        commitSyncPathSettingsTransition: true,
        // M4: 提交前在锁内复验「三文件」现状与对账令牌。观察期里重建的
        // bundle 不能被这次快照的 exit-requested/confirm-excluded 覆盖。
        validateBeforeCommit: async () => {
          let accepted = true;
          try {
            if (commandedPluginIds.size > 0) {
              const freshFacts = await this.observeCommunityPluginLocalBundleFacts(
                [...commandedPluginIds],
              );
              for (const pluginId of commandedPluginIds) {
                if (
                  (freshFacts.get(pluginId) ?? "absent")
                    !== (localBundleFacts.get(pluginId) ?? "absent")
                ) {
                  accepted = false;
                  break;
                }
              }
            }
            if (accepted) {
              for (const [pluginId, token] of observedReconciliationTokens) {
                if (
                  this.pendingCommunityPluginReconciliationIds.get(pluginId)
                    !== token
                ) {
                  accepted = false;
                  break;
                }
              }
            }
          } catch {
            accepted = false;
          }
          if (!accepted) commitSkipped = true;
          return accepted;
        },
        // F33 (2026-10-22): when a plugin's local bundle vanished while an
        // intent-only code-upload record still blocks recovery, the
        // participation exit is the only channel that can retire that record.
        // This reuses the same strict scope-exit evidence gate as the manual
        // exit (`inspectSelectedPluginCodeUploadRecoveriesForScopeExit`) and
        // performs zero file writes; anything that gate refuses keeps today's
        // fail-closed "recovery" behaviour.
        allowPluginCodeRecoveryScopeExit: true,
      },
    );
    if (commitSkipped) {
      this.diag?.log(
        "state",
        "community plugin local reconciliation skipped before commit; local facts or reconciliation token changed",
        {
          trigger: input.trigger,
          commands: planned.commands.length,
          mutations: 0,
        },
      );
      // 事件处理器通常已经排入新令牌；这里再排一次跟随刷新，保证同步内
      // 复验失败（没有队列事件）时也会按新事实重算。
      for (const pluginId of candidatePluginIds) {
        this.queueCommunityPluginLocalReconciliation(pluginId);
      }
      this.scheduleCommunityPluginLocalReconciliationFollowUp();
      return { followUpPluginIds: [] };
    }
    this.diag?.log(
      "state",
      "reconciled community plugin participation from current local bundles",
      {
        trigger: input.trigger,
        commands: planned.commands.length,
        followUps: planned.followUpPluginIds.length,
        autoParticipated: planned.autoParticipatedPluginIds.length,
        mutations: 0,
      },
    );
    if (
      planned.autoParticipatedPluginIds.length > 0
      && this.canScheduleLocalChangeAutoSync()
      && this.autoSyncDirtyHint.mark()
    ) {
      this.diag.log(
        "execute",
        "local community plugin install scheduled normal auto sync",
        {
          debounceMs: this.autoSyncChangeDelaySeconds * 1_000,
          plugins: planned.autoParticipatedPluginIds.length,
        },
      );
    }
    for (const pluginId of planned.followUpPluginIds) {
      this.queueCommunityPluginLocalReconciliation(pluginId);
    }
    if (planned.followUpPluginIds.length > 0) {
      this.scheduleCommunityPluginLocalReconciliationFollowUp();
    }
    return planned;
  }

  private async prepareCommunityPluginJoinsForSync(
    reviewedAuthorization?: Readonly<PlanReviewAuthorization>,
  ): Promise<{
    authorizations: CommunityPluginJoinAuthorization[];
  }> {
    const state = this.state;
    if (!state?.isV2StateActive) return { authorizations: [] };
    if (typeof state.getCommunityPluginParticipation !== "function") {
      return { authorizations: [] };
    }
    const currentReview = state.planReviewAuthorization;
    const isExecutingCurrentReviewedPlan = Boolean(
      state.planReviewActive
      && reviewedAuthorization
      && currentReview
      && reviewedAuthorization.revision === currentReview.revision
      && sameSyncScope(reviewedAuthorization.scope, currentReview.scope)
      && sameCanonicalPlanIdentityV2(
        reviewedAuthorization.canonicalIdentity,
        currentReview.canonicalIdentity,
      ),
    );
    if (
      state.hasV2StateLoadRecoveryBlock
      || state.hasV2RemoteScopeRecovery
      || state.hasMutationLedgerCorruption
      || state.hasMutationRecoveryQuarantineCorruption
      || state.mutationLedger.length > 0
      || (state.planReviewActive && !isExecutingCurrentReviewedPlan)
    ) return { authorizations: [] };
    const initial = await this.ensureCommunityPluginParticipationInitialized();
    if (!initial?.scopeEnabled) return { authorizations: [] };
    const pending = Object.values(initial.pluginsById).filter((entry) =>
      isExecutingCurrentReviewedPlan
        ? entry.phase === "restoring"
        : entry.phase === "join-requested"
          || entry.phase === "restoring"
          || (entry.phase === "blocked"
            && isCommunityPluginJoinBlockRecheckable(entry.blockedReason))
    );
    if (pending.length === 0) return { authorizations: [] };

    const retryEntries = pending.map((entry) => {
      if (entry.phase !== "blocked") return entry;
      const rebindTarget = communityPluginJoinBlockRequiresTargetRebind(
        entry.blockedReason,
      );
      return {
          pluginId: entry.pluginId,
          phase: "join-requested" as const,
          ...(entry.operationId ? { operationId: entry.operationId } : {}),
          ...(!rebindTarget && entry.targetCatalogRevision !== undefined
            ? { targetCatalogRevision: entry.targetCatalogRevision }
            : {}),
          ...(!rebindTarget && entry.targetBundleDigest
            ? { targetBundleDigest: entry.targetBundleDigest }
            : {}),
        };
    });

    const localBundleFacts = await this.observeCommunityPluginLocalBundleFacts(
      retryEntries.map((entry) => entry.pluginId),
    );

    let catalog = this.getCurrentRemoteCommunityPluginCatalog();
    const remoteRequired = retryEntries.some((entry) =>
      entry.phase === "restoring"
      || localBundleFacts.get(entry.pluginId) !== "complete"
    );
    const freshTargetRequired = pending.some((entry) =>
      entry.phase === "blocked"
      && communityPluginJoinBlockRequiresTargetRebind(entry.blockedReason)
      && localBundleFacts.get(entry.pluginId) === "absent"
    );
    if (
      remoteRequired
      && (freshTargetRequired || !catalog || catalog.stale)
    ) {
      try {
        catalog = await this.refreshCommunityPluginRemoteCatalog();
      } catch (error) {
        this.diag.warn(
          "state",
          "community plugin join catalog refresh failed closed",
          describeError(error),
        );
        catalog = null;
      }
    }

    const planned = planCommunityPluginJoins({
      entries: retryEntries,
      localBundleFacts,
      catalog,
      scope: state.remoteScope,
    });
    if (isExecutingCurrentReviewedPlan && planned.commands.length > 0) {
      this.diag.warn(
        "plan",
        "reviewed community plugin restore authorization changed before execution",
        {
          commands: planned.commands.length,
          mutations: 0,
        },
      );
      return { authorizations: [] };
    }
    await this.commitCommunityPluginParticipationCommands(
      planned.commands,
      {
        allowedLockHolder: "sync",
        expectedParticipation: initial,
        commitSyncPathSettingsTransition: true,
      },
    );
    return { authorizations: planned.authorizations };
  }

  async updateCommunityPluginFilesScope(enabled: boolean): Promise<void> {
    await this.ensureStateLoaded();
    const state = this.state;
    if (
      !state?.isV2StateActive
      || typeof state.getCommunityPluginParticipation !== "function"
    ) {
      await this.updateSyncPathSettings({
        syncCommunityPlugins: enabled,
      });
      return;
    }
    await this.commitCommunityPluginParticipationCommands([{
      type: "set-scope-enabled",
      enabled,
    }], {
      commitSyncPathSettingsTransition: true,
      allowPluginCodeRecoveryScopeExit: !enabled,
    });
  }

  async updateCommunityPluginFilesSelection(
    pluginId: string,
    enabled: boolean,
    options: Readonly<{ deferJoinSyncRound?: boolean }> = {},
  ): Promise<void> {
    await this.ensureStateLoaded();
    const current = await this.ensureCommunityPluginParticipationInitialized();
    if (!current) {
      throw new SyncPathSettingsUpdateError("recovery");
    }
    const phase = current.pluginsById[pluginId]?.phase;
    if (enabled && (
      phase === "join-requested"
      || phase === "restoring"
      || phase === "participating"
    )) return;
    if (!enabled && (
      phase === "excluded"
      || phase === "never-participated"
      || phase === "exit-requested"
      || phase === undefined
    )) return;
    if (!enabled) {
      await this.commitCommunityPluginParticipationCommands([{
        type: "confirm-excluded",
        pluginId,
      }], {
        expectedParticipation: current,
        commitSyncPathSettingsTransition: true,
        allowPluginCodeRecoveryScopeExit: true,
      });
      return;
    }
    const catalog = this.getCurrentRemoteCommunityPluginCatalog();
    const catalogEntry = !catalog?.stale
      ? catalog?.entries.find((entry) =>
          entry.pluginId === pluginId && entry.bundleState === "complete"
        )
      : undefined;
    await this.commitCommunityPluginParticipationCommand({
      type: "request-join",
      pluginId,
      operationId:
        `join-${Date.now()}-${
          ++this.communityPluginParticipationOperationSequence
        }`,
      ...(catalog && catalogEntry
        ? {
            targetCatalogRevision: catalog.revision,
            targetBundleDigest: catalogEntry.bundleDigest,
          }
        : {}),
    });
    await this.finishCommunityPluginJoinRequest(pluginId, options);
  }

  /**
   * Restricted-plugin "one confirmation" path (M3): enable the plugin's files
   * participation and commit the sync-path settings patch (including the data
   * policy computed by the manager) as one logical operation under the same
   * operation lock.
   *
   * The settings candidate is committed first as the prepared transition,
   * then the `request-join` batch as the final authority — the same ordering
   * as the existing participation+scope transaction. If the final
   * participation write fails, the settings transition is compensated back to
   * its previous value, so a failed/busy confirmation never leaves the files
   * switch on while the data policy stays off. Adoption/cleanup-marker cleanup
   * and the deferred sync trigger only run after both writes succeeded.
   */
  async enableCommunityPluginFilesWithSyncPathSettings(
    pluginId: string,
    syncPathSettingsPatch: Partial<SyncPathSettings>,
    options: Readonly<{
      deferJoinSyncRound?: boolean;
      allowedLockHolder?: string;
    }> = {},
  ): Promise<void> {
    await this.ensureStateLoaded();
    const current = await this.ensureCommunityPluginParticipationInitialized();
    if (!current) {
      throw new SyncPathSettingsUpdateError("recovery");
    }
    const phase = current.pluginsById[pluginId]?.phase;
    if (
      phase === "join-requested"
      || phase === "restoring"
      || phase === "participating"
    ) {
      // Participation is already enabled (e.g. a retry after a previous
      // settings-only failure): only the data policy is left to commit.
      await this.updateSyncPathSettings(
        syncPathSettingsPatch,
        undefined,
        options.allowedLockHolder
          ? { allowedLockHolder: options.allowedLockHolder }
          : {},
      );
      return;
    }
    const catalog = this.getCurrentRemoteCommunityPluginCatalog();
    const catalogEntry = !catalog?.stale
      ? catalog?.entries.find((entry) =>
          entry.pluginId === pluginId && entry.bundleState === "complete"
        )
      : undefined;
    await this.commitCommunityPluginParticipationCommands([{
      type: "request-join",
      pluginId,
      operationId:
        `join-${Date.now()}-${
          ++this.communityPluginParticipationOperationSequence
        }`,
      ...(catalog && catalogEntry
        ? {
            targetCatalogRevision: catalog.revision,
            targetBundleDigest: catalogEntry.bundleDigest,
          }
        : {}),
    }], {
      ...(options.allowedLockHolder
        ? { allowedLockHolder: options.allowedLockHolder }
        : {}),
      expectedParticipation: current,
      commitSyncPathSettingsTransition: true,
      syncPathSettingsPatch,
    });
    await this.finishCommunityPluginJoinRequest(pluginId, options);
  }

  /**
   * Post-commit tail shared by the plain join path and the restricted-plugin
   * one-confirm path: only a committed join revokes the local ignore / pending
   * adoption row and the cloud-cleanup marker, then follows the caller's
   * deferred-or-immediate sync timing.
   */
  private async finishCommunityPluginJoinRequest(
    pluginId: string,
    options: Readonly<{ deferJoinSyncRound?: boolean }> = {},
  ): Promise<void> {
    try {
      await this.clearCommunityPluginAdoptionFor(pluginId);
    } catch (error) {
      this.diag.warn(
        "state",
        "failed to clear community plugin adoption memory after an explicit join",
        describeError(error),
      );
    }
    this.clearCommunityPluginCloudCleanupMarker(pluginId);
    if (options.deferJoinSyncRound === true) {
      // Manager toggles stay decoupled from the sync engine (2026-09-09
      // 批量反馈): the join request is already persisted here, and the round
      // starts once the batch settles (manager close flush) or on the shared
      // dirty trigger — starting one round per toggle locked later toggles
      // out with the busy guard until the round finished.
      this.scheduleCommunityPluginJoinSync("manager-toggle");
      return;
    }
    this.startCommunityPluginJoinNow();
  }

  /**
   * User-facing join tail for one-shot explicit actions (adoption
   * 「下载并同步」): start one manual sync round right away so the download
   * begins immediately, instead of waiting for the next automatic round
   * (2026-09-09 用户反馈：点击后处理不立即开始，要等下次甚至重启后的同步).
   * Manager toggles no longer use this tail per toggle — they defer to the
   * dirty hint and the manager close flush (2026-09-09 批量反馈).
   * The manual path is unaffected by `autoSyncPaused` and the sync interval.
   * Falls back to the ordinary dirty-hint scheduling while the executor is
   * busy, the operation lock is held, or the very first sync has not settled
   * yet (join handling there belongs to the in-flight/startup flow).
   */
  private startCommunityPluginJoinNow(): void {
    if (
      this.opLock !== null
      || !this.syncExecutor
      || this.syncExecutor.isRunning
      || !this.hasCompletedSyncState()
    ) {
      this.scheduleCommunityPluginJoinSync();
      return;
    }
    void this.startManualSync().catch((error) => {
      this.diag?.warn(
        "state",
        "community plugin join immediate sync did not start",
        describeError(error),
      );
    });
  }

  /**
   * Manager-close tail (2026-09-09 批量反馈): one round covering every join
   * request batched while the manager was open. No-op without pending joins
   * so plain scope views never start empty rounds; the round itself follows
   * the same immediate-or-dirty-hint path as the adoption button.
   */
  flushPendingCommunityPluginJoinSync(): void {
    if (!this.hasPendingCommunityPluginJoin()) return;
    this.startCommunityPluginJoinNow();
  }

  /** Fast-cadence sample while the sidebar is open. The sampler resets when
   *  a new round's startedAt arrives, even if the view stayed closed across
   *  the boundary and never polled `isRunning=false`. */
  pollTransferRateTick(): void {
    const executor = this.syncExecutor;
    const running = executor?.isRunning ?? false;
    this.transferRateSampler.noteRunState(
      running ? this.progressStore.state.startedAt : 0,
    );
    if (!running || !executor) return;
    // 整包提供方（WebDAV）只在传输落地时报字节：逐 tick 差分会把整包算进
    // 结算后的那一秒（2026-11-29 真机「同步时没有速度」的根因反面）。改读
    // 累计口径＝本轮达标传输至今的字节 / 在飞并集墙钟。
    if (executor.providerReportsWholeBodyTransfers()) {
      this.transferRateSampler.sampleWholeBodyCumulative(
        executor.getWholeBodyTransferFacts(),
        Date.now(),
      );
      return;
    }
    const snapshot = executor.getActiveTransferMetrics();
    if (snapshot) this.transferRateSampler.sampleRunTick(snapshot, Date.now());
  }

  /** Passive connection-speed reading (EWMA over real transferred bytes —
   *  no probe requests). Session-local: null until one payload-sized sample
   *  has been measured (small-file sync stays hidden — 18 B per file measures
   *  request cost, not the link; 用户拍板 2026-10-27). The pre-2026-10-24
   *  reload seeding could never conjure a fresh reading anyway — the 10s
   *  freshness window excludes stale seeds. */
  getTransferRateReading(): TransferRateReading | null {
    return this.transferRateSampler.getReading();
  }

  /** 局域网会话的唯一读数出口（转发到 `LanRuntimeController`）。会话不在时
   *  返回 null，侧栏速度胶囊随即沿用原云读数规则（不另建显示面、不新增文案）。 */
  getLanTransferIndicator(): LanTransferIndicator | null {
    return this.lanController.getIndicator();
  }

  /**
   * Pending new-plugin rows for the sidebar. Only returned while the
   * community-plugin files scope is on; the persisted memory itself stays
   * untouched, so re-enabling restores the same proposals.
   */
  getCommunityPluginAdoptionRows(): CommunityPluginAdoptionRow[] {
    if (!this.syncCommunityPlugins) return [];
    const state = this.state;
    if (
      !state
      || typeof state.getCommunityPluginAdoptionMemory !== "function"
    ) {
      return [];
    }
    let memory: ReturnType<typeof state.getCommunityPluginAdoptionMemory>;
    try {
      memory = state.getCommunityPluginAdoptionMemory();
    } catch {
      return [];
    }
    return memory.pendingPluginIds.map((pluginId) => {
      const fact = this.communityPluginAdoptionPlatformFacts.get(pluginId);
      const name = fact?.name?.trim();
      return {
        pluginId,
        displayName: name && name.length > 0 ? name : pluginId,
        desktopOnly: fact?.isDesktopOnly === true,
      };
    });
  }

  /** Sidebar「跳过」：record the device-local ignore; the row retires. */
  async skipCommunityPluginAdoption(pluginId: string): Promise<void> {
    try {
      await this.persistCommunityPluginAdoptionCommand({
        type: "ignore",
        pluginId,
      });
    } catch (error) {
      // A failed memory write keeps the row visible; the next click retries.
      // Never turn a side-bar action into an unhandled rejection.
      this.diag.warn(
        "state",
        "failed to record the community plugin adoption ignore",
        describeError(error),
      );
    }
  }

  /**
   * Sidebar「下载并同步」：retire the pending row, then take the ordinary
   * explicit join path. Auto-enable without restart is slice 3.
   */
  async downloadCommunityPluginAdoption(pluginId: string): Promise<void> {
    try {
      await this.persistCommunityPluginAdoptionCommand({
        type: "remove-pending",
        pluginId,
      });
    } catch (error) {
      // Row retirement is best-effort: a failed write leaves the row visible
      // and the join below still runs; a successful join makes the next
      // round-end reconcile drop the row anyway.
      this.diag.warn(
        "state",
        "failed to retire the community plugin adoption row before download",
        describeError(error),
      );
    }
    try {
      // Queued behind an in-flight round instead of surfacing busy — the
      // sidebar click must never bounce (2026-09-09 卡手反馈).
      await this.runSettingsMutationWhenSyncIdle(() =>
        this.updateCommunityPluginFilesSelection(pluginId, true),
      );
    } catch (error) {
      const pathErrorCode =
        typeof SyncPathSettingsUpdateError === "function"
          && error instanceof SyncPathSettingsUpdateError
        ? error.code
        : null;
      const key = pathErrorCode === "busy"
        ? "notice.communityPlugins.downloadBusy"
        : pathErrorCode === "recovery"
          ? "notice.communityPlugins.downloadRecovery"
          : "notice.communityPlugins.downloadFailed";
      this.noticeCenter?.show({
        key: "side-action:adoption:download-failed",
        message: this.i18n.t(key),
        priority: NOTICE_PRIORITY.info,
      });
      this.diag.warn(
        "state",
        "community plugin download did not start",
        describeError(error),
      );
    }
  }

  private async persistCommunityPluginAdoptionCommand(
    command: Readonly<CommunityPluginAdoptionMemoryCommand>,
  ): Promise<void> {
    const state = this.state;
    if (
      !state
      || typeof state.getCommunityPluginAdoptionMemory !== "function"
      || typeof state.updateCommunityPluginAdoptionMemory !== "function"
    ) {
      return;
    }
    const memory = state.getCommunityPluginAdoptionMemory();
    const next = reduceCommunityPluginAdoptionMemory(
      memory,
      command,
      this.manifest.id,
    );
    if (JSON.stringify(next) !== JSON.stringify(memory)) {
      await state.updateCommunityPluginAdoptionMemory(next);
    }
  }

  /** Reversal memory: an explicit join re-opens the plugin — forget the
   *  ignore and drop any pending row for it. */
  private async clearCommunityPluginAdoptionFor(
    pluginId: string,
  ): Promise<void> {
    await this.persistCommunityPluginAdoptionCommand({
      type: "clear-ignore",
      pluginId,
    });
    await this.persistCommunityPluginAdoptionCommand({
      type: "remove-pending",
      pluginId,
    });
  }

  /** Explicit re-join revokes the hidden cloud-cleanup state: drop the
   *  marker so the row can never stay hidden after the user re-adopts the
   *  plugin on this device. */
  private clearCommunityPluginCloudCleanupMarker(pluginId: string): void {
    try {
      const markers = this.readCommunityPluginCloudCleanupMarkers();
      const remaining = markers.filter((marker) =>
        marker.pluginId !== pluginId
      );
      if (remaining.length !== markers.length) {
        this.writeCommunityPluginCloudCleanupMarkers(remaining);
      }
    } catch (error) {
      this.diag.warn(
        "state",
        "failed to clear the cloud cleanup marker after an explicit join",
        describeError(error),
      );
    }
  }

  private async commitCommunityPluginParticipationCommand(
    command: Readonly<DeviceCommunityPluginParticipationCommand>,
    options: Readonly<{
      allowedLockHolder?: string;
      expectedParticipation?: Readonly<DeviceCommunityPluginParticipationV1>;
    }> = {},
  ): Promise<void> {
    await this.commitCommunityPluginParticipationCommands([command], options);
  }

  private async commitCommunityPluginParticipationCommands(
    commands: readonly Readonly<DeviceCommunityPluginParticipationCommand>[],
    options: Readonly<{
      allowedLockHolder?: string;
      expectedParticipation?: Readonly<DeviceCommunityPluginParticipationV1>;
      commitSyncPathSettingsTransition?: boolean;
      allowPluginCodeRecoveryScopeExit?: boolean;
      /** Restricted-plugin one-confirm path: sync-path settings (including
       *  the data policy) to commit in the same logical operation as the
       *  participation transition. The settings transition is committed
       *  first, then the participation batch as the final authority; if that
       *  final write fails, the settings are compensated back to `previous`. */
      syncPathSettingsPatch?: Partial<SyncPathSettings>;
      /** Revalidate tokens/local facts inside the lock; false skips the commit. */
      validateBeforeCommit?: () => Promise<boolean>;
    }> = {},
  ): Promise<void> {
    if (commands.length === 0) return;
    await this.ensureStateLoaded();
    const state = this.state;
    if (!state || !await this.ensureCommunityPluginParticipationInitialized()) {
      throw new SyncPathSettingsUpdateError("recovery");
    }
    if (this.syncExecutor?.hasActivityInFlight) {
      throw new SyncPathSettingsUpdateError("busy");
    }
    if (
      state.hasV2StateLoadRecoveryBlock
      || state.hasV2RemoteScopeRecovery
      || state.hasMutationLedgerCorruption
      || state.hasMutationRecoveryQuarantineCorruption
    ) {
      throw new SyncPathSettingsUpdateError("recovery");
    }
    let ownsLock = false;
    if (this.opLock === null) {
      this.acquireOpLock("community-plugin-participation");
      ownsLock = true;
    } else if (this.opLock !== options.allowedLockHolder) {
      throw new SyncPathSettingsUpdateError("busy");
    }
    try {
      await this.runCommunityPluginParticipationCommit({
        commands,
        state,
        options,
      });
    } catch (error) {
      const durableParticipation =
        state.getCommunityPluginParticipation();
      if (durableParticipation) {
        this.applyCommunityPluginParticipationProjection(
          durableParticipation,
        );
        this.advanceCommunityPluginInventoryRevision();
        this.updateStatusBar();
        this.syncView?.render();
        this.settingsTab?.refreshSyncState();
      }
      throw error;
    } finally {
      if (ownsLock) this.releaseOpLock();
    }
  }

  private async runCommunityPluginParticipationCommit(args: {
    commands: readonly Readonly<DeviceCommunityPluginParticipationCommand>[];
    state: StateManager;
    options: Readonly<{
      expectedParticipation?: Readonly<DeviceCommunityPluginParticipationV1>;
      commitSyncPathSettingsTransition?: boolean;
      allowPluginCodeRecoveryScopeExit?: boolean;
      syncPathSettingsPatch?: Partial<SyncPathSettings>;
      validateBeforeCommit?: () => Promise<boolean>;
    }>;
  }): Promise<void> {
    const { commands, state, options } = args;
    if (
      options.expectedParticipation
      && JSON.stringify(state.getCommunityPluginParticipation())
        !== JSON.stringify(options.expectedParticipation)
    ) {
      throw new SyncPathSettingsUpdateError("busy");
    }
    if (
      options.validateBeforeCommit
      && !await options.validateBeforeCommit()
    ) {
      // M4: the observation that produced these commands was invalidated
      // before the durable write (files recreated, a newer reconciliation
      // token landed, or the lock waited). Skip the whole commit; callers
      // re-queue so the next pass plans from fresh facts.
      return;
    }
    const previousParticipation = state.getCommunityPluginParticipation();
    if (!previousParticipation) {
      throw new Error("Community-plugin participation commit disappeared");
    }
    let targetParticipation = previousParticipation;
    for (const command of commands) {
      targetParticipation = reduceDeviceCommunityPluginParticipation(
        targetParticipation,
        command,
        this.manifest.id,
      );
    }
    const isPluginExcludedByTarget = (pluginId: string): boolean =>
      !targetParticipation.scopeEnabled
      || !isDeviceCommunityPluginEnabled(
        targetParticipation,
        pluginId,
      );
    const recoveryScopeExitRecords = (state.mutationLedger?.length ?? 0) > 0
      && options.allowPluginCodeRecoveryScopeExit === true
      && this.syncExecutor
        ? this.syncExecutor
            .inspectSelectedPluginCodeUploadRecoveriesForScopeExit(
              isPluginExcludedByTarget,
            )
        : (state.mutationLedger?.length ?? 0) === 0 ? [] : null;
    if (!recoveryScopeExitRecords) {
      throw new SyncPathSettingsUpdateError("recovery");
    }
    if (recoveryScopeExitRecords.length > 0) {
      await state.updateCommunityPluginParticipationBatch(commands);
      const committed = state.getCommunityPluginParticipation();
      if (
        !committed
        || JSON.stringify(committed) !== JSON.stringify(targetParticipation)
      ) {
        throw new Error("Community-plugin scope exit commit disappeared");
      }
      this.applyCommunityPluginParticipationProjection(committed);
      if (!await this.resumeExcludedCommunityPluginCodeRecoveryScopeExit(
        committed,
      )) {
        throw new SyncPathSettingsUpdateError("recovery");
      }
      await this.retireExcludedCommunityPluginPendingState(committed, true);
      this.advanceCommunityPluginInventoryRevision();
      this.updateStatusBar();
      this.syncView?.render();
      this.settingsTab?.refreshSyncState();
      return;
    }
    if (
      options.syncPathSettingsPatch !== undefined
      && options.commitSyncPathSettingsTransition !== true
    ) {
      throw new Error(
        "Community-plugin settings patch requires a sync-path settings transition",
      );
    }
    const previousSyncPathSettings =
      options.commitSyncPathSettingsTransition
        ? this.captureSyncPathSettings()
        : null;
    let candidateSyncPathSettings: SyncPathSettings | null = null;
    if (previousSyncPathSettings) {
      if (options.syncPathSettingsPatch !== undefined) {
        // M3: build the settings candidate against the post-transition
        // projection so a restricted-plugin "files + data" confirmation lands
        // both sides of the projection in one commit.
        // `buildSyncPathSettingsCandidate` reads the live participation
        // projection for the files/scope overrides.
        this.applyCommunityPluginParticipationProjection(targetParticipation);
        try {
          candidateSyncPathSettings = this.buildSyncPathSettingsCandidate(
            previousSyncPathSettings,
            options.syncPathSettingsPatch,
          );
        } finally {
          this.applyCommunityPluginParticipationProjection(
            previousParticipation,
          );
        }
      } else {
        this.applyCommunityPluginParticipationProjection(targetParticipation);
        candidateSyncPathSettings = this.captureSyncPathSettings();
        this.applyCommunityPluginParticipationProjection(previousParticipation);
      }
    }
    const requiresSyncPathSettingsCommit = Boolean(
      previousSyncPathSettings
      && candidateSyncPathSettings
      && syncPathSettingsFingerprint(previousSyncPathSettings)
        !== syncPathSettingsFingerprint(candidateSyncPathSettings),
    );
    const participationStateChanged =
      JSON.stringify(previousParticipation)
        !== JSON.stringify(targetParticipation);
    if (
      previousSyncPathSettings
      && candidateSyncPathSettings
      && options.syncPathSettingsPatch !== undefined
    ) {
      // The one-confirm contract is "files + data together": refuse to start
      // the participation write unless the merged candidate really enables
      // the joining plugin's data policy (e.g. the manager's inventory no
      // longer contains the plugin, so the computed patch became a no-op).
      const joinedPluginIds = commands.flatMap((command) =>
        command.type === "request-join" ? [command.pluginId] : []
      );
      const candidateDataPolicy =
        candidateSyncPathSettings.communityPluginSyncPolicy.data;
      if (
        joinedPluginIds.length > 0
        && (
          !candidateSyncPathSettings.syncPluginData
          || joinedPluginIds.some((pluginId) =>
            !isPluginSelected(candidateDataPolicy, pluginId)
          )
        )
      ) {
        throw new Error(
          "Restricted community plugin data policy was not enabled",
        );
      }
    }
    // M3: the old one-confirm flow retired pending state in the participation
    // commit before the second (settings) write. Keep that order in the
    // combined commit: all fallible preparation runs before the settings
    // transition, and the participation batch stays the final authority.
    let retiredExcludedPendingState = false;
    if (options.syncPathSettingsPatch !== undefined) {
      await this.retireExcludedCommunityPluginPendingState(
        targetParticipation,
        participationStateChanged,
      );
      retiredExcludedPendingState = true;
    }
    let syncPathSettingsCommitted = false;
    if (
      requiresSyncPathSettingsCommit
      && previousSyncPathSettings
      && candidateSyncPathSettings
    ) {
      await this.commitSyncPathSettingsCandidate(
        previousSyncPathSettings,
        candidateSyncPathSettings,
      );
      syncPathSettingsCommitted = true;
    } else if (!retiredExcludedPendingState) {
      await this.retireExcludedCommunityPluginPendingState(
        targetParticipation,
        participationStateChanged,
      );
    }
    let participationCommitted = false;
    try {
      await state.updateCommunityPluginParticipationBatch(commands);
      const committed = state.getCommunityPluginParticipation();
      if (!committed) {
        throw new Error("Community-plugin participation commit disappeared");
      }
      participationCommitted = JSON.stringify(committed)
        === JSON.stringify(targetParticipation);
      if (!participationCommitted) {
        throw new Error(
          "Community-plugin participation commit did not match the planned transition",
        );
      }
      this.applyCommunityPluginParticipationProjection(committed);
      if (
        requiresSyncPathSettingsCommit
        && options.syncPathSettingsPatch !== undefined
      ) {
        // The settings commit refreshed the surfaces before the participation
        // projection was applied; refresh once more so every surface sees the
        // combined files+data state.
        this.advanceCommunityPluginInventoryRevision();
        this.updateStatusBar();
        this.syncView?.render();
        this.settingsTab?.refreshSyncState();
      }
    } catch (error) {
      // Only the restricted-plugin one-confirm patch compensates its settings
      // transition; the existing scope-transition callers keep the topic's
      // contract (old participation stays authoritative, no cross-store
      // rollback).
      if (
        !participationCommitted
        && syncPathSettingsCommitted
        && options.syncPathSettingsPatch !== undefined
        && previousSyncPathSettings
        && candidateSyncPathSettings
      ) {
        // M3: the settings transition was committed, but the final
        // participation write failed. Compensate the settings back to their
        // previous value so the restricted plugin is not left with a data
        // policy it never joined. This is compensation, not a cross-store
        // transaction: the old participation stays authoritative and the
        // original error is always rethrown (the outer commit catch
        // re-projects the durable participation and refreshes the UI).
        try {
          await this.commitSyncPathSettingsCandidate(
            candidateSyncPathSettings,
            previousSyncPathSettings,
          );
        } catch (compensationError) {
          this.diag?.warn(
            "state",
            "community plugin participation commit failed and its sync path settings compensation also failed",
            {
              originalError: describeError(error),
              compensationError: describeError(compensationError),
            },
          );
        }
      }
      throw error;
    }
    if (!requiresSyncPathSettingsCommit) {
      this.advanceCommunityPluginInventoryRevision();
      this.updateStatusBar();
      this.syncView?.render();
      this.settingsTab?.refreshSyncState();
    }
  }

  private applyCommunityPluginParticipationProjection(
    participation: Readonly<DeviceCommunityPluginParticipationV1>,
  ): void {
    this.communityPluginParticipation = structuredClone(participation);
    this.syncCommunityPlugins = participation.scopeEnabled;
    const participatingPluginIds = Object.values(
      participation.pluginsById,
    ).filter((entry) => entry.phase === "participating")
      .map((entry) => entry.pluginId)
      .sort((left, right) => left.localeCompare(right));
    const restoringPluginIds = Object.values(
      participation.pluginsById,
    ).filter((entry) => entry.phase === "restoring")
      .map((entry) => entry.pluginId)
      .sort((left, right) => left.localeCompare(right));
    this.communityPluginSyncPolicy = {
      ...cloneCommunityPluginSyncPolicy(this.communityPluginSyncPolicy),
      files: {
        mode: "selected",
        pluginIds: [...participatingPluginIds, ...restoringPluginIds].sort(
          (left, right) => left.localeCompare(right),
        ),
      },
    };
    if (!this.syncCommunityPlugins) this.syncPluginData = false;
    this.applySyncPathSettings();
    this.syncExecutor?.setCommunityPluginSyncPolicy(
      this.getEffectiveCommunityPluginSyncPolicy(),
    );
  }

  async getCommunityPluginInventory(): Promise<CommunityPluginInventoryItem[]> {
    await this.ensureStateLoaded();
    await this.ensureCommunityPluginParticipationInitialized();
    await this.scheduleCommunityPluginLocalReconciliation("settings-open");
    const inventory = await this.buildCommunityPluginInventoryFromLoadedState();
    return withCommunityPluginDisplayFacts({
      items: inventory,
      catalog: this.getCurrentRemoteCommunityPluginCatalog(),
      participation: this.communityPluginParticipation,
      // "Both sides empty" is only a fact when the remote evidence is fresh; a
      // stale or missing catalog leaves the cloud side unknown (issue #38).
      remoteInventoryTrusted:
        this.hasTrustedCommunityPluginRemoteInventoryLoaded("files"),
    });
  }

  private async buildCommunityPluginInventoryFromLoadedState():
    Promise<CommunityPluginInventoryItem[]> {
    const remoteDataInventoryTrusted =
      this.hasTrustedCommunityPluginRemoteInventoryLoaded("data");
    const remoteScope = this.state?.remoteScope;
    const catalog = this.getCurrentRemoteCommunityPluginCatalog();
    const catalogPluginIds = catalog?.entries.map((entry) => entry.pluginId)
      ?? [];
    const catalogRemoteEntries = catalog
      ? remoteCommunityPluginCatalogEntries(catalog)
      : [];
    const legacyRemoteDataEntries = remoteDataInventoryTrusted
      ? (this.state?.remoteSnapshot ?? []).filter((entry) =>
          classifyCommunityPluginManagedPath(
            entry.path,
            getConfigDir(this.app.vault),
            this.manifest.id,
          )?.kind === "data"
        )
      : [];
    const configDir = getConfigDir(this.app.vault);
    const historicalManagedPlugins = (this.state?.baseSnapshot ?? []).flatMap(
      (entry) => {
        const managed = classifyCommunityPluginManagedPath(
          entry.path,
          configDir,
          this.manifest.id,
        );
        return managed && managed.kind !== "enablement"
          ? [managed]
          : [];
      },
    );
    const historicalPluginIds = historicalManagedPlugins.map(
      (managed) => managed.pluginId,
    );
    const historicalCodePluginIds = historicalManagedPlugins
      .filter((managed) => managed.kind === "files")
      .map((managed) => managed.pluginId);
    const historicalDataPluginIds = historicalManagedPlugins
      .filter((managed) => managed.kind === "data")
      .map((managed) => managed.pluginId);
    const participationPluginIds = Object.keys(
      this.communityPluginParticipation?.pluginsById ?? {},
    );
    const participationExcludedPluginIds = Object.values(
      this.communityPluginParticipation?.pluginsById ?? {},
    ).filter((entry) =>
      entry.phase === "excluded"
      || entry.phase === "never-participated"
      || entry.phase === "exit-requested"
    ).map((entry) => entry.pluginId);
    return buildCommunityPluginInventory(
      this.app.vault.adapter,
      configDir,
      this.manifest.id,
      [
        ...this.communityPluginSyncPolicy.files.pluginIds,
        ...this.communityPluginSyncPolicy.data.pluginIds,
        ...(this.communityPluginSyncPolicy.data.ignoredPluginIds ?? []),
        ...(this.communityPluginSyncPolicy.data.restoringPluginIds ?? []),
        ...participationPluginIds,
        ...catalogPluginIds,
        ...historicalPluginIds,
      ],
      [...catalogRemoteEntries, ...legacyRemoteDataEntries],
      participationExcludedPluginIds,
      this.syncExecutor?.getMobileDesktopOnlyCommunityPluginIds() ?? [],
      historicalDataPluginIds,
      catalog && remoteScope && this.state
        ? {
            scope: remoteScope,
            observations:
              this.state.getCommunityPluginManifestObservations(),
          }
        : null,
      [...historicalCodePluginIds, ...catalogPluginIds],
    );
  }

  async refreshCommunityPluginRemoteCatalog():
    Promise<RemoteCommunityPluginCatalogV1 | null> {
    await this.ensureStateLoaded();
    if (this.remoteCommunityPluginCatalogRefreshPromise) {
      return this.remoteCommunityPluginCatalogRefreshPromise;
    }
    if (
      this.isWebDavSyncActive()
      && !this.webdavRuntime?.peek()?.provider
    ) {
      // The WebDAV runtime is normally bootstrapped by a sync round. A
      // manager-open refresh or cloud cleanup after restart may run before
      // any round; bootstrap it here instead of silently returning no
      // catalog evidence (or falling back to the OneDrive client).
      await this.ensureWebDavSyncReady();
    }
    const state = this.state;
    const provider = this.activeCommunityPluginCatalogProvider();
    const scope = state?.remoteScope;
    if (!state?.isV2StateActive || !provider || !scope) return null;
    if (this.syncExecutor?.hasActivityInFlight) {
      return this.getCurrentRemoteCommunityPluginCatalog();
    }
    this.remoteCommunityPluginCatalogRefreshPromise = (async () => {
      const previous = this.getCurrentRemoteCommunityPluginCatalog();
      try {
        return await this.runDeltaFreshRemoteCommunityPluginCatalogRefresh({
          state,
          provider,
          useFullScan: this.isWebDavSyncActive(),
          scope,
          previous,
        });
      } catch (error) {
        const now = Date.now();
        if (
          now - this.communityPluginCatalogLastRefreshFailureAt
          > COMMUNITY_PLUGIN_CATALOG_REFRESH_FAILURE_WINDOW_MS
        ) {
          this.communityPluginCatalogRefreshConsecutiveFailures = 0;
        }
        this.communityPluginCatalogRefreshConsecutiveFailures++;
        this.communityPluginCatalogLastRefreshFailureAt = now;
        if (previous && sameSyncScope(previous.scope, state.remoteScope)) {
          if (shouldMarkCommunityPluginCatalogStale(
            previous,
            this.communityPluginCatalogRefreshConsecutiveFailures,
          )) {
            try {
              await state.setRemoteCommunityPluginCatalog(
                markRemoteCommunityPluginCatalogStale(previous, now),
              );
              this.advanceCommunityPluginInventoryRevision();
            } catch {
              // The previous complete cache remains in memory. A disposable
              // catalog failure must never become an empty-cloud assertion.
            }
          } else {
            this.diag?.warn(
              "state",
              `community plugin catalog refresh failed — keeping the last trusted catalog (${this.communityPluginCatalogRefreshConsecutiveFailures}/${COMMUNITY_PLUGIN_CATALOG_STALE_FAILURE_THRESHOLD})`,
              describeError(error),
            );
          }
        }
        throw error;
      }
    })().finally(() => {
      this.remoteCommunityPluginCatalogRefreshPromise = null;
    });
    return this.remoteCommunityPluginCatalogRefreshPromise;
  }

  /**
   * Manager-open display-facts probe: fill remote-only names through the
   * active cloud; sync rounds gain no work and failures fall back to ids.
   */
  async ensureCommunityPluginDisplayNames(): Promise<void> {
    await this.ensureStateLoaded();
    if (
      this.isWebDavSyncActive()
      && !this.webdavRuntime?.peek()?.provider
    ) {
      await this.ensureWebDavSyncReady();
    }
    const catalog = this.getCurrentRemoteCommunityPluginCatalog();
    if (!catalog || this.syncExecutor?.hasActivityInFlight) return;
    if (this.communityPluginDisplayNamesPromise) {
      return this.communityPluginDisplayNamesPromise;
    }
    const provider = this.isWebDavSyncActive()
      ? this.webdavRuntime?.peek()?.provider
      : this.onedrive;
    if (!provider) return;
    this.communityPluginDisplayNamesPromise = this
      .probeCommunityPluginDisplayFacts(catalog, null, provider)
      .finally(() => {
        this.communityPluginDisplayNamesPromise = null;
      });
    return this.communityPluginDisplayNamesPromise;
  }

  private activeCommunityPluginCatalogProvider(): Pick<
    SyncProviderV2,
    "downloadFile" | "fullScan" | "getDeltaByFolderId"
  > | null {
    if (this.isWebDavSyncActive()) {
      return this.webdavRuntime?.peek()?.provider ?? null;
    }
    return this.onedrive;
  }

  /** Bounded probe shared by the round-end and manager paths. */
  private async probeCommunityPluginDisplayFacts(
    catalog: Readonly<RemoteCommunityPluginCatalogV1>,
    previous: Readonly<RemoteCommunityPluginCatalogV1> | null,
    provider: Pick<SyncProviderV2, "downloadFile">,
  ): Promise<void> {
    const state = this.state;
    const scope = state?.remoteScope;
    if (!state || !scope) return;
    try {
      const result = await ensureCommunityPluginDisplayFacts({
        scope,
        configDir: getConfigDir(this.app.vault),
        catalog,
        previousCatalog: previous,
        storedObservations: state.getCommunityPluginManifestObservations(),
        fetchManifestText: async (_pluginId, member) =>
          new TextDecoder("utf-8", { fatal: true }).decode(
            await provider.downloadFile(
              this.app.vault.getName(),
              member.path,
              undefined,
              member.remoteId,
              member.size,
            ),
          ),
        persist: (observations) =>
          state.setCommunityPluginManifestObservations(observations),
        now: Date.now(),
      });
      if (result.probed > 0) this.advanceCommunityPluginInventoryRevision();
    } catch (error) {
      this.diag?.warn(
        "state",
        "community plugin display facts were not ensured; names may fall back to plugin ids",
        describeError(error),
      );
    }
  }

  private async runDeltaFreshRemoteCommunityPluginCatalogRefresh(args: {
    state: StateManager;
    provider: Pick<
      SyncProviderV2,
      "downloadFile" | "fullScan" | "getDeltaByFolderId"
    >;
    useFullScan: boolean;
    scope: NonNullable<StateManager["remoteScope"]>;
    previous: RemoteCommunityPluginCatalogV1 | null;
  }): Promise<RemoteCommunityPluginCatalogV1> {
    const {
      state,
      provider,
      useFullScan,
      scope,
      previous,
    } = args;
    // WebDAV has no recursive delta by root id; its full scan is the active
    // cloud's enumeration. OneDrive keeps the Graph folder-delta read.
    const items = useFullScan
      ? await provider.fullScan(this.app.vault.getName())
      : (await provider.getDeltaByFolderId(scope.filesRootId)).value;
    if (!sameSyncScope(state.remoteScope, scope)) {
      throw new Error("Remote plugin catalog scope changed during refresh");
    }
    const catalog = await buildRemoteCommunityPluginCatalog({
      scope,
      configDir: getConfigDir(this.app.vault),
      items,
      manifestObservations:
        state.getCommunityPluginManifestObservations(),
      observedAt: Date.now(),
      previous,
      ownPluginId: this.manifest.id,
    });
    await state.setRemoteCommunityPluginCatalog(catalog);
    this.communityPluginCatalogRefreshConsecutiveFailures = 0;
    this.communityPluginCatalogLastRefreshFailureAt = 0;
    // Fresh enumeration: every complete entry is current server truth,
    // so all of them count as reappearance evidence for the sweep.
    this.sweepCommunityPluginCloudCleanupMarkers(
      catalog.entries
        .filter((entry) => entry.bundleState === "complete")
        .map((entry) => entry.pluginId),
    );
    this.advanceCommunityPluginInventoryRevision();
    return catalog;
  }

  private getCurrentRemoteCommunityPluginCatalog():
    RemoteCommunityPluginCatalogV1 | null {
    const state = this.state;
    if (typeof state?.getRemoteCommunityPluginCatalog !== "function") {
      return null;
    }
    const catalog = state.getRemoteCommunityPluginCatalog();
    return catalog && sameSyncScope(catalog.scope, state?.remoteScope ?? null)
      ? catalog
      : null;
  }

  /**
   * Round-end catalog freshness (slice 2): after an ordinary settled round,
   * rebuild the remote community-plugin catalog from the round's committed
   * remote index — zero extra network requests — and then light-read display
   * facts for previously unseen bundles through the same bounded G6-1 probe
   * the manager-open refresh uses. Any failure silently keeps the last
   * trusted catalog and never changes the round outcome or scheduling.
   */
  private async syncRoundCommunityPluginCatalogUpdate(): Promise<void> {
    const state = this.state;
    const scope = state?.remoteScope;
    if (!state?.isV2StateActive || !scope) return;
    if (!this.syncCommunityPlugins) return;
    if (this.syncExecutor?.hasActivityInFlight) return;
    const committedIndex = state.getCommittedRemoteIndex();
    if (
      !committedIndex
      || committedIndex.filesRootId !== scope.filesRootId
    ) {
      return;
    }
    const previous = this.getCurrentRemoteCommunityPluginCatalog();
    try {
      await this.runRoundCommunityPluginCatalogRefresh({
        state,
        scope,
        committedIndex,
        previous,
      });
    } catch (error) {
      this.diag?.warn(
        "state",
        "round-end community plugin catalog update failed — keeping the last trusted catalog",
        describeError(error),
      );
    }
  }

  private async runRoundCommunityPluginCatalogRefresh(args: {
    state: StateManager;
    scope: NonNullable<StateManager["remoteScope"]>;
    committedIndex: NonNullable<
      ReturnType<StateManager["getCommittedRemoteIndex"]>
    >;
    previous: RemoteCommunityPluginCatalogV1 | null;
  }): Promise<void> {
    const {
      state,
      scope,
      committedIndex,
      previous,
    } = args;
    const next = await buildRemoteCommunityPluginCatalogFromIndex({
      scope,
      configDir: getConfigDir(this.app.vault),
      index: committedIndex,
      manifestObservations: state.getCommunityPluginManifestObservations(),
      observedAt: Date.now(),
      previous,
      ownPluginId: this.manifest.id,
    });
    // The committed index only covers anchored folders (joined plugins).
    // Never overwrite the delta-fresh catalog with that narrower view:
    // keep the superset so unanchored cloud bundles stay visible and rows
    // do not flicker away between manager refreshes.
    const catalog = await mergeRemoteCommunityPluginCatalogKeepingSuperset(
      previous,
      next,
    );
    await state.setRemoteCommunityPluginCatalog(catalog);
    const provider = this.activeCommunityPluginCatalogProvider();
    if (provider) {
      await this.probeCommunityPluginDisplayFacts(catalog, previous, provider);
    }
    this.communityPluginCatalogRefreshConsecutiveFailures = 0;
    this.communityPluginCatalogLastRefreshFailureAt = 0;
    // Sweep against the freshly built index evidence only, and only when
    // that evidence postdates the cleanup: the committed index learns
    // about this device's own cloud deletion one delta later, and a
    // pre-cleanup bundle still listed there is NOT a reappearance
    // (2026-09-15: sweeping the merged catalog dropped markers on stale
    // "complete" bundles; 2026-09-16: the index evidence itself needs the
    // freshness rule — no reflow while the deletion decision is syncing).
    // Resurrection for unanchored bundles stays on the manager-open
    // delta-fresh refresh above.
    this.sweepCommunityPluginCloudCleanupMarkers(
      planCommunityPluginCloudCleanupIndexReappearanceV1({
        entries: next.entries,
        markers: this.readCommunityPluginCloudCleanupMarkers(),
      }),
    );
    // Sidebar adoption memory (slice 2): reconcile this device's pending
    // new-plugin rows with the round's fresh facts. Ignored plugins stay
    // suppressed; rows whose plugin joined, vanished, or turned partial
    // disappear without tombstones. Failures degrade silently — the next
    // settled round reconciles again.
    try {
      await this.runRoundCommunityPluginAdoptionReconcile({
        state,
        scope,
        catalog,
      });
    } catch (error) {
      this.diag?.warn(
        "state",
        "round-end community plugin adoption reconcile failed — pending rows stay unchanged",
        describeError(error),
      );
    }
  }

  private async runRoundCommunityPluginAdoptionReconcile(args: {
    state: StateManager;
    scope: NonNullable<StateManager["remoteScope"]>;
    catalog: RemoteCommunityPluginCatalogV1;
  }): Promise<void> {
    const { state, scope, catalog } = args;
    const participation = this.communityPluginParticipation;
    if (
      participation
      && typeof state.getCommunityPluginAdoptionMemory === "function"
      && typeof state.updateCommunityPluginAdoptionMemory === "function"
    ) {
      const memoryStore = state.getCommunityPluginAdoptionMemory();
      const manifestObservations =
        state.getCommunityPluginManifestObservations();
      const platformFacts = await resolveCommunityPluginPlatformFacts(
        scope,
        catalog,
        manifestObservations,
        this.manifest.id,
      );
      this.communityPluginAdoptionPlatformFacts = platformFacts;
      // The adoption row promises "not yet downloaded on this device":
      // a complete local bundle (installed, sync toggle off) fails that
      // premise and rejoins via the manager toggle instead. Facts
      // unavailable -> keep the pre-gate phase-only behavior.
      let localBundleFacts:
        | ReadonlyMap<string, CommunityPluginLocalBundleFact>
        | undefined;
      try {
        localBundleFacts = await this
          .observeCommunityPluginLocalBundleFacts(
            catalog.entries
              .filter((entry) => entry.bundleState === "complete")
              .map((entry) => entry.pluginId),
          );
      } catch (error) {
        this.diag?.warn(
          "state",
          "round-end community plugin local bundle facts were not observed; adoption rows keep phase-only gating",
          describeError(error),
        );
      }
      const candidates = await deriveCommunityPluginAdoptionCandidates({
        scope,
        catalog,
        participation,
        memory: memoryStore,
        manifestObservations,
        platformFacts,
        localBundleFacts,
        cleanupMarkerPluginIds:
          this.readCommunityPluginCloudCleanupMarkers().map((marker) =>
            marker.pluginId
          ),
        isMobile: this.platformFacts.isMobileApp,
        ownPluginId: this.manifest.id,
      });
      const next = reduceCommunityPluginAdoptionMemory(
        memoryStore,
        { type: "reconcile-pending", pluginIds: candidates },
        this.manifest.id,
      );
      if (JSON.stringify(next) !== JSON.stringify(memoryStore)) {
        await state.updateCommunityPluginAdoptionMemory(next);
        this.updateStatusBar();
        this.syncView?.render();
      }
    }
  }

  onCommunityPluginInventoryRevision(
    listener: (revision: number) => void,
  ): () => void {
    this.communityPluginInventoryRevisionListeners.add(listener);
    return () => {
      this.communityPluginInventoryRevisionListeners.delete(listener);
    };
  }

  /** 社区插件库存 revision；只读，供范围行缓存按既有递增失效。 */
  getCommunityPluginInventoryRevision(): number { return this.communityPluginInventoryRevision; }

  private advanceCommunityPluginInventoryRevision(): void {
    this.communityPluginInventoryRevision += 1;
    for (const listener of this.communityPluginInventoryRevisionListeners) {
      try {
        listener(this.communityPluginInventoryRevision);
      } catch (error) {
        this.diag.warn(
          "lifecycle",
          "community plugin inventory revision listener failed",
          describeError(error),
        );
      }
    }
  }

  private scheduleCommunityPluginInventoryRevisionForPaths(
    kind: "create" | "modify" | "delete" | "rename",
    ...entries: Array<{ path: string; isFolder: boolean }>
  ): void {
    if (!entries.some((entry) =>
      this.isCommunityPluginInventoryPath(entry.path, kind, entry.isFolder)
    )) {
      return;
    }
    if (this.communityPluginInventoryRefreshTimer !== null) return;
    this.communityPluginInventoryRefreshTimer = compatSetTimeout(() => {
      this.communityPluginInventoryRefreshTimer = null;
      this.advanceCommunityPluginInventoryRevision();
    }, 100);
  }

  private isCommunityPluginInventoryPath(
    path: string,
    kind: "create" | "modify" | "delete" | "rename",
    isFolder: boolean,
  ): boolean {
    const configDir = getConfigDir(this.app.vault).replace(/\/+$/, "");
    const pluginsRoot = `${configDir}/plugins`;
    if (path === pluginsRoot) return isFolder && kind !== "modify";
    const prefix = `${pluginsRoot}/`;
    if (!path.startsWith(prefix)) return false;
    const parts = path.slice(prefix.length).split("/");
    const pluginId = normalizePluginIds([parts[0]], this.manifest.id)[0];
    if (!pluginId || pluginId !== parts[0]) return false;
    if (parts.length === 1) return isFolder && kind !== "modify";
    if (isFolder || parts.length !== 2) return false;
    const fileName = parts[1];
    if (!["main.js", "manifest.json", "styles.css", "data.json"].includes(
      fileName,
    )) return false;
    return kind !== "modify" || fileName === "manifest.json";
  }

  async hasTrustedCommunityPluginRemoteInventory(
    column: "files" | "data" = "files",
  ): Promise<boolean> {
    await this.ensureStateLoaded();
    return this.hasTrustedCommunityPluginRemoteInventoryLoaded(column);
  }

  private hasTrustedCommunityPluginRemoteInventoryLoaded(
    column: "files" | "data",
  ): boolean {
    const catalog = this.getCurrentRemoteCommunityPluginCatalog();
    if (column === "files") return Boolean(catalog && !catalog.stale);
    return this.state?.remoteScope != null
      && this.state.hasCompleteRemoteFolderIndex;
  }

  /** Apply diagnostic logging setting. Public so settings-tab can call it. */
  applyDiagnosticSetting(): void {
    if (this.diagLogEnabled) {
      this.diag.enableAll();
    } else {
      this.diag.clear();
    }
  }

  /** Apply the notification popups level to the notice center. Public so
   *  settings-tab can call it; also applied after loadSyncSettings. */
  applyNotificationPopups(): void {
    this.noticeCenter.setNotificationPopups(this.notificationPopups);
  }

  /** Generate the report and return its file name, or undefined when the
   *  generation failed (already noticed). `resetSnapshot` marks the
   *  reset-flow capture: that report is the raw pre-reset evidence and must
   *  not embed the previous reset's history inside itself. */
  async generateDiagnosticReport(
    resetSnapshot = false,
  ): Promise<string | undefined> {
    try {
      return await this.buildDiagnosticReportFile(resetSnapshot);
    } catch (error) {
      this.diag.error(
        "state",
        "diagnostic report failed",
        describeError(error),
      );
      this.noticeCenter.show({
        key: "diagnostic-report-save-failed",
        message: this.i18n.t("notice.diagnosticReportSaveFailed"),
        priority: NOTICE_PRIORITY.action,
      });
      return undefined;
    }
  }

  /** Build and write the report file. The success notice fires only after the
   *  write lands; any failure throws so the caller reports it once. */
  private async buildDiagnosticReportFile(resetSnapshot = false): Promise<string> {
    const now = new Date();
    const reportI18n = new I18n("zh-cn");
    const formatActionLabel = (type?: SyncActionType): string =>
      type
        ? reportI18n.t(resolveSyncActionPresentation(type).labelKey)
        : "—";
    const pad = (n: number) => String(n).padStart(2, "0");
    const tsFile = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const fileName = `EasySync 诊断报告 ${tsFile}.md`;

    const fmt = (ts: number) => {
      if (!ts) return "—";
      const d = new Date(ts);
      return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    };
    const fmtShort = (ts: number) => {
      if (!ts) return "—";
      const d = new Date(ts);
      return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    };
    const fmtFull = (ts: number) => {
      if (!ts) return "—";
      const d = new Date(ts);
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    };

    try {
      await this.ensureStateLoaded();
    } catch (error) {
      // A load failure is itself reportable. Keep generating the report from
      // the StateManager's fail-closed evidence instead of hiding the export.
      this.diag.warn(
        "state",
        "diagnostic report state load failed",
        describeError(error),
      );
    }
    const auth = this.auth?.authState;
    const reportState = this.state;
    // D3: freeze every round fact the report renders (state getters, history,
    // pending rows, progress verification) before the first await below; the
    // sections read only this snapshot, never live StateManager/progress getters.
    const reportFacts = freezeDiagnosticReportFacts(reportState, this.progressStore.state.recoveryVerification);
    // Reset lineage for this report: suppressed in the reset-flow snapshot so
    // that file stays the raw "before" evidence (no nested prior-reset data).
    const resetFacts = resetSnapshot ? null : this.lastResetFacts;
    const reportScope = reportState?.remoteScope;
    const v2StorageAuthority =
      reportState?.activeV2StorageAuthorityEvidence ?? null;
    const v2StateLoadBlock = reportState?.v2StateLoadRecoveryBlock;
    const v2RemoteScopeRecovery = reportState?.activeV2RemoteScopeRecovery;
    const mutationRecoveryDisplay = this.getMutationRecoveryDisplayState();
    const mutationRecoveryScheduler =
      this.mutationRecoveryScheduler.snapshot;
    const [
      accountFingerprint,
      driveFingerprint,
      vaultFingerprint,
      filesRootFingerprint,
      v2DatabaseFingerprint,
    ] = await Promise.all([
      fingerprintOpaqueValue(reportScope?.accountId || reportState?.boundAccountId),
      fingerprintOpaqueValue(reportScope?.driveId),
      fingerprintOpaqueValue(reportScope?.vaultFolderId),
      fingerprintOpaqueValue(reportScope?.filesRootId),
      fingerprintOpaqueValue(v2StorageAuthority?.databaseId ?? undefined),
    ]);
    let communityPluginInventory: CommunityPluginInventoryItem[] = [];
    let communityPluginRemoteInventoryTrusted =
      this.hasTrustedCommunityPluginRemoteInventoryLoaded("files");
    try {
      communityPluginInventory = await this.getCommunityPluginInventory();
    } catch (error) {
      communityPluginRemoteInventoryTrusted = false;
      this.diag.warn(
        "state",
        "diagnostic report could not read community plugin inventory",
        describeError(error),
      );
    }
    const communityPluginSummary = await summarizeCommunityPluginSync({
      policy: this.getEffectiveCommunityPluginSyncPolicy(),
      inventory: communityPluginInventory,
      remoteInventoryTrusted: communityPluginRemoteInventoryTrusted,
    });
    const { pluginDir, storageLayoutVersion } = getEasySyncPaths(
      this.app.vault,
      this.manifest.id,
    );
    let buildFingerprint = "不可用";
    try {
      const mainPath = `${pluginDir}/main.js`;
      const [mainRaw, mainStat] = await Promise.all([
        this.app.vault.adapter.readBinary(mainPath),
        this.app.vault.adapter.stat(mainPath),
      ]);
      const mainHash = await sha256Hex(mainRaw);
      buildFingerprint = `sha256:${mainHash.slice(0, 16)} (${mainRaw.byteLength}B, mtime ${fmt(mainStat?.mtime ?? 0)})`;
    } catch {
      // A missing artifact must not prevent the report itself from being generated.
    }
    const lines: string[] = [];
    const platformLabel = this.platformFacts.isIosApp ? "iOS" : this.platformFacts.isAndroidApp ? "Android" : this.platformFacts.isMobileApp ? "Mobile" : "Desktop";
    const automaticActivity = this.syncExecutor?.isRunning
      ? "同步中"
      : this.opLock !== null
        ? `其他操作占用中（${reportI18n.t(this.opHolderNameKey(this.opLock))}）`
        : "空闲";

    const formatSize = (bytes?: number): string => {
      if (bytes === undefined || bytes === null) return "?";
      if (bytes < 1024) return `${bytes}B`;
      if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
      return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
    };
    // One log snapshot and one frozen state/history snapshot feed every
    // section: sections must not re-read live state, otherwise two rows of the
    // same report can disagree.
    const diagSnapshot = await this.diag.snapshot(500);

    const renderCtx: DiagnosticReportRenderContext = {
      lines,
      reportI18n,
      fmt,
      fmtShort,
      fmtFull,
      formatActionLabel,
      formatSize,
      now,
      auth,
      reportState: reportFacts.state,
      history: reportFacts.history,
      lastSyncTime: reportFacts.lastSyncTime,
      pendingIssues: reportFacts.pendingIssues,
      pendingConflicts: reportFacts.pendingConflicts,
      pendingRemoteDeletes: reportFacts.pendingRemoteDeletes,
      resetFacts,
      platformLabel,
      automaticActivity,
      buildFingerprint,
      communityPluginInventory,
      communityPluginSummary,
      mutationRecoveryDisplay,
      mutationRecoveryScheduler,
      storageLayoutVersion,
      v2RemoteScopeRecovery,
      v2StateLoadBlock,
      v2StorageAuthority,
      accountFingerprint,
      driveFingerprint,
      vaultFingerprint,
      filesRootFingerprint,
      v2DatabaseFingerprint,
      // `entries` keeps the historical 500-entry contract; `runSummaries` is
      // the pre-window bypass that lets the report show more than one round.
      diagAll: diagSnapshot.entries,
      runSummaries: diagSnapshot.runSummaries,
      remoteScopeRecoverySummary: reportFacts.remoteScopeRecoverySummary,
    };

    // 节序＝排查阅读顺序：现在卡在哪 → 身份与状态 → 环境与恢复 → 过程记录
    // → 性能读数 → 原始日志。新增一节时按这个顺序找位置，不往末尾追加。
    await this.renderDiagnosticHeaderSection(renderCtx);
    await this.renderDiagnosticPendingIssuesSection(renderCtx);
    this.renderDiagnosticEnvironmentSection(renderCtx);
    this.renderDiagnosticScopeRecoverySection(renderCtx);
    this.renderDiagnosticRecoverySection(renderCtx);
    this.renderDiagnosticSyncHistorySection(renderCtx);
    renderCtx.lines.push(...formatDiagnosticDeferredSection(renderCtx));
    this.renderDiagnosticFailedFileDetailsSection(renderCtx);
    this.renderDiagnosticConnectionSpeedSection(renderCtx);
    this.renderDiagnosticLanSection(renderCtx);
    this.renderDiagnosticRunSummarySection(renderCtx);
    await this.renderDiagnosticAnomaliesSection(renderCtx);

    await this.app.vault.adapter.write(fileName, lines.join("\n"));
    this.noticeCenter.show({
      key: "diagnostic-report-created",
      message: this.i18n.t("notice.diagnosticReportGenerated", { fileName }),
      priority: NOTICE_PRIORITY.action,
    });
    return fileName;
  }

  /**
   * 片④ 单向模式的本机独有条目（侧栏「需要处理」区）。侧栏与桌面状态栏都读
   * 这一份记录族（单一真源）；双向模式不出现这类条目。
   */
  getLocalOnlyRows(): LocalOnlyEntryRowV1[] {
    if (this.syncDirection !== "one-way") return [];
    const state = this.state;
    if (!state) return [];
    const memory = state.localOnlyIgnoreMemory;
    return projectLocalOnlyEntryRowsV1({
      copies: state.localOnlyCopyEntries,
      created: state.localOnlyCreatedEntries,
    }).filter((entry) => !isLocalOnlyPathIgnored(memory, entry.targetPath));
  }

  /**
   * 片⑤「留在本机，不再提醒」：记住这一条、刷新侧栏（行消失即反馈，不加
   * Notice——文案稿没有该键）。忽略只影响提醒：文件仍在原处、不会被自动上传，
   * 片② 记录也照常维护。
   */
  async ignoreLocalOnlyEntry(targetPath: string): Promise<void> {
    const state = this.state;
    if (!state || this.syncDirection !== "one-way") return;
    await state.ignoreLocalOnlyPath(targetPath);
    this.updateStatusBar();
    this.syncView?.render();
    this.settingsTab?.refreshSyncState();
  }

  /** 片④ 单向模式的本机独有条目数（桌面状态栏「需要注意」与侧栏同源）。 */
  getLocalOnlyEntryCount(): number {
    return this.getLocalOnlyRows().length;
  }

  /**
   * 片⑥ 开启门槛的两个数量。取一份本机扫描事实（只读、无网络）数"改过、
   * 还没上传"的文件——它们会在切换后一次性变成副本；待确认的云端删除数
   * 直接来自状态。扫描失败按 0 呈现，不阻断门槛（用户仍可切换）。
   */
  async getSyncModeGateCounts(): Promise<{
    edited: number;
    blockedDeletes: number;
  }> {
    const state = this.state;
    const scanner = this.scanner;
    if (!state || !scanner) return { edited: 0, blockedDeletes: 0 };
    let localEntries: readonly LocalFileEntry[] = [];
    try {
      const scan = await scanner.scanAll();
      localEntries = scan.entries;
    } catch (error) {
      this.diag.warn(
        "state",
        "sync-mode gate count fell back to zero: local scan failed",
        describeError(error),
      );
    }
    return {
      edited: countLocalOnlyEditedFacts({
        localEntries,
        baseEntries: state.baseSnapshot,
        remoteEntries: state.remoteSnapshot,
        configDir: getConfigDir(this.app.vault),
      }),
      blockedDeletes: state.pendingRemoteDeletes.length,
    };
  }

  /** 片⑥ 关闭告知的两个数量（本机独有条目总数／其中被"不再提醒"的）。 */
  getSyncModeDisableCounts(): { pendingUploads: number; dismissed: number } {
    const state = this.state;
    if (!state) return { pendingUploads: 0, dismissed: 0 };
    const facts = countLocalOnlyRowFacts({
      rows: projectLocalOnlyEntryRowsV1({
        copies: state.localOnlyCopyEntries,
        created: state.localOnlyCreatedEntries,
      }),
      memory: state.localOnlyIgnoreMemory,
    });
    return { pendingUploads: facts.total, dismissed: facts.dismissed };
  }

  /** 设置页动作在弹框前捕获的操作 epoch（与范围设置变更同形）。 */
  captureOperationEpoch(): number {
    return this.operationLifecycle.capture();
  }

  /**
   * 片⑥ 模式切换（一次可恢复的设置事务）。
   *
   * 前置门＝现役 `isSyncPathBusy()`（`opLock !== null || executor.hasActivityInFlight`，
   * 后者＝`running || hasSideActionsInFlight`）——它覆盖"同步进行中""side action
   * 在途"与"其它操作占用（重置／登出／范围设置等）"。忙碌时按现役 `rejectBusy`
   * 形状指名占用者并返回 false（不静默失败），由调用方把下拉拨回。
   *
   * 第二道前置门＝未结算 mutation（台账非空，以及损坏／隔离／V2 载入阻塞——同口径
   * 见 `hasUnsettledMutationRecovery` 的判定）。未结算的出站 intent 会在下一轮
   * `recoverMutationLedger` 里被结算／补完，那会在单向模式下产生一笔云端写入，
   * 与模式承诺冲突，故命中即拒绝且零写入。呈现复用现成文案
   * `notice.sideActionPendingWork`（语义正合：还有未完成的恢复处理），不新增键。
   *
   * 写入＝单键设置（原子）：失败回退字段并抛出（调用方复用
   * `notice.settingsSaveFailed`）；成功后推给执行器，并作废在审计划（方向改变会
   * 改变计划语义，照自动处理策略的现役处理）。`assertOperationCurrent` 用调用方
   * 给的 operation epoch（与范围设置变更同形）。
   *
   * **不动账本**：只写 `sync-direction`，基线／V2 权威与索引／远端协议对象一律
   * 不碰；关闭方向把本机独有条目按 per-class 作废退场（记录退场，文件与忽略
   * 记忆都保留）。
   */
  async updateSyncDirection(
    direction: SyncDirection,
    operationEpoch?: number,
  ): Promise<boolean> {
    const assertOperationCurrent = (): void => {
      if (
        operationEpoch !== undefined
        && !this.operationLifecycle.isCurrent(operationEpoch)
      ) {
        throw new Error("Operation lifecycle was invalidated");
      }
    };
    assertOperationCurrent();
    if (direction === this.syncDirection) return true;
    if (this.isSyncPathBusy()) {
      this.showSyncModeBusyNotice();
      return false;
    }
    if (this.hasUnsettledMutationRecovery()) {
      this.showSyncModePendingWorkNotice();
      return false;
    }
    const previous = this.syncDirection;
    this.syncDirection = direction;
    try {
      await this.saveSyncSettings();
    } catch (error) {
      this.syncDirection = previous;
      throw error;
    }
    assertOperationCurrent();
    this.syncExecutor?.setSyncDirection(direction);
    if (direction === "two-way") {
      await this.retireLocalOnlyEntriesForDisabledMode();
    }
    if (this.state?.planReviewActive) {
      await this.state.clearPlanReview();
    }
    this.diag.log("state", "sync direction committed", {
      direction,
      mutations: 0,
    });
    this.updateStatusBar();
    this.syncView?.render();
    this.settingsTab?.refreshSyncState();
    return true;
  }

  /**
   * 片⑥ 关闭方向：未处置的本机独有条目按现役 per-class 作废形状退场
   * （照 `expire*Decision`：条目失去意义即退场）。只退记录——文件仍在原处、
   * 忽略记忆保留、账本一字不动。
   */
  private async retireLocalOnlyEntriesForDisabledMode(): Promise<void> {
    const state = this.state;
    if (!state) return;
    const rows = projectLocalOnlyEntryRowsV1({
      copies: state.localOnlyCopyEntries,
      created: state.localOnlyCreatedEntries,
    });
    if (rows.length === 0) return;
    await state.retireLocalOnlyEntries({
      paths: rows.map((row) => row.path),
      copyPaths: rows
        .filter((row) => row.kind === "edited")
        .map((row) => row.targetPath),
    });
  }

  /** 忙碌时的现役形状：指名占用者，不静默失败。 */
  private showSyncModeBusyNotice(): void {
    const reason = this.syncExecutor?.isRunning
      ? this.i18n.t("result.alreadyRunning")
      : this.opLock !== null
        ? this.i18n.t("result.lockBusyWithHolder", {
            holder: this.i18n.t(this.opHolderNameKey(this.opLock)),
          })
        : this.i18n.t("result.lockBusy");
    this.noticeCenter?.show({
      key: "settings:sync-mode-busy",
      message: reason,
      priority: NOTICE_PRIORITY.attention,
      className: "easy-sync-notice-action",
    });
  }

  /**
   * 未结算 mutation 的第二道门（规则见 `mutation-recovery-gates`）：
   * 台账非空，或账本／隔离区损坏、V2 载入阻塞——都属"恢复未完成"，此时切换
   * 方向会让下一轮的恢复结算在单向模式下补完一笔云端写入。健康的隔离记录
   * 已从 active ledger 退休，不阻断方向设置。
   */
  private hasUnsettledMutationRecovery(): boolean {
    return this.state !== null
      && mutationRecoveryGates.hasUnsettledMutationRecovery(this.state);
  }

  /** 未结算恢复的现役呈现形状（复用 `notice.sideActionPendingWork`，不新增键）。 */
  private showSyncModePendingWorkNotice(): void {
    this.noticeCenter?.show({
      key: "settings:sync-mode-pending-work",
      message: this.i18n.t("notice.sideActionPendingWork"),
      priority: NOTICE_PRIORITY.attention,
      className: "easy-sync-notice-action",
    });
  }

  async deactivateCloudAndRestoreOneDrive(): Promise<boolean> {
    return await this.cloudActivationController.deactivateCloudAndRestoreOneDrive();
  }

  private async switchActiveCloud(
    provider: "onedrive" | "webdav",
  ): Promise<boolean> {
    const switched = await this.cloudActivationController.switchActiveCloud(provider);
    if (switched && provider === "webdav") {
      await this.vaultNameFollowing?.unregisterCurrentDevice().catch((error) => {
        this.diag.warn("state", "cloud switch continued after vault-name deregistration failed", describeError(error));
      });
    }
    return switched;
  }

  /** 换账本后从新账重读状态；失败不抛给调用方（切换本身已落盘）。 */
  private async reloadStateForActiveBook(): Promise<void> {
    // P1-1/C2：`loadSyncSettings` 只在启动读一次；不重读的话，上一本账的
    // 同步方向与 RS 采用标记会被后续 `saveSyncSettings` 固化进新账本。
    await this.reloadBookScopedSettingsForActiveBook();
    this._stateLoaded = false;
    this.stateLoadPromise = null;
    try {
      await this.ensureStateLoaded();
    } catch (error) {
      this.diag.warn(
        "state",
        "state reload after cloud switch failed",
        describeError(error),
      );
    }
    this.updateStatusBar();
    this.syncView?.render();
  }

  /**
   * 把目标账本的账本级内存设置重读进内存与执行器（P1-1/C2）。
   *
   * 只碰真正属于账本的字段：`sync-direction` 与 `rs-adoption-marker`
   * （其余账本键由 `StateManager.load()` 在换账本后重读）。读不出新账本时按
   * 新账本的默认值运行（双向、无采用标记），绝不沿用旧账本的值。
   */
  private async reloadBookScopedSettingsForActiveBook(): Promise<void> {
    try {
      const data = await this.readPluginDataSnapshot();
      if (this.unloaded) return;
      this.syncDirection = readSyncDirection(data?.[KEY_SYNC_DIRECTION]);
      this.rsAdoptionMarker = parseRsAdoptionMarker(
        data?.[KEY_RS_ADOPTION_MARKER],
      );
      this.bookScopedSettingsBookId = this.activeCloudBookId;
      this.diag.log("state", "book-scoped settings reloaded after cloud switch", {
        syncDirection: this.syncDirection,
        rsAdoptionPending: this.rsAdoptionMarker !== null,
      });
    } catch (error) {
      if (this.unloaded) return;
      this.syncDirection = DEFAULT_SYNC_DIRECTION;
      this.rsAdoptionMarker = null;
      this.bookScopedSettingsBookId = this.activeCloudBookId;
      this.diag.warn(
        "state",
        "book-scoped settings reload after cloud switch failed; using new-book defaults",
        describeError(error),
      );
    }
    this.syncExecutor?.setSyncDirection(this.syncDirection);
  }

  /**
   * M3: the adoption choice is baked into the committed V2 authority; the
   * device-local marker has served its purpose. Clearing it is one segment of
   * the post-run tail: a write failure must not abort history, notices or
   * recovery. Only a successful clear empties the in-memory marker and arms
   * the completion reminder; on failure the marker is preserved so the next
   * round keeps passing `rsAdoptionPending` and retries the clear.
   */
  private async clearRsAdoptionMarkerAfterAuthorityCommit(): Promise<void> {
    if (!this.rsAdoptionMarker || this.state?.isV2StateActive !== true) return;
    try {
      await this.updatePluginData((data) => {
        delete data[KEY_RS_ADOPTION_MARKER];
      });
    } catch (error) {
      this.diag.warn(
        "state",
        "failed to clear Remotely Save adoption marker after authority commit; keeping it for the next round",
        describeError(error),
      );
      return;
    }
    this.rsAdoptionMarker = null;
    this.diag.log(
      "state",
      "Remotely Save adoption marker cleared after authority commit",
      { mutations: 0 },
    );
    // Journey 幕4: the adoption has been digested by the authority — this
    // is the one correct moment for the completion reminder. Sent on an
    // 8s delay because the round-result notice (shown by handleSyncResult
    // right after this funnel returns) always preempts an immediate show.
    this.rsMigrationCompletionNoticeTimer = compatSetTimeout(() => {
      this.rsMigrationCompletionNoticeTimer = null;
      this.noticeCenter?.show({
        key: "rs-migration-completed",
        message: this.i18n.t("rsMigration.completedNotice"),
        priority: NOTICE_PRIORITY.info,
        durationMs: 8_000,
      });
    }, 8_000);
  }

  private async shouldConfirmCloudActivation(): Promise<boolean> {
    return await this.cloudActivationController.shouldConfirmCloudActivation();
  }

  async confirmCloudActivation(options: {
    readonly toWebDav: boolean;
  }): Promise<boolean> {
    return await this.cloudActivationController.confirmCloudActivation(options);
  }

  async confirmOneDriveActivation(): Promise<boolean> {
    return await this.cloudActivationController.confirmOneDriveActivation();
  }

  private handleOneDriveActivationProgress(): void {
    this.cloudActivationController.handleOneDriveActivationProgress();
  }

  /** Diagnostic report section (extracted verbatim; pushes into ctx.lines). */
  private async renderDiagnosticHeaderSection(ctx: DiagnosticReportRenderContext): Promise<void> {
    const {
      accountFingerprint,
      auth,
      automaticActivity,
      buildFingerprint,
      communityPluginInventory,
      communityPluginSummary,
      driveFingerprint,
      filesRootFingerprint,
      fmt,
      fmtShort,
      history,
      lastSyncTime,
      lines,
      mutationRecoveryDisplay,
      now,
      pendingConflicts,
      pendingIssues,
      pendingRemoteDeletes,
      platformLabel,
      reportI18n,
      reportState,
      resetFacts,
      storageLayoutVersion,
      v2DatabaseFingerprint,
      v2StateLoadBlock,
      v2StorageAuthority,
      vaultFingerprint,
    } = ctx;
    // ── Header ──
    lines.push("# EasySync 诊断报告");
    lines.push("");
    // 报告会被长期保存与转贴：只写月/日会让读者在跨年后无法确定年份。
    lines.push(`**生成时间**: ${ctx.fmtFull(now.getTime())}`);
    lines.push(`**插件版本**: ${this.manifest.version}`);
    lines.push(`**Obsidian 版本**: ${apiVersion}`);
    lines.push(`**仓库名**: ${this.app.vault.getName()}`);
    // 云端类型先于身份事实：OneDrive 保留登录三行；WebDAV 只写自己的连接坐标。
    if (this.isWebDavSyncActive()) {
      lines.push(...(await import("./cloud/cloud-connection-test")).formatWebDavReportIdentity(this.cloudSettings.webdav?.coordinates ?? null));
    } else {
      lines.push("**云端**: OneDrive");
      // 昵称为空白／不可见时回退账号名（邮箱/UPN），两者都没有才按「已登录」兜底。
      lines.push(`**登录账号**: ${auth?.isLoggedIn ? resolveAccountDisplayName(auth.displayName, auth.accountName, "已登录") : "未登录"}`);
      const accountTypeLabel = !auth?.isLoggedIn ? "未登录" : auth.userType === "Guest" ? "访客" : auth.userType === "Member" ? "成员" : "未知";
      const grantedScopesLabel = !auth?.isLoggedIn ? "未登录" : (auth.grantedScopes?.trim() || "未知");
      lines.push(`**账号类型**: ${accountTypeLabel}`);
      lines.push(`**登录授权范围**: ${grantedScopesLabel}`);
    }
    lines.push(`**平台**: ${platformLabel}`);
    lines.push(`**同步模式**: ${this.syncDirection === "one-way" ? "单向同步（本机不上传笔记与附件）" : "双向同步"}`);
    lines.push("");
    lines.push(`> ${reportI18n.t("diagnosticReport.feedbackNote")}`);
    lines.push(`> ${reportI18n.t("diagnosticReport.redactionNote")}`);
    lines.push("");
    if (resetFacts) {
      const resetVariantLabel =
        resetFacts.variant === "forced"
          ? "强制重置"
          : resetFacts.variant === "isolated"
            ? "隔离保留重置"
            : "普通重置";
      lines.push("## 重置历史");
      lines.push("");
      lines.push(
        `**最近一次重置**: ${fmt(resetFacts.resetAt)}（${resetVariantLabel}）· EasySync ${resetFacts.pluginVersion}`,
      );
      lines.push(
        `**重置前报告**: ${resetFacts.preResetReportFile
          ? `\`${resetFacts.preResetReportFile}\`（核心内容已附于本报告末尾「重置前档案摘录」）`
          : "未生成（重置时报告生成失败）"}`,
      );
      lines.push("");
    }
    lines.push("## 当前同步概况");
    lines.push("");
    lines.push(...formatDiagnosticAutomaticSyncSummary({
      intervalMinutes: this.syncInterval,
      paused: this.autoSyncPaused,
      changeDelaySeconds: this.autoSyncChangeDelaySeconds,
      startupSyncEnabled: this.autoSyncOnStartup,
      dirtyPending: this.autoSyncDirtyHint.pending,
      activity: automaticActivity,
    }));
    lines.push(`**上次同步**: ${fmt(lastSyncTime)}`);
    if (mutationRecoveryDisplay) {
      const pathlessRecovery = {
        ...mutationRecoveryDisplay,
        firstPath: null,
      };
      lines.push(
        `**未完成操作核对**: ${mutationRecoveryStatusLabel(
          pathlessRecovery,
          reportI18n.t.bind(reportI18n),
        )}；${mutationRecoveryStatusDetail(
          pathlessRecovery,
          reportI18n.t.bind(reportI18n),
          fmtShort,
        )}`,
      );
    } else {
      lines.push("**未完成操作核对**: 无");
    }
    lines.push(`**计划审阅**: ${reportState?.planReviewActive ? `等待确认（revision ${reportState.planReviewRevision}）` : "无"}`);
    // 片⑥ 收口：单向模式下删除跟随强制恒开，这里必须写"生效"而不是设置值，
    // 否则报告与真实行为不符（技术工件，照现役行样式）。
    const autoDeleteLocalFilesEffective =
      this.syncDirection === "one-way"
      || this.automaticHandlingPolicy.autoDeleteLocalFiles;
    // 2026-11-28 B：路径身份云端的单向同步保留云端删除确认行，不再强制跟随。
    const oneWayDeleteFollowLabel = this.syncDirection === "one-way"
      ? this.isWebDavSyncActive()
        ? "需确认（单向同步，路径识别）"
        : "强制跟随（单向同步）"
      : autoDeleteLocalFilesEffective ? "开启" : "关闭";
    lines.push(`**自动处理配置**: 将云端删除同步到本机 ${oneWayDeleteFollowLabel} / 合并不重叠的文本修改 ${this.automaticHandlingPolicy.mergeNonOverlappingText ? "开启" : "关闭"}`);
    const describePluginScope = (
      scope: typeof communityPluginSummary.files,
    ): string => `${scope.mode === "selected"
      ? `已选 ${scope.selected} 个`
      : scope.mode === "all"
        ? "全部"
        : "关闭"}（本机不同步 ${scope.ignoredOnDevice} 个）`;
    lines.push(
      `**社区插件精细化范围**: 文件 ${describePluginScope(communityPluginSummary.files)} / 数据 ${describePluginScope(communityPluginSummary.data)} / 清单 ${communityPluginSummary.inventory.total} 个（本机 ${communityPluginSummary.inventory.local}、云端 ${communityPluginSummary.inventory.remote}、清单异常 ${communityPluginSummary.inventory.manifestIssues}） / 云端清单 ${communityPluginSummary.remoteInventoryTrusted ? "可信" : "不可用"}`,
    );
    const inventoryById = new Map(
      communityPluginInventory.map((item) => [item.id, item]),
    );
    const participationIssues = Object.values(
      this.communityPluginParticipation?.pluginsById ?? {},
    ).filter((entry) =>
      entry.phase === "join-requested"
      || entry.phase === "restoring"
      || entry.phase === "exit-requested"
      || entry.phase === "blocked"
    ).map((entry) => {
      const inventoryItem = inventoryById.get(entry.pluginId);
      const name = inventoryItem?.name?.trim() || entry.pluginId;
      const identity = name === entry.pluginId
        ? entry.pluginId
        : `${name} (${entry.pluginId})`;
      return `${identity}: ${entry.phase}${
        entry.blockedReason ? ` / ${entry.blockedReason}` : ""
      }`;
    });
    lines.push(
      `**社区插件过渡或受阻项**: ${
        participationIssues.length > 0 ? participationIssues.join("；") : "无"
      }`,
    );
    const configSyncLabels = [
      [this.syncEditorSettings, "编辑器设置"],
      [this.syncAppearance, "外观"],
      [this.syncThemes, "主题"],
      [this.syncHotkeys, "快捷键"],
      [this.syncBookmarks, "书签"],
      [this.syncCorePlugins, "核心插件"],
      [this.syncCommunityPlugins, "社区插件"],
      [this.syncPluginData, "插件数据"],
      [this.syncPluginFiles, "EasySync 插件文件"],
    ] as const;
    lines.push(`**已启用配置同步**: ${configSyncLabels.filter(([enabled]) => enabled).map(([, label]) => label).join("、") || "无"}`);
    lines.push(`**本机同步排除**: ${this.excludedFolders.length} 个`);
    if (this.excludedFolders.length > 0) {
      lines.push("");
      // 设置里的顺序对排查无意义；排序让两份报告可以逐行对比。
      for (const path of [...this.excludedFolders].sort()) {
        lines.push(`- \`${path.replace(/`/g, "\\`")}\``);
      }
    }
    lines.push("");
    lines.push("## 技术状态证据");
    lines.push("");
    lines.push(`**构筑物指纹**: ${buildFingerprint}`);
    lines.push(formatBuildVersionEvidence(readBakedBuildVersion(), this.manifest.version));
    lines.push(`**本机存储布局**: v${storageLayoutVersion}`);
    lines.push(
      `**同步状态权威**: ${v2StateLoadBlock
        ? `${v2StateLoadBlock.authority}（加载受阻：${v2StateLoadBlock.reason}）`
        : reportState?.isV2StateActive
          ? "v2（已加载）"
          : "v1-precommit"}`,
    );
    lines.push(`**V2 状态存储权威**: ${formatV2StorageAuthorityEvidence(
      v2StorageAuthority?.kind === "indexeddb"
        ? {
            kind: "indexeddb",
            databaseFingerprint: v2DatabaseFingerprint,
            stateCommitSeq: v2StorageAuthority.stateCommitSeq,
            lifecycleEpoch: v2StorageAuthority.lifecycleEpoch,
          }
        : v2StorageAuthority,
    )}`);
    lines.push(`**同步范围指纹**: account ${accountFingerprint} / drive ${driveFingerprint} / vault ${vaultFingerprint} / files ${filesRootFingerprint}`);
    lines.push(`**云端快照**: generation ${reportState?.remoteGeneration ?? 0}`);
    const actionablePendingIssueCount = pendingIssues
      .filter((issue) => !isDeferredBookkeepingPendingIssue(issue)).length;
    lines.push(`**状态规模**: 基线 ${reportState?.baseSnapshot.length ?? 0} / 云端文件 ${reportState?.remoteSnapshot.length ?? 0} / 云端目录 ${reportState?.remoteFolders.length ?? 0} / 冲突 ${pendingConflicts.length} / 待删除 ${pendingRemoteDeletes.length} / 待处理项 ${actionablePendingIssueCount}`);
    lines.push(`**增量游标**: ${reportState?.remoteDeltaLink ? "已保存" : "无"}`);
    lines.push(`**最近同步记录 ID**: ${history[0]?.id ?? "—"}`);
    lines.push(`**社区插件策略指纹**: ${communityPluginSummary.policyFingerprint}`);
    const recentPluginDataWrites = formatRecentPluginDataWrites(
      this.pluginDataWriteLog.list(),
    );
    if (recentPluginDataWrites.length > 0) {
      lines.push("");
      lines.push("**近期插件数据写入**（仅键名与次数，不含值）:");
      lines.push("");
      for (const writeLine of recentPluginDataWrites) {
        lines.push(writeLine);
      }
    }
    lines.push("");

    // Diagnostics-only section: the observation file only exists when logging
    // was on, so a diagnostics-off report stays byte-for-byte unchanged.
    if (this.diagLogEnabled) {
      const startupRecords = await readStartupTimingObservations(
        this.app.vault.adapter,
        this.startupLogsDir(),
      );
      lines.push(...formatStartupTimingSection(startupRecords));
      lines.push("");
    }
  }

  /** 诊断报告区块：云客户端同步环境（宿主侧位置判定＋日志窗口计数）。 */
  private renderDiagnosticEnvironmentSection(
    ctx: DiagnosticReportRenderContext,
  ): void {
    // 计数按实际读到的窗口算：日志关闭但磁盘还有旧分段时，那些异常仍是证据。
    const counts = ctx.diagAll.length > 0
      ? countJournalAndLockErrors(ctx.diagAll)
      : { journalIntegrity: 0, lockErrors: 0 };
    ctx.lines.push(
      ...formatCloudClientEnvironmentSection({
        environment: detectVaultCloudClientEnvironment(
          this.app.vault,
          this.platformFacts,
        ),
        diagnosticsEnabled: this.diagLogEnabled,
        windowEntryCount: ctx.diagAll.length,
        journalIntegrityCount: counts.journalIntegrity,
        lockErrorCount: counts.lockErrors,
      }),
    );
  }

  /**
   * 诊断报告区块：云端 Scope 恢复。
   *
   * 绝大多数报告既没有待恢复项也没有核验证据；这种形态整节不出现，避免用
   * 两行「无」占掉排查者最前面的注意力。
   */
  private renderDiagnosticScopeRecoverySection(
    ctx: DiagnosticReportRenderContext,
  ): void {
    const { lines, remoteScopeRecoverySummary, v2RemoteScopeRecovery } = ctx;
    if (!v2RemoteScopeRecovery && !remoteScopeRecoverySummary) return;
    lines.push("## 云端 Scope 恢复");
    lines.push("");
    lines.push(`**当前状态**: ${v2RemoteScopeRecovery ? "等待或正在恢复" : "无待恢复项"}`);
    if (remoteScopeRecoverySummary) {
      lines.push(`**操作指纹**: ${remoteScopeRecoverySummary.operationFingerprint}`);
      lines.push(`**协议预检**: ${remoteScopeRecoverySummary.protocolPreflight === "ready" ? "通过" : "受阻"}`);
      lines.push(`**正文核验**: 总数 ${remoteScopeRecoverySummary.total} / 本轮新增 ${remoteScopeRecoverySummary.verifiedThisRun} / 复用 ${remoteScopeRecoverySummary.reused} / 失效 ${remoteScopeRecoverySummary.invalidated} / 剩余 ${remoteScopeRecoverySummary.remaining}`);
      lines.push(`**终止阶段**: ${remoteScopeRecoverySummary.failureStage ?? "无"}`);
      lines.push(`**首个失败对象**: ${remoteScopeRecoverySummary.firstFailurePath ?? "—"}`);
    } else {
      lines.push("**最近核验证据**: 无");
    }
    lines.push("");
  }

  /** Diagnostic report section (extracted verbatim; pushes into ctx.lines). */
  private renderDiagnosticSyncHistorySection(ctx: DiagnosticReportRenderContext): void {
    const {
      fmt,
      history,
      lines,
      reportI18n,
    } = ctx;
    // ── Sync History ──
    lines.push("## 近期同步记录");
    lines.push("");
    if (history.length === 0) {
      lines.push("*暂无同步记录*");
    } else {
      lines.push("| 时间 | 模式 | 状态 | 未完成操作核对 | 耗时 | 上传 | 下载 | 文件移动 | 文件夹创建 | 文件夹移动 | 文件夹删除 | 文件删除 | 冲突 | 云端删除待确认 | 延后 | 跳过(L/I) | 错误 |");
      lines.push("|------|------|------|----------------|------|------|------|----------|------------|------------|------------|----------|------|------------------|------|-----------|------|");
      for (const h of history) {
        const mode = h.mode === "manual" ? "手动" : h.mode === "auto" ? "自动" : "首次";
        const statusMap: Record<string, string> = { success: "已完成", partial: "部分完成", cancelled: "已取消", authExpired: "登录过期", failed: "失败", "retry-pending": "稍后重试", paused: "已暂停" };
        const status = statusMap[h.status] ?? h.status;
        const duration = formatSyncHistoryDurationSeconds(h);
        const skipLarge = h.skippedLarge ?? 0;
        const skipIgnored = h.skippedIgnored ?? 0;
        const actions = projectSyncHistoryActionCounts(h);
        const pending = resolveSyncPendingAttentionCounts(
          h.conflicts,
          h.files,
          // New entries carry the executor's direct split; legacy entries fall
          // back to counting ConfirmLocalDelete rows inside `files` (which the
          // 100-success retention cap can truncate).
          h.remoteDeletePending,
        );
        const recovery = h.recovery
          ? formatMutationRecoveryHistory(
              h.recovery,
              reportI18n.t.bind(reportI18n),
            )
          : "—";
        lines.push(`| ${fmt(resolveSyncHistoryDisplayTimeMs(h))} | ${mode} | ${status} | ${recovery} | ${duration} | ${actions.uploaded} | ${actions.downloaded} | ${actions.filesMoved} | ${actions.foldersCreated} | ${actions.foldersMoved} | ${actions.foldersDeleted} | ${actions.filesDeleted} | ${pending.conflicts} | ${pending.remoteDeletes} | ${h.deferred ?? 0} | ${skipLarge}/${skipIgnored} | ${h.errors} |`);
      }
    }
    lines.push("");
  }

  /** Diagnostic report section (extracted verbatim; pushes into ctx.lines). */
  private renderDiagnosticFailedFileDetailsSection(ctx: DiagnosticReportRenderContext): void {
    const {
      fmtShort,
      formatActionLabel,
      formatSize,
      history,
      lines,
    } = ctx;
    // ── Failed file details from sync history ──
    const failedFiles = history
      .filter((h) => h.status === "partial" || h.status === "failed")
      .flatMap((h) => {
        // Use the same per-entry deferred facts as the deferred section: old
        // download-race rows were persisted as `status: "error"` without a
        // marker and must not be shown again as real failures.
        const deferredRows = new Set(collectSyncHistoryDeferredFacts(h).rows);
        return (h.files ?? [])
          .filter((f) => f.status === "error" && !deferredRows.has(f))
          .map((f) => ({ ...f, historyStartedAt: h.startedAt }));
      });
    if (failedFiles.length > 0) {
      lines.push("### 失败文件明细");
      lines.push("");
      for (const f of failedFiles) {
        const action = formatActionLabel(f.actionType);
        const size = formatSize(f.fileSize);
        // A3 (2026-10-26): evidence suffix on the same line — error class,
        // HTTP status, Graph code, bytes moved / file size, waterfall tier,
        // retry attempts. Legacy rows without `error` print "—" for every cell
        // instead of guessing; nothing here changes the row's own wording.
        const evidence = formatSyncFileErrorFactSuffix(
          f.error,
          formatSize,
          f.fileSize,
        );
        lines.push(`- \`${f.path}\` (${size}) — ${action} (${f.reason ?? "未知错误"}) — ${fmtShort(f.failedAt ?? f.historyStartedAt)} ${evidence}`);
      }
      lines.push("");
    }

  }

  /** Diagnostic report section (extracted verbatim; pushes into ctx.lines). */
  private renderDiagnosticConnectionSpeedSection(ctx: DiagnosticReportRenderContext): void {
    const {
      fmt,
      history,
      lines,
    } = ctx;
    // ── Passive connection-speed readings from recent runs ──
    // Derived from bytes real transfers already moved; no probe requests.
    const rateEntries = history.filter((h) => h.transferRates).slice(0, 10);
    if (rateEntries.length > 0) {
      lines.push("## 连接速度（被动实测）");
      lines.push("");
      const reading = this.getTransferRateReading();
      if (reading) {
        const summaryUpload = this.transferRateSampler.getDirectionKBps("upload");
        const summaryDownload = this.transferRateSampler.getDirectionKBps("download");
        lines.push(`**当前读数**：上传 ${summaryUpload !== null ? formatTransferRate(summaryUpload) : "—"} · 下载 ${summaryDownload !== null ? formatTransferRate(summaryDownload) : "—"}`);
        lines.push("");
      }
      lines.push("读数来自同步本身已传输的字节（不含清单与规划耗时），不发起任何额外请求；读数为近期样本的指数平滑（传输中每秒采样、轮末并入轮次读数，近期样本权重更高，本次会话从零开始）。本表逐轮读数取自「近期同步记录」条目内嵌的轮次实测。空轮（本轮没有文件变更）不产生吞吐读数——没有字节就没有速度可测，其网络耗时见「近期同步记录」的耗时列。");
      lines.push("");
      lines.push("| 时间 | 上传 | 下载 |");
      lines.push("|------|------|------|");
      for (const h of rateEntries) {
        const rates = h.transferRates!;
        const uploadKBps = transferDirectionKBps(rates, "upload");
        const downloadKBps = transferDirectionKBps(rates, "download");
        lines.push(`| ${fmt(resolveSyncHistoryDisplayTimeMs(h))} | ${uploadKBps !== null ? formatTransferRate(uploadKBps) : "—"} | ${downloadKBps !== null ? formatTransferRate(downloadKBps) : "—"} |`);
      }
      lines.push("");
      lines.push("档位：低 <64 KB/s · 中 64 KB/s–1 MB/s · 高 ≥1 MB/s（阈值按真实慢链样本校准，可调）");
      lines.push("");
    }

  }

  /**
   * 诊断报告区块：局域网加速（S5b）。
   *
   * 紧邻「连接速度（被动实测）」之后，内容是纯内存事实：最近一次尝试来自
   * `LanDiagnostics`，次数来自同一实例的只增计数器。不发起网络请求、不读盘、
   * 不改同步历史 schema。整个区块常开——它是既有的只读证据，不是诊断日志
   * 的附属项；没有尝试时也写明「未发生局域网尝试」，不让读者猜。
   */
  private renderDiagnosticLanSection(ctx: DiagnosticReportRenderContext): void {
    ctx.lines.push(
      ...formatLanDiagnosticsSection({
        last: this.lanDiagnostics.getLast(),
        counters: this.lanDiagnostics.getCounters(),
      }),
    );
  }

  /** Diagnostic report section (extracted verbatim; pushes into ctx.lines). */
  private async renderDiagnosticPendingIssuesSection(ctx: DiagnosticReportRenderContext): Promise<void> {
    const {
      fmt,
      fmtShort,
      formatActionLabel,
      formatSize,
      lines,
      pendingConflicts = [],
      pendingIssues = [],
      pendingRemoteDeletes = [],
      reportState,
    } = ctx;
    // ── Pending Issues ──
    // Same frozen snapshot as the overview/history: a background round that
    // lands while the report renders must not swap this section's rows.
    // `transfer-remote-moving` is an auto-retried deferral bookkeeping row, not
    // a user decision/failure. The deferred section owns its presentation.
    const issues = pendingIssues
      .filter((issue) => !isDeferredBookkeepingPendingIssue(issue));
    const conflicts = pendingConflicts;
    const deletes = pendingRemoteDeletes;
    lines.push("## 当前待处理问题");
    lines.push("");

    const pendingItems = issues
      .filter((i) =>
        i.actionType !== SyncActionType.SkipLargeFile
        && i.actionType !== SyncActionType.SkipIgnoredPath)
      // 最新尝试排最前：读者先看到「现在还在失败的那条」。
      .sort((left, right) => right.updatedAt - left.updatedAt);
    const skippedItems = issues.filter((i) =>
      i.actionType === SyncActionType.SkipLargeFile
      || i.actionType === SyncActionType.SkipIgnoredPath);
    // 四类都空是常态：一句「都没有」比四个「无」小节省掉 8 行注意力。
    if (
      pendingItems.length === 0
      && skippedItems.length === 0
      && conflicts.length === 0
      && deletes.length === 0
    ) {
      lines.push("*无待处理项、无跳过项、无冲突、无待确认删除。*");
      lines.push("");
      return;
    }
    if (pendingItems.length > 0) {
      lines.push(`### 待处理项（${pendingItems.length}）`);
      lines.push("");
      // A3 (2026-10-26): the last four columns are evidence only (error class,
      // bytes already moved, waterfall tier, retry attempts). Rows written
      // before the fact existed print "—" in all four.
      lines.push("| 文件 | 大小 | 操作 | 原因 | 最后尝试 | 错误 | 已传 | 层级 | 重试 |");
      lines.push("|------|------|------|------|----------|------|------|------|------|");
      for (const f of pendingItems) {
        const action = formatActionLabel(f.actionType);
        const evidence = projectSyncFileErrorFactColumns(f.error, formatSize);
        lines.push(`| ${f.path} | ${formatSize(f.fileSize)} | ${action} | ${f.reason ?? "—"} | ${fmtShort(f.updatedAt)} | ${evidence.errorType} | ${evidence.transferred} | ${evidence.tier} | ${evidence.attempts} |`);
      }
    } else {
      lines.push("*无待处理项*");
    }
    lines.push("");

    if (skippedItems.length > 0) {
      lines.push(`### 跳过项（${skippedItems.length}）`);
      lines.push("");
      lines.push("| 文件 | 大小 | 操作 | 原因 | 最后尝试 |");
      lines.push("|------|------|------|------|----------|");
      for (const item of skippedItems) {
        lines.push(`| ${item.path} | ${formatSize(item.fileSize)} | ${formatActionLabel(item.actionType)} | ${item.reason ?? "—"} | ${fmtShort(item.updatedAt)} |`);
      }
      lines.push("");
    }

    if (conflicts.length > 0) {
      lines.push(`### 待处理冲突（${conflicts.length}）`);
      lines.push("");
      for (const c of conflicts) {
        const evidence = buildConflictEvidence(c, reportState?.getBaseEntry(c.path));
        const eTagFingerprint = await fingerprintOpaqueValue(evidence.remoteETag);
        const reasonCode = c.reason ?? "conflict";
        const reasonText = c.reason ? this.i18n.t(c.reason) : "冲突";
        lines.push(`- \`${c.path}\` — ${reasonText} (${reasonCode})`);
        lines.push(`  - 判等证据: ${evidence.equalityStatus} / ${evidence.equalityProof}; decision token: ${evidence.hasDecisionToken ? "有" : "无"}`);
        lines.push(`  - 本机: ${formatSize(evidence.localSize)}, mtime ${fmt(evidence.localMtime ?? 0)}, sha256 ${evidence.localHash}`);
        lines.push(`  - 云端: ${formatSize(evidence.remoteSize)}, mtime ${fmt(evidence.remoteMtime ?? 0)}, sha256 ${evidence.remoteSha256}, eTag ${eTagFingerprint}`);
      }
    } else {
      lines.push("### 待处理冲突（0）");
      lines.push("");
      lines.push("*无*");
    }
    lines.push("");

    if (deletes.length > 0) {
      lines.push(`### 待确认删除（${deletes.length}）`);
      lines.push("");
      for (const d of deletes) lines.push(`- \`${d.path}\` — ${(d as { reason?: string }).reason ?? "已在云端删除"}`);
    } else {
      lines.push("### 待确认删除（0）");
      lines.push("");
      lines.push("*无*");
    }
    lines.push("");

  }

  /**
   * 诊断报告区块：协议组合核对与恢复账本。
   *
   * 两者都是「为什么卡住」的证据，放在同一节相邻阅读。账本为空是绝大多数
   * 报告的形态：此时只写一行，不打印四十行零值 JSON。
   */
  private renderDiagnosticRecoverySection(ctx: DiagnosticReportRenderContext): void {
    const {
      diagAll,
      fmt,
      lines,
      mutationRecoveryDisplay,
      mutationRecoveryScheduler,
      remoteScopeRecoverySummary,
      reportState,
      runSummaries,
      v2RemoteScopeRecovery,
      v2StateLoadBlock,
    } = ctx;
    // ── Recent Diagnostic Anomalies (from disk logs) ──
    // Prefer the newest bypassed round: the same entries when they still sit in
    // the 500-entry window, and the only copy when they already rolled out.
    const latestRunSummary = runSummaries[runSummaries.length - 1];
    const latestAutomaticHandlingSummary = latestRunSummary?.automatic
      ?? findLatestAutomaticHandlingSummary(diagAll);
    const currentRecoverySummary = {
      ...summarizeMutationRecovery(reportState?.mutationLedger ?? []),
      v2Quarantined:
        reportState?.mutationRecoveryQuarantine.length ?? 0,
      v2QuarantineCorrupt:
        reportState?.hasMutationRecoveryQuarantineCorruption ?? false,
      v2AuthoritySelected:
        reportState?.isV2AuthoritySelected ?? false,
      v2StateActive:
        reportState?.isV2StateActive ?? false,
      v2StateLoadBlocked:
        reportState?.hasV2StateLoadRecoveryBlock ?? false,
      v2StateLoadBlockAuthority:
        v2StateLoadBlock?.authority ?? null,
      v2StateLoadBlockReason:
        v2StateLoadBlock?.reason ?? null,
      v2StateLoadBlockDetail:
        v2StateLoadBlock?.detail ?? null,
      v2RemoteScopeRecoveryPending:
        reportState?.hasV2RemoteScopeRecovery ?? false,
      v2RemoteScopeRecoveryReason:
        v2RemoteScopeRecovery?.reason ?? null,
      v2RemoteScopeObserved:
        v2RemoteScopeRecovery?.observedScope !== null
          && v2RemoteScopeRecovery?.observedScope !== undefined,
      remoteScopeRecoveryVerification:
        remoteScopeRecoverySummary ?? null,
      automaticRecoveryState:
        mutationRecoveryDisplay?.kind ?? "inactive",
      automaticRecoveryRemaining:
        mutationRecoveryDisplay?.remaining ?? 0,
      automaticRecoveryRetryAt:
        mutationRecoveryDisplay?.retryAt ?? null,
      automaticRecoveryBlockReason:
        mutationRecoveryDisplay?.blockReason ?? null,
      automaticRecoveryObservations:
        mutationRecoveryScheduler.automaticObservations,
      automaticRecoverySchedulerState:
        mutationRecoveryScheduler.state,
      manualResolutionAuditCount:
        reportState?.manualMutationResolutionAudit.length ?? 0,
      latestManualResolution:
        reportState?.manualMutationResolutionAudit.slice(-1)[0] ?? null,
      autoSyncPaused: this.autoSyncPaused,
    };
    const latestSharedProtocolProfileSummary =
      findLatestSharedProtocolProfileSummary(diagAll);
    lines.push("## V2／V3 协议组合核对");
    lines.push("");
    if (latestSharedProtocolProfileSummary) {
      const reasonText: Record<string, string> = {
        "generation-mismatch": "V2 与 V3 的同步代次不一致",
        "predecessor-mismatch": "V3 记录的 V2 前身与当前 V2 不一致",
        "binding-mismatch": "本机记录与当前云端协议对象不一致",
        "target-slot-occupied": "云端协议位置已被其他内容占用",
      };
      const predecessorText = {
        match: "一致",
        mismatch: "不一致",
        unavailable: "无法核对",
      }[latestSharedProtocolProfileSummary.predecessor];
      lines.push("**状态**: 组合不一致");
      lines.push(`**失败原因**: ${reasonText[latestSharedProtocolProfileSummary.reason] ?? "协议证据不完整或不受支持"}（${latestSharedProtocolProfileSummary.reason}）`);
      lines.push(`**V2 generation 摘要**: ${latestSharedProtocolProfileSummary.v2Generation}`);
      lines.push(`**V3 generation 摘要**: ${latestSharedProtocolProfileSummary.v3Generation}`);
      lines.push(`**前身校验**: ${predecessorText}`);
    } else {
      lines.push("*近期没有协议组合错配记录。*");
    }
    lines.push("");
    lines.push("## 自动处理与恢复摘要");
    lines.push("");
    // 空账本才压一行；自动恢复仍在核对/等待/受阻时不压（blockReason 是判例读点）。
    const ledgerEmpty = currentRecoverySummary.total === 0
      && currentRecoverySummary.v2Quarantined === 0
      && !currentRecoverySummary.v2QuarantineCorrupt
      && !currentRecoverySummary.v2StateLoadBlocked
      && mutationRecoveryDisplay === null;
    if (ledgerEmpty) {
      lines.push("**当前恢复账本**: 空（没有未完成操作，也没有隔离或载入受阻记录）");
    } else {
      lines.push("**当前恢复账本**:");
      lines.push("```json");
      lines.push(formatDiagData(currentRecoverySummary));
      lines.push("```");
    }
    if (latestAutomaticHandlingSummary) {
      lines.push("");
      lines.push(`**最近一轮自动处理**（${fmt(latestAutomaticHandlingSummary.ts)}）:`);
      lines.push("```json");
      lines.push(formatDiagData(latestAutomaticHandlingSummary.data));
      lines.push("```");
    } else if (!ledgerEmpty) {
      lines.push("");
      lines.push("*暂无结构化自动处理摘要；开启诊断日志并完成一轮同步后再生成报告。*");
    }
    lines.push("");
  }

  /**
   * 诊断报告区块：最近几轮的阶段、请求与传输摘要。
   *
   * 只把「日志开没开、轮次摘要、日志窗口」三件事实交给投影；空态的写法
   * （一行说清 vs 四段「暂无」）在投影里统一。
   */
  private renderDiagnosticRunSummarySection(ctx: DiagnosticReportRenderContext): void {
    ctx.lines.push(
      ...formatRunSummarySection({
        runSummaries: ctx.runSummaries,
        entries: ctx.diagAll,
        diagnosticsEnabled: this.diagLogEnabled,
        lifecycleLoggingEnabled: this.diag.isEnabled("lifecycle"),
        time: ctx.fmt,
        size: ctx.formatSize,
      }),
    );
  }

  /** 诊断报告区块：近期异常日志与重置前档案摘录（报告的原始证据面）。 */
  private async renderDiagnosticAnomaliesSection(ctx: DiagnosticReportRenderContext): Promise<void> {
    const { diagAll, fmtShort, lines, resetFacts } = ctx;
    // S5b: LAN step/result lines are diagnostic evidence too — otherwise a
    // user-exported report cannot say whether the local network was ever
    // tried. They are per-file and far more numerous than warnings, so only
    // the newest lane window enters the shared 200-row cap; without this a
    // busy LAN round would push every real warning out of the report.
    const lanLogWindow = new Set(
      diagAll
        .filter(isLanDiagnosticLogEntry)
        .slice(-LAN_DIAGNOSTIC_LOG_LIMIT),
    );
    const diagEntries = diagAll
      .filter((e) => e.lvl === "warn" || e.lvl === "error"
        || (e.cat === "onedrive" && e.lvl === "log" && e.msg.includes("downloadFile"))
        || (isLanDiagnosticLogEntry(e) && lanLogWindow.has(e))
      )
      .slice(-200);
    lines.push("## 近期异常日志");
    lines.push("");
    if (diagEntries.length === 0) {
      lines.push("*无异常日志（内存和磁盘均无记录）*");
    } else {
      // Split: execute errors with file paths vs other anomalies
      const execFailures = diagEntries.filter(
        (e) => e.cat === "execute" && e.lvl === "error" && e.msg.includes("FAILED:"),
      );
      const lanEntries = diagEntries.filter(isLanDiagnosticLogEntry);
      const others = diagEntries.filter(
        (e) => !execFailures.includes(e) && !isLanDiagnosticLogEntry(e),
      );

      if (execFailures.length > 0) {
        lines.push("### 文件传输失败详情");
        lines.push("");
        lines.push("```");
        for (const e of execFailures) {
          lines.push(`${fmtShort(e.ts)}${resetPhasePrefix(e.ts, resetFacts)} ❌ ${e.msg}`);
          if (e.data !== undefined) {
            lines.push(`  detail: ${formatDiagData(e.data)}`);
          }
        }
        lines.push("```");
        lines.push("");
      }

      if (others.length > 0) {
        lines.push("### 其他异常");
        lines.push("");
        lines.push("```");
        for (const e of others) {
          const marker = e.lvl === "error" ? "❌" : "⚠️";
          lines.push(`${fmtShort(e.ts)}${resetPhasePrefix(e.ts, resetFacts)} [${e.cat}] ${marker} ${e.msg}`);
          if (e.data !== undefined) {
            lines.push(`  detail: ${formatDiagData(e.data)}`);
          }
        }
        lines.push("```");
      }

      if (lanEntries.length > 0) {
        // S5b: LAN lines are not exceptions. They get their own short block so
        // the title above stays truthful, and each row is re-projected through
        // a field whitelist (step/result/route/bytes/elapsedMs) instead of the
        // raw `data` object — room secrets, endpoints and candidate text have
        // no path into the report even if a future logger adds them.
        lines.push(
          ...formatLanLogSection(
            lanEntries,
            (ts) => resetPhasePrefix(ts, resetFacts),
          ),
        );
      }
    }
    lines.push("");

    if (resetFacts?.preResetReportFile) {
      lines.push(`## 重置前档案摘录（${resetFacts.preResetReportFile}）`);
      lines.push("");
      lines.push("> 以下内容摘自重置前自动生成的报告，反映重置那一刻之前的设备状态。");
      lines.push("");
      // The snapshot is written with adapter.write and may not be indexed by
      // the host as a TFile yet on mobile; read it through the adapter, and
      // degrade to the same "unreadable" line when it is truly missing.
      const excerpt = await readPreResetReportExcerpt(
        () => this.app.vault.adapter.read(resetFacts.preResetReportFile!),
        PRE_RESET_REPORT_EMBED_CHAR_LIMIT,
      );
      if (excerpt.length > 0) {
        lines.push(...excerpt.split("\n"));
      } else {
        lines.push(`*重置前报告文件不可读（\`${resetFacts.preResetReportFile}\`）*`);
      }
      lines.push("");
    }
  }

  /** Apply max file size setting to the scanner. Public so settings-tab can call it. */
  applyMaxFileSize(): void {
    this.scanner?.setConfig({
      maxFileSize: this.syncMaxFileSizeMb === UNLIMITED_MAX_FILE_SIZE_MB
        ? Number.POSITIVE_INFINITY
        : this.syncMaxFileSizeMb * 1024 * 1024,
    });
    // The size ceiling changes which rows carry the exclusion badge; the
    // file-list projection re-reads the rule on refresh, no host re-sort needed.
    this.cloudOnlyController.refreshExplorer();
  }

  // ---- Status bar ----

  /**
   * One-time status bar item setup: host interaction classes + single click
   * binding. The click reuses the ribbon's existing semantics through the same
   * private `handleRibbonClick()` (未登录→打开设置 / ready→startManualSync /
   * 其余→activateSyncView), so the two entry points can never drift apart.
   * Never re-run per refresh — updateStatusBar only rebuilds child nodes.
   */
  private initStatusBar(): void {
    if (!this.statusBarEl) return;
    this.statusRibbonController.resetStatusBarRenderSignature();
    this.statusBarEl.addClass("easy-sync-status-bar-item");
    this.statusBarEl.addClass("mod-clickable");
    this.statusBarEl.onClickEvent(() => {
      void this.handleRibbonClick();
    });
  }

  /**
   * 状态图标开关的应用入口（「显示」页，默认开）。一个开关、两条载体路径：
   *
   * - **移动端 UI 形态**（`isMobile`，含桌面 `app.emulateMobile()`）＝强显宿主
   *   隐藏的状态栏（方案单 20261012-225046；20261012-215203 实测可见）。宿主
   *   用 `.is-mobile .status-bar { display: none }` 藏起整条栏，不补显就一个
   *   常驻状态出口都没有（用户 2026-11-27 现场：桌面模拟平板形态右下角空）。
   *   判据是 UI 形态而不是设备语义（`isMobileApp`），真机与桌面模拟同观感。
   * - **桌面常规 UI**＝宿主状态栏本来就一直显示，这里只控制本插件那一项的
   *   显隐（`show()`／`hide()`），不碰宿主栏、不碰其他插件的项（2026-11-29
   *   用户要求：把桌面右下角图标也纳入同一个开关）。
   *
   * 两条路径互斥：移动端形态的显隐归强显路径，桌面分支不抢（强显期间项由宿主
   * 栏的 `display:flex` 决定，在这里 hide 会让真机开关失效）。
   */
  applyStatusIcon(): void {
    if (this.platformFacts.isMobile) {
      if (this.statusIcon) {
        this.enableMobileStatusBar();
      } else {
        this.disableMobileStatusBar();
      }
      return;
    }
    this.applyDesktopStatusIconVisibility();
  }

  /** 桌面常规 UI：开关只决定本插件状态项显不显示。整条状态栏由宿主管理，
   *  其他插件项与宿主原生项都不受影响。 */
  private applyDesktopStatusIconVisibility(): void {
    this.statusBarEl?.toggle(this.statusIcon);
  }

  /**
   * 强显宿主隐藏状态栏（Remotely Save 同款注入点）：`display:flex` + 按导航
   * 栏布局高度让位。定位基于布局高度，导航栏滚动隐藏走 transform、改不了
   * 布局，藏不住该图标（20261012-224210 实测）；键盘弹出/收起等底部占位变化
   * 由 Observer 重算承接（真机待验）。
   */
  private enableMobileStatusBar(): void {
    const statusBar = document.querySelector<HTMLElement>(".is-mobile .app-container .status-bar");
    if (!statusBar) {
      // 宿主元素未就绪（罕见）：布局就绪后重试一次，仍失败则放弃，不死循环。
      if (this.mobileStatusBarLayoutRetryArmed) return;
      this.mobileStatusBarLayoutRetryArmed = true;
      this.app.workspace.onLayoutReady(() => {
        this.mobileStatusBarLayoutRetryArmed = false;
        // Only continue when the host element actually appeared. A blind
        // re-call on an already-ready layout would see the element missing
        // again and arm another layout-ready callback forever.
        if (
          this.statusIcon
          && document.querySelector(".is-mobile .app-container .status-bar")
        ) {
          this.enableMobileStatusBar();
        }
      });
      return;
    }
    // 标记类配合 styles.css：既让状态栏 display:flex 强显，也抑制宿主随笔记
    // 打开塞入的原生项（反向链接／字数统计／视图切换等，真机反馈 2026-10-12）。
    // 显隐走样式类而不是静态行内样式（官方 lint no-static-styles-assignment）。
    statusBar.addClass("easy-sync-mobile-status-bar-shown");
    this.refreshMobileStatusBarOffset();
    if (!this.mobileStatusBarObserver) {
      // 导航栏/工具栏挂载、卸载会改变底部占位高度：childList 变化后延迟重算
      // （与 Remotely Save 同款 300ms 等待，取稳定后的计算高度）。
      const appContainer = document.querySelector(".app-container");
      if (appContainer) {
        this.mobileStatusBarObserver = new MutationObserver(() => {
          this.scheduleMobileStatusBarOffsetRefresh();
        });
        this.mobileStatusBarObserver.observe(appContainer, {
          attributes: false,
          childList: true,
          characterData: false,
          subtree: false,
        });
        // 1.16.2 原生底栏的尺寸写在 body 上；它变化时也要重算。
        this.mobileStatusBarObserver.observe(statusBar.ownerDocument.body, {
          attributes: true,
          attributeFilter: ["style", "class"],
        });
      }
    }
    if (!this.mobileStatusBarResizeHandler) {
      this.mobileStatusBarResizeHandler = () =>
        this.scheduleMobileStatusBarOffsetRefresh();
      window.addEventListener("resize", this.mobileStatusBarResizeHandler);
    }
    if (this.mobileStatusBarLayoutRef === null) {
      // 形态切换（含平板↔手机壳体重建）会整体替换 app-container，使上面挂在
      // 旧容器上的 Observer 失联：layout-change 与其并行兜底重算（模拟实测
      // 20261012-225046 实施轮：壳体重建后 margin-bottom 失效即此因）。
      const layoutRef = this.app.workspace.on("layout-change", () => {
        this.scheduleMobileStatusBarOffsetRefresh();
      });
      this.registerEvent(layoutRef);
      this.mobileStatusBarLayoutRef = layoutRef;
    }
  }

  private disableMobileStatusBar(): void {
    // A disable always ends any pending layout-ready retry, even when there is
    // no DOM to restore (Node-side unload tests, abnormal lifecycle).
    this.mobileStatusBarLayoutRetryArmed = false;
    // 无 DOM 环境（Node 侧卸载测试、异常生命周期）：无可还原的样式，直接返回。
    if (typeof document === "undefined") return;
    this.mobileStatusBarObserver?.disconnect();
    this.mobileStatusBarObserver = null;
    if (this.mobileStatusBarLayoutRef !== null) {
      this.app.workspace.offref(this.mobileStatusBarLayoutRef);
      this.mobileStatusBarLayoutRef = null;
    }
    if (this.mobileStatusBarResizeHandler) {
      window.removeEventListener("resize", this.mobileStatusBarResizeHandler);
      this.mobileStatusBarResizeHandler = null;
    }
    if (this.mobileStatusBarRecomputeTimer !== null) {
      compatClearTimeout(this.mobileStatusBarRecomputeTimer);
      this.mobileStatusBarRecomputeTimer = null;
    }
    const statusBar = document.querySelector<HTMLElement>(
      ".is-mobile .app-container .status-bar",
    );
    statusBar?.removeClass("easy-sync-mobile-status-bar-shown");
    // `margin-bottom` 是多词属性，键必须带引号；带引号的具体属性名会被官方 lint
    // 规则（`no-static-styles-assignment`）拦下，故走 DOM 原生的 removeProperty。
    statusBar?.style.removeProperty("margin-bottom");
  }

  private scheduleMobileStatusBarOffsetRefresh(): void {
    if (this.mobileStatusBarRecomputeTimer !== null) {
      compatClearTimeout(this.mobileStatusBarRecomputeTimer);
    }
    this.mobileStatusBarRecomputeTimer = compatSetTimeout(() => {
      this.mobileStatusBarRecomputeTimer = null;
      this.refreshMobileStatusBarOffset();
    }, 300);
  }

  private refreshMobileStatusBarOffset(): void {
    const statusBar = document.querySelector<HTMLElement>(
      ".is-mobile .app-container .status-bar",
    );
    if (!statusBar) return;
    const navbar = document.querySelector<HTMLElement>(".mobile-navbar");
    const navbarStyle = navbar ? window.getComputedStyle(navbar) : null;
    const offset = resolveMobileStatusBarBottomOffset(
      window.getComputedStyle(statusBar.ownerDocument.body).getPropertyValue("--native-toolbar-clearance"),
      statusBar.ownerDocument.body.classList.contains("has-native-chrome"),
      navbarStyle?.display ?? "none",
      navbarStyle?.getPropertyValue("height") ?? "",
    );
    if (offset === null) {
      statusBar.style.removeProperty("margin-bottom");
      return;
    }
    statusBar.style.setProperty("margin-bottom", offset);
  }

  /** Public entry point — 转发到状态栏/Ribbon 控制器（rAF 合并由控制器负责）。 */
  updateStatusBar(): void {
    this.statusRibbonController.updateStatusBar();
  }

  private getRibbonStatus(): RibbonOwnStatus {
    return this.statusRibbonController.getRibbonStatus();
  }

  private async handleRibbonClick(): Promise<void> {
    // F5 口径：初始化等待按活动云端读——WebDAV 不等 OneDrive 的会话恢复；
    // OneDrive 下取值与原直读一致（2026-11-29 串线清理 S1 补漏）。
    if (this.activeCloudReadiness().initializing || !this._stateLoaded) return;
    switch (this.getRibbonStatus()) {
      case "loggedOut":
        this.openPluginSettings();
        return;
      case "ready":
        await this.startManualSync();
        return;
      default:
        await this.activateSyncView();
    }
  }

  openPluginSettings(): void {
    const setting = (this.app as unknown as {
      setting?: { open: () => void; openTabById: (id: string) => void };
    }).setting;
    setting?.open();
    setting?.openTabById(this.manifest.id);
  }

  /** Counterpart of openPluginSettings: leave the settings surface. */
  closePluginSettings(): void {
    const setting = (this.app as unknown as {
      setting?: { close?: () => void };
    }).setting;
    setting?.close?.();
  }

  private showRibbonSuccess(): void {
    this.statusRibbonController.showRibbonSuccess();
  }

  private clearRibbonSuccess(): void {
    this.statusRibbonController.clearRibbonSuccess();
  }

  // ---- SecretStorage wrappers ----
  // Await and propagate the underlying promise (review 2026-09-02 finding ⑦,
  // C13 P1): the previous wrappers fired setSecret/deleteSecret without
  // waiting, so logout's remove→read-back check raced the delete and a write
  // failure stayed silent. Failures now propagate to callers (AuthModule
  // already logs and reports "removal not confirmed" on error).

  private async saveSecret(key: string, value: string): Promise<void> {
    const ss = this.app.secretStorage;
    // A missing SecretStorage must fail the write loudly: silent success made
    // login look complete while the refresh token was never persisted, and
    // the next cold start silently dropped the session (账本 §十三 R6). The
    // read path surfaces the same condition as this error type already.
    if (!ss) {
      throw new AuthError(
        AuthErrorType.SecretStorageUnavailable,
        "SecretStorage is not available",
      );
    }
    // Obsidian's runtime returns a real promise; the shipped type signature
    // still says void. Assert the actual shape so the write still propagates.
    await (ss.setSecret as (id: string, secret: string) => Promise<void>)(key, value);
  }

  private async loadSecret(key: string): Promise<string | null> {
    return this.app.secretStorage?.getSecret(key) ?? null;
  }

  private async removeSecret(key: string): Promise<void> {
    const ss = this.app.secretStorage;
    if (!ss) return;
    // deleteSecret 自宿主 1.11.4 起运行时必有，minAppVersion 1.11.4 下恒走
    // 真删；官方类型仍未收录，调用经本地 cast（原空串回写兜底已退场）。
    await (ss as unknown as { deleteSecret(k: string): Promise<void> }).deleteSecret(key);
  }
}
