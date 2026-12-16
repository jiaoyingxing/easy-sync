#!/usr/bin/env node
// 产物构建：把 package.json 的版本烧进真实核心，再把压缩后的核心装进
// 轻量启动入口，生成 Obsidian 读取的 main.js。
//
// 背景（2026-10-13 野外判读）：vault 里的 manifest.json 与 main.js 可能来自不同
// 安装（同步自身插件文件、商店更新中断、人工替换），此时代码会静默运行旧版本而
// 版本号显示为新版。把版本烧进产物后，诊断报告与自同步排序才能看见代际；
// 启动入口改写后仍由真实核心携带这枚构建戳（自同步冲突自动裁决，2026-11-28）。
//
// 冷启动分层（2026-12-15）：Obsidian 会先读入并求值 main.js，再等 onload 返回。
// 启动入口只保留一个轻量 BootstrapPlugin；真实插件核心经 zlib deflate+base64 内嵌为
// 字符串，等宿主到达 layout-ready 再解码并以 ES module 形式从 Blob URL 导入，
// 让真实实例接管。核心里的 `obsidian` 导入在构建期改接到启动壳安装的宿主桥
// （保留供重叠的重载导入使用），不依赖浏览器去解析宿主模块。这样启动时不再解析
// 2.6MB 的可执行代码，
// 同时仍保持单文件发布（三资产不变）。
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build, transform } from "esbuild";
import { zlibSync } from "fflate";
import { RELEASE_JS_MINIFY_CONFIG } from "./release-minify-config.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function resolveBuildStampOrderMs(pkg) {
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

export async function buildEasySyncBundle({ projectRoot = root } = {}) {
  const pkg = JSON.parse(
    readFileSync(path.join(projectRoot, "package.json"), "utf8"),
  );
  const { version } = pkg;
  const buildStamp =
    `easy-sync-build:v1:${resolveBuildStampOrderMs(pkg)}:${version}`;
  const define = {
    __EASY_SYNC_BUILD_VERSION__: JSON.stringify(version),
    __EASY_SYNC_BUILD_STAMP__: JSON.stringify(buildStamp),
  };
  const hostObsidianPlugin = {
    name: "easy-sync-host-obsidian",
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^obsidian$/ }, () => ({
        path: "obsidian",
        namespace: "easy-sync-host-obsidian",
      }));
      pluginBuild.onLoad(
        { filter: /.*/, namespace: "easy-sync-host-obsidian" },
        () => ({
          // Keep in sync with HOST_OBSIDIAN_GLOBAL_KEY in
          // src/deferred-plugin-bootstrap.ts.
          contents:
            "module.exports = window.__EASY_SYNC_HOST_OBSIDIAN__;",
          loader: "js",
        }),
      );
    },
  };

  const coreBuild = await build({
    entryPoints: [path.join(projectRoot, "src/main.ts")],
    bundle: true,
    external: ["https"],
    format: "esm",
    target: "es2020",
    write: false,
    metafile: true,
    logLevel: "silent",
    define,
    plugins: [hostObsidianPlugin],
  });
  const coreRaw = coreBuild.outputFiles[0].text;
  const coreMinified = (
    await transform(coreRaw, {
      ...RELEASE_JS_MINIFY_CONFIG,
      format: "esm",
    })
  ).code;
  const corePayloadBase64 = Buffer.from(
    zlibSync(Buffer.from(coreMinified, "utf8"), { level: 9 }),
  ).toString("base64");

  const bootstrapBuild = await build({
    entryPoints: [path.join(projectRoot, "src/bootstrap-main.ts")],
    bundle: true,
    external: ["obsidian", "https"],
    format: "cjs",
    target: "es2020",
    write: false,
    metafile: true,
    logLevel: "silent",
    define: {
      __EASY_SYNC_CORE_DEFLATE_BASE64__: JSON.stringify(corePayloadBase64),
      __EASY_SYNC_BUILD_STAMP__: JSON.stringify(buildStamp),
    },
  });
  const bootstrapRaw = bootstrapBuild.outputFiles[0].text;
  const bootstrapMinified = (
    await transform(bootstrapRaw, RELEASE_JS_MINIFY_CONFIG)
  ).code;

  return {
    version,
    buildStamp,
    coreRaw,
    coreMinified,
    bootstrapRaw,
    bootstrapMinified,
    coreMetafile: coreBuild.metafile,
    bootstrapMetafile: bootstrapBuild.metafile,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const bundle = await buildEasySyncBundle();
  writeFileSync(path.join(root, "main.js"), bundle.bootstrapRaw, "utf8");
  console.log(
    `[build-bundle] main.js <- ${path.basename("src/bootstrap-main.ts")} ` +
      `(deferred core: ${Buffer.byteLength(bundle.coreMinified, "utf8")}B code, ` +
      `${Buffer.byteLength(bundle.bootstrapRaw, "utf8")}B wrapped pre-minify)`,
  );
}
