/**
 * Built-in feedback email transport (Microsoft Graph sendMail).
 *
 * The email leaves from the user's own signed-in Microsoft account to the
 * author mailbox. No EasySync server is involved. This module is deliberately
 * independent from the OneDrive sync client: it shares only the delegated
 * access token obtained by AuthModule (with the optional Mail.Send scope).
 *
 * Non-idempotency contract: Graph sendMail has no idempotency key. The caller
 * must not auto-retry after a timeout/network failure because the first
 * request may already have been accepted; `outcomeUnknown` marks exactly that
 * ambiguous case. Plain 4xx/5xx responses are classified per the Graph error
 * payload so the UI can tell "authorization/mailbox problem" apart from
 * "server rejected this message".
 */

import { requestUrl, type RequestUrlResponse } from "obsidian";
import {
  compatClearTimeout,
  compatSetTimeout,
  type TimeoutHandle,
} from "../obsidian-compat";

/** Feedback emails always go to the author's published address. */
export const FEEDBACK_AUTHOR_EMAIL = "yingxingjiao@qq.com";

/** Graph simple attachment / request guardrails. Microsoft documents simple
 *  file attachments up to 3 MB; keeping the whole attachment set at 2.5 MB
 *  leaves room for base64 (+33%) and the JSON envelope inside the request
 *  ceiling. Larger payloads stay on the manual email path instead of asking
 *  for the broader Mail.ReadWrite permission needed by draft upload sessions. */
export const FEEDBACK_MAX_MAIL_ATTACHMENT_BYTES = 2_500_000;

const FEEDBACK_MAIL_TIMEOUT_MS = 30_000;

export interface FeedbackMailAttachment {
  readonly name: string;
  readonly contentType: string;
  readonly bytes: Uint8Array;
}

interface FeedbackMailInput {
  readonly accessToken: string;
  readonly subject: string;
  readonly bodyText: string;
  readonly attachments: readonly FeedbackMailAttachment[];
  readonly to?: string;
}

type FeedbackMailErrorKind =
  | "auth"
  | "mailbox"
  | "rateLimited"
  | "invalidRequest"
  | "payloadTooLarge"
  | "network"
  | "server"
  | "unknown";

export class FeedbackMailError extends Error {
  constructor(
    public readonly kind: FeedbackMailErrorKind,
    message: string,
    public readonly options: {
      readonly status?: number;
      readonly code?: string;
      /** True when the request may already have been accepted (timeout,
       *  transport failure, or a 5xx answer to a non-idempotent send). */
      readonly outcomeUnknown?: boolean;
    } = {},
  ) {
    super(message);
    this.name = "FeedbackMailError";
  }
}

/** Total raw attachment bytes, before base64 encoding. */
export function feedbackAttachmentsTotalBytes(
  attachments: readonly Pick<FeedbackMailAttachment, "bytes">[],
): number {
  return attachments.reduce((sum, attachment) => sum + attachment.bytes.byteLength, 0);
}

/** UTF-8 bytes for plain-text email bodies and Markdown report attachments. */
export function utf8Bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** Chunked base64 encoder for binary attachments (no Node Buffer on mobile). */
export function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + CHUNK));
  }
  return btoa(binary);
}

function withMailTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timer: TimeoutHandle | null = compatSetTimeout(() => {
      timer = null;
      reject(new FeedbackMailError(
        "network",
        `feedback mail request timed out after ${timeoutMs}ms`,
        { outcomeUnknown: true },
      ));
    }, timeoutMs);
    promise.then(
      (value) => {
        if (timer !== null) compatClearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (timer !== null) compatClearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function readGraphError(value: unknown): { code?: string; message?: string } {
  if (!value || typeof value !== "object") return {};
  const error = (value as { error?: unknown }).error;
  if (!error || typeof error !== "object") return {};
  const record = error as { code?: unknown; message?: unknown };
  const text = (candidate: unknown, max: number): string | undefined => {
    if (typeof candidate !== "string" || candidate.length === 0) return undefined;
    return candidate.replace(/[\r\n]+/g, " ").slice(0, max);
  };
  return {
    ...(text(record.code, 120) ? { code: text(record.code, 120) } : {}),
    ...(text(record.message, 240) ? { message: text(record.message, 240) } : {}),
  };
}

function classifyMailResponse(
  status: number,
  graphError: { code?: string; message?: string },
): FeedbackMailError | null {
  if (status === 200 || status === 202) return null;
  const code = graphError.code ?? "";
  const lowerCode = code.toLowerCase();
  if (status === 401 || status === 403) {
    if (lowerCode.includes("mailbox")) {
      return new FeedbackMailError("mailbox", `Graph sendMail mailbox error (${status})`, {
        status,
        ...(code ? { code } : {}),
      });
    }
    return new FeedbackMailError("auth", `Graph sendMail authorization failed (${status})`, {
      status,
      ...(code ? { code } : {}),
    });
  }
  if (status === 404 || lowerCode.includes("mailbox")) {
    return new FeedbackMailError("mailbox", `Graph sendMail mailbox unavailable (${status})`, {
      status,
      ...(code ? { code } : {}),
    });
  }
  if (status === 429) {
    return new FeedbackMailError("rateLimited", "Graph sendMail rate limited", {
      status,
      ...(code ? { code } : {}),
    });
  }
  if (status === 413) {
    return new FeedbackMailError("payloadTooLarge", "Graph sendMail payload too large", {
      status,
      ...(code ? { code } : {}),
    });
  }
  if (status >= 400 && status < 500) {
    return new FeedbackMailError("invalidRequest", `Graph sendMail rejected the message (${status})`, {
      status,
      ...(code ? { code } : {}),
    });
  }
  if (status >= 500) {
    return new FeedbackMailError("server", `Graph sendMail server error (${status})`, {
      status,
      ...(code ? { code } : {}),
      outcomeUnknown: true,
    });
  }
  return new FeedbackMailError("unknown", `Graph sendMail returned ${status}`, {
    status,
    ...(code ? { code } : {}),
    outcomeUnknown: true,
  });
}

/**
 * Send one feedback email through Microsoft Graph. Rejects with
 * FeedbackMailError on any non-2xx / transport failure. Never retries.
 */
export async function sendFeedbackMail(input: FeedbackMailInput): Promise<void> {
  const totalBytes = feedbackAttachmentsTotalBytes(input.attachments);
  if (totalBytes > FEEDBACK_MAX_MAIL_ATTACHMENT_BYTES) {
    throw new FeedbackMailError(
      "payloadTooLarge",
      `attachments total ${totalBytes} exceeds ${FEEDBACK_MAX_MAIL_ATTACHMENT_BYTES} bytes`,
    );
  }
  const message: Record<string, unknown> = {
    subject: input.subject,
    body: { contentType: "Text", content: input.bodyText },
    toRecipients: [{
      emailAddress: { address: input.to ?? FEEDBACK_AUTHOR_EMAIL },
    }],
  };
  if (input.attachments.length > 0) {
    message.attachments = input.attachments.map((attachment) => ({
      "@odata.type": "#microsoft.graph.fileAttachment",
      name: attachment.name,
      contentType: attachment.contentType,
      contentBytes: bytesToBase64(attachment.bytes),
    }));
  }
  const payload = {
    message,
    // Graph defaults this to true; the feedback flow deliberately does not
    // leave a copy of the diagnostic report in the user's Sent Items.
    saveToSentItems: false,
  };

  let response: RequestUrlResponse;
  try {
    response = await withMailTimeout(
      requestUrl({
        url: "https://graph.microsoft.com/v1.0/me/sendMail",
        method: "POST",
        headers: {
          Authorization: `Bearer ${input.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        throw: false,
      }),
      FEEDBACK_MAIL_TIMEOUT_MS,
    );
  } catch (error) {
    if (error instanceof FeedbackMailError) throw error;
    throw new FeedbackMailError(
      "network",
      error instanceof Error ? error.message : "feedback mail request failed",
      { outcomeUnknown: true },
    );
  }

  if (response.status === 200 || response.status === 202) return;
  // Obsidian exposes `response.json` as a lazy getter: a 202 Accepted reply has
  // an empty body, so touching it there throws "Unexpected end of JSON input".
  // Only non-success responses are parsed, defensively.
  let graphError: { code?: string; message?: string } = {};
  try {
    graphError = readGraphError(response.json);
  } catch {
    // Malformed/empty error body: keep status-only classification.
  }
  const failure = classifyMailResponse(response.status, graphError);
  if (failure) throw failure;
}
