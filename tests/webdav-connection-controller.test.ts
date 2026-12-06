import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import type { WebDavCloudConnectionV1 } from "../src/cloud/cloud-settings";
import {
  WebDavConnectionController,
  type WebDavConnectionControllerPorts,
} from "../src/ui/webdav-connection-controller";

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
});
