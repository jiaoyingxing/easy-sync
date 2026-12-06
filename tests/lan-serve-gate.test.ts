import { describe, expect, it, vi } from "vitest";
import {
  resolveLanServeFile,
  type LanServeGateDeps,
  type LanServeOutcome,
} from "../src/sync/lan-serve-gate";
import type { LanContentHint } from "../src/sync/lan-content-source";

/** Compile-time inventory of the shared gate contract. */
type LanServeGateContractTypes = [LanServeGateDeps, LanServeOutcome];

const HASH = "ab".repeat(32);
const BYTES = new TextEncoder().encode("payload").buffer;

function deps(overrides: Partial<LanServeGateDeps> = {}): LanServeGateDeps {
  return {
    isReady: () => true,
    getBaseEntry: () => ({ path: "note.bin", hash: HASH, size: 7, eTag: "etag-1" }),
    shouldSyncPath: () => true,
    readRemoteETag: async () => "etag-1",
    readLocalFile: async () => ({ bytes: BYTES, sha256: HASH }),
    ...overrides,
  };
}

const REQUEST = { path: "note.bin", eTag: "etag-1", size: 7 };

describe("shared LAN serve gate", () => {
  it("keeps the gate contract reachable by the automatic and dev callers", () => {
    const inventory: LanServeGateContractTypes = [
      deps(),
      { error: "no" } as LanServeOutcome,
    ];
    const hint: LanContentHint = { path: "note.bin", eTag: "etag-1", size: 7 };
    expect(inventory).toHaveLength(2);
    expect(hint.size).toBe(REQUEST.size);
  });

  it("serves only when all six checks pass and attests the base hash", async () => {
    const result = await resolveLanServeFile(deps(), REQUEST);
    expect(result).toEqual({ bytes: BYTES, sha256: HASH });
  });

  it("refuses each failing check with its stable reason", async () => {
    const cases: Array<[Partial<LanServeGateDeps>, string]> = [
      [{ isReady: () => false }, "sync state is not ready"],
      [{ getBaseEntry: () => undefined }, "file has no synced base entry"],
      [{ getBaseEntry: () => ({ path: "note.bin", hash: HASH, size: 7, eTag: "old" }) },
        "cloud version does not match the base receipt"],
      [{ getBaseEntry: () => ({ path: "note.bin", hash: HASH, size: 8, eTag: "etag-1" }) },
        "size does not match the base receipt"],
      [{ shouldSyncPath: () => false }, "path is outside the sync scope"],
      [{ readRemoteETag: async () => null }, "cloud version changed"],
      [{ readRemoteETag: async () => "etag-2" }, "cloud version changed"],
      [{ readLocalFile: async () => null }, "local file is not available"],
      [{
        readLocalFile: async () => ({ bytes: BYTES, sha256: "cd".repeat(32) }),
      }, "local file changed since the last sync"],
    ];

    for (const [override, error] of cases) {
      expect(await resolveLanServeFile(deps(override), REQUEST)).toEqual({ error });
    }
  });

  it("checks the cloud version before the single local read", async () => {
    const readLocalFile = vi.fn(async () => ({ bytes: BYTES, sha256: HASH }));
    const readRemoteETag = vi.fn(async () => "etag-1");
    await resolveLanServeFile(deps({ readLocalFile, readRemoteETag }), REQUEST);
    expect(readRemoteETag).toHaveBeenCalledOnce();
    expect(readLocalFile).toHaveBeenCalledOnce();

    const blockedRead = vi.fn(async () => ({ bytes: BYTES, sha256: HASH }));
    expect(await resolveLanServeFile(deps({
      readRemoteETag: async () => "etag-2",
      readLocalFile: blockedRead,
    }), REQUEST)).toEqual({ error: "cloud version changed" });
    expect(blockedRead).not.toHaveBeenCalled();
  });

  it("parks on an in-flight local upload and reports pending", async () => {
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reportPending = vi.fn();
    const readRemoteETag = vi.fn(async () => "etag-1");
    const serving = resolveLanServeFile(
      deps({
        waitForPathUpload: () => waiting,
        readRemoteETag,
      }),
      REQUEST,
      { reportPending, uploadWaitMs: 45_000 },
    );

    // The gate must tell the receiver before it parks, and must not start the
    // metadata checks while the local upload is still running.
    expect(reportPending).toHaveBeenCalledWith(45_000);
    expect(readRemoteETag).not.toHaveBeenCalled();

    release();
    expect(await serving).toEqual({ bytes: BYTES, sha256: HASH });
    expect(readRemoteETag).toHaveBeenCalledOnce();
  });

  it("fails closed when the local upload wait rejects", async () => {
    expect(await resolveLanServeFile(
      deps({
        waitForPathUpload: async () => {
          throw new Error("upload failed");
        },
      }),
      REQUEST,
    )).toEqual({ error: "local upload did not settle" });
  });

  it("does not read bytes when a pre-read check fails", async () => {
    const readLocalFile = vi.fn(async () => ({ bytes: BYTES, sha256: HASH }));
    expect(await resolveLanServeFile(deps({
      shouldSyncPath: () => false,
      readLocalFile,
    }), REQUEST)).toEqual({ error: "path is outside the sync scope" });
    expect(readLocalFile).not.toHaveBeenCalled();
  });
});
