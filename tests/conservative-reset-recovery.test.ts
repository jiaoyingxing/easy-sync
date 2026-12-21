import { describe, expect, it } from "vitest";
import {
  areIndependentConservativeResetRecords,
  conservativeResetAnchorMatchesHintProvenMove,
  conservativeResetRecordPaths,
  isConservativeResetOrdinaryRecord,
  isOrdinaryFileRecoveryRecord,
  isParentSpellingAlias,
} from "../src/sync/conservative-reset-recovery";
import type { SyncAnchorV2 } from "../src/sync/state-envelope-v2";
import type {
  MutationAction,
  MutationCheckpointV1,
  MutationLedgerEntryV1,
  MutationRemoteExpectation,
  RemoteFileEntry,
  SyncScope,
} from "../src/sync/types";

const scope: SyncScope = {
  accountId: "account",
  driveId: "drive",
  appRootId: "app-root",
  vaultsRootId: "vaults-root",
  vaultRootId: "vault-root",
  filesRootId: "files-root",
};
const local = { exists: true as const, hash: "a".repeat(64), size: 10 };
const missingLocal = { exists: false as const };
const remote = (driveId: string): MutationRemoteExpectation => ({
  exists: true,
  driveId,
  eTag: `etag-${driveId}`,
  size: 10,
  sha256Hash: "a".repeat(64),
});
const missingRemote = { exists: false as const };

function emptyCheckpoint(): MutationCheckpointV1 {
  return {
    baseUpserts: [],
    baseRemovals: [],
    remoteUpserts: [],
    remoteDeletes: [],
    pendingConflictRemovals: [],
    pendingDeleteRemovals: [],
  };
}

function remoteEntry(
  path: string,
  driveId: string,
  hash = local.hash,
): RemoteFileEntry {
  return {
    path,
    driveId,
    parentId: "files-root",
    size: 10,
    mtime: 1,
    eTag: `etag-${driveId}-result`,
    cTag: `ctag-${driveId}`,
    sha256Hash: hash,
  };
}

function record(
  action: MutationAction,
  options: {
    operationId?: string;
    path?: string;
    sourcePath?: string;
    expectedRemote?: MutationRemoteExpectation;
    receipt?: boolean;
  } = {},
): MutationLedgerEntryV1 {
  const path = options.path ?? `${action}.md`;
  const operationId = options.operationId ?? `op-${action}`;
  const sourcePath = options.sourcePath
    ?? ((action === "renameRemote" || action === "moveLocal")
      ? `old-${path}`
      : undefined);
  const expectedLocal = action === "download" || action === "deleteRemote"
    ? missingLocal
    : local;
  const expectedRemote = options.expectedRemote
    ?? (action === "deleteLocal" ? missingRemote : remote(`id-${action}`));
  const intent = {
    version: 1 as const,
    operationId,
    planRevision: 1,
    scope,
    action,
    path,
    ...(sourcePath ? { sourcePath } : {}),
    expectedLocal,
    expectedRemote,
    ...(action === "merge"
      ? { target: { hash: "b".repeat(64), size: 10 } }
      : {}),
    createdAt: 1,
  };
  if (!options.receipt) return { intent, receipt: null };
  const checkpoint = emptyCheckpoint();
  const upsert = remoteEntry(
    path,
    expectedRemote.exists
      ? expectedRemote.driveId
      : `created-${action}`,
    action === "merge" ? "b".repeat(64) : local.hash,
  );
  switch (action) {
    case "upload":
      checkpoint.baseUpserts.push({
        path,
        hash: local.hash,
        size: local.size,
        eTag: upsert.eTag,
      });
      checkpoint.remoteUpserts.push(upsert);
      break;
    case "download":
      checkpoint.baseUpserts.push({
        path,
        hash: expectedRemote.exists && expectedRemote.sha256Hash
          ? expectedRemote.sha256Hash
          : local.hash,
        size: 10,
        eTag: (expectedRemote as Extract<MutationRemoteExpectation, { exists: true }>).eTag,
      });
      break;
    case "deleteRemote":
      checkpoint.baseRemovals.push(path);
      checkpoint.remoteDeletes.push(path);
      break;
    case "deleteLocal":
      checkpoint.baseRemovals.push(path);
      checkpoint.pendingDeleteRemovals.push(path);
      break;
    case "renameRemote":
    case "moveLocal":
      checkpoint.baseUpserts.push({
        path,
        hash: local.hash,
        size: local.size,
        eTag: upsert.eTag,
      });
      checkpoint.baseRemovals.push(sourcePath!);
      checkpoint.remoteUpserts.push(upsert);
      checkpoint.remoteDeletes.push(sourcePath!);
      break;
    case "merge":
      checkpoint.baseUpserts.push({
        path,
        hash: "b".repeat(64),
        size: 10,
        eTag: upsert.eTag,
      });
      checkpoint.remoteUpserts.push(upsert);
      checkpoint.pendingConflictRemovals.push(path);
      break;
  }
  return {
    intent,
    receipt: {
      version: 1,
      operationId,
      completedAt: 2,
      checkpoint,
    },
  };
}

/**
 * The field-reported settlement shape (2026-09-22 iOS, F9 case 3): a
 * follow-the-remote-move receipt written by the execution chain when the
 * moved remote content advanced and Graph provided no sha256Hash. The base
 * proves the local side, the remote upsert proves the planned remote world
 * (identity + eTag + size), and the size divergence is recorded honestly.
 */
function buildShaUnknownDivergentReceipt(): MutationLedgerEntryV1 {
  const entry = record("moveLocal");
  if (
    !entry.intent.expectedRemote.exists
    || !entry.intent.sourcePath
  ) {
    throw new Error("move fixture requires a remote identity and source path");
  }
  const remoteExpect = entry.intent.expectedRemote;
  remoteExpect.size = 12;
  delete remoteExpect.sha256Hash;
  entry.receipt = {
    version: 1,
    operationId: entry.intent.operationId,
    completedAt: 4,
    checkpoint: {
      baseUpserts: [{
        path: entry.intent.path,
        hash: local.hash,
        size: local.size,
        eTag: remoteExpect.eTag,
      }],
      baseRemovals: [entry.intent.sourcePath],
      remoteUpserts: [{
        path: entry.intent.path,
        driveId: remoteExpect.driveId,
        parentId: "files-root",
        size: remoteExpect.size,
        mtime: 1,
        eTag: remoteExpect.eTag,
        cTag: "ctag-sha-unknown-divergent",
      }],
      remoteDeletes: [entry.intent.sourcePath],
      pendingConflictRemovals: [],
      pendingDeleteRemovals: [],
    },
  };
  return entry;
}

describe("conservative reset ordinary-file recovery contract", () => {
  for (const action of [
    "upload",
    "download",
    "deleteRemote",
    "deleteLocal",
    "renameRemote",
    "moveLocal",
    "merge",
  ] as const) {
    it(`accepts canonical ${action} intent and receipt shapes`, () => {
      const intentOnly = record(action);
      expect(isOrdinaryFileRecoveryRecord(intentOnly, scope)).toBe(true);
      // Unreceipted moves may have already followed the remote path while
      // content alignment is still pending; reset keeps them out of the
      // conservative capsule until the recovery chain settles them.
      expect(isConservativeResetOrdinaryRecord(intentOnly, scope)).toBe(
        action !== "renameRemote" && action !== "moveLocal",
      );
      const receipted = record(action, { receipt: true });
      expect(isOrdinaryFileRecoveryRecord(receipted, scope)).toBe(true);
      expect(isConservativeResetOrdinaryRecord(receipted, scope)).toBe(true);
    });
  }

  it("keeps response-unknown create upload in ordinary isolation but out of reset", () => {
    const create = record("upload", { expectedRemote: missingRemote });
    expect(isOrdinaryFileRecoveryRecord(create, scope)).toBe(true);
    expect(isConservativeResetOrdinaryRecord(create, scope)).toBe(false);
    expect(isConservativeResetOrdinaryRecord(
      record("upload", { expectedRemote: missingRemote, receipt: true }),
      scope,
    )).toBe(true);
  });

  it("admits parent-spelling moveLocal intents and valid receipts", () => {
    // A case-only folder rename can leave this intent behind (case-sensitive
    // host). The unreceipted form settles zero-write once the planned result
    // is present; the receipted form is admitted so the existing receipt
    // validation can commit its checkpoint when the target parent already
    // matches the committed index. A receipt that does not prove the move
    // still fails the ordinary receipt contract.
    expect(isParentSpellingAlias("Dir/a.md", "dir/a.md")).toBe(true);
    expect(isParentSpellingAlias("Dir/A.md", "dir/a.md")).toBe(false);
    expect(isParentSpellingAlias("Archive/a.md", "Notes/a.md")).toBe(false);
    expect(isParentSpellingAlias("Dir/a.md", "Dir/a.md")).toBe(false);
    expect(isOrdinaryFileRecoveryRecord(
      record("moveLocal", { path: "Dir/a.md", sourcePath: "dir/a.md" }),
      scope,
    )).toBe(true);
    expect(isConservativeResetOrdinaryRecord(
      record("moveLocal", { path: "Dir/a.md", sourcePath: "dir/a.md" }),
      scope,
    )).toBe(false);
    expect(isOrdinaryFileRecoveryRecord(
      record("moveLocal", {
        path: "Dir/a.md",
        sourcePath: "dir/a.md",
        receipt: true,
      }),
      scope,
    )).toBe(true);
  });

  it("admits a content-diverged moveLocal intent to recovery but rejects its stale pure-rename receipt", () => {
    // A1 one-shot converge: the intent may legally declare different content
    // on the two sides (remote moved and edited). The unreceipted intent is
    // admitted so the recovery chain can align and settle it; a receipt that
    // still only proves the old pure-rename shape for a diverged intent
    // remains invalid because it cannot prove "local == remote" anymore.
    const splitMoveIdentity = record("moveLocal");
    if (!splitMoveIdentity.intent.expectedRemote.exists) {
      throw new Error("move fixture requires a remote identity");
    }
    splitMoveIdentity.intent.expectedRemote.size += 1;
    expect(isOrdinaryFileRecoveryRecord(splitMoveIdentity, scope)).toBe(true);
    expect(isConservativeResetOrdinaryRecord(splitMoveIdentity, scope)).toBe(false);
    expect(isOrdinaryFileRecoveryRecord(
      record("moveLocal", { receipt: true }),
      scope,
    )).toBe(true);
    const staleReceipt = record("moveLocal", { receipt: true });
    if (!staleReceipt.intent.expectedRemote.exists) {
      throw new Error("move fixture requires a remote identity");
    }
    staleReceipt.intent.expectedRemote.size += 1;
    expect(isOrdinaryFileRecoveryRecord(staleReceipt, scope)).toBe(false);
  });

  it("admits a hint-proven rename whose base keeps the pre-move content", () => {
    // 2026-11-05 host-hint shape: the user renamed + edited + moved locally.
    // The receipt's base is the PRE-move common content (the anchor) while the
    // intent's expectedLocal is the edited local file. The host hint names the
    // moved identity; the remote bytes still match the base size. Without the
    // hint marker the same receipt stays invalid.
    const path = "sub/note.md";
    const sourcePath = "note.md";
    const driveId = "id-hint-rename";
    const checkpoint = emptyCheckpoint();
    checkpoint.baseUpserts.push({
      path,
      hash: "b".repeat(64),
      size: 10,
      eTag: `etag-${driveId}-result`,
    });
    checkpoint.baseRemovals.push(sourcePath);
    checkpoint.remoteUpserts.push(remoteEntry(path, driveId));
    checkpoint.remoteDeletes.push(sourcePath);
    checkpoint.fileMoveHintRemovals = [driveId];
    const intent = {
      version: 1 as const,
      operationId: "op-hint-rename",
      planRevision: 1,
      scope,
      action: "renameRemote" as const,
      path,
      sourcePath,
      expectedLocal: local,
      expectedRemote: {
        exists: true as const,
        driveId,
        eTag: `etag-${driveId}`,
        size: 10,
        sha256Hash: undefined,
      },
      createdAt: 1,
    };
    const receipt = {
      version: 1 as const,
      operationId: intent.operationId,
      completedAt: 2,
      checkpoint,
    };
    expect(isOrdinaryFileRecoveryRecord({ intent, receipt }, scope)).toBe(true);

    const withoutHint = {
      intent,
      receipt: {
        ...receipt,
        checkpoint: { ...checkpoint, fileMoveHintRemovals: undefined },
      },
    };
    expect(isOrdinaryFileRecoveryRecord(withoutHint, scope)).toBe(false);
  });

  it("admits a hint-proven composite move+upload receipt with changed size", () => {
    // 2026-11-05 same-round convergence: the move and the edited upload share
    // one receipt. The base is the edited local bytes (size may differ from
    // the pre-move remote), and the hint marker names the moved identity.
    const path = "sub/note.md";
    const sourcePath = "note.md";
    const driveId = "id-hint-composite";
    const newHash = "c".repeat(64);
    const newSize = 14;
    const checkpoint = emptyCheckpoint();
    checkpoint.baseUpserts.push({
      path,
      hash: newHash,
      size: newSize,
      eTag: `etag-${driveId}-result`,
    });
    checkpoint.baseRemovals.push(sourcePath);
    checkpoint.remoteUpserts.push({
      ...remoteEntry(path, driveId, newHash),
      size: newSize,
    });
    checkpoint.remoteDeletes.push(sourcePath);
    checkpoint.fileMoveHintRemovals = [driveId];
    const intent = {
      version: 1 as const,
      operationId: "op-hint-composite",
      planRevision: 1,
      scope,
      action: "renameRemote" as const,
      path,
      sourcePath,
      expectedLocal: { exists: true as const, hash: newHash, size: newSize },
      expectedRemote: {
        exists: true as const,
        driveId,
        eTag: `etag-${driveId}`,
        size: 10,
        sha256Hash: undefined,
      },
      createdAt: 1,
    };
    const receipt = {
      version: 1 as const,
      operationId: intent.operationId,
      completedAt: 2,
      checkpoint,
    };
    expect(isOrdinaryFileRecoveryRecord({ intent, receipt }, scope)).toBe(true);

    const withoutHint = {
      intent,
      receipt: {
        ...receipt,
        checkpoint: { ...checkpoint, fileMoveHintRemovals: undefined },
      },
    };
    expect(isOrdinaryFileRecoveryRecord(withoutHint, scope)).toBe(false);
  });

  it("binds the pre-move anchor to an F46 hint-proven moveLocal receipt", () => {
    // F46: the planner keeps the local edit in expectedLocal while the
    // receipt records the pre-move anchor bytes as its base at the TARGET
    // path. The committed anchor still sits at sourcePath, so the capsule
    // must bind it by the hint-proven move proof instead of a same-path base.
    const path = "sub/moved.md";
    const sourcePath = "note.md";
    const driveId = "id-f46-anchor";
    const editedHash = "d".repeat(64);
    const checkpoint = emptyCheckpoint();
    checkpoint.baseUpserts.push({
      path,
      hash: local.hash,
      size: local.size,
      eTag: "etag-moved",
    });
    checkpoint.baseRemovals.push(sourcePath);
    checkpoint.remoteUpserts.push({
      ...remoteEntry(path, driveId),
      size: local.size,
      eTag: "etag-moved",
      sha256Hash: local.hash,
    });
    checkpoint.remoteDeletes.push(sourcePath);
    checkpoint.fileMoveHintRemovals = [driveId];
    const intent = {
      version: 1 as const,
      operationId: "op-f46-anchor",
      planRevision: 1,
      scope,
      action: "moveLocal" as const,
      path,
      sourcePath,
      expectedLocal: { exists: true as const, hash: editedHash, size: 12 },
      expectedRemote: {
        exists: true as const,
        driveId,
        eTag: "etag-moved",
        size: local.size,
        sha256Hash: undefined,
      },
      createdAt: 1,
    };
    const receipted = {
      intent,
      receipt: {
        version: 1 as const,
        operationId: intent.operationId,
        completedAt: 2,
        checkpoint,
      },
    };
    const anchor: SyncAnchorV2 = {
      anchorId: `file:${driveId}`,
      remoteId: driveId,
      lastPath: sourcePath,
      contentHash: local.hash,
      size: local.size,
      remoteETag: "etag-old",
      confirmedAt: 1,
      confirmedBy: "equal-read",
    };
    expect(isConservativeResetOrdinaryRecord(receipted, scope)).toBe(true);
    expect(conservativeResetAnchorMatchesHintProvenMove(anchor, receipted))
      .toBe(true);

    expect(conservativeResetAnchorMatchesHintProvenMove(
      { ...anchor, contentHash: "c".repeat(64) },
      receipted,
    )).toBe(false);
    expect(conservativeResetAnchorMatchesHintProvenMove(
      { ...anchor, lastPath: "other.md" },
      receipted,
    )).toBe(false);
    expect(conservativeResetAnchorMatchesHintProvenMove(anchor, {
      intent,
      receipt: {
        ...receipted.receipt,
        checkpoint: { ...checkpoint, fileMoveHintRemovals: undefined },
      },
    })).toBe(false);
  });

  it("binds the pre-move anchor to a hint-proven composite move+upload receipt", () => {
    const path = "sub/composite.md";
    const sourcePath = "composite.md";
    const driveId = "id-hint-composite-anchor";
    const newHash = "c".repeat(64);
    const newSize = 14;
    const checkpoint = emptyCheckpoint();
    checkpoint.baseUpserts.push({
      path,
      hash: newHash,
      size: newSize,
      eTag: "etag-moved",
    });
    checkpoint.baseRemovals.push(sourcePath);
    checkpoint.remoteUpserts.push({
      ...remoteEntry(path, driveId, newHash),
      size: newSize,
      eTag: "etag-moved",
    });
    checkpoint.remoteDeletes.push(sourcePath);
    checkpoint.fileMoveHintRemovals = [driveId];
    const intent = {
      version: 1 as const,
      operationId: "op-hint-composite-anchor",
      planRevision: 1,
      scope,
      action: "renameRemote" as const,
      path,
      sourcePath,
      expectedLocal: { exists: true as const, hash: newHash, size: newSize },
      expectedRemote: {
        exists: true as const,
        driveId,
        eTag: "etag-old",
        size: local.size,
        sha256Hash: undefined,
      },
      createdAt: 1,
    };
    const receipted = {
      intent,
      receipt: {
        version: 1 as const,
        operationId: intent.operationId,
        completedAt: 2,
        checkpoint,
      },
    };
    const anchor: SyncAnchorV2 = {
      anchorId: `file:${driveId}`,
      remoteId: driveId,
      lastPath: sourcePath,
      contentHash: local.hash,
      size: local.size,
      remoteETag: "etag-old",
      confirmedAt: 1,
      confirmedBy: "equal-read",
    };
    expect(isConservativeResetOrdinaryRecord(receipted, scope)).toBe(true);
    expect(conservativeResetAnchorMatchesHintProvenMove(anchor, receipted))
      .toBe(true);
    expect(conservativeResetAnchorMatchesHintProvenMove(
      { ...anchor, remoteETag: "etag-other" },
      receipted,
    )).toBe(false);
    expect(conservativeResetAnchorMatchesHintProvenMove(
      { ...anchor, lastPath: "other.md" },
      receipted,
    )).toBe(false);
  });

  it("admits a cTag-aligned moveLocal receipt with the execution marker", () => {
    // 2026-11-05 receiver-side gap: Graph returned no SHA-256, the remote
    // moved+edited, and the executor rewrote the local target with the exact
    // remote bytes. The marker is the execution chain's read-back proof; the
    // base is the aligned content. Without the marker the same receipt is a
    // sha-unknown divergent move and must stay rejected.
    const path = "new.md";
    const sourcePath = "old.md";
    const driveId = "id-cTag-aligned";
    const checkpoint = emptyCheckpoint();
    checkpoint.baseUpserts.push({
      path,
      hash: "b".repeat(64),
      size: 20,
      eTag: "etag-result",
    });
    checkpoint.baseRemovals.push(sourcePath);
    checkpoint.remoteUpserts.push({
      ...remoteEntry(path, driveId, "b".repeat(64)),
      size: 20,
      eTag: "etag-result",
      cTag: "ctag-new",
    });
    checkpoint.remoteDeletes.push(sourcePath);
    checkpoint.contentAlignedFromRemote = true;
    const intent = {
      version: 1 as const,
      operationId: "op-cTag-aligned",
      planRevision: 1,
      scope,
      action: "moveLocal" as const,
      path,
      sourcePath,
      expectedLocal: { exists: true as const, hash: "a".repeat(64), size: 10 },
      expectedRemote: {
        exists: true as const,
        driveId,
        eTag: "etag-old",
        size: 10,
        sha256Hash: undefined,
      },
      createdAt: 1,
    };
    const receipt = {
      version: 1 as const,
      operationId: intent.operationId,
      completedAt: 2,
      checkpoint,
    };
    expect(isOrdinaryFileRecoveryRecord({ intent, receipt }, scope)).toBe(true);

    const withoutMarker = {
      intent,
      receipt: {
        ...receipt,
        checkpoint: { ...checkpoint, contentAlignedFromRemote: undefined },
      },
    };
    expect(isOrdinaryFileRecoveryRecord(withoutMarker, scope)).toBe(false);
  });

  it("admits only file-name spelling aliases for case-only rename records", () => {
    // 2026-10-22 field shape: the user changes a file's letter case locally,
    // detectRenames emits renameRemote, and the two paths normalize-equal.
    // The shape is a real rename (same byte-identical parent) and must be
    // receiptable so execution and recovery keep the ordinary record
    // contract; exact self-moves and parent spelling changes remain rejected.
    // 2026-11-05: a CLOUD-side case-only rename makes the identity planner emit
    // moveLocal with the same alias shape, so that action is admitted too —
    // with the identical byte-identical-parent predicate.
    expect(isOrdinaryFileRecoveryRecord(
      record("renameRemote", { path: "MJW.md", sourcePath: "mjw.md" }),
      scope,
    )).toBe(true);
    expect(isOrdinaryFileRecoveryRecord(
      record("renameRemote", {
        path: "sub/MJW.md",
        sourcePath: "sub/mjw.md",
        receipt: true,
      }),
      scope,
    )).toBe(true);
    expect(isOrdinaryFileRecoveryRecord(
      record("moveLocal", { path: "MJW.md", sourcePath: "mjw.md" }),
      scope,
    )).toBe(true);

    expect(isOrdinaryFileRecoveryRecord(
      record("renameRemote", { path: "mjw.md", sourcePath: "mjw.md" }),
      scope,
    )).toBe(false);
    expect(isOrdinaryFileRecoveryRecord(
      record("renameRemote", { path: "Dir/MJW.md", sourcePath: "dir/mjw.md" }),
      scope,
    )).toBe(false);
    expect(isOrdinaryFileRecoveryRecord(
      record("moveLocal", { path: "mjw.md", sourcePath: "mjw.md" }),
      scope,
    )).toBe(false);
    expect(isOrdinaryFileRecoveryRecord(
      record("moveLocal", { path: "Dir/MJW.md", sourcePath: "dir/mjw.md" }),
      scope,
    )).toBe(false);
  });

  it("rejects parser-readable but non-canonical intent and receipt shapes", () => {
    const wrongUpload = record("upload");
    wrongUpload.intent.expectedLocal = { exists: false };
    expect(isOrdinaryFileRecoveryRecord(wrongUpload, scope)).toBe(false);

    const extraSource = record("download");
    extraSource.intent.sourcePath = "old.md";
    expect(isOrdinaryFileRecoveryRecord(extraSource, scope)).toBe(false);

    const malformedReceipt = record("download", { receipt: true });
    malformedReceipt.receipt!.checkpoint.baseUpserts.push({
      path: malformedReceipt.intent.path,
      hash: "c".repeat(64),
      size: 10,
      eTag: "duplicate",
    });
    expect(isOrdinaryFileRecoveryRecord(malformedReceipt, scope)).toBe(false);

    const unrelatedPending = record("upload", { receipt: true });
    unrelatedPending.receipt!.checkpoint.pendingDeleteRemovals.push("other.md");
    expect(isOrdinaryFileRecoveryRecord(unrelatedPending, scope)).toBe(false);
  });

  it("accepts both pending carriers only when the receipt binds both to its own path", () => {
    const bounded = record("upload", { receipt: true });
    bounded.receipt!.checkpoint.pendingConflictRemovals = [bounded.intent.path];
    bounded.receipt!.checkpoint.pendingDeleteRemovals = [bounded.intent.path];
    expect(isOrdinaryFileRecoveryRecord(bounded, scope)).toBe(true);
    expect(isConservativeResetOrdinaryRecord(bounded, scope)).toBe(true);

    bounded.receipt!.checkpoint.pendingDeleteRemovals = ["other.md"];
    expect(isOrdinaryFileRecoveryRecord(bounded, scope)).toBe(false);
  });

  it("rejects receipts whose durable versions do not bind to the intent", () => {
    const wrongUpload = record("upload", { receipt: true });
    wrongUpload.receipt!.checkpoint.remoteUpserts[0].sha256Hash = "c".repeat(64);
    expect(isConservativeResetOrdinaryRecord(wrongUpload, scope)).toBe(false);

    const wrongDownload = record("download", { receipt: true });
    wrongDownload.receipt!.checkpoint.baseUpserts[0].eTag = "stale-etag";
    expect(isConservativeResetOrdinaryRecord(wrongDownload, scope)).toBe(false);

    const wrongRename = record("renameRemote", { receipt: true });
    wrongRename.receipt!.checkpoint.remoteUpserts[0].driveId = "replacement-id";
    expect(isConservativeResetOrdinaryRecord(wrongRename, scope)).toBe(false);

    const wrongMove = record("moveLocal", { receipt: true });
    wrongMove.receipt!.checkpoint.baseUpserts[0].size += 1;
    expect(isConservativeResetOrdinaryRecord(wrongMove, scope)).toBe(false);

    const wrongMerge = record("merge", { receipt: true });
    wrongMerge.receipt!.checkpoint.baseUpserts[0].hash = "d".repeat(64);
    expect(isConservativeResetOrdinaryRecord(wrongMerge, scope)).toBe(false);
  });

  it("accepts a content-aligned moveLocal receipt (remote move + edit, one-shot converge)", () => {
    // A1（1.3.8）把「远端移动+改内容、本地未变」从冲突改为 move-local；同轮内容
    // 对齐后收据的 base 已是远端预期内容，而意图的 expectedLocal 仍是旧内容。
    // 收据证明目标（本机==远端、identity/eTag 对得上）与原语义一致，应放行。
    const aligned = record("moveLocal");
    if (!aligned.intent.expectedRemote.exists || !aligned.intent.sourcePath) {
      throw new Error("move fixture requires a remote identity and source path");
    }
    const remoteExpect = aligned.intent.expectedRemote;
    remoteExpect.size = 20;
    remoteExpect.sha256Hash = "b".repeat(64);
    const receiptBase = {
      path: aligned.intent.path,
      hash: "b".repeat(64),
      size: 20,
      eTag: remoteExpect.eTag,
    };
    aligned.receipt = {
      version: 1,
      operationId: aligned.intent.operationId,
      completedAt: 3,
      checkpoint: {
        baseUpserts: [receiptBase],
        baseRemovals: [aligned.intent.sourcePath],
        remoteUpserts: [{
          path: aligned.intent.path,
          driveId: remoteExpect.driveId,
          parentId: "files-root",
          size: 20,
          mtime: 1,
          eTag: remoteExpect.eTag,
          cTag: "ctag-aligned",
          sha256Hash: "b".repeat(64),
        }],
        remoteDeletes: [aligned.intent.sourcePath],
        pendingConflictRemovals: [],
        pendingDeleteRemovals: [],
      },
    };
    expect(isOrdinaryFileRecoveryRecord(aligned, scope)).toBe(true);
    expect(isConservativeResetOrdinaryRecord(aligned, scope)).toBe(true);
  });

  it("admits a sha-unknown divergent moveLocal receipt (plain move, bytes pending ordinary convergence)", () => {
    // 野外判例 2026-09-22（iOS 1.4.13，F9 家族第三例）：OneDrive 个人版
    // 经常不提供 SHA-256（身份移动专题在案的外部约束）。执行链在远端 hash
    // 未知时按合同写「纯移动」收据——base 证本地侧（hash+size）、remote
    // 证云端计划世界（identity+eTag+size），两侧尺寸分歧如实入账，字节收
    // 敛留给下一轮普通同路径决策。旧两形态（内容对齐/纯改名）都要求内容
    // 同一性证明，会拒绝该收据并把记录永久卡成 intent-only。第三形态只在
    // 意图自身无远端 hash 时启用，hash 已知场景仍强制走对齐（形态一）。
    const divergent = buildShaUnknownDivergentReceipt();
    expect(isOrdinaryFileRecoveryRecord(divergent, scope)).toBe(true);
    expect(isConservativeResetOrdinaryRecord(divergent, scope)).toBe(true);
  });

  it("still rejects sha-unknown plain-move receipts whose facts do not bind to the intent", () => {
    // 第三形态不放宽事实绑定：收据声称的云端版本与意图计划的世界不一致
    // （eTag 漂移 / 尺寸不符 / 携带意图没有的 hash / base 不证本地期望）
    // 时必须维持拒绝，否则收据就能改写计划事实。
    const driftedEtag = buildShaUnknownDivergentReceipt();
    driftedEtag.receipt!.checkpoint.remoteUpserts[0].eTag = "drifted-etag";
    expect(isOrdinaryFileRecoveryRecord(driftedEtag, scope)).toBe(false);

    const wrongRemoteSize = buildShaUnknownDivergentReceipt();
    wrongRemoteSize.receipt!.checkpoint.remoteUpserts[0].size = 13;
    expect(isOrdinaryFileRecoveryRecord(wrongRemoteSize, scope)).toBe(false);

    const unexpectedHash = buildShaUnknownDivergentReceipt();
    unexpectedHash.receipt!.checkpoint.remoteUpserts[0].sha256Hash = "c".repeat(64);
    expect(isOrdinaryFileRecoveryRecord(unexpectedHash, scope)).toBe(false);

    const wrongBase = buildShaUnknownDivergentReceipt();
    wrongBase.receipt!.checkpoint.baseUpserts[0].hash = "d".repeat(64);
    expect(isOrdinaryFileRecoveryRecord(wrongBase, scope)).toBe(false);

    // hash 已知的分歧意图不适用第三形态：执行链必须先对齐（形态一）。
    const hashKnown = buildShaUnknownDivergentReceipt();
    const hashKnownRemote = hashKnown.intent.expectedRemote;
    if (!hashKnownRemote.exists) throw new Error("move fixture requires a remote identity");
    hashKnownRemote.sha256Hash = "e".repeat(64);
    expect(isOrdinaryFileRecoveryRecord(hashKnown, scope)).toBe(false);
  });

  it("rejects a sha-unknown plain-move receipt smuggling extra checkpoint entries", () => {
    // 走私钉子：回执 checkpoint 的路径表是精确表（形状断言逐 action 核对
    // 恰一项/恰 source），多带任何条目即整单拒绝——第三形态不提供夹带面。
    const smuggledDeletes = buildShaUnknownDivergentReceipt();
    smuggledDeletes.receipt!.checkpoint.remoteDeletes.push(
      smuggledDeletes.intent.sourcePath!,
    );
    expect(isOrdinaryFileRecoveryRecord(smuggledDeletes, scope)).toBe(false);

    const smuggledUpserts = buildShaUnknownDivergentReceipt();
    smuggledUpserts.receipt!.checkpoint.baseUpserts.push({
      path: smuggledUpserts.intent.sourcePath!,
      hash: local.hash,
      size: local.size,
      eTag: "sneak-etag",
    });
    expect(isOrdinaryFileRecoveryRecord(smuggledUpserts, scope)).toBe(false);
  });

  it("still rejects aligned-shaped moveLocal receipts whose facts do not bind", () => {
    const aligned = record("moveLocal");
    if (!aligned.intent.expectedRemote.exists || !aligned.intent.sourcePath) {
      throw new Error("move fixture requires a remote identity and source path");
    }
    const remoteExpect = aligned.intent.expectedRemote;
    remoteExpect.size = 20;
    remoteExpect.sha256Hash = "b".repeat(64);
    const checkpoint = {
      baseUpserts: [{
        path: aligned.intent.path,
        hash: "b".repeat(64),
        size: 20,
        eTag: remoteExpect.eTag,
      }],
      baseRemovals: [aligned.intent.sourcePath],
      remoteUpserts: [{
        path: aligned.intent.path,
        driveId: remoteExpect.driveId,
        parentId: "files-root",
        size: 20,
        mtime: 1,
        eTag: remoteExpect.eTag,
        cTag: "ctag-aligned",
        sha256Hash: "b".repeat(64),
      }],
      remoteDeletes: [aligned.intent.sourcePath],
      pendingConflictRemovals: [],
      pendingDeleteRemovals: [],
    };
    const wrongIdentity = record("moveLocal");
    if (!wrongIdentity.intent.expectedRemote.exists || !wrongIdentity.intent.sourcePath) {
      throw new Error("move fixture requires a remote identity and source path");
    }
    wrongIdentity.intent.expectedRemote.size = 20;
    wrongIdentity.intent.expectedRemote.sha256Hash = "b".repeat(64);
    wrongIdentity.receipt = {
      version: 1,
      operationId: wrongIdentity.intent.operationId,
      completedAt: 3,
      checkpoint: {
        ...structuredClone(checkpoint),
        remoteUpserts: [{
          ...checkpoint.remoteUpserts[0],
          driveId: "replacement-id",
        }],
      },
    };
    expect(isOrdinaryFileRecoveryRecord(wrongIdentity, scope)).toBe(false);

    const thirdPartyContent = record("moveLocal");
    if (!thirdPartyContent.intent.expectedRemote.exists || !thirdPartyContent.intent.sourcePath) {
      throw new Error("move fixture requires a remote identity and source path");
    }
    thirdPartyContent.intent.expectedRemote.size = 20;
    thirdPartyContent.intent.expectedRemote.sha256Hash = "b".repeat(64);
    thirdPartyContent.receipt = {
      version: 1,
      operationId: thirdPartyContent.intent.operationId,
      completedAt: 3,
      checkpoint: {
        ...structuredClone(checkpoint),
        baseUpserts: [{
          ...checkpoint.baseUpserts[0],
          hash: "c".repeat(64),
        }],
      },
    };
    expect(isOrdinaryFileRecoveryRecord(thirdPartyContent, scope)).toBe(false);
  });

  it("owns every exact source, target and checkpoint path", () => {
    const moved = record("renameRemote", { receipt: true });
    expect(conservativeResetRecordPaths(moved)).toEqual([
      moved.intent.sourcePath,
      moved.intent.path,
    ]);
  });

  it("rejects duplicate operations and normalized path intersections", () => {
    const first = record("download", { operationId: "same", path: "A.md" });
    const duplicate = record("download", { operationId: "same", path: "B.md" });
    expect(areIndependentConservativeResetRecords([first, duplicate])).toBe(false);
    const caseCollision = record("download", {
      operationId: "other",
      path: "a.md",
    });
    expect(areIndependentConservativeResetRecords([first, caseCollision])).toBe(false);
  });

  it("rejects ancestor namespaces while keeping siblings independent", () => {
    const parentFile = record("download", {
      operationId: "parent-file",
      path: "Dir",
      expectedRemote: remote("id-parent"),
    });
    const descendant = record("download", {
      operationId: "descendant",
      path: "Dir/a.md",
      expectedRemote: remote("id-descendant"),
    });
    const sibling = record("download", {
      operationId: "sibling",
      path: "Other/b.md",
      expectedRemote: remote("id-sibling"),
    });

    expect(areIndependentConservativeResetRecords([
      parentFile,
      descendant,
    ])).toBe(false);
    expect(areIndependentConservativeResetRecords([
      descendant,
      sibling,
    ])).toBe(true);
    const descendantId = (descendant.intent.expectedRemote as Extract<
      MutationRemoteExpectation,
      { exists: true }
    >).driveId;
    expect(areIndependentConservativeResetRecords(
      [descendant],
      new Map([[descendantId, "Dir"]]),
    )).toBe(true);
    expect(areIndependentConservativeResetRecords(
      [descendant, parentFile],
      new Map([[descendantId, "Dir"]]),
    )).toBe(false);
  });

  it("rejects a current-ID path collision and an indirect anchor claim", () => {
    // Distinct operation ids and remote ids: with the shared defaults the
    // predicate returned false at the duplicate-operationId gate before the
    // path map or anchors were ever consulted.
    const first = record("download", {
      operationId: "op-first",
      path: "X.md",
      expectedRemote: remote("id-first"),
    });
    const second = record("download", {
      operationId: "op-second",
      path: "Y.md",
      expectedRemote: remote("id-second"),
    });
    const secondId = (second.intent.expectedRemote as Extract<
      MutationRemoteExpectation,
      { exists: true }
    >).driveId;
    // Control: without the collision the pair is independent, so the false
    // below can only come from the path map / anchor claim.
    expect(areIndependentConservativeResetRecords([first, second])).toBe(true);
    expect(areIndependentConservativeResetRecords(
      [first, second],
      new Map([[secondId, "X.md"]]),
    )).toBe(false);

    const anchor: SyncAnchorV2 = {
      anchorId: "file:indirect",
      remoteId: secondId,
      lastPath: "X.md",
      contentHash: "a".repeat(64),
      size: 10,
      confirmedAt: 1,
      confirmedBy: "equal-read",
    };
    expect(areIndependentConservativeResetRecords(
      [first, second],
      new Map(),
      [anchor],
    )).toBe(false);
  });

  it("checks the known 23-record recovery scale without a ledger-size gate", () => {
    const records = Array.from({ length: 23 }, (_, index) => record("download", {
      operationId: `op-batch-${index}`,
      path: `Batch/${index}.md`,
      expectedRemote: remote(`id-batch-${index}`),
    }));
    const anchors = Array.from({ length: 5_000 }, (_, index): SyncAnchorV2 => ({
      anchorId: `file:unrelated-${index}`,
      remoteId: `unrelated-${index}`,
      lastPath: `Archive/${index}.md`,
      contentHash: "e".repeat(64),
      size: 10,
      confirmedAt: 1,
      confirmedBy: "equal-read",
    }));

    expect(areIndependentConservativeResetRecords(
      records,
      new Map(),
      anchors,
    )).toBe(true);
  });
});
