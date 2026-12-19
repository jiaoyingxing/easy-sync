import "fake-indexeddb/auto";

import type { DataAdapter } from "obsidian";
import { unwrap } from "idb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IndexedDbPublic113StateStore } from "../src/sync/indexeddb-public-1-1-3-state";
import { IndexedDbRemoteScopeRecoveryEvidenceStore } from "../src/sync/remote-scope-recovery-evidence-store";
import { StateV2IndexedDbActiveStore } from "../src/sync/state-v2-indexeddb-active";
import { StateV2IndexedDbRecoveryStore } from "../src/sync/state-v2-indexeddb-recovery";
import { createLargeV2Envelope } from "./helpers/large-v2-envelope";

const CONNECTION_LOST =
  "Connection to Indexed Database server lost. Refresh the page to try again";

type SimulatedConnection = IDBDatabase & { __simulateConnectionLost?: boolean };

const originalTransaction = IDBDatabase.prototype.transaction;
let transactionSpy: ReturnType<typeof vi.spyOn> | undefined;

beforeEach(() => {
  // fake-indexeddb's forceCloseDatabase dispatches the `close` event that `idb`
  // listens to. WebKit can lose the connection without delivering it, so mark
  // only the already-opened raw handle and make its transaction factory fail.
  transactionSpy = vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(
    function (this: IDBDatabase, ...args: unknown[]): IDBTransaction {
      if ((this as SimulatedConnection).__simulateConnectionLost === true) {
        throw new DOMException(CONNECTION_LOST, "UnknownError");
      }
      return originalTransaction.apply(this, args as never);
    } as never,
  );
});

afterEach(() => {
  transactionSpy?.mockRestore();
});

type ConnectionOwner = { dbPromise: Promise<unknown> | null };

async function loseCurrentConnection(owner: unknown): Promise<SimulatedConnection> {
  const pending = (owner as ConnectionOwner).dbPromise;
  if (!pending) throw new Error("expected an open IndexedDB connection");
  const raw = unwrap((await pending) as never) as SimulatedConnection;
  raw.__simulateConnectionLost = true;
  return raw;
}

class MemoryRecoveryAdapter {
  readonly files = new Map<string, string>();
  readonly folders = new Set<string>();

  async exists(path: string): Promise<boolean> {
    return this.files.has(path) || this.folders.has(path);
  }

  async read(path: string): Promise<string> {
    const value = this.files.get(path);
    if (value === undefined) throw new Error(`missing: ${path}`);
    return value;
  }

  async write(path: string, value: string): Promise<void> {
    this.files.set(path, value);
  }

  async rename(from: string, to: string): Promise<void> {
    const value = this.files.get(from);
    if (value === undefined) throw new Error(`missing: ${from}`);
    this.files.set(to, value);
    this.files.delete(from);
  }

  async remove(path: string): Promise<void> {
    this.files.delete(path);
  }

  async list(path: string): Promise<{ files: string[]; folders: string[] }> {
    const prefix = `${path}/`;
    return {
      files: [...this.files.keys()].filter((entry) => entry.startsWith(prefix)).sort(),
      folders: [],
    };
  }

  async mkdir(path: string): Promise<void> {
    this.folders.add(path);
  }
}

function databaseId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
}

describe("IndexedDB stores after a connection lost without a close event", () => {
  it("reopens the active state connection instead of keeping the dead cached handle", async () => {
    const envelope = createLargeV2Envelope(2);
    const adapter = new MemoryRecoveryAdapter();
    const recovery = new StateV2IndexedDbRecoveryStore(
      adapter as unknown as DataAdapter,
      "recovery",
    );
    const store = new StateV2IndexedDbActiveStore(databaseId(), recovery);
    let lostConnection: SimulatedConnection | undefined;
    try {
      await store.initialize(envelope);
      lostConnection = await loseCurrentConnection(store);

      await expect(store.load()).rejects.toThrow(CONNECTION_LOST);
      await expect(store.load()).resolves.toEqual(envelope);
    } finally {
      lostConnection?.close();
      await store.delete();
    }
  });

  it("reopens an inactive staging connection for the next inspect call", async () => {
    const store = new IndexedDbPublic113StateStore(
      `connection-loss-staging-${databaseId()}`,
    );
    let lostConnection: SimulatedConnection | undefined;
    try {
      await store.inspect();
      lostConnection = await loseCurrentConnection(store);

      await expect(store.inspect()).rejects.toThrow(CONNECTION_LOST);
      await expect(store.inspect()).resolves.toMatchObject({ phase: "missing" });
    } finally {
      lostConnection?.close();
      await store.delete();
    }
  });

  it("lets the existing bounded retry succeed on a fresh evidence-store connection", async () => {
    const vaultInstanceId = "3".repeat(32);
    const store = new IndexedDbRemoteScopeRecoveryEvidenceStore(vaultInstanceId);
    let lostConnection: SimulatedConnection | undefined;
    try {
      const operation = await store.begin({
        vaultInstanceId,
        sourceDatabaseId: "database-a",
        sourceStateDigest: "a".repeat(64),
        sourceCommitSeq: 5,
        sourceLifecycleEpoch: 2,
        sourceScope: {
          accountId: "account",
          driveId: "drive-old",
          vaultFolderId: "vault-old",
          filesRootId: "root-old",
        },
        observedScope: {
          accountId: "account",
          driveId: "drive-new",
          vaultFolderId: "vault-new",
          filesRootId: "root-new",
        },
        protocolBindingDigest: "b".repeat(64),
      }, 100);
      lostConnection = await loseCurrentConnection(store);

      await expect(
        store.readValidReceipts(operation.operationId, []),
      ).resolves.toEqual({ receiptsByRemoteId: new Map(), invalidated: 0 });
    } finally {
      lostConnection?.close();
      await store.delete();
    }
  });
});
