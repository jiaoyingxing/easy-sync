/**
 * 登录页云盘容量 chip 的缓存与显示格式。
 *
 * 设置页在同步进行中约每秒重渲染一次（宿主 `update()` 重跑行渲染回调），
 * 所以读取节流不能依赖渲染次数：
 * - 同一账号按 `DRIVE_QUOTA_TTL_MS` 计时，失败也计时，一次打开最多读一次；
 * - 并发渲染共享同一个在途请求；
 * - 快照按 Graph `accountId` 键控，切号后不会显示上一个账号的数字。
 *
 * 只读展示：读数不代表下一次写入一定成功（`D2026-07-17.07`），同步路径
 * 不得用它做门禁。缓存仅存内存，不落盘。
 */
import type { DriveQuotaInfo } from "./types";

/** 同一账号两次读取之间的最短间隔；设置页一次打开只读一次。 */
export const DRIVE_QUOTA_TTL_MS = 10 * 60 * 1000;

export interface DriveQuotaSnapshot {
  readonly accountId: string;
  readonly used: number;
  readonly total: number;
  /** Wall-clock time of the successful read. */
  readonly fetchedAt: number;
}

export class DriveQuotaCache {
  private snapshot: DriveQuotaSnapshot | null = null;
  private inFlight: {
    accountId: string;
    promise: Promise<DriveQuotaSnapshot | null>;
  } | null = null;
  private lastAccountId = "";
  private lastAttemptAt = 0;

  /** The last successful read for this account; another account's read is not reused. */
  read(accountId: string): DriveQuotaSnapshot | null {
    if (!accountId || this.snapshot?.accountId !== accountId) return null;
    return this.snapshot;
  }

  /**
   * Refresh within the throttle window, reusing an in-flight read. Failures
   * resolve to null and still start the TTL window, so a failing network does
   * not turn every render into a request. The caller re-checks the account
   * before rendering the resolved snapshot.
   */
  refresh(
    accountId: string,
    fetchQuota: () => Promise<DriveQuotaInfo | null>,
  ): Promise<DriveQuotaSnapshot | null> {
    if (!accountId) return Promise.resolve(null);
    if (this.inFlight) {
      return this.inFlight.accountId === accountId
        ? this.inFlight.promise
        : Promise.resolve(null);
    }
    if (
      this.lastAccountId === accountId
      && Date.now() - this.lastAttemptAt < DRIVE_QUOTA_TTL_MS
    ) {
      return Promise.resolve(this.read(accountId));
    }
    this.lastAccountId = accountId;
    this.lastAttemptAt = Date.now();
    const entry = {
      accountId,
      promise: Promise.resolve(null) as Promise<DriveQuotaSnapshot | null>,
    };
    entry.promise = fetchQuota()
      .then((quota) => {
        if (!quota || quota.total <= 0) return null;
        this.snapshot = {
          accountId,
          used: quota.used,
          total: quota.total,
          fetchedAt: Date.now(),
        };
        return this.snapshot;
      })
      .catch(() => null)
      .finally(() => {
        if (this.inFlight === entry) this.inFlight = null;
      });
    this.inFlight = entry;
    return entry.promise;
  }
}

/** Compact byte label for the capacity chip: B / KB / MB / GB / TB. */
export function formatDriveQuotaBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 || value >= 100 ? 0 : 1;
  return `${value.toFixed(digits).replace(/\.0$/, "")} ${units[unit]}`;
}
