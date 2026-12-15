/**
 * 「仅云端」记录族：本机故意不保留字节的文件清单。
 *
 * A file the user released to free space is absent locally on purpose. The
 * sync planner reads local absence as a deletion unless something tells it
 * otherwise, so this record family is the only thing standing between a
 * released file and a remote delete. Two consequences shape every rule here:
 *
 * 1. **Strict read.** One malformed entry makes the whole family unreadable.
 *    The `local-only-copies` family drops bad entries and carries on; doing
 *    that here would silently drop one release record and let the next round
 *    delete that file from the cloud. Unreadable is a safe state, partially
 *    read is not.
 * 2. **Lost records block, never authorise.** `everEnabled` records that this
 *    device has used the feature at all, so an empty family after real use is
 *    detectable. The consumer treats that as "do not delete anything this
 *    round" rather than "nothing is released".
 *
 * Shape follows the StateManager key family (`schemaVersion` + `kind` + array,
 * imperative reduce). The scope lives once per family, not per entry: every
 * entry in one file was released against the same cloud, and a per-entry copy
 * could diverge from the file that owns it.
 */

import { sameSyncScope, SyncActionType, type SyncScope } from "./types";

const CLOUD_ONLY_RECORDS_KIND = "cloud-only-records";
const CLOUD_ONLY_RECORDS_SCHEMA_VERSION = 1;

/** Ceiling for one device's release records. Reaching it refuses new releases
 *  with a visible error instead of evicting old records: a silently dropped
 *  record is exactly the data-loss shape this family exists to prevent. */
export const CLOUD_ONLY_MAX_ENTRIES = 20_000;

export interface CloudOnlyEntryV1 {
  version: 1;
  /**
   * Stable cloud identity. OneDrive keeps `driveItem.id` across renames; on a
   * path-identity provider this mirrors the path.
   */
  remoteId: string;
  /** Current display path. Follows the cloud identity, not the old spelling. */
  path: string;
  /** Cloud facts as last observed; used to detect loss and to render the row. */
  size: number;
  eTag: string;
  cTag?: string;
  sha256Hash?: string;
  /** When this record was created (the release or the first observation). */
  recordedAt: number;
  /** When the cloud facts above were last confirmed. */
  lastRemoteSeenAt: number;
  /**
   * 释放前本机文件的修改时间（那一刻的 `TFile.stat.mtime`）。
   *
   * 文件列表在「修改时间」排序下用 `stat.mtime` 排位：虚拟行没有本地文件，
   * 若直接拿云端 mtime 顶上，释放那一刻这一行会从「本机时间的位置」跳到
   * 「上传/远端修改时间的位置」，取回时再跳一次（2026-12-02 用户现场）。
   * 记下来后虚拟行沿用释放前的位置；取回时只要云端仍是同一份内容，就把
   * 同一个时间写回文件。旧记录没有这个字段，缺省即回到云端时间。
   */
  localMtime?: number;
  /**
   * 释放前本机文件的创建时间（`TFile.stat.ctime`），只用于「创建时间」排序
   * 下让虚拟行停在原位。取回时宿主会按「建立文件的现在」重新盖创建时间，
   * 所以创建时间排序下取回仍会移动——这是宿主 API 的边界，不假装能还原。
   */
  localCtime?: number;
  /**
   * How the file entered the family: released by the user here, or observed as
   * already missing locally. Diagnostics only; both behave identically.
   */
  source: "evicted" | "never-downloaded";
  /**
   * Set when the cloud identity can no longer be resolved (path-identity
   * provider whose path vanished). The record is kept and shown, never
   * auto-hydrated and never treated as a deletion.
   */
  unresolved?: boolean;
}

export interface CloudOnlyRecordsV1 {
  schemaVersion: typeof CLOUD_ONLY_RECORDS_SCHEMA_VERSION;
  kind: typeof CLOUD_ONLY_RECORDS_KIND;
  /** The cloud these releases were made against. A mismatch is never adopted. */
  scope: SyncScope;
  /**
   * 这一族的写入代次（`DECISIONS` 2026-12-03.04）。
   *
   * 四份副本（正式／`.next`／`.previous`／`data.json` 镜像）各带同一编号，
   * 读取取**所有可读副本里编号最大的那一版**，不按文件名顺序取胜；旧编号
   * 永远不许覆盖新编号。只有这样，单份损坏才不等于丢记录，「读到旧一代」
   * 才是一个可判定的信号。缺省 0 是 2026-12-03 之前写入的旧载体。
   */
  revision: number;
  /**
   * Set the first time the feature is used and never cleared, so an empty
   * family on a device that has used the feature is detectable as lost data
   * rather than as "nothing released".
   */
  everEnabled: boolean;
  entries: CloudOnlyEntryV1[];
}

export function emptyCloudOnlyRecordsV1(scope: SyncScope): CloudOnlyRecordsV1 {
  return {
    schemaVersion: CLOUD_ONLY_RECORDS_SCHEMA_VERSION,
    kind: CLOUD_ONLY_RECORDS_KIND,
    scope: { ...scope },
    revision: 0,
    everEnabled: false,
    entries: [],
  };
}

/**
 * Read the family from plugin data or a sidecar payload.
 *
 * - `undefined` / `null` → `null`, which the caller reads as "this carrier has
 *   nothing" and moves to the next carrier in its read order.
 * - Structurally wrong container, wrong version, duplicate path, or **any**
 *   malformed entry → `null` (unreadable).
 * - Otherwise the family, with entries sorted by path for a stable diff.
 *
 * Scope is read but not validated here: the family is stored with the cloud it
 * was recorded against, and the caller compares that against the live scope
 * with {@link cloudOnlyRecordsMatchScope}. Keeping the two apart lets a carrier
 * be parsed before the active envelope is known.
 */
export function readCloudOnlyRecordsV1(
  value: unknown,
): CloudOnlyRecordsV1 | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Partial<CloudOnlyRecordsV1>;
  if (
    candidate.schemaVersion !== CLOUD_ONLY_RECORDS_SCHEMA_VERSION
    || candidate.kind !== CLOUD_ONLY_RECORDS_KIND
    || typeof candidate.everEnabled !== "boolean"
    || !Array.isArray(candidate.entries)
    || !isRecordScope(candidate.scope)
  ) {
    return null;
  }
  const entries: CloudOnlyEntryV1[] = [];
  const seenPaths = new Set<string>();
  for (const raw of candidate.entries) {
    const entry = readCloudOnlyEntryV1(raw);
    if (!entry) return null;
    if (seenPaths.has(entry.path)) return null;
    seenPaths.add(entry.path);
    entries.push(entry);
  }
  entries.sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  return {
    schemaVersion: CLOUD_ONLY_RECORDS_SCHEMA_VERSION,
    kind: CLOUD_ONLY_RECORDS_KIND,
    scope: { ...candidate.scope },
    revision: readCloudOnlyRevision(candidate.revision),
    everEnabled: candidate.everEnabled,
    entries,
  };
}

/**
 * 读取代次。缺省 0：2026-12-03 之前写入的载体没有这个字段，它们本来就该被
 * 任何带编号的新载体盖过（`DECISIONS` 2026-12-03.04）。负数与非整数不猜，
 * 按 0 处理——代次只用来比较先后，一个坏值不该让整族变成不可读。
 */
function readCloudOnlyRevision(value: unknown): number {
  return typeof value === "number"
    && Number.isSafeInteger(value)
    && value > 0
    ? value
    : 0;
}

function isRecordScope(value: unknown): value is SyncScope {
  if (!value || typeof value !== "object") return false;
  const scope = value as Partial<SyncScope>;
  return typeof scope.accountId === "string" && scope.accountId.length > 0
    && typeof scope.driveId === "string" && scope.driveId.length > 0
    && typeof scope.vaultFolderId === "string" && scope.vaultFolderId.length > 0
    && typeof scope.filesRootId === "string" && scope.filesRootId.length > 0
    && (scope.providerKind === undefined
      || typeof scope.providerKind === "string")
    && (scope.endpointId === undefined || typeof scope.endpointId === "string")
    && (scope.containerId === undefined || typeof scope.containerId === "string")
    && (scope.rootPath === undefined || typeof scope.rootPath === "string")
    && (scope.credentialBindingId === undefined
      || typeof scope.credentialBindingId === "string");
}

function readCloudOnlyEntryV1(value: unknown): CloudOnlyEntryV1 | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const candidate = value as Partial<CloudOnlyEntryV1>;
  if (
    candidate.version !== 1
    || typeof candidate.remoteId !== "string"
    || candidate.remoteId.length === 0
    || typeof candidate.path !== "string"
    || !isCloudOnlyEligiblePath(candidate.path)
    || typeof candidate.size !== "number"
    || !Number.isFinite(candidate.size)
    || candidate.size < 0
    || typeof candidate.eTag !== "string"
    || typeof candidate.recordedAt !== "number"
    || !Number.isFinite(candidate.recordedAt)
    || typeof candidate.lastRemoteSeenAt !== "number"
    || !Number.isFinite(candidate.lastRemoteSeenAt)
    || (candidate.source !== "evicted" && candidate.source !== "never-downloaded")
    || (candidate.cTag !== undefined && typeof candidate.cTag !== "string")
    || (
      candidate.sha256Hash !== undefined
      && typeof candidate.sha256Hash !== "string"
    )
    || (candidate.unresolved !== undefined && typeof candidate.unresolved !== "boolean")
    || (
      candidate.localMtime !== undefined
      && (
        typeof candidate.localMtime !== "number"
        || !Number.isFinite(candidate.localMtime)
        || candidate.localMtime <= 0
      )
    )
    || (
      candidate.localCtime !== undefined
      && (
        typeof candidate.localCtime !== "number"
        || !Number.isFinite(candidate.localCtime)
        || candidate.localCtime <= 0
      )
    )
  ) {
    return null;
  }
  return {
    version: 1,
    remoteId: candidate.remoteId,
    path: candidate.path,
    size: candidate.size,
    eTag: candidate.eTag,
    ...(candidate.cTag !== undefined ? { cTag: candidate.cTag } : {}),
    ...(candidate.sha256Hash !== undefined
      ? { sha256Hash: candidate.sha256Hash }
      : {}),
    ...(candidate.localMtime !== undefined
      ? { localMtime: candidate.localMtime }
      : {}),
    ...(candidate.localCtime !== undefined
      ? { localCtime: candidate.localCtime }
      : {}),
    recordedAt: candidate.recordedAt,
    lastRemoteSeenAt: candidate.lastRemoteSeenAt,
    source: candidate.source,
    ...(candidate.unresolved !== undefined
      ? { unresolved: candidate.unresolved }
      : {}),
  };
}

/**
 * 记录与云端条目是否还是同一份内容。
 *
 * 改名/移动只换路径与 eTag，内容令牌（cTag / sha256）不变；释放期间别的设备
 * 真的改过文件时这三者至少有一个会变。判断顺序：强哈希优先，其次内容令牌，
 * 最后才用 eTag（拿不到更细的事实时不冒充「没变」之外的结论——返回 false 只会
 * 让取回按云端时间落盘，是安全的默认）。
 */
export function cloudOnlyContentMatches(
  record: Pick<CloudOnlyEntryV1, "size" | "eTag" | "cTag" | "sha256Hash">,
  remote: { size: number; eTag: string; cTag?: string; sha256Hash?: string },
): boolean {
  if (record.size !== remote.size) return false;
  // 空字符串＝提供方没给这个事实（与协调层 `|| undefined` 的口径一致），
  // 不能当成「内容令牌变了」的证据。
  const recordSha = record.sha256Hash || undefined;
  const remoteSha = remote.sha256Hash || undefined;
  if (recordSha !== undefined && remoteSha !== undefined) {
    return recordSha === remoteSha;
  }
  const recordC = record.cTag || undefined;
  const remoteC = remote.cTag || undefined;
  if (recordC !== undefined && remoteC !== undefined) {
    return recordC === remoteC;
  }
  return record.eTag === remote.eTag;
}

/**
 * True when a same-path replacement object provably carries the released bytes.
 *
 * This is deliberately narrower than {@link cloudOnlyContentMatches}: across a
 * changed cloud identity, eTag is not content evidence (a different file can
 * carry the same eTag), so only a shared strong hash or a shared content tag
 * counts. A record without either piece of evidence is "not proven" and must
 * keep the 2026-12-03.04 retirement behaviour instead of hiding a new file.
 */
export function cloudOnlyReplacementContentProvablyMatchesV1(
  record: Pick<CloudOnlyEntryV1, "size" | "cTag" | "sha256Hash">,
  remote: { size: number; cTag?: string; sha256Hash?: string },
): boolean {
  if (record.size !== remote.size) return false;
  const recordSha = record.sha256Hash || undefined;
  const remoteSha = remote.sha256Hash || undefined;
  if (recordSha !== undefined && remoteSha !== undefined) {
    return recordSha === remoteSha;
  }
  const recordC = record.cTag || undefined;
  const remoteC = remote.cTag || undefined;
  return recordC !== undefined && remoteC !== undefined && recordC === remoteC;
}

/**
 * A path may carry a release record only when it is ordinary vault content.
 *
 * Rejected outright: empty / absolute / backslash-separated paths, `.` or `..`
 * segments, and any path with a dot-prefixed segment. That one rule already
 * covers every location that must never be released — the host config
 * directory (`.obsidian`), EasySync's own storage inside it, the vault trash
 * (`.trash`) — so there is no separate allow-list to keep in sync with them.
 */
export function isCloudOnlyEligiblePath(path: string): boolean {
  if (typeof path !== "string" || path.length === 0) return false;
  if (path.startsWith("/") || path.endsWith("/")) return false;
  if (path.includes("\\")) return false;
  for (const segment of path.split("/")) {
    if (segment.length === 0) return false;
    if (segment === "." || segment === "..") return false;
    if (segment.startsWith(".")) return false;
  }
  return true;
}

/** Parent path of a vault path ("" for top level). */
export function cloudOnlyParentPath(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

/**
 * Advance the generation for one content change (`DECISIONS` 2026-12-03.04).
 *
 * Every mutation of the family goes through this: the new content always claims
 * a revision strictly higher than both the current in-memory generation and
 * whatever the caller already put on the candidate. Repairs (re-publishing a
 * carrier from another carrier of the same generation) never call it — they
 * keep the revision they read.
 */
export function bumpCloudOnlyRevisionV1(
  current: CloudOnlyRecordsV1 | null,
  next: CloudOnlyRecordsV1,
): CloudOnlyRecordsV1 {
  const base = Math.max(current?.revision ?? 0, next.revision);
  return { ...next, revision: base + 1 };
}

/** True when `candidate` is a newer generation than `known`. */
export function isNewerCloudOnlyRecordsV1(
  candidate: Pick<CloudOnlyRecordsV1, "revision">,
  known: Pick<CloudOnlyRecordsV1, "revision"> | null,
): boolean {
  return candidate.revision > (known?.revision ?? 0);
}

/**
 * Add or replace one release record.
 *
 * identity is the remote id for a stable-identity provider, so a cloud-side
 * rename updates the record in place instead of leaving a stale path behind.
 * The path is the fallback key when no record carries that id yet. Returns
 * `null` when the family is full or the path is not eligible — callers must
 * surface that instead of dropping the release.
 */
export function upsertCloudOnlyEntryV1(
  current: CloudOnlyRecordsV1,
  entry: CloudOnlyEntryV1,
): CloudOnlyRecordsV1 | null {
  if (!isCloudOnlyEligiblePath(entry.path)) return null;
  const entries = current.entries.filter((candidate) =>
    candidate.remoteId !== entry.remoteId && candidate.path !== entry.path);
  const existing = current.entries.find((candidate) =>
    candidate.remoteId === entry.remoteId || candidate.path === entry.path);
  if (!existing && entries.length >= CLOUD_ONLY_MAX_ENTRIES) return null;
  entries.push({ ...entry });
  entries.sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  return { ...current, everEnabled: true, entries };
}

/**
 * Add or replace a whole batch in one family object.
 *
 * A folder release must not write the family once per file: every write stages
 * and re-reads the entire family, so N sequential upserts cost O(N²) bytes and
 * N generations. This applies the same identity rule as the single-entry
 * upsert (remote id first, path as fallback) and returns `null` — refusing the
 * **whole** batch — when any path is ineligible or the family would exceed its
 * ceiling. A partial batch would record only some of the files the caller is
 * about to delete, which is the unexplained-absence shape this family exists
 * to prevent.
 */
export function upsertCloudOnlyEntriesV1(
  current: CloudOnlyRecordsV1,
  incoming: readonly CloudOnlyEntryV1[],
): CloudOnlyRecordsV1 | null {
  if (incoming.length === 0) return current;
  const byRemoteId = new Map<string, CloudOnlyEntryV1>();
  const byPath = new Map<string, CloudOnlyEntryV1>();
  for (const entry of current.entries) {
    byRemoteId.set(entry.remoteId, entry);
    byPath.set(entry.path, entry);
  }
  for (const raw of incoming) {
    if (!isCloudOnlyEligiblePath(raw.path)) return null;
    const collisions = new Set<CloudOnlyEntryV1>();
    const existing = byRemoteId.get(raw.remoteId) ?? byPath.get(raw.path);
    if (existing) collisions.add(existing);
    const bySamePath = byPath.get(raw.path);
    if (bySamePath) collisions.add(bySamePath);
    // Match the single-entry upsert: an identity match and a path match can be
    // two different peers. Drop every peer before inserting, or the family
    // would carry two records at the same path and the strict reader would
    // reject the whole family on the next load.
    for (const collision of collisions) {
      byRemoteId.delete(collision.remoteId);
      byPath.delete(collision.path);
    }
    if (byRemoteId.size >= CLOUD_ONLY_MAX_ENTRIES) return null;
    const entry = { ...raw };
    byRemoteId.set(entry.remoteId, entry);
    byPath.set(entry.path, entry);
  }
  const entries = [...byRemoteId.values()].sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  return { ...current, everEnabled: true, entries };
}

/** Drop the records for these paths. Empty input returns the same object. */
export function removeCloudOnlyEntriesV1(
  current: CloudOnlyRecordsV1,
  paths: readonly string[],
): CloudOnlyRecordsV1 {
  if (paths.length === 0) return current;
  const drop = new Set(paths);
  const entries = current.entries.filter((entry) => !drop.has(entry.path));
  if (entries.length === current.entries.length) return current;
  return { ...current, entries };
}

/** Drop the records bound to these cloud identities. */
export function removeCloudOnlyEntriesByRemoteIdV1(
  current: CloudOnlyRecordsV1,
  remoteIds: readonly string[],
): CloudOnlyRecordsV1 {
  if (remoteIds.length === 0) return current;
  const drop = new Set(remoteIds);
  const entries = current.entries.filter((entry) => !drop.has(entry.remoteId));
  if (entries.length === current.entries.length) return current;
  return { ...current, entries };
}

/** Lookup helper: the record bound to a path, if any. */
export function findCloudOnlyEntryByPathV1(
  current: CloudOnlyRecordsV1,
  path: string,
): CloudOnlyEntryV1 | undefined {
  return current.entries.find((entry) => entry.path === path);
}

/** Lookup helper: the record bound to a cloud identity, if any. */
export function findCloudOnlyEntryByRemoteIdV1(
  current: CloudOnlyRecordsV1,
  remoteId: string,
): CloudOnlyEntryV1 | undefined {
  return current.entries.find((entry) => entry.remoteId === remoteId);
}

/** True when the family was recorded against the live cloud and book. */
export function cloudOnlyRecordsMatchScope(
  family: CloudOnlyRecordsV1,
  scope: SyncScope,
): boolean {
  return sameSyncScope(family.scope, scope);
}

/**
 * True when the two families are the same content. Used to keep an unchanged
 * commit from writing plugin data again on every round.
 */
export function sameCloudOnlyRecordsV1(
  left: CloudOnlyRecordsV1,
  right: CloudOnlyRecordsV1,
): boolean {
  return left === right
    || (
      left.everEnabled === right.everEnabled
      && left.revision === right.revision
      && sameSyncScope(left.scope, right.scope)
      && left.entries.length === right.entries.length
      && left.entries.every((entry, index) => {
        const other = right.entries[index];
        return other !== undefined
          && entry.remoteId === other.remoteId
          && entry.path === other.path
          && entry.size === other.size
          && entry.eTag === other.eTag
          && entry.cTag === other.cTag
          && entry.sha256Hash === other.sha256Hash
          && entry.localMtime === other.localMtime
          && entry.localCtime === other.localCtime
          && entry.recordedAt === other.recordedAt
          && entry.lastRemoteSeenAt === other.lastRemoteSeenAt
          && entry.source === other.source
          && entry.unresolved === other.unresolved;
      })
    );
}

/** Device-level release-record rows. Two shapes share the same empty-path
 *  slot: the family belongs to another cloud, or out-of-scope absences block
 *  rebuilding it. Keeping the shape here keeps the executor's row builder a
 *  one-call seam instead of another branch in a 40k-line file. */
const CLOUD_ONLY_DEVICE_ROW_PATH = "";

type CloudOnlyDeviceRowCode =
  | "cloud-only-records-unreadable"
  | "cloud-only-records-blocked-by-scope";

interface CloudOnlyDeviceRow {
  path: string;
  actionType: SyncActionType.RetryLater;
  issueCode: CloudOnlyDeviceRowCode;
  reason: string;
  updatedAt: number;
}

export function isCloudOnlyDeviceRowCode(code: string | undefined): boolean {
  return code === "cloud-only-records-unreadable"
    || code === "cloud-only-records-blocked-by-scope";
}

export function cloudOnlyDeviceRowTitleKey(code: string | undefined): string {
  return code === "cloud-only-records-blocked-by-scope"
    ? "syncView.cloudOnly.recoveryBlockedTitle"
    : "syncView.cloudOnly.recordScopeMismatchTitle";
}

export function buildCloudOnlyDeviceRow(input: {
  corrupt: boolean;
  blockedByScope: boolean;
  scopeMismatch: boolean;
  translate: (key: string) => string;
  now: number;
}): CloudOnlyDeviceRow | null {
  if (!input.corrupt) return null;
  if (input.blockedByScope) {
    return {
      path: CLOUD_ONLY_DEVICE_ROW_PATH,
      actionType: SyncActionType.RetryLater,
      issueCode: "cloud-only-records-blocked-by-scope",
      reason: input.translate("reason.cloudOnly.recoveryBlockedByScope"),
      updatedAt: input.now,
    };
  }
  if (!input.scopeMismatch) return null;
  return {
    path: CLOUD_ONLY_DEVICE_ROW_PATH,
    actionType: SyncActionType.RetryLater,
    issueCode: "cloud-only-records-unreadable",
    reason: input.translate("reason.cloudOnly.recordsOtherCloud"),
    updatedAt: input.now,
  };
}
