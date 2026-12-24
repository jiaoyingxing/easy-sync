import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import EasySyncPlugin from "../src/main";
import {
  createFileTransferMetrics,
  type ExecutionMetrics,
} from "../src/sync/executor-metrics";
import {
  deriveTransferRateFacts,
  formatTransferRate,
  transferDirectionKBps,
  TransferRateSampler,
  TransferMetricsTracker,
  WholeBodyRateWindow,
  type TransferRateFactsV1,
  type TransferRateTickSnapshot,
} from "../src/sync/transfer-rate";

const MIB = 1024 * 1024;
const KIB = 1024;

describe("passive transfer-rate facts", () => {
  it("returns null when no transfer metrics exist", () => {
    expect(deriveTransferRateFacts({ endedAt: 1 })).toBeNull();
    expect(deriveTransferRateFacts({ endedAt: 1, fileTransfers: null })).toBeNull();
  });

  it("stores raw per-direction accumulations on the busy wall clock", () => {
    expect(deriveTransferRateFacts({
      endedAt: 100,
      fileTransfers: {
        // Eight concurrent 1 s PUTs are 1 s of busy time, not 8 s: the
        // denominator is what keeps the round's rate from being divided by
        // the pool depth.
        upload: { logicalBytes: 2 * MIB, busyMs: 4000 },
        download: { logicalBytes: MIB, busyMs: 8000 },
      },
    })).toEqual({
      uploadBytes: 2 * MIB,
      uploadMs: 4000,
      downloadBytes: MIB,
      downloadMs: 8000,
      measuredAt: 100,
    });
  });

  it("returns null for rounds that moved nothing at all", () => {
    expect(deriveTransferRateFacts({
      endedAt: 1,
      fileTransfers: {
        upload: { logicalBytes: 0, busyMs: 0 },
      },
    })).toBeNull();
  });

  it("derives per-round direction rates for the report table", () => {
    expect(transferDirectionKBps(
      { uploadBytes: 2 * MIB, uploadMs: 4000, measuredAt: 1 },
      "upload",
    )).toBe(512);
    expect(transferDirectionKBps(
      { uploadBytes: 2048, uploadMs: 300, measuredAt: 1 },
      "upload",
    )).toBe(7);
    expect(transferDirectionKBps(
      { uploadMs: 6000, measuredAt: 1 },
      "upload",
    )).toBeNull();
  });

  it("formats compact human units", () => {
    expect(formatTransferRate(64)).toBe("64 KB/s");
    expect(formatTransferRate(512)).toBe("512 KB/s");
    expect(formatTransferRate(1024)).toBe("1.0 MB/s");
    expect(formatTransferRate(2560)).toBe("2.5 MB/s");
  });

  it("reads sub-1 KB/s honestly instead of clamping to 1 KB/s", () => {
    // 用户拍板 2026-09-13: 宁愿不要显示，不能显示个错的 — a measured 0.4 KB/s
    // must not present itself as "1 KB/s"; 0.5–1.49 stays honest rounding.
    expect(formatTransferRate(0)).toBe("<1 KB/s");
    expect(formatTransferRate(0.4)).toBe("<1 KB/s");
    expect(formatTransferRate(0.5)).toBe("1 KB/s");
    expect(formatTransferRate(1.4)).toBe("1 KB/s");
    expect(formatTransferRate(1.5)).toBe("2 KB/s");
  });
});

const snapshot = (
  uploadBytes: number,
  uploadMs: number,
  downloadBytes = 0,
  downloadMs = 0,
): TransferRateTickSnapshot => ({
  upload: { bytes: uploadBytes, ms: uploadMs },
  download: { bytes: downloadBytes, ms: downloadMs },
});

describe("transfer rate sampler (live reading)", () => {
  it("seeds the reading outright from the first sample", () => {
    const sampler = new TransferRateSampler();
    sampler.addRoundFacts({ uploadBytes: 2 * MIB, uploadMs: 4000, measuredAt: 1000 });
    // 2 MiB over 4 s = 512 KB/s.
    expect(sampler.getReading(1000)).toEqual({ level: "medium", kbps: 512 });
  });

  it("folds run ticks as an EWMA toward the newest throughput", () => {
    const sampler = new TransferRateSampler();
    sampler.beginRun();
    sampler.sampleRunTick(snapshot(MIB, 1000), 1000);
    // 1 MiB / 1 s = 1024 KB/s seeds the figure.
    expect(sampler.getReading(1000)).toEqual({ level: "high", kbps: 1024 });
    // Δbytes = 0.25 MiB over Δms = 4 s → 64 KB/s; wall Δt = τ → α ≈ 0.632.
    sampler.sampleRunTick(snapshot(1.25 * MIB, 5000), 5000);
    expect(sampler.getReading(5000)).toEqual({ level: "medium", kbps: 417 });
  });

  it("weights short bursts less than confident samples", () => {
    const noisy = new TransferRateSampler();
    noisy.addRoundFacts({ uploadBytes: 2 * MIB, uploadMs: 4000, measuredAt: 1000 });
    noisy.addRoundFacts({ uploadBytes: MIB, uploadMs: 1000, measuredAt: 11_000 });
    // 1 s burst inside a 10 s wall gap: confidence = 1 s / 2 s cap → half
    // the pull of a sample that transferred the whole capped window.
    expect(noisy.getReading(11_000)!.kbps).toBe(747);

    const confident = new TransferRateSampler();
    confident.addRoundFacts({ uploadBytes: 2 * MIB, uploadMs: 4000, measuredAt: 1000 });
    confident.addRoundFacts({ uploadBytes: 4 * MIB, uploadMs: 4000, measuredAt: 11_000 });
    // Same wall gap, full 4 s sample: confidence saturated → strong pull.
    expect(confident.getReading(11_000)!.kbps).toBe(982);
  });

  it("tracks a sustained transfer at the designed per-second cadence", () => {
    const sampler = new TransferRateSampler();
    sampler.beginRun();
    sampler.sampleRunTick(snapshot(MIB, 1000), 1000);
    // Four further seconds at 64 KB/s, sampled once a second: each tick
    // covers its whole wall window, so confidence must not halve it and the
    // figure lands near the true rate after τ has passed (the halved
    // cadence this replaces left it at ~665 — twice the designed lag).
    for (let i = 2; i <= 5; i++) {
      sampler.sampleRunTick(
        snapshot(MIB + (i - 1) * 64 * 1024, 1000 + (i - 1) * 1000),
        i * 1000,
      );
    }
    expect(sampler.getReading(5000)!.kbps).toBe(417);
  });

  it("does not move the figure on a round too small to judge the link", () => {
    const sampler = new TransferRateSampler();
    sampler.addRoundFacts({ uploadBytes: 4 * MIB, uploadMs: 4000, measuredAt: 1000 });
    expect(sampler.getReading(1000)!.kbps).toBe(1024);
    // 2 KB over 300 ms reads ~7 KB/s and carries 2 KB of payload: that is one
    // note's request cost, not the link. It must not move the bottom figure
    // (用户拍板 2026-10-27: 不准确就不显示；旧实现让每个小轮都拉动读数).
    sampler.addRoundFacts({ uploadBytes: 2048, uploadMs: 300, measuredAt: 2000 });
    expect(sampler.getReading(2000)).toEqual({ level: "high", kbps: 1024 });
  });

  it("reads zero when a direction burns time without bytes, and recovers", () => {
    const sampler = new TransferRateSampler();
    sampler.addRoundFacts({ uploadMs: 6000, measuredAt: 1000 });
    expect(sampler.getReading(1000)).toEqual({ level: "zero", kbps: null });
    sampler.addRoundFacts({ uploadBytes: MIB, uploadMs: 1000, measuredAt: 2000 });
    expect(sampler.getReading(2000)!.level).toBe("high");
  });

  it("replaces a previous rate with the fresh zero signal when bytes stop", () => {
    const sampler = new TransferRateSampler();
    sampler.beginRun();
    sampler.sampleRunTick(snapshot(0, 0, MIB, 1000), 1000);
    expect(sampler.getReading(1000)?.kbps).toBe(1024);
    // Same direction, same run: it keeps trying for five seconds but not a
    // byte arrives. The old high rate is no longer a current-speed fact.
    sampler.sampleRunTick(snapshot(0, 0, MIB, 6000), 6000);
    expect(sampler.getReading(6000)).toEqual({ level: "zero", kbps: null });
  });

  it("resets tick baselines when a new run begins", () => {
    const sampler = new TransferRateSampler();
    sampler.beginRun();
    sampler.sampleRunTick(snapshot(MIB, 1000), 1000);
    sampler.beginRun();
    // 新一轮开始就不该继续把上一轮的速度当成当前速度显示。
    expect(sampler.getReading(1500)).toBeNull();
    // Cumulative counters restart from zero on the new run: the tick must
    // read Δ = 512 KiB / 1 s, not a clamped negative delta against the old
    // run's totals, and the first sample of the new run seeds it outright
    // instead of inheriting the old run's EWMA weight.
    sampler.sampleRunTick(snapshot(512 * 1024, 1000), 2000);
    expect(sampler.getReading(2000)!.kbps).toBe(512);
  });

  it("levels the reading by the worse direction while both sample together", () => {
    const round = (upload: number | undefined, download: number | undefined) => ({
      uploadBytes: upload === undefined ? undefined : upload * 16 * 1024,
      uploadMs: upload === undefined ? undefined : 16_000,
      downloadBytes: download === undefined ? undefined : download * 16 * 1024,
      downloadMs: download === undefined ? undefined : 16_000,
      measuredAt: 1,
    });
    const read = (upload: number | undefined, download: number | undefined) => {
      const sampler = new TransferRateSampler();
      sampler.addRoundFacts(round(upload, download));
      return sampler.getReading(1);
    };
    expect(read(2048, 512)!.level).toBe("medium");
    expect(read(undefined, 2048)!.level).toBe("high");
    expect(read(63, undefined)!.level).toBe("low");
    expect(read(1024, undefined)!.level).toBe("high");
  });

  it("quotes the actively transferring direction, not an idle slower one", () => {
    const sampler = new TransferRateSampler();
    // Upload measured 20 s ago at 64 KB/s — still inside the freshness
    // window, but nothing has uploaded since.
    sampler.addRoundFacts({
      uploadBytes: 64 * 16 * 1024,
      uploadMs: 16_000,
      measuredAt: 180_000,
    });
    // A download now streaming at 1 MiB/s must own the figure: the sync
    // rounds alternate upload/download phases, and letting the idle
    // direction's older rate cap the live one displayed the previous
    // phase's speed for minutes (the perception gap this fixes).
    sampler.beginRun();
    sampler.sampleRunTick(
      { upload: { bytes: 0, ms: 0 }, download: { bytes: MIB, ms: 1000 } },
      200_000,
    );
    expect(sampler.getReading(200_000)).toEqual({ level: "high", kbps: 1024 });
  });

  it("drops the old direction as soon as the next tick measures only the new one", () => {
    const sampler = new TransferRateSampler();
    sampler.beginRun();
    // Upload at 512 KB/s, then the next tick measures a 1 MB/s download and
    // no upload. The upload's sample is still fresh and only one tick old;
    // treating that recency as "active" would cap the download at 512 KB/s.
    sampler.sampleRunTick(snapshot(512 * KIB, 1000), 1000);
    sampler.sampleRunTick(
      snapshot(512 * KIB, 1000, MIB, 1000),
      2000,
    );
    expect(sampler.getReading(2000)).toEqual({ level: "high", kbps: 1024 });
  });

  it("does not show the old direction while the new direction is still filling its first sample", () => {
    const sampler = new TransferRateSampler();
    sampler.beginRun();
    sampler.sampleRunTick(snapshot(512 * KIB, 1000), 1000);
    // Download has moved 128 KiB in the next second: enough to prove it is
    // the moving direction, not enough to form its first 256 KiB sample.
    sampler.sampleRunTick(
      snapshot(512 * KIB, 1000, 128 * KIB, 1000),
      2000,
    );
    expect(sampler.getReading(2000)).toBeNull();
  });

  it("idle reading quotes the latest measured direction, not the worse one", () => {
    const sampler = new TransferRateSampler();
    sampler.addRoundFacts({
      uploadBytes: 64 * 16 * 1024,
      uploadMs: 16_000,
      measuredAt: 180_000,
    });
    sampler.addRoundFacts({
      downloadBytes: 4 * MIB,
      downloadMs: 4000,
      measuredAt: 300_000,
    });
    // Both directions fresh, neither transferring now: the last speed
    // actually observed is the download — quoting the worse direction
    // instead would yank the figure down the moment a transfer ends.
    expect(sampler.getReading(310_000)).toEqual({ level: "high", kbps: 1024 });
  });

  it("excludes stale directions; hides once nothing is fresh", () => {
    const sampler = new TransferRateSampler();
    // A slow download measured long ago…
    sampler.addRoundFacts({
      downloadBytes: 64 * 16 * 1024,
      downloadMs: 16_000,
      measuredAt: 1_000,
    });
    // …must not pin the figure when upload moves bytes much later: the
    // stale direction drops out instead of freezing the display (the
    // frozen stale figure was the defect this redesign removes).
    sampler.addRoundFacts({ uploadBytes: 4 * MIB, uploadMs: 4000, measuredAt: 700_000 });
    expect(sampler.getReading(700_000)).toEqual({ level: "high", kbps: 1024 });
    // Past the freshness window there is no current speed to quote —
    // a stale figure presented as current would be wrong, so the reading
    // disappears (用户拍板: 宁愿不要显示，不能显示个错的; 同日指示窗口
    // 收紧为 10 秒).
    expect(sampler.getReading(1_300_001)).toBeNull();
  });

  it("hides the reading ten seconds after the last real transfer", () => {
    const sampler = new TransferRateSampler();
    sampler.addRoundFacts({ uploadBytes: 2 * MIB, uploadMs: 4000, measuredAt: 1000 });
    // Exactly 10 s after the last fold the reading is still quotable…
    expect(sampler.getReading(11_000)).toEqual({ level: "medium", kbps: 512 });
    // …one tick past it there is nothing current left to show (用户指示
    // 2026-09-13: 消失窗口 10 分钟 → 10 秒).
    expect(sampler.getReading(11_001)).toBeNull();
  });

  it("lets a stale zero signal expire instead of painting red forever", () => {
    const sampler = new TransferRateSampler();
    sampler.addRoundFacts({ uploadMs: 6000, measuredAt: 1_000 });
    expect(sampler.getReading(1_000)).toEqual({ level: "zero", kbps: null });
    expect(sampler.getReading(601_001)).toBeNull();
  });
});

describe("connection-speed sample quality (bottom reading gate)", () => {
  // 用户拍板 2026-10-27：底部连接速度不准确就不显示。现役小文件场景（每个
  // 18 B、内容传输约 420 ms/文件）里 Δbytes/Δbusy 量的是每请求固定成本，不是
  // 链路；这一组把「什么时候可以显示」钉成可观察行为。
  const GATE = 256 * 1024;
  const noteBytes = 18;
  const noteMs = 420;
  const noteFiles = 2001;

  it("keeps the reading hidden for a 2,001-note library (18 B per file)", () => {
    // 2,001 × 18 B = 36,018 B：整套库的载荷只有 35.2 KiB，低于一个可判断链路
    // 的 256 KiB 门槛 7.3 倍，因此小文件库永远不产生底部读数。
    expect(noteFiles * noteBytes).toBe(36_018);
    expect(noteFiles * noteBytes).toBeLessThan(GATE);

    const sampler = new TransferRateSampler();
    sampler.beginRun();
    // Per-round facts of a note sync: 0.04 KB/s (one 420 ms request per file).
    sampler.addRoundFacts({
      uploadBytes: noteFiles * noteBytes,
      uploadMs: noteFiles * noteMs,
      measuredAt: 1000,
    });
    expect(sampler.getReading(1000)).toBeNull();

    // Per-second ticks of the same run: the desktop pool settles 8 notes per
    // second = 144 B over ~1 s of busy time (0.14 KB/s). Neither shape may
    // become a figure.
    let at = 2000;
    let bytes = 0;
    for (let second = 0; second < noteFiles / 8; second++) {
      at += 1000;
      bytes += 8 * noteBytes;
      sampler.sampleRunTick(snapshot(bytes, second * 1000 + 1000), at);
    }
    expect(bytes).toBeLessThan(GATE);
    expect(sampler.getReading(at)).toBeNull();
    expect(sampler.getDirectionKBps("upload", at)).toBeNull();
  });

  it("shows the reading once one accumulated sample reaches 256 KiB", () => {
    const sampler = new TransferRateSampler();
    sampler.beginRun();
    // 64 KiB per second of payload = 64 KB/s: a real link, but each single
    // tick is below the byte gate, so the figure waits for the accumulated
    // sample (the slow-link case a per-tick byte gate would wrongly hide).
    for (let second = 1; second <= 3; second++) {
      sampler.sampleRunTick(snapshot(second * 64 * KIB, second * 1000), second * 1000);
      expect(sampler.getReading(second * 1000)).toBeNull();
    }
    sampler.sampleRunTick(snapshot(256 * KIB, 4000), 4000);
    expect(sampler.getReading(4000)).toEqual({ level: "medium", kbps: 64 });
  });

  it("quotes a slow but payload-dominated link after one full sample", () => {
    const sampler = new TransferRateSampler();
    sampler.beginRun();
    // 40 KB/s sits in the low band and above the 25.6 KB/s admission floor
    // (256 KiB per 10 s freshness window): it shows, after 7 s of payload.
    for (let second = 1; second <= 6; second++) {
      sampler.sampleRunTick(snapshot(second * 40 * KIB, second * 1000), second * 1000);
      expect(sampler.getReading(second * 1000)).toBeNull();
    }
    sampler.sampleRunTick(snapshot(7 * 40 * KIB, 7000), 7000);
    expect(sampler.getReading(7000)).toEqual({ level: "low", kbps: 40 });
  });

  it("does not let a note phase drag a big file's reading down", () => {
    const sampler = new TransferRateSampler();
    sampler.beginRun();
    // Twenty seconds of 8-concurrent 18 B notes: 2.9 KiB of payload over 20 s
    // of per-request time. Their busy time must never enter a 1 MiB/s sample.
    let bytes = 0;
    for (let second = 1; second <= 20; second++) {
      bytes += 8 * noteBytes;
      sampler.sampleRunTick(snapshot(bytes, second * 1000), second * 1000);
    }
    expect(sampler.getReading(20_000)).toBeNull();
    sampler.sampleRunTick(snapshot(bytes + MIB, 21_000), 21_000);
    expect(sampler.getReading(21_000)).toEqual({ level: "high", kbps: 1024 });
  });

  it("hides a slow link whose samples cannot fill inside the freshness window", () => {
    const sampler = new TransferRateSampler();
    sampler.beginRun();
    // 10 KB/s: 256 KiB needs ~26 s to accumulate, longer than the 10 s the
    // reading may stay on screen — showing it would blink on and off. Below
    // the derived 25.6 KB/s floor every contribution is rejected.
    let at = 0;
    let bytes = 0;
    for (let second = 1; second <= 40; second++) {
      at = second * 1000;
      bytes += 10 * KIB;
      sampler.sampleRunTick(snapshot(bytes, at), at);
    }
    expect(sampler.getReading(at)).toBeNull();
  });

  it("hides again ten seconds after the last payload-sized sample", () => {
    const sampler = new TransferRateSampler();
    sampler.addRoundFacts({ downloadBytes: MIB, downloadMs: 1000, measuredAt: 1000 });
    expect(sampler.getReading(11_000)?.kbps).toBe(1024);
    expect(sampler.getReading(11_001)).toBeNull();
  });
});

describe("busy wall clock (combined throughput, not per stream)", () => {
  it("starts a fresh reading window when a new round starts without an idle poll", () => {
    const plugin = new EasySyncPlugin();
    const snapshot = {
      upload: { bytes: MIB, ms: 1000 },
      download: { bytes: 0, ms: 0 },
    };
    const executor = {
      isRunning: true,
      providerReportsWholeBodyTransfers: () => false,
      getActiveTransferMetrics: () => snapshot,
    };
    Object.assign(plugin as unknown as Record<string, unknown>, {
      syncExecutor: executor,
      progressStore: { state: { startedAt: 1000 } },
    });
    plugin.pollTransferRateTick();
    expect(plugin.getTransferRateReading()?.kbps).toBe(1024);
    // The view stayed closed across the boundary: no idle poll ever observed
    // `isRunning=false`. The new round's startedAt still resets the sampler,
    // so its empty first tick cannot keep showing the old round's 1 MB/s.
    (plugin as unknown as { progressStore: { state: { startedAt: number } } })
      .progressStore.state.startedAt = 2000;
    snapshot.upload = { bytes: 0, ms: 0 };
    plugin.pollTransferRateTick();
    expect(plugin.getTransferRateReading()).toBeNull();
  });

  it("reads two parallel 1 MiB calls settling in the same second as 2 MiB/s", () => {
    const sampler = new TransferRateSampler();
    sampler.beginRun();
    // Two 1 MiB calls, each taking 1 s, overlapping exactly. Busy wall clock
    // = 1 s (not the 2 s sum of their own durations), so the combined
    // throughput is 2 MiB/s. The sum-of-durations denominator this replaces
    // read 1024 — one stream — and made a deeper pool look slower instead of
    // faster (「一」23④ candidate).
    sampler.sampleRunTick(snapshot(2 * MIB, 1000), 1000);
    expect(sampler.getReading(1000)).toEqual({ level: "high", kbps: 2048 });
  });

  it("tracks the current network within seconds during small-file sync", () => {
    const sampler = new TransferRateSampler();
    // The earlier reading (2 KB over 2 s = 1 KB/s) is far below the admission
    // floor, so it never seeds the figure; the number must come from the
    // current link's own payload-sized sample.
    sampler.addRoundFacts({ uploadBytes: 2048, uploadMs: 2000, measuredAt: 29_000 });
    expect(sampler.getReading(29_000)).toBeNull();
    // Fast link now: 8 KB calls completing in 100 ms, and the run's busy
    // clock advances by those 100 ms only (idle time between calls never
    // enters the denominator). One tick per second over 8 s.
    let at = 30_000;
    let bytes = 0;
    for (let i = 0; i < 8; i++) {
      at += 1000;
      bytes += 8 * 8192;
      sampler.sampleRunTick(snapshot(bytes, 100 * (i + 1)), at);
    }
    const reading = sampler.getReading(at);
    // Four ticks (256 KiB of payload) fill one quotable sample ≈ 4 s in; the
    // figure is the link's 640 KB/s, not one small request's cost.
    expect(reading?.level).toBe("medium");
    expect(reading?.kbps).toBe(640);
  });

  it("clears a fresh zero signal once real bytes come through", () => {
    const sampler = new TransferRateSampler();
    sampler.beginRun();
    sampler.sampleRunTick(
      { upload: { bytes: 0, ms: 6000 }, download: { bytes: 0, ms: 0 } },
      1000,
    );
    expect(sampler.getReading(1500)).toMatchObject({ level: "zero" });
    // A trickle of bytes clears the red signal at once, but it does not become
    // a speed reading: only a payload-sized sample may quote a rate.
    sampler.sampleRunTick(snapshot(4096, 6500), 2000);
    expect(sampler.getReading(2500)).toBeNull();
    sampler.sampleRunTick(snapshot(4096 + 512 * KIB, 7500), 3000);
    const reading = sampler.getReading(3000);
    expect(reading?.level).not.toBe("zero");
    expect(reading?.kbps).toBe(512);
  });

  it("keeps the busy clock wired from the executor transfer path into the plugin", () => {
    const executorSource = readFileSync("src/sync/sync-executor.ts", "utf8");
    // The transfer metrics tracker owns the only busy clock: it opens on the
    // first byte of a transfer, closes when the last one settles, and books
    // wall time (never the sum of the calls) into the run's per-direction
    // metrics. The executor keeps only the forwarding call surface.
    expect(executorSource).toContain("busyMs");
    const rateSource = readFileSync("src/sync/transfer-rate.ts", "utf8");
    expect(rateSource).toContain("private beginTransferBusy(");
    expect(rateSource).toContain("private endTransferBusy(");
    expect(rateSource).toContain("private busyWallClockMs(");
    // No per-call sample channel: while calls overlap, folding each one at its
    // own bytes/wall quotes a single stream instead of the combined rate.
    expect(executorSource).not.toContain("onTransferCallSample");
    expect(executorSource).not.toContain("TransferCallSample");
    expect(rateSource).not.toContain("addCallSample");
    const mainSource = readFileSync("src/main.ts", "utf8");
    expect(mainSource).not.toContain("addCallSample");
  });

  it("keeps the transfer-rate sampler session-local (no persisted window)", () => {
    // 2026-10-24 retirement: the persisted facts window and its reload
    // seeding had no reachable consumer (the 10s freshness window means a
    // seed can never conjure a post-reload reading). The per-round facts
    // survive only embedded in sync-history entries; the sampler's smoothed
    // state starts from zero each session.
    for (const sourcePath of [
      "src/main.ts",
      "src/sync/state-manager.ts",
      "src/sync/transfer-rate.ts",
    ]) {
      const source = readFileSync(sourcePath, "utf8");
      expect(source, sourcePath).not.toContain("easy-sync-transfer-rates-window");
      expect(source, sourcePath).not.toContain("pushTransferRateFacts");
      expect(source, sourcePath).not.toContain("seedFromFacts");
      expect(source, sourcePath).not.toContain("transferRateSamplerSeeded");
    }
  });
});

describe("整包传输（WebDAV）的活体读数", () => {
  const BASE = 1_000_000;

  it("并发整包传输按在飞墙钟并集折算，不按并发数除小链路", () => {
    const window = new WholeBodyRateWindow();
    // 4 个 1 MiB 传输同时在飞 4 秒；落地（结算）按 100 ms 错开。
    for (let i = 0; i < 4; i++) {
      expect(window.beginTransfer("download", MIB, BASE)).toBe(true);
    }
    for (let i = 0; i < 4; i++) {
      window.endTransfer("download", true, MIB, BASE + 4_000 + i * 100);
    }
    const snapshot = window.snapshot(BASE + 5_000);
    expect(snapshot.download.bytes).toBe(4 * MIB);
    // 并集＝4.0–4.3 秒；按各调用时长相加会是 16 秒（读数被并发数除小）。
    expect(snapshot.download.ms).toBe(4_300);

    const sampler = new TransferRateSampler();
    sampler.beginRun();
    sampler.sampleWholeBodyCumulative(snapshot, BASE + 5_000);
    const reading = sampler.getReading(BASE + 5_000);
    // 4 MiB / 4.3 s ≈ 976 KB/s；逐 tick 差分读到的会是 4 MiB / 1 s。
    expect(reading?.kbps ?? 0).toBeGreaterThan(900);
    expect(reading?.kbps ?? 0).toBeLessThan(1_100);
  });

  it("单个长传落地读出真实平均，而不是整包除以最后一秒", () => {
    const window = new WholeBodyRateWindow();
    // 5 MiB 走 10 秒：逐 tick 差分读到 5 MiB / 1 s ≈ 5 MB/s。
    window.beginTransfer("download", 5 * MIB, BASE);
    window.endTransfer("download", true, 5 * MIB, BASE + 10_000);
    const sampler = new TransferRateSampler();
    sampler.beginRun();
    sampler.sampleWholeBodyCumulative(window.snapshot(BASE + 10_000), BASE + 10_000);
    const reading = sampler.getReading(BASE + 10_000);
    expect(reading?.kbps ?? 0).toBeGreaterThan(480);
    expect(reading?.kbps ?? 0).toBeLessThan(550);
  });

  it("低于样本门槛的小包累计不产生读数（不准确就不显示）", () => {
    const window = new WholeBodyRateWindow();
    for (let i = 0; i < 20; i++) {
      const start = BASE + i * 1_000;
      expect(window.beginTransfer("download", 8 * KIB, start)).toBe(false);
      window.endTransfer("download", false, 8 * KIB, start + 500);
    }
    const snapshot = window.snapshot(BASE + 20_000);
    expect(snapshot.download).toEqual({ bytes: 0, ms: 0 });
    const sampler = new TransferRateSampler();
    sampler.beginRun();
    sampler.sampleWholeBodyCumulative(snapshot, BASE + 20_000);
    expect(sampler.getReading(BASE + 20_000)).toBeNull();
  });

  it("读数按统一新鲜窗消失，新轮次累计倒退按新窗口处理", () => {
    const sampler = new TransferRateSampler();
    sampler.beginRun();
    sampler.sampleWholeBodyCumulative(
      { upload: { bytes: 0, ms: 0 }, download: { bytes: 2 * MIB, ms: 4_000 } },
      BASE,
    );
    expect(sampler.getReading(BASE)?.kbps).toBe(512);
    expect(sampler.getReading(BASE + 10_001)).toBeNull();

    // 新一轮的累计从零重来：倒退是合法的新窗口，不能被当成「没有新字节」。
    sampler.beginRun();
    sampler.sampleWholeBodyCumulative(
      { upload: { bytes: 0, ms: 0 }, download: { bytes: MIB, ms: 4_000 } },
      BASE + 20_000,
    );
    expect(sampler.getReading(BASE + 20_000)?.kbps).toBe(256);
  });

  it("慢到填不满新鲜窗的整包链路保持隐藏", () => {
    const sampler = new TransferRateSampler();
    sampler.beginRun();
    // 1 MiB / 60 s ≈ 17 KB/s，低于 25.6 KB/s 的逐请求成本门。
    sampler.sampleWholeBodyCumulative(
      { upload: { bytes: 0, ms: 0 }, download: { bytes: MIB, ms: 60_000 } },
      BASE,
    );
    expect(sampler.getReading(BASE)).toBeNull();
  });
});

describe("载荷请求窗口（重试/建目录等待不进忙碌分母）", () => {
  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

  function makeTracker(byteSignal: "incremental" | "whole-body" = "incremental") {
    const metrics = {
      fileTransfers: {
        upload: createFileTransferMetrics(),
        download: createFileTransferMetrics(),
      },
    } as unknown as ExecutionMetrics;
    return {
      metrics,
      tracker: new TransferMetricsTracker(
        () => metrics,
        () => ({ profile: { byteSignal } }),
      ),
    };
  }

  it("把退避/目录等待排除在 busyMs 之外，同时保留真实 PUT 窗口与整包字节", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const { metrics, tracker } = makeTracker("whole-body");
      const bytes = 5 * MIB;
      const pending = tracker.trackTransfer("upload", undefined, async (report) => {
        report(0, bytes);
        report.setPayloadActive?.(false); // MKCOL / session setup
        await sleep(1_000);
        report.setPayloadActive?.(true); // real PUT
        await sleep(400);
        report.setPayloadActive?.(false); // response/readback/retry wait
        await sleep(600);
        report(bytes, bytes);
        return "ok";
      });
      // The long wait is in flight but moves no payload: it contributes no ms.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(tracker.getActiveTransferMetrics()?.upload.ms).toBe(0);
      await vi.advanceTimersByTimeAsync(400);
      const payloadMs = tracker.getActiveTransferMetrics()?.upload.ms ?? 0;
      expect(payloadMs).toBeGreaterThanOrEqual(399);
      expect(payloadMs).toBeLessThan(500);
      await vi.advanceTimersByTimeAsync(600);
      await expect(pending).resolves.toBe("ok");

      expect(metrics.fileTransfers.upload.busyMs).toBe(400);
      const whole = tracker.getWholeBodyTransferFacts();
      expect(whole.upload.bytes).toBe(bytes);
      expect(whole.upload.ms).toBe(400);
      // 5 MiB / 0.4 s ≈ 12.5 MiB/s — the retry wait must not dilute it.
      expect(whole.upload.bytes / 1024 / (whole.upload.ms / 1000)).toBeGreaterThan(
        10_000,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("并发中暂停一包不清空仍在飞的另一包，并集不重复计时", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(2_000_000);
      const { metrics, tracker } = makeTracker("whole-body");
      const bytes = 2 * MIB;
      const runA = tracker.trackTransfer("upload", undefined, async (report) => {
        report(0, bytes);
        report.setPayloadActive?.(false);
        await sleep(100);
        report.setPayloadActive?.(true);
        await sleep(400);
        report.setPayloadActive?.(false);
        report(bytes, bytes);
        return "a";
      });
      const runB = tracker.trackTransfer("upload", undefined, async (report) => {
        report(0, bytes);
        report.setPayloadActive?.(false);
        await sleep(300);
        report.setPayloadActive?.(true);
        await sleep(300);
        report.setPayloadActive?.(false);
        report(bytes, bytes);
        return "b";
      });
      await vi.advanceTimersByTimeAsync(100);
      await vi.advanceTimersByTimeAsync(200);
      await vi.advanceTimersByTimeAsync(200);
      // A paused at t=500 but B is still active: the union stays open.
      expect(tracker.getActiveTransferMetrics()?.upload.ms ?? 0).toBeGreaterThanOrEqual(400);
      await vi.advanceTimersByTimeAsync(100);
      await expect(Promise.all([runA, runB])).resolves.toEqual(["a", "b"]);

      // A active 100..500, B active 300..600: union = 500 ms, not 400+300.
      expect(metrics.fileTransfers.upload.busyMs).toBe(500);
      expect(tracker.getWholeBodyTransferFacts().upload.ms).toBe(500);
      expect(tracker.getWholeBodyTransferFacts().upload.bytes).toBe(4 * MIB);
    } finally {
      vi.useRealTimers();
    }
  });

  it("旧回调（无 setPayloadActive）保持首个进度到结算的行为；无进度回调不记忙碌", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(3_000_000);
      const legacy = makeTracker();
      const pending = legacy.tracker.trackTransfer("upload", undefined, async (report) => {
        report(0, MIB);
        await sleep(300);
        report(MIB, MIB);
        return "legacy";
      });
      await vi.advanceTimersByTimeAsync(300);
      await expect(pending).resolves.toBe("legacy");
      expect(legacy.metrics.fileTransfers.upload.busyMs).toBe(300);

      const silent = makeTracker();
      const noProgress = silent.tracker.trackTransfer("upload", undefined, async () => {
        await sleep(500);
        return "silent";
      });
      await vi.advanceTimersByTimeAsync(500);
      await expect(noProgress).resolves.toBe("silent");
      expect(silent.metrics.fileTransfers.upload.busyMs).toBe(0);
      expect(silent.tracker.getWholeBodyTransferFacts().upload).toEqual({
        bytes: 0,
        ms: 0,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("续传下载的整包测速只计本轮新增字节，不把已落盘前缀再算一遍", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(4_000_000);
      const { tracker } = makeTracker("whole-body");
      const total = 20 * MIB;
      const prefix = 8 * MIB;
      const pending = tracker.trackTransfer("download", undefined, async (report) => {
        report(prefix, total);
        report.setPayloadActive?.(true);
        await sleep(1_200);
        report(total, total);
        return "resumed";
      });
      await vi.advanceTimersByTimeAsync(1_200);
      await expect(pending).resolves.toBe("resumed");

      const whole = tracker.getWholeBodyTransferFacts().download;
      expect(whole.bytes).toBe(total - prefix);
      expect(whole.ms).toBe(1_200);
    } finally {
      vi.useRealTimers();
    }
  });
});
