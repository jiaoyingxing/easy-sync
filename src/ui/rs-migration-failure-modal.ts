/**
 * RsMigrationFailureModal — fail-closed exit of the Remotely Save adoption
 * (carrier plan §11.1 幕6): OneDrive refused the move/copy, nothing changed,
 * and the user gets real exits — retry later (aborts this round, the adoption
 * choice survives) or a plain fresh sync (closes the adoption window).
 *
 * The destination-not-empty variant is persistent rather than transient (and
 * is normally refused by the pre-check before the offer), so it omits
 * `retryLabel`: the fresh sync takes the CTA slot and no doomed retry is
 * offered.
 */
import { type App } from "obsidian";
import {
  addEasySyncFooterButton,
  createEasySyncModalFooter,
  EasySyncModal,
} from "./easy-sync-modal";

type RsMigrationFailureResult =
  | { action: "retry" }
  | { action: "fresh-sync" }
  | { action: "dismiss" };

interface RsMigrationFailureViews {
  title: string;
  body: string;
  /** Omitted by the persistent destination-not-empty variant. */
  retryLabel?: string;
  freshLabel: string;
}

export class RsMigrationFailureModal extends EasySyncModal<RsMigrationFailureResult> {
  constructor(
    app: App,
    private views: RsMigrationFailureViews,
  ) {
    super(app);
  }

  awaitAction(): Promise<RsMigrationFailureResult> {
    return this.awaitResult();
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    // 纯提示框：正文即全部内容，正文放大走 styles.css 白名单。
    this.modalEl.addClass("easy-sync-prompt-modal");
    this.setTitle(this.views.title);

    contentEl.createEl("p", {
      text: this.views.body,
      cls: "setting-item-description",
    });

    // DOM order: secondary exits first, primary last — phones show the
    // primary on top via the host's column-reverse. Without a retry (the
    // persistent destination-not-empty variant), the fresh sync becomes the
    // primary action instead of the doomed retry.
    const retryLabel = this.views.retryLabel;
    const btnRow = createEasySyncModalFooter(contentEl);
    addEasySyncFooterButton(btnRow, {
      label: this.views.freshLabel,
      variant: retryLabel === undefined ? "cta" : "plain",
      onClick: () => {
        this.settle({ action: "fresh-sync" });
      },
    });
    if (retryLabel !== undefined) {
      addEasySyncFooterButton(btnRow, {
        label: retryLabel,
        variant: "cta",
        onClick: () => {
          this.settle({ action: "retry" });
        },
      });
    }
  }

  override onClose(): void {
    this.takePendingResolve()?.({ action: "dismiss" });
  }
}
