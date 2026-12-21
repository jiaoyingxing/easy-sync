/**
 * EasySync repository join offer (carrier 20261003-2128, R1) — main-layer
 * behavior: gate conditions, name comparison, count-only offer, the
 * offer→list→offer loop, RS priority at the first-sync wiring points, and
 * the fresh-login notice. 2026-10-10 追加：首同步前两次询问的并发预取（R4）、
 * 只读准备期可取消（R1）与 RS 检测失败可见化（R2）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const vaultJoinAwaitAction = vi.hoisted(() => vi.fn());
const vaultJoinArgs = vi.hoisted(() => [] as unknown[][]);
const vaultJoinListAwaitAction = vi.hoisted(() => vi.fn());
const vaultJoinListArgs = vi.hoisted(() => [] as unknown[][]);
const createGateAwaitDecision = vi.hoisted(() => vi.fn());
const rsOfferAwaitAction = vi.hoisted(() => vi.fn());
const rsOfferArgs = vi.hoisted(() => [] as unknown[][]);
const rsFailureAwaitAction = vi.hoisted(() => vi.fn());
const rsFailureArgs = vi.hoisted(() => [] as unknown[][]);
const syncPlanAlertArgs = vi.hoisted(() => [] as unknown[][]);
const syncPlanAlertOpen = vi.hoisted(() => vi.fn());

vi.mock("../src/auth/auth-module", () => ({
  AuthModule: class {},
}));

vi.mock("../src/onedrive/client", () => ({
  OneDriveClient: class {},
}));

vi.mock("../src/sync/local-scanner", () => ({
  LocalScanner: class {},
  createFolderSyncScopeSnapshotV1: () => ({
    version: 1,
    includedPaths: [],
    excludedFolders: [],
  }),
  isEasySyncInternalPath: () => false,
  normalizeExcludedFolders: (paths: unknown[]) => paths.filter(
    (path): path is string => typeof path === "string" && path.length > 0,
  ),
}));

vi.mock("../src/sync/state-manager", () => ({
  StateManager: class {},
  SyncPathMutationRecoveryError: class extends Error {},
  ConservativeResetBlockedError: class extends Error {},
  MAX_MUTATION_CHECKPOINT_BATCH: 64,
}));

vi.mock("../src/sync/diagnostic-logger", () => ({
  DiagnosticLogger: class {
    log = vi.fn();
    warn = vi.fn();
    error = vi.fn();
    setAdapter = vi.fn();
  },
}));

vi.mock("../src/ui/settings-tab", () => ({
  EasySyncSettingTab: class {},
}));

vi.mock("../src/ui/sync-view", () => ({
  SYNC_VIEW_TYPE: "easy-sync-detail",
  EasySyncSyncView: class {
    render = vi.fn();
  },
}));

vi.mock("../src/ui/ribbon-status", () => ({
  RIBBON_STATUS_ICONS: {},
  resolveRibbonStatus: () => ({
    icon: "cloud",
    label: "idle",
    ariaLabel: "idle",
    tooltip: "idle",
    cssClass: "",
    needsAttention: false,
  }),
}));

vi.mock("../src/ui/confirm-modal", () => ({
  ConfirmModal: class {},
  SyncPlanAlertModal: class {
    open = syncPlanAlertOpen;
    constructor(...args: unknown[]) {
      syncPlanAlertArgs.push(args);
    }
  },
}));

vi.mock("../src/ui/scope-crossing-prompt-modal", () => ({
  ScopeCrossingPromptModal: class {},
}));

vi.mock("../src/ui/vault-join-offer-modal", () => ({
  VaultJoinOfferModal: class {
    awaitAction = vaultJoinAwaitAction;
    constructor(...args: unknown[]) {
      vaultJoinArgs.push(args);
    }
  },
}));

// 「作为新仓库同步」的逐字门槛：本轮新增，必须显式 mock，否则真实弹框会
// 打开并悬住 await，导致测试超时。
vi.mock("../src/ui/typed-gate-modal", () => ({
  TypedGateModal: class {
    awaitDecision = createGateAwaitDecision;
  },
  typedGateViews: () => ({}),
}));

vi.mock("../src/ui/vault-join-repository-list-modal", () => ({
  VaultJoinRepositoryListModal: class {
    awaitAction = vaultJoinListAwaitAction;
    constructor(...args: unknown[]) {
      vaultJoinListArgs.push(args);
    }
  },
}));

vi.mock("../src/ui/rs-migration-offer-modal", () => ({
  RsMigrationOfferModal: class {
    awaitAction = rsOfferAwaitAction;
    constructor(...args: unknown[]) {
      rsOfferArgs.push(args);
    }
  },
}));

vi.mock("../src/ui/rs-migration-failure-modal", () => ({
  RsMigrationFailureModal: class {
    awaitAction = rsFailureAwaitAction;
    constructor(...args: unknown[]) {
      rsFailureArgs.push(args);
    }
  },
  RsMigrationGuideModal: class {},
}));

import EasySyncPlugin from "../src/main";
import { OneDriveDriveUnavailableError } from "../src/onedrive/types";
import {
  VaultNameFollowingController,
  createVaultNameEntry,
  createVaultNameRegistry,
  serializeVaultNameRegistry,
  VAULT_NAME_PENDING_ISSUE_PATH,
} from "../src/sync/vault-name-following";
import { NOTICE_PRIORITY } from "../src/ui/notice-center";

function makePlugin(): {
  plugin: EasySyncPlugin;
  t: ReturnType<typeof vi.fn>;
} {
  const plugin = new EasySyncPlugin();
  plugin.diag = {
    isEnabled: vi.fn().mockReturnValue(false),
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as never;
  const t = vi.fn((key: string) => key);
  plugin.i18n = { t, language: "zh-cn" } as never;
  plugin.noticeCenter = {
    show: vi.fn(),
    clear: vi.fn(),
    dispose: vi.fn(),
  } as never;
  vi.spyOn(plugin.app.vault, "getName").mockReturnValue("奇奇怪怪");
  return { plugin, t };
}

/** 检测层的注入：数组＝「有活仓但都不同名」（名单完整），`"same-name"`＝同名
 *  快通道命中（名单未列举，2026-10-10 R3），Error＝检测失败。 */
type DetectionInput = string[] | Error | "same-name";

function attachDetection(
  plugin: EasySyncPlugin,
  detection: DetectionInput,
): { detect: ReturnType<typeof vi.fn> } {
  const detect = vi.fn();
  if (detection instanceof Error) {
    detect.mockRejectedValue(detection);
  } else if (detection === "same-name") {
    detect.mockResolvedValue({ kind: "same-name" });
  } else if (detection.length === 0) {
    detect.mockResolvedValue({ kind: "none" });
  } else {
    detect.mockResolvedValue({ kind: "others", repositories: detection });
  }
  plugin.onedrive = { detectExistingEasySyncRepositories: detect } as never;
  plugin.syncExecutor = { isRunning: false } as never;
  plugin.state = {
    lastSyncTime: 0,
    baseSnapshot: [],
    planReviewActive: false,
  } as never;
  plugin.auth = {
    authState: { isLoggedIn: true, accountId: "account" },
  } as never;
  return { detect };
}

function attachNamingController(
  plugin: EasySyncPlugin,
  probeStatus: "live" | "absent" | "unknown",
  options: {
    liveDirectory?: boolean;
    reserved?: boolean;
    registered?: boolean;
    children?: Record<string, Array<{ name: string; folder?: boolean }>>;
  } = {},
) {
  const registry = createVaultNameRegistry();
  if (options.reserved) {
    registry.vaults["other-vault"] = createVaultNameEntry("奇奇怪怪");
  }
  if (options.registered) {
    registry.vaults["vault-a"] = createVaultNameEntry("奇奇怪怪");
  }
  const naming = {
    probeLiveRepositoryForVaultName: vi.fn().mockResolvedValue(probeStatus),
    listVaultDirectories: vi.fn().mockResolvedValue(
      options.liveDirectory === false
        ? []
        : [{ id: "vault-a", name: "奇奇怪怪", folder: {} }],
    ),
    readVaultNameRegistry: vi.fn().mockResolvedValue(
      options.reserved || options.registered
        ? {
            id: "registry",
            eTag: "registry-e",
            content: serializeVaultNameRegistry(registry),
          }
        : null,
    ),
    createVaultNameRegistry: vi.fn(),
    updateVaultNameRegistry: vi.fn(),
  };
  const listFolderChildrenById = vi.fn(async (id: string) =>
    (options.children?.[id] ?? []).map((child) => ({
      id: `${id}/${child.name}`,
      name: child.name,
      ...(child.folder ? { folder: {} } : { file: {} }),
    })));
  const controller = new VaultNameFollowingController(
    { vaultNaming: naming, listFolderChildrenById } as never,
    () => "奇奇怪怪",
    { read: async () => null, write: async () => {} },
  );
  plugin.vaultNameFollowing = controller;
  return {
    classify: vi.spyOn(controller, "classifyFirstSyncVaultName"),
  };
}

function callOffer(plugin: EasySyncPlugin): Promise<string> {
  return (plugin as never as {
    maybeOfferExistingVaultJoin(): Promise<string>;
  }).maybeOfferExistingVaultJoin();
}

function callNotice(plugin: EasySyncPlugin): Promise<void> {
  return (plugin as never as {
    offerVaultJoinNoticeAfterFreshLogin(): Promise<void>;
  }).offerVaultJoinNoticeAfterFreshLogin();
}

describe("maybeOfferExistingVaultJoin", () => {
  afterEach(() => {
    vaultJoinAwaitAction.mockReset();
    vaultJoinArgs.length = 0;
    createGateAwaitDecision.mockReset();
    vaultJoinListAwaitAction.mockReset();
    vaultJoinListArgs.length = 0;
    syncPlanAlertArgs.length = 0;
    syncPlanAlertOpen.mockReset();
    vi.restoreAllMocks();
  });

  it("continues the plain first sync when the cloud has no EasySync repositories", async () => {
    const { plugin } = makePlugin();
    const { detect } = attachDetection(plugin, []);

    await expect(callOffer(plugin)).resolves.toBe("continue");
    expect(detect).toHaveBeenCalledOnce();
    expect(vaultJoinArgs).toHaveLength(0);
  });

  it("continues without an offer when a repository name matches byte-for-byte", async () => {
    const { plugin } = makePlugin();
    attachDetection(plugin, ["其他库", "奇奇怪怪"]);

    await expect(callOffer(plugin)).resolves.toBe("continue");
    expect(vaultJoinArgs).toHaveLength(0);
  });

  it("continues join when the only live repository differs by letter case", async () => {
    const { plugin } = makePlugin();
    vi.spyOn(plugin.app.vault, "getName").mockReturnValue("Notes");
    attachDetection(plugin, ["notes"]);
    attachNamingController(plugin, "live");

    await expect(callOffer(plugin)).resolves.toBe("continue");
    expect(vaultJoinArgs).toHaveLength(0);
  });

  it("names this vault in the title and asks for the typed gate before a fresh sync", async () => {
    const { plugin, t } = makePlugin();
    attachDetection(plugin, ["工作库", "生活库"]);
    vaultJoinAwaitAction.mockResolvedValue({ action: "fresh-sync" });
    createGateAwaitDecision.mockResolvedValue(true);

    await expect(callOffer(plugin)).resolves.toBe("continue");
    // 标题带本机库名（2026-12-01：说真相，不说"检测到已有仓库"）。
    expect(t).toHaveBeenCalledWith("vaultJoin.offerTitle", { vault: "奇奇怪怪" });
    // 正文不再吃数量参数。
    expect(t).toHaveBeenCalledWith("vaultJoin.offerBody");
    expect(t).not.toHaveBeenCalledWith("vaultJoin.offerBody", expect.anything());
    // 新建必须先过逐字门槛。
    expect(createGateAwaitDecision).toHaveBeenCalledOnce();
  });

  it("stays on the offer when the typed gate is cancelled", async () => {
    const { plugin } = makePlugin();
    attachDetection(plugin, ["工作库"]);
    vaultJoinAwaitAction
      .mockResolvedValueOnce({ action: "fresh-sync" })
      .mockResolvedValueOnce({ action: "dismiss" });
    createGateAwaitDecision.mockResolvedValue(false);

    // 取消门槛＝回到选择页，不进入同步；第二次是 dismiss。
    await expect(callOffer(plugin)).resolves.toBe("abort");
    expect(createGateAwaitDecision).toHaveBeenCalledOnce();
    expect(vaultJoinArgs).toHaveLength(2);
  });

  it("opens the repository list on join, then returns to the offer until a decision", async () => {
    const { plugin } = makePlugin();
    attachDetection(plugin, ["工作库", "生活库"]);
    vaultJoinAwaitAction
      .mockResolvedValueOnce({ action: "join" })
      .mockResolvedValueOnce({ action: "fresh-sync" });
    vaultJoinListAwaitAction.mockResolvedValue(undefined);
    createGateAwaitDecision.mockResolvedValue(true);

    await expect(callOffer(plugin)).resolves.toBe("continue");

    expect(vaultJoinAwaitAction).toHaveBeenCalledTimes(2);
    expect(vaultJoinListAwaitAction).toHaveBeenCalledOnce();
    const listViews = vaultJoinListArgs[0]?.[1] as Record<string, unknown>;
    expect(listViews.title).toBe("vaultJoin.listTitle");
    expect(listViews.rows).toEqual(["工作库", "生活库"]);
    expect(listViews.guideSteps).toEqual([
      "vaultJoin.listGuideStepRename",
      "vaultJoin.listGuideStepSync",
    ]);
    expect(listViews.copiedNotice).toBe("vaultJoin.nameCopied");
    expect(listViews.openVaultManagerLabel).toBe("syncView.vaultRename.goRename");
  });

  it("stops this round when the offer is dismissed", async () => {
    const { plugin } = makePlugin();
    attachDetection(plugin, ["工作库"]);
    vaultJoinAwaitAction.mockResolvedValue({ action: "dismiss" });

    await expect(callOffer(plugin)).resolves.toBe("abort");
    expect(vaultJoinListAwaitAction).not.toHaveBeenCalled();
  });

  it("blocks first sync when exact-name classification is unavailable", async () => {
    const { plugin, t } = makePlugin();
    attachDetection(plugin, []);
    const classifyFirstSyncVaultName = vi.fn().mockResolvedValue("unavailable");
    (plugin as never as { vaultNameFollowing: unknown }).vaultNameFollowing = {
      classifyFirstSyncVaultName,
    };

    await expect(callOffer(plugin)).resolves.toBe("abort");

    expect(classifyFirstSyncVaultName).toHaveBeenCalledWith("奇奇怪怪");
    expect(vaultJoinArgs).toHaveLength(0);
    expect(syncPlanAlertOpen).toHaveBeenCalledOnce();
    expect(t).toHaveBeenCalledWith("vaultJoin.nameUnavailableTitle");
    expect(t).toHaveBeenCalledWith(
      "vaultJoin.nameUnavailable",
      { name: "奇奇怪怪" },
    );
    const args = syncPlanAlertArgs[0] ?? [];
    expect(args[1]).toBe("vaultJoin.nameUnavailableTitle");
    expect(args[2]).toEqual(["vaultJoin.nameUnavailable"]);
    expect(args[3]).toBe("syncView.vaultRename.goRename");
  });

  it("does not enter the typed fresh-creation gate for an unavailable name", async () => {
    const { plugin } = makePlugin();
    attachDetection(plugin, ["工作库"]);
    vaultJoinAwaitAction.mockResolvedValueOnce({ action: "fresh-sync" });
    const classifyFirstSyncVaultName = vi.fn().mockResolvedValue("create-fresh");
    const isNewVaultNameAvailable = vi.fn().mockResolvedValue(false);
    (plugin as never as { vaultNameFollowing: unknown }).vaultNameFollowing = {
      classifyFirstSyncVaultName,
      isNewVaultNameAvailable,
    };

    await expect(callOffer(plugin)).resolves.toBe("abort");

    expect(createGateAwaitDecision).not.toHaveBeenCalled();
    expect(syncPlanAlertOpen).toHaveBeenCalledOnce();
    expect(vaultJoinArgs).toHaveLength(1);
  });

  it("blocks creation after a detection failure when the name is confirmed unavailable", async () => {
    const { plugin } = makePlugin();
    attachDetection(plugin, new Error("listing unavailable"));
    const classifyFirstSyncVaultName = vi.fn().mockResolvedValue("unavailable");
    (plugin as never as { vaultNameFollowing: unknown }).vaultNameFollowing = {
      classifyFirstSyncVaultName,
    };

    await expect(callOffer(plugin)).resolves.toBe("abort");
    expect(syncPlanAlertOpen).toHaveBeenCalledOnce();
  });

  it("keeps the same-name fast path out of fresh-creation admission", async () => {
    const { plugin } = makePlugin();
    attachDetection(plugin, "same-name");
    const isNewVaultNameAvailable = vi.fn().mockResolvedValue(false);
    (plugin as never as { vaultNameFollowing: unknown }).vaultNameFollowing = {
      isNewVaultNameAvailable,
    };

    await expect(callOffer(plugin)).resolves.toBe("continue");
    expect(isNewVaultNameAvailable).not.toHaveBeenCalled();
  });

  it("stays silent when the same-name fast path answered without listing", async () => {
    // 快通道命中（名单未列举）：这条路上既不弹框也不能弹登录提示（零打扰不变）。
    const { plugin } = makePlugin();
    attachDetection(plugin, "same-name");

    await expect(callOffer(plugin)).resolves.toBe("continue");
    expect(vaultJoinArgs).toHaveLength(0);
  });

  it("continues join after a detection error when a live same-name repo is found", async () => {
    const { plugin } = makePlugin();
    attachDetection(plugin, new Error("listing unavailable"));
    const { classify } = attachNamingController(plugin, "live");

    await expect(callOffer(plugin)).resolves.toBe("continue");

    expect(classify).toHaveBeenCalledWith("奇奇怪怪");
    expect(syncPlanAlertOpen).not.toHaveBeenCalled();
    expect(vaultJoinArgs).toHaveLength(0);
  });

  it("continues join when detection reports none despite a live same-name repo", async () => {
    const { plugin } = makePlugin();
    attachDetection(plugin, []);
    attachNamingController(plugin, "live");

    await expect(callOffer(plugin)).resolves.toBe("continue");

    expect(syncPlanAlertOpen).not.toHaveBeenCalled();
    expect(vaultJoinArgs).toHaveLength(0);
  });

  it("checks for a missed exact-name repo before offering fresh creation", async () => {
    const { plugin } = makePlugin();
    attachDetection(plugin, ["工作库"]);
    attachNamingController(plugin, "live");
    vaultJoinAwaitAction.mockResolvedValue({ action: "dismiss" });

    await expect(callOffer(plugin)).resolves.toBe("continue");

    expect(vaultJoinArgs).toHaveLength(0);
    expect(syncPlanAlertOpen).not.toHaveBeenCalled();
  });

  it("does not offer fresh creation before resolving a same-name non-live occupation", async () => {
    const { plugin } = makePlugin();
    attachDetection(plugin, ["工作库"]);
    attachNamingController(plugin, "absent", {
      liveDirectory: true,
      children: {
        "vault-a": [{ name: "files", folder: true }],
        "vault-a/files": [{ name: "note.md" }],
      },
    });
    vaultJoinAwaitAction.mockResolvedValue({ action: "dismiss" });

    await expect(callOffer(plugin)).resolves.toBe("abort");

    expect(vaultJoinArgs).toHaveLength(0);
    expect(syncPlanAlertOpen).toHaveBeenCalledOnce();
  });

  it("blocks a reserved-only name before offering fresh creation", async () => {
    const { plugin } = makePlugin();
    attachDetection(plugin, ["工作库"]);
    attachNamingController(plugin, "absent", { liveDirectory: false, reserved: true });
    vaultJoinAwaitAction.mockResolvedValue({ action: "dismiss" });

    await expect(callOffer(plugin)).resolves.toBe("abort");

    expect(vaultJoinArgs).toHaveLength(0);
    expect(syncPlanAlertOpen).toHaveBeenCalledOnce();
  });

  it("stops without the occupied-name dialog when exact-name liveness is unknown", async () => {
    const { plugin } = makePlugin();
    attachDetection(plugin, new Error("listing unavailable"));
    attachNamingController(plugin, "unknown", { liveDirectory: true });
    const noticeShow = (plugin.noticeCenter as never as {
      show: ReturnType<typeof vi.fn>;
    }).show;

    await expect(callOffer(plugin)).resolves.toBe("abort");

    expect(syncPlanAlertOpen).not.toHaveBeenCalled();
    expect(vaultJoinArgs).toHaveLength(0);
    expect(noticeShow).toHaveBeenCalledWith(expect.objectContaining({
      key: "first-sync-vault-name-unverified",
    }));
  });

  it("keeps the normal fresh/join offer when the exact name is free", async () => {
    const { plugin } = makePlugin();
    attachDetection(plugin, ["工作库"]);
    attachNamingController(plugin, "absent", { liveDirectory: false });
    vaultJoinAwaitAction.mockResolvedValue({ action: "dismiss" });

    await expect(callOffer(plugin)).resolves.toBe("abort");

    expect(vaultJoinArgs).toHaveLength(1);
    expect(syncPlanAlertOpen).not.toHaveBeenCalled();
  });

  it("resumes a registered unfinished repository when detection reports none", async () => {
    const { plugin } = makePlugin();
    attachDetection(plugin, []);
    attachNamingController(plugin, "absent", {
      registered: true,
      children: {
        "vault-a": [
          { name: "files", folder: true },
          { name: ".easy-sync", folder: true },
        ],
        "vault-a/files": [{ name: "note.md" }],
      },
    });

    await expect(callOffer(plugin)).resolves.toBe("continue");

    expect(syncPlanAlertOpen).not.toHaveBeenCalled();
    expect(vaultJoinArgs).toHaveLength(0);
    expect(createGateAwaitDecision).not.toHaveBeenCalled();
  });

  it("resumes a registered unfinished repository without the join offer when other repositories exist", async () => {
    const { plugin } = makePlugin();
    attachDetection(plugin, ["工作库"]);
    attachNamingController(plugin, "absent", {
      registered: true,
      children: {
        "vault-a": [
          { name: "files", folder: true },
          { name: ".easy-sync", folder: true },
        ],
        "vault-a/files": [{ name: "note.md" }],
      },
    });

    await expect(callOffer(plugin)).resolves.toBe("continue");

    expect(syncPlanAlertOpen).not.toHaveBeenCalled();
    expect(vaultJoinArgs).toHaveLength(0);
  });

  it("resumes a registered unfinished repository after a detection error", async () => {
    const { plugin } = makePlugin();
    attachDetection(plugin, new Error("listing unavailable"));
    attachNamingController(plugin, "absent", {
      registered: true,
      children: {
        "vault-a": [
          { name: "files", folder: true },
          { name: ".easy-sync", folder: true },
        ],
        "vault-a/files": [{ name: "note.md" }],
      },
    });

    await expect(callOffer(plugin)).resolves.toBe("continue");

    expect(syncPlanAlertOpen).not.toHaveBeenCalled();
    expect(vaultJoinArgs).toHaveLength(0);
  });

  it("continues the plain first sync when detection fails, with a diagnostic note", async () => {
    const { plugin } = makePlugin();
    attachDetection(plugin, new Error("network down"));
    attachNamingController(plugin, "absent", { liveDirectory: false });

    await expect(callOffer(plugin)).resolves.toBe("continue");
    expect(vaultJoinArgs).toHaveLength(0);
    expect((plugin.diag as never as { warn: ReturnType<typeof vi.fn> }).warn)
      .toHaveBeenCalled();
  });

  it("never runs for vaults that already completed a sync", async () => {
    const { plugin } = makePlugin();
    const { detect } = attachDetection(plugin, ["工作库"]);
    plugin.state = {
      lastSyncTime: 1,
      baseSnapshot: [],
      planReviewActive: false,
    } as never;

    await expect(callOffer(plugin)).resolves.toBe("continue");
    expect(detect).not.toHaveBeenCalled();
  });

  it("never runs while a plan review is pending", async () => {
    const { plugin } = makePlugin();
    const { detect } = attachDetection(plugin, ["工作库"]);
    (plugin.state as never as { planReviewActive: boolean }).planReviewActive = true;

    await expect(callOffer(plugin)).resolves.toBe("continue");
    expect(detect).not.toHaveBeenCalled();
  });

  it("never runs while logged out", async () => {
    const { plugin } = makePlugin();
    const { detect } = attachDetection(plugin, ["工作库"]);
    (plugin.auth as never as { authState: { isLoggedIn: boolean } })
      .authState.isLoggedIn = false;

    await expect(callOffer(plugin)).resolves.toBe("continue");
    expect(detect).not.toHaveBeenCalled();
  });
});

describe("offerVaultJoinNoticeAfterFreshLogin", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows the one-shot notice naming only the count", async () => {
    const { plugin, t } = makePlugin();
    attachDetection(plugin, ["工作库"]);
    const show = (plugin.noticeCenter as never as { show: ReturnType<typeof vi.fn> })
      .show;

    await callNotice(plugin);

    expect(t).toHaveBeenCalledWith("vaultJoin.detectNotice", { count: 1 });
    expect(show).toHaveBeenCalledOnce();
    expect(show.mock.calls[0]?.[0]).toMatchObject({
      key: "vault-join-detect",
      priority: NOTICE_PRIORITY.info,
    });
  });

  it("stays silent when a repository already matches this vault's name", async () => {
    const { plugin } = makePlugin();
    attachDetection(plugin, ["奇奇怪怪"]);
    const show = (plugin.noticeCenter as never as { show: ReturnType<typeof vi.fn> })
      .show;

    await callNotice(plugin);

    expect(show).not.toHaveBeenCalled();
  });

  it("stays silent on detection failure", async () => {
    const { plugin } = makePlugin();
    attachDetection(plugin, new Error("network down"));
    const show = (plugin.noticeCenter as never as { show: ReturnType<typeof vi.fn> })
      .show;

    await callNotice(plugin);

    expect(show).not.toHaveBeenCalled();
  });
});

function attachFirstSyncHarness(plugin: EasySyncPlugin) {
  plugin.state = {
    planReviewActive: false,
    hasV2RemoteScopeRecovery: false,
  } as never;
  plugin.syncExecutor = { isRunning: false } as never;
  vi.spyOn(plugin as never, "ensureStateLoaded").mockResolvedValue(undefined);
  vi.spyOn(plugin as never, "dispatchV2StateLoadBlockIfPresent")
    .mockResolvedValue(false);
  vi.spyOn(plugin as never, "checkAccountBindingForSync").mockResolvedValue(true);
  const panel = vi.spyOn(plugin, "activateSyncView").mockResolvedValue(undefined);
  const dispatch = vi.spyOn(plugin as never, "dispatchSyncRun")
    .mockResolvedValue(undefined);
  const migrate = vi.spyOn(plugin.rsMigrationController, "maybeRunOffer");
  const join = vi.spyOn(plugin as never, "maybeOfferExistingVaultJoin");
  return { dispatch, migrate, join, panel };
}

describe("startFirstSync join-offer wiring", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("skips the join offer when the Remotely Save adoption ran this round", async () => {
    const { plugin } = makePlugin();
    const harness = attachFirstSyncHarness(plugin);
    harness.migrate.mockResolvedValue("migrated");
    harness.join.mockResolvedValue("continue");

    await plugin.startFirstSync();

    expect(harness.join).not.toHaveBeenCalled();
    expect(harness.dispatch).toHaveBeenCalledOnce();
  });

  it("runs the join offer when no Remotely Save repository is paired", async () => {
    const { plugin } = makePlugin();
    const harness = attachFirstSyncHarness(plugin);
    harness.migrate.mockResolvedValue("fresh");
    harness.join.mockResolvedValue("continue");

    await plugin.startFirstSync();

    expect(harness.join).toHaveBeenCalledOnce();
    expect(harness.dispatch).toHaveBeenCalledOnce();
  });

  it("stops before dispatch when the join offer aborts the round", async () => {
    const { plugin } = makePlugin();
    const harness = attachFirstSyncHarness(plugin);
    harness.migrate.mockResolvedValue("fresh");
    harness.join.mockResolvedValue("abort");

    await plugin.startFirstSync();

    expect(harness.dispatch).not.toHaveBeenCalled();
  });

  it("joins through the real fallback after detection fails while a live same-name repo is found", async () => {
    const { plugin } = makePlugin();
    plugin.state = {
      planReviewActive: false,
      hasV2RemoteScopeRecovery: false,
      lastSyncTime: 0,
      baseSnapshot: [],
    } as never;
    plugin.syncExecutor = { isRunning: false } as never;
    attachDetection(plugin, new Error("listing unavailable"));
    (plugin.onedrive as never as { setAbortSignal: ReturnType<typeof vi.fn> })
      .setAbortSignal = vi.fn();
    attachNamingController(plugin, "live");
    vi.spyOn(plugin as never, "ensureStateLoaded").mockResolvedValue(undefined);
    vi.spyOn(plugin as never, "dispatchV2StateLoadBlockIfPresent").mockResolvedValue(false);
    vi.spyOn(plugin as never, "checkAccountBindingForSync").mockResolvedValue(true);
    vi.spyOn(plugin, "activateSyncView").mockResolvedValue(undefined);
    vi.spyOn(plugin.rsMigrationController, "maybeRunOffer").mockResolvedValue("fresh");
    const dispatch = vi.spyOn(plugin as never, "dispatchSyncRun").mockResolvedValue(undefined);

    await plugin.startFirstSync();

    expect(dispatch).toHaveBeenCalledOnce();
    expect(syncPlanAlertOpen).not.toHaveBeenCalled();
    expect(vaultJoinArgs).toHaveLength(0);
  });

  it("does not replay entry inquiries when recalculating a pending review", async () => {
    // 2026-12-02 现场：改设置触发的计划重算不应让同一仓库再选一次
    // 「新建/加入」或重放 RS 迁移询问——入口问题在生成这份计划时已经问过。
    const { plugin } = makePlugin();
    const harness = attachFirstSyncHarness(plugin);
    (plugin.state as unknown as {
      clearPlanReview: () => Promise<boolean>;
    }).clearPlanReview = vi.fn().mockResolvedValue(true);

    await plugin.rebuildPlanReview();

    expect(harness.migrate).not.toHaveBeenCalled();
    expect(harness.join).not.toHaveBeenCalled();
    expect(harness.dispatch).toHaveBeenCalledOnce();
  });

  it("does not replay entry inquiries after a first-sync plan was shown", async () => {
    // 本会话已经生成过首同步计划：入口问题已答，后续手动入口不再重问。
    const { plugin } = makePlugin();
    const harness = attachFirstSyncHarness(plugin);
    (plugin.state as unknown as { boundAccountId: string }).boundAccountId =
      "account";
    (plugin as unknown as { firstSyncEntryAnswered: unknown })
      .firstSyncEntryAnswered = {
        vaultName: "奇奇怪怪",
        accountId: "account",
      };

    await plugin.startFirstSync();

    expect(harness.migrate).not.toHaveBeenCalled();
    expect(harness.join).not.toHaveBeenCalled();
    expect(harness.dispatch).toHaveBeenCalledOnce();
  });

  it("does not replay entry inquiries in an automatic first sync after a plan was shown", async () => {
    // 自动轮同样按会话记忆让路：同一份首同步计划已生成过，不再重放询问。
    const { plugin } = makePlugin();
    const harness = attachFirstSyncHarness(plugin);
    plugin.autoSyncPaused = false;
    plugin.activationFirstManualPending = false;
    plugin.syncInterval = 3;
    plugin.auth = { authState: { isLoggedIn: true } } as never;
    (plugin.state as unknown as { boundAccountId: string }).boundAccountId =
      "account";
    (plugin as unknown as { firstSyncEntryAnswered: unknown })
      .firstSyncEntryAnswered = {
        vaultName: "奇奇怪怪",
        accountId: "account",
      };
    vi.spyOn(plugin as never, "checkAccountBinding").mockResolvedValue(true);

    const handled = await (plugin as unknown as {
      runAutomaticSync(trigger: string): Promise<boolean>;
    }).runAutomaticSync("interval");

    expect(handled).toBe(true);
    expect(harness.migrate).not.toHaveBeenCalled();
    expect(harness.join).not.toHaveBeenCalled();
    expect(harness.dispatch).toHaveBeenCalledOnce();
  });

  it("remembers answered entry inquiries for later manual entries", async () => {
    const { plugin } = makePlugin();
    const harness = attachFirstSyncHarness(plugin);
    (plugin.state as unknown as { boundAccountId: string }).boundAccountId =
      "account";
    harness.migrate.mockResolvedValue("fresh");
    harness.join.mockResolvedValue("continue");

    await plugin.startFirstSync();
    await plugin.startFirstSync();

    expect(harness.migrate).toHaveBeenCalledOnce();
    expect(harness.join).toHaveBeenCalledOnce();
    expect(harness.dispatch).toHaveBeenCalledTimes(2);
  });

  it("remembers answered entry inquiries for later automatic entries", async () => {
    const { plugin } = makePlugin();
    const harness = attachFirstSyncHarness(plugin);
    plugin.autoSyncPaused = false;
    plugin.activationFirstManualPending = false;
    plugin.syncInterval = 3;
    plugin.auth = { authState: { isLoggedIn: true } } as never;
    (plugin.state as unknown as { boundAccountId: string }).boundAccountId =
      "account";
    vi.spyOn(plugin as never, "checkAccountBinding").mockResolvedValue(true);
    harness.migrate.mockResolvedValue("fresh");
    harness.join.mockResolvedValue("continue");

    const run = () =>
      (plugin as unknown as {
        runAutomaticSync(trigger: string): Promise<boolean>;
      }).runAutomaticSync("interval");

    await run();
    await run();

    expect(harness.migrate).toHaveBeenCalledOnce();
    expect(harness.join).toHaveBeenCalledOnce();
    expect(harness.dispatch).toHaveBeenCalledTimes(2);
  });

  it("opens the sync panel before the repository detections", async () => {
    // 2026-10-10 拍板：面板先开——用户点完同步马上能在侧栏看到「同步进行中…」，
    // 而不是等云端仓库检测（首同步实测 6.5s+）跑完才把面板弹出来。
    const { plugin } = makePlugin();
    const harness = attachFirstSyncHarness(plugin);
    const order: string[] = [];
    harness.panel.mockImplementation(async () => { order.push("panel"); });
    harness.migrate.mockImplementation(async () => {
      order.push("rs");
      return "fresh";
    });
    harness.join.mockImplementation(async () => {
      order.push("join");
      return "continue";
    });

    await plugin.startFirstSync();

    expect(order).toEqual(["panel", "rs", "join"]);
  });
});

describe("sync entry preparation (2026-10-10: R4 并发预取 / R1 只读准备期可取消)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function attachInquiryDeps(
    plugin: EasySyncPlugin,
  ): { detect: ReturnType<typeof vi.fn>; setAbortSignal: ReturnType<typeof vi.fn> } {
    const detect = vi.fn().mockResolvedValue({ kind: "none" });
    const setAbortSignal = vi.fn();
    plugin.onedrive = {
      detectExistingEasySyncRepositories: detect,
      setAbortSignal,
    } as never;
    plugin.auth = { authState: { isLoggedIn: true } } as never;
    return { detect, setAbortSignal };
  }

  it("prefetches the join detection while the Remotely Save inquiry is still running", async () => {
    // R4：两个只读检测互不依赖，加入检测必须在 RS 询问还没回来时就已经发出。
    const { plugin } = makePlugin();
    const harness = attachFirstSyncHarness(plugin);
    const { detect } = attachInquiryDeps(plugin);
    let releaseRs = (): void => {};
    const rsGate = new Promise<void>((resolve) => {
      releaseRs = resolve;
    });
    harness.migrate.mockImplementation(async () => {
      await rsGate;
      return "fresh";
    });
    harness.join.mockResolvedValue("continue");

    const pending = plugin.startFirstSync();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(harness.migrate).toHaveBeenCalledOnce();
    expect(detect).toHaveBeenCalled(); // RS 尚未返回，加入检测已发出＝并发

    releaseRs();
    await pending;
    expect(harness.dispatch).toHaveBeenCalledOnce();
  });

  it("arms the entry cancel for the read-only wait and clears it after dispatch", async () => {
    // R1：等待段可取消（armed）；结束时必须收回并清空中止信号——否则留下一枚
    // 已中止的信号会让后续所有云端请求立刻失败。
    const { plugin } = makePlugin();
    const harness = attachFirstSyncHarness(plugin);
    const { setAbortSignal } = attachInquiryDeps(plugin);
    let releaseRs = (): void => {};
    const rsGate = new Promise<void>((resolve) => {
      releaseRs = resolve;
    });
    harness.migrate.mockImplementation(async () => {
      await rsGate;
      return "fresh";
    });
    harness.join.mockResolvedValue("continue");

    const pending = plugin.startFirstSync();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(plugin.isSyncEntryCancellable).toBe(true);

    releaseRs();
    await pending;

    expect(plugin.isSyncEntryCancellable).toBe(false);
    expect(setAbortSignal).toHaveBeenCalledTimes(2);
    expect(setAbortSignal.mock.calls[0]?.[0]).toBeInstanceOf(AbortSignal);
    expect(setAbortSignal.mock.calls[1]?.[0]).toBeNull();
  });

  it("ends the round without dispatching when the user cancels the preparation", async () => {
    const { plugin } = makePlugin();
    const harness = attachFirstSyncHarness(plugin);
    attachInquiryDeps(plugin);
    let releaseRs = (): void => {};
    const rsGate = new Promise<void>((resolve) => {
      releaseRs = resolve;
    });
    harness.migrate.mockImplementation(async () => {
      await rsGate;
      return "fresh";
    });
    harness.join.mockResolvedValue("continue");
    const noticeShow = (plugin.noticeCenter as never as {
      show: ReturnType<typeof vi.fn>;
    }).show;

    const pending = plugin.startFirstSync();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(plugin.isSyncEntryCancellable).toBe(true);

    await plugin.cancelSync();
    expect(noticeShow).toHaveBeenCalledWith(
      expect.objectContaining({ key: "sync-entry-cancelled" }),
    );

    releaseRs();
    await pending;

    expect(harness.dispatch).not.toHaveBeenCalled();
    expect(plugin.isSyncEntryCancellable).toBe(false);
  });
});

describe("Remotely Save detection failure visibility (2026-10-10 R2)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function attachRsDeps(
    plugin: EasySyncPlugin,
    failure: Error,
    driveFailure?: Error,
  ): { show: ReturnType<typeof vi.fn> } {
    plugin.onedrive = {
      ensureDriveAvailable: driveFailure
        ? vi.fn().mockRejectedValue(driveFailure)
        : vi.fn().mockResolvedValue(undefined),
      detectRemotelySaveRepository: vi.fn().mockRejectedValue(failure),
      setAbortSignal: vi.fn(),
    } as never;
    plugin.syncExecutor = { isRunning: false } as never;
    plugin.state = {
      lastSyncTime: 0,
      baseSnapshot: [],
      planReviewActive: false,
    } as never;
    plugin.auth = { authState: { isLoggedIn: true } } as never;
    return (plugin.noticeCenter as never as { show: ReturnType<typeof vi.fn> });
  }

  function callRsOffer(plugin: EasySyncPlugin): Promise<string> {
    return plugin.rsMigrationController.maybeRunOffer();
  }

  it("tells the user why nothing happened instead of ending the round silently", async () => {
    const { plugin } = makePlugin();
    const notice = attachRsDeps(plugin, new Error("network down"));

    await expect(callRsOffer(plugin)).resolves.toBe("abort");

    expect(notice.show).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "rs-migration-detect-failed",
        message: "rsMigration.detectFailedNotice",
      }),
    );
  });

  it("names the account-level cause when the drive itself is unavailable", async () => {
    const { plugin } = makePlugin();
    const driveFailure = new OneDriveDriveUnavailableError();
    const notice = attachRsDeps(plugin, driveFailure, driveFailure);
    const detect = (plugin.onedrive as never as {
      detectRemotelySaveRepository: ReturnType<typeof vi.fn>;
    }).detectRemotelySaveRepository;

    await expect(callRsOffer(plugin)).resolves.toBe("abort");

    expect(detect).not.toHaveBeenCalled();
    expect(notice.show).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "rs-migration-no-onedrive",
        message: "rsMigration.noOneDriveNotice",
      }),
    );
  });

  it("keeps a user cancel silent (cancel is not a detection failure)", async () => {
    const { plugin } = makePlugin();
    const notice = attachRsDeps(plugin, new Error("aborted"));
    (plugin as never as { entryCancelController: unknown }).entryCancelController = {
      signal: AbortSignal.abort(),
    };
    const warn = (plugin.diag as never as { warn: ReturnType<typeof vi.fn> }).warn;

    await expect(callRsOffer(plugin)).resolves.toBe("abort");

    expect(notice.show).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("Remotely Save destination pre-check (2026-11-17 P2)", () => {
  afterEach(() => {
    rsOfferAwaitAction.mockReset();
    rsOfferArgs.length = 0;
    rsFailureAwaitAction.mockReset();
    rsFailureArgs.length = 0;
  });

  function attachRsOfferDeps(
    plugin: EasySyncPlugin,
    destination: () => Promise<unknown[]>,
  ): { initVaultScope: ReturnType<typeof vi.fn> } {
    const initVaultScope = vi.fn().mockResolvedValue({
      driveId: "drive-1",
      vaultFolderId: "vault-folder-id",
      filesRootId: "files-root-id",
    });
    plugin.onedrive = {
      ensureDriveAvailable: vi.fn().mockResolvedValue(undefined),
      detectRemotelySaveRepository: vi.fn().mockResolvedValue({
        driveId: "drive-1",
        appsContainerId: "apps-id",
        remotelySaveDirId: "rs-dir-id",
        vaultDirId: "rs-vault-dir-id",
      }),
      initVaultScope,
      listFolderChildrenById: vi.fn(destination),
      setAbortSignal: vi.fn(),
    } as never;
    plugin.syncExecutor = { isRunning: false } as never;
    plugin.state = {
      lastSyncTime: 0,
      baseSnapshot: [],
      planReviewActive: false,
    } as never;
    plugin.auth = { authState: { isLoggedIn: true } } as never;
    return { initVaultScope };
  }

  function callRsOffer(plugin: EasySyncPlugin): Promise<string> {
    return plugin.rsMigrationController.maybeRunOffer();
  }

  it("refuses the migration choice when the destination already has content", async () => {
    const { plugin } = makePlugin();
    const { initVaultScope } = attachRsOfferDeps(
      plugin,
      async () => [{ id: "existing" }],
    );
    rsFailureAwaitAction.mockResolvedValue({ action: "fresh-sync" });

    await expect(callRsOffer(plugin)).resolves.toBe("fresh");

    expect(initVaultScope).toHaveBeenCalledWith("奇奇怪怪", {
      createMissing: false,
    });
    expect(rsOfferArgs).toHaveLength(0);
    expect(rsFailureArgs).toHaveLength(1);
    const views = rsFailureArgs[0][1] as Record<string, unknown>;
    expect(views.title).toBe("rsMigration.unavailableTitle");
    expect(views.body).toBe("rsMigration.failureBodyDestination");
    expect(views.guideBody).toBe("rsMigration.guideBodyDestination");
    expect(views.retryLabel).toBeUndefined();
    expect(views.freshLabel).toBe("rsMigration.failureFreshSync");
  });

  it("keeps the ordinary migration offer when the destination is empty", async () => {
    const { plugin } = makePlugin();
    attachRsOfferDeps(plugin, async () => []);
    rsOfferAwaitAction.mockResolvedValue({ action: "fresh-sync" });

    await expect(callRsOffer(plugin)).resolves.toBe("fresh");

    expect(rsOfferArgs).toHaveLength(1);
    expect(rsFailureArgs).toHaveLength(0);
  });

  it("falls back to the ordinary offer when the pre-check cannot decide", async () => {
    const { plugin } = makePlugin();
    attachRsOfferDeps(plugin, async () => {
      throw new Error("network down");
    });
    rsOfferAwaitAction.mockResolvedValue({ action: "fresh-sync" });

    await expect(callRsOffer(plugin)).resolves.toBe("fresh");

    expect(rsOfferArgs).toHaveLength(1);
    expect(rsFailureArgs).toHaveLength(0);
    const warn = (plugin.diag as never as {
      warn: ReturnType<typeof vi.fn>;
    }).warn;
    expect(warn).toHaveBeenCalledWith(
      "state",
      "EasySync destination pre-check failed; the migration offer keeps its normal shape",
      expect.objectContaining({ reason: "network down", mutations: 0 }),
    );
  });

  it("treats closing the unavailable dialog as an abort", async () => {
    const { plugin } = makePlugin();
    attachRsOfferDeps(plugin, async () => [{ id: "existing" }]);
    rsFailureAwaitAction.mockResolvedValue({ action: "dismiss" });

    await expect(callRsOffer(plugin)).resolves.toBe("abort");

    expect(rsOfferArgs).toHaveLength(0);
    expect(rsFailureArgs).toHaveLength(1);
  });
});

describe("resolveVaultNameExternalChoice", () => {
  function callExternal(
    plugin: EasySyncPlugin,
    choice: "restore" | "adopt",
  ): Promise<void> {
    return (plugin as never as {
      resolveVaultNameExternalChoice(choice: "restore" | "adopt"): Promise<void>;
    }).resolveVaultNameExternalChoice(choice);
  }

  function setup(plugin: EasySyncPlugin, outcome: unknown) {
    const reconcilePendingIssues = vi.fn().mockResolvedValue(undefined);
    plugin.state = {
      remoteScope: {
        accountId: "account",
        driveId: "drive",
        vaultFolderId: "vault",
        filesRootId: "files",
      },
      pendingIssues: [{
        path: VAULT_NAME_PENDING_ISSUE_PATH,
        actionType: "retryLater",
        issueCode: "vault-name-external",
        reason: "external",
        updatedAt: 1,
        vaultRename: { targetName: "taken", originalName: "recorded" },
      }],
      reconcilePendingIssues,
    } as never;
    const resolveExternalCloudRename = outcome instanceof Error
      ? vi.fn().mockRejectedValue(outcome)
      : vi.fn().mockResolvedValue(outcome);
    (plugin as never as { vaultNameFollowing: unknown }).vaultNameFollowing = {
      resolveExternalCloudRename,
    };
    vi.spyOn(plugin as never as Record<string, never>, "ensureStateLoaded")
      .mockResolvedValue(undefined);
    vi.spyOn(plugin as never as Record<string, never>, "acquireOpLock")
      .mockReturnValue(null);
    const release = vi.spyOn(plugin as never as Record<string, never>, "releaseOpLock")
      .mockImplementation(() => undefined);
    const startManualSync = vi.spyOn(
      plugin as never as Record<string, never>,
      "startManualSync",
    ).mockResolvedValue(undefined);
    return {
      reconcilePendingIssues,
      resolveExternalCloudRename,
      startManualSync,
      release,
    };
  }

  it("re-syncs after a successful restore or adopt and leaves row cleanup to the gate", async () => {
    const { plugin } = makePlugin();
    const setupResult = setup(plugin, "resolved");

    await callExternal(plugin, "restore");

    expect(setupResult.resolveExternalCloudRename)
      .toHaveBeenCalledWith(expect.objectContaining({ vaultFolderId: "vault" }), "restore");
    expect(setupResult.reconcilePendingIssues).not.toHaveBeenCalled();
    expect(setupResult.startManualSync).toHaveBeenCalledOnce();
    expect(setupResult.release).toHaveBeenCalledOnce();
  });

  it("keeps the row and reports the specific occupied failure for adopt and restore", async () => {
    const { plugin, t } = makePlugin();
    const adopt = setup(plugin, "adopt-occupied");

    await callExternal(plugin, "adopt");
    expect(t).toHaveBeenCalledWith(
      "notice.vaultRename.adoptOccupied",
      { name: "taken" },
    );
    expect((plugin.noticeCenter as never as { show: ReturnType<typeof vi.fn> }).show)
      .toHaveBeenCalledWith(expect.objectContaining({
        message: "notice.vaultRename.adoptOccupied",
        priority: NOTICE_PRIORITY.failure,
      }));
    expect(adopt.reconcilePendingIssues).not.toHaveBeenCalled();
    expect(adopt.startManualSync).not.toHaveBeenCalled();

    const restore = setup(plugin, "restore-occupied");
    await callExternal(plugin, "restore");
    expect(t).toHaveBeenCalledWith(
      "notice.vaultRename.restoreOccupied",
      { name: "recorded" },
    );
    expect(restore.reconcilePendingIssues).not.toHaveBeenCalled();
    expect(restore.startManualSync).not.toHaveBeenCalled();
  });

  it("reports a generic failure and keeps the row for unexpected errors", async () => {
    const { plugin } = makePlugin();
    const failed = setup(plugin, new Error("network"));

    await callExternal(plugin, "adopt");

    expect((plugin.noticeCenter as never as { show: ReturnType<typeof vi.fn> }).show)
      .toHaveBeenCalledWith(expect.objectContaining({
        message: "notice.vaultRename.actionFailed",
        priority: NOTICE_PRIORITY.failure,
      }));
    expect(failed.reconcilePendingIssues).not.toHaveBeenCalled();
    expect(failed.startManualSync).not.toHaveBeenCalled();
    expect(failed.release).toHaveBeenCalledOnce();
  });

  it("does not touch the cloud while a sync already owns the lock", async () => {
    const { plugin } = makePlugin();
    const setupResult = setup(plugin, "resolved");
    vi.spyOn(plugin as never as Record<string, never>, "acquireOpLock")
      .mockReturnValue("sync");
    const busy = vi.spyOn(plugin as never as Record<string, never>, "showSyncBusyHint")
      .mockImplementation(() => undefined);

    await callExternal(plugin, "adopt");

    expect(busy).toHaveBeenCalledOnce();
    expect(setupResult.resolveExternalCloudRename).not.toHaveBeenCalled();
    expect(setupResult.startManualSync).not.toHaveBeenCalled();
  });
});

describe("vault-name deregistration hooks", () => {
  it("unregisters this device on logout and when switching away to WebDAV", async () => {
    const { plugin } = makePlugin();
    const unregisterCurrentDevice = vi.fn().mockResolvedValue(undefined);
    (plugin as never as { vaultNameFollowing: unknown }).vaultNameFollowing = {
      unregisterCurrentDevice,
    };
    plugin.auth = {
      logout: vi.fn().mockResolvedValue(undefined),
    } as never;
    vi.spyOn(plugin as never as Record<string, never>, "invalidateAndDrainSyncActivity")
      .mockResolvedValue(true);
    vi.spyOn(plugin as never as Record<string, never>, "acquireOpLock")
      .mockReturnValue(null);
    vi.spyOn(plugin as never as Record<string, never>, "releaseOpLock")
      .mockImplementation(() => undefined);

    await plugin.logoutUser();
    expect(unregisterCurrentDevice).toHaveBeenCalledTimes(1);

    const switchSpy = vi.spyOn(
      plugin.cloudActivationController,
      "switchActiveCloud",
    ).mockResolvedValue(true);
    await (plugin as never as {
      switchActiveCloud(provider: "onedrive" | "webdav"): Promise<boolean>;
    }).switchActiveCloud("webdav");
    expect(unregisterCurrentDevice).toHaveBeenCalledTimes(2);
    expect(switchSpy).toHaveBeenCalledWith("webdav");

    await (plugin as never as {
      switchActiveCloud(provider: "onedrive" | "webdav"): Promise<boolean>;
    }).switchActiveCloud("onedrive");
    expect(unregisterCurrentDevice).toHaveBeenCalledTimes(2);
  });

  it("keeps the device registered when switching away to WebDAV is refused", async () => {
    const { plugin } = makePlugin();
    const unregisterCurrentDevice = vi.fn().mockResolvedValue(undefined);
    (plugin as never as { vaultNameFollowing: unknown }).vaultNameFollowing = {
      unregisterCurrentDevice,
    };
    vi.spyOn(plugin.cloudActivationController, "switchActiveCloud")
      .mockResolvedValue(false);

    await expect((plugin as never as {
      switchActiveCloud(provider: "onedrive" | "webdav"): Promise<boolean>;
    }).switchActiveCloud("webdav")).resolves.toBe(false);

    expect(unregisterCurrentDevice).not.toHaveBeenCalled();
  });
});

describe("vault-name pending guard for side actions", () => {
  it("blocks a conflict side action before touching the provider while a vault-name row is pending", async () => {
    const { plugin } = makePlugin();
    const resolveConflictKeepLocal = vi.fn().mockResolvedValue(undefined);
    plugin.syncExecutor = {
      isRunning: false,
      hasSideActionsInFlight: false,
      resolveConflictKeepLocal,
    } as never;
    plugin.state = {
      isV2StateActive: true,
      hasV2StateLoadRecoveryBlock: false,
      hasV2RemoteScopeRecovery: false,
      pendingIssues: [{
        path: VAULT_NAME_PENDING_ISSUE_PATH,
        issueCode: "vault-name-following",
        actionType: "retryLater",
        updatedAt: 1,
      }],
      pendingConflicts: [{ path: "note.md" }],
      pendingRemoteDeletes: [],
    } as never;
    vi.spyOn(plugin as never as Record<string, never>, "ensureStateLoaded")
      .mockResolvedValue(undefined);

    await expect(plugin.resolveConflictKeepLocal("note.md")).resolves.toBe(false);

    expect(resolveConflictKeepLocal).not.toHaveBeenCalled();
    expect((plugin.noticeCenter as never as { show: ReturnType<typeof vi.fn> }).show)
      .toHaveBeenCalledWith(expect.objectContaining({
        message: "result.vaultRenamePending",
        category: "safety",
      }));
  });
});
