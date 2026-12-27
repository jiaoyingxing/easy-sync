/**
 * 轻量档自动冲突处理（DECISIONS 2026-12-26.04 S5）。
 *
 * 只在 provider 明确声明 `automaticConflictHandling: "keep-both"` 时启用
 * （当前为 WebDAV 默认档；OneDrive 不声明，行为零变化）。返回 null 表示
 * 本次条件不满足或执行失败，交回既有「挂起为待用户处理」路径（不静默失败）。
 *
 * 从执行器抽到独立模块以控制 `sync-executor.ts` 的存量规模；所有状态读写、
 * 守卫与持久化动作仍通过传入的宿主（真实 SyncExecutor）完成。
 */
import { AuthError, AuthErrorType } from "../auth/types";
import { sha256Hex } from "../crypto";
import { getConfigDir } from "../obsidian-compat";
import { RemoteError, RemoteErrorType } from "../remote/errors";
import { MutationNotAppliedError } from "./executor-errors";
import type { ExecutionMetrics } from "./executor-metrics";
import { PLAN_REASON } from "./plan-reason";
import { isExcludedFromConflictCopyPath } from "./sync-direction";
import type {
  MutationCheckpointV1,
  MutationIntentV1,
  SyncPlanItem,
  LocalFileEntry,
  RemoteFileEntry,
} from "./types";
import type { SyncResult } from "./sync-executor";
import type { UploadResult } from "./provider-types";
import { SyncActionType } from "./types";
import type { SyncProviderV2 } from "./sync-provider";

interface AutomaticConflictResult {
  executed: boolean;
  mutationApplied?: boolean;
  resolvedConflict?: boolean;
  completionActionType?: SyncActionType;
  completionReason?: string;
}

interface LocalInspectionView {
  readonly status: string;
}

interface ConflictCallbacks {
  readonly onFileProgress?: (downloaded: number, total: number) => void;
}

interface AutomaticConflictHost {
  readonly provider: Pick<
    SyncProviderV2,
    "profile" | "uploadFile" | "deleteItem" | "downloadFile"
  >;
  readonly vaultName: string;
  readonly state: {
    cacheBaseContent(path: string, content: string | ArrayBuffer): void;
  };
  readonly scanner: {
    readonly vault: {
      readonly configDir: string;
      readonly adapter: {
        readBinary(path: string): Promise<ArrayBuffer>;
      };
    };
  };
  readonly syncDirection: string;
  readonly diag?: { warn(category: string, message: string, detail?: unknown): void };
  t(key: string, params?: Record<string, string | number>): string;
  notice(key: string, params?: Record<string, string | number>): void;
  inspectLocalPath(path: string): Promise<LocalInspectionView | null>;
  inspectRemotePath(path: string): Promise<RemoteFileEntry | undefined>;
  localExpectationMatches(
    expected: LocalFileEntry | undefined,
    current: LocalInspectionView,
  ): boolean;
  writeVaultCopy(input: {
    path: string;
    label: string;
    changedAt: number;
    operationEpoch: number;
    kind: string;
    matches: (bytes: ArrayBuffer) => Promise<boolean>;
    loadBytes: () => Promise<ArrayBuffer>;
  }): Promise<string | null>;
  bytesMatchRemoteVersion(bytes: ArrayBuffer, remote: RemoteFileEntry): Promise<boolean>;
  downloadConflictCloudVersion(
    path: string,
    remote: RemoteFileEntry,
    operationEpoch: number,
  ): Promise<ArrayBuffer>;
  trackTransfer<T>(
    direction: "upload" | "download",
    onProgress: ((current: number, total: number) => void) | undefined,
    transfer: (report: (current: number, total: number) => void) => Promise<T>,
  ): Promise<T>;
  withDecisionToken(item: SyncPlanItem): SyncPlanItem;
  createSideMutationIntent(
    item: SyncPlanItem,
    action: MutationIntentV1["action"],
  ): MutationIntentV1;
  runDurableSideMutation(
    intent: MutationIntentV1,
    operationEpoch: number,
    mutate: () => Promise<MutationCheckpointV1>,
  ): Promise<boolean>;
  toUploadedRemoteEntry(
    path: string,
    local: LocalFileEntry,
    uploadResult: UploadResult,
    knownParentId?: string,
  ): RemoteFileEntry;
  countPlanItemProgress(
    result: SyncResult,
    item: SyncPlanItem,
    counter: "uploaded" | "downloaded" | "deleted" | "foldersCreated"
      | "foldersMoved" | "foldersDeleted" | "filesMoved",
  ): void;
}

function isAuthFailure(error: unknown): boolean {
  if (error instanceof RemoteError && error.type === RemoteErrorType.AuthExpired) return true;
  return error instanceof AuthError && error.type !== AuthErrorType.NetworkError;
}

function emptyCheckpoint(): MutationCheckpointV1 {
  return {
    baseUpserts: [],
    baseRemovals: [],
    remoteUpserts: [],
    remoteDeletes: [],
    pendingConflictRemovals: [],
    pendingDeleteRemovals: [],
  };
}

export async function tryAutomaticConflictResolution(
  host: AutomaticConflictHost,
  item: SyncPlanItem,
  result: SyncResult,
  metrics: ExecutionMetrics,
  callbacks: ConflictCallbacks,
  operationEpoch: number,
): Promise<AutomaticConflictResult | null> {
  if (host.provider.profile.automaticConflictHandling !== "keep-both") return null;
  // S5 只简化普通双向路径；单向、受管配置、社区插件与自同步排除块保持
  // 既有计划／人工出口（与手动「保留两份」的入口守卫一致）。
  if (host.syncDirection !== "two-way") return null;
  if (isExcludedFromConflictCopyPath(item.path, getConfigDir(host.scanner.vault))) {
    return null;
  }
  if (item.identityMovedTo) return null;
  if (
    item.reason !== PLAN_REASON.bothSidesModified
    && item.reason !== PLAN_REASON.newFileBothSides
    && item.reason !== PLAN_REASON.localDeletedRemoteModified
    && item.reason !== PLAN_REASON.remoteDeletedLocalModified
  ) return null;
  if (item.local && item.remote) {
    return await tryAutomaticKeepBothConflict(
      host,
      item,
      result,
      metrics,
      callbacks,
      operationEpoch,
    );
  }
  if (!item.local && item.remote) {
    return await tryAutomaticDeleteRemoteAfterLocalDelete(
      host,
      item,
      result,
      operationEpoch,
    );
  }
  if (item.local && !item.remote) {
    return await tryAutomaticUploadAfterRemoteDelete(
      host,
      item,
      result,
      metrics,
      callbacks,
      operationEpoch,
    );
  }
  return null;
}

/** 两边都有内容：云端版落成同目录「冲突副本」，本机版上传接管原路径。 */
async function tryAutomaticKeepBothConflict(
  host: AutomaticConflictHost,
  item: SyncPlanItem,
  result: SyncResult,
  metrics: ExecutionMetrics,
  callbacks: ConflictCallbacks,
  operationEpoch: number,
): Promise<AutomaticConflictResult | null> {
  const local = item.local!;
  const remote = item.remote!;
  try {
    const localBefore = await host.inspectLocalPath(item.path);
    if (
      !localBefore
      || localBefore.status === "uncertain"
      || !host.localExpectationMatches(local, localBefore)
    ) return null;
    const remoteBefore = await host.inspectRemotePath(item.path);
    if (
      !remoteBefore
      || remoteBefore.driveId !== remote.driveId
      || remoteBefore.eTag !== remote.eTag
    ) return null;
    const content = await host.scanner.vault.adapter.readBinary(item.path);
    if (
      content.byteLength !== local.size
      || await sha256Hex(content) !== local.hash
    ) return null;

    const copyPath = await host.writeVaultCopy({
      path: item.path,
      label: host.t("syncView.conflict.cloudCopyLabel"),
      changedAt: Number.isFinite(remote.mtime) && remote.mtime > 0
        ? remote.mtime
        : Date.now(),
      operationEpoch,
      kind: "Conflict copy",
      matches: (bytes) => host.bytesMatchRemoteVersion(bytes, remote),
      loadBytes: () => host.downloadConflictCloudVersion(
        item.path,
        remote,
        operationEpoch,
      ),
    });
    if (!copyPath) return { executed: false };
    const localAfterCopy = await host.inspectLocalPath(item.path);
    if (
      !localAfterCopy
      || localAfterCopy.status === "uncertain"
      || !host.localExpectationMatches(local, localAfterCopy)
    ) return null;

    const queued = host.withDecisionToken(item);
    const intent = host.createSideMutationIntent(queued, "upload");
    const committed = await host.runDurableSideMutation(
      intent,
      operationEpoch,
      async () => {
        const localBeforeUpload = await host.inspectLocalPath(item.path);
        if (
          !localBeforeUpload
          || localBeforeUpload.status === "uncertain"
          || !host.localExpectationMatches(local, localBeforeUpload)
        ) {
          throw new MutationNotAppliedError(
            new Error(`Local version changed before automatic keep-both: ${item.path}`),
          );
        }
        const uploadResult = await host.trackTransfer(
          "upload",
          callbacks.onFileProgress,
          (report) => host.provider.uploadFile(
            host.vaultName,
            item.path,
            content,
            report,
            remote.eTag,
            remote.driveId,
          ),
        );
        const checkpoint = emptyCheckpoint();
        checkpoint.baseUpserts.push({
          path: item.path,
          hash: local.hash,
          size: local.size,
          eTag: uploadResult.eTag ?? "",
        });
        host.state.cacheBaseContent(item.path, content);
        checkpoint.remoteUpserts.push(host.toUploadedRemoteEntry(
          item.path,
          local,
          uploadResult,
          remote.parentId,
        ));
        checkpoint.pendingConflictRemovals.push(item.path);
        return checkpoint;
      },
    );
    if (!committed) return { executed: false };
    host.countPlanItemProgress(result, item, "uploaded");
    metrics.uploadBytes += local.size;
    host.notice("notice.conflict.keptBoth", { path: copyPath });
    return {
      executed: true,
      resolvedConflict: true,
      mutationApplied: true,
      completionActionType: SyncActionType.Upload,
      completionReason: host.t("notice.conflict.keptBoth", { path: copyPath }),
    };
  } catch (error) {
    if (isAuthFailure(error)) throw error;
    host.diag?.warn(
      "execute",
      `automatic keep-both degraded to manual conflict — ${item.path}`,
      error,
    );
    return null;
  }
}

/**
 * 本机删了、云端又改了：先由 provider 把远端旧内容留底（本机归档），
 * 再删除远端；留底失败则整笔不写、落回待处理冲突。
 */
async function tryAutomaticDeleteRemoteAfterLocalDelete(
  host: AutomaticConflictHost,
  item: SyncPlanItem,
  result: SyncResult,
  operationEpoch: number,
): Promise<AutomaticConflictResult | null> {
  const remote = item.remote!;
  try {
    const local = await host.inspectLocalPath(item.path);
    if (
      !local
      || local.status === "uncertain"
      || !host.localExpectationMatches(undefined, local)
    ) return null;
    const remoteBefore = await host.inspectRemotePath(item.path);
    if (
      !remoteBefore
      || remoteBefore.driveId !== remote.driveId
      || remoteBefore.eTag !== remote.eTag
    ) return null;
    const queued = host.withDecisionToken(item);
    const intent = host.createSideMutationIntent(queued, "deleteRemote");
    const committed = await host.runDurableSideMutation(
      intent,
      operationEpoch,
      async () => {
        const current = await host.inspectRemotePath(item.path);
        if (
          !current
          || current.driveId !== remote.driveId
          || current.eTag !== remote.eTag
        ) {
          throw new MutationNotAppliedError(
            new Error(`Remote version changed before automatic delete: ${item.path}`),
          );
        }
        await host.provider.deleteItem(
          host.vaultName,
          item.path,
          remote.eTag,
          remote.driveId,
          "file",
        );
        const checkpoint = emptyCheckpoint();
        checkpoint.baseRemovals.push(item.path);
        checkpoint.remoteDeletes.push(item.path);
        checkpoint.pendingConflictRemovals.push(item.path);
        return checkpoint;
      },
    );
    if (!committed) return { executed: false };
    host.countPlanItemProgress(result, item, "deleted");
    return {
      executed: true,
      resolvedConflict: true,
      mutationApplied: true,
      completionActionType: SyncActionType.DeleteRemote,
      completionReason: host.t("reason.localDeletedRemoteModified"),
    };
  } catch (error) {
    if (isAuthFailure(error)) throw error;
    host.diag?.warn(
      "execute",
      `automatic delete after local delete degraded to manual conflict — ${item.path}`,
      error,
    );
    return null;
  }
}

/** 云端删了、本机又改了：保留本机版并重新上传到云端原路径。 */
async function tryAutomaticUploadAfterRemoteDelete(
  host: AutomaticConflictHost,
  item: SyncPlanItem,
  result: SyncResult,
  metrics: ExecutionMetrics,
  callbacks: ConflictCallbacks,
  operationEpoch: number,
): Promise<AutomaticConflictResult | null> {
  const local = item.local!;
  try {
    const remote = await host.inspectRemotePath(item.path);
    if (remote) return null;
    const localBefore = await host.inspectLocalPath(item.path);
    if (
      !localBefore
      || localBefore.status === "uncertain"
      || !host.localExpectationMatches(local, localBefore)
    ) return null;
    const content = await host.scanner.vault.adapter.readBinary(item.path);
    if (
      content.byteLength !== local.size
      || await sha256Hex(content) !== local.hash
    ) return null;
    const queued = host.withDecisionToken(item);
    const intent = host.createSideMutationIntent(queued, "upload");
    const committed = await host.runDurableSideMutation(
      intent,
      operationEpoch,
      async () => {
        const localBeforeUpload = await host.inspectLocalPath(item.path);
        if (
          !localBeforeUpload
          || localBeforeUpload.status === "uncertain"
          || !host.localExpectationMatches(local, localBeforeUpload)
        ) {
          throw new MutationNotAppliedError(
            new Error(`Local version changed before automatic upload: ${item.path}`),
          );
        }
        const uploadResult = await host.trackTransfer(
          "upload",
          callbacks.onFileProgress,
          (report) => host.provider.uploadFile(
            host.vaultName,
            item.path,
            content,
            report,
          ),
        );
        const checkpoint = emptyCheckpoint();
        checkpoint.baseUpserts.push({
          path: item.path,
          hash: local.hash,
          size: local.size,
          eTag: uploadResult.eTag ?? "",
        });
        host.state.cacheBaseContent(item.path, content);
        checkpoint.remoteUpserts.push(host.toUploadedRemoteEntry(
          item.path,
          local,
          uploadResult,
        ));
        checkpoint.pendingConflictRemovals.push(item.path);
        return checkpoint;
      },
    );
    if (!committed) return { executed: false };
    host.countPlanItemProgress(result, item, "uploaded");
    metrics.uploadBytes += local.size;
    return {
      executed: true,
      resolvedConflict: true,
      mutationApplied: true,
      completionActionType: SyncActionType.Upload,
      completionReason: host.t("reason.remoteDeletedLocalModified"),
    };
  } catch (error) {
    if (isAuthFailure(error)) throw error;
    host.diag?.warn(
      "execute",
      `automatic upload after remote delete degraded to manual conflict — ${item.path}`,
      error,
    );
    return null;
  }
}
