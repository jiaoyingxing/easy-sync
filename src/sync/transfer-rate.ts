/**
 * Passive transfer-rate facts: connection speed measured from bytes that real
 * sync transfers already moved — no probe requests, no new traffic.
 *
 * Two layers:
 * - Per-round RAW accumulations (`TransferRateFactsV1`: bytes plus
 *   content-transfer ms per direction) persist only embedded in sync-history
 *   entries — the honest ledger the diagnostic report's per-round table reads.
 *   (The separate persisted window was retired 2026-10-24: its only consumer,
 *   the reload seeding, could never pass the 10s freshness window.)
 * - The displayed reading (`TransferRateSampler`) follows standard
 *   connection-speed display practice: sample real byte movement on a fixed
 *   cadence, smooth with an exponential moving average so every transfer
 *   visibly moves the figure, and let fresh measurements dominate stale ones.
 *   A figure is only quotable once the sample carries enough payload to
 *   describe the link: small-file sync measures per-request cost (18 B over
 *   ~420 ms reads 0.04 KB/s for any link), so such samples never move the
 *   reading and it stays hidden (用户拍板 2026-10-27: 不准确就不显示). A
 *   direction that burned transfer time without moving a byte still reads as
 *   `zero` (attempted, nothing came through) — that is a fault fact, not a
 *   speed estimate.
 * - The live overlay (`TransferMetricsTracker`) owns per-transfer busy spans
 *   and whole-body windows, and reads the current run ledger through an
 *   injected live accessor — it never captures a round's metrics object.
 */

import type {
  ExecutionMetrics,
  InFlightTransfer,
} from "./executor-metrics";
import type { TransferProgressCallback } from "./provider-types";

export interface TransferRateFactsV1 {
  uploadBytes?: number;
  uploadMs?: number;
  downloadBytes?: number;
  downloadMs?: number;
  measuredAt: number;
}

type TransferSignalLevel = "zero" | "low" | "medium" | "high";

export type { TransferSignalLevel };

/** Colour band of a rate. One rule for every carrier (cloud reading and the
 *  LAN session chip), so orange/red mean the same thing wherever they show. */
export function transferRateLevel(kbps: number): TransferSignalLevel {
  return kbps < TRANSFER_RATE_LOW_KBPS
    ? "low"
    : kbps < TRANSFER_RATE_MEDIUM_KBPS
      ? "medium"
      : "high";
}

type TransferRateDirection = "upload" | "download";

/** Below this the link sits under the upload timeout-budget floor band. */
const TRANSFER_RATE_LOW_KBPS = 64;
/** Above this a home broadband link to OneDrive is comfortably fast. */
const TRANSFER_RATE_MEDIUM_KBPS = 1024;
/** Report-table floor only: a raw per-round entry with no byte has no rate.
 *  (The live reading has its own payload gate below.) */
const TRANSFER_RATE_MIN_BYTES = 1;
/** Transfer time spent without a single logical byte counts as unreachable. */
const TRANSFER_ZERO_MS = 5_000;

/** Time constant of the reading's exponential smoothing: with this much wall
 *  time between samples, a new sample roughly two-thirds replaces the figure.
 *  Short of it, samples blend; long after it, fresh measurements dominate. */
const TRANSFER_RATE_SMOOTHING_TAU_MS = 4_000;
/** 侧栏速度胶囊的采样/刷新节拍（显示专用）。 */
export const TRANSFER_RATE_LIVE_SAMPLE_MS = 250;
/** 活跃标志的暂停兜底：隐藏视图恢复后旧标志不能长期挡住最近一次新读数。 */
const TRANSFER_RATE_MOVING_GRACE_MS = 2_000;
/** Samples with less transfer time than this are noisy speed estimates and
 *  get proportionally less weight in the fold — relative to the wall window
 *  the sample sits in, capped here: a live tick of a sustained
 *  transfer covers its whole (short) window and keeps full weight, while a
 *  brief burst inside a long quiet gap does not. */
const TRANSFER_RATE_SAMPLE_CONFIDENCE_MS = 2_000;
/** A direction's smoothed rate only counts while it is within this window:
 *  past it the direction drops out of the reading entirely, and the reading
 *  itself disappears once nothing is fresh — a stale figure presented as
 *  the current speed would be wrong (用户拍板 2026-09-13: 宁愿不要显示，
 *  不能显示个错的; 同日用户指示窗口自 10 分钟收紧为 10 秒——没有真实
 *  传输就没有"当前速度"可显示). */
const TRANSFER_RATE_READING_FRESH_MS = 10_000;

/** Payload a sample needs before its bytes/time describes the link rather
 *  than one request's fixed cost. Measured 2026-10-27 on the live small-file
 *  path: one note is 18 B over ~420 ms of content transfer, i.e. 0.04 KB/s
 *  for a link of any speed; the whole 2,001-note library is 36,018 B (35.2
 *  KiB), 7.3x below this gate, so such a library never produces a figure.
 *  At the lowest link the display calls usable (64 KB/s) 256 KiB still takes
 *  4.1 s — ten times the per-request cost — so an accepted sample is
 *  payload-dominated, and a 1 MiB attachment clears it in 0.26 s at 1 MB/s.
 *  This is also the smallest accumulation window that keeps the reading on
 *  screen between samples at 25.6 KB/s (see the floor below). */
const TRANSFER_RATE_MIN_SAMPLE_BYTES = 256 * 1024;
/** One contribution joins a sample only if it can fill that sample inside the
 *  reading's freshness window: 256 KiB / 10 s = 25.6 KB/s. Slower traffic is
 *  per-request latency (a note tick reads 0.14 KB/s) and would either paint
 *  that latency as the link or leave the chip blinking on and off between
 *  samples that take longer than the window to fill. Contributions at or
 *  above the floor accumulate; the byte gate above still decides when the
 *  figure may appear. */
const TRANSFER_RATE_MIN_SAMPLE_BYTES_PER_MS =
  TRANSFER_RATE_MIN_SAMPLE_BYTES / TRANSFER_RATE_READING_FRESH_MS;

interface TransferDirectionMetricsInput {
  logicalBytes?: number;
  /** Busy wall clock of the direction (only time with a byte-moving transfer
   *  in flight; whole-body transports book their call window, since their only
   *  byte report lands after the payload already moved). This is the
   *  denominator a combined reading needs: concurrent calls overlap, so it
   *  never divides the throughput by the pool depth. */
  busyMs?: number;
}

interface TransferRateMetricsInput {
  upload?: TransferDirectionMetricsInput;
  download?: TransferDirectionMetricsInput;
}

export function deriveTransferRateFacts(input: Readonly<{
  endedAt: number;
  fileTransfers?: TransferRateMetricsInput | null;
}>): TransferRateFactsV1 | null {
  const { endedAt, fileTransfers } = input;
  if (!fileTransfers) return null;
  const facts: TransferRateFactsV1 = { measuredAt: endedAt };
  let moved = false;
  for (const direction of ["upload", "download"] as const) {
    const metrics = fileTransfers[direction];
    const bytes = metrics?.logicalBytes ?? 0;
    // Busy wall clock, not the sum of the calls' own durations: eight
    // concurrent 1 s PUTs are 1 s of busy time, not 8 s, so the round's rate
    // reads as the link, not as the link divided by the pool depth.
    const ms = metrics?.busyMs ?? 0;
    if (bytes > 0 || ms > 0) {
      facts[`${direction}Bytes`] = bytes;
      facts[`${direction}Ms`] = ms;
      moved = true;
    }
  }
  return moved ? facts : null;
}

function directionBytes(
  facts: TransferRateFactsV1,
  direction: TransferRateDirection,
): number {
  return facts[`${direction}Bytes`] ?? 0;
}

function directionMs(
  facts: TransferRateFactsV1,
  direction: TransferRateDirection,
): number {
  return facts[`${direction}Ms`] ?? 0;
}

/** KB/s for one direction of a raw facts entry, or null while the entry is
 *  too small to mean anything (the report's per-round table uses this). */
export function transferDirectionKBps(
  facts: TransferRateFactsV1,
  direction: TransferRateDirection,
): number | null {
  const bytes = directionBytes(facts, direction);
  const ms = directionMs(facts, direction);
  if (bytes >= TRANSFER_RATE_MIN_BYTES && ms > 0) {
    return Math.round(bytes / 1024 / (ms / 1000));
  }
  return null;
}

export function formatTransferRate(kbps: number): string {
  if (kbps < TRANSFER_RATE_MEDIUM_KBPS) {
    const rounded = Math.round(kbps);
    // A measured rate below 0.5 KB/s rounds to 0; clamping it up to "1 KB/s"
    // presents a number that was never measured (用户拍板 2026-09-13: 宁愿
    // 不要显示，不能显示个错的; 2026-09-17 mobile report: sub-1 readings
    // pinned at "1 KB/s"). Display the honest "<1" instead.
    return rounded < 1 ? "<1 KB/s" : `${rounded} KB/s`;
  }
  return `${(kbps / 1024).toFixed(1)} MB/s`;
}

/** ── Live reading sampler ─────────────────────────────────────────────
 *  Standard connection-speed display practice applied to a passive source:
 *  fixed-cadence samples of real byte movement folded into an exponential
 *  moving average, with fresh measurements dominating stale ones.
 *
 *  Samples come from two places:
 *  - `sampleRunTick`: fixed-cadence deltas of the run-in-flight's cumulative
 *    {bytes, ms}. Both terms count only real byte movement — `ms` is the
 *    direction's busy wall clock (the time during which at least one
 *    byte-moving transfer was in flight, see the executor's `busyMs`), not the
 *    sum of the concurrent calls' durations. Eight concurrent streams on a
 *    saturated link therefore read as the link's throughput, not as the link
 *    divided by eight; planning, queueing, verification and idle gaps fold
 *    into neither term.
 *  - `addRoundFacts`: the settled per-round aggregate (same busy clock), so
 *    every round with bytes moves the reading even when it was too small for
 *    a tick to catch.
 *
 *  Both channels pass the same sample-quality gate before they can move the
 *  figure: a contribution below 25.6 KB/s is per-request cost and is dropped
 *  outright, and admitted contributions accumulate until they carry 256 KiB of
 *  payload before one sample is folded. The gate therefore runs before the
 *  EWMA: a note's latency can neither seed the figure nor blend into a later
 *  attachment's sample. While nothing passes the gate the reading stays
 *  hidden (用户拍板 2026-10-27: 不准确就不显示).
 *
 *  Smoothing state is session-local and starts from zero each session
 *  (display needs samples inside the 10-second freshness window, so a
 *  reloaded device stays blank until real bytes move again). */

export interface TransferRateTickSnapshot {
  upload: { bytes: number; ms: number };
  download: { bytes: number; ms: number };
}

export interface TransferRateReading {
  level: TransferSignalLevel;
  /** Worse-direction rate in KB/s; null on a zero reading. */
  kbps: number | null;
}

interface TransferRateSamplerDirectionState {
  smoothedKbps: number | null;
  /** Wall time of the last quotable event — an accepted sample or a fresh zero
   *  signal. Freshness reads it;
   *  sub-gate contributions deliberately do not refresh it, so a trickle of
   *  18 B notes cannot keep an earlier link figure alive. */
  lastReadingAt: number;
  /** Wall time of the last accepted sample: the EWMA's own wall clock. */
  lastFoldAt: number;
  zeroSignal: boolean;
  baselineBytes: number;
  baselineMs: number;
  /** Admitted payload of the sample being accumulated; folded only once it
   *  reaches `TRANSFER_RATE_MIN_SAMPLE_BYTES`. */
  pendingBytes: number;
  pendingMs: number;
  /** 整包通道（`sampleWholeBodyCumulative`）上一次见过的累计字节：只有
   *  落地字节变多才折样本，空 tick 不刷新新鲜度。新一轮累计从零重来，
   *  倒退按新窗口处理。 */
  wholeBodyBytes: number;
  /** 最近一个采样间隔内移动过字节：判定活跃方向只认这个事实。 */
  moving: boolean;
  /** 最近一次采样调用的时间（尚未成样时 lastReadingAt 仍为 0）。 */
  lastSampledAt: number;
}

function createSamplerDirectionState(): TransferRateSamplerDirectionState {
  return {
    smoothedKbps: null,
    lastReadingAt: 0,
    lastFoldAt: 0,
    zeroSignal: false,
    baselineBytes: 0,
    baselineMs: 0,
    pendingBytes: 0,
    pendingMs: 0,
    wholeBodyBytes: 0,
    moving: false,
    lastSampledAt: 0,
  };
}

export class TransferRateSampler {
  private runStartedAt = 0;
  private directions: Record<
    TransferRateDirection,
    TransferRateSamplerDirectionState
  > = {
    upload: createSamplerDirectionState(),
    download: createSamplerDirectionState(),
  };

  /** A new run started: run ticks measure deltas from zero again, payload
   *  still accumulating towards a sample belongs to the finished run, and the
   *  finished run's reading must not appear during the new run's planning. */
  beginRun(): void {
    this.directions = {
      upload: createSamplerDirectionState(),
      download: createSamplerDirectionState(),
    };
  }

  /** 0 表示当前没有整轮运行；任一正 startedAt 首次出现就是新一轮，即使
   *  侧栏在上一轮结束期间没有轮询到 `isRunning=false`。 */
  noteRunState(runStartedAt: number): void {
    if (runStartedAt <= 0) {
      this.runStartedAt = 0;
      return;
    }
    if (runStartedAt === this.runStartedAt) return;
    this.runStartedAt = runStartedAt;
    this.beginRun();
  }

  sampleRunTick(snapshot: TransferRateTickSnapshot, at: number): void {
    for (const direction of ["upload", "download"] as const) {
      const state = this.directions[direction];
      const bytes = Math.max(0, snapshot[direction].bytes - state.baselineBytes);
      const ms = Math.max(0, snapshot[direction].ms - state.baselineMs);
      state.baselineBytes = snapshot[direction].bytes;
      state.baselineMs = snapshot[direction].ms;
      state.lastSampledAt = at;
      state.moving = bytes > 0;
      this.foldSample(direction, bytes, ms, at);
    }
  }

  addRoundFacts(facts: TransferRateFactsV1): void {
    const at = facts.measuredAt;
    for (const direction of ["upload", "download"] as const) {
      const state = this.directions[direction];
      state.lastSampledAt = at;
      state.moving = false;
      this.foldSample(
        direction,
        facts[`${direction}Bytes`] ?? 0,
        facts[`${direction}Ms`] ?? 0,
        at,
      );
    }
  }

  /**
   * 整包传输（`SyncProviderV2.profile.byteSignal = "whole-body"`，如 WebDAV）
   * 的活体样本：累计字节只在新包落地时增加，忙碌时长由
   * {@link WholeBodyRateWindow} 给成「达到样本门槛的传输在飞墙钟并集」。
   * 读数直接取 累计字节/累计忙碌 —— 它本身就是本轮 payload 传输至今的
   * 平均吞吐，单包长传、并发与错峰都成立；若沿用逐 tick 差分，整包字节
   * 只会落在最后一秒，读数会虚高为「整包 / 1 秒」（真机采样器刻意避免的
   * 2694.5 MB/s 假峰值同类）。没有新字节的 tick 不刷新新鲜度，读数按
   * 统一规则在 10 秒后消失。
   */
  sampleWholeBodyCumulative(
    snapshot: Readonly<
      Record<TransferRateDirection, { bytes: number; ms: number }>
    >,
    at: number,
  ): void {
    for (const direction of ["upload", "download"] as const) {
      const state = this.directions[direction];
      const bytes = Math.max(0, snapshot[direction].bytes);
      const ms = Math.max(0, snapshot[direction].ms);
      state.lastSampledAt = at;
      state.moving = false;
      if (bytes < state.wholeBodyBytes) {
        // 累计倒退＝新一轮窗口（侧动作换账本、或漏掉一次起跑边沿）：
        // 接受新基准，本 tick 不折样本。
        state.wholeBodyBytes = bytes;
        continue;
      }
      if (bytes === state.wholeBodyBytes) continue;
      state.wholeBodyBytes = bytes;
      if (ms <= 0 || bytes < TRANSFER_RATE_MIN_SAMPLE_BYTES) continue;
      // 同一道「低于 25.6 KB/s 是逐请求成本」的门：慢到填不满新鲜窗的
      // 链路保持隐藏，不以延迟冒充速度。
      if (bytes / ms < TRANSFER_RATE_MIN_SAMPLE_BYTES_PER_MS) continue;
      state.moving = true;
      // 累计口径已经带平滑（含此前全部忙碌时段），再叠 EWMA 只会滞后。
      state.smoothedKbps = bytes / 1024 / (ms / 1000);
      state.lastFoldAt = at;
      state.lastReadingAt = at;
      state.zeroSignal = false;
    }
  }

  private foldSample(
    direction: TransferRateDirection,
    bytes: number,
    ms: number,
    at: number,
  ): void {
    const state = this.directions[direction];
    if (ms <= 0) return;
    if (bytes > 0) state.zeroSignal = false;
    if (bytes === 0) {
      // Transfer time burned without a single logical byte reads as
      // unreachable once it is long enough to mean something.
      if (ms >= TRANSFER_ZERO_MS) {
        state.zeroSignal = true;
        state.lastReadingAt = at;
        state.smoothedKbps = null;
        state.moving = true;
      }
      return;
    }
    // A contribution this slow is per-request latency, not link throughput:
    // drop it outright so its time can never enter a later payload-sized
    // sample (one 18 B note over 420 ms reads 0.04 KB/s; eight concurrent
    // notes per second still read only 0.14 KB/s).
    if (bytes / ms < TRANSFER_RATE_MIN_SAMPLE_BYTES_PER_MS) return;
    state.pendingBytes += bytes;
    state.pendingMs += ms;
    if (state.pendingBytes < TRANSFER_RATE_MIN_SAMPLE_BYTES) return;
    const sampleBytes = state.pendingBytes;
    const sampleMs = state.pendingMs;
    state.pendingBytes = 0;
    state.pendingMs = 0;
    // The EWMA's wall clock is the span since the last folded sample: a long
    // accumulation (slow link) or a long gap makes the fresh sample dominate.
    const wallDelta = state.lastFoldAt > 0
      ? Math.max(0, at - state.lastFoldAt)
      : 0;
    state.lastFoldAt = at;
    state.lastReadingAt = at;
    const instantKbps = sampleBytes / 1024 / (sampleMs / 1000);
    // The first sample seeds the figure outright; afterwards each sample's
    // weight rises with the wall time since the last fold (fresh readings
    // dominate stale ones) and with how much of that wall window the sample
    // actually transferred, capped at the confidence span (short bursts are
    // noisy speed estimates; a sustained transfer's live ticks cover
    // their whole window and keep the designed τ cadence).
    const confidence = Math.min(
      1,
      sampleMs / Math.min(Math.max(wallDelta, 1), TRANSFER_RATE_SAMPLE_CONFIDENCE_MS),
    );
    const alpha = state.smoothedKbps === null
      ? 1
      : (1 - Math.exp(-wallDelta / TRANSFER_RATE_SMOOTHING_TAU_MS)) * confidence;
    state.smoothedKbps = state.smoothedKbps === null
      ? instantKbps
      : state.smoothedKbps + alpha * (instantKbps - state.smoothedKbps);
    state.moving = true;
  }

  /** KB/s for one direction of the live reading, or null while that
   *  direction has no fresh, payload-sized sample (the report's
   *  current-reading row uses the same gate: no trustworthy data reads as
   *  "—", never as a stale or latency-bound figure). */
  getDirectionKBps(
    direction: TransferRateDirection,
    now: number = Date.now(),
  ): number | null {
    const state = this.directions[direction];
    if (!this.isFresh(state, now)) return null;
    return state.smoothedKbps === null
      ? null
      : Math.round(state.smoothedKbps);
  }

  /** 最近一个采样间隔内移动过字节的方向拥有读数；两向同时移动才取较差
   *  方向（真并发的瓶颈）。没有任何方向移动时，按新鲜窗回退到最近一次
   *  实测方向，保持传输刚结束的读数不骤然跳走。读到旧方向的速率只因为
   *  它自己还没产生新样本，或它刚结束且没有新方向在动——不再因为「上次
   *  成样还不到 5 秒」就把已经停下的方向混进当前阶段。 */
  getReading(now: number = Date.now()): TransferRateReading | null {
    const states = [this.directions.upload, this.directions.download];
    const fresh = states.filter((state) => this.isFresh(state, now));
    const active = states.filter(
      (state) =>
        state.moving
        && now - state.lastSampledAt <= TRANSFER_RATE_MOVING_GRACE_MS,
    );
    if (active.length > 0) {
      const activeRates = active
        .filter((state) => this.isFresh(state, now))
        .map((state) => state.smoothedKbps)
        .filter((value): value is number => value !== null);
      if (activeRates.length > 0) return this.readRate(Math.min(...activeRates));
      return active.some((state) => state.zeroSignal && this.isFresh(state, now))
        ? { level: "zero", kbps: null }
        : null;
    }
    if (fresh.length === 0) return null;
    const pool = [fresh.reduce((a, b) => (b.lastReadingAt > a.lastReadingAt ? b : a))];
    const rates = pool
      .map((state) => state.smoothedKbps)
      .filter((value): value is number => value !== null);
    if (rates.length > 0) {
      return this.readRate(Math.min(...rates));
    }
    return pool.some((state) => state.zeroSignal)
      ? { level: "zero", kbps: null }
      : null;
  }

  private readRate(kbps: number): TransferRateReading {
    return { level: transferRateLevel(kbps), kbps: Math.round(kbps) };
  }

  private isFresh(
    state: TransferRateSamplerDirectionState,
    now: number,
  ): boolean {
    return state.lastReadingAt > 0
      && now - state.lastReadingAt <= TRANSFER_RATE_READING_FRESH_MS;
  }
}

interface WholeBodyRateDirectionState {
  /** 计入样本的传输已落地字节。 */
  bytes: number;
  /** 这些传输「至少一个在飞」的已结算墙钟并集。 */
  busyMs: number;
  inFlight: number;
  /** 并集当前这一段从何时开始（0＝没有在飞）。 */
  openSince: number;
}

/**
 * 整包传输的忙碌窗口：只统计声明大小达到样本门槛的传输，忙碌时长取这些
 * 传输在飞墙钟的**并集**（并发重叠只算一次），字节等传输落地时入账。
 *
 * 为什么需要它：整包协议的字节回调只有派发前 `(0, size)` 与落地后
 * `(size, size)`，中途没有块进度。执行器按 tick 差分累计字节时，整个包
 * 只会落在结算后的那一秒，读数＝整包/1 秒（真机 2026-10-28 的
 * 2694.5 MB/s 假峰值同源）；反过来按各传输自己的时长求和又会在并发时
 * 把分母乘上池深（2026-10-27 已否定的「链路/并发」）。把「有这些传输
 * 在飞」的墙钟取并集，正好等于链路为它们忙碌的时间：单包、并发、错峰
 * 都读出真实平均吞吐，且不会把整包算进最后一秒。
 */
export class WholeBodyRateWindow {
  private readonly directions: Record<
    TransferRateDirection,
    WholeBodyRateDirectionState
  > = {
    upload: { bytes: 0, busyMs: 0, inFlight: 0, openSince: 0 },
    download: { bytes: 0, busyMs: 0, inFlight: 0, openSince: 0 },
  };

  /** 传输派发（首个进度回调，含 `(0, size)`）。返回该传输是否计入样本。 */
  beginTransfer(
    direction: TransferRateDirection,
    declaredBytes: number,
    at: number,
  ): boolean {
    if (!(declaredBytes >= TRANSFER_RATE_MIN_SAMPLE_BYTES)) return false;
    const state = this.directions[direction];
    if (state.inFlight === 0) state.openSince = at;
    state.inFlight += 1;
    return true;
  }

  /** 传输结算：`counted` 来自 {@link beginTransfer}，`movedBytes` 取传输
   *  实际落地字节（最终进度回调）。 */
  endTransfer(
    direction: TransferRateDirection,
    counted: boolean,
    movedBytes: number,
    at: number,
  ): void {
    if (!counted) return;
    const state = this.directions[direction];
    state.bytes += Math.max(0, movedBytes);
    state.inFlight = Math.max(0, state.inFlight - 1);
    if (state.inFlight === 0 && state.openSince > 0) {
      state.busyMs += Math.max(0, at - state.openSince);
      state.openSince = 0;
    }
  }

  /** 累计事实；仍在飞的传输把当前这段并集计入忙碌（字节尚未落地）。 */
  snapshot(
    now: number,
  ): Record<TransferRateDirection, { bytes: number; ms: number }> {
    const read = (state: WholeBodyRateDirectionState) => ({
      bytes: state.bytes,
      ms: state.busyMs
        + (state.openSince > 0 ? Math.max(0, now - state.openSince) : 0),
    });
    return {
      upload: read(this.directions.upload),
      download: read(this.directions.download),
    };
  }
}

/**
 * 活体传输度量：在飞传输的字节覆盖、逐方向忙碌墙钟与整包窗口。
 *
 * 只读轮次账本（构造注入的活访问函数），不写执行器状态；每个传输各自
 * 捕获开始时的账本对象，跨轮存活的传输不会记到下一轮。
 */
export class TransferMetricsTracker {
  /** Transfers currently moving bytes, one handle per transport call.
   *  Handles enter at the first nonzero byte event and always leave via the
   *  trackTransfer finally, so a settled transfer never lingers here. */
  private inFlightTransfers = new Set<InFlightTransfer>();

  /** 整包提供方（`profile.byteSignal = "whole-body"`）的活体读数窗口，
   *  按运行账本对象归属：跨轮存活的传输只记到它开始时那一轮。只有达标
   *  传输（声明大小 ≥ 256 KiB）入账，忙碌取这些传输在飞墙钟并集。 */
  private wholeBodyRateWindows = new WeakMap<ExecutionMetrics, WholeBodyRateWindow>();

  /** Byte-moving depth per direction plus the open busy-span start (0 = idle).
   *  The attribution to a run is the metrics object captured when the transfer
   *  started, so a transfer outliving its run cannot bill the next one. */
  private transferInFlightByDirection: Record<"upload" | "download", number> = {
    upload: 0,
    download: 0,
  };
  private transferBusySince: Record<"upload" | "download", number> = {
    upload: 0,
    download: 0,
  };

  constructor(
    /** 当前轮次账本的活读取口；不存在时度量为空。 */
    private readonly currentMetrics: () => ExecutionMetrics | null,
    /** 提供方静态能力面的活读取口（整包 / 逐 tick）。 */
    private readonly provider: () => {
      readonly profile?: { readonly byteSignal?: string };
    },
  ) {}

  /** Cumulative per-direction byte/time totals of the run in flight,
   *  composed with the byte-level overlay of transfers still in flight so
   *  the sampler's Δbytes/Δms is true throughput while a single file is
   *  still transferring. `ms` is the direction's **busy wall clock**
   *  (`busyMs`): it advances only while at least one transfer of that
   *  direction is moving bytes — never the sum of the concurrent calls'
   *  durations, which would divide the reading by the pool depth. Idle gaps,
   *  planning, queueing and verification time fold into neither term. */
  getActiveTransferMetrics(now: number = Date.now()): TransferRateTickSnapshot | null {
    const metrics = this.currentMetrics();
    if (!metrics) return null;
    let uploadInFlightBytes = 0;
    let downloadInFlightBytes = 0;
    for (const transfer of this.inFlightTransfers) {
      if (transfer.startedAt === 0) continue;
      if (transfer.direction === "upload") {
        uploadInFlightBytes += transfer.bytesSoFar;
      } else {
        downloadInFlightBytes += transfer.bytesSoFar;
      }
    }
    return {
      upload: {
        bytes: metrics.fileTransfers.upload.logicalBytes + uploadInFlightBytes,
        ms: this.busyWallClockMs("upload", metrics, now),
      },
      download: {
        bytes: metrics.fileTransfers.download.logicalBytes + downloadInFlightBytes,
        ms: this.busyWallClockMs("download", metrics, now),
      },
    };
  }

  /** One direction's busy wall clock: settled busy spans plus the span still
   *  open, if a transfer is moving bytes right now. */
  private busyWallClockMs(
    direction: "upload" | "download",
    metrics: ExecutionMetrics,
    now: number,
  ): number {
    const settledMs = metrics.fileTransfers[direction].busyMs;
    const openSince = this.transferBusySince[direction];
    return openSince > 0
      ? settledMs + Math.max(0, now - openSince)
      : settledMs;
  }

  /** A transfer signalled transfer start — any progress callback of the call,
   *  including a pre-dispatch (0, size): the first one opens the busy span,
   *  later ones only raise the in-flight depth. Whole-body transports report
   *  their bytes only after the call settles, so waiting for downloaded>0
   *  here would open the span after the payload already moved. */
  private beginTransferBusy(
    direction: "upload" | "download",
    metrics: ExecutionMetrics | null,
  ): void {
    if (!metrics) return;
    if (this.transferInFlightByDirection[direction]++ === 0) {
      this.transferBusySince[direction] = Date.now();
    }
  }

  /** A byte-moving transfer settled: the last one closes the busy span and
   *  books its wall time into that direction's ledger. Concurrent spans
   *  overlap, so the ledger holds wall clock — not the sum of the calls. */
  private endTransferBusy(
    direction: "upload" | "download",
    metrics: ExecutionMetrics | null,
  ): void {
    if (!metrics) return;
    const depth = this.transferInFlightByDirection[direction];
    if (depth <= 0) return;
    if (depth > 1) {
      this.transferInFlightByDirection[direction] = depth - 1;
      return;
    }
    this.transferInFlightByDirection[direction] = 0;
    const openSince = this.transferBusySince[direction];
    this.transferBusySince[direction] = 0;
    if (openSince > 0) {
      metrics.fileTransfers[direction].busyMs += Math.max(0, Date.now() - openSince);
    }
  }

  /** Byte-level overlay for the connection-speed sampler: wrap a transport
   *  progress callback so bytes moved by the transfer in flight are visible
   *  to getActiveTransferMetrics before the file-level ledger accrues. The
   *  handle leaves the set when the transport call settles, and the ledger
   *  takes the bytes over at completion — the composed total never counts
   *  them twice. */
  async trackTransfer<T>(
    direction: "upload" | "download",
    onProgress: ((downloaded: number, total: number) => void) | undefined,
    transfer: (report: TransferProgressCallback) => Promise<T>,
  ): Promise<T> {
    const runMetrics = this.currentMetrics();
    const wholeBodyWindow = this.providerReportsWholeBodyTransfers()
      ? this.wholeBodyRateWindowFor(runMetrics)
      : null;
    let wholeBodyCounted = false;
    let wholeBodySegmentOpen = false;
    let wholeBodySucceeded = false;
    let declaredTotal = 0;
    // A resumed download can report a pre-existing `.part` prefix as its very
    // first progress value. Those bytes were moved in an earlier call and must
    // not be credited again to this call's whole-body speed sample.
    let initialReportedBytes = 0;
    let sawProgress = false;
    let payloadActive = false;
    let busyOpened = false;
    let explicitActivity = false;
    const handle: InFlightTransfer = {
      direction,
      bytesSoFar: 0,
      startedAt: 0,
    };
    this.inFlightTransfers.add(handle);
    const report = ((
      downloaded: number,
      total: number,
    ) => {
      // Compatibility path (no setPayloadActive use): the busy span opens on
      // the call's FIRST progress callback, including a pre-dispatch (0, size)
      // signal — whole-body transports (simple PUT ≤4 MiB, the requestUrl
      // whole-buffer fallback) move every byte before their only downloaded>0
      // report; opening on bytes alone books ~0 ms of busy time for the whole
      // payload and the sampler folds MB-per-ms samples (真机 2026-10-28:
      // 2694.5 MB/s on opening). A call that never fires a callback still owns
      // no busy time. Providers that know their real payload requests pause
      // this provisional span right after their pre-dispatch progress and
      // reopen it only around the request itself.
      declaredTotal = total;
      if (!sawProgress) {
        sawProgress = true;
        initialReportedBytes = downloaded;
      }
      if (!explicitActivity && handle.startedAt === 0) {
        handle.startedAt = Date.now();
        payloadActive = true;
        busyOpened = true;
        this.beginTransferBusy(direction, runMetrics);
        if (wholeBodyWindow !== null) {
          wholeBodyCounted = wholeBodyWindow.beginTransfer(
            direction,
            total,
            handle.startedAt,
          );
          wholeBodySegmentOpen = wholeBodyCounted;
        }
      }
      if (downloaded !== handle.bytesSoFar) handle.bytesSoFar = downloaded;
      onProgress?.(downloaded, total);
    }) as TransferProgressCallback;
    // Providers call this immediately before/after each real payload request.
    // false closes this transfer's contribution to the direction's busy union;
    // retry sleeps, directory checks and session setup happen while paused.
    report.setPayloadActive = (active: boolean) => {
      explicitActivity = true;
      if (active === payloadActive) return;
      const now = Date.now();
      payloadActive = active;
      if (active) {
        if (handle.startedAt === 0) handle.startedAt = now;
        busyOpened = true;
        this.beginTransferBusy(direction, runMetrics);
        if (wholeBodyWindow !== null && wholeBodyCounted && !wholeBodySegmentOpen) {
          wholeBodyWindow.beginTransfer(direction, declaredTotal, now);
          wholeBodySegmentOpen = true;
        }
      } else {
        if (busyOpened) {
          this.endTransferBusy(direction, runMetrics);
          busyOpened = false;
        }
        if (wholeBodyWindow !== null && wholeBodySegmentOpen) {
          // Close this payload segment without landing bytes: a retry may
          // reopen it, and the successful call credits its bytes once below.
          wholeBodyWindow.endTransfer(direction, true, 0, now);
          wholeBodySegmentOpen = false;
        }
      }
    };
    try {
      const result = await transfer(report);
      wholeBodySucceeded = true;
      return result;
    } catch (error) {
      // A3 (2026-10-26): stamp the bytes this call already moved onto the
      // failure, so the diagnostic report can say "died after 1.2MB of 3.4MB"
      // instead of only naming the error. One place covers every wrapped
      // transfer (upload, download, streamed download to a temp file).
      // Evidence only — the same error instance is rethrown unchanged, so
      // every classification and retry decision downstream is untouched.
      attachTransferredBytes(error, handle.bytesSoFar);
      throw error;
    } finally {
      this.inFlightTransfers.delete(handle);
      const settledAt = Date.now();
      // A call owns busy time while its payload span is open (legacy
      // callbacks open it on their first progress; providers with explicit
      // request windows may have paused it between attempts). A signalled
      // call that still settles byte-less books only those open spans — the
      // sampler's zero fact, not a rate.
      if (payloadActive) {
        payloadActive = false;
        if (busyOpened) {
          this.endTransferBusy(direction, runMetrics);
          busyOpened = false;
        }
        if (wholeBodyWindow !== null && wholeBodySegmentOpen) {
          wholeBodyWindow.endTransfer(direction, true, 0, settledAt);
          wholeBodySegmentOpen = false;
        }
      } else if (busyOpened) {
        this.endTransferBusy(direction, runMetrics);
        busyOpened = false;
      }
      // 整包窗口必须收口（在飞快照不能永久挂着），但只有成功包把字节
      // 计入样本：失败包记 0 字节，免得把半包算成吞吐。首个进度值若是
      // 上一轮已落盘的续传前缀，要从本次入账里扣掉。
      if (
        wholeBodyWindow !== null
        && wholeBodyCounted
        && wholeBodySucceeded
        && handle.bytesSoFar > initialReportedBytes
      ) {
        wholeBodyWindow.beginTransfer(direction, declaredTotal, settledAt);
        wholeBodyWindow.endTransfer(
          direction,
          true,
          handle.bytesSoFar - initialReportedBytes,
          settledAt,
        );
      }
    }
  }

  /**
   * 提供方的字节进度形状是否为整包（`profile.byteSignal = "whole-body"`，
   * WebDAV）：字节只在落地时上报，活体测速必须改读累计口径。OneDrive 与
   * 旧 mock 没有 profile，返回 false，逐 tick 差分行为不变。
   */
  providerReportsWholeBodyTransfers(): boolean {
    return this.provider().profile?.byteSignal === "whole-body";
  }

  /** 本轮整包传输的累计读数事实（字节在落地时入账，忙碌取在飞并集）。 */
  getWholeBodyTransferFacts(
    now: number = Date.now(),
  ): Record<"upload" | "download", { bytes: number; ms: number }> {
    const metrics = this.currentMetrics();
    const window = metrics
      ? this.wholeBodyRateWindows.get(metrics)
      : undefined;
    return window?.snapshot(now)
      ?? {
        upload: { bytes: 0, ms: 0 },
        download: { bytes: 0, ms: 0 },
      };
  }

  /** 当前运行账本的整包窗口；没有活跃轮次时返回 null。 */
  private wholeBodyRateWindowFor(
    metrics: ExecutionMetrics | null,
  ): WholeBodyRateWindow | null {
    if (metrics === null) return null;
    let window = this.wholeBodyRateWindows.get(metrics);
    if (window === undefined) {
      window = new WholeBodyRateWindow();
      this.wholeBodyRateWindows.set(metrics, window);
    }
    return window;
  }
}

/**
 * Run one real payload request with the progress callback's busy window open.
 * A thrown, aborted or timed-out request still closes the window.
 */
export async function withPayloadActivity<T>(
  setActive: ((active: boolean) => void) | undefined,
  run: () => Promise<T>,
): Promise<T> {
  setActive?.(true);
  try {
    return await run();
  } finally {
    setActive?.(false);
  }
}

/**
 * A3 (2026-10-26): attach the bytes a transfer already moved to its failure.
 *
 * Same contract as the OneDrive client's own `withTransferredBytes`: a zero
 * count adds nothing (there is no evidence to record), an already-stamped
 * larger count wins (the deepest layer knows best), and a non-extensible error
 * keeps its identity. Evidence only — the error instance is never replaced and
 * no caller reads the property back to decide anything.
 */
function attachTransferredBytes(error: unknown, transferredBytes: number): void {
  if (!(transferredBytes > 0)) return;
  if ((typeof error !== "object" || error === null) && typeof error !== "function") {
    return;
  }
  try {
    const target = error as { transferredBytes?: number };
    target.transferredBytes = Math.max(
      typeof target.transferredBytes === "number" ? target.transferredBytes : 0,
      transferredBytes,
    );
  } catch { /* Preserve the original error even when it is not extensible. */ }
}
