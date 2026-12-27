import { describe, expect, it } from "vitest";
import { RemoteError, RemoteErrorType } from "../src/remote/errors";
import {
  classifyWebDavResponse,
  isWebDavCollectionExistsStatus,
  isWebDavMoveSuccessStatus,
  isWebDavSuccessStatus,
  parseWebDavRetryAfter,
  webDavRemoteError,
  webDavRequestRetryDelayMs,
  webDavUploadExhaustedError,
  webDavUploadRetryDelayMs,
} from "../src/providers/webdav/webdav-errors";

describe("WebDAV status classification (design §13.2)", () => {
  const cases: ReadonlyArray<readonly [number, RemoteErrorType, string]> = [
    [401, RemoteErrorType.AuthExpired, "authentication-required"],
    [403, RemoteErrorType.Forbidden, "http-403"],
    [404, RemoteErrorType.NotFound, "http-404"],
    [405, RemoteErrorType.Unknown, "method-not-allowed"],
    [409, RemoteErrorType.Conflict, "http-409"],
    [412, RemoteErrorType.PreconditionFailed, "http-412"],
    [413, RemoteErrorType.Unknown, "webdav-payload-too-large"],
    [416, RemoteErrorType.RangeNotSatisfiable, "http-416"],
    [423, RemoteErrorType.Conflict, "locked"],
    [429, RemoteErrorType.RateLimited, "http-429"],
    [509, RemoteErrorType.RateLimited, "bandwidth-limit"],
    [507, RemoteErrorType.InsufficientStorage, "http-507"],
    [0, RemoteErrorType.NetworkError, "network-error"],
    [500, RemoteErrorType.ServerError, "http-500"],
    [400, RemoteErrorType.Unknown, "http-400"],
  ];

  it.each(cases)("HTTP %i maps to %s with code %s", (status, type, code) => {
    const classification = classifyWebDavResponse({ status });
    expect(classification.type).toBe(type);
    expect(classification.code).toBe(code);
    expect(classification.status).toBe(status);
  });

  it("429 and 5xx carry the retry directive; a transient lock does too", () => {
    expect(classifyWebDavResponse({ status: 429 }).retry).toBe("respect-retry-after");
    expect(classifyWebDavResponse({ status: 500 }).retry).toBe("backoff");
    expect(classifyWebDavResponse({ status: 0 }).retry).toBe("backoff");
    // 423 stays Conflict/locked for delete and move, but the lock itself is a
    // transient server condition, not a permanent disagreement.
    expect(classifyWebDavResponse({ status: 423 }).type).toBe(RemoteErrorType.Conflict);
    expect(classifyWebDavResponse({ status: 423 }).retry).toBe("backoff");
    expect(classifyWebDavResponse({ status: 412 }).retry).toBe("none");
    expect(classifyWebDavResponse({ status: 409 }).retry).toBe("none");
    expect(classifyWebDavResponse({ status: 401 }).retry).toBe("none");
  });

  it("509 is a rate limit, not a plain 5xx, and is never retried inline", () => {
    const classification = classifyWebDavResponse({ status: 509 });
    expect(classification.type).toBe(RemoteErrorType.RateLimited);
    expect(classification.code).toBe("bandwidth-limit");
    expect(classification.retry).toBe("respect-retry-after");
    expect(classification.retryAfterSeconds).toBeNull();
    const now = new Date("2026-11-29T00:00:00Z");
    // No server directive: the engine's rate-limit pool owns the pause.
    expect(webDavRequestRetryDelayMs({ status: 509 }, 0, now)).toBeNull();
    expect(webDavRequestRetryDelayMs({ status: 429 }, 0, now)).toBeNull();
    // A short directive is honored inline; a long one is not.
    expect(webDavRequestRetryDelayMs(
      { status: 429, headers: { "retry-after": "2" } },
      0,
      now,
    )).toBe(2_000);
    expect(webDavRequestRetryDelayMs(
      { status: 429, headers: { "retry-after": "60" } },
      0,
      now,
    )).toBeNull();
  });

  it("upload retry schedule retries locks/5xx/transport and stops on permanent answers", () => {
    const schedule = (status: number, attempt = 0) =>
      webDavUploadRetryDelayMs(
        new RemoteError(RemoteErrorType.ServerError, "x", status),
        attempt,
      );
    expect(schedule(423)).toBe(400);
    expect(schedule(423, 1)).toBe(1_200);
    expect(schedule(423, 2)).toBeNull();
    expect(schedule(502)).toBe(400);
    expect(schedule(530, 1)).toBe(1_200);
    expect(schedule(0)).toBe(400);
    expect(schedule(408)).toBe(400);
    // Permanent for this write: permission/path/precondition, quota and
    // unsupported method.
    expect(schedule(401)).toBeNull();
    expect(schedule(403)).toBeNull();
    expect(schedule(404)).toBeNull();
    expect(schedule(409)).toBeNull();
    expect(schedule(412)).toBeNull();
    expect(schedule(413)).toBeNull();
    expect(schedule(501)).toBeNull();
    expect(schedule(507)).toBeNull();
    // Rate limits belong to the engine's upload pool, not to one file's slot.
    expect(webDavUploadRetryDelayMs(
      new RemoteError(RemoteErrorType.RateLimited, "x", 429, 7),
      0,
    )).toBeNull();
    // Short Retry-After is honored inline like reads; a longer wait is handed
    // to the engine's direction-wide Retry-After pause instead of holding one
    // upload slot (2026-12-26.04).
    expect(webDavUploadRetryDelayMs(
      new RemoteError(RemoteErrorType.ServerError, "x", 503, 2),
      0,
    )).toBe(2_000);
    expect(webDavUploadRetryDelayMs(
      new RemoteError(RemoteErrorType.ServerError, "x", 503, 5),
      0,
    )).toBe(5_000);
    expect(webDavUploadRetryDelayMs(
      new RemoteError(RemoteErrorType.ServerError, "x", 503, 10),
      0,
    )).toBeNull();
    // Non-remote failures are never retried by this schedule.
    expect(webDavUploadRetryDelayMs(new Error("local"), 0)).toBeNull();
  });

  it("an exhausted lock leaves the upload boundary as a retryable server error", () => {
    const locked = new RemoteError(RemoteErrorType.Conflict, "locked", 423, null, "locked");
    const exhausted = webDavUploadExhaustedError(locked);
    expect(exhausted).toBeInstanceOf(RemoteError);
    expect((exhausted as RemoteError).type).toBe(RemoteErrorType.ServerError);
    expect((exhausted as RemoteError).statusCode).toBe(423);
    expect((exhausted as RemoteError).graphCode).toBe("webdav-upload-locked");
    // Non-lock failures keep their classification untouched.
    const conflict = new RemoteError(RemoteErrorType.Conflict, "conflict", 409);
    expect(webDavUploadExhaustedError(conflict)).toBe(conflict);
  });

  it("an exhausted conditional-write race keeps its neutral conflict type", () => {
    // Batch D (2026-12-09): the safety client raises its own 412/409 types for
    // a conditional write that lost a race. The provider folds them through
    // `mutationError` before they reach this boundary, so by the time the
    // retry budget gives up they must already be RemoteErrors the engine can
    // route into ordinary conflict resolution.
    const lostRace = new RemoteError(
      RemoteErrorType.PreconditionFailed,
      "precondition failed",
      412,
      null,
      "webdav-precondition-failed",
    );
    const exhausted = webDavUploadExhaustedError(lostRace);
    // 412 is not a lock: the classification must survive untouched so the
    // engine treats it as a conflict rather than a retryable server error.
    expect(exhausted).toBe(lostRace);
    expect((exhausted as RemoteError).type).toBe(RemoteErrorType.PreconditionFailed);
    expect((exhausted as RemoteError).statusCode).toBe(412);
  });

  it("parses Retry-After seconds and HTTP dates", () => {
    const now = new Date("2026-11-19T00:00:00Z");
    expect(parseWebDavRetryAfter("12", now)).toBe(12);
    expect(parseWebDavRetryAfter("Thu, 19 Nov 2026 00:00:10 GMT", now)).toBe(10);
    expect(parseWebDavRetryAfter("not-a-date", now)).toBeNull();
    expect(parseWebDavRetryAfter(null, now)).toBeNull();
  });

  it("folds into RemoteError with status, code and retry-after", () => {
    const error = webDavRemoteError({
      status: 429,
      headers: { "retry-after": "7" },
      now: new Date("2026-11-19T00:00:00Z"),
    });
    expect(error).toBeInstanceOf(Error);
    expect(error.type).toBe(RemoteErrorType.RateLimited);
    expect(error.statusCode).toBe(429);
    expect(error.retryAfterSeconds).toBe(7);
    expect(error.graphCode).toBe("http-429");
    expect(error.providerCode).toBe("http-429");
  });

  it("503 一律按通用 ServerError：不按服务器身份或响应体判限流、不编造 30 分钟", () => {
    const bodyText = `<?xml version="1.0" encoding="UTF-8"?>
      <d:error xmlns:d="DAV:" xmlns:s="http://ns.jianguoyun.com">
        <s:exception>BlockedTemporarily</s:exception>
        <s:message>Too many requests are received recently</s:message>
      </d:error>`;
    const classification = classifyWebDavResponse({ status: 503, bodyText });
    expect(classification.type).toBe(RemoteErrorType.ServerError);
    expect(classification.code).toBe("http-503");
    expect(classification.retry).toBe("backoff");
    expect(classification.retryAfterSeconds).toBeNull();

    const error = webDavRemoteError({ status: 503, bodyText });
    expect(error.type).toBe(RemoteErrorType.ServerError);
    expect(error.statusCode).toBe(503);
    expect(error.retryAfterSeconds).toBeNull();
    expect(error.graphCode).toBe("http-503");

    const withHeader = classifyWebDavResponse({
      status: 503,
      bodyText,
      headers: { "retry-after": "20" },
      now: new Date("2026-11-19T00:00:00Z"),
    });
    expect(withHeader.type).toBe(RemoteErrorType.ServerError);
    expect(withHeader.retryAfterSeconds).toBe(20);
    expect(withHeader.retry).toBe("respect-retry-after");
  });
  it("普通 503 不冒充限流", () => {
    const classification = classifyWebDavResponse({ status: 503, bodyText: "upstream unavailable" });
    expect(classification.type).toBe(RemoteErrorType.ServerError);
    expect(classification.code).toBe("http-503");
    expect(classification.retry).toBe("backoff");
    expect(classification.retryAfterSeconds).toBeNull();
  });

  it("success, move and collection-exists predicates stay narrow", () => {
    expect(isWebDavSuccessStatus(200)).toBe(true);
    expect(isWebDavSuccessStatus(207)).toBe(true);
    expect(isWebDavSuccessStatus(299)).toBe(true);
    expect(isWebDavSuccessStatus(300)).toBe(false);
    expect(isWebDavMoveSuccessStatus(201)).toBe(true);
    expect(isWebDavMoveSuccessStatus(204)).toBe(true);
    expect(isWebDavMoveSuccessStatus(200)).toBe(false);
    expect(isWebDavCollectionExistsStatus(201)).toBe(true);
    expect(isWebDavCollectionExistsStatus(405)).toBe(true);
    expect(isWebDavCollectionExistsStatus(409)).toBe(false);
  });
});
