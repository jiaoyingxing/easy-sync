/**
 * Plan / pending virtual-window math (theme module).
 *
 * The view owns state, measurement and rendering; this module owns only the
 * pure window geometry plus the in-flow window shell: a viewport range and
 * pinned rows become bounded, non-overlapping ranges, and each range mounts
 * between spacers so a far pinned row never pulls the rows in between into the
 * DOM. Re-exported from `sync-view.ts` for the existing callers/tests.
 */
import type { PlanReviewItem } from "../sync/types";

export const SYNC_PLAN_VIRTUAL_OVERSCAN = 6;

export function buildSyncPlanVirtualOffsets(
  items: readonly Pick<PlanReviewItem, "reason">[],
  rowHeight: number,
  reasonRowHeight: number,
  /** Per-row extra height (windowed gray-directory owner rows). */
  extraHeights?: readonly number[],
): number[] {
  const safeRowHeight = Math.max(1, rowHeight);
  const safeReasonRowHeight = Math.max(safeRowHeight, reasonRowHeight);
  const offsets = [0];
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    offsets.push(
      offsets[offsets.length - 1]
      + (item.reason ? safeReasonRowHeight : safeRowHeight)
      + Math.max(0, extraHeights?.[index] ?? 0),
    );
  }
  return offsets;
}

export function buildSyncPlanVirtualWindow(input: Readonly<{
  offsets: readonly number[];
  listTop: number;
  viewportTop: number;
  viewportBottom: number;
  overscan?: number;
}>): { start: number; end: number; offset: number; totalHeight: number } {
  const itemCount = Math.max(0, input.offsets.length - 1);
  const overscan = Math.max(0, Math.trunc(input.overscan ?? SYNC_PLAN_VIRTUAL_OVERSCAN));
  const totalHeight = input.offsets[itemCount] ?? 0;
  const visibleTop = Math.max(0, input.viewportTop - input.listTop);
  const visibleBottom = Math.min(totalHeight, input.viewportBottom - input.listTop);
  if (itemCount === 0 || visibleBottom <= 0 || visibleTop >= totalHeight) {
    return { start: 0, end: 0, offset: 0, totalHeight };
  }
  let start = 0;
  let startUpper = itemCount;
  while (start < startUpper) {
    const middle = Math.floor((start + startUpper) / 2);
    if ((input.offsets[middle + 1] ?? totalHeight) <= visibleTop) {
      start = middle + 1;
    } else {
      startUpper = middle;
    }
  }
  let end = start;
  let endUpper = itemCount;
  while (end < endUpper) {
    const middle = Math.floor((end + endUpper) / 2);
    if ((input.offsets[middle] ?? 0) < visibleBottom) {
      end = middle + 1;
    } else {
      endUpper = middle;
    }
  }
  start = Math.max(0, start - overscan);
  end = Math.min(itemCount, end + overscan);
  return {
    start,
    end,
    offset: input.offsets[start] ?? 0,
    totalHeight,
  };
}

/** One contiguous slice of rows to mount inside the flow window. */
export interface SyncPlanVirtualRange {
  start: number;
  end: number;
}

/**
 * Expand a virtual window so every pinned row stays mounted *without* mounting
 * the rows between it and the viewport. Pinning is what keeps a settling
 * decision row on screen while the viewport moves; on a full rebuild it makes
 * the first mount contain that row instead of freezing an empty list.
 *
 * The old single min→max span mounted every intermediate row: a pinned row
 * 4,000 rows away from the visible window turned a 25-row DOM into thousands
 * of rows and could push the visible decision rows out of reach. The result is
 * a sorted list of non-overlapping ranges: the viewport window plus one
 * single-row range per pinned row outside it (adjacent ranges merge). An empty
 * viewport window yields just the pinned ranges, never a span from row 0.
 */
export function expandSyncPlanVirtualWindow(input: Readonly<{
  window: { start: number; end: number; offset: number };
  rowKeys: readonly string[];
  pinnedKeys: ReadonlySet<string>;
  offsets: readonly number[];
}>): { ranges: SyncPlanVirtualRange[] } {
  const ranges: SyncPlanVirtualRange[] = [];
  const add = (start: number, end: number): void => {
    if (end <= start) return;
    ranges.push({ start, end });
  };
  add(input.window.start, input.window.end);
  if (input.pinnedKeys.size > 0) {
    for (let index = 0; index < input.rowKeys.length; index += 1) {
      if (input.pinnedKeys.has(input.rowKeys[index])) add(index, index + 1);
    }
  }
  ranges.sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: SyncPlanVirtualRange[] = [];
  for (const range of ranges) {
    const previous = merged[merged.length - 1];
    if (previous && range.start <= previous.end) {
      previous.end = Math.max(previous.end, range.end);
    } else {
      merged.push({ start: range.start, end: range.end });
    }
  }
  return { ranges: merged };
}

/** Offsets for rows whose height is not uniform (a decision row grows when its
 *  body is expanded), so every slot has to carry its own measured height. */
export function buildSyncPlanMeasuredVirtualOffsets(
  heights: readonly number[],
): number[] {
  const offsets = [0];
  for (const height of heights) {
    offsets.push(offsets[offsets.length - 1] + Math.max(1, height));
  }
  return offsets;
}

/**
 * Mount the in-flow window shell for sorted, non-overlapping ranges: each
 * range gets its own top spacer and visible window; the spacers cover only the
 * unmounted height (including gaps between ranges), so their heights plus the
 * mounted rows always add up to the full list height.
 */
export function mountSyncPlanFlowWindow(
  virtualList: HTMLElement,
  ranges: readonly SyncPlanVirtualRange[],
  offsets: readonly number[],
): Array<{ range: SyncPlanVirtualRange; container: HTMLElement }> {
  const totalHeight = offsets[offsets.length - 1] ?? 0;
  const mounted: Array<{ range: SyncPlanVirtualRange; container: HTMLElement }> = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.end <= range.start) continue;
    const startOffset = offsets[range.start] ?? totalHeight;
    const endOffset = offsets[range.end] ?? totalHeight;
    const topSpacer = virtualList.createDiv("easy-sync-plan-virtual-spacer");
    topSpacer.style.height = `${Math.max(0, startOffset - cursor)}px`;
    const visible = virtualList.createDiv("easy-sync-plan-virtual-window");
    mounted.push({ range, container: visible });
    cursor = endOffset;
  }
  const bottomSpacer = virtualList.createDiv("easy-sync-plan-virtual-spacer");
  bottomSpacer.style.height = `${Math.max(0, totalHeight - cursor)}px`;
  return mounted;
}
