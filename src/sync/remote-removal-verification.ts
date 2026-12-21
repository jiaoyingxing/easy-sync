/**
 * F57 / F-A P1 (2026-12-13 / 2026-12-20)：一条远端索引记录只有在「云端确实没有
 * 这个对象」时才允许离开已提交索引。
 *
 * 现场形状：某设备的已提交远端索引丢了 7 条**仍然活着**的条目（云端对象 id／eTag
 * 与锚点逐字一致）。索引一旦说「云端删了」，计划就会产「删本机」，执行前实时一读
 * 又发现对象还在 ⇒ 报「已过期」，下一轮同一个判断重来。同形还会丢文件夹：索引缺了
 * 仍活着的文件夹会误判空夹/子树；若同一批还丢了它的子文件，文件核对会保留子文件，
 * 缺失的父目录却令 `replaceRemoteStateEnvelopeV2` 抛 `Remote hierarchy missing
 * parent`，游标不前进，下一轮重放同一失败。
 *
 * 判据只有一条：**索引里的一条记录，是这台设备「云端有这份对象」的记忆。要丢掉它，
 * 必须先看一眼云端；没看过的删除不许提交。**
 *
 * 有界：只在被移除的条目里挑「本机还留着这份对象」的去核对（本机也没有的，丢了不
 * 产生任何用户可见后果，等下一次完整观测自然补回）；文件与文件夹各自一次最多核对
 * {@link REMOTE_REMOVAL_VERIFICATION_LIMIT} 条，超过即视为批量清理（用户在别处删了
 * 一大批），按原样提交并留一条诊断——这条上限是该形状与「上万文件库一次清库」之间
 * 的刻意取舍。
 *
 * 纯读取＋注入依赖：这里不写文件、不写状态，也不推断云端事实。
 */

/** 一轮最多为多少条「被移除但本机仍在」的文件或文件夹候选花一次云端核对。 */
const REMOTE_REMOVAL_VERIFICATION_LIMIT = 200;

/** 与远端身份投影相同的路径唯一键（NFC、大小写折叠）。 */
const remotePathKey = (path: string): string =>
  path.normalize("NFC").toLocaleLowerCase("en-US");

interface RemoteRemovalVerificationArgs<T extends { path: string; driveId: string }> {
  /** 本轮准备提交的远端条目（已经在范围过滤之后）。 */
  nextEntries: readonly T[];
  /** 本轮开始时已提交的远端条目（`state.remoteSnapshot`）。 */
  committedEntries: readonly T[];
  /** 该路径是否在同步范围内（与提交侧用同一个谓词）。 */
  isPathIncluded: (path: string) => boolean;
  /** 本机当前是否仍有这份文件（只用于决定要不要花一次核对）。 */
  isLocalPresent: (path: string) => Promise<boolean>;
  /** 读云端：每个路径 → 事实对象；`null`/缺失＝云端确实没有。 */
  readLive: (
    paths: readonly string[],
  ) => Promise<ReadonlyMap<string, unknown>>;
}

interface RemoteRemovalVerificationResult<T extends { path: string; driveId: string }> {
  /** 实际要提交的条目；未触发或没有挽回时就是入参原样。 */
  entries: readonly T[];
  /** 云端仍然持有、因此被保留下来的已提交条目。 */
  kept: T[];
  /** 真正发起了云端核对的路径数。 */
  checked: number;
  /** 移除规模超过上限，本轮按原样提交。 */
  skippedForVolume: boolean;
}

/**
 * 提交前拦截「云端其实还有」的移除。纯读取：只做路径核对，不写状态、不改文件。
 * 读云端失败时按原样提交（保持旧行为），不因为一次网络抖动把整轮拖住。
 */
export async function keepRemovalsTheCloudStillHas<
  T extends { path: string; driveId: string },
>(
  args: RemoteRemovalVerificationArgs<T>,
): Promise<RemoteRemovalVerificationResult<T>> {
  const unchanged: RemoteRemovalVerificationResult<T> = {
    entries: args.nextEntries,
    kept: [],
    checked: 0,
    skippedForVolume: false,
  };
  const nextPaths = new Set(args.nextEntries.map((entry) => entry.path));
  // A rename/move keeps the same object under a new path: that identity is
  // still tracked, so it is not a removal and must never be duplicated.
  const nextIds = new Set(args.nextEntries.map((entry) => entry.driveId));
  const removed = args.committedEntries.filter(
    (entry) => args.isPathIncluded(entry.path)
      && !nextPaths.has(entry.path)
      && !nextIds.has(entry.driveId),
  );
  if (removed.length === 0) return unchanged;
  const candidates: T[] = [];
  for (const entry of removed) {
    if (await args.isLocalPresent(entry.path)) candidates.push(entry);
  }
  if (candidates.length === 0) return unchanged;
  if (candidates.length > REMOTE_REMOVAL_VERIFICATION_LIMIT) {
    return { ...unchanged, skippedForVolume: true };
  }

  let live: ReadonlyMap<string, unknown>;
  try {
    live = await args.readLive(candidates.map((entry) => entry.path));
  } catch {
    // 读不出来就不能拿它当证据：保持旧行为（提交这份移除）。
    return unchanged;
  }
  const kept = candidates.filter((entry) => live.get(entry.path) != null);
  if (kept.length === 0) return { ...unchanged, checked: candidates.length };
  return {
    entries: [...args.nextEntries, ...kept],
    kept,
    checked: candidates.length,
    skippedForVolume: false,
  };
}

interface RemoteFolderRemovalVerificationArgs<
  F extends { path: string; driveId: string },
> {
  /** 本轮准备提交的远端文件夹（已经在范围过滤之后）。 */
  nextFolders: readonly F[];
  /** 本轮开始时已提交的远端文件夹（`state.remoteFolders`）。 */
  committedFolders: readonly F[];
  /** 本机是否仍可能有这个文件夹；明确 `false` 才跳过核对，抛错按未知处理。 */
  isLocalFolderPresent: (path: string) => Promise<boolean>;
  /** 按条目身份读云端：`true`＝仍在，`false`＝确认不在，`null`＝未知；抛错也按未知处理。 */
  readLiveFolder: (folder: F) => Promise<boolean | null>;
}

interface RemoteFolderRemovalVerificationResult<F> {
  /** 实际要提交的文件夹；未触发或没有挽回时就是入参原样。 */
  folders: readonly F[];
  /** 云端仍持有或无法确认已删、因此被保留下来的已提交文件夹。 */
  kept: F[];
  /** 实际发起过云端核对的候选数。 */
  checked: number;
  /** 移除规模超过上限，本轮按原样提交。 */
  skippedForVolume: boolean;
}

/**
 * 提交前拦截「云端其实还有」的文件夹移除。纯读取：不写状态、不改文件。
 * 文件夹没有可靠的按路径元数据读，因此由调用方按条目身份读云端；未知答案保留，
 * 只有明确确认不在才放行。文件夹索引是远端结构树（不按文件的同步范围谓词过滤），
 * 因此这里不套用文件的 `isPathIncluded`。
 */
export async function keepFolderRemovalsTheCloudStillHas<
  F extends { path: string; driveId: string },
>(
  args: RemoteFolderRemovalVerificationArgs<F>,
): Promise<RemoteFolderRemovalVerificationResult<F>> {
  const unchanged: RemoteFolderRemovalVerificationResult<F> = {
    folders: args.nextFolders,
    kept: [],
    checked: 0,
    skippedForVolume: false,
  };
  const nextPaths = new Set(
    args.nextFolders.map((folder) => remotePathKey(folder.path)),
  );
  const nextIds = new Set(args.nextFolders.map((folder) => folder.driveId));
  const removed = args.committedFolders.filter(
    (folder) => !nextPaths.has(remotePathKey(folder.path))
      && !nextIds.has(folder.driveId),
  );
  if (removed.length === 0) return unchanged;
  const candidates: F[] = [];
  for (const folder of removed) {
    let localPresent: boolean;
    try {
      localPresent = await args.isLocalFolderPresent(folder.path);
    } catch {
      localPresent = true;
    }
    if (localPresent) candidates.push(folder);
  }
  if (candidates.length === 0) return unchanged;
  if (candidates.length > REMOTE_REMOVAL_VERIFICATION_LIMIT) {
    return { ...unchanged, skippedForVolume: true };
  }

  const kept: F[] = [];
  for (const folder of candidates) {
    let live: boolean | null;
    try {
      live = await args.readLiveFolder(folder);
    } catch {
      live = null;
    }
    // `false` 是唯一可以丢掉已提交记忆的答案；true／null／undefined 都保留。
    if (live !== false) kept.push(folder);
  }
  if (kept.length === 0) return { ...unchanged, checked: candidates.length };
  return {
    folders: [...args.nextFolders, ...kept],
    kept,
    checked: candidates.length,
    skippedForVolume: false,
  };
}

interface RetainMissingAncestorFoldersArgs<
  E extends { parentId?: string },
  F extends { path: string; driveId: string; parentId: string },
> {
  /** 本轮最终保留的远端文件条目（新观察＋F57 保留项）。 */
  entries: readonly E[];
  /** 本轮准备提交的远端文件夹。 */
  folders: readonly F[];
  /** 本轮开始时已提交的远端文件夹（缺失祖先的唯一恢复来源）。 */
  committedFolders: readonly F[];
  /** 文件根身份；父链走到它即完成。 */
  filesRootId: string;
}

/**
 * 为提交集里仍保留的每个文件和每个文件夹补回已提交的祖先文件夹：即使该文件夹
 * 本轮被移除、本机也已经没有这个目录（例如只剩仍需保留的子文件或子文件夹），
 * 父链也不能缺。
 * 祖先按已提交的结构树恢复，不受文件的同步范围谓词影响（配置目录等父级结构
 * 本就不按文件范围过滤）；一条父链走不回根或已有祖先时不追加半截。
 * 纯函数：不改入参；已有文件夹路径或身份已经占位时不追加，避免投影出重复路径。
 */
export function retainMissingAncestorFolders<
  E extends { parentId?: string },
  F extends { path: string; driveId: string; parentId: string },
>(
  args: RetainMissingAncestorFoldersArgs<E, F>,
): F[] {
  if (
    (args.entries.length === 0 && args.folders.length === 0)
    || args.committedFolders.length === 0
  ) {
    return [...args.folders];
  }
  const finalById = new Map<string, F>();
  const finalPathKeys = new Set<string>();
  for (const folder of args.folders) {
    finalById.set(folder.driveId, folder);
    finalPathKeys.add(remotePathKey(folder.path));
  }
  const committedById = new Map(
    args.committedFolders.map((folder) => [folder.driveId, folder]),
  );
  const restored: F[] = [];
  const parentStarts: Array<string | undefined> = [
    ...args.entries.map((entry) => entry.parentId),
    ...args.folders.map((folder) => folder.parentId),
  ];
  for (const start of parentStarts) {
    let parentId = start;
    const walked = new Set<string>();
    const pending: F[] = [];
    let complete = false;
    while (parentId && !walked.has(parentId)) {
      if (parentId === args.filesRootId) {
        complete = true;
        break;
      }
      walked.add(parentId);
      const present = finalById.get(parentId);
      if (present) {
        parentId = present.parentId;
        continue;
      }
      const ancestor = committedById.get(parentId);
      if (
        !ancestor
        || finalPathKeys.has(remotePathKey(ancestor.path))
      ) break;
      pending.push(ancestor);
      parentId = ancestor.parentId;
    }
    if (!complete) continue;
    for (const ancestor of pending) {
      restored.push(ancestor);
      finalById.set(ancestor.driveId, ancestor);
      finalPathKeys.add(remotePathKey(ancestor.path));
    }
  }
  return restored.length === 0 ? [...args.folders] : [...args.folders, ...restored];
}
