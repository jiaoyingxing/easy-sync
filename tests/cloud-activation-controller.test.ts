import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import type { CloudSettingsV1 } from "../src/cloud/cloud-settings";
import {
  CloudActivationController,
  type CloudActivationControllerPorts,
} from "../src/ui/cloud-activation-controller";

const connection = {
  coordinates: {
    url: "https://nas.example.com",
    username: "alice",
    rootPrefix: "EasySync",
  },
  credentialRevision: 1,
  lastTest: null,
} as never;

function makeController(overrides: Partial<CloudActivationControllerPorts> = {}) {
  let settings: CloudSettingsV1 = {
    provider: "onedrive",
    webdav: connection,
  };
  let firstManual = false;
  const order: string[] = [];
  const state = {
    bindAccount: vi.fn(async () => undefined),
    webDavLedgerRebuildMarker: null,
    replaceWebDavLedgerRebuildMarker: vi.fn(async () => undefined),
  };
  const executor = {
    setProvider: vi.fn(() => true),
  };
  const runtime = {
    connect: vi.fn(async () => ({
      provider: { id: "webdav-provider" },
      scope: { accountId: "account" },
      rootLabel: "/vault",
      identityState: "verified",
    })),
    invalidate: vi.fn(),
  };
  const showBusyHint = vi.fn();
  const showBusyNotice = vi.fn();
  const diag = { warn: vi.fn(), log: vi.fn() };
  const applyLanAccelerationRuntime = vi.fn();
  const applyLanSourceOwnership = vi.fn();
  const ports: CloudActivationControllerPorts = {
    getCloudSettings: () => settings,
    setCloudSettings: (next) => {
      order.push("set");
      settings = next;
    },
    getActivationFirstManualPending: () => firstManual,
    setActivationFirstManualPending: (value) => {
      order.push(`first:${value}`);
      firstManual = value;
    },
    getWebDavRuntime: () => runtime as never,
    setWebDavRuntime: vi.fn(),
    isWebDavActive: () => settings.provider === "webdav",
    getAuth: () => null,
    getSyncExecutor: () => executor as never,
    getOneDrive: () => ({ id: "onedrive" }) as never,
    getState: () => state as never,
    ensureStateLoaded: vi.fn(async () => undefined),
    hasCompletedSyncState: () => false,
    saveSyncSettings: vi.fn(async () => {
      order.push("save");
    }),
    isSyncPathBusy: vi.fn(() => false),
    reloadStateForActiveBook: vi.fn(async () => {
      order.push("reload");
    }),
    refreshSettings: vi.fn(() => {
      order.push("refresh");
    }),
    showSyncBusyHint: showBusyHint,
    showSyncModeBusyNotice: showBusyNotice,
    getApp: () => ({ secretStorage: null, vault: { getName: () => "vault" } } as unknown as App),
    getI18n: () => ({ t: ((key: string) => key) as never }),
    getDiag: () => diag,
    readCapabilityProfile: vi.fn(async () => null),
    writeCapabilityProfile: vi.fn(async () => undefined),
    reportSyncUnavailable: vi.fn(),
    getPluginVersion: () => "1.7.4",
    applyLanAccelerationRuntime,
    applyLanSourceOwnership,
    ...overrides,
  };
  return {
    controller: new CloudActivationController(ports),
    ports,
    order,
    state,
    executor,
    runtime,
    showBusyHint,
    showBusyNotice,
    applyLanAccelerationRuntime,
    applyLanSourceOwnership,
    settings: () => settings,
    firstManual: () => firstManual,
  };
}

describe("CloudActivationController", () => {
  it("switches in order and sets the first-manual gate", async () => {
    const fixture = makeController();
    const invalidate = vi
      .spyOn(fixture.controller, "invalidateWebDavRuntime")
      .mockImplementation(() => {
        fixture.order.push("invalidate");
      });

    await expect(fixture.controller.switchActiveCloud("webdav")).resolves.toBe(true);

    expect(fixture.order).toEqual([
      "set",
      "first:true",
      "save",
      "invalidate",
      "reload",
      "refresh",
    ]);
    expect(fixture.settings().provider).toBe("webdav");
    expect(fixture.firstManual()).toBe(true);
    expect(invalidate).toHaveBeenCalledOnce();
  });

  it("rolls settings and the gate back when saving fails, before invalidating runtime", async () => {
    const fixture = makeController();
    const save = vi.fn(async () => {
      throw new Error("disk full");
    });
    const controller = new CloudActivationController({
      ...fixture.ports,
      saveSyncSettings: save,
    });
    const invalidate = vi.spyOn(controller, "invalidateWebDavRuntime");

    await expect(controller.switchActiveCloud("webdav")).rejects.toThrow("disk full");
    expect(invalidate).not.toHaveBeenCalled();
    expect(fixture.settings().provider).toBe("onedrive");
    expect(fixture.firstManual()).toBe(false);
  });

  it("rejects a busy switch before writing anything", async () => {
    const fixture = makeController({ isSyncPathBusy: () => true });
    await expect(fixture.controller.switchActiveCloud("webdav")).resolves.toBe(false);
    expect(fixture.showBusyNotice).toHaveBeenCalledOnce();
    expect(fixture.order).toEqual([]);
  });

  it("keeps provider kind unwritten when setProvider refuses", async () => {
    const fixture = makeController();
    fixture.executor.setProvider.mockReturnValue(false);

    await expect(fixture.controller.ensureWebDavSyncReady()).resolves.toBe(false);

    expect(fixture.showBusyHint).toHaveBeenCalledOnce();
    expect(fixture.state.bindAccount).not.toHaveBeenCalled();
    expect(fixture.applyLanAccelerationRuntime).not.toHaveBeenCalled();
  });

  it("binds identity and installs LAN after a successful WebDAV provider switch", async () => {
    const fixture = makeController();

    await expect(fixture.controller.ensureWebDavSyncReady()).resolves.toBe(true);

    expect(fixture.executor.setProvider).toHaveBeenCalledWith(
      expect.objectContaining({ id: "webdav-provider" }),
      expect.objectContaining({ accountId: "account" }),
    );
    expect(fixture.state.bindAccount).toHaveBeenCalledWith("account");
    expect(fixture.applyLanAccelerationRuntime).toHaveBeenCalledOnce();
  });

  it("returns neutral WebDAV readiness and passes OneDrive auth facts through", () => {
    const webdav = makeController({
      getCloudSettings: () => ({ provider: "webdav", webdav: connection }),
      isWebDavActive: () => true,
    });
    expect(webdav.controller.activeCloudReadiness()).toEqual({
      provider: "webdav",
      initializing: false,
      loggedIn: true,
      loginPending: false,
      sessionPending: false,
    });

    const withAuth = makeController({
      getAuth: () => ({
        isInitializing: true,
        isPending: true,
        isSessionPending: true,
        authState: { isLoggedIn: true },
      }) as never,
    });
    expect(withAuth.controller.activeCloudReadiness()).toEqual({
      provider: "onedrive",
      initializing: true,
      loggedIn: true,
      loginPending: true,
      sessionPending: true,
    });
  });
});
