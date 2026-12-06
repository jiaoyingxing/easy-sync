// 登录页容量 chip 的节流缓存：按账号、TTL、在途去重与失败也计时。
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DRIVE_QUOTA_TTL_MS,
  DriveQuotaCache,
  formatDriveQuotaBytes,
} from "../src/onedrive/drive-quota";
import type { DriveQuotaInfo } from "../src/onedrive/types";

function quota(used = 1, total = 5): DriveQuotaInfo {
  return { used, total, remaining: total - used, state: "normal" };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("formatDriveQuotaBytes", () => {
  it("uses compact binary units and drops the trailing .0", () => {
    expect(formatDriveQuotaBytes(0)).toBe("0 B");
    expect(formatDriveQuotaBytes(1023)).toBe("1023 B");
    expect(formatDriveQuotaBytes(1536)).toBe("1.5 KB");
    expect(formatDriveQuotaBytes(100 * 1024 * 1024)).toBe("100 MB");
    expect(formatDriveQuotaBytes(5_368_709_120)).toBe("5 GB");
    expect(formatDriveQuotaBytes(1_288_490_189)).toBe("1.2 GB");
    expect(formatDriveQuotaBytes(1_099_511_627_776)).toBe("1 TB");
  });

  it("never renders a misleading number for invalid input", () => {
    expect(formatDriveQuotaBytes(Number.NaN)).toBe("—");
    expect(formatDriveQuotaBytes(-1)).toBe("—");
  });
});

describe("DriveQuotaCache", () => {
  it("reads once per account inside the TTL, then re-reads after it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
    const fetchQuota = vi.fn(async () => quota());
    const cache = new DriveQuotaCache();

    await expect(cache.refresh("acc", fetchQuota)).resolves.toMatchObject({
      used: 1,
      total: 5,
    });
    await cache.refresh("acc", fetchQuota);
    expect(fetchQuota).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(DRIVE_QUOTA_TTL_MS);
    await cache.refresh("acc", fetchQuota);
    expect(fetchQuota).toHaveBeenCalledTimes(2);
  });

  it("shares one in-flight read across concurrent renders", async () => {
    const cache = new DriveQuotaCache();
    let resolve!: (value: DriveQuotaInfo | null) => void;
    const pending = new Promise<DriveQuotaInfo | null>((done) => {
      resolve = done;
    });
    const fetchQuota = vi.fn(() => pending);

    const first = cache.refresh("acc", fetchQuota);
    const second = cache.refresh("acc", fetchQuota);
    expect(second).toBe(first);

    resolve(quota());
    await expect(first).resolves.toMatchObject({ used: 1 });
    expect(fetchQuota).toHaveBeenCalledTimes(1);
  });

  it("keeps another account's snapshot hidden and refetches on switch", async () => {
    const cache = new DriveQuotaCache();
    const fetchA = vi.fn(async () => quota(1, 5));
    const fetchB = vi.fn(async () => quota(2, 10));

    await cache.refresh("a", fetchA);
    expect(cache.read("a")).toMatchObject({ used: 1 });
    expect(cache.read("b")).toBeNull();

    await cache.refresh("b", fetchB);
    expect(fetchB).toHaveBeenCalledTimes(1);
    expect(cache.read("b")).toMatchObject({ used: 2, total: 10 });
    expect(cache.read("a")).toBeNull();
  });

  it("throttles failures too, so a broken network is probed once per window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
    const cache = new DriveQuotaCache();
    const fetchQuota = vi.fn(async () => {
      throw new Error("net::ERR_NETWORK_DEAD");
    });

    await expect(cache.refresh("acc", fetchQuota)).resolves.toBeNull();
    await expect(cache.refresh("acc", fetchQuota)).resolves.toBeNull();
    expect(fetchQuota).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(DRIVE_QUOTA_TTL_MS);
    await expect(cache.refresh("acc", fetchQuota)).resolves.toBeNull();
    expect(fetchQuota).toHaveBeenCalledTimes(2);
  });

  it("drops unusable totals instead of caching a broken chip value", async () => {
    const cache = new DriveQuotaCache();
    const fetchQuota = vi.fn(async () => quota(1, 0));

    await expect(cache.refresh("acc", fetchQuota)).resolves.toBeNull();
    expect(cache.read("acc")).toBeNull();
  });

  it("does not request without a bound account", async () => {
    const cache = new DriveQuotaCache();
    const fetchQuota = vi.fn(async () => quota());

    await expect(cache.refresh("", fetchQuota)).resolves.toBeNull();
    expect(fetchQuota).not.toHaveBeenCalled();
  });
});
