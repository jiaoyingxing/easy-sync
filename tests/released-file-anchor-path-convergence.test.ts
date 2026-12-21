import { describe, expect, it } from "vitest";
import { buildCanonicalPlanCandidateV2 } from "../src/sync/canonical-plan-v2";
import { convergeReleasedFileAnchorPathsV2 } from "../src/sync/identity-rename-v2";
import { buildRemoteIndexV2 } from "../src/sync/remote-index-v2";
import { toRemoteScanFactsV1 } from "../src/sync/remote-facts-adapter";
import type { DriveItem } from "../src/onedrive/types";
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

function envelope(input: {
  folderName?: string;
  fileName?: string;
} = {}): SyncStateEnvelopeV2 {
  const folderName = input.folderName ?? "Archive";
  const fileName = input.fileName ?? "b.md";
  const items: DriveItem[] = [
    {
      id: "notes",
      name: folderName,
      folder: {},
      parentReference: { id: scope.filesRootId },
      eTag: "etag-notes",
    },
    {
      id: "file-a",
      name: fileName,
      file: { hashes: { sha256Hash: hashA } },
      parentReference: { id: "notes" },
      size: 10,
      eTag: "etag-a",
      cTag: "ctag-a",
    },
  ];
  const folderAnchors: FolderAnchorV2[] = [{
    anchorId: "folder:notes",
    remoteId: "notes",
    lastPath: "Notes",
    parentRemoteId: scope.filesRootId,
    remoteETag: "etag-notes",
    confirmedGeneration: 1,
    confirmedAt: 1,
  }];
  const fileAnchors: SyncAnchorV2[] = [{
    anchorId: "file:file-a",
    remoteId: "file-a",
    lastPath: "Notes/a.md",
    contentHash: hashA,
    size: 10,
    remoteETag: "etag-a",
    confirmedAt: 1,
    confirmedBy: "equal-read",
  }];
  const remoteIndex = buildRemoteIndexV2(
    toRemoteScanFactsV1(items),
    scope.filesRootId,
    null,
    2,
  ).index;
  return {
    meta: { schemaVersion: 2, lifecycleEpoch: 1, commitSeq: 7, committedAt: 1 },
    scope,
    remoteIndex,
    anchors: { schemaVersion: 2, byAnchorId: { "file:file-a": fileAnchors[0] } },
    folderAnchors: { schemaVersion: 2, byAnchorId: { "folder:notes": folderAnchors[0] } },
  };
}

function localFile(path: string): LocalFileEntry {
  return { path, hash: hashA, size: 10, mtime: 1, binary: false };
}

function build(input: {
  state: SyncStateEnvelopeV2;
  localFiles?: LocalFileEntry[];
  localFolders?: LocalFolderEntry[];
}) {
  return buildCanonicalPlanCandidateV2({
    envelope: input.state,
    localFiles: input.localFiles ?? [],
    localFolders: input.localFolders ?? [{ path: "Notes" }],
    localFolderScanComplete: true,
    skippedLarge: [],
    cloudOnlyPaths: ["Notes/a.md"],
    cloudOnlyRemoteIds: ["file-a"],
    configDir: ".obsidian",
    automaticDeleteLocalFiles: false,
  });
}

function converge(state: SyncStateEnvelopeV2, localFiles: LocalFileEntry[] = []) {
  return convergeReleasedFileAnchorPathsV2({
    envelope: state,
    releasedRemoteIds: ["file-a"],
    localFiles,
    includeFilePath: () => true,
    committedAt: 42,
  });
}

describe("released file anchor path convergence", () => {
  it("turns the same-round folder rename plus child rename from a deferral into a folder move", () => {
    const before = build({ state: envelope() });
    expect(before.status).toBe("planned");
    expect(before.items).toContainEqual(expect.objectContaining({
      type: SyncActionType.FolderDeferred,
      path: "Archive",
      reason: "reason.folder.remote-subtree-changed",
    }));

    const converged = converge(envelope());
    expect(converged.status).toBe("converged");
    if (converged.status !== "converged") throw new Error("expected convergence");
    expect(converged.rebound).toBe(1);
    expect(converged.envelope.meta).toMatchObject({ commitSeq: 8, committedAt: 42 });
    expect(converged.envelope.anchors.byAnchorId["file:file-a"]).toMatchObject({
      remoteId: "file-a",
      lastPath: "Archive/b.md",
      confirmedBy: "released-file-path-convergence",
    });

    const after = build({ state: converged.envelope });
    expect(after.status).toBe("planned");
    expect(after.items).toContainEqual(expect.objectContaining({
      type: SyncActionType.MoveLocalFolder,
      path: "Archive",
      renameFrom: "Notes",
    }));
    expect(after.items.some((item) =>
      item.type === SyncActionType.FolderDeferred)).toBe(false);
  });

  it("also aligns a case-only remote path change", () => {
    const input = envelope({ folderName: "Notes", fileName: "A.md" });
    const oldAnchor = input.anchors.byAnchorId["file:file-a"]!;
    oldAnchor.lastPath = "notes/a.md";
    const result = converge(input);
    expect(result.status).toBe("converged");
    if (result.status !== "converged") throw new Error("expected convergence");
    expect(result.envelope.anchors.byAnchorId["file:file-a"]?.lastPath)
      .toBe("Notes/A.md");
  });

  it("leaves the anchor untouched when a real local file occupies the current remote path", () => {
    const remote = envelope();
    for (const local of [
      localFile("Archive/b.md"),
      localFile("ARCHIVE/B.MD"),
    ]) {
      const result = converge(remote, [local]);
      expect(result.status).toBe("unchanged");
      expect(result.envelope.anchors.byAnchorId["file:file-a"]?.lastPath)
        .toBe("Notes/a.md");
    }
  });

  it("rebinds the released anchor when a real local file occupies only the old anchor path", () => {
    // The cloud renamed the released file, so the base committed at the old
    // path belongs to the moved identity. Rebind it so the old path is planned
    // as an ordinary local file instead of a remote deletion (NP-3).
    const result = converge(envelope(), [localFile("Notes/a.md")]);
    expect(result.status).toBe("converged");
    if (result.status !== "converged") throw new Error("expected convergence");
    expect(result.envelope.anchors.byAnchorId["file:file-a"]).toMatchObject({
      lastPath: "Archive/b.md",
      confirmedBy: "released-file-path-convergence",
    });
  });

  it("does nothing without a released identity", () => {
    const notReleased = convergeReleasedFileAnchorPathsV2({
      envelope: envelope(),
      releasedRemoteIds: ["different-id"],
      localFiles: [],
      includeFilePath: () => true,
      committedAt: 42,
    });
    expect(notReleased.status).toBe("unchanged");
  });

  it("is idempotent after the anchor follows the remote path", () => {
    const first = converge(envelope());
    if (first.status !== "converged") throw new Error("expected convergence");
    const second = converge(first.envelope);
    expect(second.status).toBe("unchanged");
  });
});
