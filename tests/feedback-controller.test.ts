import { describe, expect, it } from "vitest";
import {
  feedbackMailFailureMessage,
  formatFeedbackMailTime,
  isFeedbackMailAvailable,
  type FeedbackFlowHost,
} from "../src/ui/feedback-controller";
import { FeedbackMailError } from "../src/feedback/feedback-mail";
import { getSettingsFooterLinks } from "../src/ui/settings/footer";
import { I18n } from "../src/i18n";

const T = (key: string): string => key;

function host(overrides: Partial<{
  provider: "onedrive" | "webdav";
  loggedIn: boolean;
  accountId: string;
  auth: FeedbackFlowHost["auth"];
}> = {}): FeedbackFlowHost {
  const provider = overrides.provider ?? "onedrive";
  const auth = overrides.auth !== undefined
    ? overrides.auth
    : {
      hasMailSendScope: false,
      authState: {
        isLoggedIn: overrides.loggedIn ?? true,
        accountId: overrides.accountId ?? "account-1",
      },
      requestMailSendScope: async () => undefined,
      cancelMailSendScope: () => undefined,
      getAccessToken: async () => "token",
    };
  return {
    app: {} as never,
    i18n: { t: T },
    auth,
    diag: { warn: () => undefined },
    manifest: { version: "1.0.0" },
    activeCloudReadiness: () => ({ provider }),
    generateDiagnosticReport: async () => "report.md",
  };
}

describe("feedback mail availability", () => {
  it("requires the OneDrive provider with a verified logged-in account", () => {
    expect(isFeedbackMailAvailable(host())).toBe(true);
    expect(isFeedbackMailAvailable(host({ provider: "webdav" }))).toBe(false);
    expect(isFeedbackMailAvailable(host({ loggedIn: false }))).toBe(false);
    expect(isFeedbackMailAvailable(host({ accountId: "" }))).toBe(false);
    expect(isFeedbackMailAvailable(host({ auth: null }))).toBe(false);
  });
});

describe("feedback mail error copy mapping", () => {
  it("maps mailbox, rate-limit, payload and unknown-result failures to distinct keys", () => {
    expect(feedbackMailFailureMessage(
      new FeedbackMailError("mailbox", "x"),
      T,
      true,
    )).toBe("feedback.compose.error.mailbox");
    expect(feedbackMailFailureMessage(
      new FeedbackMailError("mailbox", "x"),
      T,
      false,
    )).toBe("feedback.compose.error.mailboxNoReport");
    expect(feedbackMailFailureMessage(
      new FeedbackMailError("rateLimited", "x"),
      T,
      true,
    )).toBe("feedback.compose.error.rateLimited");
    expect(feedbackMailFailureMessage(
      new FeedbackMailError("payloadTooLarge", "x"),
      T,
      true,
    )).toBe("feedback.compose.error.payloadTooLarge");
    expect(feedbackMailFailureMessage(
      new FeedbackMailError("network", "x", { outcomeUnknown: true }),
      T,
      true,
    )).toBe("feedback.compose.error.unknownResult");
    expect(feedbackMailFailureMessage(
      new FeedbackMailError("server", "x", { outcomeUnknown: true }),
      T,
      true,
    )).toBe("feedback.compose.error.unknownResult");
  });

  it("uses the with/without-report generic failure while keeping a localized reason", () => {
    expect(feedbackMailFailureMessage(
      new FeedbackMailError("invalidRequest", "bad request", { status: 400 }),
      T,
      true,
    )).toBe("feedback.compose.error.failedWithReport");
    expect(feedbackMailFailureMessage(
      new Error("boom"),
      T,
      false,
    )).toBe("feedback.compose.error.failed");
  });
});

describe("feedback mail subject", () => {
  it("formats the local send time to the minute", () => {
    expect(formatFeedbackMailTime(new Date(2026, 11, 29, 21, 5))).toBe(
      "2026-12-29 21:05",
    );
  });

  it("includes the send date and version in both locales", () => {
    const params = { version: "1.8.8", date: "2026-12-29 21:05" };
    expect(new I18n("zh-cn").t("feedback.mail.subject", params)).toBe(
      "[EasySync] 反馈 2026-12-29 21:05（v1.8.8）",
    );
    expect(new I18n("en").t("feedback.mail.subject", params)).toBe(
      "[EasySync] Feedback 2026-12-29 21:05 (v1.8.8)",
    );
  });
});

describe("settings footer feedback action", () => {
  it("tags the feedback link as an in-app modal action while keeping its fallback URL", () => {
    const links = getSettingsFooterLinks(T, "zh-cn");
    const feedback = links.find((link) => link.label === "settings.footer.feedback");
    expect(feedback?.action).toBe("feedback");
    expect(feedback?.url).toContain("/issues/new");
  });
});
