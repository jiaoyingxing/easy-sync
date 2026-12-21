/**
 * 「仅云端」记录的 sidecar 载体：权威副本与 `data.json` 镜像的读写规则。
 *
 * Why a second carrier at all: losing this record family is the one failure in
 * the whole feature that can delete a user's file. `data.json` alone is not
 * enough — a user clearing plugin data, the host rewriting the file, or a
 * corrupt write all lose it — so the release list lives in its own sidecar
 * under `state/`, which survives both `reset()` (it deletes an explicit file
 * list, not the directory) and a `data.json` rewrite.
 *
 * Read order is strict and does not merge: the first carrier that parses wins.
 * Never the union of sidecar and mirror, because a union resurrects entries
 * that were deliberately removed.
 *
 * Write order is sidecar first, then the mirror. A sidecar write that fails
 * leaves the mirror untouched, and the caller surfaces the failure instead of
 * pretending the release was recorded.
 */

import type { DataAdapter } from "obsidian";
import {
  cloudOnlyRecordsMatchScope,
  readCloudOnlyRecordsV1,
  type CloudOnlyRecordsV1,
} from "./cloud-only-records";
import type { SyncScope } from "./types";

/** Outcome of one carrier read. `absent` and `unreadable` must stay distinct:
 *  absent is "this device never used the feature", unreadable is "records may
 *  exist and were lost", and only the latter blocks deletions. */
export type CloudOnlyCarrierReadV1 =
  | { kind: "absent" }
  | { kind: "records"; records: CloudOnlyRecordsV1 }
  | { kind: "unreadable"; detail: string }
  | { kind: "scope-mismatch"; records: CloudOnlyRecordsV1 };

export interface CloudOnlySidecarPathsV1 {
  /** Authoritative file. */
  file: string;
  /** Staged write target, read as a fallback when the committed file is gone. */
  nextFile: string;
  /** Previous generation, kept so one bad write cannot lose the family. */
  previousFile: string;
}

type RenamingAdapter = DataAdapter & {
  rename?: (from: string, to: string) => Promise<void>;
};

/**
 * Read one carrier and classify it.
 *
 * An adapter without `exists()` cannot tell an absent file from an unreadable
 * one, so a failed read is reported as unreadable rather than absent. That is
 * the conservative direction: it withholds deletions for one round instead of
 * authorising them.
 */
export async function readCloudOnlyCarrierV1(args: {
  adapter: DataAdapter;
  path: string;
  scope: SyncScope;
}): Promise<CloudOnlyCarrierReadV1> {
  const { adapter, path, scope } = args;
  const hasExists = typeof adapter.exists === "function";
  if (hasExists) {
    try {
      if (!await adapter.exists(path)) return { kind: "absent" };
    } catch (error) {
      return { kind: "unreadable", detail: describeError(error) };
    }
  }
  let raw: string;
  try {
    raw = await adapter.read(path);
  } catch (error) {
    // Without `exists()` this may be a missing file; treat it as unreadable
    // because guessing "absent" here is what authorises a cloud delete.
    return { kind: "unreadable", detail: describeError(error) };
  }
  return classifyCloudOnlyPayloadV1(raw, scope, path);
}

/** Parse one raw carrier payload into the classification above. */
export function classifyCloudOnlyPayloadV1(
  raw: string,
  scope: SyncScope,
  label = "payload",
): CloudOnlyCarrierReadV1 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { kind: "unreadable", detail: `${label}: ${describeError(error)}` };
  }
  const records = readCloudOnlyRecordsV1(parsed);
  if (!records) return { kind: "unreadable", detail: `${label}: unexpected shape` };
  if (!cloudOnlyRecordsMatchScope(records, scope)) {
    return { kind: "scope-mismatch", records };
  }
  return { kind: "records", records };
}

/**
 * Read the family through the documented order: committed file, staged `.next`,
 * previous generation, and pick the **newest readable generation**.
 *
 * 2026-12-03 (`DECISIONS` 2026-12-03.04): carriers carry a `revision`, and the
 * answer is the readable carrier with the highest one — not the first file that
 * parses. Single-file damage is then a repairable condition (another carrier of
 * the same generation still answers) instead of a data-loss event, and "read an
 * older generation" becomes a fact the caller can compare against the mirror.
 *
 * 不并集：只取一代。并集会复活用户有意移除的条目。
 * Scope mismatches never win against a newer matching carrier; a newer mismatch
 * still reports the mismatch so the caller can treat the family as suspicious.
 */
export async function loadCloudOnlyRecordsFromCarriersV1(args: {
  adapter: DataAdapter;
  paths: CloudOnlySidecarPathsV1;
  scope: SyncScope;
}): Promise<CloudOnlyCarrierReadV1> {
  const { adapter, paths, scope } = args;
  let best: { records: CloudOnlyRecordsV1 } | null = null;
  let bestMismatch: { records: CloudOnlyRecordsV1 } | null = null;
  let firstUnreadable: CloudOnlyCarrierReadV1 | null = null;
  for (const path of [paths.file, paths.nextFile, paths.previousFile]) {
    const read = await readCloudOnlyCarrierV1({ adapter, path, scope });
    if (read.kind === "records") {
      if (!best || read.records.revision > best.records.revision) {
        best = { records: read.records };
      }
      continue;
    }
    if (read.kind === "scope-mismatch") {
      if (!bestMismatch || read.records.revision > bestMismatch.records.revision) {
        bestMismatch = { records: read.records };
      }
      continue;
    }
    if (read.kind === "unreadable" && !firstUnreadable) firstUnreadable = read;
  }
  if (best) {
    // A newer family recorded against another cloud means the newest generation
    // is not this cloud's fact; the caller must see the mismatch, not an older
    // matching generation that happens to still parse.
    if (bestMismatch && bestMismatch.records.revision > best.records.revision) {
      return { kind: "scope-mismatch", records: bestMismatch.records };
    }
    return { kind: "records", records: best.records };
  }
  if (bestMismatch) {
    return { kind: "scope-mismatch", records: bestMismatch.records };
  }
  return firstUnreadable ?? { kind: "absent" };
}

/**
 * Write the family: stage, read back, then promote; keep the prior file as
 * `.previous`.
 *
 * The read-back is the point of the staging file. A truncated or reordered
 * write is indistinguishable from a good one at the adapter level, so the
 * staged bytes are parsed again before they are allowed to become authoritative.
 * A rename failure falls back to writing the committed file directly and
 * keeping the staged copy as the documented fallback carrier.
 *
 * **旧版永不覆盖新版**（`DECISIONS` 2026-12-03.04）：提升之前先看现有载体里
 * 有没有更年轻的代次。有就拒绝这次写入，而不是把它盖掉——盖掉新代是这条线
 * 唯一会静默丢记录的形状。
 */
export async function writeCloudOnlyRecordsSidecarV1(args: {
  adapter: DataAdapter;
  paths: CloudOnlySidecarPathsV1;
  records: CloudOnlyRecordsV1;
}): Promise<void> {
  const { adapter, paths, records } = args;
  const existingNewer = await newestReadableRevision(adapter, paths);
  if (existingNewer > records.revision) {
    throw new Error(
      `cloud-only records sidecar write refused: on-disk revision ${existingNewer} is newer than ${records.revision}`,
    );
  }
  const json = JSON.stringify(records);
  await writeTextEnsuringParent(adapter, paths.nextFile, json);

  const staged = await adapter.read(paths.nextFile);
  const check = classifyCloudOnlyPayloadV1(staged, records.scope, paths.nextFile);
  if (check.kind !== "records") {
    throw new Error(
      `cloud-only records sidecar read-back failed: ${
        check.kind === "unreadable" ? check.detail : check.kind
      }`,
    );
  }

  const adapterWithRename = adapter as RenamingAdapter;
  try {
    const previousExists = typeof adapter.exists === "function"
      ? await adapter.exists(paths.file)
      : true;
    if (previousExists) {
      await writeTextEnsuringParent(
        adapter,
        paths.previousFile,
        await adapter.read(paths.file),
      );
      await adapterWithRename.remove(paths.file);
    }
    if (typeof adapterWithRename.rename === "function") {
      await adapterWithRename.rename(paths.nextFile, paths.file);
    } else {
      await writeTextEnsuringParent(adapter, paths.file, json);
    }
  } catch {
    // Rename is not guaranteed on every adapter (and not simulated by some
    // test doubles). The committed file is still correct after a direct write,
    // and the staged copy stays behind as a fallback carrier.
    await writeTextEnsuringParent(adapter, paths.file, json);
  }
}

/** Remove the sidecar family, used when the records are deliberately cleared. */
export async function removeCloudOnlyRecordsSidecarV1(args: {
  adapter: DataAdapter;
  paths: CloudOnlySidecarPathsV1;
}): Promise<void> {
  for (const path of [args.paths.nextFile, args.paths.file, args.paths.previousFile]) {
    try {
      if (typeof args.adapter.exists === "function" && !await args.adapter.exists(path)) {
        continue;
      }
      await args.adapter.remove(path);
    } catch {
      // A missing file is the goal state; a real failure keeps the data and is
      // retried by the next write, so it must not fail the caller.
    }
  }
}

/**
 * Sidecar path must sit beside the state directory root, never inside
 * `runtime/` (that directory is removed wholesale by reset and by artifact
 * cleanup) and never inside `state/v2/` (which reset also empties).
 */
export function assertCloudOnlySidecarLocation(paths: CloudOnlySidecarPathsV1): void {
  for (const path of [paths.file, paths.nextFile, paths.previousFile]) {
    if (path.includes("/runtime/") || path.includes("/state/v2/")) {
      throw new Error(
        `cloud-only records sidecar must live directly under state/: ${path}`,
      );
    }
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/**
 * Highest `revision` among carriers that currently parse, or 0 when none do.
 *
 * Scope is irrelevant here: this is a write guard, and a family recorded for
 * another cloud still proves that a newer generation was written. Merging that
 * fact into an older one is exactly the loss this guard prevents.
 */
async function newestReadableRevision(
  adapter: DataAdapter,
  paths: CloudOnlySidecarPathsV1,
): Promise<number> {
  let newest = 0;
  for (const path of [paths.file, paths.nextFile, paths.previousFile]) {
    let raw: string;
    try {
      if (typeof adapter.exists === "function" && !await adapter.exists(path)) {
        continue;
      }
      raw = await adapter.read(path);
    } catch {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const records = readCloudOnlyRecordsV1(parsed);
    if (records && records.revision > newest) newest = records.revision;
  }
  return newest;
}

/** Host adapters create files but not missing parents; the state directory may
 *  not exist yet on a fresh install. */
async function writeTextEnsuringParent(
  adapter: DataAdapter,
  path: string,
  data: string,
): Promise<void> {
  const segments = path.split("/");
  for (let index = 1; index < segments.length; index += 1) {
    const directory = segments.slice(0, index).join("/");
    try {
      await adapter.mkdir(directory);
    } catch {
      // Already present.
    }
  }
  await adapter.write(path, data);
}
