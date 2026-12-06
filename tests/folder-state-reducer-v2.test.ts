import { describe, expect, it } from "vitest";
import type { DriveItem } from "../src/onedrive/types";
import {
  acceptConfirmedDescendantFolderAnchorsV2,
  acceptScopeExpansionFolderAnchorsV2,
  reduceFolderStateEnvelopeV2,
} from "../src/sync/folder-state-reducer-v2";
import { buildRemoteIndexV2 } from "../src/sync/remote-index-v2";
import { toRemoteScanFactsV1 } from "../src/sync/remote-facts-adapter";
import type {
  FolderAnchorV2,
  SyncAnchorV2,
  SyncStateEnvelopeV2,
} from "../src/sync/state-envelope-v2";
import type {
  FolderMutationIntentV2,
  LocalFileEntry,
  LocalFolderEntry,
  MutationLedgerEntryV1,
  RemoteFolderEntry,
} from "../src/sync/types";

const scope = {
  accountId: "account",
  driveId: "drive",
  vaultFolderId: "vault",
  filesRootId: "root",
};

function envelope(folders: DriveItem[] = []): SyncStateEnvelopeV2 {
  return {
    meta: {
      schemaVersion: 2,
      lifecycleEpoch: 1,
      commitSeq: 3,
      committedAt: 1,
    },
    scope,
    remoteIndex: buildRemoteIndexV2(
      toRemoteScanFactsV1(folders),
      scope.filesRootId,
      "delta",
      2,
    ).index,
    anchors: { schemaVersion: 2, byAnchorId: {} },
    folderAnchors: { schemaVersion: 2, byAnchorId: {} },
  };
}

function intent(
  action: FolderMutationIntentV2["action"],
  path: string,
  remote?: RemoteFolderEntry,
): FolderMutationIntentV2 {
  return {
    version: 2,
    operationId: `op-${action}-${path}`,
    planRevision: 1,
    scope,
    action,
    path,
    expectedLocal: { exists: action === "createRemoteFolder" },
    expectedRemote: remote
      ? {
          exists: true,
          driveId: remote.driveId,
          parentId: remote.parentId,
          eTag: remote.eTag,
        }
      : { exists: false },
    expectedParent: {
      driveId: remote?.parentId ?? scope.filesRootId,
      path: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "",
    },
    createdAt: 10,
  };
}

function receipt(
  folderIntent: FolderMutationIntentV2,
  folder: RemoteFolderEntry,
): MutationLedgerEntryV1 {
  return {
    intent: folderIntent,
    receipt: {
      version: 1,
      operationId: folderIntent.operationId,
      completedAt: 20,
      checkpoint: {
        baseUpserts: [],
        baseRemovals: [],
        remoteUpserts: [],
        remoteDeletes: [],
        pendingConflictRemovals: [],
        pendingDeleteRemovals: [],
        folderUpserts: [folder],
      },
    },
  };
}

describe("V2 folder-create reducer", () => {
  it("adds a remotely created folder identity and same-generation anchor", () => {
    const current = envelope();
    const folder: RemoteFolderEntry = {
      path: "Empty",
      driveId: "folder-empty",
      parentId: scope.filesRootId,
      name: "Empty",
      eTag: "etag-empty",
    };
    const record = receipt(intent("createRemoteFolder", folder.path), folder);

    const next = reduceFolderStateEnvelopeV2(current, record);

    expect(next.meta).toMatchObject({ commitSeq: 4, committedAt: 20 });
    expect(next.remoteIndex.itemsById[folder.driveId]).toMatchObject({
      id: folder.driveId,
      parentId: scope.filesRootId,
      name: "Empty",
      kind: "folder",
      eTag: "etag-empty",
    });
    expect(next.folderAnchors!.byAnchorId[`folder:${folder.driveId}`]).toMatchObject({
      remoteId: folder.driveId,
      lastPath: folder.path,
      parentRemoteId: scope.filesRootId,
      confirmedGeneration: 4,
      confirmedAt: 20,
    });
  });

  it("anchors a locally created folder to the existing remote identity", () => {
    const remoteItem: DriveItem = {
      id: "folder-cloud",
      name: "Cloud",
      folder: {},
      parentReference: { id: scope.filesRootId },
      eTag: "etag-cloud",
    };
    const current = envelope([remoteItem]);
    const folder: RemoteFolderEntry = {
      path: "Cloud",
      driveId: remoteItem.id,
      parentId: scope.filesRootId,
      name: remoteItem.name,
      eTag: remoteItem.eTag,
    };
    const record = receipt(intent("createLocalFolder", folder.path, folder), folder);

    const next = reduceFolderStateEnvelopeV2(current, record);

    expect(next.meta.commitSeq).toBe(4);
    expect(next.folderAnchors!.byAnchorId[`folder:${folder.driveId}`]).toMatchObject({
      remoteId: folder.driveId,
      lastPath: "Cloud",
    });
  });

  it("replays a committed receipt without publishing another generation", () => {
    const folder: RemoteFolderEntry = {
      path: "Empty",
      driveId: "folder-empty",
      parentId: scope.filesRootId,
      name: "Empty",
      eTag: "etag-empty",
    };
    const record = receipt(intent("createRemoteFolder", folder.path), folder);
    const once = reduceFolderStateEnvelopeV2(envelope(), record);

    expect(reduceFolderStateEnvelopeV2(once, record)).toBe(once);
  });

  it("rejects a receipt that would replace a different path identity", () => {
    const occupied: DriveItem = {
      id: "folder-existing",
      name: "Empty",
      folder: {},
      parentReference: { id: scope.filesRootId },
      eTag: "etag-existing",
    };
    const folder: RemoteFolderEntry = {
      path: "Empty",
      driveId: "folder-other",
      parentId: scope.filesRootId,
      name: "Empty",
      eTag: "etag-other",
    };
    const record = receipt(intent("createRemoteFolder", folder.path), folder);

    expect(() => reduceFolderStateEnvelopeV2(envelope([occupied]), record))
      .toThrow("replace another identity");
  });

  it("rejects folder receipts that smuggle file-state mutations", () => {
    const folder: RemoteFolderEntry = {
      path: "New",
      driveId: "folder-new",
      parentId: scope.filesRootId,
      name: "New",
      eTag: "etag-new",
    };
    const record = receipt(intent("createRemoteFolder", folder.path), folder);
    record.receipt!.checkpoint.remoteDeletes.push("Notes/a.md");

    expect(() => reduceFolderStateEnvelopeV2(envelope(), record))
      .toThrow("contains file state");
  });

  it("moves one folder identity and reprojects its entire anchored subtree once", () => {
    const current = envelope([
      {
        id: "folder",
        name: "Notes",
        folder: {},
        parentReference: { id: scope.filesRootId },
        eTag: "etag-folder",
      },
      {
        id: "child",
        name: "Child",
        folder: {},
        parentReference: { id: "folder" },
        eTag: "etag-child",
      },
      {
        id: "file",
        name: "a.md",
        file: { hashes: { sha256Hash: "a".repeat(64) } },
        size: 10,
        parentReference: { id: "child" },
        eTag: "etag-file",
        cTag: "ctag-file",
      },
    ]);
    current.folderAnchors!.byAnchorId = {
      "folder:folder": {
        anchorId: "folder:folder",
        remoteId: "folder",
        lastPath: "Notes",
        parentRemoteId: scope.filesRootId,
        remoteETag: "etag-folder",
        confirmedGeneration: 3,
        confirmedAt: 1,
      },
      "folder:child": {
        anchorId: "folder:child",
        remoteId: "child",
        lastPath: "Notes/Child",
        parentRemoteId: "folder",
        remoteETag: "etag-child",
        confirmedGeneration: 3,
        confirmedAt: 1,
      },
    };
    current.anchors.byAnchorId = {
      "file:file": {
        anchorId: "file:file",
        remoteId: "file",
        lastPath: "Notes/Child/a.md",
        contentHash: "a".repeat(64),
        size: 10,
        remoteETag: "etag-file",
        confirmedAt: 1,
        confirmedBy: "equal-read",
      },
    };
    const moved: RemoteFolderEntry = {
      path: "Archive",
      driveId: "folder",
      parentId: scope.filesRootId,
      name: "Archive",
      eTag: "etag-folder-2",
    };
    const moveIntent: FolderMutationIntentV2 = {
      ...intent("moveRemoteFolder", moved.path, {
        ...moved,
        path: "Notes",
        eTag: "etag-folder",
      }),
      sourcePath: "Notes",
      folderId: "folder",
      expectedLocal: { exists: true },
      expectedRemote: {
        exists: true,
        driveId: "folder",
        parentId: scope.filesRootId,
        eTag: "etag-folder",
      },
    };
    const record = receipt(moveIntent, moved);

    const next = reduceFolderStateEnvelopeV2(current, record);

    expect(next.folderAnchors!.byAnchorId["folder:folder"].lastPath).toBe("Archive");
    expect(next.folderAnchors!.byAnchorId["folder:child"].lastPath).toBe("Archive/Child");
    expect(next.anchors.byAnchorId["file:file"]).toMatchObject({
      lastPath: "Archive/Child/a.md",
      confirmedBy: "folder-move-cas",
    });
    expect(reduceFolderStateEnvelopeV2(next, record)).toBe(next);
  });

  it("rebases reviewed two-sided moves from the last committed path", () => {
    const current = envelope([
      {
        id: "folder",
        name: "Cloud",
        folder: {},
        parentReference: { id: scope.filesRootId },
        eTag: "etag-cloud",
      },
      {
        id: "file",
        name: "a.md",
        file: { hashes: { sha256Hash: "a".repeat(64) } },
        size: 10,
        parentReference: { id: "folder" },
        eTag: "etag-file",
        cTag: "ctag-file",
      },
    ]);
    current.folderAnchors!.byAnchorId = {
      "folder:folder": {
        anchorId: "folder:folder",
        remoteId: "folder",
        lastPath: "Notes",
        parentRemoteId: scope.filesRootId,
        remoteETag: "etag-notes",
        confirmedGeneration: 3,
        confirmedAt: 1,
      },
    };
    current.anchors.byAnchorId = {
      "file:file": {
        anchorId: "file:file",
        remoteId: "file",
        lastPath: "Notes/a.md",
        contentHash: "a".repeat(64),
        size: 10,
        remoteETag: "etag-file",
        confirmedAt: 1,
        confirmedBy: "equal-read",
      },
    };
    const moved: RemoteFolderEntry = {
      path: "Archive",
      driveId: "folder",
      parentId: scope.filesRootId,
      name: "Archive",
      eTag: "etag-archive",
    };
    const moveIntent: FolderMutationIntentV2 = {
      ...intent("moveRemoteFolder", moved.path, {
        ...moved,
        path: "Cloud",
        name: "Cloud",
        eTag: "etag-cloud",
      }),
      sourcePath: "Cloud",
      folderId: "folder",
      expectedLocal: { exists: true },
      reviewedLocationMove: {
        version: 1,
        sourceCommitSeq: 3,
        sourceLifecycleEpoch: 1,
        sourceAnchorPath: "Notes",
      },
    };
    const record = receipt(moveIntent, moved);

    const next = reduceFolderStateEnvelopeV2(current, record);

    expect(next.folderAnchors!.byAnchorId["folder:folder"]).toMatchObject({
      lastPath: "Archive",
      remoteETag: "etag-archive",
    });
    expect(next.anchors.byAnchorId["file:file"]).toMatchObject({
      lastPath: "Archive/a.md",
      confirmedBy: "folder-move-cas",
    });
    expect(reduceFolderStateEnvelopeV2(next, record)).toBe(next);

    const changed = structuredClone(current);
    changed.meta.commitSeq = 4;
    expect(() => reduceFolderStateEnvelopeV2(changed, record))
      .toThrow("Reviewed folder location source changed");
  });

  // A1（2026-10-16 复核）：这是**现役行为**的钉子，必须绿——它记录归约层的逐字节
  // 父路径断言本身（folder-state-reducer-v2.ts 的 reviewed subtree 归约父路径检查），
  // 也是文件夹层「目的父目录拼写别名」缺闸的停机条件：执行器把回执路径写成本机拼写
  // （sync-executor.ts 的 folder move receipt 写入点），而索引里父身份仍按规范拼写
  // 投影 ⇒ 结构上无法提交。全仓此前对该错误串零测试引用；A1-甲 修复（乙）落地后
  // 本条**保持不动**。
  it("rejects a folder move receipt whose parent spelling differs from the committed index", () => {
    const current = envelope([
      {
        id: "parent",
        name: "videos",
        folder: {},
        parentReference: { id: scope.filesRootId },
        eTag: "etag-parent",
      },
      {
        id: "sub",
        name: "Notes",
        folder: {},
        parentReference: { id: "parent" },
        eTag: "etag-sub",
      },
    ]);
    current.folderAnchors!.byAnchorId = {
      "folder:parent": {
        anchorId: "folder:parent",
        remoteId: "parent",
        lastPath: "videos",
        parentRemoteId: scope.filesRootId,
        remoteETag: "etag-parent",
        confirmedGeneration: 3,
        confirmedAt: 1,
      },
    };
    const moved: RemoteFolderEntry = {
      path: "Videos/Notes2",
      driveId: "sub",
      parentId: "parent",
      name: "Notes2",
      eTag: "etag-sub-2",
    };
    const moveIntent: FolderMutationIntentV2 = {
      ...intent("moveRemoteFolder", moved.path, {
        ...moved,
        path: "videos/Notes",
        name: "Notes",
        eTag: "etag-sub",
      }),
      sourcePath: "videos/Notes",
      folderId: "sub",
      expectedLocal: { exists: true },
      expectedRemote: {
        exists: true,
        driveId: "sub",
        parentId: "parent",
        eTag: "etag-sub",
      },
    };
    const record = receipt(moveIntent, moved);

    // 回执父路径（本机拼写 Videos/Notes2 ⇒ 父 Videos）与索引父路径（videos）逐字节不等。
    expect(() => reduceFolderStateEnvelopeV2(current, record))
      .toThrow("V2 folder parent path changed: Videos/Notes2");
  });

  it("retires only an empty folder identity and replays safely", () => {
    const current = envelope([{
      id: "empty",
      name: "Empty",
      folder: {},
      parentReference: { id: scope.filesRootId },
      eTag: "etag-empty",
    }]);
    current.folderAnchors!.byAnchorId = {
      "folder:empty": {
        anchorId: "folder:empty",
        remoteId: "empty",
        lastPath: "Empty",
        parentRemoteId: scope.filesRootId,
        remoteETag: "etag-empty",
        confirmedGeneration: 3,
        confirmedAt: 1,
      },
    };
    const deleteIntent: FolderMutationIntentV2 = {
      ...intent("deleteRemoteFolder", "Empty", {
        path: "Empty",
        driveId: "empty",
        parentId: scope.filesRootId,
        name: "Empty",
        eTag: "etag-empty",
      }),
      folderId: "empty",
      expectedLocal: { exists: false },
    };
    const record: MutationLedgerEntryV1 = {
      intent: deleteIntent,
      receipt: {
        version: 1,
        operationId: deleteIntent.operationId,
        completedAt: 20,
        checkpoint: {
          baseUpserts: [],
          baseRemovals: [],
          remoteUpserts: [],
          remoteDeletes: [],
          pendingConflictRemovals: [],
          pendingDeleteRemovals: [],
          folderDeletes: [{ path: "Empty", driveId: "empty" }],
        },
      },
    };

    const next = reduceFolderStateEnvelopeV2(current, record);

    expect(next.remoteIndex.itemsById.empty).toBeUndefined();
    expect(next.folderAnchors!.byAnchorId["folder:empty"]).toBeUndefined();
    expect(reduceFolderStateEnvelopeV2(next, record)).toBe(next);
  });

  it("atomically retires descendants whose remote identities are already absent", () => {
    const current = envelope();
    current.folderAnchors!.byAnchorId = {
      "folder:notes": {
        anchorId: "folder:notes",
        remoteId: "notes",
        lastPath: "Notes",
        parentRemoteId: scope.filesRootId,
        remoteETag: "etag-notes",
        confirmedGeneration: 3,
        confirmedAt: 1,
      },
      "folder:child": {
        anchorId: "folder:child",
        remoteId: "child",
        lastPath: "Notes/Child",
        parentRemoteId: "notes",
        remoteETag: "etag-child",
        confirmedGeneration: 3,
        confirmedAt: 1,
      },
    };
    current.anchors.byAnchorId = {
      "file:file": {
        anchorId: "file:file",
        remoteId: "file",
        lastPath: "Notes/Child/a.md",
        contentHash: "a".repeat(64),
        size: 10,
        remoteETag: "etag-file",
        confirmedAt: 1,
        confirmedBy: "equal-read",
      },
    };
    const deleteIntent: FolderMutationIntentV2 = {
      ...intent("deleteLocalFolder", "Notes"),
      folderId: "notes",
      expectedLocal: { exists: false },
      expectedRemote: { exists: false },
    };
    const record: MutationLedgerEntryV1 = {
      intent: deleteIntent,
      receipt: {
        version: 1,
        operationId: deleteIntent.operationId,
        completedAt: 20,
        checkpoint: {
          baseUpserts: [],
          baseRemovals: [],
          remoteUpserts: [],
          remoteDeletes: [],
          pendingConflictRemovals: [],
          pendingDeleteRemovals: [],
          folderDeletes: [{ path: "Notes", driveId: "notes" }],
        },
      },
    };

    const next = reduceFolderStateEnvelopeV2(current, record);

    expect(next.meta).toMatchObject({ commitSeq: 4, committedAt: 20 });
    expect(next.anchors.byAnchorId).toEqual({});
    expect(next.folderAnchors!.byAnchorId).toEqual({});
    expect(reduceFolderStateEnvelopeV2(next, record)).toBe(next);
  });

  it("rejects descendant retirement while any anchored remote identity remains", () => {
    const current = envelope([
      {
        id: "notes",
        name: "Notes",
        folder: {},
        parentReference: { id: scope.filesRootId },
        eTag: "etag-notes",
      },
      {
        id: "file",
        name: "a.md",
        file: { hashes: { sha256Hash: "a".repeat(64) } },
        size: 10,
        parentReference: { id: "notes" },
        eTag: "etag-file",
        cTag: "ctag-file",
      },
    ]);
    current.folderAnchors!.byAnchorId = {
      "folder:notes": {
        anchorId: "folder:notes",
        remoteId: "notes",
        lastPath: "Notes",
        parentRemoteId: scope.filesRootId,
        remoteETag: "etag-notes",
        confirmedGeneration: 3,
        confirmedAt: 1,
      },
    };
    current.anchors.byAnchorId = {
      "file:file": {
        anchorId: "file:file",
        remoteId: "file",
        lastPath: "Notes/a.md",
        contentHash: "a".repeat(64),
        size: 10,
        remoteETag: "etag-file",
        confirmedAt: 1,
        confirmedBy: "equal-read",
      },
    };
    const deleteIntent: FolderMutationIntentV2 = {
      ...intent("deleteLocalFolder", "Notes"),
      folderId: "notes",
      expectedLocal: { exists: false },
      expectedRemote: { exists: false },
    };
    const record: MutationLedgerEntryV1 = {
      intent: deleteIntent,
      receipt: {
        version: 1,
        operationId: deleteIntent.operationId,
        completedAt: 20,
        checkpoint: {
          baseUpserts: [],
          baseRemovals: [],
          remoteUpserts: [],
          remoteDeletes: [],
          pendingConflictRemovals: [],
          pendingDeleteRemovals: [],
          folderDeletes: [{ path: "Notes", driveId: "notes" }],
        },
      },
    };

    expect(() => reduceFolderStateEnvelopeV2(current, record))
      .toThrow("still has committed descendants");
  });

  // 归约层与执行层共用同一份「已提交子树」扫描：没有锚点的已提交子节点
  // 同样必须挡住文件夹退休（执行层的前置闸必须与这里的判定同源，否则会先发
  // 远端 DELETE、再在检查点阶段结构性失败）。
  it("rejects folder retirement while the committed index lists a child without an anchor", () => {
    const current = envelope([
      {
        id: "notes",
        name: "Notes",
        folder: {},
        parentReference: { id: scope.filesRootId },
        eTag: "etag-notes",
      },
      {
        id: "file",
        name: "a.md",
        file: { hashes: { sha256Hash: "a".repeat(64) } },
        size: 10,
        parentReference: { id: "notes" },
        eTag: "etag-file",
        cTag: "ctag-file",
      },
    ]);
    current.folderAnchors!.byAnchorId = {
      "folder:notes": {
        anchorId: "folder:notes",
        remoteId: "notes",
        lastPath: "Notes",
        parentRemoteId: scope.filesRootId,
        remoteETag: "etag-notes",
        confirmedGeneration: 3,
        confirmedAt: 1,
      },
    };
    const deleteIntent: FolderMutationIntentV2 = {
      ...intent("deleteLocalFolder", "Notes"),
      folderId: "notes",
      expectedLocal: { exists: false },
      expectedRemote: { exists: false },
    };
    const record: MutationLedgerEntryV1 = {
      intent: deleteIntent,
      receipt: {
        version: 1,
        operationId: deleteIntent.operationId,
        completedAt: 20,
        checkpoint: {
          baseUpserts: [],
          baseRemovals: [],
          remoteUpserts: [],
          remoteDeletes: [],
          pendingConflictRemovals: [],
          pendingDeleteRemovals: [],
          folderDeletes: [{ path: "Notes", driveId: "notes" }],
        },
      },
    };

    expect(() => reduceFolderStateEnvelopeV2(current, record))
      .toThrow("still has remote children");
  });
});

const hashA = "a".repeat(64);

function identityEnvelope(input: {
  folders?: Array<{ id: string; name: string; parentId?: string }>;
  files?: Array<{ id: string; name: string; parentId: string; hash?: string; size?: number }>;
  folderAnchors?: FolderAnchorV2[];
  fileAnchors?: SyncAnchorV2[];
}): SyncStateEnvelopeV2 {
  const remoteItems: DriveItem[] = [
    ...(input.folders ?? []).map((folder): DriveItem => ({
      id: folder.id,
      name: folder.name,
      parentReference: { id: folder.parentId ?? scope.filesRootId },
      folder: {},
      eTag: `etag-${folder.id}`,
      cTag: `ctag-${folder.id}`,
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
  return {
    meta: {
      schemaVersion: 2,
      lifecycleEpoch: 1,
      commitSeq: 3,
      committedAt: 1,
    },
    scope,
    remoteIndex: buildRemoteIndexV2(
      toRemoteScanFactsV1(remoteItems),
      scope.filesRootId,
      "delta",
      2,
    ).index,
    anchors: {
      schemaVersion: 2,
      byAnchorId: Object.fromEntries(
        (input.fileAnchors ?? []).map((anchor) => [anchor.anchorId, anchor]),
      ),
    },
    folderAnchors: {
      schemaVersion: 2,
      byAnchorId: Object.fromEntries(
        (input.folderAnchors ?? []).map((anchor) => [anchor.anchorId, anchor]),
      ),
    },
  };
}

function retiredFolderAnchor(remoteId: string, lastPath: string): FolderAnchorV2 {
  return {
    anchorId: `folder:${remoteId}`,
    remoteId,
    lastPath,
    parentRemoteId: scope.filesRootId,
    remoteETag: `etag-${remoteId}`,
    confirmedGeneration: 1,
    confirmedAt: 1,
  };
}

function equalReadFileAnchor(remoteId: string, lastPath: string): SyncAnchorV2 {
  return {
    anchorId: `file:${remoteId}`,
    remoteId,
    lastPath,
    contentHash: hashA,
    size: 10,
    remoteETag: `etag-${remoteId}`,
    confirmedAt: 1,
    confirmedBy: "equal-read",
  };
}

/** A file anchor that lost its remote identity: the path is still committed
 *  as a file, but no remote id backs it any more. This shape is valid state. */
function pathOnlyFileAnchor(lastPath: string): SyncAnchorV2 {
  return {
    anchorId: `file-path:${lastPath}`,
    lastPath,
    contentHash: hashA,
    size: 10,
    confirmedAt: 1,
    confirmedBy: "equal-read",
  };
}

const inboxLocalFiles: LocalFileEntry[] = [
  { path: "Inbox/note.md", hash: hashA, size: 10, mtime: 1, binary: false },
];
const inboxLocalFolders: LocalFolderEntry[] = [{ path: "Inbox" }];

describe("F24 same-path folder identity replacement (provably retired anchor)", () => {
  it("supersedes a retired same-path anchor from confirmed descendant evidence", () => {
    const current = identityEnvelope({
      folders: [{ id: "inbox-new", name: "Inbox" }],
      files: [{ id: "note-new", name: "note.md", parentId: "inbox-new" }],
      folderAnchors: [retiredFolderAnchor("inbox-old", "Inbox")],
      fileAnchors: [equalReadFileAnchor("note-new", "Inbox/note.md")],
    });

    const reduced = acceptConfirmedDescendantFolderAnchorsV2({
      envelope: current,
      localFiles: inboxLocalFiles,
      localFolders: inboxLocalFolders,
      localFolderScanComplete: true,
      remoteIdentityComplete: true,
      confirmedAt: 5,
    });

    expect(reduced.status).toBe("accepted");
    expect(reduced.accepted).toBe(1);
    expect(reduced.evidenceFiles).toBe(1);
    expect(reduced.supersededFolderRemoteIds).toEqual(["inbox-old"]);
    const anchors = reduced.envelope.folderAnchors!.byAnchorId;
    expect(Object.keys(anchors)).toEqual(["folder:inbox-new"]);
    expect(anchors["folder:inbox-new"]).toMatchObject({
      remoteId: "inbox-new",
      lastPath: "Inbox",
      parentRemoteId: scope.filesRootId,
    });
    expect(reduced.envelope.meta.commitSeq).toBe(current.meta.commitSeq + 1);
  });

  it("keeps fail-closed while a live anchor still occupies the same path", () => {
    const current = identityEnvelope({
      folders: [
        { id: "inbox-new", name: "Inbox" },
        { id: "inbox-moved", name: "Inbox 2" },
      ],
      files: [{ id: "note-new", name: "note.md", parentId: "inbox-new" }],
      folderAnchors: [retiredFolderAnchor("inbox-moved", "Inbox")],
      fileAnchors: [equalReadFileAnchor("note-new", "Inbox/note.md")],
    });

    const reduced = acceptConfirmedDescendantFolderAnchorsV2({
      envelope: current,
      localFiles: inboxLocalFiles,
      localFolders: inboxLocalFolders,
      localFolderScanComplete: true,
      remoteIdentityComplete: true,
      confirmedAt: 5,
    });

    expect(reduced).toMatchObject({
      status: "rejected",
      reason: "folder-anchor-collision",
      accepted: 0,
    });
    expect(reduced.supersededFolderRemoteIds).toBeUndefined();
  });

  it("supersedes a retired same-path anchor when the user confirms the shared identity", () => {
    const current = identityEnvelope({
      folders: [{ id: "inbox-new", name: "Inbox" }],
      folderAnchors: [retiredFolderAnchor("inbox-old", "Inbox")],
    });

    const reduced = acceptScopeExpansionFolderAnchorsV2({
      envelope: current,
      localFiles: [],
      localFolders: inboxLocalFolders,
      localFolderScanComplete: true,
      remoteIdentityComplete: true,
      authorizedFolders: [{
        path: "Inbox",
        driveId: "inbox-new",
        parentId: scope.filesRootId,
        name: "Inbox",
        eTag: "etag-inbox-new",
      }],
      allowRetiredAnchorSupersede: true,
      confirmedAt: 5,
    });

    expect(reduced.status).toBe("accepted");
    expect(reduced.accepted).toBe(1);
    expect(reduced.supersededFolderRemoteIds).toEqual(["inbox-old"]);
    expect(Object.keys(reduced.envelope.folderAnchors!.byAnchorId)).toEqual([
      "folder:inbox-new",
    ]);
  });

  it("resets dead descendant anchors when the user confirms the shared identity", () => {
    // 2026-12-04 实测定形：旧文件夹连同远端 id 消失后，提交过的文件/子文件夹
    // 锚点仍指着死 id。确认「合并」后它们必须按 2026-12-03.10 第 5 条重置，否则
    // 普通规划会把死锚点读成「云端删除了这些文件」，反过来要求删除本机内容。
    const current = identityEnvelope({
      folders: [
        { id: "inbox-new", name: "Inbox" },
        { id: "sub-new", name: "sub", parentId: "inbox-new" },
        { id: "elsewhere", name: "Elsewhere" },
      ],
      files: [
        { id: "note-new", name: "note.md", parentId: "inbox-new" },
        { id: "outside-live", name: "keep.md", parentId: "elsewhere" },
      ],
      folderAnchors: [
        retiredFolderAnchor("inbox-old", "Inbox"),
        retiredFolderAnchor("sub-old", "Inbox/sub"),
      ],
      fileAnchors: [
        // Dead id, same relative path + same strong hash/size as the live one.
        equalReadFileAnchor("note-old", "Inbox/note.md"),
        // Dead id and no live counterpart: history reset, local-only again.
        equalReadFileAnchor("gone-old", "Inbox/gone.md"),
        // A live identity outside the confirmed subtree is not touched.
        equalReadFileAnchor("outside-live", "Elsewhere/keep.md"),
      ],
    });
    const localFiles: LocalFileEntry[] = [
      { path: "Inbox/note.md", hash: hashA, size: 10, mtime: 1, binary: false },
      { path: "Inbox/gone.md", hash: hashA, size: 10, mtime: 1, binary: false },
    ];

    const reduced = acceptScopeExpansionFolderAnchorsV2({
      envelope: current,
      localFiles,
      localFolders: [
        { path: "Inbox" },
        { path: "Inbox/sub" },
        { path: "Elsewhere" },
      ],
      localFolderScanComplete: true,
      remoteIdentityComplete: true,
      authorizedFolders: [{
        path: "Inbox",
        driveId: "inbox-new",
        parentId: scope.filesRootId,
        name: "Inbox",
        eTag: "etag-inbox-new",
      }],
      allowRetiredAnchorSupersede: true,
      confirmedAt: 5,
    });

    expect(reduced.status).toBe("accepted");
    const fileAnchors = reduced.envelope.anchors.byAnchorId;
    // Same content: rebound to the live same-path identity, still equal-read.
    expect(fileAnchors["file:note-old"]).toMatchObject({
      remoteId: "note-new",
      lastPath: "Inbox/note.md",
      contentHash: hashA,
      size: 10,
      confirmedBy: "equal-read",
      confirmedAt: 5,
    });
    // No live counterpart: the dead anchor retires; the file is local-only.
    expect(fileAnchors["file:gone-old"]).toBeUndefined();
    // Outside the confirmed subtree, untouched.
    expect(fileAnchors["file:outside-live"]).toMatchObject({
      remoteId: "outside-live",
      lastPath: "Elsewhere/keep.md",
    });
    // Dead descendant folder identity retires with the old lineage.
    expect(Object.keys(reduced.envelope.folderAnchors!.byAnchorId).sort())
      .toEqual(["folder:inbox-new"]);
  });

  it("keeps the scope-expansion adoption fail-closed without an identity decision", () => {
    // The scope-expansion path must never rebind a remote id that was replaced
    // while the path was out of scope: only the explicit shared-folder
    // identity confirmation may supersede a retired anchor.
    const current = identityEnvelope({
      folders: [{ id: "inbox-new", name: "Inbox" }],
      folderAnchors: [retiredFolderAnchor("inbox-old", "Inbox")],
    });

    const reduced = acceptScopeExpansionFolderAnchorsV2({
      envelope: current,
      localFiles: [],
      localFolders: inboxLocalFolders,
      localFolderScanComplete: true,
      remoteIdentityComplete: true,
      authorizedFolders: [{
        path: "Inbox",
        driveId: "inbox-new",
        parentId: scope.filesRootId,
        name: "Inbox",
        eTag: "etag-inbox-new",
      }],
      confirmedAt: 5,
    });

    expect(reduced).toMatchObject({
      status: "rejected",
      reason: "folder-anchor-collision",
      accepted: 0,
    });
  });

  it("keeps the shared-identity write fail-closed for a live same-path anchor", () => {
    const current = identityEnvelope({
      folders: [
        { id: "inbox-new", name: "Inbox" },
        { id: "inbox-moved", name: "Inbox 2" },
      ],
      folderAnchors: [retiredFolderAnchor("inbox-moved", "Inbox")],
    });

    const reduced = acceptScopeExpansionFolderAnchorsV2({
      envelope: current,
      localFiles: [],
      localFolders: inboxLocalFolders,
      localFolderScanComplete: true,
      remoteIdentityComplete: true,
      authorizedFolders: [{
        path: "Inbox",
        driveId: "inbox-new",
        parentId: scope.filesRootId,
        name: "Inbox",
        eTag: "etag-inbox-new",
      }],
      confirmedAt: 5,
    });

    expect(reduced).toMatchObject({
      status: "rejected",
      reason: "folder-anchor-collision",
      accepted: 0,
    });
  });
});

describe("V2 folder anchor acceptance vs same-path file anchors", () => {
  it("rejects scope-expansion adoption while a remote-less file anchor owns the path", () => {
    const current = identityEnvelope({
      folders: [{ id: "inbox-new", name: "Inbox" }],
      fileAnchors: [pathOnlyFileAnchor("Inbox")],
    });

    const reduced = acceptScopeExpansionFolderAnchorsV2({
      envelope: current,
      localFiles: [],
      localFolders: inboxLocalFolders,
      localFolderScanComplete: true,
      remoteIdentityComplete: true,
      authorizedFolders: [{
        path: "Inbox",
        driveId: "inbox-new",
        parentId: scope.filesRootId,
        name: "Inbox",
        eTag: "etag-inbox-new",
      }],
      confirmedAt: 5,
    });

    expect(reduced).toMatchObject({
      status: "rejected",
      reason: "folder-anchor-collision",
      accepted: 0,
    });
    expect(reduced.envelope).toBe(current);
  });

  it("rejects descendant reconstruction while a remote-less file anchor owns the ancestor path", () => {
    const current = identityEnvelope({
      folders: [{ id: "inbox-new", name: "Inbox" }],
      files: [{ id: "note-new", name: "note.md", parentId: "inbox-new" }],
      fileAnchors: [
        equalReadFileAnchor("note-new", "Inbox/note.md"),
        pathOnlyFileAnchor("Inbox"),
      ],
    });

    const reduced = acceptConfirmedDescendantFolderAnchorsV2({
      envelope: current,
      localFiles: inboxLocalFiles,
      localFolders: inboxLocalFolders,
      localFolderScanComplete: true,
      remoteIdentityComplete: true,
      confirmedAt: 5,
    });

    expect(reduced).toMatchObject({
      status: "rejected",
      reason: "folder-anchor-collision",
      accepted: 0,
      evidenceFiles: 0,
    });
    expect(reduced.envelope).toBe(current);
  });
});
