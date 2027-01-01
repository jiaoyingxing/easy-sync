/**
 * ConflictDetailModal — Conflict resolution detail view
 *
 * Opens when the user clicks "查看详情" on a conflict item.
 * Shows:
 *  1. Metadata comparison table (local vs remote: time, size)
 *  2. On-demand cloud thumbnail for binary conflicts (no original download)
 *  3. Line-by-line diff (when remote content is downloadable)
 *  4. Action buttons: [Keep Local] [Keep Remote] [Skip]
 *
 * Remote comparison is best-effort. Failure records a diagnostic category and
 * degrades to metadata + a bounded local preview without guessing the cause.
 */

import type EasySyncPlugin from "../main";
import { getConfigDir, getEasySyncPaths } from "../obsidian-compat";
import type { SyncPlanItem } from "../sync/types";
import { isExcludedFromConflictCopyPath } from "../sync/sync-direction";
import { compareContentBuffers } from "../sync/content-equality";
import {
  binaryPreviewKind,
  isBinaryLikePath,
  renderConflictPreview,
} from "./conflict-binary-preview";
import type { ConflictThumbnail } from "./conflict-binary-preview";
import { computeDisplayDiff } from "../diff-engine";
import {
  MAX_FALLBACK_PREVIEW_LINES,
  MAX_TEXT_DIFF_BYTES_PER_SIDE,
  decodeUtf8,
  renderDisplayDiff,
  sameVisibleText,
} from "./diff-view-renderer";
import {
  canOfferConflictKeepBoth,
  conflictHasMissingLocalSide,
  resolveConflictActionPresentation,
  shouldAutoLoadRemoteComparison,
  summarizeConflictDetail,
} from "./conflict-detail-presentation";
import type {
  ConflictDetailSummaryEvidence,
  ConflictSideActionPresentation,
} from "./conflict-detail-presentation";
import {
  FileComparisonModal,
  formatFileSize,
} from "./file-comparison-modal";
import { ConfirmModal } from "./confirm-modal";

/** Above this size the keep-both action asks before downloading the cloud
 *  original; below it the explicit click is the confirmation. */
const KEEP_BOTH_CONFIRM_BYTES = 8 * 1024 * 1024;

/** The active cloud's read port for one conflict-detail comparison.
 *  OneDrive and WebDAV take the same five positional arguments but interpret
 *  `downloadUrl`/`driveItemId` differently, so the *provider* must match the
 *  active cloud. */
interface ConflictRemoteDownloader {
  downloadFile(
    vaultName: string,
    filePath: string,
    downloadUrl?: string,
    driveItemId?: string,
    fileSize?: number,
  ): Promise<ArrayBuffer>;
}

type ConflictRemoteSourcePlugin = Pick<
  EasySyncPlugin,
  "activeCloudReadiness" | "onedrive" | "activeWebDavConflictReadProvider"
>;

/**
 * Resolve the content-read port for the active cloud.
 *
 * OneDrive keeps its existing client and download-url route. WebDAV must read
 * through the active runtime's provider by path — feeding WebDAV conflict rows
 * to the OneDrive client used to query the wrong thing and stay on "could not
 * compare" forever. Deliberately no cross-provider fallback: if the WebDAV
 * runtime has not been bootstrapped, the comparison fails honestly instead of
 * sending the request to OneDrive.
 */
export function resolveConflictRemoteDownloader(
  plugin: ConflictRemoteSourcePlugin,
): ConflictRemoteDownloader | null {
  if (plugin.activeCloudReadiness().provider === "webdav") {
    return plugin.activeWebDavConflictReadProvider();
  }
  return plugin.onedrive ?? null;
}

// Keep both line-number columns only as wide as the largest number in this diff.
// Re-exported from the shared renderer for callers/tests that import it here.
export { getDiffLineNumberWidth } from "./diff-view-renderer";

/**
 * Outcome of one conflict-detail rendering stage. "settled" means the modal
 * already reached a terminal state and the caller must not continue.
 */
type ConflictDetailStageOutcome =
  | { kind: "settled" }
  | { kind: "continue" };

export class ConflictDetailModal extends FileComparisonModal {
  private onResolved: (() => void) | undefined;
  /** Remote preview copies under the plugin runtime dir; removed on close. */
  private readonly previewTempFiles = new Set<string>();
  /** A slow comparison can finish after the user closed the modal. */
  private previewClosed = false;

  constructor(
    private readonly plugin: EasySyncPlugin,
    private readonly item: SyncPlanItem,
    private readonly formatTimestamp: (timestamp: number) => string,
  ) {
    super(plugin.app);
  }

  /** Set callback invoked after a conflict is resolved (keep local / keep remote) */
  setOnResolved(callback: () => void): this {
    this.onResolved = callback;
    return this;
  }

  /** One detail modal at a time: same path rejected, another path replaces. */
  override open(): void {
    if (!this.takeOverSingleInstance(this.item.path, { replace: true })) return;
    this.previewClosed = false;
    super.open();
  }

  override onClose(): void {
    this.releaseSingleInstance();
    this.previewClosed = true;
    const adapter = this.plugin.app.vault.adapter;
    for (const path of this.previewTempFiles) {
      void adapter.remove(path).catch(() => {
        // A native app may still hold the file on Windows; the next preview
        // prunes leftovers under the same runtime directory.
      });
    }
    this.previewTempFiles.clear();
  }

  protected async renderComparison(): Promise<void> {
    const t = (key: string, params?: Record<string, string | number>) =>
      this.plugin.i18n.t(key, params);
    const body = this.comparisonBodyEl;

    // ---- Title (official modal-title slot, not the scrollable body) ----
    this.setTitle(t("conflictDetail.title"));
    // A cross-path identity conflict keeps one side at the local path and the
    // other at the path the cloud moved it to. Both positions are evidence the
    // user needs before choosing, so they get one row each (the labels are the
    // same ones the metadata table already uses for its two columns).
    const movedTo = this.item.identityMovedTo;
    if (movedTo) {
      for (const [labelKey, value] of [
        ["conflictDetail.localLabel", this.item.path],
        ["conflictDetail.identityMovedTo", movedTo],
      ] as const) {
        const pathFact = body.createDiv("easy-sync-detail-path");
        pathFact.createSpan("easy-sync-detail-path-label").setText(t(labelKey));
        pathFact.createSpan("easy-sync-detail-path-value").setText(value);
      }
    } else {
      const pathFact = body.createDiv("easy-sync-detail-path");
      pathFact.createSpan("easy-sync-detail-path-label").setText(
        t("conflictDetail.path"),
      );
      pathFact.createSpan("easy-sync-detail-path-value").setText(this.item.path);
    }

    // ---- Current comparison summary ----
    const reasonEl = body.createDiv("easy-sync-detail-reason");
    const actionPresentation = resolveConflictActionPresentation({
      hasLocal: Boolean(this.item.local),
      hasRemote: Boolean(this.item.remote),
    });
    // The ordinary consequence line ("the other side will be overwritten")
    // describes a single shared path. A cross-path conflict moves the file
    // instead, so it states where the result lands — the only fact the user
    // cannot infer from the two rows above. A conflict missing one side has no
    // overwrite either; its buttons name the actual operation instead.
    const consequence = movedTo
      ? t("conflictDetail.identityMovedConsequence", { path: movedTo })
      : actionPresentation.showKeepConsequence
        ? t("conflictDetail.keepConsequence")
        : "";
    const setSummary = (evidence: ConflictDetailSummaryEvidence) => {
      const summary = summarizeConflictDetail(evidence, this.item.reason, t);
      reasonEl.setText(consequence ? `${summary} ${consequence}` : summary);
    };
    const setComparisonUnavailableOrReason = () => {
      setSummary(this.item.local && this.item.remote
        ? { kind: "comparison-unavailable" }
        : { kind: "reason" });
    };
    // The comparing phase is not a top-level conclusion: the overview keeps
    // the plan reason until content evidence arrives, and the comparing
    // sentence is the middle progress line below.
    setSummary({ kind: "reason" });

    // ---- Metadata table ----
    this.renderMetadata(t);

    body.createEl("hr");

    // ---- Loading indicator ----
    const loadingEl = body.createDiv("easy-sync-detail-loading");
    loadingEl.setText(t("conflictDetail.summaryComparing"));

    // ---- Content section ----
    const isBinary = this.item.local?.binary;

    try {
      const outcome = await this.renderComparisonContent({
        t,
        body,
        loadingEl,
        reasonEl,
        isBinary,
        setSummary,
        setComparisonUnavailableOrReason,
      });
      if (outcome.kind === "settled") return;
    } catch (e) {
      setComparisonUnavailableOrReason();
      this.plugin.diag.warn("execute", "Conflict detail rendering unavailable", {
        path: this.item.path,
        errorKind: getErrorKind(e),
      });
      loadingEl.setText(t("conflictDetail.loadUnavailable"));
    }

    // ---- Action buttons (fixed footer, outside scroll body) ----
    this.renderActionButtons(t);
  }

  /**
   * A file is treated as non-document when the local scanner says so. A
   * remote-only conflict has no local fact; fall back to the extension so an
   * image still gets its preview instead of the text path.
   */
  private isBinaryLike(isBinary: boolean | undefined): boolean {
    return isBinary === true
      || (isBinary === undefined && isBinaryLikePath(this.item.path));
  }

  /**
   * Binary conflicts never download the remote original for comparison. The
   * only remote request is the provider's rendered thumbnail, made after the
   * user opens this modal; a missing thumbnail falls back to the existing
   * notice (or the free local image when one exists).
   */
  private async renderBinaryComparison(args: {
    t: (key: string, params?: Record<string, string | number>) => string;
    body: HTMLElement;
    loadingEl: HTMLElement;
    localSideMissing: boolean;
  }): Promise<void> {
    const { t, body, loadingEl, localSideMissing } = args;
    const remote = this.item.remote;
    const kind = binaryPreviewKind(this.item.path);
    let thumbnail: ConflictThumbnail | undefined;
    if (remote && this.plugin.activeCloudReadiness().provider === "onedrive") {
      loadingEl.setText(t("conflictDetail.fetchingRemote"));
      const candidate = await this.plugin.onedrive
        ?.getDriveItemThumbnail(remote.driveId);
      if (candidate) thumbnail = candidate;
    }
    loadingEl.remove();
    if (this.previewClosed) return;
    const previewed = await this.renderConflictPreviewContent({
      t,
      body,
      localSideMissing,
      localImage: kind === "image",
      thumbnail,
    });
    if (!previewed && !this.previewClosed) {
      body.createDiv("easy-sync-binary-notice").setText(
        t("conflictDetail.binaryFile"),
      );
    }
  }

  /** Render the approved preview shape and track temp thumbnail files. */
  private async renderConflictPreviewContent(args: {
    t: (key: string, params?: Record<string, string | number>) => string;
    body: HTMLElement;
    localSideMissing: boolean;
    localImage: boolean;
    thumbnail?: ConflictThumbnail;
  }): Promise<boolean> {
    const { tmpDir } = getEasySyncPaths(
      this.plugin.app.vault,
      this.plugin.manifest.id,
    );
    const result = await renderConflictPreview(args.body, {
      app: this.plugin.app,
      t: args.t,
      tmpDir,
      path: this.item.path,
      localExists: !args.localSideMissing,
      localImage: args.localImage,
      thumbnail: args.thumbnail,
      onWarn: (message, error) => this.plugin.diag.warn(
        "execute",
        `Conflict detail ${message}`,
        { path: this.item.path, errorKind: getErrorKind(error) },
      ),
    });
    if (this.previewClosed) {
      for (const path of result.tempFiles) {
        void this.plugin.app.vault.adapter.remove(path).catch(() => {});
      }
      return result.previewed;
    }
    for (const path of result.tempFiles) this.previewTempFiles.add(path);
    return result.previewed;
  }

  /**
   * Read the local bytes, then render either the remote comparison or the
   * local-only evidence. Returns "settled" when the failure path already
   * rendered the action footer, so the caller must not render it again.
   */
  private async renderComparisonContent(args: {
    t: (key: string, params?: Record<string, string | number>) => string;
    body: HTMLElement;
    loadingEl: HTMLElement;
    reasonEl: HTMLElement;
    isBinary: boolean | undefined;
    setSummary: (evidence: ConflictDetailSummaryEvidence) => void;
    setComparisonUnavailableOrReason: () => void;
  }): Promise<ConflictDetailStageOutcome> {
    const {
      t,
      body,
      loadingEl,
      reasonEl,
      isBinary,
      setSummary,
      setComparisonUnavailableOrReason,
    } = args;
    const binaryLike = this.isBinaryLike(isBinary);
    const localSideMissing = conflictHasMissingLocalSide(this.item);

    // Binary conflicts never fetch the remote original. Their only content
    // evidence is the provider thumbnail, fetched after this modal opened.
    if (binaryLike) {
      setSummary({ kind: "reason" });
      await this.renderBinaryComparison({
        t,
        body,
        loadingEl,
        localSideMissing,
      });
      return { kind: "continue" };
    }

    // Read local file content. A remote-only conflict (local deleted, remote
    // modified) has no local bytes by definition: an empty local side is the
    // honest comparison, and aborting here would hide the remote content the
    // user opened this modal to see.
    let localRaw: ArrayBuffer;
    if (localSideMissing) {
      localRaw = new ArrayBuffer(0);
    } else {
      try {
        localRaw = await this.plugin.app.vault.adapter.readBinary(
          this.item.path,
        );
      } catch (e) {
        setComparisonUnavailableOrReason();
        this.plugin.diag.warn("execute", "Conflict detail local read unavailable", {
          path: this.item.path,
          errorKind: getErrorKind(e),
        });
        loadingEl.setText(t("conflictDetail.localReadUnavailable"));
        this.renderActionButtons(t);
        return { kind: "settled" };
      }
    }
    const localWithinTextBudget = localRaw.byteLength <= MAX_TEXT_DIFF_BYTES_PER_SIDE;
    const localContent = localWithinTextBudget ? decodeUtf8(localRaw) : null;

    // ---- Diff (primary content; local preview is hidden — diff shows both sides) ----
    if (this.item.remote) {
      // A known remote size above the text-diff budget cannot yield a line
      // diff, so defer the download to the explicit "check content" action.
      if (
        !shouldAutoLoadRemoteComparison(
          this.item.remote.size,
          MAX_TEXT_DIFF_BYTES_PER_SIDE,
        )
      ) {
        this.renderLargeRemoteSkipped({
          t,
          body,
          loadingEl,
          reasonEl,
          localRaw,
          localContent,
          localSideMissing,
          remote: this.item.remote,
          setSummary,
          setComparisonUnavailableOrReason,
        });
        return { kind: "continue" };
      }

      const diffHeaderEl = body.createEl("h4", {
        text: t("conflictDetail.diffTitle"),
      });

      try {
        const outcome = await this.downloadAndCompareRemote({
          t,
          body,
          loadingEl,
          diffHeaderEl,
          reasonEl,
          localRaw,
          localContent,
          localSideMissing,
          remote: this.item.remote,
          setSummary,
        });
        if (outcome.kind === "settled") return { kind: "settled" };
      } catch (e) {
        setComparisonUnavailableOrReason();
        this.plugin.diag.warn("execute", "Conflict detail remote comparison unavailable", {
          path: this.item.path,
          errorKind: getErrorKind(e),
        });
        loadingEl.remove();
        // Remote content unavailable — show notice + fall back to local preview
        body.createDiv("easy-sync-remote-unavailable").setText(
          t("conflictDetail.remoteComparisonUnavailable"),
        );
        // Show local content as fallback
        if (!localWithinTextBudget) {
          body.createDiv("easy-sync-diff-truncated").setText(
            t("conflictDetail.textDiffByteLimit", {
              limit: formatFileSize(MAX_TEXT_DIFF_BYTES_PER_SIDE),
            }),
          );
        } else if (localContent == null) {
          body.createDiv("easy-sync-binary-notice").setText(
            t("conflictDetail.binaryFile"),
          );
        } else {
          body.createEl("h4", { text: t("conflictDetail.localPreview") });
          this.renderTextPreview(body, localContent, t);
        }
      }
    } else {
      // No remote info — show local content only
      setSummary({ kind: "reason" });
      loadingEl.remove();
      if (!localWithinTextBudget) {
        body.createDiv("easy-sync-diff-truncated").setText(
          t("conflictDetail.textDiffByteLimit", {
            limit: formatFileSize(MAX_TEXT_DIFF_BYTES_PER_SIDE),
          }),
        );
      } else if (localContent == null) {
        body.createDiv("easy-sync-binary-notice").setText(
          t("conflictDetail.binaryFile"),
        );
      } else {
        body.createEl("h4", { text: t("conflictDetail.localPreview") });
        this.renderTextPreview(body, localContent, t);
      }
    }
    return { kind: "continue" };
  }

  /**
   * Fetch the remote side, compare it with the local bytes, and render the
   * line diff or the honest fallback notice. Returns "settled" after the
   * identical case already reconciled the conflict and closed the modal.
   *
   * Shared by the automatic path (known small/unknown size) and the explicit
   * check action that defers an oversized download.
   */
  private async downloadAndCompareRemote(args: {
    t: (key: string, params?: Record<string, string | number>) => string;
    body: HTMLElement;
    loadingEl: HTMLElement;
    diffHeaderEl: HTMLElement;
    reasonEl: HTMLElement;
    localRaw: ArrayBuffer;
    localContent: string | null;
    /** The local side is known absent (remote-only conflict), not unreadable. */
    localSideMissing?: boolean;
    remote: NonNullable<SyncPlanItem["remote"]>;
    setSummary: (evidence: ConflictDetailSummaryEvidence) => void;
  }): Promise<ConflictDetailStageOutcome> {
    const {
      t,
      body,
      loadingEl,
      diffHeaderEl,
      reasonEl,
      localRaw,
      localContent,
      localSideMissing,
      remote,
      setSummary,
    } = args;

    loadingEl.setText(t("conflictDetail.fetchingRemote"));
    const vaultName = this.plugin.app.vault.getName();
    // The resolver consumes only the public active-cloud read port; the
    // WebDAV runtime stays private to the assembly root.
    const remoteDownloader = resolveConflictRemoteDownloader(
      this.plugin,
    );
    if (!remoteDownloader) {
      throw new Error("Active cloud has no content read port for conflict detail");
    }
    const remoteRaw = await remoteDownloader.downloadFile(
      vaultName,
      this.item.path,
      remote.downloadUrl,
      remote.driveId,
      remote.size,
    );
    loadingEl.setText(t("conflictDetail.computingDiff"));
    const contentComparison = await compareContentBuffers(localRaw, remoteRaw);
    // A missing local side is not equal to an empty remote file: "identical"
    // would retire the conflict with a baseline the user never had.
    if (!localSideMissing && contentComparison.status === "equal") {
      // The "comparing" summary above is stale once equality is proven:
      // leave only the identical conclusion, without a diff section.
      reasonEl.remove();
      diffHeaderEl.remove();
      body.createDiv("easy-sync-detail-identical").setText(
        t("conflictDetail.identical"),
      );
      loadingEl.remove();
      await this.plugin.reconcileIdenticalConflict(this.item.path, {
        localHash: contentComparison.localHash,
        localSize: localRaw.byteLength,
        remoteHash: contentComparison.remoteHash,
        remoteSize: remoteRaw.byteLength,
        remoteETag: remote.eTag,
      });
      this.onResolved?.();
      this.close();
      return { kind: "settled" };
    }

    if (
      localRaw.byteLength > MAX_TEXT_DIFF_BYTES_PER_SIDE ||
      remoteRaw.byteLength > MAX_TEXT_DIFF_BYTES_PER_SIDE
    ) {
      setSummary({ kind: "content-different" });
      body.createDiv("easy-sync-diff-truncated").setText(
        t("conflictDetail.textDiffByteLimit", {
          limit: formatFileSize(MAX_TEXT_DIFF_BYTES_PER_SIDE),
        }),
      );
      if (localContent != null) {
        body.createEl("h4", { text: t("conflictDetail.localPreview") });
        this.renderTextPreview(body, localContent, t);
      }
    } else {
      const remoteContent = decodeUtf8(remoteRaw);
      if (localContent == null || remoteContent == null) {
        setSummary({ kind: "content-different" });
        diffHeaderEl.remove();
        body.createDiv("easy-sync-binary-notice").setText(
          t("conflictDetail.binaryFile"),
        );
      } else if (
        contentComparison.decodedTextEqual ||
        sameVisibleText(localContent, remoteContent)
      ) {
        setSummary({ kind: "bytes-different-no-line-diff" });
        body.createDiv("easy-sync-detail-format-difference").setText(
          t("conflictDetail.textSameBytesDifferent"),
        );
      } else {
        const diff = computeDisplayDiff(localContent, remoteContent);
        setSummary({ kind: "text-diff", diff });
        diffHeaderEl.setText(
          diff.complete
            ? t("conflictDetail.diffTitle") +
              ` (${t("conflictDetail.diffAdded", { count: diff.addedCount })}, ${t("conflictDetail.diffRemoved", { count: diff.removedCount })})`
            : t("conflictDetail.diffTitle") +
              ` (${t("conflictDetail.diffRegionsLocated", { count: diff.parts.length })})`,
        );
        renderDisplayDiff(body, diff);
      }
    }
    loadingEl.remove();
    return { kind: "continue" };
  }

  /**
   * Deferred state for a known oversized remote: explain why it was not
   * loaded, show the bounded local preview, and expose one explicit action
   * that runs the same download/compare/render path on demand. The three
   * conflict decisions stay in the fixed footer, so nothing is duplicated.
   */
  private renderLargeRemoteSkipped(args: {
    t: (key: string, params?: Record<string, string | number>) => string;
    body: HTMLElement;
    loadingEl: HTMLElement;
    reasonEl: HTMLElement;
    localRaw: ArrayBuffer;
    localContent: string | null;
    /** The local side is known absent (remote-only conflict), not unreadable. */
    localSideMissing?: boolean;
    remote: NonNullable<SyncPlanItem["remote"]>;
    setSummary: (evidence: ConflictDetailSummaryEvidence) => void;
    setComparisonUnavailableOrReason: () => void;
  }): void {
    const {
      t,
      body,
      loadingEl,
      reasonEl,
      localRaw,
      localContent,
      localSideMissing,
      remote,
      setSummary,
      setComparisonUnavailableOrReason,
    } = args;

    loadingEl.remove();
    const deferredEl = body.createDiv();
    deferredEl.createDiv("easy-sync-diff-truncated").setText(
      t("conflictDetail.largeRemoteSkipped"),
    );

    // The only way to bring the remote side in sits between the notice and the
    // bounded local preview, so the action is visible without scrolling past it.
    const checkButton = deferredEl.createEl("button", {
      text: t("conflictDetail.checkContentEquality"),
    });
    const statusEl = deferredEl.createDiv();
    if (!localSideMissing && localContent != null) {
      deferredEl.createEl("h4", { text: t("conflictDetail.localPreview") });
      this.renderTextPreview(deferredEl, localContent, t);
    }
    const resultEl = body.createDiv();

    checkButton.addEventListener("click", () => {
      if (checkButton.disabled) return;
      checkButton.disabled = true;
      void (async () => {
        const checkLoadingEl = statusEl.createDiv("easy-sync-detail-loading");
        const diffHeaderEl = resultEl.createEl("h4", {
          text: t("conflictDetail.diffTitle"),
        });
        try {
          const outcome = await this.downloadAndCompareRemote({
            t,
            body: resultEl,
            loadingEl: checkLoadingEl,
            diffHeaderEl,
            reasonEl,
            localRaw,
            localContent,
            localSideMissing,
            remote,
            setSummary,
          });
          if (outcome.kind === "settled") return;
          // The rendered result supersedes the deferred notice, action, and
          // preview, so the disabled button cannot linger as a dead control.
          deferredEl.remove();
        } catch (e) {
          setComparisonUnavailableOrReason();
          this.plugin.diag.warn(
            "execute",
            "Conflict detail remote comparison unavailable",
            {
              path: this.item.path,
              errorKind: getErrorKind(e),
            },
          );
          checkLoadingEl.remove();
          diffHeaderEl.remove();
          statusEl.empty();
          statusEl.createDiv("easy-sync-remote-unavailable").setText(
            t("conflictDetail.remoteComparisonUnavailable"),
          );
          // A failed check changed nothing: allow the user to retry.
          checkButton.disabled = false;
        }
      })();
    });
  }

  /** Render the metadata comparison table. Time is context only: the remote
   *  value is the cloud record time, so this view never marks a "newer" side. */
  private renderMetadata(
    t: (key: string, params?: Record<string, string | number>) => string,
  ): void {
    const localMtime = this.item.local?.mtime;
    const remoteMtime = this.item.remote?.mtime;
    const localTime = localMtime !== undefined
      && Number.isFinite(localMtime)
      && localMtime > 0
      ? new Date(localMtime)
      : null;
    const remoteTime = remoteMtime !== undefined
      && Number.isFinite(remoteMtime)
      && remoteMtime > 0
      ? new Date(remoteMtime)
      : null;
    const localTimeText = localTime
      ? this.formatTimestamp(localTime.getTime())
      : null;
    const remoteTimeText = remoteTime
      ? this.formatTimestamp(remoteTime.getTime())
      : null;
    const localSize = this.item.local?.size;
    const remoteSize = this.item.remote?.size;
    const localSizeText = localSize != null ? formatFileSize(localSize) : null;
    const remoteSizeText = remoteSize != null ? formatFileSize(remoteSize) : null;
    this.renderComparisonTable(
      t("conflictDetail.localLabel"),
      t("conflictDetail.remoteLabel"),
      [
        {
          label: t("conflictDetail.time"),
          local: localTimeText ?? "—",
          remote: remoteTimeText ?? "—",
        },
        {
          label: t("conflictDetail.size"),
          local: localSizeText ?? "—",
          remote: remoteSizeText ?? "—",
        },
      ],
    );
  }

  private renderTextPreview(
    container: HTMLElement,
    content: string,
    t: (key: string, params?: Record<string, string | number>) => string,
  ): void {
    const lines = content.split("\n");
    const shown = Math.min(lines.length, MAX_FALLBACK_PREVIEW_LINES);
    if (shown < lines.length) {
      container.createDiv("easy-sync-diff-truncated").setText(
        t("conflictDetail.previewTruncated", { shown, total: lines.length }),
      );
    }
    const preview = container.createDiv("easy-sync-content-preview");
    const pre = preview.createEl("pre");
    pre.createEl("code", { text: lines.slice(0, shown).join("\n") });
  }

  /** Render the bottom action buttons. DOM order: the safe alternative first
   *  (defer, or keep-both when both sides exist), then the two keep-side
   *  choices; phones keep the same row order with equal-width buttons instead
   *  of the host's stacked column. */
  private renderActionButtons(
    t: (key: string, params?: Record<string, string | number>) => string,
  ): void {
    const offerKeepBoth = canOfferConflictKeepBoth({
      hasLocal: Boolean(this.item.local),
      hasRemote: Boolean(this.item.remote),
      twoWay: this.plugin.syncDirection === "two-way",
      excludedPath: isExcludedFromConflictCopyPath(
        this.item.path,
        getConfigDir(this.plugin.app.vault),
        this.plugin.manifest.id,
      ),
      provider: this.plugin.activeCloudReadiness().provider,
      // Cross-path identity conflict: keep-both only retires the tracking
      // identity, so it does not depend on the ordinary copy providers.
      identityMovedTo: Boolean(this.item.identityMovedTo),
    });
    const alternativeAction = offerKeepBoth
      ? {
        label: t("syncView.conflict.keepBoth"),
        onClick: () => {
          void (async () => {
            const remoteSize = this.item.remote?.size;
            if (
              remoteSize != null
              && Number.isFinite(remoteSize)
              && remoteSize > KEEP_BOTH_CONFIRM_BYTES
            ) {
              const confirmed = await new ConfirmModal(
                this.plugin.app,
                t("conflictDetail.keepBothConfirmTitle"),
                t("conflictDetail.keepBothConfirmAction"),
                t("confirm.cancel"),
                {
                  message: t("conflictDetail.keepBothConfirmMessage", {
                    size: formatFileSize(remoteSize),
                  }),
                },
              ).awaitConfirm();
              if (!confirmed) return;
            }
            this.close();
            await this.plugin.resolveConflictKeepBoth(this.item.path);
            this.onResolved?.();
          })();
        },
      }
      : {
        label: t("confirm.defer"),
        onClick: () => {
          this.close();
          void (async () => {
            await this.plugin.dismissConflict(this.item.path);
            this.onResolved?.();
          })();
        },
      };
    const sideStyle = (action: ConflictSideActionPresentation) =>
      action.detailVariant
        ? { variant: action.detailVariant }
        : action.detailClassName
          ? { className: action.detailClassName }
          : {};
    const actionPresentation = resolveConflictActionPresentation({
      hasLocal: Boolean(this.item.local),
      hasRemote: Boolean(this.item.remote),
    });
    this.renderFileComparisonActions([
      alternativeAction,
      {
        label: t(actionPresentation.keepLocal.labelKey),
        ...sideStyle(actionPresentation.keepLocal),
        onClick: () => {
          this.close();
          void (async () => {
            await this.plugin.resolveConflictKeepLocal(this.item.path);
            this.onResolved?.();
          })();
        },
      },
      {
        label: t(actionPresentation.keepRemote.labelKey),
        ...sideStyle(actionPresentation.keepRemote),
        onClick: () => {
          this.close();
          void (async () => {
            await this.plugin.resolveConflictKeepRemote(this.item.path);
            this.onResolved?.();
          })();
        },
      },
    ]);
  }
}

function getErrorKind(error: unknown): string {
  if (error instanceof Error) {
    const typed = error as Error & { type?: unknown; status?: unknown };
    if (typeof typed.type === "string") return `${error.name}:${typed.type}`;
    if (typeof typed.status === "number") return `${error.name}:${typed.status}`;
    return error.name;
  }
  return typeof error;
}
