// 登录页容量 chip 的数据源：GET /me/drive?$select=quota 的解析与失败语义。
import { afterEach, describe, expect, it, vi } from "vitest";
import * as obsidian from "obsidian";
import { OneDriveClient } from "../src/onedrive/client";
import { OneDriveError } from "../src/onedrive/types";

function client(): OneDriveClient {
  return new OneDriveClient(async () => "token");
}

function okResponse(json: unknown): never {
  return { status: 200, headers: {}, json } as never;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("OneDriveClient.getDriveQuota", () => {
  it("reads used/total/remaining/state from /me/drive?$select=quota", async () => {
    const spy = vi.spyOn(obsidian, "requestUrl").mockResolvedValue(
      okResponse({
        quota: {
          used: 1_288_490_189,
          total: 5_368_709_120,
          remaining: 4_080_218_931,
          state: "normal",
        },
      }),
    );

    await expect(client().getDriveQuota()).resolves.toEqual({
      used: 1_288_490_189,
      total: 5_368_709_120,
      remaining: 4_080_218_931,
      state: "normal",
    });
    expect(String((spy.mock.calls[0][0] as { url?: string }).url))
      .toContain("/me/drive?$select=quota");
  });

  it("returns null when Graph omits quota or reports no usable total", async () => {
    vi.spyOn(obsidian, "requestUrl").mockResolvedValueOnce(okResponse({}));
    await expect(client().getDriveQuota()).resolves.toBeNull();

    vi.spyOn(obsidian, "requestUrl").mockResolvedValueOnce(
      okResponse({ quota: { used: 1, total: 0 } }),
    );
    await expect(client().getDriveQuota()).resolves.toBeNull();
  });

  it("derives the missing side of used/remaining instead of dropping the chip", async () => {
    vi.spyOn(obsidian, "requestUrl").mockResolvedValue(
      okResponse({ quota: { used: 1_000, total: 5_000 } }),
    );

    await expect(client().getDriveQuota()).resolves.toEqual({
      used: 1_000,
      total: 5_000,
      remaining: 4_000,
      state: "unknown",
    });
  });

  it("propagates transport failures so the caller can stay silent", async () => {
    vi.spyOn(obsidian, "requestUrl").mockRejectedValue(
      new Error("net::ERR_NETWORK_DEAD"),
    );

    await expect(client().getDriveQuota()).rejects.toBeInstanceOf(OneDriveError);
  });
});
