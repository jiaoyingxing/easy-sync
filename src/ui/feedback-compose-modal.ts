/**
 * Compose-and-send feedback email modal.
 *
 * Laid out like the settings-based "同步范围" modal: native `Setting` rows
 * (name + description left, native control right) with the host's dividers,
 * native textarea, native toggle and native button. Only the "问题描述" row
 * stacks its title above a full-width textarea; everything else uses host
 * variables and component styles as-is.
 */
import {
  ExtraButtonComponent,
  Setting,
  type App,
  type ButtonComponent,
  type TextAreaComponent,
  type ToggleComponent,
} from "obsidian";
import {
  addEasySyncFooterButton,
  bindModalKeyboardDismissal,
  bindModalKeyboardInset,
  createEasySyncModalFooter,
  EasySyncModal,
} from "./easy-sync-modal";
import {
  FEEDBACK_MAX_MAIL_ATTACHMENT_BYTES,
} from "../feedback/feedback-mail";
import {
  FEEDBACK_MAX_SCREENSHOTS,
  FeedbackImageError,
  formatFeedbackBytes,
  prepareFeedbackImage,
  type FeedbackImageAttachment,
} from "../feedback/feedback-images";

type I18nTranslate = (key: string, params?: Record<string, string | number>) => string;

export interface FeedbackComposeReport {
  readonly fileName: string;
  readonly bytes: Uint8Array;
}

interface FeedbackComposeDraft {
  readonly message: string;
  /** True only when the report is available and the toggle is on. */
  readonly attachReport: boolean;
  readonly report: FeedbackComposeReport | null;
  readonly screenshots: readonly FeedbackImageAttachment[];
}

export type FeedbackComposeProgressStage = "authorizing" | "sending";

export type FeedbackComposeSendResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

interface FeedbackComposeModalOptions {
  readonly app: App;
  readonly t: I18nTranslate;
  /** The freshly generated report, or null when generation/reading failed. */
  readonly report: FeedbackComposeReport | null;
  /** True when report generation was attempted and failed. */
  readonly reportFailed: boolean;
  readonly send: (
    draft: FeedbackComposeDraft,
    reportProgress: (stage: FeedbackComposeProgressStage) => void,
  ) => Promise<FeedbackComposeSendResult>;
  /** Called when the host closes the modal while a send/consent is in flight. */
  readonly onCancelPending?: () => void;
}

export class FeedbackComposeModal extends EasySyncModal<boolean> {
  private message = "";
  private messageInput: TextAreaComponent | null = null;
  private reportToggle: ToggleComponent | null = null;
  private addScreenshotButton: ButtonComponent | null = null;
  private reportChecked = false;
  private readonly images: FeedbackImageAttachment[] = [];
  private chipsEl: HTMLDivElement | null = null;
  private statusEl: HTMLDivElement | null = null;
  private sendButton: ReturnType<typeof addEasySyncFooterButton> | null = null;
  private cancelButton: ReturnType<typeof addEasySyncFooterButton> | null = null;
  private fileInput: HTMLInputElement | null = null;
  private busy = false;
  private preparing = false;
  private keyboardInsetDispose: (() => void) | null = null;
  private keyboardDispose: (() => void) | null = null;
  private pasteDispose: (() => void) | null = null;

  constructor(private readonly options: FeedbackComposeModalOptions) {
    super(options.app);
  }

  awaitAction(): Promise<boolean> {
    return this.awaitResult();
  }

  onOpen(): void {
    const { contentEl } = this;
    const { report, t } = this.options;
    contentEl.empty();
    this.modalEl.addClass("easy-sync-settings-modal", "easy-sync-feedback-compose-modal");
    this.setTitle(t("feedback.compose.title"));

    const messageSetting = new Setting(contentEl)
      .setName(t("feedback.compose.messageTitle"))
      .addTextArea((textArea) => {
        this.messageInput = textArea;
        textArea.setPlaceholder(t("feedback.compose.placeholder"));
        textArea.inputEl.rows = 4;
        textArea.inputEl.setAttribute("aria-label", t("feedback.compose.messageTitle"));
        textArea.onChange((value) => {
          this.message = value;
          this.updateSendAvailability();
        });
      });
    messageSetting.settingEl.addClass("easy-sync-feedback-message-setting");

    const screenshotsSetting = new Setting(contentEl)
      .setName(t("feedback.compose.screenshotsTitle"))
      .setDesc(t("feedback.compose.screenshotsDesc"))
      .addButton((button) => {
        this.addScreenshotButton = button;
        button
          .setButtonText(t("feedback.compose.addScreenshot"))
          .onClick(() => {
            if (this.isLocked() || this.images.length >= FEEDBACK_MAX_SCREENSHOTS) return;
            this.fileInput?.click();
          });
      });
    this.chipsEl = screenshotsSetting.infoEl.createDiv("easy-sync-exclusion-chips");

    this.reportChecked = report !== null;
    new Setting(contentEl)
      .setName(t("feedback.compose.attachReport"))
      .setDesc(t("feedback.compose.privacyNote"))
      .addToggle((toggle) => {
        this.reportToggle = toggle;
        toggle
          .setValue(this.reportChecked)
          .setDisabled(report === null)
          .onChange((value) => {
            this.reportChecked = value;
            this.updateSendAvailability();
          });
      });

    const status = contentEl.createDiv("easy-sync-webdav-config-status");
    status.setAttribute("aria-live", "polite");
    status.hidden = true;
    this.statusEl = status;
    if (this.options.reportFailed) {
      this.setStatus(t("feedback.compose.error.reportFailed"), true);
    }

    const footer = createEasySyncModalFooter(contentEl, { divided: true });
    const cancel = addEasySyncFooterButton(footer, {
      label: t("confirm.cancel"),
      onClick: () => {
        if (this.isLocked()) return;
        this.settle(false);
      },
    });
    this.cancelButton = cancel;
    const send = addEasySyncFooterButton(footer, {
      label: t("feedback.compose.send"),
      variant: "cta",
      // The returned promise lets the host own mod-loading while sending.
      onClick: () => this.handleSend(),
    });
    this.sendButton = send;

    const fileInput = contentEl.createEl("input");
    fileInput.type = "file";
    fileInput.accept = "image/png,image/jpeg,image/webp";
    fileInput.multiple = true;
    fileInput.hidden = true;
    fileInput.addEventListener("change", () => {
      const files = fileInput.files ? Array.from(fileInput.files) : [];
      fileInput.value = "";
      void this.addFiles(files);
    });
    this.fileInput = fileInput;

    const onPaste = (event: ClipboardEvent): void => {
      const files = event.clipboardData?.files;
      if (!files || files.length === 0) return;
      event.preventDefault();
      void this.addFiles(Array.from(files));
    };
    contentEl.addEventListener("paste", onPaste as EventListener);
    this.pasteDispose = () => contentEl.removeEventListener("paste", onPaste as EventListener);

    this.keyboardInsetDispose = bindModalKeyboardInset(contentEl);
    this.keyboardDispose = bindModalKeyboardDismissal(this);
    this.renderScreenshots();
    this.updateSendAvailability();
  }

  onClose(): void {
    this.keyboardDispose?.();
    this.keyboardDispose = null;
    this.keyboardInsetDispose?.();
    this.keyboardInsetDispose = null;
    this.pasteDispose?.();
    this.pasteDispose = null;
    if (this.busy) {
      this.busy = false;
      this.options.onCancelPending?.();
    }
    this.takePendingResolve()?.(false);
  }

  private isLocked(): boolean {
    return this.busy || this.preparing;
  }

  private updateSendAvailability(): void {
    const locked = this.isLocked();
    const hasContent = this.message.trim().length > 0
      || this.images.length > 0
      || (this.options.report !== null && this.reportChecked);
    this.sendButton?.setDisabled(locked || !hasContent);
    this.cancelButton?.setDisabled(locked);
    this.messageInput?.setDisabled(locked);
    this.reportToggle?.setDisabled(locked || this.options.report === null);
    this.addScreenshotButton?.setDisabled(
      locked || this.images.length >= FEEDBACK_MAX_SCREENSHOTS,
    );
  }

  private setStatus(message: string, isError: boolean): void {
    if (!this.statusEl) return;
    this.statusEl.setText(message);
    this.statusEl.toggleClass("is-error", isError);
    this.statusEl.hidden = message.length === 0;
  }

  private renderScreenshots(): void {
    const container = this.chipsEl;
    if (!container) return;
    container.empty();
    this.images.forEach((image, index) => {
      const chip = container.createDiv("easy-sync-exclusion-chip");
      chip.createSpan({
        cls: "easy-sync-exclusion-chip-label",
        text: this.options.t("feedback.compose.screenshotChip", {
          name: image.name,
          size: formatFeedbackBytes(image.bytes.byteLength),
        }),
      });
      const removeLabel = this.options.t("feedback.compose.removeScreenshot");
      const remove = new ExtraButtonComponent(chip)
        .setIcon("x")
        .setTooltip(removeLabel)
        .onClick(() => {
          if (this.isLocked()) return;
          this.images.splice(index, 1);
          this.renderScreenshots();
          this.updateSendAvailability();
        });
      remove.extraSettingsEl.addClass("easy-sync-exclusion-chip-remove");
      remove.extraSettingsEl.setAttribute("aria-label", removeLabel);
    });
  }

  private imageErrorCopy(error: unknown): string {
    const { t } = this.options;
    if (error instanceof FeedbackImageError) {
      if (error.kind === "unsupported") return t("feedback.compose.error.unsupportedImage");
      if (error.kind === "tooLarge") return t("feedback.compose.error.imageTooLarge");
      return t("feedback.compose.error.imageProcessFailed");
    }
    return t("feedback.compose.error.imageProcessFailed");
  }

  private async addFiles(files: readonly File[]): Promise<void> {
    if (files.length === 0 || this.isLocked()) return;
    const remaining = FEEDBACK_MAX_SCREENSHOTS - this.images.length;
    if (remaining <= 0) {
      this.setStatus(
        this.options.t("feedback.compose.error.tooManyScreenshots", {
          count: FEEDBACK_MAX_SCREENSHOTS,
        }),
        true,
      );
      return;
    }
    const accepted = files.slice(0, remaining);
    if (files.length > remaining) {
      this.setStatus(
        this.options.t("feedback.compose.error.tooManyScreenshots", {
          count: FEEDBACK_MAX_SCREENSHOTS,
        }),
        true,
      );
    }
    this.preparing = true;
    this.updateSendAvailability();
    try {
      for (const file of accepted) {
        try {
          const image = await prepareFeedbackImage(file);
          if (this.images.length >= FEEDBACK_MAX_SCREENSHOTS) break;
          this.images.push(image);
        } catch (error) {
          this.setStatus(this.imageErrorCopy(error), true);
          break;
        }
      }
    } finally {
      this.preparing = false;
      this.renderScreenshots();
      this.updateSendAvailability();
    }
  }

  private async handleSend(): Promise<void> {
    if (this.isLocked()) return;
    const { options } = this;
    const { t } = options;
    const message = this.message;
    const screenshots = [...this.images];
    const attachReport = options.report !== null && this.reportChecked;
    const report = attachReport ? options.report : null;
    if (message.trim().length === 0 && screenshots.length === 0 && report === null) return;

    const totalBytes = (report?.bytes.byteLength ?? 0)
      + screenshots.reduce((sum, image) => sum + image.bytes.byteLength, 0);
    if (totalBytes > FEEDBACK_MAX_MAIL_ATTACHMENT_BYTES) {
      this.setStatus(t("feedback.compose.error.payloadTooLarge"), true);
      return;
    }

    this.busy = true;
    this.setStatus(t("feedback.compose.status.sending"), false);
    this.updateSendAvailability();
    this.sendButton?.buttonEl.classList.add("mod-loading");
    try {
      const result = await options.send(
        { message, attachReport, report, screenshots },
        (stage) => {
          if (!this.busy) return;
          this.setStatus(
            t(stage === "authorizing"
              ? "feedback.compose.status.authorizing"
              : "feedback.compose.status.sending"),
            false,
          );
        },
      );
      if (result.ok) {
        this.busy = false;
        this.sendButton?.buttonEl.classList.remove("mod-loading");
        this.settle(true);
        return;
      }
      this.setStatus(result.message, true);
    } catch {
      this.setStatus(t("feedback.compose.error.failed", {
        reason: t("feedback.compose.error.reason.unknown"),
      }), true);
    } finally {
      this.busy = false;
      this.sendButton?.buttonEl.classList.remove("mod-loading");
      this.updateSendAvailability();
    }
  }
}
