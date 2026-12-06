import { describe, expect, it, vi } from "vitest";
import { SyncExecutor } from "../src/sync/sync-executor";
import { makeMemoryState, makeMockOneDrive } from "./helpers/sync-safety-harness";

/**
 * A cleanup failure after the round body must not leave the executor busy.
 *
 * `finishRound` runs in `run()`'s inner finally. Its release block used to sit
 * after every observable cleanup call, so a throwing `finishRunMetrics` /
 * diagnostics hook propagated out with `running === true`; every later round
 * and side action was rejected until plugin reload.
 */
async function makeExecutor(options: {
  finishRunMetrics?: () => void;
} = {}) {
  const provider = makeMockOneDrive({
    beginRunMetrics: vi.fn(),
    finishRunMetrics: vi.fn(
      options.finishRunMetrics ?? (() => { throw new Error("cleanup metrics failed"); }),
    ),
  });
  const state = await makeMemoryState();
  const diag = {
    isEnabled: vi.fn(() => true),
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  const progressStore = {
    finish: vi.fn(),
    setPhase: vi.fn(),
    setPhaseMetric: vi.fn(),
  };
  const scanner = {
    vault: {
      adapter: {
        read: vi.fn().mockResolvedValue(""),
        write: vi.fn().mockResolvedValue(undefined),
        readBinary: vi.fn().mockResolvedValue(new ArrayBuffer(0)),
        writeBinary: vi.fn().mockResolvedValue(undefined),
        stat: vi.fn().mockResolvedValue(null),
        list: vi.fn().mockResolvedValue({ files: [], folders: [] }),
        exists: vi.fn().mockResolvedValue(false),
        mkdir: vi.fn().mockResolvedValue(undefined),
        remove: vi.fn().mockResolvedValue(undefined),
        rename: vi.fn().mockResolvedValue(undefined),
      },
      getFiles: vi.fn().mockReturnValue([]),
      getName: vi.fn().mockReturnValue("testVault"),
      configDir: ".obsidian",
    },
    scanAll: vi.fn().mockResolvedValue({
      entries: [],
      folders: [],
      folderScanComplete: true,
      skippedLarge: [],
      failedPaths: [],
      skippedCount: 0,
      complete: true,
    }),
    scanFile: vi.fn().mockResolvedValue(null),
    inspectFile: vi.fn().mockResolvedValue({ status: "missing" }),
    shouldSyncFolderPath: vi.fn().mockReturnValue(true),
  };
  const i18n = {
    t: (key: string, params?: Record<string, string | number>) =>
      params?.message ? `${key}:${params.message}` : key,
  };
  const executor = new SyncExecutor(
    provider,
    scanner as never,
    state,
    "testVault",
    i18n as never,
    progressStore as never,
    diag as never,
  );
  return { executor, provider, diag };
}

function internals(executor: SyncExecutor): {
  cancelController: AbortController | null;
} {
  return executor as unknown as { cancelController: AbortController | null };
}

describe("SyncExecutor finish cleanup failure", () => {
  it("releases the running gate when finishRound cleanup throws", async () => {
    const { executor, provider, diag } = await makeExecutor();

    let firstRejection: unknown;
    let firstResult: Awaited<ReturnType<SyncExecutor["run"]>> | undefined;
    try {
      firstResult = await executor.run("manual");
    } catch (error) {
      firstRejection = error;
    }

    // The gate assertion comes first so the original leak is the visible red.
    expect(executor.isRunning).toBe(false);
    expect(internals(executor).cancelController).toBeNull();
    // The injected cleanup failure must not become a run rejection.
    expect(firstRejection).toBeUndefined();
    expect(firstResult).toBeDefined();
    expect(diag.error).toHaveBeenCalledWith(
      "execute",
      "round cleanup failed after release",
      expect.anything(),
    );

    // A later round must be admitted instead of being rejected as already
    // running. The injected cleanup failure is removed so it can run normally.
    vi.mocked(provider.finishRunMetrics).mockImplementation(() => null as never);
    const second = await executor.run("manual");
    expect(second.message).not.toBe("result.alreadyRunning");
    expect(executor.isRunning).toBe(false);
  });
});
