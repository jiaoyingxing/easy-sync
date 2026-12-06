import { describe, expect, it, vi } from "vitest";
import {
  StatusRibbonController,
  type StatusRibbonControllerPorts,
} from "../src/ui/status-ribbon-controller";

function fakeElement() {
  const element = {
    classes: new Set<string>(),
    attrs: {} as Record<string, string>,
    children: [] as Array<ReturnType<typeof fakeElement>>,
    dataset: {} as Record<string, string>,
    emptyCalls: 0,
    empty() {
      this.emptyCalls++;
      this.children = [];
    },
    addClass(...names: string[]) {
      for (const name of names) this.classes.add(name);
    },
    removeClass(...names: string[]) {
      for (const name of names) this.classes.delete(name);
    },
    setAttr(name: string, value: string) {
      this.attrs[name] = value;
    },
    createDiv() {
      const child = fakeElement();
      this.children.push(child);
      return child;
    },
  };
  return element;
}

function makeController(overrides: Partial<StatusRibbonControllerPorts> = {}) {
  const ports: StatusRibbonControllerPorts = {
    getStatusBarEl: () => null,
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
    getI18n: () => ({ t: ((key: string) => key) as never, language: "en" }),
    getSyncExecutor: () => null,
    getAuth: () => null,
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
    getMutationRecoveryDisplayState: () => null,
    ...overrides,
  };
  return new StatusRibbonController(ports);
}

describe("StatusRibbonController", () => {
  it("paints ready/attention/no-group status bars and dedupes the same tuple", () => {
    const controller = makeController();
    const ready = fakeElement();
    controller.renderStatusBarItem(
      ready as unknown as HTMLElement,
      "cloud",
      "ready",
      "已就绪",
    );
    expect(ready.classes.has("is-ready")).toBe(true);
    expect(ready.attrs["aria-label"]).toBe("已就绪");
    expect(ready.children[0].children).toHaveLength(1);

    controller.renderStatusBarItem(
      ready as unknown as HTMLElement,
      "cloud",
      "ready",
      "已就绪",
    );
    expect(ready.emptyCalls).toBe(1);

    const attention = fakeElement();
    controller.renderStatusBarItem(
      attention as unknown as HTMLElement,
      "cloud-alert",
      "attention",
      "需处理",
    );
    expect(attention.classes.has("is-attention")).toBe(true);
    expect(attention.classes.has("is-ready")).toBe(false);

    const neutral = fakeElement();
    controller.renderStatusBarItem(
      neutral as unknown as HTMLElement,
      "cloud",
      null,
      "连接中",
    );
    expect([...neutral.classes].some((name) => name.startsWith("is-"))).toBe(false);
  });

  it("shows a success ribbon and clears it after the 5s window", async () => {
    vi.useFakeTimers();
    try {
      const controller = makeController();
      const ribbon = fakeElement();
      controller.attachRibbon(ribbon as unknown as HTMLElement);

      controller.showRibbonSuccess();
      expect(controller.getRibbonStatus()).toBe("success");

      await vi.advanceTimersByTimeAsync(5_000);
      expect(controller.getRibbonStatus()).toBe("ready");
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a pending status-bar frame on lifecycle cleanup", async () => {
    const controller = makeController();
    const paint = vi
      .spyOn(controller, "doUpdateStatusBar")
      .mockImplementation(() => undefined);

    controller.updateStatusBar();
    controller.cancelPendingStatusFrame();
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(paint).not.toHaveBeenCalled();
  });
});
