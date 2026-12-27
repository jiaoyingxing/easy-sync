import { describe, expect, it } from "vitest";
import { LocalHintCaptureGate } from "../src/sync/local-hint-capture-gate";

describe("LocalHintCaptureGate", () => {
  it("同步入口等待全部在途提示落定，包括等待期间新开始的提示", async () => {
    const gate = new LocalHintCaptureGate();
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    gate.track(new Promise<void>((resolve) => {
      releaseFirst = resolve;
    }));
    let waited = false;
    const waiting = gate.wait().then(() => {
      waited = true;
    });
    await Promise.resolve();
    expect(waited).toBe(false);
    gate.track(new Promise<void>((resolve) => {
      releaseSecond = resolve;
    }));
    releaseFirst();
    await Promise.resolve();
    await Promise.resolve();
    expect(waited).toBe(false);
    releaseSecond();
    await waiting;
    expect(waited).toBe(true);
  });

  it("失败或成功的提示都会从在途集合移除，不阻塞后续同步", async () => {
    const gate = new LocalHintCaptureGate();
    await expect(gate.track(Promise.reject(new Error("hint write failed"))))
      .rejects.toThrow("hint write failed");
    await gate.wait();
    await expect(gate.wait()).resolves.toBeUndefined();
  });
});
