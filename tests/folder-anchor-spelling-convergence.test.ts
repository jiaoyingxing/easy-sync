import { describe, expect, it, vi } from "vitest";
import type { DriveItem } from "../src/onedrive/types";
import {
  applyConvergedFolderAnchorSpellingV2,
  deriveConvergedFolderAnchorSpellingsV2,
  deriveMovedFolderAnchorRebindsV2,
  deriveSameDestinationFolderAnchorRebindsV2,
} from "../src/sync/folder-anchor-spelling-convergence";
import { planFolderStateV2 } from "../src/sync/folder-state-v2";
import { planIdentityRenamesV2 } from "../src/sync/identity-rename-v2";
import { buildRemoteIndexV2 } from "../src/sync/remote-index-v2";
import { toRemoteScanFactsV1 } from "../src/sync/remote-facts-adapter";
import type {
  FolderAnchorV2,
  SyncAnchorV2,
  SyncStateEnvelopeV2,
} from "../src/sync/state-envelope-v2";
import type { LocalFileEntry, LocalFolderEntry } from "../src/sync/types";
import {
  findRemoteItemByPath,
  makeHarness,
} from "./helpers/state-v2-activation-harness";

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

function fileAnchor(
  remoteId: string,
  lastPath: string,
): SyncAnchorV2 {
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
  remoteFolderName: string;
  anchorPath: string;
  extraFolders?: Array<{ id: string; name: string; parentId: string }>;
  extraFiles?: Array<{ id: string; name: string; parentId: string }>;
  fileAnchorPath?: string;
}): SyncStateEnvelopeV2 {
  const folderId = "folder-notes";
  const items: DriveItem[] = [
    {
      id: folderId,
      name: input.remoteFolderName,
      parentReference: { id: scope.filesRootId },
      folder: {},
      eTag: `etag-${folderId}`,
      cTag: `ctag-${folderId}`,
    },
    ...(input.extraFolders ?? []).map((folder): DriveItem => ({
      id: folder.id,
      name: folder.name,
      parentReference: { id: folder.parentId },
      folder: {},
      eTag: `etag-${folder.id}`,
      cTag: `ctag-${folder.id}`,
    })),
    {
      id: "file-a",
      name: "a.md",
      parentReference: { id: folderId },
      file: { hashes: { sha256Hash: hashA } },
      size,
      eTag: "etag-a",
      cTag: "ctag-file-a",
    },
    ...(input.extraFiles ?? []).map((file): DriveItem => ({
      id: file.id,
      name: file.name,
      parentReference: { id: file.parentId },
      file: { hashes: { sha256Hash: hashA } },
      size,
      eTag: `etag-${file.id}`,
      cTag: `ctag-${file.id}`,
    })),
  ];
  const folderAnchors: Record<string, FolderAnchorV2> = {
    [`folder:${folderId}`]: folderAnchor(folderId, input.anchorPath),
  };
  for (const folder of input.extraFolders ?? []) {
    folderAnchors[`folder:${folder.id}`] = folderAnchor(
      folder.id,
      `${input.anchorPath}/${folder.name}`,
      folder.parentId,
    );
  }
  const fileAnchors: Record<string, SyncAnchorV2> = {
    "file:file-a": fileAnchor(
      "file-a",
      input.fileAnchorPath ?? `${input.anchorPath}/a.md`,
    ),
  };
  return {
    meta: { schemaVersion: 2, lifecycleEpoch: 1, commitSeq: 1, committedAt: 1 },
    scope,
    remoteIndex: buildRemoteIndexV2(
      toRemoteScanFactsV1(items),
      scope.filesRootId,
      null,
      1,
    ).index,
    anchors: { schemaVersion: 2, byAnchorId: fileAnchors },
    folderAnchors: { schemaVersion: 2, byAnchorId: folderAnchors },
  };
}

function localFile(path: string): LocalFileEntry {
  return { path, hash: hashA, size, mtime: 1, binary: false };
}

function localFolders(...paths: string[]): LocalFolderEntry[] {
  return paths.map((path) => ({ path }));
}

const deriveInput = (
  state: SyncStateEnvelopeV2,
  patches: Partial<Parameters<typeof deriveConvergedFolderAnchorSpellingsV2>[0]> = {},
) => ({
  envelope: state,
  localFiles: [localFile("NOTES/a.md")],
  localFolders: localFolders("NOTES"),
  localFolderScanComplete: true,
  ...patches,
});

describe("folder anchor spelling convergence", () => {
  it("derives the stale root once both sides use the same spelling", () => {
    const derived = deriveConvergedFolderAnchorSpellingsV2(
      deriveInput(envelope({ remoteFolderName: "NOTES", anchorPath: "Notes" })),
    );
    expect(derived).toEqual([{
      anchorId: "folder:folder-notes",
      remoteId: "folder-notes",
      fromPath: "Notes",
      toPath: "NOTES",
    }]);
  });

  it("stays inert while the cloud still uses the anchored spelling", () => {
    expect(deriveConvergedFolderAnchorSpellingsV2(
      deriveInput(envelope({ remoteFolderName: "Notes", anchorPath: "Notes" })),
    )).toEqual([]);
  });

  it("stays inert when local and cloud still disagree on the spelling", () => {
    expect(deriveConvergedFolderAnchorSpellingsV2(
      deriveInput(
        envelope({ remoteFolderName: "NOTES", anchorPath: "Notes" }),
        {
          localFiles: [localFile("notes/a.md")],
          localFolders: localFolders("notes"),
        },
      ),
    )).toEqual([]);
  });

  it("stays inert for a preserved or out-of-scope spelling", () => {
    const state = envelope({ remoteFolderName: "NOTES", anchorPath: "Notes" });
    expect(deriveConvergedFolderAnchorSpellingsV2(
      deriveInput(state, { preserveFolderPath: (path) => path === "NOTES" }),
    )).toEqual([]);
    expect(deriveConvergedFolderAnchorSpellingsV2(
      deriveInput(state, { includeFolderPath: (path) => path !== "NOTES" }),
    )).toEqual([]);
  });

  it("collapses a nested stale anchor into the outer root", () => {
    const state = envelope({
      remoteFolderName: "NOTES",
      anchorPath: "Notes",
      extraFolders: [{
        id: "folder-sub",
        name: "Sub",
        parentId: "folder-notes",
      }],
    });
    const derived = deriveConvergedFolderAnchorSpellingsV2({
      ...deriveInput(state, {
        localFiles: [localFile("NOTES/a.md"), localFile("NOTES/Sub/b.md")],
        localFolders: localFolders("NOTES", "NOTES/Sub"),
      }),
    });
    expect(derived.map((entry) => entry.fromPath)).toEqual(["Notes"]);
  });

  it("rebinds the whole subtree from the committed index spelling", () => {
    const state = envelope({
      remoteFolderName: "NOTES",
      anchorPath: "Notes",
      extraFolders: [{
        id: "folder-sub",
        name: "Sub",
        parentId: "folder-notes",
      }],
    });
    const derived = deriveConvergedFolderAnchorSpellingsV2({
      ...deriveInput(state, {
        localFiles: [localFile("NOTES/a.md"), localFile("NOTES/Sub/b.md")],
        localFolders: localFolders("NOTES", "NOTES/Sub"),
      }),
    });
    const result = applyConvergedFolderAnchorSpellingV2(
      state as SyncStateEnvelopeV2,
      derived[0],
      20,
    );
    expect(result.status).toBe("accepted");
    if (result.status !== "accepted") return;
    expect(result.convergedFolderAnchors).toBe(2);
    expect(result.convergedFileAnchors).toBe(1);
    expect(Object.values(
      result.envelope.folderAnchors!.byAnchorId,
    ).map((anchor) => anchor.lastPath).sort()).toEqual(["NOTES", "NOTES/Sub"]);
    expect(result.envelope.anchors.byAnchorId["file:file-a"]).toMatchObject({
      lastPath: "NOTES/a.md",
      confirmedBy: "folder-spelling-convergence",
    });
    expect(result.envelope.meta.commitSeq).toBe(state.meta.commitSeq + 1);
  });

  it("rejects when a descendant does not project to the reviewed spelling", () => {
    const state = envelope({
      remoteFolderName: "NOTES",
      anchorPath: "Notes",
      extraFolders: [{
        id: "folder-sub",
        name: "Sub",
        parentId: "folder-notes",
      }],
    });
    // The remote child identity lives under another parent path: translating
    // the subtree would claim a node the index does not put there.
    state.remoteIndex.itemsById["folder-sub"]!.parentId = scope.filesRootId;
    state.remoteIndex.itemsById["folder-sub"]!.name = "Elsewhere";
    const result = applyConvergedFolderAnchorSpellingV2(
      state as SyncStateEnvelopeV2,
      {
        anchorId: "folder:folder-notes",
        remoteId: "folder-notes",
        fromPath: "Notes",
        toPath: "NOTES",
      },
      20,
    );
    expect(result).toEqual({ status: "rejected", reason: "projection-changed" });
  });

  it("rejects a stale review whose remote root already changed", () => {
    const state = envelope({ remoteFolderName: "NOTES", anchorPath: "Notes" });
    const result = applyConvergedFolderAnchorSpellingV2(
      state,
      {
        anchorId: "folder:folder-notes",
        remoteId: "folder-notes",
        fromPath: "Notes",
        toPath: "OldSpelling",
      },
      20,
    );
    expect(result).toEqual({ status: "rejected", reason: "source-changed" });
  });

  it("clears the folder conflict and the phantom file move after the rebind", () => {
    const state = envelope({ remoteFolderName: "NOTES", anchorPath: "Notes" });
    const derived = deriveConvergedFolderAnchorSpellingsV2({
      ...deriveInput(state),
    });
    const applied = applyConvergedFolderAnchorSpellingV2(
      state,
      derived[0],
      20,
    );
    if (applied.status !== "accepted") throw new Error("expected acceptance");
    const folderPlan = planFolderStateV2({
      envelope: applied.envelope,
      localFiles: [localFile("NOTES/a.md")],
      localFolders: localFolders("NOTES"),
      localFolderScanComplete: true,
    });
    expect(folderPlan.items).toEqual([]);
    expect(planIdentityRenamesV2(
      applied.envelope,
      [localFile("NOTES/a.md")],
    )).toEqual([]);
  });

  it("never mints a file move whose parent is only a spelling alias", () => {
    const state = envelope({ remoteFolderName: "NOTES", anchorPath: "Notes" });
    // Local already followed the folder rename across the parent spelling; the
    // folded local lookup used to read that as "local stayed at the anchor" and
    // planned a self move that could never receipt.
    expect(planIdentityRenamesV2(state, [localFile("NOTES/a.md")])).toEqual([]);
    // Local untouched, cloud folder renamed: the folder layer owns the
    // divergence, so the file layer withholds its move too.
    expect(planIdentityRenamesV2(state, [localFile("Notes/a.md")])).toEqual([]);
  });
});

describe("folder spelling convergence round", () => {
  it("converges a case-only rename once both sides use the same spelling", async () => {
    const harness = makeHarness();
    await harness.state.load();
    await harness.executor.run("manual", {}, false, undefined, {
      activateV2State: true,
    });
    harness.localFolderPaths.delete("Notes");
    harness.localFolderPaths.add("NOTES");
    harness.localEntryState[0].path = "NOTES/a.md";
    harness.remoteItemState.find((item) => item.id === "folder-notes")!.name =
      "NOTES";

    const round = await harness.executor.run("manual");

    expect(round).toMatchObject({
      success: true,
      uploaded: 0,
      downloaded: 0,
      filesMoved: 0,
      deleted: 0,
      conflicts: 0,
      deferred: 0,
      errors: 0,
    });
    expect(harness.state.pendingIssues).toEqual([]);
    expect(harness.state.mutationLedger).toEqual([]);
    expect(Object.values(
      harness.state.getCommittedV2Envelope()!.folderAnchors!.byAnchorId,
    ).map((anchor) => anchor.lastPath)).toEqual(["NOTES"]);
    expect(Object.values(
      harness.state.getCommittedV2Envelope()!.anchors.byAnchorId,
    ).map((anchor) => anchor.lastPath)).toEqual(["NOTES/a.md"]);
    const stable = await harness.executor.run("manual");
    expect(stable).toMatchObject({ success: true, deferred: 0, errors: 0 });
  }, 120_000);

  it("retires a legacy intent-only parent-spelling move zero-write", async () => {
    const harness = makeHarness();
    await harness.state.load();
    await harness.executor.run("manual", {}, false, undefined, {
      activateV2State: true,
    });
    harness.localFolderPaths.delete("Notes");
    harness.localFolderPaths.add("NOTES");
    harness.localEntryState[0].path = "NOTES/a.md";
    harness.remoteItemState.find((item) => item.id === "folder-notes")!.name =
      "NOTES";
    // A parent rename may advance the child's version token; the move effect
    // is path-level, so the settle decision must not depend on the old eTag.
    harness.remoteItemState.find((item) => item.id === "file-a")!.eTag =
      "etag-a-after-parent-rename";
    // OneDrive path addressing ignores case: the source spelling still
    // resolves to the same live item as the target.
    const original = harness.client.getRemoteItemMetadata;
    harness.client.getRemoteItemMetadata = vi.fn(
      async (vaultName: string, path: string) =>
        await original(vaultName, path)
        ?? findRemoteItemByPath(harness.remoteItemState, "NOTES/a.md"),
    ) as never;
    await harness.state.beginMutationIntent({
      version: 1,
      operationId: "legacy-parent-spelling-move",
      planRevision: 1,
      scope,
      action: "moveLocal",
      path: "NOTES/a.md",
      sourcePath: "Notes/a.md",
      expectedLocal: { exists: true, hash: hashA, size },
      expectedRemote: {
        exists: true,
        driveId: "file-a",
        eTag: "etag-a",
        size,
        sha256Hash: hashA,
      },
      createdAt: 1,
    });

    const round = await harness.executor.run("manual");

    expect(round).toMatchObject({ success: true, deferred: 0, errors: 0 });
    expect(harness.state.mutationLedger).toEqual([]);
    expect(harness.state.pendingIssues).toEqual([]);
    expect(Object.values(
      harness.state.getCommittedV2Envelope()!.folderAnchors!.byAnchorId,
    ).map((anchor) => anchor.lastPath)).toEqual(["NOTES"]);
  }, 120_000);

  it("settles a legacy receipted parent-spelling move through its checkpoint", async () => {
    const harness = makeHarness();
    await harness.state.load();
    await harness.executor.run("manual", {}, false, undefined, {
      activateV2State: true,
    });
    harness.localFolderPaths.delete("Notes");
    harness.localFolderPaths.add("NOTES");
    harness.localEntryState[0].path = "NOTES/a.md";
    harness.remoteItemState.find((item) => item.id === "folder-notes")!.name =
      "NOTES";
    await harness.state.beginMutationIntent({
      version: 1,
      operationId: "receipted-parent-spelling-move",
      planRevision: 1,
      scope,
      action: "moveLocal",
      path: "NOTES/a.md",
      sourcePath: "Notes/a.md",
      expectedLocal: { exists: true, hash: hashA, size },
      expectedRemote: {
        exists: true,
        driveId: "file-a",
        eTag: "etag-a",
        size,
        sha256Hash: hashA,
      },
      createdAt: 1,
    });
    // A case-insensitive host may have executed the move and written a
    // receipt whose target parent was rejected by the then-stale index. The
    // receipt's target parent now matches the committed index; the existing
    // receipt validation owns the commit.
    await harness.state.recordMutationReceipt({
      version: 1,
      operationId: "receipted-parent-spelling-move",
      completedAt: 2,
      checkpoint: {
        baseUpserts: [{
          path: "NOTES/a.md",
          hash: hashA,
          size,
          eTag: "etag-a",
        }],
        baseRemovals: ["Notes/a.md"],
        remoteUpserts: [{
          path: "NOTES/a.md",
          driveId: "file-a",
          parentId: "folder-notes",
          size,
          mtime: 1,
          eTag: "etag-a",
          cTag: "ctag-a",
          sha256Hash: hashA,
        }],
        remoteDeletes: ["Notes/a.md"],
        pendingConflictRemovals: [],
        pendingDeleteRemovals: [],
      },
    });

    const round = await harness.executor.run("manual");

    expect(round).toMatchObject({
      success: true,
      uploaded: 0,
      downloaded: 0,
      deferred: 0,
      errors: 0,
    });
    expect(harness.state.mutationLedger).toEqual([]);
    expect(harness.state.pendingIssues).toEqual([]);
    expect(Object.values(
      harness.state.getCommittedV2Envelope()!.folderAnchors!.byAnchorId,
    ).map((anchor) => anchor.lastPath)).toEqual(["NOTES"]);
  }, 120_000);

  it("keeps a legacy record blocked while its planned result is not present", async () => {
    const harness = makeHarness();
    await harness.state.load();
    await harness.executor.run("manual", {}, false, undefined, {
      activateV2State: true,
    });
    // Local followed a local rename; the cloud still sits at the anchored
    // spelling, so the planned target does not exist remotely.
    harness.localFolderPaths.delete("Notes");
    harness.localFolderPaths.add("NOTES");
    harness.localEntryState[0].path = "NOTES/a.md";
    await harness.state.beginMutationIntent({
      version: 1,
      operationId: "legacy-parent-spelling-move",
      planRevision: 1,
      scope,
      action: "moveLocal",
      path: "NOTES/a.md",
      sourcePath: "Notes/a.md",
      expectedLocal: { exists: true, hash: hashA, size },
      expectedRemote: {
        exists: true,
        driveId: "file-a",
        eTag: "etag-a",
        size,
        sha256Hash: hashA,
      },
      createdAt: 1,
    });

    const round = await harness.executor.run("manual");

    // The planned target does not exist remotely, so the record stays.
    expect(round.mutationRecovery).toMatchObject({
      state: "blocked",
      remaining: 1,
      isolated: true,
    });
    expect(harness.state.mutationLedger).toHaveLength(1);
  }, 120_000);
});

describe("same-destination folder anchor convergence (non-case)", () => {
  const sameDestinationInput = (
    state: SyncStateEnvelopeV2,
    patches: Partial<Parameters<typeof deriveSameDestinationFolderAnchorRebindsV2>[0]> = {},
  ) => ({
    envelope: state,
    localFiles: [localFile("Docs/a.md")],
    localFolders: localFolders("Docs"),
    localFolderScanComplete: true,
    ...patches,
  });

  it("derives the stale root when both sides already use the same new path", () => {
    const state = envelope({ remoteFolderName: "Docs", anchorPath: "doc" });
    const derived = deriveSameDestinationFolderAnchorRebindsV2(
      sameDestinationInput(state),
    );

    expect(derived).toEqual([{
      anchorId: "folder:folder-notes",
      remoteId: "folder-notes",
      fromPath: "doc",
      toPath: "Docs",
    }]);

    const applied = applyConvergedFolderAnchorSpellingV2(state, derived[0], 2);
    expect(applied.status).toBe("accepted");
    if (applied.status !== "accepted") return;
    expect(Object.values(
      applied.envelope.folderAnchors!.byAnchorId,
    ).map((anchor) => anchor.lastPath)).toEqual(["Docs"]);
    expect(Object.values(
      applied.envelope.anchors.byAnchorId,
    ).map((anchor) => anchor.lastPath)).toEqual(["Docs/a.md"]);
  });

  it("stays inert when the local destination content changed", () => {
    const state = envelope({ remoteFolderName: "Docs", anchorPath: "doc" });
    const changed = {
      ...localFile("Docs/a.md"),
      hash: "b".repeat(64),
    };

    expect(deriveSameDestinationFolderAnchorRebindsV2(
      sameDestinationInput(state, { localFiles: [changed] }),
    )).toEqual([]);
  });

  it("stays inert when the anchored descendant is missing locally", () => {
    const state = envelope({ remoteFolderName: "Docs", anchorPath: "doc" });

    expect(deriveSameDestinationFolderAnchorRebindsV2(
      sameDestinationInput(state, { localFiles: [] }),
    )).toEqual([]);
  });

  it("stays inert when the parent identity changed (real move, not rename)", () => {
    const state = envelope({ remoteFolderName: "Docs", anchorPath: "doc" });
    const anchor = state.folderAnchors!.byAnchorId["folder:folder-notes"];
    state.folderAnchors!.byAnchorId["folder:folder-notes"] = {
      ...anchor,
      parentRemoteId: "other-parent",
    };

    expect(deriveSameDestinationFolderAnchorRebindsV2(
      sameDestinationInput(state),
    )).toEqual([]);
  });

  it("stays inert when the target path is occupied by another anchor", () => {
    const state = envelope({ remoteFolderName: "Docs", anchorPath: "doc" });
    state.folderAnchors!.byAnchorId["folder:other"] = folderAnchor(
      "other",
      "Docs",
    );

    expect(deriveSameDestinationFolderAnchorRebindsV2(
      sameDestinationInput(state),
    )).toEqual([]);
  });

  it("stays inert when the anchored remote identity is gone", () => {
    const state = envelope({ remoteFolderName: "Docs", anchorPath: "doc" });
    const anchor = state.folderAnchors!.byAnchorId["folder:folder-notes"];
    state.folderAnchors!.byAnchorId["folder:folder-notes"] = {
      ...anchor,
      remoteId: "folder-old",
    };

    expect(deriveSameDestinationFolderAnchorRebindsV2(
      sameDestinationInput(state),
    )).toEqual([]);
  });
});

describe("same-destination folder rename round (OneDrive)", () => {
  it("both sides rename to the same non-case path and stay zero", async () => {
    const harness = makeHarness();
    await harness.state.load();
    await harness.executor.run("manual", {}, false, undefined, {
      activateV2State: true,
    });
    harness.localFolderPaths.delete("Notes");
    harness.localFolderPaths.add("Archive");
    harness.localEntryState[0].path = "Archive/a.md";
    harness.remoteItemState.find((item) => item.id === "folder-notes")!.name =
      "Archive";

    const round = await harness.executor.run("manual");

    expect(round).toMatchObject({
      success: true,
      uploaded: 0,
      downloaded: 0,
      foldersMoved: 0,
      deferred: 0,
      conflicts: 0,
      errors: 0,
    });
    expect(harness.state.pendingIssues).toEqual([]);
    expect(harness.state.mutationLedger).toEqual([]);
    expect(Object.values(
      harness.state.getCommittedV2Envelope()!.folderAnchors!.byAnchorId,
    ).map((anchor) => anchor.lastPath)).toEqual(["Archive"]);
    expect(Object.values(
      harness.state.getCommittedV2Envelope()!.anchors.byAnchorId,
    ).map((anchor) => anchor.lastPath)).toEqual(["Archive/a.md"]);

    const stable = await harness.executor.run("manual");
    expect(stable).toMatchObject({
      success: true,
      uploaded: 0,
      downloaded: 0,
      foldersMoved: 0,
      deferred: 0,
      conflicts: 0,
      errors: 0,
    });
    expect(harness.state.pendingIssues).toEqual([]);
  }, 120_000);
});

const OLD_PARENT = "02 书籍影音";
const OLD_CHILD = `${OLD_PARENT}/001 书籍`;
const NEW_PARENT = "02 书籍影音-改名";
const NEW_CHILD = `${NEW_PARENT}/001 书籍`;

function movedParentEnvelope(fileAnchorAtTarget = false): SyncStateEnvelopeV2 {
  const state = envelope({
    remoteFolderName: "001 书籍",
    anchorPath: OLD_CHILD,
  });
  const items = state.remoteIndex.itemsById;
  items["folder-new-parent"] = {
    id: "folder-new-parent",
    parentId: scope.filesRootId,
    name: NEW_PARENT,
    kind: "folder",
    eTag: "etag-folder-new-parent",
    cTag: "ctag-folder-new-parent",
  };
  items["folder-notes"] = {
    ...items["folder-notes"]!,
    parentId: "folder-new-parent",
    eTag: "etag-folder-new",
    cTag: "ctag-folder-new",
  };
  state.folderAnchors!.byAnchorId["folder:folder-notes"] = {
    ...state.folderAnchors!.byAnchorId["folder:folder-notes"]!,
    parentRemoteId: "folder-old-parent",
  };
  state.folderAnchors!.byAnchorId["folder:folder-old-parent"] = folderAnchor(
    "folder-old-parent",
    OLD_PARENT,
  );
  if (fileAnchorAtTarget) {
    state.anchors.byAnchorId["file:file-a"] = {
      ...state.anchors.byAnchorId["file:file-a"]!,
      lastPath: `${NEW_CHILD}/a.md`,
    };
  }
  return state;
}

function movedParentInput(
  state: SyncStateEnvelopeV2,
  patches: Partial<Parameters<typeof deriveMovedFolderAnchorRebindsV2>[0]> = {},
) {
  return {
    envelope: state,
    localFiles: [localFile(`${NEW_CHILD}/a.md`)],
    localFolders: localFolders(NEW_PARENT, NEW_CHILD),
    localFolderScanComplete: true,
    ...patches,
  };
}

describe("moved-parent folder anchor convergence", () => {
  it("derives a live child folder identity under its replacement parent", () => {
    expect(deriveMovedFolderAnchorRebindsV2(
      movedParentInput(movedParentEnvelope()),
    )).toEqual([{
      anchorId: "folder:folder-notes",
      remoteId: "folder-notes",
      fromPath: OLD_CHILD,
      toPath: NEW_CHILD,
    }]);
  });

  it("derives when descendant file anchors already moved to the destination", () => {
    const state = movedParentEnvelope(true);
    expect(deriveMovedFolderAnchorRebindsV2(movedParentInput(state))).toEqual([{
      anchorId: "folder:folder-notes",
      remoteId: "folder-notes",
      fromPath: OLD_CHILD,
      toPath: NEW_CHILD,
    }]);
    const result = applyConvergedFolderAnchorSpellingV2(
      state,
      {
        anchorId: "folder:folder-notes",
        remoteId: "folder-notes",
        fromPath: OLD_CHILD,
        toPath: NEW_CHILD,
      },
      2,
    );
    expect(result.status).toBe("accepted");
    if (result.status !== "accepted") return;
    expect(result.convergedFolderAnchors).toBe(1);
    expect(result.envelope.anchors.byAnchorId["file:file-a"]).toMatchObject({
      lastPath: `${NEW_CHILD}/a.md`,
      confirmedBy: "equal-read",
    });
  });

  it("applies the parent and descendant projection in one state-only rebind", () => {
    const state = movedParentEnvelope();
    const result = applyConvergedFolderAnchorSpellingV2(
      state,
      {
        anchorId: "folder:folder-notes",
        remoteId: "folder-notes",
        fromPath: OLD_CHILD,
        toPath: NEW_CHILD,
      },
      20,
    );
    expect(result.status).toBe("accepted");
    if (result.status !== "accepted") return;
    expect(result.convergedFolderAnchors).toBe(1);
    expect(result.convergedFileAnchors).toBe(1);
    expect(
      result.envelope.folderAnchors!.byAnchorId["folder:folder-notes"],
    ).toMatchObject({
      lastPath: NEW_CHILD,
      parentRemoteId: "folder-new-parent",
      confirmedGeneration: state.meta.commitSeq + 1,
    });
    expect(result.envelope.anchors.byAnchorId["file:file-a"]).toMatchObject({
      lastPath: `${NEW_CHILD}/a.md`,
      confirmedBy: "folder-spelling-convergence",
    });
    // The dead old parent anchor is left for the existing dead-folder pass.
    expect(
      result.envelope.folderAnchors!.byAnchorId["folder:folder-old-parent"],
    ).toBeDefined();
  });

  it("stays inert while the old parent identity is still live remotely", () => {
    const state = movedParentEnvelope();
    state.remoteIndex.itemsById["folder-old-parent"] = {
      id: "folder-old-parent",
      parentId: scope.filesRootId,
      name: OLD_PARENT,
      kind: "folder",
    };
    expect(deriveMovedFolderAnchorRebindsV2(movedParentInput(state))).toEqual([]);
  });

  it("stays inert while the old parent path exists locally or remotely", () => {
    const local = movedParentEnvelope();
    expect(deriveMovedFolderAnchorRebindsV2(movedParentInput(local, {
      localFolders: localFolders(OLD_PARENT, NEW_PARENT, NEW_CHILD),
    }))).toEqual([]);

    const remote = movedParentEnvelope();
    remote.remoteIndex.itemsById["replacement-old"] = {
      id: "replacement-old",
      parentId: scope.filesRootId,
      name: OLD_PARENT,
      kind: "folder",
    };
    expect(deriveMovedFolderAnchorRebindsV2(
      movedParentInput(remote),
    )).toEqual([]);
  });

  it("stays inert while an old-path descendant survives on either side", () => {
    const local = movedParentEnvelope();
    expect(deriveMovedFolderAnchorRebindsV2(movedParentInput(local, {
      localFiles: [
        localFile(`${NEW_CHILD}/a.md`),
        localFile(`${OLD_CHILD}/a.md`),
      ],
    }))).toEqual([]);

    const remote = movedParentEnvelope();
    remote.remoteIndex.itemsById["replacement-old"] = {
      id: "replacement-old",
      parentId: scope.filesRootId,
      name: OLD_PARENT,
      kind: "folder",
    };
    remote.remoteIndex.itemsById["replacement-old-child"] = {
      id: "replacement-old-child",
      parentId: "replacement-old",
      name: "001 书籍",
      kind: "folder",
    };
    expect(deriveMovedFolderAnchorRebindsV2(
      movedParentInput(remote),
    )).toEqual([]);
  });

  it("stays inert on missing or extra local destination entries", () => {
    const missing = movedParentEnvelope();
    expect(deriveMovedFolderAnchorRebindsV2(movedParentInput(missing, {
      localFiles: [],
    }))).toEqual([]);
    expect(deriveMovedFolderAnchorRebindsV2(movedParentInput(missing, {
      localFolders: localFolders(NEW_PARENT),
    }))).toEqual([]);
    const extra = movedParentEnvelope();
    expect(deriveMovedFolderAnchorRebindsV2(movedParentInput(extra, {
      localFiles: [
        localFile(`${NEW_CHILD}/a.md`),
        localFile(`${NEW_CHILD}/extra.md`),
      ],
    }))).toEqual([]);
    expect(deriveMovedFolderAnchorRebindsV2(movedParentInput(extra, {
      localFolders: [
        ...localFolders(NEW_PARENT, NEW_CHILD),
        { path: `${NEW_CHILD}/extra` },
      ],
    }))).toEqual([]);
  });

  it("stays inert when local bytes or remote projections differ", () => {
    const changed = movedParentEnvelope();
    expect(deriveMovedFolderAnchorRebindsV2(movedParentInput(changed, {
      localFiles: [{
        ...localFile(`${NEW_CHILD}/a.md`),
        hash: "b".repeat(64),
      }],
    }))).toEqual([]);

    const remoteMoved = movedParentEnvelope();
    remoteMoved.remoteIndex.itemsById["file-a"] = {
      ...remoteMoved.remoteIndex.itemsById["file-a"]!,
      name: "moved.md",
    };
    expect(deriveMovedFolderAnchorRebindsV2(
      movedParentInput(remoteMoved),
    )).toEqual([]);
  });

  it("stays inert when the target or new parent is occupied or unanchored", () => {
    const targetOccupied = movedParentEnvelope();
    targetOccupied.folderAnchors!.byAnchorId["folder:other"] = folderAnchor(
      "folder-other",
      NEW_CHILD,
    );
    expect(deriveMovedFolderAnchorRebindsV2(
      movedParentInput(targetOccupied),
    )).toEqual([]);

    const parentMissing = movedParentEnvelope();
    expect(deriveMovedFolderAnchorRebindsV2(movedParentInput(parentMissing, {
      localFolders: localFolders(NEW_CHILD),
    }))).toEqual([]);

    const parentAnchorConflict = movedParentEnvelope();
    parentAnchorConflict.folderAnchors!.byAnchorId["folder:folder-new-parent"] =
      folderAnchor("folder-new-parent", "Elsewhere");
    expect(deriveMovedFolderAnchorRebindsV2(
      movedParentInput(parentAnchorConflict),
    )).toEqual([]);
  });

  it("stays inert for incomplete scans, incomplete index, or out-of-scope paths", () => {
    expect(deriveMovedFolderAnchorRebindsV2(movedParentInput(
      movedParentEnvelope(),
      { localFolderScanComplete: false },
    ))).toEqual([]);
    const incomplete = movedParentEnvelope();
    incomplete.remoteIndex.complete = false;
    expect(deriveMovedFolderAnchorRebindsV2(movedParentInput(incomplete))).toEqual([]);
    expect(deriveMovedFolderAnchorRebindsV2(movedParentInput(
      movedParentEnvelope(),
      { preserveFolderPath: (path) => path === NEW_CHILD },
    ))).toEqual([]);
    expect(deriveMovedFolderAnchorRebindsV2(movedParentInput(
      movedParentEnvelope(),
      { includeFolderPath: (path) => path !== OLD_PARENT },
    ))).toEqual([]);
  });
});

function remoteFolderItem(id: string, name: string, parentId: string): DriveItem {
  return {
    id,
    name,
    folder: {},
    parentReference: { id: parentId },
    eTag: `etag-${id}`,
    cTag: `ctag-${id}`,
  };
}

function remoteFileItem(
  id: string,
  name: string,
  parentId: string,
): DriveItem {
  return {
    id,
    name,
    size,
    file: { hashes: { sha256Hash: hashA } },
    parentReference: { id: parentId },
    lastModifiedDateTime: "2026-12-01T00:00:00.000Z",
    eTag: `etag-${id}`,
    cTag: `ctag-${id}`,
  };
}

async function setupMovedParentHarness(options?: {
  fileAnchorAtTarget?: boolean;
}) {
  const harness = makeHarness({
    base: [{
      path: `${OLD_CHILD}/a.md`,
      hash: hashA,
      size,
      eTag: "etag-old-a",
    }],
    local: [{
      path: `${OLD_CHILD}/a.md`,
      hash: hashA,
      size,
      mtime: 1,
      binary: false,
    }],
    localFolders: [{ path: OLD_PARENT }, { path: OLD_CHILD }],
    remoteItems: [
      remoteFolderItem("folder-old-parent", OLD_PARENT, scope.filesRootId),
      remoteFolderItem("folder-books", "001 书籍", "folder-old-parent"),
      remoteFileItem("file-a", "a.md", "folder-books"),
    ],
    initialFiles: { [`${OLD_CHILD}/a.md`]: "0123456789" },
    remoteFileContents: { [`${OLD_CHILD}/a.md`]: "0123456789" },
  });
  await harness.state.load();
  expect((await harness.executor.run("manual", {}, false, undefined, {
    activateV2State: true,
  })).success).toBe(true);

  harness.files.delete(`${OLD_CHILD}/a.md`);
  harness.localEntryState.splice(0, harness.localEntryState.length);
  harness.localFolderPaths.clear();
  harness.localFolderPaths.add(NEW_PARENT);
  harness.localFolderPaths.add(NEW_CHILD);
  harness.localEntryState.push({
    path: `${NEW_CHILD}/a.md`,
    hash: hashA,
    size,
    mtime: 1,
    binary: false,
  });
  harness.files.set(`${NEW_CHILD}/a.md`, "0123456789");
  harness.remoteItemState.length = 0;
  harness.remoteItemState.push(
    remoteFolderItem("folder-new-parent", NEW_PARENT, scope.filesRootId),
    remoteFolderItem("folder-books", "001 书籍", "folder-new-parent"),
    remoteFileItem("file-a", "a.md", "folder-books"),
  );
  await harness.state.setRemoteState(
    [{
      path: `${NEW_CHILD}/a.md`,
      driveId: "file-a",
      parentId: "folder-books",
      size,
      mtime: 1,
      eTag: "etag-new-a",
      cTag: "ctag-new-a",
      sha256Hash: hashA,
    }],
    "https://graph.example/delta-current",
    harness.state.getCommittedV2Envelope()!.scope,
    [
      {
        path: NEW_PARENT,
        driveId: "folder-new-parent",
        parentId: scope.filesRootId,
        name: NEW_PARENT,
        eTag: "etag-folder-new-parent",
        cTag: "ctag-folder-new-parent",
      },
      {
        path: NEW_CHILD,
        driveId: "folder-books",
        parentId: "folder-new-parent",
        name: "001 书籍",
        eTag: "etag-folder-books",
        cTag: "ctag-folder-books",
      },
    ],
  );
  if (options?.fileAnchorAtTarget) {
    await (harness.state as unknown as {
      commitV2State: (
        fn: (current: SyncStateEnvelopeV2) => SyncStateEnvelopeV2,
      ) => Promise<void>;
    }).commitV2State((current) => {
      for (const anchor of Object.values(current.anchors.byAnchorId)) {
        if (anchor.remoteId === "file-a") anchor.lastPath = `${NEW_CHILD}/a.md`;
      }
      return current;
    });
  }
  return harness;
}

describe("moved-parent folder anchor convergence round (OneDrive)", () => {
  it.each([false, true])(
    "clears the report's two deferrals with zero actions (fileAnchorAtTarget=%s)",
    async (fileAnchorAtTarget) => {
      const harness = await setupMovedParentHarness({ fileAnchorAtTarget });
      const rows: string[] = [];
      const round = await harness.executor.run("manual", {
        onFileComplete: (path, action, _size, reason) => {
          rows.push(`${path}|${String(action)}|${reason ?? ""}`);
        },
      });

      expect(round).toMatchObject({
        success: true,
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
        foldersCreated: 0,
        foldersMoved: 0,
        foldersDeleted: 0,
        filesMoved: 0,
        deferred: 0,
        conflicts: 0,
        errors: 0,
      });
      expect(rows).toEqual([]);
      expect(harness.state.pendingIssues).toEqual([]);
      expect(harness.state.mutationLedger).toEqual([]);
      expect(harness.state.getCommittedV2Envelope()!.folderAnchors!.byAnchorId)
        .not.toHaveProperty("folder:folder-old-parent");
      expect(
        harness.state.getCommittedV2Envelope()!
          .folderAnchors!.byAnchorId["folder:folder-books"],
      ).toMatchObject({
        lastPath: NEW_CHILD,
        parentRemoteId: "folder-new-parent",
      });
      expect(
        harness.state.getCommittedV2Envelope()!
          .folderAnchors!.byAnchorId["folder:folder-new-parent"],
      ).toMatchObject({
        lastPath: NEW_PARENT,
        parentRemoteId: scope.filesRootId,
      });
      expect(Object.values(
        harness.state.getCommittedV2Envelope()!.anchors.byAnchorId,
      ).find((anchor) => anchor.remoteId === "file-a")).toMatchObject({
        lastPath: `${NEW_CHILD}/a.md`,
      });
      expect(harness.localFolderPaths.has(NEW_PARENT)).toBe(true);
      expect(harness.localFolderPaths.has(NEW_CHILD)).toBe(true);
      expect(harness.localFolderPaths.has(OLD_PARENT)).toBe(false);
      expect(harness.localFolderPaths.has(OLD_CHILD)).toBe(false);
      expect(harness.files.get(`${NEW_CHILD}/a.md`)).toBe("0123456789");
      expect(harness.remoteItemState.map((item) => item.id).sort())
        .toEqual(["file-a", "folder-books", "folder-new-parent"]);

      const stable = await harness.executor.run("manual");
      expect(stable).toMatchObject({
        success: true,
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
        foldersDeleted: 0,
        deferred: 0,
        conflicts: 0,
        errors: 0,
      });
    },
    120_000,
  );

  it("stays inert for path-identity providers", async () => {
    const harness = await setupMovedParentHarness();
    const client = harness.client as unknown as {
      profile: Record<string, unknown>;
    };
    client.profile = { ...client.profile, identity: "path" };

    const round = await harness.executor.run("manual");

    expect(round.uploaded).toBe(0);
    expect(round.downloaded).toBe(0);
    expect(round.deleted).toBe(0);
    expect(round.deferred).toBeGreaterThan(0);
    expect(
      harness.state.getCommittedV2Envelope()!
        .folderAnchors!.byAnchorId["folder:folder-books"]!.lastPath,
    ).toBe(OLD_CHILD);
    expect(
      harness.state.getCommittedV2Envelope()!
        .folderAnchors!.byAnchorId["folder:folder-old-parent"],
    ).toBeDefined();
    expect(harness.files.get(`${NEW_CHILD}/a.md`)).toBe("0123456789");
    expect(harness.remoteItemState.map((item) => item.id).sort())
      .toEqual(["file-a", "folder-books", "folder-new-parent"]);
  }, 120_000);

  it("keeps the fix inert when the local folder scan is incomplete", async () => {
    const harness = await setupMovedParentHarness();
    const scanAll = harness.scanner.scanAll as ReturnType<typeof vi.fn>;
    const original = scanAll.getMockImplementation()!;
    scanAll.mockImplementation(async () => ({
      ...(await original()),
      folderScanComplete: false,
    }));

    const round = await harness.executor.run("manual");

    expect(round.uploaded).toBe(0);
    expect(round.downloaded).toBe(0);
    expect(round.deleted).toBe(0);
    expect(
      harness.state.getCommittedV2Envelope()!
        .folderAnchors!.byAnchorId["folder:folder-books"]!.lastPath,
    ).toBe(OLD_CHILD);
    expect(harness.files.get(`${NEW_CHILD}/a.md`)).toBe("0123456789");
    expect(harness.remoteItemState.map((item) => item.id).sort())
      .toEqual(["file-a", "folder-books", "folder-new-parent"]);
  }, 120_000);
});

async function setupTwoMovedParentHarness() {
  const oldParentA = "初稿";
  const oldChildA = `${oldParentA}/202612`;
  const oldParentB = "扩展稿";
  const oldChildB = `${oldParentB}/202612`;
  const newParent = "202612";
  const newChildA = `${newParent}/初稿`;
  const newChildB = `${newParent}/扩展稿`;
  const hashB = "b".repeat(64);
  const harness = makeHarness({
    base: [
      { path: `${oldChildA}/a.md`, hash: hashA, size, eTag: "etag-old-a" },
      { path: `${oldChildB}/b.md`, hash: hashB, size, eTag: "etag-old-b" },
    ],
    local: [
      { path: `${oldChildA}/a.md`, hash: hashA, size, mtime: 1, binary: false },
      { path: `${oldChildB}/b.md`, hash: hashB, size, mtime: 1, binary: false },
    ],
    localFolders: [
      { path: oldParentA },
      { path: oldChildA },
      { path: oldParentB },
      { path: oldChildB },
    ],
    remoteItems: [
      remoteFolderItem("folder-old-parent-a", oldParentA, scope.filesRootId),
      remoteFolderItem("folder-child-a", "202612", "folder-old-parent-a"),
      remoteFileItem("file-a", "a.md", "folder-child-a"),
      remoteFolderItem("folder-old-parent-b", oldParentB, scope.filesRootId),
      remoteFolderItem("folder-child-b", "202612", "folder-old-parent-b"),
      {
        ...remoteFileItem("file-b", "b.md", "folder-child-b"),
        file: { hashes: { sha256Hash: hashB } },
      },
    ],
    initialFiles: {
      [`${oldChildA}/a.md`]: "0123456789",
      [`${oldChildB}/b.md`]: "abcdefghij",
    },
    remoteFileContents: {
      [`${oldChildA}/a.md`]: "0123456789",
      [`${oldChildB}/b.md`]: "abcdefghij",
    },
  });
  await harness.state.load();
  expect((await harness.executor.run("manual", {}, false, undefined, {
    activateV2State: true,
  })).success).toBe(true);

  harness.files.delete(`${oldChildA}/a.md`);
  harness.files.delete(`${oldChildB}/b.md`);
  harness.localEntryState.length = 0;
  harness.localFolderPaths.clear();
  harness.localFolderPaths.add(newParent);
  harness.localFolderPaths.add(newChildA);
  harness.localFolderPaths.add(newChildB);
  harness.localEntryState.push(
    { path: `${newChildA}/a.md`, hash: hashA, size, mtime: 1, binary: false },
    { path: `${newChildB}/b.md`, hash: hashB, size, mtime: 1, binary: false },
  );
  harness.files.set(`${newChildA}/a.md`, "0123456789");
  harness.files.set(`${newChildB}/b.md`, "abcdefghij");
  harness.remoteItemState.length = 0;
  harness.remoteItemState.push(
    remoteFolderItem("folder-new-parent", newParent, scope.filesRootId),
    remoteFolderItem("folder-child-a", "初稿", "folder-new-parent"),
    remoteFileItem("file-a", "a.md", "folder-child-a"),
    remoteFolderItem("folder-child-b", "扩展稿", "folder-new-parent"),
    {
      ...remoteFileItem("file-b", "b.md", "folder-child-b"),
      file: { hashes: { sha256Hash: hashB } },
    },
  );
  await harness.state.setRemoteState(
    [
      {
        path: `${newChildA}/a.md`,
        driveId: "file-a",
        parentId: "folder-child-a",
        size,
        mtime: 1,
        eTag: "etag-new-a",
        cTag: "ctag-new-a",
        sha256Hash: hashA,
      },
      {
        path: `${newChildB}/b.md`,
        driveId: "file-b",
        parentId: "folder-child-b",
        size,
        mtime: 1,
        eTag: "etag-new-b",
        cTag: "ctag-new-b",
        sha256Hash: hashB,
      },
    ],
    "https://graph.example/delta-current",
    harness.state.getCommittedV2Envelope()!.scope,
    [
      {
        path: newParent,
        driveId: "folder-new-parent",
        parentId: scope.filesRootId,
        name: newParent,
        eTag: "etag-folder-new-parent",
        cTag: "ctag-folder-new-parent",
      },
      {
        path: newChildA,
        driveId: "folder-child-a",
        parentId: "folder-new-parent",
        name: "初稿",
        eTag: "etag-folder-child-a",
        cTag: "ctag-folder-child-a",
      },
      {
        path: newChildB,
        driveId: "folder-child-b",
        parentId: "folder-new-parent",
        name: "扩展稿",
        eTag: "etag-folder-child-b",
        cTag: "ctag-folder-child-b",
      },
    ],
  );
  return harness;
}

describe("moved-parent folder anchor convergence round with sibling roots", () => {
  it("rebinds two sibling roots in one commit", async () => {
    const harness = await setupTwoMovedParentHarness();
    const round = await harness.executor.run("manual");
    expect(round).toMatchObject({
      success: true,
      uploaded: 0,
      downloaded: 0,
      deleted: 0,
      foldersMoved: 0,
      foldersDeleted: 0,
      deferred: 0,
      conflicts: 0,
      errors: 0,
    });
    const envelope = harness.state.getCommittedV2Envelope()!;
    expect(envelope.folderAnchors!.byAnchorId["folder:folder-child-a"])
      .toMatchObject({ lastPath: "202612/初稿", parentRemoteId: "folder-new-parent" });
    expect(envelope.folderAnchors!.byAnchorId["folder:folder-child-b"])
      .toMatchObject({ lastPath: "202612/扩展稿", parentRemoteId: "folder-new-parent" });
    expect(envelope.folderAnchors!.byAnchorId["folder:folder-old-parent-a"])
      .toBeUndefined();
    expect(envelope.folderAnchors!.byAnchorId["folder:folder-old-parent-b"])
      .toBeUndefined();
  }, 120_000);
});
