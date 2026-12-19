import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// 文档写回硬门（scripts/docs/check-doc-audit.mjs）：回潮、单轮超预算、已超登记增长都应失败。
const repoRoot = resolve(".");
const skillRoot = process.env.DOC_SYNC_SKILL ?? join(homedir(), ".codex", "skills", "obsidian-plugin-doc-sync");
const audit = join(skillRoot, "scripts", "doc-audit.mjs");
const gate = join(repoRoot, "scripts", "docs", "check-doc-audit.mjs");

function writeDoc(project: string, rel: string, text: string): void {
  const target = join(project, rel);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text, "utf8");
}

function git(project: string, ...args: string[]): void {
  execFileSync("git", ["-C", project, ...args], { stdio: "ignore" });
}

function makeDocFixture(project: string, options: { projectContext?: string; currentStatus?: string } = {}): void {
  writeDoc(project, "package.json", "{}\n");
  writeDoc(project, "manifest.json", "{}\n");
  for (const rel of ["docs/dev-logs", "docs/topics", "docs/temp", "docs/archive"]) {
    mkdirSync(join(project, rel), { recursive: true });
  }
  writeDoc(project, "docs/core/PROJECT_CONTEXT.md", options.projectContext ?? "# 项目背景\n");
  writeDoc(project, "docs/core/CURRENT_STATUS.md", options.currentStatus ?? "# CURRENT_STATUS\n\n- 初始短状态。\n");
  writeDoc(project, "docs/core/DECISIONS.md", "# DECISIONS\n");
  writeDoc(project, "docs/core/HANDOFF_PROMPT.md", "# HANDOFF\n");
  git(project, "init");
  git(project, "config", "user.email", "doc-gate-test@example.com");
  git(project, "config", "user.name", "Doc Gate Test");
  git(project, "add", ".");
  git(project, "commit", "-m", "initial");
}

function runGate(project: string) {
  return spawnSync(process.execPath, [gate], {
    cwd: project,
    encoding: "utf8",
    env: { ...process.env, DOC_SYNC_SKILL: skillRoot },
  });
}

function withFixture(
  options: { projectContext?: string; currentStatus?: string },
  run: (project: string) => void,
): void {
  const project = mkdtempSync(join(tmpdir(), "easy-sync-doc-write-gate-"));
  try {
    makeDocFixture(project, options);
    run(project);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

describe("document write gate", () => {
  it("blocks writeRelapse while the heavy entry remains, allows after trimmed", () => {
    if (!existsSync(audit)) return;
    withFixture(
      {
        projectContext: "# 项目背景\n\n- doc-audit 读取面处置：currentStatus=9000/6000；by=2099-12-31\n",
        currentStatus: "# CURRENT_STATUS\n\n更新日期：2026-12-01\n\n- 现役一句。\n",
      },
      (project) => {
        writeDoc(project, "docs/core/CURRENT_STATUS.md", `# CURRENT_STATUS\n\n更新日期：2026-12-01\n\n- ${"累积说明。".repeat(180)}\n`);
        git(project, "add", ".");
        git(project, "commit", "-m", "heavy-append");
        const red = runGate(project);
        expect(red.status).toBe(1);
        expect(red.stderr).toContain("写回回潮");

        writeDoc(project, "docs/core/CURRENT_STATUS.md", "# CURRENT_STATUS\n\n更新日期：2026-12-01\n\n- 现役一句。\n");
        git(project, "add", ".");
        git(project, "commit", "-m", "trim-back");
        const green = runGate(project);
        expect(green.status).toBe(0);
      },
    );
  }, 30000);

  it("blocks a current-round core doc net increase over the write budget", () => {
    if (!existsSync(audit)) return;
    withFixture({}, (project) => {
      writeDoc(project, "docs/core/CURRENT_STATUS.md", `# CURRENT_STATUS\n\n${"状态说明。".repeat(400)}\n`);
      git(project, "add", ".");
      const red = runGate(project);
      expect(red.status).toBe(1);
      expect(red.stderr).toContain("本轮新增写回超过单轮预算");

      writeDoc(project, "docs/core/CURRENT_STATUS.md", `# CURRENT_STATUS\n\n${"状态说明。".repeat(100)}\n`);
      git(project, "add", ".");
      const green = runGate(project);
      expect(green.status).toBe(0);
    });
  }, 30000);

  it("freezes an already-over-registration role: shrink allowed, growth blocked", () => {
    if (!existsSync(audit)) return;
    const projectContext = "# 项目背景\n\n- doc-audit 读取面处置：currentStatus=9000/6000；by=2099-12-31\n";
    withFixture(
      { projectContext, currentStatus: `# CURRENT_STATUS\n\n${"状态说明。".repeat(2500)}\n` },
      (project) => {
        writeDoc(project, "docs/core/CURRENT_STATUS.md", `# CURRENT_STATUS\n\n${"状态说明。".repeat(2499)}补充\n`);
        git(project, "add", ".");
        const shrinking = runGate(project);
        expect(shrinking.status).toBe(0);

        writeDoc(project, "docs/core/CURRENT_STATUS.md", `# CURRENT_STATUS\n\n${"状态说明。".repeat(2500)}\n补充\n`);
        git(project, "add", ".");
        const growing = runGate(project);
        expect(growing.status).toBe(1);
        expect(growing.stderr).toContain("已超登记的角色只能回收、不得继续增长");
      },
    );
  }, 30000);
});
