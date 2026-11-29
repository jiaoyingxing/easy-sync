import { describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/crypto";
import { SyncExecutor } from "../src/sync/sync-executor";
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

interface Scenario {
  localFiles: Record<string, string>;
  remoteFiles: Record<string, string>;
  itemTypes?: Partial<Record<keyof typeof paths, SyncActionType>>;
}

async function runScenario(scenario: Scenario) {
  const localText = (path: string): string =>
    scenario.localFiles[path] ?? "missing";
  const remoteText = (path: string): string =>
    scenario.remoteFiles[path] ?? "missing";

  const adapter = {
    stat: vi.fn(async (path: string) =>
      scenario.localFiles[path] === undefined
        ? null
        : { size: byteLength(localText(path)), mtime: 1 }),
    readBinary: vi.fn(async (path: string) => bytes(localText(path))),
  };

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

  const archive = vi.fn(async () => true);
  const context = Object.create(SyncExecutor.prototype) as Record<
    string,
    unknown
  >;
  context.scanner = {
    ownPluginDir: pluginDir,
    pluginId: "easy-sync",
    vault: { adapter },
  };
  context.vaultName = "vault";
  context.provider = {
    downloadFile: vi.fn(async (_vault: string, path: string) =>
      bytes(remoteText(path))),
  };
  context.diag = { log: vi.fn(), warn: vi.fn() };
  context.archiveSelfSyncConflictLocals = archive;

  const result = await (
    SyncExecutor.prototype as unknown as {
      resolveEasySyncBundleConflict: (
        this: unknown,
        items: ReadonlyArray<SyncPlanItem>,
      ) => Promise<{ direction: "local" | "remote"; paths: string[] } | null>;
    }
  ).resolveEasySyncBundleConflict.call(context, items);

  return { result, archive, adapter, items };
}

function byteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

const manifest = (version: string): string =>
  JSON.stringify({ id: "easy-sync", version });

describe("EasySync self-sync bundle ordering I/O", () => {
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
    expect(
      adapter.readBinary.mock.calls.some(([path]) => path === paths.main),
    ).toBe(false);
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
    const { result, archive } = await runScenario({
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
    expect(archive).toHaveBeenCalledTimes(1);
  });

  it("keeps the conflict when neither side carries a build stamp", async () => {
    const { result, archive } = await runScenario({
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
    expect(archive).not.toHaveBeenCalled();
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
    expect(adapter.stat).not.toHaveBeenCalled();
  });
});
