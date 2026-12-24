import { describe, expect, it } from "vitest";
import type { RemoteIndexV2 } from "../src/sync/remote-index-v2";
import type { SyncScope } from "../src/sync/types";
import { MAX_WEBDAV_REMOTE_MANIFEST_BYTES } from "../src/providers/webdav/webdav-remote-manifest";
import {
  buildWebDavRemoteManifest,
  parseWebDavRemoteManifest,
  serializeWebDavRemoteManifest,
  webDavRemoteIndexDigest,
  webDavRemoteManifestScopeFingerprint,
} from "../src/sync/webdav-remote-manifest";

const scope: SyncScope = {
  accountId: "account",
  driveId: "dav-origin",
  vaultFolderId: "/dav/vault",
  filesRootId: "/dav/vault",
  providerKind: "webdav",
  endpointId: "https://dav.example.com",
  rootPath: "/dav/vault",
  credentialBindingId: "binding",
};

function indexWith(eTag = "\"e1\""): RemoteIndexV2 {
  return {
    schemaVersion: 2,
    filesRootId: "/dav/vault",
    cursorRevision: 3,
    deltaLink: null,
    complete: true,
    itemsById: {
      root: {
        id: "root",
        parentId: "",
        name: "",
        kind: "folder",
      },
      file: {
        id: "file",
        parentId: "root",
        name: "note.md",
        kind: "file",
        size: 10,
        eTag,
        cTag: "c1",
      },
    },
  };
}

describe("WebDAV remote manifest", () => {
  it("builds, serializes and parses a manifest with monotonic revisions", async () => {
    const first = await buildWebDavRemoteManifest({
      previous: null,
      scope,
      index: indexWith(),
      control: {
        protocolV2: "\"v2\"",
        protocolV3: "\"v3\"",
        identity: "\"identity\"",
        cloudBootstrap: "\"bootstrap\"",
        scope: "\"scope\"",
      },
      now: 1_000,
    });
    expect(first.revision).toBe(1);
    expect(first.itemCount).toBe(1);
    expect(first.folderCount).toBe(1);
    expect(first.snapshotDigest).toMatch(/^[0-9a-f]{64}$/u);

    const parsed = parseWebDavRemoteManifest(
      serializeWebDavRemoteManifest(first),
      MAX_WEBDAV_REMOTE_MANIFEST_BYTES,
    );
    expect(parsed).toEqual(first);

    const second = await buildWebDavRemoteManifest({
      previous: first,
      scope,
      index: indexWith("\"e2\""),
      control: first.control,
      now: 2_000,
    });
    expect(second.revision).toBe(2);
    expect(second.snapshotDigest).not.toBe(first.snapshotDigest);
  });

  it("uses a full scope fingerprint, not just the V2 four fields", async () => {
    const base = await webDavRemoteManifestScopeFingerprint(scope);
    const otherEndpoint = await webDavRemoteManifestScopeFingerprint({
      ...scope,
      endpointId: "https://other.example.com",
    });
    const otherRoot = await webDavRemoteManifestScopeFingerprint({
      ...scope,
      rootPath: "/dav/other",
    });
    expect(otherEndpoint).not.toBe(base);
    expect(otherRoot).not.toBe(base);
  });

  it("keeps the digest stable across item insertion order", async () => {
    const left = indexWith();
    const right = indexWith();
    right.itemsById = {
      file: right.itemsById.file,
      root: right.itemsById.root,
    };
    expect(await webDavRemoteIndexDigest(left))
      .toBe(await webDavRemoteIndexDigest(right));
  });

  it("hashes each folder's direct children and only invalidates the affected branch", async () => {
    const index: RemoteIndexV2 = {
      schemaVersion: 2,
      filesRootId: "root",
      cursorRevision: 1,
      deltaLink: null,
      complete: true,
      itemsById: {
        folder: {
          id: "folder",
          parentId: "root",
          name: "folder",
          kind: "folder",
        },
        a: {
          id: "a",
          parentId: "root",
          name: "a.md",
          kind: "file",
          size: 1,
          eTag: "\"a1\"",
        },
        b: {
          id: "b",
          parentId: "folder",
          name: "b.md",
          kind: "file",
          size: 1,
          eTag: "\"b1\"",
        },
      },
    };
    const first = await buildWebDavRemoteManifest({
      previous: null,
      scope,
      index,
      control: {
        protocolV2: null,
        protocolV3: null,
        identity: null,
        cloudBootstrap: null,
        scope: null,
      },
    });
    expect(first.folders).not.toBeNull();
    expect(Object.keys(first.folders!).sort()).toEqual(["", "folder"]);

    const fileOnly = structuredClone(index);
    fileOnly.itemsById.b.eTag = "\"b2\"";
    const second = await buildWebDavRemoteManifest({
      previous: first,
      scope,
      index: fileOnly,
      control: first.control,
    });
    expect(second.folders![""]).toBe(first.folders![""]);
    expect(second.folders!.folder).not.toBe(first.folders!.folder);

    const rootOnly = structuredClone(index);
    rootOnly.itemsById.a.eTag = "\"a2\"";
    const third = await buildWebDavRemoteManifest({
      previous: first,
      scope,
      index: rootOnly,
      control: first.control,
    });
    expect(third.folders![""]).not.toBe(first.folders![""]);
    expect(third.folders!.folder).toBe(first.folders!.folder);
  });

  it("rejects malformed, invalid-digest and oversized manifests", async () => {
    expect(parseWebDavRemoteManifest("{}", MAX_WEBDAV_REMOTE_MANIFEST_BYTES)).toBeNull();
    expect(parseWebDavRemoteManifest("not json", MAX_WEBDAV_REMOTE_MANIFEST_BYTES)).toBeNull();
    expect(parseWebDavRemoteManifest(
      "x".repeat(MAX_WEBDAV_REMOTE_MANIFEST_BYTES + 1),
      MAX_WEBDAV_REMOTE_MANIFEST_BYTES,
    )).toBeNull();

    const valid = await buildWebDavRemoteManifest({
      previous: null,
      scope,
      index: indexWith(),
      control: {
        protocolV2: null,
        protocolV3: null,
        identity: null,
        cloudBootstrap: null,
        scope: null,
      },
    });
    const broken = JSON.parse(serializeWebDavRemoteManifest(valid));
    broken.snapshotDigest = "not-a-digest";
    expect(parseWebDavRemoteManifest(
      JSON.stringify(broken),
      MAX_WEBDAV_REMOTE_MANIFEST_BYTES,
    )).toBeNull();

    const withoutFolders = JSON.parse(serializeWebDavRemoteManifest(valid));
    delete withoutFolders.folders;
    expect(parseWebDavRemoteManifest(
      JSON.stringify(withoutFolders),
      MAX_WEBDAV_REMOTE_MANIFEST_BYTES,
    )?.folders)
      .toBeNull();
    const malformedFolders = JSON.parse(serializeWebDavRemoteManifest(valid));
    malformedFolders.folders = { "": "not-a-hash" };
    expect(parseWebDavRemoteManifest(
      JSON.stringify(malformedFolders),
      MAX_WEBDAV_REMOTE_MANIFEST_BYTES,
    )).toBeNull();
  });
});
