import { describe, expect, it, vi } from "vitest";
import { SyncExecutor } from "../src/sync/sync-executor";
import {
  SyncActionType,
  type MutationLedgerEntryV1,
  type PendingIssue,
  type SyncPlan,
  type SyncPlanItem,
  type SyncScope,
} from "../src/sync/types";
import { StateManager, type PluginDataStore } from "../src/sync/state-manager";
import {
  TEST_SYNC_SCOPE,
  emptyScanner,
  makeActiveV2State,
  makeMockOneDrive,
} from "./helpers/sync-safety-harness";

/**
 * 计划派生的可见待办在**规划落地那一刀**就写进状态，而不是等到执行结束。
 *
 * 背景（2026-10-16 现场发现）：待办行原先只在 `executePlan` 末尾落库一次，而
 * `executePlan` 内有多处提前 `return`，加上共享状态提交闸门「账本非空即丢弃整轮
 * 待办」⇒ 只要账本里还剩任何未结清记录，用户就看不到计划刚刚交付的任何行——
 * 包括 F29 家族修复之后本该出现的那几条带出口的冲突行。
 *
 * 本文件钉住的性质：**规划产出的行不随共享状态提交同生共死**。这与项目已有的
 * `runStep21PrunePlannerDerivedIssues`「审阅闸门扣住本轮时也要让陈旧行退场」是同一原则的另一半。
 */

const scope: SyncScope = { ...TEST_SYNC_SCOPE, accountId: "account-id" };

function makeExecutor() {
  const state = makeActiveV2State([], []);
  const reconcilePendingIssues = vi.fn(async () => undefined);
  const prunePendingIssues = vi.fn(async () => undefined);
  Object.assign(state as unknown as Record<string, unknown>, {
    reconcilePendingIssues,
    prunePendingIssues,
    pendingIssues: [],
  });
  const executor = new SyncExecutor(
    makeMockOneDrive({}),
    emptyScanner(),
    state,
    "testVault",
  );
  const prune = (plan: SyncPlan) => (executor as unknown as {
    prunePlannerDerivedStaleIssues(
      plan: SyncPlan,
      protectedRecords: readonly unknown[],
    ): Promise<void>;
  }).prunePlannerDerivedStaleIssues(plan, []);
  return { executor, state, reconcilePendingIssues, prunePendingIssues, prune };
}

const deferredFolderItem: SyncPlanItem = {
  type: SyncActionType.FolderDeferred,
  path: "F",
  reason: "reason.folder.remote-subtree-changed",
} as unknown as SyncPlanItem;

const transientItem: SyncPlanItem = {
  type: SyncActionType.RetryLater,
  path: "note.md",
  reason: "reason.circuitBreaker.network",
} as unknown as SyncPlanItem;

const plan = (items: SyncPlanItem[]): SyncPlan => ({
  items,
  lastTotalFiles: items.length,
  confirmed: true,
  scope,
});

describe("planner-derived pending rows land with the plan", () => {
  it("writes the planner-derived row in the same step that retires the stale ones", async () => {
    const { reconcilePendingIssues, prune } = makeExecutor();

    await prune(plan([deferredFolderItem]));

    expect(reconcilePendingIssues).toHaveBeenCalledTimes(1);
    const [issues, resolved] = reconcilePendingIssues.mock.calls[0] as unknown as [
      Array<{ path: string; actionType: string; issueCode?: string }>,
      string[],
    ];
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      path: "F",
      actionType: SyncActionType.FolderDeferred,
      // The stable route the sidebar uses to offer the resolution entry.
      issueCode: "remote-subtree-changed",
    });
    expect(resolved).toEqual([]);
  });

  it("does not republish an execution-phase transient from the planning step", async () => {
    // `transfer-network` / `transfer-remote-moving` are execution-phase
    // transients with their own retry arm; the planning step must not claim
    // them. (The end-of-round reconcile keeps owning them, unchanged.)
    const { reconcilePendingIssues, prune } = makeExecutor();

    await prune(plan([transientItem]));

    expect(reconcilePendingIssues).not.toHaveBeenCalled();
  });

  it("writes nothing when the plan produces no resolvable row", async () => {
    const { reconcilePendingIssues, prune } = makeExecutor();

    await prune(plan([{
      type: SyncActionType.Upload,
      path: "note.md",
    } as unknown as SyncPlanItem]));

    expect(reconcilePendingIssues).not.toHaveBeenCalled();
  });
});

/**
 * (path, issueCode) 退场规则（F44 现场）。
 *
 * 用户侧形状：多条「目标路径已被其他文件或文件夹占用」（`target-occupied`）
 * 永远打不开——行里存的 issueCode 与当前计划对不上，而旧修剪只按路径判断，
 * 同一路径上任何 item 都能让旧行留下；唯一自动出口 `DEAD_FOLDER_ISSUE_CODES`
 * 只在整条谱系两端都消失时才触发，而目标对象仍活着。
 *
 * 这组用例用**真实 StateManager**逐行钉住新谓词：只有「计划仍访问该路径、
 * 但已不再产出这个 (path, issueCode)」的 planner-derived 行才退场。
 */
function makePluginStore(): PluginDataStore {
  const data: Record<string, unknown> = {};
  return {
    loadData: vi.fn(async () => data),
    updatePluginData: vi.fn(async (
      mutator: (current: Record<string, unknown>) => void,
    ) => {
      mutator(data);
    }),
    manifest: { id: "easy-sync", dir: ".obsidian/plugins/easy-sync" },
    app: {
      vault: {
        configDir: ".obsidian",
        adapter: {
          exists: vi.fn(async () => false),
          read: vi.fn(async () => { throw new Error("missing"); }),
          write: vi.fn(async () => undefined),
          remove: vi.fn(async () => undefined),
          rename: vi.fn(async () => undefined),
          list: vi.fn(async () => ({ files: [], folders: [] })),
          rmdir: vi.fn(async () => undefined),
          stat: vi.fn(async () => null),
          readBinary: vi.fn(async () => { throw new Error("missing"); }),
          writeBinary: vi.fn(async () => undefined),
        },
      },
    },
  } as unknown as PluginDataStore;
}

function makeRealExecutor() {
  const state = new StateManager(makePluginStore());
  const executor = new SyncExecutor(
    makeMockOneDrive({}),
    emptyScanner(),
    state,
    "testVault",
  );
  const prune = (
    nextPlan: SyncPlan,
    records: readonly MutationLedgerEntryV1[] = [],
  ) => (executor as unknown as {
    prunePlannerDerivedStaleIssues(
      plan: SyncPlan,
      protectedRecords: readonly MutationLedgerEntryV1[],
    ): Promise<void>;
  }).prunePlannerDerivedStaleIssues(nextPlan, records);
  return { state, prune };
}

const pendingIssue = (
  path: string,
  actionType: SyncActionType,
  issueCode?: PendingIssue["issueCode"],
): PendingIssue => ({
  path,
  actionType,
  ...(issueCode ? { issueCode } : {}),
  reason: "row",
  updatedAt: 1,
});

const protectPathRecord = (path: string): MutationLedgerEntryV1 => ({
  intent: {
    version: 2,
    operationId: `op-${path}`,
    planRevision: 1,
    scope,
    action: "createRemoteFolder",
    path,
    expectedLocal: { exists: true },
    expectedRemote: { exists: false },
    createdAt: 1,
  } as MutationLedgerEntryV1["intent"],
});

describe("planner-derived rows retire by exact (path, issueCode)", () => {
  it("retires a still-planned path's row once the plan no longer emits that code (F44)", async () => {
    const { state, prune } = makeRealExecutor();
    await state.reconcilePendingIssues([
      pendingIssue("F", SyncActionType.FolderDeferred, "target-occupied"),
    ], []);

    // The path is still planned, but only as an execution-phase transient: the
    // old path-only prune kept the stale target-occupied row forever.
    await prune(plan([{
      type: SyncActionType.RetryLater,
      path: "F",
      reason: "reason.circuitBreaker.network",
    } as unknown as SyncPlanItem]));

    expect(state.pendingIssues).toEqual([]);
  });

  it("keeps a row whose exact (path, issueCode) the plan still emits", async () => {
    const { state, prune } = makeRealExecutor();
    await state.reconcilePendingIssues([
      pendingIssue("F", SyncActionType.FolderDeferred, "local-subtree-changed"),
    ], []);

    await prune(plan([{
      type: SyncActionType.FolderDeferred,
      path: "F",
      reason: "reason.folder.local-subtree-changed",
    } as unknown as SyncPlanItem]));

    expect(state.pendingIssues.map((issue) => issue.issueCode)).toEqual([
      "local-subtree-changed",
    ]);
  });

  it("retires a planner-derived row when the plan stops touching the path", async () => {
    const { state, prune } = makeRealExecutor();
    await state.reconcilePendingIssues([
      pendingIssue("F", SyncActionType.FolderDeferred, "target-occupied"),
    ], []);

    await prune(plan([{
      type: SyncActionType.Upload,
      path: "other.md",
    } as unknown as SyncPlanItem]));

    expect(state.pendingIssues).toEqual([]);
  });

  it("keeps a pre-issueCode FolderDeferred row while its path is still planned", async () => {
    // 旧行（issueCode 路由之前写入）没有 code：今天的行为是「路径还在就保留」，
    // 新规则不得顺手把它变成 code 匹配。
    const { state, prune } = makeRealExecutor();
    await state.reconcilePendingIssues([
      pendingIssue("F", SyncActionType.FolderDeferred),
    ], []);

    await prune(plan([{
      type: SyncActionType.RetryLater,
      path: "F",
      reason: "reason.circuitBreaker.network",
    } as unknown as SyncPlanItem]));

    expect(state.pendingIssues).toEqual([
      expect.objectContaining({ path: "F", actionType: SyncActionType.FolderDeferred }),
    ]);
    expect(state.pendingIssues[0].issueCode).toBeUndefined();
  });

  it("retires a pre-issueCode FolderDeferred row with an abandoned path (today's rule)", async () => {
    const { state, prune } = makeRealExecutor();
    await state.reconcilePendingIssues([
      pendingIssue("F", SyncActionType.FolderDeferred),
    ], []);

    await prune(plan([{ type: SyncActionType.Upload, path: "other.md" } as unknown as SyncPlanItem]));

    expect(state.pendingIssues).toEqual([]);
  });

  it("never retires execution-phase transfer rows, even on abandoned paths", async () => {
    // 假阳性护栏：`transfer-network` / `transfer-remote-moving` 不在
    // PLANNER_DERIVED 集合里，按 code 过滤必须原样放行（含路径已不再规划）。
    const { state, prune } = makeRealExecutor();
    await state.reconcilePendingIssues([
      pendingIssue("note.md", SyncActionType.RetryLater, "transfer-network"),
      pendingIssue("hot.m4a", SyncActionType.RetryLater, "transfer-remote-moving"),
    ], []);

    await prune(plan([{ type: SyncActionType.Upload, path: "other.md" } as unknown as SyncPlanItem]));

    expect(state.pendingIssues.map((issue) => issue.issueCode)).toEqual([
      "transfer-network",
      "transfer-remote-moving",
    ]);
  });

  it("keeps code-less SkipLargeFile rows and codes outside the planner set", async () => {
    const { state, prune } = makeRealExecutor();
    await state.reconcilePendingIssues([
      pendingIssue("large.bin", SyncActionType.SkipLargeFile),
      pendingIssue("Archived", SyncActionType.FolderDeferred, "one-way-folder-retained"),
      pendingIssue("", SyncActionType.FolderDeferred, "cloud-only-records-unreadable"),
    ], []);

    await prune(plan([{ type: SyncActionType.Upload, path: "other.md" } as unknown as SyncPlanItem]));

    expect(state.pendingIssues.map((issue) => issue.issueCode)).toEqual([
      undefined,
      "one-way-folder-retained",
      "cloud-only-records-unreadable",
    ]);
  });

  it("preserves rows on isolated-recovery-protected paths exactly as today", async () => {
    const { state, prune } = makeRealExecutor();
    await state.reconcilePendingIssues([
      pendingIssue("F", SyncActionType.FolderDeferred, "target-occupied"),
    ], []);

    await prune(
      plan([{ type: SyncActionType.Upload, path: "other.md" } as unknown as SyncPlanItem]),
      [protectPathRecord("F")],
    );

    expect(state.pendingIssues.map((issue) => issue.issueCode)).toEqual([
      "target-occupied",
    ]);
  });
});
