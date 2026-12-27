/**
 * WebDAV 普通双边冲突「同时保留」：用真实 StateManager ＋ 真实 WebDavProvider
 * 走完整引擎链——建冲突 → `resolveConflictKeepBoth` → 原路径留本机版、同目录
 * 冲突副本落云端版、原路径上传本机版 → 下一轮把副本按普通新文件上传。
 *
 * WebDAV provider 不提供内容哈希（`sha256Hash` 缺省）：下载后的校验必须走
 * ETag ＋ size 的 provider 通用分支，而不是因为缺哈希而失败。
 */
import { Notice } from "obsidian";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/crypto";
import { I18n } from "../src/i18n";
import { localOnlyCopyPathV1 } from "../src/sync/local-only-copies";
import {
  createWebDavColdStartHarness,
  WEBDAV_COLD_START_USER_PATH,
} from "./helpers/webdav-cold-start-harness";

const PATH = WEBDAV_COLD_START_USER_PATH;
const BASE_TEXT = "base webdav conflict\n";
const LOCAL_TEXT = "local webdav edit\n";
const CLOUD_TEXT = "remote webdav edit\n";

function remotePath(
  harness: Awaited<ReturnType<typeof createWebDavColdStartHarness>>,
  path: string,
): string {
  return `${harness.fake.rootPath}/${path}`;
}

describe("WebDAV ordinary conflict keep both (real engine)", () => {
  it("keeps the local file at the path, writes the cloud version as a conflict copy, uploads the original, and syncs the copy next round", async () => {
    const harness = await createWebDavColdStartHarness({
      localFiles: { [PATH]: BASE_TEXT },
    });
    // 夹具的 `readBinary` 对缺失路径返回空 buffer；真实 Obsidian adapter 会
    // 抛错。`writeVaultCopy` 靠这个异常区分“候选名空闲”与“已有文件”，
    // 这里把缺失路径恢复为真实 adapter 语义，不改生产代码。
    const adapter = (harness.executor as unknown as {
      scanner: {
        vault: {
          adapter: {
            readBinary: (path: string) => Promise<ArrayBuffer>;
          };
        };
      };
    }).scanner.vault.adapter;
    const rawReadBinary = adapter.readBinary.bind(adapter);
    adapter.readBinary = async (path: string) => {
      if (!harness.files.has(path)) throw new Error(`missing ${path}`);
      return await rawReadBinary(path);
    };
    const i18n = new I18n("zh-cn");
    try {
      expect((await harness.runRound("manual")).message)
        .toBe("result.pausedForReview");
      const first = await harness.confirmRound(
        harness.state.planReviewAuthorization!,
      );
      expect(first).toMatchObject({ success: true, errors: 0 });
      expect(harness.remoteText(remotePath(harness, PATH))).toBe(BASE_TEXT);

      // 两侧同时改：本机改成 local edit，另一台设备把远端改成 remote edit。
      harness.files.set(PATH, LOCAL_TEXT);
      const localFact = harness.localEntryState.find(
        (candidate) => candidate.path === PATH,
      );
      expect(localFact).toBeDefined();
      const localBytes = new TextEncoder().encode(LOCAL_TEXT);
      localFact!.size = localBytes.byteLength;
      localFact!.hash = await sha256Hex(localBytes.buffer);
      expect(await harness.putRemote(
        remotePath(harness, PATH),
        CLOUD_TEXT,
      )).toBeLessThan(300);

      const conflictRound = await harness.runRound("manual");
      expect(conflictRound.conflicts).toBe(1);
      const pending = harness.state.pendingConflicts.find(
        (conflict) => conflict.path === PATH,
      );
      expect(pending?.local).toBeDefined();
      expect(pending?.remote).toBeDefined();
      // WebDAV 没有内容指纹：走的是 provider 通用 ETag＋size 校验分支。
      expect(pending!.remote!.sha256Hash).toBeUndefined();
      expect(pending!.remote!.eTag).toBeTruthy();
      expect(pending!.remote!.size).toBe(
        new TextEncoder().encode(CLOUD_TEXT).byteLength,
      );

      const copyLabel = i18n.t("syncView.conflict.cloudCopyLabel");
      expect(copyLabel).toBe("冲突副本");
      const copyPath = localOnlyCopyPathV1({
        path: PATH,
        label: copyLabel,
        changedAt: pending!.remote!.mtime,
      });
      expect(copyPath).toMatch(/^note（冲突副本 .+）\.md$/);
      expect(harness.files.has(copyPath)).toBe(false);
      expect(harness.remoteText(remotePath(harness, copyPath))).toBeNull();

      // 夹具构造 executor 时不传 i18n，`t()` 会回退成 key；真实运行由 main
      // 注入语言。这里在用户动作前补上当前中文 translator，让副本标签与
      // 结果提示走现役文案。
      (harness.executor as unknown as {
        t: (key: string, params?: Record<string, string | number>) => string;
      }).t = (key, params) => i18n.t(key, params);
      harness.resetProviderCalls();
      Notice.created.length = 0;
      await harness.executor.resolveConflictKeepBoth(PATH);

      // 1) 原路径保留本机版；同目录副本保存云端版。
      expect(harness.files.get(PATH)).toBe(LOCAL_TEXT);
      expect(harness.files.get(copyPath)).toBe(CLOUD_TEXT);
      // 2) 云端原路径已经被本机版覆盖；副本尚未上传（下一轮才走普通新文件）。
      expect(harness.remoteText(remotePath(harness, PATH))).toBe(LOCAL_TEXT);
      expect(harness.remoteText(remotePath(harness, copyPath))).toBeNull();
      // 3) 冲突行已清；结果提示是成功而不是未解决/失败。
      expect(harness.state.pendingConflicts.map((item) => item.path))
        .not.toContain(PATH);
      const noticeMessages = Notice.created.map((notice) =>
        String(notice.message));
      expect(noticeMessages.some((message) =>
        message.includes("已同时保留两份") && message.includes(copyPath)))
        .toBe(true);
      expect(noticeMessages.some((message) =>
        message.includes("未能同时保留两份") || message.includes("冲突尚未解决")))
        .toBe(false);
      expect(harness.diagErrors).toEqual([]);

      // 4) 顺序证据：先下载云端原件，再上传本机版覆盖原路径。
      const methods = harness.providerCalls.map((call) => call.method);
      const downloadIndex = methods.indexOf("downloadFile");
      const uploadIndex = methods.indexOf("uploadFile");
      expect(downloadIndex).toBeGreaterThanOrEqual(0);
      expect(uploadIndex).toBeGreaterThan(downloadIndex);
      expect(harness.providerCalls[downloadIndex].args[1]).toBe(PATH);
      expect(harness.providerCalls[uploadIndex].args[1]).toBe(PATH);

      // 5) 下一轮把冲突副本按普通新文件上传，原路径不再冲突。
      const nextRound = await harness.runRound("manual");
      expect(nextRound).toMatchObject({ success: true, errors: 0, conflicts: 0 });
      expect(nextRound.uploaded).toBeGreaterThanOrEqual(1);
      expect(harness.remoteText(remotePath(harness, copyPath))).toBe(CLOUD_TEXT);
      expect(harness.remoteText(remotePath(harness, PATH))).toBe(LOCAL_TEXT);
      expect(harness.files.get(PATH)).toBe(LOCAL_TEXT);
      expect(harness.files.get(copyPath)).toBe(CLOUD_TEXT);
      expect(harness.state.pendingConflicts).toEqual([]);

      // 6) 再一轮为空闲轮：副本与覆盖结果都已收敛。
      const idleRound = await harness.runRound("manual");
      expect(idleRound).toMatchObject({
        success: true,
        errors: 0,
        uploaded: 0,
        downloaded: 0,
        conflicts: 0,
      });
    } finally {
      await harness.closeState();
      await harness.dispose();
    }
  }, 120_000);
});
