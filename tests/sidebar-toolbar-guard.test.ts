import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Structure guard for the sidebar toolbar — the host-takeover bar on legacy
 * desktop/mobile, now moved into its focused module together with the native
 * ItemView.addAction registration. Its five buttons must survive every
 * indicator/refactor pass.
 */
const source = [
  readFileSync(new URL("../src/ui/sync-view.ts", import.meta.url), "utf8"),
  readFileSync(new URL("../src/ui/sync-view-toolbar.ts", import.meta.url), "utf8"),
].join("\n");

describe("sidebar toolbar guard (host-taken-over bar)", () => {
  it("keeps the host-takeover buttons container", () => {
    expect(source).toContain('createDiv("nav-buttons-container")');
  });

  it("keeps all five bar buttons", () => {
    expect(source).toContain('"history"');
    expect(source).toContain('"settings"');
    expect(source).toContain('"circle-question-mark"');
    expect(source).toContain('"sliders-horizontal"');
    expect(source).toContain("handlers.onFeedback");
    expect(source).toContain("handlers.onToggleAllDetails");
    expect(source).toContain('"chevrons-up-down"');
    expect(source).toContain('"chevrons-down-up"');
  });

  it("keeps the operation container free of the display-only indicator", () => {
    expect(source).not.toContain("renderTransferRateIndicator(buttons)");
    expect(source).not.toContain(
      'buttons.createDiv("easy-sync-transfer-rate")',
    );
  });

  it("keeps both indicator carriers (desktop band, mobile chip)", () => {
    expect(source).toContain('"is-panel-footer"');
    expect(source).toContain('"is-mobile-footer"');
  });
});
