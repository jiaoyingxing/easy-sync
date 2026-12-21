/**
 * 删除记录簿（文件版本找回刀一之二）：本设备每执行一次「删除云端内容」记一条
 * 可恢复线索。
 *
 * OneDrive 官方没有「列回收站」API，恢复只能靠 driveItem id —— 这个 id 只在删除
 * 发生的那一刻在手里，之后没有任何入口能再拿到。所以本设备每成功删掉一个云端
 * 对象，就记 `{ 远端 id, 路径, 时刻, 文件/文件夹 }` 一条，供后续「找回」入口据
 * 此发起恢复。官方回收站只留 30 天，记录簿的保留窗口与它对齐。
 *
 * 落点＝设备本地记录族（`state/legacy/deletion-ledger.jsonl` 追加式行日志，
 * 不进 V2 信封、不进同步）：它天然是每台设备各自的记录、不属同步权威。
 * `data.json` 的旧键只作一次性迁移源。形状为逐行记录＋命令式 reduce，损坏
 * 降级不抛，代价＝没有状态提交的同事务保护——丢记录只会少一条可恢复线索，
 * 云端对象仍在回收站。
 *
 * 注释只写约束，不写叙事。
 */

const DELETION_LEDGER_KIND = "easy-sync-deletion-ledger";
const DELETION_LEDGER_SCHEMA_VERSION = 1;

/** 保留窗口：与 OneDrive 官方回收站一致（30 天）。 */
export const DELETION_LEDGER_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export interface DeletionLedgerEntryV1 {
  /** 远端 driveItem id：记录簿的身份，也是恢复时唯一可用的入口。 */
  remoteId: string;
  /** 删除发生时该对象的库内路径。 */
  path: string;
  /** 删除时刻（本机时间）。 */
  deletedAt: number;
  /** 文件／文件夹：文件夹级删除在回收站里是同一个 item。 */
  kind: "file" | "folder";
}

export interface DeletionLedgerV1 {
  schemaVersion: typeof DELETION_LEDGER_SCHEMA_VERSION;
  kind: typeof DELETION_LEDGER_KIND;
  entries: DeletionLedgerEntryV1[];
}

export function emptyDeletionLedgerV1(): DeletionLedgerV1 {
  return {
    schemaVersion: DELETION_LEDGER_SCHEMA_VERSION,
    kind: DELETION_LEDGER_KIND,
    entries: [],
  };
}

/**
 * Read the record family from plugin data. A missing container is the empty
 * family (fresh installs); anything that is not this exact container shape
 * degrades to `null` so a corrupt record can never fail the state load and the
 * store keeps an empty family. Individual malformed entries inside a valid
 * container are dropped.
 */
export function readDeletionLedgerV1(value: unknown): DeletionLedgerV1 | null {
  if (value === undefined) return emptyDeletionLedgerV1();
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const candidate = value as Partial<DeletionLedgerV1>;
  if (
    candidate.schemaVersion !== DELETION_LEDGER_SCHEMA_VERSION
    || candidate.kind !== DELETION_LEDGER_KIND
    || !Array.isArray(candidate.entries)
  ) {
    return null;
  }
  const entries: DeletionLedgerEntryV1[] = [];
  for (const raw of candidate.entries) {
    const entry = readDeletionLedgerEntryV1(raw);
    if (entry) entries.push(entry);
  }
  return {
    schemaVersion: DELETION_LEDGER_SCHEMA_VERSION,
    kind: DELETION_LEDGER_KIND,
    entries,
  };
}

function readDeletionLedgerEntryV1(
  value: unknown,
): DeletionLedgerEntryV1 | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as Partial<DeletionLedgerEntryV1>;
  if (
    typeof candidate.remoteId !== "string"
    || candidate.remoteId.length === 0
    || typeof candidate.path !== "string"
    || candidate.path.length === 0
    || typeof candidate.deletedAt !== "number"
    || !Number.isFinite(candidate.deletedAt)
    || (candidate.kind !== "file" && candidate.kind !== "folder")
  ) {
    return null;
  }
  return {
    remoteId: candidate.remoteId,
    path: candidate.path,
    deletedAt: candidate.deletedAt,
    kind: candidate.kind,
  };
}

/**
 * Imperative reduce: the remote id is the identity, so a replayed write of the
 * same deletion (a retried/recovered mutation on the same object) updates the
 * record instead of duplicating it.
 */
export function upsertDeletionLedgerEntryV1(
  current: DeletionLedgerV1 | null,
  entry: DeletionLedgerEntryV1,
): DeletionLedgerV1 {
  const base = current ?? emptyDeletionLedgerV1();
  const index = base.entries.findIndex(
    (candidate) => candidate.remoteId === entry.remoteId,
  );
  if (index < 0) {
    return { ...base, entries: [...base.entries, { ...entry }] };
  }
  if (sameDeletionLedgerEntryV1(base.entries[index], entry)) return base;
  const entries = base.entries.map((candidate) => ({ ...candidate }));
  entries[index] = { ...entry };
  return { ...base, entries };
}

/** 摘除窗口起点：早于它的记录已出官方回收站（或即将出）。 */
export function deletionLedgerCutoffV1(now: number): number {
  return now - DELETION_LEDGER_RETENTION_MS;
}

/**
 * Drop records that left the retention window (`deletedAt < cutoff`). Returns
 * the input family object unchanged when nothing expires, so callers can skip
 * the durable write.
 */
export function pruneDeletionLedgerV1(
  current: DeletionLedgerV1 | null,
  input: { now: number },
): DeletionLedgerV1 {
  const base = current ?? emptyDeletionLedgerV1();
  const cutoff = deletionLedgerCutoffV1(input.now);
  const entries = base.entries.filter((entry) => entry.deletedAt >= cutoff);
  if (entries.length === base.entries.length) return base;
  return { ...base, entries: entries.map((entry) => ({ ...entry })) };
}

/**
 * Append-only log helpers (2026-11-08).
 *
 * The durable ledger is one JSON object per line: a header line followed by
 * entry lines. Appending is O(new entries), so a 50k-file bulk delete no
 * longer rewrites a growing snapshot once per wave. Parsing is tolerant by
 * contract: a torn last line or any malformed line is skipped (a lost clue is
 * allowed; a read failure never corrupts the family), and the same remote id
 * appearing more than once keeps the newer `deletedAt`.
 */

export function deletionLedgerLogHeaderLineV1(): string {
  return JSON.stringify({
    schemaVersion: DELETION_LEDGER_SCHEMA_VERSION,
    kind: DELETION_LEDGER_KIND,
  });
}

export function deletionLedgerEntryLineV1(
  entry: DeletionLedgerEntryV1,
): string {
  return JSON.stringify({
    remoteId: entry.remoteId,
    path: entry.path,
    deletedAt: entry.deletedAt,
    kind: entry.kind,
  });
}

interface DeletionLedgerLogParseV1 {
  entries: DeletionLedgerEntryV1[];
  /** Non-empty physical lines seen, including headers and malformed lines. */
  lines: number;
  malformedLines: number;
}

export function parseDeletionLedgerLogV1(
  content: string,
): DeletionLedgerLogParseV1 {
  const byRemoteId = new Map<string, DeletionLedgerEntryV1>();
  let lines = 0;
  let malformedLines = 0;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    lines += 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      malformedLines += 1;
      continue;
    }
    if (isDeletionLedgerLogHeaderV1(parsed)) continue;
    const entry = readDeletionLedgerEntryV1(parsed);
    if (!entry) {
      malformedLines += 1;
      continue;
    }
    const existing = byRemoteId.get(entry.remoteId);
    if (!existing || entry.deletedAt >= existing.deletedAt) {
      byRemoteId.set(entry.remoteId, entry);
    }
  }
  return {
    entries: [...byRemoteId.values()],
    lines,
    malformedLines,
  };
}

/**
 * Read a compaction checkpoint (`.next`). Only a complete snapshot is
 * admissible: it must end with a newline, start with the header line and
 * contain no malformed line. A torn staging write, garbage or an older
 * format is ignored (`null`) so recovery never adopts a partial snapshot.
 */
export function parseDeletionLedgerNextSnapshotV1(
  content: string,
): DeletionLedgerEntryV1[] | null {
  if (content.length === 0 || !content.endsWith("\n")) return null;
  const byRemoteId = new Map<string, DeletionLedgerEntryV1>();
  let headerSeen = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return null;
    }
    if (isDeletionLedgerLogHeaderV1(parsed)) {
      if (headerSeen) return null;
      headerSeen = true;
      continue;
    }
    const entry = readDeletionLedgerEntryV1(parsed);
    if (!entry) return null;
    const existing = byRemoteId.get(entry.remoteId);
    if (!existing || entry.deletedAt >= existing.deletedAt) {
      byRemoteId.set(entry.remoteId, entry);
    }
  }
  return headerSeen ? [...byRemoteId.values()] : null;
}

/**
 * Union two entry lists by remote id, keeping the newer `deletedAt`. A stale
 * `.next` subset therefore cannot roll a newer main-log record back.
 */
export function mergeDeletionLedgerEntriesV1(
  primary: readonly DeletionLedgerEntryV1[],
  recovered: readonly DeletionLedgerEntryV1[],
): DeletionLedgerEntryV1[] {
  const byRemoteId = new Map(
    primary.map((entry) => [entry.remoteId, entry]),
  );
  for (const entry of recovered) {
    const existing = byRemoteId.get(entry.remoteId);
    if (existing && existing.deletedAt >= entry.deletedAt) continue;
    byRemoteId.set(entry.remoteId, entry);
  }
  return [...byRemoteId.values()];
}

interface DeletionLedgerLogLoadV1 {
  entries: DeletionLedgerEntryV1[];
  /** Physical line count of the main log (header included). */
  lines: number;
  malformedLines: number;
  needsNewline: boolean;
}

/**
 * Load the main log and union any complete `.next` compaction snapshot.
 * Recovery is additive: a torn or stale `.next` can never remove or roll
 * back a clue that the main log still holds.
 */
export function loadDeletionLedgerLogV1(
  raw: string | null,
  nextRaw: string | null,
): DeletionLedgerLogLoadV1 {
  const recovered = nextRaw === null
    ? null
    : parseDeletionLedgerNextSnapshotV1(nextRaw);
  if (raw === null) {
    return {
      entries: recovered ?? [],
      lines: 0,
      malformedLines: 0,
      needsNewline: false,
    };
  }
  const parsed = parseDeletionLedgerLogV1(raw);
  return {
    entries: recovered === null
      ? parsed.entries
      : mergeDeletionLedgerEntriesV1(parsed.entries, recovered),
    lines: parsed.lines,
    malformedLines: parsed.malformedLines,
    needsNewline: raw.length > 0 && !raw.endsWith("\n"),
  };
}

interface DeletionLedgerSidecarAdapterV1 {
  exists?: (path: string) => Promise<boolean>;
  read: (path: string) => Promise<string>;
}

interface DeletionLedgerSidecarReadV1 {
  status: "loaded" | "missing" | "unreadable";
  log: DeletionLedgerLogLoadV1 | null;
  error?: unknown;
}

/**
 * Read the deletion-ledger sidecar family once per state load. A readable
 * main log plus a complete `.next` are merged; a missing main log may still
 * recover from a complete `.next` (the fallback overwrite tore it). Only an
 * unreadable main log on an adapter that can prove existence is reported as
 * `unreadable` so the caller can block writes for the session.
 */
export async function readDeletionLedgerSidecarV1(
  adapter: DeletionLedgerSidecarAdapterV1,
  path: string,
): Promise<DeletionLedgerSidecarReadV1> {
  const exists = typeof adapter.exists === "function"
    ? adapter.exists.bind(adapter)
    : null;
  let raw: string | null = null;
  try {
    raw = exists && !await exists(path)
      ? null
      : await adapter.read(path);
  } catch (error) {
    if (exists) return { status: "unreadable", log: null, error };
    raw = null;
  }
  let nextRaw: string | null = null;
  try {
    const nextPath = `${path}.next`;
    if (!exists || await exists(nextPath)) {
      nextRaw = await adapter.read(nextPath);
    }
  } catch {
    // An unreadable or torn `.next` is only a staging checkpoint; the main
    // log stays authoritative and writes are not blocked by it.
  }
  if (raw === null && nextRaw === null) return { status: "missing", log: null };
  return { status: "loaded", log: loadDeletionLedgerLogV1(raw, nextRaw) };
}

export function serializeDeletionLedgerLogV1(
  family: DeletionLedgerV1,
): string {
  const lines = [deletionLedgerLogHeaderLineV1()];
  for (const entry of family.entries) {
    lines.push(deletionLedgerEntryLineV1(entry));
  }
  return `${lines.join("\n")}\n`;
}

function isDeletionLedgerLogHeaderV1(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as {
    schemaVersion?: unknown;
    kind?: unknown;
    remoteId?: unknown;
  };
  return candidate.schemaVersion === DELETION_LEDGER_SCHEMA_VERSION
    && candidate.kind === DELETION_LEDGER_KIND
    && candidate.remoteId === undefined;
}

function sameDeletionLedgerEntryV1(
  left: DeletionLedgerEntryV1,
  right: DeletionLedgerEntryV1,
): boolean {
  return left.remoteId === right.remoteId
    && left.path === right.path
    && left.deletedAt === right.deletedAt
    && left.kind === right.kind;
}

/** 记录族是否逐字段相同（用于跳过无变化的持久化写入）。 */
export function sameDeletionLedgerV1(
  left: DeletionLedgerV1,
  right: DeletionLedgerV1,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
