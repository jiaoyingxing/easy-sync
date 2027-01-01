import { describe, expect, it, vi } from "vitest";
import { I18n } from "../src/i18n";
import { sha256Hex } from "../src/crypto";
import { SyncExecutor } from "../src/sync/sync-executor";
import type {
  BaseFileEntry,
  LocalFileEntry,
  RemoteFileEntry,
} from "../src/sync/types";
import {
  TEST_SYNC_SCOPE,
  emptyScanner,
  makeActiveV2State,
  makeMockAdapter,
  makeMockOneDrive,
} from "./helpers/sync-safety-harness";

function bytesOf(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer;
}

const notePath = "note.md";
const mtime = 1_760_000_000_000;

interface CopyRecord {
  version: 1;
  path: string;
  copyPath: string;
  kind: string;
  recordedAt: number;
}

async function makeHarness(options: {
  localText: string;
  remoteText: string | null;
  baseText: string;
  baseContentAvailable?: boolean;
}) {
  const localBytes = bytesOf(options.localText);
  const remoteBytes = options.remoteText === null
    ? null
    : bytesOf(options.remoteText);
  const baseBytes = bytesOf(options.baseText);
  const local: LocalFileEntry = {
    path: notePath,
    hash: await sha256Hex(localBytes),
    size: localBytes.byteLength,
    mtime,
    binary: false,
  };
  const remote: RemoteFileEntry | undefined = remoteBytes === null
    ? undefined
    : {
        path: notePath,
        driveId: "remote-note",
        parentId: TEST_SYNC_SCOPE.filesRootId,
        size: remoteBytes.byteLength,
        mtime: 1,
        eTag: "etag-remote",
        cTag: "ctag-remote",
        sha256Hash: await sha256Hex(remoteBytes),
      };
  const base: BaseFileEntry = {
    path: notePath,
    hash: await sha256Hex(baseBytes),
    size: baseBytes.byteLength,
    eTag: "etag-remote",
  };

  const files = new Map<string, ArrayBuffer>([[notePath, localBytes.slice(0)]]);
  const copyEntries: CopyRecord[] = [];
  const adapter = makeMockAdapter({
    exists: vi.fn(async (path: string) => files.has(path)),
    stat: vi.fn(async (path: string) => {
      const content = files.get(path);
      return content ? { size: content.byteLength, mtime } : null;
    }),
    read: vi.fn(async (path: string) => {
      const content = files.get(path);
      if (!content) throw new Error(`missing ${path}`);
      return new TextDecoder().decode(content);
    }),
    write: vi.fn(async (path: string, text: string) => {
      files.set(path, bytesOf(text));
    }),
    readBinary: vi.fn(async (path: string) => {
      const content = files.get(path);
      if (!content) throw new Error(`missing ${path}`);
      return content.slice(0);
    }),
    writeBinary: vi.fn(async (path: string, content: ArrayBuffer) => {
      files.set(path, content.slice(0));
    }),
    rename: vi.fn(async (from: string, to: string) => {
      const content = files.get(from);
      if (!content) throw new Error(`missing ${from}`);
      files.set(to, content);
      files.delete(from);
    }),
    remove: vi.fn(async (path: string) => {
      files.delete(path);
    }),
    mkdir: vi.fn(async () => undefined),
    list: vi.fn(async () => ({ files: [], folders: [] })),
  });

  const state = makeActiveV2State(remote ? [remote] : [], [base], {
    upsertPendingDeletes: vi.fn().mockResolvedValue(undefined),
    localOnlyCopyEntries: copyEntries,
    upsertLocalOnlyCopies: vi.fn(async (entries: CopyRecord[]) => {
      for (const entry of entries) {
        const index = copyEntries.findIndex((candidate) =>
          candidate.path === entry.path && candidate.copyPath === entry.copyPath);
        if (index >= 0) copyEntries[index] = { ...entry };
        else copyEntries.push({ ...entry });
      }
    }),
    getBaseContent: vi.fn(async () =>
      options.baseContentAvailable === false ? undefined : options.baseText),
  });

  const uploadFile = vi.fn();
  const downloadFile = vi.fn(async () => (remoteBytes ?? new ArrayBuffer(0)).slice(0));
  const onedrive = makeMockOneDrive({
    uploadFile,
    deleteItem: vi.fn(),
    downloadFile,
    getFileMetadata: vi.fn(async () => (remote ? {
      driveId: remote.driveId,
      parentId: remote.parentId ?? TEST_SYNC_SCOPE.filesRootId,
      size: remote.size,
      mtime: remote.mtime,
      eTag: remote.eTag,
      cTag: remote.cTag,
      sha256Hash: remote.sha256Hash,
    } : null)),
  });

  const scanner = Object.assign(emptyScanner(), {
    vault: {
      adapter,
      getFiles: vi.fn().mockReturnValue([]),
      getName: vi.fn().mockReturnValue("testVault"),
      getFileByPath: vi.fn().mockReturnValue(null),
    },
    scanAll: vi.fn(async () => ({
      entries: [local],
      folders: [],
      folderScanComplete: true,
      skippedLarge: [],
      failedPaths: [],
      skippedCount: 0,
      complete: true,
    })),
    inspectFile: vi.fn(async (path: string) => {
      const content = files.get(path);
      if (!content) return { status: "missing" as const };
      return {
        status: "present" as const,
        entry: {
          path,
          size: content.byteLength,
          mtime,
          hash: await sha256Hex(content),
          binary: false,
        },
      };
    }),
    shouldSyncPath: vi.fn().mockReturnValue(true),
    shouldSyncFolderPath: vi.fn().mockReturnValue(true),
    getMaxFileSize: vi.fn().mockReturnValue(500 * 1024 * 1024),
  });

  const executor = new SyncExecutor(onedrive, scanner, state, "testVault", new I18n("zh-cn"));
  executor.setSyncDirection("one-way");
  return { executor, files, copyEntries, uploadFile, downloadFile };
}

function textAt(files: Map<string, ArrayBuffer>, path: string): string | undefined {
  const content = files.get(path);
  return content === undefined
    ? undefined
    : new TextDecoder("utf-8", { ignoreBOM: true }).decode(content);
}

describe("one-way line-ending equivalence observation", () => {
  it("does not create copies when only line endings differ from the baseline", async () => {
    const crlf = "line1\r\nline2\r\n";
    const lf = "line1\nline2\n";
    const harness = await makeHarness({ localText: lf, remoteText: crlf, baseText: crlf });

    const first = await harness.executor.run("manual", {}, true);
    const second = await harness.executor.run("manual", {}, true);

    expect(first.uploaded).toBe(0);
    expect(first.downloaded).toBe(0);
    expect(first.deferred).toBe(0);
    expect(first.errors).toBe(0);
    expect(second.uploaded).toBe(0);
    expect(second.downloaded).toBe(0);
    expect(second.deferred).toBe(0);
    expect(second.errors).toBe(0);
    expect(harness.copyEntries).toEqual([]);
    expect([...harness.files.keys()]).toEqual([notePath]);
    expect(textAt(harness.files, notePath)).toBe(lf);
    expect(harness.uploadFile).not.toHaveBeenCalled();
    expect(harness.downloadFile).not.toHaveBeenCalled();
  });

  it("downloads a real cloud update without copying an EOL-only local version", async () => {
    const crlfBase = "old\r\nline\r\n";
    const lfLocal = "old\nline\n";
    const newRemote = "new cloud content with a different length\r\n";
    const harness = await makeHarness({ localText: lfLocal, remoteText: newRemote, baseText: crlfBase });

    const round = await harness.executor.run("manual", {}, true);

    expect(round.downloaded).toBe(1);
    expect(round.uploaded).toBe(0);
    expect(harness.copyEntries).toEqual([]);
    expect(textAt(harness.files, notePath)).toBe(newRemote);
    expect(harness.uploadFile).not.toHaveBeenCalled();
  });

  it("still keeps a copy when a real text edit also changes line endings", async () => {
    const crlf = "line1\r\nline2\r\n";
    const lfEdited = "line1\nline2 edited\n";
    const harness = await makeHarness({ localText: lfEdited, remoteText: crlf, baseText: crlf });

    const round = await harness.executor.run("manual", {}, true);

    expect(round.downloaded).toBe(1);
    expect(harness.copyEntries).toHaveLength(1);
    expect(textAt(harness.files, harness.copyEntries[0].copyPath)).toBe(lfEdited);
    expect(textAt(harness.files, notePath)).toBe(crlf);
  });

  it("keeps the existing copy behavior when base content is unavailable", async () => {
    const crlf = "line1\r\nline2\r\n";
    const lf = "line1\nline2\n";
    const harness = await makeHarness({
      localText: lf,
      remoteText: crlf,
      baseText: crlf,
      baseContentAvailable: false,
    });

    await harness.executor.run("manual", {}, true);

    expect(harness.copyEntries).toHaveLength(1);
    expect(textAt(harness.files, harness.copyEntries[0].copyPath)).toBe(lf);
    expect(textAt(harness.files, notePath)).toBe(crlf);
  });

  it("treats BOM-bearing CRLF notes as line-ending equivalent without copies", async () => {
    const crlfBom = "\uFEFFline1\r\nline2\r\n";
    const lfBom = "\uFEFFline1\nline2\n";
    const harness = await makeHarness({
      localText: lfBom,
      remoteText: crlfBom,
      baseText: crlfBom,
    });

    const first = await harness.executor.run("manual", {}, true);
    const second = await harness.executor.run("manual", {}, true);

    expect(first.downloaded).toBe(0);
    expect(first.uploaded).toBe(0);
    expect(second.downloaded).toBe(0);
    expect(second.uploaded).toBe(0);
    expect(harness.copyEntries).toEqual([]);
    expect(textAt(harness.files, notePath)).toBe(lfBom);
  });

  it("follows cloud deletion without conflict when local only changed line endings", async () => {
    const crlf = "line1\r\nline2\r\n";
    const lf = "line1\nline2\n";
    const harness = await makeHarness({
      localText: lf,
      remoteText: null,
      baseText: crlf,
    });

    const round = await harness.executor.run("manual", {}, true);

    expect(round.conflicts).toBe(0);
    expect(round.deleted).toBe(1);
    expect(harness.files.has(notePath)).toBe(false);
  });
});
