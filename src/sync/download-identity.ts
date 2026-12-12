/**
 * Download identity vs. transport, as pure predicates (2026-12-12).
 *
 * One question decides a download: "are these bytes the content of the remote
 * version I planned against?" The authority is the version token and the
 * content fingerprint the cloud publishes for it — never the byte count, which
 * describes the pipe (host re-encode, compressed lengths, CDN edges) and can
 * neither prove nor disprove identity.
 *
 * These helpers keep that vocabulary in one place so the executor's
 * classification, the user-facing reason and the network-exemption family can
 * never drift apart. Pure: no I/O, no state, no translation.
 */
import {
  DownloadedContentMismatchError,
  isResponseByteBudgetError,
} from "../remote/errors";
import { DownloadRemoteVersionChangedError } from "./executor-errors";

/** The only facts this module needs from a previous pending row; declared
 *  structurally so the module stays free of state/type-manager imports. */
interface DeferralHistory {
  issueCode?: string;
  remoteETag?: string;
  consecutiveFailures?: number;
}

/** How many times one path may be deferred as a content race against the very
 *  same remote version token before the deferral is declared no longer
 *  transient. A hot file moves its token between attempts, so it never reaches
 *  this count. */
const DEFERRAL_ESCALATION_ROUNDS = 3;

/** The remote really moved while we were reading it: the only deferral that
 *  still self-heals on the next round. */
export function isDownloadContentRace(error: unknown): boolean {
  return error instanceof DownloadRemoteVersionChangedError;
}

/** The bytes are not the planned version's content (or the response is far past
 *  the per-item capacity bound) while that version never moved: a transport
 *  defect, reported and retried, never called "the cloud changed". */
export function isDownloadTransportFailure(error: unknown): boolean {
  return error instanceof DownloadedContentMismatchError
    || (isResponseByteBudgetError(error) && error.kind === "item");
}


/** True when this path has already been deferred against the very same remote
 *  version token up to the limit: the race story no longer explains it. */
export function deferralExhaustedForSameVersion(
  previous: DeferralHistory | undefined,
  remoteETag: string | undefined,
): boolean {
  if (!remoteETag) return false;
  return previous?.issueCode === "transfer-remote-moving"
    && previous.remoteETag === remoteETag
    && (previous.consecutiveFailures ?? 1) >= DEFERRAL_ESCALATION_ROUNDS;
}
