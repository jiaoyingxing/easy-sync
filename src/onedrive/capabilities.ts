import { UPLOAD_SESSION_THRESHOLD_BYTES } from "./upload-session-policy";
import type { ProviderCapabilities } from "../sync/provider-capabilities";

/** OneDrive（Microsoft Graph，App Folder）能力声明。只读、冻结、单点事实源：
 *  字段语义见 `ProviderCapabilities`；`maxSinglePutBytes` 引用上传会话策略
 *  常量，策略阈值变化时合同测试会同步红，强制一次显式决策。 */
export const ONEDRIVE_CAPABILITIES: Readonly<ProviderCapabilities> = Object.freeze({
  stableIdentity: true,
  conditionalCreate: true,
  conditionalUpdate: true,
  conditionalDelete: true,
  serverSideMove: true,
  deltaCursor: true,
  folderEntity: true,
  contentChecksum: true,
  contentVersionToken: true,
  versionHistory: true,
  recycleBin: true,
  rangeDownload: true,
  resumableUpload: true,
  maxSinglePutBytes: UPLOAD_SESSION_THRESHOLD_BYTES,
});

/**
 * OneDrive 的静态能力面（刀 7.2）。
 *
 * 单点派生自 `ONEDRIVE_CAPABILITIES`，不读网络、token 或配置；`profile` getter
 * 每次返回同一个冻结常量。`singlePutLimitBytes` 缺省＝可续传、没有规划上限
 * （`maxSinglePutBytes` 是上传会话切路阈值，不是单次 PUT 硬上限）。
 */
export const ONEDRIVE_PROVIDER_PROFILE = Object.freeze({
  identity: "stable-id" as const,
  changeFeed: "cursor" as const,
  conditionalDelete: ONEDRIVE_CAPABILITIES.conditionalDelete,
  singlePutLimitBytes: undefined,
  fileMove: "by-id" as const,
  byteSignal: "incremental" as const,
  capabilities: ONEDRIVE_CAPABILITIES,
});
