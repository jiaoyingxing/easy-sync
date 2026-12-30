import { beforeEach, describe, expect, it } from "vitest";
import { FileSystemAdapter, Platform, type Vault } from "obsidian";
import {
  detectEnabledVaultSyncPlugins,
  detectVaultCloudClientEnvironment,
  detectVaultSyncConflictSources,
} from "../src/sync/cloud-client-environment";

function vaultAtBasePath(basePath: string): Vault {
  return {
    adapter: new FileSystemAdapter(basePath),
  } as unknown as Vault;
}

function mobileVault(): Vault {
  return { adapter: {} } as unknown as Vault;
}

describe("detectVaultCloudClientEnvironment", () => {
  beforeEach(() => {
    Object.assign(Platform, { isDesktopApp: true, isMobileApp: false });
  });

  it.each([
    [
      "onedrive",
      // The field case that produced the 2026-09-11 deadlock report:
      // Documents redirected into a custom OneDrive root on Windows.
      "D:\\折纸大师\\OneDrive\\文档\\收藏",
    ],
    ["onedrive", "C:\\Users\\User\\OneDrive\\Vault"],
    ["onedrive", "C:\\Users\\User\\OneDrive - Contoso\\Vault"],
    ["onedrive", "F:\\OneDrive\\Obsidian\\笔记库"],
    ["onedrive", "/Users/user/Library/CloudStorage/OneDrive-Personal/Vault"],
    [
      "onedrive",
      "/Users/user/Library/CloudStorage/OneDrive-共享的库-Onedrive/Vault",
    ],
    [
      "icloud",
      "/Users/user/Library/Mobile Documents/com~apple~CloudDocs/Obsidian/Vault",
    ],
    [
      "icloud",
      "/Users/user/Library/Mobile Documents/iCloud~md~obsidian/Documents/Vault",
    ],
    ["icloud", "/Users/user/Library/CloudStorage/iCloud Drive/Vault"],
    ["icloud", "C:\\Users\\User\\iCloudDrive\\Vault"],
  ])("detects a %s sync folder for %s", (service, basePath) => {
    const detection = detectVaultCloudClientEnvironment(vaultAtBasePath(basePath));
    expect(detection.assessable).toBe(true);
    expect(detection.detected).toBe(true);
    expect(detection.service).toBe(service);
    expect(detection.signature).toBeTruthy();
  });

  it.each([
    "D:\\jiaor\\Documents\\焦应行的笔记本",
    "E:\\Studio",
    "C:\\Vaults\\Notes",
    "/Users/user/Documents/Obsidian/Vault",
    "/Users/user/Code/my-vault",
  ])("stays silent for a plain local vault at %s", (basePath) => {
    const detection = detectVaultCloudClientEnvironment(vaultAtBasePath(basePath));
    expect(detection).toEqual({
      assessable: true,
      detected: false,
      service: null,
      signature: null,
    });
  });

  it("does not mistake lookalike folder names for the client sync root", () => {
    const detection = detectVaultCloudClientEnvironment(
      vaultAtBasePath("D:\\Archives\\OneDriveBackups\\Vault"),
    );
    expect(detection.detected).toBe(false);
  });

  it("is undecidable on mobile", () => {
    Object.assign(Platform, { isDesktopApp: false, isMobileApp: true });
    const detection = detectVaultCloudClientEnvironment(mobileVault());
    expect(detection).toEqual({
      assessable: false,
      detected: false,
      service: null,
      signature: null,
    });
  });

  it("is undecidable when the adapter exposes no base path", () => {
    const detection = detectVaultCloudClientEnvironment(
      vaultAtBasePath(undefined as unknown as string),
    );
    expect(detection).toEqual({
      assessable: false,
      detected: false,
      service: null,
      signature: null,
    });
  });
});

describe("detectEnabledVaultSyncPlugins", () => {
  it("reports only enabled allowlisted sync plugins and the built-in Sync state", () => {
    const app = {
      plugins: {
        enabledPlugins: new Set([
          "nutstore-sync",
          "remotely-save",
          "fast-note-sync",
          "sync-engine",
          "obsidian-livesync",
          "obsidian-git",
          "some-other-sync",
          "easy-sync",
        ]),
        manifests: {
          "nutstore-sync": { name: "Nutstore Sync" },
          "remotely-save": { name: "Remotely Save Localized" },
          "fast-note-sync": { name: "Fast Note Sync" },
          "sync-engine": { name: "Sync Engine" },
          "obsidian-livesync": { name: "Self-hosted LiveSync" },
          "obsidian-git": { name: "Git" },
          "some-other-sync": { name: "Sync Everything" },
        },
      },
      internalPlugins: {
        plugins: { sync: { enabled: true } },
      },
    };

    expect(detectEnabledVaultSyncPlugins(app, "easy-sync")).toEqual({
      communityAssessable: true,
      builtInSyncAssessable: true,
      plugins: [
        { id: "sync", name: "Obsidian Sync" },
        { id: "nutstore-sync", name: "Nutstore Sync" },
        { id: "remotely-save", name: "Remotely Save Localized" },
        { id: "fast-note-sync", name: "Fast Note Sync" },
        { id: "sync-engine", name: "Sync Engine" },
        { id: "obsidian-livesync", name: "Self-hosted LiveSync" },
        { id: "obsidian-git", name: "Git" },
      ],
    });
  });

  it("keeps installed-but-disabled plugins and EasySync itself out of the result", () => {
    const app = {
      plugins: {
        enabledPlugins: new Set(["easy-sync", "easy-sync-preview"]),
        manifests: {
          "nutstore-sync": { name: "Nutstore Sync" },
          "remotely-save": { name: "Remotely Save" },
        },
      },
      internalPlugins: {
        plugins: { sync: { enabled: false } },
      },
    };

    expect(detectEnabledVaultSyncPlugins(app, "easy-sync")).toEqual({
      communityAssessable: true,
      builtInSyncAssessable: true,
      plugins: [],
    });
  });

  it("falls back to the stable display name when the manifest name is missing", () => {
    const app = {
      plugins: {
        enabledPlugins: new Set(["nutstore-sync"]),
        manifests: { "nutstore-sync": { name: " " } },
      },
      internalPlugins: { plugins: { sync: { enabled: false } } },
    };

    expect(detectEnabledVaultSyncPlugins(app).plugins).toEqual([
      { id: "nutstore-sync", name: "Nutstore Sync" },
    ]);
  });

  it("ignores a stale enabled record once the plugin has no installed manifest", () => {
    const app = {
      plugins: {
        enabledPlugins: new Set(["nutstore-sync"]),
        // Obsidian's plugin list is built from manifests; an uninstalled
        // plugin can leave its id behind in community-plugins.json.
        manifests: {},
      },
      internalPlugins: { plugins: { sync: { enabled: false } } },
    };

    expect(detectEnabledVaultSyncPlugins(app, "easy-sync")).toEqual({
      communityAssessable: true,
      builtInSyncAssessable: true,
      plugins: [],
    });
  });

  it("reports unreadable community state when manifests cannot be read", () => {
    const app = {
      plugins: {
        enabledPlugins: new Set(["nutstore-sync"]),
      },
      internalPlugins: { plugins: { sync: { enabled: false } } },
    };

    expect(detectEnabledVaultSyncPlugins(app, "easy-sync")).toEqual({
      communityAssessable: false,
      builtInSyncAssessable: true,
      plugins: [],
    });
  });

  it("reads the built-in Sync plugin through getPluginById as a fallback", () => {
    const app = {
      plugins: {
        enabledPlugins: new Set<string>(),
        manifests: {},
      },
      internalPlugins: {
        getPluginById(id: string) {
          return id === "sync" ? { enabled: true } : null;
        },
      },
    };

    expect(detectEnabledVaultSyncPlugins(app)).toEqual({
      communityAssessable: true,
      builtInSyncAssessable: true,
      plugins: [{ id: "sync", name: "Obsidian Sync" }],
    });
  });

  it("reports unreadable sources instead of treating them as absent", () => {
    expect(detectEnabledVaultSyncPlugins({})).toEqual({
      communityAssessable: false,
      builtInSyncAssessable: false,
      plugins: [],
    });
  });
});

describe("detectVaultSyncConflictSources", () => {
  it("combines the path detector with enabled sync plugins", () => {
    Object.assign(Platform, { isDesktopApp: true, isMobileApp: false });
    const app = {
      plugins: {
        enabledPlugins: new Set(["nutstore-sync"]),
        manifests: { "nutstore-sync": { name: "Nutstore Sync" } },
      },
      internalPlugins: { plugins: { sync: { enabled: false } } },
    };

    const sources = detectVaultSyncConflictSources(
      vaultAtBasePath("C:\\Users\\User\\OneDrive\\Vault"),
      {
        isDesktopApp: true,
        isMobileApp: false,
        isIosApp: false,
        isAndroidApp: false,
        isDesktop: true,
        isMobile: false,
        isTablet: false,
      },
      app,
    );

    expect(sources.path.detected).toBe(true);
    expect(sources.path.service).toBe("onedrive");
    expect(sources.plugins.plugins).toEqual([
      { id: "nutstore-sync", name: "Nutstore Sync" },
    ]);
  });
});
