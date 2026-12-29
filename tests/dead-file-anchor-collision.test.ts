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

describe("dead move target file anchor convergence", () => {
  const sourcePath = "A/doc.md";
  const targetPath = "B/doc.md";
  const sourceHint = {
    version: 1 as const,
    scope,
    remoteId: "file-a",
    fromPath: sourcePath,
    toPath: targetPath,
    observedAt: 10,
  };
  const movedLocal = {
    path: targetPath,
    hash: hashA,
    size: 10,
    mtime: 10,
    binary: false,
  };

  function moveTargetEnvelope(options: {
    complete?: boolean;
    liveTarget?: boolean;
    targetIdentityAliveElsewhere?: boolean;
  } = {}): SyncStateEnvelopeV2 {
    const items: SyncStateEnvelopeV2["remoteIndex"]["itemsById"] = {
      "folder-a": {
        id: "folder-a",
        parentId: scope.filesRootId,
        name: "A",
        kind: "folder",
      },
      "folder-b": {
        id: "folder-b",
        parentId: scope.filesRootId,
        name: "B",
        kind: "folder",
      },
      "file-a": {
        id: "file-a",
        parentId: "folder-a",
        name: "doc.md",
        kind: "file",
        size: 10,
        eTag: "etag-a",
        cTag: "ctag-a",
        contentHash: hashA,
      },
    };
    if (options.liveTarget) {
      items["file-b"] = {
        id: "file-b",
        parentId: "folder-b",
        name: "doc.md",
        kind: "file",
        size: 258,
        eTag: "etag-b",
        cTag: "ctag-b",
        contentHash: hashB,
      };
    }
    if (options.targetIdentityAliveElsewhere) {
      items["file-b"] = {
        id: "file-b",
        parentId: "folder-b",
        name: "old-doc.md",
        kind: "file",
        size: 258,
        eTag: "etag-b",
        cTag: "ctag-b",
        contentHash: hashB,
      };
    }
    return {
      meta: { schemaVersion: 2, lifecycleEpoch: 1, commitSeq: 5, committedAt: 1 },
      scope,
      remoteIndex: {
        schemaVersion: 2,
        filesRootId: scope.filesRootId,
        cursorRevision: 1,
        deltaLink: "delta-1",
        complete: options.complete ?? true,
        itemsById: items,
      },
      anchors: {
        schemaVersion: 2,
        byAnchorId: {
          "file:file-a": {
            anchorId: "file:file-a",
            remoteId: "file-a",
            lastPath: sourcePath,
            contentHash: hashA,
            size: 10,
            remoteETag: "etag-a",
            confirmedAt: 1,
            confirmedBy: "equal-read",
          },
          "file:file-b": {
            anchorId: "file:file-b",
            remoteId: "file-b",
            lastPath: targetPath,
            contentHash: hashB,
            size: 258,
            remoteETag: "etag-b",
            confirmedAt: 1,
            confirmedBy: "equal-read",
          },
        },
      },
      folderAnchors: { schemaVersion: 2, byAnchorId: {} },
    };
  }

  function converge(
    envelope: SyncStateEnvelopeV2,
    options: {
      hints?: Array<typeof sourceHint>;
      localFiles?: Array<typeof movedLocal>;
      includeFilePath?: (path: string) => boolean;
    } = {},
  ) {
    return convergeDeadFileAnchorCollisionsV2({
      envelope,
      committedAt: 20,
      localFiles: options.localFiles ?? [movedLocal],
      localFileMoveHints: options.hints ?? [sourceHint],
      ...(options.includeFilePath
        ? { includeFilePath: options.includeFilePath }
        : {}),
    });
  }

  it("retires only the dead target anchor claimed by a bound host move hint", () => {
    const before = moveTargetEnvelope();
    const result = converge(before);

    expect(result.status).toBe("converged");
    if (result.status !== "converged") throw new Error("expected convergence");
    expect(result.retired).toBe(1);
    expect(result.envelope.anchors.byAnchorId["file:file-b"]).toBeUndefined();
    expect(result.envelope.anchors.byAnchorId["file:file-a"]).toMatchObject({
      remoteId: "file-a",
      lastPath: sourcePath,
    });
    expect(result.envelope.meta).toMatchObject({
      commitSeq: 6,
      committedAt: 20,
    });
    expect(converge(result.envelope)).toMatchObject({ status: "unchanged" });
  });

  it("leaves a live target identity alone and keeps its anchor", () => {
    const state = moveTargetEnvelope({ liveTarget: true });
    const result = converge(state);
    expect(result).toMatchObject({ status: "unchanged" });
    expect(result.envelope.anchors.byAnchorId["file:file-b"]).toBeDefined();
  });

  it("does not retire a target anchor whose remote identity is still alive elsewhere", () => {
    const state = moveTargetEnvelope({ targetIdentityAliveElsewhere: true });
    const result = converge(state);
    expect(result).toMatchObject({ status: "unchanged" });
    expect(result.envelope.anchors.byAnchorId["file:file-b"]).toBeDefined();
  });

  it("requires the bound hint, both local endpoints, and an included path", () => {
    expect(converge(moveTargetEnvelope(), { hints: [] })).toMatchObject({ status: "unchanged" });
    expect(converge(moveTargetEnvelope(), { localFiles: [] })).toMatchObject({ status: "unchanged" });
    expect(converge(moveTargetEnvelope(), {
      localFiles: [
        movedLocal,
        { ...movedLocal, path: sourcePath },
      ],
    })).toMatchObject({ status: "unchanged" });
    expect(converge(moveTargetEnvelope(), {
      includeFilePath: () => false,
    })).toMatchObject({ status: "unchanged" });
  });

  it("leaves a duplicate or unbound hint alone", () => {
    expect(converge(moveTargetEnvelope(), {
      hints: [sourceHint, { ...sourceHint, observedAt: 11 }],
    })).toMatchObject({ status: "unchanged" });
    expect(converge(moveTargetEnvelope(), {
      hints: [{ ...sourceHint, fromPath: "A/other.md" }],
    })).toMatchObject({ status: "unchanged" });
    expect(converge(moveTargetEnvelope(), {
      hints: [{ ...sourceHint, remoteId: "file-b" }],
    })).toMatchObject({ status: "unchanged" });
  });
});
