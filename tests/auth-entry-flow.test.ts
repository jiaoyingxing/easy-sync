import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  handleAuthEntryAction,
  resolveAuthEntryPresentation,
  type AuthEntryFlowHost,
} from "../src/ui/auth-entry-flow";

const modalState = vi.hoisted(() => ({
  action: "dismiss" as "reopen" | "cancel" | "dismiss",
  copy: false,
  opened: 0,
}));

vi.mock("../src/ui/auth-pending-modal", () => ({
  AuthPendingModal: class {
    private readonly onCopy?: () => void | Promise<void>;
    private readonly onReopen?: () => void;
    private readonly deps?: unknown;

    constructor(
      _app: unknown,
      _title: string,
      _message: string,
      _copyLabel: string,
      _reopenLabel: string,
      _cancelLabel: string,
      onCopy?: () => void | Promise<void>,
      onReopen?: () => void,
      deps?: unknown,
    ) {
      this.onCopy = onCopy;
      this.onReopen = onReopen;
      this.deps = deps;
      modalState.opened += 1;
    }

    async awaitAction(): Promise<{ action: typeof modalState.action }> {
      if (modalState.copy) await this.onCopy?.();
      if (modalState.action === "reopen") this.onReopen?.();
      return { action: modalState.action };
    }
  },
}));

const methodModalState = vi.hoisted(() => ({
  action: "dismiss" as "browser" | "device" | "dismiss",
  deviceRejects: false,
  captured: null as null | {
    browser: { title: string; description: string };
    device: { title: string; description: string };
    onBrowserSelect: () => void | Promise<void>;
    onDeviceSelect: () => Promise<unknown>;
  },
}));

vi.mock("../src/ui/auth-method-modal", () => ({
  AuthMethodModal: class {
    constructor(
      _app: unknown,
      browser: { title: string; description: string },
      device: { title: string; description: string },
      onBrowserSelect: () => void | Promise<void>,
      onDeviceSelect: () => Promise<unknown>,
    ) {
      methodModalState.captured = {
        browser,
        device,
        onBrowserSelect,
        onDeviceSelect,
      };
    }

    async awaitAction(): Promise<{ action: "browser" | "device" | "dismiss" }> {
      if (methodModalState.action === "browser") {
        // The real modal invokes the callback inside the option's click
        // handler — before any await — so login stays on the gesture chain.
        await methodModalState.captured?.onBrowserSelect();
        return { action: "browser" };
      }
      if (methodModalState.action === "device") {
        if (methodModalState.deviceRejects) {
          try {
            await methodModalState.captured?.onDeviceSelect();
          } catch {
            // The real modal stays open with the option re-enabled; the
            // entry-flow promise therefore never settles in this case.
            return new Promise(() => undefined);
          }
        } else {
          await methodModalState.captured?.onDeviceSelect();
          return { action: "device" };
        }
      }
      return { action: "dismiss" };
    }
  },
}));

const deviceModalState = vi.hoisted(() => ({
  opened: [] as Array<{ app: unknown; deps: Record<string, unknown> }>,
}));

vi.mock("../src/ui/auth-device-code-modal", () => ({
  AuthDeviceCodeModal: class {
    constructor(app: unknown, deps: Record<string, unknown>) {
      deviceModalState.opened.push({ app, deps });
    }

    open(): void {}
  },
}));

function makeHost(input: {
  isInitializing?: boolean;
  isLoggedIn?: boolean;
  isPending?: boolean;
  browserAttemptFailed?: boolean;
  pendingAuthUrl?: string | null;
  deviceAttempt?: Record<string, unknown> | null;
  login?: ReturnType<typeof vi.fn>;
  beginDeviceCodeLogin?: ReturnType<typeof vi.fn>;
  cancelPendingLogin?: ReturnType<typeof vi.fn>;
} = {}): {
  host: AuthEntryFlowHost;
  login: ReturnType<typeof vi.fn>;
  showNotice: ReturnType<typeof vi.fn>;
  pendingFlag: { value: boolean };
} {
  const pendingFlag = { value: input.isPending ?? false };
  const login = input.login ?? vi.fn().mockImplementation(() => {
    // Mirror AuthModule.login(): the browser opens synchronously, so the
    // attempt becomes pending before the promise settles.
    pendingFlag.value = true;
    return Promise.resolve();
  });
  const showNotice = vi.fn();
  const auth = {
    isInitializing: input.isInitializing ?? false,
    get isPending() {
      return pendingFlag.value;
    },
    pendingAuthUrl: input.pendingAuthUrl ?? null,
    deviceAttempt: input.deviceAttempt ?? null,
    browserAttemptFailed: input.browserAttemptFailed ?? false,
    authState: {
      isLoggedIn: input.isLoggedIn ?? false,
    },
    login,
    beginDeviceCodeLogin: input.beginDeviceCodeLogin
      ?? vi.fn().mockResolvedValue({}),
    cancelPendingLogin: input.cancelPendingLogin ?? vi.fn(),
  };
  return {
    host: {
      app: {} as AuthEntryFlowHost["app"],
      auth: auth as unknown as AuthEntryFlowHost["auth"],
      i18n: {
        t: (key: string) => key,
      },
      noticeCenter: {
        show: showNotice,
      },
    },
    login,
    showNotice,
    pendingFlag,
  };
}

describe("resolveAuthEntryPresentation", () => {
  it("uses the same native action semantics for initializing, pending, and idle login", () => {
    expect(resolveAuthEntryPresentation({
      isInitializing: true,
      isPending: false,
    })).toEqual({
      labelKey: "settings.account.checking",
      descriptionKey: "settings.account.desc.connecting",
      disabled: true,
      cta: false,
    });
    expect(resolveAuthEntryPresentation({
      isInitializing: false,
      isPending: true,
    })).toEqual({
      labelKey: "settings.account.confirmAfterBrowser",
      descriptionKey: "settings.account.desc.pending",
      disabled: false,
      cta: true,
    });
    expect(resolveAuthEntryPresentation({
      isInitializing: false,
      isPending: true,
      isDevicePending: true,
    })).toEqual({
      labelKey: "settings.account.resumeDevice",
      descriptionKey: "settings.account.desc.devicePending",
      disabled: false,
      cta: true,
    });
    expect(resolveAuthEntryPresentation({
      isInitializing: false,
      isPending: false,
    })).toEqual({
      labelKey: "settings.account.login",
      descriptionKey: "settings.account.desc.notLoggedIn",
      disabled: false,
      cta: true,
    });
  });
});

describe("handleAuthEntryAction", () => {
  beforeEach(() => {
    modalState.action = "dismiss";
    modalState.copy = false;
    modalState.opened = 0;
    methodModalState.action = "dismiss";
    methodModalState.deviceRejects = false;
    methodModalState.captured = null;
    deviceModalState.opened.length = 0;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("presents the method chooser before any fresh login", async () => {
    const { host, login } = makeHost();

    await handleAuthEntryAction(host);

    expect(methodModalState.captured).not.toBeNull();
    expect(methodModalState.captured?.browser.title).toBe(
      "settings.account.method.browser.name",
    );
    expect(methodModalState.captured?.browser.description).toBe(
      "settings.account.method.browser.desc",
    );
    expect(methodModalState.captured?.device.title).toBe(
      "settings.account.method.device.name",
    );
    expect(login).not.toHaveBeenCalled();
  });

  it("starts the browser login synchronously and guides the user back (D4)", async () => {
    methodModalState.action = "browser";
    const { host, login, showNotice, pendingFlag } = makeHost();

    // The browser opens synchronously inside the option click chain, so the
    // attempt is pending before the action promise settles.
    await handleAuthEntryAction(host);
    expect(pendingFlag.value).toBe(true);

    expect(login).toHaveBeenCalledOnce();
    expect(deviceModalState.opened).toHaveLength(0);
    expect(showNotice).toHaveBeenCalledWith({
      key: "settings-login-browser-opened",
      message: "settings.account.browserOpened",
      priority: 30,
    });
  });

  it("issues the devicecode request and opens the waiting modal on success", async () => {
    methodModalState.action = "device";
    const beginDeviceCodeLogin = vi.fn().mockResolvedValue({
      userCode: "ABCDEFGHI",
    });
    const cancelPendingLogin = vi.fn();
    const { host, login, showNotice } = makeHost({
      beginDeviceCodeLogin,
      cancelPendingLogin,
    });

    await handleAuthEntryAction(host);

    expect(beginDeviceCodeLogin).toHaveBeenCalledOnce();
    expect(login).not.toHaveBeenCalled();
    expect(deviceModalState.opened).toHaveLength(1);
    expect(deviceModalState.opened[0].deps.auth).toBe(host.auth);
    expect(showNotice).not.toHaveBeenCalled();
    expect(cancelPendingLogin).not.toHaveBeenCalled();
  });

  it("surfaces a devicecode request failure and keeps the chooser open", async () => {
    methodModalState.action = "device";
    methodModalState.deviceRejects = true;
    const beginDeviceCodeLogin = vi.fn().mockRejectedValue(
      new Error("offline"),
    );
    const cancelPendingLogin = vi.fn();
    const { host, showNotice } = makeHost({
      beginDeviceCodeLogin,
      cancelPendingLogin,
    });

    // The chooser stays open on failure, so the entry-flow promise never
    // settles; flush the chooser microtask chain first.
    const pending = handleAuthEntryAction(host);
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }

    expect(beginDeviceCodeLogin).toHaveBeenCalledOnce();
    expect(showNotice).toHaveBeenCalledWith(expect.objectContaining({
      key: "auth-login-error",
      message: "offline",
      priority: 50,
    }));
    expect(deviceModalState.opened).toHaveLength(0);
    expect(cancelPendingLogin).not.toHaveBeenCalled();

    // Keep the never-settling promise from surfacing an unhandled state.
    void pending;
  });

  it("cancels a dismissed chooser so an in-flight devicecode request cannot commit", async () => {
    const cancelPendingLogin = vi.fn();
    const { host } = makeHost({ cancelPendingLogin });

    await handleAuthEntryAction(host);

    expect(cancelPendingLogin).toHaveBeenCalledOnce();
  });

  it("lets a pending login complete without any manual recheck: modal auto-closes and nothing is cancelled", async () => {
    // 完成链与设备码流对齐：登录由回跳自动完成，等待弹框自动关闭；
    // 流程层对 dismiss 零动作——不取消尝试、不重复拉起浏览器。
    modalState.action = "dismiss";
    const cancelPendingLogin = vi.fn();
    const { host, login } = makeHost({
      isPending: true,
      cancelPendingLogin,
    });

    await handleAuthEntryAction(host);

    expect(login).not.toHaveBeenCalled();
    expect(cancelPendingLogin).not.toHaveBeenCalled();
  });

  it("keeps a pending login waiting even if a legacy checkAuthStatus stub claims completion", async () => {
    modalState.action = "dismiss";
    const { host } = makeHost({ isPending: true });
    (host.auth as unknown as { checkAuthStatus: () => boolean }).checkAuthStatus =
      () => true;

    await handleAuthEntryAction(host);

    expect(modalState.opened).toBe(1);
  });

  it("reopens the failed waiting room after /me failed instead of treating isLoggedIn as ready", async () => {
    // The token is stored (`isLoggedIn` true) while `/me` never bound the
    // account; re-entering must surface the failure and its retry/cancel exits.
    modalState.action = "dismiss";
    const { host, login } = makeHost({
      isLoggedIn: true,
      isPending: false,
      browserAttemptFailed: true,
    });

    await handleAuthEntryAction(host);

    expect(login).not.toHaveBeenCalled();
    expect(methodModalState.captured).toBeNull();
    expect(modalState.opened).toBe(1);
  });

  it("reopens the failed waiting room after a token-exchange failure instead of starting a chooser", async () => {
    modalState.action = "dismiss";
    const { host, login } = makeHost({
      isLoggedIn: false,
      isPending: false,
      browserAttemptFailed: true,
    });

    await handleAuthEntryAction(host);

    expect(login).not.toHaveBeenCalled();
    expect(methodModalState.captured).toBeNull();
    expect(modalState.opened).toBe(1);
  });

  it("reopens a pending login through the same synchronous login entry", async () => {
    modalState.action = "reopen";
    let actionReturned = false;
    const login = vi.fn(() => {
      expect(actionReturned).toBe(false);
      return Promise.resolve();
    });
    const { host } = makeHost({
      isPending: true,
      login,
    });

    const result = handleAuthEntryAction(host);
    actionReturned = true;
    await result;

    expect(login).toHaveBeenCalledOnce();
  });

  it("cancels a pending login and reopens the method chooser so the user can switch methods", async () => {
    modalState.action = "cancel";
    const cancelPendingLogin = vi.fn();
    const { host, login } = makeHost({
      isPending: true,
      cancelPendingLogin,
    });

    await handleAuthEntryAction(host);

    // First call abandons the pending attempt; the reopened chooser then
    // resolves to "dismiss", whose guard calls cancel again (idempotent).
    expect(cancelPendingLogin).toHaveBeenCalledTimes(2);
    expect(login).not.toHaveBeenCalled();
    expect(methodModalState.captured).not.toBeNull();
  });

  it("reopens the same device-code attempt instead of issuing a new code", async () => {
    const beginDeviceCodeLogin = vi.fn();
    const { host } = makeHost({
      isPending: true,
      deviceAttempt: { userCode: "ABCDEFGHI", phase: "waiting" },
      beginDeviceCodeLogin,
    });

    await handleAuthEntryAction(host);

    // Re-entry reopens the waiting modal bound to the SAME attempt — no new
    // devicecode request, no browser pending modal, no method chooser (this
    // is a continuation, not a fresh login).
    expect(deviceModalState.opened).toHaveLength(1);
    expect(beginDeviceCodeLogin).not.toHaveBeenCalled();
    expect(methodModalState.captured).toBeNull();
  });

  it("copies the exact current pending URL without starting another login", async () => {
    const authUrl = "https://login.microsoftonline.com/authorize?state=current-state";
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    modalState.copy = true;
    const { host, login, showNotice } = makeHost({
      isPending: true,
      pendingAuthUrl: authUrl,
    });

    await handleAuthEntryAction(host);

    expect(writeText).toHaveBeenCalledOnce();
    expect(writeText).toHaveBeenCalledWith(authUrl);
    expect(login).not.toHaveBeenCalled();
    expect(showNotice).toHaveBeenCalledWith({
      key: "settings-login-link-copied",
      message: "settings.account.authLinkCopied",
      priority: 30,
    });
  });

  it("keeps the pending login intact and reports clipboard failure", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("clipboard denied"));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    modalState.copy = true;
    const { host, login, showNotice } = makeHost({
      isPending: true,
      pendingAuthUrl: "https://login.microsoftonline.com/authorize?state=current-state",
    });

    await handleAuthEntryAction(host);

    expect(login).not.toHaveBeenCalled();
    expect(showNotice).toHaveBeenCalledWith({
      key: "settings-login-link-unavailable",
      message: "settings.account.authLinkUnavailable",
      priority: 50,
    });
  });

  it("does not copy an expired pending URL", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    modalState.copy = true;
    const { host, login, showNotice } = makeHost({
      isPending: true,
      pendingAuthUrl: null,
    });

    await handleAuthEntryAction(host);

    expect(writeText).not.toHaveBeenCalled();
    expect(login).not.toHaveBeenCalled();
    expect(showNotice).toHaveBeenCalledWith({
      key: "settings-login-link-unavailable",
      message: "settings.account.authLinkUnavailable",
      priority: 50,
    });
  });
});
