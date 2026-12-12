import { describe, expect, it } from "vitest";
import { convergeSamePathFolderFusionsV2 } from "../src/sync/same-path-folder-fusion";
import type {
  SyncStateEnvelopeV2,
} from "../src/sync/state-envelope-v2";
import type {
  BaseFileEntry,
  LocalFileEntry,
  LocalFolderEntry,
  RemoteFileEntry,
  RemoteFolderEntry,
} from "../src/sync/types";
import { createFileStateShadowEnvelopeV2 } from "./helpers/file-state-shadow-v2";
import { TEST_SYNC_SCOPE } from "./helpers/sync-safety-harness";

/**
 * Planning performance contract for the pre-plan same-path folder fusion pass.
 *
 * The pass used to fold every folder-anchor path once per local folder, which
 * is quadratic in folder count. On the issue #39 vault (2,039 folders, 10,934
 * files, long Chinese paths) that was 6.58 s of a 10.0 s planning phase on a
 * zero-change round (F51). The small contract below runs in the default suite
 * and must stay far below the old cost; the field-scale measurement runs only
 * with `npm run test:performance` (or EASYSYNC_LARGE_PLANNING_BENCH=1) because
 * the old implementation needs ~16 s per round at that size.
 *
 * Both cases use long Chinese paths on purpose: short ASCII paths understate
 * the old `toLocaleLowerCase("en-US")` cost by 10–18× and would keep the
 * contract green on an unfixed implementation.
 */

const LARGE_BENCH_ENABLED = process.env.EASYSYNC_LARGE_PLANNING_BENCH === "1"
  || process.env.npm_lifecycle_event === "test:performance";

/**
 * Chinese path lengths stay in the range observed on the field vault (~34
 * characters) so the collapsed locale folding cost is representative.
 */
function folderName(index: number): string {
  return `第${String(index).padStart(4, "0")}卷-中华文明的起源与早期国家-题号-${String(index).padStart(5, "0")}`;
}

function fileName(index: number): string {
  return `第${String(index).padStart(5, "0")}题-教材分析-原文与注释.md`;
}

interface FusionBenchFacts {
  envelope: SyncStateEnvelopeV2;
  localFiles: LocalFileEntry[];
  localFolders: LocalFolderEntry[];
  folderCount: number;
  fileCount: number;
}

function buildFacts(folderCount: number, fileCount: number): FusionBenchFacts {
  const perFolder = Math.max(1, Math.floor(fileCount / folderCount));
  const rootFiles = fileCount - folderCount * perFolder;
  const base: BaseFileEntry[] = [];
  const localFiles: LocalFileEntry[] = [];
  const remoteFiles: RemoteFileEntry[] = [];
  const localFolders: LocalFolderEntry[] = [];
  const remoteFolders: RemoteFolderEntry[] = [];

  let fileIndex = 0;
  const addFile = (path: string, parentId: string): void => {
    const suffix = String(fileIndex).padStart(5, "0");
    const hash = `${suffix}${"a".repeat(64 - suffix.length)}`;
    base.push({ path, hash, size: 128, eTag: `etag-${suffix}` });
    localFiles.push({ path, hash, size: 128, mtime: 1, binary: false });
    remoteFiles.push({
      path,
      driveId: `file-id-${suffix}`,
      parentId,
      size: 128,
      mtime: 1,
      eTag: `etag-${suffix}`,
      cTag: `ctag-${suffix}`,
      sha256Hash: hash,
    });
    fileIndex += 1;
  };

  for (let index = 0; index < folderCount; index += 1) {
    const path = folderName(index);
    const folderId = `folder-id-${String(index).padStart(4, "0")}`;
    localFolders.push({ path });
    remoteFolders.push({
      path,
      driveId: folderId,
      parentId: TEST_SYNC_SCOPE.filesRootId,
      name: path,
      eTag: `folder-etag-${String(index).padStart(4, "0")}`,
    });
    for (let member = 0; member < perFolder; member += 1) {
      addFile(`${path}/${fileName(fileIndex)}`, folderId);
    }
  }
  for (let index = 0; index < rootFiles; index += 1) {
    addFile(fileName(fileIndex), TEST_SYNC_SCOPE.filesRootId);
  }

  const envelope = createFileStateShadowEnvelopeV2({
    scope: { ...TEST_SYNC_SCOPE, accountId: "account-id" },
    lifecycleEpoch: 1,
    commitSeq: 1,
    committedAt: 1,
    remoteEntries: remoteFiles,
    remoteFolders,
    baseEntries: base,
  });
  const byAnchorId: Record<string, {
    anchorId: string;
    remoteId: string;
    lastPath: string;
    parentRemoteId: string;
    confirmedGeneration: number;
    confirmedAt: number;
  }> = {};
  for (const folder of remoteFolders) {
    const anchorId = `folder:${folder.driveId}`;
    byAnchorId[anchorId] = {
      anchorId,
      remoteId: folder.driveId,
      lastPath: folder.path,
      parentRemoteId: folder.parentId ?? TEST_SYNC_SCOPE.filesRootId,
      confirmedGeneration: 1,
      confirmedAt: 1,
    };
  }
  envelope.folderAnchors = { schemaVersion: 2, byAnchorId };

  return {
    envelope,
    localFiles,
    localFolders,
    folderCount,
    fileCount: base.length,
  };
}

function measureFusion(facts: FusionBenchFacts, runs: number) {
  const elapsed: number[] = [];
  let status = "";
  let unchangedIdentity = false;
  for (let run = 0; run < runs; run += 1) {
    const startedAt = performance.now();
    const result = convergeSamePathFolderFusionsV2({
      envelope: facts.envelope,
      localFiles: facts.localFiles,
      localFolders: facts.localFolders,
      localFolderScanComplete: true,
      includeFilePath: () => true,
      includeFolderPath: () => true,
      isReleasedRemoteFile: () => false,
      committedAt: 2,
    });
    elapsed.push(Number((performance.now() - startedAt).toFixed(3)));
    status = result.status;
    unchangedIdentity = result.status === "unchanged"
      && result.envelope === facts.envelope;
  }
  const fastestMs = Math.min(...elapsed);
  console.info("[planning-fusion-performance]", JSON.stringify({
    schemaVersion: 1,
    folders: facts.folderCount,
    files: facts.fileCount,
    runsMs: elapsed,
    fastestMs,
    status,
    unchangedIdentity,
  }));
  return { fastestMs, status, unchangedIdentity };
}

describe("planning fusion performance contract", () => {
  it("keeps planning fusion linear on 500 long Chinese folder paths", () => {
    const facts = buildFacts(500, 2_500);
    const { fastestMs, status, unchangedIdentity } = measureFusion(facts, 3);

    // Zero candidates: the pass must stay state-only. The old quadratic scan
    // needed ~1 s here; a fixed pass is one to two orders of magnitude faster.
    expect(status).toBe("unchanged");
    expect(unchangedIdentity).toBe(true);
    expect(fastestMs).toBeLessThan(500);
  }, 120_000);

  it.skipIf(!LARGE_BENCH_ENABLED)(
    "measures planning fusion at field scale (2039 folders / 10934 files)",
    () => {
      const facts = buildFacts(2_039, 10_934);
      const { fastestMs, status, unchangedIdentity } = measureFusion(facts, 2);

      expect(status).toBe("unchanged");
      expect(unchangedIdentity).toBe(true);
      // The old implementation needs ~16 s at this size; this is a regression
      // ceiling, not a target (the field round is the real acceptance reading).
      expect(fastestMs).toBeLessThan(2_000);
    },
    120_000,
  );
});
