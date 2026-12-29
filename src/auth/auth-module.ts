/**
 * AuthModule — OneDrive OAuth authentication handler
 *
 * Manages the full OAuth Authorization Code + PKCE flow:
 *  1. Generate PKCE params, open Microsoft login
 *  2. Receive callback via obsidian:// protocol
 *  3. Exchange code for tokens
 *  4. Store refresh token in SecretStorage
 *  5. Refresh expired access tokens
 *  6. Establish the account identity: from the refresh response's own
 *     identity token when it matches the recorded pairing, otherwise from
 *     Graph /me (a fresh login always goes through /me)
 *
 * The module is self-contained: the sync engine only calls getAccessToken().
 */

import {
  compatClearInterval,
  compatClearTimeout,
  compatSetInterval,
  compatSetTimeout,
  describeError,
  IntervalHandle,
  TimeoutHandle,
} from "../obsidian-compat";
import {
  requestUrl,
  type RequestUrlResponse,
} from "obsidian";
import { parseRetryAfterValue } from "../retry-after";
import {
  type AccountCredentialBindingV1,
  type AuthState,
  type DeviceCodeAttemptView,
  type DeviceCodeResponse,
  type PendingAuth,
  type PendingBrowserAuth,
  type PendingDeviceAuth,
  type TokenResponse,
  AuthError,
  AuthErrorType,
  MAIL_SEND_SCOPE,
  MS_AUTH_CONFIG,
  SS_CREDENTIAL_ID,
  SS_REFRESH_TOKEN,
} from "./types";
import { generateCodeVerifier, generateCodeChallengeSync, generateState } from "./pkce";
import type { DiagnosticLogger } from "../sync/diagnostic-logger";

class AuthOperationInvalidatedError extends Error {
  constructor() {
    super("Authentication operation was invalidated");
    this.name = "AuthOperationInvalidatedError";
  }
}

/** Auth-domain request ceiling: the token endpoint and Graph /me are single
 *  lightweight requests, so 30s matches client.ts METADATA_READ_TIMEOUT_MS. */
const AUTH_REQUEST_TIMEOUT_MS = 30_000;

class AuthRequestTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`auth request timed out after ${timeoutMs}ms`);
    this.name = "AuthRequestTimeoutError";
  }
}

/** How the last Graph /me verification failed. Only provider/network/timeout
 *  are transient enough to continue through a credential binding; auth
 *  rejections (401/403) and unknown shapes stay fail-closed. */
type AccountVerificationFailureKind =
  | "network"
  | "timeout"
  | "provider"
  | "auth"
  | "unknown";

interface AccountVerificationFailure {
  kind: AccountVerificationFailureKind;
  status?: number;
  /** Provider Retry-After translated to ms; the retry scheduler respects it. */
  retryAfterMs?: number;
  at: number;
}

/** One in-flight refresh attempt, shared by every waiter in its generation.
 *  `backoffRecorded` makes the transient failure advance the backoff once. */
interface RefreshAttempt {
  generation: number;
  promise: Promise<string>;
  backoffRecorded: boolean;
}

/** One in-flight incremental Mail.Send consent attempt. It is separate from the
 *  login pending state: a consent grant must not rotate the credential lineage
 *  or disturb sync state, and it settles a promise instead of driving a login
 *  waiting modal. */
interface PendingMailConsentAttempt {
  codeVerifier: string;
  state: string;
  authUrl: string;
  createdAt: number;
  generation: number;
  timer: TimeoutHandle | null;
  resolve: () => void;
  reject: (error: AuthError) => void;
}

/** Verified-account retry cadence while the session is present but unverified.
 *  Starts after a short grace window and caps at five minutes; a focus/online
 *  event restarts the chain immediately. */
const ACCOUNT_VERIFY_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000];
const ACCOUNT_VERIFY_RETRY_MAX_DELAY_MS = 300_000;
const ACCOUNT_VERIFY_MIN_GAP_MS = 5_000;

/** Lifetime of one browser redirect attempt. The `isPending` getter and the
 *  callback path share this rule: an expired attempt never exchanges a code,
 *  even when a throttled WebView timer never let the getter clean it up. */
const BROWSER_AUTH_PENDING_TTL_MS = 5 * 60 * 1000;

function isBrowserPendingExpired(
  pending: PendingBrowserAuth,
  now = Date.now(),
): boolean {
  return now - pending.createdAt > BROWSER_AUTH_PENDING_TTL_MS;
}

/** Race a request against a timeout timer so the await always settles.
 *  requestUrl cannot be aborted (official API), so a hung request stays in
 *  flight; its late settle lands in the handlers attached here, which means
 *  the value is discarded and it can never surface as an unhandled rejection.
 *  The timer goes through compatSetTimeout to share the plugin's activeWindow
 *  source. Deliberately not merged with client.ts `withTimeout`: that helper
 *  carries the SyntheticRequestTimeoutError contract plus toErrorLike
 *  normalization, while auth's catch only reads `e.message` — two small
 *  local contracts stay cheaper than a shared shell. */
function withAuthRequestTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = compatSetTimeout(() => reject(new AuthRequestTimeoutError(ms)), ms);
    promise.then(
      (value) => {
        compatClearTimeout(timer);
        resolve(value);
      },
      (error) => {
        compatClearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/** Account identity carried by a token-endpoint `id_token`. */
interface TokenIdentity {
  oid: string;
  tid: string;
}

/** Scopes whose absence from a grant is not a sync risk. `offline_access` is
 *  the refresh grant; `openid` and `profile` only make the token response carry
 *  an identity token, and a session that consented before they were requested
 *  keeps the Graph /me path. */
const NON_SYNC_SCOPES: ReadonlySet<string> = new Set([
  "offline_access",
  "openid",
  "profile",
]);

/** Account identity named by a token-endpoint `id_token`, or null when the
 *  token is absent, malformed, expired, or not issued to this app. The
 *  signature is deliberately not verified; the restriction that makes that
 *  sound lives on its only caller, `adoptPairedTokenIdentity`. */
function readTokenIdentity(
  idToken: string | undefined,
  now = Date.now(),
): TokenIdentity | null {
  if (!idToken) return null;
  const [header, payload, signature] = idToken.split(".");
  if (!header || !payload || !signature) return null;
  try {
    const claims = JSON.parse(decodeBase64UrlUtf8(payload)) as Record<string, unknown>;
    const { oid, tid } = claims;
    if (typeof oid !== "string" || !oid || typeof tid !== "string" || !tid) return null;
    if (claims.aud !== MS_AUTH_CONFIG.clientId) return null;
    if (claims.iss !== `https://login.microsoftonline.com/${tid}/v2.0`) return null;
    if (typeof claims.exp !== "number" || !(claims.exp * 1000 > now)) return null;
    return { oid, tid };
  } catch {
    return null;
  }
}

function decodeBase64UrlUtf8(segment: string): string {
  const base64 = segment.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const bytes = Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/** Classification of a single device-code token poll. */
type DevicePollResult =
  | { status: "pending" }
  | { status: "slowDown" }
  | { status: "networkError" }
  | { status: "declined" }
  | { status: "expired" }
  | { status: "mismatch" }
  | { status: "error" }
  | { status: "success"; tokens: TokenResponse };

/** Display-only profile record kept by the profile cache. */
type CachedProfile = {
  displayName: string;
  accountName?: string;
  accountId: string;
};

/** Minimal interface for the Obsidian plugin context used by auth */
export interface AuthPluginContext {
  /** Obsidian SecretStorage for refresh token persistence */
  secretStorage: {
    set(key: string, value: string): Promise<void>;
    get(key: string): Promise<string | null>;
    remove(key: string): Promise<void>;
  };
  /** Register a protocol handler for OAuth callback */
  registerProtocolHandler(
    action: string,
    handler: (params: Record<string, string>) => void,
  ): void;
  /** Open a URL in the system browser */
  openUrl(url: string): void;
  /** Cache for user profile (displayName, accountName, accountId) to avoid a
   *  network call on every startup. `accountName` is optional so caches written
   *  before it existed stay readable. */
  profileCache?: {
    get(): Promise<CachedProfile | null>;
    set(profile: {
      displayName: string;
      accountName: string;
      accountId: string;
    }): Promise<void>;
    clear(): Promise<void>;
  };
  /** Vault-local persistence for the verified-account binding. The record
   *  carries the account id, the credential-lineage id and — once a live /me
   *  paired it — the token identity; never the token. */
  accountBinding?: {
    get(): Promise<AccountCredentialBindingV1 | null>;
    set(binding: AccountCredentialBindingV1): Promise<void>;
    /** Clear only when the stored binding still belongs to the given lineage;
     *  a logout must not erase a newer login's binding. */
    clear(expectedCredentialId?: string): Promise<void>;
  };
  /** Durable vault identity read from loaded sync state. Only consulted by the
   *  one-time legacy bootstrap; empty values before state load keep it off. */
  vaultIdentity?: {
    getBoundAccountId(): string | null;
    getBoundDriveId(): string | null;
  };
  /** Diagnostic logger (optional) */
  diag?: DiagnosticLogger;
  /** Called when a fresh OAuth login completes (not session restore).
   *  Hook for resetting state that's invalidated by auth scope changes. */
  onFreshLogin?: () => void;
}

export class AuthModule {
  /** Current non-sensitive auth state (no tokens) */
  private state: AuthState = {
    accessTokenExpiry: 0,
    accountId: "",
    displayName: "",
    accountName: "",
    isLoggedIn: false,
    grantedScopes: "",
    userType: "",
  };

  /** In-memory access token (never persisted to disk) */
  private accessToken: string = "";

  /** Pending OAuth flow state */
  private pending: PendingAuth | null = null;

  /** Monotonic fence for login, refresh, initialize and logout races. */
  private authGeneration = 0;

  /** Generation that owns the current pending OAuth browser attempt. */
  private pendingGeneration: number | null = null;

  /** Incremental consent for the optional feedback email scope (separate from
   *  the login pending state; see PendingMailConsentAttempt). */
  private pendingMailConsent: PendingMailConsentAttempt | null = null;

  /** One refresh request per auth generation. */
  private refreshInFlight: RefreshAttempt | null = null;

  /** One Graph /me verification per generation + access token. initialize(),
   *  a connectivity refresh and the sync path can all ask in the same tick;
   *  each fetch clears accountId before the request, so sharing the in-flight
   *  promise keeps the fail-closed window at one request instead of two or
   *  three (2026-11-08 field trace). */
  private profileFetchInFlight: {
    generation: number;
    accessToken: string;
    promise: Promise<void>;
  } | null = null;

  /** Local label for the current refresh-token lineage. A fresh login rotates
   *  it; normal token rotation keeps it. The account binding records which
   *  lineage was verified, so a different credential can never inherit it. */
  private credentialId: string | null = null;
  private credentialIdLoad: Promise<string> | null = null;

  /** What the last /me attempt learned. Drives credential adoption, the retry
   *  cadence and the honest "provider unavailable" presentation. */
  private lastVerificationFailure: AccountVerificationFailure | null = null;

  /** Success signal for the browser waiting modal. `state.isLoggedIn` turns
   *  true as soon as the token is stored (before `/me`), so only this flag —
   *  set once the whole fresh-login tail settled with the account bound —
   *  may dismiss the modal with "login successful". */
  private browserLoginCompleted = false;

  /** Credential lineages of bindings adopted into the current session. The
   *  token-identity pairing may authorize a binding whose lineage differs from
   *  the local label; logout compare-and-clears these too so the binding
   *  cannot outlive the credential it verified. */
  private adoptedBindingCredentialIds = new Set<string>();

  /** How accountId was established (diagnostics/tests only). `id-token` = the
   *  refresh response's own identity token matched the recorded pairing. */
  private accountIdSource: "none" | "me" | "id-token" | "credential-binding" | "credential-bootstrap" = "none";

  /** Foreground verification retry chain (one timer, one in-flight attempt). */
  private verificationRetryTimer: TimeoutHandle | null = null;
  private verificationRetryActive = false;
  private verificationRetryAttempt = 0;
  private verificationAttemptInFlight: Promise<boolean> | null = null;
  private bootstrapInFlight: Promise<boolean> | null = null;
  private lastVerificationAttemptAt = 0;

  /** Plugin unload disposal. Latched once: every owned timer is stopped and a
   *  continuation that resumes after an await is invalidated instead of
   *  writing through the stale host context. */
  private disposed = false;

  /** Transient refresh-failure backoff (login-persistence contract): a
   *  network flake right after sleep/wake or an offline period must NOT log
   *  the user out or delete the stored credential, but we also must not
   *  hammer the token endpoint on every request within a round. Reset by any
   *  successful refresh and by an explicit connectivity-restored event. */
  private static readonly REFRESH_RETRY_DELAYS_MS = [
    15_000, 30_000, 60_000, 120_000, 300_000,
  ];
  private refreshFailureCount = 0;
  private refreshFailureBlockedUntil = 0;

  /** Serialize credential/profile persistence so logout cannot be overtaken. */
  private secretStorageTail: Promise<void> = Promise.resolve();
  private profileCacheTail: Promise<void> = Promise.resolve();

  /** True while initialize() is running its async work (token refresh + profile fetch) */
  private _initializing = false;

  /** Polling timer for auto-detecting OAuth callback completion */
  private pollTimer: IntervalHandle | null = null;

  /** One-shot chain timer for device code token polling */
  private devicePollTimer: TimeoutHandle | null = null;

  /** In-flight poll tick so manual/immediate checks never race a timer tick */
  private deviceTickPromise: Promise<void> | null = null;

  /** Start time of the last poll tick — immediate checks respect a fixed 2s
   *  gap so a focus storm cannot hammer the provider on every event (the
   *  provider's own interval is usually longer) */
  private lastDeviceTickAt = 0;

  /** Poll tick counter for per-tick diagnostics */
  private deviceTickCount = 0;

  /** Callback when auth state changes */
  private onChange: (() => void) | null = null;

  /** Optional i18n translate function for user-facing error messages */
  private t?: (key: string, params?: Record<string, string | number>) => string;

  /** Shorthand to ctx.diag so we don't write this.ctx.diag?. everywhere */
  private get diag(): DiagnosticLogger | undefined {
    return this.ctx.diag;
  }

  constructor(
    private ctx: AuthPluginContext,
    t?: (key: string, params?: Record<string, string | number>) => string,
  ) {
    this.t = t;
  }

  private tr(key: string, fallback: string, params?: Record<string, string | number>): string {
    return this.t?.(key, params) ?? fallback;
  }

  /** Continuation gate for work that crosses an await: a disposed module never
   *  commits (same invalidation contract as a superseded generation). */
  private canContinue(): boolean {
    return !this.disposed;
  }

  private assertGeneration(generation: number): void {
    if (generation !== this.authGeneration) {
      throw new AuthOperationInvalidatedError();
    }
  }

  private enqueueSecretStorage<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.secretStorageTail.then(operation, operation);
    this.secretStorageTail = result.then(() => undefined, () => undefined);
    return result;
  }

  private enqueueProfileCache<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.profileCacheTail.then(operation, operation);
    this.profileCacheTail = result.then(() => undefined, () => undefined);
    return result;
  }

  /** Current auth state (no tokens) */
  get authState(): AuthState {
    return { ...this.state };
  }

  /** Whether an OAuth flow is in progress (browser opened awaiting callback,
   *  or a device code still waiting for approval).
   *  Browser attempts auto-clear after 5 minutes to prevent stale pending
   *  state; device attempts stay until success, cancel or a terminal phase. */
  get isPending(): boolean {
    if (!this.pending) return false;
    if (this.pending.kind === "device") {
      // Still waiting unless the poll loop reached a terminal phase.
      return this.pending.phase === undefined;
    }
    // A failed browser attempt is terminal — no longer "waiting".
    if (this.pending.phase !== undefined) return false;
    if (isBrowserPendingExpired(this.pending)) {
      this.diag?.warn("auth", "OAuth pending auth expired after 5 minutes — no callback received");
      this.pending = null;
      this.pendingGeneration = null;
      this.stopPolling();
      return false;
    }
    return true;
  }

  /** Exact URL for the current unexpired browser login attempt.
   *  Kept in memory only so the UI can offer a manual browser fallback. */
  get pendingAuthUrl(): string | null {
    if (!this.isPending) return null;
    return this.pending?.kind === "browser" ? this.pending.authUrl : null;
  }

  /** Live view of the current device-code attempt for the waiting modal.
   *  null when no device attempt is active (or after it was cancelled). */
  get deviceAttempt(): DeviceCodeAttemptView | null {
    const pending = this.pending;
    if (!pending || pending.kind !== "device") return null;
    return {
      userCode: pending.userCode,
      verificationUri: pending.verificationUri,
      verificationUriComplete: pending.verificationUriComplete,
      expiresAt: pending.expiresAt,
      phase: pending.phase ?? "waiting",
    };
  }

  /** Whether the current browser attempt has terminally failed — waiting
   *  modal parity with deviceAttempt.phase. The attempt stays until the
   *  user reopens (fresh attempt), cancels, logs out, or a later verification
   *  success settles the same login. */
  get browserAttemptFailed(): boolean {
    const pending = this.pending;
    return pending?.kind === "browser" && pending.phase === "failed";
  }

  /** Whether the current browser attempt finished its whole fresh-login tail
   *  with the account bound. Never true while `/me` is still in flight or
   *  after a failure; see `browserLoginCompleted`. */
  get browserAttemptSucceeded(): boolean {
    return this.browserLoginCompleted;
  }

  /** True while initialize() is restoring a session from SecretStorage.
   *  UI can use this to show a "connecting" state during cold start. */
  get isInitializing(): boolean {
    return this._initializing;
  }

  /** Three-state auth status for UI display */
  get authStatus(): "idle" | "pending" | "loggedIn" {
    if (this.state.isLoggedIn) return "loggedIn";
    if (this.isPending) return "pending";
    return "idle";
  }

  /** A stored session exists, but the account has not been verified yet.
   *
   *  A transient restore or refresh failure keeps `isLoggedIn` true (so no
   *  surface claims "logged out") while `accountId` stays empty until /me
   *  succeeds or the refresh response's identity token matches the recorded
   *  pairing. Sync authorization is fail-closed in that window, so surfaces
   *  must not present it as a healthy ready/synced state. */
  get isSessionPending(): boolean {
    return this.state.isLoggedIn
      && this.state.accountId === ""
      && !this._initializing;
  }

  /** How the current account id was established (diagnostics/tests only). */
  get accountVerificationSource(): string {
    return this.accountIdSource;
  }

  /** Start auto-polling for OAuth callback completion (every 3 seconds) */
  private startPolling(): void {
    this.stopPolling();
    this.pollTimer = compatSetInterval(() => {
      if (this.state.isLoggedIn) {
        // Auth completed — stop polling and refresh UI
        this.stopPolling();
        this.notifyChange();
        return;
      }
      if (!this.isPending) {
        // Pending timed out — stop polling
        this.stopPolling();
        this.notifyChange();
        return;
      }
      // Still waiting — keep polling, notify anyway so UI can update timers etc.
      this.notifyChange();
    }, 3000);
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      compatClearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /** Register a callback for auth state changes */
  onStateChange(cb: () => void): void {
    this.onChange = cb;
  }

  /** Initialize: restore session from stored refresh token.
   *  Caller can choose to await (blocking) or fire-and-forget (non-blocking).
   *  The protocol handler is registered synchronously at the start so
   *  OAuth callbacks work even before the async token refresh completes. */
  async initialize(): Promise<void> {
    // Register protocol handler once — handles ALL OAuth callbacks for this session.
    // This runs synchronously and must complete before any login flow begins.
    try {
      this.ctx.registerProtocolHandler("easy-sync-auth", (params) => {
        this.handleCallback(params).catch((e) => {
          this.diag?.error("auth", "OAuth callback error", authErrorDiagData(e));
        });
      });
      this.diag?.log("auth", "protocol handler registered");
    } catch (e) {
      this.diag?.error("auth", "failed to register protocol handler", e);
    }

    this._initializing = true;
    const generation = this.authGeneration;
    // Surface the connecting state immediately. Listeners render the
    // "connecting" presentation while initialization runs; without this
    // notification, surfaces that rendered before initialization started
    // (cold-start first frames) keep their pre-init "logged out" presentation
    // for the whole init window, because the next notification only arrives
    // when initialization completes.
    this.notifyChange();

    let storedRefreshToken: string | null = null;
    try {
      storedRefreshToken = await this.getStoredRefreshToken();
      this.assertGeneration(generation);
      if (storedRefreshToken) {
        // Label the credential lineage before verification. Existing installs
        // that predate the label get one lazily; a failure here only disables
        // the binding fallback, it never blocks the normal /me path.
        await this.ensureCredentialId().catch((error) => {
          this.diag?.warn("auth", "failed to establish the local credential id", error);
          return null;
        });
        this.assertGeneration(generation);
        // Refresh token exists — try to get a fresh access token
        await this.refreshAccessTokenForGeneration(storedRefreshToken, generation);
        this.assertGeneration(generation);
        if (this.state.accountId) {
          // The refresh response carried the paired token identity: only the
          // display profile is still missing. This guard belongs here and not
          // inside fetchUserProfile — a fresh login must always reach /me.
          await this.applyCachedProfile();
        } else {
          await this.fetchUserProfile(generation, this.accessToken);
        }
        this.assertGeneration(generation);
        this.diag?.log("auth", "restored auth session from SecretStorage");
      }
    } catch (e) {
      if (e instanceof AuthOperationInvalidatedError) {
        this.diag?.log("auth", "session restore invalidated by a newer auth action");
      } else if (
        e instanceof AuthError
        && e.type === AuthErrorType.SecretStorageUnavailable
      ) {
        this.diag?.warn("auth", "SecretStorage not available, auth disabled");
      } else if (
        e instanceof AuthError
        && e.type === AuthErrorType.CredentialsRevoked
      ) {
        // Stored credential was structurally rejected (invalid_grant) — it is
        // no longer valid, so the session must end: same terminal contract as
        // the sync path.
        this.diag?.warn("auth", "stored session rejected (invalid_grant), logging out");
        await this.logout();
      } else {
        this.diag?.warn("auth", "failed to restore auth session", e);
        // A stored session may still be valid — this was a transient failure
        // (e.g. network flake right after wake-up). Present the session as
        // present so surfaces never show "logged out"; a later refresh (next
        // sync round or a connectivity event) recovers the token and binds
        // the account. Only structural rejection ends the session.
        if (storedRefreshToken) {
          this.state.isLoggedIn = true;
        }
      }
    }
    if (generation === this.authGeneration) {
      this._initializing = false;
      if (this.isSessionPending) {
        this.scheduleVerificationRetry();
      }
      this.notifyChange();
    } else {
      this._initializing = false;
    }
  }

  /** Whether the current token grant includes the optional Mail.Send scope. */
  get hasMailSendScope(): boolean {
    return this.state.isLoggedIn && scopeIncludes(MAIL_SEND_SCOPE, this.state.grantedScopes);
  }

  /** Reject and clear any pending incremental Mail.Send consent attempt. */
  private clearPendingMailConsent(rejectWith?: AuthError): void {
    const attempt = this.pendingMailConsent;
    if (!attempt) return;
    this.pendingMailConsent = null;
    if (attempt.timer) {
      compatClearTimeout(attempt.timer);
      attempt.timer = null;
    }
    if (rejectWith) attempt.reject(rejectWith);
  }

  /** Cancel a pending Mail.Send consent attempt (modal closed by the user). */
  cancelMailSendScope(): void {
    if (!this.pendingMailConsent) return;
    this.clearPendingMailConsent(new AuthError(
      AuthErrorType.Cancelled,
      this.tr("auth.error.mailConsentCancelled", "Email authorization was cancelled."),
    ));
    this.diag?.log("auth", "Mail.Send consent cancelled by user");
  }

  /** Ask for the optional Mail.Send scope on top of the existing grant.
   *  The browser URL is opened synchronously on the caller's click chain
   *  (mobile popup rules); the returned promise settles on the callback,
   *  denial, timeout, or logout/login supersession. Does not rotate the
   *  credential lineage and does not call onFreshLogin. */
  requestMailSendScope(): Promise<void> {
    if (!MS_AUTH_CONFIG.clientId) {
      return Promise.reject(new AuthError(
        AuthErrorType.ProviderError,
        this.tr("auth.error.clientNotConfigured", "OneDrive client ID not configured."),
      ));
    }
    if (!this.state.isLoggedIn || !this.state.accountId) {
      return Promise.reject(new AuthError(
        AuthErrorType.NoRefreshToken,
        this.tr("auth.error.notLoggedIn", "Not logged in"),
      ));
    }
    if (this.hasMailSendScope) return Promise.resolve();
    if (this.pending || this.pendingMailConsent) {
      if (this.pending) {
        return Promise.reject(new AuthError(
          AuthErrorType.ProviderError,
          this.tr("auth.error.mailConsentBusy", "Another sign-in is in progress."),
        ));
      }
      this.clearPendingMailConsent(new AuthError(
        AuthErrorType.Cancelled,
        this.tr("auth.error.mailConsentCancelled", "Email authorization was cancelled."),
      ));
    }

    const generation = this.authGeneration;
    const codeVerifier = generateCodeVerifier();
    const codeChallenge = generateCodeChallengeSync(codeVerifier);
    const state = generateState();
    const params = new URLSearchParams({
      client_id: MS_AUTH_CONFIG.clientId,
      response_type: "code",
      redirect_uri: MS_AUTH_CONFIG.redirectUri,
      scope: [...MS_AUTH_CONFIG.scopes, MAIL_SEND_SCOPE].join(" "),
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state,
      prompt: "consent",
    });
    const authUrl = `${MS_AUTH_CONFIG.authorizeEndpoint}?${params.toString()}`;

    return new Promise<void>((resolve, reject) => {
      const attempt: PendingMailConsentAttempt = {
        codeVerifier,
        state,
        authUrl,
        createdAt: Date.now(),
        generation,
        timer: null,
        resolve,
        reject,
      };
      attempt.timer = compatSetTimeout(() => {
        if (this.pendingMailConsent !== attempt) return;
        this.pendingMailConsent = null;
        attempt.timer = null;
        this.diag?.warn("auth", "Mail.Send consent timed out before callback");
        attempt.reject(new AuthError(
          AuthErrorType.NetworkError,
          this.tr("auth.error.mailConsentTimeout", "Email authorization timed out."),
        ));
      }, BROWSER_AUTH_PENDING_TTL_MS);
      this.pendingMailConsent = attempt;
      this.diag?.log("auth", "opening Mail.Send consent URL...");
      try {
        this.ctx.openUrl(authUrl);
      } catch (error) {
        if (this.pendingMailConsent === attempt) {
          this.clearPendingMailConsent();
        }
        reject(new AuthError(
          AuthErrorType.NetworkError,
          this.tr("auth.error.networkError", "Network error during authentication.", {
            details: error instanceof Error ? error.message : "unknown",
          }),
        ));
      }
    });
  }

  /** Start the OAuth login flow.
   *
   *  IMPORTANT — iOS WKWebView compat:
   *  Every operation between the user tap and window.open() MUST be
   *  synchronous. Any await breaks the "user initiated" gesture chain
   *  and causes iOS to block the popup. We use generateCodeChallengeSync()
   *  (inline SHA-256) instead of the async Web Crypto version for this
   *  reason. */
  async login(): Promise<void> {
    this.diag?.log("auth", `login() called, isLoggedIn=${this.state.isLoggedIn}, isPending=${!!this.pending}`);

    if (!MS_AUTH_CONFIG.clientId) {
      throw new AuthError(
        AuthErrorType.ProviderError,
        this.tr("auth.error.clientNotConfigured", "OneDrive client ID not configured."),
      );
    }

    // ---- Synchronous block: entire PKCE + URL construction and browser open ----
    // No await is allowed here. Mobile WebViews require window.open() to stay
    // on the same synchronous chain as the user tap.
    this.clearPendingMailConsent(new AuthError(
      AuthErrorType.Cancelled,
      this.tr("auth.error.mailConsentCancelled", "Email authorization was cancelled."),
    ));
    const generation = ++this.authGeneration;
    this.browserLoginCompleted = false;
    const codeVerifier = generateCodeVerifier();
    const codeChallenge = generateCodeChallengeSync(codeVerifier);
    const state = generateState();

    const params = new URLSearchParams({
      client_id: MS_AUTH_CONFIG.clientId,
      response_type: "code",
      redirect_uri: MS_AUTH_CONFIG.redirectUri,
      scope: MS_AUTH_CONFIG.scopes.join(" "),
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state,
      prompt: "consent", // force re-consent so scope upgrades (e.g. AppFolder → Files.ReadWrite) take effect
    });

    const authUrl = `${MS_AUTH_CONFIG.authorizeEndpoint}?${params.toString()}`;

    // Store the exact URL before opening it so a manual copy uses the same
    // state and PKCE verifier as the callback that this attempt expects.
    this.pending = {
      kind: "browser",
      codeVerifier,
      state,
      authUrl,
      createdAt: Date.now(),
    };
    this.pendingGeneration = generation;

    // Open the completed URL exactly once. Android WebView can leave a
    // pre-opened about:blank page unchanged without throwing on location
    // assignment, which made the former fallback report a false success.
    this.diag?.log("auth", "opening auth URL...");
    this.ctx.openUrl(authUrl);
    this.diag?.log("auth", "openUrl returned");
    // ---- End synchronous block ----

    // Start auto-polling — detects OAuth callback completion and refreshes UI
    this.startPolling();
    this.notifyChange();
    this.diag?.log("auth", "polling started");
  }

  /** Start a device code login (RFC 8628).
   *
   *  Issues a devicecode request and begins token polling. No browser popup
   *  is opened here, so this may be awaited freely — the "open verification
   *  page" action happens later on its own user click inside the modal.
   *
   *  Returns the attempt view for the waiting modal; any previous attempt is
   *  replaced before the request is sent, so a failed request leaves the new
   *  attempt (the caller decides whether to retry). */
  async beginDeviceCodeLogin(): Promise<DeviceCodeAttemptView> {
    this.diag?.log("auth", `beginDeviceCodeLogin() called, isLoggedIn=${this.state.isLoggedIn}, isPending=${!!this.pending}`);

    if (!MS_AUTH_CONFIG.clientId) {
      throw new AuthError(
        AuthErrorType.ProviderError,
        this.tr("auth.error.clientNotConfigured", "OneDrive client ID not configured."),
      );
    }

    this.clearPendingMailConsent(new AuthError(
      AuthErrorType.Cancelled,
      this.tr("auth.error.mailConsentCancelled", "Email authorization was cancelled."),
    ));
    const generation = ++this.authGeneration;
    this.browserLoginCompleted = false;
    // Replace any previous attempt of either kind.
    this.pending = null;
    this.pendingGeneration = null;
    this.stopPolling();
    this.stopDevicePolling();

    const body = new URLSearchParams({
      client_id: MS_AUTH_CONFIG.clientId,
      scope: MS_AUTH_CONFIG.scopes.join(" "),
    });

    let response: RequestUrlResponse;
    try {
      response = await withAuthRequestTimeout(
        requestUrl({
          url: MS_AUTH_CONFIG.deviceCodeEndpoint,
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: body.toString(),
          throw: false,
        }),
        AUTH_REQUEST_TIMEOUT_MS,
      );
    } catch (e) {
      throw new AuthError(
        AuthErrorType.NetworkError,
        this.tr("auth.error.networkError", "Network error during authentication.", { details: e instanceof Error ? e.message : "unknown" }),
      );
    }
    this.assertGeneration(generation);

    if (response.status !== 200) {
      const errorData = getOAuthErrorData(response.json);
      const details = formatOAuthProviderDetails(errorData);
      this.diag?.error("auth", "devicecode endpoint rejected request", {
        status: response.status,
        ...errorData,
      });
      throw new AuthError(
        AuthErrorType.ProviderError,
        this.tr("auth.error.providerError", `Device code endpoint returned ${response.status}: ${details}`, { details }),
      );
    }

    const data = response.json as DeviceCodeResponse;
    if (
      !data.user_code
      || !data.device_code
      || !data.verification_uri
      || !data.expires_in
      || !Number.isFinite(Number(data.expires_in))
      || Number(data.expires_in) <= 0
    ) {
      this.diag?.error("auth", "devicecode endpoint returned an incomplete response");
      throw new AuthError(
        AuthErrorType.ProviderError,
        this.tr("auth.error.providerError", "Device code response was incomplete."),
      );
    }

    // Microsoft currently does not return verification_uri_complete; treat it
    // as an optional enhancement and fall back to the plain verification page.
    const pending: PendingDeviceAuth = {
      kind: "device",
      deviceCode: data.device_code,
      userCode: data.user_code,
      verificationUri: data.verification_uri,
      verificationUriComplete: data.verification_uri_complete ?? null,
      expiresAt: Date.now() + Number(data.expires_in) * 1000,
      pollIntervalMs: Math.max(
        1000,
        finitePositiveNumber(data.interval, 5) * 1000,
      ),
      createdAt: Date.now(),
    };
    this.pending = pending;
    this.pendingGeneration = generation;
    this.deviceTickCount = 0;
    this.lastDeviceTickAt = 0;

    this.scheduleDevicePoll(pending.pollIntervalMs);
    this.notifyChange();
    this.diag?.log("auth", "device code request accepted, polling started");

    return {
      userCode: pending.userCode,
      verificationUri: pending.verificationUri,
      verificationUriComplete: pending.verificationUriComplete,
      expiresAt: pending.expiresAt,
      phase: "waiting",
    };
  }

  /** Cancel the current pending login attempt of either kind (modal close,
   *  cancel button, chooser dismissal). Bumps the generation so an in-flight
   *  request cannot commit a dangling attempt after cancellation. */
  cancelPendingLogin(): void {
    ++this.authGeneration;
    this.browserLoginCompleted = false;
    const hadAttempt = this.pending !== null;
    if (hadAttempt) this.diag?.log("auth", "pending login cancelled by user");
    this.pending = null;
    this.pendingGeneration = null;
    this.stopDevicePolling();
    if (hadAttempt) this.notifyChange();
  }

  /** Immediate one-shot poll for the current waiting device attempt — used by
   *  the modal's manual "check now" button and by window focus / foreground
   *  re-checks so a throttled background timer never leaves the modal
   *  unresponsive after the user returns. Awaits an in-flight tick instead of
   *  racing it, and respects a 2s gap since the last tick against focus
   *  storms. Resolves true only when a fresh tick actually ran. */
  checkDeviceCodeNow(): Promise<boolean> {
    const pending = this.pending;
    if (!pending || pending.kind !== "device" || pending.phase !== undefined) {
      return Promise.resolve(false);
    }
    if (this.deviceTickPromise) {
      return this.deviceTickPromise.then(() => false);
    }
    if (Date.now() - this.lastDeviceTickAt < 2000) {
      return Promise.resolve(false);
    }
    this.stopDevicePolling();
    return this.runDevicePollTick().then(() => true);
  }

  /** Open a URL in the system browser (delegates to the plugin launcher).
   *  The device-code modal uses this for the pre-filled verification page;
   *  the call must happen inside a user click to survive iOS popup rules. */
  openUrl(url: string): void {
    this.ctx.openUrl(url);
  }

  /** One-shot chain timer so slow_down can grow the interval and mobile
   *  suspension automatically resumes against the expiresAt deadline. */
  private scheduleDevicePoll(delayMs: number): void {
    this.devicePollTimer = compatSetTimeout(() => {
      this.devicePollTimer = null;
      void this.runDevicePollTick();
    }, delayMs);
  }

  private stopDevicePolling(): void {
    compatClearTimeout(this.devicePollTimer);
    this.devicePollTimer = null;
  }

  /** Run one poll tick, deduped: a scheduled timer tick, a manual check and a
   *  focus re-check all await the same in-flight tick instead of racing it. */
  private runDevicePollTick(): Promise<void> {
    if (this.deviceTickPromise) return this.deviceTickPromise;
    this.deviceTickPromise = this.doDevicePollTick().finally(() => {
      this.deviceTickPromise = null;
    });
    return this.deviceTickPromise;
  }

  private async doDevicePollTick(): Promise<void> {
    const pending = this.pending;
    const generation = this.pendingGeneration;
    if (
      !pending
      || pending.kind !== "device"
      || generation === null
      || generation !== this.authGeneration
      || pending.phase !== undefined
    ) {
      return;
    }

    this.lastDeviceTickAt = Date.now();
    this.deviceTickCount += 1;

    if (Date.now() >= pending.expiresAt) {
      pending.phase = "expired";
      this.diag?.warn("auth", "device code expired before approval");
      this.notifyChange();
      return;
    }

    const result = await this.deviceTokenPoll(pending.deviceCode);

    // The attempt may have been cancelled, regenerated or logged out while
    // the request was in flight — only commit against the same attempt.
    if (this.pending !== pending
      || this.pendingGeneration !== generation) {
      return;
    }

    // Every tick leaves a log line so an unresponsive modal is diagnosable:
    // a steady "pending" cadence proves the chain is alive and the provider
    // still waits for approval; a gap proves the chain died.
    this.diag?.log(
      "auth",
      `device code poll tick ${this.deviceTickCount}: ${result.status}`,
    );

    switch (result.status) {
      case "pending":
      case "networkError":
        this.scheduleDevicePoll(pending.pollIntervalMs);
        break;
      case "slowDown":
        pending.pollIntervalMs = Math.min(pending.pollIntervalMs + 5000, 60_000);
        this.scheduleDevicePoll(pending.pollIntervalMs);
        break;
      case "declined":
        pending.phase = "declined";
        this.diag?.warn("auth", "device code authorization declined by user");
        this.notifyChange();
        break;
      case "expired":
        pending.phase = "expired";
        this.diag?.warn("auth", "device code expired per provider");
        this.notifyChange();
        break;
      case "mismatch":
        pending.phase = "mismatch";
        this.diag?.warn("auth", "device code verification mismatch reported by provider");
        this.notifyChange();
        break;
      case "error":
        pending.phase = "failed";
        this.notifyChange();
        break;
      case "success": {
        try {
          await this.completeFreshLogin(result.tokens, generation);
        } catch (e) {
          if (e instanceof AuthOperationInvalidatedError) return;
          this.diag?.error("auth", "device code login completion failed", authErrorDiagData(e));
          if (this.pending === pending && pending.phase === undefined) {
            pending.phase = "failed";
          }
          this.notifyChange();
          return;
        }
        if (this.pending === pending) {
          this.pending = null;
          this.pendingGeneration = null;
          this.notifyChange();
        }
        break;
      }
    }
  }

  /** One token-endpoint poll for a device code. Never throws: transport
   *  failures become networkError (retried next tick), provider errors are
   *  classified into the terminal/transient states. */
  private async deviceTokenPoll(deviceCode: string): Promise<DevicePollResult> {
    const body = new URLSearchParams({
      client_id: MS_AUTH_CONFIG.clientId,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: deviceCode,
    });

    let response: RequestUrlResponse;
    try {
      response = await withAuthRequestTimeout(
        requestUrl({
          url: MS_AUTH_CONFIG.tokenEndpoint,
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: body.toString(),
          throw: false,
        }),
        AUTH_REQUEST_TIMEOUT_MS,
      );
    } catch (e) {
      this.diag?.warn("auth", "device code poll network error", authErrorDiagData(e));
      return { status: "networkError" };
    }

    if (response.status !== 200) {
      const errorData = getOAuthErrorData(response.json);
      switch (errorData.error) {
        case "authorization_pending":
          return { status: "pending" };
        case "slow_down":
          return { status: "slowDown" };
        case "authorization_declined":
          return { status: "declined" };
        case "expired_token":
          return { status: "expired" };
        case "bad_verification_code":
          return { status: "mismatch" };
        default:
          break;
      }
      if (response.status === 429) {
        return { status: "networkError" };
      }
      this.diag?.error("auth", "device code poll rejected", {
        status: response.status,
        ...errorData,
      });
      return { status: "error" };
    }

    return { status: "success", tokens: response.json as TokenResponse };
  }

  /** Handle the OAuth redirect callback */
  private async handleCallback(params: Record<string, string>): Promise<void> {
    const { code, state, error, error_description } = params;

    const pending = this.pending;
    const mailAttempt = this.pendingMailConsent;
    const matchesLogin = pending?.kind === "browser" && state === pending.state;
    if (mailAttempt && !matchesLogin) {
      await this.handleMailConsentCallback(params, mailAttempt);
      return;
    }
    const generation = this.pendingGeneration;
    if (!pending || pending.kind !== "browser" || generation === null) {
      this.diag?.warn("auth", "OAuth callback received but no pending browser auth");
      return;
    }

    // The five-minute lifetime is enforced here, not only by the `isPending`
    // getter: a throttled WebView timer or an old link must never reach the
    // token endpoint. Reject before any exchange and surface the failure
    // through the same waiting-modal path as the other callback failures.
    if (isBrowserPendingExpired(pending)) {
      this.diag?.warn("auth", "OAuth callback rejected: pending browser auth expired after 5 minutes");
      this.markBrowserAttemptFailed(pending);
      throw new AuthError(
        AuthErrorType.ProviderError,
        this.tr(
          "settings.account.pendingFailed",
          "Sign-in couldn’t complete — reopen the sign-in page to try again, or cancel and pick another method.",
        ),
      );
    }

    // Validate state for CSRF protection
    if (state !== pending.state) {
      this.markBrowserAttemptFailed(pending);
      throw new AuthError(AuthErrorType.StateMismatch, this.tr("auth.error.stateMismatch", "OAuth state mismatch."));
    }

    if (error) {
      this.markBrowserAttemptFailed(pending);
      throw new AuthError(
        AuthErrorType.ProviderError,
        this.tr("auth.error.providerError", `Microsoft error: ${error}`, { details: error_description || error }),
      );
    }

    if (!code) {
      this.markBrowserAttemptFailed(pending);
      throw new AuthError(AuthErrorType.ProviderError, this.tr("auth.error.noCode", "No authorization code received"));
    }

    try {
      this.assertGeneration(generation);
      // Exchange code for tokens
      const tokenResponse = await this.exchangeCodeForTokens(
        code,
        pending.codeVerifier,
      );
      this.assertGeneration(generation);

      await this.completeFreshLogin(tokenResponse, generation);
      this.assertGeneration(generation);
      if (this.pending === pending) {
        this.pending = null;
        this.pendingGeneration = null;
        this.stopPolling();
      }
      // Only now is a browser login a success: the fresh-login tail (token,
      // `/me`, account binding) settled and the waiting modal may confirm it.
      this.browserLoginCompleted = true;
    } catch (e) {
      this.markBrowserAttemptFailed(pending);
      throw e;
    }

    if (generation === this.authGeneration) this.notifyChange();
  }

  /** Handle the callback of a Mail.Send incremental consent attempt. */
  private async handleMailConsentCallback(
    params: Record<string, string>,
    attempt: PendingMailConsentAttempt,
  ): Promise<void> {
    const rejectAttempt = (error: AuthError): void => {
      if (this.pendingMailConsent === attempt) {
        this.pendingMailConsent = null;
        if (attempt.timer) {
          compatClearTimeout(attempt.timer);
          attempt.timer = null;
        }
      }
      this.diag?.warn("auth", "Mail.Send consent callback failed", authErrorDiagData(error));
      attempt.reject(error);
    };
    const { code, state, error, error_description } = params;
    if (Date.now() - attempt.createdAt > BROWSER_AUTH_PENDING_TTL_MS) {
      rejectAttempt(new AuthError(
        AuthErrorType.NetworkError,
        this.tr("auth.error.mailConsentTimeout", "Email authorization timed out."),
      ));
      return;
    }
    if (state !== attempt.state) {
      rejectAttempt(new AuthError(
        AuthErrorType.StateMismatch,
        this.tr("auth.error.stateMismatch", "OAuth state mismatch."),
      ));
      return;
    }
    if (error) {
      rejectAttempt(new AuthError(
        AuthErrorType.ProviderError,
        this.tr("auth.error.providerError", "Microsoft error: {details}", {
          details: error_description || error,
        }),
      ));
      return;
    }
    if (!code) {
      rejectAttempt(new AuthError(
        AuthErrorType.ProviderError,
        this.tr("auth.error.noCode", "No authorization code received"),
      ));
      return;
    }
    if (
      attempt.generation !== this.authGeneration
      || !this.canContinue()
      || !this.state.isLoggedIn
      || !this.state.accountId
    ) {
      rejectAttempt(new AuthError(
        AuthErrorType.Cancelled,
        this.tr("auth.error.mailConsentCancelled", "Email authorization was cancelled."),
      ));
      return;
    }
    try {
      const tokenResponse = await this.exchangeCodeForTokens(code, attempt.codeVerifier);
      if (attempt.generation !== this.authGeneration || !this.canContinue()) {
        throw new AuthOperationInvalidatedError();
      }
      await this.commitMailSendScope(tokenResponse, attempt.generation);
    } catch (e) {
      if (e instanceof AuthOperationInvalidatedError) {
        rejectAttempt(new AuthError(
          AuthErrorType.Cancelled,
          this.tr("auth.error.mailConsentCancelled", "Email authorization was cancelled."),
        ));
      } else if (e instanceof AuthError) {
        rejectAttempt(e);
      } else {
        rejectAttempt(new AuthError(
          AuthErrorType.NetworkError,
          this.tr("auth.error.networkError", "Network error during authentication.", {
            details: e instanceof Error ? e.message : "unknown",
          }),
        ));
      }
      return;
    }
    if (this.pendingMailConsent === attempt) {
      this.pendingMailConsent = null;
      if (attempt.timer) {
        compatClearTimeout(attempt.timer);
        attempt.timer = null;
      }
    }
    this.diag?.log("auth", "Mail.Send consent completed");
    attempt.resolve();
  }

  /** Commit a Mail.Send incremental grant without rotating the credential
   *  lineage or re-running the fresh-login state reset. The new access token
   *  must belong to the same verified account before any token is stored. */
  private async commitMailSendScope(
    tokenResponse: TokenResponse,
    generation: number,
  ): Promise<void> {
    if (!tokenResponse.access_token || !tokenResponse.refresh_token) {
      throw new AuthError(
        AuthErrorType.ProviderError,
        this.tr("auth.error.mailConsentIncomplete", "Microsoft did not return a renewable email authorization. Please try again."),
      );
    }
    if (!scopeIncludes(MAIL_SEND_SCOPE, tokenResponse.scope)) {
      throw new AuthError(
        AuthErrorType.ProviderError,
        this.tr("auth.error.mailConsentNotGranted", "Microsoft did not grant the email permission."),
      );
    }
    let response: RequestUrlResponse;
    try {
      response = await withAuthRequestTimeout(
        requestUrl({
          url: "https://graph.microsoft.com/v1.0/me?$select=id",
          method: "GET",
          headers: { Authorization: `Bearer ${tokenResponse.access_token}` },
          throw: false,
        }),
        AUTH_REQUEST_TIMEOUT_MS,
      );
    } catch (e) {
      throw new AuthError(
        AuthErrorType.NetworkError,
        this.tr("auth.error.networkError", "Network error during authentication.", {
          details: e instanceof Error ? e.message : "unknown",
        }),
      );
    }
    if (generation !== this.authGeneration) throw new AuthOperationInvalidatedError();
    const accountId = response.status === 200
      ? (response.json as { id?: unknown } | undefined)?.id
      : undefined;
    if (typeof accountId !== "string" || accountId.length === 0) {
      throw new AuthError(
        AuthErrorType.ProviderError,
        this.tr("auth.error.mailConsentAccountCheck", "Could not verify the Microsoft account."),
      );
    }
    if (accountId !== this.state.accountId) {
      throw new AuthError(
        AuthErrorType.ProviderError,
        this.tr("auth.error.mailConsentAccountMismatch", "Authorized a different Microsoft account. Please use the account signed in to EasySync."),
      );
    }
    const stored = await this.storeRefreshTokenIfCurrent(tokenResponse.refresh_token, generation);
    if (!stored) throw new AuthOperationInvalidatedError();
    this.accessToken = tokenResponse.access_token;
    this.state.accessTokenExpiry = resolveAccessTokenExpiryAt(tokenResponse.expires_in, Date.now());
    this.state.isLoggedIn = true;
    this.state.grantedScopes = tokenResponse.scope ?? "";
    this.warnOnMissingScopes(tokenResponse.scope);
    this.resetRefreshBackoff();
    this.notifyChange();
  }

  /** Failure parity with the device flow: keep the attempt so the waiting
   *  modal can surface the failure; stop polling (isPending reads the terminal
   *  phase). A later verification success settles the same attempt
   *  (`settleFailedLoginAttemptAfterVerification`). A newer attempt
   *  (generation moved on) is never touched by an older attempt's failure. */
  private markBrowserAttemptFailed(pending: PendingBrowserAuth): void {
    if (this.pending !== pending || pending.phase !== undefined) return;
    pending.phase = "failed";
    this.stopPolling();
    this.notifyChange();
  }

  /** Shared completion tail for every fresh login path (browser callback and
   *  device code success): persist the refresh token, activate the access
   *  token, bind /me identity, and let listeners reset dependent state.
   *  Throws when the tail settles without a bound account so both waiting
   *  views surface a failure instead of reporting a login that cannot
   *  authorize sync. */
  private async completeFreshLogin(
    tokenResponse: TokenResponse,
    generation: number,
  ): Promise<void> {
    this.assertGeneration(generation);
    // The new login starts a new credential lineage. Rotate the label before
    // writing the token: a crash between the two writes leaves the old token
    // with the new label, which can only fail closed (never inherit the old
    // account binding).
    if (tokenResponse.refresh_token) {
      await this.rotateCredentialId(generation);
      this.assertGeneration(generation);
      const stored = await this.storeRefreshTokenIfCurrent(
        tokenResponse.refresh_token,
        generation,
      );
      if (!stored) throw new AuthOperationInvalidatedError();
    }
    this.assertGeneration(generation);

    // Update in-memory state
    this.accessToken = tokenResponse.access_token;
    this.state.accessTokenExpiry = resolveAccessTokenExpiryAt(
      tokenResponse.expires_in,
      Date.now(),
    );
    this.state.isLoggedIn = true;
    this.state.grantedScopes = tokenResponse.scope ?? "";
    this.warnOnMissingScopes(tokenResponse.scope);
    this.resetRefreshBackoff();

    // A fresh login always binds the account through /me. The identity token
    // only lets this live verification record a pairing for later cold starts.
    await this.fetchUserProfile(
      generation,
      tokenResponse.access_token,
      readTokenIdentity(tokenResponse.id_token) ?? undefined,
    );
    this.assertGeneration(generation);
    if (!this.state.accountId) {
      // A fresh login only succeeds once `/me` (or a matching credential
      // binding) established the account; storing a token alone is not a
      // completed login. The session stays present (`isLoggedIn` true, queued
      // for the foreground verification retry), while the attempt fails so
      // the waiting modal shows failure + retry instead of "login successful".
      const failure = this.lastVerificationFailure;
      throw new AuthError(
        AuthErrorType.ProviderError,
        this.tr(
          "auth.error.providerError",
          "Microsoft sign-in error: {details}",
          { details: "account verification did not complete" },
        ),
        failure?.status !== undefined ? { status: failure.status } : undefined,
      );
    }

    this.diag?.log("auth", "OAuth login successful");
    // Fresh auth may have new scope — let listeners reset dependent state
    this.ctx.onFreshLogin?.();
  }

  /** Exchange authorization code for access + refresh tokens */
  private async exchangeCodeForTokens(
    code: string,
    codeVerifier: string,
  ): Promise<TokenResponse> {
    const body = new URLSearchParams({
      client_id: MS_AUTH_CONFIG.clientId,
      grant_type: "authorization_code",
      code,
      redirect_uri: MS_AUTH_CONFIG.redirectUri,
      code_verifier: codeVerifier,
    });

    return this.tokenRequest(body);
  }

  /** Refresh an expired access token */
  async refreshAccessToken(refreshToken?: string): Promise<string> {
    return this.refreshAccessTokenForGeneration(
      refreshToken,
      this.authGeneration,
    );
  }

  private async refreshAccessTokenForGeneration(
    refreshToken: string | undefined,
    generation: number,
  ): Promise<string> {
    const attempt = this.beginRefreshAccessToken(refreshToken, generation);
    try {
      return await attempt.promise;
    } finally {
      if (this.refreshInFlight === attempt) {
        this.refreshInFlight = null;
      }
    }
  }

  /** Join or start the one refresh request for this generation. Every waiter
   *  receives the same attempt object, so the transient-failure bookkeeping
   *  attached to it is recorded once per attempt rather than once per waiter. */
  private beginRefreshAccessToken(
    refreshToken: string | undefined,
    generation: number,
  ): RefreshAttempt {
    if (
      this.refreshInFlight
      && this.refreshInFlight.generation === generation
    ) {
      return this.refreshInFlight;
    }
    const attempt = {
      generation,
      promise: this.performRefreshAccessToken(refreshToken, generation),
      backoffRecorded: false,
    };
    this.refreshInFlight = attempt;
    return attempt;
  }

  private async performRefreshAccessToken(
    refreshToken: string | undefined,
    generation: number,
  ): Promise<string> {
    this.assertGeneration(generation);
    const rt = refreshToken ?? (await this.getStoredRefreshToken());
    this.assertGeneration(generation);
    if (!rt) {
      throw new AuthError(AuthErrorType.NoRefreshToken, this.tr("auth.error.noRefreshToken", "No refresh token available"));
    }

    const body = new URLSearchParams({
      client_id: MS_AUTH_CONFIG.clientId,
      grant_type: "refresh_token",
      refresh_token: rt,
    });

    try {
      const tokenResponse = await this.tokenRequest(body);
      this.assertGeneration(generation);

      // Update stored refresh token if a new one was returned
      if (tokenResponse.refresh_token) {
        const stored = await this.storeRefreshTokenIfCurrent(
          tokenResponse.refresh_token,
          generation,
        );
        if (!stored) throw new AuthOperationInvalidatedError();
      }
      this.assertGeneration(generation);

      this.accessToken = tokenResponse.access_token;
      this.state.accessTokenExpiry = resolveAccessTokenExpiryAt(
        tokenResponse.expires_in,
        Date.now(),
      );
      this.state.isLoggedIn = true;
      this.state.grantedScopes = tokenResponse.scope ?? "";
      this.warnOnMissingScopes(tokenResponse.scope);
      this.resetRefreshBackoff();
      await this.adoptPairedTokenIdentity(tokenResponse.id_token, generation);

      return this.accessToken;
    } catch (error) {
      if (error instanceof AuthOperationInvalidatedError) throw error;
      if (error instanceof AuthError) {
        if (error.type === AuthErrorType.CredentialsRevoked) {
          // Terminal: the stored refresh token is no longer valid. Callers
          // transition to logged-out.
          throw error;
        }
        if (error.type === AuthErrorType.NetworkError) {
          // Already a transient transport failure with its own localized
          // message. Re-wrapping would nest the error copy (the field log
          // read "认证网络错误：认证网络错误：net::ERR_NETWORK_IO_SUSPENDED")
          // and bury the original transport detail. Keep the single
          // classification downstream already relies on.
          throw error;
        }
        // Transient (5xx, timeout, unexpected provider rejection): the stored
        // credential is still valid, so the session stays logged in and a
        // later attempt retries. Unified as NetworkError so downstream
        // classification never mistakes this for a logout.
        throw new AuthError(
          AuthErrorType.NetworkError,
          this.tr("auth.error.networkError", "Network error during authentication.", {
            details: error.message,
          }),
        );
      }
      throw new AuthError(
        AuthErrorType.NetworkError,
        this.tr("auth.error.networkError", "Network error during authentication.", {
          details: error instanceof Error ? error.message : "unknown",
        }),
      );
    }
  }

  /** Token-refresh fast path (`DECISIONS` 2026-12-13.04): the identity token in
   *  the refresh response names the account the access token belongs to. When
   *  it matches the pairing a live /me recorded, the account is established
   *  without a Graph request. The identity never stands alone: it arrives in
   *  the same TLS response as the access token, and it is only ever compared
   *  with that pairing. Anything else — no identity token, an expired or
   *  foreign one, no or different pairing, an unreadable binding — leaves the
   *  account untouched, so the caller's /me path decides. */
  private async adoptPairedTokenIdentity(
    idToken: string | undefined,
    generation: number,
  ): Promise<void> {
    const identity = readTokenIdentity(idToken);
    const bindingStore = this.ctx.accountBinding;
    if (!identity || !bindingStore) return;
    let binding: AccountCredentialBindingV1 | null;
    try {
      binding = await bindingStore.get();
    } catch {
      return;
    }
    this.assertGeneration(generation);
    const paired = binding?.tokenIdentity;
    if (!binding || !paired || paired.oid !== identity.oid || paired.tid !== identity.tid) {
      return;
    }
    const wasUnverified = this.state.accountId === "";
    // Remember which lineage this binding belongs to: it may differ from the
    // local label (the pairing, not the label, authorized this session), and
    // logout must still compare-and-clear it.
    this.adoptedBindingCredentialIds.add(binding.credentialId);
    this.state.accountId = binding.accountId;
    this.state.userType = binding.userType ?? "";
    this.accountIdSource = "id-token";
    this.clearVerificationFailure();
    if (wasUnverified) {
      // Background verification can arrive after initialize() has already
      // exposed the pending session. Mirror the live-/me path here: restore
      // the display cache only for this account and let surfaces leave the
      // "connecting" presentation. During initialize() the tail notification
      // covers this window.
      this.state.displayName = "";
      this.state.accountName = "";
      await this.applyCachedProfile();
      if (!this._initializing) this.notifyChange();
    }
    this.settleFailedLoginAttemptAfterVerification();
  }

  /** A failed attempt whose tail (`/me` or binding) had not yet established
   *  the account is not the last word: when a later verification succeeds,
   *  settle that same attempt as a success so the waiting view confirms the
   *  real outcome instead of keeping a stale failure — and so re-entering the
   *  entry shows the account, not failure. */
  private settleFailedLoginAttemptAfterVerification(): void {
    const pending = this.pending;
    if (
      !pending
      || pending.phase !== "failed"
      || this.state.accountId === ""
    ) {
      return;
    }
    const kind = pending.kind;
    this.pending = null;
    this.pendingGeneration = null;
    this.stopPolling();
    if (kind === "browser") {
      this.browserLoginCompleted = true;
    }
    if (!this._initializing) this.notifyChange();
  }

  /**
   * Get a valid access token.
   * Refreshes automatically if expired.
   * This is the only method the sync engine should call.
   *
   * Login-persistence contract:
   * - Structural credential rejection (invalid_grant on refresh) → the stored
   *   credential is no longer valid: the session logs out (and the credential
   *   is deleted). This is the ONLY terminal refresh outcome.
   * - Any transient failure (network flake right after sleep/wake or offline
   *   periods, 5xx, timeouts) → the session STAYS logged in, the stored
   *   refresh token is preserved, and a later attempt retries (backoff, next
   *   sync round, or a connectivity event). Callers receive a NetworkError.
   */
  async getAccessToken(): Promise<string> {
    if (!this.state.isLoggedIn) {
      const established = await this.establishSessionFromStoredCredential();
      if (!established) {
        throw new AuthError(
          AuthErrorType.NoRefreshToken,
          this.tr("auth.error.notLoggedIn", "Not logged in"),
        );
      }
    }

    const token = await this.ensureFreshAccessToken();

    // A session recovered through refresh (e.g. cold start while offline) may
    // not have bound the account yet — anchor it via /me before returning.
    // /me failures stay non-fatal: sync authorization remains closed until
    // the account is bound, and a later round retries.
    if (!this.state.accountId) {
      await this.fetchUserProfile(this.authGeneration, token);
    }
    return token;
  }

  /** Get a valid access token, refreshing when expired and respecting the
   *  transient-failure backoff window. Throws NetworkError while in backoff
   *  without touching the network; CredentialsRevoked (after logout already
   *  performed by the caller's path) marks a terminal credential rejection. */
  private async ensureFreshAccessToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.state.accessTokenExpiry) {
      return this.accessToken;
    }

    if (this.refreshFailureBlockedUntil > Date.now()) {
      this.diag?.log("auth", "silent refresh in backoff, skipping attempt");
      throw new AuthError(
        AuthErrorType.NetworkError,
        this.tr("auth.error.networkError", "Network error during authentication.", {
          details: "refresh in backoff",
        }),
      );
    }

    this.diag?.log("auth", "access token expired, refreshing silently");
    const attempt = this.beginRefreshAccessToken(undefined, this.authGeneration);
    try {
      const token = await attempt.promise;
      this.resetRefreshBackoff();
      return token;
    } catch (e) {
      if (e instanceof AuthOperationInvalidatedError) {
        throw new AuthError(
          AuthErrorType.NoRefreshToken,
          this.tr("auth.error.notLoggedIn", "Not logged in"),
        );
      }
      if (e instanceof AuthError && e.type === AuthErrorType.CredentialsRevoked) {
        this.diag?.warn("auth", "token refresh rejected (invalid_grant), transitioning to logged-out");
        await this.logout();
        throw e;
      }
      this.diag?.warn("auth", `token refresh failed transiently, staying logged in: ${describeError(e)}`);
      // One failed shared attempt advances the backoff once, however many
      // callers awaited it. A later attempt is a new object and records again.
      if (!attempt.backoffRecorded) {
        attempt.backoffRecorded = true;
        this.recordRefreshFailure();
      }
      throw e;
    } finally {
      if (this.refreshInFlight === attempt) {
        this.refreshInFlight = null;
      }
    }
  }

  /** Connectivity-triggered silent refresh (window online / focus / returning
   *  to a visible document): immediately recovers a session whose token
   *  expired while offline or sleeping — without waiting for the next sync
   *  round timer. Never logs out on transient failure; `force` (online
   *  event) clears the transient backoff for a fresh chance. */
  async refreshNowIfNeeded(force = false): Promise<void> {
    if (this._initializing || this.pending) return;
    if (force) this.resetRefreshBackoff();
    const generation = this.authGeneration;
    try {
      if (!this.state.isLoggedIn) {
        const established = await this.establishSessionFromStoredCredential();
        if (!established) return;
      }
      const token = await this.ensureFreshAccessToken();
      if (!this.state.accountId) {
        await this.fetchUserProfile(generation, token);
      }
      // A transient /me outage can be survived by the recorded binding, or by
      // the one-time legacy bootstrap when the vault identity agrees.
      if (!this.state.accountId) {
        await this.tryBootstrapCredentialBinding();
      }
    } catch (e) {
      if (e instanceof AuthOperationInvalidatedError) return;
      // CredentialsRevoked already performed logout and notified; transient
      // failures already recorded backoff. Either way the session state is
      // coherent — log and move on.
      this.diag?.warn("auth", "connectivity-triggered refresh attempt failed", authErrorDiagData(e));
    }
  }

  /** When no token has been acquired yet (e.g. cold start while offline), a
   *  stored refresh token still proves an existing login: mark the session
   *  present so surfaces never show "logged out" for it. The next refresh
   *  recovers the token and binds the account. Returns false only when no
   *  credential exists (true "not logged in"). */
  private async establishSessionFromStoredCredential(): Promise<boolean> {
    const rt = await this.getStoredRefreshToken();
    if (!this.canContinue() || !rt) return false;
    if (!this.state.isLoggedIn) {
      this.state.isLoggedIn = true;
      this.notifyChange();
    }
    return true;
  }

  private recordRefreshFailure(): void {
    this.refreshFailureCount++;
    const index = Math.min(
      this.refreshFailureCount - 1,
      AuthModule.REFRESH_RETRY_DELAYS_MS.length - 1,
    );
    this.refreshFailureBlockedUntil =
      Date.now() + AuthModule.REFRESH_RETRY_DELAYS_MS[index];
  }

  private resetRefreshBackoff(): void {
    this.refreshFailureCount = 0;
    this.refreshFailureBlockedUntil = 0;
  }

  /** Log out only after SecretStorage confirms the refresh token is absent. */
  async logout(): Promise<boolean> {
    this.clearPendingMailConsent(new AuthError(
      AuthErrorType.Cancelled,
      this.tr("auth.error.mailConsentCancelled", "Email authorization was cancelled."),
    ));
    const generation = ++this.authGeneration;
    this.browserLoginCompleted = false;
    this.pending = null;
    this.pendingGeneration = null;
    this.stopPolling();
    this.stopDevicePolling();
    // Capture the lineages before any await: a later fresh login may rotate the
    // label, and this logout must never remove the new lineage's label or
    // binding. A binding adopted through the token-identity pairing may carry
    // a different lineage than the local label, so both are candidates.
    const credentialIdAtStart = this.credentialId;
    const adoptedBindingLineages = [...this.adoptedBindingCredentialIds];
    const refreshTokenRemoved = await this.enqueueSecretStorage(async () => {
      try {
        await this.ctx.secretStorage.remove(SS_REFRESH_TOKEN);
        const removed = (await this.ctx.secretStorage.get(SS_REFRESH_TOKEN)) === null;
        if (removed && credentialIdAtStart) {
          try {
            await this.ctx.secretStorage.remove(SS_CREDENTIAL_ID);
          } catch (error) {
            this.diag?.warn("auth", "failed to remove the local credential id", error);
          }
        }
        return removed;
      } catch (error) {
        this.diag?.error("auth", "failed to verify refresh token removal", error);
        return false;
      }
    });
    if (generation !== this.authGeneration) return false;
    if (!refreshTokenRemoved) {
      this.diag?.warn("auth", "logout incomplete — refresh token removal was not confirmed");
      this.notifyChange();
      return false;
    }

    // End the credential lineage with the token. The label and the vault-local
    // binding are best-effort: leaving either behind can only fail closed
    // (a binding without its matching label is never adopted).
    if (this.credentialId === credentialIdAtStart) {
      this.credentialId = null;
    }
    this.clearVerificationFailure();
    this.accountIdSource = "none";
    const bindingLineages = new Set<string>(adoptedBindingLineages);
    if (credentialIdAtStart) bindingLineages.add(credentialIdAtStart);
    for (const lineage of bindingLineages) {
      try {
        // Compare-and-clear: a newer login's binding must survive this logout.
        await this.ctx.accountBinding?.clear(lineage);
      } catch (error) {
        this.diag?.warn("auth", "failed to clear the verified account binding", error);
      }
      if (generation !== this.authGeneration) return false;
    }
    this.adoptedBindingCredentialIds.clear();

    // Clear cached user profile so next login fetches fresh data
    try {
      await this.enqueueProfileCache(async () => {
        if (generation !== this.authGeneration) return;
        await this.ctx.profileCache?.clear();
      });
    } catch {
      // Ignore cache clear errors
    }
    if (generation !== this.authGeneration) return false;
    this.accessToken = "";
    this.state = {
      accessTokenExpiry: 0,
      accountId: "",
      displayName: "",
      accountName: "",
      isLoggedIn: false,
      grantedScopes: "",
      userType: "",
    };
    this.resetRefreshBackoff();
    this.notifyChange();
    this.diag?.log("auth", "logged out");
    return true;
  }

  /** Make a POST request to the Microsoft token endpoint */
  private async tokenRequest(body: URLSearchParams): Promise<TokenResponse> {
    let response: RequestUrlResponse;
    try {
      response = await withAuthRequestTimeout(
        requestUrl({
          url: MS_AUTH_CONFIG.tokenEndpoint,
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: body.toString(),
          // OAuth failures are structured JSON responses. Keep them available
          // for redacted provider diagnostics instead of letting requestUrl
          // convert every HTTP 400+ response into an opaque network exception.
          throw: false,
        }),
        AUTH_REQUEST_TIMEOUT_MS,
      );
    } catch (e) {
      throw new AuthError(
        AuthErrorType.NetworkError,
        this.tr("auth.error.networkError", "Network error during authentication.", { details: e instanceof Error ? e.message : "unknown" }),
      );
    }

    if (response.status !== 200) {
      const errorData = getOAuthErrorData(response.json);
      const details = formatOAuthProviderDetails(errorData);
      this.diag?.error("auth", "token endpoint rejected OAuth request", {
        status: response.status,
        ...errorData,
      });
      const provider = { status: response.status, error: errorData.error };
      if (
        body.get("grant_type") === "refresh_token"
        && errorData.error === "invalid_grant"
      ) {
        // Structural rejection of the stored refresh token (revoked, expired
        // by inactivity, superseded): terminal — the session must log out.
        // Other grant types keep their existing ProviderError semantics.
        throw new AuthError(
          AuthErrorType.CredentialsRevoked,
          this.tr("auth.error.refreshFailed", "Token refresh failed."),
          provider,
        );
      }
      throw new AuthError(
        AuthErrorType.ProviderError,
        this.tr("auth.error.providerError", `Token endpoint returned ${response.status}: ${details}`, { details }),
        provider,
      );
    }

    return response.json as TokenResponse;
  }

  /** Get the stored refresh token from SecretStorage */
  private async getStoredRefreshToken(): Promise<string | null> {
    try {
      await this.secretStorageTail;
      return await this.ctx.secretStorage.get(SS_REFRESH_TOKEN);
    } catch {
      throw new AuthError(
        AuthErrorType.SecretStorageUnavailable,
        this.tr("auth.error.secretStorageUnavailable", "SecretStorage not available"),
      );
    }
  }

  private storeRefreshTokenIfCurrent(
    refreshToken: string,
    generation: number,
  ): Promise<boolean> {
    return this.enqueueSecretStorage(async () => {
      if (generation !== this.authGeneration) return false;
      await this.ctx.secretStorage.set(SS_REFRESH_TOKEN, refreshToken);
      return generation === this.authGeneration;
    });
  }

  /** A reduced OAuth grant is a plausible cause of later Graph 403/404s.
   *  Log it at warning level so it reaches the diagnostic report; do not
   *  block login or change the existing flow. The identity scopes are not
   *  sync permissions: a session that consented before they were requested
   *  simply keeps the Graph /me path, so their absence is not a warning. */
  private warnOnMissingScopes(scope: string | undefined): void {
    if (!scope || !scope.trim()) return;
    const granted = new Set(scope.toLowerCase().split(/\s+/).filter(Boolean));
    const missing = MS_AUTH_CONFIG.scopes.filter((required) =>
      !NON_SYNC_SCOPES.has(required) && !granted.has(required.toLowerCase())
    );
    if (missing.length > 0) {
      this.diag?.warn("auth", "OAuth token is missing required scopes", {
        grantedScopes: scope,
        missingScopes: missing,
      });
    }
  }

  /**
   * 账号名（展示兜底）：Graph `mail` 优先，其次 `userPrincipalName`。只用于
   * displayName 为空白／不可见时给用户一个可识别的账号，绝不参与身份判定。
   */
  private static resolveGraphAccountName(data: {
    mail?: string | null;
    userPrincipalName?: string | null;
  }): string {
    for (const candidate of [data.mail, data.userPrincipalName]) {
      if (typeof candidate === "string" && candidate.trim().length > 0) {
        return candidate.trim();
      }
    }
    return "";
  }

  /** Fetch user profile from Microsoft Graph to populate displayName, accountName
   *  and accountId. Cached profile data is display-only. Account authorization
   *  is anchored either to /me for the current access token or, on a token
   *  refresh, to the token's own identity token matching the recorded pairing
   *  (`adoptPairedTokenIdentity`). `tokenIdentity` is the identity carried by
   *  the token this /me verifies. */
  private fetchUserProfile(
    generation: number,
    accessToken: string,
    tokenIdentity?: TokenIdentity,
  ): Promise<void> {
    const inFlight = this.profileFetchInFlight;
    if (
      inFlight
      && inFlight.generation === generation
      && inFlight.accessToken === accessToken
    ) {
      return inFlight.promise;
    }
    const promise = this.fetchUserProfileOnce(generation, accessToken, tokenIdentity)
      .finally(() => {
        if (this.profileFetchInFlight?.promise === promise) {
          this.profileFetchInFlight = null;
        }
      });
    this.profileFetchInFlight = { generation, accessToken, promise };
    return promise;
  }

  /** Display name and account name from the profile cache. Display-only:
   *  never an identity source. Returns the cached record so a caller can tell
   *  whether a live /me changed anything. */
  private async applyCachedProfile(): Promise<CachedProfile | null> {
    const cached = await this.enqueueProfileCache(
      async () => this.ctx.profileCache?.get() ?? null,
    );
    if (
      cached
      && (this.state.accountId === "" || cached.accountId === this.state.accountId)
    ) {
      this.state.displayName = cached.displayName;
      this.state.accountName = cached.accountName ?? "";
      return cached;
    }
    return null;
  }

  private async fetchUserProfileOnce(
    generation: number,
    accessToken: string,
    tokenIdentity?: TokenIdentity,
  ): Promise<void> {
    const cached = await this.applyCachedProfile();
    this.assertGeneration(generation);
    if (cached) {
      this.diag?.log("auth", `profile display cache hit: ${cached.displayName}`);
    }
    this.state.accountId = "";
    this.accountIdSource = "none";
    this.diag?.log("auth", "verifying current token account through Graph /me");

    try {
      const response = await withAuthRequestTimeout(
        requestUrl({
          url: "https://graph.microsoft.com/v1.0/me?$select=displayName,id,userType,userPrincipalName,mail",
          method: "GET",
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
          throw: false,
        }),
        AUTH_REQUEST_TIMEOUT_MS,
      );
      this.assertGeneration(generation);

      if (response.status === 200) {
        const data = response.json as {
          displayName?: string;
          id?: string;
          userType?: string;
          userPrincipalName?: string | null;
          mail?: string | null;
        };
        if (data.displayName) {
          this.state.displayName = data.displayName;
        }
        this.state.accountName = AuthModule.resolveGraphAccountName(data);
        if (typeof data.userType === "string") {
          this.state.userType = data.userType;
        }
        if (data.id) {
          const wasUnverified = this.state.accountId === "";
          this.state.accountId = data.id;
          this.accountIdSource = "me";
          this.clearVerificationFailure();
          // The identity token arrives in the same response as the access
          // token, so pairing it here binds this accountId to the token's own
          // name under a live /me. The two may use different id forms (personal
          // accounts: a GUID vs Graph's 16-hex id), so equality is not required
          // — a disagreement is only recorded for diagnostics
          // (`DECISIONS` 2026-12-13.04 修订).
          if (tokenIdentity && tokenIdentity.oid !== data.id) {
            this.diag?.log(
              "auth",
              "identity token and Graph /me use different id forms; pairing recorded from the token",
            );
          }
          await this.persistAccountBinding(generation, tokenIdentity);
          this.assertGeneration(generation);
          // Binding the account reopens sync authorization, so a surface still
          // showing the pending-session state must refresh. During
          // initialize() the tail notifyChange already covers this window.
          if (wasUnverified && !this._initializing) {
            this.notifyChange();
          }
          this.settleFailedLoginAttemptAfterVerification();
        } else {
          // A 200 without an id cannot authorize anything; treat it as a
          // provider anomaly so a matching binding can still carry the
          // session while /me is unhealthy.
          this.recordVerificationFailure("provider", response.status);
        }
        if (
          this.state.accountId
          && (
            cached?.displayName !== this.state.displayName
            || (cached?.accountName ?? "") !== this.state.accountName
            || cached.accountId !== this.state.accountId
          )
        ) {
          const profile = {
            displayName: this.state.displayName,
            accountName: this.state.accountName,
            accountId: this.state.accountId,
          };
          await this.enqueueProfileCache(async () => {
            if (generation !== this.authGeneration) return;
            await this.ctx.profileCache?.set(profile);
          });
          this.assertGeneration(generation);
        }
      } else {
        this.diag?.warn("auth", "failed to verify current token account", {
          status: response.status,
        });
        this.recordVerificationFailure(
          classifyAccountVerificationStatus(response.status),
          response.status,
          parseRetryAfterMs(response.headers),
        );
      }
    } catch (e) {
      if (e instanceof AuthOperationInvalidatedError) throw e;
      if (!this.canContinue()) return;
      this.diag?.warn("auth", "failed to verify current token account", e);
      const failure = classifyAccountVerificationError(e);
      this.recordVerificationFailure(
        failure.kind,
        failure.status,
        failure.retryAfterMs,
      );
    }

    // /me could not confirm the account. The binding may still prove that the
    // current credential lineage is the one verified for this vault; that is
    // the only fallback, and it never applies to auth rejections.
    if (!this.canContinue()) return;
    await this.tryAdoptCredentialBinding(generation);
  }

  /** Persist the binding between the live-verified account and the current
   *  credential lineage. Best effort: a failed write never blocks the bind.
   *  `tokenIdentity` is recorded only when it was seen agreeing with this live
   *  /me; a verification without one rewrites the binding without a pairing. */
  private async persistAccountBinding(
    generation: number,
    tokenIdentity?: TokenIdentity,
  ): Promise<void> {
    const bindingStore = this.ctx.accountBinding;
    const accountId = this.state.accountId;
    if (!bindingStore || !accountId) return;
    let credentialId: string;
    try {
      credentialId = await this.ensureCredentialId();
    } catch (error) {
      this.diag?.warn("auth", "failed to read the local credential id for binding", error);
      return;
    }
    if (generation !== this.authGeneration || this.state.accountId !== accountId) {
      return;
    }
    try {
      const next: AccountCredentialBindingV1 = {
        version: 1,
        accountId,
        credentialId,
        verifiedAt: Date.now(),
        ...(tokenIdentity
          ? { tokenIdentity, ...(this.state.userType ? { userType: this.state.userType } : {}) }
          : {}),
      };
      const existing = await bindingStore.get();
      if (generation !== this.authGeneration || this.state.accountId !== accountId) {
        return;
      }
      if (
        existing
        && existing.accountId === next.accountId
        && existing.credentialId === next.credentialId
        && existing.tokenIdentity?.oid === next.tokenIdentity?.oid
        && existing.tokenIdentity?.tid === next.tokenIdentity?.tid
        && (existing.userType ?? "") === (next.userType ?? "")
      ) {
        return;
      }
      await bindingStore.set(next);
    } catch (error) {
      this.diag?.warn("auth", "failed to persist the verified account binding", error);
    }
  }

  /** Continue a verified session when /me is temporarily unavailable, but only
   *  when the credential lineage matches the one that was verified before. */
  private async tryAdoptCredentialBinding(generation: number): Promise<boolean> {
    if (!this.canContinue()) return false;
    if (this.state.accountId || !this.state.isLoggedIn) return false;
    if (!this.isTransientVerificationFailure()) return false;
    const bindingStore = this.ctx.accountBinding;
    if (!bindingStore) return false;

    let binding: AccountCredentialBindingV1 | null = null;
    let credentialId: string;
    try {
      binding = await bindingStore.get();
      if (generation !== this.authGeneration) return false;
      if (!binding) return false;
      credentialId = await this.ensureCredentialId();
    } catch (error) {
      this.diag?.warn("auth", "failed to read the verified account binding", error);
      return false;
    }
    if (generation !== this.authGeneration || this.state.accountId) {
      return false;
    }
    if (binding.credentialId !== credentialId) {
      this.diag?.log(
        "auth",
        "verified account binding does not match the current credential lineage",
      );
      return false;
    }

    this.state.accountId = binding.accountId;
    this.accountIdSource = "credential-binding";
    this.clearVerificationFailure();
    this.diag?.log("auth", "adopted verified account from the local credential binding");
    if (!this._initializing) this.notifyChange();
    this.settleFailedLoginAttemptAfterVerification();
    return true;
  }

  /** One-time legacy bootstrap: with no binding yet, accept the durable vault
   *  identity only when the cached /me account, the state's bound account and
   *  the drive the current token can open all agree. This is deliberately
   *  narrower than "trust the cache": a different account resolves a different
   *  default drive and fails closed. Focus storms share one attempt. */
  async tryBootstrapCredentialBinding(): Promise<boolean> {
    if (this.bootstrapInFlight) return this.bootstrapInFlight;
    const attempt = this.runBootstrapCredentialBinding().finally(() => {
      if (this.bootstrapInFlight === attempt) {
        this.bootstrapInFlight = null;
      }
    });
    this.bootstrapInFlight = attempt;
    return attempt;
  }

  private async runBootstrapCredentialBinding(): Promise<boolean> {
    if (!this.canContinue() || this.state.accountId || !this.state.isLoggedIn || this._initializing) {
      return false;
    }
    if (!this.isTransientVerificationFailure()) return false;
    const bindingStore = this.ctx.accountBinding;
    const vaultIdentity = this.ctx.vaultIdentity;
    if (!bindingStore || !vaultIdentity) return false;

    const generation = this.authGeneration;
    try {
      const cached = await this.enqueueProfileCache(
        async () => this.ctx.profileCache?.get(),
      );
      this.assertGeneration(generation);
      const cachedAccountId = cached?.accountId ?? "";
      const boundAccountId = vaultIdentity.getBoundAccountId() ?? "";
      const boundDriveId = vaultIdentity.getBoundDriveId() ?? "";
      if (!cachedAccountId || !boundAccountId || !boundDriveId) return false;
      if (cachedAccountId !== boundAccountId) return false;

      const token = await this.ensureFreshAccessToken();
      this.assertGeneration(generation);
      const currentDriveId = await this.probeDefaultDriveId(token);
      this.assertGeneration(generation);
      if (!currentDriveId || currentDriveId !== boundDriveId) {
        this.diag?.log(
          "auth",
          "credential bootstrap did not match the bound cloud drive",
        );
        return false;
      }

      const credentialId = await this.ensureCredentialId();
      this.assertGeneration(generation);
      this.state.accountId = boundAccountId;
      this.accountIdSource = "credential-bootstrap";
      this.clearVerificationFailure();
      try {
        await bindingStore.set({
          version: 1,
          accountId: boundAccountId,
          credentialId,
          verifiedAt: Date.now(),
        });
      } catch (error) {
        // The account is usable for this session; the binding can be written
        // again by the next live /me. Never fail the rescued session here.
        this.diag?.warn("auth", "failed to persist the bootstrapped account binding", error);
      }
      this.diag?.log(
        "auth",
        "bootstrapped verified account from cached account and bound drive",
      );
      this.notifyChange();
      this.settleFailedLoginAttemptAfterVerification();
      return true;
    } catch (error) {
      if (error instanceof AuthOperationInvalidatedError) return false;
      this.diag?.warn("auth", "credential bootstrap attempt failed", error);
      return false;
    }
  }

  /** Read the drive id the current token defaults to. Used only by the legacy
   *  bootstrap; 5xx/timeouts here leave the session fail-closed. */
  private async probeDefaultDriveId(accessToken: string): Promise<string | null> {
    const response = await withAuthRequestTimeout(
      requestUrl({
        url: "https://graph.microsoft.com/v1.0/me/drive?$select=id",
        method: "GET",
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
        throw: false,
      }),
      AUTH_REQUEST_TIMEOUT_MS,
    );
    if (response.status !== 200) return null;
    const data = response.json as { id?: unknown };
    return typeof data.id === "string" && data.id.length > 0 ? data.id : null;
  }

  /** One manual/local verification attempt. Returns true once accountId is
   *  bound (live /me, the paired identity token on a refresh, the credential
   *  binding, or the legacy bootstrap). */
  async verifyAccountNow(options: { allowBootstrap?: boolean } = {}): Promise<boolean> {
    if (!this.canContinue()) return false;
    if (this.state.accountId) return true;
    if (this._initializing) return false;
    if (!this.state.isLoggedIn) {
      const established = await this.establishSessionFromStoredCredential();
      if (!established) return false;
    }
    if (this.verificationAttemptInFlight) return this.verificationAttemptInFlight;

    const attempt = this.runAccountVerification(options).finally(() => {
      if (this.verificationAttemptInFlight === attempt) {
        this.verificationAttemptInFlight = null;
      }
    });
    this.verificationAttemptInFlight = attempt;
    return attempt;
  }

  private async runAccountVerification(
    options: { allowBootstrap?: boolean },
  ): Promise<boolean> {
    const generation = this.authGeneration;
    this.lastVerificationAttemptAt = Date.now();
    try {
      const token = await this.ensureFreshAccessToken();
      this.assertGeneration(generation);
      // A refresh inside ensureFreshAccessToken may already have established
      // the account through the paired token identity.
      if (!this.state.accountId) {
        await this.fetchUserProfile(generation, token);
      }
      this.assertGeneration(generation);
      if (!this.state.accountId && options.allowBootstrap !== false) {
        await this.tryBootstrapCredentialBinding();
      }
      return this.state.accountId !== "";
    } catch (error) {
      if (error instanceof AuthOperationInvalidatedError) return false;
      if (!this.canContinue()) return false;
      this.diag?.warn("auth", "account verification attempt failed", authErrorDiagData(error));
      if (error instanceof AuthError && error.type === AuthErrorType.NetworkError) {
        this.recordVerificationFailure("network");
      }
      return false;
    }
  }

  /** Foreground retry control; the host page lifecycle decides when the
   *  session is visible. Hidden pages stop the chain to avoid background
   *  request storms. */
  setVerificationRetryActive(active: boolean): void {
    if (active === this.verificationRetryActive) {
      if (active) this.requestImmediateVerificationRetry();
      return;
    }
    this.verificationRetryActive = active;
    if (active) {
      this.verificationRetryAttempt = 0;
      this.requestImmediateVerificationRetry();
    } else {
      this.stopVerificationRetry();
    }
  }

  /** A foreground/online signal restarts the chain instead of waiting out a
   *  five-minute backoff. The 5s floor still protects against focus storms. */
  private requestImmediateVerificationRetry(): void {
    if (!this.isSessionPending) return;
    if (this.verificationRetryTimer) {
      compatClearTimeout(this.verificationRetryTimer);
      this.verificationRetryTimer = null;
    }
    const sinceLast = Date.now() - this.lastVerificationAttemptAt;
    this.scheduleVerificationRetry(
      Math.max(0, ACCOUNT_VERIFY_MIN_GAP_MS - sinceLast),
    );
  }

  stopVerificationRetry(): void {
    if (this.verificationRetryTimer) {
      compatClearTimeout(this.verificationRetryTimer);
      this.verificationRetryTimer = null;
    }
    this.verificationRetryAttempt = 0;
  }

  /** Plugin unload cancellation path: stop every timer this module owns and
   *  invalidate in-flight continuations so none of them can write through a
   *  stale host context. Idempotent; a disposed module never resumes work. */
  dispose(): void {
    if (!this.canContinue()) return;
    // Supersede every in-flight generation as well: a continuation that only
    // follows the generation contract is invalidated without knowing about
    // disposal, so `disposed` is needed only where no generation is in scope.
    this.clearPendingMailConsent();
    ++this.authGeneration;
    this.disposed = true;
    this.browserLoginCompleted = false;
    this.verificationRetryActive = false;
    this.stopVerificationRetry();
    this.stopPolling();
    this.stopDevicePolling();
    this.pending = null;
    this.pendingGeneration = null;
  }

  private scheduleVerificationRetry(delayOverride?: number): void {
    if (!this.canContinue() || !this.verificationRetryActive || !this.isSessionPending) {
      this.stopVerificationRetry();
      return;
    }
    const index = Math.min(
      this.verificationRetryAttempt,
      ACCOUNT_VERIFY_RETRY_DELAYS_MS.length - 1,
    );
    const baseDelay = delayOverride ?? ACCOUNT_VERIFY_RETRY_DELAYS_MS[index];
    const delay = Math.min(
      Math.max(baseDelay, this.verificationRetryAfterRemainingMs()),
      ACCOUNT_VERIFY_RETRY_MAX_DELAY_MS,
    );
    // Reschedule instead of keeping an existing timer: it may be due inside
    // the window a newly recorded Retry-After just opened, and the next `/me`
    // must not fire before that window ends.
    if (this.verificationRetryTimer) {
      compatClearTimeout(this.verificationRetryTimer);
      this.verificationRetryTimer = null;
    }
    this.verificationRetryTimer = compatSetTimeout(() => {
      this.verificationRetryTimer = null;
      void this.runScheduledVerificationRetry();
    }, delay);
  }

  /** Remaining provider Retry-After window, measured from the failure instant
   *  (not from when a timer happens to be scheduled). */
  private verificationRetryAfterRemainingMs(now = Date.now()): number {
    const failure = this.lastVerificationFailure;
    if (failure?.retryAfterMs === undefined) return 0;
    return Math.max(0, failure.at + failure.retryAfterMs - now);
  }

  private async runScheduledVerificationRetry(): Promise<void> {
    if (!this.canContinue() || !this.verificationRetryActive || !this.isSessionPending) {
      this.stopVerificationRetry();
      return;
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      this.stopVerificationRetry();
      return;
    }
    const now = Date.now();
    const sinceLast = now - this.lastVerificationAttemptAt;
    const wait = Math.max(
      ACCOUNT_VERIFY_MIN_GAP_MS - sinceLast,
      this.verificationRetryAfterRemainingMs(now),
    );
    // Also guard at the firing point: even if a timer was armed before the
    // newest Retry-After arrived, skip the request and wait out the window.
    if (wait > 0) {
      this.scheduleVerificationRetry(wait);
      return;
    }
    this.verificationRetryAttempt += 1;
    const verified = await this.verifyAccountNow({ allowBootstrap: true });
    if (!this.canContinue()) return;
    if (verified) {
      this.stopVerificationRetry();
      return;
    }
    if (this.lastVerificationFailure?.kind === "auth") {
      this.stopVerificationRetry();
      return;
    }
    this.scheduleVerificationRetry();
  }

  private isTransientVerificationFailure(): boolean {
    const kind = this.lastVerificationFailure?.kind;
    return kind === "network" || kind === "timeout" || kind === "provider";
  }

  private recordVerificationFailure(
    kind: AccountVerificationFailureKind,
    status?: number,
    retryAfterMs?: number,
  ): void {
    if (!this.canContinue()) return;
    this.lastVerificationFailure = { kind, status, retryAfterMs, at: Date.now() };
    if (kind === "auth") {
      this.stopVerificationRetry();
    } else if (this.verificationRetryActive) {
      this.scheduleVerificationRetry();
    }
  }

  private clearVerificationFailure(): void {
    this.lastVerificationFailure = null;
    this.stopVerificationRetry();
  }

  /** Read the credential-lineage label without creating one. */
  private async readCredentialId(): Promise<string | null> {
    await this.secretStorageTail;
    return await this.ctx.secretStorage.get(SS_CREDENTIAL_ID);
  }

  /** Read the label, creating one lazily for installs that predate it. */
  private async ensureCredentialId(): Promise<string> {
    if (this.credentialId) return this.credentialId;
    if (this.credentialIdLoad) return this.credentialIdLoad;
    const load = (async () => {
      let existing: string | null;
      try {
        existing = await this.readCredentialId();
      } catch {
        throw new AuthError(
          AuthErrorType.SecretStorageUnavailable,
          this.tr("auth.error.secretStorageUnavailable", "SecretStorage not available"),
        );
      }
      if (existing && existing.length > 0) {
        this.credentialId = existing;
        return existing;
      }
      const generated = generateCredentialId();
      await this.enqueueSecretStorage(async () => {
        if (!this.canContinue()) return;
        await this.ctx.secretStorage.set(SS_CREDENTIAL_ID, generated);
      });
      this.credentialId = generated;
      return generated;
    })().finally(() => {
      this.credentialIdLoad = null;
    });
    this.credentialIdLoad = load;
    return load;
  }

  /** A fresh login starts a new credential lineage; write the label before the
   *  token so any crash leaves a mismatch (fail-closed), never a stale match. */
  private async rotateCredentialId(generation: number): Promise<string> {
    const generated = generateCredentialId();
    await this.enqueueSecretStorage(async () => {
      if (generation !== this.authGeneration) return;
      await this.ctx.secretStorage.set(SS_CREDENTIAL_ID, generated);
    });
    this.assertGeneration(generation);
    this.credentialId = generated;
    return generated;
  }

  private notifyChange(): void {
    if (!this.canContinue()) return;
    if (this.onChange) {
      this.onChange();
    }
  }
}

/** A 128-bit random label for one credential lineage. It names the stored
 *  refresh-token family; it is not the token and cannot be used to obtain one. */
function generateCredentialId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Classify an HTTP status from /me: only 429/5xx are transient enough for the
 *  binding fallback and the retry chain. */
function classifyAccountVerificationStatus(
  status: number,
): AccountVerificationFailureKind {
  if (status === 401 || status === 403) return "auth";
  if (status === 429 || status === 408) return "provider";
  if (status >= 500 && status <= 599) return "provider";
  if (status >= 400 && status <= 499) return "auth";
  return "unknown";
}

function classifyAccountVerificationError(error: unknown): {
  kind: AccountVerificationFailureKind;
  status?: number;
  retryAfterMs?: number;
} {
  if (error instanceof AuthRequestTimeoutError) {
    return { kind: "timeout" };
  }
  const status = typeof (error as { status?: unknown })?.status === "number"
    ? (error as { status: number }).status
    : undefined;
  if (status !== undefined) {
    const responseHeaders = (error as {
      headers?: Record<string, string>;
      response?: { headers?: Record<string, string> };
    })?.response?.headers ?? (error as { headers?: Record<string, string> })?.headers;
    return {
      kind: classifyAccountVerificationStatus(status),
      status,
      retryAfterMs: parseRetryAfterMs(responseHeaders),
    };
  }
  return { kind: "network" };
}

/** Retry-After is either delta-seconds or an HTTP date; cap it at the retry
 *  ceiling so a malformed provider value cannot strand the session. */
function parseRetryAfterMs(
  headers: Record<string, string> | undefined,
): number | undefined {
  const raw = headers?.["retry-after"];
  const parsed = parseRetryAfterValue(raw, {
    seconds: "number",
    httpDate: true,
  });
  if (parsed === null) return undefined;
  if (parsed.kind === "seconds") {
    return Math.min(parsed.seconds * 1000, ACCOUNT_VERIFY_RETRY_MAX_DELAY_MS);
  }
  return Math.min(
    Math.max(0, parsed.atMs - Date.now()),
    ACCOUNT_VERIFY_RETRY_MAX_DELAY_MS,
  );
}

/** Provider `expires_in` → absolute access-token expiry instant. A missing or
 *  non-numeric value must degrade to "already due" instead of NaN: freshness
 *  checks compare `Date.now() < expiry`, and NaN always compares false in a
 *  way that would make every later check take the refresh path forever. The
 *  already-due form keeps the tokens just issued and simply refreshes again
 *  on the next token need (60s buffer included in the healthy branch). */
function resolveAccessTokenExpiryAt(expiresInSeconds: unknown, now: number): number {
  const seconds = typeof expiresInSeconds === "number"
    ? expiresInSeconds
    : Number(expiresInSeconds);
  return Number.isFinite(seconds) && seconds > 60
    ? now + (seconds - 60) * 1000
    : now;
}

/** Case-insensitive scope-list membership (provider casing can vary). */
function scopeIncludes(target: string, scope: string | undefined): boolean {
  if (!scope) return false;
  const wanted = target.toLowerCase();
  return scope.toLowerCase().split(/\s+/).some((token) => token === wanted);
}

/** Numeric provider fields arrive as JSON numbers; a corrupted value must
 *  degrade to the documented default instead of poisoning timeout math
 *  (e.g. `Math.max(1000, NaN)` scheduling an immediate-fire poll loop). */
function finitePositiveNumber(value: unknown, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Keep provider diagnostics useful without ever retaining tokens or codes. */
function getOAuthErrorData(value: unknown): {
  error?: string;
  errorDescription?: string;
  traceId?: string;
  correlationId?: string;
} {
  if (!value || typeof value !== "object") return {};
  const record = value as Record<string, unknown>;
  const text = (candidate: unknown, max = 320): string | undefined => {
    if (typeof candidate !== "string" || candidate.length === 0) return undefined;
    return candidate.replace(/[\r\n]+/g, " ").slice(0, max);
  };
  return {
    ...(text(record.error) ? { error: text(record.error) } : {}),
    ...(text(record.error_description) ? { errorDescription: text(record.error_description) } : {}),
    ...(text(record.trace_id, 96) ? { traceId: text(record.trace_id, 96) } : {}),
    ...(text(record.correlation_id, 96) ? { correlationId: text(record.correlation_id, 96) } : {}),
  };
}

function formatOAuthProviderDetails(data: ReturnType<typeof getOAuthErrorData>): string {
  return [data.error, data.errorDescription].filter(Boolean).join(": ") || "unknown";
}

function authErrorDiagData(error: unknown): Record<string, unknown> {
  if (error instanceof AuthError) {
    return {
      name: error.name,
      type: error.type,
      message: error.message.replace(/[\r\n]+/g, " ").slice(0, 500),
    };
  }
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message.replace(/[\r\n]+/g, " ").slice(0, 500),
    };
  }
  return { message: String(error).replace(/[\r\n]+/g, " ").slice(0, 500) };
}
