import { describe, expect, it } from "vitest";
import {
  applyLocalFileNameLimitToPlanItems,
  applySelfSyncBundleResolutionV2,
  generateFileDecisionPlanV2,
  hasOneDriveInvalidNamePath,
  hasTooLongLocalNamePath,
  localFileNameLimitBytesFor,
  MOBILE_LOCAL_FILE_NAME_MAX_UTF8_BYTES,
  orderSyncPlanItemsV2,
  planSelfSyncBundleResolutionV2,
  protectEasySyncSelfSyncPlan,
  toLocalFileNameLimitSkipItem,
  type FileDecisionFactsV2,
} from "../src/sync/file-decision-planner-v2";
import {
  canonicalActionPriority,
  shouldPauseCanonicalPlanForReviewV2,
  summarizeCanonicalPlanReviewV2,
} from "../src/sync/canonical-plan-v2";
import {
  type BaseFileEntry,
  type LocalFileEntry,
  type RemoteFileEntry,
  SyncActionType,
  type SyncPlan,
  type SyncPlanItem,
} from "../src/sync/types";

function local(
  path: string,
  hash = "11".repeat(32),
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
    hash: "11".repeat(32),
    size: 11,
    eTag: "etag-base",
    ...overrides,
  };
}

describe("V2 pure file decision planner", () => {
  it.each([
    { changed: false, originalType: SyncActionType.ConfirmLocalDelete },
    { changed: true, originalType: SyncActionType.Conflict },
  ])("restores a remote-missing EasySync build instead of authorizing local deletion", ({
    changed,
    originalType,
  }) => {
    const path = ".obsidian/plugins/easy-sync/main.js";
    const localEntry = local(path, changed ? "22".repeat(32) : undefined);
    const generated = generateFileDecisionPlanV2({
      localEntries: [localEntry],
      remoteEntries: [],
      baseEntries: [base(path)],
      skippedLarge: [],
    configDir: ".obsidian",
    });

    expect(generated.items).toEqual([
      expect.objectContaining({ type: originalType, path }),
    ]);
    expect(protectEasySyncSelfSyncPlan(
      generated.items,
      ".obsidian",
    )).toEqual([{
      type: SyncActionType.Upload,
      path,
      local: localEntry,
    }]);
  });

  const classificationCases: Array<{
    name: string;
    facts: FileDecisionFactsV2;
    expected: Array<{
      type: SyncActionType;
      path: string;
      reason?: string;
      baseEtag?: string;
      carriesLocal?: boolean;
    }>;
  }> = [
    {
      name: "new local file uploads",
      facts: {
        localEntries: [local("local.md")],
        remoteEntries: [],
        baseEntries: [],
        skippedLarge: [],
      },
      expected: [{ type: SyncActionType.Upload, path: "local.md" }],
    },
    {
      name: "new remote file downloads",
      facts: {
        localEntries: [],
        remoteEntries: [remote("remote.md")],
        baseEntries: [],
        skippedLarge: [],
      },
      expected: [{ type: SyncActionType.Download, path: "remote.md" }],
    },
    {
      name: "two unanchored versions conflict",
      facts: {
        localEntries: [local("both.md")],
        remoteEntries: [remote("both.md")],
        baseEntries: [],
        skippedLarge: [],
      },
      expected: [{
        type: SyncActionType.Conflict,
        path: "both.md",
        reason: "reason.newFileBothSides",
      }],
    },
    {
      name: "local-only modification uploads with remote CAS",
      facts: {
        localEntries: [local("local-change.md", "22".repeat(32), 12)],
        remoteEntries: [remote("local-change.md")],
        baseEntries: [base("local-change.md")],
        skippedLarge: [],
      },
      expected: [{
        type: SyncActionType.Upload,
        path: "local-change.md",
        baseEtag: "etag-base",
      }],
    },
    {
      name: "remote-only modification downloads with local CAS",
      facts: {
        localEntries: [local("remote-change.md")],
        remoteEntries: [remote("remote-change.md", { eTag: "etag-new" })],
        baseEntries: [base("remote-change.md")],
        skippedLarge: [],
      },
      expected: [{
        type: SyncActionType.Download,
        path: "remote-change.md",
        carriesLocal: true,
      }],
    },
    {
      name: "two anchored modifications conflict",
      facts: {
        localEntries: [local("conflict.md", "22".repeat(32), 12)],
        remoteEntries: [remote("conflict.md", { eTag: "etag-new" })],
        baseEntries: [base("conflict.md")],
        skippedLarge: [],
      },
      expected: [{
        type: SyncActionType.Conflict,
        path: "conflict.md",
        reason: "reason.bothSidesModified",
      }],
    },
    {
      name: "local deletion removes an unchanged remote file",
      facts: {
        localEntries: [],
        remoteEntries: [remote("delete-remote.md")],
        baseEntries: [base("delete-remote.md")],
        skippedLarge: [],
      },
      expected: [{
        type: SyncActionType.DeleteRemote,
        path: "delete-remote.md",
        reason: "reason.fileDeletedLocally",
      }],
    },
    {
      name: "remote deletion waits for local confirmation",
      facts: {
        localEntries: [local("delete-local.md")],
        remoteEntries: [],
        baseEntries: [base("delete-local.md")],
        skippedLarge: [],
      },
      expected: [{
        type: SyncActionType.ConfirmLocalDelete,
        path: "delete-local.md",
        reason: "reason.fileDeletedFromRemote",
      }],
    },
    {
      name: "managed config is restored instead of deleted",
      facts: {
        localEntries: [local(".obsidian/app.json")],
        remoteEntries: [],
        baseEntries: [base(".obsidian/app.json")],
        skippedLarge: [],
      },
      expected: [{
        type: SyncActionType.Upload,
        path: ".obsidian/app.json",
      }],
    },
    {
      name: "a bookmark snapshot missed by the scan restores from the cloud instead of deleting it",
      facts: {
        localEntries: [],
        remoteEntries: [remote(".obsidian/bookmarks.json")],
        baseEntries: [base(".obsidian/bookmarks.json")],
        skippedLarge: [],
      },
      expected: [{
        type: SyncActionType.Download,
        path: ".obsidian/bookmarks.json",
      }],
    },
    {
      name: "a bookmark file with a missing remote copy re-uploads instead of awaiting deletion",
      facts: {
        localEntries: [local(".obsidian/bookmarks.json")],
        remoteEntries: [],
        baseEntries: [base(".obsidian/bookmarks.json")],
        skippedLarge: [],
      },
      expected: [{
        type: SyncActionType.Upload,
        path: ".obsidian/bookmarks.json",
      }],
    },
    {
      name: "oversized files are skipped instead of deleted",
      facts: {
        localEntries: [],
        remoteEntries: [remote("large.bin")],
        baseEntries: [base("large.bin")],
        skippedLarge: ["large.bin"],
      },
      expected: [{
        type: SyncActionType.SkipLargeFile,
        path: "large.bin",
        reason: "reason.fileExceedsSizeLimit",
      }],
    },
    {
      name: "new local files with names OneDrive can never store are skipped visibly",
      facts: {
        localEntries: [local("第25课：Do the English speak english?.md")],
        remoteEntries: [],
        baseEntries: [],
        skippedLarge: [],
      },
      expected: [{
        type: SyncActionType.SkipOneDriveInvalidName,
        path: "第25课：Do the English speak english?.md",
        reason: "reason.fileNameNotSyncable",
      }],
    },
    {
      name: "an existing OneDrive-invalid local path never uploads over a changed base",
      facts: {
        localEntries: [local("trailing-dot-name.", "33".repeat(32), 12)],
        remoteEntries: [],
        baseEntries: [base("trailing-dot-name.")],
        skippedLarge: [],
      },
      expected: [{
        type: SyncActionType.SkipOneDriveInvalidName,
        path: "trailing-dot-name.",
        reason: "reason.fileNameNotSyncable",
      }],
    },
  ];

  it.each(classificationCases)("$name", ({ facts, expected }) => {
    const before = structuredClone(facts);
    const plan = generateFileDecisionPlanV2({
      ...facts,
      configDir: ".obsidian",
    });

    expect(plan.items).toHaveLength(expected.length);
    expected.forEach((item, index) => {
      expect(plan.items[index]).toMatchObject({
        type: item.type,
        path: item.path,
        ...(item.reason ? { reason: item.reason } : {}),
        ...(item.baseEtag ? { baseEtag: item.baseEtag } : {}),
      });
      if (item.carriesLocal) {
        expect(plan.items[index].local).toEqual(facts.localEntries[0]);
      }
    });
    expect(facts).toEqual(before);
  });

  it("preserves unique same-directory identity and protects ambiguous relocation", () => {
    const renameFacts: FileDecisionFactsV2 = {
      localEntries: [local("notes/new.md")],
      remoteEntries: [remote("notes/old.md")],
      baseEntries: [base("notes/old.md")],
      skippedLarge: [],
    };
    const ambiguousFacts: FileDecisionFactsV2 = {
      ...renameFacts,
      localEntries: [
        local("notes/copy-a.md"),
        local("notes/copy-b.md"),
      ],
    };

    expect(generateFileDecisionPlanV2({
      ...renameFacts,
      configDir: ".obsidian",
    }).items).toEqual([
      expect.objectContaining({
        type: SyncActionType.RenameRemote,
        path: "notes/new.md",
        renameFrom: "notes/old.md",
      }),
    ]);
    expect(generateFileDecisionPlanV2({
      ...ambiguousFacts,
      configDir: ".obsidian",
    }).items).toEqual([
      expect.objectContaining({
        type: SyncActionType.Upload,
        path: "notes/copy-a.md",
      }),
      expect.objectContaining({
        type: SyncActionType.Upload,
        path: "notes/copy-b.md",
      }),
      expect.objectContaining({
        type: SyncActionType.Conflict,
        path: "notes/old.md",
        reason: "reason.renameIdentityAmbiguous",
      }),
    ]);
  });

  it("keeps a rename whose target OneDrive can never store as a visible skip", () => {
    const plan = generateFileDecisionPlanV2({
      localEntries: [local("notes/new?.md")],
      remoteEntries: [remote("notes/old.md")],
      baseEntries: [base("notes/old.md")],
      skippedLarge: [],
    configDir: ".obsidian",
    });

    // The remote old path stays a marked rename source, so it is never
    // planned as a local deletion; only the visible skip is produced.
    expect(plan.items).toEqual([
      expect.objectContaining({
        type: SyncActionType.SkipOneDriveInvalidName,
        path: "notes/new?.md",
        reason: "reason.fileNameNotSyncable",
      }),
    ]);
  });

  it("detects OneDrive-invalid names per path segment", () => {
    expect(hasOneDriveInvalidNamePath("ok.md")).toBe(false);
    expect(hasOneDriveInvalidNamePath("dir/ok.md")).toBe(false);
    expect(hasOneDriveInvalidNamePath("dir?/ok.md")).toBe(true);
    expect(hasOneDriveInvalidNamePath("ok?.md")).toBe(true);
    expect(hasOneDriveInvalidNamePath("trailing-dot.")).toBe(true);
    expect(hasOneDriveInvalidNamePath("trailing-space ")).toBe(true);
  });

  it("keeps safe action ordering in the pure planner", () => {
    const plan = generateFileDecisionPlanV2({
      localEntries: [
        local("upload.md", "33".repeat(32)),
        local("confirm.md"),
        local("conflict.md", "22".repeat(32), 12),
      ],
      remoteEntries: [
        remote("delete.md"),
        remote("conflict.md", { eTag: "etag-new" }),
      ],
      baseEntries: [
        base("delete.md"),
        base("confirm.md"),
        base("conflict.md"),
      ],
      skippedLarge: ["large.bin"],
    configDir: ".obsidian",
    });

    expect(plan.items.map((item) => item.type)).toEqual([
      SyncActionType.Upload,
      SyncActionType.SkipLargeFile,
      SyncActionType.Conflict,
      SyncActionType.ConfirmLocalDelete,
      SyncActionType.DeleteRemote,
    ]);
  });

  it("owns the existing change-threshold decision without counting review-only items", () => {
    const belowThreshold: SyncPlan = {
      items: [{ type: SyncActionType.Upload, path: "one.md" }],
      lastTotalFiles: 2,
      confirmed: false,
    };
    const aboveThreshold: SyncPlan = {
      items: [
        { type: SyncActionType.Upload, path: "one.md" },
        { type: SyncActionType.Download, path: "two.md" },
        { type: SyncActionType.Conflict, path: "review.md" },
      ],
      lastTotalFiles: 2,
      confirmed: false,
    };

    expect(shouldPauseCanonicalPlanForReviewV2(
      summarizeCanonicalPlanReviewV2(belowThreshold.items).impactCount,
      belowThreshold.lastTotalFiles,
    )).toBe(false);
    expect(shouldPauseCanonicalPlanForReviewV2(
      summarizeCanonicalPlanReviewV2(aboveThreshold.items).impactCount,
      aboveThreshold.lastTotalFiles,
    )).toBe(true);
  });
});

describe("platform local file name limit preflight", () => {
  const bytes = (value: string) => new TextEncoder().encode(value).byteLength;
  const longChinese = "汉".repeat(86); // 258 UTF-8 bytes
  const longReported = "“侯王若能守之”,作为一方之主，就要好好地遵守自然 规律。至于如何遵守自然规律，读《道德经》读到现在，就是两 个字，叫作守虚。第一，要谦虚；第二，要没有自己的意见；第 三，不坚持任何事情，一切看着办。.md";
  const android = {
    isDesktopApp: false,
    isMobileApp: true,
    isIosApp: false,
    isAndroidApp: true,
    isDesktop: false,
    isMobile: true,
    isTablet: false,
  };
  const desktop = {
    isDesktopApp: true,
    isMobileApp: false,
    isIosApp: false,
    isAndroidApp: false,
    isDesktop: true,
    isMobile: false,
    isTablet: false,
  };

  it("only enables the byte limit for the mobile apps and keeps desktop unchanged", () => {
    expect(localFileNameLimitBytesFor(android))
      .toBe(MOBILE_LOCAL_FILE_NAME_MAX_UTF8_BYTES);
    expect(localFileNameLimitBytesFor({ ...android, isAndroidApp: false, isIosApp: true }))
      .toBe(MOBILE_LOCAL_FILE_NAME_MAX_UTF8_BYTES);
    expect(localFileNameLimitBytesFor(desktop)).toBeUndefined();
    expect(MOBILE_LOCAL_FILE_NAME_MAX_UTF8_BYTES).toBe(255);
  });

  it("measures UTF-8 bytes per path segment, not UTF-16 code units", () => {
    expect(bytes("汉".repeat(85))).toBe(255);
    expect(bytes(longChinese)).toBe(258);
    expect(hasTooLongLocalNamePath("Notes/ok.md", 255)).toBe(false);
    expect(hasTooLongLocalNamePath(`Notes/${"汉".repeat(84)}.md`, 255))
      .toBe(false);
    expect(hasTooLongLocalNamePath(`Notes/${longChinese}`, 255)).toBe(true);
    expect(hasTooLongLocalNamePath(`Notes/${longReported}`, 255)).toBe(true);
    expect(hasTooLongLocalNamePath(`${longChinese}/short.md`, 255)).toBe(true);
    expect(hasTooLongLocalNamePath(`05 处理/${longReported}`, 255)).toBe(true);
  });

  it("turns only planned remote-to-local materialisations into the visible skip row", () => {
    const path = `05 处理/${longReported}`;
    const remoteEntry = remote(path, { size: 365 });
    const download: SyncPlanItem = {
      type: SyncActionType.Download,
      path,
      remote: remoteEntry,
    };
    expect(toLocalFileNameLimitSkipItem(download, 255)).toEqual({
      type: SyncActionType.SkipOneDriveInvalidName,
      path,
      reason: "reason.localFileNameTooLong",
      remote: remoteEntry,
    });
    const folder: SyncPlanItem = {
      type: SyncActionType.CreateLocalFolder,
      path: `05 处理/${longChinese}`,
    };
    expect(toLocalFileNameLimitSkipItem(folder, 255)).toEqual({
      type: SyncActionType.SkipOneDriveInvalidName,
      path: `05 处理/${longChinese}`,
      reason: "reason.localFileNameTooLong",
    });
    // Conflict resolutions and uploads are not converted; execution guards
    // only the local materialisation itself.
    const upload: SyncPlanItem = {
      type: SyncActionType.Upload,
      path: `05 处理/${longReported}`,
      local: local(`05 处理/${longReported}`),
    };
    const conflict: SyncPlanItem = {
      type: SyncActionType.Conflict,
      path,
      local: local(path),
      remote: remoteEntry,
      reason: "reason.bothSidesModified",
    };
    expect(toLocalFileNameLimitSkipItem(upload, 255)).toBe(upload);
    expect(toLocalFileNameLimitSkipItem(conflict, 255)).toBe(conflict);
    expect(toLocalFileNameLimitSkipItem(download, undefined)).toBe(download);
    // Desktop/no limit leaves every item untouched.
    expect(applyLocalFileNameLimitToPlanItems([download, folder], undefined))
      .toEqual([download, folder]);
    expect(applyLocalFileNameLimitToPlanItems([download, folder], 255))
      .toEqual([
        expect.objectContaining({
          type: SyncActionType.SkipOneDriveInvalidName,
          reason: "reason.localFileNameTooLong",
        }),
        expect.objectContaining({
          type: SyncActionType.SkipOneDriveInvalidName,
          reason: "reason.localFileNameTooLong",
        }),
      ]);
  });

  it("keeps ordinary names on both platforms as Download / CreateLocalFolder", () => {
    const download: SyncPlanItem = {
      type: SyncActionType.Download,
      path: "Notes/short.md",
      remote: remote("Notes/short.md"),
    };
    const folder: SyncPlanItem = {
      type: SyncActionType.CreateLocalFolder,
      path: "Notes/新目录",
    };
    expect(applyLocalFileNameLimitToPlanItems([download, folder], 255))
      .toEqual([download, folder]);
  });
});

describe("V2 planner download-side large-file gate", () => {
  const MB = 1024 * 1024;

  function remoteOnlyFacts(
    remoteEntry: RemoteFileEntry,
    maxFileSizeBytes: number | undefined,
  ): FileDecisionFactsV2 {
    return {
      localEntries: [],
      remoteEntries: [remoteEntry],
      baseEntries: [],
      skippedLarge: [],
      configDir: ".obsidian",
      ...(maxFileSizeBytes === undefined
        ? {}
        : { maxFileSizeBytes }),
    };
  }

  it("skips downloading a remote-only file above the size limit instead of planning a download", () => {
    const plan = generateFileDecisionPlanV2(
      remoteOnlyFacts(remote("video.mp4", { size: 300 * MB }), 200 * MB),
    );

    expect(plan.items).toEqual([
      { type: SyncActionType.SkipLargeFile, path: "video.mp4", reason: "reason.fileExceedsSizeLimit" },
    ]);
    expect(plan.items.some((item) => item.type === SyncActionType.Download)).toBe(false);
  });

  it("still downloads when the remote size is missing or when no limit applies (fail-open)", () => {
    const missingSize = generateFileDecisionPlanV2(
      remoteOnlyFacts(
        remote("video.mp4", { size: undefined as unknown as number }),
        200 * MB,
      ),
    );
    const unlimited = generateFileDecisionPlanV2(
      remoteOnlyFacts(remote("video.mp4", { size: 300 * MB }), Number.POSITIVE_INFINITY),
    );
    const noFactsField = generateFileDecisionPlanV2(
      remoteOnlyFacts(remote("video.mp4", { size: 300 * MB }), undefined),
    );

    for (const plan of [missingSize, unlimited, noFactsField]) {
      expect(plan.items).toEqual([
        expect.objectContaining({ type: SyncActionType.Download, path: "video.mp4" }),
      ]);
    }
  });

  it("treats a file exactly at the limit as syncable (strictly-greater threshold)", () => {
    const plan = generateFileDecisionPlanV2(
      remoteOnlyFacts(remote("video.mp4", { size: 200 * MB }), 200 * MB),
    );

    expect(plan.items).toEqual([
      expect.objectContaining({ type: SyncActionType.Download, path: "video.mp4" }),
    ]);
  });

  it("returns a previously skipped file to the download plan when the threshold is raised", () => {
    // 2026-09-16 用户问询钉测：排除必须可逆——跳过零状态写入（无 base、无
    // 墓碑），阈值放宽后同一远端文件在下轮规划中自动回到普通下载。
    const sameRemote = () => remote("video.mp4", { size: 300 * MB });

    expect(generateFileDecisionPlanV2(remoteOnlyFacts(sameRemote(), 200 * MB)).items[0].type)
      .toBe(SyncActionType.SkipLargeFile);
    expect(generateFileDecisionPlanV2(remoteOnlyFacts(sameRemote(), 512 * MB)).items[0].type)
      .toBe(SyncActionType.Download);
    expect(generateFileDecisionPlanV2(remoteOnlyFacts(sameRemote(), Number.POSITIVE_INFINITY)).items[0].type)
      .toBe(SyncActionType.Download);
  });

  it("plans a local upload over a no-session provider cap as a visible skip", () => {
    const MB = 1024 * 1024;
    const facts: FileDecisionFactsV2 = {
      localEntries: [local("video.mp4", "22".repeat(32), 33 * MB)],
      remoteEntries: [],
      baseEntries: [],
      skippedLarge: [],
      configDir: ".obsidian",
      providerUploadLimitBytes: 32 * MB,
    };
    expect(generateFileDecisionPlanV2(facts).items).toEqual([
      {
        type: SyncActionType.SkipLargeFile,
        path: "video.mp4",
        reason: "reason.providerUploadLimit",
      },
    ]);
    // Exactly at the cap stays uploadable (strictly-greater threshold).
    expect(generateFileDecisionPlanV2({
      ...facts,
      localEntries: [local("video.mp4", "22".repeat(32), 32 * MB)],
    }).items[0].type).toBe(SyncActionType.Upload);
    // No cap (provider has resumable upload) keeps the ordinary upload.
    expect(generateFileDecisionPlanV2({
      ...facts,
      localEntries: [local("video.mp4", "22".repeat(32), 64 * MB)],
      providerUploadLimitBytes: undefined,
    }).items[0].type).toBe(SyncActionType.Upload);
  });

  it("also skips an existing file's changed content over the provider cap", () => {
    const MB = 1024 * 1024;
    const plan = generateFileDecisionPlanV2({
      localEntries: [local("video.mp4", "22".repeat(32), 33 * MB)],
      remoteEntries: [remote("video.mp4", { size: 33 * MB, eTag: "etag-base" })],
      baseEntries: [base("video.mp4", { hash: "33".repeat(32) })],
      skippedLarge: [],
      configDir: ".obsidian",
      providerUploadLimitBytes: 32 * MB,
    });
    expect(plan.items[0]).toMatchObject({
      type: SyncActionType.SkipLargeFile,
      path: "video.mp4",
      reason: "reason.providerUploadLimit",
    });
  });

  it("keeps the running self-sync bundle exempt from the provider cap", () => {
    const MB = 1024 * 1024;
    const bundlePath = ".obsidian/plugins/EasySync/main.js";
    const plan = generateFileDecisionPlanV2({
      localEntries: [local(bundlePath, "22".repeat(32), 40 * MB)],
      remoteEntries: [],
      baseEntries: [],
      skippedLarge: [],
      configDir: ".obsidian",
      ownPluginDir: ".obsidian/plugins/EasySync",
      providerUploadLimitBytes: 32 * MB,
    });
    expect(plan.items[0].type).toBe(SyncActionType.Upload);
  });

  it("never applies the device ceiling to the installed self-sync bundle", () => {
    // Self-sync is always on; a low local threshold must not turn the
    // cloud-update download of the running bundle into a visible skip.
    const bundlePath = ".obsidian/plugins/EasySync/main.js";
    const facts: FileDecisionFactsV2 = {
      localEntries: [],
      remoteEntries: [remote(bundlePath, { size: 300 * MB })],
      baseEntries: [],
      skippedLarge: [],
      configDir: ".obsidian",
      ownPluginDir: ".obsidian/plugins/EasySync",
      maxFileSizeBytes: 200 * MB,
    };

    expect(generateFileDecisionPlanV2(facts).items).toEqual([
      expect.objectContaining({ type: SyncActionType.Download, path: bundlePath }),
    ]);

    // The exemption is scoped: the same threshold still gates ordinary content.
    expect(generateFileDecisionPlanV2({
      ...facts,
      remoteEntries: [remote("video.mp4", { size: 300 * MB })],
    }).items).toEqual([
      { type: SyncActionType.SkipLargeFile, path: "video.mp4", reason: "reason.fileExceedsSizeLimit" },
    ]);
  });

  it("keeps community plugin code/data and managed config exempt from the device ceiling", () => {
    const MB = 1024 * 1024;
    const exemptPaths = [
      ".obsidian/plugins/resojot/main.js",
      ".obsidian/plugins/resojot/manifest.json",
      ".obsidian/plugins/resojot/styles.css",
      ".obsidian/plugins/resojot/data.json",
      ".obsidian/app.json",
      ".obsidian/themes/theme.css",
      ".obsidian/snippets/snippet.js",
    ];
    for (const path of exemptPaths) {
      const plan = generateFileDecisionPlanV2({
        localEntries: [],
        remoteEntries: [remote(path, { size: 300 * MB })],
        baseEntries: [],
        skippedLarge: [],
        configDir: ".obsidian",
        maxFileSizeBytes: 200 * MB,
      });
      expect(plan.items).toEqual([
        expect.objectContaining({ type: SyncActionType.Download, path }),
      ]);
    }
    expect(generateFileDecisionPlanV2({
      localEntries: [],
      remoteEntries: [remote("video.mp4", { size: 300 * MB })],
      baseEntries: [],
      skippedLarge: [],
      configDir: ".obsidian",
      maxFileSizeBytes: 200 * MB,
    }).items).toEqual([
      { type: SyncActionType.SkipLargeFile, path: "video.mp4", reason: "reason.fileExceedsSizeLimit" },
    ]);
  });

  it("keeps every decision for an over-ceiling path out of the plan", () => {
    const oversizedRemote = { size: 300 * MB, eTag: "etag-new", cTag: "ctag-new" };

    // Remote changed while a smaller local copy exists: previously a download.
    const updatePlan = generateFileDecisionPlanV2({
      localEntries: [local("doc.mp4", "11".repeat(32), 100 * MB)],
      remoteEntries: [remote("doc.mp4", oversizedRemote)],
      baseEntries: [base("doc.mp4", { size: 100 * MB })],
      skippedLarge: [],
      configDir: ".obsidian",
      maxFileSizeBytes: 200 * MB,
    });
    expect(updatePlan.items).toEqual([
      { type: SyncActionType.SkipLargeFile, path: "doc.mp4", reason: "reason.fileExceedsSizeLimit" },
    ]);

    // A local deletion of a previously synced oversized file must NOT propagate
    // as a remote deletion: the path is out of scope, so its cloud copy stays.
    const deletePlan = generateFileDecisionPlanV2({
      localEntries: [],
      remoteEntries: [remote("doc.mp4", { size: 300 * MB })],
      baseEntries: [base("doc.mp4", { size: 300 * MB })],
      skippedLarge: [],
      configDir: ".obsidian",
      maxFileSizeBytes: 200 * MB,
    });
    expect(deletePlan.items).toEqual([
      { type: SyncActionType.SkipLargeFile, path: "doc.mp4", reason: "reason.fileExceedsSizeLimit" },
    ]);

    // Remote changed after local deletion is not a conflict either: the device
    // does not own this path while it is out of scope.
    const conflictPlan = generateFileDecisionPlanV2({
      localEntries: [],
      remoteEntries: [remote("doc.mp4", oversizedRemote)],
      baseEntries: [base("doc.mp4", { size: 100 * MB })],
      skippedLarge: [],
      configDir: ".obsidian",
      maxFileSizeBytes: 200 * MB,
    });
    expect(conflictPlan.items).toEqual([
      { type: SyncActionType.SkipLargeFile, path: "doc.mp4", reason: "reason.fileExceedsSizeLimit" },
    ]);
  });
});

describe("V2 plan ordering equivalence pin (D5)", () => {
  function legacyCompare(
    left: SyncActionType,
    right: SyncActionType,
  ): -1 | 0 | 1 {
    const item = (type: SyncActionType): SyncPlanItem => ({
      type,
      path: "probe",
    });
    // orderSyncPlanItemsV2 only compares the priority number and relies on the
    // stable sort for ties, so a strictly smaller priority puts the same type
    // first regardless of input order while equal priorities preserve the
    // caller's order. This recovers the legacy priority relation without
    // exporting the private table.
    const forward = orderSyncPlanItemsV2([item(left), item(right)]);
    const backward = orderSyncPlanItemsV2([item(right), item(left)]);
    if (forward[0].type === left && backward[0].type === left) return -1;
    if (forward[0].type === right && backward[0].type === right) return 1;
    return 0;
  }

  it("keeps every strict legacy priority order as a weak canonical order", () => {
    // Coarse equivalence only. The legacy table intentionally lumps folder
    // creates/moves together with uploads/downloads/renames into priority 0,
    // while canonicalActionPriority splits them into four classes. The legacy
    // comparator also has no tie-breaker beyond the priority number (stable
    // sort preserves input order), whereas canonical adds folder depth,
    // normalized-path and type tie-breakers. Exact sequences are therefore not
    // comparable and are intentionally not pinned here; only "strict legacy
    // order may never invert under canonical priority" is pinned.
    const types = Object.values(SyncActionType);
    // Sanity-check the probe itself so the loop cannot pass vacuously.
    expect(legacyCompare(SyncActionType.Upload, SyncActionType.Conflict)).toBe(-1);
    expect(legacyCompare(SyncActionType.Conflict, SyncActionType.Upload)).toBe(1);
    expect(legacyCompare(SyncActionType.Upload, SyncActionType.Download)).toBe(0);
    for (const left of types) {
      for (const right of types) {
        const legacy = legacyCompare(left, right);
        const canonical = canonicalActionPriority(left)
          - canonicalActionPriority(right);
        if (legacy < 0) {
          expect.soft(canonical, `${left} < ${right}`).toBeLessThanOrEqual(0);
        }
        if (legacy > 0) {
          expect.soft(canonical, `${left} > ${right}`).toBeGreaterThanOrEqual(0);
        }
      }
    }
  });
});

describe("EasySync self-sync bundle conflict ordering", () => {
  const pluginDir = ".obsidian/plugins/EasySync";
  const paths = {
    main: `${pluginDir}/main.js`,
    manifest: `${pluginDir}/manifest.json`,
    styles: `${pluginDir}/styles.css`,
  };
  const bundlePaths = [paths.main, paths.manifest, paths.styles];

  function stampText(orderMs: number, version = "1.7.3"): string {
    return `var build="${`easy-sync-build:v1:${orderMs}:${version}`}";`;
  }

  function conflict(path: string): SyncPlanItem {
    return {
      type: SyncActionType.Conflict,
      path,
      local: local(path),
      remote: remote(path, { size: 99 }),
      reason: "reason.bothSidesModified",
    };
  }

  function resolve(input: {
    items?: SyncPlanItem[];
    localVersion?: string | null;
    remoteVersion?: string | null;
    localText?: string;
    remoteText?: string;
  }) {
    return planSelfSyncBundleResolutionV2({
      items: input.items ?? [conflict(paths.main)],
      bundlePaths,
      localManifestVersion: input.localVersion ?? "1.7.3",
      remoteManifestVersion: input.remoteVersion ?? "1.7.3",
      localMainText: input.localText,
      remoteMainText: input.remoteText,
    });
  }

  it("lets the higher manifest version win before looking at stamps", () => {
    expect(resolve({
      localVersion: "1.7.4",
      remoteVersion: "1.7.3",
    })?.direction).toBe("local");
    expect(resolve({
      localVersion: "1.7.3",
      remoteVersion: "1.7.4",
    })?.direction).toBe("remote");
  });

  it("orders two builds of the same version by the newer build stamp", () => {
    expect(resolve({
      localText: stampText(2000),
      remoteText: stampText(1000),
    })?.direction).toBe("local");
    expect(resolve({
      localText: stampText(1000),
      remoteText: stampText(2000),
    })?.direction).toBe("remote");
  });

  it("treats a stamped build as newer than an unstamped pre-feature build", () => {
    expect(resolve({
      localText: "var old = 1;",
      remoteText: stampText(1000),
    })?.direction).toBe("remote");
    expect(resolve({
      localText: stampText(1000),
      remoteText: "var old = 1;",
    })?.direction).toBe("local");
  });

  it("keeps the conflict when neither build can be ordered", () => {
    expect(resolve({
      localText: "var a = 1;",
      remoteText: "var b = 1;",
    })).toBeNull();
    expect(resolve({})).toBeNull();
    expect(resolve({
      localText: stampText(1000),
      remoteText: stampText(1000),
    })).toBeNull();
  });

  it("refuses a whole-bundle direction that contradicts a one-sided member", () => {
    const localWin = resolve({
      items: [
        conflict(paths.main),
        { type: SyncActionType.Download, path: paths.styles, remote: remote(paths.styles) },
      ],
      localVersion: "1.7.4",
      remoteVersion: "1.7.3",
    });
    expect(localWin).toBeNull();

    const remoteWin = resolve({
      items: [
        conflict(paths.main),
        { type: SyncActionType.Upload, path: paths.styles, local: local(paths.styles) },
      ],
      localVersion: "1.7.3",
      remoteVersion: "1.7.4",
    });
    expect(remoteWin).toBeNull();

    const otherAction = resolve({
      items: [
        conflict(paths.main),
        { type: SyncActionType.DeleteRemote, path: paths.styles, remote: remote(paths.styles) },
      ],
      localVersion: "1.7.4",
      remoteVersion: "1.7.3",
    });
    expect(otherAction).toBeNull();
  });

  it("rewrites only the ordered conflict rows with the reviewed remote token", () => {
    const items = [conflict(paths.main), conflict(paths.styles)];
    const localResolution = resolve({
      items,
      localVersion: "1.7.4",
      remoteVersion: "1.7.3",
    })!;
    const uploaded = applySelfSyncBundleResolutionV2(items, localResolution);
    expect(uploaded).toEqual([
      expect.objectContaining({
        type: SyncActionType.Upload,
        path: paths.main,
        // The conflict's new remote eTag, not the older base token: otherwise
        // If-Match would fail and the same conflict would be re-queued.
        baseEtag: "etag-base",
      }),
      expect.objectContaining({
        type: SyncActionType.Upload,
        path: paths.styles,
      }),
    ]);
    expect(uploaded[0].reason).toBeUndefined();

    const remoteResolution = resolve({
      items,
      localVersion: "1.7.3",
      remoteVersion: "1.7.4",
    })!;
    const downloaded = applySelfSyncBundleResolutionV2(items, remoteResolution);
    expect(downloaded).toEqual([
      expect.objectContaining({
        type: SyncActionType.Download,
        path: paths.main,
      }),
      expect.objectContaining({
        type: SyncActionType.Download,
        path: paths.styles,
      }),
    ]);
  });

  it("does nothing when the bundle has no conflict row", () => {
    expect(resolve({
      items: [
        { type: SyncActionType.Upload, path: paths.main, local: local(paths.main) },
      ],
    })).toBeNull();
  });
});
