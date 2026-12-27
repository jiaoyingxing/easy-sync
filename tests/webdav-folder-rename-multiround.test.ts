import { describe, expect, it, vi } from "vitest";
import {
  createWebDavColdStartHarness,
  WEBDAV_COLD_START_USER_PATH,
} from "./helpers/webdav-cold-start-harness";
import { NUTSTORE_PROFILES } from "./helpers/webdav-sync-executor-harness";
import type { SyncResult } from "../src/sync/sync-executor";

/**
 * A 第四阶段（2026-12-25 用户拍板）：本机文件夹改名自动分批、可续做、
 * 不设文件数硬门槛。
 *
 * 路径身份 provider 不能整夹 MOVE，因此改名被拆成目标建夹 + 逐文件 MOVE：
 * - 首次接受时冻结全量成员快照（含空文件夹 []），不再按 32 文件/16 MiB 拒绝；
 * - 每轮全局最多搬 32 个合格快照成员，其余精确 held（不进入普通上传/删除），
 *   留在后续轮；
 * - 进度不存 cursor：锚点还在源且事实匹配即未搬，已在目标即已搬；
 * - 限流/失败/重启保留 pending；恢复后的下一轮重新选批并续完。
 */

type Harness = Awaited<ReturnType<typeof createWebDavColdStartHarness>>;

const PROFILES = [...NUTSTORE_PROFILES, "no-collection-etag"] as const;
const BATCH_FILES = 32;
const LARGE_FIRST_BATCH_FILES = 22;

function folderFiles(
  folder: string,
  count: number,
  content = (index: number) => `content-${index}`,
): Record<string, string> {
  const files: Record<string, string> = {};
  for (let index = 0; index < count; index++) {
    files[`${folder}/f${String(index).padStart(3, "0")}.md`] = content(index);
  }
  return files;
}

async function firstSync(
  harness: Harness,
  expectedUploads: number,
): Promise<void> {
  expect((await harness.runRound("manual")).message)
    .toBe("result.pausedForReview");
  expect(await harness.confirmRound(
    harness.state.planReviewAuthorization!,
  )).toMatchObject({
    success: true,
    errors: 0,
    uploaded: expectedUploads,
  });
}

function expectZeroPlan(result: SyncResult): void {
  expect(result).toMatchObject({
    uploaded: 0,
    downloaded: 0,
    deleted: 0,
    filesMoved: 0,
    foldersMoved: 0,
    foldersCreated: 0,
    foldersDeleted: 0,
    conflicts: 0,
    deferred: 0,
    errors: 0,
  });
}

function folderAnchorPaths(harness: Harness): string[] {
  const envelope = harness.state.getCommittedV2Envelope();
  expect(envelope?.folderAnchors).toBeTruthy();
  return Object.values(envelope!.folderAnchors!.byAnchorId)
    .map((anchor) => anchor.lastPath)
    .sort();
}

function retainedPaths(harness: Harness): string[] {
  return harness.state.retainedEmptyCollections
    .map((entry) => entry.path)
    .sort();
}

function logRound(
  label: string,
  beforeRequests: number,
  harness: Harness,
  result: SyncResult,
): void {
  console.log(label, JSON.stringify({
    filesMoved: result.filesMoved ?? 0,
    uploaded: result.uploaded,
    downloaded: result.downloaded,
    deleted: result.deleted,
    foldersCreated: result.foldersCreated ?? 0,
    deferred: result.deferred,
    conflicts: result.conflicts,
    requests: harness.fake.requests.length - beforeRequests,
  }));
}

function pendingSnapshotSize(harness: Harness): number | undefined {
  return harness.state.pendingPathIdentityFolderMoves[0]?.members?.length;
}

function pendingEntry(harness: Harness, sourcePath = "docs") {
  return harness.state.pendingPathIdentityFolderMoves.find(
    (entry) => entry.sourcePath === sourcePath,
  );
}

async function expirePendingWait(
  harness: Harness,
  sourcePath = "docs",
  targetPath = "renamed",
): Promise<void> {
  const entry = pendingEntry(harness, sourcePath);
  expect(entry).toBeDefined();
  expect(await harness.state.recordPendingPathIdentityFolderMove({
    sourcePath,
    targetPath,
    notBefore: Date.now() - 1,
  })).toBe(true);
  expect(pendingEntry(harness, sourcePath)?.members).toEqual(entry!.members);
  expect(pendingEntry(harness, sourcePath)?.notBefore).toBeLessThan(Date.now());
}

describe("A 第四阶段：文件夹改名自动分批与续做", () => {
  it("72 文件通用分批：32 + 32 + 8；重启保留 pending 与已搬进度", async () => {
    let harness = await createWebDavColdStartHarness({
      profiles: [...PROFILES],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n",
        ...folderFiles("docs", 72),
      },
      localFolders: ["docs"],
    });
    try {
      await firstSync(harness, 73);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("docs", "renamed");

      const first = await harness.runRound("manual");
      expect(first).toMatchObject({
        success: true,
        errors: 0,
        uploaded: 0,
        deleted: 0,
        filesMoved: BATCH_FILES,
        deferred: 0,
      });
      expect(pendingSnapshotSize(harness)).toBe(72);
      expect(pendingEntry(harness)?.notBefore).toBeUndefined();
      expect(harness.remoteText(`${root}/renamed/f031.md`)).toBe("content-31");
      expect(harness.remoteText(`${root}/docs/f031.md`)).toBeNull();
      expect(harness.remoteText(`${root}/docs/f032.md`)).toBe("content-32");
      expect(harness.remoteText(`${root}/renamed/f032.md`)).toBeNull();
      expect(harness.remoteText(`${root}/docs/f071.md`)).toBe("content-71");

      // 进程重启：pending 与 72 成员快照还在；无固定等待，下一轮立即续 32。
      harness = await harness.restart();
      expect(pendingEntry(harness)?.members).toHaveLength(72);
      const second = await harness.runRound("manual");
      expect(second).toMatchObject({
        success: true,
        errors: 0,
        uploaded: 0,
        deleted: 0,
        filesMoved: BATCH_FILES,
        deferred: 0,
      });
      expect(pendingSnapshotSize(harness)).toBe(72);
      expect(harness.remoteText(`${root}/renamed/f063.md`)).toBe("content-63");
      expect(harness.remoteText(`${root}/docs/f063.md`)).toBeNull();
      expect(harness.remoteText(`${root}/docs/f064.md`)).toBe("content-64");
      expect(harness.remoteText(`${root}/renamed/f064.md`)).toBeNull();

      const third = await harness.runRound("manual");
      expect(third).toMatchObject({
        success: true,
        errors: 0,
        uploaded: 0,
        deleted: 0,
        filesMoved: 8,
        foldersCreated: 0,
        deferred: 0,
      });
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
      expect(harness.remoteText(`${root}/renamed/f071.md`)).toBe("content-71");
      expect(harness.remoteText(`${root}/docs/f071.md`)).toBeNull();
      expect(folderAnchorPaths(harness)).toEqual(["renamed"]);
      expect(retainedPaths(harness)).toEqual(["docs"]);
      expectZeroPlan(await harness.runRound("manual"));
    } finally {
      await harness.dispose();
    }
  }, 240_000);
  it("40 文件半途 409：首轮 32 中 1 失败 → 31 moved，重启后立即续剩余 9 个并收口", async () => {
    let harness = await createWebDavColdStartHarness({
      profiles: [...PROFILES],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n",
        ...folderFiles("docs", 40),
      },
      localFolders: ["docs"],
    });
    try {
      await firstSync(harness, 41);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("docs", "renamed");
      harness.fake.failMoveFor(`${root}/docs/f000.md`, 409);

      const partial = await harness.runRound("manual");
      expect(partial).toMatchObject({
        success: true,
        errors: 0,
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
        filesMoved: 31,
        foldersCreated: 1,
        deferred: 1,
        conflicts: 0,
      });
      expect(pendingSnapshotSize(harness)).toBe(40);
      expect(pendingEntry(harness)?.notBefore).toBeUndefined();
      expect(harness.remoteText(`${root}/docs/f000.md`)).toBe("content-0");
      expect(harness.remoteText(`${root}/renamed/f000.md`)).toBeNull();
      expect(harness.remoteText(`${root}/docs/f032.md`)).toBe("content-32");
      expect(harness.remoteText(`${root}/renamed/f032.md`)).toBeNull();
      expect(harness.remoteText(`${root}/renamed/f031.md`)).toBe("content-31");
      expect(harness.remoteText(`${root}/docs/f031.md`)).toBeNull();
      expect(folderAnchorPaths(harness)).toEqual(["docs", "renamed"]);

      harness = await harness.restart();
      harness.fake.clearMoveFailures();
      const resumed = await harness.runRound("manual");
      expect(resumed).toMatchObject({
        success: true,
        errors: 0,
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
        filesMoved: 9,
        foldersCreated: 0,
        deferred: 0,
        conflicts: 0,
      });
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
      expect(harness.remoteText(`${root}/renamed/f000.md`)).toBe("content-0");
      expect(harness.remoteText(`${root}/renamed/f039.md`)).toBe("content-39");
      expect(harness.remoteText(`${root}/docs/f000.md`)).toBeNull();
      expect(harness.remoteText(`${root}/docs/f039.md`)).toBeNull();
      expect(folderAnchorPaths(harness)).toEqual(["renamed"]);
      expect(retainedPaths(harness)).toEqual(["docs"]);
      expectZeroPlan(await harness.runRound("manual"));
    } finally {
      await harness.dispose();
    }
  }, 180_000);
  it("限流 503 轮：pending 与 33 成员快照都保留，恢复后的下一轮手动续完", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...PROFILES],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n",
        ...folderFiles("docs", 33),
      },
      localFolders: ["docs"],
    });
    try {
      await firstSync(harness, 34);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("docs", "renamed");
      expect(await harness.runRound("manual")).toMatchObject({
        success: true,
        errors: 0,
        filesMoved: 32,
        deferred: 0,
      });
      expect(pendingSnapshotSize(harness)).toBe(33);
      expect(pendingEntry(harness)?.notBefore).toBeUndefined();
      expect(harness.remoteText(`${root}/docs/f032.md`)).toBe("content-32");

      // 模拟服务器限流：本轮规划读失败，不产生任何移动；pending 必须留着，
      // 不能被当成“零动作轮”自动收尾。
      harness.fake.setProfiles([...PROFILES, "blocked-temporarily"]);
      const beforeBlocked = harness.fake.requests.length;
      const blocked = await harness.runRound("manual");
      console.log("WEBDAV_MULTIROUND_33_503", JSON.stringify({
        success: blocked.success,
        errors: blocked.errors,
        deferred: blocked.deferred,
        filesMoved: blocked.filesMoved ?? 0,
        message: blocked.message,
        requests: harness.fake.requests.length - beforeBlocked,
      }));
      expect(blocked.filesMoved ?? 0).toBe(0);
      expect(harness.state.pendingPathIdentityFolderMoves).toHaveLength(1);
      expect(pendingSnapshotSize(harness)).toBe(33);
      expect(harness.remoteText(`${root}/docs/f032.md`)).toBe("content-32");
      expect(harness.remoteText(`${root}/renamed/f032.md`)).toBeNull();

      harness.fake.setProfiles([...PROFILES]);
      const resumed = await harness.runRound("manual");
      expect(resumed).toMatchObject({
        success: true,
        errors: 0,
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
        filesMoved: 1,
        foldersCreated: 0,
        deferred: 0,
        conflicts: 0,
      });
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
      expect(harness.remoteText(`${root}/renamed/f032.md`)).toBe("content-32");
      expect(harness.remoteText(`${root}/docs/f032.md`)).toBeNull();
      expect(folderAnchorPaths(harness)).toEqual(["renamed"]);
      expect(retainedPaths(harness)).toEqual(["docs"]);
      expectZeroPlan(await harness.runRound("manual"));
    } finally {
      await harness.dispose();
    }
  }, 180_000);

  it("两个改名共享全局 32 批次：alpha 20 个完成，beta 余 8 个下一轮立即续完", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...PROFILES],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n",
        ...folderFiles("alpha", 20, (index) => `alpha-${index}`),
        ...folderFiles("beta", 20, (index) => `beta-${index}`),
      },
      localFolders: ["alpha", "beta"],
    });
    try {
      await firstSync(harness, 41);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("alpha", "alpha-renamed");
      harness.renameLocalFolder("beta", "beta-renamed");

      const first = await harness.runRound("manual");
      expect(first).toMatchObject({
        success: true,
        errors: 0,
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
        filesMoved: BATCH_FILES,
        foldersCreated: 2,
        deferred: 0,
        conflicts: 0,
      });
      // 全局 32 批次：alpha 20 个先完成，beta 只取前 12 个，其余 8 个精确 held。
      expect(harness.remoteText(`${root}/alpha-renamed/f019.md`)).toBe("alpha-19");
      expect(harness.remoteText(`${root}/beta-renamed/f011.md`)).toBe("beta-11");
      expect(harness.remoteText(`${root}/beta-renamed/f012.md`)).toBeNull();
      expect(harness.remoteText(`${root}/beta/f012.md`)).toBe("beta-12");
      expect(harness.files.get("beta-renamed/f012.md")).toBe("beta-12");
      expect(folderAnchorPaths(harness)).toEqual([
        "alpha-renamed",
        "beta",
        "beta-renamed",
      ]);
      const pendingAfterFirst = harness.state.pendingPathIdentityFolderMoves;
      expect(pendingAfterFirst).toHaveLength(1);
      expect(pendingAfterFirst[0].sourcePath).toBe("beta");
      expect(pendingAfterFirst[0].members).toHaveLength(20);
      expect(pendingAfterFirst[0].notBefore).toBeUndefined();
      expect(pendingEntry(harness, "alpha")).toBeUndefined();

      // 无固定等待：下一轮立即续完 beta 的 8 个。
      const second = await harness.runRound("manual");
      expect(second).toMatchObject({
        success: true,
        errors: 0,
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
        filesMoved: 8,
        foldersCreated: 0,
        deferred: 0,
        conflicts: 0,
      });
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
      expect(harness.remoteText(`${root}/beta-renamed/f019.md`)).toBe("beta-19");
      expect(harness.remoteText(`${root}/beta/f019.md`)).toBeNull();
      expect(folderAnchorPaths(harness)).toEqual([
        "alpha-renamed",
        "beta-renamed",
      ]);
      expect(retainedPaths(harness)).toEqual(["alpha", "beta"]);
      expectZeroPlan(await harness.runRound("manual"));
    } finally {
      await harness.dispose();
    }
  }, 180_000);
  it("33 文件中途出现新本地/远端成员：held 成员搬完，新成员留旧夹走普通同步，随后零动作自动收尾", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...PROFILES],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n",
        ...folderFiles("docs", 33),
      },
      localFolders: ["docs"],
    });
    try {
      await firstSync(harness, 34);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("docs", "renamed");
      const first = await harness.runRound("manual");
      expect(first).toMatchObject({
        success: true,
        errors: 0,
        uploaded: 0,
        deleted: 0,
        filesMoved: 32,
        deferred: 0,
      });
      expect(pendingSnapshotSize(harness)).toBe(33);
      expect(pendingEntry(harness)?.notBefore).toBeUndefined();
      expect(harness.remoteText(`${root}/docs/f032.md`)).toBe("content-32");

      // 中途：旧夹出现新本地成员和新远端成员；它们不在快照里，必须走普通
      // 同步并留在旧夹，不能被当成“目标新上传 + 源删除”之外的 identity move。
      harness.setLocalFile("docs/new.md", "new local");
      expect(await harness.putRemote(`${root}/docs/remote-new.md`, "remote new"))
        .toBe(201);

      const actions: string[] = [];
      const beforeSecond = harness.fake.requests.length;
      const second = await harness.runRound("manual", {
        onFileComplete: (path, actionType) => {
          actions.push(`${actionType}:${path}`);
        },
      });
      logRound("WEBDAV_MULTIROUND_33_NEW_ROUND2", beforeSecond, harness, second);
      expect(second).toMatchObject({
        success: true,
        errors: 0,
        uploaded: 1,
        downloaded: 1,
        deleted: 0,
        filesMoved: 1,
        foldersCreated: 0,
        deferred: 0,
        conflicts: 0,
      });
      expect(actions).toContain("renameRemote:renamed/f032.md");
      expect(actions.some((action) => action.endsWith(":renamed/new.md")))
        .toBe(false);
      expect(actions.some((action) => action.endsWith(":renamed/remote-new.md")))
        .toBe(false);
      expect(harness.remoteText(`${root}/docs/new.md`)).toBe("new local");
      expect(harness.remoteText(`${root}/renamed/new.md`)).toBeNull();
      expect(harness.files.get("docs/remote-new.md")).toBe("remote new");
      expect(harness.remoteText(`${root}/renamed/remote-new.md`)).toBeNull();
      expect(harness.remoteText(`${root}/renamed/f032.md`)).toBe("content-32");
      expect(harness.remoteText(`${root}/docs/f032.md`)).toBeNull();
      expect(pendingSnapshotSize(harness)).toBe(33);

      // 新成员仍占着旧夹：下一轮零动作只触发自动收尾（清 pending），不搬、
      // 不删、不重绑；新成员继续留旧夹。
      const stalled = await harness.runRound("manual");
      expect(stalled).toMatchObject({
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
        filesMoved: 0,
        foldersCreated: 0,
        conflicts: 0,
        deferred: 0,
        errors: 0,
      });
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
      expect(harness.remoteText(`${root}/docs/new.md`)).toBe("new local");
      expect(harness.remoteText(`${root}/docs/remote-new.md`)).toBe("remote new");
      expect(harness.remoteText(`${root}/renamed/new.md`)).toBeNull();
      expect(harness.remoteText(`${root}/renamed/remote-new.md`)).toBeNull();
      expect(harness.remoteText(`${root}/renamed/f032.md`)).toBe("content-32");
      expect(folderAnchorPaths(harness)).toEqual(["docs", "renamed"]);
      expect(retainedPaths(harness)).toEqual([]);
      expectZeroPlan(await harness.runRound("manual"));
    } finally {
      await harness.dispose();
    }
  }, 180_000);

  it("限流反馈（未知服务器）：MOVE 429 + Retry-After 把该根 notBefore 推到服务器要求的时刻，到期续做", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...PROFILES],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n",
        ...folderFiles("docs", 40),
      },
      localFolders: ["docs"],
    });
    try {
      await firstSync(harness, 41);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("docs", "renamed");
      // 没有任何服务器策略；唯一依据是服务器 429 响应给出的 Retry-After 42s。
      harness.fake.failMoveFor(`${root}/docs/f000.md`, 429, { "Retry-After": "42" });
      const started = Date.now();
      const throttled = await harness.runRound("manual");
      expect(throttled).toMatchObject({
        success: false,
        errors: 1,
        filesMoved: 31,
        deferred: 0,
        conflicts: 0,
      });
      expect(harness.state.pendingPathIdentityFolderMoves).toHaveLength(1);
      expect(pendingSnapshotSize(harness)).toBe(40);
      const notBefore = pendingEntry(harness)?.notBefore;
      expect(notBefore).toBeTypeOf("number");
      expect(notBefore!).toBeGreaterThanOrEqual(started + 41_000);
      expect(notBefore!).toBeLessThanOrEqual(Date.now() + 43_000);

      // 未到服务器要求时刻：等待轮 0 move、不误清 pending、不发明新的等待。
      const waiting = await harness.runRound("manual");
      expect(waiting).toMatchObject({
        success: true,
        errors: 0,
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
        filesMoved: 0,
        deferred: 0,
        conflicts: 0,
      });
      expect(pendingEntry(harness)?.notBefore).toBe(notBefore);

      // 到期后只续剩余 9 个并收口；不再有固定策略等待。
      harness.fake.clearMoveFailures();
      await expirePendingWait(harness);
      const resumed = await harness.runRound("manual");
      expect(resumed).toMatchObject({
        success: true,
        errors: 0,
        filesMoved: 9,
        deferred: 0,
        conflicts: 0,
      });
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
      expect(harness.remoteText(`${root}/renamed/f039.md`)).toBe("content-39");
      expect(harness.remoteText(`${root}/docs/f039.md`)).toBeNull();
      expectZeroPlan(await harness.runRound("manual"));
    } finally {
      await harness.dispose();
    }
  }, 180_000);

  it("最后剩余成员 MOVE 429 + Retry-After：pending 保留不被自动收尾，到期后才搬完", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...PROFILES],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n",
        ...folderFiles("docs", 1),
      },
      localFolders: ["docs"],
    });
    try {
      await firstSync(harness, 2);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("docs", "renamed");
      harness.fake.failMoveFor(`${root}/docs/f000.md`, 429, { "Retry-After": "42" });
      const started = Date.now();
      const failed = await harness.runRound("manual");
      expect(failed).toMatchObject({
        success: false,
        errors: 1,
        filesMoved: 0,
        deferred: 0,
        conflicts: 0,
      });
      expect(harness.state.pendingPathIdentityFolderMoves).toHaveLength(1);
      expect(pendingSnapshotSize(harness)).toBe(1);
      const notBefore = pendingEntry(harness)?.notBefore;
      expect(notBefore).toBeTypeOf("number");
      expect(notBefore!).toBeGreaterThanOrEqual(started + 41_000);

      // 最后成员失败后不能把这一轮当成“零动作轮”自动收尾：等待轮仍保留 pending。
      const waiting = await harness.runRound("manual");
      expect(waiting).toMatchObject({
        success: true,
        errors: 0,
        filesMoved: 0,
        deferred: 0,
      });
      expect(harness.state.pendingPathIdentityFolderMoves).toHaveLength(1);
      expect(pendingEntry(harness)?.notBefore).toBe(notBefore);

      harness.fake.clearMoveFailures();
      await expirePendingWait(harness);
      const resumed = await harness.runRound("manual");
      expect(resumed).toMatchObject({
        success: true,
        errors: 0,
        filesMoved: 1,
        deferred: 0,
        conflicts: 0,
      });
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
      expect(harness.remoteText(`${root}/renamed/f000.md`)).toBe("content-0");
      expect(harness.remoteText(`${root}/docs/f000.md`)).toBeNull();
      expectZeroPlan(await harness.runRound("manual"));
    } finally {
      await harness.dispose();
    }
  }, 180_000);
});

describe("A 第四阶段：空文件夹快照与续做边界", () => {
  it("空文件夹含空子夹：全量快照 [] 被接受，建目标空夹并重绑，零文件移动", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...PROFILES],
      localFiles: { [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n" },
      localFolders: ["empty", "empty/sub"],
    });
    try {
      await firstSync(harness, 1);
      const root = harness.fake.rootPath;
      expect(harness.remoteSnapshot(`${root}/empty`))
        .toMatchObject({ kind: "collection" });
      harness.renameLocalFolder("empty", "renamed-empty");
      expect(await harness.state.recordLocalFolderMoveHint(
        "empty",
        "renamed-empty",
      )).toBe(true);

      const snapshotSpy = vi.spyOn(
        harness.state,
        "recordPendingPathIdentityFolderMove",
      );
      let moved;
      let snapshotInputs: unknown[] = [];
      try {
        moved = await harness.runRound("manual");
        snapshotInputs = snapshotSpy.mock.calls.map((call) => call[0]);
      } finally {
        snapshotSpy.mockRestore();
      }
      expect(moved).toMatchObject({
        success: true,
        errors: 0,
        foldersCreated: 2,
        foldersMoved: 0,
        filesMoved: 0,
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
        conflicts: 0,
        deferred: 0,
      });
      expect(snapshotInputs).toContainEqual(expect.objectContaining({
        sourcePath: "empty",
        targetPath: "renamed-empty",
        members: [],
      }));
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
      expect(folderAnchorPaths(harness)).toEqual([
        "renamed-empty",
        "renamed-empty/sub",
      ]);
      expect(retainedPaths(harness)).toEqual(["empty", "empty/sub"]);
      expect(harness.remoteSnapshot(`${root}/renamed-empty`))
        .toMatchObject({ kind: "collection" });
      expect(harness.remoteSnapshot(`${root}/renamed-empty/sub`))
        .toMatchObject({ kind: "collection" });
      expectZeroPlan(await harness.runRound("manual"));
      const restarted = await harness.restart();
      expectZeroPlan(await restarted.runRound("manual"));
    } finally {
      await harness.dispose();
    }
  }, 120_000);

  it("pending 空快照 []：下一轮按快照接受并收口，不降级成 legacy", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...PROFILES],
      localFiles: { [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n" },
      localFolders: ["empty"],
    });
    try {
      await firstSync(harness, 1);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("empty", "renamed-empty");
      // 不记本机改名 hint：本轮 raw folder plan 不再有可用的 fresh move-remote，
      // 只能靠 pending 空快照 [] 被接受来建目标夹并收口。
      expect(await harness.state.recordPendingPathIdentityFolderMove({
        sourcePath: "empty",
        targetPath: "renamed-empty",
        members: [],
      })).toBe(true);
      expect(harness.state.pendingPathIdentityFolderMoves[0].members).toEqual([]);

      const moved = await harness.runRound("manual");
      expect(moved).toMatchObject({
        success: true,
        errors: 0,
        foldersCreated: 1,
        filesMoved: 0,
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
        deferred: 0,
        conflicts: 0,
      });
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
      expect(folderAnchorPaths(harness)).toEqual(["renamed-empty"]);
      expect(retainedPaths(harness)).toEqual(["empty"]);
      expect(harness.remoteSnapshot(`${root}/renamed-empty`))
        .toMatchObject({ kind: "collection" });
      expectZeroPlan(await harness.runRound("manual"));
    } finally {
      await harness.dispose();
    }
  }, 120_000);

  it("空夹 blocked 等待轮保留 notBefore、不自动收尾；到期后建夹收口", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...PROFILES],
      localFiles: { [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n" },
      localFolders: ["empty"],
    });
    try {
      await firstSync(harness, 1);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("empty", "renamed-empty");
      const future = Date.now() + 60_000;
      expect(await harness.state.recordPendingPathIdentityFolderMove({
        sourcePath: "empty",
        targetPath: "renamed-empty",
        members: [],
        notBefore: future,
      })).toBe(true);

      const waiting = await harness.runRound("manual");
      expectZeroPlan(waiting);
      expect(harness.remoteSnapshot(`${root}/renamed-empty`)).toBeNull();
      expect(pendingEntry(harness, "empty")?.notBefore).toBe(future);
      expect(pendingEntry(harness, "empty")?.members).toEqual([]);

      await expirePendingWait(harness, "empty", "renamed-empty");
      const moved = await harness.runRound("manual");
      expect(moved).toMatchObject({ success: true, errors: 0, deferred: 0 });
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
      expect(harness.remoteSnapshot(`${root}/renamed-empty`))
        .toMatchObject({ kind: "collection" });
      expectZeroPlan(await harness.runRound("manual"));
    } finally {
      await harness.dispose();
    }
  }, 120_000);

  it("legacy pending（缺省 members）首次接受时物化当前锚点为 [] 并写回", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...PROFILES],
      localFiles: { [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n" },
      localFolders: ["empty"],
    });
    try {
      await firstSync(harness, 1);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("empty", "renamed-empty");
      // 同上：无 fresh move-remote，走 legacy pending 的首次接受与物化。
      expect(await harness.state.recordPendingPathIdentityFolderMove({
        sourcePath: "empty",
        targetPath: "renamed-empty",
      })).toBe(true);
      expect(harness.state.pendingPathIdentityFolderMoves[0].members).toBeUndefined();

      const snapshotSpy = vi.spyOn(
        harness.state,
        "recordPendingPathIdentityFolderMove",
      );
      let moved;
      let snapshotInputs: unknown[] = [];
      try {
        moved = await harness.runRound("manual");
        snapshotInputs = snapshotSpy.mock.calls.map((call) => call[0]);
      } finally {
        snapshotSpy.mockRestore();
      }
      expect(moved).toMatchObject({
        success: true,
        errors: 0,
        foldersCreated: 1,
        filesMoved: 0,
        deferred: 0,
      });
      expect(snapshotInputs).toContainEqual(expect.objectContaining({
        sourcePath: "empty",
        targetPath: "renamed-empty",
        members: [],
      }));
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
      expect(folderAnchorPaths(harness)).toEqual(["renamed-empty"]);
      expect(retainedPaths(harness)).toEqual(["empty"]);
      expect(harness.remoteSnapshot(`${root}/renamed-empty`))
        .toMatchObject({ kind: "collection" });
      expectZeroPlan(await harness.runRound("manual"));
    } finally {
      await harness.dispose();
    }
  }, 120_000);

  it("pending 空快照 [] 仍按原根边界拒绝根内非成员 identity move，旧身份不被搬走", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...PROFILES],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n",
        "docs/a.md": "alpha",
      },
      localFolders: ["docs"],
    });
    try {
      await firstSync(harness, 2);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("docs", "renamed");
      harness.fake.failMoveFor(`${root}/docs/a.md`, 409);
      expect(await harness.runRound("manual")).toMatchObject({
        success: true,
        errors: 0,
        filesMoved: 0,
        deferred: 1,
        foldersCreated: 1,
      });
      expect(harness.state.pendingPathIdentityFolderMoves[0].members)
        .toHaveLength(1);

      // 把续做快照改成空数组：根内已没有任何快照成员，a.md 不再是可搬成员。
      // 即使 pending 仍被接受，根内的 identity move 也必须被快照作用域拒绝。
      expect(await harness.state.recordPendingPathIdentityFolderMove({
        sourcePath: "docs",
        targetPath: "renamed",
        members: [],
      })).toBe(true);
      expect(harness.state.pendingPathIdentityFolderMoves[0].members)
        .toEqual([]);
      harness.fake.clearMoveFailures();

      const actions: string[] = [];
      const next = await harness.runRound("manual", {
        onFileComplete: (path, actionType) => {
          actions.push(`${actionType}:${path}`);
        },
      });
      expect(next).toMatchObject({
        success: true,
        errors: 0,
        filesMoved: 0,
        uploaded: 1,
        downloaded: 0,
        deferred: 0,
      });
      expect(actions.some((action) => action.startsWith("renameRemote:")))
        .toBe(false);
      // 空快照根边界只放行普通文件动作：目标得到上传副本，旧远端身份不被
      // identity MOVE 搬走（留给普通冲突/清理路径，pending 也继续保留）。
      expect(harness.remoteText(`${root}/renamed/a.md`)).toBe("alpha");
      expect(harness.remoteText(`${root}/docs/a.md`)).toBe("alpha");
      expect(harness.state.pendingPathIdentityFolderMoves[0].members)
        .toEqual([]);
      expect(folderAnchorPaths(harness)).toEqual(["docs", "renamed"]);
    } finally {
      await harness.dispose();
    }
  }, 120_000);
});

describe("A 第五阶段：notBefore 持久化语义", () => {
  it("往返保留、undefined 保留旧值、null 清空、非法值拒绝", async () => {
    let harness = await createWebDavColdStartHarness({
      profiles: [...PROFILES],
      localFiles: { [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n" },
      localFolders: ["empty"],
    });
    try {
      await firstSync(harness, 1);
      const call = { sourcePath: "empty", targetPath: "renamed-empty" };
      const future = Date.now() + 35 * 60 * 1000;
      expect(await harness.state.recordPendingPathIdentityFolderMove({
        ...call,
        notBefore: future,
      })).toBe(true);
      expect(pendingEntry(harness, "empty")?.notBefore).toBe(future);

      harness = await harness.restart();
      expect(pendingEntry(harness, "empty")?.notBefore).toBe(future);
      // 再记一次不带 notBefore（旧调用形状）：保留既有等待。
      expect(await harness.state.recordPendingPathIdentityFolderMove(call))
        .toBe(true);
      expect(pendingEntry(harness, "empty")?.notBefore).toBe(future);

      for (const invalid of [
        -1,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        "123" as unknown as number,
      ]) {
        expect(await harness.state.recordPendingPathIdentityFolderMove({
          ...call,
          notBefore: invalid,
        })).toBe(false);
      }
      expect(pendingEntry(harness, "empty")?.notBefore).toBe(future);

      // null 是显式清空，不是非法值。
      expect(await harness.state.recordPendingPathIdentityFolderMove({
        ...call,
        notBefore: null,
      })).toBe(true);
      expect(pendingEntry(harness, "empty")?.notBefore).toBeUndefined();
      expect(await harness.state.recordPendingPathIdentityFolderMove(call))
        .toBe(true);
      expect(pendingEntry(harness, "empty")?.notBefore).toBeUndefined();
    } finally {
      await harness.dispose();
    }
  }, 120_000);

  it("blocked 根等待轮不新建目标夹也不搬：目标夹保持不存在，到期后才建夹并完成", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...PROFILES],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n",
        ...folderFiles("docs", 20),
      },
      localFolders: ["docs"],
    });
    try {
      await firstSync(harness, 21);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("docs", "renamed");
      // 模拟上一轮已记下未来等待但目标夹尚未建立（如首轮在 MKCOL 前就失败）。
      const future = Date.now() + 60_000;
      expect(await harness.state.recordPendingPathIdentityFolderMove({
        sourcePath: "docs",
        targetPath: "renamed",
        notBefore: future,
      })).toBe(true);

      const waiting = await harness.runRound("manual");
      expect(waiting).toMatchObject({
        success: true,
        errors: 0,
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
        filesMoved: 0,
        foldersCreated: 0,
        foldersMoved: 0,
        conflicts: 0,
        deferred: 0,
      });
      expect(harness.remoteSnapshot(`${root}/renamed`)).toBeNull();
      expect(pendingSnapshotSize(harness)).toBe(20);
      expect(pendingEntry(harness)?.notBefore).toBe(future);
      expect(harness.remoteText(`${root}/docs/f000.md`)).toBe("content-0");

      await expirePendingWait(harness);
      const moved = await harness.runRound("manual");
      expect(moved).toMatchObject({
        success: true,
        errors: 0,
        uploaded: 0,
        downloaded: 0,
        deleted: 0,
        filesMoved: 20,
        foldersCreated: 1,
        deferred: 0,
        conflicts: 0,
      });
      expect(harness.remoteText(`${root}/renamed/f019.md`)).toBe("content-19");
      expect(harness.remoteText(`${root}/docs/f019.md`)).toBeNull();
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
      expect(folderAnchorPaths(harness)).toEqual(["renamed"]);
      expect(retainedPaths(harness)).toEqual(["docs"]);
      expectZeroPlan(await harness.runRound("manual"));
    } finally {
      await harness.dispose();
    }
  }, 120_000);

  it("通用分批：64 文件按默认 32+32 立即续做，无固定等待、不降首批", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...PROFILES],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n",
        ...folderFiles("docs", 64),
      },
      localFolders: ["docs"],
    });
    try {
      await firstSync(harness, 65);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("docs", "renamed");

      // 通用默认：首批 32（不因 64 文件降到 22），不写 future notBefore。
      const first = await harness.runRound("manual");
      expect(first).toMatchObject({
        success: true,
        errors: 0,
        uploaded: 0,
        downloaded: 0,
        filesMoved: BATCH_FILES,
        foldersCreated: 1,
        deferred: 0,
        conflicts: 0,
      });
      expect(pendingSnapshotSize(harness)).toBe(64);
      expect(pendingEntry(harness)?.notBefore).toBeUndefined();

      // 下一轮立即可续（不等待），不误清未搬成员、不冻结普通同步。
      harness.setLocalFile("unrelated.md", "unrelated on unknown server");
      const second = await harness.runRound("manual");
      expect(second).toMatchObject({
        success: true,
        errors: 0,
        uploaded: 1,
        downloaded: 0,
        filesMoved: BATCH_FILES,
        deferred: 0,
        conflicts: 0,
      });
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
      expect(harness.remoteText(`${root}/renamed/f063.md`)).toBe("content-63");
      expect(harness.remoteText(`${root}/docs/f063.md`)).toBeNull();
      expect(harness.remoteText(`${root}/unrelated.md`))
        .toBe("unrelated on unknown server");
      expect(folderAnchorPaths(harness)).toEqual(["renamed"]);
      expect(retainedPaths(harness)).toEqual(["docs"]);
      expectZeroPlan(await harness.runRound("manual"));
    } finally {
      await harness.dispose();
    }
  }, 180_000);
  it("最后剩余成员 MOVE 500（普通错误，无 Retry-After）：pending 保留不被自动收尾，下一轮续完", async () => {
    const harness = await createWebDavColdStartHarness({
      profiles: [...PROFILES],
      localFiles: {
        [WEBDAV_COLD_START_USER_PATH]: "hello webdav cold start\n",
        ...folderFiles("docs", 1),
      },
      localFolders: ["docs"],
    });
    try {
      await firstSync(harness, 2);
      const root = harness.fake.rootPath;
      harness.renameLocalFolder("docs", "renamed");
      harness.fake.failMoveFor(`${root}/docs/f000.md`, 500);
      const failed = await harness.runRound("manual");
      expect(failed).toMatchObject({
        success: false,
        errors: 1,
        filesMoved: 0,
        deferred: 0,
        conflicts: 0,
      });
      // 普通错误不是延后，也不能把最后成员失败当成零动作轮自动收尾；无 Retry-After 不编造等待。
      expect(harness.state.pendingPathIdentityFolderMoves).toHaveLength(1);
      expect(pendingSnapshotSize(harness)).toBe(1);
      expect(pendingEntry(harness)?.notBefore ?? null).toBeNull();
      expect(harness.remoteText(`${root}/docs/f000.md`)).toBe("content-0");
      expect(harness.remoteText(`${root}/renamed/f000.md`)).toBeNull();

      harness.fake.clearMoveFailures();
      const resumed = await harness.runRound("manual");
      expect(resumed).toMatchObject({
        success: true,
        errors: 0,
        filesMoved: 1,
        deferred: 0,
        conflicts: 0,
      });
      expect(harness.state.pendingPathIdentityFolderMoves).toEqual([]);
      expect(harness.remoteText(`${root}/renamed/f000.md`)).toBe("content-0");
      expect(harness.remoteText(`${root}/docs/f000.md`)).toBeNull();
      expectZeroPlan(await harness.runRound("manual"));
    } finally {
      await harness.dispose();
    }
  }, 180_000);
});
