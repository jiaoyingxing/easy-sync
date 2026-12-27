import { describe, expect, it } from "vitest";
import type { DriveItem } from "../src/onedrive/types";
import {
  collectDeadFolderIssuePaths,
  convergeDeadFolderFactsV2,
  DEAD_FOLDER_ISSUE_CODES,
  PLANNER_DEAD_FOLDER_ISSUE_CODES,
} from "../src/sync/dead-folder-convergence";
import { convergeSamePathFolderReplacementsV2 } from "../src/sync/same-path-folder-replacement";
import { buildRemoteIndexV2 } from "../src/sync/remote-index-v2";
import { toRemoteScanFactsV1 } from "../src/sync/remote-facts-adapter";
import type {
  FolderAnchorV2,
  SyncAnchorV2,
  SyncStateEnvelopeV2,
} from "../src/sync/state-envelope-v2";
import {
  SyncActionType,
  type LocalFileEntry,
  type LocalFolderEntry,
} from "../src/sync/types";

const scope = {
  accountId: "account",
  driveId: "drive",
  vaultFolderId: "vault",
  filesRootId: "root",
};
const hashA = "a".repeat(64);
const size = 10;

function folderAnchor(
  remoteId: string,
  lastPath: string,
  parentRemoteId = scope.filesRootId,
): FolderAnchorV2 {
  return {
    anchorId: `folder:${remoteId}`,
    remoteId,
    lastPath,
    parentRemoteId,
    remoteETag: `etag-${remoteId}`,
    confirmedGeneration: 1,
    confirmedAt: 1,
  };
}

function fileAnchor(remoteId: string, lastPath: string): SyncAnchorV2 {
  return {
    anchorId: `file:${remoteId}`,
    remoteId,
    lastPath,
    contentHash: hashA,
    size,
    remoteETag: `etag-${remoteId}`,
    confirmedAt: 1,
    confirmedBy: "equal-read",
  };
}

function envelope(input: {
  remoteItems?: DriveItem[];
  folderAnchors?: FolderAnchorV2[];
  fileAnchors?: SyncAnchorV2[];
} = {}): SyncStateEnvelopeV2 {
  const folderId = "folder-notes";
  const items: DriveItem[] = input.remoteItems ?? [
    {
      id: folderId,
      name: "Notes",
      parentReference: { id: scope.filesRootId },
      folder: {},
      eTag: `etag-${folderId}`,
      cTag: `ctag-${folderId}`,
    },
    {
      id: "file-a",
      name: "a.md",
      parentReference: { id: folderId },
      file: { hashes: { sha256Hash: hashA } },
      size,
      eTag: "etag-a",
      cTag: "ctag-file-a",
    },
  ];
  const anchors = Object.fromEntries(
    (input.fileAnchors ?? [fileAnchor("file-a", "Notes/a.md")])
      .map((anchor) => [anchor.anchorId, anchor]),
  );
  const folders = Object.fromEntries(
    (input.folderAnchors ?? [folderAnchor(folderId, "Notes")])
      .map((anchor) => [anchor.anchorId, anchor]),
  );
  return {
    meta: { schemaVersion: 2, lifecycleEpoch: 1, commitSeq: 1, committedAt: 1 },
    scope,
    remoteIndex: buildRemoteIndexV2(
      toRemoteScanFactsV1(items),
      scope.filesRootId,
      null,
      1,
    ).index,
    anchors: { schemaVersion: 2, byAnchorId: anchors },
    folderAnchors: { schemaVersion: 2, byAnchorId: folders },
  };
}

function localFile(path: string): LocalFileEntry {
  return { path, hash: hashA, size, mtime: 1, binary: false };
}

function localFolders(...paths: string[]): LocalFolderEntry[] {
  return paths.map((path) => ({ path }));
}

const input = (
  state: SyncStateEnvelopeV2,
  patches: Partial<Parameters<typeof convergeDeadFolderFactsV2>[0]> = {},
) => ({
  envelope: state,
  issuePaths: ["Notes"],
  localFiles: [] as LocalFileEntry[],
  localFolders: [] as LocalFolderEntry[],
  localFolderScanComplete: true,
  includeFilePath: () => true,
  includeFolderPath: () => true,
  committedAt: 2,
  ...patches,
});

describe("dead folder convergence", () => {
  it("空锚点也先校验身份冲突：重复本地身份先被拒绝，不提前返回 unchanged", () => {
    const state = envelope({ folderAnchors: [], fileAnchors: [] });
    const localFiles = [localFile("Notes/a.md"), localFile("notes/a.md")];

    expect(
      convergeDeadFolderFactsV2(input(state, { issuePaths: [], localFiles })),
    ).toMatchObject({ status: "rejected", reason: "local-identity-conflict" });

    expect(
      convergeSamePathFolderReplacementsV2({
        envelope: state,
        localFiles,
        localFolders: [],
        localFolderScanComplete: true,
        includeFilePath: () => true,
        includeFolderPath: () => true,
        committedAt: 2,
      }),
    ).toMatchObject({ status: "rejected", reason: "local-identity-conflict" });
  });

  it("retires the folder/file anchors and the row when the whole lineage is gone", () => {
    const state = envelope({ remoteItems: [] });
    const result = convergeDeadFolderFactsV2(input(state));

    expect(result.status).toBe("changed");
    if (result.status !== "changed") return;
    expect(result.retiredFolderAnchors).toBe(1);
    expect(result.retiredFileAnchors).toBe(1);
    expect(result.retiredIssuePaths).toEqual(["Notes"]);
    expect(result.retiredFolderRemoteIds).toEqual(["folder-notes"]);
    expect(result.retiredFolderPaths).toEqual(["Notes"]);
    expect(result.retiredFileRemoteIds).toEqual(["file-a"]);
    expect(Object.keys(result.envelope.folderAnchors!.byAnchorId)).toEqual([]);
    expect(Object.keys(result.envelope.anchors.byAnchorId)).toEqual([]);
    expect(result.envelope.meta.commitSeq).toBe(2);
  });

  it("keeps everything when the remote identity moved to another path", () => {
    const state = envelope({
      remoteItems: [{
        id: "folder-notes",
        name: "Archive",
        parentReference: { id: scope.filesRootId },
        folder: {},
        eTag: "etag-folder-notes",
        cTag: "ctag-folder-notes",
      }],
      folderAnchors: [folderAnchor("folder-notes", "Notes")],
      fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
    });

    expect(convergeDeadFolderFactsV2(input(state)).status).toBe("unchanged");
  });

  it("keeps the root when a descendant anchor is still alive", () => {
    const state = envelope({
      remoteItems: [],
      folderAnchors: [folderAnchor("folder-notes", "Notes")],
      fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
    });
    // The file id is still present in an external remote index fact: build a
    // second envelope whose remote index still has the file at a new path.
    const withLiveFile = envelope({
      remoteItems: [{
        id: "file-a",
        name: "a.md",
        parentReference: { id: scope.filesRootId },
        file: { hashes: { sha256Hash: hashA } },
        size,
        eTag: "etag-a",
        cTag: "ctag-file-a",
      }],
      folderAnchors: state.folderAnchors!.byAnchorId
        ? [folderAnchor("folder-notes", "Notes")]
        : [],
      fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
    });

    expect(convergeDeadFolderFactsV2(input(withLiveFile)).status).toBe("unchanged");
  });

  it("keeps the row when a local folder still exists at the path", () => {
    const state = envelope({ remoteItems: [] });
    const result = convergeDeadFolderFactsV2(input(state, {
      localFolders: localFolders("Notes"),
    }));

    expect(result.status).toBe("unchanged");
  });

  it("keeps the row when a local file still exists at the path", () => {
    const state = envelope({ remoteItems: [] });
    const result = convergeDeadFolderFactsV2(input(state, {
      localFiles: [localFile("Notes")],
    }));

    expect(result.status).toBe("unchanged");
  });

  it("retires an orphan row path even when no anchor matches it", () => {
    const state = envelope({ remoteItems: [] });
    const result = convergeDeadFolderFactsV2(input(state, {
      issuePaths: ["ghost"],
    }));

    expect(result.status).toBe("changed");
    if (result.status !== "changed") return;
    expect(result.retiredFolderAnchors).toBe(1);
    expect(result.retiredIssuePaths).toEqual(["ghost"]);
  });

  it("rejects without a complete remote index", () => {
    const state = envelope({ remoteItems: [] });
    state.remoteIndex = { ...state.remoteIndex, complete: false };

    expect(convergeDeadFolderFactsV2(input(state))).toMatchObject({
      status: "rejected",
      reason: "remote-index-incomplete",
    });
  });

  it("rejects without a complete local folder scan", () => {
    const state = envelope({ remoteItems: [] });

    expect(convergeDeadFolderFactsV2(input(state, {
      localFolderScanComplete: false,
    }))).toMatchObject({
      status: "rejected",
      reason: "local-folder-scan-incomplete",
    });
  });

  it("is idempotent after the first retirement", () => {
    const state = envelope({ remoteItems: [] });
    const first = convergeDeadFolderFactsV2(input(state));
    expect(first.status).toBe("changed");
    if (first.status !== "changed") return;

    const second = convergeDeadFolderFactsV2(input(first.envelope, {
      issuePaths: [],
    }));
    expect(second.status).toBe("unchanged");
  });

  it("keeps a live anchored descendant below a dead-looking ancestor", () => {
    const state = envelope({
      remoteItems: [{
        id: "folder-sub",
        name: "sub",
        parentReference: { id: scope.filesRootId },
        folder: {},
        eTag: "etag-folder-sub",
        cTag: "ctag-folder-sub",
      }],
      folderAnchors: [
        folderAnchor("folder-notes", "Notes"),
        folderAnchor("folder-sub", "Notes/sub"),
      ],
      fileAnchors: [],
    });

    const result = convergeDeadFolderFactsV2(input(state));

    expect(result.status).toBe("unchanged");
  });

  it("keeps a dead-looking ancestor row while a live anchor sits deeper", () => {
    const state = envelope({
      remoteItems: [{
        id: "folder-sub",
        name: "sub",
        parentReference: { id: scope.filesRootId },
        folder: {},
        eTag: "etag-folder-sub",
        cTag: "ctag-folder-sub",
      }],
      folderAnchors: [folderAnchor("folder-sub", "Notes/sub")],
      fileAnchors: [],
    });

    const result = convergeDeadFolderFactsV2(input(state, {
      issuePaths: ["Notes"],
    }));

    expect(result.status).toBe("unchanged");
  });

  it("retires a live-replacement-shaped row only when the path is gone", () => {
    const state = envelope({ remoteItems: [] });
    const dead = convergeDeadFolderFactsV2(input(state, {
      issuePaths: ["Notes"],
    }));
    expect(dead.status).toBe("changed");

    const replacement = envelope({
      remoteItems: [{
        id: "folder-notes-replacement",
        name: "Notes",
        parentReference: { id: scope.filesRootId },
        folder: {},
        eTag: "etag-folder-notes-replacement",
        cTag: "ctag-folder-notes-replacement",
      }],
      folderAnchors: [folderAnchor("folder-notes", "Notes")],
      fileAnchors: [],
    });
    expect(convergeDeadFolderFactsV2(input(replacement, {
      issuePaths: ["Notes"],
    })).status).toBe("unchanged");
  });
});

describe("dead folder issue code sets", () => {
  it("keeps the sidebar set at the original six codes", () => {
    expect([...DEAD_FOLDER_ISSUE_CODES].sort()).toEqual([
      "anchored-folder-missing-remote",
      "local-rename-evidence-conflict",
      "local-subtree-changed",
      "parent-chain-incomplete",
      "remote-subtree-changed",
      "target-occupied",
    ]);
  });

  it("adds the three planner-derived folder rows to the plan-pre set", () => {
    expect([...PLANNER_DEAD_FOLDER_ISSUE_CODES].sort()).toEqual([
      "anchored-folder-missing-local",
      "anchored-folder-missing-remote",
      "folder-location-choice",
      "local-rename-evidence-conflict",
      "local-subtree-changed",
      "parent-chain-incomplete",
      "remote-subtree-changed",
      "target-occupied",
      "unanchored-shared-folder",
    ]);
  });

  it("collects only non-empty folder-deferred paths from the widened set", () => {
    expect(collectDeadFolderIssuePaths([
      {
        path: "Notes",
        actionType: SyncActionType.FolderDeferred,
        issueCode: "anchored-folder-missing-local",
      },
      {
        path: "Notes",
        actionType: SyncActionType.FolderDeferred,
        issueCode: "unanchored-shared-folder",
      },
      {
        path: "Photos",
        actionType: SyncActionType.FolderDeferred,
        issueCode: "folder-location-choice",
      },
      {
        path: "Notes/a.md",
        actionType: SyncActionType.FolderDeferred,
        issueCode: "identity-replacement-ambiguous",
      },
      {
        path: "Notes/a.md",
        actionType: SyncActionType.Conflict,
        issueCode: "target-occupied",
      },
      {
        path: "",
        actionType: SyncActionType.FolderDeferred,
        issueCode: "target-occupied",
      },
      {
        path: "Notes",
        actionType: SyncActionType.FolderDeferred,
      },
    ])).toEqual(["Notes", "Photos"]);
  });
});
