import { existsSync, readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * 2026-10-16（Q4，用户已认可方向「甲案」）：公开仓 `npm test` 必红的根治门。
 *
 * 背景：公开仓只投影源码树的一部分。`scripts/` 里只有构建链那四个脚本会投影，
 * 探针与内部部署脚本按历轮披露边界**不投影**。于是"读 `scripts/` 下未投影脚本"
 * 的测试在源码仓全绿、在公开仓必红（实跑：`graph-contract-fixtures` 5 failed／8，
 * `dev-deploy-safety` 7 failed／7，原因都是 ENOENT）。2026-09-14 的 1.4.4 投影
 * 记录把其中两件**刻意**补进公开仓，理由只写了披露安全（"无本机路径与 vault 名"），
 * **从未评估可运行性**；1.3.x 则明确不投影。
 *
 * 本门管的是**根因**而不是再修一次症状：任何测试只要引用未投影的 `scripts/` 路径，
 * 就必须同时出现在下面的"不投影测试"名单里——新增依赖会当场变红，逼出一次显式决定
 * （要么自带缺件守卫、要么进名单），而不是等公开仓跑红才发现。
 *
 * 名单口径：进名单＝**该文件不进公开仓投影**。名单里的文件在公开仓不存在，
 * 因此本门只用"现存文件＋引用"判红，不反过来要求名单项必须存在（两仓都能跑）。
 */

/** 会随公开仓投影出去的脚本（构建链五件；见 PROJECT_CONTEXT「构筑物构建与压缩」）。 */
const PROJECTED_SCRIPTS = new Set([
  "scripts/build-bundle.mjs",
  "scripts/check-bundle-compat.cjs",
  "scripts/check-lockfile-ci.ps1",
  "scripts/minify-release-artifacts.mjs",
  "scripts/release-minify-config.mjs",
]);

/**
 * 明确不投影的测试文件（公开仓 `main` 侧也没有它们）。
 * `dev-deploy-safety` 与 `graph-contract-fixtures`＝2026-10-16 定案补入：它们读
 * dev-deploy 部署脚本与 probes 目录下的私有脚本，公开仓没有这些文件。1.6.0 已从公开仓
 * 删除，1.6.2 整目录复制时被带回，2026-10-29 随投影脚本再次删除。
 * `dev-cli-wrapper`＝2026-10-29 补入：它测的是开发期宿主包装器 obsidian.mjs
 * （dev 目录下的 CLI 守卫），本就不在投影面，公开仓没有该脚本。
 * `release-projection`＝2026-10-29 补入：它测 scripts/release/ 的投影脚本，
 * 该目录不投影（投影规则本身只在源码面维护）。
 *
 * 名单里允许存在「两仓都已删除」的条目（本门只判现存文件＋引用），但死条目会误导
 * 后来者：2026-10-29 清掉了随死代码删除的 recovery-rename-spelling-reflection。
 *
 * 本名单与 scripts/release/projection-policy.json 的 exclude 必须一致：
 * 下面第三条用例在源码面（该 JSON 存在时）做交叉校验，公开面没有该文件则跳过。
 */
const NOT_PROJECTED_TESTS = new Set([
  "tests/dev-deploy-safety.test.ts",
  "tests/graph-contract-fixtures.test.ts",
  "tests/dev-cli-wrapper.test.ts",
  "tests/release-projection.test.ts",
  // 2026-11-12 补入：真宿主冒烟探针的回归守卫读 scripts/smoke/host-round.mjs
  // （开发期只读冒烟脚本），该目录不投影。
  "tests/smoke-host-round.test.ts",
  // 2026-11-12 补入：提交门与文档工具链的行为测试直接跑 scripts/dev 与
  // scripts/docs 下的开发脚本，这些目录不投影。
  "tests/dev-gate-scripts.test.ts",
  // 2026-12-19 补入：release 状态生成器与文档写回门只存在于源码仓
  // scripts/docs；公开仓不投影 docs，两件测试必须在公开面移除。
  // 同日公开仓 1.8.4 CI 的 verify 因子目录测试漏过旧的一层扫描而报
  // MODULE_NOT_FOUND；下面的扫描同时改为递归 tests/。
  "tests/scripts/doc-release-status.test.ts",
  "tests/scripts/doc-write-gate.test.ts",
  // 2026-12-21 补入：第三轮 Review 修复新增的文档/工具链行为测试，直接读取
  // 源码仓才有的 scripts/docs、scripts/dev 与 vendor 检查器；公开仓不投影这些
  // 脚本，两件测试同样不进公开面。
  "tests/scripts/doc-gates.test.ts",
  "tests/scripts/tooling-gates.test.ts",
]);

/** 引号里出现的 scripts 路径（够用的启发式：不走注释与正则误伤）。 */
function referencedScriptPaths(source: string): string[] {
  const matches = [...source.matchAll(/["'`](scripts\/[^"'`\s]+)["'`]/g)];
  return [...new Set(matches.map((match) => match[1]))];
}

/** tests/ 的主体在顶层，但脚本／工具测试可位于子目录；公开面依赖门须递归。 */
function testFilesUnder(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) files.push(...testFilesUnder(path));
    else if (entry.name.endsWith(".test.ts")) files.push(path);
  }
  return files;
}

describe("public projection dependency gate", () => {
  // 超时分档（2026-10-17，B12 时基健康）：本条是**整仓扫描型**门——同步读遍
  // `tests/` 下全部用例文件（2026-11-12 实测 265 个 / 6,289,910 B ≈ 6.0 MiB）。耗时由仓库规模与磁盘／杀软
  // 负载决定，不属判据；给 30s 余量（实测 58–126ms，余量 ≳238x）。
  it("keeps every test that reads a non-projected script on the not-projected list", () => {
    const offenders: Array<{ file: string; script: string }> = [];
    const scanned = testFilesUnder("tests");
    for (const file of scanned) {
      const source = readFileSync(file, "utf8");
      for (const script of referencedScriptPaths(source)) {
        if (PROJECTED_SCRIPTS.has(script)) continue;
        if (NOT_PROJECTED_TESTS.has(file)) continue;
        offenders.push({ file, script });
      }
    }

    // 一条都不用"提醒"，直接给出文件与脚本路径，便于当场决定归属。
    expect(offenders).toEqual([]);
    // 反假绿（2026-10-16 检查体检轮）：这条门判的是"没发现违规"，所以必须证明
    // **探测器真的在工作**——扫描面非空、且抽取器能从真实文件里抽出引用。
    // 否则目录改名／正则写坏都会让门静默变绿。
    expect(scanned.length).toBeGreaterThan(100);
    const detectorProof = referencedScriptPaths(
      readFileSync("tests/build-version.test.ts", "utf8"),
    );
    expect(detectorProof).toContain("scripts/build-bundle.mjs");
  }, 30_000);

  it("keeps the not-projected list explicit and duplicate-free", () => {
    const entries = [...NOT_PROJECTED_TESTS];

    expect(new Set(entries).size).toBe(entries.length);
    for (const entry of entries) {
      expect(entry.startsWith("tests/")).toBe(true);
      expect(entry.endsWith(".test.ts")).toBe(true);
    }

    // 构建链脚本是投影面的一部分：把它们误列进"不投影"会让门失去意义。
    for (const script of PROJECTED_SCRIPTS) {
      expect(script.startsWith("scripts/")).toBe(true);
    }
  });

  // 交叉校验（2026-10-29）：本名单为公开面自足而硬编码，投影规则在
  // scripts/release/projection-policy.json 另存一份机读来源。两份漂移会让投影
  // 脚本删错文件或留下不该有的文件，所以源码面必须逐项相等；公开仓没有
  // `scripts/`，该 JSON 不存在时直接跳过（本文件在公开面照常可跑）。
  it("keeps the projection policy in sync with this list", () => {
    // 路径按段拼装：本门用「引号里的 scripts 路径」做启发式，直接写成字面量会把
    // 本文件自己也判成依赖未投影脚本（本文件必须在公开面可跑）。
    const policyPath = ["scripts", "release", "projection-policy.json"].join("/");
    if (!existsSync(policyPath)) return;
    const policy = JSON.parse(readFileSync(policyPath, "utf8"));
    expect([...policy.exclude].sort()).toEqual([...NOT_PROJECTED_TESTS].sort());
    for (const script of PROJECTED_SCRIPTS) {
      expect(policy.include).toContain(script);
    }
  });
});
