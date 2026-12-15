import { describe, expect, it, vi } from "vitest";
import { SyncExecutor } from "../src/sync/sync-executor";
import {
  localDeleteDecisionPathHash,
  localDeleteDecisionRecordToken,
  serializeLocalDeleteDecisionHashes,
  type LocalDeleteDecisionV1,
} from "../src/sync/local-delete-decision";
import type { LocalScanner } from "../src/sync/local-scanner";
import {
  SyncActionType,
  type BaseFileEntry,
  type RemoteFileEntry,
  type SyncDecisionToken,
} from "../src/sync/types";
import {
  driveItem,
  makeActiveV2State,
  makeMockAdapter,
  makeMockOneDrive,
  TEST_SYNC_SCOPE,
} from "./helpers/sync-safety-harness";

const hashA = "a".repeat(64);
const scope = { ...TEST_SYNC_SCOPE, accountId: "account-id" };
const stablePaths = ["s0.md", "s1.md", "s2.md", "s3.md", "s4.md"];
const deletedPath = "gone.md";

function decisionToken(): SyncDecisionToken {
  return {
    version: 1,
    vaultName: "testVault",
    accountId: scope.accountId,
    scope,
    local: { exists: true, hash: hashA, size: 3 },
    remote: { exists: false },
    ancestorHash: hashA,
  };
}

function makeHarness(
  input: { removeFails?: boolean; cloudStillHasFile?: boolean } = {},
) {
  const baseEntries: BaseFileEntry[] = [...stablePaths, deletedPath].map(
    (path) => ({
      path,
      hash: hashA,
      size: 3,
      eTag: `etag-${path}`,
    }),
  );
  const remoteEntries: RemoteFileEntry[] = [
    ...stablePaths,
    // F56: the reviewed file gets a committed identity (anchor) but the test
    // drops it from the remote index below, so the device believes the cloud
    // deleted it while the provider still answers with the live object.
    ...(input.cloudStillHasFile === true ? [deletedPath] : []),
  ].map((path) => ({
    path,
    driveId: `id-${path}`,
    parentId: scope.filesRootId,
    size: 3,
    eTag: `etag-${path}`,
    sha256Hash: hashA,
  }));
  const present = new Set([...stablePaths, deletedPath]);
  const adapter = makeMockAdapter({
    remove: vi.fn(async (path: string) => {
      if (input.removeFails === true && path === deletedPath) {
        throw new Error("disk write failed");
      }
      present.delete(path);
    }),
  });
  const inspectFile = vi.fn(async (path: string) => present.has(path)
    ? {
        status: "present" as const,
        entry: {
          path,
          hash: hashA,
          size: 3,
          mtime: 1,
          binary: false,
        },
      }
    : { status: "missing" as const });
  const scanner = {
    vault: {
      adapter,
      getFileByPath: vi.fn().mockReturnValue(null),
      getFiles: vi.fn().mockReturnValue([]),
      getName: vi.fn().mockReturnValue("testVault"),
    },
    scanAll: vi.fn().mockResolvedValue({
      entries: [...stablePaths, deletedPath].map((path) => ({
        path,
        hash: hashA,
        size: 3,
        mtime: 1,
        binary: false,
      })),
      folders: [],
      folderScanComplete: true,
      folderScanFailures: [],
      skippedLarge: [],
      failedPaths: [],
      skippedCount: 0,
      complete: true,
    }),
    scanFile: inspectFile,
    inspectFile,
    shouldSyncFolderPath: vi.fn().mockReturnValue(true),
  } as unknown as LocalScanner;
  const token = decisionToken();
  const record: LocalDeleteDecisionV1 = {
    token: localDeleteDecisionRecordToken(token),
    paths: [deletedPath],
    planDigest: serializeLocalDeleteDecisionHashes([
      localDeleteDecisionPathHash(token, deletedPath),
    ]),
    createdAt: 1,
  };
  const settleLocalDeleteDecisions = vi.fn().mockResolvedValue(undefined);
  const state = makeActiveV2State(remoteEntries, baseEntries, {
    localDeleteDecisions: [record],
    settleLocalDeleteDecisions,
    removeLocalDeleteDecisionPaths: vi.fn().mockResolvedValue(undefined),
  });
  const liveRemoteEntry = {
    eTag: `etag-${deletedPath}`,
    cTag: `ctag-${deletedPath}`,
    size: 3,
    sha256Hash: hashA,
    driveId: `id-${deletedPath}`,
    parentId: scope.filesRootId,
    mtime: 1,
  };
  const oneDrive = makeMockOneDrive({
    // The incremental feed never reports the file again (the field shape: the
    // committed cursor is already past it), while a complete observation (no
    // delta token) still sees the live object.
    getDelta: vi.fn(async (_vaultName: string, deltaLink?: string) => ({
      value: [
        ...stablePaths,
        ...(input.cloudStillHasFile === true && deltaLink === undefined
          ? [deletedPath]
          : []),
      ].map((path) => driveItem(path, hashA, {
        id: `id-${path}`,
        eTag: `etag-${path}`,
      })),
      "@odata.deltaLink": "tok",
    })),
    getFileMetadata: vi.fn().mockResolvedValue(
      input.cloudStillHasFile === true ? liveRemoteEntry : null,
    ),
    getFileMetadataByPaths: vi.fn().mockResolvedValue(new Map()),
  });
  const executor = new SyncExecutor(
    oneDrive,
    scanner,
    state,
    "testVault",
  );
  return {
    executor,
    adapter,
    settleLocalDeleteDecisions,
    record,
    present,
    state,
    oneDrive,
  };
}

describe("local delete decision execution (S4)", () => {
  it("consumes the decision only after the delete checkpoint settles", async () => {
    const { executor, adapter, settleLocalDeleteDecisions, record, present } =
      makeHarness();
    const result = await executor.run("manual", {});

    expect(result).toMatchObject({
      success: true,
      deleted: 1,
      errors: 0,
    });
    expect(adapter.remove).toHaveBeenCalledWith(deletedPath);
    expect(present.has(deletedPath)).toBe(false);
    expect(settleLocalDeleteDecisions).toHaveBeenCalledWith([
      { token: record.token, path: deletedPath },
    ]);
  });

  it("keeps the decision when the local erase fails, so the next round can retry", async () => {
    const { executor, settleLocalDeleteDecisions, present } = makeHarness({
      removeFails: true,
    });
    const result = await executor.run("manual", {});

    expect(result.errors).toBeGreaterThan(0);
    expect(present.has(deletedPath)).toBe(true);
    expect(settleLocalDeleteDecisions).not.toHaveBeenCalled();
  });
});

// F56 (2026-12-13): the pending row's premise ("the cloud deleted this file")
// can be false while the committed index keeps saying so — a stale index never
// converges through ordinary syncing, so the guard used to fail the same row
// forever. The guard must (a) still refuse the local erase and (b) prove the
// contradiction so the bounded observation repair forces one complete remote
// snapshot, after which ordinary planning retires the row.
describe("delete-local when the cloud still holds the reviewed file (F56)", () => {
  it("keeps the local copy and records the stale-premise contradiction", async () => {
    const { executor, adapter, present, state } = makeHarness({
      cloudStillHasFile: true,
    });
    // The committed remote index lost a live entry: the cloud still holds it.
    await state.applyRemoteMutations([], [deletedPath]);

    const result = await executor.run("manual", {});

    expect(result.deleted).toBe(0);
    expect(result.errors).toBeGreaterThan(0);
    expect(adapter.remove).not.toHaveBeenCalled();
    expect(present.has(deletedPath)).toBe(true);
    expect(state.recordRemoteIdentityDispute).toHaveBeenCalledWith(
      expect.objectContaining({
        path: deletedPath,
        expectedRemoteId: `id-${deletedPath}`,
        observedRemoteId: `id-${deletedPath}`,
      }),
    );
  });

  it("converges through the bounded complete snapshot instead of looping", async () => {
    const { executor, present, oneDrive } = makeHarness({
      cloudStillHasFile: true,
    });
    const state = (executor as unknown as { state: ReturnType<typeof makeHarness>["state"] }).state;
    await state.applyRemoteMutations([], [deletedPath]);

    const first = await executor.run("manual", {});
    expect(first.errors).toBeGreaterThan(0);
    expect(present.has(deletedPath)).toBe(true);

    // Second round records the same tuple again; the third round claims the
    // one-shot complete snapshot.
    await executor.run("manual", {});
    const repaired = await executor.run("manual", {});

    const completeReads = (oneDrive.getDelta as unknown as {
      mock: { calls: Array<[string, string?]> };
    }).mock.calls.filter(([, deltaLink]) => deltaLink === undefined);
    expect(completeReads).toHaveLength(1);
    // After the complete observation the index holds the live file again, so
    // ordinary planning stops asking to erase the local copy.
    expect(repaired.deleted).toBe(0);
    expect(repaired.errors).toBe(0);
    expect(present.has(deletedPath)).toBe(true);
  });

  it("records the contradiction from the manual confirm-delete entry too", async () => {
    const harness = makeHarness({ cloudStillHasFile: true });
    const { state } = harness;
    // The live copy differs from the reviewed local file, so safe-subset
    // equality can't retire the row and the reviewed-version guard is the
    // branch that must record the contradiction.
    vi.mocked(harness.oneDrive.getFileMetadata).mockResolvedValue({
      eTag: `etag-${deletedPath}`,
      cTag: `ctag-${deletedPath}`,
      size: 4,
      sha256Hash: "b".repeat(64),
      driveId: `id-${deletedPath}`,
      parentId: scope.filesRootId,
      mtime: 1,
    } as never);
    await state.applyRemoteMutations([], [deletedPath]);
    const mutable = state as unknown as {
      pendingRemoteDeletes: Array<Record<string, unknown>>;
      removePendingDelete: (path: string) => Promise<void>;
    };
    mutable.pendingRemoteDeletes.push({
      type: SyncActionType.ConfirmLocalDelete,
      path: deletedPath,
      local: { path: deletedPath, hash: hashA, size: 3, mtime: 1, binary: false },
      reason: "reason.fileDeletedFromRemote",
      decisionToken: decisionToken(),
    });
    mutable.removePendingDelete = vi.fn(async (path: string) => {
      mutable.pendingRemoteDeletes = mutable.pendingRemoteDeletes.filter(
        (item) => item.path !== path,
      );
    });

    await harness.executor.confirmRemoteDelete(deletedPath, false);

    expect(harness.adapter.remove).not.toHaveBeenCalled();
    expect(harness.present.has(deletedPath)).toBe(true);
    expect(state.recordRemoteIdentityDispute).toHaveBeenCalledWith(
      expect.objectContaining({
        path: deletedPath,
        expectedRemoteId: `id-${deletedPath}`,
        observedRemoteId: `id-${deletedPath}`,
      }),
    );
  });
});
