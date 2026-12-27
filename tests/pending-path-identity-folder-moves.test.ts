import { describe, expect, it } from "vitest";
import {
  createEmptyPendingPathIdentityFolderMoves,
  folderMovePacingBlockedRoots,
  nextFolderMoveBatchNotBefore,
  normalizePathIdentityFolderMoveNotBefore,
  normalizePendingPathIdentityFolderMoves,
  pendingPathIdentityFolderMoveKey,
  readPendingPathIdentityFolderMoves,
  resolveFolderMovePlanNotBefore,
  type PendingPathIdentityFolderMoveV1,
} from "../src/sync/pending-path-identity-folder-moves";

const scope = {
  accountId: "account-a",
  driveId: "https://webdav.test",
  vaultFolderId: "/",
  filesRootId: "/",
  providerKind: "webdav" as const,
  endpointId: "https://webdav.test",
  containerId: "",
  rootPath: "/vault",
  credentialBindingId: "account-a",
};

function move(
  sourcePath: string,
  targetPath: string,
  observedAt: number,
  scopeOverride: Partial<typeof scope> = {},
): PendingPathIdentityFolderMoveV1 {
  return {
    version: 1,
    scope: { ...scope, ...scopeOverride },
    sourcePath,
    targetPath,
    observedAt,
  };
}

function member(index: number, sourceRoot = "docs", targetRoot = "renamed") {
  const name = `f${String(index).padStart(3, "0")}.md`;
  return {
    anchorId: `file:${sourceRoot}/${name}`,
    sourcePath: `${sourceRoot}/${name}`,
    targetPath: `${targetRoot}/${name}`,
    remoteId: `${sourceRoot}/${name}`,
    size: index + 1,
    contentHash: "a".repeat(64),
  };
}

describe("路径身份文件夹改名续做记录", () => {
  it("读取无法识别的数据时返回 null，由调用方回落到空记忆", () => {
    expect(readPendingPathIdentityFolderMoves(null)).toBeNull();
    expect(readPendingPathIdentityFolderMoves({})).toBeNull();
    expect(readPendingPathIdentityFolderMoves({
      schemaVersion: 1,
      kind: "pending-path-identity-folder-moves",
      entries: [{ version: 1, scope: {}, sourcePath: "docs", targetPath: "renamed", observedAt: 1 }],
    })).toEqual(createEmptyPendingPathIdentityFolderMoves());
  });

  it("同一 scope 与源路径只保留最新记录，并丢弃非法路径", () => {
    const normalized = normalizePendingPathIdentityFolderMoves([
      move("docs", "renamed", 10),
      move("docs", "renamed-2", 20),
      move("", "renamed", 30),
      move("docs", "/absolute", 40),
      move("a/b", "c/d", 50),
    ]);
    expect(normalized.entries).toEqual([
      move("a/b", "c/d", 50),
      move("docs", "renamed-2", 20),
    ]);
  });

  it("不同 scope 的同一源路径互不覆盖", () => {
    const normalized = normalizePendingPathIdentityFolderMoves([
      move("docs", "renamed-a", 10),
      move("docs", "renamed-b", 20, { accountId: "account-b", credentialBindingId: "account-b" }),
    ]);
    expect(normalized.entries).toHaveLength(2);
    expect(normalized.entries.map((entry) => entry.targetPath).sort())
      .toEqual(["renamed-a", "renamed-b"]);
  });

  it("同一 endpoint 的根路径不同视为两个 scope", () => {
    const otherRoot = { ...scope, rootPath: "/other-vault" };
    expect(pendingPathIdentityFolderMoveKey(scope, "docs"))
      .not.toBe(pendingPathIdentityFolderMoveKey(otherRoot, "docs"));
    const normalized = normalizePendingPathIdentityFolderMoves([
      move("docs", "renamed-a", 10),
      move("docs", "renamed-b", 20, { rootPath: "/other-vault" }),
    ]);
    expect(normalized.entries).toHaveLength(2);
    expect(normalized.entries.map((entry) => entry.targetPath).sort())
      .toEqual(["renamed-a", "renamed-b"]);
  });

  it("超过上限时保留最新记录", () => {
    const entries = Array.from({ length: 60 }, (_, index) =>
      move(`folder-${index}`, `renamed-${index}`, index));
    const normalized = normalizePendingPathIdentityFolderMoves(entries);
    expect(normalized.entries).toHaveLength(50);
    expect(normalized.entries.some((entry) => entry.sourcePath === "folder-0"))
      .toBe(false);
    expect(normalized.entries.some((entry) => entry.sourcePath === "folder-59"))
      .toBe(true);
  });

  it("旧记录没有 members 仍可读取（legacy），新成员快照往返保留", () => {
    const legacy = readPendingPathIdentityFolderMoves({
      schemaVersion: 1,
      kind: "pending-path-identity-folder-moves",
      entries: [move("docs", "renamed", 10)],
    });
    expect(legacy?.entries).toHaveLength(1);
    expect(legacy?.entries[0].members).toBeUndefined();

    const member = {
      anchorId: "file:docs/a.md",
      sourcePath: "docs/a.md",
      targetPath: "renamed/a.md",
      remoteId: "docs/a.md",
      size: 5,
      contentHash: "a".repeat(64),
    };
    const withMembers = readPendingPathIdentityFolderMoves({
      schemaVersion: 1,
      kind: "pending-path-identity-folder-moves",
      entries: [{ ...move("docs", "renamed", 10), members: [member] }],
    });
    expect(withMembers?.entries).toEqual([
      { ...move("docs", "renamed", 10), members: [member] },
    ]);
  });

  it("空数组是合法快照（冻结空文件夹），与缺省 members 的 legacy 严格区分", () => {
    const parsed = readPendingPathIdentityFolderMoves({
      schemaVersion: 1,
      kind: "pending-path-identity-folder-moves",
      entries: [
        { ...move("empty", "renamed-empty", 10), members: [] },
        move("legacy", "renamed-legacy", 11),
      ],
    });
    expect(parsed?.entries).toEqual([
      { ...move("empty", "renamed-empty", 10), members: [] },
      move("legacy", "renamed-legacy", 11),
    ]);
    expect(parsed?.entries.find((entry) => entry.sourcePath === "empty")?.members)
      .toEqual([]);
    expect(parsed?.entries.find((entry) => entry.sourcePath === "legacy")?.members)
      .toBeUndefined();

    const normalized = normalizePendingPathIdentityFolderMoves([
      { ...move("empty", "renamed-empty", 10), members: [] },
      move("legacy", "renamed-legacy", 11),
    ]);
    expect(normalized.entries.find((entry) => entry.sourcePath === "empty")?.members)
      .toEqual([]);
    expect(normalized.entries.find((entry) => entry.sourcePath === "legacy")?.members)
      .toBeUndefined();
  });

  it("成员快照不再有 64 个上限：72 个成员完整往返并保留", () => {
    const members = Array.from({ length: 72 }, (_, index) => member(index));
    const parsed = readPendingPathIdentityFolderMoves({
      schemaVersion: 1,
      kind: "pending-path-identity-folder-moves",
      entries: [{ ...move("docs", "renamed", 10), members }],
    });
    expect(parsed?.entries).toHaveLength(1);
    expect(parsed?.entries[0].members).toEqual(members);

    const normalized = normalizePendingPathIdentityFolderMoves([
      { ...move("docs", "renamed", 10), members },
    ]);
    expect(normalized.entries[0].members).toHaveLength(72);
    expect(normalized.entries[0].members?.[0]).toEqual(members[0]);
    expect(normalized.entries[0].members?.[71]).toEqual(members[71]);
  });

  it("members 字段存在但非法时整条丢弃，不降级成 legacy", () => {
    const validMember = {
      anchorId: "file:docs/a.md",
      sourcePath: "docs/a.md",
      targetPath: "renamed/a.md",
      remoteId: "docs/a.md",
      size: 5,
      contentHash: "a".repeat(64),
    };
    const read = (members: unknown) => readPendingPathIdentityFolderMoves({
      schemaVersion: 1,
      kind: "pending-path-identity-folder-moves",
      entries: [{ ...move("docs", "renamed", 10), members }],
    });
    expect(read("not-an-array")).toEqual(createEmptyPendingPathIdentityFolderMoves());
    expect(read([{ ...validMember, sourcePath: "other/a.md" }]))
      .toEqual(createEmptyPendingPathIdentityFolderMoves());
    expect(read([{ ...validMember, contentHash: "" }]))
      .toEqual(createEmptyPendingPathIdentityFolderMoves());
    expect(read([validMember, validMember]))
      .toEqual(createEmptyPendingPathIdentityFolderMoves());
  });

  it("notBefore：缺省可立即续，合法值往返保留，非法值整条丢弃", () => {
    const legacy = readPendingPathIdentityFolderMoves({
      schemaVersion: 1,
      kind: "pending-path-identity-folder-moves",
      entries: [move("docs", "renamed", 10)],
    });
    expect(legacy?.entries[0].notBefore).toBeUndefined();

    const future = 1_900_000_000_000;
    const parsed = readPendingPathIdentityFolderMoves({
      schemaVersion: 1,
      kind: "pending-path-identity-folder-moves",
      entries: [{ ...move("docs", "renamed", 10), notBefore: future }],
    });
    expect(parsed?.entries[0].notBefore).toBe(future);
    const normalized = normalizePendingPathIdentityFolderMoves([
      { ...move("docs", "renamed", 10), notBefore: future },
    ]);
    expect(normalized.entries[0].notBefore).toBe(future);

    for (const notBefore of [
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "123",
      null,
    ]) {
      expect(readPendingPathIdentityFolderMoves({
        schemaVersion: 1,
        kind: "pending-path-identity-folder-moves",
        entries: [{ ...move("docs", "renamed", 10), notBefore }],
      })).toEqual(createEmptyPendingPathIdentityFolderMoves());
      expect(normalizePendingPathIdentityFolderMoves([
        { ...move("docs", "renamed", 10), notBefore } as unknown as
          PendingPathIdentityFolderMoveV1,
      ]).entries).toEqual([]);
    }
    expect(normalizePathIdentityFolderMoveNotBefore(null)).toBeNull();
    expect(normalizePathIdentityFolderMoveNotBefore(undefined)).toBeUndefined();
    expect(normalizePathIdentityFolderMoveNotBefore(0)).toBe(0);
  });

  it("通用等待规则：不设固定窗口；blocked 保留旧等待、归零清空、其余立即续做", () => {
    expect(nextFolderMoveBatchNotBefore({ remainingMemberCount: 0, blocked: false })).toBeNull();
    expect(nextFolderMoveBatchNotBefore({ remainingMemberCount: 5, blocked: false })).toBeNull();
    expect(nextFolderMoveBatchNotBefore({ remainingMemberCount: 500, blocked: false })).toBeNull();
    expect(nextFolderMoveBatchNotBefore({
      remainingMemberCount: 5,
      blocked: true,
      previousNotBefore: 300,
    })).toBe(300);
    expect(nextFolderMoveBatchNotBefore({
      remainingMemberCount: 3,
      blocked: true,
      previousNotBefore: 300,
    })).toBe(300);
    expect(nextFolderMoveBatchNotBefore({
      remainingMemberCount: 0,
      blocked: true,
      previousNotBefore: 300,
    })).toBe(300);
  });

  it("多根等待：blocked 根保留服务器反馈给出的旧等待；非 blocked 根清空，不再排新等待", () => {
    const now = 2_000_000;
    const pending = [
      { sourcePath: "alpha", notBefore: now - 1 },
      { sourcePath: "beta", notBefore: now + 10 },
      { sourcePath: "gamma" },
    ];
    expect([...folderMovePacingBlockedRoots(pending, now)]).toEqual(["beta"]);
    const next = resolveFolderMovePlanNotBefore({
      entries: [
        { sourcePath: "alpha" },
        { sourcePath: "beta" },
        { sourcePath: "gamma" },
        { sourcePath: "delta" },
        { sourcePath: "epsilon" },
      ],
      pending: [...pending, { sourcePath: "delta", notBefore: now + 20 }],
      remainingMemberCounts: new Map([
        ["alpha", 8],
        ["beta", 8],
        ["gamma", 5],
        ["delta", 2],
        ["epsilon", 0],
      ]),
      blockedRoots: new Set(["beta", "delta"]),
    });
    expect(next.get("alpha")).toBeNull();
    expect(next.get("beta")).toBe(now + 10);
    expect(next.get("gamma")).toBeNull();
    expect(next.get("delta")).toBe(now + 20);
    expect(next.get("epsilon")).toBeNull();
  });
});
