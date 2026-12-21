import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  contentRangeStart,
  fetchStreamedResumeResponse,
  readContentAsObject,
} from "../src/onedrive/download-stream-guards";
import { OneDriveError, OneDriveErrorType } from "../src/onedrive/types";

function fakeWatchdog() {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    slowGate: null,
    guard: async <T>(promise: Promise<T>): Promise<T> => await promise,
  } as never;
}

describe("OneDrive streamed resume helpers: direct module behavior", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  beforeEach(() => {
    (globalThis as { window?: unknown }).window = {
      fetch: vi.fn(),
      activeWindow: undefined,
    };
  });

  afterEach(() => {
    (globalThis as { window?: unknown }).window = originalWindow;
  });

  it("parses only a real Content-Range start and ignores absent/invalid headers", () => {
    expect(contentRangeStart("bytes 5-9/10")).toBe(5);
    expect(contentRangeStart("bytes 0-0/1")).toBe(0);
    expect(contentRangeStart(null)).toBeNull();
    expect(contentRangeStart("bytes */10")).toBeNull();
    expect(contentRangeStart("items 5-9/10")).toBeNull();
  });

  it("discards a visible wrong-start 206 and re-fetches the whole body without Range", async () => {
    const first = new Response("wrong", {
      status: 206,
      headers: { "Content-Range": "bytes 0-9/10" },
    });
    const second = new Response("whole-body", { status: 200 });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);
    const win = (globalThis as { window: { fetch: unknown } }).window;
    win.fetch = fetchMock;

    const result = await fetchStreamedResumeResponse(
      "https://cdn.example/file",
      { headers: { Authorization: "Bearer t" }, cache: "no-store" },
      5,
      fakeWatchdog(),
    );
    expect(result).toBe(second);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstInit = fetchMock.mock.calls[0][1] as { headers?: Record<string, string> };
    expect(firstInit.headers?.Range).toBe("bytes=5-");
    const secondInit = fetchMock.mock.calls[1][1] as { headers?: Record<string, string> };
    expect(secondInit.headers?.Range).toBeUndefined();
    expect(secondInit.headers?.Authorization).toBe("Bearer t");
  });

  it("accepts a 206 without a visible Content-Range as before (CDN CORS behaviour)", async () => {
    const only = new Response("resumed", { status: 206 });
    const fetchMock = vi.fn().mockResolvedValueOnce(only);
    (globalThis as { window: { fetch: unknown } }).window.fetch = fetchMock;

    const result = await fetchStreamedResumeResponse(
      "https://cdn.example/file",
      { cache: "no-store" },
      5,
      fakeWatchdog(),
    );
    expect(result).toBe(only);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("maps a /content 401 to object-level Unauthorized and preserves error fields", async () => {
    const authExpired = new OneDriveError(
      OneDriveErrorType.AuthExpired,
      "session expired",
      401,
      2,
      "InvalidAuthenticationToken",
      { code: "InvalidAuthenticationToken" },
    );
    await expect(
      readContentAsObject("Cloud baseline", async () => {
        throw authExpired;
      }),
    ).rejects.toMatchObject({
      type: OneDriveErrorType.Unauthorized,
      message: "Cloud baseline content download rejected",
      statusCode: 401,
      retryAfterSeconds: 2,
      graphCode: "InvalidAuthenticationToken",
      graphError: { code: "InvalidAuthenticationToken" },
    });
    const other = new OneDriveError(OneDriveErrorType.NotFound, "gone", 404);
    await expect(
      readContentAsObject("Cloud baseline", async () => {
        throw other;
      }),
    ).rejects.toBe(other);
  });
});
