import type { SettingDefinitionPage } from "obsidian";
import type EasySyncPlugin from "../../../main";
import type { I18nFn } from "../../confirm-modal";
import {
  applyAutoSyncChangeDelayRow,
  applyAutoSyncOnStartupRow,
  applyAutomaticHandlingRow,
  applySyncIntervalRow,
  type SettingsPageRowHost,
} from "../../settings-page-rows";
import { buildSettingRuleRow } from "../rule-row";

/** 自动同步页（2026-10-11 拍板）：总开关＋两条滑条＋「自动处理」分组（片⑦ 条件隐藏随迁）。 */
export function buildAutoSyncPage(
  t: I18nFn,
  plugin: EasySyncPlugin,
  host: SettingsPageRowHost,
): SettingDefinitionPage {
  const autoSyncDesc = (): string =>
    !plugin.isAutoSyncMasterEnabled()
      ? t("settings.autoSync.desc.disabled")
      : plugin.autoSyncPaused
        ? t("settings.autoSync.desc.paused")
        : t("settings.autoSync.desc.enabled");
  return {
    type: "page",
    name: t("settings.autoSync.name"),
    items: [
      buildSettingRuleRow(t, plugin, host, "autoSyncBrief"),
      {
        name: t("settings.autoSync.name"),
        desc: autoSyncDesc(),
        render: (setting) => {
          setting.controlEl.empty();
          setting
            .setName(t("settings.autoSync.name"))
            .setDesc(autoSyncDesc())
            .addToggle((toggle) => {
              toggle.setValue(plugin.isAutoSyncMasterEnabled())
                .onChange(async (value) => {
                  await plugin.setAutoSyncMasterEnabled(value);
                  host.refresh();
                });
            });
        },
      },
      {
        name: t("settings.syncInterval.name"),
        render: (setting) => applySyncIntervalRow(setting, host),
      },
      {
        name: t("settings.autoSyncChangeDelay.name"),
        render: (setting) => applyAutoSyncChangeDelayRow(setting, host),
      },
      {
        name: t("settings.autoSyncOnStartup.name"),
        render: (setting) => applyAutoSyncOnStartupRow(setting, host),
      },
      {
        type: "group",
        heading: t("settings.automaticHandling.name"),
        // 片⑦（U4）：单向模式下整组隐藏（只隐藏、不删除；双向照常）。片⑦ 原本挂在
        // 根级「自动处理」行上，本重构把它迁到页内分组（2026-10-12 迁移）。
        visible: () => plugin.syncDirection !== "one-way",
        items: [
          buildSettingRuleRow(t, plugin, host, "autoHandlingBrief"),
          {
            name: t("settings.automaticHandling.autoDeleteLocalFiles.name"),
            desc: t("settings.automaticHandling.autoDeleteLocalFiles.desc"),
            render: (setting) =>
              applyAutomaticHandlingRow(setting, host, "autoDeleteLocalFiles"),
          },
          {
            name: t("settings.automaticHandling.mergeNonOverlappingText.name"),
            desc: t("settings.automaticHandling.mergeNonOverlappingText.desc"),
            render: (setting) =>
              applyAutomaticHandlingRow(setting, host, "mergeNonOverlappingText"),
          },
        ],
      },
    ],
  };
}
