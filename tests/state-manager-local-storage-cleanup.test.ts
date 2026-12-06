import { describe, expect, it, vi } from "vitest";
import { StateManager } from "../src/sync/state-manager";
import { ANCESTOR_HISTORY_RETENTION_MS } from "../src/sync/state-envelope-v2";
import {
  envelope,
  hashA,
  hashB,
  makeHarness,
  paths,
  scope,
} from "./helpers/state-manager-v2-harness";

const DAY = 24 * 60 * 60 * 1000;

function installStat(harness: ReturnType<typeof makeHarness>, now: number) {
  const mtimes = new Map<string, number>();
  const stat = vi.fn(async (path: string) => {
    if (!harness.files.has(path)) return null;
    return {
      type: "file" as const,
      ctime: mtimes.get(path) ?? now,
      mtime: mtimes.get(path) ?? now,
      size: new TextEncoder().encode(harness.files.get(path) ?? "").byteLength,
    };
  });
  (harness.rawAdapter as unknown as { stat: typeof stat }).stat = stat;
  return {
    stat,
    setMtime(path: string, mtime: number) {
      mtimes.set(path, mtime);
    },
  };
}

describe("StateManager local storage cleanup", () => {
  it("sweeps old unreachable ancestors on a healthy round and keeps the current one", async () => {
    const now = Date.now();
    const committed = envelope(3);
    committed.anchors.byAnchorId["file:file-a"]!.ancestorHash = hashA;
    const harness = makeHarness({ committed });
    const stats = installStat(harness, now);
    harness.folders.add(paths.ancestorsV2Dir);
    const reachablePath = `${paths.ancestorsV2Dir}/${hashA}.txt`;
    const orphanPath = `${paths.ancestorsV2Dir}/${hashB}.txt`;
    harness.files.set(reachablePath, "reachable");
    harness.files.set(orphanPath, "orphan");
    stats.setMtime(reachablePath, now - 8 * DAY);
    stats.setMtime(orphanPath, now - 8 * DAY);

    const state = new StateManager(harness.plugin);
    await state.load();
    await state.runLocalStorageCleanup("healthy");

    expect(harness.files.has(reachablePath)).toBe(true);
    expect(harness.files.has(orphanPath)).toBe(false);
    expect(harness.files.has(paths.ancestorManifestV2File)).toBe(false);
  });

  it("protects recent local-history baselines and drops expired ones", async () => {
    const now = Date.now();
    const committed = envelope(3);
    const anchor = committed.anchors.byAnchorId["file:file-a"]!;
    anchor.ancestorHash = hashA;
    const historyHash = hashB;
    const expiredHash = "c".repeat(64);
    anchor.previousAncestorHashes = [
      {
        hash: historyHash,
        size: 1,
        at: now - (ANCESTOR_HISTORY_RETENTION_MS - DAY),
      },
      {
        hash: expiredHash,
        size: 1,
        at: now - (ANCESTOR_HISTORY_RETENTION_MS + DAY),
      },
    ];
    const harness = makeHarness({ committed });
    const stats = installStat(harness, now);
    harness.folders.add(paths.ancestorsV2Dir);
    const currentPath = `${paths.ancestorsV2Dir}/${hashA}.txt`;
    const historyPath = `${paths.ancestorsV2Dir}/${historyHash}.txt`;
    const expiredPath = `${paths.ancestorsV2Dir}/${expiredHash}.txt`;
    harness.files.set(currentPath, "current");
    harness.files.set(historyPath, "history");
    harness.files.set(expiredPath, "expired");
    for (const path of [currentPath, historyPath, expiredPath]) {
      stats.setMtime(path, now - 8 * DAY);
    }

    const state = new StateManager(harness.plugin);
    await state.load();
    await state.runLocalStorageCleanup("healthy");

    expect(harness.files.has(currentPath)).toBe(true);
    expect(harness.files.has(historyPath)).toBe(true);
    expect(harness.files.has(expiredPath)).toBe(false);
  });

  it("keeps an old orphan on startup because ancestors are healthy-round only", async () => {
    const now = Date.now();
    const harness = makeHarness({ committed: envelope(3) });
    const stats = installStat(harness, now);
    harness.folders.add(paths.ancestorsV2Dir);
    const orphanPath = `${paths.ancestorsV2Dir}/${hashB}.txt`;
    harness.files.set(orphanPath, "orphan");
    stats.setMtime(orphanPath, now - 8 * DAY);

    const state = new StateManager(harness.plugin);
    await state.load();
    await state.runLocalStorageCleanup("startup");

    expect(harness.files.has(orphanPath)).toBe(true);
  });

  it("skips the ancestor sweep while a mutation ledger entry is pending", async () => {
    const now = Date.now();
    const committed = envelope(3);
    committed.anchors.byAnchorId["file:file-a"]!.ancestorHash = hashA;
    const harness = makeHarness({
      committed,
      pluginData: {
        "easy-sync-v2-mutation-ledger": [{
          intent: {
            version: 1,
            operationId: "pending",
            planRevision: 1,
            scope,
            action: "upload",
            path: "Notes/a.md",
            expectedLocal: { exists: true, hash: hashA, size: 1 },
            expectedRemote: { exists: false },
            createdAt: now,
          },
          receipt: null,
        }],
      },
    });
    const stats = installStat(harness, now);
    harness.folders.add(paths.ancestorsV2Dir);
    const orphanPath = `${paths.ancestorsV2Dir}/${hashB}.txt`;
    harness.files.set(orphanPath, "orphan");
    stats.setMtime(orphanPath, now - 8 * DAY);

    const state = new StateManager(harness.plugin);
    await state.load();
    await state.runLocalStorageCleanup("healthy");

    expect(harness.files.has(orphanPath)).toBe(true);
  });

  it("never lets a cleanup failure escape the healthy round", async () => {
    const now = Date.now();
    const harness = makeHarness({ committed: envelope(3) });
    const stats = installStat(harness, now);
    harness.folders.add(paths.ancestorsV2Dir);
    harness.files.set(`${paths.ancestorsV2Dir}/${hashB}.txt`, "orphan");
    stats.setMtime(`${paths.ancestorsV2Dir}/${hashB}.txt`, now - 8 * DAY);
    const failingList = vi.fn(async () => {
      throw new Error("adapter broken");
    });
    harness.rawAdapter.list = failingList;

    const state = new StateManager(harness.plugin);
    await state.load();

    await expect(state.noteHealthySync()).resolves.toBeUndefined();
  });
});
