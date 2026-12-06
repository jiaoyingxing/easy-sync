import { describe, expect, it } from "vitest";
import { generateFileDecisionPlanV2 } from "../src/sync/file-decision-planner-v2";
import { buildCanonicalPlanCandidateV2 } from "../src/sync/canonical-plan-v2";
import { planIdentityRenamesV2 } from "../src/sync/identity-rename-v2";
import type {
  BaseFileEntry,
  LocalFileEntry,
  RemoteFileEntry,
} from "../src/sync/types";
import type { SyncStateEnvelopeV2 } from "../src/sync/state-envelope-v2";

/**
 * 「仅云端」文件是**故意**不在本机的：本机没有字节，云端仍有内容。
 * 规划层若按普通三方规则处理，会把这种缺席读成本地删除，进而删掉云端
 * 唯一还看得见的副本。这组用例锁定「cloudOnly 路径整层零动作」。
 */

const HASH = "11".repeat(32);

function local(
  path: string,
  hash = HASH,
  size = 11,
): LocalFileEntry {
  return { path, hash, size, mtime: 10, binary: false };
}

function remote(
  path: string,
  overrides: Partial<RemoteFileEntry> = {},
): RemoteFileEntry {
  return {
    path,
    driveId: `remote-${path}`,
    parentId: "files-root",
    size: 11,
    mtime: 20,
    eTag: "etag-base",
    cTag: "ctag-base",
    ...overrides,
  };
}

function base(
  path: string,
  overrides: Partial<BaseFileEntry> = {},
): BaseFileEntry {
  return {
    path,
    hash: HASH,
    size: 11,
    eTag: "etag-base",
    ...overrides,
  };
}

describe("cloud-only paths stay out of the file decision plan", () => {
  it("never plans a remote deletion for an unchanged cloud-only file", () => {
    const path = "attachments/report.pdf";
    const plan = generateFileDecisionPlanV2({
      localEntries: [],
      remoteEntries: [remote(path)],
      baseEntries: [base(path)],
      skippedLarge: [],
      configDir: ".obsidian",
      cloudOnlyPaths: [path],
    });

    expect(plan.items).toEqual([]);
  });

  it("never plans a conflict when the cloud-only file changed remotely", () => {
    const path = "attachments/report.pdf";
    const plan = generateFileDecisionPlanV2({
      localEntries: [],
      remoteEntries: [remote(path, { eTag: "etag-changed" })],
      baseEntries: [base(path)],
      skippedLarge: [],
      configDir: ".obsidian",
      cloudOnlyPaths: [path],
    });

    expect(plan.items).toEqual([]);
  });

  it("never surfaces a cloud-only file as a large-file skip row", () => {
    const path = "attachments/huge.mov";
    const plan = generateFileDecisionPlanV2({
      localEntries: [],
      remoteEntries: [remote(path)],
      baseEntries: [base(path)],
      skippedLarge: [path],
      configDir: ".obsidian",
      cloudOnlyPaths: [path],
    });

    expect(plan.items).toEqual([]);
  });

  it("never treats a cloud-only file as a rename source for a local copy", () => {
    const plan = generateFileDecisionPlanV2({
      localEntries: [local("attachments/copy.pdf")],
      remoteEntries: [remote("attachments/report.pdf")],
      baseEntries: [base("attachments/report.pdf")],
      skippedLarge: [],
      configDir: ".obsidian",
      cloudOnlyPaths: ["attachments/report.pdf"],
    });

    // The copy is an ordinary new local file; the cloud-only identity must not
    // be relabelled as a remote rename from the copy.
    expect(plan.items.map((item) => item.type)).toEqual(["upload"]);
    expect(plan.items[0]?.path).toBe("attachments/copy.pdf");
  });
});

describe("cloud-only paths produce zero actions through the canonical planner", () => {
  it("plans nothing for a released file when the whole canonical chain runs", () => {
    const path = "report.pdf";
    const envelope = cloudOnlyEnvelope({
      file: {
        id: "file",
        parentId: "root",
        name: "report.pdf",
        kind: "file",
        eTag: "e1",
        size: 11,
        contentHash: HASH,
      },
    });
    envelope.anchors.byAnchorId.anchor.lastPath = path;

    const candidate = buildCanonicalPlanCandidateV2({
      envelope,
      localFiles: [],
      localFolders: [],
      localFolderScanComplete: true,
      skippedLarge: [],
      cloudOnlyPaths: [path],
      cloudOnlyRemoteIds: ["file"],
      configDir: ".obsidian",
      automaticDeleteLocalFiles: true,
    });

    expect(candidate.items).toEqual([]);
    expect(candidate.identityReplacements).toEqual([]);
    expect(candidate.identityMoveVerifications).toEqual([]);
  });

  it("still plans the remote deletion once the record is gone (negative control)", () => {
    // Proves the assertion above is sensitive: the same facts without the
    // cloud-only record really do plan a remote delete. If this ever stops
    // failing to appear, the "zero actions" test above proves nothing.
    const path = "report.pdf";
    const envelope = cloudOnlyEnvelope({
      file: {
        id: "file",
        parentId: "root",
        name: "report.pdf",
        kind: "file",
        eTag: "e1",
        size: 11,
        contentHash: HASH,
      },
    });
    envelope.anchors.byAnchorId.anchor.lastPath = path;

    const candidate = buildCanonicalPlanCandidateV2({
      envelope,
      localFiles: [],
      localFolders: [],
      localFolderScanComplete: true,
      skippedLarge: [],
      configDir: ".obsidian",
      automaticDeleteLocalFiles: true,
    });

    expect(candidate.items.map((item) => item.type)).toContain(
      "deleteRemote",
    );
  });
});

function cloudOnlyEnvelope(filesById: SyncStateEnvelopeV2["remoteIndex"]["itemsById"]): SyncStateEnvelopeV2 {
  return {
    meta: { schemaVersion: 2, lifecycleEpoch: 1, commitSeq: 1, committedAt: 1 },
    scope: {
      accountId: "account",
      driveId: "drive",
      vaultFolderId: "vault",
      filesRootId: "root",
    },
    remoteIndex: {
      schemaVersion: 2,
      filesRootId: "root",
      cursorRevision: 1,
      deltaLink: null,
      complete: true,
      itemsById: filesById,
    },
    // An absent `folderAnchors` makes the whole candidate `rejected`
    // (`folder-anchors-uninitialized`), which produces no items for any
    // reason — that would make every "zero actions" assertion below pass
    // even if the cloud-only suppression were broken. Initialize it.
    folderAnchors: { schemaVersion: 2, byAnchorId: {} },
    anchors: {
      schemaVersion: 2,
      byAnchorId: {
        anchor: {
          anchorId: "anchor",
          remoteId: "file",
          lastPath: "attachments/report.pdf",
          contentHash: HASH,
          size: 11,
          remoteETag: "e1",
          confirmedAt: 1,
          confirmedBy: "equal-read",
        },
      },
    },
  };
}

describe("cloud-only anchors stay out of identity rename planning", () => {
  it("never rebinds a cloud-only anchor to a replacement remote identity", () => {
    const envelope = cloudOnlyEnvelope({
      replacement: {
        id: "replacement",
        parentId: "root",
        name: "attachments",
        kind: "file",
        eTag: "e2",
        size: 11,
        contentHash: HASH,
      },
    });

    const actions = planIdentityRenamesV2(envelope, [], {
      cloudOnlyRemoteIds: ["file"],
      cloudOnlyPaths: ["attachments/report.pdf"],
    });

    expect(actions).toEqual([]);
  });

  it("never claims a local copy for a moved cloud-only identity", () => {
    const envelope = cloudOnlyEnvelope({
      file: {
        id: "file",
        parentId: "root",
        name: "report-renamed.pdf",
        kind: "file",
        eTag: "e1",
        size: 11,
        contentHash: HASH,
      },
    });

    const actions = planIdentityRenamesV2(
      envelope,
      [local("attachments/copy.pdf")],
      {
        cloudOnlyRemoteIds: ["file"],
        cloudOnlyPaths: ["attachments/report.pdf"],
      },
    );

    expect(actions).toEqual([]);
  });
});

describe("a released file whose cloud copy is gone stays fully inert", () => {
  // The record says "released", the cloud says "nothing here", the base still
  // remembers the file. Every ordinary classifier rule would read that shape as
  // something — a local deletion, an upload, a conflict. The release record
  // must win and plan nothing: the row stays, and the cloud is never touched.
  const path = "attachments/report.pdf";

  it("plans neither a download nor a deletion", () => {
    const plan = generateFileDecisionPlanV2({
      localEntries: [],
      remoteEntries: [],
      baseEntries: [base(path)],
      skippedLarge: [],
      configDir: ".obsidian",
      cloudOnlyPaths: [path],
    });
    expect(plan.items).toEqual([]);
  });
});
