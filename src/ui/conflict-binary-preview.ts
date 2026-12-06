/**
 * Cloud-thumbnail preview for non-document conflicts.
 *
 * A non-document conflict has no line diff. The first version of this preview
 * adds only the provider's cloud thumbnail on demand: images pair the local
 * image with the cloud thumbnail, PDF/Office/video show the cloud thumbnail
 * alone, and formats without a usable thumbnail keep the existing
 * "binary file" notice. The original file is never downloaded here.
 *
 * Two image sides use two columns only while both keep a readable width and
 * height; below either floor they stack at full width. This keeps portrait
 * phone images from being squeezed into half-width cells.
 *
 * Thumbnail bytes live in the plugin runtime directory (already excluded from
 * sync); the caller owns their cleanup.
 */
import type { App, DataAdapter } from "obsidian";

type Translate = (
  key: string,
  params?: Record<string, string | number>,
) => string;

type BinaryPreviewKind = "image" | "audio" | "video" | "none";

const IMAGE_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico", "svg",
]);
const AUDIO_EXTENSIONS = new Set([
  "mp3", "m4a", "wav", "ogg", "flac", "aac", "opus",
]);
const VIDEO_EXTENSIONS = new Set([
  "mp4", "mov", "webm", "m4v", "ogv",
]);
/** Formats that are binary even when the local scanner has no fact (remote-only
 *  conflict). Keeping them out of the text path prevents a full download just
 *  to discover invalid UTF-8. */
const DOCUMENT_EXTENSIONS = new Set([
  "pdf", "doc", "docx", "ppt", "pptx", "xls", "xlsx", "odt", "ods", "odp",
  "zip", "rar", "7z", "tar", "gz", "bz2", "xz",
]);

function extensionOf(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

export function binaryPreviewKind(path: string): BinaryPreviewKind {
  const extension = extensionOf(path);
  if (IMAGE_EXTENSIONS.has(extension)) return "image";
  if (AUDIO_EXTENSIONS.has(extension)) return "audio";
  if (VIDEO_EXTENSIONS.has(extension)) return "video";
  return "none";
}

/** True when a remote-only conflict can be handled as binary without a local
 *  scanner fact. Known text extensions stay on the text path. */
export function isBinaryLikePath(path: string): boolean {
  const extension = extensionOf(path);
  return binaryPreviewKind(path) !== "none"
    || DOCUMENT_EXTENSIONS.has(extension);
}

/** Two columns are only useful when each side keeps a readable width and
 *  height. Below either floor, stack the images at full width instead: a
 *  half-width phone cell makes both portrait and landscape previews too small. */
const MIN_TWO_COLUMN_IMAGE_WIDTH = 180;
const MIN_TWO_COLUMN_IMAGE_HEIGHT = 120;

export function shouldStackPreview(
  width: number,
  gap: number,
  aspects: readonly number[],
): boolean {
  if (!(width > 0)) return false;
  const columnWidth = (width - gap) / 2;
  if (columnWidth < MIN_TWO_COLUMN_IMAGE_WIDTH) return true;
  return aspects.some((aspect) =>
    aspect > 0 && columnWidth / aspect < MIN_TWO_COLUMN_IMAGE_HEIGHT
  );
}

const ILLEGAL_FILENAME_CHARS = new Set('\\/:*?"<>|');

/** Keep Windows/POSIX-illegal and control characters out of the temp name. */
function sanitizeFileNamePart(value: string): string {
  let safe = "";
  for (const char of value) {
    const code = char.charCodeAt(0);
    safe += code < 0x20 || code === 0x7f || ILLEGAL_FILENAME_CHARS.has(char)
      ? "_"
      : char;
  }
  return safe;
}

/** Safe filename for a temp copy; keeps the extension so the OS picks the app. */
export function conflictPreviewTempName(path: string, label: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  const extension = dot > 0 ? base.slice(dot) : "";
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const safeStem = sanitizeFileNamePart(stem).slice(0, 80) || "file";
  const safeExtension = sanitizeFileNamePart(extension);
  return `${safeStem} (${label})${safeExtension}`;
}

function thumbnailExtension(contentType: string): string {
  const type = contentType.toLowerCase();
  if (type.includes("png")) return ".png";
  if (type.includes("webp")) return ".webp";
  if (type.includes("gif")) return ".gif";
  if (type.includes("bmp")) return ".bmp";
  if (type.includes("svg")) return ".svg";
  return ".jpg";
}

/** Thumbnail file name. The original extension is replaced because the bytes
 *  are the provider's rendered image, not the original document. */
export function conflictThumbnailTempName(
  path: string,
  contentType: string,
): string {
  const base = conflictPreviewTempName(path, "cloud-thumb");
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return `${stem}${thumbnailExtension(contentType)}`;
}

/** Provider-rendered thumbnail bytes; never the original file. */
export interface ConflictThumbnail {
  bytes: ArrayBuffer;
  contentType: string;
}

interface ConflictPreviewInput {
  app: App;
  t: Translate;
  tmpDir: string;
  path: string;
  /** The local side exists. */
  localExists: boolean;
  /** Render the local side only for images; PDF/Office/video are cloud-only. */
  localImage: boolean;
  thumbnail?: ConflictThumbnail;
  onWarn?: (message: string, error?: unknown) => void;
}

interface ConflictPreviewResult {
  /** Temp files the caller must remove when the modal closes. */
  tempFiles: string[];
  /** True when at least one preview side was rendered. */
  previewed: boolean;
}

async function ensurePreviewDirectory(
  adapter: DataAdapter,
  tmpDir: string,
  onWarn?: (message: string, error?: unknown) => void,
): Promise<string> {
  const directory = `${tmpDir}/conflict-preview`;
  try {
    await adapter.mkdir(directory);
  } catch {
    // Already exists (or the adapter created it recursively); writing below
    // remains the real test.
  }
  // Best-effort pruning of previews left by an earlier session. The current
  // modal's files are tracked and removed on close; a crash can leave these.
  try {
    const listing = await adapter.list(directory);
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const file of listing.files) {
      const stat = await adapter.stat(file);
      if (stat && stat.mtime < cutoff) await adapter.remove(file);
    }
  } catch (error) {
    onWarn?.("conflict preview cleanup failed", error);
  }
  return directory;
}

async function writeThumbnail(
  input: ConflictPreviewInput,
  thumbnail: ConflictThumbnail,
): Promise<string | null> {
  const adapter = input.app.vault.adapter;
  try {
    const directory = await ensurePreviewDirectory(adapter, input.tmpDir, input.onWarn);
    const name = conflictThumbnailTempName(input.path, thumbnail.contentType);
    const unique = Math.random().toString(36).slice(2, 8);
    const tempPath = `${directory}/${Date.now()}-${unique}-${name}`;
    await adapter.writeBinary(tempPath, thumbnail.bytes);
    return tempPath;
  } catch (error) {
    input.onWarn?.("conflict preview temp write failed", error);
    return null;
  }
}

function addImageSide(
  grid: HTMLElement,
  label: string,
  url: string,
): HTMLImageElement {
  const side = grid.createDiv("easy-sync-binary-preview-side");
  side.createDiv("easy-sync-binary-preview-label").setText(label);
  const image = side.createEl("img", {
    cls: "easy-sync-binary-preview-media",
  });
  image.alt = "";
  image.src = url;
  return image;
}

function waitForImage(image: HTMLImageElement): Promise<void> {
  if (image.complete) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      image.removeEventListener("load", done);
      image.removeEventListener("error", done);
      resolve();
    };
    image.addEventListener("load", done);
    image.addEventListener("error", done);
  });
}

function applyAspectAwareLayout(
  grid: HTMLElement,
  images: readonly HTMLImageElement[],
): void {
  const aspects = images
    .map((image) =>
      image.naturalWidth > 0 && image.naturalHeight > 0
        ? image.naturalWidth / image.naturalHeight
        : 0
    )
    .filter((aspect) => aspect > 0);
  if (aspects.length === 0) return;
  const gap = Number.parseFloat(getComputedStyle(grid).columnGap) || 0;
  grid.classList.toggle(
    "is-stacked",
    shouldStackPreview(grid.clientWidth, gap, aspects),
  );
}

export async function renderConflictPreview(
  container: HTMLElement,
  input: ConflictPreviewInput,
): Promise<ConflictPreviewResult> {
  const tempFiles: string[] = [];
  let thumbnailPath: string | null = null;
  if (input.thumbnail) {
    thumbnailPath = await writeThumbnail(input, input.thumbnail);
    if (thumbnailPath) tempFiles.push(thumbnailPath);
  }

  const localSide = input.localExists && input.localImage;
  if (!localSide && !thumbnailPath) return { tempFiles, previewed: false };

  const adapter = input.app.vault.adapter;
  const section = container.createDiv("easy-sync-binary-preview");
  const grid = section.createDiv("easy-sync-binary-preview-grid");
  if (localSide !== Boolean(thumbnailPath)) grid.addClass("is-single");
  const images: HTMLImageElement[] = [];
  if (localSide) {
    images.push(addImageSide(
      grid,
      input.t("conflictDetail.localLabel"),
      adapter.getResourcePath(input.path),
    ));
  }
  if (thumbnailPath) {
    images.push(addImageSide(
      grid,
      input.t("conflictDetail.remoteLabel"),
      adapter.getResourcePath(thumbnailPath),
    ));
  }
  if (images.length === 2) {
    await Promise.all(images.map(waitForImage));
    applyAspectAwareLayout(grid, images);
  }
  return { tempFiles, previewed: true };
}
