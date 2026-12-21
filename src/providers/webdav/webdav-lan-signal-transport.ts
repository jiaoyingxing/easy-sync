/**
 * WebDAV LAN 信令传输（2026-11-29）。
 *
 * `lan-signaling.ts` 的 `LanSignalTransport` 是 provider-neutral 的；本文件把
 * 它落到 WebDAV 的 `.easy-sync/` 控制面：
 * - 读取精确路径（PROPFIND + GET），写入用 createOnly／eTag CAS；
 * - 父集合按需建立（`.easy-sync`、`.easy-sync/lan-signal`）；
 * - 412/409/目标已存在折成 `LanSignalPreconditionError`，由上层按「信号竞争」
 *   处理，不降级成无条件覆盖写；
 * - 条件更新不可用的服务器（`conditionalUpdate=false`）写信号失败关闭，LAN
 *   回退云端，不伪造 CAS。
 *
 * 路径只允许 `.easy-sync/` 控制面；信令文件不进同步、不进根预检。
 */
import {
  LanSignalPreconditionError,
  type LanSignalDeleteOptions,
  type LanSignalTextObject,
  type LanSignalTransport,
  type LanSignalWriteOptions,
} from "../../sync/lan-signaling";
import {
  WebDavClient,
  WebDavPreconditionFailedError,
  WebDavTargetExistsError,
  WebDavUnsafeCreateError,
  WebDavUnsafeUpdateError,
  type WebDavResourceStat,
} from "./webdav-client";
import { RemoteError, RemoteErrorType } from "../../remote/errors";

const SIGNAL_CONTROL_PREFIX = ".easy-sync/";

function assertSignalPath(path: string): void {
  if (!path.startsWith(SIGNAL_CONTROL_PREFIX)) {
    throw new Error(`LAN signal path is outside the control plane: ${path}`);
  }
}

function assuranceTag(stat: WebDavResourceStat): string {
  if (stat.eTag === null || stat.weakETag) {
    throw new Error(`LAN signal object has no strong eTag: ${stat.relativePath}`);
  }
  return stat.eTag;
}

function isPreconditionError(error: unknown): boolean {
  return error instanceof WebDavPreconditionFailedError
    || error instanceof WebDavTargetExistsError
    || error instanceof WebDavUnsafeCreateError
    || error instanceof WebDavUnsafeUpdateError
    || (error instanceof RemoteError
      && (error.statusCode === 409
        || error.statusCode === 412
        || error.type === RemoteErrorType.PreconditionFailed));
}

function isNotFoundError(error: unknown): boolean {
  return error instanceof RemoteError
    && (error.statusCode === 404 || error.type === RemoteErrorType.NotFound);
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder("utf-8").decode(bytes);
}

/**
 * Build the provider transport bound to one initialized WebDAV client.
 * The transport performs no discovery: exact paths come from the signaling
 * layer, and `listPaths` is used only for bounded TTL cleanup.
 */
export function createWebDavLanSignalTransport(
  client: WebDavClient,
): LanSignalTransport {
  const ensureParent = async (path: string): Promise<void> => {
    const slash = path.lastIndexOf("/");
    if (slash <= 0) return;
    // MKCOL only creates the last level; the first signal write in a fresh
    // vault must create `.easy-sync` before `.easy-sync/lan-signal`.
    let current = "";
    for (const segment of path.slice(0, slash).split("/")) {
      if (segment.length === 0) continue;
      current = current.length === 0 ? segment : `${current}/${segment}`;
      await client.ensureCollection(current);
    }
  };

  return {
    async readText(path: string): Promise<LanSignalTextObject | null> {
      assertSignalPath(path);
      const stat = await client.stat(path);
      if (!stat) return null;
      if (stat.kind !== "file") {
        throw new Error(`LAN signal object is not a file: ${path}`);
      }
      const eTag = assuranceTag(stat);
      const { bytes } = await client.readFile(path, { stat });
      return { path, eTag, text: decode(bytes) };
    },

    async writeText(
      path: string,
      text: string,
      options: LanSignalWriteOptions = {},
    ): Promise<{ path: string; eTag: string }> {
      assertSignalPath(path);
      if (options.createOnly !== true && typeof options.ifMatch !== "string") {
        // A signal write without a precondition would let two devices
        // overwrite each other's offer/answer; the signaling layer must
        // always pass createOnly or ifMatch.
        throw new Error("LAN signal write requires createOnly or ifMatch");
      }
      await ensureParent(path);
      const bytes = new TextEncoder().encode(text);
      try {
        const result = options.createOnly === true
          ? await client.createFile(path, bytes, {
            contentType: "application/json; charset=utf-8",
          })
          : await client.updateFile(path, bytes, options.ifMatch as string, {
            contentType: "application/json; charset=utf-8",
          });
        return { path, eTag: assuranceTag(result.stat) };
      } catch (error) {
        if (isPreconditionError(error)) throw new LanSignalPreconditionError();
        throw error;
      }
    },

    async delete(
      path: string,
      options: LanSignalDeleteOptions = {},
    ): Promise<boolean> {
      assertSignalPath(path);
      // The generic delete call may omit ifMatch (TTL cleanup). The client
      // refuses an unconditional DELETE when the server supports conditional
      // delete, so read the current strong eTag and use it as the CAS guard.
      let stat: WebDavResourceStat | null;
      try {
        stat = await client.stat(path);
      } catch (error) {
        if (isNotFoundError(error)) return false;
        throw error;
      }
      if (!stat) return false;
      if (stat.kind !== "file") return false;
      const ifMatch = typeof options.ifMatch === "string"
        ? options.ifMatch
        : assuranceTag(stat);
      try {
        await client.deleteFile(path, { confirmed: true, ifMatch });
        return true;
      } catch (error) {
        if (isNotFoundError(error)) return false;
        if (isPreconditionError(error)) throw new LanSignalPreconditionError();
        throw error;
      }
    },

    async listPaths(prefix: string): Promise<string[]> {
      assertSignalPath(prefix);
      try {
        const listing = await client.list(prefix);
        if (!listing.complete) {
          throw new Error(`LAN signal listing is incomplete: ${prefix}`);
        }
        // Cleanup derives session ids from the immediate `<sessionId>`
        // collection paths and then deletes their nested files by exact path;
        // filtering to files here would hide every session directory.
        return listing.map((entry) => entry.relativePath);
      } catch (error) {
        if (isNotFoundError(error)) return [];
        throw error;
      }
    },
  };
}
