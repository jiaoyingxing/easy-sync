// P1-2 wiring guard: the canonical plan builders are called from the main plan
// plus four recovery/continuation entries. A missing mobile local-name limit at
// any one of them lets a long-named remote target enter the plan as an ordinary
// Download / MoveLocal* (prefetch, review rows, and only later an execution
// fallback), so every builder call must pass the same platform limit.
import { describe, expect, it } from "vitest";
import { readSourceFile } from "./helpers/source-scope";

const EXECUTOR_PATH = "src/sync/sync-executor.ts";
const LIMIT_ARGUMENT =
  "localFileNameLimitBytes: localFileNameLimitBytesFor(this.platform)";

/** `open` points at `(`; returns the matching `)` index, skipping comments and
 * string literals (the same simple scanner the existing executor guard uses). */
function matchingParen(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const char = text[i];
    const next = text[i + 1];
    if (char === "/" && next === "/") {
      const lineEnd = text.indexOf("\n", i);
      if (lineEnd === -1) break;
      i = lineEnd;
      continue;
    }
    if (char === "/" && next === "*") {
      const commentEnd = text.indexOf("*/", i + 2);
      if (commentEnd === -1) break;
      i = commentEnd + 1;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      const quote = char;
      for (i++; i < text.length; i++) {
        if (text[i] === "\\") {
          i++;
          continue;
        }
        if (text[i] === quote) break;
      }
      continue;
    }
    if (char === "(") depth++;
    else if (char === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  throw new Error("plan-builder guard: unbalanced parentheses");
}

function builderCallArguments(source: string, builder: string): string[] {
  const calls: string[] = [];
  const needle = `${builder}(`;
  let index = source.indexOf(needle);
  while (index !== -1) {
    const open = index + builder.length;
    const close = matchingParen(source, open);
    calls.push(source.slice(open + 1, close));
    index = source.indexOf(needle, close + 1);
  }
  return calls;
}

describe("long-name limit wiring across canonical plan builders", () => {
  it("passes the mobile local-name limit at every builder call site", () => {
    const source = readSourceFile(EXECUTOR_PATH);
    const fromEnvelopeCalls = [
      ...builderCallArguments(source, "buildCanonicalPlanCandidateV2"),
      ...builderCallArguments(source, "buildCanonicalPlanCandidateAsyncV2"),
    ];
    const fromStateCalls = [
      ...builderCallArguments(source, "buildCanonicalPlanCandidateFromStateV2"),
      ...builderCallArguments(
        source,
        "buildCanonicalPlanCandidateFromStateAsyncV2",
      ),
    ];

    // Main plan + new-parent continuation + staged folder-move continuation +
    // corrupt-state recovery + remote-scope recovery call the envelope builder;
    // the migration candidate calls the state builder.
    expect(fromEnvelopeCalls).toHaveLength(5);
    expect(fromStateCalls).toHaveLength(1);

    for (const args of [...fromEnvelopeCalls, ...fromStateCalls]) {
      expect(
        args.replace(/\s+/g, " "),
        "every canonical plan builder call must pass the platform local-name limit",
      ).toContain(LIMIT_ARGUMENT);
    }
  });
});
