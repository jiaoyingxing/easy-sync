/**
 * OneDrive primitives for the cross-vault canonical-name registry.
 *
 * Kept outside the oversized OneDrive client: this module only needs the
 * client's request/createFolder callbacks and owns the Graph paths, metadata
 * readback and pagination for the registry file under `vaults/.easy-sync/`.
 */

import { requestUrl, type RequestUrlResponse } from "obsidian";
import { compatClearTimeout, compatSetTimeout } from "../obsidian-compat";
import { resolveVaultDirectoryNaming } from "../sync/provider-naming-policy";
import type {
  ObservedVaultDirectory,
  VaultRepositoryInventory,
} from "../sync/sync-provider";
import { rethrowUncancellableRequestTimeout } from "./download-stream-guards";
import { assertDeclaredRemoteSize, assertResponseByteBudget } from "./response-capacity";
import {
  APP_FOLDER_PATHS,
  OneDriveError,
  OneDriveErrorType,
  SyntheticRequestTimeoutError,
  isResponseByteBudgetError,
  type DriveItem,
} from "./types";

const VAULT_NAME_REGISTRY_MAX_BYTES = 512 * 1024;
const VAULT_NAME_REGISTRY_READ_TIMEOUT_MS = 30_000;
const EASYSYNC_CONTROL_SLOT_NAMES = ["protocol-v2.json", "protocol-v3.json"] as const;
/** Page budget for listing vaults/ during first-sync name admission. */
const EASYSYNC_VAULTS_MAX_PAGES = 5;
/** Path probes in flight at a time during the repository observation. */
const EASYSYNC_VAULTS_PROBE_CONCURRENCY = 4;
type RegistryDriveItem = DriveItem & { id: string; eTag: string };

function hasEasySyncControlSlot(children: readonly DriveItem[]): boolean {
  return children.some((item) =>
    (EASYSYNC_CONTROL_SLOT_NAMES as readonly string[]).includes(item.name));
}

export { resolveVaultDirectoryNaming } from "../sync/provider-naming-policy";

function registryContentText(
  response: RequestUrlResponse,
  label: string,
): string {
  assertResponseByteBudget(response, VAULT_NAME_REGISTRY_MAX_BYTES, label);
  if (typeof response.text === "string") return response.text;
  if (response.arrayBuffer instanceof ArrayBuffer) {
    return new TextDecoder().decode(response.arrayBuffer);
  }
  return JSON.stringify(response.json ?? null);
}

function withRegistryReadTimeout<T>(promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = compatSetTimeout(
      () => reject(new SyntheticRequestTimeoutError(
        VAULT_NAME_REGISTRY_READ_TIMEOUT_MS,
      )),
      VAULT_NAME_REGISTRY_READ_TIMEOUT_MS,
    );
    promise.then(
      (value) => {
        compatClearTimeout(timer);
        resolve(value);
      },
      (error) => {
        compatClearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

interface VaultNameRegistryRequestOptions {
  expectedNotFound?: boolean;
  suppressMetrics?: boolean;
  maxResponseBytes?: number;
  responseLabel?: string;
}

interface VaultNameRegistryHost {
  request(
    method: string,
    apiPath: string,
    body?: unknown,
    contentType?: string,
    options?: VaultNameRegistryRequestOptions,
    ifMatch?: string,
  ): Promise<RequestUrlResponse>;
  createFolder(
    folderPath: string,
    suppressMetrics?: boolean,
  ): Promise<DriveItem | null>;
  warn?(category: "onedrive", message: string, detail?: unknown): void;
}

function requireVersion(value: unknown, label: string): { id: string; eTag: string } {
  if (!value || typeof value !== "object") {
    throw new Error(`${label} write returned no metadata`);
  }
  const item = value as Partial<DriveItem>;
  if (!item.id || !item.eTag) {
    throw new Error(`${label} write returned no id/eTag`);
  }
  return { id: item.id, eTag: item.eTag };
}

export class OneDriveVaultNameRegistry {
  constructor(private readonly host: VaultNameRegistryHost) {}

  async readVaultNameRegistry(): Promise<
    { id: string; eTag: string; content: string } | null
  > {
    const label = "VaultNameRegistry";
    let item = await this.readRegistryItemByPath(label);
    if (!item) return null;
    if (!this.registryDownloadUrl(item)) {
      item = await this.readRegistryItemById(item.id, label);
      if (!item) return null;
    }
    if (this.registryDownloadUrl(item)) {
      const content = await this.tryDownloadRegistryContent(item, label);
      if (content !== undefined) {
        return { id: item.id, eTag: item.eTag, content };
      }
      // One expired or blocked pre-authorized URL gets one fresh metadata
      // URL. If that still fails, surface a retryable network-class failure;
      // do not detour into the known App Folder /content 401 path.
      item = await this.readRegistryItemById(item.id, label);
      if (!item) return null;
      const retry = await this.tryDownloadRegistryContent(item, label);
      if (retry !== undefined) {
        return { id: item.id, eTag: item.eTag, content: retry };
      }
      throw new OneDriveError(
        OneDriveErrorType.NetworkError,
        `Vault name registry content unavailable for item ${item.id}`,
      );
    }
    return await this.readRegistryContentByItemPath(item, label);
  }

  private registryDownloadUrl(item: DriveItem): string | null {
    const downloadUrl = item["@microsoft.graph.downloadUrl"];
    return typeof downloadUrl === "string" && downloadUrl.length > 0
      ? downloadUrl
      : null;
  }

  private assertRegistryItem(item: DriveItem, label: string): RegistryDriveItem {
    if (!item.file) throw new Error(`${label} is not a file`);
    if (!item.id || !item.eTag) throw new Error(`${label} metadata is incomplete`);
    assertDeclaredRemoteSize(item.size, VAULT_NAME_REGISTRY_MAX_BYTES, label);
    return item as RegistryDriveItem;
  }

  private async readRegistryItemByPath(label: string): Promise<RegistryDriveItem | null> {
    try {
      const response = await this.host.request(
        "GET",
        APP_FOLDER_PATHS.vaultNameRegistry,
        undefined,
        undefined,
        { expectedNotFound: true, suppressMetrics: true },
      );
      return this.assertRegistryItem(response.json as DriveItem, label);
    } catch (error) {
      if (error instanceof OneDriveError && error.type === OneDriveErrorType.NotFound) {
        return null;
      }
      throw error;
    }
  }

  private async readRegistryItemById(id: string, label: string): Promise<RegistryDriveItem | null> {
    try {
      const metaResp = await this.host.request(
        "GET",
        `/me/drive/items/${encodeURIComponent(id)}?select=id,name,size,eTag,file,@microsoft.graph.downloadUrl`,
        undefined,
        undefined,
        { expectedNotFound: true, suppressMetrics: true },
      );
      return this.assertRegistryItem(metaResp.json as DriveItem, label);
    } catch (error) {
      if (error instanceof OneDriveError && error.type === OneDriveErrorType.NotFound) {
        return null;
      }
      throw error;
    }
  }

  private async tryDownloadRegistryContent(
    item: DriveItem,
    label: string,
  ): Promise<string | undefined> {
    const downloadUrl = this.registryDownloadUrl(item);
    if (!downloadUrl) return undefined;
    try {
      const response = await withRegistryReadTimeout(
        requestUrl({ url: downloadUrl, method: "GET" }),
      );
      return registryContentText(response, label);
    } catch (error) {
      if (isResponseByteBudgetError(error)) throw error;
      rethrowUncancellableRequestTimeout(error);
      return undefined;
    }
  }

  /** Last resort for metadata that never exposes a downloadUrl. The App
   *  Folder /content GET is known to reject requestUrl with 401; that is a
   *  content-endpoint failure, not an expired login. */
  private async readRegistryContentByItemPath(
    item: RegistryDriveItem,
    label: string,
  ): Promise<{ id: string; eTag: string; content: string }> {
    try {
      const response = await this.host.request(
        "GET",
        `/me/drive/items/${encodeURIComponent(item.id)}/content`,
        undefined,
        undefined,
        {
          maxResponseBytes: VAULT_NAME_REGISTRY_MAX_BYTES,
          responseLabel: label,
          suppressMetrics: true,
        },
      );
      return {
        id: item.id,
        eTag: item.eTag,
        content: registryContentText(response, label),
      };
    } catch (error) {
      if (
        error instanceof OneDriveError
        && error.type === OneDriveErrorType.AuthExpired
      ) {
        // This endpoint's 401 is a content-read restriction, not proof that
        // the whole login session expired.
        throw new OneDriveError(
          OneDriveErrorType.Unauthorized,
          `Vault name registry content rejected for item ${item.id}`,
          error.statusCode,
          error.retryAfterSeconds,
          error.graphCode,
        );
      }
      throw error;
    }
  }

  async createVaultNameRegistry(
    content: string,
  ): Promise<{ id: string; eTag: string }> {
    await this.host.createFolder(APP_FOLDER_PATHS.vaultsDir, true);
    await this.host.createFolder(APP_FOLDER_PATHS.vaultNameRegistryDir, true);
    const response = await this.host.request(
      "PUT",
      `${APP_FOLDER_PATHS.vaultNameRegistry}:/content?@microsoft.graph.conflictBehavior=fail`,
      content,
      "application/json",
      { suppressMetrics: true },
    );
    return requireVersion(response.json, "VaultNameRegistry");
  }

  async updateVaultNameRegistry(
    id: string,
    eTag: string,
    content: string,
  ): Promise<{ id: string; eTag: string }> {
    const response = await this.host.request(
      "PUT",
      `/me/drive/items/${encodeURIComponent(id)}/content`,
      content,
      "application/json",
      { suppressMetrics: true },
      eTag,
    );
    return requireVersion(response.json, "VaultNameRegistry");
  }

  async listVaultDirectories(): Promise<DriveItem[]> {
    const items: DriveItem[] = [];
    let url: string | null =
      `${APP_FOLDER_PATHS.vaultsDir}:/children?$select=id,name,folder,eTag,parentReference&$top=200`;
    while (url) {
      let data: { value?: DriveItem[]; "@odata.nextLink"?: unknown };
      try {
        const response = await this.host.request("GET", url, undefined, undefined, {
          expectedNotFound: true,
          suppressMetrics: true,
        });
        data = response.json as typeof data;
      } catch (error) {
        if (error instanceof OneDriveError && error.type === OneDriveErrorType.NotFound) {
          return [];
        }
        throw error;
      }
      if (!Array.isArray(data.value)) {
        throw new Error("Vault directory listing is invalid");
      }
      for (const item of data.value) {
        if (item.folder && item.name !== ".easy-sync") items.push(item);
      }
      const nextLink = data["@odata.nextLink"];
      if (nextLink === undefined) {
        url = null;
      } else if (typeof nextLink === "string" && nextLink.length > 0) {
        url = nextLink;
      } else {
        throw new Error("Vault directory listing continuation is invalid");
      }
    }
    return items;
  }

  /** Probe an exact display-name live repository. Graph resolves this path
   *  case-insensitively, so the returned folder name must have the requested
   *  spelling; a case-only directory is occupied, not a same-name join. */
  async probeLiveRepositoryForVaultName(
    vaultName: string,
  ): Promise<"live" | "absent" | "unknown"> {
    const displayName = resolveVaultDirectoryNaming(vaultName).display;
    const canonicalStorage = encodeURIComponent(displayName);
    const legacyStorage = encodeURIComponent(canonicalStorage);
    const storageCandidates = legacyStorage === canonicalStorage
      ? [canonicalStorage]
      : [canonicalStorage, legacyStorage];
    let sawUnknown = false;
    for (const storage of storageCandidates) {
      try {
        const response = await this.host.request(
          "GET",
          `/me/drive/special/approot:/vaults/${storage}/.easy-sync:/children?$select=id,name`,
          undefined,
          undefined,
          { expectedNotFound: true, suppressMetrics: true },
        );
        const children = (response.json as { value?: DriveItem[] }).value ?? [];
        if (!hasEasySyncControlSlot(children)) continue;
        const folderResponse = await this.host.request(
          "GET",
          `/me/drive/special/approot:/vaults/${storage}?$select=id,name`,
          undefined,
          undefined,
          { expectedNotFound: true, suppressMetrics: true },
        );
        const folder = folderResponse.json as DriveItem;
        if (!folder || typeof folder.name !== "string") {
          sawUnknown = true;
          continue;
        }
        if (resolveVaultDirectoryNaming(folder.name).display === displayName) {
          return "live";
        }
      } catch (error) {
        if (!(
          error instanceof OneDriveError
          && error.type === OneDriveErrorType.NotFound
        )) {
          sawUnknown = true;
        }
      }
    }
    return sawUnknown ? "unknown" : "absent";
  }

  /** Read the list of vault folders and which of them are live repositories.
   *  The exact-name probe starts alongside the listing so an exact live join
   *  still avoids probing every other folder. No mutation happens here. */
  async observeVaultRepositories(
    vaultName: string,
  ): Promise<VaultRepositoryInventory> {
    const displayName = resolveVaultDirectoryNaming(vaultName).display;
    const exactProbePromise = this.probeLiveRepositoryForVaultName(displayName);
    const candidates: DriveItem[] = [];
    let url: string | null =
      "/me/drive/special/approot:/vaults:/children?$top=200&$select=id,name,folder";
    let pages = 0;
    let attempts = 0;
    while (url) {
      if (pages >= EASYSYNC_VAULTS_MAX_PAGES) {
        throw new Error("EasySync repository observation exceeded its page budget");
      }
      let response;
      try {
        response = await this.host.request("GET", url, undefined, undefined, {
          expectedNotFound: true,
        });
      } catch (error) {
        if (
          error instanceof OneDriveError
          && error.type === OneDriveErrorType.NotFound
        ) {
          if (attempts++ === 0) {
            this.host.warn?.(
              "onedrive",
              "vaults listing returned 404; retrying before treating the cloud as empty",
              { mutations: 0 },
            );
            continue;
          }
          const exactProbe = await exactProbePromise;
          if (exactProbe === "live") return { kind: "exact-live" };
          return {
            kind: "listing-missing",
            exactProbe: exactProbe === "unknown" ? "unknown" : "absent",
          };
        }
        throw error;
      }
      const data = response.json as {
        value?: DriveItem[];
        "@odata.nextLink"?: unknown;
      };
      for (const item of data.value ?? []) {
        if (item.folder && item.name && item.name !== ".easy-sync") {
          candidates.push(item);
        }
      }
      const nextLink = data["@odata.nextLink"];
      if (nextLink === undefined) {
        url = null;
      } else if (typeof nextLink === "string" && nextLink.length > 0) {
        url = nextLink;
      } else {
        throw new Error("EasySync repository listing continuation is invalid");
      }
      pages++;
    }
    const exactProbe = await exactProbePromise;
    if (exactProbe === "live") return { kind: "exact-live" };

    const directories: ObservedVaultDirectory[] = [];
    for (
      let index = 0;
      index < candidates.length;
      index += EASYSYNC_VAULTS_PROBE_CONCURRENCY
    ) {
      const batch = candidates.slice(
        index,
        index + EASYSYNC_VAULTS_PROBE_CONCURRENCY,
      );
      const probed = await Promise.all(
        batch.map(async (candidate): Promise<ObservedVaultDirectory | null> => {
          if (!candidate.id || !candidate.name) return null;
          const naming = resolveVaultDirectoryNaming(candidate.name);
          let children: DriveItem[];
          try {
            const response = await this.host.request(
              "GET",
              `/me/drive/special/approot:/vaults/${naming.storage}/.easy-sync:/children?$select=id,name`,
              undefined,
              undefined,
              { expectedNotFound: true },
            );
            children = (response.json as { value?: DriveItem[] }).value ?? [];
          } catch (error) {
            if (
              error instanceof OneDriveError
              && error.type === OneDriveErrorType.NotFound
            ) {
              return { id: candidate.id, displayName: naming.display, live: false };
            }
            throw error;
          }
          return {
            id: candidate.id,
            displayName: naming.display,
            live: hasEasySyncControlSlot(children),
          };
        }),
      );
      for (const directory of probed) {
        if (directory !== null) directories.push(directory);
      }
    }
    return {
      kind: "complete",
      exactProbe: exactProbe === "unknown" ? "unknown" : "absent",
      directories,
    };
  }
}
