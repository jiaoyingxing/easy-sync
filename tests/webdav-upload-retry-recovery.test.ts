/**
 * 2026-11-28 现场回归：WebDAV 上传的瞬时失败重试与未回执 intents 的有界收敛。
 *
 * 现场链（手机 → Cloudflare quick tunnel → OpenList → Quark）：
 * - 3.3 MB WAV 的第一个 PUT 在隧道处被截断（502），客户端从未重试；
 * - 8 个小笔记命中 OpenList 的 create-new 预检 500（Quark 驱动怪癖），
 *   same-action 恢复的无条件 re-PUT 又撞上 530；
 * - MKCOL 在 0s 内返回 423 `webdav: locked`，被当作永久 Conflict；
 * - 10 条 intent-only upload 记录留在 mutation ledger 中，整轮在共享检查点
 *   处停机，auto sync 永久暂停。
 *
 * 本文件用真实 SyncExecutor／StateManager／WebDavProvider ＋ fake WebDAV ＋
 * 只替换 HTTP 结果的注入 transport 复现该链，不接真实网络：
 * A. 前 N 次 PUT 失败（423/502）后成功 → 同名上传被重试并成功；
 * B. 一直失败且远端不存在 → intent 只读丢弃、本轮不停、下一轮重新计划上传；
 * C. 失败且远端观测也不可用 → intent 延后、本轮仍完成，网络恢复后下一轮收敛；
 * D. 失败但远端留下尺寸不符的残片 → 不确认、丢弃 intent、不授权任何删除；
 * E. 失败但远端已是同尺寸同内容 → 只读回读确认回执。
 */
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/crypto";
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

const SECOND_PATH = "field-note.md";
const SECOND_TEXT = "second upload survives a flaky tunnel\n";
const PARTIAL_TEXT = "part";

type Harness = Awaited<ReturnType<typeof createWebDavColdStartHarness>>;

interface InjectedFailure {
  readonly statuses: readonly number[];
  readonly repeatLast?: boolean;
  /** Called once before each synthetic failure, with the 1-based failure index. */
  readonly onFailure?: (failureIndex: number) => void;
}

/**
 * Transport wrapper that answers selected requests with synthetic HTTP
 * statuses (never reaching the fake server, exactly like a tunnel that drops
 * the request). Every other request goes to the loopback fake.
 */
class FailureInjector {
  readonly requests: string[] = [];
  private readonly failures = new Map<string, InjectedFailure & { failures: number }>();
  private readonly delegate: WebDavTransport;
  private readonly absolutePath: (path: string) => string;

  constructor(delegate: WebDavTransport, rootPath: string) {
    this.delegate = delegate;
    this.absolutePath = (path: string) => `${rootPath === "/" ? "" : rootPath}/${path}`;
  }

  arm(
    method: string,
    path: string,
    statuses: readonly number[],
    options: Pick<InjectedFailure, "repeatLast" | "onFailure"> = {},
  ): void {
    expect(statuses.length).toBeGreaterThan(0);
    this.failures.set(`${method.toUpperCase()} ${this.absolutePath(path)}`, {
      statuses,
      ...options,
      failures: 0,
    });
  }

  disarm(method?: string, path?: string): void {
    if (method === undefined || path === undefined) {
      this.failures.clear();
      return;
    }
    this.failures.delete(`${method.toUpperCase()} ${this.absolutePath(path)}`);
  }

  failureCount(method: string, path: string): number {
    return this.failures.get(
      `${method.toUpperCase()} ${this.absolutePath(path)}`,
    )?.failures ?? 0;
  }

  requestCount(method: string, path: string): number {
    const target = `${method.toUpperCase()} ${this.absolutePath(path)}`;
    return this.requests.filter((entry) => entry === target).length;
  }

  readonly transport: WebDavTransport = async (
    request: WebDavHttpRequest,
  ): Promise<WebDavHttpResponse> => {
    const method = request.method.toUpperCase();
    const decodedPath = decodeURIComponent(new URL(request.url).pathname);
    this.requests.push(`${method} ${decodedPath}`);
    const failure = this.failures.get(`${method} ${decodedPath}`);
    if (failure !== undefined) {
      const statusIndex = failure.repeatLast
        ? Math.min(failure.failures, failure.statuses.length - 1)
        : failure.failures;
      const status = failure.statuses[statusIndex];
      if (status !== undefined) {
        failure.failures += 1;
        failure.onFailure?.(failure.failures);
        return { status, headers: {}, body: new ArrayBuffer(0) };
      }
    }
    return await this.delegate(request);
  };
}

interface Fixture {
  harness: Harness;
  fake: FakeWebDavServer;
  injector: FailureInjector;
}

async function createFixture(): Promise<Fixture> {
  const fake = new FakeWebDavServer({
    rootPath: WEBDAV_COLD_START_ROOT_PATH,
    username: WEBDAV_COLD_START_USERNAME,
    password: WEBDAV_COLD_START_PASSWORD,
  });
  const started = await fake.start();
  const injector = new FailureInjector(
    createLoopbackWebDavTransport({ port: started.port }),
    fake.rootPath,
  );
  const harness = await createWebDavColdStartHarness({
    server: fake,
    port: started.port,
    transport: injector.transport,
    profiles: ["strict"],
  });
  return { harness, fake, injector };
}

async function disposeFixture(fixture: Fixture): Promise<void> {
  await fixture.harness.dispose();
  await fixture.fake.stop();
}

/** First sync: review hold, then the production confirmation shape. */
async function syncBaseline(harness: Harness): Promise<void> {
  expect((await harness.runRound("manual")).message).toBe("result.pausedForReview");
  const confirmed = await harness.confirmRound(harness.state.planReviewAuthorization!);
  expect(confirmed).toMatchObject({ success: true, uploaded: 1, errors: 0 });
}

/** Add one local file the way the scanner sees a user edit between rounds. */
function addLocalFile(harness: Harness, path: string, text: string): void {
  harness.files.set(path, text);
  harness.localEntryState.push({
    path,
    size: new TextEncoder().encode(text).byteLength,
    mtime: 1,
    hash: "",
    binary: false,
  });
}

function absolute(fake: FakeWebDavServer, path: string): string {
  return `${fake.rootPath}/${path}`;
}

/** No DELETE for the user path was ever issued (upload recovery must not erase). */
function userPathDeletes(fake: FakeWebDavServer, path: string): number {
  const target = absolute(fake, path);
  return fake.requests.filter(
    (request) => request.method === "DELETE" && request.decodedPath === target,
  ).length;
}

describe("WebDAV 上传瞬时失败：轮内重试", () => {
  it("423 与 502 之后第三次 PUT 成功：上传重试并落地", async () => {
    const fixture = await createFixture();
    try {
      const { harness, fake, injector } = fixture;
      await syncBaseline(harness);
      addLocalFile(harness, SECOND_PATH, SECOND_TEXT);

      injector.arm("PUT", SECOND_PATH, [423, 502]);
      const result = await harness.runRound("manual");

      expect(result).toMatchObject({ success: true, errors: 0, uploaded: 1 });
      expect(injector.failureCount("PUT", SECOND_PATH)).toBe(2);
      expect(injector.requestCount("PUT", SECOND_PATH)).toBe(3);
      expect(harness.remoteText(absolute(fake, SECOND_PATH))).toBe(SECOND_TEXT);
      // Only the successful attempt wrote bytes.
      expect(fake.mutationCounts(absolute(fake, SECOND_PATH)).put).toBe(1);
      expect(harness.state.mutationLedger).toHaveLength(0);
      expect(userPathDeletes(fake, SECOND_PATH)).toBe(0);
    } finally {
      await disposeFixture(fixture);
    }
  }, 120_000);
});

describe("WebDAV 未回执 upload intent：只读收敛", () => {
  it("远端不存在：intent 丢弃、本轮完成、下一轮重新计划上传", async () => {
    const fixture = await createFixture();
    try {
      const { harness, fake, injector } = fixture;
      await syncBaseline(harness);
      addLocalFile(harness, SECOND_PATH, SECOND_TEXT);

      injector.arm("PUT", SECOND_PATH, [502], { repeatLast: true });
      const failed = await harness.runRound("manual");

      expect(failed.success).toBe(false);
      expect(failed.errors).toBe(1);
      // The intent was adjudicated read-only instead of outliving the round.
      expect(harness.state.mutationLedger).toHaveLength(0);
      expect(harness.remoteText(absolute(fake, SECOND_PATH))).toBeNull();
      // The local source is untouched and no delete was authorized.
      expect(harness.files.get(SECOND_PATH)).toBe(SECOND_TEXT);
      expect(userPathDeletes(fake, SECOND_PATH)).toBe(0);

      injector.disarm();
      const next = await harness.runRound("manual");
      expect(next).toMatchObject({ success: true, uploaded: 1, errors: 0 });
      expect(harness.remoteText(absolute(fake, SECOND_PATH))).toBe(SECOND_TEXT);
      expect(harness.state.mutationLedger).toHaveLength(0);
    } finally {
      await disposeFixture(fixture);
    }
  }, 120_000);

  it("失败且远端观测也不可用：intent 延后但本轮不停，网络恢复后下一轮收敛", async () => {
    const fixture = await createFixture();
    try {
      const { harness, fake, injector } = fixture;
      await syncBaseline(harness);
      addLocalFile(harness, SECOND_PATH, SECOND_TEXT);

      // Field shape: the PUT dies in the tunnel and the follow-up probes get
      // 530 from the same degraded path, so the intent cannot be adjudicated
      // this round.
      injector.arm("PUT", SECOND_PATH, [530], { repeatLast: true });
      injector.arm("PROPFIND", SECOND_PATH, [530], { repeatLast: true });
      const failed = await harness.runRound("manual");

      expect(failed.success).toBe(false);
      expect(failed.errors).toBe(1);
      // Baseline behaviour stopped the round with "Mutation recovery is
      // unresolved; shared state checkpoint stopped" (main.ts then pauses auto
      // sync as a non-retryable recovery block). The deferred intent must keep
      // the ordinary partial-round shape instead.
      expect(failed.message).toBe("result.partial");
      // The round still published what it settled: the only pending record is
      // the unconfirmed upload, reported as retryable instead of a hard stop.
      expect(failed.mutationRecovery).toMatchObject({
        state: "network-unavailable",
        remaining: 1,
      });
      expect(harness.state.mutationLedger).toHaveLength(1);
      expect(harness.state.mutationLedger[0].intent.action).toBe("upload");
      expect(harness.state.mutationLedger[0].receipt).toBeNull();
      expect(harness.files.get(SECOND_PATH)).toBe(SECOND_TEXT);
      expect(userPathDeletes(fake, SECOND_PATH)).toBe(0);

      injector.disarm();
      const next = await harness.runRound("manual");
      expect(next).toMatchObject({ success: true, uploaded: 1, errors: 0 });
      expect(harness.state.mutationLedger).toHaveLength(0);
      expect(harness.remoteText(absolute(fake, SECOND_PATH))).toBe(SECOND_TEXT);
    } finally {
      await disposeFixture(fixture);
    }
  }, 120_000);

  it("远端留下尺寸不符的残片：不确认、intent 丢弃、不删除任何一侧", async () => {
    const fixture = await createFixture();
    try {
      const { harness, fake, injector } = fixture;
      await syncBaseline(harness);
      addLocalFile(harness, SECOND_PATH, SECOND_TEXT);

      injector.arm("PUT", SECOND_PATH, [500], {
        repeatLast: true,
        onFailure: (failureIndex) => {
          if (failureIndex === 1) {
            // The cut PUT left a partial object behind (field: gateway saw
            // 230,375 of 3,427,268 bytes).
            fake.seedFile(absolute(fake, SECOND_PATH), PARTIAL_TEXT);
          }
        },
      });
      const failed = await harness.runRound("manual");

      expect(failed.success).toBe(false);
      expect(failed.errors).toBe(1);
      expect(harness.state.mutationLedger).toHaveLength(0);
      // Not confirmed: the partial bytes stay where they are and nothing was
      // deleted on either side.
      expect(harness.remoteText(absolute(fake, SECOND_PATH))).toBe(PARTIAL_TEXT);
      expect(fake.mutationCounts(absolute(fake, SECOND_PATH)).put).toBe(0);
      expect(harness.files.get(SECOND_PATH)).toBe(SECOND_TEXT);
      expect(userPathDeletes(fake, SECOND_PATH)).toBe(0);
    } finally {
      await disposeFixture(fixture);
    }
  }, 120_000);

  it("远端已是同尺寸同内容：首次 500 即回读确认，不重传", async () => {
    const fixture = await createFixture();
    try {
      const { harness, fake, injector } = fixture;
      await syncBaseline(harness);
      addLocalFile(harness, SECOND_PATH, SECOND_TEXT);

      injector.arm("PUT", SECOND_PATH, [500], {
        repeatLast: true,
        onFailure: (failureIndex) => {
          if (failureIndex === 1) {
            // The write landed even though the client saw a failure.
            fake.seedFile(absolute(fake, SECOND_PATH), SECOND_TEXT);
          }
        },
      });
      const settled = await harness.runRound("manual");

      // The provider's post-500 stat settles the create after one PUT; the
      // executor's read-only observation is not needed.
      expect(injector.requestCount("PUT", SECOND_PATH)).toBe(1);
      // Confirmed from the readback: the failed PUT is settled as applied, so
      // the round counts it and the ledger keeps no intent.
      expect(settled).toMatchObject({ success: true, errors: 0, uploaded: 1 });
      expect(harness.state.mutationLedger).toHaveLength(0);
      expect(harness.remoteText(absolute(fake, SECOND_PATH))).toBe(SECOND_TEXT);
      const expectedHash = await sha256Hex(new TextEncoder().encode(SECOND_TEXT));
      expect(harness.state.getBaseEntry(SECOND_PATH)?.hash).toBe(expectedHash);
      const envelope = harness.state.getCommittedV2Envelope();
      expect(envelope).not.toBeNull();
      expect(envelope!.remoteIndex.itemsById[SECOND_PATH]).toBeDefined();
      expect(userPathDeletes(fake, SECOND_PATH)).toBe(0);

      // The confirmed version needs no re-upload next round.
      injector.disarm();
      const next = await harness.runRound("manual");
      expect(next).toMatchObject({ uploaded: 0, errors: 0 });
    } finally {
      await disposeFixture(fixture);
    }
  }, 120_000);
});
