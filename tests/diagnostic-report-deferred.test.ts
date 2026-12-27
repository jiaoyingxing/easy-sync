/**
 * Deferred visibility in the diagnostic report (2026-12-25).
 *
 * The report used to show only `status === "error"` rows from history, so a
 * deferred download race looked like a failure while the remaining deferred
 * work was invisible. These tests pin the separate deferred section, the
 * count/message gap for rowless waits, and the skip-only heading.
 */
import { describe, expect, it } from "vitest";
import EasySyncPlugin from "../src/main";
import { I18n } from "../src/i18n";
import { formatDiagnosticDeferredSection } from "../src/sync/diagnostic-report-evidence";
import { resolveSyncActionPresentation } from "../src/sync/sync-action-presentation";
import type { SyncHistoryEntry } from "../src/sync/state-manager";
import { SyncActionType } from "../src/sync/types";

const T0 = new Date(2026, 11, 25, 17, 58, 0).getTime();

function makeContext(
  history: SyncHistoryEntry[],
  pendingIssues: Array<Record<string, unknown>> = [],
) {
  const lines: string[] = [];
  const i18n = new I18n("zh-cn");
  const ctx = {
    lines,
    reportI18n: i18n,
    history,
    pendingIssues,
    pendingConflicts: [],
    pendingRemoteDeletes: [],
    reportState: null,
    fmt: () => "12/25 17:58",
    fmtShort: (ts: number) => {
      const d = new Date(ts);
      const pad = (value: number) => String(value).padStart(2, "0");
      return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    },
    formatActionLabel: (type?: SyncActionType) =>
      type ? i18n.t(resolveSyncActionPresentation(type).labelKey) : "—",
    formatSize: (bytes?: number) => bytes === undefined ? "—" : `${bytes} B`,
  };
  return { lines, ctx, text: () => lines.join("\n") };
}

function entry(
  overrides: Partial<SyncHistoryEntry>,
): SyncHistoryEntry {
  return {
    id: "run",
    mode: "manual",
    status: "partial",
    startedAt: T0,
    endedAt: T0 + 8_000,
    uploaded: 0,
    downloaded: 1,
    deleted: 0,
    conflicts: 0,
    remoteDeletePending: 0,
    deferred: 0,
    skipped: 0,
    errors: 0,
    message: "",
    files: [],
    ...overrides,
  };
}

function deferredSection(
  history: SyncHistoryEntry[],
): string {
  const { ctx, text } = makeContext(history);
  ctx.lines.push(...formatDiagnosticDeferredSection(ctx));
  return text();
}

describe("diagnostic report deferred visibility", () => {
  it("lists deferred rows separately from real failures", () => {
    const plugin = new EasySyncPlugin();
    const history = [entry({
      deferred: 5,
      errors: 1,
      skipped: 1,
      message: "本轮有 5 项未同步，稍后继续处理",
      files: [
        {
          path: "00-必读规则/进展日志.md",
          status: "skip",
          actionType: SyncActionType.Download,
          reason: "下载期间云端文件已更新，将重新核对",
          fileSize: 53_400,
          deferred: true,
        },
        {
          path: "04-工作流/改名文件夹",
          status: "skip",
          actionType: SyncActionType.FolderDeferred,
          reason: "云端文件夹已变化，将重新核对",
          deferred: true,
        },
        {
          path: "02-业务背景/本机变化一.md",
          status: "skip",
          actionType: SyncActionType.RetryLater,
          reason: "本机文件在同步前已变化",
          deferred: true,
        },
        {
          path: "02-业务背景/本机变化二.md",
          status: "skip",
          actionType: SyncActionType.RetryLater,
          reason: "本机文件在同步前已变化",
          deferred: true,
        },
        {
          // Legacy entry written before the explicit marker existed.
          path: "旧记录/延后文件夹",
          status: "skip",
          actionType: SyncActionType.FolderDeferred,
          reason: "等待更安全的同步路径",
        },
        {
          path: "真正失败.md",
          status: "error",
          actionType: SyncActionType.Upload,
          reason: "服务器拒绝了上传",
          fileSize: 12,
          failedAt: T0 + 1_000,
        },
      ],
    })];
    const { ctx, text } = makeContext(history);
    const render = plugin as unknown as {
      renderDiagnosticFailedFileDetailsSection(value: unknown): void;
    };

    ctx.lines.push(...formatDiagnosticDeferredSection(ctx));
    const deferredText = text();
    expect(deferredText).toContain("### 延后／待继续项（5）");
    expect(deferredText).toContain("00-必读规则/进展日志.md");
    expect(deferredText).toContain("下载期间云端文件已更新，将重新核对");
    expect(deferredText).toContain("04-工作流/改名文件夹");
    expect(deferredText).toContain("02-业务背景/本机变化一.md");
    expect(deferredText).toContain("02-业务背景/本机变化二.md");
    expect(deferredText).toContain("旧记录/延后文件夹");
    expect(deferredText).not.toContain("真正失败.md");
    expect(deferredText).not.toContain("另有");

    const failedLines: string[] = [];
    render.renderDiagnosticFailedFileDetailsSection({
      ...ctx,
      lines: failedLines,
    });
    const failedText = failedLines.join("\n");
    expect(failedText).toContain("真正失败.md");
    expect(failedText).toContain("服务器拒绝了上传");
    // A version-race row is deferred, not a failure detail even though the
    // legacy shape rendered it with status "error".
    expect(failedText).not.toContain("进展日志.md");
  });

  it("keeps the authoritative deferred count and round message when no path rows exist", () => {
    const text = deferredSection([entry({
      deferred: 4,
      errors: 0,
      message: "云端状态在收集期间发生变化，稍后继续处理",
      files: [],
    })]);

    expect(text).toContain("### 延后／待继续项（4）");
    expect(text).toContain("另有 4 项延后未记录逐项路径。");
    expect(text).toContain("本轮摘要：云端状态在收集期间发生变化，稍后继续处理");
    expect(text).not.toContain("### 失败文件明细");
    // No fabricated file path row is printed.
    expect(text).not.toContain("- `");
  });

  it("recovers a legacy error-shaped download race row as deferred, not as an unlisted path", () => {
    const text = deferredSection([entry({
      deferred: 1,
      errors: 0,
      files: [{
        path: "00-必读规则/进展日志.md",
        status: "error",
        actionType: SyncActionType.Download,
        reason: "下载期间云端文件已更新，将重新核对",
        fileSize: 53_400,
      }],
    })]);
    expect(text).toContain("### 延后／待继续项（1）");
    expect(text).toContain("00-必读规则/进展日志.md");
    expect(text).not.toContain("未记录逐项路径");
  });

  it("does not let a newer recovery-only history entry hide the latest visible sync's deferrals", () => {
    const visible = entry({
      id: "run-visible",
      deferred: 1,
      files: [{
        path: "hot.md",
        status: "skip",
        actionType: SyncActionType.Download,
        deferred: true,
        reason: "稍后继续",
      }],
    });
    const recovery = entry({
      id: "mutation-recovery-1",
      status: "success",
      deferred: 0,
      errors: 0,
      files: [],
    });
    const text = deferredSection([recovery, visible]);
    expect(text).toContain("### 延后／待继续项（1）");
    expect(text).toContain("hot.md");
  });

  it("keeps a legacy deferred race row out of the failed-file details section", () => {
    const plugin = new EasySyncPlugin();
    const history = [entry({
      deferred: 1,
      errors: 0,
      files: [{
        path: "旧记录/进展日志.md",
        status: "error",
        actionType: SyncActionType.Download,
        reason: "下载期间云端文件已更新，将重新核对",
      }],
    })];
    const { ctx, text } = makeContext(history);
    const render = plugin as unknown as {
      renderDiagnosticFailedFileDetailsSection(value: unknown): void;
    };
    ctx.lines.push(...formatDiagnosticDeferredSection(ctx));
    render.renderDiagnosticFailedFileDetailsSection(ctx);
    const output = text();
    expect(output).toContain("### 延后／待继续项（1）");
    expect(output).toContain("旧记录/进展日志.md");
    expect(output).not.toContain("### 失败文件明细");
  });

  it("does not show a download-race deferral bookkeeping row as a pending problem", async () => {
    const plugin = new EasySyncPlugin();
    const deferredIssue = {
      path: "hot.md",
      actionType: SyncActionType.Download,
      issueCode: "transfer-remote-moving",
      reason: "下载期间云端文件已更新，将重新核对",
      updatedAt: T0,
      consecutiveFailures: 1,
    };
    const first = makeContext([], [deferredIssue]);
    await (plugin as unknown as {
      renderDiagnosticPendingIssuesSection(value: unknown): Promise<void>;
    }).renderDiagnosticPendingIssuesSection(first.ctx);
    expect(first.text()).toContain("无待处理项");
    expect(first.text()).not.toContain("### 待处理项（1）");

    const breaker = {
      ...deferredIssue,
      actionType: SyncActionType.RetryLater,
      breakerDeferral: true,
    };
    const second = makeContext([], [breaker]);
    await (plugin as unknown as {
      renderDiagnosticPendingIssuesSection(value: unknown): Promise<void>;
    }).renderDiagnosticPendingIssuesSection(second.ctx);
    expect(second.text()).toContain("### 待处理项（1）");
    expect(second.text()).toContain("hot.md");
  });

  it("caps listed paths and states how many were omitted", () => {
    const rows = Array.from({ length: 250 }, (_, index) => ({
      path: `延迟/${String(index).padStart(3, "0")}.md`,
      status: "skip" as const,
      actionType: SyncActionType.RetryLater,
      reason: "稍后重试",
      deferred: true,
    }));
    const text = deferredSection([entry({
      deferred: 250,
      files: rows,
    })]);

    expect(text).toContain("### 延后／待继续项（250）");
    expect(text).toContain("另有 50 项延后未在报告中列出。");
    expect(text.match(/^- `延迟\//gm)).toHaveLength(200);
    expect(text).not.toContain("另有 0 项");
  });

  it("names config skips as skipped, never as unsynced deferred work", async () => {
    const plugin = new EasySyncPlugin();
    const { ctx, text } = makeContext([], [{
      path: "大文件.bin",
      actionType: SyncActionType.SkipLargeFile,
      reason: "超过大小限制",
      updatedAt: T0,
      fileSize: 12_000,
    }]);
    ctx.reportState = {
      getBaseEntry: () => undefined,
    } as never;
    const render = plugin as unknown as {
      renderDiagnosticPendingIssuesSection(value: unknown): Promise<void>;
    };
    await render.renderDiagnosticPendingIssuesSection(ctx);
    const output = text();
    expect(output).toContain("### 跳过项（1）");
    expect(output).toContain("大文件.bin");
    expect(output).not.toContain("未同步项");
  });
});
