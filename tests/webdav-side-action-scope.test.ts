/**
 * 回归：WebDAV（路径身份）库上的冲突选择不能被「scope 不一致」挡回。
 *
 * 现场（2026-11-28 手机）：首轮同步后出现 `.obsidian/plugins/easy-sync/styles.css`
 * 冲突；点「保留云端」只得到「云端仓库身份已经变化，请重新同步并查看当前
 * 版本后再选择」，日志是 `side action preparation failed — phase=scopeValidation
 * — Reviewed action scope no longer matches the current Graph scope`。
 *
 * 病根：side action 准备期用 `initVaultScope` 的四元重建 `activeSyncScope`，
 * 而已提交的 WebDAV envelope 带 provider 字段（providerKind/endpointId/
 * rootPath/credentialBindingId）；直接 `sameSyncScope` 必然不等。其它重建路径
 * 都走 `mergeCommittedProviderScopeFields`，唯独这条漏了。
 */
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/crypto";
import {
  createWebDavColdStartHarness,
  WEBDAV_COLD_START_USER_PATH,
  WEBDAV_COLD_START_USER_TEXT,
} from "./helpers/webdav-cold-start-harness";

describe("WebDAV side action：冲突选择", () => {
  it("保留云端：scope 守卫放行并落盘远端内容", async () => {
    const harness = await createWebDavColdStartHarness({
      localFiles: { [WEBDAV_COLD_START_USER_PATH]: WEBDAV_COLD_START_USER_TEXT },
    });
    try {
      expect((await harness.runRound("manual")).message)
        .toBe("result.pausedForReview");
      const first = await harness.confirmRound(
        harness.state.planReviewAuthorization!,
      );
      expect(first).toMatchObject({ success: true, errors: 0 });

      // 两侧同时改：本机改成 local edit，另一台设备把远端改成 remote edit。
      const path = WEBDAV_COLD_START_USER_PATH;
      const localText = "local edit\n";
      harness.files.set(path, localText);
      const entry = (harness.localEntryState as Array<{
        path: string;
        size: number;
        hash: string;
      }>).find((candidate) => candidate.path === path);
      expect(entry).toBeDefined();
      const bytes = new TextEncoder().encode(localText);
      entry!.size = bytes.byteLength;
      entry!.hash = await sha256Hex(bytes.buffer);
      expect(
        await harness.putRemote(
          `${harness.fake.rootPath}/${path}`,
          "remote edit\n",
        ),
      ).toBeLessThan(300);

      const round = await harness.runRound("manual");
      expect(round.conflicts).toBe(1);
      expect(harness.state.pendingConflicts.map((item) => item.path))
        .toContain(path);

      await harness.executor.resolveConflictKeepRemote(path);
      expect(harness.files.get(path)).toBe("remote edit\n");
      expect(harness.state.pendingConflicts.map((item) => item.path))
        .not.toContain(path);
      expect(harness.diagErrors.join("\n")).not.toContain(
        "Reviewed action scope no longer matches",
      );
    } finally {
      await harness.closeState();
      await harness.dispose();
    }
  }, 120_000);
});
