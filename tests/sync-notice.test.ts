import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProgressBarComponent } from "obsidian";
import { I18n } from "../src/i18n";
import {
  createNativeSyncProgressNoticeMessage,
  createSyncProgressNoticeMessage,
  formatSyncProgressNoticeLabel,
  resolveSyncProgressNoticePresentation,
  resolveSyncNoticeOutcome,
  shouldSuppressSyncNoticeForVisibleSidebar,
} from "../src/ui/sync-notice";
import type { SyncProgressState } from "../src/sync/sync-progress";
import type { SyncResult } from "../src/sync/sync-executor";
import { SyncActionType } from "../src/sync/types";

function result(overrides: Partial<SyncResult> = {}): SyncResult {
  return {
    success: true,
    uploaded: 0,
    downloaded: 0,
    deleted: 0,
    conflicts: 0,
    deferred: 0,
    skippedLarge: 0,
    skippedIgnored: 0,
    errors: 0,
    authExpired: false,
    message: "synced",
    ...overrides,
  };
}

describe("resolveSyncNoticeOutcome", () => {
  it("shows completion after a successful no-change sync", () => {
    expect(resolveSyncNoticeOutcome(result())).toEqual({
      kind: "completed",
      count: 0,
    });
  });

  it("does not show the generic failure Notice for a vault-rename waiting round", () => {
    expect(resolveSyncNoticeOutcome(result({
      success: false,
      vaultNameFollowingPending: true,
      message: "Rename the vault before syncing can continue.",
    }))).toBeNull();
  });

  it("also shows completion when files changed", () => {
    expect(resolveSyncNoticeOutcome(result({ uploaded: 1 }))).toEqual({
      kind: "completed",
      count: 0,
    });
  });

  it("also shows completion when the run only moved files or changed folders", () => {
    expect(resolveSyncNoticeOutcome(result({ filesMoved: 1 }))).toEqual({
      kind: "completed",
      count: 0,
    });
    expect(resolveSyncNoticeOutcome(result({
      foldersCreated: 1,
      foldersMoved: 2,
      foldersDeleted: 1,
    }))).toEqual({
      kind: "completed",
      count: 0,
    });
  });

  it("treats a size-skip-only round as completed like any healthy no-change round", () => {
    // 2026-09-16 拍板：按设置跳过是预期行为、零行动——与历史状态同层同据，
    // 不再把「只含按设置跳过」的轮当作未完成（完成通知与侧栏可见抑制不变）。
    expect(resolveSyncNoticeOutcome(result({ skippedLarge: 1 }))).toEqual({
      kind: "completed",
      count: 0,
    });
  });

  it("does not show a success notice while an actively changing file waits for the next round", () => {
    expect(resolveSyncNoticeOutcome(result({ deferred: 1 }))).toBeNull();
  });

  it("surfaces conflicts instead of a completion message", () => {
    expect(resolveSyncNoticeOutcome(result({ uploaded: 1, conflicts: 2 }))).toEqual({
      kind: "conflicts",
      count: 2,
    });
  });

  it("distinguishes remote deletion confirmation from conflicts in the result notice", () => {
    const remoteDelete = {
      path: "deleted-remotely.md",
      status: "conflict" as const,
      actionType: SyncActionType.ConfirmLocalDelete,
    };
    const conflict = {
      path: "edited-both-sides.md",
      status: "conflict" as const,
      actionType: SyncActionType.Conflict,
    };

    expect(resolveSyncNoticeOutcome(
      result({ conflicts: 1 }),
      {},
      [remoteDelete],
    )).toEqual({
      kind: "remoteDeletes",
      count: 1,
    });
    expect(resolveSyncNoticeOutcome(
      result({ conflicts: 2 }),
      {},
      [remoteDelete, conflict],
    )).toEqual({
      kind: "mixedPending",
      count: 1,
      remoteDeletes: 1,
    });
  });

  it("uses the executor's direct remote-delete split over retained rows", () => {
    const remoteDelete = {
      path: "deleted-remotely.md",
      status: "conflict" as const,
      actionType: SyncActionType.ConfirmLocalDelete,
    };
    const conflict = {
      path: "edited-both-sides.md",
      status: "conflict" as const,
      actionType: SyncActionType.Conflict,
    };

    // The direct split works even when the retained rows were capped away.
    expect(resolveSyncNoticeOutcome(
      result({ conflicts: 2, remoteDeletePending: 2 }),
      {},
      [],
    )).toEqual({ kind: "remoteDeletes", count: 2 });
    expect(resolveSyncNoticeOutcome(
      result({ conflicts: 2, remoteDeletePending: 1 }),
      {},
      [],
    )).toEqual({ kind: "mixedPending", count: 1, remoteDeletes: 1 });
    // A direct 0 wins over a ConfirmLocalDelete row that would infer 1.
    expect(resolveSyncNoticeOutcome(
      result({ conflicts: 1, remoteDeletePending: 0 }),
      {},
      [remoteDelete],
    )).toEqual({ kind: "conflicts", count: 1 });
    // The old inference stays verbatim when the field is absent (legacy
    // results are represented by this helper's missing field).
    expect(resolveSyncNoticeOutcome(
      result({ conflicts: 2 }),
      {},
      [remoteDelete, conflict],
    )).toEqual({ kind: "mixedPending", count: 1, remoteDeletes: 1 });
  });

  it("uses failure when errors and conflicts occur in the same run", () => {
    expect(resolveSyncNoticeOutcome(result({
      success: false,
      errors: 1,
      conflicts: 2,
    }))).toEqual({ kind: "failed", count: 0 });
  });

  it("keeps the structured recovery failure message for the terminal notice", () => {
    expect(resolveSyncNoticeOutcome(result({
      success: false,
      errors: 1,
      message: "verified 2/3; failed at Notes/c.md",
      remoteScopeRecovery: {
        schemaVersion: 1,
        operationFingerprint: "abcdef123456",
        protocolPreflight: "ready",
        total: 3,
        verifiedThisRun: 2,
        reused: 0,
        invalidated: 0,
        remaining: 1,
        failureStage: "body-verification",
        firstFailurePath: "Notes/c.md",
      },
    }))).toEqual({
      kind: "failed",
      count: 0,
      message: "verified 2/3; failed at Notes/c.md",
    });
  });

  it("keeps review, cancellation and auth expiry distinct from generic failure", () => {
    expect(resolveSyncNoticeOutcome(result({ success: false }), { pausedForReview: true }))
      .toEqual({ kind: "review", count: 0 });
    expect(resolveSyncNoticeOutcome(result({ success: false }), { cancelled: true }))
      .toEqual({ kind: "cancelled", count: 0 });
    expect(resolveSyncNoticeOutcome(result({ success: false, authExpired: true })))
      .toEqual({ kind: "authExpired", count: 0 });
  });

  it("presents the missing-cloud-repository hold as paused, not failed", () => {
    const zh = new I18n("zh-cn");
    const en = new I18n("en");
    const runFacts = {
      termination: "normal" as const,
      ordinaryPlanning: "not-entered" as const,
      userFileChanges: "unknown" as const,
    };
    for (const message of [
      zh.t("result.v2RemoteRepositoryMissing"),
      en.t("result.v2RemoteRepositoryMissing"),
      "result.v2RemoteRepositoryMissing",
    ]) {
      expect(resolveSyncNoticeOutcome(result({
        success: false,
        errors: 0,
        deferred: 1,
        message,
        runFacts,
      }))).toEqual({ kind: "paused", count: 0, message });
    }
  });

  it("keeps genuine failures and ordinary deferred rounds failed", () => {
    const zh = new I18n("zh-cn");
    const missingMessage = zh.t("result.v2RemoteRepositoryMissing");
    const runFacts = {
      termination: "normal" as const,
      ordinaryPlanning: "not-entered" as const,
      userFileChanges: "unknown" as const,
    };
    // A real error with the same message must stay a failure.
    expect(resolveSyncNoticeOutcome(result({
      success: false,
      errors: 1,
      deferred: 1,
      message: missingMessage,
      runFacts,
    }))).toEqual({ kind: "failed", count: 0 });
    // An ordinary deferred round without the missing-repository proof is not paused.
    expect(resolveSyncNoticeOutcome(result({
      success: false,
      errors: 0,
      deferred: 1,
      message: zh.t("result.deferred", { deferred: 1 }),
      runFacts,
    }))).toEqual({ kind: "failed", count: 0 });
    // Any completed action or entered planning contradicts the pre-plan hold.
    expect(resolveSyncNoticeOutcome(result({
      success: false,
      errors: 0,
      deferred: 1,
      uploaded: 1,
      message: missingMessage,
      runFacts,
    }))).toEqual({ kind: "failed", count: 0 });
    expect(resolveSyncNoticeOutcome(result({
      success: false,
      errors: 0,
      deferred: 1,
      message: missingMessage,
      runFacts: { ...runFacts, ordinaryPlanning: "entered" },
    }))).toEqual({ kind: "failed", count: 0 });
  });
});

describe("shouldSuppressSyncNoticeForVisibleSidebar", () => {
  it("suppresses duplicate sync notices while the EasySync sidebar is visible", () => {
    expect(shouldSuppressSyncNoticeForVisibleSidebar({
      leftSidebarCollapsed: false,
      easySyncViewVisibleInLeftSidebar: true,
    })).toBe(true);
  });

  it("keeps sync notices when the sidebar is collapsed or another sidebar tab is visible", () => {
    expect(shouldSuppressSyncNoticeForVisibleSidebar({
      leftSidebarCollapsed: true,
      easySyncViewVisibleInLeftSidebar: true,
    })).toBe(false);
    expect(shouldSuppressSyncNoticeForVisibleSidebar({
      leftSidebarCollapsed: false,
      easySyncViewVisibleInLeftSidebar: false,
    })).toBe(false);
  });
});

function progress(
  overrides: Partial<SyncProgressState> = {},
): SyncProgressState {
  return {
    phase: "idle",
    current: 0,
    total: 0,
    currentFile: "",
    currentItemBytes: 0,
    currentItemTotalBytes: 0,
    currentItemComplete: false,
    cancelRequested: false,
    completedFiles: [],
    completedCount: 0,
    startedAt: 1,
    ...overrides,
  };
}

describe("resolveSyncProgressNoticePresentation", () => {
  it("moves from start into named pre-execution stages without inventing progress", () => {
    expect(resolveSyncProgressNoticePresentation(progress())).toMatchObject({
      kind: "starting",
      determinate: false,
      percent: 0,
    });
    expect(resolveSyncProgressNoticePresentation(progress({ phase: "preparing" })))
      .toMatchObject({
        kind: "stage",
        determinate: false,
        percent: 0,
        activity: { kind: "preparing", labelKey: "progress.preparingRemote" },
      });
  });

  it("shows a progress bar only after a phase exposes concrete progress", () => {
    for (const phase of [
      "idle",
      "scanning",
      "recovering",
      "preparing",
      "baseline",
      "checking",
      "planningRecords",
      "planning",
      "savingPlan",
      "establishingSync",
      "preparingAction",
      "committing",
    ] as const) {
      expect(resolveSyncProgressNoticePresentation(progress({ phase })))
        .toMatchObject({ showProgressBar: false });
    }

    expect(resolveSyncProgressNoticePresentation(progress({
      phase: "verifying",
      current: 2,
      total: 5,
    }))).toMatchObject({ showProgressBar: true });
    expect(resolveSyncProgressNoticePresentation(progress({ phase: "verifying" })))
      .toMatchObject({ showProgressBar: false });
    expect(resolveSyncProgressNoticePresentation(progress({
      phase: "executing",
      current: 3,
      total: 12,
    }))).toMatchObject({ showProgressBar: true });
    expect(resolveSyncProgressNoticePresentation(progress({ phase: "executing" })))
      .toMatchObject({ showProgressBar: false });
  });

  it("joins a phase count into the same notice text without a bar", () => {
    const i18n = new I18n("zh-cn");
    const presentation = resolveSyncProgressNoticePresentation(progress({
      phase: "planningRecords",
      phaseMetric: { current: 3, total: 10, unit: "batches" },
    }));

    expect(presentation).toMatchObject({
      kind: "stage",
      determinate: false,
      showProgressBar: false,
      metric: { kind: "count", current: 3, total: 10, unit: "batches" },
    });
    expect(formatSyncProgressNoticeLabel(presentation, i18n.t.bind(i18n)))
      .toBe("☁️ 整理同步记录 3/10批");
  });

  it("holds a young stage and its count until the readable window closes", () => {
    const i18n = new I18n("zh-cn");
    const now = 1_000_000;
    const young = progress({
      phase: "planningRecords",
      startedAt: now,
      phaseStartedAt: now,
      phaseMetric: { current: 3, total: 10, unit: "batches" },
    });

    const withheld = resolveSyncProgressNoticePresentation(young, now);
    expect(withheld).toMatchObject({
      kind: "stage",
      determinate: false,
      showProgressBar: false,
    });
    expect(withheld.metric).toBeUndefined();
    expect(formatSyncProgressNoticeLabel(withheld, i18n.t.bind(i18n)))
      .toBe("☁️ 同步进行中…");

    const revealed = resolveSyncProgressNoticePresentation(young, now + 300);
    expect(revealed).toMatchObject({
      kind: "stage",
      metric: { kind: "count", current: 3, total: 10, unit: "batches" },
    });
    expect(formatSyncProgressNoticeLabel(revealed, i18n.t.bind(i18n)))
      .toBe("☁️ 整理同步记录 3/10批");
  });

  it("keeps a bare zero out of the notice text", () => {
    const i18n = new I18n("zh-cn");
    const now = 1_000_000;
    const checking = progress({
      phase: "checking",
      startedAt: now - 2_000,
      phaseStartedAt: now - 2_000,
      phaseMetric: { current: 0, unit: "items" },
    });
    const presentation = resolveSyncProgressNoticePresentation(checking, now);
    expect(presentation.kind).toBe("stage");
    expect(presentation.metric).toBeUndefined();
    expect(formatSyncProgressNoticeLabel(presentation, i18n.t.bind(i18n)))
      .toBe("☁️ 检查云端变更…");
  });

  it("uses whole-run progress only when execution has a known total", () => {
    expect(resolveSyncProgressNoticePresentation(progress({
      phase: "executing",
      // `current` counts settled items (2026-10-26): 3 done + half of the
      // current item's bytes = 29% of 12.
      current: 3,
      total: 12,
      currentItemBytes: 50,
      currentItemTotalBytes: 100,
    }))).toMatchObject({
      kind: "progress",
      determinate: true,
      percent: 29,
      current: 3,
      total: 12,
    });
  });

  it("surfaces cancelling before the terminal cancelled result", () => {
    expect(resolveSyncProgressNoticePresentation(progress({
      phase: "executing",
      current: 2,
      total: 5,
      cancelRequested: true,
    }))).toMatchObject({
      kind: "cancelling",
      activity: { kind: "cancelling" },
    });
  });

  it("uses phase counts directly while verifying files", () => {
    const state = progress({
      phase: "verifying",
      current: 2,
      total: 5,
    });
    const presentation = resolveSyncProgressNoticePresentation(state);

    expect(presentation).toMatchObject({
      kind: "verify",
      determinate: true,
      percent: 40,
      showProgressBar: true,
    });
    expect(formatSyncProgressNoticeLabel(
      presentation,
      new I18n("zh-cn").t.bind(new I18n("zh-cn")),
    )).toBe("☁️ 验证文件一致性 2/5");
  });

  it("uses resumable remote-scope proof counts across recovery phases", () => {
    const state = progress({
      phase: "checking",
      recoveryVerification: {
        operationFingerprint: "abcdef123456",
        protocolPreflight: "ready",
        total: 10,
        verifiedThisRun: 2,
        reused: 5,
        invalidated: 1,
        remaining: 3,
      },
    });
    const presentation = resolveSyncProgressNoticePresentation(state);

    expect(presentation).toMatchObject({
      kind: "recovery",
      showProgressBar: true,
      determinate: true,
      percent: 70,
      current: 7,
      total: 10,
    });
    expect(formatSyncProgressNoticeLabel(
      presentation,
      new I18n("zh-cn").t.bind(new I18n("zh-cn")),
    )).toBe("☁️ 核验云端文件 7/10");
  });

  it("formats the visible lifecycle sequence with concise localized text", () => {
    const i18n = new I18n("zh-cn");
    const t = i18n.t.bind(i18n);
    const cases = [
      [progress(), "☁️ 开始同步"],
      [progress({ phase: "scanning" }), "☁️ 扫描本机文件…"],
      [progress({ phase: "preparing" }), "☁️ 准备云端存储…"],
      [progress({ phase: "checking" }), "☁️ 检查云端变更…"],
      [progress({ phase: "planning" }), "☁️ 生成同步计划…"],
      [progress({ phase: "verifying", current: 2, total: 5 }), "☁️ 验证文件一致性 2/5"],
      [progress({ phase: "executing", current: 3, total: 12 }), "☁️ 正在同步 3/12"],
      [progress({
        phase: "executing",
        current: 3,
        total: 12,
        currentActionType: SyncActionType.MoveRemoteFolder,
      }), "☁️ 正在移动或重命名云端文件夹 3/12"],
      [progress({ phase: "executing", cancelRequested: true }), "⛔ 正在取消同步…"],
    ] as const;

    for (const [state, expected] of cases) {
      const presentation = resolveSyncProgressNoticePresentation(state);
      expect(formatSyncProgressNoticeLabel(presentation, t)).toBe(expected);
    }
  });
});

class FakeNode {
  readonly children: FakeNode[] = [];
  readonly attributes = new Map<string, string>();
  readonly classList = {
    add: (...tokens: string[]) => {
      const classes = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const token of tokens) classes.add(token);
      this.className = [...classes].join(" ");
    },
  };
  className = "";
  textContent = "";

  appendChild(child: FakeNode): FakeNode {
    this.children.push(child);
    return child;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
}

describe("createSyncProgressNoticeMessage", () => {
  // Emulate Obsidian's renderer-injected global element factories against the
  // per-test fake document; production code must use the official helpers.
  function stubObsidianElementFactories(): void {
    const doc = (globalThis as { document?: Document }).document;
    vi.stubGlobal(
      "createFragment",
      () => doc?.createDocumentFragment() ?? new FakeNode(),
    );
    vi.stubGlobal("createDiv", () => doc?.createElement("div") ?? new FakeNode());
  }
  const ProgressBarMock = ProgressBarComponent as unknown as {
    instances: Array<ProgressBarComponent & { containerEl: HTMLElement }>;
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    ProgressBarMock.instances.length = 0;
  });

  it("uses Obsidian ProgressBarComponent for determinate progress", () => {
    vi.stubGlobal("document", {
      createDocumentFragment: () => new FakeNode(),
      createElement: () => new FakeNode(),
    });
    stubObsidianElementFactories();

    createSyncProgressNoticeMessage("Syncing 3/12", 21, true);

    expect(ProgressBarMock.instances).toHaveLength(1);
    expect(ProgressBarMock.instances[0].getValue()).toBe(21);
    expect((ProgressBarMock.instances[0].containerEl as unknown as FakeNode).className)
      .toBe("easy-sync-notice-progress-native");
  });

  it("uses the same official component at zero for unknown-total progress", () => {
    vi.stubGlobal("document", {
      createDocumentFragment: () => new FakeNode(),
      createElement: () => new FakeNode(),
    });
    stubObsidianElementFactories();

    createSyncProgressNoticeMessage("Starting sync", 0, false);

    expect(ProgressBarMock.instances).toHaveLength(1);
    expect(ProgressBarMock.instances[0].getValue()).toBe(0);
    expect((ProgressBarMock.instances[0].containerEl as unknown as FakeNode).className)
      .toBe("easy-sync-notice-progress-native");
  });

  it("renders stage text without a progress component when the phase has no progress signal", () => {
    vi.stubGlobal("document", {
      createDocumentFragment: () => new FakeNode(),
      createElement: () => new FakeNode(),
    });
    stubObsidianElementFactories();

    const message = createSyncProgressNoticeMessage(
      "Checking remote changes",
      0,
      false,
      false,
    ) as unknown as FakeNode;

    expect(ProgressBarMock.instances).toHaveLength(0);
    expect(message.children[0]?.children).toHaveLength(1);
    expect(message.children[0]?.className)
      .toBe("easy-sync-notice-progress-content is-text-only");
    expect(message.children[0]?.children[0]?.textContent).toBe("Checking remote changes");
  });

  it("fits text-only and phone progress notices to their visible content", () => {
    const styles = readFileSync("styles.css", "utf8");
    const textOnlyBlock = styles.match(
      /\.easy-sync-notice-progress-content\.is-text-only\s*\{([^}]*)\}/,
    )?.[1] ?? "";
    expect(textOnlyBlock).toMatch(/width:\s*auto/);

    const phoneBlock = styles.match(
      /\.is-phone \.notice\.easy-sync-notice-progress\s*\{([^}]*)\}/,
    )?.[1] ?? "";
    expect(phoneBlock).toMatch(/align-self:\s*center/);
    expect(phoneBlock).toMatch(/width:\s*fit-content/);
  });

  it("builds the native progress notice as text plus one bare progress element", () => {
    const createElement = vi.fn((tag: string) =>
      Object.assign(new FakeNode(), { nodeName: tag.toUpperCase() }),
    );
    const doc = {
      createDocumentFragment: () => new FakeNode(),
      createElement,
      createTextNode: (text: string) =>
        Object.assign(new FakeNode(), { nodeType: 3, textContent: text }),
    };
    const createEl = vi.fn((tag: string) => doc.createElement(tag));
    vi.stubGlobal("activeDocument", doc);
    vi.stubGlobal("createFragment", () => doc.createDocumentFragment());
    vi.stubGlobal("createEl", createEl);

    const message = createNativeSyncProgressNoticeMessage(
      "Syncing 3/12",
      21,
      true,
    ) as unknown as FakeNode;

    expect(createEl).toHaveBeenCalledTimes(1);
    expect(createEl).toHaveBeenCalledWith("progress");
    expect(createElement).toHaveBeenCalledTimes(1);
    expect(message.children).toHaveLength(2);
    expect(message.children[0].textContent).toBe("Syncing 3/12");
    expect(message.children[0].nodeType).toBe(3);
    const progress = message.children[1];
    expect(progress.nodeName).toBe("PROGRESS");
    expect(Object.fromEntries(progress.attributes)).toEqual({
      max: "100",
      value: "21",
    });
    expect(progress.children).toHaveLength(0);
    expect(progress.className).toBe("");
  });

  it("keeps the native progress notice as text when there is no trusted progress", () => {
    expect(
      createNativeSyncProgressNoticeMessage("Starting sync", 0, false),
    ).toBe("Starting sync");
  });
});
