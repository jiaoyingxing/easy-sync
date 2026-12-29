import {
  canonicalPlannerStateFromEnvelopeV2,
  type CanonicalPlannerStateV2,
} from "./canonical-planner-state-v2";
import type { ContentEqualityProof } from "./content-equality";
import { describeError } from "../obsidian-compat";
import type { RemoteNodeV2 } from "./remote-index-v2";
import { identityPath } from "./recovery-anchor-v2";
import {
  sameSyncScope,
  SyncActionType,
  type BaseFileEntry,
  type LocalFileEntry,
  type LocalFolderMoveHintV1,
  type MutationCheckpointV1,
  type RemoteFileEntry,
  type SyncPlanItem,
} from "./types";
import {
  validateEnvelope,
  type SyncAnchorV2,
  type SyncStateEnvelopeV2,
} from "./state-envelope-v2";

export type IdentityRenameActionV2 =
  | {
      type: "reconcile-remote-identity";
      anchorId: string;
      previousRemoteId: string;
      remoteId: string;
      path: string;
      expectedRemoteETag: string;
    }
  | {
      type: "move-remote";
      anchorId: string;
      remoteId: string;
      fromPath: string;
      toPath: string;
      expectedRemoteETag: string;
      newName: string;
      newParentId: string;
    }
  | {
      type: "move-local";
      anchorId: string;
      remoteId: string;
      fromPath: string;
      toPath: string;
      expectedLocalHash: string;
      expectedLocalSize: number;
    }
  | {
      /** Legacy anchors without content-version evidence must prove the exact
       *  remote bytes before the public MoveLocalFile action can exist. */
      type: "verify-move-local";
      anchorId: string;
      remoteId: string;
      fromPath: string;
      toPath: string;
      expectedLocalHash: string;
      expectedLocalSize: number;
    }
  | {
      type: "conflict";
      anchorId: string;
      path: string;
      relatedPath?: string;
      relatedPaths?: string[];
      reason:
        | "remote-identity-missing"
        | "remote-content-changed"
        | "local-identity-ambiguous"
        | "local-destination-occupied"
        | "remote-destination-occupied"
        | "destination-parent-missing"
        | "destination-parent-spelling-diverged"
        | "both-paths-diverged"
        | "replacement-with-local-relocation"
        | "same-path-identity-occupied";
    };

/**
 * Paths whose local absence is deliberate for this file-planning snapshot.
 *
 * The persisted record keeps its last reconciled path. After a cloud rename
 * the same released identity can therefore be present at three spellings:
 * the recorded path, its committed anchor path, and the current remote path.
 * Expand to the current remote path only when no real local file occupies its
 * identity-equivalent path. If a local file does occupy that slot, the release
 * no longer explains the absence: exclude that identity and its anchor path so
 * the ordinary file planner decides the real local copy instead.
 *
 * A local file can also reappear at the anchor's *old* path after the cloud
 * renamed the released file. That does not invalidate the release at the
 * current cloud path: only the occupied old path is withdrawn from the
 * expected-absent set, while `staleAnchorPaths` reports the old anchor paths
 * whose committed base belongs to the moved identity rather than to the local
 * file now sitting there.
 */
export function resolveCloudOnlyPathsForPlanningV2(input: {
  cloudOnlyPaths?: readonly string[];
  cloudOnlyRemoteIds?: readonly string[];
  localFiles: readonly Pick<LocalFileEntry, "path">[];
  state: {
    remotePathById: ReadonlyMap<string, string>;
    fileAnchors: readonly Readonly<SyncAnchorV2>[];
  };
}): {
  paths: readonly string[] | undefined;
  remoteIds: readonly string[];
  staleAnchorPaths: readonly string[];
} {
  if ((input.cloudOnlyPaths?.length ?? 0) === 0
    && (input.cloudOnlyRemoteIds?.length ?? 0) === 0) {
    return {
      paths: input.cloudOnlyPaths,
      remoteIds: input.cloudOnlyRemoteIds ?? [],
      staleAnchorPaths: [],
    };
  }
  const releasedRemoteIds = new Set(input.cloudOnlyRemoteIds ?? []);
  const localPaths = new Set(
    input.localFiles.map((entry) => identityPath(entry.path)),
  );
  const collidedIds = new Set<string>();
  const collidedPaths = new Set<string>();
  const staleAnchorPaths = new Set<string>();
  if (releasedRemoteIds.size > 0 && localPaths.size > 0) {
    for (const [remoteId, path] of input.state.remotePathById) {
      if (releasedRemoteIds.has(remoteId) && localPaths.has(identityPath(path))) {
        collidedIds.add(remoteId);
        collidedPaths.add(identityPath(path));
      }
    }
    for (const anchor of input.state.fileAnchors) {
      if (!anchor.remoteId || !releasedRemoteIds.has(anchor.remoteId)) continue;
      const anchorPathKey = identityPath(anchor.lastPath);
      if (collidedIds.has(anchor.remoteId)) {
        collidedPaths.add(anchorPathKey);
      }
      if (!localPaths.has(anchorPathKey)) continue;
      const remotePath = input.state.remotePathById.get(anchor.remoteId);
      if (remotePath === undefined) continue;
      // The local file occupies the old anchor path, not the current cloud
      // path: the stable identity still moved away, so the base committed at
      // the old path cannot be the local file's common ancestor.
      if (identityPath(remotePath) !== anchorPathKey) {
        staleAnchorPaths.add(anchor.lastPath);
      }
    }
  }
  const paths = new Set(
    (input.cloudOnlyPaths ?? []).filter((path) =>
      !localPaths.has(identityPath(path))
      && !collidedPaths.has(identityPath(path))),
  );
  for (const id of collidedIds) releasedRemoteIds.delete(id);
  for (const [remoteId, path] of input.state.remotePathById) {
    if (releasedRemoteIds.has(remoteId)) paths.add(path);
  }
  return {
    paths: [...paths],
    remoteIds: [...releasedRemoteIds],
    staleAnchorPaths: [...staleAnchorPaths],
  };
}

/**
 * Drop base entries committed at a stale released-identity anchor path.
 *
 * A released identity renamed on the cloud may leave a real local file at
 * its old anchor path. The base committed there belongs to the moved
 * released identity, not to the local file; dropping it for this plan lets
 * the local file be planned as an ordinary upload instead of a remote
 * deletion.
 */
export function withoutStaleAnchorBaseEntriesV2<T extends Pick<BaseFileEntry, "path">>(
  baseEntries: readonly T[],
  staleAnchorPaths: readonly string[],
): readonly T[] {
  const staleBasePaths = new Set(staleAnchorPaths);
  if (staleBasePaths.size === 0) return baseEntries;
  return baseEntries.filter((entry) => !staleBasePaths.has(entry.path));
}

interface ReleasedFileAnchorPathConvergenceInputV2 {
  envelope: SyncStateEnvelopeV2;
  releasedRemoteIds: readonly string[];
  localFiles: readonly Pick<LocalFileEntry, "path">[];
  includeFilePath: (path: string) => boolean;
  committedAt: number;
}

type ReleasedFileAnchorPathConvergenceResultV2 =
  | { status: "unchanged"; envelope: SyncStateEnvelopeV2 }
  | { status: "converged"; rebound: number; envelope: SyncStateEnvelopeV2 };

/**
 * Point released file anchors at their stable remote identity's current path.
 *
 * A released file has no local bytes. When the cloud renames or moves that
 * file — also when it moves the containing folder in the same round — the old
 * `lastPath` is a stale projection. Align it before planning so the existing
 * folder-move projection gate only sees anchors that still belong under the
 * source folder and its receipt can keep its mechanical-translation check.
 *
 * Only the evidenced state-only case is handled: the committed remote index
 * is complete, the same remote id still projects to a file, both old and new
 * paths are in sync scope, no real local file occupies the current remote
 * path, and no other anchor already owns the new path or its identity
 * spelling. A real local file at the *old* anchor path does not block the
 * rebind: the released identity has moved away, so its stale base at the old
 * path must follow it and the local file there is left to ordinary planning.
 * Anything else stays untouched; no content, remote id or move action is
 * created here.
 */
export function convergeReleasedFileAnchorPathsV2(
  input: ReleasedFileAnchorPathConvergenceInputV2,
): ReleasedFileAnchorPathConvergenceResultV2 {
  validateEnvelope(input.envelope);
  if (input.envelope.remoteIndex.complete !== true) {
    return { status: "unchanged", envelope: input.envelope };
  }
  const releasedRemoteIds = new Set(input.releasedRemoteIds);
  if (releasedRemoteIds.size === 0) {
    return { status: "unchanged", envelope: input.envelope };
  }

  const state = canonicalPlannerStateFromEnvelopeV2(input.envelope);
  const localPathKeys = new Set(
    input.localFiles.map((entry) => identityPath(entry.path)),
  );
  const anchorPathKeys = new Set<string>();
  for (const anchor of state.fileAnchors) {
    anchorPathKeys.add(identityPath(anchor.lastPath));
  }
  for (const anchor of state.folderAnchors ?? []) {
    anchorPathKeys.add(identityPath(anchor.lastPath));
  }
  const reboundPaths = new Set<string>();
  const nextAnchors: Record<string, SyncAnchorV2> = {
    ...input.envelope.anchors.byAnchorId,
  };
  let rebound = 0;
  for (const anchor of state.fileAnchors) {
    const remoteId = anchor.remoteId;
    if (!remoteId || !releasedRemoteIds.has(remoteId)) continue;
    if (state.remoteNodeById.get(remoteId)?.kind !== "file") continue;
    const remotePath = state.remotePathById.get(remoteId);
    if (remotePath === undefined || remotePath === anchor.lastPath) continue;
    if (
      !input.includeFilePath(anchor.lastPath)
      || !input.includeFilePath(remotePath)
    ) continue;
    const oldPathKey = identityPath(anchor.lastPath);
    const remotePathKey = identityPath(remotePath);
    // A real local file at the current remote path means the release no
    // longer explains the local absence there; leave the identity to the
    // ordinary file planner. A file at the old anchor path is handled by the
    // rebind below (its base is stale for the local file that now sits there).
    if (localPathKeys.has(remotePathKey)) continue;
    if (remotePathKey !== oldPathKey && anchorPathKeys.has(remotePathKey)) {
      continue;
    }
    if (reboundPaths.has(remotePathKey)) continue;
    nextAnchors[anchor.anchorId] = {
      ...anchor,
      lastPath: remotePath,
      confirmedAt: input.committedAt,
      confirmedBy: "released-file-path-convergence",
    };
    reboundPaths.add(remotePathKey);
    rebound += 1;
  }
  if (rebound === 0) {
    return { status: "unchanged", envelope: input.envelope };
  }

  const envelope: SyncStateEnvelopeV2 = {
    ...input.envelope,
    meta: {
      ...input.envelope.meta,
      commitSeq: input.envelope.meta.commitSeq + 1,
      committedAt: input.committedAt,
    },
    anchors: {
      schemaVersion: 2,
      byAnchorId: Object.fromEntries(
        Object.entries(nextAnchors).sort(([left], [right]) =>
          left.localeCompare(right)),
      ),
    },
  };
  validateEnvelope(envelope);
  return { status: "converged", rebound, envelope };
}

interface IdentityRenamePlanOptionsV2 {
  /**
   * Folder identities whose paths will be established by an earlier folder
   * move in the same SyncPlan. This does not mutate the committed envelope.
   */
  projectedFolderIdentities?: readonly {
    path: string;
    remoteId: string;
  }[];
  /**
   * Folder paths this same plan creates before any file move. They carry no
   * committed node yet, so `projectedFolderIdentities` cannot express them
   * (it only accepts a remote node that already exists). A path-identity
   * provider is the only caller: the created collection's id is its path, and
   * the folder create commits before every rename in the same round.
   */
  plannedFolderCreates?: readonly {
    path: string;
    remoteId: string;
  }[];
  /**
   * Device-local host-rename evidence (`fromPath -> toPath`) bound to one
   * committed file identity. It may prove a relocation even when the local
   * content changed; it is single-device evidence and never replaces the
   * remote version, destination and CAS gates below.
   */
  localFileMoveHints?: readonly LocalFolderMoveHintV1[];
  /**
   * Ledger-proven remote identity relocations for this round: old anchor remote
   * id (path-identity provider) -> new remote id/path. Produced only from a
   * verified sidecar ledger plus current local/remote observations; this is a
   * cross-device identity proof, not a local rename hint.
   */
  remoteIdentityMoves?: ReadonlyMap<string, {
    remoteId: string;
    path: string;
  }>;
  /**
   * Identities whose bytes are deliberately not on this device (the user
   * released them to free space). Their local absence is intended, so neither a
   * remote move nor a relocation claimed from content pairing may be planned
   * for them. The remote identity is the stable key; the path covers
   * path-identity providers and records whose id could not be resolved.
   */
  cloudOnlyRemoteIds?: readonly string[];
  cloudOnlyPaths?: readonly string[];
}

/** Plan only identity-proven moves. Execution still requires local/remote CAS. */
export function planIdentityRenamesV2(
  envelope: SyncStateEnvelopeV2,
  localEntries: readonly LocalFileEntry[],
  options: IdentityRenamePlanOptionsV2 = {},
): IdentityRenameActionV2[] {
  return planIdentityRenamesFromStateV2(
    canonicalPlannerStateFromEnvelopeV2(envelope),
    localEntries,
    options,
  );
}

export function planIdentityRenamesFromStateV2(
  state: CanonicalPlannerStateV2,
  localEntries: readonly LocalFileEntry[],
  options: IdentityRenamePlanOptionsV2 = {},
): IdentityRenameActionV2[] {
  const pathByRemoteId = state.remotePathById;
  const remoteIdByPath = new Map([...pathByRemoteId].map(([id, path]) => [normalizeIdentityPath(path), id]));
  const localByPath = new Map(localEntries.map((entry) => [normalizeIdentityPath(entry.path), entry]));
  const cloudOnlyRemoteIdSet = new Set(options.cloudOnlyRemoteIds ?? []);
  const cloudOnlyPathSet = new Set(
    (options.cloudOnlyPaths ?? []).map((path) => normalizeIdentityPath(path)),
  );
  const occupiedAnchoredLocalPaths = new Set(
    state.fileAnchors
      .filter((anchor) => anchor.remoteId)
      .filter((anchor) => !cloudOnlyRemoteIdSet.has(anchor.remoteId!))
      .map((anchor) => normalizeIdentityPath(anchor.lastPath))
      .filter((path) => localByPath.has(path)),
  );
  const unanchoredLocalByContent = new Map<string, LocalFileEntry[]>();
  for (const entry of localEntries) {
    const key = normalizeIdentityPath(entry.path);
    if (occupiedAnchoredLocalPaths.has(key)) continue;
    // A local file at a path this device released means the release no longer
    // holds; it is not free evidence for claiming another identity's move.
    if (cloudOnlyPathSet.has(key)) continue;
    const contentKey = localContentKey(entry.hash, entry.size);
    const matches = unanchoredLocalByContent.get(contentKey) ?? [];
    matches.push(entry);
    unanchoredLocalByContent.set(contentKey, matches);
  }
  const committedFolderIdByPath = new Map<string, string>();
  const committedPathByFolderId = new Map<string, string>();
  for (const [id, path] of pathByRemoteId) {
    if (state.remoteNodeById.get(id)?.kind === "folder") {
      committedFolderIdByPath.set(normalizeIdentityPath(path), id);
      committedPathByFolderId.set(id, path);
    }
  }
  const folderIdByPath = new Map(committedFolderIdByPath);
  const pathByFolderId = new Map(committedPathByFolderId);
  for (const projected of options.projectedFolderIdentities ?? []) {
    const node = state.remoteNodeById.get(projected.remoteId);
    const key = normalizeIdentityPath(projected.path);
    const occupiedId = folderIdByPath.get(key);
    if (node?.kind === "folder" && (!occupiedId || occupiedId === projected.remoteId)) {
      folderIdByPath.set(key, projected.remoteId);
      pathByFolderId.set(projected.remoteId, projected.path);
    }
  }
  // A create this same plan emits before any file move. A committed identity
  // at that path always wins (the create would be withheld as occupied); an
  // occupied identity from another id keeps the move fail-closed, exactly as
  // for a committed folder.
  for (const planned of options.plannedFolderCreates ?? []) {
    const key = normalizeIdentityPath(planned.path);
    if (folderIdByPath.has(key)) continue;
    folderIdByPath.set(key, planned.remoteId);
    pathByFolderId.set(planned.remoteId, planned.path);
  }

  // Host-rename evidence is accepted only while it is still bound to the
  // committed anchor at its source path; a hint that survived a committed
  // move, a scope change or a replaced identity is inert. Claims are indexed
  // by destination so two identities cannot both claim one local file.
  const anchorByRemoteId = new Map<string, SyncAnchorV2>();
  for (const anchor of state.fileAnchors) {
    if (anchor.remoteId) anchorByRemoteId.set(anchor.remoteId, anchor);
  }
  const hintsByRemoteId = new Map<string, LocalFolderMoveHintV1>();
  const hintClaimsByDestination = new Map<string, LocalFolderMoveHintV1[]>();
  for (const hint of options.localFileMoveHints ?? []) {
    if (!sameSyncScope(hint.scope, state.scope)) continue;
    if (hint.toPath === ".trash" || hint.toPath.startsWith(".trash/")) continue;
    const boundAnchor = anchorByRemoteId.get(hint.remoteId);
    if (!boundAnchor
      || normalizeIdentityPath(hint.fromPath)
        !== normalizeIdentityPath(boundAnchor.lastPath)) continue;
    // The record layer keeps one hint per identity; a duplicated entry in
    // corrupted device data must not create a phantom second claim.
    if (hintsByRemoteId.has(hint.remoteId)) continue;
    hintsByRemoteId.set(hint.remoteId, hint);
    const destinationKey = normalizeIdentityPath(hint.toPath);
    const claims = hintClaimsByDestination.get(destinationKey) ?? [];
    claims.push(hint);
    hintClaimsByDestination.set(destinationKey, claims);
  }

  const actions: IdentityRenameActionV2[] = [];
  for (const anchor of state.fileAnchors) {
    // A released identity keeps its anchor but has no local bytes on purpose;
    // every rename/reconcile exit below would read that absence as evidence.
    if (
      anchor.remoteId
        ? cloudOnlyRemoteIdSet.has(anchor.remoteId)
        : cloudOnlyPathSet.has(normalizeIdentityPath(anchor.lastPath))
    ) continue;
    planIdentityRenameForAnchorV2({
      anchor,
      remoteIdentityMove: anchor.remoteId
        ? options.remoteIdentityMoves?.get(anchor.remoteId)
        : undefined,
      state,
      pathByRemoteId,
      remoteIdByPath,
      localByPath,
      unanchoredLocalByContent,
      occupiedAnchoredLocalPaths,
      hintsByRemoteId,
      hintClaimsByDestination,
      folderIdByPath,
      pathByFolderId,
      committedFolderIdByPath,
      committedPathByFolderId,
      actions,
    });
  }
  return actions;
}

/**
 * Plan the identity-rename actions for one anchor of the planner state.
 *
 * Every early exit in this phase means "no further action for this anchor" and
 * is expressed as a plain return: the caller's loop simply moves on to the next
 * anchor. All produced actions are pushed into the shared `actions` array passed
 * by reference, so the phase owns no products of its own.
 */
function planIdentityRenameForAnchorV2(args: {
  anchor: SyncAnchorV2;
  remoteIdentityMove?: { remoteId: string; path: string };
  state: CanonicalPlannerStateV2;
  pathByRemoteId: CanonicalPlannerStateV2["remotePathById"];
  remoteIdByPath: Map<string, string>;
  localByPath: Map<string, LocalFileEntry>;
  unanchoredLocalByContent: Map<string, LocalFileEntry[]>;
  occupiedAnchoredLocalPaths: ReadonlySet<string>;
  hintsByRemoteId: ReadonlyMap<string, LocalFolderMoveHintV1>;
  hintClaimsByDestination: ReadonlyMap<string, readonly LocalFolderMoveHintV1[]>;
  folderIdByPath: Map<string, string>;
  pathByFolderId: Map<string, string>;
  committedFolderIdByPath: Map<string, string>;
  committedPathByFolderId: Map<string, string>;
  actions: IdentityRenameActionV2[];
}): void {
  const {
    anchor,
    remoteIdentityMove,
    state,
    pathByRemoteId,
    remoteIdByPath,
    localByPath,
    unanchoredLocalByContent,
    occupiedAnchoredLocalPaths,
    hintsByRemoteId,
    hintClaimsByDestination,
    folderIdByPath,
    pathByFolderId,
    committedFolderIdByPath,
    committedPathByFolderId,
    actions,
  } = args;
    if (!anchor.remoteId) return;
    const effectiveRemoteId = remoteIdentityMove?.remoteId ?? anchor.remoteId;
    const remote = state.remoteNodeById.get(effectiveRemoteId);
    const remotePath = pathByRemoteId.get(effectiveRemoteId);
    const anchorPathKey = normalizeIdentityPath(anchor.lastPath);
    const occupantId = remoteIdByPath.get(anchorPathKey);
    const occupant = occupantId
      ? state.remoteNodeById.get(occupantId)
      : undefined;
    const oldLocal = localByPath.get(anchorPathKey);
    const matchingLocals = unanchoredLocalByContent.get(
      localContentKey(anchor.contentHash, anchor.size),
    ) ?? [];
    const boundHint = anchor.remoteId
      ? hintsByRemoteId.get(anchor.remoteId)
      : undefined;
    const hintedLocal = boundHint
      ? localByPath.get(normalizeIdentityPath(boundHint.toPath))
      : undefined;

    if (!remote || remote.kind !== "file" || !remotePath) {
      if (
        occupantId
        && occupantId !== anchor.remoteId
        && occupant?.kind === "file"
      ) {
        if (!oldLocal && (matchingLocals.length > 0 || hintedLocal)) {
          // A same-path replacement plus a proven local relocation is still
          // ambiguous: the vanished identity cannot be proven to be the
          // replacement. Content pairing alone missed the edited hint case;
          // the host hint now names the real relocation, so never rebind.
          const relocationLocals = matchingLocals.length > 0
            ? matchingLocals
            : [hintedLocal!];
          actions.push(conflict(
            anchor,
            anchor.lastPath,
            "replacement-with-local-relocation",
            relocationLocals.length === 1
              ? relocationLocals[0].path
              : undefined,
            relocationLocals.length > 1
              ? relocationLocals.map((entry) => entry.path)
              : undefined,
          ));
        } else {
          actions.push({
            type: "reconcile-remote-identity",
            anchorId: anchor.anchorId,
            previousRemoteId: anchor.remoteId,
            remoteId: occupantId,
            path: anchor.lastPath,
            expectedRemoteETag: occupant.eTag ?? "",
          });
        }
        return;
      }
      if (!oldLocal && matchingLocals.length > 0) {
        actions.push(conflict(
          anchor,
          anchor.lastPath,
          "remote-identity-missing",
          matchingLocals.length === 1 ? matchingLocals[0].path : undefined,
          matchingLocals.length > 1
            ? matchingLocals.map((entry) => entry.path)
            : undefined,
        ));
      }
      return;
    }

    if (
      remotePath !== anchor.lastPath
      && occupantId
      && occupantId !== remote.id
    ) {
      actions.push(conflict(
        anchor,
        anchor.lastPath,
        "same-path-identity-occupied",
        remotePath,
      ));
      return;
    }

    // Remote identity moved while local stayed at the anchored path.
    if (remotePath !== anchor.lastPath && oldLocal) {
      // The folded local index can resolve the anchored key to an entry that
      // already carries the remote spelling (a case-only folder rename moved
      // both sides). Nothing is left to move; minting a self move here would
      // record the local parent spelling in an intent the reducer can never
      // receipt (2026-11-25 field report: case-only folder rename on a
      // case-sensitive host left an intent-only moveLocal that blocked the
      // whole device as evidence-corrupt).
      if (nfcPath(oldLocal.path) === nfcPath(remotePath)) return;
      // A file-level move may only carry a FILE-NAME spelling change inside
      // the same byte-identical parent. When the parent itself is a spelling
      // alias, the folder layer owns the divergence (its remote-side twin is
      // `destination-parent-spelling-diverged`); a moveLocal recorded under
      // the local parent spelling can never commit.
      if (
        nfcPath(parentOf(oldLocal.path)) !== nfcPath(parentOf(remotePath))
        && normalizeIdentityPath(parentOf(oldLocal.path))
          === normalizeIdentityPath(parentOf(remotePath))
      ) return;
      const remoteHashKnown = remote.contentHash !== undefined;
      const contentTagComparable =
        !remoteHashKnown
        && anchor.remoteCTag !== undefined
        && remote.cTag !== undefined;
      const localChanged = !localMatchesAnchor(oldLocal, anchor);
      // A unilateral remote move+edit (local unchanged, remote content version
      // advanced) is not a divergence: follow the remote move here and let the
      // ordinary same-path content decision converge the bytes afterwards
      // (file-decision-planner-v2 downloads when local matches the anchor, so
      // the remote version wins). Only a local-side change keeps the fail-
      // closed conflict for the moved path.
      //
      // A case/Unicode-only remote rename folds to the anchored key, so the
      // entry the destination key holds IS `oldLocal` — a spelling alias of the
      // moved identity, never an occupier. Reading it as occupancy produced a
      // false `local-destination-occupied` conflict for every cloud-side
      // capitalization change (2026-11-05, F34 family); only a destination on
      // a different folded path can be occupied by another local file.
      const destinationOccupied = localByPath.has(
        normalizeIdentityPath(remotePath),
      ) && normalizeIdentityPath(remotePath) !== anchorPathKey;
      if (localChanged) {
        // The local side edited its copy in place while the cloud side moved
        // the same identity. When the remote bytes still equal the anchor, the
        // move carried no content change: the final position is the only
        // answer and the local edit is the only new content, so the outcome is
        // unique and followable. `expectedLocal` stays the EDITED bytes — the
        // executor renames on top of them and the ordinary same-path decision
        // uploads them, so no local edit is overwritten by the cloud copy.
        //
        // A remote that also changed content leaves two defensible versions
        // for one path, which stays a divergence (the user decides).
        if (!destinationOccupied && remoteMatchesAnchor(remote, anchor)) {
          actions.push({
            type: "move-local",
            anchorId: anchor.anchorId,
            remoteId: remote.id,
            fromPath: anchor.lastPath,
            toPath: remotePath,
            expectedLocalHash: oldLocal.hash,
            expectedLocalSize: oldLocal.size,
          });
          return;
        }
        actions.push(conflict(
          anchor,
          anchor.lastPath,
          "both-paths-diverged",
          remotePath,
        ));
      } else if (destinationOccupied) {
        actions.push(conflict(
          anchor,
          remotePath,
          "local-destination-occupied",
          anchor.lastPath,
        ));
      } else if (
        remoteIdentityMove
        || remoteHashKnown
        || contentTagComparable
      ) {
        actions.push({
          type: "move-local",
          anchorId: anchor.anchorId,
          remoteId: remote.id,
          fromPath: anchor.lastPath,
          toPath: remotePath,
          expectedLocalHash: oldLocal.hash,
          expectedLocalSize: oldLocal.size,
        });
      } else {
        actions.push({
          type: "verify-move-local",
          anchorId: anchor.anchorId,
          remoteId: remote.id,
          fromPath: anchor.lastPath,
          toPath: remotePath,
          expectedLocalHash: oldLocal.hash,
          expectedLocalSize: oldLocal.size,
        });
      }
      return;
    }

    // Both sides already show the same path. Nothing to move.
    if (remotePath !== anchor.lastPath
      && matchingLocals.length === 1
      && matchingLocals[0].path === remotePath) return;

    // Local disappeared from the anchor path. A host rename hint bound to this
    // committed identity is stronger evidence than content pairing: it proves
    // the relocation even when the local bytes changed. Without a usable hint
    // the historical rule stands — only a unique content-identical candidate
    // may authorize the move.
    if (!oldLocal) {
      const hintResolution = resolveRelocatedLocalHintDestination({
        anchor,
        hint: boundHint,
        remotePath,
        localByPath,
        occupiedAnchoredLocalPaths,
        hintClaimsByDestination,
      });
      if (hintResolution.kind === "conflict") {
        actions.push(hintResolution.action);
        return;
      }
      if (
        hintResolution.kind === "converged"
        || hintResolution.kind === "blocked"
      ) return;
      const hintProven = hintResolution.kind === "move";
      planIdentityRenameForRelocatedLocalV2({
        anchor,
        state,
        remote,
        remotePath,
        matchingLocals: hintProven
          ? [hintResolution.destination]
          : matchingLocals,
        remoteIdByPath,
        // A hint may only land in a committed folder identity. A folder the
        // same plan creates or moves stays with the folder layer (fail closed
        // here) instead of widening this slice into folder projection.
        folderIdByPath: hintProven
          ? committedFolderIdByPath
          : folderIdByPath,
        pathByFolderId: hintProven
          ? committedPathByFolderId
          : pathByFolderId,
        actions,
      });
    }
}

type RelocatedLocalHintResolutionV2 =
  | { kind: "none" }
  | { kind: "blocked" }
  | { kind: "converged" }
  | { kind: "move"; destination: LocalFileEntry }
  | {
      kind: "conflict";
      action: Extract<IdentityRenameActionV2, { type: "conflict" }>;
    };

/**
 * Resolve the destination a host rename hint proves for a vanished local path.
 *
 * The hint index has already bound the hint to the committed anchor and its
 * current source path. This phase only validates the destination against the
 * local scan: a missing destination blocks (the file was deleted after the
 * rename), an anchored occupant and a shared claim block as conflicts, and a
 * destination that already equals the remote path means both sides converged.
 */
function resolveRelocatedLocalHintDestination(args: {
  anchor: SyncAnchorV2;
  hint: LocalFolderMoveHintV1 | undefined;
  remotePath: string;
  localByPath: Map<string, LocalFileEntry>;
  occupiedAnchoredLocalPaths: ReadonlySet<string>;
  hintClaimsByDestination: ReadonlyMap<string, readonly LocalFolderMoveHintV1[]>;
}): RelocatedLocalHintResolutionV2 {
  const {
    anchor,
    hint,
    remotePath,
    localByPath,
    occupiedAnchoredLocalPaths,
    hintClaimsByDestination,
  } = args;
  if (!hint) return { kind: "none" };
  const destinationKey = normalizeIdentityPath(hint.toPath);
  const destination = localByPath.get(destinationKey);
  // The hinted destination disappeared after the rename: falling back to a
  // content-identical copy elsewhere would claim the wrong file. Keep the
  // ordinary deletion/conflict decision instead.
  if (!destination) return { kind: "blocked" };
  const claims = hintClaimsByDestination.get(destinationKey) ?? [];
  if (claims.length > 1) {
    return {
      kind: "conflict",
      action: conflict(
        anchor,
        destination.path,
        "local-identity-ambiguous",
        undefined,
        claims
          .filter((claim) => claim.remoteId !== hint.remoteId)
          .map((claim) => claim.fromPath),
      ),
    };
  }
  if (occupiedAnchoredLocalPaths.has(destinationKey)) {
    return {
      kind: "conflict",
      action: conflict(
        anchor,
        destination.path,
        "local-destination-occupied",
        anchor.lastPath,
      ),
    };
  }
  if (destinationKey === normalizeIdentityPath(remotePath)) {
    return { kind: "converged" };
  }
  return { kind: "move", destination };
}

/**
 * Plan the identity-rename actions for an anchor whose local file left the
 * anchored path (the caller enters this phase only when no local entry
 * occupies `anchor.lastPath`).
 *
 * The caller supplies either the hint-proven destination (one entry) or the
 * historical unique content-identical candidates. Every other shape becomes a
 * fail-closed conflict. Every early exit is a plain return meaning "no further
 * action for this anchor": this phase is the caller's tail statement, so
 * returning here is the same as returning from `planIdentityRenameForAnchorV2`.
 * All produced actions are pushed into the shared `actions` array passed by
 * reference, so the phase owns no products of its own.
 */
function planIdentityRenameForRelocatedLocalV2(args: {
  anchor: SyncAnchorV2;
  state: CanonicalPlannerStateV2;
  remote: RemoteNodeV2;
  remotePath: string;
  matchingLocals: readonly LocalFileEntry[];
  remoteIdByPath: Map<string, string>;
  folderIdByPath: Map<string, string>;
  pathByFolderId: Map<string, string>;
  actions: IdentityRenameActionV2[];
}): void {
  const {
    anchor,
    state,
    remote,
    remotePath,
    matchingLocals,
    remoteIdByPath,
    folderIdByPath,
    pathByFolderId,
    actions,
  } = args;
  if (matchingLocals.length === 0) {
    return;
  }
  if (matchingLocals.length > 1) {
    actions.push(conflict(
      anchor,
      anchor.lastPath,
      "local-identity-ambiguous",
      undefined,
      matchingLocals.map((entry) => entry.path),
    ));
    return;
  }
  const destination = matchingLocals[0];
  if (remotePath !== anchor.lastPath) {
    // Both sides left the anchored path. When both positions still hold the
    // identity (local at `destination.path`, remote at `remotePath`), this is
    // an ordinary cross-path decision, not a dead end: the cloud path rides
    // along so the review surface offers keep-local / keep-remote / keep-both
    // through the settled cross-path chain. Without it the row has no exit.
    actions.push(conflict(
      anchor,
      destination.path,
      "both-paths-diverged",
      remotePath,
    ));
    return;
  }
  if (!remoteMatchesAnchor(remote, anchor)) {
    actions.push(conflict(
      anchor,
      anchor.lastPath,
      "remote-content-changed",
      destination.path,
    ));
    return;
  }
  const occupiedId = remoteIdByPath.get(normalizeIdentityPath(destination.path));
  if (occupiedId && occupiedId !== remote.id) {
    actions.push(conflict(
      anchor,
      destination.path,
      "remote-destination-occupied",
      anchor.lastPath,
    ));
    return;
  }
  const slash = destination.path.lastIndexOf("/");
  const parentPath = slash === -1 ? "" : destination.path.slice(0, slash);
  const parentId = parentPath === ""
    ? state.remoteIndex.filesRootId
    : folderIdByPath.get(normalizeIdentityPath(parentPath));
  if (!parentId) {
    actions.push(conflict(
      anchor,
      destination.path,
      "destination-parent-missing",
      anchor.lastPath,
    ));
    return;
  }
  // The parent resolved by identity alias (NFC + case fold), but this move
  // would be recorded under the local spelling while the committed tree keeps
  // the canonical one: the byte-exact parent receipt can then never commit
  // (field case 2026-10-14 — `Videos/` against index `videos/`). Withhold the
  // remote move and let the folder layer's deferral carry the divergence.
  const canonicalParentPath = parentPath === ""
    ? ""
    : pathByFolderId.get(parentId);
  if (canonicalParentPath !== parentPath) {
    actions.push(conflict(
      anchor,
      destination.path,
      "destination-parent-spelling-diverged",
      anchor.lastPath,
    ));
    return;
  }
  actions.push({
    type: "move-remote",
    anchorId: anchor.anchorId,
    remoteId: remote.id,
    fromPath: anchor.lastPath,
    toPath: destination.path,
    expectedRemoteETag: remote.eTag!,
    newName: destination.path.slice(slash + 1),
    newParentId: parentId,
  });
}

/**
 * Whether a committed remote node still carries the content version its file
 * anchor recorded. The stable identity layer and the occupied-target self-heal
 * gate share this one unchanged-content proof.
 */
export function remoteMatchesAnchor(
  remote: Readonly<RemoteNodeV2>,
  anchor: SyncAnchorV2,
): boolean {
  if (remote.size !== anchor.size) return false;
  if (remote.contentHash) {
    return remote.contentHash === anchor.contentHash;
  }
  if (remote.cTag && anchor.remoteCTag) {
    return remote.cTag === anchor.remoteCTag;
  }
  return Boolean(
    remote.eTag
    && anchor.remoteETag
    && remote.eTag === anchor.remoteETag,
  );
}

function localMatchesAnchor(local: LocalFileEntry, anchor: SyncAnchorV2): boolean {
  return local.hash === anchor.contentHash && local.size === anchor.size;
}

/**
 * Whether a settled legacy identity-move verification may follow the remote
 * path instead of deferring.
 *
 * The producer only enqueues a `verify-move-local` verification while the local
 * file still equals the committed anchor, so any divergence the settlement
 * proves is remote-side. Identity and the local common version are both proven,
 * which is exactly the shape the executor's same-round alignment converges
 * under an A1 receipt ("local target == remote version"); deferring instead
 * re-proves the same facts every round and never moves (the stuck
 * `contentChanged` row). A locally changed file — never enqueued by today's
 * producer — still refuses to follow: overwriting the edit with remote bytes is
 * not a move.
 */
export function identityMoveMayFollowRemoteV2(
  local: Readonly<{ hash: string; size: number }>,
  base: Readonly<{ hash: string; size: number }>,
): boolean {
  return local.hash === base.hash && local.size === base.size;
}

/** One `verify-move-local` verification awaiting its content evidence. */
export interface IdentityMoveVerificationV2 {
  anchorId: string;
  remoteId: string;
  fromPath: string;
  toPath: string;
  local: LocalFileEntry;
  remote: RemoteFileEntry;
  base: BaseFileEntry;
}

/** Download-counter snapshot returned by one identity verification pass. */
export interface IdentityVerificationCountersV2 {
  identityCachedEvidence: number;
  identityDownloads: number;
  remainingDownloadBudget: number;
}

/** One row of the identity settlement's content-verification report. */
interface IdentityVerificationResultV2 {
  path: string;
  outcome: "equal" | "different" | "failed";
  proof?: ContentEqualityProof;
  downloaded: boolean;
  error?: string;
}

/** Budgeted content-hash download adapter, as supplied by the caller. */
type ResolveRemoteContentHashV2 = (
  item: Readonly<SyncPlanItem>,
  progress: { current: number; total: number },
) => Promise<string>;

/**
 * Settle one identity move verification against the current content evidence:
 * the recorded hash, the verified-hash lookup or one budgeted download decide
 * equality, then the verification contributes either the public local-move
 * action or a pending deferral plus one result entry. The caller's containers
 * are threaded by reference; the returned counter snapshot replaces the
 * caller's bindings.
 *
 * Live in the identity-move theme module: the settlement is that theme's own
 * rule (which proven facts authorize following a remote move), not round
 * orchestration. The canonical planner only threads its containers in.
 */
export async function settleIdentityMoveVerificationV2(args: {
  verification: IdentityMoveVerificationV2;
  cachedRemoteContentHashesById:
    | ReadonlyMap<string, string | undefined>
    | undefined;
  resolveRemoteContentHash: ResolveRemoteContentHashV2;
  identityItems: SyncPlanItem[];
  identityResults: IdentityVerificationResultV2[];
  identityProgressTotal: number;
  identityCachedEvidence: number;
  identityDownloads: number;
  remainingDownloadBudget: number;
}): Promise<IdentityVerificationCountersV2> {
  const {
    verification,
    cachedRemoteContentHashesById,
    resolveRemoteContentHash,
    identityItems,
    identityResults,
    identityProgressTotal,
  } = args;
  let {
    identityCachedEvidence,
    identityDownloads,
    remainingDownloadBudget,
  } = args;
  const counters = (): IdentityVerificationCountersV2 => ({
    identityCachedEvidence,
    identityDownloads,
    remainingDownloadBudget,
  });

  let remoteHash = verification.remote.sha256Hash?.toLowerCase();
  let proof: ContentEqualityProof = remoteHash
    ? "remoteSha256"
    : "insufficientEvidence";
  if (!remoteHash) {
    remoteHash = cachedRemoteContentHashesById
      ?.get(verification.remote.driveId)
      ?.toLowerCase();
    if (remoteHash) proof = "verifiedRemoteReceipt";
  }
  let downloadedThisRound = false;
  if (remoteHash) {
    identityCachedEvidence++;
  } else if (remainingDownloadBudget > 0) {
    remainingDownloadBudget--;
    identityDownloads++;
    downloadedThisRound = true;
    try {
      remoteHash = (
        await resolveRemoteContentHash({
          type: SyncActionType.Conflict,
          path: verification.toPath,
          local: verification.local,
          remote: verification.remote,
          reason: "reason.identityMove.verificationFailed",
        }, {
          current: identityDownloads,
          total: identityProgressTotal,
        })
      ).toLowerCase();
      proof = "downloadedSha256";
    } catch (error) {
      identityItems.push(identityMovePendingItem(
        verification.toPath,
        "reason.identityMove.verificationFailed",
      ));
      identityResults.push({
        path: verification.toPath,
        outcome: "failed",
        downloaded: true,
        error: describeError(error),
      });
      return counters();
    }
  } else {
    identityItems.push(identityMovePendingItem(
      verification.toPath,
      "reason.identityMove.verificationFailed",
    ));
    return counters();
  }

  const equal =
    verification.local.hash === verification.base.hash
    && verification.local.size === verification.base.size
    && verification.remote.size === verification.base.size
    && remoteHash === verification.base.hash;
  if (equal) {
    identityItems.push({
      type: SyncActionType.MoveLocalFile,
      path: verification.toPath,
      renameFrom: verification.fromPath,
      local: { ...verification.local },
      remote: { ...verification.remote },
    });
  } else if (identityMoveMayFollowRemoteV2(
    verification.local,
    verification.base,
  )) {
    // Identity and the local common version are both proven; only the remote
    // content advanced. Follow the move and let the executor's same-round
    // alignment converge the bytes under an A1 receipt. The proven remote
    // hash rides along so the executor aligns without a second read.
    identityItems.push({
      type: SyncActionType.MoveLocalFile,
      path: verification.toPath,
      renameFrom: verification.fromPath,
      local: { ...verification.local },
      remote: { ...verification.remote, sha256Hash: remoteHash },
    });
  } else {
    identityItems.push(identityMovePendingItem(
      verification.toPath,
      "reason.identityMove.contentChanged",
    ));
  }
  identityResults.push({
    path: verification.toPath,
    outcome: equal ? "equal" : "different",
    proof,
    downloaded: downloadedThisRound,
  });
  return counters();
}

export function identityMovePendingItem(
  path: string,
  reason: SyncPlanItem["reason"],
): SyncPlanItem {
  return {
    type: SyncActionType.FolderDeferred,
    path,
    reason,
  };
}

function conflict(
  anchor: SyncAnchorV2,
  path: string,
  reason: Extract<IdentityRenameActionV2, { type: "conflict" }>["reason"],
  relatedPath?: string,
  relatedPaths?: string[],
): Extract<IdentityRenameActionV2, { type: "conflict" }> {
  return {
    type: "conflict",
    anchorId: anchor.anchorId,
    path,
    reason,
    ...(relatedPath ? { relatedPath } : {}),
    ...(relatedPaths && relatedPaths.length > 0
      ? { relatedPaths }
      : {}),
  };
}

/** Rename-matching path key: the shared per-round NFC + en-US fold table
 *  (`identityPath`). It is a pure function of the path string, so reusing the
 *  table is byte-identical to folding here and lets the identity plan share
 *  the folds the pre-plan passes already did. */
function normalizeIdentityPath(path: string): string {
  return identityPath(path);
}

function nfcPath(path: string): string {
  return path.normalize("NFC");
}

function parentOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

function localContentKey(hash: string, size: number): string {
  return `${size}:${hash}`;
}

/**
 * True when the local copy of a followed identity carries bytes the cloud never
 * saw: the file stayed at its path and was edited while the cloud moved the
 * same identity. The move must then leave those bytes alone — they are the only
 * new content — and the ordinary same-path decision uploads them next round.
 */
export function localMoveFollowsLocalEdit(
  baseAnchor: Readonly<SyncAnchorV2> | undefined,
  item: Readonly<{
    local?: { hash: string; size: number };
    renameFrom?: string;
  }>,
): boolean {
  return Boolean(
    baseAnchor
    && item.local
    && item.renameFrom
    && baseAnchor.lastPath === item.renameFrom
    && baseAnchor.contentHash.toLowerCase()
      !== item.local.hash.toLowerCase(),
  );
}

/**
 * Whether a settled followed move must record the ANCHOR's content as its base
 * instead of the intent's `expectedLocal`.
 *
 * The planner deliberately keeps the EDIT in `expectedLocal` so the executor
 * renames on top of the user's bytes (see the follow branch above). That field
 * therefore describes the LOCAL side and never proves what the cloud received.
 * The recovery classifier's sha-unknown arm only proves a SIZE, so when the
 * committed anchor holds different content the cloud never saw the edit:
 * recording it as the base claims a common version that does not exist, and the
 * next ordinary same-path round reads local == base == remote and silently
 * skips the upload forever (F46, 2026-12-09 Android field report — 25 B on the
 * device, 4 B in the cloud, no pending indicator).
 *
 * A hash-known settlement is excluded: that arm already proved
 * `remoteMatchesTarget(targetRemote, expectedLocal)`, so `expectedLocal` IS what
 * the cloud holds there.
 */
function settleMoveBaseAgainstAnchor(args: {
  remoteHashKnown: boolean;
  anchorContent: Readonly<{ hash: string; size: number }> | undefined;
  expectedLocal: Readonly<{ hash: string; size: number }>;
}): Readonly<{ hash: string; size: number }> {
  const { remoteHashKnown, anchorContent, expectedLocal } = args;
  if (
    !remoteHashKnown
    && anchorContent
    && anchorContent.hash.toLowerCase() !== expectedLocal.hash.toLowerCase()
  ) {
    return anchorContent;
  }
  return expectedLocal;
}

/**
 * Build the checkpoint half of a followed move that settled against the anchor.
 *
 * `remoteUpserts` is rewritten to describe the ANCHOR's version when the cloud
 * never received the edit, so base and remote stay self-consistent (the
 * admission gate compares `base.size === remote.size`). The move-hint marker
 * follows the same decision: `hintProvenMove` is the only admissible shape for
 * "remote identity moved while the local bytes were edited".
 */
export function buildFollowedMoveCheckpoint(args: {
  path: string;
  sourcePath: string;
  targetRemote: RemoteFileEntry;
  expectedRemote: Readonly<{ exists: boolean; driveId?: string; sha256Hash?: string }>;
  envelope: Readonly<SyncStateEnvelopeV2> | null;
  expectedLocal: Readonly<{ hash: string; size: number }>;
}): MutationCheckpointV1 {
  const { path, sourcePath, targetRemote, expectedRemote, envelope, expectedLocal } = args;
  const base = settleMoveBaseAgainstAnchor({
    remoteHashKnown: expectedRemote.sha256Hash !== undefined,
    anchorContent: committedAnchorContentFor({
      envelope,
      driveId: expectedRemote.exists ? expectedRemote.driveId : undefined,
    }),
    expectedLocal,
  });
  const followEdit = base.hash.toLowerCase() !== expectedLocal.hash.toLowerCase();
  const checkpoint: MutationCheckpointV1 = {
    baseRemovals: [sourcePath],
    baseUpserts: [{ path, hash: base.hash, size: base.size, eTag: targetRemote.eTag }],
    remoteDeletes: [sourcePath],
    remoteUpserts: [
      followEdit
        ? { ...targetRemote, size: base.size, sha256Hash: base.hash }
        : targetRemote,
    ],
    pendingConflictRemovals: [],
    pendingDeleteRemovals: [],
  };
  if (followEdit) checkpoint.fileMoveHintRemovals = [targetRemote.driveId];
  return checkpoint;
}

/**
 * The committed anchor's content for one remote identity, or undefined. Read by
 * `remoteId` like the rest of this module: the anchor is the only record of
 * what the cloud received before this round, so it is the only honest source
 * for a base upsert when `expectedLocal` turned out to carry a local edit
 * (F46, 2026-12-09).
 */
export function committedAnchorContentFor(args: {
  envelope: Readonly<SyncStateEnvelopeV2> | null | undefined;
  driveId: string | undefined;
}): Readonly<{ hash: string; size: number }> | undefined {
  const { envelope, driveId } = args;
  if (!envelope || !driveId) return undefined;
  const anchor = Object.values(envelope.anchors.byAnchorId).find(
    (candidate) => candidate.remoteId === driveId,
  );
  return anchor ? { hash: anchor.contentHash, size: anchor.size } : undefined;
}

/**
 * Whether a followed move must rewrite the local target with the cloud bytes.
 * Aligning over a local edit would destroy it, so callers exclude the edit case
 * before consulting this evidence.
 */
export function moveTargetNeedsAlignment(args: {
  baseAnchor: Readonly<SyncAnchorV2> | undefined;
  item: Readonly<{
    local?: { hash: string; size: number };
    renameFrom?: string;
    remote?: { size: number; cTag?: string };
  }>;
  remoteHash: string | undefined;
  targetEntry: Readonly<{ hash: string; size: number }>;
}): boolean {
  const { baseAnchor, item, remoteHash, targetEntry } = args;
  const localUnchanged = Boolean(
    baseAnchor
    && item.local
    && baseAnchor.lastPath === item.renameFrom
    && baseAnchor.contentHash.toLowerCase() === item.local.hash.toLowerCase(),
  );
  const cTagAdvanced = Boolean(
    localUnchanged
    && baseAnchor!.remoteCTag !== undefined
    && baseAnchor!.remoteCTag !== ""
    && item.remote?.cTag !== undefined
    && item.remote.cTag !== ""
    && baseAnchor!.remoteCTag !== item.remote.cTag,
  );
  return cTagAdvanced
    || (
      remoteHash !== undefined
      && (
        item.remote!.size !== targetEntry.size
        || targetEntry.hash.toLowerCase() !== remoteHash.toLowerCase()
      )
    );
}

/**
 * The conflict row a cross-path identity move contributes, or null when the
 * shape is not a decision (not `both-paths-diverged`, or one side is missing).
 *
 * A cross-path identity move with both sides present is a user decision, not a
 * deferral: the position answer is fixed (the cloud path) while the content has
 * two defensible versions. Producing an ordinary conflict row puts it on the
 * same review surface as every other content conflict — compared sides, diff
 * and the three keep buttons — instead of a row no exit could ever settle.
 */
export function crossPathIdentityConflictItemV2(args: {
  reason: string;
  path: string;
  movedTo: string | undefined;
  localFiles: readonly LocalFileEntry[];
  remoteFilesById: ReadonlyMap<string, RemoteFileEntry>;
}): SyncPlanItem | null {
  const { reason, path, movedTo, localFiles, remoteFilesById } = args;
  if (reason !== "both-paths-diverged" || !movedTo) return null;
  const localSide = localFiles.find((entry) =>
    normalizeIdentityPath(entry.path) === normalizeIdentityPath(path));
  const remoteSide = [...remoteFilesById.values()].find((entry) =>
    normalizeIdentityPath(entry.path) === normalizeIdentityPath(movedTo));
  if (!localSide || !remoteSide) return null;
  return {
    type: SyncActionType.Conflict,
    path,
    local: { ...localSide },
    remote: { ...remoteSide, path: movedTo },
    reason: "reason.identityMove.bothSidesChanged",
    identityMovedTo: movedTo,
  };
}

/**
 * Receipt shape for one cross-path identity settlement ("keep local" or
 * "keep remote"): the tracked identity lives at `targetPath` once the action
 * lands, its base describes the settled content, and the old source path is
 * no longer tracked. `assertFileReceiptShape`'s `moveLocal` case is the only
 * shape that can remove an anchor at one path while creating one at another,
 * and `applyRemoteUpsert` refuses an upsert whose identity had a different
 * committed path unless `remoteDeletes` carries it — hence the four-path
 * pairing below. The hint removal is the marker every executor-built
 * file-move receipt records for the moved identity.
 */
export function buildCrossPathMoveCheckpointV1(input: {
  sourcePath: string;
  targetPath: string;
  /** The identity's entry at its current (moved-to) location with the settled
   *  version token and content facts. */
  remote: RemoteFileEntry;
  settledHash: string;
  settledSize: number;
}): MutationCheckpointV1 {
  return {
    baseUpserts: [{
      path: input.targetPath,
      hash: input.settledHash,
      size: input.settledSize,
      eTag: input.remote.eTag,
    }],
    baseRemovals: [input.sourcePath],
    remoteUpserts: [{ ...input.remote, path: input.targetPath }],
    remoteDeletes: [input.sourcePath],
    pendingConflictRemovals: [],
    pendingDeleteRemovals: [],
    fileMoveHintRemovals: [input.remote.driveId],
  };
}
