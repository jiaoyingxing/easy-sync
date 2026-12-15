import "fake-indexeddb/auto";

import { beforeEach, describe, expect, it, vi } from "vitest";
import { StateManager } from "../src/sync/state-manager";
import {
  emptyCloudOnlyRecordsV1,
  readCloudOnlyRecordsV1,
  upsertCloudOnlyEntryV1,
  type CloudOnlyEntryV1,
} from "../src/sync/cloud-only-records";
import { makeHarness, paths, scope } from "./helpers/state-manager-v2-harness";

/**
 * 「仅云端」记录在 StateManager 里的三态与持久化。
 *
 * 三种结果的差别是整个安全故事的支点：
 *   records       → 规划层可以按路径抑制决策；
 *   never-seen    → 从没用过本功能，普通语义成立；
 *   corrupt       → 载体存在过却读不出来，或用过而记录空了 ⇒ 本轮禁止一切云端删除。
 */

function entry(path: string, overrides: Partial<CloudOnlyEntryV1> = {}): CloudOnlyEntryV1 {
  return {
    version: 1,
    remoteId: `id-${path}`,
    path,
    size: 10,
    eTag: "e1",
    recordedAt: 1,
    lastRemoteSeenAt: 1,
    source: "evicted",
    ...overrides,
  };
}

function family(...paths_: string[]) {
  let current = emptyCloudOnlyRecordsV1(scope);
  for (const path of paths_) {
    current = upsertCloudOnlyEntryV1(current, entry(path))!;
  }
  return current;
}

const sidecarFile = paths.cloudOnlyRecordsFile;

describe("StateManager cloud-only records", () => {
  let harness: ReturnType<typeof makeHarness>;

  beforeEach(() => {
    harness = makeHarness();
  });

  it("reports never-seen when no carrier exists and the mirror says nothing", async () => {
    const state = new StateManager(harness.plugin);
    await state.load();

    expect(state.cloudOnlyRecords).toBeNull();
    expect(state.cloudOnlyRecordsNeverSeen).toBe(true);
    expect(state.cloudOnlyRecordsCorrupt).toBe(false);
    expect(state.cloudOnlyPaths).toEqual([]);
  });

  it("loads records from the sidecar and exposes both key sets", async () => {
    harness.files.set(
      sidecarFile,
      JSON.stringify(family("attachments/a.pdf")),
    );
    const state = new StateManager(harness.plugin);
    await state.load();

    expect(state.cloudOnlyRecordsCorrupt).toBe(false);
    expect(state.cloudOnlyPaths).toEqual(["attachments/a.pdf"]);
    expect(state.cloudOnlyRemoteIds).toEqual(["id-attachments/a.pdf"]);
  });

  it("prefers the sidecar over a stale mirror", async () => {
    harness.files.set(
      sidecarFile,
      JSON.stringify(family("sidecar.pdf")),
    );
    harness.pluginData["easy-sync-cloud-only-records"] = family("mirror.pdf");

    const state = new StateManager(harness.plugin);
    await state.load();

    expect(state.cloudOnlyPaths).toEqual(["sidecar.pdf"]);
  });

  it("marks the session corrupt when a carrier exists but cannot be read", async () => {
    harness.files.set(sidecarFile, "{ not json");
    const state = new StateManager(harness.plugin);
    await state.load();

    expect(state.cloudOnlyRecordsCorrupt).toBe(true);
    expect(state.cloudOnlyRecordsNeverSeen).toBe(false);
    // The unsafe half must stay empty: the planner cannot name what it lost.
    expect(state.cloudOnlyPaths).toEqual([]);
  });

  it("marks the session corrupt when the feature was used and the records are gone", async () => {
    // This is the reinstall / cleared-data shape: the mirror remembers that
    // releases happened, but there is no list left to explain any absence.
    const used = family("gone.pdf");
    harness.pluginData["easy-sync-cloud-only-records"] = {
      ...used,
      entries: [],
    };

    const state = new StateManager(harness.plugin);
    await state.load();

    expect(state.cloudOnlyRecordsCorrupt).toBe(true);
    expect(state.cloudOnlyPaths).toEqual([]);
  });

  it("adopts the mirror and republishes the sidecar when only the mirror survived", async () => {
    harness.pluginData["easy-sync-cloud-only-records"] = family("mirror.pdf");

    const state = new StateManager(harness.plugin);
    await state.load();

    expect(state.cloudOnlyPaths).toEqual(["mirror.pdf"]);
    expect(harness.files.has(sidecarFile)).toBe(true);
  });

  it("treats records from another cloud as suspicious, not as facts", async () => {
    harness.files.set(
      sidecarFile,
      JSON.stringify(family("other-cloud.pdf")),
    );
    const state = new StateManager(harness.plugin);
    // Load under a different account than the records were written for.
    await state.load();
    const foreign = {
      ...family("other-cloud.pdf"),
      scope: { ...scope, accountId: "another-account" },
    };
    harness.files.set(sidecarFile, JSON.stringify(foreign));
    await state.load();

    expect(state.cloudOnlyPaths).toEqual([]);
    expect(state.cloudOnlyRecordsCorrupt).toBe(true);
  });

  it("persists a new release to the sidecar and the mirror", async () => {
    const state = new StateManager(harness.plugin);
    await state.load();

    await state.recordCloudOnlyFile(entry("new.pdf"));

    expect(state.cloudOnlyPaths).toEqual(["new.pdf"]);
    expect(JSON.parse(harness.files.get(sidecarFile)!).entries).toHaveLength(1);
    expect(
      (harness.pluginData["easy-sync-cloud-only-records"] as { entries: unknown[] })
        .entries,
    ).toHaveLength(1);
  });

  it("persists a folder batch in one family generation", async () => {
    const state = new StateManager(harness.plugin);
    await state.load();

    await state.recordCloudOnlyFiles([
      entry("attachments/a.png"),
      entry("attachments/b.png"),
    ]);

    expect(state.cloudOnlyPaths).toEqual([
      "attachments/a.png",
      "attachments/b.png",
    ]);
    expect(state.cloudOnlyRecords?.revision).toBe(1);
  });

  it("refuses to record while the session is corrupt", async () => {
    // A corrupt family cannot be extended safely: the write would replace an
    // unreadable file with a family that silently omits its lost entries.
    harness.files.set(sidecarFile, "broken");
    const state = new StateManager(harness.plugin);
    await state.load();

    await expect(state.recordCloudOnlyFile(entry("new.pdf")))
      .rejects.toThrow(/unreadable/);
  });

  it("removes records by path and by identity", async () => {
    const state = new StateManager(harness.plugin);
    await state.load();
    await state.recordCloudOnlyFile(entry("a.pdf"));
    await state.recordCloudOnlyFile(entry("b.pdf"));

    await state.removeCloudOnlyFiles(["a.pdf"]);
    expect(state.cloudOnlyPaths).toEqual(["b.pdf"]);

    await state.removeCloudOnlyFilesByRemoteId(["id-b.pdf"]);
    expect(state.cloudOnlyPaths).toEqual([]);
  });

  it("never lifts the suppression while a fetch is in flight", async () => {
    // 2026-12-01 data loss. The old code expressed "fetch this back" by
    // REMOVING the path from `cloudOnlyPaths`; the planner then saw
    // (no local, remote, base), which is the shape of a local deletion, and
    // deleted the cloud copy of a file the user was downloading.
    //
    // Fetching is now a side action that never reaches the planner, so the
    // suppression must be continuous: before, during and after the attempt.
    const state = new StateManager(harness.plugin);
    await state.load();
    await state.recordCloudOnlyFile(entry("fetch-me.pdf"));
    expect(state.cloudOnlyPaths).toEqual(["fetch-me.pdf"]);

    state.beginCloudOnlyHydration("fetch-me.pdf");
    expect(state.isCloudOnlyHydrating("fetch-me.pdf")).toBe(true);
    // Suppression stays on — the local absence is still intentional.
    expect(state.cloudOnlyPaths).toEqual(["fetch-me.pdf"]);
    expect(state.cloudOnlyRemoteIds).toEqual(["id-fetch-me.pdf"]);

    // A failed fetch keeps the record.
    await state.finishCloudOnlyHydration("fetch-me.pdf", false);
    expect(state.cloudOnlyPaths).toEqual(["fetch-me.pdf"]);

    // A successful fetch retires the record (the caller only passes `true`
    // after the bytes are on disk).
    state.beginCloudOnlyHydration("fetch-me.pdf");
    await state.finishCloudOnlyHydration("fetch-me.pdf", true);
    expect(state.cloudOnlyPaths).toEqual([]);
  });

  it("keeps the family through a reset", async () => {
    const state = new StateManager(harness.plugin);
    await state.load();
    await state.recordCloudOnlyFile(entry("survives.pdf"));

    await state.reset();

    expect(state.cloudOnlyPaths).toEqual(["survives.pdf"]);
    expect(harness.files.has(sidecarFile)).toBe(true);
  });
});

describe("StateManager cloud-only reconciliation", () => {
  let harness: ReturnType<typeof makeHarness>;

  beforeEach(() => {
    harness = makeHarness();
  });

  function remote(
    path: string,
    overrides: Partial<{
      driveId: string;
      size: number;
      eTag: string;
      cTag: string;
    }> = {},
  ) {
    return {
      path,
      driveId: "id-a",
      parentId: "root",
      size: 10,
      mtime: 1,
      eTag: "e1",
      cTag: "",
      ...overrides,
    };
  }

  function withRemotes(
    state: StateManager,
    rows: ReturnType<typeof remote>[],
  ): void {
    Object.defineProperty(state, "remoteSnapshot", {
      configurable: true,
      get: () => rows,
    });
  }

  it("follows a cloud rename and refreshes the stored facts", async () => {
    const state = new StateManager(harness.plugin);
    await state.load();
    await state.recordCloudOnlyFile(entry("old/report.pdf"));
    withRemotes(state, [
      remote("new/report.pdf", { driveId: "id-old/report.pdf", size: 12, eTag: "e2", cTag: "c2" }),
    ]);

    const changed = await state.reconcileCloudOnlyRecords(() => false);

    expect(changed).toBe(true);
    expect(state.cloudOnlyPaths).toEqual(["new/report.pdf"]);
    const saved = JSON.parse(harness.files.get(sidecarFile)!) as {
      entries: Array<{ path: string; size: number; eTag: string; cTag?: string }>;
    };
    expect(saved.entries).toEqual([
      expect.objectContaining({
        path: "new/report.pdf",
        size: 12,
        eTag: "e2",
        cTag: "c2",
      }),
    ]);
  });

  it("keeps the pre-release local time across a pure rename", async () => {
    // 改名/移动只换路径与 eTag；内容令牌没变，说明还是同一份内容，释放前
    // 本机时间仍然有效——列表不该因为云端改名就换位。
    const state = new StateManager(harness.plugin);
    await state.load();
    await state.recordCloudOnlyFile(
      entry("old/report.pdf", {
        cTag: "c1",
        localMtime: 1_700_000_000_000,
        localCtime: 1_690_000_000_000,
      }),
    );
    withRemotes(state, [
      remote("new/report.pdf", {
        driveId: "id-old/report.pdf",
        eTag: "e2",
        cTag: "c1",
      }),
    ]);

    await state.reconcileCloudOnlyRecords(() => false);

    const saved = JSON.parse(harness.files.get(sidecarFile)!) as {
      entries: Array<{ path: string; localMtime?: number; localCtime?: number }>;
    };
    expect(saved.entries).toEqual([
      expect.objectContaining({
        path: "new/report.pdf",
        localMtime: 1_700_000_000_000,
        localCtime: 1_690_000_000_000,
      }),
    ]);
  });

  it("drops the pre-release local time when the cloud content changed", async () => {
    // 别的设备真的改过文件：释放前本机时间不再描述这份内容，丢弃它，
    // 让列表按新的云端时间排位、取回按云端时间落盘。
    const state = new StateManager(harness.plugin);
    await state.load();
    await state.recordCloudOnlyFile(
      entry("report.pdf", {
        cTag: "c1",
        localMtime: 1_700_000_000_000,
        localCtime: 1_690_000_000_000,
      }),
    );
    withRemotes(state, [
      remote("report.pdf", { driveId: "id-report.pdf", cTag: "c2", eTag: "e2" }),
    ]);

    await state.reconcileCloudOnlyRecords(() => false);

    const saved = JSON.parse(harness.files.get(sidecarFile)!) as {
      entries: Array<{ path: string; localMtime?: number; localCtime?: number }>;
    };
    expect(saved.entries).toHaveLength(1);
    expect(saved.entries[0]?.path).toBe("report.pdf");
    expect(saved.entries[0]).not.toHaveProperty("localMtime");
    expect(saved.entries[0]).not.toHaveProperty("localCtime");
  });

  it("drops a record once the file is really back on disk", async () => {
    const state = new StateManager(harness.plugin);
    await state.load();
    await state.recordCloudOnlyFile(entry("restored.pdf"));
    withRemotes(state, [remote("restored.pdf")]);

    const changed = await state.reconcileCloudOnlyRecords(
      (path) => path === "restored.pdf",
    );

    expect(changed).toBe(true);
    expect(state.cloudOnlyPaths).toEqual([]);
    expect(JSON.parse(harness.files.get(sidecarFile)!).entries).toEqual([]);
  });

  it("keeps an in-flight folder-release record although the file is still here", async () => {
    // The batch writes every record before deleting. A round that finishes in
    // that window must not read "file still here" as "release abandoned": the
    // delete is about to land, and dropping the record would leave an
    // unexplained absence (the shape that deletes the cloud copy).
    const state = new StateManager(harness.plugin);
    await state.load();
    await state.recordCloudOnlyFile(entry("attachments/batch.png"));
    const releasing = new Set(["attachments/batch.png"]);

    expect(await state.reconcileCloudOnlyRecords(
      () => true,
      (path) => releasing.has(path),
    )).toBe(false);
    expect(state.cloudOnlyPaths).toEqual(["attachments/batch.png"]);

    releasing.clear();
    expect(await state.reconcileCloudOnlyRecords(() => true)).toBe(true);
    expect(state.cloudOnlyPaths).toEqual([]);
  });

  it("never drops a record whose cloud copy is merely absent", async () => {
    // Absence is the "cloud gone" state the user resolves explicitly; the
    // record is the only thing explaining it.
    const state = new StateManager(harness.plugin);
    await state.load();
    await state.recordCloudOnlyFile(entry("gone.pdf"));
    withRemotes(state, []);

    expect(await state.reconcileCloudOnlyRecords(() => false)).toBe(false);
    expect(state.cloudOnlyPaths).toEqual(["gone.pdf"]);
  });

  it("writes nothing when every record already matches the facts", async () => {
    const state = new StateManager(harness.plugin);
    await state.load();
    await state.recordCloudOnlyFile(entry("same.pdf"));
    withRemotes(state, [remote("same.pdf", { driveId: "id-same.pdf" })]);
    const replace = vi.spyOn(state, "replaceCloudOnlyRecords");

    expect(await state.reconcileCloudOnlyRecords(() => false)).toBe(false);
    expect(replace).not.toHaveBeenCalled();
  });

  it("leaves an unreadable family alone", async () => {
    harness.files.set(sidecarFile, "broken");
    const state = new StateManager(harness.plugin);
    await state.load();
    withRemotes(state, [remote("whatever.pdf")]);

    expect(await state.reconcileCloudOnlyRecords(() => true)).toBe(false);
  });
});

describe("cloud-only same-path replacement self-heal", () => {
  let harness: ReturnType<typeof makeHarness>;

  beforeEach(() => {
    harness = makeHarness();
  });

  function withRemotes(
    state: StateManager,
    rows: Array<Record<string, unknown>>,
    complete = true,
  ): void {
    Object.defineProperty(state, "remoteSnapshot", {
      configurable: true,
      get: () => rows,
    });
    Object.defineProperty(state, "hasCompleteRemoteFileIndex", {
      configurable: true,
      get: () => complete,
    });
  }

  it("retires the record when the old identity is gone and another object holds the path", async () => {
    // 旧记录挡着同路径的新文件：列表会用旧文件的大小与时间描述它。
    const state = new StateManager(harness.plugin);
    await state.load();
    await state.recordCloudOnlyFile(entry("attachments/report.pdf"));
    withRemotes(state, [
      {
        path: "attachments/report.pdf",
        driveId: "id-replacement",
        parentId: "root",
        size: 99,
        mtime: 5,
        eTag: "e9",
        cTag: "c9",
      },
    ]);

    const changed = await state.reconcileCloudOnlyRecords(() => false);

    expect(changed).toBe(true);
    expect(state.cloudOnlyPaths).toEqual([]);
  });

  it("keeps the record when the path is simply empty", async () => {
    // 云端只是「没有」：那是用户要显式处理的状态，删记录会删掉缺席的唯一解释。
    const state = new StateManager(harness.plugin);
    await state.load();
    await state.recordCloudOnlyFile(entry("attachments/report.pdf"));
    withRemotes(state, []);

    const changed = await state.reconcileCloudOnlyRecords(() => false);

    expect(changed).toBe(false);
    expect(state.cloudOnlyPaths).toEqual(["attachments/report.pdf"]);
  });

  it("keeps the record when the remote index is incomplete", async () => {
    // 残缺清单里「身份不在」什么也证明不了，同路径「空着」也可能只是没列到。
    const state = new StateManager(harness.plugin);
    await state.load();
    await state.recordCloudOnlyFile(entry("attachments/report.pdf"));
    withRemotes(state, [
      {
        path: "attachments/report.pdf",
        driveId: "id-replacement",
        parentId: "root",
        size: 99,
        mtime: 5,
        eTag: "e9",
        cTag: "c9",
      },
    ], false);

    const changed = await state.reconcileCloudOnlyRecords(() => false);

    expect(changed).toBe(false);
    expect(state.cloudOnlyPaths).toEqual(["attachments/report.pdf"]);
  });

  it("re-binds a same-path replacement when the content is provably the same", async () => {
    // 同路径文件夹被重新采纳后，云端对象换了 id 但字节没变：用户释放的仍是
    // 同一份内容，记录跟随新身份，下一轮不得把文件下载回来。
    const state = new StateManager(harness.plugin);
    await state.load();
    await state.recordCloudOnlyFile(entry("attachments/report.pdf", {
      sha256Hash: "h1",
      localMtime: 1_700_000_000_000,
      localCtime: 1_690_000_000_000,
    }));
    withRemotes(state, [
      {
        path: "attachments/report.pdf",
        driveId: "id-replacement",
        parentId: "root",
        size: 10,
        mtime: 5,
        eTag: "e9",
        cTag: "c9",
        sha256Hash: "h1",
      },
    ]);

    const changed = await state.reconcileCloudOnlyRecords(() => false);

    expect(changed).toBe(true);
    expect(state.cloudOnlyPaths).toEqual(["attachments/report.pdf"]);
    expect(state.cloudOnlyRecords!.entries).toEqual([
      expect.objectContaining({
        path: "attachments/report.pdf",
        remoteId: "id-replacement",
        eTag: "e9",
        cTag: "c9",
        sha256Hash: "h1",
        localMtime: 1_700_000_000_000,
        localCtime: 1_690_000_000_000,
      }),
    ]);
  });

  it("retires a same-path replacement whose content differs at the same size", async () => {
    // 同样大小但哈希不同＝另一个文件：旧记录退休，让新文件按普通规则同步。
    const state = new StateManager(harness.plugin);
    await state.load();
    await state.recordCloudOnlyFile(entry("attachments/report.pdf", {
      sha256Hash: "h1",
    }));
    withRemotes(state, [
      {
        path: "attachments/report.pdf",
        driveId: "id-replacement",
        parentId: "root",
        size: 10,
        mtime: 5,
        eTag: "e9",
        cTag: "c9",
        sha256Hash: "h2",
      },
    ]);

    const changed = await state.reconcileCloudOnlyRecords(() => false);

    expect(changed).toBe(true);
    expect(state.cloudOnlyPaths).toEqual([]);
  });

  it("retires a same-path replacement whose only matching evidence is eTag", async () => {
    // 跨对象 eTag 不是内容证明：同大小、同 eTag、但没有共享的强哈希或 cTag
    // 时按「不可证」退休，新对象交给普通同步，不能借旧记录永久隐藏。
    const state = new StateManager(harness.plugin);
    await state.load();
    await state.recordCloudOnlyFile(entry("attachments/report.pdf"));
    withRemotes(state, [
      {
        path: "attachments/report.pdf",
        driveId: "id-replacement",
        parentId: "root",
        size: 10,
        mtime: 5,
        eTag: "e1",
        cTag: "",
      },
    ]);

    const changed = await state.reconcileCloudOnlyRecords(() => false);

    expect(changed).toBe(true);
    expect(state.cloudOnlyPaths).toEqual([]);
  });

  it("retires when strong hashes differ even if the cTag matches", async () => {
    // 双方都有强哈希时以哈希为准；哈希不同就是另一个文件，cTag 相同不能翻案。
    const state = new StateManager(harness.plugin);
    await state.load();
    await state.recordCloudOnlyFile(entry("attachments/report.pdf", {
      sha256Hash: "h1",
      cTag: "c1",
    }));
    withRemotes(state, [
      {
        path: "attachments/report.pdf",
        driveId: "id-replacement",
        parentId: "root",
        size: 10,
        mtime: 5,
        eTag: "e9",
        cTag: "c1",
        sha256Hash: "h2",
      },
    ]);

    const changed = await state.reconcileCloudOnlyRecords(() => false);

    expect(changed).toBe(true);
    expect(state.cloudOnlyPaths).toEqual([]);
  });

  it("does not duplicate a path when another record already claims the occupant", async () => {
    // 同路径的新对象已经是另一条记录的云端身份：这条旧记录退休，另一条按
    // remoteId 跟随。若不拦，两条记录会得到同一路径，严格读会让整族不可读。
    const state = new StateManager(harness.plugin);
    await state.load();
    await state.recordCloudOnlyFile(entry("a/report.pdf", {
      remoteId: "id-a",
      sha256Hash: "h1",
    }));
    await state.recordCloudOnlyFile(entry("b/report.pdf", {
      remoteId: "id-b",
      sha256Hash: "h1",
    }));
    withRemotes(state, [
      {
        path: "a/report.pdf",
        driveId: "id-b",
        parentId: "root",
        size: 10,
        mtime: 5,
        eTag: "e9",
        cTag: "c9",
        sha256Hash: "h1",
      },
    ]);

    const changed = await state.reconcileCloudOnlyRecords(() => false);

    expect(changed).toBe(true);
    expect(state.cloudOnlyPaths).toEqual(["a/report.pdf"]);
    expect(state.cloudOnlyRecords!.entries).toHaveLength(1);
    expect(state.cloudOnlyRecords!.entries[0]).toMatchObject({
      path: "a/report.pdf",
      remoteId: "id-b",
    });
    // The family stays readable (the strict read rejects duplicate paths).
    expect(readCloudOnlyRecordsV1(state.cloudOnlyRecords)).not.toBeNull();
  });

  it("follows a renamed identity instead of retiring it", async () => {
    // 同一个对象只是改名：跟随，不退休。
    const state = new StateManager(harness.plugin);
    await state.load();
    await state.recordCloudOnlyFile(entry("old/report.pdf"));
    withRemotes(state, [
      {
        path: "new/report.pdf",
        driveId: "id-old/report.pdf",
        parentId: "root",
        size: 10,
        mtime: 1,
        eTag: "e1",
        cTag: "",
      },
    ]);

    await state.reconcileCloudOnlyRecords(() => false);

    expect(state.cloudOnlyPaths).toEqual(["new/report.pdf"]);
  });
});
