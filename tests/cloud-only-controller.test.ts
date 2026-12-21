// 「仅云端」文件主题的行为测试（刀 4 外移）。
//
// 直接构造 `CloudOnlyController` 与假端口，不再经 `EasySyncPlugin` 私有方法
// 强转或 spy；覆盖大文件分流、恢复候选、Notice 去重、空名单重建、全有或全无、
// 自动恢复不跨云端与 `.obsidian` 候选过滤。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Menu, Notice, TFile, TFolder } from "obsidian";
import { I18n } from "../src/i18n";
import {
  CloudOnlyController,
  cloudOnlyFolderMarks,
  cloudOnlyRemoteIsMissing,
} from "../src/ui/cloud-only-controller";

// The controller opens real host menus from the row context menu; record the
// items so the missing-row download contract can be asserted without a DOM.
vi.mock("obsidian", async (importOriginal) => {
  const actual = await importOriginal<typeof import("obsidian")>();
  class TestMenu {
    static instances: TestMenu[] = [];
    items: Array<Record<string, unknown>> = [];
    separators = 0;
    shownAt: MouseEvent | null = null;
    constructor() {
      TestMenu.instances.push(this);
    }
    addItem(callback: (item: Record<string, unknown>) => void): this {
      const record: Record<string, unknown> = {
        title: "",
        icon: "",
        disabled: false,
      };
      const item: Record<string, unknown> = {
        setTitle(value: string) { record.title = value; return item; },
        setIcon(value: string) { record.icon = value; return item; },
        setWarning(value: boolean) { record.warning = value; return item; },
        setDisabled(value: boolean) { record.disabled = value; return item; },
        onClick(handler: () => void) { record.click = handler; return item; },
      };
      callback(item);
      this.items.push(record);
      return this;
    }
    addSeparator(): this {
      this.separators += 1;
      return this;
    }
    showAtMouseEvent(event: MouseEvent): this {
      this.shownAt = event;
      return this;
    }
  }
  return { ...actual, Menu: TestMenu };
});

// The release actions open a destructive confirmation; these tests exercise
// what happens after the user confirms.
vi.mock("../src/ui/confirm-modal", () => ({
  ConfirmModal: class {
    async awaitConfirm(): Promise<boolean> {
      return true;
    }
  },
}));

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
  scanner?: AnyRecord;
  isWebDavActive?: boolean;
  cloudProvider?: "onedrive" | "webdav";
} = {}) {
  const app = {
    vault: {
      adapter: { remove: vi.fn().mockResolvedValue(undefined) },
      getAbstractFileByPath: vi.fn(() => null),
      getFiles: vi.fn(() => []),
      createFolder: vi.fn().mockResolvedValue(undefined),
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
    recordCloudOnlyFiles: vi.fn().mockResolvedValue(undefined),
    removeCloudOnlyFiles: vi.fn().mockResolvedValue(undefined),
    cloudOnlyRecords: { entries: [] },
    cloudOnlyPaths: [],
    remoteSnapshot: [],
    pendingIssues: [],
    pendingConflicts: [],
    cloudOnlyRecordsCorrupt: false,
    hasCompleteRemoteFileIndex: true,
    activeSyncScopeExpansion: null,
    cloudOnlyRecoveryBlockedByScope: false,
    getBaseEntry: vi.fn(() => undefined),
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
      isPathOverMaxFileSize: vi.fn(() => false),
      ...options.scanner,
    }) as never,
    getDiag: () => diag as never,
    getI18n: () => i18n as never,
    isUnloaded: () => false,
    isWebDavActive: () => options.isWebDavActive === true,
    getCloudReadiness: () => ({ provider: options.cloudProvider ?? "onedrive" }),
    activateSyncView: vi.fn().mockResolvedValue(undefined),
    getSyncView: () => null,
    noteSelfLocalPath: vi.fn(),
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

describe("已释放行的右键菜单", () => {
  const path = "attachments/report.pdf";
  const event = { clientX: 10, clientY: 20 } as MouseEvent;

  function lastMenu() {
    const instances = (Menu as unknown as {
      instances: Array<{
        items: Array<Record<string, unknown>>;
        separators: number;
        shownAt: MouseEvent | null;
      }>;
    }).instances;
    const menu = instances.at(-1);
    if (!menu) throw new Error("context menu was not opened");
    return menu;
  }

  beforeEach(() => {
    (Menu as unknown as { instances: unknown[] }).instances.length = 0;
  });

  it("keeps download actionable for a row whose cloud copy is still present", async () => {
    const harness = makeController({
      state: {
        cloudOnlyRecords: { entries: [releasedRecord(path, 1024)] },
        cloudOnlyPaths: [path],
        remoteSnapshot: [{ path, driveId: "id-report", size: 1024, eTag: "e1" }],
        hasCompleteRemoteFileIndex: true,
      },
    });

    harness.controller.openCloudOnlyContextMenu(path, event);

    const menu = lastMenu();
    const download = menu.items.find(
      (item) => item.title === harness.i18n.t("cloudOnly.menu.download"),
    );
    expect(download).toMatchObject({ disabled: false });
    expect(menu.items.some(
      (item) => item.title === harness.i18n.t("cloudOnly.menu.removeRecord"),
    )).toBe(false);
    (download!.click as () => void)();
    await vi.waitFor(() => {
      expect(harness.executor.fetchReleasedFile).toHaveBeenCalledWith(path);
    });
  });

  it("does not offer a download when the cloud copy is proven missing", () => {
    const harness = makeController({
      state: {
        cloudOnlyRecords: { entries: [releasedRecord(path, 1024)] },
        cloudOnlyPaths: [path],
        remoteSnapshot: [],
        hasCompleteRemoteFileIndex: true,
      },
    });

    harness.controller.openCloudOnlyContextMenu(path, event);

    const menu = lastMenu();
    const titles = menu.items.map((item) => item.title);
    expect(titles).not.toContain(harness.i18n.t("cloudOnly.menu.download"));
    expect(titles).not.toContain(harness.i18n.t("cloudOnly.menu.downloading"));
    expect(titles).toContain(harness.i18n.t("cloudOnly.menu.showDetails"));
    expect(titles).toContain(harness.i18n.t("cloudOnly.menu.copyPath"));
    expect(titles).toContain(harness.i18n.t("cloudOnly.menu.removeRecord"));
    expect(menu.separators).toBe(1);
    expect(harness.executor.fetchReleasedFile).not.toHaveBeenCalled();
  });

  it("reports a failed record removal from the menu instead of rejecting unhandled", async () => {
    Notice.created = [];
    try {
      const harness = makeController({
        state: {
          cloudOnlyRecords: { entries: [releasedRecord(path, 1024)] },
          cloudOnlyPaths: [path],
          remoteSnapshot: [],
          hasCompleteRemoteFileIndex: true,
          removeCloudOnlyFiles: vi
            .fn()
            .mockRejectedValue(new Error("disk full")),
        },
      });

      harness.controller.openCloudOnlyContextMenu(path, event);
      const menu = lastMenu();
      const remove = menu.items.find(
        (item) => item.title === harness.i18n.t("cloudOnly.menu.removeRecord"),
      );
      expect(remove?.click).toEqual(expect.any(Function));
      // The menu handler must not create an unhandled rejection; the failure
      // has to become visible feedback and the row stays in place.
      (remove!.click as () => void)();
      await vi.waitFor(() => {
        expect(harness.state.removeCloudOnlyFiles).toHaveBeenCalledWith([path]);
        expect(
          Notice.created.some((notice) =>
            notice.message === harness.i18n.t(
              "cloudOnly.notice.removeRecordFailed",
              { name: path },
            )),
        ).toBe(true);
      });
      expect(harness.diag.warn).toHaveBeenCalled();
    } finally {
      Notice.created = [];
    }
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

  it("范围外缺席无法证明时保持刹车，不写新名单", async () => {
    const replaceCloudOnlyRecords = vi.fn().mockResolvedValue(undefined);
    const harness = makeController({
      state: {
        cloudOnlyRecordsCorrupt: true,
        cloudOnlyRecordsScopeMismatch: false,
        hasCompleteRemoteFileIndex: true,
        remoteScope: SCOPE,
        baseSnapshot: [{ path: "Archive/a.pdf", size: 300 * MB }],
        remoteSnapshot: [],
        replaceCloudOnlyRecords,
      },
      scanner: { isPathOutsideSyncScope: vi.fn(() => true) },
    });

    await harness.controller.autoRecoverCloudOnlyRecords();

    // The path is locally absent and out of scope: its cloud copy may still be
    // there, so rebuilding without a record would clear the brake and let a
    // later round delete it after the path returns to scope.
    expect(replaceCloudOnlyRecords).not.toHaveBeenCalled();
    expect(harness.state.cloudOnlyRecoveryBlockedByScope).toBe(true);
    expect(harness.diag.warn).toHaveBeenCalledWith(
      "state",
      "cloud-only recovery refused: out-of-scope absences cannot be proven",
      expect.objectContaining({ count: 1, first: "Archive/a.pdf" }),
    );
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
    scopeTransitionPending: false,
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
    ["a settings transaction published the new scope", { scopeTransitionPending: true }],
    ["incomplete remote index", { hasCompleteRemoteFileIndex: false }],
    ["path outside the current scope", { inScope: false }],
    ["remote entry still present", { remotePresent: true }],
  ] as const)("never claims missing while %s", (_label, override) => {
    expect(cloudOnlyRemoteIsMissing({ ...complete, ...override })).toBe(false);
  });
});

describe("同步范围设置在提交前的过渡窗口", () => {
  it("新范围已发布、扩展标记尚未落盘时，不把旧索引的缺席读成云端缺失", () => {
    // `main` publishes the candidate scope to the scanner before
    // `commitSyncPathSettingsChange` writes the expansion marker. During that
    // window the committed index still describes the previous scope, so a
    // released path can be absent from it while the cloud copy is intact.
    const harness = makeController({
      state: {
        cloudOnlyRecords: {
          entries: [releasedRecord("attachments/report.pdf", 1024)],
        },
        cloudOnlyPaths: ["attachments/report.pdf"],
        remoteSnapshot: [],
        hasCompleteRemoteFileIndex: true,
        activeSyncScopeExpansion: null,
      },
    });
    const looksMissing = (): boolean =>
      (harness.controller as unknown as {
        cloudOnlyRecordLooksMissing(path: string): boolean;
      }).cloudOnlyRecordLooksMissing("attachments/report.pdf");
    expect(looksMissing()).toBe(true);
    harness.controller.beginScopeTransition();
    expect(looksMissing()).toBe(false);
    harness.controller.endScopeTransition();
    expect(looksMissing()).toBe(true);
  });
});

describe("已释放行的范围判断", () => {
  it("已释放文件后来超过本机上限时，不把范围外缺席当成云端缺失", () => {
    const harness = makeController({
      state: {
        cloudOnlyRecords: {
          entries: [releasedRecord("attachments/huge.mov", 300 * MB)],
        },
        cloudOnlyPaths: ["attachments/huge.mov"],
        remoteSnapshot: [],
        hasCompleteRemoteFileIndex: true,
      },
      scanner: {
        shouldSyncPath: vi.fn(() => true),
        isPathOutsideSyncScope: vi.fn(() => true),
      },
    });
    const looksMissing = (harness.controller as unknown as {
      cloudOnlyRecordLooksMissing(path: string): boolean;
    }).cloudOnlyRecordLooksMissing("attachments/huge.mov");
    expect(looksMissing).toBe(false);
  });

  it("同样的事实下，路径仍在范围内时仍会判云端缺失", () => {
    const harness = makeController({
      state: {
        cloudOnlyRecords: {
          entries: [releasedRecord("attachments/small.pdf", 10)],
        },
        cloudOnlyPaths: ["attachments/small.pdf"],
        remoteSnapshot: [],
        hasCompleteRemoteFileIndex: true,
      },
      scanner: {
        shouldSyncPath: vi.fn(() => true),
        isPathOutsideSyncScope: vi.fn(() => false),
      },
    });
    const looksMissing = (harness.controller as unknown as {
      cloudOnlyRecordLooksMissing(path: string): boolean;
    }).cloudOnlyRecordLooksMissing("attachments/small.pdf");
    expect(looksMissing).toBe(true);
  });
});

describe("文件夹整夹释放", () => {
  function file(path: string, size = 10) {
    return { path, stat: { size, mtime: 1_000, ctime: 900 } };
  }

  function remote(path: string, overrides: AnyRecord = {}) {
    return {
      path,
      driveId: `id-${path}`,
      size: 10,
      eTag: "e1",
      cTag: "c1",
      ...overrides,
    };
  }

  function makeFolderController(overrides: {
    files: unknown[];
    remotes: unknown[];
    state?: AnyRecord;
    removeDelete?: unknown;
    presentPaths?: string[];
  }) {
    return makeController({
      app: {
        vault: {
          adapter: {
            remove: overrides.removeDelete
              ?? vi.fn().mockResolvedValue(undefined),
          },
          getAbstractFileByPath: vi.fn((path: string) =>
            overrides.presentPaths?.includes(path) ? { path } : null),
          getFiles: vi.fn(() => overrides.files),
        },
        metadataCache: {},
        workspace: {
          getActiveFile: vi.fn(() => null),
          iterateAllLeaves: vi.fn((callback) => callback({
            view: { file: { path: "attachments/open.pdf" } },
          })),
        },
      },
      state: {
        remoteSnapshot: overrides.remotes,
        getBaseEntry: vi.fn((path: string) => (
          path.startsWith("attachments/")
            ? { hash: "aa", size: 10, eTag: "e1" }
            : undefined
        )),
        ...overrides.state,
      },
      scanner: {
        inspectFile: vi.fn(async () => ({
          status: "present",
          entry: { hash: "aa" },
        })),
      },
    });
  }

  it("collects only eligible files and names why the rest were skipped", () => {
    const harness = makeFolderController({
      files: [
        file("attachments/a.png"),
        file("attachments/note.md"),
        file("attachments/open.pdf"),
        file("elsewhere/b.png"),
      ],
      remotes: [
        remote("attachments/a.png"),
        remote("attachments/note.md"),
        remote("attachments/open.pdf"),
      ],
    });

    const plan = harness.controller.planFolderRelease(
      { path: "attachments" },
      harness.state as never,
    );

    expect(plan.candidates.map((candidate) => candidate.path))
      .toEqual(["attachments/a.png"]);
    expect(plan.skipped.get("document-file")).toBe(1);
    expect(plan.skipped.get("open-in-a-leaf")).toBe(1);
    expect(plan.totalBytes).toBe(10);
  });

  it("writes one record batch and deletes afterwards", async () => {
    const harness = makeFolderController({
      files: [file("attachments/a.png"), file("attachments/b.png")],
      remotes: [remote("attachments/a.png"), remote("attachments/b.png")],
    });

    await harness.controller.releaseFolderToCloud(
      { path: "attachments" },
      harness.state as never,
    );

    expect(harness.state.recordCloudOnlyFiles).toHaveBeenCalledTimes(1);
    expect(harness.state.recordCloudOnlyFiles.mock.calls[0]![0]
      .map((item: AnyRecord) => item.path))
      .toEqual(["attachments/a.png", "attachments/b.png"]);
    expect(harness.app.vault.adapter.remove).toHaveBeenCalledTimes(2);
    expect(harness.app.vault.adapter.remove.mock.calls).toEqual([
      ["attachments/a.png"],
      ["attachments/b.png"],
    ]);
    // Records must be durable before any byte is deleted.
    expect(harness.state.recordCloudOnlyFiles.mock.invocationCallOrder[0])
      .toBeLessThan(harness.app.vault.adapter.remove.mock.invocationCallOrder[0]!);
  });

  it("removes the record again for a file whose delete failed", async () => {
    const files = [file("attachments/a.png"), file("attachments/b.png")];
    const harness = makeFolderController({
      files,
      remotes: files.map((item) => remote(item.path)),
      removeDelete: vi.fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("locked")),
      presentPaths: ["attachments/b.png"],
    });

    await harness.controller.releaseFolderToCloud(
      { path: "attachments" },
      harness.state as never,
    );

    expect(harness.state.removeCloudOnlyFiles)
      .toHaveBeenCalledWith(["attachments/b.png"]);
  });

  it("keeps the record when a failed delete's bytes are gone anyway", async () => {
    // A rejected delete may still have removed the file. Dropping its record
    // would leave an unexplained absence, so only a provably-present path may
    // lose its record.
    const harness = makeFolderController({
      files: [file("attachments/a.png")],
      remotes: [remote("attachments/a.png")],
      removeDelete: vi.fn().mockRejectedValue(new Error("locked")),
      presentPaths: [],
    });

    await harness.controller.releaseFolderToCloud(
      { path: "attachments" },
      harness.state as never,
    );

    expect(harness.state.removeCloudOnlyFiles).not.toHaveBeenCalled();
  });

  it("refuses the batch before touching bytes when the record ceiling is reached", async () => {
    const harness = makeFolderController({
      files: [file("attachments/a.png")],
      remotes: [remote("attachments/a.png")],
      state: {
        cloudOnlyRecords: { entries: new Array(20_000).fill({ path: "x" }) },
      },
    });

    await harness.controller.releaseFolderToCloud(
      { path: "attachments" },
      harness.state as never,
    );

    expect(harness.state.recordCloudOnlyFiles).not.toHaveBeenCalled();
    expect(harness.app.vault.adapter.remove).not.toHaveBeenCalled();
  });
});

describe("文件夹标记推导", () => {
  it("marks only folders whose whole cloud subtree is released and empty locally", () => {
    const marks = cloudOnlyFolderMarks({
      recordPaths: ["photos/2024/a.jpg", "photos/2024/b.jpg"],
      remotePaths: ["photos/2024/a.jpg", "photos/2024/b.jpg"],
      localPaths: [],
      completeRemoteIndex: true,
      scopeExpansionPending: false,
    });

    expect(marks.get("photos")).toBe(2);
    expect(marks.get("photos/2024")).toBe(2);
    expect(marks.has("photos/2025")).toBe(false);
  });

  it("never marks a folder that still holds a real file or a different cloud file", () => {
    const local = cloudOnlyFolderMarks({
      recordPaths: ["photos/a.jpg"],
      remotePaths: ["photos/a.jpg"],
      localPaths: ["photos/keep.png"],
      completeRemoteIndex: true,
      scopeExpansionPending: false,
    });
    expect(local.size).toBe(0);

    const mixed = cloudOnlyFolderMarks({
      recordPaths: ["photos/a.jpg"],
      remotePaths: ["photos/a.jpg", "photos/b.jpg"],
      localPaths: [],
      completeRemoteIndex: true,
      scopeExpansionPending: false,
    });
    expect(mixed.size).toBe(0);
  });

  it("claims nothing while the cloud index is incomplete or a scope change is pending", () => {
    for (const input of [
      { completeRemoteIndex: false, scopeExpansionPending: false },
      { completeRemoteIndex: true, scopeExpansionPending: true },
    ]) {
      expect(cloudOnlyFolderMarks({
        recordPaths: ["photos/a.jpg"],
        remotePaths: ["photos/a.jpg"],
        localPaths: [],
        ...input,
      }).size).toBe(0);
    }
  });
});

describe("释放菜单入口", () => {
  function fakeMenu() {
    const items: AnyRecord[] = [];
    return {
      items,
      addItem(callback: (item: AnyRecord) => void) {
        const item: AnyRecord = {
          title: "",
          icon: "",
          section: "",
          disabled: false,
          click: undefined,
          setTitle(value: string) { this.title = value; return this; },
          setIcon(value: string) { this.icon = value; return this; },
          setSection(value: string) { this.section = value; return this; },
          setDisabled(value: boolean) { this.disabled = value; return this; },
          onClick(handler: () => void) { this.click = handler; return this; },
        };
        callback(item);
        items.push(item);
      },
    };
  }

  function vaultFile(path: string, size = 10) {
    return Object.assign(new TFile(), {
      path,
      name: path.slice(path.lastIndexOf("/") + 1),
      basename: path.slice(path.lastIndexOf("/") + 1),
      stat: { size, mtime: 1_000, ctime: 900 },
    });
  }

  function alignedState(path: string) {
    return {
      remoteSnapshot: [{
        path,
        driveId: `id-${path}`,
        size: 10,
        eTag: "e1",
      }],
      getBaseEntry: vi.fn(() => ({ hash: "aa", size: 10, eTag: "e1" })),
    };
  }

  it("shows a note's entry as disabled with the document reason", () => {
    const harness = makeController({
      state: alignedState("notes/a.md"),
    });
    const menu = fakeMenu();
    const file = vaultFile("notes/a.md");

    harness.controller.addReleaseMenu(
      menu as never,
      file,
      harness.state as never,
      "cloud-upload",
    );

    expect(menu.items).toHaveLength(1);
    expect(menu.items[0]!.disabled).toBe(true);
    expect(menu.items[0]!.title).toContain("不支持该类型");
  });

  it("offers the folder action with the eligible count", () => {
    const harness = makeController({
      state: alignedState("attachments/a.png"),
      app: {
        vault: {
          getAbstractFileByPath: vi.fn(() => null),
          getFiles: vi.fn(() => [vaultFile("attachments/a.png")]),
          delete: vi.fn().mockResolvedValue(undefined),
        },
        workspace: { iterateAllLeaves: vi.fn(), getActiveFile: vi.fn(() => null) },
        metadataCache: {},
      },
    });
    const menu = fakeMenu();
    const folder = Object.assign(new TFolder(), { path: "attachments" });

    harness.controller.addReleaseMenu(
      menu as never,
      folder,
      harness.state as never,
      "cloud-upload",
    );

    expect(menu.items).toHaveLength(1);
    expect(menu.items[0]!.disabled).toBe(false);
    expect(menu.items[0]!.title).toBe("释放 1 个文件（保留云端）");
  });

  it("shows a fully released folder as such and offers the folder download", () => {
    const harness = makeController({
      state: {
        cloudOnlyRecords: {
          entries: [{ path: "attachments/a.png" }],
        },
        cloudOnlyPaths: ["attachments/a.png"],
        remoteSnapshot: [{
          path: "attachments/a.png",
          driveId: "id-attachments/a.png",
          size: 10,
          eTag: "e1",
        }],
        hasCompleteRemoteFileIndex: true,
      },
      app: {
        vault: {
          getAbstractFileByPath: vi.fn(() => null),
          getFiles: vi.fn(() => []),
          createFolder: vi.fn().mockResolvedValue(undefined),
          delete: vi.fn().mockResolvedValue(undefined),
        },
        workspace: { iterateAllLeaves: vi.fn(), getActiveFile: vi.fn(() => null) },
        metadataCache: {},
      },
    });
    const menu = fakeMenu();

    harness.controller.addReleaseMenu(
      menu as never,
      Object.assign(new TFolder(), { path: "attachments" }),
      harness.state as never,
      "cloud-upload",
    );

    expect(menu.items).toHaveLength(2);
    expect(menu.items[0]!.disabled).toBe(true);
    expect(menu.items[0]!.title).toBe("已全部释放");
    expect(menu.items[1]!.disabled).toBe(false);
    expect(menu.items[1]!.title).toBe("下载 1 个仅云端文件");
  });

  it("downloads only the released files under the chosen folder", async () => {
    const harness = makeController({
      state: {
        cloudOnlyPaths: ["attachments/a.png", "other/b.png"],
      },
    });

    await harness.controller.downloadReleasedFilesUnder("attachments");

    expect(harness.executor.fetchReleasedFile).toHaveBeenCalledTimes(1);
    expect(harness.executor.fetchReleasedFile).toHaveBeenCalledWith(
      "attachments/a.png",
    );
  });

  it("does not re-request a file that is already downloading", async () => {
    const harness = makeController({
      state: {
        cloudOnlyPaths: ["attachments/a.png", "attachments/b.png"],
        isCloudOnlyHydrating: vi.fn(
          (path: string) => path === "attachments/a.png",
        ),
      },
    });

    await harness.controller.downloadReleasedFilesUnder("attachments");

    expect(harness.executor.fetchReleasedFile).toHaveBeenCalledTimes(1);
    expect(harness.executor.fetchReleasedFile).toHaveBeenCalledWith(
      "attachments/b.png",
    );
    expect(harness.state.beginCloudOnlyHydration).toHaveBeenCalledTimes(1);
    expect(harness.state.beginCloudOnlyHydration).toHaveBeenCalledWith(
      "attachments/b.png",
    );
    expect(harness.state.finishCloudOnlyHydration).toHaveBeenCalledTimes(1);
    expect(harness.state.finishCloudOnlyHydration).toHaveBeenCalledWith(
      "attachments/b.png",
      true,
    );
  });
});

describe("含仅云端文件的文件夹被删除时保留空壳", () => {
  function remote(path: string) {
    return {
      path,
      driveId: `id-${path}`,
      size: 10,
      eTag: "e1",
    };
  }

  function releasedState(paths: string[]) {
    return {
      cloudOnlyRecords: { entries: paths.map((path) => ({ path })) },
      remoteSnapshot: paths.map((path) => remote(path)),
      hasCompleteRemoteFileIndex: true,
      activeSyncScopeExpansion: null,
      cloudOnlyRecordsCorrupt: false,
    };
  }

  it("restores the deleted folder shell and the folders its rows need", async () => {
    const harness = makeController({
      state: releasedState([
        "attachments/a.png",
        "attachments/sub/b.png",
      ]),
    });

    const kept = harness.controller.keepReleasedFolderOnDelete("attachments");

    expect(kept).toBe(true);
    await vi.waitFor(() => {
      expect(harness.app.vault.createFolder.mock.calls.map((call) => call[0]))
        .toEqual(expect.arrayContaining(["attachments", "attachments/sub"]));
    });
  });

  it("restores a mixed folder so its cloud-only rows keep a container", async () => {
    const state = releasedState(["attachments/a.png"]);
    // `real.png` is a normal local file next to the released one. Deleting the
    // folder must still keep the shell: the released row lives in it, and the
    // normal file's own delete event keeps its cloud deletion on the ordinary
    // path. A folder delete must not turn into "the cloud-only files vanished".
    state.remoteSnapshot.push(remote("attachments/real.png"));
    const harness = makeController({ state });

    expect(harness.controller.keepReleasedFolderOnDelete("attachments"))
      .toBe(true);
    await vi.waitFor(() => {
      expect(harness.app.vault.createFolder.mock.calls.map((call) => call[0]))
        .toEqual(expect.arrayContaining(["attachments"]));
    });
  });

  it("leaves an ordinary folder delete alone", () => {
    const harness = makeController({
      state: {
        cloudOnlyRecords: { entries: [{ path: "elsewhere/a.png" }] },
        cloudOnlyRecordsCorrupt: false,
      },
    });

    expect(harness.controller.keepReleasedFolderOnDelete("attachments"))
      .toBe(false);
    expect(harness.app.vault.createFolder).not.toHaveBeenCalled();
  });

  it("does not restore while the release records are unreadable", async () => {
    const state = releasedState(["attachments/a.png"]);
    state.cloudOnlyRecordsCorrupt = true;
    const harness = makeController({ state });

    expect(harness.controller.keepReleasedFolderOnDelete("attachments"))
      .toBe(false);
  });
});

describe("排除期间删除的文件在解除排除后转为仅云端", () => {
  function envelopeWith(
    anchors: Array<Record<string, unknown>>,
  ): { anchors: { byAnchorId: Record<string, unknown> } } {
    const byAnchorId: Record<string, unknown> = {};
    for (const anchor of anchors) {
      byAnchorId[String(anchor.anchorId)] = anchor;
    }
    return { anchors: { byAnchorId } };
  }

  function anchor(
    path: string,
    remoteId: string,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      anchorId: `file:${remoteId}`,
      remoteId,
      lastPath: path,
      size: 10,
      remoteETag: `"${remoteId}-etag"`,
      contentHash: "a".repeat(64),
      confirmedAt: 1,
      confirmedBy: "equal-read",
      ...overrides,
    };
  }

  it("records missing files under a previously excluded folder as cloud-only", async () => {
    const harness = makeController({
      state: {
        cloudOnlyPaths: [],
        cloudOnlyRecords: { entries: [] },
        remoteSnapshot: [
          {
            path: "attachments/sub/a.png",
            driveId: "id-a",
            size: 12,
            eTag: '"a-etag"',
            cTag: '"c:a"',
          },
        ],
        peekCommittedV2Envelope: () => envelopeWith([
          anchor("attachments/sub/a.png", "id-a", { size: 10 }),
          // Still outside the new scope: not adopted yet.
          anchor("notes/keep.md", "id-b"),
          // Never excluded: the delete happened in scope and must sync.
          anchor("other/c.png", "id-c"),
        ]),
      },
      scanner: {
        shouldSyncPath: vi.fn((path: string) => path.startsWith("attachments/")),
      },
    });

    const adopted = await harness.controller.adoptOutOfScopeDeletes([
      "attachments",
    ]);

    expect(adopted).toBe(1);
    const calls = harness.state.recordCloudOnlyFiles.mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toEqual([
      expect.objectContaining({
        path: "attachments/sub/a.png",
        remoteId: "id-a",
        size: 12,
        eTag: '"a-etag"',
        cTag: '"c:a"',
        sha256Hash: "a".repeat(64),
        source: "never-downloaded",
      }),
    ]);
    // The deleted folder gets its shell back so the rows have a container.
    expect(
      harness.app.vault.createFolder.mock.calls.map((call: unknown[]) => call[0]),
    ).toEqual(["attachments", "attachments/sub"]);
  });

  it("leaves files that are back on disk, already recorded, or unprovable alone", async () => {
    const present = { path: "attachments/present.png" };
    const harness = makeController({
      app: {
        vault: {
          getAbstractFileByPath: vi.fn((path: string) =>
            path === present.path ? present : null),
          getFiles: vi.fn(() => []),
          createFolder: vi.fn().mockResolvedValue(undefined),
          delete: vi.fn().mockResolvedValue(undefined),
        },
      },
      state: {
        cloudOnlyPaths: ["attachments/recorded.png"],
        cloudOnlyRecords: { entries: [] },
        remoteSnapshot: [],
        peekCommittedV2Envelope: () => envelopeWith([
          anchor("attachments/present.png", "id-present"),
          anchor("attachments/recorded.png", "id-recorded"),
          // No remote eTag anywhere: cannot state the released version.
          anchor("attachments/no-etag.png", "id-no-etag", {
            remoteETag: undefined,
          }),
          anchor("attachments/no-id.png", "id-missing", { remoteId: undefined }),
        ]),
      },
      scanner: { shouldSyncPath: vi.fn(() => true) },
    });

    expect(await harness.controller.adoptOutOfScopeDeletes(["attachments"]))
      .toBe(0);
    expect(harness.state.recordCloudOnlyFiles).not.toHaveBeenCalled();
    expect(harness.app.vault.createFolder).not.toHaveBeenCalled();
  });

  it("refuses to un-exclude when the adopted write is rejected", async () => {
    const harness = makeController({
      state: {
        cloudOnlyPaths: [],
        cloudOnlyRecords: { entries: [] },
        recordCloudOnlyFiles: vi.fn().mockRejectedValue(
          new Error("Cloud-only records rejected"),
        ),
        remoteSnapshot: [],
        peekCommittedV2Envelope: () => envelopeWith([
          anchor("attachments/a.png", "id-a"),
        ]),
      },
      scanner: { shouldSyncPath: vi.fn(() => true) },
    });

    await expect(
      harness.controller.adoptOutOfScopeDeletes(["attachments"]),
    ).rejects.toThrow("Cloud-only records rejected");
    expect(harness.app.vault.createFolder).not.toHaveBeenCalled();
  });

  it("does nothing without previous exclusions or on WebDAV", async () => {
    const harness = makeController();
    expect(await harness.controller.adoptOutOfScopeDeletes([])).toBe(0);

    const webdav = makeController({
      isWebDavActive: true,
      state: {
        peekCommittedV2Envelope: () => ({ anchors: { byAnchorId: {} } }),
      },
    });
    expect(await webdav.controller.adoptOutOfScopeDeletes(["attachments"]))
      .toBe(0);
  });
});
