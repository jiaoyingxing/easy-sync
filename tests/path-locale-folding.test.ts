import { describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  normalizeVaultPathKey,
  resetVaultPathKeyCache,
} from "../src/obsidian-compat";
import {
  identityPath,
  resetIdentityPathCache,
} from "../src/sync/recovery-anchor-v2";

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listTsFiles(full));
    else if (name.endsWith(".ts")) out.push(full);
  }
  return out.sort();
}

// Path-identity folding must be locale-independent: OneDrive's
// case-insensitive namespace folds like en-US, not like the host locale.
// A bare toLocaleLowerCase() drifts identity on special locales (Turkish
// I→ı) across devices and locale changes — the folding anchor is the
// cloud namespace, not the user's UI language.
// Exempt: UI search filtering (config-sync-modal) — matches user input
// against displayed names, not a path identity key.
const UNPINNED_EXEMPT = ["src/ui/config-sync-modal.ts"];

describe("path locale folding", () => {
  // 超时分档（2026-10-17，B12 时基健康）：本条是**整仓扫描型**门——同步走遍
  // `src` 全部 `.ts`（实测 154 个文件 / 4.07 MiB）并逐行跑正则。耗时由仓库规模与
  // 磁盘／杀软负载决定，不属判据；给 30s 余量（实测 65–112ms，余量 ≳268x）。
  it("pins every path fold to en-US — no bare toLocaleLowerCase() in src", () => {
    const offenders: string[] = [];
    const scanned = listTsFiles("src");
    for (const file of scanned) {
      const normalized = file.replaceAll("\\", "/");
      if (UNPINNED_EXEMPT.some((p) => normalized.endsWith(p))) continue;
      const source = readFileSync(file, "utf8");
      source.split(/\r?\n/).forEach((line, i) => {
        if (/\.toLocaleLowerCase\(\s*\)/.test(line)) {
          offenders.push(`${normalized}:${i + 1}`);
        }
      });
    }
    // 反假绿（2026-10-16 检查体检轮）：扫描面必须非空——目录改名、递归断掉或
    // 扩展名规则写错时，"零违规"会变成什么都没看的假绿。
    expect(scanned.length).toBeGreaterThan(50);
    expect(offenders).toEqual([]);
  }, 30_000);

  it("normalizeVaultPathKey folds with en-US (the OneDrive-namespace anchor)", () => {
    const source = readFileSync("src/obsidian-compat.ts", "utf8");
    const body = source.slice(source.indexOf("export function normalizeVaultPathKey"));
    const foldAt = body.indexOf('toLocaleLowerCase("en-US")');
    // 反假绿（同上）：必须是**那个函数体内**的锚。原来只断言"文件里某处有这个串"，
    // 命中的可能是注释、别的函数或未来新增的无关调用。
    expect(foldAt).toBeGreaterThan(0);
    expect(foldAt).toBeLessThan(body.indexOf("\n}"));
  });

  it("identityPath caches the fold without drifting across a round reset", () => {
    resetIdentityPathCache();
    const path = "第0001卷/Notes.MD";
    expect(identityPath(path)).toBe("第0001卷/notes.md");
    expect(identityPath(path)).toBe("第0001卷/notes.md");
    resetIdentityPathCache();
    expect(identityPath(path)).toBe("第0001卷/notes.md");
  });
});

// The locale-aware lower-case is the expensive half of a path fold, and a
// zero-change round folds the same committed paths many times (scope
// predicate, host-index-invisible check, remote keys, identity comparisons).
// Counting that call is the observable for "folded once per path per round";
// it is what keeps the planning stretch off the UI thread budget.
function countLocaleFolds(run: () => void): number {
  const spy = vi.spyOn(String.prototype, "toLocaleLowerCase");
  try {
    run();
    return spy.mock.calls.length;
  } finally {
    spy.mockRestore();
  }
}

function pureFold(path: string): string {
  return path.replace(/\\/g, "/").normalize("NFC").toLocaleLowerCase("en-US");
}

describe("path fold table (shared by normalizeVaultPathKey and identityPath)", () => {
  it("normalizeVaultPathKey folds a path once per round, not once per call", () => {
    resetVaultPathKeyCache();
    const path = "第0001卷/Notes.MD";
    let results: string[] = [];
    const folds = countLocaleFolds(() => {
      results = [
        normalizeVaultPathKey(path),
        normalizeVaultPathKey(path),
        normalizeVaultPathKey(path),
      ];
    });
    expect(results).toEqual(["第0001卷/notes.md", "第0001卷/notes.md", "第0001卷/notes.md"]);
    expect(folds).toBe(1);

    resetVaultPathKeyCache();
    expect(countLocaleFolds(() => normalizeVaultPathKey(path))).toBe(1);
  });

  it("identityPath and normalizeVaultPathKey share one table and one round reset", () => {
    resetVaultPathKeyCache();
    const path = "01-中外历史纲要上/题型-01-选择题/Notes.MD";
    expect(countLocaleFolds(() => normalizeVaultPathKey(path))).toBe(1);
    expect(countLocaleFolds(() => identityPath(path))).toBe(0);

    // The executor's planning entry still calls the identity reset; it must
    // drop the shared table, otherwise the fold results of the previous round
    // stay reachable for the whole session.
    resetIdentityPathCache();
    expect(countLocaleFolds(() => identityPath(path))).toBe(1);
    expect(countLocaleFolds(() => normalizeVaultPathKey(path))).toBe(0);
  });

  it("a cached fold equals the pure formula on awkward inputs", () => {
    resetVaultPathKeyCache();
    const corpus = [
      "",
      "Notes.MD",
      "第0001卷/Notes.MD",
      "e\u0301cole/E\u0301cole.md",
      "İstanbul/ΣΑΣ.md",
      "ﬁle.md",
      "ＡＢＣ/Ｄ.md",
      "a\\b\\C.MD",
      ".obsidian/plugins/easy-sync/main.js",
      "  leading and trailing  ",
    ];
    for (const path of corpus) {
      const expected = pureFold(path);
      // Second call is the cached one; both must match the uncached formula.
      expect(normalizeVaultPathKey(path)).toBe(expected);
      expect(normalizeVaultPathKey(path)).toBe(expected);
      if (!path.includes("\\")) {
        expect(identityPath(path)).toBe(path.normalize("NFC").toLocaleLowerCase("en-US"));
      }
    }
    // identityPath keeps backslashes; the vault key maps them to "/".
    expect(identityPath("a\\b\\C.MD")).toBe("a\\b\\c.md");
    expect(normalizeVaultPathKey("a\\b\\C.MD")).toBe("a/b/c.md");
  });

  it("the table is bounded: passing the limit drops it instead of growing", () => {
    resetVaultPathKeyCache();
    const first = "bounded/0000000.md";
    expect(countLocaleFolds(() => normalizeVaultPathKey(first))).toBe(1);
    for (let index = 1; index <= 200_000; index += 1) {
      normalizeVaultPathKey(`bounded/${String(index).padStart(7, "0")}.md`);
    }
    // 200_001 distinct paths: one over the limit, so the early entry is gone.
    expect(countLocaleFolds(() => normalizeVaultPathKey(first))).toBe(1);
    resetVaultPathKeyCache();
  }, 30_000);
});
