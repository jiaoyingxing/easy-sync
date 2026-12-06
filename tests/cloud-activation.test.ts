/**
 * F3-c 激活：真正切换活动云端（两个方向共用同一条写入通路）。
 *
 * 钉住四件事：
 * 1. 切换后 `provider` 真的变了，且落盘的那一份也变了；
 * 2. 切换会写「首轮须手动」标记（自动轮让路，直到一轮手动同步成功）；
 * 3. 守卫复用现役谓词：忙碌／未结算恢复时拒绝，云不动、标记不写；
 * 4. 登录 OneDrive 的方向：确认后的意图只在登录成功那一刻兑换成切换；
 *    登录取消／失败则清掉意图，不替用户做决定。
 */
import { describe, expect, it, vi } from "vitest";
import EasySyncPlugin from "../src/main";
import { readCloudSettings } from "../src/cloud/cloud-settings";

const CLOUD_KEYS = { provider: "cloud-provider", webdav: "cloud-webdav" };
const FIRST_MANUAL_KEY = "easy-sync-activation-first-manual";

const coordinates = {
  url: "https://nas.example.com",
  username: "alice",
  rootPrefix: "EasySync",
};

const connection = {
  coordinates,
  credentialRevision: 2,
  lastTest: {
    testedAt: 1_700_000_000_000,
    ok: true,
    configFingerprint: "wd1-deadbeef",
  },
};

interface Harness {
  plugin: EasySyncPlugin;
  saved: () => Record<string, unknown>;
}

function makeHarness(options: {
  provider?: "onedrive" | "webdav";
  auth?: {
    isLoggedIn?: boolean;
    isPending?: boolean;
    isSessionPending?: boolean;
  } | null;
  busy?: boolean;
  unsettled?: boolean;
} = {}): Harness {
  const provider = options.provider ?? "onedrive";
  let persisted: Record<string, unknown> = {
    "cloud-provider": provider,
    "cloud-webdav": connection,
  };
  const plugin = new EasySyncPlugin();
  plugin.cloudSettings = {
    provider,
    webdav: connection as never,
  };
  vi.spyOn(plugin, "loadData").mockImplementation(
    async () => structuredClone(persisted),
  );
  vi.spyOn(plugin, "saveData").mockImplementation(async (next) => {
    persisted = structuredClone(next as Record<string, unknown>);
  });
  Object.defineProperty(plugin, "isSyncPathBusy", {
    value: () => options.busy === true,
    configurable: true,
  });
  Object.defineProperty(plugin, "hasUnsettledMutationRecovery", {
    value: () => options.unsettled === true,
    configurable: true,
  });
  Object.defineProperty(plugin, "noticeCenter", {
    value: {
      show: () => undefined,
      setNotificationPopups: () => undefined,
    },
    configurable: true,
  });
  Object.defineProperty(plugin, "invalidateWebDavRuntime", {
    value: () => undefined,
    configurable: true,
  });
  Object.defineProperty(plugin, "updateStatusBar", {
    value: () => undefined,
    configurable: true,
  });
  Object.defineProperty(plugin, "settingsTab", {
    value: null,
    configurable: true,
  });
  if (options.auth !== null) {
    Object.defineProperty(plugin, "auth", {
      value: {
        isInitializing: false,
        isPending: options.auth?.isPending ?? false,
        isSessionPending: options.auth?.isSessionPending ?? false,
        authState: { isLoggedIn: options.auth?.isLoggedIn ?? false },
      },
      configurable: true,
    });
  }
  return { plugin, saved: () => persisted };
}

type Internals = {
  switchActiveCloud(provider: "onedrive" | "webdav"): Promise<boolean>;
  handleOneDriveActivationProgress(): void;
  shouldConfirmCloudActivation(): Promise<boolean>;
};

function internals(plugin: EasySyncPlugin): Internals {
  return plugin as unknown as Internals;
}

async function flush(): Promise<void> {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

describe("F3-c 激活：切换活动云端", () => {
  it("OneDrive → WebDAV：provider 与落盘都切换，并写下首轮须手动", async () => {
    const harness = makeHarness({ provider: "onedrive" });
    await expect(
      internals(harness.plugin).switchActiveCloud("webdav"),
    ).resolves.toBe(true);

    expect(harness.plugin.cloudSettings.provider).toBe("webdav");
    expect(harness.plugin.activationFirstManualPending).toBe(true);
    const reread = readCloudSettings(harness.saved(), CLOUD_KEYS);
    expect(reread.provider).toBe("webdav");
    expect(harness.saved()[FIRST_MANUAL_KEY]).toBe(true);
  });

  it("已是目标云端时是空操作，不写盘", async () => {
    const harness = makeHarness({ provider: "webdav" });
    const saveData = harness.plugin.saveData as unknown as ReturnType<typeof vi.fn>;
    await expect(
      internals(harness.plugin).switchActiveCloud("webdav"),
    ).resolves.toBe(true);
    expect(saveData).not.toHaveBeenCalled();
    expect(harness.plugin.activationFirstManualPending).toBe(false);
  });

  it("守卫：有轮次在跑时拒绝；未结算恢复不再拦云端切换（2026-11-28）", async () => {
    const busy = makeHarness({ provider: "onedrive", busy: true });
    await expect(
      internals(busy.plugin).switchActiveCloud("webdav"),
    ).resolves.toBe(false);
    expect(busy.plugin.cloudSettings.provider).toBe("onedrive");
    expect(busy.plugin.activationFirstManualPending).toBe(false);

    // 恢复账本按云端各存一份：切走不丢，切回来继续；旧行为让「卡在未完成
    // 操作」时连停用都点不了（用户 2026-11-28 实测）。
    const unsettled = makeHarness({ provider: "onedrive", unsettled: true });
    await expect(
      internals(unsettled.plugin).switchActiveCloud("webdav"),
    ).resolves.toBe(true);
    expect(unsettled.plugin.cloudSettings.provider).toBe("webdav");
    expect(unsettled.plugin.activationFirstManualPending).toBe(true);
  });

  it("停用 WebDAV 不受未结算恢复拦截，OneDrive 未登录也能停（2026-11-28）", async () => {
    const harness = makeHarness({
      provider: "webdav",
      unsettled: true,
      auth: { isLoggedIn: false },
    });
    await expect(
      harness.plugin.deactivateCloudAndRestoreOneDrive(),
    ).resolves.toBe(true);
    expect(harness.plugin.cloudSettings.provider).toBe("onedrive");
    // 停用不要求 OneDrive 已登录：活动云端交还 OneDrive 后就是「未登录」。
    expect(harness.plugin.auth?.authState.isLoggedIn).toBe(false);
  });

  it("首轮须手动：自动轮一律让路", async () => {
    const harness = makeHarness({ provider: "webdav" });
    harness.plugin.activationFirstManualPending = true;
    const ran = await (
      harness.plugin as unknown as {
        runAutomaticSync(trigger: string): Promise<boolean>;
      }
    ).runAutomaticSync("interval");
    // 返回 true＝「没有需要继续做的事」，与 autoSyncPaused 同一条让路口径；
    // 且不摸执行器／权锁（首行就返回了）。
    expect(ran).toBe(true);
  });
});

describe("F3-c WebDAV 方向的入口确认", () => {
  /** 账本里「同步过一次」的证据：`hasCompletedSyncState` 认 `lastSyncTime`。 */
  function withSyncedState(harness: Harness, lastSyncTime: number): void {
    (harness.plugin as unknown as { state: unknown }).state = {
      lastSyncTime,
      baseSnapshot: [],
      consumeCommunityPluginEnablementRetiredThisLoad: () => false,
      load: async () => undefined,
    };
  }

  it("点 WebDAV「登录」（OneDrive 已同步过）：先确认；取消则什么都不发生", async () => {
    const harness = makeHarness({ provider: "onedrive" });
    withSyncedState(harness, 1_700_000_000_000);
    const confirm = vi
      .spyOn(harness.plugin, "confirmCloudActivation")
      .mockResolvedValue(false);
    const saveData = harness.plugin.saveData as unknown as ReturnType<typeof vi.fn>;

    await harness.plugin.openWebDavConfig();

    expect(confirm).toHaveBeenCalledTimes(1);
    // 切向 WebDAV 的确认要多说一句「还在测试阶段」（2026-12-01）。
    expect(confirm).toHaveBeenCalledWith({ toWebDav: true });
    // 确认被取消：不建运行时、不写盘、活动云端不动（连表单都不打开）。
    expect(saveData).not.toHaveBeenCalled();
    expect(harness.plugin.cloudSettings.provider).toBe("onedrive");
  });

  // 2026-12-01 用户实测：全新用户第一次就选 WebDAV，也被弹了「切换同步方式」。
  // 他从没同步过，默认 provider 只是出厂值，不存在「切换」。
  //
  // 这里直接钉判据本身，不跑 `openWebDavConfig`：确认放行后它会打开配置
  // 弹窗并 await 用户操作，单测里没人点，只能等超时。
  it("判据：从没同步过（第一次选云端）＝不用确认", async () => {
    const harness = makeHarness({ provider: "onedrive" });
    withSyncedState(harness, 0);

    await expect(
      internals(harness.plugin).shouldConfirmCloudActivation(),
    ).resolves.toBe(false);
  });

  it("判据：同步过一次＝需要确认", async () => {
    const harness = makeHarness({ provider: "onedrive" });
    withSyncedState(harness, 1_700_000_000_000);

    await expect(
      internals(harness.plugin).shouldConfirmCloudActivation(),
    ).resolves.toBe(true);
  });

  it("账本读不出来：按「没同步过」处理，宁可不弹确认", async () => {
    const harness = makeHarness({ provider: "onedrive" });
    vi.spyOn(harness.plugin, "ensureStateLoaded").mockRejectedValue(
      new Error("state load failed"),
    );

    await expect(
      internals(harness.plugin).shouldConfirmCloudActivation(),
    ).resolves.toBe(false);
  });
});

describe("F3-c 登录 OneDrive 的方向", () => {
  function setAuth(
    plugin: EasySyncPlugin,
    auth: {
      isLoggedIn: boolean;
      isPending?: boolean;
      isSessionPending?: boolean;
    },
  ): void {
    Object.defineProperty(plugin, "auth", {
      value: {
        isInitializing: false,
        isPending: auth.isPending ?? false,
        isSessionPending: auth.isSessionPending ?? false,
        authState: { isLoggedIn: auth.isLoggedIn },
      },
      configurable: true,
    });
  }

  async function armOneDriveActivation(plugin: EasySyncPlugin): Promise<void> {
    vi.spyOn(
      plugin.cloudActivationController,
      "confirmCloudActivation",
    ).mockResolvedValue(true);
    await expect(plugin.confirmOneDriveActivation()).resolves.toBe(true);
  }

  it("确认后的意图在登录成功那一刻兑换成切换", async () => {
    const harness = makeHarness({
      provider: "webdav",
      auth: { isLoggedIn: true },
    });
    await armOneDriveActivation(harness.plugin);

    internals(harness.plugin).handleOneDriveActivationProgress();
    await flush();

    expect(harness.plugin.cloudSettings.provider).toBe("onedrive");
    expect(harness.plugin.activationFirstManualPending).toBe(true);
  });

  it("登录取消／失败（既没登录也没有等待中的尝试）＝清掉意图，不切换", async () => {
    const harness = makeHarness({
      provider: "webdav",
      auth: { isLoggedIn: false, isPending: false },
    });
    await armOneDriveActivation(harness.plugin);

    internals(harness.plugin).handleOneDriveActivationProgress();
    await flush();
    expect(harness.plugin.cloudSettings.provider).toBe("webdav");

    // 意图已清：即使登录随后成功，也不该再替用户切换。
    setAuth(harness.plugin, { isLoggedIn: true });
    internals(harness.plugin).handleOneDriveActivationProgress();
    await flush();
    expect(harness.plugin.cloudSettings.provider).toBe("webdav");
  });

  it("等待中的设备码登录不清掉意图（等它成功）", async () => {
    const harness = makeHarness({
      provider: "webdav",
      auth: { isLoggedIn: false, isPending: true },
    });
    await armOneDriveActivation(harness.plugin);

    internals(harness.plugin).handleOneDriveActivationProgress();
    await flush();
    expect(harness.plugin.cloudSettings.provider).toBe("webdav");

    setAuth(harness.plugin, { isLoggedIn: true });
    internals(harness.plugin).handleOneDriveActivationProgress();
    await flush();
    expect(harness.plugin.cloudSettings.provider).toBe("onedrive");
  });
});
