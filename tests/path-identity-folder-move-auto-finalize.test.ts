import { describe, expect, it } from "vitest";
import {
  markPlanDeferredByRecovery,
  pathIdentityFolderMoveContinuationKeys,
  selectStalledPathIdentityFolderMoveContinuations,
} from "../src/sync/path-identity-folder-move-auto-finalize";
import type { PendingPathIdentityFolderMoveV1 } from "../src/sync/pending-path-identity-folder-moves";
import type { SyncPlan, SyncPlanItem } from "../src/sync/types";

function pending(sourcePath: string, targetPath: string): PendingPathIdentityFolderMoveV1 {
  return {
    version: 1,
    scope: {} as PendingPathIdentityFolderMoveV1["scope"],
    sourcePath,
    targetPath,
    observedAt: 1,
  };
}

function plan(
  items: SyncPlanItem[],
  folderMoveDecompositions: Array<{
    sourcePath: string;
    targetPath: string;
    remainingMemberCount?: number;
  }>,
): SyncPlan {
  return {
    items,
    lastTotalFiles: 0,
    confirmed: true,
    folderMoveDecompositions,
  } as SyncPlan;
}

describe("B3a 自动收尾的纯选择条件", () => {
  it("只选本轮前已有、planner 仍接受、且没有任何计划项触及源/目标根的记录", () => {
    const existing = pending("docs", "renamed");
    const fresh = pending("new-source", "new-target");
    const notAccepted = pending("waiting", "waiting-new");
    const pendingBeforeRound = pathIdentityFolderMoveContinuationKeys({
      pendingPathIdentityFolderMoves: [existing, notAccepted],
    });
    const stalled = selectStalledPathIdentityFolderMoveContinuations({
      plan: plan(
        [{ type: "download", path: "notes/unrelated.md" } as SyncPlanItem],
        [
          { sourcePath: "docs", targetPath: "renamed" },
          { sourcePath: "new-source", targetPath: "new-target" },
        ],
      ),
      pending: [existing, fresh, notAccepted],
      pendingBeforeRound,
    });
    expect(stalled).toEqual([existing]);
  });

  it("源/目标根下的移动、建夹、下载或冲突都算工作，不自动收尾", () => {
    const entry = pending("docs", "renamed");
    const pendingBeforeRound = pathIdentityFolderMoveContinuationKeys({
      pendingPathIdentityFolderMoves: [entry],
    });
    const base = {
      pending: [entry],
      pendingBeforeRound,
    };
    const decompositions = [{ sourcePath: "docs", targetPath: "renamed" }];
    const cases: SyncPlanItem[][] = [
      [{ type: "renameRemote", path: "renamed/a.md", renameFrom: "docs/a.md" } as SyncPlanItem],
      [{ type: "createRemoteFolder", path: "renamed" } as SyncPlanItem],
      [{ type: "download", path: "docs/new.md" } as SyncPlanItem],
      [{ type: "conflict", path: "elsewhere.md", identityMovedTo: "renamed/a.md" } as SyncPlanItem],
    ];
    for (const items of cases) {
      expect(selectStalledPathIdentityFolderMoveContinuations({
        ...base,
        plan: plan(items, decompositions),
      })).toEqual([]);
    }
  });

  it("prefix 相似但不是子树路径的计划项不会误挡", () => {
    const entry = pending("docs", "renamed");
    const pendingBeforeRound = pathIdentityFolderMoveContinuationKeys({
      pendingPathIdentityFolderMoves: [entry],
    });
    const stalled = selectStalledPathIdentityFolderMoveContinuations({
      plan: plan(
        [{ type: "download", path: "docs2/x.md" } as SyncPlanItem],
        [{ sourcePath: "docs", targetPath: "renamed" }],
      ),
      pending: [entry],
      pendingBeforeRound,
    });
    expect(stalled).toEqual([entry]);
  });

  it("本轮有延后工作或计划项被恢复保护过滤时，不把空动作表当成零工作", () => {
    const entry = pending("docs", "renamed");
    const pendingBeforeRound = pathIdentityFolderMoveContinuationKeys({
      pendingPathIdentityFolderMoves: [entry],
    });
    const acceptedOnlyPlan = plan([], [{ sourcePath: "docs", targetPath: "renamed" }]);
    expect(selectStalledPathIdentityFolderMoveContinuations({
      plan: acceptedOnlyPlan,
      pending: [entry],
      pendingBeforeRound,
      hasDeferredWork: true,
    })).toEqual([]);
    const filteredByRecovery = plan([], [{ sourcePath: "docs", targetPath: "renamed" }]);
    markPlanDeferredByRecovery(filteredByRecovery);
    expect(selectStalledPathIdentityFolderMoveContinuations({
      plan: filteredByRecovery,
      pending: [entry],
      pendingBeforeRound,
    })).toEqual([]);
    expect(selectStalledPathIdentityFolderMoveContinuations({
      plan: plan([], [{ sourcePath: "docs", targetPath: "renamed" }]),
      pending: [entry],
      pendingBeforeRound,
    })).toEqual([entry]);
  });

  it("仍有可移动但未批的成员（remainingMemberCount>0）时，零动作轮不自动收尾", () => {
    const entry = pending("docs", "renamed");
    const pendingBeforeRound = pathIdentityFolderMoveContinuationKeys({
      pendingPathIdentityFolderMoves: [entry],
    });
    // 本轮零动作（例如未来 pacing 暂缓本批），但计划记下还有 2 个合格成员
    // 等后续批次：不能把它当成“已无可做动作”而清掉 pending。
    expect(selectStalledPathIdentityFolderMoveContinuations({
      plan: plan([], [{
        sourcePath: "docs",
        targetPath: "renamed",
        remainingMemberCount: 2,
      }]),
      pending: [entry],
      pendingBeforeRound,
    })).toEqual([]);
    // 剩余归零（或旧计划未带该字段）时仍按原规则自动收尾。
    expect(selectStalledPathIdentityFolderMoveContinuations({
      plan: plan([], [{
        sourcePath: "docs",
        targetPath: "renamed",
        remainingMemberCount: 0,
      }]),
      pending: [entry],
      pendingBeforeRound,
    })).toEqual([entry]);
    expect(selectStalledPathIdentityFolderMoveContinuations({
      plan: plan([], [{ sourcePath: "docs", targetPath: "renamed" }]),
      pending: [entry],
      pendingBeforeRound,
    })).toEqual([entry]);
  });
});
