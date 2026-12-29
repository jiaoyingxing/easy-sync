import {
  setIcon,
  type SettingDefinition,
  type SettingDefinitionItem,
  type SettingDefinitionPage,
} from "obsidian";
import type EasySyncPlugin from "../../main";
import type { I18nFn } from "../confirm-modal";
import type { SettingsPageRowHost } from "../settings-page-rows";
import { buildSettingsFooterGroup, type SettingsFooterLanguage } from "./footer";
import { openFeedbackFlow } from "../feedback-controller";
import { makeRowActivatable } from "./row-activation";
import { buildAboutPage } from "./pages/about";
import { buildAutoSyncPage } from "./pages/auto-sync";
import { buildCommunityPluginSyncPage } from "./pages/community-plugins";
import { buildDisplayPage } from "./pages/display";
import { buildLoginPage } from "./pages/login";
import { buildMaintenancePage } from "./pages/maintenance";
import { buildScopePage } from "./pages/scope";
import { buildSettingsSupportGroup } from "./pages/support";

/**
 * 根级「打开同步面板」动作行（2026-11-10 用户点名）：不再是右侧按钮，整行就是
 * 按钮——点击／Enter／空格与旧按钮同效（`openSyncPanelFromSettings()`）；行尾
 * 箭头沿用宿主可导航行的视觉。**不随登录态隐藏**（2026-11-10 用户反馈：未登录也
 * 要能看到这条出口）。
 */
export function buildSyncPanelActionRow(
  t: I18nFn,
  plugin: EasySyncPlugin,
): SettingDefinition {
  return {
    name: t("settings.syncPanel.openRow"),
    render: (setting) => {
      // update() 重跑回调不重建行节点：先复位动作区再挂箭头，避免重复追加。
      setting.controlEl.empty();
      const chevron = setting.controlEl.createSpan({
        cls: "setting-item-chevron easy-sync-settings-row-chevron",
      });
      setIcon(chevron, "chevron-right");
      setting.settingEl.addClass("easy-sync-settings-row-button");
      setting.settingEl.setAttribute(
        "aria-label",
        t("settings.syncPanel.openRow"),
      );
      makeRowActivatable(
        setting.settingEl,
        () => {
          void plugin.openSyncPanelFromSettings();
        },
        "button",
      );
    },
  };
}

/**
 * 根级装配（2026-11-10 用户拍板，照 Resojot 窄列表）：
 *   组①登录页／打开同步面板动作行；
 *   组②社区插件同步页／同步范围／自动同步（2026-11-10 用户点名：社区插件同步
 *       并入下面这组，不再单列第三组）；组③显示／关于／维护；
 *   组④支持 EasySync 页（2026-11-10 用户拍板：单独一组，贴页脚上方）；
 *   组⑤根页页脚（2026-11-10 用户拍板：四入口＋版权/许可）。
 * 前三组走宿主 `mod-list` 紧凑列表、都不加外侧标题；根级每行只留行名与行尾
 * 现值，不再写行说明（说明只在页内）。支持组也是 `mod-list`，页脚组单独一类。
 */
export function buildRootSettingDefinitions(
  t: I18nFn,
  plugin: EasySyncPlugin,
  onStateChanged?: () => void,
  onExclusionChange?: () => void,
  language: SettingsFooterLanguage = "zh-cn",
): SettingDefinitionItem[] {
  const [scopePage, autoSyncPage, displayPage, aboutPage, maintenancePage] =
    buildSettingDefinitions(
      t,
      plugin,
      onStateChanged,
      onExclusionChange,
    );
  return [
    {
      type: "group",
      cls: "mod-list",
      items: [
        buildLoginPage(t, plugin),
        buildSyncPanelActionRow(t, plugin),
      ],
    },
    {
      type: "group",
      cls: "mod-list",
      items: [
        buildCommunityPluginSyncPage(t, plugin, () => onStateChanged?.()),
        scopePage,
        autoSyncPage,
      ],
    },
    {
      type: "group",
      cls: "mod-list",
      items: [displayPage, aboutPage, maintenancePage],
    },
    buildSettingsSupportGroup(t),
    buildSettingsFooterGroup(t, language, () => openFeedbackFlow(plugin)),
  ];
}

/**
 * Build the five entry pages for the declarative setting index consumed by
 * the host settings renderer. Pure function; exported separately for direct
 * testing.
 */
export function buildSettingDefinitions(
  t: I18nFn,
  plugin: EasySyncPlugin,
  onStateChanged?: () => void,
  onExclusionChange?: () => void,
): SettingDefinitionPage[] {
  const host: SettingsPageRowHost = {
    plugin,
    t,
    refresh: () => onStateChanged?.(),
    noteExclusionChange: () => onExclusionChange?.(),
  };
  // 根级入口只保留行名与行尾现值（2026-11-10 窄列表）：行名自足，不再写行说明；
  // 行尾最多一个现值，缺依据就整条留空（不下发 displayValue 字段，不用空串占位）。
  const rows: SettingDefinitionPage[] = [
    buildScopePage(t, plugin, host),
    buildAutoSyncPage(t, plugin, host),
    buildDisplayPage(t, host),
    buildAboutPage(t, plugin),
    buildMaintenancePage(t, plugin, host),
  ];
  const excludedCount = plugin.excludedFolders.length;
  if (excludedCount > 0) {
    rows[0].displayValue = t("settings.rootNav.value.excluded", {
      count: excludedCount,
    });
  }
  rows[1].displayValue = plugin.isAutoSyncMasterEnabled()
    ? t("settings.rootNav.value.autoSyncOn")
    : t("settings.rootNav.value.autoSyncOff");
  rows[2].displayValue = t(
    `settings.notificationPopups.option.${plugin.notificationPopups}`,
  );
  const updateState = plugin.getUpdatePromptState();
  // 有新版：行尾改「有新版本」并亮警示角标；否则只显示当前版本号。
  rows[3].displayValue = updateState
    ? t("updateCheck.chip")
    : plugin.manifest.version;
  if (updateState) rows[3].status = "warning";
  return rows;
}
