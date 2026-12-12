import { Notice, type SettingDefinitionPage } from "obsidian";
import type EasySyncPlugin from "../../../main";
import type { I18nFn } from "../../confirm-modal";
import { ConfirmModal } from "../../confirm-modal";
import { applyDestructiveButton } from "../../destructive-button";
import {
  applyLanAccelerationRow,
  applyLanAccelerationThresholdRow,
  applyLocalOnlyIgnoredRow,
  type SettingsPageRowHost,
} from "../../settings-page-rows";

/** 维护页（2026-10-20 用户拍板）：顶部诊断为无标题组，…「高级」组＝同步回收站（上）＋件③ 反转入口（按条件）＋重置。 */
export function buildMaintenancePage(
  t: I18nFn,
  plugin: EasySyncPlugin,
  host: SettingsPageRowHost,
): SettingDefinitionPage {
  return {
    type: "page",
    name: t("settings.group.maintenance"),
    items: [
      { type: "group", items: [
        {
          name: t("settings.diagLog.name"),
          desc: t("settings.diagLog.desc"),
          render: (setting) => {
            setting.controlEl.empty();
            setting.addToggle((toggle) => {
              toggle.setValue(plugin.diagLogEnabled)
                .onChange(async (value) => {
                  const previous = plugin.diagLogEnabled;
                  plugin.diagLogEnabled = value;
                  try {
                    await plugin.saveSyncSettings();
                  } catch {
                    plugin.diagLogEnabled = previous;
                    toggle.setValue(previous);
                    new Notice(t("notice.settingsSaveFailed"));
                    return;
                  }
                  plugin.applyDiagnosticSetting();
                });
            });
          },
        },
        {
          name: t("settings.diagReport.name"),
          desc: t("settings.diagReport.desc"),
          render: (setting) => {
            setting.controlEl.empty();
            setting.addButton((btn) => {
              btn.setButtonText(t("settings.diagReport.generate"))
                .onClick(() => { void plugin.generateDiagnosticReport(); });
            });
          },
        },
      ] },
      { heading: t("settings.maintenanceAdvanced.heading"), type: "group", items: [
        {
          name: t("settings.recoveryBin.name"),
          desc: t("settings.recoveryBin.desc"),
          render: (setting) => {
            setting.controlEl.empty();
            setting.addButton((btn) => {
              btn.setButtonText(t("settings.recoveryBin.button")).onClick(() => {
                plugin.openRecoveryEntry();
              });
            });
          },
        },
        {
          name: t("settings.localOnlyIgnored.name"),
          desc: t("settings.localOnlyIgnored.desc", {
            count: plugin.getIgnoredLocalOnlyCount(),
          }),
          // 件③：单向模式且确有被忽略的条目时才出现（忽略记忆在双向模式不生效，
          // 没有可收回的内容时保持零动作干净态）。
          visible: () =>
            plugin.syncDirection === "one-way"
            && plugin.getIgnoredLocalOnlyCount() > 0,
          render: (setting) => applyLocalOnlyIgnoredRow(setting, host),
        },
        {
          name: t("settings.reset.name"),
          desc: t("settings.reset.desc"),
          render: (setting) => {
            setting.controlEl.empty();
            setting.addButton((btn) => {
              // The entry sits in a settings row, so it takes the tinted tier
              // (no primary action competes here). The accept key inside the
              // confirm gets the solid tier — see the ConfirmModal options.
              applyDestructiveButton(btn);
              btn.setButtonText(t("settings.reset.button")).onClick(() => {
                void (async () => {
                  const confirmed = await new ConfirmModal(
                    plugin.app,
                    t("settings.reset.confirmTitle"),
                    t("settings.reset.confirm"),
                    t("confirm.cancel"),
                    t,
                    {
                      message: t("settings.reset.confirmMessage"),
                      warning: t("settings.reset.confirmWarning"),
                      // Accept key = the dialog's only action, so it takes the
                      // solid tier (2026-11-27 second pass). "Rebuildable" is
                      // not a reason to drop to tinted; only a competing
                      // primary action in the same footer would be.
                      danger: "destroy",
                    },
                  ).awaitConfirm();
                  if (!confirmed) return;
                  await plugin.resetSyncState();
                  host.refresh();
                })();
              });
            });
          },
        },
      ] },
      // 实验性组放在「高级」下方，不新增顶层页；这里只放设置项，运行状态
      // 归诊断报告（2026-11-23 用户点名移除设置页诊断行）。
      // WebDAV 登录条目 2026-11-28 已迁回登录页（DECISIONS 2026-11-28）；
      // 本组只剩局域网加速。
      { heading: t("settings.experimental.heading"), type: "group", items: [
        {
          name: t("settings.lanAcceleration.name"),
          desc: t("settings.lanAcceleration.desc"),
          render: (setting) => applyLanAccelerationRow(setting, host),
        },
        {
          name: t("settings.lanAccelerationThreshold.name"),
          desc: t("settings.lanAccelerationThreshold.desc"),
          visible: () => plugin.lanAccelerationEnabled,
          render: (setting) => applyLanAccelerationThresholdRow(setting, host),
        },
      ] },
    ],
  };
}
