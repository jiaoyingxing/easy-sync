import { describe, expect, it, vi } from "vitest";
import { ButtonComponent, DropdownComponent, Notice, TFile, TFolder } from "obsidian";
import { I18n } from "../src/i18n";
import type EasySyncPlugin from "../src/main";
import {
  mutationRecoveryStatusDetail,
  mutationRecoveryStatusLabel,
  mutationRecoveryTopStatusLabel,
  type MutationRecoveryDisplayState,
} from "../src/ui/mutation-recovery-presentation";
import {
  StatusRibbonController,
  type StatusRibbonControllerPorts,
} from "../src/ui/status-ribbon-controller";
import { resolveConflictRemoteDownloader } from "../src/ui/conflict-detail-modal";
import { EasySyncSyncView } from "../src/ui/sync-view";
import { buildLoginPage } from "../src/ui/settings/pages/login";
import { renderSyncModeRow } from "../src/ui/settings/sync-mode";
import { applyLocalOnlyIgnoredRow } from "../src/ui/settings-page-rows";
import type { SettingsPageRowHost } from "../src/ui/settings-page-rows";
import { SyncActionType } from "../src/sync/types";

/** Minimal DOM stand-in: only what the sidebar fold/row tests touch. */
class FakeElement {
  readonly tagName: string;
  className = "";
  children: FakeElement[] = [];
  dataset: Record<string, string> = {};
  attributes: Record<string, string> = {};
  listeners: Record<string, Array<(...args: unknown[]) => unknown>> = {};
  textContent = "";
  disabled = false;
  hidden = false;
  open = false;
  removed = false;
  parentNode: FakeElement | null = null;
  parentElement: FakeElement | null = null;
  ownerDocument = {
    activeElement: null,
    defaultView: { innerHeight: 800 },
  };
  style = {
    height: "",
    setProperty: (): void => undefined,
    removeProperty: (): void => undefined,
  };

  constructor(tag = "div", className = "") {
    this.tagName = tag.toUpperCase();
    this.className = className;
  }

  get classList() {
    const tokens = (): string[] =>
      this.className.split(/\s+/).filter(Boolean);
    return {
      add: (...names: string[]): void => {
        for (const name of names) {
          if (!tokens().includes(name)) {
            this.className = [...tokens(), name].join(" ");
          }
        }
      },
      remove: (...names: string[]): void => {
        this.className = tokens().filter((t) => !names.includes(t)).join(" ");
      },
      contains: (name: string): boolean => tokens().includes(name),
    };
  }

  addClass(...names: string[]): this {
    this.classList.add(...names);
    return this;
  }
  removeClass(...names: string[]): this {
    this.classList.remove(...names);
    return this;
  }
  toggleClass(name: string, on?: boolean): this {
    if (on === false) this.classList.remove(name);
    else if (on === true) this.classList.add(name);
    else if (this.classList.contains(name)) this.classList.remove(name);
    else this.classList.add(name);
    return this;
  }
  setText(text: string): this {
    this.textContent = text;
    return this;
  }
  setAttribute(name: string, value: string): void {
    this.attributes[name] = String(value);
    if (name === "open") this.open = true;
  }
  removeAttribute(name: string): void {
    delete this.attributes[name];
    if (name === "open") this.open = false;
  }
  setAttr(name: string, value: string): this {
    this.setAttribute(name, value);
    return this;
  }
  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null;
  }
  addEventListener(type: string, fn: (...args: unknown[]) => unknown): void {
    (this.listeners[type] ??= []).push(fn);
  }
  removeEventListener(type: string, fn: (...args: unknown[]) => unknown): void {
    const list = this.listeners[type];
    if (!list) return;
    const index = list.indexOf(fn);
    if (index >= 0) list.splice(index, 1);
  }
  appendChild<T extends FakeElement>(child: T): T {
    child.parentNode = this;
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  insertBefore<T extends FakeElement>(child: T, reference: FakeElement | null): T {
    child.parentNode = this;
    child.parentElement = this;
    const index = reference ? this.children.indexOf(reference) : -1;
    if (index < 0) this.children.push(child);
    else this.children.splice(index, 0, child);
    return child;
  }
  before(node: FakeElement): void {
    if (!this.parentNode) return;
    const index = this.parentNode.children.indexOf(this);
    node.parentNode = this.parentNode;
    node.parentElement = this.parentNode;
    this.parentNode.children.splice(index, 0, node);
  }
  remove(): void {
    this.removed = true;
    if (this.parentNode) {
      const index = this.parentNode.children.indexOf(this);
      if (index >= 0) this.parentNode.children.splice(index, 1);
    }
    this.parentNode = null;
    this.parentElement = null;
  }
  empty(): void {
    for (const child of this.children) {
      child.parentNode = null;
      child.parentElement = null;
    }
    this.children = [];
  }
  createDiv(className: string | { cls?: string } = ""): FakeElement {
    const cls = typeof className === "string" ? className : className.cls ?? "";
    return this.appendChild(new FakeElement("div", cls));
  }
  createSpan(className: string | { cls?: string } = ""): FakeElement {
    const cls = typeof className === "string" ? className : className.cls ?? "";
    return this.appendChild(new FakeElement("span", cls));
  }
  createEl(
    tag: string,
    options?: string | {
      cls?: string;
      text?: string;
      attr?: Record<string, string>;
    },
  ): FakeElement {
    const opts = typeof options === "string" ? { cls: options } : options ?? {};
    const child = new FakeElement(tag, opts.cls ?? "");
    if (opts.text !== undefined) child.textContent = opts.text;
    for (const [name, value] of Object.entries(opts.attr ?? {})) {
      child.attributes[name] = value;
    }
    return this.appendChild(child);
  }
  get firstChild(): FakeElement | null {
    return this.children[0] ?? null;
  }
  get firstElementChild(): FakeElement | null {
    return this.children[0] ?? null;
  }
  private matches(selector: string): boolean {
    let rest = selector.trim();
    const tag = /^[a-zA-Z][\w-]*/.exec(rest);
    if (tag) {
      if (this.tagName !== tag[0].toUpperCase()) return false;
      rest = rest.slice(tag[0].length);
    }
    for (const m of rest.matchAll(/\.([\w-]+)/g)) {
      if (!this.className.split(/\s+/).includes(m[1])) return false;
    }
    for (const m of rest.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
      const key = m[1].replace(/-([a-z])/g, (_all, c: string) => c.toUpperCase());
      const value = this.attributes[m[1]] ?? this.dataset[key];
      if (value === undefined) return false;
      if (m[2] !== undefined && value !== m[2]) return false;
    }
    return true;
  }
  querySelectorAll(selector: string): FakeElement[] {
    const found: FakeElement[] = [];
    const walk = (node: FakeElement): void => {
      for (const child of node.children) {
        if (child.matches(selector)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }
  querySelector<T = FakeElement>(selector: string): T | null {
    return (this.querySelectorAll(selector)[0] ?? null) as T | null;
  }
  closest(): null {
    return null;
  }
  getBoundingClientRect(): {
    top: number;
    bottom: number;
    left: number;
    right: number;
    width: number;
    height: number;
  } {
    return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
  }
}

function collectByTag(root: FakeElement, tag: string): FakeElement[] {
  return root.querySelectorAll(tag);
}

function recoveryState(
  overrides: Partial<MutationRecoveryDisplayState> = {},
): MutationRecoveryDisplayState {
  return {
    kind: "waiting-network",
    total: 2,
    settled: 1,
    remaining: 1,
    retryAt: null,
    firstPath: "notes/a.md",
    paths: ["notes/a.md"],
    exhausted: false,
    blockReason: null,
    blockedOperationId: null,
    ...overrides,
  };
}

describe("exhausted recovery is presented as a stable block, not a network wait", () => {
  it("labels/summarizes exhaustion as blocked in both locales and keeps real retries", () => {
    const zh = new I18n("zh-cn");
    const en = new I18n("en");
    const exhausted = recoveryState({
      exhausted: true,
      retryAt: 1_800_000_000_000,
    });

    expect(mutationRecoveryStatusLabel(exhausted, zh.t.bind(zh)))
      .toBe(zh.t("syncView.recovery.blocked"));
    expect(mutationRecoveryTopStatusLabel(exhausted, zh.t.bind(zh)))
      .toBe(zh.t("syncView.recovery.blocked"));
    expect(mutationRecoveryStatusLabel(exhausted, en.t.bind(en)))
      .toBe("Unfinished operation");
    // The detail must not promise a retry time after the scheduler stopped.
    const detail = mutationRecoveryStatusDetail(exhausted, zh.t.bind(zh), () => "00:00");
    expect(detail).toContain(zh.t("mutationRecovery.reason.automaticBudgetExhausted"));
    expect(detail).not.toContain("再次核对");

    // A real waiting-network snapshot keeps the existing retry wording.
    const waiting = recoveryState({ retryAt: 1_800_000_000_000 });
    expect(mutationRecoveryStatusLabel(waiting, zh.t.bind(zh)))
      .toBe(zh.t("syncView.recovery.waitingNetwork"));
    expect(mutationRecoveryTopStatusLabel(waiting, zh.t.bind(zh)))
      .toBe(zh.t("syncView.recovery.waitingNetwork"));
    expect(mutationRecoveryStatusDetail(waiting, zh.t.bind(zh), () => "08:00"))
      .toContain("08:00");
  });

  it("paints status bar and Ribbon with the blocked wording when exhausted", () => {
    const zh = new I18n("zh-cn");
    const statusEl = new FakeElement("div");
    const ribbonEl = new FakeElement("div");
    const make = (state: MutationRecoveryDisplayState) => {
      const ports: StatusRibbonControllerPorts = {
        getStatusBarEl: () => statusEl as unknown as HTMLElement,
        getState: () => null,
        getProgressStore: () => ({
          state: {
            activityKind: "fullSync",
            phase: "done",
            current: 0,
            total: 0,
            currentFile: "",
            currentItemBytes: 0,
            currentItemTotalBytes: 0,
            cancelRequested: false,
            completedFiles: [],
            completedCount: 0,
            startedAt: 0,
          },
        }),
        getI18n: () => zh,
        getSyncExecutor: () => null,
        getAuth: () => ({ isInitializing: false }),
        isStateLoaded: () => true,
        isAutoSyncPaused: () => false,
        getOpLock: () => null,
        opHolderStatusKey: (lock) => `status.occupied.${lock}`,
        isSyncEntryInProgress: () => false,
        refreshSettingsSyncState: () => undefined,
        shouldShowPendingLocalChanges: () => false,
        activeCloudReadiness: () => ({
          provider: "onedrive",
          initializing: false,
          loggedIn: true,
          loginPending: false,
          sessionPending: false,
        }),
        getLocalOnlyEntryCount: () => 0,
        getMutationRecoveryDisplayState: () => state,
      };
      const controller = new StatusRibbonController(ports);
      controller.attachRibbon(ribbonEl as unknown as HTMLElement);
      controller.doUpdateStatusBar();
      return controller;
    };

    const exhausted = make(recoveryState({
      exhausted: true,
      retryAt: 1_800_000_000_000,
    }));
    expect(statusEl.attributes["aria-label"]).toBe(zh.t("status.recoveryBlocked"));
    expect(ribbonEl.attributes["aria-label"]).toBe(zh.t("ribbon.recoveryBlocked"));
    exhausted.cancelPendingStatusFrame();

    statusEl.empty();
    const waiting = make(recoveryState({ retryAt: 1_800_000_000_000 }));
    expect(statusEl.attributes["aria-label"]).toBe(zh.t("status.waitingForNetwork"));
    expect(ribbonEl.attributes["aria-label"]).toBe(zh.t("ribbon.waitingForNetwork"));
    waiting.cancelPendingStatusFrame();
  });
});

describe("conflict detail remote content uses the active provider", () => {
  it("reads WebDAV conflict bytes through the active runtime provider", async () => {
    const oneDriveDownload = vi.fn().mockResolvedValue(new ArrayBuffer(1));
    const webDavDownload = vi.fn().mockResolvedValue(new ArrayBuffer(2));
    const plugin = {
      activeCloudReadiness: () => ({ provider: "webdav" }),
      onedrive: { downloadFile: oneDriveDownload },
      activeWebDavConflictReadProvider: () => ({
        downloadFile: webDavDownload,
      }),
    };
    const downloader = resolveConflictRemoteDownloader(
      plugin as unknown as Parameters<typeof resolveConflictRemoteDownloader>[0],
    );
    expect(downloader).not.toBeNull();
    await downloader!.downloadFile("vault", "notes/a.md", "url", "drive", 12);
    expect(webDavDownload).toHaveBeenCalledWith(
      "vault",
      "notes/a.md",
      "url",
      "drive",
      12,
    );
    expect(oneDriveDownload).not.toHaveBeenCalled();
  });

  it("never sends WebDAV conflicts to the OneDrive client when the runtime is absent", () => {
    const oneDriveDownload = vi.fn();
    const plugin = {
      activeCloudReadiness: () => ({ provider: "webdav" }),
      onedrive: { downloadFile: oneDriveDownload },
      activeWebDavConflictReadProvider: () => null,
    };
    expect(resolveConflictRemoteDownloader(
      plugin as unknown as Parameters<typeof resolveConflictRemoteDownloader>[0],
    )).toBeNull();
    expect(oneDriveDownload).not.toHaveBeenCalled();
  });

  it("keeps OneDrive on its existing client/download-url route", async () => {
    const oneDriveDownload = vi.fn().mockResolvedValue(new ArrayBuffer(3));
    const plugin = {
      activeCloudReadiness: () => ({ provider: "onedrive" }),
      onedrive: { downloadFile: oneDriveDownload },
      activeWebDavConflictReadProvider: () => ({
        downloadFile: vi.fn(),
      }),
    };
    const downloader = resolveConflictRemoteDownloader(
      plugin as unknown as Parameters<typeof resolveConflictRemoteDownloader>[0],
    );
    await downloader!.downloadFile("vault", "notes/a.md", "url", "drive", 5);
    expect(oneDriveDownload).toHaveBeenCalledWith(
      "vault",
      "notes/a.md",
      "url",
      "drive",
      5,
    );
  });
});

describe("plan group fold precedence under bulk expand", () => {
  it("keeps a user-collapsed plan group closed when rebuild re-applies the expanded override", () => {
    const view = Object.create(EasySyncSyncView.prototype) as EasySyncSyncView;
    const details = (group: string | undefined, open: boolean) => {
      const element = {
        className: "easy-sync-tree-item",
        open,
        dataset: group ? { easySyncPlanGroup: group } : {},
        classList: {
          contains: (token: string) => token === "easy-sync-tree-item",
        },
        setAttribute: (_name: string): void => {
          element.open = true;
        },
        removeAttribute: (_name: string): void => {
          element.open = false;
        },
      };
      return element;
    };
    const collapsedByUser = details("downloads", true);
    const untouched = details("uploads", false);
    const row = details(undefined, false);
    Object.assign(view as object, {
      contentEl: {
        querySelectorAll: () => [collapsedByUser, untouched, row],
      },
      sessionOverride: "expanded",
      renderedBodyMode: "plan",
      planGroupExpandedState: new Map([["downloads", false]]),
      planRowHeights: new Map(),
      planRowLayoutRevision: 0,
      schedulePlanViewportRender: vi.fn(),
    });
    const toggleAll = (view as unknown as { toggleAllDetails(): void })
      .toggleAllDetails.bind(view);

    toggleAll();

    expect(collapsedByUser.open).toBe(false);
    expect(untouched.open).toBe(true);
    expect(row.open).toBe(true);
  });
});

describe("non-contiguous pinned virtual ranges mount as bounded flow windows", () => {
  it("mounts two windows with spacers that cover only the unmounted height", () => {
    const view = Object.create(EasySyncSyncView.prototype) as EasySyncSyncView;
    const list = new FakeElement("div");
    const mounted = (view as unknown as {
      mountPlanFlowWindow(
        virtualList: unknown,
        ranges: readonly { start: number; end: number }[],
        offsets: readonly number[],
      ): Array<{ range: { start: number; end: number }; container: FakeElement }>;
    }).mountPlanFlowWindow(
      list,
      [{ start: 0, end: 1 }, { start: 3, end: 4 }],
      [0, 10, 20, 30, 40, 50],
    );

    expect(mounted.map((entry) => entry.range)).toEqual([
      { start: 0, end: 1 },
      { start: 3, end: 4 },
    ]);
    expect(list.children.map((child) => child.className)).toEqual([
      "easy-sync-plan-virtual-spacer",
      "easy-sync-plan-virtual-window",
      "easy-sync-plan-virtual-spacer",
      "easy-sync-plan-virtual-window",
      "easy-sync-plan-virtual-spacer",
    ]);
    const spacerHeights = list.children
      .filter((child) => child.className === "easy-sync-plan-virtual-spacer")
      .map((child) => Number.parseFloat(child.style.height));
    // 50px total height − 2 mounted rows (10px each) = 30px of spacers.
    expect(spacerHeights).toEqual([0, 20, 10]);
    expect(spacerHeights.reduce((sum, height) => sum + height, 0)).toBe(30);
  });
});

describe("recovery file disclosure under session override", () => {
  function makeView(sessionOverride: "default" | "expanded" | "collapsed") {
    const view = Object.create(EasySyncSyncView.prototype) as EasySyncSyncView;
    Object.assign(view as object, {
      plugin: {
        i18n: new I18n("zh-cn"),
        openPluginSettings: vi.fn(),
      },
      sessionOverride,
      recoveryDetailsKey: null,
      recoveryDetailsOpen: false,
      recoveryDetailsUserSet: false,
      renderedBodyMode: "recovery",
      planGroupExpandedState: new Map(),
      planRowHeights: new Map(),
      planRowLayoutRevision: 0,
      schedulePlanViewportRender: vi.fn(),
      appendRecoveryFileRow: vi.fn(),
      addCollapseIcon: vi.fn(),
      applyAdaptivePathLayoutScope: vi.fn(),
      applyAdaptivePathLayoutWithin: vi.fn(),
    });
    return view;
  }
  function render(view: EasySyncSyncView) {
    const container = new FakeElement("div");
    const state = recoveryState({ paths: ["notes/a.md", "notes/b.md"] });
    (view as unknown as {
      renderMutationRecoverySection(c: unknown, s: unknown): void;
    }).renderMutationRecoverySection(container, state);
    const details = collectByTag(container, "details")[0];
    expect(details).toBeDefined();
    const summary = collectByTag(details!, "summary")[0];
    expect(summary).toBeDefined();
    return { container, details: details!, summary: summary! };
  }
  function toggleByUser(
    details: { open: boolean },
    summary: { listeners: Record<string, Array<() => unknown>> },
  ): void {
    const before = details.open;
    summary.listeners.click?.[0]?.();
    // The browser applies the default summary activation after the click event.
    details.open = !before;
  }

  it("lets a user gesture beat a non-default session override across rebuilds", () => {
    const expandedView = makeView("expanded");
    const first = render(expandedView);
    expect(first.details.open).toBe(true);
    toggleByUser(first.details, first.summary);
    expect(first.details.open).toBe(false);
    // A rebuild tail re-applies the toolbar override through toggleAllDetails:
    // the user's collapse gesture must survive it.
    Object.assign(expandedView as object, { contentEl: first.container });
    (expandedView as unknown as { toggleAllDetails(): void }).toggleAllDetails();
    expect(first.details.open).toBe(false);
    const rebuilt = render(expandedView);
    expect(rebuilt.details.open).toBe(false);

    const collapsedView = makeView("collapsed");
    const closed = render(collapsedView);
    expect(closed.details.open).toBe(false);
    toggleByUser(closed.details, closed.summary);
    expect(closed.details.open).toBe(true);
    Object.assign(collapsedView as object, { contentEl: closed.container });
    (collapsedView as unknown as { toggleAllDetails(): void }).toggleAllDetails();
    expect(closed.details.open).toBe(true);
    expect(render(collapsedView).details.open).toBe(true);
  });
});

describe("local-only keep failures surface feedback without unhandled rejection", () => {
  function makeRowView() {
    const i18n = new I18n("zh-cn");
    const view = Object.create(EasySyncSyncView.prototype) as EasySyncSyncView;
    const plugin = {
      i18n,
      app: { vault: { getAbstractFileByPath: () => null } },
      ignoreLocalOnlyEntry: vi.fn().mockRejectedValue(new Error("disk full")),
      ignoreLocalOnlyEntries: vi.fn().mockRejectedValue(new Error("disk full")),
      uploadLocalOnlyEntry: vi.fn().mockResolvedValue(undefined),
      uploadLocalOnlyEntries: vi.fn().mockResolvedValue(undefined),
      updateStatusBar: vi.fn(),
    };
    Object.assign(view as object, {
      plugin,
      render: vi.fn(),
    });
    return { view, plugin, i18n };
  }

  function clickButtonWithText(container: FakeElement, text: string): void {
    const button = container
      .querySelectorAll("button")
      .find((candidate) => candidate.textContent === text);
    expect(button).toBeDefined();
    button!.listeners.click?.[0]?.();
  }

  it("shows a Notice when keeping one row fails", async () => {
    Notice.created = [];
    try {
      const { view, i18n } = makeRowView();
      const container = new FakeElement("div");
      (view as unknown as {
        renderLocalOnlyItem(c: unknown, e: unknown): void;
      }).renderLocalOnlyItem(container, {
        kind: "created",
        targetPath: "notes/local.md",
      });

      clickButtonWithText(container, i18n.t("syncView.localOnly.keep"));
      await vi.waitFor(() => {
        expect(
          Notice.created.some((notice) =>
            notice.message === i18n.t("notice.localOnly.keepFailed")),
        ).toBe(true);
      });
    } finally {
      Notice.created = [];
    }
  });

  it("shows a Notice when keeping all rows fails", async () => {
    Notice.created = [];
    try {
      const { view, i18n } = makeRowView();
      const container = new FakeElement("div");
      (view as unknown as {
        renderBatchLocalOnlyRow(c: unknown, e: unknown): void;
      }).renderBatchLocalOnlyRow(container, [
        { kind: "created", targetPath: "notes/a.md" },
        { kind: "created", targetPath: "notes/b.md" },
      ]);

      clickButtonWithText(container, i18n.t("syncView.localOnly.batchKeepAll"));
      await vi.waitFor(() => {
        expect(
          Notice.created.some((notice) =>
            notice.message === i18n.t("notice.localOnly.keepFailed")),
        ).toBe(true);
      });
    } finally {
      Notice.created = [];
    }
  });
});

describe("pending-delete row read-only open-file action", () => {
  function makeRowView(files: ReadonlyMap<string, TFile | TFolder>) {
    const i18n = new I18n("zh-cn");
    const openFile = vi.fn(async () => undefined);
    const getLeaf = vi.fn(() => ({ openFile }));
    const confirmRemoteDelete = vi.fn(async () => true);
    const rejectRemoteDelete = vi.fn(async () => true);
    const view = Object.create(EasySyncSyncView.prototype) as EasySyncSyncView;
    Object.assign(view as object, {
      plugin: {
        i18n,
        app: {
          vault: {
            getAbstractFileByPath: (path: string) => files.get(path) ?? null,
          },
          workspace: { getLeaf },
        },
        confirmRemoteDelete,
        rejectRemoteDelete,
      },
    });
    return {
      view,
      i18n,
      openFile,
      getLeaf,
      confirmRemoteDelete,
      rejectRemoteDelete,
    };
  }

  function renderRow(
    view: EasySyncSyncView,
    path: string,
  ): FakeElement {
    const container = new FakeElement("div");
    (view as unknown as {
      renderDeleteItem(
        container: unknown,
        item: { type: SyncActionType; path: string },
      ): void;
    }).renderDeleteItem(container, {
      type: SyncActionType.ConfirmLocalDelete,
      path,
    });
    return container;
  }

  it("opens the existing local file from the last neutral chip without settling the row", () => {
    const localFile = new TFile("notes/pending.md");
    const {
      view,
      i18n,
      openFile,
      getLeaf,
      confirmRemoteDelete,
      rejectRemoteDelete,
    } = makeRowView(new Map([["notes/pending.md", localFile]]));
    const container = renderRow(view, "notes/pending.md");
    const buttons = container.querySelectorAll("button");
    expect(buttons.map((button) => button.textContent)).toEqual([
      i18n.t("syncView.delete.confirm"),
      i18n.t("syncView.delete.reject"),
      i18n.t("syncView.issues.openFile"),
    ]);
    const open = buttons[2]!;
    expect(open.className).toBe("easy-sync-action-chip");

    open.listeners.click![0]!();

    expect(getLeaf).toHaveBeenCalledWith(false);
    expect(openFile).toHaveBeenCalledWith(localFile);
    expect(confirmRemoteDelete).not.toHaveBeenCalled();
    expect(rejectRemoteDelete).not.toHaveBeenCalled();
    expect(buttons.every((button) => !button.disabled)).toBe(true);
  });

  it("omits the open-file action for folder rows and missing local files", () => {
    const cases = [
      {
        path: "attachments",
        files: new Map<string, TFile | TFolder>([
          ["attachments", new TFolder("attachments")],
        ]),
      },
      { path: "gone.md", files: new Map<string, TFile | TFolder>() },
    ];
    for (const { path, files } of cases) {
      const { view, i18n, getLeaf } = makeRowView(files);
      const container = renderRow(view, path);
      expect(container.querySelectorAll("button").map((button) => button.textContent))
        .toEqual([
          i18n.t("syncView.delete.confirm"),
          i18n.t("syncView.delete.reject"),
        ]);
      expect(getLeaf).not.toHaveBeenCalled();
    }
  });
});

describe("settings rows stay idempotent when the host re-runs update()", () => {
  function makeSlottedSetting() {
    const controlEl = new FakeElement("div");
    const descEl = new FakeElement("div");
    const nameEl = new FakeElement("span");
    const settingEl = new FakeElement("div");
    const setting = {
      controlEl,
      descEl,
      nameEl,
      settingEl,
      setName: () => setting,
      setDesc: () => setting,
      addButton: (configure: (button: ButtonComponent) => void) => {
        const button = new ButtonComponent(controlEl as unknown as HTMLElement);
        configure(button);
        return setting;
      },
      addDropdown: (configure: (dropdown: never) => void) => {
        controlEl.appendChild(new FakeElement("select"));
        configure(
          new DropdownComponent(controlEl as unknown as HTMLElement) as never,
        );
        return setting;
      },
    };
    return setting;
  }

  function makePlugin(overrides: Record<string, unknown> = {}): EasySyncPlugin {
    const i18n = new I18n("zh-cn");
    return {
      auth: {
        isInitializing: false,
        isPending: false,
        isSessionPending: false,
        deviceAttempt: null,
        authState: {
          isLoggedIn: false,
          displayName: "",
          accountName: "",
          accountId: "",
        },
      },
      cloudSettings: { provider: "onedrive", webdav: null },
      hasSavedWebDavPassword: false,
      i18n,
      syncDirection: "two-way",
      readDriveQuotaSnapshot: () => null,
      refreshDriveQuota: () => Promise.resolve(null),
      openWebDavConfig: vi.fn(),
      deactivateCloudAndRestoreOneDrive: vi.fn(),
      logoutUser: vi.fn(),
      getIgnoredLocalOnlyCount: () => 0,
      clearLocalOnlyIgnores: vi.fn().mockResolvedValue(undefined),
      ...overrides,
    } as unknown as EasySyncPlugin;
  }

  it("does not stack login, sync-mode or WebDAV controls or desc hints", () => {
    const plugin = makePlugin();
    const t = plugin.i18n.t.bind(plugin.i18n);
    const page = buildLoginPage(t, plugin) as unknown as {
      items: Array<{ name: string; render: (setting: never) => void }>;
    };
    for (const name of [
      t("settings.account.name"),
      t("settings.syncMode.name"),
      t("settings.webdav.connection.name"),
    ]) {
      const row = page.items.find((item) => item.name === name);
      expect(row?.render).toBeDefined();
      const setting = makeSlottedSetting();
      row!.render(setting as never);
      row!.render(setting as never);
      expect(setting.controlEl.children).toHaveLength(1);
      if (name === t("settings.syncMode.name")) {
        expect(
          setting.descEl.querySelectorAll(".easy-sync-sync-mode-hint"),
        ).toHaveLength(1);
      }
    }

    // Direct entry too: the function is shared by the page definition only,
    // but update() calls it repeatedly with the same Setting.
    const direct = makeSlottedSetting();
    renderSyncModeRow(direct as never, t, plugin);
    renderSyncModeRow(direct as never, t, plugin);
    expect(direct.controlEl.children).toHaveLength(1);
    expect(
      direct.descEl.querySelectorAll(".easy-sync-sync-mode-hint"),
    ).toHaveLength(1);
  });

  it("shows failure feedback when clearing the ignored-file reminder record fails", async () => {
    Notice.created = [];
    try {
      const t = new I18n("zh-cn").t.bind(new I18n("zh-cn"));
      const plugin = makePlugin({
        getIgnoredLocalOnlyCount: () => 2,
        clearLocalOnlyIgnores: vi.fn().mockRejectedValue(new Error("disk full")),
      });
      const host: SettingsPageRowHost = {
        plugin,
        t,
        refresh: vi.fn(),
        noteExclusionChange: vi.fn(),
      };
      const setting = makeSlottedSetting();
      applyLocalOnlyIgnoredRow(setting as never, host);
      const button = setting.controlEl.querySelectorAll("button")[0];
      expect(button).toBeDefined();
      button!.listeners.click?.[0]?.();
      await vi.waitFor(() => {
        expect(
          Notice.created.some((notice) =>
            notice.message === t("notice.localOnly.clearFailed")),
        ).toBe(true);
      });
      expect(host.refresh).not.toHaveBeenCalled();
    } finally {
      Notice.created = [];
    }
  });
});

describe("WebDavConfigModal close settles the wait promise", () => {
  it("resolves false from Esc/backdrop/close without touching a real choice", async () => {
    // Lazy import keeps the config modal's dynamic deps out of other tests.
    const { WebDavConfigModal } = await import("../src/ui/webdav-config-modal");
    const modal = new WebDavConfigModal({
      app: {} as never,
      t: (key) => key,
      coordinates: null,
      hasSavedPassword: false,
      submit: vi.fn(),
    });
    (modal as unknown as { open(): void }).open = () => undefined;
    const pending = modal.openAndWait();
    modal.onClose();
    await expect(pending).resolves.toBe(false);

    const chosen = new WebDavConfigModal({
      app: {} as never,
      t: (key) => key,
      coordinates: null,
      hasSavedPassword: false,
      submit: vi.fn(),
    });
    (chosen as unknown as { open(): void }).open = () => undefined;
    const result = chosen.openAndWait();
    (chosen as unknown as { settle(value: boolean): void }).settle(true);
    chosen.onClose();
    await expect(result).resolves.toBe(true);
  });
});

describe("adaptive directory width uses real measurement for CJK/wide text", () => {
  it("only uses the ASCII monospace advance shortcut for printable ASCII", () => {
    const view = Object.create(EasySyncSyncView.prototype) as EasySyncSyncView;
    const fallbackMeasure = vi.fn(
      (_source: unknown, _font: unknown, text: string) => text.length * 12,
    );
    Object.assign(view as object, {
      resolveAdaptiveMonospaceAdvance: () => 7,
      measureAdaptivePathText: fallbackMeasure,
    });
    const measure = (view as unknown as {
      measureAdaptiveDirectoryText(
        source: unknown,
        font: unknown,
        text: string,
      ): number;
    }).measureAdaptiveDirectoryText.bind(view);

    expect(measure(null, null, "Archive/")).toBe(7 * 8);
    expect(fallbackMeasure).not.toHaveBeenCalled();

    // CJK/full-width glyphs fall back to the measured width (wider than the
    // ASCII cell). Treating them as 7px cells under-estimated the directory and
    // made CSS clip the deepest segment at the tail.
    expect(measure(null, null, "资料/报告/")).toBe(6 * 12);
    expect(fallbackMeasure).toHaveBeenCalledWith(null, null, "资料/报告/");

    expect(measure(null, null, "Notes/资料/")).toBe(9 * 12);
  });
});

describe("i18n single-pass interpolation and cleanup", () => {
  it("does not re-expand placeholders inside a substituted value", () => {
    const zh = new I18n("zh-cn");
    const rendered = zh.t("syncView.history.recovery.blocked", {
      reason: "{remaining}",
      remaining: 3,
    });
    expect(rendered).toContain("{remaining}");
    expect(rendered).toContain("3 项");
    const meta = zh.t("syncView.conflict.metaLine", {
      label: "本机",
      time: "{size}",
      size: "1.0 KB",
    });
    expect(meta).toBe("本机：{size} (1.0 KB)");
    expect(new I18n("en").t("syncView.conflict.metaLine", {
      label: "Local",
      time: "10:00",
      size: "1.0 KB",
    })).toBe("Local: 10:00 (1.0 KB)");
  });

  it("uses the cloud term and the new failure keys in both locales", () => {
    const zh = new I18n("zh-cn");
    const en = new I18n("en");
    expect(zh.t("notice.webdav.needsConfirmation")).toContain("云端目录");
    expect(zh.t("notice.webdav.needsConfirmation")).not.toContain("远端");
    expect(zh.t("cloudOnly.notice.removeRecordFailed", { name: "a.md" }))
      .toContain("a.md");
    expect(en.t("cloudOnly.notice.removeRecordFailed", { name: "a.md" }))
      .toContain("a.md");
    expect(zh.t("notice.localOnly.keepFailed")).toBeTruthy();
    expect(en.t("notice.localOnly.keepFailed")).toBeTruthy();
  });
});
