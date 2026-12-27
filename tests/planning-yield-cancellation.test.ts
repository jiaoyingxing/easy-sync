import { describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/crypto";
import {
  createCancellablePlanningYield,
  SyncPlanningCancelledError,
} from "../src/obsidian-compat";

describe("可取消的规划让出", () => {
  it("取消后在下一次规划让出处抛出取消信号，不再继续后续规划步骤", async () => {
    let cancelled = false;
    let yields = 0;
    const gate = createCancellablePlanningYield(
      async () => {
        yields += 1;
      },
      () => cancelled,
    );
    await gate();
    cancelled = true;
    await expect(gate()).rejects.toBeInstanceOf(SyncPlanningCancelledError);
    expect(yields).toBe(2);
  });

  it("规划期大文件 SHA-256 的让出点把取消错误原样传出（不是等哈希跑完）", async () => {
    const size = 2 * 1024 * 1024 + 64 * 1024;
    const bytes = new Uint8Array(size);
    let now = 0;
    const spy = vi.spyOn(performance, "now").mockImplementation(() => {
      now += 10;
      return now;
    });
    try {
      const gate = createCancellablePlanningYield(
        async () => {},
        () => true,
      );
      await expect(sha256Hex(bytes.buffer, gate))
        .rejects.toBeInstanceOf(SyncPlanningCancelledError);
    } finally {
      spy.mockRestore();
    }
  });
});
