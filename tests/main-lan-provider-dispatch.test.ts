// LAN 加速的选面接线（S2，2026-11-29；刀 4 移入 LanRuntimeController）。
//
// 信令传输、内容源注入、serve gate 的 readRemoteETag 都按活动云端派发：
// OneDrive 激活走 Graph 控制面，WebDAV 激活走已连接 runtime 的客户端；
// 「切走时清源」——源 seam 只装活动云端，另一侧清空。

import { beforeEach, describe, expect, it, vi } from "vitest";
import EasySyncPlugin from "../src/main";
import { okResult, makePlugin } from "./helpers/main-sync-entry-harness";

const lanManagerState = vi.hoisted(() => ({
  capturedDeps: null as Record<string, unknown> | null,
  calls: [] as string[],
}));

vi.mock("../src/sync/lan-auto-connect", () => ({
  LanAutoConnectManager: class {
    deps: Record<string, unknown>;
    constructor(deps: Record<string, unknown>) {
      this.deps = deps;
      lanManagerState.capturedDeps = deps;
    }
    start(): void { lanManagerState.calls.push("start"); }
    stop(): void { lanManagerState.calls.push("stop"); }
    resetTransport(): void { lanManagerState.calls.push("resetTransport"); }
    async acquire(): Promise<null> {
      lanManagerState.calls.push("acquire");
      return null;
    }
    noteAppHidden(): void { lanManagerState.calls.push("noteAppHidden"); }
    noteAppVisible(): void { lanManagerState.calls.push("noteAppVisible"); }
    finishSyncRound(): void { lanManagerState.calls.push("finishSyncRound"); }
  },
}));

const signalFactories = vi.hoisted(() => ({
  createOneDriveLanSignalTransport: vi.fn(() => ({ kind: "onedrive" })),
  createWebDavLanSignalTransport: vi.fn(() => ({ kind: "webdav" })),
}));

vi.mock("../src/onedrive/lan-signal-transport", () => ({
  createOneDriveLanSignalTransport: signalFactories.createOneDriveLanSignalTransport,
}));

vi.mock("../src/providers/webdav/webdav-lan-signal-transport", () => ({
  createWebDavLanSignalTransport: signalFactories.createWebDavLanSignalTransport,
}));

function activateWebDav(plugin: EasySyncPlugin): void {
  plugin.cloudSettings = {
    provider: "webdav",
    webdav: { coordinates: { url: "https://dav.example.test" } },
  } as never;
}

/** 连接态 runtime 替身：peek 直接给出 provider 与 client。 */
function attachConnectedRuntime(
  plugin: EasySyncPlugin,
  provider: Record<string, unknown>,
  client: Record<string, unknown>,
): void {
  plugin.webdavRuntime = {
    peek: () => ({
      provider,
      client,
      scope: {},
      identityState: "verified",
      scopeId: "scope-1",
      ledgerTrusted: false,
      rootLabel: "https://dav.example.test",
    }),
  } as never;
}

function makeOneDriveLanFake(): Record<string, unknown> {
  return {
    setLanAcceleration: vi.fn(),
    setLanDiagnostics: vi.fn(),
    setLanContentSource: vi.fn(),
    setLanSourceProvider: vi.fn(),
    getRemoteItemMetadata: vi.fn(async () => ({ eTag: "onedrive-etag" })),
  };
}

function makeWebDavLanFake(): Record<string, unknown> {
  return {
    setLanAcceleration: vi.fn(),
    setLanDiagnostics: vi.fn(),
    setLanContentSource: vi.fn(),
    setLanSourceProvider: vi.fn(),
    getRemoteItemMetadata: vi.fn(async () => ({ eTag: "webdav-etag" })),
  };
}

async function loadManager(plugin: EasySyncPlugin): Promise<void> {
  // 默认值自 2026-12-29 起为新装关闭；这些用例验证开关打开时的活动云端接线。
  plugin.lanAccelerationEnabled = true;
  plugin.lanController.applyAutoConnectRuntime();
  await plugin.lanController.whenAutoConnectLoaded();
}

describe("LAN wiring follows the active cloud", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    lanManagerState.capturedDeps = null;
    lanManagerState.calls = [];
    signalFactories.createOneDriveLanSignalTransport.mockClear();
    signalFactories.createWebDavLanSignalTransport.mockClear();
  });

  it("creates the WebDAV signal transport from the connected runtime while WebDAV is active", async () => {
    const plugin = makePlugin();
    plugin.i18n = { t: (key: string) => key } as never;
    const webdav = makeWebDavLanFake();
    const client = { endpoint: "https://dav.example.test" };
    attachConnectedRuntime(plugin, webdav, client);
    activateWebDav(plugin);
    plugin.onedrive = makeOneDriveLanFake() as never;

    await loadManager(plugin);

    const deps = lanManagerState.capturedDeps as {
      createTransport: () => unknown;
    };
    expect(deps).not.toBeNull();
    expect(deps.createTransport()).toEqual({ kind: "webdav" });
    expect(signalFactories.createWebDavLanSignalTransport)
      .toHaveBeenCalledWith(client);
    expect(signalFactories.createOneDriveLanSignalTransport)
      .not.toHaveBeenCalled();
  });

  it("creates the OneDrive signal transport while OneDrive is active", async () => {
    const plugin = makePlugin();
    plugin.i18n = { t: (key: string) => key } as never;
    (plugin.app.vault as { getName?: () => string }).getName = () => "test-vault";
    const onedrive = makeOneDriveLanFake();
    plugin.onedrive = onedrive as never;

    await loadManager(plugin);

    const deps = lanManagerState.capturedDeps as {
      createTransport: () => unknown;
    };
    expect(deps.createTransport()).toEqual({ kind: "onedrive" });
    expect(signalFactories.createOneDriveLanSignalTransport)
      .toHaveBeenCalledWith(onedrive, "test-vault");
    expect(signalFactories.createWebDavLanSignalTransport)
      .not.toHaveBeenCalled();
  });

  it("throws a transport failure instead of fabricating a channel when WebDAV is active but not connected", async () => {
    const plugin = makePlugin();
    plugin.i18n = { t: (key: string) => key } as never;
    activateWebDav(plugin);
    // runtime 未连接：peek 返回 null。
    plugin.webdavRuntime = { peek: () => null } as never;
    plugin.onedrive = makeOneDriveLanFake() as never;

    await loadManager(plugin);

    const deps = lanManagerState.capturedDeps as {
      createTransport: () => unknown;
    };
    expect(() => deps.createTransport())
      .toThrow("WebDAV runtime is not connected");
    expect(signalFactories.createWebDavLanSignalTransport)
      .not.toHaveBeenCalled();
    expect(signalFactories.createOneDriveLanSignalTransport)
      .not.toHaveBeenCalled();
  });

  it("installs the source seam on the active cloud and clears the other side", async () => {
    const plugin = makePlugin();
    const onedrive = makeOneDriveLanFake();
    const webdav = makeWebDavLanFake();
    plugin.onedrive = onedrive as never;
    attachConnectedRuntime(plugin, webdav, {});
    activateWebDav(plugin);
    await loadManager(plugin);

    plugin.lanController.applySourceOwnership();

    // 活动云端拿到 seam；被切走的一侧清源（setLanSourceProvider(null)）。
    expect((webdav.setLanSourceProvider as ReturnType<typeof vi.fn>))
      .toHaveBeenCalledWith(expect.objectContaining({ acquire: expect.any(Function) }));
    expect((onedrive.setLanSourceProvider as ReturnType<typeof vi.fn>))
      .toHaveBeenCalledWith(null);

    // 切回 OneDrive：镜像清源。
    plugin.cloudSettings = { provider: "onedrive", webdav: null } as never;
    plugin.lanController.applySourceOwnership();
    expect((webdav.setLanSourceProvider as ReturnType<typeof vi.fn>))
      .toHaveBeenLastCalledWith(null);
    expect((onedrive.setLanSourceProvider as ReturnType<typeof vi.fn>))
      .toHaveBeenLastCalledWith(expect.objectContaining({ acquire: expect.any(Function) }));
  });

  it("runs a manual sync round without prewarming and releases the receiver at round end", async () => {
    const plugin = makePlugin();
    plugin.i18n = { t: (key: string) => key } as never;
    const onedrive = makeOneDriveLanFake();
    const webdav = makeWebDavLanFake();
    plugin.onedrive = onedrive as never;
    attachConnectedRuntime(plugin, webdav, {});
    activateWebDav(plugin);
    plugin.platformFacts = { isMobileApp: true } as never;
    plugin.state = { lastSyncTime: 1, planReviewActive: false } as never;
    plugin.syncExecutor = {
      isRunning: false,
      run: vi.fn().mockResolvedValue(okResult()),
    } as never;
    vi.spyOn(plugin as never, "ensureWebDavSyncReady").mockResolvedValue(true);
    vi.spyOn(plugin as never, "dispatchV2StateLoadBlockIfPresent")
      .mockResolvedValue(false);
    const warning = vi.spyOn(plugin as never, "showVaultCloudClientWarningOnce")
      .mockResolvedValue(undefined);
    vi.spyOn(plugin as never, "preparePublic113MigrationSettings")
      .mockResolvedValue(undefined);
    vi.spyOn(plugin as never, "reconcileCommunityPluginParticipationFromLocalBundles")
      .mockResolvedValue(undefined);
    vi.spyOn(plugin as never, "prepareCommunityPluginJoinsForSync")
      .mockResolvedValue({ authorizations: [] });
    await loadManager(plugin);
    const run = vi.spyOn(plugin.syncExecutor, "run");

    await plugin.startManualSync();

    expect(run).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledWith("manual");
    // 2026-12-29: no unconditional prewarm before the scan/plan; only a real
    // qualifying download may call acquire. The round end releases mobile's
    // receiver channel.
    expect(lanManagerState.calls).not.toContain("acquire");
    expect(lanManagerState.calls).toContain("finishSyncRound");
  });

  it("forwards app visibility to the manager", async () => {
    const plugin = makePlugin();
    plugin.onedrive = makeOneDriveLanFake() as never;
    await loadManager(plugin);

    plugin.lanController.noteAppHidden();
    plugin.lanController.noteAppVisible();
    expect(lanManagerState.calls).toContain("noteAppHidden");
    expect(lanManagerState.calls).toContain("noteAppVisible");
  });

  it("reads the serve-gate remote ETag from the active cloud", async () => {
    const plugin = makePlugin();
    (plugin.app.vault as { getName?: () => string }).getName = () => "test-vault";
    const onedrive = makeOneDriveLanFake();
    const webdav = makeWebDavLanFake();
    plugin.onedrive = onedrive as never;
    attachConnectedRuntime(plugin, webdav, {});
    activateWebDav(plugin);

    const deps = plugin.lanController.serveGateDeps();

    await expect(deps.readRemoteETag("notes/a.md")).resolves.toBe("webdav-etag");
    expect((webdav.getRemoteItemMetadata as ReturnType<typeof vi.fn>))
      .toHaveBeenCalledWith("test-vault", "notes/a.md");
    expect((onedrive.getRemoteItemMetadata as ReturnType<typeof vi.fn>))
      .not.toHaveBeenCalled();

    plugin.cloudSettings = { provider: "onedrive", webdav: null } as never;
    await expect(deps.readRemoteETag("notes/a.md")).resolves.toBe("onedrive-etag");
    expect((onedrive.getRemoteItemMetadata as ReturnType<typeof vi.fn>))
      .toHaveBeenCalledWith("test-vault", "notes/a.md");
  });
});
