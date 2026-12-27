/**
 * WebDAV provider 用户数据 mutation 的共用支撑（从 provider 抽出的同主题
 * 段落，控制单文件规模）：路径边界、版本令牌校验、危险动作前留底与移动编排。
 */
import type { DriveItem } from "../../sync/provider-types";
import { RemoteError, RemoteErrorType } from "../../remote/errors";
import type { WebDavClient, WebDavResourceStat } from "./webdav-client";
import { normalizeWebDavETag } from "./webdav-lock";
import { isWebDavControlPlanePath } from "./webdav-scope";
import { joinWebDavPath } from "./webdav-probe";
import type { WebDavRemoteSafetyStash } from "./webdav-provider";

/** 用户数据 mutation 必须持有复核过的版本令牌；缺失仍在发请求前拒绝。 */
export function requireWebDavMutationEtag(
  id: string,
  eTag: string | null | undefined,
): string {
  const normalized = normalizeWebDavETag(eTag) ?? "";
  if (normalized.length === 0) {
    throw new RemoteError(
      RemoteErrorType.PreconditionFailed,
      `WebDAV mutation requires a reviewed strong ETag: ${id}`,
      412,
      null,
      "webdav-mutation-requires-etag",
    );
  }
  return normalized;
}

/** 控制面（`.easy-sync/**`、scope 回退标记）与根集合不参与用户 mutation。 */
export function assertWebDavUserMutationPath(
  rootPath: string,
  id: string,
  operation: string,
): void {
  if (id === "/") {
    throw new RemoteError(
      RemoteErrorType.Conflict,
      `WebDAV ${operation} cannot target the root collection`,
      409,
      null,
      "webdav-root-immutable",
    );
  }
  const absolute = joinWebDavPath(rootPath, id);
  if (isWebDavControlPlanePath(rootPath, absolute)) {
    throw new RemoteError(
      RemoteErrorType.Conflict,
      `WebDAV ${operation} cannot touch the control plane: ${id}`,
      409,
      null,
      "webdav-control-plane-immutable",
    );
  }
}

interface WebDavStashSupportDeps {
  readonly client: WebDavClient;
  readonly stash: WebDavRemoteSafetyStash | null;
  readonly pathOf: (id: string) => string;
  readonly mapError: (id: string, error: unknown) => unknown;
}

/**
 * 危险动作前取远端旧内容并交给留底回调；远端已不存在返回 `"absent"`。
 * 留底回调未配置或失败时抛中性冲突错误，调用方必须放弃本次危险动作。
 */
export async function stashWebDavRemoteBeforeMutation(
  deps: WebDavStashSupportDeps,
  id: string,
  eTag: string | null | undefined,
  reason: "overwrite" | "delete" | "move-target",
): Promise<"absent" | "stashed"> {
  let backup: Awaited<ReturnType<WebDavClient["downloadForSafetyBackup"]>>;
  try {
    backup = await deps.client.downloadForSafetyBackup(deps.pathOf(id), eTag);
  } catch (error) {
    throw deps.mapError(id, error);
  }
  if (backup === null) return "absent";
  if (deps.stash === null) {
    throw new RemoteError(
      RemoteErrorType.Conflict,
      `WebDAV safety stash is not configured for ${id}`,
      409,
      null,
      "webdav-safety-stash-unavailable",
    );
  }
  try {
    await deps.stash({
      path: id,
      bytes: backup.bytes,
      eTag: backup.eTag,
      reason,
    });
  } catch (error) {
    throw new RemoteError(
      RemoteErrorType.Conflict,
      `WebDAV safety stash failed for ${id}: ${error instanceof Error ? error.message : String(error)}`,
      409,
      null,
      "webdav-safety-stash-failed",
    );
  }
  return "stashed";
}

/** 上传入口的统一身份判定：无 ETag 服务器上路径身份仍可证明已有文件要更新。 */
export function normalizeWebDavUploadTarget(
  eTag: string | undefined,
  driveItemId: string | undefined,
): { readonly eTag: string | undefined; readonly isUpdate: boolean } {
  const normalized = normalizeWebDavETag(eTag) ?? "";
  const isUpdate = normalized.length > 0
    || (driveItemId !== undefined && driveItemId.length > 0);
  return {
    eTag: normalized.length > 0 ? normalized : undefined,
    isUpdate,
  };
}

type WebDavUploadSafetyDeps = WebDavStashSupportDeps;

/**
 * 写入前的留底闸：
 * - 更新：未证明条件更新或配置了留底回调时先下载旧内容；目标缺失拒绝写。
 * - 新建：最弱服务器（无条件创建、无服务端 MOVE）是无条件 PUT；先 GET
 *   留底可能撞上的同名远端文件（没有则 absent），至少保留“做错能找回”。
 */
export async function prepareWebDavUploadSafety(
  deps: WebDavUploadSafetyDeps,
  targetId: string,
  eTag: string | undefined,
  isUpdate: boolean,
): Promise<void> {
  if (isUpdate) {
    if (
      deps.client.capabilities?.conditionalUpdate !== true
      || deps.stash !== null
    ) {
      const backup = await stashWebDavRemoteBeforeMutation(
        deps,
        targetId,
        eTag,
        "overwrite",
      );
      if (backup === "absent") {
        throw new RemoteError(
          RemoteErrorType.PreconditionFailed,
          `WebDAV update target is missing before write: ${targetId}`,
          412,
          null,
          "webdav-precondition-failed",
        );
      }
    }
    return;
  }
  if (
    deps.client.capabilities?.conditionalCreate !== true
    && deps.client.capabilities?.serverSideMove !== true
  ) {
    await stashWebDavRemoteBeforeMutation(deps, targetId, null, "overwrite");
  }
}

interface WebDavFileDeleteDeps extends WebDavStashSupportDeps {
  readonly queueIdentityRemoval: (id: string) => void;
}

/**
 * 文件删除的单一入口（provider 只做路径身份接线）：
 * - 已证明条件删除：复核 ETag 后直接条件 DELETE（锁策略由客户端复读校验）；
 * - best-effort：先 stat 复核仍是文件、ETag 未变，再留底并 best-effort DELETE；
 *   无 ETag 服务器允许空 ETag（仅条件删除未证明时）。
 */
export async function deleteWebDavFileItem(
  deps: WebDavFileDeleteDeps,
  id: string,
  matchTag: string | undefined,
): Promise<void> {
  const conditionalDelete = deps.client.capabilities?.conditionalDelete === true;
  let eTag: string;
  if (conditionalDelete) {
    eTag = requireWebDavMutationEtag(id, matchTag);
  } else {
    const current = await deps.client.stat(deps.pathOf(id));
    if (!current) {
      deps.queueIdentityRemoval(id);
      return;
    }
    if (current.kind !== "file") {
      throw new RemoteError(
        RemoteErrorType.Conflict,
        `WebDAV delete expected a file but found ${current.kind}: ${id}`,
        409,
        null,
        "webdav-source-kind-changed",
      );
    }
    const reviewed = normalizeWebDavETag(matchTag) ?? "";
    if (
      reviewed.length > 0
      && current.eTag !== null
      && current.eTag !== reviewed
    ) {
      throw new RemoteError(
        RemoteErrorType.PreconditionFailed,
        `WebDAV delete source ETag changed: ${id}`,
        412,
        null,
        "webdav-source-etag-changed",
      );
    }
    eTag = reviewed;
  }
  if (!conditionalDelete || deps.stash !== null) {
    const backup = await stashWebDavRemoteBeforeMutation(deps, id, eTag, "delete");
    if (backup === "absent") {
      deps.queueIdentityRemoval(id);
      return;
    }
  }
  await deps.client.deleteFile(deps.pathOf(id), {
    confirmed: true,
    ifMatch: eTag,
    allowBestEffort: true,
  });
}

/** 改名／移动的宿主回调（provider 私有状态与身份账本维护留在 provider）。 */
interface WebDavMoveSupportDeps {
  readonly client: WebDavClient;
  readonly clientPath: (id: string) => string;
  readonly assertUserPath: (id: string, operation: string) => void;
  readonly mapError: (id: string, error: unknown) => unknown;
  readonly requireEtag: (id: string, eTag: string) => string;
  readonly metadataAt: (id: string) => Promise<DriveItem | null>;
  readonly rebindIdentityOnMove: (fromId: string, toId: string) => Promise<void>;
  readonly queueIdentityMove: (fromId: string, toId: string) => void;
  readonly toDriveItem: (stat: WebDavResourceStat, id: string) => DriveItem;
}

/**
 * 共用的改名／移动执行器。
 *
 * 1. 源／目标都不得落在控制面；
 * 2. 只有探针已证明 MOVE 可用才发请求；有复核强 ETag 时随条件头发送；
 * 3. 轻量档（DECISIONS 2026-12-26.04）：非锁策略不再逐文件做移动前源 stat
 *    复核与移动后源消失回读，MOVE ＋ 目标回读即结算（32 文件改名 186 次
 *    请求）；锁策略仍须先 stat 证明源是文件并复核 ETag。
 * 4. Review 收口（2026-12-26）：路径身份下源可能在规划与执行之间被换成集合。
 *    非锁 best-effort 不额外预查源（保住省访问次数）；MOVE 已返回的目标类型
 *    与计划期望不符时，以 `webdav-source-kind-changed` 可见冲突拒绝结算——动作
 *    可能已发生但不静默，集合内容未被删除，下一轮按远端变化对账。
 */
export async function moveWebDavItem(
  deps: WebDavMoveSupportDeps,
  sourceId: string,
  targetId: string,
  eTag: string,
  operation: "rename" | "move",
  expectedKind?: "file" | "collection",
): Promise<DriveItem> {
  const { client } = deps;
  deps.assertUserPath(sourceId, operation);
  deps.assertUserPath(targetId, operation);
  const lockedStrategy = client.protocol?.updateStrategy === "lock";
  const hasReviewedETag = eTag.trim().length > 0;
  // 非锁策略下缺少 ETag（无 ETag 服务器）只在 MOVE 可用时走 best-effort；
  // 锁与没有 MOVE 证据的路径继续在发请求前拒绝。
  const reviewedETag = hasReviewedETag || lockedStrategy
    || client.protocol?.moveWorks !== true
    ? deps.requireEtag(sourceId, eTag)
    : "";
  if (sourceId === targetId) {
    const current = await deps.metadataAt(sourceId);
    if (!current) {
      throw new RemoteError(
        RemoteErrorType.NotFound,
        `WebDAV ${operation} source not found: ${sourceId}`,
        404,
        null,
        "http-404",
      );
    }
    return current;
  }

  let source: WebDavResourceStat | null = null;
  if (lockedStrategy) {
    try {
      source = await client.stat(deps.clientPath(sourceId));
    } catch (error) {
      throw deps.mapError(sourceId, error);
    }
    if (!source) {
      throw new RemoteError(
        RemoteErrorType.NotFound,
        `WebDAV ${operation} source not found: ${sourceId}`,
        404,
        null,
        "http-404",
      );
    }
    if (expectedKind !== undefined && source.kind !== expectedKind) {
      throw new RemoteError(
        RemoteErrorType.Conflict,
        `WebDAV ${operation} source kind changed (expected ${expectedKind}, got ${source.kind}): ${sourceId}`,
        409,
        null,
        "webdav-source-kind-changed",
      );
    }
    if (reviewedETag.length > 0 && source.eTag !== reviewedETag) {
      throw new RemoteError(
        RemoteErrorType.PreconditionFailed,
        `WebDAV ${operation} source ETag changed: ${sourceId}`,
        412,
        null,
        "webdav-source-etag-changed",
      );
    }
  }

  let target: WebDavResourceStat | null;
  try {
    target = await client.moveFile(
      deps.clientPath(sourceId),
      deps.clientPath(targetId),
      {
        ifMatch: reviewedETag,
        ...(source ? { kind: source.kind } : {}),
      },
    );
  } catch (error) {
    throw deps.mapError(targetId, error);
  }
  if (!target) {
    throw new RemoteError(
      RemoteErrorType.Conflict,
      `WebDAV ${operation} readback target missing: ${targetId}`,
      409,
      null,
      "webdav-move-readback",
    );
  }
  const plannedKind = expectedKind ?? source?.kind;
  if (plannedKind !== undefined && target.kind !== plannedKind) {
    throw new RemoteError(
      RemoteErrorType.Conflict,
      `WebDAV ${operation} readback kind differs from planned ${plannedKind} (got ${target.kind}): ${targetId}`,
      409,
      null,
      "webdav-source-kind-changed",
    );
  }
  await deps.rebindIdentityOnMove(sourceId, targetId);
  deps.queueIdentityMove(sourceId, targetId);
  return deps.toDriveItem(target, targetId);
}
