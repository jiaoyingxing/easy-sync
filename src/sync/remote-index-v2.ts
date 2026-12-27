import { runPlanningStepsSync, type PlanningYieldPoint } from "./planning-yield-steps";
import type { RemoteScanFactV1 } from "./remote-facts-adapter";
import type {
  ContentVersionToken,
  ExternalItemId,
  StrongContentFingerprint,
  VersionToken,
  WeakContentFingerprint,
} from "./types";

/**
 * 远端节点（刀 5b 中性词汇，2026-11-02）：字段名保留历史名（id／parentId／
 * eTag／cTag／contentHash／quickXorHash），类型与注释改中性语义。词汇表
 * 指针：src/sync/sync-provider.ts 文件头。
 */
export interface RemoteNodeV2 {
  /** 条目身份（历史名 id；OneDrive 下实存 driveItem id）。 */
  id: ExternalItemId;
  /** 父条目身份（历史名 parentId）。 */
  parentId: ExternalItemId;
  name: string;
  kind: "file" | "folder";
  /** 版本令牌（历史名 eTag），If-Match 与三方比较的远端版本事实。 */
  eTag?: VersionToken;
  /** 内容版本令牌（历史名 cTag），rename/move 不变的次级令牌。 */
  cTag?: ContentVersionToken;
  size?: number;
  mtime?: number;
  /** 强内容指纹（历史名 contentHash，OneDrive sha256Hash 小写）。 */
  contentHash?: StrongContentFingerprint;
  /** 弱内容指纹（历史名 quickXorHash）：只证不同、不证相同。 */
  quickXorHash?: WeakContentFingerprint;
}

export interface RemoteIndexV2 {
  schemaVersion: 2;
  /** 文件根身份（历史字段语义不变；OneDrive 下为 files/ 内容根的稳定 ID，
   *  绝不是外层库夹）。与条目级身份（ExternalItemId）名异实同级。 */
  filesRootId: string;
  /** 集合状态令牌（历史名 cursorRevision）：换游标不算内容变化。 */
  cursorRevision: number;
  /** 集合状态令牌（历史名 deltaLink）：换游标不算内容变化。 */
  deltaLink: string | null;
  complete: true;
  itemsById: Record<string, RemoteNodeV2>;
}

export interface RemoteIndexProjectionV2 {
  index: RemoteIndexV2;
  pathById: ReadonlyMap<string, string>;
}

interface RemoteNodeProjectionV2 {
  nodeById: Map<string, RemoteNodeV2>;
  pathById: Map<string, string>;
}

/**
 * Project stable remote identities without first rebuilding a record-shaped
 * RemoteIndexV2. IndexedDB planner views use this entry directly from rows;
 * the committed-envelope adapter below preserves the existing public API.
 */
const PROJECT_NODES_CHUNK_SIZE = 512;

export function projectRemoteNodesV2(
  nodes: readonly RemoteNodeV2[],
  filesRootId: string,
): RemoteNodeProjectionV2 {
  return runPlanningStepsSync(projectRemoteNodesStepsV2(nodes, filesRootId));
}

export function* projectRemoteNodesStepsV2(
  nodes: readonly RemoteNodeV2[],
  filesRootId: string,
): Generator<PlanningYieldPoint, RemoteNodeProjectionV2, void> {
  const nodeById = new Map<string, RemoteNodeV2>();
  let processed = 0;
  for (const node of nodes) {
    if (nodeById.has(node.id)) {
      throw new Error(`Remote hierarchy duplicate identity: ${node.id}`);
    }
    nodeById.set(node.id, node);
    processed += 1;
    if (processed % PROJECT_NODES_CHUNK_SIZE === 0) yield "chunk";
  }
  yield "stage";

  const pathById = new Map<string, string>();
  const visiting = new Set<string>();
  const resolvePath = (id: string): string => {
    const cached = pathById.get(id);
    if (cached) return cached;
    if (visiting.has(id)) throw new Error(`Remote hierarchy cycle: ${id}`);
    const node = nodeById.get(id);
    if (!node) throw new Error(`Remote hierarchy missing node: ${id}`);
    visiting.add(id);
    let path: string;
    if (node.parentId === filesRootId) path = node.name;
    else {
      const parent = nodeById.get(node.parentId);
      if (!parent || parent.kind !== "folder") {
        throw new Error(`Remote hierarchy missing parent: ${node.id}`);
      }
      path = `${resolvePath(parent.id)}/${node.name}`;
    }
    visiting.delete(id);
    pathById.set(id, path);
    return path;
  };
  const seen = new Map<string, string>();
  processed = 0;
  for (const id of nodeById.keys()) {
    const path = resolvePath(id);
    const normalized = path.normalize("NFC").toLocaleLowerCase("en-US");
    const existing = seen.get(normalized);
    if (existing && existing !== id) {
      throw new Error(`Remote hierarchy duplicate path: ${path}`);
    }
    seen.set(normalized, id);
    processed += 1;
    if (processed % PROJECT_NODES_CHUNK_SIZE === 0) yield "chunk";
  }
  return { nodeById, pathById };
}

/**
 * Rebuild the only supported path projection from a committed identity index.
 *
 * Planning walks the same committed index through several pre-plan convergence
 * passes, so the projection is cached by {@link RemoteIndexV2} object identity
 * (issue #39 / F51, knife 1b). The cache is a `WeakMap`: replacing the index
 * object (every V2 commit) naturally invalidates the entry, and a logically
 * equal index object is never reused — the same `commitSeq` may carry different
 * content (write-channel substitution defence), so content equality is not a
 * cache key.
 *
 * Contract: an index is immutable once projected. The only in-place mutation
 * path (the file-state reducer's temporary working index) mutates after its one
 * projection and never projects that object again; callers must not reuse and
 * mutate an index object after projecting it.
 */
const pathProjectionByIndex = new WeakMap<
  RemoteIndexV2,
  ReadonlyMap<string, string>
>();
let projectionHits = 0;
let projectionMisses = 0;
/** Diagnostic-only counters for knife 0; reset by the executor per planning phase. */
export function takeRemoteProjectionStats(): {
  hits: number;
  misses: number;
} {
  const stats = { hits: projectionHits, misses: projectionMisses };
  projectionHits = 0;
  projectionMisses = 0;
  return stats;
}

export function projectRemoteIndexV2(
  index: RemoteIndexV2,
): ReadonlyMap<string, string> {
  const cached = pathProjectionByIndex.get(index);
  if (cached) {
    projectionHits += 1;
    return cached;
  }
  projectionMisses += 1;
  const projection = projectRemoteNodesV2(
    Object.values(index.itemsById),
    index.filesRootId,
  ).pathById;
  pathProjectionByIndex.set(index, projection);
  return projection;
}

/**
 * Translate one anchored path across a folder-location change: `path` sits at
 * or below `fromRoot` and moves with it to `toRoot`, so only the prefix is
 * replaced.
 *
 * The reducer's folder-move receipt assertion (`V2 folder move file projection
 * changed`) compares this result **byte-for-byte** against the moved folder's
 * committed remote projection, and the canonical plan layer has to answer the
 * same question before it emits the move (F29 切片 1, 2026-10-16) — so both
 * sides share this single implementation instead of keeping two copies that
 * could drift apart. Deliberately no normalization here: the comparison it
 * feeds is exact, and the callers decide what counts as "below".
 */
export function translateAnchoredPathV2(
  path: string,
  fromRoot: string,
  toRoot: string,
): string {
  if (path === fromRoot) return toRoot;
  return `${toRoot}${path.slice(fromRoot.length)}`;
}

/** Strictly below `root`, matched on the same NFC form the reducer's
 *  descendant test uses (`path` itself is not a descendant of `root`). */
export function isAnchoredDescendantV2(path: string, root: string): boolean {
  return path.normalize("NFC").startsWith(`${root.normalize("NFC")}/`);
}

/** Build and validate a staging identity index. No state is published here. */
export function buildRemoteIndexV2(
  items: readonly RemoteScanFactV1[],
  filesRootId: string,
  deltaLink: string | null,
  cursorRevision = 0,
): RemoteIndexProjectionV2 {
  const latest = new Map<string, RemoteScanFactV1>();
  for (const item of items) latest.set(item.id, item);
  const nodes = new Map<string, RemoteNodeV2>();
  for (const item of latest.values()) {
    if (item.deleted) continue;
    if (!item.id || !item.name || !item.parentId || !item.kind) {
      throw new Error(`Remote identity incomplete: ${item.id}`);
    }
    nodes.set(item.id, {
      id: item.id,
      parentId: item.parentId,
      name: item.name,
      kind: item.kind,
      eTag: item.eTag,
      cTag: item.cTag,
      size: item.size,
      mtime: item.mtime,
      contentHash: item.contentHash,
      quickXorHash: item.quickXorHash,
    });
  }

  const index: RemoteIndexV2 = {
      schemaVersion: 2,
      filesRootId,
      cursorRevision,
      deltaLink,
      complete: true,
      itemsById: Object.fromEntries(nodes),
  };
  // Build-time projection is intentionally not cached: callers may still stage
  // this index (e.g. tests mutating a fixture before the first read) and the
  // cache contract only protects indexes read as immutable committed state.
  return {
    index,
    pathById: projectRemoteNodesV2([...nodes.values()], filesRootId).pathById,
  };
}
