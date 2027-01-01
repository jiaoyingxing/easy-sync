import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ButtonComponent,
  ExtraButtonComponent,
  FuzzySuggestModal,
  Setting,
  SettingGroup,
  ToggleComponent,
  type SettingDefinitionItem,
  requireApiVersion,
} from "obsidian";
import {
  ConfigSyncModal,
  isCommunityPluginRowHidden,
  isCommunityPluginToggleEnableBlocked,
  isPluginRowHiddenByCloudCleanup,
} from "../src/ui/config-sync-modal";
import type { CommunityPluginInventoryItem } from "../src/sync/community-plugin-inventory";
import { isHistoryOnlyPluginRow } from "../src/sync/community-plugin-inventory";
import { SyncPlanAlertModal } from "../src/ui/confirm-modal";
import { createMockElement } from "./__mocks__/obsidian";
import {
  EasySyncSettingTab,
  createEasySyncSettingTab,
} from "../src/ui/settings-tab";
import { applyExcludedFoldersRow } from "../src/ui/settings-page-rows";
import { I18n } from "../src/i18n";
import en from "../src/i18n/en";
import zhCN from "../src/i18n/zh-cn";
import type EasySyncPlugin from "../src/main";
import { readdirSync } from "node:fs";
import { functionBody, readSourceFile } from "./helpers/source-scope";

describe("settings tab", () => {
  it("keeps the settings page a navigation entry, not a second sync workbench", () => {
    const settingsModules = (dir = "src/ui/settings"): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory()
          ? settingsModules(`${dir}/${entry.name}`)
          : entry.name.endsWith(".ts")
            ? [readSourceFile(`${dir}/${entry.name}`)]
            : [],
      );
    const source = settingsModules().join("\n");
    const rootSource = readSourceFile("src/ui/settings/root.ts");
    const declarativeRoot = rootSource.slice(
      rootSource.indexOf("export function buildSyncPanelActionRow("),
      rootSource.indexOf("export function buildRootSettingDefinitions("),
    );

    // 2026-11-10：同步面板不再是按钮，根级整行就是按钮（点击／键盘同效）。
    expect(declarativeRoot).toContain('t("settings.syncPanel.openRow")');
    expect(declarativeRoot).toContain("openSyncPanelFromSettings()");
    // 整行可点的键盘／点击接线统一走 makeRowActivatable（2026-12-12 抽取）。
    expect(declarativeRoot).toContain("makeRowActivatable(");
    expect(declarativeRoot).not.toContain("addButton");
    // 同步、计划确认与取消都归侧栏工作台；设置页不得再长出第二份动作
    // （2026-10-09 拍板，取代 2026-08-16 的设置页「立即同步」动作行）。
    expect(source).not.toContain("startManualSync");
    expect(source).not.toContain("startFirstSync");
    expect(source).not.toContain("executePlanReview");
    expect(source).not.toContain("cancelSync");
    expect(source).not.toContain("buildSettingsSyncButtonState");
    expect(zhCN["settings.loginPage.name"]).toBe("登录");
    expect(zhCN["settings.syncPanel.openRow"]).toBe("打开同步面板");
    expect(zhCN["settings.communityPluginsSyncPage.name"]).toBe("社区插件同步");
    expect(en["settings.loginPage.name"]).toBe("Sign in");
    expect(en["settings.syncPanel.openRow"]).toBe("Open sync panel");
    expect(en["settings.communityPluginsSyncPage.name"]).toBe("Community plugin sync");
  });

  it("keeps notification pop-ups progressive disclosure in the page rows module", () => {
    // 1.13+ 起通知行实现住在设置页行模块（2026-10-12 重构）；旧命令式轨道
    // 已退场，1.11.4–1.12.x 由回退渲染器复用同一行模块。
    const declarative = readSourceFile("src/ui/settings-page-rows.ts");
    expect(declarative).toContain('"easy-sync-notification-popups-hint"');
    expect(declarative).toContain(
      't(`settings.notificationPopups.hint.${plugin.notificationPopups}`)',
    );
    expect(declarative).toContain("renderHint();");
  });

  it("keeps the automatic-sync page sliders off-stopped at zero with master routing", () => {
    // 两条滑条与启动开关的现役唯一实现在设置页行模块（旧弹框轨道已退场，
    // 旧宿主回退渲染器复用同一行模块）。
    // 收窄到各自函数体：restartAutoSync 与 setter 只在该处接线，文件级断言会被
    // 同文件别处的同名调用蒙过（同规则见《测试与检查规范》§3）。
    const source = readSourceFile("src/ui/settings-page-rows.ts");
    const intervalRow = functionBody(source, "export function applySyncIntervalRow(");
    const delayRow = functionBody(
      source,
      "export function applyAutoSyncChangeDelayRow(",
    );
    const startupRow = functionBody(
      source,
      "export function applyAutoSyncOnStartupRow(",
    );

    // Both sliders run 0–10 with the leftmost stop = off: scheduled sync
    // stores 0 or 1–10 minutes, the change-delay slider 0–10 seconds.
    expect(intervalRow).toContain(".setLimits(0, 10, 1)");
    expect(delayRow).toContain(".setLimits(0, 10, 1)");
    expect(intervalRow).toContain("restartAutoSync");
    expect(delayRow).toContain("plugin.setAutoSyncChangeDelaySeconds(value)");
    expect(delayRow).toContain("restartAutoSync");
    expect(startupRow).toContain("plugin.setAutoSyncOnStartup(value)");
    expect(startupRow).toContain("restartAutoSync");
    expect(source).not.toContain("SYNC_INTERVAL_OFF_SLIDER_VALUE");

    expect(zhCN["settings.syncInterval.name"]).toBe("定时同步");
    expect(zhCN["settings.syncInterval.desc"]).toBe(
      "每 {minutes} 分钟同步一次。",
    );
    expect(zhCN["settings.autoSyncChangeDelay.name"]).toBe("修改后触发同步");
    expect(zhCN["settings.autoSyncChangeDelay.desc"]).toBe(
      "检测到本机变化后等待 {seconds} 秒；期间有新变化会重新计时。",
    );
    expect(zhCN["settings.autoSyncChangeDelay.disabledDesc"]).toBe(
      "已关闭；本机变化不会自动触发同步。",
    );
    expect(zhCN["settings.autoSyncOnStartup.name"]).toBe("启动后立即同步");
    expect(zhCN["settings.autoSyncOnStartup.desc"]).toBe(
      "打开 Obsidian 后立即触发一次同步。",
    );
    expect(en["settings.syncInterval.name"]).toBe("Scheduled sync");
    // "min" keeps the 1-minute stop grammatical in English ("every 1 min").
    expect(en["settings.syncInterval.desc"]).toBe(
      "Syncs once every {minutes} min.",
    );
    expect(en["settings.autoSyncChangeDelay.name"]).toBe("Sync after changes");
    expect(en["settings.autoSyncChangeDelay.disabledDesc"]).toBe(
      "Off. Local changes will not trigger sync automatically.",
    );
  });

  it("applies the tab container class at construction time", () => {
    // The host renders the tab declaratively and never calls display(), so
    // the class CSS scope must exist before any rendering.
    const tab = new EasySyncSettingTab({
      app: {},
      register: vi.fn(),
    } as unknown as EasySyncPlugin);
    expect(tab.containerEl.classList.contains("easy-sync-settings-tab")).toBe(
      true,
    );
  });

  it("shows an upgrade guide on hosts below the 1.11.4 floor instead of a blank settings tab", () => {
    // 1.13 前走回退渲染器；低于 1.11.4 的目标底线仍只显示升级指引，
    // 不在更老宿主上承诺设置页功能。
    const plugin = {
      app: {},
      register: vi.fn(),
      i18n: new I18n("zh-cn"),
      manifest: { minAppVersion: "1.14.0" },
    } as unknown as EasySyncPlugin;
    const setName = vi.spyOn(Setting.prototype, "setName");
    const setDesc = vi.spyOn(Setting.prototype, "setDesc");
    const setButtonText = vi.spyOn(ButtonComponent.prototype, "setButtonText");
    vi.mocked(requireApiVersion).mockReturnValue(false);

    try {
      const tab = createEasySyncSettingTab(plugin);
      expect(tab).toBeInstanceOf(EasySyncSettingTab);
      tab.display();

      expect(setName).toHaveBeenCalledWith("Obsidian 版本过低");
      expect(setDesc).toHaveBeenCalledWith(
        "当前版本 1.13.4，EasySync 需要 1.14.0 以上。请更新并重启。",
      );
      expect(setButtonText).toHaveBeenCalledWith("前往官网");
      // 提示页必须只用基线 API：1.11 以下宿主没有分组组件，用了连提示页
      // 自己都会抛错（2026-11-26 旧宿主「设置纯白板」的根因）。
      const source = readSourceFile("src/ui/settings/tab.ts");
      const legacy = source.slice(
        source.indexOf("class EasySyncLegacyHostSettingTab"),
        source.indexOf("export function createEasySyncSettingTab"),
      );
      expect(legacy).toContain("new Setting(this.containerEl)");
      expect(legacy).not.toContain("new SettingGroup");
      // 旧宿主没有 1.13 的 SettingTab.update()：后台刷新入口必须静默。
      expect(() => tab.refreshSyncState()).not.toThrow();
      expect(() => tab.refreshAuthState()).not.toThrow();
    } finally {
      setName.mockRestore();
      setDesc.mockRestore();
      setButtonText.mockRestore();
      vi.mocked(requireApiVersion).mockReturnValue(true);
    }
  });

  it("mounts the definition tree on 1.11.4–1.12.x and redraws on refresh", async () => {
    const plugin = {
      app: {},
      register: vi.fn(),
      i18n: new I18n("zh-cn"),
      manifest: { minAppVersion: "1.11.4" },
    } as unknown as EasySyncPlugin;
    const definitions: SettingDefinitionItem[] = [
      {
        type: "group",
        cls: "mod-list",
        items: [
          {
            type: "page",
            name: "登录",
            displayValue: "未登录",
            items: [{ name: "账号" }],
          },
        ],
      },
    ];
    vi.mocked(requireApiVersion).mockImplementation((version) =>
      version !== "1.13.0"
    );
    SettingGroup.instances.length = 0;
    try {
      const tab = createEasySyncSettingTab(plugin);
      const definitionsSpy = vi
        .spyOn(tab, "getSettingDefinitions")
        .mockReturnValue(definitions);
      tab.display();
      await vi.waitFor(() => {
        expect(SettingGroup.instances.length).toBeGreaterThan(0);
      });
      expect(SettingGroup.instances[0].settings[0].name).toBe("登录");

      const callsBeforeRefresh = definitionsSpy.mock.calls.length;
      SettingGroup.instances.length = 0;
      tab.refreshSyncState();
      await vi.waitFor(() => {
        expect(definitionsSpy.mock.calls.length).toBe(callsBeforeRefresh + 1);
        expect(SettingGroup.instances.length).toBeGreaterThan(0);
      });
    } finally {
      vi.mocked(requireApiVersion).mockReset();
      vi.mocked(requireApiVersion).mockReturnValue(true);
    }
  });

  it("keeps the old-host guide copy paired across locales", () => {
    expect(zhCN["settings.hostRequirement.title"]).toBe("Obsidian 版本过低");
    expect(zhCN["settings.hostRequirement.desc"]).toContain("EasySync 需要");
    expect(zhCN["settings.hostRequirement.download"]).toBe("前往官网");
    expect(en["settings.hostRequirement.title"]).toBe(
      "Obsidian version is too old",
    );
    expect(en["settings.hostRequirement.desc"]).toContain(
      "EasySync requires {required} or later",
    );
    expect(en["settings.hostRequirement.download"]).toBe("Visit official site");
  });

  it("centers the footer link row on the copyright line's axis", () => {
    // 1.15.1 measured the host's inline-end margin on a setting row's <nav>:
    // row 324 / nav 308, putting the four links 8px left of the copyright
    // line. The footer nav must cancel it.
    const styles = readSourceFile("styles.css");
    const rule = styles.match(
      /\.easy-sync-settings-footer-row \.easy-sync-settings-footer-links\s*\{([^}]*)\}/,
    )?.[1] ?? "";
    expect(rule).toContain("margin: 0");
  });

  it("keeps the footer copyright and license lines at the Resojot small-text step", () => {
    // 2026-12-18 用户目测：根页页脚版权/许可两行比之前大，要恢复小字、与 Resojot 同档
    // （宿主 --font-ui-smaller 再减 1px）；支持页两行详情保持 12px，不随本轮回退。
    const styles = readSourceFile("styles.css");
    for (const cls of [
      "easy-sync-settings-footer-copyright",
      "easy-sync-settings-footer-license",
    ]) {
      const rule = styles.match(
        new RegExp(`\\.${cls}\\s*\\{([^}]*)\\}`),
      )?.[1] ?? "";
      expect(rule).toContain("font-size: calc(var(--font-ui-smaller) - 1px)");
    }
    expect(styles).not.toMatch(
      /\.easy-sync-settings-footer-(copyright|license)\s*\{[^}]*font-size:\s*var\(--font-ui-smaller\)/u,
    );
  });

  it("keeps the footer axis stable when the settings page scrolls", () => {
    // 1.15.1 measured the desktop scrollbar stealing 12px from the content box:
    // the whole card block (and footer) sits 6px left of a non-scrolling tab.
    // Reserving gutters on both edges keeps the axis stable and matches Resojot.
    const styles = readSourceFile("styles.css");
    const rule = styles.match(
      /body:not\(\.is-mobile\) \.modal\.mod-settings \.easy-sync-settings-tab\s*\{([^}]*)\}/,
    )?.[1] ?? "";
    expect(rule).toContain("scrollbar-gutter: stable both-edges");
  });

  it("raises only tablet root navigation rows for touch", () => {
    // 2026-12-29 用户反馈：平板根目录导航行只有约 33px 高，手指难点中。
    // 只在宿主判定的平板形态加高根页导航行，子页（legacy 子页仍带 tab 类）
    // 以及桌面 / 手机形态保持原值。
    const styles = readSourceFile("styles.css");
    const rule = styles.match(
      /body\.is-mobile\.is-tablet \.modal\.mod-settings \.easy-sync-settings-tab:not\(\.easy-sync-settings-legacy-page\) \.setting-group\.mod-list \.setting-item\s*\{([^}]*)\}/,
    )?.[1] ?? "";
    expect(rule).toContain("min-height: 52px");
    expect(styles).not.toMatch(
      /body\.is-phone[^{]*\.setting-group\.mod-list \.setting-item\s*\{[^}]*min-height:\s*52px/,
    );
    expect(styles).not.toMatch(
      /body:not\(\.is-mobile\)[^{]*\.setting-group\.mod-list \.setting-item\s*\{[^}]*min-height:\s*52px/,
    );
  });

  it("keeps desktop settings action buttons on one shared minimum width", () => {
    // The min-width equals the natural width of a four-CJK-char label at
    // native button metrics, so two-char buttons align with wider ones. The
    // element selector covers both render paths (1.13+ declarative render
    // emits bare <button> without the .button class); the desktop guard and
    // the clickable-icon exclusion are part of the contract.
    const styles = readSourceFile("styles.css");
    const rule = styles.match(
      /body:not\(\.is-mobile\) \.easy-sync-settings-tab \.setting-item-control button:not\(\.clickable-icon\)\s*\{([^}]*)\}/,
    )?.[1] ?? "";
    expect(rule).toContain("min-width: calc(4em + var(--size-4-3) * 2)");
    // 1.13+ sub-pages are reparented into a host-owned `.setting-page`
    // container that drops the tab class, so the rule above misses them.
    // The tab marks each EasySync-owned row; the row class scopes the same
    // width to sub-pages without relying on a parent :has() selector.
    const subpageRule = styles.match(
      /body:not\(\.is-mobile\) \.easy-sync-settings-row \.setting-item-control button:not\(\.clickable-icon\)\s*\{([^}]*)\}/,
    )?.[1] ?? "";
    expect(subpageRule).toContain("min-width: calc(4em + var(--size-4-3) * 2)");
  });

  it("uses a native folder picker and removable chips for device-local exclusions", () => {
    const source = readSourceFile("src/ui/settings-page-rows.ts");
    // 收窄：这几条句子在同一文件里都出现多次（定义处／导入处／别的方法），
    // 文件级断言删掉真正那一处也照样绿。
    const pickerItems = functionBody(source, "getItems(): SyncExclusionFolderCandidate[]");
    const foldersRow = functionBody(source, "export function applyExcludedFoldersRow(");

    expect(source).toContain(
      "extends FuzzySuggestModal<SyncExclusionFolderCandidate>",
    );
    expect(source).toContain("getAllLoadedFiles");
    expect(source).toContain("instanceof TFolder");
    expect(pickerItems).toContain("buildSyncExclusionFolderCandidates");
    expect(foldersRow).toContain("createSyncExclusionFolderSnapshot");
    expect(foldersRow).toContain("updateExcludedFoldersFromUi");
    expect(foldersRow).toContain("noteExclusionChange");
    expect(source).not.toContain("textarea");
    expect(source).not.toContain("startManualSync");
    expect(source).toContain("new ExtraButtonComponent(chipEl)");
    expect(source).toContain('.setIcon("x")');
    expect(foldersRow).toContain("renderExcludedFolderChips");
    expect(foldersRow).toContain(
      'setDesc(t("settings.syncExclusion.folders.desc"))',
    );
  });

  describe("excluded folder row refresh (F-F)", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    async function addFolderThroughRow(
      folderPath: string,
      snapshotImpl: () => Promise<{ remoteFolderPaths: string[] }>,
    ) {
      const i18n = new I18n("zh-cn");
      const t = i18n.t.bind(i18n);
      const plugin = {
        app: { vault: { configDir: ".obsidian", getAllLoadedFiles: () => [] } },
        i18n,
        excludedFolders: ["Existing"],
        updateExcludedFolders: vi.fn(async (paths: string[]) => {
          plugin.excludedFolders = [...paths];
        }),
        createSyncExclusionFolderSnapshot: vi.fn(snapshotImpl),
        diag: { warn: vi.fn() },
      } as unknown as EasySyncPlugin;
      const host = {
        plugin,
        t,
        refresh: vi.fn(),
        noteExclusionChange: vi.fn(),
      };
      let addClick: (() => void | Promise<void>) | null = null;
      vi.spyOn(ButtonComponent.prototype, "onClick").mockImplementation(
        function (this: ButtonComponent, callback: () => void | Promise<void>) {
          addClick = callback;
          return this;
        },
      );
      let capturedPicker: {
        onChooseItem(item: { path: string }): void;
      } | null = null;
      let openedWith: unknown;
      vi.spyOn(FuzzySuggestModal.prototype, "open").mockImplementation(
        function (this: unknown) {
          capturedPicker = this as {
            onChooseItem(item: { path: string }): void;
          };
          openedWith = (this as { remoteFolderPaths?: unknown }).remoteFolderPaths;
        },
      );
      const setting = new Setting(createMockElement());
      // 宿主 mock 的 ExtraButtonComponent 未实现 setDisabled；行内 chips
      // 渲染会调用它，本测试只验证刷新接线，临时补齐最小返回 this。
      const extraProto = ExtraButtonComponent.prototype as unknown as
        Record<string, unknown>;
      const hadSetDisabled = Object.prototype.hasOwnProperty.call(
        extraProto,
        "setDisabled",
      );
      const previousSetDisabled = extraProto.setDisabled;
      if (!hadSetDisabled) {
        extraProto.setDisabled = function (this: unknown) {
          return this;
        };
      }
      try {
        applyExcludedFoldersRow(setting, host as never);
        expect(addClick).not.toBeNull();
        addClick!();
        await vi.waitFor(() => expect(capturedPicker).not.toBeNull());
        capturedPicker!.onChooseItem({ path: folderPath });
        await vi.waitFor(() => expect(host.refresh).toHaveBeenCalledOnce());

        expect(plugin.updateExcludedFolders).toHaveBeenCalledOnce();
        expect(plugin.updateExcludedFolders).toHaveBeenCalledWith([
          "Existing",
          folderPath,
        ]);
        expect(plugin.excludedFolders).toEqual(["Existing", folderPath]);
        expect(host.noteExclusionChange).toHaveBeenCalledOnce();
        return { plugin, warn: vi.mocked(plugin.diag.warn), openedWith };
      } finally {
        if (hadSetDisabled) extraProto.setDisabled = previousSetDisabled;
        else delete extraProto.setDisabled;
      }
    }

    it("refreshes the root summary after adding from the cloud folder picker", async () => {
      const { openedWith } = await addFolderThroughRow(
        "Added",
        async () => ({ remoteFolderPaths: ["Remote"] }),
      );

      expect(openedWith).toEqual(["Remote"]);
    });

    it("refreshes the root summary after adding through the local fallback picker", async () => {
      const { warn, openedWith } = await addFolderThroughRow(
        "Fallback",
        async () => {
          throw new Error("snapshot failed");
        },
      );

      expect(openedWith).toEqual([]);
      expect(warn).toHaveBeenCalledWith(
        "state",
        "failed to prepare cloud folder exclusion candidates",
        expect.any(Error),
      );
    });
  });
  it("mirrors the official hotkey chip geometry without depending on internal host classes", () => {
    const source = readSourceFile("src/ui/settings-page-rows.ts");
    const styles = readSourceFile("styles.css");
    const chipBlock = styles.match(
      /\.easy-sync-exclusion-chip\s*\{([^}]*)\}/,
    )?.[1] ?? "";
    const removeBlock = styles.match(
      /\.easy-sync-exclusion-chip-remove\.extra-setting-button\s*\{([^}]*)\}/,
    )?.[1] ?? "";
    const removeIconBlock = styles.match(
      /\.easy-sync-exclusion-chip-remove \.svg-icon\s*\{([^}]*)\}/,
    )?.[1] ?? "";
    const labelBlock = styles.match(
      /\.easy-sync-exclusion-chip-label\s*\{([^}]*)\}/,
    )?.[1] ?? "";

    expect(chipBlock).toContain("display: flex");
    expect(chipBlock).toContain(
      "font-family: -apple-system, BlinkMacSystemFont, var(--font-monospace)",
    );
    expect(chipBlock).toContain("font-size: var(--font-ui-small)");
    expect(chipBlock).toContain("gap: var(--size-4-1)");
    expect(chipBlock).toContain("padding: 2px 4px 2px 8px");
    expect(chipBlock).toContain("color: var(--text-normal)");
    expect(removeBlock).toContain("width: 16px");
    expect(removeBlock).toContain("height: 16px");
    expect(removeBlock).toContain("padding: 0");
    expect(removeBlock).toContain("border-radius: 50%");
    expect(removeIconBlock).toContain("width: 16px");
    expect(removeIconBlock).toContain("height: 16px");
    expect(removeIconBlock).toContain("stroke-width: 2px");
    expect(removeIconBlock).toContain("opacity: 0.6");
    expect(labelBlock).toContain("overflow-wrap: anywhere");
    expect(source).not.toMatch(/setting-command-hotkeys|setting-hotkey-icon/);
  });

  it("keeps long settings modals within the viewport with one scroll surface", () => {
    const configSource = readSourceFile("src/ui/config-sync-modal.ts");
    const styles = readSourceFile("styles.css");
    const modalBlock = styles.match(/\.easy-sync-settings-modal\s*\{([^}]*)\}/)?.[1] ?? "";
    const contentBlock = styles.match(
      /\.easy-sync-settings-modal \.modal-content\s*\{([^}]*)\}/,
    )?.[1] ?? "";

    expect(configSource).toContain('modalEl.addClass("easy-sync-settings-modal")');
    // 2026-10-30 弹框共享件：上限收敛为共享变量一处定义（值仍 80vh）。
    expect(modalBlock).toContain("max-height: var(--easy-sync-modal-max-height)");
    expect(modalBlock).toContain("overflow: hidden");
    expect(contentBlock).toContain("overflow-y: auto");
    expect(contentBlock).toContain("min-height: 0");
  });

  it("routes existing config toggles through the same sync-path transaction", () => {
    const source = readSourceFile("src/ui/config-sync-modal.ts");

    expect(source).toContain("updateSyncPathSettings");
    expect(source).not.toContain("saveSyncSettings");
    expect(source).not.toContain("applyPluginFilesSetting");
  });

  it("renders community plugin scope as native outer switches with always-available management", () => {
    const source = readSourceFile("src/ui/config-sync-modal.ts");
    const styles = readSourceFile("styles.css");
    // 收窄：下面这些句子在同一文件里多处出现（导入、接口成员、别的方法），
    // 各自绑到真正负责它的那个函数体上。
    const renderScope = functionBody(source, "private renderScope(): void");
    const scopeSetting = functionBody(
      source,
      "private renderCommunityPluginScopeSetting(",
    );
    const manager = functionBody(
      source,
      "private renderCommunityPluginManager(",
    );

    expect(renderScope).toContain("renderCommunityPluginScopeSetting(");
    expect(source).toContain("updateAllCommunityPluginSelections(");
    expect(scopeSetting).toContain("selectionChipEl");
    expect(source).toContain(
      'setting.settingEl.addClass("easy-sync-community-plugin-scope-setting")',
    );
    expect(source).toMatch(
      /setting\.nameEl\.createSpan\(\s*"easy-sync-plugin-selection-chip"/,
    );
    // 2026-10-30：「实验性」chip 已停止渲染；对应 i18n key 与样式类已删除
    // （4e46a01d），两处挂点都必须缺席。
    expect(scopeSetting).not.toContain("appendExperimentalPluginDataChip(");
    expect(manager).not.toContain("appendExperimentalPluginDataChip(");
    expect(manager).toContain("this.titleEl");
    expect(manager).toContain(
      'this.titleEl.addClass("easy-sync-community-plugin-title-with-chip")',
    );
    expect(manager).toContain(
      "this.managerTitleChipEl = this.titleEl.createSpan(",
    );
    expect(manager).toContain("this.renderCommunityPluginManagerTitleChip()");
    expect(manager).not.toContain("easy-sync-community-plugin-data-title");
    const listArea = functionBody(
      source,
      "private renderPluginListArea(): void",
    );
    expect(listArea).toContain("this.renderCommunityPluginManagerTitleChip()");
    expect(source).not.toContain("settings.communityPlugins.experimental");
    expect(source).toContain("busyCommunityPluginScopeRows");
    expect(source).toContain("pendingCommunityPluginScopeValues");
    expect(source).toContain("const scopeDisabled = !this.getCommunityPluginScopeEnabled(column)");
    expect(source).toContain(
      ".setDisabled(busy || scopeDisabled || enableBlocked)",
    );
    expect(source).toContain(
      "!scopeEnabled",
    );
    expect(source).toContain("enabled && !busy");
    expect(source).not.toContain("enabledCount === items.length");
    expect(source).toContain('chipEl.removeClass("is-hidden")');
    expect(source).not.toContain(
      'controls.manageButton.buttonEl.toggleClass("is-hidden", !enabled)',
    );
    expect(source).toContain('.setIcon("settings")');
    expect(source).toContain("setTooltip(t(");
    expect(source).toContain('"aria-label"');
    expect(source).toContain("settings.communityPlugins.selectionSummary");
    expect(styles).toContain(
      ".easy-sync-community-plugin-scope-setting .setting-item-name",
    );
    expect(styles).toContain(".easy-sync-plugin-selection-chip");
    expect(styles).toMatch(
      /\.easy-sync-plugin-selection-chip\.is-hidden\s*\{[^}]*display:\s*none/s,
    );
    // 手机宿主把 .modal-title 强制成 block（.is-phone .modal-title），
    // 标题 chip 必须用更高优先级的组合选择器恢复 flex+gap。
    expect(styles).toMatch(
      /\.easy-sync-settings-modal \.modal-title\.easy-sync-community-plugin-title-with-chip\s*\{[^}]*display:\s*flex[^}]*gap:\s*var\(--size-4-2\)/s,
    );
    expect(styles).toMatch(
      /body\.is-phone \.easy-sync-settings-modal \.modal-title\.easy-sync-community-plugin-title-with-chip\s*\{[^}]*justify-content:\s*center/s,
    );
    expect(styles).not.toContain("easy-sync-community-plugin-data-title");
    const selectionChipStyle = styles.match(
      /\.easy-sync-plugin-selection-chip\s*\{(?<body>[^}]*)\}/,
    )?.groups?.body ?? "";
    expect(selectionChipStyle).toContain("max-width: 100%");
    expect(selectionChipStyle).not.toContain("margin-inline-start");
    expect(source).toContain(
      '"notice.communityPlugins.enableFilesFirst"',
    );
    expect(styles).not.toContain("easy-sync-plugin-manage-button");
    expect(zhCN["notice.communityPlugins.enableFilesFirst"]).toBe(
      "请先开启“社区插件”。",
    );
    expect(en["notice.communityPlugins.enableFilesFirst"]).toBe(
      "Turn on Community plugins first.",
    );
  });

  it("mounts the settings-page community scope rows with the modal chip layout", () => {
    // 1.13+ 页面行与弹框同口径（settings-page-rows 模块头：单一实现；旧弹框
    // 轨道已退场，1.11.4–1.12.x 回退渲染器复用同一行模块）：
    // ① 行类触发 nameEl 的 flex+gap（styles.css），缺了 chip 会紧贴行名；
    // ② chip 挂点必须在最后一次 setName 之后——setName 会重写 nameEl 内容，
    //    先挂上去的 chip 会被冲掉（真机 1.13：同步 chip 消失）。
    const source = readSourceFile("src/ui/settings-page-rows.ts");
    const fnStart = source.indexOf("export function applyCommunityPluginScopeRow(");
    const fnEnd = source.indexOf("/** 不同步的文件夹行", fnStart);
    const fn = source.slice(fnStart, fnEnd === -1 ? undefined : fnEnd);
    expect(fn).toContain(
      'setting.setClass("easy-sync-community-plugin-scope-setting")',
    );
    const setNameIdx = fn.indexOf(".setName(");
    const chipIdx = fn.indexOf(
      'setting.nameEl.createSpan("easy-sync-plugin-selection-chip")',
    );
    expect(setNameIdx).toBeGreaterThan(-1);
    expect(chipIdx).toBeGreaterThan(setNameIdx);
    // 2026-10-30：「实验性」chip 已停止渲染，挂点不得重新出现。
    expect(fn).not.toContain("is-experimental");
    // ③ 计数 chip 的插值参数名与模板占位符对齐（模板＝{enabled}/{total}；
    //    曾误传 selected，真机 1.14 直显「同步：{enabled}/30」）。
    expect(fn).toContain("enabled: enabledCount");
    expect(fn).not.toContain("selected:");
  });

  it("shows the selection count in both manager titles and follows pending rows", () => {
    const chipEl = createMockElement();
    const modal = Object.create(ConfigSyncModal.prototype) as ConfigSyncModal;
    Object.assign(modal as object, {
      plugin: {
        i18n: {
          t: (key: string, params?: Record<string, string | number>) =>
            key === "settings.communityPlugins.selectionSummary"
              ? `${params?.enabled}/${params?.total}`
              : key,
        },
      },
      view: "community-plugin-files",
      inventory: [
        { id: "calendar", local: true },
        { id: "tasks", local: true },
        { id: "cleaned", local: false },
      ],
      cleanedPluginIds: new Set(["cleaned"]),
      inventoryLoading: false,
      inventoryLoadFailed: false,
      managerTitleChipEl: chipEl,
      pendingPluginValues: new Map<string, boolean>(),
      getCommunityPluginScopeEnabled: () => true,
      isPluginEffectivelyEnabled: (id: string) => id === "calendar",
    });
    const renderTitleChip = () => (modal as unknown as {
      renderCommunityPluginManagerTitleChip(): void;
    }).renderCommunityPluginManagerTitleChip();

    renderTitleChip();
    // cleaned 行不计入总数；files 列按插件本体参与计数。
    expect(chipEl.textContent).toBe("1/2");
    expect(chipEl.classList.contains("is-hidden")).toBe(false);

    // 行的待提交值先反映在标题计数里，与列表 toggle 的乐观显示一致。
    (modal as unknown as { pendingPluginValues: Map<string, boolean> })
      .pendingPluginValues.set("files:tasks", true);
    renderTitleChip();
    expect(chipEl.textContent).toBe("2/2");

    // data 列只统计本体已参与的插件，且待提交值按列隔离。
    (modal as unknown as { view: string }).view = "community-plugin-data";
    (modal as unknown as {
      isPluginEffectivelyEnabled: (id: string, column: string) => boolean;
    }).isPluginEffectivelyEnabled = (id, column) =>
      column === "files" ? id !== "cleaned" : id === "calendar";
    renderTitleChip();
    expect(chipEl.textContent).toBe("1/2");

    (modal as unknown as { pendingPluginValues: Map<string, boolean> })
      .pendingPluginValues.set("data:tasks", true);
    renderTitleChip();
    expect(chipEl.textContent).toBe("2/2");

    // 外层范围关闭时不显示计数，避免把参与清单误读成正在同步。
    (modal as unknown as {
      getCommunityPluginScopeEnabled: (column: string) => boolean;
    }).getCommunityPluginScopeEnabled = () => false;
    renderTitleChip();
    expect(chipEl.classList.contains("is-hidden")).toBe(true);
    expect(chipEl.textContent).toBe("");
  });

  it("uses historical data evidence when the outer plugin-data switch rejoins scope", async () => {
    const confirmExperimentalPluginData = vi.fn().mockResolvedValue(true);
    const applyOuterDataSwitch = async (historicalData: boolean) => {
      const updateSyncPathSettings = vi.fn().mockResolvedValue(undefined);
      const modal = Object.create(ConfigSyncModal.prototype) as ConfigSyncModal;
      Object.assign(modal as object, {
        plugin: {
          app: {},
          i18n: { t: (key: string) => key },
          syncCommunityPlugins: true,
          syncPluginData: false,
          communityPluginSyncPolicy: {
            version: 1,
            files: { mode: "all", pluginIds: [] },
            data: { mode: "all", pluginIds: [] },
          },
          isCommunityPluginFilesParticipationEnabled: vi.fn()
            .mockReturnValue(true),
          getCommunityPluginInventory: vi.fn().mockResolvedValue([{
            id: "calendar",
            name: "Calendar",
            version: null,
            local: false,
            remote: false,
            dataLocally: false,
            dataRemotely: false,
            desktopOnly: false,
            manifestIssue: false,
            ...(historicalData ? { dataHistoricallyPresent: true } : {}),
          }]),
          updateSyncPathSettings,
        },
        scopeInventory: [],
        scopeInventoryLoaded: false,
        pendingCommunityPluginScopeValues: new Map(),
        busyCommunityPluginScopeRows: new Set(),
        confirmExperimentalPluginData,
        refreshCommunityPluginScopeControls: vi.fn(),
      });

      await (modal as unknown as {
        updateCommunityPluginScopeSetting(
          column: "files" | "data",
          value: boolean,
        ): Promise<void>;
      }).updateCommunityPluginScopeSetting("data", true);

      expect(updateSyncPathSettings).toHaveBeenCalledOnce();
      return updateSyncPathSettings.mock.calls[0]?.[0];
    };

    await expect(applyOuterDataSwitch(true)).resolves.toEqual({
      syncCommunityPlugins: true,
      syncPluginData: true,
      communityPluginSyncPolicy: {
        version: 1,
        files: { mode: "all", pluginIds: [] },
        data: {
          mode: "all",
          pluginIds: [],
          restoringPluginIds: ["calendar"],
        },
      },
    });
    await expect(applyOuterDataSwitch(false)).resolves.toEqual({
      syncCommunityPlugins: true,
      syncPluginData: true,
      communityPluginSyncPolicy: {
        version: 1,
        files: { mode: "all", pluginIds: [] },
        data: { mode: "all", pluginIds: [] },
      },
    });
    expect(confirmExperimentalPluginData).toHaveBeenCalledTimes(2);
  });

  it("keeps the outer plugin-data scope disabled when experimental confirmation is cancelled", async () => {
    const confirmExperimentalPluginData = vi.fn().mockResolvedValue(false);
    const updateSyncPathSettings = vi.fn().mockResolvedValue(undefined);
    const modal = Object.create(ConfigSyncModal.prototype) as ConfigSyncModal;
    const pendingCommunityPluginScopeValues = new Map();
    const busyCommunityPluginScopeRows = new Set();
    Object.assign(modal as object, {
      plugin: {
        app: {},
        i18n: { t: (key: string) => key },
        syncCommunityPlugins: true,
        syncPluginData: false,
        communityPluginSyncPolicy: {
          version: 1,
          files: { mode: "all", pluginIds: [] },
          data: { mode: "all", pluginIds: [] },
        },
        isCommunityPluginFilesParticipationEnabled: vi.fn()
          .mockReturnValue(true),
        getCommunityPluginInventory: vi.fn().mockResolvedValue([{
          id: "calendar",
          name: "Calendar",
          version: null,
          local: true,
          remote: false,
          dataLocally: true,
          dataRemotely: false,
          desktopOnly: false,
          manifestIssue: false,
        }]),
        updateSyncPathSettings,
      },
      scopeInventory: [],
      scopeInventoryLoaded: false,
      pendingCommunityPluginScopeValues,
      busyCommunityPluginScopeRows,
      confirmExperimentalPluginData,
      refreshCommunityPluginScopeControls: vi.fn(),
    });

    await (modal as unknown as {
      updateCommunityPluginScopeSetting(
        column: "files" | "data",
        value: boolean,
      ): Promise<void>;
    }).updateCommunityPluginScopeSetting("data", true);

    expect(confirmExperimentalPluginData).toHaveBeenCalledOnce();
    expect(updateSyncPathSettings).not.toHaveBeenCalled();
    expect(pendingCommunityPluginScopeValues.size).toBe(0);
    expect(busyCommunityPluginScopeRows.size).toBe(0);
  });

  it("routes every plugin-data row enable through the experimental confirmation gate", () => {
    const source = readSourceFile("src/ui/config-sync-modal.ts");

    expect(source).toContain('if (column === "data" && enabled)');
    expect(source).toContain(
      "void this.confirmPluginDataSelection(item, restricted);",
    );
    expect(source).not.toContain("confirmRestrictedDataSelection");
    expect(source).toContain("settings.communityPlugins.data.experimentalItemMessage");
    expect(source).toContain("settings.communityPlugins.data.experimentalItemWithFilesMessage");
    // The accept key is the dialog's only action, so it takes the solid tier
    // (2026-11-27 second pass). Enabling data sync deletes no file, but it
    // overwrites the other devices' settings and the copy says so; the tier
    // follows the button's role in the dialog, not the shape of the loss.
    expect(source).toContain('danger: "destroy"');
  });

  it("ignores a host repaint callback when the outer scope already matches committed state", async () => {
    const updateSyncPathSettings = vi.fn().mockResolvedValue(undefined);
    const refreshCommunityPluginScopeControls = vi.fn();
    const modal = Object.create(ConfigSyncModal.prototype) as ConfigSyncModal;
    Object.assign(modal as object, {
      plugin: {
        syncCommunityPlugins: true,
        syncPluginData: false,
        communityPluginSyncPolicy: {
          version: 1,
          files: {
            mode: "selected",
            pluginIds: ["knomo", "realtime-transcription"],
          },
          data: { mode: "none", pluginIds: [] },
        },
        getCommunityPluginInventory: vi.fn(),
        updateSyncPathSettings,
      },
      scopeInventory: [],
      scopeInventoryLoaded: true,
      pendingCommunityPluginScopeValues: new Map(),
      busyCommunityPluginScopeRows: new Set(),
      refreshCommunityPluginScopeControls,
    });

    await (modal as unknown as {
      updateCommunityPluginScopeSetting(
        column: "files" | "data",
        value: boolean,
      ): Promise<void>;
    }).updateCommunityPluginScopeSetting("files", true);

    expect(updateSyncPathSettings).not.toHaveBeenCalled();
    expect(refreshCommunityPluginScopeControls).not.toHaveBeenCalled();
  });

  it("uses flat, immediate-save community plugin child modals", () => {
    const source = readSourceFile("src/ui/config-sync-modal.ts");
    const styles = readSourceFile("styles.css");

    expect(source.match(/extends EasySyncModal/g)).toHaveLength(1);
    expect(source).not.toContain("extends Modal");
    expect(source).toContain('"community-plugin-files"');
    expect(source).toContain('"community-plugin-data"');
    // 2026-10-31 用户拍板撤回去叠层实验：管理齿轮恢复叠层子弹框（关子弹框
    // 即回范围页，无需页内返回控件）；单实例门只防同视图重复打开。
    expect(source).toContain("openCommunityPluginManagerModal");
    expect(source).toContain("new ConfigSyncModal(");
    expect(source).not.toContain("fromScope");
    expect(source).not.toContain("easy-sync-manager-back-bar");
    expect(source).not.toContain("confirm.back");
    expect(source).not.toContain("modal-setting-back-button");
    expect(source).not.toContain(".addDropdown");
    expect(source).not.toContain("requestLeave");
    expect(source).not.toContain("hasUnsavedPolicy");
    expect(source).not.toContain("saveCommunityPluginPolicy");
    expect(source).toContain("settingsUpdateQueue");
    expect(source).toContain("this.settingsUpdateQueue.whenIdle()");
    expect(source).toContain("pendingPluginValues");
    expect(source).toContain("updateCommunityPluginFilesSelection(");
    expect(source).toContain("runSettingsMutationWhenSyncIdle(");
    expect(source).toContain("pendingMutationCancels");
    expect(source).toContain("communityPlugins.queuedStatus");
    expect(source).toContain("updateAllCommunityPluginSelections(");
    expect(source).toContain("enableCommunityPluginDataWithFiles(");
    expect(source).toContain("new ConfirmModal(");
    expect(source).not.toContain("getCommunityPluginEnablementDecisionSnapshot");
    expect(source).not.toContain("resolveCommunityPluginEnablementDecisions");
    expect(source).toContain("inventoryLoadFailed");
    expect(source).toContain('t("notice.communityPlugins.loadFailed")');
    expect(source).toContain("isPluginEffectivelyEnabled(");
    expect(source).toContain("toggle.toggleEl.setAttribute(");
    expect(source).not.toContain(
      '"notice.communityPlugins.saved"',
    );
    expect(source).not.toContain("easy-sync-plugin-manager-summary");
    expect(source).not.toContain("easy-sync-plugin-manager-bulk-actions");
    expect(source).toContain(
      "this.remoteInventoryAvailable && item.remote && !item.local",
    );
    expect(styles).toMatch(
      /\.easy-sync-plugin-list-scroll\s*\{[^}]*overflow-y: auto/s,
    );
    expect(styles.match(/\.easy-sync-plugin-list-scroll\s*\{([^}]*)\}/s)?.[1] ?? "")
      .not.toMatch(/border|border-radius/);
    expect(styles).not.toContain(".easy-sync-plugin-manager-footer");
    expect(styles).not.toContain(".easy-sync-plugin-discard-guard");
    expect(source).not.toContain("CommunityPluginLegacyMigration");
    expect(source).not.toContain("communityPlugins.migration");
  });

  it("renders actionable participation phases from the unified files read model", () => {
    const source = readSourceFile("src/ui/config-sync-modal.ts");
    // 收窄：这两个字段名在同一文件里各有 5–7 处，且分属两个读取函数
    // （逐行描述 / 整段指引）——两处都钉住，文件级断言才不会漏掉其中一处。
    const itemBody = functionBody(source, "private describeInventoryItem(");
    const guidanceBody = functionBody(
      source,
      "private describeInventoryGuidance(",
    );
    const modal = Object.create(ConfigSyncModal.prototype) as ConfigSyncModal;
    Object.assign(modal as object, {
      plugin: { i18n: { t: (key: string) => key } },
      remoteInventoryAvailable: true,
    });
    const describe = (
      reason: string,
      desktopOnly = false,
      overrides: Record<string, unknown> = {},
    ) =>
      (modal as unknown as {
        describeInventoryItem(
          item: Record<string, unknown>,
          column: "files",
        ): string | null;
      }).describeInventoryItem({
        id: "calendar",
        name: "Calendar",
        local: false,
        remote: true,
        dataLocally: false,
        dataRemotely: false,
        desktopOnly,
        manifestIssue: false,
        participationPhase: "blocked",
        participationBlockedReason: reason,
        ...overrides,
      }, "files");

    expect(itemBody).toContain("item.participationPhase");
    expect(source).toContain(
      '"settings.communityPlugins.status.joinRequested"',
    );    expect(source).toContain(
      '"settings.communityPlugins.status.restoreBlocked"',
    );
    expect(zhCN["settings.communityPlugins.status.joinRequested"])
      .toBe("将在下次同步时生效");
    expect(zhCN["settings.communityPlugins.status.restoreBlocked"])
      .toBe("恢复受阻");
    expect(en["settings.communityPlugins.status.joinRequested"])
      .toBe("Takes effect after the next sync");
    expect(en["settings.communityPlugins.status.restoreBlocked"])
      .toBe("Restore blocked");
    expect(zhCN["settings.communityPlugins.status.restoreIncompatible"])
      .toBe("与当前设备或 Obsidian 版本不兼容");
    expect(en["settings.communityPlugins.status.restoreIncompatible"])
      .toBe("Not compatible with this device or Obsidian version");
    expect(zhCN["settings.communityPlugins.status.restoreTargetChanged"])
      .toBe("云端插件已变化");
    expect(en["settings.communityPlugins.status.restoreTargetChanged"])
      .toBe("Cloud plugin changed");
    expect(zhCN["settings.communityPlugins.status.restoreScopeChanged"])
      .toBe("同步位置已变化");
    expect(en["settings.communityPlugins.status.restoreScopeChanged"])
      .toBe("Sync location changed");
    expect(zhCN["settings.communityPlugins.status.localBundleIncomplete"])
      .toBe("插件文件不完整");
    expect(en["settings.communityPlugins.status.localBundleIncomplete"])
      .toBe("Plugin files are incomplete");
    expect(zhCN["settings.communityPlugins.status.remoteCatalogStale"])
      .toBe("云端状态待重新确认");
    expect(en["settings.communityPlugins.status.remoteCatalogStale"])
      .toBe("Cloud status needs to be checked again");
    expect(itemBody).toContain("item.participationBlockedReason");
    expect(guidanceBody).toContain("item.participationBlockedReason");
    expect(describe("manifest-incompatible", true)).toBe(
      "settings.communityPlugins.status.restoreIncompatible",
    );
    expect(describe("remote-bundle-changed")).toBe(
      "settings.communityPlugins.status.restoreTargetChanged",
    );
    expect(describe("scope-changed")).toBe(
      "settings.communityPlugins.status.restoreScopeChanged",
    );
    expect(describe("local-bundle-incomplete", false, {
      local: true,
      remote: false,
      manifestIssue: true,
    })).toBe("settings.communityPlugins.status.localBundleIncomplete");

    const describeGuidance = (modal as unknown as {
      describeInventoryGuidance(
        items: Array<Record<string, unknown>>,
        column: "files" | "data",
      ): string[];
    }).describeInventoryGuidance.bind(modal);
    const guidanceItems = [
      {
        participationPhase: "blocked",
        participationBlockedReason: "local-bundle-incomplete",
        manifestIssue: true,
      },
      {
        participationPhase: "blocked",
        participationBlockedReason: "remote-bundle-changed",
        manifestIssue: false,
      },
      {
        participationPhase: "blocked",
        participationBlockedReason: "temporary-failure",
        manifestIssue: false,
      },
    ];
    expect(describeGuidance(guidanceItems, "files")).toEqual([
      "settings.communityPlugins.guidance.reviewIncomplete",
      "settings.communityPlugins.guidance.reconfirm",
      "settings.communityPlugins.guidance.retry",
    ]);
    expect(describeGuidance(guidanceItems, "data")).toEqual([]);
    expect(describeGuidance([{
      participationPhase: "blocked",
      participationBlockedReason: "manifest-incompatible",
      manifestIssue: true,
    }], "files")).toEqual([]);
    expect(source.indexOf("describeInventoryGuidance(visibleItems, column)"))
      .toBeLessThan(source.indexOf("this.renderPluginRow(item, column)"));
    expect(source).toContain("easy-sync-plugin-list-guidance");
    expect(zhCN["settings.communityPlugins.guidance.reviewIncomplete"])
      .toBe("下次同步会自动比较本机与云端文件，再让你选择保留哪一份。");
    expect(zhCN["settings.communityPlugins.guidance.reinstall"])
      .toBe("本机读不到插件清单时，请重新安装该插件。");
    expect(zhCN["settings.communityPlugins.guidance.reconfirm"])
      .toBe("云端插件或同步位置变化后，下次同步会重新核对。");
    expect(zhCN["settings.communityPlugins.guidance.retry"])
      .toBe("恢复受阻时，稍后重新同步即可重试。");
  });

  it("blocks only the off-to-on direction for a mobile desktop-only bundle without a complete local copy", () => {
    expect(isCommunityPluginToggleEnableBlocked({
      isMobileApp: true,
      desktopOnly: true,
      localBundleComplete: false,
      enabled: false,
    })).toBe(true);
    // An already-enabled (blocked or local-complete) row stays operable so the
    // user can turn it off.
    expect(isCommunityPluginToggleEnableBlocked({
      isMobileApp: true,
      desktopOnly: true,
      localBundleComplete: false,
      enabled: true,
    })).toBe(false);
    // A complete local bundle is manageable even when the remote copy is
    // desktop-only: the switch means keep/exit this device's copy.
    expect(isCommunityPluginToggleEnableBlocked({
      isMobileApp: true,
      desktopOnly: true,
      localBundleComplete: true,
      enabled: false,
    })).toBe(false);
    // Desktop is never blocked by a mobile platform fact.
    expect(isCommunityPluginToggleEnableBlocked({
      isMobileApp: false,
      desktopOnly: true,
      localBundleComplete: false,
      enabled: false,
    })).toBe(false);
    // Only a confirmed desktop-only bundle triggers the guard; unknown stays
    // with the existing fail-closed join preflight.
    expect(isCommunityPluginToggleEnableBlocked({
      isMobileApp: true,
      desktopOnly: false,
      localBundleComplete: false,
      enabled: false,
    })).toBe(false);

    const source = readSourceFile("src/ui/config-sync-modal.ts");
    expect(source).toContain("isCommunityPluginToggleEnableBlocked({");
    expect(source).toContain("localBundleComplete === true");
    expect(source).toContain(
      ".setDisabled(busy || scopeDisabled || enableBlocked)",
    );
  });

  it("wires the mobile desktop-only guard into the rendered switch", () => {
    const item = {
      id: "desktop-locked",
      name: "Desktop Locked",
      local: false,
      remote: true,
      dataLocally: false,
      dataRemotely: false,
      desktopOnly: true,
      manifestIssue: false,
    };
    const render = (localBundleComplete: boolean) => {
      const modal = Object.create(ConfigSyncModal.prototype) as ConfigSyncModal;
      Object.assign(modal as object, {
        plugin: {
          app: {},
          i18n: { t: (key: string) => key },
          platformFacts: { isMobileApp: true },
          syncCommunityPlugins: true,
          syncPluginData: false,
          communityPluginSyncPolicy: {
            files: { mode: "selected", pluginIds: ["desktop-locked"] },
            data: { mode: "none", pluginIds: [] },
          },
          isCommunityPluginFilesParticipationEnabled: () => false,
        },
        listScrollEl: createMockElement(),
        busyPluginRows: new Set<string>(),
        confirmingDataRows: new Set<string>(),
        pendingPluginValues: new Map<string, boolean>(),
        cleanedPluginIds: new Set<string>(),
        remoteInventoryAvailable: true,
      });
      ToggleComponent.instances = [];
      (modal as unknown as {
        renderPluginRow(item: Record<string, unknown>, column: "files"): void;
      }).renderPluginRow(
        localBundleComplete ? { ...item, localBundleComplete: true } : item,
        "files",
      );
      return ToggleComponent.instances[0];
    };

    expect(render(false)?.disabled).toBe(true);
    expect(render(false)?.value).toBe(false);
    expect(render(true)?.disabled).toBe(false);
  });

  it("keeps rows of cloud-cleaned plugins out of the files list", () => {
    const modal = Object.create(ConfigSyncModal.prototype) as ConfigSyncModal;
    const createDiv = vi.fn(() => ({}));
    const createEl = vi.fn(() => ({}));
    Object.assign(modal as object, {
      plugin: { i18n: { t: (key: string) => key } },
      inventory: [{
        id: "calendar",
        name: "Calendar",
        local: false,
        remote: true,
        dataLocally: false,
        dataRemotely: false,
        desktopOnly: false,
        manifestIssue: false,
      }],
      cleanedPluginIds: new Set(["calendar"]),
      getManagerColumn: () => "files",
      listScrollEl: {
        scrollTop: 0,
        empty: vi.fn(),
        createEl,
        createDiv,
      },
      searchQuery: "",
      remoteInventoryAvailable: true,
      inventoryLoading: false,
      inventoryLoadFailed: false,
    });

    (modal as unknown as { renderPluginListArea(): void })
      .renderPluginListArea();

    expect(createDiv).not.toHaveBeenCalled();
    expect(createEl).toHaveBeenCalledWith(
      "p",
      expect.objectContaining({
        cls: "setting-item-description easy-sync-plugin-list-message",
      }),
    );
  });

  it("seeds the cleaned-plugin set from persisted markers when the modal opens", () => {
    const source = readSourceFile("src/ui/config-sync-modal.ts");
    expect(source.indexOf("getCommunityPluginCloudCleanupMarkers()"))
      .toBeGreaterThan(-1);
    expect(source.indexOf("getCommunityPluginCloudCleanupMarkers()"))
      .toBeLessThan(source.indexOf("renderPluginListArea"));
  });

  it("keeps cleaned rows hidden on both lists only while the device holds no local files", () => {
    expect(isPluginRowHiddenByCloudCleanup("files", false, true)).toBe(true);
    // Reinstalled locally: the row must come back for management/re-join.
    expect(isPluginRowHiddenByCloudCleanup("files", true, true)).toBe(false);
    expect(isPluginRowHiddenByCloudCleanup("files", undefined, true)).toBe(false);
    // Cloud-cleanup thorough removal hides the data list row identically so
    // the two plugin lists stay consistent after a cleanup.
    expect(isPluginRowHiddenByCloudCleanup("data", false, true)).toBe(true);
    expect(isPluginRowHiddenByCloudCleanup("data", true, true)).toBe(false);
    expect(isPluginRowHiddenByCloudCleanup("files", false, false)).toBe(false);
  });

  it("treats a plugin row with nothing left on either side as history only", () => {
    const empty = {
      local: false,
      remote: false,
      dataRemotely: false,
      remoteInventoryTrusted: true,
    };
    // issue #38：两侧都没有受管文件、相位也没有进行中的意图 ⇒ 行只剩本机记忆。
    expect(isHistoryOnlyPluginRow(empty)).toBe(true);
    expect(isHistoryOnlyPluginRow({ ...empty, phase: "excluded" })).toBe(true);
    expect(isHistoryOnlyPluginRow({ ...empty, phase: "never-participated" }))
      .toBe(true);
    // 任一侧还有东西就不算历史残留：本地能管、云端能清。
    expect(isHistoryOnlyPluginRow({ ...empty, local: true })).toBe(false);
    expect(isHistoryOnlyPluginRow({ ...empty, remote: true })).toBe(false);
    expect(isHistoryOnlyPluginRow({ ...empty, dataRemotely: true })).toBe(false);
    // 远端证据不可信时「云端没有」只是未知，不能据此断言。
    expect(isHistoryOnlyPluginRow({ ...empty, remoteInventoryTrusted: false }))
      .toBe(false);
    // 进行中或阻断的相位还有后续动作。
    for (const phase of [
      "join-requested",
      "restoring",
      "participating",
      "exit-requested",
      "blocked",
    ] as const) {
      expect(isHistoryOnlyPluginRow({ ...empty, phase })).toBe(false);
    }
  });

  it("hides history-only rows behind the same row gate as cleaned rows", () => {
    const noMarkers = new Set<string>();
    expect(isCommunityPluginRowHidden({
      column: "files",
      item: { id: "obsidian-memos", local: false, historyOnly: true },
      cleanedPluginIds: noMarkers,
    })).toBe(true);
    // 两个列表同一口径：数据页也不列这条行。
    expect(isCommunityPluginRowHidden({
      column: "data",
      item: { id: "obsidian-memos", local: false, historyOnly: true },
      cleanedPluginIds: noMarkers,
    })).toBe(true);
    // 云端仍有包的形状（F47）保持可见，垃圾桶照旧。
    expect(isCommunityPluginRowHidden({
      column: "files",
      item: { id: "calendar", local: false },
      cleanedPluginIds: noMarkers,
    })).toBe(false);
    // 既有清理标记规则经同一道门继续生效。
    expect(isCommunityPluginRowHidden({
      column: "files",
      item: { id: "calendar", local: false },
      cleanedPluginIds: new Set(["calendar"]),
    })).toBe(true);
  });

  it("keeps rows that only survive as device history out of the plugin list", () => {
    const historyOnlyItem: CommunityPluginInventoryItem = {
      id: "obsidian-memos",
      name: "obsidian-memos",
      version: null,
      local: false,
      remote: false,
      dataLocally: false,
      dataRemotely: false,
      desktopOnly: false,
      manifestIssue: false,
      historyOnly: true,
    };
    const remoteOnlyItem: CommunityPluginInventoryItem = {
      ...historyOnlyItem,
      id: "calendar",
      remote: true,
    };
    delete (remoteOnlyItem as { historyOnly?: true }).historyOnly;
    const render = (item: CommunityPluginInventoryItem) => {
      const modal = Object.create(ConfigSyncModal.prototype) as ConfigSyncModal;
      const createEl = vi.fn(() => ({}));
      const renderPluginRow = vi.fn();
      Object.assign(modal as object, {
        plugin: { i18n: { t: (key: string) => key } },
        inventory: [item],
        cleanedPluginIds: new Set<string>(),
        getManagerColumn: () => "files",
        listScrollEl: {
          scrollTop: 0,
          empty: vi.fn(),
          createEl,
          createDiv: vi.fn(() => ({})),
        },
        managerTitleChipEl: null,
        searchQuery: "",
        remoteInventoryAvailable: true,
        inventoryLoading: false,
        inventoryLoadFailed: false,
        renderPluginRow,
      });
      (modal as unknown as { renderPluginListArea(): void })
        .renderPluginListArea();
      return { renderPluginRow, createEl };
    };

    const history = render(historyOnlyItem);
    expect(history.renderPluginRow).not.toHaveBeenCalled();
    expect(history.createEl).toHaveBeenCalledWith(
      "p",
      expect.objectContaining({
        cls: expect.stringContaining("easy-sync-plugin-list-message"),
      }),
    );
    // 反向对照：云端仍有包的行照旧渲染。
    expect(render(remoteOnlyItem).renderPluginRow).toHaveBeenCalledOnce();
  });

  it("refreshes the range-independent remote catalog only when the plugin manager opens", () => {
    const source = readSourceFile("src/ui/config-sync-modal.ts");
    // 收窄：刷新调用只该出现在那个"只跑一次"的刷新函数体里；先后关系是
    // 位置事实（定义顺序），按整文件判读。
    const refreshOnce = functionBody(source, "private refreshRemoteCatalogOnce(): void");

    expect(refreshOnce).toContain("refreshCommunityPluginRemoteCatalog");
    expect(source.indexOf("refreshCommunityPluginRemoteCatalog"))
      .toBeGreaterThan(source.indexOf("openCommunityPluginManager("));
  });

  it("subscribes an open scope modal to community inventory revisions and unsubscribes on close", () => {
    let onRevision: ((revision: number) => void) | undefined;
    const unsubscribe = vi.fn();
    const modal = Object.create(ConfigSyncModal.prototype) as ConfigSyncModal;
    const handleRevision = vi.fn();
    Object.assign(modal as object, {
      plugin: {
        i18n: { t: (key: string) => key },
        flushPendingCommunityPluginJoinSync: vi.fn(),
        onCommunityPluginInventoryRevision: vi.fn(
          (listener: (revision: number) => void) => {
            onRevision = listener;
            return unsubscribe;
          },
        ),
      },
      initialView: "scope",
      destroyed: true,
      loadGeneration: 0,
      modalEl: { addClass: vi.fn() },
      contentEl: {
        empty: vi.fn(),
        setAttribute: vi.fn(),
        focus: vi.fn(),
      },
      settingsUpdateQueue: { whenIdle: vi.fn() },
      renderScope: vi.fn(),
      handleCommunityPluginInventoryRevision: handleRevision,
    });

    modal.onOpen();
    expect(onRevision).toBeTypeOf("function");
    onRevision?.(4);
    expect(handleRevision).toHaveBeenCalledWith(4);

    modal.onClose();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("freshly reloads and rerenders an open community plugin manager after a revision", async () => {
    const nextInventory = [{
      id: "calendar",
      name: "Calendar",
      version: null,
      local: false,
      remote: true,
      dataLocally: false,
      dataRemotely: false,
      desktopOnly: false,
      manifestIssue: false,
    }];
    const renderPluginListArea = vi.fn();
    const modal = Object.create(ConfigSyncModal.prototype) as ConfigSyncModal;
    Object.assign(modal as object, {
      plugin: {
        getCommunityPluginInventory: vi.fn().mockResolvedValue(nextInventory),
        hasTrustedCommunityPluginRemoteInventory: vi.fn().mockResolvedValue(true),
        getCommunityPluginEnablementDecisionSnapshot: vi.fn().mockResolvedValue({
          revision: "",
          decisions: [],
        }),
      },
      view: "community-plugin-files",
      inventory: [],
      pendingDecisions: [],
      remoteInventoryAvailable: false,
      inventoryLoading: false,
      inventoryLoadFailed: false,
      destroyed: false,
      loadGeneration: 5,
      renderPluginListArea,
    });

    await (modal as unknown as {
      reloadCommunityPluginManager(
        column: "files" | "data",
        generation: number,
      ): Promise<void>;
    }).reloadCommunityPluginManager("files", 5);

    expect((modal as unknown as { inventory: unknown[] }).inventory)
      .toEqual(nextInventory);
    expect((modal as unknown as { remoteInventoryAvailable: boolean })
      .remoteInventoryAvailable).toBe(true);
    expect(renderPluginListArea).toHaveBeenCalled();
  });

  it("keeps a populated plugin list mounted while a background revision reload is pending", async () => {
    let releaseInventory!: (inventory: unknown[]) => void;
    const inventoryPromise = new Promise<unknown[]>((resolve) => {
      releaseInventory = resolve;
    });
    const renderPluginListArea = vi.fn();
    const modal = Object.create(ConfigSyncModal.prototype) as ConfigSyncModal;
    Object.assign(modal as object, {
      plugin: {
        getCommunityPluginInventory: vi.fn(() => inventoryPromise),
        hasTrustedCommunityPluginRemoteInventory: vi.fn().mockResolvedValue(true),
        getCommunityPluginEnablementDecisionSnapshot: vi.fn().mockResolvedValue({
          revision: "",
          decisions: [],
        }),
      },
      view: "community-plugin-files",
      inventory: [{ id: "calendar" }],
      pendingDecisions: [],
      remoteInventoryAvailable: true,
      inventoryLoading: false,
      inventoryLoadFailed: false,
      destroyed: false,
      loadGeneration: 6,
      renderPluginListArea,
      focusPendingDecisionIfRequested: vi.fn(),
    });

    const reload = (modal as unknown as {
      reloadCommunityPluginManager(
        column: "files" | "data",
        generation: number,
      ): Promise<void>;
    }).reloadCommunityPluginManager("files", 6);

    await Promise.resolve();
    expect(renderPluginListArea).not.toHaveBeenCalled();

    releaseInventory([{ id: "calendar" }, { id: "dataview" }]);
    await reload;
    expect(renderPluginListArea).toHaveBeenCalledOnce();
  });

  it("does not clear a populated plugin list when a queued row update settles during background loading", async () => {
    let releaseCommit!: () => void;
    const commit = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    const listScrollEl = {
      scrollTop: 480,
      empty: vi.fn(() => {
        listScrollEl.scrollTop = 0;
      }),
      createEl: vi.fn(),
    };
    const modal = Object.create(ConfigSyncModal.prototype) as ConfigSyncModal;
    Object.assign(modal as object, {
      plugin: { i18n: { t: (key: string) => key } },
      view: "community-plugin-files",
      inventory: [{ id: "calendar" }],
      inventoryLoading: true,
      listScrollEl,
      destroyed: false,
      busyPluginRows: new Set<string>(),
      pendingPluginValues: new Map<string, boolean>(),
      settingsUpdateQueue: {
        enqueue: vi.fn(async (task: () => Promise<void>) => await task()),
      },
      showSyncPathSettingsError: vi.fn(),
    });

    (modal as unknown as {
      queueSelectionUpdate(
        rowKey: string,
        pendingValue: boolean,
        commit: () => Promise<void>,
      ): void;
    }).queueSelectionUpdate("files:calendar", true, () => commit);

    expect(listScrollEl.empty).not.toHaveBeenCalled();
    expect(listScrollEl.scrollTop).toBe(480);

    releaseCommit();
    await vi.waitFor(() => {
      expect((modal as unknown as { busyPluginRows: Set<string> })
        .busyPluginRows.size).toBe(0);
    });
    expect(listScrollEl.empty).not.toHaveBeenCalled();
    expect(listScrollEl.scrollTop).toBe(480);
  });

  it("coalesces a burst of inventory revisions into one in-flight load and one follow-up", async () => {
    let releaseFirst!: (inventory: unknown[]) => void;
    const firstInventory = new Promise<unknown[]>((resolve) => {
      releaseFirst = resolve;
    });
    const getCommunityPluginInventory = vi.fn()
      .mockImplementationOnce(() => firstInventory)
      .mockResolvedValue([]);
    const modal = Object.create(ConfigSyncModal.prototype) as ConfigSyncModal;
    Object.assign(modal as object, {
      plugin: {
        getCommunityPluginInventory,
        hasTrustedCommunityPluginRemoteInventory: vi.fn().mockResolvedValue(true),
        getCommunityPluginEnablementDecisionSnapshot: vi.fn().mockResolvedValue({
          revision: "",
          decisions: [],
        }),
      },
      view: "community-plugin-files",
      inventory: [],
      pendingDecisions: [],
      remoteInventoryAvailable: false,
      inventoryLoading: false,
      inventoryLoadFailed: false,
      inventoryRevisionRefreshRunning: false,
      inventoryRevisionRefreshPending: false,
      destroyed: false,
      loadGeneration: 0,
      renderPluginListArea: vi.fn(),
      focusPendingDecisionIfRequested: vi.fn(),
    });
    const handleRevision = (modal as unknown as {
      handleCommunityPluginInventoryRevision: (revision: number) => void;
    }).handleCommunityPluginInventoryRevision.bind(modal);

    handleRevision(1);
    handleRevision(2);
    handleRevision(3);
    expect(getCommunityPluginInventory).toHaveBeenCalledOnce();

    releaseFirst([]);
    await vi.waitFor(() => {
      expect(getCommunityPluginInventory).toHaveBeenCalledTimes(2);
    });
    await vi.waitFor(() => {
      expect((modal as unknown as {
        inventoryRevisionRefreshRunning: boolean;
      }).inventoryRevisionRefreshRunning).toBe(false);
    });
    expect(getCommunityPluginInventory).toHaveBeenCalledTimes(2);
  });

  it("falls back to the distinguishable plugin id when no trusted display name exists", () => {
    const modal = Object.create(ConfigSyncModal.prototype) as ConfigSyncModal;
    Object.assign(modal as object, {
      plugin: {
        i18n: { t: (key: string) => key },
      },
    });

    const resolveDisplayName = (modal as unknown as {
      getCommunityPluginDisplayName(
        item: { id: string; name: string | null },
      ): string;
    }).getCommunityPluginDisplayName.bind(modal);

    expect(resolveDisplayName({ id: "calendar", name: "Calendar" }))
      .toBe("Calendar");
    expect(resolveDisplayName({ id: "calendar", name: null }))
      .toBe("calendar");
  });

  it("keeps the community plugin manager header compact and native", () => {
    const source = readSourceFile("src/ui/config-sync-modal.ts");
    const styles = readSourceFile("styles.css");

    expect(source).toContain("new SearchComponent(this.contentEl)");
    expect(source).toContain(
      '.setPlaceholder(t("settings.communityPlugins.search"))',
    );
    expect(source).not.toContain(".addSearch((search) =>");
    expect(source).not.toContain("easy-sync-plugin-manager-intro");
    expect(source).not.toContain("settings.communityPlugins.files.intro");
    expect(source).not.toContain("settings.communityPlugins.data.intro");
    expect(source).not.toContain("remoteInventoryNoteEl");
    expect(source).not.toContain(
      '"settings.communityPlugins.remoteUnavailable"',
    );
    expect(source).not.toContain("easy-sync-plugin-search-row");
    expect(source).not.toContain("easy-sync-plugin-search-setting");
    expect(source).not.toContain('"easy-sync-plugin-meta"');
    expect(source).not.toContain("is-restricted");
    expect(source).not.toContain(
      '"settings.communityPlugins.status.dataFound"',
    );
    expect(source).not.toContain(
      '"settings.communityPlugins.status.pluginNotSelected"',
    );
    expect(styles).toContain(".easy-sync-plugin-search");
    expect(styles).toContain("margin-inline: var(--size-4-2)");
    expect(styles).toMatch(
      /body:not\(\.is-mobile\) \.easy-sync-plugin-search\s*\{[^}]*margin-block-start:\s*var\(--size-4-2\)/s,
    );
    expect(styles).not.toContain(".easy-sync-plugin-manager-intro");
    expect(styles).not.toContain(".easy-sync-plugin-search-setting");
    expect(styles).not.toContain(".easy-sync-plugin-remote-note");
    expect(styles).not.toContain(".easy-sync-plugin-meta");
    expect(styles).not.toContain(".easy-sync-plugin-row.is-restricted");
    const pluginNameStyle = styles.match(
      /\.easy-sync-plugin-name\s*\{(?<body>[^}]*)\}/,
    )?.groups?.body ?? "";
    expect(pluginNameStyle).toContain("font-weight: var(--font-normal)");
    expect(pluginNameStyle).not.toContain("font-weight: var(--font-semibold)");
  });

  it("uses the approved community plugin terms and concise descriptions", () => {
    expect(zhCN["settings.syncBookmarks.name"]).toBe("书签");
    expect(zhCN["settings.syncBookmarks.desc"]).toBe(
      "同步 Obsidian 书签列表（bookmarks.json）。",
    );
    expect(zhCN["settings.syncPluginFiles.name"]).toBe("EasySync 自同步");
    // 2026-12-18 用户原句定稿：「同步更新」不限定上传或下载方向；
    // 不再列三件套文件名，也不再写关闭后的上传／接收后果。
    expect(zhCN["settings.syncPluginFiles.desc"]).toBe(
      "同步 EasySync 的更新，不包括设置数据。",
    );
    expect(en["settings.syncPluginFiles.desc"]).toBe(
      "Sync EasySync updates, but not its settings data.",
    );
    const configSource = readSourceFile("src/ui/config-sync-modal.ts");
    // Self-sync is a device-local switch again (default on): the row sits
    // directly above the core-plugin switch; the community-plugin pair leads
    // the list.
    expect(configSource.indexOf('"settings.syncPluginData"')).toBeLessThan(
      configSource.indexOf('key: "settings.syncPluginFiles"'),
    );
    expect(configSource.indexOf('key: "settings.syncPluginFiles"')).toBeLessThan(
      configSource.indexOf('key: "settings.syncCorePlugins"'),
    );
    // The scope guidance must stay above every switch it explains.
    expect(configSource.indexOf('t("settings.syncScope.intro")')).toBeLessThan(
      configSource.indexOf('"settings.syncCommunityPlugins"'),
    );
    expect(configSource.indexOf('"settings.syncCommunityPlugins"')).toBeLessThan(
      configSource.indexOf('"settings.syncPluginData"'),
    );
    expect(configSource.indexOf('"settings.syncPluginData"')).toBeLessThan(
      configSource.indexOf('key: "settings.syncCorePlugins"'),
    );
    expect(configSource.indexOf('key: "settings.syncCorePlugins"')).toBeLessThan(
      configSource.indexOf('key: "settings.syncEditor"'),
    );
    expect(configSource.indexOf('key: "settings.syncHotkeys"')).toBeLessThan(
      configSource.indexOf('key: "settings.syncBookmarks"'),
    );
    expect(zhCN["settings.syncCommunityPlugins.name"]).toBe("社区插件");
    expect(zhCN["settings.syncPluginData.name"]).toBe("社区插件数据");
    expect(zhCN["settings.syncCommunityPlugins.desc"]).toBe(
      "同步插件本体（main.js、manifest.json、styles.css），不包含启用状态、插件设置及缓存数据。",
    );
    expect(en["settings.syncCommunityPlugins.desc"]).toBe(
      "Sync the plugin itself (main.js, manifest.json, styles.css); enabled state, plugin settings, and cached data are not included.",
    );
    expect(zhCN["settings.syncPluginData.desc"]).toBe(
      "同步所选插件的设置（data.json）。开启此项的设备共用一份设置，任一设备的修改都会替换其他设备上的设置；需按设备区分的插件请勿纳入。",
    );
    expect(en["settings.syncPluginData.desc"]).toBe(
      "Sync settings for selected plugins (data.json). Devices with this on share one copy, so a change on any device replaces the settings on the others; leave out plugins that need per-device settings.",
    );
    expect(zhCN["settings.communityPlugins.data.toggleAria"]).toBe(
      "为“{plugin}”开启数据同步",
    );
    expect(zhCN["settings.communityPlugins.data.restrictedAria"]).toBe(
      "为“{plugin}”开启数据同步；确认时会同时开启插件本体",
    );
    expect(zhCN["settings.communityPlugins.data.experimentalConfirmTitle"]).toBe(
      "开启社区插件数据同步？",
    );
    expect(zhCN["settings.communityPlugins.data.experimentalBulkStep.shared"]).toBe(
      "开启此项的设备共用一份插件设置。",
    );
    expect(zhCN["settings.communityPlugins.data.experimentalBulkStep.replace"]).toBe(
      "任何设备的修改，都会替换其他设备上的设置。",
    );
    expect(en["settings.communityPlugins.data.experimentalBulkStep.shared"]).toBe(
      "Devices with this on share one copy of plugin settings.",
    );
    expect(en["settings.communityPlugins.data.experimentalBulkStep.replace"]).toBe(
      "A change on any device replaces the settings on the others.",
    );
    expect(zhCN["settings.communityPlugins.data.experimentalBulkStep.conflict"]).toBe(
      "两台设备同时修改会冲突，只能整份二选一；另一边的修改会丢失。",
    );
    expect(zhCN["settings.communityPlugins.data.experimentalItemMessage"]).toBe(
      "开启后，“{plugin}”的设置会在设备间同步，开启此项的设备共用一份设置；任一设备的修改会替换其他设备上的设置，无法按设备保留不同设置。",
    );
    expect(zhCN["settings.communityPlugins.data.experimentalItemWithFilesMessage"]).toBe(
      "这会同时开启“{plugin}”的插件本体和数据同步。该插件的设置会在设备间同步，开启此项的设备共用一份设置，任一设备的修改会替换其他设备上的设置。",
    );
    expect(zhCN["settings.communityPlugins.data.experimentalConfirm"]).toBe(
      "了解并开启",
    );
    expect(zhCN["settings.communityPlugins.data.experimentalWarning"]).toBe(
      "请先备份各设备上的插件设置。",
    );
    expect(zhCN["settings.communityPlugins.manage.files"]).toBe(
      "管理社区插件",
    );
    expect(zhCN["settings.communityPlugins.manage.data"]).toBe(
      "管理社区插件数据",
    );
    expect(zhCN["settings.communityPlugins.selectionSummary"]).toBe(
      "同步：{enabled}/{total}",
    );
    expect(en["settings.communityPlugins.manage.files"]).toBe(
      "Manage community plugins",
    );
    expect(en["settings.communityPlugins.manage.data"]).toBe(
      "Manage community plugin data",
    );
    expect(en["settings.communityPlugins.selectionSummary"]).toBe(
      "Syncing: {enabled}/{total}",
    );
    expect(en["settings.communityPlugins.data.experimentalConfirm"]).toBe(
      "I understand — turn it on",
    );
    expect(zhCN["settings.communityPlugins.status.localOnly"]).toBe(
      "插件仅本机有",
    );
    expect(zhCN["settings.communityPlugins.status.remoteOnly"]).toBe(
      "插件仅云端有",
    );
    expect(zhCN["settings.communityPlugins.status.dataMissing"]).toBe(
      "未发现 data.json",
    );
    expect(zhCN["settings.communityPlugins.status.desktopOnly"]).toBe(
      "仅桌面可用",
    );
    expect(zhCN["settings.communityPlugins.status.manifestIssue"]).toBe(
      "本机插件文件缺失或损坏，请重新安装",
    );
    expect(en["settings.communityPlugins.status.localOnly"]).toBe(
      "Plugin files only on this device",
    );
    expect(en["settings.communityPlugins.status.remoteOnly"]).toBe(
      "Plugin files only in the cloud",
    );
    expect(en["settings.communityPlugins.status.dataMissing"]).toBe(
      "No data.json found",
    );
    expect(en["settings.communityPlugins.status.desktopOnly"]).toBe(
      "Only works on desktop",
    );
    expect(en["settings.communityPlugins.status.manifestIssue"]).toBe(
      "Local plugin files are missing or damaged — reinstall the plugin",
    );
  });

  it("omits the status line for historical rows with no bundle on either side", () => {
    const modal = Object.create(ConfigSyncModal.prototype) as ConfigSyncModal;
    Object.assign(modal as object, {
      plugin: { i18n: { t: (key: string) => key } },
    });
    const status = (modal as unknown as {
      describeInventoryItem(
        item: Record<string, unknown>,
        column: "files",
      ): string | null;
    }).describeInventoryItem({
      id: "calendar",
      name: "Calendar",
      local: false,
      remote: false,
      dataLocally: false,
      dataRemotely: false,
      desktopOnly: false,
      manifestIssue: false,
      participationPhase: undefined,
    }, "files");
    expect(status).toBeNull();
  });

  it("keeps sync exclusion copy device-local and non-destructive in both locales", () => {
    expect(zhCN["settings.syncScope.name"]).toBe("同步范围");
    // 2026-12-18 用户精简定稿：其余四条规则句依靠所在页面的 UI 语境省去主语
    // 与通用前提，只保留本句独自承责的规则；⚙ 仍须写明「下方」（句内图标不可点）。
    expect(zhCN["settings.syncContent.intro"]).toBe(
      "其他设备同样开启后才会相互同步。",
    );
    expect(en["settings.syncContent.intro"]).toBe(
      "Sync starts only once your other devices enable these settings too.",
    );
    expect(zhCN["settings.syncScope.intro"]).toBe(
      "其他设备也开启后才会相互同步。点击下方 ⚙ 可逐个选择要同步的插件。",
    );
    expect(en["settings.syncScope.intro"]).toBe(
      "Sync starts only once your other devices enable it too. Click the gear below to choose, plugin by plugin, which ones take part in sync.",
    );
    // 自动同步规则句（2026-12-18 精简定稿）：页面语境承担对象；保留 0 值语义 +
    // 暂停后不会自动恢复。
    expect(zhCN["settings.autoSync.intro"]).toBe(
      "拖到最左端（归零）即可关闭。暂停后不会自动恢复，需手动同步一次。",
    );
    expect(en["settings.autoSync.intro"]).toBe(
      "Drag to the far left (zero) to turn it off. Once paused, it won’t resume on its own; one manual sync is needed.",
    );
    // 整包冲突行（用户 2026-09-23 定稿）：标题只用品牌名，原因句问「保留哪一份」。
    expect(zhCN["syncView.selfBundleReview.title"]).toBe("EasySync");
    expect(zhCN["syncView.selfBundleReview.conflictSummary"]).toBe(
      "本插件与云端版本冲突，保留哪一份？",
    );
    expect(en["syncView.selfBundleReview.title"]).toBe("EasySync");
    expect(en["syncView.selfBundleReview.conflictSummary"]).toBe(
      "This plugin’s local copy and its cloud version conflict. Which do you want to keep?",
    );
    // 弹框顶部说明在手机上会被宿主的内容列向 flex 挤成 0 高：现役弹框用同一类
    // 保住自己的盒子，样式里有对应规则（<1.13 三弹框轨道已退场）。
    expect(readSourceFile("src/ui/config-sync-modal.ts")).toContain(
      "setting-item-description easy-sync-modal-intro",
    );
    expect(readSourceFile("styles.css")).toMatch(
      /\.easy-sync-modal-intro\s*\{[^}]*flex:\s*0 0 auto/s,
    );
    expect(en["settings.syncScope.name"]).toBe("Sync scope");
    // 2026-12-18 用户定稿：规则句先说以下内容不参与同步与文件列表 ⊘ 的含义，
    // 两项名称与说明在各自行内讲清；文件夹项说明「整个文件夹及其内容」。
    // 同日尾括注统一为「仅在本设备生效」，排除句换新 ruleId。
    expect(zhCN["settings.syncExclusion.intro"]).toBe(
      "以下内容不参与同步，文件列表中带 ⊘ 图标表示不同步。（仅在本设备生效）",
    );
    expect(zhCN["settings.syncExclusion.folders.name"]).toBe("不同步的文件夹");
    expect(zhCN["settings.syncExclusion.folders.desc"]).toBe(
      "整个文件夹及其内容均不同步。",
    );
    expect(zhCN["settings.syncExclusion.empty"]).toBe("尚未添加文件夹。");
    expect(zhCN["settings.maxFileSize.name"]).toBe("不同步的大文件");
    expect(zhCN["settings.maxFileSize.desc"]).toBe(
      "普通文件（笔记、附件等）超过 {size} 时不同步；插件与配置文件不受此限制。选择“不限”则不限制文件大小。",
    );
    expect(zhCN["settings.maxFileSize.descUnlimited"]).toBe("尚未设置。");
    expect(en["settings.syncExclusion.intro"]).toBe(
      "The following items don’t take part in sync. A ⊘ in the file list means an item isn’t synced. (This device only.)",
    );
    expect(en["settings.syncExclusion.folders.desc"]).toBe(
      "The whole folder and everything inside it don’t sync.",
    );
    expect(en["settings.syncExclusion.empty"]).toBe("No folders added.");
    expect(en["settings.maxFileSize.name"]).toBe("Large files not synced");
    expect(en["settings.maxFileSize.desc"]).toBe(
      "Ordinary files (notes, attachments, etc.) larger than {size} won’t sync; plugins and configuration files are not affected. Choose “Unlimited” for no file size limit.",
    );
    expect(en["settings.maxFileSize.descUnlimited"]).toBe("No limit set.");
    expect(zhCN["settings.syncExclusion.markLargeFile"]).toBe("超过大小上限，不同步");
    expect(en["settings.syncExclusion.markLargeFile"]).toBe(
      "Over the size limit; not synced",
    );
    expect(zhCN["cloudOnly.status.releasedSizeExcluded"]).toBe(
      "仅云端：本机已释放；超过大小上限",
    );
    expect(en["cloudOnly.status.releasedSizeExcluded"]).toBe(
      "Cloud only (released on this device); over the size limit",
    );
    expect(zhCN["cloudOnly.detail.sizeExcludedHint"]).toBe(
      "这个文件超过了大小上限，不参与同步。下载只恢复到本机，不会参与同步。",
    );
    expect(en["cloudOnly.detail.sizeExcludedHint"]).toBe(
      "This file is over the size limit, so it is not synced. Downloading restores it to this device only; it will not be synced.",
    );
  });

  it("keeps the plan alert single-purpose after the login notice is removed", () => {
    const mainSource = readSourceFile("src/main.ts");
    const entrySource = readSourceFile("src/ui/auth-entry-flow.ts");
    const alertSource = readSourceFile("src/ui/confirm-modal.ts");

    // The login-gate notice ("登录前须知") and the method-chooser lead line
    // were removed entirely in 2026-08-28 (full content archived in the dev
    // log `20260828-003740`); the first plan alert stays single-purpose
    // (plan generated → review in the sidebar). The quiet-period guidance
    // appended 2026-09-15 (issue #18 round) is part of that single purpose.
    expect(entrySource).not.toContain("AuthLoginNoticeModal");
    expect(entrySource).not.toContain("auth.notice");
    expect(entrySource).not.toContain("method.lead");
    expect(mainSource).not.toContain("syncPlan.firstUseUsage");
    expect(mainSource).not.toContain("syncPlan.firstUseSafety");
    expect(zhCN["syncPlan.readyMessage"]).toBe(
      "同步计划已生成，请在侧边栏查看详情并确认执行。确认前请尽量避免改动文件；期间如有改动，计划会重新生成，需要重新确认。",
    );
    expect(alertSource).toContain("for (const message of this.messages)");
  });

  it("renders every first-use message in the existing plan alert", () => {
    const paragraphs: string[] = [];
    const onViewPlan = vi.fn();
    const close = vi.fn();
    let click: (() => void) | undefined;
    const modal = Object.create(SyncPlanAlertModal.prototype) as SyncPlanAlertModal;
    Object.assign(modal as object, {
      title: "同步计划就绪",
      messages: ["计划说明", "使用建议", "数据安全"],
      buttonLabel: "查看计划",
      onViewPlan,
      close,
      setTitle: vi.fn(),
      modalEl: { addClass: vi.fn() },
      contentEl: {
        empty: vi.fn(),
        createEl: (_tag: string, options: { text: string }) => {
          paragraphs.push(options.text);
          return {};
        },
        createDiv: () => ({
          createEl: () => ({
            addEventListener: (_event: string, handler: () => void) => {
              click = handler;
            },
          }),
        }),
      },
    });

    modal.onOpen();
    expect(paragraphs).toEqual(["计划说明", "使用建议", "数据安全"]);
    click?.();
    expect(onViewPlan).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it("keeps the sync mode hints and the local-only row copy directional", () => {
    // 模式行两条说明句（2026-10-12 末轮定稿）：单向＝云端的修改与删除会同步到
    // 本机、本机不再主动上传（"不再主动向云端上传"是用户点名的核心点）；
    // 双向句不变。
    expect(zhCN["settings.syncMode.hint.oneway"]).toBe(
      "云端的修改与删除会同步到本机；本机不再主动向云端上传笔记与附件。",
    );
    expect(en["settings.syncMode.hint.oneway"]).toBe(
      "Cloud changes and deletions are synced down to this device; this device no longer uploads notes or attachments to the cloud automatically.",
    );
    expect(zhCN["settings.syncMode.hint.twoway"]).toBe(
      "本机和云端的改动会互相同步。",
    );
    expect(en["settings.syncMode.hint.twoway"]).toBe(
      "Changes here and in the cloud sync to each other.",
    );
    // 副本文件名标签（copyLabel＝设备中立）与新建 chip 不变；改动 chip 随末轮
    // 改「本机修改」，与开启弹框的"本机修改／本机新建"成对。
    expect(zhCN["syncView.localOnly.copyLabel"]).toBe("副本");
    expect(en["syncView.localOnly.copyLabel"]).toBe("Copy");
    expect(zhCN["syncView.localOnly.chip.edited"]).toBe("本机修改");
    expect(zhCN["syncView.localOnly.chip.created"]).toBe("本机新建");
    // 逐条行说明句（2026-10-12 末轮定稿）：只有改动类有一句"这份副本里是什么"；
    // 新建类不写说明句（键已退场，渲染侧按类条件挂载）。
    expect(zhCN["syncView.localOnly.reason.edited"]).toBe(
      "本机修改已存入此副本。",
    );
  });

  it("keeps automatic handling copy directional and condition-accurate", () => {
    // 2026-12-18 精简定稿：条件由下方各项交代；保留「开启＝预先授权，拿不准会停」与时机句。
    expect(zhCN["settings.automaticHandling.intro"]).toBe(
      "开启后自动处理，不再逐次确认；无法安全判断时会停下询问。从下一次同步起生效，不会立即改动文件。",
    );
    expect(en["settings.automaticHandling.intro"]).toBe(
      "When on, cases are handled automatically without asking each time; if the outcome cannot be judged safe, EasySync stops and asks. Changes take effect from the next sync and do not modify files immediately.",
    );
    expect(zhCN["settings.automaticHandling.autoDeleteLocalFiles.name"]).toBe(
      "将云端删除同步到本机",
    );
    expect(zhCN["settings.automaticHandling.autoDeleteLocalFiles.desc"]).toBe(
      "云端文件已删除且本机自上次同步后未修改时，删除本机对应文件。EasySync 不保留额外副本。",
    );
    expect(zhCN["settings.automaticHandling.mergeNonOverlappingText.name"]).toBe(
      "合并不重叠的文本修改",
    );
    expect(zhCN["settings.automaticHandling.mergeNonOverlappingText.desc"]).toBe(
      "本机和云端修改同一份已同步文本、且修改内容互不重叠时，将两边修改合并并同步到两端；无法安全合并时留待手动处理。",
    );
    expect(en["settings.automaticHandling.autoDeleteLocalFiles.name"]).toBe(
      "Apply cloud deletions locally",
    );
    expect(en["settings.automaticHandling.autoDeleteLocalFiles.desc"]).toContain(
      "delete the corresponding local file",
    );
    expect(en["settings.automaticHandling.mergeNonOverlappingText.name"]).toBe(
      "Merge non-overlapping text changes",
    );
    expect(en["settings.automaticHandling.mergeNonOverlappingText.desc"]).toContain(
      "non-overlapping changes",
    );
    expect(en["settings.automaticHandling.mergeNonOverlappingText.desc"]).toContain(
      "leave them for manual handling",
    );
  });

  it("keeps the unified settings terms and diagnostic-report action wording", () => {
    // 2026-12-18 用户逐条同意：成熟度统一用「实验性」，核心插件不混叫内置插件，
    // 局域网加速直接点名 Obsidian；WebDAV 根路径占用统一说仓库。
    expect(zhCN["settings.webdav.connection.name"]).toBe("WebDAV（实验性）");
    expect(zhCN["cloudChoice.webdav.name"]).toBe("WebDAV（实验性）");
    expect(zhCN["settings.syncCorePlugins.desc"]).toBe(
      "同步核心插件的启用状态（core-plugins.json）。核心插件由 Obsidian 自带，无独立代码文件。",
    );
    expect(en["settings.syncCorePlugins.desc"]).toBe(
      "Sync which core plugins are enabled (core-plugins.json). Core plugins are part of Obsidian and have no separate code files.",
    );
    expect(zhCN["settings.webdav.rootPrefix.otherVault"]).toBe(
      "这个文件夹已被另一个仓库使用。请换一个文件夹。",
    );
    expect(zhCN["settings.webdav.rootPrefix.takeoverRequired"]).toContain(
      "不会接管",
    );
    expect(zhCN["settings.webdav.rootPrefix.unverifiable"]).toContain(
      "配置尚未保存",
    );
    expect(en["settings.webdav.rootPrefix.takeoverRequired"]).toContain(
      "will not take it over",
    );
    expect(en["settings.webdav.rootPrefix.unverifiable"]).toContain(
      "was not saved",
    );
    expect(zhCN["settings.lanAcceleration.desc"]).toContain(
      "达到触发大小的文件通过局域网传输",
    );
    expect(zhCN["settings.lanAcceleration.desc"]).toContain(
      "换网络或重启 Obsidian 后需要重新建立。",
    );
    // 设置页维护区按钮叫「生成报告」，全产品提示统一说「生成诊断报告」。
    expect(Object.values(zhCN).some((value) => value.includes("导出诊断报告"))).toBe(
      false,
    );
    expect(
      Object.values(en).some((value) =>
        /export(?:ing)? a diagnostic report/i.test(value)
      ),
    ).toBe(false);
  });
});

describe("settings save call sites", () => {
  it("wraps every settings save with rollback and a failure notice (C10-5 同形)", () => {
    // C10-5 同形缺口(账本 §七):saveSyncSettings 调用失败时必须回滚内存与控件并
    // 提示，而不是 unhandled rejection 且其后的 apply*/渲染被跳过。
    // 现役拆两处承接（2026-12-12 按页拆分后）：模式行在 src/ui/settings/sync-mode.ts，
    // 规则行在 src/ui/settings/rule-row.ts；诊断开关已随诊断日志常开移除（2026-12-29）。
    // 页面行（通知／滑条×2／启动后立即同步／自动处理×2／大文件排除／移动端状态图标）
    // 在 src/ui/settings-page-rows.ts。旧命令式轨道已退场；1.11.4–1.12.x 由回退渲染器复用定义树与行模块。
    const writeSourceFiles = [
      "src/ui/settings/sync-mode.ts",
      "src/ui/settings/rule-row.ts",
    ];
    const rowsSource = readSourceFile("src/ui/settings-page-rows.ts");
    const count = (text: string, needle: string) => text.split(needle).length - 1;
    const tabCount = (needle: string): number =>
      writeSourceFiles.reduce(
        (sum, file) => sum + count(readSourceFile(file), needle),
        0,
      );
    expect(tabCount("notice.settingsSaveFailed")).toBe(2);
    // 页面行现役 9 处：原 7 处＋S4 局域网加速开关/阈值 2 处。
    expect(count(rowsSource, "notice.settingsSaveFailed")).toBe(9);
    // 回滚语义：控件拨回上一值；自动处理开关按内存现值拨回（同义）。
    expect(tabCount(".setValue(previous)")).toBe(1);
    expect(count(rowsSource, ".setValue(previous)")).toBe(7);
    expect(rowsSource).toContain(
      "toggle.setValue(plugin.automaticHandlingPolicy[policyKey]);",
    );
  });

  it("restores the acknowledged rules through reset, not through a new row (2026-10-12 用户裁决)", () => {
    // 恢复出口＝「重置同步状态」本身：重置时清空「已读」记忆，规则随之全部重现；
    // 不新增行、不新增文案（源码守卫；行为随重置链由真机/回归覆盖）。
    const mainSource = readSourceFile("src/main.ts");
    const ruleRowSource = readSourceFile("src/ui/settings/rule-row.ts");
    expect(mainSource).toContain("this.acknowledgedRules = [];");
    expect(mainSource).not.toContain("restoreAcknowledgedSettingRules");
    expect(ruleRowSource).not.toContain("buildSettingRulesRestoreRow");
  });

  it("wraps the max-file-size persistence with rollback and a failure notice", () => {
    const source = readSourceFile("src/ui/settings-page-rows.ts");
    const persist = functionBody(source, "const persist = async (value: number)");
    expect(persist).toContain("notice.settingsSaveFailed");
    expect(persist).toContain("plugin.syncMaxFileSizeMb = previous");
    expect(persist).toContain("plugin.applyMaxFileSize()");
  });
});

describe("legacy host settings refresh and fallback", () => {
  function legacyPlugin(): EasySyncPlugin {
    return {
      app: {},
      register: vi.fn(),
      i18n: new I18n("zh-cn"),
      manifest: { minAppVersion: "1.11.4" },
      diag: { warn: vi.fn() },
    } as unknown as EasySyncPlugin;
  }

  function useLegacyHost(): void {
    vi.mocked(requireApiVersion).mockImplementation(
      (version) => version !== "1.13.0",
    );
  }

  afterEach(() => {
    vi.mocked(requireApiVersion).mockReset();
    vi.mocked(requireApiVersion).mockReturnValue(true);
    vi.restoreAllMocks();
  });

  it("keeps the translated fallback copy paired across locales", () => {
    expect(zhCN["settings.legacy.renderFailed.title"]).toBe("设置页未能显示");
    expect(zhCN["settings.legacy.renderFailed.desc"]).toContain("重启 Obsidian");
    expect(en["settings.legacy.renderFailed.title"]).toBe(
      "Settings page could not load",
    );
    expect(en["settings.legacy.renderFailed.desc"]).toContain("restart Obsidian");
  });

  it("shows a visible localized fallback when mounting the legacy settings tree fails", async () => {
    useLegacyHost();
    const plugin = legacyPlugin();
    const setName = vi.spyOn(Setting.prototype, "setName");
    const setDesc = vi.spyOn(Setting.prototype, "setDesc");
    const tab = createEasySyncSettingTab(plugin);
    vi.spyOn(tab, "getSettingDefinitions").mockImplementation(() => {
      throw new Error("legacy tree failed");
    });

    tab.display();

    await vi.waitFor(() => {
      expect(setName).toHaveBeenCalledWith(zhCN["settings.legacy.renderFailed.title"]);
      expect(setDesc).toHaveBeenCalledWith(zhCN["settings.legacy.renderFailed.desc"]);
    });
    expect(plugin.diag.warn).toHaveBeenCalledWith(
      "lifecycle",
      "failed to mount the legacy settings page",
      expect.any(Error),
    );
  });

  it("defers a legacy refresh from a focused text input until focus leaves", async () => {
    useLegacyHost();
    const plugin = legacyPlugin();
    const tab = createEasySyncSettingTab(plugin);
    const definitionsSpy = vi
      .spyOn(tab, "getSettingDefinitions")
      .mockReturnValue([]);
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const input = {
      tagName: "INPUT",
      type: "text",
      addEventListener(type: string, handler: (event: unknown) => void) {
        const handlers = listeners.get(type) ?? new Set();
        handlers.add(handler);
        listeners.set(type, handlers);
      },
      removeEventListener(type: string, handler: (event: unknown) => void) {
        listeners.get(type)?.delete(handler);
      },
    };
    let activeElement: unknown = input;
    const doc = {
      get activeElement() { return activeElement; },
      body: {},
    };
    Object.assign(tab.containerEl as unknown as Record<string, unknown>, {
      ownerDocument: doc,
      contains: (node: unknown) => node === activeElement,
    });

    tab.refreshSyncState();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(definitionsSpy).not.toHaveBeenCalled();
    expect(listeners.get("focusout")?.size ?? 0).toBe(1);

    activeElement = null;
    for (const handler of [...(listeners.get("focusout") ?? [])]) handler({});
    await vi.waitFor(() => {
      expect(definitionsSpy).toHaveBeenCalledTimes(1);
    });
  });

  it("redraws after a non-text control refresh and keeps scroll and control focus", async () => {
    useLegacyHost();
    const plugin = legacyPlugin();
    const tab = createEasySyncSettingTab(plugin);
    const definitionsSpy = vi
      .spyOn(tab, "getSettingDefinitions")
      .mockReturnValue([]);

    const oldButton = {
      tagName: "BUTTON",
      type: "button",
      focus: vi.fn(),
    } as unknown as HTMLElement & { focus: ReturnType<typeof vi.fn> };
    const oldRowName = { textContent: "局域网加速" };
    const oldRow = {
      querySelector: (selector: string) =>
        selector === ".setting-item-name" ? oldRowName : null,
      querySelectorAll: () => [oldButton],
    };
    Object.assign(oldButton as unknown as Record<string, unknown>, {
      closest: (selector: string) =>
        selector === ".setting-item" ? oldRow : null,
    });

    const nextButton = {
      tagName: "BUTTON",
      focus: vi.fn(),
    } as unknown as HTMLElement & { focus: ReturnType<typeof vi.fn> };
    const nextRowName = { textContent: "局域网加速" };
    const nextRow = {
      querySelector: (selector: string) =>
        selector === ".setting-item-name" ? nextRowName : null,
      querySelectorAll: () => [nextButton],
    };

    const container = tab.containerEl as unknown as Record<string, unknown>;
    const doc = { activeElement: oldButton, body: {} };
    let scrollTop = 420;
    Object.assign(container, {
      ownerDocument: doc,
      contains: (node: unknown) => node === oldButton,
      querySelectorAll: (selector: string) =>
        selector === ".setting-item" ? [nextRow] : [],
    });
    Object.defineProperty(container, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => { scrollTop = value; },
    });
    container.empty = () => {
      scrollTop = 0;
      return tab.containerEl;
    };

    tab.refreshSyncState();
    expect(definitionsSpy).not.toHaveBeenCalled();

    await vi.waitFor(() => {
      expect(definitionsSpy).toHaveBeenCalledTimes(1);
    });
    expect(scrollTop).toBe(420);
    expect(nextButton.focus).toHaveBeenCalledWith({ preventScroll: true });
  });
});
