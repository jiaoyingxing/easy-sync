import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("obsidian", async (importOriginal) => {
  const actual = await importOriginal<typeof import("obsidian")>();
  return { ...actual, setIcon: vi.fn() };
});
import { setIcon, TFile } from "obsidian";
import {
  installCloudOnlyFileExplorer,
  type CloudOnlyViewRecord,
} from "../src/ui/cloud-only-file-explorer";

/**
 * 视图投影的契约测试。
 *
 * 真实上屏必须靠真宿主验证（这里没有 DOM 布局引擎），所以这组用例只钉住
 * 能在 Node 里可靠判断的三件事：宿主形状不认识时**整体不安装**、注入点
 * 只碰「行交给树」那一刻（不碰排序入口），以及行、图标与路径身份的生命周期。
 *
 * 宿主模型：
 * - 排序方法在**视图原型**上（排序插件也在这里包，可组合）；
 * - 每个文件夹与根各有一个子节点容器，`setChildren` 是宿主把顺序交给树的
 *   唯一入口（本模块只在这里补行）；
 * - `onCreate` 负责造行并登记 `fileItems[path]`（虚拟文件行造完立刻撤销登记；
 *   真实文件夹的行**保留**，宿主靠它渲染与刷新子节点）；
 * - `sort()` 只遍历 `fileItems` 中登记过的行，逐个文件夹行调用
 *   `setChildren(view.getSortedFolderItems(folder))`，再渲染根（2026-12-14 按
 *   宿主 `app.js` 实测行为对齐，旧版假宿主「遍历全部文件夹」掩盖了缺键问题）。
 */

function makeEl(): {
  children: unknown[];
  className: string;
  classes: Set<string>;
  dataset: Record<string, string>;
  parentNode: unknown;
  appendChild: (child: unknown) => unknown;
  insertBefore: (child: unknown, reference: unknown) => unknown;
  querySelector: () => null;
  createSpan: (options?: { cls?: string; attr?: Record<string, string> }) => unknown;
  toggleClass: (name: string, on?: boolean) => unknown;
  setText: (text: string) => void;
  setAttribute: (key: string, value: string) => void;
  attributes: Record<string, string>;
  setIconText: string;
  onclick: null;
  removed: boolean;
  remove: () => void;
  listeners: Array<{ type: string; fn: (e: unknown) => void; capture: boolean }>;
  addEventListener: (type: string, fn: (e: unknown) => void, capture?: boolean) => void;
  removeEventListener: (type: string, fn: (e: unknown) => void, capture?: boolean) => void;
} {
  const el = {
    children: [] as unknown[],
    className: "",
    dataset: {} as Record<string, string>,
    parentNode: null,
    removed: false,
    remove() {
      el.removed = true;
      el.parentNode = null;
    },
    appendChild(child: unknown) {
      (child as { parentNode?: unknown }).parentNode = el;
      el.children.push(child);
      return child;
    },
    insertBefore(child: unknown, reference: unknown) {
      (child as { parentNode?: unknown }).parentNode = el;
      const index = el.children.indexOf(reference);
      if (index < 0) el.children.push(child);
      else el.children.splice(index, 0, child);
      return child;
    },
    _spans: [] as unknown[],
    classes: new Set<string>(),
    querySelector: () => null,
    createSpan(options?: { cls?: string; attr?: Record<string, string> }) {
      const span = makeEl();
      if (options?.cls) span.className = options.cls;
      span.parentNode = el;
      el._spans.push(span);
      return span;
    },
    toggleClass(name: string, on?: boolean) {
      if (on === false) el.classes.delete(name);
      else el.classes.add(name);
      return el;
    },
    setText: () => undefined,
    attributes: {} as Record<string, string>,
    setAttribute(key: string, value: string) {
      el.attributes[key] = value;
    },
    setIconText: "",
    onclick: null,
    listeners: [] as Array<{
      type: string;
      fn: (e: unknown) => void;
      capture: boolean;
    }>,
    addEventListener(
      type: string,
      fn: (e: unknown) => void,
      capture?: boolean,
    ) {
      el.listeners.push({ type, fn, capture: capture === true });
    },
    removeEventListener(
      type: string,
      fn: (e: unknown) => void,
      capture?: boolean,
    ) {
      const index = el.listeners.findIndex((listener) =>
        listener.type === type
        && listener.fn === fn
        && listener.capture === (capture === true));
      if (index >= 0) el.listeners.splice(index, 1);
    },
  };
  return el;
}

/** A row factory that mimics what the host's `onCreate` returns. */
function makeFakeRow(path: string) {
  const el = makeEl();
  const innerEl = makeEl();
  innerEl.className = "nav-file-title-content";
  const tagEl = makeEl();
  tagEl.className = "nav-file-tag";
  const selfEl = makeEl();
  selfEl.className = "tree-item-self nav-file-title";
  selfEl.appendChild(innerEl);
  selfEl.appendChild(tagEl);
  el.appendChild(selfEl);
  return {
    el,
    // No `titleEl` on purpose: the live host does not expose one either
    // (verified 2026-12-01), so the stub must not pretend to. `selfEl` is the
    // element that actually survives the host's re-render.
    selfEl,
    innerEl,
    tagEl,
    info: { height: 25, computed: true, hidden: false },
    startRename: vi.fn(),
    path,
  };
}

interface FakeViewOptions {
  withOnCreate?: boolean;
  withGetSorted?: boolean;
  withContainer?: boolean;
  /** Real folders the vault already contains (each renders its own container). */
  withFolders?: string[];
}

interface FakeFolder {
  path: string;
  children: unknown[];
}

interface FakeFile {
  path: string;
  name: string;
  basename: string;
  extension?: string;
  stat?: { mtime: number; ctime: number; size: number };
  children?: unknown[];
}

const NAME = new Intl.Collator(undefined, {
  sensitivity: "base",
  numeric: true,
});

function makeApp(options: FakeViewOptions = {}) {
  const fileItems: Record<string, unknown> = {};
  const rows: Array<ReturnType<typeof makeFakeRow>> = [];
  const folders = new Map<string, FakeFolder>([
    ["/", { path: "/", children: [] }],
  ]);
  for (const path of options.withFolders ?? ["attachments", "notes"]) {
    const record: FakeFolder = { path, children: [] };
    folders.set(path, record);
    // The vault tree owns its children: a folder that is only in the map but
    // not in its parent's `children` is invisible to `getSortedFolderItems`.
    const parentPath = path.includes("/")
      ? path.slice(0, path.lastIndexOf("/"))
      : "/";
    if (!folders.has(parentPath)) {
      folders.set(parentPath, { path: parentPath, children: [] });
    }
    folders.get(parentPath)!.children.push(record);
  }
  const containers = new Map<string, HostContainer>();
  const realFiles = new Map<string, FakeFile>();
  const realFile = Object.assign(new TFile(), {
    path: "a.md",
    name: "a.md",
    basename: "a",
    extension: "md",
  });

  /**
   * One container class per app, so a test's prototype patch never leaks into
   * the next test (the host shares one class across every folder).
   */
  class HostContainer {
    owner: { view?: unknown; file?: { path: string } } | null;
    children: unknown[] = [];

    constructor(owner: { view?: unknown; file?: { path: string } } | null) {
      this.owner = owner;
    }

    setChildren(next: unknown[]): void {
      this.children = [];
      for (const row of next) this.addChild(row);
    }

    addChild(row: unknown): void {
      this.children.push(row);
      (row as { parent?: unknown }).parent = this.owner;
    }
  }

  const sortChildren = (children: unknown[]): unknown[] =>
    children.slice().sort((left, right) => {
      const leftFolder = Array.isArray((left as FakeFile).children);
      const rightFolder = Array.isArray((right as FakeFile).children);
      if (leftFolder !== rightFolder) return leftFolder ? -1 : 1;
      return NAME.compare(
        (left as FakeFile).name ?? (left as FakeFile).path,
        (right as FakeFile).name ?? (right as FakeFile).path,
      );
    });

  // The sorter lives on the view prototype, like the host's class method and
  // like every sorting plugin's patch target.
  const viewProto = {
    getSortedFolderItems: (folder: { path: string }): unknown[] => {
      const record = folders.get(folder.path) ?? { path: folder.path, children: [] };
      return sortChildren(record.children)
        .map((child) => fileItems[(child as FakeFile).path])
        .filter((row): row is NonNullable<typeof row> => !!row);
    },
  };

  const view = Object.assign(Object.create(viewProto) as Record<string, unknown>, {
    fileItems,
    files: new Map<object, unknown>(),
    sortOrder: "alphabetical",
    requestSort: vi.fn(),
    containerEl: { isShown: () => true },
    ...(options.withOnCreate === false
      ? {}
      : {
          onCreate: (fake: { path: string }) => {
            // The host creates a row only for a path its index does not know
            // (`onCreate` starts with `if (!fileItems.hasOwnProperty(path))`).
            const existing = fileItems[fake.path] as
              | Record<string, unknown>
              | undefined;
            if (existing) return existing;
            const row = makeFakeRow(fake.path);
            // The host keeps the file object it was handed, on the row.
            (row as { file?: unknown }).file = fake;
            // A folder-shaped stand-in gets the host's folder machinery: a
            // child container and the collapse controls the projection reads.
            if (Array.isArray((fake as { children?: unknown }).children)) {
              const vChildren = new HostContainer({
                view,
                file: fake,
              });
              (row as { vChildren?: unknown }).vChildren = vChildren;
              // The row's own child container is the one `sort()` refreshes.
              containers.set(fake.path, vChildren);
              (row as { collapseEl?: unknown }).collapseEl = makeEl();
              (row as { collapsed?: unknown }).collapsed = true;
              (row as { setCollapsed?: unknown }).setCollapsed =
                (collapsed: boolean) => {
                  (row as { collapsed?: boolean }).collapsed = collapsed;
                };
            }
            rows.push(row);
            fileItems[fake.path] = row;
            return row;
          },
        }),
  });
  if (options.withGetSorted === false) {
    delete (viewProto as { getSortedFolderItems?: unknown }).getSortedFolderItems;
  }

  // The host builds one row per loaded folder at startup (`load()` walks every
  // loaded file). The fake does the same, because `sort()` below is the real
  // host contract: only folder rows that exist in `fileItems` get their child
  // list refreshed, and `getSortedFolderItems` drops every child without a row.
  for (const record of folders.values()) {
    if (record.path === "/") continue;
    (view as { onCreate?: (f: unknown) => unknown }).onCreate?.(record);
  }

  const containerFor = (path: string): HostContainer => {
    const existing = containers.get(path);
    if (existing) return existing;
    const record = folders.get(path) ?? { path, children: [] };
    folders.set(path, record);
    // Folder containers carry the view; the root container does not (matching
    // the host: its owner is the bare tree element).
    const container = path === "/"
      ? new HostContainer({ file: { path } })
      : new HostContainer({ view, file: { path } });
    containers.set(path, container);
    return container;
  };

  if (options.withContainer !== false) {
    const root = containerFor("/");
    (view as { tree?: unknown }).tree = {
      infinityScroll: { rootEl: { vChildren: root } },
    };
  }

  const sortedFor = (path: string): unknown[] =>
    (view as { getSortedFolderItems?: (f: { path: string }) => unknown[] })
      .getSortedFolderItems?.({ path }) ?? [];

  // Faithful to `FileExplorerView.sort()` (host bundle, verified 2026-12-14):
  // walk the host's own row index, refresh every folder row found there, then
  // hand the root's rows to the tree. A folder whose entry is missing from the
  // index is neither rendered nor refreshed — exactly the failure the released
  // folder projection must not cause.
  const sort = vi.fn(() => {
    for (const path of Object.keys(fileItems)) {
      const row = fileItems[path] as { vChildren?: HostContainer } | undefined;
      row?.vChildren?.setChildren(sortedFor(path));
    }
    containerFor("/").setChildren(sortedFor("/"));
  });
  (view as { sort?: unknown }).sort = sort;

  const ensureFolder = (path: string): FakeFolder => {
    const existing = folders.get(path);
    if (existing) return existing;
    const created: FakeFolder = { path, children: [] };
    folders.set(path, created);
    return created;
  };

  const app = {
    workspace: {
      getLeavesOfType: () => [{ view }],
    },
    vault: {
      getFiles: () => [realFile],
      getRoot: () => folders.get("/"),
      getAbstractFileByPath: (path: string) =>
        folders.get(path) ?? realFiles.get(path) ?? null,
      getAllLoadedFiles: () => [...folders.values(), ...realFiles.values()],
    },
  };

  /** Put a real vault file into a folder and let the host build its row. */
  const addRealFile = (path: string, size = 10): FakeFile => {
    const name = path.slice(path.lastIndexOf("/") + 1);
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    const file: FakeFile = {
      path,
      name,
      basename: name.replace(/\.[^.]+$/, ""),
      stat: { mtime: 1, ctime: 1, size },
    };
    realFiles.set(path, file);
    ensureFolder(parent === "" ? "/" : parent).children.push(file);
    (view as { onCreate?: (f: unknown) => unknown }).onCreate?.(file);
    return file;
  };

  const addRealFolder = (path: string): FakeFile => {
    const name = path.slice(path.lastIndexOf("/") + 1);
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    const folder: FakeFile = { path, name, basename: name, children: [] };
    realFiles.set(path, folder);
    ensureFolder(parent === "" ? "/" : parent).children.push(folder);
    (view as { onCreate?: (f: unknown) => unknown }).onCreate?.(folder);
    return folder;
  };

  const rowsOf = (path: string): Array<{ file?: FakeFile; info?: unknown }> =>
    (containers.get(path)?.children ?? []) as Array<{
      file?: FakeFile;
      info?: unknown;
    }>;

  const rowOfPath = (target: string): { file?: FakeFile; selfEl?: unknown } | undefined =>
    [...containers.values()]
      .flatMap((container) => container.children as Array<{ file?: FakeFile }>)
      .find((row) => row.file?.path === target) as
      | { file?: FakeFile; selfEl?: unknown }
      | undefined;

  return {
    app,
    view,
    viewProto,
    fileItems,
    folders,
    containers,
    rows,
    realFiles,
    sort,
    containerFor,
    addRealFile,
    addRealFolder,
    rowsOf,
    rowOfPath,
  };
}

function folder(path: string) {
  return { path } as never;
}

const records: CloudOnlyViewRecord[] = [
  { path: "attachments/report.pdf", size: 5 * 1024 * 1024 },
];

describe("cloud-only file-list projection", () => {
  it("does not install when the host shape is missing a needed piece", () => {
    // A host build that renamed `getSortedFolderItems`, lost `onCreate`, or no
    // longer exposes a root container must degrade to "feature off", never to a
    // half-patched file list.
    for (const options of [
      { withOnCreate: false },
      { withGetSorted: false },
      { withContainer: false },
    ]) {
      const { app } = makeApp(options);
      const handle = installCloudOnlyFileExplorer({
        app: app as never,
        getRecords: () => records,
        onActivate: () => undefined,
        getStatusLabel: () => "status",
        onContextMenu: () => undefined,
      });
      expect(handle.installed).toBe(false);
      // The no-op handle must still be safe to call.
      handle.refresh();
      handle.uninstall();
    }
  });

  it("projects a released file into its own folder, without touching the sorter", () => {
    const { app, view, rowsOf } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    expect(handle.installed).toBe(true);

    view.sort();
    const items = rowsOf("attachments");
    expect(items).toHaveLength(1);
    expect(items[0]!.file?.path).toBe("attachments/report.pdf");
    // The row is a real host row object (never a hole: the layout engine reads
    // `info` off every entry).
    expect(items[0]!.info).toBeDefined();
    handle.uninstall();
  });

  it("projects released rows even when the vault has no real TFile to borrow a prototype from", () => {
    // Every user file released + reload (or a restored session on an empty
    // vault): `getFiles()` is empty, yet the released entries are the only
    // remaining presence and must stay visible. The stand-in falls back to the
    // host's own TFile.prototype instead of skipping the record.
    const { app, view, rowsOf } = makeApp();
    (app.vault as unknown as { getFiles: () => unknown[] }).getFiles = () => [];
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    view.sort();

    const items = rowsOf("attachments");
    expect(items).toHaveLength(1);
    expect(items[0]!.file?.path).toBe("attachments/report.pdf");
    // The stand-in still never enters the vault index (no shadowing of a real file).
    expect(
      (app.vault as unknown as { getAbstractFileByPath(p: string): unknown })
        .getAbstractFileByPath("attachments/report.pdf"),
    ).toBeNull();
    handle.uninstall();
  });

  it("re-projects a released row the host dropped from a rendered folder", () => {
    // The row lives in the host's child list, not in `fileItems`; a re-render
    // path that bypasses the `setChildren` hand-off leaves our bookkeeping
    // intact while the tree no longer holds the row. That shape used to stay
    // invisible until the whole view was rebuilt (2026-12-14 field report), so
    // `refresh()` must re-project whenever the host's list lost the row.
    const { app, view, containerFor, rowsOf } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    view.sort();
    expect(rowsOf("attachments")).toHaveLength(1);

    // The host rebuilt the folder's children itself: our row is not in them.
    const container = containerFor("attachments") as unknown as {
      children: unknown[];
    };
    container.children = [];

    handle.refresh();
    expect(rowsOf("attachments")).toHaveLength(1);
    expect(rowsOf("attachments")[0]!.file?.path).toBe(
      "attachments/report.pdf",
    );
    handle.uninstall();
  });

  it("never puts the virtual path into the host's file index", () => {
    // Other plugins iterate `fileItems` and assume every path exists on disk
    // (flexplorer indexes its own settings by it). A phantom path there crashes
    // them, so the projection must hold the row without holding the key.
    const { app, view, fileItems } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    view.sort();
    expect(fileItems["attachments/report.pdf"]).toBeUndefined();
    handle.uninstall();
  });

  it("does not project a released file into an unrelated folder", () => {
    const { app, view, rowsOf } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });

    expect(rowsOf("notes")).toHaveLength(0);
    view.sort();
    expect(rowsOf("notes")).toHaveLength(0);
    handle.uninstall();
  });

  it("cancels rename on the injected row and reports the hint", () => {
    // F2 would turn the title into a contenteditable input and then hand the
    // fake file to the host rename, which throws from a timeout and freezes the
    // row in rename state.
    const { app, view, rowOfPath } = makeApp();
    const exitRename = vi.fn();
    Object.assign(view, { exitRename });
    const blocked = vi.fn();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
      onReleasedRenameBlocked: blocked,
    });
    view.sort();
    const injected = rowOfPath("attachments/report.pdf") as {
      startRename?: () => void;
    };
    expect(injected).toBeDefined();
    expect(() => injected.startRename?.()).not.toThrow();
    expect(exitRename).toHaveBeenCalledTimes(1);
    expect(blocked).toHaveBeenCalledTimes(1);
    expect(blocked).toHaveBeenCalledWith("attachments/report.pdf");
    handle.uninstall();
  });

  it("cancels dragging a released row and reports the hint once per gesture", () => {
    const { app, view, rowOfPath } = makeApp();
    let current: CloudOnlyViewRecord[] = [
      { path: "attachments/report.pdf", size: 5 * 1024 * 1024 },
    ];
    const blocked = vi.fn();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => current,
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
      onReleasedFileDragBlocked: blocked,
    });
    view.sort();
    const injected = rowOfPath("attachments/report.pdf") as {
      selfEl: {
        listeners: Array<{
          type: string;
          fn: (event: unknown) => void;
          capture: boolean;
        }>;
      };
    };
    const dragGuards = () => injected.selfEl.listeners.filter(
      (listener) => listener.type === "dragstart" && listener.capture,
    );
    expect(dragGuards()).toHaveLength(1);

    // Re-projecting and refreshing the same host element never stacks guards.
    view.sort();
    handle.refresh();
    view.sort();
    expect(dragGuards()).toHaveLength(1);

    const event = {
      preventDefault: vi.fn(),
      stopImmediatePropagation: vi.fn(),
    };
    dragGuards()[0]!.fn(event);
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(event.stopImmediatePropagation).toHaveBeenCalledTimes(1);
    expect(blocked).toHaveBeenCalledTimes(1);
    expect(blocked).toHaveBeenCalledWith("attachments/report.pdf");

    // The row going away (record retired) removes the guard with it.
    current = [];
    handle.refresh();
    expect(dragGuards()).toHaveLength(0);
    handle.uninstall();
  });

  it("restores the container hand-off on uninstall", () => {
    const { app, view, containerFor } = makeApp();
    const container = containerFor("/") as unknown as {
      setChildren: (rows: unknown[]) => void;
    };
    const original = container.setChildren;
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    expect(container.setChildren).not.toBe(original);

    handle.uninstall();

    expect(container.setChildren).toBe(original);
    view.sort();
    // Only the host's own rows are left: the folder rows it registers at load.
    // The injected virtual row is gone.
    expect(
      container.children.map((row) => (row as { file?: { path?: string } }).file?.path),
    ).toEqual(["attachments", "notes"]);
  });

  it("puts the status icon on the row shell, not in a slot the host rewrites", () => {
    // Verified live 2026-12-01: the host calls `setText` on both `innerEl` and
    // `tagEl` on every render, so an icon appended to either one is erased.
    const { app, view, rowOfPath } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    view.sort();

    const row = rowOfPath("attachments/report.pdf") as {
      selfEl: { _spans: unknown[] };
      innerEl: { _spans: unknown[] };
      tagEl: { _spans: unknown[] };
    };
    expect(row).toBeDefined();
    expect(row.selfEl._spans.length).toBeGreaterThan(0);
    expect(row.innerEl._spans).toHaveLength(0);
    expect(row.tagEl._spans).toHaveLength(0);
    handle.uninstall();
  });

  it("never projects a row for a path that still has a real local file", () => {
    // The record can outlive an actual re-download (or a manual restore) for one
    // round. Injecting a second row would duplicate the entry.
    const { app, view, addRealFile, rowsOf } = makeApp();
    addRealFile("attachments/report.pdf");
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });

    view.sort();
    const paths = rowsOf("attachments").map((row) => row.file?.path);
    expect(paths).toEqual(["attachments/report.pdf"]);
    handle.uninstall();
  });

  it("lets the host build its own row once the bytes land", () => {
    // Field defect 2026-12-01: our stand-in occupied `fileItems[path]`, so the
    // host's own `onCreate` skipped the real file. Holding no key means the host
    // simply builds its row, and dropping the record leaves exactly that row.
    let current = [...records];
    const { app, view, fileItems, addRealFile, rowOfPath } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => current,
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    view.sort();
    expect(rowOfPath("attachments/report.pdf")).toBeDefined();

    const real = addRealFile("attachments/report.pdf");
    current = [];
    handle.refresh();
    view.sort();

    const row = fileItems["attachments/report.pdf"] as { file?: unknown };
    expect(row).toBeDefined();
    expect(row.file).toBe(real);
    handle.uninstall();
  });

  it("projects a top-level file even though the host spells the root as /", () => {
    const { app, view, rowsOf } = makeApp({ withFolders: [] });
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => [{ path: "root-release.pdf", size: 2 * 1024 * 1024 }],
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });

    view.sort();
    expect(rowsOf("/")).toHaveLength(1);
    handle.uninstall();
  });

  it("opens the detail card on a row click and keeps double click inert", () => {
    const onActivate = vi.fn();
    const { app, view, rowOfPath } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    view.sort();

    const row = rowOfPath("attachments/report.pdf") as {
      selfEl: {
        listeners: Array<{ type: string; fn: (e: unknown) => void; capture: boolean }>;
        ondblclick: ((event: unknown) => void) | undefined;
      };
    };
    const clickListener = row.selfEl.listeners.find(
      (entry) => entry.type === "click",
    );
    expect(clickListener).toBeDefined();
    expect(clickListener!.capture).toBe(true);

    let prevented = false;
    clickListener!.fn({
      preventDefault: () => {
        prevented = true;
      },
      stopPropagation: () => undefined,
    });
    expect(prevented).toBe(true);
    expect(onActivate).toHaveBeenCalledWith("attachments/report.pdf");
    expect(onActivate).toHaveBeenCalledTimes(1);

    expect(row.selfEl.ondblclick).toBeDefined();
    let dblPrevented = false;
    let dblStopped = false;
    row.selfEl.ondblclick!({
      preventDefault: () => {
        dblPrevented = true;
      },
      stopPropagation: () => {
        dblStopped = true;
      },
    });
    expect(dblPrevented).toBe(true);
    expect(dblStopped).toBe(true);
    expect(onActivate).toHaveBeenCalledTimes(1);
    handle.uninstall();
  });

  it("binds exactly one click listener no matter how often the folder re-renders", () => {
    // Field regression 2026-12-01: "点一次就出现N多个弹窗".
    const onActivate = vi.fn();
    const { app, view, rowOfPath } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });

    for (let i = 0; i < 5; i += 1) view.sort();

    const row = rowOfPath("attachments/report.pdf") as {
      selfEl: { listeners: Array<{ type: string; fn: (e: unknown) => void }> };
    };
    const clickListeners = row.selfEl.listeners.filter(
      (entry) => entry.type === "click",
    );
    expect(clickListeners).toHaveLength(1);

    clickListeners[0]!.fn({
      preventDefault: () => undefined,
      stopPropagation: () => undefined,
    });
    expect(onActivate).toHaveBeenCalledTimes(1);
    handle.uninstall();
  });

  it("rebinds after the host replaces the row element", () => {
    const onActivate = vi.fn();
    const { app, view, rowOfPath } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    view.sort();

    const row = rowOfPath("attachments/report.pdf") as {
      selfEl: ReturnType<typeof makeEl>;
    };
    const freshSelfEl = makeEl();
    freshSelfEl.className = "tree-item-self nav-file-title";
    row.selfEl = freshSelfEl;

    view.sort();
    const clickListeners = freshSelfEl.listeners.filter(
      (entry) => entry.type === "click",
    );
    expect(clickListeners).toHaveLength(1);

    clickListeners[0]!.fn({
      preventDefault: () => undefined,
      stopPropagation: () => undefined,
    });
    expect(onActivate).toHaveBeenCalledTimes(1);
    handle.uninstall();
  });

  it("projects every released file in the same folder, not just the first", () => {
    const { app, view, rowsOf } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => [
        { path: "attachments/a.pdf", size: 2 * 1024 * 1024 },
        { path: "attachments/b.pdf", size: 3 * 1024 * 1024 },
        { path: "attachments/c.pdf", size: 4 * 1024 * 1024 },
      ],
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });

    view.sort();
    const items = rowsOf("attachments");
    expect(items).toHaveLength(3);
    expect(new Set(items.map((row) => row.file?.path)).size).toBe(3);
    handle.uninstall();
  });

  it("reports no-view (retryable) when the explorer is not mounted yet", () => {
    const app = { workspace: { getLeavesOfType: () => [] }, vault: {} };
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    expect(handle.installed).toBe(false);
    expect(handle.unavailable).toBe("no-view");
  });

  it("reports unsupported when a view exists but lacks the expected shape", () => {
    const { app, view } = makeApp();
    delete (view as { onCreate?: unknown }).onCreate;
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    expect(handle.installed).toBe(false);
    expect(handle.unavailable).toBe("unsupported");
  });

  it("stops projecting a path once its record is gone", () => {
    let current = [...records];
    const { app, view, rowsOf } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => current,
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    view.sort();
    expect(rowsOf("attachments")).toHaveLength(1);

    current = [];
    handle.refresh();
    view.sort();

    expect(rowsOf("attachments")).toHaveLength(0);
    handle.uninstall();
  });

  it("survives a throwing record source without breaking the list", () => {
    const errors: string[] = [];
    const { app, view, addRealFile, rowsOf } = makeApp();
    addRealFile("attachments/real.pdf");
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => {
        throw new Error("records unavailable");
      },
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
      onError: (stage) => errors.push(stage),
    });

    expect(() => view.sort()).not.toThrow();
    expect(rowsOf("attachments").map((row) => row.file?.path)).toEqual([
      "attachments/real.pdf",
    ]);
    expect(errors.length).toBeGreaterThan(0);
    handle.uninstall();
  });

  it("projects immediately on install, without waiting for a host re-sort", () => {
    // Field defect 2026-12-01: on a warm start the list is already drawn and a
    // patch alone changes nothing — released files stayed invisible until an
    // unrelated vault event re-sorted the list. Installing must project.
    const { app, sort, rowsOf } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });

    expect(sort).toHaveBeenCalled();
    expect(rowsOf("attachments")).toHaveLength(1);
    handle.uninstall();
  });

  it("does not re-sort the tree when only a row's stage changed", () => {
    // Released → downloading → released is an icon change. Re-sorting every
    // folder for it re-rendered the whole list twice per fetch (2026-12-02).
    let current: CloudOnlyViewRecord[] = [
      { path: "attachments/report.pdf", size: 5 * 1024 * 1024, mtime: 1000 },
    ];
    const { app, view } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => current,
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    const sortCalls = (view.sort as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(sortCalls).toBe(1);

    current = [{ ...current[0], state: "downloading" }];
    handle.refresh();
    expect((view.sort as ReturnType<typeof vi.fn>).mock.calls.length).toBe(sortCalls);

    current = [{ ...current[0], state: "released" }];
    handle.refresh();
    expect((view.sort as ReturnType<typeof vi.fn>).mock.calls.length).toBe(sortCalls);
    handle.uninstall();
  });

  it("re-sorts when a record appears, disappears, or changes its sort time", () => {
    let current: CloudOnlyViewRecord[] = [];
    const { app, view } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => current,
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    const calls = () => (view.sort as ReturnType<typeof vi.fn>).mock.calls.length;
    const initial = calls();

    current = [{ path: "attachments/report.pdf", size: 5 * 1024 * 1024, mtime: 1000 }];
    handle.refresh();
    expect(calls()).toBeGreaterThan(initial);

    const afterAdd = calls();
    current = [{ ...current[0], mtime: 2000 }];
    handle.refresh();
    expect(calls()).toBeGreaterThan(afterAdd);

    const afterMtime = calls();
    current = [];
    handle.refresh();
    expect(calls()).toBeGreaterThan(afterMtime);
    handle.uninstall();
  });

  it("places the released row where the whole sorter chain puts it", () => {
    // "Looks like it was always there" includes the order. The projection asks
    // the *live* chain (third-party wrappers included) for the slot, so the row
    // lands exactly where a real sibling with the same name would.
    const parts = makeApp();
    const { app, view, addRealFile, rowsOf, viewProto } = parts;
    addRealFile("attachments/a.pdf");
    addRealFile("attachments/z.pdf");

    // A sorting plugin: reverse the files, folders first (like flexplorer would
    // apply its own order on the prototype).
    const inner = viewProto.getSortedFolderItems;
    viewProto.getSortedFolderItems = function (
      this: unknown,
      target: { path: string },
    ): unknown[] {
      const rows = inner.call(view, target) as Array<{ file?: FakeFile }>;
      const folders = rows.filter((row) => Array.isArray(row.file?.children));
      const files = rows.filter((row) => !Array.isArray(row.file?.children));
      return [...folders, ...files.reverse()];
    };

    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => [{ path: "attachments/m.pdf", size: 1024, mtime: 5 }],
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });

    view.sort();
    expect(rowsOf("attachments").map((row) => row.file?.basename)).toEqual([
      "z",
      "m",
      "a",
    ]);
    // The stand-in never stays in the folder's children after the probe.
    expect(parts.folders.get("attachments")?.children).toHaveLength(2);
    handle.uninstall();
  });

  it("still shows the row when the chain refuses foreign paths", () => {
    // flexplorer indexes its own settings by path and throws for anything it
    // does not know. That throw must stay inside the projection: the row falls
    // back to the host's own order and the list keeps sorting.
    const parts = makeApp();
    const { app, view, addRealFile, rowsOf, viewProto, folders } = parts;
    addRealFile("attachments/a.pdf");
    addRealFile("attachments/z.pdf");
    const inner = viewProto.getSortedFolderItems;
    viewProto.getSortedFolderItems = function (
      this: unknown,
      target: { path: string },
    ): unknown[] {
      // flexplorer indexes its own settings table by path: only a path it has
      // never seen throws (the fake one). Real rows keep sorting.
      const foreign = (folders.get(target.path)?.children ?? []).some(
        (child) => (child as FakeFile).path === "attachments/m.pdf",
      );
      if (foreign) throw new TypeError("Cannot read properties of undefined");
      return inner.call(view, target) as unknown[];
    };

    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => [{ path: "attachments/m.pdf", size: 1024, mtime: 5 }],
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });

    expect(() => view.sort()).not.toThrow();
    expect(rowsOf("attachments").map((row) => row.file?.basename)).toEqual([
      "a",
      "m",
      "z",
    ]);
    handle.uninstall();
  });

  it("does not restore the hand-off when another plugin wrapped us meanwhile", () => {
    const parts = makeApp();
    const { app, view, containerFor } = parts;
    const container = containerFor("/") as unknown as {
      setChildren: (rows: unknown[]) => void;
    };
    const proto = Object.getPrototypeOf(container) as {
      setChildren: (rows: unknown[]) => void;
    };
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    const ours = container.setChildren;
    // A later plugin wraps the hand-off the way monkey-around does.
    const theirs = function (this: unknown, rows: unknown[]): void {
      ours.call(this, rows);
    };
    proto.setChildren = theirs;

    handle.uninstall();
    // Restoring here would drop the other plugin's wrapper: ours stays as a
    // pass-through instead.
    expect(Object.getPrototypeOf(container).setChildren).toBe(theirs);
    expect(() => view.sort()).not.toThrow();
  });

  it("reports a dead view instead of refreshing it forever", () => {
    const { app, view } = makeApp();
    const leaves: Array<{ view: unknown }> = [{ view }];
    app.workspace.getLeavesOfType = (() => leaves) as never;
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    expect(handle.refreshIfLive()).toBe(true);

    leaves[0] = { view: { getSortedFolderItems: () => [] } };
    expect(handle.refreshIfLive()).toBe(false);
    handle.uninstall();
  });

  it("does not install twice for the same view", () => {
    const { app, containerFor } = makeApp();
    const container = containerFor("/") as unknown as {
      setChildren: (rows: unknown[]) => void;
    };
    const first = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    const patched = container.setChildren;
    const second = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    expect(second).toBe(first);
    expect(container.setChildren).toBe(patched);

    first.uninstall();
    expect(container.setChildren).not.toBe(patched);
  });

  it("shows one coarse icon and class per row state", () => {
    const rows: CloudOnlyViewRecord[] = [
      { path: "attachments/released.pdf", size: 1, state: "released" },
      { path: "attachments/downloading.pdf", size: 1, state: "downloading" },
      { path: "attachments/missing.pdf", size: 1, state: "missing" },
    ];
    vi.mocked(setIcon).mockClear();
    const { app, view, rowOfPath } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => rows,
      onActivate: () => undefined,
      getStatusLabel: (state) => `label:${state}`,
      onContextMenu: () => undefined,
    });
    view.sort();

    const iconOf = (path: string) => {
      const row = rowOfPath(path) as {
        selfEl: {
          _spans: Array<{
            classes: Set<string>;
            attributes: Record<string, string>;
          }>;
        };
      };
      return row.selfEl._spans[0]!;
    };
    const calls = vi.mocked(setIcon).mock.calls;
    expect(calls).toContainEqual([iconOf("attachments/released.pdf"), "cloud"]);
    expect(calls).toContainEqual([
      iconOf("attachments/downloading.pdf"),
      "download",
    ]);
    expect(calls).toContainEqual([iconOf("attachments/missing.pdf"), "cloud-off"]);
    expect(iconOf("attachments/downloading.pdf").classes.has("is-downloading"))
      .toBe(true);
    expect(iconOf("attachments/missing.pdf").classes.has("is-missing")).toBe(true);
    expect(iconOf("attachments/released.pdf").attributes["aria-label"])
      .toBe("label:released");
    handle.uninstall();
  });

  it("passes the scope-exclusion fact into the status label without naming the file", () => {
    const { app, view, rowOfPath } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => [{
        path: "attachments/excluded.pdf",
        size: 1,
        state: "released",
        scopeExclusion: "folder",
      }],
      onActivate: () => undefined,
      getStatusLabel: (state, scopeExclusion) => `label:${state}:${scopeExclusion}`,
      onContextMenu: () => undefined,
    });
    view.sort();

    const row = rowOfPath("attachments/excluded.pdf") as {
      selfEl: { _spans: Array<{ attributes: Record<string, string> }> };
    };
    const label = row.selfEl._spans[0]!.attributes["aria-label"];
    expect(label).toBe("label:released:folder");
    expect(label).not.toContain("excluded.pdf");
    handle.uninstall();
  });
});

interface ScopeMarkInput {
  path: string;
  folder: boolean;
  size?: number;
}

/** Install the projection with a badge rule the test controls. */
function installWithScopeMarks(
  app: unknown,
  resolve: (input: ScopeMarkInput) => "excluded-folder" | "oversized-file" | null,
) {
  return installCloudOnlyFileExplorer({
    app: app as never,
    getRecords: () => [],
    onActivate: () => undefined,
    getStatusLabel: () => "status",
    onContextMenu: () => undefined,
    getScopeMark: resolve,
    getScopeMarkLabel: (mark) => `label:${mark}`,
  });
}

function scopeIconOf(
  row: { selfEl: { _spans: Array<{ className: string; removed: boolean }> } },
) {
  return row.selfEl._spans.find(
    (span) => span.className === "easy-sync-scope-mark" && !span.removed,
  );
}

describe("file-list exclusion badges", () => {
  function makeMarkedApp() {
    const parts = makeApp();
    const { view, addRealFile, addRealFolder, folders } = parts;
    addRealFolder("Archive");
    addRealFile("Archive/old.md");
    addRealFile("big.bin", 2048);
    addRealFile("notes.md");
    void view;
    void folders;
    return parts;
  }

  it("marks an excluded folder root and an oversized file, not the folder's contents", () => {
    vi.mocked(setIcon).mockClear();
    const { app, view, fileItems } = makeMarkedApp();
    const handle = installWithScopeMarks(app, ({ path, size }) => {
      if (path === "Archive") return "excluded-folder";
      if (path.startsWith("Archive/")) return null;
      return size !== undefined && size > 1000 ? "oversized-file" : null;
    });
    view.sort();

    const folderRow = fileItems.Archive as Parameters<typeof scopeIconOf>[0];
    const childRow = fileItems["Archive/old.md"] as Parameters<typeof scopeIconOf>[0];
    const bigRow = fileItems["big.bin"] as Parameters<typeof scopeIconOf>[0];
    const normalRow = fileItems["notes.md"] as Parameters<typeof scopeIconOf>[0];
    expect(scopeIconOf(folderRow)).toBeDefined();
    expect(scopeIconOf(childRow)).toBeUndefined();
    expect(scopeIconOf(bigRow)).toBeDefined();
    expect(scopeIconOf(normalRow)).toBeUndefined();

    const calls = vi.mocked(setIcon).mock.calls;
    expect(calls).toContainEqual([scopeIconOf(folderRow), "circle-slash-2"]);
    expect(calls).toContainEqual([scopeIconOf(bigRow), "circle-slash-2"]);

    const icon = scopeIconOf(folderRow) as unknown as {
      attributes: Record<string, string>;
    };
    expect(icon.attributes["aria-label"]).toBe("label:excluded-folder");
    handle.uninstall();
  });

  it("does not stack badges when the folder is projected again", () => {
    const { app, view, fileItems } = makeMarkedApp();
    const handle = installWithScopeMarks(app, ({ path }) =>
      path === "Archive" ? "excluded-folder" : null,
    );
    view.sort();
    const row = fileItems.Archive as { selfEl: { _spans: unknown[] } };
    const before = row.selfEl._spans.length;
    expect(before).toBe(1);

    for (let i = 0; i < 3; i += 1) view.sort();
    expect(row.selfEl._spans).toHaveLength(before);
    handle.uninstall();
  });

  it("removes badges when the rule stops matching", () => {
    let excluded = true;
    const { app, view, fileItems } = makeMarkedApp();
    const handle = installWithScopeMarks(app, ({ path }) =>
      excluded && path === "Archive" ? "excluded-folder" : null,
    );
    view.sort();
    const row = fileItems.Archive as Parameters<typeof scopeIconOf>[0];
    const first = scopeIconOf(row);
    expect(first).toBeDefined();

    excluded = false;
    handle.refresh();

    expect(first!.removed).toBe(true);
    expect(scopeIconOf(row)).toBeUndefined();
    handle.uninstall();
  });

  it("re-inserts a badge when the host clears the row shell but keeps the same selfEl", () => {
    const { app, view, fileItems } = makeMarkedApp();
    const handle = installWithScopeMarks(app, ({ path }) =>
      path === "Archive" ? "excluded-folder" : null,
    );
    view.sort();
    const row = fileItems.Archive as Parameters<typeof scopeIconOf>[0] & {
      selfEl: { _spans: unknown[] };
    };
    const first = scopeIconOf(row);
    expect(first).toBeDefined();

    // The host rewrote the row's children while keeping the same shell node:
    // the old badge is detached even though the stored host identity matches.
    (first as unknown as { parentNode: unknown }).parentNode = null;
    row.selfEl._spans.length = 0;
    expect(scopeIconOf(row)).toBeUndefined();

    handle.refresh();

    expect(scopeIconOf(row)).toBeDefined();
    expect(scopeIconOf(row)).not.toBe(first);
    handle.uninstall();
  });

  it("refreshes one row when its file changes on disk", () => {
    const { app, view, realFiles, fileItems } = makeMarkedApp();
    const handle = installWithScopeMarks(app, ({ size }) =>
      size !== undefined && size > 1000 ? "oversized-file" : null,
    );
    view.sort();
    const row = fileItems["big.bin"] as Parameters<typeof scopeIconOf>[0];
    const first = scopeIconOf(row);
    expect(first).toBeDefined();

    (realFiles.get("big.bin") as { stat: { size: number } }).stat.size = 10;
    handle.refreshPath("big.bin");

    expect(first!.removed).toBe(true);
    expect(scopeIconOf(row)).toBeUndefined();
    handle.uninstall();
  });

  it("removes every badge on uninstall", () => {
    const { app, view, fileItems } = makeMarkedApp();
    const handle = installWithScopeMarks(app, ({ path }) =>
      path === "Archive" ? "excluded-folder" : null,
    );
    view.sort();
    const row = fileItems.Archive as Parameters<typeof scopeIconOf>[0];
    const icon = scopeIconOf(row);
    expect(icon).toBeDefined();

    handle.uninstall();

    expect(icon!.removed).toBe(true);
  });

  it("never badges the virtual cloud-only row", () => {
    const parts = makeMarkedApp();
    const { app, view, realFiles, rowOfPath } = parts;
    realFiles.delete("Archive/old.md");
    parts.folders.get("Archive")!.children = [];
    // The host's delete event removes the file row from its index before the
    // next sort; the release record is what keeps a row on screen instead.
    delete parts.fileItems["Archive/old.md"];
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => [{ path: "Archive/old.md", size: 2048 }],
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
      getScopeMark: ({ size }) =>
        size !== undefined && size > 1000 ? "oversized-file" : null,
      getScopeMarkLabel: (mark) => `label:${mark}`,
    });
    view.sort();

    const virtual = rowOfPath("Archive/old.md") as
      | { selfEl: { _spans: Array<{ className: string; removed: boolean }> } }
      | undefined;
    expect(virtual).toBeDefined();
    expect(
      virtual!.selfEl._spans.some(
        (span) => span.className === "easy-sync-scope-mark" && !span.removed,
      ),
    ).toBe(false);
    handle.uninstall();
  });

  it("paints a derived cloud badge on a fully released folder", () => {
    vi.mocked(setIcon).mockClear();
    const { app, view, fileItems } = makeMarkedApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => [],
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
      getFolderReleaseMark: (path) =>
        path === "Archive" ? { label: "all cloud" } : null,
    });
    view.sort();

    const folderRow = fileItems.Archive as Parameters<typeof scopeIconOf>[0];
    const icon = scopeIconOf(folderRow) as unknown as {
      attributes: Record<string, string>;
      classes: Set<string>;
    };
    expect(icon).toBeDefined();
    expect(vi.mocked(setIcon).mock.calls)
      .toContainEqual([icon, "cloud"]);
    expect(icon.attributes["aria-label"]).toBe("all cloud");
    expect(icon.classes.has("is-cloud")).toBe(true);
    // The file inside keeps its own row state; the folder badge is the only
    // addition.
    expect(scopeIconOf(fileItems["Archive/old.md"] as never)).toBeUndefined();
    handle.uninstall();
  });

  it("lets the exclusion badge win over the folder release mark", () => {
    vi.mocked(setIcon).mockClear();
    const { app, view, fileItems } = makeMarkedApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => [],
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
      getScopeMark: ({ path }) =>
        path === "Archive" ? "excluded-folder" : null,
      getScopeMarkLabel: (mark) => `label:${mark}`,
      getFolderReleaseMark: (path) =>
        path === "Archive" ? { label: "all cloud" } : null,
    });
    view.sort();

    const folderRow = fileItems.Archive as Parameters<typeof scopeIconOf>[0];
    const icon = scopeIconOf(folderRow);
    expect(vi.mocked(setIcon).mock.calls)
      .toContainEqual([icon, "circle-slash-2"]);
    expect(vi.mocked(setIcon).mock.calls)
      .not.toContainEqual([icon, "cloud"]);
    handle.uninstall();
  });
});

describe("released folder rows", () => {
  it("owns a released folder's gestures and explains blocked rename/drag", () => {
    const parts = makeApp({ withFolders: ["attachments"] });
    const nativeRename = (parts.fileItems.attachments as { startRename?: unknown })
      .startRename;
    const nativeShell = (parts.fileItems.attachments as {
      selfEl: {
        draggable?: boolean;
        listeners?: Array<{
          type: string;
          fn: (event: unknown) => void;
          capture: boolean;
        }>;
      };
    }).selfEl;
    // The host's drag manager sets `draggable = true` when it renders the row.
    nativeShell.draggable = true;
    const exitRename = vi.fn();
    const blocked = vi.fn();
    Object.assign(parts.view, { exitRename });
    const onFolderContextMenu = vi.fn();
    const handle = installCloudOnlyFileExplorer({
      app: parts.app as never,
      getRecords: () => [{ path: "attachments/a.png", size: 10 }],
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
      getReleasedFolders: () => new Map([["attachments", 1]]),
      getFolderReleaseMark: (path) =>
        path === "attachments" ? { label: "1 cloud" } : null,
      onFolderContextMenu,
      onReleasedFolderMutationBlocked: blocked,
    });

    parts.view.sort();

    const folderRow = parts.rowsOf("/")
      .find((row) => row.file?.path === "attachments") as
      | {
          file?: FakeFile;
          el: { _spans?: Array<{ attributes: Record<string, string> }> };
          selfEl?: { _spans?: Array<{ attributes: Record<string, string> }> };
        }
      | undefined;
    expect(folderRow).toBeDefined();
    expect(Array.isArray(folderRow!.file?.children)).toBe(true);
    // The row is the host's, and it stays in the host index: that entry is what
    // makes `sort()` render the folder and refresh its children.
    expect(parts.fileItems.attachments).toBe(folderRow);
    const hosted = parts.fileItems.attachments as unknown as {
      startRename: () => void;
      collapsed: boolean;
      selfEl: {
        onclick?: unknown;
        oncontextmenu?: unknown;
        draggable?: boolean;
      };
    };
    // While the whole subtree is released the projection owns the row's
    // gestures: rename is replaced and context menu no longer exposes native
    // byte-dependent actions. Drag stays native only so the capture guard sees
    // the real dragstart, cancels it and explains why nothing moved.
    expect(hosted.startRename).not.toBe(nativeRename);
    expect(() => hosted.startRename()).not.toThrow();
    expect(exitRename).toHaveBeenCalledTimes(1);
    expect(blocked).toHaveBeenCalledTimes(1);
    expect(blocked).toHaveBeenCalledWith("attachments");
    const drag = nativeShell.listeners?.find((listener) =>
      listener.type === "dragstart" && listener.capture);
    expect(drag).toBeDefined();
    const dragEvent = {
      preventDefault: vi.fn(),
      stopImmediatePropagation: vi.fn(),
    };
    drag!.fn(dragEvent);
    expect(dragEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(dragEvent.stopImmediatePropagation).toHaveBeenCalledTimes(1);
    expect(blocked).toHaveBeenCalledTimes(2);
    expect(blocked).toHaveBeenLastCalledWith("attachments");
    expect(hosted.selfEl.onclick).toEqual(expect.any(Function));
    expect(hosted.selfEl.oncontextmenu).toEqual(expect.any(Function));
    expect(hosted.selfEl.draggable).toBe(true);

    const clickEvent = {
      target: null,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    } as unknown as MouseEvent;
    (hosted.selfEl.onclick as (event: MouseEvent) => void)(clickEvent);
    expect(clickEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(clickEvent.stopPropagation).toHaveBeenCalledTimes(1);
    expect(hosted.collapsed).toBe(false);

    const menuEvent = {
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    } as unknown as MouseEvent;
    (hosted.selfEl.oncontextmenu as (event: MouseEvent) => void)(menuEvent);
    expect(menuEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(menuEvent.stopPropagation).toHaveBeenCalledTimes(1);
    expect(onFolderContextMenu).toHaveBeenCalledTimes(1);
    expect(onFolderContextMenu).toHaveBeenCalledWith("attachments", menuEvent);
    // The released file lands in the virtual folder's own child container.
    expect(parts.rowOfPath("attachments/a.png")).toBeDefined();
    // The folder row carries the same derived cloud badge as a real folder row.
    const badge = (folderRow!.selfEl ?? folderRow!.el)._spans?.find(
      (icon) => icon.attributes["aria-label"] === "1 cloud",
    );
    expect(badge).toBeDefined();

    handle.uninstall();
    // Uninstall removes the projection, not the host's folder row, and hands
    // every native handler back.
    expect(parts.rowOfPath("attachments")).toBeDefined();
    expect(hosted.startRename).toBe(nativeRename);
    expect(hosted.selfEl.onclick).toBeNull();
    expect(hosted.selfEl.oncontextmenu).toBeUndefined();
    expect(hosted.selfEl.draggable).toBe(true);
  });

  it("keeps the real folder row and its released child when the folder is excluded", () => {
    const parts = makeApp({ withFolders: ["attachments"] });
    const handle = installCloudOnlyFileExplorer({
      app: parts.app as never,
      getRecords: () => [{ path: "attachments/a.png", size: 10 }],
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
      getReleasedFolders: () => new Map([["attachments", 1]]),
      // Excluded from sync: the "all released" proof is unavailable, so only
      // the exclusion badge may appear on the folder row.
      getFolderReleaseMark: () => null,
      getScopeMark: ({ path }) =>
        path === "attachments" ? "excluded-folder" : null,
      getScopeMarkLabel: (mark) => `label:${mark}`,
      onFolderContextMenu: vi.fn(),
    });

    parts.view.sort();

    const folderRow = parts.fileItems.attachments;
    expect(folderRow).toBeDefined();
    expect(parts.rowsOf("/").some((row) => row.file?.path === "attachments"))
      .toBe(true);
    expect(parts.rowsOf("attachments").map((row) => row.file?.path))
      .toEqual(["attachments/a.png"]);

    const icon = scopeIconOf(folderRow as never) as unknown as {
      attributes: Record<string, string>;
    };
    expect(icon).toBeDefined();
    expect(icon.attributes["aria-label"]).toBe("label:excluded-folder");
    handle.uninstall();
  });

  it("hands the folder back to the host when the download lands", () => {
    // Field report 2026-12-14: batch-downloading a released folder made the
    // whole folder disappear until the list was closed and reopened. The host
    // only renders a folder and refreshes its children while the folder's row
    // is in `fileItems`; a projection that also removes that key leaves the
    // folder unrenderable for the rest of the view's life.
    const parts = makeApp({ withFolders: ["attachments"] });
    const originalRow = parts.fileItems.attachments as unknown as {
      startRename: () => void;
      selfEl: { onclick?: unknown; oncontextmenu?: unknown; draggable?: unknown };
    };
    const nativeRename = originalRow.startRename;
    const nativeClick = originalRow.selfEl.onclick;
    const nativeContextMenu = originalRow.selfEl.oncontextmenu;
    originalRow.selfEl.draggable = true;
    let current: CloudOnlyViewRecord[] = [{ path: "attachments/a.png", size: 10 }];
    let released = new Map([["attachments", 1]]);
    const handle = installCloudOnlyFileExplorer({
      app: parts.app as never,
      getRecords: () => current,
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
      getReleasedFolders: () => released,
      getFolderReleaseMark: (path) =>
        path === "attachments" ? { label: "1 cloud" } : null,
    });
    parts.view.sort();
    const hostRow = parts.fileItems.attachments;
    const hosted = hostRow as unknown as {
      startRename?: () => void;
      selfEl: {
        onclick?: unknown;
        oncontextmenu?: unknown;
        draggable?: unknown;
      };
    };
    expect(hostRow).toBeDefined();
    expect(hosted.startRename).not.toBe(nativeRename);
    expect(hosted.selfEl.onclick).toEqual(expect.any(Function));
    expect(hosted.selfEl.draggable).toBe(true);

    // The fetch lands: the host builds its own file row, the record retires and
    // the folder stops being fully released.
    current = [];
    released = new Map();
    parts.addRealFile("attachments/a.png");
    handle.refresh();
    // Native gestures return as soon as the release mark no longer holds.
    expect(hosted.startRename).toBe(nativeRename);
    expect(hosted.selfEl.onclick).toBe(nativeClick);
    expect(hosted.selfEl.oncontextmenu).toBe(nativeContextMenu);
    expect(hosted.selfEl.draggable).toBe(true);
    parts.view.sort();

    expect(parts.fileItems.attachments).toBe(hostRow);
    expect(parts.rowsOf("/").map((row) => row.file?.path))
      .toContain("attachments");
    expect(parts.rowsOf("attachments").map((row) => row.file?.path))
      .toEqual(["attachments/a.png"]);
    handle.uninstall();
  });

  it("heals a folder row an older projection took out of the host index", () => {
    // Until 2026-12-14 the stand-in also deleted the real folder's index entry.
    // The folder then never came back, even across unrelated vault events; the
    // heal runs once per install so an upgraded session recovers without the
    // user reopening the list.
    const parts = makeApp({ withFolders: ["attachments"] });
    delete parts.fileItems.attachments;

    const handle = installCloudOnlyFileExplorer({
      app: parts.app as never,
      getRecords: () => [],
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    parts.view.sort();

    expect(parts.fileItems.attachments).toBeDefined();
    expect(parts.rowsOf("/").map((row) => row.file?.path))
      .toContain("attachments");
    handle.uninstall();
  });

  it("does not revive the deleted host row when a released folder is recreated at the same path", () => {
    // F67: deleting a fully released real folder makes the shell recovery
    // create a new TFolder at the same path. The host then has a new row in
    // `fileItems`, while the projection's old row belongs to the deleted
    // folder. That cached row must retire instead of being inserted next to
    // the live one on the following sort (which showed two folder trees and
    // broke scrolling on the phone).
    const parts = makeApp({ withFolders: ["attachments"] });
    const released = new Map([["attachments", 1]]);
    const handle = installCloudOnlyFileExplorer({
      app: parts.app as never,
      getRecords: () => [{ path: "attachments/a.png", size: 10 }],
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
      getReleasedFolders: () => released,
      getFolderReleaseMark: (path) =>
        path === "attachments" ? { label: "1 cloud" } : null,
      onFolderContextMenu: vi.fn(),
    });
    parts.view.sort();
    const oldRow = parts.fileItems.attachments as { file?: FakeFolder };
    const oldFolder = parts.folders.get("attachments")!;
    expect(oldRow?.file).toBe(oldFolder);
    expect(parts.rowsOf("/").filter((row) => row.file?.path === "attachments"))
      .toHaveLength(1);

    // Host onDelete(oldFolder): the vault unlinks the old folder and the view
    // drops its row from `fileItems`. Its DOM is rebuilt by the next sort.
    const rootFolder = parts.folders.get("/")!;
    rootFolder.children.splice(rootFolder.children.indexOf(oldFolder), 1);
    parts.folders.delete("attachments");
    delete parts.fileItems.attachments;

    // keepReleasedFolderOnDelete -> restoreReleasedFolderShell -> createFolder:
    // a brand new TFolder at the same path, with a brand new host row.
    const newFolder: FakeFolder & { name: string; basename: string } = {
      path: "attachments",
      name: "attachments",
      basename: "attachments",
      children: [],
    };
    parts.folders.set("attachments", newFolder);
    rootFolder.children.push(newFolder);
    (parts.view as { onCreate: (file: unknown) => unknown }).onCreate(newFolder);
    const newRow = parts.fileItems.attachments;
    expect(newRow).toBeDefined();
    expect(newRow).not.toBe(oldRow);

    // The first projection pass after recreation can arrive from a refresh
    // (badge/record change) rather than from the host's own sort.
    handle.refresh();
    parts.view.sort();

    const rows = parts.rowsOf("/").filter((row) => row.file?.path === "attachments");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toBe(newRow);
    expect(oldRow).not.toBe(undefined);
    expect(rows).not.toContain(oldRow);
    // Later sorts and refreshes keep the single live row; they never insert
    // the dead folder row again.
    parts.view.sort();
    handle.refresh();
    parts.view.sort();
    expect(parts.rowsOf("/").filter((row) => row.file?.path === "attachments"))
      .toEqual([newRow]);
    handle.uninstall();
  });

  it("rebinds released subfolders to the recovered tree instead of the deleted rows", () => {
    const parts = makeApp({ withFolders: ["attachments", "attachments/sub"] });
    const released = new Map([["attachments", 2], ["attachments/sub", 1]]);
    const handle = installCloudOnlyFileExplorer({
      app: parts.app as never,
      getRecords: () => [
        { path: "attachments/a.png", size: 10 },
        { path: "attachments/sub/b.png", size: 10 },
      ],
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
      getReleasedFolders: () => released,
      getFolderReleaseMark: (path) =>
        released.has(path) ? { label: "cloud" } : null,
      onFolderContextMenu: vi.fn(),
    });
    parts.view.sort();
    const oldRootRow = parts.fileItems.attachments;
    const oldSubRow = parts.fileItems["attachments/sub"];
    expect(parts.rowsOf("attachments").map((row) => row.file?.path))
      .toContain("attachments/sub");

    // Delete the whole old tree, then recreate it bottom-up as the shell
    // recovery's sequential createFolder calls do.
    const rootFolder = parts.folders.get("/")!;
    const oldRootFolder = parts.folders.get("attachments")!;
    rootFolder.children.splice(rootFolder.children.indexOf(oldRootFolder), 1);
    parts.folders.delete("attachments");
    parts.folders.delete("attachments/sub");
    delete parts.fileItems.attachments;
    delete parts.fileItems["attachments/sub"];
    const newRoot: FakeFolder & { name: string; basename: string } = {
      path: "attachments",
      name: "attachments",
      basename: "attachments",
      children: [],
    };
    parts.folders.set("attachments", newRoot);
    rootFolder.children.push(newRoot);
    (parts.view as { onCreate: (file: unknown) => unknown }).onCreate(newRoot);
    const newSub: FakeFolder & { name: string; basename: string } = {
      path: "attachments/sub",
      name: "sub",
      basename: "sub",
      children: [],
    };
    newRoot.children.push(newSub);
    parts.folders.set("attachments/sub", newSub);
    (parts.view as { onCreate: (file: unknown) => unknown }).onCreate(newSub);
    const newRootRow = parts.fileItems.attachments;
    const newSubRow = parts.fileItems["attachments/sub"];
    expect(newRootRow).not.toBe(oldRootRow);
    expect(newSubRow).not.toBe(oldSubRow);

    handle.refresh();
    parts.view.sort();
    parts.view.sort();

    expect(parts.rowsOf("/").filter((row) => row.file?.path === "attachments"))
      .toEqual([newRootRow]);
    const subRows = parts.rowsOf("attachments")
      .filter((row) => row.file?.path === "attachments/sub");
    expect(subRows).toEqual([newSubRow]);
    expect(subRows).not.toContain(oldSubRow);
    handle.uninstall();
  });

  it("still removes a stand-in row for a folder the vault no longer has", () => {
    // Only a released folder without a vault object needs the stand-in; when
    // the mark drops, that row must leave the container again.
    const parts = makeApp({ withFolders: ["attachments"] });
    let released = true;
    const handle = installCloudOnlyFileExplorer({
      app: parts.app as never,
      getRecords: () => [{ path: "ghost/a.png", size: 10 }],
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
      getReleasedFolders: () => released
        ? new Map([["ghost", 1]])
        : new Map(),
      getFolderReleaseMark: () => null,
    });
    parts.view.sort();
    expect(parts.rowOfPath("ghost")).toBeDefined();
    expect(parts.fileItems.ghost).toBeUndefined();

    released = false;
    handle.refresh();

    expect(parts.rowOfPath("ghost")).toBeUndefined();
    handle.uninstall();
  });

  it("explains refused drag and rename on a released stand-in folder row", () => {
    const parts = makeApp({ withFolders: ["attachments"] });
    const exitRename = vi.fn();
    Object.assign(parts.view, { exitRename });
    const blocked = vi.fn();
    const handle = installCloudOnlyFileExplorer({
      app: parts.app as never,
      getRecords: () => [{ path: "ghost/a.png", size: 10 }],
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
      getReleasedFolders: () => new Map([["ghost", 1]]),
      getFolderReleaseMark: () => null,
      onReleasedFolderMutationBlocked: blocked,
    });
    parts.view.sort();

    const row = parts.rowOfPath("ghost") as {
      selfEl: {
        draggable?: boolean;
        listeners?: Array<{
          type: string;
          fn: (event: unknown) => void;
          capture: boolean;
        }>;
      };
      startRename?: () => void;
    };

    expect(row.selfEl.draggable).toBe(true);
    row.startRename?.();
    expect(exitRename).toHaveBeenCalledTimes(1);
    expect(blocked).toHaveBeenCalledWith("ghost");

    const drag = row.selfEl.listeners?.find((listener) =>
      listener.type === "dragstart" && listener.capture);
    expect(drag).toBeDefined();
    const event = {
      preventDefault: vi.fn(),
      stopImmediatePropagation: vi.fn(),
    };
    drag!.fn(event);
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(event.stopImmediatePropagation).toHaveBeenCalledTimes(1);
    expect(blocked).toHaveBeenCalledTimes(2);
    handle.uninstall();
  });
});
