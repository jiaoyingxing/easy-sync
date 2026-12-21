import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Setting, SettingGroup, type SettingDefinitionItem } from "obsidian";
import { mountLegacySettingTree } from "../src/ui/settings/legacy-tree-renderer";
import type { I18nFn } from "../src/ui/confirm-modal";
import { createMockElement } from "./__mocks__/obsidian";

const t = ((key: string) => key) as I18nFn;

function makeItems(cleanup: () => void): SettingDefinitionItem[] {
  return [
    {
      type: "group",
      cls: "mod-list easy-sync-test-group",
      heading: "测试组",
      items: [
        {
          type: "page",
          name: "登录",
          displayValue: "未登录",
          items: [
            { name: "账号", desc: "账号说明" },
            { name: "隐藏行", visible: () => false },
            {
              type: "group",
              heading: "同步内容",
              items: [{ name: "开关" }],
            },
          ],
        },
        {
          name: "动作行",
          desc: "动作说明",
          render: () => cleanup,
        },
        { name: "隐藏行", visible: () => false },
      ],
    },
  ];
}

beforeEach(() => {
  Setting.instances.length = 0;
  SettingGroup.instances.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("mountLegacySettingTree", () => {
  it("renders the definition tree through baseline SettingGroup and respects visible", () => {
    const cleanup = vi.fn();
    const container = createMockElement();

    mountLegacySettingTree(container, makeItems(cleanup), t, {
      pageName: null,
      onOpenPage: vi.fn(),
      onBack: vi.fn(),
    });

    const group = SettingGroup.instances[0];
    expect(group).toBeDefined();
    expect(group.heading).toBe("测试组");
    expect(group.classes).toContain("mod-list");
    expect(group.classes).toContain("easy-sync-test-group");
    expect(container.classList.contains("easy-sync-settings-legacy-root")).toBe(true);
    expect(container.classList.contains("easy-sync-settings-legacy-page")).toBe(false);
    // The hidden row is skipped before any setting is constructed.
    expect(group.settings.map((setting) => setting.name)).toEqual([
      "登录",
      "动作行",
    ]);
  });

  it("opens a page from its navigable entry row", () => {
    const onOpenPage = vi.fn();
    const container = createMockElement();
    mountLegacySettingTree(container, makeItems(vi.fn()), t, {
      pageName: null,
      onOpenPage,
      onBack: vi.fn(),
    });

    const entry = SettingGroup.instances[0].settings[0];
    entry.settingEl.onclick?.call(entry.settingEl, {} as MouseEvent);
    expect(onOpenPage).toHaveBeenCalledOnce();
    expect(onOpenPage).toHaveBeenCalledWith("登录");
  });

  it("renders one subpage with a back row, its groups, and calls onBack", () => {
    const onBack = vi.fn();
    const onOpenPage = vi.fn();
    const container = createMockElement();
    mountLegacySettingTree(container, makeItems(vi.fn()), t, {
      pageName: "登录",
      onOpenPage,
      onBack,
    });
    expect(container.classList.contains("easy-sync-settings-legacy-root")).toBe(false);
    expect(container.classList.contains("easy-sync-settings-legacy-page")).toBe(true);

    const back = Setting.instances.find((setting) =>
      setting.name?.startsWith("‹ ")
    );
    expect(back).toBeDefined();
    expect(back?.name).toContain("settings.legacy.back");
    // The page-level hidden row is omitted; its nested group still gets a
    // baseline SettingGroup with its heading and visible row.
    expect(SettingGroup.instances).toHaveLength(2);
    expect(SettingGroup.instances[0].settings.map((setting) => setting.name)).toEqual([
      "账号",
    ]);
    expect(SettingGroup.instances[1].heading).toBe("同步内容");
    expect(SettingGroup.instances[1].settings.map((setting) => setting.name)).toEqual([
      "开关",
    ]);

    back?.settingEl.onclick?.call(back.settingEl, {} as MouseEvent);
    expect(onBack).toHaveBeenCalledOnce();
    expect(onOpenPage).not.toHaveBeenCalled();
  });

  it("runs row cleanups once when the rendered view is disposed", () => {
    const cleanup = vi.fn();
    const container = createMockElement();
    const dispose = mountLegacySettingTree(container, makeItems(cleanup), t, {
      pageName: null,
      onOpenPage: vi.fn(),
      onBack: vi.fn(),
    });

    dispose();
    dispose();
    expect(cleanup).toHaveBeenCalledOnce();
  });
});
