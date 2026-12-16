/**
 * OneDrive / Microsoft Graph API Types（OneDrive 专属部分）。
 *
 * provider 合同的数据形状已迁 `sync/provider-types`（2026-11-29 S3-C2），
 * 本文件保留 OneDrive 专属类型、错误族与 Graph 路径常量，并 re-export
 * 合同形状与跨层错误信号兼容历史调用面。
 */

import {
  RemoteErrorType,
  type RemoteProviderErrorDetail,
} from "../remote/errors";

/**
 * 合同数据形状已迁中性家（`sync/provider-types`，2026-11-29 串线清理 S3-C2）。
 * 本路径保留 re-export 兼容历史调用面；新代码直接从 `sync/provider-types` 取。
 */
export type {
  DeltaPageCallback,
  DeltaPageSnapshot,
  DeltaResponse,
  DriveItem,
  DriveItemVersion,
  RemoteVaultScope,
  RemotelySaveRepositoryLocation,
  UploadResult,
} from "../sync/provider-types";
export type { OneDriveMetadataReason } from "../sync/provider-types";

// Typed signals a provider client raises for the engine to classify by
// type. The definitions live with the provider-neutral remote error
// vocabulary; this path re-exports them for the historical call surface.
export {
  RemoteVaultScopeIdentityError,
  SharedSyncProtocolObservationError,
  SyntheticRequestTimeoutError,
} from "../remote/errors";
export type {
  RemoteVaultScopeIdentityFailureReason,
  SharedSyncProtocolObservationComponent,
} from "../remote/errors";

// Historical OneDrive error vocabulary, re-exported from the neutral base so
// the 12 string values stay byte-identical.
export { RemoteErrorType as OneDriveErrorType };

/** Historical name for the provider error detail; the shape is neutral. */
export type OneDriveGraphErrorDetail = RemoteProviderErrorDetail;

// Error classes and the byte-budget kind live in the neutral remote error
// vocabulary; this path re-exports them so historical imports and
// `instanceof OneDriveError` keep working.
export {
  OneDriveError,
  ResponseByteBudgetError,
  isResponseByteBudgetError,
  type ResponseByteBudgetKind,
} from "../remote/errors";

/** What the preflight learned when the default drive was unavailable. */
export interface OneDriveDriveProbeDetail {
  statusCode: number;
  graphError: OneDriveGraphErrorDetail | null;
  /** `/me/drives` answered with a non-empty list, an empty list, was denied,
   *  or could not be read. */
  drivesProbe: "ok" | "empty" | "denied" | "failed";
  drivesCount: number;
  driveTypes: string[];
  drivesGraphCode: string | null;
  drivesRequestId: string | null;
  /** Sanitized failure text when the /me/drives probe itself failed. */
  drivesError: string | null;
}

/** Read-only storage facts from `GET /me/drive?$select=quota`.
 *
 *  Display-only: a readable quota never proves the next write fits
 *  (`D2026-07-17.07`), so no sync path may gate on it. `used` covers
 *  the whole drive, recycle bin included — not EasySync's own footprint. */
export interface DriveQuotaInfo {
  used: number;
  /** Provisioned bytes; a missing or non-positive total means "unusable". */
  total: number;
  remaining: number;
  /** Graph state: normal, nearing, critical or exceeded. */
  state: string;
}

/** The signed-in account has no provisionable default OneDrive drive:
 *  Graph answered 404 for /me/drive, the endpoint documented to provision a
 *  licensed user's drive automatically. Kept distinct from auth/permission
 *  failures so the first-sync entry can give account-level guidance. */
export class OneDriveDriveUnavailableError extends Error {
  constructor(
    message = "No OneDrive drive is available for this account",
    public readonly detail: OneDriveDriveProbeDetail | null = null,
  ) {
    super(message);
    this.name = "OneDriveDriveUnavailableError";
  }

  get graphCode(): string | null {
    return this.detail?.graphError?.code ?? null;
  }

  get requestId(): string | null {
    return this.detail?.graphError?.requestId ?? null;
  }
}

/**
 * Encode a path for use in a Graph API URL.
 * Each path segment is encoded separately to preserve `/` separators.
 * Characters like #, ?, % in file/directory names would otherwise break the URL.
 */
function encodeUrlPath(path: string): string {
  return path.split("/").map((s) => encodeURIComponent(s)).join("/");
}

/**
 * 命名有效性判断已迁引擎侧纯策略；本路径保留历史函数名再导出。
 */
export { findOneDriveInvalidNameIssue } from "../sync/provider-naming-policy";

/** App Folder directory structure */
export const APP_FOLDER_PATHS = {
  /** App Folder root, accessed via /me/drive/special/approot */
  appRoot: "/me/drive/special/approot",
  /** Vault directory: /vaults/<vault-name>/ */
  vaultDir: (vaultName: string) =>
    `/me/drive/special/approot:/vaults/${encodeUrlPath(vaultName)}`,
  /** All vault directories live here; the shared name registry is the only
   *  non-vault child (inside `.easy-sync`). */
  vaultsDir: "/me/drive/special/approot:/vaults",
  /** Cross-vault canonical-name registry. Kept outside every vault control
   *  namespace so allocating or reserving a name is one conditional write. */
  vaultNameRegistryDir: "/me/drive/special/approot:/vaults/.easy-sync",
  vaultNameRegistry:
    "/me/drive/special/approot:/vaults/.easy-sync/vault-names-v1.json",
  /** Files directory: /vaults/<vault-name>/files/ */
  filesDir: (vaultName: string) =>
    `/me/drive/special/approot:/vaults/${encodeUrlPath(vaultName)}/files`,
  /** Plugin state directory: /vaults/<vault-name>/.easy-sync/ */
  pluginDir: (vaultName: string) =>
    `/me/drive/special/approot:/vaults/${encodeUrlPath(vaultName)}/.easy-sync`,
  /** Immutable generation content below the plugin state directory. */
  pluginItem: (vaultName: string, relativePath: string) =>
    `/me/drive/special/approot:/vaults/${encodeUrlPath(vaultName)}/.easy-sync/${encodeUrlPath(relativePath)}`,
  /** Delta endpoint for files directory */
  filesDelta: (vaultName: string) =>
    `/me/drive/special/approot:/vaults/${encodeUrlPath(vaultName)}/files:/delta`,
  /** Single file: /vaults/<vault-name>/files/<path> */
  filePath: (vaultName: string, filePath: string) =>
    `/me/drive/special/approot:/vaults/${encodeUrlPath(vaultName)}/files/${encodeUrlPath(filePath)}`,
} as const;

/** Microsoft Graph base URL */
export const GRAPH_BASE_URL = "https://graph.microsoft.com/v1.0";
