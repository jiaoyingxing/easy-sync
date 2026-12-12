import { Notice, type SettingDefinition } from "obsidian";
import type EasySyncPlugin from "../../main";
import type { I18nFn } from "../confirm-modal";
import { buildIntroTextWithInlineIcons } from "../config-sync-modal";
import type { SettingsPageRowHost } from "../settings-page-rows";

/** 设置页「规则」行：一条规则只解释它所在板块，可由「我知道了」收起（2026-10-12 拍板）。
 *  排除板块用 `scopeExclusionMark` 而不是原来的 scopeExclusion 键（2026-12-10）：
 *  规则句里新加了「文件列表里带 ⊘ 标记」这句，已经点过「我知道了」的用户
 *  也必须再看一次，否则标记对存量用户仍然无人解释。旧键留在设备记忆里不删。 */
type SettingsRuleId =
  | "scopeExclusionMark"
  | "syncContent"
  | "communityPlugins"
  | "autoSync"
  | "autoHandling";

const SETTING_RULE_CONTENT_KEYS: Record<SettingsRuleId, string> = {
  scopeExclusionMark: "settings.syncExclusion.intro",
  syncContent: "settings.syncContent.intro",
  communityPlugins: "settings.syncScope.intro",
  autoSync: "settings.autoSync.intro",
  autoHandling: "settings.automaticHandling.intro",
};

export function buildSettingRuleRow(
  t: I18nFn,
  plugin: EasySyncPlugin,
  host: SettingsPageRowHost,
  ruleId: SettingsRuleId,
): SettingDefinition {
  const contentKey = SETTING_RULE_CONTENT_KEYS[ruleId];
  return {
    name: t("settings.rules.name"),
    desc: t(contentKey),
    searchable: false,
    // 已收起即整行隐藏（「我知道了」= 本设备记忆）；定义不删，清空记忆即恢复。
    visible: () => !plugin.isSettingRuleAcknowledged(ruleId),
    render: (setting) => {
      setting.controlEl.empty();
      // 说明句内的 ⚙ 指代字符在两载体统一渲染为官方齿轮图标（2026-10-24）；
      // 其余三条规则句无该字符，助手原样返回字符串。
      setting
        .setName(t("settings.rules.name"))
        .setDesc(buildIntroTextWithInlineIcons(t(contentKey)));
      const acknowledged = plugin.isSettingRuleAcknowledged(ruleId);
      // 行级显隐走行内 style（`setCssProps`，官方动态样式口子）：宿主对 visible 谓词
      // 只收走行内容，行壳的分隔线会留下一条横线（2026-10-12 真机反馈）；
      // update() 重跑本回调即幂等重估。
      setting.settingEl.setCssProps({ display: acknowledged ? "none" : "" });
      // 组内行间分割线由后继行的 ::before 画出，宿主只对 DOM :first-child 豁免；
      // display:none 的行仍占住 first-child，收行壳压不住后继行的线（2026-10-12
      // 真机复测：上一刀 display:none 后横线仍在）。规则行恒为组内首行（置顶
      // 设计），收起时挂标记类，由 styles.css 的后继选择器同步关掉后继行的
      // 分割线；恢复（重置同步状态清空记忆）后本回调重估摘除标记，线随
      // 组内首行语义回归。
      setting.settingEl.toggleClass(
        "easy-sync-setting-rule-acknowledged",
        acknowledged,
      );
      // 行内唯一动作，用宿主实心档（`setCta()`）着色：普通档在灰色说明行里
      // 太不显眼，用户看不出这是可点的（2026-12-01 用户反馈）。
      setting.addButton((button) => {
        button
          .setButtonText(t("settings.rules.acknowledge"))
          .setCta()
          .onClick(() => {
            void (async () => {
              try {
                await plugin.acknowledgeSettingRule(ruleId);
              } catch {
                new Notice(t("notice.settingsSaveFailed"));
                return;
              }
              setting.settingEl.setCssProps({ display: "none" });
              setting.settingEl.toggleClass(
                "easy-sync-setting-rule-acknowledged",
                true,
              );
              host.refresh();
            })();
          });
      });
    },
  };
}
