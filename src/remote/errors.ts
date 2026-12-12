/**
 * Provider-neutral remote error vocabulary.
 *
 * The only import is `describeError` from `obsidian-compat`, itself a leaf
 * over the host API: this module stays usable from the cold-start path and
 * from provider modules without pulling provider or engine code in.
 */
import { describeError } from "../obsidian-compat";

/** Provider-stable error detail; field names keep the historical Graph shape,
 *  the semantics are provider-neutral. */
export type RemoteProviderErrorDetail = {
  code: string;
  message: string;
  innerCode: string | null;
  requestId: string | null;
  date: string | null;
};

/** 12 values, byte-identical to the historical OneDriveErrorType values. */
export enum RemoteErrorType {
  Unauthorized = "Unauthorized",
  Forbidden = "Forbidden",
  NotFound = "NotFound",
  Conflict = "Conflict",
  RateLimited = "RateLimited",
  InsufficientStorage = "InsufficientStorage",
  ServerError = "ServerError",
  NetworkError = "NetworkError",
  AuthExpired = "AuthExpired",
  PreconditionFailed = "PreconditionFailed",
  RangeNotSatisfiable = "RangeNotSatisfiable",
  Unknown = "Unknown",
}

/** Neutral remote error base class; fields and constructor arguments mirror
 *  the historical OneDriveError one-for-one. */
export class RemoteError extends Error {
  public readonly type: RemoteErrorType;
  public readonly statusCode: number;
  public readonly retryAfterSeconds: number | null;
  /** Historical name kept: the neutral meaning is "provider-stable error code". */
  public readonly graphCode: string | null;
  public readonly graphError: RemoteProviderErrorDetail | null;
  public readonly requestTimeoutMs: number | null;

  constructor(
    type: RemoteErrorType,
    message: string,
    statusCode: number = 0,
    retryAfterSeconds: number | null = null,
    graphCode: string | null = null,
    graphError: RemoteProviderErrorDetail | null = null,
    requestTimeoutMs: number | null = null,
  ) {
    super(message);
    this.name = "RemoteError";
    this.type = type;
    this.statusCode = statusCode;
    this.retryAfterSeconds = retryAfterSeconds;
    this.graphCode = graphError?.code ?? graphCode;
    this.graphError = graphError;
    this.requestTimeoutMs = requestTimeoutMs;
  }

  get graphMessage(): string | null {
    return this.graphError?.message ?? null;
  }

  get graphInnerCode(): string | null {
    return this.graphError?.innerCode ?? null;
  }

  get graphRequestId(): string | null {
    return this.graphError?.requestId ?? null;
  }

  /** Neutral read alias; getters do not change the own-property shape. */
  get providerCode(): string | null {
    return this.graphCode;
  }

  get providerError(): RemoteProviderErrorDetail | null {
    return this.graphError;
  }
}

// Typed signals a provider client raises for the engine to classify by type,
// so the engine never imports a provider module to name them.

/** Historical-name compatibility subclass: keeps `name`, constructor
 *  arguments and `instanceof OneDriveError` identity for existing callers.
 *  It lives with the neutral error vocabulary so engine modules do not need to
 *  import the OneDrive provider types just to classify a budget failure. */
export class OneDriveError extends RemoteError {
  constructor(...args: ConstructorParameters<typeof RemoteError>) {
    super(...args);
    this.name = "OneDriveError";
  }
}

/** Which capacity limit a response violated. This is a *capacity* fact, never
 *  an identity fact (2026-12-12): "how many bytes arrived" describes the pipe,
 *  not the file, so it can never prove that the remote changed.
 *
 *  - "item": the per-item capacity bound (this file's declared size plus
 *    slack). Exceeding it means the bytes we are being handed are not provably
 *    the planned version's content — a transport defect (host re-encode, CDN
 *    over-size, stale edge) — so it is reported as a network-class failure and
 *    retried, and it never claims the cloud moved. The slack exists so that a
 *    byte-count/header artefact of a few KiB cannot block a legitimately sized
 *    file.
 *  - "standing": a limit no file may cross (the hard cap, plugin control-plane
 *    budgets, the legacy baseline). The item can never transfer, so it stays a
 *    hard failure. */
export type ResponseByteBudgetKind = "item" | "standing";

export class ResponseByteBudgetError extends OneDriveError {
  readonly kind: ResponseByteBudgetKind;

  constructor(
    label: string,
    maxBytes: number,
    observedBytes: number,
    kind: ResponseByteBudgetKind,
  ) {
    super(
      RemoteErrorType.Unknown,
      `${label} exceeds safe download size (${observedBytes} > ${maxBytes})`,
    );
    this.name = "ResponseByteBudgetError";
    this.kind = kind;
  }
}

export function isResponseByteBudgetError(error: unknown): error is ResponseByteBudgetError {
  return error instanceof ResponseByteBudgetError;
}

/** The bytes we hold are provably not the content of the remote version we
 *  planned against, while that version's identity never moved: a transport
 *  defect (host re-encode, truncated body, over-size response), not a content
 *  race. Network-class by contract, so a round whose only failure is this one
 *  retries instead of pausing automatic sync; the row names the file and the
 *  reason says what actually happened (2026-12-12, replaces the size-based
 *  "the cloud changed during download" claim for every non-identity cause). */
type DownloadTransportCause = "hash" | "size" | "version-stuck";

export class DownloadedContentMismatchError extends RemoteError {
  constructor(
    readonly path: string,
    readonly detail: DownloadTransportCause,
  ) {
    super(
      RemoteErrorType.NetworkError,
      `Downloaded content does not match the planned remote version (${detail}): ${path}`,
    );
    this.name = "DownloadedContentMismatchError";
  }
}

/** A client-side deadline elapsed while Obsidian's requestUrl promise may
 * still be running. This is not an HTTP response and must never be reported
 * as status 0 or used to authorize an in-call resend. */
export class SyntheticRequestTimeoutError extends Error {
  constructor(
    public readonly timeoutMs: number,
    public readonly source: "deadline" | "prior-request-in-flight" = "deadline",
  ) {
    super(source === "deadline"
      ? `Request timed out after ${timeoutMs}ms`
      : `Previous requestUrl is still running after its ${timeoutMs}ms local deadline`);
    this.name = "SyntheticRequestTimeoutError";
  }
}

export type SharedSyncProtocolObservationComponent =
  | "directory"
  | "v2"
  | "v3";

/** Preserve which part of one logical V2+V3 observation failed without
 * making the Graph client responsible for protocol-lineage decisions. */
export class SharedSyncProtocolObservationError extends Error {
  constructor(
    public readonly component: SharedSyncProtocolObservationComponent,
    public readonly observationCause: unknown,
  ) {
    super(
      `Shared sync protocol ${component} observation failed: ${
        describeError(observationCause)
      }`,
    );
    this.name = "SharedSyncProtocolObservationError";
  }
}

export type RemoteVaultScopeIdentityFailureReason =
  | "scope-incomplete"
  | "vault-folder-invalid"
  | "files-root-invalid"
  | "drive-invalid";

/** Stable client-side classification for committed Graph scope metadata that
 * was reachable but no longer represents the committed vault/files tree. */
export class RemoteVaultScopeIdentityError extends Error {
  constructor(
    readonly reason: RemoteVaultScopeIdentityFailureReason,
  ) {
    super(`Committed remote scope identity is invalid: ${reason}`);
    this.name = "RemoteVaultScopeIdentityError";
  }
}
