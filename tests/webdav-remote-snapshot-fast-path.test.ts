import { describe, expect, it } from "vitest";
import type { RemoteIndexV2 } from "../src/sync/remote-index-v2";
import { WEBDAV_REMOTE_MANIFEST_PATH } from "../src/providers/webdav/webdav-remote-manifest";
import {
  buildWebDavRemoteManifest,
  parseWebDavRemoteManifest,
  serializeWebDavRemoteManifest,
  WEBDAV_REMOTE_SNAPSHOT_MAX_AGE_MS,
  webDavRemoteIndexDigest,
} from "../src/sync/webdav-remote-manifest";
import type { SyncProviderV2 } from "../src/sync/sync-provider";
import { createWebDavColdStartHarness } from "./helpers/webdav-cold-start-harness";

type Harness = Awaited<ReturnType<typeof createWebDavColdStartHarness>>;
/**
 * Simulate another EasySync device publishing a new manifest for `index`.
 * The manifest keeps the current control ETags, so only the tree changes.
 */
async function publishUpdatedManifest(
  harness: Harness,
  index: RemoteIndexV2,
): Promise<void> {
  const manifestPath =
    `${harness.fake.rootPath}/${WEBDAV_REMOTE_MANIFEST_PATH}`;
  const previous = parseWebDavRemoteManifest(
    harness.remoteText(manifestPath)!,
  );
  if (!previous) throw new Error("missing previous manifest");
  const cache = await harness.state.getWebDavRemoteSnapshotCache();
  if (!cache) throw new Error("missing remote snapshot cache");
  const manifest = await buildWebDavRemoteManifest({
    previous,
    scope: harness.scope,
    index,
    control: previous.control,
  });
  await harness.provider.writeRemoteSnapshotManifest(
    harness.vaultName,
    serializeWebDavRemoteManifest(manifest),
    { kind: "update", eTag: cache.manifestETag },
  );
}

function committedIndex(harness: Harness): RemoteIndexV2 {
  const index = harness.state.getCommittedRemoteIndex();
  if (!index) throw new Error("missing committed remote index");
  return structuredClone(index);
}

/**
 * WebDAV manifest fast path end-to-end:
 * - a healthy first round publishes the manifest and the local token;
 * - the next zero-change round reads the manifest once, reuses the committed
 *   remote snapshot and the cached control observation, and does not perform
 *   a full user-tree BFS;
 * - an expired token forces the real full scan.
 * - folder-only mutations (create/delete) also republish the manifest.
 */
describe("WebDAV remote snapshot fast path", { timeout: 30_000 }, () => {
  it("reuses the committed snapshot after a healthy first round", async () => {
    const harness = await createWebDavColdStartHarness({ profiles: ["strict"] });
    try {
      expect((await harness.runRound("manual")).message)
        .toBe("result.pausedForReview");
      await harness.confirmRound();
      await harness.executor.settleBackgroundTasks();

      const cache = await harness.state.getWebDavRemoteSnapshotCache();
      expect(cache).not.toBeNull();
      expect(cache?.protocol?.v2).not.toBeNull();
      expect(cache?.protocol?.v3).not.toBeNull();
      expect(
        harness.remoteText(`${harness.fake.rootPath}/${WEBDAV_REMOTE_MANIFEST_PATH}`),
      ).not.toBeNull();

      const start = harness.fake.requests.length;
      const result = await harness.runRound("manual");

      expect(result).toMatchObject({
        success: true,
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
        conflicts: 0,
      });
      const requests = harness.fake.requests.slice(start);
      console.log("FASTPATH_REQUESTS", requests.map((request) =>
        `${request.method} depth=${request.depth ?? "-"} ${request.decodedPath}`).join("\n"));
      // The conditional manifest read proves the root collection exists (the
      // file lives under it), so Step 1.5 skips the root stat. One request is
      // the whole zero-change round.
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        method: "GET",
        decodedPath: `${harness.fake.rootPath}/${WEBDAV_REMOTE_MANIFEST_PATH}`,
      });
    } finally {
      await harness.dispose();
    }
  });

  it("keeps a one-file edit round to the fast-path read plus the staged write", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: ["ignore-if-none-match", "move-conflict-on-overwrite"],
    });
    try {
      await harness.runRound("manual");
      await harness.confirmRound();
      await harness.executor.settleBackgroundTasks();

      const path = "note.md";
      const edited = "hello webdav cold start — edited\n";
      harness.files.set(path, edited);
      const entry = harness.localEntryState.find((item) => item.path === path);
      expect(entry).toBeDefined();
      entry!.size = new TextEncoder().encode(edited).byteLength;
      entry!.mtime += 1;
      entry!.hash = "";

      const start = harness.fake.requests.length;
      const result = await harness.runRound("manual");
      expect(result).toMatchObject({
        success: true,
        uploaded: 1,
        downloaded: 0,
        deleted: 0,
      });
      const roundRequests = harness.fake.requests.slice(start);
      const manifestPath =
        `${harness.fake.rootPath}/${WEBDAV_REMOTE_MANIFEST_PATH}`;
      expect(roundRequests.filter((request) =>
        request.method === "GET"
        && request.decodedPath === manifestPath)).toHaveLength(1);
      expect(roundRequests.filter((request) =>
        request.method === "PUT"
        && request.decodedPath === `${harness.fake.rootPath}/${path}`))
        .toHaveLength(1);
      expect(roundRequests.filter((request) =>
        request.method === "MOVE")).toHaveLength(0);
      // 轻量档 S4：成功写不再逐文件回读；PUT 响应自带 ETag 即结算。
      expect(roundRequests.filter((request) =>
        request.method === "PROPFIND"
        && request.decodedPath === `${harness.fake.rootPath}/${path}`))
        .toHaveLength(0);
      expect(roundRequests.some((request) =>
        request.method === "PROPFIND"
        && request.depth === "1"
        && request.decodedPath === harness.fake.rootPath)).toBe(false);
    } finally {
      await harness.dispose();
    }
  });

  it("scans only the changed folder when another device publishes a new manifest", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: ["ignore-if-none-match", "move-conflict-on-overwrite"],
      localFiles: {
        "root.md": "root\n",
        "dir/a.md": "a\n",
      },
    });
    try {
      await harness.runRound("manual");
      await harness.confirmRound();
      await harness.executor.settleBackgroundTasks();

      const root = harness.fake.rootPath;
      const remoteEdit = "remote edit\n";
      expect(await harness.putRemote(`${root}/dir/a.md`, remoteEdit))
        .toBe(204);
      const newETag = harness.fake.getResource(`${root}/dir/a.md`)?.eTag;
      expect(newETag).toBeTruthy();

      const index = structuredClone(harness.state.getCommittedRemoteIndex());
      expect(index).not.toBeNull();
      const node = index!.itemsById["dir/a.md"];
      expect(node).toBeDefined();
      node.eTag = newETag!;
      node.size = new TextEncoder().encode(remoteEdit).byteLength;
      node.mtime = Date.now();
      const manifestPath = `${root}/${WEBDAV_REMOTE_MANIFEST_PATH}`;
      const previous = parseWebDavRemoteManifest(
        harness.remoteText(manifestPath)!,
      );
      expect(previous).not.toBeNull();
      const cache = await harness.state.getWebDavRemoteSnapshotCache();
      expect(cache?.folders).not.toBeNull();
      const manifest = await buildWebDavRemoteManifest({
        previous,
        scope: harness.scope,
        index: index!,
        control: previous!.control,
      });
      expect(manifest.folders).not.toBeNull();
      expect(manifest.folders!.dir).not.toBe(previous!.folders!.dir);
      expect(manifest.folders![""]).toBe(previous!.folders![""]);
      await harness.provider.writeRemoteSnapshotManifest(
        harness.vaultName,
        serializeWebDavRemoteManifest(manifest),
        { kind: "update", eTag: cache!.manifestETag },
      );

      const start = harness.fake.requests.length;
      const result = await harness.runRound("manual");
      expect(result).toMatchObject({
        success: true,
        uploaded: 0,
        downloaded: 1,
        deleted: 0,
        errors: 0,
      });
      const requests = harness.fake.requests.slice(start);
      expect(requests.filter((request) =>
        request.method === "PROPFIND"
        && request.depth === "1"
        && request.decodedPath === `${root}/dir`)).toHaveLength(1);
      expect(requests.some((request) =>
        request.method === "PROPFIND"
        && request.depth === "1"
        && request.decodedPath === root)).toBe(false);
      expect(harness.files.get("dir/a.md")).toBe(remoteEdit);
    } finally {
      await harness.dispose();
    }
  });

  it("downloads a new file found by a changed folder scan", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: ["ignore-if-none-match", "move-conflict-on-overwrite"],
      localFiles: {
        "root.md": "root\n",
        "dir/a.md": "a\n",
      },
    });
    try {
      await harness.runRound("manual");
      await harness.confirmRound();
      await harness.executor.settleBackgroundTasks();

      const root = harness.fake.rootPath;
      const text = "b\n";
      expect(await harness.putRemote(`${root}/dir/b.md`, text)).toBe(201);
      const resource = harness.fake.getResource(`${root}/dir/b.md`);
      expect(resource).not.toBeNull();
      const index = committedIndex(harness);
      index.itemsById["dir/b.md"] = {
        id: "dir/b.md",
        parentId: "dir",
        name: "b.md",
        kind: "file",
        size: new TextEncoder().encode(text).byteLength,
        eTag: resource!.eTag ?? "",
      };
      await publishUpdatedManifest(harness, index);

      const start = harness.fake.requests.length;
      const result = await harness.runRound("manual");
      expect(result).toMatchObject({
        success: true,
        uploaded: 0,
        downloaded: 1,
        errors: 0,
      });
      const requests = harness.fake.requests.slice(start);
      expect(requests.filter((request) =>
        request.method === "PROPFIND"
        && request.depth === "1"
        && request.decodedPath === `${root}/dir`)).toHaveLength(1);
      expect(requests.some((request) =>
        request.method === "PROPFIND"
        && request.depth === "1"
        && request.decodedPath === root)).toBe(false);
      expect(harness.files.get("dir/b.md")).toBe(text);
    } finally {
      await harness.dispose();
    }
  });

  it("discovers a new folder from the changed root and scans it", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: ["ignore-if-none-match", "move-conflict-on-overwrite"],
      localFiles: {
        "root.md": "root\n",
      },
    });
    try {
      await harness.runRound("manual");
      await harness.confirmRound();
      await harness.executor.settleBackgroundTasks();

      const root = harness.fake.rootPath;
      const text = "c\n";
      harness.fake.seedCollection(`${root}/newdir`);
      expect(await harness.putRemote(`${root}/newdir/c.md`, text)).toBe(201);
      const resource = harness.fake.getResource(`${root}/newdir/c.md`);
      expect(resource).not.toBeNull();
      const index = committedIndex(harness);
      const folderResource = harness.fake.getResource(`${root}/newdir`);
      index.itemsById.newdir = {
        id: "newdir",
        parentId: index.filesRootId,
        name: "newdir",
        kind: "folder",
        ...(folderResource?.eTag ? { eTag: folderResource.eTag } : {}),
      };
      index.itemsById["newdir/c.md"] = {
        id: "newdir/c.md",
        parentId: "newdir",
        name: "c.md",
        kind: "file",
        size: new TextEncoder().encode(text).byteLength,
        eTag: resource!.eTag ?? "",
      };
      await publishUpdatedManifest(harness, index);

      const start = harness.fake.requests.length;
      const result = await harness.runRound("manual");
      expect(result).toMatchObject({
        success: true,
        uploaded: 0,
        downloaded: 1,
        errors: 0,
      });
      const requests = harness.fake.requests.slice(start);
      expect(requests.filter((request) =>
        request.method === "PROPFIND"
        && request.depth === "1"
        && request.decodedPath === root)).toHaveLength(1);
      expect(requests.filter((request) =>
        request.method === "PROPFIND"
        && request.depth === "1"
        && request.decodedPath === `${root}/newdir`)).toHaveLength(1);
      expect(harness.files.get("newdir/c.md")).toBe(text);
    } finally {
      await harness.dispose();
    }
  });

  it("drops a deleted file through the changed folder scan", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: ["ignore-if-none-match", "move-conflict-on-overwrite"],
      localFiles: {
        "root.md": "root\n",
        "dir/a.md": "a\n",
      },
    });
    try {
      await harness.runRound("manual");
      await harness.confirmRound();
      await harness.executor.settleBackgroundTasks();

      const root = harness.fake.rootPath;
      expect(await harness.deleteRemote(`${root}/dir/a.md`)).toBe(204);
      const index = committedIndex(harness);
      delete index.itemsById["dir/a.md"];
      await publishUpdatedManifest(harness, index);

      const start = harness.fake.requests.length;
      const result = await harness.runRound("manual");
      expect(result).toMatchObject({
        success: true,
        uploaded: 0,
        downloaded: 0,
        remoteDeletePending: 1,
      });
      const requests = harness.fake.requests.slice(start);
      expect(requests.filter((request) =>
        request.method === "PROPFIND"
        && request.depth === "1"
        && request.decodedPath === `${root}/dir`)).toHaveLength(1);
      expect(requests.some((request) =>
        request.method === "PROPFIND"
        && request.depth === "1"
        && request.decodedPath === root)).toBe(false);
    } finally {
      await harness.dispose();
    }
  });

  it("drops a deleted folder and its cached subtree via the root scan", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: ["ignore-if-none-match", "move-conflict-on-overwrite"],
      localFiles: {
        "root.md": "root\n",
        "dir/a.md": "a\n",
        "dir/sub/b.md": "b\n",
      },
    });
    try {
      await harness.runRound("manual");
      await harness.confirmRound();
      await harness.executor.settleBackgroundTasks();

      const root = harness.fake.rootPath;
      expect(await harness.deleteRemote(`${root}/dir/sub/b.md`)).toBe(204);
      expect(await harness.deleteRemote(`${root}/dir/sub`)).toBe(204);
      expect(await harness.deleteRemote(`${root}/dir/a.md`)).toBe(204);
      expect(await harness.deleteRemote(`${root}/dir`)).toBe(204);
      const index = committedIndex(harness);
      delete index.itemsById["dir/sub/b.md"];
      delete index.itemsById["dir/sub"];
      delete index.itemsById["dir/a.md"];
      delete index.itemsById.dir;
      await publishUpdatedManifest(harness, index);

      const start = harness.fake.requests.length;
      const result = await harness.runRound("manual");
      expect(result).toMatchObject({
        success: true,
        uploaded: 0,
        downloaded: 0,
      });
      const requests = harness.fake.requests.slice(start);
      expect(requests.filter((request) =>
        request.method === "PROPFIND"
        && request.depth === "1"
        && request.decodedPath === root)).toHaveLength(1);
      expect(requests.some((request) =>
        request.method === "PROPFIND"
        && request.depth === "1"
        && request.decodedPath === `${root}/dir`)).toBe(false);
      expect(requests.some((request) =>
        request.method === "PROPFIND"
        && request.depth === "1"
        && request.decodedPath === `${root}/dir/sub`)).toBe(false);
    } finally {
      await harness.dispose();
    }
  });

  it("discovers a third-party change only after the five-minute window", async () => {
    const harness = await createWebDavColdStartHarness({ profiles: ["strict"] });
    try {
      await harness.runRound("manual");
      await harness.confirmRound();
      await harness.executor.settleBackgroundTasks();

      const root = harness.fake.rootPath;
      const thirdParty = "third party edit\n";
      expect(await harness.putRemote(`${root}/note.md`, thirdParty)).toBe(204);

      // Inside the window the unchanged manifest authorizes the cached
      // snapshot: the third-party edit is intentionally invisible until the
      // full verification.
      const insideStart = harness.fake.requests.length;
      const inside = await harness.runRound("manual");
      expect(inside).toMatchObject({
        success: true,
        uploaded: 0,
        downloaded: 0,
      });
      expect(harness.fake.requests.slice(insideStart).some((request) =>
        request.method === "PROPFIND"
        && request.depth === "1"
        && request.decodedPath === root)).toBe(false);

      const cache = await harness.state.getWebDavRemoteSnapshotCache();
      expect(cache).not.toBeNull();
      await harness.state.saveWebDavRemoteSnapshotCache({
        ...cache!,
        lastFullScanAt: Date.now() - WEBDAV_REMOTE_SNAPSHOT_MAX_AGE_MS - 60_000,
      });
      const expiredStart = harness.fake.requests.length;
      const expired = await harness.runRound("manual");
      expect(expired).toMatchObject({
        success: true,
        uploaded: 0,
        downloaded: 1,
      });
      expect(harness.fake.requests.slice(expiredStart).some((request) =>
        request.method === "PROPFIND"
        && request.depth === "1"
        && request.decodedPath === root)).toBe(true);
      expect(harness.files.get("note.md")).toBe(thirdParty);
    } finally {
      await harness.dispose();
    }
  });

  it("forces a full scan after the snapshot max-age token expires", async () => {
    const harness = await createWebDavColdStartHarness({ profiles: ["strict"] });
    try {
      expect((await harness.runRound("manual")).message)
        .toBe("result.pausedForReview");
      await harness.confirmRound();
      await harness.executor.settleBackgroundTasks();

      const cache = await harness.state.getWebDavRemoteSnapshotCache();
      expect(cache).not.toBeNull();
      await harness.state.saveWebDavRemoteSnapshotCache({
        ...cache!,
        lastFullScanAt: Date.now() - WEBDAV_REMOTE_SNAPSHOT_MAX_AGE_MS - 60_000,
      });

      const start = harness.fake.requests.length;
      const result = await harness.runRound("manual");
      expect(result.success).toBe(true);
      const requests = harness.fake.requests.slice(start);
      expect(requests.some((request) =>
        request.method === "PROPFIND"
        && request.depth === "1"
        && request.decodedPath === harness.fake.rootPath)).toBe(true);
    } finally {
      await harness.dispose();
    }
  });

  it("falls back to the root check and a full scan when the manifest is deleted", async () => {
    const harness = await createWebDavColdStartHarness({ profiles: ["strict"] });
    try {
      await harness.runRound("manual");
      await harness.confirmRound();
      await harness.executor.settleBackgroundTasks();

      const manifestPath =
        `${harness.fake.rootPath}/${WEBDAV_REMOTE_MANIFEST_PATH}`;
      expect(await harness.deleteRemote(manifestPath)).toBe(204);

      const start = harness.fake.requests.length;
      const result = await harness.runRound("manual");
      expect(result.success).toBe(true);
      const requests = harness.fake.requests.slice(start);
      expect(requests.some((request) =>
        request.method === "PROPFIND"
        && request.depth === "0"
        && request.decodedPath === harness.fake.rootPath)).toBe(true);
      expect(requests.some((request) =>
        request.method === "PROPFIND"
        && request.depth === "1"
        && request.decodedPath === harness.fake.rootPath)).toBe(true);
    } finally {
      await harness.dispose();
    }
  });

  it("fails closed when the deferred root check cannot prove the root", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: ["ignore-if-none-match", "move-conflict-on-overwrite"],
      localFiles: {
        "root.md": "root\n",
        "dir/a.md": "a\n",
      },
    });
    try {
      await harness.runRound("manual");
      await harness.confirmRound();
      await harness.executor.settleBackgroundTasks();

      // Another device changes the tree, so Step 1.5 reads a changed manifest
      // and defers the root check; the incremental scan then cannot prove the
      // changed branch, and the deferred root check must fail the round rather
      // than scan a missing root as empty.
      const root = harness.fake.rootPath;
      const remoteEdit = "remote edit\n";
      expect(await harness.putRemote(`${root}/dir/a.md`, remoteEdit)).toBe(204);
      const newETag = harness.fake.getResource(`${root}/dir/a.md`)?.eTag;
      const index = structuredClone(harness.state.getCommittedRemoteIndex());
      expect(index).not.toBeNull();
      const node = index!.itemsById["dir/a.md"];
      node.eTag = newETag!;
      node.size = new TextEncoder().encode(remoteEdit).byteLength;
      node.mtime = Date.now();
      await publishUpdatedManifest(harness, index!);

      const rootCheck = new Error("root missing after manifest hit");
      expect(harness.executor.setProvider(wrapProvider(harness, {
        scanWebDavFolders: async () => {
          throw rootCheck;
        },
        restoreVaultScopeByIdentity: async () => {
          throw rootCheck;
        },
      }), harness.scope)).toBe(true);

      const localBefore = harness.files.get("dir/a.md");
      const start = harness.fake.requests.length;
      const result = await harness.runRound("manual");
      expect(result.success).toBe(false);
      expect(result.errors).toBeGreaterThan(0);
      // Fail closed: no local content is deleted because the root was unreadable.
      expect(harness.files.get("dir/a.md")).toBe(localBefore);
      expect(harness.fake.requests.slice(start).some((request) =>
        request.method === "DELETE")).toBe(false);
    } finally {
      await harness.dispose();
    }
  });

  it("clears the local token when manifest publication fails", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: ["ignore-if-none-match", "move-conflict-on-overwrite"],
    });
    try {
      await harness.runRound("manual");
      await harness.confirmRound();
      await harness.executor.settleBackgroundTasks();
      expect(await harness.state.getWebDavRemoteSnapshotCache()).not.toBeNull();

      let writeAttempts = 0;
      expect(harness.executor.setProvider(wrapProvider(harness, {
        writeRemoteSnapshotManifest: async () => {
          writeAttempts += 1;
          throw new Error("manifest publication failed");
        },
      }), harness.scope)).toBe(true);

      const path = "note.md";
      const edited = "hello webdav — round that must publish\n";
      harness.files.set(path, edited);
      const entry = harness.localEntryState.find((item) => item.path === path);
      expect(entry).toBeDefined();
      entry!.size = new TextEncoder().encode(edited).byteLength;
      entry!.mtime += 1;
      entry!.hash = "";

      const result = await harness.runRound("manual");
      expect(result).toMatchObject({ success: true, uploaded: 1 });
      await harness.executor.settleBackgroundTasks();

      expect(writeAttempts).toBeGreaterThan(0);
      // A failed publication is a missed hint, not a stale token: the next
      // round must fall back to a full scan.
      expect(await harness.state.getWebDavRemoteSnapshotCache()).toBeNull();
    } finally {
      await harness.dispose();
    }
  });

  it("observes the shared protocol once before writes in the confirm round", async () => {
    const harness = await createWebDavColdStartHarness({ profiles: ["strict"] });
    try {
      await harness.runRound("manual");
      harness.resetProviderCalls();
      await harness.confirmRound();
      await harness.executor.settleBackgroundTasks();

      // Step 1.6 classification and the off-path manifest publication. V2/V3
      // creates reuse their byte-verified readback for the post-create
      // observation, and the reviewed activation revalidation reuses the
      // round's first observation, so no other full control read is paid.
      const observations = harness.providerCalls.filter((call) =>
        call.method === "readSharedSyncProtocolObjects").length;
      expect(observations).toBe(2);
    } finally {
      await harness.dispose();
    }
  });

  it("republishes the manifest after a local-only empty folder is created on the fast path", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: ["ignore-if-none-match", "move-conflict-on-overwrite"],
    });
    try {
      await harness.runRound("manual");
      await harness.confirmRound();
      await harness.executor.settleBackgroundTasks();
      const manifestPath = `${harness.fake.rootPath}/${WEBDAV_REMOTE_MANIFEST_PATH}`;
      const beforeText = harness.remoteText(manifestPath);
      const beforeRevision = parseWebDavRemoteManifest(beforeText!)!.revision;

      harness.localFolderPaths.add("fresh-folder");
      let result = await harness.runRound("manual");
      if (result.message === "result.pausedForReview") {
        result = await harness.confirmRound();
      }
      await harness.executor.settleBackgroundTasks();

      expect(result).toMatchObject({
        success: true,
        foldersCreated: 1,
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
        filesMoved: 0,
      });
      const afterText = harness.remoteText(manifestPath);
      expect(afterText).not.toBe(beforeText);
      const manifest = parseWebDavRemoteManifest(afterText!);
      expect(manifest?.revision).toBe(beforeRevision + 1);
      expect(manifest?.folders?.["fresh-folder"]).toBeDefined();
      const cache = await harness.state.getWebDavRemoteSnapshotCache();
      const index = committedIndex(harness);
      expect(cache?.snapshotDigest).toBe(manifest?.snapshotDigest);
      expect(cache?.snapshotDigest).toBe(await webDavRemoteIndexDigest(index));
      expect(index.itemsById["fresh-folder"]).toMatchObject({
        kind: "folder",
        name: "fresh-folder",
      });

      // 下一轮复用新 manifest：单次条件读取命中快速路径，不重复建夹。
      const start = harness.fake.requests.length;
      const next = await harness.runRound("manual");
      await harness.executor.settleBackgroundTasks();
      expect(next).toMatchObject({ success: true, foldersCreated: 0 });
      const requests = harness.fake.requests.slice(start);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ method: "GET", decodedPath: manifestPath });
      expect(harness.remoteText(manifestPath)).toBe(afterText);
    } finally {
      await harness.dispose();
    }
  });

  it("republishes the manifest after an empty local folder is deleted on the fast path", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: ["ignore-if-none-match", "move-conflict-on-overwrite"],
      localFolders: ["empty"],
    });
    try {
      await harness.runRound("manual");
      await harness.confirmRound();
      await harness.executor.settleBackgroundTasks();
      const root = harness.fake.rootPath;
      const manifestPath = `${root}/${WEBDAV_REMOTE_MANIFEST_PATH}`;
      const beforeRevision = parseWebDavRemoteManifest(harness.remoteText(manifestPath)!)!.revision;
      expect(parseWebDavRemoteManifest(harness.remoteText(manifestPath)!)?.folders?.empty)
        .toBeDefined();

      harness.localFolderPaths.delete("empty");
      const start = harness.fake.requests.length;
      let result = await harness.runRound("manual");
      if (result.message === "result.pausedForReview") {
        result = await harness.confirmRound();
      }
      await harness.executor.settleBackgroundTasks();

      expect(result).toMatchObject({
        success: true,
        foldersDeleted: 1,
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
        filesMoved: 0,
      });
      expect(harness.fake.requests.slice(start).some((request) =>
        request.method === "DELETE" && request.decodedPath === `${root}/empty`)).toBe(true);
      const manifest = parseWebDavRemoteManifest(harness.remoteText(manifestPath)!);
      expect(manifest?.revision).toBe(beforeRevision + 1);
      expect(manifest?.folders?.empty).toBeUndefined();
      const cache = await harness.state.getWebDavRemoteSnapshotCache();
      const index = committedIndex(harness);
      expect(cache?.snapshotDigest).toBe(manifest?.snapshotDigest);
      expect(cache?.snapshotDigest).toBe(await webDavRemoteIndexDigest(index));
      expect(index.itemsById.empty).toBeUndefined();
    } finally {
      await harness.dispose();
    }
  });
});

/** Wrap the real provider with test-only method overrides; every other call
 *  delegates to the real provider with its own receiver. */
function wrapProvider(
  harness: Harness,
  overrides: Readonly<Record<string, unknown>>,
): SyncProviderV2 {
  const fastPathOverrides: Readonly<Record<string, string>> = {
    readRemoteSnapshotManifest: "readRemoteSnapshotManifest",
    writeRemoteSnapshotManifest: "writeRemoteSnapshotManifest",
    applyIdentityObservation: "applyRemoteSnapshotFastPathIdentityObservation",
    lastIdentityObservation: "getLastIdentityLedgerObservation",
    scanFolders: "scanWebDavFolders",
  };
  return new Proxy(harness.provider, {
    get(target, property) {
      if (typeof property === "string" && property in overrides) {
        return overrides[property];
      }
      const value = Reflect.get(target, property, target);
      if (property === "fastPath" && value) {
        return new Proxy(value, {
          get(group, member) {
            if (typeof member === "string") {
              const flatName = fastPathOverrides[member];
              if (flatName && flatName in overrides) return overrides[flatName];
            }
            const implementation = Reflect.get(group, member, group);
            return typeof implementation === "function"
              ? implementation.bind(group)
              : implementation;
          },
        });
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as unknown as SyncProviderV2;
}
