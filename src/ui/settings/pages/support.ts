import {
  setIcon,
  type SettingDefinition,
  type SettingDefinitionItem,
  type SettingDefinitionPage,
} from "obsidian";
import type { I18nFn } from "../../confirm-modal";
import {
  AI_CODING_PLAN_CHECK_PLUGIN_URL,
  GITHUB_URL,
  OPENPLUG_PLUGIN_URL,
  RESOJOT_PLUGIN_URL,
  STORAGE_CLEANUP_PLUGIN_URL,
  XHS_URL,
} from "../links";
import { makeRowActivatable } from "../row-activation";

interface SupportRowOptions {
  nameKey: string;
  descKey: string;
  icon: string;
  url: string;
  /** 图标底块配色：省略＝主题强调色（插件行）；neutral＝灰（GitHub）；brand＝淡红（小红书）。 */
  tone?: "neutral" | "brand";
  first?: boolean;
  /** browser＝系统浏览器新窗口（http 外链）；app＝宿主协议深链（应用内打开）。 */
  open: "browser" | "app";
}

/**
 * 支持页行构造器（2026-12-12 合并「我的其他插件」与「联系作者」两份近同实现）：
 * 图标块＋名称／详情两行＋chevron，整行可点；两族只差图标、落点与打开方式，
 * 合并后新增一行（如再加一个作者出口）只传参，不再抄一份 DOM 构造与键盘处理。
 */
function buildSupportRow(
  t: I18nFn,
  options: SupportRowOptions,
): SettingDefinition {
  const name = t(options.nameKey);
  const desc = t(options.descKey);
  // 配色类用字面量而不是模板拼接：css-class-parity 门按字面量核对 styles.css。
  const toneClass =
    options.tone === "neutral"
      ? "easy-sync-settings-support-row-icon--neutral"
      : options.tone === "brand"
        ? "easy-sync-settings-support-row-icon--brand"
        : null;
  return {
    name,
    desc,
    render: (setting) => {
      setting.settingEl.empty();
      setting.settingEl.addClass("easy-sync-settings-support-row");
      if (options.first) {
        setting.settingEl.addClass("easy-sync-settings-support-row-first");
      }
      setting.settingEl.setAttribute("aria-label", `${name}：${desc}`);
      const iconEl = setting.settingEl.createSpan({
        cls: "easy-sync-settings-support-row-icon",
        attr: { "aria-hidden": "true" },
      });
      if (toneClass) iconEl.addClass(toneClass);
      setIcon(iconEl, options.icon);
      const infoEl = setting.settingEl.createSpan({
        cls: "easy-sync-settings-support-row-info",
      });
      infoEl.createSpan({
        cls: "easy-sync-settings-support-row-name",
        text: name,
      });
      infoEl.createSpan({
        cls: "easy-sync-settings-support-row-desc",
        text: desc,
      });
      const chevron = setting.settingEl.createSpan({
        cls: "easy-sync-settings-support-row-chevron",
        attr: { "aria-hidden": "true" },
      });
      setIcon(chevron, "chevron-right");
      makeRowActivatable(setting.settingEl, () => {
        if (options.open === "browser") {
          window.open(options.url, "_blank", "noopener,noreferrer");
        } else {
          // obsidian:// 深链交宿主协议处理（与「去更新」同一写法），应用内打开。
          window.open(options.url);
        }
      });
    },
  };
}

/**
 * 支持 EasySync 页（2026-12-11 用户拍板改版；2026-12-12 去掉页底小字）：
 * - 顶部一条说明（不可点）：标题＋一句「如果你喜欢这个项目，欢迎推荐给朋友。」；
 * - 「联系作者」组：外侧标题＋GitHub／小红书两行，名称下面各挂一句详情（原来
 *   那一整句联系方式按出口拆成两半），与「我的其他插件」同一套行节奏；
 * - 「我的其他插件」保留图标＋chevron 的四行插件行（2026-11-22 起共四行）。
 */
function buildSupportPage(t: I18nFn): SettingDefinitionPage {
  return {
    type: "page",
    name: t("settings.supportPage.name"),
    items: [
      {
        // 页首说明（2026-12-11）：组类与下面两个列表组共用
        // `easy-sync-settings-support-rows`，说明行的内衬与列表行同源。
        type: "group",
        cls: "mod-list easy-sync-settings-support-rows",
        items: [
          {
            name: t("settings.supportPage.about.name"),
            desc: t("settings.supportPage.about.desc"),
            render: (setting) => {
              setting.settingEl.addClass("easy-sync-settings-support-intro");
            },
          },
        ],
      },
      {
        // 「联系作者」组（2026-12-11）：带外侧标题，两行各带一句详情文本。
        type: "group",
        cls: "mod-list easy-sync-settings-support-rows",
        heading: t("settings.supportPage.contact.heading"),
        items: [
          buildSupportRow(t, {
            nameKey: "settings.about.contact.github",
            descKey: "settings.supportPage.contact.githubDesc",
            icon: "github",
            url: GITHUB_URL,
            tone: "neutral",
            open: "browser",
          }),
          buildSupportRow(t, {
            nameKey: "settings.about.contact.xiaohongshu",
            descKey: "settings.supportPage.contact.xiaohongshuDesc",
            icon: "book-open",
            url: XHS_URL,
            tone: "brand",
            open: "browser",
          }),
        ],
      },
      {
        type: "group",
        cls: "mod-list easy-sync-settings-support-rows",
        heading: t("settings.supportPage.picksHeading"),
        items: [
          buildSupportRow(t, {
            nameKey: "settings.supportPage.resojot.name",
            descKey: "settings.supportPage.resojot.desc",
            icon: "mic",
            url: RESOJOT_PLUGIN_URL,
            first: true,
            open: "app",
          }),
          buildSupportRow(t, {
            nameKey: "settings.supportPage.openplug.name",
            descKey: "settings.supportPage.openplug.desc",
            icon: "plug",
            url: OPENPLUG_PLUGIN_URL,
            open: "app",
          }),
          buildSupportRow(t, {
            nameKey: "settings.supportPage.storageCleanup.name",
            descKey: "settings.supportPage.storageCleanup.desc",
            icon: "hard-drive",
            url: STORAGE_CLEANUP_PLUGIN_URL,
            open: "app",
          }),
          buildSupportRow(t, {
            nameKey: "settings.supportPage.aiCodingPlanCheck.name",
            descKey: "settings.supportPage.aiCodingPlanCheck.desc",
            icon: "bot",
            url: AI_CODING_PLAN_CHECK_PLUGIN_URL,
            open: "app",
          }),
        ],
      },
    ],
  };
}

/** 根页「支持 EasySync」入口组：设置目录里的最后一组，紧接第三组；页脚仍贴底。 */
export function buildSettingsSupportGroup(t: I18nFn): SettingDefinitionItem {
  return {
    type: "group",
    cls: "mod-list easy-sync-settings-support-group",
    items: [buildSupportPage(t)],
  };
}
