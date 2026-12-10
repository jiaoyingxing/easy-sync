import {
  compatClearTimeout,
  compatSetTimeout,
  type TimeoutHandle,
} from "../obsidian-compat";

export const DEFAULT_AUTO_SYNC_CHANGE_DELAY_SECONDS = 7;
const MIN_AUTO_SYNC_CHANGE_DELAY_SECONDS = 0;
const MAX_AUTO_SYNC_CHANGE_DELAY_SECONDS = 10;
export const LOCAL_DIRTY_DEBOUNCE_MS =
  DEFAULT_AUTO_SYNC_CHANGE_DELAY_SECONDS * 1_000;

export const DEFAULT_AUTO_SYNC_INTERVAL_MINUTES = 3;
const MIN_AUTO_SYNC_INTERVAL_MINUTES = 1;
const MAX_AUTO_SYNC_INTERVAL_MINUTES = 10;
export const DEFAULT_AUTO_SYNC_ON_STARTUP = true;

/**
 * The startup channel is a plain boolean; anything that is not an explicit
 * boolean (missing key, hand-edited data) falls back to the default. A missing
 * key at load time does not use this fallback — `loadSyncSettings` derives it
 * from the current master state instead, so a device that deliberately turned
 * auto sync off is not silently re-enabled by the new channel (2026-10-13).
 */
export function normalizeAutoSyncOnStartup(value: unknown): boolean {
  return typeof value === "boolean" ? value : DEFAULT_AUTO_SYNC_ON_STARTUP;
}

export function normalizeAutoSyncChangeDelaySeconds(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_AUTO_SYNC_CHANGE_DELAY_SECONDS;
  }
  return Math.min(
    MAX_AUTO_SYNC_CHANGE_DELAY_SECONDS,
    Math.max(MIN_AUTO_SYNC_CHANGE_DELAY_SECONDS, Math.round(value)),
  );
}

/**
 * Scheduled-sync minutes are stored as 0 (channel off) or 1–10; out-of-range
 * values clamp so a corrupt restore snapshot or hand-edited data cannot drive
 * a period the slider never offered.
 */
export function normalizeAutoSyncIntervalMinutes(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 0;
  }
  const rounded = Math.round(value);
  if (rounded <= 0) return 0;
  return Math.min(
    MAX_AUTO_SYNC_INTERVAL_MINUTES,
    Math.max(MIN_AUTO_SYNC_INTERVAL_MINUTES, rounded),
  );
}

/**
 * In-memory hint only. It decides when to ask the normal auto-sync entry to
 * run; it never decides what changed or which sync actions are valid.
 */
export class AutoSyncDirtyHint {
  private timer: TimeoutHandle | null = null;
  private version = 0;
  private dirty = false;

  constructor(
    private readonly onReady: () => Promise<boolean>,
    private delayMs = LOCAL_DIRTY_DEBOUNCE_MS,
  ) {}

  get pending(): boolean {
    return this.dirty;
  }

  setDelayMs(delayMs: number): void {
    const normalizedDelayMs = Math.max(1, Math.round(delayMs));
    if (this.delayMs === normalizedDelayMs) return;
    this.delayMs = normalizedDelayMs;
    if (this.dirty && this.timer !== null) this.schedule();
  }

  /** Returns true only when this event starts a new debounce window. */
  mark(): boolean {
    const startedWindow = this.timer === null;
    this.dirty = true;
    this.version++;
    this.schedule();
    return startedWindow;
  }

  cancel(): void {
    compatClearTimeout(this.timer);
    this.timer = null;
    this.dirty = false;
    this.version++;
  }

  private schedule(): void {
    compatClearTimeout(this.timer);
    this.timer = compatSetTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.delayMs);
  }

  private async flush(): Promise<void> {
    if (!this.dirty) return;
    const observedVersion = this.version;
    let consumed = false;
    try {
      consumed = await this.onReady();
    } catch {
      consumed = false;
    }
    // A new event while the shared auto-sync entry was running owns its own
    // debounce timer. Never clear that newer hint with the older completion.
    if (this.version !== observedVersion) return;
    if (consumed) {
      this.dirty = false;
    } else {
      // 忙时不丢这一轮：入口答「没消费」就按同一延迟重排，直到某一轮真正
      // 被消费（`main.ts` 的启动轮依赖同一条承诺）。这里刻意不设次数上限：
      // `onReady` 返回 false 的原因都是瞬时的（锁占用、正在跑、侧操作在飞），
      // 设上限会把用户这次改动从自动通道里丢掉。
      this.schedule();
    }
  }
}
