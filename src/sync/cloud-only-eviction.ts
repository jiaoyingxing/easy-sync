/**
 * 释放本地空间（「仅云端」）的资格判定与阈值常量。
 *
 * 这里只做纯判断，不删除任何东西：事务顺序（先写记录、再删本地）由调用方
 * 保证，因为那需要 Vault API 与宿主事件配合，属于 UI／执行层。
 *
 * 三条资格规则来自设计文档，每一条都能独立解释为什么必须存在：
 *
 * - **只开放 OneDrive**。WebDAV 路径即身份，一次整夹改名会让一批已释放文件
 *   变成「新远端文件」触发批量回下载，正好抵消释放的收益。
 * - **不开放宿主当作文档打开的 `.md`／`.canvas`／`.base`**。宿主的未解析链接
 *   在用户输入时会在原路径建一份新文件，对账随即清掉释放记录，下一轮就会把
 *   这份存根上传覆盖云端原文件；画布与数据库同理（它们由宿主自己的编辑器写回）。
 *   文件大小不再设下限：文件夹级标记负责聚合小文件带来的状态噪音。
 * - **排除点号段路径**。配置目录、插件自身存储、回收站都在这里，释放它们
 *   会让插件自己失去运行依据。
 */

import { isCloudOnlyEligiblePath } from "./cloud-only-records";

/**
 * Icon id for the「释放本地空间」menu entry.
 *
 * The user picked CloudUpload (2026-12-01). Current hosts ship that Lucide
 * glyph under its own name, so it is used directly rather than shadowed by a
 * self-registered copy: `getIcon` resolves bare names against the host's
 * Lucide table, which brings the correct 24-unit viewBox and the `fill:none /
 * stroke:currentColor` paint for free.
 *
 * `resolveCloudOnlyReleaseIconId` decides at runtime and only falls back to a
 * registered copy when the host genuinely lacks the glyph.
 */
export const CLOUD_ONLY_RELEASE_ICON_ID = "cloud-upload";

/** Id the fallback glyph is registered under, when the host lacks the real one. */
export const CLOUD_ONLY_FALLBACK_ICON_ID = "easy-sync-cloud-upload";

/**
 * Fallback glyph for hosts that do not ship `cloud-upload`.
 *
 * Two host facts force this exact shape (read out of the host bundle
 * 2026-12-01, `getIcon` / the custom-icon branch):
 *
 * 1. A custom icon gets a 100×100 viewBox and *nothing else*. The host sets
 *    only that one attribute on the wrapper `<svg>` before assigning the
 *    registered string as `innerHTML`, and innerHTML cannot change the
 *    wrapper's own attributes. A 24-unit Lucide path therefore renders at
 *    about a quarter size in the top-left corner.
 * 2. No default paint is applied. Lucide icons are built by the host's own
 *    constructor with `fill="none" stroke="currentColor"`; custom strings are
 *    not. Without them every path fills solid black and draws no stroke, which
 *    for an open outline reads as "no icon at all" — the exact field report
 *    this fallback answers (2026-12-01: "cloud-upload 无法渲染出来").
 *
 * So the fallback scales the 24-unit art into the 100-unit box and declares
 * its own paint. `stroke-width` is painted in the local coordinate system, so
 * 2 local units scale back to the same 2px an ordinary 24px Lucide icon draws.
 */
export const CLOUD_ONLY_RELEASE_ICON_SVG =
  '<g transform="scale(4.1667)" fill="none" stroke="currentColor" ' +
  'stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M12 13v8"/>' +
  '<path d="M5 16.75A7 7 0 1115.71 9h1.79a4.5 4.5 0 011.5 8.742"/>' +
  '<path d="m9 16 3-3 3 3"/>' +
  "</g>";

/**
 * Pick the icon id the release menu entry should use, registering a fallback
 * only when the host does not already ship the glyph.
 *
 * Both spellings are probed because the host reports its Lucide inventory
 * **prefixed**: `getIconIds()` maps every built-in name to `lucide-<name>`
 * (verified in the host bundle 2026-12-01), while `getIcon` accepts the bare
 * name. Checking only the bare form would miss every real host and register a
 * redundant fallback on all of them.
 *
 * Host calls are injected rather than imported so this stays a pure decision
 * the tests can drive, and so a test double or a narrow host without either
 * API still yields a usable id. When neither API is available the real Lucide
 * name is returned: on such a host the glyph resolves through `getIcon`'s
 * Lucide branch if it exists at all, and silently renders nothing if it does
 * not — a missing glyph, never a broken menu.
 */
export function resolveCloudOnlyReleaseIconId(host: {
  getIconIds?: () => string[];
  addIcon?: (id: string, svg: string) => void;
}): string {
  try {
    const ids = host.getIconIds?.();
    if (
      Array.isArray(ids) &&
      (ids.includes(CLOUD_ONLY_RELEASE_ICON_ID) ||
        ids.includes(`lucide-${CLOUD_ONLY_RELEASE_ICON_ID}`))
    ) {
      return CLOUD_ONLY_RELEASE_ICON_ID;
    }
  } catch {
    // A throwing probe says nothing about the glyph; fall through and register.
  }
  try {
    if (typeof host.addIcon === "function") {
      host.addIcon(CLOUD_ONLY_FALLBACK_ICON_ID, CLOUD_ONLY_RELEASE_ICON_SVG);
      return CLOUD_ONLY_FALLBACK_ICON_ID;
    }
  } catch {
    // Registration failed; the bare name is still the best available answer.
  }
  return CLOUD_ONLY_RELEASE_ICON_ID;
}

/**
 * 宿主会当作「文档」打开并在原路径写回的类型。
 *
 * 这不是按扩展名猜内容，而是按宿主的编辑能力划线：`.md` 有未解析链接新建、
 * `.canvas` 有画布编辑器、`.base` 有数据库编辑器。释放其中任何一个，宿主都
 * 可能在原路径重建一份新文件，而释放记录描述的旧内容还在云端——再上传就是
 * 用存根覆盖正本。新增宿主可编辑类型时，只在这一处补。
 */
const CLOUD_ONLY_DOCUMENT_EXTENSIONS = [".md", ".canvas", ".base"] as const;

/** True for a type the host opens as an editable document. */
export function isCloudOnlyDocumentPath(path: string): boolean {
  const lower = path.toLowerCase();
  return CLOUD_ONLY_DOCUMENT_EXTENSIONS.some((extension) =>
    lower.endsWith(extension));
}

/** 详情卡里尺寸开始显眼的第一档（橙色加粗）。 */
export const CLOUD_ONLY_DOWNLOAD_LARGE_BYTES = 50 * 1024 * 1024;

/** 尺寸进入红色加粗档的阈值。 */
export const CLOUD_ONLY_DOWNLOAD_VERY_LARGE_BYTES = 500 * 1024 * 1024;

type CloudOnlyEvictRejectionV1 =
  | "not-stable-identity"
  | "path-not-eligible"
  | "document-file"
  | "out-of-scope"
  | "no-committed-base"
  | "local-differs-from-base"
  | "remote-moved-since-base"
  | "already-released"
  | "records-unreadable"
  | "open-in-a-leaf"
  | "pending-work-on-path";


export interface CloudOnlyEvictFactsV1 {
  path: string;
  size: number;
  /**
   * Local content hash from the current scan. `undefined` means "not read
   * yet": the caller is doing a cheap pre-check (showing or hiding a menu
   * entry) and the byte comparison is deferred. The destructive action must
   * supply it — reading and hashing is the only way to know the local bytes
   * are the ones that already reached the cloud.
   */
  localHash: string | undefined;
  /** Provider keeps a stable item identity (OneDrive). */
  stableIdentity: boolean;
  /** Committed base for this exact path, when one exists. */
  baseHash: string | undefined;
  baseSize: number | undefined;
  /**
   * The file is outside the current device sync scope (folder exclusion,
   * default exclusions, or the large-file ceiling). Its absence from the
   * filtered remote index says nothing about the cloud copy, so the release
   * menu must name this reason instead of "cloud copy changed".
   */
  outsideSyncScope: boolean;
  /** Current remote version matches the committed base. */
  remoteMatchesBase: boolean;
  alreadyReleased: boolean;
  recordsUnreadable: boolean;
  openInLeaf: boolean;
  pendingWorkOnPath: boolean;
}

/**
 * Decide whether one file may be released right now.
 *
 * Order matters: the cheap, unambiguous refusals come first so a caller's
 * diagnostic names the most specific reason. Every rejection is a refusal to
 * act, never a partial release — the caller must not delete anything unless
 * this returns `{ ok: true }`.
 */
export function evaluateCloudOnlyEvictionV1(
  facts: CloudOnlyEvictFactsV1,
): { ok: true } | { ok: false; reason: CloudOnlyEvictRejectionV1 } {
  if (!facts.stableIdentity) return { ok: false, reason: "not-stable-identity" };
  if (!isCloudOnlyEligiblePath(facts.path)) {
    return { ok: false, reason: "path-not-eligible" };
  }
  // Scope comes before the cloud comparison: an excluded path is absent from
  // the filtered remote index by construction, and calling that "cloud copy
  // changed" would name a fact the plugin never observed.
  if (facts.outsideSyncScope) return { ok: false, reason: "out-of-scope" };
  // Releasing a document the host can rebuild at the same path is the one
  // shape that can overwrite the cloud original with a stub (see the module
  // header). Attachments have no such editor, so they are not affected.
  if (isCloudOnlyDocumentPath(facts.path)) {
    return { ok: false, reason: "document-file" };
  }
  if (facts.recordsUnreadable) return { ok: false, reason: "records-unreadable" };
  if (facts.alreadyReleased) return { ok: false, reason: "already-released" };
  if (facts.pendingWorkOnPath) return { ok: false, reason: "pending-work-on-path" };
  // An open file is being read right now; deleting it under the host's feet
  // leaves the leaf showing an unreadable document.
  if (facts.openInLeaf) return { ok: false, reason: "open-in-a-leaf" };
  if (facts.baseHash === undefined || facts.baseSize === undefined) {
    return { ok: false, reason: "no-committed-base" };
  }
  // Releasing means "the cloud copy is the good copy". If local bytes differ
  // from what was last synced, the local edits have not reached the cloud yet
  // and deleting them would lose them. An unread hash defers only the byte
  // comparison; the size check still runs because it costs nothing.
  if (facts.localHash !== undefined && facts.localHash !== facts.baseHash) {
    return { ok: false, reason: "local-differs-from-base" };
  }
  if (facts.size !== facts.baseSize) {
    return { ok: false, reason: "local-differs-from-base" };
  }
  // Same reasoning for the remote side: a newer cloud version means the pair
  // is not settled, and this device's record would describe stale facts.
  if (!facts.remoteMatchesBase) {
    return { ok: false, reason: "remote-moved-since-base" };
  }
  return { ok: true };
}

/**
 * How prominent the size should look when a person judges whether to download.
 *
 * Two tiers over the same thresholds the feature always used; the detail card
 * paints the size value accordingly. A non-finite size is "normal": a broken
 * number must not be painted as huge, and the transfer path re-checks the real
 * size before any bytes move.
 */
export function cloudOnlyDownloadSizeTier(
  size: number,
): "normal" | "large" | "very-large" {
  if (!Number.isFinite(size) || size < CLOUD_ONLY_DOWNLOAD_LARGE_BYTES) {
    return "normal";
  }
  return size >= CLOUD_ONLY_DOWNLOAD_VERY_LARGE_BYTES ? "very-large" : "large";
}
