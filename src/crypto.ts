import { yieldToHost } from "./obsidian-compat";

/** Platform-neutral content hashes: WebCrypto SHA-256 and QuickXorHash for
 *  exact in-memory bytes, plus the incremental `StreamingSha256` for byte
 *  streams that must be hashed while they flow instead of held whole. */
const SHA256_WEB_CRYPTO_MAX_BYTES = 2 * 1024 * 1024;
const SHA256_ASYNC_CHUNK_BYTES = 256 * 1024;
const SHA256_ASYNC_YIELD_BUDGET_MS = 8;

/**
 * SHA-256 for exact in-memory bytes. Small payloads keep the WebCrypto fast
 * path; payloads over 2 MiB are hashed with the incremental StreamingSha256 in
 * 256 KiB chunks, yielding to the host every 8 ms. A 20 MiB WebCrypto digest
 * measured ~175 ms inside the Obsidian renderer and produced a >50 ms long
 * task; the chunked path keeps output byte-for-byte identical while letting
 * the host paint and handle input.
 */
export async function sha256Hex(
  content: ArrayBuffer,
  yieldHost: () => Promise<void> = yieldToHost,
): Promise<string> {
  if (content.byteLength <= SHA256_WEB_CRYPTO_MAX_BYTES) {
    const hashBuffer = await crypto.subtle.digest("SHA-256", content);
    const bytes = new Uint8Array(hashBuffer);
    let hex = "";
    for (let index = 0; index < bytes.length; index++) {
      hex += bytes[index].toString(16).padStart(2, "0");
    }
    return hex;
  }
  const hasher = new StreamingSha256();
  const input = new Uint8Array(content);
  let lastYieldAt = performance.now();
  for (let offset = 0; offset < input.length; offset += SHA256_ASYNC_CHUNK_BYTES) {
    hasher.update(input.subarray(
      offset,
      Math.min(offset + SHA256_ASYNC_CHUNK_BYTES, input.length),
    ));
    const now = performance.now();
    if (now - lastYieldAt >= SHA256_ASYNC_YIELD_BUDGET_MS) {
      await yieldHost();
      lastYieldAt = performance.now();
    }
  }
  return hasher.digestHex();
}

/**
 * OneDrive-compatible QuickXorHash for exact in-memory bytes.
 *
 * This is a fast, non-cryptographic content fingerprint. Callers may use a
 * mismatch to prove bytes differ, but must not treat a match as SHA-256-grade
 * equality without an independently version-bound content anchor.
 *
 * The hot loop is unrolled eight bytes at a time. Eight input bytes advance
 * the 11-bit write cursor by exactly 88 bits, and 88 is a multiple of 8, so
 * every group starts at bit offset 0 and lands on the same eight
 * (byteOffset, bitOffset) pairs — the per-byte shift/mask arithmetic and the
 * `% output.length` in the carry write drop out of the loop. The tail keeps the
 * straightforward per-byte form. Output is byte-for-byte identical; that is
 * guarded by `tests/crypto.test.ts`, which compares this against a reference
 * implementation around every block boundary. Measured 2.4× on a 4.7 MiB file
 * inside the Obsidian host (69 → 168 MiB/s), which matters because QuickXor is
 * the single largest cost of a cold first scan on mobile.
 */
export function quickXorHashBase64(content: ArrayBuffer): string {
  const steps = quickXorHashSteps(content);
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
  }
}

const QUICK_XOR_CHUNK_BYTES = 256 * 1024;
const QUICK_XOR_YIELD_BUDGET_MS = 8;

/**
 * Host-yielding QuickXor for large buffers scanned or compared on the UI
 * thread. Same byte-for-byte output as {@link quickXorHashBase64}; yields to
 * the host every 8 ms across 256 KiB checkpoints so a 20+ MiB scan does not
 * freeze Obsidian in one long task.
 */
export async function quickXorHashBase64Async(
  content: ArrayBuffer,
  yieldHost: () => Promise<void> = yieldToHost,
): Promise<string> {
  const steps = quickXorHashSteps(content);
  let lastYieldAt = performance.now();
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
    const now = performance.now();
    if (now - lastYieldAt >= QUICK_XOR_YIELD_BUDGET_MS) {
      await yieldHost();
      lastYieldAt = performance.now();
    }
  }
}

function* quickXorHashSteps(content: ArrayBuffer): Generator<void, string, void> {
  const input = new Uint8Array(content);
  const output = new Uint8Array(20);
  const bitWidth = output.length * 8;
  const wrap = (offset: number): number =>
    offset >= output.length ? offset - output.length : offset;
  const length = input.length;
  let shift = 0;
  let index = 0;
  let nextCheckpoint = QUICK_XOR_CHUNK_BYTES;

  for (; index + 8 <= length; index += 8) {
    const byte0 = input[index];
    const byte1 = input[index + 1];
    const byte2 = input[index + 2];
    const byte3 = input[index + 3];
    const byte4 = input[index + 4];
    const byte5 = input[index + 5];
    const byte6 = input[index + 6];
    const byte7 = input[index + 7];
    const cursor = shift >> 3;
    // Bit offsets at this group's eight positions are 0, 3, 6, 1, 4, 7, 2, 5
    // and the byte cursor advances by 0, 1, 2, 4, 5, 6, 8, 9.
    output[cursor] ^= byte0;
    output[wrap(cursor + 1)] ^= (byte1 << 3) & 0xff;
    output[wrap(cursor + 2)] ^= byte1 >> 5;
    output[wrap(cursor + 2)] ^= (byte2 << 6) & 0xff;
    output[wrap(cursor + 3)] ^= byte2 >> 2;
    output[wrap(cursor + 4)] ^= (byte3 << 1) & 0xff;
    output[wrap(cursor + 5)] ^= byte3 >> 7;
    output[wrap(cursor + 5)] ^= (byte4 << 4) & 0xff;
    output[wrap(cursor + 6)] ^= byte4 >> 4;
    output[wrap(cursor + 6)] ^= (byte5 << 7) & 0xff;
    output[wrap(cursor + 7)] ^= byte5 >> 1;
    output[wrap(cursor + 8)] ^= (byte6 << 2) & 0xff;
    output[wrap(cursor + 9)] ^= byte6 >> 6;
    output[wrap(cursor + 9)] ^= (byte7 << 5) & 0xff;
    output[wrap(cursor + 10)] ^= byte7 >> 3;
    shift += 88;
    if (shift >= bitWidth) shift -= bitWidth;
    if (index + 8 >= nextCheckpoint) {
      yield;
      nextCheckpoint += QUICK_XOR_CHUNK_BYTES;
    }
  }

  for (; index < length; index += 1) {
    const byte = input[index];
    const byteOffset = shift >> 3;
    const bitOffset = shift & 7;
    output[byteOffset] ^= (byte << bitOffset) & 0xff;
    if (bitOffset !== 0) {
      output[wrap(byteOffset + 1)] ^= byte >> (8 - bitOffset);
    }
    shift += 11;
    if (shift >= bitWidth) shift -= bitWidth;
  }

  const byteLength = BigInt(input.byteLength);
  for (let offset = 0; offset < 8; offset += 1) {
    output[12 + offset] ^= Number((byteLength >> BigInt(offset * 8)) & 0xffn);
  }

  let binary = "";
  for (const byte of output) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * Split a byte count's bit length into the two big-endian 32-bit words the
 * SHA-256 padding stores (high word first). Exported for the boundary test:
 * a stream of 2^32 bits (512 MiB) is the first size where the low word alone
 * stops being enough.
 */
export function sha256BitLengthWords(totalBytes: number): [number, number] {
  const totalBitLength = totalBytes * 8;
  return [Math.floor(totalBitLength / 0x1_0000_0000), totalBitLength >>> 0];
}

/**
 * Incremental SHA-256 over a byte stream.
 *
 * Why a hand-written hasher exists at all: mobile downloads write bytes to disk
 * as they arrive (`.part` streaming) and the LAN receiver streams into 1 MiB
 * partitions, so the digest must be computed while the payload flows. WebCrypto
 * can only digest a complete buffer, which for a 100 MB file would mean a
 * second full copy in memory — exactly what the mobile path must avoid.
 *
 * Throughput is a functional requirement, not vanity: both callers hash the
 * same bytes their transfer is blocked on, so this loop's speed is a floor
 * under the achieved transfer rate. The pre-2026-11-21 shape measured
 * 41.9 MiB/s on a 94.7 MiB file (2.2 s of hashing per file per side); the shape
 * below measures 81.2 MiB/s (1.94x, 1.14 s) on the same file.
 * The shape is chosen for that:
 *   - one 16-word rolling schedule reused across blocks: a fresh 64-word array
 *     per 64-byte block cost 4x more, dominated by allocation;
 *   - the first 16 rounds read the message words and compress in the same pass,
 *     so each scheduled word is written once instead of load-then-reread;
 *   - rotation is inlined as shift expressions rather than a helper call, which
 *     keeps the hot loop monomorphic.
 *
 * Correctness is pinned byte-for-byte against WebCrypto across block, padding
 * and chunking boundaries in `tests/streaming-sha256.test.ts`.
 * `digestHex` finalizes the state (single-shot), which is how both callers use it.
 */
export class StreamingSha256 {
  /** Typed array, not a plain array: the hot loop indexes this 64 times per
   *  block, and a plain array of numeric literals pays a per-read element-kind
   *  check. Measured inside the full shape change (1.94x overall). */
  private static readonly K = new Int32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5,
    0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
    0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
    0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
    0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
    0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5,
    0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
    0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);

  private h0 = 0x6a09e667;
  private h1 = 0xbb67ae85;
  private h2 = 0x3c6ef372;
  private h3 = 0xa54ff53a;
  private h4 = 0x510e527f;
  private h5 = 0x9b05688c;
  private h6 = 0x1f83d9ab;
  private h7 = 0x5be0cd19;
  private pending = new Uint8Array(64);
  private pendingLength = 0;
  private totalBytes = 0;
  /** One rolling message schedule for the whole stream; index `t & 15`. */
  private readonly schedule = new Int32Array(16);

  update(chunk: Uint8Array): void {
    let offset = 0;
    this.totalBytes += chunk.length;
    if (this.pendingLength > 0) {
      const take = Math.min(64 - this.pendingLength, chunk.length);
      this.pending.set(chunk.subarray(0, take), this.pendingLength);
      this.pendingLength += take;
      offset += take;
      if (this.pendingLength === 64) {
        this.processBlock(this.pending, 0);
        this.pendingLength = 0;
      }
    }
    while (offset + 64 <= chunk.length) {
      this.processBlock(chunk, offset);
      offset += 64;
    }
    if (offset < chunk.length) {
      this.pending.set(chunk.subarray(offset), 0);
      this.pendingLength = chunk.length - offset;
    }
  }

  digestHex(): string {
    const finalBlock = new Uint8Array(128);
    if (this.pendingLength > 0) {
      finalBlock.set(this.pending.subarray(0, this.pendingLength), 0);
    }
    finalBlock[this.pendingLength] = 0x80;
    const needsTwoBlocks = this.pendingLength >= 56;
    const lengthOffset = needsTwoBlocks ? 120 : 56;
    // SHA-256 pads with the message length in bits as one 64-bit big-endian
    // value. Writing only the low word silently hashes the wrong length for
    // streams of 2^32 bits (512 MiB) and larger.
    const [hi, lo] = sha256BitLengthWords(this.totalBytes);
    finalBlock[lengthOffset] = (hi >>> 24) & 0xff;
    finalBlock[lengthOffset + 1] = (hi >>> 16) & 0xff;
    finalBlock[lengthOffset + 2] = (hi >>> 8) & 0xff;
    finalBlock[lengthOffset + 3] = hi & 0xff;
    finalBlock[lengthOffset + 4] = (lo >>> 24) & 0xff;
    finalBlock[lengthOffset + 5] = (lo >>> 16) & 0xff;
    finalBlock[lengthOffset + 6] = (lo >>> 8) & 0xff;
    finalBlock[lengthOffset + 7] = lo & 0xff;
    this.processBlock(finalBlock, 0);
    if (needsTwoBlocks) {
      this.processBlock(finalBlock, 64);
    }
    const bytes = new Uint8Array(32);
    const words = [this.h0, this.h1, this.h2, this.h3, this.h4, this.h5, this.h6, this.h7];
    for (let i = 0; i < 8; i++) {
      bytes[i * 4] = (words[i] >>> 24) & 0xff;
      bytes[i * 4 + 1] = (words[i] >>> 16) & 0xff;
      bytes[i * 4 + 2] = (words[i] >>> 8) & 0xff;
      bytes[i * 4 + 3] = words[i] & 0xff;
    }
    let hex = "";
    for (let i = 0; i < bytes.length; i++) {
      hex += bytes[i].toString(16).padStart(2, "0");
    }
    return hex;
  }

  private processBlock(block: Uint8Array, offset: number): void {
    const w = this.schedule;
    const k = StreamingSha256.K;
    let a = this.h0;
    let b = this.h1;
    let c = this.h2;
    let d = this.h3;
    let e = this.h4;
    let f = this.h5;
    let g = this.h6;
    let h = this.h7;

    // Rounds 0–15 read the block straight into the schedule and compress it in
    // the same pass; keeping the two loops identical in the hot path was slower
    // because every word was written and then re-read from the array.
    for (let t = 0; t < 16; t += 1) {
      const i = offset + t * 4;
      const word = ((block[i] << 24)
        | (block[i + 1] << 16)
        | (block[i + 2] << 8)
        | block[i + 3]) | 0;
      w[t] = word;
      const s1 = ((e >>> 6) | (e << 26))
        ^ ((e >>> 11) | (e << 21))
        ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + k[t] + word) | 0;
      const s0 = ((a >>> 2) | (a << 30))
        ^ ((a >>> 13) | (a << 19))
        ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }

    // Rounds 16–63 reuse the 16 slots: `t & 15` is the word leaving the
    // window, so the schedule needs no 64-word array and no zero fill.
    for (let t = 16; t < 64; t += 1) {
      const w15 = w[(t - 15) & 15];
      const w2 = w[(t - 2) & 15];
      const s0 = ((w15 >>> 7) | (w15 << 25))
        ^ ((w15 >>> 18) | (w15 << 14))
        ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15))
        ^ ((w2 >>> 19) | (w2 << 13))
        ^ (w2 >>> 10);
      const word = (w[t & 15] + s0 + w[(t - 7) & 15] + s1) | 0;
      w[t & 15] = word;
      const rs1 = ((e >>> 6) | (e << 26))
        ^ ((e >>> 11) | (e << 21))
        ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + rs1 + ch + k[t] + word) | 0;
      const rs0 = ((a >>> 2) | (a << 30))
        ^ ((a >>> 13) | (a << 19))
        ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (rs0 + maj) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }

    this.h0 = (this.h0 + a) | 0;
    this.h1 = (this.h1 + b) | 0;
    this.h2 = (this.h2 + c) | 0;
    this.h3 = (this.h3 + d) | 0;
    this.h4 = (this.h4 + e) | 0;
    this.h5 = (this.h5 + f) | 0;
    this.h6 = (this.h6 + g) | 0;
    this.h7 = (this.h7 + h) | 0;
  }
}
