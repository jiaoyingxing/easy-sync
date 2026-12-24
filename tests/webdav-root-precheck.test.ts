/**
 * S3 根目录只读预检：放行／拒绝结论（用户 2026-11-23 拍板 Q2A，不做「接管已有内容」）。
 *
 * 这一层只判**保存那一刻**该不该放行，不写任何远端状态。无法验证同样拒绝
 * 保存；本轮没有确认入口，不能把问题拖到同步轮变成「已连接但每轮失败」。
 *
 * 用假传输（按 method／path 路由）验证四处：
 * 1. 自己以前用过（标记身份与库名都对上）→ 放行；
 * 2. 全新但非空 → 拒绝（提示换空文件夹）；
 * 3. 被别的库占用 → 拒绝（并说明是别的库）；
 * 4. 预检执行失败／列表不完整／非 207 → unverifiable（拒绝保存）。
 */
import { describe, expect, it, vi } from "vitest";
import { precheckWebDavRoot } from "../src/cloud/webdav-root-precheck";
import { WebDavClientScopeIo } from "../src/providers/webdav/webdav-scope-io";
import type {
  WebDavHttpRequest,
  WebDavHttpResponse,
  WebDavTransport,
} from "../src/providers/webdav/webdav-probe";
import {
  buildWebDavScopeFields,
  buildWebDavScopeId,
  serializeWebDavScopeMarker,
  webDavScopeFieldsToSyncScope,
} from "../src/providers/webdav/webdav-scope";

const COORDINATES = {
  url: "https://nas.example.com",
  username: "alice",
  rootPrefix: "EasySync",
};
const VAULT_NAME = "MyVault";

function encode(value: string): ArrayBuffer {
  return new TextEncoder().encode(value).buffer as ArrayBuffer;
}

function multistatus(
  entries: Array<{ path: string; isFolder: boolean; size: number }>,
): string {
  const rows = entries.map((entry) => `
  <d:response>
    <d:href>${entry.path}</d:href>
    <d:propstat><d:prop>
      <d:resourcetype>${entry.isFolder ? "<d:collection/>" : ""}</d:resourcetype>
      <d:getcontentlength>${entry.size}</d:getcontentlength>
      <d:getetag>"etag"</d:getetag>
      <d:getlastmodified>Mon, 23 Nov 2026 10:00:00 GMT</d:getlastmodified>
    </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>`).join("");
  return `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">${rows}
</d:multistatus>`;
}

interface FakeRemote {
  /** 根下的非控制面条目（空数组＝空目录）。 */
  readonly rootEntries?: ReadonlyArray<{ path: string; isFolder: boolean }>;
  /** 根下的标记内容；undefined＝没有标记。 */
  readonly marker?: string;
  /** 让所有请求直接失败（模拟网络／服务器不支持）。 */
  readonly failAll?: boolean;
  /** 根集合 PROPFIND 返回非 207（模拟服务器不支持 Depth 1）。 */
  readonly rootListingStatus?: number;
}

const ROOT = "/EasySync";
const MARKER_PATH = `${ROOT}/.easy-sync/scope.json`;

/**
 * 按路径路由的假传输。
 *
 * 必须够真：`readFile` 是「PROPFIND Depth 0 拿 stat → GET 拿字节」两步，
 * 而且会校验字节长度与 stat 一致；只按 method 回一个粗粒度的响应会让
 * 标记读取永远失败（预检因此静默退化成「没结论」）。
 */
function transport(remote: FakeRemote): WebDavTransport {
  return async (request: WebDavHttpRequest): Promise<WebDavHttpResponse> => {
    if (remote.failAll) throw new Error("network down");
    const path = new URL(request.url).pathname;
    const isMarker = path === MARKER_PATH;
    const isRoot = path === ROOT || path === `${ROOT}/`;

    if (request.method === "GET") {
      if (isMarker && remote.marker !== undefined) {
        const body = encode(remote.marker);
        return { status: 200, headers: { etag: '"marker"' }, body };
      }
      if (isMarker) return { status: 404, headers: {}, body: new ArrayBuffer(0) };
      return { status: 404, headers: {}, body: new ArrayBuffer(0) };
    }
    if (request.method === "PROPFIND") {
      if (isMarker) {
        if (remote.marker === undefined) {
          return { status: 404, headers: {}, body: new ArrayBuffer(0) };
        }
        const body = encode(remote.marker);
        return {
          status: 207,
          headers: { "content-type": "application/xml" },
          body: encode(multistatus([
            { path: MARKER_PATH, isFolder: false, size: body.byteLength },
          ])),
        };
      }
      if (isRoot) {
        if (remote.rootListingStatus !== undefined) {
          return {
            status: remote.rootListingStatus,
            headers: {},
            body: new ArrayBuffer(0),
          };
        }
        return {
          status: 207,
          headers: { "content-type": "application/xml" },
          body: encode(multistatus(
            [
              // RFC 4918 §9.1：Depth 1 的 207 必须含被列举集合自身的响应；
              // 客户端的 list() 以它作为「这是完整目录快照」的证据。
              { path: ROOT, isFolder: true, size: 0 },
              ...(remote.rootEntries ?? []).map((entry) => ({ ...entry, size: 1 })),
            ],
          )),
        };
      }
      return { status: 404, headers: {}, body: new ArrayBuffer(0) };
    }
    return { status: 405, headers: {}, body: new ArrayBuffer(0) };
  };
}

/** 造一份「属于某个库、某个 scope」的远端标记。 */
async function markerFor(
  vaultName: string,
  coordinates: { url: string; username: string; rootPrefix: string },
): Promise<string> {
  const fields = await buildWebDavScopeFields({
    endpoint: new URL(coordinates.url).origin,
    rootPath: `/${coordinates.rootPrefix}`,
    username: coordinates.username,
  });
  const scopeId = await buildWebDavScopeId(fields);
  return serializeWebDavScopeMarker({
    schemaVersion: 1,
    providerKind: "webdav",
    vaultName,
    scopeId,
    createdAt: "2026-11-01T00:00:00.000Z",
  });
}

async function localScopeFor(
  coordinates: { url: string; username: string; rootPrefix: string },
) {
  const fields = await buildWebDavScopeFields({
    endpoint: new URL(coordinates.url).origin,
    rootPath: `/${coordinates.rootPrefix}`,
    username: coordinates.username,
  });
  return webDavScopeFieldsToSyncScope(fields);
}

describe("S3 根目录只读预检", () => {
  it("空目录：放行", async () => {
    const verdict = await precheckWebDavRoot({
      coordinates: COORDINATES,
      password: "pw",
      vaultName: VAULT_NAME,
      transport: transport({ rootEntries: [] }),
    });
    expect(verdict).toEqual({ action: "allow", kind: "empty" });
  });

  it("自己以前用过（标记身份与库名都对上）：静默放行", async () => {
    const verdict = await precheckWebDavRoot({
      coordinates: COORDINATES,
      password: "pw",
      vaultName: VAULT_NAME,
      transport: transport({
        marker: await markerFor(VAULT_NAME, COORDINATES),
        rootEntries: [{ path: "/EasySync/note.md", isFolder: false }],
      }),
    });
    expect(verdict).toEqual({ action: "allow", kind: "own" });
  });

  it("全新目录但里面有文件：拒绝，且报出条目数", async () => {
    const verdict = await precheckWebDavRoot({
      coordinates: COORDINATES,
      password: "pw",
      vaultName: VAULT_NAME,
      transport: transport({
        rootEntries: [
          { path: "/EasySync/a.md", isFolder: false },
          { path: "/EasySync/b.md", isFolder: false },
        ],
      }),
    });
    expect(verdict).toEqual({
      action: "refuse",
      kind: "existing-content",
      entryCount: 2,
    });
  });

  it("扫描器自己的控制面目录不算内容（只有一个空 .easy-sync 时仍放行）", async () => {
    const verdict = await precheckWebDavRoot({
      coordinates: COORDINATES,
      password: "pw",
      vaultName: VAULT_NAME,
      transport: transport({
        rootEntries: [{ path: "/EasySync/.easy-sync", isFolder: true }],
      }),
    });
    expect(verdict).toEqual({ action: "allow", kind: "empty" });
  });

  it("只剩 EasySync 探针残留时仍按空目录放行", async () => {
    const verdict = await precheckWebDavRoot({
      coordinates: COORDINATES,
      password: "pw",
      vaultName: VAULT_NAME,
      transport: transport({
        rootEntries: [
          { path: "/EasySync/.easy-sync-probe-fixed-base.md", isFolder: false },
          { path: "/EasySync/.easysync-root-probe-fixed", isFolder: false },
        ],
      }),
    });
    expect(verdict).toEqual({ action: "allow", kind: "empty" });
  });

  it("网关覆盖备份按已有内容拒绝", async () => {
    const verdict = await precheckWebDavRoot({
      coordinates: COORDINATES,
      password: "pw",
      vaultName: VAULT_NAME,
      transport: transport({
        rootEntries: [
          {
            path: "/EasySync/.openlist-backup-123e4567-e89b-12d3-a456-426614174000",
            isFolder: false,
          },
        ],
      }),
    });
    expect(verdict).toEqual({
      action: "refuse",
      kind: "existing-content",
      entryCount: 1,
    });
  });

  it("相似但非探针命名的用户文件仍算已有内容", async () => {
    const verdict = await precheckWebDavRoot({
      coordinates: COORDINATES,
      password: "pw",
      vaultName: VAULT_NAME,
      transport: transport({
        rootEntries: [
          { path: "/EasySync/.easy-sync-probe.md", isFolder: false },
          { path: "/EasySync/.openlist-backup-not-a-uuid", isFolder: false },
        ],
      }),
    });
    expect(verdict).toEqual({
      action: "refuse",
      kind: "existing-content",
      entryCount: 2,
    });
  });

  it("被别的仓库占用：拒绝，且指明是别的仓库", async () => {
    const verdict = await precheckWebDavRoot({
      coordinates: COORDINATES,
      password: "pw",
      vaultName: VAULT_NAME,
      transport: transport({
        marker: await markerFor("AnotherVault", COORDINATES),
        rootEntries: [{ path: "/EasySync/a.md", isFolder: false }],
      }),
    });
    expect(verdict).toEqual({ action: "refuse", kind: "other-vault" });
  });

  it("本机仓库改名（同 scope、库名变了、本地有这份根的状态）：放行", async () => {
    const verdict = await precheckWebDavRoot({
      coordinates: COORDINATES,
      password: "pw",
      vaultName: VAULT_NAME,
      transport: transport({
        marker: await markerFor("OldVaultName", COORDINATES),
        rootEntries: [{ path: "/EasySync/note.md", isFolder: false }],
      }),
      localScope: await localScopeFor(COORDINATES),
    });
    expect(verdict).toEqual({ action: "allow", kind: "own" });
  });

  it("同 scope 但本地没有这份根的提交 state：仍按别的仓库拒绝", async () => {
    const verdict = await precheckWebDavRoot({
      coordinates: COORDINATES,
      password: "pw",
      vaultName: VAULT_NAME,
      transport: transport({
        marker: await markerFor("OldVaultName", COORDINATES),
      }),
      localScope: null,
    });
    expect(verdict).toEqual({ action: "refuse", kind: "other-vault" });
  });

  it("同一个库名但换了地址或账号（接管态）：单独归 takeover-required", async () => {
    // 本轮的边界（用户拍板 Q2A）：不做接管确认，也不能把旧配置记录冒充成
    // 「已经有内容」；用户需要恢复原配置或换空文件夹。
    const verdict = await precheckWebDavRoot({
      coordinates: COORDINATES,
      password: "pw",
      vaultName: VAULT_NAME,
      transport: transport({
        marker: await markerFor(VAULT_NAME, {
          ...COORDINATES,
          username: "someone-else",
        }),
      }),
    });
    expect(verdict).toEqual({ action: "refuse", kind: "takeover-required" });
  });

  it("预检执行失败（网络异常）：拒绝保存为 unverifiable", async () => {
    const verdict = await precheckWebDavRoot({
      coordinates: COORDINATES,
      password: "pw",
      vaultName: VAULT_NAME,
      transport: transport({ failAll: true }),
    });
    expect(verdict).toEqual({ action: "refuse", kind: "unverifiable" });
  });

  it("根列表非 207：拒绝保存为 unverifiable", async () => {
    const verdict = await precheckWebDavRoot({
      coordinates: COORDINATES,
      password: "pw",
      vaultName: VAULT_NAME,
      transport: transport({ rootListingStatus: 405 }),
    });
    expect(verdict).toEqual({ action: "refuse", kind: "unverifiable" });
  });

  it("marker 读不出（内容损坏）：拒绝保存为 unverifiable", async () => {
    const verdict = await precheckWebDavRoot({
      coordinates: COORDINATES,
      password: "pw",
      vaultName: VAULT_NAME,
      transport: transport({ marker: "{not-json" }),
    });
    expect(verdict).toEqual({ action: "refuse", kind: "unverifiable" });
  });

  it("根列表被截断：归 unverifiable，有可见条目也不冒充已有内容", async () => {
    const listSpy = vi
      .spyOn(WebDavClientScopeIo.prototype, "list")
      .mockResolvedValue({
        status: 207,
        entries: [{ path: "/EasySync/a.md", isCollection: false, size: 1 }],
        complete: false,
      });
    try {
      const verdict = await precheckWebDavRoot({
        coordinates: COORDINATES,
        password: "pw",
        vaultName: VAULT_NAME,
        transport: transport({}),
      });
      expect(verdict).toEqual({ action: "refuse", kind: "unverifiable" });
    } finally {
      listSpy.mockRestore();
    }
  });
});
