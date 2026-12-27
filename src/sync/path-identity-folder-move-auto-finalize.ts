import type { DiagnosticLogger } from "./diagnostic-logger";
import type { PendingPathIdentityFolderMoveV1 } from "./pending-path-identity-folder-moves";
import type { SyncPlan, SyncPlanItem } from "./types";

/** Plans whose items were filtered by protected mutation recovery this round. */
const recoveryDeferredPlans = new WeakSet<SyncPlan>();

/**
 * Remember that a plan lost items to the mutation-recovery freeze. Those
 * removed items are still real work for the round and must block auto-retire.
 */
export function markPlanDeferredByRecovery(plan: SyncPlan): void {
  recoveryDeferredPlans.add(plan);
}

/**
 * B3a 自动收尾：识别“已经没有可做动作”的文件夹改名续做记录，并结束跟随。
 *
 * 另一台设备往旧文件夹新增文件时，新文件会下载到旧路径并留在那里，剩余
 * 移动计划随后收敛为零动作轮；源子树始终还有文件身份，续做记录不会自己
 * 退休。此时“继续等待”和“停止跟随”的文件结果相同，让用户二选一没有意义。
 * 一轮完整计划仍接受这条续做记录、但没有任何计划项触及源/目标路径时，自动
 * 结束跟随：只清 device-local 记录，不移动、删除或重绑任何文件。
 *
 * 只处理本轮开始前就存在的记录：本轮新记下的续做记录仍须先得到执行机会。
 * 有移动、建夹、下载、冲突或延后触及任一路径的轮次都算有工作，不自动收尾
 * （包括临时失败）；planner 本轮没有接受该记录时也保留。计划内
 * `remainingMemberCount > 0` 表示本轮仍因批次上限留下了有合法移动的成员：
 * 即使本轮没有产生任何动作（例如未来 pacing 暂缓），也不能当成“没有可做
 * 动作”而清掉续做记录。
 */
export function pathIdentityFolderMoveContinuationKeys(
  state: unknown,
): ReadonlySet<string> {
  const pending = (state as {
    pendingPathIdentityFolderMoves?: readonly PendingPathIdentityFolderMoveV1[];
  } | null)?.pendingPathIdentityFolderMoves;
  return new Set(
    (pending ?? []).map(
      (entry) => `${entry.sourcePath}\u0000${entry.targetPath}`,
    ),
  );
}

/**
 * 选出本轮可自动结束跟随的续做记录（纯函数，不读写状态）。
 */
export function selectStalledPathIdentityFolderMoveContinuations(input: {
  readonly plan: SyncPlan;
  readonly pending: readonly PendingPathIdentityFolderMoveV1[];
  readonly pendingBeforeRound: ReadonlySet<string>;
  readonly hasDeferredWork?: boolean;
}): PendingPathIdentityFolderMoveV1[] {
  const { plan, pending, pendingBeforeRound } = input;
  if (pending.length === 0) return [];
  if (input.hasDeferredWork === true || recoveryDeferredPlans.has(plan)) return [];
  const accepted = new Map<
    string,
    NonNullable<SyncPlan["folderMoveDecompositions"]>[number]
  >(
    (plan.folderMoveDecompositions ?? []).map((entry) => [
      `${entry.sourcePath}\u0000${entry.targetPath}`,
      entry,
    ]),
  );
  const itemPaths: string[] = [];
  for (const item of plan.items) {
    for (const candidate of planItemPaths(item)) itemPaths.push(candidate);
  }
  const stalled: PendingPathIdentityFolderMoveV1[] = [];
  for (const entry of pending) {
    const key = `${entry.sourcePath}\u0000${entry.targetPath}`;
    const decomposition = accepted.get(key);
    if (!pendingBeforeRound.has(key) || !decomposition) continue;
    if ((decomposition.remainingMemberCount ?? 0) > 0) continue;
    // A future Retry-After wait still owns this root: the target may not even
    // exist yet, so a blocked wait round is not a zero-work completion.
    if (decomposition.notBefore != null) continue;
    const hasWork = itemPaths.some((path) =>
      isAtOrBelowPath(path, entry.sourcePath)
      || isAtOrBelowPath(path, entry.targetPath));
    if (!hasWork) stalled.push(entry);
  }
  return stalled;
}

/**
 * 执行自动收尾（只清续做记录；清失败只记录，绝不抛出同步轮）。
 */
export async function retireStalledPathIdentityFolderMoveContinuations(input: {
  readonly plan: SyncPlan;
  readonly state: unknown;
  readonly pendingBeforeRound: ReadonlySet<string>;
  readonly hasDeferredWork?: boolean;
  readonly diag?: DiagnosticLogger;
}): Promise<void> {
  const { plan, pendingBeforeRound, diag } = input;
  const state = input.state as {
    pendingPathIdentityFolderMoves?: readonly PendingPathIdentityFolderMoveV1[];
    clearPendingPathIdentityFolderMove?: (
      sourcePath: string,
    ) => Promise<void>;
  } | null;
  const pending = state?.pendingPathIdentityFolderMoves ?? [];
  if (typeof state?.clearPendingPathIdentityFolderMove !== "function") return;
  const stalled = selectStalledPathIdentityFolderMoveContinuations({
    plan,
    pending,
    pendingBeforeRound,
    ...(input.hasDeferredWork !== undefined
      ? { hasDeferredWork: input.hasDeferredWork }
      : {}),
  });
  for (const entry of stalled) {
    try {
      await state.clearPendingPathIdentityFolderMove(entry.sourcePath);
      diag?.log(
        "execute",
        "path-identity folder move continuation retired after a zero-work round",
        {
          sourcePath: entry.sourcePath,
          targetPath: entry.targetPath,
          mutations: 0,
        },
      );
    } catch (error) {
      diag?.warn(
        "state",
        "path-identity folder move continuation auto-retire failed",
        {
          sourcePath: entry.sourcePath,
          targetPath: entry.targetPath,
          error: error instanceof Error ? error.message : String(error),
          mutations: 0,
        },
      );
    }
  }
}

function planItemPaths(item: SyncPlanItem): string[] {
  const candidates: Array<string | undefined> = [
    item.path,
    item.renameFrom,
    item.identityMovedTo,
    item.local?.path,
    item.remote?.path,
    (item.folder as { path?: string } | undefined)?.path,
  ];
  return candidates.filter(
    (candidate): candidate is string =>
      typeof candidate === "string" && candidate !== "",
  );
}

function isAtOrBelowPath(path: string, root: string): boolean {
  const normalizedPath = path.normalize("NFC");
  const normalizedRoot = root.normalize("NFC");
  return normalizedPath === normalizedRoot
    || normalizedPath.startsWith(`${normalizedRoot}/`);
}
