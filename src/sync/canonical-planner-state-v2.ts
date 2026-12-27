import { compareText } from "./compare-text";
import { normalizeWebDavETag } from "./webdav-etag";
import {
  projectRemoteNodesStepsV2,
  type RemoteIndexV2,
  type RemoteNodeV2,
} from "./remote-index-v2";
import {
  runPlanningStepsAsync,
  runPlanningStepsSync,
  type PlanningYieldHost,
  type PlanningYieldPoint,
} from "./planning-yield-steps";
import {
  validateEnvelope,
  type CommitMetaV2,
  type FolderAnchorV2,
  type SyncAnchorV2,
  type SyncStateEnvelopeV2,
} from "./state-envelope-v2";
import type {
  BaseFileEntry,
  RemoteFileEntry,
  SyncScope,
} from "./types";

interface CanonicalPlannerStateRecordsV2 {
  meta: CommitMetaV2;
  scope: SyncScope;
  remoteIndex: Omit<RemoteIndexV2, "itemsById">;
  remoteNodes: readonly RemoteNodeV2[];
  fileAnchors: readonly SyncAnchorV2[];
  /** null means the committed generation predates folder-anchor initialization. */
  folderAnchors: readonly FolderAnchorV2[] | null;
}

/**
 * Read-only state graph consumed by the canonical candidate builder.
 *
 * It deliberately uses arrays and lookup maps rather than the persisted
 * record-shaped envelope. IndexedDB can therefore materialize planner facts
 * directly from object-store rows without hydrating SyncStateEnvelopeV2.
 */
export interface CanonicalPlannerStateV2 {
  version: 1;
  meta: Readonly<CommitMetaV2>;
  scope: Readonly<SyncScope>;
  remoteIndex: Readonly<Omit<RemoteIndexV2, "itemsById">>;
  remoteNodes: readonly Readonly<RemoteNodeV2>[];
  remoteNodeById: ReadonlyMap<string, Readonly<RemoteNodeV2>>;
  remotePathById: ReadonlyMap<string, string>;
  fileAnchors: readonly Readonly<SyncAnchorV2>[];
  fileAnchorById: ReadonlyMap<string, Readonly<SyncAnchorV2>>;
  folderAnchors: readonly Readonly<FolderAnchorV2>[] | null;
  folderAnchorById: ReadonlyMap<string, Readonly<FolderAnchorV2>>;
  folderAnchorByRemoteId: ReadonlyMap<string, Readonly<FolderAnchorV2>>;
  remoteFiles: readonly Readonly<RemoteFileEntry>[];
  baseFiles: readonly Readonly<BaseFileEntry>[];
}

/** Identity cache for the one or two committed envelopes a round keeps
 *  projecting. Projection sorts every remote node and anchor and rebuilds the
 *  file/base entries; one healthy round measured 15 calls (~97 ms at 288
 *  files, linear with vault size) over the same object. Envelopes are
 *  immutable committed snapshots (see `validateEnvelope`) and the projected
 *  state is typed `Readonly`, so reusing the exact same object's projection is
 *  observationally identical. Bounded to two entries, so a 50k vault never
 *  keeps more than the active pair in memory. */
const plannerStateCache: Array<{
  envelope: SyncStateEnvelopeV2;
  state: CanonicalPlannerStateV2;
}> = [];
const PLANNER_STATE_CACHE_LIMIT = 2;

function cachedPlannerState(
  envelope: SyncStateEnvelopeV2,
): CanonicalPlannerStateV2 | undefined {
  return plannerStateCache.find((entry) => entry.envelope === envelope)?.state;
}

function rememberPlannerState(
  envelope: SyncStateEnvelopeV2,
  state: CanonicalPlannerStateV2,
): void {
  plannerStateCache.unshift({ envelope, state });
  if (plannerStateCache.length > PLANNER_STATE_CACHE_LIMIT) {
    plannerStateCache.length = PLANNER_STATE_CACHE_LIMIT;
  }
}

export function canonicalPlannerStateFromEnvelopeV2(
  envelope: SyncStateEnvelopeV2,
): CanonicalPlannerStateV2 {
  const cached = cachedPlannerState(envelope);
  if (cached) return cached;
  const state = runPlanningStepsSync(
    canonicalPlannerStateFromEnvelopeStepsV2(envelope),
  );
  rememberPlannerState(envelope, state);
  return state;
}

export async function canonicalPlannerStateFromEnvelopeAsyncV2(
  envelope: SyncStateEnvelopeV2,
  yieldHost: PlanningYieldHost,
): Promise<CanonicalPlannerStateV2> {
  const cached = cachedPlannerState(envelope);
  if (cached) return cached;
  const state = await runPlanningStepsAsync(
    canonicalPlannerStateFromEnvelopeStepsV2(envelope),
    yieldHost,
  );
  rememberPlannerState(envelope, state);
  return state;
}

function* canonicalPlannerStateFromEnvelopeStepsV2(
  envelope: SyncStateEnvelopeV2,
): Generator<PlanningYieldPoint, CanonicalPlannerStateV2, void> {
  validateEnvelope(envelope);
  const { itemsById: _itemsById, ...remoteIndex } = envelope.remoteIndex;
  return yield* createCanonicalPlannerStateStepsV2({
    meta: envelope.meta,
    scope: envelope.scope,
    remoteIndex,
    remoteNodes: Object.values(envelope.remoteIndex.itemsById),
    fileAnchors: Object.values(envelope.anchors.byAnchorId),
    folderAnchors: envelope.folderAnchors
      ? Object.values(envelope.folderAnchors.byAnchorId)
      : null,
  });
}

export function createCanonicalPlannerStateV2(
  records: CanonicalPlannerStateRecordsV2,
): CanonicalPlannerStateV2 {
  return runPlanningStepsSync(createCanonicalPlannerStateStepsV2(records));
}

function* createCanonicalPlannerStateStepsV2(
  records: CanonicalPlannerStateRecordsV2,
): Generator<PlanningYieldPoint, CanonicalPlannerStateV2, void> {
  assertPlannerHeader(records);
  // WebDAV 旧版本持久化的 ETag 可能省略了双引号（而新扫描/响应统一带引号）。
  // 规划投影时两套比较值按同一形式看；这是只读投影的语义归一，不改写磁盘
  // 状态，下一轮正常提交自然写出规范值。OneDrive/S3 的 ETag 语义不变。
  const webDavScope = (records.scope.providerKind ?? "onedrive") === "webdav";
  const remoteNodes = [...records.remoteNodes]
    .sort((left, right) => compareText(left.id, right.id))
    .map((node) => {
      if (!webDavScope) return node;
      const normalized = normalizeWebDavETag(node.eTag);
      return normalized !== null && normalized !== node.eTag
        ? { ...node, eTag: normalized }
        : node;
    });
  yield "stage";
  const { nodeById, pathById } = yield* projectRemoteNodesStepsV2(
    remoteNodes,
    records.remoteIndex.filesRootId,
  );
  yield "stage";
  const fileAnchors = [...records.fileAnchors]
    .sort((left, right) => compareText(left.anchorId, right.anchorId))
    .map((anchor) => {
      if (!webDavScope) return anchor;
      const normalized = normalizeWebDavETag(anchor.remoteETag);
      return normalized !== null && normalized !== anchor.remoteETag
        ? { ...anchor, remoteETag: normalized }
        : anchor;
    });
  const fileAnchorById = uniqueMap(
    fileAnchors,
    (anchor) => anchor.anchorId,
    "file anchor",
  );
  const folderAnchors = records.folderAnchors === null
    ? null
    : [...records.folderAnchors]
      .sort((left, right) => compareText(left.anchorId, right.anchorId))
      .map((anchor) => {
        if (!webDavScope) return anchor;
        const normalized = normalizeWebDavETag(anchor.remoteETag);
        return normalized !== null && normalized !== anchor.remoteETag
          ? { ...anchor, remoteETag: normalized }
          : anchor;
      });
  const folderAnchorById = uniqueMap(
    folderAnchors ?? [],
    (anchor) => anchor.anchorId,
    "folder anchor",
  );
  const folderAnchorByRemoteId = uniqueMap(
    folderAnchors ?? [],
    (anchor) => anchor.remoteId,
    "folder remote identity",
  );
  yield "stage";
  const remoteFiles = remoteNodes
    .filter((node) => node.kind === "file")
    .map((node): RemoteFileEntry => ({
      path: requiredRemotePath(pathById, node.id),
      driveId: node.id,
      parentId: node.parentId,
      size: node.size ?? 0,
      mtime: node.mtime ?? 0,
      eTag: node.eTag ?? "",
      cTag: node.cTag ?? "",
      sha256Hash: node.contentHash,
      quickXorHash: node.quickXorHash,
    }))
    .sort(comparePath);
  const baseFiles = fileAnchors
    .map((anchor): BaseFileEntry => ({
      path: anchor.lastPath,
      hash: anchor.contentHash,
      size: anchor.size,
      eTag: anchor.remoteETag ?? "",
    }))
    .sort(comparePath);
  yield "stage";

  return {
    version: 1,
    meta: structuredClone(records.meta),
    scope: structuredClone(records.scope),
    remoteIndex: structuredClone(records.remoteIndex),
    remoteNodes,
    remoteNodeById: nodeById,
    remotePathById: pathById,
    fileAnchors,
    fileAnchorById,
    folderAnchors,
    folderAnchorById,
    folderAnchorByRemoteId,
    remoteFiles,
    baseFiles,
  };
}

function assertPlannerHeader(records: CanonicalPlannerStateRecordsV2): void {
  if (
    records.meta.schemaVersion !== 2
    || !Number.isSafeInteger(records.meta.lifecycleEpoch)
    || records.meta.lifecycleEpoch < 1
    || !Number.isSafeInteger(records.meta.commitSeq)
    || records.meta.commitSeq < 1
    || !Number.isFinite(records.meta.committedAt)
  ) {
    throw new Error("Canonical planner state commit metadata is invalid");
  }
  if (
    !records.scope.accountId
    || !records.scope.driveId
    || !records.scope.vaultFolderId
    || !records.scope.filesRootId
    || records.remoteIndex.schemaVersion !== 2
    || records.remoteIndex.filesRootId !== records.scope.filesRootId
    || !Number.isSafeInteger(records.remoteIndex.cursorRevision)
    || records.remoteIndex.cursorRevision < 0
    || records.remoteIndex.complete !== true
  ) {
    throw new Error("Canonical planner state scope or remote header is invalid");
  }
}

function uniqueMap<T>(
  values: readonly T[],
  keyOf: (value: T) => string,
  label: string,
): Map<string, T> {
  const result = new Map<string, T>();
  for (const value of values) {
    const key = keyOf(value);
    if (!key || result.has(key)) {
      throw new Error(`Canonical planner state has duplicate ${label}: ${key}`);
    }
    result.set(key, value);
  }
  return result;
}

function requiredRemotePath(
  pathById: ReadonlyMap<string, string>,
  remoteId: string,
): string {
  const path = pathById.get(remoteId);
  if (!path) {
    throw new Error(`Canonical planner state path is missing: ${remoteId}`);
  }
  return path;
}

function comparePath(
  left: Readonly<{ path: string }>,
  right: Readonly<{ path: string }>,
): number {
  return compareText(left.path, right.path);
}
