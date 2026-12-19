import "fake-indexeddb/auto";

import { describe, expect, it } from "vitest";
import { StateManager } from "../src/sync/state-manager";
import { SyncExecutor } from "../src/sync/sync-executor";
import { buildCanonicalPlanCandidateV2 } from "../src/sync/canonical-plan-v2";
import {
  emptyCloudOnlyRecordsV1,
  upsertCloudOnlyEntryV1,
} from "../src/sync/cloud-only-records";
import { SyncActionType, type SyncScope } from "../src/sync/types";
import { emptyScanner, makeMockOneDrive } from "./helpers/sync-safety-harness";
import {
  envelope,
  makeHarness,
  paths,
  scope,
} from "./helpers/state-manager-v2-harness";

function renamedEnvelope() {
  const committed = envelope(3);
  const folderNode = committed.remoteIndex.itemsById["folder-notes"];
  const fileNode = committed.remoteIndex.itemsById["file-a"];
  if (folderNode?.kind !== "folder" || fileNode?.kind !== "file") {
    throw new Error("fixture remote nodes missing");
  }
  committed.remoteIndex.itemsById["folder-notes"] = {
    ...folderNode,
    name: "Archive",
  };
  committed.remoteIndex.itemsById["file-a"] = {
    ...fileNode,
    name: "b.md",
  };
  return committed;
}

function releasedFamily() {
  return upsertCloudOnlyEntryV1(emptyCloudOnlyRecordsV1(scope), {
    version: 1,
    remoteId: "file-a",
    path: "Notes/a.md",
    size: 10,
    eTag: "etag-a",
    cTag: "ctag-a",
    sha256Hash: "a".repeat(64),
    recordedAt: 1,
    lastRemoteSeenAt: 1,
    source: "evicted",
  })!;
}

function asPlanCandidate(
  committed: NonNullable<ReturnType<StateManager["getCommittedV2Envelope"]>>,
) {
  return buildCanonicalPlanCandidateV2({
    envelope: committed,
    localFiles: [],
    localFolders: [{ path: "Notes" }],
    localFolderScanComplete: true,
    skippedLarge: [],
    cloudOnlyPaths: ["Notes/a.md"],
    cloudOnlyRemoteIds: ["file-a"],
    configDir: ".obsidian",
    automaticDeleteLocalFiles: false,
  });
}

describe("released file anchor path convergence through StateManager and the planning port", () => {
  it("commits the state-only path alignment before planning and lets the folder move through", async () => {
    const harness = makeHarness({ committed: renamedEnvelope() });
    harness.files.set(paths.cloudOnlyRecordsFile, JSON.stringify(releasedFamily()));
    const state = new StateManager(harness.plugin);
    await state.load();

    expect(state.cloudOnlyRemoteIds).toEqual(["file-a"]);
    const before = state.getCommittedV2Envelope()!;
    expect(before.anchors.byAnchorId["file:file-a"]).toMatchObject({
      lastPath: "Notes/a.md",
      remoteId: "file-a",
    });
    expect(asPlanCandidate(before).items).toContainEqual(expect.objectContaining({
      type: SyncActionType.FolderDeferred,
      path: "Archive",
      reason: "reason.folder.remote-subtree-changed",
    }));

    const executor = new SyncExecutor(
      makeMockOneDrive(),
      emptyScanner(),
      state,
      "testVault",
    );
    const aligned = await (executor as unknown as {
      convergeReleasedFileAnchorPathsBeforePlan(args: {
        syncScope: SyncScope;
        committedV2Envelope: NonNullable<ReturnType<StateManager["getCommittedV2Envelope"]>>;
        prepareV2MigrationCandidate: boolean;
        localEntries: [];
        localFolderScanComplete: boolean;
        includeFilePath: (path: string) => boolean;
        scopeExpansionActive: boolean;
      }): Promise<ReturnType<StateManager["getCommittedV2Envelope"]> | null>;
    }).convergeReleasedFileAnchorPathsBeforePlan({
      syncScope: scope,
      committedV2Envelope: before,
      prepareV2MigrationCandidate: false,
      localEntries: [],
      localFolderScanComplete: true,
      includeFilePath: () => true,
      scopeExpansionActive: false,
    });

    expect(aligned).not.toBeNull();
    expect(aligned!.meta.commitSeq).toBe(before.meta.commitSeq + 1);
    expect(aligned!.anchors.byAnchorId["file:file-a"]).toMatchObject({
      lastPath: "Archive/b.md",
      remoteId: "file-a",
      confirmedBy: "released-file-path-convergence",
    });
    expect(state.getCommittedV2Envelope()).toEqual(aligned);
    expect(state.cloudOnlyPaths).toEqual(["Notes/a.md"]);
    expect(state.cloudOnlyRemoteIds).toEqual(["file-a"]);

    const candidate = asPlanCandidate(aligned!);
    expect(candidate.status).toBe("planned");
    expect(candidate.items).toContainEqual(expect.objectContaining({
      type: SyncActionType.MoveLocalFolder,
      path: "Archive",
      renameFrom: "Notes",
    }));
    expect(candidate.items.some((item) =>
      item.type === SyncActionType.FolderDeferred)).toBe(false);

    const again = await state.convergeReleasedFileAnchorPaths({
      scope,
      localFiles: [],
      includeFilePath: () => true,
    });
    expect(again).toEqual({ status: "none", rebound: 0 });
    await state.close();
  });

  it("reports blocked and writes nothing when another unresolved state prevents the commit", async () => {
    const harness = makeHarness({ committed: renamedEnvelope() });
    harness.files.set(paths.cloudOnlyRecordsFile, JSON.stringify(releasedFamily()));
    const state = new StateManager(harness.plugin);
    await state.load();
    Object.defineProperty(state, "confirmedDescendantEvidenceBlocked", {
      value: async () => true,
    });

    const outcome = await state.convergeReleasedFileAnchorPaths({
      scope,
      localFiles: [],
      includeFilePath: () => true,
    });

    expect(outcome).toEqual({
      status: "blocked",
      rebound: 0,
      reason: "state-not-clean",
    });
    expect(state.getCommittedV2Envelope()!.anchors.byAnchorId["file:file-a"]?.lastPath)
      .toBe("Notes/a.md");
    await state.close();
  });
});
