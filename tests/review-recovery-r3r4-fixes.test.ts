import { describe, expect, it } from "vitest";
import type { DataAdapter } from "obsidian";
import {
  StateEnvelopeV2Store,
  type StateEnvelopeV2Paths,
  type SyncStateEnvelopeV2,
} from "../src/sync/state-envelope-v2";
import {
  StateV2AuthorityWitnessStore,
} from "../src/sync/state-v2-authority-witness";
import {
  readStateV2Manifest,
  type StateV2Manifest,
} from "../src/sync/state-v2-migration";
import {
  StateV2ScopeTransitionStore,
  type StateV2ScopeTransitionPaths,
} from "../src/sync/state-v2-scope-transition";
import type { SyncScope } from "../src/sync/types";

/**
 * Recovery review R3 (scope transition with refused deletes) and R4 (envelope
 * rollback accepting same-sequence replacement bytes).
 *
 * The adapters model the Android shared-mount failure shape: `remove` rejects
 * ("Unable to delete file") while rename/write still work, and the stricter
 * shape where every channel refuses until it recovers. Every failure here must
 * stay journal/control-record bound and recoverable without deleting evidence.
 */

class RefusingAdapter {
  readonly files = new Map<string, string>();
  refuseRemove = false;
  refuseRename = false;
  refuseWrite = false;

  async exists(path: string): Promise<boolean> {
    return this.files.has(path);
  }

  async read(path: string): Promise<string> {
    const value = this.files.get(path);
    if (value === undefined) throw new Error(`missing: ${path}`);
    return value;
  }

  async write(path: string, value: string): Promise<void> {
    if (this.refuseWrite) throw new Error("Unable to write file");
    this.files.set(path, value);
  }

  async process(
    path: string,
    fn: (value: string) => string,
  ): Promise<string> {
    if (this.refuseWrite) throw new Error("Unable to write file");
    const next = fn(await this.read(path));
    this.files.set(path, next);
    return next;
  }

  async remove(path: string): Promise<void> {
    if (this.refuseRemove) throw new Error("Unable to delete file");
    this.files.delete(path);
  }

  async rename(from: string, to: string): Promise<void> {
    if (this.refuseRename) {
      throw new Error("Unable to rename, unknown reason");
    }
    const value = this.files.get(from);
    if (value === undefined) throw new Error(`missing: ${from}`);
    this.files.delete(from);
    this.files.set(to, value);
  }
}

// ---------------------------------------------------------------------------
// R3: StateV2ScopeTransitionStore
// ---------------------------------------------------------------------------

const scopePaths: StateV2ScopeTransitionPaths = {
  stateCommitted: "plugin/state-v2.json",
  stateNext: "plugin/state-v2.next.json",
  statePrevious: "plugin/state-v2.previous.json",
  stateRecovery: "plugin/state-v2.recovery.json",
  manifestCommitted: "plugin/state-v2.manifest.json",
  manifestNext: "plugin/state-v2.manifest.next.json",
  witness: {
    committed: "plugin/state-v2.authority-witness.json",
    next: "plugin/state-v2.authority-witness.next.json",
  },
  transitionCommitted: "plugin/state-v2.scope-transition.json",
  transitionNext: "plugin/state-v2.scope-transition.next.json",
};

const scopeSource: SyncScope = {
  accountId: "account",
  driveId: "drive",
  vaultFolderId: "vault-old",
  filesRootId: "files-old",
};
const scopeTarget: SyncScope = {
  accountId: "account",
  driveId: "drive",
  vaultFolderId: "vault-new",
  filesRootId: "files-new",
};
const scopeTargetNext: SyncScope = {
  accountId: "account",
  driveId: "drive",
  vaultFolderId: "vault-recovered",
  filesRootId: "files-recovered",
};

function scopeEnvelope(
  scope: SyncScope,
  commitSeq: number,
  lifecycleEpoch: number,
  observedScope?: SyncScope,
): SyncStateEnvelopeV2 {
  return {
    meta: {
      schemaVersion: 2,
      lifecycleEpoch,
      commitSeq,
      committedAt: commitSeq,
    },
    scope: { ...scope },
    remoteIndex: {
      schemaVersion: 2,
      filesRootId: scope.filesRootId,
      cursorRevision: commitSeq,
      deltaLink: null,
      complete: true,
      itemsById: {},
    },
    anchors: { schemaVersion: 2, byAnchorId: {} },
    folderAnchors: { schemaVersion: 2, byAnchorId: {} },
    ...(observedScope
      ? {
          remoteScopeRecovery: {
            schemaVersion: 1 as const,
            kind: "v2-remote-scope-recovery" as const,
            reason: "committed-scope-unreachable" as const,
            sourceCommitSeq: commitSeq - 1,
            observedScope: { ...observedScope },
            observedAt: commitSeq,
          },
        }
      : {}),
  };
}

function scopeManifest(
  scope: SyncScope,
  stateCommitSeq: number,
  lifecycleEpoch: number,
  migratedAt: number,
): StateV2Manifest {
  return {
    schemaVersion: 2,
    activeState: "state-v2.json",
    stateCommitSeq,
    lifecycleEpoch,
    scope: { ...scope },
    migratedAt,
    legacyAutoSyncAllowed: false,
  };
}

const sourceEnvelope = scopeEnvelope(scopeSource, 8, 3, scopeTarget);
const candidateEnvelope = scopeEnvelope(scopeTarget, 9, 4);
const sourceManifest = scopeManifest(scopeSource, 8, 3, 1);
const targetManifest = scopeManifest(scopeTarget, 9, 4, 100);

function transitionRecord(input: {
  sourceEnvelope: SyncStateEnvelopeV2;
  candidate: SyncStateEnvelopeV2;
  sourceManifest: StateV2Manifest;
  sourceWitnessRevision: number;
  createdAt: number;
}) {
  return {
    schemaVersion: 1 as const,
    kind: "state-v2-scope-transition" as const,
    createdAt: input.createdAt,
    sourceEnvelope: structuredClone(input.sourceEnvelope),
    candidate: structuredClone(input.candidate),
    sourceManifest: structuredClone(input.sourceManifest),
    sourceWitnessRevision: input.sourceWitnessRevision,
  };
}

async function makeScopeHarness() {
  const memory = new RefusingAdapter();
  const adapter = memory as unknown as DataAdapter;
  memory.files.set(scopePaths.stateCommitted, JSON.stringify(sourceEnvelope));
  memory.files.set(scopePaths.manifestCommitted, JSON.stringify(sourceManifest));
  const witnessStore = new StateV2AuthorityWitnessStore(
    adapter,
    scopePaths.witness,
  );
  const sourceWitness = await witnessStore.publishActive(sourceManifest, 1);
  return {
    memory,
    adapter,
    witnessStore,
    sourceWitness,
    store: new StateV2ScopeTransitionStore(adapter, scopePaths),
  };
}

describe("R3 scope transition with refused deletes", () => {
  it("commits and keeps loading through the rename path when deletes are refused", async () => {
    const h = await makeScopeHarness();
    // Android shared mount shape from the review: delete always rejected,
    // rename and write still succeed.
    h.memory.refuseRemove = true;

    const committed = await h.store.commit({
      sourceEnvelope,
      candidate: candidateEnvelope,
      sourceManifest,
      sourceWitness: h.sourceWitness,
      now: 100,
    });

    expect(committed).toEqual(candidateEnvelope);
    expect(JSON.parse(h.memory.files.get(scopePaths.stateCommitted)!))
      .toEqual(candidateEnvelope);
    expect(await readStateV2Manifest(h.adapter, scopePaths.manifestCommitted))
      .toEqual(targetManifest);
    expect(await h.witnessStore.load()).toMatchObject({
      revision: 2,
      status: "active",
      manifest: targetManifest,
    });
    // Cleanup is best-effort: the refused delete leaves the converged control
    // record behind, and it must stay inert rather than block loading.
    expect(h.memory.files.has(scopePaths.transitionCommitted)).toBe(true);

    const recovered = await new StateV2ScopeTransitionStore(
      h.adapter,
      scopePaths,
    ).recover();
    expect(recovered).toEqual(candidateEnvelope);
    expect(JSON.parse(h.memory.files.get(scopePaths.stateCommitted)!))
      .toEqual(candidateEnvelope);
    expect(await readStateV2Manifest(h.adapter, scopePaths.manifestCommitted))
      .toEqual(targetManifest);
  });

  it("rolls forward the review probe: envelope committed, manifest delete refused", async () => {
    const h = await makeScopeHarness();
    // Exact interrupted shape from the review: the new-scope envelope already
    // owns committed, the old source sits in previous, target manifest is
    // staged at next, and the source manifest still occupies committed.
    h.memory.files.set(
      scopePaths.stateCommitted,
      JSON.stringify(candidateEnvelope),
    );
    h.memory.files.set(
      scopePaths.statePrevious,
      JSON.stringify(sourceEnvelope),
    );
    h.memory.files.set(
      scopePaths.manifestNext,
      JSON.stringify(targetManifest),
    );
    h.memory.files.set(
      scopePaths.transitionCommitted,
      JSON.stringify(transitionRecord({
        sourceEnvelope,
        candidate: candidateEnvelope,
        sourceManifest,
        sourceWitnessRevision: 1,
        createdAt: 100,
      })),
    );
    h.memory.refuseRemove = true;

    const recovered = await new StateV2ScopeTransitionStore(
      h.adapter,
      scopePaths,
    ).recover();

    expect(recovered).toEqual(candidateEnvelope);
    expect(await readStateV2Manifest(h.adapter, scopePaths.manifestCommitted))
      .toEqual(targetManifest);
    expect(await h.witnessStore.load()).toMatchObject({
      revision: 2,
      status: "active",
      manifest: targetManifest,
    });
    // The refused deletes left source/earlier slots in place, but a second
    // recovery must stay convergent instead of throwing "Unable to delete file".
    expect(h.memory.files.has(scopePaths.statePrevious)).toBe(true);
    await expect(
      new StateV2ScopeTransitionStore(h.adapter, scopePaths).recover(),
    ).resolves.toEqual(candidateEnvelope);
  });

  it("fails closed while writes are refused, then recovers through verified writes without deletes", async () => {
    const h = await makeScopeHarness();
    h.memory.files.set(
      scopePaths.stateCommitted,
      JSON.stringify(candidateEnvelope),
    );
    h.memory.files.set(
      scopePaths.statePrevious,
      JSON.stringify(sourceEnvelope),
    );
    h.memory.files.set(
      scopePaths.manifestNext,
      JSON.stringify(targetManifest),
    );
    h.memory.files.set(
      scopePaths.transitionCommitted,
      JSON.stringify(transitionRecord({
        sourceEnvelope,
        candidate: candidateEnvelope,
        sourceManifest,
        sourceWitnessRevision: 1,
        createdAt: 100,
      })),
    );
    h.memory.refuseRemove = true;
    h.memory.refuseRename = true;
    h.memory.refuseWrite = true;

    await expect(
      new StateV2ScopeTransitionStore(h.adapter, scopePaths).recover(),
    ).rejects.toThrow("Unable to write file");
    // Fail closed: the old manifest and old witness still own their slots.
    expect(JSON.parse(h.memory.files.get(scopePaths.manifestCommitted)!))
      .toEqual(sourceManifest);
    expect(await h.witnessStore.load()).toMatchObject({
      revision: 1,
      manifest: sourceManifest,
    });

    // The write channel comes back; deletes and renames remain refused.
    h.memory.refuseWrite = false;
    await expect(
      new StateV2ScopeTransitionStore(h.adapter, scopePaths).recover(),
    ).resolves.toEqual(candidateEnvelope);
    expect(await readStateV2Manifest(h.adapter, scopePaths.manifestCommitted))
      .toEqual(targetManifest);
    expect(await h.witnessStore.load()).toMatchObject({
      revision: 2,
      status: "active",
      manifest: targetManifest,
    });
    expect(JSON.parse(h.memory.files.get(scopePaths.stateCommitted)!))
      .toEqual(candidateEnvelope);
  });

  it("replaces a converged leftover control record so a later scope switch is not stuck", async () => {
    const h = await makeScopeHarness();
    h.memory.refuseRemove = true;
    await h.store.commit({
      sourceEnvelope,
      candidate: candidateEnvelope,
      sourceManifest,
      sourceWitness: h.sourceWitness,
      now: 100,
    });
    expect(h.memory.files.has(scopePaths.transitionCommitted)).toBe(true);

    // Second scope recovery: the previous transition converged, only its
    // cleanup delete was refused. A non-deletable leftover record must not be
    // reported forever as "Another V2 scope transition is already committed".
    // A new remote-scope hold is published on the recovered scope first (an
    // ordinary envelope publication, which advances commitSeq once more). It
    // runs while deletes still work, then deletes start failing again.
    const sourceEnvelope2 = scopeEnvelope(
      scopeTarget,
      10,
      4,
      scopeTargetNext,
    );
    const candidateEnvelope2 = scopeEnvelope(scopeTargetNext, 11, 5);
    const sourceWitness2 = await h.witnessStore.load();
    h.memory.refuseRemove = false;
    await new StateEnvelopeV2Store(h.adapter, {
      committed: scopePaths.stateCommitted,
      next: scopePaths.stateNext,
      previous: scopePaths.statePrevious,
      recovery: scopePaths.stateRecovery,
    }).publish(sourceEnvelope2);
    h.memory.refuseRemove = true;
    const committed2 = await h.store.commit({
      sourceEnvelope: sourceEnvelope2,
      candidate: candidateEnvelope2,
      sourceManifest: targetManifest,
      sourceWitness: sourceWitness2!,
      now: 200,
    });

    expect(committed2).toEqual(candidateEnvelope2);
    expect(JSON.parse(h.memory.files.get(scopePaths.stateCommitted)!))
      .toEqual(candidateEnvelope2);
    expect(await readStateV2Manifest(h.adapter, scopePaths.manifestCommitted))
      .toEqual(scopeManifest(scopeTargetNext, 11, 5, 200));
    expect(await h.witnessStore.load()).toMatchObject({
      revision: 3,
      status: "active",
      manifest: scopeManifest(scopeTargetNext, 11, 5, 200),
    });
    await expect(
      new StateV2ScopeTransitionStore(h.adapter, scopePaths).recover(),
    ).resolves.toEqual(candidateEnvelope2);
  });

  it("loads a finished transition when its control record and a later ordinary journal both survived refused cleanup", async () => {
    const h = await makeScopeHarness();
    h.memory.refuseRemove = true;
    await h.store.commit({
      sourceEnvelope,
      candidate: candidateEnvelope,
      sourceManifest,
      sourceWitness: h.sourceWitness,
      now: 100,
    });
    // A later ordinary state publication advances the same-scope envelope to
    // seq 10. Its cleanup delete is refused too, so the committed control
    // record, the ordinary recovery journal and previous slot coexist on disk.
    const nextEnvelope = scopeEnvelope(scopeTarget, 10, 4);
    await new StateEnvelopeV2Store(h.adapter, {
      committed: scopePaths.stateCommitted,
      next: scopePaths.stateNext,
      previous: scopePaths.statePrevious,
      recovery: scopePaths.stateRecovery,
    }).publish(nextEnvelope);
    expect(h.memory.files.has(scopePaths.stateRecovery)).toBe(true);
    expect(h.memory.files.has(scopePaths.transitionCommitted)).toBe(true);

    // Cold start: the finished transition must not roll back over the newer
    // envelope or throw "Ordinary V2 publication recovery must finish".
    const recovered = await new StateV2ScopeTransitionStore(
      h.adapter,
      scopePaths,
    ).recover();
    expect(recovered).toEqual(nextEnvelope);
    // The ordinary store still owns its journal and converges normally.
    expect(await new StateEnvelopeV2Store(h.adapter, {
      committed: scopePaths.stateCommitted,
      next: scopePaths.stateNext,
      previous: scopePaths.statePrevious,
      recovery: scopePaths.stateRecovery,
    }).load(scopeTarget)).toEqual(nextEnvelope);
    expect(await readStateV2Manifest(h.adapter, scopePaths.manifestCommitted))
      .toEqual(targetManifest);
    expect(await h.witnessStore.load()).toMatchObject({
      revision: 2,
      manifest: targetManifest,
    });
  });
});

// ---------------------------------------------------------------------------
// R4: StateEnvelopeV2Store rollback with refused delete + rename
// ---------------------------------------------------------------------------

const envelopePaths: StateEnvelopeV2Paths = {
  committed: "plugin/state-v2.json",
  next: "plugin/state-v2.next.json",
  previous: "plugin/state-v2.previous.json",
  recovery: "plugin/state-v2.recovery.json",
};

function fileEnvelope(commitSeq = 1): SyncStateEnvelopeV2 {
  const hash = "a".repeat(64);
  return {
    meta: {
      schemaVersion: 2,
      lifecycleEpoch: 3,
      commitSeq,
      committedAt: 1000 + commitSeq,
    },
    scope: {
      accountId: "account",
      driveId: "drive",
      vaultFolderId: "vault",
      filesRootId: "root",
    },
    remoteIndex: {
      schemaVersion: 2,
      filesRootId: "root",
      cursorRevision: commitSeq,
      deltaLink: `delta-${commitSeq}`,
      complete: true,
      itemsById: {
        folder: {
          id: "folder",
          parentId: "root",
          name: "notes",
          kind: "folder",
        },
        file: {
          id: "file",
          parentId: "folder",
          name: "a.md",
          kind: "file",
          eTag: `e${commitSeq}`,
          size: 1,
        },
      },
    },
    anchors: {
      schemaVersion: 2,
      byAnchorId: {
        anchor: {
          anchorId: "anchor",
          remoteId: "file",
          lastPath: "notes/a.md",
          contentHash: hash,
          size: 1,
          remoteETag: `e${commitSeq}`,
          confirmedAt: 1000 + commitSeq,
          confirmedBy: "equal-read",
        },
      },
    },
  };
}

function publishingJournal(previousCommitSeq: number, nextCommitSeq: number) {
  return {
    version: 1 as const,
    status: "publishing" as const,
    scope: fileEnvelope().scope,
    previousCommitSeq,
    nextCommitSeq,
    startedAt: 5,
  };
}

/** Same commit sequence, different cursor/hash payload: replacement bytes. */
function replacedSameSeq(commitSeq: number): SyncStateEnvelopeV2 {
  const replaced = fileEnvelope(commitSeq);
  replaced.remoteIndex.cursorRevision = 999;
  replaced.remoteIndex.deltaLink = "delta-replaced";
  replaced.anchors.byAnchorId.anchor!.remoteETag = "e-replaced";
  return replaced;
}

function makeEnvelopeHarness() {
  const memory = new RefusingAdapter();
  return {
    memory,
    adapter: memory as unknown as DataAdapter,
    store: new StateEnvelopeV2Store(
      memory as unknown as DataAdapter,
      envelopePaths,
    ),
  };
}

describe("R4 envelope rollback with refused delete and rename", () => {
  it("restores the exact previous envelope instead of accepting same-seq replacement bytes", async () => {
    const h = makeEnvelopeHarness();
    h.memory.files.set(
      envelopePaths.previous,
      JSON.stringify(fileEnvelope(1)),
    );
    h.memory.files.set(
      envelopePaths.committed,
      JSON.stringify(replacedSameSeq(1)),
    );
    h.memory.files.set(envelopePaths.next, JSON.stringify(fileEnvelope(2)));
    h.memory.files.set(
      envelopePaths.recovery,
      JSON.stringify(publishingJournal(1, 2)),
    );
    // Review probe: both destructive channels are refused; only write works.
    h.memory.refuseRemove = true;
    h.memory.refuseRename = true;

    await expect(
      h.store.recoverInterruptedPublish(fileEnvelope().scope),
    ).resolves.toBe("rolled-back");

    expect(JSON.parse(h.memory.files.get(envelopePaths.committed)!))
      .toEqual(fileEnvelope(1));
    expect(await h.store.load(fileEnvelope().scope)).toEqual(fileEnvelope(1));
    // The deletion is refused, so the exact previous evidence stays in place;
    // recovery must stay convergent on later loads.
    expect(JSON.parse(h.memory.files.get(envelopePaths.previous)!))
      .toEqual(fileEnvelope(1));
    await expect(
      h.store.recoverInterruptedPublish(fileEnvelope().scope),
    ).resolves.toBe("rolled-back");
    expect(await h.store.load(fileEnvelope().scope)).toEqual(fileEnvelope(1));
  });

  it("keeps journal-bound previous intact while a tampered write channel is refused", async () => {
    const h = makeEnvelopeHarness();
    h.memory.files.set(
      envelopePaths.previous,
      JSON.stringify(fileEnvelope(1)),
    );
    h.memory.files.set(
      envelopePaths.committed,
      JSON.stringify(replacedSameSeq(1)),
    );
    h.memory.files.set(envelopePaths.next, JSON.stringify(fileEnvelope(2)));
    h.memory.files.set(
      envelopePaths.recovery,
      JSON.stringify(publishingJournal(1, 2)),
    );
    h.memory.refuseRemove = true;
    h.memory.refuseRename = true;
    // The write channel replaces the restored bytes with a different payload:
    // the verified read-back must reject it and preserve previous.
    const write = h.memory.write.bind(h.memory);
    h.memory.write = async (path: string, value: string) => {
      if (path === envelopePaths.committed) {
        const tampered = JSON.parse(value);
        tampered.remoteIndex.cursorRevision = 777;
        await write(path, JSON.stringify(tampered));
        return;
      }
      await write(path, value);
    };

    await expect(
      h.store.recoverInterruptedPublish(fileEnvelope().scope),
    ).rejects.toThrow("Unable to rename, unknown reason");
    expect(JSON.parse(h.memory.files.get(envelopePaths.previous)!))
      .toEqual(fileEnvelope(1));
    expect(
      JSON.parse(h.memory.files.get(envelopePaths.committed)!)
        .remoteIndex.cursorRevision,
    ).toBe(777);
    // The load must fail closed while the channel still substitutes bytes.
    await expect(h.store.load(fileEnvelope().scope))
      .rejects.toThrow("Unable to rename, unknown reason");

    // Once the write channel is honest again, the previous envelope is restored
    // without relying on delete or rename.
    h.memory.write = write;
    await expect(
      h.store.recoverInterruptedPublish(fileEnvelope().scope),
    ).resolves.toBe("rolled-back");
    expect(JSON.parse(h.memory.files.get(envelopePaths.committed)!))
      .toEqual(fileEnvelope(1));
    await expect(h.store.load(fileEnvelope().scope))
      .resolves.toEqual(fileEnvelope(1));
  });

  it("does not accept a same-next-seq committed replacement while the journal-bound candidate is staged", async () => {
    const h = makeEnvelopeHarness();
    h.memory.files.set(
      envelopePaths.previous,
      JSON.stringify(fileEnvelope(1)),
    );
    h.memory.files.set(
      envelopePaths.committed,
      JSON.stringify(replacedSameSeq(2)),
    );
    h.memory.files.set(envelopePaths.next, JSON.stringify(fileEnvelope(2)));
    h.memory.files.set(
      envelopePaths.recovery,
      JSON.stringify(publishingJournal(1, 2)),
    );
    h.memory.refuseRemove = true;
    h.memory.refuseRename = true;

    await expect(
      h.store.recoverInterruptedPublish(fileEnvelope().scope),
    ).resolves.toBe("rolled-back");

    // The staged candidate still exists and differs from committed seq 2, so
    // committed is not a landed rename; the journal-bound previous is restored.
    expect(JSON.parse(h.memory.files.get(envelopePaths.committed)!))
      .toEqual(fileEnvelope(1));
    await expect(h.store.load(fileEnvelope().scope))
      .resolves.toEqual(fileEnvelope(1));
  });

  it("treats a committed slot equal to the promoted envelope as landed and retires the duplicate", async () => {
    const h = makeEnvelopeHarness();
    // A lost rename response that did land: the destination already holds the
    // exact previous bytes. This must stay accepted as a normal rollback.
    h.memory.files.set(
      envelopePaths.previous,
      JSON.stringify(fileEnvelope(1)),
    );
    h.memory.files.set(envelopePaths.next, JSON.stringify(fileEnvelope(2)));
    h.memory.files.set(
      envelopePaths.recovery,
      JSON.stringify(publishingJournal(1, 2)),
    );
    h.memory.refuseRemove = true;
    h.memory.refuseRename = true;
    const rename = h.memory.rename.bind(h.memory);
    h.memory.rename = async (from: string, to: string) => {
      if (from === envelopePaths.previous && to === envelopePaths.committed) {
        // Move lands, then the response is lost.
        h.memory.files.set(to, h.memory.files.get(from)!);
        h.memory.files.delete(from);
        throw new Error("rename response lost");
      }
      await rename(from, to);
    };

    await expect(
      h.store.recoverInterruptedPublish(fileEnvelope().scope),
    ).resolves.toBe("rolled-back");
    expect(JSON.parse(h.memory.files.get(envelopePaths.committed)!))
      .toEqual(fileEnvelope(1));
    await expect(h.store.load(fileEnvelope().scope))
      .resolves.toEqual(fileEnvelope(1));
  });
});
