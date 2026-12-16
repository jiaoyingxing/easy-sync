import type { DriveItem, RemoteVaultScope } from "./types";

/**
 * Current cloud directory name for a name-bound client, or null when that
 * binding is absent or the directory has since been renamed. LAN control
 * signaling runs outside sync rounds; falling back to the local vault name
 * would let a stale name lazily create a second, empty vault directory and
 * block the real vault's rename.
 */
export async function confirmedStorageVaultName(
  scope: RemoteVaultScope | undefined,
  boundName: string | undefined,
  getDriveItemMetadataById: (id: string) => Promise<DriveItem | null>,
): Promise<string | null> {
  if (!scope || !boundName) return null;
  const live = await getDriveItemMetadataById(scope.vaultFolderId);
  if (
    !live
    || live.id !== scope.vaultFolderId
    || !live.folder
    || live.name !== boundName
  ) {
    return null;
  }
  return boundName;
}
