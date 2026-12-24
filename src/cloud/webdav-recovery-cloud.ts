/**
 * WebDAV 找回面的只读云适配器（W5，2026-11-29）。
 *
 * 标准 WebDAV 不提供版本历史与回收站（`versionHistory:false`／
 * `recycleBin:false`）。找回弹框仍要能显示本机留档与同步快照，所以这里给
 * 一个结构上满足恢复合同的云面：版本列表恒为空，版本内容与回收站恢复一律
 * 抛中性 `capability-missing`。它不是 provider，也不发任何网络请求。
 */
import type { DriveItemVersion } from "../sync/provider-types";
import { RemoteError, RemoteErrorType } from "../remote/errors";

interface WebDavRecoveryCloudV1 {
  listRemoteItemVersionsById(driveItemId: string): Promise<DriveItemVersion[]>;
  downloadDriveItemVersionContent(input: {
    driveItemId: string;
    versionId: string;
    downloadUrl?: string;
    size?: number;
  }): Promise<ArrayBuffer>;
  restoreDeletedRemoteItemById(driveItemId: string): Promise<void>;
}

export function createWebDavRecoveryCloud(): WebDavRecoveryCloudV1 {
  const unavailable = (capability: string): never => {
    throw new RemoteError(
      RemoteErrorType.Unknown,
      `WebDAV does not provide ${capability}`,
      0,
      null,
      "capability-missing",
    );
  };
  return {
    async listRemoteItemVersionsById(_driveItemId: string) {
      return [];
    },
    async downloadDriveItemVersionContent(_input) {
      return unavailable("version history");
    },
    async restoreDeletedRemoteItemById(_driveItemId: string) {
      return unavailable("a recycle bin");
    },
  };
}
