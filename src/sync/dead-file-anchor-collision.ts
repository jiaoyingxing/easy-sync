import { projectRemoteIndexV2 } from "./remote-index-v2";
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
}

type DeadFileAnchorCollisionResultV2 =
  | {
      status: "converged";
      retired: number;
      envelope: SyncStateEnvelopeV2;
    }
  | { status: "unchanged"; envelope: SyncStateEnvelopeV2 };

/**
 * Retire the provably dead file anchors that otherwise block a base upsert.
 *
 * `applyBaseUpsert` refuses a checkpoint when the remote identity now projected
 * at a path already owns an anchor elsewhere (`prior`) while a different anchor
 * still claims that path (`pathCollision`). This is the shape a receipted
 * download leaves behind when the remote file at its path is a different
 * identity from the path's recorded one, and that recorded identity is gone.
 *
 * Only the mechanical, evidenced case is handled: the committed remote index is
 * complete, exactly one file is projected at the path, a prior anchor for that
 * remote identity exists, and every competing anchor at the path carries a
 * remote id that no longer exists in that index. Those competing anchors are
 * dead records; retiring them is state-only and lets the ordinary planner or
 * the already-verified receipt decide what the path now means. Every other
 * shape — a live competing identity, a path-only anchor, an ambiguous path
 * projection, a folder at the path — is left exactly as it was.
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
