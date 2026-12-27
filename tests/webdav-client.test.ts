import { describe, expect, it } from "vitest";
import { RemoteErrorType } from "../src/remote/errors";
import { webdavCapabilities } from "../src/providers/webdav/webdav-probe";
import {
  WEBDAV_LIST_RESPONSE_HARD_CAP,
  WebDavClient,
  WebDavListingStaleError,
  WebDavPreconditionFailedError,
  WebDavReadbackMismatchError,
  WebDavRootNotWritableError,
  WebDavTargetExistsError,
  WebDavUnsafeCreateError,
  WebDavUnsafeDeleteError,
  WebDavUnsafeUpdateError,
} from "../src/providers/webdav/webdav-client";
import type { FakeWebDavProfile } from "./helpers/fake-webdav";
import {
  installWebDavProbeFixture,
  WEBDAV_TEST_ENDPOINT,
  WEBDAV_TEST_PASSWORD,
  WEBDAV_TEST_USERNAME,
} from "./helpers/webdav-probe-fixture";

const fixture = installWebDavProbeFixture({ rootPath: "/vault" });
const endpoint = `${WEBDAV_TEST_ENDPOINT}/vault`;
const credentials = { username: WEBDAV_TEST_USERNAME, password: WEBDAV_TEST_PASSWORD };

const NUTSTORE_PROFILE: readonly FakeWebDavProfile[] = [
  "ignore-if-none-match",
  "ignore-delete-if-match",
  "move-conflict-on-overwrite",
  "depth-infinity-as-one",
  "no-head-length",
  "mkcol-existing-201",
];

function makeClient(
  profiles: readonly FakeWebDavProfile[] = ["strict"],
  options: {
    capabilities?: ReturnType<typeof webdavCapabilities>;
    transport?: typeof fixture.transport;
  } = {},
): WebDavClient {
  fixture.fake.setProfiles(profiles);
  return new WebDavClient({
    endpoint,
    credentials,
    transport: options.transport ?? fixture.transport,
    ...(options.capabilities ? { capabilities: options.capabilities } : {}),
  });
}

const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);
const textOf = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

describe("strict server round-trip", () => {
  it("initializes, creates with If-None-Match, updates with If-Match and deletes with If-Match", async () => {
    const client = makeClient();
    const probe = await client.initialize();
    expect(probe.capabilities).toMatchObject({
      conditionalCreate: true,
      conditionalUpdate: true,
      conditionalDelete: true,
      serverSideMove: true,
    });

    const created = await client.createFile("note.md", bytesOf("v1"));
    expect(created.strategy).toBe("conditional-put");
    expect(created.stat.size).toBe(2);
    expect(created.stat.eTag).not.toBeNull();
    expect(textOf((await client.readFile("note.md")).bytes)).toBe("v1");

    const meta = await client.stat("note.md");
    expect(meta).toMatchObject({ kind: "file", relativePath: "note.md", weakETag: false });
    const updated = await client.updateFile("note.md", bytesOf("v2"), meta!.eTag!);
    expect(updated.strategy).toBe("conditional-update");
    expect(textOf((await client.readFile("note.md")).bytes)).toBe("v2");

    await expect(
      client.updateFile("note.md", bytesOf("v3"), '"stale-etag"'),
    ).rejects.toBeInstanceOf(WebDavPreconditionFailedError);

    await expect(
      client.deleteFile("note.md", { confirmed: false }),
    ).rejects.toBeInstanceOf(WebDavUnsafeDeleteError);
    await client.deleteFile("note.md", {
      confirmed: true,
      ifMatch: (await client.stat("note.md"))!.eTag,
    });
    expect(await client.stat("note.md")).toBeNull();
  });

  it("lists direct children and accepts an existing collection on MKCOL", async () => {
    const client = makeClient();
    await client.initialize();
    await client.ensureCollection("folder");
    await client.ensureCollection("folder");
    await client.createFile("folder/a.md", bytesOf("a"));
    const listing = await client.list("folder");
    expect(listing.complete).toBe(true);
    expect(listing.map((entry) => entry.relativePath)).toEqual(["folder/a.md"]);
    await expect(client.ensureCollection("missing/child")).rejects.toMatchObject({
      type: RemoteErrorType.Conflict,
    });
  });
});

describe("RFC 4918 If-only server", () => {
  it("probes webdav-if and sends If for update and delete instead of If-Match", async () => {
    const client = makeClient(["if-header-only"]);
    const probe = await client.initialize();
    expect(probe.capabilities).toMatchObject({
      conditionalUpdate: true,
      conditionalDelete: true,
    });
    expect(probe.protocolFacts.updateStrategy).toBe("webdav-if");
    expect(probe.protocolFacts.deleteStrategy).toBe("webdav-if");

    await client.createFile("note.md", bytesOf("v1"));
    const meta = await client.stat("note.md");
    const beforeUpdate = fixture.fake.requests.length;
    await client.updateFile("note.md", bytesOf("v2"), meta!.eTag!);
    const updateRequests = fixture.fake.requests.slice(beforeUpdate);
    expect(updateRequests.some((request) =>
      request.method === "PUT"
      && request.ifHeader !== null
      && request.ifHeader.includes(meta!.eTag!),
    )).toBe(true);
    expect(updateRequests.some((request) =>
      request.method === "PUT" && request.ifMatch !== null,
    )).toBe(false);
    expect(fixture.fake.readText("/vault/note.md")).toBe("v2");

    await expect(
      client.updateFile("note.md", bytesOf("v3"), meta!.eTag!),
    ).rejects.toBeInstanceOf(WebDavPreconditionFailedError);
    expect(fixture.fake.readText("/vault/note.md")).toBe("v2");

    const current = await client.stat("note.md");
    const beforeDelete = fixture.fake.requests.length;
    await client.deleteFile("note.md", {
      confirmed: true,
      ifMatch: current!.eTag,
    });
    const deleteRequests = fixture.fake.requests.slice(beforeDelete);
    expect(deleteRequests.some((request) =>
      request.method === "DELETE"
      && request.ifHeader !== null
      && request.ifHeader.includes(current!.eTag!),
    )).toBe(true);
    expect(deleteRequests.some((request) =>
      request.method === "DELETE" && request.ifMatch !== null,
    )).toBe(false);
    expect(await client.stat("note.md")).toBeNull();
  });
});

describe("If-Unmodified-Since fallback", () => {
  it("probes the date precondition and updates only after the observed second settles", async () => {
    const client = makeClient(["if-unmodified-since-only", "ignore-if-none-match"]);
    const probe = await client.initialize();
    expect(probe.capabilities).toMatchObject({
      conditionalCreate: false,
      conditionalUpdate: true,
    });
    expect(probe.protocolFacts.updateStrategy).toBe("if-unmodified-since");

    await client.createFile("note.md", bytesOf("v1"));
    const meta = await client.stat("note.md");
    const beforeUpdate = fixture.fake.requests.length;
    await client.updateFile("note.md", bytesOf("v2"), meta!.eTag!);
    const updateRequests = fixture.fake.requests.slice(beforeUpdate);
    expect(updateRequests.some((request) =>
      request.method === "PUT" && request.ifUnmodifiedSince !== null,
    )).toBe(true);
    expect(updateRequests.some((request) =>
      request.method === "PUT" && request.ifMatch !== null,
    )).toBe(false);
    expect(fixture.fake.readText("/vault/note.md")).toBe("v2");

    await expect(
      client.updateFile("note.md", bytesOf("v3"), meta!.eTag!),
    ).rejects.toBeInstanceOf(WebDavPreconditionFailedError);
    expect(fixture.fake.readText("/vault/note.md")).toBe("v2");
  }, 20_000);

  it("轻量档：只有 If-Unmodified-Since 证明时 best-effort MOVE 仍完成（目标先查）", async () => {
    const client = makeClient(["if-unmodified-since-only", "ignore-if-none-match"]);
    const probe = await client.initialize();
    expect(probe.protocolFacts.updateStrategy).toBe("if-unmodified-since");
    await client.createFile("ius-move-src.md", bytesOf("v1"));
    const source = await client.stat("ius-move-src.md");
    const before = fixture.fake.requests.length;

    await client.moveFile("ius-move-src.md", "ius-move-dst.md", {
      ifMatch: source!.eTag!,
      kind: "file",
    });

    const requests = fixture.fake.requests.slice(before);
    expect(requests.some((request) => request.method === "MOVE")).toBe(true);
    expect(fixture.fake.readText("/vault/ius-move-src.md")).toBeNull();
    expect(fixture.fake.readText("/vault/ius-move-dst.md")).toBe("v1");
  }, 20_000);

  it("轻量档：探针证明无源条件时 best-effort MOVE 仍完成，目标已存在则先拒绝", async () => {
    const client = makeClient([
      "if-unmodified-since-only",
      "if-unmodified-since-day-granularity",
    ]);
    const probe = await client.initialize();
    expect(probe.protocolFacts.updateStrategy).toBe("none");
    fixture.fake.seedFile("/vault/none-move-src.md", "v1");
    fixture.fake.seedFile("/vault/none-move-dst.md", "target");
    const source = await client.stat("none-move-src.md");

    await expect(
      client.moveFile("none-move-src.md", "none-move-dst.md", {
        ifMatch: source!.eTag!,
        kind: "file",
      }),
    ).rejects.toBeInstanceOf(WebDavTargetExistsError);
    expect(fixture.fake.readText("/vault/none-move-src.md")).toBe("v1");
    expect(fixture.fake.readText("/vault/none-move-dst.md")).toBe("target");

    await client.moveFile("none-move-src.md", "none-move-fresh.md", {
      ifMatch: source!.eTag!,
      kind: "file",
    });
    expect(fixture.fake.readText("/vault/none-move-src.md")).toBeNull();
    expect(fixture.fake.readText("/vault/none-move-fresh.md")).toBe("v1");
  }, 20_000);
});

describe("LOCK-protected update", () => {
  it("probes exclusive write locks and updates inside LOCK/UNLOCK when If-Match is ignored", async () => {
    const client = makeClient(["no-if-match", "lock-enforced"]);
    const probe = await client.initialize();
    expect(probe.capabilities.conditionalUpdate).toBe(true);
    expect(probe.capabilities.conditionalDelete).toBe(true);
    expect(probe.protocolFacts.updateStrategy).toBe("lock");
    expect(probe.protocolFacts.deleteStrategy).toBe("lock");
    expect(probe.protocolFacts.lockMove).toBe(true);

    await client.createFile("note.md", bytesOf("v1"));
    const meta = await client.stat("note.md");
    const beforeUpdate = fixture.fake.requests.length;
    await client.updateFile("note.md", bytesOf("v2"), meta!.eTag!);
    const requests = fixture.fake.requests.slice(beforeUpdate);
    expect(requests.some((request) => request.method === "LOCK")).toBe(true);
    expect(requests.some((request) =>
      request.method === "PUT"
      && request.ifHeader !== null
      && request.ifHeader.includes("opaquelocktoken:"),
    )).toBe(true);
    expect(requests.some((request) => request.method === "UNLOCK")).toBe(true);
    expect(fixture.fake.readText("/vault/note.md")).toBe("v2");

    await expect(
      client.updateFile("note.md", bytesOf("v3"), meta!.eTag!),
    ).rejects.toBeInstanceOf(WebDavPreconditionFailedError);
    expect(fixture.fake.readText("/vault/note.md")).toBe("v2");
    const current = await client.stat("note.md");
    await client.updateFile("note.md", bytesOf("v3"), current!.eTag!);
    expect(fixture.fake.readText("/vault/note.md")).toBe("v3");
  }, 20_000);

  it("deletes through LOCK when If-Match is ignored and refuses a stale reviewed ETag", async () => {
    const client = makeClient(["no-if-match", "lock-enforced"]);
    await client.initialize();
    await client.createFile("delete-me.md", bytesOf("v1"));
    const meta = await client.stat("delete-me.md");

    await expect(
      client.deleteFile("delete-me.md", { ifMatch: '"stale-delete"', confirmed: true }),
    ).rejects.toBeInstanceOf(WebDavPreconditionFailedError);
    expect(fixture.fake.readText("/vault/delete-me.md")).toBe("v1");

    const beforeDelete = fixture.fake.requests.length;
    await client.deleteFile("delete-me.md", { ifMatch: meta!.eTag!, confirmed: true });
    const requests = fixture.fake.requests.slice(beforeDelete);
    expect(requests.some((request) => request.method === "LOCK")).toBe(true);
    expect(requests.some((request) =>
      request.method === "DELETE"
      && request.ifHeader !== null
      && request.ifHeader.includes("opaquelocktoken:"),
    )).toBe(true);
    expect(fixture.fake.readText("/vault/delete-me.md")).toBeNull();
  }, 20_000);

  it("rejects a server that returns a Lock-Token without enforcing the lock", async () => {
    const client = makeClient(["no-if-match", "fake-lock"]);
    const probe = await client.initialize();
    expect(probe.capabilities.conditionalUpdate).toBe(false);
    expect(probe.protocolFacts.updateStrategy).toBe("none");
    expect(
      probe.observations.find((observation) => observation.step === "conditionalUpdate:lock")?.passed,
    ).toBe(false);
  }, 20_000);

  it("moves inside LOCK when If-Match is ignored and refuses a stale reviewed source ETag", async () => {
    const client = makeClient(["no-if-match", "lock-enforced"]);
    await client.initialize();
    await client.createFile("move-src.md", bytesOf("v1"));
    const source = await client.stat("move-src.md");

    await expect(
      client.moveFile("move-src.md", "stale-move.md", { ifMatch: '"stale-move"' }),
    ).rejects.toBeInstanceOf(WebDavPreconditionFailedError);
    expect(fixture.fake.readText("/vault/move-src.md")).toBe("v1");
    expect(fixture.fake.readText("/vault/stale-move.md")).toBeNull();

    const beforeMove = fixture.fake.requests.length;
    const moved = await client.moveFile("move-src.md", "move-dst.md", {
      ifMatch: source!.eTag!,
    });
    const requests = fixture.fake.requests.slice(beforeMove);
    expect(moved.eTag).not.toBeNull();
    expect(fixture.fake.readText("/vault/move-src.md")).toBeNull();
    expect(fixture.fake.readText("/vault/move-dst.md")).toBe("v1");
    expect(requests.some((request) => request.method === "LOCK")).toBe(true);
    expect(requests.some((request) =>
      request.method === "MOVE"
      && request.ifHeader !== null
      && request.ifHeader.includes("opaquelocktoken:"),
    )).toBe(true);
    expect(requests.some((request) => request.method === "UNLOCK")).toBe(true);
  }, 20_000);

  it("lockMove 不成立时轻量档退回 best-effort MOVE（不再一票否决，目标先查）", async () => {
    const client = makeClient(["no-if-match", "lock-enforced", "ignore-lock-on-move"]);
    const probe = await client.initialize();
    expect(probe.protocolFacts.updateStrategy).toBe("lock");
    expect(probe.protocolFacts.deleteStrategy).toBe("lock");
    expect(probe.protocolFacts.lockMove).toBe(false);
    expect(
      probe.observations.find((observation) => observation.step === "move:lock")?.passed,
    ).toBe(false);
    await client.createFile("lock-move-src.md", bytesOf("v1"));
    const source = await client.stat("lock-move-src.md");
    const before = fixture.fake.requests.length;
    await client.moveFile("lock-move-src.md", "lock-move-dst.md", { ifMatch: source!.eTag! });
    const requests = fixture.fake.requests.slice(before);
    expect(requests.some((request) => request.method === "MOVE")).toBe(true);
    expect(requests.some((request) => request.method === "LOCK")).toBe(false);
    expect(fixture.fake.readText("/vault/lock-move-src.md")).toBeNull();
    expect(fixture.fake.readText("/vault/lock-move-dst.md")).toBe("v1");
  }, 20_000);

  it("releases the destination lock when MOVE landed but target readback fails", async () => {
    let failTargetStat = false;
    const transport: typeof fixture.transport = async (request) => {
      if (
        failTargetStat
        && request.method === "PROPFIND"
        && request.url.endsWith("/vault/move-down-dst.md")
      ) {
        return { status: 500, headers: {}, body: new ArrayBuffer(0) };
      }
      return await fixture.transport(request);
    };
    const client = makeClient(["no-if-match", "lock-enforced"], { transport });
    await client.initialize();
    await client.createFile("move-down-src.md", bytesOf("v1"));
    const source = await client.stat("move-down-src.md");
    const before = fixture.fake.requests.length;
    failTargetStat = true;
    const error = await client.moveFile("move-down-src.md", "move-down-dst.md", {
      ifMatch: source!.eTag!,
      kind: "file",
    }).then(() => null, (caught: unknown) => caught);
    failTargetStat = false;

    expect(error).not.toBeNull();
    expect(fixture.fake.readText("/vault/move-down-src.md")).toBeNull();
    expect(fixture.fake.readText("/vault/move-down-dst.md")).toBe("v1");
    const unlocks = fixture.fake.requests
      .slice(before)
      .filter((request) => request.method === "UNLOCK");
    expect(unlocks).toHaveLength(1);
    expect(unlocks[0].rawUrl).toContain("/vault/move-down-dst.md");

    // The target lock was released: the next locked update can take it again.
    const target = await client.stat("move-down-dst.md");
    await client.updateFile("move-down-dst.md", bytesOf("v2"), target!.eTag!);
    expect(fixture.fake.readText("/vault/move-down-dst.md")).toBe("v2");
  }, 20_000);

  it("refuses a collection MOVE before sending a file LOCK (with or without explicit kind)", async () => {
    const client = makeClient(["no-if-match", "lock-enforced"]);
    const probe = await client.initialize();
    expect(probe.protocolFacts.lockMove).toBe(true);
    await client.ensureCollection("lock-folder");
    const meta = await client.stat("lock-folder");
    const before = fixture.fake.requests.length;

    await expect(
      client.moveFile("lock-folder", "lock-folder-moved", {
        ifMatch: meta!.eTag!,
        kind: "collection",
      }),
    ).rejects.toThrow(/LOCK move covers files only/);
    // A caller that omits kind must not probe a collection with a file LOCK either.
    await expect(
      client.moveFile("lock-folder", "lock-folder-moved", { ifMatch: meta!.eTag! }),
    ).rejects.toThrow(/LOCK move covers files only/);

    const requests = fixture.fake.requests.slice(before);
    expect(requests.some((request) =>
      request.method === "LOCK" || request.method === "MOVE",
    )).toBe(false);
    expect(await client.stat("lock-folder")).not.toBeNull();
    expect(await client.stat("lock-folder-moved")).toBeNull();
  }, 20_000);
});

describe("collection delete preconditions follow deleteStrategy", () => {
  it("if-header-only: collection DELETE uses RFC 4918 If, rejects a stale ETag and deletes the current shell", async () => {
    const client = makeClient(["if-header-only"]);
    const probe = await client.initialize();
    expect(probe.protocolFacts.deleteStrategy).toBe("webdav-if");
    await client.ensureCollection("if-empty");
    const meta = await client.stat("if-empty");
    const before = fixture.fake.requests.length;

    await expect(
      client.deleteEmptyCollection("if-empty", { confirmed: true, ifMatch: '"stale"' }),
    ).rejects.toBeInstanceOf(WebDavPreconditionFailedError);
    expect(await client.stat("if-empty")).not.toBeNull();

    await client.deleteEmptyCollection("if-empty", {
      confirmed: true,
      ifMatch: meta!.eTag!,
    });
    const deletes = fixture.fake.requests
      .slice(before)
      .filter((request) => request.method === "DELETE");
    expect(deletes).toHaveLength(2);
    for (const request of deletes) {
      expect(request.ifMatch).toBeNull();
      expect(request.ifHeader).not.toBeNull();
    }
    expect(deletes[0].ifHeader).toContain('"stale"');
    expect(deletes[1].ifHeader).toContain(meta!.eTag!);
    expect(await client.stat("if-empty")).toBeNull();
  }, 20_000);

  it("lock strategy: refuses a collection DELETE because only file-level LOCK was proven", async () => {
    const client = makeClient(["no-if-match", "lock-enforced"]);
    const probe = await client.initialize();
    expect(probe.protocolFacts.deleteStrategy).toBe("lock");
    await client.ensureCollection("lock-empty");
    const meta = await client.stat("lock-empty");
    const before = fixture.fake.requests.length;

    await expect(
      client.deleteEmptyCollection("lock-empty", {
        confirmed: true,
        ifMatch: meta!.eTag!,
      }),
    ).rejects.toBeInstanceOf(WebDavUnsafeDeleteError);

    const requests = fixture.fake.requests.slice(before);
    expect(requests.some((request) =>
      request.method === "DELETE" || request.method === "LOCK",
    )).toBe(false);
    expect(await client.stat("lock-empty")).not.toBeNull();
  }, 20_000);

  it("conditionalDelete=true without an ETag: refuses instead of sending an unconditional collection DELETE", async () => {
    const client = makeClient();
    const probe = await client.initialize();
    expect(probe.capabilities.conditionalDelete).toBe(true);
    await client.ensureCollection("no-key-empty");
    const before = fixture.fake.requests.length;

    await expect(
      client.deleteEmptyCollection("no-key-empty", { confirmed: true, ifMatch: "" }),
    ).rejects.toBeInstanceOf(WebDavUnsafeDeleteError);

    expect(fixture.fake.requests.slice(before).some((request) => request.method === "DELETE"))
      .toBe(false);
    expect(await client.stat("no-key-empty")).not.toBeNull();
  }, 20_000);

  it("no-if-match server (conditionalDelete=false): rechecks a stale ETag before DELETE; current ETag deletes", async () => {
    const client = makeClient(["no-if-match"]);
    const probe = await client.initialize();
    expect(probe.capabilities.conditionalDelete).toBe(false);
    await client.ensureCollection("fallback-empty");
    const meta = await client.stat("fallback-empty");
    const before = fixture.fake.requests.length;

    await expect(
      client.deleteEmptyCollection("fallback-empty", { confirmed: true, ifMatch: '"stale"' }),
    ).rejects.toBeInstanceOf(WebDavPreconditionFailedError);
    expect(fixture.fake.requests.slice(before).some((request) => request.method === "DELETE"))
      .toBe(false);
    expect(await client.stat("fallback-empty")).not.toBeNull();

    const beforeDelete = fixture.fake.requests.length;
    await client.deleteEmptyCollection("fallback-empty", {
      confirmed: true,
      ifMatch: meta!.eTag!,
    });
    const deletes = fixture.fake.requests
      .slice(beforeDelete)
      .filter((request) => request.method === "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0].ifMatch).toBeNull();
    expect(deletes[0].ifHeader).toBeNull();
    expect(await client.stat("fallback-empty")).toBeNull();
  }, 20_000);
});

describe("listing completeness (2026-11-29)", () => {
  it("treats a single no-Link page under the hard cap as complete", async () => {
    const client = makeClient();
    await client.initialize();
    fixture.fake.seedCollection("/vault/big");
    for (let index = 0; index < 1000; index += 1) {
      fixture.fake.seedFile(`/vault/big/f-${String(index).padStart(4, "0")}.md`, "x");
    }

    const listing = await client.list("big");
    expect(listing.complete).toBe(true);
    expect(listing.pageCount).toBe(1);
    expect(listing.responseEntryCount).toBe(1001);
    expect(listing.entryLimit).toBe(WEBDAV_LIST_RESPONSE_HARD_CAP);
  }, 60_000);

  it("follows Link rel=next and treats the final page as complete", async () => {
    const client = makeClient(["strict", "paginate-750"]);
    await client.initialize();
    fixture.fake.seedCollection("/vault/big");
    for (let index = 0; index < 1001; index += 1) {
      fixture.fake.seedFile(`/vault/big/f-${String(index).padStart(4, "0")}.md`, "x");
    }

    const listing = await client.list("big");
    expect(listing.complete).toBe(true);
    expect(listing.pageCount).toBe(2);
    expect(listing).toHaveLength(1001);
  }, 60_000);

  it("fails closed at the response hard cap", async () => {
    const client = makeClient();
    await client.initialize();
    fixture.fake.seedCollection("/vault/huge");
    for (let index = 0; index < WEBDAV_LIST_RESPONSE_HARD_CAP; index += 1) {
      fixture.fake.seedFile(`/vault/huge/f-${String(index).padStart(5, "0")}.md`, "x");
    }

    const listing = await client.list("huge");
    expect(listing.complete).toBe(false);
    expect(listing.responseEntryCount).toBeGreaterThanOrEqual(
      WEBDAV_LIST_RESPONSE_HARD_CAP,
    );
  }, 180_000);
});

describe("Nutstore profile (real-server facts, 2026-11-19)", () => {
  it("probe reports the degraded primitives without pretending", async () => {
    const client = makeClient(NUTSTORE_PROFILE);
    const probe = await client.initialize();
    expect(probe.capabilities).toMatchObject({
      conditionalCreate: false,
      conditionalUpdate: true,
      conditionalDelete: false,
      serverSideMove: true,
    });
    expect(probe.protocolFacts).toMatchObject({
      rootReadable: true,
      depthInfinity: false,
      head: false,
      etagPresent: true,
      moveOverwriteReject: true,
      pathEncodingRoundTrip: true,
    });
  });

  it("creates through a unique temp name + MOVE and leaves no temp residue", async () => {
    const client = makeClient(NUTSTORE_PROFILE);
    await client.initialize();
    const created = await client.createFile("中文 空格#%😀.md", bytesOf("v1"));
    expect(created.strategy).toBe("staged-move");
    expect(created.stat.size).toBe(2);
    expect(created.stat.eTag).not.toBeNull();
    expect(textOf((await client.readFile("中文 空格#%😀.md")).bytes)).toBe("v1");
    expect(await client.list(".easy-sync/tmp")).toHaveLength(0);
  });

  it("ensures the staged-MOVE temp collections once per session", async () => {
    const client = makeClient(NUTSTORE_PROFILE);
    await client.initialize();
    const start = fixture.fake.requests.length;
    await client.createFile("one.md", bytesOf("1"));
    await client.createFile("two.md", bytesOf("2"));
    await client.createFile("three.md", bytesOf("3"));
    const ensured = fixture.fake.requests
      .slice(start)
      .filter((entry) =>
        entry.method === "MKCOL"
        && (
          entry.decodedPath === "/vault/.easy-sync"
          || entry.decodedPath === "/vault/.easy-sync/tmp"
        ));
    // One ensure of each control collection, not two per staged create.
    expect(ensured.map((entry) => entry.decodedPath)).toEqual([
      "/vault/.easy-sync",
      "/vault/.easy-sync/tmp",
    ]);
  });

  it("batches a concurrent upload wave's post-write readbacks into one listing", async () => {
    const client = makeClient(NUTSTORE_PROFILE);
    await client.initialize();
    const start = fixture.fake.requests.length;
    await Promise.all(
      Array.from({ length: 3 }, (_, index) =>
        client.createFile(`wave-${index}.md`, bytesOf(`v${index}`))),
    );
    const requests = fixture.fake.requests.slice(start);
    const puts = requests.filter((entry) =>
      entry.method === "PUT"
      && entry.decodedPath.startsWith("/vault/.easy-sync/tmp/create-"));
    const moves = requests.filter((entry) =>
      entry.method === "MOVE"
      && entry.destination?.includes("/wave-"));
    const parentListings = requests.filter((entry) =>
      entry.method === "PROPFIND"
      && entry.depth === "1"
      && entry.decodedPath === "/vault");
    const perFileListings = requests.filter((entry) =>
      entry.method === "PROPFIND"
      && entry.depth === "0"
      && entry.decodedPath.startsWith("/vault/wave-"));
    expect(puts).toHaveLength(3);
    expect(moves).toHaveLength(3);
    // One parent Depth-1 readback settles the whole wave; no per-file
    // Depth-0 stat is spent on the three created files.
    expect(parentListings).toHaveLength(1);
    expect(perFileListings).toHaveLength(0);
  });

  it("keeps a lone staged create on the per-file stat", async () => {
    const client = makeClient(NUTSTORE_PROFILE);
    await client.initialize();
    const start = fixture.fake.requests.length;
    await client.createFile("lone.md", bytesOf("x"));
    const requests = fixture.fake.requests.slice(start);
    expect(requests.some((entry) =>
      entry.method === "PROPFIND"
      && entry.depth === "0"
      && entry.decodedPath === "/vault/lone.md")).toBe(true);
    expect(requests.some((entry) =>
      entry.method === "PROPFIND"
      && entry.depth === "1"
      && entry.decodedPath === "/vault")).toBe(false);
  });

  it("recreates the staged-MOVE temp collections when they disappear", async () => {
    const client = makeClient(NUTSTORE_PROFILE);
    await client.initialize();
    await client.createFile("first.md", bytesOf("1"));
    await client.deleteEmptyCollection(".easy-sync/tmp", { confirmed: true });
    const start = fixture.fake.requests.length;
    const created = await client.createFile("second.md", bytesOf("2"));
    expect(created.strategy).toBe("staged-move");
    expect(textOf((await client.readFile("second.md")).bytes)).toBe("2");
    const ensured = fixture.fake.requests
      .slice(start)
      .filter((entry) =>
        entry.method === "MKCOL"
        && (
          entry.decodedPath === "/vault/.easy-sync"
          || entry.decodedPath === "/vault/.easy-sync/tmp"
        ));
    expect(ensured.map((entry) => entry.decodedPath)).toEqual([
      "/vault/.easy-sync",
      "/vault/.easy-sync/tmp",
    ]);
  });

  it("refuses to overwrite an existing target and keeps its bytes", async () => {
    const client = makeClient(NUTSTORE_PROFILE);
    await client.initialize();
    await client.createFile("note.md", bytesOf("first"));
    await expect(client.createFile("note.md", bytesOf("second"))).rejects.toBeInstanceOf(
      WebDavTargetExistsError,
    );
    expect(textOf((await client.readFile("note.md")).bytes)).toBe("first");
    expect(await client.list(".easy-sync/tmp")).toHaveLength(0);
  });

  it("updates with If-Match; 无条件删除能力时 DELETE 按 best-effort 下发（版本保护交给调用方留底前复核）", async () => {
    const client = makeClient(NUTSTORE_PROFILE);
    await client.initialize();
    await client.createFile("note.md", bytesOf("v1"));
    const first = await client.stat("note.md");
    await client.updateFile("note.md", bytesOf("v2"), first!.eTag!);
    await expect(
      client.updateFile("note.md", bytesOf("v3"), '"stale-etag"'),
    ).rejects.toBeInstanceOf(WebDavPreconditionFailedError);

    const before = fixture.fake.requests.length;
    await client.deleteFile("note.md", {
      confirmed: true,
      ifMatch: '"stale-etag"',
      allowBestEffort: true,
    });
    const deletes = fixture.fake.requests
      .slice(before)
      .filter((request) => request.method === "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0].ifMatch).toBe('"stale-etag"');
    expect(await client.stat("note.md")).toBeNull();
  });

  it("rejects a root collection that cannot hold files", async () => {
    const client = makeClient([...NUTSTORE_PROFILE, "root-files-forbidden"]);
    await expect(client.initialize()).rejects.toBeInstanceOf(WebDavRootNotWritableError);
  });
});

describe("fail-closed policy", () => {
  it("strict 默认（控制面）：无安全原语时拒绝 create/update", async () => {
    const capabilities = webdavCapabilities();
    const client = makeClient(["strict"], { capabilities });
    await expect(client.createFile("note.md", bytesOf("v1"))).rejects.toBeInstanceOf(
      WebDavUnsafeCreateError,
    );
    await expect(
      client.updateFile("note.md", bytesOf("v2"), '"etag"'),
    ).rejects.toBeInstanceOf(WebDavUnsafeUpdateError);
  });

  it("轻量档（用户数据显式 allowBestEffort）：注入能力全 false 时 create/update 仍完成", async () => {
    const capabilities = webdavCapabilities();
    const client = makeClient(["strict"], { capabilities });
    const created = await client.createFile("note.md", bytesOf("v1"), {
      allowBestEffort: true,
    });
    expect(created.strategy).toBe("best-effort-create");
    expect(fixture.fake.readText("/vault/note.md")).toBe("v1");
    const updated = await client.updateFile("note.md", bytesOf("v2"), created.stat.eTag!, {
      allowBestEffort: true,
    });
    expect(updated.strategy).toBe("best-effort-update");
    expect(fixture.fake.readText("/vault/note.md")).toBe("v2");
  });

  it("turns a 2xx-without-write update into a readback mismatch", async () => {
    const capabilities = {
      ...webdavCapabilities(),
      conditionalCreate: true,
      conditionalUpdate: true,
      conditionalDelete: true,
      serverSideMove: true,
    };
    const client = makeClient(["put-2xx-without-write"], { capabilities });
    await client.createFile("note.md", bytesOf("v1"));
    const stat = await client.stat("note.md");
    await expect(
      client.updateFile("note.md", bytesOf("longer-body"), stat!.eTag!),
    ).rejects.toBeInstanceOf(WebDavReadbackMismatchError);
  });
});

describe("stale temporary cleanup", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;

  it("is a no-op when the control temporary directory does not exist", async () => {
    const client = makeClient(NUTSTORE_PROFILE);
    await client.initialize();

    const result = await client.cleanupStaleTemporaryFiles();

    expect(result).toMatchObject({
      directory: ".easy-sync/tmp",
      directoryPresent: false,
      scanned: 0,
      deleted: [],
      failures: [],
    });
  });

  it("removes only this client's stale temp files under .easy-sync/tmp", async () => {
    const client = makeClient(NUTSTORE_PROFILE);
    await client.initialize();
    const now = Date.now();
    const oldName = `/vault/.easy-sync/tmp/create-${(now - 2 * DAY_MS).toString(36)}-deadbeef`;
    const oldMtime = `/vault/.easy-sync/tmp/create-${now.toString(36)}-cafebabe`;
    const fresh = `/vault/.easy-sync/tmp/create-${now.toString(36)}-feedface`;
    const foreign = "/vault/.easy-sync/tmp/keep-me.txt";
    const outside = `/vault/create-${(now - 2 * DAY_MS).toString(36)}-deadbeef`;
    const collection = `/vault/.easy-sync/tmp/create-${(now - 2 * DAY_MS).toString(36)}-c0ffee`;

    fixture.fake.seedFile(oldName, "old-by-name");
    fixture.fake.seedFile(oldMtime, "old-by-mtime");
    fixture.fake.seedFile(fresh, "fresh");
    fixture.fake.seedFile(foreign, "not-ours");
    fixture.fake.seedFile(outside, "outside-tmp");
    fixture.fake.seedCollection(collection);
    fixture.fake.setLastModified(oldMtime, new Date(now - 2 * DAY_MS));
    fixture.fake.setLastModified(foreign, new Date(now - 2 * DAY_MS));
    fixture.fake.setLastModified(outside, new Date(now - 2 * DAY_MS));

    const before = fixture.fake.requests.length;
    const result = await client.cleanupStaleTemporaryFiles();

    expect(fixture.fake.requests.slice(before).filter((request) =>
      request.method === "PROPFIND"
      && request.decodedPath === "/vault/.easy-sync/tmp"))
      .toHaveLength(1);
    expect(result.directoryPresent).toBe(true);
    expect([...result.deleted].sort()).toEqual([oldMtime, oldName]
      .map((path) => path.replace(/^\/vault\//, ""))
      .sort());
    expect(result.failures).toEqual([]);
    expect(fixture.fake.getResource(oldName)).toBeNull();
    expect(fixture.fake.getResource(oldMtime)).toBeNull();
    expect(fixture.fake.getResource(fresh)).not.toBeNull();
    expect(fixture.fake.getResource(foreign)).not.toBeNull();
    expect(fixture.fake.getResource(outside)).not.toBeNull();
    expect(fixture.fake.getResource(collection)).not.toBeNull();
  });
});

describe("conditional GET (2026-12-03)", () => {
  it("returns not-modified for a matching strong ETag and bytes after a change", async () => {
    const client = makeClient();
    await client.initialize();
    const created = await client.createFile("conditional.md", bytesOf("v1"));
    const eTag = created.stat.eTag;
    expect(eTag).not.toBeNull();

    expect(await client.readFileConditional("conditional.md", eTag!))
      .toEqual({ status: "not-modified" });

    await client.updateFile("conditional.md", bytesOf("v2"), eTag!);
    const changed = await client.readFileConditional("conditional.md", eTag!);
    expect(changed.status).toBe("ok");
    if (changed.status !== "ok") throw new Error("expected a 200 body");
    expect(textOf(changed.bytes)).toBe("v2");
    expect(changed.eTag).not.toBe(eTag);
    expect(await client.readFileConditional("missing.md", eTag!))
      .toEqual({ status: "missing" });
  });

  it("treats a server that ignores If-None-Match as a normal 200", async () => {
    const client = makeClient(["strict", "ignore-conditional-get"]);
    await client.initialize();
    const created = await client.createFile("conditional.md", bytesOf("v1"));
    const result = await client.readFileConditional(
      "conditional.md",
      created.stat.eTag!,
    );
    expect(result.status).toBe("ok");
    if (result.status !== "ok") throw new Error("expected a 200 body");
    expect(textOf(result.bytes)).toBe("v1");
  });
});

describe("listing-backed read (2026-12-03)", () => {
  it("reads the body without a second stat and binds the listed ETag", async () => {
    const client = makeClient();
    await client.initialize();
    await client.createFile("listed.md", bytesOf("v1"));
    const listing = await client.list("");
    const listed = listing.find((entry) => entry.relativePath === "listed.md");
    expect(listed).toBeDefined();
    const requestsBefore = fixture.fake.requests.length;

    const read = await client.readFileFromListing("listed.md", listed!);
    expect(textOf(read.bytes)).toBe("v1");
    expect(read.stat.eTag).toBe(listed!.eTag);
    expect(fixture.fake.requests.length - requestsBefore).toBe(1);
  });

  it("rejects a listing entry that no longer matches the file", async () => {
    const client = makeClient();
    await client.initialize();
    const created = await client.createFile("stale.md", bytesOf("v1"));
    const listing = await client.list("");
    const listed = listing.find((entry) => entry.relativePath === "stale.md");
    expect(listed).toBeDefined();

    await client.updateFile("stale.md", bytesOf("v2!"), created.stat.eTag!);
    await expect(client.readFileFromListing("stale.md", listed!))
      .rejects.toBeInstanceOf(WebDavListingStaleError);
  });
});

describe("round-scoped collection ensure (2026-12-03)", () => {
  it("sends one MKCOL per collection per round and re-observes next round", async () => {
    const client = makeClient();
    await client.initialize();
    const before = fixture.fake.requests.length;
    await client.ensureCollection(".easy-sync");
    await client.ensureCollection(".easy-sync");
    await client.ensureCollection(".easy-sync/tmp");
    expect(
      fixture.fake.requests.slice(before).filter((request) =>
        request.method === "MKCOL"),
    ).toHaveLength(2);

    client.beginRoundStats();
    const nextRound = fixture.fake.requests.length;
    await client.ensureCollection(".easy-sync");
    expect(
      fixture.fake.requests.slice(nextRound).filter((request) =>
        request.method === "MKCOL"),
    ).toHaveLength(1);
  });

  it("skips stale-temp cleanup for a temp directory created this session", async () => {
    const client = makeClient();
    await client.initialize();
    await client.ensureCollection(".easy-sync");
    await client.ensureCollection(".easy-sync/tmp");
    const before = fixture.fake.requests.length;
    const cleanup = await client.cleanupStaleTemporaryFiles();
    expect(cleanup).toMatchObject({
      directoryPresent: true,
      scanned: 0,
      deleted: [],
    });
    expect(fixture.fake.requests.length).toBe(before);
  });
});
