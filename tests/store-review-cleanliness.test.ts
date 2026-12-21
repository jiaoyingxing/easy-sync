import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("store Review static-cleanliness guards", () => {
  it("keeps the WebDAV 1.13 API call inside a positive requireApiVersion guard", () => {
    const source = readFileSync("src/ui/webdav-config-modal.ts", "utf8");
    const helper = source.match(
      /private setRootPrefixError\([^)]*\): void \{[\s\S]*?\n  \}/,
    )?.[0];

    expect(helper).toBeDefined();
    expect(helper).toMatch(
      /if \(requireApiVersion\("1\.13\.0"\)\) \{\s*this\.rootPrefixRow\?\.setErrorMessage\(message\);\s*\}/,
    );
    expect(helper).not.toMatch(/if \(!requireApiVersion\("1\.13\.0"\)\)\s*return/);
  });

  it("keeps styles.css free of !important declarations", () => {
    const css = readFileSync("styles.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

    expect(css).not.toMatch(/!\s*important\b/i);
  });
});
