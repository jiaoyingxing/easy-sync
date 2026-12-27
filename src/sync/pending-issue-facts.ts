/**
 * 计划行到「待处理行」的事实翻译（从 `sync-executor` 整簇搬出）。
 *
 * 侧栏的行有两个写入点：计划刚生成时写一次、轮末 reconcile 再写一次。两处必须
 * 逐字段一致，所以 reason→issueCode 的映射表与行构造放在一起，两个调用点读同一
 * 实现，永远不会漂移。纯函数：不读状态、不发请求、不写盘。
 */
import {
  SyncActionType,
  type FolderRenameTargetOccupiedIssueCodeV1,
  type FolderRenameTargetOccupiedV1,
  type SyncPlanItem,
} from "./types";
import type { PendingIssue } from "./state-manager";

type Translate = (
  key: string,
  params?: Record<string, string | number>,
) => string;

/** Stable routes for the four ordinary stable-id folder rename collisions. */
const FOLDER_RENAME_TARGET_OCCUPIED_ISSUE_CODES: ReadonlySet<
  NonNullable<PendingIssue["issueCode"]>
> = new Set<FolderRenameTargetOccupiedIssueCodeV1>([
  "local-rename-target-occupied-folder",
  "local-rename-target-occupied-file",
  "remote-rename-target-occupied-folder",
  "remote-rename-target-occupied-file",
]);

export function isFolderRenameTargetOccupiedIssueCode(
  issueCode: PendingIssue["issueCode"],
): issueCode is FolderRenameTargetOccupiedIssueCodeV1 {
  return issueCode !== undefined
    && FOLDER_RENAME_TARGET_OCCUPIED_ISSUE_CODES.has(issueCode);
}

function folderRenameTargetOccupiedIssueCode(
  facts: FolderRenameTargetOccupiedV1,
): FolderRenameTargetOccupiedIssueCodeV1 {
  if (facts.movedBy === "local") {
    return facts.occupantKind === "folder"
      ? "local-rename-target-occupied-folder"
      : "local-rename-target-occupied-file";
  }
  return facts.occupantKind === "folder"
    ? "remote-rename-target-occupied-folder"
    : "remote-rename-target-occupied-file";
}

function folderRenameTargetOccupiedReason(
  facts: FolderRenameTargetOccupiedV1,
  translate: Translate,
): string {
  const direction = facts.movedBy === "local" ? "local" : "remote";
  const kind = facts.occupantKind === "folder" ? "Folder" : "File";
  return translate(
    `reason.folder.renameTargetOccupied.${direction}${kind}`,
    { from: facts.fromPath, to: facts.toPath },
  );
}

/**
 * Stable, localization-independent route from a plan item's reason to the
 * resolution entry the sidebar offers. Kept as one table so the planner-derived
 * row written right after planning and the row written at the end of a round
 * can never drift apart.
 */
export function plannerIssueCodeForReason(
  reason: string | undefined,
  folderRenameTargetOccupied?: FolderRenameTargetOccupiedV1,
): PendingIssue["issueCode"] {
  switch (reason) {
    case "reason.folder.anchored-folder-missing-local":
      return "anchored-folder-missing-local";
    case "reason.folder.anchored-folder-missing-remote":
      return "anchored-folder-missing-remote";
    case "reason.identityReplacement.ambiguous":
      return "identity-replacement-ambiguous";
    case "reason.folder.unanchored-shared-folder":
      return "unanchored-shared-folder";
    case "reason.folder.both-sides-moved":
      return "folder-location-choice";
    case "reason.folder.local-rename-evidence-conflict":
      return "local-rename-evidence-conflict";
    case "reason.folder.local-subtree-changed":
      return "local-subtree-changed";
    case "reason.folder.remote-subtree-changed":
      return "remote-subtree-changed";
    case "reason.folder.target-occupied":
      return "target-occupied";
    case "reason.folder.rename-target-occupied":
      return folderRenameTargetOccupied
        ? folderRenameTargetOccupiedIssueCode(folderRenameTargetOccupied)
        : undefined;
    case "reason.folder.parent-chain-incomplete":
      return "parent-chain-incomplete";
    case "reason.circuitBreaker.network":
      return "transfer-network";
    case "reason.circuitBreaker.remoteMoving":
      return "transfer-remote-moving";
    case "reason.file.scope-crossing":
    case "reason.folder.scope-crossing":
      return "scope-crossing";
    case "reason.oneWay.folderRetained":
      return "one-way-folder-retained";
    default:
      return undefined;
  }
}

/** One pending-issue row for a plan item that is not an executable action. */
export function buildPendingIssueFromPlanItem(
  item: SyncPlanItem,
  translate: Translate,
  now: number,
): PendingIssue {
  const targetOccupied = item.folderRenameTargetOccupied;
  const issueCode = plannerIssueCodeForReason(
    item.reason,
    targetOccupied,
  );
  return {
    path: item.path,
    actionType: item.type,
    ...(issueCode ? { issueCode } : {}),
    reason: targetOccupied
      ? folderRenameTargetOccupiedReason(targetOccupied, translate)
      : item.reason
        ? translate(item.reason)
        : translate("syncView.failure.local"),
    updatedAt: now,
    fileSize: item.local?.size ?? item.remote?.size,
    localHash: item.local?.hash,
    remoteETag: item.remote?.eTag,
    ...(item.type === SyncActionType.RetryLater
      ? { consecutiveFailures: 1 }
      : {}),
  };
}

/** Planner-derived issue routes pruned by the fresh plan's exact (path, code). */
export const PLANNER_DERIVED_PENDING_ISSUE_CODES: ReadonlySet<
  NonNullable<PendingIssue["issueCode"]>
> = new Set([
  "anchored-folder-missing-local",
  "anchored-folder-missing-remote",
  "identity-replacement-ambiguous",
  "unanchored-shared-folder",
  "folder-location-choice",
  "local-rename-evidence-conflict",
  "local-subtree-changed",
  "remote-subtree-changed",
  "target-occupied",
  "parent-chain-incomplete",
  "scope-crossing",
  ...FOLDER_RENAME_TARGET_OCCUPIED_ISSUE_CODES,
]);

/** 这些动作会落一条「待处理」行（计划项本身不是可执行动作的形态）。 */
export function isPendingIssueAction(type: SyncActionType): boolean {
  return type === SyncActionType.Upload
    || type === SyncActionType.Download
    || type === SyncActionType.CreateRemoteFolder
    || type === SyncActionType.CreateLocalFolder
    || type === SyncActionType.MoveRemoteFolder
    || type === SyncActionType.MoveLocalFolder
    || type === SyncActionType.DeleteRemoteFolder
    || type === SyncActionType.DeleteLocalFolder
    || type === SyncActionType.MoveLocalFile
    || type === SyncActionType.FolderDeferred
    || type === SyncActionType.DeleteRemote
    || type === SyncActionType.DeleteLocal
    || type === SyncActionType.RenameRemote
    || type === SyncActionType.SkipLargeFile
    || type === SyncActionType.SkipOneDriveInvalidName
    || type === SyncActionType.RetryLater;
}
