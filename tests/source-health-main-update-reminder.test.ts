import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App, PluginManifest } from "obsidian";
import {
  UpdateReminderController,
  type UpdateReminderControllerPorts,
} from "../src/ui/update-reminder-controller";

const manifest: PluginManifest = {
  id: "easy-sync",
  name: "EasySync",
  author: "test",
  version: "1.0.0",
  minAppVersion: "1.0.0",
  description: "test",
  dir: ".obsidian/plugins/easy-sync",
};

function makeController(overrides: {
  unloaded?: boolean;
  storageState?: Record<string, string>;
  onRender?: () => void;
  onRefreshNotes?: (latest: string) => void;
  onRefreshSettings?: () => void;
} = {}) {
  const storageState = overrides.storageState ?? {};
  const app = {
    vault: {
      configDir: ".obsidian",
      adapter: {
        read: vi.fn(async () => JSON.stringify({ name: "EasySync", version: "1.0.0" })),
      },
    },
    loadLocalStorage: (key: string) => storageState[key] ?? null,
    saveLocalStorage: (key: string, value: string) => {
      storageState[key] = value;
    },
  } as unknown as App;
  const log = vi.fn();
  const render = vi.fn(overrides.onRender ?? (() => undefined));
  const refreshUpdateNotes = vi.fn(overrides.onRefreshNotes ?? (() => undefined));
  const refreshSyncState = vi.fn(overrides.onRefreshSettings ?? (() => undefined));
  const diag = { log };
  let unloaded = overrides.unloaded === true;
  const ports: UpdateReminderControllerPorts = {
    getApp: () => app,
    getManifest: () => manifest,
    getDiag: () => diag,
    getSyncView: () => ({ render, refreshUpdateNotes }),
    getSettingsTab: () => ({ refreshSyncState }),
    getSyncExecutor: () => null,
    isSyncEntryInProgress: () => false,
    isUnloaded: () => unloaded,
  };
  const controller = new UpdateReminderController(ports);
  return {
    controller,
    storageState,
    log,
    render,
    refreshUpdateNotes,
    refreshSyncState,
    setUnloaded: (value: boolean) => {
      unloaded = value;
    },
  };
}

describe("UpdateReminderController: direct module behavior", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  beforeEach(() => {
    const win = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    };
    (globalThis as { window?: unknown }).window = win;
  });

  afterEach(() => {
    vi.useRealTimers();
    (globalThis as { window?: unknown }).window = originalWindow;
  });

  it("loads device-scoped update bookkeeping and derives the prompt row", () => {
    const storage = {
      "easy-sync-update-last-check-at": "1000",
      "easy-sync-update-last-known-latest": "2.0.0",
    };
    const { controller } = makeController({ storageState: storage });
    controller.loadPersistedUpdateState({});
    expect(controller.getUpdatePromptState()).toEqual({
      latest: "2.0.0",
      current: "1.0.0",
    });
  });

  it("snoozes through the persisted device storage and hides the row", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T00:00:00Z"));
    const storage = {
      "easy-sync-update-last-check-at": String(Date.now()),
      "easy-sync-update-last-known-latest": "2.0.0",
    };
    const { controller, storageState } = makeController({ storageState: storage });
    controller.loadPersistedUpdateState({});
    expect(controller.getUpdatePromptState()).not.toBeNull();
    controller.snoozeUpdateReminder("snooze");
    expect(controller.getUpdatePromptState()).toBeNull();
    const saved = JSON.parse(storageState["easy-sync-update-reminder-snooze"]);
    expect(saved).toMatchObject({ version: "2.0.0" });
    expect(typeof saved.until).toBe("number");
  });

  it("disposes the armed 24h check timer and never re-arms after unload", async () => {
    vi.useFakeTimers();
    const storage = {
      "easy-sync-update-last-check-at": String(Date.now()),
      "easy-sync-update-last-known-latest": "1.0.0",
    };
    const { controller, setUnloaded } = makeController({ storageState: storage });
    controller.loadPersistedUpdateState({});
    controller.runUpdateCheckFlow();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.updateCheckTimerHandle).not.toBeNull();
    setUnloaded(true);
    controller.dispose();
    expect(controller.updateCheckTimerHandle).toBeNull();
    controller.runUpdateCheckFlow();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.updateCheckTimerHandle).toBeNull();
  });
});
