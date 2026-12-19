import { Notice, type SettingDefinition } from "obsidian";
import type EasySyncPlugin from "../../main";
import type { I18nFn } from "../confirm-modal";
import { buildIntroTextWithInlineIcons } from "../config-sync-modal";
import type { SettingsPageRowHost } from "../settings-page-rows";

/** 设置页「规则」行：一条规则只解释它所在板块，可由「我知道了」收起（2026-10-12 拍板）。
 *  2026-12-18 五条规则句一起改写/精简，五个 `ruleId` 都换成新键（如
 *  `syncContentBrief`）；同日排除句尾改「仅在本设备生效」后，该条再由
 *  scopeExclusionItems 换为 `scopeExclusionDeviceOnly`，让点过的用户也会
 *  再看一次。旧键留在设备记忆里不删。 */
type SettingsRuleId =
  | "scopeExclusionDeviceOnly"
  | "syncContentBrief"
  | "communityPluginsBrief"
  | "autoSyncBrief"
  | "autoHandlingBrief";

const SETTING_RULE_CONTENT_KEYS: Record<SettingsRuleId, string> = {
  scopeExclusionDeviceOnly: "settings.syncExclusion.intro",
  syncContentBrief: "settings.syncContent.intro",
  communityPluginsBrief: "settings.syncScope.intro",
  autoSyncBrief: "settings.autoSync.intro",
  autoHandlingBrief: "settings.automaticHandling.intro",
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
      // 行壳挂插件作用域类：styles.css 只把规则行的说明句着成宿主警告橙
      //（2026-12-18 用户指定，对齐官方设置页「硬件加速」行的警告正文色）。
      // 行名、字号、字重、按钮与收起逻辑不动；重复 render 幂等。
      setting.settingEl.addClass("easy-sync-setting-rule");
      // 说明句内的 ⚙ 指代字符在两载体统一渲染为官方齿轮图标（2026-10-24）；
      // 其余三条规则句无该字符，助手原样返回字符串。
      setting
        .setName(t("settings.rules.name"))
        .setDesc(buildIntroTextWithInlineIcons(t(contentKey)));
      const acknowledged = plugin.isSettingRuleAcknowledged(ruleId);
      // 行级显隐走收起标记类（styles.css 钉 display:none）：宿主对 visible 谓词
      // 只收走行内容，行壳的分隔线会留下一条横线（2026-10-12 真机反馈）；
      // update() 重跑本回调即幂等重估。静态行内样式会被官方 lint 拦下。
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
