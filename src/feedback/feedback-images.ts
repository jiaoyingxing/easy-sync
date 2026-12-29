/**
 * Feedback screenshot intake: format/size checks and (only when needed)
 * downscaling to stay inside Graph's simple-attachment budget.
 *
 * Images that already fit the 2 MB per-file budget are sent byte-for-byte.
 * Larger photos/screenshots are redrawn on a canvas and encoded as JPEG until
 * they fit; if the environment cannot decode or encode an image, the caller
 * gets a typed error and keeps the rest of the feedback intact.
 */

export const FEEDBACK_MAX_SCREENSHOTS = 3;
const FEEDBACK_MAX_IMAGE_BYTES = 2 * 1024 * 1024;

const SUPPORTED_IMAGE_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
]);

type FeedbackImageErrorKind = "unsupported" | "tooLarge" | "decode";

export class FeedbackImageError extends Error {
  constructor(
    public readonly kind: FeedbackImageErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "FeedbackImageError";
  }
}

export interface FeedbackImageAttachment {
  readonly name: string;
  readonly mime: string;
  readonly bytes: Uint8Array;
}

/** Detect the MIME type from the File type or fall back to its extension
 *  (some mobile pickers provide an empty File.type). */
export function inferFeedbackImageMime(file: {
  readonly name: string;
  readonly type?: string;
}): string {
  const declared = (file.type ?? "").toLowerCase();
  if (declared) return declared === "image/jpg" ? "image/jpeg" : declared;
  const lower = file.name.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  return "";
}

export function isSupportedFeedbackImageMime(mime: string): boolean {
  return SUPPORTED_IMAGE_TYPES.has(mime.toLowerCase());
}

/** Human-readable size used in screenshot chips. */
export function formatFeedbackBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

interface DecodedImage {
  readonly source: CanvasImageSource;
  readonly width: number;
  readonly height: number;
  close(): void;
}

async function decodeImage(file: File): Promise<DecodedImage> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        close: () => bitmap.close(),
      };
    } catch {
      // Fall through to the HTMLImageElement path below.
    }
  }
  if (typeof URL === "undefined" || typeof Image === "undefined") {
    throw new FeedbackImageError("decode", "image decoding is unavailable");
  }
  const url = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error("image load failed"));
      element.src = url;
    });
    return {
      source: image,
      width: image.naturalWidth || image.width,
      height: image.naturalHeight || image.height,
      close: () => URL.revokeObjectURL(url),
    };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw new FeedbackImageError(
      "decode",
      error instanceof Error ? error.message : "image decoding failed",
    );
  }
}

function canvasToJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Uint8Array | null> {
  return new Promise((resolve) => {
    if (typeof canvas.toBlob !== "function") {
      resolve(null);
      return;
    }
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          resolve(null);
          return;
        }
        void blob.arrayBuffer().then(
          (buffer) => resolve(new Uint8Array(buffer)),
          () => resolve(null),
        );
      },
      "image/jpeg",
      quality,
    );
  });
}

async function compressImage(file: File): Promise<Uint8Array> {
  if (typeof activeDocument === "undefined") {
    throw new FeedbackImageError("decode", "canvas is unavailable");
  }
  const decoded = await decodeImage(file);
  try {
    if (decoded.width <= 0 || decoded.height <= 0) {
      throw new FeedbackImageError("decode", "image has no dimensions");
    }
    const canvas = activeDocument.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) {
      throw new FeedbackImageError("decode", "canvas 2d context is unavailable");
    }
    let scale = 1;
    let quality = 0.86;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      canvas.width = Math.max(1, Math.round(decoded.width * scale));
      canvas.height = Math.max(1, Math.round(decoded.height * scale));
      // JPEG has no alpha channel; fill white so transparent screenshots do
      // not turn black before encoding.
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(decoded.source, 0, 0, canvas.width, canvas.height);
      const encoded = await canvasToJpeg(canvas, quality);
      if (!encoded) {
        throw new FeedbackImageError("decode", "image encoding failed");
      }
      if (encoded.byteLength <= FEEDBACK_MAX_IMAGE_BYTES) return encoded;
      if (quality > 0.6) {
        quality = Math.max(0.55, quality - 0.12);
      } else {
        scale *= 0.75;
      }
    }
    throw new FeedbackImageError("tooLarge", "image remains above the size limit after compression");
  } finally {
    decoded.close();
  }
}

/** Read, validate, and (if necessary) compress one picked image. */
export async function prepareFeedbackImage(file: File): Promise<FeedbackImageAttachment> {
  const mime = inferFeedbackImageMime(file);
  if (!isSupportedFeedbackImageMime(mime)) {
    throw new FeedbackImageError("unsupported", `unsupported image type: ${mime || "unknown"}`);
  }
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch (error) {
    throw new FeedbackImageError(
      "decode",
      error instanceof Error ? error.message : "could not read image",
    );
  }
  if (bytes.byteLength <= FEEDBACK_MAX_IMAGE_BYTES) {
    return { name: file.name, mime, bytes };
  }
  const compressed = await compressImage(file);
  const baseName = file.name.replace(/\.[^.]+$/, "");
  return { name: `${baseName || "screenshot"}.jpg`, mime: "image/jpeg", bytes: compressed };
}
