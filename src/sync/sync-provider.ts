/**
 * SyncProviderV2 — 同步引擎消费云端客户端的唯一合同。
 *
 * 必填能力组承担运行度量、范围、元数据、文件夹、枚举、传输、变更与控制对象
 * 读取；`profile` 给出静态能力事实；可选能力组承接只有部分提供方拥有的能力。
 * OneDriveClient 与 WebDavProvider 都必须满足本合同，引擎不 import 具体云端。
 *
 * 签名引用的类型一律从既有模块 import（合同数据形状取 `./provider-types`
 * 中性家，client.ts 的 OneDrive 专属类型、obsidian），不 import sync-executor
 * （防环）。client.ts 中未导出的私有返回类型在下方「逐字镜像块」同形声明
 * ——结构相同即可赋值；镜像块与 client.ts 的漂移由文件末尾的编译期防漂移
 * 断言或引擎编译红拦截。
 *
 * 刀 5b 词汇表（2026-11-02，中性概念 ↔ OneDrive 字段映射）：本合同面与
 * 模型层的提供方元数据一律按中性概念声明（types.ts 的零运行时别名，
 * 字段名保留历史名）——
 *   外部条目身份 ExternalItemId ← driveId／parentId／remoteId（实存 driveItem id）
 *   版本令牌 VersionToken ← eTag（If-Match 全链＋三方比较兜底）
 *   内容版本令牌 ContentVersionToken ← cTag（rename/move 不变的次级令牌）
 *   强内容指纹 StrongContentFingerprint ← sha256Hash（逐字节等值证据）
 *   弱内容指纹 WeakContentFingerprint ← quickXorHash（只证不同）
 *   集合状态令牌 ← deltaLink／cursorRevision（换游标不算内容变化）
 *   集合根身份 ← SyncScope.driveId（与条目级历史名 driveId 名同实异）
 */

import type { DataAdapter } from "obsidian";
import type { LanContentHint } from "./lan-content-source";
import type {
  DeltaPageCallback,
  DeltaResponse,
  DriveItem,
  ProviderRunMetricsSummary,
  RemoteItem,
  RemoteItemVersion,
  RemoteMetadataReason,
  RemoteVaultScope,
  TransferProgressCallback,
  UploadResult,
} from "./provider-types";
import type {
  OneDriveClient,
  SharedSyncProtocolBindingProvenObject,
} from "../onedrive/client";
import type { ProviderCapabilities } from "./provider-capabilities";
import type {
  RemoteNamingIssue,
  RemoteNamingPolicy,
} from "./provider-naming-policy";
import type {
  CachedIdentityLedgerObservation,
  RemoteSnapshotManifestReadResult,
  RemoteSnapshotManifestWriteExpected,
} from "./remote-snapshot-cache";

// ---- 逐字镜像块：client.ts 私有类型（未导出，无法 import，同形声明）----

/**
 * 镜像 client.ts 私有 `UploadProgressCallback`；普通回调仍可赋值，可选的载荷窗口开关见下。
 */
type UploadProgressCallback = TransferProgressCallback;

/** 镜像 client.ts 私有 `DownloadToPathResult`。 */
interface DownloadToPathResult {
  size: number;
  hash: string;
}

/** 镜像 client.ts 私有 `SharedSyncProtocolControlObject`。 */
interface SharedSyncProtocolControlObject {
  id: string;
  eTag: string;
  content: string;
}

/** 镜像 client.ts 私有 `SharedSyncProtocolObjectsObservation`。 */
interface SharedSyncProtocolObjectsObservation {
  v2: SharedSyncProtocolControlObject | null;
  v3:
    | SharedSyncProtocolControlObject
    | SharedSyncProtocolBindingProvenObject
    | null;
}/** ProviderRuntimeGroup：必填能力组。轮次取消与网络度量；finishRunMetrics 的摘要只进诊断。 */
export interface ProviderRuntimeGroup {
  // ---- 运行度量与中断 ----
  setAbortSignal(signal: AbortSignal | null): void;
  beginRunMetrics(): void;
  finishRunMetrics(): ProviderRunMetricsSummary | null;
}

/** ProviderScopeGroup：必填能力组。远端根身份生命周期；downloadBaseline 是 V1 历史路径，保留。 */
export interface ProviderScopeGroup {
  // ---- Vault 范围生命周期 ----
  initVaultScope(
    vaultName: string,
    options?: { createMissing?: boolean },
  ): Promise<RemoteVaultScope>;
  restoreVaultScope(
    vaultName: string,
    scope: RemoteVaultScope,
    deltaLink: string,
  ): boolean;
  restoreVaultScopeByIdentity(
    vaultName: string,
    scope: RemoteVaultScope,
    options?: { allowCaseOnlyVaultName?: boolean }): Promise<RemoteVaultScope>;
  invalidateVaultScope(vaultName: string): void;
  isDeltaLinkForVault(vaultName: string, deltaLink: string): boolean;
  downloadBaseline(vaultName: string): Promise<string | null>;
}

/** ProviderMetadataGroup：必填能力组。单条／批量／子项／版本／回收站读取；WebDAV 的版本返回空、恢复抛 capability-missing，语义不变。 */
export interface ProviderMetadataGroup {
  // ---- 元数据读 ----
  getRemoteItemMetadata(
    vaultName: string,
    itemPath: string,
  ): Promise<RemoteItem | null>;
  getDriveItemMetadataById(
    driveItemId: string,
    metadataReason?: RemoteMetadataReason,
  ): Promise<DriveItem | null>;
  getFileMetadata(
    vaultName: string,
    filePath: string,
    metadataReason?: RemoteMetadataReason,
  ): Promise<{
    eTag: string;
    cTag: string;
    size: number;
    sha256Hash?: string;
    quickXorHash?: string;
    downloadUrl?: string;
    driveId: string;
    parentId?: string;
    mtime: number;
  } | null>;
  getFileMetadataByPaths(
    vaultName: string,
    filePaths: readonly string[],
    metadataReason?: RemoteMetadataReason,
    options?: { chunkConcurrency?: number },
  ): Promise<Map<string, DriveItem | null>>;
  listFolderChildrenById(driveItemId: string): Promise<DriveItem[]>;
  listRemoteItemVersionsById(
    driveItemId: string,
    metadataReason?: RemoteMetadataReason,
  ): Promise<RemoteItemVersion[]>;
  restoreDeletedRemoteItemById(driveItemId: string): Promise<void>;
}

/** ProviderFoldersGroup：必填能力组。建夹原语。 */
export interface ProviderFoldersGroup {
  // ---- 文件夹创建 ----
  createFolderPath(
    vaultName: string,
    folderPath: string,
  ): Promise<DriveItem | null>;
  createFolderByParentId(
    parentDriveItemId: string,
    name: string,
  ): Promise<DriveItem>;
}

/** ProviderEnumerationGroup：必填能力组。增量／全量枚举；分页回调与游标由 profile.changeFeed 决定。 */
export interface ProviderEnumerationGroup {
  // ---- Delta 与全量扫描 ----
  getDelta(
    vaultName: string,
    deltaToken?: string,
    onPage?: DeltaPageCallback,
  ): Promise<DeltaResponse>;
  getDeltaByFolderId(
    folderId: string,
    deltaToken?: string,
    onPage?: DeltaPageCallback,
  ): Promise<DeltaResponse>;
  fullScan(vaultName: string): Promise<DriveItem[]>;
}

/** ProviderTransferGroup：必填能力组。核心上传下载与每轮下载策略；分片上传仍是提供方内部策略。 */
export interface ProviderTransferGroup {
  // ---- 传输 ----
  uploadFile(
    vaultName: string,
    filePath: string,
    content: ArrayBuffer,
    onProgress?: UploadProgressCallback,
    eTag?: string,
    driveItemId?: string,
  ): Promise<UploadResult>;
  downloadFile(
    vaultName: string,
    filePath: string,
    downloadUrl?: string,
    driveItemId?: string,
    fileSize?: number,
    onProgress?: TransferProgressCallback,
  ): Promise<ArrayBuffer>;
  downloadFileToPath(
    vaultName: string,
    filePath: string,
    localPath: string,
    adapter: DataAdapter,
    downloadUrl?: string,
    driveItemId?: string,
    fileSize?: number,
    expectedSha256?: string,
    onProgress?: TransferProgressCallback,
  ): Promise<DownloadToPathResult>;
  // ---- 下载策略（每轮提示） ----
  resetDownloadStrategy(): void;
  hasDegradedDownloadPathThisRound(): boolean;
}

/** ProviderMutationsGroup：必填能力组。删除／改名／移动原语。 */
export interface ProviderMutationsGroup {
  deleteItem(
    vaultName: string,
    itemPath: string,
    matchTag?: string,
    driveItemId?: string,
    /** WebDAV 轻量档：已知为文件时可跳过删除前后 stat（2026-12-26.04 S2）。 */
    kind?: "file" | "collection",
  ): Promise<void>;
  renameItem(
    _vaultName: string,
    _oldPath: string,
    newPath: string,
    driveItemId: string,
    eTag: string,
  ): Promise<DriveItem>;
  moveItemById(
    driveItemId: string,
    eTag: string,
    newName: string,
    newParentId: string, kind?: "file" | "collection",
  ): Promise<DriveItem>;
}

/** ProviderControlObjectsGroup：必填能力组。共享同步协议画像读取；写面见可选组 protocolWrites。 */
export interface ProviderControlObjectsGroup {
  // ---- 共享同步协议画像 ----
  readSharedSyncProtocolObjects(
    vaultName: string,
    expectedV3Slot?: { id: string; eTag: string },
  ): Promise<SharedSyncProtocolObjectsObservation>;
}

/** 条目身份是否在改名／移动后保持不变。 */
export type ProviderIdentityMode = "stable-id" | "path";

/** 列举是服务端游标还是全量扫描。 */
export type ProviderChangeFeed = "cursor" | "full-scan";

/** 文件级移动原语形态；none 时路径身份拆解不启用。 */
export type ProviderFileMove = "by-id" | "by-path" | "none";

/** 命名策略类型的事实源在 `provider-naming-policy`；此处再导出保持合同面。 */
export type { RemoteNamingIssue, RemoteNamingPolicy };

/**
 * 提供方静态能力面（唯一事实）。
 *
 * identity／changeFeed／conditionalDelete／singlePutLimitBytes／fileMove／
 * byteSignal 由原始探针事实 {@link ProviderProfile.capabilities} 派生。
 * `capabilities` 是能力事实唯一的合同口：执行器诊断也读它，不再在
 * `ProviderDiagnosticsGroup` 重复声明一份。
 * WebDAV 的 conditionalDelete／singlePutLimitBytes 必须每次现算，不缓存探针。
 */
export interface ProviderProfile {
  readonly identity: ProviderIdentityMode;
  readonly changeFeed: ProviderChangeFeed;
  readonly conditionalDelete: boolean;
  readonly singlePutLimitBytes?: number;
  readonly fileMove: ProviderFileMove;
  readonly naming?: RemoteNamingPolicy;
  readonly byteSignal: "incremental" | "whole-body";
  readonly capabilities: ProviderCapabilities;
  /**
   * 轻量档自动冲突处理（DECISIONS 2026-12-26.04 S5）：`keep-both` 时普通
   * 双边冲突自动保留两份继续、删除类冲突按留底后继续；未设置＝既有手动处理。
   * 目前仅 WebDAV 默认档声明；OneDrive 不声明，行为零变化。
   */
  readonly automaticConflictHandling?: "keep-both";
}

/** bootstrap 可选组：cloud bootstrap V2 的 4 个方法。 */
export interface ProviderBootstrapGroup {
  readCloudBootstrapV2(
    vaultName: string,
  ): Promise<{ id: string; eTag: string; content: string } | null>;
  readCloudBootstrapV2ById(
    id: string,
  ): Promise<{ id: string; eTag: string; content: string }>;
  createCloudBootstrapV2(
    vaultName: string,
    content: string,
  ): Promise<{ id: string; eTag: string }>;
  updateCloudBootstrapV2(
    id: string,
    eTag: string,
    content: string,
  ): Promise<{ id: string; eTag: string }>;
}

/** protocolWrites 可选组：共享同步协议 V2/V3 写面。 */
export interface ProviderProtocolWritesGroup {
  readSharedSyncProtocolV2ById(
    id: string,
  ): Promise<{ id: string; eTag: string; content: string }>;
  createSharedSyncProtocolV2(
    vaultName: string,
    content: string,
  ): Promise<{ id: string; eTag: string }>;
  overwriteSharedSyncProtocolV2(
    id: string,
    eTag: string,
    content: string,
  ): Promise<{ id: string; eTag: string }>;
  readSharedSyncProtocolV3ById(
    id: string,
  ): Promise<{ id: string; eTag: string; content: string }>;
  createSharedSyncProtocolV3(
    vaultName: string,
    content: string,
  ): Promise<{ id: string; eTag: string }>;
  readonly reuseVerifiedCreateObservation: boolean;
}

/** fastPath 可选组：WebDAV manifest 快路径（OneDrive/S3 不挂）。 */
export interface ProviderFastPathGroup {
  readRemoteSnapshotManifest(
    vaultName: string,
    ifNoneMatch?: string,
  ): Promise<RemoteSnapshotManifestReadResult>;
  writeRemoteSnapshotManifest(
    vaultName: string,
    content: string,
    expected: RemoteSnapshotManifestWriteExpected,
  ): Promise<{ eTag: string }>;
  applyIdentityObservation(
    observation: CachedIdentityLedgerObservation | null,
  ): void;
  lastIdentityObservation(): CachedIdentityLedgerObservation | null;
  scanFolders(
    vaultName: string,
    folderPaths: readonly string[],
  ): Promise<DriveItem[]>;
}

/** identityLedger 可选组：跨设备改名识别（仅 WebDAV）。 */
export interface ProviderIdentityLedgerGroup {
  readVerifiedIdentityLedger(): Promise<Record<string, string> | null>;
  readonly identityLedgerConfirmed: boolean;
  setIdentityLedgerTrust(trusted: boolean): void;
  readIdentityLedgerForTrust(): Promise<CachedIdentityLedgerObservation>;
}

/** batchMetadata 可选组：$batch 元数据刷新（仅 OneDrive）。 */
export interface ProviderBatchMetadataGroup {
  getDriveItemMetadataByIds(
    driveItemIds: readonly string[],
    metadataReason?: RemoteMetadataReason,
    options?: {
      onChunkResolved?: (
        resolved: ReadonlyMap<string, DriveItem | null>,
      ) => void;
    },
  ): Promise<Map<string, DriveItem | null>>;
}

/** resumableDownload 可选组：桌面大文件续传。 */
export interface ProviderResumableDownloadGroup {
  downloadToPath(
    vaultName: string,
    filePath: string,
    localPath: string,
    adapter: DataAdapter,
    downloadUrl?: string,
    driveItemId?: string,
    fileSize?: number,
    expectedSha256?: string,
    onProgress?: TransferProgressCallback,
    shouldContinue?: () => boolean,
  ): Promise<DownloadToPathResult>;
  /**
   * 成功落位后清理 provider 在成功返回时保留的续传侧车（`.resume.json`）。
   * `.part` 由执行器提交门消费／清理，这里只删侧车；清理失败不得升级为主失败，
   * 陈旧侧车下次会被 provider 的 reset 路径清掉。
   */
  cleanupResumeSidecar?(localPath: string, adapter: DataAdapter): Promise<void>;
}

/**
 * lanTransfer 可选组：执行器在传输计划项时使用的 S4 局域网下载能力。
 *
 * 与 LAN 运行时控制面（`LanRuntimeCarrierPort`：安装内容源、推送开关与诊断、
 * 预取、读发送门所需的远端 ETag）有意分开：前者由同步执行器按文件调用，后者
 * 由运行时控制器在 provider 外部接线。两面成员不重叠，不合并进同一个合同。
 */
export interface ProviderLanTransferGroup {
  shouldAttempt(fileSize: number): boolean;
  downloadWithLan(
    vaultName: string,
    filePath: string,
    downloadUrl: string | undefined,
    driveItemId: string | undefined,
    fileSize: number,
    onProgress: TransferProgressCallback | undefined,
    lanHint: LanContentHint,
  ): Promise<ArrayBuffer>;
  downloadToPathWithLan(
    vaultName: string,
    filePath: string,
    localPath: string,
    adapter: DataAdapter,
    downloadUrl: string | undefined,
    driveItemId: string | undefined,
    fileSize: number,
    expectedSha256: string | undefined,
    onProgress: TransferProgressCallback | undefined,
    lanHint: LanContentHint,
  ): Promise<DownloadToPathResult>;
}

/**
 * diagnostics 可选组：WebDAV 请求／列表／重试读数（只进诊断）。
 *
 * 能力快照从 `profile.capabilities` 取；这里不再重复携带第二份能力字段。
 */
export interface ProviderDiagnosticsGroup {
  roundStats(): {
    requests: { total: number; byMethod: Record<string, number> };
    listings: { calls: number; maxPages: number };
    retries: number;
    status: {
      network: number;
      rateLimited: number;
      server: number;
      locked: number;
    };
    /** 本轮实测选定的写入前置条件原语（只有 WebDAV 提供；只进诊断）。 */
    writeStrategies?: {
      update: string | null;
      delete: string | null;
    };
  };
}

/** One vault folder and whether it carries an EasySync protocol slot. */
export interface ObservedVaultDirectory {
  id: string;
  /** User-facing name after resolving a legacy literal percent-encoded folder. */
  displayName: string;
  /** The folder contains an EasySync protocol slot. */
  live: boolean;
}

/**
 * Read-only result of looking for EasySync repositories. The provider may use
 * its exact-name fast path and skip probing unrelated folders; `listing-missing`
 * means the vault list stayed 404 after its retry and only the exact probe is
 * known. `complete` carries every vault folder so callers do not need a second
 * listing to answer a different part of the same question.
 */
export type VaultRepositoryInventory =
  | { kind: "exact-live" }
  | {
      kind: "complete";
      exactProbe: "absent" | "unknown";
      directories: ObservedVaultDirectory[];
    }
  | { kind: "listing-missing"; exactProbe: "absent" | "unknown" };

/** Result of creating a new vault folder without adopting an existing winner. */
export type FreshVaultScopeResult =
  | { kind: "created"; scope: RemoteVaultScope }
  | { kind: "name-taken" };

/**
 * Vault-name registry optional group (only providers with stable vault
 * identity support cloud repository-name following). The methods are the
 * narrow primitive surface the rename coordinator needs; they do not decide
 * when a name may change.
 */
export interface ProviderVaultNamingGroup {
  /** Read the shared registry with its conditional-write version. */
  readVaultNameRegistry(): Promise<
    { id: string; eTag: string; content: string } | null
  >;
  /** Create the registry file after ensuring its two parent folders exist. */
  createVaultNameRegistry(content: string): Promise<{ id: string; eTag: string }>;
  /** Replace the registry only if its eTag still matches. */
  updateVaultNameRegistry(
    id: string,
    eTag: string,
    content: string,
  ): Promise<{ id: string; eTag: string }>;
  /** Enumerate vault folders (excludes the registry control folder). */
  listVaultDirectories(): Promise<DriveItem[]>;
  /** Probe an exact-name repository without listing: `absent` covers a 404 or
   *  a directory without a v2/v3 protocol slot; other failures are `unknown`. */
  probeLiveRepositoryForVaultName(name: string): Promise<"live" | "absent" | "unknown">;
  /** Read the repository-name facts once for the first-sync admission. */
  observeVaultRepositories(vaultName: string): Promise<VaultRepositoryInventory>;
  /** Create a fresh vault folder create-only. A name collision is `name-taken`,
   *  never an existing folder adopted as the caller's repository. */
  createFreshVaultScope(vaultName: string): Promise<FreshVaultScopeResult>;
}

/** 可选能力组属性；v2 合同由 SyncProviderV2 以此并存。 */
export interface ProviderOptionalGroups {
  readonly bootstrap?: ProviderBootstrapGroup;
  readonly protocolWrites?: ProviderProtocolWritesGroup;
  readonly fastPath?: ProviderFastPathGroup;
  readonly identityLedger?: ProviderIdentityLedgerGroup;
  readonly batchMetadata?: ProviderBatchMetadataGroup;
  readonly resumableDownload?: ProviderResumableDownloadGroup;
  readonly lanTransfer?: ProviderLanTransferGroup;
  readonly diagnostics?: ProviderDiagnosticsGroup;
  readonly vaultNaming?: ProviderVaultNamingGroup;
}

/**
 * 同步引擎对云端客户端的唯一消费合同。
 *
 * 必填能力组 + 静态 `profile` + 可选能力组；旧扁平接口与旧方法名已完成
 * 一版兼容窗口并退场，不再保留第二份合同视图。
 */
export interface SyncProviderV2
  extends ProviderRuntimeGroup, ProviderScopeGroup, ProviderMetadataGroup,
    ProviderFoldersGroup, ProviderEnumerationGroup, ProviderTransferGroup,
    ProviderMutationsGroup, ProviderControlObjectsGroup,
    ProviderOptionalGroups {
  readonly profile: ProviderProfile;
}


// ---- 编译期防漂移断言 ----
// OneDriveClient 必须持续可赋值给 SyncProviderV2：任一合同方法在 client.ts
// 漂移（改名、参数、可选性、返回类型）时，下面的值级赋值编译红。纯类型级
// 检查：不构造实例，运行期只有一个常量布尔，零行为。刻意不导出——防漂移
// 检查只属于本文件，export-surface 门也要求导出必须有文件外引用。
type OneDriveClientImplementsSyncProvider = OneDriveClient extends SyncProviderV2
  ? true
  : never;
const oneDriveClientImplementsSyncProvider: OneDriveClientImplementsSyncProvider =
  true;
// 断言常量只在本文件消费（防漂移检查不外泄成导出面）；void 保持零运行时行为。
void oneDriveClientImplementsSyncProvider;
// capabilities 必须是必填属性：写成可选会让 OneDrive 漏声明也通过合同检查，
// 因为 `ProviderCapabilities | undefined` 会让 `undefined extends ...` 成立。
type SyncProviderCapabilitiesRequired =
  undefined extends SyncProviderV2["profile"]["capabilities"] ? never : true;
const syncProviderCapabilitiesRequired: SyncProviderCapabilitiesRequired = true;
void syncProviderCapabilitiesRequired;
