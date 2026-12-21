/**
 * 2026-12-21 全仓深审 WebDAV 修复回归（task-50）。
 *
 * 覆盖四组问题：
 * 1. P1 安全子集未测位：mini-probe 的移动／删除检查被 502 打断时，不得把未测
 *    布尔值当 `false` 持久化成 `stale=false`／空 uncertain 的 cached 结论；
 *    必须回落完整探针。后续 `createFile` 不得把健康服务器误报成
 *    `WebDavUnsafeCreateError`（仍不确定时应是可重试的网络错误）。
 * 2. P2 常量强 ETag：全量探针在条件更新成功后必须验证强 ETag 随内容变化；
 *    常量 ETag 服务器不能得到 `conditionalUpdate/Delete=true`，缓存复用时也
 *    不能重新变 true。
 * 3. P3 根缺失 flattening：根消失后 metadata／batch API 必须重抛
 *    `WebDavRootMissingError`，不能返回 null／全员缺席的 Map。
 * 4. P3 临时目录：`mkcol-existing-201` 服务器上既有 `.easy-sync/tmp` 的
 *    MKCOL 201 不等于「本会话新建」，过期临时文件仍要被清理。
 * 5. 候选：`list()` 的空 207／文件自身条目 207 不能冒充完整空集合快照。
 */
import { describe, expect, it } from "vitest";
import { RemoteError, RemoteErrorType } from "../src/remote/errors";
import {
  WebDavClient,
  WebDavRootMissingError,
  WebDavUnsafeCreateError,
} from "../src/providers/webdav/webdav-client";
import { WebDavProvider } from "../src/providers/webdav/webdav-provider";
import {
  probeWebDavCapabilities,
  WebDavProtocolError,
  type WebDavCapabilityProfile,
  type WebDavHttpRequest,
  type WebDavHttpResponse,
  type WebDavTransport,
} from "../src/providers/webdav/webdav-probe";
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
const USER_ROOT = "/vault";
const NOW = new Date("2026-12-21T00:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;

/** 坚果云式：条件创建不可用、服务端 MOVE 拒绝覆盖（只能用 staged-MOVE 新建）。 */
const NUTSTORE_LIKE: readonly import("./helpers/fake-webdav").FakeWebDavProfile[] = [
  "ignore-if-none-match",
  "move-conflict-on-overwrite",
];

const PROBE_BASE_PATH = /\/\.easy-sync-probe-[^/]+-base\.md$/;
const PROBE_MINI_MOVE_SOURCE = /\/\.easy-sync-probe-[^/]+-s-move-src\.md$/;
const PROBE_ANY_MOVE_SOURCE = /\/\.easy-sync-probe-[^/]+-(?:s-move-src|move-source)\.md$/;
const PROBE_MINI_DELETE_PROBE = /\/\.easy-sync-probe-[^/]+-s-del\.md$/;

function pathOf(request: WebDavHttpRequest): string {
  return decodeURIComponent(new URL(request.url).pathname);
}

function headerValue(
  request: WebDavHttpRequest,
  name: string,
): string | null {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(request.headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return null;
}

interface Fault {
  readonly match: (request: WebDavHttpRequest) => boolean;
  readonly statuses: readonly number[];
  readonly repeatLast?: boolean;
}

/**
 * 与既有 `webdav-transient-retry.test.ts` 相同的 FaultInjector 形状：命中请求
 * 直接返回合成状态，不抵达 fake 服务器（像隧道在途中丢包）。
 */
class FaultInjector {
  private faults: Array<Fault & { index: number }> = [];
  private readonly delegate: WebDavTransport;

  constructor(delegate: WebDavTransport) {
    this.delegate = delegate;
  }

  arm(fault: Fault): void {
    this.faults.push({ ...fault, index: 0 });
  }

  clear(): void {
    this.faults = [];
  }

  readonly transport: WebDavTransport = async (
    request: WebDavHttpRequest,
  ): Promise<WebDavHttpResponse> => {
    for (const fault of this.faults) {
      if (!fault.match(request)) continue;
      const index = fault.repeatLast
        ? Math.min(fault.index, fault.statuses.length - 1)
        : fault.index;
      const status = fault.statuses[index];
      if (status === undefined) continue;
      fault.index += 1;
      return { status, headers: {}, body: new ArrayBuffer(0) };
    }
    return await this.delegate(request);
  };
}

function makeClient(
  transport: WebDavTransport = fixture.transport,
  profile?: WebDavCapabilityProfile,
): WebDavClient {
  return new WebDavClient({
    endpoint,
    credentials,
    transport,
    now: () => NOW,
    ...(profile ? { cachedProfile: profile } : {}),
  });
}

function runProbe(
  transport: WebDavTransport = fixture.transport,
  cachedProfile?: WebDavCapabilityProfile,
) {
  return probeWebDavCapabilities({
    endpoint: WEBDAV_TEST_ENDPOINT,
    rootPath: USER_ROOT,
    credentials,
    transport,
    randomSuffix: () => "fixed",
    now: () => NOW,
    ...(cachedProfile ? { cachedProfile } : {}),
  });
}

async function createProvider(
  transport: WebDavTransport = fixture.transport,
): Promise<WebDavProvider> {
  const client = makeClient(transport);
  await client.initialize();
  return new WebDavProvider({ client, driveId: "webdav.test", now: () => NOW });
}

const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);
const textOf = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

function moveSourceFault(match: RegExp, miniOnly: boolean): Fault {
  return {
    match: (request) => {
      if (request.method !== "PUT") return false;
      const path = pathOf(request);
      if (miniOnly) return PROBE_MINI_MOVE_SOURCE.test(path);
      return PROBE_ANY_MOVE_SOURCE.test(path);
    },
    statuses: [502],
    repeatLast: true,
  };
}

describe("P1 安全子集未测位不得写成干净的 cached false", () => {
  it("502 打断 mini-probe 的移动检查：回落全量探针，后续 staged-MOVE 新建仍成功", async () => {
    fixture.fake.setProfiles(NUTSTORE_LIKE);
    const full = await runProbe();
    expect(full.profileMode).toBe("full");
    expect(full.capabilities).toMatchObject({
      conditionalCreate: false,
      serverSideMove: true,
    });
    expect(full.profile.stale).toBe(false);

    const injector = new FaultInjector(fixture.transport);
    injector.arm(moveSourceFault(PROBE_MINI_MOVE_SOURCE, true));

    const reused = await runProbe(injector.transport, full.profile);
    // 旧实现：mini-probe 跳过未测的移动位，返回 cached 画像：
    // serverSideMove=false、stale=false、uncertain=[]。
    expect(reused.profileMode).toBe("full");
    expect(reused.capabilities).toMatchObject({
      conditionalCreate: false,
      serverSideMove: true,
    });
    expect(reused.uncertainCapabilities).not.toContain("serverSideMove");
    expect(reused.profile.stale).toBe(false);
    expect(reused.profile.capabilities.serverSideMove).toBe(true);

    // 同一个缓存画像经 client 初始化：旧实现会把 serverSideMove 降为 false，
    // 随后 createFile 抛 WebDavUnsafeCreateError。修复后回落全量拿到真实能力，
    // 新建走 staged-MOVE 并成功落盘。
    const client = makeClient(injector.transport, full.profile);
    const probe = await client.initialize();
    expect(probe.capabilities.serverSideMove).toBe(true);
    const created = await client.createFile("note.md", bytesOf("v1"));
    expect(created.strategy).toBe("staged-move");
    expect(textOf((await client.readFile("note.md")).bytes)).toBe("v1");
  });

  it("移动检查持续 502：能力待确认、画像 stale；createFile 报可重试网络错误而非不安全的拒绝", async () => {
    fixture.fake.setProfiles(NUTSTORE_LIKE);
    const full = await runProbe();
    expect(full.capabilities.serverSideMove).toBe(true);

    const injector = new FaultInjector(fixture.transport);
    injector.arm(moveSourceFault(PROBE_ANY_MOVE_SOURCE, false));

    const reused = await runProbe(injector.transport, full.profile);
    expect(reused.profileMode).toBe("full");
    expect(reused.capabilities.serverSideMove).toBe(false);
    expect(reused.uncertainCapabilities).toContain("serverSideMove");
    expect(reused.profile.stale).toBe(true);
    expect(reused.profile.staleReason).toBe("transient-uncertainty");

    const client = makeClient(injector.transport, full.profile);
    const probe = await client.initialize();
    expect(probe.uncertainCapabilities).toContain("serverSideMove");
    const error = await client.createFile("note.md", bytesOf("v1"))
      .catch((caught: unknown) => caught);
    expect(error).not.toBeInstanceOf(WebDavUnsafeCreateError);
    expect(error).toBeInstanceOf(RemoteError);
    expect((error as RemoteError).type).toBe(RemoteErrorType.NetworkError);
    expect((error as RemoteError).graphCode).toBe("webdav-capability-inconclusive");
  });

  it("502 打断 mini-probe 的删除检查：回落全量探针，不把 cached true 覆盖成干净 false", async () => {
    fixture.fake.setProfiles(["strict"]);
    const full = await runProbe();
    expect(full.capabilities.conditionalDelete).toBe(true);
    expect(full.profile.stale).toBe(false);

    const injector = new FaultInjector(fixture.transport);
    injector.arm({
      match: (request) =>
        request.method === "PUT"
        && PROBE_MINI_DELETE_PROBE.test(pathOf(request)),
      statuses: [502],
      repeatLast: true,
    });

    const reused = await runProbe(injector.transport, full.profile);
    // 旧实现：deleteChecked=false → mismatch 跳过删除位 → cached 返回
    // conditionalDelete=false、stale=false、uncertain=[]。
    expect(reused.profileMode).toBe("full");
    expect(reused.capabilities.conditionalDelete).toBe(true);
    expect(reused.uncertainCapabilities).toEqual([]);
    expect(reused.profile.stale).toBe(false);
  });

  it("条件更新检查被瞬态 502 打断且缓存为 false 时，也按未测处理而非干净 false", async () => {
    // 服务器条件更新真实可用，但旧画像把 conditionalUpdate 记成 false
    // （例如服务器行为后来才变好/画像来自旧版本）。此时 mini-probe 的条件
    // 更新检查被 502 打断：旧实现拿未测的 false 与缓存 false 对上，直接返回
    // cached 结论；修复后必须因瞬态失败回落全量探针并标待确认。
    fixture.fake.setProfiles(["strict"]);
    const full = await runProbe();
    expect(full.capabilities.conditionalUpdate).toBe(true);
    const cachedFalse: WebDavCapabilityProfile = {
      ...full.profile,
      capabilities: { ...full.profile.capabilities, conditionalUpdate: false },
    };

    const injector = new FaultInjector(fixture.transport);
    injector.arm({
      match: (request) =>
        request.method === "PUT"
        && PROBE_BASE_PATH.test(pathOf(request))
        && (headerValue(request, "if-match") !== null || headerValue(request, "if") !== null),
      statuses: [502],
      repeatLast: true,
    });

    const reused = await runProbe(injector.transport, cachedFalse);
    // mini-probe 的 stale If-Match PUT 被 502 拦截：conditionalUpdate 未真正
    // 测成 false，但 transientFailure 已置位 → 必须回落完整探针（全量路径用
    // 同样的 base 路径与条件头；此注入持续，因此全量也应记为待确认）。
    expect(reused.profileMode).toBe("full");
    expect(reused.capabilities.conditionalUpdate).toBe(false);
    expect(reused.uncertainCapabilities).toContain("conditionalUpdate");
    expect(reused.profile.stale).toBe(true);
  });
});

describe("P2 常量强 ETag 不能被全量探针接受", () => {
  it("常量强 ETag：条件更新/删除均为 false，并留下 etag-change 观察；缓存复用也不再为 true", async () => {
    fixture.fake.setProfiles(["constant-etag"]);
    const full = await runProbe();
    expect(full.profileMode).toBe("full");
    expect(full.capabilities.conditionalCreate).toBe(true);
    // 旧实现：全量探针不检查 ETag 是否随内容变化，这里两个都是 true。
    expect(full.capabilities.conditionalUpdate).toBe(false);
    expect(full.capabilities.conditionalDelete).toBe(false);
    expect(
      full.observations.find((entry) => entry.step === "conditionalUpdate:etag-change")?.passed,
    ).toBe(false);
    expect(
      full.observations.find((entry) => entry.step === "conditionalDelete:etag-change")?.passed,
    ).toBe(false);
    expect(full.profile.capabilities.conditionalUpdate).toBe(false);
    expect(full.profile.capabilities.conditionalDelete).toBe(false);

    const reused = await runProbe(fixture.transport, full.profile);
    expect(reused.capabilities.conditionalUpdate).toBe(false);
    expect(reused.capabilities.conditionalDelete).toBe(false);
    expect(reused.profile.capabilities.conditionalUpdate).toBe(false);
    expect(reused.profile.capabilities.conditionalDelete).toBe(false);
  });

  it("旧缓存宣称条件更新/删除为 true：常量 ETag 服务器回落全量后不能重新得 true", async () => {
    fixture.fake.setProfiles(["strict"]);
    const healthy = await runProbe();
    expect(healthy.capabilities.conditionalUpdate).toBe(true);
    expect(healthy.capabilities.conditionalDelete).toBe(true);

    // 换成常量 ETag 服务器；旧实现中 mini-probe 发现 ETag 不变 → 回落全量 →
    // 全量又给它 conditionalUpdate/Delete=true。
    fixture.fake.setProfiles(["constant-etag"]);
    const degraded = await runProbe(fixture.transport, healthy.profile);
    expect(degraded.profileMode).toBe("full");
    expect(degraded.capabilities.conditionalUpdate).toBe(false);
    expect(degraded.capabilities.conditionalDelete).toBe(false);
    // 这是服务器的确定性拒绝，不是瞬态不确定。
    expect(degraded.profile.stale).toBe(false);
    expect(degraded.uncertainCapabilities).toEqual([]);
  });
});

describe("P3 根缺失不得被 metadata / batch API 折成 null／全体缺席", () => {
  it("根存在时缺失仍返回 null；根消失后 metadata／batch 均抛 WebDavRootMissingError", async () => {
    fixture.fake.setProfiles(["strict"]);
    fixture.fake.seedFile("/vault/note.md", "note");
    fixture.fake.seedFile("/vault/dir/a.md", "alpha");
    const provider = await createProvider();

    // 正向：根仍在时，缺路径就是普通 null，不误报根缺失。
    expect(await provider.getFileMetadata("vault", "note.md"))
      .toMatchObject({ driveId: "note.md", size: 4 });
    expect(await provider.getFileMetadata("vault", "missing.md")).toBeNull();
    expect(await provider.getDriveItemMetadataById("note.md"))
      .toMatchObject({ id: "note.md" });
    expect(await provider.getDriveItemMetadataById("missing.md")).toBeNull();
    const healthyBatch = await provider.getFileMetadataByPaths("vault", [
      "note.md",
      "missing-a.md",
      "missing-b.md",
      "dir/a.md",
    ]);
    expect(healthyBatch.get("note.md")).not.toBeNull();
    expect(healthyBatch.get("dir/a.md")).not.toBeNull();
    expect(healthyBatch.get("missing-a.md")).toBeNull();
    expect(healthyBatch.get("missing-b.md")).toBeNull();

    // 初始化之后根被另一台设备删掉：清掉内容再删根集合。
    expect((await fixture.raw("DELETE", "/vault/note.md")).status).toBe(204);
    expect((await fixture.raw("DELETE", "/vault/dir/a.md")).status).toBe(204);
    expect((await fixture.raw("DELETE", "/vault/dir")).status).toBe(204);
    expect((await fixture.raw("DELETE", "/vault")).status).toBe(204);

    // 旧实现：这些 API 把根 404 折成 null，批量读甚至返回全员 null 的 Map，
    // 确认删除把它当「远端全部缺席」的证明。
    await expect(provider.getFileMetadata("vault", "missing.md"))
      .rejects.toBeInstanceOf(WebDavRootMissingError);
    await expect(provider.getDriveItemMetadataById("missing.md"))
      .rejects.toBeInstanceOf(WebDavRootMissingError);
    await expect(provider.getRemoteItemMetadata("vault", "missing.md"))
      .rejects.toBeInstanceOf(WebDavRootMissingError);
    await expect(provider.getFileMetadataByPaths("vault", [
      "missing-a.md",
      "missing-b.md",
      "missing-c.md",
    ])).rejects.toBeInstanceOf(WebDavRootMissingError);
    await expect(provider.getFileMetadataByPaths("vault", [
      "dir/missing-a.md",
      "dir/missing-b.md",
      "dir/missing-c.md",
    ])).rejects.toBeInstanceOf(WebDavRootMissingError);
  });
});

describe("P3 mkcol-existing-201 下既有 tmp 的 MKCOL 201 不证明为空", () => {
  it("此前 staged-MOVE 已 ensure 过 tmp 时，过期残片仍被清理，新鲜文件保留", async () => {
    fixture.fake.setProfiles([...NUTSTORE_LIKE, "mkcol-existing-201"]);
    // 预置「上一会话」留下的 tmp 目录与过期残片；目录先于本会话存在。
    const staleName = `create-${(NOW.getTime() - 3 * DAY_MS).toString(36)}-deadbeef`;
    const freshName = `create-${(NOW.getTime() - 60 * 60 * 1000).toString(36)}-cafebabe`;
    fixture.fake.seedFile(`/vault/.easy-sync/tmp/${staleName}`, "stale");
    fixture.fake.seedFile(`/vault/.easy-sync/tmp/${freshName}`, "fresh");
    fixture.fake.setLastModified(
      `/vault/.easy-sync/tmp/${freshName}`,
      new Date(NOW.getTime() - 60 * 60 * 1000),
    );

    const client = makeClient(fixture.transport);
    await client.initialize();
    // staged-MOVE 新建立即 ensure `.easy-sync/tmp`：服务器对已存在目录也回 201。
    const created = await client.createFile("note.md", bytesOf("v1"));
    expect(created.strategy).toBe("staged-move");

    const cleanup = await client.cleanupStaleTemporaryFiles();
    // 旧实现：MKCOL 201 被记为「本会话新建」，cleanup 直接跳过列表，
    // 过期残片永远留在远端。
    expect(cleanup.directoryPresent).toBe(true);
    expect(cleanup.listingComplete).toBe(true);
    expect(cleanup.deleted).toContain(`.easy-sync/tmp/${staleName}`);
    expect(fixture.fake.readText(`/vault/.easy-sync/tmp/${staleName}`)).toBeNull();
    expect(fixture.fake.readText(`/vault/.easy-sync/tmp/${freshName}`)).toBe("fresh");
  });
});

describe("P3 候选：list() 空 207／文件 207 不得冒充完整空集合", () => {
  it("对文件路径 list() 抛协议错误；真实空集合仍返回 [] complete=true", async () => {
    fixture.fake.setProfiles(["strict"]);
    fixture.fake.seedFile("/vault/note.md", "note");
    fixture.fake.seedCollection("/vault/empty");
    const client = makeClient();

    // 旧实现：文件路径的 207 只含该文件自身条目，被过滤后返回
    // [] + complete=true，像是一个空目录快照。
    await expect(client.list("note.md")).rejects.toBeInstanceOf(WebDavProtocolError);

    const empty = await client.list("empty");
    expect(empty).toHaveLength(0);
    expect(empty.complete).toBe(true);
    expect(empty.responseEntryCount).toBe(1);
  });

  it("零 response 的 207（缺集合自身条目）抛协议错误，不返回 complete=true 空列表", async () => {
    fixture.fake.setProfiles(["strict"]);
    const emptyBody = new TextEncoder().encode(
      `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:"></d:multistatus>`,
    ).buffer as ArrayBuffer;
    const transport: WebDavTransport = async (request) => {
      if (
        request.method === "PROPFIND"
        && pathOf(request) === USER_ROOT
        && headerValue(request, "depth") === "1"
      ) {
        return { status: 207, headers: {}, body: emptyBody };
      }
      return await fixture.transport(request);
    };
    const client = makeClient(transport);

    await expect(client.list("")).rejects.toBeInstanceOf(WebDavProtocolError);
  });
});
