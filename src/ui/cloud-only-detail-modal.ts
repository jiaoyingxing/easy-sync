/**
 * 「仅云端」文件的详情卡。
 *
 * 设计文档 §2.3 定案：单击虚拟行**不下载**，先弹这张卡。原因是单击即下载会
 * 误触，而误触的代价是实打实的流量——一个 500 MB 的视频不该因为手指抖一下就
 * 开始传输。卡片给出足够判断的信息（大小、云端版本、状态），下载是卡上的一个
 * 明确动作。
 *
 * 大文件仍要二次确认：卡片上的「下载」在超过阈值时再问一次，因为
 * 「我要看这个文件」和「我现在要花 500 MB 流量」是两件事。
 */

import { type App, setIcon } from "obsidian";
import { cloudOnlyDownloadSizeTier } from "../sync/cloud-only-eviction";
import {
  addEasySyncFooterButton,
  createEasySyncModalFooter,
  EasySyncModal,
} from "./easy-sync-modal";
import type { I18nFn } from "./confirm-modal";

interface CloudOnlyDetailFacts {
  path: string;
  size: number;
  /**
   * Preformatted cloud modification time, when a live remote entry exists.
   * The caller formats it so the card follows the plugin language instead of
   * the host locale.
   */
  remoteTimeLabel?: string;
  /** Referencing notes, when the caller could count them. */
  referenceCount?: number;
  providerLabel: string;
  /** The committed remote index says the cloud copy no longer exists. */
  missing?: boolean;
  /** Why the row is outside the sync scope; downloading still works, but the
   *  restored file stays out of sync. Folder exclusion wins over size. */
  scopeExclusion?: "folder" | "size";
}

interface CloudOnlyDetailChoice {
  action: "download" | "remove" | "cancel";
}

export class CloudOnlyDetailModal extends EasySyncModal<CloudOnlyDetailChoice> {
  constructor(
    app: App,
    private facts: CloudOnlyDetailFacts,
    private t: I18nFn,
  ) {
    super(app);
  }

  /** Open and resolve with the user's choice; closing resolves as cancel. */
  awaitChoice(): Promise<CloudOnlyDetailChoice> {
    return this.awaitResult();
  }

  /**
   * One card per file at a time.
   *
   * The primary defect was upstream (a row's click handler was re-registered on
   * every re-render, so one click fired N times). This is the second layer: if
   * anything ever fires twice again, the user sees one card, not a stack of
   * identical ones. Same file → reject; another file → close the old, show the
   * new, which is the house rule for detail-family modals.
   *
   * A rejected open must not leave the caller's promise pending forever, so it
   * settles as cancel.
   */
  override open(): void {
    if (!this.takeOverSingleInstance(this.facts.path, { replace: true })) {
      this.takePendingResolve()?.({ action: "cancel" });
      return;
    }
    super.open();
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    // Compatibility marker for the Android 1.15.0 destructive-button fallback:
    // the shared rule targets prompt modals, and this card's remove-record
    // button is the tinted destructive tier when the cloud copy is missing.
    this.modalEl.addClass("easy-sync-prompt-modal");
    this.setTitle(this.t("cloudOnly.detail.title"));

    const name = this.facts.path.slice(this.facts.path.lastIndexOf("/") + 1);
    const nameEl = contentEl.createDiv("easy-sync-cloud-only-detail-name");
    nameEl.setText(name);

    const list = contentEl.createDiv("easy-sync-cloud-only-detail-list");
    this.addRow(list, "folder", this.t("cloudOnly.detail.path"), this.facts.path);
    // The size is the one fact a person needs before deciding whether to pull a
    // large file back; it carries the highlight, and nothing else is added.
    const sizeTier = cloudOnlyDownloadSizeTier(this.facts.size);
    this.addRow(
      list,
      "hard-drive",
      this.t("cloudOnly.detail.size"),
      formatBytes(this.facts.size),
      sizeTier === "very-large"
        ? "is-very-large"
        : sizeTier === "large"
          ? "is-large"
          : undefined,
    );
    // The cloud time is the file's own remote mtime, supplied preformatted by
    // the caller. A record whose cloud copy is gone has no such fact, so the
    // row stays absent rather than showing when we last looked at the cloud.
    if (this.facts.remoteTimeLabel !== undefined) {
      this.addRow(
        list,
        "clock",
        this.t("cloudOnly.detail.remoteTime"),
        this.facts.remoteTimeLabel,
      );
    }
    // An unknown count is stated as unknown rather than shown as 0: "no other
    // note uses this" is a claim the cache cannot always support.
    this.addRow(
      list,
      "link",
      this.t("cloudOnly.detail.references"),
      this.facts.referenceCount === undefined
        ? this.t("cloudOnly.detail.referencesUnknown")
        : String(this.facts.referenceCount),
    );
    this.addRow(
      list,
      "cloud",
      this.t("cloudOnly.detail.status"),
      this.t(
        this.facts.missing
          ? "cloudOnly.detail.statusCloudMissing"
          : "cloudOnly.detail.statusCloudOnly",
      ),
    );
    this.addRow(
      list,
      "server",
      this.t("cloudOnly.detail.provider"),
      this.facts.providerLabel,
    );
    if (this.facts.missing) {
      // Say what the absence means, and where the file can still be: the
      // placeholder is the last trace this device has.
      const hint = contentEl.createDiv("easy-sync-cloud-only-detail-hint");
      hint.setText(
        this.t("cloudOnly.detail.missingHint", {
          provider: this.facts.providerLabel,
        }),
      );
    } else if (this.facts.scopeExclusion === "folder") {
      // Same muted hint slot as the missing state: reason plus the consequence
      // of the only action this card offers. No new row, icon or warning box.
      const hint = contentEl.createDiv("easy-sync-cloud-only-detail-hint");
      hint.setText(this.t("cloudOnly.detail.scopeExcludedHint"));
    } else if (this.facts.scopeExclusion === "size") {
      const hint = contentEl.createDiv("easy-sync-cloud-only-detail-hint");
      hint.setText(this.t("cloudOnly.detail.sizeExcludedHint"));
    }

    const footer = createEasySyncModalFooter(contentEl);
    addEasySyncFooterButton(footer, {
      label: this.t("cloudOnly.detail.cancel"),
      onClick: () => this.settle({ action: "cancel" }),
    });
    if (this.facts.missing) {
      // No download is offered: the bytes are gone. Removing the placeholder
      // is the only action, and the caller verifies the cloud absence live
      // before dropping the record.
      addEasySyncFooterButton(footer, {
        label: this.t("cloudOnly.detail.removeRecord"),
        variant: "destructive",
        onClick: () => this.settle({ action: "remove" }),
      });
      return;
    }
    addEasySyncFooterButton(footer, {
      label: this.t("cloudOnly.detail.download"),
      variant: "cta",
      onClick: () => this.settle({ action: "download" }),
    });
  }

  onClose(): void {
    this.contentEl.empty();
    this.releaseSingleInstance();
    // Closing without a choice is a cancel; `settle` already nulled the
    // resolver on a real choice, so this cannot overwrite one.
    this.settlePendingAsCancel();
  }

  private settlePendingAsCancel(): void {
    const resolve = this.takePendingResolve();
    resolve?.({ action: "cancel" });
  }

  private addRow(
    parent: HTMLElement,
    icon: string,
    label: string,
    value: string,
    valueClass?: string,
  ): void {
    const row = parent.createDiv("easy-sync-cloud-only-detail-row");
    const iconEl = row.createSpan("easy-sync-cloud-only-detail-icon");
    setIcon(iconEl, icon);
    row.createSpan({
      cls: "easy-sync-cloud-only-detail-label",
      text: label,
    });
    row.createSpan({
      cls: valueClass
        ? `easy-sync-cloud-only-detail-value ${valueClass}`
        : "easy-sync-cloud-only-detail-value",
      text: value,
    });
  }
}

/** Size in the unit a person would say out loud. */
function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "?";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}
