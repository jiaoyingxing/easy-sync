import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { RemoteError, RemoteErrorType } from "../src/remote/errors";
import { rethrowTerminalSharedSyncProtocolTransportError } from "../src/sync/shared-sync-protocol-transport";
import { parseXml, XmlParseError } from "../src/providers/xml";
import { S3Error, s3ErrorFromResponse } from "../src/providers/s3/s3-errors";
import { S3Client, type S3ClientConfig } from "../src/providers/s3/s3-client";
import {
  parseS3EnumCheckpoint,
  runS3Enumeration,
  serializeS3EnumCheckpoint,
  type S3EnumCheckpointStore,
  type S3ListPage,
} from "../src/providers/s3/s3-enum-checkpoint";
import type { S3HttpRequest, S3HttpResponse, S3Transport } from "../src/providers/s3/s3-transport";
import { FakeS3Server } from "./helpers/fake-s3";
import { createFetchS3Transport } from "./helpers/s3-transport";

/**
 * 第二轮 Review 的 S3／XML 修复回归：
 * S1 中性 RemoteError 合同、S2 Complete 恢复证明、S3 create 恢复 ETag 一致性、
 * S4 LIST IsTruncated 严格协议、S5 续点跨页重复检测、S6 重试歧义锁存、
 * XML 数字字符引用整串校验与 XML 1.0 Char 范围。
 */
let fake: FakeS3Server;
let endpoint = "";

beforeAll(async () => {
  fake = new FakeS3Server();
  const started = await fake.start();
  endpoint = started.endpoint;
  expect(started.port).toBeGreaterThan(0);
});

afterAll(async () => {
  await fake.stop();
});

beforeEach(() => {
  fake.reset();
});

afterEach(() => {
  expect(fake.violations).toEqual([]);
});

function bytes(text: string): ArrayBuffer {
  const encoded = new TextEncoder().encode(text);
  return encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function createClient(options: {
  transport?: S3Transport;
  retry?: Partial<NonNullable<S3ClientConfig["retry"]>>;
  refreshCredentials?: () => Promise<{ accessKeyId: string; secretAccessKey: string }>;
} = {}): S3Client {
  return new S3Client({
    endpoint,
    region: "us-east-1",
    bucket: fake.bucket,
    credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret" },
    transport: options.transport ?? createFetchS3Transport(),
    retry: {
      maxAttempts: 3,
      backoffBaseMs: 1,
      maxBackoffMs: 4,
      random: () => 0,
      sleep: async () => undefined,
      ...(options.retry ?? {}),
    },
    refreshCredentials: options.refreshCredentials,
  });
}

function wrapTransport(
  transform: (
    request: S3HttpRequest,
    response: S3HttpResponse,
  ) => S3HttpResponse | Promise<S3HttpResponse>,
): S3Transport {
  const base = createFetchS3Transport();
  return async (request) => transform(request, await base(request));
}

class MemoryCheckpointStore implements S3EnumCheckpointStore {
  value: string | null = null;

  async read(): Promise<string | null> {
    return this.value;
  }

  async write(raw: string): Promise<void> {
    this.value = raw;
  }

  async clear(): Promise<void> {
    this.value = null;
  }
}

describe("S1 S3Error 满足中性 RemoteError 合同", () => {
  it("ExpiredToken → instanceof RemoteError，字段保留且终端重抛生效", () => {
    const error = s3ErrorFromResponse({
      status: 403,
      bodyText: "<Error><Code>ExpiredToken</Code><Message>expired</Message></Error>",
    });
    expect(error).not.toBeNull();
    expect(error).toBeInstanceOf(S3Error);
    expect(error).toBeInstanceOf(RemoteError);
    expect(error?.name).toBe("S3Error");
    expect(error?.type).toBe(RemoteErrorType.AuthExpired);
    expect(error?.statusCode).toBe(403);
    expect(error?.status).toBe(403);
    expect(error?.code).toBe("ExpiredToken");
    expect(error?.providerCode).toBe("ExpiredToken");
    expect(error?.graphCode).toBe("ExpiredToken");
    expect(error?.retry).toBe("after-auth-refresh");
    expect(error?.retryable).toBe(true);
    expect(() => rethrowTerminalSharedSyncProtocolTransportError(error)).toThrow(error);
  });

  it("非终端错误仍是 RemoteError，但不被终端重抛", () => {
    const error = s3ErrorFromResponse({
      status: 403,
      bodyText: "<Error><Code>AccessDenied</Code><Message>denied</Message></Error>",
    });
    expect(error).toBeInstanceOf(RemoteError);
    expect(error?.type).toBe(RemoteErrorType.Forbidden);
    expect(() => rethrowTerminalSharedSyncProtocolTransportError(error)).not.toThrow();
  });

  it("Retry-After 毫秒／秒字段与 withAmbiguousPreviousAttempt 均保留", () => {
    const error = s3ErrorFromResponse({
      status: 429,
      headers: { "retry-after": "2" },
      bodyText: "<Error><Code>SlowDown</Code><Message>slow</Message></Error>",
    });
    expect(error?.retryAfterMs).toBe(2000);
    expect(error?.retryAfterSeconds).toBe(2);
    const marked = error!.withAmbiguousPreviousAttempt();
    expect(marked).toBeInstanceOf(RemoteError);
    expect(marked.ambiguousPreviousAttempt).toBe(true);
    expect(marked.type).toBe(RemoteErrorType.RateLimited);
    expect(marked.code).toBe("SlowDown");
    expect(marked.status).toBe(429);
    expect(marked.statusCode).toBe(429);
    expect(marked.retry).toBe("respect-retry-after");
    expect(marked.retryAfterMs).toBe(2000);
    expect(marked.retryAfterSeconds).toBe(2);
  });
});

describe("S2 Complete 恢复必须证明是我们的写入", () => {
  async function startUpload(
    client: S3Client,
    key: string,
    bodyText: string,
    options: { metadata?: Record<string, string> } = {},
  ): Promise<{ uploadId: string; partETag: string }> {
    const created = await client.createMultipartUpload(key, options);
    const part = await client.uploadPart(key, created.uploadId, 1, bytes(bodyText));
    return { uploadId: created.uploadId, partETag: part.eTag! };
  }

  it("外部同尺寸对象 + NoSuchUpload 不被当作恢复结果", async () => {
    const client = createClient();
    fake.seedObject("big.bin", "evil!!!");
    const external = fake.getObjectSnapshot("big.bin");
    const { uploadId, partETag } = await startUpload(client, "big.bin", "part-1");
    fake.failNext({
      method: "POST",
      keyIncludes: "big.bin",
      queryIncludes: "uploadId=",
      status: 503,
      code: "ServiceUnavailable",
    });
    fake.failNext({
      method: "POST",
      keyIncludes: "big.bin",
      queryIncludes: "uploadId=",
      status: 404,
      code: "NoSuchUpload",
    });

    await expect(
      client.completeMultipartUpload("big.bin", uploadId, [{ partNumber: 1, eTag: partETag }]),
    ).rejects.toMatchObject({ code: "NoSuchUpload", ambiguousPreviousAttempt: true });

    expect(fake.getObjectSnapshot("big.bin")).toEqual(external);
    expect(fake.mutationCounts("big.bin").put).toBe(0);
    expect(fake.requests.some((request) => request.method === "HEAD" && request.key === "big.bin")).toBe(true);
  });

  it("Complete 已提交且 parts 回执一致时，用推导出的 multipart ETag 证明后恢复", async () => {
    const client = createClient();
    const { uploadId, partETag } = await startUpload(client, "big.bin", "part-1");
    fake.failNext({
      method: "POST",
      keyIncludes: "big.bin",
      queryIncludes: "uploadId=",
      status: 503,
      code: "ServiceUnavailable",
      afterCommit: true,
    });

    const completed = await client.completeMultipartUpload("big.bin", uploadId, [
      { partNumber: 1, eTag: partETag },
    ]);

    expect(completed.recovered).toBe(true);
    expect(completed.eTag).toBe(fake.getObjectSnapshot("big.bin")?.eTag);
    expect(fake.mutationCounts("big.bin").put).toBe(1);
    expect(fake.getBody("big.bin")?.toString("utf8")).toBe("part-1");
  });

  it("多部件恢复：按顺序拼接 part 摘要并核对大小总和", async () => {
    const client = createClient();
    const created = await client.createMultipartUpload("multi.bin");
    const first = new Uint8Array(5 * 1024 * 1024).fill(0x61);
    const part1 = await client.uploadPart(
      "multi.bin",
      created.uploadId,
      1,
      first.buffer.slice(0, first.byteLength) as ArrayBuffer,
    );
    const part2 = await client.uploadPart("multi.bin", created.uploadId, 2, bytes("tail"));
    fake.failNext({
      method: "POST",
      keyIncludes: "multi.bin",
      queryIncludes: "uploadId=",
      status: 503,
      code: "ServiceUnavailable",
      afterCommit: true,
    });

    const completed = await client.completeMultipartUpload("multi.bin", created.uploadId, [
      { partNumber: 1, eTag: part1.eTag! },
      { partNumber: 2, eTag: part2.eTag! },
    ]);
    expect(completed.recovered).toBe(true);
    expect(completed.eTag).toBe(fake.getObjectSnapshot("multi.bin")?.eTag);
    expect(fake.getObjectSnapshot("multi.bin")?.size).toBe(5 * 1024 * 1024 + 4);
    expect(fake.mutationCounts("multi.bin").put).toBe(1);
  });

  it("无本地会话时，显式 expectedSize＋expectedSha256 经 GET 验证后恢复", async () => {
    const writer = createClient();
    const { uploadId, partETag } = await startUpload(writer, "big.bin", "part-1");
    const base = createFetchS3Transport();
    let lostResponse = false;
    const transport: S3Transport = async (request) => {
      const response = await base(request);
      if (!lostResponse && request.method === "POST" && request.url.includes("uploadId=")) {
        lostResponse = true;
        return { status: 0, headers: {}, body: new ArrayBuffer(0) };
      }
      return response;
    };
    const recoveryClient = createClient({ transport });

    const completed = await recoveryClient.completeMultipartUpload(
      "big.bin",
      uploadId,
      [{ partNumber: 1, eTag: partETag }],
      { expectedSize: 6, expectedSha256: sha256("part-1") },
    );

    expect(completed.recovered).toBe(true);
    expect(completed.eTag).toBe(fake.getObjectSnapshot("big.bin")?.eTag);
    expect(fake.mutationCounts("big.bin").put).toBe(1);
    expect(fake.requests.some((request) => request.method === "GET" && request.key === "big.bin")).toBe(true);
  });

  it("显式 expectedSha256 不匹配时拒绝恢复（不退回 ETag 或任意对象）", async () => {
    const writer = createClient();
    const { uploadId, partETag } = await startUpload(writer, "big.bin", "part-1");
    const base = createFetchS3Transport();
    let lostResponse = false;
    const transport: S3Transport = async (request) => {
      const response = await base(request);
      if (!lostResponse && request.method === "POST" && request.url.includes("uploadId=")) {
        lostResponse = true;
        return { status: 0, headers: {}, body: new ArrayBuffer(0) };
      }
      return response;
    };
    const recoveryClient = createClient({ transport });

    await expect(
      recoveryClient.completeMultipartUpload(
        "big.bin",
        uploadId,
        [{ partNumber: 1, eTag: partETag }],
        { expectedSize: 6, expectedSha256: sha256("not-our-bytes") },
      ),
    ).rejects.toMatchObject({ code: "NoSuchUpload", ambiguousPreviousAttempt: true });
  });

  it("非标准 multipart ETag 时，非空元数据与大小一致可作为证明", async () => {
    const transport = wrapTransport((request, response) => {
      if (request.method === "HEAD" && request.url.includes("big.bin")) {
        return { ...response, headers: { ...response.headers, etag: '"opaque-etag"' } };
      }
      return response;
    });
    const client = createClient({ transport });
    const { uploadId, partETag } = await startUpload(client, "big.bin", "part-1", {
      metadata: { uploader: "probe" },
    });
    fake.failNext({
      method: "POST",
      keyIncludes: "big.bin",
      queryIncludes: "uploadId=",
      status: 503,
      code: "ServiceUnavailable",
      afterCommit: true,
    });

    const completed = await client.completeMultipartUpload("big.bin", uploadId, [
      { partNumber: 1, eTag: partETag },
    ]);
    expect(completed).toMatchObject({ recovered: true, eTag: '"opaque-etag"' });
    expect(fake.mutationCounts("big.bin").put).toBe(1);
  });
});

describe("S3 create 恢复校验 ETag 身份一致", () => {
  it("HEAD 与 GET 的 ETag 不一致时拒绝恢复并保留原始 412", async () => {
    const transport = wrapTransport((request, response) => {
      if (request.method === "HEAD" && request.url.includes("/note.md")) {
        return { ...response, headers: { ...response.headers, etag: '"head-etag"' } };
      }
      return response;
    });
    const client = createClient({ transport });
    fake.failNext({ method: "PUT", keyIncludes: "note.md", status: 0, afterCommit: true });

    await expect(client.putObjectCreateOnly("note.md", bytes("payload"))).rejects.toMatchObject({
      type: RemoteErrorType.PreconditionFailed,
      status: 412,
    });

    expect(fake.getObjectSnapshot("note.md")?.sha256).toBe(sha256("payload"));
    expect(fake.mutationCounts("note.md").put).toBe(1);
    const methods = fake.requests
      .filter((request) => request.key === "note.md")
      .map((request) => request.method);
    expect(methods).toEqual(expect.arrayContaining(["PUT", "HEAD", "GET"]));
  });
});

describe("S4 ListObjectsV2 的 IsTruncated 严格协议", () => {
  function listResponseClient(xml: string): S3Client {
    const base = createFetchS3Transport();
    const transport: S3Transport = async (request) => {
      if (request.method === "GET" && request.url.includes("list-type=2")) {
        const encoded = new TextEncoder().encode(xml);
        return {
          status: 200,
          headers: { "content-type": "application/xml" },
          body: encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer,
        };
      }
      return base(request);
    };
    return createClient({ transport });
  }

  const invalidCases: Array<[string, string]> = [
    [
      "缺 IsTruncated 但带 NextContinuationToken",
      "<ListBucketResult><NextContinuationToken>next</NextContinuationToken></ListBucketResult>",
    ],
    ["缺 IsTruncated 且无 next token", "<ListBucketResult><KeyCount>0</KeyCount></ListBucketResult>"],
    [
      "IsTruncated 非法值",
      "<ListBucketResult><IsTruncated>maybe</IsTruncated></ListBucketResult>",
    ],
    [
      "IsTruncated=false 却带 NextContinuationToken",
      "<ListBucketResult><IsTruncated>false</IsTruncated><NextContinuationToken>next</NextContinuationToken></ListBucketResult>",
    ],
    [
      "IsTruncated=true 却无 NextContinuationToken",
      "<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>",
    ],
  ];

  for (const [label, xml] of invalidCases) {
    it(`${label} → ProtocolError`, async () => {
      const client = listResponseClient(xml);
      await expect(client.listObjectsV2({ prefix: "notes/" })).rejects.toMatchObject({
        code: "ProtocolError",
        type: RemoteErrorType.Unknown,
        status: 0,
      });
    });
  }

  it("只有显式 IsTruncated=false 且无 next token 才返回完整页", async () => {
    const xml = [
      "<ListBucketResult>",
      "<IsTruncated>false</IsTruncated>",
      '<Contents><Key>notes/a.md</Key><Size>3</Size><ETag>"etag"</ETag><LastModified>t</LastModified></Contents>',
      "</ListBucketResult>",
    ].join("");
    const page = await listResponseClient(xml).listObjectsV2({ prefix: "notes/" });
    expect(page.isTruncated).toBe(false);
    expect(page.nextContinuationToken).toBeUndefined();
    expect(page.objects.map((object) => object.key)).toEqual(["notes/a.md"]);
  });

  it("显式 IsTruncated=true 且带 next token 正常返回截断页", async () => {
    const xml = [
      "<ListBucketResult>",
      "<IsTruncated>true</IsTruncated>",
      "<NextContinuationToken>next-token</NextContinuationToken>",
      "</ListBucketResult>",
    ].join("");
    const page = await listResponseClient(xml).listObjectsV2({ prefix: "notes/" });
    expect(page.isTruncated).toBe(true);
    expect(page.nextContinuationToken).toBe("next-token");
  });

  it("runS3Enumeration 遇缺失 IsTruncated 抛协议错误而不是 complete/deletionPermitted", async () => {
    const client = listResponseClient(
      "<ListBucketResult><Contents><Key>notes/a.md</Key><Size>1</Size></Contents><NextContinuationToken>next</NextContinuationToken></ListBucketResult>",
    );
    await expect(
      runS3Enumeration({
        scopeId: "scope-1",
        prefix: "notes/",
        pageBudget: 10,
        listPage: (token) => client.listObjectsV2({ prefix: "notes/", continuationToken: token }),
      }),
    ).rejects.toMatchObject({ code: "ProtocolError" });
    expect(fake.snapshotStats().userContent.delete).toBe(0);
  });

  it("runS3Enumeration 拒绝 isTruncated=false 却带 next token 的自定义页", async () => {
    await expect(
      runS3Enumeration({
        scopeId: "scope-1",
        prefix: "notes/",
        pageBudget: 10,
        listPage: async () => ({
          objects: [],
          isTruncated: false,
          nextContinuationToken: "still-more",
        }),
      }),
    ).rejects.toMatchObject({ code: "ProtocolError" });
  });

  it("runS3Enumeration 拒绝缺失 isTruncated 的自定义页", async () => {
    await expect(
      runS3Enumeration({
        scopeId: "scope-1",
        prefix: "notes/",
        pageBudget: 10,
        listPage: async () => ({ objects: [] } as unknown as S3ListPage),
      }),
    ).rejects.toMatchObject({ code: "ProtocolError" });
  });
});

describe("S5 续点恢复保留已见 key 证据", () => {
  it("续点序列化／解析往返携带 seenKeys", () => {
    const raw = serializeS3EnumCheckpoint({
      schemaVersion: 1,
      providerKind: "s3",
      scopeId: "scope-1",
      prefix: "notes/",
      continuationToken: "token-1",
      startedAt: "2026-11-17T12:00:00.000Z",
      pages: 2,
      seenKeys: ["notes/a.md", "notes/b.md"],
    });
    expect(parseS3EnumCheckpoint(raw, { scopeId: "scope-1", prefix: "notes/" })).toEqual({
      schemaVersion: 1,
      providerKind: "s3",
      scopeId: "scope-1",
      prefix: "notes/",
      continuationToken: "token-1",
      startedAt: "2026-11-17T12:00:00.000Z",
      pages: 2,
      seenKeys: ["notes/a.md", "notes/b.md"],
    });
  });

  it("预算截断后恢复轮复用上一轮末 key → crossPageDuplicate、零删除", async () => {
    for (let index = 0; index < 4; index += 1) fake.seedObject(`notes/k${index}.md`, "x");
    fake.setCrossPageDuplicate(true);
    const client = createClient();
    const store = new MemoryCheckpointStore();
    const listPage = (token: string | undefined) =>
      client.listObjectsV2({ prefix: "notes/", continuationToken: token, maxKeys: 2 });

    const first = await runS3Enumeration({
      scopeId: "scope-1",
      prefix: "notes/",
      pageBudget: 1,
      store,
      listPage,
    });
    expect(first.complete).toBe(false);
    expect(first.checkpointWritten).toBe(true);
    expect(first.objects.map((object) => object.key)).toEqual(["notes/k0.md", "notes/k1.md"]);
    const rawCheckpoint = JSON.parse(store.value ?? "{}") as { seenKeys?: string[] };
    expect(rawCheckpoint.seenKeys).toEqual(["notes/k0.md", "notes/k1.md"]);

    const second = await runS3Enumeration({
      scopeId: "scope-1",
      prefix: "notes/",
      pageBudget: 10,
      store,
      listPage,
    });
    expect(second.resumed).toBe(true);
    expect(second.crossPageDuplicate).toBe(true);
    expect(second.complete).toBe(false);
    expect(second.deletionPermitted).toBe(false);
    expect(second.checkpointWritten).toBe(false);
    expect(store.value).toBeNull();
    expect(fake.snapshotStats().userContent.delete).toBe(0);
  });

  it("缺 seenKeys 的旧续点不能证明边界 → 视为损坏并从头重列", async () => {
    for (let index = 0; index < 4; index += 1) fake.seedObject(`notes/k${index}.md`, "x");
    const client = createClient();
    const store = new MemoryCheckpointStore();
    store.value = JSON.stringify({
      schemaVersion: 1,
      providerKind: "s3",
      scopeId: "scope-1",
      prefix: "notes/",
      continuationToken: "stale-token",
      startedAt: "2026-11-17T11:00:00.000Z",
      pages: 1,
    });

    const result = await runS3Enumeration({
      scopeId: "scope-1",
      prefix: "notes/",
      pageBudget: 10,
      store,
      listPage: (token) =>
        client.listObjectsV2({ prefix: "notes/", continuationToken: token, maxKeys: 1000 }),
    });
    expect(result.restartReason).toBe("corrupt");
    expect(result.resumed).toBe(false);
    expect(result.complete).toBe(true);
    expect(result.objects).toHaveLength(4);
    expect(store.value).toBeNull();
    expect(fake.snapshotStats().userContent.delete).toBe(0);
  });
});

describe("S6 可重试临时失败保守标记歧义", () => {
  it("503 SlowDown 提交后重试遇 412 → 标记歧义并用内容证明收敛", async () => {
    const client = createClient();
    fake.failNext({
      method: "PUT",
      keyIncludes: "note.md",
      status: 503,
      code: "SlowDown",
      afterCommit: true,
    });

    const result = await client.putObjectCreateOnly("note.md", bytes("payload"));
    expect(result.recovered).toBe(true);
    expect(result.eTag).toBe(fake.getObjectSnapshot("note.md")?.eTag);
    expect(fake.mutationCounts("note.md").put).toBe(1);
    expect(fake.getObjectSnapshot("note.md")?.sha256).toBe(sha256("payload"));
    expect(fake.requests.some((request) => request.method === "HEAD" && request.key === "note.md")).toBe(true);
    expect(fake.requests.some((request) => request.method === "GET" && request.key === "note.md")).toBe(true);
  });

  it("409 ConditionalRequestConflict 重试后遇 412 也标记歧义（仍不覆盖）", async () => {
    const client = createClient();
    fake.seedObject("note.md", "old");
    const head = await client.headObject("note.md");
    fake.failNext({
      method: "PUT",
      keyIncludes: "note.md",
      status: 409,
      code: "ConditionalRequestConflict",
    });
    fake.failNext({
      method: "PUT",
      keyIncludes: "note.md",
      status: 412,
      code: "PreconditionFailed",
    });

    await expect(
      client.putObjectUpdate("note.md", bytes("new"), { ifMatch: head.eTag! }),
    ).rejects.toMatchObject({
      type: RemoteErrorType.PreconditionFailed,
      status: 412,
      ambiguousPreviousAttempt: true,
    });
    expect(fake.getBody("note.md")?.toString("utf8")).toBe("old");
    expect(fake.mutationCounts("note.md").put).toBe(0);
  });

  it("AuthExpired 刷新后遇 412 保持非歧义（确定未授权的拒绝）", async () => {
    let refreshed = 0;
    const client = createClient({
      refreshCredentials: async () => {
        refreshed += 1;
        return { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret-2" };
      },
    });
    fake.seedObject("note.md", "old");
    const head = await client.headObject("note.md");
    fake.failNext({
      method: "PUT",
      keyIncludes: "note.md",
      status: 403,
      code: "ExpiredToken",
    });
    fake.failNext({
      method: "PUT",
      keyIncludes: "note.md",
      status: 412,
      code: "PreconditionFailed",
    });

    await expect(
      client.putObjectUpdate("note.md", bytes("new"), { ifMatch: head.eTag! }),
    ).rejects.toMatchObject({
      type: RemoteErrorType.PreconditionFailed,
      status: 412,
      ambiguousPreviousAttempt: false,
    });
    expect(refreshed).toBe(1);
    expect(fake.getBody("note.md")?.toString("utf8")).toBe("old");
    expect(fake.mutationCounts("note.md").put).toBe(0);
  });

  it("直接 412 不标记歧义", async () => {
    const client = createClient();
    fake.seedObject("note.md", "old");
    await expect(client.putObjectCreateOnly("note.md", bytes("new"))).rejects.toMatchObject({
      type: RemoteErrorType.PreconditionFailed,
      status: 412,
      ambiguousPreviousAttempt: false,
    });
  });
});

describe("P3 XML 数字字符引用严格校验", () => {
  it("合法数字引用按 XML 1.0 Char 范围解码", () => {
    const root = parseXml(
      "<r><v>&#x9;&#10;&#13;&#x20;&#xD7FF;&#xE000;&#xFFFD;&#x10000;&#x10FFFF;&#65;&#x1F600;</v></r>",
    );
    expect(root.children[0].text).toBe(
      "\t\n\r \uD7FF\uE000\uFFFD\uD800\uDC00\uDBFF\uDFFFA\uD83D\uDE00",
    );
  });

  it("尾随垃圾、空数字与非法进制一律抛 XmlParseError", () => {
    const invalid = [
      "&#x41ZZ;",
      "&#12abc;",
      "&#x;",
      "&#;",
      "&#xG1;",
      "&#-1;",
      "&#X41;",
      "&# 65;",
      "&#x41 ;",
      "&#65",
    ];
    for (const reference of invalid) {
      expect(() => parseXml(`<r><v>${reference}</v></r>`), reference).toThrow(XmlParseError);
    }
  });

  it("XML 1.0 禁用的控制字符、代理项与越界码点被拒绝", () => {
    const invalid = [
      "&#0;",
      "&#x1;",
      "&#8;",
      "&#11;",
      "&#12;",
      "&#14;",
      "&#31;",
      "&#xD800;",
      "&#55296;",
      "&#xDFFF;",
      "&#xFFFE;",
      "&#xFFFF;",
      "&#x110000;",
      "&#1114112;",
    ];
    for (const reference of invalid) {
      expect(() => parseXml(`<r><v>${reference}</v></r>`), reference).toThrow(XmlParseError);
    }
  });

  it("属性值中的非法数字引用同样拒绝", () => {
    expect(() => parseXml('<r a="&#x41ZZ;"/>')).toThrow(XmlParseError);
    expect(() => parseXml('<r a="&#12;"/>')).toThrow(XmlParseError);
    expect(parseXml('<r a="&#x41;"/>').attributes.a).toBe("A");
  });
});
