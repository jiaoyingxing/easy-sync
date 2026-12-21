import { describe, expect, it } from "vitest";
import type { DriveItem } from "../src/onedrive/types";
import { buildCanonicalPlanCandidateV2 } from "../src/sync/canonical-plan-v2";
import { planFolderStateV2 } from "../src/sync/folder-state-v2";
import { reduceFolderStateEnvelopeV2 } from "../src/sync/folder-state-reducer-v2";
import { convergeReleasedFileAnchorPathsV2 } from "../src/sync/identity-rename-v2";
import {
  applyLocalDeleteDecisions,
  collectLocalDeleteDecisionCoveredPaths,
  localDeleteDecisionPathHash,
  serializeLocalDeleteDecisionHashes,
  type LocalDeleteDecisionV1,
} from "../src/sync/local-delete-decision";
import { buildRemoteIndexV2 } from "../src/sync/remote-index-v2";
import { toRemoteScanFactsV1 } from "../src/sync/remote-facts-adapter";
import { convergeSamePathFolderFusionsV2 } from "../src/sync/same-path-folder-fusion";
import type {
  FolderAnchorV2,
  SyncAnchorV2,
  SyncStateEnvelopeV2,
} from "../src/sync/state-envelope-v2";
import {
  SyncActionType,
  type LocalFileEntry,
  type LocalFolderDeleteHintV1,
  type LocalFolderEntry,
  type LocalFolderMoveHintV1,
  type FolderMutationIntentV2,
  type MutationLedgerEntryV1,
  type RemoteFolderEntry,
  type SyncDecisionToken,
  type SyncPlanItem,
  type SyncScope,
} from "../src/sync/types";

const scope: SyncScope = {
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

function fileAnchor(
  remoteId: string,
  lastPath: string,
  contentHash = hashA,
): SyncAnchorV2 {
  return {
    anchorId: `file:${remoteId}`,
    remoteId,
    lastPath,
    contentHash,
    size,
    remoteETag: `etag-${remoteId}`,
    confirmedAt: 1,
    confirmedBy: "equal-read",
  };
}

function remoteFolder(
  id: string,
  name: string,
  parentId = scope.filesRootId,
): DriveItem {
  return {
    id,
    name,
    parentReference: { id: parentId },
    folder: {},
    eTag: `etag-${id}`,
    cTag: `ctag-${id}`,
  };
}

function remoteFile(
  id: string,
  name: string,
  parentId: string,
  hash = hashA,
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
  scope?: SyncScope;
  items: DriveItem[];
  folderAnchors?: FolderAnchorV2[];
  fileAnchors?: SyncAnchorV2[];
}): SyncStateEnvelopeV2 {
  const stateScope = input.scope ?? scope;
  const folders = Object.fromEntries(
    (input.folderAnchors ?? []).map((anchor) => [anchor.anchorId, anchor]),
  );
  const files = Object.fromEntries(
    (input.fileAnchors ?? []).map((anchor) => [anchor.anchorId, anchor]),
  );
  return {
    meta: { schemaVersion: 2, lifecycleEpoch: 1, commitSeq: 1, committedAt: 1 },
    scope: stateScope,
    remoteIndex: buildRemoteIndexV2(
      toRemoteScanFactsV1(input.items),
      stateScope.filesRootId,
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

describe("NP-1 same-path folder fusion then case-only local rename", () => {
  function fusedEnvelope() {
    return envelope({
      items: [
        remoteFolder("live-folder", "Notes"),
        remoteFile("live-a", "a.md", "live-folder", hashA),
        remoteFile("live-b", "b.md", "live-folder", hashB),
      ],
      folderAnchors: [folderAnchor("stale-folder", "NOTES")],
      fileAnchors: [
        fileAnchor("old-a", "NOTES/a.md", hashA),
        fileAnchor("old-b", "NOTES/b.md", hashB),
      ],
    });
  }

  function fuse(state: SyncStateEnvelopeV2) {
    return convergeSamePathFolderFusionsV2({
      envelope: state,
      localFiles: [localFile("NOTES/a.md", hashA), localFile("NOTES/b.md", hashB)],
      localFolders: localFolders("NOTES"),
      localFolderScanComplete: true,
      includeFilePath: () => true,
      includeFolderPath: () => true,
      committedAt: 2,
    });
  }

  function plan(state: SyncStateEnvelopeV2) {
    return buildCanonicalPlanCandidateV2({
      envelope: state,
      localFiles: [localFile("NOTES/a.md", hashA), localFile("NOTES/b.md", hashB)],
      localFolders: localFolders("NOTES"),
      localFolderScanComplete: true,
      skippedLarge: [],
      configDir: ".obsidian",
      automaticDeleteLocalFiles: false,
      allowCaseOnlyFolderRename: true,
    });
  }

  it("writes fused file anchors with the cloud spelling so the folder move receipt can translate them", () => {
    const result = fuse(fusedEnvelope());
    expect(result.status).toBe("changed");
    if (result.status !== "changed") return;
    expect(result.envelope.folderAnchors!.byAnchorId["folder:live-folder"])
      .toMatchObject({ lastPath: "Notes" });
    expect(result.envelope.anchors.byAnchorId["file:live-a"])
      .toMatchObject({ lastPath: "Notes/a.md" });
    expect(result.envelope.anchors.byAnchorId["file:live-b"])
      .toMatchObject({ lastPath: "Notes/b.md" });
  });

  it("plans move-remote, not local-rename-evidence-conflict, after the fusion", () => {
    const fused = fuse(fusedEnvelope());
    expect(fused.status).toBe("changed");
    if (fused.status !== "changed") return;

    const result = plan(fused.envelope);
    expect(result.status).toBe("planned");
    expect(result.folderPlan.items).toContainEqual(expect.objectContaining({
      type: "move-remote",
      sourcePath: "Notes",
      targetPath: "NOTES",
      remoteId: "live-folder",
    }));
    expect(result.folderPlan.items.some((item) =>
      item.reason === "local-rename-evidence-conflict")).toBe(false);
    expect(result.items).toEqual([expect.objectContaining({
      type: SyncActionType.MoveRemoteFolder,
      path: "NOTES",
      renameFrom: "Notes",
    })]);
  });

  it("commits the case-only folder move receipt over the fused cloud-spelling anchors", () => {
    const fused = fuse(fusedEnvelope());
    expect(fused.status).toBe("changed");
    if (fused.status !== "changed") return;
    const moved: RemoteFolderEntry = {
      path: "NOTES",
      driveId: "live-folder",
      parentId: scope.filesRootId,
      name: "NOTES",
      eTag: "etag-live-folder-moved",
    };
    const moveIntent: FolderMutationIntentV2 = {
      version: 2,
      operationId: "op-move-notes",
      planRevision: 1,
      scope,
      action: "moveRemoteFolder",
      path: "NOTES",
      expectedLocal: { exists: true },
      expectedRemote: {
        exists: true,
        driveId: "live-folder",
        parentId: scope.filesRootId,
        eTag: "etag-live-folder",
      },
      expectedParent: { driveId: scope.filesRootId, path: "" },
      createdAt: 10,
      sourcePath: "Notes",
      folderId: "live-folder",
    };
    const record: MutationLedgerEntryV1 = {
      intent: moveIntent,
      receipt: {
        version: 1,
        operationId: moveIntent.operationId,
        completedAt: 20,
        checkpoint: {
          baseUpserts: [],
          baseRemovals: [],
          remoteUpserts: [],
          remoteDeletes: [],
          pendingConflictRemovals: [],
          pendingDeleteRemovals: [],
          folderUpserts: [moved],
        },
      },
    };

    const next = reduceFolderStateEnvelopeV2(fused.envelope, record);

    expect(next.folderAnchors!.byAnchorId["folder:live-folder"])
      .toMatchObject({ lastPath: "NOTES", remoteId: "live-folder" });
    expect(next.anchors.byAnchorId["file:live-a"]).toMatchObject({
      lastPath: "NOTES/a.md",
      confirmedBy: "folder-move-cas",
    });
    expect(next.anchors.byAnchorId["file:live-b"]).toMatchObject({
      lastPath: "NOTES/b.md",
      confirmedBy: "folder-move-cas",
    });
  });
});

describe("NP-2 folder move/delete hints require the full sync scope", () => {
  const baseScope: SyncScope = {
    accountId: "account",
    driveId: "drive",
    vaultFolderId: "vault",
    filesRootId: "root",
    providerKind: "webdav",
    endpointId: "https://dav.example",
    containerId: "container",
    rootPath: "/books",
    credentialBindingId: "cred-1",
  };

  function hintState(): SyncStateEnvelopeV2 {
    return envelope({
      scope: baseScope,
      items: [remoteFolder("folder-notes", "Notes")],
      folderAnchors: [folderAnchor("folder-notes", "Notes")],
    });
  }

  function planWithMoveHint(hintScope: SyncScope) {
    const hint: LocalFolderMoveHintV1 = {
      version: 1,
      scope: hintScope,
      remoteId: "folder-notes",
      fromPath: "Notes",
      toPath: "Renamed",
      observedAt: 2,
    };
    return planFolderStateV2({
      envelope: hintState(),
      localFiles: [],
      localFolders: localFolders("Renamed"),
      localFolderScanComplete: true,
      localMoveHints: [hint],
    });
  }

  function planWithDeleteHint(hintScope: SyncScope) {
    const hint: LocalFolderDeleteHintV1 = {
      version: 1,
      scope: hintScope,
      remoteId: "folder-notes",
      path: "Notes",
      observedAt: 2,
    };
    return planFolderStateV2({
      envelope: hintState(),
      localFiles: [],
      localFolders: localFolders("Elsewhere"),
      localFolderScanComplete: true,
      localFolderDeleteHints: [hint],
    });
  }

  const foreignScopes: Array<[string, Partial<SyncScope>]> = [
    ["providerKind", { providerKind: "onedrive" }],
    ["endpointId", { endpointId: "https://other.example" }],
    ["containerId", { containerId: "other-container" }],
    ["rootPath", { rootPath: "/other" }],
    ["credentialBindingId", { credentialBindingId: "cred-2" }],
  ];

  it("applies a same-scope move hint to the anchored folder", () => {
    const result = planWithMoveHint(baseScope);
    expect(result.items).toEqual([expect.objectContaining({
      type: "move-remote",
      sourcePath: "Notes",
      targetPath: "Renamed",
      remoteId: "folder-notes",
    })]);
  });

  it("rejects a move hint that matches only the four core scope fields", () => {
    for (const [field, patch] of foreignScopes) {
      const result = planWithMoveHint({ ...baseScope, ...patch });
      const moved = result.items.some((item) =>
        item.type === "move-remote" && item.targetPath === "Renamed");
      expect(moved, `foreign move hint accepted via ${field}`).toBe(false);
      expect(result.items).toContainEqual(expect.objectContaining({
        type: "conflict",
        path: "Notes",
        reason: "anchored-folder-missing-local",
      }));
    }
  });

  it("rejects a delete hint from another provider/endpoint binding", () => {
    const accepted = planWithDeleteHint(baseScope);
    expect(accepted.items).toContainEqual(expect.objectContaining({
      type: "delete-remote",
      path: "Notes",
      remoteId: "folder-notes",
    }));
    for (const [field, patch] of foreignScopes) {
      const result = planWithDeleteHint({ ...baseScope, ...patch });
      const deleted = result.items.some((item) => item.type === "delete-remote");
      expect(deleted, `foreign delete hint accepted via ${field}`).toBe(false);
      expect(result.items).toContainEqual(expect.objectContaining({
        type: "conflict",
        path: "Notes",
        reason: "anchored-folder-missing-local",
      }));
    }
  });

  it("keeps the OneDrive Personal drive-id case compatibility of sameSyncScope", () => {
    const personal: SyncScope = {
      accountId: "account",
      driveId: "0123456789abcdef",
      vaultFolderId: "vault",
      filesRootId: "root",
      providerKind: "onedrive",
    };
    const result = planFolderStateV2({
      envelope: envelope({
        scope: personal,
        items: [remoteFolder("folder-notes", "Notes")],
        folderAnchors: [folderAnchor("folder-notes", "Notes")],
      }),
      localFiles: [],
      localFolders: localFolders("Renamed"),
      localFolderScanComplete: true,
      localMoveHints: [{
        version: 1,
        scope: { ...personal, driveId: "0123456789ABCDEF" },
        remoteId: "folder-notes",
        fromPath: "Notes",
        toPath: "Renamed",
        observedAt: 2,
      }],
    });
    expect(result.items).toEqual([expect.objectContaining({
      type: "move-remote",
      targetPath: "Renamed",
    })]);
  });
});

describe("NP-3 released file renamed on cloud while a local file reappears at the old anchor path", () => {
  function releasedRenameEnvelope(): SyncStateEnvelopeV2 {
    return envelope({
      items: [
        remoteFolder("notes", "Notes"),
        remoteFile("file-a", "b.md", "notes", hashA),
      ],
      folderAnchors: [folderAnchor("notes", "Notes")],
      fileAnchors: [fileAnchor("file-a", "Notes/a.md", hashA)],
    });
  }

  const localFiles = [localFile("Notes/a.md", hashA)];

  it("rebinds the released anchor to the live remote path even when a local file occupies the old path", () => {
    const result = convergeReleasedFileAnchorPathsV2({
      envelope: releasedRenameEnvelope(),
      releasedRemoteIds: ["file-a"],
      localFiles,
      includeFilePath: () => true,
      committedAt: 42,
    });
    expect(result.status).toBe("converged");
    if (result.status !== "converged") return;
    expect(result.envelope.anchors.byAnchorId["file:file-a"]).toMatchObject({
      remoteId: "file-a",
      lastPath: "Notes/b.md",
    });
  });

  it("plans the old-path local file as an ordinary upload and keeps the current cloud path suppressed", () => {
    const state = releasedRenameEnvelope();
    // The release record path may still be the old anchor (`Notes/a.md`) or may
    // already be reconciled to the current cloud path (`Notes/b.md`). The
    // second shape used to plan `ConfirmLocalDelete` for the reappeared local
    // file at the old anchor path; the first used to suppress it silently.
    for (const cloudOnlyPaths of [["Notes/a.md"], ["Notes/b.md"]]) {
      const plan = buildCanonicalPlanCandidateV2({
        envelope: state,
        localFiles,
        localFolders: localFolders("Notes"),
        localFolderScanComplete: true,
        skippedLarge: [],
        cloudOnlyPaths,
        cloudOnlyRemoteIds: ["file-a"],
        configDir: ".obsidian",
        automaticDeleteLocalFiles: false,
      });
      expect(plan.status).toBe("planned");
      expect(plan.items).toEqual([expect.objectContaining({
        type: SyncActionType.Upload,
        path: "Notes/a.md",
      })]);
      expect(plan.items.some((item) =>
        item.type === SyncActionType.ConfirmLocalDelete
        || item.type === SyncActionType.DeleteRemote
        || item.type === SyncActionType.DeleteLocal)).toBe(false);
      expect(plan.items.some((item) => item.path === "Notes/b.md")).toBe(false);
    }
  });

  it("produces the same ordinary upload after the anchor has been rebound", () => {
    const converged = convergeReleasedFileAnchorPathsV2({
      envelope: releasedRenameEnvelope(),
      releasedRemoteIds: ["file-a"],
      localFiles,
      includeFilePath: () => true,
      committedAt: 42,
    });
    expect(converged.status).toBe("converged");
    if (converged.status !== "converged") return;
    const plan = buildCanonicalPlanCandidateV2({
      envelope: converged.envelope,
      localFiles,
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
      skippedLarge: [],
      cloudOnlyPaths: ["Notes/a.md"],
      cloudOnlyRemoteIds: ["file-a"],
      configDir: ".obsidian",
      automaticDeleteLocalFiles: false,
    });
    expect(plan.status).toBe("planned");
    expect(plan.items).toEqual([expect.objectContaining({
      type: SyncActionType.Upload,
      path: "Notes/a.md",
    })]);
  });

  it("never treats the stale old-path base as a local deletion when the current cloud path is also occupied", () => {
    // Both the old anchor path and the current cloud path now hold real local
    // files: the release no longer holds anywhere, but the base committed at
    // the moved identity's old path still must not authorize a local delete.
    const plan = buildCanonicalPlanCandidateV2({
      envelope: releasedRenameEnvelope(),
      localFiles: [localFile("Notes/a.md"), localFile("Notes/b.md")],
      localFolders: localFolders("Notes"),
      localFolderScanComplete: true,
      skippedLarge: [],
      cloudOnlyPaths: ["Notes/a.md"],
      cloudOnlyRemoteIds: ["file-a"],
      configDir: ".obsidian",
      automaticDeleteLocalFiles: true,
    });
    expect(plan.status).toBe("planned");
    expect(plan.items.some((item) =>
      item.type === SyncActionType.ConfirmLocalDelete
      || item.type === SyncActionType.DeleteLocal
      || item.type === SyncActionType.DeleteRemote)).toBe(false);
    // The identity conflict stays visible instead of being swallowed into a
    // local delete of the stale old-path base.
    expect(plan.items).toContainEqual(expect.objectContaining({
      type: SyncActionType.FolderDeferred,
      path: "Notes/b.md",
    }));
  });
});

describe("P1-4 local delete decision record applies and covers the same paths", () => {
  function decisionToken(path: string, hash = hashA): SyncDecisionToken {
    return {
      version: 1,
      vaultName: "Vault",
      accountId: scope.accountId,
      scope,
      local: { exists: true, hash, size },
      remote: { exists: false },
      ancestorHash: hashA,
    };
  }

  function pendingDelete(path: string, hash = hashA): SyncPlanItem {
    return {
      type: SyncActionType.ConfirmLocalDelete,
      path,
      local: localFile(path, hash),
      decisionToken: decisionToken(path, hash),
    };
  }

  function recordFor(
    hashesByPath: Readonly<Record<string, string>>,
  ): LocalDeleteDecisionV1 {
    const paths = Object.keys(hashesByPath);
    return {
      kind: "file",
      token: "local-delete:test",
      paths,
      planDigest: serializeLocalDeleteDecisionHashes(
        paths.map((path) => hashesByPath[path]),
      ),
      createdAt: 1,
    };
  }

  function applyAndCover(input: {
    items: SyncPlanItem[];
    record: LocalDeleteDecisionV1;
    localPaths: string[];
  }) {
    const applied = applyLocalDeleteDecisions({
      items: input.items,
      decisions: [input.record],
      localPathsPresent: new Set(input.localPaths),
      remotePathsPresent: new Set(),
    });
    const covered = collectLocalDeleteDecisionCoveredPaths({
      decisions: [input.record],
      items: input.items,
    });
    return { applied, covered };
  }

  it("applies the matching path and leaves only the mismatched path visible", () => {
    const a = pendingDelete("a.md");
    const b = pendingDelete("b.md");
    const record = recordFor({
      "a.md": localDeleteDecisionPathHash(a.decisionToken!, "a.md"),
      "b.md": "f".repeat(16),
    });
    const { applied, covered } = applyAndCover({
      items: [a, b],
      record,
      localPaths: ["a.md", "b.md"],
    });
    expect(applied.applied).toEqual([
      { kind: "file", token: "local-delete:test", path: "a.md" },
    ]);
    expect(applied.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.DeleteLocal,
        path: "a.md",
      }),
      expect.objectContaining({
        type: SyncActionType.ConfirmLocalDelete,
        path: "b.md",
      }),
    ]);
    expect(applied.rejected).toEqual([
      expect.objectContaining({ path: "b.md" }),
    ]);
    expect(applied.nextDecisions[0].paths).toEqual(["a.md", "b.md"]);
    // Coverage is exactly the set the plan converts: never hidden-but-not-deleted.
    expect([...covered]).toEqual(["a.md"]);
  });

  it("still applies the matching path when the sibling row changed type while its local file remains", () => {
    const a = pendingDelete("a.md");
    const bChangedType: SyncPlanItem = {
      ...pendingDelete("b.md"),
      type: SyncActionType.Upload,
    };
    const record = recordFor({
      "a.md": localDeleteDecisionPathHash(a.decisionToken!, "a.md"),
      "b.md": localDeleteDecisionPathHash(bChangedType.decisionToken!, "b.md"),
    });
    const { applied, covered } = applyAndCover({
      items: [a, bChangedType],
      record,
      localPaths: ["a.md", "b.md"],
    });
    expect(applied.applied).toEqual([
      { kind: "file", token: "local-delete:test", path: "a.md" },
    ]);
    expect(applied.rejected).toEqual([
      expect.objectContaining({
        path: "b.md",
        reason: "path is no longer a confirm-local-delete row",
      }),
    ]);
    expect([...covered]).toEqual(["a.md"]);
  });
});
