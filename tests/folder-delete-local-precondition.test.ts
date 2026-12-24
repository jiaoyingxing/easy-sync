// 云端删除文件夹 → 本机跟随删除的「账实对齐」合同（Issue #35）。
//
// 现场：云端文件夹被删，本机同路径只剩空壳；账本里还有无法被这条文件夹
// 回执机械吸收的后代（仍然存活的远端身份，或空壳里还有没被普通计划结算的
// 目录）。旧行为先按磁盘判空删掉本机空壳、写回执，归约层再拒绝，整轮失败
// 并暂停自动同步。合同：
//   - 本机侧删壳前必须先用归约层同一份已提交子树预检；有 blocker 就零写入
//     延后，不得先动本机；
//   - 空壳判断必须是三值：真空／真不空／读不出来；读不出来只延后 + 诊断；
//   - 只剩纯空子目录的空壳树按逐层证明为空回收，不碰任何文件。

import { describe, expect, it, vi } from "vitest";
import { TFolder, TFile } from "obsidian";
import { SyncExecutor } from "../src/sync/sync-executor";
import type { LocalScanner } from "../src/sync/local-scanner";
import {
  DEFAULT_AUTOMATIC_HANDLING_POLICY,
} from "../src/sync/automatic-handling-policy";
import type {
  BaseFileEntry,
  RemoteFileEntry,
  RemoteFolderEntry,
  SyncScope,
} from "../src/sync/types";
import {
  makeActiveV2State,
  makeMockOneDrive,
  TEST_SYNC_SCOPE,
} from "./helpers/sync-safety-harness";

const ROOT = TEST_SYNC_SCOPE.filesRootId;
const FOLDER_PATH = "Attachments";
const FOLDER_ID = "folder-attachments";
const FILE_ID = "file-photo";
const OLD_FILE_PATH = "Attachments/photo.pdf";
const MOVED_FILE_PATH = "Elsewhere/photo.pdf";
const ELSEWHERE_ID = "folder-elsewhere";
const HASH = "11".repeat(32);
const SIZE = 7;

type LocalStore = {
  folders: Set<string>;
  files: Map<string, ArrayBuffer>;
  adapter: Record<string, unknown>;
  vault: Record<string, unknown>;
  fileManager: { trashFile: ReturnType<typeof vi.fn> };
  hasFolder(path: string): boolean;
  hasFile(path: string): boolean;
};

function parentPath(path: string): string {
  const at = path.lastIndexOf("/");
  return at < 0 ? "" : path.slice(0, at);
}

function makeLocalStore(input: {
  folders?: string[];
  files?: Record<string, string>;
  listErrorPath?: string;
  unindexedFolders?: string[];
}): LocalStore {
  const folders = new Set(input.folders ?? []);
  const files = new Map(
    Object.entries(input.files ?? {}).map(([path, content]) => [
      path,
      new TextEncoder().encode(content).buffer,
    ]),
  );
  const adapter = {
    exists: vi.fn(async (path: string) =>
      folders.has(path) || files.has(path)),
    stat: vi.fn(async (path: string) =>
      folders.has(path)
        ? { type: "folder", size: 0, mtime: 1, ctime: 1 }
        : files.has(path)
          ? {
              type: "file",
              size: files.get(path)!.byteLength,
              mtime: 1,
              ctime: 1,
            }
          : null),
    list: vi.fn(async (path: string) => {
      if (input.listErrorPath === path) {
        throw new Error(`EACCES: ${path}`);
      }
      return {
        files: [...files.keys()].filter((entry) => parentPath(entry) === path),
        folders: [...folders].filter((entry) => parentPath(entry) === path),
      };
    }),
    readBinary: vi.fn(async (path: string) => {
      const bytes = files.get(path);
      if (!bytes) throw new Error(`missing ${path}`);
      return bytes.slice(0);
    }),
    writeBinary: vi.fn(async (path: string, bytes: ArrayBuffer) => {
      files.set(path, bytes.slice(0));
    }),
    remove: vi.fn(async (path: string) => {
      files.delete(path);
    }),
    rename: vi.fn(async (from: string, to: string) => {
      const bytes = files.get(from);
      if (!bytes) throw new Error(`missing ${from}`);
      files.set(to, bytes);
      files.delete(from);
    }),
    rmdir: vi.fn(async (path: string) => {
      if (folders.has(path)) folders.delete(path);
    }),
  };
  const vault = {
    configDir: ".obsidian",
    adapter,
    // Empty directories the host never indexed (external sync client shape):
    // the adapter sees them, `getAbstractFileByPath` returns null.
    getAbstractFileByPath: vi.fn((path: string) =>
      folders.has(path) && !(input.unindexedFolders ?? []).includes(path)
        ? new TFolder(path)
        : files.has(path)
          ? new TFile(path)
          : null),
    getFiles: vi.fn(() => [] as TFile[]),
    getName: vi.fn(() => "testVault"),
  };
  const fileManager = {
    trashFile: vi.fn(async (folder: TFolder) => {
      for (const path of [...folders]) {
        if (path === folder.path || path.startsWith(`${folder.path}/`)) {
          folders.delete(path);
        }
      }
      for (const path of [...files.keys()]) {
        if (path === folder.path || path.startsWith(`${folder.path}/`)) {
          files.delete(path);
        }
      }
    }),
  };
  return {
    folders,
    files,
    adapter,
    vault,
    fileManager,
    hasFolder: (path) => folders.has(path),
    hasFile: (path) => files.has(path),
  };
}

// No fingerprint and an older version token: this descendant's download stays a
// genuine content race (transient defer), which is the state this file's subject
// needs. 2026-12-12: byte-count disagreements are no longer classified as races,
// so the fixture encodes the race the way the product now recognises it.
function movedRemoteFile(): RemoteFileEntry {
  return {
    path: MOVED_FILE_PATH,
    driveId: FILE_ID,
    parentId: ELSEWHERE_ID,
    size: SIZE,
    mtime: 1,
    eTag: "etag-photo-old",
    cTag: "ctag-photo-old",
  };
}

function elsewhereFolder(): RemoteFolderEntry {
  return {
    path: "Elsewhere",
    driveId: ELSEWHERE_ID,
    parentId: ROOT,
    name: "Elsewhere",
    eTag: "etag-elsewhere",
    cTag: "ctag-elsewhere",
  };
}

function oldBaseEntry(): BaseFileEntry {
  return {
    path: OLD_FILE_PATH,
    hash: HASH,
    size: SIZE,
    eTag: "etag-old",
  };
}

function folderAnchor() {
  return {
    remoteId: FOLDER_ID,
    lastPath: FOLDER_PATH,
    parentId: ROOT,
    eTag: "etag-folder",
  };
}

function makeExecutor(input: {
  liveDescendantIdentity: boolean;
  folders: string[];
  files?: Record<string, string>;
  skippedLarge?: string[];
  listErrorPath?: string;
  unindexedFolders?: string[];
}) {
  const local = makeLocalStore({
    folders: input.folders,
    files: input.files,
    listErrorPath: input.listErrorPath,
    unindexedFolders: input.unindexedFolders,
  });
  const remoteEntries = input.liveDescendantIdentity
    ? [movedRemoteFile()]
    : [];
  const baseEntries = input.liveDescendantIdentity ? [oldBaseEntry()] : [];
  const state = makeActiveV2State(remoteEntries, baseEntries, {
    remoteFolders: input.liveDescendantIdentity ? [elsewhereFolder()] : [],
    folderAnchors: [folderAnchor()],
    ...(input.liveDescendantIdentity
      ? {
          staleFileAnchors: [{
            path: OLD_FILE_PATH,
            remoteId: FILE_ID,
            eTag: "etag-old",
          }],
        }
      : {}),
  });
  const pendingIssues: Array<{
    path: string;
    reason?: string;
    issueCode?: string;
  }> = [];
  (state as unknown as { reconcilePendingIssues: unknown })
    .reconcilePendingIssues = vi.fn(async (issues: typeof pendingIssues) => {
      pendingIssues.push(...issues);
    });
  const deleteItem = vi.fn(async () => undefined);
  const provider = makeMockOneDrive({
    deleteItem,
    hasDegradedDownloadPathThisRound: vi.fn().mockReturnValue(false),
    getDriveItemMetadataById: vi.fn(async (id: string) =>
      id === FILE_ID ? {
        id: FILE_ID,
        name: "photo.pdf",
        size: SIZE,
        file: { hashes: { sha256Hash: HASH } },
        parentReference: { id: ELSEWHERE_ID },
        eTag: "etag-photo",
        cTag: "ctag-photo",
      } : null),
    getRemoteItemMetadata: vi.fn(async (_vault: string, path: string) =>
      path === MOVED_FILE_PATH ? {
        id: FILE_ID,
        name: "photo.pdf",
        size: SIZE,
        file: { hashes: { sha256Hash: HASH } },
        parentReference: { id: ELSEWHERE_ID },
        eTag: "etag-photo",
        cTag: "ctag-photo",
      } : null),
    getFileMetadata: vi.fn(async (_vault: string, path: string) =>
      path === MOVED_FILE_PATH ? {
        path,
        driveId: FILE_ID,
        parentId: ELSEWHERE_ID,
        size: SIZE,
        mtime: 1,
        eTag: "etag-photo",
        sha256Hash: HASH,
      } : null),
    downloadFileToPath: vi.fn(async (
      _vault: string,
      _remotePath: string,
      localPath: string,
      _adapter: unknown,
      _u?: string,
      _d?: string,
      size = 0,
    ) => {
      local.files.set(
        localPath,
        new Uint8Array(size || SIZE).buffer,
      );
      return { size: size || SIZE, hash: HASH };
    }),
  });
  const scanner = {
    vault: local.vault,
    scanAll: vi.fn().mockResolvedValue({
      entries: Object.keys(input.files ?? {})
        .filter((path) => !(input.skippedLarge ?? []).includes(path))
        .map((path) => ({
          path,
          hash: HASH,
          size: SIZE,
          mtime: 1,
          binary: false,
        })),
      folders: input.folders.map((path) => ({ path })),
      folderScanComplete: true,
      folderScanFailures: [],
      skippedLarge: input.skippedLarge ?? [],
      failedPaths: [],
      skippedCount: 0,
      complete: true,
    }),
    scanFile: vi.fn(async (path: string) =>
      local.files.has(path)
        ? {
            path,
            hash: HASH,
            size: local.files.get(path)!.byteLength,
            mtime: 1,
            binary: false,
          }
        : null),
    inspectFile: vi.fn(async (path: string) =>
      local.files.has(path)
        ? {
            status: "present" as const,
            entry: {
              path,
              hash: HASH,
              size: local.files.get(path)!.byteLength,
              mtime: 1,
              binary: true,
            },
          }
        : { status: "missing" as const }),
    shouldSyncFolderPath: vi.fn().mockReturnValue(true),
  } as unknown as LocalScanner;
  const executor = new SyncExecutor(
    provider,
    scanner,
    state,
    "testVault",
    undefined,
    undefined,
    undefined,
    local.fileManager as never,
  );
  executor.setAutomaticHandlingPolicy({
    ...DEFAULT_AUTOMATIC_HANDLING_POLICY,
    autoDeleteLocalFiles: true,
  });
  return { executor, local, pendingIssues, deleteItem, state };
}

describe("cloud-deleted folder: local follow-delete precondition", () => {
  it("defers instead of deleting the local shell while a committed descendant identity is still live", async () => {
    const { executor, local } = makeExecutor({
      liveDescendantIdentity: true,
      folders: [FOLDER_PATH],
    });

    const result = await executor.run("manual", {});

    // 修复前：本机空壳先被删掉，回执写入后归约层拒绝，整轮失败并留下账本。
    // 修复后：前置闸看到已提交后代仍持有远端身份，零写入延后。
    expect(result.errors).toBe(0);
    expect(result.foldersDeleted ?? 0).toBe(0);
    expect(local.hasFolder(FOLDER_PATH)).toBe(true);
    expect(local.fileManager.trashFile).not.toHaveBeenCalled();
  });

  it("still deletes the empty local shell when no committed descendant blocks it", async () => {
    const { executor, local } = makeExecutor({
      liveDescendantIdentity: false,
      folders: [FOLDER_PATH],
    });

    const result = await executor.run("manual", {});

    expect(result.errors).toBe(0);
    expect(result.foldersDeleted).toBe(1);
    expect(local.hasFolder(FOLDER_PATH)).toBe(false);
  });

  it("removes a shell tree that contains only empty subfolders", async () => {
    const { executor, local } = makeExecutor({
      liveDescendantIdentity: false,
      folders: [FOLDER_PATH, `${FOLDER_PATH}/Sub`],
    });

    const result = await executor.run("manual", {});

    // 修复前：adapter.list 看到 folders 非空 ⇒「Local folder is not confirmed empty」硬失败。
    // 修复后：逐层证明为空，先删空子目录，再删父壳。
    expect(result.errors).toBe(0);
    expect(result.foldersDeleted).toBe(1);
    expect(local.hasFolder(FOLDER_PATH)).toBe(false);
    expect(local.hasFolder(`${FOLDER_PATH}/Sub`)).toBe(false);
  });

  it("defers with a diagnostic when the local folder listing cannot be read", async () => {
    const { executor, local, pendingIssues } = makeExecutor({
      liveDescendantIdentity: false,
      folders: [FOLDER_PATH],
      listErrorPath: FOLDER_PATH,
    });

    const result = await executor.run("manual", {});

    // 修复前：读失败被当成「非空」，硬失败。
    // 修复后：unknown ⇒ 延后 + 待处理说明，不动目录、不写账本。
    expect(result.errors).toBe(0);
    expect(result.deferred).toBeGreaterThanOrEqual(1);
    expect(local.hasFolder(FOLDER_PATH)).toBe(true);
    expect(
      pendingIssues.some((issue) =>
        issue.path === FOLDER_PATH
        && issue.reason === "reason.folder.local-inspection-failed"),
    ).toBe(true);
  });

  it("keeps the shell when a real file is still inside (even if the planner skipped it)", async () => {
    const { executor, local } = makeExecutor({
      liveDescendantIdentity: false,
      folders: [FOLDER_PATH],
      files: { [`${FOLDER_PATH}/big.bin`]: "payload" },
      skippedLarge: [`${FOLDER_PATH}/big.bin`],
    });

    const result = await executor.run("manual", {});

    // 修复前：本机有文件 ⇒「Local folder is not confirmed empty」硬失败。
    // 修复后：真不空 ⇒ 保留并延后，文件与目录都不动。
    expect(result.errors).toBe(0);
    expect(result.deferred).toBeGreaterThanOrEqual(1);
    expect(local.hasFolder(FOLDER_PATH)).toBe(true);
    expect(local.hasFile(`${FOLDER_PATH}/big.bin`)).toBe(true);
    expect(local.fileManager.trashFile).not.toHaveBeenCalled();
  });

  it("removes an empty shell the host never indexed through the non-recursive adapter remove", async () => {
    // 2026-12-13 现场：Windows + OneDrive，云端删了文件夹，本机只剩空目录；
    // 空目录是外部同步客户端留下的、宿主从未登记，`getAbstractFileByPath` 为
    // null。修复前这里抛「无法安全移入废纸篓」，每轮失败，行一直挂着。
    const { executor, local } = makeExecutor({
      liveDescendantIdentity: false,
      folders: [FOLDER_PATH],
      unindexedFolders: [FOLDER_PATH],
    });

    const result = await executor.run("manual", {});

    expect(result.errors).toBe(0);
    expect(result.foldersDeleted).toBe(1);
    expect(local.hasFolder(FOLDER_PATH)).toBe(false);
    expect(local.fileManager.trashFile).not.toHaveBeenCalled();
    expect(local.adapter.rmdir).toHaveBeenCalledWith(FOLDER_PATH, false);
  });

  it("removes a multi-level unindexed shell tree child-first through the adapter", async () => {
    const { executor, local } = makeExecutor({
      liveDescendantIdentity: false,
      folders: [FOLDER_PATH, `${FOLDER_PATH}/Sub`],
      unindexedFolders: [FOLDER_PATH, `${FOLDER_PATH}/Sub`],
    });

    const result = await executor.run("manual", {});

    expect(result.errors).toBe(0);
    expect(local.hasFolder(FOLDER_PATH)).toBe(false);
    expect(local.hasFolder(`${FOLDER_PATH}/Sub`)).toBe(false);
    expect(local.adapter.rmdir).toHaveBeenCalledWith(`${FOLDER_PATH}/Sub`, false);
    expect(local.adapter.rmdir).toHaveBeenCalledWith(FOLDER_PATH, false);
  });
});
