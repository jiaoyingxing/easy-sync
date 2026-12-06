import { describe, expect, it } from "vitest";
import {
  buildFolderMergeProfileV2,
  FOLDER_MERGE_MAX_BYTES,
  type FolderMergeRemoteEntryV2,
} from "../src/sync/folder-merge-profile";
import type { RemoteNodeV2 } from "../src/sync/remote-index-v2";
import type { LocalFileEntry, LocalFolderEntry } from "../src/sync/types";

const hashA = "a".repeat(64);
const hashB = "b".repeat(64);
const hashC = "c".repeat(64);

function localFile(
  path: string,
  hash = hashA,
  size = 10,
): LocalFileEntry {
  return { path, hash, size, mtime: 1, binary: false };
}

function localFolder(path: string): LocalFolderEntry {
  return { path };
}

function remoteEntry(
  path: string,
  kind: "file" | "folder",
  options: { size?: number; hash?: string } = {},
): FolderMergeRemoteEntryV2 {
  const id = `remote:${path}`;
  return {
    id,
    path,
    node: {
      id,
      parentId: "root",
      name: path.split("/").pop() ?? path,
      kind,
      ...(kind === "file" ? { size: options.size ?? 10 } : {}),
      ...(kind === "file" && options.hash !== undefined
        ? { contentHash: options.hash }
        : {}),
      eTag: `etag:${path}`,
    } satisfies RemoteNodeV2,
  };
}

function profile(
  input: {
    localRootPath?: string;
    remoteRootPath?: string;
    localFiles?: LocalFileEntry[];
    localFolders?: LocalFolderEntry[];
    remoteEntries?: FolderMergeRemoteEntryV2[];
    isReleasedRemoteFile?: (entry: FolderMergeRemoteEntryV2) => boolean;
  } = {},
) {
  return buildFolderMergeProfileV2({
    localRootPath: input.localRootPath ?? "Notes",
    remoteRootPath: input.remoteRootPath ?? "Notes",
    localFiles: input.localFiles ?? [],
    localFolders: input.localFolders ?? [],
    remoteEntries: input.remoteEntries ?? [],
    ...(input.isReleasedRemoteFile
      ? { isReleasedRemoteFile: input.isReleasedRemoteFile }
      : {}),
  });
}

describe("folder merge profile", () => {
  it("auto-merges when every same-path file has the same strong bytes", () => {
    const result = profile({
      localFiles: [localFile("Notes/a.md"), localFile("Notes/b.md", hashB)],
      remoteEntries: [
        remoteEntry("Notes/a.md", "file", { hash: hashA }),
        remoteEntry("Notes/b.md", "file", { hash: hashB }),
      ],
    });

    expect(result.decision).toBe("auto");
    expect(result.sameCount).toBe(2);
    expect(result.conflicts).toBe(0);
    expect(result.transferFiles).toBe(0);
    expect(result.transferBytes).toBe(0);
  });

  it("auto-merges a few same-path conflicts and keeps them for the file planner", () => {
    const result = profile({
      localFiles: [localFile("Notes/a.md"), localFile("Notes/b.md", hashB)],
      remoteEntries: [
        remoteEntry("Notes/a.md", "file", { hash: hashA }),
        remoteEntry("Notes/b.md", "file", { hash: hashC }),
      ],
    });

    expect(result.decision).toBe("auto");
    expect(result.sameCount).toBe(1);
    expect(result.conflicts).toBe(1);
  });

  it("asks when same-path conflicts exceed the boundary", () => {
    const localFiles: LocalFileEntry[] = [localFile("Notes/same.md")];
    const remoteEntries: FolderMergeRemoteEntryV2[] = [
      remoteEntry("Notes/same.md", "file", { hash: hashA }),
    ];
    for (let index = 0; index < 6; index++) {
      localFiles.push(localFile(`Notes/${index}.md`, hashB));
      remoteEntries.push(remoteEntry(`Notes/${index}.md`, "file", {
        hash: hashC,
      }));
    }
    const result = profile({ localFiles, remoteEntries });

    expect(result.decision).toBe("ask");
    expect(result.askReason).toBe("conflicts");
    expect(result.conflicts).toBe(6);
  });

  it("asks when both sides have files but nothing is identical", () => {
    const result = profile({
      localFiles: [localFile("Notes/local.md")],
      remoteEntries: [remoteEntry("Notes/remote.md", "file", { hash: hashB })],
    });

    expect(result.decision).toBe("ask");
    expect(result.askReason).toBe("unrelated");
    expect(result.sameCount).toBe(0);
  });

  it("auto-merges when one side has no active entries", () => {
    const result = profile({
      remoteEntries: [remoteEntry("Notes/remote.md", "file", { hash: hashB })],
    });

    expect(result.decision).toBe("auto");
    expect(result.oneSideEmpty).toBe(true);
  });

  it("asks when one-sided transfers exceed the file boundary", () => {
    const localFiles: LocalFileEntry[] = [localFile("Notes/same.md")];
    for (let index = 0; index < 21; index++) {
      localFiles.push(localFile(`Notes/local-${index}.md`, hashB));
    }
    const result = profile({
      localFiles,
      remoteEntries: [
        remoteEntry("Notes/same.md", "file", { hash: hashA }),
        remoteEntry("Notes/remote.md", "file", { hash: hashC }),
      ],
    });

    expect(result.decision).toBe("ask");
    expect(result.askReason).toBe("workload");
    expect(result.transferFiles).toBe(22);
  });

  it("asks when one-sided bytes exceed the byte boundary", () => {
    const result = profile({
      localFiles: [
        localFile("Notes/same.md"),
        localFile("Notes/large.bin", hashB, FOLDER_MERGE_MAX_BYTES + 1),
      ],
      remoteEntries: [
        remoteEntry("Notes/same.md", "file", { hash: hashA }),
        remoteEntry("Notes/remote.md", "file", { hash: hashC }),
      ],
    });

    expect(result.decision).toBe("ask");
    expect(result.askReason).toBe("workload");
    expect(result.transferBytes).toBeGreaterThan(FOLDER_MERGE_MAX_BYTES);
  });

  it("separates one-sided transfer bytes from conflict bytes", () => {
    const result = profile({
      localFiles: [
        localFile("Notes/same.md"),
        localFile("Notes/local-only.md", hashB, 10),
        localFile("Notes/conflict.md", hashB, 30),
      ],
      remoteEntries: [
        remoteEntry("Notes/same.md", "file", { hash: hashA }),
        remoteEntry("Notes/remote-only.md", "file", { hash: hashC, size: 20 }),
        remoteEntry("Notes/conflict.md", "file", { hash: hashA, size: 40 }),
      ],
    });

    expect(result.transferFiles).toBe(2);
    expect(result.oneSidedBytes).toBe(30);
    expect(result.transferBytes).toBe(70);
  });

  it("counts a file/folder type mismatch as a conflict", () => {
    const result = profile({
      localFiles: [localFile("Notes/x"), localFile("Notes/a.md")],
      remoteEntries: [
        remoteEntry("Notes/x", "folder"),
        remoteEntry("Notes/a.md", "file", { hash: hashA }),
      ],
    });

    expect(result.decision).toBe("auto");
    expect(result.sameCount).toBe(1);
    expect(result.conflicts).toBe(1);
  });

  it("does not call same-size files identical when a strong hash is missing", () => {
    const result = profile({
      localFiles: [localFile("Notes/a.md"), localFile("Notes/b.md", hashB)],
      remoteEntries: [
        remoteEntry("Notes/a.md", "file", { size: 10 }),
        remoteEntry("Notes/b.md", "file", { hash: hashB }),
      ],
    });

    expect(result.sameCount).toBe(1);
    expect(result.conflicts).toBe(1);
    expect(result.identicalFiles.map((pair) => pair.local.path)).toEqual([
      "Notes/b.md",
    ]);
  });

  it("keeps released remote-only files out of the transfer workload", () => {
    const released = remoteEntry("Notes/released.md", "file", { hash: hashB });
    const result = profile({
      localFiles: [localFile("Notes/a.md")],
      remoteEntries: [
        remoteEntry("Notes/a.md", "file", { hash: hashA }),
        released,
      ],
      isReleasedRemoteFile: (entry) => entry.id === released.id,
    });

    expect(result.decision).toBe("auto");
    expect(result.remoteOnlyFiles).toBe(0);
    expect(result.releasedRemoteOnlyFiles).toBe(1);
    expect(result.transferFiles).toBe(0);
    expect(result.transferBytes).toBe(0);
  });

  it("matches case-only roots and relative paths by identity", () => {
    const result = profile({
      localRootPath: "notes",
      remoteRootPath: "Notes",
      localFiles: [localFile("notes/a.md")],
      remoteEntries: [remoteEntry("Notes/a.md", "file", { hash: hashA })],
    });

    expect(result.decision).toBe("auto");
    expect(result.sameCount).toBe(1);
  });

  it("skips entries outside the requested root", () => {
    const result = profile({
      localFiles: [localFile("Other/a.md")],
      remoteEntries: [remoteEntry("Other/a.md", "file", { hash: hashA })],
    });

    expect(result.decision).toBe("auto");
    expect(result.oneSideEmpty).toBe(true);
    expect(result.localFileCount).toBe(0);
  });
});
