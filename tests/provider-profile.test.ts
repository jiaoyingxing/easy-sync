import { describe, expect, it } from "vitest";
import { OneDriveClient } from "../src/onedrive/client";
import {
  ONEDRIVE_CAPABILITIES,
  ONEDRIVE_PROVIDER_PROFILE,
} from "../src/onedrive/capabilities";
import { WebDavProvider } from "../src/providers/webdav/webdav-provider";
import type { ProviderCapabilities } from "../src/sync/provider-capabilities";

function webdavProvider(capabilities: ProviderCapabilities): WebDavProvider {
  const client = {
    endpoint: "https://webdav.example/vault",
    capabilities,
  };
  return new WebDavProvider({
    client: client as never,
    driveId: "drive-id",
  });
}

describe("OneDrive profile", () => {
  it("derives all eight fields from the frozen capability constant", () => {
    const client = new OneDriveClient((async () => "token") as never);
    const profile = client.profile;

    expect(profile).toBe(ONEDRIVE_PROVIDER_PROFILE);
    expect(profile.identity).toBe("stable-id");
    expect(profile.changeFeed).toBe("cursor");
    expect(profile.conditionalDelete).toBe(ONEDRIVE_CAPABILITIES.conditionalDelete);
    expect(profile.singlePutLimitBytes).toBeUndefined();
    expect(profile.fileMove).toBe("by-id");
    expect(profile.naming).toBeUndefined();
    expect(profile.byteSignal).toBe("incremental");
    expect(profile.capabilities).toBe(ONEDRIVE_CAPABILITIES);
  });
});

describe("WebDAV profile", () => {
  it("derives all eight fields from the live capability getter", () => {
    const capabilities = {
      ...ONEDRIVE_CAPABILITIES,
      stableIdentity: false,
      deltaCursor: false,
      conditionalDelete: false,
      maxSinglePutBytes: 123,
    };
    const provider = webdavProvider(capabilities);
    const profile = provider.profile;

    expect(profile.identity).toBe("path");
    expect(profile.changeFeed).toBe("full-scan");
    expect(profile.conditionalDelete).toBe(false);
    expect(profile.singlePutLimitBytes).toBe(123);
    expect(profile.fileMove).toBe("by-path");
    expect(profile.naming).toBeUndefined();
    expect(profile.byteSignal).toBe("whole-body");
    expect(profile.capabilities).toBe(capabilities);
  });

  it("recomputes conditionalDelete and singlePutLimitBytes from the live probe", () => {
    const capabilities = {
      ...ONEDRIVE_CAPABILITIES,
      stableIdentity: false,
      deltaCursor: false,
      conditionalDelete: false,
      maxSinglePutBytes: 123,
    };
    const provider = webdavProvider(capabilities);

    expect(provider.profile.conditionalDelete).toBe(false);
    expect(provider.profile.singlePutLimitBytes).toBe(123);

    capabilities.conditionalDelete = true;
    capabilities.maxSinglePutBytes = 456;
    expect(provider.profile.conditionalDelete).toBe(true);
    expect(provider.profile.singlePutLimitBytes).toBe(456);
  });
});

describe("optional capability groups", () => {
  it("OneDrive does not mount fastPath, identityLedger or diagnostics", () => {
    const client = new OneDriveClient((async () => "token") as never);
    expect("fastPath" in client).toBe(false);
    expect("identityLedger" in client).toBe(false);
    expect("diagnostics" in client).toBe(false);
  });

  it("WebDAV exposes the three groups and keeps identity trust live", () => {
    const capabilities = {
      ...ONEDRIVE_CAPABILITIES,
      stableIdentity: false,
      deltaCursor: false,
    };
    const provider = webdavProvider(capabilities);

    expect(Object.keys(provider.fastPath).sort()).toEqual([
      "applyIdentityObservation",
      "lastIdentityObservation",
      "readRemoteSnapshotManifest",
      "scanFolders",
      "writeRemoteSnapshotManifest",
    ]);
    expect(typeof provider.fastPath.scanFolders).toBe("function");
    expect(provider.identityLedger.identityLedgerConfirmed).toBe(false);
    provider.identityLedger.setIdentityLedgerTrust(true);
    expect(provider.identityLedger.identityLedgerConfirmed).toBe(true);
    expect(provider.profile.capabilities).toBe(capabilities);
    expect(provider.diagnostics).not.toHaveProperty("capabilities");
    expect(Object.keys(provider.diagnostics)).toEqual(["roundStats"]);
    expect(typeof provider.diagnostics.roundStats).toBe("function");
  });
});

describe("remaining optional capability groups", () => {
  it("mounts OneDrive's bootstrap, protocolWrites, batchMetadata and lanTransfer only", () => {
    const client = new OneDriveClient((async () => "token") as never);
    expect(Object.keys(client.bootstrap).sort()).toEqual([
      "createCloudBootstrapV2",
      "readCloudBootstrapV2",
      "readCloudBootstrapV2ById",
      "updateCloudBootstrapV2",
    ]);
    expect(client.protocolWrites.reuseVerifiedCreateObservation).toBe(false);
    expect(typeof client.batchMetadata.getDriveItemMetadataByIds).toBe("function");
    expect(typeof client.lanTransfer.shouldAttempt).toBe("function");
    expect("resumableDownload" in client).toBe(false);
  });

  it("mounts WebDAV's bootstrap, protocolWrites, resumableDownload and lanTransfer only", () => {
    const provider = webdavProvider({
      ...ONEDRIVE_CAPABILITIES,
      stableIdentity: false,
      deltaCursor: false,
    });
    expect(Object.keys(provider.bootstrap).sort()).toEqual([
      "createCloudBootstrapV2",
      "readCloudBootstrapV2",
      "readCloudBootstrapV2ById",
      "updateCloudBootstrapV2",
    ]);
    expect(provider.protocolWrites.reuseVerifiedCreateObservation).toBe(true);
    expect(typeof provider.resumableDownload.downloadToPath).toBe("function");
    expect(typeof provider.lanTransfer.downloadWithLan).toBe("function");
    expect("batchMetadata" in provider).toBe(false);
  });
});
