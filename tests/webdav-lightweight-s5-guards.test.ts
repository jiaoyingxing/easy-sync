/**
 * WebDAV 轻量档 S5（DECISIONS 2026-12-26.04）：自动冲突处理只适用于
 * 双向、非受管排除路径；单向与配置／插件／自同步排除块保持既有路径。
 */
import { describe, expect, it } from "vitest";
import { tryAutomaticConflictResolution } from "../src/sync/automatic-conflict-resolution";
import { PLAN_REASON } from "../src/sync/plan-reason";
import type { SyncPlanItem } from "../src/sync/types";
import { SyncActionType } from "../src/sync/types";

type Host = Parameters<typeof tryAutomaticConflictResolution>[0];

function guardedCall(
  syncDirection: string,
  path: string,
  reason: NonNullable<SyncPlanItem["reason"]>,
  local: boolean,
  remote: boolean,
): { calls: string[]; run: () => Promise<unknown> } {
  const calls: string[] = [];
  const record = (name: string, value: unknown = null): unknown => {
    calls.push(name);
    return value;
  };
  const host = {
    provider: {
      profile: { automaticConflictHandling: "keep-both" },
    },
    vaultName: "test",
    syncDirection,
    scanner: { vault: { configDir: ".obsidian" } },
    state: { cacheBaseContent: () => undefined },
    inspectLocalPath: () => record("inspectLocalPath"),
    inspectRemotePath: () => record("inspectRemotePath"),
    localExpectationMatches: () => record("localExpectationMatches", false),
    getConfigDir: () => ".obsidian",
    diag: { warn: () => undefined },
    t: (key: string) => key,
    notice: () => undefined,
  } as unknown as Host;
  const item: SyncPlanItem = {
    type: SyncActionType.Conflict,
    path,
    reason,
    ...(local ? { local: { path, hash: "hash", size: 1, mtime: 1, binary: false } } : {}),
    ...(remote
      ? {
        remote: {
          path,
          driveId: "drive",
          parentId: "parent",
          size: 1,
          mtime: 1,
          eTag: '"etag"',
          cTag: "",
        },
      }
      : {}),
  };
  const run = async (): Promise<unknown> => await tryAutomaticConflictResolution(
    host,
    item,
    { uploaded: 0, downloaded: 0, deleted: 0 } as never,
    {} as never,
    {},
    1,
  );
  return { calls, run };
}

describe("WebDAV 轻量档 S5 自动冲突边界", () => {
  it("单向同步的非排除路径不进入自动处理", async () => {
    const { calls, run } = guardedCall(
      "one-way",
      "note.md",
      PLAN_REASON.remoteDeletedLocalModified,
      true,
      false,
    );
    await expect(run()).resolves.toBeNull();
    expect(calls).toEqual([]);
  });

  it("受管配置在双向删除类冲突中不自动删远端或重传", async () => {
    for (const [reason, local, remote] of [
      [PLAN_REASON.localDeletedRemoteModified, false, true],
      [PLAN_REASON.remoteDeletedLocalModified, true, false],
      [PLAN_REASON.bothSidesModified, true, true],
      [PLAN_REASON.newFileBothSides, true, true],
    ] as const) {
      const { calls, run } = guardedCall(
        "two-way",
        ".obsidian/app.json",
        reason,
        local,
        remote,
      );
      await expect(run()).resolves.toBeNull();
      expect(calls).toEqual([]);
    }
  });

  it("普通双向路径仍进入自动处理（控制组）", async () => {
    const { calls, run } = guardedCall(
      "two-way",
      "note.md",
      PLAN_REASON.remoteDeletedLocalModified,
      true,
      false,
    );
    await expect(run()).resolves.toBeNull();
    expect(calls.length).toBeGreaterThan(0);
  });
});
