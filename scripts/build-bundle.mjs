#!/usr/bin/env node
// 产物构建：把 package.json 的版本烧进 bundle，让运行中的插件能识别自己的代际。
//
// 背景（2026-10-13 野外判读）：vault 里的 manifest.json 与 main.js 可能来自不同
// 安装（同步自身插件文件、商店更新中断、人工替换），此时插件会静默运行旧代码而
// 版本号显示为新版——已修缺陷复活、诊断报告版本字段误导判读。把版本烧进产物后，
// 运行时即可对照「代码内版本」与 manifest 版本（诊断报告技术节），不一致可被看见。
//
// esbuild 选项与原先内联命令逐字等价（JS API 与 CLI 产物已实测逐字节相同），
// 只多 define；版本与构建戳都取自 package.json，确定性不变。构建戳是同一版本
// 重新构建时的排序依据（2026-11-28 自同步冲突自动裁决）：发布构建读
// `easySyncBuildStamp`（源码仓与公开仓读同一份投影，保持可复现）；开发部署用
// `EASY_SYNC_BUILD_STAMP_MS` 覆盖，不投影、不发布。
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(
  readFileSync(path.join(root, "package.json"), "utf8"),
);
const { version } = pkg;

function resolveBuildStampOrderMs() {
  const override = process.env.EASY_SYNC_BUILD_STAMP_MS;
  if (override !== undefined && override.trim() !== "") {
    const parsed = Number(override);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new Error(
        `EASY_SYNC_BUILD_STAMP_MS must be a positive integer (got "${override}")`,
      );
    }
    return parsed;
  }
  const baked = Number(pkg.easySyncBuildStamp ?? 0);
  if (!Number.isSafeInteger(baked) || baked < 0) {
    throw new Error(
      `package.json easySyncBuildStamp must be a non-negative integer (got "${pkg.easySyncBuildStamp}")`,
    );
  }
  return baked;
}

const buildStamp =
  `easy-sync-build:v1:${resolveBuildStampOrderMs()}:${version}`;

await build({
  entryPoints: [path.join(root, "src/main.ts")],
  bundle: true,
  external: ["obsidian", "https"],
  format: "cjs",
  target: "es2020",
  outfile: path.join(root, "main.js"),
  define: {
    __EASY_SYNC_BUILD_VERSION__: JSON.stringify(version),
    __EASY_SYNC_BUILD_STAMP__: JSON.stringify(buildStamp),
  },
  logLevel: "info",
});
