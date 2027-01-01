/**
 * 文本换行等价判定（单向同步计划用）。
 *
 * Obsidian 打开 CRLF 换行的笔记再切走时，会把磁盘文件改写成 LF；单向模式
 * 若把它当"本机修改"，会先留 LF 副本、再用云端 CRLF 还原原路径，下次打开
 * 又重复——每打开一次多一份副本。这里只在"本机内容与基线内容去掉换行风格
 * 差异后完全相同"时报告等价；内容或空白其余部分有任何变化都返回 false，
 * 仍走现役留副本/上传路径。
 *
 * 纯读取判定模块：不写状态、不落盘、不依赖编排器私有成员。
 */

import { sha256Hex } from "../crypto";
import { isTextFile } from "./base-content-cache";
import { PLAN_REASON } from "./plan-reason";
import {
  SyncActionType,
  type BaseFileEntry,
  type SyncPlanItem,
} from "./types";

/** Strict UTF-8 decode; null when the bytes are not valid text. */
export function decodeUtf8(content: ArrayBuffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch {
    return null;
  }
}

/** Preserve a leading UTF-8 BOM so BOM-bearing baselines compare byte-faithfully. */
function decodeUtf8WithBom(content: ArrayBuffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content);
  } catch {
    return null;
  }
}

/** 统一换行风格（CRLF/CR -> LF），与 merge-engine 的三方合并口径一致。 */
export function normalizeLineEndings(content: string): string {
  return content.replace(/\r\n?/g, "\n");
}

/** 本机文本字节与基线文本是否只差换行风格；非法 UTF-8 或 BOM 差异不判等价。 */
export function isLineEndingOnlyTextChange(
  localBytes: ArrayBuffer,
  baseText: string,
): boolean {
  const localText = decodeUtf8WithBom(localBytes);
  if (localText === null) return false;
  return normalizeLineEndings(localText) === normalizeLineEndings(baseText);
}

interface LineEndingEquivalenceFacts {
  baseEntries: readonly BaseFileEntry[];
  getBaseContent(path: string): Promise<string | undefined>;
  readLocalBytes(path: string): Promise<ArrayBuffer>;
}

/**
 * 在单向计划候选里找出"本机相对基线只有换行风格变化"的路径。
 *
 * 检查会被 applyOneWayLocalOnlyCopyPlan 当作本机修改的项：有基线且远端未变的
 * Upload、两端都变的 Conflict，以及云端已删而本机看似改过的
 * remoteDeletedLocalModified（仅换行差异应按未修改跟随云端删除）。读取前核对
 * 当前本机字节仍等于扫描事实；任何读取失败、缺基线内容、非文本扩展名、BOM 差异
 * 或非法 UTF-8 都不加入集合，调用方保持现役行为。
 */
export async function resolveLineEndingEquivalentPaths(
  items: readonly SyncPlanItem[],
  facts: LineEndingEquivalenceFacts,
): Promise<ReadonlySet<string>> {
  const basePaths = new Set(facts.baseEntries.map((entry) => entry.path));
  const equivalent = new Set<string>();
  for (const item of items) {
    if (!item.local) continue;
    const candidate = (
      item.type === SyncActionType.Upload
      && Boolean(item.remote)
      && Boolean(item.baseEtag)
    ) || (
      item.type === SyncActionType.Conflict
      && item.reason === PLAN_REASON.bothSidesModified
      && Boolean(item.remote)
    ) || (
      item.type === SyncActionType.Conflict
      && item.reason === PLAN_REASON.remoteDeletedLocalModified
      && !item.remote
    );
    if (!candidate || !isTextFile(item.path)) continue;
    if (!basePaths.has(item.path)) continue;
    let bytes: ArrayBuffer;
    let baseText: string | undefined;
    try {
      bytes = await facts.readLocalBytes(item.path);
      if (bytes.byteLength !== item.local.size) continue;
      if (await sha256Hex(bytes) !== item.local.hash) continue;
      baseText = await facts.getBaseContent(item.path);
    } catch {
      continue;
    }
    if (baseText === undefined) continue;
    if (isLineEndingOnlyTextChange(bytes, baseText)) {
      equivalent.add(item.path);
    }
  }
  return equivalent;
}
