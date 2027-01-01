import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { I18n } from "../src/i18n";
import {
  getDiffLineNumberWidth,
} from "../src/ui/conflict-detail-modal";
import {
  canOfferConflictKeepBoth,
  conflictHasMissingLocalSide,
  resolveConflictActionPresentation,
  shouldAutoLoadRemoteComparison,
  summarizeConflictDetail,
} from "../src/ui/conflict-detail-presentation";
import type { DisplayDiffResult } from "../src/diff-engine";

const t = (key: string, params?: Record<string, string | number>): string => {
  const templates: Record<string, string> = {
    "conflictDetail.summaryComparing": "本机与云端版本不同，正在确认具体内容差异。",
    "conflictDetail.summaryComparisonUnavailable": "暂时无法确认本机与云端的具体内容差异。",
    "conflictDetail.summaryLocalExtra": "本机比云端多 {count} 行。",
    "conflictDetail.summaryRemoteExtra": "云端比本机多 {count} 行。",
    "conflictDetail.summaryBothModified": "本机和云端都有修改。",
    "conflictDetail.summaryBothExistDifferent": "本机和云端都存在这个文件，但内容不同。",
    "conflictDetail.summaryDifferent": "本机与云端内容不同。",
    "conflictDetail.summaryBytesDifferentNoLineDiff": "本机与云端文件字节不同，但没有可显示的逐行差异。",
    "reason.localDeletedRemoteModified": "已在本机删除，但云端有新的修改",
    "reason.newFileBothSides": "本机和云端都存在这个文件。",
    "syncView.conflict.defaultReason": "冲突",
  };
  let text = templates[key] ?? key;
  for (const [name, value] of Object.entries(params ?? {})) {
    text = text.replaceAll(`{${name}}`, String(value));
  }
  return text;
};

function displayResult(
  addedCount: number,
  removedCount: number,
  complete = true,
  partCount = 1,
): DisplayDiffResult {
  return {
    complete,
    addedCount,
    removedCount,
    parts: Array.from({ length: partCount }, () => ({
      kind: "hunk" as const,
      lines: [],
    })),
  };
}

describe("conflict detail presentation", () => {
  it("offers keep-both only for two-sided, two-way ordinary files", () => {
    // OneDrive keeps its existing offer; WebDAV now joins it for the ordinary
    // two-sided conflict (the copy chain is provider-neutral).
    expect(canOfferConflictKeepBoth({
      hasLocal: true,
      hasRemote: true,
      twoWay: true,
      excludedPath: false,
      provider: "onedrive",
    })).toBe(true);
    expect(canOfferConflictKeepBoth({
      hasLocal: true,
      hasRemote: true,
      twoWay: true,
      excludedPath: false,
      provider: "webdav",
    })).toBe(true);
    expect(canOfferConflictKeepBoth({
      hasLocal: false,
      hasRemote: true,
      twoWay: true,
      excludedPath: false,
      provider: "webdav",
    })).toBe(false);
    expect(canOfferConflictKeepBoth({
      hasLocal: true,
      hasRemote: false,
      twoWay: true,
      excludedPath: false,
      provider: "webdav",
    })).toBe(false);
    expect(canOfferConflictKeepBoth({
      hasLocal: true,
      hasRemote: true,
      twoWay: false,
      excludedPath: false,
      provider: "webdav",
    })).toBe(false);
    expect(canOfferConflictKeepBoth({
      hasLocal: true,
      hasRemote: true,
      twoWay: true,
      excludedPath: true,
      provider: "webdav",
    })).toBe(false);
    // A provider without the verified copy chain keeps the defer action.
    expect(canOfferConflictKeepBoth({
      hasLocal: true,
      hasRemote: true,
      twoWay: true,
      excludedPath: false,
      provider: "unverified-provider",
    })).toBe(false);
  });

  it("offers cross-path keep-both on every provider because it writes no copy", () => {
    // A cross-path identity conflict's keep-both only retires the tracking
    // identity (`settleCrossPathKeepBoth`), so the ordinary copy path is not
    // part of it: the row must keep a working exit on WebDAV/S3 too.
    expect(canOfferConflictKeepBoth({
      hasLocal: true,
      hasRemote: true,
      twoWay: true,
      excludedPath: false,
      provider: "webdav",
      identityMovedTo: true,
    })).toBe(true);
    expect(canOfferConflictKeepBoth({
      hasLocal: true,
      hasRemote: true,
      twoWay: true,
      excludedPath: false,
      provider: "unverified-provider",
      identityMovedTo: true,
    })).toBe(true);
    // The provider exception is scoped to the cross-path shape: an ordinary
    // same-path conflict still needs a provider with the verified copy chain.
    expect(canOfferConflictKeepBoth({
      hasLocal: true,
      hasRemote: true,
      twoWay: true,
      excludedPath: false,
      provider: "unverified-provider",
      identityMovedTo: false,
    })).toBe(false);
    // Existing gates still apply to the cross-path shape.
    expect(canOfferConflictKeepBoth({
      hasLocal: true,
      hasRemote: true,
      twoWay: false,
      excludedPath: false,
      provider: "webdav",
      identityMovedTo: true,
    })).toBe(false);
    expect(canOfferConflictKeepBoth({
      hasLocal: true,
      hasRemote: true,
      twoWay: true,
      excludedPath: true,
      provider: "webdav",
      identityMovedTo: true,
    })).toBe(false);
  });

  it("describes a +0/-20 diff as local content having 20 extra lines", () => {
    expect(summarizeConflictDetail(
      { kind: "text-diff", diff: displayResult(0, 20) },
      "reason.bothSidesModified",
      t,
    )).toBe(
      "本机比云端多 20 行。",
    );
  });

  it("keeps exact one-sided line counts but does not infer unique lines from a two-sided edit script", () => {
    expect(summarizeConflictDetail(
      { kind: "text-diff", diff: displayResult(12, 0) },
      "reason.newFileBothSides",
      t,
    )).toBe(
      "云端比本机多 12 行。",
    );
    expect(summarizeConflictDetail(
      { kind: "text-diff", diff: displayResult(7, 5) },
      "reason.bothSidesModified",
      t,
    )).toBe(
      "本机和云端都有修改。",
    );
    expect(summarizeConflictDetail(
      { kind: "text-diff", diff: displayResult(0, 0, false, 3) },
      "reason.newFileBothSides",
      t,
    )).toBe(
      "本机和云端都存在这个文件，但内容不同。",
    );
  });

  it("keeps byte-only difference and conflict cause as separate summary states", () => {
    expect(summarizeConflictDetail(
      { kind: "comparison-unavailable" },
      "reason.newFileBothSides",
      t,
    )).toBe("暂时无法确认本机与云端的具体内容差异。");
    expect(summarizeConflictDetail(
      { kind: "bytes-different-no-line-diff" },
      "reason.bothSidesModified",
      t,
    )).toBe("本机与云端文件字节不同，但没有可显示的逐行差异。");
    expect(summarizeConflictDetail(
      { kind: "reason" },
      "reason.localDeletedRemoteModified",
      t,
    )).toBe("已在本机删除，但云端有新的修改");
    expect(summarizeConflictDetail(
      { kind: "reason" },
      "reason.newFileBothSides",
      t,
    )).toBe("本机和云端都存在这个文件。");
    expect(summarizeConflictDetail(
      { kind: "content-different" },
      undefined,
      t,
    )).toBe("本机与云端内容不同。");
  });

  it("removes unique-line and region-count claims from the top summary path", () => {
    const source = readFileSync("src/ui/conflict-detail-modal.ts", "utf8");
    const policy = readFileSync("src/ui/conflict-detail-presentation.ts", "utf8");

    expect(policy).not.toContain("summaryBothDifferent");
    expect(policy).not.toContain("summaryRegions");
    expect(source).toContain('setSummary({ kind: "bytes-different-no-line-diff" })');
    expect(source).toContain('setSummary({ kind: "reason" })');
  });

  it("threads the cross-path marker into the keep-both offer", () => {
    const source = readFileSync("src/ui/conflict-detail-modal.ts", "utf8");

    expect(source).toContain(
      "identityMovedTo: Boolean(this.item.identityMovedTo),",
    );
    // The offer must follow the active cloud, not a OneDrive-only boolean.
    expect(source).toContain(
      "provider: this.plugin.activeCloudReadiness().provider,",
    );
    expect(source).not.toContain(
      'oneDrive: this.plugin.activeCloudReadiness().provider === "onedrive",',
    );
  });

  it("keeps sampled regions free of limitation copy", () => {
    const renderer = readFileSync("src/ui/diff-view-renderer.ts", "utf8");
    const zhCN = readFileSync("src/i18n/zh-cn.ts", "utf8");
    const en = readFileSync("src/i18n/en.ts", "utf8");

    // 2026-09-23 user decision: the reason / line-range / omitted-count blocks
    // added by f3e0bbe1 are removed; a sampled region shows lines only.
    expect(renderer).not.toContain("diff-summary-reason");
    expect(renderer).not.toContain("diff-summary-range");
    expect(zhCN).not.toContain("已省略");
    expect(zhCN).not.toContain("该差异区域包含大量新增或删除行");
    expect(zhCN).not.toContain("本机第 {localRange} 行");
    expect(en).not.toContain("remote line(s) omitted");
    expect(en).not.toContain("changed region contains many added or removed lines");
    expect(en).not.toContain("Local lines {localRange}");
  });

  it("does not expose raw failures or guess a network cause in conflict detail copy", () => {
    const source = readFileSync("src/ui/conflict-detail-modal.ts", "utf8");
    const zhCN = readFileSync("src/i18n/zh-cn.ts", "utf8");

    expect(source).not.toContain('t("conflictDetail.loadFailed"');
    expect(zhCN).not.toContain("云端内容暂不可用（可能是网络限制）");
    expect(zhCN).not.toContain('"conflictDetail.loadFailed"');
    expect(zhCN).not.toContain("请尝试保留本机版本");
    expect(zhCN).toContain("未能下载云端版本，本次未作更改");
  });

  it("keeps the conflict title static and mounts it on the official modal-title slot", () => {
    const source = readFileSync("src/ui/conflict-detail-modal.ts", "utf8");
    const zhCN = readFileSync("src/i18n/zh-cn.ts", "utf8");
    const en = readFileSync("src/i18n/en.ts", "utf8");
    const styles = readFileSync("styles.css", "utf8");

    expect(zhCN).toContain('"conflictDetail.title": "冲突详情"');
    expect(en).toContain('"conflictDetail.title": "Conflict details"');
    expect(source).toContain('this.setTitle(t("conflictDetail.title"))');
    expect(source).not.toContain('createEl("h3", {\n      text: t("conflictDetail.title")');
    expect(source).toContain('t("conflictDetail.path")');
    expect(source).toContain('"easy-sync-detail-path-value"');
    expect(source).not.toContain('t("conflictDetail.title", { path: this.item.path })');
    expect(styles).toMatch(
      /\.easy-sync-detail-path-value\s*\{[^}]*overflow-wrap:\s*anywhere;/s,
    );
    expect(styles).not.toMatch(
      /\.easy-sync-conflict-detail h3\s*\{[^}]*word-break:\s*break-all;/s,
    );
    // The modal title lives in the host .modal-title slot, not a body h3.
    expect(styles).not.toMatch(/\.easy-sync-conflict-detail h3\s*\{/);
  });

  it("restores the f3e0bbe metadata hierarchy with neutral headers and colored data columns", () => {
    const source = readFileSync("src/ui/conflict-detail-modal.ts", "utf8");
    const sharedSource = readFileSync("src/ui/file-comparison-modal.ts", "utf8");
    const styles = readFileSync("styles.css", "utf8");

    expect(sharedSource).toContain('headerRow.createEl("th");');
    expect(source).toContain("this.renderComparisonTable(");
    expect(source).not.toContain('t("conflictDetail.legendLabel")');
    expect(sharedSource.match(/createEl\("td", "easy-sync-meta-col-local"\)/g)).toHaveLength(1);
    expect(sharedSource.match(/createEl\("td", "easy-sync-meta-col-remote"\)/g)).toHaveLength(1);
    expect(styles).toMatch(
      /\.easy-sync-metadata-table th\s*\{[^}]*background:\s*var\(--background-secondary\);[^}]*font-weight:\s*600;/s,
    );
    expect(styles).toMatch(
      /\.easy-sync-metadata-table td:first-child\s*\{[^}]*font-weight:\s*500;[^}]*background:\s*var\(--background-secondary\);/s,
    );
    expect(styles).toMatch(/\.easy-sync-metadata-table td\.easy-sync-meta-col-local\s*\{/);
    expect(styles).toMatch(/\.easy-sync-metadata-table td\.easy-sync-meta-col-remote\s*\{/);
  });

  it("keeps conflict time and size neutral instead of marking a newer/larger side", () => {
    const source = readFileSync("src/ui/conflict-detail-modal.ts", "utf8");
    const recovery = readFileSync(
      "src/ui/mutation-recovery-resolution-modal.ts",
      "utf8",
    );
    const sharedSource = readFileSync("src/ui/file-comparison-modal.ts", "utf8");
    const styles = readFileSync("styles.css", "utf8");

    expect(source).toContain('t("conflictDetail.time")');
    expect(source).toContain('t("conflictDetail.size")');
    expect(source).not.toContain("localHighlighted: localIsNewer");
    expect(source).not.toContain("remoteHighlighted: remoteIsNewer");
    expect(source).not.toContain("conflictDetail.newer");
    expect(source).not.toContain("conflictDetail.larger");
    // The mutation-recovery modal keeps its own newer/larger signal.
    expect(recovery).toContain('conflictDetail.newer');
    expect(sharedSource.match(/addClass\("easy-sync-meta-highlight"\)/g)).toHaveLength(2);
    expect(styles).toMatch(
      /\.easy-sync-meta-highlight\s*\{[^}]*color:\s*var\(--text-accent\);[^}]*font-weight:\s*600;/s,
    );
  });

  it("keeps local and remote line numbers in compact independent columns", () => {
    const renderer = readFileSync("src/ui/diff-view-renderer.ts", "utf8");
    const modal = readFileSync("src/ui/conflict-detail-modal.ts", "utf8");
    const styles = readFileSync("styles.css", "utf8");

    expect(renderer).not.toContain("padStart(6)");
    expect(renderer.match(/createSpan\("easy-sync-diff-line-number"\)/g)).toHaveLength(2);
    expect(renderer).toMatch(
      /style\.setProperty\(\s*"--easy-sync-diff-line-number-width"/,
    );
    expect(modal).not.toContain("padStart(6)");
    // 共享渲染器直接从调用点调用；不要再加一层私有转发方法。
    expect(modal).toContain("renderDisplayDiff(body, diff)");
    expect(modal).not.toContain("private renderDisplayDiff(");
    expect(styles).toMatch(
      /grid-template-columns:\s*repeat\(2,\s*var\(--easy-sync-diff-line-number-width,\s*2ch\)\);/,
    );
    expect(styles).not.toContain("width: 96px");
    expect(getDiffLineNumberWidth(14, 15)).toBe("2ch");
    expect(getDiffLineNumberWidth(99_999, 100_000)).toBe("6ch");
  });

  it("does not replace the numbered line diff with a persisted whole-file merge preview", () => {
    const source = readFileSync("src/ui/conflict-detail-modal.ts", "utf8");
    const executor = readFileSync("src/sync/sync-executor.ts", "utf8");
    const types = readFileSync("src/sync/types.ts", "utf8");

    expect(source).not.toContain("renderMergeResult");
    expect(source).not.toContain("this.item.hasMergeConflicts");
    expect(executor).not.toContain("item.mergedContent");
    expect(types).not.toContain("mergedContent?: string");
    expect(types).not.toContain("hasMergeConflicts?: boolean");
  });

  it("names one-sided conflict actions by their operation and hides the overwrite sentence", () => {
    const zh = new I18n("zh-cn");
    const en = new I18n("en");
    const both = resolveConflictActionPresentation({
      hasLocal: true,
      hasRemote: true,
    });
    expect(both).toEqual({
      keepLocal: {
        labelKey: "syncView.conflict.keepLocal",
        chipTone: "accent",
        detailVariant: null,
        detailClassName: "easy-sync-detail-action-local",
      },
      keepRemote: {
        labelKey: "syncView.conflict.keepRemote",
        chipTone: "accent",
        detailVariant: null,
        detailClassName: "easy-sync-detail-action-remote",
      },
      showKeepConsequence: true,
    });
    expect(zh.t(both.keepLocal.labelKey)).toBe("保留本机");
    expect(zh.t(both.keepRemote.labelKey)).toBe("保留云端");
    expect(en.t(both.keepLocal.labelKey)).toBe("Keep local");
    expect(en.t(both.keepRemote.labelKey)).toBe("Keep cloud");

    const localOnly = resolveConflictActionPresentation({
      hasLocal: true,
      hasRemote: false,
    });
    expect(localOnly).toEqual({
      keepLocal: {
        labelKey: "syncView.mutationResolution.action.upload",
        chipTone: "accent",
        detailVariant: "cta",
        detailClassName: null,
      },
      keepRemote: {
        labelKey: "syncView.mutationResolution.action.deleteLocal",
        chipTone: "warning",
        detailVariant: "destructive-primary",
        detailClassName: null,
      },
      showKeepConsequence: false,
    });
    expect(zh.t(localOnly.keepLocal.labelKey)).toBe("上传本机文件");
    expect(zh.t(localOnly.keepRemote.labelKey)).toBe("删除本机文件");
    expect(en.t(localOnly.keepLocal.labelKey)).toBe("Upload local file");
    expect(en.t(localOnly.keepRemote.labelKey)).toBe("Delete local file");

    const remoteOnly = resolveConflictActionPresentation({
      hasLocal: false,
      hasRemote: true,
    });
    expect(remoteOnly).toEqual({
      keepLocal: {
        labelKey: "syncView.mutationResolution.action.deleteRemote",
        chipTone: "warning",
        detailVariant: "destructive-primary",
        detailClassName: null,
      },
      keepRemote: {
        labelKey: "syncView.mutationResolution.action.download",
        chipTone: "accent",
        detailVariant: "cta",
        detailClassName: null,
      },
      showKeepConsequence: false,
    });
    expect(zh.t(remoteOnly.keepLocal.labelKey)).toBe("删除云端文件");
    expect(zh.t(remoteOnly.keepRemote.labelKey)).toBe("下载云端文件");
    expect(en.t(remoteOnly.keepLocal.labelKey)).toBe("Delete cloud file");
    expect(en.t(remoteOnly.keepRemote.labelKey)).toBe("Download cloud file");

    const neither = resolveConflictActionPresentation({
      hasLocal: false,
      hasRemote: false,
    });
    expect(neither.keepLocal.labelKey).toBe("syncView.conflict.keepLocal");
    expect(neither.keepRemote.labelKey).toBe("syncView.conflict.keepRemote");
    expect(neither.showKeepConsequence).toBe(true);
  });

  it("colors only the conflict detail keep-local and keep-remote buttons", () => {
    const source = readFileSync("src/ui/conflict-detail-modal.ts", "utf8");
    const styles = readFileSync("styles.css", "utf8");

    expect(source).toContain("resolveConflictActionPresentation");
    expect(source).toContain("t(actionPresentation.keepLocal.labelKey)");
    expect(source).toContain("t(actionPresentation.keepRemote.labelKey)");
    expect(source).toContain("...sideStyle(actionPresentation.keepLocal)");
    expect(source).toContain("...sideStyle(actionPresentation.keepRemote)");
    expect(source).toContain("consequence ? `${summary} ${consequence}` : summary");
    expect(source).toContain("this.renderFileComparisonActions([");
    // 2026-10-30 弹框共享件：固定动作排容器＝共享底栏 is-fixed 变体。
    expect(styles).toMatch(
      /\.easy-sync-modal-footer \.easy-sync-detail-action-local\s*\{[^}]*background-color:\s*rgba\(var\(--color-red-rgb\),\s*0\.18\);[^}]*color:\s*var\(--color-red\);/s,
    );
    expect(styles).toMatch(
      /\.easy-sync-modal-footer \.easy-sync-detail-action-remote\s*\{[^}]*background-color:\s*rgba\(var\(--color-green-rgb\),\s*0\.18\);[^}]*color:\s*var\(--color-green\);/s,
    );
    expect(styles).not.toMatch(/background-color:\s*var\(--color-(?:red|green)\);/);
    expect(styles).not.toContain(".easy-sync-detail-actions");
    expect(styles).not.toContain(".easy-sync-conflict-actions .easy-sync-detail-action-local");
  });

  it("keeps the comparison shell single-scroll on phones and cancels in line", () => {
    // 2026-12-30 弹框规范自查：.easy-sync-conflict-detail 挂在 .modal-content
    // 上，单类名会被宿主手机端 `.is-phone .modal-content { overflow:auto;
    // padding:16px }` 压掉——外层出现第二个滚动面、内衬多套一层；改成
    // .modal-content.easy-sync-conflict-detail 并去掉自带 padding，复用宿主内衬。
    const styles = readFileSync("styles.css", "utf8");
    const shell = styles.match(
      /\.modal-content\.easy-sync-conflict-detail\s*\{([^}]*)\}/su,
    )?.[1] ?? "";
    expect(shell).toContain("overflow: hidden");
    expect(shell).not.toMatch(/(?:^|[;\s])padding\s*:/u);
    expect(styles).toMatch(
      /body\.is-phone \.easy-sync-conflict-detail \.easy-sync-modal-footer button\.mod-cancel[\s\S]*?margin-top:\s*0/u,
    );
  });

  it("defers only oversized remote downloads and keeps one shared download path", () => {
    const source = readFileSync("src/ui/conflict-detail-modal.ts", "utf8");

    // The skip guard reads the shared text-diff budget.
    expect(source).toMatch(
      /if \(\s*!shouldAutoLoadRemoteComparison\(\s*this\.item\.remote\.size,\s*MAX_TEXT_DIFF_BYTES_PER_SIDE,?\s*\)\s*\) \{/,
    );
    expect(source).toContain('t("conflictDetail.largeRemoteSkipped"');
    expect(source).toContain('t("conflictDetail.checkContentEquality")');
    expect(source).toContain("this.renderLargeRemoteSkipped({");

    // The check button runs the same download/compare/render method.
    expect(source).toMatch(
      /addEventListener\("click", \(\) => \{[\s\S]*?await this\.downloadAndCompareRemote\(\{/,
    );

    // Exactly two call sites: the automatic <= limit/unknown-size path and
    // the explicit button. Only the shared method performs the download.
    // Which provider serves it (OneDrive client vs active WebDAV runtime) is
    // asserted through `resolveConflictRemoteDownloader` in
    // tests/review-ui-fixes.test.ts, not by pinning the number of
    // `.downloadFile(` occurrences in this file.
    expect(source.match(/this\.downloadAndCompareRemote\(\{/g)).toHaveLength(2);
    expect(source).toContain("resolveConflictRemoteDownloader(");
    expect(source).not.toContain("this.plugin.onedrive!.downloadFile");
    const automaticCall = source.indexOf(
      "const outcome = await this.downloadAndCompareRemote({",
    );
    expect(automaticCall).toBeGreaterThan(-1);
    expect(automaticCall).toBeGreaterThan(
      source.indexOf("!shouldAutoLoadRemoteComparison("),
    );
  });
});

describe("conflict detail missing local side", () => {
  it("treats a deleted local side with a remote fact as known-absent", () => {
    expect(conflictHasMissingLocalSide({ remote: { size: 3 } })).toBe(true);
  });

  it("keeps a carried local fact on the honest read-failure path", () => {
    expect(conflictHasMissingLocalSide({
      local: { size: 3 },
      remote: { size: 3 },
    })).toBe(false);
    expect(conflictHasMissingLocalSide({ local: { size: 3 } })).toBe(false);
  });

  it("does not invent a missing local side without a remote fact", () => {
    expect(conflictHasMissingLocalSide({})).toBe(false);
    expect(conflictHasMissingLocalSide({
      local: undefined,
      remote: undefined,
    })).toBe(false);
  });
});

describe("conflict detail large-remote auto-load rule", () => {
  const limit = 8 * 1024 * 1024;

  it("defers a known finite size above the limit", () => {
    expect(shouldAutoLoadRemoteComparison(limit + 1, limit)).toBe(false);
    expect(shouldAutoLoadRemoteComparison(limit * 2, limit)).toBe(false);
  });

  it("auto-loads at the limit and below", () => {
    expect(shouldAutoLoadRemoteComparison(limit, limit)).toBe(true);
    expect(shouldAutoLoadRemoteComparison(limit - 1, limit)).toBe(true);
    expect(shouldAutoLoadRemoteComparison(0, limit)).toBe(true);
  });

  it("auto-loads when the size is missing or non-finite", () => {
    expect(shouldAutoLoadRemoteComparison(undefined, limit)).toBe(true);
    expect(shouldAutoLoadRemoteComparison(null, limit)).toBe(true);
    expect(shouldAutoLoadRemoteComparison(Number.NaN, limit)).toBe(true);
    expect(shouldAutoLoadRemoteComparison(Number.POSITIVE_INFINITY, limit)).toBe(true);
  });
});

describe("conflict detail deferred large-file copy", () => {
  it("pins the circled notice and button copy", () => {
    const zh = new I18n("zh-cn");
    const en = new I18n("en");
    // 该分支只处理超过逐行对比预算的云端文件：下载后能确认两边是否一致，
    // 但仍不会渲染逐行差异，所以文案不能承诺「逐行比对」。
    expect(zh.t("conflictDetail.largeRemoteSkipped")).toBe(
      "文件较大，需下载后才能比对。",
    );
    expect(zh.t("conflictDetail.checkContentEquality")).toBe("下载比对");
    expect(en.t("conflictDetail.largeRemoteSkipped")).toBe(
      "This file is large; download it to compare both sides.",
    );
    expect(en.t("conflictDetail.checkContentEquality")).toBe("Download and compare");
  });
});

describe("cross-path identity conflict presentation", () => {
  it("shows both positions and the landed path instead of the overwrite line", () => {
    const source = readFileSync("src/ui/conflict-detail-modal.ts", "utf8");
    const zhCN = readFileSync("src/i18n/zh-cn.ts", "utf8");
    const en = readFileSync("src/i18n/en.ts", "utf8");

    // The two positions come from the row, never from a guessed path.
    expect(source).toContain("const movedTo = this.item.identityMovedTo;");
    expect(source).toContain('"conflictDetail.localLabel", this.item.path');
    expect(source).toContain('"conflictDetail.identityMovedTo", movedTo');
    // The single-path wording must stay for every ordinary conflict.
    expect(source).toContain('t("conflictDetail.keepConsequence")');
    // The cross-path consequence states where the file lands.
    expect(source).toContain('t("conflictDetail.identityMovedConsequence", { path: movedTo })');

    expect(zhCN).toContain('"conflictDetail.identityMovedTo": "云端路径"');
    expect(en).toContain('"conflictDetail.identityMovedTo": "Cloud path"');
    expect(zhCN).toContain("文件都会保存到云端路径“{path}”");
    expect(en).toContain("saved at the cloud path");
  });

  it("keeps every cross-path button on an existing key", () => {
    const source = readFileSync("src/ui/conflict-detail-modal.ts", "utf8");
    const presentation = readFileSync(
      "src/ui/conflict-detail-presentation.ts",
      "utf8",
    );
    // The three keep buttons are shared with the ordinary conflict surface;
    // no cross-path variant may introduce its own labels.
    expect(source).toContain('t("syncView.conflict.keepBoth")');
    expect(source).toContain("resolveConflictActionPresentation");
    expect(presentation).toContain('labelKey: "syncView.conflict.keepLocal"');
    expect(presentation).toContain('labelKey: "syncView.conflict.keepRemote"');
    expect(source).toContain("showKeepConsequence");
  });
});
