/**
 * Review round 2 (2026-12-20) diagnostics fixes.
 *
 * D1: raw Errors passed to diag.warn/error lost their message in JSONL/report.
 * D2: numeric segment order + retention enforced on the write/roll, not once a day.
 * D3: report sections must read the state/history captured at report start.
 * D5: enabled-but-empty diagnostics must not be reported as "disabled".
 * P3: "最新一轮详情" must only project the latest round's own summaries.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DataAdapter } from "obsidian";
import EasySyncPlugin from "../src/main";
import { I18n } from "../src/i18n";
import {
  DiagnosticLogger,
  projectDiagnosticData,
  type DiagEntry,
} from "../src/sync/diagnostic-logger";
import {
  formatDiagData,
  formatRunSummarySection,
} from "../src/sync/diagnostic-report-evidence";
import {
  collectRecentRunSummaries,
  describeMissingRunSummaries,
} from "../src/sync/diagnostic-run-summary";
import { SyncActionType } from "../src/sync/types";

const LOG_DIR = ".obsidian/plugins/easy-sync/logs";
const FIXED_DAY = "2026-07-13";
const MIB = 1024 * 1024;

interface MemoryWrite {
  path: string;
  text: string;
  mode: "write" | "append";
}

/** In-memory vault adapter: real UTF-8 text so `stat` reports real byte sizes. */
function createMemoryAdapter() {
  const files = new Map<string, string>();
  const writes: MemoryWrite[] = [];
  const adapter = {
    mkdir: vi.fn(async () => undefined),
    exists: vi.fn(async (path: string) => files.has(path)),
    read: vi.fn(async (path: string) => files.get(path) ?? ""),
    write: vi.fn(async (path: string, text: string) => {
      files.set(path, text);
      writes.push({ path, text, mode: "write" });
    }),
    append: vi.fn(async (path: string, text: string) => {
      files.set(path, (files.get(path) ?? "") + text);
      writes.push({ path, text, mode: "append" });
    }),
    stat: vi.fn(async (path: string) => {
      const text = files.get(path);
      return text === undefined
        ? null
        : { size: Buffer.byteLength(text, "utf8") };
    }),
    list: vi.fn(async (dir: string) => ({
      files: [...files.keys()].filter((path) => path.startsWith(`${dir}/`)),
      folders: [],
    })),
    remove: vi.fn(async (path: string) => {
      files.delete(path);
    }),
  };
  return {
    adapter: adapter as unknown as DataAdapter,
    files,
    writes,
    mocks: adapter,
  };
}

function createLogger() {
  vi.useFakeTimers();
  // Local noon: `localDate()` reads local time, so the day is stable anywhere.
  vi.setSystemTime(new Date(2026, 6, 13, 12, 0, 0));
  vi.spyOn(console, "debug").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const vault = createMemoryAdapter();
  const logger = new DiagnosticLogger();
  logger.setAdapter(vault.adapter, ".obsidian");
  logger.enableAll();
  return { vault, logger };
}

async function drain(logger: DiagnosticLogger): Promise<void> {
  await logger.forceFlush();
  await logger.forceFlush();
}

function totalLogBytes(files: Map<string, string>): number {
  let total = 0;
  for (const [path, text] of files) {
    if (path.startsWith(`${LOG_DIR}/`)) {
      total += Buffer.byteLength(text, "utf8");
    }
  }
  return total;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ---- D1: raw Error evidence ------------------------------------------------

describe("D1 raw Error projection", () => {
  it("projects raw and nested Errors without losing structured data", () => {
    const error = Object.assign(new Error("boom: EACCES"), {
      code: "EACCES",
      cause: new Error("inner cause"),
    });
    const circular: Record<string, unknown> = { label: "root" };
    circular.self = circular;

    const projected = projectDiagnosticData({
      error,
      nested: { deeper: new Error("nested boom") },
      big: 12345678901234567890n,
      list: [1, "two", null, true],
      when: new Date("2026-07-13T04:00:00.000Z"),
      circular,
    }) as Record<string, unknown>;

    expect(projected.error).toMatchObject({
      name: "Error",
      message: "boom: EACCES",
      code: "EACCES",
    });
    expect((projected.error as { stack?: string }).stack)
      .toContain("boom: EACCES");
    expect((projected.error as { cause?: unknown }).cause)
      .toMatchObject({ message: "inner cause" });
    expect(projected.nested).toMatchObject({
      deeper: { message: "nested boom" },
    });
    // Structured values keep their shape; bigint / dates / cycles stay usable
    // instead of throwing in JSON.stringify.
    expect(projected.big).toBe("12345678901234567890");
    expect(projected.list).toEqual([1, "two", null, true]);
    expect(projected.when).toBe("2026-07-13T04:00:00.000Z");
    expect((projected.circular as { self: unknown }).self).toBe("[Circular]");
  });

  it("persists raw Error messages and nested errors into the JSONL log", async () => {
    const { vault, logger } = createLogger();
    logger.warn("state", "upload failed", new Error("boom: EACCES"));
    logger.error("execute", "nested failure", {
      path: "a.md",
      error: new Error("nested boom"),
    });
    await logger.dispose();

    const content = vault.files.get(`${LOG_DIR}/${FIXED_DAY}.jsonl`) ?? "";
    const lines = content.trim().split("\n").map((line) => JSON.parse(line));
    const raw = lines.find((line) => line.msg === "upload failed");
    const nested = lines.find((line) => line.msg === "nested failure");

    expect(raw.data).toMatchObject({ name: "Error", message: "boom: EACCES" });
    expect(raw.data.stack).toContain("boom: EACCES");
    expect(nested.data.path).toBe("a.md");
    expect(nested.data.error).toMatchObject({ message: "nested boom" });
  });

  it("prints raw Errors in generated reports through the shared projection", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 6, 13, 12, 0, 0));
    const { plugin, written } = makeReportPlugin();
    const vault = createMemoryAdapter();
    const logger = new DiagnosticLogger();
    logger.setAdapter(vault.adapter, ".obsidian");
    logger.enableAll();
    logger.warn("state", "upload failed", new Error("boom: EACCES"));
    logger.error("execute", "nested failure", {
      error: new Error("nested boom"),
    });
    await logger.forceFlush();
    plugin.diag = logger;

    await plugin.generateDiagnosticReport();
    const text = written();
    expect(text).toContain('"message": "boom: EACCES"');
    expect(text).toContain('"message": "nested boom"');
    // Lock-class evidence embedded in a raw Error is counted too, not lost to
    // `JSON.stringify(rawError) === "{}"`.
    expect(text).toContain("**本机文件锁错误（近期 500 条日志内）**: 1 条");

    // The report formatter itself also handles the in-memory raw Error shape
    // (e.g. when the disk write failed and the buffer is the only copy).
    expect(formatDiagData(new Error("inline boom"))).toContain(
      '"message": "inline boom"',
    );
  });
});

// ---- D2: numeric segment order and retention ------------------------------

describe("D2 log segment order and retention", () => {
  it("reads the newest numeric segments, not the lexically last three", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 6, 13, 12, 0, 0));
    vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const vault = createMemoryAdapter();
    const line = (ts: number, msg: string): string =>
      `${JSON.stringify({ ts, cat: "execute", lvl: "log", msg })}\n`;
    vault.files.set(`${LOG_DIR}/${FIXED_DAY}.jsonl`, line(1, "base"));
    vault.files.set(`${LOG_DIR}/${FIXED_DAY}.1.jsonl`, line(2, "seg1"));
    vault.files.set(`${LOG_DIR}/${FIXED_DAY}.2.jsonl`, line(3, "seg2"));
    vault.files.set(`${LOG_DIR}/${FIXED_DAY}.9.jsonl`, line(4, "seg9"));
    vault.files.set(`${LOG_DIR}/${FIXED_DAY}.10.jsonl`, line(5, "seg10"));
    vault.files.set(`${LOG_DIR}/${FIXED_DAY}.11.jsonl`, line(6, "seg11"));

    const logger = new DiagnosticLogger();
    logger.setAdapter(vault.adapter, ".obsidian");

    const entries = await logger.readRecentDiskLogs(500);
    // Lexical order picked base + seg9 + seg2 and dropped seg10/seg11.
    expect(entries.map((entry) => entry.msg)).toEqual([
      "seg9",
      "seg10",
      "seg11",
    ]);
  });

  it("prunes oldest segments by numeric index and removes the oldest base first", async () => {
    const { vault, logger } = createLogger();
    // Yesterday: 12 × 3 MiB segments = 36 MiB, over the 30 MiB total cap.
    const yesterday = `${LOG_DIR}/2026-07-12`;
    for (const suffix of [
      "", ".1", ".2", ".3", ".4", ".5", ".6", ".7", ".8", ".9", ".10", ".11",
    ]) {
      vault.files.set(`${yesterday}${suffix}.jsonl`, "x".repeat(3 * MIB));
    }

    logger.log("scan", "today line");
    await drain(logger);

    // Numeric oldest-first: base, .1, .2 go; .3 … .11 (and today) stay.
    // Lexical order would have deleted .1 / .10 / .11 and kept the old base.
    expect(vault.files.has(`${yesterday}.jsonl`)).toBe(false);
    expect(vault.files.has(`${yesterday}.1.jsonl`)).toBe(false);
    expect(vault.files.has(`${yesterday}.2.jsonl`)).toBe(false);
    expect(vault.files.has(`${yesterday}.3.jsonl`)).toBe(true);
    expect(vault.files.has(`${yesterday}.9.jsonl`)).toBe(true);
    expect(vault.files.has(`${yesterday}.10.jsonl`)).toBe(true);
    expect(vault.files.has(`${yesterday}.11.jsonl`)).toBe(true);
    expect(vault.files.get(`${LOG_DIR}/${FIXED_DAY}.jsonl`) ?? "")
      .toContain("today line");
    expect(totalLogBytes(vault.files)).toBeLessThanOrEqual(30 * MIB);
  });

  it("enforces the 30 MiB cap on same-day writes instead of waiting for tomorrow", async () => {
    const { vault, logger } = createLogger();
    // Existing same-day segments from prior sessions: 7 × 4 MiB = 28 MiB.
    for (let index = 1; index <= 7; index++) {
      vault.files.set(
        `${LOG_DIR}/${FIXED_DAY}.${index}.jsonl`,
        "x".repeat(4 * MIB),
      );
    }

    logger.log("scan", "first small line");
    await drain(logger);
    // The first flush measures/prunes: 28 MiB is still under the cap.
    expect(totalLogBytes(vault.files)).toBeLessThanOrEqual(30 * MIB);
    expect(vault.files.has(`${LOG_DIR}/${FIXED_DAY}.jsonl`)).toBe(true);

    // A 3 MiB batch stays in today's base (under the 5 MiB per-file cap, so no
    // roll), but pushes the directory total over 30 MiB.
    logger.log("execute", "second big line " + "z".repeat(3 * MIB), undefined, {
      urgent: true,
    });
    await drain(logger);

    // Same-day prune must run: total back under 30 MiB, oldest (base, index 0)
    // removed, newer numeric segments kept. The old daily-only check skipped
    // this entirely because `lastPruneDate === today`.
    expect(totalLogBytes(vault.files)).toBeLessThanOrEqual(30 * MIB);
    expect(vault.files.has(`${LOG_DIR}/${FIXED_DAY}.jsonl`)).toBe(false);
    for (let index = 1; index <= 7; index++) {
      expect(vault.files.has(`${LOG_DIR}/${FIXED_DAY}.${index}.jsonl`)).toBe(true);
    }

    // The logger keeps working after the active segment was pruned.
    logger.log("scan", "after prune");
    await drain(logger);
    expect(vault.files.get(`${LOG_DIR}/${FIXED_DAY}.jsonl`) ?? "")
      .toContain("after prune");
    expect(console.warn).not.toHaveBeenCalledWith(
      expect.stringContaining("changed outside this plugin"),
      expect.anything(),
    );
  });

  it("prunes when a segment roll pushes the total over the cap", async () => {
    const { vault, logger } = createLogger();
    const batch = "roll ".padEnd(Math.floor(4.5 * MIB), "y");
    // Seven 4.5 MiB batches: every batch after the first rolls to a new
    // segment; the seventh pushes the total to ~31.5 MiB.
    for (let index = 0; index < 7; index++) {
      logger.log("execute", `${batch}${index}`, undefined, { urgent: true });
      await drain(logger);
    }

    // The daily-only prune would have skipped every same-day roll and left
    // 31.5 MiB behind. Numeric oldest-first drops base (index 0) only.
    expect(totalLogBytes(vault.files)).toBeLessThanOrEqual(30 * MIB);
    expect(vault.files.has(`${LOG_DIR}/${FIXED_DAY}.jsonl`)).toBe(false);
    expect(vault.files.has(`${LOG_DIR}/${FIXED_DAY}.1.jsonl`)).toBe(true);
    expect(vault.files.get(`${LOG_DIR}/${FIXED_DAY}.6.jsonl`) ?? "")
      .toContain("roll ");
    expect(vault.writes.filter((write) => write.mode === "write")).toHaveLength(7);
  });
});

// ---- D3: report snapshot consistency --------------------------------------

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function reportTime(ts: number): string {
  const date = new Date(ts);
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${
    pad(date.getHours())
  }:${pad(date.getMinutes())}`;
}

const FAILED_AT = new Date(2026, 6, 13, 10, 5, 0).getTime();
const SUCCESS_AT = new Date(2026, 6, 13, 11, 5, 0).getTime();

function historyEntry(input: {
  id: string;
  status: "success" | "failed";
  uploaded: number;
  errors: number;
  endedAt: number;
}): Record<string, unknown> {
  return {
    id: input.id,
    mode: "auto",
    status: input.status,
    startedAt: input.endedAt - 1000,
    endedAt: input.endedAt,
    uploaded: input.uploaded,
    downloaded: 0,
    deleted: 0,
    conflicts: 0,
    deferred: 0,
    skipped: 0,
    errors: input.errors,
    message: input.status === "failed" ? "round failed" : "round done",
    files: [],
  };
}

function pendingIssue(path: string, updatedAt: number): Record<string, unknown> {
  return {
    path,
    actionType: SyncActionType.Upload,
    fileSize: 12,
    reason: "boom",
    updatedAt,
  };
}

interface ReportRoundData {
  history: Record<string, unknown>[];
  lastSyncTime: number;
  pendingIssues: Record<string, unknown>[];
  pendingConflicts?: Record<string, unknown>[];
  pendingRemoteDeletes?: Record<string, unknown>[];
  baseSnapshot?: Record<string, unknown>[];
  remoteSnapshot?: Record<string, unknown>[];
  remoteFolders?: Record<string, unknown>[];
  remoteGeneration?: number;
  remoteDeltaLink?: string | null;
  planReviewActive?: boolean;
  planReviewRevision?: number;
  mutationLedger?: Record<string, unknown>[];
  mutationRecoveryQuarantine?: Record<string, unknown>[];
  hasMutationRecoveryQuarantineCorruption?: boolean;
  isV2AuthoritySelected?: boolean;
  isV2StateActive?: boolean;
  hasV2StateLoadRecoveryBlock?: boolean;
  hasV2RemoteScopeRecovery?: boolean;
  manualMutationResolutionAudit?: Record<string, unknown>[];
}

/** A plain StateManager-shaped snapshot. The report only needs these fields;
 *  `getBaseEntry` mirrors the real manager's base-entry lookup. */
function makeReportState(input: ReportRoundData): Record<string, unknown> {
  const baseSnapshot = input.baseSnapshot ?? [];
  return {
    remoteScope: undefined,
    boundAccountId: "",
    activeV2StorageAuthorityEvidence: undefined,
    v2StateLoadRecoveryBlock: undefined,
    activeV2RemoteScopeRecovery: undefined,
    isV2StateActive: false,
    isV2AuthoritySelected: false,
    hasV2StateLoadRecoveryBlock: false,
    hasV2RemoteScopeRecovery: false,
    hasMutationRecoveryQuarantineCorruption: false,
    hasMutationLedgerCorruption: false,
    remoteGeneration: input.remoteGeneration ?? 0,
    baseSnapshot,
    remoteSnapshot: input.remoteSnapshot ?? [],
    remoteFolders: input.remoteFolders ?? [],
    pendingConflicts: input.pendingConflicts ?? [],
    pendingRemoteDeletes: input.pendingRemoteDeletes ?? [],
    pendingIssues: input.pendingIssues ?? [],
    remoteDeltaLink: input.remoteDeltaLink ?? "",
    syncHistory: input.history,
    lastSyncTime: input.lastSyncTime,
    planReviewActive: input.planReviewActive ?? false,
    planReviewRevision: input.planReviewRevision ?? 0,
    mutationLedger: input.mutationLedger ?? [],
    mutationRecoveryQuarantine: input.mutationRecoveryQuarantine ?? [],
    manualMutationResolutionAudit: input.manualMutationResolutionAudit ?? [],
    getBaseEntry: (path: string) =>
      baseSnapshot.find((entry) => entry.path === path),
  };
}

/**
 * A StateManager-shaped live state whose round getters read the current
 * `data` (like the real class). Swapping the round data while the report is
 * mid-await reproduces the production race: `reportState` is the same object
 * reference, but its getters now answer with the newer round.
 */
function makeLiveReportState(initial: ReportRoundData): {
  state: Record<string, unknown>;
  switchTo: (next: ReportRoundData) => void;
} {
  let current = initial;
  const state: Record<string, unknown> = {
    ...makeReportState(initial),
    get syncHistory() {
      return current.history;
    },
    get lastSyncTime() {
      return current.lastSyncTime;
    },
    get pendingIssues() {
      return current.pendingIssues;
    },
    get pendingConflicts() {
      return current.pendingConflicts ?? [];
    },
    get pendingRemoteDeletes() {
      return current.pendingRemoteDeletes ?? [];
    },
    get baseSnapshot() {
      return current.baseSnapshot ?? [];
    },
    get remoteSnapshot() {
      return current.remoteSnapshot ?? [];
    },
    get remoteFolders() {
      return current.remoteFolders ?? [];
    },
    get remoteGeneration() {
      return current.remoteGeneration ?? 0;
    },
    get remoteDeltaLink() {
      return current.remoteDeltaLink ?? "";
    },
    get planReviewActive() {
      return current.planReviewActive ?? false;
    },
    get planReviewRevision() {
      return current.planReviewRevision ?? 0;
    },
    get mutationLedger() {
      return current.mutationLedger ?? [];
    },
    get mutationRecoveryQuarantine() {
      return current.mutationRecoveryQuarantine ?? [];
    },
    get hasMutationRecoveryQuarantineCorruption() {
      return current.hasMutationRecoveryQuarantineCorruption ?? false;
    },
    get isV2AuthoritySelected() {
      return current.isV2AuthoritySelected ?? false;
    },
    get isV2StateActive() {
      return current.isV2StateActive ?? false;
    },
    get hasV2StateLoadRecoveryBlock() {
      return current.hasV2StateLoadRecoveryBlock ?? false;
    },
    get hasV2RemoteScopeRecovery() {
      return current.hasV2RemoteScopeRecovery ?? false;
    },
    get manualMutationResolutionAudit() {
      return current.manualMutationResolutionAudit ?? [];
    },
    getBaseEntry: (path: string) =>
      (current.baseSnapshot ?? []).find((entry) => entry.path === path),
  };
  return {
    state,
    switchTo: (next: ReportRoundData) => {
      current = next;
    },
  };
}

function makeReportPlugin(): {
  plugin: EasySyncPlugin;
  written: () => string;
} {
  const plugin = new EasySyncPlugin();
  plugin.app.vault.getName = () => "诊断快照测试库";
  plugin.manifest.version = "1.8.0";
  plugin.diagLogEnabled = false;
  const write = vi.fn().mockResolvedValue(undefined);
  plugin.app.vault.adapter.write = write;
  plugin.app.vault.adapter.readBinary = vi
    .fn()
    .mockRejectedValue(new Error("main.js not readable in test"));
  plugin.app.vault.adapter.stat = vi.fn().mockResolvedValue(null);
  vi.spyOn(plugin as never, "getCommunityPluginInventory")
    .mockResolvedValue([]);
  plugin.diag = {
    snapshot: vi.fn().mockResolvedValue({ entries: [], runSummaries: [] }),
    isEnabled: vi.fn().mockReturnValue(false),
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setAdapter: vi.fn(),
    enableAll: vi.fn(),
    clear: vi.fn(),
    forceFlush: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn().mockResolvedValue(undefined),
  } as never;
  vi.spyOn(plugin as never, "ensureStateLoaded").mockResolvedValue(undefined);
  return {
    plugin,
    written: () => String(write.mock.calls[0]?.[1] ?? ""),
  };
}

function conflictItem(path: string, eTag: string): Record<string, unknown> {
  return {
    type: SyncActionType.Conflict,
    path,
    local: {
      path,
      hash: "aa".repeat(32),
      size: 4,
      mtime: FAILED_AT,
      binary: false,
    },
    remote: {
      path,
      driveId: "drive-item",
      eTag,
      cTag: "",
      size: 4,
      mtime: FAILED_AT + 1,
    },
  };
}

function manualResolution(resolutionOperationId: string): Record<string, unknown> {
  return {
    version: 1,
    sourceOperationId: `source-${resolutionOperationId}`,
    resolutionOperationId,
    path: "audit.md",
    choice: "keep-local",
    action: "upload",
    externalMutation: false,
    selectedAt: FAILED_AT,
    completedAt: FAILED_AT + 1,
  };
}

describe("D3 report snapshot consistency", () => {
  it("keeps a failed round consistent when a later success replaces live state mid-report", async () => {
    const { plugin, written } = makeReportPlugin();
    const live = makeLiveReportState({
      history: [historyEntry({
        id: "failed-round-id",
        status: "failed",
        uploaded: 1,
        errors: 3,
        endedAt: FAILED_AT,
      })],
      lastSyncTime: FAILED_AT,
      pendingIssues: [
        pendingIssue("failed-pending.md", FAILED_AT),
        pendingIssue("failed-pending-2.md", FAILED_AT + 1),
      ],
    });
    const successData: ReportRoundData = {
      history: [historyEntry({
        id: "live-success-round-id",
        status: "success",
        uploaded: 7,
        errors: 0,
        endedAt: SUCCESS_AT,
      })],
      lastSyncTime: SUCCESS_AT,
      pendingIssues: [pendingIssue("live-pending.md", SUCCESS_AT)],
    };
    plugin.state = live.state as never;
    // Swap the live state while the report is already awaiting its work — the
    // background round finishes "mid-report".
    plugin.diag.snapshot = vi.fn(async () => {
      live.switchTo(successData);
      return { entries: [], runSummaries: [] };
    });

    await plugin.generateDiagnosticReport();
    const text = written();
    expect(text).toContain("# EasySync 诊断报告");

    // Overview and technical evidence come from the captured failed round.
    expect(text).toContain(`**上次同步**: ${reportTime(FAILED_AT)}`);
    expect(text).not.toContain(`**上次同步**: ${reportTime(SUCCESS_AT)}`);
    expect(text).toContain("**最近同步记录 ID**: failed-round-id");
    expect(text).not.toContain("live-success-round-id");
    expect(text).not.toContain("live-pending.md");
    expect(text).toContain("failed-pending.md");
    expect(text).toContain("failed-pending-2.md");
    expect(text).toContain("### 待处理项（2）");
    const scaleLine = text.split("\n")
      .find((line) => line.startsWith("**状态规模**")) ?? "";
    expect(scaleLine).toContain("待处理项 2");

    // History table shows the failed round only, never the later success.
    expect(text).toContain(
      `| ${reportTime(FAILED_AT)} | 自动 | 失败 |`,
    );
    expect(text).not.toContain(
      `| ${reportTime(SUCCESS_AT)} | 自动 | 已完成 |`,
    );
  });

  it("freezes base/remote/generation/ledger/audit facts across the snapshot await (D3 recheck)", async () => {
    const { plugin, written } = makeReportPlugin();
    const captured: ReportRoundData = {
      history: [historyEntry({
        id: "failed-round-id",
        status: "failed",
        uploaded: 1,
        errors: 3,
        endedAt: FAILED_AT,
      })],
      lastSyncTime: FAILED_AT,
      pendingIssues: [
        pendingIssue("failed-pending.md", FAILED_AT),
        pendingIssue("failed-pending-2.md", FAILED_AT + 1),
      ],
      pendingConflicts: [conflictItem("conflict.md", "etag-captured")],
      pendingRemoteDeletes: [],
      baseSnapshot: [{
        path: "conflict.md",
        hash: "aa".repeat(32),
        size: 4,
        eTag: "etag-captured",
      }],
      remoteSnapshot: [{
        path: "conflict.md",
        driveId: "drive-item",
        eTag: "etag-captured",
        cTag: "",
        size: 4,
        mtime: FAILED_AT,
      }],
      remoteFolders: [
        { path: "notes", driveId: "folder-1", parentId: "root", name: "notes" },
        { path: "notes/sub", driveId: "folder-2", parentId: "folder-1", name: "sub" },
      ],
      remoteGeneration: 41,
      remoteDeltaLink: "delta-captured",
      planReviewActive: true,
      planReviewRevision: 3,
      mutationLedger: [{
        operationId: "1-1-deleteLocal",
        intent: { action: "deleteLocal", path: "a.md" },
        receipt: null,
      }],
      mutationRecoveryQuarantine: [{
        operationId: "quarantined-op",
        record: {
          operationId: "quarantined-op",
          intent: {
            operationId: "quarantined-op",
            action: "upload",
            path: "quarantined.md",
          },
          receipt: { operationId: "quarantined-op" },
        },
      }],
      isV2AuthoritySelected: true,
      isV2StateActive: true,
      manualMutationResolutionAudit: [manualResolution("resolution-captured")],
    };
    // The later round that lands while `diag.snapshot()` is pending changes
    // every state getter the report renders: base/remote/folders, generation,
    // delta link, plan review, ledger, quarantine, V2 flags and audit.
    const live: ReportRoundData = {
      history: [historyEntry({
        id: "live-success-round-id",
        status: "success",
        uploaded: 7,
        errors: 0,
        endedAt: SUCCESS_AT,
      })],
      lastSyncTime: SUCCESS_AT,
      pendingIssues: [pendingIssue("live-pending.md", SUCCESS_AT)],
      pendingConflicts: [conflictItem("conflict.md", "etag-live")],
      pendingRemoteDeletes: [],
      baseSnapshot: [{
        path: "conflict.md",
        hash: "bb".repeat(32),
        size: 4,
        eTag: "etag-live",
      }],
      remoteSnapshot: Array.from({ length: 5 }, (_, index) => ({
        path: `live-${index}.md`,
        driveId: `live-${index}`,
        eTag: "etag-live",
        cTag: "",
        size: 4,
        mtime: SUCCESS_AT,
      })),
      remoteFolders: [{
        path: "live-folder",
        driveId: "live-folder",
        parentId: "root",
        name: "live-folder",
      }],
      remoteGeneration: 42,
      remoteDeltaLink: null,
      planReviewActive: false,
      planReviewRevision: 0,
      mutationLedger: [{
        operationId: "1-2-upload",
        intent: { action: "upload", path: "b.md" },
        receipt: null,
      }],
      mutationRecoveryQuarantine: [],
      isV2AuthoritySelected: false,
      isV2StateActive: false,
      manualMutationResolutionAudit: [manualResolution("resolution-live")],
    };
    const liveState = makeLiveReportState(captured);
    plugin.state = liveState.state as never;
    plugin.diag.snapshot = vi.fn(async () => {
      liveState.switchTo(live);
      return { entries: [], runSummaries: [] };
    });

    await plugin.generateDiagnosticReport();
    const text = written();
    expect(text).toContain("# EasySync 诊断报告");

    // Header facts come from the captured round.
    expect(text).toContain("**云端快照**: generation 41");
    expect(text).not.toContain("generation 42");
    expect(text).toContain(
      "**状态规模**: 基线 1 / 云端文件 1 / 云端目录 2 / 冲突 1 / 待删除 0 / 待处理项 2",
    );
    expect(text).toContain("**计划审阅**: 等待确认（revision 3）");
    expect(text).toContain("**增量游标**: 已保存");

    // Conflict equality proof still reads the captured base entry (matching
    // eTag proves equal); the live base entry no longer matches → unknown.
    expect(text).toContain("### 待处理冲突（1）");
    expect(text).toContain("- `conflict.md`");
    expect(text).toContain("判等证据: equal / baseETag");

    // Recovery ledger/audit JSON is the captured round's, not the live one.
    expect(text).toContain('"deleteLocal": 1');
    expect(text).not.toContain('"deleteLocal": 0');
    expect(text).not.toContain('"upload": 1');
    expect(text).toContain('"v2Quarantined": 1');
    expect(text).toContain('"v2AuthoritySelected": true');
    expect(text).toContain('"v2StateActive": true');
    expect(text).toContain('"manualResolutionAuditCount": 1');
    expect(text).toContain("resolution-captured");
    expect(text).not.toContain("resolution-live");

    // History and pending rows stay consistent with the same captured round.
    expect(text).toContain(`**上次同步**: ${reportTime(FAILED_AT)}`);
    expect(text).toContain("**最近同步记录 ID**: failed-round-id");
    expect(text).not.toContain("live-success-round-id");
    expect(text).not.toContain("live-pending.md");
    expect(text).toContain("failed-pending.md");
  });

  it("renders history and pending sections from ctx snapshots, not live state", async () => {
    const plugin = new EasySyncPlugin();
    const failedEntry = historyEntry({
      id: "failed-round-id",
      status: "failed",
      uploaded: 1,
      errors: 3,
      endedAt: FAILED_AT,
    });
    const successEntry = historyEntry({
      id: "live-success-round-id",
      status: "success",
      uploaded: 7,
      errors: 0,
      endedAt: SUCCESS_AT,
    });
    // Live state is a later success; ctx carries the failed-round snapshot.
    plugin.state = makeReportState({
      history: [successEntry],
      lastSyncTime: SUCCESS_AT,
      pendingIssues: [pendingIssue("live-pending.md", SUCCESS_AT)],
    }) as never;

    const fmt = reportTime;
    const historyLines: string[] = [];
    (plugin as unknown as {
      renderDiagnosticSyncHistorySection: (ctx: unknown) => void;
    }).renderDiagnosticSyncHistorySection({
      lines: historyLines,
      fmt,
      reportI18n: new I18n("zh-cn"),
      history: [failedEntry],
    });
    const historyText = historyLines.join("\n");
    expect(historyText).toContain(`| ${fmt(FAILED_AT)} | 自动 | 失败 |`);
    expect(historyText).toContain("| 1 | 0 |");
    expect(historyText).not.toContain("已完成");

    const pendingLines: string[] = [];
    await (plugin as unknown as {
      renderDiagnosticPendingIssuesSection: (ctx: unknown) => Promise<void>;
    }).renderDiagnosticPendingIssuesSection({
      lines: pendingLines,
      fmt,
      fmtShort: (ts: number) => reportTime(ts),
      formatActionLabel: () => "上传",
      formatSize: () => "12B",
      reportState: plugin.state,
      pendingIssues: [pendingIssue("failed-pending.md", FAILED_AT)],
      pendingConflicts: [],
      pendingRemoteDeletes: [],
    });
    const pendingText = pendingLines.join("\n");
    expect(pendingText).toContain("failed-pending.md");
    expect(pendingText).not.toContain("live-pending.md");
  });
});

// ---- D5: enabled but empty diagnostics ------------------------------------

describe("D5 enabled-but-empty diagnostics wording", () => {
  it("says logging is enabled with an empty window, not that it is disabled", () => {
    const enabledEmpty = describeMissingRunSummaries({
      roundCount: 0,
      diagnosticsEnabled: true,
      hasLogEntries: false,
    });
    expect(enabledEmpty).toContain("诊断日志已开启");
    expect(enabledEmpty).toContain("日志窗口为空");
    expect(enabledEmpty).not.toContain("诊断日志未开启");

    expect(describeMissingRunSummaries({
      roundCount: 0,
      diagnosticsEnabled: false,
      hasLogEntries: false,
    })).toContain("诊断日志未开启");
  });

  it("keeps the enabled-empty wording in the run-summary section", () => {
    const lines = formatRunSummarySection({
      runSummaries: [],
      entries: [],
      diagnosticsEnabled: true,
      lifecycleLoggingEnabled: true,
      time: reportTime,
      size: (bytes?: number) => `${bytes ?? 0}B`,
    });
    const text = lines.join("\n");
    expect(text).toContain("诊断日志已开启");
    expect(text).toContain("日志窗口为空");
    expect(text).not.toContain("诊断日志未开启");
  });
});

// ---- P3: latest-round detail must not borrow earlier rounds ---------------

function summaryEntry(
  ts: number,
  cat: DiagEntry["cat"],
  msg: string,
  data: unknown,
): DiagEntry {
  return { ts, cat, lvl: "log", msg, data };
}

function roundSummaryEntries(
  round: number,
  ts: number,
  options: {
    omit?: Array<"network" | "transfer" | "automatic" | "phase">;
  } = {},
): DiagEntry[] {
  const omit = new Set(options.omit ?? []);
  return [
    ...(omit.has("network") ? [] : [summaryEntry(ts, "onedrive", "sync network summary", {
      schemaVersion: 2,
      totals: { attempts: 10 + round },
      marker: `network-${round}`,
    })]),
    ...(omit.has("transfer") ? [] : [summaryEntry(ts + 1, "execute", "sync file transfer summary", {
      schemaVersion: 3,
      upload: { logicalBytes: 1000 * round },
      download: { logicalBytes: 500 },
      marker: `transfer-${round}`,
    })]),
    ...(omit.has("automatic") ? [] : [summaryEntry(ts + 2, "execute", "sync automatic handling summary", {
      schemaVersion: 1,
      round,
      marker: `automatic-${round}`,
    })]),
    ...(omit.has("phase") ? [] : [summaryEntry(ts + 3, "lifecycle", "sync run phase summary", {
      schemaVersion: 2,
      mode: "auto",
      status: "success",
      totalMs: 4000 + round,
      phasesMs: { scan: 100, transfer: 200 },
      marker: `phase-${round}`,
    })]),
  ];
}

const runSummaryFormat = {
  time: (ts: number): string => `T${ts}`,
  size: (bytes: number): string => `${bytes}B`,
};

describe("P3 latest-round detail stays on the latest round", () => {
  it("does not fill the newest round's missing phase/transfer from an earlier round", () => {
    const entries = [
      ...roundSummaryEntries(1, 100),
      // Newest round is incomplete: only its network summary reached the log.
      ...roundSummaryEntries(2, 200, { omit: ["transfer", "automatic", "phase"] }),
    ];
    const rounds = collectRecentRunSummaries(entries);
    expect(rounds).toHaveLength(2);
    expect(rounds[1].phase).toBeUndefined();
    expect(rounds[1].transfer).toBeUndefined();

    const text = formatRunSummarySection({
      runSummaries: rounds,
      entries,
      diagnosticsEnabled: true,
      lifecycleLoggingEnabled: true,
      time: runSummaryFormat.time,
      size: runSummaryFormat.size,
    }).join("\n");

    // Newest network row is shown; older round's phase/transfer are NOT.
    expect(text).toContain("network-2");
    expect(text).not.toContain("phase-1");
    expect(text).not.toContain("transfer-1");
    expect(text).toContain("*暂无结构化阶段摘要；完成一轮同步后再生成报告。*");
    expect(text).toContain("*暂无结构化文件传输摘要。*");
    // The table marks the newest round's missing cells too.
    expect(text).toContain(
      "| T200 | missing | missing | missing | missing | 12 | missing |",
    );
  });

  it("does not fill the newest round's missing network from an earlier round", () => {
    const entries = [
      ...roundSummaryEntries(1, 100),
      // Newest round kept phase/transfer/automatic but lost its network line.
      ...roundSummaryEntries(2, 200, { omit: ["network"] }),
    ];
    const rounds = collectRecentRunSummaries(entries);
    expect(rounds).toHaveLength(2);
    expect(rounds[1].network).toBeUndefined();

    const text = formatRunSummarySection({
      runSummaries: rounds,
      entries,
      diagnosticsEnabled: true,
      lifecycleLoggingEnabled: true,
      time: runSummaryFormat.time,
      size: runSummaryFormat.size,
    }).join("\n");

    expect(text).toContain("phase-2");
    expect(text).toContain("transfer-2");
    expect(text).not.toContain("network-1");
    expect(text).toContain("*暂无结构化 OneDrive 请求摘要。*");
  });
});
