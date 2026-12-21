/**
 * Regression coverage for the auth review round (2026-12):
 * P1-7 browser pending login settles only after `/me` binds the account;
 * A1 expired browser callbacks never exchange a code;
 * A2 concurrent refresh waiters advance the transient backoff once;
 * A3 logout clears a binding adopted under another credential lineage;
 * A4 a newly recorded Retry-After pushes an existing verification timer out.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as obsidian from "obsidian";
import { AuthModule, type AuthPluginContext } from "../src/auth/auth-module";
import { AuthPendingModal } from "../src/ui/auth-pending-modal";
import {
  MS_AUTH_CONFIG,
  SS_CREDENTIAL_ID,
  SS_REFRESH_TOKEN,
  type AccountCredentialBindingV1,
} from "../src/auth/types";

vi.mock("../src/auth/pkce", async () => {
  const actual = await vi.importActual<typeof import("../src/auth/pkce")>(
    "../src/auth/pkce",
  );
  return {
    ...actual,
    generateCodeVerifier: vi.fn(() => "verifier-fixed"),
    generateCodeChallengeSync: vi.fn(() => "challenge-fixed"),
    generateState: vi.fn(() => "state-fixed"),
  };
});

const ACCOUNT_ID = "account-a";
const TENANT_ID = "tenant-a";

function response(
  status: number,
  json: unknown,
  headers: Record<string, string> = {},
): obsidian.RequestUrlResponse {
  return {
    status,
    headers,
    json,
    text: JSON.stringify(json),
    arrayBuffer: new ArrayBuffer(0),
  } as obsidian.RequestUrlResponse;
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function makeContext(overrides: Partial<AuthPluginContext> = {}): AuthPluginContext {
  return {
    secretStorage: {
      set: vi.fn().mockResolvedValue(undefined),
      get: vi.fn().mockResolvedValue(null),
      remove: vi.fn().mockResolvedValue(undefined),
    },
    registerProtocolHandler: vi.fn(),
    openUrl: vi.fn(),
    ...overrides,
  };
}

function makeSecretStore(initial: {
  refreshToken?: string | null;
  credentialId?: string | null;
} = {}) {
  let refreshToken = initial.refreshToken ?? null;
  let credentialId = initial.credentialId ?? null;
  const secretStorage = {
    get: vi.fn(async (key: string) => {
      if (key === SS_REFRESH_TOKEN) return refreshToken;
      if (key === SS_CREDENTIAL_ID) return credentialId;
      return null;
    }),
    set: vi.fn(async (key: string, value: string) => {
      if (key === SS_REFRESH_TOKEN) refreshToken = value;
      else if (key === SS_CREDENTIAL_ID) credentialId = value;
    }),
    remove: vi.fn(async (key: string) => {
      if (key === SS_REFRESH_TOKEN) refreshToken = null;
      else if (key === SS_CREDENTIAL_ID) credentialId = null;
    }),
  };
  return {
    secretStorage,
    current: () => ({ refreshToken, credentialId }),
  };
}

function makeBindingStore(initial: AccountCredentialBindingV1 | null = null) {
  let current = initial;
  return {
    get: vi.fn(async () => current),
    set: vi.fn(async (binding: AccountCredentialBindingV1) => {
      current = binding;
    }),
    clear: vi.fn(async (expectedCredentialId?: string) => {
      if (expectedCredentialId && current?.credentialId !== expectedCredentialId) {
        return;
      }
      current = null;
    }),
    current: () => current,
  };
}

function idToken(claims: Record<string, unknown>): string {
  const segment = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${segment({ alg: "RS256", typ: "JWT" })}.${segment(claims)}.signature`;
}

function tokenIdentityClaims(
  oid = ACCOUNT_ID,
  tid = TENANT_ID,
): Record<string, unknown> {
  return {
    oid,
    tid,
    iss: `https://login.microsoftonline.com/${tid}/v2.0`,
    aud: MS_AUTH_CONFIG.clientId,
    exp: Math.floor(Date.now() / 1000) + 3600,
  };
}

function tokenWithIdentity(claims: Record<string, unknown>) {
  return response(200, {
    access_token: "fresh-at",
    refresh_token: "rt-fresh",
    expires_in: 3600,
    scope: "User.Read offline_access Files.ReadWrite.AppFolder Files.Read",
    id_token: idToken(claims),
  });
}

function makeDiagnostics(): {
  log: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
} {
  return { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

interface PendingModalHarness {
  modal: AuthPendingModal;
  show: ReturnType<typeof vi.fn>;
  tick: () => void;
  settled: () => { action: string } | null;
  result: Promise<{ action: string }>;
}

function openPendingModal(auth: AuthModule): PendingModalHarness {
  const show = vi.fn();
  const modal = new AuthPendingModal(
    {} as never,
    "pending-title",
    "pending-message",
    "copy",
    "reopen",
    "cancel",
    undefined,
    undefined,
    {
      auth,
      noticeCenter: { show },
      t: ((key: string) => key) as never,
    },
  );
  let settled: { action: string } | null = null;
  const result = modal.awaitAction().then((value) => {
    settled = value;
    return value;
  });
  return {
    modal,
    show,
    tick: () => (modal as unknown as { onAuthTick: () => void }).onAuthTick(),
    settled: () => settled,
    result,
  };
}

function readPendingMessage(modal: AuthPendingModal): string {
  return (modal as unknown as { messageEl: { textContent?: string } | null })
    .messageEl?.textContent ?? "";
}

const liveAuths: AuthModule[] = [];
function track(auth: AuthModule): AuthModule {
  liveAuths.push(auth);
  return auth;
}

afterEach(() => {
  for (const auth of liveAuths.splice(0)) auth.dispose();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("P1-7 browser pending login settles only after /me binds the account", () => {
  it("stays waiting through a delayed /me and reports success only after the account is bound", async () => {
    const meGate = deferred<obsidian.RequestUrlResponse>();
    const meRequested = deferred<void>();
    const diag = makeDiagnostics();
    let callback: ((params: Record<string, string>) => void) | undefined;
    vi.spyOn(obsidian, "requestUrl").mockImplementation(async (options) => {
      const url = String(options.url);
      if (url.includes("/oauth2/v2.0/token")) {
        return response(200, {
          access_token: "fresh-at",
          refresh_token: "rt-fresh",
          expires_in: 3600,
          scope: "User.Read offline_access",
        });
      }
      if (url.includes("graph.microsoft.com/v1.0/me")) {
        meRequested.resolve();
        return meGate.promise;
      }
      throw new Error(`unexpected request: ${url}`);
    });
    const auth = track(new AuthModule(makeContext({
      registerProtocolHandler: (_action, handler) => {
        callback = handler;
      },
      diag: diag as never,
    })));

    await auth.initialize();
    await auth.login();
    const pending = openPendingModal(auth);
    try {
      callback?.({ code: "auth-code", state: "state-fixed" });
      await meRequested.promise;
      // The token is stored already, but `/me` has not answered: the modal must
      // neither announce success nor dismiss.
      pending.tick();
      await Promise.resolve();
      expect(pending.show).not.toHaveBeenCalled();
      expect(pending.settled()).toBeNull();
      expect(auth.authState.isLoggedIn).toBe(true);
      expect(auth.authState.accountId).toBe("");
      expect(auth.isSessionPending).toBe(true);
      expect(auth.isPending).toBe(true);
      expect(auth.browserAttemptSucceeded).toBe(false);
      expect(auth.browserAttemptFailed).toBe(false);

      meGate.resolve(response(200, { displayName: "User A", id: ACCOUNT_ID }));
      await vi.waitFor(() => expect(auth.browserAttemptSucceeded).toBe(true));
      expect(auth.isPending).toBe(false);
      expect(auth.authState.accountId).toBe(ACCOUNT_ID);
      expect(auth.isSessionPending).toBe(false);
      // Only the settled signal makes the next tick confirm and dismiss.
      pending.tick();
      await expect(pending.result).resolves.toEqual({ action: "dismiss" });
      expect(pending.show).toHaveBeenCalledWith(expect.objectContaining({
        key: "settings-login-success",
      }));
      expect(diag.error).not.toHaveBeenCalled();
    } finally {
      pending.modal.close();
    }
  });

  it("turns a /me 502 into a visible, retryable failure instead of a success notice", async () => {
    const diag = makeDiagnostics();
    let callback: ((params: Record<string, string>) => void) | undefined;
    vi.spyOn(obsidian, "requestUrl").mockImplementation(async (options) => {
      const url = String(options.url);
      if (url.includes("/oauth2/v2.0/token")) {
        return response(200, {
          access_token: "fresh-at",
          refresh_token: "rt-fresh",
          expires_in: 3600,
          scope: "User.Read offline_access",
        });
      }
      if (url.includes("graph.microsoft.com/v1.0/me")) {
        return response(502, { error: { code: "UnknownError" } });
      }
      throw new Error(`unexpected request: ${url}`);
    });
    const auth = track(new AuthModule(makeContext({
      registerProtocolHandler: (_action, handler) => {
        callback = handler;
      },
      diag: diag as never,
    })));

    await auth.initialize();
    await auth.login();
    const pending = openPendingModal(auth);
    try {
      callback?.({ code: "auth-code", state: "state-fixed" });
      await vi.waitFor(() => expect(auth.browserAttemptFailed).toBe(true));
      expect(auth.browserAttemptSucceeded).toBe(false);
      expect(auth.isPending).toBe(false);
      expect(auth.authState.isLoggedIn).toBe(true);
      expect(auth.authState.accountId).toBe("");
      expect(auth.isSessionPending).toBe(true);
      expect(pending.settled()).toBeNull();

      pending.tick();
      await Promise.resolve();
      expect(pending.show).toHaveBeenCalledTimes(1);
      expect(pending.show).toHaveBeenCalledWith(expect.objectContaining({
        key: "auth-pending-failed",
        priority: expect.any(Number),
      }));
      expect(pending.show).not.toHaveBeenCalledWith(expect.objectContaining({
        key: "settings-login-success",
      }));
      expect(pending.settled()).toBeNull();
      expect(readPendingMessage(pending.modal)).toBe("settings.account.pendingFailed");
    } finally {
      pending.modal.close();
    }
  });

  it("lets a failed attempt be retried with a fresh login and only then reports success", async () => {
    let meStatus = 502;
    const diag = makeDiagnostics();
    let callback: ((params: Record<string, string>) => void) | undefined;
    vi.spyOn(obsidian, "requestUrl").mockImplementation(async (options) => {
      const url = String(options.url);
      if (url.includes("/oauth2/v2.0/token")) {
        return response(200, {
          access_token: "fresh-at",
          refresh_token: "rt-fresh",
          expires_in: 3600,
          scope: "User.Read offline_access",
        });
      }
      if (url.includes("graph.microsoft.com/v1.0/me")) {
        return meStatus === 200
          ? response(200, { displayName: "User A", id: ACCOUNT_ID })
          : response(meStatus, { error: { code: "UnknownError" } });
      }
      throw new Error(`unexpected request: ${url}`);
    });
    const auth = track(new AuthModule(makeContext({
      registerProtocolHandler: (_action, handler) => {
        callback = handler;
      },
      diag: diag as never,
    })));

    await auth.initialize();
    await auth.login();
    callback?.({ code: "first-code", state: "state-fixed" });
    await vi.waitFor(() => expect(auth.browserAttemptFailed).toBe(true));
    expect(auth.browserAttemptSucceeded).toBe(false);
    expect(auth.isSessionPending).toBe(true);

    // "重新打开登录页面": a new attempt clears the failed phase and success flag.
    meStatus = 200;
    await auth.login();
    expect(auth.isPending).toBe(true);
    expect(auth.browserAttemptFailed).toBe(false);
    expect(auth.browserAttemptSucceeded).toBe(false);

    callback?.({ code: "second-code", state: "state-fixed" });
    await vi.waitFor(() => expect(auth.browserAttemptSucceeded).toBe(true));
    expect(auth.isPending).toBe(false);
    expect(auth.browserAttemptFailed).toBe(false);
    expect(auth.authState.accountId).toBe(ACCOUNT_ID);
    expect(auth.isSessionPending).toBe(false);
  });

  it("settles the failed attempt as success when the foreground verification retry binds the account", async () => {
    vi.useFakeTimers();
    let meStatus = 502;
    const diag = makeDiagnostics();
    let callback: ((params: Record<string, string>) => void) | undefined;
    vi.spyOn(obsidian, "requestUrl").mockImplementation(async (options) => {
      const url = String(options.url);
      if (url.includes("/oauth2/v2.0/token")) {
        return response(200, {
          access_token: "fresh-at",
          refresh_token: "rt-fresh",
          expires_in: 3600,
          scope: "User.Read offline_access",
        });
      }
      if (url.includes("graph.microsoft.com/v1.0/me")) {
        return meStatus === 200
          ? response(200, { displayName: "User A", id: ACCOUNT_ID })
          : response(meStatus, { error: { code: "UnknownError" } });
      }
      throw new Error(`unexpected request: ${url}`);
    });
    const auth = track(new AuthModule(makeContext({
      registerProtocolHandler: (_action, handler) => {
        callback = handler;
      },
      diag: diag as never,
    })));
    auth.setVerificationRetryActive(true);
    await auth.initialize();
    await auth.login();

    callback?.({ code: "auth-code", state: "state-fixed" });
    await vi.waitFor(() => expect(auth.browserAttemptFailed).toBe(true));
    expect(auth.browserAttemptSucceeded).toBe(false);
    expect(auth.isSessionPending).toBe(true);

    // `/me` recovers on the foreground retry: the same attempt becomes a
    // success, so the waiting modal (and a re-entered entry) report the truth.
    meStatus = 200;
    await vi.advanceTimersByTimeAsync(5_000);

    expect(auth.browserAttemptFailed).toBe(false);
    expect(auth.browserAttemptSucceeded).toBe(true);
    expect(auth.isPending).toBe(false);
    expect(auth.authState.accountId).toBe(ACCOUNT_ID);
    expect(auth.isSessionPending).toBe(false);
  });

  it("does not clear a device-code attempt as successful when /me cannot bind the account", async () => {
    vi.useFakeTimers();
    const diag = makeDiagnostics();
    vi.spyOn(obsidian, "requestUrl").mockImplementation(async (options) => {
      const url = String(options.url);
      if (url.includes("/oauth2/v2.0/devicecode")) {
        return response(200, {
          device_code: "device-secret",
          user_code: "ABCDEFGHI",
          verification_uri: "https://microsoft.com/devicelogin",
          expires_in: 900,
          interval: 5,
        });
      }
      if (url.includes("/oauth2/v2.0/token")) {
        return response(200, {
          access_token: "device-at",
          refresh_token: "device-rt",
          expires_in: 3600,
          scope: "User.Read offline_access",
        });
      }
      if (url.includes("graph.microsoft.com/v1.0/me")) {
        return response(502, { error: { code: "UnknownError" } });
      }
      throw new Error(`unexpected request: ${url}`);
    });
    const auth = track(new AuthModule(makeContext({
      secretStorage: makeSecretStore().secretStorage,
      diag: diag as never,
    })));

    await auth.beginDeviceCodeLogin();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(auth.deviceAttempt?.phase).toBe("failed");
    expect(auth.isPending).toBe(false);
    expect(auth.authState.isLoggedIn).toBe(true);
    expect(auth.authState.accountId).toBe("");
    expect(auth.isSessionPending).toBe(true);
  });
});

describe("A1 expired browser callback", () => {
  it("rejects a callback that arrives after the five-minute lifetime without exchanging the code", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-01T12:00:00Z"));
    const diag = makeDiagnostics();
    const request = vi.spyOn(obsidian, "requestUrl").mockImplementation(async (options) => {
      throw new Error(`unexpected request during expired callback: ${String(options.url)}`);
    });
    let callback: ((params: Record<string, string>) => void) | undefined;
    const auth = track(new AuthModule(makeContext({
      registerProtocolHandler: (_action, handler) => {
        callback = handler;
      },
      diag: diag as never,
    })));

    await auth.initialize();
    await auth.login();
    const changes = vi.fn();
    auth.onStateChange(changes);
    expect(auth.isPending).toBe(true);

    // Six minutes pass without the getter being read (WebView timers can be
    // throttled): the callback itself must enforce the lifetime.
    vi.setSystemTime(new Date("2026-08-01T12:06:00Z"));
    callback?.({ code: "late-code", state: "state-fixed" });
    for (let i = 0; i < 8; i += 1) await Promise.resolve();

    expect(request).not.toHaveBeenCalled();
    expect(diag.warn).toHaveBeenCalledWith(
      "auth",
      "OAuth callback rejected: pending browser auth expired after 5 minutes",
    );
    expect(diag.error).toHaveBeenCalledWith(
      "auth",
      "OAuth callback error",
      expect.anything(),
    );
    expect(auth.browserAttemptFailed).toBe(true);
    expect(auth.browserAttemptSucceeded).toBe(false);
    expect(auth.isPending).toBe(false);
    expect(auth.pendingAuthUrl).toBeNull();
    expect(auth.authState.isLoggedIn).toBe(false);
    expect(auth.authState.accountId).toBe("");
    expect(changes).toHaveBeenCalled();
  });
});

describe("A2 concurrent refresh waiters", () => {
  it("records one failed refresh attempt once and advances the backoff by one step for six waiters", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-01T00:00:00Z"));
    let tokenCalls = 0;
    let tokenDown = false;
    vi.spyOn(obsidian, "requestUrl").mockImplementation(async (options) => {
      const url = String(options.url);
      if (url.includes("/oauth2/v2.0/token")) {
        tokenCalls += 1;
        if (tokenDown) throw new Error("offline");
        return response(200, {
          access_token: "init-at",
          refresh_token: "rt-1",
          expires_in: 3600,
          scope: "User.Read offline_access Files.ReadWrite.AppFolder Files.Read",
        });
      }
      if (url.includes("graph.microsoft.com/v1.0/me")) {
        return response(200, { displayName: "User A", id: ACCOUNT_ID });
      }
      throw new Error(`unexpected request: ${url}`);
    });
    const auth = track(new AuthModule(makeContext({
      secretStorage: makeSecretStore({
        refreshToken: "rt-1",
        credentialId: "lineage-1",
      }).secretStorage,
      diag: makeDiagnostics() as never,
    })));
    await auth.initialize();
    expect(auth.authState.accountId).toBe(ACCOUNT_ID);

    vi.setSystemTime(new Date(Date.now() + 2 * 60 * 60 * 1000));
    tokenDown = true;
    const settled = await Promise.allSettled(
      Array.from({ length: 6 }, () => auth.getAccessToken()),
    );
    expect(settled.map((entry) => entry.status)).toEqual([
      "rejected", "rejected", "rejected", "rejected", "rejected", "rejected",
    ]);
    for (const entry of settled) {
      if (entry.status === "rejected") {
        expect(entry.reason).toMatchObject({ type: "NetworkError" });
      }
    }
    // One refresh attempt reached the network, and it recorded ONE 15s step
    // (six waiters used to push the next retry to the five-minute ceiling).
    expect(tokenCalls).toBe(2);

    await vi.advanceTimersByTimeAsync(14_999);
    await expect(auth.getAccessToken()).rejects.toMatchObject({ type: "NetworkError" });
    expect(tokenCalls).toBe(2);

    await vi.advanceTimersByTimeAsync(1);
    tokenDown = false;
    await expect(auth.getAccessToken()).resolves.toBe("init-at");
    expect(tokenCalls).toBe(3);
  });
});

describe("A3 logout clears adopted bindings", () => {
  it("clears a binding adopted under a different credential lineage", async () => {
    const secrets = makeSecretStore({
      refreshToken: "rt-1",
      credentialId: "lineage-current",
    });
    const binding = makeBindingStore({
      version: 1,
      accountId: ACCOUNT_ID,
      credentialId: "lineage-paired",
      verifiedAt: 1,
      tokenIdentity: { oid: ACCOUNT_ID, tid: TENANT_ID },
    });
    let meCalls = 0;
    vi.spyOn(obsidian, "requestUrl").mockImplementation(async (options) => {
      const url = String(options.url);
      if (url.includes("/oauth2/v2.0/token")) {
        return tokenWithIdentity(tokenIdentityClaims());
      }
      if (url.includes("graph.microsoft.com/v1.0/me")) {
        meCalls += 1;
        return response(200, { displayName: "User A", id: ACCOUNT_ID });
      }
      throw new Error(`unexpected request: ${url}`);
    });
    const auth = track(new AuthModule(makeContext({
      secretStorage: secrets.secretStorage,
      accountBinding: binding,
      diag: makeDiagnostics() as never,
    })));

    await auth.initialize();
    // The identity token authorized the previously paired binding even though
    // the stored credential label is a different lineage.
    expect(auth.authState.accountId).toBe(ACCOUNT_ID);
    expect(auth.accountVerificationSource).toBe("id-token");
    expect(meCalls).toBe(0);
    expect(binding.current()?.credentialId).toBe("lineage-paired");

    await expect(auth.logout()).resolves.toBe(true);

    expect(binding.current()).toBeNull();
    expect(secrets.current()).toEqual({ refreshToken: null, credentialId: null });
    expect(auth.authState.accountId).toBe("");
    expect(auth.authState.isLoggedIn).toBe(false);
  });

  it("keeps a binding whose lineage belongs to another login (compare-and-clear)", async () => {
    const removeGate = deferred<void>();
    let refreshToken: string | null = "rt-1";
    let credentialId: string | null = "lineage-current";
    const secretStorage = {
      get: vi.fn(async (key: string) => {
        if (key === SS_REFRESH_TOKEN) return refreshToken;
        if (key === SS_CREDENTIAL_ID) return credentialId;
        return null;
      }),
      set: vi.fn(async () => undefined),
      remove: vi.fn(async (key: string) => {
        await removeGate.promise;
        if (key === SS_REFRESH_TOKEN) refreshToken = null;
        else if (key === SS_CREDENTIAL_ID) credentialId = null;
      }),
    };
    const binding = makeBindingStore({
      version: 1,
      accountId: ACCOUNT_ID,
      credentialId: "lineage-paired",
      verifiedAt: 1,
      tokenIdentity: { oid: ACCOUNT_ID, tid: TENANT_ID },
    });
    vi.spyOn(obsidian, "requestUrl").mockImplementation(async (options) => {
      if (String(options.url).includes("/oauth2/v2.0/token")) {
        return tokenWithIdentity(tokenIdentityClaims());
      }
      throw new Error(`unexpected request: ${String(options.url)}`);
    });
    const auth = track(new AuthModule(makeContext({
      secretStorage,
      accountBinding: binding,
      diag: makeDiagnostics() as never,
    })));
    await auth.initialize();
    expect(auth.authState.accountId).toBe(ACCOUNT_ID);

    const logout = auth.logout();
    await vi.waitFor(() => expect(secretStorage.remove).toHaveBeenCalled());
    // While logout is still confirming token removal, another login persists
    // its own binding. Neither lineage this logout captured may erase it.
    await binding.set({
      version: 1,
      accountId: "account-other",
      credentialId: "lineage-newer",
      verifiedAt: 2,
    });
    removeGate.resolve();
    await expect(logout).resolves.toBe(true);

    expect(binding.current()?.credentialId).toBe("lineage-newer");
  });
});

describe("A4 verification retry and Retry-After", () => {
  it("reschedules an existing verification timer to a newly recorded Retry-After window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-01T00:00:00Z"));
    let meCalls = 0;
    vi.spyOn(obsidian, "requestUrl").mockImplementation(async (options) => {
      const url = String(options.url);
      if (url.includes("/oauth2/v2.0/token")) {
        return response(200, {
          access_token: "at-1",
          expires_in: 3600,
          scope: "User.Read offline_access",
        });
      }
      if (url.includes("graph.microsoft.com/v1.0/me")) {
        meCalls += 1;
        return response(
          429,
          { error: { code: "TooManyRequests" } },
          { "retry-after": "120" },
        );
      }
      throw new Error(`unexpected request: ${url}`);
    });
    const auth = track(new AuthModule(makeContext({
      secretStorage: makeSecretStore({
        refreshToken: "rt-1",
        credentialId: "lineage-1",
      }).secretStorage,
      diag: makeDiagnostics() as never,
    })));
    auth.setVerificationRetryActive(true);

    await auth.initialize();
    expect(meCalls).toBe(1);
    // First scheduled retry waits out the 120s window.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(meCalls).toBe(2);
    // The retry at t=120s failed with another 120s window (due at t=240s).
    await vi.advanceTimersByTimeAsync(60_000);
    expect(meCalls).toBe(2);

    // A manual verification at t=180s hits 429 Retry-After:120 again. The new
    // window ends at t=300s and must push the existing t=240s timer out.
    await expect(auth.verifyAccountNow()).resolves.toBe(false);
    expect(meCalls).toBe(3);

    await vi.advanceTimersByTimeAsync(60_000); // t=240s: the old timer's slot
    expect(meCalls).toBe(3);
    await vi.advanceTimersByTimeAsync(59_000); // t=299s: still inside the window
    expect(meCalls).toBe(3);
    await vi.advanceTimersByTimeAsync(1_000); // t=300s: window elapsed
    expect(meCalls).toBe(4);
  });
});
