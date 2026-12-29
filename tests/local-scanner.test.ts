import { describe, expect, it, vi } from "vitest";
import { TFile, TFolder, type Vault } from "obsidian";
import {
  isEasySyncInternalPath,
  isHostIndexInvisibleUserPath,
  LocalScanner,
  normalizeExcludedFolders,
} from "../src/sync/local-scanner";
import type { ScanConfig } from "../src/sync/types";
import type { PluginScopeSelection } from "../src/sync/community-plugin-sync-policy";
import { functionBody, readSourceFile } from "./helpers/source-scope";

const content = new TextEncoder().encode("test").buffer;

function makeScanner(
  includePluginCode: boolean,
  includePluginData: boolean,
  pluginCodeSelection?: PluginScopeSelection,
  pluginDataSelection?: PluginScopeSelection,
  includeOwnPluginCode = true,
) {
  const directories: Record<string, { files: string[]; folders: string[] }> = {
    ".obsidian/plugins": {
      files: [],
      folders: [
        ".obsidian/plugins/example-plugin",
        ".obsidian/plugins/easy-sync",
      ],
    },
    ".obsidian/plugins/example-plugin": {
      files: [
        ".obsidian/plugins/example-plugin/main.js",
        ".obsidian/plugins/example-plugin/manifest.json",
        ".obsidian/plugins/example-plugin/styles.css",
        ".obsidian/plugins/example-plugin/data.json",
        ".obsidian/plugins/example-plugin/versions.json",
      ],
      folders: [".obsidian/plugins/example-plugin/runtime"],
    },
    ".obsidian/plugins/example-plugin/runtime": {
      files: [
        ".obsidian/plugins/example-plugin/runtime/cache.json",
        ".obsidian/plugins/example-plugin/runtime/output.wav",
      ],
      folders: [],
    },
    ".obsidian/plugins/easy-sync": {
      files: [
        ".obsidian/plugins/easy-sync/main.js",
        ".obsidian/plugins/easy-sync/manifest.json",
        ".obsidian/plugins/easy-sync/styles.css",
        ".obsidian/plugins/easy-sync/data.json",
        ".obsidian/plugins/easy-sync/data.sync-conflict-20260709.json",
        ".obsidian/plugins/easy-sync/remote-state.json",
        ".obsidian/plugins/easy-sync/base-content.json",
        ".obsidian/plugins/easy-sync/state-v2.json",
        ".obsidian/plugins/easy-sync/state-v2.next.json",
        ".obsidian/plugins/easy-sync/state-v2.previous.json",
        ".obsidian/plugins/easy-sync/state-v2.recovery.json",
        ".obsidian/plugins/easy-sync/state-v2.manifest.json",
        ".obsidian/plugins/easy-sync/state-v2.manifest.next.json",
        ".obsidian/plugins/easy-sync/state-v2.manifest.retired.json",
        ".obsidian/plugins/easy-sync/state-v2.rollback.json",
        ".obsidian/plugins/easy-sync/state-v2.migration-hold.json",
        ".obsidian/plugins/easy-sync/state-v2.migration-hold.next.json",
        `.obsidian/plugins/easy-sync/state-v2.corrupt-source-${"a".repeat(64)}.json`,
        `.obsidian/plugins/easy-sync/state-v2.corrupt-source-${"a".repeat(64)}.json.next`,
        ".obsidian/plugins/easy-sync/state-v2.corrupt-recovery.json",
        ".obsidian/plugins/easy-sync/state-v2.corrupt-recovery.next.json",
        ".obsidian/plugins/easy-sync/state-v1.backup.json",
        ".obsidian/plugins/easy-sync/ancestor-manifest-v2.json",
        ".obsidian/plugins/easy-sync/ancestor-manifest-v2.next.json",
      ],
      folders: [
        ".obsidian/plugins/easy-sync/logs",
        ".obsidian/plugins/easy-sync/tmp",
        ".obsidian/plugins/easy-sync/ancestors-v2",
        ".obsidian/plugins/easy-sync/state",
        ".obsidian/plugins/easy-sync/objects",
        ".obsidian/plugins/easy-sync/runtime",
      ],
    },
    ".obsidian/plugins/easy-sync/logs": {
      files: [".obsidian/plugins/easy-sync/logs/2026-07-10.jsonl"],
      folders: [],
    },
    ".obsidian/plugins/easy-sync/tmp": {
      files: [".obsidian/plugins/easy-sync/tmp/download.part"],
      folders: [],
    },
    ".obsidian/plugins/easy-sync/ancestors-v2": {
      files: [`.obsidian/plugins/easy-sync/ancestors-v2/${"a".repeat(64)}.txt`],
      folders: [],
    },
    ".obsidian/plugins/easy-sync/state": {
      files: [],
      folders: [
        ".obsidian/plugins/easy-sync/state/legacy",
        ".obsidian/plugins/easy-sync/state/v2",
      ],
    },
    ".obsidian/plugins/easy-sync/objects": {
      files: [],
      folders: [".obsidian/plugins/easy-sync/objects/ancestors-v2"],
    },
    ".obsidian/plugins/easy-sync/runtime": {
      files: [],
      folders: [".obsidian/plugins/easy-sync/runtime/cache"],
    },
  };

  const adapter = {
    exists: vi.fn(async () => true),
    list: vi.fn(async (path: string) => directories[path] ?? { files: [], folders: [] }),
    stat: vi.fn(async () => ({ size: content.byteLength, mtime: 1 })),
    readBinary: vi.fn(async () => content),
  };
  const vault = {
    adapter,
    getFiles: vi.fn(() => []),
  } as unknown as Vault;
  const config: ScanConfig & { includeOwnPluginCode: boolean } = {
    excludePaths: [".obsidian/"],
    includePaths: [
      ".obsidian/plugins/easy-sync/",
      ".obsidian/plugins/",
      ".obsidian/plugins/",
    ],
    maxFileSize: 50 * 1024 * 1024,
    includeOwnPluginCode,
    includePluginCode,
    includePluginData,
    pluginCodeSelection,
    pluginDataSelection,
  };

  return { scanner: new LocalScanner(vault, config), adapter };
}

describe("LocalScanner plugin config paths", () => {
  it("excludes the vault config directory by default and re-includes only selected paths", () => {
    const vault = {
      configDir: ".obsidian",
      adapter: {},
      getFiles: vi.fn(() => []),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault);

    expect(scanner.shouldSyncPath(".obsidian/app.json")).toBe(false);
    expect(scanner.shouldSyncPath(".obsidian/hotkeys.json")).toBe(false);
    expect(scanner.shouldSyncPath("Notes/note.md")).toBe(true);

    scanner.setConfig({
      includePaths: [".obsidian/appearance.json"],
    });

    expect(scanner.shouldSyncPath(".obsidian/app.json")).toBe(false);
    expect(scanner.shouldSyncPath(".obsidian/appearance.json")).toBe(true);
  });

  it("uses the vault's custom config directory for the default exclusion", () => {
    const vault = {
      configDir: ".mobile-config",
      adapter: {},
      getFiles: vi.fn(() => []),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault);

    expect(scanner.shouldSyncPath(".mobile-config/app.json")).toBe(false);
    // The scope predicate keeps its historical answers: a custom config dir
    // only retargets the config whitelist. Whether the host index can see a
    // dot path is a separate scan-coverage fact, not a scope rule.
    expect(scanner.shouldSyncPath(".obsidian/app.json")).toBe(true);
  });

  it("reports host-index-invisible dot paths without changing the scope predicate", () => {
    const vault = {
      configDir: ".obsidian",
      adapter: {},
      getFiles: vi.fn(() => []),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault);

    // Scan-coverage fact: dot paths outside this vault's config dir can never
    // appear in the host index.
    expect(isHostIndexInvisibleUserPath(".PNG", ".obsidian")).toBe(true);
    expect(isHostIndexInvisibleUserPath(".node_modules", ".obsidian"))
      .toBe(true);
    expect(isHostIndexInvisibleUserPath("Notes/.hidden.md", ".obsidian"))
      .toBe(true);
    expect(isHostIndexInvisibleUserPath("Notes/note.md", ".obsidian"))
      .toBe(false);
    // The config-directory subtree is the documented sync range.
    expect(isHostIndexInvisibleUserPath(".obsidian/themes", ".obsidian"))
      .toBe(false);
    expect(isHostIndexInvisibleUserPath(".OBSIDIAN/app.json", ".obsidian"))
      .toBe(false);
    expect(isHostIndexInvisibleUserPath(".mobile-config/app.json", ".obsidian"))
      .toBe(true);

    // Scope predicate unchanged: it still answers "in range" for these paths;
    // the planner applies the fact boundary, not the scanner rule.
    expect(scanner.shouldSyncFolderPath(".PNG")).toBe(true);
    expect(scanner.shouldSyncPath(".node_modules/pkg/index.js")).toBe(true);
  });

  it("excludes Office lock files and OS temp files by basename anywhere in the vault", () => {
    const vault = {
      configDir: ".obsidian",
      adapter: {},
      getFiles: vi.fn(() => []),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault);

    expect(scanner.shouldSyncPath("~$Report.docx")).toBe(false);
    expect(scanner.shouldSyncPath("Notes/~$Report.docx")).toBe(false);
    expect(scanner.shouldSyncPath("Notes/scratch.tmp")).toBe(false);
    expect(scanner.shouldSyncPath("Notes/scratch.TMP")).toBe(false);
    expect(scanner.shouldSyncPath(".DS_Store")).toBe(false);
    expect(scanner.shouldSyncPath("Notes/.DS_Store")).toBe(false);
    expect(scanner.shouldSyncPath("Thumbs.db")).toBe(false);
    // A subfolder Thumbs.db used to slip past the root-only prefix list.
    expect(scanner.shouldSyncPath("Notes/Thumbs.db")).toBe(false);

    // Near-miss names must stay in scope.
    expect(scanner.shouldSyncPath("~salary.csv")).toBe(true);
    expect(scanner.shouldSyncPath("Notes/template.tmpx")).toBe(true);
    expect(scanner.shouldSyncPath("Notes/report.docx")).toBe(true);
  });

  it.each([
    { code: false, data: false, expected: [
      ".obsidian/plugins/easy-sync/main.js",
      ".obsidian/plugins/easy-sync/manifest.json",
      ".obsidian/plugins/easy-sync/styles.css",
    ] },
    { code: true, data: false, expected: [
      ".obsidian/plugins/easy-sync/main.js",
      ".obsidian/plugins/easy-sync/manifest.json",
      ".obsidian/plugins/easy-sync/styles.css",
      ".obsidian/plugins/example-plugin/main.js",
      ".obsidian/plugins/example-plugin/manifest.json",
      ".obsidian/plugins/example-plugin/styles.css",
    ] },
    { code: false, data: true, expected: [
      ".obsidian/plugins/easy-sync/main.js",
      ".obsidian/plugins/easy-sync/manifest.json",
      ".obsidian/plugins/easy-sync/styles.css",
    ] },
    { code: true, data: true, expected: [
      ".obsidian/plugins/easy-sync/main.js",
      ".obsidian/plugins/easy-sync/manifest.json",
      ".obsidian/plugins/easy-sync/styles.css",
      ".obsidian/plugins/example-plugin/data.json",
      ".obsidian/plugins/example-plugin/main.js",
      ".obsidian/plugins/example-plugin/manifest.json",
      ".obsidian/plugins/example-plugin/styles.css",
    ] },
  ])("requires plugin code participation before plugin data", async ({ code, data, expected }) => {
    const { scanner } = makeScanner(code, data);

    const result = await scanner.scanAll();

    expect(result.entries.map((entry) => entry.path).sort()).toEqual(expected.sort());
  });

  it.each([true, false])(
    "recognizes the installed folder from manifest.dir, not the plugin id (includeOwnPluginCode=%s)",
    async (includeOwnPluginCode) => {
      // A manual install can live in `.obsidian/plugins/EasySync` while the
      // manifest id stays `easy-sync`. The plugin's own data.json must never
      // become an ordinary sync-scoped file: every plan-review write would
      // otherwise invalidate the plan that was just reviewed (field loop).
      const directories: Record<string, { files: string[]; folders: string[] }> = {
        ".obsidian/plugins": {
          files: [],
          folders: [
            ".obsidian/plugins/EasySync",
            ".obsidian/plugins/example-plugin",
          ],
        },
        ".obsidian/plugins/EasySync": {
          files: [
            ".obsidian/plugins/EasySync/main.js",
            ".obsidian/plugins/EasySync/manifest.json",
            ".obsidian/plugins/EasySync/styles.css",
            ".obsidian/plugins/EasySync/data.json",
            ".obsidian/plugins/EasySync/state-v2.json",
          ],
          folders: [".obsidian/plugins/EasySync/tmp"],
        },
        ".obsidian/plugins/EasySync/tmp": {
          files: [".obsidian/plugins/EasySync/tmp/download.part"],
          folders: [],
        },
        ".obsidian/plugins/example-plugin": {
          files: [".obsidian/plugins/example-plugin/data.json"],
          folders: [],
        },
      };
      const adapter = {
        exists: vi.fn(async () => true),
        list: vi.fn(async (path: string) =>
          directories[path] ?? { files: [], folders: [] }),
        stat: vi.fn(async () => ({ size: content.byteLength, mtime: 1 })),
        readBinary: vi.fn(async () => content),
      };
      const vault = {
        configDir: ".obsidian",
        adapter,
        getFiles: vi.fn(() => []),
      } as unknown as Vault;
      const scanner = new LocalScanner(
        vault,
        {
          excludePaths: [".obsidian/"],
          includePaths: [".obsidian/plugins/"],
          maxFileSize: 50 * 1024 * 1024,
          includeOwnPluginCode,
          includePluginCode: true,
          includePluginData: true,
        },
        "easy-sync",
        ".obsidian/plugins/EasySync",
      );

      const result = await scanner.scanAll();

      expect(result.entries.map((entry) => entry.path).sort()).toEqual([
        ...(includeOwnPluginCode
          ? [
              ".obsidian/plugins/EasySync/main.js",
              ".obsidian/plugins/EasySync/manifest.json",
              ".obsidian/plugins/EasySync/styles.css",
            ]
          : []),
        ".obsidian/plugins/example-plugin/data.json",
      ].sort());
      expect(scanner.shouldSyncPath(
        ".obsidian/plugins/EasySync/data.json",
      )).toBe(false);
      expect(scanner.shouldSyncPath(
        ".obsidian/plugins/EasySync/state-v2.json",
      )).toBe(false);
      expect(scanner.shouldSyncFolderPath(
        ".obsidian/plugins/EasySync/tmp",
      )).toBe(false);
    },
  );

  it("normalizes full folder paths and never scans EasySync logs twice", async () => {
    const { scanner, adapter } = makeScanner(true, true);

    await scanner.scanAll();

    expect(adapter.list).not.toHaveBeenCalledWith(
      expect.stringContaining(".obsidian/plugins/.obsidian/plugins"),
    );
    expect(adapter.list).not.toHaveBeenCalledWith(".obsidian/plugins/easy-sync/logs");
    expect(adapter.list).not.toHaveBeenCalledWith(".obsidian/plugins/easy-sync/tmp");
    expect(adapter.list).not.toHaveBeenCalledWith(".obsidian/plugins/easy-sync/state");
    expect(adapter.list).not.toHaveBeenCalledWith(".obsidian/plugins/easy-sync/objects");
    expect(adapter.list).not.toHaveBeenCalledWith(".obsidian/plugins/easy-sync/runtime");
    expect(adapter.list).not.toHaveBeenCalledWith(".obsidian/plugins/example-plugin/runtime");
    expect(adapter.list).toHaveBeenCalledTimes(3);
  });

  it("keeps EasySync self-sync outside the community-plugin owner", async () => {
    const { scanner } = makeScanner(
      true,
      true,
      { mode: "all", pluginIds: [] },
      { mode: "all", pluginIds: [] },
      false,
    );

    const result = await scanner.scanAll();

    expect(result.entries.map((entry) => entry.path).sort()).toEqual([
      ".obsidian/plugins/example-plugin/data.json",
      ".obsidian/plugins/example-plugin/main.js",
      ".obsidian/plugins/example-plugin/manifest.json",
      ".obsidian/plugins/example-plugin/styles.css",
    ]);
    expect(scanner.shouldSyncPath(
      ".obsidian/plugins/easy-sync/main.js",
    )).toBe(false);
    expect(scanner.shouldSyncFolderPath(
      ".obsidian/plugins/easy-sync",
    )).toBe(false);
    expect(scanner.shouldSyncFolderPath(".obsidian/plugins")).toBe(true);
    expect(scanner.shouldSyncPath(
      ".obsidian/plugins/example-plugin/main.js",
    )).toBe(true);
  });

  it("filters community plugin code and data independently in selected mode", async () => {
    const { scanner } = makeScanner(
      true,
      true,
      { mode: "selected", pluginIds: ["example-plugin"] },
      { mode: "selected", pluginIds: [] },
    );

    const result = await scanner.scanAll();

    expect(result.entries.map((entry) => entry.path).sort()).toEqual([
      ".obsidian/plugins/easy-sync/main.js",
      ".obsidian/plugins/easy-sync/manifest.json",
      ".obsidian/plugins/easy-sync/styles.css",
      ".obsidian/plugins/example-plugin/main.js",
      ".obsidian/plugins/example-plugin/manifest.json",
      ".obsidian/plugins/example-plugin/styles.css",
    ]);
    expect(scanner.shouldSyncPath(".obsidian/plugins/example-plugin/data.json")).toBe(false);
  });

  it("keeps device-local plugin exclusions outside an all-mode scan", async () => {
    const { scanner } = makeScanner(
      true,
      true,
      {
        mode: "all",
        pluginIds: [],
        ignoredPluginIds: ["example-plugin"],
      },
      {
        mode: "all",
        pluginIds: [],
        ignoredPluginIds: ["example-plugin"],
      },
    );

    const result = await scanner.scanAll();

    expect(result.entries.map((entry) => entry.path).sort()).toEqual([
      ".obsidian/plugins/easy-sync/main.js",
      ".obsidian/plugins/easy-sync/manifest.json",
      ".obsidian/plugins/easy-sync/styles.css",
    ]);
    expect(scanner.shouldSyncPath(
      ".obsidian/plugins/example-plugin/main.js",
    )).toBe(false);
    expect(scanner.shouldSyncPath(
      ".obsidian/plugins/example-plugin/data.json",
    )).toBe(false);
  });

  it("exposes the same plugin path filter for remote snapshots", () => {
    const { scanner } = makeScanner(true, false);

    expect(scanner.shouldSyncPath(".obsidian/plugins/example-plugin/main.js")).toBe(true);
    expect(scanner.shouldSyncPath(".obsidian/plugins/example-plugin/runtime/cache.json")).toBe(false);
    expect(scanner.shouldSyncPath(".obsidian/plugins/example-plugin/data.json")).toBe(false);
    expect(scanner.shouldSyncPath(".obsidian/plugins/easy-sync/tmp/download.part")).toBe(false);
  });

  it.each([
    ".obsidian/plugins/easy-sync/state-v2.authority.json",
    ".obsidian/plugins/easy-sync/state-v2.authority.next.json",
    ".obsidian/plugins/easy-sync/state-v2-indexeddb-recovery",
    ".obsidian/plugins/easy-sync/state-v2-indexeddb-recovery/checkpoint-000000000003.json",
    ".obsidian/plugins/easy-sync/state-v2-indexeddb-recovery/commit-000000000004.json.next",
    ".obsidian/plugins/easy-sync/state-v2.manifest.retired.json",
    ".obsidian/plugins/easy-sync/state-v2.rollback.json",
    ".obsidian/plugins/easy-sync/state-v2.reactivation-archive-123.json",
    ".obsidian/plugins/easy-sync/state-v2.reactivation-archive-123.json.next",
    `.obsidian/plugins/easy-sync/state-v2.corrupt-source-${"a".repeat(64)}.json`,
    `.obsidian/plugins/easy-sync/state-v2.corrupt-source-${"a".repeat(64)}.json.next`,
    ".obsidian/plugins/easy-sync/state-v2.corrupt-recovery.json",
    ".obsidian/plugins/easy-sync/state-v2.corrupt-recovery.next.json",
  ])("keeps V2 authority and downgrade evidence local: %s", (path) => {
    expect(isEasySyncInternalPath(path)).toBe(true);
  });
});

describe("LocalScanner folder topology", () => {
  const config: ScanConfig = {
    excludePaths: [".obsidian/"],
    includePaths: [".obsidian/snippets/"],
    maxFileSize: 50 * 1024 * 1024,
    includePluginCode: false,
    includePluginData: false,
  };

  it("combines file parent chains, loaded empty folders, and adapter-only included folders", async () => {
    const note = Object.assign(new TFile("Projects/Active/note.md"), {
      stat: { size: content.byteLength, mtime: 1 },
    });
    const adapter = {
      exists: vi.fn(async () => true),
      list: vi.fn(async (path: string) => {
        if (path === ".obsidian/snippets") {
          return { files: [], folders: [".obsidian/snippets/mobile"] };
        }
        if (path === ".obsidian/snippets/mobile") {
          return { files: [], folders: [] };
        }
        return { files: [], folders: [] };
      }),
      stat: vi.fn(async () => ({ size: content.byteLength, mtime: 1 })),
      readBinary: vi.fn(async () => content),
    };
    const vault = {
      adapter,
      getFiles: vi.fn(() => [note]),
      getAllLoadedFiles: vi.fn(() => [
        note,
        new TFolder("Projects"),
        new TFolder("Projects/Active"),
        new TFolder("Empty"),
        new TFolder("Excluded"),
      ]),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, {
      ...config,
      excludePaths: [".obsidian/", "Excluded/"],
    });

    const result = await scanner.scanAll();

    expect(result.folders).toEqual([
      { path: ".obsidian" },
      { path: ".obsidian/snippets" },
      { path: ".obsidian/snippets/mobile" },
      { path: "Empty" },
      { path: "Projects" },
      { path: "Projects/Active" },
    ]);
    expect(result.folderScanComplete).toBe(true);
    expect(result.folderScanFailures).toEqual([]);
  });

  it("reports examined files against the vault file list", async () => {
    const files = [0, 1, 2].map((index) =>
      Object.assign(new TFile(`note-${index}.md`), {
        stat: { size: content.byteLength, mtime: 1 },
      }));
    const adapter = {
      exists: vi.fn(async () => true),
      list: vi.fn(async () => ({ files: [], folders: [] })),
      stat: vi.fn(async () => ({ size: content.byteLength, mtime: 1 })),
      readBinary: vi.fn(async () => content),
    };
    const vault = {
      adapter,
      getFiles: vi.fn(() => files),
      getAllLoadedFiles: vi.fn(() => files),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, {
      excludePaths: [],
      includePaths: [],
      maxFileSize: 50 * 1024 * 1024,
      includePluginCode: false,
      includePluginData: false,
    });

    const reports: Array<[number, number | undefined]> = [];
    const result = await scanner.scanAll((current, total) => {
      reports.push([current, total]);
    });

    expect(result.entries).toHaveLength(3);
    expect(reports).toEqual([[3, 3]]);
  });

  it("omits the vault-file denominator when include paths extend the scan", async () => {
    const files = [0, 1, 2].map((index) =>
      Object.assign(new TFile(`note-${index}.md`), {
        stat: { size: content.byteLength, mtime: 1 },
      }));
    const adapter = {
      exists: vi.fn(async () => true),
      list: vi.fn(async () => ({ files: [], folders: [] })),
      stat: vi.fn(async () => ({ size: content.byteLength, mtime: 1 })),
      readBinary: vi.fn(async () => content),
    };
    const vault = {
      adapter,
      getFiles: vi.fn(() => files),
      getAllLoadedFiles: vi.fn(() => files),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, {
      excludePaths: [],
      includePaths: [".obsidian/snippets/"],
      maxFileSize: 50 * 1024 * 1024,
      includePluginCode: false,
      includePluginData: false,
    });

    const reports: Array<[number, number | undefined]> = [];
    await scanner.scanAll((current, total) => {
      reports.push([current, total]);
    });

    expect(reports).toEqual([[3, undefined]]);
  });

  it("keeps file sync complete but rejects folder shadow when folder enumeration is unavailable", async () => {
    const adapter = {
      exists: vi.fn(async () => false),
      list: vi.fn(async () => ({ files: [], folders: [] })),
      stat: vi.fn(async () => ({ size: content.byteLength, mtime: 1 })),
      readBinary: vi.fn(async () => content),
    };
    const vault = {
      adapter,
      getFiles: vi.fn(() => []),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, config);

    const result = await scanner.scanAll();

    expect(result.complete).toBe(true);
    expect(result.folderScanComplete).toBe(false);
    expect(result.folderScanFailures).toEqual(["/"]);
  });

  it("fails the folder snapshot closed on normalized folder collisions", async () => {
    const adapter = {
      exists: vi.fn(async () => false),
      list: vi.fn(async () => ({ files: [], folders: [] })),
      stat: vi.fn(async () => ({ size: content.byteLength, mtime: 1 })),
      readBinary: vi.fn(async () => content),
    };
    const vault = {
      adapter,
      getFiles: vi.fn(() => []),
      getAllLoadedFiles: vi.fn(() => [
        new TFolder("Notes"),
        new TFolder("notes"),
      ]),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, { ...config, includePaths: [] });

    const result = await scanner.scanAll();

    expect(result.complete).toBe(true);
    expect(result.folderScanComplete).toBe(false);
    expect(result.folderScanFailures).toEqual(["Notes", "notes"]);
  });
});

describe("LocalScanner device-local folder exclusions", () => {
  it("normalizes separators, removes config paths, deduplicates case-insensitively, and collapses nested folders", () => {
    expect(normalizeExcludedFolders([
      " Notes\\Private/ ",
      "notes/private",
      "Notes/Private/Archive",
      "Projects/Local",
      ".obsidian",
      ".obsidian/themes",
      "",
      "/",
    ], ".obsidian")).toEqual([
      "Notes/Private",
      "Projects/Local",
    ]);
  });

  it("matches exact folder boundaries case-insensitively without excluding siblings", () => {
    const vault = {
      adapter: {},
      getFiles: vi.fn(() => []),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, {
      excludePaths: [],
      includePaths: [],
      excludedFolders: ["Private"],
      maxFileSize: 50 * 1024 * 1024,
    });

    expect(scanner.shouldSyncPath("Private")).toBe(false);
    expect(scanner.shouldSyncPath("private/note.md")).toBe(false);
    expect(scanner.shouldSyncPath("PRIVATE/Nested/note.md")).toBe(false);
    expect(scanner.shouldSyncPath("Private-old/note.md")).toBe(true);
    expect(scanner.shouldSyncPath("Public/Private/note.md")).toBe(true);
  });

  it("keeps user folder exclusions stronger than technical include paths", () => {
    const vault = {
      adapter: {},
      getFiles: vi.fn(() => []),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, {
      excludePaths: [],
      includePaths: ["Shared/"],
      excludedFolders: ["Shared"],
      maxFileSize: 50 * 1024 * 1024,
    });

    expect(scanner.shouldSyncPath("Shared/note.md")).toBe(false);
  });

  it("does not report intentionally excluded files as skipped", async () => {
    const adapter = {
      read: vi.fn().mockRejectedValue(new Error("missing")),
      write: vi.fn().mockResolvedValue(undefined),
      stat: vi.fn().mockResolvedValue({ size: content.byteLength, mtime: 1 }),
      readBinary: vi.fn().mockResolvedValue(content),
      list: vi.fn().mockResolvedValue({ files: [], folders: [] }),
    };
    const vault = {
      adapter,
      getFiles: vi.fn(() => [
        { path: "Private/secret.md", stat: { size: content.byteLength, mtime: 1 } },
        { path: "Public/note.md", stat: { size: content.byteLength, mtime: 1 } },
      ]),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, {
      excludePaths: [],
      includePaths: [],
      excludedFolders: ["Private"],
      maxFileSize: 50 * 1024 * 1024,
    });

    const result = await scanner.scanAll();

    expect(result.entries.map((entry) => entry.path)).toEqual(["Public/note.md"]);
    expect(result.skippedCount).toBe(0);
    expect(adapter.readBinary).toHaveBeenCalledTimes(1);
  });
});

describe("LocalScanner large file boundary", () => {
  it("includes files within the default limit (512 MB) and skips larger files", async () => {
    const adapter = {
      stat: vi.fn(async (path: string) => ({
        size: path === "large.mp4" ? 57 * 1024 * 1024 : 513 * 1024 * 1024,
        mtime: 1,
      })),
      readBinary: vi.fn(async () => content),
      list: vi.fn(async () => ({ files: [], folders: [] })),
    };
    const vault = {
      adapter,
      getFiles: vi.fn(() => [{ path: "large.mp4" }, { path: "too-large.zip" }]),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault);

    const result = await scanner.scanAll();

    expect(result.entries.map((entry) => entry.path)).toContain("large.mp4");
    expect(result.skippedLarge).toEqual(["too-large.zip"]);
  });

  it("keeps the installed self-sync bundle above the ceiling (self-sync has no switch)", async () => {
    // manifest.dir may differ from the manifest id on a manual install, so the
    // exemption must follow the real folder rather than the id-derived path.
    const pluginDir = ".obsidian/plugins/EasySync";
    const mainJs = `${pluginDir}/main.js`;
    const oversized = new Uint8Array(2 * 1024 * 1024).buffer;
    const adapter = {
      exists: vi.fn(async () => true),
      list: vi.fn(async (path: string) => path === pluginDir
        ? { files: [mainJs], folders: [] }
        : { files: [], folders: [] }),
      stat: vi.fn(async (path: string) => ({
        size: path === mainJs ? oversized.byteLength : 3 * 1024 * 1024,
        mtime: 1,
      })),
      readBinary: vi.fn(async () => oversized),
    };
    const vault = {
      configDir: ".obsidian",
      adapter,
      getFiles: vi.fn(() => [{
        path: "huge.mp4",
        stat: { size: 3 * 1024 * 1024, mtime: 1 },
      }]),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, {
      excludePaths: [".obsidian/"],
      includePaths: [`${pluginDir}/`],
      maxFileSize: 1024 * 1024,
      includeOwnPluginCode: true,
      includePluginCode: false,
      includePluginData: false,
    }, "easy-sync", pluginDir);

    const result = await scanner.scanAll();

    // The ordinary oversized file is still skipped visibly.
    expect(result.skippedLarge).toEqual(["huge.mp4"]);
    expect(result.entries.map((entry) => entry.path)).toEqual([mainJs]);
    expect(result.entries[0].size).toBe(oversized.byteLength);
    // Write-time inspection and the delete-wave stat probe use the same gate;
    // a skipped bundle here would make its receipt unsettleable.
    await expect(scanner.inspectFile(mainJs)).resolves.toMatchObject({
      status: "present",
    });
    await expect(scanner.inspectFileStat(mainJs)).resolves.toMatchObject({
      status: "present",
    });
  });

  it("stops the walk at the next file boundary when the round cancel aborts the scan", async () => {
    // First sync over a big vault reads every file whole; a cancel must end
    // the walk instead of running to completion (2026-11-23 field report: a
    // phone sat on "scanning local files" for a day with no way out).
    const controller = new AbortController();
    const readBinary = vi.fn(async (path: string) => {
      // Cancel lands while the third file is being read.
      if (path === "note-2.md") controller.abort();
      return content;
    });
    const files = [0, 1, 2, 3, 4].map((index) =>
      Object.assign(new TFile(`note-${index}.md`), {
        stat: { size: content.byteLength, mtime: 1 },
      }));
    const adapter = {
      stat: vi.fn(async () => ({ size: content.byteLength, mtime: 1 })),
      readBinary,
      read: vi.fn(async () => JSON.stringify({ format: 1, entries: {} })),
      write: vi.fn(async () => {}),
      list: vi.fn(async () => ({ files: [], folders: [] })),
    };
    const vault = {
      adapter,
      getFiles: vi.fn(() => files),
      getAllLoadedFiles: vi.fn(() => files),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, {
      excludePaths: [],
      includePaths: [],
      maxFileSize: 50 * 1024 * 1024,
      includePluginCode: false,
      includePluginData: false,
    });

    const result = await scanner.scanAll(undefined, controller.signal);

    expect(result.aborted).toBe(true);
    // The walk stopped instead of hashing the remaining files.
    expect(readBinary).toHaveBeenCalledTimes(3);
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "note-0.md",
      "note-1.md",
      "note-2.md",
    ]);
    // A partial walk is never a healthy scan and never publishes a complete
    // view — but the three hashes already paid for are upserted, so the next
    // attempt can resume instead of re-reading them.
    expect(result.complete).toBe(false);
    expect(result.folderScanComplete).toBe(false);
    expect(adapter.write).toHaveBeenCalledTimes(1);
    const persisted = JSON.parse(String(adapter.write.mock.calls[0][1]));
    expect(Object.keys(persisted.entries).sort()).toEqual([
      "note-0.md",
      "note-1.md",
      "note-2.md",
    ]);
  });

  it("resumes a cancelled first scan from the persisted hashes", async () => {
    // The field failure was a phone stuck on "scanning local files" for a
    // day: every host freeze discarded every hash, so each retry began from
    // zero. The interrupted walk must hand its prefix to the next scan.
    const controller = new AbortController();
    const files = [0, 1, 2, 3, 4].map((index) =>
      Object.assign(new TFile(`note-${index}.md`), {
        stat: { size: content.byteLength, mtime: 1 },
      }));
    const firstAdapter = {
      stat: vi.fn(async () => ({ size: content.byteLength, mtime: 1 })),
      readBinary: vi.fn(async (path: string) => {
        if (path === "note-2.md") controller.abort();
        return content;
      }),
      read: vi.fn(async () => { throw new Error("no cache"); }),
      write: vi.fn(async () => {}),
      list: vi.fn(async () => ({ files: [], folders: [] })),
    };
    const firstScanner = new LocalScanner({
      adapter: firstAdapter,
      getFiles: vi.fn(() => files),
      getAllLoadedFiles: vi.fn(() => files),
    } as unknown as Vault, {
      excludePaths: [],
      includePaths: [],
      maxFileSize: 50 * 1024 * 1024,
      includePluginCode: false,
      includePluginData: false,
    });

    const interrupted = await firstScanner.scanAll(undefined, controller.signal);

    expect(interrupted.aborted).toBe(true);
    const persistedCache = String(firstAdapter.write.mock.calls[0][1]);

    const secondRead = vi.fn(async () => content);
    const secondAdapter = {
      stat: vi.fn(async () => ({ size: content.byteLength, mtime: 1 })),
      readBinary: secondRead,
      read: vi.fn(async () => persistedCache),
      write: vi.fn(async () => {}),
      list: vi.fn(async () => ({ files: [], folders: [] })),
    };
    const secondScanner = new LocalScanner({
      adapter: secondAdapter,
      getFiles: vi.fn(() => files),
      getAllLoadedFiles: vi.fn(() => files),
    } as unknown as Vault, {
      excludePaths: [],
      includePaths: [],
      maxFileSize: 50 * 1024 * 1024,
      includePluginCode: false,
      includePluginData: false,
    });

    const resumed = await secondScanner.scanAll();

    expect(resumed.complete).toBe(true);
    expect(secondRead.mock.calls.map(([path]) => path)).toEqual([
      "note-3.md",
      "note-4.md",
    ]);
  });

  it("still finishes the whole walk when the round signal never aborts", async () => {
    const controller = new AbortController();
    const files = [0, 1, 2].map((index) =>
      Object.assign(new TFile(`note-${index}.md`), {
        stat: { size: content.byteLength, mtime: 1 },
      }));
    const adapter = {
      stat: vi.fn(async () => ({ size: content.byteLength, mtime: 1 })),
      readBinary: vi.fn(async () => content),
      read: vi.fn(async () => JSON.stringify({ format: 1, entries: {} })),
      write: vi.fn(async () => {}),
      list: vi.fn(async () => ({ files: [], folders: [] })),
    };
    const vault = {
      adapter,
      getFiles: vi.fn(() => files),
      getAllLoadedFiles: vi.fn(() => files),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, {
      excludePaths: [],
      includePaths: [],
      maxFileSize: 50 * 1024 * 1024,
      includePluginCode: false,
      includePluginData: false,
    });

    const result = await scanner.scanAll(undefined, controller.signal);

    expect(result.aborted).toBeUndefined();
    expect(result.complete).toBe(true);
    expect(result.entries).toHaveLength(3);
    expect(adapter.write).toHaveBeenCalledTimes(1);
  });

  it("checkpoints the scan cache every 200 hashes during a long walk", async () => {
    // A host can freeze mid-scan at any point; the checkpoint bounds the
    // rework to the files hashed since the last write instead of the whole
    // walk. Three writes for 450 files: checkpoints at 200 and 400, then the
    // tail save flushes the last 50.
    const files = Array.from({ length: 450 }, (_, index) =>
      Object.assign(new TFile(`note-${index}.md`), {
        stat: { size: content.byteLength, mtime: 1 },
      }));
    const adapter = {
      stat: vi.fn(async () => ({ size: content.byteLength, mtime: 1 })),
      readBinary: vi.fn(async () => content),
      read: vi.fn(async () => JSON.stringify({ format: 1, entries: {} })),
      write: vi.fn(async () => {}),
      list: vi.fn(async () => ({ files: [], folders: [] })),
    };
    const scanner = new LocalScanner({
      adapter,
      getFiles: vi.fn(() => files),
      getAllLoadedFiles: vi.fn(() => files),
    } as unknown as Vault, {
      excludePaths: [],
      includePaths: [],
      maxFileSize: 50 * 1024 * 1024,
      includePluginCode: false,
      includePluginData: false,
    });

    const result = await scanner.scanAll();

    expect(result.complete).toBe(true);
    expect(adapter.write).toHaveBeenCalledTimes(3);
    const firstCheckpoint = JSON.parse(String(adapter.write.mock.calls[0][1]));
    expect(Object.keys(firstCheckpoint.entries)).toHaveLength(200);
  });

  it("reuses TFile.stat for regular vault files instead of re-statting each path", async () => {
    const adapter = {
      stat: vi.fn(async () => ({ size: content.byteLength, mtime: 1 })),
      readBinary: vi.fn(async () => content),
      read: vi.fn(async () => JSON.stringify({ format: 1, entries: {} })),
      write: vi.fn(async () => {}),
      list: vi.fn(async () => ({ files: [], folders: [] })),
    };
    const vault = {
      adapter,
      getFiles: vi.fn(() => [{
        path: "note.md",
        stat: { size: content.byteLength, mtime: 1 },
      }]),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, {
      excludePaths: [],
      includePaths: [],
      maxFileSize: 50 * 1024 * 1024,
      includePluginCode: false,
      includePluginData: false,
    });

    const result = await scanner.scanAll();

    expect(result.entries.map((entry) => entry.path)).toEqual(["note.md"]);
    expect(adapter.stat).not.toHaveBeenCalled();
  });

  it("writes scan-cache only when entries actually change", async () => {
    const adapter = {
      stat: vi.fn(async () => ({ size: content.byteLength, mtime: 1 })),
      readBinary: vi.fn(async () => content),
      read: vi.fn(async () => JSON.stringify({ format: 1, entries: {} })),
      write: vi.fn(async () => {}),
      list: vi.fn(async () => ({ files: [], folders: [] })),
    };
    const vault = {
      adapter,
      getFiles: vi.fn(() => [{
        path: "note.md",
        stat: { size: content.byteLength, mtime: 1 },
      }]),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, {
      excludePaths: [],
      includePaths: [],
      maxFileSize: 50 * 1024 * 1024,
      includePluginCode: false,
      includePluginData: false,
    });

    const first = await scanner.scanAll();
    await scanner.scanAll();

    expect(adapter.write).toHaveBeenCalledTimes(1);
    const persisted = JSON.parse(adapter.write.mock.calls[0]![1] as string);
    expect(first.entries[0]?.quickXorHash).toMatch(/^[A-Za-z0-9+/]{27}=$/);
    expect(persisted.entries["note.md"].quickXorHash).toBe(
      first.entries[0]?.quickXorHash,
    );
  });

  it("records a bounded per-path local change history across scan rounds", async () => {
    let cacheJson = JSON.stringify({ format: 1, entries: {} });
    const contentB = new TextEncoder().encode("test2").buffer;
    let fileStat = { size: content.byteLength, mtime: 1 };
    const adapter = {
      stat: vi.fn(async () => fileStat),
      readBinary: vi.fn(async () => content),
      read: vi.fn(async () => cacheJson),
      write: vi.fn(async (_path: string, value: string) => {
        cacheJson = value;
      }),
      list: vi.fn(async () => ({ files: [], folders: [] })),
    };
    const makeVault = () => ({
      adapter,
      getFiles: vi.fn(() => [{
        path: "note.md",
        stat: fileStat,
      }]),
    }) as unknown as Vault;
    const config = {
      excludePaths: [],
      includePaths: [],
      maxFileSize: 50 * 1024 * 1024,
      includePluginCode: false,
      includePluginData: false,
    };
    const scanner = new LocalScanner(makeVault(), config);
    await scanner.scanAll();
    expect(scanner.pathHistory("note.md")).toHaveLength(0);

    // Next round: different bytes and stat → the previous snapshot becomes
    // one history entry (self-computed hash/size/mtime + observedAt).
    fileStat = { size: contentB.byteLength, mtime: 2 };
    adapter.readBinary = vi.fn(async () => contentB);
    await scanner.scanAll();

    const history = scanner.pathHistory("note.md");
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      size: content.byteLength,
      hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      observedAt: expect.any(Number),
    });

    // The chain survives a restart through the persisted scan cache.
    const restarted = new LocalScanner(makeVault(), config);
    await restarted.scanAll();
    const restored = restarted.pathHistory("note.md");
    expect(restored).toHaveLength(1);
    expect(restored[0]).toEqual(history[0]);
  });

  it("reports scan cost facts for the diagnostic summary", async () => {
    // Diagnostic only: the run summary prints these numbers so a field report
    // can tell "big vault" from "stuck" without a debug build.
    const files = [0, 1].map((index) => ({
      path: `note-${index}.md`,
      stat: { size: content.byteLength, mtime: 1 },
    }));
    const adapter = {
      read: vi.fn(async () => JSON.stringify({ format: 1, entries: {} })),
      write: vi.fn(async () => undefined),
      stat: vi.fn(async () => ({ size: content.byteLength, mtime: 1 })),
      readBinary: vi.fn(async () => content),
      list: vi.fn(async () => ({ files: [], folders: [] })),
    };
    const vault = {
      adapter,
      getFiles: vi.fn(() => files),
      getAllLoadedFiles: vi.fn(() => []),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, {
      excludePaths: [],
      includePaths: [],
      maxFileSize: 50 * 1024 * 1024,
    });

    const cold = await scanner.scanAll();
    expect(cold.metrics).toMatchObject({
      files: 2,
      bytes: content.byteLength * 2,
      cacheHits: 0,
    });
    expect(cold.metrics!.readMs).toBeGreaterThanOrEqual(0);
    expect(cold.metrics!.hashMs).toBeGreaterThanOrEqual(0);

    const warm = await scanner.scanAll();
    expect(warm.metrics).toMatchObject({
      files: 2,
      bytes: content.byteLength * 2,
      cacheHits: 2,
      readMs: 0,
      hashMs: 0,
    });
    expect(adapter.readBinary).toHaveBeenCalledTimes(2);
  });
});

describe("LocalScanner scan cache global history bounds", () => {  const GLOBAL_ENTRY_LIMIT = 20_000;
  const GLOBAL_BYTE_LIMIT = 8 * 1024 * 1024;
  const LOW_WATER = 0.9;

  /** Seed `pathCount` paths x `entriesPerPath` entries with globally distinct
   *  observedAt increasing with path order, so "oldest" is exactly the first
   *  paths. The default matches the per-path cap (4, 2026-11-23); raw caches
   *  written under the old 16-entry cap are trimmed on load by the parser. */
  function seedHistoryCache(
    pathCount: number,
    hash: string,
    entriesPerPath = 4,
  ) {
    const histories: Record<string, unknown[]> = {};
    const paths: string[] = [];
    for (let pathIndex = 0; pathIndex < pathCount; pathIndex += 1) {
      const path = `history/path-${String(pathIndex).padStart(4, "0")}.md`;
      paths.push(path);
      const entries = [];
      for (let entryIndex = 0; entryIndex < entriesPerPath; entryIndex += 1) {
        entries.push({
          mtime: pathIndex + entryIndex,
          size: entryIndex,
          hash,
          binary: false,
          observedAt: pathIndex * entriesPerPath + entryIndex + 1,
        });
      }
      histories[path] = entries;
    }
    return {
      paths,
      cacheJson: JSON.stringify({ format: 2, entries: {}, histories }),
    };
  }

  function makeSeededScanner(cacheJson: string) {
    const adapter = {
      read: vi.fn(async () => cacheJson),
      write: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
      list: vi.fn(async () => ({ files: [], folders: [] })),
      stat: vi.fn(async () => null),
      readBinary: vi.fn(async () => new ArrayBuffer(0)),
    };
    const vault = {
      configDir: ".obsidian",
      adapter,
      getFiles: vi.fn(() => []),
      getAllLoadedFiles: vi.fn(() => []),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, {
      excludePaths: [],
      includePaths: [],
      maxFileSize: 50 * 1024 * 1024,
      includePluginCode: false,
      includePluginData: false,
    });
    return { scanner, adapter };
  }

  function totalEntries(scanner: LocalScanner, paths: string[]): number {
    return paths.reduce(
      (sum, path) => sum + scanner.pathHistory(path).length,
      0,
    );
  }

  function totalBytes(scanner: LocalScanner, paths: string[]): number {
    let bytes = 0;
    for (const path of paths) {
      for (const entry of scanner.pathHistory(path)) {
        bytes += JSON.stringify(entry).length;
      }
    }
    return bytes;
  }

  it("trims a pre-existing 16-entry chain to the current 4-entry cap on load", async () => {
    // Caches written before 2026-11-23 can hold 16 entries per path. The
    // parser applies the current cap on read, so the next checkpoint/save
    // writes the smaller shape without a migration step.
    const { paths, cacheJson } = seedHistoryCache(1, "c".repeat(64), 16);
    const { scanner } = makeSeededScanner(cacheJson);
    await scanner.scanAll();

    const retained = scanner.pathHistory(paths[0]!);
    expect(retained).toHaveLength(4);
    // The newest four survive; the oldest twelve are gone.
    expect(retained.map((entry) => entry.observedAt)).toEqual([
      13, 14, 15, 16,
    ]);
  });

  it("evicts the oldest entries across paths down to the 20,000-entry low-water mark on load", async () => {
    // 5,500 paths x 4 entries = 22,000 seeded entries (the per-path cap is 4
    // since 2026-11-23); this stays well under the byte cap, so entries bind.
    const { paths, cacheJson } = seedHistoryCache(5_500, "a".repeat(64));
    expect(cacheJson.length).toBeLessThan(GLOBAL_BYTE_LIMIT);

    const { scanner, adapter } = makeSeededScanner(cacheJson);
    await scanner.scanAll();

    const entryTarget = Math.floor(GLOBAL_ENTRY_LIMIT * LOW_WATER);
    expect(totalEntries(scanner, paths)).toBe(entryTarget);
    // 22,000 seeded - 18,000 retained = 4,000 oldest entries evicted, which
    // is exactly the first 1,000 paths.
    expect(scanner.pathHistory(paths[0]!)).toHaveLength(0);
    expect(scanner.pathHistory(paths[999]!)).toHaveLength(0);
    expect(scanner.pathHistory(paths[1_000]!)).toHaveLength(4);
    expect(scanner.pathHistory(paths[1_000]!)[0]).toMatchObject({
      observedAt: 4_001,
    });
    const newest = scanner.pathHistory(paths[5_499]!);
    expect(newest).toHaveLength(4);
    expect(newest[newest.length - 1]).toMatchObject({ observedAt: 22_000 });

    // The shrunk cache is persisted and a second load leaves it untouched.
    const persisted = adapter.write.mock.calls[0]?.[1] as string | undefined;
    expect(persisted).toBeTruthy();
    const second = makeSeededScanner(persisted!);
    await second.scanner.scanAll();
    expect(totalEntries(second.scanner, paths)).toBe(entryTarget);
    const retainedPaths = (target: LocalScanner) => paths.filter(
      (path) => target.pathHistory(path).length > 0,
    );
    expect(retainedPaths(second.scanner)).toEqual(retainedPaths(scanner));
    expect(second.adapter.write).not.toHaveBeenCalled();
  });

  it("evicts by the approximate 8 MB byte cap when oversized entries bind first", async () => {
    // 1,200 paths x 4 entries x ~2 KB hashes is ~10 MB: over the byte cap while
    // staying far below the 20,000-entry cap.
    const { paths, cacheJson } = seedHistoryCache(1_200, "b".repeat(2_048));
    expect(cacheJson.length).toBeGreaterThan(GLOBAL_BYTE_LIMIT);

    const { scanner } = makeSeededScanner(cacheJson);
    await scanner.scanAll();

    const byteTarget = Math.floor(GLOBAL_BYTE_LIMIT * LOW_WATER);
    const retained = totalEntries(scanner, paths);
    expect(retained).toBeGreaterThan(0);
    expect(retained).toBeLessThan(4_800);
    expect(totalBytes(scanner, paths)).toBeLessThanOrEqual(byteTarget);
    // Oldest paths lost their chains; the newest path is fully retained.
    expect(scanner.pathHistory(paths[0]!)).toHaveLength(0);
    const newest = scanner.pathHistory(paths[1_199]!);
    expect(newest).toHaveLength(4);
    expect(newest[newest.length - 1]).toMatchObject({ observedAt: 4_800 });
  });
});

describe("Preflight P0 — Included path failures make the scan incomplete", () => {
  const config: ScanConfig = {
    excludePaths: [".obsidian/"],
    includePaths: [".obsidian/plugins/"],
    maxFileSize: 50 * 1024 * 1024,
    includePluginCode: true,
    includePluginData: false,
  };

  it("records an included directory traversal failure", async () => {
    const adapter = {
      exists: vi.fn(async () => true),
      list: vi.fn(async () => {
        throw new Error("simulated list failure");
      }),
      stat: vi.fn(async () => ({ size: content.byteLength, mtime: 1 })),
      readBinary: vi.fn(async () => content),
    };
    const vault = {
      adapter,
      getFiles: vi.fn(() => []),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, config);

    const result = await scanner.scanAll();

    expect(result.failedPaths).toContain(".obsidian/plugins");
    expect(result.complete).toBe(false);
  });

  it("treats an explicitly included directory that does not exist as a healthy empty scope", async () => {
    const missingPath = ".obsidian/snippets";
    const adapter = {
      exists: vi.fn(async (path: string) => path !== missingPath),
      list: vi.fn(async (path: string) => {
        if (path === ".obsidian/themes") return { files: [], folders: [] };
        throw Object.assign(new Error("no such file"), { code: "ENOENT" });
      }),
      stat: vi.fn(async () => ({ size: content.byteLength, mtime: 1 })),
      readBinary: vi.fn(async () => content),
    };
    const vault = {
      adapter,
      getFiles: vi.fn(() => []),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, {
      ...config,
      includePaths: [".obsidian/themes/", ".obsidian/snippets/"],
    });

    const result = await scanner.scanAll();

    expect(result.failedPaths).toEqual([]);
    expect(result.complete).toBe(true);
    expect(adapter.list).not.toHaveBeenCalledWith(missingPath);
    expect(scanner.shouldSyncPath(".obsidian/snippets/mobile.css")).toBe(true);
  });

  it("keeps the scan incomplete when an included directory existence check fails", async () => {
    const adapter = {
      exists: vi.fn(async () => {
        throw new Error("simulated existence check failure");
      }),
      list: vi.fn(async () => ({ files: [], folders: [] })),
      stat: vi.fn(async () => ({ size: content.byteLength, mtime: 1 })),
      readBinary: vi.fn(async () => content),
    };
    const vault = {
      adapter,
      getFiles: vi.fn(() => []),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, config);

    const result = await scanner.scanAll();

    expect(result.failedPaths).toContain(".obsidian/plugins");
    expect(result.complete).toBe(false);
    expect(adapter.list).not.toHaveBeenCalled();
  });

  it("warns once per session for an included single file that is absent locally, and re-arms after it reappears", async () => {
    const missingPath = ".obsidian/bookmarks.json";
    const statEntry = { size: content.byteLength, mtime: 1 };
    let fileExists = false;
    const adapter = {
      exists: vi.fn(async () => true),
      list: vi.fn(async () => ({ files: [], folders: [] })),
      stat: vi.fn(async (path: string) =>
        path === missingPath && !fileExists ? null : statEntry),
      readBinary: vi.fn(async () => content),
    };
    const vault = {
      adapter,
      getFiles: vi.fn(() => []),
      getAllLoadedFiles: vi.fn(() => []),
    } as unknown as Vault;
    const diag = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const scanner = new LocalScanner(vault, {
      ...config,
      includePaths: [missingPath],
    });
    scanner.setDiag(diag as never);

    // First absence keeps the ordinary first warning.
    await scanner.scanAll();
    expect(diag.warn).toHaveBeenCalledTimes(1);
    expect(diag.warn).toHaveBeenCalledWith(
      "scan",
      `stat returned null for "${missingPath}", skipping`,
    );

    // A stable absence then repeats every cycle without a new warning, so a
    // configured-but-absent file cannot flood the anomaly log.
    await scanner.scanAll();
    await scanner.scanAll();
    expect(diag.warn).toHaveBeenCalledTimes(1);

    // Once the file is observed again, a later absence warns afresh.
    fileExists = true;
    await scanner.scanAll();
    fileExists = false;
    await scanner.scanAll();
    expect(diag.warn).toHaveBeenCalledTimes(2);
  });

  it("records a stat failure for a file found during included traversal", async () => {
    const path = ".obsidian/plugins/example-plugin/main.js";
    const adapter = {
      exists: vi.fn(async () => true),
      list: vi.fn(async () => ({ files: [path], folders: [] })),
      stat: vi.fn(async () => null),
      readBinary: vi.fn(async () => content),
    };
    const vault = {
      adapter,
      getFiles: vi.fn(() => []),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, config);

    const result = await scanner.scanAll();

    expect(result.failedPaths).toContain(path);
    expect(result.complete).toBe(false);
  });

  it("records a stat failure for a file reported by the vault", async () => {
    const path = "note.md";
    const adapter = {
      read: vi.fn(async () => JSON.stringify({
        format: 1,
        entries: {
          [path]: {
            mtime: 1,
            size: content.byteLength,
            hash: "aa".repeat(32),
            binary: false,
          },
        },
      })),
      list: vi.fn(async () => ({ files: [], folders: [] })),
      stat: vi.fn(async () => null),
      readBinary: vi.fn(async () => content),
      write: vi.fn(async () => undefined),
    };
    const vault = {
      adapter,
      getFiles: vi.fn(() => [{ path }]),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, {
      excludePaths: [],
      includePaths: [],
      maxFileSize: 50 * 1024 * 1024,
      includePluginCode: false,
      includePluginData: false,
    });

    const result = await scanner.scanAll();

    expect(result.failedPaths).toContain(path);
    expect(result.entries).toEqual([]);
  });

  it("records a content read failure for an included file", async () => {
    const path = ".obsidian/plugins/example-plugin/main.js";
    const adapter = {
      exists: vi.fn(async () => true),
      list: vi.fn(async () => ({ files: [path], folders: [] })),
      stat: vi.fn(async () => ({ size: content.byteLength, mtime: 1 })),
      readBinary: vi.fn(async () => { throw new Error("simulated read failure"); }),
    };
    const vault = {
      adapter,
      getFiles: vi.fn(() => []),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, config);

    const result = await scanner.scanAll();

    expect(result.failedPaths).toContain(path);
  });

  it("records the exact uncertain subtree when nested traversal fails", async () => {
    const nested = ".obsidian/plugins/example-plugin";
    const adapter = {
      exists: vi.fn(async () => true),
      list: vi.fn(async (path: string) => {
        if (path === ".obsidian/plugins") return { files: [], folders: [nested] };
        throw new Error("nested list failure");
      }),
      stat: vi.fn(async () => ({ size: content.byteLength, mtime: 1 })),
      readBinary: vi.fn(async () => content),
    };
    const vault = {
      adapter,
      getFiles: vi.fn(() => []),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, config);

    const result = await scanner.scanAll();

    expect(result.failedPaths).toContain(nested);
  });

  it("does not mark an excluded plugin data file as uncertain", async () => {
    const excludedPath = ".obsidian/plugins/example-plugin/data.json";
    const adapter = {
      exists: vi.fn(async () => true),
      list: vi.fn(async () => ({ files: [excludedPath], folders: [] })),
      stat: vi.fn(async () => { throw new Error("must not stat excluded path"); }),
      readBinary: vi.fn(async () => content),
    };
    const vault = {
      adapter,
      getFiles: vi.fn(() => []),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, config);

    const result = await scanner.scanAll();

    expect(result.failedPaths).toEqual([]);
    expect(adapter.stat).not.toHaveBeenCalled();
  });

  it("does not rewrite the scan cache when an incomplete traversal hashed nothing", async () => {
    const adapter = {
      exists: vi.fn(async () => true),
      read: vi.fn(async () => JSON.stringify({
        format: 1,
        entries: {
          "previous.md": {
            mtime: 1,
            size: content.byteLength,
            hash: "aa".repeat(32),
            binary: false,
          },
        },
      })),
      list: vi.fn(async () => { throw new Error("simulated list failure"); }),
      stat: vi.fn(async () => ({ size: content.byteLength, mtime: 1 })),
      readBinary: vi.fn(async () => content),
      write: vi.fn(async () => undefined),
    };
    const vault = {
      adapter,
      getFiles: vi.fn(() => []),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, config);

    const result = await scanner.scanAll();

    expect(result.failedPaths).toContain(".obsidian/plugins");
    expect(adapter.write).not.toHaveBeenCalled();
  });

  it("keeps prior entries and upserts new hashes after an incomplete traversal", async () => {
    // One unreadable file used to discard the whole round's cache work. It
    // must not: an incomplete walk may add content facts (upsert), it may
    // never infer deletions (prune) — DECISIONS 2026-11-23.03's boundary.
    const adapter = {
      exists: vi.fn(async () => true),
      read: vi.fn(async () => JSON.stringify({
        format: 1,
        entries: {
          "previous.md": {
            mtime: 1,
            size: content.byteLength,
            hash: "aa".repeat(32),
            binary: false,
          },
        },
      })),
      list: vi.fn(async () => ({ files: [], folders: [] })),
      stat: vi.fn(async () => ({ size: content.byteLength, mtime: 1 })),
      readBinary: vi.fn(async (path: string) => {
        if (path === "bad.md") throw new Error("simulated read failure");
        return content;
      }),
      write: vi.fn(async () => undefined),
    };
    const vault = {
      adapter,
      getFiles: vi.fn(() => [
        { path: "fresh.md", stat: { size: content.byteLength, mtime: 1 } },
        { path: "bad.md", stat: { size: content.byteLength, mtime: 1 } },
      ]),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, {
      excludePaths: [],
      includePaths: [],
      maxFileSize: 50 * 1024 * 1024,
    });

    const result = await scanner.scanAll();

    expect(result.complete).toBe(false);
    expect(result.failedPaths).toEqual(["bad.md"]);
    expect(adapter.write).toHaveBeenCalledTimes(1);
    const persisted = JSON.parse(String(adapter.write.mock.calls[0][1]));
    expect(Object.keys(persisted.entries).sort()).toEqual([
      "fresh.md",
      "previous.md",
    ]);
  });

  it("collects orphaned .easy-sync-recovery copies without entering entries", async () => {
    const adapter = {
      exists: vi.fn(async () => true),
      read: vi.fn(async () => { throw new Error("no cache"); }),
      list: vi.fn(async () => ({ files: [], folders: [] })),
      stat: vi.fn(async () => ({ size: content.byteLength, mtime: 1 })),
      readBinary: vi.fn(async () => content),
      write: vi.fn(async () => undefined),
    };
    const vault = {
      adapter,
      getFiles: vi.fn(() => [
        { path: "assets/photo.png", stat: { size: content.byteLength, mtime: 1 } },
        { path: "assets/photo.png.easy-sync-recovery", stat: { size: content.byteLength, mtime: 1 } },
        { path: "notes/note.md", stat: { size: content.byteLength, mtime: 1 } },
      ]),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, {
      includePaths: [],
      excludePaths: [],
    });

    const result = await scanner.scanAll();

    expect(result.recoveryCopies)
      .toEqual(["assets/photo.png.easy-sync-recovery"]);
    expect(result.entries.map((entry) => entry.path).sort())
      .toEqual(["assets/photo.png", "notes/note.md"]);
    expect(result.complete).toBe(true);
  });
});

describe("LocalScanner fresh-file stat quirk (2026-09-13 mobile receipt incident)", () => {
  // Android can report stat.size 0 for a file written moments ago while
  // readBinary already returns the full bytes. The entry must describe the
  // bytes it hashes: an entry carrying {size 0, hash of full content} reaches
  // the upload receipt gate and gets the plugin's own successful receipt
  // rejected, which blocked the mutation ledger on device.
  const reportContent = new TextEncoder().encode("r".repeat(2048)).buffer;

  function makeQuirkVault(options: {
    maxFileSize?: number;
    includePaths?: string[];
    listedFiles?: string[];
    vaultFilePath?: string;
    seededCache?: string;
    readBinaryResult?: ArrayBuffer;
  } = {}) {
    const adapter = {
      exists: vi.fn(async () => true),
      list: vi.fn(async () => ({ files: options.listedFiles ?? [], folders: [] })),
      stat: vi.fn(async () => ({ size: 0, mtime: 7 })),
      readBinary: vi.fn(async () => options.readBinaryResult ?? reportContent),
      read: vi.fn(async () =>
        options.seededCache ?? JSON.stringify({ format: 2, entries: {} })),
      write: vi.fn(async () => undefined),
    };
    const vault = {
      adapter,
      getFiles: vi.fn(() => options.vaultFilePath
        ? [{ path: options.vaultFilePath, stat: { size: 0, mtime: 7 } }]
        : []),
    } as unknown as Vault;
    const scanner = new LocalScanner(vault, {
      excludePaths: [],
      includePaths: options.includePaths ?? [],
      maxFileSize: options.maxFileSize ?? 50 * 1024 * 1024,
      includePluginCode: false,
      includePluginData: false,
    });
    return { scanner, adapter };
  }

  it("corrects a vault-file entry whose stat reported zero to the bytes it hashes", async () => {
    const { scanner } = makeQuirkVault({ vaultFilePath: "报告 142744.md" });

    const result = await scanner.scanAll();

    expect(result.entries.map((entry) => entry.size))
      .toEqual([reportContent.byteLength]);
    expect(result.skippedLarge).toEqual([]);
  });

  it("skips a stat-zero file whose real bytes exceed the size cap after the read", async () => {
    const { scanner } = makeQuirkVault({
      vaultFilePath: "huge.mp4",
      maxFileSize: 1024,
    });

    const result = await scanner.scanAll();

    expect(result.entries).toEqual([]);
    expect(result.skippedLarge).toEqual(["huge.mp4"]);
  });

  it("keeps a genuinely empty file empty instead of inventing a size", async () => {
    const { scanner } = makeQuirkVault({
      vaultFilePath: "empty.md",
      readBinaryResult: new ArrayBuffer(0),
    });

    const result = await scanner.scanAll();

    expect(result.entries.map((entry) => entry.size)).toEqual([0]);
    expect(result.skippedLarge).toEqual([]);
  });

  it("self-heals a persisted pre-fix cache entry that pinned size zero", async () => {
    const { scanner } = makeQuirkVault({
      vaultFilePath: "报告 142744.md",
      seededCache: JSON.stringify({
        format: 2,
        entries: {
          "报告 142744.md": {
            mtime: 7,
            size: 0,
            hash: "stale-full-content-hash",
            binary: false,
          },
        },
      }),
    });

    const result = await scanner.scanAll();

    expect(result.entries.map((entry) => entry.size))
      .toEqual([reportContent.byteLength]);
  });

  it("corrects included-directory entries scanned through the adapter listing", async () => {
    const { scanner } = makeQuirkVault({
      includePaths: ["attachments/"],
      listedFiles: ["attachments/blob.bin"],
    });

    const result = await scanner.scanAll();

    expect(result.entries.map((entry) => entry.size))
      .toEqual([reportContent.byteLength]);
  });

  it("corrects included single-file entries", async () => {
    const { scanner } = makeQuirkVault({
      includePaths: ["config.json"],
    });

    const result = await scanner.scanAll();

    expect(result.entries.map((entry) => entry.size))
      .toEqual([reportContent.byteLength]);
  });

  it("corrects write-time inspections and re-classifies too-large after the read", async () => {
    const { scanner } = makeQuirkVault();

    const inspection = await scanner.inspectFile("报告 142744.md");
    expect(inspection.status).toBe("present");
    expect(inspection.status === "present" && inspection.entry.size)
      .toBe(reportContent.byteLength);

    const capped = new LocalScanner(({
      adapter: {
        stat: vi.fn(async () => ({ size: 0, mtime: 7 })),
        readBinary: vi.fn(async () => reportContent),
      },
    } as unknown as Vault), {
      excludePaths: [],
      includePaths: [],
      maxFileSize: 1024,
      includePluginCode: false,
      includePluginData: false,
    });
    await expect(capped.inspectFile("报告 142744.md")).resolves.toEqual({
      status: "uncertain",
      reason: "too-large",
    });
  });
});

describe("LocalScanner.inspectFileStat", () => {
  it("reads only stat facts and keeps missing, unreadable and too-large distinct", async () => {
    const { scanner, adapter } = makeScanner(false, false);

    adapter.stat.mockResolvedValueOnce({ size: 123, mtime: 456 });
    await expect(scanner.inspectFileStat("Notes/note.md")).resolves.toEqual({
      status: "present",
      size: 123,
      mtime: 456,
    });
    // The probe must never read or hash the file content.
    expect(adapter.readBinary).not.toHaveBeenCalled();

    adapter.stat.mockResolvedValueOnce(null);
    await expect(scanner.inspectFileStat("Notes/gone.md")).resolves.toEqual({
      status: "missing",
    });

    adapter.stat.mockRejectedValueOnce(new Error("stat failed"));
    await expect(scanner.inspectFileStat("Notes/error.md")).resolves.toEqual({
      status: "uncertain",
      reason: "stat",
    });

    adapter.stat.mockResolvedValueOnce({ size: 50 * 1024 * 1024 + 1, mtime: 1 });
    await expect(scanner.inspectFileStat("Notes/huge.bin")).resolves.toEqual({
      status: "uncertain",
      reason: "too-large",
    });

    // Excluded paths are rejected before any adapter call.
    adapter.stat.mockClear();
    await expect(scanner.inspectFileStat(".obsidian/app.json")).resolves.toEqual({
      status: "uncertain",
      reason: "excluded",
    });
    expect(adapter.stat).not.toHaveBeenCalled();
    expect(adapter.readBinary).not.toHaveBeenCalled();
  });
});

describe("LocalScanner.resolveLocalScopeMark", () => {
  function makeScopeScanner(overrides: Partial<ScanConfig> = {}) {
    const vault = {
      configDir: ".obsidian",
      adapter: {},
      getFiles: vi.fn(() => []),
    } as unknown as Vault;
    return new LocalScanner(
      vault,
      {
        excludedFolders: ["Archive", "Projects/Old"],
        maxFileSize: 1000,
        ...overrides,
      },
      "easy-sync",
      ".obsidian/plugins/easy-sync",
    );
  }

  it("marks only the configured folder root, not its descendants or name siblings", () => {
    const scanner = makeScopeScanner();

    expect(scanner.resolveLocalScopeMark("Archive", { folder: true }))
      .toBe("excluded-folder");
    // The root's badge already says everything below it is out of scope;
    // repeating it on each child was the "wall of icons" the user rejected.
    expect(scanner.resolveLocalScopeMark("Archive/sub", { folder: true }))
      .toBeNull();
    expect(
      scanner.resolveLocalScopeMark("Archive/note.md", {
        folder: false,
        size: 1,
      }),
    ).toBeNull();
    expect(scanner.resolveLocalScopeMark("Archive2", { folder: true }))
      .toBeNull();
    expect(scanner.resolveLocalScopeMark("Notes", { folder: true }))
      .toBeNull();
  });

  it("marks a file strictly above the ceiling and fails open without a size", () => {
    const scanner = makeScopeScanner();

    expect(scanner.resolveLocalScopeMark("big.bin", { folder: false, size: 1001 }))
      .toBe("oversized-file");
    // Exactly at the ceiling is still in scope; the scanner uses `>`.
    expect(scanner.resolveLocalScopeMark("big.bin", { folder: false, size: 1000 }))
      .toBeNull();
    // A folder has no size rule of its own.
    expect(
      scanner.resolveLocalScopeMark("Archive", { folder: true, size: 9999 }),
    ).toBe("excluded-folder");
    expect(scanner.resolveLocalScopeMark("Notes", { folder: true, size: 9999 }))
      .toBeNull();
    // Missing size evidence must not create an exclusion (fail-open).
    expect(scanner.resolveLocalScopeMark("big.bin", { folder: false }))
      .toBeNull();
    // A large file inside an excluded folder stays unbadged: the folder root
    // explains why it is not synced, and a second reason would blur the lines.
    expect(
      scanner.resolveLocalScopeMark("Archive/big.bin", {
        folder: false,
        size: 9999,
      }),
    ).toBeNull();
  });

  it("keeps EasySync, plugin and managed config paths exempt from a low size ceiling", () => {
    const scanner = makeScopeScanner();

    for (const path of [
      ".obsidian/plugins/easy-sync/main.js",
      ".obsidian/plugins/easy-sync/manifest.json",
      ".obsidian/plugins/easy-sync/styles.css",
      ".obsidian/plugins/resojot/main.js",
      ".obsidian/plugins/resojot/manifest.json",
      ".obsidian/plugins/resojot/styles.css",
      ".obsidian/plugins/resojot/data.json",
      ".obsidian/app.json",
      ".obsidian/bookmarks.json",
      ".obsidian/themes/theme.css",
      ".obsidian/snippets/snippet.js",
    ]) {
      expect(scanner.resolveLocalScopeMark(path, { folder: false, size: 5000 }))
        .toBeNull();
    }
    // Ordinary content still carries the badge.
    expect(
      scanner.resolveLocalScopeMark("Notes/big.bin", {
        folder: false,
        size: 5000,
      }),
    ).toBe("oversized-file");
  });

  it("exempts selected plugin code/data and managed config from the size gate", async () => {
    const { scanner } = makeScanner(true, true);
    scanner.setConfig({ maxFileSize: 1 });

    const result = await scanner.scanAll();
    expect(result.skippedLarge).toEqual([]);
    expect(result.entries.map((entry) => entry.path)).toEqual(
      expect.arrayContaining([
        ".obsidian/plugins/example-plugin/main.js",
        ".obsidian/plugins/example-plugin/data.json",
      ]),
    );
    await expect(
      scanner.inspectFile(".obsidian/plugins/example-plugin/main.js"),
    ).resolves.toMatchObject({ status: "present" });

    const adapter = {
      stat: vi.fn(async () => ({ size: 5000, mtime: 1 })),
      readBinary: vi.fn(async () => content),
    };
    const configScanner = new LocalScanner({
      configDir: ".obsidian",
      adapter,
      getFiles: vi.fn(() => []),
    } as unknown as Vault, {
      excludePaths: [],
      includePaths: [".obsidian/app.json", ".obsidian/themes/", ".obsidian/snippets/"],
      maxFileSize: 1000,
      includePluginCode: false,
      includePluginData: false,
    });
    for (const path of [
      ".obsidian/app.json",
      ".obsidian/themes/theme.css",
      ".obsidian/snippets/snippet.js",
    ]) {
      await expect(configScanner.inspectFile(path)).resolves.toMatchObject({
        status: "present",
      });
    }

    // Exemption never widens scope: deselecting plugin code still excludes it.
    const { scanner: deselected } = makeScanner(false, false);
    deselected.setConfig({ maxFileSize: 1 });
    const deselectedResult = await deselected.scanAll();
    expect(deselectedResult.entries.map((entry) => entry.path))
      .not.toContain(".obsidian/plugins/example-plugin/main.js");
    await expect(
      deselected.inspectFile(".obsidian/plugins/example-plugin/main.js"),
    ).resolves.toEqual({ status: "uncertain", reason: "excluded" });
  });

  it("follows the live config after a settings change", () => {
    const scanner = makeScopeScanner();

    expect(scanner.resolveLocalScopeMark("Archive", { folder: true }))
      .toBe("excluded-folder");
    expect(scanner.resolveLocalScopeMark("big.bin", { folder: false, size: 1001 }))
      .toBe("oversized-file");

    scanner.setConfig({ excludedFolders: [], maxFileSize: 2048 });

    expect(scanner.resolveLocalScopeMark("Archive", { folder: true }))
      .toBeNull();
    expect(scanner.resolveLocalScopeMark("big.bin", { folder: false, size: 1001 }))
      .toBeNull();
    expect(scanner.resolveLocalScopeMark("big.bin", { folder: false, size: 2049 }))
      .toBe("oversized-file");
  });
});

describe("LocalScanner released-file inspection", () => {
  it("bypasses only the folder exclusion for explicit released-file actions", async () => {
    const { scanner } = makeScanner(false, false);
    scanner.setConfig({ excludedFolders: ["Archive"] });

    await expect(scanner.inspectFile("Archive/note.md")).resolves.toEqual({
      status: "uncertain",
      reason: "excluded",
    });

    const inspected = await scanner.inspectFile("Archive/note.md", {
      allowExcludedForReleasedFile: true,
    });
    expect(inspected.status).toBe("present");

    // The read-only display fact covers descendants; a name sibling is not
    // inside the excluded folder.
    expect(scanner.isPathInUserExcludedFolder("Archive")).toBe(true);
    expect(scanner.isPathInUserExcludedFolder("Archive/note.md")).toBe(true);
    expect(scanner.isPathInUserExcludedFolder("Archive2/note.md")).toBe(false);
  });

  it("names every sync-scope reason the release menu can meet", () => {
    const { scanner } = makeScanner(false, false);
    scanner.setConfig({ excludedFolders: ["Archive"], maxFileSize: 1000 });

    // Normal file inside scope.
    expect(scanner.isPathOutsideSyncScope("Notes/note.md", 10)).toBe(false);
    // Folder exclusion.
    expect(scanner.isPathOutsideSyncScope("Archive/note.md", 10)).toBe(true);
    // Large-file ceiling.
    expect(scanner.isPathOutsideSyncScope("Notes/big.bin", 1001)).toBe(true);
    // The self bundle stays exempt from the size ceiling.
    expect(
      scanner.isPathOutsideSyncScope(
        ".obsidian/plugins/easy-sync/main.js",
        5000,
      ),
    ).toBe(false);
  });

  it("names the size-only reason without folding in folder exclusions", () => {
    const { scanner } = makeScanner(false, false);
    scanner.setConfig({ excludedFolders: ["Archive"], maxFileSize: 1000 });

    expect(scanner.isPathOverMaxFileSize("Notes/big.bin", 1001)).toBe(true);
    expect(scanner.isPathOverMaxFileSize("Notes/big.bin", 1000)).toBe(false);
    // Folder exclusion is a different reason; this fact must not claim it.
    expect(scanner.isPathOverMaxFileSize("Archive/note.md", 10)).toBe(false);
    // The self bundle keeps its size exemption here too.
    expect(
      scanner.isPathOverMaxFileSize(
        ".obsidian/plugins/easy-sync/main.js",
        5000,
      ),
    ).toBe(false);
  });
});

describe("local scan host yielding", () => {
  it("yields every 50 examined files, not only after hashing", () => {
    const source = readSourceFile("src/sync/local-scanner.ts");
    const body = functionBody(source, "private async scanVaultFiles(");
    // A warm scan is all cache hits; the old sleep lived only on the hash
    // path, so the whole walk ran as one synchronous main-thread block.
    expect(body).toContain("examinedCount % SCAN_SLEEP_EVERY === 0");
    expect(body).toContain("await yieldToHost()");
    expect(body).not.toContain("fileCount");
  });
});
