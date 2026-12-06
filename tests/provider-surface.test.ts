import { describe, expect, it, vi } from "vitest";
import { applyProviderSurface } from "./helpers/provider-surface";

function baseMock() {
  return {
    initVaultScope: vi.fn(async () => ({
      driveId: "drive",
      vaultFolderId: "vault",
      filesRootId: "root",
    })),
  };
}

describe("test provider surface presets", () => {
  it("none supplies required stubs but mounts no optional group", () => {
    const provider = applyProviderSurface(baseMock(), "none");
    expect(typeof (provider as never as Record<string, unknown>)
      .restoreVaultScopeByIdentity).toBe("function");
    expect(typeof (provider as never as Record<string, unknown>)
      .moveItemById).toBe("function");
    expect(typeof (provider as never as Record<string, unknown>)
      .renameItem).toBe("function");
    expect(typeof (provider as never as Record<string, unknown>)
      .getDriveItemMetadataById).toBe("function");
    expect("bootstrap" in provider).toBe(false);
    expect("protocolWrites" in provider).toBe(false);
    expect("fastPath" in provider).toBe(false);
    expect("batchMetadata" in provider).toBe(false);
    expect("lanTransfer" in provider).toBe(false);
  });

  it("onedrive mounts the groups its flat methods support", () => {
    const provider = applyProviderSurface({
      ...baseMock(),
      readCloudBootstrapV2: vi.fn(),
      readCloudBootstrapV2ById: vi.fn(),
      createCloudBootstrapV2: vi.fn(),
      updateCloudBootstrapV2: vi.fn(),
      createSharedSyncProtocolV2: vi.fn(),
      readSharedSyncProtocolV2ById: vi.fn(),
      overwriteSharedSyncProtocolV2: vi.fn(),
      createSharedSyncProtocolV3: vi.fn(),
      readSharedSyncProtocolV3ById: vi.fn(),
      getDriveItemMetadataByIds: vi.fn(),
      shouldAttemptLan: vi.fn(),
      downloadFileWithLan: vi.fn(),
      downloadFileToPathWithLan: vi.fn(),
    }, "onedrive");
    expect("bootstrap" in provider).toBe(true);
    expect("protocolWrites" in provider).toBe(true);
    expect("batchMetadata" in provider).toBe(true);
    expect("lanTransfer" in provider).toBe(true);
    expect("fastPath" in provider).toBe(false);
  });

  it("webdav mounts fastPath, identityLedger and diagnostics but not batchMetadata", () => {
    const provider = applyProviderSurface({
      ...baseMock(),
      readRemoteSnapshotManifest: vi.fn(),
      writeRemoteSnapshotManifest: vi.fn(),
      applyRemoteSnapshotFastPathIdentityObservation: vi.fn(),
      getLastIdentityLedgerObservation: vi.fn(),
      scanWebDavFolders: vi.fn(),
      readVerifiedIdentityLedger: vi.fn(),
      readIdentityLedgerForTrust: vi.fn(),
      webDavRoundStats: vi.fn(),
      getDriveItemMetadataByIds: vi.fn(),
    }, "webdav");
    expect("fastPath" in provider).toBe(true);
    expect("identityLedger" in provider).toBe(true);
    expect("diagnostics" in provider).toBe(true);
    expect("batchMetadata" in provider).toBe(false);
  });
});
