import { describe, expect, it, vi } from "vitest";
import type { DataAdapter } from "obsidian";
import {
  ANCESTOR_ORPHAN_TTL_MS,
  CONFLICT_PREVIEW_TTL_MS,
  DOWNLOAD_TEMP_TTL_MS,
  INVALID_CACHE_TTL_MS,
  TRANSACTION_TEMP_TTL_MS,
  runLocalStorageCleanup,
} from "../src/sync/local-storage-cleanup";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const PLUGIN = ".obsidian/plugins/easy-sync";
const RUNTIME = `${PLUGIN}/runtime`;
const ANCESTORS = `${PLUGIN}/objects/ancestors-v2`;

interface FakeFile {
  content: string;
  mtime: number;
}

function makeAdapter() {
  const files = new Map<string, FakeFile>();
  const dirs = new Set<string>();
  const adapter = {
    exists: async (path: string) => files.has(path)
      || dirs.has(path)
      || [...files.keys()].some((key) => key.startsWith(`${path}/`)),
    read: async (path: string) => {
      const value = files.get(path);
      if (!value) throw new Error(`missing ${path}`);
      return value.content;
    },
    write: async (path: string, content: string) => {
      files.set(path, { content, mtime: NOW });
    },
    remove: async (path: string) => {
      files.delete(path);
    },
    rename: async (from: string, to: string) => {
      const value = files.get(from);
      if (!value) throw new Error(`missing ${from}`);
      files.delete(from);
      files.set(to, value);
    },
    mkdir: async (path: string) => {
      dirs.add(path);
    },
    stat: async (path: string) => {
      const value = files.get(path);
      if (!value) return null;
      return {
        type: "file" as const,
        ctime: value.mtime,
        mtime: value.mtime,
        size: new TextEncoder().encode(value.content).byteLength,
      };
    },
    list: async (path: string) => {
      const prefix = `${path}/`;
      const directFiles = [...files.keys()].filter((key) => {
        if (!key.startsWith(prefix)) return false;
        return !key.slice(prefix.length).includes("/");
      });
      const folders = new Set<string>();
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const slash = rest.indexOf("/");
        if (slash >= 0) folders.add(`${path}/${rest.slice(0, slash)}`);
      }
      return { files: directFiles, folders: [...folders] };
    },
  };
  return {
    adapter: adapter as unknown as DataAdapter,
    files,
    addFile(path: string, content: string, ageMs: number): void {
      files.set(path, { content, mtime: NOW - ageMs });
    },
  };
}

function hash(char: string): string {
  return char.repeat(64);
}

describe("runLocalStorageCleanup runtime families", () => {
  it("scans the hidden config tree and applies each family's window", async () => {
    const fake = makeAdapter();
    fake.addFile(`${RUNTIME}/downloads/old.part`, "old", 8 * DAY);
    fake.addFile(
      `${RUNTIME}/downloads/old.part.resume.json`,
      "resume",
      8 * DAY,
    );
    fake.addFile(`${RUNTIME}/downloads/new.part`, "new", 1 * DAY);
    fake.addFile(`${RUNTIME}/recovery-copy/old.part`, "old", 2 * DAY);
    fake.addFile(`${RUNTIME}/recovery-copy/new.part`, "new", 1 * HOUR);
    fake.addFile(`${RUNTIME}/local-archive/old.part`, "old", 2 * DAY);
    fake.addFile(`${RUNTIME}/quarantine/old.json`, "old", 2 * DAY);
    fake.addFile(`${RUNTIME}/quarantine/new.json`, "new", 1 * HOUR);
    fake.addFile(`${RUNTIME}/conflict-preview/old.bin`, "old", 2 * HOUR);
    fake.addFile(`${RUNTIME}/conflict-preview/new.bin`, "new", 30 * 60_000);
    fake.addFile(
      `${RUNTIME}/cache/remote-enum-checkpoint.json`,
      "{}",
      2 * DAY,
    );
    fake.addFile(
      `${RUNTIME}/cache/remote-snapshot-cache.json`,
      "{}",
      2 * DAY,
    );
    fake.addFile(`${RUNTIME}/cache/scan-cache.json`, "{}", 8 * DAY);
    fake.addFile(
      `${RUNTIME}/cache/webdav-capability-profile.json`,
      "{}",
      8 * DAY,
    );
    fake.addFile(`${RUNTIME}/unknown.bin`, "unknown", 8 * DAY);
    fake.addFile(`${RUNTIME}/merge-ready/metadata.json`, "{}", 2 * DAY);
    fake.addFile(`${RUNTIME}/merge-ready/payload.bin`, "payload", 2 * DAY);
    fake.addFile(`${RUNTIME}/recovery/original.bin`, "original", 2 * DAY);

    const result = await runLocalStorageCleanup({
      adapter: fake.adapter,
      runtimeRoots: [{ runtimeDir: RUNTIME, mode: "active" }],
      now: NOW,
    });

    expect([...fake.files.keys()].sort()).toEqual([
      `${RUNTIME}/cache/scan-cache.json`,
      `${RUNTIME}/cache/webdav-capability-profile.json`,
      `${RUNTIME}/conflict-preview/new.bin`,
      `${RUNTIME}/downloads/new.part`,
      `${RUNTIME}/quarantine/new.json`,
      `${RUNTIME}/recovery-copy/new.part`,
      `${RUNTIME}/unknown.bin`,
    ].sort());
    expect(result.runtime.scannedFiles).toBe(18);
    expect(result.runtime.removedFiles).toBe(11);
    expect(result.runtime.failures).toBe(0);
    expect(result.runtime.freedBytes).toBeGreaterThan(0);
  });

  it("protects a pending recovery journal and a referenced merge payload", async () => {
    const fake = makeAdapter();
    fake.addFile(`${RUNTIME}/recovery/intent.json`, "{}", 2 * DAY);
    fake.addFile(`${RUNTIME}/recovery/original.bin`, "original", 2 * DAY);
    fake.addFile(
      `${RUNTIME}/merge-ready/metadata.json`,
      JSON.stringify({
        version: 1,
        operationId: "op-1",
        hash: hash("a"),
        size: 7,
        createdAt: NOW - 2 * DAY,
      }),
      2 * DAY,
    );
    fake.addFile(`${RUNTIME}/merge-ready/payload.bin`, "payload", 2 * DAY);

    await runLocalStorageCleanup({
      adapter: fake.adapter,
      runtimeRoots: [{ runtimeDir: RUNTIME, mode: "active" }],
      pendingMergeKeys: new Set([`op-1|${hash("a")}|7`]),
      hasAnyPendingMerge: true,
      now: NOW,
    });

    expect(fake.files.has(`${RUNTIME}/recovery/intent.json`)).toBe(true);
    expect(fake.files.has(`${RUNTIME}/recovery/original.bin`)).toBe(true);
    expect(fake.files.has(`${RUNTIME}/merge-ready/metadata.json`)).toBe(true);
    expect(fake.files.has(`${RUNTIME}/merge-ready/payload.bin`)).toBe(true);
  });

  it("keeps evidence in inactive books but still cleans their temporary files", async () => {
    const bookRuntime = `${PLUGIN}/state/profiles/webdav-1/runtime`;
    const fake = makeAdapter();
    fake.addFile(`${bookRuntime}/recovery/original.bin`, "original", 2 * DAY);
    fake.addFile(`${bookRuntime}/merge-ready/payload.bin`, "payload", 2 * DAY);
    fake.addFile(`${bookRuntime}/downloads/old.part`, "old", 8 * DAY);
    fake.addFile(
      `${bookRuntime}/cache/remote-enum-checkpoint.json`,
      "{}",
      2 * DAY,
    );
    fake.addFile(`${bookRuntime}/local-archive/old.part`, "old", 2 * DAY);

    await runLocalStorageCleanup({
      adapter: fake.adapter,
      runtimeRoots: [{ runtimeDir: bookRuntime, mode: "inactive" }],
      now: NOW,
    });

    expect(fake.files.has(`${bookRuntime}/recovery/original.bin`)).toBe(true);
    expect(fake.files.has(`${bookRuntime}/merge-ready/payload.bin`)).toBe(true);
    expect(fake.files.has(`${bookRuntime}/downloads/old.part`)).toBe(false);
    expect(
      fake.files.has(`${bookRuntime}/cache/remote-enum-checkpoint.json`),
    ).toBe(false);
    expect(fake.files.has(`${bookRuntime}/local-archive/old.part`)).toBe(false);
  });

  it("cleans legacy self-sync archive staging", async () => {
    const legacy = `${PLUGIN}/tmp/local-archive`;
    const fake = makeAdapter();
    fake.addFile(`${legacy}/old.part`, "old", 2 * DAY);
    fake.addFile(`${legacy}/new.part`, "new", 1 * HOUR);

    await runLocalStorageCleanup({
      adapter: fake.adapter,
      runtimeRoots: [],
      legacyLocalArchiveDir: legacy,
      now: NOW,
    });

    expect(fake.files.has(`${legacy}/old.part`)).toBe(false);
    expect(fake.files.has(`${legacy}/new.part`)).toBe(true);
  });

  it("re-stats before deleting and skips a file that was just rewritten", async () => {
    const fake = makeAdapter();
    const target = `${RUNTIME}/downloads/old.part`;
    fake.addFile(target, "old", 8 * DAY);
    let statCalls = 0;
    const baseStat = fake.adapter.stat.bind(fake.adapter);
    fake.adapter.stat = async (path: string) => {
      if (path !== target) return baseStat(path);
      statCalls += 1;
      if (statCalls === 1) {
        return {
          type: "file" as const,
          ctime: NOW - 8 * DAY,
          mtime: NOW - 8 * DAY,
          size: 3,
        };
      }
      return {
        type: "file" as const,
        ctime: NOW,
        mtime: NOW,
        size: 3,
      };
    };

    await runLocalStorageCleanup({
      adapter: fake.adapter,
      runtimeRoots: [{ runtimeDir: RUNTIME, mode: "active" }],
      now: NOW,
    });

    expect(statCalls).toBe(2);
    expect(fake.files.has(target)).toBe(true);
  });

  it("contains list failures instead of failing the round", async () => {
    const fake = makeAdapter();
    fake.addFile(`${RUNTIME}/downloads/old.part`, "old", 8 * DAY);
    fake.addFile(`${ANCESTORS}/${hash("b")}.txt`, "orphan", 8 * DAY);
    fake.adapter.list = async () => {
      throw new Error("adapter broken");
    };

    const result = await runLocalStorageCleanup({
      adapter: fake.adapter,
      runtimeRoots: [{ runtimeDir: RUNTIME, mode: "active" }],
      ancestorPaths: { directory: ANCESTORS },
      reachableAncestorHashes: new Set(),
      now: NOW,
    });

    expect(result.runtime.failures).toBeGreaterThan(0);
    expect(result.ancestors.failures).toBeGreaterThan(0);
  });
});

describe("runLocalStorageCleanup ancestors", () => {
  it("keeps reachable, young and conflict-protected objects", async () => {
    const fake = makeAdapter();
    const reachable = hash("a");
    const orphan = hash("b");
    const young = hash("c");
    const protectedHash = hash("d");
    const staged = `.${hash("e")}.next`;
    fake.addFile(`${ANCESTORS}/${reachable}.txt`, "reachable", 8 * DAY);
    fake.addFile(`${ANCESTORS}/${orphan}.txt`, "orphan", 8 * DAY);
    fake.addFile(`${ANCESTORS}/${young}.txt`, "young", 1 * DAY);
    fake.addFile(`${ANCESTORS}/${protectedHash}.txt`, "protected", 8 * DAY);
    fake.addFile(`${ANCESTORS}/${staged}`, "staged", 8 * DAY);

    const result = await runLocalStorageCleanup({
      adapter: fake.adapter,
      runtimeRoots: [],
      ancestorPaths: { directory: ANCESTORS },
      // Uppercase input must still match the lowercased directory names.
      reachableAncestorHashes: new Set([reachable.toUpperCase()]),
      protectedAncestorHashes: new Set([protectedHash]),
      now: NOW,
    });

    expect(fake.files.has(`${ANCESTORS}/${reachable}.txt`)).toBe(true);
    expect(fake.files.has(`${ANCESTORS}/${orphan}.txt`)).toBe(false);
    expect(fake.files.has(`${ANCESTORS}/${young}.txt`)).toBe(true);
    expect(fake.files.has(`${ANCESTORS}/${protectedHash}.txt`)).toBe(true);
    expect(fake.files.has(`${ANCESTORS}/${staged}`)).toBe(false);
    expect(result.ancestors.removedFiles).toBe(1);
    expect(result.ancestors.stagedRemoved).toBe(1);
    expect(result.ancestors.failures).toBe(0);
  });

  it("does not sweep when the object directory cannot be listed", async () => {
    const fake = makeAdapter();
    fake.addFile(`${ANCESTORS}/${hash("b")}.txt`, "orphan", 8 * DAY);
    fake.adapter.list = async () => {
      throw new Error("adapter broken");
    };

    const result = await runLocalStorageCleanup({
      adapter: fake.adapter,
      runtimeRoots: [],
      ancestorPaths: { directory: ANCESTORS },
      reachableAncestorHashes: new Set(),
      now: NOW,
    });

    expect(result.ancestors.failures).toBeGreaterThan(0);
    expect(fake.files.has(`${ANCESTORS}/${hash("b")}.txt`)).toBe(true);
  });

  it("stats only unreachable ancestors and never writes the manifest when there is no orphan", async () => {
    const fake = makeAdapter();
    const reachable = new Set<string>();
    for (let index = 0; index < 200; index += 1) {
      const value = index.toString(16).padStart(64, "0");
      reachable.add(value);
      fake.addFile(`${ANCESTORS}/${value}.txt`, "current", 8 * DAY);
    }
    const stat = vi.fn(fake.adapter.stat.bind(fake.adapter));
    const remove = vi.fn(fake.adapter.remove.bind(fake.adapter));
    const write = vi.fn(fake.adapter.write.bind(fake.adapter));
    fake.adapter.stat = stat;
    fake.adapter.remove = remove;
    fake.adapter.write = write;

    const result = await runLocalStorageCleanup({
      adapter: fake.adapter,
      runtimeRoots: [],
      ancestorPaths: { directory: ANCESTORS },
      reachableAncestorHashes: reachable,
      now: NOW,
    });

    expect(result.ancestors.scannedFiles).toBe(200);
    expect(result.ancestors.removedFiles).toBe(0);
    expect(stat).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it("stats an orphan once and caps deletions per run", async () => {
    const fake = makeAdapter();
    const orphanHashes = [hash("b"), hash("c"), hash("d")];
    for (const value of orphanHashes) {
      fake.addFile(`${ANCESTORS}/${value}.txt`, "orphan", 8 * DAY);
    }
    const stat = vi.fn(fake.adapter.stat.bind(fake.adapter));
    const remove = vi.fn(fake.adapter.remove.bind(fake.adapter));
    fake.adapter.stat = stat;
    fake.adapter.remove = remove;

    const result = await runLocalStorageCleanup({
      adapter: fake.adapter,
      runtimeRoots: [],
      ancestorPaths: { directory: ANCESTORS },
      reachableAncestorHashes: new Set(),
      maxAncestorDeletions: 1,
      now: NOW,
    });

    expect(stat).toHaveBeenCalledTimes(orphanHashes.length);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(result.ancestors.removedFiles).toBe(1);
    expect(result.ancestors.deferredFiles).toBe(2);
    expect(orphanHashes.filter((value) => fake.files.has(`${ANCESTORS}/${value}.txt`)))
      .toHaveLength(2);
  });

  it("keeps constants aligned with the approved windows", () => {
    expect(DOWNLOAD_TEMP_TTL_MS).toBe(7 * DAY);
    expect(TRANSACTION_TEMP_TTL_MS).toBe(24 * HOUR);
    expect(CONFLICT_PREVIEW_TTL_MS).toBe(1 * HOUR);
    expect(INVALID_CACHE_TTL_MS).toBe(24 * HOUR);
    expect(ANCESTOR_ORPHAN_TTL_MS).toBe(7 * DAY);
  });
});
