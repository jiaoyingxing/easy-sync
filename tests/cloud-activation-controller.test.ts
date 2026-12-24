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

function makeController(
  overrides: Partial<CloudActivationControllerPorts> = {},
  options: { provider?: "onedrive" | "webdav"; busy?: boolean } = {},
) {
  let settings: CloudSettingsV1 = {
    provider: options.provider ?? "onedrive",
    webdav: connection,
  };
  let firstManual = false;
  let busy = options.busy === true;
  const order: string[] = [];
  let boundAccountId = "";
  const state = {
    get boundAccountId() {
      return boundAccountId;
    },
    bindAccount: vi.fn(async (accountId: string) => {
      boundAccountId = accountId;
    }),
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
  const notifyOneDriveActivationFailed = vi.fn();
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
    isSyncPathBusy: vi.fn(() => busy),
    reloadStateForActiveBook: vi.fn(async () => {
      order.push("reload");
    }),
    refreshSettings: vi.fn(() => {
      order.push("refresh");
    }),
    showSyncBusyHint: showBusyHint,
    showSyncModeBusyNotice: showBusyNotice,
    notifyOneDriveActivationFailed,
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
    notifyOneDriveActivationFailed,
    setBusy: (value: boolean) => {
      busy = value;
    },
    applyLanAccelerationRuntime,
    applyLanSourceOwnership,
    settings: () => settings,
    firstManual: () => firstManual,
    /** Mirrors `resetSyncState()` / `StateManager.reset()` clearing the ledger identity. */
    clearBoundAccount: () => {
      boundAccountId = "";
    },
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

  it("retries a failed WebDAV identity binding on later rounds after the provider is active (C4)", async () => {
    const fixture = makeController();
    fixture.state.bindAccount.mockRejectedValueOnce(new Error("ledger busy"));

    await expect(fixture.controller.ensureWebDavSyncReady()).resolves.toBe(true);
    expect(fixture.state.bindAccount).toHaveBeenCalledTimes(1);
    expect(fixture.executor.setProvider).toHaveBeenCalledTimes(1);

    // The executor already holds the WebDAV provider, but the binding never
    // landed: the early-return round must try again instead of staying stuck
    // with an empty boundAccountId until restart.
    await expect(fixture.controller.ensureWebDavSyncReady()).resolves.toBe(true);
    expect(fixture.state.bindAccount).toHaveBeenCalledTimes(2);
    expect(fixture.executor.setProvider).toHaveBeenCalledTimes(1);

    // Once bound, later ready checks no longer touch the ledger.
    await expect(fixture.controller.ensureWebDavSyncReady()).resolves.toBe(true);
    expect(fixture.state.bindAccount).toHaveBeenCalledTimes(2);
  });

  it("re-binds after reset clears the ledger identity while the WebDAV provider stays active (C4)", async () => {
    const fixture = makeController();

    await expect(fixture.controller.ensureWebDavSyncReady()).resolves.toBe(true);
    expect(fixture.state.bindAccount).toHaveBeenCalledTimes(1);
    expect(fixture.executor.setProvider).toHaveBeenCalledTimes(1);

    // resetSyncState()/StateManager.reset() clears boundAccountId; the executor
    // stays on the WebDAV provider (activeSyncProviderKind === "webdav").
    fixture.clearBoundAccount();
    await expect(fixture.controller.ensureWebDavSyncReady()).resolves.toBe(true);

    // The early-return round must notice the ledger no longer holds the identity
    // and bind again; a stale boolean latch would keep skipping it and every
    // later commit would be rejected for an empty accountId until restart.
    expect(fixture.state.bindAccount).toHaveBeenCalledTimes(2);
    expect(fixture.state.bindAccount).toHaveBeenLastCalledWith("account");
    expect(fixture.executor.setProvider).toHaveBeenCalledTimes(1);
    expect(fixture.state.boundAccountId).toBe("account");

    // Bound again: a later ready check does not touch the ledger.
    await expect(fixture.controller.ensureWebDavSyncReady()).resolves.toBe(true);
    expect(fixture.state.bindAccount).toHaveBeenCalledTimes(2);
  });

  it("reinstalls WebDAV after a busy invalidate leaves the OneDrive restore pending", async () => {
    const fixture = makeController();

    await expect(fixture.controller.ensureWebDavSyncReady()).resolves.toBe(true);
    fixture.executor.setProvider.mockReturnValueOnce(false);
    fixture.controller.invalidateWebDavRuntime();
    expect(fixture.executor.setProvider).toHaveBeenCalledTimes(2);

    await expect(fixture.controller.ensureWebDavSyncReady()).resolves.toBe(true);

    expect(fixture.executor.setProvider).toHaveBeenCalledTimes(3);
    expect(fixture.executor.setProvider.mock.calls[2]?.[0]).toMatchObject({
      id: "webdav-provider",
    });
  });

  it("keeps the OneDrive activation intent across a busy switch and retries once idle (C5)", async () => {
    vi.useFakeTimers();
    try {
      const fixture = makeController({}, { provider: "webdav", busy: true });
      const authState = {
        authState: { isLoggedIn: true, accountId: "account" },
        isPending: false,
        isSessionPending: false,
      };
      const controller = new CloudActivationController({
        ...fixture.ports,
        getAuth: () => authState as never,
      });
      vi.spyOn(controller, "confirmCloudActivation").mockResolvedValue(true);

      await expect(controller.confirmOneDriveActivation()).resolves.toBe(true);
      controller.handleOneDriveActivationProgress();
      await Promise.resolve();
      await Promise.resolve();
      // Busy: the intent survives, only the first attempt surfaces the busy
      // notice, and nothing was written.
      expect(fixture.settings().provider).toBe("webdav");
      expect(fixture.showBusyNotice).toHaveBeenCalledTimes(1);
      expect(fixture.ports.saveSyncSettings).not.toHaveBeenCalled();

      fixture.setBusy(false);
      await vi.advanceTimersByTimeAsync(7_000);
      for (let index = 0; index < 12; index += 1) await Promise.resolve();

      expect(fixture.settings().provider).toBe("onedrive");
      expect(fixture.ports.saveSyncSettings).toHaveBeenCalledTimes(1);
      // Retry attempts stay quiet; the user saw one busy notice.
      expect(fixture.showBusyNotice).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("captures a failed OneDrive activation switch, notifies the user, and clears the intent (C5)", async () => {
    const fixture = makeController({}, { provider: "webdav" });
    const authState = {
      authState: { isLoggedIn: true, accountId: "account" },
      isPending: false,
      isSessionPending: false,
    };
    const save = vi.fn(async () => {
      throw new Error("disk full");
    });
    const controller = new CloudActivationController({
      ...fixture.ports,
      getAuth: () => authState as never,
      saveSyncSettings: save,
    });
    vi.spyOn(controller, "confirmCloudActivation").mockResolvedValue(true);

    await expect(controller.confirmOneDriveActivation()).resolves.toBe(true);
    controller.handleOneDriveActivationProgress();
    for (let index = 0; index < 12; index += 1) await Promise.resolve();

    expect(fixture.settings().provider).toBe("webdav");
    expect(fixture.notifyOneDriveActivationFailed).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(1);
    // The intent is gone: a later auth-state tick must not keep retrying.
    controller.handleOneDriveActivationProgress();
    for (let index = 0; index < 12; index += 1) await Promise.resolve();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("keeps the confirmed OneDrive activation across a transient /me failure and switches once verification settles (C5 × P1-7)", async () => {
    const fixture = makeController({}, { provider: "webdav" });
    const auth = {
      // P1-7: the fresh login stored the token, but `/me` failed transiently.
      // The attempt is marked failed (`isPending` false) while the session stays
      // present and recoverable (`isLoggedIn`, empty accountId, session pending).
      authState: { isLoggedIn: true, accountId: "" },
      isPending: false,
      isSessionPending: true,
      isInitializing: false,
      browserAttemptFailed: true,
      deviceAttempt: null as { phase: string } | null,
    };
    const controller = new CloudActivationController({
      ...fixture.ports,
      getAuth: () => auth as never,
    });
    vi.spyOn(controller, "confirmCloudActivation").mockResolvedValue(true);
    await expect(controller.confirmOneDriveActivation()).resolves.toBe(true);

    controller.handleOneDriveActivationProgress();
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
    // The intent survives the failed attempt; no switch and no write yet.
    expect(fixture.settings().provider).toBe("webdav");
    expect(fixture.ports.saveSyncSettings).not.toHaveBeenCalled();

    // A later /me or credential-binding success settles the same session.
    auth.authState = { isLoggedIn: true, accountId: "account" };
    auth.isSessionPending = false;
    auth.browserAttemptFailed = false;
    controller.handleOneDriveActivationProgress();
    for (let index = 0; index < 12; index += 1) await Promise.resolve();

    expect(fixture.settings().provider).toBe("onedrive");
    expect(fixture.ports.saveSyncSettings).toHaveBeenCalledTimes(1);
    expect(fixture.firstManual()).toBe(true);
  });

  it("keeps the intent when a device-code login failed at /me before the account bound (C5 × P1-7)", async () => {
    const fixture = makeController({}, { provider: "webdav" });
    const auth = {
      authState: { isLoggedIn: true, accountId: "" },
      isPending: false,
      isSessionPending: true,
      isInitializing: false,
      browserAttemptFailed: false,
      deviceAttempt: { phase: "failed" } as { phase: string } | null,
    };
    const controller = new CloudActivationController({
      ...fixture.ports,
      getAuth: () => auth as never,
    });
    vi.spyOn(controller, "confirmCloudActivation").mockResolvedValue(true);
    await expect(controller.confirmOneDriveActivation()).resolves.toBe(true);

    controller.handleOneDriveActivationProgress();
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
    expect(fixture.settings().provider).toBe("webdav");

    auth.authState = { isLoggedIn: true, accountId: "account" };
    auth.isSessionPending = false;
    auth.deviceAttempt = null;
    controller.handleOneDriveActivationProgress();
    for (let index = 0; index < 12; index += 1) await Promise.resolve();
    expect(fixture.settings().provider).toBe("onedrive");
  });

  it("clears the retained intent when the failed attempt is explicitly cancelled (C5 × P1-7)", async () => {
    const fixture = makeController({}, { provider: "webdav" });
    const auth = {
      authState: { isLoggedIn: true, accountId: "" },
      isPending: false,
      isSessionPending: true,
      isInitializing: false,
      browserAttemptFailed: true,
      deviceAttempt: null as { phase: string } | null,
    };
    const controller = new CloudActivationController({
      ...fixture.ports,
      getAuth: () => auth as never,
    });
    vi.spyOn(controller, "confirmCloudActivation").mockResolvedValue(true);
    await expect(controller.confirmOneDriveActivation()).resolves.toBe(true);

    // Observe the open failed attempt: the intent is retained for its retry.
    controller.handleOneDriveActivationProgress();
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
    expect(fixture.settings().provider).toBe("webdav");

    // cancelPendingLogin(): the attempt disappears, but the stored token's
    // unverified session remains (isLoggedIn, empty accountId, session pending).
    auth.browserAttemptFailed = false;
    controller.handleOneDriveActivationProgress();
    for (let index = 0; index < 8; index += 1) await Promise.resolve();

    // A later verification success must not resurrect the cancelled intent.
    auth.authState = { isLoggedIn: true, accountId: "account" };
    auth.isSessionPending = false;
    controller.handleOneDriveActivationProgress();
    for (let index = 0; index < 12; index += 1) await Promise.resolve();
    expect(fixture.settings().provider).toBe("webdav");
    expect(fixture.ports.saveSyncSettings).not.toHaveBeenCalled();
  });

  it("clears the retained intent on logout (C5 × P1-7)", async () => {
    const fixture = makeController({}, { provider: "webdav" });
    const auth = {
      authState: { isLoggedIn: true, accountId: "" },
      isPending: false,
      isSessionPending: true,
      isInitializing: false,
      browserAttemptFailed: true,
      deviceAttempt: null as { phase: string } | null,
    };
    const controller = new CloudActivationController({
      ...fixture.ports,
      getAuth: () => auth as never,
    });
    vi.spyOn(controller, "confirmCloudActivation").mockResolvedValue(true);
    await expect(controller.confirmOneDriveActivation()).resolves.toBe(true);

    controller.handleOneDriveActivationProgress();
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
    expect(fixture.settings().provider).toBe("webdav");

    // auth.logout() clears the session and the failed attempt.
    auth.authState = { isLoggedIn: false, accountId: "" };
    auth.isSessionPending = false;
    auth.browserAttemptFailed = false;
    controller.handleOneDriveActivationProgress();

    // A fresh successful login afterwards must not reuse the old intent.
    auth.authState = { isLoggedIn: true, accountId: "account" };
    controller.handleOneDriveActivationProgress();
    for (let index = 0; index < 12; index += 1) await Promise.resolve();
    expect(fixture.settings().provider).toBe("webdav");
    expect(fixture.ports.saveSyncSettings).not.toHaveBeenCalled();
  });
});
