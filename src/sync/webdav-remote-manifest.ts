/**
 * WebDAV 远端快照 manifest（v1）格式与计算（刀 7 7.5b 迁入引擎侧）。
 *
 * 这是 `.easy-sync/` 控制面里的一个只读令牌，不是用户内容：
 * - 每次 EasySync 完成一次完整核对或有远端 mutation 的轮次后，按当时的
 *   committed V2 `remoteIndex` 重新生成；
 * - 下一轮只要 manifest 的强 ETag/内容未变，就可以复用上一轮已提交的远端
 *   快照，跳过 BFS；第三方客户端直接改远端不会更新它，由 5 分钟完整核对兜底；
 * - manifest 只证明“EasySync 写入路径报告的远端事实”，不是删除推断依据；
 *   任何写路径仍走 staged-MOVE / If-Match / ETag 回读。
 *
 * 控制面路径与 1 MiB 传输上限留在 provider 侧：本模块不 import
 * `webdav-scope`，也不持有控制目录名；`parseWebDavRemoteManifest` 的上限由
 * 调用方按参数传入。
 */
import { sha256Hex } from "../crypto";
import {
  projectRemoteIndexV2,
  type RemoteIndexV2,
  type RemoteNodeV2,
} from "./remote-index-v2";
import type { SyncScope } from "./types";

/** 用户拍板的第三方改动最大发现窗口：5 分钟一次完整核对。 */
export const WEBDAV_REMOTE_SNAPSHOT_MAX_AGE_MS = 5 * 60 * 1000;

/** 控制面对象在生成 manifest 时的强 ETag；缺失/弱 ETag 时对应项为 null。 */
interface WebDavRemoteManifestControl {
  readonly protocolV2: string | null;
  readonly protocolV3: string | null;
  readonly identity: string | null;
  readonly cloudBootstrap: string | null;
  readonly scope: string | null;
}

export interface WebDavRemoteManifestV1 {
  readonly schemaVersion: 1;
  readonly kind: "easy-sync-remote-manifest";
  readonly scopeFingerprint: string;
  readonly revision: number;
  readonly generatedAt: number;
  readonly itemCount: number;
  readonly folderCount: number;
  readonly snapshotDigest: string;
  /**
   * Folder path (`""` = root) → SHA-256 of its direct children's
   * identity/name/kind/size/version facts. `null` when the committed index
   * cannot be projected; an old manifest without this field parses to null.
   * Only used to narrow a changed round to the affected folders; any merge
   * that does not reproduce `snapshotDigest` falls back to a full scan.
   */
  readonly folders: Record<string, string> | null;
  readonly control: WebDavRemoteManifestControl;
}

interface BuildWebDavRemoteManifestInput {
  /** 只需要上一版 revision；已有完整 manifest 可直接传入。 */
  readonly previous: { readonly revision: number } | null;
  readonly scope: SyncScope;
  readonly index: RemoteIndexV2;
  readonly control: WebDavRemoteManifestControl;
  readonly now?: number;
}

/**
 * 完整 scope 指纹。除 V2 四元组外必须包含 provider 身份/根路径/凭据绑定，
 * 否则同一 V2 账号下的不同 WebDAV endpoint/root 会串用缓存。
 */
export async function webDavRemoteManifestScopeFingerprint(
  scope: SyncScope,
): Promise<string> {
  const canonical = [
    scope.accountId,
    scope.driveId,
    scope.vaultFolderId,
    scope.filesRootId,
    scope.providerKind ?? "onedrive",
    scope.endpointId ?? "",
    scope.containerId ?? "",
    scope.rootPath ?? "",
    scope.credentialBindingId ?? "",
  ].join("\u0000");
  return await sha256Hex(textBuffer(canonical));
}

/**
 * committed `RemoteIndexV2` 的规范化摘要。
 *
 * 只使用身份/父级/名称/类型/大小/版本令牌；路径投影与展示字段不参与，
 * 避免同一事实因排序或额外字段产生不同 digest。
 */
export async function webDavRemoteIndexDigest(
  index: RemoteIndexV2,
): Promise<string> {
  const nodes = Object.values(index.itemsById)
    .map((node) => [
      node.id,
      node.parentId,
      node.name,
      node.kind,
      node.size ?? 0,
      node.eTag ?? "",
      node.cTag ?? "",
    ])
    .sort((left, right) => String(left[0]).localeCompare(String(right[0])));
  return await sha256Hex(textBuffer(JSON.stringify(nodes)));
}

/** 生成下一版 manifest；revision 在上一版基础上单调递增。 */
export async function buildWebDavRemoteManifest(
  input: BuildWebDavRemoteManifestInput,
): Promise<WebDavRemoteManifestV1> {
  const nodes = Object.values(input.index.itemsById);
  return {
    schemaVersion: 1,
    kind: "easy-sync-remote-manifest",
    scopeFingerprint: await webDavRemoteManifestScopeFingerprint(input.scope),
    revision: (input.previous?.revision ?? 0) + 1,
    generatedAt: input.now ?? Date.now(),
    itemCount: nodes.filter((node) => node.kind === "file").length,
    folderCount: nodes.filter((node) => node.kind === "folder").length,
    snapshotDigest: await webDavRemoteIndexDigest(input.index),
    folders: await webDavRemoteFolderHashes(input.index),
    control: { ...input.control },
  };
}

/**
 * Per-folder direct-child hashes.
 *
 * The hash covers each direct child's identity/name/kind/size/version facts,
 * sorted by identity; a content change deep inside a folder changes that
 * folder's hash (its parent does not change). The root path is `""`.
 * Returns null when the committed index cannot be projected, so old or
 * inconsistent indexes simply do not get an incremental hint.
 */
async function webDavRemoteFolderHashes(
  index: RemoteIndexV2,
): Promise<Record<string, string> | null> {
  let pathById: ReadonlyMap<string, string>;
  try {
    pathById = projectRemoteIndexV2(index);
  } catch {
    return null;
  }
  const childrenByParent = new Map<string, RemoteNodeV2[]>();
  for (const node of Object.values(index.itemsById)) {
    const children = childrenByParent.get(node.parentId) ?? [];
    children.push(node);
    childrenByParent.set(node.parentId, children);
  }
  const folderPaths = new Map<string, string>();
  folderPaths.set(index.filesRootId, "");
  for (const node of Object.values(index.itemsById)) {
    if (node.kind !== "folder") continue;
    const path = pathById.get(node.id);
    if (path === undefined) return null;
    folderPaths.set(node.id, path);
  }
  const entries: Array<[string, string]> = [];
  for (const [id, path] of folderPaths) {
    const children = (childrenByParent.get(id) ?? [])
      .map((child) => [
        child.id,
        child.name,
        child.kind,
        child.size ?? 0,
        child.eTag ?? "",
        child.cTag ?? "",
      ])
      .sort((left, right) => String(left[0]).localeCompare(String(right[0])));
    entries.push([path, await sha256Hex(textBuffer(JSON.stringify(children)))]);
  }
  entries.sort(([left], [right]) => left.localeCompare(right));
  return Object.fromEntries(entries);
}

/**
 * 解析远端 manifest；任何字段缺失、类型不符、超限或摘要格式不对都返回
 * null。调用方必须把 null 当作“没有可用令牌”，回退完整扫描，不能当作
 * “远端为空/未变”。
 *
 * `maxBytes` 由调用方传入：provider 侧传 1 MiB 传输上限；引擎读取路径的
 * provider 已在返回内容前拒绝超限，因此可省略。
 */
export function parseWebDavRemoteManifest(
  content: string,
  maxBytes?: number,
): WebDavRemoteManifestV1 | null {
  if (maxBytes !== undefined) {
    const bytes = new TextEncoder().encode(content);
    if (bytes.byteLength > maxBytes) return null;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  if (raw.schemaVersion !== 1 || raw.kind !== "easy-sync-remote-manifest") {
    return null;
  }
  if (typeof raw.scopeFingerprint !== "string" || raw.scopeFingerprint.length === 0) {
    return null;
  }
  if (!isFiniteNonNegativeInteger(raw.revision)) return null;
  if (!isFiniteNonNegativeInteger(raw.generatedAt)) return null;
  if (!isFiniteNonNegativeInteger(raw.itemCount)) return null;
  if (!isFiniteNonNegativeInteger(raw.folderCount)) return null;
  if (typeof raw.snapshotDigest !== "string" || !/^[0-9a-f]{64}$/u.test(raw.snapshotDigest)) {
    return null;
  }
  if (!isRecord(raw.control)) return null;
  const protocolV2 = optionalString(raw.control.protocolV2);
  const protocolV3 = optionalString(raw.control.protocolV3);
  const identity = optionalString(raw.control.identity);
  const cloudBootstrap = optionalString(raw.control.cloudBootstrap);
  const scope = optionalString(raw.control.scope);
  if (protocolV2 === undefined
    || protocolV3 === undefined
    || identity === undefined
    || cloudBootstrap === undefined
    || scope === undefined) {
    return null;
  }
  const folders = optionalFolderHashes(raw.folders);
  if (folders === undefined) return null;
  return {
    schemaVersion: 1,
    kind: "easy-sync-remote-manifest",
    scopeFingerprint: raw.scopeFingerprint,
    revision: raw.revision,
    generatedAt: raw.generatedAt,
    itemCount: raw.itemCount,
    folderCount: raw.folderCount,
    snapshotDigest: raw.snapshotDigest,
    folders,
    control: { protocolV2, protocolV3, identity, cloudBootstrap, scope },
  };
}

export function serializeWebDavRemoteManifest(
  manifest: WebDavRemoteManifestV1,
): string {
  return JSON.stringify(manifest);
}

function textBuffer(value: string): ArrayBuffer {
  return new TextEncoder().encode(value).buffer;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number"
    && Number.isFinite(value)
    && Number.isInteger(value)
    && value >= 0;
}

function optionalString(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === "string" ? value : undefined;
}

/** `folders` is optional for compatibility with the first manifest version. */
function optionalFolderHashes(
  value: unknown,
): Record<string, string> | null | undefined {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [path, hash] of Object.entries(value)) {
    if (typeof hash !== "string" || !/^[0-9a-f]{64}$/u.test(hash)) {
      return undefined;
    }
    out[path] = hash;
  }
  return out;
}
