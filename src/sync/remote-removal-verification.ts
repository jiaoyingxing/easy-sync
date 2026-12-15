/**
 * F57 (2026-12-13)：一条远端条目只有在「云端确实没有它」时才允许离开已提交索引。
 *
 * 现场形状：某设备的已提交远端索引丢了 7 条**仍然活着**的条目（云端对象 id／eTag
 * 与锚点逐字一致，另一台开了「跟随云端删除」的设备上也一直在）。索引一旦说「云端
 * 删了」，计划就会产「删本机」，执行前实时一读又发现文件还在 ⇒ 报「已过期」，
 * 下一轮同一个判断重来——用户点哪个出口都收不掉（F56 已给执行期补了观汇流，本模块
 * 是把这类丢失挡在写入之前）。
 *
 * 判据只有一条：**索引里的一条记录，是这台设备「云端有这份文件」的记忆。要丢掉它，
 * 必须先看一眼云端；没看过的删除不许提交。**
 *
 * 有界：只在被移除的条目里挑「本机还留着这份文件」的去核对（本机也没有的，丢了不
 * 产生任何用户可见后果，等下一次完整观测自然补回）；一次最多核对
 * {@link REMOTE_REMOVAL_VERIFICATION_LIMIT} 条，超过即视为批量清理（用户在别处删了
 * 一大批），按原样提交并留一条诊断——这条上限是该形状与「上万文件库一次清库」之间
 * 的刻意取舍。
 */

/** 一轮最多为多少条「被移除但本机仍在」的条目花一次云端核对。 */
const REMOTE_REMOVAL_VERIFICATION_LIMIT = 200;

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
