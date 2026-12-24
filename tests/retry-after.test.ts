import { describe, expect, it } from "vitest";
import { parseRetryAfterValue } from "../src/retry-after";

/**
 * Each caller's accepted `Retry-After` grammar is intentionally different.
 * This locks the shared parser to those explicit modes so a future cleanup
 * cannot silently change a user-visible retry time.
 */
describe("Retry-After parsing core", () => {
  it("keeps the delta-seconds grammar explicit per caller", () => {
    expect(parseRetryAfterValue("1.5", { seconds: "parse-int", httpDate: false }))
      .toEqual({ kind: "seconds", seconds: 1 });
    expect(parseRetryAfterValue("1.5", { seconds: "digits", httpDate: false }))
      .toBeNull();
    expect(parseRetryAfterValue("1.5", { seconds: "digits", httpDate: true }))
      .toEqual({ kind: "at", atMs: Date.parse("1.5") });
    expect(parseRetryAfterValue("-3", { seconds: "parse-int", httpDate: false }))
      .toEqual({ kind: "seconds", seconds: -3 });
    expect(parseRetryAfterValue("-3", { seconds: "digits", httpDate: false }))
      .toBeNull();
    expect(parseRetryAfterValue("1e3", { seconds: "number", httpDate: false }))
      .toEqual({ kind: "seconds", seconds: 1000 });
    expect(parseRetryAfterValue("  ", { seconds: "number", httpDate: false }))
      .toEqual({ kind: "seconds", seconds: 0 });
    expect(parseRetryAfterValue("  ", { seconds: "digits", httpDate: false }))
      .toBeNull();
  });

  it("honors httpDate per caller and returns an absolute instant (no clock math)", () => {
    const at = Date.parse("Thu, 19 Nov 2026 00:00:10 GMT");
    for (const seconds of ["digits", "parse-int", "number"] as const) {
      expect(parseRetryAfterValue("Thu, 19 Nov 2026 00:00:10 GMT", {
        seconds,
        httpDate: true,
      })).toEqual({ kind: "at", atMs: at });
      expect(parseRetryAfterValue("Thu, 19 Nov 2026 00:00:10 GMT", {
        seconds,
        httpDate: false,
      })).toBeNull();
    }
    expect(parseRetryAfterValue("not-a-date", { seconds: "digits", httpDate: true }))
      .toBeNull();
    expect(parseRetryAfterValue("", { seconds: "digits", httpDate: true }))
      .toBeNull();
    expect(parseRetryAfterValue(null, { seconds: "digits", httpDate: true }))
      .toBeNull();
  });
});
