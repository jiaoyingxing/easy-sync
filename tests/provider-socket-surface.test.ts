import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type {
  ProviderBatchMetadataGroup,
  ProviderBootstrapGroup,
  ProviderChangeFeed,
  ProviderDiagnosticsGroup,
  ProviderFastPathGroup,
  ProviderFileMove,
  ProviderFoldersGroup,
  ProviderIdentityLedgerGroup,
  ProviderIdentityMode,
  ProviderLanTransferGroup,
  ProviderMetadataGroup,
  ProviderMutationsGroup,
  ProviderOptionalGroups,
  ProviderProfile,
  ProviderProtocolWritesGroup,
  ProviderResumableDownloadGroup,
  ProviderRuntimeGroup,
  ProviderScopeGroup,
  ProviderTransferGroup,
  ProviderControlObjectsGroup,
  ProviderEnumerationGroup,
  ProviderVaultNamingGroup,
  RemoteNamingIssue,
  RemoteNamingPolicy,
  SyncProvider,
  SyncProviderV2,
} from "../src/sync/sync-provider";
import type {
  DriveItem,
  DriveItemVersion,
  OneDriveMetadataReason,
  ProviderRunMetricsSummary,
  RemoteItem,
  RemoteItemVersion,
  RemoteMetadataReason,
} from "../src/sync/provider-types";

/** 双条件类型相等；用于把 keyof 快照变成编译错误。 */
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2)
    ? (<T>() => T extends B ? 1 : 2) extends (<T>() => T extends A ? 1 : 2)
      ? true
      : false
    : false;
type Assert<T extends true> = T;
type OptionalKeys<T> = {
  [K in keyof T]-?: {} extends Pick<T, K> ? K : never;
}[keyof T];
type MethodKeys<T> = {
  [K in keyof T]-?: T[K] extends ((...args: never[]) => unknown) | undefined
    ? K
    : never;
}[keyof T];
type RequiredMethodKeys<T> = Exclude<MethodKeys<T>, OptionalKeys<T>>;
type PropertyKeys<T> = Exclude<keyof T, MethodKeys<T>>;

type ExpectedProviderKeys =
  | "setAbortSignal" | "beginRunMetrics" | "finishRunMetrics"
  | "createFolderPath" | "createFolderByParentId"
  | "getDriveItemMetadata" | "getDriveItemMetadataById"
  | "listDriveItemVersionsById" | "restoreDeletedDriveItemById"
  | "getFileMetadataByPaths" | "listFolderChildrenById" | "getFileMetadata"
  | "initVaultScope" | "restoreVaultScope" | "restoreVaultScopeByIdentity"
  | "invalidateVaultScope" | "isDeltaLinkForVault"
  | "resetDownloadStrategy" | "hasDegradedDownloadPathThisRound"
  | "uploadFile" | "downloadFile" | "downloadFileToPath"
  | "deleteItem" | "renameItem" | "moveItemById"
  | "downloadBaseline"
  | "readCloudBootstrapV2" | "readCloudBootstrapV2ById"
  | "createCloudBootstrapV2" | "updateCloudBootstrapV2"
  | "readSharedSyncProtocolObjects"
  | "getDelta" | "getDeltaByFolderId" | "fullScan"
  | "downloadFileResumableToPath" | "shouldAttemptLan"
  | "downloadFileWithLan" | "downloadFileToPathWithLan"
  | "readRemoteSnapshotManifest" | "writeRemoteSnapshotManifest"
  | "applyRemoteSnapshotFastPathIdentityObservation"
  | "getLastIdentityLedgerObservation" | "scanWebDavFolders"
  | "capabilities";
type ExpectedRequiredMethods =
  | "setAbortSignal" | "beginRunMetrics" | "finishRunMetrics"
  | "createFolderPath" | "createFolderByParentId"
  | "getDriveItemMetadata" | "getDriveItemMetadataById"
  | "listDriveItemVersionsById" | "restoreDeletedDriveItemById"
  | "getFileMetadataByPaths" | "listFolderChildrenById" | "getFileMetadata"
  | "initVaultScope" | "restoreVaultScope" | "restoreVaultScopeByIdentity"
  | "invalidateVaultScope" | "isDeltaLinkForVault"
  | "resetDownloadStrategy" | "hasDegradedDownloadPathThisRound"
  | "uploadFile" | "downloadFile" | "downloadFileToPath"
  | "deleteItem" | "renameItem" | "moveItemById"
  | "downloadBaseline"
  | "readCloudBootstrapV2" | "readCloudBootstrapV2ById"
  | "createCloudBootstrapV2" | "updateCloudBootstrapV2"
  | "readSharedSyncProtocolObjects"
  | "getDelta" | "getDeltaByFolderId" | "fullScan";
type ExpectedOptionalMethods =
  | "downloadFileResumableToPath" | "shouldAttemptLan"
  | "downloadFileWithLan" | "downloadFileToPathWithLan"
  | "readRemoteSnapshotManifest" | "writeRemoteSnapshotManifest"
  | "applyRemoteSnapshotFastPathIdentityObservation"
  | "getLastIdentityLedgerObservation" | "scanWebDavFolders";

type _ProviderKeys = Assert<Equal<keyof SyncProvider, ExpectedProviderKeys>>;
type _RequiredMethods = Assert<
  Equal<RequiredMethodKeys<SyncProvider>, ExpectedRequiredMethods>
>;
type _OptionalMethods = Assert<
  Equal<OptionalKeys<SyncProvider>, ExpectedOptionalMethods>
>;
type _Properties = Assert<
  Equal<PropertyKeys<SyncProvider>, "capabilities">
>;

type _RuntimeGroup = Assert<Equal<
  keyof ProviderRuntimeGroup,
  "setAbortSignal" | "beginRunMetrics" | "finishRunMetrics"
>>;
type _ScopeGroup = Assert<Equal<
  keyof ProviderScopeGroup,
  | "initVaultScope" | "restoreVaultScope" | "restoreVaultScopeByIdentity"
  | "invalidateVaultScope" | "isDeltaLinkForVault" | "downloadBaseline"
>>;
type _MetadataGroup = Assert<Equal<
  keyof ProviderMetadataGroup,
  | "getDriveItemMetadata" | "getDriveItemMetadataById" | "getFileMetadata"
  | "getFileMetadataByPaths" | "listFolderChildrenById"
  | "listDriveItemVersionsById" | "restoreDeletedDriveItemById"
>>;
type _FoldersGroup = Assert<
  Equal<keyof ProviderFoldersGroup, "createFolderPath" | "createFolderByParentId">
>;
type _EnumerationGroup = Assert<
  Equal<keyof ProviderEnumerationGroup, "getDelta" | "getDeltaByFolderId" | "fullScan">
>;
type _TransferGroup = Assert<Equal<
  keyof ProviderTransferGroup,
  | "uploadFile" | "downloadFile" | "downloadFileToPath"
  | "resetDownloadStrategy" | "hasDegradedDownloadPathThisRound"
>>;
type _MutationsGroup = Assert<
  Equal<keyof ProviderMutationsGroup, "deleteItem" | "renameItem" | "moveItemById">
>;
type _ControlObjectsGroup = Assert<
  Equal<keyof ProviderControlObjectsGroup, "readSharedSyncProtocolObjects">
>;

type _ProfileKeys = Assert<Equal<
  keyof ProviderProfile,
  | "identity" | "changeFeed" | "conditionalDelete" | "singlePutLimitBytes"
  | "fileMove" | "naming" | "byteSignal" | "capabilities"
>>;
type _IdentityMode = Assert<Equal<ProviderProfile["identity"], ProviderIdentityMode>>;
type _ChangeFeed = Assert<Equal<ProviderProfile["changeFeed"], ProviderChangeFeed>>;
type _FileMove = Assert<Equal<ProviderProfile["fileMove"], ProviderFileMove>>;
type _Naming = Assert<Equal<NonNullable<ProviderProfile["naming"]>, RemoteNamingPolicy>>;
type _NamingIssue = Assert<Equal<
  RemoteNamingPolicy["describeInvalidName"],
  (name: string) => RemoteNamingIssue | null
>>;

type _RemoteItemAlias = Assert<Equal<RemoteItem, DriveItem>>;
type _RemoteItemVersionAlias = Assert<Equal<RemoteItemVersion, DriveItemVersion>>;
type _RemoteMetadataReasonAlias = Assert<
  Equal<RemoteMetadataReason, OneDriveMetadataReason>
>;
type _RunMetricsSummary = Assert<Equal<
  ReturnType<ProviderRuntimeGroup["finishRunMetrics"]>,
  ProviderRunMetricsSummary | null
>>;

type _OptionalGroupShape = Assert<Equal<
  ProviderOptionalGroups,
  {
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
>>;

type _V2Extras = Assert<Equal<
  Exclude<keyof SyncProviderV2, keyof SyncProvider>,
  | "profile" | "bootstrap" | "protocolWrites" | "fastPath" | "identityLedger"
  | "batchMetadata" | "resumableDownload" | "lanTransfer" | "diagnostics"
  | "vaultNaming"
  | "getRemoteItemMetadata" | "listRemoteItemVersionsById"
  | "restoreDeletedRemoteItemById"
>>;

/**
 * 源文本棘轮：只允许下降。
 *
 * typeof 探测的 31 是设计稿的事实读数：执行器文件里
 * `typeof (this.provider|provider|candidate|client|cloudBootstrapClient).X`
 * 的全部落点（`typeof candidates` 这种同名局部变量不算）。
 */
const EXECUTOR_PATH = "src/sync/sync-executor.ts";
const SYNC_ROOT = "src/sync";
const TYPEOF_PROVIDER_BASELINE = 0;
const CAPABILITIES_READ_BASELINE = 0;
const PROVIDER_KIND_BEHAVIOR_BASELINE = 0;

function syncSources(): Array<{ path: string; text: string }> {
  return readdirSync(SYNC_ROOT, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(SYNC_ROOT, entry.name);
    if (entry.isDirectory()) {
      return syncSourcesIn(entryPath);
    }
    return entry.name.endsWith(".ts")
      ? [{ path: entryPath, text: readFileSync(entryPath, "utf8") }]
      : [];
  });
}

function syncSourcesIn(directory: string): Array<{ path: string; text: string }> {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return syncSourcesIn(entryPath);
    return entry.name.endsWith(".ts")
      ? [{ path: entryPath, text: readFileSync(entryPath, "utf8") }]
      : [];
  });
}

function countMatches(text: string, pattern: RegExp): number {
  return [...text.matchAll(pattern)].length;
}

describe("provider socket surface ratchet", () => {
  it("keeps typeof provider probes at or below the executor baseline", () => {
    const executor = readFileSync(EXECUTOR_PATH, "utf8");
    const hits = countMatches(
      executor,
      /typeof\s+(?:this\.provider|provider|candidate|client|cloudBootstrapClient)\./g,
    );
    expect(hits).toBe(TYPEOF_PROVIDER_BASELINE);
  });

  it("removes all remaining .capabilities reads from the executor", () => {
    const sources = syncSources();
    const hits = sources.reduce(
      (total, source) =>
        total + countMatches(
          source.text,
          /\b(?:this\.provider|provider)\.capabilities\b/g,
        ),
      0,
    );
    expect(hits).toBe(CAPABILITIES_READ_BASELINE);
    // 反假绿：诊断已改读 diagnostics 组，不是把读取删空。
    expect(
      sources.some((source) => source.text.includes("diagnostics.capabilities")),
    ).toBe(true);
  });

  it("removes behavioral providerKind branches", () => {
    const sources = syncSources();
    const helperCalls = sources.reduce(
      (total, source) =>
        total + countMatches(
          source.text,
          /(?<!function )isPathIdentityProviderKind\(/g,
        ),
      0,
    );
    const webDavBranches = sources.reduce(
      (total, source) =>
        total + countMatches(source.text, /\.providerKind\s*!==\s*"webdav"/g),
      0,
    );
    expect(helperCalls + webDavBranches).toBe(PROVIDER_KIND_BEHAVIOR_BASELINE);
  });
});
