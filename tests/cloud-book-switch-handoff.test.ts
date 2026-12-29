/**
 * F1 收口缺陷回归：切换活动云端后，`StateManager` 必须真的换到新账本读盘。
 *
 * 现场（2026-11 手机诊断报告）：一个和 OneDrive 同步了很久的库，配好 WebDAV
 * （OpenList 网关）并通过「保存并测试」激活后，下一轮 WebDAV 手动同步以
 *   V2 remote state scope does not match the committed envelope
 * 整轮失败。报告里的同步范围指纹（account/drive/vault/files）、V2 存储权威的
 * IndexedDB 库指纹、状态规模全是 OneDrive 那一份；而远端 `.easy-sync/scope.json`
 * 与 identity.json 都引导成功——远端没毛病，是本地「读哪一本账」没换。
 *
 * 病根：`StateManager.bookPaths()` 只认 `PluginDataStore.activeCloudBookDirectory`
 * 这一个接缝，而插件在 `onload` 里构造 `StateManager` 时**漏传了**这个成员。
 * 于是 `switchActiveCloud` 虽然把 provider 写成了 webdav 并重跑了 `state.load()`，
 * 那次读盘仍落在 OneDrive 的 sidecar 目录：内存里留下 OneDrive 的 V2 envelope
 * （含 OneDrive scope），执行器却按 WebDAV 构造 scope，第一次 `setRemoteState`
 * 就被 envelope 的 scope 守卫整轮拒绝。
 *
 * 本文件钉两件事（都是先红后绿）：
 * 1. 切换后的重读来自 WebDAV 账本：不能继承 OneDrive 的 V2 envelope、远程
 *    范围、绑定身份与基线；
 * 2. WebDAV 那一轮既**不读**也不**写** OneDrive 的 envelope——否则报告里的
 *    scope 不一致还会以别的形式回来。
 *
 * 用真实 `onload()` 而不是手搭 `PluginDataStore`：缺陷本身就在「插件交给
 * StateManager 的那一份接缝」上，手搭替身会把漏传的成员补回去，测不出来。
 */
import type { DataAdapter } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import EasySyncPlugin from "../src/main";
import { getEasySyncPaths } from "../src/obsidian-compat";
import {
  envelope,
  manifest,
  paths as ONEDRIVE_PATHS,
} from "./helpers/state-manager-v2-harness";

const webdavConnection = {
  coordinates: {
    url: "https://openlist.example.com/dav",
    username: "alice",
    rootPrefix: "EasySync",
  },
  credentialRevision: 1,
  lastTest: null,
};

const ONEDRIVE_V2_SCOPE = envelope().scope;

/** 本轮「同步范围」用的 WebDAV 四元：远端 scope 对路径字段就是 `/`。 */
const WEBDAV_SCOPE = {
  accountId: "webdav-identity",
  driveId: "/",
  vaultFolderId: "/",
  filesRootId: "/",
};

interface Harness {
  plugin: EasySyncPlugin;
  files: Map<string, string>;
  probes: string[];
  reads: string[];
  writes: string[];
}

/** 内存适配器：只提供 `StateManager.load()` 与 sidecar 读写走得到的成员。 */
function makeAdapter(
  files: Map<string, string>,
  probes: string[],
  reads: string[],
  writes: string[],
): DataAdapter {
  return {
    exists: vi.fn(async (path: string) => {
      probes.push(path);
      return files.has(path);
    }),
    read: vi.fn(async (path: string) => {
      reads.push(path);
      const value = files.get(path);
      if (value === undefined) throw new Error(`missing ${path}`);
      return value;
    }),
    readBinary: vi.fn(async (path: string) => {
      const value = files.get(path);
      if (value === undefined) throw new Error(`missing ${path}`);
      return new TextEncoder().encode(value).buffer;
    }),
    write: vi.fn(async (path: string, value: string) => {
      writes.push(path);
      files.set(path, value);
    }),
    writeBinary: vi.fn(async (path: string, value: ArrayBuffer) => {
      writes.push(path);
      files.set(path, new TextDecoder().decode(value));
    }),
    process: vi.fn(async (path: string, callback: (value: string) => string) => {
      const value = files.get(path);
      if (value === undefined) throw new Error(`missing ${path}`);
      const next = callback(value);
      writes.push(path);
      files.set(path, next);
      return next;
    }),
    remove: vi.fn(async (path: string) => {
      files.delete(path);
    }),
    rename: vi.fn(async (from: string, to: string) => {
      const value = files.get(from);
      if (value === undefined) throw new Error(`missing ${from}`);
      files.delete(from);
      files.set(to, value);
    }),
    list: vi.fn(async () => ({
      files: [...files.keys()],
      folders: [],
    })),
    stat: vi.fn(async (path: string) => files.has(path)
      ? { type: "file", size: files.get(path)!.length, mtime: 0, ctime: 0 }
      : null),
  } as unknown as DataAdapter;
}

/**
 * 跑真实 `onload()`，让插件用**生产代码**里的那份 `PluginDataStore` 接缝构造
 * `StateManager`。除宿主 UI/网络入口外一律保留真实实现。
 */
async function makeHarness(): Promise<Harness> {
  const files = new Map<string, string>();
  const probes: string[] = [];
  const reads: string[] = [];
  const writes: string[] = [];
  // OneDrive 账本：已提交的 V2 envelope（正是报告里那份「状态规模 193」的账）。
  files.set(ONEDRIVE_PATHS.stateV2ManifestFile, JSON.stringify(manifest(3)));
  files.set(ONEDRIVE_PATHS.stateV2File, JSON.stringify(envelope(3)));

  const adapter = makeAdapter(files, probes, reads, writes);
  const plugin = new EasySyncPlugin();
  plugin.manifest = {
    id: "easy-sync",
    dir: ".obsidian/plugins/easy-sync",
    version: "test",
  } as never;
  plugin.cloudSettings = {
    provider: "onedrive",
    webdav: webdavConnection as never,
  };

  let persisted: Record<string, unknown> = {
    "cloud-provider": "onedrive",
    "cloud-webdav": webdavConnection,
    // 2026-12-29 前的旧开关值：升级后不再读取，诊断日志必须仍然开启。
    "sync-diagnostic-logging": false,
    "easy-sync-bound-account": "onedrive-account",
    "easy-sync-base-snapshot": {
      "notes/stable.md": { hash: "aaaa", size: 4, eTag: "e1" },
    },
  };
  vi.spyOn(plugin, "loadData").mockImplementation(
    async () => structuredClone(persisted),
  );
  vi.spyOn(plugin, "saveData").mockImplementation(async (next) => {
    persisted = structuredClone(next as Record<string, unknown>);
  });

  const localValues = new Map<string, unknown>();
  plugin.app = {
    workspace: {
      onLayoutReady: () => undefined,
      on: () => ({ event: "layout" }),
      offref: () => undefined,
      getLeavesOfType: () => [],
    },
    vault: {
      adapter,
      on: () => ({ event: "vault" }),
      getConfig: () => ".obsidian",
      configDir: ".obsidian",
      getFiles: () => [],
      getName: () => "testVault",
    },
    fileManager: {},
    loadLocalStorage: (key: string) => localValues.get(key) ?? null,
    saveLocalStorage: (key: string, value: unknown) => {
      localValues.set(key, value);
    },
  } as never;

  // 宿主基类成员：设置页在构造时登记 DOM 观察器的清理动作。
  (plugin as unknown as { register: (cleanup: () => void) => void }).register =
    () => undefined;

  // 设置读取先挂住：它一旦结束就会刷新设置页，而设置页在 `onload()` 里才被
  // 创建。挂到宿主 UI 替身就位之后再放行，避免把「设置页不存在」的告警
  // 混进本用例的日志。
  let releaseSettings!: () => void;
  const settingsRead = new Promise<void>((resolve) => {
    releaseSettings = resolve;
  });
  const previousDocument = (globalThis as { document?: Document }).document;
  (globalThis as { document?: Document }).document = {
    visibilityState: "visible",
    body: { classList: { add: () => undefined } },
    querySelector: () => null,
  } as unknown as Document;
  try {
    vi.spyOn(plugin, "loadSyncSettings").mockReturnValue(settingsRead);
    vi.spyOn(plugin, "addRibbonIcon").mockReturnValue({
      addClass: () => undefined,
    } as unknown as HTMLElement);
    vi.spyOn(plugin, "addStatusBarItem").mockReturnValue({
      addClass: () => undefined,
      onClickEvent: () => undefined,
      // 桌面「状态图标」开关走宿主 show()/hide()/toggle()；桩只需存在。
      toggle: () => undefined,
    } as unknown as HTMLElement);
    vi.spyOn(plugin, "addCommand").mockImplementation(() => undefined);
    vi.spyOn(plugin, "registerView").mockImplementation(() => undefined);
    vi.spyOn(plugin as never, "registerVaultLifecycleListeners")
      .mockImplementation(() => undefined);
    vi.spyOn(plugin, "startAutoSync").mockImplementation(() => undefined);
    vi.spyOn(plugin, "updateStatusBar").mockImplementation(() => undefined);
    vi.spyOn(plugin as never, "runAutomaticSync").mockResolvedValue(true);
    await plugin.onload();
  } finally {
    if (previousDocument === undefined) {
      delete (globalThis as { document?: Document }).document;
    } else {
      (globalThis as { document?: Document }).document = previousDocument;
    }
  }
  // 宿主 UI 刷新不是本用例的被测对象（设置页/侧栏在真实宿主里按需渲染）。
  Object.defineProperty(plugin, "settingsTab", {
    value: null,
    configurable: true,
  });
  Object.defineProperty(plugin, "syncView", {
    value: null,
    configurable: true,
  });
  // 放行被挂住的设置读取，并等它的收尾（应用设置 + 刷新入口）跑完。
  releaseSettings();
  await settingsRead;
  for (let index = 0; index < 10; index += 1) await Promise.resolve();

  return { plugin, files, probes, reads, writes };
}

type Internals = {
  switchActiveCloud(provider: "onedrive" | "webdav"): Promise<boolean>;
};

function internals(plugin: EasySyncPlugin): Internals {
  return plugin as unknown as Internals;
}

describe("F1 切换云端后的账本交接", () => {
  it("切到 WebDAV 后重读的是 WebDAV 账本，不继承 OneDrive 的 V2 envelope", async () => {
    const harness = await makeHarness();
    const state = harness.plugin.state!;
    // 前置：OneDrive 账本确实带着已提交的 V2 envelope（夹具有效）。
    await state.load();
    expect(state.remoteScope).toEqual(ONEDRIVE_V2_SCOPE);
    expect(state.getCommittedV2Envelope()).not.toBeNull();

    harness.probes.length = 0;
    harness.reads.length = 0;
    harness.writes.length = 0;
    await expect(
      internals(harness.plugin).switchActiveCloud("webdav"),
    ).resolves.toBe(true);
    // 活动账本真的换了（provider 已落盘、目录由活动云端派生）。
    expect(harness.plugin.cloudSettings.provider).toBe("webdav");
    expect(harness.plugin.activeCloudBookDirectory).toBe(
      `state/profiles/${harness.plugin.activeCloudBookId}`,
    );

    // 新账本从空开始：没有 OneDrive 的远程范围 / envelope / 绑定身份 / 基线。
    // 红：改造前 `bookPaths()` 拿不到接缝，这里仍是 OneDrive 的整本账。
    expect(state.getCommittedV2Envelope()).toBeNull();
    expect(state.remoteScope).toBeNull();
    expect(state.boundAccountId).toBe("");
    expect(state.baseSnapshot).toEqual([]);
  });

  it("WebDAV 首轮既不读也不写 OneDrive 的 envelope", async () => {
    const harness = await makeHarness();
    const state = harness.plugin.state!;
    await state.load();

    const onedriveEnvelopeBefore = harness.files.get(
      ONEDRIVE_PATHS.stateV2File,
    );
    const onedriveManifestBefore = harness.files.get(
      ONEDRIVE_PATHS.stateV2ManifestFile,
    );

    harness.probes.length = 0;
    harness.reads.length = 0;
    harness.writes.length = 0;
    await internals(harness.plugin).switchActiveCloud("webdav");

    // 「不读」：重读没有碰 OneDrive 的 manifest / envelope / 旧远程状态。
    const touchedOneDrive = harness.reads.filter((path) =>
      path === ONEDRIVE_PATHS.stateV2ManifestFile
      || path === ONEDRIVE_PATHS.stateV2File
      || path === ONEDRIVE_PATHS.remoteStateFile
    );
    expect(touchedOneDrive).toEqual([]);

    // 「不写」：OneDrive 那份 envelope 与 manifest 一个字节没动。
    expect(harness.files.get(ONEDRIVE_PATHS.stateV2File)).toBe(
      onedriveEnvelopeBefore,
    );
    expect(harness.files.get(ONEDRIVE_PATHS.stateV2ManifestFile)).toBe(
      onedriveManifestBefore,
    );
    expect(harness.writes).not.toContain(ONEDRIVE_PATHS.stateV2File);
    expect(harness.writes).not.toContain(ONEDRIVE_PATHS.stateV2ManifestFile);

    // 现场那个异常的直接前置：执行器第一次 `setRemoteState(WebDAV scope)`
    // 不能落在 OneDrive 的 envelope 上。红：改造前这里抛
    // "V2 remote state scope does not match the committed envelope"。
    await expect(
      state.setRemoteState([], null, WEBDAV_SCOPE),
    ).rejects.toThrow(/requires an active V2 state controller/);

    // WebDAV 账本的 sidecar 目录真的被用来判定了：那次重读探的是 WebDAV 的
    // manifest，没有再去问 OneDrive 的那一份。
    const webdavPaths = getEasySyncPaths(
      ".obsidian",
      "easy-sync",
      harness.plugin.activeCloudBookDirectory,
    );
    expect(harness.probes).toContain(webdavPaths.stateV2ManifestFile);
    expect(harness.probes).not.toContain(ONEDRIVE_PATHS.stateV2ManifestFile);
  });

  it("诊断日志在 onload 后常开，旧 sync-diagnostic-logging=false 不再生效", async () => {
    const { plugin } = await makeHarness();
    expect(plugin.diag.isEnabled("scan")).toBe(true);
    expect(plugin.diag.isEnabled("plan")).toBe(true);
    expect(plugin.diag.isEnabled("execute")).toBe(true);
    expect(plugin.diag.isEnabled("state")).toBe(true);
    expect(plugin.diag.isEnabled("lifecycle")).toBe(true);
  });
});
