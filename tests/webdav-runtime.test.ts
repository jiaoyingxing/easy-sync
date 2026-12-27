/**
 * WebDAV 运行时装配测试（W2b-1）。
 *
 * 钉四件事：
 * 1) 没有坐标 / 没有密码时不发起任何网络请求，直接给出稳定原因码；
 * 2) 引导成功时返回 provider ＋ 五字段 scope，并把身份账本状态带出来；
 * 3) 需要「接管」或「远端已有内容」时抛确认类错误，而不是静默继续；
 * 4) 同一份设置下重复 connect 复用缓存，`invalidate()` 之后重新引导。
 */
import { describe, expect, it, vi } from "vitest";
import {
  createWebDavRuntime,
  WebDavRuntimeError,
  WebDavRuntimeNeedsConfirmationError,
} from "../src/cloud/webdav-runtime";
import {
  FakeWebDavServer,
  createLoopbackWebDavTransport,
  type FakeWebDavProfile,
} from "./helpers/fake-webdav";
import {
  buildWebDavScopeFields,
  buildWebDavScopeId,
  buildWebDavScopeMarker,
  serializeWebDavScopeMarker,
} from "../src/providers/webdav/webdav-scope";
import type { WebDavCapabilityProfile } from "../src/providers/webdav/webdav-probe";

const COORDINATES = {
  url: "https://webdav.test/dav",
  username: "probe",
  rootPrefix: "",
} as const;

async function withFake(
  run: (ctx: {
    fake: FakeWebDavServer;
    transport: ReturnType<typeof createLoopbackWebDavTransport>;
  }) => Promise<void>,
  options: {
    seed?: (fake: FakeWebDavServer) => void;
    profiles?: readonly FakeWebDavProfile[];
  } = {},
): Promise<void> {
  const fake = new FakeWebDavServer({
    rootPath: "/dav",
    username: "probe",
    password: "app-password",
    profiles: options.profiles,
  });
  const { port } = await fake.start();
  try {
    options.seed?.(fake);
    await run({ fake, transport: createLoopbackWebDavTransport({ port }) });
  } finally {
    await fake.stop();
  }
}

async function markerForVault(vaultName: string): Promise<string> {
  const fields = await buildWebDavScopeFields({
    endpoint: "https://webdav.test",
    rootPath: "/dav",
    username: "probe",
  });
  const scopeId = await buildWebDavScopeId(fields);
  return serializeWebDavScopeMarker(
    buildWebDavScopeMarker({
      vaultName,
      scopeId,
      createdAt: new Date("2026-11-19T12:00:00.000Z"),
    }),
  );
}

describe("WebDavRuntime", () => {
  it("refuses without coordinates and never calls the transport", async () => {
    const transport = vi.fn();
    const runtime = createWebDavRuntime({
      coordinates: null,
      readPassword: async () => "x",
      transport: transport as never,
      vaultName: "TestVault",
      localStatePresent: () => false,
    });
    await expect(runtime.connect()).rejects.toMatchObject({ reason: "not-configured" });
    expect(transport).not.toHaveBeenCalled();
  });

  it("refuses without a saved password and never calls the transport", async () => {
    const transport = vi.fn();
    const runtime = createWebDavRuntime({
      coordinates: { ...COORDINATES },
      readPassword: async () => null,
      transport: transport as never,
      vaultName: "TestVault",
      localStatePresent: () => false,
    });
    await expect(runtime.connect()).rejects.toMatchObject({ reason: "no-password" });
    expect(transport).not.toHaveBeenCalled();
  });

  it("returns a provider and a five-field scope on a clean root", async () => {
    await withFake(async ({ transport }) => {
      const runtime = createWebDavRuntime({
        coordinates: { ...COORDINATES },
        readPassword: async () => "app-password",
        transport,
        vaultName: "TestVault",
        localStatePresent: () => false,
      });
      const connection = await runtime.connect();
      expect(connection.provider).toBeDefined();
      // 五字段齐全（S0 provider 字段进 scope）。
      expect(connection.scope.providerKind).toBe("webdav");
      expect(connection.scope.endpointId).toBe("https://webdav.test");
      expect(connection.scope.rootPath).toBe("/dav");
      expect(connection.scope.vaultFolderId).toBe("/");
      expect(connection.scope.filesRootId).toBe("/");
      // 账本状态如实带出；没有信任端口时一律 unverified。
      expect(connection.identityState).toBe("unverified");
      expect(connection.ledgerTrusted).toBe(false);
      expect(runtime.peek()).toBe(connection);
    });
  });

  it("W2b-2：账本缺失会触发重建，落待确认标记，成功后清除并转正", async () => {
    await withFake(async ({ transport, fake }) => {
      let marker: Parameters<
        NonNullable<Parameters<typeof createWebDavRuntime>[0]["ledgerTrust"]>["write"]
      >[0] | null = null;
      let clears = 0;
      const runtime = createWebDavRuntime({
        coordinates: { ...COORDINATES },
        readPassword: async () => "app-password",
        transport,
        vaultName: "TestVault",
        localStatePresent: () => false,
        ledgerTrust: {
          read: async () => marker,
          write: async (next) => {
            marker = next;
          },
          clear: async () => {
            clears += 1;
            marker = null;
          },
        },
      });
      const connection = await runtime.connect();
      // 干净根上没有账本 ⇒ 引导阶段重建 ⇒ 本机未确认。
      expect(connection.identityState).toBe("unverified");
      expect(connection.ledgerTrusted).toBe(false);
      expect(connection.provider.identityLedgerConfirmed).toBe(false);
      expect(marker).toMatchObject({
        kind: "webdav-ledger-rebuild-pending",
        scopeId: connection.scopeId,
      });
      // 重建确实写了远端账本（引导层的既有行为）。
      expect(fake.readText("/dav/.easy-sync/identity.json")).not.toBeNull();

      // 一轮成功同步之后：标记清除、身份推断打开。
      expect(await runtime.confirmAfterSuccessfulRound()).toBe(true);
      expect(clears).toBe(1);
      expect(marker).toBeNull();
      expect(runtime.peek()?.ledgerTrusted).toBe(true);
      expect(connection.provider.identityLedgerConfirmed).toBe(true);

      // 再调一次是幂等的：没有标记就不写盘、不改状态。
      expect(await runtime.confirmAfterSuccessfulRound()).toBe(false);
      expect(clears).toBe(1);
    });
  });

  it("W2b-2：待确认标记在位时，健康账本也不打开身份推断", async () => {
    // 先跑一次引导把账本建起来，再模拟「同一 scope 上有未确认的重建」。
    const fake = new FakeWebDavServer({
      rootPath: "/dav",
      username: "probe",
      password: "app-password",
    });
    const { port } = await fake.start();
    try {
      const transport = createLoopbackWebDavTransport({ port });
      const first = createWebDavRuntime({
        coordinates: { ...COORDINATES },
        readPassword: async () => "app-password",
        transport,
        vaultName: "TestVault",
        localStatePresent: () => false,
      });
      const bootstrapped = await first.connect();
      const scopeId = bootstrapped.scopeId;

      const runtime = createWebDavRuntime({
        coordinates: { ...COORDINATES },
        readPassword: async () => "app-password",
        transport,
        vaultName: "TestVault",
        localStatePresent: () => true,
        ledgerTrust: {
          read: async () => ({
            schemaVersion: 1,
            kind: "webdav-ledger-rebuild-pending",
            scopeId,
            entriesDigest: "d".repeat(64),
            eTag: "",
            recordedAt: 1,
          }),
          write: async () => undefined,
          clear: async () => undefined,
        },
      });
      const connection = await runtime.connect();
      // 远端账本此刻是 verified 且强 ETag 在位，但本机有未确认的重建。
      expect(connection.identityState).toBe("unverified");
      expect(connection.ledgerTrusted).toBe(false);
      expect(connection.provider.identityLedgerConfirmed).toBe(false);
    } finally {
      await fake.stop();
    }
  });

  it("W2b-2：别处 scope 的待确认标记不影响本 scope", async () => {
    const fake = new FakeWebDavServer({
      rootPath: "/dav",
      username: "probe",
      password: "app-password",
    });
    const { port } = await fake.start();
    try {
      const transport = createLoopbackWebDavTransport({ port });
      const warmup = createWebDavRuntime({
        coordinates: { ...COORDINATES },
        readPassword: async () => "app-password",
        transport,
        vaultName: "TestVault",
        localStatePresent: () => false,
      });
      await warmup.connect();

      const runtime = createWebDavRuntime({
        coordinates: { ...COORDINATES },
        readPassword: async () => "app-password",
        transport,
        vaultName: "TestVault",
        localStatePresent: () => true,
        ledgerTrust: {
          read: async () => ({
            schemaVersion: 1,
            kind: "webdav-ledger-rebuild-pending",
            scopeId: "e".repeat(32),
            entriesDigest: "f".repeat(64),
            eTag: "",
            recordedAt: 1,
          }),
          write: async () => undefined,
          clear: async () => undefined,
        },
      });
      const connection = await runtime.connect();
      expect(connection.identityState).toBe("verified");
      expect(connection.ledgerTrusted).toBe(true);
      expect(connection.provider.identityLedgerConfirmed).toBe(true);
    } finally {
      await fake.stop();
    }
  });

  it("reuses the cached connection until invalidated", async () => {
    await withFake(async ({ transport, fake }) => {
      const readPassword = vi.fn(async () => "app-password");
      const runtime = createWebDavRuntime({
        coordinates: { ...COORDINATES },
        readPassword,
        transport,
        vaultName: "TestVault",
        localStatePresent: () => false,
      });
      const first = await runtime.connect();
      const before = fake.requests.length;
      const second = await runtime.connect();
      expect(second).toBe(first);
      expect(readPassword).toHaveBeenCalledTimes(1);
      expect(fake.requests.length).toBe(before);

      runtime.invalidate();
      expect(runtime.peek()).toBeNull();
      const third = await runtime.connect();
      expect(third).not.toBe(first);
      expect(readPassword).toHaveBeenCalledTimes(2);
    });
  });

  it("surfaces a wrong password as a runtime error, not a confirmation", async () => {
    await withFake(async ({ transport }) => {
      const runtime = createWebDavRuntime({
        coordinates: { ...COORDINATES },
        readPassword: async () => "wrong-password",
        transport,
        vaultName: "TestVault",
        localStatePresent: () => false,
      });
      await expect(runtime.connect()).rejects.toBeInstanceOf(WebDavRuntimeError);
    });
  });

  it("503 的 BlockedTemporarily 响应体不按服务器身份判限流：任何 host 都走通用错误", async () => {
    await withFake(async ({ transport }) => {
      for (const url of ["https://webdav.test/dav", "https://dav.jianguoyun.com/dav"]) {
        const routed = (request: Parameters<typeof transport>[0]) =>
          transport({
            ...request,
            url: request.url.replace(new URL(url).origin, "https://webdav.test"),
          });
        const runtime = createWebDavRuntime({
          coordinates: { ...COORDINATES, url },
          readPassword: async () => "app-password",
          transport: routed,
          vaultName: "TestVault",
          localStatePresent: () => false,
        });
        const failure = await runtime.connect().catch((caught: unknown) => caught);
        expect(failure).toMatchObject({ name: "WebDavRuntimeError" });
        expect((failure as { reason?: string }).reason).not.toBe("rate-limited");
      }
    }, { profiles: ["blocked-temporarily"] });
  });
  it("surfaces 507 Insufficient Storage as storage-full, not unknown", async () => {
    // 引导要写根探针与标记；远端满盘时这些写入返回 507。此前它落进
    // `unknown`，界面写「原因未知…导出诊断报告」——明明知道是满了。
    await withFake(async ({ transport }) => {
      const runtime = createWebDavRuntime({
        coordinates: { ...COORDINATES },
        readPassword: async () => "app-password",
        transport,
        vaultName: "TestVault",
        localStatePresent: () => false,
      });
      await expect(runtime.connect()).rejects.toMatchObject({
        name: "WebDavRuntimeError",
        reason: "storage-full",
      });
    }, { profiles: ["storage-full"] });
  });

  it("asks for confirmation when the root already holds content", async () => {
    await withFake(async ({ transport }) => {
      const runtime = createWebDavRuntime({
        coordinates: { ...COORDINATES },
        readPassword: async () => "app-password",
        transport,
        vaultName: "TestVault",
        localStatePresent: () => false,
      });
      await expect(runtime.connect()).rejects.toBeInstanceOf(
        WebDavRuntimeNeedsConfirmationError,
      );
    }, { seed: (fake) => { fake.seedFile("/dav/existing.md", "hello"); } });
  });

  it("classifies a marker belonging to another vault as other-vault, not root-unwritable", async () => {
    const marker = await markerForVault("OtherVault");
    await withFake(async ({ transport }) => {
      const runtime = createWebDavRuntime({
        coordinates: { ...COORDINATES },
        readPassword: async () => "app-password",
        transport,
        vaultName: "TestVault",
        localStatePresent: () => false,
      });
      await expect(runtime.connect()).rejects.toMatchObject({
        name: "WebDavRuntimeError",
        reason: "other-vault",
      });
    }, { seed: (fake) => { fake.seedFile("/dav/.easy-sync/scope.json", marker); } });
  });

  it("does not label an unreadable or corrupt scope marker as another vault", async () => {
    await withFake(async ({ transport }) => {
      const runtime = createWebDavRuntime({
        coordinates: { ...COORDINATES },
        readPassword: async () => "app-password",
        transport,
        vaultName: "TestVault",
        localStatePresent: () => false,
      });
      await expect(runtime.connect()).rejects.toMatchObject({
        name: "WebDavRuntimeError",
        reason: "unknown",
      });
    }, {
      seed: (fake) => {
        fake.seedFile("/dav/.easy-sync/scope.json", "{broken");
      },
    });
  });

  it("classifies a root that rejects writes as root-unwritable", async () => {
    await withFake(async ({ transport }) => {
      const runtime = createWebDavRuntime({
        coordinates: { ...COORDINATES },
        readPassword: async () => "app-password",
        transport,
        vaultName: "TestVault",
        localStatePresent: () => false,
      });
      await expect(runtime.connect()).rejects.toMatchObject({
        name: "WebDavRuntimeError",
        reason: "root-unwritable",
      });
    }, { profiles: ["root-files-forbidden"] });
  });

  it("classifies a corrupt ledger that cannot be rebuilt as ledger-unrebuildable", async () => {
    const marker = await markerForVault("TestVault");
    await withFake(async ({ transport }) => {
      const runtime = createWebDavRuntime({
        coordinates: { ...COORDINATES },
        readPassword: async () => "app-password",
        transport,
        vaultName: "TestVault",
        localStatePresent: () => false,
      });
      await expect(runtime.connect()).rejects.toMatchObject({
        name: "WebDavRuntimeError",
        reason: "ledger-unrebuildable",
      });
    }, {
      profiles: ["weak-etag"],
      seed: (fake) => {
        fake.seedFile("/dav/.easy-sync/scope.json", marker);
        fake.seedFile("/dav/.easy-sync/identity.json", "{broken");
      },
    });
  });

  it("classifies a sync root that disappeared or is not a folder as root-missing", async () => {
    await withFake(async ({ transport }) => {
      const runtime = createWebDavRuntime({
        coordinates: { ...COORDINATES, rootPrefix: "not-a-folder" },
        readPassword: async () => "app-password",
        transport,
        vaultName: "TestVault",
        localStatePresent: () => false,
      });
      await expect(runtime.connect()).rejects.toMatchObject({
        name: "WebDavRuntimeError",
        reason: "root-missing",
      });
    }, { seed: (fake) => { fake.seedFile("/dav/not-a-folder", "this is a file"); } });
  });

  it("413 学到的上界写入画像，下次连接后仍跳过已超限的大文件", async () => {
    await withFake(async ({ transport, fake }) => {
      let profile: WebDavCapabilityProfile | null = null;
      const tooBigPath = "/dav/too-big.bin";
      const wrappedTransport: typeof transport = async (request) => {
        if (
          request.method === "PUT"
          && new URL(request.url).pathname === tooBigPath
        ) {
          return { status: 413, headers: {}, body: new ArrayBuffer(0) };
        }
        return await transport(request);
      };
      const runtime = createWebDavRuntime({
        coordinates: { ...COORDINATES },
        readPassword: async () => "app-password",
        transport: wrappedTransport,
        vaultName: "TestVault",
        localStatePresent: () => false,
        readCapabilityProfile: async () => profile,
        writeCapabilityProfile: async (next) => { profile = next; },
        pluginVersion: "test-version",
      });
      const first = await runtime.connect();
      expect(profile?.learnedSinglePutLimitBytes).toBeUndefined();
      const bytes = new TextEncoder().encode("12345").buffer as ArrayBuffer;

      await expect(
        first.provider.uploadFile("TestVault", "too-big.bin", bytes),
      ).rejects.toMatchObject({
        statusCode: 413,
        graphCode: "webdav-payload-too-large",
      });
      await vi.waitFor(() => {
        expect(profile?.learnedSinglePutLimitBytes).toBe(4);
      });

      runtime.invalidate();
      const second = await runtime.connect();
      expect(second.provider.profile.singlePutLimitBytes).toBe(4);
      const before = fake.requests.length;
      await expect(
        second.provider.uploadFile("TestVault", "too-big.bin", bytes),
      ).rejects.toMatchObject({
        statusCode: 413,
        graphCode: "webdav-payload-too-large",
      });
      expect(fake.requests.length).toBe(before);
    });
  });

  it("invalidate 之后旧运行时迟到的 413 不会覆盖重新保存的干净画像", async () => {
    await withFake(async ({ transport }) => {
      let profile: WebDavCapabilityProfile | null = null;
      let releaseUpload!: () => void;
      const uploadGate = new Promise<void>((resolve) => {
        releaseUpload = resolve;
      });
      let markUploadStarted!: () => void;
      const uploadStarted = new Promise<void>((resolve) => {
        markUploadStarted = resolve;
      });
      const tooBigPath = "/dav/too-big.bin";
      const wrappedTransport: typeof transport = async (request) => {
        if (
          request.method === "PUT"
          && new URL(request.url).pathname === tooBigPath
        ) {
          markUploadStarted();
          await uploadGate;
          return { status: 413, headers: {}, body: new ArrayBuffer(0) };
        }
        return await transport(request);
      };
      const runtime = createWebDavRuntime({
        coordinates: { ...COORDINATES },
        readPassword: async () => "app-password",
        transport: wrappedTransport,
        vaultName: "TestVault",
        localStatePresent: () => false,
        readCapabilityProfile: async () => profile,
        writeCapabilityProfile: async (next) => { profile = next; },
        pluginVersion: "test-version",
      });
      const first = await runtime.connect();
      expect(profile?.learnedSinglePutLimitBytes).toBeUndefined();
      const bytes = new TextEncoder().encode("12345").buffer as ArrayBuffer;
      const pendingUpload = first.provider.uploadFile(
        "TestVault",
        "too-big.bin",
        bytes,
      ).catch((error: unknown) => error);
      await uploadStarted;

      // 用户重新保存连接：新画像不带学到的上界；旧运行时此后才收到 413。
      const { learnedSinglePutLimitBytes: _dropped, ...cleanProfile } = profile!;
      profile = cleanProfile;
      runtime.invalidate();
      const second = await runtime.connect();
      releaseUpload();
      await pendingUpload;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect(profile?.learnedSinglePutLimitBytes).toBeUndefined();
      expect(second.provider.profile.singlePutLimitBytes).toBeGreaterThan(4);
    });
  });

  it("轻量档信任画像的 writesLand 漂移时，首写回读反证、关闭快路径并把画像标 stale", async () => {
    await withFake(async ({ transport, fake }) => {
      let profile: WebDavCapabilityProfile | null = null;
      const options = {
        coordinates: { ...COORDINATES },
        readPassword: async () => "app-password",
        transport,
        vaultName: "TestVault",
        localStatePresent: () => false,
        readCapabilityProfile: async () => profile,
        writeCapabilityProfile: async (next: WebDavCapabilityProfile) => {
          profile = next;
        },
        pluginVersion: "test-version",
      };
      const runtime = createWebDavRuntime(options);
      const first = await runtime.connect();
      expect(profile?.protocolFacts.writesLand).toBe(true);
      const firstBytes = new TextEncoder().encode("version-one").buffer as ArrayBuffer;
      const created = await first.provider.uploadFile(
        "TestVault",
        "notes/drift.md",
        firstBytes,
      );
      expect(created.eTag).toBeTruthy();
      const writtenETag = created.eTag;

      // 服务器此后“返回 2xx 但不落盘”；缓存的信任画像仍说 writesLand=true。
      fake.setProfiles(["put-2xx-without-write"]);
      runtime.invalidate();
      const second = await runtime.connect();
      expect(second.client.protocol?.writesLand).toBe(true);

      const secondBytes = new TextEncoder().encode("version-two").buffer as ArrayBuffer;
      await expect(
        second.provider.uploadFile(
          "TestVault",
          "notes/drift.md",
          secondBytes,
          undefined,
          writtenETag,
        ),
      ).rejects.toBeInstanceOf(Error);

      // 读取回到旧字节：本次失败可见，且当前连接不再把后续写入当成功。
      expect(fake.readText("/dav/notes/drift.md")).toBe("version-one");
      expect(second.client.protocol?.writesLand).toBe(false);
      await vi.waitFor(() => {
        expect(profile?.stale).toBe(true);
        expect(profile?.staleReason).toBe("write-readback-mismatch");
      });

      // 下一次引导不再信任 stale 画像，走完整探针拿到 writesLand=false。
      runtime.invalidate();
      const third = await runtime.connect();
      expect(third.client.protocol?.writesLand).toBe(false);
      expect(profile?.stale).toBe(false);
      expect(profile?.protocolFacts.writesLand).toBe(false);
    });
  });
});
