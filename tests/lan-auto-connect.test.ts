import { describe, expect, it, vi } from "vitest";
import {
  LAN_PAIRING_PATH,
  LAN_SIGNAL_PROTOCOL_VERSION,
  LAN_SIGNAL_TTL_MS,
  LAN_SIGNALING_FORMAT_VERSION,
  createLanPairingRecord,
  publishLanSignalOffer,
  readLanSignalOffer,
  serializeLanPairingRecord,
  writeLanSignalAnswer,
  type LanPairingRecord,
  type LanSignalDeleteOptions,
  type LanSignalSession,
  type LanSignalTextObject,
  type LanSignalTransport,
  type LanSignalWriteOptions,
} from "../src/sync/lan-signaling";
import {
  LAN_PRESENCE_REQUEST_PATH,
  createLanPresenceRequest,
  readLanPresenceRequest,
  serializeLanPresenceRequest,
} from "../src/sync/lan-presence";
import {
  LAN_ACQUIRE_AWAIT_MS,
  LAN_ACQUIRE_CHANNEL_WAIT_MS,
  LAN_ACQUIRE_FAILURE_COOLDOWN_MS,
  LAN_ACQUIRE_FAILURE_COOLDOWN_STEPS_MS,
  LAN_ACQUIRE_OFFER_WAIT_MS,
  LAN_ACQUIRE_POLL_INITIAL_MS,
  LAN_ACQUIRE_POLL_MAX_MS,
  LAN_ACQUIRE_WAIT_FULL_BYTES,
  LAN_ACQUIRE_WAIT_MAX_MS,
  LAN_AUTO_CONNECT_CANDIDATE_WINDOW_MS,
  LAN_AUTO_CONNECT_ICE_WINDOW_MS,
  LAN_HEARTBEAT_INTERVAL_MS,
  LAN_HOST_ANSWER_WAIT_MS,
  LAN_HOST_CHANNEL_WAIT_MS,
  LAN_SESSION_IDLE_TIMEOUT_MS,
  LAN_TRANSFER_SILENCE_MS,
  LAN_WATCHER_IDLE_INTERVAL_MS,
  LanAutoConnectManager,
  acquireAwaitMs,
  type LanAutoConnectDeps,
  type LanAutoConnectLogEvent,
  type LanAutoConnectState,
  type LanAutoConnectTimers,
} from "../src/sync/lan-auto-connect";

/**
 * Compile-time inventory of the manager's public contract, mirroring the
 * signaling test: keeps accidental surface drift visible without exporting
 * unused runtime values.
 */
type LanAutoConnectContractTypes = [
  LanAutoConnectDeps,
  LanAutoConnectLogEvent,
  LanAutoConnectState,
  LanAutoConnectTimers,
];
import type { LanContentSource } from "../src/sync/lan-content-source";
import type { LanServeGateDeps } from "../src/sync/lan-serve-gate";

const ROOM_SECRET = "11".repeat(32);
const HOST_FINGERPRINT = "ab".repeat(32);
const JOINER_FINGERPRINT = "cd".repeat(32);
const HOST_SDP = sdpWithFingerprint(HOST_FINGERPRINT);
const JOINER_SDP = sdpWithFingerprint(JOINER_FINGERPRINT);
const HOST_CANDIDATE = "candidate:1 1 UDP 2122260223 192.168.1.10 50000 typ host";

function sdpWithFingerprint(fingerprint: string): string {
  const colonized = fingerprint.match(/.{2}/g)?.join(":").toUpperCase()
    ?? fingerprint;
  return [
    "v=0",
    "o=- 1 2 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    `a=fingerprint:sha-256 ${colonized}`,
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
    "",
  ].join("\r\n");
}

/** Deterministic clock: every sleep advances it instead of waiting. */
class FakeClock implements LanAutoConnectTimers {
  value = 1_000_000;
  readonly scheduled: Array<{ id: number; at: number; handler: () => void }> = [];
  private nextId = 1;
  readonly sleeps: number[] = [];

  now(): number {
    return this.value;
  }

  setTimeout(handler: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.scheduled.push({ id, at: this.value + ms, handler });
    return id;
  }

  clearTimeout(handle: unknown): void {
    const index = this.scheduled.findIndex((entry) => entry.id === handle);
    if (index >= 0) this.scheduled.splice(index, 1);
  }

  async sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    this.value += ms;
    // Yield to the real event loop so a background test peer can observe the
    // cloud objects this role just wrote. Without this the whole fake-clock
    // window can elapse inside one microtask chain and the peer never runs.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

class FakeDataChannel {
  binaryType = "";
  bufferedAmountLowThreshold = 0;
  bufferedAmount = 0;
  readyState = "connecting";
  readonly sent: unknown[] = [];
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: unknown): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.emit("close", {});
  }

  open(): void {
    if (this.readyState === "open") return;
    this.readyState = "open";
    this.emit("open", {});
  }

  emit(type: string, event: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
}

class FakePeerConnection {
  iceGatheringState: RTCIceGatheringState = "complete";
  ondatachannel: ((event: { channel: FakeDataChannel }) => void) | null = null;
  localDescription: { type: string; sdp: string } | null = null;
  remoteDescription: { type: string; sdp: string } | null = null;
  channel: FakeDataChannel | null = null;
  closed = false;
  private candidateListeners: Array<(event: { candidate?: { candidate: string } }) => void> = [];

  createDataChannel(): FakeDataChannel {
    this.channel = new FakeDataChannel();
    return this.channel;
  }

  async createOffer(): Promise<{ type: "offer"; sdp: string }> {
    return { type: "offer", sdp: HOST_SDP };
  }

  async createAnswer(): Promise<{ type: "answer"; sdp: string }> {
    return { type: "answer", sdp: JOINER_SDP };
  }

  async setLocalDescription(description: { type: string; sdp: string }): Promise<void> {
    this.localDescription = description;
    queueMicrotask(() => {
      for (const listener of this.candidateListeners) {
        listener({ candidate: { candidate: HOST_CANDIDATE } });
      }
    });
  }

  async setRemoteDescription(description: { type: string; sdp: string }): Promise<void> {
    this.remoteDescription = description;
    if (description.type === "offer") {
      const channel = new FakeDataChannel();
      this.channel = channel;
      this.ondatachannel?.({ channel });
      queueMicrotask(() => channel.open());
      return;
    }
    const channel = this.channel;
    queueMicrotask(() => channel?.open());
  }

  addEventListener(type: string, listener: (event: never) => void): void {
    if (type === "icecandidate") {
      this.candidateListeners.push(listener as never);
    }
  }

  removeEventListener(type: string, listener: (event: never) => void): void {
    if (type === "icecandidate") {
      this.candidateListeners = this.candidateListeners.filter(
        (entry) => entry !== listener,
      );
    }
  }

  getTransceivers(): Array<{ mid: string }> {
    return [{ mid: "0" }];
  }

  async addIceCandidate(): Promise<void> {}

  close(): void {
    this.closed = true;
    this.channel?.close();
  }

  async getStats(): Promise<Map<string, Record<string, unknown>>> {
    return new Map();
  }
}

class FakeSignalTransport implements LanSignalTransport {
  readonly files = new Map<string, { text: string; eTag: string }>();
  readonly readPaths: string[] = [];
  readonly writePaths: string[] = [];
  readonly deletePaths: string[] = [];
  listCalls = 0;
  private sequence = 0;
  failAllWrites = false;

  async readText(path: string): Promise<LanSignalTextObject | null> {
    this.readPaths.push(path);
    const entry = this.files.get(path);
    return entry === undefined ? null : { path, eTag: entry.eTag, text: entry.text };
  }

  async writeText(
    path: string,
    text: string,
    options?: LanSignalWriteOptions,
  ): Promise<{ path: string; eTag: string }> {
    this.writePaths.push(path);
    if (this.failAllWrites) throw new Error("cloud write failed");
    const existing = this.files.get(path);
    if (options?.createOnly === true && existing !== undefined) {
      throw new Error("already exists");
    }
    if (options?.ifMatch !== undefined && existing?.eTag !== options.ifMatch) {
      throw new Error("stale eTag");
    }
    const eTag = `etag-${++this.sequence}`;
    this.files.set(path, { text, eTag });
    return { path, eTag };
  }

  async delete(
    path: string,
    options?: LanSignalDeleteOptions,
  ): Promise<boolean> {
    this.deletePaths.push(path);
    const existing = this.files.get(path);
    if (existing === undefined) return false;
    if (options?.ifMatch !== undefined && existing.eTag !== options.ifMatch) {
      return false;
    }
    this.files.delete(path);
    return true;
  }

  async listPaths(): Promise<string[]> {
    this.listCalls += 1;
    return [];
  }

  put(path: string, text: string): string {
    const eTag = `raw-${++this.sequence}`;
    this.files.set(path, { text, eTag });
    return eTag;
  }
}

async function pairing(): Promise<LanPairingRecord> {
  return createLanPairingRecord({
    now: 900_000,
    randomBytes: (length) => new Uint8Array(length).fill(0x11),
  });
}

async function seedPairing(
  transport: FakeSignalTransport,
  record: LanPairingRecord,
): Promise<void> {
  transport.put(LAN_PAIRING_PATH, serializeLanPairingRecord(record));
}

async function seedPresence(
  transport: FakeSignalTransport,
  room: LanPairingRecord,
  clock: FakeClock,
): Promise<void> {
  const request = await createLanPresenceRequest({
    pairing: room,
    now: clock.now(),
    ttlMs: 60_000,
  });
  if (request === null) throw new Error("presence request was rejected");
  transport.put(LAN_PRESENCE_REQUEST_PATH, serializeLanPresenceRequest(request));
}

function serveGate(): LanServeGateDeps {
  return {
    isReady: () => true,
    getBaseEntry: () => undefined,
    shouldSyncPath: () => false,
    readRemoteETag: async () => null,
    readLocalFile: async () => null,
  };
}

interface HarnessOptions {
  mobile?: boolean;
  transport?: FakeSignalTransport;
  clock?: FakeClock;
  /** Throw from the sidebar sinks to prove they are display-only. */
  brokenSink?: boolean;
  /** Override the sender gate; the default refuses every request. */
  serveGate?: LanServeGateDeps;
}

function harness(options: HarnessOptions = {}) {
  const transport = options.transport ?? new FakeSignalTransport();
  const clock = options.clock ?? new FakeClock();
  const logs: Array<{ event: LanAutoConnectLogEvent; message: string }> = [];
  const injected: LanContentSource[] = [];
  const phases: Array<"pairing" | "connected" | "transferring" | null> = [];
  const progress: Array<{ downloaded: number; total: number }> = [];
  const peerConnections: FakePeerConnection[] = [];
  let clears = 0;
  let transportCreates = 0;
  const manager = new LanAutoConnectManager({
    createTransport: () => {
      transportCreates += 1;
      return transport;
    },
    serveGate: options.serveGate ?? serveGate(),
    injectSource: (source) => {
      injected.push(source);
      return true;
    },
    clearSource: () => {
      clears += 1;
    },
    platform: {
      isDesktopApp: !options.mobile,
      isMobileApp: options.mobile === true,
      isIosApp: false,
      isAndroidApp: false,
      isDesktop: !options.mobile,
      isMobile: options.mobile === true,
      isTablet: false,
    },
    timers: clock,
    createPeerConnection: () => {
      const peer = new FakePeerConnection();
      peerConnections.push(peer);
      return peer as unknown as RTCPeerConnection;
    },
    log: (event, message) => logs.push({ event, message }),
    // A throwing sink must never disturb the session (S5b).
    reportPhase: (phase) => {
      phases.push(phase);
      if (options.brokenSink === true) throw new Error("sidebar sink is gone");
    },
    reportProgress: (downloaded, total) => {
      progress.push({ downloaded, total });
      if (options.brokenSink === true) throw new Error("sidebar sink is gone");
    },
  });
  return {
    manager,
    transport,
    clock,
    logs,
    injected,
    phases,
    progress,
    peerConnections,
    clears: () => clears,
    transportCreates: () => transportCreates,
  };
}

/** Background test peer: read the presence nonce session, then answer once. */
async function answerOnce(
  transport: FakeSignalTransport,
  room: LanPairingRecord,
  clock: FakeClock,
): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const presence = await readLanPresenceRequest(transport, {
      pairing: room,
      now: clock.now(),
    });
    if (presence.status === "ready") {
      const session: LanSignalSession = {
        sessionId: presence.record.nonce,
        createdAt: clock.now(),
        expiresAt: clock.now() + LAN_SIGNAL_TTL_MS,
      };
      const offer = await readLanSignalOffer(transport, {
        pairing: room,
        session,
        now: clock.now(),
        skipActivePointer: true,
      });
      if (offer.status === "ready" && offer.record.type === "offer") {
        await writeLanSignalAnswer(transport, {
          pairing: room,
          session,
          sdp: JOINER_SDP,
          now: clock.now(),
          skipActivePointer: true,
        });
        return;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("test peer never saw an offer");
}

/** Background test host: wait for a presence request, then publish one offer. */
async function publishOnce(
  transport: FakeSignalTransport,
  room: LanPairingRecord,
  clock: FakeClock,
): Promise<LanSignalSession> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const presence = await readLanPresenceRequest(transport, {
      pairing: room,
      now: clock.now(),
    });
    if (presence.status === "ready") {
      const session: LanSignalSession = {
        sessionId: presence.record.nonce,
        createdAt: clock.now(),
        expiresAt: clock.now() + LAN_SIGNAL_TTL_MS,
      };
      const published = await publishLanSignalOffer(transport, {
        pairing: room,
        sdp: HOST_SDP,
        session,
        now: clock.now(),
      });
      if (published.status === "published") return published.session;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("test host never saw a presence request");
}

describe("LAN auto connect watcher", () => {
  it("keeps polling and handshake budgets inside the agreed bounds", () => {
    // Cadence is the cost/benefit stop condition for this slice. Idle polls
    // must stay cheap enough to leave running all day; the 2026-12-02 decision
    // accepts up to 15 s of first-connect latency after a long idle in exchange
    // for ~4x fewer cloud control reads. 2026-12-29 removes the active window:
    // the watcher returns to this idle cadence after every session.
    expect(LAN_WATCHER_IDLE_INTERVAL_MS).toBeGreaterThanOrEqual(10_000);
    expect(LAN_WATCHER_IDLE_INTERVAL_MS).toBeLessThanOrEqual(20_000);
    // The acquisition window must exceed the real handshake (~19–20 s on the
    // field control plane), otherwise the peer answers after the phone gave up.
    expect(LAN_ACQUIRE_OFFER_WAIT_MS).toBeGreaterThanOrEqual(30_000);
    expect(LAN_ACQUIRE_OFFER_WAIT_MS).toBeLessThanOrEqual(45_000);
    // Small files still fall back at once; waiting only pays off once the
    // cloud copy would itself take longer than a handshake.
    expect(LAN_ACQUIRE_AWAIT_MS).toBeGreaterThan(0);
    expect(LAN_ACQUIRE_AWAIT_MS).toBeLessThanOrEqual(5_000);
    expect(LAN_ACQUIRE_POLL_INITIAL_MS).toBe(500);
    expect(LAN_ACQUIRE_POLL_MAX_MS).toBe(4_000);
    expect(LAN_ACQUIRE_CHANNEL_WAIT_MS).toBeGreaterThan(0);
    expect(LAN_ACQUIRE_FAILURE_COOLDOWN_MS).toBe(60_000);
    expect(LAN_ACQUIRE_FAILURE_COOLDOWN_STEPS_MS).toEqual([
      60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000,
    ]);
    expect(LAN_SESSION_IDLE_TIMEOUT_MS).toBeGreaterThanOrEqual(2 * 60_000);
    expect(LAN_SESSION_IDLE_TIMEOUT_MS).toBeLessThanOrEqual(5 * 60_000);
    expect(LAN_HOST_ANSWER_WAIT_MS).toBeGreaterThan(0);
    expect(LAN_HOST_CHANNEL_WAIT_MS).toBeGreaterThan(0);
    // A short gather before publishing keeps candidates off the cloud control
    // plane; late candidates still ride the candidate poll. 1.5 s on 2026-12-02
    // replaced the old 3 s window for first-connect latency.
    expect(LAN_AUTO_CONNECT_ICE_WINDOW_MS).toBeGreaterThanOrEqual(1_000);
    expect(LAN_AUTO_CONNECT_ICE_WINDOW_MS).toBeLessThanOrEqual(2_000);
    expect(LAN_AUTO_CONNECT_CANDIDATE_WINDOW_MS).toBeGreaterThan(0);
    expect(LAN_AUTO_CONNECT_CANDIDATE_WINDOW_MS).toBeLessThanOrEqual(10_000);
    // Heartbeats must fire well inside SCTP's own 30 s dead-peer timer.
    expect(LAN_HEARTBEAT_INTERVAL_MS).toBeGreaterThan(0);
    expect(LAN_HEARTBEAT_INTERVAL_MS).toBeLessThanOrEqual(3_000);
    expect(LAN_TRANSFER_SILENCE_MS).toBeGreaterThan(
      LAN_HEARTBEAT_INTERVAL_MS,
    );
    expect(LAN_TRANSFER_SILENCE_MS).toBeLessThan(30_000);
    // The contract type inventory is referenced so a rename breaks here too.
    const inventory: LanAutoConnectContractTypes = [
      {} as LanAutoConnectDeps,
      {} as LanAutoConnectLogEvent,
      {} as LanAutoConnectState,
      {} as LanAutoConnectTimers,
    ];
    expect(inventory).toHaveLength(4);
  });

  it("scales the per-download wait with size and caps it at the handshake", () => {
    // Small files never block: a handshake cannot pay for itself there.
    expect(acquireAwaitMs(0)).toBe(LAN_ACQUIRE_AWAIT_MS);
    expect(acquireAwaitMs(256 * 1024)).toBeLessThanOrEqual(
      LAN_ACQUIRE_AWAIT_MS + 500,
    );
    // The curve is monotonic, so a larger file may wait longer.
    const mid = acquireAwaitMs(LAN_ACQUIRE_WAIT_FULL_BYTES / 2);
    expect(mid).toBeGreaterThan(LAN_ACQUIRE_AWAIT_MS);
    expect(mid).toBeLessThan(LAN_ACQUIRE_WAIT_MAX_MS);
    const quarter = acquireAwaitMs(LAN_ACQUIRE_WAIT_FULL_BYTES / 4);
    expect(quarter).toBeLessThan(mid);
    // At and above the full size the ceiling applies, and it never exceeds
    // the acquire deadline it is meant to cover.
    expect(acquireAwaitMs(LAN_ACQUIRE_WAIT_FULL_BYTES)).toBe(
      LAN_ACQUIRE_WAIT_MAX_MS,
    );
    expect(acquireAwaitMs(2 * 1024 * 1024 * 1024)).toBe(
      LAN_ACQUIRE_WAIT_MAX_MS,
    );
    expect(LAN_ACQUIRE_WAIT_MAX_MS).toBeLessThanOrEqual(
      LAN_ACQUIRE_OFFER_WAIT_MS + LAN_ACQUIRE_CHANNEL_WAIT_MS,
    );
  });

  it("still serves a peer while its own acquire is in flight", async () => {
    // Field log 2026-11-21 05:45: a desktop skipped 17 watcher ticks over 23 s
    // because it was acquiring itself, so the phone's request aged out before
    // anyone could answer it. Acquiring must not close the sending role. The
    // self-request guard (next test) is what prevents answering our own ask.
    const room = await pairing();
    const h = harness({ mobile: true });
    await seedPairing(h.transport, room);
    await seedPresence(h.transport, room, h.clock);
    (h.manager as unknown as { acquireInFlight: Promise<unknown> })
      .acquireInFlight = new Promise(() => undefined);

    h.manager.start();
    await h.manager.pollOnce();
    // It got past the acquirer guard and reached the request itself.
    expect(h.manager.getState().lastStep).not.toBe("watcher-acquire-in-flight");
    h.manager.stop();
  });

  it("rebuilds the signaling transport after a cloud switch reset", async () => {
    const room = await pairing();
    const h = harness();
    await seedPairing(h.transport, room);

    h.manager.start();
    await h.manager.pollOnce();
    expect(h.transportCreates()).toBe(1);

    h.manager.resetTransport();
    await h.manager.pollOnce();
    expect(h.transportCreates()).toBe(2);
    h.manager.stop();
  });

  it("ignores a request this same manager wrote as the acquirer", async () => {
    const room = await pairing();
    const h = harness();
    await seedPairing(h.transport, room);
    await seedPresence(h.transport, room, h.clock);
    h.manager.start();
    // Mark the seeded nonce as this device's own request; a desktop receiver
    // must stay passive so both sides cannot publish an offer for one request.
    const record = h.transport.files.get(LAN_PRESENCE_REQUEST_PATH);
    const nonce = JSON.parse(record!.text).nonce as string;
    (h.manager as unknown as { ownNonces: { remember(value: string): boolean } })
      .ownNonces.remember(nonce);

    await h.manager.pollOnce();
    expect(h.manager.getState().lastStep).toBe("own-request");
    expect(h.transport.writePaths).toEqual([]);
    expect(h.manager.getState().hostSessionActive).toBe(false);
    h.manager.stop();
  });

  it("clears an expired request instead of polling it forever", async () => {
    const room = await pairing();
    const h = harness();
    await seedPairing(h.transport, room);
    await seedPresence(h.transport, room, h.clock);
    // Move the clock past the request's lifetime without changing the file.
    h.clock.value += 10 * 60_000;

    h.manager.start();
    await h.manager.pollOnce();
    expect(h.manager.getState().lastStep).toBe("request-expired");
    expect(h.transport.files.has(LAN_PRESENCE_REQUEST_PATH)).toBe(false);
    expect(h.transport.writePaths).toEqual([]);
    expect(h.manager.getState().watcherIntervalMs).toBe(LAN_WATCHER_IDLE_INTERVAL_MS);
    h.manager.stop();
  });

  it("does nothing while no request exists", async () => {
    const room = await pairing();
    const h = harness();
    await seedPairing(h.transport, room);
    h.manager.start();
    await h.manager.pollOnce();

    expect(h.transport.writePaths).toEqual([]);
    expect(h.transport.readPaths).toContain(LAN_PRESENCE_REQUEST_PATH);
    expect(h.manager.getState()).toMatchObject({
      hostSessionActive: false,
      watcherIntervalMs: LAN_WATCHER_IDLE_INTERVAL_MS,
    });
    h.manager.stop();
  });

  it("keeps the verified pairing for the session instead of re-reading the room", async () => {
    // The room read used to run (with an HMAC verify pass) on every watcher
    // tick. A session that already read the cloud copy keeps it; only a room
    // rejection or stop clears the trust marker.
    const room = await pairing();
    const h = harness();
    await seedPairing(h.transport, room);
    h.manager.start();
    const ensurePairing = (h.manager as unknown as {
      ensurePairing(
        transport: FakeSignalTransport,
        create: boolean,
      ): Promise<LanPairingRecord | null>;
    }).ensurePairing.bind(h.manager);

    expect(await ensurePairing(h.transport, false)).toEqual(room);
    const readsAfterFirst = h.transport.readPaths
      .filter((path) => path === LAN_PAIRING_PATH).length;
    expect(readsAfterFirst).toBeGreaterThan(0);
    // The cloud copy vanishes between ticks; the cached record still serves.
    h.transport.files.delete(LAN_PAIRING_PATH);
    expect(await ensurePairing(h.transport, false)).toEqual(room);
    expect(h.transport.readPaths
      .filter((path) => path === LAN_PAIRING_PATH)).toHaveLength(readsAfterFirst);
    // stop() clears the marker, so the next session reads the cloud again
    // (and finds it gone) instead of reusing a room from the previous run.
    h.manager.stop();
    h.manager.start();
    expect(await ensurePairing(h.transport, false)).toBeNull();
    h.manager.stop();
  });

  it("publishes exactly one offer for a valid request and keeps the channel", async () => {
    const room = await pairing();
    const h = harness();
    await seedPairing(h.transport, room);
    await seedPresence(h.transport, room, h.clock);
    const joiner = answerOnce(h.transport, room, h.clock);

    h.manager.start();
    await h.manager.pollOnce();
    await joiner;

    const state = h.manager.getState();
    expect(state.hostSessionActive).toBe(true);
    expect(state.watcherIntervalMs).toBe(LAN_WATCHER_IDLE_INTERVAL_MS);
    expect(h.transport.writePaths.filter((path) => path.endsWith("/offer.json")))
      .toHaveLength(1);

    // A live session already serves this room: a second tick must not read or
    // write any cloud signaling object again.
    const writesBefore = h.transport.writePaths.length;
    const readsBefore = h.transport.readPaths.length;
    await h.manager.pollOnce();
    expect(h.transport.writePaths.length).toBe(writesBefore);
    expect(h.transport.readPaths.length).toBe(readsBefore);

    h.manager.stop();
    expect(h.manager.getState().hostSessionActive).toBe(false);
  });

  it("closes a stale host session when a foreground poke finds it silent", async () => {
    const room = await pairing();
    const h = harness();
    await seedPairing(h.transport, room);
    await seedPresence(h.transport, room, h.clock);
    const joiner = answerOnce(h.transport, room, h.clock);
    const dateNow = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      h.manager.start();
      await h.manager.pollOnce();
      await joiner;
      expect(h.manager.getState().hostSessionActive).toBe(true);

      // No inbound frame ever arrives; the foreground poke must not leave the
      // stale session in place until the next (possibly throttled) heartbeat.
      dateNow.mockReturnValue(
        1_000_000 + LAN_TRANSFER_SILENCE_MS + 1_000,
      );
      h.manager.pokeWatcher();

      expect(h.manager.getState().hostSessionActive).toBe(false);
      expect(h.logs.some((entry) =>
        entry.event.step === "host-closed"
        && entry.event.result === "peer-silent")).toBe(true);
    } finally {
      dateNow.mockRestore();
      h.manager.stop();
    }
  });

  it("keeps a serving host session open when pongs lag behind the payload", async () => {
    const room = await pairing();
    const base = {
      path: "note.bin",
      hash: "ab".repeat(32),
      size: 7,
      eTag: "etag-1",
    };
    let release!: () => void;
    const gate: LanServeGateDeps = {
      isReady: () => true,
      getBaseEntry: () => base,
      shouldSyncPath: () => true,
      readRemoteETag: () => new Promise<string>((resolve) => {
        release = () => resolve("etag-1");
      }),
      readLocalFile: async () => null,
    };
    const h = harness({ serveGate: gate });
    await seedPairing(h.transport, room);
    await seedPresence(h.transport, room, h.clock);
    const joiner = answerOnce(h.transport, room, h.clock);
    const dateNow = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      h.manager.start();
      await h.manager.pollOnce();
      await joiner;
      expect(h.manager.getState().hostSessionActive).toBe(true);

      const channel = h.peerConnections[0]?.channel;
      expect(channel).not.toBeNull();
      channel?.emit("message", {
        data: JSON.stringify({
          type: "request",
          protocol: "easy-sync-lan-session-v1",
          path: base.path,
          eTag: base.eTag,
          size: base.size,
        }),
      });
      await Promise.resolve();

      // The handler is parked on the cloud metadata read: this side is
      // serving, so the missing pong must not be treated as a dead peer.
      dateNow.mockReturnValue(
        1_000_000 + LAN_TRANSFER_SILENCE_MS + 1_000,
      );
      h.manager.pokeWatcher();

      expect(h.manager.getState().hostSessionActive).toBe(true);
      expect(h.logs.some((entry) =>
        entry.event.step === "host-closed"
        && entry.event.result === "peer-silent")).toBe(false);
      release();
    } finally {
      dateNow.mockRestore();
      h.manager.stop();
    }
  });

  it("stops polling immediately and never resumes on its own", async () => {
    const room = await pairing();
    const h = harness();
    await seedPairing(h.transport, room);
    h.manager.start();
    h.manager.stop();
    const readsBefore = h.transport.readPaths.length;

    await h.manager.pollOnce();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(h.transport.readPaths.length).toBe(readsBefore);
    expect(h.clock.scheduled).toEqual([]);
    expect(h.manager.getState().started).toBe(false);
  });

  it("contains a publish failure instead of throwing into the sync chain", async () => {
    const room = await pairing();
    const h = harness();
    await seedPairing(h.transport, room);
    await seedPresence(h.transport, room, h.clock);
    h.transport.failAllWrites = true;

    h.manager.start();
    await expect(h.manager.pollOnce()).resolves.toBeUndefined();
    expect(h.manager.getState().hostSessionActive).toBe(false);
    expect(h.logs.some((entry) => entry.event.step === "host-error"
      || entry.event.step === "publish-conflict")).toBe(true);
    h.manager.stop();
  });

  it("closes the peer connection and writes a failed close marker on answer timeout", async () => {
    // P2 IO1/P3: the host published its offer and then timed out with no
    // answer. The peer connection used to stay open (stop() could not reach it
    // either), and no terminal marker or stale sweep ran because cleanupStale
    // only hung off the success path.
    const room = await pairing();
    const h = harness();
    await seedPairing(h.transport, room);
    await seedPresence(h.transport, room, h.clock);
    const nonce = JSON.parse(
      h.transport.files.get(LAN_PRESENCE_REQUEST_PATH)!.text,
    ).nonce as string;

    h.manager.start();
    await h.manager.pollOnce();

    expect(h.manager.getState()).toMatchObject({
      hostSessionActive: false,
      lastStep: "answer-timeout",
    });
    expect(h.peerConnections).toHaveLength(1);
    expect(h.peerConnections[0].closed).toBe(true);
    await vi.waitFor(() => {
      expect(h.transport.files.has(`.easy-sync/lan-signal/${nonce}/closed.json`)).toBe(true);
      expect(h.transport.listCalls).toBeGreaterThan(0);
    });
    h.manager.stop();
  });

  it("closes an in-flight handshake peer connection when stop() is called", async () => {
    // The pending connection is not owned by hostSession/acquirerSession yet,
    // so stop() used to leave it (and its ICE/DTLS work) running.
    const room = await pairing();
    const h = harness();
    await seedPairing(h.transport, room);
    await seedPresence(h.transport, room, h.clock);

    h.manager.start();
    const polling = h.manager.pollOnce();
    await vi.waitFor(() => {
      expect(h.peerConnections).toHaveLength(1);
    });
    h.manager.stop();

    expect(h.peerConnections[0].closed).toBe(true);
    await polling;
    expect(h.manager.getState().hostSessionActive).toBe(false);
  });

  it("never logs the room secret or candidate text", async () => {
    const room = await pairing();
    const h = harness();
    await seedPairing(h.transport, room);
    await seedPresence(h.transport, room, h.clock);
    const joiner = answerOnce(h.transport, room, h.clock);
    h.manager.start();
    await h.manager.pollOnce();
    await joiner;

    const serialized = JSON.stringify(h.logs);
    expect(serialized).not.toContain(ROOM_SECRET);
    expect(serialized).not.toContain("candidate:");
    expect(serialized).not.toContain("192.168.");
    h.manager.stop();
  });
});

describe("LAN auto connect sidebar reports", () => {
  it("reports pairing → connected in order and returns null after stop", async () => {
    const room = await pairing();
    const h = harness();
    await seedPairing(h.transport, room);
    await seedPresence(h.transport, room, h.clock);
    const joiner = answerOnce(h.transport, room, h.clock);

    h.manager.start();
    expect(h.phases).toEqual([]);
    await h.manager.pollOnce();
    await joiner;

    // The chip must show pairing while the handshake runs and connected once
    // the channel is open; nothing else may appear in between.
    expect(h.phases[0]).toBe("pairing");
    expect(h.phases.at(-1)).toBe("connected");
    expect(h.phases).toEqual(["pairing", "connected"]);

    h.manager.stop();
    expect(h.phases.at(-1)).toBeNull();
    expect(h.manager.getState().hostSessionActive).toBe(false);
  });

  it("returns to connected after a payload finishes transferring", async () => {
    const room = await pairing();
    const h = harness();
    await seedPairing(h.transport, room);
    await seedPresence(h.transport, room, h.clock);
    const joiner = answerOnce(h.transport, room, h.clock);
    h.manager.start();
    await h.manager.pollOnce();
    await joiner;

    // Drive the served-progress callback the manager installs: bytes moved is
    // "transferring", and the last callback settles back to "connected".
    const host = (h.manager as unknown as {
      hostSession: {
        session: {
          serveProgress?: (sent: number, total: number) => void;
        };
      };
    }).hostSession;
    host.session.serveProgress?.(1, 2);
    expect(h.phases.at(-1)).toBe("transferring");
    host.session.serveProgress?.(2, 2);
    expect(h.phases.at(-1)).toBe("connected");
    h.manager.stop();
  });

  it("clears the indicator when a failed acquire never opens a channel", async () => {
    const room = await pairing();
    const h = harness({ mobile: true });
    await seedPairing(h.transport, room);
    h.manager.start();
    // No peer publishes an offer: the bounded window elapses and the manager
    // must not leave the chip parked on "pairing" forever.
    expect(await h.manager.acquire({
      path: "note.bin",
      eTag: "etag-1",
      size: 11,
    })).toBeNull();
    expect(h.phases[0]).toBe("pairing");
    expect(h.phases.at(-1)).toBeNull();
    h.manager.stop();
  });

  it("isolates a throwing sidebar sink from the session itself", async () => {
    const room = await pairing();
    const h = harness({ mobile: true, brokenSink: true });
    await seedPairing(h.transport, room);
    const host = publishOnce(h.transport, room, h.clock);
    h.manager.start();

    const source = await h.manager.acquire({
      path: "note.bin",
      eTag: "etag-1",
      size: 11,
    });
    await host;
    // The display hook threw on every call; the handshake and the channel are
    // unaffected, so a broken sidebar can never break LAN/cloud downloads.
    expect(source).not.toBeNull();
    expect(h.manager.getState().acquirerSessionActive).toBe(true);
    expect(h.phases.length).toBeGreaterThan(0);
    h.manager.stop();
  });
});

describe("LAN auto connect acquirer", () => {
  it("acquires one source and reuses it without a second handshake", async () => {
    const room = await pairing();
    const h = harness({ mobile: true });
    await seedPairing(h.transport, room);
    const host = publishOnce(h.transport, room, h.clock);

    h.manager.start();
    const hint = { path: "note.bin", eTag: "etag-1", size: 11 };
    const first = await h.manager.acquire(hint);
    await host;
    expect(first).not.toBeNull();
    expect(h.manager.getState()).toMatchObject({
      acquirerSessionActive: true,
      lastStep: "acquirer-ready",
    });
    const offerWrites = h.transport.writePaths.filter(
      (path) => path.endsWith("/offer.json"),
    ).length;
    const second = await h.manager.acquire(hint);
    expect(second).toBe(first);
    expect(h.transport.writePaths.filter(
      (path) => path.endsWith("/offer.json"),
    )).toHaveLength(offerWrites);
    expect(h.transport.files.has(LAN_PRESENCE_REQUEST_PATH)).toBe(false);
    expect(h.injected).toHaveLength(1);
    h.manager.stop();
  });

  it("returns null on timeout and deletes only its own request", async () => {
    const room = await pairing();
    const h = harness({ mobile: true });
    await seedPairing(h.transport, room);
    h.manager.start();

    const result = await h.manager.acquire({
      path: "note.bin",
      eTag: "etag-1",
      size: 11,
    });

    expect(result).toBeNull();
    expect(h.injected).toHaveLength(0);
    expect(h.transport.files.has(LAN_PRESENCE_REQUEST_PATH)).toBe(false);
    expect(h.manager.getState().lastStep).toBe("acquire-no-offer");
    // The offer poll backs off exponentially instead of hammering every
    // 0.25–0.5 s for the whole window.
    expect(h.clock.sleeps.slice(0, 4)).toEqual([500, 1_000, 2_000, 4_000]);

    // A second file immediately after a failure must not pay the same wait.
    const readsBefore = h.transport.readPaths.length;
    expect(await h.manager.acquire({
      path: "note2.bin",
      eTag: "etag-2",
      size: 12,
    })).toBeNull();
    expect(h.transport.readPaths.length).toBe(readsBefore);
    expect(h.clock.now()).toBeGreaterThan(0);
    expect(LAN_ACQUIRE_FAILURE_COOLDOWN_MS).toBeGreaterThan(0);
    h.manager.stop();
  });

  it("escalates the failure cooldown across consecutive failed acquisitions", async () => {
    const room = await pairing();
    const h = harness({ mobile: true });
    await seedPairing(h.transport, room);
    h.manager.start();
    const hint = { path: "note.bin", eTag: "etag-1", size: 11 };

    expect(await h.manager.acquire(hint)).toBeNull();
    const readsAfterFirst = h.transport.readPaths.length;

    // First cooldown is one minute; after it elapses the next attempt runs.
    h.clock.value += LAN_ACQUIRE_FAILURE_COOLDOWN_STEPS_MS[0];
    expect(await h.manager.acquire(hint)).toBeNull();
    const readsAfterSecond = h.transport.readPaths.length;
    expect(readsAfterSecond).toBeGreaterThan(readsAfterFirst);

    // The second failure now holds for five minutes, not the old fixed 60 s.
    h.clock.value += LAN_ACQUIRE_FAILURE_COOLDOWN_STEPS_MS[0] + 1;
    expect(await h.manager.acquire(hint)).toBeNull();
    expect(h.transport.readPaths.length).toBe(readsAfterSecond);

    h.clock.value += LAN_ACQUIRE_FAILURE_COOLDOWN_STEPS_MS[1] - LAN_ACQUIRE_FAILURE_COOLDOWN_STEPS_MS[0];
    expect(await h.manager.acquire(hint)).toBeNull();
    expect(h.transport.readPaths.length).toBeGreaterThan(readsAfterSecond);
    h.manager.stop();
  });

  it("resets the failure streak after a successful acquisition", async () => {
    const room = await pairing();
    const h = harness({ mobile: true });
    await seedPairing(h.transport, room);
    h.manager.start();
    const hint = { path: "note.bin", eTag: "etag-1", size: 11 };

    expect(await h.manager.acquire(hint)).toBeNull();
    const stateWithFailure = h.manager as unknown as {
      acquireFailureCount: number;
      lastAcquireFailureAt: number | null;
    };
    expect(stateWithFailure.acquireFailureCount).toBe(1);

    h.clock.value += LAN_ACQUIRE_FAILURE_COOLDOWN_STEPS_MS[0];
    const host = publishOnce(h.transport, room, h.clock);
    expect(await h.manager.acquire(hint)).not.toBeNull();
    await host;
    expect(stateWithFailure.acquireFailureCount).toBe(0);
    expect(stateWithFailure.lastAcquireFailureAt).toBeNull();
    h.manager.stop();
  });

  it("drops an in-flight handshake on background without recording a failure", async () => {
    const room = await pairing();
    const h = harness({ mobile: true });
    await seedPairing(h.transport, room);
    h.manager.start();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let held = false;
    h.clock.sleep = async (ms: number) => {
      h.clock.sleeps.push(ms);
      h.clock.value += ms;
      if (!held) {
        held = true;
        await gate;
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const hint = { path: "note.bin", eTag: "etag-1", size: 11 };
    const pending = h.manager.acquire(hint);
    await vi.waitFor(() => { expect(held).toBe(true); });
    h.manager.noteAppHidden();
    release();

    await expect(pending).resolves.toBeNull();
    expect(h.injected).toHaveLength(0);
    expect(h.transport.files.has(LAN_PRESENCE_REQUEST_PATH)).toBe(false);
    // No stale cooldown: returning to the foreground connects immediately.
    h.manager.noteAppVisible();
    const host = publishOnce(h.transport, room, h.clock);
    expect(await h.manager.acquire(hint)).not.toBeNull();
    await host;
    h.manager.stop();
  });

  it("drops an in-flight handshake on stop and reset without poisoning the next attempt", async () => {
    for (const mode of ["stop", "reset"] as const) {
      const room = await pairing();
      const h = harness({ mobile: true });
      await seedPairing(h.transport, room);
      h.manager.start();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let held = false;
      h.clock.sleep = async (ms: number) => {
        h.clock.sleeps.push(ms);
        h.clock.value += ms;
        if (!held) {
          held = true;
          await gate;
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
      };
      const hint = { path: "note.bin", eTag: "etag-1", size: 11 };
      const pending = h.manager.acquire(hint);
      await vi.waitFor(() => { expect(held).toBe(true); });
      if (mode === "stop") {
        h.manager.stop();
      } else {
        h.manager.resetTransport();
      }
      release();

      await expect(pending).resolves.toBeNull();
      expect(h.injected).toHaveLength(0);
      expect(h.transport.files.has(LAN_PRESENCE_REQUEST_PATH)).toBe(false);
      if (mode === "stop") h.manager.start();
      const host = publishOnce(h.transport, room, h.clock);
      expect(await h.manager.acquire(hint)).not.toBeNull();
      await host;
      h.manager.stop();
    }
  });

  it("closes the receiver session on app background and round end, and ignores acquire while hidden", async () => {
    const room = await pairing();
    const h = harness({ mobile: true });
    await seedPairing(h.transport, room);
    const host = publishOnce(h.transport, room, h.clock);
    h.manager.start();
    const source = await h.manager.acquire({
      path: "note.bin",
      eTag: "etag-1",
      size: 11,
    });
    await host;
    expect(source).not.toBeNull();
    expect(h.manager.getState().acquirerSessionActive).toBe(true);

    h.manager.noteAppHidden();
    expect(h.manager.getState().acquirerSessionActive).toBe(false);
    expect(h.logs.some((entry) =>
      entry.event.step === "acquirer-closed"
      && entry.event.result === "app-background")).toBe(true);

    const readsWhileHidden = h.transport.readPaths.length;
    expect(await h.manager.acquire({
      path: "note2.bin",
      eTag: "etag-2",
      size: 11,
    })).toBeNull();
    expect(h.transport.readPaths.length).toBe(readsWhileHidden);

    h.manager.noteAppVisible();
    const hostAgain = publishOnce(h.transport, room, h.clock);
    expect(await h.manager.acquire({
      path: "note.bin",
      eTag: "etag-1",
      size: 11,
    })).not.toBeNull();
    await hostAgain;
    expect(h.manager.getState().acquirerSessionActive).toBe(true);

    h.manager.finishSyncRound();
    expect(h.manager.getState().acquirerSessionActive).toBe(false);
    expect(h.logs.some((entry) =>
      entry.event.step === "acquirer-closed"
      && entry.event.result === "round-ended")).toBe(true);
    h.manager.stop();
  });

  it("does not treat desktop app background as closing the sender session", async () => {
    const room = await pairing();
    const h = harness();
    await seedPairing(h.transport, room);
    await seedPresence(h.transport, room, h.clock);
    const joiner = answerOnce(h.transport, room, h.clock);
    h.manager.start();
    await h.manager.pollOnce();
    await joiner;
    expect(h.manager.getState().hostSessionActive).toBe(true);

    h.manager.noteAppHidden();
    h.manager.finishSyncRound();
    expect(h.manager.getState().hostSessionActive).toBe(true);
    h.manager.stop();
  });

  it("closes an idle host session after the idle timeout and defers while busy", async () => {
    const room = await pairing();
    const h = harness();
    await seedPairing(h.transport, room);
    await seedPresence(h.transport, room, h.clock);
    const joiner = answerOnce(h.transport, room, h.clock);
    h.manager.start();
    await h.manager.pollOnce();
    await joiner;
    expect(h.manager.getState().hostSessionActive).toBe(true);

    const idleIndex = h.clock.scheduled.findIndex((entry) =>
      entry.at === h.clock.now() + LAN_SESSION_IDLE_TIMEOUT_MS);
    expect(idleIndex).toBeGreaterThanOrEqual(0);
    const [idle] = h.clock.scheduled.splice(idleIndex, 1);
    const hostSession = (h.manager as unknown as {
      hostSession: { session: { isBusy(): boolean } };
    }).hostSession;
    const originalIsBusy = hostSession.session.isBusy.bind(hostSession.session);
    hostSession.session.isBusy = () => true;
    idle.handler();
    expect(h.manager.getState().hostSessionActive).toBe(true);
    const rearmedIndex = h.clock.scheduled.findIndex((entry) =>
      entry.at === h.clock.now() + LAN_SESSION_IDLE_TIMEOUT_MS);
    expect(rearmedIndex).toBeGreaterThanOrEqual(0);
    hostSession.session.isBusy = originalIsBusy;
    const [rearmed] = h.clock.scheduled.splice(rearmedIndex, 1);
    rearmed.handler();
    expect(h.manager.getState().hostSessionActive).toBe(false);
    expect(h.logs.some((entry) =>
      entry.event.step === "host-closed"
      && entry.event.result === "idle-timeout")).toBe(true);
    h.manager.stop();
  });

  it("closes an idle receiver session and stops its timers", async () => {
    const room = await pairing();
    const h = harness({ mobile: true });
    await seedPairing(h.transport, room);
    const host = publishOnce(h.transport, room, h.clock);
    h.manager.start();
    const source = await h.manager.acquire({
      path: "note.bin",
      eTag: "etag-1",
      size: 11,
    });
    await host;
    expect(source).not.toBeNull();
    const idleIndex = h.clock.scheduled.findIndex((entry) =>
      entry.at === h.clock.now() + LAN_SESSION_IDLE_TIMEOUT_MS);
    expect(idleIndex).toBeGreaterThanOrEqual(0);
    const [idle] = h.clock.scheduled.splice(idleIndex, 1);
    idle.handler();
    expect(h.manager.getState().acquirerSessionActive).toBe(false);
    expect(h.logs.some((entry) =>
      entry.event.step === "acquirer-closed"
      && entry.event.result === "idle-timeout")).toBe(true);
    h.manager.stop();
  });

  it("drops the cached source when the channel closes", async () => {
    const room = await pairing();
    const h = harness({ mobile: true });
    await seedPairing(h.transport, room);
    const host = publishOnce(h.transport, room, h.clock);
    h.manager.start();
    const source = await h.manager.acquire({
      path: "note.bin",
      eTag: "etag-1",
      size: 11,
    });
    await host;
    expect(source).not.toBeNull();
    expect(h.manager.getState().acquirerSessionActive).toBe(true);

    // The peer goes away: the manager must forget the cached channel.
    const dc = (h.manager as unknown as {
      acquirerSession: { dc: FakeDataChannel };
    }).acquirerSession.dc;
    dc.close();
    expect(h.manager.getState().acquirerSessionActive).toBe(false);
    expect(h.clears()).toBeGreaterThanOrEqual(1);
    h.manager.stop();
  });

  it("does not acquire while the manager is stopped", async () => {
    const h = harness({ mobile: true });
    expect(await h.manager.acquire({
      path: "note.bin",
      eTag: "etag-1",
      size: 11,
    })).toBeNull();
    expect(h.transport.readPaths).toEqual([]);
  });

  it("never acquires on desktop: a desktop that acquires loses the sender role", async () => {
    // 2026-11-22 review finding: desktop registers a LAN source provider, so a
    // desktop download above the threshold must not start a joiner handshake.
    // Signalling carries no device identity, so the handshake could read back
    // the active pointer this machine published as a host and answer itself.
    const room = await pairing();
    const h = harness();
    await seedPairing(h.transport, room);
    h.manager.start();

    const acquired = await h.manager.acquire({
      path: "note.bin",
      eTag: "etag-1",
      size: 11,
    });

    expect(acquired).toBeNull();
    // The acquirer half never opened: no presence request, no pointer read.
    expect(h.transport.writePaths).toEqual([]);
    expect(h.manager.getState()).toMatchObject({
      acquirerSessionActive: false,
      lastStep: "acquirer-only",
    });
    h.manager.stop();
  });

  it("keeps the desktop acquirer slot closed while the watcher is serving", async () => {
    // Same platform gate, but with the sender role live: a desktop holding an
    // open host channel must not also start a joiner handshake and overwrite
    // the shared `active.json` with its own offer.
    const room = await pairing();
    const h = harness();
    await seedPairing(h.transport, room);
    await seedPresence(h.transport, room, h.clock);
    const joiner = answerOnce(h.transport, room, h.clock);
    h.manager.start();
    await h.manager.pollOnce();
    await joiner;
    expect(h.manager.getState().hostSessionActive).toBe(true);

    const writesBefore = h.transport.writePaths.length;
    const acquired = await h.manager.acquire({
      path: "note.bin",
      eTag: "etag-1",
      size: 11,
    });

    expect(acquired).toBeNull();
    expect(h.manager.getState().acquirerSessionActive).toBe(false);
    // The open host channel is untouched: no new cloud writes from a joiner.
    expect(h.transport.writePaths.length).toBe(writesBefore);
    h.manager.stop();
  });

  it("a queued abort drops only that request and leaves the in-flight transfer's session open", async () => {
    // P2 IO2: a waiter queued behind the in-flight LAN file used to call
    // closeAcquirerSession("aborted") unconditionally, rejecting the first
    // file and pushing both to the cloud. Only the active owner may close the
    // shared session; a queued waiter's abort just rejects its own request.
    const room = await pairing();
    const h = harness({ mobile: true });
    await seedPairing(h.transport, room);
    const host = publishOnce(h.transport, room, h.clock);
    h.manager.start();
    const acquired = await h.manager.acquire({
      path: "a.bin",
      eTag: "etag-1",
      size: 8,
    });
    await host;
    expect(acquired).not.toBeNull();
    expect(h.manager.getState().acquirerSessionActive).toBe(true);

    const source = h.injected[0];
    const session = (h.manager as unknown as {
      acquirerSession: { session: { requestBytes: (...args: unknown[]) => Promise<unknown> } };
    }).acquirerSession.session;
    let releaseFirst: ((value: { bytes: ArrayBuffer; sha256: string }) => void) | null = null;
    const requestBytes = vi.fn(() => new Promise<{ bytes: ArrayBuffer; sha256: string }>(
      (resolve) => {
        releaseFirst = resolve;
      },
    ));
    session.requestBytes = requestBytes;

    const first = source.downloadFile({
      path: "a.bin",
      eTag: "etag-1",
      size: 8,
    });
    const abortQueued = new AbortController();
    const queued = source.downloadFile(
      { path: "b.bin", eTag: "etag-2", size: 8 },
      undefined,
      abortQueued.signal,
    );
    // Only the first request is on the wire; the second is waiting in the
    // manager's serial chain.
    await vi.waitFor(() => {
      expect(requestBytes).toHaveBeenCalledTimes(1);
    });

    abortQueued.abort();
    await expect(queued).rejects.toThrow("LAN request aborted");
    expect(h.manager.getState().acquirerSessionActive).toBe(true);
    expect(h.clears()).toBe(0);

    releaseFirst!({ bytes: new ArrayBuffer(8), sha256: "a".repeat(64) });
    await expect(first).resolves.toMatchObject({ sha256: "a".repeat(64) });
    // The queued-and-cancelled request never reached the wire.
    expect(requestBytes).toHaveBeenCalledTimes(1);
    expect(h.manager.getState().acquirerSessionActive).toBe(true);
    h.manager.stop();
  });

  it("closes the acquirer peer connection on an early answer-sdp return", async () => {
    // P2 IO1 acquirer half: the PC was created after the offer was seen, then
    // the empty-SDP early return returned null without closing it (and stop()
    // could not reach a connection that never became a session record). This
    // path is an early `return null`, not the catch block.
    const room = await pairing();
    const h = harness({ mobile: true });
    await seedPairing(h.transport, room);
    const host = publishOnce(h.transport, room, h.clock);
    (h.manager as unknown as {
      deps: { createPeerConnection: () => RTCPeerConnection };
    }).deps.createPeerConnection = () => {
      const peer = new FakePeerConnection();
      peer.createAnswer = async () => ({ type: "answer", sdp: "" });
      h.peerConnections.push(peer);
      return peer as unknown as RTCPeerConnection;
    };

    h.manager.start();
    const acquired = await h.manager.acquire({
      path: "note.bin",
      eTag: "etag-1",
      size: 11,
    });
    await host;

    expect(acquired).toBeNull();
    expect(h.manager.getState()).toMatchObject({
      acquirerSessionActive: false,
      lastStep: "acquire-answer-sdp",
    });
    expect(h.peerConnections).toHaveLength(1);
    expect(h.peerConnections[0].closed).toBe(true);
    h.manager.stop();
  });
});
