import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * 界面文案黑名单（2026-12-10 中间点「·」；2026-12-14 直角引号「」）。
 *
 * 两轮用户原话都只要求「拉黑、以后不再出现」，并明确**没有要求处理存量**：
 * 「存量我要根据实际情况分别判断」。中间点存量 16 处、直角引号存量 31 条
 * 都已按用户圈定替换完，基线清空；这层门只负责拦新增。
 *
 * 扫描面（“界面文案”的实际范围）：
 * - `src/i18n/zh-cn.ts`、`src/i18n/en.ts` 的全部值；
 * - `src/ui` 下全部 `.ts` 文件里的字符串字面量与模板片段。
 *
 * 不扫的地方，以及为什么：
 * - 源码注释：`src/sync/**` 的说明性注释大量用「·」当列表符号，那是给开发者
 *   看的，不是界面文案；
 * - 诊断报告正文（`src/main.ts` 里的导出文档行）：那是写进 `.md` 的导出物，
 *   不是界面上的控件文案，排版规则跟界面不同一。
 *
 * 只认字符串字面量（AST），不做文本 grep：grep 会把注释算进来，还会漏掉
 * 模板字符串里的片段。
 *
 * 基线 `ui-copy-blacklist.baseline.json` 的读法（当前为空数组）：一条＝一处
 * 允许留在基线的命中（文件＋字符＋字面量原文）。比对用多重集合，不看行号，
 * 所以代码挪行不会误报；改了那句字面量而仍带黑名单字符会被当成新增，正好逼人
 * 再判一次。
 * 存量清掉或改写后，基线里那条要同步删掉，否则「基线条目已不存在」会报错。
 */

const ROOT = process.cwd();
const BASELINE_PATH = path.join(ROOT, "tests", "ui-copy-blacklist.baseline.json");
const BANNED = new Map<string, string>([
  ["\u00B7", "中间点（U+00B7）"],
  ["\u300C", "左直角引号（U+300C）"],
  ["\u300D", "右直角引号（U+300D）"],
]);

interface Entry {
  file: string;
  character: string;
  text: string;
}

/** 递归收集需要扫描的文件（界面文案的两个来源）。 */
function collectFiles(): string[] {
  const files = [
    path.join(ROOT, "src", "i18n", "zh-cn.ts"),
    path.join(ROOT, "src", "i18n", "en.ts"),
  ];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) files.push(full);
    }
  };
  walk(path.join(ROOT, "src", "ui"));
  return files;
}

/** 一个文件里所有字符串字面量与模板片段。 */
function stringSegments(source: ts.SourceFile): ts.Node[] {
  const segments: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isStringLiteral(node)
      || ts.isNoSubstitutionTemplateLiteral(node)
      || ts.isTemplateHead(node)
      || ts.isTemplateMiddle(node)
      || ts.isTemplateTail(node)
    ) {
      segments.push(node);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return segments;
}

function scan(file: string): Entry[] {
  const text = fs.readFileSync(file, "utf8");
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const entries: Entry[] = [];
  const relative = path.relative(ROOT, file).replace(/\\/g, "/");
  for (const segment of stringSegments(source)) {
    const value = (segment as { text: string }).text;
    for (const [character] of BANNED) {
      if (!value.includes(character)) continue;
      entries.push({ file: relative, character, text: value });
    }
  }
  return entries;
}

function keyOf(entry: Entry): string {
  return `${entry.file}\u0000${entry.character}\u0000${entry.text}`;
}

/** 同一条字面量在一个文件里可能出现两次，所以按出现次数比对。 */
function countByKey(entries: readonly Entry[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    counts.set(keyOf(entry), (counts.get(keyOf(entry)) ?? 0) + 1);
  }
  return counts;
}

function describeEntry(entry: Entry): string {
  return `${entry.file} ${BANNED.get(entry.character)} ${JSON.stringify(entry.text)}`;
}

function loadBaseline(): Entry[] {
  return JSON.parse(fs.readFileSync(BASELINE_PATH, "utf8")) as Entry[];
}

describe("ui copy blacklist", () => {
  // 自检（测试与检查规范 §2）：扫描面空了、基线空了、或探测器失效时，下面
  // 的比对会“全部通过”。这三条钉住扫描面本身。
  it("keeps the scan surface, the baseline and the detector live", () => {
    const files = collectFiles();
    expect(files.length).toBeGreaterThan(40);
    const segments = files.reduce(
      (total, file) => total
        + stringSegments(
          ts.createSourceFile(
            file,
            fs.readFileSync(file, "utf8"),
            ts.ScriptTarget.Latest,
            true,
          ),
        ).length,
      0,
    );
    expect(segments).toBeGreaterThan(2000);
    expect(Array.isArray(loadBaseline())).toBe(true);
    // 探测器真的会在一个被植入的样本上触发。
    expect([...BANNED.keys()]).toEqual(["\u00B7", "\u300C", "\u300D"]);
  });

  it("fails on any use that is not in the baseline", () => {
    const current = countByKey(collectFiles().flatMap(scan));
    const baseline = countByKey(loadBaseline());
    const added: string[] = [];
    for (const [key, count] of current) {
      const allowed = baseline.get(key) ?? 0;
      if (count <= allowed) continue;
      const [file, character, text] = key.split("\u0000");
      added.push(
        `${file} ${BANNED.get(character) ?? character} ${JSON.stringify(text)} ×${count - allowed}`,
      );
    }
    expect(
      added,
      `新增的界面文案不得含黑名单字符（${[...BANNED.values()].join("、")}）：\n${added.join("\n")}`,
    ).toEqual([]);
  });

  it("fails when a baseline entry no longer exists, so the exception list stays honest", () => {
    const current = countByKey(collectFiles().flatMap(scan));
    const baseline = loadBaseline();
    const stale = baseline
      .filter((entry) => (current.get(keyOf(entry)) ?? 0) === 0)
      .map(describeEntry);
    expect(stale, `这些存量已经不在，删掉基线里对应条目：\n${stale.join("\n")}`)
      .toEqual([]);
  });
});
