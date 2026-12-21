import { describe, expect, it } from "vitest";
import type { DataAdapter } from "obsidian";
import {
  assertCloudOnlySidecarLocation,
  classifyCloudOnlyPayloadV1,
  loadCloudOnlyRecordsFromCarriersV1,
  readCloudOnlyCarrierV1,
  removeCloudOnlyRecordsSidecarV1,
  writeCloudOnlyRecordsSidecarV1,
} from "../src/sync/cloud-only-sidecar";
import {
  emptyCloudOnlyRecordsV1,
  upsertCloudOnlyEntryV1,
  type CloudOnlyEntryV1,
} from "../src/sync/cloud-only-records";
import type { SyncScope } from "../src/sync/types";

const SCOPE: SyncScope = {
  accountId: "account",
  driveId: "drive",
  vaultFolderId: "vault",
  filesRootId: "root",
  providerKind: "onedrive",
};

function entry(path: string, overrides: Partial<CloudOnlyEntryV1> = {}): CloudOnlyEntryV1 {
  return {
    version: 1,
    remoteId: `id-${path}`,
    path,
    size: 10,
    eTag: "e1",
    recordedAt: 1,
    lastRemoteSeenAt: 1,
    source: "evicted",
    ...overrides,
  };
}

function family(...paths: string[]) {
  let current = emptyCloudOnlyRecordsV1(SCOPE);
  for (const path of paths) {
    current = upsertCloudOnlyEntryV1(current, entry(path))!;
  }
  return current;
}

/** Minimal in-memory adapter. `rename` is optional so both the staged-promote
 *  path and the direct-write fallback can be exercised. */
function memoryAdapter(options: { rename?: boolean; fails?: Set<string> } = {}) {
  const files = new Map<string, string>();
  const writes: string[] = [];
  const adapter: DataAdapter & { rename?: (from: string, to: string) => Promise<void> } = {
    files: undefined as never,
    async exists(path: string) { return files.has(path); },
    async read(path: string) {
      const value = files.get(path);
      if (value === undefined) throw new Error(`missing: ${path}`);
      return value;
    },
    async write(path: string, data: string) {
      if (options.fails?.has(path)) throw new Error(`write failed: ${path}`);
      writes.push(path);
      files.set(path, data);
    },
    async mkdir() {},
    async remove(path: string) { files.delete(path); },
    async stat() { return null; },
    async list() { return { files: [], folders: [] }; },
    async readBinary() { return new ArrayBuffer(0); },
    async writeBinary() {},
    async append() {},
    async process() { return "" as never; },
    async getResourcePath() { return ""; },
  } as unknown as DataAdapter & { rename?: (from: string, to: string) => Promise<void> };
  if (options.rename) {
    adapter.rename = async (from: string, to: string) => {
      const value = files.get(from);
      if (value === undefined) throw new Error(`missing: ${from}`);
      files.set(to, value);
      files.delete(from);
    };
  }
  return { adapter, files, writes };
}

const PATHS = {
  file: "cfg/plugins/easy-sync/state/cloud-only-records.json",
  nextFile: "cfg/plugins/easy-sync/state/cloud-only-records.next.json",
  previousFile: "cfg/plugins/easy-sync/state/cloud-only-records.previous.json",
};

describe("cloud-only sidecar carriers", () => {
  it("distinguishes an absent carrier from an unreadable one", async () => {
    const { adapter } = memoryAdapter();
    const read = await readCloudOnlyCarrierV1({
      adapter,
      path: PATHS.file,
      scope: SCOPE,
    });
    expect(read.kind).toBe("absent");
  });

  it("reports a corrupt carrier as unreadable, never as absent", async () => {
    // Reporting absent here would let the next sync delete every released file.
    const { adapter, files } = memoryAdapter();
    files.set(PATHS.file, "{not json");
    const read = await readCloudOnlyCarrierV1({
      adapter,
      path: PATHS.file,
      scope: SCOPE,
    });
    expect(read.kind).toBe("unreadable");
  });

  it("reports a family recorded for another cloud as scope-mismatch", async () => {
    const { adapter, files } = memoryAdapter();
    files.set(PATHS.file, JSON.stringify(family("a.pdf")));
    const read = await readCloudOnlyCarrierV1({
      adapter,
      path: PATHS.file,
      scope: { ...SCOPE, accountId: "other" },
    });
    expect(read.kind).toBe("scope-mismatch");
  });

  it("walks committed → staged → previous and stops at the first family", async () => {
    const { adapter, files } = memoryAdapter();
    files.set(PATHS.previousFile, JSON.stringify(family("old.pdf")));
    files.set(PATHS.nextFile, JSON.stringify(family("staged.pdf")));
    const read = await loadCloudOnlyRecordsFromCarriersV1({
      adapter,
      paths: PATHS,
      scope: SCOPE,
    });
    expect(read.kind).toBe("records");
    expect(read.kind === "records"
      ? read.records.entries.map((item) => item.path)
      : []).toEqual(["staged.pdf"]);
  });

  it("remembers the first unreadable carrier when nothing parses", async () => {
    const { adapter, files } = memoryAdapter();
    files.set(PATHS.file, "{}");
    files.set(PATHS.previousFile, "also broken");
    const read = await loadCloudOnlyRecordsFromCarriersV1({
      adapter,
      paths: PATHS,
      scope: SCOPE,
    });
    expect(read.kind).toBe("unreadable");
  });

  it("falls back to the staged file when the committed file is gone", async () => {
    const { adapter, files } = memoryAdapter();
    files.set(PATHS.nextFile, JSON.stringify(family("staged.pdf")));
    const read = await loadCloudOnlyRecordsFromCarriersV1({
      adapter,
      paths: PATHS,
      scope: SCOPE,
    });
    expect(read.kind === "records" ? read.records.entries[0]?.path : null)
      .toBe("staged.pdf");
  });

  it("writes through the staged file, reads it back, and promotes it", async () => {
    const { adapter, files } = memoryAdapter({ rename: true });
    await writeCloudOnlyRecordsSidecarV1({
      adapter,
      paths: PATHS,
      records: family("a.pdf"),
    });
    expect(files.has(PATHS.nextFile)).toBe(false);
    const written = JSON.parse(files.get(PATHS.file)!) as { entries: unknown[] };
    expect(written.entries).toHaveLength(1);
  });

  it("keeps the previous generation when overwriting", async () => {
    const { adapter, files } = memoryAdapter({ rename: true });
    await writeCloudOnlyRecordsSidecarV1({
      adapter,
      paths: PATHS,
      records: family("a.pdf"),
    });
    await writeCloudOnlyRecordsSidecarV1({
      adapter,
      paths: PATHS,
      records: family("b.pdf"),
    });
    const previous = JSON.parse(files.get(PATHS.previousFile)!) as {
      entries: Array<{ path: string }>;
    };
    expect(previous.entries.map((item) => item.path)).toEqual(["a.pdf"]);
  });

  it("still writes the committed file when the adapter cannot rename", async () => {
    const { adapter, files } = memoryAdapter();
    await writeCloudOnlyRecordsSidecarV1({
      adapter,
      paths: PATHS,
      records: family("a.pdf"),
    });
    expect(JSON.parse(files.get(PATHS.file)!).entries).toHaveLength(1);
  });

  it("fails the write when the staged bytes do not read back", async () => {
    // Simulates a truncated write: the read-back gate must reject it instead of
    // letting a half-written family become authoritative.
    const { adapter, files } = memoryAdapter({ rename: true });
    const originalWrite = adapter.write.bind(adapter);
    adapter.write = async (path: string, data: string) => {
      await originalWrite(path, path === PATHS.nextFile ? data.slice(0, 20) : data);
    };
    await expect(writeCloudOnlyRecordsSidecarV1({
      adapter,
      paths: PATHS,
      records: family("a.pdf"),
    })).rejects.toThrow(/read-back/);
    expect(files.has(PATHS.file)).toBe(false);
  });

  it("removes committed, staged and previous files without failing on absence", async () => {
    const { adapter, files } = memoryAdapter();
    files.set(PATHS.file, JSON.stringify(family("a.pdf")));
    files.set(PATHS.previousFile, JSON.stringify(family("old.pdf")));
    await removeCloudOnlyRecordsSidecarV1({ adapter, paths: PATHS });
    expect(files.has(PATHS.file)).toBe(false);
    expect(files.has(PATHS.nextFile)).toBe(false);
    expect(files.has(PATHS.previousFile)).toBe(false);
  });

  it("classifies payload shapes identically through both entry points", () => {
    const payload = JSON.stringify(family("a.pdf"));
    expect(classifyCloudOnlyPayloadV1(payload, SCOPE).kind).toBe("records");
    expect(classifyCloudOnlyPayloadV1("[]", SCOPE).kind).toBe("unreadable");
  });

  it("refuses a sidecar location that reset or cleanup would delete", () => {
    // `runtime/` is removed wholesale and `state/v2/` is emptied by reset; both
    // would silently take the release records with them.
    expect(() => assertCloudOnlySidecarLocation({
      file: "cfg/plugins/easy-sync/runtime/cache/cloud-only.json",
      nextFile: "cfg/plugins/easy-sync/runtime/cache/cloud-only.next.json",
      previousFile: "cfg/plugins/easy-sync/runtime/cache/cloud-only.previous.json",
    })).toThrow(/state\//);
    expect(() => assertCloudOnlySidecarLocation({
      file: "cfg/plugins/easy-sync/state/v2/cloud-only.json",
      nextFile: "cfg/plugins/easy-sync/state/v2/cloud-only.next.json",
      previousFile: "cfg/plugins/easy-sync/state/v2/cloud-only.previous.json",
    })).toThrow(/state\//);
    expect(() => assertCloudOnlySidecarLocation(PATHS)).not.toThrow();
  });
});

describe("generation-ordered carriers (DECISIONS 2026-12-03.04)", () => {
  function withRevision(paths_: string[], revision: number) {
    return { ...family(...paths_), revision };
  }

  it("reads the newest generation, not the first readable file", async () => {
    // 旧实现按「正式 → 暂存 → 上一代」取第一个能读的；正式文件是旧代时，
    // 最新的几条记录被悄悄丢掉。
    const { adapter, files } = memoryAdapter();
    files.set(PATHS.file, JSON.stringify(withRevision(["old.pdf"], 3)));
    files.set(PATHS.nextFile, JSON.stringify(withRevision(["new.pdf"], 5)));
    const read = await loadCloudOnlyRecordsFromCarriersV1({
      adapter,
      paths: PATHS,
      scope: SCOPE,
    });
    expect(read.kind).toBe("records");
    expect(read.kind === "records" ? read.records.entries.map((e) => e.path) : [])
      .toEqual(["new.pdf"]);
    expect(read.kind === "records" ? read.records.revision : 0).toBe(5);
  });

  it("still answers from a same-generation sibling when the committed file is corrupt", async () => {
    // 单份损坏而另一份同代完好＝可修复，不该判整族不可读。
    const { adapter, files } = memoryAdapter();
    files.set(PATHS.file, "{broken");
    files.set(PATHS.previousFile, JSON.stringify(withRevision(["a.pdf"], 4)));
    const read = await loadCloudOnlyRecordsFromCarriersV1({
      adapter,
      paths: PATHS,
      scope: SCOPE,
    });
    expect(read.kind).toBe("records");
    expect(read.kind === "records" ? read.records.revision : 0).toBe(4);
  });

  it("refuses a write that would overwrite a newer generation", async () => {
    // 旧版覆盖新版是这条线唯一会静默丢记录的形状。
    const { adapter, files } = memoryAdapter({ rename: true });
    await writeCloudOnlyRecordsSidecarV1({
      adapter,
      paths: PATHS,
      records: withRevision(["new.pdf"], 9),
    });
    await expect(writeCloudOnlyRecordsSidecarV1({
      adapter,
      paths: PATHS,
      records: withRevision(["old.pdf"], 4),
    })).rejects.toThrow(/newer than/);
    const kept = JSON.parse(files.get(PATHS.file)!) as {
      revision: number;
      entries: Array<{ path: string }>;
    };
    expect(kept.revision).toBe(9);
    expect(kept.entries.map((item) => item.path)).toEqual(["new.pdf"]);
  });

  it("lets a newer generation through and keeps the older one as previous", async () => {
    const { adapter, files } = memoryAdapter({ rename: true });
    await writeCloudOnlyRecordsSidecarV1({
      adapter,
      paths: PATHS,
      records: withRevision(["a.pdf"], 1),
    });
    await writeCloudOnlyRecordsSidecarV1({
      adapter,
      paths: PATHS,
      records: withRevision(["b.pdf"], 2),
    });
    expect((JSON.parse(files.get(PATHS.file)!) as { revision: number }).revision).toBe(2);
    expect((JSON.parse(files.get(PATHS.previousFile)!) as { revision: number }).revision).toBe(1);
  });

  it("treats a legacy carrier without a revision as generation 0", async () => {
    const legacy = family("legacy.pdf");
    delete (legacy as { revision?: number }).revision;
    const { adapter, files } = memoryAdapter();
    files.set(PATHS.file, JSON.stringify(legacy));
    const read = await loadCloudOnlyRecordsFromCarriersV1({
      adapter,
      paths: PATHS,
      scope: SCOPE,
    });
    expect(read.kind === "records" ? read.records.revision : -1).toBe(0);
  });
});
