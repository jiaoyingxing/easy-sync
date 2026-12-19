import { describe, expect, it, vi } from "vitest";
import { SyncExecutor } from "../src/sync/sync-executor";
import type { LocalScanner } from "../src/sync/local-scanner";
import type { RemoteFileEntry } from "../src/sync/types";
import {
  makeActiveV2State,
  makeDownloadLocalStore,
  makeMockOneDrive,
  TEST_SYNC_SCOPE,
} from "./helpers/sync-safety-harness";

/**
 * 整轮行为：「仅云端」路径在执行阶段也不产生任何云端删除。
 *
 * 规划层的单元测试证明「带记录时不规划 deleteRemote」；这一组从执行器入口
 * 进入，证明真实调用链拿得到记录、并且损坏时会停手。两道防线都在：
 * 规划时注入 cloudOnlyPaths，执行前 `executeDeleteRemoteItem` 再查一次。
 */

const SCOPE_ROOT = TEST_SYNC_SCOPE.filesRootId;
const CONTENT = new TextEncoder().encode("payload");

function remoteFile(path: string, overrides: Partial<RemoteFileEntry> = {}): RemoteFileEntry {
  return {
    path,
    driveId: `id-${path}`,
    parentId: SCOPE_ROOT,
    size: CONTENT.byteLength,
    mtime: 10,
    eTag: `etag-${path}`,
    cTag: `ctag-${path}`,
    sha256Hash: "11".repeat(32),
    ...overrides,
  };
}

function makeRoundExecutor(options: {
  entries: RemoteFileEntry[];
  base?: Array<{
    path: string;
    hash: string;
    size: number;
    eTag: string;
  }>;
  scan: {
    entries: Array<{
      path: string;
      size: number;
      mtime: number;
      hash: string;
      binary: boolean;
    }>;
  };
  stateOverrides?: Record<string, unknown>;
}) {
  const localStore = makeDownloadLocalStore();
  const deleteItem = vi.fn(async () => undefined);
  const uploadFile = vi.fn(async () => ({ id: "x", eTag: "y", cTag: "z" }));
  const downloadFile = vi.fn(async () => CONTENT.slice(0));
  const downloadFileToPath = vi.fn(async () => ({
    size: CONTENT.byteLength,
    hash: "11".repeat(32),
  }));
  const state = makeActiveV2State(
    options.entries,
    options.base ?? [],
    options.stateOverrides ?? {},
  );
  const executor = new SyncExecutor(
    makeMockOneDrive({
      // The round must reach the point where a delete would be issued, so the
      // delete spy is what proves the refusal.
      deleteItem,
      uploadFile,
      downloadFile,
      downloadFileToPath,
      hasDegradedDownloadPathThisRound: vi.fn().mockReturnValue(false),
    }),
    {
      vault: {
        adapter: localStore.adapter,
        getFiles: vi.fn().mockReturnValue([]),
        getName: vi.fn().mockReturnValue("testVault"),
      },
      scanAll: vi.fn().mockResolvedValue({
        entries: options.scan.entries.map((entry) => ({ ...entry })),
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
  return {
    executor,
    deleteItem,
    uploadFile,
    downloadFile,
    downloadFileToPath,
    state,
  };
}

describe("cloud-only protection in a full sync round", () => {
  it("never deletes a released file from the cloud", async () => {
    // Local absence + unchanged remote + committed base is exactly the shape
    // that would otherwise be planned as `deleteRemote`.
    const path = "report.pdf";
    const { executor, deleteItem } = makeRoundExecutor({
      entries: [remoteFile(path)],
      base: [{
        path,
        hash: "11".repeat(32),
        size: CONTENT.byteLength,
        eTag: `etag-${path}`,
      }],
      scan: { entries: [] },
      stateOverrides: {
        cloudOnlyPaths: [path],
        cloudOnlyRemoteIds: [`id-${path}`],
        cloudOnlyRecordsCorrupt: false,
        cloudOnlyRecordsNeverSeen: false,
      },
    });

    const result = await executor.run("manual", {});

    expect(deleteItem).not.toHaveBeenCalled();
    expect(result.deleted).toBe(0);
  });

  it("does delete an ordinary file whose local copy was removed", async () => {
    // Negative control: without the record the same facts really do delete.
    // If this ever stops deleting, the test above proves nothing.
    const path = "report.pdf";
    const { executor, deleteItem } = makeRoundExecutor({
      entries: [remoteFile(path)],
      // A committed base is what turns "remote file with no local copy" into
      // "the user deleted this locally" — without it the planner downloads.
      base: [{
        path,
        hash: "11".repeat(32),
        size: CONTENT.byteLength,
        eTag: `etag-${path}`,
      }],
      scan: { entries: [] },
    });

    await executor.run("manual", {});

    expect(deleteItem).toHaveBeenCalled();
  });

  it("refuses every cloud delete while the release records are unreadable", async () => {
    // Nothing released, but a corrupt carrier: the round cannot tell which
    // paths were released, so no delete may proceed — including for an
    // ordinary file that has nothing to do with the feature.
    const path = "ordinary.md";
    const { executor, deleteItem } = makeRoundExecutor({
      entries: [remoteFile(path)],
      base: [{
        path,
        hash: "11".repeat(32),
        size: CONTENT.byteLength,
        eTag: `etag-${path}`,
      }],
      scan: { entries: [] },
      stateOverrides: {
        cloudOnlyPaths: [],
        cloudOnlyRemoteIds: [],
        cloudOnlyRecordsCorrupt: true,
        cloudOnlyRecordsNeverSeen: false,
      },
    });

    const result = await executor.run("manual", {});

    expect(deleteItem).not.toHaveBeenCalled();
    expect(result.deleted).toBe(0);
  });

  it("keeps a released file when its cloud copy changed", async () => {
    // A remote change on a released path used to become a conflict row every
    // round. It must neither conflict nor delete: the file simply stays.
    const path = "report.pdf";
    const { executor, deleteItem } = makeRoundExecutor({
      entries: [remoteFile(path, { eTag: "etag-changed" })],
      base: [{
        path,
        hash: "11".repeat(32),
        size: CONTENT.byteLength,
        eTag: `etag-${path}`,
      }],
      scan: { entries: [] },
      stateOverrides: {
        cloudOnlyPaths: [path],
        cloudOnlyRemoteIds: [`id-${path}`],
        cloudOnlyRecordsCorrupt: false,
        cloudOnlyRecordsNeverSeen: false,
      },
    });

    const result = await executor.run("manual", {});

    expect(deleteItem).not.toHaveBeenCalled();
    expect(result.deleted).toBe(0);
    expect(result.conflicts ?? 0).toBe(0);
  });

  it("follows a released file's cloud rename without fetching its bytes back", async () => {
    const oldPath = "report.pdf";
    const newPath = "renamed.pdf";
    const driveId = "id-report";
    const {
      executor,
      state,
      deleteItem,
      downloadFile,
      downloadFileToPath,
    } = makeRoundExecutor({
      entries: [remoteFile(oldPath, { driveId })],
      base: [{
        path: oldPath,
        hash: "11".repeat(32),
        size: CONTENT.byteLength,
        eTag: `etag-${oldPath}`,
      }],
      scan: { entries: [] },
      stateOverrides: {
        cloudOnlyPaths: [oldPath],
        cloudOnlyRemoteIds: [driveId],
        cloudOnlyRecordsCorrupt: false,
        cloudOnlyRecordsNeverSeen: false,
      },
    });
    // What the next remote scan observes after another device renames the
    // released file: same stable identity, new path. The release record still
    // names the old path until post-round reconciliation runs.
    await state.setRemoteState(
      [remoteFile(newPath, {
        driveId,
        cTag: `ctag-${oldPath}`,
        eTag: `etag-${newPath}`,
      })],
      "delta-renamed",
      state.remoteScope!,
    );

    const result = await executor.run("manual", {});

    expect(result.success).toBe(true);
    expect(result.downloaded ?? 0).toBe(0);
    expect(result.conflicts ?? 0).toBe(0);
    expect(deleteItem).not.toHaveBeenCalled();
    expect(downloadFile).not.toHaveBeenCalled();
    expect(downloadFileToPath).not.toHaveBeenCalled();
  });
});

describe("release-record degradation is visible to the user", () => {
  it("files a device-level row only when the family belongs to another cloud", async () => {
    const { executor, state } = makeRoundExecutor({
      entries: [],
      scan: { entries: [] },
      stateOverrides: {
        cloudOnlyRecordsCorrupt: true,
        cloudOnlyRecordsNeverSeen: false,
        cloudOnlyRecords: null,
        cloudOnlyRecordsScopeMismatch: true,
      },
    });
    // The mock's reconcile is a no-op stub, so observe the call itself: the
    // contract is "a row with this code reaches state", not the stub's memory.
    const reconcile = vi.fn(async () => undefined);
    (state as unknown as { reconcilePendingIssues: unknown })
      .reconcilePendingIssues = reconcile;

    await executor.run("manual", {});

    const filed = reconcile.mock.calls
      .map((call) => call[0] as Array<{ issueCode?: string; path: string }>)
      .flat()
      .filter((issue) => issue.issueCode === "cloud-only-records-unreadable");
    expect(filed).toHaveLength(1);
    expect(filed[0]?.path).toBe("");
  });

  it("files a device-level row when out-of-scope absences block the rebuild", async () => {
    const { executor, state } = makeRoundExecutor({
      entries: [],
      scan: { entries: [] },
      stateOverrides: {
        cloudOnlyRecordsCorrupt: true,
        cloudOnlyRecordsNeverSeen: false,
        cloudOnlyRecords: null,
        cloudOnlyRecordsScopeMismatch: false,
        cloudOnlyRecoveryBlockedByScope: true,
      },
    });
    const reconcile = vi.fn(async () => undefined);
    (state as unknown as { reconcilePendingIssues: unknown })
      .reconcilePendingIssues = reconcile;

    await executor.run("manual", {});

    const filed = reconcile.mock.calls
      .map((call) => call[0] as Array<{ issueCode?: string; path: string }>)
      .flat()
      .filter((issue) => issue.issueCode === "cloud-only-records-blocked-by-scope");
    expect(filed).toHaveLength(1);
    expect(filed[0]?.path).toBe("");
  });

  it("files no device-level row when the records can be rebuilt", async () => {
    const { executor, state } = makeRoundExecutor({
      entries: [],
      scan: { entries: [] },
      stateOverrides: {
        cloudOnlyRecordsCorrupt: true,
        cloudOnlyRecordsNeverSeen: false,
        cloudOnlyRecords: null,
        cloudOnlyRecordsScopeMismatch: false,
      },
    });
    const reconcile = vi.fn(async () => undefined);
    (state as unknown as { reconcilePendingIssues: unknown })
      .reconcilePendingIssues = reconcile;

    await executor.run("manual", {});

    // Lost/unreadable records are rebuilt as ordinary cloud-only rows by main,
    // so this round must not file the opaque device-level prompt.
    const filed = reconcile.mock.calls
      .map((call) => call[0] as Array<{ issueCode?: string }>)
      .flat()
      .filter((issue) => issue.issueCode === "cloud-only-records-unreadable");
    expect(filed).toHaveLength(0);
  });

  it("clears the row once the records are readable again", async () => {
    const { executor, state } = makeRoundExecutor({
      entries: [],
      scan: { entries: [] },
    });
    const reconcile = vi.fn(async () => undefined);
    (state as unknown as { reconcilePendingIssues: unknown })
      .reconcilePendingIssues = reconcile;

    await executor.run("manual", {});

    // A healthy round must retire the row by path; otherwise the warning would
    // outlive the problem it describes.
    const cleared = reconcile.mock.calls
      .map((call) => call[1] as string[] | undefined)
      .flat()
      .filter((path) => path === "");
    expect(cleared.length).toBeGreaterThan(0);
  });
});
