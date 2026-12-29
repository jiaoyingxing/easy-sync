import { afterEach, describe, expect, it, vi } from "vitest";
import * as obsidian from "obsidian";
import {
  FEEDBACK_AUTHOR_EMAIL,
  FEEDBACK_MAX_MAIL_ATTACHMENT_BYTES,
  FeedbackMailError,
  bytesToBase64,
  feedbackAttachmentsTotalBytes,
  sendFeedbackMail,
  utf8Bytes,
} from "../src/feedback/feedback-mail";

describe("feedback mail transport", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("encodes bytes and UTF-8 text without Node Buffer", () => {
    expect(bytesToBase64(new Uint8Array([72, 101, 108, 108, 111]))).toBe("SGVsbG8=");
    expect(bytesToBase64(new Uint8Array([0, 255, 1]))).toBe("AP8B");
    expect(new TextDecoder().decode(utf8Bytes("反馈 report"))).toBe("反馈 report");
  });

  it("sums attachment bytes and sends the Graph sendMail payload with attachments", async () => {
    const request = vi.spyOn(obsidian, "requestUrl").mockResolvedValue({
      status: 202,
      headers: {},
      json: null,
    });
    const report = utf8Bytes("# Report");
    const shot = new Uint8Array([1, 2, 3]);
    expect(feedbackAttachmentsTotalBytes([
      { bytes: report },
      { bytes: shot },
    ])).toBe(report.byteLength + 3);

    await sendFeedbackMail({
      accessToken: "access-token",
      subject: "EasySync feedback",
      bodyText: "broken sync",
      attachments: [
        { name: "report.md", contentType: "text/markdown", bytes: report },
        { name: "shot.png", contentType: "image/png", bytes: shot },
      ],
    });

    expect(request).toHaveBeenCalledTimes(1);
    const call = request.mock.calls[0][0];
    expect(call.url).toBe("https://graph.microsoft.com/v1.0/me/sendMail");
    expect(call.method).toBe("POST");
    expect(call.headers).toMatchObject({
      Authorization: "Bearer access-token",
      "Content-Type": "application/json",
    });
    const body = JSON.parse(String(call.body)) as {
      saveToSentItems: boolean;
      message: {
        subject: string;
        body: { contentType: string; content: string };
        toRecipients: Array<{ emailAddress: { address: string } }>;
        attachments: Array<{
          "@odata.type": string;
          name: string;
          contentType: string;
          contentBytes: string;
        }>;
      };
    };
    expect(body.saveToSentItems).toBe(false);
    expect(body.message.subject).toBe("EasySync feedback");
    expect(body.message.body).toEqual({ contentType: "Text", content: "broken sync" });
    expect(body.message.toRecipients[0].emailAddress.address).toBe(FEEDBACK_AUTHOR_EMAIL);
    expect(body.message.attachments).toHaveLength(2);
    expect(body.message.attachments[0]).toMatchObject({
      "@odata.type": "#microsoft.graph.fileAttachment",
      name: "report.md",
      contentType: "text/markdown",
      contentBytes: bytesToBase64(report),
    });
    expect(body.message.attachments[1].contentBytes).toBe("AQID");
  });

  it("accepts a 202 response whose lazy json getter throws on an empty body", async () => {
    vi.spyOn(obsidian, "requestUrl").mockResolvedValue({
      status: 202,
      headers: {},
      get json(): unknown {
        throw new SyntaxError("Unexpected end of JSON input");
      },
    } as never);
    await expect(sendFeedbackMail({
      accessToken: "token",
      subject: "s",
      bodyText: "b",
      attachments: [],
    })).resolves.toBeUndefined();
  });

  it("classifies a malformed non-2xx json body by status instead of throwing", async () => {
    vi.spyOn(obsidian, "requestUrl").mockResolvedValue({
      status: 500,
      headers: {},
      get json(): unknown {
        throw new SyntaxError("Unexpected end of JSON input");
      },
    } as never);
    await expect(sendFeedbackMail({
      accessToken: "token",
      subject: "s",
      bodyText: "b",
      attachments: [],
    })).rejects.toMatchObject({ kind: "server", options: { outcomeUnknown: true } });
  });

  it("rejects an oversized attachment set before any request", async () => {
    const request = vi.spyOn(obsidian, "requestUrl");
    await expect(sendFeedbackMail({
      accessToken: "token",
      subject: "s",
      bodyText: "b",
      attachments: [{
        name: "huge.bin",
        contentType: "application/octet-stream",
        bytes: new Uint8Array(FEEDBACK_MAX_MAIL_ATTACHMENT_BYTES + 1),
      }],
    })).rejects.toMatchObject({ kind: "payloadTooLarge" });
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    [401, {}, "auth"],
    [403, { error: { code: "ErrorAccessDenied", message: "denied" } }, "auth"],
    [404, { error: { code: "MailboxNotEnabledForRESTAPI", message: "no mailbox" } }, "mailbox"],
    [403, { error: { code: "MailboxNotEnabledForRESTAPI", message: "no mailbox" } }, "mailbox"],
    [429, { error: { code: "TooManyRequests", message: "slow down" } }, "rateLimited"],
    [400, { error: { code: "ErrorInvalidRecipients", message: "bad" } }, "invalidRequest"],
    [413, {}, "payloadTooLarge"],
    [500, { error: { code: "InternalServerError", message: "oops" } }, "server"],
  ] as const)("classifies HTTP %s as %s", async (status, json, kind) => {
    vi.spyOn(obsidian, "requestUrl").mockResolvedValue({
      status,
      headers: {},
      json,
    } as never);
    await expect(sendFeedbackMail({
      accessToken: "token",
      subject: "s",
      bodyText: "b",
      attachments: [],
    })).rejects.toMatchObject({ kind });
  });

  it("marks transport failures as outcome unknown and never retries", async () => {
    const request = vi.spyOn(obsidian, "requestUrl").mockRejectedValue(new Error("socket closed"));
    await expect(sendFeedbackMail({
      accessToken: "token",
      subject: "s",
      bodyText: "b",
      attachments: [],
    })).rejects.toSatisfy((error: unknown) =>
      error instanceof FeedbackMailError
      && error.kind === "network"
      && error.options.outcomeUnknown === true);
    expect(request).toHaveBeenCalledTimes(1);
  });
});
