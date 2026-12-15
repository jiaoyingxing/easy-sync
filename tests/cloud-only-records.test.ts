import { describe, expect, it } from "vitest";
import {
  CLOUD_ONLY_MAX_ENTRIES,
  cloudOnlyContentMatches,
  cloudOnlyParentPath,
  cloudOnlyRecordsMatchScope,
  emptyCloudOnlyRecordsV1,
  findCloudOnlyEntryByPathV1,
  findCloudOnlyEntryByRemoteIdV1,
  isCloudOnlyEligiblePath,
  readCloudOnlyRecordsV1,
  removeCloudOnlyEntriesByRemoteIdV1,
  removeCloudOnlyEntriesV1,
  sameCloudOnlyRecordsV1,
  upsertCloudOnlyEntriesV1,
  upsertCloudOnlyEntryV1,
  type CloudOnlyEntryV1,
  type CloudOnlyRecordsV1,
} from "../src/sync/cloud-only-records";
import type { SyncScope } from "../src/sync/types";

const SCOPE: SyncScope = {
  accountId: "account",
  driveId: "drive",
  vaultFolderId: "vault",
  filesRootId: "root",
  providerKind: "onedrive",
};

function entry(
  path: string,
  overrides: Partial<CloudOnlyEntryV1> = {},
): CloudOnlyEntryV1 {
  return {
    version: 1,
    remoteId: `id-${path}`,
    path,
    size: 1024,
    eTag: "etag-1",
    recordedAt: 1,
    lastRemoteSeenAt: 2,
    source: "evicted",
    ...overrides,
  };
}

describe("cloud-only record family", () => {
  it("treats absent carriers as nothing to read, not as an empty family", () => {
    // The difference matters: the caller falls through to the next carrier on
    // `null`, but adopts an empty family as authoritative.
    expect(readCloudOnlyRecordsV1(undefined)).toBeNull();
    expect(readCloudOnlyRecordsV1(null)).toBeNull();
  });

  it("round-trips a family and sorts entries by path", () => {
    const family: CloudOnlyRecordsV1 = {
      ...emptyCloudOnlyRecordsV1(SCOPE),
      everEnabled: true,
      entries: [entry("b/z.pdf"), entry("a/y.pdf")],
    };
    const read = readCloudOnlyRecordsV1(JSON.parse(JSON.stringify(family)));
    expect(read?.entries.map((item) => item.path)).toEqual([
      "a/y.pdf",
      "b/z.pdf",
    ]);
    expect(read?.everEnabled).toBe(true);
  });

  it("returns unreadable for one malformed entry instead of dropping it", () => {
    // Dropping a single bad entry would erase one release record and let the
    // next round delete that file from the cloud. Unreadable is the safe state.
    const payload = {
      ...emptyCloudOnlyRecordsV1(SCOPE),
      everEnabled: true,
      entries: [
        entry("keep.pdf"),
        { ...entry("broken.pdf"), size: "not-a-number" },
      ],
    };
    expect(readCloudOnlyRecordsV1(payload)).toBeNull();
  });

  it("returns unreadable for a structurally wrong container", () => {
    for (const payload of [
      {},
      [],
      { ...emptyCloudOnlyRecordsV1(SCOPE), schemaVersion: 2 },
      { ...emptyCloudOnlyRecordsV1(SCOPE), kind: "other" },
      { ...emptyCloudOnlyRecordsV1(SCOPE), entries: "nope" },
      { ...emptyCloudOnlyRecordsV1(SCOPE), everEnabled: "yes" },
    ]) {
      expect(readCloudOnlyRecordsV1(payload)).toBeNull();
    }
  });

  it("refuses a family recorded against another cloud or book", () => {
    const foreign = { ...emptyCloudOnlyRecordsV1(SCOPE), everEnabled: true };
    expect(cloudOnlyRecordsMatchScope(foreign, { ...SCOPE, accountId: "other" }))
      .toBe(false);
    expect(cloudOnlyRecordsMatchScope(foreign, { ...SCOPE, vaultFolderId: "other" }))
      .toBe(false);
    expect(cloudOnlyRecordsMatchScope(foreign, { ...SCOPE, providerKind: "webdav" }))
      .toBe(false);
    expect(cloudOnlyRecordsMatchScope(foreign, SCOPE)).toBe(true);
  });

  it("refuses duplicate paths inside one family", () => {
    const payload = {
      ...emptyCloudOnlyRecordsV1(SCOPE),
      everEnabled: true,
      entries: [
        entry("dup.pdf", { remoteId: "a" }),
        entry("dup.pdf", { remoteId: "b" }),
      ],
    };
    expect(readCloudOnlyRecordsV1(payload)).toBeNull();
  });

  it("refuses entries whose path is not ordinary vault content", () => {
    for (const path of [
      "",
      "/abs.pdf",
      "dir/",
      "back\\slash.pdf",
      ".obsidian/plugins/easy-sync/data.json",
      ".trash/gone.pdf",
      "a//b.pdf",
      "a/../b.pdf",
    ]) {
      const payload = {
        ...emptyCloudOnlyRecordsV1(SCOPE),
        everEnabled: true,
        entries: [{ ...entry("x.pdf"), path }],
      };
      expect(readCloudOnlyRecordsV1(payload)).toBeNull();
    }
  });

  it("keeps only dot-free, relative vault paths eligible", () => {
    expect(isCloudOnlyEligiblePath("notes/a.md")).toBe(true);
    expect(isCloudOnlyEligiblePath("attachments/2026/report.pdf")).toBe(true);
    expect(isCloudOnlyEligiblePath(".hidden.pdf")).toBe(false);
    expect(isCloudOnlyEligiblePath("dir/.hidden.pdf")).toBe(false);
  });

  it("derives the parent path, empty at the top level", () => {
    expect(cloudOnlyParentPath("a/b/c.pdf")).toBe("a/b");
    expect(cloudOnlyParentPath("c.pdf")).toBe("");
  });

  it("marks the family enabled on the first release and replaces by identity", () => {
    const empty = emptyCloudOnlyRecordsV1(SCOPE);
    expect(empty.everEnabled).toBe(false);

    const once = upsertCloudOnlyEntryV1(empty, entry("a.pdf"));
    expect(once?.everEnabled).toBe(true);
    expect(once?.entries).toHaveLength(1);

    // A cloud-side rename keeps the identity, so the record moves instead of
    // leaving a stale path behind.
    const renamed = upsertCloudOnlyEntryV1(
      once!,
      entry("renamed.pdf", { remoteId: "id-a.pdf", eTag: "etag-2" }),
    );
    expect(renamed?.entries).toHaveLength(1);
    expect(renamed?.entries[0]?.path).toBe("renamed.pdf");
    expect(renamed?.entries[0]?.eTag).toBe("etag-2");
  });

  it("replaces a legacy record that carries the same path but another id", () => {
    // Path-identity records have no stable id; a re-release of the same path
    // must not create a second record for it.
    const once = upsertCloudOnlyEntryV1(
      emptyCloudOnlyRecordsV1(SCOPE),
      entry("a.pdf", { remoteId: "path:a.pdf" }),
    );
    const again = upsertCloudOnlyEntryV1(
      once!,
      entry("a.pdf", { remoteId: "path:a.pdf", eTag: "etag-2" }),
    );
    expect(again?.entries).toHaveLength(1);
    expect(again?.entries[0]?.eTag).toBe("etag-2");
  });

  it("refuses a release that would exceed the ceiling instead of evicting", () => {
    // Evicting an old record would let that file be deleted from the cloud.
    const full: CloudOnlyRecordsV1 = {
      ...emptyCloudOnlyRecordsV1(SCOPE),
      everEnabled: true,
      entries: Array.from({ length: CLOUD_ONLY_MAX_ENTRIES }, (_, index) =>
        entry(`f/${index}.pdf`, { remoteId: `id-${index}` })),
    };
    const result = upsertCloudOnlyEntryV1(
      full,
      entry("one-too-many.pdf", { remoteId: "id-extra" }),
    );
    expect(result).toBeNull();
    // Replacing an existing entry at the ceiling still works.
    expect(
      upsertCloudOnlyEntryV1(
        full,
        entry("f/0.pdf", { remoteId: "id-0", eTag: "etag-2" }),
      )?.entries.length,
    ).toBe(CLOUD_ONLY_MAX_ENTRIES);
  });

  it("refuses an ineligible path on upsert", () => {
    expect(
      upsertCloudOnlyEntryV1(
        emptyCloudOnlyRecordsV1(SCOPE),
        entry(".trash/gone.pdf"),
      ),
    ).toBeNull();
  });

  it("removes by path and by identity, returning the same object when nothing matches", () => {
    const family = upsertCloudOnlyEntryV1(
      upsertCloudOnlyEntryV1(emptyCloudOnlyRecordsV1(SCOPE), entry("a.pdf"))!,
      entry("b.pdf"),
    )!;
    expect(removeCloudOnlyEntriesV1(family, ["a.pdf"]).entries.map(
      (item) => item.path,
    )).toEqual(["b.pdf"]);
    expect(removeCloudOnlyEntriesByRemoteIdV1(family, ["id-b.pdf"]).entries.map(
      (item) => item.path,
    )).toEqual(["a.pdf"]);
    expect(removeCloudOnlyEntriesV1(family, ["missing.pdf"])).toBe(family);
    expect(removeCloudOnlyEntriesByRemoteIdV1(family, [])).toBe(family);
  });

  it("finds records by path and by identity", () => {
    const family = upsertCloudOnlyEntryV1(
      emptyCloudOnlyRecordsV1(SCOPE),
      entry("a.pdf"),
    )!;
    expect(findCloudOnlyEntryByPathV1(family, "a.pdf")?.remoteId).toBe("id-a.pdf");
    expect(findCloudOnlyEntryByRemoteIdV1(family, "id-a.pdf")?.path).toBe("a.pdf");
    expect(findCloudOnlyEntryByPathV1(family, "nope.pdf")).toBeUndefined();
  });

  it("compares content, not identity, so an unchanged commit writes nothing", () => {
    const left = upsertCloudOnlyEntryV1(
      emptyCloudOnlyRecordsV1(SCOPE),
      entry("a.pdf"),
    )!;
    const same = JSON.parse(JSON.stringify(left)) as CloudOnlyRecordsV1;
    expect(sameCloudOnlyRecordsV1(left, same)).toBe(true);

    const changed = upsertCloudOnlyEntryV1(left, entry("a.pdf"))!;
    changed.entries[0]!.eTag = "etag-2";
    expect(sameCloudOnlyRecordsV1(left, changed)).toBe(false);

    const more = upsertCloudOnlyEntryV1(left, entry("b.pdf"))!;
    expect(sameCloudOnlyRecordsV1(left, more)).toBe(false);
  });

  it("preserves optional cloud facts through a round trip", () => {
    const family = upsertCloudOnlyEntryV1(
      emptyCloudOnlyRecordsV1(SCOPE),
      entry("a.pdf", {
        cTag: "ctag-1",
        sha256Hash: "aa".repeat(32),
        unresolved: true,
        localMtime: 1_700_000_000_000,
        localCtime: 1_690_000_000_000,
      }),
    )!;
    const read = readCloudOnlyRecordsV1(JSON.parse(JSON.stringify(family)));
    expect(read?.entries[0]).toMatchObject({
      cTag: "ctag-1",
      sha256Hash: "aa".repeat(32),
      unresolved: true,
      localMtime: 1_700_000_000_000,
      localCtime: 1_690_000_000_000,
    });
  });

  it("treats an implausible local release time as a malformed entry", () => {
    // 0 / 负数 / NaN 是历史占位值的形状：写进列表排序会把虚拟行扔到最前或
    // 最后。整族不可读是安全方向，和其余字段一致。
    for (const localMtime of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "1"]) {
      const payload = {
        ...emptyCloudOnlyRecordsV1(SCOPE),
        everEnabled: true,
        entries: [{ ...entry("x.pdf"), localMtime }],
      };
      expect(readCloudOnlyRecordsV1(payload)).toBeNull();
    }
    for (const localCtime of [0, -1, Number.NaN, Number.NEGATIVE_INFINITY]) {
      const payload = {
        ...emptyCloudOnlyRecordsV1(SCOPE),
        everEnabled: true,
        entries: [{ ...entry("x.pdf"), localCtime }],
      };
      expect(readCloudOnlyRecordsV1(payload)).toBeNull();
    }
  });

  it("compares the local release time as part of the family content", () => {
    const left = upsertCloudOnlyEntryV1(
      emptyCloudOnlyRecordsV1(SCOPE),
      entry("a.pdf", {
        localMtime: 1_700_000_000_000,
        localCtime: 1_690_000_000_000,
      }),
    )!;
    const same = JSON.parse(JSON.stringify(left)) as CloudOnlyRecordsV1;
    expect(sameCloudOnlyRecordsV1(left, same)).toBe(true);
    same.entries[0]!.localMtime = 1_700_000_000_001;
    expect(sameCloudOnlyRecordsV1(left, same)).toBe(false);
    same.entries[0]!.localMtime = 1_700_000_000_000;
    same.entries[0]!.localCtime = 1_690_000_000_001;
    expect(sameCloudOnlyRecordsV1(left, same)).toBe(false);
  });

  it("matches content by strong hash, then content token, then eTag", () => {
    const base = {
      size: 10,
      eTag: "etag-1",
      cTag: "ctag-1",
      sha256Hash: "aa".repeat(32),
    };
    // 改名只换 eTag；内容令牌一致就还是同一份内容。
    expect(cloudOnlyContentMatches(base, { ...base, eTag: "etag-2" })).toBe(true);
    expect(cloudOnlyContentMatches(base, { ...base, size: 11 })).toBe(false);
    expect(cloudOnlyContentMatches(base, {
      ...base,
      sha256Hash: "bb".repeat(32),
    })).toBe(false);
    // 没有强哈希时用内容令牌。
    const ctagOnly = { size: 10, eTag: "etag-1", cTag: "ctag-1" };
    expect(cloudOnlyContentMatches(ctagOnly, { ...ctagOnly, eTag: "etag-2" }))
      .toBe(true);
    expect(cloudOnlyContentMatches(ctagOnly, { ...ctagOnly, cTag: "ctag-2" }))
      .toBe(false);
    // 两者都没有时退回 eTag。
    const etagOnly = { size: 10, eTag: "etag-1" };
    expect(cloudOnlyContentMatches(etagOnly, etagOnly)).toBe(true);
    expect(cloudOnlyContentMatches(etagOnly, { ...etagOnly, eTag: "etag-2" }))
      .toBe(false);
  });

  it("writes a whole folder batch in one family and refuses it as a whole", () => {
    const family: CloudOnlyRecordsV1 = {
      ...emptyCloudOnlyRecordsV1(SCOPE),
      everEnabled: true,
      entries: [entry("attachments/keep.pdf")],
    };
    const batch = upsertCloudOnlyEntriesV1(family, [
      entry("attachments/a.png"),
      entry("attachments/b.png"),
    ]);
    expect(batch?.entries.map((item) => item.path)).toEqual([
      "attachments/a.png",
      "attachments/b.png",
      "attachments/keep.pdf",
    ]);
    // One bad path rejects everything: a partial batch would leave some bytes
    // deleted with no record explaining their absence.
    expect(upsertCloudOnlyEntriesV1(family, [
      entry("attachments/c.png"),
      entry(".obsidian/plugins/x/a.bin"),
    ])).toBeNull();
    expect(upsertCloudOnlyEntriesV1(family, [])).toBe(family);
  });

  it("drops every path/identity collision in one batch so the family stays readable", () => {
    // A cloud-side rename can leave the old remote id on one record while a
    // replacement already owns the new path. The single-entry upsert drops
    // both peers; the batch used by folder release must do the same or the
    // written family carries two records at one path and the strict reader
    // rejects the whole family on the next load.
    const family: CloudOnlyRecordsV1 = {
      ...emptyCloudOnlyRecordsV1(SCOPE),
      everEnabled: true,
      entries: [
        entry("attachments/old-name.png", { remoteId: "id-stable" }),
        entry("attachments/new-name.png", { remoteId: "id-stale" }),
      ],
    };

    const next = upsertCloudOnlyEntriesV1(family, [
      entry("attachments/new-name.png", { remoteId: "id-stable" }),
    ]);

    expect(next?.entries.map((item) => ({
      path: item.path,
      remoteId: item.remoteId,
    }))).toEqual([
      { path: "attachments/new-name.png", remoteId: "id-stable" },
    ]);
    expect(readCloudOnlyRecordsV1(JSON.parse(JSON.stringify(next)))).not.toBeNull();
  });

  it("refuses a batch that would cross the record ceiling", () => {
    const full: CloudOnlyRecordsV1 = {
      ...emptyCloudOnlyRecordsV1(SCOPE),
      everEnabled: true,
      entries: Array.from({ length: CLOUD_ONLY_MAX_ENTRIES }, (_, index) =>
        entry(`attachments/${index}.png`)),
    };
    expect(upsertCloudOnlyEntriesV1(full, [entry("attachments/new.png")]))
      .toBeNull();
    // Replacing an existing entry does not grow the family.
    expect(upsertCloudOnlyEntriesV1(full, [
      entry("attachments/0.png", { eTag: "etag-2" }),
    ])?.entries.length).toBe(CLOUD_ONLY_MAX_ENTRIES);
  });
});
