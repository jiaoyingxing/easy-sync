import {
  isAnchoredDescendantV2,
  projectRemoteIndexV2,
  translateAnchoredPathV2,
} from "./remote-index-v2";
import { identityPath } from "./recovery-anchor-v2";
import {
  validateEnvelope,
  type FolderAnchorV2,
  type SyncStateEnvelopeV2,
} from "./state-envelope-v2";
import type { LocalFileEntry, LocalFolderEntry } from "./types";

/** One stale folder anchor whose committed spelling can move to the spelling
 *  both sides already use, without any local or remote write. */
interface ConvergedFolderAnchorSpellingV2 {
  readonly anchorId: string;
  readonly remoteId: string;
  readonly fromPath: string;
  readonly toPath: string;
}

type FolderAnchorSpellingConvergenceResultV2 =
  | {
      status: "accepted";
      convergedFolderAnchors: number;
      convergedFileAnchors: number;
      envelope: SyncStateEnvelopeV2;
    }
  | {
      status: "rejected";
      reason: "source-changed" | "projection-changed";
    };

interface DeriveInputV2 {
  envelope: Pick<
    SyncStateEnvelopeV2,
    "remoteIndex" | "anchors" | "folderAnchors" | "scope"
  >;
  localFiles: readonly LocalFileEntry[];
  localFolders: readonly LocalFolderEntry[];
  localFolderScanComplete: boolean;
  includeFolderPath?: (path: string) => boolean;
  preserveFolderPath?: (path: string) => boolean;
}

/**
 * Derive folder anchors whose recorded spelling is stale because BOTH sides
 * already use the same spelling. A case-only folder rename first fails closed
 * in the folder planner (local-rename-evidence-conflict / target-occupied);
 * once the user makes both sides identical, only the committed anchor keeps the
 * old spelling and every later round repeats the same conflict forever.
 *
 * This is the narrow, provable slice of the folder-layer convergence gap:
 * - the anchored remote folder still exists under the same remote identity and
 *   its parent is unchanged (this is a spelling change, not a real move);
 * - the committed and remote paths are identity-equal but not NFC-equal
 *   (case-only), so the conflict is purely spelling;
 * - a local folder exists at the remote canonical spelling exactly, and no
 *   local file occupies that identity;
 * - both spellings stay inside the sync scope.
 *
 * The result authorizes one state-only subtree rebind; it never writes the
 * vault or the remote.
 */
export function deriveConvergedFolderAnchorSpellingsV2(
  input: DeriveInputV2,
): ConvergedFolderAnchorSpellingV2[] {
  if (!input.localFolderScanComplete) return [];
  if (input.envelope.remoteIndex.complete !== true) return [];
  if (!input.envelope.folderAnchors) return [];

  const pathById = projectRemoteIndexV2(input.envelope.remoteIndex);
  const localFoldersByIdentity = new Map<string, string>();
  for (const folder of input.localFolders) {
    const key = identityPath(folder.path);
    const previous = localFoldersByIdentity.get(key);
    // Two local folders differing only by spelling make the local fact
    // ambiguous; the planner rejects that scan shape on its own.
    if (previous !== undefined && previous !== folder.path) return [];
    localFoldersByIdentity.set(key, folder.path);
  }
  const localFileIdentities = new Set(
    input.localFiles.map((entry) => identityPath(entry.path)),
  );
  const include = input.includeFolderPath ?? (() => true);
  const preserve = input.preserveFolderPath ?? (() => false);

  const candidates: ConvergedFolderAnchorSpellingV2[] = [];
  for (const anchor of Object.values(input.envelope.folderAnchors.byAnchorId)) {
    const node = input.envelope.remoteIndex.itemsById[anchor.remoteId];
    const remotePath = pathById.get(anchor.remoteId);
    if (!node || node.kind !== "folder" || remotePath === undefined) continue;
    if (nfcPath(anchor.lastPath) === nfcPath(remotePath)) continue;
    if (identityPath(anchor.lastPath) !== identityPath(remotePath)) continue;
    // A changed parent identity makes this a real move, not a spelling edit;
    // leave it to the ordinary folder-move planner.
    if (anchor.parentRemoteId !== node.parentId) continue;
    if (!include(anchor.lastPath) || !include(remotePath)) continue;
    if (preserve(anchor.lastPath) || preserve(remotePath)) continue;
    const localPath = localFoldersByIdentity.get(identityPath(remotePath));
    if (!localPath || nfcPath(localPath) !== nfcPath(remotePath)) continue;
    if (localFileIdentities.has(identityPath(remotePath))) continue;
    candidates.push({
      anchorId: anchor.anchorId,
      remoteId: anchor.remoteId,
      fromPath: anchor.lastPath,
      toPath: remotePath,
    });
  }
  if (candidates.length === 0) return [];

  // A nested candidate is already covered by translating the outer subtree;
  // keeping it would rebind the same anchor twice.
  const roots = candidates.filter((candidate) => !candidates.some((other) =>
    other !== candidate
    && isAnchoredDescendantV2(candidate.fromPath, other.fromPath)));
  return roots.sort((left, right) =>
    pathDepth(left.fromPath) - pathDepth(right.fromPath)
    || left.fromPath.localeCompare(right.fromPath));
}

/**
 * Derive folder anchors whose committed path is stale because BOTH sides
 * already use the same non-case destination. This is the same-destination
 * counterpart of the case-only spelling convergence: the remote folder is still
 * the anchored identity, its parent did not change, the local folder is already
 * at the remote destination, and every anchored descendant still exists below
 * it with the same bytes.
 *
 * The ordinary planner would otherwise emit `both-sides-moved`; the existing
 * location-choice snapshot cannot even build when the local and remote
 * destinations coincide (it filters both out as "the other side"). The result
 * authorizes one state-only subtree rebind; it never writes the vault or the
 * remote.
 *
 * Kept deliberately narrow: no content merge, no target occupied by another
 * anchor, no old-path survivor, no parent move, no WebDAV (the executor gates
 * this pass to stable-id providers).
 */
export function deriveSameDestinationFolderAnchorRebindsV2(
  input: DeriveInputV2,
): ConvergedFolderAnchorSpellingV2[] {
  if (!input.localFolderScanComplete) return [];
  if (input.envelope.remoteIndex.complete !== true) return [];
  if (!input.envelope.folderAnchors) return [];

  const pathById = projectRemoteIndexV2(input.envelope.remoteIndex);
  const remotePathsByIdentity = new Map<string, string>();
  for (const path of pathById.values()) {
    const key = identityPath(path);
    const previous = remotePathsByIdentity.get(key);
    if (previous !== undefined && previous !== path) return [];
    remotePathsByIdentity.set(key, path);
  }
  const localFoldersByIdentity = new Map<string, string>();
  for (const folder of input.localFolders) {
    const key = identityPath(folder.path);
    const previous = localFoldersByIdentity.get(key);
    if (previous !== undefined && previous !== folder.path) return [];
    localFoldersByIdentity.set(key, folder.path);
  }
  const localFilesByIdentity = new Set(
    input.localFiles.map((entry) => identityPath(entry.path)),
  );
  const localFilesByNfc = new Map(
    input.localFiles.map((entry) => [nfcPath(entry.path), entry]),
  );
  const localFolderNfc = new Set(
    input.localFolders.map((entry) => nfcPath(entry.path)),
  );
  const anchoredPaths = new Set(
    Object.values(input.envelope.folderAnchors.byAnchorId)
      .map((anchor) => identityPath(anchor.lastPath)),
  );
  const include = input.includeFolderPath ?? (() => true);
  const preserve = input.preserveFolderPath ?? (() => false);
  const candidates: ConvergedFolderAnchorSpellingV2[] = [];

  for (const anchor of Object.values(input.envelope.folderAnchors.byAnchorId)) {
    const node = input.envelope.remoteIndex.itemsById[anchor.remoteId];
    const remotePath = pathById.get(anchor.remoteId);
    if (!node || node.kind !== "folder" || remotePath === undefined) continue;
    if (nfcPath(anchor.lastPath) === nfcPath(remotePath)) continue;
    // Case-only spelling is the other convergence's slice.
    if (identityPath(anchor.lastPath) === identityPath(remotePath)) continue;
    // A changed parent is a real move, not a same-destination rename.
    if (anchor.parentRemoteId !== node.parentId) continue;
    if (!include(anchor.lastPath) || !include(remotePath)) continue;
    if (preserve(anchor.lastPath) || preserve(remotePath)) continue;
    // The old path must be gone on both sides; a surviving copy or a
    // replacement object makes the final state ambiguous.
    if (localFoldersByIdentity.has(identityPath(anchor.lastPath))) continue;
    if (localFilesByIdentity.has(identityPath(anchor.lastPath))) continue;
    if (remotePathsByIdentity.has(identityPath(anchor.lastPath))) continue;
    // The target must be a local folder with the exact remote spelling, not a
    // file, and not another anchor's path.
    const localPath = localFoldersByIdentity.get(identityPath(remotePath));
    if (!localPath || nfcPath(localPath) !== nfcPath(remotePath)) continue;
    if (localFilesByIdentity.has(identityPath(remotePath))) continue;
    if (anchoredPaths.has(identityPath(remotePath))) continue;
    // Exact local topology: every anchored descendant must be present at the
    // destination and no unanchored entry may hide there. This is stricter than
    // the planner's "safe move" test on purpose — a same-destination rebind
    // must not adopt a different local folder that merely contains some of the
    // same files.
    const anchoredFileCount = Object.values(input.envelope.anchors.byAnchorId)
      .filter((fileAnchor) =>
        isAnchoredDescendantV2(fileAnchor.lastPath, anchor.lastPath)).length;
    const localFileCount = input.localFiles.filter((entry) =>
      isAnchoredDescendantV2(entry.path, remotePath)).length;
    if (localFileCount !== anchoredFileCount) continue;
    const anchoredFolderCount = Object.values(
      input.envelope.folderAnchors.byAnchorId,
    ).filter((folderAnchor) =>
      folderAnchor.anchorId !== anchor.anchorId
      && isAnchoredDescendantV2(folderAnchor.lastPath, anchor.lastPath)).length;
    const localFolderCount = input.localFolders.filter((entry) =>
      isAnchoredDescendantV2(entry.path, remotePath)).length;
    if (localFolderCount !== anchoredFolderCount) continue;
    // The whole anchored subtree must still project to the destination in the
    // committed remote index and be present locally with the same bytes.
    if (!remoteSubtreeProjectsToDestination(anchor, remotePath, pathById, input.envelope)) {
      continue;
    }
    if (!localSubtreeMatchesAtDestination(
      anchor,
      remotePath,
      input.envelope,
      localFilesByNfc,
      localFolderNfc,
    )) continue;
    candidates.push({
      anchorId: anchor.anchorId,
      remoteId: anchor.remoteId,
      fromPath: anchor.lastPath,
      toPath: remotePath,
    });
  }
  if (candidates.length === 0) return [];

  const roots = candidates.filter((candidate) => !candidates.some((other) =>
    other !== candidate
    && isAnchoredDescendantV2(candidate.fromPath, other.fromPath)));
  return roots.sort((left, right) =>
    pathDepth(left.fromPath) - pathDepth(right.fromPath)
    || left.fromPath.localeCompare(right.fromPath));
}

/**
 * Derive folder anchors whose remote identity survived a replacement parent:
 * the parent folder id was retired while this child folder id moved under a
 * renamed/new parent. The old path is gone on both sides and every tracked
 * descendant already lives under the live remote destination — still spelled
 * under the old relative path or already rebound there — with local bytes
 * matching. This is the cross-device tail of PC rename + keep-both + delete
 * of the recreated old folder; ordinary planning otherwise locks the old
 * anchor into execution-phase delete deferrals forever.
 *
 * Kept deliberately narrow: changed parent only, old parent identity absent
 * from the complete remote index, old parent path gone on both sides, target
 * local/remote subtrees byte-complete and conflict-free. State-only; never
 * writes Vault or provider content.
 */
export function deriveMovedFolderAnchorRebindsV2(
  input: DeriveInputV2,
): ConvergedFolderAnchorSpellingV2[] {
  if (!input.localFolderScanComplete) return [];
  if (input.envelope.remoteIndex.complete !== true) return [];
  if (!input.envelope.folderAnchors) return [];

  const pathById = projectRemoteIndexV2(input.envelope.remoteIndex);
  const remotePathsByIdentity = new Map<string, string>();
  for (const path of pathById.values()) {
    const key = identityPath(path);
    const previous = remotePathsByIdentity.get(key);
    if (previous !== undefined && previous !== path) return [];
    remotePathsByIdentity.set(key, path);
  }
  const localFoldersByIdentity = new Map<string, string>();
  for (const folder of input.localFolders) {
    const key = identityPath(folder.path);
    const previous = localFoldersByIdentity.get(key);
    if (previous !== undefined && previous !== folder.path) return [];
    localFoldersByIdentity.set(key, folder.path);
  }
  const localFilesByIdentity = new Set(
    input.localFiles.map((entry) => identityPath(entry.path)),
  );
  const localFilesByNfc = new Map(
    input.localFiles.map((entry) => [nfcPath(entry.path), entry]),
  );
  const localFolderNfc = new Set(
    input.localFolders.map((entry) => nfcPath(entry.path)),
  );
  const folderAnchors = Object.values(input.envelope.folderAnchors.byAnchorId);
  const fileAnchors = Object.values(input.envelope.anchors.byAnchorId);
  const anchoredFolderPaths = new Set(
    folderAnchors.map((anchor) => identityPath(anchor.lastPath)),
  );
  const anchoredFilePaths = new Set(
    fileAnchors.map((anchor) => identityPath(anchor.lastPath)),
  );
  const include = input.includeFolderPath ?? (() => true);
  const preserve = input.preserveFolderPath ?? (() => false);
  const pathAbsentBothSides = (path: string): boolean =>
    !localFoldersByIdentity.has(identityPath(path))
    && !localFilesByIdentity.has(identityPath(path))
    && !remotePathsByIdentity.has(identityPath(path));
  const candidates: ConvergedFolderAnchorSpellingV2[] = [];

  for (const anchor of folderAnchors) {
    const node = input.envelope.remoteIndex.itemsById[anchor.remoteId];
    const remotePath = pathById.get(anchor.remoteId);
    if (!node || node.kind !== "folder" || remotePath === undefined) continue;
    if (nfcPath(anchor.lastPath) === nfcPath(remotePath)) continue;
    // Same-parent path changes belong to the existing same-destination slice.
    if (anchor.parentRemoteId === node.parentId) continue;
    if (!include(anchor.lastPath) || !include(remotePath)) continue;
    if (preserve(anchor.lastPath) || preserve(remotePath)) continue;
    if (!pathAbsentBothSides(anchor.lastPath)) continue;
    if (input.localFiles.some((entry) =>
      isAtOrBelow(entry.path, anchor.lastPath))) continue;
    if (input.localFolders.some((entry) =>
      isAtOrBelow(entry.path, anchor.lastPath))) continue;
    if ([...pathById.values()].some((path) =>
      isAtOrBelow(path, anchor.lastPath))) continue;
    const localPath = localFoldersByIdentity.get(identityPath(remotePath));
    if (!localPath || nfcPath(localPath) !== nfcPath(remotePath)) continue;
    if (localFilesByIdentity.has(identityPath(remotePath))) continue;
    if (anchoredFolderPaths.has(identityPath(remotePath))) continue;
    if (anchoredFilePaths.has(identityPath(remotePath))) continue;

    // The replaced parent identity must be gone from the complete remote
    // index, and every old parent path must be absent on both sides. A live
    // old parent is an ordinary reparent/move and stays with the planner.
    const oldParentId = anchor.parentRemoteId;
    if (!oldParentId) continue;
    if (input.envelope.remoteIndex.itemsById[oldParentId] !== undefined) continue;
    const oldParentAnchorPaths = folderAnchors
      .filter((candidate) => candidate.remoteId === oldParentId)
      .map((candidate) => candidate.lastPath);
    const impliedOldParent = parentPath(anchor.lastPath);
    if (impliedOldParent.length > 0) oldParentAnchorPaths.push(impliedOldParent);
    if (oldParentAnchorPaths.length === 0) continue;
    let oldParentGone = true;
    for (const parentAnchorPath of oldParentAnchorPaths) {
      if (!include(parentAnchorPath) || preserve(parentAnchorPath)) {
        oldParentGone = false;
        break;
      }
      if (!pathAbsentBothSides(parentAnchorPath)) {
        oldParentGone = false;
        break;
      }
    }
    if (!oldParentGone) continue;

    // The new parent must be a live remote folder, present locally with the
    // exact spelling, and not claimed by a conflicting anchor.
    const newParentNode = input.envelope.remoteIndex.itemsById[node.parentId];
    const newParentPath = pathById.get(node.parentId);
    if (!newParentNode || newParentNode.kind !== "folder"
      || newParentPath === undefined) continue;
    if (!include(newParentPath) || preserve(newParentPath)) continue;
    const localNewParent = localFoldersByIdentity.get(identityPath(newParentPath));
    if (!localNewParent || nfcPath(localNewParent) !== nfcPath(newParentPath)) {
      continue;
    }
    if (localFilesByIdentity.has(identityPath(newParentPath))) continue;
    if (folderAnchors.some((candidate) =>
      candidate.anchorId !== anchor.anchorId
      && identityPath(candidate.lastPath) === identityPath(newParentPath)
      && candidate.remoteId !== node.parentId)) continue;
    if (folderAnchors.some((candidate) =>
      candidate.remoteId === node.parentId
      && identityPath(candidate.lastPath) !== identityPath(newParentPath))) {
      continue;
    }

    // Every tracked identity inside the live remote subtree must already be
    // spelled under the old path or the live destination; mixed/foreign paths
    // stay ambiguous.
    const subtreeIds = new Set<string>();
    for (const [id, path] of pathById) {
      if (isAtOrBelow(path, remotePath)) subtreeIds.add(id);
    }
    let descendantFolderCount = 0;
    let descendantFileCount = 0;
    let valid = true;
    for (const descendant of folderAnchors) {
      if (descendant.anchorId === anchor.anchorId) continue;
      if (!subtreeIds.has(descendant.remoteId)) continue;
      const underOld = isAnchoredDescendantV2(descendant.lastPath, anchor.lastPath);
      const underNew = isAnchoredDescendantV2(descendant.lastPath, remotePath);
      if (!underOld && !underNew) {
        valid = false;
        break;
      }
      const descendantNode = input.envelope.remoteIndex.itemsById[descendant.remoteId];
      const descendantPath = pathById.get(descendant.remoteId);
      const expectedRemotePath = underOld
        ? translateAnchoredPathV2(descendant.lastPath, anchor.lastPath, remotePath)
        : descendant.lastPath;
      if (
        !descendantNode
        || descendantNode.kind !== "folder"
        || descendantPath !== expectedRemotePath
        || (underNew && descendant.parentRemoteId !== descendantNode.parentId)
        || !localFolderNfc.has(nfcPath(expectedRemotePath))
      ) {
        valid = false;
        break;
      }
      descendantFolderCount++;
    }
    if (!valid) continue;
    for (const descendant of fileAnchors) {
      if (!descendant.remoteId) {
        if (isAnchoredDescendantV2(descendant.lastPath, anchor.lastPath)
          || isAnchoredDescendantV2(descendant.lastPath, remotePath)) {
          valid = false;
          break;
        }
        continue;
      }
      if (!subtreeIds.has(descendant.remoteId)) {
        if (isAnchoredDescendantV2(descendant.lastPath, anchor.lastPath)
          || isAnchoredDescendantV2(descendant.lastPath, remotePath)) {
          valid = false;
          break;
        }
        continue;
      }
      const underOld = isAnchoredDescendantV2(descendant.lastPath, anchor.lastPath);
      const underNew = isAnchoredDescendantV2(descendant.lastPath, remotePath);
      if (!underOld && !underNew) {
        valid = false;
        break;
      }
      const descendantNode = input.envelope.remoteIndex.itemsById[descendant.remoteId];
      const descendantPath = pathById.get(descendant.remoteId);
      const expectedRemotePath = underOld
        ? translateAnchoredPathV2(descendant.lastPath, anchor.lastPath, remotePath)
        : descendant.lastPath;
      const local = localFilesByNfc.get(nfcPath(expectedRemotePath));
      if (
        !descendantNode
        || descendantNode.kind !== "file"
        || descendantPath !== expectedRemotePath
        || !local
        || local.hash !== descendant.contentHash
        || local.size !== descendant.size
      ) {
        valid = false;
        break;
      }
      descendantFileCount++;
    }
    if (!valid) continue;
    if (input.localFiles.filter((entry) =>
      isAnchoredDescendantV2(entry.path, remotePath)).length !== descendantFileCount) {
      continue;
    }
    if (input.localFolders.filter((entry) =>
      isAnchoredDescendantV2(entry.path, remotePath)).length
      !== descendantFolderCount) continue;

    candidates.push({
      anchorId: anchor.anchorId,
      remoteId: anchor.remoteId,
      fromPath: anchor.lastPath,
      toPath: remotePath,
    });
  }
  if (candidates.length === 0) return [];

  const roots = candidates.filter((candidate) => !candidates.some((other) =>
    other !== candidate
    && isAnchoredDescendantV2(candidate.fromPath, other.fromPath)));
  return roots.sort((left, right) =>
    pathDepth(left.fromPath) - pathDepth(right.fromPath)
    || left.fromPath.localeCompare(right.fromPath));
}

function parentPath(path: string): string {
  const separator = path.lastIndexOf("/");
  return separator < 0 ? "" : path.slice(0, separator);
}

function remoteSubtreeProjectsToDestination(
  anchor: FolderAnchorV2,
  targetPath: string,
  pathById: ReadonlyMap<string, string>,
  envelope: Pick<SyncStateEnvelopeV2, "remoteIndex" | "anchors" | "folderAnchors">,
): boolean {
  for (const folderAnchor of Object.values(envelope.folderAnchors?.byAnchorId ?? {})) {
    if (!isAtOrBelow(folderAnchor.lastPath, anchor.lastPath)) continue;
    const node = envelope.remoteIndex.itemsById[folderAnchor.remoteId];
    if (
      !node
      || node.kind !== "folder"
      || pathById.get(folderAnchor.remoteId)
        !== translateAnchoredPathV2(
          folderAnchor.lastPath,
          anchor.lastPath,
          targetPath,
        )
    ) return false;
  }
  for (const fileAnchor of Object.values(envelope.anchors.byAnchorId)) {
    if (!isAnchoredDescendantV2(fileAnchor.lastPath, anchor.lastPath)) continue;
    if (!fileAnchor.remoteId) return false;
    const node = envelope.remoteIndex.itemsById[fileAnchor.remoteId];
    if (
      !node
      || node.kind !== "file"
      || pathById.get(fileAnchor.remoteId)
        !== translateAnchoredPathV2(
          fileAnchor.lastPath,
          anchor.lastPath,
          targetPath,
        )
    ) return false;
  }
  return true;
}

function localSubtreeMatchesAtDestination(
  anchor: FolderAnchorV2,
  targetPath: string,
  envelope: Pick<SyncStateEnvelopeV2, "anchors" | "folderAnchors">,
  localFilesByNfc: ReadonlyMap<string, LocalFileEntry>,
  localFolderNfc: ReadonlySet<string>,
): boolean {
  for (const fileAnchor of Object.values(envelope.anchors.byAnchorId)) {
    if (!isAnchoredDescendantV2(fileAnchor.lastPath, anchor.lastPath)) continue;
    const translated = translateAnchoredPathV2(
      fileAnchor.lastPath,
      anchor.lastPath,
      targetPath,
    );
    const local = localFilesByNfc.get(nfcPath(translated));
    if (
      !local
      || local.hash !== fileAnchor.contentHash
      || local.size !== fileAnchor.size
    ) return false;
  }
  for (const folderAnchor of Object.values(envelope.folderAnchors?.byAnchorId ?? {})) {
    if (folderAnchor.anchorId === anchor.anchorId) continue;
    if (!isAnchoredDescendantV2(folderAnchor.lastPath, anchor.lastPath)) continue;
    const translated = translateAnchoredPathV2(
      folderAnchor.lastPath,
      anchor.lastPath,
      targetPath,
    );
    if (!localFolderNfc.has(nfcPath(translated))) return false;
  }
  return true;
}

/**
 * Pure state-only rebind of one reviewed folder path convergence. Every anchor
 * still under the source subtree must project exactly to its translated path in
 * the committed remote index — the same byte-exact descendant projection the
 * folder move reducer requires from a receipt. Any mismatch rejects the whole
 * rebind (fail closed) instead of leaving half the subtree under the old path.
 * Descendants already rebound to the destination stay in place.
 *
 * No provider mutation is authorized and no remote node is added or removed:
 * the remote index already describes the destination.
 */
export function applyConvergedFolderAnchorSpellingV2(
  envelope: SyncStateEnvelopeV2,
  reviewed: Readonly<ConvergedFolderAnchorSpellingV2>,
  confirmedAt: number,
  nextCommitSeq = envelope.meta.commitSeq + 1,
): FolderAnchorSpellingConvergenceResultV2 {
  const reject = (
    reason: Extract<
      FolderAnchorSpellingConvergenceResultV2,
      { status: "rejected" }
    >["reason"],
  ): FolderAnchorSpellingConvergenceResultV2 => ({ status: "rejected", reason });
  if (envelope.remoteIndex.complete !== true || !envelope.folderAnchors) {
    return reject("source-changed");
  }
  const current = envelope.folderAnchors.byAnchorId[reviewed.anchorId];
  const node = envelope.remoteIndex.itemsById[reviewed.remoteId];
  const pathById = projectRemoteIndexV2(envelope.remoteIndex);
  const rootPath = pathById.get(reviewed.remoteId);
  if (
    !current
    || current.remoteId !== reviewed.remoteId
    || current.lastPath !== reviewed.fromPath
    || !node
    || node.kind !== "folder"
    || rootPath === undefined
    || nfcPath(rootPath) !== nfcPath(reviewed.toPath)
  ) return reject("source-changed");

  const nextFolderAnchors: Record<string, FolderAnchorV2> = {
    ...envelope.folderAnchors.byAnchorId,
  };
  let convergedFolderAnchors = 0;
  for (const anchor of Object.values(nextFolderAnchors)) {
    if (!isAtOrBelow(anchor.lastPath, reviewed.fromPath)) continue;
    const translated = translateAnchoredPathV2(
      anchor.lastPath,
      reviewed.fromPath,
      rootPath,
    );
    const anchorNode = envelope.remoteIndex.itemsById[anchor.remoteId];
    if (
      pathById.get(anchor.remoteId) !== translated
      || !anchorNode
      || anchorNode.kind !== "folder"
    ) return reject("projection-changed");
    nextFolderAnchors[anchor.anchorId] = {
      ...anchor,
      lastPath: translated,
      parentRemoteId: anchorNode.parentId,
      ...(anchorNode.eTag !== undefined ? { remoteETag: anchorNode.eTag } : {}),
      confirmedGeneration: nextCommitSeq,
      confirmedAt,
    };
    convergedFolderAnchors++;
  }
  if (convergedFolderAnchors === 0) return reject("source-changed");

  const nextFileAnchors = { ...envelope.anchors.byAnchorId };
  let convergedFileAnchors = 0;
  for (const anchor of Object.values(nextFileAnchors)) {
    if (!isAnchoredDescendantV2(anchor.lastPath, reviewed.fromPath)) continue;
    const translated = translateAnchoredPathV2(
      anchor.lastPath,
      reviewed.fromPath,
      rootPath,
    );
    if (!anchor.remoteId || pathById.get(anchor.remoteId) !== translated) {
      return reject("projection-changed");
    }
    nextFileAnchors[anchor.anchorId] = {
      ...anchor,
      lastPath: translated,
      confirmedAt,
      confirmedBy: "folder-spelling-convergence",
    };
    convergedFileAnchors++;
  }

  const next: SyncStateEnvelopeV2 = {
    ...envelope,
    meta: {
      ...envelope.meta,
      commitSeq: nextCommitSeq,
      committedAt: confirmedAt,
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
    status: "accepted",
    convergedFolderAnchors,
    convergedFileAnchors,
    envelope: next,
  };
}

/** Apply every reviewed spelling convergence in order; any rejection voids
 *  the whole batch so a later root never commits alone. All reviews belong to
 *  one state commit, so every rebind confirms the same next commit sequence. */
export function applyConvergedFolderSpellingReviewsV2(
  envelope: SyncStateEnvelopeV2,
  reviews: readonly ConvergedFolderAnchorSpellingV2[],
  confirmedAt: number,
): {
  envelope: SyncStateEnvelopeV2;
  folderAnchors: number;
  fileAnchors: number;
} | null {
  let current = envelope;
  let folderAnchors = 0;
  let fileAnchors = 0;
  const nextCommitSeq = envelope.meta.commitSeq + 1;
  for (const review of reviews) {
    const applied = applyConvergedFolderAnchorSpellingV2(
      current,
      review,
      confirmedAt,
      nextCommitSeq,
    );
    if (applied.status !== "accepted") return null;
    current = applied.envelope;
    folderAnchors += applied.convergedFolderAnchors;
    fileAnchors += applied.convergedFileAnchors;
  }
  return { envelope: current, folderAnchors, fileAnchors };
}

function nfcPath(path: string): string {
  return path.normalize("NFC");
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
