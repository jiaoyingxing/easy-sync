import { describe, expect, it } from "vitest";
import {
  bindPathOnlyFileAnchorsFromRemovedRemoteV2,
  collectPathOnlyFileAnchorRemovalCandidatesV2,
  convergePathOnlyFileAnchorsV2,
} from "../src/sync/path-only-anchor-convergence";
import type {
  SyncAnchorV2,
  SyncStateEnvelopeV2,
} from "../src/sync/state-envelope-v2";
import type {
  LocalFileEntry,
  LocalFolderEntry,
  RemoteFileEntry,
} from "../src/sync/types";

const scope = {
  accountId: "account",
  driveId: "drive",
  vaultFolderId: "vault",
  filesRootId: "root",
};
const hashA = "a".repeat(64);
const hashB = "b".repeat(64);
const size = 10;

function pathOnlyAnchor(
  path: string,
  overrides: Partial<SyncAnchorV2> = {},
): SyncAnchorV2 {
  return {
    anchorId: `file-path:${path}`,
    lastPath: path,
    contentHash: hashA,
    size,
    remoteETag: "etag-a",
    confirmedAt: 1,
    confirmedBy: "equal-read",
    ...overrides,
  };
}

function boundAnchor(
  remoteId: string,
  path: string,
): SyncAnchorV2 {
  return {
    anchorId: `file:${remoteId}`,
    remoteId,
    lastPath: path,
    contentHash: hashA,
    size,
    remoteETag: "etag-a",
    confirmedAt: 1,
    confirmedBy: "equal-read",
  };
}

function envelope(input: {
  anchors: SyncAnchorV2[];
  folderName?: string;
  files?: Array<{
    id: string;
    name: string;
    parentId: string;
    overrides?: Record<string, unknown>;
  }>;
  folders?: Array<{ id: string; name: string; parentId: string }>;
}): SyncStateEnvelopeV2 {
  const items: Record<string, unknown> = {
    "folder-notes": {
      id: "folder-notes",
      parentId: scope.filesRootId,
      name: input.folderName ?? "Notes",
      kind: "folder",
      eTag: "etag-folder-notes",
    },
    ...Object.fromEntries((input.folders ?? []).map((folder) => [
      folder.id,
      {
        id: folder.id,
        parentId: folder.parentId,
        name: folder.name,
        kind: "folder",
        eTag: `etag-${folder.id}`,
      },
    ])),
    ...Object.fromEntries((input.files ?? []).map((file) => [
      file.id,
      {
        id: file.id,
        parentId: file.parentId,
        name: file.name,
        kind: "file",
        eTag: "etag-a",
        cTag: "ctag-a",
        size,
        contentHash: hashA,
        ...file.overrides,
      },
    ])),
  };
  return {
    meta: { schemaVersion: 2, lifecycleEpoch: 1, commitSeq: 1, committedAt: 1 },
    scope,
    remoteIndex: {
      schemaVersion: 2,
      filesRootId: scope.filesRootId,
      cursorRevision: 1,
      deltaLink: null,
      complete: true,
      itemsById: items as SyncStateEnvelopeV2["remoteIndex"]["itemsById"],
    },
    anchors: {
      schemaVersion: 2,
      byAnchorId: Object.fromEntries(input.anchors.map((anchor) => [
        anchor.anchorId,
        anchor,
      ])),
    },
    folderAnchors: { schemaVersion: 2, byAnchorId: {} },
  };
}

function localFile(path: string, overrides: Partial<LocalFileEntry> = {}): LocalFileEntry {
  return { path, hash: hashA, size, mtime: 1, binary: false, ...overrides };
}

function previousRemote(
  path = "Notes/a.md",
  overrides: Partial<RemoteFileEntry> = {},
): RemoteFileEntry {
  return {
    path,
    driveId: "file-a",
    parentId: "folder-notes",
    size,
    mtime: 1,
    eTag: "etag-a",
    cTag: "ctag-a",
    sha256Hash: hashA,
    ...overrides,
  };
}

function bindRemovedRemote(input: {
  anchor: SyncAnchorV2;
  previousRemoteEntries?: RemoteFileEntry[];
  nextRemoteEntries?: RemoteFileEntry[];
  nextRemoteFolderPaths?: string[];
  nextRemoteFolderIds?: string[];
  extraAnchors?: SyncAnchorV2[];
  folderAnchors?: Array<{ remoteId: string }>;
  committedAt?: number;
  confirmedAbsentRemoteIds?: Iterable<string>;
}) {
  const previousRemoteEntries = input.previousRemoteEntries ?? [previousRemote()];
  return bindPathOnlyFileAnchorsFromRemovedRemoteV2({
    anchors: Object.fromEntries(
      [input.anchor, ...(input.extraAnchors ?? [])]
        .map((anchor) => [anchor.anchorId, anchor]),
    ),
    previousRemoteEntries,
    nextRemoteEntries: input.nextRemoteEntries ?? [],
    ...(input.nextRemoteFolderPaths === undefined
      ? {}
      : { nextRemoteFolderPaths: input.nextRemoteFolderPaths }),
    ...(input.nextRemoteFolderIds === undefined
      ? {}
      : { nextRemoteFolderIds: input.nextRemoteFolderIds }),
    ...(input.folderAnchors === undefined
      ? {}
      : { folderAnchors: input.folderAnchors }),
    committedAt: input.committedAt ?? 30,
    confirmedAbsentRemoteIds: new Set(
      input.confirmedAbsentRemoteIds
        ?? previousRemoteEntries.map((entry) => entry.driveId),
    ),
  });
}

function converge(
  state: SyncStateEnvelopeV2,
  localFiles: readonly LocalFileEntry[] = [localFile("Notes/a.md")],
  localFolders: readonly LocalFolderEntry[] = [{ path: "Notes" }],
) {
  return convergePathOnlyFileAnchorsV2({
    envelope: state,
    localFiles,
    localFolders,
    localFolderScanComplete: true,
    includeFilePath: () => true,
    stableRemoteIdentity: true,
    committedAt: 20,
  });
}

describe("path-only file anchor convergence", () => {
  it("rebinds a path-only anchor whose remote file still carries the recorded version", () => {
    const state = envelope({
      anchors: [pathOnlyAnchor("Notes/a.md")],
      files: [{ id: "file-a", name: "a.md", parentId: "folder-notes" }],
    });

    const result = converge(state);

    expect(result.status).toBe("converged");
    if (result.status !== "converged") throw new Error("expected convergence");
    expect(result.rebound).toBe(1);
    expect(result.retired).toBe(0);
    expect(result.envelope.meta).toMatchObject({ commitSeq: 2, committedAt: 20 });
    expect(result.envelope.anchors.byAnchorId["file-path:Notes/a.md"]).toMatchObject({
      anchorId: "file-path:Notes/a.md",
      remoteId: "file-a",
      lastPath: "Notes/a.md",
      remoteETag: "etag-a",
      confirmedBy: "equal-read",
    });
  });

  it("rebinds even when the local folder already moved (remote facts carry the proof)", () => {
    const state = envelope({
      anchors: [pathOnlyAnchor("Notes/a.md")],
      files: [{ id: "file-a", name: "a.md", parentId: "folder-notes" }],
    });

    const result = converge(
      state,
      [localFile("Archive/a.md")],
      [{ path: "Archive" }],
    );

    expect(result.status).toBe("converged");
    if (result.status !== "converged") throw new Error("expected convergence");
    expect(result.envelope.anchors.byAnchorId["file-path:Notes/a.md"]).toMatchObject({
      remoteId: "file-a",
    });
  });

  it("retires a path-only anchor whose path exists on neither side", () => {
    const state = envelope({
      anchors: [pathOnlyAnchor("Notes/gone.md")],
      files: [],
    });

    const result = converge(state, [], [{ path: "Notes" }]);

    expect(result.status).toBe("converged");
    if (result.status !== "converged") throw new Error("expected convergence");
    expect(result.rebound).toBe(0);
    expect(result.retired).toBe(1);
    expect(result.envelope.anchors.byAnchorId).toEqual({});
  });

  it("keeps the anchor when the remote version no longer matches", () => {
    const state = envelope({
      anchors: [pathOnlyAnchor("Notes/a.md")],
      files: [{
        id: "file-a",
        name: "a.md",
        parentId: "folder-notes",
        overrides: { contentHash: "b".repeat(64), eTag: "etag-changed" },
      }],
    });

    const result = converge(state);

    expect(result.status).toBe("unchanged");
  });

  it("binds from remote facts when the local file is already gone", () => {
    const remoteOnly = envelope({
      anchors: [pathOnlyAnchor("Notes/a.md")],
      files: [{ id: "file-a", name: "a.md", parentId: "folder-notes" }],
    });
    const result = converge(remoteOnly, []);

    expect(result.status).toBe("converged");
    if (result.status !== "converged") throw new Error("expected convergence");
    expect(result.rebound).toBe(1);
  });

  it("keeps a local-only anchor for the ordinary upload path", () => {
    const localOnly = envelope({
      anchors: [pathOnlyAnchor("Notes/a.md")],
      files: [],
    });
    expect(converge(localOnly).status).toBe("unchanged");
  });

  it("never binds a remote identity another anchor already owns", () => {
    const state = envelope({
      anchors: [
        pathOnlyAnchor("Notes/a.md"),
        boundAnchor("file-a", "Elsewhere/a.md"),
      ],
      files: [{ id: "file-a", name: "a.md", parentId: "folder-notes" }],
    });

    const result = converge(state);

    expect(result.status).toBe("unchanged");
  });

  it("leaves out-of-scope anchors untouched", () => {
    const state = envelope({
      anchors: [pathOnlyAnchor("Notes/a.md")],
      files: [{ id: "file-a", name: "a.md", parentId: "folder-notes" }],
    });

    const result = convergePathOnlyFileAnchorsV2({
      envelope: state,
      localFiles: [localFile("Notes/a.md")],
      localFolders: [{ path: "Notes" }],
      localFolderScanComplete: true,
      includeFilePath: (path) => path !== "Notes/a.md",
      stableRemoteIdentity: true,
      committedAt: 20,
    });

    expect(result.status).toBe("unchanged");
  });

  it("is idempotent after convergence", () => {
    const state = envelope({
      anchors: [pathOnlyAnchor("Notes/a.md")],
      files: [{ id: "file-a", name: "a.md", parentId: "folder-notes" }],
    });
    const first = converge(state);
    if (first.status !== "converged") throw new Error("expected convergence");

    const second = converge(first.envelope);

    expect(second.status).toBe("unchanged");
  });

  it("uses identity-folded paths only when the provider keeps stable ids", () => {
    const state = envelope({
      folderName: "NOTES",
      anchors: [pathOnlyAnchor("Notes/a.md")],
      files: [{ id: "file-a", name: "a.md", parentId: "folder-notes" }],
    });

    const stable = converge(state);
    expect(stable.status).toBe("converged");
    if (stable.status !== "converged") throw new Error("expected convergence");
    expect(stable.rebound).toBe(1);

    const pathIdentity = convergePathOnlyFileAnchorsV2({
      envelope: state,
      localFiles: [localFile("Notes/a.md")],
      localFolders: [{ path: "Notes" }],
      localFolderScanComplete: true,
      includeFilePath: () => true,
      stableRemoteIdentity: false,
      committedAt: 20,
    });
    expect(pathIdentity.status).toBe("unchanged");
  });

  it("rejects a local scan that is not complete", () => {
    const state = envelope({
      anchors: [pathOnlyAnchor("Notes/a.md")],
      files: [{ id: "file-a", name: "a.md", parentId: "folder-notes" }],
    });

    const result = convergePathOnlyFileAnchorsV2({
      envelope: state,
      localFiles: [],
      localFolders: [],
      localFolderScanComplete: false,
      includeFilePath: () => true,
      stableRemoteIdentity: true,
      committedAt: 20,
    });

    expect(result).toEqual({
      status: "rejected",
      reason: "local-folder-scan-incomplete",
    });
  });
});

describe("path-only file anchor binding before remote snapshot replacement", () => {
  it("binds from the previous committed entry when the new snapshot no longer has the path", () => {
    const anchor = pathOnlyAnchor("Notes/a.md");
    const result = bindRemovedRemote({ anchor });

    expect(result).toMatchObject({ status: "changed", bound: 1 });
    expect(result.anchors[anchor.anchorId]).toMatchObject({
      anchorId: anchor.anchorId,
      lastPath: "Notes/a.md",
      remoteId: "file-a",
      remoteETag: "etag-a",
      remoteCTag: "ctag-a",
      confirmedAt: 30,
      confirmedBy: "equal-read",
    });
  });

  it("uses the recorded eTag when the previous entry has no strong hash", () => {
    const anchor = pathOnlyAnchor("Notes/a.md");
    const result = bindRemovedRemote({
      anchor,
      previousRemoteEntries: [previousRemote("Notes/a.md", {
        sha256Hash: undefined,
      })],
    });

    expect(result).toMatchObject({ status: "changed", bound: 1 });
    expect(result.anchors[anchor.anchorId].remoteId).toBe("file-a");
  });

  it("does not bind when the previous entry's version does not match", () => {
    const anchor = pathOnlyAnchor("Notes/a.md");
    expect(bindRemovedRemote({
      anchor,
      previousRemoteEntries: [previousRemote("Notes/a.md", {
        sha256Hash: hashB,
      })],
    })).toMatchObject({ status: "unchanged", bound: 0 });
    expect(bindRemovedRemote({
      anchor,
      previousRemoteEntries: [previousRemote("Notes/a.md", {
        sha256Hash: undefined,
        eTag: "etag-other",
      })],
    })).toMatchObject({ status: "unchanged", bound: 0 });
  });

  it("does not bind when a file or folder still occupies the anchor path", () => {
    const anchor = pathOnlyAnchor("Notes/a.md");
    expect(bindRemovedRemote({
      anchor,
      nextRemoteEntries: [previousRemote("Notes/a.md", {
        driveId: "file-replacement",
        eTag: "etag-replacement",
        sha256Hash: hashB,
      })],
    })).toMatchObject({ status: "unchanged", bound: 0 });
    expect(bindRemovedRemote({
      anchor,
      nextRemoteFolderPaths: ["Notes/a.md"],
    })).toMatchObject({ status: "unchanged", bound: 0 });
    expect(bindRemovedRemote({
      anchor,
      nextRemoteEntries: [previousRemote("Elsewhere/a.md")],
    })).toMatchObject({ status: "unchanged", bound: 0 });
  });

  it("does not bind an ambiguous path or an id already claimed by another anchor", () => {
    const anchor = pathOnlyAnchor("Notes/a.md");
    expect(bindRemovedRemote({
      anchor,
      previousRemoteEntries: [
        previousRemote("Notes/a.md"),
        previousRemote("notes/A.MD", { driveId: "file-a-other" }),
      ],
    })).toMatchObject({ status: "unchanged", bound: 0 });
    expect(bindRemovedRemote({
      anchor,
      extraAnchors: [boundAnchor("file-a", "Elsewhere/a.md")],
    })).toMatchObject({ status: "unchanged", bound: 0 });
    expect(bindRemovedRemote({
      anchor,
      folderAnchors: [{ remoteId: "file-a" }],
    })).toMatchObject({ status: "unchanged", bound: 0 });
  });

  it("matches stable-id path identity by fold and is idempotent", () => {
    const anchor = pathOnlyAnchor("Notes/A.md");
    const first = bindRemovedRemote({
      anchor,
      previousRemoteEntries: [previousRemote("notes/a.md")],
    });
    expect(first).toMatchObject({ status: "changed", bound: 1 });
    expect(first.anchors[anchor.anchorId].remoteId).toBe("file-a");

    const second = bindPathOnlyFileAnchorsFromRemovedRemoteV2({
      anchors: first.anchors,
      previousRemoteEntries: [previousRemote("notes/a.md")],
      nextRemoteEntries: [],
      committedAt: 40,
      confirmedAbsentRemoteIds: new Set(["file-a"]),
    });
    expect(second).toMatchObject({ status: "unchanged", bound: 0 });
  });

  it("leaves a path-only anchor untouched when no previous entry matches its path", () => {
    const anchor = pathOnlyAnchor("Notes/a.md");
    expect(bindRemovedRemote({
      anchor,
      previousRemoteEntries: [previousRemote("Elsewhere/a.md")],
    })).toMatchObject({ status: "unchanged", bound: 0 });
  });

  it("fails closed when the caller has not confirmed the old id absent", () => {
    const anchor = pathOnlyAnchor("Notes/a.md");
    expect(bindRemovedRemote({
      anchor,
      confirmedAbsentRemoteIds: [],
    })).toMatchObject({ status: "unchanged", bound: 0 });
  });

  it("does not bind when the old file id is now an in-scope folder id", () => {
    const anchor = pathOnlyAnchor("Notes/a.md");
    expect(bindRemovedRemote({
      anchor,
      nextRemoteFolderIds: ["file-a"],
      confirmedAbsentRemoteIds: ["file-a"],
    })).toMatchObject({ status: "unchanged", bound: 0 });
  });

  it("collects only ids that pass the pure binding guards", () => {
    const anchor = pathOnlyAnchor("Notes/a.md");
    const baseInput = {
      anchors: { [anchor.anchorId]: anchor },
      previousRemoteEntries: [previousRemote()],
      nextRemoteEntries: [] as RemoteFileEntry[],
      committedAt: 30,
    };

    expect(collectPathOnlyFileAnchorRemovalCandidatesV2(baseInput)).toEqual([
      { anchorId: anchor.anchorId, remoteId: "file-a" },
    ]);
    expect(collectPathOnlyFileAnchorRemovalCandidatesV2({
      ...baseInput,
      nextRemoteFolderIds: ["file-a"],
    })).toEqual([]);
    expect(collectPathOnlyFileAnchorRemovalCandidatesV2({
      ...baseInput,
      previousRemoteEntries: [previousRemote("Notes/a.md", {
        sha256Hash: hashB,
      })],
    })).toEqual([]);
  });
});
