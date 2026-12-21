/**
 * Response capacity limits and readers for remote transfers (2026-12-12).
 *
 * A response's byte count is a *capacity* fact, never an identity fact: it
 * describes the pipe (host re-encode, compressed lengths, CDN edges) and can
 * neither prove nor disprove that the bytes are the planned version's content.
 * Identity is decided by the version token and the content fingerprint the
 * cloud publishes (see `src/sync/download-identity.ts`).
 *
 * So the rules here answer one question only — "may I keep reading this
 * response?" — and report which kind of limit was hit so the engine can tell a
 * retryable transport problem from a standing "this item can never transfer".
 *
 * 2026-12-21 source-health: the buffered/streamed response readers and their
 * byte facts moved here verbatim from client.ts: `readResponseBuffer`,
 * `responseContentLength`, `responseToText`, `resumeShortBodyError`,
 * `withTransferredBytes` / `transferredBytesFromError` and
 * `ResponseBufferSink`. They enforce the same capacity limits above; no
 * control-flow or error-classification rule changed. */
import type { RequestUrlResponse } from "obsidian";
import { throwIfAborted } from "../obsidian-compat";
import {
  ResponseByteBudgetError,
  type ResponseByteBudgetKind,
} from "../remote/errors";
import type { DownloadStallWatchdog } from "./download-stream-guards";
import { OneDriveError, OneDriveErrorType } from "./types";

/** No item may ever exceed this, whatever the metadata says. */
export const MAX_REMOTE_FILE_BYTES = 2 * 1024 * 1024 * 1024;

/** Slack for a per-item capacity bound: the declared size is a capacity number,
 *  and a host/header artefact of a few KiB must not look like "the cloud
 *  changed". */
const RESPONSE_SIZE_SLACK_BYTES = 16 * 1024 * 1024;

export function responsePayloadByteLength(response: RequestUrlResponse): number {
  // Measure the bytes we keep, not a re-encoded copy of them: a host may hand
  // back a byte view, and re-encoding the decoded text would measure a
  // different length than the payload itself.
  const raw = response.arrayBuffer as unknown;
  if (raw instanceof ArrayBuffer) return raw.byteLength;
  if (ArrayBuffer.isView(raw)) return raw.byteLength;
  if (typeof response.text === "string") {
    return new TextEncoder().encode(response.text).byteLength;
  }
  if (response.json !== undefined) {
    return new TextEncoder().encode(JSON.stringify(response.json)).byteLength;
  }
  return 0;
}

/** Per-item capacity bound: the size the metadata promised plus slack. Over it,
 *  the bytes are not provably the planned version's content, so it is the
 *  network-class "item" kind (retried), never a standing failure. An unusable
 *  metadata size falls back to the hard cap, where the limit *is* standing. */
export function remoteFileByteBudget(
  fileSize: number,
  filePath: string,
): { maxBytes: number; declaredKind: ResponseByteBudgetKind } {
  assertDeclaredRemoteSize(
    fileSize,
    MAX_REMOTE_FILE_BYTES,
    `Remote file "${filePath}"`,
  );
  return Number.isFinite(fileSize) && fileSize > 0
    ? { maxBytes: Math.min(MAX_REMOTE_FILE_BYTES, fileSize + RESPONSE_SIZE_SLACK_BYTES), declaredKind: "item" }
    : { maxBytes: MAX_REMOTE_FILE_BYTES, declaredKind: "standing" };
}

export function assertResponseByteBudget(
  response: RequestUrlResponse,
  maxBytes: number,
  label: string,
  declaredKind: ResponseByteBudgetKind = "standing",
): void {
  assertByteBudget(responsePayloadByteLength(response), maxBytes, label, declaredKind);
}

export function assertDeclaredRemoteSize(
  size: number | undefined,
  maxBytes: number,
  label: string,
  declaredKind: ResponseByteBudgetKind = "standing",
): void {
  if (typeof size === "number" && Number.isFinite(size) && size > maxBytes) {
    throw new ResponseByteBudgetError(label, maxBytes, size, declaredKind);
  }
}

export function assertByteBudget(
  observedBytes: number,
  maxBytes: number,
  label: string,
  kind: ResponseByteBudgetKind = "standing",
): void {
  if (observedBytes > maxBytes) {
    throw new ResponseByteBudgetError(label, maxBytes, observedBytes, kind);
  }
}

// ---- Moved verbatim from client.ts (2026-12-21 source-health) ----
export function withTransferredBytes(error: unknown, transferredBytes: number): unknown {
  if (transferredBytes <= 0) return error;
  if ((typeof error === "object" && error !== null) || typeof error === "function") {
    try {
      const target = error as { transferredBytes?: number };
      target.transferredBytes = Math.max(target.transferredBytes ?? 0, transferredBytes);
    } catch { /* Preserve the original error even when it is not extensible. */ }
    return error;
  }
  return Object.assign(new Error(String(error)), { transferredBytes });
}

export function transferredBytesFromError(error: unknown): number {
  if ((typeof error !== "object" || error === null) && typeof error !== "function") return 0;
  const value = (error as { transferredBytes?: unknown }).transferredBytes;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

// ---- Moved verbatim from client.ts (2026-12-21 source-health) ----
/** Fail closed on a resumed body that did not fill the rest of the buffer.
 *  Network error type keeps the retry/fallback classification unchanged; the
 *  terminal size + sha256 check stays the last word either way. */
function resumeShortBodyError(
  label: string,
  received: number,
  expected: number,
): OneDriveError {
  return new OneDriveError(
    OneDriveErrorType.NetworkError,
    `${label} resume ended early (${received}/${expected})`,
  );
}

// ---- Moved verbatim from client.ts (2026-12-21 source-health) ----
/** Shared helper: read a fetch Response as ArrayBuffer, optionally reporting
 *  byte-level progress via streaming read.  Falls back to simple arrayBuffer()
 *  when no progress callback is provided.
 *
 *  With a `sink` the body is the tail of a resumed download: it is written
 *  into the caller's existing buffer at `sink.offset`, the sink's own
 *  remainder (not the whole-file budget) bounds both byte checks, and a short
 *  body fails closed — a hole here must never reach the caller as a
 *  plausibly-sized buffer. */
export async function readResponseBuffer(
  res: Response,
  maxBytes: number,
  label: string,
  watchdog: DownloadStallWatchdog,
  onProgress?: (downloaded: number, total: number) => void,
  declaredKind: ResponseByteBudgetKind = "standing",
  sink?: ResponseBufferSink,
): Promise<ArrayBuffer> {
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`) as Error & { status: number };
    err.status = res.status;
    throw err;
  }
  const budgetBytes = sink
    ? sink.assembly.byteLength - sink.offset
    : maxBytes;
  const contentLength = responseContentLength(res);
  assertDeclaredRemoteSize(contentLength, budgetBytes, label, declaredKind);
  if (!res.body) {
    const data = await watchdog.guard(res.arrayBuffer());
    assertByteBudget(data.byteLength, budgetBytes, label, declaredKind);
    if (sink) {
      if (data.byteLength !== budgetBytes) {
        throw resumeShortBodyError(label, data.byteLength, budgetBytes);
      }
      sink.assembly.set(new Uint8Array(data), sink.offset);
      onProgress?.(sink.offset + data.byteLength, sink.assembly.byteLength);
      // The producer's assembly buffer is a plain ArrayBuffer; the caller
      // never passes a SharedArrayBuffer view.
      return sink.assembly.buffer as ArrayBuffer;
    }
    return data;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let downloaded = 0;
  try {
    while (true) {
      throwIfAborted(watchdog.signal);
      const { done, value } = await watchdog.guard(reader.read());
      if (done) break;
      assertByteBudget(downloaded + value.length, budgetBytes, label, declaredKind);
      if (sink) sink.assembly.set(value, sink.offset + downloaded);
      else chunks.push(value);
      downloaded += value.length;
      watchdog.slowGate?.evaluate(downloaded);
      if (sink) onProgress?.(sink.offset + downloaded, sink.assembly.byteLength);
      else onProgress?.(downloaded, contentLength || downloaded);
    }
  } catch (error) {
    throw withTransferredBytes(error, downloaded);
  } finally {
    try { reader.releaseLock(); } catch { /* noop */ }
  }
  if (sink) {
    if (downloaded !== budgetBytes) {
      throw resumeShortBodyError(label, downloaded, budgetBytes);
    }
    return sink.assembly.buffer as ArrayBuffer;
  }
  const buf = new Uint8Array(downloaded);
  let pos = 0;
  for (const chunk of chunks) {
    buf.set(chunk, pos);
    pos += chunk.length;
  }
  return buf.buffer;
}

// ---- Moved verbatim from client.ts (2026-12-21 source-health) ----
/** Where a resumed single-stream body has to land: the failed multi-range
 *  attempt's own assembly buffer (2026-10-28). `offset` is the first hole, so
 *  the expected body length is `assembly.byteLength - offset` — the buffer is
 *  always exactly the declared file size. */
export interface ResponseBufferSink {
  assembly: Uint8Array;
  offset: number;
}

// ---- Moved verbatim from client.ts (2026-12-21 source-health) ----
export function responseContentLength(response: Response): number {
  const raw = response.headers.get("Content-Length");
  if (!raw) return 0;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

// ---- Moved verbatim from client.ts (2026-12-21 source-health) ----
export function responseToText(
  response: RequestUrlResponse,
  maxBytes: number,
  label: string,
): string {
  assertResponseByteBudget(response, maxBytes, label);
  if (typeof response.text === "string") {
    return response.text;
  }
  if (response.arrayBuffer instanceof ArrayBuffer) {
    return new TextDecoder().decode(response.arrayBuffer);
  }
  return JSON.stringify(response.json ?? null);
}
