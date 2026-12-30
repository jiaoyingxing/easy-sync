import { beforeEach, describe, expect, it, vi } from "vitest";
import { FileSystemAdapter, Platform } from "obsidian";
import { I18n } from "../src/i18n";
import { VaultSyncConflictController } from "../src/ui/vault-sync-conflict-controller";

const modalControl = vi.hoisted(() => ({
  instances: [] as Array<{
    title: string;
    body: string;
    snoozeLabel: string;
    onSnooze: () => void;
  }>,
  dismiss: vi.fn(),
}));

vi.mock("../src/ui/vault-cloud-client-warning-modal", () => ({
  VaultCloudClientWarningModal: class {
    readonly title: string;
    readonly body: string;
    readonly snoozeLabel: string;
    readonly onSnooze: () => void;

    constructor(
      _app: unknown,
      title: string,
      body: string,
      snoozeLabel: string,
      onSnooze: () => void,
    ) {
      this.title = title;
      this.body = body;
      this.snoozeLabel = snoozeLabel;
      this.onSnooze = onSnooze;
      modalControl.instances.push(this);
    }

    awaitDismiss(): Promise<void> {
      return modalControl.dismiss();
    }
  },
}));

const PLATFORM = {
  isDesktopApp: true,
  isMobileApp: false,
  isIosApp: false,
  isAndroidApp: false,
  isDesktop: true,
  isMobile: false,
  isTablet: false,
};

function makeApp(options: {
  enabled?: string[];
  path?: string;
  builtInSync?: boolean;
  names?: Record<string, string>;
} = {}): Record<string, unknown> {
  return {
    vault: {
      adapter: new FileSystemAdapter(
        options.path ?? "D:\\Notes\\Vault",
      ),
    },
    plugins: {
      enabledPlugins: new Set(options.enabled ?? []),
      manifests: Object.fromEntries(
        Object.entries(options.names ?? {}).map(([id, name]) => [id, { name }]),
      ),
    },
    internalPlugins: {
      plugins: { sync: { enabled: options.builtInSync ?? false } },
    },
  };
}

function makeController(app = makeApp()) {
  const i18n = new I18n("zh-cn");
  const noticeShow = vi.fn(() => true);
  const diag = {
    log: vi.fn(),
    warn: vi.fn(),
  };
  const saveSyncSettings = vi.fn(async () => undefined);
  const controller = new VaultSyncConflictController({
    getApp: () => app as never,
    getPlatformFacts: () => PLATFORM,
    getManifestId: () => "easy-sync",
    getI18n: () => i18n,
    getNoticeCenter: () => ({ show: noticeShow }),
    getDiag: () => diag,
    saveSyncSettings,
  });
  return { controller, noticeShow, diag, saveSyncSettings, i18n };
}

describe("VaultSyncConflictController", () => {
  beforeEach(() => {
    modalControl.instances.length = 0;
    modalControl.dismiss.mockReset().mockResolvedValue(undefined);
    Object.assign(Platform, { isDesktopApp: true, isMobileApp: false });
  });

  it("uses the manual-sync modal once for an enabled sync plugin", async () => {
    const app = makeApp({
      enabled: ["nutstore-sync", "easy-sync"],
      names: { "nutstore-sync": "Nutstore Sync" },
    });
    const { controller, noticeShow, diag, i18n } = makeController(app);

    await controller.warnIfNeeded("manual");
    await controller.warnIfNeeded("manual");

    expect(diag.warn).not.toHaveBeenCalled();
    expect(modalControl.instances).toHaveLength(1);
    expect(modalControl.instances[0]?.title).toBe("同步冲突风险");
    expect(modalControl.instances[0]?.body).toBe(i18n.t(
      "notice.vaultCloudClient.syncPlugins",
      { plugins: "Nutstore Sync" },
    ));
    expect(modalControl.instances[0]?.body).toContain("Nutstore Sync");
    expect(modalControl.instances[0]?.body).not.toContain("正在同步");
    expect(modalControl.instances[0]?.snoozeLabel).toBe("今日不再提醒");
    expect(noticeShow).not.toHaveBeenCalled();
  });

  it("uses the Notice for automatic sync", async () => {
    const app = makeApp({
      enabled: ["nutstore-sync"],
      names: { "nutstore-sync": "Nutstore Sync" },
    });
    const { controller, noticeShow } = makeController(app);

    await controller.warnIfNeeded("auto");

    expect(modalControl.instances).toHaveLength(0);
    expect(noticeShow).toHaveBeenCalledOnce();
    expect(noticeShow.mock.calls[0]?.[0]).toMatchObject({
      key: "vault-cloud-client-warning",
      priority: 40,
      category: "safety",
    });
    expect(String(noticeShow.mock.calls[0]?.[0]?.message)).toContain(
      "Nutstore Sync",
    );
  });

  it("merges the cloud-folder and plugin messages into one modal", async () => {
    const app = makeApp({
      enabled: ["remotely-save"],
      names: { "remotely-save": "Remotely Save" },
      path: "C:\\Users\\user\\OneDrive\\Vault",
    });
    const { controller, i18n } = makeController(app);

    await controller.warnIfNeeded("first");

    expect(modalControl.instances).toHaveLength(1);
    expect(modalControl.instances[0]?.body).toBe(
      `${i18n.t("notice.vaultCloudClient.onedrive")} ${
        i18n.t("notice.vaultCloudClient.syncPlugins", {
          plugins: "Remotely Save",
        })
      }`,
    );
  });

  it("stays silent for disabled plugins and unknown plugin ids", async () => {
    const app = makeApp({
      enabled: ["some-other-sync", "easy-sync"],
      names: { "some-other-sync": "Sync Everything" },
    });
    const { controller, noticeShow } = makeController(app);

    await controller.warnIfNeeded("manual");

    expect(modalControl.instances).toHaveLength(0);
    expect(noticeShow).not.toHaveBeenCalled();
  });

  it("stays silent when an uninstalled sync plugin left a stale enabled record", async () => {
    const app = makeApp({
      enabled: ["nutstore-sync"],
    });
    const { controller, noticeShow } = makeController(app);

    await controller.warnIfNeeded("manual");

    expect(modalControl.instances).toHaveLength(0);
    expect(noticeShow).not.toHaveBeenCalled();
  });

  it("names built-in Obsidian Sync when the core plugin is enabled", async () => {
    const { controller } = makeController(makeApp({ builtInSync: true }));

    await controller.warnIfNeeded("manual");

    expect(modalControl.instances[0]?.body).toContain("Obsidian Sync");
  });

  it("silences both warning carriers for the persisted local day", async () => {
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const app = makeApp({
      enabled: ["nutstore-sync"],
      names: { "nutstore-sync": "Nutstore Sync" },
    });
    const { controller, noticeShow } = makeController(app);
    controller.hydrateSnoozeDate(today);

    await controller.warnIfNeeded("manual");

    expect(modalControl.instances).toHaveLength(0);
    expect(noticeShow).not.toHaveBeenCalled();
  });

  it("persists today's date when the modal's snooze action is used", async () => {
    const app = makeApp({
      enabled: ["nutstore-sync"],
      names: { "nutstore-sync": "Nutstore Sync" },
    });
    const { controller, saveSyncSettings } = makeController(app);

    await controller.warnIfNeeded("manual");
    modalControl.instances[0]?.onSnooze();
    await Promise.resolve();

    expect(saveSyncSettings).toHaveBeenCalledOnce();
    expect(controller.getSnoozeDate()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("pins the plugin-conflict copy in both locales", () => {
    expect(new I18n("zh-cn").t("notice.vaultCloudClient.syncPlugins", {
      plugins: "Nutstore Sync、Remotely Save",
    })).toBe(
      "请停用 Nutstore Sync、Remotely Save，否则无法正常同步：EasySync 不能和其他同步插件同时使用。",
    );
    expect(new I18n("en").t("notice.vaultCloudClient.syncPlugins", {
      plugins: "Nutstore Sync, Remotely Save",
    })).toBe(
      "Disable Nutstore Sync, Remotely Save, or syncing will not work properly: EasySync cannot run alongside other sync plugins.",
    );
    expect(new I18n("zh-cn").t("notice.vaultCloudClient.pluginListSeparator"))
      .toBe("、");
    expect(new I18n("en").t("notice.vaultCloudClient.pluginListSeparator"))
      .toBe(", ");
  });
});
