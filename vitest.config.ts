import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // Node 环境没有 DOM 全局；补桩见该文件注释（本仓无 jsdom）。
    setupFiles: ["tests/setup/environment-stubs.ts"],
    // 不设全局 testTimeout / hookTimeout，保留 vitest 默认（test 5s / hook 10s），
    // 让真死循环与挂起尽快转红。重型扫描、子进程与大计算用例在使用点
    // （describe / it 的 timeout 选项）显式给 30s / 60s；口径见
    // docs/topics/测试与检查规范.md §8.6。
  },
  resolve: {
    alias: {
      obsidian: path.resolve(__dirname, "tests/__mocks__/obsidian.ts"),
    },
  },
});
