import { describe, expect, it, vi } from "vitest";
import type { Vault } from "obsidian";
import { LocalScanner } from "../src/sync/local-scanner";
import { SyncExecutor } from "../src/sync/sync-executor";
import type { DiagnosticLogger } from "../src/sync/diagnostic-logger";
import type {
  BaseFileEntry,
  LocalFileEntry,
  RemoteFileEntry,
  SyncPlan,
} from "../src/sync/types";
import { SyncActionType } from "../src/sync/types";
import {
  makeActiveV2State,
  makeMockAdapter,
  makeMockOneDrive,
  TEST_SYNC_SCOPE,
} from "./helpers/sync-safety-harness";

const SCAN_CONTENT = new TextEncoder().encode("test").buffer;

function makeLogCapturingScanner(directories: Record<
  string,
  { files: string[]; folders: string[] }
>) {
  const adapter = {
    read: vi.fn(async () => {
      throw new Error("no scan cache");
    }),
    write: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
    exists: vi.fn(async () => true),
    list: vi.fn(async (path: string) =>
      directories[path] ?? { files: [], folders: [] }),
    stat: vi.fn(async () => ({ size: SCAN_CONTENT.byteLength, mtime: 1 })),
    readBinary: vi.fn(async () => SCAN_CONTENT),
  };
  const vault = {
    configDir: ".obsidian",
    adapter,
    getFiles: vi.fn(() => []),
    getAllLoadedFiles: vi.fn(() => []),
  } as unknown as Vault;
  const scanner = new LocalScanner(vault, {
    excludePaths: [".obsidian/"],
    includePaths: [".obsidian/plugins/"],
    maxFileSize: 50 * 1024 * 1024,
    includeOwnPluginCode: true,
    includePluginCode: true,
    includePluginData: true,
  });
  const diag = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  scanner.setDiag(diag as never);
  return { scanner, adapter, diag };
}

describe("S3 diagnostic log noise: LocalScanner", () => {
  it("logs scanDir directory names and counts without file names or per-data.json exclusion lines", async () => {
    const directories = {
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
          ".obsidian/plugins/example-plugin/data.json",
        ],
        folders: [],
      },
      ".obsidian/plugins/easy-sync": {
        files: [
          ".obsidian/plugins/easy-sync/main.js",
          ".obsidian/plugins/easy-sync/manifest.json",
          ".obsidian/plugins/easy-sync/styles.css",
          ".obsidian/plugins/easy-sync/data.json",
        ],
        folders: [],
      },
    };
    const { scanner, diag } = makeLogCapturingScanner(directories);

    const result = await scanner.scanAll();

    // Scan and exclusion behavior stay unchanged: community plugin data is
    // included, while EasySync's own data.json remains excluded.
    expect(result.complete).toBe(true);
    expect(result.entries.map((entry) => entry.path).sort()).toEqual(
      [
        ".obsidian/plugins/easy-sync/main.js",
        ".obsidian/plugins/easy-sync/manifest.json",
        ".obsidian/plugins/easy-sync/styles.css",
        ".obsidian/plugins/example-plugin/data.json",
        ".obsidian/plugins/example-plugin/main.js",
        ".obsidian/plugins/example-plugin/manifest.json",
      ].sort(),
    );
    expect(scanner.shouldSyncPath(".obsidian/plugins/easy-sync/data.json"))
      .toBe(false);
    expect(scanner.shouldSyncPath(".obsidian/plugins/example-plugin/data.json"))
      .toBe(true);
    expect(scanner.shouldSyncPath(".obsidian/plugins/easy-sync/main.js"))
      .toBe(true);

    const messages = diag.log.mock.calls.map(([, message]) => String(message));
    expect(messages).toContain(
      'scanDir(".obsidian/plugins") → 0 files, 2 folders',
    );
    expect(messages).toContain(
      'scanDir(".obsidian/plugins/example-plugin") → 3 files, 0 folders',
    );
    expect(messages).toContain(
      'scanDir(".obsidian/plugins/easy-sync") → 4 files, 0 folders',
    );
    // The removed path list and per-file exclusion line must not reappear
    // under any wording that lists file names.
    for (const message of messages) {
      expect(message).not.toContain("main.js");
      expect(message).not.toContain("manifest.json");
      expect(message).not.toContain("data.json");
      expect(message).not.toContain("isExcluded(");
    }
    expect(diag.warn).not.toHaveBeenCalled();
  });

  it("keeps directory-absent and list-failure diagnostics", async () => {
    const missing = makeLogCapturingScanner({});
    missing.adapter.exists.mockResolvedValue(false);
    await missing.scanner.scanAll();
    expect(missing.diag.log).toHaveBeenCalledWith(
      "scan",
      'scanDir(".obsidian/plugins") → directory absent, treating as empty',
    );
    expect(missing.diag.warn).not.toHaveBeenCalled();

    const failing = makeLogCapturingScanner({});
    failing.adapter.exists.mockResolvedValue(true);
    failing.adapter.list.mockRejectedValue(new Error("list failed"));
    const result = await failing.scanner.scanAll();
    expect(failing.diag.warn).toHaveBeenCalledWith(
      "scan",
      'scanDir(".obsidian/plugins") — list failed',
      expect.any(Error),
    );
    expect(result.failedPaths).toContain(".obsidian/plugins");
    expect(result.complete).toBe(false);
  });
});

const CONFIG_DIR = ".obsidian";
const CONFIG_PREFIX = `${CONFIG_DIR}/`;

function folderPathsFor(filePaths: readonly string[]): string[] {
  const folders = new Set<string>();
  for (const path of filePaths) {
    let slash = path.indexOf("/");
    while (slash !== -1) {
      folders.add(path.slice(0, slash));
      slash = path.indexOf("/", slash + 1);
    }
  }
  return [...folders].sort();
}

function remoteFolderId(path: string): string {
  return `folder-${path.replace(/[^a-zA-Z0-9]/g, "-")}`;
}

function localEntry(path: string, hash: string): LocalFileEntry {
  return { path, hash, size: 10, mtime: 1, binary: false };
}

function remoteEntry(path: string, hash: string): RemoteFileEntry {
  const id = path.replace(/[^a-zA-Z0-9]/g, "-");
  const parentPath = path.includes("/")
    ? path.slice(0, path.lastIndexOf("/"))
    : null;
  return {
    path,
    driveId: `drive-${id}`,
    parentId: parentPath
      ? remoteFolderId(parentPath)
      : TEST_SYNC_SCOPE.filesRootId,
    size: 10,
    mtime: 1,
    eTag: `"etag-${id}"`,
    cTag: `"ctag-${id}"`,
    sha256Hash: hash,
  };
}

function baseEntry(path: string, hash: string, eTag: string): BaseFileEntry {
  return { path, hash, size: 10, eTag };
}

async function runReadOnlyPlanRound(args: {
  local: LocalFileEntry[];
  remote?: RemoteFileEntry[];
  base?: BaseFileEntry[];
}) {
  const diagLog = vi.fn();
  const diag = {
    log: diagLog,
    warn: vi.fn(),
    error: vi.fn(),
    isEnabled: vi.fn(() => true),
  } as unknown as DiagnosticLogger;
  const remote = args.remote ?? [];
  const remoteFolders = folderPathsFor(remote.map((entry) => entry.path))
    .map((path) => ({
      path,
      driveId: remoteFolderId(path),
      parentId: path.includes("/")
        ? remoteFolderId(path.slice(0, path.lastIndexOf("/")))
        : TEST_SYNC_SCOPE.filesRootId,
      name: path.slice(path.lastIndexOf("/") + 1),
    }));
  const state = makeActiveV2State(remote, args.base ?? [], {
    remoteFolders,
    folderAnchors: remoteFolders.map((folder) => ({
      remoteId: folder.driveId,
      lastPath: folder.path,
      parentId: folder.parentId,
    })),
    prunePendingConflicts: vi.fn().mockResolvedValue(undefined),
    prunePendingDeletes: vi.fn().mockResolvedValue(undefined),
    prunePendingIssues: vi.fn().mockResolvedValue(undefined),
    upsertPendingConflicts: vi.fn().mockResolvedValue(undefined),
    upsertPendingDeletes: vi.fn().mockResolvedValue(undefined),
    reconcilePendingIssues: vi.fn().mockResolvedValue(undefined),
    setLastSyncTime: vi.fn().mockResolvedValue(undefined),
    setLastSyncTimeAndIncrementGeneration: vi.fn().mockResolvedValue(
      undefined,
    ),
    incrementRemoteGeneration: vi.fn().mockResolvedValue(undefined),
  });
  const adapter = makeMockAdapter();
  const scanner = {
    vault: {
      adapter,
      configDir: CONFIG_DIR,
      getFiles: vi.fn().mockReturnValue([]),
      getName: vi.fn().mockReturnValue("testVault"),
    },
    pluginId: "easy-sync",
    ownPluginDir: ".obsidian/plugins/easy-sync",
    scanAll: vi.fn().mockResolvedValue({
      entries: args.local,
      folders: folderPathsFor(args.local.map((entry) => entry.path))
        .map((path) => ({ path })),
      folderScanComplete: true,
      folderScanFailures: [],
      skippedLarge: [],
      failedPaths: [],
      skippedCount: 0,
      complete: true,
    }),
    scanFile: vi.fn().mockResolvedValue(null),
    inspectFile: vi.fn(async (path: string) => {
      const entry = args.local.find((candidate) => candidate.path === path);
      return entry
        ? { status: "present", entry }
        : { status: "missing" };
    }),
    shouldSyncPath: vi.fn().mockReturnValue(true),
    shouldSyncFolderPath: vi.fn().mockReturnValue(true),
    getMaxFileSize: vi.fn().mockReturnValue(500 * 1024 * 1024),
  } as unknown as LocalScanner;
  let plan: SyncPlan | undefined;
  const executor = new SyncExecutor(
    makeMockOneDrive({
      beginRunMetrics: vi.fn(),
      finishRunMetrics: vi.fn().mockReturnValue(null),
      getDelta: vi.fn().mockResolvedValue({
        value: [],
        "@odata.deltaLink": "delta-token-next",
      }),
    }),
    scanner,
    state,
    "testVault",
    undefined,
    undefined,
    diag,
  );
  const result = await executor.run(
    "manual",
    {
      onFirstSyncPreview: (preview: SyncPlan) => {
        plan = preview;
        return Promise.resolve(true);
      },
    },
    false,
    undefined,
    { readOnlyPreview: true },
  );
  return { result, plan, diag, diagLog };
}

function planMessages(diagLog: ReturnType<typeof vi.fn>): string[] {
  return diagLog.mock.calls
    .filter(([category]) => category === "plan")
    .map(([, message]) => String(message));
}

describe("S3 diagnostic log noise: .obsidian plan summary", () => {
  it("logs the upload count without listing .obsidian paths, with the same plan actions", async () => {
    const appearanceHash = "a".repeat(64);
    const hotkeysHash = "b".repeat(64);
    const local = [
      localEntry(`${CONFIG_PREFIX}appearance.json`, appearanceHash),
      localEntry(`${CONFIG_PREFIX}hotkeys.json`, hotkeysHash),
    ];

    const { plan, diagLog } = await runReadOnlyPlanRound({ local });

    expect(plan).toBeDefined();
    expect(
      plan!.items
        .filter((item) => item.type === SyncActionType.Upload)
        .map((item) => item.path)
        .sort(),
    ).toEqual([
      `${CONFIG_PREFIX}appearance.json`,
      `${CONFIG_PREFIX}hotkeys.json`,
    ]);
    const messages = planMessages(diagLog);
    expect(messages).toContain(`plan includes ${CONFIG_PREFIX} uploads: 2`);
    for (const message of messages) {
      expect(message).not.toContain(`${CONFIG_PREFIX}appearance.json`);
      expect(message).not.toContain(`${CONFIG_PREFIX}hotkeys.json`);
    }
  });

  it("logs the local .obsidian candidate count when there is no .obsidian upload", async () => {
    const appearanceHash = "c".repeat(64);
    const noteHash = "d".repeat(64);
    const remote = [
      remoteEntry(`${CONFIG_PREFIX}appearance.json`, appearanceHash),
      remoteEntry("Notes/a.md", noteHash),
    ];
    const base = [
      baseEntry(`${CONFIG_PREFIX}appearance.json`, appearanceHash, remote[0].eTag),
      baseEntry("Notes/a.md", noteHash, remote[1].eTag),
    ];
    const local = [
      localEntry(`${CONFIG_PREFIX}appearance.json`, appearanceHash),
      localEntry("Notes/a.md", noteHash),
    ];

    const { plan, diagLog } = await runReadOnlyPlanRound({ local, remote, base });

    expect(plan).toBeDefined();
    expect(
      plan!.items.filter((item) =>
        item.type === SyncActionType.Upload
        && item.path.startsWith(CONFIG_PREFIX)),
    ).toEqual([]);
    expect(plan!.items).toEqual([]);
    const messages = planMessages(diagLog);
    expect(messages).toContain(
      `NO ${CONFIG_PREFIX} uploads in plan. localEntries with ${CONFIG_PREFIX}: 1`,
    );
    for (const message of messages) {
      expect(message).not.toContain(`${CONFIG_PREFIX}appearance.json`);
    }
  });

  it("logs a zero local .obsidian candidate count when none exist", async () => {
    const noteHash = "e".repeat(64);
    const remote = [remoteEntry("Notes/a.md", noteHash)];
    const base = [baseEntry("Notes/a.md", noteHash, remote[0].eTag)];
    const local = [localEntry("Notes/a.md", noteHash)];

    const { plan, diagLog } = await runReadOnlyPlanRound({ local, remote, base });

    expect(plan).toBeDefined();
    expect(plan!.items).toEqual([]);
    const messages = planMessages(diagLog);
    expect(messages).toContain(
      `NO ${CONFIG_PREFIX} uploads in plan. localEntries with ${CONFIG_PREFIX}: 0`,
    );
  });
});
