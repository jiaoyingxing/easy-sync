import { describe, expect, it, vi } from "vitest";
import { SyncExecutor } from "../src/sync/sync-executor";
import type { LocalScanner } from "../src/sync/local-scanner";
import type {
  BaseFileEntry,
  LocalFileEntry,
  RemoteFileEntry,
} from "../src/sync/types";
import {
  makeActiveV2State,
  makeMockAdapter,
  makeMockOneDrive,
  TEST_SYNC_SCOPE,
} from "./helpers/sync-safety-harness";

/**
 * Knife 1e reads the committed V2 envelope through the live read-only view
 * (`readPlanningCommittedEnvelope` → `peekCommittedV2Envelope`) instead of a
 * detached clone, and knife 1b caches the remote path projection by committed
 * index object identity. Both contracts rely on "committed planning inputs are
 * never mutated in place". This guard makes that contract executable: the
 * envelope handed to the round is deep-frozen, so any in-place write throws.
 */
function deepFreeze(value: unknown): void {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) {
    return;
  }
  if (value instanceof Map || value instanceof Set) return;
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreeze(child);
  }
  Object.freeze(value);
}

describe("planning never mutates the committed envelope", () => {
  const hash = "a".repeat(64);
  const path = "笔记-甲.md";
  const remote: RemoteFileEntry = {
    path,
    driveId: "file-readonly-1",
    parentId: TEST_SYNC_SCOPE.filesRootId,
    size: 10,
    mtime: 1,
    eTag: "etag-readonly-1",
    cTag: "ctag-readonly-1",
    sha256Hash: hash,
  };
  const base: BaseFileEntry = { path, hash, size: 10, eTag: "etag-readonly-1" };
  const local: LocalFileEntry = {
    path,
    hash,
    size: 10,
    mtime: 1,
    binary: false,
  };

  it("runs a zero-change round against a deep-frozen committed envelope", async () => {
    const state = makeActiveV2State([remote], [base]);
    const liveEnvelope = (
      state as unknown as {
        peekCommittedV2Envelope?: () => unknown;
      }
    ).peekCommittedV2Envelope?.();
    expect(liveEnvelope).toBeTruthy();
    deepFreeze(liveEnvelope);
    expect(Object.isFrozen(liveEnvelope)).toBe(true);

    const scanner = {
      vault: {
        adapter: makeMockAdapter(),
        getFiles: vi.fn().mockReturnValue([]),
        getName: vi.fn().mockReturnValue("testVault"),
      },
      scanAll: vi.fn().mockResolvedValue({
        entries: [local],
        folders: [],
        folderScanComplete: true,
        folderScanFailures: [],
        skippedLarge: [],
        failedPaths: [],
        failedFolders: [],
        skippedCount: 0,
        complete: true,
      }),
      scanFile: vi.fn().mockResolvedValue(null),
      inspectFile: vi.fn(async () => ({ status: "present", entry: local })),
      shouldSyncPath: vi.fn().mockReturnValue(true),
      shouldSyncFolderPath: vi.fn().mockReturnValue(true),
    } as unknown as LocalScanner;
    const provider = makeMockOneDrive({
      startRunMetrics: vi.fn(),
      beginRunMetrics: vi.fn(),
      finishRunMetrics: vi.fn().mockReturnValue(null),
    });
    const executor = new SyncExecutor(
      provider,
      scanner,
      state,
      "testVault",
    );

    const result = await executor.run("manual", {});

    expect(result.errors).toBe(0);
    expect(result.success).toBe(true);
    expect(result.uploaded).toBe(0);
    expect(result.downloaded).toBe(0);
    expect(result.deleted).toBe(0);
    expect(result.conflicts).toBe(0);
    // Nothing above may have written into the frozen envelope; a mutation
    // attempt would have thrown inside the round (strict mode) or failed the
    // validation of the committed snapshot.
    expect(Object.isFrozen(liveEnvelope)).toBe(true);
  }, 30_000);
});
