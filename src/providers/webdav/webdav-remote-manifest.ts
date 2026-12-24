/**
 * WebDAV 远端快照 manifest（v1）——provider 专属的控制面路径、传输上限与错误。
 *
 * 格式与计算（build／parse／serialize／digest／fingerprint 与类型）在引擎侧
 * `src/sync/webdav-remote-manifest.ts`；需要它们请直接从那里导入，本文件不再
 * 转手。这里只保留 provider 真正使用的路径常量、1 MiB 上限与错误类：引擎侧
 * 不 import `webdav-scope`，也不持有这两个常量。
 */
import { WEBDAV_CONTROL_DIRECTORY } from "./webdav-scope";

/** 远端 manifest 的控制面路径（不要放根级，否则会进入用户内容）。 */
export const WEBDAV_REMOTE_MANIFEST_PATH =
  `${WEBDAV_CONTROL_DIRECTORY}/remote-manifest-v1.json`;

/** 与共享协议控制对象同档的 1 MiB 上限；超过时整轮回退完整扫描。 */
export const MAX_WEBDAV_REMOTE_MANIFEST_BYTES = 1024 * 1024;

export class WebDavRemoteManifestTooLargeError extends Error {
  constructor(readonly bytes: number) {
    super(`WebDAV remote manifest is ${bytes} bytes, above the ${MAX_WEBDAV_REMOTE_MANIFEST_BYTES}-byte limit`);
    this.name = "WebDavRemoteManifestTooLargeError";
  }
}

export class WebDavRemoteManifestEtagError extends Error {
  constructor(readonly detail: "missing" | "weak") {
    super(`WebDAV remote manifest has ${detail === "missing" ? "no" : "a weak"} ETag; refusing to use it as a freshness token`);
    this.name = "WebDavRemoteManifestEtagError";
  }
}
