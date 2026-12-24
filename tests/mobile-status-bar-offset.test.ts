import { describe, expect, it } from "vitest";
import { resolveMobileStatusBarBottomOffset } from "../src/ui/mobile-status-bar-offset";

describe("mobile status bar bottom offset", () => {
  it("prefers the native 1.16.2 toolbar clearance and adds host breathing room", () => {
    expect(resolveMobileStatusBarBottomOffset("84px", true, "flex", "64px"))
      .toBe("calc(84px + var(--size-4-2, 8px))");
  });

  it("uses Obsidian's 76px native-chrome fallback when Android writes no CSS variable", () => {
    expect(resolveMobileStatusBarBottomOffset("", true, "flex", "64px"))
      .toBe("calc(76px + var(--size-4-2, 8px))");
  });

  it("keeps the old visible navbar height fallback", () => {
    expect(resolveMobileStatusBarBottomOffset("", false, "flex", "52px"))
      .toBe("52px");
  });

  it("ignores a stale native clearance variable after native chrome is turned off", () => {
    expect(resolveMobileStatusBarBottomOffset("84px", false, "flex", "64px"))
      .toBe("64px");
  });

  it("returns null when no bottom bar is laid out", () => {
    expect(resolveMobileStatusBarBottomOffset("", false, "none", "52px"))
      .toBeNull();
    expect(resolveMobileStatusBarBottomOffset("", false, "flex", ""))
      .toBeNull();
  });
});
