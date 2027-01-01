/**
 * Feedback chooser opened from the sidebar toolbar or the settings footer's
 * "Feedback" entry.
 * Shape and option rows follow the login-method chooser (same shared
 * `buildOptionButton` rows, no footer): the three rows are the exits.
 */
import type { App } from "obsidian";
import { EasySyncModal } from "./easy-sync-modal";

type I18nTranslate = (key: string, params?: Record<string, string | number>) => string;

type FeedbackChoiceAction = "mail" | "issue" | "dm" | "dismiss";

export class FeedbackChoiceModal extends EasySyncModal<FeedbackChoiceAction> {
  constructor(
    app: App,
    private readonly t: I18nTranslate,
    private readonly mailAvailable: boolean,
  ) {
    super(app);
  }

  awaitAction(): Promise<FeedbackChoiceAction> {
    return this.awaitResult();
  }

  onOpen(): void {
    const { contentEl, t } = this;
    contentEl.empty();
    contentEl.addClass("easy-sync-auth-method-modal");
    this.setTitle(t("feedback.choice.title"));

    const options: Array<{
      action: Exclude<FeedbackChoiceAction, "dismiss">;
      title: string;
      description: string;
    }> = [
      this.mailAvailable
        ? {
          action: "mail",
          title: t("feedback.choice.mail.title"),
          description: t("feedback.choice.mail.desc"),
        }
        : {
          action: "mail",
          title: t("feedback.choice.mailManual.title"),
          description: t("feedback.choice.mailManual.desc"),
        },
      {
        action: "issue",
        title: t("feedback.choice.issue.title"),
        description: t("feedback.choice.issue.desc"),
      },
      {
        action: "dm",
        title: t("feedback.choice.dm.title"),
        description: t("feedback.choice.dm.desc"),
      },
    ];

    for (const option of options) {
      const button = this.buildOptionButton({
        title: option.title,
        description: option.description,
      });
      button.addEventListener("click", () => {
        this.settle(option.action);
      });
      contentEl.appendChild(button);
    }
  }

  override onClose(): void {
    this.takePendingResolve()?.("dismiss");
  }
}
