import { describe, expect, it } from "vitest";
import { WebDavClient } from "../src/providers/webdav/webdav-client";
import { WebDavProvider } from "../src/providers/webdav/webdav-provider";
import {
  idForPath,
  loadIdentityLedger,
  parseIdentityLedger,
  serializeIdentityLedger,
} from "../src/providers/webdav/webdav-identity-ledger";
import type { WebDavTransport } from "../src/providers/webdav/webdav-probe";
import type { FakeWebDavProfile } from "./helpers/fake-webdav";
import {
  installWebDavProbeFixture,
  WEBDAV_TEST_ENDPOINT,
  WEBDAV_TEST_PASSWORD,
  WEBDAV_TEST_USERNAME,
} from "./helpers/webdav-probe-fixture";

/**
 * 切片 B：移动后身份账本重绑的轮内不可用观察缓存。
 *
 * 只缓存本轮已确认不可更新（missing／read-only／corrupt）的账本事实，避免
 * 24 文件改名逐文件重复 PROPFIND identity.json；verified 与瞬态 unavailable
 * 不缓存，缓存由 `resetDownloadStrategy`（执行器每轮入口）清空。
 */
const fixture = installWebDavProbeFixture({ rootPath: "/vault" });
const endpoint = `${WEBDAV_TEST_ENDPOINT}/vault`;
const credentials = {
  username: WEBDAV_TEST_USERNAME,
  password: WEBDAV_TEST_PASSWORD,
};
const LEDGER_PATH = "/vault/.easy-sync/identity.json";
const UUID_A = "00000000000000000000000000000001";
const UUID_B = "00000000000000000000000000000002";
const UUID_C = "00000000000000000000000000000003";
const UPDATED_AT = "2026-12-25T00:00:00.000Z";

function ledgerOf(entries: Record<string, string>) {
  return {
    schemaVersion: 1 as const,
    updatedAt: UPDATED_AT,
    entries,
  };
}

function seedLedger(entries: Record<string, string>): void {
  fixture.fake.seedFile(
    LEDGER_PATH,
    serializeIdentityLedger(ledgerOf(entries)),
  );
}

async function createProvider(options: {
  readonly profiles?: readonly FakeWebDavProfile[];
  readonly transport?: WebDavTransport;
} = {}): Promise<{ provider: WebDavProvider; client: WebDavClient }> {
  fixture.fake.setProfiles(options.profiles ?? ["strict"]);
  const client = new WebDavClient({
    endpoint,
    credentials,
    transport: options.transport ?? fixture.transport,
  });
  await client.initialize();
  return { provider: new WebDavProvider({ client }), client };
}

async function eTagOf(client: WebDavClient, path: string): Promise<string> {
  const stat = await client.stat(path);
  if (!stat?.eTag) throw new Error(`Expected a stat with ETag for ${path}`);
  return stat.eTag;
}

function ledgerStatRequests(
  requests: readonly { readonly method: string; readonly decodedPath: string }[],
): { readonly method: string; readonly decodedPath: string }[] {
  return requests.filter((request) =>
    request.method === "PROPFIND" && request.decodedPath === LEDGER_PATH);
}

/** 只让 identity.json 的 PROPFIND 丢 ETag：账本 read-only，用户文件 MOVE 仍可用。 */
function withoutLedgerETag(transport: WebDavTransport): WebDavTransport {
  return async (request) => {
    const response = await transport(request);
    if (
      request.method !== "PROPFIND"
      || decodeURIComponent(new URL(request.url).pathname) !== LEDGER_PATH
    ) return response;
    const text = new TextDecoder("utf-8")
      .decode(new Uint8Array(response.body))
      .replace(/<d:getetag>[\s\S]*?<\/d:getetag>/g, "");
    return {
      ...response,
      body: new TextEncoder().encode(text).buffer,
    };
  };
}

describe("WebDAV 身份账本重绑轮内缓存", () => {
  it("缺失账本：同轮多次移动只读一次 identity.json，下一轮重新尝试", async () => {
    fixture.fake.seedFile("/vault/a.md", "alpha");
    fixture.fake.seedFile("/vault/b.md", "beta");
    fixture.fake.seedFile("/vault/c.md", "gamma");
    const { provider, client } = await createProvider();
    const [eTagA, eTagB, eTagC] = await Promise.all([
      eTagOf(client, "a.md"),
      eTagOf(client, "b.md"),
      eTagOf(client, "c.md"),
    ]);

    const firstBefore = fixture.fake.requests.length;
    await provider.renameItem("vault", "a.md", "a2.md", "a.md", eTagA);
    await provider.renameItem("vault", "b.md", "b2.md", "b.md", eTagB);
    const firstRound = fixture.fake.requests.slice(firstBefore);
    expect(ledgerStatRequests(firstRound)).toHaveLength(1);
    // 缺失账本只跳过重绑，不凭空创建账本。
    expect(fixture.fake.getResource(LEDGER_PATH)).toBeNull();
    expect(fixture.fake.readText("/vault/a2.md")).toBe("alpha");
    expect(fixture.fake.readText("/vault/b2.md")).toBe("beta");

    // 下一轮边界：缓存清空，第一次移动重新观察 identity.json。
    provider.resetDownloadStrategy();
    const nextBefore = fixture.fake.requests.length;
    await provider.renameItem("vault", "c.md", "c2.md", "c.md", eTagC);
    const nextRound = fixture.fake.requests.slice(nextBefore);
    expect(ledgerStatRequests(nextRound)).toHaveLength(1);
    expect(fixture.fake.getResource(LEDGER_PATH)).toBeNull();
    expect(fixture.fake.readText("/vault/c2.md")).toBe("gamma");
  });

  it("只读账本：同轮多次移动只读一次、不写入，下一轮重新尝试", async () => {
    fixture.fake.seedFile("/vault/a.md", "alpha");
    fixture.fake.seedFile("/vault/b.md", "beta");
    fixture.fake.seedFile("/vault/c.md", "gamma");
    seedLedger({ [UUID_A]: "a.md" });
    const { provider, client } = await createProvider({
      transport: withoutLedgerETag(fixture.transport),
    });
    const [eTagA, eTagB, eTagC] = await Promise.all([
      eTagOf(client, "a.md"),
      eTagOf(client, "b.md"),
      eTagOf(client, "c.md"),
    ]);

    const firstBefore = fixture.fake.requests.length;
    await provider.renameItem("vault", "a.md", "a2.md", "a.md", eTagA);
    await provider.renameItem("vault", "b.md", "b2.md", "b.md", eTagB);
    const firstRound = fixture.fake.requests.slice(firstBefore);
    expect(ledgerStatRequests(firstRound)).toHaveLength(1);
    expect(firstRound.filter((request) =>
      request.method === "GET" && request.decodedPath === LEDGER_PATH))
      .toHaveLength(1);
    expect(firstRound.filter((request) =>
      request.method === "PUT" && request.decodedPath === LEDGER_PATH))
      .toHaveLength(0);
    expect(fixture.fake.readText("/vault/a2.md")).toBe("alpha");
    expect(fixture.fake.readText("/vault/b2.md")).toBe("beta");

    // 只读账本内容仍是旧绑定，证明同轮第二次移动没有重读也没有写入。
    const loaded = await loadIdentityLedger(client);
    expect(loaded.state).toBe("read-only");
    expect(idForPath(loaded.ledger!, "a.md")).toBe(UUID_A);

    provider.resetDownloadStrategy();
    const nextBefore = fixture.fake.requests.length;
    await provider.renameItem("vault", "c.md", "c2.md", "c.md", eTagC);
    const nextRound = fixture.fake.requests.slice(nextBefore);
    expect(ledgerStatRequests(nextRound)).toHaveLength(1);
    expect(nextRound.filter((request) =>
      request.method === "PUT" && request.decodedPath === LEDGER_PATH))
      .toHaveLength(0);
  });

  it("损坏账本：同轮多次移动只读一次，不尝试写入；下一轮重新观察", async () => {
    fixture.fake.seedFile("/vault/a.md", "alpha");
    fixture.fake.seedFile("/vault/b.md", "beta");
    fixture.fake.seedFile("/vault/c.md", "gamma");
    fixture.fake.seedFile(LEDGER_PATH, "{not-json");
    const { provider, client } = await createProvider();
    const [eTagA, eTagB, eTagC] = await Promise.all([
      eTagOf(client, "a.md"),
      eTagOf(client, "b.md"),
      eTagOf(client, "c.md"),
    ]);

    const firstBefore = fixture.fake.requests.length;
    await provider.renameItem("vault", "a.md", "a2.md", "a.md", eTagA);
    await provider.renameItem("vault", "b.md", "b2.md", "b.md", eTagB);
    const firstRound = fixture.fake.requests.slice(firstBefore);
    expect(ledgerStatRequests(firstRound)).toHaveLength(1);
    expect(firstRound.filter((request) =>
      request.method === "PUT" && request.decodedPath === LEDGER_PATH))
      .toHaveLength(0);
    expect(fixture.fake.readText(LEDGER_PATH)).toBe("{not-json");

    provider.resetDownloadStrategy();
    const nextBefore = fixture.fake.requests.length;
    await provider.renameItem("vault", "c.md", "c2.md", "c.md", eTagC);
    const nextRound = fixture.fake.requests.slice(nextBefore);
    expect(ledgerStatRequests(nextRound)).toHaveLength(1);
    expect(fixture.fake.readText(LEDGER_PATH)).toBe("{not-json");
  });

  it("verified 账本：每次移动立即重绑，不缓存可更新观察", async () => {
    fixture.fake.seedFile("/vault/a.md", "alpha");
    fixture.fake.seedFile("/vault/b.md", "beta");
    seedLedger({ [UUID_A]: "a.md", [UUID_B]: "b.md" });
    const { provider, client } = await createProvider();
    const [eTagA, eTagB] = await Promise.all([
      eTagOf(client, "a.md"),
      eTagOf(client, "b.md"),
    ]);

    const before = fixture.fake.requests.length;
    await provider.renameItem("vault", "a.md", "a2.md", "a.md", eTagA);
    await provider.renameItem("vault", "b.md", "b2.md", "b.md", eTagB);
    const round = fixture.fake.requests.slice(before);
    // 两次移动各自读到可更新账本并条件写回；没有把 verified 当缓存跳过。
    expect(round.filter((request) =>
      request.method === "PUT" && request.decodedPath === LEDGER_PATH))
      .toHaveLength(2);
    expect(ledgerStatRequests(round).length).toBeGreaterThanOrEqual(2);
    const loaded = await loadIdentityLedger(client);
    expect(loaded.state).toBe("verified");
    expect(idForPath(loaded.ledger!, "a2.md")).toBe(UUID_A);
    expect(idForPath(loaded.ledger!, "b2.md")).toBe(UUID_B);
    expect(idForPath(loaded.ledger!, "a.md")).toBeNull();
    expect(idForPath(loaded.ledger!, "b.md")).toBeNull();
  });

  it("瞬态读取失败不缓存：同轮下一次移动重新观察并完成重绑", async () => {
    fixture.fake.seedFile("/vault/a.md", "alpha");
    fixture.fake.seedFile("/vault/b.md", "beta");
    seedLedger({ [UUID_B]: "b.md" });
    let failNextLedgerStat = true;
    let ledgerStatAttempts = 0;
    const transport: WebDavTransport = async (request) => {
      if (
        request.method === "PROPFIND"
        && decodeURIComponent(new URL(request.url).pathname) === LEDGER_PATH
      ) {
        // 第一次只读失败（403 不触发客户端瞬态重试），模拟本轮该观察不可用；
        // 若被错误缓存，第二次移动将不再读取账本，b.md 的 uuid 不会重绑。
        ledgerStatAttempts += 1;
        if (failNextLedgerStat) {
          failNextLedgerStat = false;
          return { status: 403, headers: {}, body: new ArrayBuffer(0) };
        }
      }
      return await fixture.transport(request);
    };
    const { provider, client } = await createProvider({ transport });
    const [eTagA, eTagB] = await Promise.all([
      eTagOf(client, "a.md"),
      eTagOf(client, "b.md"),
    ]);

    await provider.renameItem("vault", "a.md", "a2.md", "a.md", eTagA);
    expect(ledgerStatAttempts).toBe(1);
    expect(fixture.fake.readText("/vault/a2.md")).toBe("alpha");

    await provider.renameItem("vault", "b.md", "b2.md", "b.md", eTagB);
    expect(ledgerStatAttempts).toBeGreaterThan(1);
    expect(fixture.fake.readText("/vault/b2.md")).toBe("beta");
    const parsed = parseIdentityLedger(fixture.fake.readText(LEDGER_PATH)!);
    expect(parsed.ok).toBe(true);
    expect(idForPath(parsed.ledger!, "b2.md")).toBe(UUID_B);
    expect(idForPath(parsed.ledger!, "b.md")).toBeNull();
  });

  it("缺失账本同轮外部出现：本轮延后重绑，下一轮重新读取并重绑", async () => {
    fixture.fake.seedFile("/vault/a.md", "alpha");
    fixture.fake.seedFile("/vault/b.md", "beta");
    fixture.fake.seedFile("/vault/c.md", "gamma");
    const { provider, client } = await createProvider();
    const [eTagA, eTagB, eTagC] = await Promise.all([
      eTagOf(client, "a.md"),
      eTagOf(client, "b.md"),
      eTagOf(client, "c.md"),
    ]);

    const firstBefore = fixture.fake.requests.length;
    await provider.renameItem("vault", "a.md", "a2.md", "a.md", eTagA);
    expect(ledgerStatRequests(fixture.fake.requests.slice(firstBefore)))
      .toHaveLength(1);

    // 账本在本轮中途由外部创建（含 c.md → UUID_C 绑定）。
    fixture.fake.seedFile(
      LEDGER_PATH,
      serializeIdentityLedger(ledgerOf({ [UUID_C]: "c.md" })),
    );

    const secondBefore = fixture.fake.requests.length;
    await provider.renameItem("vault", "b.md", "b2.md", "b.md", eTagB);
    // 本轮已缓存「缺失」，不再额外读账本；账本仍只保留外部刚写入的绑定。
    expect(ledgerStatRequests(fixture.fake.requests.slice(secondBefore)))
      .toHaveLength(0);
    const midRound = parseIdentityLedger(fixture.fake.readText(LEDGER_PATH)!);
    expect(idForPath(midRound.ledger!, "c.md")).toBe(UUID_C);

    provider.resetDownloadStrategy();
    const nextBefore = fixture.fake.requests.length;
    await provider.renameItem("vault", "c.md", "c2.md", "c.md", eTagC);
    const nextRound = fixture.fake.requests.slice(nextBefore);
    expect(ledgerStatRequests(nextRound).length).toBeGreaterThanOrEqual(1);
    expect(nextRound.filter((request) =>
      request.method === "PUT" && request.decodedPath === LEDGER_PATH))
      .toHaveLength(1);
    const loaded = await loadIdentityLedger(client);
    expect(loaded.state).toBe("verified");
    expect(idForPath(loaded.ledger!, "c2.md")).toBe(UUID_C);
    expect(idForPath(loaded.ledger!, "c.md")).toBeNull();
  });
});
