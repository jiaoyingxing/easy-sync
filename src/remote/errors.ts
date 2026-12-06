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

/** Which side of the byte budget was exceeded. "declared" is a standing fact
 *  (the metadata itself is already over the hard cap — the item can never be
 *  transferred, so it must stay a hard failure). "observed" means the response
 *  body came back larger than the declared size: the remote was rewritten
 *  between the metadata read and the body read (content race), which the
 *  download layer defers instead of failing the round.
 *  "declared-over-expected" (2026-10-16) is the same physical race caught one
 *  step earlier: the response header declares more than the size the metadata
 *  promised for this very item. It only applies where the budget came from that
 *  item's own metadata size; a budget that fell back to the class hard cap, the
 *  plugin control-plane budgets and the legacy baseline keep "declared". */
export type ResponseByteBudgetKind =
  | "declared"
  | "declared-over-expected"
  | "observed";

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
