/**
 * WebDAV ETag 规范化（跨调度器与 provider 的纯策略）。
 *
 * RFC 4918 的 `getetag` 与 HTTP `ETag` 头理论上都带双引号；部分服务器的
 * PROPFIND 返回不带引号、PUT 响应头却带引号。若写成功直接用响应头结算、
 * 下一轮 PROPFIND 读回不带引号，就会被误判为远端变化并反复下载覆盖；
 * 旧版本持久化在基线/锚点里的无引号值也要在比较与请求侧按同一形式看。
 * 弱 ETag 保持 `W/` 前缀，空白和空串视为无 ETag。
 */
export function normalizeWebDavETag(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.startsWith("W/") || trimmed.startsWith("w/")) {
    const rest = trimmed.slice(2).trim();
    const quoted = rest.startsWith('"') && rest.endsWith('"') ? rest : `"${rest}"`;
    return `W/${quoted}`;
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed;
  return `"${trimmed}"`;
}
