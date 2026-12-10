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
 * 能在这里可靠判断的两件事：宿主形状不认识时**整体不安装**，以及安装后
 * 卸载能把宿主方法恢复原样。这两条正是「宿主改版不能让文件列表坏掉」的
 * 安全阀。下面的元素替身只实现本模块用到的几个方法。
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
    // (verified 2026-12-01), so the stub must not pretend it does. `selfEl` is
    // the element that actually survives the host's re-render.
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
}

function makeApp(options: FakeViewOptions = {}) {
  const rows: Array<ReturnType<typeof makeFakeRow>> = [];
  const fileItems: Record<string, unknown> = {};
  const folderItems: Record<string, unknown[]> = { "": [] };
  /** Real vault content, by path. Empty unless a test puts a file there. */
  const realFiles = new Map<string, unknown>();
  const realFile = { path: "a.md", name: "a.md", basename: "a", extension: "md" };

  const view = {
    fileItems,
    files: new Map<object, unknown>(),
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
    ...(options.withGetSorted === false
      ? {}
      : {
          // The real host takes a TFolder and reads `.path` off it; modelling
          // the stub the same way is what caught the wrong signature.
          getSortedFolderItems: (folder: { path: string }) =>
            folderItems[folder.path] ?? [],
        }),
    requestSort: vi.fn(),
    // The real `sort()` re-enumerates every folder and therefore calls the
    // patched `getSortedFolderItems`. Modelling that is what makes "install
    // projects immediately" observable here.
    sort: vi.fn(() => {
      (view as unknown as {
        getSortedFolderItems?: (folder: { path: string }) => unknown[];
      }).getSortedFolderItems?.({ path: "attachments" });
    }),
    containerEl: { isShown: () => true },
  };

  const app = {
    workspace: {
      getLeavesOfType: () => [{ view }],
    },
    vault: {
      getFiles: () => [realFile],
      getAbstractFileByPath: (path: string) => realFiles.get(path) ?? null,
    },
  };
  return { app, view, rows, fileItems, folderItems, realFiles };
}

function folder(path: string) {
  return { path } as never;
}

const records: CloudOnlyViewRecord[] = [
  { path: "attachments/report.pdf", size: 5 * 1024 * 1024 },
];

describe("cloud-only file-list projection", () => {
  it("does not install when the host shape is missing a needed method", () => {
    // A host build that renamed `getSortedFolderItems` must degrade to "feature
    // off", not to a half-patched file list.
    for (const options of [
      { withOnCreate: false },
      { withGetSorted: false },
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

  it("installs and appends a row for a released file in its parent folder", () => {
    const { app, view } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate: () => undefined,
        getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    expect(handle.installed).toBe(true);

    const items = view.getSortedFolderItems(folder("attachments")) as unknown[];
    expect(items).toHaveLength(1);
    // The array must never contain a hole: the host's layout engine reads
    // `info` off every entry and one undefined takes the list down.
    expect(items[0]).toBeDefined();
    handle.uninstall();
  });

  it("does not project a released file into an unrelated folder", () => {
    const { app, view } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate: () => undefined,
        getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });

    expect(view.getSortedFolderItems(folder("notes"))).toEqual([]);
    handle.uninstall();
  });

  it("disables rename on the injected row", () => {
    // F2 would turn the title into a contenteditable input and then hand the
    // fake file to the host rename, which throws from a timeout and freezes
    // the row in rename state.
    const { app, view } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate: () => undefined,
        getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    view.getSortedFolderItems(folder("attachments"));
    const injected = view.fileItems["attachments/report.pdf"] as {
      startRename?: () => void;
    };
    expect(injected).toBeDefined();
    // The module replaces the row's rename entry with a no-op; calling it must
    // not reach the host (which would throw from a timeout and freeze the row).
    expect(() => injected.startRename?.()).not.toThrow();
    handle.uninstall();
  });

  it("restores every patched method on uninstall", () => {
    const { app, view } = makeApp();
    const original = view.getSortedFolderItems;
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate: () => undefined,
        getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    const patched = view.getSortedFolderItems;
    expect(patched).not.toBe(original);

    handle.uninstall();

    // The original reference must be back. On this host the method is an own
    // instance method, so restoring the captured original is the contract
    // (deleting the property would leave the list unable to enumerate at all).
    expect(view.getSortedFolderItems).not.toBe(patched);
    expect(view.getSortedFolderItems(folder("attachments"))).toEqual([]);
  });

  it("puts the status icon on the row shell, not in a slot the host rewrites", () => {
    // Verified live 2026-12-01: the host calls `setText` on both `innerEl` and
    // `tagEl` on every render, so an icon appended to either one is erased.
    // `selfEl` (the `.nav-file-title` element) survives, and the stylesheet
    // positions the icon absolutely so the row height cannot change.
    const { app, view, fileItems } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate: () => undefined,
        getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    view.getSortedFolderItems(folder("attachments"));

    const row = fileItems["attachments/report.pdf"] as {
      selfEl: { _spans: unknown[] };
      innerEl: { _spans: unknown[] };
      tagEl: { _spans: unknown[] };
    };
    expect(row).toBeDefined();
    expect(row.selfEl._spans.length).toBeGreaterThan(0);
    // Neither of the host-rewritten slots may receive the icon.
    expect(row.innerEl._spans).toHaveLength(0);
    expect(row.tagEl._spans).toHaveLength(0);
    handle.uninstall();
  });

  it("never projects a row for a path that still has a real local file", () => {
    // The record can outlive an actual re-download (or a manual restore) for
    // one round. Injecting a second row would duplicate the entry and the
    // host's onCreate guard would then drop the REAL file's own row.
    const { app, view, realFiles } = makeApp();
    realFiles.set("attachments/report.pdf", {
      path: "attachments/report.pdf",
      name: "report.pdf",
      basename: "report",
    });
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate: () => undefined,
        getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });

    expect(view.getSortedFolderItems(folder("attachments"))).toHaveLength(0);
    handle.uninstall();
  });

  it("hands the path key back to the host when the bytes land", () => {
    // Field defect 2026-12-01: our stand-in occupied `fileItems[path]`, so the
    // host's own `onCreate` skipped the real file, and dropping the record then
    // removed the stand-in — leaving the path with NO row even though the file
    // was on disk. The handover must create the host's own row.
    const { app, view, fileItems, realFiles } = makeApp();
    let current = [...records];
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => current,
      onActivate: () => undefined,
        getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    expect(fileItems["attachments/report.pdf"]).toBeDefined();

    // The download lands: the vault now holds the real file, then the record is
    // retired and the projection refreshes.
    const real = {
      path: "attachments/report.pdf",
      name: "report.pdf",
      basename: "report",
      extension: "pdf",
    };
    realFiles.set("attachments/report.pdf", real);
    current = [];
    handle.refresh();

    const row = fileItems["attachments/report.pdf"] as { file?: unknown };
    expect(row).toBeDefined();
    // The host rebuilt its own row for the real file (our stand-in is gone).
    expect(row.file).toBe(real);
    handle.uninstall();
  });

  it("projects a top-level file even though the host spells the root as /", () => {
    // Verified live: the host's root folder reports `path === "/"` while a
    // top-level file's parent is "". Without normalization every release at the
    // vault root silently disappeared.
    const { app, view } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => [{ path: "root-release.pdf", size: 2 * 1024 * 1024 }],
      onActivate: () => undefined,
        getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });

    const items = view.getSortedFolderItems(folder("/")) as unknown[];
    expect(items).toHaveLength(1);
    handle.uninstall();
  });

  it("opens the detail card on a row click and keeps double click inert", () => {
    // A release is not a delete: clicking the row must explain the file, not
    // open an empty editor tab for a file whose bytes are not on disk. Double
    // click is not a download gesture (2026-12-04: mis-touch); it must not
    // activate the row a second time either.
    const onActivate = vi.fn();
    const { app, view, fileItems } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    view.getSortedFolderItems(folder("attachments"));

    const row = fileItems["attachments/report.pdf"] as {
      selfEl: {
        listeners: Array<{ type: string; fn: (e: unknown) => void; capture: boolean }>;
        ondblclick: ((event: unknown) => void) | undefined;
      };
    };
    const clickListener = row.selfEl.listeners.find(
      (entry) => entry.type === "click",
    );
    expect(clickListener).toBeDefined();
    // Capture phase: the host's own handler is already bound, so a bubble-phase
    // listener would lose the race and the tab would still be created.
    expect(clickListener!.capture).toBe(true);

    let prevented = false;
    clickListener!.fn({
      preventDefault: () => { prevented = true; },
      stopPropagation: () => undefined,
    });
    expect(prevented).toBe(true);
    expect(onActivate).toHaveBeenCalledWith("attachments/report.pdf");
    expect(onActivate).toHaveBeenCalledTimes(1);

    // Double click is kept away from the host (no empty tab) but starts no
    // transfer and opens nothing else.
    expect(row.selfEl.ondblclick).toBeDefined();
    let dblPrevented = false;
    let dblStopped = false;
    row.selfEl.ondblclick!({
      preventDefault: () => { dblPrevented = true; },
      stopPropagation: () => { dblStopped = true; },
    });
    expect(dblPrevented).toBe(true);
    expect(dblStopped).toBe(true);
    expect(onActivate).toHaveBeenCalledTimes(1);
    handle.uninstall();
  });

  it("binds exactly one click listener no matter how often the folder re-renders", () => {
    // Field regression 2026-12-01: "点一次就出现N多个弹窗". `decorateRow` runs
    // on every projection and the row object is reused, but `addEventListener`
    // accumulates while `onclick` / `ondblclick` overwrite. Each re-sort
    // therefore added one more capture-phase handler, so a single click fired
    // N times and opened N identical cards.
    const onActivate = vi.fn();
    const { app, view, fileItems } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });

    // Re-render the same folder several times: the host does this on every
    // sort, expand/collapse and layout change.
    for (let i = 0; i < 5; i += 1) {
      view.getSortedFolderItems(folder("attachments"));
    }

    const row = fileItems["attachments/report.pdf"] as {
      selfEl: {
        listeners: Array<{ type: string; fn: (e: unknown) => void }>;
      };
    };
    const clickListeners = row.selfEl.listeners.filter(
      (entry) => entry.type === "click",
    );
    expect(clickListeners).toHaveLength(1);

    // One click must reach the detail card exactly once.
    clickListeners[0]!.fn({
      preventDefault: () => undefined,
      stopPropagation: () => undefined,
    });
    expect(onActivate).toHaveBeenCalledTimes(1);
    expect(onActivate).toHaveBeenCalledWith("attachments/report.pdf");
    handle.uninstall();
  });

  it("rebinds after the host replaces the row element", () => {
    // The guard marker lives on the element, not on the row object: the host
    // can rebuild `selfEl`, and the replacement has no marker and no listener,
    // so it must be bound again or the row would go inert.
    const onActivate = vi.fn();
    const { app, view, fileItems } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate,
      getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    view.getSortedFolderItems(folder("attachments"));

    const row = fileItems["attachments/report.pdf"] as {
      selfEl: ReturnType<typeof makeEl>;
    };
    // Simulate the host swapping in a fresh element: new element, empty
    // dataset, no listeners.
    const freshSelfEl = makeEl();
    freshSelfEl.className = "tree-item-self nav-file-title";
    row.selfEl = freshSelfEl;

    view.getSortedFolderItems(folder("attachments"));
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
    // Regression: rows were cached per folder, so a folder holding several
    // released files showed only one row and the rest silently vanished —
    // which reads to the user as "my files were deleted".
    const { app, view } = makeApp();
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

    const items = view.getSortedFolderItems(folder("attachments")) as Array<{
      file?: { path?: string };
    }>;
    expect(items).toHaveLength(3);
    expect(new Set(items.map((row) => row?.file?.path ?? row))).toHaveProperty(
      "size",
      3,
    );
    handle.uninstall();
  });

  it("reports no-view (retryable) when the explorer is not mounted yet", () => {
    // Mobile opens the file list in a drawer, long after layout-ready. That is
    // a timing state, not an unsupported host: the caller must be told to
    // retry rather than caching a permanent failure.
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
    const { app, view } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => current,
      onActivate: () => undefined,
        getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    expect(view.getSortedFolderItems(folder("attachments"))).toHaveLength(1);

    current = [];
    handle.refresh();

    expect(view.getSortedFolderItems(folder("attachments"))).toHaveLength(0);
    handle.uninstall();
  });

  it("survives a throwing getSortedFolderItems by falling back to the original", () => {
    const errors: string[] = [];
    const { app, view } = makeApp();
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

    // The projection must still answer with the real items; an exception here
    // would blank the whole file list.
    expect(() => view.getSortedFolderItems(folder("attachments"))).not.toThrow();
    expect(errors.length).toBeGreaterThan(0);
    handle.uninstall();
  });

  it("projects immediately on install, without waiting for a host re-sort", () => {
    // Field defect 2026-12-01: on a warm start the list is already drawn and a
    // patch alone changes nothing — released files stayed invisible until an
    // unrelated vault event re-sorted the list. Installing must project.
    // 2026-12-02: the projection now calls the host's `sort()` directly and no
    // longer also schedules `requestSort()` — the host schedules its own sort
    // on every create/delete, so the extra throttled pass was a second visible
    // reflow of the whole tree.
    const { app, view, fileItems } = makeApp();

    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate: () => undefined,
        getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });

    expect(view.sort).toHaveBeenCalled();
    expect(fileItems["attachments/report.pdf"]).toBeDefined();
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
    const sortCalls = view.sort.mock.calls.length;
    expect(sortCalls).toBe(1);

    current = [{ ...current[0], state: "downloading" }];
    handle.refresh();
    expect(view.sort.mock.calls.length).toBe(sortCalls);

    current = [{ ...current[0], state: "released" }];
    handle.refresh();
    expect(view.sort.mock.calls.length).toBe(sortCalls);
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
    const initial = view.sort.mock.calls.length;

    current = [{ path: "attachments/report.pdf", size: 5 * 1024 * 1024, mtime: 1000 }];
    handle.refresh();
    expect(view.sort.mock.calls.length).toBeGreaterThan(initial);

    const afterAdd = view.sort.mock.calls.length;
    current = [{ ...current[0], mtime: 2000 }];
    handle.refresh();
    expect(view.sort.mock.calls.length).toBeGreaterThan(afterAdd);

    const afterMtime = view.sort.mock.calls.length;
    current = [];
    handle.refresh();
    expect(view.sort.mock.calls.length).toBeGreaterThan(afterMtime);
    handle.uninstall();
  });

  it("lets the host's own comparator place the released row among its siblings", () => {
    // "Looks like it was always there" includes the order. The stand-in joins
    // the folder's children for the synchronous projection call only, so the
    // host's comparator (alphabetical here) places it like a real file.
    const { app, view, fileItems } = makeApp();
    const realChild = (name: string) => ({
      path: `attachments/${name}`,
      name,
      basename: name.replace(/\.pdf$/, ""),
      extension: "pdf",
      stat: { mtime: 1, ctime: 1, size: 1 },
    });
    const a = realChild("a.pdf");
    const z = realChild("z.pdf");
    (view as { onCreate?: (file: unknown) => unknown }).onCreate!(a);
    (view as { onCreate?: (file: unknown) => unknown }).onCreate!(z);
    // Host-shaped folder: the real view sorts `children` then maps fileItems.
    const hostFolder = {
      path: "attachments",
      children: [z, a] as unknown[],
    };
    view.getSortedFolderItems = ((target: typeof hostFolder) =>
      target.children
        .slice()
        .sort((left, right) =>
          (left as { basename: string }).basename.localeCompare(
            (right as { basename: string }).basename,
          ))
        .map((child) => fileItems[(child as { path: string }).path])
        .filter(Boolean)) as never;

    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => [
        { path: "attachments/m.pdf", size: 1024, mtime: 5 },
      ],
      onActivate: () => undefined,
        getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });

    const order = (view.getSortedFolderItems(hostFolder as never) as Array<{
      file?: { basename?: string };
    }>).map((row) => row.file?.basename);
    expect(order).toEqual(["a", "m", "z"]);
    // The stand-in never stays in the folder's children after the call.
    expect(hostFolder.children).toHaveLength(2);
    handle.uninstall();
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

    // The host replaced the explorer: our patch lives on the old instance.
    leaves[0] = { view: { getSortedFolderItems: () => [] } };
    expect(handle.refreshIfLive()).toBe(false);
    handle.uninstall();
  });

  it("does not double-patch the same view", () => {
    // install → refresh can race (layout-change). A second install must reuse
    // the first handle: patching again would capture the wrapper as "the
    // original" and uninstall would restore the wrapper, not the host method.
    const { app, view } = makeApp();
    const first = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate: () => undefined,
        getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    const patched = view.getSortedFolderItems;
    const second = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => records,
      onActivate: () => undefined,
        getStatusLabel: () => "status",
      onContextMenu: () => undefined,
    });
    expect(second).toBe(first);
    expect(view.getSortedFolderItems).toBe(patched);

    first.uninstall();
    // The wrapper is gone (the restored reference is the bound original).
    expect(view.getSortedFolderItems).not.toBe(patched);
    expect(view.getSortedFolderItems(folder("attachments"))).toEqual([]);
  });

  it("shows one coarse icon and class per row state", () => {
    // The list owns exactly one icon per row: blue cloud (released), blue
    // download (fetching), orange cloud-off (gone from the cloud). Details stay
    // in the sidebar panel; this slot only answers "what stage is this file".
    const rows: CloudOnlyViewRecord[] = [
      { path: "attachments/released.pdf", size: 1, state: "released" },
      { path: "attachments/downloading.pdf", size: 1, state: "downloading" },
      { path: "attachments/missing.pdf", size: 1, state: "missing" },
    ];
    vi.mocked(setIcon).mockClear();
    const { app, view, fileItems } = makeApp();
    const handle = installCloudOnlyFileExplorer({
      app: app as never,
      getRecords: () => rows,
      onActivate: () => undefined,
      getStatusLabel: (state) => `label:${state}`,
      onContextMenu: () => undefined,
    });

    const iconOf = (path: string) => {
      const row = fileItems[path] as { selfEl: { _spans: Array<{
        classes: Set<string>;
        attributes: Record<string, string>;
      }> } };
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
    // The tooltip carries only the state: the row title, pointer and selection
    // already identify the file (2026-12-10 UI review).
    expect(iconOf("attachments/released.pdf").attributes["aria-label"])
      .toBe("label:released");
    handle.uninstall();
  });

  it("passes the scope-excluded fact into the status label without naming the file", () => {
    const { app, fileItems } = makeApp();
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

    const row = fileItems["attachments/excluded.pdf"] as {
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
    const appParts = makeApp();
    const { view, realFiles } = appParts;
    const create = (path: string) =>
      (view as unknown as { onCreate: (file: { path: string }) => unknown })
        .onCreate({ path });
    create("Archive");
    create("Archive/old.md");
    create("big.bin");
    create("notes.md");
    realFiles.set("Archive", { path: "Archive", children: [] });
    realFiles.set("Archive/old.md", {
      path: "Archive/old.md",
      stat: { size: 10 },
    });
    realFiles.set("big.bin", { path: "big.bin", stat: { size: 2048 } });
    realFiles.set("notes.md", { path: "notes.md", stat: { size: 10 } });
    return appParts;
  }

  it("marks an excluded folder root and an oversized file, not the folder's contents", () => {
    vi.mocked(setIcon).mockClear();
    const { app, fileItems } = makeMarkedApp();
    const handle = installWithScopeMarks(app, ({ path, size }) => {
      if (path === "Archive") return "excluded-folder";
      if (path.startsWith("Archive/")) return null;
      return size !== undefined && size > 1000 ? "oversized-file" : null;
    });

    const folderRow = fileItems.Archive as Parameters<typeof scopeIconOf>[0];
    const childRow = fileItems["Archive/old.md"] as Parameters<typeof scopeIconOf>[0];
    const bigRow = fileItems["big.bin"] as Parameters<typeof scopeIconOf>[0];
    const normalRow = fileItems["notes.md"] as Parameters<typeof scopeIconOf>[0];
    expect(scopeIconOf(folderRow)).toBeDefined();
    // Only the configured root carries the badge; descendants are covered by
    // the folder's own mark, which keeps the list quiet.
    expect(scopeIconOf(childRow)).toBeUndefined();
    expect(scopeIconOf(bigRow)).toBeDefined();
    expect(scopeIconOf(normalRow)).toBeUndefined();

    // The same glyph the sidebar uses for "skipped by configuration".
    const calls = vi.mocked(setIcon).mock.calls;
    expect(calls).toContainEqual([scopeIconOf(folderRow), "circle-slash-2"]);
    expect(calls).toContainEqual([scopeIconOf(bigRow), "circle-slash-2"]);

    // The icon is not interactive, so the tooltip is the only explanation. It
    // carries the reason only; the row title already names the object.
    const icon = scopeIconOf(folderRow) as unknown as {
      attributes: Record<string, string>;
    };
    expect(icon.attributes["aria-label"]).toBe("label:excluded-folder");
    handle.uninstall();
  });

  it("does not stack badges when the folder is projected again", () => {
    const { app, view, fileItems, folderItems } = makeMarkedApp();
    const handle = installWithScopeMarks(app, ({ path }) =>
      path === "Archive" ? "excluded-folder" : null,
    );
    const row = fileItems.Archive as { selfEl: { _spans: unknown[] } };
    const before = row.selfEl._spans.length;
    expect(before).toBe(1);

    folderItems[""] = [row];
    for (let i = 0; i < 3; i += 1) {
      view.getSortedFolderItems(folder(""));
    }
    expect(row.selfEl._spans).toHaveLength(before);
    handle.uninstall();
  });

  it("removes badges when the rule stops matching", () => {
    let excluded = true;
    const { app, fileItems } = makeMarkedApp();
    const handle = installWithScopeMarks(app, ({ path }) =>
      excluded && path === "Archive" ? "excluded-folder" : null,
    );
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
    const { app, realFiles, fileItems } = makeMarkedApp();
    const handle = installWithScopeMarks(app, ({ size }) =>
      size !== undefined && size > 1000 ? "oversized-file" : null,
    );
    const row = fileItems["big.bin"] as Parameters<typeof scopeIconOf>[0];
    const first = scopeIconOf(row);
    expect(first).toBeDefined();

    // The file shrank below the ceiling: the mark must not survive the event.
    (realFiles.get("big.bin") as { stat: { size: number } }).stat.size = 10;
    handle.refreshPath("big.bin");

    expect(first!.removed).toBe(true);
    expect(scopeIconOf(row)).toBeUndefined();
    handle.uninstall();
  });

  it("removes every badge on uninstall", () => {
    const { app, fileItems } = makeMarkedApp();
    const handle = installWithScopeMarks(app, ({ path }) =>
      path === "Archive" ? "excluded-folder" : null,
    );
    const row = fileItems.Archive as Parameters<typeof scopeIconOf>[0];
    const icon = scopeIconOf(row);
    expect(icon).toBeDefined();

    handle.uninstall();

    expect(icon!.removed).toBe(true);
  });

  it("never badges the virtual cloud-only row", () => {
    const { app, view, realFiles } = makeMarkedApp();
    realFiles.delete("Archive/old.md");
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

    const items = view.getSortedFolderItems(folder("Archive")) as Array<{
      selfEl: { _spans: Array<{ className: string; removed: boolean }> };
      file?: { path?: string };
    }>;
    const virtual = items.find((row) => row.file?.path === "Archive/old.md");
    expect(virtual).toBeDefined();
    // The row keeps its cloud-only status icon and gains no exclusion badge.
    expect(
      virtual!.selfEl._spans.some(
        (span) => span.className === "easy-sync-scope-mark" && !span.removed,
      ),
    ).toBe(false);
    handle.uninstall();
  });
});
