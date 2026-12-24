/**
 * WebDAV 绝对路径的纯规范化核（零 I/O、零错误类型）。
 *
 * `\` → `/`、丢弃空段、去前导／尾随 `/`；`.`／`..` 段不可规范化，返回 null。
 * 空路径与根路径都归为 `/`。调用方决定如何把 null 报成自己的配置错误
 * （probe → `WebDavProbeConfigError`，scope → `WebDavScopeConfigError`）；
 * 百分号解码的严格性差异（scope/探针端点解码拒绝非法编码与段内分隔符，
 * probe 的 `decodeWebDavPathname` 保留原段）不在这里，由各自入口继续持有。
 */
export function normalizeWebDavPathSyntax(path: string): string | null {
  const segments = path.replace(/\\/g, "/").split("/");
  const normalized: string[] = [];
  for (const segment of segments) {
    if (segment.length === 0) continue;
    if (segment === "." || segment === "..") return null;
    normalized.push(segment);
  }
  return normalized.length === 0 ? "/" : `/${normalized.join("/")}`;
}
