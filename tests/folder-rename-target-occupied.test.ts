import "fake-indexeddb/auto";

import { describe, expect, it, vi } from "vitest";
import { TFolder } from "obsidian";
import { sha256Hex } from "../src/crypto";
import { I18n } from "../src/i18n";
import { canonicalPlanDigestV2 } from "../src/sync/canonical-plan-v2";
import { buildPendingIssueFromPlanItem } from "../src/sync/pending-issue-facts";
import {
  pendingIssueExitKind,
  resolvePendingIssueDisposition,
} from "../src/sync/sync-item-termination";
import {
  SyncActionType,
  type SyncPlanItem,
  type SyncScope,
} from "../src/sync/types";
import {
  formatPendingIssueChipLabel,
  isDecisionRowKey,
  resolvePendingIssueChipLabel,
} from "../src/ui/sync-view";
import type { DriveItem } from "../src/onedrive/types";
import {
  findRemoteItemByPath,
  makeHarness,
  scope,
} from "./helpers/state-v2-activation-harness";

const NOTE_CONTENT = "0123456789";
const OCCUPANT_CONTENT = "blocker";

type MovedBy = "local" | "remote";
type OccupantKind = "file" | "folder";

const cases: ReadonlyArray<{
  movedBy: MovedBy;
  occupantKind: OccupantKind;
  issueCode: string;
  zh: (from: string, to: string) => string;
  en: (from: string, to: string) => string;
}> = [
  {
    movedBy: "remote",
    occupantKind: "folder",
    issueCode: "remote-rename-target-occupied-folder",
    zh: (from, to) =>
      `云端已把“${from}”移动或改名为“${to}”，但本机已有同名文件夹“${to}”，这次移动或改名暂时无法继续。请先把本机里的“${to}”移动或改名，再同步。`,
    en: (from, to) =>
      `The cloud has already moved or renamed “${from}” to “${to}”, but this device already has a same-named folder “${to}”. This move or rename cannot continue for now. Move or rename “${to}” on this device first, then sync again.`,
  },
  {
    movedBy: "remote",
    occupantKind: "file",
    issueCode: "remote-rename-target-occupied-file",
    zh: (from, to) =>
      `云端已把“${from}”移动或改名为“${to}”，但本机已有同名文件“${to}”，这次移动或改名暂时无法继续。请先把本机里的“${to}”移动或改名，再同步。`,
    en: (from, to) =>
      `The cloud has already moved or renamed “${from}” to “${to}”, but this device already has a same-named file “${to}”. This move or rename cannot continue for now. Move or rename “${to}” on this device first, then sync again.`,
  },
  {
    movedBy: "local",
    occupantKind: "folder",
    issueCode: "local-rename-target-occupied-folder",
    zh: (from, to) =>
      `本机已把“${from}”移动或改名为“${to}”，但云端已有同名文件夹“${to}”，这次移动或改名暂时无法继续。请先把云端的“${to}”移动或改名，再同步。`,
    en: (from, to) =>
      `This device has already moved or renamed “${from}” to “${to}”, but the cloud already has a same-named folder “${to}”. This move or rename cannot continue for now. Move or rename “${to}” in the cloud first, then sync again.`,
  },
  {
    movedBy: "local",
    occupantKind: "file",
    issueCode: "local-rename-target-occupied-file",
    zh: (from, to) =>
      `本机已把“${from}”移动或改名为“${to}”，但云端已有同名文件“${to}”，这次移动或改名暂时无法继续。请先把云端的“${to}”移动或改名，再同步。`,
    en: (from, to) =>
      `This device has already moved or renamed “${from}” to “${to}”, but the cloud already has a same-named file “${to}”. This move or rename cannot continue for now. Move or rename “${to}” in the cloud first, then sync again.`,
  },
];

function folderItem(
  id: string,
  name: string,
  parentId = scope.filesRootId,
): DriveItem {
  return {
    id,
    name,
    folder: {},
    parentReference: { id: parentId },
    eTag: `etag-${id}`,
    cTag: `ctag-${id}`,
  };
}

function fileItem(input: {
  id: string;
  name: string;
  parentId: string;
  content: string;
  hash: string;
}): DriveItem {
  return {
    id: input.id,
    name: input.name,
    size: new TextEncoder().encode(input.content).byteLength,
    file: { hashes: { sha256Hash: input.hash } },
    parentReference: { id: input.parentId },
    lastModifiedDateTime: "2026-08-07T00:00:00.000Z",
    eTag: `etag-${input.id}`,
    cTag: `ctag-${input.id}`,
    "@microsoft.graph.downloadUrl": `https://example.invalid/${input.id}`,
  };
}

async function activate(harness: ReturnType<typeof makeHarness>): Promise<void> {
  await harness.state.load();
  const result = await harness.executor.run(
    "manual",
    {},
    false,
    undefined,
    { activateV2State: true },
  );
  expect(result.success).toBe(true);
}

async function renameLocalFolder(
  harness: ReturnType<typeof makeHarness>,
  from: string,
  to: string,
): Promise<void> {
  await (harness.scanner.vault as unknown as {
    rename: (file: TFolder, target: string) => Promise<void>;
  }).rename(new TFolder(from), to);
}

function installI18n(
  harness: ReturnType<typeof makeHarness>,
  language: "zh-cn" | "en",
): I18n {
  const i18n = new I18n(language);
  Object.assign(harness.executor as unknown as { i18n?: I18n }, { i18n });
  return i18n;
}

function clearMutationCalls(harness: ReturnType<typeof makeHarness>): void {
  harness.mutations.uploadFile.mockClear();
  harness.mutations.downloadFile.mockClear();
  harness.mutations.deleteItem.mockClear();
  harness.mutations.moveItemById.mockClear();
  harness.fileManager.trashFile.mockClear();
  harness.scanner.vault.rename.mockClear();
  harness.hostWrites.splice(0);
}

function expectNoContentMutation(
  harness: ReturnType<typeof makeHarness>,
): void {
  expect(harness.mutations.uploadFile).not.toHaveBeenCalled();
  expect(harness.mutations.downloadFile).not.toHaveBeenCalled();
  expect(harness.mutations.deleteItem).not.toHaveBeenCalled();
  expect(harness.mutations.moveItemById).not.toHaveBeenCalled();
  expect(harness.fileManager.trashFile).not.toHaveBeenCalled();
  expect(harness.hostWrites).toEqual([]);
}

async function prepareRound(
  movedBy: MovedBy,
  occupantKind: OccupantKind,
  to: string,
) {
  const harness = makeHarness({
    initialFiles: { "Notes/a.md": NOTE_CONTENT },
    remoteFileContents: { "Notes/a.md": NOTE_CONTENT },
  });
  await activate(harness);
  installI18n(harness, "zh-cn");
  let occupantId = "";
  if (movedBy === "remote") {
    harness.remoteItemState.find((item) => item.id === "folder-notes")!.name = to;
    if (occupantKind === "folder") {
      harness.localFolderPaths.add(to);
    } else {
      const bytes = new TextEncoder().encode(OCCUPANT_CONTENT);
      harness.files.set(to, OCCUPANT_CONTENT);
      harness.localEntryState.push({
        path: to,
        hash: await sha256Hex(bytes),
        size: bytes.byteLength,
        mtime: 1,
        binary: false,
      });
    }
  } else {
    await renameLocalFolder(harness, "Notes", to);
    expect(await harness.state.recordLocalFolderMoveHint("Notes", to)).toBe(true);
    if (occupantKind === "folder") {
      occupantId = "folder-occupant";
      harness.remoteItemState.push(folderItem(occupantId, to));
    } else {
      occupantId = "file-occupant";
      harness.remoteItemState.push(fileItem({
        id: occupantId,
        name: to,
        parentId: scope.filesRootId,
        content: OCCUPANT_CONTENT,
        hash: await sha256Hex(new TextEncoder().encode(OCCUPANT_CONTENT)),
      }));
    }
  }
  clearMutationCalls(harness);
  return { harness, occupantId };
}

describe("ordinary folder rename target occupancy (stable-id providers)", () => {
  it.each(cases)(
    "defers $movedBy move blocked by a $occupantKind through a read-only unsynced row",
    async ({ movedBy, occupantKind, issueCode, zh }) => {
      const from = "Notes";
      const to = occupantKind === "folder" ? "Archive" : "Archive File";
      const { harness } = await prepareRound(movedBy, occupantKind, to);

      const round = await harness.executor.run("manual");
      expect(round).toMatchObject({
        errors: 0,
        uploaded: 0,
        downloaded: 0,
        filesMoved: 0,
        foldersMoved: 0,
        deleted: 0,
        deferred: 1,
      });
      expectNoContentMutation(harness);
      const expectedPath = movedBy === "remote" ? from : to;
      expect(harness.state.pendingIssues).toEqual([
        expect.objectContaining({
          path: expectedPath,
          actionType: SyncActionType.FolderDeferred,
          issueCode,
          reason: zh(from, to),
        }),
      ]);
      const issue = harness.state.pendingIssues[0]!;
      expect(pendingIssueExitKind(issue.issueCode, null)).toBeNull();
      expect(resolvePendingIssueDisposition({
        issueCode: issue.issueCode,
        actionType: issue.actionType,
        reason: issue.reason,
        hasRenderableExit: false,
      })).toBe("retryable-external");
      expect((await harness.executor.getStaleIdentityResolutionSnapshot(
        issue.path,
      )).snapshot).toBeNull();
      const translator = new I18n("zh-cn");
      expect(formatPendingIssueChipLabel(
        issue,
        translator.t.bind(translator),
      )).toBe("未同步");
      expect(isDecisionRowKey(
        `issue:folderDeferred:${issue.issueCode}:${issue.path}`,
      )).toBe(false);
      const next = await harness.executor.run("manual");
      expect(next).toMatchObject({
        errors: 0,
        foldersMoved: 0,
        filesMoved: 0,
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
        deferred: 1,
      });
      expectNoContentMutation(harness);
      expect(harness.state.pendingIssues).toEqual([
        expect.objectContaining({ issueCode, reason: zh(from, to) }),
      ]);
    },
    120_000,
  );
});

describe("ordinary folder rename collision pending-row contract", () => {
  it("builds both languages from the structured facts, never from the path strings", () => {
    for (const row of cases) {
      const facts = {
        movedBy: row.movedBy,
        fromPath: "项目草稿",
        toPath: "发布成稿",
        occupantKind: row.occupantKind,
      };
      const item = {
        type: SyncActionType.FolderDeferred,
        path: row.movedBy === "remote" ? facts.fromPath : facts.toPath,
        reason: "reason.folder.rename-target-occupied",
        folderRenameTargetOccupied: facts,
      } as unknown as SyncPlanItem;
      for (const language of ["zh-cn", "en"] as const) {
        const i18n = new I18n(language);
        const issue = buildPendingIssueFromPlanItem(
          item,
          (key, params) => i18n.t(key, params),
          1,
        );
        expect(issue).toMatchObject({
          path: row.movedBy === "remote" ? facts.fromPath : facts.toPath,
          issueCode: row.issueCode,
          reason: language === "zh-cn"
            ? row.zh(facts.fromPath, facts.toPath)
            : row.en(facts.fromPath, facts.toPath),
        });
      }
    }
  });

  it("stays an unsynced, collapsed, action-less issue row while old target occupancy keeps its exit", () => {
    const zh = new I18n("zh-cn");
    for (const row of cases) {
      const issue = {
        actionType: SyncActionType.FolderDeferred,
        issueCode: row.issueCode,
      };
      expect(formatPendingIssueChipLabel(issue, zh.t.bind(zh))).toBe("未同步");
      expect(resolvePendingIssueChipLabel(issue, true, zh.t.bind(zh)))
        .toBe("未同步");
      expect(pendingIssueExitKind(row.issueCode, null)).toBeNull();
      expect(isDecisionRowKey(
        `issue:folderDeferred:${row.issueCode}:Archive`,
      )).toBe(false);
    }
    expect(formatPendingIssueChipLabel({
      actionType: SyncActionType.FolderDeferred,
      issueCode: "target-occupied",
    }, zh.t.bind(zh))).toBe("待确认");
    expect(pendingIssueExitKind("target-occupied", null))
      .toBe("stale-identity-keep-both");
    expect(isDecisionRowKey("issue:folderDeferred:target-occupied:Notes"))
      .toBe(true);
  });

  it("binds the structured rename facts into the canonical plan digest", () => {
    const planScope: SyncScope = {
      accountId: "account",
      driveId: "drive",
      vaultFolderId: "vault",
      filesRootId: "root",
    };
    const item = (occupantKind: OccupantKind) => ({
      type: SyncActionType.FolderDeferred,
      path: "Published",
      reason: "reason.folder.rename-target-occupied",
      folderRenameTargetOccupied: {
        movedBy: "local",
        fromPath: "Draft",
        toPath: "Published",
        occupantKind,
      },
    }) as unknown as SyncPlanItem;
    const digest = (occupantKind: OccupantKind) => canonicalPlanDigestV2({
      items: [item(occupantKind)],
      lastTotalFiles: 1,
      scope: planScope,
      sourceCommitSeq: 1,
    });
    const folderDigest = digest("folder");
    const fileDigest = digest("file");
    expect(folderDigest).not.toBe(fileDigest);
    const parsed = JSON.parse(folderDigest) as { items: object[] };
    expect(Object.keys(parsed.items[0]!)).toContain(
      "folderRenameTargetOccupied",
    );
  });
});

describe("ordinary folder rename collision clears after the occupant moves away", () => {
  it("cloud rename blocked by a local occupant with a local-only child stays read-only", async () => {
    const from = "Notes";
    const to = "Archive";
    const { harness } = await prepareRound("remote", "folder", to);
    harness.localFolderPaths.add(`${to}/Child`);
    const createRemoteFolder = harness.client.createFolderByParentId as unknown as
      ReturnType<typeof vi.fn>;
    createRemoteFolder.mockClear();

    const first = await harness.executor.run("manual");
    expect(first).toMatchObject({
      errors: 0,
      deferred: 1,
      foldersCreated: 0,
      foldersMoved: 0,
    });
    expect(createRemoteFolder).not.toHaveBeenCalled();
    expect(harness.state.pendingIssues).toEqual([
      expect.objectContaining({
        path: from,
        issueCode: "remote-rename-target-occupied-folder",
      }),
    ]);
    expect(findRemoteItemByPath(harness.remoteItemState, `${to}/Child`))
      .toBeNull();
    expect(harness.localFolderPaths.has(`${to}/Child`)).toBe(true);
  }, 120_000);

  it("local rename blocked by a cloud occupant with a cloud-only child stays read-only", async () => {
    const from = "Notes";
    const to = "Archive";
    const { harness, occupantId } = await prepareRound("local", "folder", to);
    harness.remoteItemState.push(
      folderItem("folder-occupant-child", "Child", occupantId),
    );
    const createRemoteFolder = harness.client.createFolderByParentId as unknown as
      ReturnType<typeof vi.fn>;
    createRemoteFolder.mockClear();

    const first = await harness.executor.run("manual");
    expect(first).toMatchObject({
      errors: 0,
      deferred: 1,
      foldersCreated: 0,
      foldersMoved: 0,
    });
    expect(createRemoteFolder).not.toHaveBeenCalled();
    expect(harness.state.pendingIssues).toEqual([
      expect.objectContaining({
        path: to,
        issueCode: "local-rename-target-occupied-folder",
      }),
    ]);
    expect(harness.localFolderPaths.has(`${to}/Child`)).toBe(false);
  }, 120_000);

  it("completes the cloud rename in the next ordinary round without touching content", async () => {
    const from = "Notes";
    const to = "Archive";
    const { harness } = await prepareRound("remote", "folder", to);
    const first = await harness.executor.run("manual");
    expect(first).toMatchObject({
      errors: 0,
      deferred: 1,
      foldersMoved: 0,
      foldersCreated: 0,
    });
    expectNoContentMutation(harness);
    expect(harness.state.pendingIssues).toEqual([
      expect.objectContaining({
        path: from,
        issueCode: "remote-rename-target-occupied-folder",
      }),
    ]);
    expect(harness.localFolderPaths.has(to)).toBe(true);
    harness.localFolderPaths.delete(to);
    harness.localFolderPaths.add("Elsewhere");
    const next = await harness.executor.run("manual");
    expect(next).toMatchObject({
      errors: 0,
      uploaded: 0,
      downloaded: 0,
      filesMoved: 0,
      foldersCreated: 1,
      foldersMoved: 1,
      deleted: 0,
      deferred: 0,
    });
    expect(harness.mutations.moveItemById).not.toHaveBeenCalled();
    expect(harness.mutations.uploadFile).not.toHaveBeenCalled();
    expect(harness.mutations.downloadFile).not.toHaveBeenCalled();
    expect(harness.mutations.deleteItem).not.toHaveBeenCalled();
    expect(harness.fileManager.trashFile).not.toHaveBeenCalled();
    expect(harness.hostWrites).toEqual([]);
    expect(harness.state.pendingIssues).toEqual([]);
    expect(findRemoteItemByPath(harness.remoteItemState, to)?.id)
      .toBe("folder-notes");
    expect(harness.files.get("Archive/a.md")).toBe(NOTE_CONTENT);
    expect(harness.localFolderPaths.has("Archive")).toBe(true);
    expect(harness.localFolderPaths.has("Notes")).toBe(false);
    expect(Object.values(
      harness.state.getCommittedV2Envelope()!.folderAnchors!.byAnchorId,
    ).map((anchor) => `${anchor.lastPath}:${anchor.remoteId}`))
      .toContain("Archive:folder-notes");

    const stable = await harness.executor.run("manual");
    expect(stable).toMatchObject({
      errors: 0,
      foldersMoved: 0,
      filesMoved: 0,
      uploaded: 0,
      downloaded: 0,
      deleted: 0,
      deferred: 0,
    });
    expect(harness.state.pendingIssues).toEqual([]);
  }, 120_000);

  it("completes the local rename in the next ordinary round without touching content", async () => {
    const from = "Notes";
    const to = "Archive";
    const { harness, occupantId } = await prepareRound("local", "folder", to);
    const first = await harness.executor.run("manual");
    expect(first).toMatchObject({
      errors: 0,
      deferred: 1,
      foldersMoved: 0,
    });
    expectNoContentMutation(harness);
    expect(harness.state.pendingIssues).toEqual([
      expect.objectContaining({
        path: to,
        issueCode: "local-rename-target-occupied-folder",
      }),
    ]);
    expect(Object.values(
      harness.state.getCommittedV2Envelope()!.folderAnchors!.byAnchorId,
    ).map((anchor) => `${anchor.lastPath}:${anchor.remoteId}`))
      .toEqual(["Notes:folder-notes"]);

    harness.remoteItemState.find((item) => item.id === occupantId)!.name =
      "Elsewhere";
    const next = await harness.executor.run("manual");
    expect(next).toMatchObject({
      errors: 0,
      uploaded: 0,
      downloaded: 0,
      filesMoved: 0,
      foldersMoved: 1,
      deleted: 0,
      deferred: 0,
    });
    expect(harness.mutations.moveItemById).toHaveBeenCalledTimes(1);
    expect(harness.mutations.uploadFile).not.toHaveBeenCalled();
    expect(harness.mutations.downloadFile).not.toHaveBeenCalled();
    expect(harness.mutations.deleteItem).not.toHaveBeenCalled();
    expect(harness.fileManager.trashFile).not.toHaveBeenCalled();
    expect(harness.hostWrites).toEqual([]);
    expect(harness.state.pendingIssues).toEqual([]);
    expect(findRemoteItemByPath(harness.remoteItemState, to)?.id)
      .toBe("folder-notes");
    expect(findRemoteItemByPath(harness.remoteItemState, "Elsewhere")?.id)
      .toBe(occupantId);
    expect(harness.files.get("Archive/a.md")).toBe(NOTE_CONTENT);
    expect(harness.localFolderPaths.has("Archive")).toBe(true);
    expect(harness.localFolderPaths.has("Notes")).toBe(false);
    expect(Object.values(
      harness.state.getCommittedV2Envelope()!.folderAnchors!.byAnchorId,
    ).map((anchor) => `${anchor.lastPath}:${anchor.remoteId}`))
      .toContain("Archive:folder-notes");

    const stable = await harness.executor.run("manual");
    expect(stable).toMatchObject({
      errors: 0,
      foldersMoved: 0,
      filesMoved: 0,
      uploaded: 0,
      downloaded: 0,
      deleted: 0,
      deferred: 0,
    });
    expect(harness.state.pendingIssues).toEqual([]);
  }, 120_000);
});
