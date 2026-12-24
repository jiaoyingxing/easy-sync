import { describe, expect, it } from "vitest";
import {
  decodeWebDavPathname,
  normalizeWebDavPath,
  WebDavProbeConfigError,
} from "../src/providers/webdav/webdav-probe";
import {
  normalizeWebDavRootPath,
  resolveWebDavScopeEndpoint,
  WebDavScopeConfigError,
} from "../src/providers/webdav/webdav-scope";

describe("WebDAV path normalization (scope/probe shared kernel)", () => {
  it.each([
    ["/root//a b/", "/root/a b"],
    ["\\root\\a\\", "/root/a"],
    ["", "/"],
    ["/", "/"],
    ["a/b", "/a/b"],
    ["/中文/😀.md/", "/中文/😀.md"],
  ])("normalizes %j identically at both entry points", (input, expected) => {
    expect(normalizeWebDavPath(input)).toBe(expected);
    expect(normalizeWebDavRootPath(input)).toBe(expected);
  });

  it("keeps each entry's own error class for dot segments", () => {
    for (const input of ["/a/../b", "/a/./b", ".."]) {
      expect(() => normalizeWebDavPath(input)).toThrow(WebDavProbeConfigError);
      expect(() => normalizeWebDavRootPath(input)).toThrow(WebDavScopeConfigError);
    }
  });

  it("keeps the stricter scope decoding while the probe pathname decoder stays lenient", () => {
    expect(decodeWebDavPathname("/a%2Fb")).toBe("/a/b");
    expect(() => resolveWebDavScopeEndpoint("https://dav.example/a%2Fb"))
      .toThrow(WebDavScopeConfigError);
    expect(decodeWebDavPathname("/bad%E0%A4%A")).toBe("/bad%E0%A4%A");
    expect(() => resolveWebDavScopeEndpoint("https://dav.example/bad%E0%A4%A"))
      .toThrow(WebDavScopeConfigError);
  });
});
