import { afterEach, describe, expect, it, vi } from "vitest";
import { I18n } from "../src/i18n";
import { SyncActionType } from "../src/sync/types";
import {
  copyVaultRenameName,
  isVaultRenameIssueCode,
  openHostVaultManager,
  renderVaultRenamePendingIssue,
  resolveFirstSyncVaultNameForEntry,
} from "../src/ui/vault-rename-row";

interface FakeElement {
  tag: string;
  className: string;
  text: string;
  children: FakeElement[];
  listeners: Record<string, Array<() => void>>;
  createDiv(cls?: string): FakeElement;
  createSpan(cls?: string): FakeElement;
  createEl(tag: string, options?: Record<string, unknown>): FakeElement;
  setText(text: string): FakeElement;
  addEventListener(type: string, handler: () => void): void;
}

function element(tag = "div", className = ""): FakeElement {
  const node: FakeElement = {
    tag,
    className,
    text: "",
    children: [],
    listeners: {},
    createDiv(cls = "") { return this.createEl("div", { cls }); },
    createSpan(cls = "") { return this.createEl("span", { cls }); },
    createEl(childTag, options = {}) {
      const child = element(childTag, String(options.cls ?? ""));
      if (typeof options.text === "string") child.text = options.text;
      this.children.push(child);
      return child;
    },
    setText(text) { this.text = text; return this; },
    addEventListener(type, handler) {
      (this.listeners[type] ??= []).push(handler);
    },
  };
  return node;
}

function findByClass(root: FakeElement, className: string): FakeElement[] {
  const found: FakeElement[] = [];
  const walk = (node: FakeElement) => {
    if (node.className.split(/\s+/).includes(className)) found.push(node);
    for (const child of node.children) walk(child);
  };
  walk(root);
  return found;
}

function textOf(node: FakeElement): string {
  return node.text || node.children.map(textOf).join("\n");
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("vault rename pending row", () => {
  it("renders the waiting copy, desktop-only hint, and both actions in order", async () => {
    const details = element("details", "easy-sync-tree-item");
    const summary = element("summary", "easy-sync-tree-row");
    const t = new I18n("zh-cn").t.bind(new I18n("zh-cn"));
    const onOpen = vi.fn();
    const onCopy = vi.fn(async () => undefined);

    renderVaultRenamePendingIssue({
      details: details as unknown as HTMLElement,
      summary: summary as unknown as HTMLElement,
      issue: {
        path: "__vault__",
        actionType: SyncActionType.RetryLater,
        issueCode: "vault-name-following",
        reason: "",
        updatedAt: 1,
        vaultRename: { targetName: "yuobsidian" },
      },
      t,
      isMobile: false,
      onOpenVaultManager: onOpen,
      onCopyName: onCopy,
    });

    const labels = findByClass(summary, "easy-sync-tree-label");
    expect(labels.map((node) => node.text)).toEqual(["仓库需要改名"]);
    expect(findByClass(summary, "easy-sync-tree-chip")[0]?.text).toBe("名称不同");
    expect(findByClass(details, "easy-sync-item-reason").map(textOf)).toEqual([
      "仓库已在其他设备改名为“yuobsidian”。",
      "请把本机的仓库也改成这个名字，再重新打开。",
      "若提示仓库正在打开，先关闭当前仓库窗口再试。",
    ]);
    const buttons = details.children
      .flatMap((child) => child.children)
      .find((child) => child.className === "easy-sync-item-actions")?.children ?? [];
    expect(buttons.map((button) => button.text)).toEqual(["前往更名", "复制新名称"]);
    expect(buttons[0]?.className).toContain("is-accent");
    expect(buttons[1]?.className).not.toContain("is-accent");
    buttons[0]?.listeners.click?.[0]?.();
    expect(onOpen).toHaveBeenCalledTimes(1);
    await buttons[1]?.listeners.click?.[0]?.();
    expect(onCopy).toHaveBeenCalledWith("yuobsidian");
  });

  it("renders the occupied row with one action and the original name", () => {
    const details = element("details");
    const summary = element("summary");
    const t = new I18n("zh-cn").t.bind(new I18n("zh-cn"));
    renderVaultRenamePendingIssue({
      details: details as unknown as HTMLElement,
      summary: summary as unknown as HTMLElement,
      issue: {
        path: "__vault__",
        actionType: SyncActionType.RetryLater,
        issueCode: "vault-name-occupied",
        reason: "",
        updatedAt: 1,
        vaultRename: { targetName: "taken", originalName: "old" },
      },
      t,
      isMobile: true,
      onOpenVaultManager: vi.fn(),
      onCopyName: vi.fn(async () => undefined),
    });

    expect(findByClass(summary, "easy-sync-tree-chip")[0]?.text).toBe("名称被占用");
    expect(findByClass(details, "easy-sync-item-reason").map(textOf)).toEqual([
      "“taken”已被云端另一个仓库使用，所以云端仓库名没有改。",
      "请为本机仓库换一个名字，或改回“old”后重新打开。",
    ]);
    const actions = details.children
      .flatMap((child) => child.children)
      .find((child) => child.className === "easy-sync-item-actions");
    expect(actions?.children.map((button) => button.text)).toEqual(["前往更名"]);
  });

  it("omits the desktop-only hint on mobile", () => {
    const details = element("details");
    const summary = element("summary");
    const t = new I18n("zh-cn").t.bind(new I18n("zh-cn"));
    renderVaultRenamePendingIssue({
      details: details as unknown as HTMLElement,
      summary: summary as unknown as HTMLElement,
      issue: {
        path: "__vault__",
        actionType: SyncActionType.RetryLater,
        issueCode: "vault-name-following",
        reason: "",
        updatedAt: 1,
        vaultRename: { targetName: "new" },
      },
      t,
      isMobile: true,
      onOpenVaultManager: vi.fn(),
      onCopyName: vi.fn(async () => undefined),
    });
    expect(findByClass(details, "easy-sync-item-reason")).toHaveLength(2);
    expect(textOf(details)).not.toContain("先关闭当前仓库窗口");
  });

  it("renders the external cloud rename row with two resolution actions", () => {
    const details = element("details");
    const summary = element("summary");
    const t = new I18n("zh-cn").t.bind(new I18n("zh-cn"));
    const resolve = vi.fn();
    renderVaultRenamePendingIssue({
      details: details as unknown as HTMLElement,
      summary: summary as unknown as HTMLElement,
      issue: {
        path: "__vault__",
        actionType: SyncActionType.RetryLater,
        issueCode: "vault-name-external",
        reason: "",
        updatedAt: 1,
        vaultRename: { targetName: "manual", originalName: "recorded" },
      },
      t,
      isMobile: false,
      onOpenVaultManager: vi.fn(),
      onCopyName: vi.fn(async () => undefined),
      onResolveExternal: (_actions, choice) => resolve(choice),
    });

    expect(findByClass(summary, "easy-sync-tree-label")[0]?.text).toBe("云端仓库名被改了");
    expect(findByClass(summary, "easy-sync-tree-chip")[0]?.text).toBe("名称不同");
    expect(findByClass(details, "easy-sync-item-reason").map(textOf)).toEqual([
      "云端仓库目录现在叫“manual”，与之前确认的名称“recorded”不一致。",
      "请选择恢复原名，或采用新名称。",
    ]);
    const buttons = findByClass(details, "easy-sync-action-chip");
    expect(buttons.map((button) => button.text)).toEqual(["恢复原名", "采用新名"]);
    expect(buttons.every((button) => button.className.includes("is-accent"))).toBe(true);
    buttons[0]?.listeners.click?.[0]?.();
    buttons[1]?.listeners.click?.[0]?.();
    expect(resolve.mock.calls).toEqual([["restore"], ["adopt"]]);
  });

  it("opens the host vault manager command and preserves copy feedback wording", async () => {
    expect(isVaultRenameIssueCode("vault-name-following")).toBe(true);
    expect(isVaultRenameIssueCode("vault-name-occupied")).toBe(true);
    expect(isVaultRenameIssueCode("vault-name-external")).toBe(true);
    expect(isVaultRenameIssueCode("target-occupied")).toBe(false);
    const executeCommandById = vi.fn();
    openHostVaultManager({ commands: { executeCommandById } });
    expect(executeCommandById).toHaveBeenCalledWith("app:open-vault");

    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const shown: Array<Record<string, unknown>> = [];
    const noticeCenter = { show: (request: Record<string, unknown>) => { shown.push(request); return true; } };
    const t = new I18n("zh-cn").t.bind(new I18n("zh-cn"));
    await copyVaultRenameName("new-name", noticeCenter, t);
    expect(writeText).toHaveBeenCalledWith("new-name");
    expect(shown[0]).toMatchObject({ message: "已复制仓库名称" });

    writeText.mockRejectedValueOnce(new Error("denied"));
    await copyVaultRenameName("new-name", noticeCenter, t);
    expect(shown[1]).toMatchObject({ message: "无法复制，请手动记录名称。" });
  });
});

describe("resolveFirstSyncVaultNameForEntry", () => {
  function entryDeps(overrides: Partial<Parameters<typeof resolveFirstSyncVaultNameForEntry>[0]> = {}) {
    const noticeShow = vi.fn();
    const warn = vi.fn();
    const t = vi.fn((key: string) => key);
    return {
      noticeShow,
      warn,
      deps: {
        controller: {
          inspectFirstSyncVaultName: vi.fn().mockResolvedValue({ kind: "create-fresh" }),
        } as never,
        app: {} as never,
        name: "奇奇怪怪",
        t: t as never,
        noticeCenter: { show: noticeShow } as never,
        diag: { warn },
        ...overrides,
      },
    };
  }

  it("returns unverified with the generic notice when classification rejects", async () => {
    const { deps, noticeShow, warn } = entryDeps();
    (deps.controller as unknown as {
      inspectFirstSyncVaultName: ReturnType<typeof vi.fn>;
    }).inspectFirstSyncVaultName.mockRejectedValue(new Error("registry unreadable"));

    await expect(resolveFirstSyncVaultNameForEntry(deps)).resolves.toMatchObject({ kind: "unverified" });
    expect(warn).toHaveBeenCalledWith(
      "state",
      "EasySync repository name could not be verified; first sync deferred",
      expect.anything(),
    );
    expect(noticeShow).toHaveBeenCalledWith(expect.objectContaining({
      key: "first-sync-vault-name-unverified",
      message: "notice.vaultRename.actionFailed",
    }));
  });

  it("returns unverified without classifying when the entry is already cancelled", async () => {
    const { deps, noticeShow, warn } = entryDeps({ isCancelled: () => true });

    await expect(resolveFirstSyncVaultNameForEntry(deps)).resolves.toMatchObject({ kind: "unverified" });
    expect((deps.controller as unknown as {
      inspectFirstSyncVaultName: ReturnType<typeof vi.fn>;
    }).inspectFirstSyncVaultName).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(noticeShow).not.toHaveBeenCalled();
  });

  it("returns resume-incomplete without an occupied-name dialog or notice", async () => {
    const { deps, noticeShow, warn } = entryDeps();
    (deps.controller as unknown as {
      inspectFirstSyncVaultName: ReturnType<typeof vi.fn>;
    }).inspectFirstSyncVaultName.mockResolvedValue({ kind: "resume-incomplete" });

    await expect(resolveFirstSyncVaultNameForEntry(deps)).resolves.toMatchObject({ kind: "resume-incomplete" });
    expect(warn).not.toHaveBeenCalled();
    expect(noticeShow).not.toHaveBeenCalled();
  });

  it("returns unverified without notice when the entry is cancelled during classification", async () => {
    let cancelled = false;
    const { deps, noticeShow, warn } = entryDeps({ isCancelled: () => cancelled });
    (deps.controller as unknown as {
      inspectFirstSyncVaultName: ReturnType<typeof vi.fn>;
    }).inspectFirstSyncVaultName.mockImplementation(async () => {
      cancelled = true;
      return { kind: "unavailable" };
    });

    await expect(resolveFirstSyncVaultNameForEntry(deps)).resolves.toMatchObject({ kind: "unverified" });
    expect(warn).not.toHaveBeenCalled();
    expect(noticeShow).not.toHaveBeenCalled();
  });
});
