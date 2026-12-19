import {
  PluginSettingTab,
  Setting,
  apiVersion,
  requireApiVersion,
  type SettingDefinitionItem,
} from "obsidian";
import type EasySyncPlugin from "../../main";
import {
  SETTINGS_TAB_ICON,
  decorateSettingsRootRowIcons,
} from "../settings-root-icons";
import type { SettingsFooterLanguage } from "./footer";
import { OBSIDIAN_DOWNLOAD_URL } from "./links";
import { buildRootSettingDefinitions } from "./root";

const SETTINGS_ROW_CLASS = "easy-sync-settings-row";

/**
 * Mark every declarative settings row owned by this tab. Sub-pages are
 * reparented into a host `.setting-page` container that drops the tab's root
 * class, so row-scoped CSS must travel with the row itself. This keeps the
 * styles scoped to EasySync without a relational parent selector.
 */
function markSettingsRows(items: SettingDefinitionItem[]): void {
  for (const item of items) {
    if ("render" in item && typeof item.render === "function") {
      const render = item.render;
      item.render = (setting, group) => {
        setting.settingEl.addClass(SETTINGS_ROW_CLASS);
        return render(setting, group);
      };
    }
    if ("items" in item && Array.isArray(item.items)) {
      markSettingsRows(item.items);
    }
  }
}

export class EasySyncSettingTab extends PluginSettingTab {
  plugin: EasySyncPlugin;
  /** 1.13+ 根级导航行图标的补挂观察器（宿主重建根行后自动补）。 */
  private rootRowIconObserver: MutationObserver | null = null;

  constructor(plugin: EasySyncPlugin) {
    super(plugin.app, plugin);
    this.plugin = plugin;
    // Tab-level class must be applied at construction time: the host renders
    // declaratively and never calls display().
    this.containerEl.addClass("easy-sync-settings-tab");
    // 设置窗左栏本插件那一行的图标（宿主只在页签 icon 非空时建该元素；第三方
    // 插件整栏被宿主隐藏，由 styles.css 只放开我们自己那一行）。
    this.icon = SETTINGS_TAB_ICON;
    this.observeRootRowIcons();
  }

  refreshAuthState(): void {
    // 声明式页签的刷新一律走宿主 update()：重跑 getSettingDefinitions() 并
    // 重渲染每行回调（登录态、模式行、面板入口行都由可见谓词重估）。
    this.update();
  }

  /**
   * Declarative setting index consumed by the host settings renderer.
   *
   * The host renders the whole tab from these definitions and never calls
   * display(), so this list must cover the root navigation (login page, the
   * panel action row, the community-plugin page) as well as the five entry
   * pages. Rows render through `SettingDefinitionRender`.
   */
  getSettingDefinitions(): SettingDefinitionItem[] {
    // I18n.language 的静态类型是 string（LocaleMap 为 Record），运行时已收窄到
    // en／zh-cn；这里显式落到页脚文档链接需要的两值类型。
    const language: SettingsFooterLanguage =
      this.plugin.i18n.language === "zh-cn" ? "zh-cn" : "en";
    const definitions = buildRootSettingDefinitions(
      this.plugin.i18n.t.bind(this.plugin.i18n),
      this.plugin,
      () => this.refreshSyncState(),
      () => this.noteExclusionChange(),
      language,
    );
    markSettingsRows(definitions);
    return definitions;
  }

  /**
   * 排除项变更的计划重算时机：设置页没有「关闭」，改在设置窗关闭（`hide()`）
   * 时统一收口；只有改过且有在途审阅才重算。代价如实记：桌面设置窗可长期
   * 开着，重算窗口较长（2026-10-12 决策，方案单 §八）。
   */
  private exclusionEditSession: SyncExclusionEditSession | null = null;

  private noteExclusionChange(): void {
    this.exclusionEditSession ??= new SyncExclusionEditSession(
      this.plugin.state?.planReviewActive ?? false,
    );
    this.exclusionEditSession.markSavedChange();
  }

  private flushExclusionChanges(): void {
    const session = this.exclusionEditSession;
    this.exclusionEditSession = null;
    if (!session) return;
    void (async () => {
      try {
        await session.close(() => this.plugin.rebuildPlanReview());
      } catch (error) {
        this.plugin.diag.warn(
          "state",
          "failed to recalculate the sync plan after exclusions changed",
          error,
        );
      }
    })();
  }

  refreshSyncState(): void {
    // 与 refreshAuthState 同一刷新路径；件③ 反转入口的出现/退场与说明里的
    // 计数也靠宿主重渲染重估（单向模式下逐条或批量忽略后立刻生效）。
    this.update();
  }

  hide(): void {
    super.hide();
    this.flushExclusionChanges();
  }

  /**
   * 1.13+ 根级导航行的行首图标补挂。
   *
   * 宿主进子页再返回会重建根行、`update()` 不重建（1.14.4 实测），所以盯
   * `containerEl` 的 DOM 变化同步补挂；**不用 rAF 合帧**——设置窗在前台时主窗
   * `document.hidden === true`，rAF 实测不触发。装饰只遍历容器内的
   * `.setting-item`（根级 ≤8 行）且幂等，成本可忽略。
   */
  private observeRootRowIcons(): void {
    this.rootRowIconObserver = new MutationObserver(() => {
      this.decorateRootRowIcons();
    });
    this.rootRowIconObserver.observe(this.containerEl, {
      attributes: false,
      childList: true,
      characterData: false,
      subtree: true,
    });
    this.plugin.register(() => {
      this.rootRowIconObserver?.disconnect();
      this.rootRowIconObserver = null;
    });
  }

  private decorateRootRowIcons(): void {
    decorateSettingsRootRowIcons(
      this.containerEl,
      this.plugin.i18n.t.bind(this.plugin.i18n),
    );
  }
}

/**
 * <1.13 旧宿主的设置页：设置页已单轨化（DECISIONS 2026-11-07），旧宿主没有
 * getSettingDefinitions() 可渲染；这里只给一条升级指引，不恢复任何旧设置功能。
 * 单独成类而不是把 display() 塞回主类：声明式页一旦同时实现 display()，官方
 * eslint 规则（settings-tab/no-deprecated-display）会把它判成可删的死代码。
 */
class EasySyncLegacyHostSettingTab extends EasySyncSettingTab {
  override display(): void {
    this.containerEl.empty();
    // 旧宿主提示页只许用最低版本的 API：`Setting` 自始就有；1.11 才有的分组
    // 组件在更老的宿主上是 undefined，会让提示页自己也抛错、整页白屏
    // （2026-11-26 用户反馈旧宿主「设置纯白板」的根因）。单行提示不需要分组卡片。
    new Setting(this.containerEl)
      .setName(this.plugin.i18n.t("settings.hostRequirement.title"))
      .setDesc(
        this.plugin.i18n.t("settings.hostRequirement.desc", {
          current: apiVersion,
          required: this.plugin.manifest.minAppVersion,
        }),
      )
      .addButton((button) => {
        button
          .setButtonText(this.plugin.i18n.t("settings.hostRequirement.download"))
          .setCta()
          .onClick(() => {
            window.open(
              OBSIDIAN_DOWNLOAD_URL,
              "_blank",
              "noopener,noreferrer",
            );
          });
      });
  }

  // 旧宿主没有 1.13 的 SettingTab.update()：主类的后台刷新改为空操作，
  // 避免设置窗未打开时也因缺失方法抛错。
  override refreshAuthState(): void {}

  override refreshSyncState(): void {}
}

/** 按宿主能力选择设置页实例：1.13+ 声明式单轨，<1.13 只给升级指引。 */
export function createEasySyncSettingTab(
  plugin: EasySyncPlugin,
): EasySyncSettingTab {
  return requireApiVersion("1.13.0")
    ? new EasySyncSettingTab(plugin)
    : new EasySyncLegacyHostSettingTab(plugin);
}

/**
 * 排除项编辑会话：记录「本次设置窗开着期间有没有已落盘的排除项变更」与变更
 * 发生时是否已有在途审阅，`close()` 时据此决定要不要重算同步计划。原来挂在
 * 弹框关闭时机上，设置页时代随 `hide()` 统一收口。
 */
export class SyncExclusionEditSession {
  private savedChange = false;
  private closePromise: Promise<void> | null = null;

  constructor(private readonly hadPendingReview: boolean) {}

  markSavedChange(): void {
    this.savedChange = true;
  }

  close(recalculate: () => Promise<void>): Promise<void> {
    this.closePromise ??=
      this.savedChange && this.hadPendingReview
        ? recalculate()
        : Promise.resolve();
    return this.closePromise;
  }
}
