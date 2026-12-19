import { describe, expect, it } from "vitest";
import { convergeDeadFileAnchorCollisionsV2 } from "../src/sync/dead-file-anchor-collision";
import { reduceFileStateEnvelopeV2 } from "../src/sync/file-state-reducer-v2";
import type {
  SyncAnchorV2,
  SyncStateEnvelopeV2,
} from "../src/sync/state-envelope-v2";
import type { MutationLedgerEntryV1 } from "../src/sync/types";

const scope = {
  accountId: "account",
  driveId: "drive",
  vaultFolderId: "vault",
  filesRootId: "root",
};
const hashA = "a".repeat(64);
const hashB = "b".repeat(64);
const path = "note/2026-12-16.md";
const previousPath = "note/old-place.md";
const operationId = "1797489281523-9-download";

function anchor(
  anchorId: string,
  remoteId: string | undefined,
  lastPath: string,
  hash: string,
): SyncAnchorV2 {
  return {
    anchorId,
    ...(remoteId ? { remoteId } : {}),
    lastPath,
    contentHash: hash,
    size: hash === hashA ? 10 : 258,
    remoteETag: hash === hashA ? "etag-old" : "etag-new",
    confirmedAt: 1,
    confirmedBy: "equal-read",
  };
}

function envelope(input: {
  anchors?: SyncAnchorV2[];
  complete?: boolean;
  extraFiles?: Array<{ id: string; name: string }>;
} = {}): SyncStateEnvelopeV2 {
  const anchors = input.anchors ?? [
    anchor("file:file-old", "file-old", path, hashA),
    anchor("file:file-new", "file-new", previousPath, hashB),
  ];
  return {
    meta: {
      schemaVersion: 2,
      lifecycleEpoch: 1,
      commitSeq: 5,
      committedAt: 1,
    },
    scope,
    remoteIndex: {
      schemaVersion: 2,
      filesRootId: scope.filesRootId,
      cursorRevision: 1,
      deltaLink: "delta-1",
      complete: input.complete ?? true,
      itemsById: {
        "folder-note": {
          id: "folder-note",
          parentId: scope.filesRootId,
          name: "note",
          kind: "folder",
        },
        "file-new": {
          id: "file-new",
          parentId: "folder-note",
          name: "2026-12-16.md",
          kind: "file",
          size: 258,
          eTag: "etag-new",
          cTag: "ctag-new",
          contentHash: hashB,
        },
        ...Object.fromEntries((input.extraFiles ?? []).map((file) => [
          file.id,
          {
            id: file.id,
            parentId: "folder-note",
            name: file.name,
            kind: "file" as const,
            size: 258,
            eTag: "etag-new",
            cTag: "ctag-new",
            contentHash: hashB,
          },
        ])),
      },
    },
    anchors: {
      schemaVersion: 2,
      byAnchorId: Object.fromEntries(anchors.map((entry) => [
        entry.anchorId,
        entry,
      ])),
    },
    folderAnchors: { schemaVersion: 2, byAnchorId: {} },
  };
}

function downloadRecord(): MutationLedgerEntryV1 {
  return {
    intent: {
      version: 1,
      operationId,
      planRevision: 1,
      scope,
      action: "download",
      path,
      expectedLocal: { exists: true, hash: hashB, size: 258 },
      expectedRemote: {
        exists: true,
        driveId: "file-new",
        eTag: "etag-new",
        size: 258,
        sha256Hash: hashB,
      },
      createdAt: 1,
    },
    receipt: {
      version: 1,
      operationId,
      completedAt: 2,
      checkpoint: {
        baseUpserts: [{ path, hash: hashB, size: 258, eTag: "etag-new" }],
        baseRemovals: [],
        remoteUpserts: [],
        remoteDeletes: [],
        pendingConflictRemovals: [],
        pendingDeleteRemovals: [],
      },
    },
  };
}

describe("dead competing file anchor convergence", () => {
  it("retires the dead anchor so the verified download receipt can commit", () => {
    const before = envelope();
    // The old path anchor is the only thing that makes the reducer refuse the
    // receipt: the new remote identity is already anchored at another path.
    expect(() => reduceFileStateEnvelopeV2(before, downloadRecord()))
      .toThrow("V2 base upsert would replace another anchor");

    const result = convergeDeadFileAnchorCollisionsV2({
      envelope: before,
      committedAt: 20,
    });

    expect(result.status).toBe("converged");
    if (result.status !== "converged") throw new Error("expected convergence");
    expect(result.retired).toBe(1);
    expect(result.envelope.anchors.byAnchorId["file:file-old"]).toBeUndefined();
    expect(result.envelope.anchors.byAnchorId["file:file-new"]).toMatchObject({
      lastPath: previousPath,
      remoteId: "file-new",
    });
    expect(result.envelope.meta).toMatchObject({
      commitSeq: 6,
      committedAt: 20,
    });

    const after = reduceFileStateEnvelopeV2(result.envelope, downloadRecord());
    const anchors = Object.values(after.anchors.byAnchorId);
    expect(anchors).toHaveLength(1);
    expect(anchors[0]).toMatchObject({
      anchorId: "file:file-new",
      remoteId: "file-new",
      lastPath: path,
      contentHash: hashB,
      size: 258,
      remoteETag: "etag-new",
      confirmedBy: "download-cas",
    });
    expect(convergeDeadFileAnchorCollisionsV2({
      envelope: result.envelope,
      committedAt: 21,
    })).toMatchObject({ status: "unchanged" });
  });

  it("leaves a live competing identity alone and keeps the reducer refusal", () => {
    const state = envelope({
      // The old identity is still somewhere in the cloud index, so the anchor
      // that occupies its old path is not provably dead and stays untouched.
      extraFiles: [{ id: "file-old", name: "still-alive.md" }],
    });

    const result = convergeDeadFileAnchorCollisionsV2({
      envelope: state,
      committedAt: 20,
    });

    expect(result).toMatchObject({ status: "unchanged" });
    expect(result.envelope).toBe(state);
    expect(() => reduceFileStateEnvelopeV2(state, downloadRecord()))
      .toThrow("V2 base upsert would replace another anchor");
  });

  it("does not retire a path-only anchor on behalf of this rule", () => {
    const pathOnly = {
      ...anchor("file-path:" + path, undefined, path, hashA),
    };
    const state = envelope({
      anchors: [
        pathOnly,
        anchor("file:file-new", "file-new", previousPath, hashB),
      ],
    });

    const result = convergeDeadFileAnchorCollisionsV2({
      envelope: state,
      committedAt: 20,
    });

    expect(result).toMatchObject({ status: "unchanged" });
    expect(result.envelope.anchors.byAnchorId["file-path:" + path]).toBeDefined();
  });

  it("honours the planner's path filter and leaves skipped paths untouched", () => {
    const state = envelope();
    const result = convergeDeadFileAnchorCollisionsV2({
      envelope: state,
      includeFilePath: () => false,
      committedAt: 20,
    });
    expect(result).toMatchObject({ status: "unchanged" });
  });
});
