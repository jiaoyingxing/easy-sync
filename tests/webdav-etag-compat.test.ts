/**
 * WebDAV ETag 响应侧/请求侧/规划投影的同一形式回归。
 *
 * 旧版本在省略引号的服务器上可能把无引号 ETag 持久化进基线/锚点；升级后
 * 新扫描带引号。规划投影按 WebDAV 范围规范化比较值，请求侧也规范化条件头，
 * 避免一次无意义的远端变化/冲突或条件头不匹配。OneDrive/S3 不改语义。
 */
import { describe, expect, it } from "vitest";
import type { DriveItem } from "../src/onedrive/types";
import { canonicalPlannerStateFromEnvelopeV2 } from "../src/sync/canonical-planner-state-v2";
import { buildRemoteIndexV2 } from "../src/sync/remote-index-v2";
import { toRemoteScanFactsV1 } from "../src/sync/remote-facts-adapter";
import type { SyncStateEnvelopeV2 } from "../src/sync/state-envelope-v2";
import { normalizeWebDavETag } from "../src/sync/webdav-etag";

const HASH = "a".repeat(64);

function legacyEnvelope(providerKind: "webdav" | "onedrive"): SyncStateEnvelopeV2 {
  const scope = {
    accountId: "account",
    driveId: "drive",
    vaultFolderId: "vault",
    filesRootId: "root",
    providerKind,
  };
  const item: DriveItem = {
    id: "file-a",
    name: "a.md",
    parentReference: { id: "root" },
    file: { hashes: { sha256Hash: HASH } },
    size: 3,
    eTag: "legacy-etag",
    cTag: "ctag-a",
  };
  return {
    meta: { schemaVersion: 2, lifecycleEpoch: 1, commitSeq: 1, committedAt: 1 },
    scope,
    remoteIndex: buildRemoteIndexV2(
      toRemoteScanFactsV1([item]),
      scope.filesRootId,
      null,
      1,
    ).index,
    anchors: {
      schemaVersion: 2,
      byAnchorId: {
        "file:file-a": {
          anchorId: "file:file-a",
          remoteId: "file-a",
          lastPath: "a.md",
          contentHash: HASH,
          size: 3,
          remoteETag: "legacy-etag",
          confirmedAt: 1,
          confirmedBy: "equal-read",
        },
      },
    },
    folderAnchors: {
      schemaVersion: 2,
      byAnchorId: {
        "folder:folder-a": {
          anchorId: "folder:folder-a",
          remoteId: "folder-a",
          lastPath: "folder",
          parentRemoteId: "root",
          remoteETag: "legacy-folder-etag",
          confirmedGeneration: 1,
          confirmedAt: 1,
        },
      },
    },
  };
}

describe("WebDAV ETag 兼容归一", () => {
  it("规范化函数统一引号与弱 ETag，空白视为无 ETag", () => {
    expect(normalizeWebDavETag("abc")).toBe('"abc"');
    expect(normalizeWebDavETag('"abc"')).toBe('"abc"');
    expect(normalizeWebDavETag("W/abc")).toBe('W/"abc"');
    expect(normalizeWebDavETag("w/\"abc\"")).toBe('W/"abc"');
    expect(normalizeWebDavETag("   ")).toBeNull();
    expect(normalizeWebDavETag(null)).toBeNull();
  });

  it("WebDAV 旧无引号基线/锚点在规划投影中按带引号形式比较", () => {
    const state = canonicalPlannerStateFromEnvelopeV2(legacyEnvelope("webdav"));
    expect(state.remoteFiles[0]?.eTag).toBe('"legacy-etag"');
    expect(state.baseFiles[0]?.eTag).toBe('"legacy-etag"');
    expect(state.remoteNodes[0]?.eTag).toBe('"legacy-etag"');
    expect(state.fileAnchors[0]?.remoteETag).toBe('"legacy-etag"');
    expect(state.folderAnchors?.[0]?.remoteETag).toBe('"legacy-folder-etag"');
  });

  it("OneDrive/S3 的 ETag 语义不被改动", () => {
    const state = canonicalPlannerStateFromEnvelopeV2(legacyEnvelope("onedrive"));
    expect(state.remoteFiles[0]?.eTag).toBe("legacy-etag");
    expect(state.baseFiles[0]?.eTag).toBe("legacy-etag");
    expect(state.remoteNodes[0]?.eTag).toBe("legacy-etag");
    expect(state.fileAnchors[0]?.remoteETag).toBe("legacy-etag");
  });
});
