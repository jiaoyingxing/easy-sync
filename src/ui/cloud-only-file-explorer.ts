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
  TFile,
  type App,
  type TAbstractFile,
} from "obsidian";
import type { LocalScopeMark } from "../sync/types";

/** The host row object. Only the fields this module touches are typed. */
interface FileExplorerRow {
  el?: HTMLElement;
  file?: TFile;
  collapseEl?: HTMLElement;
  collapsed?: boolean;
  setCollapsed?: (collapsed: boolean) => void;
  vChildren?: FileExplorerContainer;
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

/**
 * The host's per-folder child list ("vChildren"). Every folder — and the root —
 * receives its rendered rows through `setChildren`, which is the one place the
 * host hands an ordered array to the tree. Nothing that decides *order* runs
 * here, which is exactly why the projection hooks this instead of the sorter
 * (`getSortedFolderItems`): sorting plugins own the sorter and must keep
 * owning it.
 */
interface FileExplorerContainer {
  owner?: {
    view?: FileExplorerView;
    file?: { path?: string };
  } | null;
  children: unknown[];
  setChildren?: (rows: unknown[]) => void;
  addChild?: (row: unknown) => void;
}

/**
 * One projected row: the host-built row, the stand-in file it renders, and the
 * sibling the projector placed it after (used only to undo a third party's DOM
 * reorder). `prevRow` stays null when the row sorts first in its folder.
 */
interface ProjectedRow {
  row: FileExplorerRow;
  file: TFile;
  prevRow: FileExplorerRow | null;
}

/** One folder the host does not render on its own (empty on disk). */
interface ProjectedFolderRow {
  path: string;
  /** The object handed to the host's `onCreate`: the real `TFolder` when the
   *  vault still has it, the folder-shaped stand-in otherwise. */
  file: TAbstractFile;
  row: FileExplorerRow;
  container: FileExplorerContainer;
  /**
   * The row is the host's own row for a real vault folder (built at load or
   * after `createFolder`). Such a row must keep its `fileItems` entry: the host
   * sorts, renders and refreshes folder children only for folder rows it can
   * find there. Only a stand-in for a folder the vault no longer has is kept
   * out of that index.
   */
  hostOwned: boolean;
}

/** Native row handlers saved while a released real folder is plugin-owned. */
interface HostFolderTakeover {
  selfEl: HTMLElement;
  click: unknown;
  contextMenu: unknown;
  startRename: PropertyDescriptor | undefined;
  blockDrag: ((event: Event) => void) | undefined;
}

/**
 * The minimal folder shape the projector reads. The host passes a real
 * `TFolder`, but everything here only needs its path and children, so the
 * declaration stays structural (and avoids a `TFolder` cast at each call site).
 */
interface FolderLike {
  path: string;
  children: unknown[];
}

interface FileExplorerTree {
  infinityScroll?: {
    rootEl?: { el?: unknown; vChildren?: FileExplorerContainer };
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
  getSortedFolderItems?: (folder: FolderLike) => unknown[];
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
  /** Why the row is outside the sync scope. Folder exclusion wins over the
   *  size ceiling; the icon stays the cloud stage, and explicit fetch/delete
   *  still work. */
  scopeExclusion?: "folder" | "size";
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
  /**
   * A drag gesture started on a released file row. The projection already
   * cancelled the drag; the caller owns the one-line hint. Optional so the
   * projection keeps working without a notice sink.
   */
  onReleasedFileDragBlocked?: (path: string) => void;
  /** A rename gesture reached a released file row; same one-line hint. */
  onReleasedRenameBlocked?: (path: string) => void;
  /** A drag or rename gesture reached a wholly released real folder row. */
  onReleasedFolderMutationBlocked?: (path: string) => void;
  /** Localized tooltip/aria label for the row's current state. The object's
   *  name is deliberately NOT part of it: the row title, pointer and
   *  selection already identify the row. */
  getStatusLabel: (
    state: CloudOnlyRowState,
    scopeExclusion?: "folder" | "size",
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
  /**
   * Optional mark for a real **folder** row whose whole file subtree is
   * released (derived by the caller from the release records). Shares the
   * exclusion badge's slot; an exclusion mark wins when both apply.
   */
  getFolderReleaseMark?: (path: string) => { label: string } | null;
  /** Diagnostics sink; a failure here must never escape into the host. */
  onError?: (stage: string, error: unknown) => void;
  /**
   * Folders whose whole file subtree is released. A released folder that still
   * exists in the vault keeps its host-built row in the host index so the host
   * keeps rendering/refreshing it, but while the mark holds the projection
   * takes over that row's gestures (plugin-only menu, no native delete/rename/
   * drag) and restores the native handlers when the mark clears. A released
   * folder the vault no longer has (a shell that could not be rebuilt) gets a
   * stand-in row. Read on every projection; absent means no folder projection.
   */
  getReleasedFolders?: () => ReadonlyMap<string, number>;
  /** Native context menu for a projected folder row. */
  onFolderContextMenu?: (path: string, event: MouseEvent) => void;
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
/** Name comparison used only by the local fallback ordering (same rules the
 *  host applies for `alphabetical`). */
const NAME_COLLATOR = new Intl.Collator(undefined, {
  sensitivity: "base",
  numeric: true,
});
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
 * The container patch is installed once per container *prototype*, not per view:
 * the host builds one class shared by every folder list. Controllers are keyed
 * by view, so a pop-out window or a rebuilt sidebar gets exactly one projection.
 */
interface InstalledProjection extends CloudOnlyFileExplorerHandle {
  /** Called by the container wrapper after the host handed rows to the tree. */
  inject: (container: FileExplorerContainer) => void;
  /** Diagnostics sink shared with the wrapper, so wrapper failures are logged. */
  report: (stage: string, error: unknown) => void;
}

interface ContainerBinding {
  app: App;
  proto: object;
  original: (this: FileExplorerContainer, rows: unknown[]) => void;
  wrapper: (this: FileExplorerContainer, rows: unknown[]) => void;
  controllers: Map<FileExplorerView, InstalledProjection>;
}

const bindingsByProto = new WeakMap<object, ContainerBinding>();

/** The root container of a live view, when the host shape is the expected one. */
function rootContainerOf(view: FileExplorerView): FileExplorerContainer | null {
  const container = view.tree?.infinityScroll?.rootEl?.vChildren;
  if (!container) return null;
  return typeof container.setChildren === "function" && Array.isArray(container.children)
    ? container
    : null;
}

/**
 * The view a container belongs to: folder containers carry it on `owner.view`,
 * the root container is matched against each live view's own root container.
 */
function resolveOwnerView(
  app: App,
  container: FileExplorerContainer,
): FileExplorerView | null {
  const ownerView = container.owner?.view;
  if (ownerView) return ownerView;
  let leaves: Array<{ view?: unknown }> = [];
  try {
    leaves = app.workspace.getLeavesOfType("file-explorer");
  } catch {
    return null;
  }
  for (const leaf of leaves) {
    const candidate = leaf.view as FileExplorerView | undefined;
    if (candidate && rootContainerOf(candidate) === container) return candidate;
  }
  return null;
}

/**
 * Install the one composable wrapper this module needs.
 *
 * It sits on the *hand-off* the host performs (`setChildren`), not on the sorter
 * (`getSortedFolderItems`), because every sorting plugin owns the sorter and
 * composes there; a projection that also owned it would either be shadowed or
 * hand a fake row to a comparator that assumes vault membership.
 */
function bindingFor(app: App, container: FileExplorerContainer): ContainerBinding {
  const proto = Object.getPrototypeOf(container) as object;
  const known = bindingsByProto.get(proto);
  if (known) return known;
  const original = (container as { setChildren: (rows: unknown[]) => void })
    .setChildren;
  const binding: ContainerBinding = {
    app,
    proto,
    original,
    wrapper: () => undefined,
    controllers: new Map(),
  };
  binding.wrapper = function (this: FileExplorerContainer, rows: unknown[]): void {
    // The host's own hand-off runs untouched: whatever order the sorter chain
    // produced lands in the tree exactly as before.
    original.call(this, rows);
    let view: FileExplorerView | null = null;
    try {
      view = resolveOwnerView(app, this);
    } catch {
      view = null;
    }
    const projection = view ? binding.controllers.get(view) : undefined;
    if (!projection) return;
    try {
      projection.inject(this);
    } catch (error) {
      projection.report("inject", error);
    }
  };
  (proto as { setChildren?: unknown }).setChildren = binding.wrapper;
  bindingsByProto.set(proto, binding);
  return binding;
}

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
    // The same live view was handed to us twice (layout-change races). A second
    // install would register a second controller for the same view.
    bound.refresh();
    return bound;
  }
  const container = rootContainerOf(view);
  if (!container) return noopHandle("unsupported");

  const binding = bindingFor(options.app, container);
  const projection = createController(view, binding, options);
  binding.controllers.set(view, projection);
  bindingsByView.set(view, projection);
  // Cold start: the list may already be drawn. The container already holds the
  // host's rows, so project into them once; `refresh()` sorts when a row is
  // missing, which is what makes the row appear without waiting for the next
  // unrelated vault event. Registration happens first so the sort this triggers
  // finds its controller.
  projection.refresh();
  return projection;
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
  binding: ContainerBinding,
  options: CloudOnlyFileExplorerOptions,
): InstalledProjection {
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

  /** Row + stand-in per released path, keyed by path (never by folder). */
  const rowByPath = new Map<string, ProjectedRow>();
  /** Exclusion badge per real row. The row identity is the idempotence key:
   *  `decorateRow` runs on every projection and on every refresh. */
  const scopeIconByRow = new WeakMap<
    FileExplorerRow,
    { host: HTMLElement; icon: HTMLElement }
  >();
  /** Every badge element currently in the DOM, so uninstall can remove them
   *  (a WeakMap cannot be enumerated). */
  const scopeIconHosts = new Set<HTMLElement>();
  /** Capture drag guards on virtual released file rows, one per row object. */
  const releasedFileDragGuards = new WeakMap<
    FileExplorerRow,
    { host: HTMLElement; handler: (event: Event) => void }
  >();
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
    parent: FolderLike | null,
  ): TFile | null => {
    const real = findAnyRealFile(app);
    // An empty vault has no real file to borrow a prototype from, but released
    // rows must still render (all user files released + reload, or a restored
    // session on an empty vault). Fall back to the host's own `TFile.prototype`
    // so the stand-in keeps the same class identity and host field lookups.
    const prototype: object = ((real
      ? Object.getPrototypeOf(real)
      : null) as object | null) ?? TFile.prototype;
    // `Object.create` is typed `any`; the cast happens once, here, so the rest
    // of the function works on a concrete shape.
    const next: Record<string, unknown> = Object.create(
      prototype,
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
    // field lookup resolves, and it never enters the vault. The runtime check
    // proves that prototype chain before narrowing to TFile.
    if (next instanceof TFile) return next;
    return null;
  };

  const ensureRow = (
    record: CloudOnlyViewRecord,
    folderOfRecord: FolderLike | null,
  ): ProjectedRow | null => {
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
      // timeout — leaving the row stuck and the list ignoring edits. Leave
      // host rename mode cleanly and say why nothing was renamed.
      row.startRename = () => {
        try {
          (view as unknown as { exitRename?: () => void }).exitRename?.();
        } catch (error) {
          report("cancel-released-file-rename", error);
        }
        try {
          options.onReleasedRenameBlocked?.(record.path);
        } catch (error) {
          report("released-file-rename-notice", error);
        }
      };
      markRow(row);
      decorateRow(row, record);
      const entry: ProjectedRow = { row, file: fake, prevRow: null };
      rowByPath.set(record.path, entry);
      // The tree holds this row from here on. The host's own path→row index must
      // not contain a file that does not exist on disk: other plugins iterate it
      // and assume vault membership. The probe re-registers it for one call.
      releasePathKey(entry);
      return entry;
    } catch (error) {
      report("create-row", error);
      return null;
    }
  };

  /*
   * Folder rows.
   *
   * A fully released folder is empty on disk, and the host renders it like any
   * other folder as long as its own row is in `fileItems`: `sort()` walks that
   * index, refreshes each folder row's children, and `getSortedFolderItems()`
   * drops every child without a row. The one thing this projection therefore
   * must not do is take a real folder's row out of that index — doing so hid
   * the folder and froze its child list until the whole view was rebuilt
   * (2026-12-14 field report: the folder vanished the moment its download
   * landed, and after a folder-wide release its rows never came back; both
   * appeared only after closing and reopening the file list).
   *
   * The stand-in path below is kept for a released folder the vault does not
   * have (the delete fallback could not rebuild its shell): that row borrows a
   * real folder's prototype, stays out of `fileItems`, and has its child
   * container pre-rendered through the same `setChildren` hand-off every real
   * folder uses.
   */
  const folderRowByPath = new Map<string, ProjectedFolderRow>();
  /**
   * Native handlers of a real released folder row while the projection owns
   * its gestures. Keyed by the host row object: the map dies with the row.
   */
  const hostFolderTakeovers = new WeakMap<FileExplorerRow, HostFolderTakeover>();

  const readReleasedFolders = (): ReadonlyMap<string, number> => {
    try {
      return options.getReleasedFolders?.() ?? new Map();
    } catch (error) {
      report("released-folders", error);
      return new Map();
    }
  };

  /** The real vault folder at this path, when the vault still knows one. */
  const readVaultFolder = (path: string): TAbstractFile | null => {
    try {
      const found = app.vault.getAbstractFileByPath(path);
      if (!found) return null;
      return Array.isArray((found as { children?: unknown }).children)
        ? found
        : null;
    } catch {
      return null;
    }
  };

  const makeFakeFolder = (
    path: string,
    parent: FolderLike | null,
  ): TAbstractFile | null => {
    const root = app.vault.getRoot?.() ?? null;
    if (!root) return null;
    const next: Record<string, unknown> = Object.create(
      Object.getPrototypeOf(root) as object,
    ) as Record<string, unknown>;
    const name = path.slice(path.lastIndexOf("/") + 1);
    next.path = path;
    next.name = name;
    next.children = [];
    next.vault = app.vault;
    next.parent = parent ?? app.vault.getAbstractFileByPath(parentOf(path));
    next.deleted = false;
    return next as unknown as TAbstractFile;
  };

  const restoreHostFolderTakeover = (row: FileExplorerRow): void => {
    const saved = hostFolderTakeovers.get(row);
    if (!saved) return;
    hostFolderTakeovers.delete(row);
    if (saved.blockDrag && typeof saved.selfEl.removeEventListener === "function") {
      try {
        saved.selfEl.removeEventListener("dragstart", saved.blockDrag, true);
      } catch (error) {
        report("restore-folder-drag", error);
      }
    }
    const shell = saved.selfEl as unknown as {
      onclick: unknown;
      oncontextmenu: unknown;
      draggable?: boolean;
    };
    try {
      shell.onclick = saved.click;
      shell.oncontextmenu = saved.contextMenu;
      // The host's drag manager turns this back on when it renders the row;
      // restoring native ownership must leave the row draggable again.
      shell.draggable = true;
    } catch (error) {
      report("restore-folder-gestures", error);
    }
    try {
      if (saved.startRename) {
        Object.defineProperty(row, "startRename", saved.startRename);
      } else {
        delete (row as { startRename?: unknown }).startRename;
      }
    } catch (error) {
      report("restore-folder-rename", error);
    }
  };

  /**
   * Own a real fully released folder row's gestures without taking its index
   * entry. The host keeps rendering and refreshing the row, while right click/
   * long press gets the plugin's small released-folder menu instead of the
   * native one (which includes rename/delete/new-note and other actions that
   * make no sense without local bytes). Title clicks only expand/collapse.
   * Rename and drag are refused with the shared hint: drag stays native long
   * enough to raise `dragstart`, where the capture guard cancels it before the
   * host moves anything. `dropFolderRow` restores every handler when the folder
   * stops being fully released.
   */
  const takeOverReleasedHostFolder = (path: string, row: FileExplorerRow): void => {
    const selfEl = row.selfEl;
    if (!selfEl) return;
    const saved = hostFolderTakeovers.get(row);
    if (saved?.selfEl === selfEl) return;
    if (saved) restoreHostFolderTakeover(row);
    const shell = selfEl as unknown as {
      onclick: unknown;
      oncontextmenu: unknown;
      draggable?: boolean;
    };
    const blockDrag = (event: Event): void => {
      event.preventDefault();
      event.stopImmediatePropagation();
      try {
        options.onReleasedFolderMutationBlocked?.(path);
      } catch (error) {
        report("released-folder-drag-notice", error);
      }
    };
    const takeover: HostFolderTakeover = {
      selfEl,
      click: shell.onclick,
      contextMenu: shell.oncontextmenu,
      startRename: Object.getOwnPropertyDescriptor(row, "startRename"),
      blockDrag: undefined,
    };
    hostFolderTakeovers.set(row, takeover);
    try {
      row.startRename = () => {
        // The host marks the row as being renamed and pushes its rename key
        // scope before calling this method. Leave that state cleanly instead
        // of pretending to start a rename that never completes.
        try {
          (view as unknown as { exitRename?: () => void }).exitRename?.();
        } catch (error) {
          report("cancel-folder-rename", error);
        }
        try {
          options.onReleasedFolderMutationBlocked?.(path);
        } catch (error) {
          report("released-folder-rename-notice", error);
        }
      };
      shell.onclick = (event: MouseEvent): void => {
        const collapse = row.collapseEl;
        const target = event.target as Node | null;
        if (
          collapse
          && target
          && (target === collapse
            || (typeof collapse.contains === "function" && collapse.contains(target)))
        ) {
          // The host's own arrow listener already toggled this click.
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        if (typeof row.setCollapsed === "function") {
          row.setCollapsed(!row.collapsed);
        } else {
          row.collapsed = !row.collapsed;
          row.el?.toggleClass("is-collapsed", row.collapsed);
        }
      };
      shell.oncontextmenu = (event: MouseEvent): void => {
        event.preventDefault();
        event.stopPropagation();
        try {
          options.onFolderContextMenu?.(path, event);
        } catch (error) {
          report("folder-menu", error);
        }
      };
      if (typeof selfEl.addEventListener === "function") {
        selfEl.addEventListener("dragstart", blockDrag, true);
        takeover.blockDrag = blockDrag;
      }
      // Keep the host's draggable row so a real pointer gesture reaches the
      // capture guard above and explains why it was refused. The guard cancels
      // the drag before the host can move the folder or show a drag result.
      shell.draggable = true;
    } catch (error) {
      restoreHostFolderTakeover(row);
      report("take-over-folder-gestures", error);
    }
  };

  const insertFolderRow = (
    target: FileExplorerContainer,
    entry: ProjectedFolderRow,
  ): void => {
    const rows = target.children;
    const name = entry.file.name ?? "";
    let index = rows.length;
    for (let i = 0; i < rows.length; i += 1) {
      const sibling = (rows[i] as FileExplorerRow | undefined)?.file;
      if (!sibling || !isFolderFile(sibling)) {
        index = i;
        break;
      }
    }
    for (let i = 0; i < index; i += 1) {
      const sibling = (rows[i] as FileExplorerRow | undefined)?.file as
        | { name?: string; children?: unknown }
        | undefined;
      if (!sibling || !Array.isArray(sibling.children)) continue;
      if (NAME_COLLATOR.compare(sibling.name ?? "", name) > 0) {
        index = i;
        break;
      }
    }
    insertAt(
      target,
      { row: entry.row, prevRow: null },
      index,
    );
  };

  const dropFolderRow = (path: string): boolean => {
    const entry = folderRowByPath.get(path);
    if (!entry) return false;
    folderRowByPath.delete(path);
    if (entry.hostOwned) {
      restoreHostFolderTakeover(entry.row);
      // A host-owned row stays only while both the host index and the vault
      // still point at the exact objects this entry described. After the host
      // deletes a folder and shell recovery creates a new TFolder at the same
      // path, `fileItems[path]` is a new row for a new object: the cached old
      // row is a ghost and must leave instead of being handed back.
      const realFolder = readVaultFolder(path);
      if (
        realFolder !== null
        && entry.file === realFolder
        && explorer.fileItems[path] === entry.row
      ) {
        return false;
      }
    }
    try {
      entry.row.el?.remove();
    } catch {
      // Already detached is the goal state.
    }
    const index = entry.container.children.indexOf(entry.row);
    if (index >= 0) entry.container.children.splice(index, 1);
    try {
      if (explorer.fileItems[path] === entry.row) {
        delete explorer.fileItems[path];
      }
      if (entry.hostOwned) {
        (explorer.files as unknown as { delete?: (key: unknown) => unknown } | undefined)
          ?.delete?.(entry.row.el);
      }
    } catch {
      // A stale key only costs a lookup.
    }
    return true;
  };

  const ensureFolderRow = (
    path: string,
    target: FileExplorerContainer,
  ): ProjectedFolderRow | null => {
    const realFolder = readVaultFolder(path);
    const existing = folderRowByPath.get(path);
    if (existing) {
      if (existing.hostOwned) {
        // The cached row is usable only while it is still both the host's
        // indexed row and the current vault folder. After delete + shell
        // recovery both are new objects at the same path; keeping the old row
        // rendered the deleted folder next to the live one (F67).
        const live = realFolder !== null
          && existing.file === realFolder
          && explorer.fileItems[path] === existing.row;
        if (live) {
          takeOverReleasedHostFolder(path, existing.row);
          if (!target.children.includes(existing.row)) {
            insertFolderRow(target, existing);
            existing.container = target;
          }
          return existing;
        }
        dropFolderRow(path);
      } else if (realFolder) {
        // The folder landed on disk after the stand-in was built (the delete
        // fallback restored the shell, or another writer recreated it). From
        // here the host's own row is authoritative; keeping both would render
        // the same folder twice.
        dropFolderRow(path);
      } else {
        if (!target.children.includes(existing.row)) {
          insertFolderRow(target, existing);
          existing.container = target;
        }
        return existing;
      }
    }
    const ownerFile = target.owner?.file ?? null;
    const ownerChildren = (ownerFile as { children?: unknown } | null)?.children;
    const parent = Array.isArray(ownerChildren)
      ? ownerFile as unknown as FolderLike
      : folderOf(target);
    const folder = realFolder ?? makeFakeFolder(path, parent);
    if (!folder) return null;
    const hostOwned = realFolder !== null;
    try {
      // The host builds the row: it owns the row class, the geometry
      // bookkeeping and the measurement pass. For a real folder this also
      // re-registers a row whose index entry an older projection removed.
      explorer.onCreate(folder);
      const row = explorer.fileItems[path];
      if (!row) return null;
      if (!row.info) {
        // Without `info` the virtual scroller reads `undefined.info`.
        row.info = { height: 0, computed: false, hidden: false };
      }
      if (hostOwned) {
        // Keep the host row in its index (it is what renders and refreshes the
        // folder), but own its gestures while the whole subtree is released.
        takeOverReleasedHostFolder(path, row);
      } else {
        // A stand-in has no vault object behind it, so the gestures that would
        // reach the vault (rename, the row's own context menu) are replaced for
        // the folder menu.
        row.startRename = () => {
          try {
            (view as unknown as { exitRename?: () => void }).exitRename?.();
          } catch (error) {
            report("cancel-folder-rename", error);
          }
          try {
            options.onReleasedFolderMutationBlocked?.(path);
          } catch (error) {
            report("released-folder-rename-notice", error);
          }
        };
        const toggle = (event: MouseEvent): void => {
          event.preventDefault();
          event.stopPropagation();
          if (typeof row.setCollapsed === "function") {
            row.setCollapsed(!row.collapsed);
          } else {
            row.collapsed = !row.collapsed;
            row.el?.toggleClass("is-collapsed", row.collapsed);
          }
        };
        if (row.selfEl) {
          row.selfEl.onclick = toggle;
          row.selfEl.oncontextmenu = (event) => {
            event.preventDefault();
            event.stopPropagation();
            options.onFolderContextMenu?.(path, event);
          };
          const blockStandInDrag = (event: Event): void => {
            event.preventDefault();
            event.stopImmediatePropagation();
            try {
              options.onReleasedFolderMutationBlocked?.(path);
            } catch (error) {
              report("released-folder-drag-notice", error);
            }
          };
          if (typeof row.selfEl.addEventListener === "function") {
            row.selfEl.addEventListener("dragstart", blockStandInDrag, true);
          }
          row.selfEl.draggable = true;
        }
        if (row.collapseEl) row.collapseEl.onclick = toggle;
      }
      const entry: ProjectedFolderRow = {
        path,
        file: folder,
        row,
        container: target,
        hostOwned,
      };
      folderRowByPath.set(path, entry);
      if (!target.children.includes(row)) insertFolderRow(target, entry);
      if (!hostOwned) {
        // The host's path→row index must not contain a folder that is not on
        // disk any more than it may contain a fake file; the row itself is kept
        // in `folderRowByPath`.
        try {
          if (explorer.fileItems[path] === row) delete explorer.fileItems[path];
        } catch {
          // A stale key only costs a lookup.
        }
        // No vault children: every row inside comes from the released-file
        // projection, through the same hand-off real folders use.
        row.vChildren?.setChildren?.([]);
      }
      return entry;
    } catch (error) {
      report("create-folder-row", error);
      return null;
    }
  };

  const injectReleasedFolders = (
    target: FileExplorerContainer,
    parentPath: string,
  ): void => {
    const folders = readReleasedFolders();
    if (folders.size === 0) return;
    for (const path of folders.keys()) {
      if (parentOf(path) !== parentPath) continue;
      ensureFolderRow(path, target);
    }
  };

  /**
   * The folder path a container belongs to. The root reports `"/"` while a
   * top-level file's parent is `""`; normalizing both to "" is what makes a
   * released file at the vault root project at all (verified live 2026-12-01:
   * without this, every root-level release silently vanished).
   */
  const folderPathOf = (target: FileExplorerContainer): string =>
    normalizeFolderPath(target.owner?.file?.path ?? "");

  /** The live TFolder behind a container, when the host still knows it. */
  const folderOf = (target: FileExplorerContainer): FolderLike | null => {
    const path = folderPathOf(target);
    const found = path === ""
      ? app.vault.getRoot?.() ?? null
      : app.vault.getAbstractFileByPath(path);
    if (!found) return null;
    return Array.isArray((found as { children?: unknown }).children)
      ? (found as unknown as FolderLike)
      : null;
  };

  /**
   * Ask the whole sorter chain where a row belongs.
   *
   * The fake files join the folder's children and the view's own path→row index
   * for this synchronous call only, so the answer is exactly the order a real
   * sibling would get — including every third-party rule that wraps
   * `getSortedFolderItems`. A chain that refuses foreign paths throws; the throw
   * is contained here and reported as "no answer", never to the host.
   */
  const probeOrder = (
    folder: FolderLike,
    entries: readonly ProjectedRow[],
  ): unknown[] | null => {
    const childList = folder.children;
    const pushed: TFile[] = [];
    try {
      for (const entry of entries) {
        childList.push(entry.file);
        pushed.push(entry.file);
        if (!explorer.fileItems[entry.file.path]) {
          // The host's own sorter maps children through this index; without the
          // row here the fake sibling would be filtered out of the answer.
          explorer.fileItems[entry.file.path] = entry.row;
        }
      }
      const order = explorer.getSortedFolderItems(folder);
      return Array.isArray(order) ? order : null;
    } catch (error) {
      report("probe-order", error);
      return null;
    } finally {
      // Nothing outside this call may observe the stand-in as vault content.
      for (const file of pushed) {
        const index = childList.indexOf(file);
        if (index >= 0) childList.splice(index, 1);
      }
      for (const entry of entries) releasePathKey(entry);
    }
  };

  /** Place one row at an explicit index inside a container. */
  const insertAt = (
    target: FileExplorerContainer,
    entry: Pick<ProjectedRow, "row" | "prevRow">,
    index: number,
  ): void => {
    const rows = target.children;
    const at = Math.max(0, Math.min(index, rows.length));
    rows.splice(at, 0, entry.row);
    const row = entry.row as {
      parent?: unknown;
      info?: { computed?: boolean };
    };
    row.parent = target.owner ?? null;
    if (row.info) row.info.computed = false;
    entry.prevRow = at > 0
      ? ((rows[at - 1] as FileExplorerRow | undefined) ?? null)
      : null;
  };

  /** The host's own `sortOrder` semantics, applied to one row. */
  const localCompare = (left: TFile, right: TFile, order: string): number => {
    switch (order) {
      case "alphabeticalReverse":
        return NAME_COLLATOR.compare(right.basename, left.basename);
      case "byModifiedTime":
        return left.stat.mtime - right.stat.mtime;
      case "byModifiedTimeReverse":
        return right.stat.mtime - left.stat.mtime;
      case "byCreatedTime":
        return left.stat.ctime - right.stat.ctime;
      case "byCreatedTimeReverse":
        return right.stat.ctime - left.stat.ctime;
      case "alphabetical":
      default:
        return NAME_COLLATOR.compare(left.basename, right.basename);
    }
  };

  /** Folder rows sort before files in every host order. */
  const isFolderFile = (file: unknown): boolean =>
    !!file
    && typeof file === "object"
    && Array.isArray((file as { children?: unknown }).children);

  /**
   * Fallback placement used only when the sorter chain refused the foreign row
   * (or the host no longer exposes `folder.children`). Mirrors the host: folders
   * first, then the active `sortOrder` across files.
   */
  const insertByLocalOrder = (
    target: FileExplorerContainer,
    entry: ProjectedRow,
  ): void => {
    const order = typeof explorer.sortOrder === "string"
      ? explorer.sortOrder
      : "alphabetical";
    const rows = target.children;
    let index = 0;
    for (let i = 0; i < rows.length; i += 1) {
      const file = (rows[i] as FileExplorerRow | undefined)?.file;
      if (!file || isFolderFile(file)) {
        index = i + 1;
        continue;
      }
      if (localCompare(file, entry.file, order) > 0) {
        index = i;
        break;
      }
      index = i + 1;
    }
    insertAt(target, entry, index);
  };

  /** Place every row at the slot the sorter chain gave it. */
  const insertByProbeOrder = (
    target: FileExplorerContainer,
    entries: readonly ProjectedRow[],
    order: readonly unknown[],
  ): void => {
    const rows = target.children;
    for (const entry of entries) {
      const at = order.indexOf(entry.row);
      if (at < 0) return;
      let index = 0;
      for (let i = at - 1; i >= 0; i -= 1) {
        const anchor = rows.indexOf(order[i]);
        if (anchor >= 0) {
          index = anchor + 1;
          break;
        }
      }
      insertAt(target, entry, index);
    }
  };

  /**
   * Project the released rows of one folder into the container the host just
   * filled. Called *after* `setChildren`, i.e. after every sorting plugin has
   * had its say: the row never enters a comparator that expects vault
   * membership, yet still lands where the chain says a real sibling would.
   */
  const inject = (target: FileExplorerContainer): void => {
    if (uninstalled) return;
    const path = folderPathOf(target);
    // A released folder is empty on disk, so the host never hands us a row
    // for it. Put the folder-shaped stand-in into this container before the
    // file rows; its own child container is pre-rendered recursively.
    injectReleasedFolders(target, path);
    // Real rows in this folder carry their exclusion badge before the virtual
    // rows are considered: the badge belongs to the host's own row, and a
    // folder with no released file must still show it. The folder stand-ins
    // are in the list by now, so they get their own cloud badge here too.
    decorateScopeRows(target.children);
    const records = readRecords().filter(
      (record) => parentOf(record.path) === path,
    );
    if (records.length === 0) return;

    const folder = folderOf(target);
    const entries: ProjectedRow[] = [];
    for (const record of records) {
      // A path that still has a real local file keeps exactly its real row.
      if (readLocalFile(record.path)) {
        dropRow(record.path);
        continue;
      }
      // Never hand the tree a hole: the layout engine reads `info` off every
      // entry, and one undefined crashes the whole list.
      const entry = ensureRow(record, folder);
      if (entry) entries.push(entry);
    }
    if (entries.length === 0) return;

    healAttempts = 0;
    const order = folder ? probeOrder(folder, entries) : null;
    if (order && entries.every((entry) => order.includes(entry.row))) {
      insertByProbeOrder(target, entries, order);
      return;
    }
    for (const entry of entries) insertByLocalOrder(target, entry);
  };

  /**
   * Drop the host-side identity of a virtual row.
   *
   * The row lives in the tree container, not in the host's path→row index: a
   * fake path there is visible to every plugin that iterates `fileItems` and
   * assumes vault membership. This releases that key (and the element→file
   * registry entry), and is called both after creating a row and whenever a
   * probe needed the key back for one synchronous call.
   */
  const releasePathKey = (entry: ProjectedRow): void => {
    try {
      if (explorer.fileItems[entry.file.path] === entry.row) {
        delete explorer.fileItems[entry.file.path];
      }
      const registry = explorer.files as unknown as
        | { delete?: (key: unknown) => unknown }
        | undefined;
      registry?.delete?.(entry.row.el);
    } catch {
      // Best effort: a stale key only costs a lookup.
    }
  };

  const removeReleasedFileDragGuard = (row: FileExplorerRow): void => {
    const guard = releasedFileDragGuards.get(row);
    if (!guard) return;
    releasedFileDragGuards.delete(row);
    try {
      if (typeof guard.host.removeEventListener === "function") {
        guard.host.removeEventListener("dragstart", guard.handler, true);
      }
    } catch (error) {
      report("released-file-drag-cleanup", error);
    }
  };

  /**
   * A released file has no local bytes: the host must not start a drag that
   * looks like a move or rename. Its native drag gesture is cancelled at the
   * row element and the controller explains what to do instead. One guard per
   * row object; a replaced host element moves the guard, and dropping the row
   * removes it.
   */
  const guardReleasedFileDrag = (
    row: FileExplorerRow,
    host: HTMLElement,
    path: string,
  ): void => {
    const existing = releasedFileDragGuards.get(row);
    if (existing?.host === host) return;
    if (existing) removeReleasedFileDragGuard(row);
    if (typeof host.addEventListener !== "function") return;
    const handler = (event: Event): void => {
      event.preventDefault();
      event.stopImmediatePropagation();
      try {
        options.onReleasedFileDragBlocked?.(path);
      } catch (error) {
        report("released-file-drag-notice", error);
      }
    };
    try {
      host.addEventListener("dragstart", handler, true);
      releasedFileDragGuards.set(row, { host, handler });
    } catch (error) {
      report("released-file-drag-guard", error);
    }
  };

  /**
   * Drop our row for a path. From here on the path belongs to the host again:
   * a real file that landed there builds its own row on the next sort, because
   * no key of ours holds the slot.
   */
  const dropRow = (path: string): boolean => {
    const entry = rowByPath.get(path);
    rowByPath.delete(path);
    if (!entry) return false;
    removeReleasedFileDragGuard(entry.row);
    try {
      const el = entry.row.el;
      if (el && el.parentNode) el.parentNode.removeChild(el);
    } catch {
      // A row already detached by a host re-render is the goal state.
    }
    releasePathKey(entry);
    return true;
  };

  /**
   * Membership of the child list that should currently hold this row.
   *
   * `null` means the host has not built that container yet (a collapsed folder
   * or a view that never rendered), which proves nothing about the row. The
   * per-refresh `cache` keeps one Set per parent folder: a folder with many
   * released rows must not turn the check into a quadratic scan.
   */
  const containerMembersFor = (
    path: string,
    cache?: Map<string, Set<unknown> | null>,
  ): Set<unknown> | null => {
    const parent = parentOf(path);
    if (cache?.has(parent)) return cache.get(parent) ?? null;
    let children: unknown[] | null = null;
    if (parent === "") {
      children = rootContainerOf(view)?.children ?? null;
    } else {
      const projected = folderRowByPath.get(parent);
      children = projected
        ? projected.row.vChildren?.children ?? null
        : explorer.fileItems?.[parent]?.vChildren?.children ?? null;
    }
    const members = children ? new Set(children) : null;
    cache?.set(parent, members);
    return members;
  };

  /**
   * Bookkeeping says the row exists; the host's tree must still hold it.
   *
   * The host rebuilds a folder's child list through `setChildren`, so a row
   * missing from that list means the hand-off did not reach us (a re-render
   * path that bypassed the hook, or a container the host replaced). Trusting
   * `rowByPath` alone then leaves the released row invisible until the view is
   * rebuilt, which reads as "the file is gone" (2026-12-14 field report).
   */
  const rowIsMounted = (
    entry: ProjectedRow,
    path: string,
    cache?: Map<string, Set<unknown> | null>,
  ): boolean => {
    const members = containerMembersFor(path, cache);
    if (members !== null && !members.has(entry.row)) return false;
    // The list can still name a row whose element the host detached while
    // rebuilding the DOM. Only judge that when the containing folder is itself
    // rendered and expanded: a collapsed folder, or one scrolled out of the
    // virtualized view, legitimately has no connected child elements.
    const parent = parentOf(path);
    if (parent !== "") {
      const parentRow = folderRowByPath.get(parent)?.row
        ?? explorer.fileItems?.[parent];
      if (!parentRow) return true;
      if (parentRow.collapsed === true) return true;
      if (parentRow.el?.isConnected === false) return true;
    }
    return entry.row.el?.isConnected !== false;
  };

  let folderRowsHealed = false;

  /**
   * Hand the host back any folder row an older projection removed.
   *
   * Until 2026-12-14 the folder stand-in also deleted the real folder's
   * `fileItems` entry (to keep fake paths out of the host index). The host then
   * stopped rendering that folder and stopped refreshing its children — the
   * folder stayed missing until the file-explorer view was rebuilt. Re-register
   * those rows once per install so an upgraded session heals without asking the
   * user to reopen the list. Only real folders are involved: nothing is
   * invented, the host rebuilds exactly the row it builds at load.
   */
  const healMissingFolderRows = (): void => {
    if (folderRowsHealed) return;
    folderRowsHealed = true;
    let loaded: TAbstractFile[] = [];
    try {
      loaded = app.vault.getAllLoadedFiles?.() ?? [];
    } catch (error) {
      report("restore-folder-rows", error);
      return;
    }
    for (const file of loaded) {
      if (!file || !file.path || file.path === "/") continue;
      if (!Array.isArray((file as unknown as { children?: unknown }).children)) {
        continue;
      }
      if (explorer.fileItems[file.path]) continue;
      try {
        explorer.onCreate(file);
      } catch (error) {
        report("restore-folder-row", error);
      }
    }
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
      healMissingFolderRows();
      // Settings can change the exclusion rules without any host re-sort, so
      // the badge pass runs on its own and only touches the rows' icon slot.
      decorateAllScopeRows();
      const records = readRecords();
      const wanted = new Set(records.map((record) => record.path));
      let needsSort = forceSort;
      // A released file whose record is gone (downloaded back, or the record
      // was removed) must lose its row; the next sort rebuilds the list, and
      // the path belongs to the host again because no key of ours holds it.
      for (const path of [...rowByPath.keys()]) {
        if (!wanted.has(path)) {
          dropRow(path);
          needsSort = true;
        }
      }
      // A folder stops being a released shell as soon as anything real lands
      // under it: hand its row back to the native handlers. A live host row
      // stays in place; a stale cached row, or a stand-in, must leave.
      const releasedFolders = readReleasedFolders();
      for (const path of [...folderRowByPath.keys()]
        .sort((left, right) => right.length - left.length)) {
        const entry = folderRowByPath.get(path);
        if (!entry) continue;
        if (!releasedFolders.has(path)) {
          if (dropFolderRow(path)) needsSort = true;
          continue;
        }
        if (entry.hostOwned) {
          const realFolder = readVaultFolder(path);
          const live = realFolder !== null
            && entry.file === realFolder
            && explorer.fileItems[path] === entry.row;
          if (!live) {
            if (dropFolderRow(path)) needsSort = true;
          } else {
            takeOverReleasedHostFolder(path, entry.row);
          }
        }
      }
      const memberCache = new Map<string, Set<unknown> | null>();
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
        if (!rowIsMounted(entry, record.path, memberCache)) {
          // The row exists in our bookkeeping but the host's tree no longer
          // holds it: only a full projection pass can put it back.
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
   * One cheap position check per quiet period.
   *
   * The row is injected *after* the host sorted, so a plugin that physically
   * reorders the DOM from the sorter's output (WebNovel Assistant does exactly
   * that) never sees it and can push it aside. This only puts our row back next
   * to the sibling the projector chose: it never reorders anyone else's rows
   * and never touches the sorter. Bounded, because a hostile pass and a heal
   * could otherwise fight forever.
   */
  const heal = (): void => {
    if (uninstalled) return;
    const now = Date.now();
    if (now < healBlockedUntil) return;
    // A row the host's own re-render dropped from its container is a
    // projection gap, not a position problem: re-project once under the same
    // bounded budget, then the next quiet pass sees it mounted.
    for (const entry of rowByPath.values()) {
      if (rowIsMounted(entry, entry.file.path)) continue;
      if (healAttempts >= HEAL_MAX_ATTEMPTS) {
        healBlockedUntil = now + HEAL_BACKOFF_MS;
        healAttempts = 0;
        return;
      }
      healAttempts += 1;
      refresh(true);
      return;
    }
    for (const entry of rowByPath.values()) {
      // Only rows with a real predecessor can be positioned safely: without one
      // the host's own pusher element may legitimately sit first.
      const anchor = entry.prevRow?.el;
      const el = entry.row.el;
      if (!anchor || !el || !el.parentNode || anchor.parentNode !== el.parentNode) {
        continue;
      }
      if (el.previousElementSibling === anchor) continue;
      if (healAttempts >= HEAL_MAX_ATTEMPTS) {
        healBlockedUntil = now + HEAL_BACKOFF_MS;
        healAttempts = 0;
        return;
      }
      healAttempts += 1;
      try {
        el.parentNode.insertBefore(el, anchor.nextSibling);
      } catch {
        // A detached parent is the next sort's problem.
      }
    }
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
      for (const path of [...folderRowByPath.keys()]) dropFolderRow(path);
      for (const path of [...rowByPath.keys()]) dropRow(path);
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
      binding.controllers.delete(view);
      // Restore the container prototype only when our wrapper is still the
      // current one. If another plugin wrapped us meanwhile, its chain keeps
      // calling ours; ours now passes straight through because it no longer has
      // a controller for this view.
      if (binding.controllers.size === 0) {
        const proto = binding.proto as { setChildren?: unknown };
        if (proto.setChildren === binding.wrapper) {
          proto.setChildren = binding.original;
        }
      }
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
    guardReleasedFileDrag(row, host, record.path);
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
    const label = getStatusLabel(rowState, record.scopeExclusion);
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
    const mark = getScopeMark && getScopeMarkLabel
      ? getScopeMark({
          path: facts.path,
          folder,
          size: typeof rawSize === "number" ? rawSize : undefined,
        })
      : null;
    // A folder whose whole file subtree is released wears the same cloud as
    // its rows. The exclusion badge wins when both apply: "nothing here is
    // synced" explains the row more than "everything here is in the cloud".
    const releasedFolder = !mark && folder
      ? options.getFolderReleaseMark?.(facts.path) ?? null
      : null;
    if (!mark && !releasedFolder) {
      removeScopeIcon(row);
      return;
    }
    const label = releasedFolder?.label
      ?? (mark && getScopeMarkLabel ? getScopeMarkLabel(mark) : "");
    // Reason only: the row title already carries the name.
    const tooltip = label;
    let current = scopeIconByRow.get(row);
    if (current && (current.host !== host || current.icon.parentNode !== host)) {
      // The host rebuilt the row shell or cleared its children while keeping
      // the same `selfEl`; the old badge is detached and must be re-created
      // instead of reusing a node nobody can see.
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
    setIcon(icon, releasedFolder ? "cloud" : SCOPE_MARK_ICON);
    icon.toggleClass("is-oversized", mark === "oversized-file");
    icon.toggleClass("is-cloud", releasedFolder !== null);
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

  const handle: InstalledProjection = {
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
    inject,
    report,
  };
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
    && typeof view.sort === "function"
    // The projection hooks the *hand-off* to the tree, not the sorter: without
    // the root container there is nothing to hook and nothing to render into.
    && rootContainerOf(view) !== null;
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
