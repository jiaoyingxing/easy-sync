/**
 * WebDAV 轻量档危险动作前的本机留底（DECISIONS 2026-12-26.04 S4）。
 *
 * 钉住：远端旧内容落到既有 `<pluginDir>/archive/<戳>/<路径>`（找回入口可见）、
 * 本机已有同内容跳过、失败向上抛（调用方必须中止危险动作）、总量上限按最旧
 * 清理且不误伤其他来源、单条超过上限拒绝。
 */
import { describe, expect, it } from "vitest";
import {
  createWebDavRemoteSafetyStash,
  WEBDAV_REMOTE_STASH_MAX_BYTES,
} from "../src/cloud/webdav-safety-archive";
import {
  listLocalArchiveEntriesV1,
  localArchiveStampV1,
} from "../src/sync/local-archive";

const PLUGIN_DIR = ".obsidian/plugins/easy-sync";
const TMP_DIR = `${PLUGIN_DIR}/tmp`;

function textBytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function makeAdapter(options: { failWrite?: (path: string) => boolean } = {}) {
  const files = new Map<string, ArrayBuffer>();
  const dirs = new Set<string>();
  const adapter = {
    exists: async (path: string) => files.has(path) || dirs.has(path),
    readBinary: async (path: string) => {
      const bytes = files.get(path);
      if (!bytes) throw new Error(`missing ${path}`);
      return bytes.slice(0);
    },
    writeBinary: async (path: string, content: ArrayBuffer) => {
      if (options.failWrite?.(path)) throw new Error("disk full");
      files.set(path, content.slice(0));
    },
    remove: async (path: string) => {
      files.delete(path);
    },
    rename: async (from: string, to: string) => {
      const bytes = files.get(from);
      if (!bytes) throw new Error(`missing ${from}`);
      files.set(to, bytes);
      files.delete(from);
    },
    mkdir: async (path: string) => {
      dirs.add(path);
    },
    list: async (path: string) => {
      const prefix = `${path}/`;
      const childFiles: string[] = [];
      const childFolders = new Set<string>();
      for (const file of files.keys()) {
        if (!file.startsWith(prefix)) continue;
        const rest = file.slice(prefix.length);
        const slash = rest.indexOf("/");
        if (slash < 0) childFiles.push(file);
        else childFolders.add(`${path}/${rest.slice(0, slash)}`);
      }
      for (const folder of dirs) {
        if (!folder.startsWith(prefix)) continue;
        const rest = folder.slice(prefix.length);
        if (!rest.includes("/")) childFolders.add(folder);
      }
      return { files: childFiles, folders: [...childFolders] };
    },
    stat: async (path: string) => {
      const bytes = files.get(path);
      return bytes ? { size: bytes.byteLength } : null;
    },
  };
  return { adapter, files };
}

function textOf(bytes: ArrayBuffer | undefined): string {
  return bytes ? new TextDecoder().decode(new Uint8Array(bytes)) : "";
}

describe("WebDAV 远端旧内容本机留底", () => {
  it("把远端旧内容写进既有归档目录（找回入口可见），本机文件不动", async () => {
    const { adapter, files } = makeAdapter();
    files.set("notes/a.md", textBytes("local new").buffer as ArrayBuffer);
    const stash = createWebDavRemoteSafetyStash({
      adapter,
      pluginDir: PLUGIN_DIR,
      tmpDir: TMP_DIR,
      now: () => new Date(2026, 11, 26, 19, 0).getTime(),
    });

    await stash({
      path: "notes/a.md",
      bytes: textBytes("remote old"),
      eTag: '"old"',
      reason: "overwrite",
    });

    const archivePath = `${PLUGIN_DIR}/archive/2026-12-26 1900/notes/a.md`;
    expect(textOf(files.get(archivePath))).toBe("remote old");
    expect(textOf(files.get("notes/a.md"))).toBe("local new");
    const listed = await listLocalArchiveEntriesV1({
      adapter,
      pluginDir: PLUGIN_DIR,
    });
    expect(listed).toEqual([
      expect.objectContaining({ path: "notes/a.md", size: 10 }),
    ]);
  });

  it("本机路径已有同内容时跳过留底", async () => {
    const { adapter, files } = makeAdapter();
    files.set("notes/a.md", textBytes("same").buffer as ArrayBuffer);
    const stash = createWebDavRemoteSafetyStash({
      adapter,
      pluginDir: PLUGIN_DIR,
      tmpDir: TMP_DIR,
      now: () => new Date(2026, 11, 26, 19, 0).getTime(),
    });

    await stash({
      path: "notes/a.md",
      bytes: textBytes("same"),
      eTag: '"same"',
      reason: "delete",
    });

    const archiveRoot = `${PLUGIN_DIR}/archive`;
    expect([...files.keys()].filter((path) => path.startsWith(archiveRoot)))
      .toEqual([]);
  });

  it("留底写入失败向上抛（调用方据此中止危险动作）", async () => {
    const { adapter } = makeAdapter({
      failWrite: (path) => path.endsWith(".part"),
    });
    const stash = createWebDavRemoteSafetyStash({
      adapter,
      pluginDir: PLUGIN_DIR,
      tmpDir: TMP_DIR,
      now: () => new Date(2026, 11, 26, 19, 0).getTime(),
    });

    await expect(stash({
      path: "notes/a.md",
      bytes: textBytes("remote old"),
      eTag: null,
      reason: "delete",
    })).rejects.toThrow("disk full");
  });

  it("总量上限：超限按最旧清理，新留底保留；单条超过上限直接拒绝", async () => {
    const { adapter, files } = makeAdapter();
    const first = new Date(2026, 0, 1, 10, 0).getTime();
    let now = first;
    const stash = createWebDavRemoteSafetyStash({
      adapter,
      pluginDir: PLUGIN_DIR,
      tmpDir: TMP_DIR,
      now: () => now,
      maxBytes: 10,
    });

    await stash({
      path: "a.md",
      bytes: textBytes("123456"),
      eTag: null,
      reason: "overwrite",
    });
    now = first + 120_000;
    await stash({
      path: "b.md",
      bytes: textBytes("abcdef"),
      eTag: null,
      reason: "overwrite",
    });

    const archiveFiles = [...files.keys()]
      .filter((path) => path.startsWith(`${PLUGIN_DIR}/archive/`))
      .sort();
    const secondStamp = localArchiveStampV1(first + 120_000);
    expect(new Set(archiveFiles)).toEqual(new Set([
      `${PLUGIN_DIR}/archive/${secondStamp}/b.md`,
      `${PLUGIN_DIR}/archive/.webdav-safety-stash.json`,
    ]));
    expect(textOf(files.get(`${PLUGIN_DIR}/archive/${secondStamp}/b.md`)))
      .toBe("abcdef");

    await expect(stash({
      path: "huge.md",
      bytes: textBytes("this is longer than ten bytes"),
      eTag: null,
      reason: "overwrite",
    })).rejects.toThrow(/exceed the 10-byte budget/);
  });

  it("默认总量上限是 256 MiB", () => {
    expect(WEBDAV_REMOTE_STASH_MAX_BYTES).toBe(256 * 1024 * 1024);
  });

  it("空文件也能留底：零字节不是失败条件", async () => {
    const { adapter, files } = makeAdapter();
    files.set("notes/empty.md", textBytes("local non-empty").buffer as ArrayBuffer);
    const stash = createWebDavRemoteSafetyStash({
      adapter,
      pluginDir: PLUGIN_DIR,
      tmpDir: TMP_DIR,
      now: () => new Date(2026, 11, 26, 19, 0).getTime(),
    });

    await stash({
      path: "notes/empty.md",
      bytes: new Uint8Array(0),
      eTag: '"empty"',
      reason: "overwrite",
    });

    const archivePath = `${PLUGIN_DIR}/archive/2026-12-26 1900/notes/empty.md`;
    expect(files.has(archivePath)).toBe(true);
    expect(files.get(archivePath)?.byteLength).toBe(0);
  });

  it("索引里的越界路径不会导致删除归档案之外的库内文件", async () => {
    const { adapter, files } = makeAdapter();
    files.set("notes/victim.md", textBytes("keep me").buffer as ArrayBuffer);
    const old = new Date(2026, 10, 1, 10, 0).getTime();
    const corruptIndex = JSON.stringify({
      version: 1,
      entries: [{
        archivePath: "notes/victim.md",
        size: 7,
        archivedAt: old,
      }],
    });
    files.set(
      `${PLUGIN_DIR}/archive/.webdav-safety-stash.json`,
      textBytes(corruptIndex).buffer as ArrayBuffer,
    );
    const stash = createWebDavRemoteSafetyStash({
      adapter,
      pluginDir: PLUGIN_DIR,
      tmpDir: TMP_DIR,
      now: () => new Date(2026, 11, 26, 19, 0).getTime(),
    });

    await stash({
      path: "notes/a.md",
      bytes: textBytes("remote old"),
      eTag: '"old"',
      reason: "overwrite",
    });

    expect(files.has("notes/victim.md")).toBe(true);
  });
});
