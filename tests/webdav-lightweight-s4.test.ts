/**
 * WebDAV 轻量档 S4（DECISIONS 2026-12-26.04）：「无原子能力也照做」的
 * provider 行为——危险动作前留底、best-effort 写／删、成功后不再逐文件回读、
 * 服务器假成功被 GET 证伪、留底未配置时危险动作拒绝。
 */
import { describe, expect, it } from "vitest";
import { WebDavClient } from "../src/providers/webdav/webdav-client";
import {
  WebDavProvider,
  type WebDavRemoteSafetyStash,
} from "../src/providers/webdav/webdav-provider";
import { RemoteErrorType } from "../src/remote/errors";
import type { FakeWebDavProfile } from "./helpers/fake-webdav";
import {
  installWebDavProbeFixture,
  WEBDAV_TEST_ENDPOINT,
  WEBDAV_TEST_PASSWORD,
  WEBDAV_TEST_USERNAME,
} from "./helpers/webdav-probe-fixture";

const fixture = installWebDavProbeFixture({ rootPath: "/vault" });
const endpoint = `${WEBDAV_TEST_ENDPOINT}/vault`;
const credentials = {
  username: WEBDAV_TEST_USERNAME,
  password: WEBDAV_TEST_PASSWORD,
};

const NUTSTORE_PROFILES: readonly FakeWebDavProfile[] = [
  "ignore-if-none-match",
  "ignore-delete-if-match",
  "move-conflict-on-overwrite",
  "depth-infinity-as-one",
  "no-head-length",
  "mkcol-existing-201",
];

function textBytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function textOf(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

interface StashCall {
  readonly path: string;
  readonly text: string;
  readonly reason: string;
}

async function createProvider(
  profiles: readonly FakeWebDavProfile[],
  options: {
    stash?: WebDavRemoteSafetyStash;
    transport?: typeof fixture.transport;
  } = {},
): Promise<{
  provider: WebDavProvider;
  client: WebDavClient;
  stashes: StashCall[];
}> {
  fixture.fake.setProfiles(profiles);
  const client = new WebDavClient({
    endpoint,
    credentials,
    transport: options.transport ?? fixture.transport,
  });
  await client.initialize();
  const stashes: StashCall[] = [];
  const sink: WebDavRemoteSafetyStash = async (request) => {
    stashes.push({
      path: request.path,
      text: textOf(request.bytes),
      reason: request.reason,
    });
    await options.stash?.(request);
  };
  return {
    provider: new WebDavProvider({ client, remoteSafetyStash: sink }),
    client,
    stashes,
  };
}

describe("WebDAV 轻量档 S4", () => {
  const stripAllETags: typeof fixture.transport = async (request) => {
    const response = await fixture.transport(request);
    const headers = Object.fromEntries(
      Object.entries(response.headers).filter(([key]) => key.toLowerCase() !== "etag"),
    );
    if (request.method !== "PROPFIND") return { ...response, headers };
    const xml = new TextDecoder().decode(new Uint8Array(response.body));
    const rewritten = xml.replace(
      /<d:getetag>[^<]*<\/d:getetag>/g,
      "<d:getetag></d:getetag>",
    );
    const encoded = new TextEncoder().encode(rewritten);
    return {
      ...response,
      headers,
      body: encoded.buffer.slice(
        encoded.byteOffset,
        encoded.byteOffset + encoded.byteLength,
      ) as ArrayBuffer,
    };
  };

  it("无 ETag 服务器：已有文件按更新处理（先留底再 best-effort PUT），只带路径也识别为更新", async () => {
    fixture.fake.seedFile("/vault/note.md", "old");
    const { provider, client, stashes } = await createProvider(["strict"], {
      transport: stripAllETags,
    });
    const before = await client.stat("note.md");
    expect(before?.eTag).toBeNull();

    const uploaded = await provider.uploadFile(
      "vault",
      "note.md",
      textBytes("new").buffer as ArrayBuffer,
      undefined,
      undefined,
      "note.md",
    );

    expect(fixture.fake.readText("/vault/note.md")).toBe("new");
    expect(uploaded.size).toBe(3);
    expect(stashes).toEqual([{ path: "note.md", text: "old", reason: "overwrite" }]);
  });

  it("无 ETag 服务器：删除走源类型复核＋留底＋无条件 DELETE；改名不因无 ETag 被拒", async () => {
    fixture.fake.seedFile("/vault/note.md", "old");
    fixture.fake.seedFile("/vault/move.md", "move me");
    const { provider, client, stashes } = await createProvider(["strict"], {
      transport: stripAllETags,
    });

    await provider.deleteItem("vault", "note.md", undefined, undefined, "file");
    expect(fixture.fake.readText("/vault/note.md")).toBeNull();
    expect(stashes).toEqual([{ path: "note.md", text: "old", reason: "delete" }]);

    const moved = await provider.renameItem("vault", "move.md", "moved.md", "move.md", "");
    expect(moved.id).toBe("moved.md");
    expect(fixture.fake.readText("/vault/move.md")).toBeNull();
    expect(fixture.fake.readText("/vault/moved.md")).toBe("move me");
  });

  it("无 ETag 且无条件创建/服务端移动时：新建遇到同名远端先留底再覆盖，不丢旧版本", async () => {
    fixture.fake.seedFile("/vault/ghost.md", "old remote");
    const { provider, stashes } = await createProvider(
      ["ignore-if-none-match", "no-move"],
      {
      transport: stripAllETags,
      },
    );

    await provider.uploadFile(
      "vault",
      "ghost.md",
      textBytes("new local").buffer as ArrayBuffer,
    );

    expect(fixture.fake.readText("/vault/ghost.md")).toBe("new local");
    expect(stashes).toEqual([{ path: "ghost.md", text: "old remote", reason: "overwrite" }]);
  });

  it("PROPFIND 省略 ETag 引号时与 PUT 响应头规范化一致（下一轮不误判远端变化）", async () => {
    fixture.fake.seedFile("/vault/note.md", "old");
    const stripPropfindQuotes: typeof fixture.transport = async (request) => {
      const response = await fixture.transport(request);
      if (request.method !== "PROPFIND") return response;
      const xml = new TextDecoder().decode(new Uint8Array(response.body));
      const rewritten = xml.replace(
        /(<d:getetag>)"?([^<]*?)"?<\/d:getetag>/g,
        (_match, open: string, value: string) => `${open}${value}</d:getetag>`,
      );
      const encoded = new TextEncoder().encode(rewritten);
      return {
        ...response,
        body: encoded.buffer.slice(
          encoded.byteOffset,
          encoded.byteOffset + encoded.byteLength,
        ) as ArrayBuffer,
      };
    };
    const { provider, client, stashes } = await createProvider(["strict"], {
      transport: stripPropfindQuotes,
    });
    const before = await client.stat("note.md");
    expect(before?.eTag?.startsWith('"')).toBe(true);
    const stat = await client.stat("note.md");
    const uploaded = await provider.uploadFile(
      "vault",
      "note.md",
      textBytes("new content").buffer as ArrayBuffer,
      undefined,
      stat!.eTag!,
    );
    const after = await client.stat("note.md");
    expect(uploaded.eTag).toBe(after?.eTag);
    expect(uploaded.eTag?.startsWith('"')).toBe(true);
    expect(stashes).toEqual([{ path: "note.md", text: "old", reason: "overwrite" }]);
  });

  it("旧状态的无引号 ETag 用于条件更新/删除时，请求侧也规范成带引号形式", async () => {
    fixture.fake.seedFile("/vault/legacy.md", "old");
    const { provider, client, stashes } = await createProvider(["strict"]);
    const initial = await client.stat("legacy.md");
    const unquoted = initial!.eTag!.replace(/^"|"$/g, "");
    expect(unquoted.startsWith('"')).toBe(false);

    await provider.uploadFile(
      "vault",
      "legacy.md",
      textBytes("new").buffer as ArrayBuffer,
      undefined,
      unquoted,
    );
    expect(fixture.fake.readText("/vault/legacy.md")).toBe("new");
    expect(stashes).toEqual([{ path: "legacy.md", text: "old", reason: "overwrite" }]);

    const current = await client.stat("legacy.md");
    const currentUnquoted = current!.eTag!.replace(/^"|"$/g, "");
    await provider.deleteItem(
      "vault",
      "legacy.md",
      currentUnquoted,
      undefined,
      "file",
    );
    expect(fixture.fake.readText("/vault/legacy.md")).toBeNull();
  });

  it("严格服务器删除也先留底（本机归档），再一次条件 DELETE（不再回读）", async () => {
    fixture.fake.seedFile("/vault/note.md", "old");
    const { provider, client, stashes } = await createProvider(["strict"]);
    const stat = await client.stat("note.md");
    const before = fixture.fake.requests.length;

    await provider.deleteItem("vault", "note.md", stat!.eTag!, undefined, "file");

    const requests = fixture.fake.requests.slice(before);
    expect(requests.map((request) => request.method)).toEqual(["GET", "DELETE"]);
    expect(stashes).toEqual([{ path: "note.md", text: "old", reason: "delete" }]);
    expect(fixture.fake.readText("/vault/note.md")).toBeNull();
  });

  it("常量 ETag 更新：先 GET 留底旧内容，再 best-effort PUT；成功不再逐文件回读", async () => {
    fixture.fake.seedFile("/vault/note.md", "old");
    const { provider, client, stashes } = await createProvider(["constant-etag"]);
    const stat = await client.stat("note.md");
    const before = fixture.fake.requests.length;

    const uploaded = await provider.uploadFile(
      "vault",
      "note.md",
      textBytes("new content").buffer as ArrayBuffer,
      undefined,
      stat!.eTag!,
    );

    const requests = fixture.fake.requests.slice(before);
    // 首次上传会做一次会话级临时目录清理探测；随后只有留底 GET 与写 PUT，
    // 成功写不再有逐文件 PROPFIND 回读。
    expect(requests.map((request) => request.method)).toEqual(["PROPFIND", "GET", "PUT"]);
    expect(stashes).toEqual([{ path: "note.md", text: "old", reason: "overwrite" }]);
    expect(fixture.fake.readText("/vault/note.md")).toBe("new content");
    expect(uploaded.eTag).toBe(stat!.eTag);
  });

  it("常量 ETag 删除：先查源类型、GET 留底，再一次 DELETE", async () => {
    fixture.fake.seedFile("/vault/note.md", "old");
    const { provider, client, stashes } = await createProvider(["constant-etag"]);
    const stat = await client.stat("note.md");
    const before = fixture.fake.requests.length;

    await provider.deleteItem("vault", "note.md", stat!.eTag!, undefined, "file");

    const requests = fixture.fake.requests.slice(before);
    expect(requests.map((request) => request.method)).toEqual(["PROPFIND", "GET", "DELETE"]);
    expect(stashes).toEqual([{ path: "note.md", text: "old", reason: "delete" }]);
    expect(fixture.fake.readText("/vault/note.md")).toBeNull();
  });

  it("best-effort 删除预期文件但路径已变集合：先复核类型拒绝，不递归删集合", async () => {
    fixture.fake.seedCollection("/vault/folder");
    fixture.fake.seedFile("/vault/folder/child.md", "keep");
    const { provider } = await createProvider(["constant-etag"]);
    const before = fixture.fake.requests.length;

    await expect(
      provider.deleteItem("vault", "folder", '"whatever"', undefined, "file"),
    ).rejects.toMatchObject({
      type: RemoteErrorType.Conflict,
      graphCode: "webdav-source-kind-changed",
    });

    expect(fixture.fake.readText("/vault/folder/child.md")).toBe("keep");
    expect(
      fixture.fake.requests.slice(before).some((request) => request.method === "DELETE"),
    ).toBe(false);
  });

  it("best-effort 改名预期文件但源已变集合：目标回读报可见冲突，集合内容保留在目标", async () => {
    fixture.fake.seedCollection("/vault/folder");
    fixture.fake.seedFile("/vault/folder/child.md", "keep");
    const { provider } = await createProvider(["constant-etag"]);
    const before = fixture.fake.requests.length;

    await expect(
      provider.renameItem("vault", "folder", "renamed", "folder", '"whatever"'),
    ).rejects.toMatchObject({
      type: RemoteErrorType.Conflict,
      graphCode: "webdav-source-kind-changed",
    });

    // 轻量档不额外预查源（保住 32 文件改名 186 次请求）；极窄竞态下 MOVE 已
    // 发生，但目标回读发现不是计划中的文件，本次不结算成功，内容完好并可见。
    expect(fixture.fake.readText("/vault/renamed/child.md")).toBe("keep");
    expect(fixture.fake.readText("/vault/folder/child.md")).toBeNull();
    expect(
      fixture.fake.requests.slice(before).some((request) => request.method === "MOVE"),
    ).toBe(true);
  });

  it("按身份移动声明 kind=file 但源已是集合：同样由目标回读报可见冲突", async () => {
    fixture.fake.seedCollection("/vault/folder");
    fixture.fake.seedFile("/vault/folder/child.md", "keep");
    const { provider } = await createProvider(["constant-etag"]);

    await expect(
      provider.moveItemById("folder", '"whatever"', "renamed", "/", "file"),
    ).rejects.toMatchObject({
      type: RemoteErrorType.Conflict,
      graphCode: "webdav-source-kind-changed",
    });
    expect(fixture.fake.readText("/vault/renamed/child.md")).toBe("keep");
  });

  it("服务器 2xx 假成功：GET 复核发现内容未变，报失败且远端保持旧版", async () => {
    fixture.fake.seedFile("/vault/note.md", "old");
    const { provider, client, stashes } = await createProvider([
      "constant-etag",
      "put-2xx-without-write",
    ]);
    const stat = await client.stat("note.md");

    await expect(provider.uploadFile(
      "vault",
      "note.md",
      textBytes("new content").buffer as ArrayBuffer,
      undefined,
      stat!.eTag!,
    )).rejects.toThrow(/readback mismatch/);

    expect(stashes).toEqual([{ path: "note.md", text: "old", reason: "overwrite" }]);
    expect(fixture.fake.readText("/vault/note.md")).toBe("old");
  });

  it("留底未配置：best-effort 危险动作拒绝执行，远端保持不变", async () => {
    fixture.fake.seedFile("/vault/note.md", "old");
    fixture.fake.setProfiles(["constant-etag"]);
    const client = new WebDavClient({ endpoint, credentials, transport: fixture.transport });
    await client.initialize();
    const provider = new WebDavProvider({ client });
    const stat = await client.stat("note.md");

    await expect(provider.deleteItem(
      "vault",
      "note.md",
      stat!.eTag!,
      undefined,
      "file",
    )).rejects.toMatchObject({
      type: RemoteErrorType.Conflict,
      graphCode: "webdav-safety-stash-unavailable",
    });
    expect(fixture.fake.readText("/vault/note.md")).toBe("old");
  });

  it("无条件删除能力时：留底 GET 先发现陈旧 ETag，删除被拒绝且不写", async () => {
    fixture.fake.seedFile("/vault/note.md", "v1");
    const { provider, client, stashes } = await createProvider(NUTSTORE_PROFILES);
    const stale = await client.stat("note.md");
    fixture.fake.seedFile("/vault/note.md", "v2");

    await expect(provider.deleteItem(
      "vault",
      "note.md",
      stale!.eTag!,
      undefined,
      "file",
    )).rejects.toMatchObject({ type: RemoteErrorType.PreconditionFailed });

    expect(stashes).toEqual([]);
    expect(fixture.fake.readText("/vault/note.md")).toBe("v2");
  });
});
