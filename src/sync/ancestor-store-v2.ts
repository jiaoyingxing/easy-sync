import type { DataAdapter } from "obsidian";
import { sha256Hex } from "../crypto";

const MAX_ANCESTOR_BYTES = 2 * 1024 * 1024;

interface ListResult {
  files: string[];
  folders: string[];
}

type AncestorAdapter = DataAdapter & {
  list(path: string): Promise<ListResult>;
};

export interface AncestorStoreV2Paths {
  directory: string;
}

/**
 * SHA-256 content-addressed, strict UTF-8 ancestor storage.
 *
 * A leading UTF-8 BOM is valid UTF-8 and is preserved as part of the bytes:
 * Obsidian keeps the BOM when it rewrites a note's line endings, so rejecting
 * it here would leave BOM notes without an ancestor baseline for one-way
 * line-ending equivalence. Other non-canonical byte sequences stay rejected.
 *
 * The content-addressed object files are the only authority: `getText` and
 * `has` verify the exact bytes, and `sweep` lists the object directory. The
 * retired `ancestor-manifest-v2` inventory is no longer written or read; old
 * files are removed by the device-local cleanup as a legacy artifact.
 */
export class AncestorStoreV2 {
  constructor(
    private readonly adapter: DataAdapter,
    readonly paths: AncestorStoreV2Paths,
  ) {}

  async putText(content: string | ArrayBuffer): Promise<string | null> {
    const bytes = toAncestorUtf8Bytes(content);
    if (!bytes || bytes.byteLength > MAX_ANCESTOR_BYTES) return null;
    const hash = await sha256Hex(bytes);
    const target = this.pathFor(hash);
    if (await this.adapter.exists(target)) {
      if (!await this.verifyObject(hash)) throw new Error(`Ancestor object is corrupt: ${hash}`);
      return hash;
    }

    await this.ensureDirectory();
    const next = `${this.paths.directory}/.${hash}.next`;
    await this.removeIfExists(next);
    try {
      await this.adapter.write(next, decodeAncestorUtf8(bytes));
    } catch (error) {
      // Adapter writes can complete durably before the platform reports a
      // failure. Continue only when the exact staged bytes can be proven.
      if (!await this.verifyPath(next, hash)) throw error;
    }
    if (!await this.verifyPath(next, hash)) {
      throw new Error(`Ancestor staged object failed verification: ${hash}`);
    }
    try {
      await this.adapter.rename(next, target);
    } catch (error) {
      // A concurrent content-addressed writer is harmless only if the final
      // object is present and valid.
      if (!await this.adapter.exists(target) || !await this.verifyObject(hash)) throw error;
      await this.removeIfExists(next);
    }
    if (!await this.verifyObject(hash)) throw new Error(`Ancestor object failed publication: ${hash}`);
    return hash;
  }

  async getText(hash: string): Promise<string | null> {
    if (!isSha256(hash) || !await this.verifyObject(hash)) return null;
    return this.adapter.read(this.pathFor(hash));
  }

  async has(hash: string): Promise<boolean> {
    return isSha256(hash) && this.verifyObject(hash);
  }

  /**
   * Delete only objects that are neither reachable nor protected by recovery
   * or the caller's two-commit grace window.
   */
  async sweep(
    reachableHashes: ReadonlySet<string>,
    recoveryProtectedHashes: ReadonlySet<string>,
    graceProtectedHashes: ReadonlySet<string>,
  ): Promise<string[]> {
    const removed: string[] = [];
    for (const hash of await this.listHashes()) {
      if (reachableHashes.has(hash)
        || recoveryProtectedHashes.has(hash)
        || graceProtectedHashes.has(hash)) continue;
      await this.adapter.remove(this.pathFor(hash));
      removed.push(hash);
    }
    return removed;
  }

  private pathFor(hash: string): string {
    return `${this.paths.directory}/${hash}.txt`;
  }

  private async verifyObject(hash: string): Promise<boolean> {
    const path = this.pathFor(hash);
    if (!await this.adapter.exists(path)) return false;
    return this.verifyPath(path, hash);
  }

  private async verifyPath(path: string, expectedHash: string): Promise<boolean> {
    try {
      const text = await this.adapter.read(path);
      const bytes = new TextEncoder().encode(text).buffer;
      return await sha256Hex(bytes) === expectedHash;
    } catch {
      return false;
    }
  }

  private async listHashes(): Promise<string[]> {
    if (!await this.adapter.exists(this.paths.directory)) return [];
    const adapter = this.adapter as AncestorAdapter;
    if (typeof adapter.list !== "function") throw new Error("Ancestor adapter cannot list objects");
    const result = await adapter.list.call(adapter, this.paths.directory);
    return result.files
      .map((path) => path.slice(path.lastIndexOf("/") + 1))
      .filter((name) => /^[a-f0-9]{64}\.txt$/i.test(name))
      .map((name) => name.slice(0, -4).toLowerCase())
      .sort();
  }

  private async ensureDirectory(): Promise<void> {
    const segments = this.paths.directory.split("/");
    for (let i = 1; i <= segments.length; i++) {
      try { await this.adapter.mkdir(segments.slice(0, i).join("/")); } catch { /* exists */ }
    }
  }

  private async removeIfExists(path: string): Promise<void> {
    if (await this.adapter.exists(path)) await this.adapter.remove(path);
  }
}

/**
 * Ancestor storage bytes: canonical UTF-8 including an optional leading BOM,
 * or null when the bytes are not valid canonical UTF-8. Unlike
 * `toStrictUtf8Bytes`, this preserves a BOM so the stored object's SHA-256
 * still matches the caller's base hash.
 */
function toAncestorUtf8Bytes(content: string | ArrayBuffer): ArrayBuffer | null {
  if (typeof content === "string") return new TextEncoder().encode(content).buffer;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content);
    const encoded = new TextEncoder().encode(text).buffer;
    if (!sameBytes(content, encoded)) return null;
    return encoded;
  } catch {
    return null;
  }
}

/** Decode verified ancestor bytes while retaining a leading BOM character. */
function decodeAncestorUtf8(bytes: ArrayBuffer): string {
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

/** Canonical strict-UTF-8 bytes, or null when the bytes are not canonical UTF-8. */
export function toStrictUtf8Bytes(content: string | ArrayBuffer): ArrayBuffer | null {
  if (typeof content === "string") return new TextEncoder().encode(content).buffer;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(content);
    const encoded = new TextEncoder().encode(text).buffer;
    // Reject non-canonical byte sequences instead of silently normalizing them.
    if (!sameBytes(content, encoded)) return null;
    return encoded;
  } catch {
    return null;
  }
}

export function sameBytes(left: ArrayBuffer, right: ArrayBuffer): boolean {
  if (left.byteLength !== right.byteLength) return false;
  const a = new Uint8Array(left);
  const b = new Uint8Array(right);
  return a.every((value, index) => value === b[index]);
}

function isSha256(value: string): boolean {
  return /^[a-f0-9]{64}$/i.test(value);
}
