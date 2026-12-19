import type { SettingDefinitionPage } from "obsidian";
import type EasySyncPlugin from "../../../main";
import type { I18nFn } from "../../confirm-modal";
import {
  applyCommunityPluginScopeRow,
  type SettingsPageRowHost,
} from "../../settings-page-rows";
import { buildSettingRuleRow } from "../rule-row";

/**
 * 根级「社区插件同步」页（2026-11-10 用户点名）：把原同步范围页「同步内容」里的
 * 社区插件／社区插件数据两行整体搬来，行实现与说明句不变。
 */
export function buildCommunityPluginSyncPage(
  t: I18nFn,
  plugin: EasySyncPlugin,
  refresh: () => void,
): SettingDefinitionPage {
  const host: SettingsPageRowHost = {
    plugin,
    t,
    refresh,
    noteExclusionChange: () => undefined,
  };
  return {
    type: "page",
    name: t("settings.communityPluginsSyncPage.name"),
    items: [
      // 2026-11-10 拆页同步拆规则：原同步范围页「内容板块」那条（⚙ 逐插件参与）
      // 随社区插件两行搬来这里，单独一条、独立「我知道了」记忆。
      buildSettingRuleRow(t, plugin, host, "communityPluginsBrief"),
      {
        name: t("settings.syncCommunityPlugins.name"),
        desc: t("settings.syncCommunityPlugins.desc"),
        render: (setting) => applyCommunityPluginScopeRow(setting, host, "files"),
      },
      {
        name: t("settings.syncPluginData.name"),
        desc: t("settings.syncPluginData.desc"),
        render: (setting) => applyCommunityPluginScopeRow(setting, host, "data"),
      },
    ],
  };
}
