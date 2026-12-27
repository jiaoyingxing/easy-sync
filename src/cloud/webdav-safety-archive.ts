/**
 * WebDAV 轻量档（DECISIONS 2026-12-26.04）危险动作前的本机留底。
 *
 * 标准 WebDAV 没有云端回收站与版本历史；覆盖／删除／可能覆盖前先把远端旧
 * 内容下载到既有本机留档根 `<pluginDir>/archive/<戳>/<库内路径>`，这样「找回
 * 历史版本」入口无需新增界面也能看到它（`recovery-index` 的 `local-archive`
 * 来源）。留档夹不进扫描、不进同步。
 *
 * 约束：
 * - 本机路径已有同字节内容时跳过（不重复留底）；读取/对比失败按需要留底处理。
 * - 留档根与其他来源（冲突保留云端）共用，保留窗口由既有 30 天摘除负责；
 *   本模块额外用根下 sidecar 索引只约束 WebDAV 留底的总量上限（按时间从旧到新
 *   清理），不碰其他来源的留档。
 * - 危险动作前留底失败必须让调用方中止该动作：任何写入/超限错误原样抛出。
 * - 串行化写入与上限清理，避免并发上传波互相覆盖索引。
 */
import { sha256Hex } from "../crypto";
import {
  parseLocalArchiveStampV1,
  writeLocalArchiveBytesV1,
} from "../sync/local-archive";

/** WebDAV 留底总量上限（字节）；超限从最旧一条开始清理。 */
export const WEBDAV_REMOTE_STASH_MAX_BYTES = 256 * 1024 * 1024;
/** 与既有本机留档统一的 30 天保留窗口。 */
const WEBDAV_REMOTE_STASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const STASH_INDEX_FILE_NAME = ".webdav-safety-stash.json";

export interface WebDavRemoteStashRequest {
  /** 库内相对路径（留档按它落位）。 */
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly eTag: string | null;
  readonly reason: "overwrite" | "delete" | "move-target";
}

export type WebDavRemoteSafetyStash = (
  input: WebDavRemoteStashRequest,
) => Promise<void>;

/** 留底写入只需要这些宿主适配器动作；`DataAdapter` 结构兼容。 */
interface WebDavSafetyArchiveAdapter {
  exists(path: string): Promise<boolean>;
  readBinary(path: string): Promise<ArrayBuffer>;
  writeBinary(path: string, content: ArrayBuffer): Promise<void>;
  remove(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  mkdir(path: string): Promise<void>;
}

interface StashIndexEntry {
  readonly archivePath: string;
  readonly size: number;
  readonly archivedAt: number;
}

interface StashIndex {
  readonly version: 1;
  readonly entries: readonly StashIndexEntry[];
}

function stashIndexPath(pluginDir: string): string {
  return `${pluginDir}/archive/${STASH_INDEX_FILE_NAME}`;
}

/** 索引只记账本模块写入的归档目录；损坏或越界条目一律忽略，不能据此删库内文件。 */
function isOwnedArchiveEntryPath(pluginDir: string, archivePath: string): boolean {
  const root = `${pluginDir}/archive/`;
  if (!archivePath.startsWith(root)) return false;
  const segments = archivePath.slice(root.length).split("/");
  if (segments.length < 2) return false;
  if (parseLocalArchiveStampV1(segments[0]) === null) return false;
  return segments.every((segment) =>
    segment.length > 0
    && segment !== "."
    && segment !== ".."
    && !segment.includes("\\"));
}

async function readIndex(
  adapter: WebDavSafetyArchiveAdapter,
  pluginDir: string,
): Promise<StashIndexEntry[]> {
  const path = stashIndexPath(pluginDir);
  try {
    if (!await adapter.exists(path)) return [];
    const parsed: unknown = JSON.parse(
      new TextDecoder("utf-8").decode(new Uint8Array(await adapter.readBinary(path))),
    );
    if (
      typeof parsed !== "object"
      || parsed === null
      || (parsed as { version?: unknown }).version !== 1
      || !Array.isArray((parsed as { entries?: unknown }).entries)
    ) return [];
    const entries: StashIndexEntry[] = [];
    for (const raw of (parsed as { entries: unknown[] }).entries) {
      if (typeof raw !== "object" || raw === null) continue;
      const entry = raw as Record<string, unknown>;
      if (
        typeof entry.archivePath !== "string"
        || entry.archivePath.length === 0
        || typeof entry.size !== "number"
        || !Number.isFinite(entry.size)
        || entry.size < 0
        || typeof entry.archivedAt !== "number"
        || !Number.isFinite(entry.archivedAt)
        || !isOwnedArchiveEntryPath(pluginDir, entry.archivePath)
      ) continue;
      entries.push({
        archivePath: entry.archivePath,
        size: entry.size,
        archivedAt: entry.archivedAt,
      });
    }
    return entries;
  } catch {
    return [];
  }
}

async function writeIndex(
  adapter: WebDavSafetyArchiveAdapter,
  pluginDir: string,
  entries: readonly StashIndexEntry[],
): Promise<void> {
  const path = stashIndexPath(pluginDir);
  await ensureParentDirs(adapter, path);
  const body: StashIndex = { version: 1, entries };
  const encoded = new TextEncoder().encode(JSON.stringify(body));
  const bytes = encoded.buffer.slice(
    encoded.byteOffset,
    encoded.byteOffset + encoded.byteLength,
  );
  const staging = `${path}.tmp`;
  try {
    await adapter.writeBinary(staging, bytes);
    await adapter.rename(staging, path);
  } catch {
    // 索引只是总量上限的记账；写不进去不能把已经保全的留底变成失败。
    try {
      if (await adapter.exists(staging)) await adapter.remove(staging);
    } catch {
      // 清理失败同样不影响留底本身。
    }
  }
}

async function removeQuietly(
  adapter: WebDavSafetyArchiveAdapter,
  path: string,
): Promise<void> {
  try {
    if (await adapter.exists(path)) await adapter.remove(path);
  } catch {
    // 上限清理失败下次再试；不能影响当前留底与危险动作判定（已先写下新留底）。
  }
}

async function ensureParentDirs(
  adapter: WebDavSafetyArchiveAdapter,
  filePath: string,
): Promise<void> {
  const dir = filePath.substring(0, filePath.lastIndexOf("/"));
  if (!dir) return;
  const segments = dir.split("/");
  for (let index = 1; index <= segments.length; index++) {
    try {
      await adapter.mkdir(segments.slice(0, index).join("/"));
    } catch {
      // 目录可能已存在。
    }
  }
}

async function sameAsLocal(
  adapter: WebDavSafetyArchiveAdapter,
  path: string,
  bytes: Uint8Array,
): Promise<boolean> {
  try {
    const local = new Uint8Array(await adapter.readBinary(path));
    if (local.byteLength !== bytes.byteLength) return false;
    for (let index = 0; index < local.byteLength; index++) {
      if (local[index] !== bytes[index]) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 构造生产留底回调：本机已有同内容跳过，否则写入既有本机留档并执行总量上限。
 * 写入/超限错误向上抛，调用方必须放弃本次危险动作。
 */
export function createWebDavRemoteSafetyStash(input: {
  readonly adapter: WebDavSafetyArchiveAdapter;
  readonly pluginDir: string;
  readonly tmpDir: string;
  readonly now?: () => number;
  readonly maxBytes?: number;
}): WebDavRemoteSafetyStash {
  const { adapter, pluginDir, tmpDir } = input;
  const now = input.now ?? (() => Date.now());
  const maxBytes = input.maxBytes ?? WEBDAV_REMOTE_STASH_MAX_BYTES;
  let queue: Promise<void> = Promise.resolve();

  const run = async (request: WebDavRemoteStashRequest): Promise<void> => {
    if (request.path.length === 0) {
      throw new Error(`WebDAV remote safety stash requires a path: ${request.path}`);
    }
    if (request.bytes.byteLength > maxBytes) {
      throw new Error(
        `WebDAV remote safety stash would exceed the ${maxBytes}-byte budget: ${request.path}`,
      );
    }
    if (await sameAsLocal(adapter, request.path, request.bytes)) return;
    const bytes = request.bytes.slice();
    const buffer = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    );
    const hash = await sha256Hex(buffer);
    const archivedAt = now();
    const written = await writeLocalArchiveBytesV1({
      adapter,
      path: request.path,
      pluginDir,
      tmpDir,
      bytes: buffer,
      expected: { size: buffer.byteLength, hash },
      archivedAt,
      isCurrent: () => true,
    });
    if (written === null) {
      throw new Error(`WebDAV remote safety stash was not written: ${request.path}`);
    }
    const retentionCutoff = archivedAt - WEBDAV_REMOTE_STASH_RETENTION_MS;
    const existing = await readIndex(adapter, pluginDir);
    const byPath = new Map<string, StashIndexEntry>();
    for (const entry of existing) {
      if (entry.archivedAt < retentionCutoff) {
        await removeQuietly(adapter, entry.archivePath);
        continue;
      }
      if (!await adapter.exists(entry.archivePath).catch(() => false)) continue;
      byPath.set(entry.archivePath, entry);
    }
    byPath.set(written.archivePath, {
      archivePath: written.archivePath,
      size: buffer.byteLength,
      archivedAt,
    });
    const entries = [...byPath.values()];
    let total = entries.reduce((sum, entry) => sum + entry.size, 0);
    const oldestFirst = [...entries].sort((left, right) =>
      left.archivedAt - right.archivedAt
      || left.archivePath.localeCompare(right.archivePath));
    for (const entry of oldestFirst) {
      if (total <= maxBytes) break;
      if (entry.archivePath === written.archivePath) continue;
      await removeQuietly(adapter, entry.archivePath);
      byPath.delete(entry.archivePath);
      total -= entry.size;
    }
    await writeIndex(adapter, pluginDir, [...byPath.values()]);
  };

  return (request) => {
    const next = queue.then(() => run(request));
    queue = next.catch(() => undefined);
    return next;
  };
}
