import { projectRemoteIndexV2 } from "./remote-index-v2";
import { identityPath } from "./recovery-anchor-v2";
import {
  sameSyncScope,
  type LocalFileEntry,
  type LocalFolderMoveHintV1,
} from "./types";
import {
  validateEnvelope,
  type SyncAnchorV2,
  type SyncStateEnvelopeV2,
} from "./state-envelope-v2";

/** Facts the collision convergence needs. The caller owns the completeness of
 *  the committed remote index; this pure module never reads the Vault or the
 *  provider. */
interface DeadFileAnchorCollisionInputV2 {
  envelope: SyncStateEnvelopeV2;
  includeFilePath?: (path: string) => boolean;
  committedAt: number;
  /**
   * Local scan and host move-hint evidence for the second shape below. When
   * omitted (recovery callers), only the original live-identity collision
   * branch runs.
   */
  localFiles?: readonly LocalFileEntry[];
  localFileMoveHints?: readonly LocalFolderMoveHintV1[];
}

type DeadFileAnchorCollisionResultV2 =
  | {
      status: "converged";
      retired: number;
      envelope: SyncStateEnvelopeV2;
    }
  | { status: "unchanged"; envelope: SyncStateEnvelopeV2 };

/**
 * Retire the provably dead file anchors that otherwise block the ordinary
 * convergence path.
 *
 * `applyBaseUpsert` refuses a checkpoint when the remote identity now projected
 * at a path already owns an anchor elsewhere (`prior`) while a different anchor
 * still claims that path (`pathCollision`). This is the shape a receipted
 * download leaves behind when the remote file at its path is a different
 * identity from the path's recorded one, and that recorded identity is gone.
 *
 * Only mechanical, evidenced cases are handled: the committed remote index is
 * complete and every dead anchor retired here has a remote id that no longer
 * exists anywhere in that index. That remote id must satisfy one of two
 * shapes:
 *
 * 1. The original receipt-collision shape: exactly one file is projected at
 *    the path, a prior anchor for that remote identity exists elsewhere, and
 *    every competing anchor at the path is dead.
 * 2. A host-hinted move whose target is occupied only by one dead file anchor:
 *    one bound file-move hint claims the target, the source anchor still owns
 *    its live remote file at the old path, the moved local file exists at the
 *    target and the source is locally absent, and no live remote identity is
 *    projected at the target.
 *
 * Those anchors are dead records; retiring them is state-only and lets the
 * ordinary planner or the already-verified receipt decide what the path now
 * means. Every other shape — a live competing identity, a path-only anchor, a
 * live target, an ambiguous hint target, a folder at the path — is left
 * exactly as it was.
 *
 * This is the file-anchor counterpart of the existing same-path folder
 * replacement convergence. It does not choose content, move a path, or alter a
 * base: after the dead claim is gone the ordinary reducer still has to accept
 * the receipt, and the ordinary planner still has to plan every file action.
 */
export function convergeDeadFileAnchorCollisionsV2(
  input: DeadFileAnchorCollisionInputV2,
): DeadFileAnchorCollisionResultV2 {
  validateEnvelope(input.envelope);

  const pathById = projectRemoteIndexV2(input.envelope.remoteIndex);
  const remoteIdAtPath = new Map<string, string>();
  const ambiguousPaths = new Set<string>();
  for (const [remoteId, path] of pathById) {
    if (remoteIdAtPath.has(path)) {
      ambiguousPaths.add(path);
      continue;
    }
    remoteIdAtPath.set(path, remoteId);
  }

  const anchors = Object.values(input.envelope.anchors.byAnchorId);
  const anchorsAtPath = new Map<string, SyncAnchorV2[]>();
  for (const anchor of anchors) {
    const rows = anchorsAtPath.get(anchor.lastPath) ?? [];
    rows.push(anchor);
    anchorsAtPath.set(anchor.lastPath, rows);
  }

  const retire = new Map<string, SyncAnchorV2>();
  for (const [path, remoteId] of remoteIdAtPath) {
    if (ambiguousPaths.has(path)) continue;
    if (input.includeFilePath && !input.includeFilePath(path)) continue;
    const node = input.envelope.remoteIndex.itemsById[remoteId];
    if (node?.kind !== "file") continue;

    // Mirror `applyBaseUpsert`'s ownership lookup: without a prior anchor for
    // this remote identity the reducer already takes the ordinary same-path
    // replacement path and would not throw. There is nothing to converge.
    const prior = anchors.find((anchor) => anchor.remoteId === remoteId);
    if (!prior) continue;
    const competing = (anchorsAtPath.get(path) ?? [])
      .filter((anchor) => anchor.remoteId !== remoteId);
    const firstCollision = competing[0];
    if (!firstCollision || firstCollision.anchorId === prior.anchorId) continue;

    // A live competing identity, a path-only anchor, or any unresolved other
    // claim is an identity question for a person, not a dead row to remove.
    if (competing.some((anchor) =>
      !anchor.remoteId
      || input.envelope.remoteIndex.itemsById[anchor.remoteId] !== undefined,
    )) continue;
    for (const anchor of competing) retire.set(anchor.anchorId, anchor);
  }
  for (const anchor of deadMoveTargetAnchorsV2(input)) {
    retire.set(anchor.anchorId, anchor);
  }

  if (retire.size === 0) {
    return { status: "unchanged", envelope: input.envelope };
  }

  const nextAnchors: Record<string, SyncAnchorV2> = {};
  for (const [anchorId, anchor] of Object.entries(
    input.envelope.anchors.byAnchorId,
  )) {
    if (!retire.has(anchorId)) nextAnchors[anchorId] = anchor;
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
  return { status: "converged", retired: retire.size, envelope };
}

/**
 * The dead anchors the second shape in the contract above identifiable from
 * one bound host hint and one dead target claim. This helper only selects
 * evidence; the caller owns the single envelope mutation and commitSeq bump.
 */
function deadMoveTargetAnchorsV2(
  input: DeadFileAnchorCollisionInputV2,
): SyncAnchorV2[] {
  const { envelope, localFiles, localFileMoveHints } = input;
  if (!localFiles || !localFileMoveHints || envelope.remoteIndex.complete !== true) {
    return [];
  }
  const pathById = projectRemoteIndexV2(envelope.remoteIndex);
  const livePaths = new Set<string>();
  for (const path of pathById.values()) livePaths.add(identityPath(path));
  const anchors = Object.values(envelope.anchors.byAnchorId);
  const anchorsByIdentityPath = new Map<string, SyncAnchorV2[]>();
  const anchorCountByRemoteId = new Map<string, number>();
  for (const anchor of anchors) {
    const key = identityPath(anchor.lastPath);
    const rows = anchorsByIdentityPath.get(key) ?? [];
    rows.push(anchor);
    anchorsByIdentityPath.set(key, rows);
    if (anchor.remoteId) {
      anchorCountByRemoteId.set(
        anchor.remoteId,
        (anchorCountByRemoteId.get(anchor.remoteId) ?? 0) + 1,
      );
    }
  }
  const localKeys = new Set(localFiles.map((entry) => identityPath(entry.path)));
  const included = (path: string): boolean =>
    input.includeFilePath ? input.includeFilePath(path) : true;

  const hintsByTarget = new Map<
    string,
    Array<{ hint: LocalFolderMoveHintV1; source: SyncAnchorV2 }>
  >();
  for (const hint of localFileMoveHints) {
    if (!sameSyncScope(hint.scope, envelope.scope)) continue;
    if (hint.toPath === ".trash" || hint.toPath.startsWith(".trash/")) continue;
    if (!included(hint.fromPath) || !included(hint.toPath)) continue;
    const source = anchors.find((anchor) => anchor.remoteId === hint.remoteId);
    if (!source?.remoteId || source.remoteId !== hint.remoteId) continue;
    if (identityPath(source.lastPath) !== identityPath(hint.fromPath)) continue;
    const sourceNode = envelope.remoteIndex.itemsById[source.remoteId];
    if (!sourceNode || sourceNode.kind !== "file") continue;
    const sourceRemotePath = pathById.get(source.remoteId);
    if (!sourceRemotePath
      || identityPath(sourceRemotePath) !== identityPath(hint.fromPath)) continue;
    const sourceKey = identityPath(hint.fromPath);
    const targetKey = identityPath(hint.toPath);
    if (sourceKey === targetKey) continue;
    if (localKeys.has(sourceKey) || !localKeys.has(targetKey)) continue;
    const rows = hintsByTarget.get(targetKey) ?? [];
    rows.push({ hint, source });
    hintsByTarget.set(targetKey, rows);
  }

  const retire: SyncAnchorV2[] = [];
  for (const [targetKey, claims] of hintsByTarget) {
    if (claims.length !== 1) continue;
    if (livePaths.has(targetKey)) continue;
    const targetAnchors = anchorsByIdentityPath.get(targetKey) ?? [];
    if (targetAnchors.length !== 1) continue;
    const target = targetAnchors[0];
    if (!target.remoteId) continue;
    if (target.anchorId === claims[0].source.anchorId) continue;
    if (target.remoteId === claims[0].source.remoteId) continue;
    if (envelope.remoteIndex.itemsById[target.remoteId] !== undefined) continue;
    if ((anchorCountByRemoteId.get(target.remoteId) ?? 0) !== 1) continue;
    if (!included(target.lastPath)) continue;
    retire.push(target);
  }
  return retire;
}
