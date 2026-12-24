/**
 * 建夹执行面的依赖波并发。
 *
 * 2026-11-29 现场（手机 → Tailscale → OpenList/夸克）：单次 MKCOL 约 2–3 秒，
 * 六个独立目录串行 11 秒、六个并发 1.7 秒且 6/6 成功。2026-12-04 起稳定身份
 * provider（OneDrive 形态）也走同一依赖波：一次建夹固定要付「目标探测 +
 * 父级归属 + POST + 按 ID 回读」四次串行往返。本文件证明两类 provider 都只让
 * **互不依赖**的建夹重叠、上限 4，且每一层依赖链仍然父先于子提交；单条失败
 * 不拖住同一波里的其它目录。
 *
 * 全部 fake：进程内 WebDAV + 内存本地 vault + mock V2 状态。
 */
import { describe, expect, it } from "vitest";
import type {
  WebDavHttpRequest,
  WebDavTransport,
} from "../src/providers/webdav/webdav-probe";
import { installWebDavProbeFixture } from "./helpers/webdav-probe-fixture";
import {
  createWebDavSyncExecutorHarness,
  NUTSTORE_PROFILES,
} from "./helpers/webdav-sync-executor-harness";

const fixture = installWebDavProbeFixture({ rootPath: "/vault" });
const endpoint = "https://webdav.test/vault";

/**
 * 六条独立链 + 一条三层链：第一波 6 个目录（>4 才能观察上限），
 * `r1/sub`、`r1/sub/deep` 必须等父级提交后才能建。
 */
const WIDE_TREE_FOLDERS = [
  "r1",
  "r1/sub",
  "r1/sub/deep",
  "r2",
  "r3",
  "r4",
  "r5",
  "r6",
] as const;

const WIDE_TREE_FILES: Readonly<Record<string, string>> = {
  "r1/f.md": "one",
  "r2/f.md": "two",
  "r3/f.md": "three",
  "r4/f.md": "four",
  "r5/f.md": "five",
  "r6/f.md": "six",
  "r1/sub/g.md": "seven",
  "r1/sub/deep/h.md": "eight",
};

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface MkcolProbe {
  readonly transport: WebDavTransport;
  maxInFlight: () => number;
  attempts: (path: string) => number;
  reset: () => void;
}

/**
 * 只观测用户目录的 MKCOL：延迟让并发窗口可测，`intercept` 在派发前回答
 * 423（OpenList 的 `webdav: locked`）而不弄脏 fake 的集合状态。
 */
function probeUserMkcol(options: {
  readonly delayMs?: number;
  readonly intercept?: (path: string) => { readonly status: number } | null;
} = {}): MkcolProbe {
  let inFlight = 0;
  let maxInFlight = 0;
  const attemptsByPath = new Map<string, number>();
  const transport: WebDavTransport = async (request: WebDavHttpRequest) => {
    const path = new URL(request.url).pathname;
    if (request.method !== "MKCOL" || !/^\/vault\/r\d/.test(path)) {
      return await fixture.transport(request);
    }
    attemptsByPath.set(path, (attemptsByPath.get(path) ?? 0) + 1);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      if (options.delayMs !== undefined && options.delayMs > 0) {
        await delay(options.delayMs);
      }
      const intercepted = options.intercept?.(path);
      if (intercepted) {
        return {
          status: intercepted.status,
          headers: {},
          body: new ArrayBuffer(0),
        };
      }
      return await fixture.transport(request);
    } finally {
      inFlight -= 1;
    }
  };
  return {
    transport,
    maxInFlight: () => maxInFlight,
    attempts: (path) => attemptsByPath.get(path) ?? 0,
    reset() {
      maxInFlight = 0;
      attemptsByPath.clear();
    },
  };
}

/** 该路径首次 MKCOL 在 fake 请求序列里的位置（-1＝没有发过）。 */
function mkcolOrder(path: string): number {
  return fixture.fake.requests.findIndex(
    (request) => request.method === "MKCOL" && request.decodedPath === path,
  );
}

describe("建夹依赖波并发（路径身份与稳定身份）", { timeout: 30_000 }, () => {
  it("独立目录并发（上限 4），依赖链父先于子，结果与串行一致", async () => {
    const probe = probeUserMkcol({ delayMs: 40 });
    const harness = await createWebDavSyncExecutorHarness({
      fake: fixture.fake,
      transport: probe.transport,
      endpoint,
      profiles: NUTSTORE_PROFILES,
      localFiles: WIDE_TREE_FILES,
      localFolders: WIDE_TREE_FOLDERS,
      baseEntries: [],
    });
    probe.reset();

    const result = await harness.runRound("manual");
    await harness.settle();

    expect(result.errors).toBe(0);
    expect(result.foldersCreated).toBe(WIDE_TREE_FOLDERS.length);
    expect(result.uploaded).toBe(Object.keys(WIDE_TREE_FILES).length);
    for (const folder of WIDE_TREE_FOLDERS) {
      expect(fixture.fake.getResource(`/vault/${folder}`)?.kind).toBe(
        "collection",
      );
    }
    for (const [path, text] of Object.entries(WIDE_TREE_FILES)) {
      expect(fixture.fake.readText(`/vault/${path}`)).toBe(text);
    }
    expect(harness.setRemoteStateCalls.length).toBeGreaterThan(0);

    // 第一波 6 个独立建夹，上限 4：确实并发，也确实被截住。
    expect(probe.maxInFlight()).toBeGreaterThan(1);
    expect(probe.maxInFlight()).toBeLessThanOrEqual(4);

    // 依赖链严格父先于子（后续波的 MKCOL 一定在父级之后）。
    expect(mkcolOrder("/vault/r1")).toBeGreaterThanOrEqual(0);
    expect(mkcolOrder("/vault/r1/sub")).toBeGreaterThan(
      mkcolOrder("/vault/r1"),
    );
    expect(mkcolOrder("/vault/r1/sub/deep")).toBeGreaterThan(
      mkcolOrder("/vault/r1/sub"),
    );
  });

  it("单条 423 退避重试后成功，其余目录不受影响", async () => {
    const failedPaths = new Set<string>();
    const probe = probeUserMkcol({
      intercept: (path) => {
        if (path !== "/vault/r1" || failedPaths.has(path)) return null;
        failedPaths.add(path);
        return { status: 423 };
      },
    });
    const harness = await createWebDavSyncExecutorHarness({
      fake: fixture.fake,
      transport: probe.transport,
      endpoint,
      profiles: NUTSTORE_PROFILES,
      localFiles: { "r1/f.md": "one", "r2/f.md": "two" },
      localFolders: ["r1", "r2"],
      baseEntries: [],
    });
    probe.reset();

    const result = await harness.runRound("manual");
    await harness.settle();

    expect(result.errors).toBe(0);
    expect(result.foldersCreated).toBe(2);
    expect(result.uploaded).toBe(2);
    expect(fixture.fake.getResource("/vault/r1")?.kind).toBe("collection");
    expect(fixture.fake.getResource("/vault/r2")?.kind).toBe("collection");
    // 首次 423 + 一次退避重试 = 2 次派发。
    expect(probe.attempts("/vault/r1")).toBe(2);
  });

  it("423 持续时该项失败、整轮继续，不拖住其它目录与上传", async () => {
    const probe = probeUserMkcol({
      intercept: (path) => (path === "/vault/r2" ? { status: 423 } : null),
    });
    const harness = await createWebDavSyncExecutorHarness({
      fake: fixture.fake,
      transport: probe.transport,
      endpoint,
      profiles: ["strict"],
      localFiles: { "r1/f.md": "one", "r2/f.md": "two" },
      localFolders: ["r1", "r2"],
      baseEntries: [],
    });
    probe.reset();

    const result = await harness.runRound("manual");
    await harness.settle();

    // 轮次正常收口：一项失败，不是死锁、不是整轮抛错。
    expect(result.errors).toBeGreaterThanOrEqual(1);
    expect(result.foldersCreated).toBe(1);
    expect(result.uploaded).toBe(1);
    expect(fixture.fake.getResource("/vault/r1")?.kind).toBe("collection");
    expect(fixture.fake.getResource("/vault/r2")).toBeNull();
    expect(fixture.fake.readText("/vault/r1/f.md")).toBe("one");
    // 重试预算：首次 + 两次退避后才放弃（不无限重试）。
    expect(probe.attempts("/vault/r2")).toBeGreaterThanOrEqual(3);
  });

  it("稳定身份 provider（OneDrive 形态）同样按依赖波并发建夹", async () => {
    const probe = probeUserMkcol({ delayMs: 40 });
    const harness = await createWebDavSyncExecutorHarness({
      fake: fixture.fake,
      transport: probe.transport,
      endpoint,
      profiles: NUTSTORE_PROFILES,
      localFiles: {
        "r1/f.md": "one",
        "r2/f.md": "two",
        "r3/f.md": "three",
        "r4/f.md": "four",
      },
      localFolders: ["r1", "r2", "r3", "r4"],
      baseEntries: [],
    });
    // 只改执行器读到的那一位能力：stableIdentity=true 时建夹走
    // `createFolderByParentId` + 按 ID 回读的 OneDrive 同形路径。
    Object.defineProperty(harness.provider, "capabilities", {
      value: { ...harness.provider.capabilities, stableIdentity: true },
    });
    probe.reset();

    const result = await harness.runRound("manual");
    await harness.settle();

    expect(result.errors).toBe(0);
    expect(result.foldersCreated).toBe(4);
    expect(result.uploaded).toBe(4);
    expect(probe.maxInFlight()).toBeGreaterThan(1);
    expect(probe.maxInFlight()).toBeLessThanOrEqual(4);
    for (const path of ["/vault/r1", "/vault/r2", "/vault/r3", "/vault/r4"]) {
      expect(fixture.fake.getResource(path)?.kind).toBe("collection");
    }
  });

  it("稳定身份 provider 的依赖链仍父先于子，嵌套目录一轮建完", async () => {
    const probe = probeUserMkcol({ delayMs: 40 });
    const harness = await createWebDavSyncExecutorHarness({
      fake: fixture.fake,
      transport: probe.transport,
      endpoint,
      profiles: NUTSTORE_PROFILES,
      localFiles: WIDE_TREE_FILES,
      localFolders: WIDE_TREE_FOLDERS,
      baseEntries: [],
    });
    Object.defineProperty(harness.provider, "capabilities", {
      value: { ...harness.provider.capabilities, stableIdentity: true },
    });
    probe.reset();

    const result = await harness.runRound("manual");
    await harness.settle();

    expect(result.errors).toBe(0);
    expect(result.foldersCreated).toBe(WIDE_TREE_FOLDERS.length);
    expect(result.uploaded).toBe(Object.keys(WIDE_TREE_FILES).length);
    expect(probe.maxInFlight()).toBeGreaterThan(1);
    expect(probe.maxInFlight()).toBeLessThanOrEqual(4);
    // 子夹的创建请求必须晚于父夹：依赖波在父级回执提交后才放行下一波。
    expect(mkcolOrder("/vault/r1/sub")).toBeGreaterThan(
      mkcolOrder("/vault/r1"),
    );
    expect(mkcolOrder("/vault/r1/sub/deep")).toBeGreaterThan(
      mkcolOrder("/vault/r1/sub"),
    );
    for (const folder of WIDE_TREE_FOLDERS) {
      expect(fixture.fake.getResource(`/vault/${folder}`)?.kind).toBe(
        "collection",
      );
    }
  });

  it("稳定身份 provider 单目录持续失败时不拖住其它独立目录", async () => {
    const probe = probeUserMkcol({
      intercept: (path) => (path === "/vault/r2" ? { status: 423 } : null),
    });
    const harness = await createWebDavSyncExecutorHarness({
      fake: fixture.fake,
      transport: probe.transport,
      endpoint,
      profiles: ["strict"],
      localFiles: { "r1/f.md": "one", "r2/f.md": "two" },
      localFolders: ["r1", "r2"],
      baseEntries: [],
    });
    Object.defineProperty(harness.provider, "capabilities", {
      value: { ...harness.provider.capabilities, stableIdentity: true },
    });
    probe.reset();

    const result = await harness.runRound("manual");
    await harness.settle();

    expect(result.errors).toBeGreaterThanOrEqual(1);
    expect(result.foldersCreated).toBe(1);
    expect(result.uploaded).toBe(1);
    expect(fixture.fake.getResource("/vault/r1")?.kind).toBe("collection");
    expect(fixture.fake.getResource("/vault/r2")).toBeNull();
    expect(fixture.fake.readText("/vault/r1/f.md")).toBe("one");
  });
});
