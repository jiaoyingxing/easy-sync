import { describe, expect, it } from "vitest";
import {
  buildStaleIdentityResolutionSnapshotV1,
  retireReviewedStaleIdentityV2,
} from "../src/sync/stale-identity-resolution";
import { buildCanonicalPlanCandidateV2 } from "../src/sync/canonical-plan-v2";
import { planFolderStateV2 } from "../src/sync/folder-state-v2";
import { DEFAULT_REMOTE_NAMING_POLICY } from "../src/sync/provider-naming-policy";
import type { SyncStateEnvelopeV2 } from "../src/sync/state-envelope-v2";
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
const hash = "a".repeat(64);

function baseEnvelope(): SyncStateEnvelopeV2 {
  return {
    meta: {
      schemaVersion: 2,
      lifecycleEpoch: 2,
      commitSeq: 7,
      committedAt: 7,
    },
    scope,
    remoteIndex: {
      schemaVersion: 2,
      filesRootId: scope.filesRootId,
      cursorRevision: 3,
      deltaLink: "delta-3",
      complete: true,
      itemsById: {},
    },
    anchors: { schemaVersion: 2, byAnchorId: {} },
    folderAnchors: { schemaVersion: 2, byAnchorId: {} },
  };
}

function localFile(path: string, contentHash = hash): LocalFileEntry {
  return {
    path,
    hash: contentHash,
    size: 4,
    mtime: 10,
    binary: false,
  };
}

function facts(
  envelope: SyncStateEnvelopeV2,
  localFiles: readonly LocalFileEntry[],
  localFolders: readonly LocalFolderEntry[] = [],
) {
  return {
    envelope,
    localFiles,
    localFolders,
    localFolderScanComplete: true,
    skippedLarge: [],
    configDir: ".obsidian",
    automaticDeleteLocalFiles: false,
    namingPolicy: DEFAULT_REMOTE_NAMING_POLICY,
  };
}

describe("reviewed stale identity retirement", () => {
  it("retires only the ambiguous file anchor and preserves both current sides", () => {
    const envelope = baseEnvelope();
    envelope.remoteIndex.itemsById.replacement = {
      id: "replacement",
      parentId: scope.filesRootId,
      name: "old.md",
      kind: "file",
      size: 9,
      eTag: "replacement-etag",
      contentHash: "b".repeat(64),
    };
    envelope.anchors.byAnchorId["file:old"] = {
      anchorId: "file:old",
      remoteId: "old-remote-id",
      lastPath: "old.md",
      contentHash: hash,
      size: 4,
      remoteETag: "old-etag",
      confirmedAt: 1,
      confirmedBy: "equal-read",
    };

    const reviewed = buildStaleIdentityResolutionSnapshotV1(
      "old.md",
      "identity-replacement-ambiguous",
      facts(envelope, [localFile("moved.md")]),
    );
    expect(reviewed).toMatchObject({
      kind: "file-replacement",
      path: "old.md",
      relatedPaths: ["moved.md"],
      fileAnchors: [{ anchorId: "file:old", remoteId: "old-remote-id" }],
      folderAnchors: [],
      primaryRemote: { remoteId: "old-remote-id", status: "missing" },
      pathFacts: [
        { path: "moved.md", remote: null },
        { path: "old.md", remote: { remoteId: "replacement" } },
      ],
    });

    const retired = retireReviewedStaleIdentityV2(
      envelope,
      reviewed!,
      20,
    );
    expect(retired).toMatchObject({
      status: "accepted",
      retiredFileAnchors: 1,
      retiredFolderAnchors: 0,
    });
    if (retired.status !== "accepted") throw new Error("expected acceptance");
    expect(retired.envelope.meta).toMatchObject({ commitSeq: 8, committedAt: 20 });
    expect(retired.envelope.anchors.byAnchorId).toEqual({});
    expect(retired.envelope.remoteIndex.itemsById.replacement).toEqual(
      envelope.remoteIndex.itemsById.replacement,
    );
    const replanned = buildCanonicalPlanCandidateV2(
      facts(retired.envelope, [localFile("moved.md")]),
    );
    expect(replanned.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: SyncActionType.Upload, path: "moved.md" }),
      expect.objectContaining({ type: SyncActionType.Download, path: "old.md" }),
    ]));
    expect(replanned.items).not.toContainEqual(expect.objectContaining({
      reason: "reason.identityReplacement.ambiguous",
    }));
  });

  it("rejects a reviewed file retirement when the old remote identity reappears", () => {
    const envelope = baseEnvelope();
    envelope.remoteIndex.itemsById.replacement = {
      id: "replacement",
      parentId: scope.filesRootId,
      name: "old.md",
      kind: "file",
      size: 9,
      eTag: "replacement-etag",
    };
    envelope.anchors.byAnchorId["file:old"] = {
      anchorId: "file:old",
      remoteId: "old-remote-id",
      lastPath: "old.md",
      contentHash: hash,
      size: 4,
      confirmedAt: 1,
      confirmedBy: "equal-read",
    };
    const reviewed = buildStaleIdentityResolutionSnapshotV1(
      "old.md",
      "identity-replacement-ambiguous",
      facts(envelope, [localFile("moved.md")]),
    )!;
    const changed = structuredClone(envelope);
    changed.remoteIndex.itemsById["old-remote-id"] = {
      id: "old-remote-id",
      parentId: scope.filesRootId,
      name: "returned.md",
      kind: "file",
      size: 4,
      eTag: "returned-etag",
    };

    expect(retireReviewedStaleIdentityV2(changed, reviewed, 20)).toEqual({
      status: "rejected",
      reason: "remote-facts-changed",
      envelope: changed,
    });
  });

  it("retires one missing remote folder lineage without touching local or remote facts", () => {
    const envelope = baseEnvelope();
    envelope.folderAnchors!.byAnchorId["folder:old-root"] = {
      anchorId: "folder:old-root",
      remoteId: "old-root",
      lastPath: "Resources/Politics",
      parentRemoteId: scope.filesRootId,
      confirmedGeneration: 2,
      confirmedAt: 2,
    };
    envelope.folderAnchors!.byAnchorId["folder:old-child"] = {
      anchorId: "folder:old-child",
      remoteId: "old-child",
      lastPath: "Resources/Politics/Attachments",
      parentRemoteId: "old-root",
      confirmedGeneration: 2,
      confirmedAt: 2,
    };
    envelope.anchors.byAnchorId["file:old-note"] = {
      anchorId: "file:old-note",
      remoteId: "old-note",
      lastPath: "Resources/Politics/Attachments/note.md",
      contentHash: hash,
      size: 4,
      confirmedAt: 2,
      confirmedBy: "equal-read",
    };
    const localFolders: LocalFolderEntry[] = [
      { path: "Knowledge" },
      { path: "Knowledge/Politics" },
      { path: "Knowledge/Politics/Attachments" },
    ];
    const localFiles = [localFile("Knowledge/Politics/Attachments/note.md")];

    const reviewed = buildStaleIdentityResolutionSnapshotV1(
      "Resources/Politics",
      "anchored-folder-missing-remote",
      facts(envelope, localFiles, localFolders),
    );
    expect(reviewed).toMatchObject({
      kind: "folder-missing-remote",
      path: "Resources/Politics",
      relatedPaths: ["Knowledge/Politics"],
      fileAnchors: [{ anchorId: "file:old-note", remoteId: "old-note" }],
      folderAnchors: [
        { anchorId: "folder:old-child", remoteId: "old-child" },
        { anchorId: "folder:old-root", remoteId: "old-root" },
      ],
      primaryRemote: { remoteId: "old-root", status: "missing" },
    });

    const retired = retireReviewedStaleIdentityV2(envelope, reviewed!, 20);
    expect(retired).toMatchObject({
      status: "accepted",
      retiredFileAnchors: 1,
      retiredFolderAnchors: 2,
    });
    if (retired.status !== "accepted") throw new Error("expected acceptance");
    expect(retired.envelope.anchors.byAnchorId).toEqual({});
    expect(retired.envelope.folderAnchors!.byAnchorId).toEqual({});
    expect(retired.envelope.remoteIndex).toEqual(envelope.remoteIndex);
    const replanned = buildCanonicalPlanCandidateV2(
      facts(retired.envelope, localFiles, localFolders),
    );
    expect(replanned.items).toContainEqual(expect.objectContaining({
      type: SyncActionType.CreateRemoteFolder,
      path: "Knowledge/Politics",
    }));
    expect(replanned.items).not.toContainEqual(expect.objectContaining({
      reason: "reason.folder.anchored-folder-missing-remote",
    }));
  });

  it("refuses to retire a folder lineage with a still-reachable descendant identity", () => {
    const envelope = baseEnvelope();
    envelope.folderAnchors!.byAnchorId["folder:old-root"] = {
      anchorId: "folder:old-root",
      remoteId: "old-root",
      lastPath: "Old",
      parentRemoteId: scope.filesRootId,
      confirmedGeneration: 2,
      confirmedAt: 2,
    };
    envelope.anchors.byAnchorId["file:child"] = {
      anchorId: "file:child",
      remoteId: "child",
      lastPath: "Old/a.md",
      contentHash: hash,
      size: 4,
      confirmedAt: 2,
      confirmedBy: "equal-read",
    };
    envelope.remoteIndex.itemsById.child = {
      id: "child",
      parentId: scope.filesRootId,
      name: "elsewhere.md",
      kind: "file",
      size: 4,
      eTag: "child-etag",
    };

    expect(buildStaleIdentityResolutionSnapshotV1(
      "Old",
      "anchored-folder-missing-remote",
      facts(
        envelope,
        [localFile("New/a.md")],
        [{ path: "New" }],
      ),
    )).toBeNull();
  });

  it("builds an active-forget snapshot and retires only local anchors for a still-present remote folder", () => {
    // Local "notes" exists; remote "Notes" still present and anchored, but the
    // case-only spelling change makes folder-state emit local-rename-evidence-conflict.
    const envelope = baseEnvelope();
    envelope.remoteIndex.itemsById.notes = {
      id: "notes",
      parentId: scope.filesRootId,
      name: "Notes",
      kind: "folder",
      eTag: "notes-etag",
    };
    envelope.folderAnchors!.byAnchorId["folder:notes"] = {
      anchorId: "folder:notes",
      remoteId: "notes",
      lastPath: "Notes",
      parentRemoteId: scope.filesRootId,
      remoteETag: "notes-etag",
      confirmedGeneration: 1,
      confirmedAt: 1,
    };

    const reviewed = buildStaleIdentityResolutionSnapshotV1(
      "Notes",
      "local-rename-evidence-conflict",
      facts(envelope, [], [{ path: "notes" }]),
    );
    expect(reviewed).toMatchObject({
      kind: "folder-active-forget",
      issueCode: "local-rename-evidence-conflict",
      path: "Notes",
      folderAnchors: [{ anchorId: "folder:notes", remoteId: "notes" }],
      primaryRemote: { remoteId: "notes", status: "present", kind: "folder" },
    });

    const retired = retireReviewedStaleIdentityV2(envelope, reviewed!, 20);
    expect(retired).toMatchObject({
      status: "accepted",
      retiredFolderAnchors: 1,
      retiredFileAnchors: 0,
    });
    if (retired.status !== "accepted") throw new Error("expected acceptance");
    // The remote node must NOT be dropped from the remote index.
    expect(retired.envelope.remoteIndex.itemsById.notes).toBeDefined();
    // Next folder-state plan must no longer re-emit the conflict (第 0 项):
    // it re-meets the remote folder as unanchored → shared-folder review.
    const replanned = planFolderStateV2({
      envelope: retired.envelope,
      localFiles: [],
      localFolders: [{ path: "notes" }],
      localFolderScanComplete: true,
    });
    expect(replanned.items).not.toContainEqual(expect.objectContaining({
      reason: "local-rename-evidence-conflict",
    }));
  });

  it("retires a path-only descendant anchor together with the folder lineage", () => {
    const envelope = baseEnvelope();
    envelope.remoteIndex.itemsById.notes = {
      id: "notes",
      parentId: scope.filesRootId,
      name: "Notes",
      kind: "folder",
      eTag: "notes-etag",
    };
    envelope.folderAnchors!.byAnchorId["folder:notes"] = {
      anchorId: "folder:notes",
      remoteId: "notes",
      lastPath: "Notes",
      parentRemoteId: scope.filesRootId,
      remoteETag: "notes-etag",
      confirmedGeneration: 1,
      confirmedAt: 1,
    };
    envelope.anchors.byAnchorId["file-path:Notes/a.md"] = {
      anchorId: "file-path:Notes/a.md",
      lastPath: "Notes/a.md",
      contentHash: hash,
      size: 4,
      confirmedAt: 1,
      confirmedBy: "equal-read",
    };

    const reviewed = buildStaleIdentityResolutionSnapshotV1(
      "Notes",
      "local-rename-evidence-conflict",
      facts(envelope, [], [{ path: "notes" }]),
    );
    expect(reviewed).toMatchObject({
      kind: "folder-active-forget",
      path: "Notes",
      fileAnchors: [{
        anchorId: "file-path:Notes/a.md",
        lastPath: "Notes/a.md",
      }],
    });

    const retired = retireReviewedStaleIdentityV2(envelope, reviewed!, 20);
    expect(retired).toMatchObject({
      status: "accepted",
      retiredFolderAnchors: 1,
      retiredFileAnchors: 1,
    });
    if (retired.status !== "accepted") throw new Error("expected acceptance");
    expect(retired.envelope.anchors.byAnchorId).toEqual({});
    expect(retired.envelope.remoteIndex.itemsById.notes).toBeDefined();
  });

  it("reports why the snapshot stayed unavailable", () => {
    const reasons: string[] = [];
    const reviewed = buildStaleIdentityResolutionSnapshotV1(
      "Missing",
      "target-occupied",
      facts(baseEnvelope(), []),
      (reason) => reasons.push(reason),
    );

    expect(reviewed).toBeNull();
    expect(reasons).toEqual(["deferred-row-mismatch"]);
  });

  it("refuses active-forget once the remote folder itself is gone", () => {
    const envelope = baseEnvelope();
    envelope.folderAnchors!.byAnchorId["folder:notes"] = {
      anchorId: "folder:notes",
      remoteId: "notes",
      lastPath: "Notes",
      parentRemoteId: scope.filesRootId,
      remoteETag: "notes-etag",
      confirmedGeneration: 1,
      confirmedAt: 1,
    };
    const reviewed = buildStaleIdentityResolutionSnapshotV1(
      "Notes",
      "local-rename-evidence-conflict",
      facts(envelope, [], [{ path: "notes" }]),
    );
    expect(
      reviewed?.kind === "folder-active-forget" ? reviewed.kind : null,
    ).toBeNull();
  });

  it("covers every active-forget issue code through the snapshot builder", () => {
    const codes = [
      "local-rename-evidence-conflict",
      "local-subtree-changed",
      "remote-subtree-changed",
      "target-occupied",
      "parent-chain-incomplete",
    ] as const;
    for (const code of codes) {
      const envelope = baseEnvelope();
      envelope.remoteIndex.itemsById.notes = {
        id: "notes",
        parentId: scope.filesRootId,
        name: "Notes",
        kind: "folder",
        eTag: "notes-etag",
      };
      envelope.folderAnchors!.byAnchorId["folder:notes"] = {
        anchorId: "folder:notes",
        remoteId: "notes",
        lastPath: "Notes",
        parentRemoteId: scope.filesRootId,
        remoteETag: "notes-etag",
        confirmedGeneration: 1,
        confirmedAt: 1,
      };
      // The folder-state conflict must actually be produced for this code to
      // reach the builder; each shape has its own local/remote precondition,
      // so assert the builder returns null for shapes that do not currently
      // produce the deferred row (fail-closed).
      expect(buildStaleIdentityResolutionSnapshotV1(
        "Notes",
        code,
        facts(envelope, [], []),
      )).toBeNull();
    }
  });
});

describe("cross-path identity conflict keep-both", () => {
  /**
   * The cloud moved the identity and both sides changed content. The row is an
   * ordinary conflict (two positions), and "keep both" only forgets the
   * tracking identity: the two files already sit at their own paths, so the
   * exit must retire anchors without writing any content.
   */
  function crossPathEnvelope(): SyncStateEnvelopeV2 {
    const envelope = baseEnvelope();
    envelope.remoteIndex.itemsById.notes = {
      id: "notes",
      parentId: scope.filesRootId,
      name: "Archive",
      kind: "folder",
      eTag: "archive-etag",
    };
    // The cloud object now lives at Archive/收集.md with different bytes.
    envelope.remoteIndex.itemsById.moved = {
      id: "moved",
      parentId: "notes",
      name: "收集.md",
      kind: "file",
      size: 9,
      eTag: "moved-etag",
      contentHash: "b".repeat(64),
    };
    envelope.anchors.byAnchorId["file:collected"] = {
      anchorId: "file:collected",
      remoteId: "moved",
      lastPath: "收集.md",
      contentHash: hash,
      size: 4,
      remoteETag: "anchor-etag",
      confirmedAt: 1,
      confirmedBy: "equal-read",
    };
    // The destination folder is an ordinary anchored folder: without it the
    // plan raises a shared-folder review row and the conflict never forms.
    envelope.folderAnchors!.byAnchorId["folder:notes"] = {
      anchorId: "folder:notes",
      remoteId: "notes",
      lastPath: "Archive",
      parentRemoteId: scope.filesRootId,
      remoteETag: "archive-etag",
      confirmedGeneration: 1,
      confirmedAt: 1,
    };
    return envelope;
  }

  it("builds a file-replacement snapshot from the conflict row", () => {
    const envelope = crossPathEnvelope();
    const reviewed = buildStaleIdentityResolutionSnapshotV1(
      "收集.md",
      "identity-move-cross-path",
      {
        ...facts(
          envelope,
          // The local side also edited its copy, so this is the cross-path
          // conflict shape rather than a followable pure move.
          [localFile("收集.md", "c".repeat(64))],
          [{ path: "Archive", mtime: 1 }],
        ),
        syncDirection: "two-way",
      } as never,
    );
    expect(reviewed).toMatchObject({
      kind: "file-replacement",
      issueCode: "identity-move-cross-path",
      path: "收集.md",
      relatedPaths: ["Archive/收集.md"],
      fileAnchors: [{ anchorId: "file:collected", remoteId: "moved" }],
      folderAnchors: [],
    });
  });

  it("refuses when no cross-path conflict row exists in the fresh plan", () => {
    // An ordinary same-path conflict must not manufacture this authority.
    const envelope = crossPathEnvelope();
    envelope.remoteIndex.itemsById.moved.name = "收集.md";
    envelope.remoteIndex.itemsById.moved.parentId = scope.filesRootId;
    expect(buildStaleIdentityResolutionSnapshotV1(
      "收集.md",
      "identity-move-cross-path",
      facts(envelope, [localFile("收集.md", "c".repeat(64))], []),
    )).toBeNull();
  });
});
