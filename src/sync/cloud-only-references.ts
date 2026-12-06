/**
 * Reference counting for released ("仅云端") files.
 *
 * A released file has no local bytes, so every link to it is an *unresolved*
 * link: `metadataCache.resolvedLinks` only lists targets that exist in the
 * Vault, and a released file by definition does not. Counting resolved links
 * alone therefore always returns 0 — the bug this module exists to fix.
 *
 * `unresolvedLinks` keeps the linkpaths as written, so matching mirrors the
 * host's own resolution (`MetadataCache.getLinkpathDest`) closely enough to
 * avoid inventing references:
 * - both links and embeds land in these indexes, so an embedded attachment
 *   counts as a reference;
 * - a link without an extension only ever resolves as `.md`, never by guessing
 *   a non-Markdown extension;
 * - a path-form link matches the Vault path exactly, or as a path suffix (the
 *   host's fallback), while a bare filename matches by name.
 */

/** Shape of the two link indexes the host exposes. */
interface MetadataLinkIndexFacts {
  resolvedLinks?: Record<string, Record<string, number>> | null;
  unresolvedLinks?: Record<string, Record<string, number>> | null;
}

/**
 * Count distinct notes that reference `path`.
 *
 * Returns `undefined` — "unknown" — when either index is missing: with only
 * `resolvedLinks` the answer would be a fabricated 0, and the detail card
 * states unknown rather than pretending the cache answered.
 *
 * The count is per source note, not per link: a note that embeds the same file
 * twice still counts once, matching the wording "N 篇笔记引用它".
 */
export function countReferencesToMissingPath(
  cache: MetadataLinkIndexFacts | null | undefined,
  path: string,
): number | undefined {
  const resolved = cache?.resolvedLinks;
  const unresolved = cache?.unresolvedLinks;
  // Both indexes are needed: the first covers a path that reappeared locally,
  // the second is the only one that can see a released (absent) target.
  if (!resolved || !unresolved) return undefined;

  const target = normalizeVaultPath(path).toLowerCase();
  if (!target) return 0;
  const sources = new Set<string>();

  for (const [sourcePath, targets] of Object.entries(resolved)) {
    if (sourcePath === path) continue;
    if (
      targets
      && Object.prototype.hasOwnProperty.call(targets, path)
    ) {
      sources.add(sourcePath);
    }
  }

  for (const [sourcePath, targets] of Object.entries(unresolved)) {
    if (sourcePath === path || sources.has(sourcePath) || !targets) continue;
    for (const linkpath of Object.keys(targets)) {
      if (linkpathReferences(sourcePath, linkpath, target)) {
        sources.add(sourcePath);
        break;
      }
    }
  }

  return sources.size;
}

/**
 * Would this linkpath resolve to `target` if the released file were present?
 * `target` is already lowercased; host path comparison is case-insensitive.
 */
function linkpathReferences(
  sourcePath: string,
  linkpath: string,
  target: string,
): boolean {
  const link = normalizeLinkpath(linkpath);
  if (!link) return false;
  const linkLower = link.toLowerCase();
  const targetName = baseName(target);

  // The host looks candidates up by filename, appending `.md` only when the
  // link has no extension. It never guesses e.g. `.pdf`.
  const linkName = baseName(linkLower);
  const resolvedName = linkName.includes(".") ? linkName : `${linkName}.md`;
  if (resolvedName !== targetName) return false;

  if (linkLower === target) return true;
  // An absolute link is exact-only in the host (no suffix fallback).
  if (linkLower.startsWith("/")) {
    return linkLower.slice(1) === target;
  }
  if (linkLower.startsWith("./") || linkLower.startsWith("../")) {
    return normalizeVaultPath(
      `${parentPath(sourcePath)}/${linkLower}`,
    ).toLowerCase() === target;
  }
  if (!linkLower.includes("/")) return true;
  // Path-form links fall back to a suffix match; the host prefers candidates
  // under the source folder, but with the only remaining candidate absent the
  // suffix is enough to know this link pointed at it.
  return target.endsWith(linkLower);
}

/** Drop alias and heading/block subpath from a linkpath. */
function normalizeLinkpath(linkpath: string): string {
  let value = linkpath.trim();
  const alias = value.indexOf("|");
  if (alias !== -1) value = value.slice(0, alias);
  const subpath = value.indexOf("#");
  if (subpath !== -1) value = value.slice(0, subpath);
  return value;
}

/** Collapse `.`/`..` segments; vault paths never start with a slash. */
function normalizeVaultPath(path: string): string {
  const segments: string[] = [];
  for (const segment of path.replace(/^\/+/, "").split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join("/");
}

function baseName(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? path : path.slice(slash + 1);
}

function parentPath(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}
