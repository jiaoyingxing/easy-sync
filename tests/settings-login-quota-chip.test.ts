// 登录页 OneDrive 账号行：行名旁容量 chip 的渲染、读取节流与账号边界。
import { describe, expect, it, vi } from "vitest";
import { buildLoginPage } from "../src/ui/settings-tab";
import { DriveQuotaCache } from "../src/onedrive/drive-quota";
import { I18n } from "../src/i18n";
import type EasySyncPlugin from "../src/main";
import type { DriveQuotaInfo } from "../src/onedrive/types";

const SAMPLE_A: DriveQuotaInfo = {
  used: 1_288_490_189,
  total: 5_368_709_120,
  remaining: 4_080_218_931,
  state: "normal",
};

const SAMPLE_B: DriveQuotaInfo = {
  used: 2_147_483_648,
  total: 10_737_418_240,
  remaining: 8_589_934_592,
  state: "normal",
};

interface FakeNode {
  text: string;
  children: FakeNode[];
  attributes: Record<string, string>;
  remove: () => void;
  empty: () => FakeNode;
  createSpan: (
    fields?: string | { cls?: string; text?: string },
  ) => FakeNode;
  setText: (value: string) => FakeNode;
  setAttribute: (name: string, value: string) => FakeNode;
}

/**
 * 行名元素替身：复现「社区插件」chip 挂点需要的最小行为。
 * 本仓测试跑在 Node 上（无 jsdom）；`setName` 会重写元素内容，与真机一致。
 */
function fakeNameEl(): {
  nameEl: never;
  chipText: () => string | null;
  hasChip: () => boolean;
  containerClasses: () => string[];
  resetContent: () => void;
} {
  let chip: FakeNode | null = null;
  const classes = new Set<string>();
  const makeNode = (
    fields?: string | { cls?: string; text?: string },
  ): FakeNode => {
    const node: FakeNode = {
      text: typeof fields === "object" ? fields.text ?? "" : "",
      children: [],
      attributes: {},
      remove: () => undefined,
      empty: () => {
        node.text = "";
        node.children = [];
        return node;
      },
      createSpan: (childFields) => {
        const child = makeNode(childFields);
        node.children.push(child);
        return child;
      },
      setText: (value) => {
        node.text = value;
        return node;
      },
      setAttribute: (name, value) => {
        node.attributes[name] = value;
        return node;
      },
    };
    return node;
  };
  const nameEl = {
    isConnected: true,
    addClass: (cls: string) => {
      classes.add(cls);
    },
    querySelector: (selector: string) =>
      selector.includes("easy-sync-plugin-selection-chip") ? chip : null,
    createSpan: (fields?: string | { cls?: string; text?: string }) => {
      const node = makeNode(fields);
      const cls = typeof fields === "string" ? fields : fields?.cls ?? "";
      if (cls.includes("easy-sync-plugin-selection-chip")) {
        chip = node;
        node.remove = () => {
          if (chip === node) chip = null;
        };
      }
      return node;
    },
  };
  return {
    nameEl: nameEl as never,
    chipText: () => chip?.text ?? null,
    hasChip: () => chip !== null,
    containerClasses: () => [...classes],
    resetContent: () => {
      chip = null;
    },
  };
}

interface AuthStateLike {
  isLoggedIn: boolean;
  accountId: string;
  displayName?: string;
  accountName: string;
}

function pluginWith(
  cache: DriveQuotaCache,
  fetchQuota: () => Promise<DriveQuotaInfo | null>,
  refresh: { calls: number },
  authState: AuthStateLike,
): EasySyncPlugin {
  return {
    app: {} as never,
    auth: {
      authState,
      isInitializing: false,
      isPending: false,
      deviceAttempt: null,
    },
    cloudSettings: { provider: "onedrive", webdav: null },
    hasSavedWebDavPassword: false,
    readDriveQuotaSnapshot: () => cache.read(authState.accountId),
    refreshDriveQuota: () => {
      refresh.calls += 1;
      return authState.isLoggedIn
        ? cache.refresh(authState.accountId, fetchQuota)
        : Promise.resolve(null);
    },
  } as unknown as EasySyncPlugin;
}

function accountRow(plugin: EasySyncPlugin): {
  i18n: I18n;
  render: (setting: never) => void;
} {
  const i18n = new I18n("zh-cn");
  const page = buildLoginPage(i18n.t.bind(i18n), plugin) as unknown as {
    items: Array<{ name?: string; render?: (setting: never) => void }>;
  };
  const row = page.items.find(
    (item) => item.name === i18n.t("settings.account.name"),
  );
  expect(row?.render).toBeDefined();
  return { i18n, render: row!.render! };
}

function renderRow(
  render: (setting: never) => void,
  name: ReturnType<typeof fakeNameEl>,
): void {
  render({
    controlEl: { empty: () => undefined },
    nameEl: name.nameEl,
    // 宿主 setName 会重写 nameEl 内容；chip 必须每次 render 重新挂。
    setName: () => name.resetContent(),
    addButton: () => undefined,
  } as never);
}

/** Promise 链在本轮微任务内结算；给回调一个宏任务窗口。 */
function flush(): Promise<void> {
  return new Promise((done) => setTimeout(done, 0));
}

function authState(overrides: Partial<AuthStateLike> = {}): AuthStateLike {
  return {
    isLoggedIn: true,
    accountId: "acc-1",
    displayName: "张三",
    accountName: "",
    ...overrides,
  };
}

describe("login-page drive quota chip", () => {
  it("renders the community-plugin chip beside the row name and reads once", async () => {
    const cache = new DriveQuotaCache();
    const fetchQuota = vi.fn(async () => SAMPLE_A);
    const refresh = { calls: 0 };
    const state = authState();
    const plugin = pluginWith(cache, fetchQuota, refresh, state);
    const { i18n, render } = accountRow(plugin);
    const name = fakeNameEl();

    renderRow(render, name);
    // 同步进行中设置页约每秒重渲染一次：在途期间不重复读取。
    renderRow(render, name);
    await flush();

    expect(fetchQuota).toHaveBeenCalledTimes(1);
    expect(name.chipText()).toBe(
      i18n.t("settings.account.storage.chip", {
        used: "1.2 GB",
        total: "5 GB",
      }),
    );
    expect(name.containerClasses()).toContain("easy-sync-settings-name-with-chip");
  });

  it("renders a cached snapshot immediately without another read", async () => {
    const cache = new DriveQuotaCache();
    const fetchQuota = vi.fn(async () => SAMPLE_A);
    const refresh = { calls: 0 };
    const plugin = pluginWith(cache, fetchQuota, refresh, authState());
    await cache.refresh("acc-1", fetchQuota);
    const { i18n, render } = accountRow(plugin);
    const name = fakeNameEl();

    renderRow(render, name);
    expect(name.chipText()).toBe(
      i18n.t("settings.account.storage.chip", {
        used: "1.2 GB",
        total: "5 GB",
      }),
    );
    await flush();
    expect(fetchQuota).toHaveBeenCalledTimes(1);
  });

  it("drops the chip on logout without another read", async () => {
    const cache = new DriveQuotaCache();
    const fetchQuota = vi.fn(async () => SAMPLE_A);
    const refresh = { calls: 0 };
    const state = authState();
    const plugin = pluginWith(cache, fetchQuota, refresh, state);
    const { render } = accountRow(plugin);
    const name = fakeNameEl();

    renderRow(render, name);
    await flush();
    expect(name.hasChip()).toBe(true);

    state.isLoggedIn = false;
    renderRow(render, name);
    expect(name.hasChip()).toBe(false);
    expect(refresh.calls).toBe(1);
  });

  it("drops the previous account's chip and reads the new account", async () => {
    const cache = new DriveQuotaCache();
    const fetchQuota = vi.fn(async () => SAMPLE_A);
    const refresh = { calls: 0 };
    const state = authState();
    const plugin = pluginWith(cache, fetchQuota, refresh, state);
    const { i18n, render } = accountRow(plugin);
    const name = fakeNameEl();

    renderRow(render, name);
    await flush();
    expect(name.hasChip()).toBe(true);

    state.accountId = "acc-2";
    fetchQuota.mockImplementation(async () => SAMPLE_B);
    renderRow(render, name);
    // 旧账号的数字不能留在新账号的行名旁。
    expect(name.hasChip()).toBe(false);
    await flush();
    expect(fetchQuota).toHaveBeenCalledTimes(2);
    expect(name.chipText()).toBe(
      i18n.t("settings.account.storage.chip", {
        used: "2 GB",
        total: "10 GB",
      }),
    );
  });

  it("does not read or render before the account is bound", async () => {
    const cache = new DriveQuotaCache();
    const fetchQuota = vi.fn(async () => SAMPLE_A);
    const refresh = { calls: 0 };
    const plugin = pluginWith(
      cache,
      fetchQuota,
      refresh,
      authState({ accountId: "" }),
    );
    const { render } = accountRow(plugin);
    const name = fakeNameEl();

    renderRow(render, name);
    await flush();
    expect(refresh.calls).toBe(0);
    expect(fetchQuota).not.toHaveBeenCalled();
    expect(name.hasChip()).toBe(false);
  });

  it("stays silent when the read fails", async () => {
    const cache = new DriveQuotaCache();
    const fetchQuota = vi.fn(async () => {
      throw new Error("net::ERR_NETWORK_DEAD");
    });
    const refresh = { calls: 0 };
    const plugin = pluginWith(cache, fetchQuota, refresh, authState());
    const { render } = accountRow(plugin);
    const name = fakeNameEl();

    expect(() => renderRow(render, name)).not.toThrow();
    await flush();
    expect(name.hasChip()).toBe(false);
  });
});
