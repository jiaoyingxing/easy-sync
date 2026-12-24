import { beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import {
  withSavedWebDavConnection,
  type WebDavCloudConnectionV1,
} from "../src/cloud/cloud-settings";
import {
  WebDavConnectionController,
  type WebDavConnectionControllerPorts,
} from "../src/ui/webdav-connection-controller";

const saveGate = vi.hoisted(() => ({
  precheck: vi.fn(),
  controllerSubmit: vi.fn(),
  readPassword: vi.fn(async () => "saved-password"),
  writePassword: vi.fn(async () => undefined),
  transport: vi.fn(async () => {
    throw new Error("network down");
  }),
  modalResult: { current: null as unknown },
}));

vi.mock("../src/cloud/cloud-connection-controller", () => ({
  createCloudConnectionController: () => ({ submit: saveGate.controllerSubmit }),
}));
vi.mock("../src/cloud/cloud-secrets", () => ({
  createCloudSecrets: () => ({
    readWebDavPassword: saveGate.readPassword,
    saveWebDavPassword: saveGate.writePassword,
  }),
}));
vi.mock("../src/providers/webdav/webdav-probe", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../src/providers/webdav/webdav-probe")
  >();
  return {
    ...actual,
    createRequestUrlWebDavTransport: () => saveGate.transport,
  };
});
vi.mock("../src/cloud/webdav-root-precheck", () => ({
  precheckWebDavRoot: saveGate.precheck,
}));
vi.mock("../src/ui/webdav-config-modal", () => ({
  WebDavConfigModal: class {
    private readonly options: {
      submit: (draft: unknown, report: (update: unknown) => void) => Promise<unknown>;
    };

    constructor(options: {
      submit: (draft: unknown, report: (update: unknown) => void) => Promise<unknown>;
    }) {
      this.options = options;
    }

    async openAndWait(): Promise<boolean> {
      saveGate.modalResult.current = await this.options.submit({
        url: "https://dav.example.com",
        username: "alice",
        rootPrefix: "Notes",
        password: "",
      }, () => undefined);
      return false;
    }
  },
}));

function connection(): WebDavCloudConnectionV1 {
  return {
    coordinates: {
      endpoint: "https://dav.example.com",
      rootPath: "/vault",
      username: "alice",
    },
    lastTest: null,
  } as unknown as WebDavCloudConnectionV1;
}

function makeController(overrides: Partial<WebDavConnectionControllerPorts> = {}) {
  const read = vi.fn(async () => "{}");
  const write = vi.fn(async () => undefined);
  const mkdir = vi.fn(async () => undefined);
  const show = vi.fn();
  const warn = vi.fn();
  const app = {
    vault: {
      configDir: ".obsidian",
      getName: () => "vault",
      adapter: { read, write, mkdir },
    },
  } as unknown as App;
  const ports: WebDavConnectionControllerPorts = {
    getApp: () => app,
    getPluginId: () => "easy-sync",
    getPluginVersion: () => "1.7.4",
    getI18n: () => ({ t: ((key: string) => key) as never }),
    getDiag: () => ({ warn }),
    getNoticeCenter: () => ({ show }),
    getWebDavConnection: () => connection(),
    isWebDavProviderActive: () => false,
    getHasSavedPassword: () => false,
    setHasSavedPassword: vi.fn(),
    applyWebDavConnection: vi.fn(),
    restoreCloudSettings: vi.fn(),
    saveSyncSettings: vi.fn(async () => undefined),
    invalidateRuntime: vi.fn(),
    shouldConfirmActivation: vi.fn(async () => false),
    confirmActivation: vi.fn(async () => true),
    switchActiveCloud: vi.fn(async () => true),
    isSyncPathBusy: vi.fn(() => false),
    showSyncModeBusyNotice: vi.fn(),
    refreshSettings: vi.fn(),
    refreshStatusBar: vi.fn(),
    ...overrides,
  };
  return {
    controller: new WebDavConnectionController(ports),
    read,
    write,
    mkdir,
    show,
    warn,
  };
}

describe("WebDavConnectionController", () => {
  beforeEach(() => {
    saveGate.precheck.mockReset();
    saveGate.controllerSubmit.mockReset();
    saveGate.readPassword.mockClear();
    saveGate.writePassword.mockClear();
    saveGate.transport.mockClear();
    saveGate.modalResult.current = null;
  });

  it("reads the capability profile from the WebDAV-coordinate book cache", async () => {
    const { controller, read } = makeController();
    expect(await controller.readWebDavCapabilityProfile()).toBeNull();

    const path = read.mock.calls[0][0] as string;
    expect(path).toContain("plugins/easy-sync");
    expect(path).toContain("cache/webdav-capability-profile.json");
    expect(path).not.toContain("onedrive");
  });

  it("writes a profile and only warns when the cache cannot be written", async () => {
    const { controller, write, mkdir, warn } = makeController();
    await controller.writeWebDavCapabilityProfile({} as never);
    expect(mkdir).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledWith(
      expect.stringContaining("cache/webdav-capability-profile.json"),
      "{}",
    );
    expect(warn).not.toHaveBeenCalled();

    write.mockRejectedValueOnce(new Error("read-only"));
    await controller.writeWebDavCapabilityProfile({} as never);
    expect(warn).toHaveBeenCalledWith(
      "state",
      "webdav capability profile not written; the next save re-probes in full",
      expect.anything(),
    );
  });

  it("maps runtime failures to the existing neutral notice copy", () => {
    const { controller, show, warn } = makeController();
    const error = Object.assign(new Error("full"), {
      name: "WebDavRuntimeError",
      reason: "storage-full",
    });

    controller.reportWebDavSyncUnavailable(error);

    expect(warn).toHaveBeenCalledWith(
      "execute",
      "webdav sync unavailable",
      expect.anything(),
    );
    expect(show).toHaveBeenCalledWith(expect.objectContaining({
      key: "webdav-sync-unavailable",
      message: expect.stringContaining("storageFull"),
    }));
  });

  it.each([
    ["other-vault", "settings.webdav.rootPrefix.otherVault"],
    ["root-unwritable", "notice.webdav.runtime.rootUnwritable"],
    ["root-missing", "syncView.failure.webdavRootMissing"],
    ["ledger-unrebuildable", "notice.webdav.runtime.ledgerUnrebuildable"],
    ["capability-missing", "syncView.failure.webdavCapabilityMissing"],
  ] as const)(
    "keeps the runtime reason %s out of the unknown fallback",
    (reason, expectedKey) => {
      const { controller, show } = makeController();
      controller.reportWebDavSyncUnavailable(Object.assign(new Error(reason), {
        name: "WebDavRuntimeError",
        reason,
      }));

      expect(show).toHaveBeenCalledWith(expect.objectContaining({
        key: "webdav-sync-unavailable",
        message: expectedKey,
      }));
    },
  );

  it("rolls in-memory settings back and keeps the runtime when saving the connection fails (C3)", async () => {
    const original = connection();
    let settings: {
      provider: "onedrive" | "webdav";
      webdav: WebDavCloudConnectionV1 | null;
    } = { provider: "webdav", webdav: original };
    const saveSyncSettings = vi.fn(async () => {
      throw new Error("disk full");
    });
    const invalidateRuntime = vi.fn();
    const ports: WebDavConnectionControllerPorts = {
      getApp: () => ({
        vault: {
          configDir: ".obsidian",
          getName: () => "vault",
          adapter: {},
        },
      } as unknown as App),
      getPluginId: () => "easy-sync",
      getPluginVersion: () => "1.7.4",
      getI18n: () => ({ t: ((key: string) => key) as never }),
      getDiag: () => ({ warn: vi.fn() }),
      getNoticeCenter: () => ({ show: vi.fn() }),
      getWebDavConnection: () => settings.webdav,
      isWebDavProviderActive: () => settings.provider === "webdav",
      getHasSavedPassword: () => true,
      setHasSavedPassword: vi.fn(),
      applyWebDavConnection: (next) => {
        settings = withSavedWebDavConnection(settings, next);
      },
      restoreCloudSettings: (previous) => {
        settings = { provider: previous.provider, webdav: previous.webdav };
      },
      saveSyncSettings,
      invalidateRuntime,
      shouldConfirmActivation: vi.fn(async () => false),
      confirmActivation: vi.fn(async () => true),
      switchActiveCloud: vi.fn(async () => true),
      isSyncPathBusy: vi.fn(() => false),
      showSyncModeBusyNotice: vi.fn(),
      refreshSettings: vi.fn(),
      refreshStatusBar: vi.fn(),
    };
    const controller = new WebDavConnectionController(ports);
    const next = {
      ...original,
      coordinates: {
        endpoint: "https://new.example.com",
        rootPath: "/new",
        username: "alice",
      },
    } as unknown as WebDavCloudConnectionV1;

    await expect(controller.persistWebDavConnection(next))
      .rejects.toThrow("disk full");
    // Failed save: the unsaved coordinates must not stay in memory, and the
    // still-working runtime must not have been invalidated.
    expect(settings).toEqual({ provider: "webdav", webdav: original });
    expect(invalidateRuntime).not.toHaveBeenCalled();

    // Clearing the connection fails to persist too: the previous provider and
    // coordinates survive instead of flipping the in-memory cloud to OneDrive.
    await expect(controller.persistWebDavConnection(null))
      .rejects.toThrow("disk full");
    expect(settings).toEqual({ provider: "webdav", webdav: original });
    expect(invalidateRuntime).not.toHaveBeenCalled();

    saveSyncSettings.mockImplementation(async () => undefined);
    await controller.persistWebDavConnection(next);
    expect(settings).toEqual({ provider: "webdav", webdav: next });
    expect(invalidateRuntime).toHaveBeenCalledOnce();
  });

  it.each([
    ["unverifiable", "settings.webdav.rootPrefix.unverifiable"],
    ["existing-content", "settings.webdav.rootPrefix.existingContent"],
    ["other-vault", "settings.webdav.rootPrefix.otherVault"],
    ["takeover-required", "settings.webdav.rootPrefix.takeoverRequired"],
  ] as const)(
    "blocks saving and activation when precheck returns %s",
    async (kind, expectedMessage) => {
      const switchActiveCloud = vi.fn(async () => true);
      const saveSyncSettings = vi.fn(async () => undefined);
      const { controller, show } = makeController({
        switchActiveCloud,
        saveSyncSettings,
      });
      saveGate.precheck.mockResolvedValue({
        action: "refuse",
        kind,
        ...(kind === "existing-content" ? { entryCount: 1 } : {}),
      });

      await controller.openWebDavConfig();

      expect(saveGate.controllerSubmit).not.toHaveBeenCalled();
      expect(saveSyncSettings).not.toHaveBeenCalled();
      expect(switchActiveCloud).not.toHaveBeenCalled();
      expect(saveGate.modalResult.current).toEqual({
        ok: false,
        message: expectedMessage,
        rootPrefixError: expectedMessage,
      });
      expect(show).toHaveBeenCalledWith(expect.objectContaining({
        message: expectedMessage,
      }));
    },
  );

  it("keeps saving and activation working when precheck allows the root", async () => {
    const switchActiveCloud = vi.fn(async () => true);
    const { controller, show } = makeController({ switchActiveCloud });
    saveGate.precheck.mockResolvedValue({ action: "allow", kind: "empty" });
    saveGate.controllerSubmit.mockResolvedValue({ ok: true, connection: connection() });

    await controller.openWebDavConfig();

    expect(saveGate.precheck).toHaveBeenCalledOnce();
    expect(saveGate.controllerSubmit).toHaveBeenCalledOnce();
    expect(switchActiveCloud).toHaveBeenCalledWith("webdav");
    expect(saveGate.modalResult.current).toEqual({ ok: true });
    expect(show).not.toHaveBeenCalledWith(expect.objectContaining({
      key: "webdav-root-precheck-refused",
    }));
  });

  it("passes the committed local scope into the root precheck", async () => {
    const localScope = { providerKind: "webdav", endpointId: "https://dav.example.com" };
    const { controller } = makeController({
      getLocalCommittedScope: () => localScope as never,
    });
    saveGate.precheck.mockResolvedValue({ action: "allow", kind: "own" });
    saveGate.controllerSubmit.mockResolvedValue({ ok: true, connection: connection() });

    await controller.openWebDavConfig();

    expect(saveGate.precheck).toHaveBeenCalledWith(
      expect.objectContaining({ localScope }),
    );
  });

  it("blocks a real precheck failure before controller.submit or activation", async () => {
    const actualPrecheck = await vi.importActual<
      typeof import("../src/cloud/webdav-root-precheck")
    >("../src/cloud/webdav-root-precheck");
    saveGate.precheck.mockImplementation(actualPrecheck.precheckWebDavRoot);
    saveGate.controllerSubmit.mockResolvedValue({ ok: true, connection: connection() });
    const switchActiveCloud = vi.fn(async () => true);
    const { controller, show } = makeController({ switchActiveCloud });

    await controller.openWebDavConfig();

    expect(saveGate.transport).toHaveBeenCalled();
    expect(saveGate.controllerSubmit).not.toHaveBeenCalled();
    expect(switchActiveCloud).not.toHaveBeenCalled();
    expect(saveGate.modalResult.current).toEqual({
      ok: false,
      message: "settings.webdav.rootPrefix.unverifiable",
      rootPrefixError: "settings.webdav.rootPrefix.unverifiable",
    });
    expect(show).toHaveBeenCalledWith(expect.objectContaining({
      message: "settings.webdav.rootPrefix.unverifiable",
    }));
  });
});
