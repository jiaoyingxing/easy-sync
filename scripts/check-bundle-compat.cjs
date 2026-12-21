// 产物兼容门：防止 main.js 携带旧版 WKWebView / JavaScriptCore 无法解析的较新语法。
//
// 背景（2026-08-25，GitHub issue #13）：esbuild 在未显式指定 --target 时会隐式读取
// tsconfig.json 的 "target": "ES2020"，而该路径下对类静态字段的降级会生成 ES2022 的
// class static initialization block（`static { ... }`）。iOS 15.5 的 WKWebView
// （Safari 15.5 内核）无法解析该语法 → 整个 main.js 解析失败 → Obsidian 仅报
// "plugin failed to load"。构建命令现显式声明 --target=es2020（产物为严格 ES2020
// 语法子集），本脚本作为防回归门：产物中出现 `static {` 即构建失败。
//
// 2026-12-20（冷启动双层入口之后）：main.js 的外壳只是轻量 BootstrapPlugin，真实
// 插件核心由 build-bundle.mjs 以 zlib deflate + base64 内嵌成字符串，等宿主
// layout-ready 再解码导入。只扫 main.js 文本看不到压缩核心，所以本门同时解码内嵌
// 核心逐份检查；找不到/解不开核心也判失败（否则门会静默退化成只扫外壳）。外壳里
// 的明文构建戳仍必须保留（自同步排序从 main.js 文本读取）。
//
// 用法：由 `npm run build` 末尾调用；也可单独执行 `node scripts/check-bundle-compat.cjs`。
// 测试可用 `--bundle <path>` 指向临时产物，避免覆盖/依赖仓库根的 main.js。

const fs = require("fs");
const path = require("path");
const { strFromU8, unzlibSync } = require("fflate");

const STATIC_BLOCK = /static\s*\{/;

function parseBundlePath(argv) {
  let bundle = path.join(__dirname, "..", "main.js");
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--bundle") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        console.error("[check-bundle-compat] FAIL: --bundle needs a path");
        process.exit(2);
      }
      bundle = path.resolve(value);
      i += 1;
      continue;
    }
    console.error(`[check-bundle-compat] FAIL: unexpected argument: ${token}`);
    process.exit(2);
  }
  return bundle;
}

function firstMatchIndex(text) {
  const match = STATIC_BLOCK.exec(text);
  return match ? match.index : -1;
}

function lineOf(text, index) {
  return text.slice(0, index).split("\n").length;
}

/**
 * Extract and decode every zlib+base64 string literal embedded by
 * build-bundle.mjs. Non-payload base64-looking literals are ignored; the caller
 * fails closed when nothing decodes.
 */
function decodeEmbeddedCores(code) {
  const cores = [];
  // 256+ base64 chars: shorter literals cannot be the compressed core.
  const literal = /(["'])([A-Za-z0-9+/]{256,}={0,2})\1/g;
  let match;
  while ((match = literal.exec(code)) !== null) {
    try {
      cores.push(strFromU8(unzlibSync(Buffer.from(match[2], "base64"))));
    } catch {
      // Not a zlib payload; keep looking for the real core.
    }
  }
  return cores;
}

const bundlePath = parseBundlePath(process.argv.slice(2));
if (!fs.existsSync(bundlePath)) {
  console.error(`[check-bundle-compat] FAIL: bundle not found: ${bundlePath}`);
  process.exit(1);
}

const code = fs.readFileSync(bundlePath, "utf8");
const bundleName = path.basename(bundlePath);

const outerStaticAt = firstMatchIndex(code);
if (outerStaticAt >= 0) {
  const line = lineOf(code, outerStaticAt);
  console.error(
    `[check-bundle-compat] FAIL: bundle contains class static initialization block (` +
      `ES2022 syntax, not parseable by iOS 15.x WKWebView) at ${bundleName}:${line}. ` +
      `Class static fields are lowered to plain assignments under --target=es2020; ` +
      `a literal \`static {}\` block in source or an esbuild behavior change is the likely cause.`
  );
  process.exit(1);
}

const cores = decodeEmbeddedCores(code);
if (cores.length === 0) {
  console.error(
    "[check-bundle-compat] FAIL: no decodable compressed core payload found in " +
      `${bundleName}. The compatibility gate decodes the zlib+base64 core embedded by ` +
      "scripts/build-bundle.mjs; refusing to pass without inspecting it (build-bundle.mjs " +
      "must embed the core before this gate runs)."
  );
  process.exit(1);
}

for (let index = 0; index < cores.length; index += 1) {
  const core = cores[index];
  const coreStaticAt = firstMatchIndex(core);
  if (coreStaticAt >= 0) {
    const line = lineOf(core, coreStaticAt);
    console.error(
      `[check-bundle-compat] FAIL: embedded compressed core #${index + 1} contains class ` +
        `static initialization block (ES2022 syntax, not parseable by iOS 15.x WKWebView) ` +
        `at decoded core:${line}. Class static fields are lowered to plain assignments ` +
        `under --target=es2020; a literal \`static {}\` block in source or an esbuild ` +
        `behavior change is the likely cause.`
    );
    process.exit(1);
  }
}

if (!/easy-sync-build:v1:\d{1,15}:[0-9A-Za-z.+-]+/.test(code)) {
  console.error(
    "[check-bundle-compat] FAIL: main.js has no plain-text build stamp. " +
      "Self-sync ordering reads it from main.js text; keep it outside the compressed core payload.",
  );
  process.exit(1);
}

console.log(
  `[check-bundle-compat] OK: ${bundleName} (${Buffer.byteLength(code, "utf8")} B on disk / ` +
    `${code.length} chars), no class static initialization block in the bootstrap or ` +
    `${cores.length} embedded compressed core(s), ES2020 syntax floor enforced.`
);
