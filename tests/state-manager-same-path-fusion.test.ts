import { describe, expect, it } from "vitest";
import { StateManager } from "../src/sync/state-manager";
import {
  envelope,
  hashA,
  makeHarness,
  scope,
} from "./helpers/state-manager-v2-harness";

describe("StateManager same-path folder fusion", () => {
  it("commits one state-only lineage replacement through the CAS writer", async () => {
    const committed = envelope();
    // The old folder and its file identity are gone; a live same-path folder
    // and an identical file were created under new ids.
    delete committed.remoteIndex.itemsById["folder-notes"];
    delete committed.remoteIndex.itemsById["file-a"];
    committed.remoteIndex.itemsById["live-folder"] = {
      id: "live-folder",
      parentId: scope.filesRootId,
      name: "Notes",
      kind: "folder",
      eTag: "etag-live-folder",
      cTag: "ctag-live-folder",
    };
    committed.remoteIndex.itemsById["live-a"] = {
      id: "live-a",
      parentId: "live-folder",
      name: "a.md",
      kind: "file",
      size: 10,
      eTag: "etag-live-a",
      cTag: "ctag-live-a",
      contentHash: hashA,
    };
    const harness = makeHarness({ committed });
    const state = new StateManager(harness.plugin);
    await state.load();

    const outcome = await state.convergeSamePathFolderFusions({
      scope,
      localFiles: [{
        path: "Notes/a.md",
        hash: hashA,
        size: 10,
        mtime: 1,
        binary: false,
      }],
      localFolders: [{ path: "Notes" }],
      localFolderScanComplete: true,
      includeFilePath: () => true,
      includeFolderPath: () => true,
    });

    expect(outcome).toMatchObject({ status: "accepted", fused: 1 });
    const next = state.getCommittedV2Envelope()!;
    expect(next.folderAnchors!.byAnchorId["folder:live-folder"])
      .toMatchObject({
        lastPath: "Notes",
        parentRemoteId: scope.filesRootId,
      });
    expect(next.folderAnchors!.byAnchorId["folder:folder-notes"])
      .toBeUndefined();
    expect(next.anchors.byAnchorId["file:live-a"]).toMatchObject({
      remoteId: "live-a",
      lastPath: "Notes/a.md",
      contentHash: hashA,
      size: 10,
    });
    expect(next.anchors.byAnchorId["file:file-a"]).toBeUndefined();
    await state.close();
  });
});
