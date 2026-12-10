/**
 * 宿主文件列表的视图级投影（动态导入；不进启动静态闭包）。
 *
 * 两个职责共用同一套挂载与自愈生命周期，因为二者都是「在宿主自己画的行上
 * 补一枚状态图标」的同类视图装饰：
 *
 * 1. **「仅云端」虚拟行**：释放掉本机字节的文件没有 `TFile`，宿主文件列表
 *    不知道它存在。本模块替它造一行，右侧一枚云图标。虚拟文件永不进 Vault，
 *    所以元数据索引、扫描器和其他插件看到的仍是磁盘实况。
 * 2. **同步排除标记**（2026-12-10）：真实行右侧一枚「圆圈斜杠」，表示该行
 *    被设备本地规则排除在同步之外（设置里的「不同步的文件夹」或超过大小
 *    限制的文件）。判定由调用方注入（端口是 `getScopeMark`，规则 owner 在
 *    `LocalScanner.resolveLocalScopeMark`），本模块只负责画、刷新和移除。
 *
 * A released file has no bytes and no `TFile`, so the host's file list does not
 * know it exists. This module gives it a row that looks like any other and
 * carries a cloud icon on the right. Everything here is **view-level only**:
 * the fake file never enters the Vault, so the metadata index, the scanner and
 * every other plugin keep seeing exactly what is on disk.
 *
 * The row is host-native on purpose. A hand-built DOM row would be detached by
 * the virtual scroller on the very next compute pass, and it could not take
 * part in the host's measurement, sorting or selection. The price is that this
 * module depends on undocumented host state, so it is built like the two
 * long-lived decorations in Resojot (the recording bar and the callout menu):
 * one controller per live root, an idempotent attach, a mutation observer that
 * re-attaches after the host rewrites the DOM, and a quiet dispose the moment
 * the root is gone. A single failure uninstalls rather than leaving a
 * half-patched file list.
 *
 * Two field failures on 2026-12-01 shaped the contract below:
 * - installing without projecting leaves an already-rendered list untouched,
 *   so released files stay invisible until some unrelated vault event re-sorts
 *   it (`refresh()` is called by the installer, not only by callers);
 * - the stand-in occupies the same `fileItems[path]` key the host uses to mean
 *   "a row already exists", so a real file that lands later is skipped by the
 *   host's own `onCreate` while the stand-in is removed — leaving the path with
 *   no row at all. The path key is therefore handed back explicitly.
 */

import {
  setIcon,
  setTooltip,
  type App,
  type TAbstractFile,
  type TFile,
  type TFolder,
} from "obsidian";
import type { LocalScopeMark } from "../sync/types";

/** The host row object. Only the fields this module touches are typed. */
interface FileExplorerRow {
  el?: HTMLElement;
  file?: TFile;
  info?: {
    height?: number;
    computed?: boolean;
    hidden?: boolean;
  };
  innerEl?: HTMLElement;
  selfEl?: HTMLElement;
  tagEl?: HTMLElement;
  startRename?: () => void;
  updateTitle?: () => void;
}

interface FileExplorerTree {
  infinityScroll?: {
    rootEl?: { vChildren?: { children?: unknown[] } };
  };
}

/**
 * The host file-explorer view. Exported as an opaque identity so callers can
 * tell whether the handle below is still bound to the live view.
 */
interface FileExplorerView {
  fileItems?: Record<string, FileExplorerRow | undefined>;
  files?: Map<object, TAbstractFile> | WeakMap<object, TAbstractFile>;
  onCreate?: (file: TAbstractFile) => unknown;
  /**
   * Takes the **TFolder object**, not a path string (verified against the live
   * host 2026-12-01: calling it with "" throws `Cannot read properties of
   * undefined (reading 'slice')`).
   */
  getSortedFolderItems?: (folder: TFolder) => unknown[];
  requestSort?: () => void;
  sort?: () => void;
  ready?: boolean;
  sortOrder?: string;
  containerEl?: { isShown?: () => boolean; nodeType?: number };
  tree?: FileExplorerTree;
}

export interface CloudOnlyViewRecord {
  path: string;
  size: number;
  /** Sort timestamp for the row, when the caller knows one. The caller passes
   *  the file's pre-release local mtime, falling back to the cloud mtime; it is
   *  used only to place the row like a real sibling and never shown as a local
   *  fact. Absent reads as 0 (the host's own "unknown" position). */
  mtime?: number;
  /** Pre-release local creation time, for hosts sorting by created time.
   *  Absent falls back to `mtime` (the previous behavior). */
  ctime?: number;
  /**
   * Coarse stage shown by the row's single icon. The list never carries
   * progress: the sidebar sync panel owns every detail. Absent means
   * `"released"` so older callers keep their exact behavior.
   */
  state?: "released" | "downloading" | "missing";
  /** The row's folder is excluded from sync. This changes only the state
   *  text (the icon stays the cloud stage); the explicit fetch/delete actions
   *  still work and the file remains out of sync after a fetch. */
  scopeExcluded?: boolean;
}

/** The three coarse states a released row can be in. */
type CloudOnlyRowState = NonNullable<CloudOnlyViewRecord["state"]>;

interface CloudOnlyFileExplorerOptions {
  app: App;
  /** Current released rows. Read on every projection, never cached here. */
  getRecords: () => readonly CloudOnlyViewRecord[];
  /**
   * A single click on the row. A click never downloads (one stray tap must not
   * start a transfer that could be hundreds of megabytes); the caller decides
   * what this state's click means — the detail card, or the sync panel while a
   * fetch is already running.
   */
  onActivate: (path: string) => void;
  /** Native context menu for a released row. */
  onContextMenu: (path: string, event: MouseEvent) => void;
  /** Localized tooltip/aria label for the row's current state. The object's
   *  name is deliberately NOT part of it: the row title, pointer and
   *  selection already identify the row. */
  getStatusLabel: (
    state: CloudOnlyRowState,
    scopeExcluded?: boolean,
  ) => string;
  /**
   * Optional exclusion badge for **real** rows (the virtual cloud-only rows
   * never receive it). The caller owns the rule and passes the current facts;
   * returning `null` means "show no badge". Read on every projection/refresh,
   * so settings changes are picked up without re-installing.
   */
  getScopeMark?: (
    input: Readonly<{ path: string; folder: boolean; size?: number }>,
  ) => LocalScopeMark | null;
  /** Localized tooltip for an exclusion badge. Required when `getScopeMark`
   *  is provided; the icon is not interactive, so the text is the only way the
   *  reason is spelled out. */
  getScopeMarkLabel?: (mark: LocalScopeMark) => string;
  /** Diagnostics sink; a failure here must never escape into the host. */
  onError?: (stage: string, error: unknown) => void;
}

interface CloudOnlyFileExplorerHandle {
  /** Re-project every installed folder. Safe to call repeatedly. */
  refresh: () => void;
  /** Refresh one real row's exclusion badge after its file changed on disk.
   *  A path without a live row is a no-op (its projection will decorate it). */
  refreshPath: (path: string) => void;
  /**
   * Re-project only while the patched view is still one of the live explorer
   * views. `false` means the host replaced or destroyed the view this handle
   * patched — the caller must uninstall and install again, because every
   * further `refresh()` would talk to a dead instance.
   */
  refreshIfLive: () => boolean;
  /** Restore every patched host method and remove every injected row. */
  uninstall: () => void;
  /** `false` when nothing was patched. */
  installed: boolean;
  /**
   * Why installation did not happen, when it did not:
   * - `"no-view"` — the file explorer is not mounted yet (mobile drawer, a
   *   collapsed sidebar, a slow first paint). Retrying later can succeed.
   * - `"unsupported"` — a view was found but lacks the expected shape. A host
   *   change; retrying will not help.
   */
  unavailable?: "no-view" | "unsupported";
}

const STATUS_CLASS = "easy-sync-cloud-only-status";
/** The exclusion badge's own slot on real rows; never on virtual rows. */
const SCOPE_MARK_CLASS = "easy-sync-scope-mark";
/** Same glyph the sidebar uses for "skipped by configuration". */
const SCOPE_MARK_ICON = "circle-slash-2";
/** Marks a row this module created, so cleanup never touches a real one. */
const ROW_MARKER = "easy-sync-cloud-only-row";
/** One projection pass re-reads the record source once, not once per folder. */
const RECORDS_MEMO_MS = 100;
/**
 * The host rewrites the explorer DOM on scroll (the virtual scroller detaches
 * and re-attaches rows), so the observer runs one cheap identity check per
 * quiet period instead of one per mutation.
 */
const OBSERVER_QUIET_MS = 250;
/** A row that cannot be restored must not turn into a re-sort loop. */
const HEAL_MAX_ATTEMPTS = 3;
const HEAL_BACKOFF_MS = 10_000;

/** One bound view → its installed handle, so a second install cannot double-patch. */
const bindingsByView = new WeakMap<object, CloudOnlyFileExplorerHandle>();

/**
 * Install the projection. Returns a handle whose `installed` flag says whether
 * anything was patched — a host shape change degrades to "feature off", never
 * to a broken file list.
 *
 * Installing projects immediately: on a warm start the host has already drawn
 * the list, and a patch alone changes nothing until something re-sorts it.
 */
export function installCloudOnlyFileExplorer(
  options: CloudOnlyFileExplorerOptions,
): CloudOnlyFileExplorerHandle {
  const found = findFileExplorerView(options.app);
  if (!found) {
    // Not mounted yet. This is the normal mobile-drawer state, not a failure:
    // the caller retries on the next layout change.
    return noopHandle("no-view");
  }
  const view = found;
  if (!hasRequiredShape(view)) {
    return noopHandle("unsupported");
  }
  const bound = bindingsByView.get(view);
  if (bound?.installed) {
    // The same live view was handed to us twice (layout-change races). Patching
    // again would capture our own wrapper as "the original" and make uninstall
    // restore the wrapper instead of the host method.
    bound.refresh();
    return bound;
  }

  const handle = createController(view, options);
  bindingsByView.set(view, handle);
  return handle;
}

/** Locate the host's file explorer view without depending on a class name. */
function findFileExplorerView(app: App): FileExplorerView | null {
  return findFileExplorerViews(app)[0] ?? null;
}

function findFileExplorerViews(app: App): FileExplorerView[] {
  let leaves: Array<{ view?: unknown }> = [];
  try {
    leaves = app.workspace.getLeavesOfType("file-explorer");
  } catch {
    return [];
  }
  const views: FileExplorerView[] = [];
  for (const leaf of leaves) {
    const candidate = leaf.view as FileExplorerView | undefined;
    if (candidate && typeof candidate.getSortedFolderItems === "function") {
      views.push(candidate);
    }
  }
  return views;
}

function noopHandle(
  unavailable: CloudOnlyFileExplorerHandle["unavailable"],
): CloudOnlyFileExplorerHandle {
  return {
    refresh: () => undefined,
    refreshPath: () => undefined,
    refreshIfLive: () => false,
    uninstall: () => undefined,
    installed: false,
    unavailable,
  };
}

function createController(
  view: FileExplorerView,
  options: CloudOnlyFileExplorerOptions,
): CloudOnlyFileExplorerHandle {
  const {
    app,
    getRecords,
    onActivate,
    onContextMenu,
    getStatusLabel,
    onError,
  } = options;
  const explorer = view as Required<
    Pick<FileExplorerView, "fileItems" | "onCreate" | "getSortedFolderItems">
  > & FileExplorerView;

  const originalGetSorted = explorer.getSortedFolderItems.bind(explorer);
  /** Row + stand-in per released path, keyed by path (never by folder). */
  const rowByPath = new Map<string, { row: FileExplorerRow; file: TFile }>();
  /** Exclusion badge per real row. The row identity is the idempotence key:
   *  `decorateRow` runs on every projection and on every refresh. */
  const scopeIconByRow = new WeakMap<
    FileExplorerRow,
    { host: HTMLElement; icon: HTMLElement }
  >();
  /** Every badge element currently in the DOM, so uninstall can remove them
   *  (a WeakMap cannot be enumerated). */
  const scopeIconHosts = new Set<HTMLElement>();
  let uninstalled = false;
  let recordsCache: { at: number; records: readonly CloudOnlyViewRecord[] } | null = null;
  let observer: MutationObserver | null = null;
  let observerTimer: number | null = null;
  let healAttempts = 0;
  let healBlockedUntil = 0;

  const report = (stage: string, error: unknown): void => {
    try {
      onError?.(stage, error);
    } catch {
      // Diagnostics must never be able to break the file list.
    }
  };

  // Never let a throwing record source abort installation: this runs from a
  // layout-ready callback, so an exception here would surface as an unhandled
  // plugin error with no file list to show for it. The last good snapshot (or
  // an empty one) is the correct fallback — the next `refresh()` retries.
  const readRecords = (): readonly CloudOnlyViewRecord[] => {
    const now = Date.now();
    if (recordsCache && now - recordsCache.at < RECORDS_MEMO_MS) {
      return recordsCache.records;
    }
    try {
      const records = getRecords();
      recordsCache = { at: now, records };
      return records;
    } catch (error) {
      report("read-records", error);
      return recordsCache?.records ?? [];
    }
  };

  /** A real file at this path, if the vault index knows one. */
  const readLocalFile = (path: string): TAbstractFile | null => {
    try {
      const found = app.vault.getAbstractFileByPath(path);
      if (!found) return null;
      // Folders carry `path` but no `basename`; the stand-in is always a file.
      return typeof (found as { basename?: unknown }).basename === "string"
        ? found
        : null;
    } catch {
      return null;
    }
  };

  /**
   * Build the fake `TFile` for one released path.
   *
   * Uses the prototype of a real file so any host code that reads a field this
   * module does not know about still finds something shaped correctly. It never
   * enters `vault.fileMap`, so `getAbstractFileByPath` keeps returning null —
   * which is exactly why the row below cannot shadow a real file.
   */
  const makeFakeFile = (
    record: CloudOnlyViewRecord,
    parent: TFolder | null,
  ): TFile | null => {
    const real = findAnyRealFile(app);
    if (!real) return null;
    // `Object.create` is typed `any`; the cast happens once, here, so the rest
    // of the function works on a concrete shape.
    const next: Record<string, unknown> = Object.create(
      Object.getPrototypeOf(real) as object,
    ) as Record<string, unknown>;
    const name = record.path.slice(record.path.lastIndexOf("/") + 1);
    const dot = name.lastIndexOf(".");
    next.path = record.path;
    next.name = name;
    next.basename = dot > 0 ? name.slice(0, dot) : name;
    next.extension = dot > 0 ? name.slice(dot + 1) : "";
    next.vault = app.vault;
    // The host's `onCreate` derives the row's indent from this, so it must be
    // the real folder object when one was supplied.
    next.parent = parent
      ?? app.vault.getAbstractFileByPath(parentOf(record.path));
    // The pre-release local times are the only timestamps that keep the row in
    // the slot it occupied before the release; the release time itself is not
    // a modification time and must never be used as one. Without them the cloud
    // mtime places the row like its cloud version would.
    const mtime = record.mtime ?? 0;
    next.stat = { ctime: record.ctime ?? mtime, mtime, size: record.size };
    next.deleted = false;
    // The object deliberately carries a real file's prototype so every host
    // field lookup resolves, and it never enters the vault. The cast is the
    // documented way to hand such a stand-in to `onCreate`; the plugin's lint
    // rule forbids disabling itself, so the shape is asserted instead.
    if (next instanceof Object) return next as unknown as TFile;
    return null;
  };

  const ensureRow = (
    record: CloudOnlyViewRecord,
    folderOfRecord: TFolder | null,
  ): { row: FileExplorerRow; file: TFile } | null => {
    const existing = rowByPath.get(record.path);
    if (existing) {
      // The record carries the cloud facts; keep the stand-in's stat in step so
      // time-based sort orders stay honest across re-projections.
      existing.file.stat.size = record.size;
      if (record.mtime !== undefined) {
        existing.file.stat.mtime = record.mtime;
        existing.file.stat.ctime = record.ctime ?? record.mtime;
      } else if (record.ctime !== undefined) {
        existing.file.stat.ctime = record.ctime;
      }
      // Belt and braces: a resize or theme change can drop the icon element.
      decorateRow(existing.row, record);
      return existing;
    }
    const fake = makeFakeFile(record, folderOfRecord);
    if (!fake) return null;
    try {
      // Let the host build the row: it owns the row class, the geometry
      // bookkeeping and the measurement pass. Hand-building one from a real
      // row's constructor breaks silently whenever the host changes its
      // signature.
      // The host returns `undefined` from `onCreate` (verified live), so the
      // row must be read back out of `fileItems` either way.
      explorer.onCreate(fake);
      const row = explorer.fileItems[record.path];
      if (!row) return null;
      if (!row.info) {
        // `onCreate` normally creates `info`; without it the virtual scroller
        // reads `undefined.info` and takes the whole list down.
        row.info = { height: 0, computed: false, hidden: false };
      }
      // F2 and the rename entry turn the title into a contenteditable input and
      // then hand the fake file to `fileManager.rename`, which throws from a
      // timeout — leaving the row stuck and the list ignoring edits.
      row.startRename = () => undefined;
      markRow(row);
      decorateRow(row, record);
      const entry = { row, file: fake };
      rowByPath.set(record.path, entry);
      return entry;
    } catch (error) {
      report("create-row", error);
      return null;
    }
  };

  const project = (folderPath: string, folder: TFolder): unknown[] => {
    const items = originalGetSorted(folder);
    if (!Array.isArray(items)) return [];
    // Real rows in this folder carry their exclusion badge before the virtual
    // rows are considered: the badge belongs to the host's own row, and a
    // folder with no released file must still show it.
    decorateScopeRows(items);
    // Only released files whose parent is this exact folder belong here.
    const desired = readRecords().filter(
      (record) => parentOf(record.path) === folderPath,
    );
    if (desired.length === 0) return items;

    const children = (folder as unknown as { children?: unknown }).children;
    const sortable = Array.isArray(children);
    const childList: unknown[] | null = sortable ? (children as unknown[]) : null;
    const pushed: TFile[] = [];
    const appended: unknown[] = [];
    let handedOver = false;
    try {
      for (const record of desired) {
        // A path that still has a real local file must keep exactly its real
        // row. Injecting a second row would duplicate the entry, and the host's
        // `onCreate` guard would then make the real file's own row the loser.
        if (readLocalFile(record.path)) {
          if (removeRowForPath(record.path)) handedOver = true;
          continue;
        }
        // Never put `undefined` into the returned array: the layout engine
        // reads `info` off every entry, and one hole crashes the whole list.
        const entry = ensureRow(record, folder);
        if (!entry) continue;
        if (!sortable) {
          // A host shape without `folder.children` can still be enumerated;
          // the row just cannot be placed by the host's comparator.
          if (!items.includes(entry.row)) appended.push(entry.row);
          continue;
        }
        if (items.includes(entry.row)) continue;
        // Let the host place the row itself: the stand-in joins the folder's
        // children for this synchronous call only, so the host's own comparator
        // (alphabetical by basename, folders first, or the active time order)
        // puts it exactly where a real sibling would be. The children array is
        // restored before returning, so nothing outside this call can observe
        // the stand-in as vault content.
        (childList as unknown[]).push(entry.file);
        pushed.push(entry.file);
      }
      if (!sortable) {
        if (appended.length === 0 && !handedOver) return items;
        return [...items, ...appended];
      }
      if (pushed.length === 0 && !handedOver) return items;
      const reordered = originalGetSorted(folder);
      return Array.isArray(reordered) ? reordered : items;
    } finally {
      for (const file of pushed) {
        const index = (childList as unknown[]).indexOf(file);
        if (index >= 0) (childList as unknown[]).splice(index, 1);
      }
    }
  };

  const patchedGetSorted = function (
    this: FileExplorerView,
    folder: TFolder,
  ): unknown[] {
    try {
      // The host's root folder reports `path === "/"`, while a top-level
      // file's parent is the empty string. Normalizing both to "" is what makes
      // a released file at the vault root project at all (verified live
      // 2026-12-01: without this, every root-level release silently vanished).
      const folderPath = normalizeFolderPath(folder?.path ?? "");
      return project(folderPath, folder);
    } catch (error) {
      report("project", error);
      return originalGetSorted(folder);
    }
  };

  explorer.getSortedFolderItems = patchedGetSorted;

  /**
   * Remove our row for a path and hand the path key back to the host.
   *
   * The host's `onCreate` refuses to build a row when `fileItems[path]` already
   * exists. Our stand-in took that key, so a file that lands later (a completed
   * download, a manual copy) would leave the key occupied while the stand-in is
   * removed — the path ends up with no row at all. Re-creating the host's own
   * row here is what keeps "downloaded" from meaning "vanished".
   */
  const removeRowForPath = (path: string): boolean => {
    const entry = rowByPath.get(path);
    rowByPath.delete(path);
    if (!entry) return false;
    try {
      const el = entry.row.el;
      if (el && el.parentNode) el.parentNode.removeChild(el);
    } catch {
      // A row already detached by a host re-render is the goal state.
    }
    try {
      if (explorer.fileItems[path] === entry.row) delete explorer.fileItems[path];
      const registry = explorer.files as unknown as
        | { delete?: (key: unknown) => unknown }
        | undefined;
      registry?.delete?.(entry.row.el);
    } catch {
      // Registry cleanup is best-effort; the detached element is what matters.
    }
    const real = readLocalFile(path);
    if (!real) return false;
    try {
      if (!explorer.fileItems[path]?.el) {
        // The host builds its own row for the file that is really here now.
        explorer.onCreate(real);
        return true;
      }
    } catch (error) {
      report("handover", error);
    }
    return false;
  };

  /**
   * Re-project after a record change.
   *
   * `sort()` is the only way to place or drop a row, but it re-renders every
   * folder in the tree — and the host already sorts on its own create/delete
   * events, so calling it twice per release also means two visible reflows.
   * A refresh therefore sorts only when something that decides membership or
   * order changed: a record appeared/disappeared, a row is missing, a real
   * file took the path back, or the mtime/size a time-based order reads moved.
   * A row whose coarse stage changed (released → downloading → released) is
   * decorated in place instead (2026-12-02: a 99 MB release fetch re-rendered
   * the whole list twice for an icon change).
   *
   * `forceSort` exists for self-heal: it runs exactly when the host dropped a
   * row we still hold, so re-projecting is the only fix even though the record
   * set did not change.
   */
  const refresh = (forceSort = false): void => {
    if (uninstalled) return;
    recordsCache = null;
    try {
      // Settings can change the exclusion rules without any host re-sort, so
      // the badge pass runs on its own and only touches the rows' icon slot.
      decorateAllScopeRows();
      const records = readRecords();
      const wanted = new Set(records.map((record) => record.path));
      let needsSort = forceSort;
      // A released file whose record is gone (downloaded back, or the record
      // was removed) must lose its row — and, when its bytes are now on disk,
      // give the path back to the host in the same step.
      for (const path of [...rowByPath.keys()]) {
        if (!wanted.has(path)) {
          removeRowForPath(path);
          needsSort = true;
        }
      }
      for (const record of records) {
        const entry = rowByPath.get(record.path);
        // A path that is back on disk belongs to the host's own row. If our
        // stand-in still holds the key, a projection pass hands it over.
        if (readLocalFile(record.path)) {
          if (entry) needsSort = true;
          continue;
        }
        if (!entry) {
          // The row does not exist yet: only a projection pass can build it.
          needsSort = true;
          continue;
        }
        // These are the values the host's own comparators read. A new size
        // alone moves nothing, but it rides along with the record's stat
        // refresh and costs nothing to compare here.
        if (
          entry.file.stat.mtime !== (record.mtime ?? 0)
          || entry.file.stat.ctime !== (record.ctime ?? record.mtime ?? 0)
          || entry.file.stat.size !== record.size
        ) {
          needsSort = true;
        }
      }
      if (needsSort) {
        explorer.sort?.();
      } else {
        for (const record of records) {
          const entry = rowByPath.get(record.path);
          if (entry) decorateRow(entry.row, record);
        }
      }
      ensureObserver();
    } catch (error) {
      report("refresh", error);
    }
  };

  /**
   * One cheap identity check per quiet period: has the host dropped or replaced
   * our row for a path we still hold? The virtual scroller detaches *elements*
   * while scrolling, so element connectivity is not a signal — the
   * `fileItems[path]` key is.
   */
  const heal = (): void => {
    if (uninstalled) return;
    let lost = 0;
    for (const [path, entry] of rowByPath) {
      if (explorer.fileItems[path] !== entry.row) lost += 1;
    }
    if (lost === 0) {
      healAttempts = 0;
      return;
    }
    const now = Date.now();
    if (now < healBlockedUntil) return;
    if (healAttempts >= HEAL_MAX_ATTEMPTS) {
      // Something keeps taking the key without a record change to explain it.
      // Re-sorting again cannot help; wait for a real change instead of
      // spending a layout pass every quiet period.
      healBlockedUntil = now + HEAL_BACKOFF_MS;
      healAttempts = 0;
      return;
    }
    healAttempts += 1;
    // The record set did not change; only a projection pass can rebuild a row
    // the host dropped, so this refresh must sort regardless.
    refresh(true);
  };

  const ensureObserver = (): void => {
    if (observer || typeof MutationObserver !== "function") return;
    const container = view.containerEl;
    if (!container || typeof container.nodeType !== "number") return;
    try {
      observer = new MutationObserver(() => {
        if (observerTimer !== null || uninstalled) return;
        observerTimer = window.setTimeout(() => {
          observerTimer = null;
          heal();
        }, OBSERVER_QUIET_MS);
      });
      observer.observe(container as unknown as Node, {
        childList: true,
        subtree: true,
      });
    } catch (error) {
      observer = null;
      report("observe", error);
    }
  };

  const stopObserver = (): void => {
    if (observerTimer !== null) {
      window.clearTimeout(observerTimer);
      observerTimer = null;
    }
    try {
      observer?.disconnect();
    } catch {
      // A disconnected observer is the goal state.
    }
    observer = null;
  };

  const uninstall = (): void => {
    if (uninstalled) return;
    uninstalled = true;
    stopObserver();
    try {
      for (const path of [...rowByPath.keys()]) {
        removeRowForPath(path);
      }
      // Badges live on the host's own rows, so restoring the list means
      // removing every element we added (the rows themselves stay untouched).
      for (const icon of [...scopeIconHosts]) {
        try {
          icon.remove();
        } catch {
          // Detached is the goal state.
        }
      }
      scopeIconHosts.clear();
      // Restore the captured original rather than deleting the property: on
      // this host `getSortedFolderItems` is an own instance method, so a
      // `delete` would leave the file list with no way to enumerate items at
      // all. Restoring the bound original is correct for both shapes.
      explorer.getSortedFolderItems = originalGetSorted;
      explorer.requestSort?.();
    } catch (error) {
      report("uninstall", error);
    }
    bindingsByView.delete(view);
  };

  const decorateRow = (row: FileExplorerRow, record: CloudOnlyViewRecord): void => {
    // The icon goes into the host's right-hand slot, immediately BEFORE its own
    // extension tag, as a normal inline-flex sibling. Absolute positioning was
    // wrong here: the host already puts a tag (pdf / m4a / xlsx) at the right
    // edge, so an absolutely-positioned icon landed on top of it.
    //
    // `selfEl` is the stable element (the host rewrites `innerEl` and `tagEl`
    // text on every render, so anything appended to them is erased); appending
    // to `selfEl` while ordering it before `tagEl` keeps the row height at the
    // value the host measured, because both are inline-flex siblings with the
    // same line box.
    const host = row.selfEl ?? row.el;
    if (!host) return;
    let icon = host.querySelector<HTMLElement>(`.${STATUS_CLASS}`);
    if (!icon) {
      icon = host.createSpan({
        cls: STATUS_CLASS,
        attr: { "aria-label": "cloud-only" },
      });
      // Keep the icon to the LEFT of the host's extension tag.
      const tag = row.tagEl;
      if (tag && tag.parentNode === host) host.insertBefore(icon, tag);
      else host.appendChild(icon);
    }
    // The row's single icon carries the coarse stage; the label spells it out
    // for hover and screen readers. Details (bytes, queue position, the failure
    // cause) belong to the sidebar sync panel, never to this list.
    const rowState: CloudOnlyRowState = record.state ?? "released";
    const iconId = rowState === "downloading"
      ? "download"
      : rowState === "missing"
        ? "cloud-off"
        : "cloud";
    // The host's icon helper, not a text glyph: it inherits the current theme
    // and matches every other icon in the app.
    setIcon(icon, iconId);
    icon.toggleClass("is-downloading", rowState === "downloading");
    icon.toggleClass("is-missing", rowState === "missing");
    const label = getStatusLabel(rowState, record.scopeExcluded === true);
    // State only, no file name: the row title, pointer and selection already
    // identify the object; repeating the name in every icon tooltip is noise.
    // The host's own title tooltip remains the place for a truncated name;
    // long-name hosts are checked separately (2026-12-10 UI review).
    const tooltip = label;
    icon.setAttribute("data-path", record.path);
    icon.setAttribute("aria-label", tooltip);
    setTooltip(icon, tooltip);

    // `decorateRow` runs on EVERY projection, and this row is reused across
    // host re-renders. `onclick` / `ondblclick` / `oncontextmenu` assignments
    // overwrite, but `addEventListener` accumulates: without this guard each
    // re-sort stacked another capture-phase click handler on the same element,
    // so one click opened as many detail cards as the list had been rendered
    // (field report 2026-12-01: "点一次就出现N多个").
    //
    // The marker lives on the element, not on the row object, because the host
    // can rebuild `selfEl` under us — in that case the new element has no
    // marker and must be bound again.
    if (host.dataset.easySyncCloudOnlyBound === "1") return;
    host.dataset.easySyncCloudOnlyBound = "1";

    // A release is not a delete: the row is the file's only remaining presence
    // on this device, so every interaction must lead somewhere honest.
    //
    // A single click must never create an empty tab. The host's own click
    // handler tries to open the file (the fake TFile has no bytes on disk),
    // which produced a blank tab — the exact opposite of "the file is still
    // here, it just lives in the cloud". The caller routes by the live stage:
    // the detail card normally, the sync panel while a fetch is already running.
    const activate = (event: Event): void => {
      event.preventDefault();
      event.stopPropagation();
      onActivate(record.path);
    };
    icon.onclick = activate;
    // Capture phase on the row: the host's handler is bound on `selfEl` and
    // registered before this one, so a bubble-phase listener would lose the
    // race. Capturing here stops it before the tab is created.
    host.addEventListener("click", activate, true);

    // Double click is deliberately NOT a download gesture (2026-12-04: a
    // double tap is too close to a stray gesture and could start a transfer of
    // hundreds of megabytes). The explicit entries are the row's context menu
    // and the command palette. The event is still kept away from the host: the
    // stand-in file has no bytes on disk, so a host-side double click could
    // open an empty tab.
    host.ondblclick = (event) => {
      event.preventDefault();
      event.stopPropagation();
    };
    host.oncontextmenu = (event) => {
      event.preventDefault();
      event.stopPropagation();
      onContextMenu(record.path, event);
    };
  };

  /**
   * The real vault entry behind a host row plus the row's path. Virtual
   * cloud-only rows have no entry (the fake file never enters the vault), so
   * they never reach the exclusion badge.
   */
  const rowScopeFacts = (
    row: FileExplorerRow,
    fallbackPath?: string,
  ): { path: string; entry: TAbstractFile } | null => {
    const path = row.file?.path ?? row.selfEl?.dataset?.path ?? fallbackPath;
    if (!path) return null;
    let entry: TAbstractFile | null = null;
    try {
      entry = app.vault.getAbstractFileByPath(path);
    } catch {
      entry = null;
    }
    return entry ? { path, entry } : null;
  };

  const removeScopeIcon = (row: FileExplorerRow): void => {
    const entry = scopeIconByRow.get(row);
    if (!entry) return;
    scopeIconByRow.delete(row);
    scopeIconHosts.delete(entry.icon);
    try {
      entry.icon.remove();
    } catch {
      // Already detached by a host re-render is the goal state.
    }
  };

  /**
   * Add, update or remove one real row's exclusion badge.
   *
   * Idempotent by row identity: the same host row is handed to us on every
   * projection pass, and the badge must not stack. The row shell can be
   * rebuilt under us (`selfEl` replaced), so the tracked element is compared
   * against the current shell and re-created when it changed.
   */
  const decorateScopeRow = (
    row: FileExplorerRow,
    fallbackPath?: string,
  ): void => {
    const getScopeMark = options.getScopeMark;
    const getScopeMarkLabel = options.getScopeMarkLabel;
    if (!getScopeMark || !getScopeMarkLabel) {
      removeScopeIcon(row);
      return;
    }
    const host = row.selfEl ?? row.el;
    const facts = rowScopeFacts(row, fallbackPath);
    if (!host || !facts) {
      removeScopeIcon(row);
      return;
    }
    const folder = Array.isArray(
      (facts.entry as unknown as { children?: unknown }).children,
    );
    const rawSize = folder
      ? undefined
      : (facts.entry as unknown as { stat?: { size?: unknown } }).stat?.size;
    const mark = getScopeMark({
      path: facts.path,
      folder,
      size: typeof rawSize === "number" ? rawSize : undefined,
    });
    if (!mark) {
      removeScopeIcon(row);
      return;
    }
    const label = getScopeMarkLabel(mark);
    // Reason only: the row title already carries the name.
    const tooltip = label;
    let current = scopeIconByRow.get(row);
    if (current && current.host !== host) {
      // The host rebuilt the row shell; the old badge went with the old DOM.
      removeScopeIcon(row);
      current = undefined;
    }
    let icon = current?.icon;
    if (!icon) {
      icon = host.createSpan({ cls: SCOPE_MARK_CLASS });
      // Same slot as the cloud-only icon: a normal inline-flex sibling before
      // the host's extension tag, so the measured row height does not change.
      const tag = row.tagEl;
      if (tag && tag.parentNode === host) host.insertBefore(icon, tag);
      else host.appendChild(icon);
      scopeIconHosts.add(icon);
      scopeIconByRow.set(row, { host, icon });
    }
    setIcon(icon, SCOPE_MARK_ICON);
    icon.toggleClass("is-oversized", mark === "oversized-file");
    icon.setAttribute("data-path", facts.path);
    icon.setAttribute("aria-label", tooltip);
    setTooltip(icon, tooltip);
  };

  const decorateScopeRows = (rows: readonly unknown[]): void => {
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      try {
        decorateScopeRow(row);
      } catch (error) {
        report("scope-mark", error);
      }
    }
  };

  /** Refresh every real row, mounted or not. Cheap enough per projection:
   *  `fileItems` is the host's own index and the decision is one vault lookup. */
  const decorateAllScopeRows = (): void => {
    const items = explorer.fileItems;
    if (!items) return;
    for (const [path, row] of Object.entries(items)) {
      if (!row) continue;
      try {
        decorateScopeRow(row, path);
      } catch (error) {
        report("scope-mark", error);
      }
    }
  };

  const refreshPath = (path: string): void => {
    if (uninstalled) return;
    const row = explorer.fileItems?.[path];
    if (!row) return;
    try {
      decorateScopeRow(row, path);
    } catch (error) {
      report("scope-mark", error);
    }
  };

  const markRow = (row: FileExplorerRow): void => {
    if (row.el) row.el.dataset.easySyncCloudOnly = ROW_MARKER;
  };

  const handle: CloudOnlyFileExplorerHandle = {
    refresh,
    refreshPath,
    refreshIfLive: () => {
      if (uninstalled) return false;
      if (!findFileExplorerViews(app).includes(view)) return false;
      refresh();
      return true;
    },
    uninstall,
    installed: true,
  };
  // Cold start: the list may already be drawn. Patching alone changes nothing
  // until the host re-sorts, which on a quiet vault can be minutes away.
  refresh();
  return handle;
}

/**
 * Structural feature detection. Any missing piece disables the feature rather
 * than risking a half-patched list: these are undocumented internals and they
 * have changed between host versions.
 */
function hasRequiredShape(view: FileExplorerView): boolean {
  // Deliberately no probe call: the real method takes a TFolder and throws on
  // anything else, so calling it during detection would disable the feature on
  // a perfectly good host. Shape checks only.
  return typeof view.getSortedFolderItems === "function"
    && typeof view.onCreate === "function"
    && typeof view.fileItems === "object"
    && view.fileItems !== null
    && typeof view.sort === "function";
}

function findAnyRealFile(app: App): TFile | null {
  const files = app.vault.getFiles();
  return files.length > 0 ? files[0] : null;
}

function parentOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

/** The host's root folder spells its path `"/"`; top-level files' parent is
 *  `""`. Both mean "the vault root". */
function normalizeFolderPath(path: string): string {
  const trimmed = path.replace(/^\/+|\/+$/g, "");
  return trimmed === "/" ? "" : trimmed;
}
