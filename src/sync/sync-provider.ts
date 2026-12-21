/**
 * SyncProvider — 重构刀 5a 插座（零行为）。
 *
 * 把同步引擎（SyncExecutor 及其从引擎接收客户端的辅助模块）对 OneDrive
 * 客户端的消费面收拢成一个结构化接口：引擎字段 `onedrive` 的类型从
 * `OneDriveClient` 放宽为 `SyncProvider`，全部 `this.onedrive.*` 调用点、
 * 方法体、日志与字符串一字不动；构造点（src/main.ts）继续传入同一个
 * OneDriveClient 实例，结构化类型天然满足。OneDrive 行为零变化。
 *
 * 刀 5b（持久化中性化）开工时，本接口是待中性化的合同面：方法集与签名
 * 逐字复制自 OneDriveClient 的对应公开方法（含参数名、可选性、返回类型）。
 *
 * 刀 7.1 起合同分为两层类型视图：
 * - `SyncProvider`（v1 扁平接口，旧名并存一个版本）：43 个方法（34 个必填
 *   按 8 个必填组 extends，9 个可选）与 1 个只读属性平铺；
 * - `SyncProviderV2`（执行器已按此类型接收 provider）：在上述表面之上增加
 *   `profile`、8 个可选能力组与 3 个中性元数据别名；旧方法名保留一个版本。
 *
 * 未收拢进本合同的能力（共享协议 V2/V3 写面、`getDriveItemMetadataByIds`
 * 批量探针、身份账本、WebDAV 快路径／诊断、RS 迁移专用方法）在 7.1 只以
 * 可选组类型出现；运行时实现与调用点迁移在 7.3／7.4。
 *
 * 签名引用的类型一律从既有模块 import（合同数据形状取 `./provider-types`
 * 中性家（2026-11-29 S3-C2 迁入；onedrive/types 经 re-export 兼容历史调用
 * 面）、client.ts 的 OneDrive 专属类型、obsidian），不 import sync-executor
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
  DriveItemVersion,
  OneDriveMetadataReason,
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
}/** ProviderRuntimeGroup：必填能力组（v2 由 SyncProvider extends）。轮次取消与网络度量；finishRunMetrics 的摘要只进诊断。 */
export interface ProviderRuntimeGroup {
  // ---- 运行度量与中断 ----
  setAbortSignal(signal: AbortSignal | null): void;
  beginRunMetrics(): void;
  finishRunMetrics(): ProviderRunMetricsSummary | null;
}

/** ProviderScopeGroup：必填能力组（v2 由 SyncProvider extends）。远端根身份生命周期；downloadBaseline 是 V1 历史路径，保留。 */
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
  ): Promise<RemoteVaultScope>;
  invalidateVaultScope(vaultName: string): void;
  isDeltaLinkForVault(vaultName: string, deltaLink: string): boolean;
  downloadBaseline(vaultName: string): Promise<string | null>;
}

/** ProviderMetadataGroup：必填能力组（v2 由 SyncProvider extends）。单条／批量／子项／版本／回收站读取；WebDAV 的版本返回空、恢复抛 capability-missing，语义不变。 */
export interface ProviderMetadataGroup {
  // ---- 元数据读 ----
  /** @deprecated 使用 `getRemoteItemMetadata`；本名保留委托一个版本。 */
  getDriveItemMetadata(
    vaultName: string,
    itemPath: string,
  ): Promise<DriveItem | null>;
  getDriveItemMetadataById(
    driveItemId: string,
    metadataReason?: OneDriveMetadataReason,
  ): Promise<DriveItem | null>;
  getFileMetadata(
    vaultName: string,
    filePath: string,
    metadataReason?: OneDriveMetadataReason,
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
    metadataReason?: OneDriveMetadataReason,
    options?: { chunkConcurrency?: number },
  ): Promise<Map<string, DriveItem | null>>;
  listFolderChildrenById(driveItemId: string): Promise<DriveItem[]>;
  /** @deprecated 使用 `listRemoteItemVersionsById`；本名保留委托一个版本。 */
  listDriveItemVersionsById(
    driveItemId: string,
    metadataReason?: OneDriveMetadataReason,
  ): Promise<DriveItemVersion[]>;
  /** @deprecated 使用 `restoreDeletedRemoteItemById`；本名保留委托一个版本。 */
  restoreDeletedDriveItemById(driveItemId: string): Promise<void>;
}

/** ProviderFoldersGroup：必填能力组（v2 由 SyncProvider extends）。建夹原语。 */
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

/** ProviderEnumerationGroup：必填能力组（v2 由 SyncProvider extends）。增量／全量枚举；分页回调与游标由 profile.changeFeed 决定。 */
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

/** ProviderTransferGroup：必填能力组（v2 由 SyncProvider extends）。核心上传下载与每轮下载策略；分片上传仍是提供方内部策略。 */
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

/** ProviderMutationsGroup：必填能力组（v2 由 SyncProvider extends）。删除／改名／移动原语。 */
export interface ProviderMutationsGroup {
  deleteItem(
    vaultName: string,
    itemPath: string,
    matchTag?: string,
    driveItemId?: string,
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
    newParentId: string,
  ): Promise<DriveItem>;
}

/** ProviderControlObjectsGroup：必填能力组（v2 由 SyncProvider extends）。共享同步协议画像读取；写面见可选组 protocolWrites。 */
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
 * byteSignal 取代今天的 14 位能力表读取；capabilities 只留给提供方自述与诊断。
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
    metadataReason?: OneDriveMetadataReason,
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
}

/** lanTransfer 可选组：S4 局域网优先传输。 */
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

/** diagnostics 可选组：WebDAV 请求／列表／重试读数（只进诊断）。 */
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
  };
  readonly capabilities: ProviderCapabilities;
}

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
 * 同步引擎对云端客户端的消费合同（v1 扁平接口，旧名并存一个版本）。
 *
 * 43 个方法（34 个必填＋9 个可选）与 1 个只读属性的名字与签名逐字保持；
 * 必填方法已按能力组拆成 extends，可选方法与属性仍平铺在接口上，供现有
 * provider／mock 结构化赋值。v2 的可选组属性、profile 与中性元数据别名见
 * SyncProviderV2。
 */
export interface SyncProvider
  extends ProviderRuntimeGroup, ProviderScopeGroup, ProviderMetadataGroup,
    ProviderFoldersGroup, ProviderEnumerationGroup, ProviderTransferGroup,
    ProviderMutationsGroup, ProviderControlObjectsGroup {
  // ---- 能力声明（静态事实；无 I/O、无 await、无每轮参数） ----
  /** 本提供方的能力声明；B1 起为必填只读属性，引擎在后续行为切片才读取。 */
  readonly capabilities: ProviderCapabilities;
  // ---- Cloud Bootstrap V2 ----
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
  /**
   * 桌面大文件的可续传下载（W6 C3，2026-11-29）：`localPath` 就是 `.part`
   * 载体——成功时整文件落在 `localPath`，失败时保留已完成的块供下一轮续；
   * 语义与 `WebDavProvider.downloadFileResumableToPath` 一致。仅桌面 W6 用，
   * 移动端不调用（手机仍是单流整包）；OneDrive／S3 不实现。
   */
  downloadFileResumableToPath?(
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
  /** S4: true only when the user switch, an installed source and the
   *  per-file threshold all allow an attempt. The executor uses this before
   *  building any LAN hint, so default-off downloads keep the exact cloud
   *  call shape. */
  shouldAttemptLan?(fileSize: number): boolean;
  /** S2a optional LAN-first variants. Providers that do not implement them
   *  keep the unchanged cloud methods; the executor only calls them when a
   *  remote sha256 hint exists. */
  downloadFileWithLan?(
    vaultName: string,
    filePath: string,
    downloadUrl: string | undefined,
    driveItemId: string | undefined,
    fileSize: number,
    onProgress: TransferProgressCallback | undefined,
    lanHint: LanContentHint,
  ): Promise<ArrayBuffer>;
  downloadFileToPathWithLan?(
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
  // ---- WebDAV 远端快照 manifest（可选；OneDrive/S3 不实现） ----
  /** 条件读取 manifest；304/404 都是正常结果，调用方回退完整扫描。 */
  readRemoteSnapshotManifest?(
    vaultName: string,
    ifNoneMatch?: string,
  ): Promise<RemoteSnapshotManifestReadResult>;
  /** 条件创建/更新 manifest；失败由调用方失效缓存，不阻塞用户内容。 */
  writeRemoteSnapshotManifest?(
    vaultName: string,
    content: string,
    expected: RemoteSnapshotManifestWriteExpected,
  ): Promise<{ eTag: string }>;
  /** 安装/清除本轮 manifest 快速路径的 identity 观察。 */
  applyRemoteSnapshotFastPathIdentityObservation?(
    observation: CachedIdentityLedgerObservation | null,
  ): void;
  /** 轮末 manifest 发布读取上一轮真实 identity 观察。 */
  getLastIdentityLedgerObservation?(): CachedIdentityLedgerObservation | null;
  /**
   * WebDAV 增量目录 diff：只列给定相对目录的直接子项。根目录 404 仍按根缺失
   * fail-closed；子目录 404（发布后刚被删除）返回空。未实现时不做局部扫描。
   */
  scanWebDavFolders?(
    vaultName: string,
    folderPaths: readonly string[],
  ): Promise<DriveItem[]>;
}

/**
 * 合同 v2 的类型形状（7.1 起定义；7.6 增加中性元数据别名）。
 *
 * 必填组继承 v1；新增静态 profile、8 个可选能力组与 3 个中性元数据别名。
 * v1 的旧方法名至少并存一个版本。
 */
export interface SyncProviderV2 extends SyncProvider, ProviderOptionalGroups {
  readonly profile: ProviderProfile;
  /** 中性元数据别名（7.6）；旧名保留 deprecated 委托，实现不得出现两套。 */
  getRemoteItemMetadata(
    vaultName: string,
    itemPath: string,
  ): Promise<RemoteItem | null>;
  listRemoteItemVersionsById(
    driveItemId: string,
    metadataReason?: RemoteMetadataReason,
  ): Promise<RemoteItemVersion[]>;
  restoreDeletedRemoteItemById(driveItemId: string): Promise<void>;
}


// ---- 编译期防漂移断言 ----
// OneDriveClient 必须持续可赋值给 SyncProvider：任一被收拢方法在 client.ts
// 漂移（改名、参数、可选性、返回类型）时，下面的值级赋值编译红。纯类型级
// 检查：不构造实例，运行期只有一个常量布尔，零行为。刻意不导出——防漂移
// 检查只属于本文件，export-surface 门也要求导出必须有文件外引用。
type OneDriveClientImplementsSyncProvider = OneDriveClient extends SyncProvider
  ? true
  : never;
const oneDriveClientImplementsSyncProvider: OneDriveClientImplementsSyncProvider =
  true;
// 断言常量只在本文件消费（防漂移检查不外泄成导出面）；void 保持零运行时行为。
void oneDriveClientImplementsSyncProvider;
// capabilities 必须是必填属性：写成可选会让 OneDrive 漏声明也通过合同检查，
// 因为 `ProviderCapabilities | undefined` 会让 `undefined extends ...` 成立。
type SyncProviderCapabilitiesRequired =
  undefined extends SyncProvider["capabilities"] ? never : true;
const syncProviderCapabilitiesRequired: SyncProviderCapabilitiesRequired = true;
void syncProviderCapabilitiesRequired;
