/**
 * SyncProviderV2 合同的数据形状（provider-neutral 家，2026-11-29 迁入）。
 *
 * 这些形状由引擎↔云端唯一插座（`sync-provider.ts`）消费，OneDrive、WebDAV、
 * S3 三个实现各自映射：字段语义是「引擎需要的远端事实」，不再住在 OneDrive
 * 模块里（先例＝B3 的 `remote/errors`）。历史调用面经由 `onedrive/types.ts`
 * 与 `onedrive/client.ts` 的 re-export 保持兼容；新代码直接从本模块取。
 *
 * 形状本身逐字未改：字段是 Graph 词表（driveItem／delta／eTag），改词表属于
 * 另一轮合同演进，不属于搬家刀。
 */

/** Identity set: user, application, or device that performed an action. */
interface IdentitySet {
  user?: { id?: string; displayName?: string };
  application?: { id?: string; displayName?: string };
  device?: { id?: string; displayName?: string };
}

/** OneDrive driveItem (file or folder metadata) */
export interface DriveItem {
  id: string;
  name: string;
  size?: number;
  file?: {
    mimeType?: string;
    hashes?: {
      quickXorHash?: string;
      sha1Hash?: string;
      sha256Hash?: string;
    };
  };
  folder?: { childCount?: number };
  parentReference?: {
    driveId?: string;
    id?: string;
    path?: string;
  };
  lastModifiedDateTime?: string;
  createdDateTime?: string;
  /** Identity that last modified the item (user, app, or device). Server-authoritative. */
  lastModifiedBy?: IdentitySet;
  /** Identity that created the item. */
  createdBy?: IdentitySet;
  eTag?: string;
  cTag?: string;
  /** App Folder special folder marker */
  specialFolder?: { name?: string };
  /** Download URL for file content */
  "@microsoft.graph.downloadUrl"?: string;
  /** Delta token for change tracking */
  "@odata.deltaLink"?: string;
  "@odata.nextLink"?: string;
  /** Deleted marker in delta responses */
  deleted?: { state?: string };
}

/** 中性名（刀 7 7.6）；字段与历史 `DriveItem` 逐字相同。 */
export type RemoteItem = DriveItem;

/** Delta query response */
export interface DeltaResponse {
  value: DriveItem[];
  "@odata.deltaLink"?: string;
  "@odata.nextLink"?: string;
}

/**
 * One retained version of a driveItem (Graph driveItemVersion).
 *
 * Read-only forensic surface: OneDrive does not preserve complete metadata for
 * previous versions, version creation is service/configuration dependent (it
 * may happen per edit, per save, manually, or never), and retention is bounded
 * by service/admin settings — so an empty list is a legitimate answer and
 * `lastModifiedBy` only reaches account/application level, never the device.
 */
export interface DriveItemVersion {
  id: string;
  size?: number;
  lastModifiedDateTime?: string;
  lastModifiedBy?: IdentitySet;
  /** Pre-authorized URL that downloads *this version's* content directly
   *  (present on every retained version in the 2026-10-19 field probe; it is
   *  a one-shot credential, not a stable identity — never persist it). */
  "@microsoft.graph.downloadUrl"?: string;
}

/** 中性名（刀 7 7.6）；字段与历史 `DriveItemVersion` 逐字相同。 */
export type RemoteItemVersion = DriveItemVersion;

/**
 * One settled page of a delta enumeration (join 弱网「稍后重试」案C,
 * 2026-09-19). Delivered to the caller right after the page lands so the
 * enumeration checkpoint can be persisted before the next page is requested.
 */
export interface DeltaPageSnapshot {
  url: string;
  values: DriveItem[];
  deltaLink?: string;
  nextLink?: string;
}

export type DeltaPageCallback = (
  page: DeltaPageSnapshot,
) => void | Promise<void>;

/**
 * 传输进度回调：字节位置给界面；可选的 `setPayloadActive` 是同一传输的
 * 载荷窗口开关。提供方在真正发/收文件字节的请求开始前调用 `true`，该请求
 * 结算（成功或失败）后调用 `false`；重试退避、建父目录、会话创建、回读等
 * 不移动载荷的等待留在 `false` 段。没有该方法的旧回调保持原语义：首个
 * 进度回调开表，调用结算时闭表。
 */
export type TransferProgressCallback = ((
  downloaded: number,
  total: number,
) => void) & {
  setPayloadActive?: (active: boolean) => void;
};

/** Stable Graph identities that define the remote side of one vault. */
export interface RemoteVaultScope {
  driveId: string;
  vaultFolderId: string;
  filesRootId: string;
}

/** Read-only scan result for a Remotely Save repository that pairs with one
 *  vault by exact directory name (layout probe-verified 2026-09/10: the RS
 *  app folder holds one directory per vault, named after the vault). */
export interface RemotelySaveRepositoryLocation {
  driveId: string;
  appsContainerId: string;
  remotelySaveDirId: string;
  vaultDirId: string;
}

/** Upload response for small file PUT */
export interface UploadResult {
  id: string;
  name: string;
  size: number;
  eTag?: string;
  cTag?: string;
  lastModifiedDateTime?: string;
  parentReference?: DriveItem["parentReference"];
}

/** Why one metadata read happened (batch refresh sites tag their reads so
 *  metrics and caches can tell a version-verify from a downloadUrl refresh).
 *  Provider-neutral vocabulary living in the contract; implementations that
 *  cannot distinguish reasons accept and ignore it. */
export type OneDriveMetadataReason =
  | "downloadUrlRefresh"
  | "downloadVersionVerify"
  | "contentVerificationRefresh"
  | "blockedRecoveryVersionHistory"
  | "other";

/** 中性名（刀 7 7.6）；字符串值与历史 `OneDriveMetadataReason` 相同。 */
export type RemoteMetadataReason = OneDriveMetadataReason;

/** 运行度量的端点分类（诊断 JSON 的历史键名不变）。 */
type ProviderRunMetricsEndpointCategory =
  | "metadata"
  | "delta"
  | "simpleUpload"
  | "uploadSessionCreate"
  | "uploadSessionChunk"
  | "uploadSessionStatus"
  | "uploadSessionCancel"
  | "downloadUrl"
  | "contentFallback";

/** 运行度量的请求状态分类（诊断 JSON 的历史键名不变）。 */
type ProviderRunMetricsAttemptStatusCategory =
  | "success"
  | "cancelled"
  | "auth"
  | "forbidden"
  | "notFound"
  | "conflict"
  | "precondition"
  | "rangeNotSatisfiable"
  | "rateLimited"
  | "insufficientStorage"
  | "serverError"
  | "network"
  | "unknown";

interface ProviderMetadataReasonRunMetrics {
  attempts: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  elapsedMs: number;
}

interface ProviderEndpointRunMetrics {
  attempts: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  elapsedMs: number;
  effectiveBytes: number;
  failedBytes: number;
  retriedBytes: number;
  peakConcurrency: number;
  statusCategories: Partial<Record<ProviderRunMetricsAttemptStatusCategory, number>>;
}

/** 一轮网络与传输度量摘要（刀 7 7.6 中性名）；字段与诊断 JSON 形状不变。 */
export interface ProviderRunMetricsSummary {
  schemaVersion: 2;
  tokenAcquisition: {
    attempts: number;
    elapsedMs: number;
    maxElapsedMs: number;
  };
  totals: Omit<ProviderEndpointRunMetrics, "statusCategories">;
  endpoints: Partial<
    Record<ProviderRunMetricsEndpointCategory, ProviderEndpointRunMetrics>
  >;
  metadataReasons: Partial<
    Record<RemoteMetadataReason, ProviderMetadataReasonRunMetrics>
  >;
}
