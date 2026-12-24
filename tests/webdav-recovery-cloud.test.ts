/**
 * W5：WebDAV 找回云适配器（2026-11-29）。
 *
 * 标准 WebDAV 没有版本历史与回收站：版本列表必须为空，版本内容与回收站
 * 恢复必须抛中性 `capability-missing`，不能让找回弹框以为云端还有东西可读。
 */
import { describe, expect, it } from "vitest";
import { createWebDavRecoveryCloud } from "../src/cloud/webdav-recovery-cloud";
import { RemoteError, RemoteErrorType } from "../src/remote/errors";

describe("WebDAV 找回云适配器", () => {
  it("版本列表恒为空", async () => {
    const cloud = createWebDavRecoveryCloud();
    await expect(cloud.listRemoteItemVersionsById("note.md")).resolves.toEqual([]);
  });

  it("版本内容按 capability-missing 失败", async () => {
    const cloud = createWebDavRecoveryCloud();
    const error = await cloud.downloadDriveItemVersionContent({
      driveItemId: "note.md",
      versionId: "v1",
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RemoteError);
    expect((error as RemoteError).type).toBe(RemoteErrorType.Unknown);
    expect((error as RemoteError).graphCode).toBe("capability-missing");
  });

  it("回收站恢复按 capability-missing 失败", async () => {
    const cloud = createWebDavRecoveryCloud();
    const error = await cloud.restoreDeletedRemoteItemById("note.md")
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RemoteError);
    expect((error as RemoteError).graphCode).toBe("capability-missing");
  });
});
