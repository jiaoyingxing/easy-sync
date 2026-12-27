import { describe, expect, it, vi } from "vitest";
import type { App, WorkspaceLeaf } from "obsidian";
import { I18n } from "../src/i18n";
import type { SyncProgressState } from "../src/sync/sync-progress";
import { SyncActionType } from "../src/sync/types";
import { NOTICE_PRIORITY } from "../src/ui/notice-center";
import { SYNC_RESULT_NOTICE_DURATION_MS } from "../src/ui/sync-notice";
import {
  SyncPanelController,
  type SyncPanelControllerPorts,
} from "../src/ui/sync-panel-controller";

function progressState(
  overrides: Partial<SyncProgressState> = {},
): SyncProgressState {
  return {
    activityKind: "fullSync",
    phase: "executing",
    current: 0,
    total: 0,
    currentFile: "",
    currentItemBytes: 0,
    currentItemTotalBytes: 0,
    cancelRequested: false,
    completedFiles: [],
    completedCount: 0,
    startedAt: 1,
    ...overrides,
  };
}

function leaf(shown: boolean): WorkspaceLeaf {
  return {
    view: { containerEl: { isShown: () => shown } },
  } as unknown as WorkspaceLeaf;
}

function makeController(overrides: Partial<SyncPanelControllerPorts> = {}) {
  const show = vi.fn();
  const clear = vi.fn();
  const progress = {
    state: progressState(),
    setByteProgress: vi.fn(),
    completeCurrentItem: vi.fn(),
    addCompletedFile: vi.fn(),
    revertCompletedFile: vi.fn(() => true),
  };
  const renderProgress = vi.fn();
  const ports: SyncPanelControllerPorts = {
    getApp: () => ({ workspace: {} } as App),
    getI18n: () => ({ t: ((key: string) => key) as never }),
    getNoticeCenter: () => ({ show, clear, activeKey: null }),
    getProgressStore: () => progress,
    getSyncExecutor: () => ({ isRunning: true }),
    getSyncView: () => ({ renderProgress }),
    isNoticeSuppressed: () => false,
    refreshNoticeVisibility: vi.fn(),
    isRunCancelled: () => false,
    isRunPlanReviewPaused: () => false,
    noteSelfSyncBundleUpdate: vi.fn(),
    ...overrides,
  };
  return {
    controller: new SyncPanelController(ports),
    ports,
    show,
    clear,
    progress,
    renderProgress,
  };
}

describe("SyncPanelController", () => {
  it("selects a visible EasySync leaf, otherwise the first", () => {
    const first = leaf(false);
    const visible = leaf(true);
    const getLeavesOfType = vi.fn(() => [first, visible]);
    const { controller } = makeController({
      getApp: () => ({ workspace: { getLeavesOfType } } as unknown as App),
    });

    expect(controller.primarySyncViewLeaf()).toBe(visible);
    getLeavesOfType.mockReturnValue([first, leaf(false)]);
    expect(controller.primarySyncViewLeaf()).toBe(first);
    getLeavesOfType.mockReturnValue([]);
    expect(controller.primarySyncViewLeaf()).toBeNull();
  });

  it("activates an existing leaf and asks the root to refresh notice visibility", async () => {
    const existing = leaf(true);
    const revealLeaf = vi.fn(async () => undefined);
    const setActiveLeaf = vi.fn();
    const refresh = vi.fn();
    const { controller } = makeController({
      getApp: () => ({
        workspace: {
          getLeavesOfType: () => [existing],
          revealLeaf,
          setActiveLeaf,
        },
      } as unknown as App),
      refreshNoticeVisibility: refresh,
    });

    await controller.activateSyncView();

    expect(revealLeaf).toHaveBeenCalledWith(existing);
    expect(setActiveLeaf).toHaveBeenCalledWith(existing, { focus: true });
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("creates a left-sidebar leaf when none exists", async () => {
    const created = {
      ...leaf(false),
      setViewState: vi.fn(async () => undefined),
    } as unknown as WorkspaceLeaf;
    const revealLeaf = vi.fn(async () => undefined);
    const setActiveLeaf = vi.fn();
    const { controller } = makeController({
      getApp: () => ({
        workspace: {
          getLeavesOfType: () => [],
          getLeftLeaf: () => created,
          revealLeaf,
          setActiveLeaf,
        },
      } as unknown as App),
    });

    await controller.activateSyncView();

    expect(created.setViewState).toHaveBeenCalledWith({
      type: "easy-sync-detail",
      active: true,
    });
    expect(revealLeaf).toHaveBeenCalledWith(created);
    expect(setActiveLeaf).toHaveBeenCalledWith(created, { focus: true });
  });

  it("shows the lifecycle notice unless the visible sidebar suppresses it", () => {
    const regular = makeController();
    regular.controller.beginSyncNotice();
    expect(regular.show).toHaveBeenCalledWith(expect.objectContaining({
      key: "sync-progress",
      priority: NOTICE_PRIORITY.progress,
      durationMs: 0,
    }));

    const suppressed = makeController({ isNoticeSuppressed: () => true });
    suppressed.controller.beginSyncNotice();
    expect(suppressed.show).not.toHaveBeenCalled();
  });

  it("shows the missing-cloud-repository hold as an attention Notice, not a failure", () => {
    const i18n = new I18n("zh-cn");
    const { controller, show } = makeController({
      getI18n: () => i18n,
    });
    const message = i18n.t("result.v2RemoteRepositoryMissing");

    controller.finishSyncNotice({
      success: false,
      uploaded: 0,
      downloaded: 0,
      deleted: 0,
      conflicts: 0,
      remoteDeletePending: 0,
      deferred: 1,
      skippedLarge: 0,
      skippedIgnored: 0,
      errors: 0,
      authExpired: false,
      message,
      runFacts: {
        termination: "normal",
        ordinaryPlanning: "not-entered",
        userFileChanges: "unknown",
      },
    });

    expect(show).toHaveBeenCalledWith(expect.objectContaining({
      key: "sync-result:paused",
      message,
      priority: NOTICE_PRIORITY.attention,
      durationMs: SYNC_RESULT_NOTICE_DURATION_MS,
      className: "easy-sync-notice-result",
    }));
    expect(show).not.toHaveBeenCalledWith(expect.objectContaining({
      key: "sync-result:failed",
      priority: NOTICE_PRIORITY.failure,
    }));
  });

  it("feeds completed and reverted rows to the progress store and view", () => {
    const { controller, progress, renderProgress } = makeController();
    vi.spyOn(controller, "scheduleSyncNoticeUpdate").mockImplementation(() => {});

    controller.handleFileComplete(
      "note.md",
      SyncActionType.Download,
      true,
      undefined,
      10,
    );
    expect(progress.completeCurrentItem).toHaveBeenCalledOnce();
    expect(progress.addCompletedFile).toHaveBeenCalledWith(expect.objectContaining({
      path: "note.md",
      actionType: SyncActionType.Download,
      status: "download",
    }));
    expect(renderProgress).toHaveBeenCalledOnce();

    controller.handleFileReverted("note.md", "checkpoint failed");
    expect(progress.revertCompletedFile).toHaveBeenCalledWith(
      "note.md",
      "checkpoint failed",
    );
    expect(renderProgress).toHaveBeenCalledTimes(2);
  });

  it("patches byte progress and schedules one notice refresh", () => {
    const { controller, progress, renderProgress } = makeController();
    const schedule = vi
      .spyOn(controller, "scheduleSyncNoticeUpdate")
      .mockImplementation(() => {});

    controller.handleFileProgress(3, 10);

    expect(progress.setByteProgress).toHaveBeenCalledWith(3, 10);
    expect(renderProgress).toHaveBeenCalledOnce();
    expect(schedule).toHaveBeenCalledOnce();
  });
});
