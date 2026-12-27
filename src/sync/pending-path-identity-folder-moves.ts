import { isRecord, normalizeVaultPathKey } from "../obsidian-compat";
import type { PathIdentityFolderMoveMemberV1, SyncScope } from "./types";

export type { PathIdentityFolderMoveMemberV1 } from "./types";

/**
 * Device-local continuation for a path-identity folder rename that is executed
 * file by file.
 *
 * The plan decomposes the rename into target folder creates plus one remote
 * file move per descendant. The first accepted plan freezes the complete
 * member snapshot (`[]` for an empty folder), and each later round may move
 * only a bounded batch of those members. The target collections exist after
 * the first round, but the folder anchors still point at the source until
 * every file has moved. This record keeps the source→target meaning across
 * rounds so the next plan hides the folder-layer interpretations of that
 * half-moved state, withholds valid members waiting for a later batch from
 * ordinary file planning, and lets the executor finish the anchor rebind once
 * the source subtree is empty.
 *
 * A large remaining batch records `notBefore` (epoch ms) so the next round can
 * wait out the server's conservative batch window instead of colliding with a
 * rate limit. Absent or expired means the next batch may run immediately.
 *
 * It never authorizes a mutation alone: the executor re-reads the committed
 * envelope and only rebinds while the source folder anchor still exists, no
 * file identity remains below it, and the target collection exists.
 */
const PENDING_PATH_IDENTITY_FOLDER_MOVES_SCHEMA_VERSION = 1;
const PENDING_PATH_IDENTITY_FOLDER_MOVES_KIND = "pending-path-identity-folder-moves";
/** Bound so a long-lived vault cannot grow plugin data without limit. */
const PENDING_PATH_IDENTITY_FOLDER_MOVES_MAX = 50;

export interface PendingPathIdentityFolderMoveV1 {
  version: 1;
  scope: SyncScope;
  /** Folder path this device renamed away from. */
  sourcePath: string;
  /** Local folder path the rename established. */
  targetPath: string;
  observedAt: number;
  /**
   * Complete initial members frozen by the first accepted plan. `[]` is a
   * real snapshot that freezes an empty folder; absent means a record written
   * before snapshots existed. Present members only bound folder identity
   * moves and the per-round move batch — ordinary file sync for later changes
   * stays free.
   */
  members?: readonly PathIdentityFolderMoveMemberV1[];
  /**
   * Earliest epoch ms for the next batch. Absent means ready now; once
   * `now >= notBefore` the root has served one window. Invalid values drop the
   * record instead of silently removing a pending wait.
   */
  notBefore?: number;
}

export interface PendingPathIdentityFolderMovesV1 {
  schemaVersion: 1;
  kind: "pending-path-identity-folder-moves";
  entries: PendingPathIdentityFolderMoveV1[];
}

export function createEmptyPendingPathIdentityFolderMoves(): PendingPathIdentityFolderMovesV1 {
  return {
    schemaVersion: PENDING_PATH_IDENTITY_FOLDER_MOVES_SCHEMA_VERSION,
    kind: PENDING_PATH_IDENTITY_FOLDER_MOVES_KIND,
    entries: [],
  };
}

/** Parse persisted plugin data; null means "unreadable, use the empty memory". */
export function readPendingPathIdentityFolderMoves(
  value: unknown,
): PendingPathIdentityFolderMovesV1 | null {
  if (!isRecord(value)
    || value.schemaVersion !== PENDING_PATH_IDENTITY_FOLDER_MOVES_SCHEMA_VERSION
    || value.kind !== PENDING_PATH_IDENTITY_FOLDER_MOVES_KIND
    || !Array.isArray(value.entries)) {
    return null;
  }
  return normalizePendingPathIdentityFolderMoves(
    value.entries
      .map(readEntry)
      .filter((entry): entry is PendingPathIdentityFolderMoveV1 => entry !== null),
  );
}

/** Deduplicate by scope + source path, keep the newest record, sort, and cap. */
export function normalizePendingPathIdentityFolderMoves(
  entries: readonly PendingPathIdentityFolderMoveV1[],
): PendingPathIdentityFolderMovesV1 {
  const byKey = new Map<string, PendingPathIdentityFolderMoveV1>();
  for (const entry of entries) {
    if (
      !isVaultFolderPath(entry.sourcePath)
      || !isVaultFolderPath(entry.targetPath)
      || entry.sourcePath === entry.targetPath
      || !isSyncScope(entry.scope)
    ) continue;
    const members = normalizePathIdentityFolderMoveMembers(
      entry.members,
      entry.sourcePath,
      entry.targetPath,
    );
    const notBefore = normalizePathIdentityFolderMoveNotBefore(entry.notBefore);
    if (members === null || notBefore === null) continue;
    const observedAt = Number.isFinite(entry.observedAt) && entry.observedAt >= 0
      ? entry.observedAt
      : 0;
    const key = pendingKey(entry.scope, entry.sourcePath);
    const previous = byKey.get(key);
    if (!previous || previous.observedAt <= observedAt) {
      byKey.set(key, {
        version: 1,
        scope: { ...entry.scope },
        sourcePath: entry.sourcePath,
        targetPath: entry.targetPath,
        observedAt,
        ...(members ? { members } : {}),
        ...(notBefore !== undefined ? { notBefore } : {}),
      });
    }
  }
  const newest = [...byKey.values()]
    .sort((left, right) => right.observedAt - left.observedAt)
    .slice(0, PENDING_PATH_IDENTITY_FOLDER_MOVES_MAX)
    .sort((left, right) =>
      left.sourcePath.localeCompare(right.sourcePath)
      || left.targetPath.localeCompare(right.targetPath));
  return {
    schemaVersion: PENDING_PATH_IDENTITY_FOLDER_MOVES_SCHEMA_VERSION,
    kind: PENDING_PATH_IDENTITY_FOLDER_MOVES_KIND,
    entries: newest,
  };
}

export function pendingPathIdentityFolderMoveKey(
  scope: SyncScope,
  sourcePath: string,
): string {
  return pendingKey(scope, sourcePath);
}

function pendingKey(scope: SyncScope, sourcePath: string): string {
  // 五字段与 `sameSyncScope` 的缺省口径一致：同一 endpoint 上的不同
  // rootPath／container 是两个库，不能用四元把它们合成同一条记录。
  return [
    scope.accountId,
    scope.driveId,
    scope.vaultFolderId,
    scope.filesRootId,
    scope.providerKind ?? "onedrive",
    scope.endpointId ?? "",
    scope.containerId ?? "",
    scope.rootPath ?? "",
    scope.credentialBindingId ?? "",
    sourcePath,
  ].join("\u0000");
}

function readEntry(value: unknown): PendingPathIdentityFolderMoveV1 | null {
  if (!isRecord(value)
    || value.version !== 1
    || typeof value.sourcePath !== "string"
    || !isVaultFolderPath(value.sourcePath)
    || typeof value.targetPath !== "string"
    || !isVaultFolderPath(value.targetPath)
    || value.sourcePath === value.targetPath
    || !isSyncScope(value.scope)) {
    return null;
  }
  const members = normalizePathIdentityFolderMoveMembers(
    value.members,
    value.sourcePath,
    value.targetPath,
  );
  const notBefore = normalizePathIdentityFolderMoveNotBefore(value.notBefore);
  if (members === null || notBefore === null) return null;
  return {
    version: 1,
    scope: { ...value.scope },
    sourcePath: value.sourcePath,
    targetPath: value.targetPath,
    observedAt: typeof value.observedAt === "number"
      ? value.observedAt
      : 0,
    ...(members ? { members } : {}),
    ...(notBefore !== undefined ? { notBefore } : {}),
  };
}

/**
 * Validate optional pacing time. `undefined` means absent (ready now); a
 * present but non-finite or negative value returns `null` so the caller drops
 * the record or refuses the write instead of silently dropping a wait.
 */
export function normalizePathIdentityFolderMoveNotBefore(
  value: unknown,
): number | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

/**
 * Validate the optional initial member snapshot. `undefined` means a legacy
 * record without a snapshot; `null` means the field is present but unusable
 * (the caller must drop the record instead of silently treating it as legacy).
 * An empty array is valid and distinct: it freezes an empty folder.
 */
export function normalizePathIdentityFolderMoveMembers(
  value: unknown,
  sourcePath: string,
  targetPath: string,
): PathIdentityFolderMoveMemberV1[] | null | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return null;
  const anchorIds = new Set<string>();
  const sources = new Set<string>();
  const targets = new Set<string>();
  const members: PathIdentityFolderMoveMemberV1[] = [];
  for (const raw of value) {
    if (
      !isRecord(raw)
      || typeof raw.anchorId !== "string"
      || raw.anchorId.length === 0
      || typeof raw.sourcePath !== "string"
      || !isStrictlyBelow(raw.sourcePath, sourcePath)
      || typeof raw.targetPath !== "string"
      || !isStrictlyBelow(raw.targetPath, targetPath)
      || typeof raw.remoteId !== "string"
      || raw.remoteId.length === 0
      || typeof raw.size !== "number"
      || !Number.isSafeInteger(raw.size)
      || raw.size < 0
      || typeof raw.contentHash !== "string"
      || raw.contentHash.length === 0
    ) return null;
    const sourceKey = normalizeVaultPathKey(raw.sourcePath);
    const targetKey = normalizeVaultPathKey(raw.targetPath);
    if (
      anchorIds.has(raw.anchorId)
      || sources.has(sourceKey)
      || targets.has(targetKey)
    ) return null;
    anchorIds.add(raw.anchorId);
    sources.add(sourceKey);
    targets.add(targetKey);
    members.push({
      anchorId: raw.anchorId,
      sourcePath: raw.sourcePath,
      targetPath: raw.targetPath,
      remoteId: raw.remoteId,
      size: raw.size,
      contentHash: raw.contentHash,
    });
  }
  return members;
}

/** Committed file-anchor facts a full/legacy member snapshot is built from. */
interface PathIdentityFolderMoveAnchorLike {
  anchorId: string;
  lastPath: string;
  remoteId?: string;
  size: number;
  contentHash: string;
}

/**
 * Materialise a full member snapshot from the committed file anchors below
 * the source root (fresh folder, or first acceptance of a legacy pending
 * record). Anchors without a remote id cannot be an identity move and are
 * skipped; no anchors yields `[]`, the valid empty-folder snapshot.
 */
export function materializePathIdentityFolderMoveMembers(
  anchors: readonly PathIdentityFolderMoveAnchorLike[],
  sourcePath: string,
  targetPath: string,
): PathIdentityFolderMoveMemberV1[] {
  return anchors.flatMap((anchor) => anchor.remoteId ? [{
    anchorId: anchor.anchorId,
    sourcePath: anchor.lastPath,
    targetPath: `${targetPath}${anchor.lastPath.slice(sourcePath.length)}`,
    remoteId: anchor.remoteId,
    size: anchor.size,
    contentHash: anchor.contentHash,
  }] : []);
}

interface FolderMovePacingEntryLike {
  readonly sourcePath: string;
  readonly notBefore?: number | null;
}

/** Accepted roots whose pending wait is still in the future at `now`. */
export function folderMovePacingBlockedRoots(
  pending: readonly FolderMovePacingEntryLike[],
  now: number,
): Set<string> {
  return new Set(pending
    .filter((entry) =>
      entry.notBefore != null && now < entry.notBefore)
    .map((entry) => entry.sourcePath));
}

/**
 * Next wait for one accepted root after this round's selection.
 *
 * 通用规则只有：零剩余清空等待；仍 blocked 的根保留旧等待（该等待来自
 * 服务器实际响应给出的 `Retry-After` 反馈，不是按服务器预设的窗口）；
 * 其余立即可以续做，不排固定等待。
 */
export function nextFolderMoveBatchNotBefore(input: {
  readonly remainingMemberCount: number;
  readonly blocked: boolean;
  readonly previousNotBefore?: number;
}): number | null {
  if (input.blocked) return input.previousNotBefore ?? null;
  if (input.remainingMemberCount <= 0) return null;
  return null;
}

/** Resolve each accepted root's plan-only next wait from pending + selection. */
export function resolveFolderMovePlanNotBefore(input: {
  readonly entries: readonly { sourcePath: string }[];
  readonly pending: readonly FolderMovePacingEntryLike[];
  readonly remainingMemberCounts: ReadonlyMap<string, number>;
  readonly blockedRoots: ReadonlySet<string>;
}): Map<string, number | null> {
  const pendingBySource = new Map(
    input.pending.map((entry) => [entry.sourcePath, entry.notBefore ?? undefined]),
  );
  const next = new Map<string, number | null>();
  for (const entry of input.entries) {
    const remaining = input.remainingMemberCounts.get(entry.sourcePath) ?? 0;
    const previous = pendingBySource.get(entry.sourcePath);
    next.set(entry.sourcePath, nextFolderMoveBatchNotBefore({
      remainingMemberCount: remaining,
      blocked: input.blockedRoots.has(entry.sourcePath),
      ...(previous !== undefined ? { previousNotBefore: previous } : {}),
    }));
  }
  return next;
}

/** A folder-move operation whose snapshot bounds identity moves in its roots. */
export interface PathIdentityFolderMoveSnapshotScope {
  sourcePath: string;
  targetPath: string;
  members: readonly PathIdentityFolderMoveMemberV1[];
}

interface SnapshotMoveActionLike {
  readonly type: string;
  readonly anchorId?: string;
  readonly remoteId?: string;
  readonly fromPath?: string;
  readonly toPath?: string;
  readonly path?: string;
  readonly relatedPath?: string;
  readonly relatedPaths?: readonly string[];
}

interface NormalizedFolderMoveSnapshotMember {
  member: PathIdentityFolderMoveMemberV1;
  sourceKey: string;
  targetKey: string;
}

interface NormalizedFolderMoveSnapshotScope {
  sourcePath: string;
  targetPath: string;
  sourceKey: string;
  targetKey: string;
  members: NormalizedFolderMoveSnapshotMember[];
}

function normalizeFolderMoveSnapshotScopes(
  scopes: readonly PathIdentityFolderMoveSnapshotScope[],
): NormalizedFolderMoveSnapshotScope[] {
  return scopes.map((scope) => ({
    sourcePath: scope.sourcePath,
    targetPath: scope.targetPath,
    sourceKey: normalizeVaultPathKey(scope.sourcePath),
    targetKey: normalizeVaultPathKey(scope.targetPath),
    members: scope.members.map((member) => ({
      member,
      sourceKey: normalizeVaultPathKey(member.sourcePath),
      targetKey: normalizeVaultPathKey(member.targetPath),
    })),
  }));
}

function isFolderMoveSnapshotAction(action: SnapshotMoveActionLike): boolean {
  return action.type === "move-remote"
    || action.type === "move-local"
    || action.type === "verify-move-local";
}

function touchesFolderMoveRoots(
  fromPath: string,
  toPath: string,
  scopes: readonly NormalizedFolderMoveSnapshotScope[],
): boolean {
  return scopes.some((scope) =>
    isAtOrBelowNormalizedPath(fromPath, scope.sourceKey)
    || isAtOrBelowNormalizedPath(fromPath, scope.targetKey)
    || isAtOrBelowNormalizedPath(toPath, scope.sourceKey)
    || isAtOrBelowNormalizedPath(toPath, scope.targetKey));
}

function matchFolderMoveSnapshotMember(
  action: SnapshotMoveActionLike,
  scopes: readonly NormalizedFolderMoveSnapshotScope[],
  isMemberMovable: (member: PathIdentityFolderMoveMemberV1) => boolean,
): {
  scope: NormalizedFolderMoveSnapshotScope;
  entry: NormalizedFolderMoveSnapshotMember;
} | null {
  const { anchorId, remoteId, fromPath, toPath } = action;
  if (
    action.type !== "move-remote"
    || typeof anchorId !== "string"
    || typeof remoteId !== "string"
    || typeof fromPath !== "string"
    || typeof toPath !== "string"
  ) return null;
  const fromKey = normalizeVaultPathKey(fromPath);
  const toKey = normalizeVaultPathKey(toPath);
  for (const scope of scopes) {
    for (const entry of scope.members) {
      if (
        entry.member.anchorId === anchorId
        && entry.member.remoteId === remoteId
        && entry.sourceKey === fromKey
        && entry.targetKey === toKey
        && isMemberMovable(entry.member)
      ) return { scope, entry };
    }
  }
  return null;
}

function actionTouchesBlockedRoot(
  action: SnapshotMoveActionLike,
  scopes: readonly NormalizedFolderMoveSnapshotScope[],
  blockedRootKeys: ReadonlySet<string>,
): boolean {
  if (blockedRootKeys.size === 0) return false;
  const paths = [
    action.fromPath,
    action.toPath,
    action.path,
    action.relatedPath,
    ...(action.relatedPaths ?? []),
  ].filter((path): path is string => typeof path === "string" && path !== "");
  return paths.some((path) => scopes.some((scope) =>
    blockedRootKeys.has(scope.sourceKey)
    && (isAtOrBelowNormalizedPath(path, scope.sourceKey)
      || isAtOrBelowNormalizedPath(path, scope.targetKey))));
}

/**
 * Restrict identity move actions inside a snapshotted folder move to the
 * frozen initial members. Everything outside the source/target roots is
 * untouched, and non-move identity actions plus ordinary file planning remain
 * available so new members, edits, deletes and conflicts converge normally.
 *
 * `isMemberMovable` lets the caller prove the member's current local/remote
 * facts still equal the snapshot. A move is whitelisted only when the action
 * matches the member exactly and that proof still holds.
 */
export function filterIdentityMoveActionsForFolderMoveSnapshots<
  T extends SnapshotMoveActionLike,
>(
  actions: readonly T[],
  scopes: readonly PathIdentityFolderMoveSnapshotScope[],
  isMemberMovable: (member: PathIdentityFolderMoveMemberV1) => boolean,
): T[] {
  if (scopes.length === 0) return [...actions];
  const normalized = normalizeFolderMoveSnapshotScopes(scopes);
  return actions.filter((action) => {
    if (!isFolderMoveSnapshotAction(action)) return true;
    const { fromPath, toPath } = action;
    if (typeof fromPath !== "string" || typeof toPath !== "string") return true;
    if (!touchesFolderMoveRoots(fromPath, toPath, normalized)) return true;
    return matchFolderMoveSnapshotMember(action, normalized, isMemberMovable)
      !== null;
  });
}

/** Result of bounding one round's snapshot member moves by the global batch. */
interface FolderMoveSnapshotIdentityActionSelection<
  T extends SnapshotMoveActionLike,
> {
  /** Non-member actions plus the selected member moves, in original order. */
  actions: T[];
  /**
   * Exact member sourcePath/targetPath withheld only because the round's
   * batch was full. These paths must stay out of ordinary file planning for
   * this round; unrelated paths are never covered.
   */
  heldMemberPaths: ReadonlySet<string>;
  /**
   * Per root sourcePath: valid member moves left for a later round. Only
   * members with an actual legal move-remote action are counted; a member
   * that was edited, deleted, occupied or otherwise no longer movable is
   * ordinary sync's business and is not reported here.
   */
  remainingMemberCounts: ReadonlyMap<string, number>;
}

/**
 * Filter snapshot identity moves to accepted, still-movable members and then
 * select at most `maxMemberMoves` member moves for this round, globally across
 * all folder roots. Selection order is stable (root, source, target, anchor,
 * remote id) so an interrupted round re-selects the same remaining members
 * from anchor facts instead of persisting a cursor.
 *
 * Members that pass every check but fall after the batch must be withheld
 * from ordinary file planning by the caller via `heldMemberPaths`, and their
 * per-root count keeps auto-finalization from retiring a continuation that
 * still has valid work waiting for a later round. Optional `blockedRoots`
 * (root sourcePath strings, matched normalized) skips those roots entirely:
 * every action touching them is withheld, their movable members are all held
 * and counted (even when a missing target parent meant no move action was
 * emitted), and they consume none of the global batch slots; other roots keep
 * selecting normally.
 */
export function selectFolderMoveSnapshotIdentityActions<
  T extends SnapshotMoveActionLike,
>(
  actions: readonly T[],
  scopes: readonly PathIdentityFolderMoveSnapshotScope[],
  isMemberMovable: (member: PathIdentityFolderMoveMemberV1) => boolean,
  maxMemberMoves: number,
  blockedRoots?: ReadonlySet<string>,
): FolderMoveSnapshotIdentityActionSelection<T> {
  const filtered = filterIdentityMoveActionsForFolderMoveSnapshots(
    actions,
    scopes,
    isMemberMovable,
  );
  if (scopes.length === 0) {
    return {
      actions: filtered,
      heldMemberPaths: new Set(),
      remainingMemberCounts: new Map(),
    };
  }
  const normalized = normalizeFolderMoveSnapshotScopes(scopes);
  const blockedRootKeys = new Set(
    [...(blockedRoots ?? [])].map(normalizeVaultPathKey),
  );
  const blockedActionIndexes = new Set<number>();
  const qualified: Array<{
    actionIndex: number;
    scopeSourceKey: string;
    scopeSourcePath: string;
    sourceKey: string;
    targetKey: string;
    anchorId: string;
    remoteId: string;
    member: PathIdentityFolderMoveMemberV1;
  }> = [];
  filtered.forEach((action, actionIndex) => {
    if (actionTouchesBlockedRoot(action, normalized, blockedRootKeys)) {
      blockedActionIndexes.add(actionIndex);
      return;
    }
    if (
      !isFolderMoveSnapshotAction(action)
      || typeof action.fromPath !== "string"
      || typeof action.toPath !== "string"
      || !touchesFolderMoveRoots(action.fromPath, action.toPath, normalized)
    ) return;
    const match = matchFolderMoveSnapshotMember(
      action,
      normalized,
      isMemberMovable,
    );
    if (!match) return;
    qualified.push({
      actionIndex,
      scopeSourceKey: match.scope.sourceKey,
      scopeSourcePath: match.scope.sourcePath,
      sourceKey: match.entry.sourceKey,
      targetKey: match.entry.targetKey,
      anchorId: match.entry.member.anchorId,
      remoteId: match.entry.member.remoteId,
      member: match.entry.member,
    });
  });
  qualified.sort((left, right) =>
    compareCodeUnits(left.scopeSourceKey, right.scopeSourceKey)
    || compareCodeUnits(left.sourceKey, right.sourceKey)
    || compareCodeUnits(left.targetKey, right.targetKey)
    || compareCodeUnits(left.anchorId, right.anchorId)
    || compareCodeUnits(left.remoteId, right.remoteId));
  const limit = Math.max(0, Math.floor(maxMemberMoves));
  const selectedActionIndexes = new Set(
    qualified
      .slice(0, limit)
      .map((entry) => entry.actionIndex),
  );
  const qualifiedActionIndexes = new Set(
    qualified.map((entry) => entry.actionIndex),
  );
  const heldMemberPaths = new Set<string>();
  const remainingMemberCounts = new Map<string, number>();
  for (const entry of qualified) {
    if (selectedActionIndexes.has(entry.actionIndex)) continue;
    heldMemberPaths.add(entry.member.sourcePath);
    heldMemberPaths.add(entry.member.targetPath);
    remainingMemberCounts.set(
      entry.scopeSourcePath,
      (remainingMemberCounts.get(entry.scopeSourcePath) ?? 0) + 1,
    );
  }
  for (const scope of normalized) {
    if (!blockedRootKeys.has(scope.sourceKey)) continue;
    for (const entry of scope.members) {
      if (!isMemberMovable(entry.member)) continue;
      heldMemberPaths.add(entry.member.sourcePath);
      heldMemberPaths.add(entry.member.targetPath);
      remainingMemberCounts.set(
        scope.sourcePath,
        (remainingMemberCounts.get(scope.sourcePath) ?? 0) + 1,
      );
    }
  }
  return {
    actions: filtered.filter((_, actionIndex) =>
      !blockedActionIndexes.has(actionIndex)
      && (!qualifiedActionIndexes.has(actionIndex)
        || selectedActionIndexes.has(actionIndex))),
    heldMemberPaths,
    remainingMemberCounts,
  };
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isAtOrBelowNormalizedPath(path: string, rootKey: string): boolean {
  const key = normalizeVaultPathKey(path);
  return key === rootKey || key.startsWith(`${rootKey}/`);
}

function isStrictlyBelow(path: string, root: string): boolean {
  if (!isVaultFolderPath(path) || !isVaultFolderPath(root)) return false;
  const pathKey = normalizeVaultPathKey(path);
  const rootKey = normalizeVaultPathKey(root);
  return pathKey.startsWith(`${rootKey}/`);
}

function isSyncScope(value: unknown): value is SyncScope {
  return isRecord(value)
    && typeof value.accountId === "string"
    && typeof value.driveId === "string"
    && typeof value.vaultFolderId === "string"
    && typeof value.filesRootId === "string";
}

/** A sync-scope folder path. Root is not a user folder. */
function isVaultFolderPath(path: string): boolean {
  return path.length > 0
    && path.length <= 1024
    && !path.startsWith("/")
    && !path.endsWith("/")
    && !path.includes("\\")
    && path.split("/").every((segment) =>
      segment.length > 0
      && segment !== "."
      && segment !== ".."
      && ![...segment].some((char) => char.charCodeAt(0) < 0x20));
}
