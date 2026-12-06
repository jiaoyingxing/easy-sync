/**
 * WebDAV 快速路径的设备本地令牌。
 *
 * 只保存“上一轮完整核对已经提交过什么”，不保存新的远端事实：
 * - manifest 的强 ETag/revision/digest 必须与 committed V2 remoteIndex 对得上；
 * - 控制面观察只在 manifest 未变时复用，且必须带内容（不是 binding 占位）；
 * - 任何字段不合法、过期或 scope 不符都由执行器回退完整扫描。
 *
 * 文件位于 `runtime/cache/`，纯可再生缓存：读失败/损坏等同于没有令牌。
 */

export interface CachedRemoteProtocolControlObject {
  readonly id: string;
  readonly eTag: string;
  readonly content: string;
}

interface CachedRemoteProtocolObservation {
  readonly v2: CachedRemoteProtocolControlObject | null;
  readonly v3: CachedRemoteProtocolControlObject | null;
}

export type RemoteSnapshotManifestReadResult =
  | { readonly status: "missing" }
  | { readonly status: "not-modified" }
  | {
      readonly status: "ok";
      readonly content: string;
      readonly eTag: string | null;
      readonly lastModified: string | null;
    };

export type RemoteSnapshotManifestWriteExpected =
  | { readonly kind: "create" }
  | { readonly kind: "update"; readonly eTag: string };

export interface CachedIdentityLedgerObservation {
  readonly state: string;
  readonly canUpdate: boolean;
  readonly entries: Record<string, string> | null;
  readonly eTag: string | null;
}

export interface WebDavRemoteSnapshotCacheV1 {
  readonly schemaVersion: 1;
  readonly scopeFingerprint: string;
  readonly manifestETag: string;
  readonly manifestRevision: number;
  readonly snapshotDigest: string;
  /** Folder path → direct-child hash from the published manifest; null for old tokens. */
  readonly folders: Record<string, string> | null;
  readonly remoteIndexCursorRevision: number;
  readonly lastFullScanAt: number;
  readonly validatedAt: number;
  readonly protocol: CachedRemoteProtocolObservation | null;
  readonly identity: CachedIdentityLedgerObservation | null;
}

export function parseWebDavRemoteSnapshotCache(
  content: string,
): WebDavRemoteSnapshotCacheV1 | null {
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  if (raw.schemaVersion !== 1) return null;
  if (typeof raw.scopeFingerprint !== "string" || raw.scopeFingerprint.length === 0) {
    return null;
  }
  if (typeof raw.manifestETag !== "string" || raw.manifestETag.length === 0) {
    return null;
  }
  if (!isFiniteNonNegativeInteger(raw.manifestRevision)) return null;
  if (typeof raw.snapshotDigest !== "string"
    || !/^[0-9a-f]{64}$/u.test(raw.snapshotDigest)) {
    return null;
  }
  if (!isFiniteNonNegativeInteger(raw.remoteIndexCursorRevision)) return null;
  if (!isFiniteNonNegativeNumber(raw.lastFullScanAt)) return null;
  if (!isFiniteNonNegativeNumber(raw.validatedAt)) return null;
  const folders = parseFolderHashes(raw.folders);
  if (folders === undefined) return null;
  const protocol = raw.protocol === null || raw.protocol === undefined
    ? null
    : parseProtocolObservation(raw.protocol);
  if (protocol === undefined) return null;
  const identity = raw.identity === null || raw.identity === undefined
    ? null
    : parseIdentityObservation(raw.identity);
  if (identity === undefined) return null;
  return {
    schemaVersion: 1,
    scopeFingerprint: raw.scopeFingerprint,
    manifestETag: raw.manifestETag,
    manifestRevision: raw.manifestRevision,
    snapshotDigest: raw.snapshotDigest,
    folders,
    remoteIndexCursorRevision: raw.remoteIndexCursorRevision,
    lastFullScanAt: raw.lastFullScanAt,
    validatedAt: raw.validatedAt,
    protocol,
    identity,
  };
}

export function serializeWebDavRemoteSnapshotCache(
  cache: WebDavRemoteSnapshotCacheV1,
): string {
  return JSON.stringify(cache);
}

function parseProtocolObservation(
  value: unknown,
): CachedRemoteProtocolObservation | null | undefined {
  if (!isRecord(value)) return undefined;
  const v2 = parseProtocolObject(value.v2);
  const v3 = parseProtocolObject(value.v3);
  if (v2 === undefined || v3 === undefined) return undefined;
  return { v2, v3 };
}

/** Missing `folders` is a valid old token; a malformed record invalidates it. */
function parseFolderHashes(
  value: unknown,
): Record<string, string> | null | undefined {
  if (value === null || value === undefined) return null;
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

function parseIdentityObservation(
  value: unknown,
): CachedIdentityLedgerObservation | null | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.state !== "string"
    || typeof value.canUpdate !== "boolean"
    || (value.eTag !== null && typeof value.eTag !== "string")) {
    return undefined;
  }
  let entries: Record<string, string> | null = null;
  if (value.entries !== null && value.entries !== undefined) {
    if (!isRecord(value.entries)) return undefined;
    const validated: Record<string, string> = {};
    for (const [key, entry] of Object.entries(value.entries)) {
      if (typeof entry !== "string") return undefined;
      validated[key] = entry;
    }
    entries = validated;
  }
  return {
    state: value.state,
    canUpdate: value.canUpdate,
    entries,
    eTag: value.eTag,
  };
}

function parseProtocolObject(
  value: unknown,
): CachedRemoteProtocolControlObject | null | undefined {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) return undefined;
  if (typeof value.id !== "string"
    || typeof value.eTag !== "string"
    || typeof value.content !== "string") {
    return undefined;
  }
  return { id: value.id, eTag: value.eTag, content: value.content };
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

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
