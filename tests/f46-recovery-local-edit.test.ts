import { describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/crypto";
import { SyncExecutor } from "../src/sync/sync-executor";
import type { LocalScanner } from "../src/sync/local-scanner";
import type { MutationLedgerEntryV1 } from "../src/sync/types";
import { isOrdinaryFileRecoveryRecord } from "../src/sync/conservative-reset-recovery";
import { installTestRound } from "./helpers/round-context";
import {
  emptyScanner,
  makeActiveV2State,
  makeMockOneDrive,
  TEST_SYNC_SCOPE,
} from "./helpers/sync-safety-harness";

/**
 * F46 — the cloud renamed the identity while this device edited its copy, and
 * the round settles through the UNRECEIPTED recovery path instead of the live
 * execution path.
 *
 * The planner deliberately keeps the EDIT in `expectedLocal` so the executor
 * renames on top of the user's bytes and the ordinary same-path round uploads
 * them. The recovery classifier must not read that same expectation as proof
 * that the cloud already received the edit: the cloud still carries the
 * ANCHOR's bytes. Recording `expectedLocal` as the base made the next round see
 * local == base == remote and silently skip the upload forever — 22 B on the
 * device, 6 B in the cloud, no pending indicator (2026-12-09 Android field
 * report).
 *
 * Two halves must agree for this to be a real fix:
 *   1. the checkpoint records the anchor's content, and
 *   2. the recovery admission gate accepts that shape, otherwise the receipt is
 *      refused and the record blocks recovery instead.
 */

const scope = { ...TEST_SYNC_SCOPE, accountId: "account-id" };
const anchorSize = 6;
const editedSize = 22;
const driveId = "file-f46";
const parentId = scope.filesRootId;
const sourcePath = "zeta.md";
const targetPath = "zeta-m.md";

describe("F46 unreceipted moveLocal recovery with a local edit", () => {
  it("records the anchor content and stays admissible at the recovery gate", async () => {
    const anchorBytes = new Uint8Array(anchorSize).fill(1);
    const anchorHash = await sha256Hex(anchorBytes.slice(0).buffer);
    const editedBytes = new Uint8Array(editedSize).fill(9);
    const editedHash = await sha256Hex(editedBytes.slice(0).buffer);
    // The cloud object moved; its bytes are still the anchor's.
    const movedMetadata = {
      driveId,
      parentId,
      size: anchorSize,
      mtime: 1,
      eTag: "etag-moved",
      cTag: "ctag-anchor",
      // The field report is the sha-less shape: Graph answered without a
      // SHA-256, which is what routes the classifier into its size-only arm.
      sha256Hash: undefined,
    };
    const scanner = {
      ...emptyScanner(),
      inspectFile: vi.fn(async (path: string) => {
        if (path === targetPath) {
          return {
            status: "present" as const,
            entry: {
              path: targetPath,
              hash: editedHash,
              size: editedSize,
              mtime: 1,
              binary: true,
            },
          };
        }
        return { status: "missing" as const };
      }),
      shouldSyncPath: vi.fn().mockReturnValue(true),
      shouldSyncFolderPath: vi.fn().mockReturnValue(true),
    } as unknown as LocalScanner;
    const onedrive = makeMockOneDrive({
      getFileMetadata: vi.fn(async (_vault: string, path: string) =>
        path === targetPath ? movedMetadata : null),
      getDriveItemMetadataById: vi.fn(async () => movedMetadata),
      downloadFile: vi.fn(async () => anchorBytes.slice(0).buffer),
    });
    const state = makeActiveV2State(
      [{
        path: sourcePath,
        driveId,
        parentId,
        size: anchorSize,
        mtime: 1,
        eTag: "etag-anchor",
        cTag: "ctag-anchor",
      }],
      [{ path: sourcePath, hash: anchorHash, size: anchorSize, eTag: "etag-anchor" }],
    );
    const executor = installTestRound(new SyncExecutor(
      onedrive,
      scanner,
      state,
      "testVault",
    ));
    (executor as unknown as { activeSyncScope: typeof scope })
      .activeSyncScope = scope;

    const intent = {
      version: 1,
      operationId: "op-f46",
      planRevision: 1,
      scope,
      action: "moveLocal",
      path: targetPath,
      sourcePath,
      // The planner keeps the EDIT here (identity-rename-v2's follow branch:
      // "expectedLocal stays the EDITED bytes"), so the recovery classifier
      // must not treat this equality as "the cloud has the edit".
      expectedLocal: {
        exists: true,
        hash: editedHash,
        size: editedSize,
        mtime: 1,
      },
      expectedRemote: {
        exists: true,
        driveId,
        eTag: "etag-moved",
        size: anchorSize,
        sha256Hash: undefined,
      },
      createdAt: 1,
    };
    const checkpoint = await (executor as unknown as {
      classifyUnreceiptedMoveLocalMutation(args: Record<string, unknown>): Promise<
        "not-applied" | Record<string, unknown> | null
      >;
    }).classifyUnreceiptedMoveLocalMutation({
      intent,
      local: {
        status: "present",
        entry: {
          path: targetPath,
          hash: editedHash,
          size: editedSize,
          mtime: 1,
          binary: true,
        },
      },
      observationOnly: false,
    });

    expect(checkpoint).not.toBeNull();
    expect(checkpoint).not.toBe("not-applied");
    const upserts = (checkpoint as { baseUpserts: Array<{ path: string; hash: string; size: number }> })
      .baseUpserts;
    expect(upserts).toHaveLength(1);
    // The base must describe the cloud's version (the anchor). Claiming the
    // edit would record a common version the cloud never received.
    expect(upserts[0]).toMatchObject({
      path: targetPath,
      hash: anchorHash,
      size: anchorSize,
    });

    // Second half: the recovery gate must ACCEPT this checkpoint. A receipt the
    // gate refuses blocks the record instead of settling it, which is the shape
    // the first attempt at this fix produced on a real device.
    const admitted = isOrdinaryFileRecoveryRecord(
      {
        intent,
        receipt: {
          version: 1,
          operationId: "op-f46",
          completedAt: 2,
          checkpoint,
        },
      } as unknown as MutationLedgerEntryV1,
      scope,
    );
    expect(admitted).toBe(true);
  });
});
