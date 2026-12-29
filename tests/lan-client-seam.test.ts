import { afterEach, describe, expect, it, vi } from "vitest";
import { OneDriveClient } from "../src/onedrive/client";
import type { DownloadSwitchControl } from "../src/onedrive/download-cancel";
import { sha256Hex } from "../src/crypto";
import type {
  LanContentHint,
  LanContentSource,
  LanSourceProvider,
} from "../src/sync/lan-content-source";
import { LanDiagnostics } from "../src/sync/lan-diagnostics";

const MIB = 1024 * 1024;

function bytes(value: string): ArrayBuffer {
  const encoded = new TextEncoder().encode(value);
  return encoded.buffer.slice(
    encoded.byteOffset,
    encoded.byteOffset + encoded.byteLength,
  );
}

function hint(size = MIB): LanContentHint {
  return { path: "big.bin", eTag: "etag-1", size };
}

function sourceFor(payload: ArrayBuffer, hash?: string): LanContentSource {
  return {
    downloadFile: vi.fn(async () => ({
      bytes: payload,
      sha256: hash ?? await sha256Hex(payload),
    })),
    downloadFileToPath: vi.fn(async () => ({
      size: payload.byteLength,
      hash: hash ?? await sha256Hex(payload),
    })),
    getRouteType: async () => "host",
  };
}

function provider(acquired: LanContentSource | null): {
  provider: LanSourceProvider;
  acquire: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
} {
  const acquire = vi.fn(async () => acquired);
  const stop = vi.fn();
  return {
    provider: { acquire, stop } as LanSourceProvider,
    acquire,
    stop,
  };
}

describe("OneDriveClient LAN provider seam (S5a)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("never acquires while the switch is off and keeps the cloud call shape", async () => {
    const client = new OneDriveClient(async () => "token");
    const cloudSpy = vi.spyOn(client, "downloadFile").mockResolvedValue(bytes("cloud"));
    const { provider: seam, acquire } = provider(sourceFor(bytes("lan")));
    client.setLanSourceProvider(seam);
    client.setLanAcceleration({ enabled: false, thresholdBytes: 0 });

    expect(client.shouldAttemptLan(MIB)).toBe(false);
    const result = await client.downloadFileWithLan(
      "vault",
      "big.bin",
      undefined,
      undefined,
      MIB,
      undefined,
      hint(),
    );

    expect(result).toBe(await cloudSpy.mock.results[0].value);
    expect(acquire).not.toHaveBeenCalled();
    expect(cloudSpy).toHaveBeenCalledOnce();
    expect(cloudSpy.mock.calls[0]).toEqual([
      "vault",
      "big.bin",
      undefined,
      undefined,
      MIB,
      undefined,
    ]);
  });

  it("defaults off until settings enable it, then uses the product 8 MiB threshold", () => {
    const client = new OneDriveClient(async () => "token");
    client.setLanContentSource(sourceFor(bytes("lan")));

    expect(client.shouldAttemptLan(8 * MIB)).toBe(false);

    client.setLanAcceleration({ enabled: true, thresholdBytes: 8 * MIB });
    expect(client.shouldAttemptLan(8 * MIB - 1)).toBe(false);
    expect(client.shouldAttemptLan(8 * MIB)).toBe(true);
  });

  it("never acquires below the threshold", async () => {
    const client = new OneDriveClient(async () => "token");
    vi.spyOn(client, "downloadFile").mockResolvedValue(bytes("cloud"));
    const { provider: seam, acquire } = provider(sourceFor(bytes("lan")));
    client.setLanSourceProvider(seam);
    client.setLanAcceleration({ enabled: true, thresholdBytes: 8 * MIB });

    expect(client.shouldAttemptLan(MIB)).toBe(false);
    await client.downloadFileWithLan(
      "vault",
      "big.bin",
      undefined,
      undefined,
      MIB,
      undefined,
      hint(),
    );
    expect(acquire).not.toHaveBeenCalled();
  });

  it("starts on the cloud and uses the channel the acquisition installs for the next file", async () => {
    const lanBytes = bytes("lan payload");
    const client = new OneDriveClient(async () => "token");
    const cloudSpy = vi.spyOn(client, "downloadFile").mockResolvedValue(bytes("cloud"));
    const source = sourceFor(lanBytes);
    const { provider: seam, acquire } = provider(source);
    client.setLanSourceProvider(seam);
    client.setLanAcceleration({ enabled: true, thresholdBytes: 0 });

    // First file: no channel is open yet, so the cloud starts immediately and
    // the acquisition runs in the background instead of being waited for.
    expect(client.shouldAttemptLan(MIB)).toBe(true);
    const first = await client.downloadFileWithLan(
      "vault",
      "big.bin",
      undefined,
      undefined,
      lanBytes.byteLength,
      undefined,
      { ...hint(lanBytes.byteLength) },
    );
    expect(new Uint8Array(first)).toEqual(new Uint8Array(bytes("cloud")));
    expect(acquire).toHaveBeenCalledOnce();
    expect(cloudSpy).toHaveBeenCalledOnce();

    // The manager installs the channel when the handshake lands.
    client.setLanContentSource(source);

    const second = await client.downloadFileWithLan(
      "vault",
      "big2.bin",
      undefined,
      undefined,
      lanBytes.byteLength,
      undefined,
      { path: "big2.bin", eTag: "etag-2", size: lanBytes.byteLength },
    );
    expect(new Uint8Array(second)).toEqual(new Uint8Array(lanBytes));
    expect(acquire).toHaveBeenCalledOnce();
    expect(cloudSpy).toHaveBeenCalledOnce();
  });

  it("falls back to the cloud when acquisition returns null", async () => {
    const client = new OneDriveClient(async () => "token");
    const cloudSpy = vi.spyOn(client, "downloadFile").mockResolvedValue(bytes("cloud"));
    const diagnostics = new LanDiagnostics();
    client.setLanDiagnostics(diagnostics);
    const { provider: seam, acquire } = provider(null);
    client.setLanSourceProvider(seam);
    client.setLanAcceleration({ enabled: true, thresholdBytes: 0 });

    const result = await client.downloadFileWithLan(
      "vault",
      "big.bin",
      undefined,
      undefined,
      MIB,
      undefined,
      hint(),
    );

    expect(result).toBe(await cloudSpy.mock.results[0].value);
    expect(acquire).toHaveBeenCalledOnce();
    expect(cloudSpy).toHaveBeenCalledOnce();
    expect(diagnostics.getLast()).toMatchObject({
      outcome: "skipped",
      reason: "no-source",
    });
  });

  it("keeps the download on the cloud when the provider throws", async () => {
    const client = new OneDriveClient(async () => "token");
    const cloudSpy = vi.spyOn(client, "downloadFile").mockResolvedValue(bytes("cloud"));
    const diagnostics = new LanDiagnostics();
    client.setLanDiagnostics(diagnostics);
    const acquire = vi.fn(async () => {
      throw new Error("transport down");
    });
    client.setLanSourceProvider({ acquire, stop: vi.fn() });
    client.setLanAcceleration({ enabled: true, thresholdBytes: 0 });

    const result = await client.downloadFileWithLan(
      "vault",
      "big.bin",
      undefined,
      undefined,
      MIB,
      undefined,
      hint(),
    );

    expect(result).toBe(await cloudSpy.mock.results[0].value);
    expect(cloudSpy).toHaveBeenCalledOnce();
    // The client no longer awaits the acquisition, so the synchronous snapshot
    // says "no source for this file"; the provider's own failure is logged by
    // the manager as `acquire-error`.
    expect(diagnostics.getLast()).toMatchObject({
      outcome: "skipped",
      reason: "no-source",
    });
  });

  it("clears the injected source when the provider is removed", async () => {
    const client = new OneDriveClient(async () => "token");
    vi.spyOn(client, "downloadFile").mockResolvedValue(bytes("cloud"));
    const source = sourceFor(bytes("lan"));
    client.setLanContentSource(source);
    client.setLanAcceleration({ enabled: true, thresholdBytes: 0 });
    expect(client.shouldAttemptLan(MIB)).toBe(true);

    client.setLanSourceProvider(null);
    expect(client.shouldAttemptLan(MIB)).toBe(false);
    const result = await client.downloadFileWithLan(
      "vault",
      "big.bin",
      undefined,
      undefined,
      MIB,
      undefined,
      hint(),
    );
    expect(new Uint8Array(result)).toEqual(new Uint8Array(bytes("cloud")));
    expect(source.downloadFile).not.toHaveBeenCalled();
  });

  it("uses an installed source on the mobile path lane", async () => {
    const lanBytes = bytes("lan payload");
    const client = new OneDriveClient(async () => "token");
    const cloudSpy = vi.spyOn(client, "downloadFileToPath");
    const adapter = { remove: vi.fn().mockResolvedValue(undefined) } as never;
    const source = sourceFor(lanBytes);
    client.setLanContentSource(source);
    client.setLanAcceleration({ enabled: true, thresholdBytes: 0 });

    const result = await client.downloadFileToPathWithLan(
      "vault",
      "big.bin",
      ".easy-sync/tmp/big.part",
      adapter,
      undefined,
      undefined,
      lanBytes.byteLength,
      undefined,
      undefined,
      hint(lanBytes.byteLength),
    );

    expect(result).toEqual({
      size: lanBytes.byteLength,
      hash: await sha256Hex(lanBytes),
    });
    expect(cloudSpy).not.toHaveBeenCalled();
  });

  it("starts the mobile path lane on the cloud without waiting for a handshake", async () => {
    const client = new OneDriveClient(async () => "token");
    const cloudSpy = vi.spyOn(client, "downloadFileToPath")
      .mockResolvedValue({ size: MIB, hash: "cloud-hash" });
    const adapter = { remove: vi.fn().mockResolvedValue(undefined) } as never;
    // A handshake that never finishes must not delay this file at all.
    const acquire = vi.fn(
      () => new Promise<LanContentSource | null>(() => undefined),
    );
    client.setLanSourceProvider({ acquire, stop: vi.fn() });
    client.setLanAcceleration({ enabled: true, thresholdBytes: 0 });

    const pending = client.downloadFileToPathWithLan(
      "vault",
      "big.bin",
      ".easy-sync/tmp/big.part",
      adapter,
      undefined,
      undefined,
      MIB,
      undefined,
      undefined,
      hint(),
    );

    // Already in flight before any timer or microtask has run.
    expect(cloudSpy).toHaveBeenCalledOnce();
    expect(acquire).toHaveBeenCalledOnce();
    await expect(pending).resolves.toEqual({ size: MIB, hash: "cloud-hash" });
    expect(adapter.remove).not.toHaveBeenCalled();
  });

  it("falls back only after a stalled LAN attempt exhausts its retry path", async () => {
    vi.useFakeTimers();
    try {
      const client = new OneDriveClient(async () => "token");
      const cloudSpy = vi.spyOn(client, "downloadFile")
        .mockResolvedValue(bytes("cloud"));
      let seenSignal: AbortSignal | undefined;
      const source: LanContentSource = {
        downloadFile: vi.fn((_hint, _progress, signal) => {
          seenSignal = signal;
          return new Promise(() => undefined);
        }),
        downloadFileToPath: vi.fn(async () => ({ size: 0, hash: "" })),
        getRouteType: async () => "host",
      };
      client.setLanContentSource(source);
      client.setLanAcceleration({ enabled: true, thresholdBytes: 0 });

      const pending = client.downloadFileWithLan(
        "vault",
        "big.bin",
        undefined,
        undefined,
        MIB,
        undefined,
        hint(),
      );
      // One full attempt (120 s base + 1 s for 1 MiB) expires; no provider is
      // installed, so the retry path finds no source and the cloud follows.
      await vi.advanceTimersByTimeAsync(130_000);
      const result = await pending;

      expect(new Uint8Array(result)).toEqual(new Uint8Array(bytes("cloud")));
      expect(seenSignal?.aborted).toBe(true);
      expect(cloudSpy).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reconnects and retries LAN after an installed channel breaks mid-transfer", async () => {
    const lanBytes = bytes("lan payload");
    const client = new OneDriveClient(async () => "token");
    const cloudSpy = vi.spyOn(client, "downloadFile")
      .mockResolvedValue(bytes("cloud"));
    const first: LanContentSource = {
      downloadFile: vi.fn(async () => {
        throw new Error("LAN transfer stalled");
      }),
      downloadFileToPath: vi.fn(async () => ({ size: 0, hash: "" })),
      getRouteType: async () => "host",
    };
    const second = sourceFor(lanBytes);
    // Only the retry path acquires: the first attempt used the installed source.
    const acquire = vi.fn().mockResolvedValue(second);
    client.setLanContentSource(first);
    client.setLanSourceProvider({ acquire, stop: vi.fn() });
    client.setLanAcceleration({ enabled: true, thresholdBytes: 0 });

    const result = await client.downloadFileWithLan(
      "vault",
      "big.bin",
      undefined,
      undefined,
      lanBytes.byteLength,
      undefined,
      hint(lanBytes.byteLength),
    );

    expect(new Uint8Array(result)).toEqual(new Uint8Array(lanBytes));
    expect(acquire).toHaveBeenCalledOnce();
    expect(cloudSpy).not.toHaveBeenCalled();
  });

  it("drops a cached source whose channel is no longer healthy", async () => {
    const client = new OneDriveClient(async () => "token");
    const cloudSpy = vi.spyOn(client, "downloadFile")
      .mockResolvedValue(bytes("cloud"));
    const source = sourceFor(bytes("lan"));
    client.setLanContentSource({ ...source, isHealthy: () => false });
    client.setLanAcceleration({ enabled: true, thresholdBytes: 0 });

    const result = await client.downloadFileWithLan(
      "vault",
      "big.bin",
      undefined,
      undefined,
      MIB,
      undefined,
      hint(),
    );

    expect(new Uint8Array(result)).toEqual(new Uint8Array(bytes("cloud")));
    expect(source.downloadFile).not.toHaveBeenCalled();
    expect(cloudSpy).toHaveBeenCalledOnce();
  });

  it("takes the current file over when a channel opens mid-download (S2)", async () => {
    const lanBytes = bytes("lan payload");
    const client = new OneDriveClient(async () => "token");
    const adapter = { remove: vi.fn().mockResolvedValue(undefined) } as never;
    const source = sourceFor(lanBytes);
    let release: ((value: LanContentSource | null) => void) | null = null;
    const acquire = vi.fn(
      () => new Promise<LanContentSource | null>((resolve) => {
        release = resolve;
      }),
    );
    client.setLanSourceProvider({ acquire, stop: vi.fn() });
    client.setLanAcceleration({ enabled: true, thresholdBytes: 0 });
    const cloudSpy = vi.spyOn(client, "downloadFileToPath").mockImplementation(
      ((...args: unknown[]) => new Promise((_resolve, reject) => {
        const control = args[9] as DownloadSwitchControl;
        const progress = args[8] as (done: number, total: number) => void;
        // Simulate the real waterfall: the CDN fetch tier is interruptible.
        control.setTier("downloadUrl", true);
        progress(Math.floor(lanBytes.byteLength * 0.2), lanBytes.byteLength);
        control.signal.addEventListener("abort", () => reject(
          Object.assign(new Error("AbortError"), { name: "AbortError" }),
        ), { once: true });
      })) as never,
    );

    const pending = client.downloadFileToPathWithLan(
      "vault",
      "big.bin",
      "tmp/big.part",
      adapter,
      undefined,
      undefined,
      lanBytes.byteLength,
      undefined,
      undefined,
      hint(lanBytes.byteLength),
    );
    await Promise.resolve();
    release?.(source);

    const result = await pending;
    expect(result.size).toBe(lanBytes.byteLength);
    expect(source.downloadFileToPath).toHaveBeenCalledTimes(1);
    expect(cloudSpy).toHaveBeenCalledTimes(1);
  });

  it("keeps a download that is nearly finished on the cloud (S2 ceiling)", async () => {
    const lanBytes = bytes("lan payload");
    const client = new OneDriveClient(async () => "token");
    const adapter = { remove: vi.fn().mockResolvedValue(undefined) } as never;
    const source = sourceFor(lanBytes);
    const acquire = vi.fn(async () => source);
    client.setLanSourceProvider({ acquire, stop: vi.fn() });
    client.setLanAcceleration({ enabled: true, thresholdBytes: 0 });
    vi.spyOn(client, "downloadFileToPath").mockImplementation(
      (async (...args: unknown[]) => {
        const control = args[9] as DownloadSwitchControl;
        const progress = args[8] as (done: number, total: number) => void;
        control.setTier("downloadUrl", true);
        progress(Math.ceil(lanBytes.byteLength * 0.9), lanBytes.byteLength);
        await Promise.resolve();
        return { size: lanBytes.byteLength, hash: "cloud-hash" };
      }) as never,
    );

    const result = await client.downloadFileToPathWithLan(
      "vault",
      "big.bin",
      "tmp/big.part",
      adapter,
      undefined,
      undefined,
      lanBytes.byteLength,
      undefined,
      undefined,
      hint(lanBytes.byteLength),
    );

    expect(result.hash).toBe("cloud-hash");
    expect(source.downloadFileToPath).not.toHaveBeenCalled();
  });

  it("never takes over while the active tier cannot be interrupted (S2, requestUrl)", async () => {
    const lanBytes = bytes("lan payload");
    const client = new OneDriveClient(async () => "token");
    const adapter = { remove: vi.fn().mockResolvedValue(undefined) } as never;
    const source = sourceFor(lanBytes);
    const acquire = vi.fn(async () => source);
    client.setLanSourceProvider({ acquire, stop: vi.fn() });
    client.setLanAcceleration({ enabled: true, thresholdBytes: 0 });
    vi.spyOn(client, "downloadFileToPath").mockImplementation(
      (async (...args: unknown[]) => {
        const control = args[9] as DownloadSwitchControl;
        const progress = args[8] as (done: number, total: number) => void;
        control.setTier("downloadUrl", true);
        progress(Math.floor(lanBytes.byteLength * 0.2), lanBytes.byteLength);
        // The CDN fetch failed and the file is now on the un-cancellable
        // requestUrl tier: a take-over must not interrupt it.
        control.setTier("downloadUrl", false);
        await Promise.resolve();
        await Promise.resolve();
        return { size: lanBytes.byteLength, hash: "cloud-hash" };
      }) as never,
    );

    const result = await client.downloadFileToPathWithLan(
      "vault",
      "big.bin",
      "tmp/big.part",
      adapter,
      undefined,
      undefined,
      lanBytes.byteLength,
      undefined,
      undefined,
      hint(lanBytes.byteLength),
    );

    expect(result.hash).toBe("cloud-hash");
    expect(source.downloadFileToPath).not.toHaveBeenCalled();
  });

  it("does not take over while another download owns the LAN channel", async () => {
    // 2026-12-13 field report: a second file had its cloud progress reset to
    // zero and then sat behind the first LAN transfer. The channel is serial,
    // so interrupting a working cloud download for it only creates a stall.
    const lanA = bytes("lan payload a");
    const cloudB = bytes("cloud payload b");
    const client = new OneDriveClient(async () => "token");
    const adapter = { remove: vi.fn().mockResolvedValue(undefined) } as never;
    const source = sourceFor(lanA);
    let releaseLanA:
      | ((value: { size: number; hash: string }) => void)
      | null = null;
    (source.downloadFileToPath as ReturnType<typeof vi.fn>).mockImplementation(
      () => new Promise((resolve) => {
        releaseLanA = resolve;
      }),
    );
    const acquire = vi.fn(async () => source);
    client.setLanSourceProvider({ acquire, stop: vi.fn() });
    client.setLanAcceleration({ enabled: true, thresholdBytes: 0 });
    const abortedPaths: string[] = [];
    const cloudSize = new Map<string, number>([
      ["a.bin", lanA.byteLength],
      ["b.bin", cloudB.byteLength],
    ]);
    vi.spyOn(client, "downloadFileToPath").mockImplementation(
      ((...args: unknown[]) => {
        const path = String(args[1]);
        if (path === "b.bin") {
          return Promise.resolve({
            size: cloudB.byteLength,
            hash: "cloud-hash-b",
          });
        }
        const control = args[9] as DownloadSwitchControl;
        const progress = args[8] as (done: number, total: number) => void;
        const size = cloudSize.get(path) ?? 0;
        control.setTier("downloadUrl", true);
        progress(Math.floor(size * 0.2), size);
        return new Promise((_resolve, reject) => {
          control.signal.addEventListener("abort", () => {
            abortedPaths.push(path);
            reject(Object.assign(new Error("AbortError"), {
              name: "AbortError",
            }));
          }, { once: true });
        });
      }) as never,
    );

    const first = client.downloadFileToPathWithLan(
      "vault", "a.bin", "tmp/a.part", adapter,
      undefined, undefined, lanA.byteLength, undefined, undefined,
      { path: "a.bin", eTag: "e1", size: lanA.byteLength },
    );
    const second = client.downloadFileToPathWithLan(
      "vault", "b.bin", "tmp/b.part", adapter,
      undefined, undefined, cloudB.byteLength, undefined, undefined,
      { path: "b.bin", eTag: "e2", size: cloudB.byteLength },
    );

    // The second file must complete on the cloud; only the first may be
    // interrupted, and only because no other LAN download was running then.
    const b = await second;
    expect(b.hash).toBe("cloud-hash-b");
    expect(abortedPaths).toEqual(["a.bin"]);

    // The first file's LAN transfer starts on the microtask after its abort.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(releaseLanA).not.toBeNull();
    expect(source.downloadFileToPath).toHaveBeenCalledTimes(1);
    releaseLanA!({ size: lanA.byteLength, hash: await sha256Hex(lanA) });
    const a = await first;
    expect(a.size).toBe(lanA.byteLength);
  });

  it("keeps a cached healthy source out of a second temp-file download while the channel is busy", async () => {
    // P2 IO2: the cached-source shortcut skipped the `lanTransfersInFlight`
    // gate, so two concurrent files both entered LAN and the second queued on
    // the first one's wire. The second must stay on the cloud until the
    // channel is free.
    const lanA = bytes("lan payload a");
    const cloudB = bytes("cloud payload b");
    const client = new OneDriveClient(async () => "token");
    const adapter = {
      remove: vi.fn().mockResolvedValue(undefined),
      stat: vi.fn().mockResolvedValue(null),
      writeBinary: vi.fn().mockResolvedValue(undefined),
      appendBinary: vi.fn().mockResolvedValue(undefined),
    } as never;
    const source = sourceFor(lanA);
    let releaseLanA:
      | ((value: { size: number; hash: string }) => void)
      | null = null;
    (source.downloadFileToPath as ReturnType<typeof vi.fn>)
      .mockImplementationOnce(() => new Promise((resolve) => {
        releaseLanA = resolve;
      }));
    client.setLanContentSource(source);
    client.setLanAcceleration({ enabled: true, thresholdBytes: 0 });
    const cloudPaths: string[] = [];
    vi.spyOn(client, "downloadFileToPath").mockImplementation(
      (async (...args: unknown[]) => {
        cloudPaths.push(String(args[1]));
        return { size: cloudB.byteLength, hash: "cloud-hash-b" };
      }) as never,
    );

    const first = client.downloadFileToPathWithLan(
      "vault", "a.bin", "tmp/a.part", adapter,
      undefined, undefined, lanA.byteLength, undefined, undefined,
      { path: "a.bin", eTag: "e1", size: lanA.byteLength },
    );
    const second = client.downloadFileToPathWithLan(
      "vault", "b.bin", "tmp/b.part", adapter,
      undefined, undefined, cloudB.byteLength, undefined, undefined,
      { path: "b.bin", eTag: "e2", size: cloudB.byteLength },
    );

    const b = await second;
    expect(b.hash).toBe("cloud-hash-b");
    expect(cloudPaths).toEqual(["b.bin"]);
    // B never joined the LAN queue behind A.
    expect(source.downloadFileToPath).toHaveBeenCalledTimes(1);

    releaseLanA!({ size: lanA.byteLength, hash: await sha256Hex(lanA) });
    const a = await first;
    expect(a.size).toBe(lanA.byteLength);
    expect(source.downloadFileToPath).toHaveBeenCalledTimes(1);
  });

  it("keeps a buffered download on the cloud while a cached healthy source is busy", async () => {
    const lanA = bytes("lan payload a");
    const cloudB = bytes("cloud payload b");
    const client = new OneDriveClient(async () => "token");
    const source = sourceFor(lanA);
    let releaseLanA:
      | ((value: { bytes: ArrayBuffer; sha256: string }) => void)
      | null = null;
    (source.downloadFile as ReturnType<typeof vi.fn>)
      .mockImplementationOnce(() => new Promise((resolve) => {
        releaseLanA = resolve;
      }));
    client.setLanContentSource(source);
    client.setLanAcceleration({ enabled: true, thresholdBytes: 0 });
    const cloudSpy = vi.spyOn(client, "downloadFile").mockResolvedValue(cloudB);

    const first = client.downloadFileWithLan(
      "vault", "a.bin", undefined, undefined, lanA.byteLength, undefined,
      { path: "a.bin", eTag: "e1", size: lanA.byteLength },
    );
    const second = client.downloadFileWithLan(
      "vault", "b.bin", undefined, undefined, cloudB.byteLength, undefined,
      { path: "b.bin", eTag: "e2", size: cloudB.byteLength },
    );

    const b = await second;
    expect(new Uint8Array(b)).toEqual(new Uint8Array(cloudB));
    expect(cloudSpy).toHaveBeenCalledTimes(1);
    expect(source.downloadFile).toHaveBeenCalledTimes(1);

    releaseLanA!({ bytes: lanA, sha256: await sha256Hex(lanA) });
    const a = await first;
    expect(new Uint8Array(a)).toEqual(new Uint8Array(lanA));
    expect(source.downloadFile).toHaveBeenCalledTimes(1);
    expect(cloudSpy).toHaveBeenCalledTimes(1);
  });

  it("continues the cloud from the bytes a failed LAN attempt already wrote", async () => {
    const client = new OneDriveClient(async () => "token");
    let onDisk = 0;
    const adapter = {
      stat: vi.fn(async () => onDisk > 0
        ? { type: "file", size: onDisk, ctime: 0, mtime: 0 }
        : null),
      writeBinary: vi.fn(async (_path: string, data: ArrayBuffer) => {
        onDisk = data.byteLength;
      }),
      appendBinary: vi.fn(async (_path: string, data: ArrayBuffer) => {
        onDisk += data.byteLength;
      }),
      remove: vi.fn(async () => {
        onDisk = 0;
      }),
    } as never;
    const failing: LanContentSource = {
      downloadFile: vi.fn(async () => ({ bytes: bytes("x"), sha256: "" })),
      downloadFileToPath: vi.fn(async () => {
        await (adapter as unknown as {
          writeBinary(path: string, data: ArrayBuffer): Promise<void>;
        }).writeBinary("tmp/big.part", new ArrayBuffer(4_096));
        // Not a retryable marker: the LAN loop ends here instead of reconnecting.
        throw new Error("LAN sha256 mismatch");
      }),
      getRouteType: async () => "host",
    };
    client.setLanContentSource(failing);
    client.setLanAcceleration({ enabled: true, thresholdBytes: 0 });
    const cloudSpy = vi.spyOn(client, "downloadFileToPath")
      .mockResolvedValue({ size: 8_192, hash: "cloud-hash" });

    const result = await client.downloadFileToPathWithLan(
      "vault",
      "big.bin",
      "tmp/big.part",
      adapter,
      undefined,
      undefined,
      8_192,
      undefined,
      undefined,
      hint(8_192),
    );

    expect(result.hash).toBe("cloud-hash");
    expect(cloudSpy).toHaveBeenCalledOnce();
    // The cloud is asked to continue from the 4 KiB the LAN attempt wrote
    // instead of restarting the whole file.
    expect(cloudSpy.mock.calls[0]?.[10]).toBe(4_096);
    expect((adapter as unknown as { remove: ReturnType<typeof vi.fn> }).remove)
      .not.toHaveBeenCalled();
  });

  it("keeps the cloud prefix a take-over interrupted and resumes the fallback from it", async () => {
    const client = new OneDriveClient(async () => "token");
    let onDisk = 0;
    const adapter = {
      stat: vi.fn(async () => onDisk > 0
        ? { type: "file", size: onDisk, ctime: 0, mtime: 0 }
        : null),
      writeBinary: vi.fn(async () => undefined),
      appendBinary: vi.fn(async () => undefined),
      remove: vi.fn(async () => {
        onDisk = 0;
      }),
    } as never;
    const failing: LanContentSource = {
      downloadFile: vi.fn(async () => ({ bytes: bytes("x"), sha256: "" })),
      downloadFileToPath: vi.fn(async () => {
        throw new Error("LAN sha256 mismatch");
      }),
      getRouteType: async () => "host",
    };
    const acquire = vi.fn(async () => failing);
    client.setLanSourceProvider({ acquire, stop: vi.fn() });
    client.setLanAcceleration({ enabled: true, thresholdBytes: 0 });
    let cloudCalls = 0;
    const cloudSpy = vi.spyOn(client, "downloadFileToPath")
      .mockImplementation((( ...args: unknown[]) => {
        cloudCalls += 1;
        if (cloudCalls > 1) {
          return Promise.resolve({ size: 8_192, hash: "cloud-hash" });
        }
        const control = args[9] as DownloadSwitchControl;
        control.setTier("downloadUrl", true);
        // The cloud has already landed 4 KiB when the take-over cancels it.
        onDisk = 4_096;
        (args[8] as (done: number, total: number) => void)(4_096, 8_192);
        return new Promise((_resolve, reject) => {
          control.signal.addEventListener("abort", () => reject(
            Object.assign(new Error("AbortError"), { name: "AbortError" }),
          ), { once: true });
        });
      }) as never);

    const result = await client.downloadFileToPathWithLan(
      "vault",
      "big.bin",
      "tmp/big.part",
      adapter,
      undefined,
      undefined,
      8_192,
      undefined,
      undefined,
      hint(8_192),
    );

    expect(result.hash).toBe("cloud-hash");
    expect(cloudCalls).toBe(2);
    // The interrupted cloud prefix is kept (no adapter.remove on the switch)
    // and becomes the fallback's starting offset.
    expect(cloudSpy.mock.calls[1]?.[10]).toBe(4_096);
    expect((adapter as unknown as { remove: ReturnType<typeof vi.fn> }).remove)
      .not.toHaveBeenCalled();
  });

  it("falls back to one fresh cloud attempt when the taken-over LAN transfer fails (S2)", async () => {
    const lanBytes = bytes("lan payload");
    const client = new OneDriveClient(async () => "token");
    const adapter = { remove: vi.fn().mockResolvedValue(undefined) } as never;
    const failing: LanContentSource = {
      downloadFile: vi.fn(async () => ({ bytes: lanBytes, sha256: "" })),
      downloadFileToPath: vi.fn(async () => {
        throw new Error("LAN transfer stalled");
      }),
      getRouteType: async () => "host",
    };
    let acquireCalls = 0;
    const acquire = vi.fn(async () => {
      acquireCalls += 1;
      return acquireCalls === 1 ? failing : null;
    });
    client.setLanSourceProvider({ acquire, stop: vi.fn() });
    client.setLanAcceleration({ enabled: true, thresholdBytes: 0 });
    let cloudCalls = 0;
    const controls: Array<DownloadSwitchControl | undefined> = [];
    vi.spyOn(client, "downloadFileToPath").mockImplementation(
      ((...args: unknown[]) => {
        cloudCalls += 1;
        const control = args[9] as DownloadSwitchControl | undefined;
        controls.push(control);
        if (cloudCalls > 1) {
          return Promise.resolve({ size: lanBytes.byteLength, hash: "cloud-hash" });
        }
        const progress = args[8] as (done: number, total: number) => void;
        control?.setTier("downloadUrl", true);
        progress(Math.floor(lanBytes.byteLength * 0.2), lanBytes.byteLength);
        return new Promise((_resolve, reject) => {
          control?.signal.addEventListener("abort", () => reject(
            Object.assign(new Error("AbortError"), { name: "AbortError" }),
          ), { once: true });
        });
      }) as never,
    );

    vi.useFakeTimers();
    try {
      const pending = client.downloadFileToPathWithLan(
        "vault",
        "big.bin",
        "tmp/big.part",
        adapter,
        undefined,
        undefined,
        lanBytes.byteLength,
        undefined,
        undefined,
        hint(lanBytes.byteLength),
      );
      await vi.advanceTimersByTimeAsync(2_000);
      const result = await pending;
      expect(result.hash).toBe("cloud-hash");
      expect(cloudCalls).toBe(2);
      // The retry must not carry a control: no second take-over for one file.
      expect(controls[1]).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not resume a stale temp prefix when a take-over cancelled the cloud before any byte landed", async () => {
    const client = new OneDriveClient(async () => "token");
    let onDisk = 4_096;
    const adapter = {
      stat: vi.fn(async () => onDisk > 0
        ? { type: "file", size: onDisk, ctime: 0, mtime: 0 }
        : null),
      writeBinary: vi.fn(async () => undefined),
      appendBinary: vi.fn(async () => undefined),
      remove: vi.fn(async () => {
        onDisk = 0;
      }),
    } as never;
    const failing: LanContentSource = {
      downloadFile: vi.fn(async () => ({ bytes: bytes("x"), sha256: "" })),
      downloadFileToPath: vi.fn(async () => {
        // The LAN writer never reaches its first write in this attempt.
        throw new Error("LAN sha256 mismatch");
      }),
      getRouteType: async () => "host",
    };
    client.setLanSourceProvider({
      acquire: vi.fn(async () => failing),
      stop: vi.fn(),
    });
    client.setLanAcceleration({ enabled: true, thresholdBytes: 0 });
    let cloudCalls = 0;
    const resumedFrom: Array<number | undefined> = [];
    vi.spyOn(client, "downloadFileToPath").mockImplementation(
      ((...args: unknown[]) => {
        cloudCalls += 1;
        resumedFrom.push(args[10] as number | undefined);
        if (cloudCalls > 1) {
          return Promise.resolve({ size: 8_192, hash: "cloud-hash" });
        }
        const control = args[9] as DownloadSwitchControl;
        control.setTier("downloadUrl", true);
        // No bytes are written before the take-over abort. The old 4 KiB file
        // is a leftover from an earlier call, not this download's prefix.
        return new Promise((_resolve, reject) => {
          control.signal.addEventListener("abort", () => reject(
            Object.assign(new Error("AbortError"), { name: "AbortError" }),
          ), { once: true });
        });
      }) as never,
    );

    const result = await client.downloadFileToPathWithLan(
      "vault",
      "big.bin",
      "tmp/big.part",
      adapter,
      undefined,
      undefined,
      8_192,
      undefined,
      undefined,
      hint(8_192),
    );

    expect(result.hash).toBe("cloud-hash");
    expect(cloudCalls).toBe(2);
    expect(resumedFrom).toEqual([0, 0]);
  });
});
