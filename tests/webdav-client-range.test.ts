import { describe, expect, it } from "vitest";
import { RemoteErrorType } from "../src/remote/errors";
import {
  webdavCapabilities,
  type WebDavTransport,
} from "../src/providers/webdav/webdav-probe";
import {
  WebDavClient,
  WebDavRangeMismatchError,
  WebDavReadbackMismatchError,
} from "../src/providers/webdav/webdav-client";
import { FakeRangeWebDavServer } from "./helpers/webdav-range-fixture";

const ENDPOINT = "https://webdav.test/vault";
const credentials = { username: "user", password: "app-password" };
const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);
const textOf = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

function makeClient(
  server: FakeRangeWebDavServer,
  transport: WebDavTransport = server.transport,
): WebDavClient {
  return new WebDavClient({
    endpoint: ENDPOINT,
    credentials,
    transport,
    capabilities: webdavCapabilities(),
  });
}

/** 自查用 transport 包装：206 响应按指定形态去掉或清空 Content-Range。 */
function malformedContentRange(
  server: FakeRangeWebDavServer,
  mode: "missing" | "blank",
): WebDavTransport {
  return async (request) => {
    const response = await server.transport(request);
    if (response.status !== 206) return response;
    const headers = Object.fromEntries(
      Object.entries(response.headers).filter(
        ([name]) => name.toLowerCase() !== "content-range",
      ),
    );
    if (mode === "blank") headers["Content-Range"] = " ";
    return { ...response, headers };
  };
}

function seedBigFile(server: FakeRangeWebDavServer, content = "0123456789"): void {
  server.setFile("/vault/big.bin", bytesOf(content), '"v1"');
}

describe("WebDAV Range 读取（W6 C1）", () => {
  it("206 返回指定闭区间，Range 与 If-Range 头逐字发出", async () => {
    const server = new FakeRangeWebDavServer();
    seedBigFile(server);
    const client = makeClient(server);
    const stat = await client.stat("big.bin");

    const result = await client.readFileRange(
      "big.bin",
      { start: 2, end: 5, ifRangeETag: '"v1"' },
      { stat: stat! },
    );

    expect(result.status).toBe(206);
    expect(textOf(result.bytes)).toBe("2345");
    expect(result.contentRange).toEqual({ start: 2, end: 5, total: 10 });
    const request = server.getRequests().at(-1)!;
    expect(request.range).toBe("bytes=2-5");
    expect(request.ifRange).toBe('"v1"');
  });

  it("省略 end 时请求 bytes=start- 并读到文件末尾", async () => {
    const server = new FakeRangeWebDavServer();
    seedBigFile(server);
    const client = makeClient(server);

    const result = await client.readFileRange("big.bin", { start: 4 });

    expect(result.status).toBe(206);
    expect(textOf(result.bytes)).toBe("456789");
    expect(result.contentRange).toEqual({ start: 4, end: 9, total: 10 });
    expect(server.getRequests().at(-1)!.range).toBe("bytes=4-");
  });

  it("连续块拼接后与整包一致", async () => {
    const server = new FakeRangeWebDavServer();
    seedBigFile(server);
    const client = makeClient(server);
    const stat = await client.stat("big.bin");

    const pieces: string[] = [];
    for (const [start, end] of [[0, 3], [4, 7], [8, 9]] as const) {
      const result = await client.readFileRange(
        "big.bin",
        { start, end, ifRangeETag: stat!.eTag! },
        { stat: stat! },
      );
      expect(result.status).toBe(206);
      pieces.push(textOf(result.bytes));
    }

    expect(pieces.join("")).toBe("0123456789");
    expect(server.getRequests().map((request) => request.range)).toEqual([
      "bytes=0-3",
      "bytes=4-7",
      "bytes=8-9",
    ]);
  });

  it("Content-Range 起点不符时报 RangeMismatch", async () => {
    const server = new FakeRangeWebDavServer({
      contentRange: (start, end, total) => `bytes ${start + 1}-${end}/${total}`,
    });
    seedBigFile(server);
    const client = makeClient(server);

    await expect(
      client.readFileRange("big.bin", { start: 0, end: 3 }),
    ).rejects.toBeInstanceOf(WebDavRangeMismatchError);
  });

  it("Content-Range 覆盖长度不符时报 RangeMismatch", async () => {
    const server = new FakeRangeWebDavServer({
      contentRange: (_start, _end, total) => `bytes 0-1/${total}`,
    });
    seedBigFile(server);
    const client = makeClient(server);

    await expect(
      client.readFileRange("big.bin", { start: 0, end: 3 }),
    ).rejects.toBeInstanceOf(WebDavRangeMismatchError);
  });

  it("206 缺少 Content-Range 时拒绝，不把无区间证据的 body 当作前缀", async () => {
    const server = new FakeRangeWebDavServer();
    seedBigFile(server);
    const client = makeClient(server, malformedContentRange(server, "missing"));

    await expect(
      client.readFileRange("big.bin", { start: 0, end: 3 }),
    ).rejects.toBeInstanceOf(WebDavRangeMismatchError);
    expect(server.getRequests().at(-1)?.status).toBe(206);
  });

  it("206 的 Content-Range 为空值同样拒绝", async () => {
    const server = new FakeRangeWebDavServer();
    seedBigFile(server);
    const client = makeClient(server, malformedContentRange(server, "blank"));

    await expect(
      client.readFileRange("big.bin", { start: 0, end: 3 }),
    ).rejects.toBeInstanceOf(WebDavRangeMismatchError);
  });

  it("206 body 长度不等于期望长度时报 RangeMismatch", async () => {
    const server = new FakeRangeWebDavServer({
      bodyOverride: (body) => body.slice(0, 1),
    });
    seedBigFile(server);
    const client = makeClient(server);

    await expect(
      client.readFileRange("big.bin", { start: 0, end: 3 }),
    ).rejects.toBeInstanceOf(WebDavRangeMismatchError);
  });

  it("服务器忽略 Range 时回 200 整包，contentRange 为 null", async () => {
    const server = new FakeRangeWebDavServer({ ignoreRange: true });
    seedBigFile(server);
    const client = makeClient(server);

    const result = await client.readFileRange("big.bin", {
      start: 0,
      end: 3,
      ifRangeETag: '"v1"',
    });

    expect(result.status).toBe(200);
    expect(result.contentRange).toBeNull();
    expect(textOf(result.bytes)).toBe("0123456789");
    expect(server.getRequests().at(-1)!.range).toBe("bytes=0-3");
  });

  it("200 整包长度与 stat.size 不符时报 WebDavReadbackMismatchError", async () => {
    const server = new FakeRangeWebDavServer({ ignoreRange: true });
    seedBigFile(server);
    const client = makeClient(server);
    const stat = await client.stat("big.bin");

    await expect(
      client.readFileRange(
        "big.bin",
        { start: 0, end: 3 },
        { stat: { ...stat!, size: 11 } },
      ),
    ).rejects.toBeInstanceOf(WebDavReadbackMismatchError);
  });

  it("416 映射为 RangeNotSatisfiable，不吞掉", async () => {
    const server = new FakeRangeWebDavServer({ rejectRange: true });
    seedBigFile(server);
    const client = makeClient(server);

    await expect(
      client.readFileRange("big.bin", { start: 0, end: 3 }),
    ).rejects.toMatchObject({
      type: RemoteErrorType.RangeNotSatisfiable,
      statusCode: 416,
    });
  });

  it("If-Range 只在调用方给出非空值时才发；本方法不判断强弱", async () => {
    const server = new FakeRangeWebDavServer();
    seedBigFile(server);
    const client = makeClient(server);

    await client.readFileRange("big.bin", { start: 0, end: 0, ifRangeETag: "  " });
    expect(server.getRequests().at(-1)!.ifRange).toBeNull();

    await client.readFileRange("big.bin", { start: 0, end: 0, ifRangeETag: 'W/"v1"' });
    expect(server.getRequests().at(-1)!.ifRange).toBe('W/"v1"');
  });

  it("文件不存在时按 404 抛中性错误", async () => {
    const server = new FakeRangeWebDavServer();
    const client = makeClient(server);

    await expect(
      client.readFileRange("missing.bin", { start: 0, end: 3 }),
    ).rejects.toMatchObject({ type: RemoteErrorType.NotFound, statusCode: 404 });
  });
});
