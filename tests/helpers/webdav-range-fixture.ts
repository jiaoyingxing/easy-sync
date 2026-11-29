/**
 * W6 C1／C2 专用替身：Range-aware 远端 + 内存 DataAdapter。
 *
 * 现有 `fake-webdav.ts` 明确不模拟 Range，而本切片恰好只测 Range 语义，
 * 所以这里另做一个最小替身：只实现 PROPFIND Depth 0 与 GET（含 206／200／
 * 416），不替代被测规则（何时带 If-Range、200 后怎么重写、416 后怎么重来
 * 都由 provider／client 自己决定）。
 *
 * 请求记录只用于断言：Range／If-Range 原样记录，状态码在响应时回填。
 */
import type { DataAdapter } from "obsidian";
import type {
  WebDavHttpResponse,
  WebDavTransport,
} from "../../src/providers/webdav/webdav-probe";

export interface FakeRangeRequest {
  readonly method: string;
  readonly path: string;
  readonly range: string | null;
  readonly ifRange: string | null;
  status: number;
}

export interface FakeRangeWebDavOptions {
  /** 所有 GET 忽略 Range（含 If-Range），回 200 整包。 */
  readonly ignoreRange?: boolean;
  /** 所有带 Range 的 GET 回 416。 */
  readonly rejectRange?: boolean;
  /** 自定义 `Content-Range`（用于制造起点／长度不符）。 */
  readonly contentRange?: (start: number, end: number, total: number) => string;
  /** 自定义响应体（用于制造 body 长度不符）。 */
  readonly bodyOverride?: (body: Uint8Array, start: number) => Uint8Array;
  /** 返回数字时用该状态码回答带 Range 的 GET（416 会带 `Content-Range: bytes *\/<total>`）。 */
  readonly rangeStatus?: (start: number, total: number) => number | undefined;
  /** 每次 GET 响应前调用；测试可在首个分块后改远端版本。 */
  readonly onGet?: (request: FakeRangeRequest, index: number) => void;
}

interface FakeRangeFile {
  readonly bytes: Uint8Array;
  readonly eTag: string;
}

function normalizePath(path: string): string {
  const segments = path
    .replace(/\\/g, "/")
    .split("/")
    .filter((segment) => segment.length > 0);
  return segments.length === 0 ? "/" : `/${segments.join("/")}`;
}

function decodePathname(pathname: string): string {
  return normalizePath(
    pathname
      .split("/")
      .map((segment) => {
        try {
          return decodeURIComponent(segment);
        } catch {
          return segment;
        }
      })
      .join("/"),
  );
}

function encodeHref(path: string): string {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function utf8(text: string): ArrayBuffer {
  const bytes = new TextEncoder().encode(text);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function bufferOf(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function headerValue(
  headers: Readonly<Record<string, string>>,
  name: string,
): string | null {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return null;
}

export class FakeRangeWebDavServer {
  readonly requests: FakeRangeRequest[] = [];
  private readonly files = new Map<string, FakeRangeFile>();
  private options: FakeRangeWebDavOptions;

  constructor(options: FakeRangeWebDavOptions = {}) {
    this.options = options;
  }

  setOptions(options: FakeRangeWebDavOptions): void {
    this.options = { ...this.options, ...options };
  }

  setFile(path: string, bytes: Uint8Array, eTag = '"v1"'): void {
    this.files.set(normalizePath(path), { bytes, eTag });
  }

  setETag(path: string, eTag: string): void {
    const normalized = normalizePath(path);
    const file = this.files.get(normalized);
    if (!file) throw new Error(`FakeRangeWebDavServer has no file at ${normalized}`);
    this.files.set(normalized, { bytes: file.bytes, eTag });
  }

  removeFile(path: string): void {
    this.files.delete(normalizePath(path));
  }

  getFile(path: string): { bytes: Uint8Array; eTag: string } | null {
    return this.files.get(normalizePath(path)) ?? null;
  }

  /** 只统计 GET 请求，便于断言「续传是否真的少发了整包」。 */
  getRequests(): FakeRangeRequest[] {
    return this.requests.filter((request) => request.method === "GET");
  }

  readonly transport: WebDavTransport = async (request) => {
    const url = new URL(request.url);
    const path = decodePathname(url.pathname);
    const record: FakeRangeRequest = {
      method: request.method,
      path,
      range: headerValue(request.headers, "range"),
      ifRange: headerValue(request.headers, "if-range"),
      status: 0,
    };
    this.requests.push(record);

    if (request.method === "PROPFIND") {
      return this.propfind(path, record);
    }
    if (request.method !== "GET") {
      return this.respond(record, 405);
    }
    return this.get(path, record);
  };

  private propfind(path: string, record: FakeRangeRequest): WebDavHttpResponse {
    const file = this.files.get(path);
    if (!file) return this.respond(record, 404);
    const xml = [
      `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">`,
      `<d:response><d:href>${escapeXml(encodeHref(path))}</d:href>`,
      `<d:propstat><d:prop><d:resourcetype/>`,
      `<d:getcontentlength>${file.bytes.byteLength}</d:getcontentlength>`,
      `<d:getetag>${escapeXml(file.eTag)}</d:getetag>`,
      `<d:getlastmodified>Mon, 01 Jan 2026 00:00:00 GMT</d:getlastmodified>`,
      `</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`,
      `</d:multistatus>`,
    ].join("");
    return this.respond(record, 207, { "Content-Type": "application/xml; charset=utf-8" }, utf8(xml));
  }

  private get(path: string, record: FakeRangeRequest): WebDavHttpResponse {
    const file = this.files.get(path);
    if (!file) return this.respond(record, 404);
    const total = file.bytes.byteLength;
    const rawRange = record.range;
    const parsed = rawRange === null ? null : parseRange(rawRange);
    const ifRangeMatches = record.ifRange === null || record.ifRange === file.eTag;

    if (parsed !== null && !this.options.ignoreRange && ifRangeMatches) {
      const forced = this.options.rangeStatus?.(parsed.start, total);
      if (forced !== undefined) {
        const headers: Record<string, string> = forced === 416
          ? { "Content-Range": `bytes */${total}` }
          : {};
        return this.respond(record, forced, headers);
      }
      if (this.options.rejectRange || parsed.start >= total) {
        return this.respond(record, 416, { "Content-Range": `bytes */${total}` });
      }
      const end = Math.min(parsed.end ?? total - 1, total - 1);
      const body = this.options.bodyOverride
        ? this.options.bodyOverride(file.bytes.slice(parsed.start, end + 1), parsed.start)
        : file.bytes.slice(parsed.start, end + 1);
      const contentRange = this.options.contentRange
        ? this.options.contentRange(parsed.start, end, total)
        : `bytes ${parsed.start}-${end}/${total}`;
      this.options.onGet?.(record, this.requests.filter((r) => r.method === "GET").length);
      return this.respond(record, 206, {
        ETag: file.eTag,
        "Content-Range": contentRange,
      }, bufferOf(body));
    }

    // 无 Range、服务器忽略 Range、或 If-Range 不匹配：200 整包。
    const body = this.options.bodyOverride
      ? this.options.bodyOverride(file.bytes, 0)
      : file.bytes;
    this.options.onGet?.(
      record,
      this.requests.filter((r) => r.method === "GET").length,
    );
    return this.respond(record, 200, { ETag: file.eTag }, bufferOf(body));
  }

  private respond(
    record: FakeRangeRequest,
    status: number,
    headers: Record<string, string> = {},
    body?: ArrayBuffer,
  ): WebDavHttpResponse {
    record.status = status;
    const payload = body ?? new ArrayBuffer(0);
    return {
      status,
      headers: { ...headers, "Content-Length": String(payload.byteLength) },
      body: payload,
    };
  }
}

/** `bytes=start-end` / `bytes=start-`；不可解析时返回 null（按无 Range 处理）。 */
function parseRange(raw: string): { start: number; end: number | null } | null {
  const match = /^bytes=(\d+)-(\d*)$/i.exec(raw.trim());
  if (!match) return null;
  const start = Number.parseInt(match[1], 10);
  if (!Number.isSafeInteger(start)) return null;
  if (match[2].length === 0) return { start, end: null };
  const end = Number.parseInt(match[2], 10);
  if (!Number.isSafeInteger(end) || end < start) return null;
  return { start, end };
}

// ---- 内存 DataAdapter ----

export interface MemoryAdapterOperation {
  readonly op: "writeBinary" | "appendBinary" | "remove" | "write";
  readonly path: string;
}

/** 最小于内存 adapter：只实现本切片用到的读写删。 */
export function createMemoryAdapter(): {
  adapter: DataAdapter;
  files: Map<string, Uint8Array>;
  operations: MemoryAdapterOperation[];
} {
  const files = new Map<string, Uint8Array>();
  const operations: MemoryAdapterOperation[] = [];
  const adapter = {
    async read(path: string): Promise<string> {
      const bytes = files.get(path);
      if (!bytes) throw new Error(`memory adapter has no file at ${path}`);
      return new TextDecoder().decode(bytes);
    },
    async readBinary(path: string): Promise<ArrayBuffer> {
      const bytes = files.get(path);
      if (!bytes) throw new Error(`memory adapter has no file at ${path}`);
      return bufferOf(bytes);
    },
    async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
      operations.push({ op: "writeBinary", path });
      files.set(path, new Uint8Array(data.slice(0)));
    },
    async appendBinary(path: string, data: ArrayBuffer): Promise<void> {
      operations.push({ op: "appendBinary", path });
      const prior = files.get(path) ?? new Uint8Array(0);
      const appended = new Uint8Array(data);
      const merged = new Uint8Array(prior.byteLength + appended.byteLength);
      merged.set(prior);
      merged.set(appended, prior.byteLength);
      files.set(path, merged);
    },
    async remove(path: string): Promise<void> {
      operations.push({ op: "remove", path });
      if (!files.delete(path)) throw new Error(`memory adapter has no file at ${path}`);
    },
    async write(path: string, data: string): Promise<void> {
      operations.push({ op: "write", path });
      files.set(path, new TextEncoder().encode(data));
    },
    async exists(path: string): Promise<boolean> {
      return files.has(path);
    },
    async stat(path: string): Promise<{ size: number; mtime: number } | null> {
      const bytes = files.get(path);
      return bytes ? { size: bytes.byteLength, mtime: 0 } : null;
    },
  } as unknown as DataAdapter;
  return { adapter, files, operations };
}

export function fileText(files: Map<string, Uint8Array>, path: string): string | null {
  const bytes = files.get(path);
  return bytes ? new TextDecoder().decode(bytes) : null;
}
