import type { Setting, SettingDefinitionPage } from "obsidian";
import type EasySyncPlugin from "../../../main";
import type { I18nFn } from "../../confirm-modal";
import {
  applyNotificationPopupsRow,
  applyStatusIconRow,
  renderStatusIconLegendRow,
  type SettingsPageRowHost,
} from "../../settings-page-rows";
import { STATUS_ICON_LEGEND_ROWS } from "../../status-icon-legend";

/** 显示页（2026-10-11 拍板为入口页；后续新设置进本页）。 */
export function buildDisplayPage(
  t: I18nFn,
  plugin: EasySyncPlugin,
  host: SettingsPageRowHost,
): SettingDefinitionPage {
  return {
    type: "page",
    name: t("settings.group.display"),
    items: [
      {
        name: t("settings.notificationPopups.name"),
        render: (setting) => applyNotificationPopupsRow(setting, host),
      },
      {
        name: t("settings.statusIcon.name"),
        // 跨端常备行（2026-11-29 用户要求把桌面端也纳入同一个开关）：
        // 桌面常规 UI 控制本插件状态项显隐，移动端 UI 形态控制宿主隐藏
        // 状态栏的强显。定义树常备、渲染时无平台可见谓词——两端同一行同一句。
        render: (setting) => applyStatusIconRow(setting, host),
      },
      // 图标含义说明（2026-11-29 用户拍板）：带标题分组，复用「我的其他插件」
      // 那组的紧凑行节奏，但图标裸用、颜色按真实状态、每行一行字。它是说明
      // 不是控件——不随上面的开关联动，开关关掉也照常显示（关闭后用户仍可能
      // 想查某个图标的意思，或已经看到了那枚图标）。
      {
        type: "group",
        cls: "mod-list easy-sync-status-legend",
        heading: t("settings.statusIconLegend.heading"),
        items: STATUS_ICON_LEGEND_ROWS.map((row) => ({
          name: t(`settings.statusIconLegend.row.${row.key}`),
          searchable: false,
          render: (setting: Setting) =>
            renderStatusIconLegendRow(setting, row, t),
        })),
      },
    ],
  };
}
