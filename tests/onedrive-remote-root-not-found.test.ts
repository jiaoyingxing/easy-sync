/**
 * OneDrive 远端枚举失败时的根身份守卫（2026-12-08）。
 *
 * `tryDeltaOrFullScan` 过去把 delta 与 fullScan 的 RemoteError(NotFound)
 * 一律当成「远端为空／新建」并持久化空快照。OneDrive 的 listRecursive 遇到
 * 任一嵌套子目录 404 会中止整场扫描，于是单个并发删除的子目录就能伪造
 * 「云端为空」：双向轮每份本地文件都变成 ConfirmLocalDelete，单向轮
 * canonical-plan-v2 的 forceOneWayDeleteFollow 更会直接执行成真实删除。
 *
 * 现在只有「按 id 探测到 committed filesRootId 确实不在」才允许落空投影；
 * 根仍存在、或探测本身无法回答（非 NotFound 错误）都会让整轮失败。
 * WebDAV 侧同族缺陷已由 WebDavRootMissingError 在 provider 层挡住。
 */
import { describe, expect, it, vi } from "vitest";
import { RemoteError, RemoteErrorType } from "../src/remote/errors";
import type { DiagnosticLogger } from "../src/sync/diagnostic-logger";
import type { LocalScanner } from "../src/sync/local-scanner";
import { SyncExecutor } from "../src/sync/sync-executor";
import type { SyncResult } from "../src/sync/sync-executor";
import type {
  BaseFileEntry,
  RemoteFileEntry,
  SyncScope,
} from "../src/sync/types";
import { installTestRound } from "./helpers/round-context";
import {
  makeActiveV2State,
  makeMockAdapter,
  makeMockOneDrive,
  TEST_SYNC_SCOPE,
} from "./helpers/sync-safety-harness";

const SCOPE: SyncScope = { ...TEST_SYNC_SCOPE, accountId: "account-id" };
const LOCAL_HASH = "a".repeat(64);

const COMMITTED_ENTRY: RemoteFileEntry = {
  path: "note.md",
  driveId: "note-id",
  parentId: SCOPE.filesRootId,
  size: 5,
  mtime: 1,
  eTag: "etag-1",
  cTag: "ctag-1",
  sha256Hash: LOCAL_HASH,
};

const BASE_ENTRY: BaseFileEntry = {
  path: "note.md",
  size: 5,
  mtime: 1,
  hash: LOCAL_HASH,
  binary: false,
};

function makeSyncResult(): SyncResult {
  return {
    success: false,
    uploaded: 0,
    downloaded: 0,
    foldersCreated: 0,
    foldersMoved: 0,
    foldersDeleted: 0,
    filesMoved: 0,
    deleted: 0,
    conflicts: 0,
    remoteDeletePending: 0,
    deferred: 0,
    skippedLarge: 0,
    skippedIgnored: 0,
    skippedInvalidName: 0,
    errors: 0,
    authExpired: false,
    message: "",
    runFacts: {
      termination: "normal",
      ordinaryPlanning: "not-entered",
      userFileChanges: "unknown",
    },
  };
}

/**
 * 一个仍有 committed 基线与远端快照的库，但本轮没有 delta 游标：
 * delta 与 fullScan 直接进入同一段 fallback，不再经过增量重建的旁路。
 */
function makeHarness(probe: ReturnType<typeof vi.fn>) {
  const notFound = new RemoteError(
    RemoteErrorType.NotFound,
    "not found",
    404,
  );
  const state = makeActiveV2State(
    [COMMITTED_ENTRY],
    [BASE_ENTRY],
  );
  (state as unknown as { remoteDeltaLink: string | null }).remoteDeltaLink =
    null;
  const onedrive = makeMockOneDrive({
    getDelta: vi.fn().mockRejectedValue(notFound),
    fullScan: vi.fn().mockRejectedValue(notFound),
    getDriveItemMetadataById: probe,
  });
  const warn = vi.fn();
  const executor = installTestRound(new SyncExecutor(
    onedrive,
    {
      vault: {
        configDir: ".obsidian",
        adapter: makeMockAdapter(),
        getAbstractFileByPath: vi.fn().mockReturnValue(null),
        getFileByPath: vi.fn().mockReturnValue(null),
        getFiles: vi.fn().mockReturnValue([]),
        getName: vi.fn().mockReturnValue("testVault"),
      },
    } as unknown as LocalScanner,
    state,
    "testVault",
    undefined,
    undefined,
    { warn, log: vi.fn(), error: vi.fn() } as unknown as DiagnosticLogger,
  ));
  const epoch = (executor as unknown as {
    lifecycle: { capture(): number };
  }).lifecycle.capture();
  const setRemoteState = state.setRemoteState as unknown as ReturnType<
    typeof vi.fn
  >;
  const run = async (): Promise<{
    entries: RemoteFileEntry[];
    scope: SyncScope;
  }> => await (executor as unknown as {
    tryDeltaOrFullScan(
      operationEpoch: number,
      result: SyncResult,
      syncScope: SyncScope,
      localEntries: never[],
      forceCompleteIdentitySnapshot: boolean,
      persistPreparedState: boolean,
    ): Promise<{ entries: RemoteFileEntry[]; scope: SyncScope }>;
  }).tryDeltaOrFullScan(
    epoch,
    makeSyncResult(),
    SCOPE,
    [],
    false,
    true,
  );
  return { state, onedrive, probe, warn, setRemoteState, notFound, run };
}

describe("remote NotFound projection requires a proven-gone files root (2026-12-08)", () => {
  it("fails the round and persists nothing when the files root still exists by id", async () => {
    const probe = vi.fn().mockResolvedValue({
      id: SCOPE.filesRootId,
      name: "EasySync",
      folder: {},
    });
    const harness = makeHarness(probe);

    await expect(harness.run()).rejects.toBe(harness.notFound);

    expect(probe).toHaveBeenCalledWith(SCOPE.filesRootId);
    expect(harness.setRemoteState).not.toHaveBeenCalled();
    expect(harness.warn).toHaveBeenCalledWith(
      "onedrive",
      expect.stringContaining(SCOPE.filesRootId),
      expect.objectContaining({ filesRootId: SCOPE.filesRootId, mutations: 0 }),
    );
  });

  it("still persists the empty 'not-found' projection when the root id answers null", async () => {
    const probe = vi.fn().mockResolvedValue(null);
    const harness = makeHarness(probe);

    const outcome = await harness.run();

    expect(outcome.entries).toEqual([]);
    expect(probe).toHaveBeenCalledWith(SCOPE.filesRootId);
    expect(harness.setRemoteState).toHaveBeenCalledTimes(1);
    const [entries, deltaLink, scope, folders] =
      harness.setRemoteState.mock.calls[0];
    expect(entries).toEqual([]);
    expect(folders).toEqual([]);
    expect(deltaLink).toBeNull();
    expect(scope).toEqual(SCOPE);
  });

  it("treats a NotFound thrown by the id probe as the same proof as null", async () => {
    const probe = vi.fn().mockRejectedValue(
      new RemoteError(RemoteErrorType.NotFound, "root gone", 404),
    );
    const harness = makeHarness(probe);

    const outcome = await harness.run();

    expect(outcome.entries).toEqual([]);
    expect(harness.setRemoteState).toHaveBeenCalledTimes(1);
    expect(harness.setRemoteState.mock.calls[0][0]).toEqual([]);
  });

  it("rethrows and persists nothing when the id probe fails with a non-NotFound error", async () => {
    const networkFailure = new RemoteError(
      RemoteErrorType.NetworkError,
      "probe offline",
      0,
    );
    const probe = vi.fn().mockRejectedValue(networkFailure);
    const harness = makeHarness(probe);

    await expect(harness.run()).rejects.toBe(networkFailure);

    expect(harness.setRemoteState).not.toHaveBeenCalled();
  });
});
