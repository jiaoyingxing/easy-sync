/**
 * Read-only manual feedback instructions shown when one-click mail is not
 * available (WebDAV, logged out, or no verified OneDrive account). No bottom
 * bar and no action buttons — the host's top-right close X / Esc exits.
 */
import type { App } from "obsidian";
import { EasySyncModal } from "./easy-sync-modal";

type I18nTranslate = (key: string, params?: Record<string, string | number>) => string;

export class FeedbackGuideModal extends EasySyncModal<void> {
  constructor(
    app: App,
    private readonly t: I18nTranslate,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl, t } = this;
    contentEl.empty();
    this.setTitle(t("feedback.guide.title"));
    contentEl.createEl("p", { text: t("feedback.guide.intro") });
    const steps = contentEl.createEl("ol", { cls: "easy-sync-confirm-steps" });
    steps.createEl("li", { text: t("feedback.guide.step1") });
    steps.createEl("li", { text: t("feedback.guide.step2") });
    steps.createEl("li", { text: t("feedback.guide.step3") });
    contentEl.createEl("p", { text: t("feedback.guide.privacy") });
  }
}
