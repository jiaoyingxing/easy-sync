import { describe, expect, it, vi } from "vitest";
import { TFile } from "obsidian";
import { sha256Hex } from "../src/crypto";
import { SyncActionType } from "../src/sync/types";
import type { LocalFileEntry } from "../src/sync/types";
import type { LocalScanner } from "../src/sync/local-scanner";
import { SyncExecutor, type SyncResult } from "../src/sync/sync-executor";
import { installTestRound } from "./helpers/round-context";
import {
  emptyScanner,
  makeActiveV2State,
  makeMockAdapter,
  makeMockOneDrive,
  TEST_SYNC_SCOPE,
} from "./helpers/sync-safety-harness";

/**
 * Shape ①: the cloud moved the identity WITHOUT touching its bytes, while this
 * device edited its copy in place.
 *
 * Both answers are unique (the new position; the edit as the only new content),
 * so the executor must follow the move and record the ANCHOR's content as the
 * base — never the edited hash. Recording the edit would claim a common version
 * the cloud never received, and the next ordinary same-path round would then
 * see `local == base == remote` and silently skip the upload (2026-12-09 field
 * report on Android: the edited file sat at 40 B while the cloud stayed at 15 B,
 * no pending indicator, forever).
 */

const scope = { ...TEST_SYNC_SCOPE, accountId: "account-id" };
const anchorSize = 15;
const editedSize = 40;
const driveId = "file-pure-move-local-edit";
const parentId = scope.filesRootId;
const sourcePath = "old.md";
const targetPath = "new.md";

describe("identity move with a local edit and a pure remote move", () => {
  it("records the anchor content as the base so the edit uploads next round", async () => {
    const anchorBytes = new Uint8Array(anchorSize).fill(1);
    const anchorHash = await sha256Hex(anchorBytes.slice(0).buffer);
    const editedBytes = new Uint8Array(editedSize).fill(9);
    const editedHash = await sha256Hex(editedBytes.slice(0).buffer);
    // The cloud still holds the anchor's bytes; only the path changed.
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
    // The moved-to path still answers with the anchor bytes: a pure move.
    const targetMetadata = {
      driveId,
      parentId,
      size: anchorSize,
      mtime: 1,
      eTag: "etag-moved",
      cTag: "ctag-anchor",
      sha256Hash: anchorHash,
    };
    const onedrive = makeMockOneDrive({
      getFileMetadata: vi.fn(async (_vault: string, path: string) =>
        path === targetPath ? targetMetadata : null),
      downloadFile: vi.fn(async () => anchorBytes.slice(0).buffer),
    });
    const state = makeActiveV2State(
      [{
        path: sourcePath,
        driveId,
        parentId,
        size: anchorSize,
        mtime: 1,
        eTag: "etag-anchor",
        cTag: "ctag-anchor",
      }],
      [{ path: sourcePath, hash: anchorHash, size: anchorSize, eTag: "etag-anchor" }],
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
        hash: editedHash,
        size: editedSize,
        mtime: 1,
        binary: true,
      } satisfies LocalFileEntry,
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
    // A local edit is NEVER aligned over: that would destroy the user's bytes.
    expect(outcome.contentAlignedFromRemote).toBeUndefined();
    expect(outcome.baseRemoval).toBe(sourcePath);
    // The base must describe the cloud's version (the anchor), not the edit.
    // Recording the edited hash claims a common version the cloud never got,
    // and the next round silently skips the upload.
    expect(outcome.baseUpsert).toEqual({
      path: targetPath,
      hash: anchorHash,
      size: anchorSize,
      eTag: targetMetadata.eTag,
    });
    // The edited bytes survive the move untouched.
    expect([...(liveContent.get(targetPath) ?? [])]).toEqual([...editedBytes]);
  });
});
