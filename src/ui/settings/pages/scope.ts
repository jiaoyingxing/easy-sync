import type { Setting, SettingDefinitionPage } from "obsidian";
import type EasySyncPlugin from "../../../main";
import type { I18nFn } from "../../confirm-modal";
import {
  applyExcludedFoldersRow,
  applyMaxFileSizeRow,
  applyScopeToggleRow,
  type ScopeToggleRowConfig,
  type SettingsPageRowHost,
} from "../../settings-page-rows";
import { buildSettingRuleRow } from "../rule-row";

/**
 * 同步范围页（2026-10-11 拍板）：同步排除两项置顶＋「同步内容」分组；
 * 规则按板块拆分（2026-10-12 拍板）——排除板块一条、内容板块一条。
 */
export function buildScopePage(
  t: I18nFn,
  plugin: EasySyncPlugin,
  host: SettingsPageRowHost,
): SettingDefinitionPage {
  const scopeToggles: ScopeToggleRowConfig[] = [
    {
      key: "settings.syncPluginFiles",
      get: () => plugin.syncPluginFiles,
      patch: (value) => ({ syncPluginFiles: value }),
    },
    {
      key: "settings.syncCorePlugins",
      get: () => plugin.syncCorePlugins,
      patch: (value) => ({ syncCorePlugins: value }),
    },
    {
      key: "settings.syncEditor",
      get: () => plugin.syncEditorSettings,
      patch: (value) => ({ syncEditorSettings: value }),
    },
    {
      key: "settings.syncAppearance",
      get: () => plugin.syncAppearance,
      patch: (value) => ({ syncAppearance: value }),
    },
    {
      key: "settings.syncThemes",
      get: () => plugin.syncThemes,
      patch: (value) => ({ syncThemes: value }),
    },
    {
      key: "settings.syncHotkeys",
      get: () => plugin.syncHotkeys,
      patch: (value) => ({ syncHotkeys: value }),
    },
    {
      key: "settings.syncBookmarks",
      get: () => plugin.syncBookmarks,
      patch: (value) => ({ syncBookmarks: value }),
    },
  ];
  return {
    type: "page",
    name: t("settings.syncScope.name"),
    items: [
      buildSettingRuleRow(t, plugin, host, "scopeExclusionDeviceOnly"),
      {
        name: t("settings.syncExclusion.folders.name"),
        render: (setting) => applyExcludedFoldersRow(setting, host),
      },
      {
        name: t("settings.maxFileSize.name"),
        render: (setting) => applyMaxFileSizeRow(setting, host),
      },
      {
        type: "group",
        heading: t("settings.syncContent.heading"),
        items: [
          buildSettingRuleRow(t, plugin, host, "syncContentBrief"),
          ...scopeToggles.map((config) => ({
            name: t(`${config.key}.name`),
            desc: t(`${config.key}.desc`),
            render: (setting: Setting) => applyScopeToggleRow(setting, host, config),
          })),
        ],
      },
    ],
  };
}
