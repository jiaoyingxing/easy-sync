/**
 * OneDrive / Microsoft Graph API Types（OneDrive 专属部分）。
 *
 * provider 合同的数据形状已迁 `sync/provider-types`（2026-11-29 S3-C2），
 * 本文件保留 OneDrive 专属类型、错误族与 Graph 路径常量，并 re-export
 * 合同形状兼容历史调用面。
 */

import { describeError } from "../obsidian-compat";
import {
  RemoteError,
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

// Historical OneDrive error vocabulary, re-exported from the neutral base so
// the 12 string values stay byte-identical.
export { RemoteErrorType as OneDriveErrorType };

/** Historical name for the provider error detail; the shape is neutral. */
export type OneDriveGraphErrorDetail = RemoteProviderErrorDetail;

/** Historical-name compatibility subclass: keeps `name`, constructor
 *  arguments and `instanceof OneDriveError` identity for existing callers. */
export class OneDriveError extends RemoteError {
  constructor(...args: ConstructorParameters<typeof RemoteError>) {
    super(...args);
    this.name = "OneDriveError";
  }
}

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

/** A client-side deadline elapsed while Obsidian's requestUrl promise may
 * still be running. This is not an HTTP response and must never be reported
 * as status 0 or used to authorize an in-call resend. */
export class SyntheticRequestTimeoutError extends Error {
  constructor(
    public readonly timeoutMs: number,
    public readonly source: "deadline" | "prior-request-in-flight" = "deadline",
  ) {
    super(source === "deadline"
      ? `Request timed out after ${timeoutMs}ms`
      : `Previous requestUrl is still running after its ${timeoutMs}ms local deadline`);
    this.name = "SyntheticRequestTimeoutError";
  }
}

export type SharedSyncProtocolObservationComponent =
  | "directory"
  | "v2"
  | "v3";

/** Preserve which part of one logical V2+V3 observation failed without
 * making the Graph client responsible for protocol-lineage decisions. */
export class SharedSyncProtocolObservationError extends Error {
  constructor(
    public readonly component: SharedSyncProtocolObservationComponent,
    public readonly observationCause: unknown,
  ) {
    super(
      `Shared sync protocol ${component} observation failed: ${
        describeError(observationCause)
      }`,
    );
    this.name = "SharedSyncProtocolObservationError";
  }
}

export type RemoteVaultScopeIdentityFailureReason =
  | "scope-incomplete"
  | "vault-folder-invalid"
  | "files-root-invalid"
  | "drive-invalid";

/** Stable client-side classification for committed Graph scope metadata that
 * was reachable but no longer represents the committed vault/files tree. */
export class RemoteVaultScopeIdentityError extends Error {
  constructor(
    readonly reason: RemoteVaultScopeIdentityFailureReason,
  ) {
    super(`Committed remote scope identity is invalid: ${reason}`);
    this.name = "RemoteVaultScopeIdentityError";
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
 * Characters OneDrive / SharePoint does not accept in an item (file or folder)
 * name. Even when percent-encoded in a Graph URL (`%3F` for `?`, `%23` for `#`,
 * …), the server rejects the item because the decoded name is invalid, so the
 * request can never succeed regardless of client-side encoding.
 *
 * Surface (the `?` etc. literally break) plus trailing-space / trailing-dot /
 * reserved range that Microsoft documents as invalid in a file name.
 */
const ONE_DRIVE_INVALID_NAME_CHARACTERS = new Set([
  '"', "*", ":", "<", ">", "?", "/", "\\", "|",
]);

/** What exactly makes a OneDrive item name unacceptable. */
type OneDriveInvalidNameIssue =
  // A visible reserved character, e.g. `?`, `:`, `"`. The offending char is returned for display.
  | { kind: "char"; char: string }
  // The name ends with a dot (`.`), which OneDrive treats as an extension-signature.
  | { kind: "trailing-dot" }
  // The name ends with a space.
  | { kind: "trailing-space" }
  // An ASCII control character that cannot even be shown to the user.
  | { kind: "control-char" };

/** Find the first reason a *name* (not path) can never be stored on OneDrive, or null when storable. */
export function findOneDriveInvalidNameIssue(fileName: string): OneDriveInvalidNameIssue | null {
  for (const char of fileName) {
    if (ONE_DRIVE_INVALID_NAME_CHARACTERS.has(char)) return { kind: "char", char };
  }
  // Reserved by OneDrive: a name may not end with a dot or a space, and may not
  // contain ASCII control characters.
  if (fileName.endsWith(".")) return { kind: "trailing-dot" };
  if (fileName.endsWith(" ")) return { kind: "trailing-space" };
  // eslint-disable-next-line no-control-regex -- the class intentionally spans ASCII control characters (U+0000-U+001F, U+007F), which OneDrive forbids in item names
  if (/[\u0000-\u001f\u007f]/.test(fileName)) return { kind: "control-char" };
  return null;
}

/** App Folder directory structure */
export const APP_FOLDER_PATHS = {
  /** App Folder root, accessed via /me/drive/special/approot */
  appRoot: "/me/drive/special/approot",
  /** Vault directory: /vaults/<vault-name>/ */
  vaultDir: (vaultName: string) =>
    `/me/drive/special/approot:/vaults/${encodeUrlPath(vaultName)}`,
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
