import { describe, expect, it, vi } from "vitest";
import { SyncExecutor } from "../src/sync/sync-executor";
import {
  ONEDRIVE_CAPABILITIES,
  ONEDRIVE_PROVIDER_PROFILE,
} from "../src/onedrive/capabilities";

/**
 * `run()` sets the running gate before its main try/finally. A failure in the
 * pre-try preamble must not leave the executor permanently busy: the gate and
 * every resource acquired before the failure have to be released, and the
 * round must surface as an ordinary failed SyncResult (the same shape the main
 * catch returns for unexpected failures).
 */
function makeExecutor(options: {
  state?: Record<string, unknown>;
  provider?: Record<string, unknown>;
  diag?: Record<string, unknown>;
} = {}) {
  const provider = {
    capabilities: ONEDRIVE_CAPABILITIES,
    profile: ONEDRIVE_PROVIDER_PROFILE,
    setAbortSignal: vi.fn(),
    finishRunMetrics: vi.fn().mockReturnValue(null),
    resetDownloadStrategy: vi.fn(),
    beginRunMetrics: vi.fn(),
    ...options.provider,
  };
  const state = {
    legacyAutoSyncAllowed: true,
    isV2StateActive: false,
    mutationLedger: [],
    readPublic113MigrationInput: vi.fn().mockRejectedValue(
      new Error("prestart read failed"),
    ),
    ...options.state,
  };
  const progressStore = { finish: vi.fn() };
  const i18n = {
    t: (key: string, params?: Record<string, string | number>) =>
      params?.message ? `${key}:${params.message}` : key,
  };
  const executor = new SyncExecutor(
    provider as never,
    {} as never,
    state as never,
    "testVault",
    i18n as never,
    progressStore as never,
    options.diag as never,
  );
  return { executor, provider, state, progressStore };
}

function internals(executor: SyncExecutor): {
  cancelController: AbortController | null;
} {
  return executor as unknown as { cancelController: AbortController | null };
}

describe("SyncExecutor pre-start failure", () => {
  it("returns a failed result and releases the running gate when the preamble rejects", async () => {
    const { executor, provider, progressStore } = makeExecutor();

    let result: Awaited<ReturnType<SyncExecutor["run"]>> | undefined;
    let rejection: unknown;
    try {
      result = await executor.run("manual");
    } catch (error) {
      rejection = error;
    }

    // The gate assertion comes first so the original leak is the visible red.
    expect(executor.isRunning).toBe(false);
    expect(internals(executor).cancelController).toBeNull();
    expect(rejection).toBeUndefined();
    expect(result?.success).toBe(false);
    expect(result?.errors).toBeGreaterThanOrEqual(1);
    expect(result?.message).toContain("prestart read failed");
    expect(provider.setAbortSignal).toHaveBeenLastCalledWith(null);
    // The read rejected before metrics collection began, so there is nothing
    // to finish; the later-started-metrics case is covered below.
    expect(provider.finishRunMetrics).not.toHaveBeenCalled();
    expect(progressStore.finish).toHaveBeenCalledOnce();

    // A later round must be admitted; it fails for the same injected reason,
    // which proves the gate is not stuck.
    const second = await executor.run("manual");
    expect(second.success).toBe(false);
  });

  it("releases the gate when a synchronous preamble hook throws", async () => {
    const { executor } = makeExecutor({
      provider: {
        fastPath: {
          applyIdentityObservation: vi.fn(() => {
            throw new Error("prestart hook failed");
          }),
        },
      },
    });

    let result: Awaited<ReturnType<SyncExecutor["run"]>> | undefined;
    let rejection: unknown;
    try {
      result = await executor.run("manual");
    } catch (error) {
      rejection = error;
    }

    expect(executor.isRunning).toBe(false);
    expect(internals(executor).cancelController).toBeNull();
    expect(rejection).toBeUndefined();
    expect(result?.success).toBe(false);
    expect(result?.message).toContain("prestart hook failed");
  });

  it("finishes run metrics when a later preamble step throws", async () => {
    const { executor, provider } = makeExecutor({
      state: {
        readPublic113MigrationInput: vi.fn().mockResolvedValue(null),
      },
      diag: {
        isEnabled: vi.fn(() => true),
        error: vi.fn(),
        log: vi.fn(),
        warn: vi.fn(),
      },
      provider: {
        beginRunMetrics: vi.fn(() => {
          throw new Error("metrics begin failed");
        }),
      },
    });

    let result: Awaited<ReturnType<SyncExecutor["run"]>> | undefined;
    let rejection: unknown;
    try {
      result = await executor.run("manual");
    } catch (error) {
      rejection = error;
    }

    expect(executor.isRunning).toBe(false);
    expect(rejection).toBeUndefined();
    expect(result?.success).toBe(false);
    expect(result?.message).toContain("metrics begin failed");
    expect(provider.finishRunMetrics).toHaveBeenCalledOnce();
  });
});
