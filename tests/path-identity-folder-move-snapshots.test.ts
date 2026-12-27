import { describe, expect, it } from "vitest";
import {
  filterIdentityMoveActionsForFolderMoveSnapshots,
  materializePathIdentityFolderMoveMembers,
  selectFolderMoveSnapshotIdentityActions,
  type PathIdentityFolderMoveMemberV1,
  type PathIdentityFolderMoveSnapshotScope,
} from "../src/sync/pending-path-identity-folder-moves";

const member: PathIdentityFolderMoveMemberV1 = {
  anchorId: "file:docs/a.md",
  sourcePath: "docs/a.md",
  targetPath: "renamed/a.md",
  remoteId: "docs/a.md",
  size: 5,
  contentHash: "a".repeat(64),
};

const scope: PathIdentityFolderMoveSnapshotScope = {
  sourcePath: "docs",
  targetPath: "renamed",
  members: [member],
};

function moveRemote(
  fromPath: string,
  toPath: string,
  anchorId = member.anchorId,
  remoteId = member.remoteId,
) {
  return {
    type: "move-remote",
    anchorId,
    remoteId,
    fromPath,
    toPath,
  };
}

function snapshotMember(
  index: number,
  sourceRoot = "docs",
  targetRoot = "renamed",
): PathIdentityFolderMoveMemberV1 {
  const name = `f${index}.md`;
  return {
    anchorId: `file:${sourceRoot}/${name}`,
    sourcePath: `${sourceRoot}/${name}`,
    targetPath: `${targetRoot}/${name}`,
    remoteId: `${sourceRoot}/${name}`,
    size: index + 1,
    contentHash: "a".repeat(64),
  };
}

function scopeFor(
  sourceRoot: string,
  targetRoot: string,
  members: PathIdentityFolderMoveMemberV1[],
): PathIdentityFolderMoveSnapshotScope {
  return { sourcePath: sourceRoot, targetPath: targetRoot, members };
}

describe("文件夹改名快照的 identity move 过滤", () => {
  it("只保留快照成员且当前事实仍可移动的 move-remote", () => {
    const actions = [moveRemote("docs/a.md", "renamed/a.md")];
    expect(filterIdentityMoveActionsForFolderMoveSnapshots(
      actions,
      [scope],
      () => true,
    )).toEqual(actions);
    expect(filterIdentityMoveActionsForFolderMoveSnapshots(
      actions,
      [scope],
      () => false,
    )).toEqual([]);
  });

  it("新本地成员或非成员身份的 move-remote 不进入计划", () => {
    const actions = [
      // 同名成员但目标不是快照 destination（新本地成员占位）。
      moveRemote("docs/a.md", "renamed/new.md"),
      // 另一个身份移入目标子树。
      moveRemote("notes/other.md", "renamed/other.md", "file:notes/other.md", "notes/other.md"),
      // 源/目标之外的普通 identity move 不受影响。
      moveRemote("notes/x.md", "archive/x.md", "file:notes/x.md", "notes/x.md"),
    ];
    expect(filterIdentityMoveActionsForFolderMoveSnapshots(
      actions,
      [scope],
      () => true,
    )).toEqual([actions[2]]);
  });

  it("两子树内的 move-local / verify-move-local 一律不允许；非移动身份动作保留", () => {
    const actions = [
      {
        type: "move-local",
        anchorId: member.anchorId,
        remoteId: member.remoteId,
        fromPath: "docs/a.md",
        toPath: "renamed/a.md",
      },
      {
        type: "verify-move-local",
        anchorId: member.anchorId,
        remoteId: member.remoteId,
        fromPath: "docs/a.md",
        toPath: "renamed/a.md",
      },
      {
        type: "conflict",
        anchorId: member.anchorId,
        path: "docs/a.md",
        reason: "remote-content-changed",
      },
    ];
    expect(filterIdentityMoveActionsForFolderMoveSnapshots(
      actions,
      [scope],
      () => true,
    )).toEqual([actions[2]]);
  });

  it("没有快照作用域时完全保持原动作表", () => {
    const actions = [moveRemote("docs/a.md", "renamed/a.md")];
    expect(filterIdentityMoveActionsForFolderMoveSnapshots(
      actions,
      [],
      () => false,
    )).toEqual(actions);
  });

  it("空成员快照 [] 也筑起根边界：根内任何 move-remote 都不放行", () => {
    const emptyScope = scopeFor("empty", "renamed-empty", []);
    const actions = [
      moveRemote("empty/a.md", "renamed-empty/a.md", "file:empty/a.md", "empty/a.md"),
    ];
    expect(filterIdentityMoveActionsForFolderMoveSnapshots(
      actions,
      [emptyScope],
      () => true,
    )).toEqual([]);
    const selection = selectFolderMoveSnapshotIdentityActions(
      actions,
      [emptyScope],
      () => true,
      32,
    );
    expect(selection.actions).toEqual([]);
    expect(selection.heldMemberPaths.size).toBe(0);
    expect(selection.remainingMemberCounts.size).toBe(0);
  });
});

describe("从锚点物化全量成员快照", () => {
  it("按 source→target 机械翻译，跳过没有 remoteId 的锚点；空输入为合法的 []", () => {
    expect(materializePathIdentityFolderMoveMembers(
      [],
      "empty",
      "renamed-empty",
    )).toEqual([]);
    const members = materializePathIdentityFolderMoveMembers(
      [
        {
          anchorId: "file:docs/a.md",
          lastPath: "docs/a.md",
          remoteId: "docs/a.md",
          size: 5,
          contentHash: "a".repeat(64),
        },
        {
          anchorId: "file:docs/sub/b.md",
          lastPath: "docs/sub/b.md",
          remoteId: "docs/sub/b.md",
          size: 6,
          contentHash: "b".repeat(64),
        },
        {
          anchorId: "file:docs/no-remote.md",
          lastPath: "docs/no-remote.md",
          size: 7,
          contentHash: "c".repeat(64),
        },
      ],
      "docs",
      "renamed",
    );
    expect(members).toEqual([
      {
        anchorId: "file:docs/a.md",
        sourcePath: "docs/a.md",
        targetPath: "renamed/a.md",
        remoteId: "docs/a.md",
        size: 5,
        contentHash: "a".repeat(64),
      },
      {
        anchorId: "file:docs/sub/b.md",
        sourcePath: "docs/sub/b.md",
        targetPath: "renamed/sub/b.md",
        remoteId: "docs/sub/b.md",
        size: 6,
        contentHash: "b".repeat(64),
      },
    ]);
  });
});

describe("文件夹改名快照的全局批次选择", () => {
  it("全部成员先过资格校验，再按稳定顺序取批次；未选中成员精确进 held 与 remaining", () => {
    const members = Array.from({ length: 5 }, (_, index) => snapshotMember(index));
    const scope = scopeFor("docs", "renamed", members);
    const actions = [3, 0, 4, 1, 2].map((index) =>
      moveRemote(
        members[index].sourcePath,
        members[index].targetPath,
        members[index].anchorId,
        members[index].remoteId,
      ));
    const selection = selectFolderMoveSnapshotIdentityActions(
      actions,
      [scope],
      () => true,
      2,
    );
    // 选中的是最小 sourcePath 的两个成员，但返回动作保持原相对顺序。
    expect(selection.actions.map((action) => action.fromPath)).toEqual([
      "docs/f0.md",
      "docs/f1.md",
    ]);
    expect([...selection.heldMemberPaths].sort()).toEqual([
      "docs/f2.md",
      "docs/f3.md",
      "docs/f4.md",
      "renamed/f2.md",
      "renamed/f3.md",
      "renamed/f4.md",
    ]);
    expect(selection.remainingMemberCounts.get("docs")).toBe(3);
    expect(selection.heldMemberPaths.has("docs/f2.md")).toBe(true);
    expect(selection.heldMemberPaths.has("renamed/f2.md")).toBe(true);
    expect(selection.heldMemberPaths.has("docs/f0.md")).toBe(false);
  });

  it("不再可移动的成员不占批次名额，也不进 held / remaining", () => {
    const members = Array.from({ length: 3 }, (_, index) => snapshotMember(index));
    const scope = scopeFor("docs", "renamed", members);
    const actions = members.map((entry) =>
      moveRemote(entry.sourcePath, entry.targetPath, entry.anchorId, entry.remoteId));
    const selection = selectFolderMoveSnapshotIdentityActions(
      actions,
      [scope],
      (entry) => entry.anchorId !== "file:docs/f1.md",
      1,
    );
    expect(selection.actions.map((action) => action.fromPath)).toEqual([
      "docs/f0.md",
    ]);
    // f1 已不可移动（改版/占位等）：不 held，交给普通同步；名额不会让它顶掉 f0。
    expect(selection.heldMemberPaths.has("docs/f1.md")).toBe(false);
    expect(selection.heldMemberPaths.has("renamed/f1.md")).toBe(false);
    expect(selection.heldMemberPaths.has("docs/f2.md")).toBe(true);
    expect(selection.remainingMemberCounts.get("docs")).toBe(1);
  });

  it("多个改名共享同一个全局批次上限，未选中的只来自后一个根", () => {
    const docsMembers = Array.from({ length: 3 }, (_, index) =>
      snapshotMember(index, "docs", "docs-renamed"));
    const notesMembers = Array.from({ length: 3 }, (_, index) =>
      snapshotMember(index, "notes", "notes-renamed"));
    const scopes = [
      scopeFor("notes", "notes-renamed", notesMembers),
      scopeFor("docs", "docs-renamed", docsMembers),
    ];
    const actions = [...notesMembers, ...docsMembers].map((entry) =>
      moveRemote(entry.sourcePath, entry.targetPath, entry.anchorId, entry.remoteId));
    const selection = selectFolderMoveSnapshotIdentityActions(
      actions,
      scopes,
      () => true,
      4,
    );
    expect(selection.actions).toHaveLength(4);
    expect(selection.actions.map((action) => action.fromPath)).toEqual(
      expect.arrayContaining([
        "docs/f0.md",
        "docs/f1.md",
        "docs/f2.md",
        "notes/f0.md",
      ]),
    );
    expect(selection.actions.map((action) => action.fromPath)).not.toContain(
      "notes/f1.md",
    );
    expect([...selection.heldMemberPaths].sort()).toEqual([
      "notes-renamed/f1.md",
      "notes-renamed/f2.md",
      "notes/f1.md",
      "notes/f2.md",
    ]);
    expect(selection.remainingMemberCounts.get("docs")).toBeUndefined();
    expect(selection.remainingMemberCounts.get("notes")).toBe(2);
  });

  it("blockedRoots 整个根全部 held/remaining 且不占全局名额，其他根照常选满", () => {
    const docsMembers = Array.from({ length: 3 }, (_, index) =>
      snapshotMember(index, "docs", "docs-renamed"));
    const notesMembers = Array.from({ length: 3 }, (_, index) =>
      snapshotMember(index, "notes", "notes-renamed"));
    const actions = [...docsMembers, ...notesMembers].map((entry) =>
      moveRemote(entry.sourcePath, entry.targetPath, entry.anchorId, entry.remoteId));
    const selection = selectFolderMoveSnapshotIdentityActions(
      actions,
      [
        scopeFor("docs", "docs-renamed", docsMembers),
        scopeFor("notes", "notes-renamed", notesMembers),
      ],
      () => true,
      2,
      new Set(["docs"]),
    );
    // docs 虽排在前面且被阻断，但不消耗 2 个全局名额；notes 仍取满 2 个。
    expect(selection.actions.map((action) => action.fromPath)).toEqual([
      "notes/f0.md",
      "notes/f1.md",
    ]);
    expect([...selection.heldMemberPaths].sort()).toEqual([
      "docs-renamed/f0.md",
      "docs-renamed/f1.md",
      "docs-renamed/f2.md",
      "docs/f0.md",
      "docs/f1.md",
      "docs/f2.md",
      "notes-renamed/f2.md",
      "notes/f2.md",
    ]);
    expect(selection.remainingMemberCounts.get("docs")).toBe(3);
    expect(selection.remainingMemberCounts.get("notes")).toBe(1);
  });

  it("blocked 根即使没有 move action（目标父夹缺失）也按可移动成员完整 held/remaining", () => {
    const members = Array.from({ length: 2 }, (_, index) =>
      snapshotMember(index, "docs", "docs-renamed"));
    const selection = selectFolderMoveSnapshotIdentityActions(
      [],
      [scopeFor("docs", "docs-renamed", members)],
      () => true,
      32,
      new Set(["docs"]),
    );
    expect(selection.actions).toEqual([]);
    expect([...selection.heldMemberPaths].sort()).toEqual([
      "docs-renamed/f0.md",
      "docs-renamed/f1.md",
      "docs/f0.md",
      "docs/f1.md",
    ]);
    expect(selection.remainingMemberCounts.get("docs")).toBe(2);
  });
});
