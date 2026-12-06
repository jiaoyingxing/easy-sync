// 本机删掉含「仅云端」文件的文件夹（2026-12-03 `DECISIONS` 2026-12-03.06）。
//
// 形状：本机删除整个文件夹，云端文件夹还在，里面只有一个已释放文件（本机没有
// 字节）。普通文件夹删除永远走不过空壳门（提交后代里还有那条文件锚点），旧行为
// 是每轮零写入延后、没有任何出口。现在必须停成一行待处理，让用户选删云端还是
// 取回；并且「删云端」走既有 reviewed subtree delete（写删除记录簿），「取回」
// 走既有的祖先退休 + 自动下载。
//
// 这一组同时钉住：不自动删除云端、行只在链顶出现、两条出口都会清掉记录。

import { afterEach, describe, expect, it, vi } from "vitest";
import { SyncExecutor } from "../src/sync/sync-executor";
import type { LocalScanner } from "../src/sync/local-scanner";
import type { RemoteFileEntry, RemoteFolderEntry } from "../src/sync/types";
import {
  makeActiveV2State,
  makeDownloadLocalStore,
  makeMockOneDrive,
  TEST_SYNC_SCOPE,
} from "./helpers/sync-safety-harness";
import { prepareReviewedFolderSubtreeHarness } from "./helpers/state-v2-activation-harness";

const ROOT = TEST_SYNC_SCOPE.filesRootId;
const CONTENT = new TextEncoder().encode("payload");
const FOLDER_ID = "folder-attachments";
const FILE_PATH = "Attachments/photo.pdf";
const FILE_ID = "id-Attachments/photo.pdf";

function remoteFile(parentId: string): RemoteFileEntry {
  return {
    path: FILE_PATH,
    driveId: FILE_ID,
    parentId,
    size: CONTENT.byteLength,
    mtime: 10,
    eTag: "etag-photo",
    cTag: "ctag-photo",
    sha256Hash: "11".repeat(32),
  };
}

function remoteFolder(): RemoteFolderEntry {
  return {
    path: "Attachments",
    driveId: FOLDER_ID,
    parentId: ROOT,
    name: "Attachments",
    eTag: "etag-folder",
    cTag: "ctag-folder",
  };
}

function makeFolderRoundExecutor(options: {
  cloudOnlyPaths?: string[];
  cloudOnlyRemoteIds?: string[];
  cloudOnlyRecordsCorrupt?: boolean;
}) {
  const localStore = makeDownloadLocalStore();
  const deleteItem = vi.fn(async () => undefined);
  const releasedPaths = options.cloudOnlyPaths ?? [];
  const releasedRemoteIds = options.cloudOnlyRemoteIds
    ?? (releasedPaths.length > 0 ? [FILE_ID] : []);
  const state = makeActiveV2State(
    [remoteFile(FOLDER_ID)],
    [{
      path: FILE_PATH,
      hash: "11".repeat(32),
      size: CONTENT.byteLength,
      eTag: "etag-photo",
    }],
    {
      remoteFolders: [remoteFolder()],
      folderAnchors: [{
        remoteId: FOLDER_ID,
        lastPath: "Attachments",
        parentId: ROOT,
        eTag: "etag-folder",
      }],
      cloudOnlyPaths: releasedPaths,
      cloudOnlyRemoteIds: releasedRemoteIds,
      cloudOnlyRecordsCorrupt: options.cloudOnlyRecordsCorrupt ?? false,
      cloudOnlyRecordsNeverSeen:
        releasedPaths.length === 0 && releasedRemoteIds.length === 0,
    },
  );
  const reconcile = vi.fn(async () => undefined);
  (state as unknown as { reconcilePendingIssues: unknown })
    .reconcilePendingIssues = reconcile;
  const executor = new SyncExecutor(
    makeMockOneDrive({
      deleteItem,
      hasDegradedDownloadPathThisRound: vi.fn().mockReturnValue(false),
    }),
    {
      vault: {
        adapter: localStore.adapter,
        getFiles: vi.fn().mockReturnValue([]),
        getName: vi.fn().mockReturnValue("testVault"),
      },
      scanAll: vi.fn().mockResolvedValue({
        // The whole folder is gone locally; the released file has no bytes.
        entries: [],
        folders: [],
        folderScanComplete: true,
        folderScanFailures: [],
        skippedLarge: [],
        failedPaths: [],
        skippedCount: 0,
        complete: true,
      }),
      scanFile: vi.fn().mockResolvedValue(null),
      inspectFile: localStore.inspectFile,
      shouldSyncFolderPath: vi.fn().mockReturnValue(true),
    } as unknown as LocalScanner,
    state,
    "testVault",
    undefined,
    undefined,
    undefined,
  );
  return { executor, deleteItem, reconcile, state };
}

function filedIssues(
  reconcile: ReturnType<typeof vi.fn>,
  issueCode: string,
): Array<{ path: string; reason?: string }> {
  return reconcile.mock.calls
    .map((call) => call[0] as Array<{ issueCode?: string; path: string; reason?: string }>)
    .flat()
    .filter((issue) => issue.issueCode === issueCode);
}

describe("deleted folder with released files: sidebar decision row", () => {
  it("files one released-files row instead of deleting anything", async () => {
    const { executor, deleteItem, reconcile } = makeFolderRoundExecutor({
      cloudOnlyPaths: [FILE_PATH],
    });

    const result = await executor.run("manual", {});

    // Nothing left the cloud: neither the folder nor the released file.
    expect(deleteItem).not.toHaveBeenCalled();
    expect(result.foldersDeleted ?? 0).toBe(0);
    expect(result.deleted).toBe(0);
    expect(result.deferred).toBeGreaterThanOrEqual(1);

    const filed = filedIssues(reconcile, "released-files-in-folder");
    expect(filed).toHaveLength(1);
    expect(filed[0]).toMatchObject({ path: "Attachments" });
    // The executor translates through the injected i18n; this harness answers
    // with the key, which is enough to prove the count-bearing key was used.
    expect(filed[0]?.reason).toBe("reason.cloudOnly.folderHasReleasedFiles");
  });

  it("does not file the row for an ordinary deleted folder", async () => {
    // Negative control: without a release record the same folder deletion is an
    // ordinary mirrored delete and must not grow this decision surface.
    const { executor, reconcile } = makeFolderRoundExecutor({});

    await executor.run("manual", {});

    expect(filedIssues(reconcile, "released-files-in-folder")).toHaveLength(0);
  });

  it("stays silent while the release records are unreadable", async () => {
    // Corrupt records already have the device-level row. The folder-level row
    // would guess which descendants were released, so it must not appear.
    const { executor, deleteItem, reconcile } = makeFolderRoundExecutor({
      cloudOnlyPaths: [FILE_PATH],
      cloudOnlyRecordsCorrupt: true,
    });

    await executor.run("manual", {});

    expect(filedIssues(reconcile, "released-files-in-folder")).toHaveLength(0);
    expect(deleteItem).not.toHaveBeenCalled();
  });

  it("refuses an ordinary cloud delete whose identity is released under an old path", async () => {
    // Folder rename: the release record still names the old path while the
    // plan sees the new path and reads the absent local bytes as a local
    // deletion. The path set no longer matches; the cloud identity does.
    const { executor, deleteItem } = makeFolderRoundExecutor({
      cloudOnlyPaths: [],
      cloudOnlyRemoteIds: [FILE_ID],
    });

    const result = await executor.run("manual", {});

    // The last gate before bytes leave the cloud must recognise the identity;
    // otherwise a rename deletes the only cloud copy the user asked to keep.
    expect(deleteItem).not.toHaveBeenCalled();
    expect(result.deleted).toBe(0);
  });
});

describe("released-files folder: both exits clear the release records", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function prepareWithRecord() {
    const prepared = await prepareReviewedFolderSubtreeHarness();
    await prepared.harness.state.recordCloudOnlyFile({
      version: 1,
      remoteId: "drawing",
      path: prepared.filePath,
      size: new TextEncoder().encode(prepared.content).byteLength,
      eTag: "etag-drawing",
      recordedAt: 1,
      lastRemoteSeenAt: 1,
      source: "evicted",
    });
    expect(prepared.harness.state.cloudOnlyPaths).toEqual([prepared.filePath]);
    return prepared;
  }

  it("delete-cloud path drops the records with the reviewed subtree", async () => {
    const { harness, reviewed } = await prepareWithRecord();

    expect(await harness.executor.deleteReviewedFolderSubtree(reviewed))
      .toBe(true);
    expect(harness.mutations.deleteItem).toHaveBeenCalledTimes(1);
    // The records described cloud objects that just went to the recycle bin;
    // keeping them would leave phantom "cloud gone" rows forever.
    expect(harness.state.cloudOnlyPaths).toEqual([]);
    // The deletion ledger got the root, so the folder stays recoverable.
    expect(harness.state.deletionLedgerEntries).toEqual([
      expect.objectContaining({ path: "Issues", kind: "folder" }),
    ]);
  });

  it("restore path drops the records and the ordinary round downloads the file", async () => {
    const { harness, reviewed, filePath, content } = await prepareWithRecord();

    expect(await harness.executor.restoreReviewedFolderSubtree(reviewed))
      .toBe(true);
    // Anchors retired; with the records dropped the cloud copy plans as a
    // download instead of staying suppressed.
    expect(harness.state.cloudOnlyPaths).toEqual([]);

    expect(await harness.executor.run("manual")).toMatchObject({
      downloaded: 1,
      deferred: 0,
      errors: 0,
    });
    expect(harness.files.get(filePath)).toBe(content);
  });
});
