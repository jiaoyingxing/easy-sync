import { describe, expect, it, vi } from "vitest";
import {
  applyCommunityPluginScopeRow,
  type SettingsPageRowHost,
} from "../src/ui/settings-page-rows";
import { EasySyncSettingTab } from "../src/ui/settings/tab";
import type { CommunityPluginInventoryItem } from "../src/sync/community-plugin-inventory";
import type { Setting } from "obsidian";

function inventoryItem(id: string): CommunityPluginInventoryItem {
  return {
    id,
    name: id,
    version: "1.0.0",
    local: true,
    remote: false,
    dataLocally: false,
    dataRemotely: false,
    desktopOnly: false,
    manifestIssue: false,
  };
}

function makeSetting() {
  const chip = {
    textContent: "",
    classList: new Set<string>(),
    setText(text: string) {
      this.textContent = text;
      return this;
    },
    addClass(token: string) {
      this.classList.add(token);
      return this;
    },
    removeClass(token: string) {
      this.classList.delete(token);
      return this;
    },
  };
  const setting: Record<string, unknown> = {
    controlEl: { empty: vi.fn() },
    nameEl: { createSpan: vi.fn(() => chip) },
  };
  setting.setClass = vi.fn(() => setting);
  setting.setName = vi.fn(() => setting);
  setting.setDesc = vi.fn(() => setting);
  setting.addButton = vi.fn((callback: (button: Record<string, unknown>) => void) => {
    const button: Record<string, unknown> = {
      setIcon: vi.fn(() => button),
      setTooltip: vi.fn(() => button),
      onClick: vi.fn(() => button),
      buttonEl: { addClass: vi.fn(), setAttribute: vi.fn() },
    };
    callback(button);
    return setting;
  });
  setting.addToggle = vi.fn((callback: (toggle: Record<string, unknown>) => void) => {
    const toggle: Record<string, unknown> = {
      setValue: vi.fn(() => toggle),
      setDisabled: vi.fn(() => toggle),
      onChange: vi.fn(() => toggle),
    };
    callback(toggle);
    return setting;
  });
  return { setting: setting as unknown as Setting, chip };
}

describe("settings-page community scope inventory cache", () => {
  it("rerenders the open settings tab when the inventory revision advances", () => {
    let onRevision: ((revision: number) => void) | null = null;
    const unsubscribe = vi.fn();
    const plugin = {
      app: {},
      register: vi.fn(),
      onCommunityPluginInventoryRevision: vi.fn(
        (listener: (revision: number) => void) => {
          onRevision = listener;
          return unsubscribe;
        },
      ),
    };
    const tab = new EasySyncSettingTab(plugin as never);
    const refresh = vi.spyOn(tab, "refreshSyncState").mockImplementation(() => undefined);

    onRevision?.(2);

    expect(refresh).toHaveBeenCalledOnce();
    expect(plugin.register).toHaveBeenCalledWith(unsubscribe);
  });

  it("reloads when the plugin inventory revision advances", async () => {
    let revision = 1;
    let items = [inventoryItem("calendar")];
    const getCommunityPluginInventory = vi.fn(async () => items);
    const plugin = {
      syncCommunityPlugins: true,
      syncPluginData: false,
      communityPluginSyncPolicy: {
        version: 1 as const,
        files: { mode: "all" as const, pluginIds: [] },
        data: { mode: "all" as const, pluginIds: [] },
      },
      getCommunityPluginInventory,
      getCommunityPluginInventoryRevision: () => revision,
      isCommunityPluginFilesParticipationEnabled: () => true,
      getCommunityPluginCloudCleanupMarkers: () => [],
      updateSyncPathSettings: vi.fn(async () => undefined),
    };
    const host = {
      plugin,
      t: (key: string, params?: Record<string, string | number>) =>
        key === "settings.communityPlugins.selectionSummary"
          ? `${params?.enabled}/${params?.total}`
          : key,
      refresh: () => undefined,
      noteExclusionChange: () => undefined,
    } as unknown as SettingsPageRowHost;

    const first = makeSetting();
    applyCommunityPluginScopeRow(first.setting, host, "files");
    await vi.waitFor(() => expect(first.chip.textContent).toBe("1/1"));

    revision = 2;
    items = [inventoryItem("calendar"), inventoryItem("tasks")];
    const second = makeSetting();
    applyCommunityPluginScopeRow(second.setting, host, "files");
    await vi.waitFor(() => expect(second.chip.textContent).toBe("2/2"));

    expect(getCommunityPluginInventory).toHaveBeenCalledTimes(2);
  });

  it("coalesces concurrent loads for the same revision across both settings rows", async () => {
    let resolveInventory!: (items: CommunityPluginInventoryItem[]) => void;
    const getCommunityPluginInventory = vi.fn(() =>
      new Promise<CommunityPluginInventoryItem[]>((resolve) => {
        resolveInventory = resolve;
      }),
    );
    const plugin = {
      syncCommunityPlugins: true,
      syncPluginData: true,
      communityPluginSyncPolicy: {
        version: 1 as const,
        files: { mode: "all" as const, pluginIds: [] },
        data: { mode: "all" as const, pluginIds: [] },
      },
      getCommunityPluginInventory,
      getCommunityPluginInventoryRevision: () => 7,
      isCommunityPluginFilesParticipationEnabled: () => true,
      getCommunityPluginCloudCleanupMarkers: () => [],
      updateSyncPathSettings: vi.fn(async () => undefined),
    };
    const host = {
      plugin,
      t: (key: string, params?: Record<string, string | number>) =>
        key === "settings.communityPlugins.selectionSummary"
          ? `${params?.enabled}/${params?.total}`
          : key,
      refresh: () => undefined,
      noteExclusionChange: () => undefined,
    } as unknown as SettingsPageRowHost;

    const files = makeSetting();
    const data = makeSetting();
    applyCommunityPluginScopeRow(files.setting, host, "files");
    applyCommunityPluginScopeRow(data.setting, host, "data");
    await Promise.resolve();
    expect(getCommunityPluginInventory).toHaveBeenCalledTimes(1);

    resolveInventory([inventoryItem("calendar"), inventoryItem("tasks")]);
    await vi.waitFor(() => {
      expect(files.chip.textContent).toBe("2/2");
      expect(data.chip.textContent).toBe("2/2");
    });
  });
});
