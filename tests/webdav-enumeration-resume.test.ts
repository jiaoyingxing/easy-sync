/**
 * W3 引擎级：枚举断点在真实 SyncExecutor／StateManager 上的续扫（2026-11-29）。
 *
 * 现场病根：WebDAV 旧实现忽略 `onPage`，45 个文件夹的 BFS 一页失败就从零
 * 开始。W3（2026-11-29）加了跨轮续扫；C5（2026-12-08）证明无游标提供方的
 * 续扫并集会漏掉失败前已列文件夹里的并发变化，却被当成完整快照落库，于是
 * 只保留「有服务端游标才续扫」。本文件钉住：
 * 1. 失败轮不落检查点、不写页日志；
 * 2. 下一轮必须重新请求根目录；
 * 3. 有游标提供方（OneDrive）的续扫语义由 state 层用例继续覆盖。
 */
import { describe, expect, it } from "vitest";
import type {
  WebDavHttpRequest,
  WebDavHttpResponse,
  WebDavTransport,
} from "../src/providers/webdav/webdav-probe";
import {
  createLoopbackWebDavTransport,
  FakeWebDavServer,
} from "./helpers/fake-webdav";
import {
  createWebDavColdStartHarness,
  WEBDAV_COLD_START_PASSWORD,
  WEBDAV_COLD_START_ROOT_PATH,
  WEBDAV_COLD_START_USERNAME,
} from "./helpers/webdav-cold-start-harness";
import { SyncActionType } from "../src/sync/types";

interface Fault {
  readonly match: (request: WebDavHttpRequest) => boolean;
  readonly statuses: readonly number[];
  readonly repeatLast?: boolean;
}

class FaultInjector {
  private faults: Array<Fault & { index: number }> = [];
  readonly requests: WebDavHttpRequest[] = [];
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
    this.requests.push(request);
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

describe("WebDAV 枚举：无服务端游标不跨轮续扫", () => {
  it("失败轮不落检查点；下一轮仍从根目录重读", async () => {
    const fake = new FakeWebDavServer({
      rootPath: WEBDAV_COLD_START_ROOT_PATH,
      username: WEBDAV_COLD_START_USERNAME,
      password: WEBDAV_COLD_START_PASSWORD,
    });
    const started = await fake.start();
    const injector = new FaultInjector(
      createLoopbackWebDavTransport({ port: started.port }),
    );
    const harness = await createWebDavColdStartHarness({
      server: fake,
      port: started.port,
      transport: injector.transport,
      profiles: ["strict"],
    });
    try {
      // Seed after session creation: the probe/bootstrap already saw an empty
      // root, while the first round enumerates this nested tree.
      fake.seedFile(`${WEBDAV_COLD_START_ROOT_PATH}/sub/deep.md`, "deep");

      injector.arm({
        match: (request) =>
          request.method === "PROPFIND"
          && pathOf(request) === `${WEBDAV_COLD_START_ROOT_PATH}/sub`
          && headerValue(request, "depth") === "1",
        statuses: [502],
        repeatLast: true,
      });
      const failed = await harness.runRound("manual");
      expect(failed.success).toBe(false);
      // WebDAV has no server cursor, so the root page must not be persisted as
      // a cross-round resume point: folders listed before the failure are
      // never re-read, which would silently drop concurrent changes.
      expect(await harness.state.getRemoteEnumCheckpoint()).toBeNull();
      expect([...harness.files.keys()].some((path) =>
        path.endsWith("runtime/cache/remote-enum-checkpoint.json")))
        .toBe(false);

      injector.clear();
      // A permanent root failure now proves the next round really re-reads the
      // root instead of resuming below it.
      injector.arm({
        match: (request) =>
          request.method === "PROPFIND"
          && pathOf(request) === WEBDAV_COLD_START_ROOT_PATH
          && headerValue(request, "depth") === "1",
        statuses: [502],
        repeatLast: true,
      });
      const reread = await harness.runRound("manual");
      expect(reread.success).toBe(false);

      injector.clear();
      const planned = await harness.runRound("manual");
      expect(planned.message).toBe("result.pausedForReview");
      const confirmed = await harness.confirmRound(
        harness.state.planReviewAuthorization!,
      );
      expect(confirmed).toMatchObject({ success: true, errors: 0 });
      expect(await harness.state.getRemoteEnumCheckpoint()).toBeNull();
    } finally {
      await harness.closeState();
      await harness.dispose();
      await fake.stop();
    }
  }, 120_000);

  it("多页枚举失败也不写检查点或页日志", async () => {
    const fake = new FakeWebDavServer({
      rootPath: WEBDAV_COLD_START_ROOT_PATH,
      username: WEBDAV_COLD_START_USERNAME,
      password: WEBDAV_COLD_START_PASSWORD,
    });
    const started = await fake.start();
    const injector = new FaultInjector(
      createLoopbackWebDavTransport({ port: started.port }),
    );
    const harness = await createWebDavColdStartHarness({
      server: fake,
      port: started.port,
      transport: injector.transport,
      profiles: ["strict"],
    });
    try {
      // Seven top-level folders make the BFS emit two successful pages before
      // the seventh folder fails. A cursorless provider must not keep either
      // page: the union would be resumed as if it were a complete snapshot.
      for (let index = 1; index <= 7; index += 1) {
        fake.seedFile(
          `${WEBDAV_COLD_START_ROOT_PATH}/f${index}/a.md`,
          `a${index}`,
        );
      }
      injector.arm({
        match: (request) =>
          request.method === "PROPFIND"
          && pathOf(request) === `${WEBDAV_COLD_START_ROOT_PATH}/f7`
          && headerValue(request, "depth") === "1",
        statuses: [502],
        repeatLast: true,
      });
      const failed = await harness.runRound("manual");
      expect(failed.success).toBe(false);

      expect(await harness.state.getRemoteEnumCheckpoint()).toBeNull();
      expect([...harness.files.keys()].some((path) =>
        path.endsWith("runtime/cache/remote-enum-checkpoint.json")))
        .toBe(false);
    } finally {
      await harness.closeState();
      await harness.dispose();
      await fake.stop();
    }
  }, 120_000);

  it("upgrades a legacy JSON checkpoint and keeps appending pages", async () => {
    const fake = new FakeWebDavServer({
      rootPath: WEBDAV_COLD_START_ROOT_PATH,
      username: WEBDAV_COLD_START_USERNAME,
      password: WEBDAV_COLD_START_PASSWORD,
    });
    const started = await fake.start();
    const harness = await createWebDavColdStartHarness({
      server: fake,
      port: started.port,
      transport: createLoopbackWebDavTransport({ port: started.port }),
      profiles: ["strict"],
    });
    try {
      const first = { id: "legacy-1", name: "legacy-1" } as never;
      const second = { id: "legacy-2", name: "legacy-2" } as never;
      const legacy = {
        scopeFingerprint: "legacy-scope",
        nextUrl: "legacy-next",
        items: [first],
        startedAt: 1,
        updatedAt: 2,
      };
      await harness.state.saveRemoteEnumCheckpoint(legacy);
      expect((await harness.state.getRemoteEnumCheckpoint())?.items).toHaveLength(1);

      await harness.state.appendRemoteEnumPage(
        { ...legacy, nextUrl: "journal-next", updatedAt: 3 },
        { values: [first], nextUrl: "journal-next", updatedAt: 3 },
      );
      const journalPath = [...harness.files.keys()].find((path) =>
        path.endsWith("runtime/cache/remote-enum-checkpoint.json"));
      expect(journalPath).toBeTruthy();
      let lines = (harness.files.get(journalPath!) ?? "").trimEnd().split(/\r?\n/);
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0]!) as { kind?: string }).toMatchObject({
        kind: "easy-sync-remote-enum-journal",
      });
      expect((await harness.state.getRemoteEnumCheckpoint())?.items).toHaveLength(1);

      await harness.state.appendRemoteEnumPage(
        {
          ...legacy,
          items: [first, second],
          nextUrl: "journal-next-2",
          updatedAt: 4,
        },
        { values: [second], nextUrl: "journal-next-2", updatedAt: 4 },
      );
      lines = (harness.files.get(journalPath!) ?? "").trimEnd().split(/\r?\n/);
      expect(lines).toHaveLength(3);
      const checkpoint = await harness.state.getRemoteEnumCheckpoint();
      expect(checkpoint?.items).toHaveLength(2);
      expect(checkpoint?.nextUrl).toBe("journal-next-2");

      // A crash can leave a torn final append. The last complete page remains
      // resumable; the torn tail is ignored.
      harness.files.set(
        journalPath!,
        `${harness.files.get(journalPath!)}${"{\"nextUrl\":\"torn"}`,
      );
      const afterTornTail = await harness.state.getRemoteEnumCheckpoint();
      expect(afterTornTail?.items).toHaveLength(2);
      expect(afterTornTail?.nextUrl).toBe("journal-next-2");
    } finally {
      await harness.closeState();
      await harness.dispose();
      await fake.stop();
    }
  }, 120_000);
});

describe("C5：无游标提供方不跨轮续扫", () => {
  async function initialDownload(): Promise<{
    fake: FakeWebDavServer;
    injector: FaultInjector;
    harness: Awaited<ReturnType<typeof createWebDavColdStartHarness>>;
  }> {
    const fake = new FakeWebDavServer({
      rootPath: WEBDAV_COLD_START_ROOT_PATH,
      username: WEBDAV_COLD_START_USERNAME,
      password: WEBDAV_COLD_START_PASSWORD,
    });
    fake.seedFile(`${WEBDAV_COLD_START_ROOT_PATH}/note.md`, "remote-v1\n");
    const started = await fake.start();
    const injector = new FaultInjector(
      createLoopbackWebDavTransport({ port: started.port }),
    );
    const harness = await createWebDavColdStartHarness({
      server: fake,
      port: started.port,
      transport: injector.transport,
      profiles: ["strict"],
      localFiles: {},
    });
    // The fixture adapter reports mtime 1 for every file, so the runtime-cache
    // TTL sweep would treat a just-written checkpoint as 24h old and delete
    // it. Real adapters report the write time; mirror that here.
    const adapter = harness.state.plugin.app.vault.adapter as unknown as {
      stat: (path: string) => Promise<{ type: string; mtime: number } | null>;
    };
    const realStat = adapter.stat;
    adapter.stat = async (path: string) => {
      const stat = await realStat(path);
      return stat && stat.type === "file"
        ? { ...stat, mtime: Date.now() }
        : stat;
    };
    expect((await harness.runRound("manual")).message)
      .toBe("result.pausedForReview");
    const first = await harness.confirmRound(
      harness.state.planReviewAuthorization!,
    );
    expect(first).toMatchObject({ success: true, downloaded: 1 });
    expect(harness.files.get("note.md")).toBe("remote-v1\n");
    return { fake, injector, harness };
  }

  function armSlowFailure(injector: FaultInjector): void {
    injector.arm({
      match: (request) =>
        request.method === "PROPFIND"
        && pathOf(request) === `${WEBDAV_COLD_START_ROOT_PATH}/slow`
        && headerValue(request, "depth") === "1",
      statuses: [502],
      repeatLast: true,
    });
  }

  it("续扫并集漏掉并发新建文件时，不得把锚定的本机文件当成远端已删", async () => {
    const { fake, injector, harness } = await initialDownload();
    try {
      // Another device deletes the remote copy; this device is untouched.
      await harness.deleteRemote(`${WEBDAV_COLD_START_ROOT_PATH}/note.md`);
      // Drop the fast-path manifest so the next round must enumerate.
      await harness.deleteRemote(
        `${WEBDAV_COLD_START_ROOT_PATH}/.easy-sync/remote-manifest-v1.json`,
      );
      fake.seedFile(`${WEBDAV_COLD_START_ROOT_PATH}/slow/deep.md`, "deep");

      // The root page succeeds, then the nested folder fails: a checkpoint of
      // the root listing (where note.md is already absent) would be persisted.
      armSlowFailure(injector);
      const failed = await harness.runRound("manual");
      expect(failed.success).toBe(false);
      // The other device re-creates note.md at the same path after the root
      // page was captured. A resumed union cannot see it; a complete scan can.
      fake.seedFile(`${WEBDAV_COLD_START_ROOT_PATH}/note.md`, "remote-v2\n");
      // The failed round may have re-published the fast-path manifest; drop it
      // again so this round must reach the enumeration (and its checkpoint).
      await harness.deleteRemote(
        `${WEBDAV_COLD_START_ROOT_PATH}/.easy-sync/remote-manifest-v1.json`,
      );
      injector.clear();
      const resumed = await harness.runRound("manual");

      // Unproven absence must not become "remote deleted": the anchored local
      // file may not be proposed for deletion, and the newer remote version is
      // downloaded instead.
      expect(harness.state.pendingConflicts.filter((item) =>
        item.path === "note.md"
        && item.type === SyncActionType.ConfirmLocalDelete)).toEqual([]);
      expect(resumed).toMatchObject({
        success: true,
        errors: 0,
        conflicts: 0,
        remoteDeletePending: 0,
      });
      expect(harness.files.get("note.md")).toBe("remote-v2\n");
      expect(await harness.state.getRemoteEnumCheckpoint()).toBeNull();
    } finally {
      await harness.closeState();
      await harness.dispose();
      await fake.stop();
    }
  }, 120_000);

  it("完整扫描仍然把真正消失的远端文件报为待确认删除", async () => {
    const { fake, injector, harness } = await initialDownload();
    try {
      await harness.deleteRemote(`${WEBDAV_COLD_START_ROOT_PATH}/note.md`);
      await harness.deleteRemote(
        `${WEBDAV_COLD_START_ROOT_PATH}/.easy-sync/remote-manifest-v1.json`,
      );
      injector.clear();

      const round = await harness.runRound("manual");

      expect(round).toMatchObject({
        success: true,
        errors: 0,
        conflicts: 1,
        remoteDeletePending: 1,
        downloaded: 0,
      });
      expect(harness.files.has("note.md")).toBe(true);
    } finally {
      await harness.closeState();
      await harness.dispose();
      await fake.stop();
    }
  }, 120_000);
});
