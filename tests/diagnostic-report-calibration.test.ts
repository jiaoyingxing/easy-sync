/**
 * 诊断报告校准（2026-12-11 专轮）。
 *
 * 三条被钉住的口径：
 *  - 顶部身份事实自足：生成时间带年份、云端 provider 单独成行；OneDrive 保留
 *    登录三行，WebDAV 改为自己的 endpoint／rootPath，不混读成「未登录」；
 *  - 空态不伪造证据：诊断日志关闭时「账本完整性／文件锁」降级为「无法判定」，
 *    空账本／空待处理／无日志轮次各压成一行，不打印零值 JSON 与「暂无」流水；
 *  - 节序＝排查顺序：问题 → 身份 → 环境与恢复 → 记录 → 性能 → 日志。
 */
import { describe, expect, it, vi } from "vitest";
import EasySyncPlugin from "../src/main";
import { functionBody, readSourceFile } from "./helpers/source-scope";

function makeReportPlugin(): {
  plugin: EasySyncPlugin;
  written: () => string;
} {
  const plugin = new EasySyncPlugin();
  plugin.app.vault.getName = () => "校准测试库";
  plugin.manifest.version = "1.8.0";
  const write = vi.fn().mockResolvedValue(undefined);
  plugin.app.vault.adapter.write = write;
  plugin.app.vault.adapter.readBinary = vi
    .fn()
    .mockRejectedValue(new Error("main.js not readable in test"));
  plugin.app.vault.adapter.stat = vi.fn().mockResolvedValue(null);
  plugin.diag = {
    snapshot: vi.fn().mockResolvedValue({
      entries: [],
      runSummaries: [],
      reportEntries: [],
      windowEntryCount: 0,
    }),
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

describe("diagnostic report header facts", () => {
  it("dates the report with its year and names the cloud provider", async () => {
    const { plugin, written } = makeReportPlugin();
    await plugin.generateDiagnosticReport();
    const text = written();
    expect(text).toMatch(/\*\*生成时间\*\*: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
    expect(text).toContain("**云端**: OneDrive");
    // The provider line precedes the OneDrive-only account facts.
    expect(text.indexOf("**云端**:")).toBeLessThan(
      text.indexOf("**登录账号**:"),
    );
    expect(text).toContain("**登录账号**: 未登录");
    expect(text).toContain("**账号类型**: 未登录");
    expect(text).toContain("**登录授权范围**: 未登录");
  });

  it("shows WebDAV endpoint/rootPath and omits OneDrive login rows", async () => {
    const { plugin, written } = makeReportPlugin();
    (plugin as unknown as { cloudSettings: unknown }).cloudSettings = {
      provider: "webdav",
      webdav: {
        coordinates: {
          url: "https://dav.example.com/dav",
          username: "report-secret-user",
          rootPrefix: "notes",
        },
        credentialRevision: 0,
        lastTest: null,
      },
    };
    await plugin.generateDiagnosticReport();
    const text = written();
    expect(text).toContain("**云端**: WebDAV");
    expect(text).toContain("**服务地址（endpoint）**: https://dav.example.com");
    expect(text).toContain("**根路径（rootPath）**: /dav/notes");
    expect(text).not.toContain("**登录账号**:");
    expect(text).not.toContain("**账号类型**:");
    expect(text).not.toContain("**登录授权范围**:");
    expect(text).not.toContain("report-secret-user");
  });

  it("keeps invalid WebDAV coordinates as a readable placeholder without leaking input", async () => {
    const { plugin, written } = makeReportPlugin();
    (plugin as unknown as { cloudSettings: unknown }).cloudSettings = {
      provider: "webdav",
      webdav: {
        coordinates: {
          url: "https://SecretUser:SuperSecretPass@invalid host",
          username: "SecretUser",
          rootPrefix: "notes",
        },
        credentialRevision: 0,
        lastTest: null,
      },
    };
    await plugin.generateDiagnosticReport();
    const text = written();
    expect(text).toContain("**云端**: WebDAV");
    expect(text).toContain("**服务地址（endpoint）**: 不可用");
    expect(text).toContain("**根路径（rootPath）**: 不可用");
    expect(text).not.toContain("SecretUser");
    expect(text).not.toContain("SuperSecretPass");
  });
});

describe("diagnostic report empty states", () => {
  it("downgrades log-window counts to 'unknown' when the window is empty", async () => {
    const { plugin, written } = makeReportPlugin();
    await plugin.generateDiagnosticReport();
    const text = written();
    expect(text).toContain(
      "**账本完整性异常**: 无法判定（日志窗口为空：还没有产生日志）",
    );
    expect(text).toContain(
      "**本机文件锁错误**: 无法判定（日志窗口为空：还没有产生日志）",
    );
    // Never claim "no anomalies" from an empty window.
    expect(text).not.toContain("**账本完整性异常（近期可读日志窗口内）**");
    expect(text).not.toContain("诊断日志未开启");
  });

  it("keeps counting from readable-window evidence even when the tail has no warnings", async () => {
    // 报告证据从完整可读窗口旁路取数；500 尾窗为空不影响异常计数。
    const { plugin, written } = makeReportPlugin();
    plugin.diag = {
      snapshot: vi.fn().mockResolvedValue({
        entries: [],
        runSummaries: [],
        reportEntries: [
          { ts: 1, cat: "state", lvl: "warn", msg: "journal already contains different bytes" },
          { ts: 2, cat: "state", lvl: "error", msg: "EPERM: operation not permitted" },
        ],
        windowEntryCount: 2,
      }),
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
    await plugin.generateDiagnosticReport();
    const text = written();
    expect(text).toContain(
      "**账本完整性异常（近期可读日志窗口内）**: 1 条（可能由云客户端改动状态文件引起）",
    );
    expect(text).toContain("**本机文件锁错误（近期可读日志窗口内）**: 1 条");
    expect(text).not.toContain("**日志窗口**:");
    expect(text).not.toContain("诊断日志未开启");
  });

  it("says the window is still empty when nothing was logged", () => {
    const { plugin } = makeReportPlugin();
    const lines: string[] = [];
    (plugin as unknown as {
      renderDiagnosticEnvironmentSection: (value: unknown) => void;
    }).renderDiagnosticEnvironmentSection({
      lines,
      diagAll: [],
      diagEvidence: [],
      diagWindowEntryCount: 0,
    });
    const text = lines.join("\n");
    expect(text).toContain("无法判定（日志窗口为空：还没有产生日志）");
    expect(text).not.toContain("**账本完整性异常（近期可读日志窗口内）**");
  });

  it("collapses an empty recovery ledger into one line instead of zero-value JSON", async () => {
    const { plugin, written } = makeReportPlugin();
    await plugin.generateDiagnosticReport();
    const text = written();
    expect(text).toContain(
      "**当前恢复账本**: 空（没有未完成操作，也没有隔离或载入受阻记录）",
    );
    expect(text).not.toContain('"intentOnly": 0');
  });

  it("keeps the full ledger JSON once a record exists", () => {
    const { plugin } = makeReportPlugin();
    const lines: string[] = [];
    const ctx = {
      lines,
      diagAll: [],
      diagEvidence: [],
      diagWindowEntryCount: 0,
      fmt: () => "12/11 10:00",
      runSummaries: [],
      reportState: {
        mutationLedger: [
          {
            operationId: "1-1-deleteLocal",
            intent: { action: "deleteLocal", path: "a.md" },
            receipt: null,
          },
        ],
        mutationRecoveryQuarantine: [],
        hasMutationRecoveryQuarantineCorruption: false,
        hasV2StateLoadRecoveryBlock: false,
        manualMutationResolutionAudit: [],
      },
      mutationRecoveryDisplay: null,
      mutationRecoveryScheduler: {
        automaticObservations: 0,
        state: "idle",
      },
      remoteScopeRecoverySummary: null,
      v2RemoteScopeRecovery: null,
      v2StateLoadBlock: null,
    };
    (plugin as unknown as {
      renderDiagnosticRecoverySection: (value: unknown) => void;
    }).renderDiagnosticRecoverySection(ctx);
    const text = lines.join("\n");
    expect(text).toContain("**当前恢复账本**:");
    expect(text).toContain('"total": 1');
    expect(text).toContain('"deleteLocal": 1');
  });

  it("keeps the full ledger JSON when the recovery scheduler is still active", () => {
    // 账本已空但自动恢复停在 blocked/facts-changed：`automaticRecoveryBlockReason`
    // 是判例指纹要读的字段，不能被「空账本一行」吞掉。
    const { plugin } = makeReportPlugin();
    const lines: string[] = [];
    const ctx = {
      lines,
      diagAll: [],
      diagEvidence: [],
      diagWindowEntryCount: 0,
      fmt: () => "12/11 10:00",
      runSummaries: [],
      reportState: {
        mutationLedger: [],
        mutationRecoveryQuarantine: [],
        hasMutationRecoveryQuarantineCorruption: false,
        hasV2StateLoadRecoveryBlock: false,
        manualMutationResolutionAudit: [],
      },
      mutationRecoveryDisplay: {
        kind: "blocked",
        remaining: 0,
        retryAt: null,
        blockReason: "facts-changed",
      },
      mutationRecoveryScheduler: { automaticObservations: 3, state: "idle" },
      remoteScopeRecoverySummary: null,
      v2RemoteScopeRecovery: null,
      v2StateLoadBlock: null,
    };
    (plugin as unknown as {
      renderDiagnosticRecoverySection: (value: unknown) => void;
    }).renderDiagnosticRecoverySection(ctx);
    const text = lines.join("\n");
    expect(text).toContain("**当前恢复账本**:");
    expect(text).toContain('"automaticRecoveryBlockReason": "facts-changed"');
    expect(text).not.toContain("**当前恢复账本**: 空");
  });

  it("reduces four empty pending groups to one sentence", async () => {
    const { plugin } = makeReportPlugin();
    plugin.state = {
      pendingIssues: [],
      pendingConflicts: [],
      pendingRemoteDeletes: [],
    } as never;
    const lines: string[] = [];
    await (plugin as unknown as {
      renderDiagnosticPendingIssuesSection: (value: unknown) => Promise<void>;
    }).renderDiagnosticPendingIssuesSection({
      lines,
      fmt: () => "12/11 10:00",
      fmtShort: () => "10:00:00",
      formatActionLabel: () => "上传",
      formatSize: () => "1KB",
      reportState: plugin.state,
    });
    const text = lines.join("\n");
    expect(text).toContain("*无待处理项、无跳过项、无冲突、无待确认删除。*");
    expect(text).not.toContain("### 待处理冲突（0）");
  });

  it("describes an empty log window instead of claiming logging is off", async () => {
    const { plugin, written } = makeReportPlugin();
    await plugin.generateDiagnosticReport();
    const text = written();
    expect(text).toContain("日志窗口为空：还没有产生日志；完成一轮同步后再生成报告。");
    expect(text).not.toContain("诊断日志未开启");
    expect(text).not.toContain("诊断日志已开启");
    expect(text).toContain("每次冷启动会记录一条；当前还没有记录。");
  });

  it("hides the remote-scope recovery section when nothing is pending", async () => {
    const { plugin, written } = makeReportPlugin();
    await plugin.generateDiagnosticReport();
    expect(written()).not.toContain("## 云端 Scope 恢复");
  });
});

describe("diagnostic report section order", () => {
  it("reads problem → identity → environment/recovery → records → performance → logs", () => {
    const body = functionBody(
      readSourceFile("src/main.ts"),
      "private async buildDiagnosticReportFile(",
    );
    const order = [
      "renderDiagnosticHeaderSection",
      "renderDiagnosticPendingIssuesSection",
      "renderDiagnosticEnvironmentSection",
      "renderDiagnosticScopeRecoverySection",
      "renderDiagnosticRecoverySection",
      "renderDiagnosticSyncHistorySection",
      "formatDiagnosticDeferredSection",
      "renderDiagnosticFailedFileDetailsSection",
      "renderDiagnosticConnectionSpeedSection",
      "renderDiagnosticLanSection",
      "renderDiagnosticRunSummarySection",
      "renderDiagnosticAnomaliesSection",
    ];
    const positions = order.map((name) => body.indexOf(
      name === "formatDiagnosticDeferredSection"
        ? "formatDiagnosticDeferredSection("
        : `this.${name}(`,
    ));
    for (const [index, position] of positions.entries()) {
      expect(position, `${order[index]} call site`).toBeGreaterThan(-1);
    }
    const sorted = [...positions].sort((left, right) => left - right);
    expect(positions).toEqual(sorted);
  });
});
