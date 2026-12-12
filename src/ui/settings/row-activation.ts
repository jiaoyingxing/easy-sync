/**
 * 整行可点的共用交互（2026-12-12 收口）：根级「打开同步面板」、支持页插件行与
 * 联系行原来各手写一遍 role／tabindex／Enter／空格，抽到一处，以后新增行不会
 * 漏掉键盘路径。`role` 随语义走：动作行走 button，跳转／外链行走 link。
 */
export function makeRowActivatable(
  settingEl: HTMLElement,
  activate: () => void,
  role: "button" | "link" = "link",
): void {
  settingEl.addClass("mod-navigable");
  settingEl.setAttribute("role", role);
  settingEl.setAttribute("tabindex", "0");
  // onclick／onkeydown 赋值幂等：update() 重跑回调不会叠加监听。
  settingEl.onclick = () => activate();
  settingEl.onkeydown = (event: KeyboardEvent) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    settingEl.click();
  };
}
