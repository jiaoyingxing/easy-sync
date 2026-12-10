// 「仅云端」文件主题的行为测试（刀 4 外移）。
//
// 直接构造 `CloudOnlyController` 与假端口，不再经 `EasySyncPlugin` 私有方法
// 强转或 spy；覆盖大文件分流、恢复候选、Notice 去重、空名单重建、全有或全无、
// 自动恢复不跨云端与 `.obsidian` 候选过滤。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Notice } from "obsidian";
import { I18n } from "../src/i18n";
import {
  CloudOnlyController,
  cloudOnlyRemoteIsMissing,
} from "../src/ui/cloud-only-controller";

const MB = 1024 * 1024;
const SCOPE = {
  accountId: "account",
  driveId: "drive",
  vaultFolderId: "vault",
  filesRootId: "root",
};

type AnyRecord = Record<string, unknown>;

/** 记录入口分流结果，避免对控制器方法做 spy。 */
class RecordingCloudOnlyController extends CloudOnlyController {
  readonly detailCalls: string[] = [];
  override async showCloudOnlyDetails(path: string): Promise<void> {
    this.detailCalls.push(path);
  }
}

function makeController(options: {
  state?: AnyRecord;
  executor?: AnyRecord;
  app?: AnyRecord;
  isWebDavActive?: boolean;
  cloudProvider?: "onedrive" | "webdav";
} = {}) {
  const app = {
    vault: {
      getAbstractFileByPath: vi.fn(() => null),
      delete: vi.fn().mockResolvedValue(undefined),
    },
    metadataCache: {},
    workspace: {
      getActiveFile: vi.fn(() => null),
      iterateAllLeaves: vi.fn(),
    },
    ...options.app,
  };
  const executor = {
    fetchReleasedFile: vi.fn().mockResolvedValue({ status: "downloaded" }),
    deleteReleasedCloudCopy: vi.fn().mockResolvedValue({ status: "deleted" }),
    releasedFileIsGoneFromCloud: vi.fn().mockResolvedValue(true),
    ...options.executor,
  };
  const state = {
    isCloudOnlyHydrating: vi.fn(() => false),
    beginCloudOnlyHydration: vi.fn(),
    finishCloudOnlyHydration: vi.fn().mockResolvedValue(undefined),
    cloudOnlyRecords: { entries: [] },
    ...options.state,
  };
  const diag = { log: vi.fn(), warn: vi.fn() };
  const i18n = new I18n("zh-cn");
  const controller = new RecordingCloudOnlyController({
    getApp: () => app as never,
    getState: () => state as never,
    getSyncExecutor: () => executor as never,
    getScanner: () => ({
      inspectFile: vi.fn(),
      shouldSyncPath: vi.fn(() => true),
      isPathInUserExcludedFolder: vi.fn(() => false),
      isPathOutsideSyncScope: vi.fn(() => false),
    }) as never,
    getDiag: () => diag as never,
    getI18n: () => i18n as never,
    isUnloaded: () => false,
    isWebDavActive: () => options.isWebDavActive === true,
    getCloudReadiness: () => ({ provider: options.cloudProvider ?? "onedrive" }),
    activateSyncView: vi.fn().mockResolvedValue(undefined),
    getSyncView: () => null,
    noteSelfDeletedLocalPath: vi.fn(),
  });
  return { controller, app, executor, state, diag, i18n, details: controller.detailCalls };
}

function releasedRecord(path: string, size: number): AnyRecord {
  return { path, size };
}

describe("已释放文件直接下载的大文件分流", () => {
  it("50 MB 整先开详情卡，不直接传输", () => {
    const harness = makeController({
      state: {
        cloudOnlyRecords: {
          entries: [releasedRecord("attachments/large.pdf", 50 * MB)],
        },
      },
    });

    harness.controller.requestReleasedFileDownload("attachments/large.pdf");

    expect(harness.details).toEqual(["attachments/large.pdf"]);
    expect(harness.executor.fetchReleasedFile).not.toHaveBeenCalled();
  });

  it("小于 50 MB 保持一步下载", async () => {
    const harness = makeController({
      state: {
        cloudOnlyRecords: {
          entries: [releasedRecord("attachments/small.pdf", 50 * MB - 1)],
        },
      },
    });

    harness.controller.requestReleasedFileDownload("attachments/small.pdf");

    await vi.waitFor(() => {
      expect(harness.executor.fetchReleasedFile).toHaveBeenCalledWith(
        "attachments/small.pdf",
      );
    });
    expect(harness.details).toEqual([]);
  });

  it("记录不存在时仍走一步下载，由执行器现场判断", async () => {
    const harness = makeController();

    harness.controller.requestReleasedFileDownload("attachments/unknown.pdf");

    await vi.waitFor(() => {
      expect(harness.executor.fetchReleasedFile).toHaveBeenCalledWith(
        "attachments/unknown.pdf",
      );
    });
    expect(harness.details).toEqual([]);
  });
});

describe("恢复命令的可用性不依赖抑制集", () => {
  function stateFor(overrides: AnyRecord = {}): AnyRecord {
    return {
      cloudOnlyRecordsCorrupt: false,
      cloudOnlyPaths: [],
      hasCompleteRemoteFileIndex: true,
      remoteSnapshot: [],
      baseSnapshot: [],
      ...overrides,
    };
  }

  it("健康设备仍按记录集给出路径", () => {
    const harness = makeController({
      state: stateFor({
        cloudOnlyPaths: ["attachments/a.pdf"],
        remoteSnapshot: [{ path: "attachments/a.pdf", driveId: "id-a" }],
        baseSnapshot: [{ path: "attachments/a.pdf" }],
      }),
    });
    expect(harness.controller.cloudOnlyRecoveryCandidatePaths()).toEqual([
      "attachments/a.pdf",
    ]);
  });

  it("记录不可信时用基线里「云端有、本机没有」的路径顶上", () => {
    const harness = makeController({
      state: stateFor({
        cloudOnlyRecordsCorrupt: true,
        remoteSnapshot: [
          { path: "attachments/a.pdf", driveId: "id-a" },
          { path: "notes/plain.md", driveId: "id-n" },
        ],
        baseSnapshot: [
          { path: "attachments/a.pdf" },
          { path: "attachments/gone-from-cloud.pdf" },
          { path: "attachments/already-local.pdf" },
        ],
      }),
      app: {
        vault: {
          getAbstractFileByPath: vi.fn(
            (path: string) => (path === "attachments/already-local.pdf" ? {} : null),
          ),
        },
      },
    });
    expect(harness.controller.cloudOnlyRecoveryCandidatePaths()).toEqual([
      "attachments/a.pdf",
    ]);
  });

  it("记录不可信但云端清单不完整时不猜", () => {
    const harness = makeController({
      state: stateFor({
        cloudOnlyRecordsCorrupt: true,
        hasCompleteRemoteFileIndex: false,
        remoteSnapshot: [{ path: "attachments/a.pdf", driveId: "id-a" }],
        baseSnapshot: [{ path: "attachments/a.pdf" }],
      }),
    });
    expect(harness.controller.cloudOnlyRecoveryCandidatePaths()).toEqual([]);
  });
});

describe("云端取回的结果提示按文案去重", () => {
  beforeEach(() => {
    Notice.created = [];
  });

  afterEach(() => {
    Notice.created = [];
  });

  function downloadHarness(
    outcomes: Record<string, { status: string; reason?: string }>,
  ) {
    const harness = makeController({
      executor: {
        fetchReleasedFile: vi.fn((path: string) =>
          Promise.resolve(outcomes[path] ?? { status: "failed" })),
      },
    });
    return harness;
  }

  it("同一句结果同时出现只弹一条", async () => {
    const harness = downloadHarness({
      "attachments/a.pdf": { status: "cancelled" },
      "attachments/b.pdf": { status: "cancelled" },
    });

    await Promise.all([
      harness.controller.downloadReleasedFile("attachments/a.pdf"),
      harness.controller.downloadReleasedFile("attachments/b.pdf"),
    ]);

    expect(Notice.created.map((notice) => notice.message)).toEqual([
      harness.i18n.t("cloudOnly.notice.downloadCancelled"),
    ]);
  });

  it("不同结果各自保留自己的提示", async () => {
    const harness = downloadHarness({
      "attachments/a.pdf": { status: "failed", reason: "网络" },
      "attachments/b.pdf": { status: "failed", reason: "磁盘" },
    });

    await Promise.all([
      harness.controller.downloadReleasedFile("attachments/a.pdf"),
      harness.controller.downloadReleasedFile("attachments/b.pdf"),
    ]);

    const messages = Notice.created.map((notice) => notice.message);
    expect(messages).toHaveLength(2);
    expect(new Set(messages).size).toBe(2);
  });

  it("带文件名的结果变量各自保留", async () => {
    const harness = downloadHarness({
      "attachments/a.pdf": { status: "downloaded" },
      "attachments/b.pdf": { status: "downloaded" },
    });

    await Promise.all([
      harness.controller.downloadReleasedFile("attachments/a.pdf"),
      harness.controller.downloadReleasedFile("attachments/b.pdf"),
    ]);

    expect(new Set(Notice.created.map((notice) => notice.message))).toEqual(
      new Set([
        harness.i18n.t("cloudOnly.notice.downloaded", {
          name: "attachments/a.pdf",
        }),
        harness.i18n.t("cloudOnly.notice.downloaded", {
          name: "attachments/b.pdf",
        }),
      ]),
    );
  });
});

describe("仅云端记录异常后的批量恢复", () => {
  beforeEach(() => {
    Notice.created = [];
  });

  afterEach(() => {
    Notice.created = [];
  });

  it("全部文件都取回时仍写一份空的新名单，清掉不可读的旧载体", async () => {
    const replaceCloudOnlyRecords = vi.fn().mockResolvedValue(undefined);
    const harness = makeController({
      state: {
        cloudOnlyRecordsCorrupt: true,
        cloudOnlyRecordsScopeMismatch: false,
        hasCompleteRemoteFileIndex: true,
        remoteScope: SCOPE,
        remoteSnapshot: [],
        baseSnapshot: [],
        replaceCloudOnlyRecords,
      },
    });

    await harness.controller.autoRecoverCloudOnlyRecords();

    // Zero entries means nothing is left to explain, but the old carrier is
    // still unreadable; only a fresh empty family clears the safety row.
    expect(replaceCloudOnlyRecords).toHaveBeenCalledTimes(1);
    expect(replaceCloudOnlyRecords.mock.calls[0]?.[0]).toMatchObject({
      entries: [],
      everEnabled: true,
    });
  });

  it("有候选无法记入时中止整次重建，绝不写半份名单", async () => {
    const replaceCloudOnlyRecords = vi.fn().mockResolvedValue(undefined);
    const harness = makeController({
      state: {
        remoteScope: SCOPE,
        remoteSnapshot: [{
          path: ".obsidian/forbidden.md",
          driveId: "id-forbidden",
          parentId: "root",
          size: 1,
          mtime: 1,
          eTag: "etag",
          cTag: "ctag",
        }],
        replaceCloudOnlyRecords,
      },
    });

    const rebuilt = await harness.controller.rebuildCloudOnlyRecoveryRecords([
      ".obsidian/forbidden.md",
    ]);

    // A partial family would clear the corrupt flag while leaving some known
    // absences unprotected; abort and keep the cloud-delete brake.
    expect(rebuilt).toBe(false);
    expect(replaceCloudOnlyRecords).not.toHaveBeenCalled();
  });

  it("自动恢复：完整索引下只补清单，不下载文件", async () => {
    const replaceCloudOnlyRecords = vi.fn().mockResolvedValue(undefined);
    const reconcilePendingIssues = vi.fn().mockResolvedValue(undefined);
    const harness = makeController({
      state: {
        cloudOnlyRecordsCorrupt: true,
        cloudOnlyRecordsScopeMismatch: false,
        hasCompleteRemoteFileIndex: true,
        remoteScope: SCOPE,
        baseSnapshot: [{ path: "attachments/a.pdf" }],
        remoteSnapshot: [{
          path: "attachments/a.pdf",
          driveId: "id-a",
          parentId: "root",
          size: 10,
          mtime: 1,
          eTag: "etag-a",
          cTag: "ctag-a",
        }],
        reconcilePendingIssues,
        replaceCloudOnlyRecords,
      },
    });

    await harness.controller.autoRecoverCloudOnlyRecords();

    expect(replaceCloudOnlyRecords).toHaveBeenCalledWith(
      expect.objectContaining({
        entries: [expect.objectContaining({
          path: "attachments/a.pdf",
          remoteId: "id-a",
          source: "never-downloaded",
        })],
      }),
    );
    // The rebuilt entries are the whole recovery: the bytes stay in the cloud,
    // the file list shows the rows, and the user decides per file.
    expect(harness.executor.fetchReleasedFile).not.toHaveBeenCalled();
    expect(Notice.created.map((notice) => notice.message)).toEqual([
      harness.i18n.t("cloudOnly.notice.recordsRebuilt", { count: 1 }),
    ]);
    // The device row, if a round already filed it, is removed now that the
    // rows themselves explain every absence.
    expect(reconcilePendingIssues).toHaveBeenCalledWith([], [""]);
  });

  it("自动恢复不碰属于另一个云端的记录", async () => {
    const replaceCloudOnlyRecords = vi.fn().mockResolvedValue(undefined);
    const harness = makeController({
      state: {
        cloudOnlyRecordsCorrupt: true,
        cloudOnlyRecordsScopeMismatch: true,
        hasCompleteRemoteFileIndex: true,
        remoteScope: SCOPE,
        baseSnapshot: [],
        remoteSnapshot: [],
        replaceCloudOnlyRecords,
      },
    });

    await harness.controller.autoRecoverCloudOnlyRecords();

    expect(replaceCloudOnlyRecords).not.toHaveBeenCalled();
  });

  it("候选只含可释放路径，.obsidian 的基线条目不会让重建中止", () => {
    const harness = makeController({
      state: {
        cloudOnlyRecordsCorrupt: true,
        hasCompleteRemoteFileIndex: true,
        baseSnapshot: [
          { path: ".obsidian/app.json" },
          { path: "attachments/a.pdf" },
        ],
        remoteSnapshot: [
          { path: ".obsidian/app.json" },
          { path: "attachments/a.pdf" },
        ],
      },
    });

    expect(harness.controller.cloudOnlyRecoveryCandidatePaths()).toEqual([
      "attachments/a.pdf",
    ]);
  });
});

describe("cloudOnlyRemoteIsMissing", () => {
  const complete = {
    hydrating: false,
    scopeExpansionPending: false,
    hasCompleteRemoteFileIndex: true,
    inScope: true,
    remotePresent: false,
  } as const;

  it("claims cloud-missing only when every scope and index fact is proven", () => {
    expect(cloudOnlyRemoteIsMissing(complete)).toBe(true);
  });

  it.each([
    ["hydrating", { hydrating: true }],
    ["scope expansion pending", { scopeExpansionPending: true }],
    ["incomplete remote index", { hasCompleteRemoteFileIndex: false }],
    ["path outside the current scope", { inScope: false }],
    ["remote entry still present", { remotePresent: true }],
  ] as const)("never claims missing while %s", (_label, override) => {
    expect(cloudOnlyRemoteIsMissing({ ...complete, ...override })).toBe(false);
  });
});
