import type { SettingDefinitionItem } from "obsidian";
import type { I18nFn } from "../confirm-modal";
import {
  GITHUB_ISSUES_URL,
  GITHUB_README_EN_URL,
  GITHUB_README_URL,
  GITHUB_RELEASES_URL,
  XHS_URL,
} from "./links";

/** 设置页页脚语言：只用于文档链接分流（文案仍走 t()）。 */
export type SettingsFooterLanguage = "en" | "zh-cn";

interface SettingsFooterLink {
  label: string;
  url: string;
  /** Host-side action replacing the plain URL navigation (feedback opens the
   *  three-way chooser modal; `url` stays as the no-callback fallback). */
  action?: "feedback";
}

/** 页脚「使用文档」按当前界面语言分流到中文／英文 README。 */
function settingsDocsUrl(language: SettingsFooterLanguage): string {
  return language === "zh-cn" ? GITHUB_README_URL : GITHUB_README_EN_URL;
}

/**
 * 根页页脚四个快捷入口（2026-11-10 用户拍板）：使用文档／更新记录／问题反馈／
 * 联系作者。纯数据函数，便于测试直接对账文案与落点；外链一律交系统浏览器。
 */
export function getSettingsFooterLinks(
  t: I18nFn,
  language: SettingsFooterLanguage,
): SettingsFooterLink[] {
  return [
    { label: t("settings.footer.docs"), url: settingsDocsUrl(language) },
    { label: t("settings.footer.changelog"), url: GITHUB_RELEASES_URL },
    {
      label: t("settings.footer.feedback"),
      url: GITHUB_ISSUES_URL,
      action: "feedback",
    },
    { label: t("settings.footer.contact"), url: XHS_URL },
  ];
}

/**
 * 自绘页脚内容：一行链接（细竖线分隔）＋版权行＋许可行。容器是声明式行的
 * `settingEl`；行壳的宿主边框／内边距／底色由 styles.css 归零。
 */
function renderSettingsFooter(
  container: HTMLElement,
  t: I18nFn,
  language: SettingsFooterLanguage,
  onFeedback?: () => void,
): void {
  container.empty();
  const nav = container.createEl("nav", {
    cls: "easy-sync-settings-footer-links",
    attr: { "aria-label": t("settings.footer.navLabel") },
  });
  for (const [index, link] of getSettingsFooterLinks(t, language).entries()) {
    if (index > 0) {
      nav.createSpan({
        cls: "easy-sync-settings-footer-divider",
        attr: { "aria-hidden": "true" },
      });
    }
    const anchor = nav.createEl("a", {
      cls: "easy-sync-settings-footer-link",
      text: link.label,
      href: link.url,
      attr: { target: "_blank", rel: "noopener noreferrer" },
    });
    // 与关于页作者按钮同一外链口径：不接管宿主导航，交系统浏览器打开。
    anchor.onclick = (event: MouseEvent) => {
      event.preventDefault();
      if (link.action === "feedback" && onFeedback) {
        onFeedback();
        return;
      }
      window.open(link.url, "_blank", "noopener,noreferrer");
    };
  }
  container.createEl("p", {
    cls: "easy-sync-settings-footer-copyright",
    text: t("settings.footer.copyright"),
  });
  container.createEl("p", {
    cls: "easy-sync-settings-footer-license",
    text: t("settings.footer.license"),
  });
}

/**
 * 根页页脚（2026-11-10 用户拍板）：三组导航之后的一行快捷入口＋版权/许可。
 * 不是导航组：无外侧标题、无卡片底色、不进设置搜索；只放根页，子页不放。
 */
export function buildSettingsFooterGroup(
  t: I18nFn,
  language: SettingsFooterLanguage,
  onFeedback?: () => void,
): SettingDefinitionItem {
  return {
    type: "group",
    cls: "easy-sync-settings-footer-group",
    items: [
      {
        // 行名只给宿主与无障碍用；渲染时清空行壳、自绘页脚。
        name: t("settings.footer.navLabel"),
        searchable: false,
        render: (setting) => {
          setting.settingEl.empty();
          setting.settingEl.addClass("easy-sync-settings-footer-row");
          renderSettingsFooter(setting.settingEl, t, language, onFeedback);
        },
      },
    ],
  };
}
