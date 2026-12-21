import type { DataAdapter } from "obsidian";
import { isRecord } from "../obsidian-compat";
import {
  validateEnvelope,
  type SyncStateEnvelopeV2,
} from "./state-envelope-v2";
import {
  StateV2AuthorityWitnessStore,
  type StateV2ActiveAuthorityWitness,
  type StateV2AuthorityWitnessPaths,
} from "./state-v2-authority-witness";
import {
  isStateV2Manifest,
  readStateV2Manifest,
  type StateV2Manifest,
} from "./state-v2-migration";
import { sameSyncScope } from "./types";
import {
  isSharedSyncProtocolBinding,
  isSharedSyncProtocolBindingTransitionAllowed,
  type SharedSyncProtocolBinding,
} from "./sync-protocol-v3";

export interface StateV2ScopeTransitionPaths {
  stateCommitted: string;
  stateNext: string;
  statePrevious: string;
  stateRecovery: string;
  manifestCommitted: string;
  manifestNext: string;
  witness: StateV2AuthorityWitnessPaths;
  transitionCommitted: string;
  transitionNext: string;
}

interface StateV2ScopeTransitionRecord {
  schemaVersion: 1;
  kind: "state-v2-scope-transition";
  createdAt: number;
  sourceEnvelope: SyncStateEnvelopeV2;
  candidate: SyncStateEnvelopeV2;
  sourceManifest: StateV2Manifest;
  sourceWitnessRevision: number;
  nextProtocolBinding?: SharedSyncProtocolBinding;
}

export type StateV2ScopeTransitionFailureReason =
  | "scope-transition-unreadable"
  | "scope-transition-unsupported"
  | "scope-transition-state-ambiguous";

export class StateV2ScopeTransitionError extends Error {
  constructor(
    readonly reason: StateV2ScopeTransitionFailureReason,
    message: string,
  ) {
    super(message);
    this.name = "StateV2ScopeTransitionError";
  }
}

/**
 * Crash-resumable V2 scope transition.
 *
 * Once the control record is committed, recovery always rolls forward to the
 * exact candidate stored in that record. No user/Graph mutation is involved.
 * Envelope, manifest and authority witness may be separate adapter files, but
 * every partial prefix is deterministic on restart and cannot expose V1.
 *
 * Slot promotion and cleanup never depend on a successful delete (F31: shared
 * Android mounts reject deletes while rename/write still work). Envelope and
 * manifest replacements prefer a direct rename and fall back to a verified
 * write bounded by the control record; disposable slots (next/previous/staged
 * witness) are best-effort cleanup. A delete refusal therefore leaves inert
 * leftovers that a later round overwrites or removes, never a load blocker.
 */
export class StateV2ScopeTransitionStore {
  constructor(
    private readonly adapter: DataAdapter,
    private readonly paths: StateV2ScopeTransitionPaths,
  ) {}

  async commit(input: {
    sourceEnvelope: SyncStateEnvelopeV2;
    candidate: SyncStateEnvelopeV2;
    sourceManifest: StateV2Manifest;
    sourceWitness: StateV2ActiveAuthorityWitness;
    nextProtocolBinding?: SharedSyncProtocolBinding;
    now?: number;
  }): Promise<SyncStateEnvelopeV2> {
    const existing = await this.loadControlRecord();
    const record: StateV2ScopeTransitionRecord = {
      schemaVersion: 1,
      kind: "state-v2-scope-transition",
      createdAt: input.now ?? Date.now(),
      sourceEnvelope: structuredClone(input.sourceEnvelope),
      candidate: structuredClone(input.candidate),
      sourceManifest: structuredClone(input.sourceManifest),
      sourceWitnessRevision: input.sourceWitness.revision,
      ...(input.nextProtocolBinding
        ? {
            nextProtocolBinding:
              structuredClone(input.nextProtocolBinding),
          }
        : {}),
    };
    validateTransitionRecord(record);
    if (
      input.sourceWitness.status !== "active"
      || !sameManifest(input.sourceWitness.manifest, input.sourceManifest)
      || !protocolBindingTransitionAllowed(
        input.sourceWitness.protocolBinding,
        input.nextProtocolBinding,
      )
    ) {
      throw new StateV2ScopeTransitionError(
        "scope-transition-unsupported",
        "V2 scope transition source witness is inconsistent",
      );
    }
    if (existing && !sameRecord(existing, record, true)) {
      if (!await this.transitionConverged(existing)) {
        throw new StateV2ScopeTransitionError(
          "scope-transition-state-ambiguous",
          "Another V2 scope transition is already committed",
        );
      }
      // The previous transition already converged, but a refused delete left
      // its control record behind. That record is inert history, not an active
      // transition: replacing it lets a later scope switch proceed on a mount
      // where cleanup deletes never succeed.
      await this.publishControlRecord(record);
      return this.rollForward(record);
    }
    if (!existing) await this.publishControlRecord(record);
    return this.rollForward(existing ?? record);
  }

  async recover(): Promise<SyncStateEnvelopeV2 | null> {
    const record = await this.loadControlRecord();
    if (!record) return null;
    if (await this.transitionConverged(record)) {
      // The transition already reached its exact target manifest and witness
      // (the envelope may have advanced further through later ordinary
      // publications). Its leftover control record is inert history: retire the
      // control slots best-effort and leave envelope/manifest publication slots
      // to the ordinary store, whose recovery journal may still be on disk
      // because its cleanup delete was refused (F31).
      await this.discardIfExists(this.paths.transitionNext);
      await this.discardIfExists(this.paths.transitionCommitted);
      const committed = await this.readEnvelopeOutcome(
        this.paths.stateCommitted,
      );
      return committed.status === "valid" ? committed.value : record.candidate;
    }
    return this.rollForward(record);
  }

  private async rollForward(
    record: StateV2ScopeTransitionRecord,
  ): Promise<SyncStateEnvelopeV2> {
    validateTransitionRecord(record);
    if (await this.adapter.exists(this.paths.stateRecovery)) {
      throw new StateV2ScopeTransitionError(
        "scope-transition-state-ambiguous",
        "Ordinary V2 publication recovery must finish before scope transition",
      );
    }
    await this.publishCandidateEnvelope(record);
    const targetManifest = targetManifestFor(record);
    await this.publishTargetManifest(record.sourceManifest, targetManifest);
    const witnessStore = new StateV2AuthorityWitnessStore(
      this.adapter,
      this.paths.witness,
    );
    await witnessStore.replaceActive({
      expectedManifest: record.sourceManifest,
      expectedRevision: record.sourceWitnessRevision,
      nextManifest: targetManifest,
      ...(record.nextProtocolBinding
        ? { nextProtocolBinding: record.nextProtocolBinding }
        : {}),
      now: record.createdAt,
    });
    const committed = await this.readEnvelopeRequired(
      this.paths.stateCommitted,
    );
    const manifest = await readStateV2Manifest(
      this.adapter,
      this.paths.manifestCommitted,
    );
    const witness = await witnessStore.load();
    if (
      !sameEnvelope(committed, record.candidate)
      || !manifest
      || !sameManifest(manifest, targetManifest)
      || witness?.status !== "active"
      || !sameManifest(witness.manifest, targetManifest)
    ) {
      throw new StateV2ScopeTransitionError(
        "scope-transition-state-ambiguous",
        "V2 scope transition did not converge on one authority",
      );
    }
    // The authority above is already uniform. Leftovers are inert: later
    // reads ignore or overwrite them and later rounds retry the cleanup, so a
    // refused delete must never turn a converged transition into a blocker.
    await this.discardIfExists(this.paths.stateNext);
    await this.discardIfExists(this.paths.statePrevious);
    await this.discardIfExists(this.paths.manifestNext);
    await this.discardIfExists(this.paths.transitionNext);
    await this.discardIfExists(this.paths.transitionCommitted);
    return committed;
  }

  private async publishCandidateEnvelope(
    record: StateV2ScopeTransitionRecord,
  ): Promise<void> {
    const committedRead = await this.readEnvelopeOutcome(
      this.paths.stateCommitted,
    );
    if (
      committedRead.status === "valid"
      && sameEnvelope(committedRead.value, record.candidate)
    ) {
      await this.discardIfExists(this.paths.stateNext);
      await this.discardIfExists(this.paths.statePrevious);
      return;
    }
    if (
      committedRead.status === "valid"
      && !sameEnvelope(committedRead.value, record.sourceEnvelope)
    ) {
      throw new StateV2ScopeTransitionError(
        "scope-transition-state-ambiguous",
        "Committed V2 envelope is neither transition source nor target",
      );
    }

    // A torn or stale staged slot is disposable: the committed control record
    // already pins the exact candidate, so overwrite it through a verified
    // write instead of refusing the whole transition.
    const staged = await this.readEnvelopeOutcome(this.paths.stateNext);
    if (
      staged.status !== "valid"
      || !sameEnvelope(staged.value, record.candidate)
    ) {
      await this.writeEnvelopeVerified(
        this.paths.stateNext,
        record.candidate,
        "V2 scope transition candidate failed staged read-back",
      );
    }

    // Promote `next` onto `committed` without deleting either slot first.
    // A direct rename replaces the old committed envelope atomically where
    // the adapter allows rename-over-existing; `statePrevious` is no longer
    // required because `record.sourceEnvelope` preserves the exact source.
    // When rename is refused, the verified write channel completes the same
    // promotion and a readable replacement (or torn bytes) at committed is
    // never trusted without the record-bound candidate read-back below.
    try {
      await this.adapter.rename(
        this.paths.stateNext,
        this.paths.stateCommitted,
      );
    } catch {
      const afterRename = await this.readEnvelopeOutcome(
        this.paths.stateCommitted,
      );
      if (
        afterRename.status !== "valid"
        || !sameEnvelope(afterRename.value, record.candidate)
      ) {
        await this.writeEnvelopeVerified(
          this.paths.stateCommitted,
          record.candidate,
          "V2 scope transition candidate failed committed read-back",
        );
      }
    }
    const target = await this.readEnvelopeRequired(this.paths.stateCommitted);
    if (!sameEnvelope(target, record.candidate)) {
      throw new StateV2ScopeTransitionError(
        "scope-transition-state-ambiguous",
        "V2 scope transition candidate failed committed read-back",
      );
    }
    await this.discardIfExists(this.paths.stateNext);
    await this.discardIfExists(this.paths.statePrevious);
  }

  private async publishTargetManifest(
    source: StateV2Manifest,
    target: StateV2Manifest,
  ): Promise<void> {
    let current: StateV2Manifest | null = null;
    try {
      current = await readStateV2Manifest(
        this.adapter,
        this.paths.manifestCommitted,
      );
    } catch {
      // The durable transition record binds the source and target manifests,
      // and this store is the only writer of the committed manifest while the
      // record is active. An unreadable committed manifest is therefore a
      // torn target write (or interrupted replacement), recoverable by
      // rewriting the record-bound target below rather than blocking forever.
      current = null;
    }
    if (current && sameManifest(current, target)) {
      await this.discardIfExists(this.paths.manifestNext);
      return;
    }
    if (current && !sameManifest(current, source)) {
      throw new StateV2ScopeTransitionError(
        "scope-transition-state-ambiguous",
        "V2 manifest is neither transition source nor target",
      );
    }
    const staged = await this.readManifestOutcome(this.paths.manifestNext);
    if (!staged || !sameManifest(staged, target)) {
      await this.writeManifestVerified(
        this.paths.manifestNext,
        target,
        "V2 scope transition manifest failed staged read-back",
      );
    }
    // Same delete-independent promotion rule as the envelope: try rename
    // (overwrites on normal adapters), otherwise complete through a verified
    // write. A delete refusal on the old manifest no longer blocks the commit.
    try {
      await this.adapter.rename(
        this.paths.manifestNext,
        this.paths.manifestCommitted,
      );
    } catch {
      const afterRename = await this.readManifestOutcome(
        this.paths.manifestCommitted,
      );
      if (!afterRename || !sameManifest(afterRename, target)) {
        await this.writeManifestVerified(
          this.paths.manifestCommitted,
          target,
          "V2 scope transition manifest failed committed read-back",
        );
      }
    }
    const committed = await this.readManifestOutcome(
      this.paths.manifestCommitted,
    );
    if (!committed || !sameManifest(committed, target)) {
      throw new StateV2ScopeTransitionError(
        "scope-transition-state-ambiguous",
        "V2 scope transition manifest failed committed read-back",
      );
    }
    await this.discardIfExists(this.paths.manifestNext);
  }

  private async loadControlRecord():
    Promise<StateV2ScopeTransitionRecord | null> {
    const committedPresent = await this.adapter.exists(
      this.paths.transitionCommitted,
    );
    const stagedPresent = await this.adapter.exists(this.paths.transitionNext);
    let committed: StateV2ScopeTransitionRecord | null = null;
    if (committedPresent) {
      committed = await this.readControlRecordRequired(
        this.paths.transitionCommitted,
      );
    }
    if (!stagedPresent) return committed;
    let staged: StateV2ScopeTransitionRecord | null = null;
    try {
      staged = await this.readControlRecordRequired(this.paths.transitionNext);
    } catch {
      if (!committed) {
        await this.discardIfExists(this.paths.transitionNext);
        return null;
      }
      // The committed record is authoritative; an unreadable staged copy is
      // an interrupted staging write (promotion only happens after a verified
      // staged read-back) and cannot retire or replace it.
      await this.discardIfExists(this.paths.transitionNext);
      return committed;
    }
    if (committed) {
      if (!sameRecord(committed, staged, false)) {
        // A different staged record can only be an unpromoted attempt: this
        // store changes authority only after the record itself is promoted.
        // When the committed transition already converged, keep it and treat
        // the staged attempt as a retryable cleanup leftover; otherwise two
        // transitions disagree and the state stays fail-closed.
        if (!await this.transitionConverged(committed)) {
          throw new StateV2ScopeTransitionError(
            "scope-transition-state-ambiguous",
            "V2 scope transition slots disagree",
          );
        }
      }
      await this.discardIfExists(this.paths.transitionNext);
      return committed;
    }
    await this.promoteControlRecord(staged);
    const promoted = await this.readControlRecordOutcome(
      this.paths.transitionCommitted,
    );
    if (!promoted || !sameRecord(promoted, staged, false)) {
      throw new StateV2ScopeTransitionError(
        "scope-transition-state-ambiguous",
        "V2 scope transition control record failed promotion read-back",
      );
    }
    return promoted;
  }

  private async publishControlRecord(
    record: StateV2ScopeTransitionRecord,
  ): Promise<void> {
    await this.discardIfExists(this.paths.transitionNext);
    try {
      await this.adapter.write(
        this.paths.transitionNext,
        JSON.stringify(record),
      );
    } catch (error) {
      // A lost write response can still have landed exact bytes; accept those
      // and continue, otherwise surface the storage error.
      const persisted = await this.readControlRecordOutcome(
        this.paths.transitionNext,
      );
      if (!persisted || !sameRecord(persisted, record, false)) throw error;
    }
    const staged = await this.readControlRecordRequired(
      this.paths.transitionNext,
    );
    if (!sameRecord(staged, record, false)) {
      throw new StateV2ScopeTransitionError(
        "scope-transition-state-ambiguous",
        "V2 scope transition control record failed staged read-back",
      );
    }
    await this.promoteControlRecord(staged);
  }

  /**
   * Promote the verified staged control record without depending on delete.
   *
   * A direct rename handles both the empty destination and rename-over-existing
   * adapters. When the mount refuses it, the already verified staged record is
   * written over the committed slot and read back; the committed record still
   * exists, so the transition authority never depends on a removed file.
   */
  private async promoteControlRecord(
    record: StateV2ScopeTransitionRecord,
  ): Promise<void> {
    try {
      await this.adapter.rename(
        this.paths.transitionNext,
        this.paths.transitionCommitted,
      );
    } catch {
      // Fall through to verified outcome/write.
    }
    const committed = await this.readControlRecordOutcome(
      this.paths.transitionCommitted,
    );
    if (committed && sameRecord(committed, record, false)) {
      await this.discardIfExists(this.paths.transitionNext);
      return;
    }
    try {
      await this.writeControlRecordVerified(
        this.paths.transitionCommitted,
        record,
      );
    } catch (error) {
      const observed = await this.readControlRecordOutcome(
        this.paths.transitionCommitted,
      );
      if (observed && sameRecord(observed, record, false)) {
        await this.discardIfExists(this.paths.transitionNext);
        return;
      }
      throw error;
    }
    await this.discardIfExists(this.paths.transitionNext);
  }

  private async writeControlRecordVerified(
    path: string,
    record: StateV2ScopeTransitionRecord,
  ): Promise<void> {
    try {
      await this.adapter.write(path, JSON.stringify(record));
    } catch (error) {
      const persisted = await this.readControlRecordOutcome(path);
      if (!persisted || !sameRecord(persisted, record, false)) throw error;
    }
    const persisted = await this.readControlRecordOutcome(path);
    if (!persisted || !sameRecord(persisted, record, false)) {
      throw new StateV2ScopeTransitionError(
        "scope-transition-state-ambiguous",
        "V2 scope transition control record failed committed read-back",
      );
    }
  }

  private async readControlRecordRequired(
    path: string,
  ): Promise<StateV2ScopeTransitionRecord> {
    let value: unknown;
    try {
      value = JSON.parse(await this.adapter.read(path));
    } catch {
      throw new StateV2ScopeTransitionError(
        "scope-transition-unreadable",
        "V2 scope transition control record is unreadable",
      );
    }
    try {
      validateTransitionRecord(value);
    } catch {
      throw new StateV2ScopeTransitionError(
        "scope-transition-unsupported",
        "V2 scope transition control record is unsupported",
      );
    }
    return value;
  }

  private async readControlRecordOutcome(
    path: string,
  ): Promise<StateV2ScopeTransitionRecord | null> {
    let present: boolean;
    try {
      present = await this.adapter.exists(path);
    } catch {
      return null;
    }
    if (!present) return null;
    try {
      return await this.readControlRecordRequired(path);
    } catch {
      return null;
    }
  }

  /**
   * Whether the previous transition already owns the exact durable authority it
   * was committed for. Only used to decide that a leftover control record (its
   * cleanup delete was refused) is inert history and may be replaced.
   *
   * The envelope may have advanced past the transition candidate by later
   * ordinary publications (for example the next remote-scope hold) once the
   * manifest and witness were already switched to this transition's target.
   * A committed envelope in the target scope at the candidate generation or
   * newer is therefore still proof that this transition finished; the manifest
   * and witness must still match its exact target.
   */
  private async transitionConverged(
    record: StateV2ScopeTransitionRecord,
  ): Promise<boolean> {
    try {
      const committed = await this.readEnvelopeOutcome(
        this.paths.stateCommitted,
      );
      if (
        committed.status !== "valid"
        || !sameSyncScope(committed.value.scope, record.candidate.scope)
        || committed.value.meta.commitSeq
          < record.candidate.meta.commitSeq
        || committed.value.meta.lifecycleEpoch
          < record.candidate.meta.lifecycleEpoch
      ) return false;
      const targetManifest = targetManifestFor(record);
      const manifest = await this.readManifestOutcome(
        this.paths.manifestCommitted,
      );
      if (!manifest || !sameManifest(manifest, targetManifest)) return false;
      const witness = await new StateV2AuthorityWitnessStore(
        this.adapter,
        this.paths.witness,
      ).load();
      return witness?.status === "active"
        && sameManifest(witness.manifest, targetManifest);
    } catch {
      return false;
    }
  }

  private async readEnvelopeOutcome(
    path: string,
  ): Promise<
    | { status: "missing" }
    | { status: "valid"; value: SyncStateEnvelopeV2 }
    | { status: "invalid" }
  > {
    let present: boolean;
    try {
      present = await this.adapter.exists(path);
    } catch {
      return { status: "invalid" };
    }
    if (!present) return { status: "missing" };
    try {
      return {
        status: "valid",
        value: await this.readEnvelopeRequired(path),
      };
    } catch {
      return { status: "invalid" };
    }
  }

  private async writeEnvelopeVerified(
    path: string,
    candidate: SyncStateEnvelopeV2,
    failureMessage: string,
  ): Promise<void> {
    try {
      await this.adapter.write(path, JSON.stringify(candidate));
    } catch (error) {
      // A lost write response can still have landed the exact candidate.
      const persisted = await this.readEnvelopeOutcome(path);
      if (
        persisted.status !== "valid"
        || !sameEnvelope(persisted.value, candidate)
      ) throw error;
    }
    const persisted = await this.readEnvelopeOutcome(path);
    if (
      persisted.status !== "valid"
      || !sameEnvelope(persisted.value, candidate)
    ) {
      throw new StateV2ScopeTransitionError(
        "scope-transition-state-ambiguous",
        failureMessage,
      );
    }
  }

  private async readManifestOutcome(
    path: string,
  ): Promise<StateV2Manifest | null> {
    try {
      return await readStateV2Manifest(this.adapter, path);
    } catch {
      return null;
    }
  }

  private async writeManifestVerified(
    path: string,
    manifest: StateV2Manifest,
    failureMessage: string,
  ): Promise<void> {
    try {
      await this.adapter.write(path, JSON.stringify(manifest));
    } catch (error) {
      const persisted = await this.readManifestOutcome(path);
      if (!persisted || !sameManifest(persisted, manifest)) throw error;
    }
    const persisted = await this.readManifestOutcome(path);
    if (!persisted || !sameManifest(persisted, manifest)) {
      throw new StateV2ScopeTransitionError(
        "scope-transition-state-ambiguous",
        failureMessage,
      );
    }
  }

  private async readEnvelopeRequired(
    path: string,
  ): Promise<SyncStateEnvelopeV2> {
    let value: unknown;
    try {
      value = JSON.parse(await this.adapter.read(path));
      validateEnvelope(value);
    } catch {
      throw new StateV2ScopeTransitionError(
        "scope-transition-state-ambiguous",
        "V2 scope transition envelope is unreadable or unsupported",
      );
    }
    return value;
  }

  /**
   * Disposable-slot cleanup is best-effort (F31): a refused delete leaves an
   * inert artifact that later reads ignore or overwrite and later rounds retry.
   */
  private async discardIfExists(path: string): Promise<void> {
    try {
      if (await this.adapter.exists(path)) await this.adapter.remove(path);
    } catch {
      // See note above.
    }
  }
}

function validateTransitionRecord(
  value: unknown,
): asserts value is StateV2ScopeTransitionRecord {
  if (
    !isRecord(value)
    || value.schemaVersion !== 1
    || value.kind !== "state-v2-scope-transition"
    || !Number.isFinite(value.createdAt)
    || !Number.isSafeInteger(value.sourceWitnessRevision)
    || Number(value.sourceWitnessRevision) < 1
    || !("sourceEnvelope" in value)
    || !("candidate" in value)
    || !("sourceManifest" in value)
    || (
      value.nextProtocolBinding !== undefined
      && !isSharedSyncProtocolBinding(value.nextProtocolBinding)
    )
  ) {
    throw new Error("V2 scope transition control record is incomplete");
  }
  validateEnvelope(value.sourceEnvelope);
  validateEnvelope(value.candidate);
  if (!isStateV2Manifest(value.sourceManifest)) {
    throw new Error("V2 scope transition source manifest is invalid");
  }
  const source = value.sourceEnvelope;
  const candidate = value.candidate;
  const hold = source.remoteScopeRecovery;
  if (
    !hold
    || hold.observedScope === null
    || candidate.remoteScopeRecovery !== undefined
    || !sameSyncScope(candidate.scope, hold.observedScope)
    || sameSyncScope(source.scope, candidate.scope)
    || source.scope.accountId !== candidate.scope.accountId
    || candidate.meta.commitSeq !== source.meta.commitSeq + 1
    || candidate.meta.lifecycleEpoch !== source.meta.lifecycleEpoch + 1
    || candidate.remoteIndex.complete !== true
    || !candidate.folderAnchors
    || !sameSyncScope(value.sourceManifest.scope, source.scope)
    || value.sourceManifest.stateCommitSeq > source.meta.commitSeq
    || value.sourceManifest.lifecycleEpoch > source.meta.lifecycleEpoch
  ) {
    throw new Error("V2 scope transition facts are inconsistent");
  }
}

function protocolBindingTransitionAllowed(
  current: SharedSyncProtocolBinding | undefined,
  next: SharedSyncProtocolBinding | undefined,
): boolean {
  if (!current || !next) return current === undefined && next === undefined;
  return isSharedSyncProtocolBindingTransitionAllowed(current, next);
}

function targetManifestFor(
  record: StateV2ScopeTransitionRecord,
): StateV2Manifest {
  return {
    schemaVersion: 2,
    activeState: "state-v2.json",
    stateCommitSeq: record.candidate.meta.commitSeq,
    lifecycleEpoch: record.candidate.meta.lifecycleEpoch,
    scope: { ...record.candidate.scope },
    migratedAt: Math.max(
      record.createdAt,
      record.sourceManifest.migratedAt,
    ),
    legacyAutoSyncAllowed: false,
  };
}

function sameEnvelope(
  left: SyncStateEnvelopeV2,
  right: SyncStateEnvelopeV2,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function sameManifest(
  left: StateV2Manifest,
  right: StateV2Manifest,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function sameRecord(
  left: StateV2ScopeTransitionRecord,
  right: StateV2ScopeTransitionRecord,
  ignoreCreatedAt: boolean,
): boolean {
  return JSON.stringify({
    ...left,
    ...(ignoreCreatedAt ? { createdAt: 0 } : {}),
  }) === JSON.stringify({
    ...right,
    ...(ignoreCreatedAt ? { createdAt: 0 } : {}),
  });
}
