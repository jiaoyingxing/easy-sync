import { describe, expect, it, vi } from "vitest";
import { TFile } from "obsidian";
import { sha256Hex } from "../src/crypto";
import { SyncActionType } from "../src/sync/types";
import type { LocalFileEntry, MutationIntent } from "../src/sync/types";
import type { LocalScanner } from "../src/sync/local-scanner";
import { SyncExecutor, type SyncResult } from "../src/sync/sync-executor";
import { projectRemoteIndexV2 } from "../src/sync/remote-index-v2";
import { isOrdinaryFileRecoveryRecord } from "../src/sync/conservative-reset-recovery";
import { installTestRound } from "./helpers/round-context";
import {
  emptyScanner,
  makeActiveV2State,
  makeMockAdapter,
  makeMockOneDrive,
  TEST_SYNC_SCOPE,
} from "./helpers/sync-safety-harness";

/**
 * A receiver that only proves the move through the legacy verification path
 * (`verify-move-local`, no sha / cTag / ledger evidence) and then finds that
 * the remote content advanced.
 *
 * The planner enqueues that verification only while the local file still
 * equals the committed anchor, so the proven difference is remote-side:
 * identity and the local common version are both known. The plan must follow
 * the remote path and carry the proven remote hash, the executor must align
 * the target bytes in the same action, and the resulting receipt must pass the
 * ordinary recovery gate and commit through the real reducer. Deferring
 * instead re-proved the same facts every round and never moved (the stuck
 * `identityMove.contentChanged` row in the 2026-12-07 report).
 */

const scope = { ...TEST_SYNC_SCOPE, accountId: "account-id" };
const size = 10;
const driveId = "file-moved-edited";
const parentId = scope.filesRootId;
const sourcePath = "old.md";
const targetPath = "new.md";

describe("identity move follows a moved+edited remote", () => {
  it("aligns, receipts and commits through the ordinary recovery contract", async () => {
    const anchorBytes = new Uint8Array(size).fill(1);
    const anchorHash = await sha256Hex(anchorBytes.slice(0).buffer);
    const remoteBytes = new Uint8Array(size).fill(7);
    // The planner's proven hash and the executor's read-back come from the
    // same bytes, so the payload gate accepts the aligned write.
    const remoteHash = await sha256Hex(remoteBytes.slice(0).buffer);
    const anchorBytes2 = anchorBytes;
    const liveContent = new Map<string, Uint8Array>([
      [sourcePath, anchorBytes2],
    ]);
    // A byte-storing adapter: the alignment chain writes to a temp path, reads
    // it back and only then commits, so a no-op mock would fail its own
    // read-back verification.
    const tempFiles = new Map<string, Uint8Array>();
    const vault = {
      adapter: makeMockAdapter({
        exists: vi.fn(async (path: string) =>
          tempFiles.has(path) || liveContent.has(path)),
        stat: vi.fn(async (path: string) => {
          const bytes = tempFiles.get(path) ?? liveContent.get(path);
          return bytes ? { size: bytes.byteLength, mtime: 1 } : null;
        }),
        readBinary: vi.fn(async (path: string) => {
          const bytes = tempFiles.get(path) ?? liveContent.get(path);
          if (!bytes) throw new Error(`missing ${path}`);
          return bytes.slice(0).buffer;
        }),
        writeBinary: vi.fn(async (path: string, content: ArrayBuffer) => {
          tempFiles.set(path, new Uint8Array(content.slice(0)));
        }),
        remove: vi.fn(async (path: string) => {
          tempFiles.delete(path);
        }),
        rename: vi.fn(async (from: string, to: string) => {
          const bytes = tempFiles.get(from) ?? liveContent.get(from);
          if (!bytes) throw new Error(`missing ${from}`);
          tempFiles.delete(from);
          liveContent.delete(from);
          liveContent.set(to, bytes);
          tempFiles.delete(to);
        }),
      }),
      getFiles: vi.fn().mockReturnValue([]),
      getName: vi.fn().mockReturnValue("testVault"),
      getAbstractFileByPath: vi.fn((path: string) =>
        liveContent.has(path) ? new TFile(path) : null),
      rename: vi.fn(async (_file: { path: string }, target: string) => {
        const content = liveContent.get(sourcePath);
        if (!content) throw new Error(`missing ${sourcePath}`);
        liveContent.delete(sourcePath);
        liveContent.set(target, content);
      }),
    };
    const scanner = {
      ...emptyScanner(),
      vault,
      inspectFile: vi.fn(async (path: string) => {
        const content = liveContent.get(path);
        if (!content) return { status: "missing" as const };
        const buffer = content.slice(0).buffer;
        return {
          status: "present" as const,
          entry: {
            path,
            hash: await sha256Hex(buffer),
            size: content.byteLength,
            mtime: 1,
            binary: true,
          },
        };
      }),
      shouldSyncPath: vi.fn().mockReturnValue(true),
      shouldSyncFolderPath: vi.fn().mockReturnValue(true),
    } as unknown as LocalScanner;
    const targetMetadata = {
      driveId,
      parentId,
      size,
      mtime: 1,
      eTag: "etag-moved-edited",
      cTag: "ctag-moved-edited",
      sha256Hash: remoteHash,
    };
    const onedrive = makeMockOneDrive({
      getFileMetadata: vi.fn(async (_vault: string, path: string) =>
        path === targetPath ? targetMetadata : null),
      downloadFile: vi.fn(async () => remoteBytes.slice(0).buffer),
    });
    const state = makeActiveV2State(
      [{
        path: sourcePath,
        driveId,
        parentId,
        size,
        mtime: 1,
        eTag: "etag-anchor",
        cTag: "ctag-anchor",
      }],
      [{ path: sourcePath, hash: anchorHash, size, eTag: "etag-anchor" }],
    );
    const executor = installTestRound(new SyncExecutor(
      onedrive,
      scanner,
      state,
      "testVault",
    ));
    (executor as unknown as { activeSyncScope: typeof scope })
      .activeSyncScope = scope;

    const item = {
      type: SyncActionType.MoveLocalFile,
      path: targetPath,
      renameFrom: sourcePath,
      local: {
        path: sourcePath,
        hash: anchorHash,
        size,
        mtime: 1,
        binary: true,
      } satisfies LocalFileEntry,
      // The planner carries the hash it proved, so alignment needs no
      // second read of the same bytes.
      remote: { ...targetMetadata, path: targetPath },
    };
    const outcome = await (executor as unknown as {
      executeMoveLocalFileItem(args: Record<string, unknown>): Promise<{
        executed: boolean;
        contentAlignedFromRemote?: boolean;
        baseRemoval?: string;
        baseUpsert?: { path: string; hash: string; size: number; eTag: string };
      }>;
    }).executeMoveLocalFileItem({
      item,
      result: {} as SyncResult,
      remoteUpserts: [],
      remoteDeletes: [],
      callbacks: {},
      operationEpoch: 0,
      factsChangedPolicy: "defer",
    });

    expect(outcome.executed).toBe(true);
    expect(outcome.contentAlignedFromRemote).toBe(true);
    expect(outcome.baseUpsert).toEqual({
      path: targetPath,
      hash: await sha256Hex(remoteBytes.slice(0).buffer),
      size,
      eTag: targetMetadata.eTag,
    });
    // The aligned bytes — the remote version — are what now sits on disk.
    expect([...(liveContent.get(targetPath) ?? [])]).toEqual([...remoteBytes]);

    const operationId = "op-move-follow-remote";
    const intent: MutationIntent = {
      version: 1,
      operationId,
      planRevision: 1,
      scope,
      action: "moveLocal",
      path: targetPath,
      sourcePath,
      expectedLocal: { exists: true, hash: anchorHash, size },
      expectedRemote: {
        exists: true,
        driveId,
        eTag: targetMetadata.eTag,
        size,
        sha256Hash: remoteHash,
      },
      createdAt: 1,
    };
    const receipt = {
      version: 1 as const,
      operationId,
      completedAt: 2,
      checkpoint: {
        baseUpserts: [outcome.baseUpsert!],
        baseRemovals: [outcome.baseRemoval!],
        remoteUpserts: [{ ...targetMetadata, path: targetPath }],
        remoteDeletes: [sourcePath],
        pendingConflictRemovals: [],
        pendingDeleteRemovals: [],
        contentAlignedFromRemote: true,
      },
    };
    // The ordinary recovery gate accepts exactly this aligned shape: the base
    // is the aligned bytes and the remote entry is the post-move object.
    expect(isOrdinaryFileRecoveryRecord({ intent, receipt }, scope)).toBe(true);
    // A checkpoint whose base is the PRE-move local bytes while the remote
    // carries different content is unreceiptable — the marker is what proves
    // the execution chain aligned the target, so it cannot be dropped.
    expect(isOrdinaryFileRecoveryRecord({
      intent,
      receipt: {
        ...receipt,
        checkpoint: {
          ...receipt.checkpoint,
          baseUpserts: [{
            path: targetPath,
            hash: anchorHash,
            size,
            eTag: targetMetadata.eTag,
          }],
          contentAlignedFromRemote: undefined,
        },
      },
    }, scope)).toBe(false);

    await state.beginMutationIntent(intent);
    await state.recordMutationReceipt(receipt);
    await state.commitMutationCheckpoint(operationId);

    expect(state.mutationLedger).toEqual([]);
    const committed = state.getCommittedV2Envelope()!;
    expect(projectRemoteIndexV2(committed.remoteIndex).get(driveId))
      .toBe(targetPath);
    expect(Object.values(committed.anchors.byAnchorId)).toMatchObject([{
      remoteId: driveId,
      lastPath: targetPath,
      contentHash: outcome.baseUpsert!.hash,
    }]);
  });
});

describe("remote pure move while the local copy was edited", () => {
  /**
   * The local side edited its copy in place; the cloud only moved the same
   * identity (its bytes still equal the anchor). Both answers are unique, so
   * the move is followed and the edit must reach the cloud — never the other
   * way round: the unedited cloud copy must never overwrite the edit.
   */
  it("follows the move and uploads the local edit instead of aligning over it", async () => {
    const anchorBytes = new Uint8Array(size).fill(1);
    const anchorHash = await sha256Hex(anchorBytes.slice(0).buffer);
    const editedBytes = new Uint8Array(size).fill(3);
    const editedHash = await sha256Hex(editedBytes.slice(0).buffer);
    const liveContent = new Map<string, Uint8Array>([[sourcePath, editedBytes]]);
    const tempFiles = new Map<string, Uint8Array>();
    const vault = {
      adapter: makeMockAdapter({
        exists: vi.fn(async (path: string) =>
          tempFiles.has(path) || liveContent.has(path)),
        stat: vi.fn(async (path: string) => {
          const bytes = tempFiles.get(path) ?? liveContent.get(path);
          return bytes ? { size: bytes.byteLength, mtime: 1 } : null;
        }),
        readBinary: vi.fn(async (path: string) => {
          const bytes = tempFiles.get(path) ?? liveContent.get(path);
          if (!bytes) throw new Error(`missing ${path}`);
          return bytes.slice(0).buffer;
        }),
        writeBinary: vi.fn(async (path: string, content: ArrayBuffer) => {
          tempFiles.set(path, new Uint8Array(content.slice(0)));
        }),
        remove: vi.fn(async (path: string) => {
          tempFiles.delete(path);
        }),
      }),
      getFiles: vi.fn().mockReturnValue([]),
      getName: vi.fn().mockReturnValue("testVault"),
      getAbstractFileByPath: vi.fn((path: string) =>
        liveContent.has(path) ? new TFile(path) : null),
      rename: vi.fn(async (_file: { path: string }, target: string) => {
        const content = liveContent.get(sourcePath);
        if (!content) throw new Error(`missing ${sourcePath}`);
        liveContent.delete(sourcePath);
        liveContent.set(target, content);
      }),
    };
    const scanner = {
      ...emptyScanner(),
      vault,
      inspectFile: vi.fn(async (path: string) => {
        const content = liveContent.get(path);
        if (!content) return { status: "missing" as const };
        return {
          status: "present" as const,
          entry: {
            path,
            hash: await sha256Hex(content.slice(0).buffer),
            size: content.byteLength,
            mtime: 1,
            binary: true,
          },
        };
      }),
      shouldSyncPath: vi.fn().mockReturnValue(true),
      shouldSyncFolderPath: vi.fn().mockReturnValue(true),
    } as unknown as LocalScanner;
    // The cloud object still carries the ANCHOR's bytes: a pure move.
    const targetMetadata = {
      driveId,
      parentId,
      size,
      mtime: 1,
      eTag: "etag-pure-move",
      cTag: "ctag-anchor",
      sha256Hash: anchorHash,
    };
    let uploadedBytes: ArrayBuffer | null = null;
    const onedrive = makeMockOneDrive({
      getFileMetadata: vi.fn(async (_vault: string, path: string) =>
        path === targetPath ? targetMetadata : null),
      uploadFile: vi.fn(async (
        _vault: string, _path: string, content: ArrayBuffer,
      ) => {
        uploadedBytes = content;
        return {
          id: driveId,
          eTag: "etag-after-upload",
          size: content.byteLength,
          sha256Hash: editedHash,
        };
      }),
      // The alignment channel must never run for an edited local copy.
      downloadFile: vi.fn(async () => {
        throw new Error("must not download over a local edit");
      }),
    });
    const state = makeActiveV2State(
      [{
        path: sourcePath,
        driveId,
        parentId,
        size,
        mtime: 1,
        eTag: "etag-anchor",
        cTag: "ctag-anchor",
      }],
      [{ path: sourcePath, hash: anchorHash, size, eTag: "etag-anchor" }],
    );
    const executor = installTestRound(new SyncExecutor(
      onedrive,
      scanner,
      state,
      "testVault",
    ));
    (executor as unknown as { activeSyncScope: typeof scope })
      .activeSyncScope = scope;

    const outcome = await (executor as unknown as {
      executeMoveLocalFileItem(args: Record<string, unknown>): Promise<{
        executed: boolean;
        contentAlignedFromRemote?: boolean;
        baseRemoval?: string;
        baseUpsert?: { path: string; hash: string; size: number; eTag: string };
      }>;
    }).executeMoveLocalFileItem({
      item: {
        type: SyncActionType.MoveLocalFile,
        path: targetPath,
        renameFrom: sourcePath,
        local: {
          path: sourcePath,
          hash: editedHash,
          size,
          mtime: 1,
          binary: true,
        } satisfies LocalFileEntry,
        remote: { ...targetMetadata, path: targetPath },
      },
      result: {} as SyncResult,
      remoteUpserts: [],
      remoteDeletes: [],
      callbacks: {},
      operationEpoch: 0,
      factsChangedPolicy: "defer",
    });

    expect(outcome.executed).toBe(true);
    // The edit was NOT replaced by the cloud copy, and nothing was aligned.
    expect(outcome.contentAlignedFromRemote).toBeUndefined();
    expect([...(liveContent.get(targetPath) ?? [])]).toEqual([...editedBytes]);
    expect(uploadedBytes).toBeNull();
    // The base records the ANCHOR's content, not the edit: the cloud still
    // holds the unedited bytes, so the ordinary same-path decision next round
    // sees "local changed, remote unchanged" and uploads the edit. Recording
    // the edited hash here would claim a common version the cloud never got and
    // silently strand the edit forever.
    expect(outcome.baseUpsert).toEqual({
      path: targetPath,
      hash: anchorHash,
      size,
      eTag: targetMetadata.eTag,
    });
  });
});

describe("committedAnchorContentFor", () => {
  // The F46 recovery path reads the committed anchor by remote identity, not by
  // path: a followed move changes the path, while the anchor stays keyed by the
  // cloud id. Nothing else may stand in for that anchor.
  it("returns the anchor content of the given remote identity only", async () => {
    const { committedAnchorContentFor } = await import(
      "../src/sync/identity-rename-v2"
    );
    const envelope = {
      anchors: {
        schemaVersion: 2,
        byAnchorId: {
          "anchor-a": { remoteId: "remote-a", contentHash: "hash-a", size: 10 },
          "anchor-b": { remoteId: "remote-b", contentHash: "hash-b", size: 20 },
        },
      },
    } as unknown as Parameters<typeof committedAnchorContentFor>[0]["envelope"];

    expect(committedAnchorContentFor({ envelope, driveId: "remote-b" }))
      .toEqual({ hash: "hash-b", size: 20 });
    expect(committedAnchorContentFor({ envelope, driveId: "remote-missing" }))
      .toBeUndefined();
    expect(committedAnchorContentFor({ envelope: null, driveId: "remote-a" }))
      .toBeUndefined();
    expect(committedAnchorContentFor({ envelope, driveId: undefined }))
      .toBeUndefined();
  });
});
