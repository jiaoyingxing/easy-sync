import { describe, expect, it } from "vitest";
import { LocalChangeWatermark } from "../src/sync/local-change-watermark";

describe("LocalChangeWatermark", () => {
  it("records the latest observed change without moving backwards", () => {
    const watermark = new LocalChangeWatermark();
    watermark.mark(1_000);
    watermark.mark(2_000);
    watermark.mark(1_500);
    expect(watermark.hasPendingChange).toBe(true);
    expect(watermark.lastChangeAt).toBe(2_000);
  });

  it("hydrates from persisted data and never overwrites a newer in-session change", () => {
    const watermark = new LocalChangeWatermark();
    watermark.mark(5_000);
    watermark.hydrate(4_000);
    expect(watermark.hasPendingChange).toBe(true);
    expect(watermark.lastChangeAt).toBe(5_000);
    watermark.hydrate(6_000);
    expect(watermark.lastChangeAt).toBe(6_000);
    watermark.hydrate("nonsense");
    watermark.hydrate(Number.NaN);
    watermark.hydrate(-1);
    expect(watermark.hasPendingChange).toBe(true);
    expect(watermark.lastChangeAt).toBe(6_000);
  });

  it("treats a persisted timestamp as 'still pending after restart'", () => {
    const watermark = new LocalChangeWatermark();
    watermark.hydrate(9_000);
    expect(watermark.hasPendingChange).toBe(true);
    expect(watermark.lastChangeAt).toBe(9_000);
  });

  it("settles only when the healthy round started after the last change", () => {
    const watermark = new LocalChangeWatermark();
    watermark.mark(1_000);
    watermark.markRoundStarted(2_000);
    // 健康轮：lastSyncTime 已推进到本轮开始之后。
    expect(watermark.settleAfterHealthyRound(3_000)).toBe(true);
    expect(watermark.hasPendingChange).toBe(false);
    expect(watermark.lastChangeAt).toBe(0);
  });

  it("keeps a change that arrived while the round was running, even though lastSyncTime moved past it", () => {
    const watermark = new LocalChangeWatermark();
    watermark.mark(1_000);
    watermark.markRoundStarted(2_000);
    watermark.mark(2_500); // 轮中编辑：这一轮没扫到
    // 轮次健康完成，lastSyncTime（3_000）晚于改动（2_500）——单纯比较时间会
    // 把它读成已同步，水位线必须自己保留。
    expect(watermark.settleAfterHealthyRound(3_000)).toBe(false);
    expect(watermark.hasPendingChange).toBe(true);
    // 下一轮开始得比这次改动晚，才会覆盖它。
    watermark.markRoundStarted(4_000);
    expect(watermark.settleAfterHealthyRound(5_000)).toBe(true);
    expect(watermark.hasPendingChange).toBe(false);
  });

  it("keeps the watermark when the round did not advance the healthy sync time", () => {
    const watermark = new LocalChangeWatermark();
    watermark.mark(1_000);
    watermark.markRoundStarted(2_000);
    // 失败 / 取消轮：lastSyncTime 仍是上一轮的旧值。
    expect(watermark.settleAfterHealthyRound(1_500)).toBe(false);
    expect(watermark.hasPendingChange).toBe(true);
    expect(watermark.lastChangeAt).toBe(1_000);
  });

  it("does nothing without a change or without a recorded round start", () => {
    const watermark = new LocalChangeWatermark();
    expect(watermark.settleAfterHealthyRound(9_999)).toBe(false);
    watermark.mark(1_000);
    expect(watermark.settleAfterHealthyRound(9_999)).toBe(false);
    expect(watermark.hasPendingChange).toBe(true);
  });

  it("clears on demand (reset path)", () => {
    const watermark = new LocalChangeWatermark();
    watermark.mark(1_000);
    watermark.clear();
    expect(watermark.hasPendingChange).toBe(false);
    expect(watermark.lastChangeAt).toBe(0);
  });
});
