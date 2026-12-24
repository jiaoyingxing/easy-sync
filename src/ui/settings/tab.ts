import {
  PluginSettingTab,
  Setting,
  apiVersion,
  requireApiVersion,
  type SettingDefinitionItem,
} from "obsidian";
import type EasySyncPlugin from "../../main";
import {
  compatClearTimeout,
  compatSetTimeout,
  type TimeoutHandle,
} from "../../obsidian-compat";
import {
  SETTINGS_TAB_ICON,
  decorateSettingsRootRowIcons,
} from "../settings-root-icons";
import type { SettingsFooterLanguage } from "./footer";
import { OBSIDIAN_DOWNLOAD_URL } from "./links";
import { buildRootSettingDefinitions } from "./root";

const SETTINGS_ROW_CLASS = "easy-sync-settings-row";

const LEGACY_FOCUSABLE_SELECTOR =
  'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])';
const LEGACY_TEXT_INPUT_TYPES = new Set([
  "text",
  "search",
  "url",
  "tel",
  "email",
  "password",
  "number",
  "date",
  "datetime-local",
  "month",
  "time",
  "week",
]);

interface LegacyScrollPosition {
  element: HTMLElement;
  top: number;
}

interface LegacyFocusAnchor {
  rowName: string;
  tagName: string;
  index: number;
}

interface LegacyViewState {
  scroll: LegacyScrollPosition[];
  focus: LegacyFocusAnchor | null;
}

/**
 * Redrawing the legacy settings tree replaces its controls, so only a text
 * entry may hold the redraw: replacing it would discard the value and focus.
 * Toggles, buttons, selects and other click controls are safe to redraw after
 * their event settles.
 */
function isLegacyTextEntryControl(element: Element): boolean {
  const html = element as HTMLElement;
  const tagName = html.tagName?.toUpperCase() ?? "";
  if (tagName === "TEXTAREA") return true;
  if (html.isContentEditable === true) return true;
  if (tagName !== "INPUT") return false;
  const type = ((element as HTMLInputElement).type || "text").toLowerCase();
  return LEGACY_TEXT_INPUT_TYPES.has(type);
}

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

/**
 * 设置页规则的识别边界：require-display 与 no-deprecated-display 只检查直接
 * 继承 PluginSettingTab 的类，并跳过 abstract 类。声明式主类和旧宿主兼容
 * 子类共用这个无行为的抽象基类，避免规则把它们各自合法的分支判成缺失或
 * 死代码；实例、生命周期和工厂选择都不变。
 */
abstract class EasySyncSettingTabBase extends PluginSettingTab {}

export class EasySyncSettingTab extends EasySyncSettingTabBase {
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
    const stopInventoryRevision = this.plugin.onCommunityPluginInventoryRevision?.(
      () => this.refreshSyncState(),
    );
    if (typeof stopInventoryRevision === "function") {
      this.plugin.register(stopInventoryRevision);
    }
  }

  refreshAuthState(): void {
    // 声明式页签的刷新一律走宿主 update()：重跑 getSettingDefinitions() 并
    // 重渲染每行回调（登录态、模式行、面板入口行都由可见谓词重估）。
    if (requireApiVersion("1.13.0")) this.update();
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
    if (requireApiVersion("1.13.0")) this.update();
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
  private legacyRenderVersion = 0;
  private legacyCleanup: (() => void) | null = null;
  private legacyPageName: string | null = null;
  private legacyRefreshTimer: TimeoutHandle | null = null;
  private legacyFocusOutCleanup: (() => void) | null = null;

  override display(): void {
    this.renderLegacyView();
  }

  private renderLegacyView(preserve?: LegacyViewState): void {
    this.legacyRenderVersion += 1;
    const version = this.legacyRenderVersion;
    this.clearLegacyRefreshDeferral();
    this.legacyCleanup?.();
    this.legacyCleanup = null;
    this.containerEl.empty();

    // 1.11.0 有设置页分组组件，但 SecretStorage 到 1.11.4 才有；低于目标
    // 版本的强装仍只显示升级指引。旧命令式设置轨不恢复。
    if (!requireApiVersion("1.11.4")) {
      this.renderHostRequirement();
      return;
    }
    void this.mountLegacySettings(version, preserve);
  }

  private async mountLegacySettings(
    version: number,
    preserve?: LegacyViewState,
  ): Promise<void> {
    try {
      const { mountLegacySettingTree } = await import("./legacy-tree-renderer");
      if (version !== this.legacyRenderVersion) return;
      this.legacyCleanup = mountLegacySettingTree(
        this.containerEl,
        this.getSettingDefinitions(),
        this.plugin.i18n.t.bind(this.plugin.i18n),
        {
          pageName: this.legacyPageName,
          onOpenPage: (pageName) => {
            this.legacyPageName = pageName;
            this.renderLegacyView();
          },
          onBack: () => {
            this.legacyPageName = null;
            this.renderLegacyView();
          },
        },
      );
      if (preserve) this.restoreLegacyView(preserve);
    } catch (error) {
      if (version !== this.legacyRenderVersion) return;
      this.plugin.diag?.warn(
        "lifecycle",
        "failed to mount the legacy settings page",
        error,
      );
      this.renderLegacyFailureFallback(preserve);
    }
  }

  /**
   * A legacy host is below this plugin's 1.13 declarative settings floor, so a
   * mount failure must not leave the settings tab blank. The tree was already
   * cleared, so render a minimal localized fallback row in its place.
   */
  private renderLegacyFailureFallback(preserve?: LegacyViewState): void {
    this.legacyCleanup = null;
    this.containerEl.empty();
    new Setting(this.containerEl)
      .setName(this.plugin.i18n.t("settings.legacy.renderFailed.title"))
      .setDesc(this.plugin.i18n.t("settings.legacy.renderFailed.desc"));
    if (preserve) this.restoreLegacyScroll(preserve.scroll);
  }

  private renderHostRequirement(): void {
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

  private requestRefresh(): void {
    if (!requireApiVersion("1.11.4")) return;
    // 重画会替换控件：文本输入聚焦时等失焦再重画（计划 §3.3-6）；按钮／
    // 开关等非文本控件在事件落定后合并一次重画，并恢复滚动与焦点。
    const active = this.legacyActiveElementInsideContainer();
    if (active) {
      if (isLegacyTextEntryControl(active)) {
        this.deferLegacyRefreshUntilFocusLeaves(active);
      } else {
        this.scheduleLegacyRefresh();
      }
      return;
    }
    this.clearLegacyRefreshDeferral();
    this.renderLegacyView();
  }

  private legacyActiveElementInsideContainer(): Element | null {
    const active = this.containerEl.ownerDocument?.activeElement ?? null;
    if (!active) return null;
    return this.containerEl.contains?.(active) ? active : null;
  }

  private deferLegacyRefreshUntilFocusLeaves(active: Element): void {
    this.clearLegacyRefreshDeferral();
    const onFocusOut = (): void => {
      this.clearLegacyFocusOutDeferral();
      this.scheduleLegacyRefresh();
    };
    active.addEventListener("focusout", onFocusOut);
    this.legacyFocusOutCleanup = () => {
      active.removeEventListener("focusout", onFocusOut);
    };
  }

  private scheduleLegacyRefresh(): void {
    if (this.legacyRefreshTimer !== null) return;
    this.legacyRefreshTimer = compatSetTimeout(() => {
      this.legacyRefreshTimer = null;
      this.flushLegacyRefresh();
    }, 0);
  }

  private flushLegacyRefresh(): void {
    if (!requireApiVersion("1.11.4")) return;
    const active = this.legacyActiveElementInsideContainer();
    if (active && isLegacyTextEntryControl(active)) {
      this.deferLegacyRefreshUntilFocusLeaves(active);
      return;
    }
    this.renderLegacyView(this.captureLegacyViewState());
  }

  private clearLegacyRefreshDeferral(): void {
    if (this.legacyRefreshTimer !== null) {
      compatClearTimeout(this.legacyRefreshTimer);
      this.legacyRefreshTimer = null;
    }
    this.clearLegacyFocusOutDeferral();
  }

  private clearLegacyFocusOutDeferral(): void {
    this.legacyFocusOutCleanup?.();
    this.legacyFocusOutCleanup = null;
  }

  private captureLegacyViewState(): LegacyViewState {
    const scroll: LegacyScrollPosition[] = [];
    let element: HTMLElement | null = this.containerEl;
    while (element) {
      if (element.scrollTop > 0) scroll.push({ element, top: element.scrollTop });
      element = element.parentElement;
    }
    const active = this.legacyActiveElementInsideContainer();
    let focus: LegacyFocusAnchor | null = null;
    if (active && !isLegacyTextEntryControl(active)) {
      const activeEl = active as HTMLElement;
      const row = activeEl.closest?.(".setting-item") ?? null;
      const rowName = row?.querySelector?.(".setting-item-name")
        ?.textContent?.trim() ?? "";
      if (row && rowName) {
        const focusables = Array.from(
          row.querySelectorAll<HTMLElement>(LEGACY_FOCUSABLE_SELECTOR),
        );
        const index = focusables.indexOf(activeEl);
        if (index >= 0) {
          focus = {
            rowName,
            tagName: activeEl.tagName.toUpperCase(),
            index,
          };
        }
      }
    }
    return { scroll, focus };
  }

  private restoreLegacyView(state: LegacyViewState): void {
    this.restoreLegacyScroll(state.scroll);
    if (state.focus) this.restoreLegacyFocus(state.focus);
  }

  private restoreLegacyScroll(positions: readonly LegacyScrollPosition[]): void {
    for (const { element, top } of positions) {
      if (typeof element.scrollTop === "number") element.scrollTop = top;
    }
  }

  private restoreLegacyFocus(anchor: LegacyFocusAnchor): void {
    const doc = this.containerEl.ownerDocument;
    const active = doc?.activeElement;
    if (
      active
      && active !== doc?.body
      && !this.containerEl.contains?.(active)
    ) return;
    const rows = this.containerEl.querySelectorAll?.<HTMLElement>(".setting-item");
    if (!rows) return;
    for (const row of Array.from(rows)) {
      const rowName = row.querySelector?.(".setting-item-name")
        ?.textContent?.trim();
      if (rowName !== anchor.rowName) continue;
      const focusables = Array.from(
        row.querySelectorAll<HTMLElement>(LEGACY_FOCUSABLE_SELECTOR),
      );
      const candidate = focusables[anchor.index];
      if (
        !candidate
        || candidate.tagName.toUpperCase() !== anchor.tagName
      ) continue;
      candidate.focus?.({ preventScroll: true });
      return;
    }
  }

  // 旧宿主没有 1.13 的 SettingTab.update()：改走重画当前视图。
  override refreshAuthState(): void {
    this.requestRefresh();
  }

  override refreshSyncState(): void {
    this.requestRefresh();
  }

  override hide(): void {
    this.legacyRenderVersion += 1;
    this.clearLegacyRefreshDeferral();
    this.legacyCleanup?.();
    this.legacyCleanup = null;
    this.legacyPageName = null;
    super.hide();
  }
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
