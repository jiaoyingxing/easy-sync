import { afterEach, describe, expect, it, vi } from "vitest";
import * as obsidian from "obsidian";
import { AuthModule, type AuthPluginContext } from "../src/auth/auth-module";
import { AuthErrorType, MAIL_SEND_SCOPE, MS_AUTH_CONFIG } from "../src/auth/types";

const syncChallengeMock = vi.hoisted(() => ({
  generateCodeChallengeSync: vi.fn(() => "challenge-fixed"),
}));

vi.mock("../src/auth/pkce", async () => {
  const actual = await vi.importActual<typeof import("../src/auth/pkce")>(
    "../src/auth/pkce",
  );
  return {
    ...actual,
    generateCodeVerifier: vi.fn(() => "verifier-fixed"),
    generateCodeChallengeSync: syncChallengeMock.generateCodeChallengeSync,
    generateState: vi.fn(() => "state-fixed"),
  };
});

const BASE_SCOPES = [
  "User.Read",
  "offline_access",
  "Files.ReadWrite.AppFolder",
  "Files.Read",
  "openid",
  "profile",
].join(" ");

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

interface Harness {
  auth: AuthModule;
  callback: (params: Record<string, string>) => void;
  openUrl: ReturnType<typeof vi.fn>;
  secretSet: ReturnType<typeof vi.fn>;
  storedSecret: () => string | null;
  onFreshLogin: ReturnType<typeof vi.fn>;
  requestUrlSpy: ReturnType<typeof vi.spyOn>;
}

async function loggedInHarness(): Promise<Harness> {
  let callback: ((params: Record<string, string>) => void) | undefined;
  const openUrl = vi.fn();
  let stored: string | null = null;
  const secretSet = vi.fn(async (_key: string, value: string) => {
    if (_key === "easy-sync-onedrive-refresh-token") stored = value;
  });
  const onFreshLogin = vi.fn();
  const requestUrlSpy = vi.spyOn(obsidian, "requestUrl").mockImplementation(async (options) => {
    if (options.url.includes("/oauth2/v2.0/token")) {
      return {
        status: 200,
        headers: {},
        json: {
          access_token: "sync-access",
          refresh_token: "sync-refresh",
          expires_in: 3600,
          scope: BASE_SCOPES,
        },
      } as never;
    }
    return { status: 200, headers: {}, json: { displayName: "User", id: "account-1" } } as never;
  });
  const auth = new AuthModule(makeContext({
    registerProtocolHandler: (_action, handler) => {
      callback = handler;
    },
    openUrl,
    secretStorage: {
      set: secretSet,
      get: vi.fn(async () => stored),
      remove: vi.fn(async () => {
        stored = null;
      }),
    },
    onFreshLogin,
  }));
  await auth.initialize();
  await auth.login();
  callback?.({ code: "sync-code", state: "state-fixed" });
  await vi.waitFor(() => expect(auth.browserAttemptSucceeded).toBe(true));
  expect(auth.authState.accountId).toBe("account-1");
  return {
    auth,
    callback: callback!,
    openUrl,
    secretSet,
    storedSecret: () => stored,
    onFreshLogin,
    requestUrlSpy,
  };
}

describe("AuthModule incremental Mail.Send consent", () => {
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("requests Mail.Send on top of the base scopes and commits the same-account grant without a fresh-login reset", async () => {
    const h = await loggedInHarness();
    const openCallsBefore = h.openUrl.mock.calls.length;
    expect(h.auth.hasMailSendScope).toBe(false);

    h.requestUrlSpy.mockImplementation(async (options) => {
      if (options.url.includes("/oauth2/v2.0/token")) {
        return {
          status: 200,
          headers: {},
          json: {
            access_token: "mail-access",
            refresh_token: "mail-refresh",
            expires_in: 3600,
            scope: `${BASE_SCOPES} ${MAIL_SEND_SCOPE}`,
          },
        } as never;
      }
      return { status: 200, headers: {}, json: { id: "account-1" } } as never;
    });

    const freshBefore = h.onFreshLogin.mock.calls.length;
    const consent = h.auth.requestMailSendScope();
    expect(h.openUrl.mock.calls.length).toBe(openCallsBefore + 1);
    const authUrl = new URL(h.openUrl.mock.calls[openCallsBefore][0] as string);
    expect(authUrl.searchParams.get("scope")).toContain(MAIL_SEND_SCOPE);
    expect(authUrl.searchParams.get("scope")).toContain("Files.ReadWrite.AppFolder");
    expect(authUrl.searchParams.get("prompt")).toBe("consent");
    expect(authUrl.searchParams.get("redirect_uri")).toBe(MS_AUTH_CONFIG.redirectUri);
    const state = authUrl.searchParams.get("state")!;

    h.callback({ code: "mail-code", state });
    await expect(consent).resolves.toBeUndefined();

    expect(h.auth.hasMailSendScope).toBe(true);
    expect(h.auth.authState.grantedScopes).toContain(MAIL_SEND_SCOPE);
    expect(h.auth.authState.accountId).toBe("account-1");
    expect(h.storedSecret()).toBe("mail-refresh");
    expect(h.onFreshLogin.mock.calls.length).toBe(freshBefore);
    const meCall = h.requestUrlSpy.mock.calls.find(([options]) =>
      options.url.includes("/me?$select=id"));
    expect(meCall?.[0].headers).toMatchObject({ Authorization: "Bearer mail-access" });
  });

  it("rejects a denied consent and keeps the existing grant and refresh token", async () => {
    const h = await loggedInHarness();
    const openCallsBefore = h.openUrl.mock.calls.length;
    const consent = h.auth.requestMailSendScope();
    const authUrl = new URL(h.openUrl.mock.calls[openCallsBefore][0] as string);
    const state = authUrl.searchParams.get("state")!;
    h.callback({ error: "access_denied", error_description: "cancelled", state });
    await expect(consent).rejects.toMatchObject({ type: AuthErrorType.ProviderError });
    expect(h.auth.hasMailSendScope).toBe(false);
    expect(h.storedSecret()).toBe("sync-refresh");
  });

  it("rejects a grant belonging to a different Microsoft account without overwriting tokens", async () => {
    const h = await loggedInHarness();
    h.requestUrlSpy.mockImplementation(async (options) => {
      if (options.url.includes("/oauth2/v2.0/token")) {
        return {
          status: 200,
          headers: {},
          json: {
            access_token: "wrong-account-access",
            refresh_token: "wrong-account-refresh",
            expires_in: 3600,
            scope: `${BASE_SCOPES} ${MAIL_SEND_SCOPE}`,
          },
        } as never;
      }
      return { status: 200, headers: {}, json: { id: "account-2" } } as never;
    });
    const openCallsBefore = h.openUrl.mock.calls.length;
    const consent = h.auth.requestMailSendScope();
    const state = new URL(h.openUrl.mock.calls[openCallsBefore][0] as string)
      .searchParams.get("state")!;
    h.callback({ code: "mail-code", state });
    await expect(consent).rejects.toMatchObject({ type: AuthErrorType.ProviderError });
    expect(h.auth.hasMailSendScope).toBe(false);
    expect(h.storedSecret()).toBe("sync-refresh");
  });

  it("cancels an in-flight consent attempt on user cancellation", async () => {
    const h = await loggedInHarness();
    const consent = h.auth.requestMailSendScope();
    h.auth.cancelMailSendScope();
    await expect(consent).rejects.toMatchObject({ type: AuthErrorType.Cancelled });
  });

  it("does not request a new consent when Mail.Send is already granted", async () => {
    const h = await loggedInHarness();
    h.requestUrlSpy.mockImplementation(async (options) => {
      if (options.url.includes("/oauth2/v2.0/token")) {
        return {
          status: 200,
          headers: {},
          json: {
            access_token: "mail-access",
            refresh_token: "mail-refresh",
            expires_in: 3600,
            scope: `${BASE_SCOPES} ${MAIL_SEND_SCOPE}`,
          },
        } as never;
      }
      return { status: 200, headers: {}, json: { id: "account-1" } } as never;
    });
    const openCallsBefore = h.openUrl.mock.calls.length;
    const consent = h.auth.requestMailSendScope();
    const state = new URL(h.openUrl.mock.calls[openCallsBefore][0] as string)
      .searchParams.get("state")!;
    h.callback({ code: "mail-code", state });
    await consent;
    const openCallsAfterGrant = h.openUrl.mock.calls.length;
    await expect(h.auth.requestMailSendScope()).resolves.toBeUndefined();
    expect(h.openUrl.mock.calls.length).toBe(openCallsAfterGrant);
  });
});
