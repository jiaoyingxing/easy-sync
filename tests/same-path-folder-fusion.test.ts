import { describe, expect, it } from "vitest";
import type { DriveItem } from "../src/onedrive/types";
import {
  convergeSamePathFolderFusionsV2,
  SAME_PATH_FOLDER_FUSE_MAX_CONFLICTS,
} from "../src/sync/same-path-folder-fusion";
import { buildRemoteIndexV2 } from "../src/sync/remote-index-v2";
import { toRemoteScanFactsV1 } from "../src/sync/remote-facts-adapter";
import type {
  FolderAnchorV2,
  SyncAnchorV2,
  SyncStateEnvelopeV2,
} from "../src/sync/state-envelope-v2";
import type { LocalFileEntry, LocalFolderEntry } from "../src/sync/types";

const scope = {
  accountId: "account",
  driveId: "drive",
  vaultFolderId: "vault",
  filesRootId: "root",
};
const hashA = "a".repeat(64);
const hashB = "b".repeat(64);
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

function remoteFile(
  id: string,
  name: string,
  parentId: string,
  hash: string,
): DriveItem {
  return {
    id,
    name,
    parentReference: { id: parentId },
    file: { hashes: { sha256Hash: hash } },
    size,
    eTag: `etag-${id}`,
    cTag: `ctag-${id}`,
  };
}

function envelope(input: {
  remoteItems?: DriveItem[];
  folderAnchors?: FolderAnchorV2[];
  fileAnchors?: SyncAnchorV2[];
} = {}): SyncStateEnvelopeV2 {
  const liveFolder: DriveItem = {
    id: "live-folder",
    name: "Notes",
    parentReference: { id: scope.filesRootId },
    folder: {},
    eTag: "etag-live-folder",
    cTag: "ctag-live-folder",
  };
  const items = input.remoteItems ?? [
    liveFolder,
    remoteFile("live-a", "a.md", "live-folder", hashA),
    remoteFile("live-b", "b.md", "live-folder", hashB),
  ];
  const folders = Object.fromEntries(
    (input.folderAnchors ?? [folderAnchor("stale-folder", "Notes")])
      .map((anchor) => [anchor.anchorId, anchor]),
  );
  const files = Object.fromEntries(
    (input.fileAnchors ?? [
      fileAnchor("old-a", "Notes/a.md"),
      fileAnchor("old-b", "Notes/b.md"),
    ]).map((anchor) => [anchor.anchorId, anchor]),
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
    anchors: { schemaVersion: 2, byAnchorId: files },
    folderAnchors: { schemaVersion: 2, byAnchorId: folders },
  };
}

function localFile(path: string, hash = hashA): LocalFileEntry {
  return { path, hash, size, mtime: 1, binary: false };
}

function localFolders(...paths: string[]): LocalFolderEntry[] {
  return paths.map((path) => ({ path }));
}

/** A child folder whose cloud identity (and its parent's) was re-created in
 *  place: the stale child anchor still records the old parent id, while the
 *  live parent at the same path is already anchored with its new id. */
function parentReplacedEnvelope(input: {
  liveParentAnchored?: boolean;
  oldParentAlive?: boolean;
  topLevel?: boolean;
} = {}): SyncStateEnvelopeV2 {
  const childPath = input.topLevel ? "Notes" : "Parent/Notes";
  const liveParentId = input.topLevel ? scope.filesRootId : "new-parent";
  const items: DriveItem[] = [
    ...(input.topLevel
      ? []
      : [{
          id: "new-parent",
          name: "Parent",
          parentReference: { id: scope.filesRootId },
          folder: {},
          eTag: "etag-new-parent",
          cTag: "ctag-new-parent",
        }]),
    {
      id: "live-folder",
      name: "Notes",
      parentReference: { id: liveParentId },
      folder: {},
      eTag: "etag-live-folder",
      cTag: "ctag-live-folder",
    },
    remoteFile("live-a", "a.md", "live-folder", hashA),
    remoteFile("live-b", "b.md", "live-folder", hashB),
  ];
  if (input.oldParentAlive) {
    items.push({
      id: "old-parent",
      name: "Elsewhere",
      parentReference: { id: scope.filesRootId },
      folder: {},
      eTag: "etag-old-parent",
      cTag: "ctag-old-parent",
    });
  }
  const folderAnchors = [
    ...(input.topLevel || input.liveParentAnchored === false
      ? []
      : [folderAnchor("new-parent", "Parent")]),
    folderAnchor("stale-folder", childPath, "old-parent"),
  ];
  const fileAnchors = [
    fileAnchor("old-a", `${childPath}/a.md`),
    fileAnchor("old-b", `${childPath}/b.md`),
  ];
  return envelope({ remoteItems: items, folderAnchors, fileAnchors });
}

const input = (
  state: SyncStateEnvelopeV2,
  patches: Partial<Parameters<typeof convergeSamePathFolderFusionsV2>[0]> = {},
) => ({
  envelope: state,
  localFiles: [
    localFile("Notes/a.md", hashA),
    localFile("Notes/b.md", hashB),
  ],
  localFolders: localFolders("Notes"),
  localFolderScanComplete: true,
  includeFilePath: () => true,
  includeFolderPath: () => true,
  committedAt: 2,
  ...patches,
});

describe("same-path folder fusion", () => {
  it("fuses identical files onto the live same-path folder", () => {
    const result = convergeSamePathFolderFusionsV2(input(envelope()));

    expect(result.status).toBe("changed");
    if (result.status !== "changed") return;
    expect(result.fused).toBe(1);
    const folderAnchors = result.envelope.folderAnchors!.byAnchorId;
    expect(folderAnchors["folder:live-folder"]).toMatchObject({
      remoteId: "live-folder",
      lastPath: "Notes",
    });
    expect(folderAnchors["folder:stale-folder"]).toBeUndefined();
    const fileAnchors = result.envelope.anchors.byAnchorId;
    expect(Object.keys(fileAnchors).sort()).toEqual([
      "file:live-a",
      "file:live-b",
    ]);
    expect(fileAnchors["file:live-a"]).toMatchObject({
      remoteId: "live-a",
      lastPath: "Notes/a.md",
    });
    expect(result.envelope.meta.commitSeq).toBe(2);
  });

  it("keeps the rebind history when the fused file already had one", () => {
    const oldA: SyncAnchorV2 = {
      ...fileAnchor("old-a", "Notes/a.md"),
      ancestorHash: hashA,
      previousAncestorHashes: [{ hash: hashB, size, at: 1 }],
    };
    const result = convergeSamePathFolderFusionsV2(input(envelope({
      fileAnchors: [oldA, fileAnchor("old-b", "Notes/b.md")],
    })));

    expect(result.status).toBe("changed");
    if (result.status !== "changed") return;
    expect(result.envelope.anchors.byAnchorId["file:live-a"]).toMatchObject({
      contentHash: hashA,
      ancestorHash: hashA,
      previousAncestorHashes: [{ hash: hashB, size, at: 1 }],
    });
  });

  it("fuses when only a few same-path files differ, leaving them unanchored for the file planner", () => {
    const result = convergeSamePathFolderFusionsV2(input(envelope(), {
      localFiles: [
        localFile("Notes/a.md", hashA),
        localFile("Notes/b.md", "c".repeat(64)),
      ],
    }));

    expect(result.status).toBe("changed");
    if (result.status !== "changed") return;
    expect(result.fused).toBe(1);
    expect(Object.keys(result.envelope.anchors.byAnchorId)).toEqual([
      "file:live-a",
    ]);
  });

  it("stays unchanged when the number of differing files exceeds the fusion threshold", () => {
    const items: DriveItem[] = [{
      id: "live-folder",
      name: "Notes",
      parentReference: { id: scope.filesRootId },
      folder: {},
      eTag: "etag-live-folder",
      cTag: "ctag-live-folder",
    }];
    const localFiles: LocalFileEntry[] = [];
    for (let index = 0; index < SAME_PATH_FOLDER_FUSE_MAX_CONFLICTS + 1; index++) {
      items.push(remoteFile(`live-${index}`, `${index}.md`, "live-folder", hashA));
      localFiles.push(localFile(`Notes/${index}.md`, hashB));
    }
    const result = convergeSamePathFolderFusionsV2(input(envelope({
      remoteItems: items,
      fileAnchors: [],
    }), { localFiles }));

    expect(result.status).toBe("unchanged");
  });

  it("stays unchanged when there is no stale anchor (missing-mapping owns it)", () => {
    expect(convergeSamePathFolderFusionsV2(input(envelope({
      folderAnchors: [],
      fileAnchors: [],
    }))).status).toBe("unchanged");
  });

  it("stays unchanged when the old remote id is still alive at another path", () => {
    const state = envelope({
      remoteItems: [
        {
          id: "live-folder",
          name: "Notes",
          parentReference: { id: scope.filesRootId },
          folder: {},
          eTag: "etag-live-folder",
          cTag: "ctag-live-folder",
        },
        {
          id: "stale-folder",
          name: "OldNotes",
          parentReference: { id: scope.filesRootId },
          folder: {},
          eTag: "etag-stale-folder",
          cTag: "ctag-stale-folder",
        },
      ],
    });

    expect(convergeSamePathFolderFusionsV2(input(state)).status).toBe("unchanged");
  });

  it("stays unchanged when a live file is already anchored outside the subtree", () => {
    const state = envelope({
      fileAnchors: [fileAnchor("live-a", "Elsewhere/a.md")],
    });

    expect(convergeSamePathFolderFusionsV2(input(state)).status).toBe("unchanged");
  });

  it("counts a type mismatch as a conflict", () => {
    const state = envelope({
      remoteItems: [
        {
          id: "live-folder",
          name: "Notes",
          parentReference: { id: scope.filesRootId },
          folder: {},
          eTag: "etag-live-folder",
          cTag: "ctag-live-folder",
        },
        {
          id: "live-dir",
          name: "x",
          parentReference: { id: "live-folder" },
          folder: {},
          eTag: "etag-live-dir",
          cTag: "ctag-live-dir",
        },
      ],
      fileAnchors: [],
    });

    const result = convergeSamePathFolderFusionsV2(input(state, {
      localFiles: [localFile("Notes/x", hashA)],
    }));

    expect(result.status).toBe("changed");
    if (result.status !== "changed") return;
    expect(Object.keys(result.envelope.anchors.byAnchorId)).toEqual([]);
  });

  it("fuses a dead child whose parent was replaced in place and confirmed", () => {
    // Whole-tree replacement (cloud delete + restore/re-upload) changes every
    // id, including the parent's. The parent did not move: its live identity
    // is anchored at the same path, so the child's same-path pair is still the
    // same logical folder.
    const state = parentReplacedEnvelope();
    const result = convergeSamePathFolderFusionsV2(input(state, {
      localFiles: [
        localFile("Parent/Notes/a.md", hashA),
        localFile("Parent/Notes/b.md", hashB),
      ],
      localFolders: localFolders("Parent", "Parent/Notes"),
    }));

    expect(result.status).toBe("changed");
    if (result.status !== "changed") return;
    expect(result.envelope.folderAnchors!.byAnchorId["folder:live-folder"])
      .toMatchObject({
        lastPath: "Parent/Notes",
        parentRemoteId: "new-parent",
      });
    expect(result.envelope.folderAnchors!.byAnchorId["folder:stale-folder"])
      .toBeUndefined();
  });

  it("fuses an empty dead child under a confirmed in-place parent", () => {
    // The empty-folder shape from the field report: the local side has no
    // content, so the merge profile accepts the live identity without a user
    // question once the parent handoff is provable.
    const state = parentReplacedEnvelope();
    const result = convergeSamePathFolderFusionsV2(input(state, {
      localFiles: [],
      localFolders: localFolders("Parent", "Parent/Notes"),
    }));

    expect(result.status).toBe("changed");
    if (result.status !== "changed") return;
    expect(result.envelope.folderAnchors!.byAnchorId["folder:live-folder"])
      .toMatchObject({
        lastPath: "Parent/Notes",
        parentRemoteId: "new-parent",
      });
    expect(result.envelope.anchors.byAnchorId).toEqual({});
  });

  it("fuses a top-level dead child whose live parent is the stable files root", () => {
    const state = parentReplacedEnvelope({ topLevel: true });

    expect(convergeSamePathFolderFusionsV2(input(state)).status).toBe("changed");
  });

  it("stays unchanged when the recorded parent id is still alive elsewhere", () => {
    // The old parent may still own this child at another path; adopting the
    // replacement under the same name would guess which one moved.
    const state = parentReplacedEnvelope({ oldParentAlive: true });
    const result = convergeSamePathFolderFusionsV2(input(state, {
      localFiles: [
        localFile("Parent/Notes/a.md", hashA),
        localFile("Parent/Notes/b.md", hashB),
      ],
      localFolders: localFolders("Parent", "Parent/Notes"),
    }));

    expect(result.status).toBe("unchanged");
  });

  it("stays unchanged when the live parent has no confirmed anchor", () => {
    // The parent's own fusion/mapping has not run yet: wait for it instead of
    // adopting a child under an unconfirmed parent.
    const state = parentReplacedEnvelope({ liveParentAnchored: false });
    const result = convergeSamePathFolderFusionsV2(input(state, {
      localFiles: [
        localFile("Parent/Notes/a.md", hashA),
        localFile("Parent/Notes/b.md", hashB),
      ],
      localFolders: localFolders("Parent", "Parent/Notes"),
    }));

    expect(result.status).toBe("unchanged");
  });

  it("fuses a case-only dead anchor with the live cloud spelling", () => {
    const state = envelope({
      folderAnchors: [folderAnchor("stale-folder", "notes")],
    });
    const result = convergeSamePathFolderFusionsV2(input(state, {
      localFiles: [
        localFile("notes/a.md", hashA),
        localFile("notes/b.md", hashB),
      ],
      localFolders: localFolders("notes"),
    }));

    expect(result.status).toBe("changed");
    if (result.status !== "changed") return;
    expect(result.envelope.folderAnchors!.byAnchorId["folder:live-folder"])
      .toMatchObject({ lastPath: "Notes", remoteId: "live-folder" });
  });

  it("stays unchanged when both sides have files and none are identical", () => {
    const state = envelope({ fileAnchors: [] });
    const result = convergeSamePathFolderFusionsV2(input(state, {
      localFiles: [localFile("Notes/local.md", hashA)],
    }));

    expect(result.status).toBe("unchanged");
  });

  it("rejects an incomplete remote index", () => {
    const state = envelope();
    state.remoteIndex = { ...state.remoteIndex, complete: false };

    expect(convergeSamePathFolderFusionsV2(input(state))).toMatchObject({
      status: "rejected",
      reason: "remote-index-incomplete",
    });
  });

  it("rejects an incomplete local folder scan", () => {
    expect(convergeSamePathFolderFusionsV2(input(envelope(), {
      localFolderScanComplete: false,
    }))).toMatchObject({
      status: "rejected",
      reason: "local-folder-scan-incomplete",
    });
  });

  it("fuses only the matching identity bucket among several anchors", () => {
    const state = envelope({
      folderAnchors: [
        folderAnchor("other-folder", "Archive"),
        folderAnchor("stale-folder", "Notes"),
      ],
    });

    expect(convergeSamePathFolderFusionsV2(input(state)).status).toBe("changed");
  });

  it("stays unchanged when includeFolderPath filters the candidate out", () => {
    const result = convergeSamePathFolderFusionsV2(input(envelope(), {
      includeFolderPath: (path) => path !== "Notes",
    }));

    expect(result.status).toBe("unchanged");
  });

  it("stays unchanged when the cloud spelling is preserved", () => {
    const result = convergeSamePathFolderFusionsV2(input(envelope({
      folderAnchors: [folderAnchor("stale-folder", "notes")],
    }), {
      localFiles: [
        localFile("notes/a.md", hashA),
        localFile("notes/b.md", hashB),
      ],
      localFolders: localFolders("notes"),
      preserveFolderPath: (path) => path === "Notes",
    }));

    expect(result.status).toBe("unchanged");
  });

  it("stays unchanged when the live folder already belongs to another anchor", () => {
    const state = envelope({
      folderAnchors: [
        folderAnchor("stale-folder", "Notes"),
        folderAnchor("live-folder", "Archived"),
      ],
    });

    expect(convergeSamePathFolderFusionsV2(input(state)).status).toBe("unchanged");
  });

  it("is idempotent after the first fusion", () => {
    const first = convergeSamePathFolderFusionsV2(input(envelope()));
    expect(first.status).toBe("changed");
    if (first.status !== "changed") return;

    const second = convergeSamePathFolderFusionsV2(input(first.envelope));
    expect(second.status).toBe("unchanged");
  });
});
