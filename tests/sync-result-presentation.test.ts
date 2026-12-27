import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { I18n } from "../src/i18n";
import type { SyncResult } from "../src/sync/sync-executor";
import {
  collectSyncHistoryDeferredFacts,
  isDeferredFileProgress,
  type FileProgress,
} from "../src/sync/sync-progress";
import type { SyncHistoryEntry } from "../src/sync/state-manager";
import { SyncActionType } from "../src/sync/types";
import {
  formatSyncHistoryDurationSeconds,
  formatSyncResultMessage,
  hasUnresolvedVisibleDeferrals,
  hasUnresolvedVisibleDeferralsInHistory,
  isDeferredBookkeepingPendingIssue,
  isRecoveryOnlySyncHistoryEntry,
  isSyncResultFullyComplete,
  latestVisibleSyncHistoryEntry,
  resolveSyncHistoryDisplayTimeMs,
  resolveSyncHistoryDurationMs,
  resolveSyncHistoryRecordSpan,
  resolveSyncPendingAttentionCounts,
  resolveSyncHistoryStatus,
} from "../src/ui/sync-result-presentation";

function result(overrides: Partial<SyncResult> = {}): SyncResult {
  return {
    success: true,
    uploaded: 0,
    downloaded: 0,
    deleted: 0,
    conflicts: 0,
    remoteDeletePending: 0,
    deferred: 0,
    skippedLarge: 0,
    skippedIgnored: 0,
    errors: 0,
    authExpired: false,
    message: "result.synced",
    ...overrides,
  };
}

describe("sync result presentation", () => {
  it("separates explicit deferred rows from errors, skips, and non-deferred RetryLater rows", () => {
    const rows: FileProgress[] = [
      {
        path: "race.md",
        status: "skip",
        actionType: SyncActionType.Download,
        deferred: true,
      },
      {
        path: "legacy-folder",
        status: "skip",
        actionType: SyncActionType.FolderDeferred,
      },
      {
        path: "legacy-upload-change.md",
        status: "skip",
        actionType: SyncActionType.RetryLater,
      },
      {
        path: "breaker.md",
        status: "skip",
        actionType: SyncActionType.RetryLater,
        deferred: false,
      },
      {
        path: "config-skip.bin",
        status: "skip",
        actionType: SyncActionType.SkipLargeFile,
      },
      {
        path: "failed.md",
        status: "error",
        actionType: SyncActionType.Upload,
      },
    ];

    expect(rows.map(isDeferredFileProgress)).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
    ]);
    expect(collectSyncHistoryDeferredFacts({
      deferred: 5,
      files: rows,
    })).toEqual({
      total: 5,
      rows: [rows[0], rows[1], rows[2]],
    });
    expect(collectSyncHistoryDeferredFacts({
      deferred: 4,
      files: [],
    })).toEqual({ total: 4, rows: [] });
  });

  it("reserves completed status for a fully settled run", () => {
    expect(isSyncResultFullyComplete(result())).toBe(true);
    expect(resolveSyncHistoryStatus(result())).toBe("success");

    // 2026-09-16 拍板延伸：按设置跳过（大型文件/已忽略路径）是预期行为、
    // 零行动，不把整轮拖成 partial——与跳过项退出待处理账本同层同据。
    for (const zeroActionSkip of [
      result({ skippedLarge: 1 }),
      result({ skippedLarge: 5 }),
      result({ skippedIgnored: 1 }),
    ]) {
      expect(isSyncResultFullyComplete(zeroActionSkip)).toBe(true);
      expect(resolveSyncHistoryStatus(zeroActionSkip)).toBe("success");
    }

    for (const incomplete of [
      result({ conflicts: 1 }),
      result({ deferred: 1 }),
    ]) {
      expect(isSyncResultFullyComplete(incomplete)).toBe(false);
      expect(resolveSyncHistoryStatus(incomplete)).toBe("partial");
    }
  });

  it("keeps cancellation, login expiry, zero-action failure and partial failure distinct", () => {
    expect(resolveSyncHistoryStatus(
      result({ success: false }),
      { cancelled: true },
    )).toBe("cancelled");
    expect(resolveSyncHistoryStatus(
      result({ success: false, authExpired: true }),
    )).toBe("authExpired");
    expect(resolveSyncHistoryStatus(
      result({ success: false, errors: 1 }),
    )).toBe("failed");
    expect(resolveSyncHistoryStatus(
      result({ success: false, uploaded: 1, errors: 1 }),
    )).toBe("partial");
    expect(resolveSyncHistoryStatus(
      result({ success: false }),
    )).toBe("failed");
  });

  it("shows a pre-plan retryable observation as a neutral retry-pending run without flattening ordinary partial runs", () => {
    const disposition: NonNullable<SyncResult["disposition"]> = {
      kind: "retryable-observation",
      phase: "remotePrepare",
      code: "shared-control-read-unavailable",
      retry: "next-sync",
      component: "v2",
    };
    expect(resolveSyncHistoryStatus(result({
      success: false,
      errors: 1,
      skippedLarge: 1,
      message: "result.remoteReadUnavailable",
      runFacts: {
        termination: "normal",
        ordinaryPlanning: "not-entered",
        userFileChanges: "unknown",
      },
      disposition,
    }))).toBe("retry-pending");
    expect(resolveSyncHistoryStatus(result({
      success: false,
      errors: 1,
      message: "result.remoteReadUnavailable",
      runFacts: {
        termination: "normal",
        ordinaryPlanning: "entered",
        userFileChanges: "unknown",
      },
      disposition,
    }))).toBe("failed");
    expect(resolveSyncHistoryStatus(result({
      success: false,
      uploaded: 1,
      errors: 1,
    }))).toBe("partial");
  });

  it("classifies the missing-cloud-repository hold as paused history, not failed", () => {
    const zh = new I18n("zh-cn");
    const en = new I18n("en");
    const runFacts = {
      termination: "normal" as const,
      ordinaryPlanning: "not-entered" as const,
      userFileChanges: "unknown" as const,
    };
    const missing = (overrides: Partial<SyncResult> = {}) => result({
      success: false,
      errors: 0,
      deferred: 1,
      message: zh.t("result.v2RemoteRepositoryMissing"),
      runFacts,
      ...overrides,
    });

    expect(resolveSyncHistoryStatus(missing())).toBe("paused");
    expect(resolveSyncHistoryStatus(missing({
      message: en.t("result.v2RemoteRepositoryMissing"),
    }))).toBe("paused");
    // Raw message keys are kept for legacy rows and test doubles.
    expect(resolveSyncHistoryStatus(missing({
      message: "result.v2RemoteRepositoryMissing",
    }))).toBe("paused");

    // Genuine failures, ordinary deferrals and post-planning runs stay failed.
    expect(resolveSyncHistoryStatus(missing({ errors: 1 }))).toBe("failed");
    expect(resolveSyncHistoryStatus(missing({
      message: zh.t("result.deferred", { deferred: 1 }),
    }))).toBe("failed");
    expect(resolveSyncHistoryStatus(missing({ uploaded: 1 }))).toBe("failed");
    expect(resolveSyncHistoryStatus(missing({
      runFacts: { ...runFacts, ordinaryPlanning: "entered" },
    }))).toBe("failed");
  });

  it("gives paused history its own non-error copy and status style", () => {
    expect(new I18n("zh-cn").t("syncView.history.status.paused")).toBe("已暂停");
    expect(new I18n("en").t("syncView.history.status.paused")).toBe("Paused");
    const styles = readFileSync("styles.css", "utf8");
    expect(styles).toMatch(
      /\.easy-sync-history-status\.is-paused\s*\{[^}]*color:\s*var\(--text-warning\)/s,
    );
  });

  it("separates remote deletion confirmations from real conflicts without changing the control count", () => {
    const files: FileProgress[] = [
      {
        path: "deleted-remotely.md",
        status: "conflict",
        actionType: SyncActionType.ConfirmLocalDelete,
      },
      {
        path: "edited-both-sides.md",
        status: "conflict",
        actionType: SyncActionType.Conflict,
      },
    ];

    expect(resolveSyncPendingAttentionCounts(2, files)).toEqual({
      conflicts: 1,
      remoteDeletes: 1,
    });
    expect(resolveSyncPendingAttentionCounts(1, files)).toEqual({
      conflicts: 0,
      remoteDeletes: 1,
    });
  });

  it("keeps the report-table split equal to the executor counts after the success-row cap", () => {
    // A2 regression nail: the history entry retains only 100 successful rows.
    // With 8 pending attention items (3 real conflicts + 5 cloud-delete
    // confirmations) the ConfirmLocalDelete rows can be dropped from `files`
    // while `conflicts` still says 8. Row inference then shows 8 / 0 — the old
    // table/JSON disagreement. The executor's direct split must win.
    const retainedSuccessRows: FileProgress[] = Array.from(
      { length: 100 },
      (_, index) => ({
        path: `uploaded-${index}.md`,
        status: "upload",
        actionType: SyncActionType.Upload,
      }),
    );

    expect(resolveSyncPendingAttentionCounts(8, retainedSuccessRows)).toEqual({
      conflicts: 8,
      remoteDeletes: 0,
    });
    expect(resolveSyncPendingAttentionCounts(
      8,
      retainedSuccessRows,
      5,
    )).toEqual({
      conflicts: 3,
      remoteDeletes: 5,
    });
  });

  it("uses action-accurate bilingual summaries for remote deletions and mixed pending items", () => {
    const zh = new I18n("zh-cn");
    const en = new I18n("en");
    const remoteDelete: FileProgress = {
      path: "deleted-remotely.md",
      status: "conflict",
      actionType: SyncActionType.ConfirmLocalDelete,
    };
    const conflict: FileProgress = {
      path: "edited-both-sides.md",
      status: "conflict",
      actionType: SyncActionType.Conflict,
    };

    expect(formatSyncResultMessage(
      result({
        conflicts: 1,
        remoteDeletePending: 1,
        message: zh.t("result.conflictsPending", { conflicts: 1 }),
      }),
      [remoteDelete],
      zh.t.bind(zh),
    )).toBe("本轮有 1 项云端删除待确认");
    expect(formatSyncResultMessage(
      result({
        conflicts: 1,
        remoteDeletePending: 1,
        message: en.t("result.conflictsPending", { conflicts: 1 }),
      }),
      [remoteDelete],
      en.t.bind(en),
    )).toBe("1 cloud deletion(s) need confirmation");

    expect(formatSyncResultMessage(
      result({
        conflicts: 2,
        remoteDeletePending: 1,
        message: zh.t("result.conflictsPending", { conflicts: 2 }),
      }),
      [remoteDelete, conflict],
      zh.t.bind(zh),
    )).toBe("本轮有 1 项冲突待处理，1 项云端删除待确认");
    expect(formatSyncResultMessage(
      result({
        conflicts: 2,
        remoteDeletePending: 1,
        message: en.t("result.conflictsPending", { conflicts: 2 }),
      }),
      [remoteDelete, conflict],
      en.t.bind(en),
    )).toBe("1 conflict(s) need attention; 1 cloud deletion(s) need confirmation");
  });

  it("prefers the executor's direct split and falls back only when it is absent", () => {
    const zh = new I18n("zh-cn");
    const remoteDelete: FileProgress = {
      path: "deleted-remotely.md",
      status: "conflict",
      actionType: SyncActionType.ConfirmLocalDelete,
    };
    const conflict: FileProgress = {
      path: "edited-both-sides.md",
      status: "conflict",
      actionType: SyncActionType.Conflict,
    };

    // Direct 0 wins even when a retained ConfirmLocalDelete row would infer 1.
    expect(formatSyncResultMessage(
      result({
        conflicts: 1,
        remoteDeletePending: 0,
        message: zh.t("result.conflictsPending", { conflicts: 1 }),
      }),
      [remoteDelete],
      zh.t.bind(zh),
    )).toBe("本轮有 1 项冲突待处理");
    // Direct split also works when no action row was retained at all.
    expect(formatSyncResultMessage(
      result({
        conflicts: 2,
        remoteDeletePending: 2,
        message: zh.t("result.conflictsPending", { conflicts: 2 }),
      }),
      [],
      zh.t.bind(zh),
    )).toBe("本轮有 2 项云端删除待确认");

    // Legacy entry without the field keeps the row inference verbatim.
    const legacy = result({
      conflicts: 2,
      message: zh.t("result.conflictsPending", { conflicts: 2 }),
    });
    delete (legacy as Partial<SyncResult>).remoteDeletePending;
    expect(formatSyncResultMessage(
      legacy,
      [remoteDelete, conflict],
      zh.t.bind(zh),
    )).toBe("本轮有 1 项冲突待处理，1 项云端删除待确认");
  });

  it("preserves real-conflict and non-default executor messages", () => {
    const zh = new I18n("zh-cn");
    const conflict: FileProgress = {
      path: "edited-both-sides.md",
      status: "conflict",
      actionType: SyncActionType.Conflict,
    };
    const nonDefault = result({
      conflicts: 1,
      message: zh.t("result.pausedForReview"),
    });

    expect(formatSyncResultMessage(
      result({
        conflicts: 1,
        message: zh.t("result.conflictsPending", { conflicts: 1 }),
      }),
      [conflict],
      zh.t.bind(zh),
    )).toBe("本轮有 1 项冲突待处理");
    expect(formatSyncResultMessage(
      nonDefault,
      [{
        path: "deleted-remotely.md",
        status: "conflict",
        actionType: SyncActionType.ConfirmLocalDelete,
      }],
      zh.t.bind(zh),
    )).toBe(zh.t("result.pausedForReview"));
  });

  it("shows a pre-plan ordinary remote read failure as a retry-pending run, not a partial flatten", () => {
    const disposition: NonNullable<SyncResult["disposition"]> = {
      kind: "retryable-observation",
      phase: "remotePrepare",
      code: "ordinary-remote-read-unavailable",
      retry: "next-sync",
      component: "ordinary-remote",
    };
    expect(resolveSyncHistoryStatus(result({
      success: false,
      errors: 1,
      message: "result.remoteReadUnavailable",
      runFacts: {
        termination: "normal",
        ordinaryPlanning: "not-entered",
        userFileChanges: "unknown",
      },
      disposition,
    }))).toBe("retry-pending");
    // A transient read failure that already produced file work is not a
    // retryable observation; it must remain a partial run.
    expect(resolveSyncHistoryStatus(result({
      success: false,
      downloaded: 1,
      errors: 1,
      runFacts: {
        termination: "normal",
        ordinaryPlanning: "not-entered",
        userFileChanges: "performed",
      },
      disposition: {
        kind: "retryable-observation",
        phase: "remotePrepare",
        code: "ordinary-remote-read-unavailable",
        retry: "next-sync",
        component: "ordinary-remote",
      },
    }))).toBe("partial");
  });
});

describe("sync history duration presentation", () => {
  const historyEntry = (
    overrides: Partial<SyncHistoryEntry> = {},
  ): SyncHistoryEntry => ({
    id: "run",
    mode: "auto",
    status: "partial",
    startedAt: 1_797_292_616_871,
    endedAt: 1_797_296_422_871,
    uploaded: 0,
    downloaded: 0,
    deleted: 0,
    conflicts: 0,
    skipped: 0,
    errors: 1,
    message: "",
    files: [],
    ...overrides,
  });

  it("only shows the executor-measured duration and does not infer it from old timestamps", () => {
    const measured = historyEntry({
      recovery: {
        state: "blocked",
        total: 3,
        settled: 0,
        remaining: 3,
        updatedAt: 1_797_296_422_871,
        blockReason: "facts-changed",
      },
      runFacts: {
        termination: "normal",
        ordinaryPlanning: "not-entered",
        userFileChanges: "none",
        timing: { startedAt: 1_797_296_417_401, durationMs: 5_470 },
      },
    });
    expect(resolveSyncHistoryDurationMs(measured)).toBe(5_470);
    expect(formatSyncHistoryDurationSeconds(measured)).toBe("5s");
    const legacy = historyEntry({
      startedAt: 1_000,
      endedAt: 7_000,
    });
    expect(resolveSyncHistoryDurationMs(legacy)).toBeNull();
    expect(formatSyncHistoryDurationSeconds(legacy)).toBe("—");
  });

  it("does not treat a legacy recovery event's lifetime as a sync duration", () => {
    const legacy = historyEntry({
      recovery: {
        state: "blocked",
        total: 3,
        settled: 0,
        remaining: 3,
        updatedAt: 1_797_296_422_871,
        blockReason: "facts-changed",
      },
    });
    expect(resolveSyncHistoryDurationMs(legacy)).toBeNull();
    expect(formatSyncHistoryDurationSeconds(legacy)).toBe("—");
  });

  it("records the executor span instead of a pre-run dispatch wait", () => {
    expect(resolveSyncHistoryRecordSpan(
      {
        timing: { startedAt: 1_797_296_422_871, durationMs: 5_470 },
      },
      1_797_292_616_871,
      1_797_296_422_871,
    )).toEqual({
      startedAt: 1_797_296_422_871,
      endedAt: 1_797_296_428_341,
    });
    expect(resolveSyncHistoryRecordSpan(
      undefined,
      1_797_292_616_871,
      1_797_296_422_871,
    )).toEqual({
      startedAt: 1_797_292_616_871,
      endedAt: 1_797_296_422_871,
    });
  });

  it("uses the completed time as the one history display time", () => {
    expect(resolveSyncHistoryDisplayTimeMs(historyEntry({
      startedAt: 1_000,
      endedAt: 7_000,
    }))).toBe(7_000);
    expect(resolveSyncHistoryDisplayTimeMs(historyEntry({
      startedAt: 1_000,
      endedAt: 0,
    }))).toBe(1_000);
  });
});

describe("residual visible deferral presentation truth", () => {
  it("recognises a residual-deferral partial without reviving the old conflict-pause rule", () => {
    expect(hasUnresolvedVisibleDeferrals({
      status: "partial",
      deferred: 2,
    })).toBe(true);
    // A conflicts-only partial is what the settled-decision path releases;
    // it must stay green once the pending decision has actually been resolved.
    expect(hasUnresolvedVisibleDeferrals({
      status: "partial",
      deferred: 0,
    })).toBe(false);
    expect(hasUnresolvedVisibleDeferrals({
      status: "success",
      deferred: 0,
    })).toBe(false);
    expect(hasUnresolvedVisibleDeferrals({
      status: "retry-pending",
      deferred: 2,
    })).toBe(false);
    expect(hasUnresolvedVisibleDeferrals(undefined)).toBe(false);
  });

  it("treats only transfer-remote-moving as auto-retried deferral bookkeeping", () => {
    expect(isDeferredBookkeepingPendingIssue({
      issueCode: "transfer-remote-moving",
      actionType: SyncActionType.Download,
    })).toBe(true);
    // Breaker rows share the issue code but are real back-off failures; they
    // must remain 需要处理 so a breaker-only round cannot fall through to green.
    expect(isDeferredBookkeepingPendingIssue({
      issueCode: "transfer-remote-moving",
      actionType: SyncActionType.RetryLater,
    })).toBe(false);
    expect(isDeferredBookkeepingPendingIssue({
      issueCode: "transfer-remote-moving",
      actionType: SyncActionType.Download,
      breakerDeferral: true,
    })).toBe(false);
    // Real retryable failures and user decisions keep their pending treatment.
    expect(isDeferredBookkeepingPendingIssue({
      issueCode: "transfer-network",
    })).toBe(false);
    expect(isDeferredBookkeepingPendingIssue({
      issueCode: "target-occupied",
    })).toBe(false);
    expect(isDeferredBookkeepingPendingIssue({})).toBe(false);
    expect(isDeferredBookkeepingPendingIssue(undefined)).toBe(false);
  });

  it("looks past a newer recovery-only entry for residual deferral truth", () => {
    const deferredPartial = {
      id: "run-partial",
      mode: "manual",
      status: "partial",
      startedAt: 1,
      endedAt: 2,
      uploaded: 0,
      downloaded: 0,
      deleted: 0,
      conflicts: 0,
      deferred: 2,
      skipped: 0,
      errors: 0,
      message: "本轮有 2 项未同步，稍后继续处理",
      files: [],
    } satisfies SyncHistoryEntry;
    const recovery = {
      id: "mutation-recovery-1",
      mode: "auto",
      status: "success",
      startedAt: 3,
      endedAt: 4,
      uploaded: 0,
      downloaded: 0,
      deleted: 0,
      conflicts: 0,
      deferred: 0,
      skipped: 0,
      errors: 0,
      message: "已自动恢复",
      files: [],
      recovery: {
        state: "recovered",
        total: 1,
        settled: 1,
        remaining: 0,
        updatedAt: 4,
      },
    } satisfies SyncHistoryEntry;
    const success = {
      ...deferredPartial,
      id: "run-success",
      status: "success",
      deferred: 0,
      startedAt: 5,
      endedAt: 6,
    } satisfies SyncHistoryEntry;

    expect(isRecoveryOnlySyncHistoryEntry(recovery)).toBe(true);
    expect(isRecoveryOnlySyncHistoryEntry(deferredPartial)).toBe(false);
    expect(isRecoveryOnlySyncHistoryEntry(undefined)).toBe(false);
    expect(latestVisibleSyncHistoryEntry([recovery, deferredPartial]))
      .toBe(deferredPartial);
    expect(latestVisibleSyncHistoryEntry([recovery])).toBeUndefined();
    expect(hasUnresolvedVisibleDeferralsInHistory([recovery, deferredPartial]))
      .toBe(true);
    // A newer ordinary success still clears the residual deferral state.
    expect(hasUnresolvedVisibleDeferralsInHistory([
      recovery,
      success,
      deferredPartial,
    ])).toBe(false);
  });
});
