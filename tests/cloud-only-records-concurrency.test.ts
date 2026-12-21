import "fake-indexeddb/auto";

import { describe, expect, it, vi } from "vitest";
import { StateManager } from "../src/sync/state-manager";
import {
  emptyCloudOnlyRecordsV1,
  upsertCloudOnlyEntryV1,
  type CloudOnlyEntryV1,
} from "../src/sync/cloud-only-records";
import { makeHarness, paths, scope } from "./helpers/state-manager-v2-harness";

/**
 * 仅云端记录族的并发回归。
 *
 * 释放、轮末对账与执行器清理共用同一个 StateManager；任何一次读改写
 * 若从过期快照出发，就会静默盖掉另一条已确认的释放记录，下一轮可能把
 * 该文件的云端副本当普通本地删除处理。三条形状都必须保留双方结果。
 */

const sidecarFile = paths.cloudOnlyRecordsFile;

function entry(path: string, remoteId = `id-${path}`): CloudOnlyEntryV1 {
  return {
    version: 1,
    remoteId,
    path,
    size: 10,
    eTag: "e1",
    recordedAt: 1,
    lastRemoteSeenAt: 1,
    source: "evicted",
  };
}

function family(...paths_: string[]) {
  let current = emptyCloudOnlyRecordsV1(scope);
  for (const path of paths_) {
    current = upsertCloudOnlyEntryV1(current, entry(path))!;
  }
  return current;
}

describe("StateManager cloud-only records concurrency", () => {
  it("keeps both entries when two releases record concurrently", async () => {
    const harness = makeHarness();
    const state = new StateManager(harness.plugin);
    await state.load();

    await Promise.all([
      state.recordCloudOnlyFile(entry("a.md")),
      state.recordCloudOnlyFile(entry("b.md")),
    ]);

    expect(state.cloudOnlyPaths).toEqual(["a.md", "b.md"]);
    const saved = JSON.parse(harness.files.get(sidecarFile)!) as {
      entries: Array<{ path: string }>;
    };
    expect(saved.entries.map((item) => item.path)).toEqual(["a.md", "b.md"]);
    expect(
      (harness.pluginData["easy-sync-cloud-only-records"] as {
        entries: Array<{ path: string }>;
      }).entries.map((item) => item.path),
    ).toEqual(["a.md", "b.md"]);
  });

  it("does not let a reconcile waiting on the deletion ledger overwrite a new release", async () => {
    const harness = makeHarness();
    const state = new StateManager(harness.plugin);
    await state.load();
    await state.recordCloudOnlyFile(entry("a.md", "id-a"));
    await state.recordCloudOnlyFile(entry("z.md", "id-z"));

    let releaseLedger!: () => void;
    const ledgerGate = new Promise<void>((resolve) => {
      releaseLedger = resolve;
    });
    const ledgerSpy = vi.spyOn(
      state as unknown as { ensureDeletionLedgerLoaded: () => Promise<void> },
      "ensureDeletionLedgerLoaded",
    ).mockImplementation(async () => {
      await ledgerGate;
    });
    Object.defineProperty(state, "remoteSnapshot", {
      configurable: true,
      get: () => [{
        path: "z-renamed.md",
        driveId: "id-z",
        parentId: "root",
        size: 10,
        mtime: 1,
        eTag: "e2",
        cTag: "",
      }],
    });

    const reconcilePromise = state.reconcileCloudOnlyRecords(() => false);
    await vi.waitFor(() => expect(ledgerSpy).toHaveBeenCalled());
    const recordPromise = state.recordCloudOnlyFile(entry("b.md", "id-b"));
    releaseLedger();

    await expect(reconcilePromise).resolves.toBe(true);
    await expect(recordPromise).resolves.toBeUndefined();

    expect(state.cloudOnlyPaths).toEqual(["a.md", "b.md", "z-renamed.md"]);
    const saved = JSON.parse(harness.files.get(sidecarFile)!) as {
      entries: Array<{ path: string }>;
    };
    expect(saved.entries.map((item) => item.path)).toEqual([
      "a.md",
      "b.md",
      "z-renamed.md",
    ]);
  });

  it("keeps a concurrent release when another task removes an earlier record", async () => {
    const harness = makeHarness();
    const state = new StateManager(harness.plugin);
    await state.load();
    await state.recordCloudOnlyFile(entry("a.md"));

    await Promise.all([
      state.removeCloudOnlyFiles(["a.md"]),
      state.recordCloudOnlyFile(entry("b.md")),
    ]);

    expect(state.cloudOnlyPaths).toEqual(["b.md"]);
    const saved = JSON.parse(harness.files.get(sidecarFile)!) as {
      entries: Array<{ path: string }>;
    };
    expect(saved.entries.map((item) => item.path)).toEqual(["b.md"]);
  });

  it("still reports a rejected queued write to its caller and serves later mutations", async () => {
    const harness = makeHarness();
    const state = new StateManager(harness.plugin);
    await state.load();

    await expect(
      state.recordCloudOnlyFiles([entry("a.md"), entry(".obsidian/app.json")]),
    ).rejects.toThrow(/rejected/);
    await expect(state.recordCloudOnlyFile(entry("b.md"))).resolves.toBeUndefined();

    expect(state.cloudOnlyPaths).toEqual(["b.md"]);
  });
});
