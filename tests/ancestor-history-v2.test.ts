import { describe, expect, it } from "vitest";
import { advanceAncestorHistoryV2 } from "../src/sync/ancestor-history-v2";
import { refreshedFileAnchor } from "../src/sync/recovery-anchor-v2";
import {
  ANCESTOR_HISTORY_RETENTION_MS,
  MAX_ANCESTOR_HISTORY_VERSIONS,
  type SyncAnchorV2,
} from "../src/sync/state-envelope-v2";
import type { RemoteNodeV2 } from "../src/sync/remote-index-v2";

const DAY = 24 * 60 * 60 * 1000;
const hash = (letter: string) => letter.repeat(64);

function prior(overrides: Partial<SyncAnchorV2> = {}): SyncAnchorV2 {
  return {
    anchorId: "file:a",
    remoteId: "a",
    lastPath: "Notes/a.md",
    contentHash: hash("a"),
    size: 10,
    remoteETag: "etag-a",
    ancestorHash: hash("a"),
    confirmedAt: 100,
    confirmedBy: "equal-read",
    ...overrides,
  };
}

describe("ancestor history", () => {
  it("records the previous confirmed baseline when content changes", () => {
    expect(advanceAncestorHistoryV2(prior(), hash("b"), 200)).toEqual([
      { hash: hash("a"), size: 10, at: 100 },
    ]);
  });

  it("does not record a stale ancestor that never matched the content", () => {
    expect(advanceAncestorHistoryV2(
      prior({ ancestorHash: hash("c") }),
      hash("b"),
      200,
    )).toBeUndefined();
  });

  it("keeps and prunes history when the content version is unchanged", () => {
    const old = Date.now() - 40 * DAY;
    const recent = Date.now() - DAY;
    expect(advanceAncestorHistoryV2(
      prior({
        previousAncestorHashes: [
          { hash: hash("b"), size: 11, at: recent },
          { hash: hash("c"), size: 12, at: old },
        ],
      }),
      hash("a"),
      Date.now(),
    )).toEqual([{ hash: hash("b"), size: 11, at: recent }]);
  });

  it("removes the current version from history on a revert", () => {
    const history = advanceAncestorHistoryV2(
      prior({
        contentHash: hash("b"),
        ancestorHash: hash("b"),
        confirmedAt: 300,
        previousAncestorHashes: [{ hash: hash("a"), size: 10, at: 100 }],
      }),
      hash("a"),
      400,
    );
    expect(history).toEqual([{ hash: hash("b"), size: 10, at: 300 }]);
  });

  it("caps history and keeps the newest versions", () => {
    const history = Array.from(
      { length: MAX_ANCESTOR_HISTORY_VERSIONS },
      (_, index) => ({
        hash: String.fromCharCode(98 + index).repeat(64),
        size: 10,
        at: 200 + index,
      }),
    );
    const next = advanceAncestorHistoryV2(
      prior({ previousAncestorHashes: history }),
      hash("z"),
      1000,
    );
    expect(next).toHaveLength(MAX_ANCESTOR_HISTORY_VERSIONS);
    expect(next?.[0]).toEqual({ hash: hash("i"), size: 10, at: 207 });
    expect(next?.some((entry) => entry.hash === hash("a"))).toBe(false);
    expect(next?.some((entry) => entry.hash === hash("z"))).toBe(false);
  });

  it("drops history older than the retention window", () => {
    const now = Date.now();
    const cutoff = now - ANCESTOR_HISTORY_RETENTION_MS - DAY;
    const recent = now - DAY;
    const next = advanceAncestorHistoryV2(
      prior({
        previousAncestorHashes: [
          { hash: hash("b"), size: 10, at: cutoff },
          { hash: hash("c"), size: 10, at: recent },
        ],
      }),
      hash("a"),
      now,
    );
    expect(next).toEqual([{ hash: hash("c"), size: 10, at: recent }]);
  });

  it("refreshes a recovery anchor with history and clears a stale baseline", () => {
    const remote: RemoteNodeV2 = {
      id: "a",
      parentId: "folder",
      name: "a.md",
      kind: "file",
      size: 20,
      mtime: 200,
      eTag: "etag-b",
      cTag: "ctag-b",
      contentHash: hash("b"),
    };
    const next = refreshedFileAnchor(prior(), remote, "Notes/a.md", hash("b"), 20, 200);
    expect(next).toMatchObject({
      contentHash: hash("b"),
      previousAncestorHashes: [{ hash: hash("a"), size: 10, at: 100 }],
    });
    expect(next.ancestorHash).toBeUndefined();
  });

  it("keeps the baseline when a recovery refresh does not change content", () => {
    const remote: RemoteNodeV2 = {
      id: "a",
      parentId: "folder",
      name: "a.md",
      kind: "file",
      size: 10,
      mtime: 200,
      eTag: "etag-a2",
      cTag: "ctag-a2",
      contentHash: hash("a"),
    };
    const next = refreshedFileAnchor(prior(), remote, "Notes/a.md", hash("a"), 10, 200);
    expect(next.ancestorHash).toBe(hash("a"));
    expect(next.previousAncestorHashes).toBeUndefined();
  });
});
