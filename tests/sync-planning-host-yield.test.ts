import { describe, expect, it, vi } from "vitest";
import { SyncExecutor } from "../src/sync/sync-executor";
import { yieldToHost } from "../src/obsidian-compat";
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
 * The planning phase of a sync round is pure computation chained through
 * resolved promises. Without a host yield it runs as one macrotask: a real
 * host measured a 124 ms long task for a 219-file vault, growing with every
 * file, during which Obsidian cannot paint, type or scroll. `yieldToHost` is
 * the macrotask boundary the executor now takes between the convergence passes
 * and before the plan build / finalize steps.
 *
 * A self-reposting MessageChannel heartbeat counts macrotask boundaries: it
 * runs once between every two consecutive tasks of the round, so the count
 * stays flat across a microtask-only chain and advances by one across a real
 * yield. That makes "the host got a chance to run in between" observable
 * in-process without peeking at executor privates: passes are observed on the
 * state double (the public StateManager API the executor calls), steps through
 * the progress callback and the diagnostic log.
 */
function startTurnCounter(): { turns: () => number; stop: () => void } {
  let count = 0;
  let running = true;
  const channel = new MessageChannel();
  channel.port1.onmessage = () => {
    if (!running) return;
    count += 1;
    channel.port2.postMessage(null);
  };
  channel.port2.postMessage(null);
  return {
    turns: () => count,
    stop: () => {
      running = false;
      channel.port1.close();
      channel.port2.close();
    },
  };
}

describe("yieldToHost", () => {
  it("resumes only after a task that was already waiting ran", async () => {
    const order: string[] = [];
    const queued = new MessageChannel();
    queued.port1.onmessage = () => {
      order.push("queued-before-yield");
      queued.port1.close();
      queued.port2.close();
    };
    queued.port2.postMessage(null);
    await yieldToHost();
    order.push("after-yield");
    expect(order).toEqual(["queued-before-yield", "after-yield"]);
  });

  it("still yields on a host without MessageChannel (zero-delay timer fallback)", async () => {
    vi.stubGlobal("MessageChannel", undefined);
    try {
      const order: string[] = [];
      setTimeout(() => order.push("queued-before-yield"), 0);
      await yieldToHost();
      order.push("after-yield");
      expect(order).toEqual(["queued-before-yield", "after-yield"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("planning yields the UI thread between its steps", () => {
  const FILES = 12;
  const hashOf = (index: number): string => index.toString(16).padStart(8, "0").repeat(8);
  const remote: RemoteFileEntry[] = [];
  const base: BaseFileEntry[] = [];
  const local: LocalFileEntry[] = [];
  for (let index = 0; index < FILES; index += 1) {
    const path = `笔记-${String(index + 1).padStart(2, "0")}.md`;
    const hash = hashOf(index);
    remote.push({
      path,
      driveId: `file-yield-${index}`,
      parentId: TEST_SYNC_SCOPE.filesRootId,
      size: 100 + index,
      mtime: 1,
      eTag: `"etag-yield-${index}"`,
      cTag: `"ctag-yield-${index}"`,
      sha256Hash: hash,
    });
    base.push({ path, hash, size: 100 + index, eTag: `"etag-yield-${index}"` });
    local.push({ path, hash, size: 100 + index, mtime: 1, binary: false });
  }

  it("a zero-change round turns the event loop between passes and before the plan is built and finalized", async () => {
    const state = makeActiveV2State(remote, base) as unknown as Record<string, unknown>;
    const counter = startTurnCounter();
    // The two convergence passes the shape harness implements for real.
    const passTurns: Record<string, number> = {};
    for (const name of ["retireDeadFolderFacts", "convergeSamePathFolderReplacements"]) {
      const original = state[name] as (...args: unknown[]) => Promise<unknown>;
      state[name] = async (...args: unknown[]) => {
        passTurns[name] = counter.turns();
        return original.apply(state, args);
      };
    }
    const progress: Array<[number, string]> = [];
    const logs: Array<[number, string]> = [];
    const scanner = {
      vault: {
        adapter: makeMockAdapter(),
        getFiles: vi.fn().mockReturnValue([]),
        getName: vi.fn().mockReturnValue("testVault"),
      },
      scanAll: vi.fn().mockResolvedValue({
        entries: local,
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
      inspectFile: vi.fn(async (path: string) => ({
        status: "present",
        entry: local.find((entry) => entry.path === path),
      })),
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
      state as never,
      "testVault",
      undefined,
      undefined,
      {
        log: (_category: unknown, message: unknown) => {
          logs.push([counter.turns(), String(message)]);
        },
        warn: () => undefined,
        error: () => undefined,
        isEnabled: () => true,
      } as never,
    );

    let result: Awaited<ReturnType<typeof executor.run>>;
    try {
      result = await executor.run("manual", {
        onProgress: (...args: unknown[]) => {
          progress.push([counter.turns(), String(args[2])]);
        },
      } as never);
    } finally {
      counter.stop();
    }

    expect(result.errors).toBe(0);
    expect(result.success).toBe(true);
    expect(result.uploaded + result.downloaded + result.deleted).toBe(0);

    // Both harness passes really ran, and the loop turned in between: each
    // convergence pass starts on a fresh macrotask.
    expect(passTurns.retireDeadFolderFacts).toBeDefined();
    expect(passTurns.convergeSamePathFolderReplacements).toBeDefined();
    expect(passTurns.convergeSamePathFolderReplacements)
      .toBeGreaterThan(passTurns.retireDeadFolderFacts);

    // Planning entry → plan build: nine convergence passes plus the yield
    // before the plan build each take one turn.
    const preparingAt = progress.find(([, message]) => message === "progress.preparingRecords")?.[0];
    const generatingAt = progress.find(([, message]) => message === "progress.generatingPlan")?.[0];
    expect(preparingAt).toBeDefined();
    expect(generatingAt).toBeDefined();
    expect(generatingAt! - preparingAt!).toBeGreaterThanOrEqual(10);

    // Plan built → round end: the finalize step starts on a fresh macrotask.
    const generatedAt = logs.find(([, message]) => message.startsWith("plan generated"))?.[0];
    expect(generatedAt).toBeDefined();
    expect(counter.turns() - generatedAt!).toBeGreaterThanOrEqual(1);
  }, 30_000);
});
