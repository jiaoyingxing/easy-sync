import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/crypto";
import {
  isLineEndingOnlyTextChange,
  normalizeLineEndings,
  resolveLineEndingEquivalentPaths,
} from "../src/sync/line-ending-equivalence";
import { PLAN_REASON } from "../src/sync/plan-reason";
import {
  SyncActionType,
  type BaseFileEntry,
  type LocalFileEntry,
  type RemoteFileEntry,
  type SyncPlanItem,
} from "../src/sync/types";

function bytesOf(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer;
}

async function localEntry(path: string, text: string): Promise<LocalFileEntry> {
  const bytes = bytesOf(text);
  return {
    path,
    size: bytes.byteLength,
    mtime: 1,
    hash: await sha256Hex(bytes),
    binary: false,
  };
}

function baseEntry(path: string, text: string): Promise<BaseFileEntry> {
  return localEntry(path, text).then((entry) => ({
    path: entry.path,
    hash: entry.hash,
    size: entry.size,
    eTag: "etag-base",
  }));
}

function remoteEntry(path: string, text: string): Promise<RemoteFileEntry> {
  return localEntry(path, text).then((entry) => ({
    path: entry.path,
    driveId: "remote-id",
    size: entry.size,
    mtime: 1,
    eTag: "etag-remote",
    cTag: "ctag-remote",
    sha256Hash: entry.hash,
  }));
}

async function uploadItem(
  path: string,
  localText: string,
  remoteText: string,
): Promise<SyncPlanItem> {
  return {
    type: SyncActionType.Upload,
    path,
    local: await localEntry(path, localText),
    remote: await remoteEntry(path, remoteText),
    baseEtag: "etag-base",
  };
}

describe("line-ending equivalence", () => {
  it("normalizes CRLF and CR to LF", () => {
    expect(normalizeLineEndings("a\r\nb\rc\n")).toBe("a\nb\nc\n");
  });

  it("treats CRLF/LF-only differences as equivalent text", () => {
    expect(isLineEndingOnlyTextChange(bytesOf("a\nb\n"), "a\r\nb\r\n")).toBe(true);
    expect(isLineEndingOnlyTextChange(bytesOf("a\r\nb\r\n"), "a\nb\n")).toBe(true);
    expect(isLineEndingOnlyTextChange(bytesOf("a\nb\n"), "a\nb\n")).toBe(true);
    expect(isLineEndingOnlyTextChange(bytesOf("\uFEFFa\nb\n"), "\uFEFFa\r\nb\r\n")).toBe(true);
    expect(isLineEndingOnlyTextChange(bytesOf("\uFEFFa\nb\n"), "a\r\nb\r\n")).toBe(false);
    expect(isLineEndingOnlyTextChange(bytesOf("a\nb\n"), "\uFEFFa\r\nb\r\n")).toBe(false);
  });

  it("does not treat real text changes or invalid UTF-8 as equivalent", () => {
    expect(isLineEndingOnlyTextChange(bytesOf("a\nb edited\n"), "a\r\nb\r\n"))
      .toBe(false);
    expect(isLineEndingOnlyTextChange(bytesOf("a\nb"), "a\r\nb\r\n"))
      .toBe(false);
    expect(isLineEndingOnlyTextChange(new Uint8Array([0x61, 0x0a, 0xff]).buffer, "a\r\n"))
      .toBe(false);
  });

  it("selects only baseline Upload/Conflict candidates whose current local bytes match the scan", async () => {
    const crlfBase = "line\r\n";
    const lfLocal = "line\n";
    const item = await uploadItem("note.md", lfLocal, crlfBase);
    const base = await baseEntry("note.md", crlfBase);

    expect([
      ...await resolveLineEndingEquivalentPaths([item], {
        baseEntries: [base],
        getBaseContent: async () => crlfBase,
        readLocalBytes: async () => bytesOf(lfLocal),
      }),
    ]).toEqual(["note.md"]);

    // Scan facts are stale: the bytes on disk no longer hash/size-match item.local.
    expect([
      ...await resolveLineEndingEquivalentPaths([item], {
        baseEntries: [base],
        getBaseContent: async () => crlfBase,
        readLocalBytes: async () => bytesOf("line changed\n"),
      }),
    ]).toEqual([]);

    // No baseline content, non-text path, or read failure falls back to old behavior.
    expect([
      ...await resolveLineEndingEquivalentPaths([item], {
        baseEntries: [base],
        getBaseContent: async () => undefined,
        readLocalBytes: async () => bytesOf(lfLocal),
      }),
    ]).toEqual([]);
    expect([
      ...await resolveLineEndingEquivalentPaths([item], {
        baseEntries: [base],
        getBaseContent: async () => {
          throw new Error("unreadable base");
        },
        readLocalBytes: async () => bytesOf(lfLocal),
      }),
    ]).toEqual([]);
  });

  it("covers bothSidesModified conflicts and ignores non-candidates", async () => {
    const crlfBase = "old\r\n";
    const lfLocal = "old\n";
    const newRemote = "new\r\n";
    const base = await baseEntry("note.md", crlfBase);
    const conflict: SyncPlanItem = {
      type: SyncActionType.Conflict,
      path: "note.md",
      local: await localEntry("note.md", lfLocal),
      remote: await remoteEntry("note.md", newRemote),
      reason: PLAN_REASON.bothSidesModified,
    };
    const newFile: SyncPlanItem = {
      type: SyncActionType.Conflict,
      path: "new.md",
      local: await localEntry("new.md", lfLocal),
      remote: await remoteEntry("new.md", crlfBase),
      reason: PLAN_REASON.newFileBothSides,
    };
    const image: SyncPlanItem = await uploadItem("image.png", lfLocal, crlfBase);
    const selected = await resolveLineEndingEquivalentPaths(
      [conflict, newFile, image],
      {
        baseEntries: [base, await baseEntry("new.md", crlfBase), await baseEntry("image.png", crlfBase)],
        getBaseContent: async () => crlfBase,
        readLocalBytes: async () => bytesOf(lfLocal),
      },
    );
    expect([...selected]).toEqual(["note.md"]);
  });

  it("does not mark an edited local file as equivalent", async () => {
    const crlfBase = "line\r\n";
    const editedLf = "line edited\n";
    const item = await uploadItem("note.md", editedLf, crlfBase);
    const base = await baseEntry("note.md", crlfBase);
    const selected = await resolveLineEndingEquivalentPaths([item], {
      baseEntries: [base],
      getBaseContent: async () => crlfBase,
      readLocalBytes: async () => bytesOf(editedLf),
    });
    expect([...selected]).toEqual([]);
  });

  it("selects a local-only remote-deleted conflict whose local text only differs in line endings", async () => {
    const crlfBase = "line\r\n";
    const lfLocal = "line\n";
    const base = await baseEntry("note.md", crlfBase);
    const item: SyncPlanItem = {
      type: SyncActionType.Conflict,
      path: "note.md",
      local: await localEntry("note.md", lfLocal),
      reason: PLAN_REASON.remoteDeletedLocalModified,
    };
    expect([...await resolveLineEndingEquivalentPaths([item], {
      baseEntries: [base],
      getBaseContent: async () => crlfBase,
      readLocalBytes: async () => bytesOf(lfLocal),
    })]).toEqual(["note.md"]);
  });
});
