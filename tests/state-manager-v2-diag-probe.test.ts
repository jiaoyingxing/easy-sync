import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { StateManager } from "../src/sync/state-manager";
import {
  envelope,
  folder,
  hashA,
  hashB,
  makeHarness,
  remoteA,
  scope,
} from "./helpers/state-manager-v2-harness";

describe("StateManager diagnostics wiring (W4 probe)", () => {
  it("constructs the production store with the live plugin diagnostic logger", () => {
    // W4 2026-10-25: the probe reads this.plugin.diag. Tests may inject a
    // logger through the harness, so only the production construction site is
    // asserted here — a missing wiring made every state diagnostic silent.
    const source = readFileSync("src/main.ts", "utf8");
    // 生产构造点把 store 提成了具名常量（F1 账本目录要装动态 getter），
    // 这里钉的是同一份对象字面量，外加它确实被交给 StateManager。
    const start = source.indexOf("const stateStore: PluginDataStore = {");
    expect(start).toBeGreaterThan(0);
    expect(source).toContain("new StateManager(stateStore)");
    const opening = source.indexOf("{", start);
    let depth = 0;
    let end = -1;
    for (let index = opening; index < source.length; index++) {
      if (source[index] === "{") depth++;
      else if (source[index] === "}") {
        depth--;
        if (depth === 0) {
          end = index;
          break;
        }
      }
    }
    expect(end).toBeGreaterThan(opening);
    const store = source.slice(opening, end + 1);
    expect(store).toMatch(/diag:\s*\{/);
    expect(store).toContain("this.diag.warn");
    expect(store).toContain("this.diag.log");
    expect(store).toContain("this.diag.isEnabled");
  });

  it("logs canonicalization and commit cost only while the state category is enabled", async () => {
    const log = vi.fn();
    const enabled = { value: true };
    const harness = makeHarness({
      committed: envelope(),
      diag: {
        warn: vi.fn(),
        log,
        isEnabled: () => enabled.value,
      },
    });
    const state = new StateManager(harness.plugin);
    await state.load();
    log.mockClear();

    await state.updateBaseEntry({
      path: "Notes/a.md",
      hash: hashA,
      size: 11,
      eTag: "etag-a",
    });

    expect(log).toHaveBeenCalledTimes(1);
    const [category, message, detail] = log.mock.calls[0] as [
      string,
      string,
      {
        elapsedMs: number;
        totalMs: number;
        remoteItems: number;
        anchors: number;
      },
    ];
    expect(category).toBe("state");
    expect(message).toBe("V2 content-facts canonicalization");
    expect(detail.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(detail.totalMs).toBeGreaterThanOrEqual(detail.elapsedMs);
    expect(detail.remoteItems).toBe(2);
    expect(detail.anchors).toBe(1);

    enabled.value = false;
    log.mockClear();
    await state.updateBaseEntry({
      path: "Notes/a.md",
      hash: hashA,
      size: 12,
      eTag: "etag-a",
    });
    expect(log).not.toHaveBeenCalled();
  });

  it("skips the whole-envelope canonical comparison for remote-state commits", async () => {
    const log = vi.fn();
    const harness = makeHarness({
      committed: envelope(),
      diag: { warn: vi.fn(), log, isEnabled: () => true },
    });
    const state = new StateManager(harness.plugin);
    await state.load();
    const initialFactSeq =
      state.activeV2StorageAuthorityEvidence.contentFactCommitSeq;
    log.mockClear();

    // Cursor-only rotation keeps the same remote nodes and anchors.
    await state.setRemoteState([remoteA], "delta-2", scope, [folder]);
    let detail = log.mock.calls.at(-1)?.[2] as {
      elapsedMs: number;
      wholeEnvelopeComparisonSkipped: boolean;
    };
    expect(log.mock.calls.at(-1)?.[1]).toBe(
      "V2 content-facts canonicalization",
    );
    expect(detail.wholeEnvelopeComparisonSkipped).toBe(true);
    expect(state.activeV2StorageAuthorityEvidence.contentFactCommitSeq)
      .toBe(initialFactSeq);

    // A new remote node changes content facts without the canonical compare.
    await state.setRemoteState([
      remoteA,
      {
        ...remoteA,
        path: "Notes/b.md",
        driveId: "file-b",
        sha256Hash: hashB,
      },
    ], "delta-3", scope, [folder]);
    detail = log.mock.calls.at(-1)?.[2] as typeof detail;
    expect(detail.wholeEnvelopeComparisonSkipped).toBe(true);
    expect(state.activeV2StorageAuthorityEvidence.contentFactCommitSeq)
      .toBeGreaterThan(initialFactSeq);
  });
});
