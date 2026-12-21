import "fake-indexeddb/auto";

import { describe, expect, it } from "vitest";
import { StateManager } from "../src/sync/state-manager";
import { makeHarness, scope } from "./helpers/state-manager-v2-harness";

/**
 * 设备本地状态跨重载/重置的回归：F49/F56 的身份矛盾证明不能只活在单次
 * 会话里；reset 必须清掉尺寸跳过基准（旧持久化键不能借“未写入”留下）。
 */
describe("StateManager device-local state persistence fixes", () => {
  it("keeps remote-identity dispute proofs across reload", async () => {
    const harness = makeHarness();
    const first = new StateManager(harness.plugin);
    await first.load();
    const dispute = {
      scope,
      path: "Folder/claimable.md",
      expectedRemoteId: "old-id",
      observedRemoteId: "new-id",
    };
    await first.recordRemoteIdentityDispute(dispute);
    await first.recordRemoteIdentityDispute(dispute);

    const second = new StateManager(harness.plugin);
    await second.load();
    await expect(
      second.claimRemoteIdentityDisputesForSnapshot({ scope }),
    ).resolves.toEqual({ paths: ["Folder/claimable.md"] });

    // A later record must not overwrite the persisted family with one tuple.
    const other = {
      scope,
      path: "Other/claimable.md",
      expectedRemoteId: "old-other",
      observedRemoteId: "new-other",
    };
    await second.recordRemoteIdentityDispute(other);
    await second.recordRemoteIdentityDispute(other);

    const third = new StateManager(harness.plugin);
    await third.load();
    await expect(
      third.claimRemoteIdentityDisputesForSnapshot({ scope }),
    ).resolves.toEqual({ paths: ["Other/claimable.md"] });
  });

  it("clears the persisted size-exclusion baseline on reset", async () => {
    const harness = makeHarness();
    harness.pluginData["easy-sync-size-exclusion-baseline"] = [
      "large-video.mp4",
    ];
    const state = new StateManager(harness.plugin);
    await state.load();
    expect(state.getSizeExclusionBaseline()).toEqual(["large-video.mp4"]);

    await state.reset();

    expect(state.getSizeExclusionBaseline()).toEqual([]);
    const reloaded = new StateManager(harness.plugin);
    await reloaded.load();
    expect(reloaded.getSizeExclusionBaseline()).toEqual([]);
  });
});
