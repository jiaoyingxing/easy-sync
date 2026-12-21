import { EASY_SYNC_RECOVERY_SUFFIX } from "./local-replacement-writer";
import type { DataAdapter } from "obsidian";
import { sha256Hex } from "../crypto";
import type { LocalFileEntry } from "./types";

interface RecoveryVersion {
  hash: string;
  size: number;
}

interface LocalRecoveryIntentV1 {
  version: 1;
  targetPath: string;
  recoveryPath: string;
  recoveryMode: "copy" | "rename";
  expected: RecoveryVersion | null;
  downloaded: RecoveryVersion;
  createdAt: number;
}

interface LocalRecoveryBundleMemberV2 {
  targetPath: string;
  recoveryPath: string;
  expected: RecoveryVersion | null;
  downloaded: RecoveryVersion | null;
}

interface LocalRecoveryBundleIntentV2 {
  version: 2;
  kind: "bundle-replacement";
  members: LocalRecoveryBundleMemberV2[];
  createdAt: number;
}

type LocalRecoveryIntent = LocalRecoveryIntentV1 | LocalRecoveryBundleIntentV2;

interface LocalRecoveryBundleMemberInput {
  targetPath: string;
  expected: LocalFileEntry | undefined;
  original: ArrayBuffer | null;
  downloaded: RecoveryVersion | null;
}

type RecoveryOutcome = "none" | "restored" | "preserved-newer" | "already-completed";

interface LocalRecoveryOptions {
  /**
   * Read the content this replacement was writing, when the caller still has
   * it on disk (a download's `.part` carrier survives the crash because it is
   * removed only after the target write lands).
   *
   * Used for one purpose: proving a non-empty target is our own interrupted
   * write. The proof is a strict byte prefix of `intent.downloaded` after both
   * sides were verified against their recorded hash. Absent, unreadable, or
   * hash-mismatched content keeps the conservative `preserved-newer`
   * classification — never the other way around.
   */
  readDownloadedContent?: (targetPath: string) => Promise<ArrayBuffer | null>;
}

/**
 * A state-neutral, single-writer journal for local download replacement.
 * It deliberately contains no sync baseline, remote cursor, or manifest data.
 */
export class LocalRecoveryJournal {
  readonly recoveryDir: string;
  readonly intentPath: string;
  readonly copiedOriginalPath: string;

  constructor(
    private adapter: DataAdapter,
    tmpDir: string,
  ) {
    this.recoveryDir = `${tmpDir}/recovery`;
    this.intentPath = `${this.recoveryDir}/intent.json`;
    this.copiedOriginalPath = `${this.recoveryDir}/original.bin`;
  }

  async prepareCopiedOriginal(
    targetPath: string,
    expected: LocalFileEntry | undefined,
    original: ArrayBuffer | null,
    downloaded: RecoveryVersion,
  ): Promise<void> {
    if (await this.readIntent()) {
      throw new Error("Local recovery is already in progress");
    }
    await this.ensureDir();
    await this.removeIfExists(this.copiedOriginalPath);
    if (expected) {
      if (!original) throw new Error(`Recovery source missing: ${targetPath}`);
      await this.assertBytesMatch(original, expected, "Recovery source changed");
      await this.adapter.writeBinary(this.copiedOriginalPath, original);
    } else if (original) {
      throw new Error(`Expected a missing local path before download: ${targetPath}`);
    }
    await this.writeIntent({
      version: 1,
      targetPath,
      recoveryPath: this.copiedOriginalPath,
      recoveryMode: "copy",
      expected: expected ? { hash: expected.hash, size: expected.size } : null,
      downloaded,
      createdAt: Date.now(),
    });
  }

  /**
   * Rename-mode preparation: the target is moved aside to a recovery copy
   * before replacement. The host-visible replacement chain uses an in-place
   * write with a copied original instead, but paths outside the vault index
   * (the config directory and other non-host-visible paths) still take this
   * route, and a crash on an older build can leave a rename-mode intent
   * behind that `recover()` must still be able to settle.
   */
  async prepareRenamedOriginal(
    targetPath: string,
    expected: LocalFileEntry | undefined,
    recoveryPath: string,
    downloaded: RecoveryVersion,
  ): Promise<void> {
    await this.ensureDir();
    await this.writeIntent({
      version: 1,
      targetPath,
      recoveryPath,
      recoveryMode: "rename",
      expected: expected ? { hash: expected.hash, size: expected.size } : null,
      downloaded,
      createdAt: Date.now(),
    });
  }

  /**
   * Preserve every reviewed member before a short multi-file replacement.
   * The one durable intent is written only after all required originals exist.
   */
  async prepareCopiedBundleOriginals(
    members: readonly Readonly<LocalRecoveryBundleMemberInput>[],
  ): Promise<void> {
    if (members.length < 2 || members.length > 3) {
      throw new Error("Bundle recovery requires two or three members");
    }
    if (new Set(members.map((member) => member.targetPath)).size !== members.length) {
      throw new Error("Bundle recovery target paths must be unique");
    }
    if (await this.readIntent()) {
      throw new Error("Local recovery is already in progress");
    }
    await this.ensureDir();
    const prepared: LocalRecoveryBundleMemberV2[] = [];
    for (const [index, member] of members.entries()) {
      const recoveryPath = `${this.recoveryDir}/bundle-${index}.original.bin`;
      await this.removeIfExists(recoveryPath);
      if (member.expected) {
        if (!member.original) {
          throw new Error(`Recovery source missing: ${member.targetPath}`);
        }
        await this.assertBytesMatch(
          member.original,
          member.expected,
          "Recovery source changed",
        );
        await this.adapter.writeBinary(recoveryPath, member.original);
      } else if (member.original) {
        throw new Error(
          `Expected a missing local path before bundle replacement: ${member.targetPath}`,
        );
      }
      prepared.push({
        targetPath: member.targetPath,
        recoveryPath,
        expected: member.expected
          ? { hash: member.expected.hash, size: member.expected.size }
          : null,
        downloaded: member.downloaded,
      });
    }
    await this.writeIntent({
      version: 2,
      kind: "bundle-replacement",
      members: prepared,
      createdAt: Date.now(),
    });
  }

  async complete(intent?: LocalRecoveryIntent): Promise<void> {
    const current = intent ?? await this.readIntent();
    // The intent is authoritative and both slots can carry it: writeIntent's
    // direct-write fallback leaves `.next` behind. Clear every intent slot
    // before the recovery copies and fail loudly if that is impossible, so a
    // later readIntent can never revive an intent that already completed. An
    // orphaned recovery copy is harmless; an intent whose recovery copy was
    // already deleted is not recoverable.
    for (const path of [`${this.intentPath}.next`, this.intentPath]) {
      if (await this.adapter.exists(path)) {
        await this.adapter.remove(path);
      }
    }
    if (!current) return;
    if (current.version === 1) {
      await this.removeIfExists(current.recoveryPath);
      return;
    }
    for (const member of current.members) {
      await this.removeIfExists(member.recoveryPath);
    }
  }

  /**
   * Read-only admission check for maintenance operations such as reset.
   * Either slot means a local replacement transaction still owns user-file
   * recovery and must finish through the normal executor before maintenance.
   */
  async hasPendingRecovery(): Promise<boolean> {
    return await this.adapter.exists(this.intentPath)
      || await this.adapter.exists(`${this.intentPath}.next`);
  }

  /**
   * Delete orphaned `${target}.easy-sync-recovery` copies collected by the
   * local scan. A copy only becomes an orphan after complete() already removed
   * the intent — at that point the target was verified present, so the copy is
   * merely the replaced old version and removing it loses nothing. The target
   * must still exist; when it is missing (abnormal), the copy is retained as
   * the only remaining content. An active intent owns its copy, so orphan
   * cleanup never runs while one is pending (the round's Step-0 recover()
   * reconciles those first). Failures are skipped and retried next round.
   */
  async cleanupOrphanCopies(
    copies: readonly string[],
  ): Promise<{
    removed: number;
    retained: number;
    removedPaths: string[];
  }> {
    if (copies.length === 0) return { removed: 0, retained: 0, removedPaths: [] };
    if (await this.hasPendingRecovery()) {
      return { removed: 0, retained: copies.length, removedPaths: [] };
    }
    const suffix = EASY_SYNC_RECOVERY_SUFFIX;
    let removed = 0;
    let retained = 0;
    const removedPaths: string[] = [];
    for (const copy of copies) {
      const targetPath = copy.slice(0, -suffix.length);
      try {
        if (await this.adapter.exists(copy)) {
          if (await this.adapter.exists(targetPath)) {
            await this.adapter.remove(copy);
            removed++;
            removedPaths.push(copy);
          } else {
            retained++;
          }
        }
      } catch {
        retained++;
      }
    }
    return { removed, retained, removedPaths };
  }

  async recover(options: LocalRecoveryOptions = {}): Promise<RecoveryOutcome> {
    const intent = await this.readIntent();
    if (!intent) return "none";
    if (await this.isCompletedReplacement(intent)) {
      await this.complete(intent);
      return "already-completed";
    }
    if (intent.version === 2) return this.recoverBundle(intent);

    const current = await this.readCurrentVersion(intent.targetPath);
    const currentIsExpected = versionsEqual(current, intent.expected);
    const currentIsDownloaded = versionsEqual(current, intent.downloaded);
    const torn = isTornWrite(current, intent.expected)
      || await this.isProvenTornPrefix(
        current,
        intent,
        options.readDownloadedContent,
      );

    if (currentIsExpected) {
      await this.complete(intent);
      return "restored";
    }

    // A third version is normally a newer user/external write. Never replace it
    // with either the old recovery copy or the interrupted download. A zero-byte
    // target (or a non-empty target proven to be a prefix of the interrupted
    // download) falls through to the restore path below instead of being retired
    // here together with the only intact copy.
    if (current && !currentIsDownloaded && !torn) {
      await this.complete(intent);
      return "preserved-newer";
    }

    if (intent.expected) {
      const recovery = await this.adapter.readBinary(intent.recoveryPath);
      await this.assertBytesMatch(recovery, intent.expected, "Recovery copy is invalid");
      await this.adapter.writeBinary(intent.targetPath, recovery);
      const restored = await this.readCurrentVersion(intent.targetPath);
      if (!versionsEqual(restored, intent.expected)) {
        throw new Error(`Recovery verification failed: ${intent.targetPath}`);
      }
    } else if (currentIsDownloaded) {
      await this.adapter.remove(intent.targetPath);
    }

    await this.complete(intent);
    return "restored";
  }

  /**
   * A pre-fix cleanup could delete the recovery copies and canonical intent
   * while leaving `.next` behind. Once the target already equals the complete
   * downloaded version, the old copy is gone and treating the target as a
   * failed write would either loop forever or delete a completed new file.
   * Bundles stay all-or-nothing: a rollback still runs while any required
   * recovery copy exists, so only a bundle with every old copy gone can settle
   * as completed.
   */
  private async isCompletedReplacement(intent: LocalRecoveryIntent): Promise<boolean> {
    if (intent.version === 1) {
      if (!versionsEqual(await this.readCurrentVersion(intent.targetPath), intent.downloaded)) return false;
      return intent.expected === null || !await this.adapter.exists(intent.recoveryPath);
    }
    let hasExpectedVersion = false;
    let hasExpectedCopy = false;
    for (const member of intent.members) {
      if (!versionsEqual(await this.readCurrentVersion(member.targetPath), member.downloaded)) return false;
      if (member.expected !== null) {
        hasExpectedVersion = true;
        if (await this.adapter.exists(member.recoveryPath)) hasExpectedCopy = true;
      }
    }
    return !hasExpectedVersion || !hasExpectedCopy;
  }

  /**
   * Prove that a non-empty target is our own interrupted write: it must be a
   * strict byte prefix of the content this intent was replacing it with, with
   * both sides re-verified against their recorded hashes.
   *
   * Every failed precondition returns false, which keeps the caller on the
   * conservative `preserved-newer` path. The staged download is only read here,
   * after the cheaper version comparisons already ruled out the expected and
   * completed versions, so ordinary recoveries never pay for it.
   */
  private async isProvenTornPrefix(
    current: RecoveryVersion | null,
    intent: LocalRecoveryIntentV1,
    readDownloadedContent?: (targetPath: string) => Promise<ArrayBuffer | null>,
  ): Promise<boolean> {
    if (
      !current
      || current.size === 0
      || !intent.expected
      || !readDownloadedContent
      || current.size >= intent.downloaded.size
    ) return false;
    let downloadedBytes: ArrayBuffer | null;
    try {
      downloadedBytes = await readDownloadedContent(intent.targetPath);
    } catch {
      return false;
    }
    if (
      !downloadedBytes
      || downloadedBytes.byteLength !== intent.downloaded.size
      || await sha256Hex(downloadedBytes) !== intent.downloaded.hash
    ) return false;
    let currentBytes: ArrayBuffer;
    try {
      currentBytes = await this.adapter.readBinary(intent.targetPath);
    } catch {
      return false;
    }
    if (
      currentBytes.byteLength !== current.size
      || await sha256Hex(currentBytes) !== current.hash
    ) return false;
    const prefix = new Uint8Array(currentBytes);
    const downloaded = new Uint8Array(downloadedBytes);
    for (let index = 0; index < prefix.length; index += 1) {
      if (prefix[index] !== downloaded[index]) return false;
    }
    return true;
  }

  private async recoverBundle(
    intent: LocalRecoveryBundleIntentV2,
  ): Promise<RecoveryOutcome> {
    let preservedNewer = false;
    const actions: Array<{
      member: LocalRecoveryBundleMemberV2;
      recovery: ArrayBuffer | null;
    }> = [];
    // Validate every required copy before touching any target, so a later
    // missing or invalid copy cannot leave a half-rolled-back bundle.
    for (const member of intent.members) {
      const current = await this.readCurrentVersion(member.targetPath);
      if (versionsEqual(current, member.expected)) continue;
      if (
        !versionsEqual(current, member.downloaded)
        && !isTornWrite(current, member.expected)
      ) {
        // A third version belongs to the user or another actor. Preserve it,
        // while the remaining members still roll back independently. A zero-byte
        // member instead falls through and is restored from its recovery copy.
        preservedNewer = true;
        continue;
      }
      if (member.expected) {
        const recovery = await this.adapter.readBinary(member.recoveryPath);
        await this.assertBytesMatch(
          recovery,
          member.expected,
          "Recovery copy is invalid",
        );
        actions.push({ member, recovery });
      } else if (current) {
        actions.push({ member, recovery: null });
      }
    }
    for (const { member, recovery } of actions) {
      if (recovery) {
        await this.adapter.writeBinary(member.targetPath, recovery);
      } else {
        await this.adapter.remove(member.targetPath);
      }
      const restored = await this.readCurrentVersion(member.targetPath);
      if (!versionsEqual(restored, member.expected)) {
        throw new Error(`Recovery verification failed: ${member.targetPath}`);
      }
    }
    await this.complete(intent);
    return preservedNewer ? "preserved-newer" : "restored";
  }

  private async readIntent(): Promise<LocalRecoveryIntent | null> {
    const nextPath = `${this.intentPath}.next`;
    // Recover orphaned staging file from a previous crash during writeIntent
    if (await this.adapter.exists(nextPath)) {
      // Read the staged intent before touching the canonical file: when rename
      // is unavailable, writeIntent's direct write is the only copy in place.
      const staged = await this.adapter.read(nextPath);
      try {
        await this.removeIfExists(this.intentPath);
        await this.adapter.rename(nextPath, this.intentPath);
      } catch {
        // Adopt the staged intent with a direct write instead of dropping both
        // copies (the same fallback writeIntent uses when rename is missing).
        await this.adapter.write(this.intentPath, staged);
        await this.removeIfExists(nextPath);
      }
    }
    if (!await this.adapter.exists(this.intentPath)) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(await this.adapter.read(this.intentPath));
    } catch {
      throw new Error("Local recovery journal is unreadable");
    }
    if (!isRecoveryIntent(parsed)) {
      throw new Error("Local recovery journal has an unsupported format");
    }
    return parsed;
  }

  private async writeIntent(intent: LocalRecoveryIntent): Promise<void> {
    const nextPath = `${this.intentPath}.next`;
    const json = JSON.stringify(intent);
    await this.adapter.write(nextPath, json);
    try {
      await this.removeIfExists(this.intentPath);
      await this.adapter.rename(nextPath, this.intentPath);
    } catch {
      // Fall back to direct write when rename is unavailable (e.g. mock adapters
      // that don't simulate cross-path renames). The staged `.next` stays
      // behind for readIntent, which adopts it even when rename keeps failing.
      await this.adapter.write(this.intentPath, json);
    }
  }

  private async readCurrentVersion(path: string): Promise<RecoveryVersion | null> {
    const stat = await this.adapter.stat(path);
    if (!stat) return null;
    const bytes = await this.adapter.readBinary(path);
    return { hash: await sha256Hex(bytes), size: bytes.byteLength };
  }

  private async assertBytesMatch(
    bytes: ArrayBuffer,
    expected: RecoveryVersion,
    label: string,
  ): Promise<void> {
    if (bytes.byteLength !== expected.size || await sha256Hex(bytes) !== expected.hash) {
      throw new Error(`${label}: hash or size mismatch`);
    }
  }

  private async ensureDir(): Promise<void> {
    const segments = this.recoveryDir.split("/");
    for (let i = 1; i <= segments.length; i++) {
      try { await this.adapter.mkdir(segments.slice(0, i).join("/")); } catch { /* already exists */ }
    }
  }

  private async removeIfExists(path: string): Promise<void> {
    try {
      if (await this.adapter.exists(path)) await this.adapter.remove(path);
    } catch { /* cleanup is retried by the next recovery pass */ }
  }
}

/**
 * Maintenance admission gate for the local recovery journal.
 *
 * The executor always journals under the shared runtime tmpDir, while the
 * active book's `bookPaths().tmpDir` moves for a WebDAV book. Reset, ancestor
 * cleanup and any other destructive maintenance must see a pending replacement
 * in either slot.
 */
export async function hasPendingLocalRecoveryJournal(
  adapter: DataAdapter,
  sharedTmpDir: string,
  bookTmpDir: string,
): Promise<boolean> {
  for (const tmpDir of new Set([sharedTmpDir, bookTmpDir])) {
    if (await new LocalRecoveryJournal(adapter, tmpDir).hasPendingRecovery()) {
      return true;
    }
  }
  return false;
}

function versionsEqual(a: RecoveryVersion | null, b: RecoveryVersion | null): boolean {
  return a === null ? b === null : b !== null && a.hash === b.hash && a.size === b.size;
}

/**
 * A process killed between truncating the target and writing its first chunk
 * leaves a zero-byte file. That content holds nothing to preserve, and the
 * recovery copy is the only intact version, so restoring it is strictly better
 * than retiring it together with the copy (「数据零丢失 > 文件零损坏 >
 * 单次同步」).
 *
 * A non-empty strict prefix (killed after the first chunk landed) is only
 * attributable when the caller can supply the content we were writing: the
 * staged download (`.part`) survives the crash, and `isProvenTornPrefix`
 * verifies it against `intent.downloaded` before comparing bytes. Without that
 * evidence the shape cannot be told apart from a legitimate user shrink and
 * stays `preserved-newer`. Never discard a recovery copy for unattributable
 * non-empty content. Without `expected` there is no restore target, so the
 * content also stays unattributed.
 */
function isTornWrite(
  current: RecoveryVersion | null,
  expected: RecoveryVersion | null,
): boolean {
  return current !== null && expected !== null && current.size === 0;
}

function isRecoveryVersion(value: unknown): value is RecoveryVersion {
  return typeof value === "object"
    && value !== null
    && typeof (value as RecoveryVersion).hash === "string"
    && typeof (value as RecoveryVersion).size === "number";
}

function isRecoveryIntent(value: unknown): value is LocalRecoveryIntent {
  if (typeof value !== "object" || value === null) return false;
  const version = (value as { version?: unknown }).version;
  if (version === 1) {
    const intent = value as Partial<LocalRecoveryIntentV1>;
    return typeof intent.targetPath === "string"
      && typeof intent.recoveryPath === "string"
      && (intent.recoveryMode === "copy" || intent.recoveryMode === "rename")
      && (intent.expected === null || isRecoveryVersion(intent.expected))
      && isRecoveryVersion(intent.downloaded)
      && typeof intent.createdAt === "number";
  }
  const intent = value as Partial<LocalRecoveryBundleIntentV2>;
  if (
    version !== 2
    || intent.kind !== "bundle-replacement"
    || !Array.isArray(intent.members)
    || intent.members.length < 2
    || intent.members.length > 3
    || typeof intent.createdAt !== "number"
  ) return false;
  const members = intent.members as unknown[];
  const targetPaths = new Set<string>();
  const recoveryPaths = new Set<string>();
  for (const value of members) {
    if (typeof value !== "object" || value === null) return false;
    const member = value as Partial<LocalRecoveryBundleMemberV2>;
    if (
      typeof member.targetPath !== "string"
      || member.targetPath.length === 0
      || targetPaths.has(member.targetPath)
      || typeof member.recoveryPath !== "string"
      || member.recoveryPath.length === 0
      || recoveryPaths.has(member.recoveryPath)
      || (member.expected !== null && !isRecoveryVersion(member.expected))
      || (member.downloaded !== null && !isRecoveryVersion(member.downloaded))
    ) return false;
    targetPaths.add(member.targetPath);
    recoveryPaths.add(member.recoveryPath);
  }
  return true;
}
