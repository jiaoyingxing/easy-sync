/**
 * W4 集成：WebDAV V2 损坏状态恢复走「两次完整扫描」而不是硬等 deltaLink
 * （2026-11-29）。
 *
 * 旧行为：恢复路径要求首扫返回 `deltaLink`，WebDAV 永远没有，直接
 * `v2StateLoadBlocked`；即使有 cursor 也只会 `getDeltaByFolderId`（只列直接
 * 子项）。本用例在真实 StateManager/SyncExecutor 上：
 * 1. 先跑通一次基线同步并提交 V2；
 * 2. 损坏 V2 的 anchor 后重启 → 得到损坏恢复证据；
 * 3. 以 `recoverV2CorruptState` 跑一轮 → 恢复路径应调用两次 `fullScan`
 *    （首扫＋稳定性复扫），并进入审阅，而不是在缺少 deltaLink 处停住。
 */
import { describe, expect, it } from "vitest";
import {
  createWebDavColdStartHarness,
  WEBDAV_COLD_START_PATHS,
} from "./helpers/webdav-cold-start-harness";

describe("WebDAV V2 恢复：无 cursor 时用两次完整扫描", () => {
  it("损坏 V2 anchor 后恢复进入审阅，且首扫与稳定性复扫都是 fullScan", async () => {
    const harness = await createWebDavColdStartHarness();
    try {
      expect((await harness.runRound("manual")).message)
        .toBe("result.pausedForReview");
      const baseline = await harness.confirmRound(
        harness.state.planReviewAuthorization!,
      );
      expect(baseline).toMatchObject({ success: true, errors: 0 });

      const raw = harness.files.get(WEBDAV_COLD_START_PATHS.stateV2File);
      expect(raw).toBeDefined();
      const corrupt = JSON.parse(raw!) as {
        anchors: { byAnchorId: Record<string, { anchorId: string }> };
      };
      const anchor = Object.values(corrupt.anchors.byAnchorId)[0];
      expect(anchor).toBeDefined();
      anchor!.anchorId = "wrong-anchor";
      harness.files.set(
        WEBDAV_COLD_START_PATHS.stateV2File,
        JSON.stringify(corrupt),
      );

      const restarted = await harness.restart();
      try {
        expect(restarted.state.hasV2StateLoadRecoveryBlock).toBe(true);
        const recoveryCallsBefore = restarted.providerCalls.length;
        const result = await restarted.runRound(
          "manual",
          {},
          false,
          undefined,
          { recoverV2CorruptState: true },
        );

        const recoveryCalls = restarted.providerCalls
          .slice(recoveryCallsBefore)
          .filter((call) => call.method === "fullScan");
        expect(recoveryCalls.length).toBeGreaterThanOrEqual(2);
        expect(result.message).toBe("result.pausedForReview");
        expect(result.message).not.toBe("result.v2StateLoadBlocked");
      } finally {
        await restarted.closeState();
        await restarted.dispose();
      }
    } finally {
      await harness.closeState();
      await harness.dispose();
    }
  }, 180_000);
});
