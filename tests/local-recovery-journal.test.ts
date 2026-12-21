import { describe, expect, it, vi } from "vitest";
import type { DataAdapter } from "obsidian";
import { sha256Hex } from "../src/crypto";
import { LocalRecoveryJournal } from "../src/sync/local-recovery-journal";
import { isEasySyncInternalPath } from "../src/sync/local-scanner";
import type { LocalFileEntry } from "../src/sync/types";

function bytes(...values: number[]): ArrayBuffer {
  return new Uint8Array(values).buffer;
}

function sizedBytes(size: number, value: number): ArrayBuffer {
  return new Uint8Array(size).fill(value).buffer;
}

function cloneBuffer(value: ArrayBuffer): ArrayBuffer {
  return value.slice(0);
}

function makeMemoryAdapter(initial: Record<string, ArrayBuffer | string> = {}) {
  const files = new Map<string, ArrayBuffer | string>(Object.entries(initial));
  const adapter = {
    exists: vi.fn(async (path: string) => files.has(path)),
    read: vi.fn(async (path: string) => {
      const value = files.get(path);
      if (typeof value !== "string") throw new Error(`Text file missing: ${path}`);
      return value;
    }),
    write: vi.fn(async (path: string, value: string) => { files.set(path, value); }),
    readBinary: vi.fn(async (path: string) => {
      const value = files.get(path);
      if (!(value instanceof ArrayBuffer)) throw new Error(`Binary file missing: ${path}`);
      return cloneBuffer(value);
    }),
    writeBinary: vi.fn(async (path: string, value: ArrayBuffer) => {
      files.set(path, cloneBuffer(value));
    }),
    stat: vi.fn(async (path: string) => {
      const value = files.get(path);
      if (value === undefined) return null;
      return { type: "file", size: typeof value === "string" ? value.length : value.byteLength, mtime: 1, ctime: 1 };
    }),
    remove: vi.fn(async (path: string) => { files.delete(path); }),
    rename: vi.fn(async (from: string, to: string) => {
      const value = files.get(from);
      if (value === undefined) throw new Error(`Rename source missing: ${from}`);
      files.set(to, value);
      files.delete(from);
    }),
    mkdir: vi.fn().mockResolvedValue(undefined),
  };
  return { adapter: adapter as unknown as DataAdapter, files, spies: adapter };
}

async function entry(path: string, content: ArrayBuffer): Promise<LocalFileEntry> {
  return {
    path,
    size: content.byteLength,
    mtime: 1,
    hash: await sha256Hex(content),
    binary: false,
  };
}

describe("S03 — state-neutral local recovery journal", () => {
  it("restores the reviewed local version after an interrupted replacement", async () => {
    const path = "note.md";
    const oldContent = bytes(1, 2, 3);
    const downloaded = bytes(4, 5, 6);
    const recoveryPath = `${path}.easy-sync-recovery`;
    const { adapter, files } = makeMemoryAdapter({ [path]: oldContent });
    const journal = new LocalRecoveryJournal(adapter, ".obsidian/plugins/easy-sync/tmp");

    await journal.prepareRenamedOriginal(path, await entry(path, oldContent), recoveryPath, {
      hash: await sha256Hex(downloaded),
      size: downloaded.byteLength,
    });
    await adapter.rename(path, recoveryPath);
    await adapter.writeBinary(path, downloaded);

    const outcome = await new LocalRecoveryJournal(adapter, ".obsidian/plugins/easy-sync/tmp").recover();

    expect(outcome).toBe("restored");
    expect(new Uint8Array(files.get(path) as ArrayBuffer)).toEqual(new Uint8Array(oldContent));
    expect(files.has(journal.intentPath)).toBe(false);
    expect(files.has(recoveryPath)).toBe(false);
  });

  it("preserves a third local version written after the interruption", async () => {
    const path = "note.md";
    const oldContent = bytes(1);
    const downloaded = bytes(2);
    const newer = bytes(3);
    const recoveryPath = `${path}.easy-sync-recovery`;
    const { adapter, files } = makeMemoryAdapter({ [path]: oldContent });
    const journal = new LocalRecoveryJournal(adapter, ".obsidian/plugins/easy-sync/tmp");

    await journal.prepareRenamedOriginal(path, await entry(path, oldContent), recoveryPath, {
      hash: await sha256Hex(downloaded),
      size: downloaded.byteLength,
    });
    await adapter.rename(path, recoveryPath);
    await adapter.writeBinary(path, downloaded);
    await adapter.writeBinary(path, newer);

    expect(await journal.recover()).toBe("preserved-newer");
    expect(new Uint8Array(files.get(path) as ArrayBuffer)).toEqual(new Uint8Array(newer));
  });

  it("restores the copied original after an interrupted in-place replacement", async () => {
    const path = "note.md";
    const oldContent = bytes(7, 7, 7);
    const downloaded = bytes(8, 8);
    const { adapter, files } = makeMemoryAdapter({ [path]: oldContent });
    const journal = new LocalRecoveryJournal(adapter, ".obsidian/plugins/easy-sync/tmp");

    // 现役替换链：旧内容复制留底（目标路径不动），随后原地覆盖下载内容。
    await journal.prepareCopiedOriginal(path, await entry(path, oldContent), oldContent, {
      hash: await sha256Hex(downloaded),
      size: downloaded.byteLength,
    });
    await adapter.writeBinary(path, downloaded);

    const outcome = await new LocalRecoveryJournal(adapter, ".obsidian/plugins/easy-sync/tmp").recover();

    expect(outcome).toBe("restored");
    expect(new Uint8Array(files.get(path) as ArrayBuffer)).toEqual(new Uint8Array(oldContent));
    expect(files.has(journal.intentPath)).toBe(false);
    expect(files.has(journal.copiedOriginalPath)).toBe(false);
  });

  it("leaves an in-place replacement that drifted to a third version untouched", async () => {
    const path = "note.md";
    const oldContent = bytes(1, 1);
    const downloaded = bytes(2, 2);
    // 宿主把「远端版 + 编辑器未保存行」合并后写回磁盘的内容。
    const merged = bytes(3, 3, 3, 3);
    const { adapter, files } = makeMemoryAdapter({ [path]: oldContent });
    const journal = new LocalRecoveryJournal(adapter, ".obsidian/plugins/easy-sync/tmp");

    await journal.prepareCopiedOriginal(path, await entry(path, oldContent), oldContent, {
      hash: await sha256Hex(downloaded),
      size: downloaded.byteLength,
    });
    await adapter.writeBinary(path, downloaded);
    await adapter.writeBinary(path, merged);

    expect(await journal.recover()).toBe("preserved-newer");
    expect(new Uint8Array(files.get(path) as ArrayBuffer)).toEqual(new Uint8Array(merged));
    expect(files.has(journal.intentPath)).toBe(false);
  });

  it("restores the old version when an interrupted in-place write leaves a zero-byte target", async () => {
    const path = "note.md";
    const oldContent = bytes(1, 2, 3, 4);
    const downloaded = bytes(9, 9, 9, 9, 9, 9);
    const { adapter, files } = makeMemoryAdapter({ [path]: oldContent });
    const journal = new LocalRecoveryJournal(adapter, ".obsidian/plugins/easy-sync/tmp");

    await journal.prepareCopiedOriginal(path, await entry(path, oldContent), oldContent, {
      hash: await sha256Hex(downloaded),
      size: downloaded.byteLength,
    });
    // 进程在原地覆盖的写入窗口内被杀：目标已被截断为空，第一块内容还没落地。
    await adapter.writeBinary(path, bytes());
    expect(files.has(journal.copiedOriginalPath)).toBe(true);

    const outcome = await new LocalRecoveryJournal(adapter, ".obsidian/plugins/easy-sync/tmp").recover();

    expect(outcome).toBe("restored");
    expect(new Uint8Array(files.get(path) as ArrayBuffer)).toEqual(new Uint8Array(oldContent));
    expect(files.has(journal.intentPath)).toBe(false);
    expect(files.has(journal.copiedOriginalPath)).toBe(false);
  });

  it("preserves a third-party version that is larger than both known versions", async () => {
    const path = "note.md";
    const oldContent = bytes(1, 2);
    const downloaded = bytes(3, 3, 3);
    const thirdParty = bytes(7, 7, 7, 7, 7);
    const { adapter, files } = makeMemoryAdapter({ [path]: oldContent });
    const journal = new LocalRecoveryJournal(adapter, ".obsidian/plugins/easy-sync/tmp");

    await journal.prepareCopiedOriginal(path, await entry(path, oldContent), oldContent, {
      hash: await sha256Hex(downloaded),
      size: downloaded.byteLength,
    });
    await adapter.writeBinary(path, downloaded);
    await adapter.writeBinary(path, thirdParty);

    expect(await journal.recover()).toBe("preserved-newer");
    expect(new Uint8Array(files.get(path) as ArrayBuffer)).toEqual(new Uint8Array(thirdParty));
  });

  it("preserves a smaller non-empty third-party version instead of treating it as torn", async () => {
    const path = "note.md";
    const oldContent = sizedBytes(100, 1);
    const downloaded = sizedBytes(200, 2);
    const userShrink = sizedBytes(50, 3);
    const { adapter, files } = makeMemoryAdapter({ [path]: oldContent });
    const journal = new LocalRecoveryJournal(adapter, ".obsidian/plugins/easy-sync/tmp");

    await journal.prepareCopiedOriginal(path, await entry(path, oldContent), oldContent, {
      hash: await sha256Hex(downloaded),
      size: downloaded.byteLength,
    });
    // 真实用户/第三方把文件缩到 50 字节：非空内容没有任何「我们写坏了」的证据，
    // 不能被当作半截写入覆盖掉。
    await adapter.writeBinary(path, userShrink);

    expect(await journal.recover()).toBe("preserved-newer");
    expect(new Uint8Array(files.get(path) as ArrayBuffer))
      .toEqual(new Uint8Array(userShrink));
    expect(files.has(journal.intentPath)).toBe(false);
    expect(files.has(journal.copiedOriginalPath)).toBe(false);
  });

  it("restores the old version when the target is a proven prefix of the interrupted download", async () => {
    const path = "note.md";
    const oldContent = sizedBytes(10, 7);
    const downloaded = sizedBytes(200, 2);
    const tornPrefix = downloaded.slice(0, 50);
    const { adapter, files } = makeMemoryAdapter({ [path]: oldContent });
    const journal = new LocalRecoveryJournal(adapter, ".obsidian/plugins/easy-sync/tmp");

    await journal.prepareCopiedOriginal(path, await entry(path, oldContent), oldContent, {
      hash: await sha256Hex(downloaded),
      size: downloaded.byteLength,
    });
    // 进程在原地覆盖中途被杀：目标只落了下载内容的前 50 字节，暂存文件仍完整。
    await adapter.writeBinary(path, tornPrefix);

    const outcome = await new LocalRecoveryJournal(
      adapter,
      ".obsidian/plugins/easy-sync/tmp",
    ).recover({ readDownloadedContent: async () => cloneBuffer(downloaded) });

    expect(outcome).toBe("restored");
    expect(new Uint8Array(files.get(path) as ArrayBuffer))
      .toEqual(new Uint8Array(oldContent));
    expect(files.has(journal.intentPath)).toBe(false);
    expect(files.has(journal.copiedOriginalPath)).toBe(false);
  });

  it("still preserves a smaller third-party version that is not a prefix of the download", async () => {
    const path = "note.md";
    const oldContent = sizedBytes(100, 1);
    const downloaded = sizedBytes(200, 2);
    const userShrink = sizedBytes(50, 3);
    const { adapter, files } = makeMemoryAdapter({ [path]: oldContent });
    const journal = new LocalRecoveryJournal(adapter, ".obsidian/plugins/easy-sync/tmp");

    await journal.prepareCopiedOriginal(path, await entry(path, oldContent), oldContent, {
      hash: await sha256Hex(downloaded),
      size: downloaded.byteLength,
    });
    await adapter.writeBinary(path, userShrink);

    const outcome = await new LocalRecoveryJournal(
      adapter,
      ".obsidian/plugins/easy-sync/tmp",
    ).recover({ readDownloadedContent: async () => cloneBuffer(downloaded) });

    expect(outcome).toBe("preserved-newer");
    expect(new Uint8Array(files.get(path) as ArrayBuffer))
      .toEqual(new Uint8Array(userShrink));
  });

  it("falls back to preserved-newer when the staged content cannot be verified", async () => {
    const path = "note.md";
    const oldContent = sizedBytes(10, 7);
    const downloaded = sizedBytes(200, 2);
    const tornPrefix = downloaded.slice(0, 50);

    for (const staged of [
      async () => null,
      async () => cloneBuffer(sizedBytes(200, 9)),
    ]) {
      const { adapter, files } = makeMemoryAdapter({ [path]: oldContent });
      const journal = new LocalRecoveryJournal(adapter, ".obsidian/plugins/easy-sync/tmp");
      await journal.prepareCopiedOriginal(path, await entry(path, oldContent), oldContent, {
        hash: await sha256Hex(downloaded),
        size: downloaded.byteLength,
      });
      await adapter.writeBinary(path, tornPrefix);

      const outcome = await new LocalRecoveryJournal(
        adapter,
        ".obsidian/plugins/easy-sync/tmp",
      ).recover({ readDownloadedContent: staged });

      expect(outcome).toBe("preserved-newer");
      expect(new Uint8Array(files.get(path) as ArrayBuffer))
        .toEqual(new Uint8Array(tornPrefix));
    }
  });

  it("refuses a single-file prepare while another recovery intent is pending", async () => {
    const firstPath = "note.md";
    const secondPath = "other.md";
    const firstOld = bytes(1, 2);
    const secondOld = bytes(3, 4);
    const downloaded = bytes(5, 6);
    const { adapter, files } = makeMemoryAdapter({
      [firstPath]: firstOld,
      [secondPath]: secondOld,
    });
    const journal = new LocalRecoveryJournal(adapter, ".obsidian/plugins/easy-sync/tmp");

    await journal.prepareCopiedOriginal(firstPath, await entry(firstPath, firstOld), firstOld, {
      hash: await sha256Hex(downloaded),
      size: downloaded.byteLength,
    });
    const firstIntent = files.get(journal.intentPath);

    // 共享的 original.bin 与 intent.json 属于上一笔未完成事务，不能被静默覆盖。
    await expect(journal.prepareCopiedOriginal(
      secondPath,
      await entry(secondPath, secondOld),
      secondOld,
      { hash: await sha256Hex(downloaded), size: downloaded.byteLength },
    )).rejects.toThrow("Local recovery is already in progress");

    expect(files.get(journal.intentPath)).toBe(firstIntent);
    expect(new Uint8Array(files.get(journal.copiedOriginalPath) as ArrayBuffer))
      .toEqual(new Uint8Array(firstOld));
  });

  it("rolls back a partially written plugin bundle as one recovery unit", async () => {
    const root = ".obsidian/plugins/resojot";
    const mainPath = `${root}/main.js`;
    const manifestPath = `${root}/manifest.json`;
    const stylesPath = `${root}/styles.css`;
    const oldMain = bytes(1);
    const oldManifest = bytes(2);
    const newMain = bytes(3);
    const newManifest = bytes(4);
    const newStyles = bytes(5);
    const { adapter, files } = makeMemoryAdapter({
      [mainPath]: oldMain,
      [manifestPath]: oldManifest,
    });
    const journal = new LocalRecoveryJournal(
      adapter,
      ".obsidian/plugins/easy-sync/tmp",
    );

    await journal.prepareCopiedBundleOriginals([
      {
        targetPath: mainPath,
        expected: await entry(mainPath, oldMain),
        original: oldMain,
        downloaded: { hash: await sha256Hex(newMain), size: newMain.byteLength },
      },
      {
        targetPath: stylesPath,
        expected: undefined,
        original: null,
        downloaded: { hash: await sha256Hex(newStyles), size: newStyles.byteLength },
      },
      {
        targetPath: manifestPath,
        expected: await entry(manifestPath, oldManifest),
        original: oldManifest,
        downloaded: { hash: await sha256Hex(newManifest), size: newManifest.byteLength },
      },
    ]);
    await adapter.writeBinary(mainPath, newMain);
    await adapter.writeBinary(stylesPath, newStyles);

    expect(await journal.recover()).toBe("restored");
    expect(new Uint8Array(files.get(mainPath) as ArrayBuffer))
      .toEqual(new Uint8Array(oldMain));
    expect(new Uint8Array(files.get(manifestPath) as ArrayBuffer))
      .toEqual(new Uint8Array(oldManifest));
    expect(files.has(stylesPath)).toBe(false);
    expect(files.has(journal.intentPath)).toBe(false);
  });

  it("preserves a third bundle member version while rolling back the others", async () => {
    const root = ".obsidian/plugins/resojot";
    const mainPath = `${root}/main.js`;
    const manifestPath = `${root}/manifest.json`;
    const oldMain = bytes(1);
    const oldManifest = bytes(2);
    const newMain = bytes(3);
    const newManifest = bytes(4);
    const userManifest = bytes(9);
    const { adapter, files } = makeMemoryAdapter({
      [mainPath]: oldMain,
      [manifestPath]: oldManifest,
    });
    const journal = new LocalRecoveryJournal(
      adapter,
      ".obsidian/plugins/easy-sync/tmp",
    );

    await journal.prepareCopiedBundleOriginals([
      {
        targetPath: mainPath,
        expected: await entry(mainPath, oldMain),
        original: oldMain,
        downloaded: { hash: await sha256Hex(newMain), size: newMain.byteLength },
      },
      {
        targetPath: manifestPath,
        expected: await entry(manifestPath, oldManifest),
        original: oldManifest,
        downloaded: {
          hash: await sha256Hex(newManifest),
          size: newManifest.byteLength,
        },
      },
    ]);
    await adapter.writeBinary(mainPath, newMain);
    await adapter.writeBinary(manifestPath, newManifest);
    await adapter.writeBinary(manifestPath, userManifest);

    expect(await journal.recover()).toBe("preserved-newer");
    expect(new Uint8Array(files.get(mainPath) as ArrayBuffer))
      .toEqual(new Uint8Array(oldMain));
    expect(new Uint8Array(files.get(manifestPath) as ArrayBuffer))
      .toEqual(new Uint8Array(userManifest));
  });

  it("restores a torn bundle member instead of retiring its recovery copy", async () => {
    const root = ".obsidian/plugins/resojot";
    const mainPath = `${root}/main.js`;
    const manifestPath = `${root}/manifest.json`;
    const oldMain = bytes(1, 2, 3, 4);
    const oldManifest = bytes(5, 6, 7);
    const newMain = bytes(9, 9, 9, 9, 9, 9);
    const newManifest = bytes(8, 8, 8);
    const { adapter, files } = makeMemoryAdapter({
      [mainPath]: oldMain,
      [manifestPath]: oldManifest,
    });
    const journal = new LocalRecoveryJournal(
      adapter,
      ".obsidian/plugins/easy-sync/tmp",
    );

    await journal.prepareCopiedBundleOriginals([
      {
        targetPath: mainPath,
        expected: await entry(mainPath, oldMain),
        original: oldMain,
        downloaded: { hash: await sha256Hex(newMain), size: newMain.byteLength },
      },
      {
        targetPath: manifestPath,
        expected: await entry(manifestPath, oldManifest),
        original: oldManifest,
        downloaded: {
          hash: await sha256Hex(newManifest),
          size: newManifest.byteLength,
        },
      },
    ]);
    // 整包替换中进程被杀：main.js 已被截断为空，manifest.json 已写完新版。
    await adapter.writeBinary(mainPath, bytes());
    await adapter.writeBinary(manifestPath, newManifest);

    expect(await journal.recover()).toBe("restored");
    expect(new Uint8Array(files.get(mainPath) as ArrayBuffer))
      .toEqual(new Uint8Array(oldMain));
    expect(new Uint8Array(files.get(manifestPath) as ArrayBuffer))
      .toEqual(new Uint8Array(oldManifest));
    expect(files.has(journal.intentPath)).toBe(false);
  });

  it("keeps the intent and fails closed when the recovery copy cannot be read", async () => {
    const path = "note.md";
    const oldContent = bytes(1);
    const downloaded = bytes(2);
    const recoveryPath = `${path}.easy-sync-recovery`;
    const { adapter, files, spies } = makeMemoryAdapter({ [path]: oldContent });
    const journal = new LocalRecoveryJournal(adapter, ".obsidian/plugins/easy-sync/tmp");

    await journal.prepareRenamedOriginal(path, await entry(path, oldContent), recoveryPath, {
      hash: await sha256Hex(downloaded),
      size: downloaded.byteLength,
    });
    await adapter.rename(path, recoveryPath);
    await adapter.writeBinary(path, downloaded);
    const originalReadBinary = spies.readBinary.getMockImplementation()!;
    spies.readBinary.mockImplementation(async (candidate: string) => {
      if (candidate === recoveryPath) throw new Error("disk unavailable");
      return originalReadBinary(candidate);
    });

    await expect(journal.recover()).rejects.toThrow("disk unavailable");
    expect(files.has(journal.intentPath)).toBe(true);
  });

  it("stores no baseline, remote cursor, or manifest state and reserves recovery artifacts", async () => {
    const path = "note.md";
    const downloaded = bytes(9);
    const { adapter, files } = makeMemoryAdapter();
    const journal = new LocalRecoveryJournal(adapter, ".obsidian/plugins/easy-sync/tmp");

    await journal.prepareRenamedOriginal(path, undefined, `${path}.easy-sync-recovery`, {
      hash: await sha256Hex(downloaded),
      size: downloaded.byteLength,
    });
    const raw = files.get(journal.intentPath) as string;

    expect(raw).not.toMatch(/baseline|delta|etag|manifest/i);
    expect(isEasySyncInternalPath(`${path}.easy-sync-recovery`)).toBe(true);
  });

  it("writeIntent uses .next staging then renames to the canonical path", async () => {
    const downloaded = bytes(9);
    const { adapter, files, spies } = makeMemoryAdapter();
    const journal = new LocalRecoveryJournal(adapter, ".obsidian/plugins/easy-sync/tmp");
    const nextPath = `${journal.intentPath}.next`;

    await journal.prepareRenamedOriginal("note.md", undefined, "note.md.easy-sync-recovery", {
      hash: await sha256Hex(downloaded),
      size: downloaded.byteLength,
    });

    // After successful staging: .json exists, .next is gone (renamed).
    expect(typeof files.get(journal.intentPath)).toBe("string");
    expect(files.has(nextPath)).toBe(false);
    expect(spies.rename).toHaveBeenCalledWith(nextPath, journal.intentPath);
  });

  it("readIntent recovers an orphaned .next file after a crash before rename", async () => {
    const downloaded = bytes(9);
    const { adapter, files } = makeMemoryAdapter();
    const journal = new LocalRecoveryJournal(adapter, ".obsidian/plugins/easy-sync/tmp");
    const nextPath = `${journal.intentPath}.next`;

    // Simulate crash: write .next but never rename to .json
    files.set(nextPath, JSON.stringify({
      version: 1,
      targetPath: "note.md",
      recoveryPath: "note.md.easy-sync-recovery",
      recoveryMode: "rename" as const,
      expected: null,
      downloaded: { hash: await sha256Hex(downloaded), size: downloaded.byteLength },
      createdAt: Date.now(),
    }));

    // readIntent must recover the orphan .next → .json, then recover() settles
    // the intent (this fixture has no expected state and no target file; it
    // returns restored).
    const recovered = await new LocalRecoveryJournal(adapter, ".obsidian/plugins/easy-sync/tmp")
      .recover();
    expect(recovered).toBe("restored");
    // Both .next and .json cleaned up after successful recovery
    expect(files.has(nextPath)).toBe(false);
    expect(files.has(journal.intentPath)).toBe(false);
  });

  it("writeIntent falls back to direct write when rename throws", async () => {
    const downloaded = bytes(9);
    const { adapter, files } = makeMemoryAdapter();
    const brokenRename = vi.fn(async () => { throw new Error("rename unsupported"); });
    const hybridAdapter = {
      ...adapter,
      rename: brokenRename,
    } as unknown as DataAdapter;
    const journal = new LocalRecoveryJournal(hybridAdapter, ".obsidian/plugins/easy-sync/tmp");

    await journal.prepareRenamedOriginal("note.md", undefined, "note.md.easy-sync-recovery", {
      hash: await sha256Hex(downloaded),
      size: downloaded.byteLength,
    });

    // Fallback: .json must exist with the intended content despite rename throwing.
    expect(brokenRename).toHaveBeenCalled();
    expect(JSON.parse(files.get(journal.intentPath)!)).toMatchObject({
      version: 1,
      targetPath: "note.md",
      recoveryMode: "rename",
    });
    expect(typeof files.get(journal.intentPath)).toBe("string");
  });

  it("keeps a direct-written intent when the .next staging file cannot be renamed", async () => {
    const path = "note.md";
    const oldContent = bytes(1, 2, 3);
    const downloaded = bytes(4, 5, 6);
    const recoveryPath = `${path}.easy-sync-recovery`;
    const { adapter, files } = makeMemoryAdapter({ [path]: oldContent });
    const hybridAdapter = {
      ...adapter,
      rename: vi.fn(async () => { throw new Error("rename unsupported"); }),
    } as unknown as DataAdapter;
    const journal = new LocalRecoveryJournal(hybridAdapter, ".obsidian/plugins/easy-sync/tmp");

    await journal.prepareRenamedOriginal(path, await entry(path, oldContent), recoveryPath, {
      hash: await sha256Hex(downloaded),
      size: downloaded.byteLength,
    });
    // 直写兜底成功后 .next 仍留在盘上；下一次读取不能把两份一起抹掉。
    expect(files.has(`${journal.intentPath}.next`)).toBe(true);
    await adapter.rename(path, recoveryPath);
    await adapter.writeBinary(path, downloaded);

    expect(await journal.hasPendingRecovery()).toBe(true);
    expect(await new LocalRecoveryJournal(hybridAdapter, ".obsidian/plugins/easy-sync/tmp")
      .recover()).toBe("restored");
    expect(new Uint8Array(files.get(path) as ArrayBuffer)).toEqual(new Uint8Array(oldContent));
    expect(files.has(recoveryPath)).toBe(false);
    expect(files.has(`${journal.intentPath}.next`)).toBe(false);
    expect(files.has(journal.intentPath)).toBe(false);
  });

  it("does not revive a completed intent from a leftover .next staging file", async () => {
    const path = "note.md";
    const downloaded = bytes(9, 9, 9);
    const { adapter, files, spies } = makeMemoryAdapter();
    const hybridAdapter = {
      ...adapter,
      // 直写兜底场景：rename 不可用，prepare 后 .next 与 intent.json 并存。
      rename: vi.fn(async () => { throw new Error("rename unsupported"); }),
    } as unknown as DataAdapter;
    const journal = new LocalRecoveryJournal(
      hybridAdapter,
      ".obsidian/plugins/easy-sync/tmp",
    );

    await journal.prepareCopiedOriginal(path, undefined, null, {
      hash: await sha256Hex(downloaded),
      size: downloaded.byteLength,
    });
    expect(files.has(`${journal.intentPath}.next`)).toBe(true);
    await adapter.writeBinary(path, downloaded);

    // complete() 经 readIntent 清理 .next 时遇到一次删除失败。完成后的两槽
    // 都必须已被清掉，否则下一次 readIntent 会把旧 intent 复活，recover()
    // 会把刚下载完成的目标当作「新版仍待恢复」而删除。
    const originalRemove = spies.remove.getMockImplementation()!;
    let failNextRemoval = true;
    spies.remove.mockImplementation(async (candidate: string) => {
      if (failNextRemoval && candidate === `${journal.intentPath}.next`) {
        failNextRemoval = false;
        throw new Error("Unable to delete file");
      }
      return originalRemove(candidate);
    });
    await journal.complete();

    expect(files.has(journal.intentPath)).toBe(false);
    expect(await new LocalRecoveryJournal(
      hybridAdapter,
      ".obsidian/plugins/easy-sync/tmp",
    ).recover()).toBe("none");
    expect(new Uint8Array(files.get(path) as ArrayBuffer))
      .toEqual(new Uint8Array(downloaded));
    expect(files.has(`${journal.intentPath}.next`)).toBe(false);
  });

  it("settles a completed replacement left only as a .next staging file", async () => {
    const path = "note.md";
    const oldContent = bytes(1, 2, 3);
    const downloaded = bytes(4, 5, 6);
    const { adapter, files } = makeMemoryAdapter({ [path]: downloaded });
    const journal = new LocalRecoveryJournal(adapter, ".obsidian/plugins/easy-sync/tmp");
    const nextPath = `${journal.intentPath}.next`;
    files.set(nextPath, JSON.stringify({
      version: 1,
      targetPath: path,
      recoveryPath: journal.copiedOriginalPath,
      recoveryMode: "copy",
      expected: { hash: await sha256Hex(oldContent), size: oldContent.byteLength },
      downloaded: { hash: await sha256Hex(downloaded), size: downloaded.byteLength },
      createdAt: 1,
    }));

    expect(await journal.recover()).toBe("already-completed");
    expect(new Uint8Array(files.get(path) as ArrayBuffer)).toEqual(new Uint8Array(downloaded));
    expect(files.has(nextPath)).toBe(false);
    expect(files.has(journal.intentPath)).toBe(false);
  });

  it("settles a completed replacement already promoted to the canonical intent", async () => {
    const path = "note.md";
    const oldContent = bytes(1, 2);
    const downloaded = bytes(3, 4);
    const { adapter, files } = makeMemoryAdapter({ [path]: downloaded });
    const journal = new LocalRecoveryJournal(adapter, ".obsidian/plugins/easy-sync/tmp");
    files.set(journal.intentPath, JSON.stringify({
      version: 1,
      targetPath: path,
      recoveryPath: journal.copiedOriginalPath,
      recoveryMode: "copy",
      expected: { hash: await sha256Hex(oldContent), size: oldContent.byteLength },
      downloaded: { hash: await sha256Hex(downloaded), size: downloaded.byteLength },
      createdAt: 1,
    }));

    expect(await journal.recover()).toBe("already-completed");
    expect(new Uint8Array(files.get(path) as ArrayBuffer)).toEqual(new Uint8Array(downloaded));
    expect(files.has(journal.intentPath)).toBe(false);
  });

  it("keeps a completed new download instead of rolling its orphaned intent back", async () => {
    const path = "note.md";
    const downloaded = bytes(7, 8, 9);
    const { adapter, files } = makeMemoryAdapter({ [path]: downloaded });
    const journal = new LocalRecoveryJournal(adapter, ".obsidian/plugins/easy-sync/tmp");
    const nextPath = `${journal.intentPath}.next`;
    files.set(nextPath, JSON.stringify({
      version: 1,
      targetPath: path,
      recoveryPath: journal.copiedOriginalPath,
      recoveryMode: "copy",
      expected: null,
      downloaded: { hash: await sha256Hex(downloaded), size: downloaded.byteLength },
      createdAt: 1,
    }));

    expect(await journal.recover()).toBe("already-completed");
    expect(new Uint8Array(files.get(path) as ArrayBuffer)).toEqual(new Uint8Array(downloaded));
    expect(files.has(nextPath)).toBe(false);
    expect(files.has(journal.intentPath)).toBe(false);
  });

  it("settles a completed bundle when all targets are current and every old copy is gone", async () => {
    const mainPath = ".obsidian/plugins/demo/main.js";
    const manifestPath = ".obsidian/plugins/demo/manifest.json";
    const oldMain = bytes(1, 2);
    const downloadedMain = bytes(3, 4);
    const downloadedManifest = bytes(5, 6);
    const { adapter, files } = makeMemoryAdapter({
      [mainPath]: downloadedMain,
      [manifestPath]: downloadedManifest,
    });
    const journal = new LocalRecoveryJournal(adapter, ".obsidian/plugins/easy-sync/tmp");
    files.set(`${journal.intentPath}.next`, JSON.stringify({
      version: 2,
      kind: "bundle-replacement",
      members: [
        {
          targetPath: mainPath,
          recoveryPath: `${journal.recoveryDir}/bundle-0.original.bin`,
          expected: { hash: await sha256Hex(oldMain), size: oldMain.byteLength },
          downloaded: { hash: await sha256Hex(downloadedMain), size: downloadedMain.byteLength },
        },
        {
          targetPath: manifestPath,
          recoveryPath: `${journal.recoveryDir}/bundle-1.original.bin`,
          expected: null,
          downloaded: {
            hash: await sha256Hex(downloadedManifest),
            size: downloadedManifest.byteLength,
          },
        },
      ],
      createdAt: 1,
    }));

    expect(await journal.recover()).toBe("already-completed");
    expect(new Uint8Array(files.get(mainPath) as ArrayBuffer)).toEqual(new Uint8Array(downloadedMain));
    expect(new Uint8Array(files.get(manifestPath) as ArrayBuffer))
      .toEqual(new Uint8Array(downloadedManifest));
    expect(files.has(`${journal.intentPath}.next`)).toBe(false);
    expect(files.has(journal.intentPath)).toBe(false);
  });

  it("rolls a fully downloaded bundle back while its recovery copies still exist", async () => {
    const mainPath = ".obsidian/plugins/demo/main.js";
    const manifestPath = ".obsidian/plugins/demo/manifest.json";
    const oldMain = bytes(1, 2);
    const oldManifest = bytes(3, 4);
    const downloadedMain = bytes(5, 6);
    const downloadedManifest = bytes(7, 8);
    const { adapter, files } = makeMemoryAdapter({
      [mainPath]: oldMain,
      [manifestPath]: oldManifest,
    });
    const journal = new LocalRecoveryJournal(adapter, ".obsidian/plugins/easy-sync/tmp");
    await journal.prepareCopiedBundleOriginals([
      {
        targetPath: mainPath,
        expected: await entry(mainPath, oldMain),
        original: oldMain,
        downloaded: { hash: await sha256Hex(downloadedMain), size: downloadedMain.byteLength },
      },
      {
        targetPath: manifestPath,
        expected: await entry(manifestPath, oldManifest),
        original: oldManifest,
        downloaded: {
          hash: await sha256Hex(downloadedManifest),
          size: downloadedManifest.byteLength,
        },
      },
    ]);
    await adapter.writeBinary(mainPath, downloadedMain);
    await adapter.writeBinary(manifestPath, downloadedManifest);

    expect(await journal.recover()).toBe("restored");
    expect(new Uint8Array(files.get(mainPath) as ArrayBuffer)).toEqual(new Uint8Array(oldMain));
    expect(new Uint8Array(files.get(manifestPath) as ArrayBuffer))
      .toEqual(new Uint8Array(oldManifest));
  });

  it("keeps every bundle member untouched when a later recovery copy is missing", async () => {
    const mainPath = ".obsidian/plugins/demo/main.js";
    const manifestPath = ".obsidian/plugins/demo/manifest.json";
    const oldMain = bytes(1, 2);
    const oldManifest = bytes(3, 4);
    const downloadedMain = bytes(5, 6);
    const downloadedManifest = bytes(7, 8);
    const { adapter, files } = makeMemoryAdapter({
      [mainPath]: oldMain,
      [manifestPath]: oldManifest,
    });
    const journal = new LocalRecoveryJournal(adapter, ".obsidian/plugins/easy-sync/tmp");
    await journal.prepareCopiedBundleOriginals([
      {
        targetPath: mainPath,
        expected: await entry(mainPath, oldMain),
        original: oldMain,
        downloaded: { hash: await sha256Hex(downloadedMain), size: downloadedMain.byteLength },
      },
      {
        targetPath: manifestPath,
        expected: await entry(manifestPath, oldManifest),
        original: oldManifest,
        downloaded: {
          hash: await sha256Hex(downloadedManifest),
          size: downloadedManifest.byteLength,
        },
      },
    ]);
    await adapter.writeBinary(mainPath, downloadedMain);
    await adapter.writeBinary(manifestPath, downloadedManifest);
    const survivingCopy = `${journal.recoveryDir}/bundle-1.original.bin`;
    await adapter.remove(survivingCopy);

    await expect(journal.recover()).rejects.toThrow("Binary file missing");
    expect(new Uint8Array(files.get(mainPath) as ArrayBuffer)).toEqual(new Uint8Array(downloadedMain));
    expect(new Uint8Array(files.get(manifestPath) as ArrayBuffer))
      .toEqual(new Uint8Array(downloadedManifest));
    expect(files.has(journal.intentPath)).toBe(true);
    expect(typeof JSON.parse(files.get(journal.intentPath) as string)).toBe("object");
    await expect(journal.recover()).rejects.toThrow("Binary file missing");
  });

  it("keeps failing closed when the recovery copy is gone and the target is missing", async () => {
    const path = "note.md";
    const oldContent = bytes(1, 2);
    const downloaded = bytes(3, 4);
    const { adapter, files } = makeMemoryAdapter();
    const journal = new LocalRecoveryJournal(adapter, ".obsidian/plugins/easy-sync/tmp");
    files.set(`${journal.intentPath}.next`, JSON.stringify({
      version: 1,
      targetPath: path,
      recoveryPath: journal.copiedOriginalPath,
      recoveryMode: "copy",
      expected: { hash: await sha256Hex(oldContent), size: oldContent.byteLength },
      downloaded: { hash: await sha256Hex(downloaded), size: downloaded.byteLength },
      createdAt: 1,
    }));

    await expect(journal.recover()).rejects.toThrow("Binary file missing");
    expect(files.has(path)).toBe(false);
    expect(files.has(journal.intentPath)).toBe(true);
    expect(files.has(`${journal.intentPath}.next`)).toBe(false);
    expect(JSON.parse(files.get(journal.intentPath) as string)).toMatchObject({ targetPath: path });
    await expect(journal.recover()).rejects.toThrow("Binary file missing");
  });

  it("cleanupOrphanCopies removes an orphaned copy when its target still exists", async () => {
    const recoveryPath = "assets/photo.png.easy-sync-recovery";
    const { adapter, files } = makeMemoryAdapter({
      "assets/photo.png": bytes(9, 8, 7),
      [recoveryPath]: bytes(1, 2, 3),
    });
    const journal = new LocalRecoveryJournal(
      adapter,
      ".obsidian/plugins/easy-sync/tmp",
    );

    const summary = await journal.cleanupOrphanCopies([recoveryPath]);

    expect(summary).toEqual({
      removed: 1,
      retained: 0,
      removedPaths: [recoveryPath],
    });
    expect(files.has(recoveryPath)).toBe(false);
    expect(files.has("assets/photo.png")).toBe(true);
  });

  it("cleanupOrphanCopies retains an orphaned copy when its target is missing", async () => {
    const recoveryPath = "assets/photo.png.easy-sync-recovery";
    const { adapter, files } = makeMemoryAdapter({ [recoveryPath]: bytes(1, 2) });
    const journal = new LocalRecoveryJournal(
      adapter,
      ".obsidian/plugins/easy-sync/tmp",
    );

    const summary = await journal.cleanupOrphanCopies([recoveryPath]);

    expect(summary).toEqual({ removed: 0, retained: 1, removedPaths: [] });
    expect(files.has(recoveryPath)).toBe(true);
  });

  it("cleanupOrphanCopies never touches copies while a recovery intent is pending", async () => {
    const path = "note.md";
    const oldContent = bytes(1, 2, 3);
    const recoveryPath = `${path}.easy-sync-recovery`;
    const { adapter, files } = makeMemoryAdapter({ [path]: oldContent });
    const journal = new LocalRecoveryJournal(
      adapter,
      ".obsidian/plugins/easy-sync/tmp",
    );

    await journal.prepareRenamedOriginal(path, await entry(path, oldContent), recoveryPath, {
      hash: "aa".repeat(32),
      size: 3,
    });
    await adapter.rename(path, recoveryPath);

    const summary = await journal.cleanupOrphanCopies([recoveryPath]);

    expect(summary).toEqual({ removed: 0, retained: 1, removedPaths: [] });
    expect(files.has(recoveryPath)).toBe(true);
    expect(files.has(journal.intentPath)).toBe(true);
  });

  it("cleanupOrphanCopies is idempotent for empty and already-cleared lists", async () => {
    const { adapter, files } = makeMemoryAdapter();
    const journal = new LocalRecoveryJournal(
      adapter,
      ".obsidian/plugins/easy-sync/tmp",
    );

    expect(await journal.cleanupOrphanCopies([]))
      .toEqual({ removed: 0, retained: 0, removedPaths: [] });
    expect(await journal.cleanupOrphanCopies(["a.md.easy-sync-recovery"]))
      .toEqual({ removed: 0, retained: 0, removedPaths: [] });
    expect(files.size).toBe(0);
  });
});
