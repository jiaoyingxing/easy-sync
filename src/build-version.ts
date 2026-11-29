/**
 * The version baked into this bundle by `scripts/build-bundle.mjs`.
 *
 * A vault can end up holding a `main.js` from one install and a `manifest.json`
 * from another (2026-10-13 field report: a store-installed 1.5.0 bundle ran
 * under a 1.5.7 version label). The report can only expose that split if the
 * code knows its own generation, so the build injects it.
 *
 * Builds that do not inject it (unit tests, ad-hoc esbuild runs) must degrade
 * to null instead of throwing: the report then says 不可用 rather than guessing.
 */
declare const __EASY_SYNC_BUILD_VERSION__: string | undefined;
declare const __EASY_SYNC_BUILD_STAMP__: string | undefined;

export function readBakedBuildVersion(): string | null {
  const baked = typeof __EASY_SYNC_BUILD_VERSION__ === "string"
    ? __EASY_SYNC_BUILD_VERSION__
    : undefined;
  const trimmed = baked?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

/** One bundle's baked build stamp (`easy-sync-build:v1:<orderMs>:<version>`).
 *
 *  Same manifest version does not mean the same build: a dev build and an
 *  official release can both say 1.7.3 while holding different bytes. The
 *  stamp gives those two builds an order without trusting device clocks. */
export interface EasySyncBuildStampV1 {
  /** Build ordering value (epoch ms) frozen at build time. */
  orderMs: number;
  /** package.json version that produced this bundle. */
  version: string;
  /** Exact matched literal, for diagnostics. */
  raw: string;
}

const BUILD_STAMP_PATTERN =
  /easy-sync-build:v1:(\d{1,15}):([0-9A-Za-z.+-]+)/;

/** Extract the first stamp from arbitrary bundle text (local or remote
 *  `main.js`). Never executes the text; malformed or absent stamps return
 *  null so the caller falls back to the user. */
export function parseEasySyncBuildStamp(
  text: string,
): EasySyncBuildStampV1 | null {
  const match = BUILD_STAMP_PATTERN.exec(text);
  if (!match) return null;
  const orderMs = Number(match[1]);
  if (!Number.isSafeInteger(orderMs) || orderMs < 0) return null;
  return {
    orderMs,
    version: match[2],
    raw: match[0],
  };
}

/** The stamp of the code currently running (diagnostics/logging only). */
export function readBakedBuildStamp(): EasySyncBuildStampV1 | null {
  const baked = typeof __EASY_SYNC_BUILD_STAMP__ === "string"
    ? __EASY_SYNC_BUILD_STAMP__
    : undefined;
  const trimmed = baked?.trim();
  return trimmed ? parseEasySyncBuildStamp(trimmed) : null;
}

/** Positive when `left` is the newer build; 0 when the stamps are equal. */
export function compareEasySyncBuildStamps(
  left: EasySyncBuildStampV1,
  right: EasySyncBuildStampV1,
): number {
  if (left.orderMs !== right.orderMs) return left.orderMs - right.orderMs;
  // The version is normally equal here (version differences are decided
  // before stamps); this only keeps a deterministic answer for mixed inputs.
  return left.version === right.version
    ? 0
    : (left.version > right.version ? 1 : -1);
}
