import {
  ButtonComponent,
  setIcon,
  type Setting,
  type SettingDefinitionPage,
} from "obsidian";
import type EasySyncPlugin from "../../../main";
import type { I18nFn } from "../../confirm-modal";
import { GITHUB_URL, XHS_URL } from "../links";

/**
 * Contact button (About author row + support page top row, both via
 * renderContactButtonsRow): rebuilds the default text-only button content as
 * icon + label spans on one line. Label doubles as tooltip and aria-label.
 */
function configureAboutContactButton(
  button: ButtonComponent,
  options: {
    label: string;
    icon: string;
    url: string;
    extraClassName?: string;
  },
): void {
  button.setClass("easy-sync-settings-about-contact-button");
  button.setTooltip(options.label);
  button.buttonEl.setAttribute("aria-label", options.label);
  button.onClick(() => {
    window.open(options.url, "_blank", "noopener,noreferrer");
  });
  button.buttonEl.empty();
  if (options.extraClassName) {
    button.buttonEl.addClass(options.extraClassName);
  }
  const iconEl = button.buttonEl.createSpan({
    cls: "easy-sync-settings-about-contact-button-icon",
  });
  setIcon(iconEl, options.icon);
  button.buttonEl.createSpan({
    cls: "easy-sync-settings-about-contact-button-label",
    text: options.label,
  });
}

/**
 * 「关于」页作者行的联系按钮行（2026-11-10 用户拍板「全面照抄复用」）：
 * GitHub＋小红书两枚图标文字按钮。2026-12-11 起「支持 EasySync」页顶部不再
 * 用这套按钮（改成与「我的其他插件」同构的两行外链，见 `buildSupportRow`），
 * 本函数只剩「关于」页一个消费者。
 */
function renderContactButtonsRow(setting: Setting, t: I18nFn): void {
  setting.controlEl.empty();
  setting.setClass("easy-sync-settings-about-contact-setting");
  setting.addButton((btn) => {
    configureAboutContactButton(btn, {
      label: t("settings.about.contact.github"),
      icon: "github",
      url: GITHUB_URL,
    });
  });
  setting.addButton((btn) => {
    configureAboutContactButton(btn, {
      label: t("settings.about.contact.xiaohongshu"),
      icon: "book-open",
      url: XHS_URL,
      extraClassName: "easy-sync-settings-about-contact-button--xiaohongshu",
    });
  });
}

/**
 * 「新版本」chip + update button on the About product row. Visibility follows
 * the shared update-prompt state (single source of truth, snooze-aware); the
 * action hands off to the host plugin page — the plugin never self-installs.
 */
function renderAboutUpdateAffordance(
  setting: Setting,
  t: I18nFn,
  plugin: EasySyncPlugin,
): void {
  const hasUpdate = !!plugin.getUpdatePromptState();
  // chip 与行名文字之间靠 nameEl 的 flex+gap 留距（与社区插件行同款容器）；
  // 该类随 chip 同生命周期挂摘，无新版时 nameEl 保持原生布局。
  setting.nameEl.toggleClass("easy-sync-settings-name-with-chip", hasUpdate);
  if (!hasUpdate) return;
  // update() 会重跑行渲染回调但不重建行节点：先清掉本行上一次的 chip，
  // 避免重复追加（Resojot 1.13.7 实测同型）。
  setting.nameEl
    .querySelectorAll(":scope > .easy-sync-plugin-selection-chip")
    .forEach((el) => el.remove());
  setting.nameEl
    .createSpan("easy-sync-plugin-selection-chip")
    .setText(t("updateCheck.chip"));
  setting.addButton((btn) => {
    btn.setButtonText(t("settings.about.updateNow")).onClick(() => {
      plugin.openUpdatePage();
    });
  });
}

/** 关于页（原「关于」组逐行平移）。 */
export function buildAboutPage(
  t: I18nFn,
  plugin: EasySyncPlugin,
  onStateChanged?: () => void,
): SettingDefinitionPage {
  return {
    type: "page",
    name: t("settings.group.about"),
    items: [
      {
        name: t("settings.about.product.name"),
        desc: t("settings.about.product.desc", { version: plugin.manifest.version }),
        render: (setting) => {
          setting.controlEl.empty();
          renderAboutUpdateAffordance(setting, t, plugin);
        },
      },
      {
        name: t("settings.about.author.name"),
        desc: t("settings.about.author.desc"),
        render: (setting) => {
          renderContactButtonsRow(setting, t);
        },
      },
      {
        name: t("settings.about.feedback.name"),
        desc: t("settings.about.feedback.desc"),
      },
    ],
  };
}
