import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// 发布状态生成器（scripts/docs/gen-release-status.mjs）：单源记录刷新三处，手改或漏改都应被 --check 抓到。
const generator = resolve("scripts/docs/gen-release-status.mjs");

function write(project: string, rel: string, content: string): void {
  const file = join(project, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
}

function run(project: string, ...args: string[]) {
  return spawnSync(process.execPath, [generator, ...args], { cwd: project, encoding: "utf8" });
}

function withReleaseFixture(runTest: (project: string) => void): void {
  const project = mkdtempSync(join(tmpdir(), "easy-sync-release-status-"));
  try {
    write(project, "release-records.json", JSON.stringify({
      schema: 1,
      releases: [{
        version: "1.8.3",
        releasedOn: "2026-12-16",
        releasedAt: "2026-12-16 16:12:59 +08:00",
        releaseId: "484455511",
        tagObject: "8d01e64c",
        publicCommit: "49137de",
        mainJsBytes: 941298,
        stylesCssBytes: 104400,
        manifestJsonBytes: 354,
        buildStamp: "1797405863335",
        archivePackage: "20261216-023009",
        releaseLog: "20261216-161435",
      }],
    }));
    write(project, "docs/archive/2026-12/20261216-023009 示例发布辅助包.md", "# 示例\n");
    write(project, "docs/dev-logs/2026-12/20261216-161435 示例发布.md", "# 示例\n");
    write(project, "docs/core/HANDOFF_PROMPT.md", "# HANDOFF\n\n## 发布状态\n\n<!-- release-status:begin -->\n<!-- release-status:end -->\n");
    write(project, "docs/core/CURRENT_STATUS.md", "# CURRENT_STATUS\n\n## 当前阶段\n\n<!-- release-current:begin -->\n<!-- release-current:end -->\n");
    write(project, "docs/topics/发布构建与产物压缩.md", "# 发布构建与产物压缩\n\n## 1. 为什么压\n\n<!-- release-assets:begin -->\n<!-- release-assets:end -->\n");
    runTest(project);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

describe("release status generator", () => {
  it("writes all three blocks from the single record and catches manual or stale blocks", () => {
    withReleaseFixture((project) => {
      const written = run(project, "--write");
      expect(written.status).toBe(0);
      expect(run(project, "--check").status).toBe(0);

      const handoff = readFileSync(join(project, "docs/core/HANDOFF_PROMPT.md"), "utf8");
      expect(handoff).toContain("| 1.8.3 | 2026-12-16 | `484455511` | `8d01e64c` | 941,298 B | 归档 `20261216-023009`；发布轮日志 `20261216-161435` |");
      expect(handoff).toContain("**当前已发布：1.8.3（2026-12-16 16:12:59 +08:00）**");
      expect(readFileSync(join(project, "docs/core/CURRENT_STATUS.md"), "utf8")).toContain("**1.8.3 已发布**");
      expect(readFileSync(join(project, "docs/topics/发布构建与产物压缩.md"), "utf8")).toContain("- **现役发布资产（1.8.3，2026-12-16）**：`main.js` **941,298 B**");

      write(project, "docs/topics/发布构建与产物压缩.md", readFileSync(join(project, "docs/topics/发布构建与产物压缩.md"), "utf8").replace("941,298 B", "999,999 B"));
      const edited = run(project, "--check");
      expect(edited.status).toBe(1);
      expect(edited.stderr).toContain("发布构建与产物压缩.md");
      expect(run(project, "--write").status).toBe(0);

      const records = JSON.parse(readFileSync(join(project, "release-records.json"), "utf8"));
      records.releases[0].version = "1.8.4";
      records.releases[0].releasedOn = "2026-12-18";
      records.releases[0].mainJsBytes = 950000;
      write(project, "release-records.json", JSON.stringify(records));
      expect(run(project, "--check").status).toBe(1);
      expect(run(project, "--write").status).toBe(0);
      expect(run(project, "--check").status).toBe(0);
      expect(readFileSync(join(project, "docs/core/CURRENT_STATUS.md"), "utf8")).toContain("**1.8.4 已发布**");
    });
  });

  it("rejects a record whose archive package cannot be found", () => {
    withReleaseFixture((project) => {
      const records = JSON.parse(readFileSync(join(project, "release-records.json"), "utf8"));
      records.releases[0].archivePackage = "20990101-000000";
      write(project, "release-records.json", JSON.stringify(records));
      const result = run(project, "--check");
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("归档包 20990101-000000 在 docs/archive/ 下找不到");
    });
  });
});
