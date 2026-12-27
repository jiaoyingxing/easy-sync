/**
 * Status bar item structure & class gate.
 *
 * 状态栏增强（2026-08-26 拍板）：`updateStatusBar()` 不再只 setText，而是
 * 重建宿主结构 `status-bar-item-segment` > `status-bar-item-icon`（setIcon）。
 * 切片 2（2026-08-26）：
 *  - 图标着色弃用 `data-easy-sync-status` 属性选择器，改用与侧栏状态行同构的
 *    `.is-*` 类（is-loggedOut / is-cancelling / is-syncing / is-attention /
 *    is-success / is-ready / is-offline）：先 removeClass 全套再 addClass 当前态；连接中
 *    不落任何 is-* 类（灰）；
 *  - 点击（onload 一次性 `onClickEvent`）改调私有 `handleRibbonClick()`，
 *    与 ribbon 同语义（未登录→打开设置 / ready→startManualSync / 其余→打开视图）。
 * 切片 3（2026-08-26，本门）：纯图标定稿（方案 A，官方 Sync 同构）——
 * **不再创建文本 span**，结构仅 `status-bar-item-segment` > `status-bar-item-icon`
 * （setIcon svg 无文本）；就绪态图标上绿（CSS `.is-ready … { color: var(--color-green) }`）；
 * 状态全文进 setTooltip / `aria-label`（复用现有 status.* 文案，同一 `text`
 * 变量喂两处 → tooltip 与 aria-label 同文案，无障碍一致）；点击语义与 is-* 类体系不变。
 * 本 gate 用与 sync-view.test.ts 相同的 fake-element 风格锁定：
 *  - 结构（segment > icon，**无文本 span**）、is-* 类与 aria-label（状态全文）；
 *  - 各分支 → 语义组映射（loggedOut→cloud-off、syncing→refresh-cw、
 *    attention→cloud-alert、ready→cloud；连接中不落组、不红、无 is-* 类）；
 *  - `initStatusBar()` 一次性添加 item 类与点击绑定（handleRibbonClick）。
 */
import { describe, expect, it, vi } from "vitest";
import EasySyncPlugin from "../src/main";
import { I18n } from "../src/i18n";
import { RIBBON_STATUS_ICONS } from "../src/ui/ribbon-status";
import { EasySyncSyncView } from "../src/ui/sync-view";
import { isDeferredBookkeepingPendingIssue } from "../src/ui/sync-result-presentation";
import type { SyncProgressState } from "../src/sync/sync-progress";
import { SyncActionType } from "../src/sync/types";

interface FakeStatusBarElement {
  tag: string;
  className: string;
  text: string;
  children: FakeStatusBarElement[];
  attrs: Record<string, string>;
  classes: Set<string>;
  clickHandler: (() => void) | null;
  /** Host `show()`/`hide()`/`toggle()` 的最后一次可见性；undefined＝从未调用。 */
  shown: boolean | undefined;
  empty(): void;
  addClass(...names: string[]): void;
  removeClass(...names: string[]): void;
  toggleClass(name: string, on: boolean): void;
  toggle(show: boolean): void;
  onClickEvent(handler: () => void): void;
  setAttr(name: string, value: string): void;
  removeAttribute(name: string): void;
  createDiv(params?: { cls?: string }): FakeStatusBarElement;
  createSpan(params?: { cls?: string; text?: string }): FakeStatusBarElement;
}

function createFakeStatusBarElement(
  tag = "div",
  className = "",
): FakeStatusBarElement {
  const element: FakeStatusBarElement = {
    tag,
    className,
    text: "",
    children: [],
    attrs: {},
    classes: new Set<string>(),
    clickHandler: null,
    shown: undefined,
    empty() {
      this.children = [];
    },
    addClass(...names: string[]) {
      for (const name of names) this.classes.add(name);
    },
    removeClass(...names: string[]) {
      for (const name of names) this.classes.delete(name);
    },
    toggleClass(name: string, on: boolean) {
      if (on) this.classes.add(name);
      else this.classes.delete(name);
    },
    toggle(show: boolean) {
      this.classes.add("mod-toggle");
      this.shown = show;
    },
    onClickEvent(handler: () => void) {
      this.clickHandler = handler;
    },
    setAttr(name: string, value: string) {
      this.attrs[name] = value;
    },
    removeAttribute(name: string) {
      delete this.attrs[name];
    },
    createDiv(params) {
      const child = createFakeStatusBarElement("div", params?.cls ?? "");
      this.children.push(child);
      return child;
    },
    createSpan(params) {
      const child = createFakeStatusBarElement("span", params?.cls ?? "");
      if (params?.text !== undefined) child.text = params.text;
      this.children.push(child);
      return child;
    },
  };
  return element;
}

const IDLE_PROGRESS: SyncProgressState = {
  phase: "idle",
  current: 0,
  total: 0,
  currentFile: "",
  currentItemBytes: 0,
  currentItemTotalBytes: 0,
  currentItemComplete: false,
  cancelRequested: false,
  completedFiles: [],
  completedCount: 0,
  startedAt: 0,
};

const IS_GROUP_CLASSES = [
  "is-loggedOut",
  "is-cancelling",
  "is-syncing",
  "is-attention",
  "is-offline",
  "is-success",
  "is-ready",
] as const;

/** Logged-in, idle, no pending state — drives the ready branch. */
function makePlugin(statusBarEl: FakeStatusBarElement): EasySyncPlugin {
  const plugin = new EasySyncPlugin();
  plugin.i18n = new I18n("zh-cn");
  plugin.progressStore = { state: { ...IDLE_PROGRESS } } as never;
  plugin.syncExecutor = null;
  (plugin as never as { settingsTab: unknown }).settingsTab = null;
  (plugin as never as { statusBarEl: unknown }).statusBarEl = statusBarEl;
  (plugin as never as { auth: unknown }).auth = {
    isInitializing: false,
    authState: { isLoggedIn: true },
  };
  (plugin as never as { state: unknown }).state = {
    planReviewActive: false,
    pendingConflicts: [],
    pendingRemoteDeletes: [],
    pendingIssues: [],
    lastSyncTime: 0,
  };
  vi.spyOn(
    plugin as never,
    "getMutationRecoveryDisplayState",
  ).mockReturnValue(null);
  return plugin;
}

function segmentOf(el: FakeStatusBarElement): FakeStatusBarElement {
  return el.children[0];
}

/** `updateStatusBar()` coalesces per animation frame (2026-09-11, same model
 *  as the sidebar render and the sync Notice); assertions run one frame later.
 *  compatRequestAnimationFrame falls back to a ~16ms timer outside a host. */
function flushStatusBarFrame(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 30));
}

describe("updateStatusBar item structure", () => {
  it("renders icon-only segment > icon container (no text span) for the ready state", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    plugin.updateStatusBar();
    await flushStatusBarFrame();

    expect(el.classes.has("is-ready")).toBe(true);
    expect(IS_GROUP_CLASSES.filter((c) => c !== "is-ready" && el.classes.has(c))).toEqual([]);
    expect(el.attrs["aria-label"]).toBe("已就绪");

    const segment = segmentOf(el);
    expect(segment.className).toBe("status-bar-item-segment");
    expect(segment.children).toHaveLength(1);
    expect(segment.children[0].className).toBe("status-bar-item-icon");
    expect(segment.children[0].tag).toBe("div");
  });

  it("carries the last sync time as the aria-label (status full text, no EasySync: prefix)", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    (plugin.state as never as { lastSyncTime: number }).lastSyncTime = 1;
    plugin.updateStatusBar();
    await flushStatusBarFrame();

    expect(el.classes.has("is-ready")).toBe(true);
    expect(el.attrs["aria-label"]).toMatch(/^上次同步 /);
    expect(el.attrs["aria-label"]).not.toContain("EasySync:");
    // Icon-only: the last-sync fact must not reappear as a permanent span.
    expect(segmentOf(el).children).toHaveLength(1);
  });

  it("renders the last-sync tooltip with the Chinese six-period clock", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    (plugin.state as never as { lastSyncTime: number }).lastSyncTime =
      new Date(2026, 10, 23, 23, 30).getTime();
    plugin.updateStatusBar();
    await flushStatusBarFrame();

    expect(el.attrs["aria-label"]).toBe("上次同步 晚上11:30:00");
  });

  it("maps a retry-pending latest round to the connecting form while the device reports a network", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    (plugin.state as never as { lastSyncTime: number }).lastSyncTime = 1;
    (plugin.state as never as { syncHistory: unknown[] }).syncHistory = [
      { id: "1", status: "retry-pending" },
    ];
    plugin.updateStatusBar();
    await flushStatusBarFrame();

    // No network claim while the system flag does not say offline: the only
    // known fact is "the cloud was not readable" — the neutral connecting
    // form (no is-* class, same as auth initializing / session-pending).
    expect(el.classes.has("is-offline")).toBe(false);
    expect(IS_GROUP_CLASSES.filter((c) => el.classes.has(c))).toEqual([]);
    expect(el.attrs["aria-label"]).toBe("连接中…");
    expect(segmentOf(el).children).toHaveLength(1);
  });

  it("keeps the offline group for a retry-pending round when the system reports the device offline", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    (plugin.state as never as { lastSyncTime: number }).lastSyncTime = 1;
    (plugin.state as never as { syncHistory: unknown[] }).syncHistory = [
      { id: "1", status: "retry-pending" },
    ];
    vi.stubGlobal("navigator", { onLine: false });
    try {
      plugin.updateStatusBar();
      // The frame callback reads the system flag, so the stub must cover it.
      await flushStatusBarFrame();
    } finally {
      vi.unstubAllGlobals();
    }

    expect(el.classes.has("is-offline")).toBe(true);
    expect(IS_GROUP_CLASSES.filter((c) => c !== "is-offline" && el.classes.has(c))).toEqual([]);
    expect(el.attrs["aria-label"]).toBe("无网络连接");
    expect(RIBBON_STATUS_ICONS.offline).toBe("wifi-off");
    expect(segmentOf(el).children).toHaveLength(1);
  });

  it("maps the syncing branch to the syncing group with the rotating class", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    plugin.syncExecutor = { isRunning: true, hasSideActionsInFlight: false } as never;
    plugin.updateStatusBar();
    await flushStatusBarFrame();

    expect(el.classes.has("is-syncing")).toBe(true);
    expect(IS_GROUP_CLASSES.filter((c) => c !== "is-syncing" && el.classes.has(c))).toEqual([]);
    expect(el.attrs["aria-label"]).toBe("同步中…");
    expect(segmentOf(el).children).toHaveLength(1);
    expect(RIBBON_STATUS_ICONS.syncing).toBe("refresh-cw");
  });

  it("renders the held-lock phrase the moment the lock is acquired and restores idle on release", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    const lock = plugin as never as {
      acquireOpLock(operation: string): string | null;
      releaseOpLock(): void;
    };

    // 2026-09-20 回填实测：锁持有窗口（重置预检爬网、范围设置提交）没有轮次
    // 在跑、也没有其他事件会刷新状态栏——占用短语必须在获取锁的那一刻渲染，
    // 否则整个窗口停留在锁前旧文案（「空闲外观＋正在运行弹窗」错位回归）。
    expect(lock.acquireOpLock("reset")).toBeNull();
    await flushStatusBarFrame();
    expect(el.attrs["aria-label"]).toBe("重置进行中");
    expect(el.classes.has("is-syncing")).toBe(true);

    lock.releaseOpLock();
    await flushStatusBarFrame();
    expect(el.attrs["aria-label"]).toBe("已就绪");
    expect(el.classes.has("is-syncing")).toBe(false);
  });

  it("says 同步中… for the sync holder's entry window, not the generic occupied phrase", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    const lock = plugin as never as {
      acquireOpLock(operation: string): string | null;
      releaseOpLock(): void;
    };

    // 同步入口占用（检测/准备期，执行器尚未开跑）：默认句「其他操作进行中」会被
    // 读成"别的操作占着"，而这正是用户自己点的同步——复用现役 status.syncing
    // （2026-10-10 拍板，零新增文案）。
    expect(lock.acquireOpLock("sync")).toBeNull();
    await flushStatusBarFrame();
    expect(el.attrs["aria-label"]).toBe("同步中…");
    expect(el.classes.has("is-syncing")).toBe(true);

    lock.releaseOpLock();
    await flushStatusBarFrame();
    expect(el.attrs["aria-label"]).toBe("已就绪");
    expect(el.classes.has("is-syncing")).toBe(false);
  });

  it("maps pending conflicts to the attention group", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    (plugin.state as never as { pendingConflicts: unknown[] }).pendingConflicts =
      [{}, {}];
    plugin.updateStatusBar();
    await flushStatusBarFrame();

    expect(el.classes.has("is-attention")).toBe(true);
    expect(el.classes.has("is-syncing")).toBe(false);
    expect(el.attrs["aria-label"]).toBe("2 项冲突");
    expect(segmentOf(el).children).toHaveLength(1);
  });

  it("carries the compound status full text (conflicts · deletes) into the aria-label", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    (plugin.state as never as { pendingConflicts: unknown[] }).pendingConflicts =
      [{}, {}, {}];
    (plugin.state as never as { pendingRemoteDeletes: unknown[] }).pendingRemoteDeletes =
      [{}, {}];
    plugin.updateStatusBar();
    await flushStatusBarFrame();

    expect(el.classes.has("is-attention")).toBe(true);
    expect(el.attrs["aria-label"]).toBe("3 冲突、2 待删");
    expect(segmentOf(el).children).toHaveLength(1);
  });

  it("maps the not-logged-in branch to the loggedOut group", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    (plugin as never as { auth: unknown }).auth = {
      isInitializing: false,
      authState: { isLoggedIn: false },
    };
    plugin.updateStatusBar();
    await flushStatusBarFrame();

    expect(el.classes.has("is-loggedOut")).toBe(true);
    expect(el.attrs["aria-label"]).toBe("未登录");
    expect(segmentOf(el).children).toHaveLength(1);
    expect(RIBBON_STATUS_ICONS.loggedOut).toBe("cloud-off");
  });

  it("keeps the connecting branch neutral (plain cloud, no group class, no red)", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    (plugin as never as { auth: unknown }).auth = {
      isInitializing: true,
      authState: { isLoggedIn: false },
    };
    plugin.updateStatusBar();
    await flushStatusBarFrame();

    // Contract: 连接中不红 → the fixed CSS rules only color `.is-*` classes,
    // so the branch carries no group class at all.
    expect(IS_GROUP_CLASSES.filter((c) => el.classes.has(c))).toEqual([]);
    expect(el.attrs["aria-label"]).toBe("连接中…");
    expect(segmentOf(el).children).toHaveLength(1);
  });

  it("resets a stale group class when re-rendering into the connecting branch", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    (plugin.state as never as { pendingConflicts: unknown[] }).pendingConflicts =
      [{}, {}];
    plugin.updateStatusBar();
    await flushStatusBarFrame();
    expect(el.classes.has("is-attention")).toBe(true);

    (plugin as never as { auth: unknown }).auth = {
      isInitializing: true,
      authState: { isLoggedIn: false },
    };
    plugin.updateStatusBar();
    await flushStatusBarFrame();
    expect(IS_GROUP_CLASSES.filter((c) => el.classes.has(c))).toEqual([]);
  });

  it("swaps the group class when re-rendering into another state (remove-all then add)", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    (plugin.state as never as { pendingConflicts: unknown[] }).pendingConflicts =
      [{}, {}];
    plugin.updateStatusBar();
    await flushStatusBarFrame();
    expect(el.classes.has("is-attention")).toBe(true);

    (plugin.state as never as { pendingConflicts: unknown[] }).pendingConflicts =
      [];
    plugin.updateStatusBar();
    await flushStatusBarFrame();
    expect(el.classes.has("is-ready")).toBe(true);
    expect(el.classes.has("is-attention")).toBe(false);
  });
});

describe("the attention members the bar was missing", () => {
  // 组归属与「不得声称就绪」由三载体一致性门覆盖（每个注意态场景都断言状态栏落到
  // attention 档）；这里只钉住各自复用的现役文案，避免同一事实两套说法。
  it("carries the settings wording while an automatic pause is active", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    (plugin.state as never as { lastSyncTime: number }).lastSyncTime = 1;
    (plugin as never as { autoSyncPaused: boolean }).autoSyncPaused = true;
    plugin.updateStatusBar();
    await flushStatusBarFrame();

    // 复用设置页现役同一句（同一事实同一措辞）；点击仍是既有「打开同步侧栏」，
    // 提示不新增信息职责。2026-11-30 起该句先请用户确认云端空间——满盘是
    // 自动暂停最常见的原因，旧句「请手动重试」在那种情形下必然再失败。
    expect(el.attrs["aria-label"]).toBe(
      "上次同步未完成，自动同步已暂停。请先确认云端存储空间是否足够，再手动重试。",
    );
  });

  it("returns to the ready claim once a healthy round releases the pause", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    (plugin as never as { autoSyncPaused: boolean }).autoSyncPaused = true;
    plugin.updateStatusBar();
    await flushStatusBarFrame();
    expect(el.classes.has("is-attention")).toBe(true);

    (plugin as never as { autoSyncPaused: boolean }).autoSyncPaused = false;
    (plugin.state as never as { lastSyncTime: number }).lastSyncTime = 1;
    plugin.updateStatusBar();
    await flushStatusBarFrame();
    expect(el.classes.has("is-ready")).toBe(true);
    expect(el.attrs["aria-label"]).toMatch(/^上次同步 /);
  });

  it("carries the sidebar's count phrase for pending issues", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    (plugin.state as never as { pendingIssues: unknown[] }).pendingIssues = [
      {},
      {},
      {},
    ];
    plugin.updateStatusBar();
    await flushStatusBarFrame();

    expect(el.attrs["aria-label"]).toBe("需要处理 3");
  });

  it("keeps the retry-pending presentation when a pause flag is also set (order guard)", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    (plugin as never as { autoSyncPaused: boolean }).autoSyncPaused = true;
    (plugin.state as never as { syncHistory: unknown[] }).syncHistory = [
      { id: "1", status: "retry-pending" },
    ];
    plugin.updateStatusBar();
    await flushStatusBarFrame();

    // 观察暂态轮的中性呈现优先于暂停：设备当前读不到云端是更近的事实，既有
    // 离线／连接中合同零变化。
    expect(IS_GROUP_CLASSES.filter((c) => el.classes.has(c))).toEqual([]);
    expect(el.attrs["aria-label"]).toBe("连接中…");
  });
});

/**
 * 三载体一致性门（2026-09-29 用户指令「实测，把对不上的状态都修复掉」）。
 *
 * 专题合同（`docs/topics/同步状态提示体系.md` 核心定位＋共同原则 1/2）：同一同步事实、
 * 共享语义、按载体差异化展示；宽状态判为需要注意时，三个载体不得互相矛盾。本门把
 * 同一场景同时喂给桌面状态栏、侧栏状态线与 Ribbon，断言三者落到同一语义档——载体的
 * 文案密度可以不同（侧栏「尚未同步」vs 状态栏「已就绪」），但**档位**必须一致。
 *
 * 有意例外（各有已拍板出处，不由本门覆盖）：
 *  - Ribbon 不表达离线／观察暂态轮（2026-08-29 拍板「ribbon 图标不改」，DECISIONS 在案）；
 *  - Ribbon 不表达「待同步」（2026-11-29 拍板：它只承担入口，tooltip 本来就是
 *    「立即同步」；该状态只属状态栏与侧栏，与离线同型）；
 *  - Ribbon 在初始化／会话待续时不动（2026-09-11 拍板，其点击本身是重试路径）；
 *  - **非同步持有者**的锁占用短语（重置／同步设置／插件核对／退出登录）仍是状态栏
 *    独有的载体级补充（2026-09-20 拍板 A2）；**同步持有者有对应档位**，由场景
 *    「同步入口准备期（锁被握、无轮）」覆盖——该窗口实测 6.5s+，侧栏与 Ribbon
 *    必须同落运行档（2026-10-10 拍板）。
 */
type CarrierToken =
  | "loggedOut"
  | "connecting"
  | "running"
  | "cancelling"
  | "attention"
  | "offline"
  | "pendingChanges"
  | "ready";

interface CarrierScenario {
  name: string;
  token: CarrierToken;
  /** Ribbon 是否参与本场景（false = 上述已拍板例外）。 */
  ribbon: boolean;
  apply: (plugin: EasySyncPlugin) => void;
}

function sidebarStatusState(plugin: EasySyncPlugin): Record<string, unknown> {
  const state = plugin.state as never as {
    lastSyncTime: number;
    planReviewActive: boolean;
    pendingConflicts: unknown[];
    pendingRemoteDeletes: unknown[];
    pendingIssues: unknown[];
    syncHistory: Array<{ status: string }>;
  };
  return {
    isLoggedIn: plugin.auth?.authState.isLoggedIn ?? false,
    isInitializing: plugin.auth?.isInitializing ?? false,
    isPending: (plugin.auth as never as { isPending?: boolean })?.isPending ?? false,
    sessionPending:
      (plugin.auth as never as { isSessionPending?: boolean })?.isSessionPending ?? false,
    isRunning: plugin.syncExecutor?.isRunning ?? false,
    syncEntryInProgress: plugin.isSyncEntryInProgress,
    lastSyncTime: state.lastSyncTime,
    pendingCount:
      state.pendingConflicts.length
      + state.pendingRemoteDeletes.length
      + state.pendingIssues.filter((issue) =>
        !isDeferredBookkeepingPendingIssue(issue as never)).length
      // 片④ 本机独有条目与前三类同属"需要处理"，侧栏计数包含它们。
      + plugin.getLocalOnlyEntryCount(),
    planReviewActive: state.planReviewActive,
    autoSyncPaused: plugin.autoSyncPaused,
    localChangesPending: plugin.shouldShowPendingLocalChanges(),
    mutationRecovery: plugin.getMutationRecoveryDisplayState(),
    latestHistory: state.syncHistory?.[0],
    history: state.syncHistory,
    progress: plugin.progressStore.state,
  };
}

function barToken(el: FakeStatusBarElement, connecting: string): CarrierToken | "other" {
  if (el.classes.has("is-loggedOut")) return "loggedOut";
  if (el.classes.has("is-cancelling")) return "cancelling";
  if (el.classes.has("is-attention")) return "attention";
  if (el.classes.has("is-offline")) return "offline";
  if (el.classes.has("is-pendingChanges")) return "pendingChanges";
  if (el.classes.has("is-syncing")) {
    return el.attrs["aria-label"] === "正在取消…" ? "cancelling" : "running";
  }
  if (el.classes.has("is-ready") || el.classes.has("is-success")) return "ready";
  return el.attrs["aria-label"] === connecting ? "connecting" : "other";
}

function sidebarToken(presentation: { status: string; label: string }, i18n: I18n): CarrierToken | "other" {
  switch (presentation.status) {
    case "loggedOut":
      return "loggedOut";
    case "cancelling":
      return "cancelling";
    case "attention":
      return "attention";
    case "offline":
      return "offline";
    case "pendingChanges":
      return "pendingChanges";
    case "syncing":
      return "running";
    case "success":
      return "ready";
    case "ready":
      return presentation.label === i18n.t("syncView.never") ? "ready" : "connecting";
    default:
      return "other";
  }
}

function ribbonToken(plugin: EasySyncPlugin): CarrierToken | "other" {
  switch ((plugin as never as { getRibbonStatus(): string }).getRibbonStatus()) {
    case "loggedOut":
      return "loggedOut";
    case "cancelling":
      return "cancelling";
    case "attention":
      return "attention";
    case "syncing":
      return "running";
    case "success":
    case "ready":
      return "ready";
    default:
      return "other";
  }
}

describe("three-carrier parity — the same scenario must land on the same token", () => {
  const setState = (plugin: EasySyncPlugin, patch: Record<string, unknown>): void => {
    Object.assign(
      plugin.state as never as Record<string, unknown>,
      {
        planReviewActive: false,
        pendingConflicts: [],
        pendingRemoteDeletes: [],
        pendingIssues: [],
        syncHistory: [],
        lastSyncTime: 0,
      },
      patch,
    );
  };
  const setAuth = (
    plugin: EasySyncPlugin,
    patch: { isInitializing?: boolean; isLoggedIn?: boolean },
  ): void => {
    (plugin as never as { auth: unknown }).auth = {
      isInitializing: patch.isInitializing ?? false,
      authState: { isLoggedIn: patch.isLoggedIn ?? true },
    };
  };
  const setRecovery = (plugin: EasySyncPlugin, kind: string | null): void => {
    vi.spyOn(plugin as never, "getMutationRecoveryDisplayState").mockReturnValue(
      (kind ? { kind } : null) as never,
    );
  };

  const SCENARIOS: CarrierScenario[] = [
    {
      name: "未登录",
      token: "loggedOut",
      ribbon: true,
      apply: (p) => {
        setAuth(p, { isLoggedIn: false });
      },
    },
    {
      name: "登录初始化中（连接中）",
      token: "connecting",
      ribbon: false,
      apply: (p) => {
        setAuth(p, { isInitializing: true, isLoggedIn: false });
      },
    },
    {
      name: "会话待续（连接中）",
      token: "connecting",
      ribbon: false,
      apply: (p) => {
        (p as never as { auth: unknown }).auth = {
          isInitializing: false,
          isSessionPending: true,
          authState: { isLoggedIn: true },
        };
      },
    },
    {
      name: "运行中",
      token: "running",
      ribbon: true,
      apply: (p) => {
        p.syncExecutor = { isRunning: true, hasSideActionsInFlight: false } as never;
        setState(p, { lastSyncTime: 1, syncHistory: [{ status: "success" }] });
      },
    },
    {
      name: "同步入口准备期（锁被握、无轮）",
      token: "running",
      ribbon: true,
      apply: (p) => {
        // 点同步后、执行器开跑前：云端仓库检测与运行前准备（首同步实测 6.5s+）。
        // 三个载体都必须落运行档，而不是"空闲外观＋正在运行弹窗"错位（2026-10-10 拍板）。
        (p as never as { opLock: string | null }).opLock = "sync";
      },
    },
    {
      name: "正在取消",
      token: "cancelling",
      ribbon: true,
      apply: (p) => {
        p.syncExecutor = { isRunning: true, hasSideActionsInFlight: false } as never;
        setState(p, { lastSyncTime: 1, syncHistory: [{ status: "success" }] });
        (p.progressStore.state as { cancelRequested: boolean }).cancelRequested = true;
      },
    },
    {
      name: "计划待审阅",
      token: "attention",
      ribbon: true,
      apply: (p) => {
        setState(p, { planReviewActive: true, syncHistory: [{ status: "success" }] });
      },
    },
    {
      name: "冲突",
      token: "attention",
      ribbon: true,
      apply: (p) => {
        setState(p, {
          pendingConflicts: [{}, {}],
          lastSyncTime: 1,
          syncHistory: [{ status: "success" }],
        });
      },
    },
    {
      name: "待确认删除",
      token: "attention",
      ribbon: true,
      apply: (p) => {
        setState(p, {
          pendingRemoteDeletes: [{}],
          lastSyncTime: 1,
          syncHistory: [{ status: "success" }],
        });
      },
    },
    {
      name: "待处理事项",
      token: "attention",
      ribbon: true,
      apply: (p) => {
        setState(p, {
          pendingIssues: [{}, {}],
          lastSyncTime: 1,
          syncHistory: [{ status: "success" }],
        });
      },
    },
    {
      name: "本机独有条目（单向）",
      token: "attention",
      ribbon: true,
      apply: (p) => {
        p.syncDirection = "one-way";
        setState(p, {
          localOnlyCopyEntries: [{
            version: 1,
            path: "note.md",
            copyPath: "note（副本 2026-10-11 2345）.md",
            kind: "edited",
            recordedAt: 1,
          }],
          localOnlyCreatedEntries: [{
            version: 1,
            path: "new-note.md",
            recordedAt: 1,
          }],
          lastSyncTime: 1,
          syncHistory: [{ status: "success" }],
        });
      },
    },
    {
      name: "自动同步暂停",
      token: "attention",
      ribbon: true,
      apply: (p) => {
        p.autoSyncPaused = true;
        setState(p, { lastSyncTime: 1, syncHistory: [{ status: "cancelled" }] });
      },
    },
    {
      name: "最新可见轮仍有残余延后（旧健康时间不能把它染绿）",
      token: "attention",
      ribbon: false,
      apply: (p) => {
        setState(p, {
          lastSyncTime: 1,
          syncHistory: [{
            status: "partial",
            deferred: 2,
            conflicts: 0,
            errors: 0,
          }],
        });
      },
    },
    {
      name: "恢复阻塞",
      token: "attention",
      ribbon: true,
      apply: (p) => {
        setRecovery(p, "blocked");
        setState(p, { syncHistory: [{ status: "partial" }] });
      },
    },
    {
      name: "等待网络恢复",
      token: "attention",
      ribbon: true,
      apply: (p) => {
        setRecovery(p, "waiting-network");
        setState(p, { syncHistory: [{ status: "partial" }] });
      },
    },
    {
      name: "观察暂态轮（设备有网）",
      token: "connecting",
      ribbon: false,
      apply: (p) => {
        setState(p, { lastSyncTime: 1, syncHistory: [{ status: "retry-pending" }] });
      },
    },
    {
      name: "观察暂态轮（系统离线）",
      token: "offline",
      ribbon: false,
      apply: (p) => {
        setState(p, { lastSyncTime: 1, syncHistory: [{ status: "retry-pending" }] });
        vi.stubGlobal("navigator", { onLine: false });
      },
    },
    {
      name: "有本机改动待同步（没有排队的自动轮）",
      token: "pendingChanges",
      ribbon: false,
      apply: (p) => {
        p.syncInterval = 0;
        p.autoSyncChangeDelaySeconds = 0;
        (p as never as { _stateLoaded: boolean })._stateLoaded = true;
        setState(p, { lastSyncTime: 1, syncHistory: [{ status: "success" }] });
        (p as never as { localChangeWatermark: { mark(at: number): void } })
          .localChangeWatermark.mark(2);
      },
    },
    {
      name: "就绪（有成功轮）",
      token: "ready",
      ribbon: true,
      apply: (p) => {
        setState(p, { lastSyncTime: 1, syncHistory: [{ status: "success" }] });
      },
    },
    {
      name: "从未同步",
      token: "ready",
      ribbon: true,
      apply: () => {},
    },
  ];

  it.each(SCENARIOS)("$name", async (scenario) => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    scenario.apply(plugin);
    plugin.updateStatusBar();
    await flushStatusBarFrame();

    const view = Object.create(EasySyncSyncView.prototype) as never as {
      plugin: { i18n: I18n };
      getStatusPresentation: (state: unknown) => { status: string; label: string };
    };
    view.plugin = { i18n: plugin.i18n };

    try {
      const tokens = {
        bar: barToken(el, plugin.i18n.t("status.connecting")),
        sidebar: sidebarToken(view.getStatusPresentation(sidebarStatusState(plugin)), plugin.i18n),
        ribbon: scenario.ribbon ? ribbonToken(plugin) : scenario.token,
      };
      expect({ scenario: scenario.name, ...tokens }).toEqual({
        scenario: scenario.name,
        bar: scenario.token,
        sidebar: scenario.token,
        ribbon: scenario.token,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("pending local changes in the desktop bar (2026-11-29)", () => {
  function armPending(plugin: EasySyncPlugin): void {
    plugin.syncInterval = 0;
    plugin.autoSyncChangeDelaySeconds = 0;
    // 用户现场：定时与延迟都归零，但总开关仍显示开启（启动轮还开着）。
    // 「待同步」按"有没有排队的自动轮"判断，不读总开关——这一态必须显示。
    plugin.autoSyncOnStartup = true;
    (plugin as never as { _stateLoaded: boolean })._stateLoaded = true;
    // 显示翻转时会重画侧栏；测试里给一个没有叶子的工作区，render 走空。
    plugin.app = {
      workspace: { getLeavesOfType: () => [] },
    } as never;
    (plugin.state as never as { lastSyncTime: number }).lastSyncTime = 1_000;
    (plugin as never as {
      localChangeWatermark: { mark(at: number): void };
    }).localChangeWatermark.mark(2_000);
  }

  function watermarkOf(plugin: EasySyncPlugin): {
    mark(at: number): void;
    markRoundStarted(at: number): void;
    readonly lastChangeAt: number;
    readonly hasPendingChange: boolean;
  } {
    return (plugin as never as {
      localChangeWatermark: {
        mark(at: number): void;
        markRoundStarted(at: number): void;
        readonly lastChangeAt: number;
        readonly hasPendingChange: boolean;
      };
    }).localChangeWatermark;
  }

  it("keeps the icon-only slot: pending group, clock icon, no visible word", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    armPending(plugin);
    plugin.updateStatusBar();
    await flushStatusBarFrame();

    expect(el.classes.has("is-pendingChanges")).toBe(true);
    expect(el.classes.has("is-ready")).toBe(false);
    // 判据不是总开关：这一态出场时，设置页的「自动同步」仍显示已开启。
    expect(plugin.isAutoSyncMasterEnabled()).toBe(true);
    expect(plugin.autoSyncDirtyHint.pending).toBe(false);
    expect(RIBBON_STATUS_ICONS.pendingChanges).toBe("clock");
    const segment = segmentOf(el);
    expect(segment.className).toBe("status-bar-item-segment");
    // 右下角是纯图标位（2026-08-26 定稿不变）：「待同步」三个字只属侧栏，
    // 状态栏不渲染可见短词，完整句只进 tooltip 与 aria-label。
    expect(segment.children).toHaveLength(1);
    expect(segment.children[0].className).toBe("status-bar-item-icon");
    expect(el.attrs["aria-label"]).toBe("有本机改动待同步");
  });

  it("shows while an interval channel is still waiting for its next round", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    armPending(plugin);
    // 只开定时（等待下一轮、还没有排上队）：改动仍未被同步，如实提示。
    plugin.syncInterval = 3;
    plugin.updateStatusBar();
    await flushStatusBarFrame();

    expect(el.classes.has("is-pendingChanges")).toBe(true);
    expect(segmentOf(el).children).toHaveLength(1);
  });

  it("stays quiet while a change-triggered round is already queued", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    armPending(plugin);
    // 修改后触发：改动一发生就排上了 debounce，几秒内会开轮，不能闪一下橙。
    plugin.autoSyncChangeDelaySeconds = 7;
    plugin.autoSyncDirtyHint.mark();
    try {
      plugin.updateStatusBar();
      await flushStatusBarFrame();
      expect(el.classes.has("is-ready")).toBe(true);
      expect(el.classes.has("is-pendingChanges")).toBe(false);
    } finally {
      plugin.autoSyncDirtyHint.cancel();
    }
  });

  it("re-shows once the queued round is cancelled by turning the trigger off", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    armPending(plugin);
    plugin.autoSyncChangeDelaySeconds = 7;
    plugin.autoSyncDirtyHint.mark();
    try {
      // 关掉「修改后触发」会取消已排队的轮：此刻又回到"没人会接手"，
      // 状态栏必须立刻改回橙钟，不能等下一次改动。
      plugin.setAutoSyncChangeDelaySeconds(0);
      await flushStatusBarFrame();
      expect(el.classes.has("is-pendingChanges")).toBe(true);
    } finally {
      plugin.autoSyncDirtyHint.cancel();
    }
  });

  it("stays silent in one-way sync (local edits are never uploaded there)", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    armPending(plugin);
    plugin.syncDirection = "one-way";
    const state = plugin.state as never as Record<string, unknown>;
    state.localOnlyCopyEntries = [];
    state.localOnlyCreatedEntries = [];
    plugin.updateStatusBar();
    await flushStatusBarFrame();

    expect(el.classes.has("is-ready")).toBe(true);
    expect(segmentOf(el).children).toHaveLength(1);
  });

  it("clears once a healthy round covers the change", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    armPending(plugin);
    watermarkOf(plugin).markRoundStarted(2_500);
    (plugin.state as never as { lastSyncTime: number }).lastSyncTime = 3_000;
    (plugin as never as { settleLocalChangeWatermark(): void })
      .settleLocalChangeWatermark.call(plugin);

    expect(watermarkOf(plugin).hasPendingChange).toBe(false);
    plugin.updateStatusBar();
    await flushStatusBarFrame();
    expect(el.classes.has("is-ready")).toBe(true);
    expect(segmentOf(el).children).toHaveLength(1);
  });

  it("keeps pending when the change arrived while the round was running", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    armPending(plugin);
    watermarkOf(plugin).markRoundStarted(2_500);
    watermarkOf(plugin).mark(3_000); // 轮中编辑：这一轮没扫到
    (plugin.state as never as { lastSyncTime: number }).lastSyncTime = 4_000;
    (plugin as never as { settleLocalChangeWatermark(): void })
      .settleLocalChangeWatermark.call(plugin);

    expect(watermarkOf(plugin).hasPendingChange).toBe(true);
    plugin.updateStatusBar();
    await flushStatusBarFrame();
    expect(el.classes.has("is-pendingChanges")).toBe(true);
  });

  it("starts a manual sync when the pending item is clicked", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    armPending(plugin);
    const sync = vi
      .spyOn(plugin, "startManualSync")
      .mockResolvedValue(undefined as never);
    (plugin as never as { initStatusBar(): void }).initStatusBar.call(plugin);

    el.clickHandler!();

    expect(sync).toHaveBeenCalledOnce();
  });
});

describe("initStatusBar one-time binding", () => {
  it("adds the item class + mod-clickable and binds a single click to handleRibbonClick", () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    const handleClick = vi
      .spyOn(
        plugin as unknown as { handleRibbonClick: () => Promise<void> },
        "handleRibbonClick",
      )
      .mockResolvedValue(undefined);

    (plugin as never as { initStatusBar: () => void }).initStatusBar.call(plugin);

    expect(el.classes.has("easy-sync-status-bar-item")).toBe(true);
    expect(el.classes.has("mod-clickable")).toBe(true);
    expect(el.clickHandler).toBeTruthy();
    el.clickHandler!();
    expect(handleClick).toHaveBeenCalledOnce();
  });

  it("is a no-op when the status bar item does not exist (mobile guard)", () => {
    const plugin = makePlugin(createFakeStatusBarElement());
    (plugin as never as { statusBarEl: unknown }).statusBarEl = null;
    expect(() =>
      (plugin as never as { initStatusBar: () => void }).initStatusBar.call(plugin),
    ).not.toThrow();
  });
});

describe("状态图标开关（桌面端显隐）", () => {
  it("hides the desktop item when the toggle is off and restores it when on", () => {
    // 桌面常规 UI 上宿主状态栏一直可见，本插件状态项此前没有开关；
    // 「状态图标」开关把它也纳入同一个控制（2026-11-29）。
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    plugin.statusIcon = true;
    plugin.applyStatusIcon();
    expect(el.shown).toBe(true);

    plugin.statusIcon = false;
    plugin.applyStatusIcon();
    expect(el.shown).toBe(false);

    plugin.statusIcon = true;
    plugin.applyStatusIcon();
    expect(el.shown).toBe(true);
  });

  it("leaves the mobile emulated UI to the strong-display path", () => {
    // 移动端 UI 形态下状态栏整条被宿主藏起，显隐由强显路径负责；
    // 桌面显隐入口不得抢走它（否则真机/模拟形态开关失效）。
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    Object.defineProperty(plugin, "platformFacts", {
      value: { isMobile: true, isDesktop: false },
      configurable: true,
    });
    plugin.statusIcon = false;

    plugin.applyStatusIcon();

    expect(el.shown).toBeUndefined();
  });
});

describe("one-way local-only entries in the desktop bar (片④)", () => {
  it("lights the same attention member as the sidebar and gates on the direction", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    const records = {
      localOnlyCopyEntries: [{
        version: 1,
        path: "note.md",
        copyPath: "note（副本 2026-10-11 2345）.md",
        kind: "edited",
        recordedAt: 1,
      }],
      localOnlyCreatedEntries: [{ version: 1, path: "new-note.md", recordedAt: 1 }],
      lastSyncTime: 1,
      syncHistory: [{ status: "success" }],
    };
    Object.assign(plugin.state as never as Record<string, unknown>, records);

    // 双向模式：这类记录不产生任何条目，也不点亮状态栏。
    plugin.syncDirection = "two-way";
    expect(plugin.getLocalOnlyRows()).toEqual([]);
    expect(plugin.getLocalOnlyEntryCount()).toBe(0);
    plugin.updateStatusBar();
    await flushStatusBarFrame();
    expect(el.classes.has("is-ready")).toBe(true);
    expect(el.classes.has("is-attention")).toBe(false);

    // 单向模式：条目与计数出现，状态栏与侧栏用同一句「需要处理 N」。
    plugin.syncDirection = "one-way";
    expect(plugin.getLocalOnlyRows()).toEqual([
      {
        kind: "edited",
        path: "note.md",
        targetPath: "note（副本 2026-10-11 2345）.md",
      },
      { kind: "created", path: "new-note.md", targetPath: "new-note.md" },
    ]);
    expect(plugin.getLocalOnlyEntryCount()).toBe(2);
    plugin.updateStatusBar();
    await flushStatusBarFrame();
    expect(el.classes.has("is-attention")).toBe(true);
    expect(el.attrs["aria-label"]).toBe(plugin.i18n.t("syncView.issues.title", {
      count: 2,
    }));
  });
});

describe("local-only ignore memory in the carriers (片⑤)", () => {
  const copyPath = "note（副本 2026-10-11 2345）.md";

  function seedLocalOnly(
    plugin: EasySyncPlugin,
    ignoredPaths: readonly string[],
  ): void {
    plugin.syncDirection = "one-way";
    Object.assign(plugin.state as never as Record<string, unknown>, {
      localOnlyCopyEntries: [{
        version: 1,
        path: "note.md",
        copyPath,
        kind: "edited",
        recordedAt: 1,
      }],
      localOnlyCreatedEntries: [
        { version: 1, path: "new-note.md", recordedAt: 1 },
        { version: 1, path: "other-new.md", recordedAt: 1 },
      ],
      localOnlyIgnoreMemory: {
        schemaVersion: 1,
        kind: "local-only-ignore-memory",
        ignoredPaths: [...ignoredPaths],
      },
      lastSyncTime: 1,
      syncHistory: [{ status: "success" }],
    });
  }

  it("drops ignored entries from rows, counts and the desktop bar alike", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    seedLocalOnly(plugin, ["new-note.md"]);

    // 单一真源：侧栏行与桌面计数都读同一份投影，忽略只滤显示。
    expect(plugin.getLocalOnlyRows().map((row) => row.targetPath)).toEqual([
      copyPath,
      "other-new.md",
    ]);
    expect(plugin.getLocalOnlyEntryCount()).toBe(2);
    plugin.updateStatusBar();
    await flushStatusBarFrame();
    expect(el.classes.has("is-attention")).toBe(true);
    expect(el.attrs["aria-label"]).toBe(
      plugin.i18n.t("syncView.issues.title", { count: 2 }),
    );

    // 全部忽略：条目与计数归零，状态栏回落就绪。
    seedLocalOnly(plugin, [copyPath, "new-note.md", "other-new.md"]);
    expect(plugin.getLocalOnlyRows()).toEqual([]);
    expect(plugin.getLocalOnlyEntryCount()).toBe(0);
    plugin.updateStatusBar();
    await flushStatusBarFrame();
    expect(el.classes.has("is-ready")).toBe(true);
    expect(el.classes.has("is-attention")).toBe(false);

    // 未忽略的条目不受影响。
    seedLocalOnly(plugin, []);
    expect(plugin.getLocalOnlyEntryCount()).toBe(3);
  });

  it("writes the ignore memory on the row action without any notice", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    seedLocalOnly(plugin, []);
    const ignoreLocalOnlyPath = vi.fn().mockResolvedValue(undefined);
    Object.assign(plugin.state as never as Record<string, unknown>, {
      ignoreLocalOnlyPath,
    });
    const statusBar = vi.spyOn(plugin, "updateStatusBar");
    const noticeShow = vi.spyOn(plugin.noticeCenter, "show");

    await plugin.ignoreLocalOnlyEntry(copyPath);

    expect(ignoreLocalOnlyPath).toHaveBeenCalledWith(copyPath);
    expect(statusBar).toHaveBeenCalled();
    // 行消失即反馈：不加 Notice（文案稿没有该键）。
    expect(noticeShow).not.toHaveBeenCalled();
  });
});

describe("status repaint guards", () => {
  it("does not rebuild the status segment when the visible tuple is unchanged", () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    const empty = vi.spyOn(el, "empty");
    // Drive the coalesced paint directly: this test is about the signature
    // guard, not the rAF coalescing owned by `updateStatusBar`.
    const paint = plugin.statusRibbonController.doUpdateStatusBar
      .bind(plugin.statusRibbonController);

    paint();
    const firstSegment = segmentOf(el);

    paint();

    expect(empty).toHaveBeenCalledOnce();
    expect(segmentOf(el)).toBe(firstSegment);
  });

  it("skips a hidden settings page and coalesces a visible one", () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    const refresh = vi.fn();
    const refreshSoon = (plugin as never as {
      refreshSettingsSyncStateSoon: () => void;
    }).refreshSettingsSyncStateSoon.bind(plugin);

    (plugin as never as { settingsTab: unknown }).settingsTab = {
      containerEl: { isShown: () => false },
      refreshSyncState: refresh,
    };
    refreshSoon();
    expect(refresh).not.toHaveBeenCalled();

    (plugin as never as { settingsTab: unknown }).settingsTab = {
      containerEl: { isShown: () => true },
      refreshSyncState: refresh,
    };
    refreshSoon();
    expect(refresh).toHaveBeenCalledOnce();

    // A second status update inside the same second must not re-render the
    // settings page again; the trailing timer owns the next repaint.
    refreshSoon();
    expect(refresh).toHaveBeenCalledOnce();
  });
});

describe("residual deferred visible sync truth", () => {
  const deferredDownloadIssue = {
    path: "录音/热文件.m4a",
    actionType: SyncActionType.Download,
    issueCode: "transfer-remote-moving" as const,
    reason: "下载期间云端文件已更新，将重新核对",
    updatedAt: 10,
    consecutiveFailures: 1,
  };
  const realPendingIssue = {
    path: "真实失败.md",
    actionType: SyncActionType.Upload,
    issueCode: "transfer-network" as const,
    reason: "网络中断",
    updatedAt: 11,
  };
  const setResidualDeferralState = (plugin: EasySyncPlugin): void => {
    Object.assign(
      plugin.state as never as Record<string, unknown>,
      {
        planReviewActive: false,
        pendingConflicts: [],
        pendingRemoteDeletes: [],
        pendingIssues: [],
        lastSyncTime: 1,
        syncHistory: [{
          status: "partial",
          deferred: 2,
          conflicts: 0,
          errors: 0,
        }],
      },
    );
  };
  const sidebarPresentation = (plugin: EasySyncPlugin) => {
    const view = Object.create(EasySyncSyncView.prototype) as never as {
      plugin: { i18n: I18n };
      getStatusPresentation: (state: unknown) => { status: string; label: string };
    };
    view.plugin = { i18n: plugin.i18n };
    return view.getStatusPresentation(sidebarStatusState(plugin));
  };

  it("shows the honest partial label instead of green when old lastSyncTime is healthy", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    setResidualDeferralState(plugin);
    plugin.updateStatusBar();
    await flushStatusBarFrame();

    expect(el.classes.has("is-attention")).toBe(true);
    expect(el.classes.has("is-ready")).toBe(false);
    expect(el.attrs["aria-label"]).toBe("部分完成");
  });

  it("keeps residual deferrals ahead of pending-local-changes while pending changes wait for an idle state", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    setResidualDeferralState(plugin);
    vi.spyOn(plugin, "shouldShowPendingLocalChanges").mockReturnValue(true);
    plugin.updateStatusBar();
    await flushStatusBarFrame();

    expect(el.classes.has("is-attention")).toBe(true);
    expect(el.classes.has("is-pendingChanges")).toBe(false);
  });

  it("does not let transfer-remote-moving bookkeeping become 需要处理 N or hide 部分完成", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    setResidualDeferralState(plugin);
    (plugin.state as never as { pendingIssues: unknown[] }).pendingIssues = [
      deferredDownloadIssue,
    ];
    plugin.updateStatusBar();
    await flushStatusBarFrame();

    expect(el.classes.has("is-attention")).toBe(true);
    expect(el.attrs["aria-label"]).toBe("部分完成");
    expect(sidebarPresentation(plugin)).toEqual({
      status: "attention",
      label: "部分完成",
    });
  });

  it("keeps real pending issues ahead of residual deferrals", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    setResidualDeferralState(plugin);
    (plugin.state as never as { pendingIssues: unknown[] }).pendingIssues = [
      deferredDownloadIssue,
      realPendingIssue,
    ];
    plugin.updateStatusBar();
    await flushStatusBarFrame();

    expect(el.classes.has("is-attention")).toBe(true);
    expect(el.attrs["aria-label"]).toBe("需要处理 1");
    expect(sidebarPresentation(plugin)).toEqual({
      status: "attention",
      label: "需要处理 1",
    });
  });

  it("keeps a breaker back-off row on transfer-remote-moving as real pending work", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    setResidualDeferralState(plugin);
    (plugin.state as never as { syncHistory: unknown[] }).syncHistory = [{
      id: "run-breaker",
      mode: "auto",
      status: "partial",
      deferred: 0,
      conflicts: 0,
      errors: 1,
      breakerDeferredErrors: 1,
    }];
    (plugin.state as never as { pendingIssues: unknown[] }).pendingIssues = [{
      ...deferredDownloadIssue,
      actionType: SyncActionType.RetryLater,
      breakerDeferral: true,
      consecutiveFailures: 3,
    }];
    plugin.updateStatusBar();
    await flushStatusBarFrame();

    expect(el.classes.has("is-attention")).toBe(true);
    expect(el.attrs["aria-label"]).toBe("需要处理 1");
    expect(sidebarPresentation(plugin)).toEqual({
      status: "attention",
      label: "需要处理 1",
    });
  });

  it("does not let a newer recovery-only history row hide residual deferrals", async () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    setResidualDeferralState(plugin);
    (plugin.state as never as { syncHistory: unknown[] }).syncHistory = [
      {
        id: "mutation-recovery-1",
        mode: "auto",
        status: "success",
        deferred: 0,
        conflicts: 0,
        errors: 0,
        recovery: {
          state: "recovered",
          total: 1,
          settled: 1,
          remaining: 0,
          updatedAt: 99,
        },
      },
      {
        id: "run-partial",
        mode: "manual",
        status: "partial",
        deferred: 2,
        conflicts: 0,
        errors: 0,
      },
    ];
    (plugin.state as never as { pendingIssues: unknown[] }).pendingIssues = [
      deferredDownloadIssue,
    ];
    plugin.updateStatusBar();
    await flushStatusBarFrame();

    expect(el.classes.has("is-attention")).toBe(true);
    expect(el.attrs["aria-label"]).toBe("部分完成");
    expect(sidebarPresentation(plugin)).toEqual({
      status: "attention",
      label: "部分完成",
    });
  });

  it("never paints Ribbon success for a residual-deferral partial", () => {
    const el = createFakeStatusBarElement();
    const plugin = makePlugin(el);
    setResidualDeferralState(plugin);
    expect(plugin.getRibbonStatus()).toBe("ready");
  });
});
