import {
  Setting,
  SettingGroup,
  setIcon,
  type SettingDefinition,
  type SettingDefinitionGroup,
  type SettingDefinitionItem,
  type SettingDefinitionPage,
  type SettingDefinitionRender,
} from "obsidian";
import type { I18nFn } from "../confirm-modal";
import { makeRowActivatable } from "./row-activation";

/** Rows receive the same class as declarative rows so shared row-scoped CSS applies. */
const SETTINGS_ROW_CLASS = "easy-sync-settings-row";

type Cleanup = () => void;

type LegacyTreeOptions = {
  pageName: string | null;
  onOpenPage: (pageName: string) => void;
  onBack: () => void;
};

function isVisible(item: { visible?: boolean | (() => boolean) }): boolean {
  const visible = item.visible;
  return typeof visible === "function" ? visible() : visible !== false;
}

function isPage(item: SettingDefinitionItem): item is SettingDefinitionPage {
  return "type" in item && item.type === "page";
}

function isGroup(item: SettingDefinitionItem): item is SettingDefinitionGroup {
  return "type" in item && (item.type === "group" || item.type === "list");
}

function isRenderRow(item: SettingDefinition): item is SettingDefinitionRender {
  return "render" in item && typeof item.render === "function";
}

function findPage(
  items: SettingDefinitionItem[],
  pageName: string,
): SettingDefinitionPage | null {
  for (const item of items) {
    if (isPage(item) && item.name === pageName) return item;
    if (isGroup(item)) {
      const found = findPage(item.items ?? [], pageName);
      if (found) return found;
    }
  }
  return null;
}

function applyBaseFields(setting: Setting, item: SettingDefinition): void {
  setting.setName(item.name);
  if (item.desc !== undefined) setting.setDesc(item.desc);
}

function appendRenderRow(
  group: SettingGroup,
  item: SettingDefinition,
  cleanups: Cleanup[],
): void {
  group.addSetting((setting) => {
    setting.settingEl.addClass(SETTINGS_ROW_CLASS);
    applyBaseFields(setting, item);
    if (!isRenderRow(item)) return;
    const cleanup = item.render(setting, group);
    if (typeof cleanup === "function") cleanups.push(cleanup);
  });
}

function appendPageEntry(
  group: SettingGroup,
  page: SettingDefinitionPage,
  options: LegacyTreeOptions,
): void {
  group.addSetting((setting) => {
    setting.settingEl.addClass(SETTINGS_ROW_CLASS);
    applyBaseFields(setting, page);
    setting.controlEl.empty();
    const displayValue =
      typeof page.displayValue === "function"
        ? page.displayValue()
        : page.displayValue;
    if (displayValue) {
      setting.controlEl.createSpan({
        cls: "easy-sync-settings-legacy-value",
        text: displayValue,
      });
    }
    const chevron = setting.controlEl.createSpan({
      cls: "easy-sync-settings-row-chevron",
    });
    setIcon(chevron, "chevron-right");
    makeRowActivatable(
      setting.settingEl,
      () => options.onOpenPage(page.name),
      "link",
    );
  });
}

function appendItem(
  group: SettingGroup,
  item: SettingDefinitionItem,
  options: LegacyTreeOptions,
  cleanups: Cleanup[],
): void {
  if (isPage(item)) appendPageEntry(group, item, options);
  else if (isGroup(item)) return;
  else appendRenderRow(group, item, cleanups);
}

function renderExplicitGroup(
  containerEl: HTMLElement,
  definition: SettingDefinitionGroup,
  options: LegacyTreeOptions,
  cleanups: Cleanup[],
): void {
  let currentGroup = new SettingGroup(containerEl);
  if (definition.heading !== undefined) {
    currentGroup.setHeading(definition.heading);
  }
  for (const cls of definition.cls?.split(/\s+/).filter(Boolean) ?? []) {
    currentGroup.addClass(cls);
  }
  for (const item of definition.items ?? []) {
    if (!isVisible(item)) continue;
    if (isGroup(item)) {
      renderExplicitGroup(containerEl, item, options, cleanups);
      currentGroup = new SettingGroup(containerEl);
      continue;
    }
    appendItem(currentGroup, item, options, cleanups);
  }
}

function renderItems(
  containerEl: HTMLElement,
  items: SettingDefinitionItem[],
  options: LegacyTreeOptions,
  cleanups: Cleanup[],
): void {
  let implicitGroup: SettingGroup | null = null;
  for (const item of items) {
    if (!isVisible(item)) continue;
    if (isGroup(item)) {
      implicitGroup = null;
      renderExplicitGroup(containerEl, item, options, cleanups);
      continue;
    }
    implicitGroup ??= new SettingGroup(containerEl);
    appendItem(implicitGroup, item, options, cleanups);
  }
}

function renderBackRow(
  pageEl: HTMLElement,
  page: SettingDefinitionPage,
  t: I18nFn,
  options: LegacyTreeOptions,
): void {
  const row = new Setting(pageEl);
  row.settingEl.addClass(SETTINGS_ROW_CLASS);
  row.settingEl.addClass("easy-sync-settings-legacy-back");
  row.setName(`‹ ${t("settings.legacy.back")}`);
  row.controlEl.createSpan({
    cls: "easy-sync-settings-legacy-title",
    text: page.name,
  });
  makeRowActivatable(row.settingEl, options.onBack, "link");
}

/**
 * <1.13 hosts have no declarative settings renderer. Mount the same definition
 * tree through the baseline `Setting` / `SettingGroup` API, with one local
 * two-level navigation state supplied by the caller. The returned cleanup
 * runs every row cleanup collected during this render before the next view.
 */
export function mountLegacySettingTree(
  containerEl: HTMLElement,
  items: SettingDefinitionItem[],
  t: I18nFn,
  options: LegacyTreeOptions,
): Cleanup {
  const cleanups: Cleanup[] = [];
  const page = options.pageName ? findPage(items, options.pageName) : null;
  containerEl.empty();
  containerEl.toggleClass("easy-sync-settings-legacy-root", page === null);
  containerEl.toggleClass("easy-sync-settings-legacy-page", page !== null);
  if (!page) {
    renderItems(containerEl, items, options, cleanups);
  } else {
    const pageEl = containerEl.createDiv({ cls: "setting-page" });
    renderBackRow(pageEl, page, t, options);
    renderItems(pageEl, page.items ?? [], options, cleanups);
  }
  return () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      cleanup();
    }
  };
}
