import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/crypto";
import type { DriveItem } from "../src/onedrive/types";
import type {
  MutationIntentV1,
  MutationReceiptV1,
} from "../src/sync/types";
import {
  expectNoFileMutations,
  findRemoteItemByPath,
  makeHarness,
  remoteFolderTree,
} from "./helpers/state-v2-activation-harness";

/**
 * 已回执自同步三件套记录按现状零写入退休（2026-12-01 现场）。
 *
 * 现场形状：iOS 1.7.4 的上传回执已写（`receipted: true`），OneDrive 已收下
 * `easy-sync/manifest.json`；本机没来得及提交 checkpoint，随后云端同一路径
 * 又被新构筑物覆盖。回执核对要求远端仍是「所传那一版」，因此永远对不上
 * (`verifyMutationReceipt` false)，而人工核对对自包路径关闭
 * (`easy-sync self sync path`)，旧行为只能隔离到强制重置。
 *
 * 新出口只覆盖「已回执 + 普通文件 + 三件套路径」：记录零写入退休，路径交回
 * 普通规划（自同步冲突仍由 manifest 版本／构建戳排序）。下面同时钉住三条
 * 反例：普通笔记、重置预检观察轮、以及同一形状在普通路径上仍保持 blocked。
 */

const manifestPath = ".obsidian/plugins/easy-sync/manifest.json";
const pluginFolders = [
  ".obsidian",
  ".obsidian/plugins",
  ".obsidian/plugins/easy-sync",
];
const operationId = "op-self-sync-manifest-upload";

function manifestContent(version: string): string {
  return JSON.stringify({
    id: "easy-sync",
    name: "EasySync",
    version,
    minAppVersion: "1.13.4",
  });
}

function manifestDriveItem(
  parentId: string,
  content: string,
  hash: string,
  eTag: string,
): DriveItem {
  return {
    id: "file-easy-sync-manifest",
    name: "manifest.json",
    size: new TextEncoder().encode(content).byteLength,
    file: { hashes: { sha256Hash: hash } },
    parentReference: { id: parentId },
    lastModifiedDateTime: "2026-11-30T05:18:37.000Z",
    eTag,
    cTag: `ctag-${eTag}`,
  };
}

async function makeSelfSyncHarness() {
  const localContent = manifestContent("1.7.4");
  const localBytes = new TextEncoder().encode(localContent);
  const localHash = await sha256Hex(localBytes);
  const folders = remoteFolderTree(pluginFolders);
  const easySyncFolder = folders.find((folder) => folder.name === "easy-sync")!;
  const remoteManifest = manifestDriveItem(
    easySyncFolder.id,
    localContent,
    localHash,
    "etag-old",
  );

  const harness = makeHarness({
    local: [{
      path: manifestPath,
      size: localBytes.byteLength,
      mtime: 1,
      hash: localHash,
      binary: false,
    }],
    localFolders: pluginFolders.map((path) => ({ path })),
    base: [{
      path: manifestPath,
      hash: localHash,
      size: localBytes.byteLength,
      eTag: "etag-old",
    }],
    remoteItems: [...folders, remoteManifest],
    initialFiles: { [manifestPath]: localContent },
    remoteFileContents: { [manifestPath]: localContent },
  });
  // The blocked-upload evidence probe asks the logger before deciding to run;
  // the activation harness only wires log/warn/error.
  (harness.diag as unknown as { isEnabled?: () => boolean }).isEnabled =
    () => false;
  await harness.state.load();
  const activated = await harness.executor.run(
    "manual",
    {},
    false,
    undefined,
    { activateV2State: true },
  );
  expect(activated.success).toBe(true);
  expect(harness.state.isV2StateActive).toBe(true);
  return { harness, localContent, localHash, localSize: localBytes.byteLength };
}

async function seedReceiptedUpload(
  harness: Awaited<ReturnType<typeof makeSelfSyncHarness>>["harness"],
  args: {
    path: string;
    uploadedContent: string;
    expectedRemote: { driveId: string; eTag: string; size: number; hash: string };
    operationId?: string;
  },
): Promise<void> {
  const scope = harness.state.getCommittedV2Envelope()!.scope;
  const uploadedBytes = new TextEncoder().encode(args.uploadedContent);
  const uploadedHash = await sha256Hex(uploadedBytes);
  const parent = harness.remoteItemState.find(
    (item) => item.folder && item.name === args.path.split("/")[2],
  );
  expect(parent).toBeDefined();
  const intent: MutationIntentV1 = {
    version: 1,
    operationId: args.operationId ?? operationId,
    planRevision: 1,
    scope,
    action: "upload",
    path: args.path,
    expectedLocal: {
      exists: true,
      hash: uploadedHash,
      size: uploadedBytes.byteLength,
    },
    expectedRemote: {
      exists: true,
      driveId: args.expectedRemote.driveId,
      eTag: args.expectedRemote.eTag,
      size: args.expectedRemote.size,
      sha256Hash: args.expectedRemote.hash,
    },
    createdAt: 1,
  };
  const receipt: MutationReceiptV1 = {
    version: 1,
    operationId: intent.operationId,
    completedAt: 2,
    checkpoint: {
      baseUpserts: [{
        path: args.path,
        hash: uploadedHash,
        size: uploadedBytes.byteLength,
        eTag: "etag-uploaded",
      }],
      baseRemovals: [],
      remoteUpserts: [{
        path: args.path,
        driveId: args.expectedRemote.driveId,
        parentId: parent!.id,
        size: uploadedBytes.byteLength,
        mtime: 3,
        eTag: "etag-uploaded",
        cTag: "ctag-etag-uploaded",
        sha256Hash: uploadedHash,
      }],
      remoteDeletes: [],
      pendingConflictRemovals: [],
      pendingDeleteRemovals: [],
    },
  };
  await harness.state.beginMutationIntent(intent);
  await harness.state.recordMutationReceipt(receipt);
  expect(harness.state.mutationLedger).toHaveLength(1);
}

describe("receipted self-sync bundle record settles as observed", () => {
  it("retires the blocked record, audits as-observed and writes no file", async () => {
    const { harness, localHash, localSize } = await makeSelfSyncHarness();
    const remote = findRemoteItemByPath(harness.remoteItemState, manifestPath)!;
    await seedReceiptedUpload(harness, {
      path: manifestPath,
      uploadedContent: manifestContent("1.7.3"),
      expectedRemote: {
        driveId: remote.id,
        eTag: remote.eTag!,
        size: remote.size!,
        hash: localHash,
      },
    });

    // The upload's remote version was later superseded by the current cloud
    // copy: same bytes as the local file, different eTag. Ordinary planning
    // then sees converged content and has nothing left to transfer.
    remote.eTag = "etag-superseded";
    remote.cTag = "ctag-etag-superseded";
    remote.size = localSize;
    remote.file = { hashes: { sha256Hash: localHash } };

    const result = await harness.executor.run("manual");

    expect(result.success).toBe(true);
    expect(result.errors).toBe(0);
    // A fully settled recovery leaves no blocked summary behind; the exit is
    // proven by the empty ledger plus the as-observed audit entry below.
    expect(result.mutationRecovery?.isolated).toBeUndefined();
    expect(harness.state.mutationLedger).toHaveLength(0);
    expect(harness.state.manualMutationResolutionAudit.at(-1)).toMatchObject({
      version: 1,
      sourceOperationId: operationId,
      resolutionOperationId: `${operationId}-auto-observed-settle`,
      path: manifestPath,
      choice: "as-observed",
      action: "upload",
      externalMutation: false,
    });
    expectNoFileMutations(harness.mutations);
  });

  it("keeps the same shape blocked on an ordinary note path", async () => {
    const harness = makeHarness();
    (harness.diag as unknown as { isEnabled?: () => boolean }).isEnabled =
      () => false;
    await harness.state.load();
    const activated = await harness.executor.run(
      "manual",
      {},
      false,
      undefined,
      { activateV2State: true },
    );
    expect(activated.success).toBe(true);
    const scope = harness.state.getCommittedV2Envelope()!.scope;
    const uploadedBytes = new TextEncoder().encode("uploaded version");
    const uploadedHash = await sha256Hex(uploadedBytes);
    const remote = findRemoteItemByPath(harness.remoteItemState, "Notes/a.md")!;
    await harness.state.beginMutationIntent({
      version: 1,
      operationId: "op-ordinary-note-upload",
      planRevision: 1,
      scope,
      action: "upload",
      path: "Notes/a.md",
      expectedLocal: {
        exists: true,
        hash: uploadedHash,
        size: uploadedBytes.byteLength,
      },
      expectedRemote: {
        exists: true,
        driveId: remote.id,
        eTag: remote.eTag!,
        size: remote.size!,
        sha256Hash: remote.file?.hashes?.sha256Hash,
      },
      createdAt: 1,
    });
    await harness.state.recordMutationReceipt({
      version: 1,
      operationId: "op-ordinary-note-upload",
      completedAt: 2,
      checkpoint: {
        baseUpserts: [{
          path: "Notes/a.md",
          hash: uploadedHash,
          size: uploadedBytes.byteLength,
          eTag: "etag-uploaded",
        }],
        baseRemovals: [],
        remoteUpserts: [{
          path: "Notes/a.md",
          driveId: remote.id,
          parentId: remote.parentReference!.id,
          size: uploadedBytes.byteLength,
          mtime: 3,
          eTag: "etag-uploaded",
          cTag: "ctag-etag-uploaded",
          sha256Hash: uploadedHash,
        }],
        remoteDeletes: [],
        pendingConflictRemovals: [],
        pendingDeleteRemovals: [],
      },
    });
    remote.eTag = "etag-superseded";
    remote.cTag = "ctag-etag-superseded";

    const result = await harness.executor.run("manual");

    expect(result.mutationRecovery).toMatchObject({
      state: "blocked",
      blockReason: "facts-changed",
      isolated: true,
    });
    expect(harness.state.mutationLedger.map(
      (record) => record.intent.operationId,
    )).toEqual(["op-ordinary-note-upload"]);
  });

  it("keeps the strict set during the reset-preflight observation", async () => {
    const { harness, localHash, localSize } = await makeSelfSyncHarness();
    const remote = findRemoteItemByPath(harness.remoteItemState, manifestPath)!;
    await seedReceiptedUpload(harness, {
      path: manifestPath,
      uploadedContent: manifestContent("1.7.3"),
      expectedRemote: {
        driveId: remote.id,
        eTag: remote.eTag!,
        size: remote.size!,
        hash: localHash,
      },
    });
    remote.eTag = "etag-superseded";
    remote.cTag = "ctag-etag-superseded";
    remote.size = localSize;
    remote.file = { hashes: { sha256Hash: localHash } };

    const result = await harness.executor.run(
      "manual",
      {},
      false,
      undefined,
      { recoveryOnly: true, mutationRecoveryObservationOnly: true },
    );
    expect(result.mutationRecovery).toMatchObject({
      state: "blocked",
      blockReason: "facts-changed",
      blockedOperationId: operationId,
      remaining: 1,
    });
    expect(result.mutationRecovery?.isolated).not.toBe(true);
    expect(harness.state.mutationLedger).toHaveLength(1);
  });
});
