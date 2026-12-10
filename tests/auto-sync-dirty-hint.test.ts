import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AutoSyncDirtyHint,
  LOCAL_DIRTY_DEBOUNCE_MS,
} from "../src/sync/auto-sync-dirty-hint";

describe("AutoSyncDirtyHint", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("debounces multiple events into one request", async () => {
    vi.useFakeTimers();
    const onReady = vi.fn().mockResolvedValue(true);
    const hint = new AutoSyncDirtyHint(onReady);

    hint.mark();
    await vi.advanceTimersByTimeAsync(4_000);
    hint.mark();
    await vi.advanceTimersByTimeAsync(LOCAL_DIRTY_DEBOUNCE_MS - 1);
    expect(onReady).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(onReady).toHaveBeenCalledOnce();
    expect(hint.pending).toBe(false);
  });

  it("reschedules a pending hint when the delay changes without dropping it", async () => {
    vi.useFakeTimers();
    const onReady = vi.fn().mockResolvedValue(true);
    const hint = new AutoSyncDirtyHint(onReady);

    hint.mark();
    await vi.advanceTimersByTimeAsync(2_000);
    hint.setDelayMs(1_000);
    expect(hint.pending).toBe(true);
    await vi.advanceTimersByTimeAsync(999);
    expect(onReady).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(onReady).toHaveBeenCalledOnce();
    expect(hint.pending).toBe(false);
  });

  it("retains a hint while the shared activity gate is busy", async () => {
    vi.useFakeTimers();
    const onReady = vi.fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const hint = new AutoSyncDirtyHint(onReady);

    hint.mark();
    await vi.advanceTimersByTimeAsync(LOCAL_DIRTY_DEBOUNCE_MS);
    expect(hint.pending).toBe(true);
    await vi.advanceTimersByTimeAsync(LOCAL_DIRTY_DEBOUNCE_MS);

    expect(onReady).toHaveBeenCalledTimes(2);
    expect(hint.pending).toBe(false);
  });

  it("retries instead of dropping a hint when the shared entry rejects", async () => {
    vi.useFakeTimers();
    const onReady = vi.fn()
      .mockRejectedValueOnce(new Error("temporary setup failure"))
      .mockResolvedValueOnce(true);
    const hint = new AutoSyncDirtyHint(onReady);

    hint.mark();
    await vi.advanceTimersByTimeAsync(LOCAL_DIRTY_DEBOUNCE_MS * 2);

    expect(onReady).toHaveBeenCalledTimes(2);
    expect(hint.pending).toBe(false);
  });

  it("keeps retrying a busy entry without ever dropping the change", async () => {
    vi.useFakeTimers();
    // 忙态都是瞬时的（锁占用、正在跑、侧操作在飞）。入口一直答「没消费」时，
    // 这一轮必须一直排在队里——`main.ts` 的启动轮依赖同一条承诺
    // （「忙时不丢这一轮…直到某一轮真正被消费」）。这里刻意钉死「没有上限」：
    // 任何次数预算都会在第 N 次之后把用户的这次改动丢掉。
    const onReady = vi.fn().mockResolvedValue(false);
    const hint = new AutoSyncDirtyHint(onReady, LOCAL_DIRTY_DEBOUNCE_MS);

    hint.mark();
    await vi.advanceTimersByTimeAsync(LOCAL_DIRTY_DEBOUNCE_MS * 20);

    // 一次初始排期 + 每次未消费后按同一延迟重排：20 个延迟窗口 = 20 次调用。
    expect(onReady).toHaveBeenCalledTimes(20);
    expect(hint.pending).toBe(true);

    onReady.mockResolvedValueOnce(true);
    await vi.advanceTimersByTimeAsync(LOCAL_DIRTY_DEBOUNCE_MS);
    expect(hint.pending).toBe(false);
  });

  it("does not let an older run consume an event that arrived in flight", async () => {
    vi.useFakeTimers();
    let finishFirst!: (value: boolean) => void;
    const onReady = vi.fn()
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => { finishFirst = resolve; }))
      .mockResolvedValueOnce(true);
    const hint = new AutoSyncDirtyHint(onReady);

    hint.mark();
    await vi.advanceTimersByTimeAsync(LOCAL_DIRTY_DEBOUNCE_MS);
    hint.mark();
    finishFirst(true);
    await Promise.resolve();
    expect(hint.pending).toBe(true);
    await vi.advanceTimersByTimeAsync(LOCAL_DIRTY_DEBOUNCE_MS);

    expect(onReady).toHaveBeenCalledTimes(2);
    expect(hint.pending).toBe(false);
  });
});
