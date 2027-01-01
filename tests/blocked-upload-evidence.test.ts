// 被阻塞上传记录的两侧取证（判例 F54，G3）
// 纯格式化：不联网、不写盘、不参与结算。这里钉住两种形态的字段与「摘要不变不重记」。

import { describe, expect, it } from "vitest";
import { buildBlockedUploadEvidence } from "../src/sync/diagnostic-report-evidence";
import type { MutationIntentV1 } from "../src/sync/types";
import type { RemoteNodeV2 } from "../src/sync/remote-index-v2";

const intent = (overrides: Partial<MutationIntentV1> = {}): MutationIntentV1 => ({
  version: 1,
  operationId: "op-evidence",
  planRevision: 1,
  scope: {
    accountId: "account-id",
    driveId: "drive",
    vaultFolderId: "vault",
    filesRootId: "root",
  },
  action: "upload",
  path: "logs/probe_all.log",
  expectedLocal: { exists: true, hash: "aa".repeat(32), size: 300 },
  expectedRemote: { exists: false },
  createdAt: 1_000,
  ...overrides,
});

const node = (overrides: Partial<RemoteNodeV2> = {}): RemoteNodeV2 => ({
  id: "remote-id",
  parentId: "root",
  name: "probe_all.log",
  kind: "file",
  eTag: "etag-b",
  size: 400,
  mtime: 900,
  contentHash: "bb".repeat(32),
  ...overrides,
});

describe("被阻塞上传的两侧取证", () => {
  it("covers the shape that had no cloud object before the upload", () => {
    // 现场形态（判例 F54）：意图记录的是「上传前云端没有这个文件」，旧取证入口对这种
    // 记录直接早退，报告因此没有任何两侧事实。现在按路径取节点，两种形态同源输出。
    const evidence = buildBlockedUploadEvidence({
      intent: intent(),
      receipted: false,
      node: node(),
      remoteCurrentPath: "logs/probe_all.log",
      movedElsewhere: false,
    });

    expect(evidence.headline).toContain("logs/probe_all.log");
    expect(evidence.payload).toMatchObject({
      path: "logs/probe_all.log",
      receipted: false,
      intentExpectedRemoteExisted: false,
      remotePresent: true,
      intentCreatedAt: 1_000,
      intentExpectedLocalSize: 300,
      remoteSize: 400,
      remoteETag: "etag-b",
      remoteCurrentPath: null,
      remoteMatchesIntendedLocal: false,
      mutations: 0,
    });
    // 远端 mtime（900）早于意图创建（1000）⇒ 正数年龄＝仍是「上传前那一版」。
    expect(evidence.payload.remoteMtimeOlderByMs).toBe(100);
  });

  it("reports an absent cloud object instead of staying silent", () => {
    const evidence = buildBlockedUploadEvidence({
      intent: intent(),
      receipted: false,
      node: undefined,
      remoteCurrentPath: undefined,
      movedElsewhere: false,
    });

    expect(evidence.payload).toMatchObject({
      remotePresent: false,
      remoteSize: undefined,
      remoteCurrentPath: null,
    });
    expect(evidence.digest).toBe("-|-|-|at-path");
  });

  it("names the current location when the recorded identity moved away", () => {
    const evidence = buildBlockedUploadEvidence({
      intent: intent({
        expectedRemote: {
          exists: true,
          driveId: "remote-id",
          eTag: "etag-a",
          size: 300,
          sha256Hash: "aa".repeat(32),
        },
      }),
      receipted: true,
      node: node({ eTag: "etag-c" }),
      remoteCurrentPath: "archive/probe_all.log",
      movedElsewhere: true,
    });

    expect(evidence.payload).toMatchObject({
      receipted: true,
      intentExpectedRemoteExisted: true,
      remoteCurrentPath: "archive/probe_all.log",
    });
  });

  it("keeps the digest stable while the cloud facts stay the same", () => {
    const build = (overrides: Partial<RemoteNodeV2> = {}) =>
      buildBlockedUploadEvidence({
        intent: intent(),
        receipted: false,
        node: node(overrides),
        remoteCurrentPath: "logs/probe_all.log",
        movedElsewhere: false,
      }).digest;

    expect(build()).toBe(build({ mtime: 1_234 }));
    expect(build()).not.toBe(build({ eTag: "etag-c" }));
    expect(build()).not.toBe(build({ size: 401 }));
  });
});
