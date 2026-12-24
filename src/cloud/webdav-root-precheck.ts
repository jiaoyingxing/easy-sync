/**
 * 保存 WebDAV 配置时的根目录只读预检（F4/S3）。
 *
 * 目的只有一个：**把「切过去点同步才发现」提前到「配置时就知道」**。
 *
 * 既有的标记判定（`decideWebDavScopeMarker`）本来就在，但只在同步引导时
 * 触发；这里把它前移一次，且**只读**——不写标记、不建目录、不改任何远端
 * 状态。真正的安全闸仍在同步引导里，这里只是让用户在保存那一刻就看见。
 *
 * 判定（用户 2026-11-23 拍板 Q2A：不做 B 档「接管已有内容」）：
 * - **自己以前用过**（标记在、身份与库名都对上）→ 静默放行；
 * - **全新且完整列表为空** → 静默放行；
 * - **完整列表里已有用户内容** → 当场拒绝，提示换一个空文件夹；
 * - **同一个库名但换了地址／账号** → 单独拒绝（`takeover-required`），提示
 *   恢复原配置或换空文件夹；**不提供「纳入对账」的同意通路**——那等于允许
 *   覆盖别人的文件夹内容；
 * - **被别的笔记库占用** → 当场拒绝，说明原因。
 *
 * 失败语义：预检本身出错（网络／服务器不支持 Depth 1／列表被截断）不再放行
 * 保存，而是归为 `unverifiable`。本轮不支持接管或完整合并已有内容，运行时
 * 没有可完成的确认出口；保存一个无法安全验证的根只会变成「已连接但每轮
 * 同步失败」。连接可用不等于可以安全接入。
 */
import type { WebDavTransport } from "../providers/webdav/webdav-probe";
import { WebDavClient } from "../providers/webdav/webdav-client";
import { WebDavClientScopeIo } from "../providers/webdav/webdav-scope-io";
import {
  buildWebDavScopeFields,
  buildWebDavScopeId,
  decideWebDavScopeMarker,
  isWebDavControlPlanePath,
  readWebDavScopeMarker, webDavScopeFieldsMatchCommittedScope,
} from "../providers/webdav/webdav-scope";
import { resolveRootPath } from "./cloud-connection-test";
import type { WebDavCloudCoordinatesV1 } from "./cloud-settings";

/** 预检结论。`allow` 之外的几种都要在保存处拦下并说明。 */
type WebDavRootPrecheckVerdict =
  /** 放行：自己的根、空根，或没有标记且根部经完整列表证实为空。 */
  | { readonly action: "allow"; readonly kind: "own" | "empty" }
  /** 拦下：完整列表里已经有用户内容。 */
  | {
    readonly action: "refuse";
    readonly kind: "existing-content";
    readonly entryCount: number;
  }
  /** 拦下：这块远端属于另一个笔记库。 */
  | { readonly action: "refuse"; readonly kind: "other-vault" }
  /** 拦下：同一个库名但换了地址／账号，本轮不提供接管确认。 */
  | { readonly action: "refuse"; readonly kind: "takeover-required" }
  /** 拦下：读取失败／非 207／列表不完整，无法确认根能否安全接入。 */
  | { readonly action: "refuse"; readonly kind: "unverifiable" };

interface WebDavRootPrecheckInput {
  readonly coordinates: WebDavCloudCoordinatesV1;
  readonly password: string;
  /** 本库名：与远端标记里的 `vaultName` 比对，判断「是不是自己以前用过」。 */
  readonly vaultName: string;
  readonly transport: WebDavTransport;
  /**
   * 本地已提交的同步 scope；用于区分「本机仓库改名」与「另一个库占用同一
   * 远端根」。调用方不传时按没有本地 scope 处理（同名不同库名仍拒绝）。
   */
  readonly localScope?: import("../sync/types").SyncScope | null;
}

/**
 * 跑一次只读预检。
 *
 * 不抛错：任何执行失败都退回 `unverifiable`，由保存处拦下。不能把「没读到」
 * 当成「空」或「已有内容」，也不允许再退回「照常保存」。
 */
export async function precheckWebDavRoot(
  input: WebDavRootPrecheckInput,
): Promise<WebDavRootPrecheckVerdict> {
  try {
    const rootPath = resolveRootPath(input.coordinates);
    const fields = await buildWebDavScopeFields({
      // endpoint 只给 origin：`resolveWebDavScopeEndpoint` 拒绝「endpoint 自带
      // 路径又同时给 rootPath」的组合，那是它的安全规则。
      endpoint: new URL(input.coordinates.url).origin,
      rootPath,
      username: input.coordinates.username,
    });
    const scopeId = await buildWebDavScopeId(fields);
    const client = new WebDavClient({
      endpoint: input.coordinates.url,
      rootPath,
      credentials: {
        username: input.coordinates.username,
        password: input.password,
      },
      transport: input.transport,
    });
    const io = new WebDavClientScopeIo(client);
    const localStateMatchesScope = webDavScopeFieldsMatchCommittedScope(
      fields,
      input.localScope ?? null,
    );

    // ① 标记在不在、是谁的。这是「自己以前用过」与「被别的库占用」的分水岭。
    const existing = await readWebDavScopeMarker(io, rootPath);
    const decision = decideWebDavScopeMarker(existing?.marker ?? null, {
      scopeId,
      vaultName: input.vaultName,
      localStatePresent: localStateMatchesScope,
      localStateMatchesScope,
    });
    if (decision.action === "accept") {
      return { action: "allow", kind: "own" };
    }
    // 同 scope 不同库名、且本地已提交 scope 正是这份根：本机仓库改名，
    // 沿用原绑定并放行。预检只读，不改远端标记。
    if (decision.action === "rename") {
      return { action: "allow", kind: "own" };
    }
    if (decision.action === "refuse") {
      return { action: "refuse", kind: "other-vault" };
    }
    // `takeover-required`（同一个库名、换了地址或账号）是旧配置的记录，
    // 不能冒充「已经有内容」，也不提供接管。
    if (decision.action === "takeover-required") {
      return { action: "refuse", kind: "takeover-required" };
    }

    // ② 没有标记：看根里有没有内容（控制面、集合自身与 EasySync 探针残留
    // 不算；网关自己的覆盖备份按普通内容处理）。
    const listing = await io.list(rootPath);
    if (listing.status !== 207) {
      return { action: "refuse", kind: "unverifiable" };
    }
    const entryCount = listing.entries.filter((entry) => {
      if (entry.path === rootPath) return false;
      try {
        return !isWebDavControlPlanePath(rootPath, entry.path);
      } catch {
        // 异常路径按用户内容处理，与 scope 初始化同一口径。
        return true;
      }
    }).length;
    // 列表被截断时不能证明「没有别的」，但也不能据此断言「已有内容」：
    // 这是无法验证，不是「已有内容」。
    if (listing.complete === false) {
      return { action: "refuse", kind: "unverifiable" };
    }
    if (entryCount > 0) {
      return { action: "refuse", kind: "existing-content", entryCount };
    }
    return { action: "allow", kind: "empty" };
  } catch {
    // 读不到结论就不保存：本轮没有可完成的确认出口，不能让用户停在
    // 「已连接但每轮失败」。
    return { action: "refuse", kind: "unverifiable" };
  }
}
