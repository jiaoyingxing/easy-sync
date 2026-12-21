/**
 * OneDrive-backed LAN signaling transport (S2b2, experimental).
 *
 * This module is the only bridge between the provider-neutral S2b1 signaling
 * contract and the Graph client. It accepts exactly the two registered C0
 * paths (`.easy-sync/lan-pairing-v1.json` and `.easy-sync/lan-signal/**`),
 * maps create-only/CAS to Graph preconditions, and keeps all signaling traffic
 * out of file-transfer metrics. Every other `.easy-sync` path is rejected
 * before a request is made.
 */

import {
  LAN_PAIRING_PATH,
  LAN_SIGNAL_ROOT,
  LanSignalPreconditionError,
  type LanSignalTransport,
  type LanSignalWriteOptions,
} from "../sync/lan-signaling";
import { LAN_PRESENCE_REQUEST_PATH } from "../sync/lan-presence";
import type { OneDriveClient } from "./client";
import { OneDriveError, OneDriveErrorType } from "./types";

/** Upper bound for one signaling control file (pairing or one session record). */
export const MAX_LAN_SIGNAL_CONTROL_BYTES = 256 * 1024;

/** Exact non-session control records this transport may touch (C0 members). */
const EXACT_CONTROL_PATHS = new Set<string>([
  LAN_PAIRING_PATH,
  LAN_PRESENCE_REQUEST_PATH,
]);
const SIGNAL_FILES = new Set([
  "offer.json",
  "answer.json",
  "host-candidates.json",
  "joiner-candidates.json",
  "closed.json",
]);
const SESSION_ID = /^[a-f0-9]{32}$/;
const CONTROL_PREFIX = ".easy-sync/";

/** One observed top-level signaling transport operation. */
export interface LanSignalTransportOperation {
  method: "read" | "write" | "delete" | "list";
  /** Exact control path (never contains a room secret). */
  path: string;
  outcome: "ok" | "missing" | "precondition" | "error";
  latencyMs: number;
  statusCode?: number;
}

/** Optional dev/diagnostic sink; it must not log record contents. */
export interface LanSignalTransportObserver {
  onOperation?(event: LanSignalTransportOperation): void;
}

/**
 * Build the real `.easy-sync` transport for one vault.
 *
 * `client` must be authenticated and initialized for `vaultName`; a missing
 * parent collection is created lazily by `writeText`.
 */
export function createOneDriveLanSignalTransport(
  client: OneDriveClient,
  vaultName: string,
  observer?: LanSignalTransportObserver,
): LanSignalTransport {
  // One manager reuses this transport across handshakes and sessions, so the
  // cache is keyed by exact parent directory path: a top-level write has no
  // parent and must not mark nested directories as already created.
  const ensuredFolders = new Set<string>();
  return {
    readText: (path) => {
      assertLanSignalObjectPath(path);
      return observe(
        observer,
        "read",
        path,
        async () => {
          const object = await client.readPluginControlText(
            vaultName,
            toControlRelativePath(path),
            MAX_LAN_SIGNAL_CONTROL_BYTES,
            "LAN signal",
          );
          return object === null
            ? null
            : { path, eTag: object.eTag, text: object.text };
        },
        (result) => result === null ? "missing" : "ok",
      );
    },

    writeText: (path, text, options) => {
      assertLanSignalObjectPath(path);
      assertWriteOptions(options);
      return observe(
        observer,
        "write",
        path,
        async () => {
          const confirmedName = await confirmedVaultName(client, vaultName);
          const relativePath = toControlRelativePath(path);
          await ensureParentFolder(client, confirmedName, relativePath, ensuredFolders);
          const written = await client.writePluginControlText(
            confirmedName,
            relativePath,
            text,
            options,
          );
          return { path, eTag: written.eTag };
        },
      );
    },

    delete: (path, options) => {
      assertLanSignalObjectPath(path);
      return observe(
        observer,
        "delete",
        path,
        async () => client.deletePluginControlItem(
          await confirmedVaultName(client, vaultName),
          toControlRelativePath(path),
          options?.ifMatch,
        ),
        (deleted) => deleted ? "ok" : "missing",
      );
    },

    listPaths: (prefix) => {
      if (prefix !== `${LAN_SIGNAL_ROOT}/`) {
        throw new Error("LAN signal listing is limited to the signaling root");
      }
      return observe(
        observer,
        "list",
        prefix,
        async () => {
          const children = await client.listPluginControlChildren(
            vaultName,
            "lan-signal",
          );
          return children
            .filter((child) => typeof child.name === "string" && child.name.length > 0)
            .map((child) => `${LAN_SIGNAL_ROOT}/${child.name}`);
        },
      );
    },
  };
}

/** A LAN control access may only address the cloud directory bound to this
 *  client and still carrying the name that binding last proved. Missing scope
 *  or a live rename blocks the access instead of falling back to the local
 *  vault name, which would lazily create a stray vault directory. */
async function confirmedVaultName(
  client: OneDriveClient,
  vaultName: string,
): Promise<string> {
  const confirmed = await client.getConfirmedStorageVaultName(vaultName);
  if (confirmed === null) {
    throw new Error("LAN signaling paused: the bound cloud vault name is not confirmed");
  }
  return confirmed;
}

function assertLanSignalObjectPath(path: string): void {
  if (EXACT_CONTROL_PATHS.has(path)) return;
  const prefix = `${LAN_SIGNAL_ROOT}/`;
  if (!path.startsWith(prefix)) {
    throw new Error("LAN signal path is outside the registered control paths");
  }
  if (path === `${prefix}active.json`) return;
  const segments = path.slice(prefix.length).split("/");
  if (
    segments.length !== 2
    || !SESSION_ID.test(segments[0])
    || !SIGNAL_FILES.has(segments[1])
  ) {
    throw new Error("LAN signal path is outside the registered control paths");
  }
}

function assertWriteOptions(options?: LanSignalWriteOptions): void {
  if (options?.createOnly === true && options.ifMatch !== undefined) {
    throw new Error("LAN signal write cannot be both create-only and If-Match");
  }
}

function toControlRelativePath(path: string): string {
  if (!path.startsWith(CONTROL_PREFIX)) {
    throw new Error("LAN signal path is outside .easy-sync");
  }
  return path.slice(CONTROL_PREFIX.length);
}

/**
 * Ensure every directory on the parent chain of one signaling record exists.
 *
 * Every write used to PUT-create its whole parent chain, and on an established
 * session each PUT answered 409 "already exists" — pure latency on the
 * handshake's critical path. The cache therefore records each directory that
 * has been created (a cached ancestor covers its descendants), not a single
 * "some chain was ensured" boolean: a top-level pairing write creates no
 * parent, so the later `lan-presence` and `lan-signal/<session>` directories
 * must still be created exactly once each. A new session directory gets its
 * own folder even when the shared `lan-signal` root already exists.
 */
async function ensureParentFolder(
  client: OneDriveClient,
  vaultName: string,
  relativePath: string,
  ensured: Set<string>,
): Promise<void> {
  const segments = relativePath.split("/");
  segments.pop();
  if (segments.length === 0) return;
  await client.ensurePluginControlFolder(vaultName, segments.join("/"), ensured);
}

async function observe<T>(
  observer: LanSignalTransportObserver | undefined,
  method: LanSignalTransportOperation["method"],
  path: string,
  run: () => Promise<T>,
  outcomeOf?: (result: T) => LanSignalTransportOperation["outcome"],
): Promise<T> {
  const startedAt = Date.now();
  try {
    const result = await run();
    observer?.onOperation?.({
      method,
      path,
      outcome: outcomeOf?.(result) ?? "ok",
      latencyMs: Date.now() - startedAt,
    });
    return result;
  } catch (error) {
    const precondition = isPreconditionFailure(error);
    observer?.onOperation?.({
      method,
      path,
      outcome: precondition ? "precondition" : "error",
      latencyMs: Date.now() - startedAt,
      statusCode: error instanceof OneDriveError ? error.statusCode : undefined,
    });
    if (precondition) throw new LanSignalPreconditionError();
    throw error;
  }
}

function isPreconditionFailure(error: unknown): boolean {
  return error instanceof OneDriveError
    && (
      error.type === OneDriveErrorType.Conflict
      || error.type === OneDriveErrorType.PreconditionFailed
    );
}
