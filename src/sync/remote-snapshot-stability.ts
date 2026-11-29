/**
 * Cursorless complete-snapshot stability (WebDAV V2 recovery, 2026-11-29).
 *
 * OneDrive proves "the remote tree did not change while recovery evidence was
 * collected" with a delta cursor: a second delta from the first scan's
 * `deltaLink` must return no items. WebDAV has no cursor, so the equivalent
 * proof is two complete scans whose live facts are identical.
 *
 * The comparison is fact-based (identity, parent, kind, size, eTag/cTag) and
 * intentionally ignores `lastModifiedDateTime`: servers may bump timestamps
 * without a content change, and a false "changed" would make recovery defer
 * forever. Missing facts never equal present facts — an eTag that disappears
 * between scans counts as a change.
 */
import type { DriveItem } from "../onedrive/types";

/**
 * Number of items whose live facts differ between two complete snapshots.
 * Zero means the two scans are interchangeable as one stability proof.
 */
export function countChangedRemoteSnapshotItems(
  before: readonly DriveItem[],
  after: readonly DriveItem[],
): number {
  const left = liveItemsById(before);
  const right = liveItemsById(after);
  let changed = 0;
  for (const [id, signature] of left) {
    const current = right.get(id);
    if (current === undefined || current !== signature) changed += 1;
  }
  for (const id of right.keys()) {
    if (!left.has(id)) changed += 1;
  }
  return changed;
}

function liveItemsById(items: readonly DriveItem[]): Map<string, string> {
  const latest = new Map<string, DriveItem>();
  for (const item of items) latest.set(item.id, item);
  const result = new Map<string, string>();
  for (const [id, item] of latest) {
    if (item.deleted || (!item.file && !item.folder)) continue;
    result.set(id, signatureOf(item));
  }
  return result;
}

function signatureOf(item: DriveItem): string {
  return JSON.stringify([
    item.name,
    item.parentReference?.id ?? null,
    item.folder ? "folder" : "file",
    item.size ?? null,
    item.eTag ?? null,
    item.cTag ?? null,
  ]);
}
