import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

function write(root: string, relative: string, text: string): void {
  const target = join(root, relative);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text, "utf8");
}

/** 与 `check-doc-system` 对齐的完整 `check` 声明；弹框契约已归全量测试，不在此重复。 */
export const COMPLETE_DOC_SYSTEM_CHECK =
  "npm run check:docs && node scripts/dev/check-hooks.mjs";

/** 最小文档体系形状夹具：足以让 check-doc-system 只对声明的必查门表态。 */
export function writeDocSystemFixture(root: string): void {
  for (const role of ["core", "dev-logs", "topics", "temp", "archive"]) {
    mkdirSync(join(root, "docs", role), { recursive: true });
  }
  for (const core of ["CURRENT_STATUS.md", "DECISIONS.md", "HANDOFF_PROMPT.md", "PROJECT_CONTEXT.md"]) {
    write(root, `docs/core/${core}`, "# core\n");
  }
  write(root, "docs/topics/INDEX.md", "# 专题索引\n\n生成物：由脚本生成。\n");
  write(
    root,
    "AGENTS.md",
    [
      "# AGENTS",
      "",
      "## 进入",
      "",
      "## 写哪里",
      "",
      "| 任务 | 必读 | 读到哪停 |",
      "| --- | --- | --- |",
      "| 选命令 / 加入口 / 排查工具 | [scripts/INDEX.md](scripts/INDEX.md) | 命中行 |",
      "",
      "## 边界",
      "## 汇报",
      "## 临时产物",
      "## 收口",
      "",
    ].join("\n"),
  );
  write(
    root,
    "scripts/INDEX.md",
    "| 任务 | 用途 | 命令 | 前置 | 失败处置 |\n| --- | --- | --- | --- | --- |\n",
  );
}

export function writeDocSystemPackage(
  root: string,
  options: { docChecks: readonly string[]; check?: string },
): void {
  write(
    root,
    "package.json",
    JSON.stringify({
      scripts: {
        check: options.check ?? COMPLETE_DOC_SYSTEM_CHECK,
        "check:docs": options.docChecks.map((entry) => `node ${entry}`).join(" && "),
      },
    }),
  );
}
