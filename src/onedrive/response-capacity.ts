/**
 * Response capacity limits for remote transfers (2026-12-12).
 *
 * A response's byte count is a *capacity* fact, never an identity fact: it
 * describes the pipe (host re-encode, compressed lengths, CDN edges) and can
 * neither prove nor disprove that the bytes are the planned version's content.
 * Identity is decided by the version token and the content fingerprint the
 * cloud publishes (see `src/sync/download-identity.ts`).
 *
 * So the four rules here answer one question only — "may I keep reading this
 * response?" — and report which kind of limit was hit so the engine can tell a
 * retryable transport problem from a standing "this item can never transfer".
 */
import type { RequestUrlResponse } from "obsidian";
import {
  ResponseByteBudgetError,
  type ResponseByteBudgetKind,
} from "../remote/errors";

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
