import { describe, expect, it } from "vitest";
import { convergePathOnlyFileAnchorsV2 } from "../src/sync/path-only-anchor-convergence";
import type {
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
