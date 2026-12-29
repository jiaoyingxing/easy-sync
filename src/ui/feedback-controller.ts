/**
 * Feedback flow controller: sidebar toolbar / settings footer entry →
 * three-way chooser → email compose (report + screenshots) or manual guide,
 * or the existing GitHub issue / Xiaohongshu links. Host access is a narrow
 * port so this module doesn't depend on the plugin assembly root type.
 */
import { Notice, type App } from "obsidian";
import {
  FeedbackMailError,
  sendFeedbackMail,
  type FeedbackMailAttachment,
} from "../feedback/feedback-mail";
import { AuthErrorType, type AuthError } from "../auth/types";
import { GITHUB_ISSUES_URL, XHS_URL } from "./settings/links";
import { FeedbackChoiceModal } from "./feedback-choice-modal";
import { FeedbackGuideModal } from "./feedback-guide-modal";
import {
  FeedbackComposeModal,
  type FeedbackComposeProgressStage,
  type FeedbackComposeReport,
  type FeedbackComposeSendResult,
} from "./feedback-compose-modal";

type I18nTranslate = (key: string, params?: Record<string, string | number>) => string;

interface FeedbackAuthPort {
  readonly hasMailSendScope: boolean;
  readonly authState: {
    readonly isLoggedIn: boolean;
    readonly accountId: string;
  };
  requestMailSendScope(): Promise<void>;
  cancelMailSendScope(): void;
  getAccessToken(): Promise<string>;
}

export interface FeedbackFlowHost {
  readonly app: App;
  readonly i18n: {
    t(key: string, params?: Record<string, string | number>): string;
  };
  readonly auth: FeedbackAuthPort | null;
  readonly diag: {
    warn(category: string, message: string, data?: unknown): void;
  };
  readonly manifest: {
    readonly version: string;
  };
  activeCloudReadiness(): { provider: "onedrive" | "webdav" };
  generateDiagnosticReport(resetSnapshot?: boolean): Promise<string | undefined>;
}

let chooserOpen = false;
let composeFlowOpen = false;

/** One-click feedback mail is available only on the active OneDrive cloud
 *  with a verified Microsoft account. Everything else falls back to the
 *  manual guide (WebDAV users have no Microsoft mail grant to use). */
export function isFeedbackMailAvailable(host: FeedbackFlowHost): boolean {
  const auth = host.auth;
  return host.activeCloudReadiness().provider === "onedrive"
    && auth !== null
    && auth.authState.isLoggedIn
    && auth.authState.accountId !== "";
}

function describeMailError(error: unknown): Record<string, unknown> {
  if (error instanceof FeedbackMailError) {
    return {
      kind: error.kind,
      status: error.options.status ?? null,
      code: error.options.code ?? null,
      outcomeUnknown: error.options.outcomeUnknown === true,
    };
  }
  if (error instanceof Error) {
    return { name: error.name, message: error.message.slice(0, 200) };
  }
  return { message: String(error).slice(0, 200) };
}

function describeAuthFailure(error: unknown): Record<string, unknown> {
  const typed = error as Partial<AuthError> & { name?: string; message?: string };
  return {
    name: typed?.name ?? "Error",
    type: typed?.type ?? null,
    message: typeof typed?.message === "string" ? typed.message.slice(0, 200) : "",
  };
}

/** Localized copy for a Graph send failure. Kept exported for direct tests. */
export function feedbackMailFailureMessage(
  error: unknown,
  t: I18nTranslate,
  hasReport: boolean,
): string {
  if (error instanceof FeedbackMailError) {
    switch (error.kind) {
      case "mailbox":
        return t(hasReport
          ? "feedback.compose.error.mailbox"
          : "feedback.compose.error.mailboxNoReport");
      case "payloadTooLarge":
        return t("feedback.compose.error.payloadTooLarge");
      case "rateLimited":
        return t("feedback.compose.error.rateLimited");
      case "network":
        return t("feedback.compose.error.unknownResult");
      case "server":
        return t("feedback.compose.error.unknownResult");
      case "invalidRequest":
        return t(hasReport
          ? "feedback.compose.error.failedWithReport"
          : "feedback.compose.error.failed", {
          reason: t("feedback.compose.error.reason.invalidRequest"),
        });
      case "auth":
        return t(hasReport
          ? "feedback.compose.error.failedWithReport"
          : "feedback.compose.error.failed", {
          reason: t("feedback.compose.error.reason.auth"),
        });
      default:
        return t(hasReport
          ? "feedback.compose.error.failedWithReport"
          : "feedback.compose.error.failed", {
          reason: t("feedback.compose.error.reason.unknown"),
        });
    }
  }
  return t(hasReport
    ? "feedback.compose.error.failedWithReport"
    : "feedback.compose.error.failed", {
    reason: t("feedback.compose.error.reason.unknown"),
  });
}

function authFailureMessage(
  error: unknown,
  t: I18nTranslate,
  hasReport: boolean,
): string {
  const type = (error as Partial<AuthError> | null)?.type;
  const reason = type === AuthErrorType.NetworkError
    ? t("feedback.compose.error.reason.network")
    : t("feedback.compose.error.reason.auth");
  return t(hasReport
    ? "feedback.compose.error.failedWithReport"
    : "feedback.compose.error.failed", { reason });
}

/** Local send-time stamp in `YYYY-MM-DD HH:mm` used in the feedback subject. */
export function formatFeedbackMailTime(date: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Open the three-way feedback chooser from the toolbar or settings footer. */
export function openFeedbackFlow(host: FeedbackFlowHost): void {
  if (chooserOpen) return;
  chooserOpen = true;
  const t: I18nTranslate = (key, params) => host.i18n.t(key, params);
  const mailAvailable = isFeedbackMailAvailable(host);
  void new FeedbackChoiceModal(host.app, t, mailAvailable).awaitAction()
    .then((choice) => {
      if (choice === "issue") {
        window.open(GITHUB_ISSUES_URL, "_blank", "noopener,noreferrer");
        return;
      }
      if (choice === "dm") {
        window.open(XHS_URL, "_blank", "noopener,noreferrer");
        return;
      }
      if (choice !== "mail") return;
      if (mailAvailable) {
        void openComposeFlow(host, t);
      } else {
        new FeedbackGuideModal(host.app, t).open();
      }
    })
    .catch((error) => {
      host.diag.warn("feedback", "feedback chooser failed", describeAuthFailure(error));
    })
    .finally(() => {
      chooserOpen = false;
    });
}

async function generateReportAttachment(
  host: FeedbackFlowHost,
): Promise<{ report: FeedbackComposeReport | null; failed: boolean }> {
  try {
    const fileName = await host.generateDiagnosticReport();
    if (!fileName) return { report: null, failed: true };
    try {
      const buffer = await host.app.vault.adapter.readBinary(fileName);
      return {
        report: { fileName, bytes: new Uint8Array(buffer) },
        failed: false,
      };
    } catch (error) {
      host.diag.warn("feedback", "feedback report could not be read", {
        fileName,
        error: describeAuthFailure(error),
      });
      return { report: null, failed: true };
    }
  } catch (error) {
    host.diag.warn("feedback", "feedback report generation failed", describeAuthFailure(error));
    return { report: null, failed: true };
  }
}

async function openComposeFlow(host: FeedbackFlowHost, t: I18nTranslate): Promise<void> {
  if (composeFlowOpen) return;
  if (!isFeedbackMailAvailable(host)) {
    new FeedbackGuideModal(host.app, t).open();
    return;
  }
  composeFlowOpen = true;
  try {
    const { report, failed } = await generateReportAttachment(host);
    const hasReport = report !== null;
    const send = async (
      draft: {
        message: string;
        attachReport: boolean;
        report: FeedbackComposeReport | null;
        screenshots: readonly { name: string; mime: string; bytes: Uint8Array }[];
      },
      reportProgress: (stage: FeedbackComposeProgressStage) => void,
    ): Promise<FeedbackComposeSendResult> => {
      const auth = host.auth;
      if (!auth) {
        return { ok: false, message: t("feedback.compose.error.authorization") };
      }
      if (!auth.hasMailSendScope) {
        reportProgress("authorizing");
        try {
          await auth.requestMailSendScope();
        } catch (error) {
          host.diag.warn("feedback", "feedback mail authorization failed", describeAuthFailure(error));
          return { ok: false, message: t("feedback.compose.error.authorization") };
        }
      }
      reportProgress("sending");
      let accessToken: string;
      try {
        accessToken = await auth.getAccessToken();
      } catch (error) {
        host.diag.warn("feedback", "feedback mail token unavailable", describeAuthFailure(error));
        return { ok: false, message: authFailureMessage(error, t, hasReport) };
      }
      const attachments: FeedbackMailAttachment[] = [];
      if (draft.attachReport && draft.report) {
        attachments.push({
          name: draft.report.fileName,
          contentType: "text/markdown",
          bytes: draft.report.bytes,
        });
      }
      for (const image of draft.screenshots) {
        attachments.push({
          name: image.name,
          contentType: image.mime,
          bytes: image.bytes,
        });
      }
      try {
        await sendFeedbackMail({
          accessToken,
          subject: t("feedback.mail.subject", {
            version: host.manifest.version,
            date: formatFeedbackMailTime(),
          }),
          bodyText: draft.message,
          attachments,
        });
        return { ok: true };
      } catch (error) {
        host.diag.warn("feedback", "feedback mail send failed", describeMailError(error));
        return { ok: false, message: feedbackMailFailureMessage(error, t, hasReport) };
      }
    };

    const modal = new FeedbackComposeModal({
      app: host.app,
      t,
      report,
      reportFailed: failed,
      send,
      onCancelPending: () => host.auth?.cancelMailSendScope(),
    });
    const sent = await modal.awaitAction();
    if (sent) {
      new Notice(t("feedback.notice.sent"));
    }
  } finally {
    composeFlowOpen = false;
  }
}
