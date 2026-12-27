import { describe, expect, it, vi } from "vitest";
import {
  buildCanonicalPlanCandidateAsyncV2,
  buildCanonicalPlanCandidateV2,
  type CanonicalPlanFactsV2,
} from "../src/sync/canonical-plan-v2";
import {
  runPlanningStepsAsync,
  type PlanningYieldPoint,
} from "../src/sync/planning-yield-steps";
import type { FolderAnchorV2 } from "../src/sync/state-envelope-v2";
import type {
  BaseFileEntry,
  LocalFileEntry,
  LocalFolderEntry,
  RemoteFileEntry,
  RemoteFolderEntry,
  SyncScope,
} from "../src/sync/types";
import { createFileStateShadowEnvelopeV2 } from "./helpers/file-state-shadow-v2";

const SCOPE: SyncScope = {
  accountId: "account",
  driveId: "drive",
  vaultFolderId: "vault",
  filesRootId: "files-root",
};

function fileHash(index: number): string {
  const suffix = String(index).padStart(4, "0");
  return `${suffix}${"a".repeat(60)}`;
}

interface Fixture {
  files: Array<{
    path: string;
    folderId: string;
    remote: boolean;
    base?: boolean;
    local?: boolean;
    localHash?: string;
    remoteHash?: string;
    remoteETag?: string;
  }>;
  input: CanonicalPlanFactsV2;
}

function buildFixture(options: { mutate?: boolean } = {}): Fixture {
  const folders: RemoteFolderEntry[] = [
    {
      path: "第0001卷-中华文明的起源与早期国家",
      driveId: "folder-1",
      parentId: SCOPE.filesRootId,
      name: "第0001卷-中华文明的起源与早期国家",
      eTag: "folder-etag-1",
    },
    {
      path: "第0002卷-中国历史",
      driveId: "folder-2",
      parentId: SCOPE.filesRootId,
      name: "第0002卷-中国历史",
      eTag: "folder-etag-2",
    },
  ];
  const specs = [
    { parent: folders[0], count: 6 },
    { parent: folders[1], count: 6 },
  ];
  const remoteEntries: RemoteFileEntry[] = [];
  const baseEntries: BaseFileEntry[] = [];
  const localFiles: LocalFileEntry[] = [];
  const localFolders: LocalFolderEntry[] = folders.map((folder) => ({ path: folder.path }));
  const files: Fixture["files"] = [];
  let index = 0;
  for (const { parent, count } of specs) {
    for (let member = 0; member < count; member += 1) {
      const path = `${parent.path}/第${String(index).padStart(5, "0")}题-教材分析-原文与注释.md`;
      const hash = fileHash(index);
      remoteEntries.push({
        path,
        driveId: `file-id-${index}`,
        parentId: parent.driveId,
        size: 128 + index,
        mtime: 1,
        eTag: `etag-${index}`,
        cTag: `ctag-${index}`,
        sha256Hash: hash,
      });
      baseEntries.push({
        path,
        hash,
        size: 128 + index,
        eTag: `etag-${index}`,
      });
      localFiles.push({
        path,
        hash,
        size: 128 + index,
        mtime: 1,
        binary: false,
      });
      files.push({ path, folderId: parent.driveId, remote: true, base: true, local: true });
      index += 1;
    }
  }
  if (options.mutate) {
    localFiles[0] = { ...localFiles[0], hash: fileHash(900) };
    remoteEntries[2] = {
      ...remoteEntries[2],
      eTag: "etag-remote-modified",
      cTag: "ctag-remote-modified",
    };
    const newLocalPath = `${folders[0].path}/新增本地文件.md`;
    localFiles.push({
      path: newLocalPath,
      hash: fileHash(901),
      size: 64,
      mtime: 1,
      binary: false,
    });
    files.push({ path: newLocalPath, folderId: folders[0].driveId, remote: false, local: true });
  }
  const folderAnchors: FolderAnchorV2[] = folders.map((folder) => ({
    anchorId: `folder:${folder.driveId}`,
    remoteId: folder.driveId,
    lastPath: folder.path,
    parentRemoteId: SCOPE.filesRootId,
    remoteETag: folder.eTag ?? "",
    confirmedGeneration: 1,
    confirmedAt: 1,
  }));
  const envelope = createFileStateShadowEnvelopeV2({
    scope: SCOPE,
    lifecycleEpoch: 1,
    commitSeq: 1,
    committedAt: 1,
    remoteEntries,
    remoteFolders: folders,
    baseEntries,
  });
  envelope.folderAnchors = {
    schemaVersion: 2,
    byAnchorId: Object.fromEntries(folderAnchors.map((anchor) => [
      anchor.anchorId,
      anchor,
    ])),
  };
  const filteredLocal = options.mutate
    ? localFiles.filter((entry, position) => position !== 1)
    : localFiles;
  return {
    files,
    input: {
      envelope,
      localFiles: filteredLocal,
      localFolders,
      localFolderScanComplete: true,
      skippedLarge: options.mutate ? [remoteEntries[4].path] : [],
      localMoveHints: [],
      localFolderDeleteHints: [],
      localFileMoveHints: [],
      cloudOnlyPaths: options.mutate ? [remoteEntries[5].path] : [],
      cloudOnlyRemoteIds: options.mutate ? [remoteEntries[5].driveId] : [],
      includeFilePath: () => true,
      includeFolderPath: () => true,
      preserveFolderPath: () => false,
      configDir: ".obsidian",
      automaticDeleteLocalFiles: false,
    } as CanonicalPlanFactsV2,
  };
}

describe("planning kernels yield to the host without changing the plan", () => {
  it("produces byte-for-byte identical canonical plans on the sync and async paths", async () => {
    for (const mutate of [false, true]) {
      const { input } = buildFixture({ mutate });
      const syncPlan = buildCanonicalPlanCandidateV2(input);
      let yieldCalls = 0;
      let clock = 0;
      const spy = vi.spyOn(performance, "now").mockImplementation(() => {
        clock += 10;
        return clock;
      });
      try {
        const asyncPlan = await buildCanonicalPlanCandidateAsyncV2(
          input,
          async () => {
            yieldCalls += 1;
            await Promise.resolve();
          },
        );
        expect(yieldCalls).toBeGreaterThanOrEqual(10);
        expect(JSON.stringify(asyncPlan)).toBe(JSON.stringify(syncPlan));
        expect(asyncPlan.items.length).toBeGreaterThanOrEqual(mutate ? 4 : 0);
      } finally {
        spy.mockRestore();
      }
    }
  });

  it("only yields after the 8 ms budget has elapsed", async () => {
    let now = 0;
    const spy = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      let yieldCalls = 0;
      function* steps(): Generator<PlanningYieldPoint, string, void> {
        yield "chunk";
        now = 9;
        yield "chunk";
        yield "stage";
        now = 17;
        yield "stage";
        return "done";
      }
      const result = await runPlanningStepsAsync(steps(), async () => {
        yieldCalls += 1;
        await Promise.resolve();
      });
      expect(result).toBe("done");
      expect(yieldCalls).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });
});
