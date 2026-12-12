/**
 * 设置页实现入口（2026-12-12 按页拆分）：页面各住 `pages/`，共享面在
 * 根目录；`src/ui/settings-tab.ts` 只做兼容再导出。
 */
export * from "./links";
export * from "./footer";
export * from "./row-activation";
export * from "./rule-row";
export * from "./sync-mode";
export * from "./root";
export * from "./pages/login";
export * from "./pages/community-plugins";
export * from "./pages/scope";
export * from "./pages/auto-sync";
export * from "./pages/display";
export * from "./pages/about";
export * from "./pages/maintenance";
export * from "./pages/support";
export * from "./tab";