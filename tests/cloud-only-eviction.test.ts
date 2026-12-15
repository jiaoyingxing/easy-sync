import { describe, expect, it, vi } from "vitest";
import {
  CLOUD_ONLY_DOWNLOAD_LARGE_BYTES,
  CLOUD_ONLY_DOWNLOAD_VERY_LARGE_BYTES,
  CLOUD_ONLY_FALLBACK_ICON_ID,
  CLOUD_ONLY_RELEASE_ICON_ID,
  CLOUD_ONLY_RELEASE_ICON_SVG,
  cloudOnlyDownloadSizeTier,
  evaluateCloudOnlyEvictionV1,
  isCloudOnlyDocumentPath,
  resolveCloudOnlyReleaseIconId,
  type CloudOnlyEvictFactsV1,
} from "../src/sync/cloud-only-eviction";

const MiB = 1024 * 1024;

function facts(overrides: Partial<CloudOnlyEvictFactsV1> = {}): CloudOnlyEvictFactsV1 {
  return {
    path: "attachments/report.pdf",
    size: 5 * MiB,
    localHash: "aa".repeat(32),
    stableIdentity: true,
    baseHash: "aa".repeat(32),
    baseSize: 5 * MiB,
    outsideSyncScope: false,
    remoteMatchesBase: true,
    alreadyReleased: false,
    recordsUnreadable: false,
    openInLeaf: false,
    pendingWorkOnPath: false,
    ...overrides,
  };
}

describe("cloud-only eviction eligibility", () => {
  it("allows a settled, large, unopened attachment", () => {
    expect(evaluateCloudOnlyEvictionV1(facts())).toEqual({ ok: true });
  });

  it("refuses every provider that cannot keep a stable identity", () => {
    // WebDAV's path-as-identity makes a folder rename look like a batch of new
    // remote files, which would re-download everything just released.
    expect(evaluateCloudOnlyEvictionV1(facts({ stableIdentity: false })))
      .toEqual({ ok: false, reason: "not-stable-identity" });
  });

  it("names the sync scope before the cloud comparison", () => {
    // A path outside the current scope is absent from the filtered remote
    // snapshot; calling that "cloud copy changed" would name an unobserved fact.
    expect(evaluateCloudOnlyEvictionV1(facts({
      outsideSyncScope: true,
      remoteMatchesBase: false,
    }))).toEqual({ ok: false, reason: "out-of-scope" });
  });

  it("refuses document types the host can rebuild and reserved locations", () => {
    // The host can create a new file at the released path (unresolved links,
    // canvas and base editors). That would let a stub overwrite the cloud copy.
    for (const path of ["notes/a.md", "boards/a.canvas", "tables/a.base"]) {
      expect(evaluateCloudOnlyEvictionV1(facts({ path })))
        .toEqual({ ok: false, reason: "document-file" });
      expect(isCloudOnlyDocumentPath(path)).toBe(true);
    }
    expect(isCloudOnlyDocumentPath("attachments/a.pdf")).toBe(false);
    expect(isCloudOnlyDocumentPath("notes/a.MD")).toBe(true);
    expect(evaluateCloudOnlyEvictionV1(
      facts({ path: ".obsidian/plugins/x/state/a.bin" }),
    )).toEqual({ ok: false, reason: "path-not-eligible" });
  });

  it("allows a tiny settled attachment", () => {
    // The 1 MiB floor is gone (2026-12-13): the folder mark absorbs the status
    // noise that the floor used to avoid, and the alignment gates still hold.
    expect(evaluateCloudOnlyEvictionV1(
      facts({ size: 512, baseSize: 512 }),
    )).toEqual({ ok: true });
  });

  it("refuses while the records themselves are unreadable", () => {
    // Releasing into an unreadable family would write a record that the next
    // load may discard, turning the file into a deletable absence.
    expect(evaluateCloudOnlyEvictionV1(facts({ recordsUnreadable: true })))
      .toEqual({ ok: false, reason: "records-unreadable" });
  });

  it("refuses an already released path and one with pending work", () => {
    expect(evaluateCloudOnlyEvictionV1(facts({ alreadyReleased: true })))
      .toEqual({ ok: false, reason: "already-released" });
    expect(evaluateCloudOnlyEvictionV1(facts({ pendingWorkOnPath: true })))
      .toEqual({ ok: false, reason: "pending-work-on-path" });
  });

  it("refuses a file the host is displaying", () => {
    expect(evaluateCloudOnlyEvictionV1(facts({ openInLeaf: true })))
      .toEqual({ ok: false, reason: "open-in-a-leaf" });
  });

  it("refuses without a committed base", () => {
    expect(evaluateCloudOnlyEvictionV1(facts({ baseHash: undefined })))
      .toEqual({ ok: false, reason: "no-committed-base" });
    expect(evaluateCloudOnlyEvictionV1(
      facts({ baseHash: undefined, baseSize: undefined }),
    )).toEqual({ ok: false, reason: "no-committed-base" });
  });

  it("refuses when local bytes differ from the last synced version", () => {
    // Local edits that never reached the cloud would be destroyed.
    expect(evaluateCloudOnlyEvictionV1(facts({ localHash: "bb".repeat(32) })))
      .toEqual({ ok: false, reason: "local-differs-from-base" });
    expect(evaluateCloudOnlyEvictionV1(facts({ size: 6 * MiB })))
      .toEqual({ ok: false, reason: "local-differs-from-base" });
  });

  it("refuses when the cloud copy moved since the last sync", () => {
    expect(evaluateCloudOnlyEvictionV1(facts({ remoteMatchesBase: false })))
      .toEqual({ ok: false, reason: "remote-moved-since-base" });
  });
});

describe("cloud-only download size tiers", () => {
  it("stays normal below the first threshold", () => {
    expect(cloudOnlyDownloadSizeTier(CLOUD_ONLY_DOWNLOAD_LARGE_BYTES - 1))
      .toBe("normal");
  });

  it("moves to the large tier at 50 MB and to red at 500 MB", () => {
    expect(cloudOnlyDownloadSizeTier(CLOUD_ONLY_DOWNLOAD_LARGE_BYTES))
      .toBe("large");
    expect(cloudOnlyDownloadSizeTier(CLOUD_ONLY_DOWNLOAD_VERY_LARGE_BYTES))
      .toBe("very-large");
  });

  it("treats a non-finite size as normal rather than as huge", () => {
    // A broken number must not be painted as a giant file; the transfer path
    // re-checks the real size before any bytes move.
    expect(cloudOnlyDownloadSizeTier(Number.NaN)).toBe("normal");
  });
});

describe("release menu icon resolution", () => {
  it("uses the host's own cloud-upload glyph when the host ships it", () => {
    // The host reports its Lucide inventory PREFIXED (`getIconIds()` maps each
    // built-in to `lucide-<name>`, verified in the host bundle), while
    // `getIcon` accepts the bare name. Probing only the bare form would miss
    // every real host and register a redundant fallback on all of them.
    const addIcon = vi.fn();
    expect(
      resolveCloudOnlyReleaseIconId({
        getIconIds: () => ["lucide-cloud-upload", "lucide-cloud"],
        addIcon,
      }),
    ).toBe("cloud-upload");
    expect(addIcon).not.toHaveBeenCalled();
  });

  it("also accepts an unprefixed match, for doubles that report it that way", () => {
    const addIcon = vi.fn();
    expect(
      resolveCloudOnlyReleaseIconId({
        getIconIds: () => ["cloud-upload"],
        addIcon,
      }),
    ).toBe("cloud-upload");
    expect(addIcon).not.toHaveBeenCalled();
  });

  it("registers the fallback only when the host lacks the glyph", () => {
    const registered: string[] = [];
    expect(
      resolveCloudOnlyReleaseIconId({
        getIconIds: () => ["lucide-cloud", "lucide-upload"],
        addIcon: (id) => { registered.push(id); },
      }),
    ).toBe(CLOUD_ONLY_FALLBACK_ICON_ID);
    expect(registered).toEqual([CLOUD_ONLY_FALLBACK_ICON_ID]);
  });

  it("survives a throwing probe and still returns a usable id", () => {
    expect(
      resolveCloudOnlyReleaseIconId({
        getIconIds: () => { throw new Error("narrow host"); },
        addIcon: () => undefined,
      }),
    ).toBe(CLOUD_ONLY_FALLBACK_ICON_ID);
    // No icon API at all: a missing glyph is acceptable, a broken menu is not.
    expect(resolveCloudOnlyReleaseIconId({})).toBe(CLOUD_ONLY_RELEASE_ICON_ID);
  });

  it("keeps the fallback glyph paint-complete for the host's 100-unit box", () => {
    // Custom icons are injected as innerHTML into a wrapper the host stamps
    // with `viewBox="0 0 100 100"` and nothing else — no fill, no stroke. A
    // bare 24-unit Lucide path therefore renders quarter-size and black, which
    // is why the icon was reported as invisible. The fallback must carry its
    // own scaling AND its own paint.
    expect(CLOUD_ONLY_RELEASE_ICON_SVG).toMatch(/scale\(4\.1667\)/);
    expect(CLOUD_ONLY_RELEASE_ICON_SVG).toMatch(/fill="none"/);
    expect(CLOUD_ONLY_RELEASE_ICON_SVG).toMatch(/stroke="currentColor"/);
    // 24 × 4.1667 ≈ 100: the art must fill the box the host provides.
    const scale = Number(/scale\(([\d.]+)\)/.exec(CLOUD_ONLY_RELEASE_ICON_SVG)![1]);
    expect(24 * scale).toBeGreaterThanOrEqual(99.9);
    expect(24 * scale).toBeLessThanOrEqual(100.1);
  });
});
