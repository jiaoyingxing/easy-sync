/**
 * 登录页 WebDAV 入口（C3）合同测试。
 *
 * 2026-11-28 用户拍板：WebDAV 登录条目从「维护 → 实验性」迁回登录页
 * （提前于 B 验收门，推翻 2026-11-24 的暂放决定）。两朵云的状态重新在
 * 同一页可见，OneDrive 已登录不再像唯一入口。
 *
 * 钉四件事：
 * 1) WebDAV 行出现在登录页账号行之后、同步模式行之前，维护页不再出现该行；
 * 2) 行名带「试验性」标注（2026-11-22 拍板：标注属行名，不属说明句）；
 *    未配置时说明只写「未登录」，不带上次测试时间；
 * 3) 已连接时说明只显示 host；
 * 4) 同步模式行仍按 OneDrive 已登录或 WebDAV 已连接决定可见。
 */
import { describe, expect, it, vi } from "vitest";
import { buildLoginPage, buildMaintenancePage } from "../src/ui/settings-tab";
import { computeWebDavConfigFingerprint } from "../src/cloud/cloud-settings";
import { I18n } from "../src/i18n";
import type EasySyncPlugin from "../src/main";

function pluginWith(overrides: Record<string, unknown> = {}): EasySyncPlugin {
  return {
    app: {} as never,
    auth: {
      authState: { isLoggedIn: false, displayName: undefined, accountName: "" },
      isInitializing: false,
      isPending: false,
      deviceAttempt: null,
    },
    cloudSettings: { provider: "onedrive", webdav: null },
    hasSavedWebDavPassword: false,
    getIgnoredLocalOnlyCount: () => 0,
    lanAccelerationEnabled: false,
    logoutUser: vi.fn().mockResolvedValue(undefined),
    openWebDavConfig: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as EasySyncPlugin;
}

function webdavConnection(overrides: {
  testOk?: boolean;
  failureKind?: string;
} = {}) {
  const coordinates = {
    url: "https://nas.example.com/webdav",
    username: "alice",
    rootPrefix: "EasySync",
  };
  const credentialRevision = 1;
  return {
    coordinates,
    credentialRevision,
    lastTest: {
      testedAt: 1000,
      ok: overrides.testOk ?? true,
      configFingerprint: computeWebDavConfigFingerprint(
        coordinates,
        credentialRevision,
      ),
      ...(overrides.failureKind ? { failureKind: overrides.failureKind } : {}),
    },
  };
}

interface SettingsItem {
  name?: string;
  desc?: string;
  visible?: () => boolean;
  heading?: string;
  items?: SettingsItem[];
}

function flattenMaintenance(
  items: readonly SettingsItem[],
): SettingsItem[] {
  return items.flatMap((item) =>
    item.items ? [item, ...flattenMaintenance(item.items)] : [item],
  );
}

function maintenanceItems(plugin: EasySyncPlugin): SettingsItem[] {
  const i18n = new I18n("zh-cn");
  const t = i18n.t.bind(i18n);
  const page = buildMaintenancePage(t, plugin, {
    plugin,
    t,
    refresh: vi.fn(),
    noteExclusionChange: vi.fn(),
  }) as unknown as { items: SettingsItem[] };
  return flattenMaintenance(page.items);
}

function loginItems(plugin: EasySyncPlugin): SettingsItem[] {
  const i18n = new I18n("zh-cn");
  const page = buildLoginPage(i18n.t.bind(i18n), plugin) as unknown as {
    items: SettingsItem[];
  };
  return page.items;
}

describe("login-page WebDAV entry", () => {
  it("places the WebDAV row between the account and sync-mode rows", () => {
    const i18n = new I18n("zh-cn");
    const t = i18n.t.bind(i18n);
    const items = loginItems(pluginWith());
    const names = items.map((item) => item.name);

    // 2026-11-28 迁回：账号行 → WebDAV 行 → 同步模式行。
    expect(names).toEqual([
      t("settings.account.name"),
      t("settings.webdav.connection.name"),
      t("settings.syncMode.name"),
    ]);

    // 行名带「试验性」标注（逐字钉住）；说明只写「未登录」，不带上次测试时间，
    // 也不带标注（2026-11-22 用户拍板：标注属行名，不属说明句）。
    const webdavRow = items[1];
    expect(webdavRow.name).toContain("试验性");
    expect(webdavRow.desc).toBe(t("settings.webdav.connection.desc.unconfigured"));
    expect(webdavRow.desc).not.toContain("试验性");

    // 维护页不再出现 WebDAV 行；实验性组只剩局域网加速。
    const maintenanceNames = maintenanceItems(pluginWith())
      .map((item) => item.name);
    expect(maintenanceNames).not.toContain(t("settings.webdav.connection.name"));
    expect(maintenanceNames).toContain(t("settings.lanAcceleration.name"));
  });

  it("shows host only and no test time in the connected description", () => {
    const t = new I18n("zh-cn").t.bind(new I18n("zh-cn"));
    const items = loginItems(pluginWith({
      cloudSettings: { provider: "webdav", webdav: webdavConnection() },
      hasSavedWebDavPassword: true,
    }));
    const row = items.find((item) => item.name === t("settings.webdav.connection.name"));
    expect(row?.desc).toContain("nas.example.com");
    // 「上次测试 09:10」这类时间不进连接行（用户 2026-11-20 批注）。
    expect(row?.desc).not.toContain("上次测试");
  });

  it("hides the sync-mode row until OneDrive or WebDAV is usable", () => {
    const t = new I18n("zh-cn").t.bind(new I18n("zh-cn"));
    const modeRow = loginItems(pluginWith()).find(
      (item) => item.name === t("settings.syncMode.name"),
    );
    expect(modeRow?.visible?.()).toBe(false);

    const connected = pluginWith({
      cloudSettings: { provider: "webdav", webdav: webdavConnection() },
      hasSavedWebDavPassword: true,
    });
    expect(
      loginItems(connected).find(
        (item) => item.name === t("settings.syncMode.name"),
      )?.visible?.(),
    ).toBe(true);

    const onedrive = pluginWith({
      auth: {
        authState: { isLoggedIn: true, displayName: "张三", accountName: "" },
        isInitializing: false,
        isPending: false,
        deviceAttempt: null,
      },
    });
    expect(
      loginItems(onedrive).find(
        (item) => item.name === t("settings.syncMode.name"),
      )?.visible?.(),
    ).toBe(true);
  });
});
