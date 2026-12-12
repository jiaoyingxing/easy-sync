import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("obsidian", async (importOriginal) => {
  const actual = await importOriginal<typeof import("obsidian")>();
  return { ...actual, setIcon: vi.fn() };
});
import { setIcon } from "obsidian";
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
 * - `onCreate` 负责造行并登记 `fileItems[path]`（本模块造完立刻撤销登记）；
 * - `sort()` 逐个容器调用 `setChildren(view.getSortedFolderItems(folder))`。
 */

function makeEl(): {
  children: unknown[];
  className: string;
  classes: Set<string>;
  dataset: Record<string, string>;
  parentNode: null;
  appendChild: (child: unknown) => unknown;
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
} {
  const el = {
    children: [] as unknown[],
    className: "",
    dataset: {} as Record<string, string>,
    parentNode: null,
    removed: false,
    remove() {
      el.removed = true;
    },
    appendChild(child: unknown) {
      el.children.push(child);
      return child;
    },
    _spans: [] as unknown[],
    classes: new Set<string>(),
    querySelector: () => null,
    createSpan(options?: { cls?: string; attr?: Record<string, string> }) {
      const span = makeEl();
      if (options?.cls) span.className = options.cls;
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
    folders.set(path, { path, children: [] });
  }
  const containers = new Map<string, HostContainer>();
  const realFiles = new Map<string, FakeFile>();
  const realFile = { path: "a.md", name: "a.md", basename: "a", extension: "md" };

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
            const row = makeFakeRow(fake.path);
            // The host keeps the file object it was handed, on the row.
            (row as { file?: unknown }).file = fake;
            rows.push(row);
            fileItems[fake.path] = row;
            return row;
          },
        }),
  });
  if (options.withGetSorted === false) {
    delete (viewProto as { getSortedFolderItems?: unknown }).getSortedFolderItems;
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

  const sort = vi.fn(() => {
    for (const [path] of folders) {
      const container = containerFor(path);
      container.setChildren(
        (view as { getSortedFolderItems?: (f: { path: string }) => unknown[] })
          .getSortedFolderItems?.({ path }) ?? [],
      );
    }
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

  it("disables rename on the injected row", () => {
    // F2 would turn the title into a contenteditable input and then hand the
    // fake file to the host rename, which throws from a timeout and freezes the
    // row in rename state.
    const { app, view, rowOfPath } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate: () => undefined,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    view.sort();
    const injected = rowOfPath("attachments/report.pdf") as {
      startRename?: () => void;
    };
    expect(injected).toBeDefined();
    expect(() => injected.startRename?.()).not.toThrow();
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
    expect(container.children).toEqual([]);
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

  it("passes the scope-excluded fact into the status label without naming the file", () => {
    const { app, view, rowOfPath } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => [{
        path: "attachments/excluded.pdf",
        size: 1,
        state: "released",
        scopeExcluded: true,
      }],
      onActivate: () => undefined,
      getStatusLabel: (state, scopeExcluded) => `label:${state}:${scopeExcluded}`,
      onContextMenu: () => undefined,
    });
    view.sort();

    const row = rowOfPath("attachments/excluded.pdf") as {
      selfEl: { _spans: Array<{ attributes: Record<string, string> }> };
    };
    const label = row.selfEl._spans[0]!.attributes["aria-label"];
    expect(label).toBe("label:released:true");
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
});
