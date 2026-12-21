// S2 刀 1a：每次下载的「主动换源」取消分类（2026-12-12）。
//
// 现役下载瀑布的取消只有整轮一种：那个信号表示「宿主要走了」。刀 1a 给它加一个
// 每下载一个的旁路信号，并让瀑布在四个 tier 的失败处理前先认「这是我自己要换源」，
// 于是主动取消既不会被当成宿主掐断（那会换 requestUrl 把整份文件重下一次），
// 也不会被记成端点故障（那会让本轮后续文件全部绕开 CDN）。
//
// 这两条正是第二刀「换乘」能不能安全接上的前提，所以在此钉住。

import { describe, expect, it, vi } from "vitest";
import * as obsidian from "obsidian";
import { OneDriveClient } from "../src/onedrive/client";
import {
  combineAbortSignals,
  combineAbortSignalsDisposable,
  createDownloadSwitchControl,
} from "../src/onedrive/download-cancel";

const MIB = 1024 * 1024;
const TEMP = ".easy-sync/tmp/big.part";

function abortError(): Error {
  return Object.assign(new Error("AbortError"), { name: "AbortError" });
}

function adapter(): Record<string, ReturnType<typeof vi.fn>> {
  return {
    writeBinary: vi.fn(async () => undefined),
    appendBinary: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
  };
}

function replaceWindow(value: unknown): () => void {
  const original = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = value;
  return () => {
    if (original === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = original;
    }
  };
}

describe("download switch control", () => {
  it("marks and aborts exactly once", () => {
    const control = createDownloadSwitchControl();
    expect(control.requested).toBe(false);
    expect(control.signal.aborted).toBe(false);

    control.requestSwitch();
    control.requestSwitch();

    expect(control.requested).toBe(true);
    expect(control.signal.aborted).toBe(true);
    expect(control.activeTier).toBeNull();
  });

  it("records the active tier and whether it can be interrupted", () => {
    const control = createDownloadSwitchControl();
    control.setTier("downloadUrl", true);
    expect(control.activeTier).toBe("downloadUrl");
    expect(control.switchable).toBe(true);
    control.setTier("contentFallback", false);
    expect(control.activeTier).toBe("contentFallback");
    expect(control.switchable).toBe(false);
  });

  it("keeps the round signal object when there is no local signal", () => {
    const round = new AbortController();
    expect(combineAbortSignals(round.signal, null)).toBe(round.signal);
    const local = new AbortController();
    expect(combineAbortSignals(null, local.signal)).toBe(local.signal);
  });

  it("aborts the combined signal when either side aborts", () => {
    const round = new AbortController();
    const local = new AbortController();
    const combined = combineAbortSignals(round.signal, local.signal);
    expect(combined?.aborted).toBe(false);
    local.abort();
    expect(combined?.aborted).toBe(true);

    const round2 = new AbortController();
    const local2 = new AbortController();
    const combined2 = combineAbortSignals(round2.signal, local2.signal);
    round2.abort();
    expect(combined2?.aborted).toBe(true);
  });

  it("removes the listeners it added to the long-lived round signal on dispose", () => {
    // P3: the round signal lives for the whole round, so every download that
    // combined a per-download switch signal used to leave one abort listener
    // behind. The disposable combiner must remove both listeners when the
    // download settles, without aborting anything by itself.
    const makeSignal = () => {
      const listeners = new Set<() => void>();
      return {
        aborted: false,
        listeners,
        added: 0,
        removed: 0,
        addEventListener(_type: string, listener: () => void) {
          this.added += 1;
          listeners.add(listener);
        },
        removeEventListener(_type: string, listener: () => void) {
          this.removed += 1;
          listeners.delete(listener);
        },
        abort() {
          this.aborted = true;
          for (const listener of [...listeners]) listener();
        },
      };
    };
    const round = makeSignal();
    const local = makeSignal();
    const combined = combineAbortSignalsDisposable(
      round as unknown as AbortSignal,
      local as unknown as AbortSignal,
    );
    expect(round.added).toBe(1);
    expect(local.added).toBe(1);
    expect(combined.signal.aborted).toBe(false);

    combined.dispose();
    expect(round.removed).toBe(1);
    expect(local.removed).toBe(1);
    expect(round.listeners.size).toBe(0);
    expect(local.listeners.size).toBe(0);
    expect(combined.signal.aborted).toBe(false);

    // A round abort after dispose no longer reaches the settled download.
    round.abort();
    expect(combined.signal.aborted).toBe(false);
  });
});

describe("OneDrive download waterfall: take-over cancel (S2 刀 1a)", () => {
  it("stops the file without falling back to requestUrl and without blacklisting the CDN", async () => {
    let calls = 0;
    // The control's signal must reach the transport. On pre-change code it does
    // not, so the first fetch gives up after 50 ms with a sentinel and the
    // download walks the waterfall — which is exactly the failure this pins.
    const notLinked = Object.assign(new Error("signal not linked"), {
      name: "SignalNotLinked",
    });
    const fetchSpy = vi.fn(
      (_url: string, init?: { signal?: AbortSignal }) => {
        calls += 1;
        if (calls > 1) return Promise.reject(abortError());
        return new Promise<never>((_resolve, reject) => {
          const signal = init?.signal;
          signal?.addEventListener("abort", () => reject(abortError()), {
            once: true,
          });
          setTimeout(() => {
            if (signal?.aborted !== true) reject(notLinked);
          }, 50);
        });
      },
    );
    const restore = replaceWindow({ fetch: fetchSpy });
    // A working answer for the fallback chain: on the pre-change code the
    // download then completes through requestUrl and the assertion below fails
    // immediately instead of hanging on an unstubbed host call.
    const requestSpy = vi.spyOn(obsidian, "requestUrl").mockRejectedValue(
      Object.assign(new Error("network down"), { status: 0 }),
    );
    const client = new OneDriveClient(async () => "token");
    // The content tiers retry through `request` with backoff; on the pre-change
    // code that only turns the expected assertion failure into a slow hang.
    vi.spyOn(client as never, "request" as never).mockRejectedValue(
      Object.assign(new Error("network down"), { status: 0 }),
    );
    const control = createDownloadSwitchControl();

    try {
      const pending = client.downloadFileToPath(
        "vault",
        "big.bin",
        TEMP,
        adapter() as never,
        "https://download.example/big.bin",
        undefined,
        8 * MIB,
        undefined,
        undefined,
        control,
      );
      pending.catch(() => undefined);
      await Promise.resolve();
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      control.requestSwitch();

      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      // 关键断言：主动取消不得被当成宿主掐断（那会走 requestUrl 重下一遍），
      // 也不得把 CDN 记成「本轮不可用」。
      expect(requestSpy).not.toHaveBeenCalled();
      expect(client.hasDegradedDownloadPathThisRound()).toBe(false);
    } finally {
      restore();
      vi.restoreAllMocks();
    }
  }, 15_000);

  it("still falls back to requestUrl for an unsolicited abort when no control is installed", async () => {
    const content = new Uint8Array([1, 2, 3, 4]).buffer;
    const fetchSpy = vi.fn().mockRejectedValue(abortError());
    const restore = replaceWindow({ fetch: fetchSpy });
    const requestSpy = vi.spyOn(obsidian, "requestUrl").mockResolvedValue({
      status: 200,
      headers: {},
      arrayBuffer: content,
    } as never);
    const write = adapter();
    const client = new OneDriveClient(async () => "token");

    try {
      const result = await client.downloadFileToPath(
        "vault",
        "big.bin",
        TEMP,
        write as never,
        "https://download.example/big.bin",
        undefined,
        content.byteLength,
      );
      expect(result.size).toBe(content.byteLength);
      expect(
        requestSpy.mock.calls.some(
          ([request]) => String(request.url) === "https://download.example/big.bin",
        ),
      ).toBe(true);
    } finally {
      restore();
      vi.restoreAllMocks();
    }
  });
});
