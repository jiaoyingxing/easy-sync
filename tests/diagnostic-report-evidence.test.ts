import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import EasySyncPlugin from "../src/main";
import {
  buildConflictEvidence,
  computeChangedPluginDataKeys,
  findLatestAutomaticHandlingSummary,
  findLatestNetworkSummary,
  findLatestPhaseSummary,
  findLatestSharedProtocolProfileSummary,
  findLatestTransferSummary,
  fingerprintOpaqueValue,
  formatCloudClientEnvironmentSection,
  formatDiagnosticAutomaticSyncSummary,
  formatRecentPluginDataWrites,
  formatV2StorageAuthorityEvidence,
  REPORT_ANOMALY_LOG_LIMIT,
  projectSyncHistoryActionCounts,
  RecentPluginDataWriteLog,
  selectReportEvidenceEntries,
  summarizeCommunityPluginSync,
  summarizeMutationRecovery,
} from "../src/sync/diagnostic-report-evidence";
import type { DiagEntry } from "../src/sync/diagnostic-logger";
import { I18n } from "../src/i18n";
import { SyncActionType, type MutationLedgerEntryV1 } from "../src/sync/types";

describe("diagnostic report evidence", () => {
  it("formats the active V2 storage owner without exposing a database ID", async () => {
    expect(formatV2StorageAuthorityEvidence({
      kind: "json",
      stateCommitSeq: 3,
      lifecycleEpoch: 1,
    })).toBe("json（commit 3 / epoch 1）");

    const rawDatabaseId = "0123456789abcdef0123456789abcdef";
    const databaseFingerprint = await fingerprintOpaqueValue(rawDatabaseId);
    const rendered = formatV2StorageAuthorityEvidence({
      kind: "indexeddb",
      databaseFingerprint,
      stateCommitSeq: 4,
      lifecycleEpoch: 1,
    });
    expect(rendered).toBe(
      `indexeddb（database fingerprint ${databaseFingerprint} / commit 4 / epoch 1）`,
    );
    expect(rendered).not.toContain(rawDatabaseId);
  });

  it("describes the master switch by every enabled channel, not the interval alone", () => {
    // 总开关是三条通道的派生态：定时为零不代表自动同步已关闭。
    expect(formatDiagnosticAutomaticSyncSummary({
      intervalMinutes: 0,
      paused: false,
      changeDelaySeconds: 7,
      startupSyncEnabled: false,
      dirtyPending: false,
      activity: "空闲",
    })).toEqual([
      "**自动同步**: 运行中（修改后触发）",
      "**修改后触发同步**: 本机变化后等待 7 秒（当前无待处理变化）/ 当前状态：空闲",
    ]);

    expect(formatDiagnosticAutomaticSyncSummary({
      intervalMinutes: 0,
      paused: false,
      changeDelaySeconds: 0,
      startupSyncEnabled: true,
      dirtyPending: false,
      activity: "空闲",
    })).toEqual([
      "**自动同步**: 运行中（启动后立即同步）",
      "**修改后触发同步**: 已关闭",
    ]);

    expect(formatDiagnosticAutomaticSyncSummary({
      intervalMinutes: 3,
      paused: false,
      changeDelaySeconds: 7,
      startupSyncEnabled: true,
      dirtyPending: true,
      activity: "同步中",
    })).toEqual([
      "**自动同步**: 运行中（每 3 分钟；修改后触发；启动后立即同步）",
      "**修改后触发同步**: 本机变化后等待 7 秒（已有待处理变化）/ 当前状态：同步中",
    ]);

    expect(formatDiagnosticAutomaticSyncSummary({
      intervalMinutes: 3,
      paused: false,
      changeDelaySeconds: 0,
      startupSyncEnabled: false,
      dirtyPending: false,
      activity: "空闲",
    })).toEqual([
      "**自动同步**: 运行中（每 3 分钟）",
      "**修改后触发同步**: 已关闭",
    ]);

    expect(formatDiagnosticAutomaticSyncSummary({
      intervalMinutes: 0,
      paused: false,
      changeDelaySeconds: 0,
      startupSyncEnabled: false,
      dirtyPending: false,
      activity: "空闲",
    })).toEqual([
      "**自动同步**: 已关闭",
      "**修改后触发同步**: 未启用（自动同步已关闭）",
    ]);

    expect(formatDiagnosticAutomaticSyncSummary({
      intervalMinutes: 0,
      paused: true,
      changeDelaySeconds: 7,
      startupSyncEnabled: false,
      dirtyPending: false,
      activity: "空闲",
    })).toEqual([
      "**自动同步**: 已暂停",
      "**修改后触发同步**: 本机变化后等待 7 秒（当前无待处理变化）/ 当前状态：空闲",
    ]);
  });

  it("projects every file and folder action count for the diagnostic history table", () => {
    expect(projectSyncHistoryActionCounts({
      uploaded: 1,
      downloaded: 2,
      filesMoved: 3,
      foldersCreated: 4,
      foldersMoved: 5,
      foldersDeleted: 6,
      deleted: 7,
    })).toEqual({
      uploaded: 1,
      downloaded: 2,
      filesMoved: 3,
      foldersCreated: 4,
      foldersMoved: 5,
      foldersDeleted: 6,
      filesDeleted: 7,
    });
  });

  it("reports why a pending conflict can or cannot be proven equal without I/O", () => {
    const evidence = buildConflictEvidence({
      type: SyncActionType.Conflict,
      path: "note.md",
      local: { path: "note.md", hash: "aa".repeat(32), size: 4, mtime: 1, binary: false },
      remote: { path: "note.md", driveId: "id", eTag: "etag", cTag: "", size: 4, mtime: 2 },
    });
    expect(evidence).toMatchObject({
      equalityStatus: "unknown",
      equalityProof: "insufficientEvidence",
      localHash: "aaaaaaaaaaaa",
      localQuickXor: "—",
      remoteSha256: "—",
      remoteQuickXor: "—",
      hasDecisionToken: false,
    });
  });

  it("reports QuickXor mismatch evidence from the shared resolver", () => {
    const evidence = buildConflictEvidence({
      type: SyncActionType.Conflict,
      path: "note.md",
      local: {
        path: "note.md",
        hash: "aa".repeat(32),
        quickXorHash: "LocalQuickXor",
        size: 4,
        mtime: 1,
        binary: false,
      },
      remote: {
        path: "note.md",
        driveId: "id",
        eTag: "etag",
        cTag: "ctag",
        quickXorHash: "RemoteQuickXor",
        size: 4,
        mtime: 2,
      },
    });

    expect(evidence).toMatchObject({
      equalityStatus: "different",
      equalityProof: "quickXorMismatch",
      localQuickXor: "LocalQuickXo",
      remoteQuickXor: "RemoteQuickX",
    });
  });

  it("selects the latest structured sync phase summary", () => {
    const latest = findLatestPhaseSummary([
      { ts: 1, cat: "lifecycle", lvl: "log", msg: "sync run phase summary", data: { run: 1 } },
      { ts: 2, cat: "execute", lvl: "warn", msg: "other" },
      { ts: 3, cat: "lifecycle", lvl: "log", msg: "sync run phase summary", data: { run: 2 } },
    ]);
    expect(latest?.data).toEqual({ run: 2 });
  });

  it("selects the latest structured OneDrive network summary", () => {
    const latest = findLatestNetworkSummary([
      { ts: 1, cat: "onedrive", lvl: "log", msg: "sync network summary", data: { run: 1 } },
      { ts: 2, cat: "onedrive", lvl: "log", msg: "downloadFile finished" },
      { ts: 3, cat: "onedrive", lvl: "log", msg: "sync network summary", data: { run: 2 } },
    ]);
    expect(latest?.data).toEqual({ run: 2 });
  });

  it("selects the latest structured file transfer summary", () => {
    const latest = findLatestTransferSummary([
      { ts: 1, cat: "execute", lvl: "log", msg: "sync file transfer summary", data: { run: 1 } },
      { ts: 2, cat: "execute", lvl: "warn", msg: "other" },
      { ts: 3, cat: "execute", lvl: "log", msg: "sync file transfer summary", data: { run: 2 } },
    ]);
    expect(latest?.data).toEqual({ run: 2 });
  });

  it("selects the latest automatic handling summary", () => {
    const latest = findLatestAutomaticHandlingSummary([
      { ts: 1, cat: "execute", lvl: "log", msg: "sync automatic handling summary", data: { run: 1 } },
      { ts: 2, cat: "execute", lvl: "warn", msg: "other" },
      { ts: 3, cat: "execute", lvl: "log", msg: "sync automatic handling summary", data: { run: 2 } },
    ]);
    expect(latest?.data).toEqual({ run: 2 });
  });

  it("selects only bounded shared protocol profile diagnostics", () => {
    const rawSecrets = {
      recordId: "record-secret",
      recordETag: "etag-secret",
      fullHash: "f".repeat(64),
    };
    const latest = findLatestSharedProtocolProfileSummary([
      {
        ts: 1,
        cat: "state",
        lvl: "error",
        msg: "shared-sync-protocol-profile-inconsistent",
        data: {
          status: "inconsistent",
          reason: "generation-mismatch",
          v2Generation: "aaaaaaaaaaaa",
          v3Generation: "bbbbbbbbbbbb",
          predecessor: "match",
          ...rawSecrets,
        },
      },
    ]);

    expect(latest).toEqual({
      status: "inconsistent",
      reason: "generation-mismatch",
      v2Generation: "aaaaaaaaaaaa",
      v3Generation: "bbbbbbbbbbbb",
      predecessor: "match",
    });
    expect(JSON.stringify(latest)).not.toContain("secret");
    expect(JSON.stringify(latest)).not.toContain("f".repeat(64));
  });

  it("summarizes recovery records without exposing paths or remote identities", () => {
    const makeEntry = (
      action: MutationLedgerEntryV1["intent"]["action"],
      receipt: MutationLedgerEntryV1["receipt"],
    ): MutationLedgerEntryV1 => ({
      intent: {
        version: 1,
        operationId: `operation-${action}`,
        planRevision: 1,
        scope: {
          accountId: "account-secret",
          driveId: "drive-secret",
          vaultFolderId: "vault-secret",
          filesRootId: "files-secret",
        },
        action,
        path: "private/path.md",
        expectedLocal: { exists: false },
        expectedRemote: { exists: false },
        createdAt: 1,
      },
      receipt,
    });
    const summary = summarizeMutationRecovery([
      makeEntry("merge", null),
      makeEntry("deleteLocal", {
        version: 1,
        operationId: "operation-deleteLocal",
        completedAt: 2,
        checkpoint: {
          baseUpserts: [],
          baseRemovals: [],
          remoteUpserts: [],
          remoteDeletes: [],
          pendingConflictRemovals: [],
          pendingDeleteRemovals: [],
        },
      }),
    ]);

    expect(summary).toMatchObject({
      total: 2,
      intentOnly: 1,
      receiptPendingCommit: 1,
      byAction: { merge: 1, deleteLocal: 1 },
    });
    expect(JSON.stringify(summary)).not.toContain("private/path.md");
    expect(JSON.stringify(summary)).not.toContain("secret");
  });

  it("fingerprints opaque scope identifiers without exposing the raw value", async () => {
    const fingerprint = await fingerprintOpaqueValue("account-secret");
    expect(fingerprint).toMatch(/^[0-9a-f]{12}$/);
    expect(fingerprint).not.toContain("account-secret");
  });

  it("summarizes selective plugin scope without exposing plugin ids or data", async () => {
    const summary = await summarizeCommunityPluginSync({
      policy: {
        version: 1,
        files: {
          mode: "selected",
          pluginIds: ["calendar", "quickadd"],
          ignoredPluginIds: ["quickadd"],
        },
        data: {
          mode: "selected",
          pluginIds: ["calendar"],
          ignoredPluginIds: ["calendar"],
        },
      },
      inventory: [
        {
          id: "calendar",
          name: "Calendar",
          version: "1.0.0",
          local: true,
          remote: false,
          desktopOnly: false,
          manifestIssue: false,
        },
        {
          id: "quickadd",
          name: "QuickAdd",
          version: null,
          local: false,
          remote: true,
          desktopOnly: false,
          manifestIssue: false,
        },
      ],
      remoteInventoryTrusted: true,
    });

    expect(summary).toMatchObject({
      files: { mode: "selected", selected: 1, ignoredOnDevice: 1 },
      data: { mode: "selected", selected: 0, ignoredOnDevice: 1 },
      inventory: {
        total: 2,
        local: 1,
        remote: 1,
        localOnly: 1,
        remoteOnly: 1,
        manifestIssues: 0,
      },
      remoteInventoryTrusted: true,
    });
    expect(summary.policyFingerprint).toMatch(/^[0-9a-f]{12}$/);
    expect(JSON.stringify(summary)).not.toContain("calendar");
    expect(JSON.stringify(summary)).not.toContain("quickadd");
  });

  it("keeps the report wired to build, scope, state, conflict, and phase evidence", () => {
    const source = readFileSync("src/main.ts", "utf8");
    // 2026-12-11：纯排版的两节（云客户端环境、最近 20 轮摘要）落在证据模块，
    // 装配根只留「把哪些事实交给它」。标签断言因此按模块各自核对。
    const evidenceSource = readFileSync(
      "src/sync/diagnostic-report-evidence.ts",
      "utf8",
    );
    for (const label of [
      "**构筑物指纹**",
      "**V2 状态存储权威**",
      "**同步范围指纹**",
      "**状态规模**",
      "**增量游标**",
      "**未完成操作核对**",
      "判等证据:",
      "**自动处理配置**",
      "**社区插件精细化范围**",
      "**社区插件过渡或受阻项**",
      "## 自动处理与恢复摘要",
      "## V2／V3 协议组合核对",
    ]) {
      expect(source).toContain(label);
    }
    for (const label of [
      "## 云客户端同步环境",
      "## 最近 20 轮阶段耗时与请求摘要",
      "**最近 20 轮汇总**",
    ]) {
      expect(evidenceSource).toContain(label);
    }
    const overviewStart = source.indexOf('lines.push("## 当前同步概况")');
    const technicalStart = source.indexOf('lines.push("## 技术状态证据")');
    const historyStart = source.indexOf('lines.push("## 近期同步记录")');
    const reportStart = source.indexOf("async generateDiagnosticReport()");
    const stateLoad = source.indexOf("await this.ensureStateLoaded()", reportStart);
    const stateCapture = source.indexOf("const reportState = this.state", reportStart);
    expect(stateLoad).toBeGreaterThan(reportStart);
    expect(stateLoad).toBeLessThan(stateCapture);
    expect(overviewStart).toBeGreaterThan(-1);
    expect(technicalStart).toBeGreaterThan(overviewStart);
    expect(historyStart).toBeGreaterThan(technicalStart);
    expect(source.indexOf("**同步状态权威**")).toBeGreaterThan(technicalStart);
    expect(source.indexOf("**V2 状态存储权威**"))
      .toBeGreaterThan(technicalStart);
    expect(source.indexOf("**同步范围指纹**")).toBeGreaterThan(technicalStart);
    expect(source.indexOf("**云端快照**")).toBeGreaterThan(technicalStart);
    // P3 (2026-12-20): 最新一轮详情只投影同一轮自己的摘要段，不再回退到
    // `findLatest*Summary(entries)` 借用更早轮次（表格 missing、详情混轮）。
    expect(evidenceSource).toContain(
      "const latestPhaseSummary = latestRunSummary?.phase;",
    );
    expect(evidenceSource).toContain(
      "const latestNetworkSummary = latestRunSummary?.network;",
    );
    expect(evidenceSource).toContain(
      "const latestTransferSummary = latestRunSummary?.transfer;",
    );
    expect(evidenceSource).not.toContain("?? findLatestPhaseSummary(entries)");
    expect(evidenceSource).not.toContain("?? findLatestNetworkSummary(entries)");
    expect(evidenceSource).not.toContain("?? findLatestTransferSummary(entries)");
    expect(source).toContain("findLatestAutomaticHandlingSummary(diagEvidence)");
    expect(source).toContain("findLatestSharedProtocolProfileSummary(diagEvidence)");
    // A1 (2026-10-26): the round table and its missing reason come from the
    // pre-window bypass, and the latest JSON prefers that same newest round.
    expect(evidenceSource).toContain("formatDiagRunSummaryTable(runSummaries");
    expect(evidenceSource).toContain("describeMissingRunSummaries(");
    expect(evidenceSource).toContain("**文件传输与本机处理**");
    expect(source).toContain("summarizeMutationRecovery(");
    expect(source).toContain("automaticRecoverySchedulerState");
    expect(source).toContain("formatMutationRecoveryHistory(");
    expect(source).toContain("云端删除待确认");
    expect(source).toContain("resolveSyncPendingAttentionCounts(");
    expect(source).toContain("formatSyncHistoryDurationSeconds(h)");
    expect(source.match(/fmt\(resolveSyncHistoryDisplayTimeMs\(h\)\)/g)).toHaveLength(2);
    // A2 (2026-10-26): the history table must pass the executor's direct split
    // so capped success rows cannot change the displayed numbers.
    expect(source).toContain("h.remoteDeletePending,");
    expect(source).toContain("remoteDeletePending: result.remoteDeletePending,");
    expect(source).toContain("summarizeCommunityPluginSync(");
    expect(source).toContain(
      "fingerprintOpaqueValue(v2StorageAuthority?.databaseId ?? undefined)",
    );
    expect(source).toContain("formatV2StorageAuthorityEvidence(");
    expect(source).toContain("buildConflictEvidence(c");
    expect(source).toContain("合并不重叠的文本修改");
  });

  it("reports the sync mode and the effective delete-follow wording (片⑥ 收口)", () => {
    const source = readFileSync("src/main.ts", "utf8");
    // 模式行：单向/双向如实写明（此前报告完全没有模式事实）。
    expect(source).toContain("**同步模式**");
    expect(source).toContain(
      '**同步模式**: ${this.syncDirection === "one-way" ? "单向同步（本机不上传笔记与附件）" : "双向同步"}',
    );
    // 自动处理行：单向模式下删除跟随恒开，必须写"生效"口径而不是设置值，
    // 否则报告与真实行为不符（此前读设置值会写成"关闭"）。路径身份云端的
    // 单向保留确认行（2026-11-28.03），行文改用「需确认」。
    expect(source).toMatch(
      /const oneWayDeleteFollowLabel = this\.syncDirection === "one-way"[\s\S]*?需确认（单向同步，路径识别）[\s\S]*?强制跟随（单向同步）[\s\S]*?将云端删除同步到本机 \$\{oneWayDeleteFollowLabel\}/u,
    );
  });
});

describe("diagnostic report failure notice", () => {
  it("reports one simple save-failed notice instead of letting the failure escape", async () => {
    const plugin = new EasySyncPlugin();
    const show = vi.spyOn(plugin.noticeCenter, "show");
    const logError = vi.spyOn(plugin.diag, "error");
    vi.spyOn(plugin as never, "buildDiagnosticReportFile")
      .mockRejectedValue(new Error("vault write failed"));

    // The command handler fires this without awaiting, so a rejection would be
    // an unhandled one and the user would see nothing at all.
    await expect(plugin.generateDiagnosticReport()).resolves.toBeUndefined();
    expect(show).toHaveBeenCalledWith(expect.objectContaining({
      key: "diagnostic-report-save-failed",
      message: "Could not save the diagnostic report.",
    }));
    expect(logError).toHaveBeenCalled();
  });
});

describe("diagnostic report reset capture and reader note", () => {
  it("pins the reset dialog report copy verbatim in both locales", () => {
    const zh = new I18n("zh-cn");
    const en = new I18n("en");
    expect(zh.t("settings.reset.desc")).toBe(
      "清除本设备记录的同步状态，你的文件和设置都不受影响，下次同步会重新核对。",
    );
    expect(zh.t("settings.reset.confirmMessage")).toBe(
      "将清除本设备记录的同步状态，并在下次同步时重新建立。重置会自动生成一份诊断报告保存在仓库根目录，之后如需反馈问题，可把报告发送给作者。",
    );
    expect(zh.t("settings.reset.forceMessage")).toBe(
      "有未完成的操作无法安全核对。强制重置将清除本设备的同步状态，并终止对这些操作的追踪。",
    );
    expect(zh.t("settings.reset.done")).toBe(
      "本设备的同步状态已重置，诊断日志已保留",
    );
    expect(zh.t("settings.reset.forceWarning")).toBe(
      "云端与本机文件不受影响；之后需重新加入同步，未结算的删除或移动结果可能未在另一端落盘。重置会自动生成一份诊断报告，供之后反馈问题使用。",
    );
    // The auto-generated report replaces the old "export first" advice.
    expect(zh.t("settings.reset.forceWarning")).not.toContain("建议先导出诊断报告");
    expect(en.t("settings.reset.confirmMessage")).toBe(
      "This clears the sync state recorded on this device and rebuilds it on the next sync. A diagnostic report is saved to the vault root automatically; send it to the author if you need to report a problem later.",
    );
    expect(en.t("settings.reset.done")).toBe(
      "This device’s sync state was reset; diagnostic logs were kept",
    );
    expect(zh.t("settings.reset.failed")).toBe(
      "重置未完成。本机和云端文件未被重置操作删除；请完全退出并重新打开 Obsidian 后再次重置，仍失败时生成诊断报告。",
    );
    expect(en.t("settings.reset.failed")).toBe(
      "Reset did not finish. The reset did not delete local or cloud files. Fully quit and reopen Obsidian, then reset again; generate a diagnostic report if it still fails.",
    );
    expect(en.t("settings.reset.forceWarning")).toBe(
      "Cloud and local files are not affected. You will need to rejoin sync afterward; unsettled deletions or moves may not have landed on the other side. A diagnostic report is generated automatically for later feedback.",
    );
    expect(en.t("settings.reset.forceWarning")).not.toContain(
      "Exporting a diagnostic report first is recommended",
    );
  });

  it("adds a two-line reader note under the report metadata block", () => {
    const source = readFileSync("src/main.ts", "utf8");
    const zh = new I18n("zh-cn");
    const platform = source.indexOf('lines.push(`**平台**: ${platformLabel}`)');
    const feedback = source.indexOf('reportI18n.t("diagnosticReport.feedbackNote")');
    const redaction = source.indexOf('reportI18n.t("diagnosticReport.redactionNote")');
    const overview = source.indexOf('lines.push("## 当前同步概况")');
    expect(platform).toBeGreaterThan(-1);
    expect(feedback).toBeGreaterThan(platform);
    expect(redaction).toBeGreaterThan(feedback);
    expect(overview).toBeGreaterThan(redaction);
    // The email must stay bare: parentheses make Markdown render the
    // preceding text together with the address as one link.
    expect(zh.t("diagnosticReport.feedbackNote")).toBe(
      "EasySync 不设服务器：如需反馈问题，请把本报告发送给作者 yingxingjiao@qq.com",
    );
    expect(zh.t("diagnosticReport.feedbackNote")).not.toContain("（yingxingjiao");
    expect(zh.t("diagnosticReport.redactionNote")).toContain("报告已脱敏");
    const enFeedback = new I18n("en").t("diagnosticReport.feedbackNote");
    expect(enFeedback).toBe(
      "EasySync has no server: to report a problem, send this file to the author at yingxingjiao@qq.com",
    );
    expect(enFeedback).not.toContain("(yingxingjiao");
  });

  it("captures the pre-reset report once the reset is definitely starting", () => {
    const source = readFileSync("src/main.ts", "utf8");
    const resetStart = source.indexOf("async resetSyncState()");
    const lock = source.indexOf('acquireOpLock("reset")', resetStart);
    // The reset-flow capture pins resetSnapshot=true: that file stays the raw
    // pre-reset evidence (no prior-reset history embedded inside itself).
    const capture = source.indexOf(
      "await this.generateDiagnosticReport(true)",
      resetStart,
    );
    const settle = source.indexOf("hasResetBlockingRecovery()", resetStart);
    expect(resetStart).toBeGreaterThan(-1);
    expect(lock).toBeGreaterThan(-1);
    expect(settle).toBeGreaterThan(-1);
    // After the lock is held (no report for a reset that never starts) and
    // before any reset variant branches (captures the pre-reset state).
    expect(capture).toBeGreaterThan(lock);
    expect(capture).toBeLessThan(settle);
  });
});

// Issue #18 round (P3-b4): the report must show which plugin data keys were
// recently written (names + time only, never values) so a mid-activation
// digest drift can be attributed on the device itself.
describe("recent plugin data write evidence", () => {
  it("reports exactly the keys whose values changed, in stable order", () => {
    const before = {
      "sync-interval": 3,
      nested: { a: 1, b: 2 },
      removed: "gone",
      untouched: "same",
    };
    const after = {
      "sync-interval": 5,
      nested: { a: 1, b: 3 },
      untouched: "same",
      added: true,
    };
    expect(computeChangedPluginDataKeys(before, after)).toEqual([
      "added",
      "nested",
      "removed",
      "sync-interval",
    ]);
  });

  it("treats a clone with identical content as unchanged", () => {
    const before = { key: { deep: [1, 2, 3] } };
    const after = JSON.parse(JSON.stringify(before)) as typeof before;
    expect(computeChangedPluginDataKeys(before, after)).toEqual([]);
  });

  it("bounds the write log and lists newest entries in write order", () => {
    const log = new RecentPluginDataWriteLog(2);
    log.record(1_000, ["a"]);
    log.record(2_000, ["b"]);
    log.record(3_000, ["c", "d"]);
    expect(log.list()).toEqual([
      { at: 2_000, keys: ["b"] },
      { at: 3_000, keys: ["c", "d"] },
    ]);
  });

  it("formats entries as readable bullet lines without values", () => {
    const log = new RecentPluginDataWriteLog();
    log.record(
      new Date(2026, 8, 15, 12, 20, 18).getTime(),
      ["update-last-check-at", "update-last-known-latest"],
    );
    const lines = formatRecentPluginDataWrites(log.list());
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("09/15 12:20:18");
    expect(lines[0]).toContain("update-last-check-at, update-last-known-latest");
    expect(lines[0]).not.toContain("1700000000");
  });

  it("aggregates repeated key sets instead of replaying every write", () => {
    // 2026-12-11：现场报告里同一个键（plan-review-revision）连写 12 次，把
    // 20 行写日志变成噪声。读者要的是「哪组键在被反复改写」，所以同键组
    // 合成一行（次数＋首末次），并按次数降序。
    const log = new RecentPluginDataWriteLog();
    const at = new Date(2026, 8, 15, 12, 20, 0).getTime();
    log.record(at, ["plan-review-revision"]);
    log.record(at + 1_000, ["plan-review-revision"]);
    log.record(at + 2_000, ["plan-review-revision"]);
    log.record(at + 3_000, ["history"]);
    const lines = formatRecentPluginDataWrites(log.list());
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(
      "- plan-review-revision — 3 次（09/15 12:20:00 ~ 09/15 12:20:02）",
    );
    expect(lines[1]).toBe("- history — 09/15 12:20:03");
  });
});

describe("diagnostic report host version", () => {
  it("records the host Obsidian version next to the plugin version", () => {
    // 旧宿主设置页白屏、登录不持久等问题要靠宿主 App 版本一轮定因；报告头
    // 只有插件版本时，排查者还得回头问用户「关于」页。运行时 apiVersion 与
    // 插件版本并列，且必须在仓库名之前。
    const source = readFileSync("src/main.ts", "utf8");
    const pluginVersion = source.indexOf(
      'lines.push(`**插件版本**: ${this.manifest.version}`)',
    );
    const hostVersion = source.indexOf(
      'lines.push(`**Obsidian 版本**: ${apiVersion}`)',
    );
    const vaultName = source.indexOf('lines.push(`**仓库名**');
    expect(pluginVersion).toBeGreaterThan(-1);
    expect(hostVersion).toBeGreaterThan(pluginVersion);
    expect(vaultName).toBeGreaterThan(hostVersion);
  });
});

describe("diagnostic report sync-conflict environment", () => {
  const base = {
    windowEntryCount: 0,
    journalIntegrityCount: 0,
    lockErrorCount: 0,
  };
  const noPath = {
    assessable: true,
    detected: false,
    service: null,
    signature: null,
  };

  it("names enabled sync plugins separately from path-based clients", () => {
    const lines = formatCloudClientEnvironmentSection({
      ...base,
      environment: {
        assessable: true,
        detected: true,
        service: "onedrive",
        signature: "onedrive",
      },
      syncPlugins: {
        communityAssessable: true,
        builtInSyncAssessable: true,
        plugins: [
          { id: "nutstore-sync", name: "Nutstore Sync" },
          { id: "remotely-save", name: "Remotely Save" },
        ],
      },
    });

    expect(lines).toContain(
      "**已启用同步插件**: Nutstore Sync、Remotely Save（可能与 EasySync 同时改动本仓库）",
    );
    expect(lines).toContain(
      "**仓库位置**: 位于 OneDrive 客户端同步范围内（命中签名：onedrive）",
    );
  });

  it("reports no known sync plugins only when both sources are assessable", () => {
    const lines = formatCloudClientEnvironmentSection({
      ...base,
      environment: noPath,
      syncPlugins: {
        communityAssessable: true,
        builtInSyncAssessable: true,
        plugins: [],
      },
    });
    expect(lines).toContain("**已启用同步插件**: 未检测到已知的同步插件");
  });

  it("does not turn unreadable plugin sources into a healthy finding", () => {
    const lines = formatCloudClientEnvironmentSection({
      ...base,
      environment: noPath,
      syncPlugins: {
        communityAssessable: false,
        builtInSyncAssessable: false,
        plugins: [],
      },
    });
    expect(lines).toContain(
      "**已启用同步插件**: 无法判定（社区插件启用状态、内置 Obsidian Sync 状态不可读）",
    );
  });

  it("selects report evidence from the full window with the display caps applied", () => {
    const entries: DiagEntry[] = [
      { ts: 1, cat: "state", lvl: "warn", msg: "older warning" },
    ];
    for (let index = 0; index < 500; index++) {
      entries.push({ ts: 2 + index, cat: "scan", lvl: "log", msg: `scan-${index}` });
    }
    for (let index = 0; index < 60; index++) {
      entries.push({
        ts: 1000 + index,
        cat: "execute",
        lvl: "log",
        msg: `LAN hit ${index}`,
      });
    }
    for (let index = 0; index < REPORT_ANOMALY_LOG_LIMIT + 50; index++) {
      entries.push({
        ts: 2000 + index,
        cat: "onedrive",
        lvl: "log",
        msg: `downloadFile ${index}`,
      });
    }
    entries.push(
      { ts: 3000, cat: "execute", lvl: "log", msg: "sync automatic handling summary", data: { round: 1 } },
      { ts: 3001, cat: "execute", lvl: "log", msg: "sync automatic handling summary", data: { round: 2 } },
    );

    const selected = selectReportEvidenceEntries(entries);
    const messages = selected.map((entry) => entry.msg);
    expect(messages).toContain("older warning");
    expect(messages.filter((message) => message.startsWith("LAN hit "))).toHaveLength(40);
    expect(messages.filter((message) => message.startsWith("downloadFile ")))
      .toHaveLength(REPORT_ANOMALY_LOG_LIMIT);
    expect(messages.filter((message) => message === "sync automatic handling summary"))
      .toHaveLength(1);
    expect(selected.find((entry) => entry.msg === "sync automatic handling summary")?.data)
      .toMatchObject({ round: 2 });
    expect(messages.some((message) => message.startsWith("scan-"))).toBe(false);
    const positions = selected.map((entry) => entries.indexOf(entry));
    expect(positions).toEqual([...positions].sort((left, right) => left - right));
  });
});
