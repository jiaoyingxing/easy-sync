import type { DataAdapter } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/crypto";
import { SelfSyncBundleOrdering } from "../src/sync/self-sync-bundle-ordering";
import {
  SyncActionType,
  type LocalFileEntry,
  type RemoteFileEntry,
  type SyncPlanItem,
} from "../src/sync/types";

const pluginDir = ".obsidian/plugins/EasySync";
const paths = {
  main: `${pluginDir}/main.js`,
  manifest: `${pluginDir}/manifest.json`,
  styles: `${pluginDir}/styles.css`,
};
const encoder = new TextEncoder();

function bytes(text: string): ArrayBuffer {
  return encoder.encode(text).buffer;
}

async function localEntry(path: string, text: string): Promise<LocalFileEntry> {
  const buffer = bytes(text);
  return {
    path,
    size: buffer.byteLength,
    hash: await sha256Hex(buffer),
    mtime: 1,
    binary: false,
  };
}

async function remoteEntry(path: string, text: string): Promise<RemoteFileEntry> {
  const buffer = bytes(text);
  return {
    path,
    driveId: `remote-${path}`,
    size: buffer.byteLength,
    mtime: 2,
    eTag: `etag-${path}`,
    cTag: `ctag-${path}`,
    sha256Hash: await sha256Hex(buffer),
  };
}

function stampText(orderMs: number, version = "1.7.3"): string {
  return `var build="easy-sync-build:v1:${orderMs}:${version}";`;
}

/** In-memory stand-in for the vault adapter: enough file actions for ordering
 *  reads plus the real local-archive write path (mkdir/rename/remove). */
class MemoryAdapter {
  readonly files = new Map<string, ArrayBuffer>();
  readonly dirs = new Set<string>();
  readonly statCalls: string[] = [];
  readonly readCalls: string[] = [];

  async stat(path: string): Promise<{ size: number; mtime: number } | null> {
    this.statCalls.push(path);
    const content = this.files.get(path);
    return content ? { size: content.byteLength, mtime: 1 } : null;
  }

  async readBinary(path: string): Promise<ArrayBuffer> {
    this.readCalls.push(path);
    const content = this.files.get(path);
    if (!content) throw new Error(`missing local file: ${path}`);
    return content;
  }

  async writeBinary(path: string, content: ArrayBuffer): Promise<void> {
    this.files.set(path, content);
  }

  async rename(from: string, to: string): Promise<void> {
    const content = this.files.get(from);
    if (!content) throw new Error(`missing rename source: ${from}`);
    this.files.delete(from);
    this.files.set(to, content);
  }

  async remove(path: string): Promise<void> {
    this.files.delete(path);
    this.dirs.delete(path);
  }

  async mkdir(path: string): Promise<void> {
    this.dirs.add(path);
  }

  async exists(path: string): Promise<boolean> {
    return this.files.has(path) || this.dirs.has(path);
  }
}

interface Scenario {
  localFiles: Record<string, string>;
  remoteFiles: Record<string, string>;
  itemTypes?: Partial<Record<keyof typeof paths, SyncActionType>>;
}

async function runScenario(
  scenario: Scenario,
  existingAdapter?: MemoryAdapter,
) {
  const localText = (path: string): string =>
    scenario.localFiles[path] ?? "missing";
  const remoteText = (path: string): string =>
    scenario.remoteFiles[path] ?? "missing";

  const adapter = existingAdapter ?? new MemoryAdapter();
  for (const [path, text] of Object.entries(scenario.localFiles)) {
    adapter.files.set(path, bytes(text));
  }

  const items: SyncPlanItem[] = [];
  for (const [name, path] of Object.entries(paths) as Array<
    [keyof typeof paths, string]
  >) {
    const type = scenario.itemTypes?.[name] ?? SyncActionType.Conflict;
    items.push({
      type,
      path,
      local: await localEntry(path, localText(path)),
      remote: await remoteEntry(path, remoteText(path)),
    });
  }

  const provider = {
    downloadFile: vi.fn(async (_vault: string, path: string) => {
      if (scenario.remoteFiles[path] === undefined) {
        throw new Error(`missing remote file: ${path}`);
      }
      return bytes(remoteText(path));
    }),
  };
  const ordering = new SelfSyncBundleOrdering(
    {
      ownPluginDir: pluginDir,
      vault: {
        configDir: ".obsidian",
        adapter: adapter as unknown as DataAdapter,
      },
    },
    () => provider,
    "vault",
    (targetPath, tempPath, content) => {
      void targetPath;
      return adapter.writeBinary(tempPath, content);
    },
    { log: vi.fn(), warn: vi.fn() },
  );

  const result = await ordering.resolveEasySyncBundleConflict(items);
  return { result, adapter, items };
}

const manifest = (version: string): string =>
  JSON.stringify({ id: "easy-sync", version });

describe("EasySync self-sync bundle ordering I/O", () => {
  it("reads the current provider at use time, not at construction", async () => {
    const adapter = new MemoryAdapter();
    const localFiles: Record<string, string> = {
      [paths.manifest]: manifest("1.7.3"),
      [paths.main]: "local main",
      [paths.styles]: "local styles",
    };
    for (const [path, text] of Object.entries(localFiles)) {
      adapter.files.set(path, bytes(text));
    }
    const items: SyncPlanItem[] = [];
    const remoteManifestText = manifest("1.7.2");
    for (const path of Object.values(paths)) {
      items.push({
        type: SyncActionType.Conflict,
        path,
        local: await localEntry(path, localFiles[path]),
        remote: await remoteEntry(
          path,
          path === paths.manifest ? remoteManifestText : "remote content",
        ),
      });
    }

    const oldProvider = {
      downloadFile: vi.fn(async () => bytes(remoteManifestText)),
    };
    const newProvider = {
      downloadFile: vi.fn(async () => bytes(remoteManifestText)),
    };
    let currentProvider = oldProvider;
    const ordering = new SelfSyncBundleOrdering(
      {
        ownPluginDir: pluginDir,
        vault: {
          configDir: ".obsidian",
          adapter: adapter as unknown as DataAdapter,
        },
      },
      () => currentProvider,
      "vault",
      (targetPath, tempPath, content) => {
        void targetPath;
        return adapter.writeBinary(tempPath, content);
      },
      { log: vi.fn(), warn: vi.fn() },
    );

    const first = await ordering.resolveEasySyncBundleConflict(items);
    expect(first?.direction).toBe("local");
    expect(oldProvider.downloadFile).toHaveBeenCalledTimes(1);

    // 同一个模块实例继续用；只换掉“当前 provider”的指向。
    currentProvider = newProvider;
    const second = await ordering.resolveEasySyncBundleConflict(items);
    expect(second?.direction).toBe("local");
    expect(oldProvider.downloadFile).toHaveBeenCalledTimes(1);
    expect(newProvider.downloadFile).toHaveBeenCalledTimes(1);
  });

  it("lets a higher local manifest version win without reading main.js", async () => {
    const { result, adapter } = await runScenario({
      localFiles: {
        [paths.manifest]: manifest("1.7.4"),
        [paths.main]: "local main",
        [paths.styles]: "local styles",
      },
      remoteFiles: {
        [paths.manifest]: manifest("1.7.3"),
        [paths.main]: "remote main",
        [paths.styles]: "remote styles",
      },
    });

    expect(result?.direction).toBe("local");
    expect(result?.paths).toEqual([
      paths.main,
      paths.manifest,
      paths.styles,
    ]);
    // Version evidence is enough: main.js is never read for a stamp.
    expect(adapter.readCalls).not.toContain(paths.main);
  });

  it("orders equal versions by the newer local build stamp", async () => {
    const { result } = await runScenario({
      localFiles: {
        [paths.manifest]: manifest("1.7.3"),
        [paths.main]: stampText(2000),
        [paths.styles]: "local styles",
      },
      remoteFiles: {
        [paths.manifest]: manifest("1.7.3"),
        [paths.main]: stampText(1000),
        [paths.styles]: "remote styles",
      },
    });

    expect(result?.direction).toBe("local");
  });

  it("archives the losing local build before a remote win", async () => {
    const { result, adapter } = await runScenario({
      localFiles: {
        [paths.manifest]: manifest("1.7.3"),
        [paths.main]: stampText(1000),
        [paths.styles]: "local styles",
      },
      remoteFiles: {
        [paths.manifest]: manifest("1.7.3"),
        [paths.main]: stampText(2000),
        [paths.styles]: "remote styles",
      },
    });

    expect(result?.direction).toBe("remote");
    // The real archive path ran: each losing local member now sits under
    // <pluginDir>/archive/<stamp>/<vault-relative path>.
    const archived = [...adapter.files.keys()].filter((path) =>
      path.startsWith(`${pluginDir}/archive/`));
    expect(archived).toHaveLength(3);
    expect(archived.some((path) => path.endsWith(`/${paths.main}`))).toBe(true);
  });

  it("archives a later same-minute local build separately instead of skipping on the old path", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T00:30:00+08:00"));
    try {
      const first = await runScenario({
        localFiles: {
          [paths.manifest]: manifest("1.7.3"),
          [paths.main]: `${stampText(1000)}\n/*A*/`,
          [paths.styles]: "local styles A",
        },
        remoteFiles: {
          [paths.manifest]: manifest("1.7.3"),
          [paths.main]: stampText(2000),
          [paths.styles]: "remote styles",
        },
      });
      expect(first.result?.direction).toBe("remote");

      const second = await runScenario({
        localFiles: {
          [paths.manifest]: manifest("1.7.3"),
          [paths.main]: `${stampText(1000)}\n/*B*/`,
          [paths.styles]: "local styles B",
        },
        remoteFiles: {
          [paths.manifest]: manifest("1.7.3"),
          [paths.main]: stampText(2000),
          [paths.styles]: "remote styles",
        },
      }, first.adapter);
      expect(second.result?.direction).toBe("remote");

      const archivedMain = [...second.adapter.files.entries()]
        .filter(([path]) =>
          path.includes("/archive/") && /\/main(?: \(\d+\))?\.js$/.test(path))
        .map(([path, content]) => [path, new TextDecoder().decode(content)])
        .sort(([left], [right]) => left.localeCompare(right));
      expect(archivedMain).toHaveLength(2);
      expect(archivedMain.map(([, text]) => text)).toEqual(
        expect.arrayContaining([
          expect.stringContaining("/*A*/"),
          expect.stringContaining("/*B*/"),
        ]),
      );

      // Re-archiving the same later build (pending review regenerates or
      // finalize runs again) must reuse the existing `(2)` copy instead of
      // minting `(3)`/`(4)` duplicates forever.
      const repeated = await runScenario({
        localFiles: {
          [paths.manifest]: manifest("1.7.3"),
          [paths.main]: `${stampText(1000)}\n/*B*/`,
          [paths.styles]: "local styles B",
        },
        remoteFiles: {
          [paths.manifest]: manifest("1.7.3"),
          [paths.main]: stampText(2000),
          [paths.styles]: "remote styles",
        },
      }, second.adapter);
      expect(repeated.result?.direction).toBe("remote");
      const repeatedMain = [...repeated.adapter.files.keys()].filter((path) =>
        path.includes("/archive/") && /\/main(?: \(\d+\))?\.js$/.test(path));
      expect(repeatedMain).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the conflict when neither side carries a build stamp", async () => {
    const { result, adapter } = await runScenario({
      localFiles: {
        [paths.manifest]: manifest("1.7.3"),
        [paths.main]: "local main",
        [paths.styles]: "local styles",
      },
      remoteFiles: {
        [paths.manifest]: manifest("1.7.3"),
        [paths.main]: "remote main",
        [paths.styles]: "remote styles",
      },
    });

    expect(result).toBeNull();
    expect(
      [...adapter.files.keys()].some((path) =>
        path.startsWith(`${pluginDir}/archive/`)),
    ).toBe(false);
  });

  it("keeps the conflict when the remote manifest cannot be read", async () => {
    const { result } = await runScenario({
      localFiles: {
        [paths.manifest]: manifest("1.7.4"),
        [paths.main]: "local main",
        [paths.styles]: "local styles",
      },
      remoteFiles: {
        [paths.main]: "remote main",
        [paths.styles]: "remote styles",
      },
    });

    expect(result).toBeNull();
  });

  it("does no I/O when the bundle has no conflict", async () => {
    const { result, adapter } = await runScenario({
      localFiles: {
        [paths.manifest]: manifest("1.7.3"),
        [paths.main]: "local main",
        [paths.styles]: "local styles",
      },
      remoteFiles: {
        [paths.manifest]: manifest("1.7.3"),
        [paths.main]: "remote main",
        [paths.styles]: "remote styles",
      },
      itemTypes: {
        main: SyncActionType.Upload,
        manifest: SyncActionType.Upload,
        styles: SyncActionType.Upload,
      },
    });

    expect(result).toBeNull();
    expect(adapter.statCalls).toHaveLength(0);
  });
});
