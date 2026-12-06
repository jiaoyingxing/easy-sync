import { vi } from "vitest";
import {
  ONEDRIVE_CAPABILITIES,
  ONEDRIVE_PROVIDER_PROFILE,
} from "../../src/onedrive/capabilities";
import type { DriveItem, RemoteVaultScope } from "../../src/sync/provider-types";
import type { ProviderCapabilities } from "../../src/sync/provider-capabilities";

/**
 * 测试替身的能力面预设（刀 7 7.4b1）。
 *
 * `none`：无任何可选能力组；`onedrive`／`webdav`：按历史探测结果挂对应
 * 可选组，并补上引擎会直接调用、但旧探测会跳过的最小必填方法桩。
 *
 * 预设只补“缺失”成员，不覆盖 mock 已经显式提供的实现。
 */
export type TestProviderSurface = "none" | "onedrive" | "webdav";

function capabilitiesFor(surface: TestProviderSurface): ProviderCapabilities {
  if (surface !== "webdav") return ONEDRIVE_CAPABILITIES;
  return {
    ...ONEDRIVE_CAPABILITIES,
    stableIdentity: false,
    deltaCursor: false,
  };
}

function profileFor(surface: TestProviderSurface) {
  if (surface !== "webdav") return ONEDRIVE_PROVIDER_PROFILE;
  return {
    identity: "path" as const,
    changeFeed: "full-scan" as const,
    conditionalDelete: true,
    singlePutLimitBytes: ONEDRIVE_CAPABILITIES.maxSinglePutBytes,
    fileMove: "by-path" as const,
    byteSignal: "whole-body" as const,
    capabilities: capabilitiesFor(surface),
  };
}

function ensureRequiredMethods(record: Record<string, unknown>): void {
  if (typeof record.restoreVaultScopeByIdentity !== "function") {
    // 旧探测在缺失时直接跳过；默认桩返回一个必然不匹配的 scope，既保留
    // “没有按身份恢复”的判定，也不额外发请求。
    record.restoreVaultScopeByIdentity = vi.fn(
      async () => ({ driveId: "", vaultFolderId: "", filesRootId: "" }),
    );
  }
  if (typeof record.moveItemById !== "function") {
    record.moveItemById = vi.fn(async (
      driveItemId: string,
      eTag: string,
      newName: string,
      newParentId: string,
    ): Promise<DriveItem> => ({
      id: driveItemId,
      name: newName,
      eTag,
      parentReference: { id: newParentId },
    }));
  }
  if (typeof record.renameItem !== "function") {
    record.renameItem = vi.fn(async (
      _vaultName: string,
      _oldPath: string,
      newPath: string,
      driveItemId: string,
      eTag: string,
    ): Promise<DriveItem> => ({
      id: driveItemId,
      name: newPath.split("/").pop() ?? newPath,
      eTag,
    }));
  }
  if (typeof record.getDriveItemMetadataById !== "function") {
    record.getDriveItemMetadataById = vi.fn(async () => null);
  }
}

function attachGroups(record: Record<string, unknown>, surface: TestProviderSurface): void {
  if (surface === "none") return;
  const has = (name: string) => typeof record[name] === "function";
  if (has("readCloudBootstrapV2") && has("readCloudBootstrapV2ById")
    && has("createCloudBootstrapV2") && has("updateCloudBootstrapV2")) {
    record.bootstrap = {
      readCloudBootstrapV2: record.readCloudBootstrapV2.bind(record),
      readCloudBootstrapV2ById: record.readCloudBootstrapV2ById.bind(record),
      createCloudBootstrapV2: record.createCloudBootstrapV2.bind(record),
      updateCloudBootstrapV2: record.updateCloudBootstrapV2.bind(record),
    };
  }
  if (has("createSharedSyncProtocolV2") && has("readSharedSyncProtocolV2ById")
    && has("overwriteSharedSyncProtocolV2")
    && has("createSharedSyncProtocolV3") && has("readSharedSyncProtocolV3ById")) {
    record.protocolWrites = {
      readSharedSyncProtocolV2ById: record.readSharedSyncProtocolV2ById.bind(record),
      createSharedSyncProtocolV2: record.createSharedSyncProtocolV2.bind(record),
      overwriteSharedSyncProtocolV2: record.overwriteSharedSyncProtocolV2.bind(record),
      readSharedSyncProtocolV3ById: record.readSharedSyncProtocolV3ById.bind(record),
      createSharedSyncProtocolV3: record.createSharedSyncProtocolV3.bind(record),
      reuseVerifiedCreateObservation: surface === "webdav",
    };
  }
  if (surface !== "webdav" && has("getDriveItemMetadataByIds")) {
    record.batchMetadata = {
      getDriveItemMetadataByIds: record.getDriveItemMetadataByIds.bind(record),
    };
  }
  if (has("downloadFileResumableToPath")) {
    record.resumableDownload = {
      downloadToPath: record.downloadFileResumableToPath.bind(record),
    };
  }
  if (surface === "webdav") {
    if (has("readRemoteSnapshotManifest")
      && has("writeRemoteSnapshotManifest")
      && has("applyRemoteSnapshotFastPathIdentityObservation")
      && has("getLastIdentityLedgerObservation")
      && has("scanWebDavFolders")) {
      record.fastPath = {
        readRemoteSnapshotManifest:
          record.readRemoteSnapshotManifest.bind(record),
        writeRemoteSnapshotManifest:
          record.writeRemoteSnapshotManifest.bind(record),
        applyIdentityObservation:
          record.applyRemoteSnapshotFastPathIdentityObservation.bind(record),
        lastIdentityObservation:
          record.getLastIdentityLedgerObservation.bind(record),
        scanFolders: record.scanWebDavFolders.bind(record),
      };
    }
    if (has("readVerifiedIdentityLedger")
      && has("readIdentityLedgerForTrust")) {
      record.identityLedger = {
        readVerifiedIdentityLedger:
          record.readVerifiedIdentityLedger.bind(record),
        identityLedgerConfirmed:
          record.identityLedgerConfirmed !== false,
        setIdentityLedgerTrust:
          typeof record.setIdentityLedgerTrust === "function"
            ? record.setIdentityLedgerTrust.bind(record)
            : vi.fn(),
        readIdentityLedgerForTrust:
          record.readIdentityLedgerForTrust.bind(record),
      };
    }
    if (has("webDavRoundStats")) {
      record.diagnostics = {
        roundStats: record.webDavRoundStats.bind(record),
        capabilities: record.capabilities,
      };
    }
  }
  if (has("shouldAttemptLan") && has("downloadFileWithLan")
    && has("downloadFileToPathWithLan")) {
    record.lanTransfer = {
      shouldAttempt: record.shouldAttemptLan.bind(record),
      downloadWithLan: record.downloadFileWithLan.bind(record),
      downloadToPathWithLan: record.downloadFileToPathWithLan.bind(record),
    };
  }
}

/**
 * 7.6 中性元数据别名：mock 常只实现历史名；两边补齐为动态委托，调用时
 * 再查当前属性，后补的 spy／mock 实现也能被新名看到。
 */
function ensureNeutralMetadataAliases(record: Record<string, unknown>): void {
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ["getRemoteItemMetadata", "getDriveItemMetadata"],
    ["listRemoteItemVersionsById", "listDriveItemVersionsById"],
    ["restoreDeletedRemoteItemById", "restoreDeletedDriveItemById"],
  ];
  for (const [neutral, legacy] of pairs) {
    if (typeof record[neutral] !== "function" && typeof record[legacy] === "function") {
      record[neutral] = (...args: unknown[]) =>
        (record[legacy] as (...args: unknown[]) => unknown).apply(record, args);
    }
    if (typeof record[legacy] !== "function" && typeof record[neutral] === "function") {
      record[legacy] = (...args: unknown[]) =>
        (record[neutral] as (...args: unknown[]) => unknown).apply(record, args);
    }
  }
}

/** 给既有 mock 补预设：身份/能力面、必填方法桩与按方法派生的可选组。 */
export function applyProviderSurface<T extends object>(
  provider: T,
  surface: TestProviderSurface = "onedrive",
): T {
  const record = provider as unknown as Record<string, unknown>;
  record.capabilities ??= capabilitiesFor(surface);
  record.profile ??= profileFor(surface);
  ensureRequiredMethods(record);
  ensureNeutralMetadataAliases(record);
  attachGroups(record, surface);
  return provider;
}
