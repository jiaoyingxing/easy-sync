/**
 * Vault-local recovery records for a future active IndexedDB authority.
 *
 * These immutable records are never runtime authority and are not planner
 * input. They may only rebuild a new database after the selected IndexedDB
 * authority is missing and the complete committed record chain is exact.
 * StateManager/manifest wiring remains a separate cutover decision.
 */

import { compareText } from "./compare-text";
import { describeError, isRecord } from "../obsidian-compat";
import { retryIndexedDbTransaction, yieldToEventLoop } from "./indexeddb-transaction-retry";
import type { DataAdapter } from "obsidian";
import { sha256Hex } from "../crypto";
import type { RemoteNodeV2 } from "./remote-index-v2";
import {
  stateV2EnvelopeHeader,
  validateEnvelope,
  type FolderAnchorV2,
  type StateV2EnvelopeHeader,
  type SyncAnchorV2,
  type SyncStateEnvelopeV2,
} from "./state-envelope-v2";
import { sameSyncScope } from "./types";

const CHECKPOINT_PREFIX = "checkpoint-";
const COMMIT_PREFIX = "commit-";
const COMMIT_WITNESS_PREFIX = "confirmed-";
/** Append-only commit-witness log. Legacy per-commit `confirmed-N.json`
 *  records remain readable; new commits append one line here. */
const COMMIT_WITNESS_LOG_NAME = "confirmed.jsonl";
const COMMIT_WITNESS_LOG_KIND = "indexeddb-recovery-commit-witness-log";
const FILE_SUFFIX = ".json";
const STAGED_SUFFIX = ".next";

/**
 * Observation-only commit timing sink.
 *
 * The owning `StateManager` passes one mutable bucket object per checkpoint
 * commit; every layer that takes part adds the wall clock it measured to the
 * matching bucket and nothing here ever reads a value back. No commit,
 * validation, recovery or durability decision may branch on these numbers, and
 * none of them is persisted. The bucket names are the ones the
 * `v2 commit breakdown` diagnostic line reports.
 */
export interface StateV2CommitTimings {
  /** Record/row preparation and deep clones. */
  buildMs: number;
  /** Canonical serialization plus digests (envelope and recovery records). */
  canonicalMs: number;
  /** Durable side-record I/O: staged write, exact read-back, rename, witness. */
  recoveryMs: number;
  /** IndexedDB transaction and the metadata reads around it. */
  idbMs: number;
  /** Five-way split of `buildMs`; the five buckets sum to it. */
  build: StateV2CommitBuildTimings;
}

/**
 * Observation-only five-way split of `buildMs`, the same contract as its
 * parent sink: every bucket is written by instrumentation around one region,
 * read only by the `v2 commit breakdown` diagnostic line, never persisted and
 * never a decision input.
 *
 * - `prepareMs` — the durable ledger lookup and record rebinding a checkpoint
 *   batch does before it starts deriving.
 * - `cloneMs` — every `structuredClone` the commit pays for a header, a count
 *   projection or the prepared recovery rows.
 * - `reduceMs` — reducer derivation (identity projections, row merges, sorts)
 *   with the validations the reducers run themselves excluded, so reducer work
 *   and validation never overlap.
 * - `validateMs` — every `validateEnvelope` call the commit pays, in any layer
 *   (reducer input/output, ancestor attachment, candidate, publication owner).
 * - `diffMs` — the remote-node / anchor / folder-anchor row diff the recovery
 *   delta is computed from.
 */
export interface StateV2CommitBuildTimings {
  prepareMs: number;
  cloneMs: number;
  reduceMs: number;
  validateMs: number;
  diffMs: number;
}

/**
 * Add one measured build phase to its own bucket and to the parent `buildMs`,
 * so the five sub-buckets always sum to the bucket the diagnostic row already
 * reports. Measurement only.
 */
export function addBuildPhaseMs(
  timings: StateV2CommitTimings,
  phase: keyof StateV2CommitBuildTimings,
  elapsedMs: number,
): void {
  timings.buildMs += elapsedMs;
  timings.build[phase] += elapsedMs;
}

interface StateV2IndexedDbRecoveryCheckpointV1 {
  schemaVersion: 1;
  kind: "indexeddb-recovery-checkpoint";
  commitSeq: number;
  lifecycleEpoch: number;
  envelopeDigest: string;
  envelope: SyncStateEnvelopeV2;
  recordDigest: string;
}

interface StateV2IndexedDbRecoveryDeltaV1 {
  schemaVersion: 1;
  kind: "indexeddb-recovery-delta";
  previousCommitSeq: number;
  nextCommitSeq: number;
  previousEnvelopeDigest: string;
  nextEnvelopeDigest: string;
  nextHeader: StateV2EnvelopeHeader;
  remoteNodeUpserts: RemoteNodeV2[];
  remoteNodeDeletes: string[];
  anchorUpserts: SyncAnchorV2[];
  anchorDeletes: string[];
  folderAnchorUpserts: FolderAnchorV2[];
  folderAnchorDeletes: string[];
  recordDigest: string;
}

interface StateV2IndexedDbRecoveryCommitWitnessV1 {
  schemaVersion: 1;
  kind: "indexeddb-recovery-commit-witness";
  commitSeq: number;
  envelopeDigest: string;
  deltaRecordDigest: string;
  recordDigest: string;
}

interface StateV2IndexedDbRecoveryCommitWitnessLogHeaderV1 {
  schemaVersion: 1;
  kind: "indexeddb-recovery-commit-witness-log";
}

interface StateV2IndexedDbPreparedRecoveryDelta {
  previousCommitSeq: number;
  nextCommitSeq: number;
  previousEnvelopeDigest: string;
  nextEnvelopeDigest: string;
  recordDigest: string;
  remoteNodes: StateV2IndexedDbRecoveryRowChanges<RemoteNodeV2>;
  anchors: StateV2IndexedDbRecoveryRowChanges<SyncAnchorV2>;
  folderAnchors: StateV2IndexedDbRecoveryRowChanges<FolderAnchorV2>;
}

interface StateV2IndexedDbRecoveryRowChanges<T> {
  upserts: T[];
  deletes: string[];
}

interface StateV2IndexedDbFutureDeltaSnapshot {
  path: string;
  raw: string;
  delta: StateV2IndexedDbRecoveryDeltaV1;
}

export class StateV2IndexedDbRecoveryStore {
  /** Session cache for the recovery directory existence check. A missing
   *  directory surfaces as a write error on the next publication; that path
   *  clears the cache so the following commit recreates it. */
  private directoryReady = false;
  /** Session cache for the append-only witness log header/newline state. */
  private witnessLogHeaderReady = false;
  private witnessLogNeedsNewline = false;
  /** Witnesses waiting for the background append lane (FIFO, coalesced). */
  private pendingCommitWitnesses: StateV2IndexedDbRecoveryCommitWitnessV1[] = [];
  private witnessFlushTail: Promise<void> = Promise.resolve();
  private witnessFlushRunning = false;
  private witnessFlushError: unknown = null;

  constructor(
    private readonly adapter: DataAdapter,
    readonly directory: string,
    private readonly onDiscardedStagedRecord?: (
      path: string,
      error: unknown,
    ) => void,
  ) {
    if (!directory || directory.endsWith("/")) {
      throw new Error(
        "IndexedDB recovery POC directory must be a non-empty normalized path",
      );
    }
  }

  checkpointPath(commitSeq: number): string {
    return `${this.directory}/${CHECKPOINT_PREFIX}${formatSeq(commitSeq)}${FILE_SUFFIX}`;
  }

  deltaPath(nextCommitSeq: number): string {
    return `${this.directory}/${COMMIT_PREFIX}${formatSeq(nextCommitSeq)}${FILE_SUFFIX}`;
  }

  commitWitnessPath(commitSeq: number): string {
    return `${this.directory}/${COMMIT_WITNESS_PREFIX}${formatSeq(commitSeq)}${FILE_SUFFIX}`;
  }

  commitWitnessLogPath(): string {
    return `${this.directory}/${COMMIT_WITNESS_LOG_NAME}`;
  }

  /**
   * Read the append-only witness log.
   *
   * A file whose last line has no terminating newline was interrupted during
   * an append; that tail is ignored because it was never a complete record.
   * A malformed *complete* line or header fails closed. Duplicate commit
   * sequences are accepted only when they carry the same record digest.
   * Legacy `confirmed-N.json` records are read separately by the callers.
   */
  private async readCommitWitnessLog(): Promise<{
    witnesses: StateV2IndexedDbRecoveryCommitWitnessV1[];
    needsNewline: boolean;
    headerReady: boolean;
  }> {
    const path = this.commitWitnessLogPath();
    let raw: string;
    try {
      raw = await this.adapter.read(path);
    } catch {
      return { witnesses: [], needsNewline: false, headerReady: false };
    }
    if (raw.length === 0) {
      return { witnesses: [], needsNewline: false, headerReady: false };
    }
    const needsNewline = !raw.endsWith("\n");
    const lines = raw.split("\n");
    // Drop the trailing empty segment (complete file) or the partial line left
    // by an interrupted append.
    lines.pop();
    if (lines.length === 0) {
      // Only a partial header is present; the next append rewrites the header.
      return { witnesses: [], needsNewline, headerReady: false };
    }
    let header: unknown;
    try {
      header = JSON.parse(lines[0]);
    } catch {
      throw new Error(
        "IndexedDB recovery commit witness log header is unreadable",
      );
    }
    if (
      !isRecord(header)
      || header.schemaVersion !== 1
      || header.kind !== COMMIT_WITNESS_LOG_KIND
    ) {
      throw new Error(
        "IndexedDB recovery commit witness log header is unsupported",
      );
    }
    const byCommitSeq = new Map<
      number,
      StateV2IndexedDbRecoveryCommitWitnessV1
    >();
    for (const line of lines.slice(1)) {
      if (line.trim() === "") continue;
      const value = await parseAndVerifyRecord(line);
      if (value.kind !== "indexeddb-recovery-commit-witness") {
        throw new Error(
          "IndexedDB recovery commit witness log entry is unsupported",
        );
      }
      const existing = byCommitSeq.get(value.commitSeq);
      if (existing && existing.recordDigest !== value.recordDigest) {
        throw new Error(
          "IndexedDB recovery commit witness log contains conflicting entries",
        );
      }
      byCommitSeq.set(value.commitSeq, value);
    }
    return {
      witnesses: [...byCommitSeq.values()].sort(
        (left, right) => left.commitSeq - right.commitSeq,
      ),
      needsNewline,
      headerReady: true,
    };
  }

  /** Append one witness synchronously. The first append of a session uses this
   *  path so the log header exists before later commits rely on the coalescing
   *  background lane. */
  private async appendCommitWitness(
    witness: StateV2IndexedDbRecoveryCommitWitnessV1,
  ): Promise<void> {
    await this.appendCommitWitnessBatch([witness]);
  }

  /** Append one or more witnesses. The header and first line are one write;
   *  later lines use `adapter.append` (or a read+rewrite fallback). */
  private async appendCommitWitnessBatch(
    witnesses: readonly StateV2IndexedDbRecoveryCommitWitnessV1[],
  ): Promise<void> {
    if (witnesses.length === 0) return;
    await this.ensureDirectory();
    const path = this.commitWitnessLogPath();
    if (!this.witnessLogHeaderReady) {
      const state = await this.readCommitWitnessLog();
      this.witnessLogHeaderReady = state.headerReady;
      this.witnessLogNeedsNewline = state.needsNewline;
    }
    const lines = witnesses
      .map((witness) => `${JSON.stringify(witness)}\n`)
      .join("");
    try {
      if (!this.witnessLogHeaderReady) {
        const header: StateV2IndexedDbRecoveryCommitWitnessLogHeaderV1 = {
          schemaVersion: 1,
          kind: COMMIT_WITNESS_LOG_KIND,
        };
        await this.adapter.write(path, `${JSON.stringify(header)}\n${lines}`);
        this.witnessLogHeaderReady = true;
        this.witnessLogNeedsNewline = false;
        return;
      }
      if (this.witnessLogNeedsNewline) {
        // A crash left a partial final line. Sealing it would turn that tail
        // into a complete malformed record on the next read, so truncate to the
        // last complete line and rewrite the log with the new lines instead.
        const raw = await this.adapter.read(path);
        const lastNewline = raw.lastIndexOf("\n");
        const repaired = lastNewline >= 0 ? raw.slice(0, lastNewline + 1) : "";
        await this.adapter.write(path, `${repaired}${lines}`);
        this.witnessLogNeedsNewline = false;
        return;
      }
      const adapter = this.adapter as DataAdapter & {
        append?: (path: string, data: string) => Promise<void>;
      };
      if (typeof adapter.append === "function") {
        await adapter.append.call(adapter, path, lines);
      } else {
        const existing = await this.adapter.read(path);
        await this.adapter.write(path, `${existing}${lines}`);
      }
      this.witnessLogNeedsNewline = false;
    } catch (error) {
      // The log or its directory may have vanished; re-prove both on the next
      // commit instead of appending into an unknown tail.
      this.directoryReady = false;
      this.witnessLogHeaderReady = false;
      throw error;
    }
  }

  /** Queue one witness for the background append lane. A single FIFO flush
   *  coalesces all witnesses that arrive before it starts, so several batch
   *  commits share one append. */
  private enqueueCommitWitness(
    witness: StateV2IndexedDbRecoveryCommitWitnessV1,
  ): void {
    if (this.witnessFlushError !== null) throw this.witnessFlushFailure();
    this.pendingCommitWitnesses.push(witness);
    if (this.witnessFlushRunning) return;
    this.witnessFlushRunning = true;
    this.witnessFlushTail = Promise.resolve().then(async () => {
      try {
        while (this.pendingCommitWitnesses.length > 0) {
          const batch = this.pendingCommitWitnesses.splice(0);
          await this.appendCommitWitnessBatch(batch);
        }
      } catch (error) {
        this.witnessFlushError = error;
        throw error;
      } finally {
        this.witnessFlushRunning = false;
      }
    });
    // The next commit or settle observes the stored error; keep the rejected
    // tail from surfacing as an unhandled rejection when no one is waiting.
    void this.witnessFlushTail.catch(() => undefined);
  }

  /** Await every queued witness append. Required before any recovery read and
   *  at round end or shutdown. */
  async settleCommitWitnesses(): Promise<void> {
    for (;;) {
      await this.witnessFlushTail.catch(() => undefined);
      if (this.witnessFlushError !== null) {
        throw this.witnessFlushFailure();
      }
      if (!this.witnessFlushRunning && this.pendingCommitWitnesses.length === 0) {
        return;
      }
    }
  }

  private witnessFlushFailure(): Error {
    const error = this.witnessFlushError;
    return error instanceof Error
      ? error
      : new Error(describeError(error));
  }

  /** Resolve one witness from the append log or a legacy per-commit file. */
  private async readCommitWitnessForSeq(
    commitSeq: number,
  ): Promise<StateV2IndexedDbRecoveryCommitWitnessV1 | null> {
    const log = await this.readCommitWitnessLog();
    const fromLog = log.witnesses.find(
      (witness) => witness.commitSeq === commitSeq,
    );
    const legacyPath = this.commitWitnessPath(commitSeq);
    if (!await this.adapter.exists(legacyPath)) return fromLog ?? null;
    const legacy = await this.readCommitWitness(legacyPath);
    if (fromLog && fromLog.recordDigest !== legacy.recordDigest) {
      throw new Error(
        "IndexedDB recovery commit witness log conflicts with a legacy record",
      );
    }
    return legacy;
  }

  async needsCommitWitness(commitSeq: number): Promise<boolean> {
    await this.settleCommitWitnesses();
    await this.ensureDirectory();
    await this.recoverStagedRecords();
    const deltaPath = this.deltaPath(commitSeq);
    const hasDelta = await this.adapter.exists(deltaPath);
    const witness = await this.readCommitWitnessForSeq(commitSeq);
    if (!hasDelta) {
      if (witness) {
        // A compaction checkpoint at or beyond this sequence already proves
        // that state was committed, and compaction deletes the covered deltas
        // before it rewrites the log. A witness left behind by an interrupted
        // rewrite is therefore stale bookkeeping, not lost authority; the
        // checkpoint is the stronger evidence. Only when no covering
        // checkpoint exists does the pair stay genuinely inconsistent.
        if (await this.adapter.exists(this.checkpointPath(commitSeq))) {
          return false;
        }
        throw new Error(
          "IndexedDB recovery commit witness is missing its delta",
        );
      }
      return false;
    }
    const delta = await this.readDelta(deltaPath);
    if (!witness) return true;
    if (
      witness.envelopeDigest !== delta.nextEnvelopeDigest
      || witness.deltaRecordDigest !== delta.recordDigest
    ) {
      throw new Error(
        "IndexedDB recovery commit witness does not bind its delta",
      );
    }
    return false;
  }

  async publishCheckpoint(
    envelope: SyncStateEnvelopeV2,
  ): Promise<void> {
    validateEnvelope(envelope);
    await this.ensureDirectory();
    const unsigned = {
      schemaVersion: 1 as const,
      kind: "indexeddb-recovery-checkpoint" as const,
      commitSeq: envelope.meta.commitSeq,
      lifecycleEpoch: envelope.meta.lifecycleEpoch,
      envelopeDigest: await digestValidatedEnvelope(envelope),
      envelope: structuredClone(envelope),
    };
    const checkpoint: StateV2IndexedDbRecoveryCheckpointV1 = {
      ...unsigned,
      recordDigest: await canonicalRecordDigest(unsigned),
    };
    await this.publishImmutable(
      this.checkpointPath(envelope.meta.commitSeq),
      checkpoint,
    );
  }

  /**
   * Read-only history of one remote identity across the persisted commit
   * delta chain (newest first). This is diagnostic/confirmation evidence,
   * never runtime authority; the chain is append-only and unbounded today,
   * so callers must bound results with `limit`.
   */
  async remoteNodeHistory(
    driveId: string,
    limit = 64,
  ): Promise<Array<{
    commitSeq: number;
    updatedAt: number;
    kind: "upsert" | "delete";
    node: RemoteNodeV2 | null;
  }>> {
    const boundedLimit = Number.isSafeInteger(limit) && limit >= 1
      ? limit
      : 64;
    await this.ensureDirectory();
    const listed = await this.adapter.list(this.directory);
    const seqByPath = new Map<string, number>();
    for (const name of listed.files ?? []) {
      if (!name.startsWith(`${this.directory}/`)) continue;
      const base = name.slice(this.directory.length + 1);
      if (!base.startsWith(COMMIT_PREFIX) || !base.endsWith(FILE_SUFFIX)) {
        continue;
      }
      const seq = Number(
        base.slice(COMMIT_PREFIX.length, -FILE_SUFFIX.length),
      );
      if (!Number.isSafeInteger(seq) || seq < 1) continue;
      seqByPath.set(name, seq);
    }
    const ordered = [...seqByPath.entries()]
      .sort((left, right) => right[1] - left[1]);
    const events: Array<{
      commitSeq: number;
      updatedAt: number;
      kind: "upsert" | "delete";
      node: RemoteNodeV2 | null;
    }> = [];
    for (const [path, seq] of ordered) {
      if (events.length >= boundedLimit) break;
      let delta: StateV2IndexedDbRecoveryDeltaV1;
      try {
        delta = await this.readDelta(path);
      } catch {
        continue; // unreadable record: history stays best-effort
      }
      const stat = await this.adapter.stat(path);
      const updatedAt = stat?.mtime ?? 0;
      if (delta.remoteNodeDeletes.includes(driveId)) {
        events.push({
          commitSeq: seq,
          updatedAt,
          kind: "delete",
          node: null,
        });
        if (events.length >= boundedLimit) break;
      }
      const node = delta.remoteNodeUpserts.find(
        (entry) => entry.id === driveId,
      );
      if (node) {
        events.push({ commitSeq: seq, updatedAt, kind: "upsert", node });
      }
    }
    return events;
  }

  async prepareDelta(
    previous: SyncStateEnvelopeV2,
    next: SyncStateEnvelopeV2,
    options: {
      previousEnvelopeDigest?: string;
      timings?: StateV2CommitTimings;
    } = {},
  ): Promise<StateV2IndexedDbPreparedRecoveryDelta> {
    const validateStartedAt = performance.now();
    validateEnvelope(previous);
    validateEnvelope(next);
    if (options.timings) {
      addBuildPhaseMs(options.timings, "validateMs", performance.now() - validateStartedAt);
    }
    return this.prepareValidatedDelta(previous, next, options);
  }

  /**
   * Hot-path variant for an owner that already validated and retained the
   * exact previous envelope, and has validated the exact next envelope once.
   * Callers must not pass independently reconstructed or unchecked values.
   */
  async prepareValidatedDelta(
    previous: SyncStateEnvelopeV2,
    next: SyncStateEnvelopeV2,
    options: {
      previousEnvelopeDigest?: string;
      timings?: StateV2CommitTimings;
    } = {},
  ): Promise<StateV2IndexedDbPreparedRecoveryDelta> {
    const timings = options.timings;
    if (!sameSyncScope(previous.scope, next.scope)) {
      throw new Error("IndexedDB recovery delta cannot change sync scope");
    }
    if (next.meta.commitSeq !== previous.meta.commitSeq + 1) {
      throw new Error(
        "IndexedDB recovery delta must advance exactly one commit sequence",
      );
    }
    if (next.meta.lifecycleEpoch < previous.meta.lifecycleEpoch) {
      throw new Error(
        "IndexedDB recovery delta cannot move lifecycle epoch backwards",
      );
    }
    const directoryStartedAt = performance.now();
    await this.ensureDirectory();
    if (timings) timings.recoveryMs += performance.now() - directoryStartedAt;
    const diffStartedAt = performance.now();
    const remoteNodes = diffRows(
      previous.remoteIndex.itemsById,
      next.remoteIndex.itemsById,
    );
    const anchors = diffRows(
      previous.anchors.byAnchorId,
      next.anchors.byAnchorId,
    );
    const folderAnchors = diffRows(
      previous.folderAnchors?.byAnchorId ?? {},
      next.folderAnchors?.byAnchorId ?? {},
    );
    if (timings) {
      addBuildPhaseMs(timings, "diffMs", performance.now() - diffStartedAt);
    }
    const previousDigestStartedAt = performance.now();
    const previousEnvelopeDigest = options.previousEnvelopeDigest
      ?? await digestValidatedEnvelope(previous);
    if (timings) {
      timings.canonicalMs += performance.now() - previousDigestStartedAt;
    }
    if (!isSha256Hex(previousEnvelopeDigest)) {
      throw new Error(
        "IndexedDB recovery previous envelope digest is invalid",
      );
    }
    const nextDigestStartedAt = performance.now();
    const nextEnvelopeDigest = await digestValidatedEnvelope(next);
    if (timings) {
      timings.canonicalMs += performance.now() - nextDigestStartedAt;
    }
    const headerStartedAt = performance.now();
    const unsigned = {
      schemaVersion: 1 as const,
      kind: "indexeddb-recovery-delta" as const,
      previousCommitSeq: previous.meta.commitSeq,
      nextCommitSeq: next.meta.commitSeq,
      previousEnvelopeDigest,
      nextEnvelopeDigest,
      nextHeader: stateV2EnvelopeHeader(next),
      remoteNodeUpserts: remoteNodes.upserts,
      remoteNodeDeletes: remoteNodes.deletes,
      anchorUpserts: anchors.upserts,
      anchorDeletes: anchors.deletes,
      folderAnchorUpserts: folderAnchors.upserts,
      folderAnchorDeletes: folderAnchors.deletes,
    };
    if (timings) {
      addBuildPhaseMs(timings, "cloneMs", performance.now() - headerStartedAt);
    }
    const recordDigestStartedAt = performance.now();
    const delta: StateV2IndexedDbRecoveryDeltaV1 = {
      ...unsigned,
      recordDigest: await canonicalRecordDigest(unsigned),
    };
    if (timings) {
      timings.canonicalMs += performance.now() - recordDigestStartedAt;
    }
    const publishStartedAt = performance.now();
    await this.publishImmutable(
      this.deltaPath(next.meta.commitSeq),
      delta,
    );
    if (timings) timings.recoveryMs += performance.now() - publishStartedAt;
    const cloneStartedAt = performance.now();
    const prepared = {
      previousCommitSeq: delta.previousCommitSeq,
      nextCommitSeq: delta.nextCommitSeq,
      previousEnvelopeDigest: delta.previousEnvelopeDigest,
      nextEnvelopeDigest: delta.nextEnvelopeDigest,
      recordDigest: delta.recordDigest,
      remoteNodes: structuredClone(remoteNodes),
      anchors: structuredClone(anchors),
      folderAnchors: structuredClone(folderAnchors),
    };
    if (timings) {
      addBuildPhaseMs(timings, "cloneMs", performance.now() - cloneStartedAt);
    }
    return prepared;
  }

  async confirmCommittedDelta(
    committed: SyncStateEnvelopeV2,
    expectedEnvelopeDigest?: string,
    timings?: StateV2CommitTimings,
  ): Promise<void> {
    const validateStartedAt = performance.now();
    validateEnvelope(committed);
    if (timings) {
      addBuildPhaseMs(timings, "validateMs", performance.now() - validateStartedAt);
    }
    await this.confirmValidatedCommittedDelta(
      committed,
      expectedEnvelopeDigest,
      timings,
    );
  }

  /**
   * Hot-path variant paired with prepareValidatedDelta. The owner must pass
   * the same validated envelope and digest that its transaction committed.
   */
  async confirmValidatedCommittedDelta(
    committed: SyncStateEnvelopeV2,
    expectedEnvelopeDigest?: string,
    timings?: StateV2CommitTimings,
  ): Promise<void> {
    const directoryStartedAt = performance.now();
    await this.ensureDirectory();
    if (timings) timings.recoveryMs += performance.now() - directoryStartedAt;
    const readStartedAt = performance.now();
    const delta = await this.readDelta(
      this.deltaPath(committed.meta.commitSeq),
    );
    if (timings) timings.recoveryMs += performance.now() - readStartedAt;
    const digestStartedAt = performance.now();
    const envelopeDigest = expectedEnvelopeDigest
      ?? await digestValidatedEnvelope(committed);
    if (timings) timings.canonicalMs += performance.now() - digestStartedAt;
    if (!isSha256Hex(envelopeDigest)) {
      throw new Error(
        "IndexedDB recovery commit witness digest is invalid",
      );
    }
    if (
      delta.nextCommitSeq !== committed.meta.commitSeq
      || delta.nextEnvelopeDigest !== envelopeDigest
    ) {
      throw new Error(
        "IndexedDB recovery commit witness does not match committed state",
      );
    }
    const headerStartedAt = performance.now();
    const unsigned = {
      schemaVersion: 1 as const,
      kind: "indexeddb-recovery-commit-witness" as const,
      commitSeq: committed.meta.commitSeq,
      envelopeDigest,
      deltaRecordDigest: delta.recordDigest,
    };
    if (timings) {
      addBuildPhaseMs(timings, "cloneMs", performance.now() - headerStartedAt);
    }
    const recordDigestStartedAt = performance.now();
    const witness: StateV2IndexedDbRecoveryCommitWitnessV1 = {
      ...unsigned,
      recordDigest: await canonicalRecordDigest(unsigned),
    };
    if (timings) {
      timings.canonicalMs += performance.now() - recordDigestStartedAt;
    }
    const publishStartedAt = performance.now();
    if (this.witnessFlushError !== null) throw this.witnessFlushFailure();
    if (!this.witnessLogHeaderReady) {
      await this.appendCommitWitness(witness);
    } else {
      this.enqueueCommitWitness(witness);
    }
    if (timings) timings.recoveryMs += performance.now() - publishStartedAt;
  }

  /**
   * Retires exactly one future prepared delta that an already selected and
   * fully verified active database proves was never committed. This is not a
   * database-loss recovery path: callers must reverify the active database
   * before and after the only destructive step.
   */
  async retireUncommittedFutureDelta(
    active: SyncStateEnvelopeV2,
    expectedEnvelopeDigest: string,
    reverifyActive: () => Promise<void>,
  ): Promise<boolean> {
    validateEnvelope(active);
    if (
      !isSha256Hex(expectedEnvelopeDigest)
      || await digestValidatedEnvelope(active) !== expectedEnvelopeDigest
    ) {
      throw new Error(
        "IndexedDB recovery active envelope digest does not match",
      );
    }
    await this.settleCommitWitnesses();
    await this.ensureDirectory();
    await this.recoverStagedRecords();
    const observed = await this.readFutureDeltaSnapshot(
      active,
      expectedEnvelopeDigest,
    );
    if (!observed) return false;

    // Protect the exact database revision before removing its disproven tail.
    await this.publishCheckpoint(active);
    await this.assertExactCheckpoint(active, expectedEnvelopeDigest);
    await reverifyActive();

    // Re-read every relevant byte after the checkpoint and database proof.
    await this.recoverStagedRecords();
    const confirmed = await this.readFutureDeltaSnapshot(
      active,
      expectedEnvelopeDigest,
    );
    if (
      !confirmed
      || confirmed.path !== observed.path
      || confirmed.raw !== observed.raw
      || confirmed.delta.recordDigest !== observed.delta.recordDigest
    ) {
      throw new Error(
        "IndexedDB recovery future prepared delta changed during reconciliation",
      );
    }
    if (await this.adapter.exists(`${confirmed.path}${STAGED_SUFFIX}`)) {
      throw new Error(
        "IndexedDB recovery future prepared delta still has staged state",
      );
    }
    if (
      await this.readCommitWitnessForSeq(confirmed.delta.nextCommitSeq)
    ) {
      throw new Error(
        "IndexedDB recovery future commit witness blocks delta retirement",
      );
    }

    await this.removeExactRecord(confirmed.path, confirmed.raw);
    if (await this.adapter.exists(`${confirmed.path}${STAGED_SUFFIX}`)) {
      throw new Error(
        "IndexedDB recovery future prepared staging survived retirement",
      );
    }
    if (
      await this.readFutureDeltaSnapshot(active, expectedEnvelopeDigest)
        !== null
    ) {
      throw new Error(
        "IndexedDB recovery future prepared delta survived retirement",
      );
    }
    await this.assertExactCheckpoint(active, expectedEnvelopeDigest);
    await reverifyActive();
    return true;
  }

  async rebuild(): Promise<SyncStateEnvelopeV2> {
    await this.settleCommitWitnesses();
    await this.ensureDirectory();
    await this.recoverStagedRecords();
    const { files } = await this.adapter.list(this.directory);
    const checkpointPaths = files
      .filter((path) => isCommittedCheckpointPath(this.directory, path))
      .sort();
    if (checkpointPaths.length === 0) {
      throw new Error("IndexedDB recovery checkpoint is missing");
    }
    const checkpoints = await Promise.all(
      checkpointPaths.map((path) => this.readCheckpoint(path)),
    );
    checkpoints.sort((left, right) => left.commitSeq - right.commitSeq);
    const checkpoint = checkpoints[checkpoints.length - 1];
    let current = structuredClone(checkpoint.envelope);
    let currentDigest = checkpoint.envelopeDigest;

    const deltaPaths = files
      .filter((path) => isCommittedDeltaPath(this.directory, path))
      .sort();
    const deltas = await Promise.all(
      deltaPaths.map((path) => this.readDelta(path)),
    );
    deltas.sort((left, right) => left.nextCommitSeq - right.nextCommitSeq);
    const commitWitnessPaths = files
      .filter((path) => isCommittedWitnessPath(this.directory, path))
      .sort();
    const legacyWitnesses = await Promise.all(
      commitWitnessPaths.map((path) => this.readCommitWitness(path)),
    );
    const witnessLog = await this.readCommitWitnessLog();
    const witnessByCommitSeq = new Map<
      number,
      StateV2IndexedDbRecoveryCommitWitnessV1
    >();
    for (const witness of [...legacyWitnesses, ...witnessLog.witnesses]) {
      const existing = witnessByCommitSeq.get(witness.commitSeq);
      if (existing && existing.recordDigest !== witness.recordDigest) {
        throw new Error(
          "IndexedDB recovery commit witness log conflicts with a legacy record",
        );
      }
      witnessByCommitSeq.set(witness.commitSeq, witness);
    }
    const commitWitnesses = [...witnessByCommitSeq.values()];
    const deltaByCommitSeq = new Map(
      deltas.map((delta) => [delta.nextCommitSeq, delta]),
    );
    for (const witness of commitWitnesses) {
      if (
        witness.commitSeq > checkpoint.commitSeq
        && !deltaByCommitSeq.has(witness.commitSeq)
      ) {
        throw new Error(
          "IndexedDB recovery commit witness is missing its delta",
        );
      }
    }
    for (const delta of deltas) {
      if (delta.nextCommitSeq <= current.meta.commitSeq) continue;
      const witness = witnessByCommitSeq.get(delta.nextCommitSeq);
      if (!witness) {
        throw new Error(
          "IndexedDB recovery prepared delta has no commit witness",
        );
      }
      if (
        witness.envelopeDigest !== delta.nextEnvelopeDigest
        || witness.deltaRecordDigest !== delta.recordDigest
      ) {
        throw new Error(
          "IndexedDB recovery commit witness does not bind its delta",
        );
      }
      if (
        delta.previousCommitSeq !== current.meta.commitSeq
        || delta.nextCommitSeq !== current.meta.commitSeq + 1
      ) {
        throw new Error(
          "IndexedDB recovery delta sequence contains a gap or branch",
        );
      }
      if (delta.previousEnvelopeDigest !== currentDigest) {
        throw new Error(
          "IndexedDB recovery delta previous digest does not match",
        );
      }
      current = applyDelta(current, delta);
      currentDigest =
        await digestValidatedEnvelope(current);
      if (currentDigest !== delta.nextEnvelopeDigest) {
        throw new Error(
          "IndexedDB recovery delta did not rebuild its bound envelope",
        );
      }
    }
    return current;
  }

  async compact(
    envelope: SyncStateEnvelopeV2,
  ): Promise<void> {
    await this.settleCommitWitnesses();
    await this.publishCheckpoint(envelope);
    const exact = await this.readCheckpoint(
      this.checkpointPath(envelope.meta.commitSeq),
    );
    if (
      exact.commitSeq !== envelope.meta.commitSeq
      || exact.envelopeDigest
        !== await digestValidatedEnvelope(envelope)
    ) {
      throw new Error("IndexedDB recovery checkpoint compaction is not exact");
    }
    const { files } = await this.adapter.list(this.directory);
    for (const path of files) {
      const checkpointSeq = parseCommittedSeq(
        this.directory,
        path,
        CHECKPOINT_PREFIX,
      );
      const deltaSeq = parseCommittedSeq(
        this.directory,
        path,
        COMMIT_PREFIX,
      );
      const witnessSeq = parseCommittedSeq(
        this.directory,
        path,
        COMMIT_WITNESS_PREFIX,
      );
      if (
        (checkpointSeq !== null && checkpointSeq < envelope.meta.commitSeq)
        || (deltaSeq !== null && deltaSeq <= envelope.meta.commitSeq)
        || (witnessSeq !== null && witnessSeq <= envelope.meta.commitSeq)
      ) {
        await this.removeRecoveryRecordIfPresent(path);
      }
    }
    await this.compactCommitWitnessLog(envelope.meta.commitSeq);
  }

  /** Rewrite the append-only witness log without entries already covered by
   *  the compaction checkpoint. The rewrite goes through a staged exact
   *  read-back and rename; a crash leaves the old log intact, and the leftover
   *  staged file is ignored until the next compaction overwrites it. */
  private async compactCommitWitnessLog(upToSeq: number): Promise<void> {
    const state = await this.readCommitWitnessLog();
    if (!state.headerReady) return;
    const keep = state.witnesses.filter(
      (witness) => witness.commitSeq > upToSeq,
    );
    if (keep.length === state.witnesses.length) return;
    const header: StateV2IndexedDbRecoveryCommitWitnessLogHeaderV1 = {
      schemaVersion: 1,
      kind: COMMIT_WITNESS_LOG_KIND,
    };
    const serialized = `${JSON.stringify(header)}\n${
      keep.map((witness) => `${JSON.stringify(witness)}\n`).join("")
    }`;
    const path = this.commitWitnessLogPath();
    const staged = `${path}${STAGED_SUFFIX}`;
    await this.adapter.write(staged, serialized);
    if (await this.adapter.read(staged) !== serialized) {
      throw new Error(
        "IndexedDB recovery commit witness log compaction failed exact read-back",
      );
    }
    // The staged bytes are exact, so replacing the log is the only remaining
    // step. `adapter.rename` refuses to overwrite an existing destination on
    // Windows desktop ("Destination file already exists!"), and the deltas this
    // compaction already deleted are unrecoverable by then: failing here used
    // to leave "witness without delta" behind and lock the next load. Removing
    // the target first is the in-repo pattern for an overwrite rename
    // (corrupt-state-recovery-hold-v2), and the staged file still holds the
    // only authoritative copy until the rename lands.
    await this.removeRecoveryRecordIfPresent(path);
    await this.adapter.rename(staged, path);
    if (await this.adapter.read(path) !== serialized) {
      throw new Error(
        "IndexedDB recovery commit witness log compaction failed after rename",
      );
    }
    this.witnessLogHeaderReady = true;
    this.witnessLogNeedsNewline = false;
  }

  /** Idempotent retirement for compaction: a WebKit auto-commit error can
   *  arrive after the bytes were already removed, so the retry only proves
   *  absence instead of repeating `remove` blindly. */
  private async removeRecoveryRecordIfPresent(path: string): Promise<void> {
    await retryIndexedDbTransaction(async () => {
      if (await this.adapter.exists(path)) await this.adapter.remove(path);
    });
  }

  async shouldCompact(
    commitSeq: number,
    minimumStaleRecords = 512,
  ): Promise<boolean> {
    if (
      !Number.isSafeInteger(commitSeq)
      || commitSeq < 1
      || !Number.isSafeInteger(minimumStaleRecords)
      || minimumStaleRecords < 1
    ) {
      throw new Error("IndexedDB recovery compaction threshold is invalid");
    }
    await this.settleCommitWitnesses();
    await this.ensureDirectory();
    const { files } = await this.adapter.list(this.directory);
    let staleRecords = 0;
    for (const path of files) {
      const checkpointSeq = parseCommittedSeq(
        this.directory,
        path,
        CHECKPOINT_PREFIX,
      );
      const deltaSeq = parseCommittedSeq(
        this.directory,
        path,
        COMMIT_PREFIX,
      );
      const witnessSeq = parseCommittedSeq(
        this.directory,
        path,
        COMMIT_WITNESS_PREFIX,
      );
      if (
        (checkpointSeq !== null && checkpointSeq < commitSeq)
        || (deltaSeq !== null && deltaSeq <= commitSeq)
        || (witnessSeq !== null && witnessSeq <= commitSeq)
      ) {
        staleRecords += 1;
        if (staleRecords >= minimumStaleRecords) return true;
      }
    }
    const witnessLog = await this.readCommitWitnessLog();
    const staleLogWitnesses = witnessLog.witnesses.filter(
      (witness) => witness.commitSeq <= commitSeq,
    ).length;
    return staleRecords + staleLogWitnesses >= minimumStaleRecords;
  }

  private async publishImmutable(
    target: string,
    value:
      | StateV2IndexedDbRecoveryCheckpointV1
      | StateV2IndexedDbRecoveryDeltaV1
      | StateV2IndexedDbRecoveryCommitWitnessV1,
  ): Promise<void> {
    try {
      await retryIndexedDbTransaction(
        () => this.publishImmutableOnce(target, value),
      );
    } catch (error) {
      // The cached directory proof is only valid while writes keep working.
      // A failed publication may mean the directory vanished; clear it so the
      // next commit re-proves it instead of writing into a missing parent.
      this.directoryReady = false;
      throw error;
    }
  }

  private async publishImmutableOnce(
    target: string,
    value:
      | StateV2IndexedDbRecoveryCheckpointV1
      | StateV2IndexedDbRecoveryDeltaV1
      | StateV2IndexedDbRecoveryCommitWitnessV1,
  ): Promise<void> {
    const serialized = canonicalJson(value);
    const staged = `${target}${STAGED_SUFFIX}`;
    if (await this.adapter.exists(target)) {
      if (await this.adapter.read(target) !== serialized) {
        throw new Error(
          "IndexedDB recovery target already contains different bytes",
        );
      }
      if (await this.adapter.exists(staged)) {
        if (await this.adapter.read(staged) !== serialized) {
          throw new Error(
            "IndexedDB recovery committed and staged records differ",
          );
        }
        await this.adapter.remove(staged);
      }
      return;
    }
    // The target is absent, so this publication owns the commit sequence: a
    // stale `.next` from a crashed attempt is uncommitted and is deliberately
    // overwritten here. The target-exists branch above keeps the strict
    // committed/staged disagreement guard; the retired-future-delta path keeps
    // its own two-file comparison. Writing directly removes one `exists` from
    // the normal immutable-publication path.
    await this.adapter.write(staged, serialized);
    // The exact read-back happens once, before the move: it proves that the
    // bytes about to become an immutable committed record are the intended
    // ones, and a mismatch still rejects while the target path is absent, so a
    // bad write can never enter the committed record set. The former second
    // read-back after `rename` re-read the same bytes this check had already
    // verified; the only new thing it could observe was a rename that rewrote
    // content, so it added no proof about the committed bytes and no crash
    // coverage — a crash between `rename` and a read leaves the target either
    // absent or complete, exactly as before. Dropping it removes one full read
    // of the record per immutable publication without relaxing that invariant.
    if (await this.adapter.read(staged) !== serialized) {
      throw new Error("IndexedDB recovery staging failed exact read-back");
    }
    await this.adapter.rename(staged, target);
  }

  private async readFutureDeltaSnapshot(
    active: SyncStateEnvelopeV2,
    activeDigest: string,
  ): Promise<StateV2IndexedDbFutureDeltaSnapshot | null> {
    const currentSeq = active.meta.commitSeq;
    const expectedNextSeq = currentSeq + 1;
    const { files } = await this.adapter.list(this.directory);
    let candidate: StateV2IndexedDbFutureDeltaSnapshot | null = null;
    for (const path of files) {
      const checkpointSeq = parseCommittedSeq(
        this.directory,
        path,
        CHECKPOINT_PREFIX,
      );
      if (checkpointSeq !== null && checkpointSeq > currentSeq) {
        await this.readCheckpoint(path);
        throw new Error(
          "IndexedDB recovery future checkpoint blocks delta retirement",
        );
      }
      const witnessSeq = parseCommittedSeq(
        this.directory,
        path,
        COMMIT_WITNESS_PREFIX,
      );
      if (witnessSeq !== null && witnessSeq > currentSeq) {
        await this.readCommitWitness(path);
        throw new Error(
          "IndexedDB recovery future commit witness blocks delta retirement",
        );
      }
      const deltaSeq = parseCommittedSeq(
        this.directory,
        path,
        COMMIT_PREFIX,
      );
      if (deltaSeq === null || deltaSeq <= currentSeq) continue;
      if (deltaSeq !== expectedNextSeq || candidate) {
        await this.readDelta(path);
        throw new Error(
          "IndexedDB recovery future delta contains a gap or branch",
        );
      }
      const raw = await this.adapter.read(path);
      const delta = await this.readDeltaRaw(path, raw);
      candidate = { path, raw, delta };
    }
    if (!candidate) return null;
    const { delta } = candidate;
    if (
      delta.previousCommitSeq !== currentSeq
      || delta.nextCommitSeq !== expectedNextSeq
      || delta.previousEnvelopeDigest !== activeDigest
    ) {
      throw new Error(
        "IndexedDB recovery future delta does not bind the active state",
      );
    }
    if (
      delta.nextHeader.meta.commitSeq !== delta.nextCommitSeq
      || delta.nextHeader.meta.lifecycleEpoch < active.meta.lifecycleEpoch
      || !sameSyncScope(active.scope, delta.nextHeader.scope)
    ) {
      throw new Error(
        "IndexedDB recovery future delta header is inconsistent",
      );
    }
    const reconstructed = applyDelta(active, delta);
    if (
      await digestValidatedEnvelope(reconstructed)
        !== delta.nextEnvelopeDigest
    ) {
      throw new Error(
        "IndexedDB recovery future delta does not rebuild its bound envelope",
      );
    }
    return candidate;
  }

  private async assertExactCheckpoint(
    active: SyncStateEnvelopeV2,
    activeDigest: string,
  ): Promise<void> {
    const exact = await this.readCheckpoint(
      this.checkpointPath(active.meta.commitSeq),
    );
    if (
      exact.commitSeq !== active.meta.commitSeq
      || exact.lifecycleEpoch !== active.meta.lifecycleEpoch
      || exact.envelopeDigest !== activeDigest
    ) {
      throw new Error(
        "IndexedDB recovery protected checkpoint is not exact",
      );
    }
  }

  private async removeExactRecord(
    path: string,
    expectedRaw: string,
  ): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (!await this.adapter.exists(path)) return;
      if (await this.adapter.read(path) !== expectedRaw) {
        throw new Error(
          "IndexedDB recovery record changed before retirement",
        );
      }
      try {
        await this.adapter.remove(path);
      } catch (error) {
        if (!await this.adapter.exists(path)) return;
        if (attempt === 1) throw error;
        // The previous transaction may have auto-committed (iOS WebKit); a
        // fresh macrotask gives the next remove a fresh transaction.
        await yieldToEventLoop();
        continue;
      }
      if (!await this.adapter.exists(path)) return;
    }
    throw new Error("IndexedDB recovery record retirement did not complete");
  }

  private async recoverStagedRecords(): Promise<void> {
    await retryIndexedDbTransaction(() => this.recoverStagedRecordsOnce());
  }

  private async recoverStagedRecordsOnce(): Promise<void> {
    const { files } = await this.adapter.list(this.directory);
    const stagedPaths = files
      .filter((path) => path.endsWith(`${FILE_SUFFIX}${STAGED_SUFFIX}`))
      .sort();
    for (const staged of stagedPaths) {
      const target = staged.slice(0, -STAGED_SUFFIX.length);
      const raw = await this.adapter.read(staged);
      if (
        !isCommittedCheckpointPath(this.directory, target)
        && !isCommittedDeltaPath(this.directory, target)
        && !isCommittedWitnessPath(this.directory, target)
      ) {
        throw new Error("IndexedDB recovery staging path is unsupported");
      }
      try {
        await validateRecordRaw(raw);
      } catch (error) {
        // Publication renames the staged bytes into place only after exact
        // read-back validation, so bytes that fail validation were never
        // committed. A window reload during the staged write can leave an
        // empty or truncated `.next`; retaining it would block every later
        // load while the committed chain is still intact. Drop the dead
        // staging bytes and leave the target untouched.
        await this.adapter.remove(staged);
        try {
          this.onDiscardedStagedRecord?.(staged, error);
        } catch {
          // Diagnostics must never turn a recovered load back into a failure.
        }
        continue;
      }
      if (await this.adapter.exists(target)) {
        if (await this.adapter.read(target) !== raw) {
          throw new Error(
            "IndexedDB recovery committed and staged records differ",
          );
        }
        await this.adapter.remove(staged);
        continue;
      }
      await this.adapter.rename(staged, target);
      if (await this.adapter.read(target) !== raw) {
        throw new Error(
          "IndexedDB recovery staged promotion failed read-back",
        );
      }
    }
  }

  private async readCheckpoint(
    path: string,
  ): Promise<StateV2IndexedDbRecoveryCheckpointV1> {
    const value = await parseAndVerifyRecord(await this.adapter.read(path));
    if (value.kind !== "indexeddb-recovery-checkpoint") {
      throw new Error("IndexedDB recovery checkpoint kind is invalid");
    }
    const pathSeq = parseCommittedSeq(
      this.directory,
      path,
      CHECKPOINT_PREFIX,
    );
    if (pathSeq !== value.commitSeq) {
      throw new Error(
        "IndexedDB recovery checkpoint path sequence does not match",
      );
    }
    validateEnvelope(value.envelope);
    if (
      value.commitSeq !== value.envelope.meta.commitSeq
      || value.lifecycleEpoch !== value.envelope.meta.lifecycleEpoch
      || value.envelopeDigest
        !== await digestValidatedEnvelope(value.envelope)
    ) {
      throw new Error("IndexedDB recovery checkpoint envelope is not exact");
    }
    return value;
  }

  private async readDelta(
    path: string,
  ): Promise<StateV2IndexedDbRecoveryDeltaV1> {
    return this.readDeltaRaw(path, await this.adapter.read(path));
  }

  private async readDeltaRaw(
    path: string,
    raw: string,
  ): Promise<StateV2IndexedDbRecoveryDeltaV1> {
    const value = await parseAndVerifyRecord(raw);
    if (value.kind !== "indexeddb-recovery-delta") {
      throw new Error("IndexedDB recovery delta kind is invalid");
    }
    const pathSeq = parseCommittedSeq(this.directory, path, COMMIT_PREFIX);
    if (pathSeq !== value.nextCommitSeq) {
      throw new Error(
        "IndexedDB recovery delta path sequence does not match",
      );
    }
    return value;
  }

  private async readCommitWitness(
    path: string,
  ): Promise<StateV2IndexedDbRecoveryCommitWitnessV1> {
    const value = await parseAndVerifyRecord(await this.adapter.read(path));
    if (value.kind !== "indexeddb-recovery-commit-witness") {
      throw new Error("IndexedDB recovery commit witness kind is invalid");
    }
    const pathSeq = parseCommittedSeq(
      this.directory,
      path,
      COMMIT_WITNESS_PREFIX,
    );
    if (pathSeq !== value.commitSeq) {
      throw new Error(
        "IndexedDB recovery commit witness path sequence does not match",
      );
    }
    return value;
  }

  private async ensureDirectory(): Promise<void> {
    await retryIndexedDbTransaction(() => this.ensureDirectoryOnce());
  }

  private async ensureDirectoryOnce(): Promise<void> {
    if (this.directoryReady) return;
    if (!await this.adapter.exists(this.directory)) {
      try {
        await this.adapter.mkdir(this.directory);
      } catch (error) {
        if (!await this.adapter.exists(this.directory)) throw error;
      }
    }
    this.directoryReady = true;
  }
}

type VerifiedRecoveryRecord =
  | StateV2IndexedDbRecoveryCheckpointV1
  | StateV2IndexedDbRecoveryDeltaV1
  | StateV2IndexedDbRecoveryCommitWitnessV1;

/**
 * Rollback-form signatures: the active database provably sits behind a fully
 * witnessed journal — stale bytes, not divergent content. Only these forms
 * are eligible for automatic journal rebuild; divergence ("does not bind")
 * forms stay fail-closed. A complete checkpoint ahead of the active store is
 * also a witnessed rollback form: the journal already validated that checkpoint
 * and can rebuild the exact head from it. Kept beside the throw sites so the
 * vocabulary cannot drift.
 */
export function isIndexedDbRollbackFormRecoveryError(error: unknown): boolean {
  const message = describeError(error);
  return (
    message === "IndexedDB recovery future delta contains a gap or branch"
    || message
      === "IndexedDB recovery future commit witness blocks delta retirement"
    || message
      === "IndexedDB recovery future checkpoint blocks delta retirement"
  );
}

/**
 * The two immutable-publication collisions that can only be produced when an
 * earlier attempt wrote a record for a sequence whose database transaction
 * never committed. The restart path proves that with the active metadata and
 * retires exactly one such record; a caller that holds the same proof may do
 * the same in-session instead of failing every later commit on different
 * bytes until the app restarts.
 *
 * Both messages are fail-closed in their own layer: they are only recognized
 * here, never overridden there.
 */
export function isIndexedDbRecoveryRecordCollision(error: unknown): boolean {
  const message = describeError(error);
  return (
    message === "IndexedDB recovery target already contains different bytes"
    || message === "IndexedDB recovery staging already contains different bytes"
  );
}

async function validateRecordRaw(raw: string): Promise<void> {
  await parseAndVerifyRecord(raw);
}

async function parseAndVerifyRecord(
  raw: string,
): Promise<VerifiedRecoveryRecord> {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("IndexedDB recovery record is unreadable");
  }
  if (!isRecord(value) || typeof value.recordDigest !== "string") {
    throw new Error("IndexedDB recovery record is unsupported");
  }
  const { recordDigest, ...unsigned } = value;
  if (recordDigest !== await canonicalRecordDigest(unsigned)) {
    throw new Error("IndexedDB recovery record digest does not match");
  }
  if (
    value.schemaVersion !== 1
    || (
      value.kind !== "indexeddb-recovery-checkpoint"
      && value.kind !== "indexeddb-recovery-delta"
      && value.kind !== "indexeddb-recovery-commit-witness"
    )
  ) {
    throw new Error("IndexedDB recovery record is unsupported");
  }
  if (
    value.kind === "indexeddb-recovery-checkpoint"
    && (
      !isPositiveSafeInteger(value.commitSeq)
      || !isNonNegativeSafeInteger(value.lifecycleEpoch)
      || !isSha256Hex(value.envelopeDigest)
      || !isRecord(value.envelope)
    )
  ) {
    throw new Error("IndexedDB recovery checkpoint is unsupported");
  }
  if (
    value.kind === "indexeddb-recovery-delta"
    && (
      !isPositiveSafeInteger(value.previousCommitSeq)
      || !isPositiveSafeInteger(value.nextCommitSeq)
      || Number(value.nextCommitSeq) !== Number(value.previousCommitSeq) + 1
      || !isSha256Hex(value.previousEnvelopeDigest)
      || !isSha256Hex(value.nextEnvelopeDigest)
      || !isRecord(value.nextHeader)
      || !Array.isArray(value.remoteNodeUpserts)
      || !Array.isArray(value.remoteNodeDeletes)
      || !Array.isArray(value.anchorUpserts)
      || !Array.isArray(value.anchorDeletes)
      || !Array.isArray(value.folderAnchorUpserts)
      || !Array.isArray(value.folderAnchorDeletes)
    )
  ) {
    throw new Error("IndexedDB recovery delta is unsupported");
  }
  if (
    value.kind === "indexeddb-recovery-commit-witness"
    && (
      !isPositiveSafeInteger(value.commitSeq)
      || !isSha256Hex(value.envelopeDigest)
      || !isSha256Hex(value.deltaRecordDigest)
    )
  ) {
    throw new Error("IndexedDB recovery commit witness is unsupported");
  }
  return value as unknown as VerifiedRecoveryRecord;
}

function applyDelta(
  previous: SyncStateEnvelopeV2,
  delta: StateV2IndexedDbRecoveryDeltaV1,
): SyncStateEnvelopeV2 {
  if (!sameSyncScope(previous.scope, delta.nextHeader.scope)) {
    throw new Error("IndexedDB recovery delta scope changed");
  }
  const remoteNodes = { ...previous.remoteIndex.itemsById };
  for (const id of delta.remoteNodeDeletes) delete remoteNodes[id];
  for (const node of delta.remoteNodeUpserts) remoteNodes[node.id] = node;
  const anchors = { ...previous.anchors.byAnchorId };
  for (const id of delta.anchorDeletes) delete anchors[id];
  for (const anchor of delta.anchorUpserts) anchors[anchor.anchorId] = anchor;
  const folderAnchors = {
    ...(previous.folderAnchors?.byAnchorId ?? {}),
  };
  for (const id of delta.folderAnchorDeletes) delete folderAnchors[id];
  for (const anchor of delta.folderAnchorUpserts) {
    folderAnchors[anchor.anchorId] = anchor;
  }
  const next: SyncStateEnvelopeV2 = {
    meta: structuredClone(delta.nextHeader.meta),
    scope: structuredClone(delta.nextHeader.scope),
    remoteIndex: {
      ...structuredClone(delta.nextHeader.remoteIndex),
      itemsById: remoteNodes,
    },
    anchors: {
      schemaVersion: delta.nextHeader.anchorsSchemaVersion,
      byAnchorId: anchors,
    },
    ...(delta.nextHeader.folderAnchorsPresent
      ? {
          folderAnchors: {
            schemaVersion:
              delta.nextHeader.folderAnchorsSchemaVersion ?? 2,
            byAnchorId: folderAnchors,
          },
        }
      : {}),
    ...(delta.nextHeader.remoteScopeRecovery
      ? {
          remoteScopeRecovery: structuredClone(
            delta.nextHeader.remoteScopeRecovery,
          ),
        }
      : {}),
    ...(delta.nextHeader.communityPluginParticipation
      ? {
          communityPluginParticipation: structuredClone(
            delta.nextHeader.communityPluginParticipation,
          ),
        }
      : {}),
  };
  validateEnvelope(next);
  return next;
}

function diffRows<T>(
  previous: Readonly<Record<string, T>>,
  next: Readonly<Record<string, T>>,
): { upserts: T[]; deletes: string[] } {
  const upserts = Object.keys(next)
    .sort(compareText)
    .filter((key) =>
      previous[key] !== next[key]
      && JSON.stringify(previous[key]) !== JSON.stringify(next[key]))
    .map((key) => structuredClone(next[key]));
  const deletes = Object.keys(previous)
    .filter((key) => !(key in next))
    .sort(compareText);
  return { upserts, deletes };
}

async function canonicalRecordDigest(value: unknown): Promise<string> {
  return sha256Hex(
    new TextEncoder().encode(canonicalJson(value)).buffer,
  );
}

export async function stateV2IndexedDbRecoveryEnvelopeDigest(
  envelope: SyncStateEnvelopeV2,
): Promise<string> {
  validateEnvelope(envelope);
  return digestValidatedEnvelope(envelope);
}

async function digestValidatedEnvelope(
  envelope: SyncStateEnvelopeV2,
): Promise<string> {
  return sha256Hex(
    new TextEncoder().encode(canonicalEnvelopeDigestJson(envelope)).buffer,
  );
}

function canonicalEnvelopeDigestJson(
  envelope: SyncStateEnvelopeV2,
): string {
  return [
    "{\"schemaVersion\":1,\"kind\":\"state-v2-indexeddb-envelope\",",
    "\"header\":",
    canonicalJson(stateV2EnvelopeHeader(envelope)),
    ",\"remoteNodes\":",
    canonicalRowEntries(envelope.remoteIndex.itemsById),
    ",\"anchors\":",
    canonicalRowEntries(envelope.anchors.byAnchorId),
    ",\"folderAnchors\":",
    canonicalRowEntries(envelope.folderAnchors?.byAnchorId ?? {}),
    "}",
  ].join("");
}

function canonicalRowEntries<T>(
  rows: Readonly<Record<string, T>>,
): string {
  return `[${Object.keys(rows)
    .sort(compareText)
    .map((key) =>
      `[${JSON.stringify(key)},${canonicalJson(rows[key])}]`)
    .join(",")}]`;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJsonValue(value));
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => compareText(left, right))
      .map(([key, entry]) => [key, sortJsonValue(entry)]),
  );
}

function isCommittedCheckpointPath(
  directory: string,
  path: string,
): boolean {
  return parseCommittedSeq(directory, path, CHECKPOINT_PREFIX) !== null;
}

function isCommittedDeltaPath(
  directory: string,
  path: string,
): boolean {
  return parseCommittedSeq(directory, path, COMMIT_PREFIX) !== null;
}

function isCommittedWitnessPath(
  directory: string,
  path: string,
): boolean {
  return parseCommittedSeq(
    directory,
    path,
    COMMIT_WITNESS_PREFIX,
  ) !== null;
}

function parseCommittedSeq(
  directory: string,
  path: string,
  prefix: string,
): number | null {
  const escaped = directory.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = path.match(
    new RegExp(`^${escaped}/${prefix}(\\d{12})\\.json$`),
  );
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function formatSeq(value: number): string {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("IndexedDB recovery commit sequence is invalid");
  }
  return String(value).padStart(12, "0");
}


function isPositiveSafeInteger(value: unknown): boolean {
  return Number.isSafeInteger(value) && Number(value) >= 1;
}

function isNonNegativeSafeInteger(value: unknown): boolean {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}
