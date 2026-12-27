import { identityPath } from "./recovery-anchor-v2";
import {
  runPlanningStepsAsync,
  runPlanningStepsSync,
  type PlanningYieldHost,
  type PlanningYieldPoint,
} from "./planning-yield-steps";
import {
  isAnchoredDescendantV2,
  projectRemoteIndexV2,
} from "./remote-index-v2";
import {
  validateEnvelope,
  type SyncStateEnvelopeV2,
} from "./state-envelope-v2";
import {
  SyncActionType,
  type LocalFileEntry,
  type LocalFolderEntry,
} from "./types";

/**
 * Folder-identity rows the stale-identity sidebar chip may retire on an
 * explicit click. Sibling folder chips (shared-folder identity, folder
 * location, empty-folder shell) keep their own owners and are deliberately
 * absent here. The plan-pre pass uses the wider
 * {@link PLANNER_DEAD_FOLDER_ISSUE_CODES}; this set stays as the sidebar
 * fallback list.
 */
export const DEAD_FOLDER_ISSUE_CODES: ReadonlySet<string> = new Set([
  "anchored-folder-missing-remote",
  "local-rename-evidence-conflict",
  "local-subtree-changed",
  "remote-subtree-changed",
  "target-occupied",
  "parent-chain-incomplete",
]);

/**
 * Folder-identity rows the plan-pre pass may retire automatically when complete
 * facts prove the whole tracked lineage is gone on both sides. Extends the
 * sidebar set with the three planner-derived folder rows that otherwise only
 * disappear through Step 5.12 or a manual click; file-level and scope decision
 * rows keep their own owners.
 */
export const PLANNER_DEAD_FOLDER_ISSUE_CODES: ReadonlySet<string> = new Set([
  ...DEAD_FOLDER_ISSUE_CODES,
  "anchored-folder-missing-local",
  "unanchored-shared-folder",
  "folder-location-choice",
]);

/** Structural subset of a pending issue; keeps this module free of a
 *  state-manager import cycle. */
interface DeadFolderIssueCandidate {
  path: string;
  actionType: SyncActionType;
  issueCode?: string;
}

/** Non-empty folder-deferred row paths eligible for the plan-pre pass. */
export function collectDeadFolderIssuePaths(
  issues: readonly DeadFolderIssueCandidate[],
): string[] {
  const paths = new Set<string>();
  for (const issue of issues) {
    if (
      issue.actionType !== SyncActionType.FolderDeferred
      || issue.path.length === 0
      || issue.issueCode === undefined
      || !PLANNER_DEAD_FOLDER_ISSUE_CODES.has(issue.issueCode)
    ) continue;
    paths.add(issue.path);
  }
  return [...paths].sort();
}

type DeadFolderConvergenceResultV2 =
  | {
      status: "changed";
      envelope: SyncStateEnvelopeV2;
      retiredFolderAnchors: number;
      retiredFileAnchors: number;
      retiredIssuePaths: string[];
      /** Remote ids of every retired folder anchor (sorted, unique). */
      retiredFolderRemoteIds: string[];
      /** Last paths of every retired folder anchor (sorted, unique). */
      retiredFolderPaths: string[];
      /** Remote ids of retired file anchors (sorted, unique, no path-only). */
      retiredFileRemoteIds: string[];
    }
  | { status: "unchanged"; envelope: SyncStateEnvelopeV2 }
  | {
      status: "rejected";
      reason:
        | "local-folder-scan-incomplete"
        | "remote-index-incomplete"
        | "local-identity-conflict"
        | "remote-identity-conflict";
    };

interface DeadFolderConvergenceInputV2 {
  envelope: SyncStateEnvelopeV2;
  issuePaths: readonly string[];
  localFiles: readonly LocalFileEntry[];
  localFolders: readonly LocalFolderEntry[];
  localFolderScanComplete: boolean;
  includeFilePath: (path: string) => boolean;
  includeFolderPath: (path: string) => boolean;
  preserveFolderPath?: (path: string) => boolean;
  committedAt: number;
}

/**
 * Retire folder/file anchors and planner-derived folder rows whose path no
 * longer exists on either side of a complete observation. This is the
 * state-only "three ends gone" cleanup:
 *
 * - the anchor's recorded `remoteId` is absent from the complete remote index;
 * - no local file or folder sits at the recorded path;
 * - no remote node sits at the path;
 * - a folder root is only retired when every anchored descendant is dead too.
 *
 * A remote id that moved to another path is not dead; a local folder or a
 * replacement remote object at the old path is not dead. The function never
 * touches Vault or provider content and only returns the retired row paths for
 * the caller to remove from plugin data.
 */
export function convergeDeadFolderFactsV2(
  input: DeadFolderConvergenceInputV2,
): DeadFolderConvergenceResultV2 {
  return runPlanningStepsSync(convergeDeadFolderFactsStepsV2(input));
}

export async function convergeDeadFolderFactsAsyncV2(
  input: DeadFolderConvergenceInputV2,
  yieldHost: PlanningYieldHost,
): Promise<DeadFolderConvergenceResultV2> {
  return runPlanningStepsAsync(convergeDeadFolderFactsStepsV2(input), yieldHost);
}

const DEAD_FOLDER_CHUNK_SIZE = 512;

function* convergeDeadFolderFactsStepsV2(
  input: DeadFolderConvergenceInputV2,
): Generator<PlanningYieldPoint, DeadFolderConvergenceResultV2, void> {
  if (!input.localFolderScanComplete) {
    return { status: "rejected", reason: "local-folder-scan-incomplete" };
  }
  if (input.envelope.remoteIndex.complete !== true) {
    return { status: "rejected", reason: "remote-index-incomplete" };
  }
  validateEnvelope(input.envelope);
  if (!input.envelope.folderAnchors) {
    return { status: "unchanged", envelope: input.envelope };
  }
  const folderAnchorRecords = Object.values(
    input.envelope.folderAnchors.byAnchorId,
  );
  // 空锚点且无 issue 也不能在身份冲突校验前提前返回；没有任何可退休项时
  // 函数底部仍会返回 unchanged。

  const pathById = projectRemoteIndexV2(input.envelope.remoteIndex);
  const remotePaths = new Map<string, string>();
  let processed = 0;
  for (const path of pathById.values()) {
    const key = identityPath(path);
    const previous = remotePaths.get(key);
    if (previous !== undefined && previous !== path) {
      return { status: "rejected", reason: "remote-identity-conflict" };
    }
    remotePaths.set(key, path);
    processed += 1;
    if (processed % DEAD_FOLDER_CHUNK_SIZE === 0) yield "chunk";
  }
  yield "stage";
  const localFilesByName = new Map<string, LocalFileEntry>();
  const localFoldersByName = new Map<string, LocalFolderEntry>();
  processed = 0;
  for (const file of input.localFiles) {
    const key = identityPath(file.path);
    if (localFilesByName.has(key) || localFoldersByName.has(key)) {
      return { status: "rejected", reason: "local-identity-conflict" };
    }
    localFilesByName.set(key, file);
    processed += 1;
    if (processed % DEAD_FOLDER_CHUNK_SIZE === 0) yield "chunk";
  }
  yield "stage";
  processed = 0;
  for (const folder of input.localFolders) {
    const key = identityPath(folder.path);
    if (localFoldersByName.has(key) || localFilesByName.has(key)) {
      return { status: "rejected", reason: "local-identity-conflict" };
    }
    localFoldersByName.set(key, folder);
    processed += 1;
    if (processed % DEAD_FOLDER_CHUNK_SIZE === 0) yield "chunk";
  }
  yield "stage";
  const preserve = input.preserveFolderPath ?? (() => false);
  const localPathExists = (path: string): boolean =>
    localFilesByName.has(identityPath(path))
    || localFoldersByName.has(identityPath(path));
  const remotePathExists = (path: string): boolean =>
    remotePaths.has(identityPath(path));

  const folderAnchors = folderAnchorRecords;
  const fileAnchors = Object.values(input.envelope.anchors.byAnchorId);
  const deadFolder = new Map<string, boolean>();
  const deadFile = new Map<string, boolean>();

  const fileAnchorDead = (anchor: (typeof fileAnchors)[number]): boolean => {
    const cached = deadFile.get(anchor.anchorId);
    if (cached !== undefined) return cached;
    const remoteGone = !anchor.remoteId
      || input.envelope.remoteIndex.itemsById[anchor.remoteId] === undefined;
    const dead = input.includeFilePath(anchor.lastPath)
      && remoteGone
      && !localPathExists(anchor.lastPath)
      && !remotePathExists(anchor.lastPath);
    deadFile.set(anchor.anchorId, dead);
    return dead;
  };

  const folderAnchorDead = (anchor: (typeof folderAnchors)[number]): boolean => {
    const cached = deadFolder.get(anchor.anchorId);
    if (cached !== undefined) return cached;
    let dead = input.envelope.remoteIndex.itemsById[anchor.remoteId] === undefined
      && !localPathExists(anchor.lastPath)
      && !remotePathExists(anchor.lastPath)
      && input.includeFolderPath(anchor.lastPath)
      && !preserve(anchor.lastPath);
    if (dead) {
      dead = !folderAnchors.some((candidate) =>
        candidate.anchorId !== anchor.anchorId
        && isAnchoredDescendantV2(candidate.lastPath, anchor.lastPath)
        && !folderAnchorDead(candidate))
        && !fileAnchors.some((candidate) =>
          isAnchoredDescendantV2(candidate.lastPath, anchor.lastPath)
          && !fileAnchorDead(candidate));
    }
    deadFolder.set(anchor.anchorId, dead);
    return dead;
  };

  const deadRoots = folderAnchors
    .filter((anchor) => folderAnchorDead(anchor))
    .filter((anchor) => !folderAnchors.some((candidate) =>
      candidate.anchorId !== anchor.anchorId
      && isAnchoredDescendantV2(anchor.lastPath, candidate.lastPath)
      && folderAnchorDead(candidate)))
    .sort((left, right) =>
      pathDepth(left.lastPath) - pathDepth(right.lastPath)
      || left.lastPath.localeCompare(right.lastPath));

  const retiredFolderIds = new Set<string>();
  const retiredFileIds = new Set<string>();
  for (const root of deadRoots) {
    for (const anchor of folderAnchors) {
      // Only retire anchors individually proven dead. A root dead proof already
      // implies every descendant is dead, but keeping the condition here means
      // a future relaxation of the root guard cannot sweep a live anchor.
      if (isAtOrBelow(anchor.lastPath, root.lastPath)
        && folderAnchorDead(anchor)) {
        retiredFolderIds.add(anchor.anchorId);
      }
    }
    for (const anchor of fileAnchors) {
      if (isAnchoredDescendantV2(anchor.lastPath, root.lastPath)
        && fileAnchorDead(anchor)) {
        retiredFileIds.add(anchor.anchorId);
      }
    }
  }

  const liveFolderPaths = new Set(
    folderAnchors
      .filter((anchor) => !retiredFolderIds.has(anchor.anchorId))
      .map((anchor) => identityPath(anchor.lastPath)),
  );
  yield "stage";
  // A row is dead only when nothing tracked is still alive at or below it.
  // The folder-root proof already covers anchored descendants; this keeps the
  // row layer from retiring an ancestor while a live anchor sits underneath
  // (for example an orphan row path whose folder was re-anchored deeper).
  const liveAnchorAtOrBelow = (path: string): boolean =>
    folderAnchors.some((anchor) =>
      !retiredFolderIds.has(anchor.anchorId)
      && isAtOrBelow(anchor.lastPath, path))
    || fileAnchors.some((anchor) =>
      !retiredFileIds.has(anchor.anchorId)
      && isAtOrBelow(anchor.lastPath, path));
  const retiredIssuePaths = [...new Set(input.issuePaths)]
    .filter((path) =>
      input.includeFolderPath(path)
      && !preserve(path)
      && !localPathExists(path)
      && !remotePathExists(path)
      && !liveFolderPaths.has(identityPath(path))
      && !liveAnchorAtOrBelow(path))
    .sort();

  if (retiredFolderIds.size === 0
    && retiredFileIds.size === 0
    && retiredIssuePaths.length === 0) {
    return { status: "unchanged", envelope: input.envelope };
  }

  const retiredFolderAnchors = folderAnchors.filter((anchor) =>
    retiredFolderIds.has(anchor.anchorId));
  const retiredFileAnchors = fileAnchors.filter((anchor) =>
    retiredFileIds.has(anchor.anchorId));
  const retiredFolderRemoteIds = [...new Set(
    retiredFolderAnchors.map((anchor) => anchor.remoteId),
  )].sort();
  const retiredFolderPaths = [...new Set(
    retiredFolderAnchors.map((anchor) => anchor.lastPath),
  )].sort();
  const retiredFileRemoteIds = [...new Set(
    retiredFileAnchors
      .map((anchor) => anchor.remoteId)
      .filter((remoteId): remoteId is string => Boolean(remoteId)),
  )].sort();

  const nextFolderAnchors = Object.fromEntries(
    Object.entries(input.envelope.folderAnchors.byAnchorId)
      .filter(([anchorId]) => !retiredFolderIds.has(anchorId)),
  );
  const nextFileAnchors = Object.fromEntries(
    Object.entries(input.envelope.anchors.byAnchorId)
      .filter(([anchorId]) => !retiredFileIds.has(anchorId)),
  );
  const next: SyncStateEnvelopeV2 = {
    ...input.envelope,
    meta: {
      ...input.envelope.meta,
      commitSeq: input.envelope.meta.commitSeq + 1,
      committedAt: input.committedAt,
    },
    anchors: {
      schemaVersion: 2,
      byAnchorId: sortRecord(nextFileAnchors),
    },
    folderAnchors: {
      schemaVersion: 2,
      byAnchorId: sortRecord(nextFolderAnchors),
    },
  };
  validateEnvelope(next);
  return {
    status: "changed",
    envelope: next,
    retiredFolderAnchors: retiredFolderIds.size,
    retiredFileAnchors: retiredFileIds.size,
    retiredIssuePaths,
    retiredFolderRemoteIds,
    retiredFolderPaths,
    retiredFileRemoteIds,
  };
}

function isAtOrBelow(path: string, root: string): boolean {
  const key = identityPath(path);
  const rootKey = identityPath(root);
  return key === rootKey || key.startsWith(`${rootKey}/`);
}

function pathDepth(path: string): number {
  return path.split("/").length;
}

function sortRecord<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(
    Object.entries(record).sort(([left], [right]) => left.localeCompare(right)),
  );
}
