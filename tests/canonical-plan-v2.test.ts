import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { Vault } from "obsidian";
import type { DriveItem } from "../src/onedrive/types";
import {
  buildCanonicalPlanCandidateV2,
  canonicalPlanDigestV2,
  describeCanonicalPlanItemFactsDriftV2,
  finalizeCanonicalPlanCandidateV2,
  isAtOrBelowPath,
  isProtectedFolderDeletePath,
  orderCanonicalPlanItemsV2,
  sealCanonicalPlanV2,
} from "../src/sync/canonical-plan-v2";

describe("cross-device path identity", () => {
  it("treats OneDrive case aliases as the same protected subtree", () => {
    expect(isAtOrBelowPath(".OBSIDIAN/Plugins/Example", ".obsidian/plugins"))
      .toBe(true);
    expect(isProtectedFolderDeletePath(".OBSIDIAN/Plugins", ".obsidian"))
      .toBe(true);
    expect(isAtOrBelowPath(".obsidian-other", ".obsidian"))
      .toBe(false);
  });

  it("protects only the config root and the community-plugin subtree from folder deletion", () => {
    expect(isProtectedFolderDeletePath(".obsidian", ".obsidian")).toBe(true);
    expect(isProtectedFolderDeletePath(".OBSIDIAN", ".obsidian")).toBe(true);
    expect(isProtectedFolderDeletePath(".obsidian/plugins", ".obsidian"))
      .toBe(true);
    expect(isProtectedFolderDeletePath(".obsidian/plugins/dataview", ".obsidian"))
      .toBe(true);
    // Theme and snippet directories are user content: they follow the
    // ordinary folder delete chain instead of the protected-config deferral.
    expect(isProtectedFolderDeletePath(".obsidian/themes", ".obsidian"))
      .toBe(false);
    expect(isProtectedFolderDeletePath(".obsidian/themes/Primary", ".obsidian"))
      .toBe(false);
    expect(isProtectedFolderDeletePath(".obsidian/snippets", ".obsidian"))
      .toBe(false);
    expect(isProtectedFolderDeletePath(".obsidian-other", ".obsidian"))
      .toBe(false);
  });
});
import {
  attachBaseAncestorHashesV2,
  upsertBaseStateEnvelopeV2,
} from "../src/sync/file-state-controller-v2";
import { buildRemoteIndexV2 } from "../src/sync/remote-index-v2";
import { toRemoteScanFactsV1 } from "../src/sync/remote-facts-adapter";
import {
  localDeleteDecisionPathHash,
  localFolderDeleteDecisionPathHash,
  localFolderDeleteDecisionRecordToken,
  serializeLocalDeleteDecisionHashes,
  type LocalDeleteDecisionV1,
} from "../src/sync/local-delete-decision";
import {
  isEasySyncInternalPath,
  isHostIndexInvisibleUserPath,
  LocalScanner,
} from "../src/sync/local-scanner";
import type {
  FolderAnchorV2,
  SyncAnchorV2,
  SyncStateEnvelopeV2,
} from "../src/sync/state-envelope-v2";
import {
  planDigest,
  SyncActionType,
  type LocalFileEntry,
  type LocalFolderEntry,
  type SyncPlanItem,
} from "../src/sync/types";

const scope = {
  accountId: "account",
  driveId: "drive",
  vaultFolderId: "vault",
  filesRootId: "root",
};
const hashA = "a".repeat(64);
const hashB = "b".repeat(64);

interface FolderSpec {
  id: string;
  name: string;
  parentId?: string;
}

interface FileSpec {
  id: string;
  name: string;
  parentId?: string;
  hash?: string | null;
  cTag?: string | null;
  size?: number;
}

function envelope(input: {
  folders?: FolderSpec[];
  files?: FileSpec[];
  folderAnchors?: FolderAnchorV2[] | null;
  fileAnchors?: SyncAnchorV2[];
  commitSeq?: number;
}): SyncStateEnvelopeV2 {
  const items: DriveItem[] = [
    ...(input.folders ?? []).map((folder): DriveItem => ({
      id: folder.id,
      name: folder.name,
      folder: {},
      parentReference: {
        id: folder.parentId ?? scope.filesRootId,
      },
      eTag: `etag-${folder.id}`,
    })),
    ...(input.files ?? []).map((file): DriveItem => ({
      id: file.id,
      name: file.name,
      file: {
        hashes: file.hash === null
          ? {}
          : { sha256Hash: file.hash ?? hashA },
      },
      parentReference: {
        id: file.parentId ?? scope.filesRootId,
      },
      size: file.size ?? 10,
      eTag: `etag-${file.id}`,
      cTag: file.cTag === null
        ? undefined
        : file.cTag ?? `ctag-${file.id}`,
    })),
  ];
  const result: SyncStateEnvelopeV2 = {
    meta: {
      schemaVersion: 2,
      lifecycleEpoch: 1,
      commitSeq: input.commitSeq ?? 7,
      committedAt: 1,
    },
    scope,
    remoteIndex: buildRemoteIndexV2(
      toRemoteScanFactsV1(items),
      scope.filesRootId,
      null,
      2,
    ).index,
    anchors: {
      schemaVersion: 2,
      byAnchorId: Object.fromEntries(
        (input.fileAnchors ?? []).map((anchor) => [
          anchor.anchorId,
          anchor,
        ]),
      ),
    },
  };
  if (input.folderAnchors !== null) {
    result.folderAnchors = {
      schemaVersion: 2,
      byAnchorId: Object.fromEntries(
        (input.folderAnchors ?? []).map((anchor) => [
          anchor.anchorId,
          anchor,
        ]),
      ),
    };
  }
  return result;
}

function folderAnchor(
  remoteId: string,
  lastPath: string,
  parentRemoteId = scope.filesRootId,
): FolderAnchorV2 {
  return {
    anchorId: `folder:${remoteId}`,
    remoteId,
    lastPath,
    parentRemoteId,
    remoteETag: `etag-${remoteId}`,
    confirmedGeneration: 1,
    confirmedAt: 1,
  };
}

function fileAnchor(
  remoteId: string,
  lastPath: string,
  hash = hashA,
  size = 10,
  remoteCTag?: string,
): SyncAnchorV2 {
  return {
    anchorId: `file:${remoteId}`,
    remoteId,
    lastPath,
    contentHash: hash,
    size,
    remoteETag: `etag-${remoteId}`,
    ...(remoteCTag ? { remoteCTag } : {}),
    confirmedAt: 1,
    confirmedBy: "equal-read",
  };
}

function localFile(
  path: string,
  hash = hashA,
  size = 10,
): LocalFileEntry {
  return { path, hash, size, mtime: 1, binary: false };
}

function localFolders(...paths: string[]): LocalFolderEntry[] {
  return paths.map((path) => ({ path }));
}

function build(input: {
  state: SyncStateEnvelopeV2;
  localFiles: LocalFileEntry[];
  localFolders?: LocalFolderEntry[];
  localMoveHints?: Parameters<
    typeof buildCanonicalPlanCandidateV2
  >[0]["localMoveHints"];
  localFileMoveHints?: Parameters<
    typeof buildCanonicalPlanCandidateV2
  >[0]["localFileMoveHints"];
  cloudOnlyPaths?: readonly string[];
  cloudOnlyRemoteIds?: readonly string[];
  includeFilePath?: (path: string) => boolean;
  includeFolderPath?: (path: string) => boolean;
  preserveFolderPath?: (path: string) => boolean;
  localFileNameLimitBytes?: number;
}) {
  return buildCanonicalPlanCandidateV2({
    envelope: input.state,
    localFiles: input.localFiles,
    localFolders: input.localFolders ?? [],
    localFolderScanComplete: true,
    skippedLarge: [],
    localMoveHints: input.localMoveHints,
    localFileMoveHints: input.localFileMoveHints,
    cloudOnlyPaths: input.cloudOnlyPaths,
    cloudOnlyRemoteIds: input.cloudOnlyRemoteIds,
    includeFilePath: input.includeFilePath,
    includeFolderPath: input.includeFolderPath,
    preserveFolderPath: input.preserveFolderPath,
    configDir: ".obsidian",
    automaticDeleteLocalFiles: false,
    localFileNameLimitBytes: input.localFileNameLimitBytes,
  });
}

describe("local file name limit preflight in the canonical plan", () => {
  const longFile = "“侯王若能守之”,作为一方之主，就要好好地遵守自然 规律。至于如何遵守自然规律，读《道德经》读到现在，就是两 个字，叫作守虚。第一，要谦虚；第二，要没有自己的意见；第 三，不坚持任何事情，一切看着办。.md";
  const longFolder = "目".repeat(86); // 258 UTF-8 bytes

  it("keeps the untouched Download on desktop/without a limit and skips it on mobile", () => {
    const state = envelope({ files: [{ id: "long-file", name: longFile, size: 365 }] });
    const desktop = build({ state, localFiles: [] });
    expect(desktop.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.Download,
        path: longFile,
      }),
    ]);
    const limited = build({ state, localFiles: [], localFileNameLimitBytes: 255 });
    expect(limited.items).toEqual([{
      type: SyncActionType.SkipOneDriveInvalidName,
      path: longFile,
      reason: "reason.localFileNameTooLong",
      remote: expect.objectContaining({ path: longFile, size: 365 }),
    }]);
  });

  it("skips a long remote folder creation and its descendant downloads together", () => {
    const state = envelope({
      folders: [{ id: "long-folder", name: longFolder }],
      files: [{ id: "inside", name: "inside.md", parentId: "long-folder" }],
    });
    const unrestricted = build({ state, localFiles: [] });
    expect(unrestricted.items.map((item) => item.type).sort()).toEqual([
      SyncActionType.CreateLocalFolder,
      SyncActionType.Download,
    ]);
    const limited = build({ state, localFiles: [], localFileNameLimitBytes: 255 });
    expect(limited.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.SkipOneDriveInvalidName,
        path: longFolder,
        reason: "reason.localFileNameTooLong",
      }),
      expect.objectContaining({
        type: SyncActionType.SkipOneDriveInvalidName,
        path: `${longFolder}/inside.md`,
        reason: "reason.localFileNameTooLong",
      }),
    ]);
    // No local folder is authorised by the plan itself.
    expect(limited.items.some((item) => item.type === SyncActionType.CreateLocalFolder))
      .toBe(false);
  });

  it("skips a remote file rename onto a long target path on mobile", () => {
    const state = envelope({
      files: [{ id: "file-a", name: longFile }],
      fileAnchors: [fileAnchor("file-a", "report.md")],
    });

    const desktop = build({
      state,
      localFiles: [localFile("report.md")],
    });
    expect(desktop.status).toBe("planned");
    expect(desktop.items).toEqual([expect.objectContaining({
      type: SyncActionType.MoveLocalFile,
      path: longFile,
      renameFrom: "report.md",
    })]);

    const limited = build({
      state,
      localFiles: [localFile("report.md")],
      localFileNameLimitBytes: 255,
    });
    expect(limited.status).toBe("planned");
    // The local rename target is unmaterialisable; the plan emits the existing
    // visible skip row instead of a rename that fails on every round.
    expect(limited.items).toEqual([{
      type: SyncActionType.SkipOneDriveInvalidName,
      path: longFile,
      reason: "reason.localFileNameTooLong",
      remote: expect.objectContaining({ path: longFile }),
    }]);
  });

  it("skips a remote folder rename onto a long target path without processing its descendants", () => {
    const state = envelope({
      folders: [{ id: "folder-a", name: longFolder }],
      files: [{ id: "note-a", name: "note.md", parentId: "folder-a" }],
      folderAnchors: [folderAnchor("folder-a", "Notes")],
      fileAnchors: [fileAnchor("note-a", "Notes/note.md")],
    });
    const local = {
      localFiles: [localFile("Notes/note.md")],
      localFolders: localFolders("Notes"),
    };

    const desktop = build({ state, ...local });
    expect(desktop.status).toBe("planned");
    // Desktop keeps the single carried folder move; its descendant has no
    // action of its own.
    expect(desktop.items).toEqual([expect.objectContaining({
      type: SyncActionType.MoveLocalFolder,
      path: longFolder,
      renameFrom: "Notes",
    })]);

    const limited = build({
      state,
      ...local,
      localFileNameLimitBytes: 255,
    });
    expect(limited.status).toBe("planned");
    // The skipped folder move still carries its subtree: no descendant is
    // individually downloaded, moved, uploaded or listed as a second row.
    expect(limited.items).toEqual([{
      type: SyncActionType.SkipOneDriveInvalidName,
      path: longFolder,
      reason: "reason.localFileNameTooLong",
    }]);
    const descendantActions = limited.items.filter((item) =>
      item.path.startsWith(`${longFolder}/`) || item.path.startsWith("Notes/")
    );
    expect(descendantActions).toEqual([]);
  });
});

/** The production planner combines the scanner scope with the scan-coverage
 *  fact: dot paths outside the config dir are invisible to the host index, so
 *  their absence is unknown rather than a local deletion. Binding the test to
 *  a real LocalScanner keeps both halves from drifting apart. */
function scannerScopePredicates(includePaths?: string[]) {
  const vault = {
    configDir: ".obsidian",
    adapter: {},
    getFiles: vi.fn(() => []),
  } as unknown as Vault;
  const scanner = new LocalScanner(
    vault,
    includePaths ? { includePaths } : undefined,
  );
  const includeFolderPath = (path: string): boolean =>
    scanner.shouldSyncFolderPath(path)
    && !isHostIndexInvisibleUserPath(path, ".obsidian");
  return {
    includeFilePath: (path: string) =>
      scanner.shouldSyncPath(path)
      && !isHostIndexInvisibleUserPath(path, ".obsidian"),
    includeFolderPath,
    preserveFolderPath: (path: string) => !includeFolderPath(path),
  };
}

describe("dot-prefixed paths stay outside the canonical plan", () => {
  it("does not download a cloud-only dot folder", () => {
    const state = envelope({
      folders: [{ id: "png", name: ".PNG" }],
      folderAnchors: [],
    });

    const candidate = build({
      state,
      localFiles: [],
      ...scannerScopePredicates(),
    });

    expect(candidate.items.filter((item) => item.path === ".PNG")).toEqual([]);
    expect(candidate.items).toEqual([]);
  });

  it("does not retire an anchored dot folder the local scan cannot see", () => {
    const state = envelope({
      folders: [{ id: "modules", name: ".node_modules" }],
      folderAnchors: [folderAnchor("modules", ".node_modules")],
    });

    const candidate = build({
      state,
      localFiles: [],
      ...scannerScopePredicates(),
    });

    expect(candidate.items).toEqual([]);
  });

  it("does not download a cloud-only dot file", () => {
    const state = envelope({
      files: [{ id: "hidden", name: ".hidden.md" }],
      folderAnchors: [],
    });

    const candidate = build({
      state,
      localFiles: [],
      ...scannerScopePredicates(),
    });

    expect(candidate.items).toEqual([]);
  });

  it("keeps a cloud-only whitelisted config folder in the plan", () => {
    const state = envelope({
      folders: [
        { id: "config", name: ".obsidian" },
        { id: "themes", name: "themes", parentId: "config" },
        { id: "primary", name: "Primary", parentId: "themes" },
      ],
      folderAnchors: [],
    });

    const candidate = build({
      state,
      localFiles: [],
      ...scannerScopePredicates([".obsidian/themes/"]),
    });

    // The config-directory subtree is the documented exception range: its
    // whitelisted folders must still reach the ordinary create-local plan.
    expect(candidate.items).toContainEqual(expect.objectContaining({
      type: SyncActionType.CreateLocalFolder,
      path: ".obsidian/themes/Primary",
    }));
  });
});

describe("canonical V2 plan candidate", () => {
  it("reconciles a same-path remote identity replacement through the content matrix", async () => {
    const cases = [
      {
        name: "both unchanged",
        local: localFile("note.md"),
        remoteHash: hashA,
        expectedType: null,
      },
      {
        name: "local changed",
        local: localFile("note.md", hashB),
        remoteHash: hashA,
        expectedType: SyncActionType.Upload,
      },
      {
        name: "remote changed",
        local: localFile("note.md", hashA),
        remoteHash: hashB,
        expectedType: SyncActionType.Download,
      },
      {
        name: "both changed differently",
        local: localFile("note.md", "c".repeat(64)),
        remoteHash: hashB,
        expectedType: SyncActionType.Conflict,
      },
      {
        name: "both converged to the same new content",
        local: localFile("note.md", hashB),
        remoteHash: hashB,
        expectedType: null,
      },
    ] as const;

    for (const testCase of cases) {
      const state = envelope({
        files: [{ id: "new-id", name: "note.md", hash: testCase.remoteHash }],
        folderAnchors: [],
        fileAnchors: [fileAnchor("old-id", "note.md")],
      });
      const candidate = build({ state, localFiles: [testCase.local] });
      const finalized = await finalizeCanonicalPlanCandidateV2({
        candidate,
        envelope: state,
        vaultName: "vault",
        accountId: "account",
        automaticHandlingPolicy: {
          autoDeleteLocalFiles: false,
          mergeNonOverlappingText: false,
        },
        baselineReconstructionIncomplete: false,
        resolveRemoteContentHash: async () => {
          throw new Error("known SHA-256 must not download");
        },
      configDir: ".obsidian",
      });

      expect(
        finalized.items.map((item) => item.type),
        testCase.name,
      ).toEqual(testCase.expectedType ? [testCase.expectedType] : []);
      if (testCase.expectedType === SyncActionType.Upload) {
        expect(finalized.items[0]).toMatchObject({
          remote: { driveId: "new-id" },
          baseEtag: "etag-new-id",
        });
      }
      if (testCase.expectedType === SyncActionType.Conflict) {
        expect(finalized.items[0]).toMatchObject({
          reason: "reason.bothSidesModified",
          remote: { driveId: "new-id" },
        });
      }
      expect(finalized.baseUpserts).toEqual(
        testCase.expectedType === null
          ? [{
              path: "note.md",
              hash: testCase.local.hash,
              size: testCase.local.size,
              eTag: "etag-new-id",
            }]
          : [],
      );
    }
  });

  it("lets the self-sync ordering hook rewrite a conflict before decision tokens are bound", async () => {
    const state = envelope({
      files: [{ id: "new-id", name: "note.md", hash: hashB }],
      folderAnchors: [],
      fileAnchors: [fileAnchor("old-id", "note.md")],
    });
    const candidate = build({
      state,
      localFiles: [localFile("note.md", "c".repeat(64))],
    });
    const baseInput = {
      candidate,
      envelope: state,
      vaultName: "vault",
      accountId: "account",
      automaticHandlingPolicy: {
        autoDeleteLocalFiles: false,
        mergeNonOverlappingText: false,
      },
      baselineReconstructionIncomplete: false,
      resolveRemoteContentHash: async () => {
        throw new Error("known SHA-256 must not download");
      },
      configDir: ".obsidian",
    };

    const ordered = await finalizeCanonicalPlanCandidateV2({
      ...baseInput,
      resolveSelfSyncBundleConflict: async (items) => ({
        direction: "local",
        paths: items
          .filter((item) => item.type === SyncActionType.Conflict)
          .map((item) => item.path),
      }),
    });
    expect(ordered.items[0]).toMatchObject({
      type: SyncActionType.Upload,
      path: "note.md",
    });

    const untouched = await finalizeCanonicalPlanCandidateV2({
      ...baseInput,
      resolveSelfSyncBundleConflict: async () => null,
    });
    expect(untouched.items[0].type).toBe(SyncActionType.Conflict);

    const failed = await finalizeCanonicalPlanCandidateV2({
      ...baseInput,
      resolveSelfSyncBundleConflict: async () => {
        throw new Error("remote read failed");
      },
    });
    expect(failed.items[0].type).toBe(SyncActionType.Conflict);
  });

  it("verifies a hashless replacement before choosing upload and defers on failed proof", async () => {
    const state = envelope({
      files: [{ id: "new-id", name: "note.md", hash: null }],
      folderAnchors: [],
      fileAnchors: [fileAnchor("old-id", "note.md")],
    });
    const candidate = build({
      state,
      localFiles: [localFile("note.md", hashB)],
    });
    const resolved = await finalizeCanonicalPlanCandidateV2({
      candidate,
      envelope: state,
      vaultName: "vault",
      accountId: "account",
      automaticHandlingPolicy: {
        autoDeleteLocalFiles: false,
        mergeNonOverlappingText: false,
      },
      baselineReconstructionIncomplete: false,
      resolveRemoteContentHash: async () => hashA,
    configDir: ".obsidian",
    });
    expect(resolved.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.Upload,
        path: "note.md",
        baseEtag: "etag-new-id",
        remote: expect.objectContaining({ driveId: "new-id" }),
      }),
    ]);

    const deferred = await finalizeCanonicalPlanCandidateV2({
      candidate,
      envelope: state,
      vaultName: "vault",
      accountId: "account",
      automaticHandlingPolicy: {
        autoDeleteLocalFiles: false,
        mergeNonOverlappingText: false,
      },
      baselineReconstructionIncomplete: false,
      resolveRemoteContentHash: async () => {
        throw new Error("offline");
      },
    configDir: ".obsidian",
    });
    expect(deferred.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.FolderDeferred,
        path: "note.md",
        reason: "reason.identityReplacement.verificationPending",
      }),
    ]);
  });

  it("keeps hashless replacement verification inside the shared ten-download budget", async () => {
    const replacements = Array.from({ length: 11 }, (_, index) => ({
      path: `note-${index}.md`,
      oldId: `old-${index}`,
      newId: `new-${index}`,
    }));
    const state = envelope({
      files: replacements.map((entry) => ({
        id: entry.newId,
        name: entry.path,
        hash: null,
      })),
      folderAnchors: [],
      fileAnchors: replacements.map((entry) =>
        fileAnchor(entry.oldId, entry.path)),
    });
    const candidate = build({
      state,
      localFiles: replacements.map((entry) => localFile(entry.path)),
    });
    let downloads = 0;
    const finalized = await finalizeCanonicalPlanCandidateV2({
      candidate,
      envelope: state,
      vaultName: "vault",
      accountId: "account",
      automaticHandlingPolicy: {
        autoDeleteLocalFiles: false,
        mergeNonOverlappingText: false,
      },
      baselineReconstructionIncomplete: false,
      resolveRemoteContentHash: async () => {
        downloads++;
        return hashA;
      },
    configDir: ".obsidian",
    });

    expect(downloads).toBe(10);
    expect(finalized.baseUpserts).toHaveLength(10);
    expect(finalized.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.FolderDeferred,
        reason: "reason.identityReplacement.verificationPending",
      }),
    ]);
    expect(finalized.contentVerification).toMatchObject({
      candidates: 11,
      downloads: 10,
      skippedDownloads: 1,
    });
  });

  it("defers a reconcile action whose expected remote facts no longer match the projection", () => {
    // 计划层延后（`RetryLater` + `reason.identityReplacement.verificationPending`，
    // 文案自陈「本轮未作更改」、设计语义＝下一轮再验证）——执行器暂停门第四豁免族
    // （`planningDeferredErrors`）唯一的计划生产点。本项只钉计划侧产出的 reason；
    // 执行器按同一 reason 计入豁免族的断言在另一个测试文件。
    // 构造条件：reconcile 动作按锚点拼写（"Note.md"）通过范围谓词，占用者节点的
    // 投影拼写（"note.md"）没通过 ⇒ `remoteFilesById` 找不到动作预期的远端事实，
    // 守卫把该路径交回普通规划而不是按失效预期改写身份。
    const state = envelope({
      files: [{ id: "rebuilt-id", name: "note.md" }],
      folderAnchors: [],
      fileAnchors: [fileAnchor("gone-id", "Note.md")],
    });
    const candidate = build({
      state,
      localFiles: [localFile("Note.md")],
      includeFilePath: (path) => path !== "note.md",
    });
    expect(candidate.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: SyncActionType.RetryLater,
        path: "Note.md",
        reason: "reason.identityReplacement.verificationPending",
      }),
    ]));
  });

  it("uses an explicit unknown state for replacement plus local relocation", () => {
    const state = envelope({
      files: [{ id: "new-id", name: "old.md" }],
      folderAnchors: [],
      fileAnchors: [fileAnchor("old-id", "old.md")],
    });
    const candidate = build({
      state,
      localFiles: [localFile("new.md")],
    });
    expect(candidate.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.FolderDeferred,
        path: "old.md",
        reason: "reason.identityReplacement.ambiguous",
      }),
    ]);
  });

  it("leaves an ordinary missing remote identity to normal delete/modify rules", () => {
    const unchanged = build({
      state: envelope({
        files: [],
        folderAnchors: [],
        fileAnchors: [fileAnchor("deleted-id", "note.md")],
      }),
      localFiles: [localFile("note.md")],
    });
    expect(unchanged.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.ConfirmLocalDelete,
        path: "note.md",
        reason: "reason.fileDeletedFromRemote",
      }),
    ]);

    const modified = build({
      state: envelope({
        files: [],
        folderAnchors: [],
        fileAnchors: [fileAnchor("deleted-id", "note.md")],
      }),
      localFiles: [localFile("note.md", hashB)],
    });
    expect(modified.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.Conflict,
        path: "note.md",
        reason: "reason.remoteDeletedLocalModified",
      }),
    ]);
  });

  it("moves a hashless remote identity directly when its content tag is unchanged", () => {
    const state = envelope({
      folders: [{ id: "folder", name: "sub" }],
      files: [{
        id: "file",
        name: "new.md",
        parentId: "folder",
        hash: null,
        cTag: "ctag-content-1",
      }],
      folderAnchors: [folderAnchor("folder", "sub")],
      fileAnchors: [fileAnchor("file", "old.md", hashA, 10, "ctag-content-1")],
    });

    const candidate = build({
      state,
      localFiles: [localFile("old.md")],
      localFolders: localFolders("sub"),
    });

    expect(candidate.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.MoveLocalFile,
        path: "sub/new.md",
        renameFrom: "old.md",
      }),
    ]);
    expect(candidate.identityMoveVerifications).toEqual([]);
  });

  it.each([false, true])(
    "strictly verifies a legacy moved anchor without exposing download or delete (auto delete %s)",
    async (autoDeleteLocalFiles) => {
      const state = envelope({
        folders: [{ id: "folder", name: "sub" }],
        files: [{
          id: "file",
          name: "new.md",
          parentId: "folder",
          hash: null,
          cTag: "ctag-content-1",
        }],
        folderAnchors: [folderAnchor("folder", "sub")],
        fileAnchors: [fileAnchor("file", "old.md")],
      });
      const candidate = build({
        state,
        localFiles: [localFile("old.md")],
        localFolders: localFolders("sub"),
      });
      let reads = 0;

      const finalized = await finalizeCanonicalPlanCandidateV2({
        candidate,
        envelope: state,
        vaultName: "Vault",
        accountId: scope.accountId,
        automaticHandlingPolicy: {
          autoDeleteLocalFiles,
          mergeNonOverlappingText: false,
        },
        baselineReconstructionIncomplete: false,
        resolveRemoteContentHash: async (_item, progress) => {
          reads++;
          expect(progress).toEqual({ current: 1, total: 1 });
          return hashA;
        },
      });

      expect(reads).toBe(1);
      expect(finalized.items).toEqual([
        expect.objectContaining({
          type: SyncActionType.MoveLocalFile,
          path: "sub/new.md",
          renameFrom: "old.md",
        }),
      ]);
      expect(finalized.items.some((item) => [
        SyncActionType.Download,
        SyncActionType.DeleteLocal,
        SyncActionType.ConfirmLocalDelete,
      ].includes(item.type))).toBe(false);
    },
  );

  it("follows a moved+edited remote identity and defers only unproven bytes", async () => {
    const state = envelope({
      folders: [{ id: "folder", name: "sub" }],
      files: [{
        id: "file",
        name: "new.md",
        parentId: "folder",
        hash: null,
        cTag: "ctag-content-2",
      }],
      folderAnchors: [folderAnchor("folder", "sub")],
      fileAnchors: [fileAnchor("file", "old.md")],
    });
    const candidate = build({
      state,
      localFiles: [localFile("old.md")],
      localFolders: localFolders("sub"),
    });
    const finalize = (resolver: () => Promise<string>) =>
      finalizeCanonicalPlanCandidateV2({
        candidate,
        envelope: state,
        vaultName: "Vault",
        accountId: scope.accountId,
        automaticHandlingPolicy: {
          autoDeleteLocalFiles: true,
          mergeNonOverlappingText: false,
        },
        baselineReconstructionIncomplete: false,
        resolveRemoteContentHash: resolver,
      configDir: ".obsidian",
      });

    // The producer only enqueues a verification while the local file still
    // equals the anchor, so a proven difference is remote-side: identity and
    // the common local version are both known, which is exactly the shape the
    // executor converges with its same-round alignment (A1 receipt). The
    // proven remote hash rides along so alignment needs no second read.
    const different = await finalize(async () => hashB);
    expect(different.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.MoveLocalFile,
        path: "sub/new.md",
        renameFrom: "old.md",
        remote: expect.objectContaining({ sha256Hash: hashB }),
      }),
    ]);
    const failed = await finalize(async () => {
      throw new Error("offline");
    });
    expect(failed.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.FolderDeferred,
        path: "sub/new.md",
        reason: "reason.identityMove.verificationFailed",
      }),
    ]);
  });

  it("lets unresolved identity moves own every involved path before ordinary file actions", () => {
    const changedVersion = envelope({
      folders: [{ id: "folder", name: "sub" }],
      files: [{
        id: "file",
        name: "new.md",
        parentId: "folder",
        hash: null,
        cTag: "ctag-content-2",
      }],
      folderAnchors: [folderAnchor("folder", "sub")],
      fileAnchors: [fileAnchor("file", "old.md", hashA, 10, "ctag-content-1")],
    });
    const locallyModified = structuredClone(changedVersion);
    locallyModified.anchors.byAnchorId["file:file"]!.remoteCTag = "ctag-content-2";
    const targetOccupied = structuredClone(locallyModified);

    // A unilateral remote move+edit (local unchanged) converges as a move
    // instead of an unresolved conflict; the bytes follow next round.
    const unilateral = build({
      state: changedVersion,
      localFiles: [localFile("old.md")],
      localFolders: localFolders("sub"),
    });
    expect(unilateral.items).toHaveLength(1);
    expect(unilateral.items[0]).toMatchObject({
      type: SyncActionType.MoveLocalFile,
      path: "sub/new.md",
    });
    expect(unilateral.items.some((item) => [
      SyncActionType.Upload,
      SyncActionType.Download,
      SyncActionType.DeleteRemote,
      SyncActionType.DeleteLocal,
      SyncActionType.ConfirmLocalDelete,
    ].includes(item.type))).toBe(false);

    // A remote PURE move (its bytes still match the anchor) while the local
    // side edited in place: the position answer and the content answer are
    // both unique, so the move is followed and the edited bytes ride along.
    const remoteMovedLocalEdited = build({
      state: locallyModified,
      localFiles: [localFile("old.md", hashB)],
      localFolders: localFolders("sub"),
    });
    expect(remoteMovedLocalEdited.items).toHaveLength(1);
    expect(remoteMovedLocalEdited.items[0]).toMatchObject({
      type: SyncActionType.MoveLocalFile,
      path: "sub/new.md",
      renameFrom: "old.md",
    });

    // Both sides changed content under a moved path: two defensible versions
    // for one path. Both sides exist, so this becomes an ordinary conflict row
    // on the same review surface as every other content conflict — the cloud
    // path rides along so the detail view can show both positions.
    const bothSides = build({
      state: changedVersion,
      localFiles: [localFile("old.md", hashB)],
      localFolders: localFolders("sub"),
    });
    expect(bothSides.items).toHaveLength(1);
    expect(bothSides.items[0]).toMatchObject({
      type: SyncActionType.Conflict,
      path: "old.md",
      reason: "reason.identityMove.bothSidesChanged",
      identityMovedTo: "sub/new.md",
    });

    // Both sides left the anchored path and the local bytes still match the
    // anchor: the identity is present at two new positions, so this is the same
    // cross-path decision as above — not a dead-end conflict. The row must
    // carry the cloud path so the detail view can offer the three keep exits.
    const relocatedBothSides = build({
      state: envelope({
        folders: [{ id: "folder", name: "sub" }],
        files: [{
          id: "file",
          name: "moved.md",
          parentId: "folder",
          cTag: "ctag-content-1",
        }],
        folderAnchors: [folderAnchor("folder", "sub")],
        fileAnchors: [fileAnchor("file", "old.md", hashA, 10)],
      }),
      localFiles: [localFile("sub/new.md")],
      localFolders: localFolders("sub"),
    });
    expect(relocatedBothSides.items).toHaveLength(1);
    expect(relocatedBothSides.items[0]).toMatchObject({
      type: SyncActionType.Conflict,
      path: "sub/new.md",
      reason: "reason.identityMove.bothSidesChanged",
      identityMovedTo: "sub/moved.md",
    });

    const candidates = [
      {
        candidate: build({
        state: targetOccupied,
        localFiles: [localFile("old.md"), localFile("sub/new.md", hashB)],
        localFolders: localFolders("sub"),
        }),
        reason: "reason.identityMove.localTargetOccupied",
      },
    ];

    for (const { candidate, reason } of candidates) {
      expect(candidate.items).toHaveLength(1);
      expect(candidate.items[0]).toMatchObject({
        type: SyncActionType.FolderDeferred,
        reason,
      });
      expect(candidate.items.some((item) => [
        SyncActionType.Upload,
        SyncActionType.Download,
        SyncActionType.DeleteRemote,
        SyncActionType.DeleteLocal,
        SyncActionType.ConfirmLocalDelete,
      ].includes(item.type))).toBe(false);
    }
  });

  it("owns a spelling-alias relocation target instead of a doomed remote move", () => {
    const state = envelope({
      folders: [{ id: "folder", name: "videos" }],
      files: [{ id: "file", name: "old.md" }],
      folderAnchors: [],
      fileAnchors: [fileAnchor("file", "old.md")],
    });
    const candidate = build({
      state,
      localFiles: [localFile("Videos/old.md")],
      localFolders: localFolders("Videos"),
    });

    // The identity layer withholds the move (the destination parent is only a
    // spelling alias), and no file action may take over those paths: the plan
    // stays at the two actionable rows — the ordinary same-content decision on
    // the old cloud path plus the folder-level deferral.
    expect(candidate.items.map((item) => `${item.type}|${item.path}|${item.reason ?? ""}`)).toEqual([
      `conflict|old.md|reason.renameIdentityAmbiguous`,
      `folderDeferred|Videos|reason.folder.unanchored-shared-folder`,
    ]);
    expect(candidate.items.some((item) => [
      SyncActionType.Upload,
      SyncActionType.Download,
      SyncActionType.DeleteRemote,
      SyncActionType.DeleteLocal,
      SyncActionType.ConfirmLocalDelete,
      SyncActionType.RenameRemote,
    ].includes(item.type))).toBe(false);
  });

  // A1 拼写别名（甲 2026-10-16 发现；乙口径 2026-10-16 落守卫并复锚）。
  // SC-19 的禁令管的是**可执行计划**与 mutation 回执，而 canonical plan 是所有文件夹
  // 计划项的单一咽喉 ⇒ 合同钉子按结果锚在这一层：文件夹层允许发出候选（它只延后或
  // 交候选），但分歧形状过 canonical plan 后不得留下任何可执行的文件夹路径 mutation。
  // 三条形状：①改名正向（索引 `videos`／本机 `Videos`）；②改名反向镜像（索引 `Videos`
  // ／本机 `videos`）；③未锚定分歧父下的新建（上游条件闸放行的那条接缝）。
  // 每条都同时断言"该项确实存在且被扣下"（folderDeferred 行），否则零动作可能只是
  // 因为上游压根没发候选而假绿。
  const spellingAliasFolderRows = (
    candidate: ReturnType<typeof build>,
  ) => candidate.items
    .filter((item) => item.type === SyncActionType.MoveRemoteFolder
      || item.type === SyncActionType.CreateRemoteFolder);

  it("A1-① leaves no remote folder move under a spelling-alias destination parent", () => {
    const state = envelope({
      folders: [
        { id: "parent", name: "videos" },
        { id: "sub", name: "Notes", parentId: "parent" },
      ],
      files: [{ id: "file-a", name: "a.md", parentId: "sub" }],
      folderAnchors: [
        folderAnchor("parent", "videos"),
        folderAnchor("sub", "videos/Notes", "parent"),
      ],
      fileAnchors: [fileAnchor("file-a", "videos/Notes/a.md")],
    });

    const candidate = build({
      state,
      localFiles: [localFile("Videos/Notes2/a.md")],
      localFolders: localFolders("Videos", "Videos/Notes2"),
      localMoveHints: [
        { version: 1, scope, remoteId: "parent", fromPath: "videos", toPath: "Videos", observedAt: 10 },
        { version: 1, scope, remoteId: "sub", fromPath: "videos/Notes", toPath: "Videos/Notes2", observedAt: 11 },
      ],
    });

    expect(candidate.status).toBe("planned");
    expect(spellingAliasFolderRows(candidate)).toEqual([]);
    // 反假绿：该项存在过，是本层把它扣下的。
    expect(candidate.items).toContainEqual(expect.objectContaining({
      type: "folderDeferred",
      path: "Videos/Notes2",
    }));
  });

  it("A1-② leaves no remote folder move in the mirrored spelling direction", () => {
    const state = envelope({
      folders: [
        { id: "parent", name: "Videos" },
        { id: "sub", name: "Notes", parentId: "parent" },
      ],
      files: [{ id: "file-a", name: "a.md", parentId: "sub" }],
      folderAnchors: [
        folderAnchor("parent", "Videos"),
        folderAnchor("sub", "Videos/Notes", "parent"),
      ],
      fileAnchors: [fileAnchor("file-a", "Videos/Notes/a.md")],
    });

    const candidate = build({
      state,
      localFiles: [localFile("videos/Notes2/a.md")],
      localFolders: localFolders("videos", "videos/Notes2"),
      localMoveHints: [
        { version: 1, scope, remoteId: "parent", fromPath: "Videos", toPath: "videos", observedAt: 10 },
        { version: 1, scope, remoteId: "sub", fromPath: "Videos/Notes", toPath: "videos/Notes2", observedAt: 11 },
      ],
    });

    expect(candidate.status).toBe("planned");
    expect(spellingAliasFolderRows(candidate)).toEqual([]);
    expect(candidate.items).toContainEqual(expect.objectContaining({
      type: "folderDeferred",
      path: "videos/Notes2",
    }));
  });

  it("A1-④ leaves no remote folder create under an unanchored spelling-alias parent", () => {
    const state = envelope({
      folders: [{ id: "parent", name: "videos" }],
      folderAnchors: [],
    });

    const candidate = build({
      state,
      localFiles: [],
      localFolders: localFolders("Videos", "Videos/New"),
    });

    expect(candidate.status).toBe("planned");
    expect(spellingAliasFolderRows(candidate)).toEqual([]);
    expect(candidate.items).toContainEqual(expect.objectContaining({
      type: "folderDeferred",
      path: "Videos/New",
    }));
  });

  // 控制项（必须绿）：分歧父的拼写与索引逐字节一致时，同一新建形状照旧发射 ⇒
  // 上一条的零动作来自本层的逐字节闸，而不是上游压根没发候选（反假绿）。
  it("A1-④ control: still creates that folder when the parent spelling is byte-identical", () => {
    const state = envelope({
      folders: [{ id: "parent", name: "Videos" }],
      folderAnchors: [],
    });

    const candidate = build({
      state,
      localFiles: [],
      localFolders: localFolders("Videos", "Videos/New"),
    });

    expect(candidate.status).toBe("planned");
    expect(candidate.items).toContainEqual(expect.objectContaining({
      type: SyncActionType.CreateRemoteFolder,
      path: "Videos/New",
    }));
  });

  // F29 切片 1（2026-10-16）：文件夹移动的**后代投影闸**。归约层在提交文件夹移动
  // 回执时要求该文件夹之下每个 file anchor 在**已提交索引**里的投影 == 机械翻译
  // （`folder-state-reducer-v2.ts` 的 reviewed subtree 归约：逐 anchor 投影比对）；云端把这棵子树改成非整体形状（后代被
  // 重新挂到别处／身份被替换／锚点成墓碑）时该断言结构性不可满足、回执永不提交
  // （野外案 2026-10-16：Android 1.5.9 整库停机、无出口）。本层做同构预检：不等即
  // 扣下、改产延后行（复用现成 reason，行内出口可用），后代先由文件层按现状对账、
  // 下一轮再把这次移动发出去 ⇒ 一轮延后自动收敛，而不是停机。
  // 每条都同时断言"确实没有可执行的文件夹移动"＋"该项到过本层且被扣下"，
  // 否则零动作可能只是因为上游压根没发候选而假绿（同 A1 钉子口径）。
  const folderMoveRows = (candidate: ReturnType<typeof build>) => candidate.items
    .filter((item) => item.type === SyncActionType.MoveLocalFolder
      || item.type === SyncActionType.MoveRemoteFolder);

  // 三个变体共享同一份现场：云端已把 `05秋招` 改名为 `05秋招记录`，本机还没动，
  // 该文件夹与其子文件夹都已锚定、后代文件也已锚定。
  //   diverged ＝ 云端把这个子文件夹搬到了别处（后代投影 ≠ 机械翻译）→ 闸门应扣下；
  //   tombstone＝ 后代锚点的远端身份已消失（墓碑）→ 闸门应扣下；
  //   converged＝ 后代跟着文件夹一起改名（投影 == 机械翻译）→ 照旧发射（控制项）。
  const f29Candidate = (variant: "diverged" | "converged" | "tombstone") => build({
    state: envelope({
      folders: variant === "diverged"
        ? [
          { id: "renamed", name: "05秋招记录" },
          { id: "misc", name: "其他" },
          { id: "child", name: "投递与面试记录", parentId: "misc" },
        ]
        : [
          { id: "renamed", name: "05秋招记录" },
          { id: "child", name: "投递与面试记录", parentId: "renamed" },
        ],
      files: [{ id: "file-y", name: "东风汽车.md", parentId: "child" }],
      folderAnchors: [
        folderAnchor("renamed", "05秋招"),
        folderAnchor("child", "05秋招/投递与面试记录", "renamed"),
      ],
      fileAnchors: [
        variant === "tombstone"
          ? { ...fileAnchor("file-y", "05秋招/投递与面试记录/东风汽车.md"), remoteId: undefined }
          : fileAnchor("file-y", "05秋招/投递与面试记录/东风汽车.md"),
      ],
    }),
    localFiles: [localFile("05秋招/投递与面试记录/东风汽车.md")],
    localFolders: localFolders("05秋招", "05秋招/投递与面试记录"),
  });

  it("F29-① withholds the move when a descendant projects somewhere else (field shape)", () => {
    // 云端已把 05秋招 改名为 05秋招记录，同时把它的子文件夹搬到了别处；本机还没动。
    const candidate = f29Candidate("diverged");

    expect(candidate.status).toBe("planned");
    expect(folderMoveRows(candidate)).toEqual([]);
    // 反假绿：这项确实到过本层，是被后代投影闸扣下的。
    expect(candidate.items).toContainEqual(expect.objectContaining({
      type: "folderDeferred",
      path: "05秋招记录",
      reason: "reason.folder.remote-subtree-changed",
    }));
    // 扣下文件夹移动不连坐后代对账：文件层照旧按现状把它搬到云端现位置。
    expect(candidate.items).toContainEqual(expect.objectContaining({
      type: SyncActionType.MoveLocalFile,
      path: "其他/投递与面试记录/东风汽车.md",
    }));
  });

  it("F29-② withholds the move when a descendant anchor lost its remote identity", () => {
    // 同一形状的另一子情形（实跑判定为野外最可能的一种）：后代锚点成墓碑。
    const candidate = f29Candidate("tombstone");

    expect(candidate.status).toBe("planned");
    expect(folderMoveRows(candidate)).toEqual([]);
    expect(candidate.items).toContainEqual(expect.objectContaining({
      type: "folderDeferred",
      path: "05秋招记录",
      reason: "reason.folder.remote-subtree-changed",
    }));
  });

  // 控制项（必须绿）：后代随文件夹一起改名（投影 == 机械翻译）时照旧发射 ⇒ 上两条的
  // 零动作来自本层的投影闸，而不是上游没发候选或闸门过宽（反假绿）。
  it("F29-③ control: still moves that folder when every descendant projects to the translation", () => {
    const candidate = f29Candidate("converged");

    expect(candidate.status).toBe("planned");
    expect(folderMoveRows(candidate)).toContainEqual(expect.objectContaining({
      type: SyncActionType.MoveLocalFolder,
      path: "05秋招记录",
      renameFrom: "05秋招",
    }));
  });

  // F29 切片 2（2026-10-25）：同轮后代对账。云端改了根目录名（子目录跟随机械
  // 翻译），却把后代文件单独搬去别的目录：目录锚点全部对齐、只有一个文件锚点
  // 漂移。该文件移动由本计划自己的 MoveLocalFile 对账（下一轮该后代已经落在
  // 机械翻译之外，归约层不再要求它），所以文件夹移动静默押后一轮——不发移动、
  // 也不出现 remote-subtree-changed 延后行。
  const f29Slice2State = (input: {
    files?: FileSpec[];
    fileAnchors: SyncAnchorV2[];
  }) => envelope({
    folders: [
      { id: "renamed", name: "projX" },
      { id: "child", name: "sub", parentId: "renamed" },
      { id: "other", name: "其他" },
    ],
    files: input.files,
    folderAnchors: [
      folderAnchor("renamed", "proj"),
      folderAnchor("child", "proj/sub", "renamed"),
      folderAnchor("other", "其他"),
    ],
    fileAnchors: input.fileAnchors,
  });
  const f29Slice2Row = (candidate: ReturnType<typeof build>, path: string) =>
    candidate.items.some((item) =>
      item.type === SyncActionType.FolderDeferred
      && item.path === path
      && item.reason === "reason.folder.remote-subtree-changed");

  it("F29-④ first round: a file movement this plan emits reconciles the drifted descendant silently", () => {
    const candidate = build({
      state: f29Slice2State({
        files: [
          { id: "todo", name: "todo.md", parentId: "other" },
          // Carried descendant: its anchor already projects to the mechanical
          // target, so it has no file action of its own. It must stay put for
          // this round (no download to projX/readme.md) or the next round's
          // folder move would be blocked by a locally created projX directory.
          { id: "readme", name: "readme.md", parentId: "renamed" },
        ],
        fileAnchors: [
          fileAnchor("todo", "proj/sub/todo.md"),
          fileAnchor("readme", "proj/readme.md"),
        ],
      }),
      localFiles: [localFile("proj/sub/todo.md"), localFile("proj/readme.md")],
      localFolders: localFolders("proj", "proj/sub", "其他"),
    });

    expect(candidate.status).toBe("planned");
    expect(folderMoveRows(candidate)).toEqual([]);
    expect(f29Slice2Row(candidate, "projX")).toBe(false);
    expect(candidate.items).toContainEqual(expect.objectContaining({
      type: SyncActionType.MoveLocalFile,
      path: "其他/todo.md",
      renameFrom: "proj/sub/todo.md",
    }));
    // The carried file is neither re-downloaded nor turned into a decision.
    expect(candidate.items.some((item) =>
      item.path === "projX/readme.md" || item.path === "proj/readme.md"
    )).toBe(false);
  });

  it("F29-⑤ second round: the aligned subtree lets the folder move through", () => {
    const candidate = build({
      state: f29Slice2State({
        files: [
          { id: "todo", name: "todo.md", parentId: "other" },
          { id: "readme", name: "readme.md", parentId: "renamed" },
        ],
        fileAnchors: [
          fileAnchor("todo", "其他/todo.md"),
          fileAnchor("readme", "proj/readme.md"),
        ],
      }),
      localFiles: [localFile("其他/todo.md"), localFile("proj/readme.md")],
      localFolders: localFolders("proj", "proj/sub", "其他"),
    });

    expect(candidate.status).toBe("planned");
    expect(folderMoveRows(candidate)).toContainEqual(expect.objectContaining({
      type: SyncActionType.MoveLocalFolder,
      path: "projX",
      renameFrom: "proj",
    }));
    expect(candidate.items).not.toContainEqual(expect.objectContaining({
      type: SyncActionType.FolderDeferred,
    }));
  });

  it("F29-⑥ alignment regression: a committed file move does not bypass the folder-anchor gate", () => {
    // 文件移动已经提交（锚点落到其他/），但目录锚点仍停在旧路径：目录锚点的
    // 漂移没有任何本轮文件动作可以对账，仍必须扣下文件夹移动并保留延后行。
    const candidate = build({
      state: envelope({
        folders: [
          { id: "renamed", name: "05秋招记录" },
          { id: "misc", name: "其他" },
          { id: "child", name: "投递与面试记录", parentId: "misc" },
        ],
        files: [{ id: "file-y", name: "东风汽车.md", parentId: "child" }],
        folderAnchors: [
          folderAnchor("renamed", "05秋招"),
          folderAnchor("child", "05秋招/投递与面试记录", "renamed"),
          folderAnchor("misc", "其他"),
        ],
        fileAnchors: [fileAnchor("file-y", "其他/投递与面试记录/东风汽车.md")],
      }),
      localFiles: [localFile("其他/投递与面试记录/东风汽车.md")],
      localFolders: localFolders("05秋招", "05秋招/投递与面试记录"),
    });

    expect(candidate.status).toBe("planned");
    expect(folderMoveRows(candidate)).toEqual([]);
    expect(f29Slice2Row(candidate, "05秋招记录")).toBe(true);
  });

  it("F29-⑦ boundary: tombstones, content conflicts and carried moves still keep the deferral row", () => {
    // 墓碑：漂移的后代锚点没有远端身份，本轮没有动作可依赖。
    const tombstone = build({
      state: f29Slice2State({
        files: [{ id: "todo", name: "todo.md", parentId: "other" }],
        fileAnchors: [
          fileAnchor("todo", "proj/sub/todo.md"),
          { ...fileAnchor("dead", "proj/sub/dead.md"), remoteId: undefined },
        ],
      }),
      localFiles: [
        localFile("proj/sub/todo.md"),
        localFile("proj/sub/dead.md"),
      ],
      localFolders: localFolders("proj", "proj/sub", "其他"),
    });
    expect(folderMoveRows(tombstone)).toEqual([]);
    expect(f29Slice2Row(tombstone, "projX")).toBe(true);

    // 冲突：目的路径被本机另一份文件占住，身份层只给冲突行，没有可对账的
    // move-local（本机旧路径本身未改，文件夹层的本机子树检查照旧通过）。
    const conflicted = build({
      state: f29Slice2State({
        files: [{ id: "todo", name: "todo.md", parentId: "other" }],
        fileAnchors: [fileAnchor("todo", "proj/sub/todo.md")],
      }),
      localFiles: [
        localFile("proj/sub/todo.md"),
        localFile("其他/todo.md", hashB),
      ],
      localFolders: localFolders("proj", "proj/sub", "其他"),
    });
    expect(folderMoveRows(conflicted)).toEqual([]);
    expect(f29Slice2Row(conflicted, "projX")).toBe(true);

    // 本机也改过内容、云端又把后代移出根子树：文件夹层不再用本机子树变化
    // 扣下它；文件层先跟随远端把该文件挪到新位置，F29 闸据此静默押后根改名
    // （无 deferral 行），下一轮后代对齐后再发文件夹移动。
    const localEditedChildMovedOut = build({
      state: f29Slice2State({
        files: [{ id: "todo", name: "todo.md", parentId: "other" }],
        fileAnchors: [fileAnchor("todo", "proj/sub/todo.md")],
      }),
      localFiles: [localFile("proj/sub/todo.md", hashB)],
      localFolders: localFolders("proj", "proj/sub", "其他"),
    });
    expect(folderMoveRows(localEditedChildMovedOut)).toEqual([]);
    expect(localEditedChildMovedOut.items).toContainEqual(expect.objectContaining({
      type: SyncActionType.MoveLocalFile,
      path: "其他/todo.md",
      renameFrom: "proj/sub/todo.md",
    }));
    expect(f29Slice2Row(localEditedChildMovedOut, "projX")).toBe(false);

    // 被别的文件夹移动携带的文件移动不算「本轮对账」：该动作不会单独发射。
    const carried = build({
      state: envelope({
        folders: [
          { id: "renamed", name: "05秋招记录" },
          { id: "misc", name: "其他" },
          { id: "child", name: "投递与面试记录", parentId: "misc" },
        ],
        files: [{ id: "file-y", name: "东风汽车.md", parentId: "child" }],
        folderAnchors: [
          folderAnchor("renamed", "05秋招"),
          folderAnchor("child", "05秋招/投递与面试记录", "renamed"),
        ],
        fileAnchors: [fileAnchor("file-y", "05秋招/投递与面试记录/东风汽车.md")],
      }),
      localFiles: [localFile("05秋招/投递与面试记录/东风汽车.md")],
      localFolders: localFolders("05秋招", "05秋招/投递与面试记录", "其他"),
    });
    expect(folderMoveRows(carried)
      .some((item) => item.path === "05秋招记录")).toBe(false);
    expect(f29Slice2Row(carried, "05秋招记录")).toBe(true);
  });

  it("uploads same-content copies while keeping the old cloud path as a normal decision", () => {
    const ambiguousLocalRename = envelope({
      files: [{ id: "file", name: "old.md" }],
      folderAnchors: [],
      fileAnchors: [fileAnchor("file", "old.md")],
    });

    const candidate = build({
      state: ambiguousLocalRename,
      localFiles: [localFile("a.md"), localFile("b.md")],
    });

    expect(candidate.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.Upload,
        path: "a.md",
      }),
      expect.objectContaining({
        type: SyncActionType.Upload,
        path: "b.md",
      }),
      expect.objectContaining({
        type: SyncActionType.Conflict,
        path: "old.md",
        reason: "reason.renameIdentityAmbiguous",
      }),
    ]);
    expect(candidate.items).not.toContainEqual(expect.objectContaining({
      type: SyncActionType.FolderDeferred,
    }));
  });

  it("finalizes the same-content-copy hold without a two-way decision row", async () => {
    const ambiguousLocalRename = envelope({
      files: [{ id: "file", name: "old.md" }],
      folderAnchors: [],
      fileAnchors: [fileAnchor("file", "old.md")],
    });
    const candidate = build({
      state: ambiguousLocalRename,
      localFiles: [localFile("a.md"), localFile("b.md")],
    });
    const resolveRemoteContentHash = async () => hashB;
    const twoWay = await finalizeCanonicalPlanCandidateV2({
      candidate,
      envelope: ambiguousLocalRename,
      vaultName: "Vault",
      accountId: scope.accountId,
      configDir: ".obsidian",
      automaticHandlingPolicy: {
        autoDeleteLocalFiles: false,
        mergeNonOverlappingText: true,
      },
      baselineReconstructionIncomplete: false,
      resolveRemoteContentHash,
    });

    expect(twoWay.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.Upload,
        path: "a.md",
      }),
      expect.objectContaining({
        type: SyncActionType.Upload,
        path: "b.md",
      }),
    ]);
    expect(twoWay.items).not.toContainEqual(expect.objectContaining({
      type: SyncActionType.Conflict,
      reason: "reason.renameIdentityAmbiguous",
    }));

    const oneWay = await finalizeCanonicalPlanCandidateV2({
      candidate,
      envelope: ambiguousLocalRename,
      vaultName: "Vault",
      accountId: scope.accountId,
      configDir: ".obsidian",
      automaticHandlingPolicy: {
        autoDeleteLocalFiles: false,
        mergeNonOverlappingText: true,
      },
      syncDirection: "one-way",
      baselineReconstructionIncomplete: false,
      resolveRemoteContentHash,
    });
    expect(oneWay.items).toContainEqual(expect.objectContaining({
      type: SyncActionType.Download,
      path: "old.md",
    }));
    expect(oneWay.items).not.toContainEqual(expect.objectContaining({
      type: SyncActionType.Conflict,
      reason: "reason.renameIdentityAmbiguous",
    }));
  });

  describe("remote-only conflict verification (2026-10-24)", () => {
    function remoteOnlyConflictState(): SyncStateEnvelopeV2 {
      const state = envelope({
        files: [{ id: "remote-id", name: "deleted.md" }],
        folderAnchors: [],
        fileAnchors: [fileAnchor("remote-id", "deleted.md")],
      });
      delete state.remoteIndex.itemsById["remote-id"]!.contentHash;
      state.remoteIndex.itemsById["remote-id"]!.eTag = "etag-new";
      return state;
    }

    async function finalizeWith(
      state: SyncStateEnvelopeV2,
      resolveRemoteContentHash: Parameters<
        typeof finalizeCanonicalPlanCandidateV2
      >[0]["resolveRemoteContentHash"],
      pendingContentComparisons?: Parameters<
        typeof finalizeCanonicalPlanCandidateV2
      >[0]["pendingContentComparisons"],
    ) {
      const candidate = build({ state, localFiles: [] });
      return finalizeCanonicalPlanCandidateV2({
        candidate,
        envelope: state,
        vaultName: "Vault",
        accountId: scope.accountId,
        configDir: ".obsidian",
        automaticHandlingPolicy: {
          autoDeleteLocalFiles: false,
          mergeNonOverlappingText: true,
        },
        baselineReconstructionIncomplete: false,
        resolveRemoteContentHash,
        ...(pendingContentComparisons
          ? { pendingContentComparisons }
          : {}),
      });
    }

    it("turns an equal hashless remote into the ordinary local-deletion delete", async () => {
      const state = remoteOnlyConflictState();
      const finalized = await finalizeWith(state, async () => hashA);

      expect(finalized.items).toEqual([
        expect.objectContaining({
          type: SyncActionType.DeleteRemote,
          path: "deleted.md",
          reason: "reason.fileDeletedLocally",
        }),
      ]);
      expect(finalized.items).not.toContainEqual(expect.objectContaining({
        type: SyncActionType.Conflict,
      }));
    });

    it("keeps a proven-different conflict and reuses its receipt next round", async () => {
      const state = remoteOnlyConflictState();
      let downloads = 0;
      const first = await finalizeWith(state, async () => {
        downloads++;
        return hashB;
      });
      const conflict = first.items.find((item) =>
        item.type === SyncActionType.Conflict);
      expect(conflict).toMatchObject({
        path: "deleted.md",
        reason: "reason.localDeletedRemoteModified",
        contentComparison: {
          result: "different",
          localHash: hashA,
          remoteHash: hashB,
        },
      });
      expect(downloads).toBe(1);

      downloads = 0;
      const second = await finalizeWith(
        state,
        async () => {
          downloads++;
          return hashB;
        },
        [{
          path: "deleted.md",
          contentComparison: conflict!.contentComparison,
        }],
      );
      expect(downloads).toBe(0);
      expect(second.items).toContainEqual(expect.objectContaining({
        type: SyncActionType.Conflict,
        path: "deleted.md",
        reason: "reason.localDeletedRemoteModified",
      }));
    });

    it("keeps the conflict when the comparison download fails", async () => {
      const state = remoteOnlyConflictState();
      const finalized = await finalizeWith(state, async () => {
        throw new Error("download failed");
      });

      expect(finalized.items).toContainEqual(expect.objectContaining({
        type: SyncActionType.Conflict,
        path: "deleted.md",
        reason: "reason.localDeletedRemoteModified",
      }));
      expect(finalized.contentVerification.results).toContainEqual(
        expect.objectContaining({
          path: "deleted.md",
          outcome: "failed",
        }),
      );
    });
  });

  it("holds a file move silently when its destination parent is created in the same plan", async () => {
    const state = envelope({
      files: [{ id: "note", name: "note.md" }],
      folderAnchors: [],
      fileAnchors: [fileAnchor("note", "note.md")],
    });
    const candidate = build({
      state,
      localFiles: [localFile("Parent/note.md", hashA)],
      localFolders: localFolders("Parent"),
    });
    expect(candidate.items).toContainEqual(expect.objectContaining({
      type: SyncActionType.FolderDeferred,
      path: "Parent/note.md",
      reason: "reason.identityMove.parentUnavailable",
    }));

    const finalized = await finalizeCanonicalPlanCandidateV2({
      candidate,
      envelope: state,
      vaultName: "Vault",
      accountId: scope.accountId,
      configDir: ".obsidian",
      automaticHandlingPolicy: {
        autoDeleteLocalFiles: false,
        mergeNonOverlappingText: true,
      },
      baselineReconstructionIncomplete: false,
      resolveRemoteContentHash: async () => hashA,
    });

    expect(finalized.items).toContainEqual(expect.objectContaining({
      type: SyncActionType.CreateRemoteFolder,
      path: "Parent",
    }));
    expect(finalized.items).not.toContainEqual(expect.objectContaining({
      type: SyncActionType.FolderDeferred,
      reason: "reason.identityMove.parentUnavailable",
    }));
  });

  it("treats the old path as deleted after every copy has its own identity", () => {
    const committedCopies = envelope({
      files: [
        { id: "old", name: "old.md" },
        { id: "copy-a", name: "a.md" },
        { id: "copy-b", name: "b.md" },
      ],
      folderAnchors: [],
      fileAnchors: [
        fileAnchor("old", "old.md"),
        fileAnchor("copy-a", "a.md"),
        fileAnchor("copy-b", "b.md"),
      ],
    });

    const candidate = build({
      state: committedCopies,
      localFiles: [localFile("a.md"), localFile("b.md")],
    });

    expect(candidate.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.DeleteRemote,
        path: "old.md",
        reason: "reason.fileDeletedLocally",
      }),
    ]);
  });

  it("does not infer a deleted synced copy from another anchored file", () => {
    const committedCopies = envelope({
      files: [
        { id: "original", name: "report.md", parentId: "original-folder" },
        { id: "copy", name: "report.md", parentId: "copy-folder" },
      ],
      folders: [
        { id: "original-folder", name: "Original" },
        { id: "copy-folder", name: "Copy" },
      ],
      folderAnchors: [
        folderAnchor("original-folder", "Original"),
        folderAnchor("copy-folder", "Copy"),
      ],
      fileAnchors: [
        fileAnchor("original", "Original/report.md"),
        fileAnchor("copy", "Copy/report.md"),
      ],
    });

    const candidate = build({
      state: committedCopies,
      localFiles: [localFile("Original/report.md")],
      localFolders: localFolders("Original"),
    });

    expect(candidate.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.DeleteRemote,
        path: "Copy/report.md",
        reason: "reason.fileDeletedLocally",
      }),
      expect.objectContaining({
        type: SyncActionType.DeleteRemoteFolder,
        path: "Copy",
      }),
    ]);
  });

  it("holds a real out-of-scope move but not EasySync's own recovery copy", () => {
    const state = envelope({
      files: [{ id: "note", name: "note.md" }],
      folderAnchors: [],
      fileAnchors: [fileAnchor("note", "note.md")],
    });
    // Same shape as the live includeCanonicalFilePath: Archive/ and EasySync's
    // own bookkeeping paths are both outside the sync scope.
    const includeFilePath = (path: string): boolean =>
      !path.startsWith("Archive/")
      && !isEasySyncInternalPath(path, ".obsidian");
    const hintAt = (toPath: string) => [{
      version: 1 as const,
      scope,
      remoteId: "note",
      fromPath: "note.md",
      toPath,
      observedAt: 1,
    }];

    // The user really moved the file out of scope: the vanished old path still
    // has to hold the cloud deletion for review.
    const crossing = build({
      state,
      localFiles: [],
      localFileMoveHints: hintAt("Archive/note.md"),
      includeFilePath,
    });
    expect(crossing.items).toContainEqual(expect.objectContaining({
      type: SyncActionType.FolderDeferred,
      path: "note.md",
      reason: "reason.file.scope-crossing",
    }));

    // A `.easy-sync-recovery` copy is EasySync's own download-replacement
    // rename, not a destination the user chose: the file never left sync, so
    // the vanished path follows the ordinary local-deletion chain.
    const selfInflicted = build({
      state,
      localFiles: [],
      localFileMoveHints: hintAt("note.md.easy-sync-recovery"),
      includeFilePath,
    });
    expect(selfInflicted.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.DeleteRemote,
        path: "note.md",
      }),
    ]);
  });

  it("recognizes an in-scope host rename with edited content as an identity move", () => {
    const state = envelope({
      folders: [{ id: "notes-folder", name: "Notes" }],
      files: [{ id: "note", name: "note.md" }],
      folderAnchors: [folderAnchor("notes-folder", "Notes")],
      fileAnchors: [fileAnchor("note", "note.md")],
    });
    const candidate = build({
      state,
      localFiles: [localFile("Notes/moved.md", hashB)],
      localFolders: localFolders("Notes"),
      localFileMoveHints: [{
        version: 1 as const,
        scope,
        remoteId: "note",
        fromPath: "note.md",
        toPath: "Notes/moved.md",
        observedAt: 2,
      }],
    });

    const actions = candidate.items.map((item) => ({
      type: item.type,
      path: item.path,
      renameFrom: item.renameFrom,
    }));
    expect(actions).toContainEqual({
      type: SyncActionType.RenameRemote,
      path: "Notes/moved.md",
      renameFrom: "note.md",
    });
    expect(actions).not.toContainEqual(expect.objectContaining({
      type: SyncActionType.Upload,
      path: "Notes/moved.md",
    }));
    expect(actions).not.toContainEqual(expect.objectContaining({
      type: SyncActionType.DeleteRemote,
      path: "note.md",
    }));
  });

  it("keeps legacy move verification inside the shared ten-read budget", async () => {
    const moves = Array.from({ length: 11 }, (_, index) => ({
      id: `file-${index}`,
      oldPath: `old-${index}.md`,
      newName: `new-${index}.md`,
    }));
    const state = envelope({
      folders: [{ id: "folder", name: "sub" }],
      files: moves.map((entry) => ({
        id: entry.id,
        name: entry.newName,
        parentId: "folder",
        hash: null,
      })),
      folderAnchors: [folderAnchor("folder", "sub")],
      fileAnchors: moves.map((entry) =>
        fileAnchor(entry.id, entry.oldPath)),
    });
    const candidate = build({
      state,
      localFiles: moves.map((entry) => localFile(entry.oldPath)),
      localFolders: localFolders("sub"),
    });
    let reads = 0;

    const finalized = await finalizeCanonicalPlanCandidateV2({
      candidate,
      envelope: state,
      vaultName: "Vault",
      accountId: scope.accountId,
      automaticHandlingPolicy: {
        autoDeleteLocalFiles: true,
        mergeNonOverlappingText: false,
      },
      baselineReconstructionIncomplete: false,
      resolveRemoteContentHash: async (_item, progress) => {
        reads++;
        expect(progress.total).toBe(10);
        return hashA;
      },
    configDir: ".obsidian",
    });

    expect(reads).toBe(10);
    expect(finalized.items.filter((item) =>
      item.type === SyncActionType.MoveLocalFile)).toHaveLength(10);
    expect(finalized.items.filter((item) =>
      item.type === SyncActionType.FolderDeferred)).toHaveLength(1);
    expect(finalized.items.find((item) =>
      item.type === SyncActionType.FolderDeferred)).toMatchObject({
      reason: "reason.identityMove.verificationFailed",
    });
    expect(finalized.contentVerification).toMatchObject({
      candidates: 11,
      downloads: 10,
      skippedDownloads: 1,
    });
  });

  it("derives remote and ancestor file facts from one committed envelope", () => {
    const state = envelope({
      files: [
        { id: "stable", name: "stable.md" },
        { id: "remote-only", name: "remote-only.md", hash: hashB },
      ],
      folderAnchors: [],
      fileAnchors: [fileAnchor("stable", "stable.md")],
      commitSeq: 11,
    });

    const candidate = build({
      state,
      localFiles: [localFile("stable.md", hashB)],
    });

    expect(candidate).toMatchObject({
      version: 2,
      status: "planned",
      scope,
      sourceCommitSeq: 11,
      lastTotalFiles: 1,
    });
    expect(candidate.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.Upload,
        path: "stable.md",
        baseEtag: "etag-stable",
      }),
      expect.objectContaining({
        type: SyncActionType.Download,
        path: "remote-only.md",
        remote: expect.objectContaining({
          driveId: "remote-only",
        }),
      }),
    ]);
  });

  it("expresses a folder rename and incoming anchored file in one action model", () => {
    const state = envelope({
      folders: [
        { id: "text", name: "text" },
        { id: "nested", name: "nested", parentId: "text" },
      ],
      files: [{ id: "report", name: "report.md" }],
      folderAnchors: [
        folderAnchor("text", "text"),
        folderAnchor("nested", "text/nested", "text"),
      ],
      fileAnchors: [fileAnchor("report", "report.md")],
    });
    const localFiles = [
      localFile("text-renamed/nested/report.md"),
    ];
    const before = structuredClone({
      state,
      localFiles,
    });

    const candidate = build({
      state,
      localFiles,
      localFolders: localFolders(
        "text-renamed",
        "text-renamed/nested",
      ),
      localMoveHints: [{
        version: 1,
        scope,
        remoteId: "text",
        fromPath: "text",
        toPath: "text-renamed",
        observedAt: 10,
      }],
    });

    expect(candidate.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.MoveRemoteFolder,
        path: "text-renamed",
        renameFrom: "text",
        folder: expect.objectContaining({ remoteId: "text" }),
      }),
      expect.objectContaining({
        type: SyncActionType.RenameRemote,
        path: "text-renamed/nested/report.md",
        renameFrom: "report.md",
        targetParentRemoteId: "nested",
        remote: expect.objectContaining({ driveId: "report" }),
      }),
    ]);
    expect({ state, localFiles }).toEqual(before);
  });

  it("#41 defers child-file relocations under a folder moved in the same plan", () => {
    const hashOne = "1".repeat(64);
    const hashTwo = "2".repeat(64);
    const state = envelope({
      folders: [{ id: "notes", name: "Notes" }],
      files: [
        { id: "file-a", name: "a.md", parentId: "notes", hash: hashOne },
        { id: "file-b", name: "b.md", parentId: "notes", hash: hashTwo },
      ],
      folderAnchors: [folderAnchor("notes", "Notes")],
      fileAnchors: [
        fileAnchor("file-a", "Notes/a.md", hashOne),
        fileAnchor("file-b", "Notes/b.md", hashTwo),
      ],
    });
    // Only the folder rename is reported as a host hint. The two child
    // renames are paired by their unique content; moving them in the same
    // plan would record the pre-translation source path in their receipts
    // while the folder receipt already reprojects the committed index.
    const candidate = build({
      state,
      localFiles: [
        localFile("Archive/a2.md", hashOne),
        localFile("Archive/b2.md", hashTwo),
      ],
      localFolders: localFolders("Archive"),
      localMoveHints: [{
        version: 1,
        scope,
        remoteId: "notes",
        fromPath: "Notes",
        toPath: "Archive",
        observedAt: 10,
      }],
    });

    expect(candidate.status).toBe("planned");
    expect(candidate.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.MoveRemoteFolder,
        path: "Archive",
        renameFrom: "Notes",
      }),
    ]);
  });

  it("#41 holds a child moved out of a folder moved in the same plan for the next plan", () => {
    const hashOne = "1".repeat(64);
    const hashTwo = "2".repeat(64);
    const state = envelope({
      folders: [
        { id: "notes", name: "Notes" },
        { id: "other", name: "Other" },
      ],
      files: [
        { id: "file-a", name: "a.md", parentId: "notes", hash: hashOne },
        { id: "file-b", name: "b.md", parentId: "notes", hash: hashTwo },
      ],
      folderAnchors: [
        folderAnchor("notes", "Notes"),
        folderAnchor("other", "Other"),
      ],
      fileAnchors: [
        fileAnchor("file-a", "Notes/a.md", hashOne),
        fileAnchor("file-b", "Notes/b.md", hashTwo),
      ],
    });

    const candidate = build({
      state,
      localFiles: [
        localFile("Other/c.md", hashOne),
        localFile("Archive/b2.md", hashTwo),
      ],
      localFolders: localFolders("Archive", "Other"),
      localMoveHints: [{
        version: 1,
        scope,
        remoteId: "notes",
        fromPath: "Notes",
        toPath: "Archive",
        observedAt: 10,
      }],
    });

    expect(candidate.status).toBe("planned");
    expect(candidate.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.MoveRemoteFolder,
        path: "Archive",
        renameFrom: "Notes",
      }),
    ]);
  });

  it("fails closed instead of returning a partial file-only candidate", () => {
    const state = envelope({
      files: [{ id: "remote", name: "remote.md" }],
      folderAnchors: null,
    });

    expect(build({
      state,
      localFiles: [],
    })).toMatchObject({
      status: "rejected",
      rejectionReason: "folder-anchors-uninitialized",
      items: [],
    });
  });

  it("keeps unanchored descendant evidence non-executable and bounded", () => {
    const folders = [
      { id: "obsidian", name: ".obsidian" },
      { id: "plugins", name: "plugins", parentId: "obsidian" },
      { id: "easy-sync", name: "easy-sync", parentId: "plugins" },
    ];
    const files = Array.from({ length: 11 }, (_, index) => ({
      id: `plugin-file-${index}`,
      name: `file-${index}.json`,
      parentId: "easy-sync",
      hash: hashA,
    }));
    const state = envelope({
      folders,
      files,
      folderAnchors: [],
    });
    const candidate = build({
      state,
      localFiles: files.map((file) =>
        localFile(`.obsidian/plugins/easy-sync/${file.name}`)),
      localFolders: localFolders(
        ".obsidian",
        ".obsidian/plugins",
        ".obsidian/plugins/easy-sync",
      ),
    });

    expect(candidate.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.FolderDeferred,
        path: ".obsidian",
      }),
      expect.objectContaining({
        type: SyncActionType.FolderDeferred,
        path: ".obsidian/plugins",
      }),
      expect.objectContaining({
        type: SyncActionType.FolderDeferred,
        path: ".obsidian/plugins/easy-sync",
      }),
    ]);
    expect(candidate.unanchoredDescendantEvidence).toHaveLength(10);
    expect(candidate.unanchoredDescendantEvidence.map((item) => item.path))
      .toEqual(Array.from({ length: 11 }, (_, index) =>
        `.obsidian/plugins/easy-sync/file-${index}.json`)
        .sort((left, right) => left.localeCompare(right))
        .slice(0, 10));
  });

  it("lets theme folder deletions use the ordinary delete-remote chain", () => {
    const folders = [
      { id: "obsidian", name: ".obsidian" },
      { id: "themes", name: "themes", parentId: "obsidian" },
      { id: "primary", name: "Primary", parentId: "themes" },
      { id: "plugins", name: "plugins", parentId: "obsidian" },
      { id: "dataview", name: "dataview", parentId: "plugins" },
    ];
    const state = envelope({
      folders,
      folderAnchors: [
        folderAnchor("obsidian", ".obsidian"),
        folderAnchor("themes", ".obsidian/themes", "obsidian"),
        folderAnchor("primary", ".obsidian/themes/Primary", "themes"),
        folderAnchor("plugins", ".obsidian/plugins", "obsidian"),
        folderAnchor("dataview", ".obsidian/plugins/dataview", "plugins"),
      ],
    });
    const candidate = build({ state, localFiles: [], localFolders: [] });

    const folderDeletes = candidate.items
      .filter((item) => item.type === SyncActionType.DeleteRemoteFolder)
      .map((item) => item.path)
      .sort();
    const deferred = candidate.items
      .filter((item) => item.type === SyncActionType.FolderDeferred)
      .map((item) => item.path)
      .sort();
    expect(folderDeletes).toEqual([
      ".obsidian/themes",
      ".obsidian/themes/Primary",
    ]);
    expect(deferred).toEqual([
      ".obsidian",
      ".obsidian/plugins",
      ".obsidian/plugins/dataview",
    ]);
  });

  it("lets theme folder deletions use the ordinary delete-local chain", () => {
    const folders = [
      { id: "obsidian", name: ".obsidian" },
      { id: "themes", name: "themes", parentId: "obsidian" },
      { id: "plugins", name: "plugins", parentId: "obsidian" },
    ];
    // Both sides of the theme scope were anchored; the remote no longer has
    // the theme folder (deleted on another device) while the local folder
    // still exists. Plugin folders must stay protected in the same shape.
    const state = envelope({
      folders,
      folderAnchors: [
        folderAnchor("obsidian", ".obsidian"),
        folderAnchor("themes", ".obsidian/themes", "obsidian"),
        folderAnchor("primary", ".obsidian/themes/Primary", "themes"),
        folderAnchor("plugins", ".obsidian/plugins", "obsidian"),
        folderAnchor("dataview", ".obsidian/plugins/dataview", "plugins"),
      ],
    });
    const candidate = build({
      state,
      localFiles: [],
      localFolders: localFolders(
        ".obsidian",
        ".obsidian/themes",
        ".obsidian/themes/Primary",
        ".obsidian/plugins",
        ".obsidian/plugins/dataview",
      ),
    });

    const localDeletes = candidate.items
      .filter((item) => item.type === SyncActionType.DeleteLocalFolder)
      .map((item) => item.path)
      .sort();
    const deferred = candidate.items
      .filter((item) => item.type === SyncActionType.FolderDeferred)
      .map((item) => item.path)
      .sort();
    // The themes root still exists remotely (only the theme itself was
    // deleted on another device), so only the anchored theme folder is a
    // delete-local candidate. The plugin folder stays protected.
    expect(localDeletes).toEqual([
      ".obsidian/themes/Primary",
    ]);
    expect(deferred).toEqual([
      ".obsidian/plugins/dataview",
    ]);
  });

  it("applies the file scope before both classification and identity planning", () => {
    const state = envelope({
      files: [{ id: "private", name: "private.md" }],
      folderAnchors: [],
      fileAnchors: [fileAnchor("private", "private.md")],
    });

    const candidate = buildCanonicalPlanCandidateV2({
      envelope: state,
      localFiles: [localFile("excluded/private-renamed.md")],
      localFolders: [],
      localFolderScanComplete: true,
      skippedLarge: [],
      includeFilePath: (path) => !path.startsWith("excluded/")
        && path !== "private.md",
      configDir: ".obsidian",
      automaticDeleteLocalFiles: false,
    });

    expect(candidate.status).toBe("planned");
    expect(candidate.items).toEqual([]);
  });

  it("finalizes equal-content evidence, automatic handling, tokens, and threshold", async () => {
    const equalState = envelope({
      files: [{ id: "equal", name: "equal.md" }],
      folderAnchors: [],
    });
    const equalCandidate = build({
      state: equalState,
      localFiles: [localFile("equal.md")],
    });
    const resolver = async () => {
      throw new Error("metadata equality must not download");
    };

    const equalFinal = await finalizeCanonicalPlanCandidateV2({
      candidate: equalCandidate,
      envelope: equalState,
      vaultName: "Vault",
      accountId: scope.accountId,
      automaticHandlingPolicy: {
        autoDeleteLocalFiles: false,
        mergeNonOverlappingText: true,
      },
      baselineReconstructionIncomplete: false,
      resolveRemoteContentHash: resolver,
    configDir: ".obsidian",
    });

    expect(equalFinal.items).toEqual([]);
    expect(equalFinal.baseUpserts).toEqual([{
      path: "equal.md",
      hash: hashA,
      size: 10,
      eTag: "etag-equal",
    }]);
    expect(equalFinal.contentVerification.results).toEqual([
      expect.objectContaining({
        path: "equal.md",
        outcome: "equal",
        proof: "remoteSha256",
        downloaded: false,
      }),
    ]);

    const deleteState = envelope({
      files: [],
      folderAnchors: [],
      fileAnchors: [fileAnchor("removed", "removed.md")],
    });
    const deleteCandidate = build({
      state: deleteState,
      localFiles: [localFile("removed.md")],
    });
    const deleteFinal = await finalizeCanonicalPlanCandidateV2({
      candidate: deleteCandidate,
      envelope: deleteState,
      vaultName: "Vault",
      accountId: scope.accountId,
      automaticHandlingPolicy: {
        autoDeleteLocalFiles: true,
        mergeNonOverlappingText: true,
      },
      baselineReconstructionIncomplete: false,
      resolveRemoteContentHash: resolver,
    configDir: ".obsidian",
    });

    expect(deleteFinal.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.DeleteLocal,
        path: "removed.md",
      }),
    ]);
    expect(deleteFinal.items[0].decisionToken).toBeUndefined();
    expect(deleteFinal.requiresThresholdConfirmation).toBe(true);
  });

  it("characterizes ordinary remote-only changes below the review threshold", async () => {
    const state = envelope({
      files: [
        { id: "modified", name: "modified.md", hash: hashB },
        { id: "stable-a", name: "stable-a.md" },
        { id: "stable-b", name: "stable-b.md" },
        { id: "stable-c", name: "stable-c.md" },
        { id: "stable-d", name: "stable-d.md" },
      ],
      folderAnchors: [],
      fileAnchors: [
        fileAnchor("modified", "modified.md"),
        fileAnchor("deleted", "deleted.md"),
        fileAnchor("stable-a", "stable-a.md"),
        fileAnchor("stable-b", "stable-b.md"),
        fileAnchor("stable-c", "stable-c.md"),
        fileAnchor("stable-d", "stable-d.md"),
      ],
    });
    const candidate = build({
      state,
      localFiles: [
        localFile("modified.md"),
        localFile("deleted.md"),
        localFile("stable-a.md"),
        localFile("stable-b.md"),
        localFile("stable-c.md"),
        localFile("stable-d.md"),
      ],
    });
    const finalize = (autoDeleteLocalFiles: boolean) =>
      finalizeCanonicalPlanCandidateV2({
        candidate,
        envelope: state,
        vaultName: "Vault",
        accountId: scope.accountId,
        automaticHandlingPolicy: {
          autoDeleteLocalFiles,
          mergeNonOverlappingText: true,
        },
        baselineReconstructionIncomplete: false,
        resolveRemoteContentHash: async () => {
          throw new Error("anchored remote changes must not need a download");
        },
      configDir: ".obsidian",
      });

    const manualDelete = await finalize(false);
    expect(manualDelete.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.Download,
        path: "modified.md",
      }),
      expect.objectContaining({
        type: SyncActionType.ConfirmLocalDelete,
        path: "deleted.md",
      }),
    ]);
    expect(manualDelete.requiresThresholdConfirmation).toBe(false);

    const automaticDelete = await finalize(true);
    expect(automaticDelete.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.Download,
        path: "modified.md",
      }),
      expect.objectContaining({
        type: SyncActionType.DeleteLocal,
        path: "deleted.md",
      }),
    ]);
    // Two executable changes out of six anchors remain below the existing
    // large-change gate.
    expect(automaticDelete.requiresThresholdConfirmation).toBe(false);
  });

  it("binds downloaded difference evidence and the exact V2 ancestor", async () => {
    const state = envelope({
      files: [{ id: "conflict", name: "conflict.md" }],
      folderAnchors: [],
      fileAnchors: [fileAnchor("conflict", "conflict.md")],
    });
    delete state.remoteIndex.itemsById.conflict!.contentHash;
    state.remoteIndex.itemsById.conflict!.eTag = "etag-new";
    const candidate = build({
      state,
      localFiles: [localFile("conflict.md", hashB)],
    });

    const finalized = await finalizeCanonicalPlanCandidateV2({
      candidate,
      envelope: state,
      vaultName: "Vault",
      accountId: scope.accountId,
      automaticHandlingPolicy: {
        autoDeleteLocalFiles: false,
        mergeNonOverlappingText: true,
      },
      baselineReconstructionIncomplete: false,
      resolveRemoteContentHash: async (_item, progress) => {
        expect(progress).toEqual({ current: 1, total: 1 });
        return "c".repeat(64);
      },
    });

    expect(finalized.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.Conflict,
        path: "conflict.md",
        contentComparison: expect.objectContaining({
          result: "different",
          remoteETag: "etag-new",
          remoteHash: "c".repeat(64),
        }),
        decisionToken: expect.objectContaining({
          vaultName: "Vault",
          accountId: scope.accountId,
          scope,
          ancestorHash: hashA,
        }),
      }),
    ]);
    expect(finalized.contentVerification).toMatchObject({
      candidates: 1,
      cachedEvidence: 0,
      downloads: 1,
      skippedDownloads: 0,
    });
  });

  it("rejects finalization against a different envelope revision", async () => {
    const state = envelope({ folderAnchors: [] });
    const candidate = build({ state, localFiles: [] });
    const newer = structuredClone(state);
    newer.meta.commitSeq++;

    await expect(finalizeCanonicalPlanCandidateV2({
      candidate,
      envelope: newer,
      vaultName: "Vault",
      accountId: scope.accountId,
      automaticHandlingPolicy: {
        autoDeleteLocalFiles: false,
        mergeNonOverlappingText: true,
      },
      baselineReconstructionIncomplete: false,
      resolveRemoteContentHash: async () => hashA,
    configDir: ".obsidian",
    })).rejects.toThrow("no longer matches");
  });

  it("seals the exact equal-content base transition at the new commit", async () => {
    const state = envelope({
      files: [{ id: "equal", name: "equal.md" }],
      folderAnchors: [],
      commitSeq: 21,
    });
    const finalized = await finalizeCanonicalPlanCandidateV2({
      candidate: build({
        state,
        localFiles: [localFile("equal.md")],
      }),
      envelope: state,
      vaultName: "Vault",
      accountId: scope.accountId,
      automaticHandlingPolicy: {
        autoDeleteLocalFiles: false,
        mergeNonOverlappingText: true,
      },
      baselineReconstructionIncomplete: false,
      resolveRemoteContentHash: async () => hashA,
    configDir: ".obsidian",
    });
    const committed = upsertBaseStateEnvelopeV2(
      state,
      finalized.baseUpserts,
      22,
    );

    const sealed = sealCanonicalPlanV2({
      finalized,
      sourceEnvelope: state,
      committedEnvelope: committed,
    });

    expect(sealed.sourceCommitSeq).toBe(22);
    expect(sealed.items).toEqual([]);
    expect(sealed.canonicalIdentity).toMatchObject({
      version: 3,
      scope,
      sourceCommitSeq: 22,
    });
    expect(sealed.canonicalReview).toEqual({
      counts: {
        uploads: 0,
        downloads: 0,
        folders: 0,
        deletes: 0,
        conflicts: 0,
        skipped: 0,
      },
      impactCount: 0,
    });
    expect(sealed.canonicalIdentity.digest).toBe(
      canonicalPlanDigestV2({
        items: sealed.items,
        lastTotalFiles: sealed.lastTotalFiles,
        scope,
        sourceCommitSeq: 22,
      }),
    );
  });

  it("seals exact content evidence into the same first unpublished migration candidate", async () => {
    const state = envelope({
      files: [{ id: "equal", name: "equal.md" }],
      folderAnchors: [],
      commitSeq: 1,
    });
    const finalized = await finalizeCanonicalPlanCandidateV2({
      candidate: build({
        state,
        localFiles: [localFile("equal.md")],
      }),
      envelope: state,
      vaultName: "Vault",
      accountId: scope.accountId,
      automaticHandlingPolicy: {
        autoDeleteLocalFiles: false,
        mergeNonOverlappingText: true,
      },
      baselineReconstructionIncomplete: false,
      resolveRemoteContentHash: async () => hashA,
    configDir: ".obsidian",
    });
    const controllerProjection = upsertBaseStateEnvelopeV2(
      state,
      finalized.baseUpserts,
      state.meta.committedAt,
    );
    const unpublishedCandidate = {
      ...controllerProjection,
      meta: { ...state.meta },
    };

    expect(() => sealCanonicalPlanV2({
      finalized,
      sourceEnvelope: state,
      committedEnvelope: unpublishedCandidate,
    })).toThrow("outside its verified base reconciliation");

    const sealed = sealCanonicalPlanV2({
      finalized,
      sourceEnvelope: state,
      committedEnvelope: unpublishedCandidate,
      unpublishedMigrationCandidate: true,
    });

    expect(sealed.sourceCommitSeq).toBe(1);
    expect(sealed.items).toEqual([]);
    expect(sealed.canonicalIdentity).toMatchObject({
      sourceCommitSeq: 1,
      scope,
    });
  });

  it("seals an ancestor attachment only when the state controller reports its exact hash", async () => {
    const state = envelope({
      files: [{ id: "equal", name: "equal.md" }],
      folderAnchors: [],
      commitSeq: 21,
    });
    const finalized = await finalizeCanonicalPlanCandidateV2({
      candidate: build({
        state,
        localFiles: [localFile("equal.md")],
      }),
      envelope: state,
      vaultName: "Vault",
      accountId: scope.accountId,
      automaticHandlingPolicy: {
        autoDeleteLocalFiles: false,
        mergeNonOverlappingText: true,
      },
      baselineReconstructionIncomplete: false,
      resolveRemoteContentHash: async () => hashA,
    configDir: ".obsidian",
    });
    const baseCommitted = upsertBaseStateEnvelopeV2(
      state,
      finalized.baseUpserts,
      22,
    );
    const ancestorHashesByPath = { "equal.md": hashA };
    const committed = attachBaseAncestorHashesV2(
      state,
      baseCommitted,
      finalized.baseUpserts,
      ancestorHashesByPath,
      22,
    );

    expect(() => sealCanonicalPlanV2({
      finalized,
      sourceEnvelope: state,
      committedEnvelope: committed,
    })).toThrow("outside its verified base reconciliation");

    const sealed = sealCanonicalPlanV2({
      finalized,
      sourceEnvelope: state,
      committedEnvelope: committed,
      ancestorHashesByPath,
    });

    expect(sealed.sourceCommitSeq).toBe(22);
    expect(
      committed.anchors.byAnchorId["file:equal"]?.ancestorHash,
    ).toBe(hashA);
  });

  it("rejects unrelated state changes and surviving actions on reconciled paths", async () => {
    const state = envelope({
      files: [{ id: "equal", name: "equal.md" }],
      folderAnchors: [],
    });
    const finalized = await finalizeCanonicalPlanCandidateV2({
      candidate: build({
        state,
        localFiles: [localFile("equal.md")],
      }),
      envelope: state,
      vaultName: "Vault",
      accountId: scope.accountId,
      automaticHandlingPolicy: {
        autoDeleteLocalFiles: false,
        mergeNonOverlappingText: true,
      },
      baselineReconstructionIncomplete: false,
      resolveRemoteContentHash: async () => hashA,
    configDir: ".obsidian",
    });
    const committed = upsertBaseStateEnvelopeV2(
      state,
      finalized.baseUpserts,
      2,
    );
    const unrelated = structuredClone(committed);
    unrelated.meta.commitSeq++;

    expect(() => sealCanonicalPlanV2({
      finalized,
      sourceEnvelope: state,
      committedEnvelope: unrelated,
    })).toThrow("outside its verified base reconciliation");
    expect(() => sealCanonicalPlanV2({
      finalized: {
        ...finalized,
        items: [{
          type: SyncActionType.Upload,
          path: "equal.md",
          local: localFile("equal.md"),
        }],
      },
      sourceEnvelope: state,
      committedEnvelope: committed,
    })).toThrow("still acts on a reconciled path");
  });

  it("orders dependencies and digests every mutation authorization fact", () => {
    const items: SyncPlanItem[] = [
      {
        type: SyncActionType.DeleteRemoteFolder,
        path: "parent/child",
        folder: { remoteId: "child", parentPath: "parent" },
      },
      {
        type: SyncActionType.Upload,
        path: "parent/note.md",
        local: localFile("parent/note.md"),
      },
      {
        type: SyncActionType.CreateRemoteFolder,
        path: "parent",
        folder: { parentRemoteId: scope.filesRootId, parentPath: "" },
      },
      {
        type: SyncActionType.RenameRemote,
        path: "parent/moved.md",
        renameFrom: "old.md",
        targetParentRemoteId: "parent",
        local: localFile("parent/moved.md"),
        remote: {
          path: "old.md",
          driveId: "file",
          parentId: scope.filesRootId,
          size: 10,
          mtime: 1,
          eTag: "etag-file",
          cTag: "ctag-file",
        },
      },
    ];
    const ordered = orderCanonicalPlanItemsV2(items);
    expect(ordered.map((item) => item.type)).toEqual([
      SyncActionType.CreateRemoteFolder,
      SyncActionType.RenameRemote,
      SyncActionType.Upload,
      SyncActionType.DeleteRemoteFolder,
    ]);

    const digest = (planItems: SyncPlanItem[]) => canonicalPlanDigestV2({
      items: planItems,
      lastTotalFiles: 4,
      scope,
      sourceCommitSeq: 7,
    });
    const original = digest(items);
    const renamed = structuredClone(items);
    renamed[3]!.renameFrom = "other.md";
    const changedDrive = structuredClone(items);
    changedDrive[3]!.remote!.driveId = "other-file";
    const changedParent = structuredClone(items);
    changedParent[3]!.targetParentRemoteId = "other-parent";
    expect(new Set([
      original,
      digest(renamed),
      digest(changedDrive),
      digest(changedParent),
    ]).size).toBe(4);

    const reviewedConflict: SyncPlanItem = {
      type: SyncActionType.Conflict,
      path: "conflict.md",
      local: localFile("conflict.md", hashB),
      remote: {
        path: "conflict.md",
        driveId: "conflict",
        parentId: scope.filesRootId,
        size: 10,
        mtime: 1,
        eTag: "etag-conflict",
        cTag: "ctag-conflict",
      },
      decisionToken: {
        version: 1,
        vaultName: "Vault",
        accountId: scope.accountId,
        scope,
        local: { exists: true, hash: hashB, size: 10 },
        remote: {
          exists: true,
          driveId: "conflict",
          eTag: "etag-conflict",
        },
        ancestorHash: hashA,
      },
      contentComparison: {
        version: 1,
        result: "different",
        localHash: hashB,
        localSize: 10,
        remoteDriveId: "conflict",
        remoteETag: "etag-conflict",
        remoteSize: 10,
        remoteHash: "c".repeat(64),
      },
    };
    const reviewedDigest = digest([reviewedConflict]);
    const changedToken = structuredClone(reviewedConflict);
    changedToken.decisionToken!.ancestorHash = null;
    const changedReceipt = structuredClone(reviewedConflict);
    changedReceipt.contentComparison!.remoteHash = "d".repeat(64);
    expect(new Set([
      reviewedDigest,
      digest([changedToken]),
      digest([changedReceipt]),
    ]).size).toBe(3);
  });

  describe("item-fact drift knife (2026-10-09)", () => {
    const digestOf = (planItems: SyncPlanItem[], lastTotalFiles = 4) =>
      canonicalPlanDigestV2({
        items: planItems,
        lastTotalFiles,
        scope,
        sourceCommitSeq: 7,
      });
    const drift = (
      previous: SyncPlanItem[],
      next: SyncPlanItem[],
      options: {
        previousLastTotalFiles?: number;
        nextLastTotalFiles?: number;
        limit?: number;
      } = {},
    ) => describeCanonicalPlanItemFactsDriftV2({
      previousDigest: digestOf(previous, options.previousLastTotalFiles ?? 4),
      nextItems: next,
      nextDigest: digestOf(next, options.nextLastTotalFiles ?? 4),
      ...(options.limit === undefined ? {} : { limit: options.limit }),
    });

    function uploadItem(path: string, hash = hashA): SyncPlanItem {
      return {
        type: SyncActionType.Upload,
        path,
        local: { path, hash, size: 10, mtime: 1, binary: false },
      };
    }

    /** One item carrying every optional fact slot the digest serializes. */
    function guardItem(): SyncPlanItem {
      return {
        type: SyncActionType.Conflict,
        path: "guard/note.md",
        reason: "reason.newFileBothSides",
        local: {
          path: "guard/note.md",
          hash: hashB,
          size: 12,
          mtime: 1,
          binary: false,
        },
        remote: {
          path: "guard/note.md",
          driveId: "guard-drive",
          parentId: "guard-parent",
          size: 12,
          mtime: 1,
          eTag: "etag-guard",
          cTag: "ctag-guard",
          sha256Hash: hashB,
          quickXorHash: "quick-guard",
        },
        folder: {
          remoteId: "guard-folder",
          parentRemoteId: "guard-folder-parent",
          parentPath: "guard",
          remoteETag: "etag-guard-folder",
          parentRemoteETag: "etag-guard-folder-parent",
          sourceParentRemoteId: "guard-source-parent",
        },
        baseEtag: "etag-guard-base",
        renameFrom: "guard/old.md",
        targetParentRemoteId: "guard-target-parent",
        requiresConfirmation: false,
        reviewImpactCount: 3,
        decisionToken: {
          version: 1,
          vaultName: "Vault",
          accountId: scope.accountId,
          scope,
          local: { exists: true, hash: hashB, size: 12 },
          remote: { exists: true, driveId: "guard-drive", eTag: "etag-guard" },
          ancestorHash: hashA,
        },
        contentComparison: {
          version: 1,
          result: "different",
          localHash: hashB,
          localSize: 12,
          remoteDriveId: "guard-drive",
          remoteETag: "etag-guard",
          remoteSize: 12,
          remoteHash: "d".repeat(64),
        },
      };
    }

    it("names the one drifted fact for every item-fact position", () => {
      const base = guardItem();
      const mutations: Array<{
        name: string;
        mutate: (item: SyncPlanItem) => void;
      }> = [
        { name: "type", mutate: (item) => {
          item.type = SyncActionType.Download;
        } },
        { name: "path", mutate: (item) => {
          item.path = "guard/moved.md";
        } },
        { name: "reason", mutate: (item) => {
          item.reason = "reason.other";
        } },
        { name: "local", mutate: (item) => {
          delete item.local;
        } },
        { name: "local.path", mutate: (item) => {
          item.local!.path = "guard/moved.md";
        } },
        { name: "local.hash", mutate: (item) => {
          item.local!.hash = hashA;
        } },
        { name: "local.size", mutate: (item) => {
          item.local!.size = 99;
        } },
        { name: "local.binary", mutate: (item) => {
          item.local!.binary = true;
        } },
        { name: "remote", mutate: (item) => {
          delete item.remote;
        } },
        { name: "remote.path", mutate: (item) => {
          item.remote!.path = "guard/moved.md";
        } },
        { name: "remote.identity", mutate: (item) => {
          item.remote!.driveId = "other-drive";
        } },
        { name: "remote.parentIdentity", mutate: (item) => {
          item.remote!.parentId = "other-parent";
        } },
        { name: "remote.size", mutate: (item) => {
          item.remote!.size = 99;
        } },
        { name: "remote.versionToken", mutate: (item) => {
          item.remote!.eTag = "etag-other";
        } },
        { name: "remote.contentVersionToken", mutate: (item) => {
          item.remote!.cTag = "ctag-other";
        } },
        { name: "remote.strongFingerprint", mutate: (item) => {
          item.remote!.sha256Hash = hashA;
        } },
        { name: "remote.weakFingerprint", mutate: (item) => {
          item.remote!.quickXorHash = "quick-other";
        } },
        { name: "folder", mutate: (item) => {
          delete item.folder;
        } },
        { name: "folder.identity", mutate: (item) => {
          item.folder!.remoteId = "other-folder";
        } },
        { name: "folder.parentIdentity", mutate: (item) => {
          item.folder!.parentRemoteId = "other-parent";
        } },
        { name: "folder.parentPath", mutate: (item) => {
          item.folder!.parentPath = "other";
        } },
        { name: "folder.versionToken", mutate: (item) => {
          item.folder!.remoteETag = "etag-other";
        } },
        { name: "folder.parentVersionToken", mutate: (item) => {
          item.folder!.parentRemoteETag = "etag-other";
        } },
        { name: "folder.sourceParentIdentity", mutate: (item) => {
          item.folder!.sourceParentRemoteId = "other-source";
        } },
        { name: "baseVersionToken", mutate: (item) => {
          item.baseEtag = "etag-other";
        } },
        { name: "renameFrom", mutate: (item) => {
          delete item.renameFrom;
        } },
        { name: "targetParentRemoteId", mutate: (item) => {
          delete item.targetParentRemoteId;
        } },
        { name: "requiresConfirmation", mutate: (item) => {
          item.requiresConfirmation = true;
        } },
        { name: "reviewImpactCount", mutate: (item) => {
          item.reviewImpactCount = 4;
        } },
        { name: "decisionToken", mutate: (item) => {
          delete item.decisionToken;
        } },
        { name: "decisionToken.version", mutate: (item) => {
          (item.decisionToken as { version: number }).version = 2;
        } },
        { name: "decisionToken.vaultName", mutate: (item) => {
          item.decisionToken!.vaultName = "Other";
        } },
        { name: "decisionToken.accountId", mutate: (item) => {
          item.decisionToken!.accountId = "other-account";
        } },
        { name: "decisionToken.scope.accountId", mutate: (item) => {
          item.decisionToken!.scope.accountId = "other-account";
        } },
        { name: "decisionToken.scope.driveId", mutate: (item) => {
          item.decisionToken!.scope.driveId = "other-drive";
        } },
        { name: "decisionToken.scope.vaultFolderId", mutate: (item) => {
          item.decisionToken!.scope.vaultFolderId = "other-vault";
        } },
        { name: "decisionToken.scope.filesRootId", mutate: (item) => {
          item.decisionToken!.scope.filesRootId = "other-root";
        } },
        { name: "decisionToken.local", mutate: (item) => {
          (item.decisionToken as { local: unknown }).local = { exists: false };
        } },
        { name: "decisionToken.remote", mutate: (item) => {
          (item.decisionToken as { remote: unknown }).remote = { exists: false };
        } },
        { name: "decisionToken.ancestorHash", mutate: (item) => {
          item.decisionToken!.ancestorHash = null;
        } },
        { name: "contentComparison", mutate: (item) => {
          delete item.contentComparison;
        } },
        { name: "contentComparison.version", mutate: (item) => {
          (item.contentComparison as { version: number }).version = 2;
        } },
        { name: "contentComparison.result", mutate: (item) => {
          (item.contentComparison as { result: string }).result = "equal";
        } },
        { name: "contentComparison.localHash", mutate: (item) => {
          item.contentComparison!.localHash = hashA;
        } },
        { name: "contentComparison.localSize", mutate: (item) => {
          item.contentComparison!.localSize = 99;
        } },
        { name: "contentComparison.remoteIdentity", mutate: (item) => {
          item.contentComparison!.remoteDriveId = "other-drive";
        } },
        { name: "contentComparison.remoteVersionToken", mutate: (item) => {
          item.contentComparison!.remoteETag = "etag-other";
        } },
        { name: "contentComparison.remoteSize", mutate: (item) => {
          item.contentComparison!.remoteSize = 99;
        } },
        { name: "contentComparison.remoteHash", mutate: (item) => {
          item.contentComparison!.remoteHash = "e".repeat(64);
        } },
        { name: "localOnlyCopyKind", mutate: (item) => {
          (item as { localOnlyCopyKind?: string }).localOnlyCopyKind
            = "edited";
        } },
      ];
      // 14 top-level keys + local 4 / remote 8 / folder 6 / token 10 /
      // comparison 8 nested value paths of the version-3 object shape
      // (重构刀 5b：位置数组→定键对象).
      expect(mutations).toHaveLength(14 + 4 + 8 + 6 + 10 + 8);
      for (const { name, mutate } of mutations) {
        const next = [structuredClone(base)];
        mutate(next[0]!);
        const report = drift([base], next);
        if (name === "type" || name === "path") {
          // The match key is (type,path): an identity change leaves the paired
          // group and appears as one removal plus one addition.
          expect(report, name).toMatchObject({
            available: true,
            changed: 0,
            added: 1,
            removed: 1,
            samplesOmitted: 0,
          });
          expect(report.samples.map((sample) => sample.kind), name)
            .toEqual(["removed", "added"]);
          continue;
        }
        expect(report, name).toMatchObject({
          available: true,
          changed: 1,
          added: 0,
          removed: 0,
          samplesOmitted: 0,
        });
        expect(report.samples, name).toEqual([{
          kind: "changed",
          type: base.type,
          path: base.path,
          fields: [name],
        }]);
      }
    });

    it("separates added from removed items and keeps them out of changed", () => {
      const kept = uploadItem("keep.md");
      const dropped = uploadItem("dropped.md");
      const fresh = uploadItem("fresh.md");
      const report = drift([kept, dropped], [kept, fresh]);

      expect(report).toMatchObject({
        available: true,
        reason: null,
        changed: 0,
        added: 1,
        removed: 1,
        samplesOmitted: 0,
        outsideReviewFields: false,
      });
      expect(report.items).toEqual({ previous: 2, next: 2 });
      expect(report.lastTotalFiles).toEqual({ previous: 4, next: 4 });
      expect(report.samples).toEqual([
        {
          kind: "removed",
          type: SyncActionType.Upload,
          path: "dropped.md",
          fields: [],
        },
        {
          kind: "added",
          type: SyncActionType.Upload,
          path: "fresh.md",
          fields: [],
        },
      ]);
    });

    it("bounds samples at ten by default and reports the omitted rest", () => {
      const before = Array.from(
        { length: 12 },
        (_, index) => uploadItem(`note-${index}.md`),
      );
      const after = before.map((item) => ({
        ...item,
        local: { ...item.local!, hash: hashB },
      }));

      const capped = drift(before, after);
      expect(capped).toMatchObject({ changed: 12, samplesOmitted: 2 });
      expect(capped.samples).toHaveLength(10);
      expect(capped.samples[0]?.path).toBe("note-0.md");

      const explicit = drift(before, after, { limit: 3 });
      expect(explicit).toMatchObject({ changed: 12, samplesOmitted: 9 });
      expect(explicit.samples).toHaveLength(3);
      expect(explicit.samples.map((sample) => sample.path))
        .toEqual(["note-0.md", "note-1.md", "note-2.md"]);
    });

    it("reports the specific drift that the review projection cannot show", () => {
      const base = guardItem();
      const tokenOnly = [structuredClone(base)];
      tokenOnly[0]!.decisionToken!.ancestorHash = null;
      expect(drift([base], tokenOnly)).toMatchObject({
        available: true,
        changed: 1,
        outsideReviewFields: true,
        samples: [{
          kind: "changed",
          path: base.path,
          fields: ["decisionToken.ancestorHash"],
        }],
      });

      const receiptOnly = [structuredClone(base)];
      receiptOnly[0]!.contentComparison!.remoteHash = "e".repeat(64);
      expect(drift([base], receiptOnly)).toMatchObject({
        outsideReviewFields: true,
        samples: [{ fields: ["contentComparison.remoteHash"] }],
      });

      const visibleOnly = [structuredClone(base)];
      visibleOnly[0]!.local!.hash = hashA;
      expect(drift([base], visibleOnly)).toMatchObject({
        outsideReviewFields: false,
        samples: [{ fields: ["local.hash"] }],
      });
    });

    it("never puts fact values into the report", () => {
      const base = guardItem();
      const next = [structuredClone(base)];
      next[0]!.local!.hash = "f".repeat(64);
      next[0]!.remote!.cTag = "ctag-leak-probe";
      const report = drift([base], next);

      expect(report.samples).toEqual([{
        kind: "changed",
        type: base.type,
        path: base.path,
        fields: ["local.hash", "remote.contentVersionToken"],
      }]);
      const serialized = JSON.stringify(report);
      expect(serialized).not.toContain("f".repeat(64));
      expect(serialized).not.toContain("ctag-leak-probe");
    });

    it("reports lastTotalFiles drift on its own", () => {
      const items = [uploadItem("note.md")];
      const report = describeCanonicalPlanItemFactsDriftV2({
        previousDigest: digestOf(items, 4),
        nextItems: items,
        nextDigest: digestOf(items, 9),
      });

      expect(report).toMatchObject({
        available: true,
        changed: 0,
        added: 0,
        removed: 0,
        samplesOmitted: 0,
      });
      expect(report.samples).toEqual([]);
      expect(report.items).toEqual({ previous: 1, next: 1 });
      expect(report.lastTotalFiles).toEqual({ previous: 4, next: 9 });
    });

    it("keeps every failure reason non-throwing on an unreadable digest", () => {
      const items = [uploadItem("note.md")];
      const valid = digestOf(items);
      const next = [uploadItem("note.md")];
      const nextDigest = digestOf(next);
      const failure = {
        available: false,
        items: null,
        lastTotalFiles: null,
        changed: 0,
        added: 0,
        removed: 0,
        samples: [],
        samplesOmitted: 0,
        outsideReviewFields: false,
      };

      expect(describeCanonicalPlanItemFactsDriftV2({
        previousDigest: "not json",
        nextItems: next,
        nextDigest,
      })).toEqual({ ...failure, reason: "unparsable" });
      expect(describeCanonicalPlanItemFactsDriftV2({
        previousDigest: valid,
        nextItems: next,
        nextDigest: "{oops",
      })).toEqual({ ...failure, reason: "unparsable" });
      for (const malformed of [
        JSON.stringify([1, 2, 3]),
        // 刀 5b 后 version 3 缺 scope 仍不合格。
        JSON.stringify({ version: 3, items: [] }),
        // 旧 version 2（位置数组形）摘要：升版后整体降级 shape-mismatch。
        JSON.stringify({
          version: 2,
          sourceCommitSeq: 7,
          scope: ["a", "b", "c"],
          lastTotalFiles: 1,
          items: [],
        }),
        JSON.stringify({
          version: 2,
          sourceCommitSeq: 7,
          scope: ["a", "b", "c", "d"],
          lastTotalFiles: 1,
          items: [["upload", "note.md"]],
        }),
        JSON.stringify({
          version: 2,
          sourceCommitSeq: 7,
          scope: ["a", "b", "c", "d"],
          lastTotalFiles: 1.5,
          items: [],
        }),
        // version 3 但条目仍是旧数组形：键形守卫拒收。
        JSON.stringify({
          version: 3,
          sourceCommitSeq: 7,
          scope: ["a", "b", "c", "d"],
          lastTotalFiles: 1,
          items: [["upload", "note.md"]],
        }),
      ]) {
        expect(describeCanonicalPlanItemFactsDriftV2({
          previousDigest: malformed,
          nextItems: next,
          nextDigest,
        })).toEqual({ ...failure, reason: "shape-mismatch" });
      }
      expect(describeCanonicalPlanItemFactsDriftV2({
        previousDigest: valid,
        nextItems: next,
        nextDigest: digestOf([uploadItem("other.md")]),
      })).toEqual({ ...failure, reason: "sealed-plan-not-reproducible" });
    });
  });

  it("keeps folder/identity array surgery out of SyncExecutor", () => {
    const source = readFileSync(
      new URL("../src/sync/sync-executor.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toContain("appendExecutableV2FolderPlan");
    expect(source).not.toContain("planFolderStateV2(");
    expect(source).not.toContain("planIdentityRenamesV2(");
    expect(source).toContain("buildCanonicalPlanCandidateV2({");
    expect(source).toContain("finalizeCanonicalPlanCandidateV2({");
    expect(source).toContain("sealCanonicalPlanV2({");
  });

  describe("knife-1 verification downloadUrl refresh (2026-09-08)", () => {
    function hashlessConflictState(count: number): SyncStateEnvelopeV2 {
      const files = Array.from({ length: count }, (_, index) => ({
        id: `conflict-${index}`,
        name: `conflict-${index}.md`,
      }));
      const state = envelope({
        files,
        folderAnchors: [],
        fileAnchors: files.map((file) =>
          fileAnchor(file.id, file.name)),
      });
      for (const file of files) {
        delete state.remoteIndex.itemsById[file.id]!.contentHash;
        state.remoteIndex.itemsById[file.id]!.eTag = `etag-new-${file.id}`;
      }
      return state;
    }

    it("batches a single refresh call over exactly the budgeted verification download set before any download", async () => {
      const state = hashlessConflictState(3);
      const candidate = build({
        state,
        localFiles: [
          localFile("conflict-0.md", hashB),
          localFile("conflict-1.md", hashB),
          localFile("conflict-2.md", hashB),
        ],
      });
      const refreshedPaths: string[] = [];
      const resolverSeenUrls: Array<string | undefined> = [];
      const finalized = await finalizeCanonicalPlanCandidateV2({
        candidate,
        envelope: state,
        vaultName: "Vault",
        accountId: scope.accountId,
        automaticHandlingPolicy: {
          autoDeleteLocalFiles: false,
          mergeNonOverlappingText: true,
        },
        baselineReconstructionIncomplete: false,
        refreshVerificationDownloadUrls: async (items) => {
          for (const item of items) {
            refreshedPaths.push(item.path);
            if (item.remote) {
              item.remote.downloadUrl = `https://dl.example/${item.remote.driveId}`;
            }
          }
        },
        resolveRemoteContentHash: async (item) => {
          resolverSeenUrls.push(item.remote?.downloadUrl);
          return "c".repeat(64);
        },
      configDir: ".obsidian",
      });

      expect(refreshedPaths).toEqual([
        "conflict-0.md",
        "conflict-1.md",
        "conflict-2.md",
      ]);
      // Every verification download must reuse the planner-stage refresh URL
      // instead of paying a per-file metadata round trip.
      expect(resolverSeenUrls).toEqual([
        "https://dl.example/conflict-0",
        "https://dl.example/conflict-1",
        "https://dl.example/conflict-2",
      ]);
      expect(finalized.contentVerification).toMatchObject({
        candidates: 3,
        cachedEvidence: 0,
        downloads: 3,
        skippedDownloads: 0,
      });
    });

    it("stays fail-open when the refresh hook throws or fills nothing", async () => {
      const state = hashlessConflictState(2);
      const candidate = build({
        state,
        localFiles: [
          localFile("conflict-0.md", hashB),
          localFile("conflict-1.md", hashB),
        ],
      });
      let downloads = 0;
      const failed = await finalizeCanonicalPlanCandidateV2({
        candidate,
        envelope: state,
        vaultName: "Vault",
        accountId: scope.accountId,
        automaticHandlingPolicy: {
          autoDeleteLocalFiles: false,
          mergeNonOverlappingText: true,
        },
        baselineReconstructionIncomplete: false,
        refreshVerificationDownloadUrls: async () => {
          throw new Error("batch refresh offline");
        },
        resolveRemoteContentHash: async () => {
          downloads++;
          return "c".repeat(64);
        },
      configDir: ".obsidian",
      });
      expect(downloads).toBe(2);
      expect(failed.contentVerification.results.every(
        (item) => item.outcome === "different",
      )).toBe(true);
    });

    it("respects the shared download budget: only budgeted candidates are refreshed", async () => {
      const state = hashlessConflictState(4);
      const candidate = build({
        state,
        localFiles: Array.from({ length: 4 }, (_, index) =>
          localFile(`conflict-${index}.md`, hashB)),
      });
      let budgetSeen = 0;
      await finalizeCanonicalPlanCandidateV2({
        candidate,
        envelope: state,
        vaultName: "Vault",
        accountId: scope.accountId,
        automaticHandlingPolicy: {
          autoDeleteLocalFiles: false,
          mergeNonOverlappingText: true,
        },
        baselineReconstructionIncomplete: false,
        refreshVerificationDownloadUrls: async (items) => {
          budgetSeen += items.length;
        },
        resolveRemoteContentHash: async () => "c".repeat(64),
      configDir: ".obsidian",
      });
      // Four candidates minus zero cached evidence fit inside the ordinary
      // round budget of 10, so the refresh must see all four exactly once.
      expect(budgetSeen).toBe(4);
    });
  });

  describe("knife-2 verification download window (2026-09-08)", () => {
    function hashlessConflictState(count: number): SyncStateEnvelopeV2 {
      const files = Array.from({ length: count }, (_, index) => ({
        id: `conflict-${index}`,
        name: `conflict-${index}.md`,
      }));
      const state = envelope({
        files,
        folderAnchors: [],
        fileAnchors: files.map((file) =>
          fileAnchor(file.id, file.name)),
      });
      for (const file of files) {
        delete state.remoteIndex.itemsById[file.id]!.contentHash;
        state.remoteIndex.itemsById[file.id]!.eTag = `etag-new-${file.id}`;
      }
      return state;
    }

    function buildState(count: number) {
      const state = hashlessConflictState(count);
      const candidate = build({
        state,
        localFiles: Array.from({ length: count }, (_, index) =>
          localFile(`conflict-${index}.md`, hashB)),
      });
      return { state, candidate };
    }

    it("overlaps verification content downloads inside a bounded window without changing any outcome", async () => {
      const { state, candidate } = buildState(3);
      let inFlight = 0;
      let peakInFlight = 0;
      const resolver = async (_item: SyncPlanItem, _progress: {
        current: number;
        total: number;
      }): Promise<string> => {
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 20));
        inFlight--;
        return "c".repeat(64);
      };
      const serial = await finalizeCanonicalPlanCandidateV2({
        candidate,
        envelope: state,
        vaultName: "Vault",
        accountId: scope.accountId,
        automaticHandlingPolicy: {
          autoDeleteLocalFiles: false,
          mergeNonOverlappingText: true,
        },
        baselineReconstructionIncomplete: false,
        resolveRemoteContentHash: resolver,
      configDir: ".obsidian",
      });
      expect(peakInFlight).toBe(1);

      peakInFlight = 0;
      const windowed = await finalizeCanonicalPlanCandidateV2({
        candidate,
        envelope: state,
        vaultName: "Vault",
        accountId: scope.accountId,
        automaticHandlingPolicy: {
          autoDeleteLocalFiles: false,
          mergeNonOverlappingText: true,
        },
        baselineReconstructionIncomplete: false,
        verificationDownloadWindow: {
          maxFiles: 2,
          maxBytes: 1024 * 1024 * 64,
        },
        resolveRemoteContentHash: resolver,
      configDir: ".obsidian",
      });
      expect(peakInFlight).toBe(2);

      // Windows must not change any observable outcome: identical items,
      // base upserts, receipts, and verification results in the same order.
      expect(windowed.items).toEqual(serial.items);
      expect(windowed.baseUpserts).toEqual(serial.baseUpserts);
      expect(windowed.contentVerification).toEqual(
        serial.contentVerification,
      );
    });

    it("keeps per-item failure isolation inside a window", async () => {
      const { state, candidate } = buildState(3);
      const resolver = async (item: SyncPlanItem): Promise<string> => {
        if (item.path === "conflict-1.md") {
          throw new Error("offline for one candidate");
        }
        return "c".repeat(64);
      };
      const serial = await finalizeCanonicalPlanCandidateV2({
        candidate,
        envelope: state,
        vaultName: "Vault",
        accountId: scope.accountId,
        automaticHandlingPolicy: {
          autoDeleteLocalFiles: false,
          mergeNonOverlappingText: true,
        },
        baselineReconstructionIncomplete: false,
        resolveRemoteContentHash: resolver,
      configDir: ".obsidian",
      });
      const windowed = await finalizeCanonicalPlanCandidateV2({
        candidate,
        envelope: state,
        vaultName: "Vault",
        accountId: scope.accountId,
        automaticHandlingPolicy: {
          autoDeleteLocalFiles: false,
          mergeNonOverlappingText: true,
        },
        baselineReconstructionIncomplete: false,
        verificationDownloadWindow: {
          maxFiles: 2,
          maxBytes: 1024 * 1024 * 64,
        },
        resolveRemoteContentHash: resolver,
      configDir: ".obsidian",
      });
      expect(windowed.items).toEqual(serial.items);
      expect(windowed.contentVerification.results).toEqual(
        serial.contentVerification.results,
      );
      expect(windowed.contentVerification.results).toContainEqual(
        expect.objectContaining({
          path: "conflict-1.md",
          outcome: "failed",
        }),
      );
    });

    it("keeps the shared download budget under a window", async () => {
      const { state, candidate } = buildState(11);
      let downloads = 0;
      const finalize = (windowed: boolean) =>
        finalizeCanonicalPlanCandidateV2({
          candidate,
          envelope: state,
          vaultName: "Vault",
          accountId: scope.accountId,
          automaticHandlingPolicy: {
            autoDeleteLocalFiles: false,
            mergeNonOverlappingText: true,
          },
          baselineReconstructionIncomplete: false,
          verificationDownloadWindow: windowed
            ? { maxFiles: 4, maxBytes: 1024 * 1024 * 64 }
            : undefined,
          resolveRemoteContentHash: async () => {
            downloads++;
            return "c".repeat(64);
          },
        configDir: ".obsidian",
        });
      const serial = await finalize(false);
      expect(downloads).toBe(10);
      downloads = 0;
      const windowed = await finalize(true);
      expect(downloads).toBe(10);
      expect(windowed.items).toEqual(serial.items);
      expect(windowed.baseUpserts).toEqual(serial.baseUpserts);
      expect(windowed.contentVerification).toEqual(serial.contentVerification);
    });

    it("adversarial: the byte budget alone degrades oversized windows to serial", async () => {
      const { state, candidate } = buildState(3);
      let inFlight = 0;
      let peakInFlight = 0;
      const resolver = async () => {
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight--;
        return "c".repeat(64);
      };
      const windowed = await finalizeCanonicalPlanCandidateV2({
        candidate,
        envelope: state,
        vaultName: "Vault",
        accountId: scope.accountId,
        automaticHandlingPolicy: {
          autoDeleteLocalFiles: false,
          mergeNonOverlappingText: true,
        },
        baselineReconstructionIncomplete: false,
        // maxFiles allows batching, but every non-first member overflows the
        // tiny byte budget: the window must degrade per-file (peak 1) and
        // still produce the exact serial outcome.
        verificationDownloadWindow: {
          maxFiles: 100,
          maxBytes: 1,
        },
        resolveRemoteContentHash: resolver,
        configDir: ".obsidian",
      });
      expect(peakInFlight).toBe(1);
      expect(windowed.contentVerification.results).toHaveLength(3);
    });

    it("adversarial: prefetch progress stays monotonic across window flushes", async () => {
      const { state, candidate } = buildState(5);
      const seen: number[] = [];
      const resolver = async (
        _item: SyncPlanItem,
        progress: { current: number; total: number },
      ): Promise<string> => {
        seen.push(progress.current);
        expect(progress.current).toBeLessThanOrEqual(progress.total);
        expect(progress.total).toBeGreaterThanOrEqual(1);
        return "c".repeat(64);
      };
      const windowed = await finalizeCanonicalPlanCandidateV2({
        candidate,
        envelope: state,
        vaultName: "Vault",
        accountId: scope.accountId,
        automaticHandlingPolicy: {
          autoDeleteLocalFiles: false,
          mergeNonOverlappingText: true,
        },
        baselineReconstructionIncomplete: false,
        verificationDownloadWindow: {
          maxFiles: 2,
          maxBytes: 1024 * 1024 * 64,
        },
        resolveRemoteContentHash: resolver,
        configDir: ".obsidian",
      });
      // Progress must never reset at a flush boundary (a stale per-window
      // counter would emit e.g. 1,2,1,2 — red side of this adversarial test).
      let previous = 0;
      for (const current of seen) {
        expect(current).toBeGreaterThan(previous);
        previous = current;
      }
      expect(seen.length).toBeGreaterThan(1);
      expect(windowed.contentVerification.results).toHaveLength(seen.length);
    });

    it("adversarial: an offline refresh hook stays fail-open under a download window", async () => {
      const { state, candidate } = buildState(3);
      let inFlight = 0;
      let peakInFlight = 0;
      const windowed = await finalizeCanonicalPlanCandidateV2({
        candidate,
        envelope: state,
        vaultName: "Vault",
        accountId: scope.accountId,
        automaticHandlingPolicy: {
          autoDeleteLocalFiles: false,
          mergeNonOverlappingText: true,
        },
        baselineReconstructionIncomplete: false,
        refreshVerificationDownloadUrls: async () => {
          throw new Error("batch refresh offline");
        },
        verificationDownloadWindow: {
          maxFiles: 2,
          maxBytes: 1024 * 1024 * 64,
        },
        resolveRemoteContentHash: async () => {
          inFlight++;
          peakInFlight = Math.max(peakInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 10));
          inFlight--;
          return "c".repeat(64);
        },
        configDir: ".obsidian",
      });
      // Hook fail-open and window overlap are independent contracts: the
      // offline hook must not disable the window (still peak 2), and the
      // verification outcome must stay complete with no failed rows.
      expect(peakInFlight).toBe(2);
      expect(windowed.contentVerification.results).toHaveLength(3);
      expect(windowed.contentVerification.results.every(
        (item) => item.outcome !== "failed",
      )).toBe(true);
    });
  });
});

describe("canonical plan large-file gate wiring", () => {
  it("forwards the device size threshold into the file decision facts", () => {
    const source = readFileSync("src/sync/canonical-plan-v2.ts", "utf8");
    expect(source).toContain("maxFileSizeBytes: input.maxFileSizeBytes,");
  });

  it("threads the scanner threshold and installed plugin folder at every canonical facts build site", () => {
    const source = readFileSync("src/sync/sync-executor.ts", "utf8");
    const fields = [
      "maxFileSizeBytes: this.scanner.getMaxFileSize?.(),",
      // The size gate exempts EasySync's own bundle, so the installed folder
      // must reach every planner build site alongside the threshold.
      "ownPluginDir: this.scanner.ownPluginDir,",
    ];

    for (const field of fields) {
      // 保留原并集断言（任一处接线），逐点断言见下。
      expect(source).toContain(field);

      // 收窄取证：原断言是文件级并集，七处接线里删掉任意一处仍绿。
      // 逐点钉＝要求字段落在该 builder 调用的对象字面量内，缺一处即红。
      const pinSite = (builder: string, terminator: string, from = 0): number => {
        const start = source.indexOf(builder, from);
        expect(start, `missing canonical facts build site: ${builder}`).toBeGreaterThan(-1);
        const end = source.indexOf(terminator, start + builder.length);
        expect(end, `missing call terminator after: ${builder}`).toBeGreaterThan(start);
        expect(
          source.slice(start, end),
          `scanner fact not threaded at: ${builder}`,
        ).toContain(field);
        return end;
      };

      // 1. 失效身份解析快照（buildCurrentStaleIdentityResolutionReview）。
      pinSite(
        "    const snapshot = buildStaleIdentityResolutionSnapshotV1(",
        "\n    );",
      );
      // 2. V2 计划重建闭包（runStep13PrepareCanonicalPlanCandidate）。
      pinSite(
        "      const candidate = await buildCanonicalPlanCandidateAsyncV2({",
        "\n      }, this.yieldPlanningTurn);",
      );
      // 3. 迁移候选状态（同一方法内的第二个构建点）。
      pinSite(
        "      canonicalPlanCandidate = await buildCanonicalPlanCandidateFromStateAsyncV2({",
        "\n      }, this.yieldPlanningTurn);",
      );
      // 4／5. 两条 V2 恢复路径各自从已提交信封重建计划。
      const corruptStateSite = pinSite(
        "    let canonical = buildCanonicalPlanCandidateV2({",
        "\n    });",
      );
      pinSite(
        "    let canonical = buildCanonicalPlanCandidateV2({",
        "\n    });",
        corruptStateSite,
      );
      // 6. 文件夹移动续跑候选（continuationCandidate）；本处原先漏接线，
      // 逐点钉后补上，续跑轮与普通轮共用同一大文件下载门。
      pinSite(
        "      ? buildCanonicalPlanCandidateV2({",
        "\n        })",
      );

      // 7. 同内容顶替退役的预计划核验（settleProvablyReplacedFileIdentities）：
      // 选择器的快照构建同样要继承设备大文件门。
      pinSite(
        "        await selectNextProvablyReplacedIdentityRetirementV2({",
        "\n        });",
      );

      // 8. 新建父目录的同轮拓扑续跑候选（continueStagedTopologyRoots）：
      // 与单夹续跑共用同一设备大文件门。
      pinSite(
        "      let candidate = buildCanonicalPlanCandidateV2({",
        "\n      });",
      );

      // 数量钉住：防止新增接线点只改标题不补断言，或某处字段被别名绕开。
      expect(source.split(field)).toHaveLength(9);
    }
  });

  it("threads the self-sync ordering hook into every finalize call site", () => {
    const source = readFileSync("src/sync/sync-executor.ts", "utf8");
    const marker = "finalizeCanonicalPlanCandidateV2({";
    const sites = source.split(marker).length - 1;
    expect(sites).toBe(6);
    let from = 0;
    for (let index = 0; index < sites; index += 1) {
      const start = source.indexOf(marker, from);
      const next = source.indexOf(marker, start + marker.length);
      const end = next === -1 ? source.length : next;
      expect(
        source.slice(start, end),
        `self-sync ordering hook missing at finalize site ${index + 1}`,
      ).toContain("resolveSelfSyncBundleConflict");
      from = start + marker.length;
    }
  });
});

describe("local delete decisions sealed into the plan (S4)", () => {
  async function finalizedPlan(input: {
    deleted: string[];
    stable?: string[];
  }) {
    const stable = input.stable ?? [];
    const state = envelope({
      files: stable.map((path, index) => ({
        id: `stable-${index}`,
        name: path,
        hash: hashA,
        size: 10,
      })),
      folderAnchors: [],
      fileAnchors: [
        ...input.deleted.map((path, index) =>
          fileAnchor(`deleted-${index}`, path)),
        ...stable.map((path, index) => fileAnchor(`stable-${index}`, path)),
      ],
    });
    const localFiles = [
      ...input.deleted.map((path) => localFile(path)),
      ...stable.map((path) => localFile(path)),
    ];
    const candidate = build({ state, localFiles });
    const finalized = await finalizeCanonicalPlanCandidateV2({
      candidate,
      envelope: state,
      vaultName: "Vault",
      accountId: scope.accountId,
      automaticHandlingPolicy: {
        autoDeleteLocalFiles: false,
        mergeNonOverlappingText: true,
      },
      baselineReconstructionIncomplete: false,
      resolveRemoteContentHash: async () => {
        throw new Error("no download expected");
      },
      configDir: ".obsidian",
    });
    return { state, finalized, localFiles };
  }

  function decisionFor(
    finalized: Awaited<ReturnType<typeof finalizedPlan>>["finalized"],
    paths: string[],
    hashes?: Map<string, string>,
  ): LocalDeleteDecisionV1 {
    const resolved = paths.map((path) => {
      const item = finalized.items.find((candidate) => candidate.path === path);
      expect(item?.decisionToken).toBeDefined();
      return hashes?.get(path)
        ?? localDeleteDecisionPathHash(item!.decisionToken!, path);
    });
    return {
      token: "local-delete:test",
      paths: [...paths],
      planDigest: serializeLocalDeleteDecisionHashes(resolved),
      createdAt: 1,
    };
  }

  function seal(
    state: SyncStateEnvelopeV2,
    finalized: Awaited<ReturnType<typeof finalizedPlan>>["finalized"],
    decisions: LocalDeleteDecisionV1[],
    localPathsPresent: ReadonlySet<string>,
  ) {
    return sealCanonicalPlanV2({
      finalized,
      sourceEnvelope: state,
      committedEnvelope: state,
      localDeleteDecisions: decisions,
      localPathsPresent,
    });
  }

  it("keeps the confirmation row when no decision exists", async () => {
    const { state, finalized, localFiles } = await finalizedPlan({
      deleted: ["gone.md"],
      stable: ["a.md", "b.md", "c.md"],
    });
    const sealed = seal(
      state,
      finalized,
      [],
      new Set(localFiles.map((entry) => entry.path)),
    );
    expect(sealed.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.ConfirmLocalDelete,
        path: "gone.md",
      }),
    ]);
    expect(sealed.appliedLocalDeleteDecisions).toEqual([]);
    expect(sealed.canonicalIdentity.digest)
      .toBe(sealed.preDecisionIdentity?.digest);
  });

  it("converts a matching row to DeleteLocal and keeps D0 for the review composition", async () => {
    const { state, finalized, localFiles } = await finalizedPlan({
      deleted: ["gone.md"],
      stable: ["a.md", "b.md", "c.md"],
    });
    const sealed = seal(
      state,
      finalized,
      [decisionFor(finalized, ["gone.md"])],
      new Set(localFiles.map((entry) => entry.path)),
    );
    expect(sealed.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.DeleteLocal,
        path: "gone.md",
      }),
    ]);
    expect(sealed.appliedLocalDeleteDecisions).toEqual([
      { kind: "file", token: "local-delete:test", path: "gone.md" },
    ]);
    expect(sealed.preDecisionIdentity?.digest)
      .not.toBe(sealed.canonicalIdentity.digest);
    expect(sealed.requiresThresholdConfirmation).toBe(false);
  });

  it("does not consume a matching-looking row when the recorded fact hash differs", async () => {
    const { state, finalized, localFiles } = await finalizedPlan({
      deleted: ["gone.md"],
    });
    const wrong = decisionFor(
      finalized,
      ["gone.md"],
      new Map([["gone.md", "0".repeat(16)]]),
    );
    const sealed = seal(
      state,
      finalized,
      [wrong],
      new Set(localFiles.map((entry) => entry.path)),
    );
    expect(sealed.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.ConfirmLocalDelete,
        path: "gone.md",
      }),
    ]);
    expect(sealed.appliedLocalDeleteDecisions).toEqual([]);
    expect(sealed.localDeleteDecisionReport?.rejected).toEqual([
      expect.objectContaining({
        path: "gone.md",
        reason: "path facts changed since confirmation",
      }),
    ]);
    expect(sealed.canonicalIdentity.digest)
      .toBe(sealed.preDecisionIdentity?.digest);
  });

  it("applies the matching path of a record and keeps the stale sibling for confirmation", async () => {
    const { state, finalized, localFiles } = await finalizedPlan({
      deleted: ["a.md", "b.md"],
    });
    const hashes = new Map<string, string>([
      ["a.md", localDeleteDecisionPathHash(
        finalized.items.find((item) => item.path === "a.md")!.decisionToken!,
        "a.md",
      )],
      ["b.md", "f".repeat(16)],
    ]);
    const sealed = seal(
      state,
      finalized,
      [decisionFor(finalized, ["a.md", "b.md"], hashes)],
      new Set(localFiles.map((entry) => entry.path)),
    );
    expect(sealed.items).toHaveLength(2);
    expect(sealed.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: SyncActionType.DeleteLocal, path: "a.md" }),
      expect.objectContaining({ type: SyncActionType.ConfirmLocalDelete, path: "b.md" }),
    ]));
    expect(sealed.appliedLocalDeleteDecisions).toEqual([
      { kind: "file", token: "local-delete:test", path: "a.md" },
    ]);
    expect(sealed.localDeleteDecisionReport?.rejected).toEqual([
      expect.objectContaining({ path: "b.md" }),
    ]);
    expect(sealed.localDeleteDecisionReport?.nextDecisions[0].paths)
      .toEqual(["a.md", "b.md"]);
  });

  it("recovers after a crash: drops a checkpoint-settled path only when both sides are absent and still applies the residual row", async () => {
    const { state, finalized, localFiles } = await finalizedPlan({
      deleted: ["a.md"],
    });
    const aHash = localDeleteDecisionPathHash(
      finalized.items.find((item) => item.path === "a.md")!.decisionToken!,
      "a.md",
    );
    const sealed = seal(
      state,
      finalized,
      [{
        token: "local-delete:test",
        paths: ["a.md", "b.md"],
        planDigest: serializeLocalDeleteDecisionHashes([
          aHash,
          "0".repeat(16),
        ]),
        createdAt: 1,
      }],
      new Set(localFiles.map((entry) => entry.path)),
    );
    expect(sealed.appliedLocalDeleteDecisions).toEqual([
      { kind: "file", token: "local-delete:test", path: "a.md" },
    ]);
    expect(sealed.localDeleteDecisionReport?.pruned).toEqual([
      expect.objectContaining({
        path: "b.md",
        reason: "path is already absent locally and remotely",
      }),
    ]);
    expect(sealed.localDeleteDecisionReport?.nextDecisions[0].paths)
      .toEqual(["a.md"]);
  });

  it("seals a folder confirmation row into the same plan with the confirmation cleared", async () => {
    const state = envelope({
      folders: [],
      folderAnchors: [
        folderAnchor("themes", "themes"),
        folderAnchor("primary", "themes/Primary", "themes"),
      ],
    });
    const candidate = build({
      state,
      localFiles: [],
      localFolders: localFolders("themes", "themes/Primary"),
    });
    const finalized = await finalizeCanonicalPlanCandidateV2({
      candidate,
      envelope: state,
      vaultName: "Vault",
      accountId: scope.accountId,
      automaticHandlingPolicy: {
        autoDeleteLocalFiles: false,
        mergeNonOverlappingText: true,
      },
      baselineReconstructionIncomplete: false,
      resolveRemoteContentHash: async () => {
        throw new Error("no download expected");
      },
      configDir: ".obsidian",
    });
    const folderRow = finalized.items.find((item) =>
      item.type === SyncActionType.DeleteLocalFolder
      && item.requiresConfirmation === true);
    expect(folderRow).toBeDefined();
    const decisionScope = {
      vaultName: "Vault",
      accountId: scope.accountId,
      scope,
    };
    const hash = localFolderDeleteDecisionPathHash(
      folderRow!,
      decisionScope,
    );
    expect(hash).not.toBeNull();
    const sealed = sealCanonicalPlanV2({
      finalized,
      sourceEnvelope: state,
      committedEnvelope: state,
      localDeleteDecisions: [{
        kind: "folder",
        token: localFolderDeleteDecisionRecordToken(decisionScope),
        paths: [folderRow!.path],
        planDigest: serializeLocalDeleteDecisionHashes([hash!]),
        createdAt: 1,
      }],
      localPathsPresent: new Set(),
      localFolderPathsPresent: new Set(["themes", "themes/Primary"]),
      decisionScope,
    });
    expect(sealed.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: SyncActionType.DeleteLocalFolder,
        path: folderRow!.path,
        requiresConfirmation: false,
      }),
    ]));
    expect(sealed.appliedLocalDeleteDecisions).toEqual([{
      kind: "folder",
      token: localFolderDeleteDecisionRecordToken(decisionScope),
      path: folderRow!.path,
    }]);
  });

  it("counts converted deletes in the 50% gate while keeping the pre-decision gate", async () => {
    const { state, finalized, localFiles } = await finalizedPlan({
      deleted: ["a.md", "b.md"],
    });
    const sealed = seal(
      state,
      finalized,
      [decisionFor(finalized, ["a.md", "b.md"])],
      new Set(localFiles.map((entry) => entry.path)),
    );
    expect(sealed.preDecisionRequiresThresholdConfirmation).toBe(false);
    expect(sealed.requiresThresholdConfirmation).toBe(true);
  });
});

describe("sibling deferral locality", () => {
  it("keeps an unrelated new file in the same parent when a sibling identity move is deferred", () => {
    const state = envelope({
      folders: [
        { id: "proj", name: "Projects" },
        { id: "alpha", name: "Alpha", parentId: "proj" },
        { id: "gamma", name: "Gamma", parentId: "proj" },
        { id: "delta", name: "Delta", parentId: "proj" },
        { id: "archive", name: "Archive" },
      ],
      files: [
        { id: "c", name: "note-c.md", parentId: "gamma", hash: "c".repeat(64), cTag: "c2" },
        { id: "r", name: "Root.md", hash: hashA, cTag: "r2" },
        { id: "occupant", name: "root-moved.md", parentId: "archive", hash: "c".repeat(64) },
      ],
      folderAnchors: [
        folderAnchor("proj", "Projects"),
        folderAnchor("alpha", "Projects/Alpha", "proj"),
        folderAnchor("gamma", "Projects/Gamma", "proj"),
        folderAnchor("delta", "Projects/Delta", "proj"),
        folderAnchor("archive", "Archive"),
      ],
      fileAnchors: [
        fileAnchor("c", "Projects/Gamma/note-c.md", hashA, 10, "c1"),
        fileAnchor("r", "Root.md", hashA, 10, "r1"),
      ],
    });
    const candidate = build({
      state,
      localFiles: [
        localFile("Projects/Alpha/note-c2.md", hashB, 11),
        localFile("Archive/root-moved.md", hashA, 10),
        localFile("Projects/Delta/note-d.md", "d".repeat(64), 8),
      ],
      localFolders: localFolders(
        "Projects",
        "Projects/Alpha",
        "Projects/Gamma",
        "Projects/Delta",
        "Archive",
      ),
      localFileMoveHints: [
        {
          version: 1,
          scope,
          remoteId: "c",
          fromPath: "Projects/Gamma/note-c.md",
          toPath: "Projects/Alpha/note-c2.md",
          observedAt: 2,
        },
        {
          version: 1,
          scope,
          remoteId: "r",
          fromPath: "Root.md",
          toPath: "Archive/root-moved.md",
          observedAt: 2,
        },
      ],
    });

    expect(candidate.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: SyncActionType.Upload,
        path: "Projects/Delta/note-d.md",
      }),
      expect.objectContaining({
        type: SyncActionType.FolderDeferred,
        path: "Projects/Gamma/note-c.md",
        reason: "reason.identityMove.contentChanged",
      }),
      expect.objectContaining({
        type: SyncActionType.FolderDeferred,
        path: "Archive/root-moved.md",
        reason: "reason.identityMove.remoteTargetOccupied",
      }),
    ]));
    expect(candidate.items.filter((item) =>
      isAtOrBelowPath(item.path, "Projects/Delta"))).toEqual([
      expect.objectContaining({
        type: SyncActionType.Upload,
        path: "Projects/Delta/note-d.md",
      }),
    ]);
  });

  it("holds a new parent's moved subtrees for the same-run topology continuation", () => {
    const state = envelope({
      folders: [
        { id: "alpha", name: "Alpha" },
        { id: "beta", name: "Beta" },
      ],
      files: [
        { id: "alpha-note", name: "note.md", parentId: "alpha" },
        { id: "beta-note", name: "note.md", parentId: "beta" },
      ],
      folderAnchors: [
        folderAnchor("alpha", "Alpha"),
        folderAnchor("beta", "Beta"),
      ],
      fileAnchors: [
        fileAnchor("alpha-note", "Alpha/note.md"),
        fileAnchor("beta-note", "Beta/note.md"),
      ],
    });

    const candidate = build({
      state,
      localFiles: [
        localFile("00_系统/Alpha/note.md"),
        localFile("00_系统/Beta/note.md"),
      ],
      localFolders: localFolders("00_系统", "00_系统/Alpha", "00_系统/Beta"),
      localMoveHints: [
        {
          version: 1,
          scope,
          remoteId: "alpha",
          fromPath: "Alpha",
          toPath: "00_系统/Alpha",
          observedAt: 10,
        },
        {
          version: 1,
          scope,
          remoteId: "beta",
          fromPath: "Beta",
          toPath: "00_系统/Beta",
          observedAt: 11,
        },
      ],
    });

    expect(candidate.status).toBe("planned");
    expect(candidate.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.CreateRemoteFolder,
        path: "00_系统",
        reviewImpactCount: 5,
      }),
    ]);
    expect(candidate.folderPlan.items).toEqual([
      expect.objectContaining({
        type: "create-remote",
        path: "00_系统",
        carriesMovedSubtree: true,
      }),
    ]);
    expect(candidate.items.some((item) =>
      item.type === SyncActionType.Upload
      || item.type === SyncActionType.Conflict
      || item.type === SyncActionType.DeleteRemote)).toBe(false);
  });

  it("does not claim a new parent as a moved subtree without a local move hint", () => {
    const state = envelope({
      folders: [{ id: "alpha", name: "Alpha" }],
      files: [{ id: "alpha-note", name: "note.md", parentId: "alpha" }],
      folderAnchors: [folderAnchor("alpha", "Alpha")],
      fileAnchors: [fileAnchor("alpha-note", "Alpha/note.md")],
    });

    const candidate = build({
      state,
      localFiles: [localFile("00_系统/Alpha/note.md")],
      localFolders: localFolders("00_系统", "00_系统/Alpha"),
    });

    expect(candidate.status).toBe("planned");
    expect(candidate.folderPlan.items).toEqual([
      expect.objectContaining({
        type: "create-remote",
        path: "00_系统",
      }),
    ]);
    expect(candidate.folderPlan.items[0]).not.toHaveProperty(
      "carriesMovedSubtree",
    );
  });
});

describe("released files follow cloud moves without downloading", () => {
  it("does not download a released file whose cloud identity changed path", () => {
    const state = envelope({
      files: [{ id: "file-a", name: "renamed.md" }],
      folderAnchors: [],
      fileAnchors: [fileAnchor("file-a", "report.md")],
    });

    const candidate = build({
      state,
      localFiles: [],
      cloudOnlyPaths: ["report.md"],
      cloudOnlyRemoteIds: ["file-a"],
    });

    expect(candidate.status).toBe("planned");
    expect(candidate.items).toEqual([]);
  });

  it("stays inert after the release record catches up before the file anchor", () => {
    const state = envelope({
      files: [{ id: "file-a", name: "renamed.md" }],
      folderAnchors: [],
      fileAnchors: [fileAnchor("file-a", "report.md")],
    });

    const candidate = build({
      state,
      localFiles: [],
      // The persisted record moved, while the committed file anchor still
      // belongs to the old path. The stable id covers both spellings.
      cloudOnlyPaths: ["renamed.md"],
      cloudOnlyRemoteIds: ["file-a"],
    });

    expect(candidate.status).toBe("planned");
    expect(candidate.items).toEqual([]);
  });

  it("downloads the same remote move when the file is not released (negative control)", () => {
    const state = envelope({
      files: [{ id: "file-a", name: "renamed.md" }],
      folderAnchors: [],
      fileAnchors: [fileAnchor("file-a", "report.md")],
    });

    const candidate = build({ state, localFiles: [] });

    expect(candidate.status).toBe("planned");
    expect(candidate.items.map((item) => [item.type, item.path])).toEqual([
      [SyncActionType.Download, "renamed.md"],
    ]);
  });

  it("keeps a real conflict when a local file already occupies the cloud destination", () => {
    const state = envelope({
      files: [{ id: "file-a", name: "renamed.md" }],
      folderAnchors: [],
      fileAnchors: [fileAnchor("file-a", "report.md")],
    });

    const candidate = build({
      state,
      localFiles: [localFile("renamed.md", "b".repeat(64))],
      cloudOnlyPaths: ["report.md"],
      cloudOnlyRemoteIds: ["file-a"],
    });

    expect(candidate.status).toBe("planned");
    expect(candidate.items).toContainEqual(expect.objectContaining({
      type: SyncActionType.Conflict,
      path: "renamed.md",
    }));
  });

  it("keeps the local collision when the released cloud destination differs only by spelling case", () => {
    const state = envelope({
      files: [{ id: "file-a", name: "report.md" }],
      folderAnchors: [],
      fileAnchors: [fileAnchor("file-a", "Report.md")],
    });

    const candidate = build({
      state,
      localFiles: [localFile("REPORT.md", "b".repeat(64))],
      cloudOnlyPaths: ["Report.md"],
      cloudOnlyRemoteIds: ["file-a"],
    });

    expect(candidate.status).toBe("planned");
    expect(candidate.items.map((item) => item.type)).not.toContain(
      SyncActionType.Upload,
    );
    expect(candidate.items.map((item) => item.type)).not.toContain(
      SyncActionType.Download,
    );
  });

  it("moves the local folder shell when the cloud renamed a wholly released folder", () => {
    const state = envelope({
      folders: [{ id: "notes", name: "Archive" }],
      files: [{ id: "file-a", name: "a.md", parentId: "notes" }],
      folderAnchors: [folderAnchor("notes", "Notes")],
      fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
    });

    const candidate = build({
      state,
      localFiles: [],
      localFolders: localFolders("Notes"),
      cloudOnlyPaths: ["Notes/a.md"],
      cloudOnlyRemoteIds: ["file-a"],
    });

    expect(candidate.status).toBe("planned");
    expect(candidate.folderPlan.items).toEqual([expect.objectContaining({
      type: "move-local",
      sourcePath: "Notes",
      targetPath: "Archive",
      remoteId: "notes",
    })]);
    expect(candidate.items.map((item) => item.type)).toEqual([
      SyncActionType.MoveLocalFolder,
    ]);
  });

  it("moves the folder shell after its release record has already taken the cloud path", () => {
    const state = envelope({
      folders: [{ id: "notes", name: "Archive" }],
      files: [{ id: "file-a", name: "a.md", parentId: "notes" }],
      folderAnchors: [folderAnchor("notes", "Notes")],
      fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
    });

    const candidate = build({
      state,
      localFiles: [],
      localFolders: localFolders("Notes"),
      cloudOnlyPaths: ["Archive/a.md"],
      cloudOnlyRemoteIds: ["file-a"],
    });

    expect(candidate.status).toBe("planned");
    expect(candidate.items.map((item) => item.type)).toEqual([
      SyncActionType.MoveLocalFolder,
    ]);
  });

  it("creates a local shell at the cloud path when the released shell was missing", () => {
    const state = envelope({
      folders: [{ id: "notes", name: "Archive" }],
      files: [{ id: "file-a", name: "a.md", parentId: "notes" }],
      folderAnchors: [folderAnchor("notes", "Notes")],
      fileAnchors: [fileAnchor("file-a", "Notes/a.md")],
    });

    const candidate = build({
      state,
      localFiles: [],
      cloudOnlyPaths: ["Notes/a.md"],
      cloudOnlyRemoteIds: ["file-a"],
    });

    expect(candidate.status).toBe("planned");
    expect(candidate.items.map((item) => [item.type, item.path])).toEqual([
      [SyncActionType.CreateLocalFolder, "Archive"],
    ]);
  });

  it("creates only the missing local shells for a nested released subtree moved on the cloud", () => {
    const state = envelope({
      folders: [
        { id: "notes", name: "Archive" },
        { id: "nested", name: "nested", parentId: "notes" },
      ],
      files: [{ id: "file-a", name: "a.md", parentId: "nested" }],
      folderAnchors: [
        folderAnchor("notes", "Notes"),
        folderAnchor("nested", "Notes/nested", "notes"),
      ],
      fileAnchors: [fileAnchor("file-a", "Notes/nested/a.md")],
    });

    const candidate = build({
      state,
      localFiles: [],
      cloudOnlyPaths: ["Notes/nested/a.md"],
      cloudOnlyRemoteIds: ["file-a"],
    });

    expect(candidate.status).toBe("planned");
    expect(candidate.items.map((item) => [item.type, item.path])).toEqual([
      [SyncActionType.CreateLocalFolder, "Archive"],
      [SyncActionType.CreateLocalFolder, "Archive/nested"],
    ]);
  });

  it("moves a mixed folder without turning its released member into a download", () => {
    const state = envelope({
      folders: [{ id: "notes", name: "Archive" }],
      files: [
        { id: "file-a", name: "a.md", parentId: "notes" },
        { id: "file-b", name: "b.md", parentId: "notes", hash: hashB },
      ],
      folderAnchors: [folderAnchor("notes", "Notes")],
      fileAnchors: [
        fileAnchor("file-a", "Notes/a.md"),
        fileAnchor("file-b", "Notes/b.md", hashB),
      ],
    });

    const candidate = build({
      state,
      localFiles: [localFile("Notes/b.md", hashB)],
      localFolders: localFolders("Notes"),
      cloudOnlyPaths: ["Notes/a.md"],
      cloudOnlyRemoteIds: ["file-a"],
    });

    expect(candidate.status).toBe("planned");
    expect(candidate.folderPlan.items).toEqual([expect.objectContaining({
      type: "move-local",
      sourcePath: "Notes",
      targetPath: "Archive",
      remoteId: "notes",
    })]);
    expect(candidate.items.map((item) => item.type)).toEqual([
      SyncActionType.MoveLocalFolder,
    ]);
  });
});
