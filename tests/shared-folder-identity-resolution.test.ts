import { describe, expect, it } from "vitest";
import type { DriveItem } from "../src/onedrive/types";
import { buildRemoteIndexV2 } from "../src/sync/remote-index-v2";
import { toRemoteScanFactsV1 } from "../src/sync/remote-facts-adapter";
import { buildSharedFolderIdentityResolutionSnapshotV1 } from "../src/sync/shared-folder-identity-resolution";
import type {
  FolderAnchorV2,
  SyncStateEnvelopeV2,
} from "../src/sync/state-envelope-v2";
import type { LocalFolderEntry } from "../src/sync/types";

const scope = {
  accountId: "account",
  driveId: "drive",
  vaultFolderId: "vault",
  filesRootId: "root",
};

/** A local empty folder whose tracked cloud identity died and whose live
 *  same-path replacement is anchored only by planning (not yet fused). */
function envelope(): SyncStateEnvelopeV2 {
  const items: DriveItem[] = [{
    id: "live-folder",
    name: "Inbox",
    parentReference: { id: scope.filesRootId },
    folder: {},
    eTag: "etag-live-folder",
    cTag: "ctag-live-folder",
  }];
  const stale: FolderAnchorV2 = {
    anchorId: "folder:stale-folder",
    remoteId: "stale-folder",
    lastPath: "Inbox",
    parentRemoteId: scope.filesRootId,
    remoteETag: "etag-stale-folder",
    confirmedGeneration: 1,
    confirmedAt: 1,
  };
  return {
    meta: { schemaVersion: 2, lifecycleEpoch: 1, commitSeq: 1, committedAt: 1 },
    scope,
    remoteIndex: buildRemoteIndexV2(
      toRemoteScanFactsV1(items),
      scope.filesRootId,
      null,
      1,
    ).index,
    anchors: { schemaVersion: 2, byAnchorId: {} },
    folderAnchors: {
      schemaVersion: 2,
      byAnchorId: { [stale.anchorId]: stale },
    },
  };
}

function facts(allowSamePathSharedFolderReview: boolean) {
  return {
    envelope: envelope(),
    localFiles: [],
    localFolders: [{ path: "Inbox" }] as LocalFolderEntry[],
    localFolderScanComplete: true,
    includeFilePath: () => true,
    includeFolderPath: () => true,
    allowSamePathSharedFolderReview,
  };
}

describe("shared-folder identity resolution snapshot", () => {
  it("re-plans an empty same-path pair with the live plan's review flag", () => {
    const outcome = buildSharedFolderIdentityResolutionSnapshotV1(
      "Inbox",
      facts(true),
    );

    expect(outcome.status).toBe("ready");
    if (outcome.status !== "ready") return;
    expect(outcome.snapshot).toMatchObject({
      path: "Inbox",
      folders: [expect.objectContaining({
        path: "Inbox",
        driveId: "live-folder",
      })],
    });
    expect(outcome.snapshot.summary.localFiles).toBe(0);
    expect(outcome.snapshot.summary.remoteFiles).toBe(0);
  });

  it("keeps the ordinary remote-deletion reading when the flag is off", () => {
    expect(
      buildSharedFolderIdentityResolutionSnapshotV1("Inbox", facts(false)).status,
    ).toBe("unavailable");
  });
});
