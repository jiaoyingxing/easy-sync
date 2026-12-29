/**
 * Automatic LAN connection manager (S5a, experimental).
 *
 * One handshake, one reusable data channel. The desktop keeps a watcher on the
 * fixed presence request; a device that needs bytes writes one request only
 * when a qualifying download starts, answers the offer once, and reuses the
 * same open channel for later files until it is idle or closes. The next
 * transfer then acquires again on demand.
 *
 * Boundaries that do not move:
 *   - the cloud stays authoritative; this module only chooses where bytes come
 *     from and never mutates sync state;
 *   - every serve request still goes through the shared six-check gate;
 *   - any failure is silent for the user and falls back to the cloud download;
 *   - logs carry step, byte count, elapsed time and route class only. Room
 *     secrets, endpoints and raw candidate text never leave this module.
 *
 * This whole module is dynamically imported by `main.ts`; it must not become
 * part of the static startup closure.
 */
import {
  LAN_SIGNAL_TTL_MS,
  cleanupExpiredLanSignalSessions,
  closeLanSignalSession,
  pollLanSignal,
  provisionLanPairing,
  publishLanSignalOffer,
  readLanPairing,
  readLanSignalAnswer,
  readLanSignalCandidates,
  readLanSignalOffer,
  serializeLanPairingRecord,
  verifyLanPairingRecord,
  writeLanSignalAnswer,
  writeLanSignalCandidates,
  normalizeLanSignalSdp,
  type LanPairingRecord,
  type LanSignalSession,
  type LanSignalTransport,
} from "./lan-signaling";
import {
  clearLanPresenceRequest,
  generateLanPresenceNonce,
  isLanPresenceCleanupRejection,
  isLanPresenceRoomRejection,
  LanPresenceNonceCache,
  readLanPresenceRequest,
  writeLanPresenceRequest,
} from "./lan-presence";
import type { LanContentHint, LanContentSource } from "./lan-content-source";
import type { LanRouteType } from "./lan-diagnostics";
import {
  resolveLanServeFile,
  type LanServeGateDeps,
} from "./lan-serve-gate";
import type { LanTransferPhase } from "./lan-transfer-activity";
import {
  LanPeerSession,
  createLanContentSource,
} from "./lan-peer-session";
import {
  compatClearTimeout,
  compatSetTimeout,
  describeError,
  type HostPlatformFacts,
} from "../obsidian-compat";

/**
 * Idle watcher period (cloud control read while nothing is happening).
 *
 * 2026-12-02 user decision: accept the backoff. The old 4 s cadence cost the
 * desktop about 900 control-plane GETs per hour (~21,600/day) even when no
 * phone was around. 15 s cuts that to ~240/hour; a request written after a
 * long idle can wait up to 15 s, which is the accepted trade. Foreground,
 * online and round-end events still call `pokeWatcher()` for an immediate poll.
 * 2026-12-29: after a session/handshake ends the watcher returns to this idle
 * cadence directly; the old 10-minute 1.5 s fast tail is removed.
 */
export const LAN_WATCHER_IDLE_INTERVAL_MS = 15_000;
/**
 * Acquirer: overall window to find the active pointer and its offer.
 *
 * Field measurement 2026-11-20 (Graph control plane ~1.4 s per request):
 * request write → watcher sees it (≤ idle poll) → offer publish (~5 s) →
 * answer write → channel open lands at roughly 19–20 s. The acquirer now
 * polls the presence-nonce session directly, so there is no active-pointer
 * read on this path.
 * A 15 s window gave up just before the peer could answer, and the phone then
 * spent minutes on a 79 KB/s cloud download that a 20 s wait would have
 * avoided. The window is deliberately larger than the handshake, not the
 * other way round.
 */
export const LAN_ACQUIRE_OFFER_WAIT_MS = 30_000;
/**
 * Acquirer: how long one download may wait before falling back to the cloud.
 *
 * This is the floor of `acquireAwaitMs`: for a small file a handshake cannot
 * pay for itself, so the download goes straight to the cloud while the
 * acquisition keeps running in the background for later files.
 */
export const LAN_ACQUIRE_AWAIT_MS = 2_500;
/** Files at or above this size may wait for the whole handshake window. */
export const LAN_ACQUIRE_WAIT_FULL_BYTES = 64 * 1024 * 1024;
/**
 * Per-download wait ceiling: the acquisition's own deadline (offer discovery
 * plus channel open, i.e. `LAN_ACQUIRE_OFFER_WAIT_MS +
 * LAN_ACQUIRE_CHANNEL_WAIT_MS`). Waiting longer than the acquisition can take
 * would only delay the cloud fallback the caller ends up using anyway.
 *
 * This is the number that matters in the field: on a slow cloud link a large
 * file waits out the full window rather than starting a minutes-long download
 * it will abandon.
 */
export const LAN_ACQUIRE_WAIT_MAX_MS =
  LAN_ACQUIRE_OFFER_WAIT_MS + 10_000;
/**
 * Acquirer: offer poll backoff while waiting for a host to publish the offer.
 *
 * 2026-12-29: a peerless phone used to poll every 0.25–0.5 s for the full
 * 30 s window (~60–90 cloud reads per attempt). Exponential backoff keeps the
 * peer-present handshake quick without that request storm.
 */
export const LAN_ACQUIRE_POLL_INITIAL_MS = 500;
export const LAN_ACQUIRE_POLL_MAX_MS = 4_000;
/** Acquirer: data channel open window after the answer is written. */
export const LAN_ACQUIRE_CHANNEL_WAIT_MS = 10_000;
/**
 * Acquirer: escalating cooldown after consecutive failed acquisitions
 * (1 min → 5 min → 15 min → 30 min). A live channel clears the streak.
 */
export const LAN_ACQUIRE_FAILURE_COOLDOWN_STEPS_MS = [
  60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000,
] as const;
export const LAN_ACQUIRE_FAILURE_COOLDOWN_MS =
  LAN_ACQUIRE_FAILURE_COOLDOWN_STEPS_MS[0];
/** Host: how long the answer may take after publishing. */
export const LAN_HOST_ANSWER_WAIT_MS = 20_000;
/** Host: data channel open window. */
export const LAN_HOST_CHANNEL_WAIT_MS = 20_000;
/**
 * How long to wait for ICE gathering before publishing the SDP.
 *
 * With `iceServers: []` only host candidates are gathered, and on a LAN that
 * completes in tens of milliseconds. The old 500 ms "early SDP" window was a
 * trickle-ICE compromise, but trickle is a *negative* optimisation on a 1.4 s
 * control plane: every late candidate costs one cloud round trip to publish and
 * another to read, which measured as 3–5 s per handshake. Waiting out the
 * gather keeps every candidate inside the SDP, so no candidate file is ever
 * written on the critical path (RFC 8838 explicitly anticipates this trade-off
 * and says trickle pays off in proportion to signalling RTT).
 *
 * 2026-12-02: reduced from 3 s to 1.5 s for first-connect latency. Host
 * candidates on a LAN normally finish in tens of milliseconds; a candidate
 * that appears after the snapshot is still published by `pushCandidates` and
 * read by the peer's 5 s candidate poll.
 */
export const LAN_AUTO_CONNECT_ICE_WINDOW_MS = 1_500;
/**
 * Candidate poll deadline.
 *
 * Only a fallback for candidates that appear after the gather window closed
 * (a path change mid-handshake). The normal path has everything in the SDP, so
 * this loop is expected to sit idle.
 */
export const LAN_AUTO_CONNECT_CANDIDATE_WINDOW_MS = 5_000;

const CHANNEL_LABEL = "easy-sync-lan-session";
const CANDIDATE_POLL_MS = 1_000;
/**
 * How long a peer may stay silent before a transfer is abandoned.
 *
 * SCTP heartbeats every 30 s and Chromium waits 30 s before declaring a dead
 * connection, so without this the user watches a frozen progress bar for half a
 * minute. Pings are 2 s apart and any payload byte also counts as liveness, so
 * 6 s is comfortably above one missed cadence yet far below the transport's own
 * timer.
 */
export const LAN_TRANSFER_SILENCE_MS = 6_000;
/** Sender-side heartbeat cadence on an idle open channel. */
export const LAN_HEARTBEAT_INTERVAL_MS = 2_000;
/**
 * Close a LAN session after this long without transfer activity.
 *
 * 2026-12-29: an open channel used to stay alive with a 2 s heartbeat forever,
 * even when no file was moving. Closing after an idle window (and on mobile
 * background / round end) stops that battery/radio cost; the next download
 * reconnects on demand while the cloud already starts immediately.
 */
export const LAN_SESSION_IDLE_TIMEOUT_MS = 2 * 60_000;
/**
 * Sender: how long a LAN request may wait for this device's own upload of the
 * same path. The upload keeps running in parallel; the receiver gets a
 * `pending` frame so it waits instead of switching to the cloud.
 */
const LAN_SERVE_UPLOAD_WAIT_MS = 45_000;

/** Timer seam so tests can drive both roles without real waits. */
export interface LanAutoConnectTimers {
  now(): number;
  setTimeout(handler: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  sleep(ms: number): Promise<void>;
}

/** One diagnostic line: no secret, no endpoint, no candidate text. */
export interface LanAutoConnectLogEvent {
  /** Machine-readable step name, e.g. "request-seen" or "acquire-failed". */
  step: string;
  /** Bytes moved, when the step moved bytes. */
  bytes?: number;
  /** Wall time of the step, when meaningful. */
  elapsedMs?: number;
  /** Route class only (host/srflx/prflx/relay/unknown). */
  route?: LanRouteType;
  /** Stable result word: ok / fallback / error / timeout. */
  result?: string;
}

/** Dependency seam owned by `main.ts`. */
export interface LanAutoConnectDeps {
  /** Build the provider-neutral cloud signaling transport for this vault. */
  createTransport(): LanSignalTransport;
  /** Shared six-check sender gate for every sender request. */
  serveGate: LanServeGateDeps;
  /** Install a reusable source into the running client. */
  injectSource(source: LanContentSource): boolean;
  /** Remove the source; called when the reusable channel is gone. */
  clearSource(): void;
  /** Desktop runs the watcher; mobile only acquires. */
  platform: HostPlatformFacts;
  /** Timers (tests inject a fake; production uses host timers). */
  timers?: LanAutoConnectTimers;
  /** Peer connection factory (tests inject a fake). */
  createPeerConnection?: () => RTCPeerConnection;
  /** Diagnostic sink; never called with secrets. */
  log?(event: LanAutoConnectLogEvent, message: string): void;
  /** Device-local pairing cache (SecretStorage); the cloud copy stays authoritative. */
  savePairing?(raw: string): Promise<void>;
  /** Sidebar chip lifecycle: pairing → connected → transferring, `null` when the
   *  session is gone. Optional so headless callers keep their behaviour; a throw
   *  from this sink must never affect the transfer. */
  reportPhase?(phase: LanTransferPhase | null): void;
  /** Sidebar chip byte progress (sender: bytes on the wire; receiver: bytes
   *  received). Same failure isolation as `reportPhase`. */
  reportProgress?(downloaded: number, total: number): void;
}

/** Read-only snapshot for host verification. */
export interface LanAutoConnectState {
  started: boolean;
  watcher: boolean;
  polling: boolean;
  watcherIntervalMs: number;
  lastRequestSeenAt: number | null;
  hostSessionActive: boolean;
  acquirerSessionActive: boolean;
  lastStep: string | null;
}

/**
 * Owns both roles. `start()` begins polling; `stop()` cancels it and closes
 * every channel. All failures stay inside this class and fall back to cloud.
 */
export class LanAutoConnectManager {
  private readonly timers: LanAutoConnectTimers;
  private stopped = true;
  private watcherTimer: unknown = null;
  /**
   * The signaling adapter, created once per manager.
   *
   * Each transport instance caches which control directories it has created,
   * so building a new one per poll threw that away and re-created already
   * existing folders with a PUT that answers 409 — two cloud round trips per
   * poll, on a ~1.4 s control plane. One adapter for the whole manager keeps
   * the per-directory cache meaningful. It holds no socket and no session;
   * recreating it was never a correctness requirement, only an accident of the
   * wiring.
   */
  private transport: LanSignalTransport | null = null;
  /** Sender-side liveness timer; one per open host session. */
  private hostHeartbeat: unknown = null;
  /** Close each role after LAN_SESSION_IDLE_TIMEOUT_MS without transfer activity. */
  private hostIdleTimer: unknown = null;
  private acquirerIdleTimer: unknown = null;
  /** Mobile background suppresses new acquisitions until the app is visible. */
  private appForeground = true;
  private watcherPolling = false;
  private lastRequestSeenAt: number | null = null;
  private watcherIntervalMs = LAN_WATCHER_IDLE_INTERVAL_MS;
  private readonly nonces = new LanPresenceNonceCache();
  /** Nonces this manager wrote as the acquirer; its watcher must ignore them. */
  private readonly ownNonces = new LanPresenceNonceCache();
  private pairing: LanPairingRecord | null = null;
  /** The cached record already passed `verifyLanPairingRecord` when it was
   *  read/provisioned; it is immutable for the session, so the 8 s watcher
   *  tick must not re-derive its HMAC every time. */
  private pairingVerified = false;
  private lastStep: string | null = null;

  private hostSession: LanHostSession | null = null;
  private acquireInFlight: Promise<LanContentSource | null> | null = null;
  private acquirerSession: LanAcquirerSession | null = null;
  /**
   * Peer connections of handshakes that have not handed ownership to a live
   * session record yet. stop() closes these too; without the set, an early
   * return (no offer, failed answer write, channel timeout) leaked the
   * connection and stop() could not reach it because no session held it.
   */
  private readonly pendingPeerConnections = new Set<RTCPeerConnection>();
  private lastAcquireFailureAt: number | null = null;
  private acquireFailureCount = 0;
  /** Bumped when an in-flight handshake must be ignored (stop, background,
   *  round end, cloud switch). The old attempt still unwinds and cleans up,
   *  but never injects a source or records a failure against the new state. */
  private acquireEpoch = 0;
  private transferChain: Promise<void> = Promise.resolve();
  /** Last phase handed to the sidebar sink; `undefined` = never reported.
   *  Repeats are skipped: the sink is a per-session display, not an event log. */
  private reportedPhase: LanTransferPhase | null | undefined = undefined;

  constructor(private readonly deps: LanAutoConnectDeps) {
    this.timers = deps.timers ?? defaultTimers;
  }

  /** Start the role this platform is eligible for. Idempotent. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.appForeground = true;
    this.lastStep = "started";
    if (!this.deps.platform.isDesktopApp || this.deps.platform.isMobileApp) {
      // Mobile is acquisition-only: it must never publish an offer.
      this.lastStep = "acquirer-only";
      return;
    }
    this.lastStep = "watcher-started";
    this.scheduleWatcher(0);
  }

  /**
   * Poll now instead of waiting out the current timer.
   *
   * Foreground/online events and the end of a sync round call this: those are
   * the moments a peer is most likely to have just written a request, and
   * waiting up to a full idle interval there would lose the request.
   */
  pokeWatcher(): void {
    if (this.stopped) return;
    if (!this.deps.platform.isDesktopApp || this.deps.platform.isMobileApp) {
      return;
    }
    // Foreground/online/round-end are the moments a stale host session is most
    // likely to still hold the watcher. Check it here instead of waiting for
    // the next heartbeat tick, which the host may throttle in the background.
    if (this.hostSession !== null) {
      const health = this.hostSession.session.getHealth(LAN_TRANSFER_SILENCE_MS);
      // A serve in flight owns the liveness decision: pongs can lag behind a
      // busy receiver, and the payload watchdog plus the ack/drain bounds are
      // the signals that actually describe that transfer.
      if (health.healthy || this.hostSession.session.isServing()) return;
      this.closeHostSession("peer-silent");
    }
    if (this.watcherPolling) return;
    this.scheduleWatcher(0);
  }

  /**
   * Stop immediately: cancel polling, close both channels and remove the
   * injected source. The cloud call shape is restored before this returns.
   */
  stop(): void {
    this.stopped = true;
    this.acquireEpoch += 1;
    if (this.watcherTimer !== null) {
      this.timers.clearTimeout(this.watcherTimer);
      this.watcherTimer = null;
    }
    this.watcherPolling = false;
    this.nonces.clear();
    this.ownNonces.clear();
    this.lastRequestSeenAt = null;
    this.watcherIntervalMs = LAN_WATCHER_IDLE_INTERVAL_MS;
    this.appForeground = true;
    this.lastAcquireFailureAt = null;
    this.acquireFailureCount = 0;
    this.closeHostSession("stopped");
    this.closeAcquirerSession("stopped");
    for (const pending of [...this.pendingPeerConnections]) {
      try {
        pending.close();
      } catch {
        // Already closed.
      }
    }
    this.pendingPeerConnections.clear();
    // The adapter caches which control directories it created; a stopped
    // manager has no reason to trust it next time (another device may have
    // cleaned the room up).
    this.transport = null;
    // The indicator must never outlive the sessions it describes.
    this.syncPhaseFromSessions();
    this.pairing = null;
    this.pairingVerified = false;
    this.lastStep = "stopped";
  }

  /**
   * Drop cloud-specific state without stopping the manager.
   *
   * The signaling adapter caches the room it was built for. When the active
   * cloud changes (OneDrive ↔ WebDAV), keeping that adapter would write the
   * old cloud's control files while the executor already downloads from the
   * new one. Close both roles, forget the pairing/nonce caches, and let the
   * next tick/acquire build an adapter for the new cloud.
   */
  resetTransport(): void {
    this.acquireEpoch += 1;
    this.closeHostSession("transport-reset");
    this.closeAcquirerSession("transport-reset");
    this.transport = null;
    this.pairing = null;
    this.pairingVerified = false;
    this.nonces.clear();
    this.ownNonces.clear();
    this.lastRequestSeenAt = null;
    this.watcherIntervalMs = LAN_WATCHER_IDLE_INTERVAL_MS;
    this.lastAcquireFailureAt = null;
    this.acquireFailureCount = 0;
    this.syncPhaseFromSessions();
    this.lastStep = "transport-reset";
  }

  /**
   * Mobile went to the background: close the receiver channel and stop any
   * handshake that would otherwise open a channel out of sight. The desktop
   * sender role is untouched (its watcher must keep serving the phone).
   */
  noteAppHidden(): void {
    if (!this.deps.platform.isMobileApp) return;
    this.appForeground = false;
    this.acquireEpoch += 1;
    this.closeAcquirerSession("app-background");
  }

  /** Mobile returned to the foreground; the next download acquires on demand. */
  noteAppVisible(): void {
    if (!this.deps.platform.isMobileApp) return;
    this.appForeground = true;
  }

  /** The visible sync round is over on mobile: drop the receiver channel. */
  finishSyncRound(): void {
    if (!this.deps.platform.isMobileApp) return;
    this.acquireEpoch += 1;
    this.closeAcquirerSession("round-ended");
  }

  /** Read-only state for host-side verification. */
  getState(): LanAutoConnectState {
    return {
      started: !this.stopped,
      watcher: this.deps.platform.isDesktopApp
        && !this.deps.platform.isMobileApp,
      polling: this.watcherPolling,
      watcherIntervalMs: this.watcherIntervalMs,
      lastRequestSeenAt: this.lastRequestSeenAt,
      hostSessionActive: this.hostSession !== null,
      acquirerSessionActive: this.acquirerSession !== null,
      lastStep: this.lastStep,
    };
  }

  /**
   * Run exactly one watcher poll (scheduling-independent; used by tests and by
   * host verification). Never throws: every failure is a diagnostic line.
   */
  async pollOnce(): Promise<void> {
    if (this.stopped) return;
    if (this.watcherPolling) return;
    await this.watcherTick();
  }

  /**
   * Return a live reusable source, acquiring one only when needed.
   *
   * A cached source whose channel is no longer open is discarded, never
   * reused. Concurrent callers share one in-flight acquisition. Only a real
   * qualifying download calls this; there is no foreground, network or round
   * prewarm, so a device with nothing to download never writes a cloud request.
   * Failed acquisitions back off progressively so a phone without a peer does
   * not repeat the full cloud poll every round.
   *
   * Desktop never acquires: a desktop that holds the joiner half stops being
   * the sender. Signalling carries no device identity — one room, one key — so
   * it would read back the `active.json` the same machine had just published
   * as a host and answer itself (2026-11-22 review).
   */
  acquire(hint: LanContentHint): Promise<LanContentSource | null> {
    if (this.stopped || !this.appForeground) return Promise.resolve(null);
    if (!this.deps.platform.isMobileApp) {
      // Same one-way rule: only the receive-only side starts a handshake.
      // `lastStep` keeps the reason visible to host verification.
      this.lastStep = "acquirer-only";
      return Promise.resolve(null);
    }
    const cached = this.acquirerSession;
    if (cached !== null) {
      const health = cached.session.getHealth(LAN_TRANSFER_SILENCE_MS);
      if (health.healthy) return Promise.resolve(cached.source);
      this.closeAcquirerSession(health.open ? "peer-silent" : "channel-not-open");
    }
    if (this.acquireInFlight === null) {
      if (this.acquireCooldownActive()) return Promise.resolve(null);
      this.acquireInFlight = this.runAcquire(hint);
    }
    // Waiting only pays off when the LAN transfer can still beat the cloud
    // one, so the window scales with file size and is capped by the handshake
    // deadline. A file that the cloud would finish in seconds is not worth a
    // handshake: it falls back immediately and a later file reuses whatever
    // the background acquisition finishes.
    const inFlight = this.acquireInFlight;
    return waitBounded(inFlight, acquireAwaitMs(hint.size), this.timers)
      .then(() => this.isAcquirerReady() ? this.currentSource() : null);
  }

  private async runAcquire(hint: LanContentHint): Promise<LanContentSource | null> {
    const epoch = this.acquireEpoch;
    let source: LanContentSource | null = null;
    try {
      source = await this.doAcquire(hint, epoch);
      return source;
    } catch (error) {
      if (this.isAcquireCancelled(epoch)) return null;
      this.recordAcquireFailure("error");
      this.deps.log?.({
        step: "acquire-error",
        result: "error",
      }, `LAN acquire failed: ${describeError(error)}`);
      return null;
    } finally {
      this.acquireInFlight = null;
      // A failed handshake must not leave the chip parked on "pairing"; a
      // successful one leaves a live acquirer session and this is a no-op.
      if (source === null) this.syncPhaseFromSessions();
    }
  }

  private isAcquireCancelled(epoch: number): boolean {
    return this.stopped || !this.appForeground || epoch !== this.acquireEpoch;
  }

  /** True when a live channel is cached and safe to hand out. */
  private isAcquirerReady(): boolean {
    return this.acquirerSession !== null
      && this.acquirerSession.session.getHealth(LAN_TRANSFER_SILENCE_MS).healthy;
  }

  private currentSource(): LanContentSource | null {
    return this.acquirerSession?.source ?? null;
  }

  private signalTransport(): LanSignalTransport {
    this.transport ??= this.deps.createTransport();
    return this.transport;
  }

  private async doAcquire(
    hint: LanContentHint,
    epoch: number,
  ): Promise<LanContentSource | null> {
    const startedAt = this.timers.now();
    if (this.isAcquireCancelled(epoch)) return null;
    // Everything until the data channel opens is pairing: request write,
    // active-pointer discovery, offer read, answer write and ICE/DTLS. A live
    // session (the desktop sender role) outranks this state: acquiring next
    // to it must not wipe the chip that describes the open channel.
    this.reportTransferPhase(this.hasLiveSession() ? "connected" : "pairing");
    this.log("acquire-start", "LAN acquire started", {
      bytes: hint.size,
      result: "ok",
    });
    let transport: LanSignalTransport;
    try {
      transport = this.signalTransport();
    } catch {
      this.recordAcquireFailure("transport");
      return null;
    }
    const pairing = await this.ensurePairing(transport, true);
    if (this.isAcquireCancelled(epoch)) return null;
    if (pairing === null) {
      this.recordAcquireFailure("pairing");
      return null;
    }
    const nonce = generateLanPresenceNonce();
    // Remember before the write: the watcher tick can observe the cloud object
    // the instant the write lands, and a post-write registration would lose
    // that race and publish an offer for this device's own request.
    this.ownNonces.remember(nonce);
    const written = await writeLanPresenceRequest(transport, {
      pairing,
      now: this.timers.now(),
      nonce,
    });
    if (written.status !== "written") {
      if (this.isAcquireCancelled(epoch)) return null;
      this.recordAcquireFailure("request-write");
      return null;
    }
    this.lastStep = "request-written";
    this.log("request-written", "LAN presence request written", {
      result: "ok",
      elapsedMs: this.timers.now() - startedAt,
    });
    // The presence nonce is a signed, single-use 32-hex id. Use it as the
    // session id so the host can publish the offer directly to this session;
    // the active pointer is still written for older joiners but is no longer
    // this acquirer's discovery path.
    const signalSessionNow = this.timers.now();
    const signalSession: LanSignalSession = {
      sessionId: nonce,
      createdAt: signalSessionNow,
      expiresAt: signalSessionNow + LAN_SIGNAL_TTL_MS,
    };
    // One absolute deadline covers the offer read and the answer: per-step
    // windows would add to ~30 s on a slow control plane.
    const offerDeadline = this.timers.now() + LAN_ACQUIRE_OFFER_WAIT_MS;
    const remainingOfferMs = (): number => Math.max(
      0,
      offerDeadline - this.timers.now(),
    );
    let pc: RTCPeerConnection | null = null;
    let session: LanPeerSession | null = null;
    let signalAnswerWritten = false;
    try {
      const offer = await pollLanSignal(async () => {
        if (this.isAcquireCancelled(epoch)) {
          throw new Error("LAN acquire suspended");
        }
        const read = await readLanSignalOffer(transport, {
          pairing,
          session: signalSession,
          now: this.timers.now(),
          skipActivePointer: true,
        });
        if (read.status === "pending") return null;
        if (read.status === "closed") {
          throw new Error(`LAN offer closed: ${read.closeStatus}`);
        }
        if (read.status === "rejected") {
          throw new Error(`LAN offer rejected: ${read.reason}`);
        }
        return read;
      }, {
        timeoutMs: remainingOfferMs(),
        initialIntervalMs: LAN_ACQUIRE_POLL_INITIAL_MS,
        maxIntervalMs: LAN_ACQUIRE_POLL_MAX_MS,
        backoffMultiplier: 2,
        now: () => this.timers.now(),
        sleep: (ms) => this.timers.sleep(ms),
      });
      if (this.isAcquireCancelled(epoch)) return null;
      if (offer === null) {
        this.recordAcquireFailure("no-offer");
        return null;
      }
      if (offer.record.type !== "offer") {
        this.recordAcquireFailure("offer-type");
        return null;
      }
      this.log("offer-seen", "LAN offer seen", {
        result: "ok",
        elapsedMs: this.timers.now() - startedAt,
      });

      pc = this.createPeerConnection();
      this.pendingPeerConnections.add(pc);
      const channelReady = createChannelPromise();
      pc.ondatachannel = (event) => {
        channelReady.resolve(event.channel);
      };
      const candidates = collectCandidates(pc);
      await pc.setRemoteDescription({
        type: "offer",
        sdp: normalizeLanSignalSdp(offer.record.payload.sdp),
      });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await waitForIce(pc, LAN_AUTO_CONNECT_ICE_WINDOW_MS, this.timers);
      if (this.isAcquireCancelled(epoch)) return null;
      const sdp = pc.localDescription?.sdp ?? "";
      if (sdp.length === 0) {
        this.recordAcquireFailure("answer-sdp");
        return null;
      }
      const answerWritten = await writeLanSignalAnswer(transport, {
        pairing,
        session: signalSession,
        sdp,
        now: this.timers.now(),
        skipActivePointer: true,
      });
      if (answerWritten.status !== "written") {
        if (this.isAcquireCancelled(epoch)) return null;
        this.recordAcquireFailure("answer-write");
        return null;
      }
      signalAnswerWritten = true;
      this.lastStep = "answer-written";
      this.log("answer-written", "LAN answer written", {
        result: "ok",
        elapsedMs: this.timers.now() - startedAt,
      });
      const candidateState = { applied: 0 };
      void this.pushCandidates(
        transport, pairing, signalSession, "joiner", candidates, sdp,
      );
      void this.pollPeerCandidates(
        transport, pairing, signalSession, pc, "host", candidateState,
      );
      const dc = await channelReady.wait(LAN_ACQUIRE_CHANNEL_WAIT_MS, this.timers);
      if (this.isAcquireCancelled(epoch)) return null;
      if (dc === null) {
        this.recordAcquireFailure("no-channel");
        return null;
      }
      try {
        await waitForChannelOpen(dc, LAN_ACQUIRE_CHANNEL_WAIT_MS, this.timers);
      } catch {
        if (this.isAcquireCancelled(epoch)) return null;
        this.recordAcquireFailure("channel-open");
        return null;
      }
      if (this.isAcquireCancelled(epoch)) return null;
      this.log("channel-open", "LAN data channel open", {
        result: "ok",
        elapsedMs: this.timers.now() - startedAt,
      });
      session = new LanPeerSession(pc, dc);
      const source = this.wrapSource(
        createLanContentSource(session, (downloaded, total) => {
          this.reportTransferProgress(downloaded, total);
        }),
        dc,
        session,
      );
      const record: LanAcquirerSession = {
        session,
        dc,
        source,
      };
      this.acquirerSession = record;
      this.armAcquirerIdleTimer(record);
      dc.addEventListener("close", () => {
        if (this.acquirerSession === record) {
          this.closeAcquirerSession("channel-closed");
        }
        // Another session may still own the chip; the helper decides.
        this.syncPhaseFromSessions();
      });
      if (this.isAcquireCancelled(epoch)) {
        this.closeAcquirerSession("suspended");
        return null;
      }
      if (!this.deps.injectSource(source)) {
        this.closeAcquirerSession("inject-failed");
        this.recordAcquireFailure("inject");
        return null;
      }
      // A live channel clears an older handshake-failure cooldown: the next
      // file after a stall must be allowed to reconnect immediately.
      this.lastAcquireFailureAt = null;
      this.acquireFailureCount = 0;
      this.lastStep = "acquirer-ready";
      this.reportTransferPhase("connected");
      this.log("acquirer-ready", "LAN auto connect ready", {
        result: "ok",
        elapsedMs: this.timers.now() - startedAt,
      });
      void closeLanSignalSession(transport, {
        pairing,
        session: signalSession,
        role: "joiner",
        status: "completed",
        now: this.timers.now(),
      }).catch(() => undefined)
        .then(() => this.cleanupStale(transport, pairing));
      return source;
    } catch (error) {
      session?.close();
      if (session !== null && this.acquirerSession?.session === session) {
        this.closeAcquirerSession("error");
      }
      try {
        pc?.close();
      } catch {
        // Already closed.
      }
      if (this.isAcquireCancelled(epoch)) return null;
      this.recordAcquireFailure("error");
      this.deps.log?.({
        step: "acquire-error",
        result: "error",
      }, `LAN acquire failed: ${describeError(error)}`);
      return null;
    } finally {
      // Only this caller's request: the eTag guard keeps a newer request from
      // another device safe.
      await clearLanPresenceRequest(transport, { eTag: written.eTag })
        .catch(() => undefined);
      const retained = session !== null
        && this.acquirerSession?.session === session;
      if (pc !== null) {
        if (!retained) {
          // Every non-success exit (no offer, wrong type, empty SDP, failed
          // answer write, no channel, inject-failed) left the connection with
          // no owner. stop() cannot close what no session holds, so close here.
          try {
            pc.close();
          } catch {
            // Already closed.
          }
        }
        this.pendingPeerConnections.delete(pc);
      }
      if (!retained && !this.stopped) {
        // cleanupStale used to hang only on the success path, so a device that
        // kept failing accumulated expired sessions until some later success or
        // TTL. A failed attempt sweeps now; once the answer was published, it
        // also leaves a terminal close marker so the host stops polling sooner.
        if (signalAnswerWritten) {
          void closeLanSignalSession(transport, {
            pairing,
            session: signalSession,
            role: "joiner",
            status: "failed",
            now: this.timers.now(),
          }).catch(() => undefined)
            .then(() => this.cleanupStale(transport, pairing));
        }
      }
    }
  }

  private recordAcquireFailure(step: string): void {
    this.lastAcquireFailureAt = this.timers.now();
    this.acquireFailureCount += 1;
    this.lastStep = `acquire-${step}`;
    this.log(`acquire-${step}`, "LAN auto connect acquire failed", {
      result: "fallback",
      elapsedMs: 0,
    });
  }

  private acquireCooldownMs(): number {
    const steps = LAN_ACQUIRE_FAILURE_COOLDOWN_STEPS_MS;
    const index = Math.min(Math.max(this.acquireFailureCount, 1), steps.length) - 1;
    return steps[index] ?? LAN_ACQUIRE_FAILURE_COOLDOWN_MS;
  }

  private acquireCooldownActive(): boolean {
    return this.lastAcquireFailureAt !== null
      && this.timers.now() - this.lastAcquireFailureAt < this.acquireCooldownMs();
  }

  private scheduleWatcher(delayMs: number): void {
    if (this.stopped) return;
    if (this.watcherTimer !== null) {
      this.timers.clearTimeout(this.watcherTimer);
      this.watcherTimer = null;
    }
    this.watcherTimer = this.timers.setTimeout(() => {
      this.watcherTimer = null;
      void this.watcherTick();
    }, delayMs);
  }

  private async watcherTick(): Promise<void> {
    if (this.stopped) return;
    this.watcherPolling = true;
    try {
      if (this.hostSession !== null) {
        // A live session already covers this room; new requests are ignored
        // until it closes (the receiver reuses the same channel).
        this.lastStep = "watcher-session-active";
        return;
      }
      if (this.acquireInFlight !== null) {
        // Acquiring does NOT close the sending role.
        //
        // The old guard skipped the whole tick while this device was acquiring,
        // on the theory that two handshakes would race. They do not: the host
        // and acquirer halves are separate fields, and the acquirer's own
        // request is filtered out by the `ownNonces` check below. What the
        // guard actually did was make the desktop — the only side that can
        // serve bytes — unreachable for however long its own download took.
        // Field log 2026-11-21 05:45: 17 consecutive skips over 23 s while the
        // phone's request aged out, then the acquire failed anyway.
        this.lastStep = "watcher-acquiring-concurrently";
      }
      const transport = this.signalTransport();
      const pairing = await this.ensurePairing(transport, false);
      if (pairing === null) {
        this.lastStep = "watcher-no-pairing";
        return;
      }
      const read = await readLanPresenceRequest(transport, {
        pairing,
        now: this.timers.now(),
      });
      if (read.status === "none") {
        this.lastStep = "no-request";
        return;
      }
      if (read.status === "ready") {
        if (this.ownNonces.has(read.record.nonce)) {
          // This device wrote the request: the peer is the receiver, so this
          // watcher must stay passive or both desktops would publish an offer.
          this.lastStep = "own-request";
          return;
        }
        if (!this.nonces.remember(read.record.nonce)) {
          this.lastStep = "request-replay";
          return;
        }
        this.lastRequestSeenAt = this.timers.now();
        this.lastStep = "request-seen";
        this.log("request-seen", "LAN presence request seen", { result: "ok" });
        await this.hostOnce(transport, pairing, read.record.nonce);
        return;
      }
      this.lastStep = `request-${read.reason}`;
      if (isLanPresenceCleanupRejection(read.reason) && read.eTag !== undefined) {
        // Expired/future-dated requests can never become valid; deleting this
        // exact version keeps the fast-mode window from polling a dead file.
        await clearLanPresenceRequest(transport, { eTag: read.eTag })
          .catch(() => undefined);
        return;
      }
      if (isLanPresenceRoomRejection(read.reason)) {
        // The room may have rotated; the next tick re-reads the cloud copy.
        this.pairing = null;
        this.pairingVerified = false;
      }
    } catch (error) {
      this.deps.log?.({
        step: "watcher-error",
        result: "error",
      }, `LAN watcher tick failed: ${describeError(error)}`);
    } finally {
      this.watcherPolling = false;
      this.watcherIntervalMs = LAN_WATCHER_IDLE_INTERVAL_MS;
      if (!this.stopped && this.hostSession === null) {
        this.scheduleWatcher(this.watcherIntervalMs);
      }
    }
  }

  private async hostOnce(
    transport: LanSignalTransport,
    pairing: LanPairingRecord,
    presenceNonce: string,
  ): Promise<void> {
    const startedAt = this.timers.now();
    // Pairing starts when this side begins publishing an offer; it ends when
    // the data channel is open and the serve handler is installed. Same rule
    // as the acquirer: an already-open channel keeps the "connected" icon.
    this.reportTransferPhase(this.hasLiveSession() ? "connected" : "pairing");
    let pc: RTCPeerConnection | null = null;
    let session: LanPeerSession | null = null;
    let publishedSession: LanSignalSession | null = null;
    try {
      pc = this.createPeerConnection();
      this.pendingPeerConnections.add(pc);
      const dc = pc.createDataChannel(CHANNEL_LABEL, { ordered: true });
      const candidates = collectCandidates(pc);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitForIce(pc, LAN_AUTO_CONNECT_ICE_WINDOW_MS, this.timers);
      if (this.stopped) return;
      const sdp = pc.localDescription?.sdp ?? "";
      if (sdp.length === 0) throw new Error("empty LAN offer SDP");
      // The presence nonce is the session id the acquirer is already polling.
      // The active pointer is still written by publishLanSignalOffer for older
      // joiners, but the new acquirer reads this session directly.
      const signalSessionNow = this.timers.now();
      const signalSession: LanSignalSession = {
        sessionId: presenceNonce,
        createdAt: signalSessionNow,
        expiresAt: signalSessionNow + LAN_SIGNAL_TTL_MS,
      };
      const published = await publishLanSignalOffer(transport, {
        pairing,
        sdp,
        session: signalSession,
        now: signalSessionNow,
        backgroundActivePointer: true,
      });
      if (this.stopped) return;
      if (published.status === "busy") {
        this.lastStep = "publish-busy";
        return;
      }
      if (published.status !== "published") {
        this.lastStep = `publish-${published.status}`;
        return;
      }
      publishedSession = published.session;
      this.lastStep = "offer-published";
      this.log("offer-published", "LAN offer published", {
        result: "ok",
        elapsedMs: this.timers.now() - startedAt,
      });
      const candidateState = { applied: 0 };
      void this.pushCandidates(
        transport, pairing, published.session, "host", candidates, sdp,
      );
      void this.pollPeerCandidates(
        transport, pairing, published.session, pc, "joiner", candidateState,
      );
      const answer = await pollLanSignal(async () => {
        const read = await readLanSignalAnswer(transport, {
          pairing,
          session: published.session,
          now: this.timers.now(),
        });
        if (read.status === "pending") return null;
        if (read.status === "closed") {
          throw new Error(`LAN answer closed: ${read.closeStatus}`);
        }
        if (read.status === "rejected") {
          throw new Error(`LAN answer rejected: ${read.reason}`);
        }
        return read;
      }, {
        timeoutMs: LAN_HOST_ANSWER_WAIT_MS,
        initialIntervalMs: 500,
        maxIntervalMs: 1_000,
        now: () => this.timers.now(),
        sleep: (ms) => this.timers.sleep(ms),
      });
      if (answer === null || this.stopped) {
        this.lastStep = "answer-timeout";
        // The finally block writes the failed close marker and sweeps stale
        // sessions for every non-success exit of this handshake.
        return;
      }
      if (answer.record.type !== "answer") return;
      this.log("answer-seen", "LAN answer seen", {
        result: "ok",
        elapsedMs: this.timers.now() - startedAt,
      });
      await pc.setRemoteDescription({
        type: "answer",
        sdp: normalizeLanSignalSdp(answer.record.payload.sdp),
      });
      try {
        await waitForChannelOpen(dc, LAN_HOST_CHANNEL_WAIT_MS, this.timers);
      } catch {
        this.lastStep = "host-channel-timeout";
        return;
      }
      if (this.stopped) return;
      session = new LanPeerSession(pc, dc);
      const record: LanHostSession = {
        session,
        dc,
      };
      this.hostSession = record;
      this.armHostIdleTimer(record);
      dc.addEventListener("close", () => {
        if (this.hostSession === record) this.closeHostSession("channel-closed");
        // Another session may still own the chip; the helper decides.
        this.syncPhaseFromSessions();
      });
      session.serveRequests(
        async (serveRequest, context) => {
          this.touchHostActivity(record);
          // The request arrival is the missing link when a receiver stalls:
          // without it there is no way to tell "request never reached the
          // sender" from "sender parked in the serve gate".
          this.log("serve-start", "LAN serve start", {
            result: "ok",
            bytes: serveRequest.size,
          });
          const outcome = await resolveLanServeFile(
            this.deps.serveGate,
            serveRequest,
            { ...context, uploadWaitMs: LAN_SERVE_UPLOAD_WAIT_MS + 10_000 },
          );
          if ("error" in outcome) {
            this.log("serve-rejected", `LAN serve rejected: ${outcome.error}`, {
              result: "fallback",
              bytes: serveRequest.size,
            });
          }
          return outcome;
        },
        (sent, total) => {
          this.touchHostActivity(record);
          this.reportTransferProgress(sent, total);
        },
        (served) => {
          this.touchHostActivity(record);
          void (async () => {
            const route = await session!.getRouteType();
            this.log("served", "LAN serve complete", {
              result: "ok",
              bytes: served.size,
              elapsedMs: served.elapsedMs,
              route,
            });
          })();
        },
      );
      // Sender-side liveness: while this channel is idle between files the
      // receiver may disappear (backgrounded, Wi-Fi change). Pinging keeps the
      // session's health current so the next request does not start on a dead
      // channel, and a silent peer tears the session down early.
      this.startHostHeartbeat(record);
      this.lastStep = "host-ready";
      this.reportTransferPhase("connected");
      this.log("host-ready", "LAN auto connect host ready", {
        result: "ok",
        elapsedMs: this.timers.now() - startedAt,
      });
      void closeLanSignalSession(transport, {
        pairing,
        session: published.session,
        role: "host",
        status: "completed",
        now: this.timers.now(),
      }).catch(() => undefined)
        .then(() => this.cleanupStale(transport, pairing));
    } catch (error) {
      session?.close();
      if (session !== null && this.hostSession?.session === session) {
        this.closeHostSession("host-error");
      }
      try {
        pc?.close();
      } catch {
        // Already closed.
      }
      this.deps.log?.({
        step: "host-error",
        result: "error",
      }, `LAN host session failed: ${describeError(error)}`);
      this.lastStep = "host-error";
    } finally {
      const retained = session !== null && this.hostSession?.session === session;
      if (pc !== null) {
        if (!retained) {
          // A failed publish/answer/channel handshake never became a live
          // session; close its connection instead of leaking it past stop().
          try {
            pc.close();
          } catch {
            // Already closed.
          }
        }
        this.pendingPeerConnections.delete(pc);
      }
      if (!retained && !this.stopped) {
        // A failed handshake must not wait for a future success (or TTL) to
        // sweep stale signaling objects. If the offer was published, leave a
        // terminal close marker so a late joiner learns the outcome.
        if (publishedSession !== null) {
          void closeLanSignalSession(transport, {
            pairing,
            session: publishedSession,
            role: "host",
            status: "failed",
            now: this.timers.now(),
          }).catch(() => undefined)
            .then(() => this.cleanupStale(transport, pairing));
        }
      }
      // Every host handshake ends on this tick either with a live session
      // (`connected`) or with nothing to show (`null`); without this a failed
      // publish/answer timeout would leave the chip parked on "pairing".
      this.syncPhaseFromSessions();
    }
  }

  private closeHostSession(reason: string): void {
    const host = this.hostSession;
    if (host === null) return;
    this.hostSession = null;
    this.clearHostIdleTimer();
    this.stopHostHeartbeat();
    host.session.close();
    this.lastStep = `host-closed:${reason}`;
    this.log("host-closed", "LAN host session closed", { result: reason });
    this.syncPhaseFromSessions();
    if (!this.stopped) this.scheduleWatcher(LAN_WATCHER_IDLE_INTERVAL_MS);
  }

  private armHostIdleTimer(record: LanHostSession): void {
    this.clearHostIdleTimer();
    this.hostIdleTimer = this.timers.setTimeout(() => {
      this.hostIdleTimer = null;
      if (this.stopped || this.hostSession !== record) return;
      if (record.session.isBusy()) {
        this.armHostIdleTimer(record);
        return;
      }
      this.closeHostSession("idle-timeout");
    }, LAN_SESSION_IDLE_TIMEOUT_MS);
  }

  private touchHostActivity(record: LanHostSession): void {
    if (this.hostSession === record) this.armHostIdleTimer(record);
  }

  private clearHostIdleTimer(): void {
    if (this.hostIdleTimer === null) return;
    this.timers.clearTimeout(this.hostIdleTimer);
    this.hostIdleTimer = null;
  }

  /**
   * Periodic liveness probe for the sender's open channel.
   *
   * One timer for the whole session, not one per file: the point is to notice a
   * peer that vanished between files. A silent peer closes the session so the
   * receiver's next request pays for a fresh handshake instead of stalling on a
   * dead channel.
   */
  private startHostHeartbeat(record: LanHostSession): void {
    this.stopHostHeartbeat();
    const tick = (): void => {
      this.hostHeartbeat = null;
      if (this.stopped || this.hostSession !== record) return;
      const health = record.session.getHealth(LAN_TRANSFER_SILENCE_MS);
      // While this side is serving, a missing pong is not evidence of a dead
      // peer: the receiver is processing a large payload and may answer late.
      // The payload watchdog (15 s without progress) and the ack/drain bounds
      // close a genuinely dead transfer, so the heartbeat must not race them.
      if (!health.healthy && !record.session.isServing()) {
        this.closeHostSession("peer-silent");
        return;
      }
      record.session.ping();
      this.hostHeartbeat = this.timers.setTimeout(
        tick,
        LAN_HEARTBEAT_INTERVAL_MS,
      );
    };
    this.hostHeartbeat = this.timers.setTimeout(
      tick,
      LAN_HEARTBEAT_INTERVAL_MS,
    );
  }

  private stopHostHeartbeat(): void {
    if (this.hostHeartbeat === null) return;
    this.timers.clearTimeout(this.hostHeartbeat);
    this.hostHeartbeat = null;
  }

  private closeAcquirerSession(reason: string): void {
    const acquirer = this.acquirerSession;
    if (acquirer === null) return;
    this.acquirerSession = null;
    this.clearAcquirerIdleTimer();
    acquirer.session.close();
    this.deps.clearSource();
    this.lastStep = `acquirer-closed:${reason}`;
    this.log("acquirer-closed", "LAN acquirer session closed", { result: reason });
    this.syncPhaseFromSessions();
  }

  private armAcquirerIdleTimer(record: LanAcquirerSession): void {
    this.clearAcquirerIdleTimer();
    this.acquirerIdleTimer = this.timers.setTimeout(() => {
      this.acquirerIdleTimer = null;
      if (this.stopped || this.acquirerSession !== record) return;
      if (record.session.isBusy()) {
        this.armAcquirerIdleTimer(record);
        return;
      }
      this.closeAcquirerSession("idle-timeout");
    }, LAN_SESSION_IDLE_TIMEOUT_MS);
  }

  private touchAcquirerActivity(): void {
    const record = this.acquirerSession;
    if (record !== null) this.armAcquirerIdleTimer(record);
  }

  private clearAcquirerIdleTimer(): void {
    if (this.acquirerIdleTimer === null) return;
    this.timers.clearTimeout(this.acquirerIdleTimer);
    this.acquirerIdleTimer = null;
  }

  /** True when either role currently owns an open-channel session record. */
  private hasLiveSession(): boolean {
    return this.hostSession !== null || this.acquirerSession !== null;
  }

  /**
   * Recompute the chip phase from what this manager actually owns.
   *
   * A live session (either role) is "connected"; a handshake in flight with no
   * session yet is "pairing"; otherwise there is nothing to show. Called after
   * every lifecycle edge so a channel close cannot leave a stale icon behind,
   * and skipped in favour of `null` once the manager is stopped.
   */
  private syncPhaseFromSessions(): void {
    if (this.stopped) {
      this.reportTransferPhase(null);
      return;
    }
    if (this.hostSession !== null || this.acquirerSession !== null) {
      this.reportTransferPhase("connected");
      return;
    }
    this.reportTransferPhase(this.acquireInFlight !== null ? "pairing" : null);
  }

  /** One chip phase report. The sink is display-only, so a throwing callback
   *  (a broken host hook) must never disturb the session itself. */
  private reportTransferPhase(phase: LanTransferPhase | null): void {
    if (phase === this.reportedPhase) return;
    this.reportedPhase = phase;
    try {
      this.deps.reportPhase?.(phase);
    } catch {
      // Display-only sink; the transfer never depends on it.
    }
  }

  /** One byte-progress report; same isolation as `reportTransferPhase`.
   *
   *  Bytes moving is itself the "transferring" phase, so the phase is reported
   *  here rather than guessed from a timer; the last callback of a payload
   *  returns the chip to "connected" while the channel stays open. */
  private reportTransferProgress(downloaded: number, total: number): void {
    if (!(downloaded > 0)) return;
    this.reportTransferPhase("transferring");
    try {
      this.deps.reportProgress?.(downloaded, total);
    } catch {
      // Display-only sink; the transfer never depends on it.
    }
    if (total > 0 && downloaded >= total) {
      this.reportTransferPhase("connected");
    }
  }

  /**
   * Publish only the candidates that are NOT already inside the sent SDP.
   *
   * The SDP is published after a full gather window, so the normal case is
   * "nothing to send": every candidate the peer needs is already in the SDP it
   * reads. Writing a candidate file anyway cost one cloud RTT per role per
   * handshake for no information. Only a candidate that appears after the SDP
   * snapshot (a path change mid-handshake) is worth a round trip, and that is
   * exactly what this publishes.
   *
   * Failures stay advisory: the SDP remains the authoritative copy.
   */
  private async pushCandidates(
    transport: LanSignalTransport,
    pairing: LanPairingRecord,
    session: LanSignalSession,
    role: "host" | "joiner",
    candidates: CandidateCollector,
    sdp: string,
  ): Promise<void> {
    const publish = async (values: string[]): Promise<void> => {
      const late = values.filter((candidate) => !sdp.includes(candidate));
      if (late.length === 0) return;
      try {
        await writeLanSignalCandidates(transport, {
          pairing,
          session,
          role,
          candidates: late,
          now: this.timers.now(),
        });
      } catch {
        // Advisory only.
      }
    };
    await publish(candidates.read());
    // One late flush catches a path change after the SDP snapshot.
    await this.timers.sleep(2_500);
    if (this.stopped) return;
    await publish(candidates.read());
  }

  private async pollPeerCandidates(
    transport: LanSignalTransport,
    pairing: LanPairingRecord,
    session: LanSignalSession,
    pc: RTCPeerConnection,
    role: "host" | "joiner",
    state: { applied: number },
  ): Promise<void> {
    const deadline = this.timers.now() + LAN_AUTO_CONNECT_CANDIDATE_WINDOW_MS;
    while (!this.stopped && this.timers.now() < deadline) {
      try {
        const read = await readLanSignalCandidates(transport, {
          pairing,
          session,
          role,
          now: this.timers.now(),
        });
        if (read.status === "ready" && read.record.type === "candidates") {
          const values = read.record.payload.candidates;
          for (const candidate of values.slice(state.applied)) {
            await addRemoteCandidate(pc, candidate);
          }
          state.applied = values.length;
        } else if (read.status === "closed" || read.status === "rejected") {
          return;
        }
      } catch {
        // The SDP snapshot remains the fallback.
      }
      await this.timers.sleep(CANDIDATE_POLL_MS);
    }
  }

  private async ensurePairing(
    transport: LanSignalTransport,
    create: boolean,
  ): Promise<LanPairingRecord | null> {
    if (this.pairing !== null && this.pairingVerified) return this.pairing;
    if (this.pairing !== null && await verifyLanPairingRecord(this.pairing)) {
      this.pairingVerified = true;
      return this.pairing;
    }
    this.pairing = null;
    this.pairingVerified = false;
    try {
      const cloud = await readLanPairing(transport);
      if (cloud.status === "ready") {
        this.pairing = cloud.record;
        this.pairingVerified = true;
        await this.saveLocalPairing(cloud.record);
        return cloud.record;
      }
      if (cloud.status === "invalid") return null;
      if (!create) return null;
      const provisioned = await provisionLanPairing(transport);
      if (provisioned.status !== "ready") return null;
      this.pairing = provisioned.record;
      this.pairingVerified = true;
      await this.saveLocalPairing(provisioned.record);
      return provisioned.record;
    } catch {
      return null;
    }
  }

  private async saveLocalPairing(record: LanPairingRecord): Promise<void> {
    if (this.deps.savePairing === undefined) return;
    try {
      await this.deps.savePairing(serializeLanPairingRecord(record));
    } catch {
      // The cloud copy is authoritative; the local one is only a cache.
    }
  }

  private async cleanupStale(
    transport: LanSignalTransport,
    pairing: LanPairingRecord,
  ): Promise<void> {
    try {
      await cleanupExpiredLanSignalSessions(transport, {
        pairing,
        maxSessions: 8,
      });
    } catch {
      // Best-effort; never blocks a session.
    }
  }

  /**
   * Serialize transfers over the single channel and drop the cached source as
   * soon as the channel is no longer open.
   */
  private wrapSource(
    source: LanContentSource,
    dc: RTCDataChannel,
    peer: LanPeerSession | null = null,
  ): LanContentSource {
    const run = <T>(task: () => Promise<T>): Promise<T> => {
      const next = this.transferChain.then(task);
      this.transferChain = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    };
    /**
     * Fail a transfer as soon as the peer provably stopped answering, instead
     * of waiting for SCTP's 30 s dead-connection timer. The caller then falls
     * back to the cloud within seconds; the session is torn down so the next
     * file re-acquires a fresh channel instead of reusing a half-dead one.
     *
     * The abort race matters even before the task starts: a per-file deadline
     * can fire while this transfer is still queued behind another file. The
     * caller must get its rejection immediately, but a queued request does not
     * own the shared wire: only a transfer that has actually started may close
     * the session. Tearing it down from a queued waiter would reject the file
     * that is legitimately in flight and push both to the cloud.
     */
    const guarded = <T>(
      task: () => Promise<T>,
      signal?: AbortSignal,
    ): Promise<T> => {
      let started = false;
      const next = run(async () => {
        if (signal?.aborted === true) {
          // Queued and already cancelled: drop this request only. Closing the
          // session here (or in the abort listener below) would kill whatever
          // transfer currently owns the channel.
          throw new Error("LAN request aborted");
        }
        started = true;
        if (peer !== null) {
          const health = peer.getHealth(LAN_TRANSFER_SILENCE_MS);
          if (!health.healthy) {
            this.closeAcquirerSession("peer-silent");
            throw new Error("LAN peer stopped responding");
          }
          peer.ping();
        }
        this.touchAcquirerActivity();
        try {
          return await task();
        } finally {
          this.touchAcquirerActivity();
        }
      });
      if (signal === undefined) return next;
      return new Promise<T>((resolve, reject) => {
        let settled = false;
        const onAbort = (): void => {
          if (settled) return;
          settled = true;
          // Ownership: an active transfer may close the session it is using;
          // a waiter still queued behind another file must not.
          if (started) this.closeAcquirerSession("aborted");
          reject(new Error("LAN request aborted"));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        next.then(
          (value) => {
            if (settled) return;
            settled = true;
            signal.removeEventListener("abort", onAbort);
            resolve(value);
          },
          (error: unknown) => {
            if (settled) return;
            settled = true;
            signal.removeEventListener("abort", onAbort);
            reject(error instanceof Error ? error : new Error(String(error)));
          },
        );
      });
    };
    const withActivity = (
      progress?: (downloaded: number, total: number) => void,
    ): ((downloaded: number, total: number) => void) | undefined =>
      progress === undefined
        ? () => this.touchAcquirerActivity()
        : (downloaded, total) => {
          this.touchAcquirerActivity();
          progress(downloaded, total);
        };
    return {
      downloadFile: (hint, progress, signal) => guarded(
        () => source.downloadFile(hint, withActivity(progress), signal),
        signal,
      ),
      downloadFileToPath: (hint, localPath, adapter, progress, signal) =>
        guarded(
          () => source.downloadFileToPath(
            hint,
            localPath,
            adapter,
            withActivity(progress),
            signal,
          ),
          signal,
        ),
      getRouteType: async (): Promise<LanRouteType> => {
        if (dc.readyState !== "open" && this.acquirerSession !== null) {
          this.closeAcquirerSession("channel-not-open");
        }
        return source.getRouteType?.() ?? "unknown";
      },
      isHealthy: () => dc.readyState === "open"
        && (peer === null
          || peer.getHealth(LAN_TRANSFER_SILENCE_MS).healthy),
    };
  }

  private createPeerConnection(): RTCPeerConnection {
    if (this.deps.createPeerConnection !== undefined) {
      return this.deps.createPeerConnection();
    }
    return new RTCPeerConnection({ iceServers: [] });
  }

  private log(
    step: string,
    message: string,
    details: Pick<LanAutoConnectLogEvent, "bytes" | "elapsedMs" | "result" | "route">,
  ): void {
    this.deps.log?.({
      step,
      ...details,
    }, message);
  }
}

interface LanHostSession {
  session: LanPeerSession;
  dc: RTCDataChannel;
}

interface LanAcquirerSession {
  session: LanPeerSession;
  dc: RTCDataChannel;
  source: LanContentSource;
}

interface CandidateCollector {
  read(): string[];
}

const defaultTimers: LanAutoConnectTimers = {
  now: () => Date.now(),
  setTimeout: (handler, ms) => compatSetTimeout(handler, ms),
  clearTimeout: (handle) => compatClearTimeout(handle as number | null),
  sleep: (ms) => new Promise((resolve) => {
    compatSetTimeout(resolve, ms);
  }),
};

/**
 * How long a download may block on the handshake before using the cloud.
 *
 * Waiting only wins when the LAN copy would still finish earlier than the
 * cloud copy, and the cloud cost grows with size. Small files therefore get the
 * floor (fall back at once, let the background handshake finish) while files at
 * or above `LAN_ACQUIRE_WAIT_FULL_BYTES` may wait out the whole window. The
 * curve is deliberately linear and monotonic: no tuning knob, no per-file
 * special case, and the ceiling stays below the handshake deadline.
 */
export function acquireAwaitMs(fileSize: number): number {
  if (!Number.isFinite(fileSize) || fileSize <= 0) return LAN_ACQUIRE_AWAIT_MS;
  if (fileSize >= LAN_ACQUIRE_WAIT_FULL_BYTES) return LAN_ACQUIRE_WAIT_MAX_MS;
  const ratio = fileSize / LAN_ACQUIRE_WAIT_FULL_BYTES;
  return Math.round(
    LAN_ACQUIRE_AWAIT_MS
      + (LAN_ACQUIRE_WAIT_MAX_MS - LAN_ACQUIRE_AWAIT_MS) * ratio,
  );
}

function collectCandidates(pc: RTCPeerConnection): CandidateCollector {
  const values: string[] = [];
  pc.addEventListener("icecandidate", (event) => {
    const candidate = event.candidate?.candidate;
    if (typeof candidate === "string" && candidate.length > 0) {
      values.push(candidate);
    }
  });
  return {
    read: () => [...values],
  };
}

function createChannelPromise(): {
  resolve(channel: RTCDataChannel): void;
  wait(timeoutMs: number, timers: LanAutoConnectTimers): Promise<RTCDataChannel | null>;
} {
  let settled = false;
  let resolveValue: (channel: RTCDataChannel | null) => void = () => undefined;
  const promise = new Promise<RTCDataChannel | null>((resolve) => {
    resolveValue = resolve;
  });
  return {
    resolve: (channel) => {
      if (settled) return;
      settled = true;
      resolveValue(channel);
    },
    wait: (timeoutMs, timers) => {
      let timer: unknown = null;
      const timeout = new Promise<RTCDataChannel | null>((resolve) => {
        timer = timers.setTimeout(() => resolve(null), timeoutMs);
      });
      return Promise.race([promise, timeout]).finally(() => {
        if (timer !== null) timers.clearTimeout(timer);
      });
    },
  };
}

async function addRemoteCandidate(
  pc: RTCPeerConnection,
  candidate: string,
): Promise<void> {
  try {
    await pc.addIceCandidate({ candidate });
    return;
  } catch {
    // Fall through to an explicit data-channel m-line binding.
  }
  const mid = pc.getTransceivers?.()[0]?.mid ?? "0";
  try {
    await pc.addIceCandidate({ candidate, sdpMid: mid, sdpMLineIndex: 0 });
  } catch {
    // The early SDP snapshot remains the fallback.
  }
}


/**
 * Wait at most `timeoutMs` for early ICE gathering; the SDP snapshot taken
 * afterwards is complete enough because the candidate batches follow it.
 */
async function waitForIce(
  pc: RTCPeerConnection,
  timeoutMs: number,
  timers: LanAutoConnectTimers,
): Promise<void> {
  if (pc.iceGatheringState === "complete") return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      pc.removeEventListener("icegatheringstatechange", onChange);
      if (timer !== null) timers.clearTimeout(timer);
      resolve();
    };
    const onChange = (): void => {
      if (pc.iceGatheringState === "complete") finish();
    };
    const timer = timers.setTimeout(finish, timeoutMs);
    pc.addEventListener("icegatheringstatechange", onChange);
  });
}

/** Wait for a data channel to open; a close or the deadline rejects. */
async function waitForChannelOpen(
  dc: RTCDataChannel,
  timeoutMs: number,
  timers: LanAutoConnectTimers,
): Promise<void> {
  if (dc.readyState === "open") return;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      dc.removeEventListener("open", onOpen);
      dc.removeEventListener("close", onClose);
      if (timer !== null) timers.clearTimeout(timer);
      if (error === undefined) resolve();
      else reject(error);
    };
    const onOpen = (): void => finish();
    const onClose = (): void => finish(new Error("LAN data channel closed"));
    const timer = timers.setTimeout(
      () => finish(new Error("LAN data channel open timeout")),
      timeoutMs,
    );
    dc.addEventListener("open", onOpen);
    dc.addEventListener("close", onClose);
  });
}

/**
 * Await `promise` for at most `timeoutMs`, then resolve `undefined` without
 * cancelling the work. Timer-seam driven so tests stay deterministic.
 */
async function waitBounded<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timers: LanAutoConnectTimers,
): Promise<T | undefined> {
  let timer: unknown = null;
  const timeout = new Promise<undefined>((resolve) => {
    timer = timers.setTimeout(() => resolve(undefined), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== null) timers.clearTimeout(timer);
  }
}
