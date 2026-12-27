import { describe, expect, it } from "vitest";
import type { DriveItem } from "../src/onedrive/types";
import {
  deriveMissingFolderMappingCandidatesV2,
  planFolderStateV2,
  projectFolderIdentitiesForMove as projectFolderStateIdentitiesForMove,
} from "../src/sync/folder-state-v2";
import {
  acceptReviewedFolderSubtreeRestoreV2,
  buildEmptyFolderResolutionSnapshotV1,
  buildFolderLocationResolutionSnapshotV1,
  buildFolderSubtreeReviewSnapshotV1,
} from "../src/sync/empty-folder-resolution";
import { buildRemoteIndexV2 } from "../src/sync/remote-index-v2";
import { toRemoteScanFactsV1 } from "../src/sync/remote-facts-adapter";
import { buildSharedFolderIdentityResolutionSnapshotV1 } from "../src/sync/shared-folder-identity-resolution";
import {
  projectFolderIdentitiesForMove as projectCanonicalIdentitiesForMove,
  shouldPauseCanonicalPlanForReviewV2,
  summarizeCanonicalPlanReviewV2,
} from "../src/sync/canonical-plan-v2";
import { canonicalPlannerStateFromEnvelopeV2 } from "../src/sync/canonical-planner-state-v2";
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
const hashB = "b".repeat(64);

interface FolderSpec {
  id: string;
  name: string;
  parentId?: string;
  cTag?: string | null;
}

interface FileSpec {
  id: string;
  name: string;
  parentId: string;
  hash?: string;
  size?: number;
}

function envelope(input: {
  folders?: FolderSpec[];
  files?: FileSpec[];
  folderAnchors?: FolderAnchorV2[] | null;
  fileAnchors?: SyncAnchorV2[];
  commitSeq?: number;
}): SyncStateEnvelopeV2 {
  const remoteItems: DriveItem[] = [
    ...(input.folders ?? []).map((folder): DriveItem => ({
      id: folder.id,
      name: folder.name,
      parentReference: { id: folder.parentId ?? scope.filesRootId },
      folder: {},
      eTag: `etag-${folder.id}`,
      cTag: folder.cTag === null
        ? undefined
        : folder.cTag ?? `ctag-${folder.id}`,
    })),
    ...(input.files ?? []).map((file): DriveItem => ({
      id: file.id,
      name: file.name,
      parentReference: { id: file.parentId },
      file: { hashes: { sha256Hash: file.hash ?? hashA } },
      size: file.size ?? 10,
      eTag: `etag-${file.id}`,
      cTag: `ctag-${file.id}`,
    })),
  ];
  const commitSeq = input.commitSeq ?? 1;
  const result: SyncStateEnvelopeV2 = {
    meta: {
      schemaVersion: 2,
      lifecycleEpoch: 1,
      commitSeq,
      committedAt: 1,
    },
    scope,
    remoteIndex: buildRemoteIndexV2(
      toRemoteScanFactsV1(remoteItems),
      scope.filesRootId,
      null,
      1,
    ).index,
    anchors: {
      schemaVersion: 2,
      byAnchorId: Object.fromEntries(
        (input.fileAnchors ?? []).map((anchor) => [anchor.anchorId, anchor]),
      ),
    },
  };
  if (input.folderAnchors !== null) {
    result.folderAnchors = {
      schemaVersion: 2,
      byAnchorId: Object.fromEntries(
        (input.folderAnchors ?? []).map((anchor) => [anchor.anchorId, anchor]),
      ),
    };
  }
  return result;
}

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

function fileAnchor(
  remoteId: string,
  lastPath: string,
  hash = hashA,
  size = 10,
): SyncAnchorV2 {
  return {
    anchorId: `file:${remoteId}`,
    remoteId,
    lastPath,
    contentHash: hash,
    size,
    remoteETag: `etag-${remoteId}`,
    confirmedAt: 1,
    confirmedBy: "equal-read",
  };
}

function localFile(path: string, hash = hashA, size = 10): LocalFileEntry {
  return { path, hash, size, mtime: 1, binary: false };
}

function localFolders(...paths: string[]): LocalFolderEntry[] {
  return paths.map((path) => ({ path }));
}

describe("V2 folder anchors and pure planner", () => {
  it("rejects planning until a pre-S5 envelope has an initialized anchor set", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Notes" }],
        folderAnchors: null,
      }),
      localFiles: [],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
    });

    expect(report).toMatchObject({
      status: "rejected",
      rejectionReason: "folder-anchors-uninitialized",
      items: [],
      mutations: [],
    });
  });

  it("treats unanchored one-sided folders as creates, never deletes", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [
          { id: "shared", name: "Shared" },
          { id: "remote-only", name: "RemoteOnly" },
        ],
        folderAnchors: [folderAnchor("shared", "Shared")],
      }),
      localFiles: [],
      localFolders: localFolders("Shared", "LocalOnly"),
      localFolderScanComplete: true,
    });

    expect(report.items.map((item) => [item.type, item.path])).toEqual([
      ["create-remote", "LocalOnly"],
      ["create-local", "RemoteOnly"],
    ]);
    expect(report.counts).toMatchObject({ createLocal: 1, createRemote: 1, conflicts: 0 });
    expect(report.mutations).toEqual([]);
  });

  it("hands a vanished folder identity with a live same-path folder to the shared-folder review", () => {
    // F24 / GitHub #21: the tracked cloud folder was deleted and re-created
    // under a new id while the local folder is still in place. Mirroring the
    // remote deletion is no longer the only reading: the same-path pair must go
    // to the existing unanchored shared-folder chain (descendant-evidence
    // reconstruction first, explicit confirmation as the fallback) instead of
    // proposing to delete the local folder that is plainly still there.
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "inbox-new", name: "Inbox" }],
        files: [{ id: "note-new", name: "note.md", parentId: "inbox-new" }],
        folderAnchors: [folderAnchor("inbox-old", "Inbox")],
        fileAnchors: [fileAnchor("note-new", "Inbox/note.md")],
      }),
      localFiles: [localFile("Inbox/note.md")],
      localFolders: localFolders("Inbox"),
      localFolderScanComplete: true,
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "conflict",
      path: "Inbox",
      reason: "unanchored-shared-folder",
      remoteId: "inbox-new",
    })]);
  });

  it("keeps the ordinary remote-deletion reading when the shadowed folder carries no descendant anchors", () => {
    // Empty tracked folder + a live same-path replacement: the existing delete
    // row stays actionable there (an empty shell can still be confirmed) and
    // the scope-expansion family owns that shape — do not re-route it here.
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "inbox-new", name: "Inbox" }],
        folderAnchors: [folderAnchor("inbox-old", "Inbox")],
      }),
      localFiles: [],
      localFolders: localFolders("Inbox"),
      localFolderScanComplete: true,
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "delete-local",
      path: "Inbox",
      remoteId: "inbox-old",
    })]);
  });

  it("hands a two-way no-descendant shadow pair to the shared-folder review", () => {
    // 2026-12-03.10: in two-way sync a live same-path shadow folder is the
    // shared-folder question even when the dead lineage has no descendant file
    // anchor. Leaving it to delete-local would remove a local folder that may
    // hold the only copy of its content.
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "inbox-new", name: "Inbox" }],
        folderAnchors: [folderAnchor("inbox-old", "Inbox")],
      }),
      localFiles: [],
      localFolders: localFolders("Inbox"),
      localFolderScanComplete: true,
      allowSamePathSharedFolderReview: true,
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "conflict",
      path: "Inbox",
      reason: "unanchored-shared-folder",
      remoteId: "inbox-new",
    })]);
  });

  it("still mirrors a remote folder deletion when the same path stays empty", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folderAnchors: [folderAnchor("inbox-old", "Inbox")],
      }),
      localFiles: [],
      localFolders: localFolders("Inbox"),
      localFolderScanComplete: true,
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "delete-local",
      path: "Inbox",
      remoteId: "inbox-old",
    })]);
  });

  it("re-creates a cloud-deleted folder that still holds a local-only file", () => {
    // 云端把这棵文件夹删了，本机还在，而且里面多了一篇云端没有的笔记：跟随删除
    // 会连笔记一起删掉，保留又会让笔记没有云端父目录可挂。按本机内容重建这条
    // 路径，零内容删除。
    const report = planFolderStateV2({
      envelope: envelope({
        folderAnchors: [folderAnchor("inbox-old", "Inbox")],
      }),
      localFiles: [localFile("Inbox/new-note.md", hashB, 5)],
      localFolders: localFolders("Inbox"),
      localFolderScanComplete: true,
      recreateRemoteDeletedFolderWithLocalContent: true,
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "create-remote",
      path: "Inbox",
    })]);
    expect(report.items.some((item) => item.type === "delete-local")).toBe(false);
  });

  it("re-creates the folder when the surviving file was edited after the deletion", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folderAnchors: [folderAnchor("inbox-old", "Inbox")],
        fileAnchors: [fileAnchor("note-old", "Inbox/note.md", hashA, 10)],
      }),
      localFiles: [localFile("Inbox/note.md", hashB, 12)],
      localFolders: localFolders("Inbox"),
      localFolderScanComplete: true,
      recreateRemoteDeletedFolderWithLocalContent: true,
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "create-remote",
      path: "Inbox",
    })]);
  });

  it("keeps the follow-deletion when every surviving file still matches its anchor", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folderAnchors: [folderAnchor("inbox-old", "Inbox")],
        fileAnchors: [fileAnchor("note-old", "Inbox/note.md", hashA, 10)],
      }),
      localFiles: [localFile("Inbox/note.md", hashA, 10)],
      localFolders: localFolders("Inbox"),
      localFolderScanComplete: true,
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "delete-local",
      path: "Inbox",
      remoteId: "inbox-old",
    })]);
  });

  it("keeps the both-sides-gone retirement when the local folder is absent", () => {
    // Local folder missing + a live same-path remote folder: intentionally
    // outside this change (registered as a sibling shape for later review).
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "inbox-new", name: "Inbox" }],
        folderAnchors: [folderAnchor("inbox-old", "Inbox")],
      }),
      localFiles: [],
      localFolders: [],
      localFolderScanComplete: true,
    });

    expect(report.items).toContainEqual(expect.objectContaining({
      type: "delete-local",
      path: "Inbox",
      remoteId: "inbox-old",
    }));
    expect(report.items.some((item) => item.type === "conflict")).toBe(false);
  });

  it("plans one local move when a stable remote folder id changes path", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Archive" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
      }),
      localFiles: [],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "move-local",
      sourcePath: "Notes",
      targetPath: "Archive",
      remoteId: "notes",
      impact: { files: 0, folders: 1, bytes: 0 },
    })]);
    expect(report.reviewImpact).toEqual({ actions: 1, files: 0, folders: 1, bytes: 0 });
  });

  it("follows a cloud rename of a wholly released folder without downloading its files", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Archive" }],
        files: [{ id: "file-a", name: "a.md", parentId: "notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
        fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
      }),
      localFiles: [],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
      cloudOnlyPaths: ["Notes/a.md"],
      cloudOnlyRemoteIds: ["file-a"],
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "move-local",
      sourcePath: "Notes",
      targetPath: "Archive",
      remoteId: "notes",
    })]);
    expect(report.counts).toMatchObject({ moveLocal: 1, conflicts: 0 });
  });

  it("keeps following the released descendant after its record path catches up with the cloud", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Archive" }],
        files: [{ id: "file-a", name: "a.md", parentId: "notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
        fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
      }),
      localFiles: [],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
      // The committed file anchor still names the old path; the record has
      // already been reconciled to the cloud's new path. Identity, not path,
      // is what proves the absence is expected.
      cloudOnlyPaths: ["Archive/a.md"],
      cloudOnlyRemoteIds: ["file-a"],
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "move-local",
      sourcePath: "Notes",
      targetPath: "Archive",
      remoteId: "notes",
    })]);
    expect(report.counts).toMatchObject({ moveLocal: 1, conflicts: 0 });
  });

  it("still follows a cloud folder move when the cloud also renamed a released child", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Archive" }],
        files: [{ id: "file-a", name: "renamed.md", parentId: "notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
        fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
      }),
      localFiles: [],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
      cloudOnlyPaths: ["Notes/a.md"],
      cloudOnlyRemoteIds: ["file-a"],
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "move-local",
      sourcePath: "Notes",
      targetPath: "Archive",
      remoteId: "notes",
    })]);
    expect(report.counts).toMatchObject({ moveLocal: 1, conflicts: 0 });
  });

  it("keeps folder identity across a cloud rename with real and released descendants", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Archive" }],
        files: [
          { id: "file-a", name: "a.md", parentId: "notes" },
          { id: "file-b", name: "b.md", parentId: "notes", hash: hashB },
        ],
        folderAnchors: [folderAnchor("notes", "Notes")],
        fileAnchors: [
          fileAnchor("file-a", "Notes/a.md"),
          fileAnchor("file-b", "Notes/b.md", hashB),
        ],
      }),
      localFiles: [localFile("Notes/b.md", hashB)],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
      cloudOnlyPaths: ["Notes/a.md"],
      cloudOnlyRemoteIds: ["file-a"],
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "move-local",
      sourcePath: "Notes",
      targetPath: "Archive",
      remoteId: "notes",
    })]);
    expect(report.counts).toMatchObject({ moveLocal: 1, conflicts: 0 });
  });

  it("plans the cloud folder move when an unreleased local child is missing", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Archive" }],
        files: [{ id: "file-a", name: "a.md", parentId: "notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
        fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
      }),
      localFiles: [],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "move-local",
      sourcePath: "Notes",
      targetPath: "Archive",
      remoteId: "notes",
    })]);
    expect(report.counts).toMatchObject({ moveLocal: 1, conflicts: 0 });
  });

  it("moves the outer folder once when nested released folders follow a cloud rename", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [
          { id: "notes", name: "Archive" },
          { id: "nested", name: "nested", parentId: "notes" },
        ],
        files: [{ id: "file-a", name: "a.md", parentId: "nested" }],
        folderAnchors: [
          folderAnchor("notes", "Notes"),
          folderAnchor("nested", "Notes/nested", "notes"),
        ],
        fileAnchors: [fileAnchor("file-a", "Notes/nested/a.md")],
      }),
      localFiles: [],
      localFolders: localFolders("Notes", "Notes/nested"),
      localFolderScanComplete: true,
      cloudOnlyPaths: ["Notes/nested/a.md"],
      cloudOnlyRemoteIds: ["file-a"],
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "move-local",
      sourcePath: "Notes",
      targetPath: "Archive",
      remoteId: "notes",
    })]);
    expect(report.counts).toMatchObject({ moveLocal: 1, conflicts: 0 });
  });

  it("does not turn a cloud rename into deletion when the released shell is missing", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Archive" }],
        files: [{ id: "file-a", name: "a.md", parentId: "notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
        fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
      }),
      localFiles: [],
      localFolders: [],
      localFolderScanComplete: true,
      cloudOnlyPaths: ["Notes/a.md"],
      cloudOnlyRemoteIds: ["file-a"],
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "create-local",
      path: "Archive",
      remoteId: "notes",
    })]);
    expect(report.items.some((item) => item.type === "delete-remote")).toBe(false);
  });

  it("lets a mixed folder follow a local rename without treating released descendants as local changes", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Notes" }],
        files: [
          { id: "file-a", name: "a.md", parentId: "notes" },
          { id: "file-b", name: "b.md", parentId: "notes", hash: hashB },
        ],
        folderAnchors: [folderAnchor("notes", "Notes")],
        fileAnchors: [
          fileAnchor("file-a", "Notes/a.md"),
          fileAnchor("file-b", "Notes/b.md", hashB),
        ],
      }),
      localFiles: [localFile("Archive/b.md", hashB)],
      localFolders: localFolders("Archive"),
      localFolderScanComplete: true,
      cloudOnlyPaths: ["Notes/a.md"],
      cloudOnlyRemoteIds: ["file-a"],
      localMoveHints: [{
        version: 1,
        scope,
        remoteId: "notes",
        fromPath: "Notes",
        toPath: "Archive",
        observedAt: 10,
      }],
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "move-remote",
      sourcePath: "Notes",
      targetPath: "Archive",
      remoteId: "notes",
    })]);
    expect(report.counts).toMatchObject({ moveRemote: 1, conflicts: 0 });
  });

  it("recreates the outer and nested released shells at their new cloud paths", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [
          { id: "notes", name: "Archive" },
          { id: "nested", name: "nested", parentId: "notes" },
        ],
        files: [{ id: "file-a", name: "a.md", parentId: "nested" }],
        folderAnchors: [
          folderAnchor("notes", "Notes"),
          folderAnchor("nested", "Notes/nested", "notes"),
        ],
        fileAnchors: [fileAnchor("file-a", "Notes/nested/a.md")],
      }),
      localFiles: [],
      localFolders: [],
      localFolderScanComplete: true,
      cloudOnlyPaths: ["Notes/nested/a.md"],
      cloudOnlyRemoteIds: ["file-a"],
    });

    expect(report.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: "create-local",
        path: "Archive",
        remoteId: "notes",
      }),
      expect.objectContaining({
        type: "create-local",
        path: "Archive/nested",
        remoteId: "nested",
      }),
    ]));
    expect(report.items.some((item) => item.type === "delete-remote")).toBe(false);
  });

  it("recreates a missing released shell when the cloud changes only its folder-name case", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "notes" }],
        files: [{ id: "file-a", name: "a.md", parentId: "notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
        fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
      }),
      localFiles: [],
      localFolders: [],
      localFolderScanComplete: true,
      cloudOnlyPaths: ["Notes/a.md"],
      cloudOnlyRemoteIds: ["file-a"],
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "create-local",
      path: "notes",
      remoteId: "notes",
    })]);
    expect(report.items.some((item) => item.type === "delete-remote")).toBe(false);
  });

  it("plans the exact remote folder move before reconciling a changed remote child", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Archive" }],
        files: [{
          id: "file-a",
          name: "a.md",
          parentId: "notes",
          hash: "b".repeat(64),
        }],
        folderAnchors: [folderAnchor("notes", "Notes")],
        fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
      }),
      localFiles: [localFile("Notes/a.md")],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "move-local",
      sourcePath: "Notes",
      targetPath: "Archive",
      remoteId: "notes",
    })]);
    expect(report.counts).toMatchObject({
      moveLocal: 1,
      conflicts: 0,
    });
  });

  it("plans the cloud folder move before reconciling a concurrent local child edit", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Archive" }],
        files: [{
          id: "file-a",
          name: "a.md",
          parentId: "notes",
          hash: "b".repeat(64),
        }],
        folderAnchors: [folderAnchor("notes", "Notes")],
        fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
      }),
      localFiles: [localFile("Notes/a.md", "c".repeat(64))],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "move-local",
      sourcePath: "Notes",
      targetPath: "Archive",
      remoteId: "notes",
    })]);
    expect(report.counts).toMatchObject({ moveLocal: 1, conflicts: 0 });
  });

  it("plans the cloud folder move when a local child was added", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Archive" }],
        files: [{ id: "file-a", name: "a.md", parentId: "notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
        fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
      }),
      localFiles: [
        localFile("Notes/a.md"),
        localFile("Notes/new.md", hashB),
      ],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "move-local",
      sourcePath: "Notes",
      targetPath: "Archive",
      remoteId: "notes",
    })]);
    expect(report.counts).toMatchObject({ moveLocal: 1, conflicts: 0 });
  });

  it("plans the cloud folder move when both sides edited the same child", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Archive" }],
        files: [{
          id: "file-a",
          name: "a.md",
          parentId: "notes",
          hash: hashB,
        }],
        folderAnchors: [folderAnchor("notes", "Notes")],
        fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
      }),
      localFiles: [localFile("Notes/a.md", "c".repeat(64))],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "move-local",
      sourcePath: "Notes",
      targetPath: "Archive",
      remoteId: "notes",
    })]);
    expect(report.counts).toMatchObject({ moveLocal: 1, conflicts: 0 });
  });

  it("keeps both-sides-moved ahead of a cloud folder move with local child edits", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Cloud" }],
        files: [{ id: "file-a", name: "a.md", parentId: "notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
        fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
      }),
      localFiles: [localFile("Archive/a.md", "c".repeat(64))],
      localFolders: localFolders("Archive"),
      localFolderScanComplete: true,
      localMoveHints: [{
        version: 1,
        scope,
        remoteId: "notes",
        fromPath: "Notes",
        toPath: "Archive",
        observedAt: 10,
      }],
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "conflict",
      path: "Notes",
      reason: "both-sides-moved",
      remoteId: "notes",
    })]);
    expect(report.counts.moveLocal).toBe(0);
  });

  it("keeps target occupancy ahead of a cloud folder move with local child edits", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Archive" }],
        files: [{ id: "file-a", name: "a.md", parentId: "notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
        fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
      }),
      localFiles: [localFile("Notes/a.md", "c".repeat(64))],
      localFolders: localFolders("Notes", "Archive"),
      localFolderScanComplete: true,
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "conflict",
      path: "Notes",
      reason: "target-occupied",
      remoteId: "notes",
    })]);
    expect(report.counts.moveLocal).toBe(0);
  });

  it("classifies stable-id folder renames blocked by a same-named object on the lagging side", () => {
    const allowCaseOnlyFolderRename = true;
    const remoteFolderOccupant = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Published" }],
        folderAnchors: [folderAnchor("notes", "Draft")],
      }),
      localFiles: [],
      localFolders: localFolders("Draft", "Published"),
      localFolderScanComplete: true,
      allowCaseOnlyFolderRename,
    });
    expect(remoteFolderOccupant.items).toEqual([expect.objectContaining({
      type: "conflict",
      path: "Draft",
      reason: "rename-target-occupied",
      remoteId: "notes",
      folderRenameTargetOccupied: {
        movedBy: "remote",
        fromPath: "Draft",
        toPath: "Published",
        occupantKind: "folder",
      },
    })]);

    const remoteFileOccupant = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Published" }],
        folderAnchors: [folderAnchor("notes", "Draft")],
      }),
      localFiles: [localFile("Published")],
      localFolders: localFolders("Draft"),
      localFolderScanComplete: true,
      allowCaseOnlyFolderRename,
    });
    expect(remoteFileOccupant.items).toEqual([expect.objectContaining({
      type: "conflict",
      path: "Draft",
      reason: "rename-target-occupied",
      folderRenameTargetOccupied: {
        movedBy: "remote",
        fromPath: "Draft",
        toPath: "Published",
        occupantKind: "file",
      },
    })]);

    const localMoveHint = {
      version: 1 as const,
      scope,
      remoteId: "notes",
      fromPath: "Draft",
      toPath: "Published",
      observedAt: 10,
    };
    const localFolderOccupant = planFolderStateV2({
      envelope: envelope({
        folders: [
          { id: "notes", name: "Draft" },
          { id: "blocker", name: "Published" },
        ],
        files: [{ id: "file-a", name: "a.md", parentId: "notes" }],
        folderAnchors: [folderAnchor("notes", "Draft")],
        fileAnchors: [fileAnchor("file-a", "Draft/a.md")],
      }),
      localFiles: [localFile("Published/a.md")],
      localFolders: localFolders("Published"),
      localFolderScanComplete: true,
      allowCaseOnlyFolderRename,
      localMoveHints: [localMoveHint],
    });
    expect(localFolderOccupant.items).toEqual([expect.objectContaining({
      type: "conflict",
      path: "Published",
      reason: "rename-target-occupied",
      remoteId: "notes",
      folderRenameTargetOccupied: {
        movedBy: "local",
        fromPath: "Draft",
        toPath: "Published",
        occupantKind: "folder",
      },
    })]);

    const localFileOccupant = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Draft" }],
        files: [
          { id: "file-a", name: "a.md", parentId: "notes" },
          { id: "blocker", name: "Published", parentId: scope.filesRootId },
        ],
        folderAnchors: [folderAnchor("notes", "Draft")],
        fileAnchors: [fileAnchor("file-a", "Draft/a.md")],
      }),
      localFiles: [localFile("Published/a.md")],
      localFolders: localFolders("Published"),
      localFolderScanComplete: true,
      allowCaseOnlyFolderRename,
      localMoveHints: [localMoveHint],
    });
    expect(localFileOccupant.items).toEqual([expect.objectContaining({
      type: "conflict",
      path: "Published",
      reason: "rename-target-occupied",
      folderRenameTargetOccupied: {
        movedBy: "local",
        fromPath: "Draft",
        toPath: "Published",
        occupantKind: "file",
      },
    })]);
  });

  it("keeps path-identity target occupancy and the released-only active-forget target untouched", () => {
    const pathIdentity = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Published" }],
        folderAnchors: [folderAnchor("notes", "Draft")],
      }),
      localFiles: [],
      localFolders: localFolders("Draft", "Published"),
      localFolderScanComplete: true,
    });
    expect(pathIdentity.items).toEqual([expect.objectContaining({
      type: "conflict",
      path: "Draft",
      reason: "target-occupied",
    })]);
    expect(pathIdentity.items[0]).not.toHaveProperty("folderRenameTargetOccupied");

    const releasedOnly = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Published" }],
        files: [{ id: "file-big", name: "big.pdf", parentId: "notes" }],
        folderAnchors: [folderAnchor("notes", "Draft")],
        fileAnchors: [fileAnchor("file-big", "Draft/big.pdf")],
      }),
      localFiles: [],
      localFolders: localFolders("Published"),
      localFolderScanComplete: true,
      allowCaseOnlyFolderRename: true,
      cloudOnlyPaths: ["Draft/big.pdf"],
      cloudOnlyRemoteIds: ["file-big"],
    });
    expect(releasedOnly.items).toEqual([expect.objectContaining({
      type: "conflict",
      path: "Draft",
      reason: "target-occupied",
    })]);
    expect(releasedOnly.items[0]).not.toHaveProperty("folderRenameTargetOccupied");
  });

  it("keeps an incomplete destination parent ahead of a cloud folder move with local child edits", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [
          { id: "folder-parent", name: "Parent" },
          { id: "notes", name: "Archive", parentId: "folder-parent" },
        ],
        files: [{ id: "file-a", name: "a.md", parentId: "notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
        fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
      }),
      localFiles: [localFile("Notes/a.md", "c".repeat(64))],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
      includeFolderPath: (path) => path !== "Parent",
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "conflict",
      path: "Notes",
      reason: "parent-chain-incomplete",
      remoteId: "notes",
    })]);
    expect(report.counts.moveLocal).toBe(0);
  });

  it("infers one remote move only from a unique unchanged anchored file subtree", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Notes" }],
        files: [{ id: "file-a", name: "a.md", parentId: "notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
        fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
      }),
      localFiles: [localFile("Archive/a.md")],
      localFolders: localFolders("Archive"),
      localFolderScanComplete: true,
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "move-remote",
      sourcePath: "Notes",
      targetPath: "Archive",
      remoteId: "notes",
      impact: { files: 1, folders: 1, bytes: 10 },
    })]);
  });

  it("turns simultaneous local and remote moves into one grouped conflict", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Cloud" }],
        files: [{ id: "file-a", name: "a.md", parentId: "notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
        fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
      }),
      localFiles: [localFile("Archive/a.md")],
      localFolders: localFolders("Archive"),
      localFolderScanComplete: true,
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "conflict",
      path: "Notes",
      reason: "both-sides-moved",
      remoteId: "notes",
    })]);
  });

  it("projects one exact root-location choice when both sides moved", () => {
    const current = envelope({
      folders: [{ id: "notes", name: "Cloud" }],
      files: [{ id: "file-a", name: "a.md", parentId: "notes" }],
      folderAnchors: [folderAnchor("notes", "Notes")],
      fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
    });

    const reviewed = buildFolderLocationResolutionSnapshotV1("Notes", {
      envelope: current,
      localFiles: [localFile("Archive/a.md")],
      localFolders: localFolders("Archive"),
      localFolderScanComplete: true,
    });

    expect(reviewed).toMatchObject({
      version: 1,
      path: "Notes",
      remoteId: "notes",
      remoteETag: "etag-notes",
      remoteSourceParentId: scope.filesRootId,
      localTargetParentId: scope.filesRootId,
      localTargetParentPath: "",
      localPath: "Archive",
      remotePath: "Cloud",
    });
  });

  it("keeps occupied targets, scope crossings and incomplete scans out of root choice", () => {
    const current = envelope({
      folders: [
        { id: "notes", name: "Cloud" },
        { id: "occupied", name: "Archive" },
      ],
      files: [{ id: "file-a", name: "a.md", parentId: "notes" }],
      folderAnchors: [folderAnchor("notes", "Notes")],
      fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
    });
    const facts = {
      envelope: current,
      localFiles: [localFile("Archive/a.md")],
      localFolders: localFolders("Archive"),
      localFolderScanComplete: true,
    };

    expect(buildFolderLocationResolutionSnapshotV1("Notes", facts)).toBeNull();
    const unoccupied = envelope({
      folders: [{ id: "notes", name: "Cloud" }],
      files: [{ id: "file-a", name: "a.md", parentId: "notes" }],
      folderAnchors: [folderAnchor("notes", "Notes")],
      fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
    });
    expect(buildFolderLocationResolutionSnapshotV1("Notes", {
      ...facts,
      envelope: unoccupied,
      localFolderScanComplete: false,
    })).toBeNull();
    expect(buildFolderLocationResolutionSnapshotV1("Notes", {
      ...facts,
      envelope: unoccupied,
      includeFolderPath: (path) => path !== "Archive",
    })).toBeNull();
  });

  it("plans an exact folder move before a changed carried child", () => {
    const current = envelope({
      folders: [{ id: "notes", name: "Notes" }],
      files: [{ id: "file-a", name: "a.md", parentId: "notes" }],
      folderAnchors: [folderAnchor("notes", "Notes")],
      fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
    });
    const report = planFolderStateV2({
      envelope: current,
      localFiles: [localFile("Archive/a.md", "b".repeat(64))],
      localFolders: localFolders("Archive"),
      localFolderScanComplete: true,
      localMoveHints: [{
        version: 1,
        scope,
        remoteId: "notes",
        fromPath: "Notes",
        toPath: "Archive",
        observedAt: 10,
      }],
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "move-remote",
      path: "Archive",
      sourcePath: "Notes",
      targetPath: "Archive",
      remoteId: "notes",
    })]);
    expect(report.counts).toMatchObject({
      moveRemote: 1,
      conflicts: 0,
    });
  });

  it("plans an exact folder move before reconciling a changed carried child set", () => {
    const current = envelope({
      folders: [{ id: "notes", name: "Notes" }],
      files: [{ id: "file-a", name: "a.md", parentId: "notes" }],
      folderAnchors: [folderAnchor("notes", "Notes")],
      fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
    });
    const report = planFolderStateV2({
      envelope: current,
      localFiles: [
        localFile("Archive/a.md"),
        localFile("Archive/new.md"),
      ],
      localFolders: localFolders("Archive"),
      localFolderScanComplete: true,
      localMoveHints: [{
        version: 1,
        scope,
        remoteId: "notes",
        fromPath: "Notes",
        toPath: "Archive",
        observedAt: 10,
      }],
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "move-remote",
      path: "Archive",
      sourcePath: "Notes",
      targetPath: "Archive",
      remoteId: "notes",
    })]);
    expect(report.counts).toMatchObject({
      moveRemote: 1,
      conflicts: 0,
    });
  });

  it("allows an explicitly renamed folder to receive uniquely anchored unchanged files", () => {
    const current = envelope({
      folders: [{ id: "text", name: "text" }],
      files: [{ id: "report", name: "report.md", parentId: scope.filesRootId }],
      folderAnchors: [folderAnchor("text", "text")],
      fileAnchors: [fileAnchor("report", "report.md")],
    });
    const report = planFolderStateV2({
      envelope: current,
      localFiles: [localFile("text-renamed/report.md")],
      localFolders: localFolders("text-renamed"),
      localFolderScanComplete: true,
      localMoveHints: [{
        version: 1,
        scope,
        remoteId: "text",
        fromPath: "text",
        toPath: "text-renamed",
        observedAt: 10,
      }],
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "move-remote",
      sourcePath: "text",
      targetPath: "text-renamed",
      remoteId: "text",
    })]);
    expect(report.counts).toMatchObject({
      moveRemote: 1,
      conflicts: 0,
    });
  });

  it("allows incoming anchored files to target an existing descendant of the renamed folder", () => {
    const current = envelope({
      folders: [
        { id: "text", name: "text" },
        { id: "nested", name: "nested", parentId: "text" },
      ],
      files: [{ id: "report", name: "report.md", parentId: scope.filesRootId }],
      folderAnchors: [
        folderAnchor("text", "text"),
        folderAnchor("nested", "text/nested", "text"),
      ],
      fileAnchors: [fileAnchor("report", "report.md")],
    });
    const report = planFolderStateV2({
      envelope: current,
      localFiles: [localFile("text-renamed/nested/report.md")],
      localFolders: localFolders("text-renamed", "text-renamed/nested"),
      localFolderScanComplete: true,
      localMoveHints: [{
        version: 1,
        scope,
        remoteId: "text",
        fromPath: "text",
        toPath: "text-renamed",
        observedAt: 10,
      }],
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "move-remote",
      sourcePath: "text",
      targetPath: "text-renamed",
      remoteId: "text",
    })]);
    expect(report.counts).toMatchObject({
      moveRemote: 1,
      conflicts: 0,
    });
  });

  // A1 拼写别名接缝（甲 2026-10-16 发现，乙 2026-10-16 落守卫）：文件夹层在这里
  // 允许发出"候选"，SC-19 的禁令管的是**可执行计划**与 mutation 回执，而 canonical
  // plan 是所有计划项的单一咽喉 ⇒ 该形状的合同钉子按结果锚在
  // tests/canonical-plan-v2.test.ts「A1 拼写别名」一组（含反向镜像与新建接缝），
  // 本层不再断言候选计数（否则同一规则会有两个负责点，且钉子会永久红着）。
  // 判例 F27 与回执逐字节断言见 docs/topics/同步写入安全不变量.md SC-19。

  // 控制项（必须绿）：父目录拼写与索引逐字节一致时，正常改名仍产 move-remote。
  it("still plans a folder move when the destination parent spelling is byte-identical", () => {
    const current = envelope({
      folders: [
        { id: "parent", name: "videos" },
        { id: "sub", name: "Notes", parentId: "parent" },
      ],
      files: [{ id: "file-a", name: "a.md", parentId: "sub" }],
      folderAnchors: [
        folderAnchor("parent", "videos"),
        folderAnchor("sub", "videos/Notes", "parent"),
      ],
      fileAnchors: [fileAnchor("file-a", "videos/Notes/a.md")],
    });
    const report = planFolderStateV2({
      envelope: current,
      localFiles: [localFile("videos/Notes2/a.md")],
      localFolders: localFolders("videos", "videos/Notes2"),
      localFolderScanComplete: true,
      localMoveHints: [{
        version: 1,
        scope,
        remoteId: "sub",
        fromPath: "videos/Notes",
        toPath: "videos/Notes2",
        observedAt: 11,
      }],
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "move-remote",
      path: "videos/Notes2",
      sourcePath: "videos/Notes",
      targetPath: "videos/Notes2",
      remoteId: "sub",
    })]);
    expect(report.counts).toMatchObject({ moveRemote: 1, conflicts: 0 });
  });

  // A1 新建接缝（create-remote 同型）：分歧父未锚定时文件夹层仍会发出 create-remote
  // 候选（上游条件闸在缺本机侧疑案分支同样把 unresolvedLocalIdentity 计入）。该形状的
  // 合同钉子同样锚在计划层（tests/canonical-plan-v2.test.ts「A1 拼写别名」的零
  // CreateRemoteFolder 一条）。

  it("keeps an exact folder move independent from a changed incoming file", () => {
    const current = envelope({
      folders: [{ id: "text", name: "text" }],
      files: [{ id: "report", name: "report.md", parentId: scope.filesRootId }],
      folderAnchors: [folderAnchor("text", "text")],
      fileAnchors: [fileAnchor("report", "report.md")],
    });
    const report = planFolderStateV2({
      envelope: current,
      localFiles: [localFile("text-renamed/report.md", "b".repeat(64))],
      localFolders: localFolders("text-renamed"),
      localFolderScanComplete: true,
      localMoveHints: [{
        version: 1,
        scope,
        remoteId: "text",
        fromPath: "text",
        toPath: "text-renamed",
        observedAt: 10,
      }],
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "move-remote",
      sourcePath: "text",
      targetPath: "text-renamed",
      remoteId: "text",
    })]);
  });

  it("keeps an exact folder move independent from a copied descendant", () => {
    const current = envelope({
      folders: [{ id: "text", name: "text" }],
      files: [{ id: "report", name: "report.md", parentId: scope.filesRootId }],
      folderAnchors: [folderAnchor("text", "text")],
      fileAnchors: [fileAnchor("report", "report.md")],
    });
    const report = planFolderStateV2({
      envelope: current,
      localFiles: [
        localFile("report.md"),
        localFile("text-renamed/report.md"),
      ],
      localFolders: localFolders("text-renamed"),
      localFolderScanComplete: true,
      localMoveHints: [{
        version: 1,
        scope,
        remoteId: "text",
        fromPath: "text",
        toPath: "text-renamed",
        observedAt: 10,
      }],
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "move-remote",
      sourcePath: "text",
      targetPath: "text-renamed",
      remoteId: "text",
    })]);
  });

  it("does not infer a deleted synced copy into another anchored folder", () => {
    const current = envelope({
      folders: [
        { id: "notes", name: "Notes" },
        { id: "notes-copy", name: "Notes - Copy" },
      ],
      files: [
        { id: "report", name: "report.md", parentId: "notes" },
        { id: "report-copy", name: "report.md", parentId: "notes-copy" },
      ],
      folderAnchors: [
        folderAnchor("notes", "Notes"),
        folderAnchor("notes-copy", "Notes - Copy"),
      ],
      fileAnchors: [
        fileAnchor("report", "Notes/report.md"),
        fileAnchor("report-copy", "Notes - Copy/report.md"),
      ],
    });
    const report = planFolderStateV2({
      envelope: current,
      localFiles: [localFile("Notes/report.md")],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "delete-remote",
      path: "Notes - Copy",
      remoteId: "notes-copy",
    })]);
    expect(report.items).not.toContainEqual(expect.objectContaining({
      remoteId: "notes",
    }));
  });

  it("fails closed on target occupancy and scope crossing; holds a planned parent create silently", () => {
    const occupied = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Archive" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
      }),
      localFiles: [],
      localFolders: localFolders("Notes", "Archive"),
      localFolderScanComplete: true,
    });
    expect(occupied.items).toContainEqual(expect.objectContaining({
      type: "conflict",
      reason: "target-occupied",
    }));

    const scopeCrossing = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Archive" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
      }),
      localFiles: [],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
      includeFolderPath: (path) => path !== "Archive",
    });
    expect(scopeCrossing.items).toContainEqual(expect.objectContaining({
      type: "conflict",
      reason: "scope-crossing",
    }));

    const missingParentEnvelope = envelope({
      folders: [
        { id: "parent", name: "Parent" },
        { id: "notes", name: "Notes", parentId: "parent" },
      ],
      folderAnchors: [folderAnchor("notes", "Notes")],
    });
    const missingParent = planFolderStateV2({
      envelope: missingParentEnvelope,
      localFiles: [],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
    });
    expect(missingParent.items).not.toContainEqual(expect.objectContaining({
      type: "conflict",
      reason: "parent-chain-incomplete",
    }));
    expect(missingParent.items).toContainEqual(expect.objectContaining({
      type: "create-local",
      path: "Parent",
    }));

    // Without the planned parent create the wait is not covered, so the
    // conflict remains a visible fail-closed decision.
    const missingParentNotPlanned = planFolderStateV2({
      envelope: missingParentEnvelope,
      localFiles: [],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
      includeFolderPath: (path) => path !== "Parent",
    });
    expect(missingParentNotPlanned.items).toContainEqual(expect.objectContaining({
      type: "conflict",
      reason: "parent-chain-incomplete",
    }));
  });

  it("moves the child on the next round after the planned parent create anchors", () => {
    const state = envelope({
      folders: [
        { id: "parent", name: "Parent" },
        { id: "notes", name: "Notes", parentId: "parent" },
      ],
      folderAnchors: [folderAnchor("notes", "Notes")],
    });
    const first = planFolderStateV2({
      envelope: state,
      localFiles: [],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
    });
    // Model the create receipt: folder-state-reducer-v2 writes the parent
    // anchor in the same checkpoint as the create, so the next round sees an
    // anchored parent rather than an unanchored shared folder.
    const next = planFolderStateV2({
      envelope: envelope({
        folders: [
          { id: "parent", name: "Parent" },
          { id: "notes", name: "Notes", parentId: "parent" },
        ],
        folderAnchors: [
          folderAnchor("notes", "Notes"),
          folderAnchor("parent", "Parent"),
        ],
      }),
      localFiles: [],
      localFolders: localFolders("Parent", "Notes"),
      localFolderScanComplete: true,
    });

    expect(first.items).not.toContainEqual(expect.objectContaining({
      type: "conflict",
      reason: "parent-chain-incomplete",
    }));
    expect(first.items).toContainEqual(expect.objectContaining({
      type: "create-local",
      path: "Parent",
    }));
    expect(next.items).not.toContainEqual(expect.objectContaining({
      type: "conflict",
      reason: "unanchored-shared-folder",
    }));
    expect(next.items).toContainEqual(expect.objectContaining({
      type: "move-local",
      path: "Parent/Notes",
      sourcePath: "Notes",
    }));
  });

  it("keeps only the covering folder conflict; derived parent-chain rows and creates wait behind it (F68)", () => {
    // The old "W/b" anchor infers its moved destination "W2" because its file
    // now sits at W2/g.md. W2 also contains the anchored "W/a" subtree, so the
    // old "W/a" move is covered by the W/b conflict: its
    // parent-chain-incomplete conflict and the unanchored W2/newchild create
    // are consequences of the same disputed destination, not extra decisions.
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [
          { id: "w", name: "W" },
          { id: "a", name: "a", parentId: "w" },
          { id: "b", name: "b", parentId: "w" },
        ],
        files: [
          { id: "fa", name: "f.md", parentId: "a", hash: hashA },
          { id: "fb", name: "g.md", parentId: "b", hash: hashB },
        ],
        folderAnchors: [
          folderAnchor("w", "W"),
          folderAnchor("a", "W/a", "w"),
          folderAnchor("b", "W/b", "w"),
        ],
        fileAnchors: [
          fileAnchor("fa", "W/a/f.md", hashA),
          fileAnchor("fb", "W/b/g.md", hashB),
        ],
      }),
      localFiles: [
        localFile("W2/a/f.md", hashA),
        localFile("W2/g.md", hashB),
      ],
      localFolders: localFolders("W2", "W2/a", "W2/newchild"),
      localFolderScanComplete: true,
      localFolderDeleteHints: [{
        version: 1,
        scope,
        remoteId: "w",
        path: "W",
        observedAt: 10,
      }],
    });

    expect(report.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: "conflict",
        path: "W/b",
        reason: "local-subtree-changed",
      }),
      expect.objectContaining({ type: "delete-remote", path: "W" }),
    ]));
    expect(report.items).not.toContainEqual(expect.objectContaining({
      type: "conflict",
      reason: "parent-chain-incomplete",
    }));
    expect(report.items).not.toContainEqual(expect.objectContaining({
      type: "create-remote",
      path: "W2/newchild",
    }));
    expect(report.counts).toMatchObject({ conflicts: 1, createRemote: 0 });
  });

  it("does not guess the identity of an empty local rename", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
      }),
      localFiles: [],
      localFolders: localFolders("Archive"),
      localFolderScanComplete: true,
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "conflict",
      path: "Notes",
      reason: "anchored-folder-missing-local",
    })]);
  });

  it("offers explicit resolution only for a fully observed empty-folder ambiguity", () => {
    const current = envelope({
      folders: [{ id: "notes", name: "Notes" }],
      folderAnchors: [folderAnchor("notes", "Notes")],
    });
    const snapshot = buildEmptyFolderResolutionSnapshotV1("Notes", {
      envelope: current,
      localFiles: [],
      localFolders: localFolders("Archive"),
      localFolderScanComplete: true,
    });

    expect(snapshot).toMatchObject({
      version: 1,
      path: "Notes",
      remoteId: "notes",
      remoteETag: "etag-notes",
      remoteCTag: "ctag-notes",
      parentRemoteId: scope.filesRootId,
      candidatePaths: ["Archive"],
    });
  });

  it("projects nested missing-local folders as one complete remote subtree review", () => {
    const current = envelope({
      folders: [
        { id: "issues", name: "Issues" },
        { id: "cad", name: "CAD", parentId: "issues" },
      ],
      files: [{
        id: "drawing",
        name: "drawing.md",
        parentId: "cad",
        hash: "b".repeat(64),
        size: 42,
      }],
      folderAnchors: [
        folderAnchor("issues", "Issues"),
        folderAnchor("cad", "Issues/CAD", "issues"),
      ],
    });

    const fromRoot = buildFolderSubtreeReviewSnapshotV1("Issues", {
      envelope: current,
      localFiles: [],
      localFolders: localFolders("Archive"),
      localFolderScanComplete: true,
    });
    const fromChild = buildFolderSubtreeReviewSnapshotV1("Issues/CAD", {
      envelope: current,
      localFiles: [],
      localFolders: localFolders("Archive"),
      localFolderScanComplete: true,
    });

    expect(fromRoot).toMatchObject({
      version: 1,
      path: "Issues",
      issuePaths: ["Issues", "Issues/CAD"],
      members: [
        { path: "Issues", kind: "folder", remoteId: "issues" },
        { path: "Issues/CAD", kind: "folder", remoteId: "cad" },
        {
          path: "Issues/CAD/drawing.md",
          kind: "file",
          remoteId: "drawing",
          size: 42,
          contentHash: "b".repeat(64),
        },
      ],
    });
    expect(fromChild).toEqual(fromRoot);
  });

  it("reviews a locally deleted folder whose remaining cloud content is released files", () => {
    // 本机删除整个文件夹、云端只剩已释放文件：规划器给的是 delete-remote，
    // 不是 missing-local 冲突。发布记录在场时同一份成员投影仍要能复核。
    const current = envelope({
      folders: [{ id: "attachments", name: "Attachments" }],
      files: [{
        id: "photo",
        name: "photo.pdf",
        parentId: "attachments",
        hash: "b".repeat(64),
        size: 42,
      }],
      folderAnchors: [folderAnchor("attachments", "Attachments")],
    });
    const facts = {
      envelope: current,
      localFiles: [] as LocalFileEntry[],
      localFolders: [] as LocalFolderEntry[],
      localFolderScanComplete: true,
    };

    const reviewed = buildFolderSubtreeReviewSnapshotV1("Attachments", {
      ...facts,
      releasedPaths: ["Attachments/photo.pdf"],
    });
    expect(reviewed).toMatchObject({
      path: "Attachments",
      issuePaths: ["Attachments"],
      releasedPaths: ["Attachments/photo.pdf"],
      members: [
        { path: "Attachments", kind: "folder", remoteId: "attachments" },
        {
          path: "Attachments/photo.pdf",
          kind: "file",
          remoteId: "photo",
        },
      ],
    });

    // 没有发布记录时同一个 delete-remote 形状不进入复核：普通删除链自己处理。
    expect(buildFolderSubtreeReviewSnapshotV1("Attachments", facts))
      .toBeNull();
    // 记录在文件夹之外也不算这个文件夹的理由。
    expect(buildFolderSubtreeReviewSnapshotV1("Attachments", {
      ...facts,
      releasedPaths: ["Elsewhere/photo.pdf"],
    })).toBeNull();
  });

  it("restores a released-files folder review through the ordinary anchor retirement", () => {
    const current = envelope({
      folders: [{ id: "attachments", name: "Attachments" }],
      files: [{
        id: "photo",
        name: "photo.pdf",
        parentId: "attachments",
        hash: "b".repeat(64),
        size: 42,
      }],
      folderAnchors: [folderAnchor("attachments", "Attachments")],
      fileAnchors: [fileAnchor("photo", "Attachments/photo.pdf", "b".repeat(64), 42)],
    });
    const reviewed = buildFolderSubtreeReviewSnapshotV1("Attachments", {
      envelope: current,
      localFiles: [],
      localFolders: [],
      localFolderScanComplete: true,
      releasedPaths: ["Attachments/photo.pdf"],
    });
    expect(reviewed).not.toBeNull();

    const accepted = acceptReviewedFolderSubtreeRestoreV2(
      current,
      reviewed!,
      Date.now(),
    );
    expect(accepted).toMatchObject({
      status: "accepted",
      retiredFileAnchors: 1,
      retiredFolderAnchors: 1,
    });
  });

  it("retires only the reviewed subtree anchors so ordinary planning restores cloud truth", () => {
    const current = envelope({
      folders: [
        { id: "issues", name: "Issues" },
        { id: "cad", name: "CAD", parentId: "issues" },
        { id: "archive", name: "Archive" },
      ],
      files: [{
        id: "drawing",
        name: "drawing.md",
        parentId: "cad",
        hash: "b".repeat(64),
        size: 42,
      }],
      folderAnchors: [
        folderAnchor("issues", "Issues"),
        folderAnchor("cad", "Issues/CAD", "issues"),
        folderAnchor("archive", "Archive"),
      ],
      fileAnchors: [
        fileAnchor("drawing", "Issues/CAD/drawing.md", "b".repeat(64), 42),
      ],
    });
    const reviewed = buildFolderSubtreeReviewSnapshotV1("Issues", {
      envelope: current,
      localFiles: [],
      localFolders: localFolders("Archive", "Other"),
      localFolderScanComplete: true,
    });
    expect(reviewed).not.toBeNull();

    const accepted = acceptReviewedFolderSubtreeRestoreV2(
      current,
      reviewed!,
      2,
    );
    expect(accepted).toMatchObject({
      status: "accepted",
      retiredFileAnchors: 1,
      retiredFolderAnchors: 2,
    });
    if (accepted.status !== "accepted") return;
    expect(Object.values(accepted.envelope.anchors.byAnchorId)).toEqual([]);
    expect(Object.values(accepted.envelope.folderAnchors!.byAnchorId))
      .toEqual([expect.objectContaining({ lastPath: "Archive" })]);

    const plan = planFolderStateV2({
      envelope: accepted.envelope,
      localFiles: [],
      localFolders: localFolders("Archive", "Other"),
      localFolderScanComplete: true,
    });
    expect(plan).toMatchObject({
      status: "planned",
      items: expect.arrayContaining([
        expect.objectContaining({ type: "create-local", path: "Issues" }),
        expect.objectContaining({ type: "create-local", path: "Issues/CAD" }),
      ]),
    });
  });

  it("refuses subtree review when local or scope facts are incomplete", () => {
    const current = envelope({
      folders: [
        { id: "issues", name: "Issues" },
        { id: "cad", name: "CAD", parentId: "issues" },
      ],
      files: [{ id: "drawing", name: "drawing.md", parentId: "cad" }],
      folderAnchors: [
        folderAnchor("issues", "Issues"),
        folderAnchor("cad", "Issues/CAD", "issues"),
      ],
    });
    const facts = {
      envelope: current,
      localFiles: [] as LocalFileEntry[],
      localFolders: localFolders("Archive"),
      localFolderScanComplete: true,
    };

    expect(buildFolderSubtreeReviewSnapshotV1("Issues", {
      ...facts,
      localFolderScanComplete: false,
    })).toBeNull();
    expect(buildFolderSubtreeReviewSnapshotV1("Issues", {
      ...facts,
      localFiles: [{
        path: "Issues/CAD/local.md",
        size: 1,
        mtime: 1,
        hash: hashA,
      }],
    })).toBeNull();
    expect(buildFolderSubtreeReviewSnapshotV1("Issues", {
      ...facts,
      includeFilePath: (path) => path !== "Issues/CAD/drawing.md",
    })).toBeNull();
  });

  it("keeps incomplete, non-empty, nested-remote and moved-remote cases fail closed", () => {
    const empty = envelope({
      folders: [{ id: "notes", name: "Notes" }],
      folderAnchors: [folderAnchor("notes", "Notes")],
    });
    expect(buildEmptyFolderResolutionSnapshotV1("Notes", {
      envelope: empty,
      localFiles: [],
      localFolders: localFolders("Archive"),
      localFolderScanComplete: false,
    })).toBeNull();
    expect(buildEmptyFolderResolutionSnapshotV1("Notes", {
      envelope: empty,
      localFiles: [localFile("Archive/a.md")],
      localFolders: localFolders("Archive"),
      localFolderScanComplete: true,
    })).toBeNull();
    expect(buildEmptyFolderResolutionSnapshotV1("Notes", {
      envelope: empty,
      localFiles: [],
      localFolders: localFolders("Archive", "Other"),
      localFolderScanComplete: true,
    })).toBeNull();

    const nestedRemote = envelope({
      folders: [
        { id: "notes", name: "Notes" },
        { id: "child", name: "Child", parentId: "notes" },
      ],
      folderAnchors: [
        folderAnchor("notes", "Notes"),
        folderAnchor("child", "Notes/Child", "notes"),
      ],
    });
    expect(buildEmptyFolderResolutionSnapshotV1("Notes", {
      envelope: nestedRemote,
      localFiles: [],
      localFolders: localFolders("Archive"),
      localFolderScanComplete: true,
    })).toBeNull();

    const movedRemote = envelope({
      folders: [{ id: "notes", name: "Cloud" }],
      folderAnchors: [folderAnchor("notes", "Notes")],
    });
    expect(buildEmptyFolderResolutionSnapshotV1("Notes", {
      envelope: movedRemote,
      localFiles: [],
      localFolders: localFolders("Archive"),
      localFolderScanComplete: true,
    })).toBeNull();
  });

  it("binds the review revision to the exact state and candidate set", () => {
    const current = envelope({
      folders: [{ id: "notes", name: "Notes" }],
      folderAnchors: [folderAnchor("notes", "Notes")],
    });
    const first = buildEmptyFolderResolutionSnapshotV1("Notes", {
      envelope: current,
      localFiles: [],
      localFolders: localFolders("Archive"),
      localFolderScanComplete: true,
    });
    const changedCandidates = buildEmptyFolderResolutionSnapshotV1("Notes", {
      envelope: current,
      localFiles: [],
      localFolders: localFolders("Other"),
      localFolderScanComplete: true,
    });
    const changedEnvelope = structuredClone(current);
    changedEnvelope.meta.commitSeq++;
    changedEnvelope.remoteIndex.itemsById.notes.eTag = "etag-notes-new";
    const changedRemote = buildEmptyFolderResolutionSnapshotV1("Notes", {
      envelope: changedEnvelope,
      localFiles: [],
      localFolders: localFolders("Archive"),
      localFolderScanComplete: true,
    });

    expect(first).not.toBeNull();
    expect(changedCandidates).not.toBeNull();
    expect(changedRemote).not.toBeNull();
    expect(first!.revision).not.toBe(changedCandidates!.revision);
    expect(first!.revision).not.toBe(changedRemote!.revision);
  });

  it("never turns a case-only folder spelling change into a delete", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
      }),
      localFiles: [],
      localFolders: localFolders("notes"),
      localFolderScanComplete: true,
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "conflict",
      path: "Notes",
      reason: "local-rename-evidence-conflict",
    })]);
    expect(report.items.some((item) => item.type.startsWith("delete-"))).toBe(false);
  });

  it("treats canonically equivalent Unicode folder names as the same identity", () => {
    const composed = "Café";
    const decomposed = "Cafe\u0301";
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "cafe", name: composed }],
        folderAnchors: [folderAnchor("cafe", composed)],
      }),
      localFiles: [],
      localFolders: localFolders(decomposed),
      localFolderScanComplete: true,
    });

    expect(report.items).toEqual([]);
  });

  it("uses a scope-bound Obsidian folder rename hint to move an empty folder identity", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
      }),
      localFiles: [],
      localFolders: localFolders("Archive"),
      localFolderScanComplete: true,
      localMoveHints: [{
        version: 1,
        scope,
        remoteId: "notes",
        fromPath: "Notes",
        toPath: "Archive",
        observedAt: 10,
      }],
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "move-remote",
      sourcePath: "Notes",
      targetPath: "Archive",
      remoteId: "notes",
    })]);
  });

  it("projects a parent rename hint through empty descendants and keeps one top-level move", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [
          { id: "notes", name: "Notes" },
          { id: "child", name: "Child", parentId: "notes" },
        ],
        folderAnchors: [
          folderAnchor("notes", "Notes"),
          folderAnchor("child", "Notes/Child", "notes"),
        ],
      }),
      localFiles: [],
      localFolders: localFolders("Archive", "Archive/Child"),
      localFolderScanComplete: true,
      localMoveHints: [{
        version: 1,
        scope,
        remoteId: "notes",
        fromPath: "Notes",
        toPath: "Archive",
        observedAt: 10,
      }],
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "move-remote",
      sourcePath: "Notes",
      targetPath: "Archive",
      remoteId: "notes",
      impact: { files: 0, folders: 2, bytes: 0 },
    })]);
  });

  it("turns a rename out of this device scope into a conflict instead of a delete", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
      }),
      localFiles: [],
      // The device scanner omits the excluded destination folder.
      localFolders: [],
      localFolderScanComplete: true,
      localMoveHints: [{
        version: 1,
        scope,
        remoteId: "notes",
        fromPath: "Notes",
        toPath: "Private/Notes",
        observedAt: 10,
      }],
      includeFolderPath: (path) => !path.startsWith("Private"),
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "conflict",
      path: "Notes",
      reason: "scope-crossing",
    })]);
    expect(report.items.some((item) => item.type.startsWith("delete-"))).toBe(false);
  });

  it("mirrors a folder moved into the vault trash as a local deletion", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
      }),
      localFiles: [],
      localFolders: [],
      localFolderScanComplete: true,
      includeFolderPath: (path) => !path.startsWith(".trash"),
      localMoveHints: [{
        version: 1,
        scope,
        remoteId: "notes",
        fromPath: "Notes",
        toPath: ".trash/Notes",
        observedAt: 10,
      }],
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "delete-remote",
      path: "Notes",
      remoteId: "notes",
    })]);
    expect(report.counts).toMatchObject({ deleteRemote: 1, conflicts: 0 });
  });

  it("mirrors a folder moved into a nested vault-trash archive directory as a local deletion", () => {
    // 主库真实现场形态：文件夹被移入 .trash 下用户归档子目录（仍是回收站语义）。
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
      }),
      localFiles: [],
      localFolders: [],
      localFolderScanComplete: true,
      includeFolderPath: (path) => !path.startsWith(".trash"),
      localMoveHints: [{
        version: 1,
        scope,
        remoteId: "notes",
        fromPath: "Notes",
        toPath: ".trash/archive-2026-09-08/Notes",
        observedAt: 10,
      }],
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "delete-remote",
      path: "Notes",
      remoteId: "notes",
    })]);
    expect(report.counts).toMatchObject({ deleteRemote: 1, conflicts: 0 });
  });

  it("mirrors a trashed folder deletion even after the remote folder moved away", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Archive" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
      }),
      localFiles: [],
      localFolders: [],
      localFolderScanComplete: true,
      includeFolderPath: (path) => !path.startsWith(".trash"),
      localMoveHints: [{
        version: 1,
        scope,
        remoteId: "notes",
        fromPath: "Notes",
        toPath: ".trash/Notes",
        observedAt: 10,
      }],
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "delete-remote",
      path: "Notes",
      remoteId: "notes",
    })]);
  });

  it("retires an anchor when the trashed folder also disappeared from the remote", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [],
        folderAnchors: [folderAnchor("notes", "Notes")],
      }),
      localFiles: [],
      localFolders: [],
      localFolderScanComplete: true,
      includeFolderPath: (path) => !path.startsWith(".trash"),
      localMoveHints: [{
        version: 1,
        scope,
        remoteId: "notes",
        fromPath: "Notes",
        toPath: ".trash/Notes",
        observedAt: 10,
      }],
    });

    expect(report.items.map((item) => item.type)).toContain("delete-local");
    expect(report.items.some((item) => item.type === "conflict")).toBe(false);
  });

  it("keeps a scope-crossing conflict when a trashed folder's old path left the scope", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
      }),
      localFiles: [],
      localFolders: [],
      localFolderScanComplete: true,
      localMoveHints: [{
        version: 1,
        scope,
        remoteId: "notes",
        fromPath: "Notes",
        toPath: ".trash/Notes",
        observedAt: 10,
      }],
      includeFolderPath: (path) => path !== "Notes" && !path.startsWith(".trash"),
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "conflict",
      path: "Notes",
      reason: "scope-crossing",
    })]);
    expect(report.counts.deleteRemote).toBe(0);
  });

  it("plans only anchored one-sided folder deletions", () => {
    const localDelete = planFolderStateV2({
      envelope: envelope({
        folders: [],
        folderAnchors: [folderAnchor("notes", "Notes")],
      }),
      localFiles: [],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
    });
    expect(localDelete.items).toEqual([expect.objectContaining({
      type: "delete-local",
      path: "Notes",
      remoteId: "notes",
    })]);

    const remoteDelete = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
      }),
      localFiles: [],
      localFolders: [],
      localFolderScanComplete: true,
    });
    expect(remoteDelete.items).toEqual([expect.objectContaining({
      type: "delete-remote",
      path: "Notes",
      remoteId: "notes",
    })]);
  });

  it("retires an anchored folder deleted on both sides without producing FolderDeferred", () => {
    // Regression guard (B-group): when the anchored folder is gone both locally
    // and remotely, folder-state must retire the anchor (delete-local) instead
    // of producing a conflict/FolderDeferred row that would linger forever.
    const bothDeleted = planFolderStateV2({
      envelope: envelope({
        folders: [], // remote folder "Notes" deleted
        folderAnchors: [folderAnchor("notes", "Notes")],
      }),
      localFiles: [],
      localFolders: [], // local folder "Notes" deleted too
      localFolderScanComplete: true,
    });
    expect(bothDeleted.status).toBe("planned");
    expect(bothDeleted.items.some((item) => item.type === "conflict")).toBe(false);
    expect(bothDeleted.items.map((item) => item.type)).toContain("delete-local");

    // But when an unclaimed local folder still creates rename ambiguity, the
    // conflict (anchored-folder-missing-local) must be preserved for review.
    const ambiguous = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
      }),
      localFiles: [],
      localFolders: [{ path: "NotesRenamed" }],
      localFolderScanComplete: true,
    });
    expect(ambiguous.items.some((item) =>
      item.type === "conflict" && item.reason === "anchored-folder-missing-local")).toBe(true);
  });

  it("keeps planning unrelated one-sided folder creates while a rename suspect holds the anchor (2026-11-11 freeze scope)", () => {
    // Field shape (1.6.9 report 20261111): one anchored folder's identity is
    // undecidable after a user reorganisation, and the global
    // unresolvedLocalIdentity flag then suppressed EVERY unanchored create —
    // deferrals grew 42→106 across eight rounds while unrelated new folders
    // were plain victims. The freeze must cover only the rename suspects
    // (byte-level content overlap with the anchor's descendants) and their
    // subtrees; folders with no content overlap plan their ordinary creates.
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [
          { id: "old", name: "Old" },
          { id: "unrelated-remote", name: "UnrelatedRemote" },
        ],
        fileAnchors: [fileAnchor("note-old", "Old/note.md", hashA, 10)],
        folderAnchors: [folderAnchor("old", "Old")],
      }),
      // The anchor's bytes reappear inside TWO unclaimed folders, so no single
      // inferred destination exists and the missing-local branch judges both
      // as rename suspects ("OldRenamed" and "SecondSuspect"). "Fresh" carries
      // only its own disjoint bytes: no overlap, not a suspect, not an empty
      // shell — it must not share their freeze.
      localFiles: [
        localFile("OldRenamed/note.md", hashA, 10),
        localFile("SecondSuspect/note.md", hashA, 10),
        localFile("Fresh/readme.md", hashB, 20),
      ],
      localFolders: localFolders("OldRenamed", "SecondSuspect", "Fresh"),
      localFolderScanComplete: true,
    });
    // The suspects themselves stay frozen for review (anchored missing-local
    // conflict names both)…
    const conflict = report.items.find((item) =>
      item.type === "conflict" && item.reason === "anchored-folder-missing-local");
    expect(conflict).toEqual(expect.objectContaining({ path: "Old" }));
    expect(conflict?.affectedPaths).toEqual(
      expect.arrayContaining(["OldRenamed", "SecondSuspect"]));
    // …and neither suspect plans a create while the ambiguity holds.
    expect(report.items).not.toContainEqual(expect.objectContaining({
      type: "create-remote",
      path: "OldRenamed",
    }));
    expect(report.items).not.toContainEqual(expect.objectContaining({
      type: "create-remote",
      path: "SecondSuspect",
    }));
    // …while the unrelated fresh folders keep their ordinary one-sided
    // creates: local-only "Fresh" uploads, remote-only "UnrelatedRemote"
    // downloads. Neither carries any byte of the anchor's descendants.
    expect(report.items).toContainEqual(expect.objectContaining({
      type: "create-remote",
      path: "Fresh",
    }));
    expect(report.items).toContainEqual(expect.objectContaining({
      type: "create-local",
      path: "UnrelatedRemote",
    }));
  });

  it("keeps the remote-side freeze scoped to the missing-remote path pair (2026-11-11 freeze scope)", () => {
    // Mirror direction: the anchor's cloud folder is gone and the local one
    // moved, so the pair is undecided (anchored-folder-missing-remote). An
    // unrelated remote-only folder must still plan its local create instead
    // of being globally suppressed by unresolvedRemoteIdentity.
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "unrelated-remote", name: "UnrelatedRemote" }],
        fileAnchors: [fileAnchor("note-old", "Old/note.md", hashA, 10)],
        folderAnchors: [folderAnchor("old", "Old")],
      }),
      localFiles: [localFile("OldRenamed/note.md", hashA, 10)],
      localFolders: localFolders("OldRenamed"),
      localFolderScanComplete: true,
    });
    expect(report.items).toContainEqual(expect.objectContaining({
      type: "conflict",
      reason: "anchored-folder-missing-remote",
      path: "Old",
    }));
    expect(report.items).toContainEqual(expect.objectContaining({
      type: "create-local",
      path: "UnrelatedRemote",
    }));
  });

  it("mirrors an in-app folder deletion when delete-gesture evidence binds the anchor (P1)", () => {
    const withUnclaimed = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
      }),
      localFiles: [],
      localFolders: [{ path: "NotesRenamed" }],
      localFolderScanComplete: true,
      localFolderDeleteHints: [{
        version: 1,
        scope,
        remoteId: "notes",
        path: "Notes",
        observedAt: 10,
      }],
    });
    // The user's unrelated new folder still plans its ordinary cloud creation;
    // the anchored deletion mirrors without any rename-ambiguity conflict.
    expect(withUnclaimed.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: "delete-remote",
        path: "Notes",
        remoteId: "notes",
      }),
      expect.objectContaining({ type: "create-remote", path: "NotesRenamed" }),
    ]));
    expect(withUnclaimed.items.some((item) => item.type === "conflict")).toBe(false);
  });

  it("keeps the rename-ambiguity review when the delete hint does not bind the anchor", () => {
    // Wrong path: the evidence speaks about another folder.
    const wrongPath = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
      }),
      localFiles: [],
      localFolders: [{ path: "NotesRenamed" }],
      localFolderScanComplete: true,
      localFolderDeleteHints: [{
        version: 1,
        scope,
        remoteId: "notes",
        path: "Other",
        observedAt: 10,
      }],
    });
    expect(wrongPath.items.some((item) =>
      item.type === "conflict" && item.reason === "anchored-folder-missing-local")).toBe(true);

    // Wrong scope: evidence from another sync scope is ignored.
    const wrongScope = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
      }),
      localFiles: [],
      localFolders: [{ path: "NotesRenamed" }],
      localFolderScanComplete: true,
      localFolderDeleteHints: [{
        version: 1,
        scope: { ...scope, driveId: "other-drive" },
        remoteId: "notes",
        path: "Notes",
        observedAt: 10,
      }],
    });
    expect(wrongScope.items.some((item) =>
      item.type === "conflict" && item.reason === "anchored-folder-missing-local")).toBe(true);

    // Wrong remote id: evidence bound to a retired anchor is inert.
    const wrongRemoteId = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
      }),
      localFiles: [],
      localFolders: [{ path: "NotesRenamed" }],
      localFolderScanComplete: true,
      localFolderDeleteHints: [{
        version: 1,
        scope,
        remoteId: "retired",
        path: "Notes",
        observedAt: 10,
      }],
    });
    expect(wrongRemoteId.items.some((item) =>
      item.type === "conflict" && item.reason === "anchored-folder-missing-local")).toBe(true);
  });

  it("mirrors the anchored deletion when unclaimed folders carry disjoint content (P2)", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
        fileAnchors: [fileAnchor("note1", "Notes/note.md")],
      }),
      // Content exists elsewhere in the vault but shares no bytes with the
      // anchored tree: no rename signal, the deletion mirrors.
      localFiles: [localFile("Unrelated/other.md", hashB, 22)],
      localFolders: localFolders("Unrelated"),
      localFolderScanComplete: true,
    });

    expect(report.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "delete-remote", path: "Notes", remoteId: "notes" }),
      expect.objectContaining({ type: "create-remote", path: "Unrelated" }),
    ]));
    expect(report.counts.conflicts).toBe(0);
  });

  it("keeps the review and names every suspect under partial content overlap", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
        fileAnchors: [
          fileAnchor("note1", "Notes/note.md", hashA, 10),
          fileAnchor("note2", "Notes/other.md", hashB, 22),
        ],
      }),
      // Each anchored descendant's exact bytes reappear in a DIFFERENT
      // unclaimed folder, so the single-root move inference fails; both
      // folders carry real rename evidence and the review must name them.
      localFiles: [
        localFile("First/note.md", hashA, 10),
        localFile("Second/other.md", hashB, 22),
      ],
      localFolders: localFolders("First", "Second"),
      localFolderScanComplete: true,
    });

    const conflict = report.items.find((item) =>
      item.type === "conflict" && item.reason === "anchored-folder-missing-local");
    expect(conflict).toBeDefined();
    expect(conflict!.affectedPaths).toContain("First");
    expect(conflict!.affectedPaths).toContain("Second");
  });

  it("keeps the review for an empty unclaimed shell but not for the unrelated folder", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
        fileAnchors: [fileAnchor("note1", "Notes/note.md")],
      }),
      localFiles: [localFile("Unrelated/other.md", hashB, 22)],
      localFolders: localFolders("EmptyShell", "Unrelated"),
      localFolderScanComplete: true,
    });

    const conflict = report.items.find((item) =>
      item.type === "conflict" && item.reason === "anchored-folder-missing-local");
    expect(conflict).toBeDefined();
    expect(conflict!.affectedPaths).toContain("EmptyShell");
    expect(conflict!.affectedPaths).not.toContain("Unrelated");
  });

  it("keeps an excluded folder fail-closed unless the caller marks it preserved", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
      }),
      localFiles: [],
      localFolders: [],
      localFolderScanComplete: true,
      includeFolderPath: (path) => path !== "Notes",
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "conflict",
      path: "Notes",
      reason: "scope-crossing",
    })]);
    expect(report.counts.deleteRemote).toBe(0);
  });

  it("keeps an explicitly preserved remote-only folder outside ordinary scope conflicts", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
      }),
      localFiles: [],
      localFolders: [],
      localFolderScanComplete: true,
      includeFolderPath: (path) => path !== "Notes",
      preserveFolderPath: (path) => path === "Notes",
    });

    expect(report.items).toEqual([]);
    expect(report.counts).toEqual({
      createLocal: 0,
      createRemote: 0,
      moveLocal: 0,
      moveRemote: 0,
      deleteLocal: 0,
      deleteRemote: 0,
      conflicts: 0,
    });
  });

  it("keeps a preserved remote folder and its residual local shell outside unanchored-folder conflicts", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "Notes" }],
      }),
      localFiles: [],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
      preserveFolderPath: (path) => path === "Notes",
    });

    expect(report.items).toEqual([]);
    expect(report.counts).toEqual({
      createLocal: 0,
      createRemote: 0,
      moveLocal: 0,
      moveRemote: 0,
      deleteLocal: 0,
      deleteRemote: 0,
      conflicts: 0,
    });
  });

  it("collapses a coherent nested remote move into one top-level action", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [
          { id: "notes", name: "Archive" },
          { id: "child", name: "Child", parentId: "notes" },
        ],
        folderAnchors: [
          folderAnchor("notes", "Notes"),
          folderAnchor("child", "Notes/Child", "notes"),
        ],
      }),
      localFiles: [],
      localFolders: localFolders("Notes", "Notes/Child"),
      localFolderScanComplete: true,
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "move-local",
      sourcePath: "Notes",
      targetPath: "Archive",
      impact: { files: 0, folders: 2, bytes: 0 },
    })]);
  });

  it("reports file/folder type collisions as conflicts", () => {
    const report = planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "folder", name: "Collision" }],
        folderAnchors: [],
      }),
      localFiles: [localFile("Collision")],
      localFolders: [],
      localFolderScanComplete: true,
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "conflict",
      path: "Collision",
      reason: "type-conflict",
    })]);
  });

  it("uses grouped subtree impact in the existing bulk-change review gate", () => {
    const items = [{
        type: SyncActionType.MoveRemoteFolder,
        path: "Archive",
        renameFrom: "Notes",
        reviewImpactCount: 6,
        folder: { parentPath: "", remoteId: "notes" },
      }];
    expect(shouldPauseCanonicalPlanForReviewV2(
      summarizeCanonicalPlanReviewV2(items).impactCount,
      10,
    )).toBe(true);
  });

  // ---- Interleaved-round locks (A2 2026-08-24 定界)：remote-subtree-changed 唯一触发 =
  // localMoved=true + 远端子树内容变；本地未动的跨轮形状必须保持安全收敛。----

  it("keeps an unchanged local folder out of remote-subtree-changed after a committed move", () => {
    // Round N committed root move Notes -> Archive（folder/file anchors 已平移）。
    // Round N+1：远端在 Archive 子树内编辑了文件内容，本地从未移动。
    const current = envelope({
      folders: [{ id: "notes", name: "Archive" }],
      files: [{ id: "file-a", name: "a.md", parentId: "notes", hash: "b".repeat(64) }],
      folderAnchors: [folderAnchor("notes", "Archive")],
      fileAnchors: [fileAnchor("file-a", "Archive/a.md")],
    });
    const report = planFolderStateV2({
      envelope: current,
      localFiles: [localFile("Archive/a.md")],
      localFolders: localFolders("Archive"),
      localFolderScanComplete: true,
    });

    expect(report.items.every((item) =>
      (item as { reason?: string }).reason !== "remote-subtree-changed")).toBe(true);
    expect(report.items).toEqual([]);
  });

  it("carries a changed child on a second remote move instead of remote-subtree-changed", () => {
    // Round N committed Notes -> Archive；Round N+1 远端再次移动 Archive -> NewHome
    // 且携带的子文件内容也已变化；本地未动。
    const current = envelope({
      folders: [{ id: "notes", name: "NewHome" }],
      files: [
        { id: "file-a", name: "a.md", parentId: "notes", hash: "b".repeat(64) },
        { id: "file-b", name: "b.md", parentId: "notes" },
      ],
      folderAnchors: [folderAnchor("notes", "Archive")],
      fileAnchors: [fileAnchor("file-a", "Archive/a.md"), fileAnchor("file-b", "Archive/b.md")],
    });
    const report = planFolderStateV2({
      envelope: current,
      localFiles: [localFile("Archive/a.md"), localFile("Archive/b.md")],
      localFolders: localFolders("Archive"),
      localFolderScanComplete: true,
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "move-local",
      path: "NewHome",
      remoteId: "notes",
    })]);
  });

  it("conflicts when the local folder moved and the remote subtree changed (remote root unmoved)", () => {
    // 只有本地侧存在移动信号（localMoved=true）+ 远端子树内容变化才触发
    // remote-subtree-changed——双方都在动，fail-closed 交给用户决策。
    const current = envelope({
      folders: [{ id: "notes", name: "Archive" }],
      files: [{ id: "file-a", name: "a.md", parentId: "notes", hash: "b".repeat(64) }],
      folderAnchors: [folderAnchor("notes", "Archive")],
      fileAnchors: [fileAnchor("file-a", "Archive/a.md")],
    });
    const report = planFolderStateV2({
      envelope: current,
      localFiles: [localFile("Notes/a.md")],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "conflict",
      path: "Archive",
      reason: "remote-subtree-changed",
      remoteId: "notes",
    })]);
  });

  it("conflicts when the anchored local root is gone, a same-content copy exists and remote edited", () => {
    // inferMovedLocalFolder 把"本地根消失 + 别处同内容副本"推断为本地移动；
    // 叠加远端内容变化时同样走 remote-subtree-changed（不自动跟随任一侧）。
    const current = envelope({
      folders: [{ id: "notes", name: "Archive" }],
      files: [{ id: "file-a", name: "a.md", parentId: "notes", hash: "b".repeat(64) }],
      folderAnchors: [folderAnchor("notes", "Archive")],
      fileAnchors: [fileAnchor("file-a", "Archive/a.md")],
    });
    const report = planFolderStateV2({
      envelope: current,
      localFiles: [localFile("Backup/a.md")],
      localFolders: localFolders("Backup"),
      localFolderScanComplete: true,
    });

    expect(report.items).toEqual([expect.objectContaining({
      type: "conflict",
      path: "Archive",
      reason: "remote-subtree-changed",
      remoteId: "notes",
    })]);
  });
});

describe("shared folder identity review outcome", () => {
  it("offers the review when the local and cloud names are identical", () => {
    const current = envelope({
      folders: [{ id: "notes", name: "Notes" }],
      folderAnchors: [],
    });
    const outcome = buildSharedFolderIdentityResolutionSnapshotV1("Notes", {
      envelope: current,
      localFiles: [],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
    });

    expect(outcome.status).toBe("ready");
  });

  it("names the case-only difference instead of silently returning no review", () => {
    // planner 按身份（忽略大小写）匹配，所以同名对会稳定产出待处理行；
    // 但人工确认要求两侧路径逐字节相等——只差大小写时该出口永远打不开。
    const current = envelope({
      folders: [{ id: "notes", name: "Notes" }],
      folderAnchors: [],
    });
    const outcome = buildSharedFolderIdentityResolutionSnapshotV1("notes", {
      envelope: current,
      localFiles: [],
      localFolders: localFolders("notes"),
      localFolderScanComplete: true,
    });

    expect(outcome).toEqual({ status: "name-mismatch", path: "notes" });
  });

  it("points at the folder that differs when it sits above the reviewed row", () => {
    const current = envelope({
      folders: [
        { id: "notes", name: "Notes" },
        { id: "notes-sub", name: "Sub", parentId: "notes" },
      ],
      folderAnchors: [],
    });
    const outcome = buildSharedFolderIdentityResolutionSnapshotV1("notes/Sub", {
      envelope: current,
      localFiles: [],
      localFolders: localFolders("notes", "notes/Sub"),
      localFolderScanComplete: true,
    });

    expect(outcome).toEqual({ status: "name-mismatch", path: "notes" });
  });

  it("keeps the unavailable outcome for facts that are genuinely not ready", () => {
    const current = envelope({
      folders: [{ id: "notes", name: "Notes" }],
      folderAnchors: [],
    });
    const outcome = buildSharedFolderIdentityResolutionSnapshotV1("Notes", {
      envelope: current,
      localFiles: [],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: false,
    });

    expect(outcome).toEqual({ status: "unavailable" });
  });

  it("summarizes the facts the user can check before confirming", () => {
    const current = envelope({
      folders: [
        { id: "notes", name: "Notes" },
        { id: "notes-sub", name: "Sub", parentId: "notes" },
      ],
      files: [
        { id: "file-a", name: "a.md", parentId: "notes" },
        { id: "file-b", name: "b.md", parentId: "notes" },
        { id: "file-c", name: "c.md", parentId: "notes-sub" },
      ],
      folderAnchors: [],
      fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
    });

    const outcome = buildSharedFolderIdentityResolutionSnapshotV1("Notes", {
      envelope: current,
      localFiles: [
        localFile("Notes/a.md"),
        localFile("Notes/b.md", hashB, 20),
        localFile("Notes/local-only.md"),
      ],
      localFolders: localFolders("Notes", "Notes/Sub"),
      localFolderScanComplete: true,
    });

    expect(outcome.status).toBe("ready");
    if (outcome.status !== "ready") return;
    expect(outcome.snapshot.summary).toEqual({
      localFiles: 3,
      localFolders: 1,
      remoteFiles: 3,
      remoteFolders: 1,
      merge: {
        sameContentFiles: 1,
        needsReviewFiles: 1,
        localOnlyFiles: 1,
        remoteOnlyFiles: 1,
        transferFiles: 2,
        transferBytes: 20,
        releasedRemoteOnlyFiles: 0,
      },
    });
  });

  it("leaves excluded descendants out of the summary", () => {
    const current = envelope({
      folders: [
        { id: "notes", name: "Notes" },
        { id: "notes-sub", name: "Sub", parentId: "notes" },
      ],
      files: [
        { id: "file-a", name: "a.md", parentId: "notes" },
        { id: "file-b", name: "b.md", parentId: "notes" },
        { id: "file-c", name: "c.md", parentId: "notes-sub" },
      ],
      folderAnchors: [],
      fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
    });

    const outcome = buildSharedFolderIdentityResolutionSnapshotV1("Notes", {
      envelope: current,
      localFiles: [
        localFile("Notes/a.md"),
        localFile("Notes/b.md", hashB, 20),
        localFile("Notes/local-only.md"),
      ],
      localFolders: localFolders("Notes", "Notes/Sub"),
      localFolderScanComplete: true,
      includeFilePath: (path) =>
        path !== "Notes/local-only.md" && path !== "Notes/Sub/c.md",
      includeFolderPath: (path) => path !== "Notes/Sub",
    });

    expect(outcome.status).toBe("ready");
    if (outcome.status !== "ready") return;
    expect(outcome.snapshot.summary).toEqual({
      localFiles: 2,
      localFolders: 0,
      remoteFiles: 2,
      remoteFolders: 0,
      merge: {
        sameContentFiles: 1,
        needsReviewFiles: 1,
        localOnlyFiles: 0,
        remoteOnlyFiles: 0,
        transferFiles: 0,
        transferBytes: 0,
        releasedRemoteOnlyFiles: 0,
      },
    });
  });

  it("keeps released remote-only files out of the transfer workload", () => {
    const current = envelope({
      folders: [{ id: "notes", name: "Notes" }],
      files: [
        { id: "file-a", name: "a.md", parentId: "notes" },
        { id: "file-cloud", name: "cloud.pdf", parentId: "notes" },
      ],
      folderAnchors: [],
    });

    const outcome = buildSharedFolderIdentityResolutionSnapshotV1("Notes", {
      envelope: current,
      localFiles: [localFile("Notes/a.md")],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
      isReleasedRemoteFile: (entry) => entry.path === "Notes/cloud.pdf",
    });

    expect(outcome.status).toBe("ready");
    if (outcome.status !== "ready") return;
    expect(outcome.snapshot.summary.merge).toMatchObject({
      sameContentFiles: 1,
      localOnlyFiles: 0,
      remoteOnlyFiles: 0,
      transferFiles: 0,
      transferBytes: 0,
      releasedRemoteOnlyFiles: 1,
    });
  });

  it("changes the snapshot revision when the shown counts change", () => {
    const current = envelope({
      folders: [{ id: "notes", name: "Notes" }],
      files: [
        { id: "file-a", name: "a.md", parentId: "notes" },
        { id: "file-b", name: "b.md", parentId: "notes" },
      ],
      folderAnchors: [],
    });
    const build = (localFiles: LocalFileEntry[]) =>
      buildSharedFolderIdentityResolutionSnapshotV1("Notes", {
        envelope: current,
        localFiles,
        localFolders: localFolders("Notes"),
        localFolderScanComplete: true,
      });
    const one = build([localFile("Notes/a.md")]);
    const two = build([localFile("Notes/a.md"), localFile("Notes/b.md")]);

    expect(one.status).toBe("ready");
    expect(two.status).toBe("ready");
    if (one.status !== "ready" || two.status !== "ready") return;
    expect(one.snapshot.revision).not.toBe(two.snapshot.revision);
  });
});

describe("V2 move-identity path-copy semantics (D6)", () => {
  it("pins the intentional case-fold divergence between canonical and folder-state projections", () => {
    // canonical-plan-v2 compares with normalizeRemotePathKey (NFC + en-US case
    // fold) to mirror OneDrive's case-insensitive namespace, while
    // folder-state-v2 compares with nfcPath (NFC only). On a case-variant
    // anchor the two projections therefore disagree: the canonical projection
    // takes "folder/sub" under "Folder" and rewrites it to "targetRoot/sub",
    // while the folder-state projection filters it out. This is pinned as the
    // current intentional semantics; changing it needs a separate product /
    // guard decision, not a drive-by fix.
    const state = canonicalPlannerStateFromEnvelopeV2(envelope({
      folders: [
        { id: "root-folder", name: "Folder" },
        { id: "sub", name: "sub", parentId: "root-folder" },
      ],
      folderAnchors: [
        folderAnchor("root-folder", "Folder"),
        folderAnchor("sub", "folder/sub", "root-folder"),
      ],
    }));

    expect(projectCanonicalIdentitiesForMove(state, "Folder", "targetRoot"))
      .toEqual([
        { path: "targetRoot", remoteId: "root-folder" },
        { path: "targetRoot/sub", remoteId: "sub" },
      ]);
    expect(projectFolderStateIdentitiesForMove(state, "Folder", "targetRoot"))
      .toEqual([
        { path: "targetRoot", remoteId: "root-folder" },
      ]);
  });
});

describe("V2 derived folder mappings", () => {
  it("derives an exact same-path pair directly under the files root", () => {
    const input = envelope({
      folders: [{ id: "clippings", name: "Clippings" }],
      folderAnchors: [],
    });

    expect(deriveMissingFolderMappingCandidatesV2({
      envelope: input,
      localFiles: [],
      localFolders: localFolders("Clippings"),
      localFolderScanComplete: true,
    })).toEqual([
      expect.objectContaining({
        path: "Clippings",
        driveId: "clippings",
        parentId: scope.filesRootId,
      }),
    ]);
  });

  it("derives a same-path pair whose files are identical", () => {
    const input = envelope({
      folders: [{ id: "clippings", name: "Clippings" }],
      files: [{ id: "clip-a", name: "a.md", parentId: "clippings" }],
      folderAnchors: [],
    });

    expect(deriveMissingFolderMappingCandidatesV2({
      envelope: input,
      localFiles: [localFile("Clippings/a.md", hashA)],
      localFolders: localFolders("Clippings"),
      localFolderScanComplete: true,
    })).toEqual([
      expect.objectContaining({ path: "Clippings", driveId: "clippings" }),
    ]);
  });

  it("derives a nested chain in one top-down pass", () => {
    const input = envelope({
      folders: [
        { id: "un", name: "UNmemos" },
        { id: "un-assets", name: "assets", parentId: "un" },
        { id: "un-leaf", name: "UNmemos-8", parentId: "un-assets" },
      ],
      folderAnchors: [],
    });

    expect(deriveMissingFolderMappingCandidatesV2({
      envelope: input,
      localFiles: [],
      localFolders: localFolders("UNmemos", "UNmemos/assets", "UNmemos/assets/UNmemos-8"),
      localFolderScanComplete: true,
    }).map((candidate) => candidate.path)).toEqual([
      "UNmemos",
      "UNmemos/assets",
      "UNmemos/assets/UNmemos-8",
    ]);
  });

  it("derives only the unanchored child under a confirmed parent", () => {
    const input = envelope({
      folders: [
        { id: "notes", name: "Notes" },
        { id: "notes-child", name: "child", parentId: "notes" },
      ],
      folderAnchors: [folderAnchor("notes", "Notes")],
    });

    expect(deriveMissingFolderMappingCandidatesV2({
      envelope: input,
      localFiles: [],
      localFolders: localFolders("Notes", "Notes/child"),
      localFolderScanComplete: true,
    })).toEqual([
      expect.objectContaining({
        path: "Notes/child",
        driveId: "notes-child",
        parentId: "notes",
      }),
    ]);
  });

  it("reports a cloud-side case-only folder rename as a review conflict, not a mutation", () => {
    // 2026-11-05 probe: the file layer follows a cloud-side case-only rename
    // by renaming the local file (logs 20261105-210902). The folder layer
    // does not have that slice yet — an anchored folder whose cloud spelling
    // changed reports `target-occupied`, where the "occupant" is the folder
    // itself. Pinned as the current fail-closed shape so any future folder
    // convergence has to change this test deliberately.
    expect(planFolderStateV2({
      envelope: envelope({
        folders: [{ id: "notes", name: "notes" }],
        folderAnchors: [folderAnchor("notes", "Notes")],
      }),
      localFiles: [],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
    }).items).toEqual([{
      type: "conflict",
      path: "Notes",
      remoteId: "notes",
      reason: "target-occupied",
      affectedPaths: ["notes", "Notes"],
      impact: { files: 0, folders: 2, bytes: 0 },
    }]);
  });

  it("never derives a spelling alias or its subtree", () => {
    const input = envelope({
      folders: [
        { id: "notes", name: "Notes" },
        { id: "notes-child", name: "child", parentId: "notes" },
      ],
      folderAnchors: [],
    });

    expect(deriveMissingFolderMappingCandidatesV2({
      envelope: input,
      localFiles: [],
      localFolders: localFolders("notes", "notes/child"),
      localFolderScanComplete: true,
    })).toEqual([]);
  });

  it("never derives a path already occupied by another anchor", () => {
    const input = envelope({
      folders: [{ id: "notes", name: "Notes" }],
      folderAnchors: [folderAnchor("other", "Notes")],
    });

    expect(deriveMissingFolderMappingCandidatesV2({
      envelope: input,
      localFiles: [],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
    })).toEqual([]);
  });

  it("never re-derives a remote id whose anchor drifted to another path", () => {
    const input = envelope({
      folders: [
        { id: "notes", name: "Notes" },
        { id: "notes-child", name: "child", parentId: "notes" },
      ],
      folderAnchors: [folderAnchor("notes", "OldNotes")],
    });

    expect(deriveMissingFolderMappingCandidatesV2({
      envelope: input,
      localFiles: [],
      localFolders: localFolders("Notes", "Notes/child"),
      localFolderScanComplete: true,
    })).toEqual([]);
  });

  it("never derives a path that is a local file", () => {
    const input = envelope({
      folders: [{ id: "notes", name: "Notes" }],
      folderAnchors: [],
    });

    expect(deriveMissingFolderMappingCandidatesV2({
      envelope: input,
      localFiles: [localFile("Notes")],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
    })).toEqual([]);
  });

  it("respects the include and preserve predicates", () => {
    const input = envelope({
      folders: [{ id: "notes", name: "Notes" }],
      folderAnchors: [],
    });
    const base = {
      envelope: input,
      localFiles: [],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
    };

    expect(deriveMissingFolderMappingCandidatesV2({
      ...base,
      includeFolderPath: () => false,
    })).toEqual([]);
    expect(deriveMissingFolderMappingCandidatesV2({
      ...base,
      preserveFolderPath: () => true,
    })).toEqual([]);
  });

  it("returns nothing until both sides of the facts are complete", () => {
    const input = envelope({
      folders: [{ id: "notes", name: "Notes" }],
      folderAnchors: [],
    });
    const base = {
      envelope: input,
      localFiles: [],
      localFolders: localFolders("Notes"),
    };

    expect(deriveMissingFolderMappingCandidatesV2({
      ...base,
      localFolderScanComplete: false,
    })).toEqual([]);
    expect(deriveMissingFolderMappingCandidatesV2({
      ...base,
      envelope: {
        ...input,
        remoteIndex: { ...input.remoteIndex, complete: false },
      } as unknown as SyncStateEnvelopeV2,
      localFolderScanComplete: true,
    })).toEqual([]);
  });

  it("returns nothing when the anchor set is not initialized yet", () => {
    const input = envelope({
      folders: [{ id: "notes", name: "Notes" }],
      folderAnchors: null,
    });

    expect(deriveMissingFolderMappingCandidatesV2({
      envelope: input,
      localFiles: [],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
    })).toEqual([]);
  });
});
