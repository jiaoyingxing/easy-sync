/**
 * WebDAV 远端快照 manifest（v1）——provider 侧兼容面。
 *
 * 格式与计算（build／parse／serialize／digest／fingerprint 与类型）已迁到
 * 引擎侧中性家 `src/sync/webdav-remote-manifest.ts`（刀 7 7.5b）。本文件只
 * 保留 provider 专属的控制面路径、1 MiB 传输上限、provider 错误与历史导入面；
 * 引擎侧不 import `webdav-scope`，也不持有这两个常量。
 */
import { WEBDAV_CONTROL_DIRECTORY } from "./webdav-scope";
import {
  WEBDAV_REMOTE_SNAPSHOT_MAX_AGE_MS,
  buildWebDavRemoteManifest,
  parseWebDavRemoteManifest as parseEngineManifest,
  serializeWebDavRemoteManifest,
  webDavRemoteIndexDigest,
  webDavRemoteManifestScopeFingerprint,
  type WebDavRemoteManifestV1 as EngineWebDavRemoteManifestV1,
} from "../../sync/webdav-remote-manifest";

export {
  WEBDAV_REMOTE_SNAPSHOT_MAX_AGE_MS,
  buildWebDavRemoteManifest,
  serializeWebDavRemoteManifest,
  webDavRemoteIndexDigest,
  webDavRemoteManifestScopeFingerprint,
};
export type { WebDavRemoteManifestV1 } from "../../sync/webdav-remote-manifest";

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

/**
 * 历史签名：返回 1 MiB 上限内的解析结果；超限仍返回 null。上限值留在
 * provider 侧，通过参数交给引擎侧解析核心。
 */
export function parseWebDavRemoteManifest(
  content: string,
): EngineWebDavRemoteManifestV1 | null {
  return parseEngineManifest(content, MAX_WEBDAV_REMOTE_MANIFEST_BYTES);
}
