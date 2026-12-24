/**
 * 手机强显状态栏的底部避让量。
 *
 * Obsidian 1.16.2 原生手机界面会给 body 写入
 * `--native-toolbar-clearance`（原生底部控件顶端到屏幕底部的距离），
 * 优先用它再加一个宿主小间距，避免状态图标被右下角“＋”等原生按钮盖住。
 * Android 1.16.2 实测 nativeChrome 已启用却没有写这个变量；官方 CSS 自己
 * 用 `var(--native-toolbar-clearance, 76px)` 回退，这里保持一致。
 * 旧界面不消费该变量（关闭原生界面后它可能仍残留在 body 上），仍按实际
 * 可见的 `.mobile-navbar` 高度让位；没有底部导航栏时返回 null。
 */
export function resolveMobileStatusBarBottomOffset(
  nativeToolbarClearance: string,
  nativeChrome: boolean,
  navbarDisplay: string,
  navbarHeight: string,
): string | null {
  const clearance = nativeChrome
    ? nativeToolbarClearance.trim() || "76px"
    : "";
  if (clearance) {
    return `calc(${clearance} + var(--size-4-2, 8px))`;
  }
  if (navbarDisplay === "none") return null;
  const height = navbarHeight.trim();
  return height || null;
}
