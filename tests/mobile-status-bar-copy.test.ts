/**
 * 「状态图标」开关的用户可见文案。
 *
 * 逐字钉住设置页「显示」页那一行的名称与说明句。2026-11-29 用户要求把
 * 桌面端右下角图标也纳入同一个开关，行名由「移动端状态图标」收为「状态图标」，
 * 说明句去掉「手机、平板」这个端别限定——两端同一行、同一句话。
 *
 * 文案里不写端别边界句：开关跨端生效，用户不需要在说明里自我解释在哪一端
 * 会看到什么；两端各自的机制差异由 `applyStatusIcon()` 承担，不塞进文案。
 */
import { describe, expect, it } from "vitest";
import { I18n } from "../src/i18n";

describe("status icon toggle copy", () => {
  const zh = new I18n("zh-cn");
  const en = new I18n("en");

  it("pins the display-page toggle name and description verbatim", () => {
    expect(zh.t("settings.statusIcon.name")).toBe("状态图标");
    expect(zh.t("settings.statusIcon.desc")).toBe(
      "在右下角常驻显示同步状态图标，随同步状态变化；点击可立即同步或查看同步详情。",
    );
    expect(en.t("settings.statusIcon.name")).toBe("Status icon");
    expect(en.t("settings.statusIcon.desc")).toBe(
      "Show a persistent sync status icon in the bottom corner; it changes with the sync state. Click to start a sync or view sync details.",
    );
  });
});
