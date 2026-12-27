// 文件夹同步 Slice 4：情况一 A（不同路径保留两个）与已释放文件保持仅云端。
//
// 这一组从执行器入口跑真实轮次，覆盖两条用户可观察结果：
//   1. active-forget 只退休旧跟踪；旧云端文件夹保留，下一轮普通同步把它重新
//      下载回旧路径，本机最终看到两个文件夹，任何一侧的独有内容都不删；
//   2. 已释放（仅云端）文件在旧文件夹重新出现/同路径文件夹身份替换后保持仅
//      云端，不因文件夹重新采纳而重新下载。
import "fake-indexeddb/auto";

import { describe, expect, it } from "vitest";
import { TFolder } from "obsidian";
import { sha256Hex } from "../src/crypto";
import {
  emptyCloudOnlyRecordsV1,
  upsertCloudOnlyEntryV1,
  type CloudOnlyEntryV1,
} from "../src/sync/cloud-only-records";
import type { DriveItem } from "../src/onedrive/types";
import {
  baseA,
  findRemoteItemByPath,
  hashA,
  localA,
  makeHarness,
  readySnapshot,
  remoteItems,
  scope,
} from "./helpers/state-v2-activation-harness";

const NOTE_CONTENT = "0123456789";
const PDF_CONTENT = "released-pdf-payload";
const EXTRA_CONTENT = "0123456789b";
const ARCHIVE_CONTENT = "archive-occupant";

const noteHash = await sha256Hex(new TextEncoder().encode(NOTE_CONTENT).buffer);
const extraHash = await sha256Hex(new TextEncoder().encode(EXTRA_CONTENT).buffer);
const pdfHash = await sha256Hex(new TextEncoder().encode(PDF_CONTENT).buffer);
const archiveHash = await sha256Hex(
  new TextEncoder().encode(ARCHIVE_CONTENT).buffer,
);

function cloudOnlyFamily(
  entries: Array<Pick<CloudOnlyEntryV1, "path" | "remoteId"> & Partial<CloudOnlyEntryV1>>,
) {
  let family = emptyCloudOnlyRecordsV1(scope);
  for (const input of entries) {
    family = upsertCloudOnlyEntryV1(family, {
      version: 1,
      size: new TextEncoder().encode(PDF_CONTENT).byteLength,
      eTag: "etag-big",
      recordedAt: 1,
      lastRemoteSeenAt: 1,
      source: "evicted",
      ...input,
    })!;
  }
  return family;
}

async function activate(harness: ReturnType<typeof makeHarness>): Promise<void> {
  await harness.state.load();
  expect((await harness.executor.run(
    "manual",
    {},
    false,
    undefined,
    { activateV2State: true },
  )).success).toBe(true);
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

function folderItem(
  id: string,
  name: string,
  parentId: string,
  eTag = `etag-${id}`,
): DriveItem {
  return {
    id,
    name,
    folder: {},
    parentReference: { id: parentId },
    eTag,
    cTag: `ctag-${id}`,
  };
}

function fileItem(input: {
  id: string;
  name: string;
  parentId: string;
  content: string;
  hash: string;
  eTag?: string;
}): DriveItem {
  return {
    id: input.id,
    name: input.name,
    size: new TextEncoder().encode(input.content).byteLength,
    file: { hashes: { sha256Hash: input.hash } },
    parentReference: { id: input.parentId },
    lastModifiedDateTime: "2026-08-07T00:00:00.000Z",
    eTag: input.eTag ?? `etag-${input.id}`,
    cTag: `ctag-${input.id}`,
    "@microsoft.graph.downloadUrl": `https://example.invalid/${input.id}`,
  };
}

/**
 * 模拟 main.ts 在每轮结束后的只读对账：本机真实存在才算「回来了」。
 * 执行器入口本身不调用它，轮级行为需要显式接上这一段。
 */
async function reconcileLikeProduction(
  harness: ReturnType<typeof makeHarness>,
): Promise<boolean> {
  return harness.state.reconcileCloudOnlyRecords((path) =>
    harness.localFolderPaths.has(path)
    || harness.files.has(path)
    || harness.localEntryState.some((entry) => entry.path === path));
}

async function retireActiveForget(
  harness: ReturnType<typeof makeHarness>,
  path: string,
  issueCode?: string,
): Promise<void> {
  if (issueCode) {
    expect(harness.state.pendingIssues).toEqual([
      expect.objectContaining({ path, issueCode }),
    ]);
  }
  const reviewed = readySnapshot(
    await harness.executor.getStaleIdentityResolutionSnapshot(path),
  );
  expect(reviewed).toMatchObject({ kind: "folder-active-forget", path });
  expect(await harness.executor.retireReviewedStaleIdentity(reviewed)).toBe(true);
}

function expectNoDeletions(harness: ReturnType<typeof makeHarness>): void {
  expect(harness.mutations.deleteItem).not.toHaveBeenCalled();
  expect(harness.fileManager.trashFile).not.toHaveBeenCalled();
}

describe("Slice 4: active-forget keeps both folders", () => {
  it("re-creates the old cloud folder at its old path after active-forget", async () => {
    // target-occupied：本机把 Notes 移到 Archive，云端目标位置被另一个仍在的
    // 文件夹占用。active-forget 后旧云端 Notes 必须保留，并在下一轮回到旧路径。
    const harness = makeHarness({
      initialFiles: { "Notes/a.md": NOTE_CONTENT },
      remoteFileContents: { "Notes/a.md": NOTE_CONTENT },
    });
    await activate(harness);

    await renameLocalFolder(harness, "Notes", "Archive");
    expect(await harness.state.recordLocalFolderMoveHint("Notes", "Archive"))
      .toBe(true);
    harness.remoteItemState.push(
      folderItem("folder-archive-occupant", "Archive", scope.filesRootId),
    );

    expect((await harness.executor.run("manual")).errors).toBe(0);
    await retireActiveForget(harness, "Notes", "target-occupied");
    expect(harness.state.pendingIssues).toEqual([]);
    // 忘记只退休本机跟踪；云端旧文件夹仍在。
    expect(findRemoteItemByPath(harness.remoteItemState, "Notes")?.id)
      .toBe("folder-notes");

    const next = await harness.executor.run("manual");
    expect(next.errors).toBe(0);

    // 本机最终同时看到旧路径的新文件夹和用户移动后的文件夹。
    expect(harness.localFolderPaths.has("Notes")).toBe(true);
    expect(harness.localFolderPaths.has("Archive")).toBe(true);
    expect(harness.localEntryState.map((entry) => entry.path))
      .toContain("Archive/a.md");
    expect(findRemoteItemByPath(harness.remoteItemState, "Notes")?.id)
      .toBe("folder-notes");
    expectNoDeletions(harness);
  });

  it("downloads the old folder's cloud-only content back to its old path", async () => {
    // 旧云端文件夹里有一个本机从未拿到的普通文件：它不属于本机移动的那棵
    // 子树，active-forget 后随旧文件夹一起重新下载，不被当作删除或冲突。
    const harness = makeHarness({
      initialFiles: { "Notes/a.md": NOTE_CONTENT },
      remoteFileContents: {
        "Notes/a.md": NOTE_CONTENT,
        "Notes/b.md": EXTRA_CONTENT,
        "Archive/cloud.md": ARCHIVE_CONTENT,
      },
    });
    await activate(harness);

    await renameLocalFolder(harness, "Notes", "Archive");
    expect(await harness.state.recordLocalFolderMoveHint("Notes", "Archive"))
      .toBe(true);
    harness.remoteItemState.push(
      fileItem({
        id: "file-b",
        name: "b.md",
        parentId: "folder-notes",
        content: EXTRA_CONTENT,
        hash: extraHash,
      }),
      folderItem("folder-archive-occupant", "Archive", scope.filesRootId),
      fileItem({
        id: "file-archive-cloud",
        name: "cloud.md",
        parentId: "folder-archive-occupant",
        content: ARCHIVE_CONTENT,
        hash: archiveHash,
      }),
    );

    expect((await harness.executor.run("manual")).errors).toBe(0);
    await retireActiveForget(harness, "Notes", "remote-subtree-changed");

    const next = await harness.executor.run("manual");
    expect(next.errors).toBe(0);
    expect(harness.localFolderPaths.has("Notes")).toBe(true);
    expect(harness.localFolderPaths.has("Archive")).toBe(true);
    // 旧文件夹的独有云端内容回到旧路径。
    expect(harness.files.get("Notes/b.md")).toBe(EXTRA_CONTENT);
    // 用户移动后的文件夹与本机文件仍在原位。
    expect(harness.files.get("Archive/a.md")).toBe(NOTE_CONTENT);
    expect(findRemoteItemByPath(harness.remoteItemState, "Archive/cloud.md")?.id)
      .toBe("file-archive-cloud");
    expect(findRemoteItemByPath(harness.remoteItemState, "Notes/b.md")?.id)
      .toBe("file-b");
    expectNoDeletions(harness);
  });

  it("keeps two copies when the two folders hold duplicate content", async () => {
    // 纯重复：旧云端文件夹里的 copy.md 与用户移动后的 a.md 字节相同。
    // 保留两个文件夹意味着两份内容都留下，不做去重或删除。
    const harness = makeHarness({
      initialFiles: { "Notes/a.md": NOTE_CONTENT },
      remoteFileContents: {
        "Notes/a.md": NOTE_CONTENT,
        "Notes/copy.md": NOTE_CONTENT,
      },
    });
    await activate(harness);

    await renameLocalFolder(harness, "Notes", "Archive");
    expect(await harness.state.recordLocalFolderMoveHint("Notes", "Archive"))
      .toBe(true);
    harness.remoteItemState.push(
      fileItem({
        id: "file-copy",
        name: "copy.md",
        parentId: "folder-notes",
        content: NOTE_CONTENT,
        hash: noteHash,
      }),
      folderItem("folder-archive-occupant", "Archive", scope.filesRootId),
    );

    expect((await harness.executor.run("manual")).errors).toBe(0);
    await retireActiveForget(harness, "Notes", "remote-subtree-changed");

    const next = await harness.executor.run("manual");
    expect(next.errors).toBe(0);
    expect(harness.localFolderPaths.has("Notes")).toBe(true);
    expect(harness.localFolderPaths.has("Archive")).toBe(true);
    expect(harness.files.get("Notes/copy.md")).toBe(NOTE_CONTENT);
    expect(harness.files.get("Archive/a.md")).toBe(NOTE_CONTENT);
    expect(findRemoteItemByPath(harness.remoteItemState, "Notes/copy.md")?.id)
      .toBe("file-copy");
    expectNoDeletions(harness);
  });
});

describe("Slice 4: released files stay cloud-only", () => {
  async function prepareReleasedFileHarness(
    options: { recordEvidence?: "strong" | "etag" } = {},
  ) {
    const harness = makeHarness({
      base: [
        { ...baseA, hash: hashA, size: localA.size, eTag: "etag-a" },
        {
          path: "Notes/big.pdf",
          hash: pdfHash,
          size: new TextEncoder().encode(PDF_CONTENT).byteLength,
          eTag: "etag-big",
        },
      ],
      local: [{ ...localA, hash: hashA, size: localA.size }],
      remoteItems: [
        ...remoteItems(hashA),
        fileItem({
          id: "file-big",
          name: "big.pdf",
          parentId: "folder-notes",
          content: PDF_CONTENT,
          hash: pdfHash,
          eTag: "etag-big",
        }),
      ],
      initialFiles: { "Notes/a.md": NOTE_CONTENT },
      remoteFileContents: {
        "Notes/a.md": NOTE_CONTENT,
        "Notes/big.pdf": PDF_CONTENT,
      },
      pluginData: {
        "easy-sync-cloud-only-records": cloudOnlyFamily([{
          path: "Notes/big.pdf",
          remoteId: "file-big",
          ...(options.recordEvidence === "etag" ? {} : { sha256Hash: pdfHash }),
        }]),
      },
    });
    await activate(harness);
    expect(harness.state.cloudOnlyPaths).toEqual(["Notes/big.pdf"]);
    expect(harness.localEntryState.some((entry) => entry.path === "Notes/big.pdf"))
      .toBe(false);
    return { harness };
  }

  function replaceNotesFolderWithNewChildIds(
    harness: ReturnType<typeof makeHarness>,
    bigPdfETag = "etag-big-v2",
  ): void {
    harness.remoteItemState.splice(0, harness.remoteItemState.length);
    const liveFolder = folderItem(
      "folder-notes-v2",
      "Notes",
      scope.filesRootId,
    );
    harness.remoteItemState.push(
      liveFolder,
      fileItem({
        id: "file-a-v2",
        name: "a.md",
        parentId: liveFolder.id,
        content: NOTE_CONTENT,
        hash: hashA,
      }),
      fileItem({
        id: "file-big-v2",
        name: "big.pdf",
        parentId: liveFolder.id,
        content: PDF_CONTENT,
        hash: pdfHash,
        eTag: bigPdfETag,
      }),
    );
  }

  it("keeps the released file cloud-only through active-forget and re-download", async () => {
    const { harness } = await prepareReleasedFileHarness();

    await renameLocalFolder(harness, "Notes", "Archive");
    expect(await harness.state.recordLocalFolderMoveHint("Notes", "Archive"))
      .toBe(true);
    harness.remoteItemState.push(
      folderItem("folder-archive-occupant", "Archive", scope.filesRootId),
    );

    expect((await harness.executor.run("manual")).errors).toBe(0);
    await retireActiveForget(harness, "Notes", "target-occupied");

    const next = await harness.executor.run("manual");
    expect(next.errors).toBe(0);
    // 旧文件夹回到旧路径，用户移动后的文件仍在...
    expect(harness.localFolderPaths.has("Notes")).toBe(true);
    expect(harness.files.get("Archive/a.md")).toBe(NOTE_CONTENT);
    // ...但已释放文件保持仅云端，记录不被破坏。
    expect(harness.files.has("Notes/big.pdf")).toBe(false);
    expect(
      harness.localEntryState.some((entry) => entry.path === "Notes/big.pdf"),
    ).toBe(false);
    expect(
      harness.mutations.downloadFile.mock.calls
        .map((call) => call[1])
        .filter((path) => path === "Notes/big.pdf"),
    ).toEqual([]);
    expect(harness.state.cloudOnlyPaths).toEqual(["Notes/big.pdf"]);
    expect(findRemoteItemByPath(harness.remoteItemState, "Notes/big.pdf")?.id)
      .toBe("file-big");

    // main.ts 每轮结束后的对账不得退休记录。
    await reconcileLikeProduction(harness);
    expect(harness.state.cloudOnlyPaths).toEqual(["Notes/big.pdf"]);

    const stable = await harness.executor.run("manual");
    expect(stable.errors).toBe(0);
    expect(harness.files.has("Notes/big.pdf")).toBe(false);
    expectNoDeletions(harness);
  });

  it("keeps the released file cloud-only when the folder identity is replaced", async () => {
    const { harness } = await prepareReleasedFileHarness();

    // 同一路径换了一个云端文件夹身份，子文件 id 不变。
    const oldFolderIndex = harness.remoteItemState.findIndex(
      (item) => item.id === "folder-notes",
    );
    harness.remoteItemState.splice(oldFolderIndex, 1);
    const liveFolder = folderItem(
      "folder-notes-v2",
      "Notes",
      scope.filesRootId,
    );
    harness.remoteItemState.push(liveFolder);
    harness.remoteItemState.find((item) => item.id === "file-a")!
      .parentReference = { id: liveFolder.id };
    harness.remoteItemState.find((item) => item.id === "file-big")!
      .parentReference = { id: liveFolder.id };

    const round = await harness.executor.run("manual");
    expect(round.errors).toBe(0);
    expect(harness.files.has("Notes/big.pdf")).toBe(false);
    expect(
      Object.values(
        harness.state.getCommittedV2Envelope()!.folderAnchors!.byAnchorId,
      ).map((anchor) => anchor.remoteId),
    ).toContain("folder-notes-v2");

    await reconcileLikeProduction(harness);
    expect(harness.state.cloudOnlyPaths).toEqual(["Notes/big.pdf"]);

    const stable = await harness.executor.run("manual");
    expect(stable.errors).toBe(0);
    expect(harness.files.has("Notes/big.pdf")).toBe(false);
    expectNoDeletions(harness);
  });

  it("keeps the released file cloud-only when the replacement changed child ids", async () => {
    const { harness } = await prepareReleasedFileHarness();

    // 同路径文件夹身份与子文件 id 都换了，但已释放文件的字节没变。
    replaceNotesFolderWithNewChildIds(harness);

    const round = await harness.executor.run("manual");
    expect(round.errors).toBe(0);
    expect(harness.files.has("Notes/big.pdf")).toBe(false);

    // 对账不得仅因云端身份变了就退休记录：同路径、同字节仍是同一份释放内容。
    await reconcileLikeProduction(harness);
    expect(harness.state.cloudOnlyPaths).toEqual(["Notes/big.pdf"]);

    const stable = await harness.executor.run("manual");
    expect(stable.errors).toBe(0);
    expect(harness.files.has("Notes/big.pdf")).toBe(false);
    expect(
      harness.localEntryState.some((entry) => entry.path === "Notes/big.pdf"),
    ).toBe(false);
    expect(findRemoteItemByPath(harness.remoteItemState, "Notes/big.pdf")?.id)
      .toBe("file-big-v2");
    expectNoDeletions(harness);
  });

  it("retires the record when only the eTag matches the replacement object", async () => {
    // 反例：同路径新对象、同大小、同 eTag，但记录没有强哈希也没有 cTag。
    // eTag 不是跨对象的内容证明，必须按不可证退休，让新对象走普通同步。
    const { harness } = await prepareReleasedFileHarness({
      recordEvidence: "etag",
    });
    replaceNotesFolderWithNewChildIds(harness, "etag-big");

    const round = await harness.executor.run("manual");
    expect(round.errors).toBe(0);
    // 本轮仍由 cloudOnlyPaths 抑制。
    expect(harness.files.has("Notes/big.pdf")).toBe(false);

    await reconcileLikeProduction(harness);
    expect(harness.state.cloudOnlyPaths).toEqual([]);

    const next = await harness.executor.run("manual");
    expect(next.errors).toBe(0);
    // 记录退休后，新对象按普通云端文件下载，不被旧记录永久隐藏。
    expect(harness.files.get("Notes/big.pdf")).toBe(PDF_CONTENT);
    expect(findRemoteItemByPath(harness.remoteItemState, "Notes/big.pdf")?.id)
      .toBe("file-big-v2");
    expectNoDeletions(harness);
  });
});
