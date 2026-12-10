import { describe, expect, it, vi } from "vitest";
import { SyncExecutor } from "../src/sync/sync-executor";
import type { LocalScanner } from "../src/sync/local-scanner";
import { makeActiveV2State, makeMockAdapter, makeMockOneDrive, TEST_SYNC_SCOPE } from "./helpers/sync-safety-harness";

/**
 * 现场形状（2026-12-09）：云端与磁盘都有 `.PNG`，但宿主 Vault 索引不收录
 * 点号路径，完整本地扫描因此没有它。旧链路把它判成「本机已删」→
 * delete-remote；执行器又用 `adapter.stat` 看到真实文件夹 → 永久延后。
 *
 * 本条从执行器入口跑整轮，并把事实边界临时关掉复现旧症状，证明修复的因果。
 */

const SCOPE_ROOT = TEST_SYNC_SCOPE.filesRootId;

function makeRoundExecutor() {
  const deleteItem = vi.fn(async () => undefined);
  const adapter = makeMockAdapter({
    stat: vi.fn(async (path: string) =>
      path === ".PNG" ? { type: "folder" } : null),
  });
  const state = makeActiveV2State([], [], {
    remoteFolders: [{
      path: ".PNG",
      driveId: "folder-png",
      parentId: SCOPE_ROOT,
      name: ".PNG",
      eTag: "etag-png",
    }],
    folderAnchors: [{
      remoteId: "folder-png",
      lastPath: ".PNG",
      parentId: SCOPE_ROOT,
      eTag: "etag-png",
    }],
  });
  const executor = new SyncExecutor(
    makeMockOneDrive({ deleteItem }),
    {
      vault: {
        configDir: ".obsidian",
        adapter,
        getFiles: vi.fn().mockReturnValue([]),
        getName: vi.fn().mockReturnValue("testVault"),
      },
      scanAll: vi.fn().mockResolvedValue({
        entries: [],
        folders: [],
        folderScanComplete: true,
        folderScanFailures: [],
        skippedLarge: [],
        failedPaths: [],
        skippedCount: 0,
        complete: true,
      }),
      scanFile: vi.fn().mockResolvedValue(null),
      inspectFile: vi.fn().mockResolvedValue({ status: "missing" }),
      shouldSyncPath: vi.fn().mockReturnValue(true),
      shouldSyncFolderPath: vi.fn().mockReturnValue(true),
    } as unknown as LocalScanner,
    state,
    "testVault",
    undefined,
    undefined,
    undefined,
  );
  return { executor, deleteItem };
}

describe("host-index-invisible folders do not strand the round", () => {
  it("reproduces the field loop when the fact boundary is off", async () => {
    const { executor, deleteItem } = makeRoundExecutor();
    // Old planning facts: the scan absence is read as a local deletion.
    (executor as unknown as {
      isHostIndexInvisiblePlanPath: (path: string) => boolean;
    }).isHostIndexInvisiblePlanPath = () => false;

    const result = await executor.run("manual", {});

    expect(result.deferred).toBe(1);
    expect(result.errors).toBe(0);
    expect(deleteItem).not.toHaveBeenCalled();
  });

  it("keeps the dot folder out of the plan with the fact boundary on", async () => {
    const { executor, deleteItem } = makeRoundExecutor();

    const result = await executor.run("manual", {});

    expect(result.deferred).toBe(0);
    expect(result.errors).toBe(0);
    expect(result.deleted).toBe(0);
    expect(deleteItem).not.toHaveBeenCalled();
  });
});
