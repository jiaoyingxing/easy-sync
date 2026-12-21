/**
 * 提供方命名有效性策略（刀 7 7.5a）。
 *
 * 纯引擎侧策略：只判断一个名称能否被远端存储，不做 I/O，不依赖具体云端。
 * OneDrive 历史规则作为默认策略；WebDAV 当前沿用同一口径（零行为）。
 */

/** 名称不可存储的原因；字段与历史 OneDrive 实现保持同形。 */
export type RemoteNamingIssue =
  | { readonly kind: "char"; readonly char: string }
  | { readonly kind: "trailing-dot" }
  | { readonly kind: "trailing-space" }
  | { readonly kind: "control-char" };

/** 命名有效性策略；由提供方 `profile.naming` 或默认策略提供。 */
export interface RemoteNamingPolicy {
  describeInvalidName(name: string): RemoteNamingIssue | null;
}

/**
 * OneDrive / SharePoint 不接受的名称字符。即使 URL 正确 percent-encode
 * （`%3F`、`%23`…），服务端解码后仍会拒绝，因此该名称永远不能出现在远端。
 */
const INVALID_NAME_CHARACTERS = new Set([
  '"', "*", ":", "<", ">", "?", "/", "\\", "|",
]);

/** 按历史 OneDrive 规则返回第一个不可存储原因；可存储返回 null。 */
function findInvalidNameIssue(
  name: string,
): RemoteNamingIssue | null {
  for (const char of name) {
    if (INVALID_NAME_CHARACTERS.has(char)) return { kind: "char", char };
  }
  // Reserved: a name may not end with a dot or a space, and may not contain
  // ASCII control characters.
  if (name.endsWith(".")) return { kind: "trailing-dot" };
  if (name.endsWith(" ")) return { kind: "trailing-space" };
  // eslint-disable-next-line no-control-regex -- the class intentionally spans ASCII control characters (U+0000-U+001F, U+007F), which OneDrive forbids in item names
  if (/[\u0000-\u001f\u007f]/.test(name)) return { kind: "control-char" };
  return null;
}

/** 默认（OneDrive 历史口径）命名策略；冻结后不可被调用方改写。 */
export const DEFAULT_REMOTE_NAMING_POLICY: RemoteNamingPolicy = Object.freeze({
  describeInvalidName: findInvalidNameIssue,
});

/**
 * 历史函数名兼容导出；新代码用 `RemoteNamingPolicy.describeInvalidName`
 * 或 `DEFAULT_REMOTE_NAMING_POLICY`。
 */
export function findOneDriveInvalidNameIssue(
  name: string,
): RemoteNamingIssue | null {
  return findInvalidNameIssue(name);
}

/**
 * Split a cloud vault directory name into its URL path segment and logical
 * display name. Canonical directories use the display name as storage; legacy
 * directories were created with a literal percent-encoded folder name, so they
 * must be encoded a second time for the request path while the user-facing
 * name stays decoded. This is pure naming policy shared by the engine and
 * cloud adapters; it performs no I/O.
 */
export function resolveVaultDirectoryNaming(name: string): {
  storage: string;
  display: string;
} {
  try {
    const decoded = decodeURIComponent(name);
    if (decoded !== name && encodeURIComponent(decoded) === name) {
      return { storage: encodeURIComponent(name), display: decoded };
    }
  } catch {
    // Not percent-encoded: treat it as canonical.
  }
  return { storage: encodeURIComponent(name), display: name };
}
