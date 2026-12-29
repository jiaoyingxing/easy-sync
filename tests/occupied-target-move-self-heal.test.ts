/**
 * Slice 3: pure evidence gate for healing a host-hinted file move whose target
 * is occupied by a live synced file. The gate only selects the A→B bindings
 * that may enter the recoverable two-step settlement; the real state machine
 * and executor are exercised in `file-move-target-self-heal.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { findOccupiedTargetMoveSelfHealHintsV2 } from "../src/sync/occupied-target-move-self-heal";
import type {
  SyncAnchorV2,
  SyncStateEnvelopeV2,
} from "../src/sync/state-envelope-v2";
import type {
  LocalFileEntry,
  LocalFolderEntry,
  LocalFolderMoveHintV1,
} from "../src/sync/types";
import type { RemoteNodeV2 } from "../src/sync/remote-index-v2";

const scope = {
  accountId: "account",
  driveId: "drive",
  vaultFolderId: "vault",
  filesRootId: "root",
};
const hashA = "a".repeat(64);
const hashB = "b".repeat(64);
const hashC = "c".repeat(64);
const sourcePath = "A/doc.md";
const targetPath = "B/doc.md";
const thirdPath = "C/doc.md";

const sourceHint: LocalFolderMoveHintV1 = {
  version: 1,
  scope,
  remoteId: "file-a",
  fromPath: sourcePath,
  toPath: targetPath,
  observedAt: 10,
};

const movedLocal: LocalFileEntry = {
  path: targetPath,
  hash: hashA,
  size: 5,
  mtime: 2,
  binary: false,
};

function anchor(
  anchorId: string,
  remoteId: string,
  lastPath: string,
  hash: string,
  size: number,
  eTag: string,
): SyncAnchorV2 {
  return {
    anchorId,
    remoteId,
    lastPath,
    contentHash: hash,
    size,
    remoteETag: eTag,
    remoteCTag: `ctag-${eTag}`,
    confirmedAt: 1,
    confirmedBy: "equal-read",
  };
}

function fileNode(
  id: string,
  name: string,
  parentId: string,
  hash: string,
  size: number,
  eTag: string,
): RemoteNodeV2 {
  return {
    id,
    parentId,
    name,
    kind: "file",
    size,
    eTag,
    cTag: `ctag-${eTag}`,
    contentHash: hash,
  };
}

interface EnvelopeOptions {
  complete?: boolean;
  sourceHash?: string;
  sourceSize?: number;
  targetHash?: string;
  targetSize?: number;
  sourceAnchorHash?: string;
  sourceAnchorSize?: number;
  targetAnchorHash?: string;
  targetAnchorSize?: number;
  targetName?: string;
  targetLive?: boolean;
  sourceName?: string;
  extraFiles?: RemoteNodeV2[];
  extraAnchors?: SyncAnchorV2[];
  extraLocal?: LocalFileEntry[];
}

function envelope(options: EnvelopeOptions = {}): SyncStateEnvelopeV2 {
  const sourceHash = options.sourceHash ?? hashA;
  const sourceSize = options.sourceSize ?? 5;
  const targetHash = options.targetHash ?? hashB;
  const targetSize = options.targetSize ?? 8;
  const sourceAnchorHash = options.sourceAnchorHash ?? hashA;
  const sourceAnchorSize = options.sourceAnchorSize ?? 5;
  const targetAnchorHash = options.targetAnchorHash ?? hashB;
  const targetAnchorSize = options.targetAnchorSize ?? 8;
  const items: Record<string, RemoteNodeV2> = {
    "folder-a": {
      id: "folder-a",
      parentId: scope.filesRootId,
      name: "A",
      kind: "folder",
    },
    "folder-b": {
      id: "folder-b",
      parentId: scope.filesRootId,
      name: "B",
      kind: "folder",
    },
    "file-a": fileNode(
      "file-a",
      options.sourceName ?? "doc.md",
      "folder-a",
      sourceHash,
      sourceSize,
      "etag-a",
    ),
  };
  if (options.targetLive !== false) {
    items["file-b"] = fileNode(
      "file-b",
      options.targetName ?? "doc.md",
      "folder-b",
      targetHash,
      targetSize,
      "etag-b",
    );
  }
  for (const extra of options.extraFiles ?? []) items[extra.id] = extra;
  return {
    meta: {
      schemaVersion: 2,
      lifecycleEpoch: 1,
      commitSeq: 5,
      committedAt: 1,
    },
    scope,
    remoteIndex: {
      schemaVersion: 2,
      filesRootId: scope.filesRootId,
      cursorRevision: 1,
      deltaLink: "delta-1",
      complete: options.complete ?? true,
      itemsById: items,
    },
    anchors: {
      schemaVersion: 2,
      byAnchorId: Object.fromEntries(
        [
          anchor(
            "file:file-a",
            "file-a",
            sourcePath,
            sourceAnchorHash,
            sourceAnchorSize,
            "etag-a",
          ),
          ...(options.targetLive !== false
            ? [
                anchor(
                  "file:file-b",
                  "file-b",
                  targetPath,
                  targetAnchorHash,
                  targetAnchorSize,
                  "etag-b",
                ),
              ]
            : []),
          ...(options.extraAnchors ?? []),
        ].map((entry) => [entry.anchorId, entry]),
      ),
    },
    folderAnchors: { schemaVersion: 2, byAnchorId: {} },
  };
}

function managedRootEnvelope(rootPath: string): SyncStateEnvelopeV2 {
  const nodes: Record<string, RemoteNodeV2> = {};
  const parts = rootPath.split("/").filter(Boolean);
  let parentId = scope.filesRootId;
  let parentPath = "";
  for (const [index, name] of parts.entries()) {
    const id = `folder-managed-${index}`;
    nodes[id] = { id, parentId, name, kind: "folder" };
    parentId = id;
    parentPath = parentPath ? `${parentPath}/${name}` : name;
  }
  const sourceManagedPath = `${parentPath}/old.md`;
  const targetManagedPath = `${parentPath}/new.md`;
  nodes["file-a"] = fileNode(
    "file-a",
    "old.md",
    parentId,
    hashA,
    5,
    "etag-a",
  );
  nodes["file-b"] = fileNode(
    "file-b",
    "new.md",
    parentId,
    hashB,
    8,
    "etag-b",
  );
  return {
    meta: {
      schemaVersion: 2,
      lifecycleEpoch: 1,
      commitSeq: 5,
      committedAt: 1,
    },
    scope,
    remoteIndex: {
      schemaVersion: 2,
      filesRootId: scope.filesRootId,
      cursorRevision: 1,
      deltaLink: "delta-1",
      complete: true,
      itemsById: nodes,
    },
    anchors: {
      schemaVersion: 2,
      byAnchorId: {
        "file:file-a": anchor(
          "file:file-a",
          "file-a",
          sourceManagedPath,
          hashA,
          5,
          "etag-a",
        ),
        "file:file-b": anchor(
          "file:file-b",
          "file-b",
          targetManagedPath,
          hashB,
          8,
          "etag-b",
        ),
      },
    },
    folderAnchors: { schemaVersion: 2, byAnchorId: {} },
  };
}

function managedRootHint(rootPath: string): LocalFolderMoveHintV1 {
  return {
    ...sourceHint,
    fromPath: `${rootPath}/old.md`,
    toPath: `${rootPath}/new.md`,
  };
}

function managedRootLocal(rootPath: string): LocalFileEntry {
  return { ...movedLocal, path: `${rootPath}/new.md` };
}

function heal(
  state: SyncStateEnvelopeV2,
  options: {
    hints?: LocalFolderMoveHintV1[];
    localFiles?: LocalFileEntry[];
    localFolders?: LocalFolderEntry[];
    skippedLargePaths?: string[];
    includeFilePath?: (path: string) => boolean;
    cloudOnlyPaths?: string[];
    cloudOnlyRemoteIds?: string[];
    cloudOnlyRecordsUnreadable?: boolean;
    maxFileSizeBytes?: number;
    configDir?: string;
    ownPluginDir?: string;
  } = {},
) {
  return findOccupiedTargetMoveSelfHealHintsV2({
    envelope: state,
    localFiles: options.localFiles ?? [movedLocal],
    localFileMoveHints: options.hints ?? [sourceHint],
    ...(options.localFolders ? { localFolders: options.localFolders } : {}),
    ...(options.skippedLargePaths
      ? { skippedLargePaths: options.skippedLargePaths }
      : {}),
    ...(options.includeFilePath
      ? { includeFilePath: options.includeFilePath }
      : {}),
    ...(options.cloudOnlyPaths
      ? { cloudOnlyPaths: options.cloudOnlyPaths }
      : {}),
    ...(options.cloudOnlyRemoteIds
      ? { cloudOnlyRemoteIds: options.cloudOnlyRemoteIds }
      : {}),
    ...(options.cloudOnlyRecordsUnreadable
      ? { cloudOnlyRecordsUnreadable: true }
      : {}),
    ...(options.maxFileSizeBytes !== undefined
      ? { maxFileSizeBytes: options.maxFileSizeBytes }
      : {}),
    ...(options.configDir !== undefined
      ? { configDir: options.configDir }
      : {}),
    ...(options.ownPluginDir !== undefined
      ? { ownPluginDir: options.ownPluginDir }
      : {}),
  });
}

describe("occupied target move self-heal gate", () => {
  it("selects the bound A→B hint for a clean live-target overwrite", () => {
    const result = heal(envelope());
    expect(result).toEqual([sourceHint]);
  });

  it("still selects the hint when the moved bytes equal the old target bytes", () => {
    const same = envelope({
      sourceHash: hashB,
      sourceSize: 8,
      targetHash: hashB,
      targetSize: 8,
      sourceAnchorHash: hashB,
      sourceAnchorSize: 8,
      targetAnchorHash: hashB,
      targetAnchorSize: 8,
    });
    const localAtTarget = { ...movedLocal, hash: hashB, size: 8 };
    expect(heal(same, { localFiles: [localAtTarget] })).toEqual([sourceHint]);
  });

  it("does nothing when the commute evidence is incomplete", () => {
    expect(heal(envelope({ complete: false }))).toEqual([]);
    expect(heal(envelope(), { cloudOnlyRecordsUnreadable: true })).toEqual([]);
    expect(heal(envelope(), { hints: [] })).toEqual([]);
    expect(heal(envelope(), { localFiles: [] })).toEqual([]);
    expect(heal(envelope({ targetLive: false }))).toEqual([]);
  });

  it("refuses a hint or target that is not the unique live binding", () => {
    expect(heal(envelope(), {
      hints: [{ ...sourceHint, scope: { ...scope, driveId: "other" } }],
    })).toEqual([]);
    expect(heal(envelope(), {
      hints: [{ ...sourceHint, toPath: ".trash/doc.md" }],
    })).toEqual([]);
    expect(heal(envelope(), {
      hints: [{ ...sourceHint, fromPath: "A/other.md" }],
    })).toEqual([]);
    expect(heal(envelope(), {
      hints: [sourceHint, { ...sourceHint, observedAt: 11 }],
    })).toEqual([]);
    expect(heal(envelope({ targetName: "other.md" }))).toEqual([]);
    expect(heal(envelope({ sourceName: "moved.md" }))).toEqual([]);
  });

  it("refuses when another bound hint contests the source or target path", () => {
    const thirdNode = fileNode("file-c", "doc.md", "folder-c", hashC, 6, "etag-c");
    const thirdAnchor = anchor(
      "file:file-c",
      "file-c",
      thirdPath,
      hashC,
      6,
      "etag-c",
    );
    const folderC: RemoteNodeV2 = {
      id: "folder-c",
      parentId: scope.filesRootId,
      name: "C",
      kind: "folder",
    };
    const otherClaimsTarget: LocalFolderMoveHintV1 = {
      version: 1,
      scope,
      remoteId: "file-c",
      fromPath: thirdPath,
      toPath: targetPath,
      observedAt: 10,
    };
    expect(heal(envelope({
      extraFiles: [folderC, thirdNode],
      extraAnchors: [thirdAnchor],
    }), { hints: [sourceHint, otherClaimsTarget] })).toEqual([]);

    const otherClaimsSource: LocalFolderMoveHintV1 = {
      ...otherClaimsTarget,
      toPath: sourcePath,
    };
    expect(heal(envelope({
      extraFiles: [folderC, thirdNode],
      extraAnchors: [thirdAnchor],
    }), { hints: [sourceHint, otherClaimsSource] })).toEqual([]);

    const targetMovesOn: LocalFolderMoveHintV1 = {
      version: 1,
      scope,
      remoteId: "file-b",
      fromPath: targetPath,
      toPath: thirdPath,
      observedAt: 10,
    };
    expect(heal(envelope(), {
      hints: [sourceHint, targetMovesOn],
    })).toEqual([]);
  });

  it("refuses when either remote endpoint drifted from its committed baseline", () => {
    expect(heal(envelope({ sourceHash: hashC }))).toEqual([]);
    expect(heal(envelope({ targetHash: hashC }))).toEqual([]);
    expect(heal(envelope({ sourceSize: 99 }))).toEqual([]);
    expect(heal(envelope({ targetSize: 99 }))).toEqual([]);
  });

  it("refuses release records and unreadable release state", () => {
    expect(heal(envelope(), { cloudOnlyRemoteIds: ["file-a"] })).toEqual([]);
    expect(heal(envelope(), { cloudOnlyRemoteIds: ["file-b"] })).toEqual([]);
    expect(heal(envelope(), { cloudOnlyPaths: [sourcePath] })).toEqual([]);
    expect(heal(envelope(), { cloudOnlyPaths: [targetPath] })).toEqual([]);
  });

  it("refuses local endpoints that are present, folders, oversized, or out of scope", () => {
    expect(heal(envelope(), {
      localFiles: [
        movedLocal,
        { ...movedLocal, path: sourcePath },
      ],
    })).toEqual([]);
    expect(heal(envelope(), { localFolders: [{ path: sourcePath }] })).toEqual([]);
    expect(heal(envelope(), { localFolders: [{ path: targetPath }] })).toEqual([]);
    expect(heal(envelope(), { skippedLargePaths: [sourcePath] })).toEqual([]);
    expect(heal(envelope(), { skippedLargePaths: [targetPath] })).toEqual([]);
    expect(heal(envelope(), { includeFilePath: (path) => path === targetPath }))
      .toEqual([]);
    expect(heal(envelope(), { maxFileSizeBytes: 4 })).toEqual([]);
    expect(heal(envelope(), { maxFileSizeBytes: 10 })).toEqual([sourceHint]);
  });

  it("refuses when the target has no committed live baseline", () => {
    const withoutTargetAnchor = envelope();
    const targetAnchorId = "file:file-b";
    delete withoutTargetAnchor.anchors.byAnchorId[targetAnchorId];
    expect(heal(withoutTargetAnchor)).toEqual([]);
  });

  it("stays out of Obsidian config and installed EasySync plugin paths", () => {
    const configDir = ".obsidian";
    const ownPluginDir = ".obsidian/plugins/easy-sync";
    const normalRoot = "Notes";
    const normal = managedRootHint(normalRoot);
    expect(heal(managedRootEnvelope(normalRoot), {
      hints: [normal],
      localFiles: [managedRootLocal(normalRoot)],
      configDir,
      ownPluginDir,
    })).toEqual([normal]);
    for (const managedRoot of [
      configDir,
      ".obsidian/snippets",
      ownPluginDir,
    ]) {
      expect(heal(managedRootEnvelope(managedRoot), {
        hints: [managedRootHint(managedRoot)],
        localFiles: [managedRootLocal(managedRoot)],
        configDir,
        ownPluginDir,
      })).toEqual([]);
    }
  });
});
