/**
 * Device-local persistence adapter for cloud repository-name confirmations.
 *
 * The key is intentionally not part of the cloud-book key list: this is one
 * device's observed canonical name/revision and one-shot notice memory.
 */

import type { VaultNameLocalStateStore } from "./vault-name-following";

const VAULT_NAME_FOLLOWING_STATE_KEY =
  "easy-sync-vault-name-following-v1";

export function createVaultNameLocalStateStore(
  readPluginData: () => Promise<Readonly<Record<string, unknown>> | null>,
  updatePluginData: (
    mutator: (data: Record<string, unknown>) => void,
  ) => Promise<void>,
): VaultNameLocalStateStore {
  return {
    read: async () => {
      const data = await readPluginData();
      return data?.[VAULT_NAME_FOLLOWING_STATE_KEY] ?? null;
    },
    write: async (state) => {
      await updatePluginData((data) => {
        data[VAULT_NAME_FOLLOWING_STATE_KEY] = state;
      });
    },
  };
}
