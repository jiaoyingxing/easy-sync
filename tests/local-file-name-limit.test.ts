// 本机文件名上限预检：计划/执行层的可见跳过、无网络无落盘，以及旧跳过行的退场。
import { describe, expect, it, vi } from "vitest";
import { TFolder } from "obsidian";
import type { HostPlatformFacts } from "../src/obsidian-compat";
import { sha256Hex } from "../src/crypto";
import { SyncExecutor } from "../src/sync/sync-executor";
import { SyncActionType, type PendingIssue, type RemoteFileEntry, type SyncPlan } from "../src/sync/types";
import { isPendingIssueAction } from "../src/sync/pending-issue-facts";
import { StateManager } from "../src/sync/state-manager";
import {
  TEST_SYNC_SCOPE,
  makeActiveV2State,
  makeDownloadLocalStore,
  makeMockAdapter,
  makeMockOneDrive,
} from "./helpers/sync-safety-harness";
import {
  baseA,
  localA,
  makeHarness,
  paths,
  remoteItems,
  scope as activationScope,
} from "./helpers/state-v2-activation-harness";

const LONG_NAME = "“侯王若能守之”,作为一方之主，就要好好地遵守自然 规律。至于如何遵守自然规律，读《道德经》读到现在，就是两 个字，叫作守虚。第一，要谦虚；第二，要没有自己的意见；第 三，不坚持任何事情，一切看着办。.md";
const ANDROID: HostPlatformFacts = {
  isDesktopApp: false,
  isMobileApp: true,
  isIosApp: false,
  isAndroidApp: true,
  isDesktop: false,
  isMobile: true,
  isTablet: false,
};
const DESKTOP: HostPlatformFacts = {
  isDesktopApp: true,
  isMobileApp: false,
  isIosApp: false,
  isAndroidApp: false,
  isDesktop: true,
  isMobile: false,
  isTablet: false,
};

function makeRemote(path: string, size = 365): RemoteFileEntry {
  return {
    path,
    driveId: "remote-long-name",
    parentId: TEST_SYNC_SCOPE.filesRootId,
    size,
    mtime: 1,
    eTag: "etag-long-name",
    cTag: "ctag-long-name",
  };
}

function makeExecutor(input: {
  platform: HostPlatformFacts;
  remote: RemoteFileEntry[];
  pending?: PendingIssue[];
  localStore?: ReturnType<typeof makeDownloadLocalStore>;
  downloadContent?: ArrayBuffer;
}) {
  let ledger = [...(input.pending ?? [])];
  const state = makeActiveV2State(input.remote, [], {
    pendingIssues: ledger,
  });
  state.reconcilePendingIssues = vi.fn(async (
    issues: PendingIssue[],
    resolvedPaths: Iterable<string>,
  ) => {
    const byPath = new Map(ledger.map((issue) => [issue.path, { ...issue }]));
    for (const path of resolvedPaths) byPath.delete(path);
    for (const issue of issues) byPath.set(issue.path, { ...issue });
    ledger = [...byPath.values()];
    state.pendingIssues = [...ledger];
  });
  state.prunePendingIssues = vi.fn(async (
    activePaths: Iterable<string>,
    options: { onlyIssueCodes?: ReadonlySet<string> } = {},
  ) => {
    // Stage-1 prune is restricted to planner-derived codes; this row family
    // carries no code and is owned by the post-plan prune / round reconcile.
    if (options.onlyIssueCodes) return;
    const active = new Set(activePaths);
    ledger = ledger.filter((issue) => active.has(issue.path));
    state.pendingIssues = [...ledger];
  });
  const downloadFile = vi.fn(async () =>
    input.downloadContent ? input.downloadContent.slice(0) : new ArrayBuffer(0));
  const downloadFileToPath = vi.fn();
  const adapter = input.localStore?.adapter ?? makeMockAdapter();
  const scanner = {
    vault: {
      adapter,
      getFiles: vi.fn().mockReturnValue([]),
      getName: vi.fn().mockReturnValue("testVault"),
    },
    scanAll: vi.fn().mockResolvedValue({
      entries: [],
      folders: [],
      folderScanComplete: true,
      skippedLarge: [],
      failedPaths: [],
      skippedCount: 0,
    }),
    scanFile: vi.fn().mockResolvedValue(null),
    ...(input.localStore ? { inspectFile: input.localStore.inspectFile } : {}),
    shouldSyncFolderPath: vi.fn().mockReturnValue(true),
    getMaxFileSize: vi.fn().mockReturnValue(500 * 1024 * 1024),
  } as never;
  const executor = new SyncExecutor(
    makeMockOneDrive({ downloadFile, downloadFileToPath }),
    scanner,
    state,
    "testVault",
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    input.platform,
  );
  return { executor, state, ledger: () => ledger, downloadFile, downloadFileToPath, adapter };
}

describe("local file name limit execution boundary", () => {
  it("shows one visible skip row on Android without transfer, write, error or auto-pause", async () => {
    const path = LONG_NAME;
    const harness = makeExecutor({ platform: ANDROID, remote: [makeRemote(path)] });

    const result = await harness.executor.run("manual", {});

    expect(result).toMatchObject({
      success: true,
      errors: 0,
      skippedInvalidName: 1,
      downloaded: 0,
    });
    expect(harness.downloadFile).not.toHaveBeenCalled();
    expect(harness.downloadFileToPath).not.toHaveBeenCalled();
    expect(harness.adapter.writeBinary).not.toHaveBeenCalled();
    expect(harness.ledger()).toEqual([
      expect.objectContaining({
        path,
        actionType: SyncActionType.SkipOneDriveInvalidName,
        fileSize: 365,
        remoteETag: "etag-long-name",
      }),
    ]);
    expect(isPendingIssueAction(SyncActionType.SkipOneDriveInvalidName)).toBe(true);
    expect(
      (harness.state.prunePendingIssues as ReturnType<typeof vi.fn>).mock.calls
        .some((call) => Array.isArray(call[0]) && call[0].includes(path)
          && call[1] === undefined),
    ).toBe(true);

    // Next round with the same long remote path keeps exactly one row.
    const again = await harness.executor.run("manual", {});
    expect(again).toMatchObject({ success: true, errors: 0, skippedInvalidName: 1 });
    expect(harness.ledger()).toHaveLength(1);

    // Remote rename/removal shortens or drops the path: the fresh plan no
    // longer emits that skip, so the stale visible row retires.
    await harness.state.setRemoteState([], "delta-token-2", {
      ...TEST_SYNC_SCOPE,
      accountId: "account-id",
    });
    const cleared = await harness.executor.run("manual", {});
    expect(cleared).toMatchObject({ success: true, errors: 0, skippedInvalidName: 0 });
    expect(harness.ledger()).toEqual([]);
  });

  it("completes the ordinary desktop download for a long name instead of skipping it", async () => {
    const path = LONG_NAME;
    const content = new TextEncoder().encode("desktop long-name bytes").buffer as ArrayBuffer;
    const hash = await sha256Hex(content);
    const localStore = makeDownloadLocalStore();
    const harness = makeExecutor({
      platform: DESKTOP,
      remote: [{ ...makeRemote(path, content.byteLength), sha256Hash: hash }],
      localStore,
      downloadContent: content,
    });

    const result = await harness.executor.run("manual", {});

    // The desktop run really transfers and commits the long-named file rather
    // than producing a name-limit skip row; removing the download path makes
    // this fail on `downloaded` and the stored bytes.
    expect(result).toMatchObject({
      success: true,
      errors: 0,
      downloaded: 1,
      skippedInvalidName: 0,
    });
    expect(harness.downloadFile).toHaveBeenCalledOnce();
    expect(harness.downloadFileToPath).not.toHaveBeenCalled();
    expect(localStore.files.has(path)).toBe(true);
    expect(await sha256Hex(localStore.files.get(path)!)).toBe(hash);
    expect(harness.ledger()).toEqual([]);
  });

  // A 237–255-byte basename is legal on desktop filesystems, but adding the
  // download temp suffixes would exceed 255 bytes; the executor must use the
  // hashed short temp path while still committing the original long name.
  it.each([
    { label: "237-byte basename", name: `${"汉".repeat(78)}.md` },
    { label: "255-byte basename", name: `${"汉".repeat(84)}.md` },
  ])("downloads a legal desktop long name ($label) via a hashed short temp path", async ({ name }) => {
    const bytes = new TextEncoder().encode(name);
    expect(bytes.byteLength).toBeGreaterThanOrEqual(237);
    expect(bytes.byteLength).toBeLessThanOrEqual(255);
    const path = name;
    const content = new TextEncoder().encode(`desktop bytes for ${name}`).buffer as ArrayBuffer;
    const hash = await sha256Hex(content);
    const localStore = makeDownloadLocalStore();
    const harness = makeExecutor({
      platform: DESKTOP,
      remote: [{ ...makeRemote(path, content.byteLength), sha256Hash: hash }],
      localStore,
      downloadContent: content,
    });

    const result = await harness.executor.run("manual", {});

    expect(result).toMatchObject({
      success: true,
      errors: 0,
      downloaded: 1,
      skippedInvalidName: 0,
    });
    expect(localStore.files.has(path)).toBe(true);
    expect(await sha256Hex(localStore.files.get(path)!)).toBe(hash);
    const writeBinary = vi.mocked(localStore.adapter.writeBinary);
    const tempWrite = writeBinary.mock.calls.find(([target]) =>
      typeof target === "string" && target.endsWith(".part.ready")
    );
    expect(tempWrite).toBeDefined();
    const tempPath = tempWrite![0] as string;
    expect(tempPath).toMatch(/\/downloads\/[0-9a-fx]{16,18}\.part\.ready$/);
    expect(tempPath).not.toContain(name);
    expect(Buffer.byteLength(tempPath.split("/").pop()!, "utf8")).toBeLessThanOrEqual(255);
    expect(vi.mocked(localStore.adapter.rename)).toHaveBeenCalledWith(tempPath, path);
  });

  it("completes first controlled V2 activation when the only action is a long-name skip", async () => {
    const harness = makeHarness({
      base: [],
      local: [],
      localFolders: [],
      remoteItems: [{
        id: "remote-long-name",
        name: LONG_NAME,
        file: { hashes: { sha256Hash: "b".repeat(64) } },
        size: 365,
        parentReference: { id: activationScope.filesRootId },
        eTag: "etag-long-name",
        cTag: "ctag-long-name",
      }],
      platform: ANDROID,
    });
    await harness.state.load();

    const preview = await harness.executor.run("manual");
    expect(preview.message).toBe("result.pausedForReview");
    const authorization = harness.state.planReviewAuthorization;
    expect(authorization?.reviewKind).toBe("v2-migration");
    expect(harness.state.isV2StateActive).toBe(false);

    const migrated = await harness.executor.run(
      "manual",
      {},
      true,
      authorization!,
      { acknowledgeMigrationRisk: true },
    );
    expect(migrated).toMatchObject({
      success: true,
      errors: 0,
      skippedInvalidName: 1,
      downloaded: 0,
    });
    expect(harness.state.isV2StateActive).toBe(true);
    expect(harness.state.activeV2MigrationHold).toBeNull();
    expect(harness.mutations.downloadFile).not.toHaveBeenCalled();
    expect(harness.mutations.downloadFileToPath).not.toHaveBeenCalled();
    expect(harness.state.pendingIssues).toEqual([
      expect.objectContaining({
        path: LONG_NAME,
        actionType: SyncActionType.SkipOneDriveInvalidName,
        fileSize: 365,
      }),
    ]);
  });

  it("classifies a long-named descendant in the staged folder-move continuation at plan time", async () => {
    const initialContent = "0123456789";
    const initialBytes = new TextEncoder().encode(initialContent);
    const initialHash = await sha256Hex(initialBytes.buffer as ArrayBuffer);
    const harness = makeHarness({
      base: [{ ...baseA, hash: initialHash, size: initialBytes.byteLength }],
      local: [{ ...localA, hash: initialHash, size: initialBytes.byteLength }],
      remoteItems: remoteItems(initialHash),
      initialFiles: { "Notes/a.md": initialContent },
      platform: ANDROID,
    });
    await harness.state.load();
    expect((await harness.executor.run(
      "manual",
      {},
      false,
      undefined,
      { activateV2State: true },
    )).success).toBe(true);

    // The harness records plugin storage mkdir calls (`.obsidian/plugins/
    // easy-sync/...`) as local folders; production scanning excludes EasySync's
    // own storage tree. Drop those parents so the continuation plan exercises
    // the moved subtree instead of trying to mirror plugin bookkeeping.
    const scanAll = vi.mocked(harness.scanner.scanAll);
    const baseScanAll = scanAll.getMockImplementation()!;
    scanAll.mockImplementation(async (...args) => {
      const scan = await baseScanAll(...args);
      return {
        ...scan,
        folders: (scan.folders ?? []).filter((folder) =>
          !folder.path.startsWith(".obsidian")
        ),
      };
    });

    // A local folder rename makes the remote folder follow; after its
    // checkpoint the bounded descendant continuation re-plans the subtree.
    await (harness.scanner.vault as unknown as {
      rename: (file: TFolder, target: string) => Promise<void>;
    }).rename(new TFolder("Notes"), "Archive");
    harness.files.set("Archive/a.md", initialContent);
    harness.files.delete("Notes/a.md");
    expect(await harness.state.recordLocalFolderMoveHint("Notes", "Archive"))
      .toBe(true);

    // The cloud gained a long-named child after the folder move committed:
    // without plan-time classification this becomes a Download and prefetches
    // the unusable path before the executor fallback could turn it into a skip.
    const longContent = new TextEncoder().encode("remote long-named descendant");
    const longHash = await sha256Hex(longContent.buffer as ArrayBuffer);
    const moveRemoteFolder = vi.mocked(
      harness.mutations.moveItemById,
    ).getMockImplementation()!;
    harness.mutations.moveItemById.mockImplementationOnce(async (...args) => {
      const moved = await moveRemoteFolder(...args);
      harness.remoteItemState.push({
        id: "long-descendant",
        name: LONG_NAME,
        size: longContent.byteLength,
        file: { hashes: { sha256Hash: longHash } },
        parentReference: { id: "folder-notes" },
        lastModifiedDateTime: "2026-07-25T00:00:00.000Z",
        eTag: "etag-long-descendant",
        cTag: "ctag-long-descendant",
      });
      return moved;
    });
    harness.mutations.downloadFile.mockClear();
    harness.mutations.downloadFileToPath.mockClear();

    const result = await harness.executor.run("manual");

    expect(result).toMatchObject({
      success: true,
      foldersMoved: 1,
      downloaded: 0,
      skippedInvalidName: 1,
      errors: 0,
    });
    expect(harness.mutations.downloadFile).not.toHaveBeenCalled();
    expect(harness.mutations.downloadFileToPath).not.toHaveBeenCalled();
  });

  it("classifies a long remote file as a skip in corrupt-state recovery planning", async () => {
    const shortBytes = new TextEncoder().encode("short");
    const shortHash = await sha256Hex(shortBytes.buffer as ArrayBuffer);
    const longBytes = new TextEncoder().encode("long recovery payload");
    const longHash = await sha256Hex(longBytes.buffer as ArrayBuffer);
    const harness = makeHarness({
      base: [],
      local: [],
      localFolders: [],
      remoteItems: [
        {
          id: "short-file",
          name: "short.md",
          size: shortBytes.byteLength,
          file: { hashes: { sha256Hash: shortHash } },
          parentReference: { id: activationScope.filesRootId },
          lastModifiedDateTime: "2026-07-25T00:00:00.000Z",
          eTag: "etag-short",
          cTag: "ctag-short",
        },
        {
          id: "long-file",
          name: LONG_NAME,
          size: longBytes.byteLength,
          file: { hashes: { sha256Hash: longHash } },
          parentReference: { id: activationScope.filesRootId },
          lastModifiedDateTime: "2026-07-25T00:00:00.000Z",
          eTag: "etag-long-file",
          cTag: "ctag-long-file",
        },
      ],
      remoteFileContents: { "short.md": "short", [LONG_NAME]: "long recovery payload" },
      platform: ANDROID,
    });
    await harness.state.load();
    const preview = await harness.executor.run("manual");
    expect(preview.message).toBe("result.pausedForReview");
    const authorization = harness.state.planReviewAuthorization;
    expect(authorization?.reviewKind).toBe("v2-migration");
    const activated = await harness.executor.run(
      "manual",
      {},
      true,
      authorization!,
      { acknowledgeMigrationRisk: true },
    );
    expect(activated).toMatchObject({ success: true, errors: 0 });
    expect(harness.state.isV2StateActive).toBe(true);
    // The short file downloaded and anchored; the long name stayed off disk.
    expect(harness.localEntryState.some((entry) => entry.path === "short.md"))
      .toBe(true);
    expect(harness.localEntryState.some((entry) => entry.path === LONG_NAME))
      .toBe(false);

    // Corrupt the committed anchor so the next round receives the state
    // through the corrupt-state evidence/recovery planning path.
    const corrupt = JSON.parse(harness.files.get(paths.stateV2File)!) as {
      anchors: { byAnchorId: Record<string, { anchorId: string }> };
    };
    const anchor = Object.values(corrupt.anchors.byAnchorId)[0];
    expect(anchor).toBeDefined();
    anchor!.anchorId = "wrong-anchor";
    harness.files.set(paths.stateV2File, JSON.stringify(corrupt));

    const recoveryState = new StateManager(harness.plugin);
    await recoveryState.load();
    const restoreByIdentity = vi.fn().mockResolvedValue({
      driveId: activationScope.driveId,
      vaultFolderId: activationScope.vaultFolderId,
      filesRootId: activationScope.filesRootId,
    });
    (harness.client as unknown as {
      restoreVaultScopeByIdentity: typeof restoreByIdentity;
    }).restoreVaultScopeByIdentity = restoreByIdentity;
    // Evidence collection reads the live tree once and then requires an empty
    // stability delta before it may stage a recovery candidate.
    harness.getDelta.mockReset();
    harness.getDelta
      .mockResolvedValueOnce({
        value: [...harness.remoteItemState],
        "@odata.deltaLink": "https://graph.example/long-name-recovery-1",
      })
      .mockResolvedValueOnce({
        value: [],
        "@odata.deltaLink": "https://graph.example/long-name-recovery-2",
      })
      .mockResolvedValue({
        value: [],
        "@odata.deltaLink": "https://graph.example/long-name-recovery-3",
      });
    const recoveryExecutor = new SyncExecutor(
      harness.client,
      harness.scanner,
      recoveryState,
      "testVault",
      undefined,
      undefined,
      harness.diag as never,
      harness.fileManager as never,
      undefined,
      undefined,
      undefined,
      ANDROID,
    );
    let reviewedPlan: SyncPlan | null = null;
    const recoveryPreview = await recoveryExecutor.run(
      "manual",
      {
        onConfirmThreshold: async (plan) => {
          reviewedPlan = plan;
          await recoveryState.setPlanReviewBundle(
            plan.items,
            plan.canonicalReview!.counts,
            plan.scope!,
            plan.canonicalIdentity,
          );
          return false;
        },
      },
      false,
      undefined,
      { recoverV2CorruptState: true },
    );

    expect(recoveryPreview.message).toBe("result.pausedForReview");
    // The recovery plan already carries the visible skip (not a Download that
    // would prefetch or claim a dangling intent before execution converts it).
    expect(reviewedPlan!.items.filter((item) => item.path === LONG_NAME)).toEqual([
      expect.objectContaining({
        type: SyncActionType.SkipOneDriveInvalidName,
        path: LONG_NAME,
        reason: "reason.localFileNameTooLong",
      }),
    ]);
    expect(reviewedPlan!.items.some((item) =>
      item.path === LONG_NAME && item.type === SyncActionType.Download
    )).toBe(false);
  });
});
