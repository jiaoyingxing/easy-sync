// F49 观测回流的状态记录单元钉：同一 (path, 期望 id, 实测 id) 元组按轮累加、只领一次
// 完整快照、过期与超量有界；作用域变化即丢弃（换账号/换库不沿用旧证据）。
import { describe, expect, it } from "vitest";
import {
  claimRemoteIdentityDisputesInStore,
  readRemoteIdentityDisputeStore,
  recordRemoteIdentityDisputeInStore,
  REMOTE_IDENTITY_DISPUTE_MAX_ENTRIES,
  REMOTE_IDENTITY_DISPUTE_TTL_MS,
  type RemoteIdentityDisputeStoreV1,
} from "../src/sync/remote-identity-disputes";

const scope = {
  accountId: "account",
  driveId: "drive",
  vaultFolderId: "vault",
  filesRootId: "root",
};
const now = 1_000_000;

function emptyStore(): RemoteIdentityDisputeStoreV1 {
  return { schemaVersion: 1, scope, entries: [] };
}

function record(
  store: RemoteIdentityDisputeStoreV1,
  path: string,
  expectedRemoteId: string,
  observedRemoteId: string | null,
  at = now,
): RemoteIdentityDisputeStoreV1 {
  return recordRemoteIdentityDisputeInStore({
    store,
    dispute: { path, expectedRemoteId, observedRemoteId },
    now: at,
  });
}

describe("F49 remote identity dispute store", () => {
  it("counts the same tuple per round and claims it only once", () => {
    let store = record(emptyStore(), "WeChat", "old-folder", "new-folder");
    store = record(store, "WeChat", "old-folder", "new-folder");
    expect(store.entries).toHaveLength(1);
    expect(store.entries[0].rounds).toBe(2);

    const first = claimRemoteIdentityDisputesInStore({ store, now });
    expect(first.paths).toEqual(["WeChat"]);
    expect(first.store.entries[0].forcedAt).toBe(now);

    const second = claimRemoteIdentityDisputesInStore({
      store: first.store,
      now: now + 1,
    });
    expect(second.paths).toEqual([]);
    expect(second.store).toBe(first.store);
  });

  it("keeps one claim per observed identity, so a new replacement earns one more snapshot", () => {
    let store = record(emptyStore(), "WeChat", "old-folder", "new-folder");
    store = record(store, "WeChat", "old-folder", "new-folder");
    store = claimRemoteIdentityDisputesInStore({ store, now }).store;
    store = record(store, "WeChat", "old-folder", "another-folder", now + 2);
    store = record(store, "WeChat", "old-folder", "another-folder", now + 2);
    expect(store.entries).toHaveLength(2);
    expect(claimRemoteIdentityDisputesInStore({ store, now: now + 3 }).paths)
      .toEqual(["WeChat"]);
  });

  it("does not claim a single-round contradiction", () => {
    const store = record(emptyStore(), "WeChat", "old-folder", "new-folder");
    expect(claimRemoteIdentityDisputesInStore({ store, now }).paths).toEqual([]);
  });

  it("prunes entries older than the TTL and keeps the newest bounded window", () => {
    let store = emptyStore();
    for (let index = 0; index < REMOTE_IDENTITY_DISPUTE_MAX_ENTRIES + 5; index++) {
      store = record(store, `folder-${index}`, "old", "new", now + index);
    }
    expect(store.entries).toHaveLength(REMOTE_IDENTITY_DISPUTE_MAX_ENTRIES);
    expect(store.entries[0].path)
      .toBe(`folder-${REMOTE_IDENTITY_DISPUTE_MAX_ENTRIES + 5 - REMOTE_IDENTITY_DISPUTE_MAX_ENTRIES}`);

    const stale = record(
      emptyStore(),
      "old-path",
      "old",
      "new",
      now - REMOTE_IDENTITY_DISPUTE_TTL_MS - 1,
    );
    const fresh = record(stale, "new-path", "old", "new");
    expect(fresh.entries.map((entry) => entry.path)).toEqual(["new-path"]);
  });

  it("drops records from another sync scope", () => {
    const store = record(emptyStore(), "WeChat", "old", "new");
    const read = readRemoteIdentityDisputeStore({
      raw: { ...store, scope: { ...scope, driveId: "another-drive" } },
      scope,
      now,
    });
    expect(read.entries).toEqual([]);
    const sameScope = readRemoteIdentityDisputeStore({ raw: store, scope, now });
    expect(sameScope.entries).toHaveLength(1);
  });
});
