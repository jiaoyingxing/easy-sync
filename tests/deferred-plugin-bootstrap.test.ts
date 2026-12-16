import { describe, expect, it } from "vitest";
import { zlibSync } from "fflate";
import { Plugin, type App, type PluginManifest } from "obsidian";
import {
  activateDeferredPlugin,
  decodeDeferredCoreSource,
  HOST_OBSIDIAN_GLOBAL_KEY,
  importDeferredCoreModule,
} from "../src/deferred-plugin-bootstrap";

class FakeRealPlugin extends Plugin {
  loaded = false;
  onloadCalls = 0;

  onload(): Promise<void> {
    this.onloadCalls += 1;
    return Promise.resolve();
  }

  load(): Promise<void> {
    this.loaded = true;
    return this.onload();
  }
}

describe("deferred plugin bootstrap", () => {
  it("decodes the deflated payload without losing unicode or template syntax", () => {
    const source = 'const text = "中文 \\u2713"; module.exports = { text };';
    const encoded = Buffer.from(zlibSync(Buffer.from(source, "utf8"), { level: 9 }))
      .toString("base64");

    expect(decodeDeferredCoreSource(encoded)).toBe(source);
  });

  it("imports a Blob module and reads the host Obsidian bridge", async () => {
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    const source = [
      "export const host = globalThis.__EASY_SYNC_HOST_OBSIDIAN__;",
      "export default 42;",
    ].join("\n");
    URL.createObjectURL = () =>
      `data:text/javascript;base64,${Buffer.from(source, "utf8").toString("base64")}`;
    URL.revokeObjectURL = () => undefined;
    const hostGlobals = globalThis as unknown as Record<string, unknown>;
    hostGlobals[HOST_OBSIDIAN_GLOBAL_KEY] = { marker: true };
    try {
      const imported = await importDeferredCoreModule(source);
      expect((imported as { default: number }).default).toBe(42);
      expect((imported as { host: unknown }).host).toEqual({ marker: true });
    } finally {
      delete hostGlobals[HOST_OBSIDIAN_GLOBAL_KEY];
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
    }
  });

  it("swaps the registered bootstrap for a real loaded plugin and moves cleanup", async () => {
    const manifest = { id: "easy-sync", dir: ".obsidian/plugins/easy-sync" } as PluginManifest;
    const bootstrap = new Plugin({} as App, manifest) as Plugin & { _events?: Array<() => void> };
    const realPlugin = {} as Plugin & { _events?: Array<() => void> };
    const pluginRegistry: Record<string, unknown> = { "easy-sync": bootstrap };
    const app = {
      plugins: { plugins: pluginRegistry },
    } as unknown as App;
    (bootstrap as unknown as { app: App }).app = app;
    let cleanupCalls = 0;
    bootstrap._events = [() => {
      cleanupCalls += 1;
    }];

    const RealPlugin = class extends FakeRealPlugin {
      constructor() {
        super(app, manifest);
      }
    };
    const activation = activateDeferredPlugin(bootstrap, { default: RealPlugin });
    await activation.loading;

    expect(activation.plugin).toBeInstanceOf(Plugin);
    expect(activation.plugin).toBeInstanceOf(RealPlugin);
    expect(pluginRegistry["easy-sync"]).toBe(activation.plugin);
    expect(bootstrap._events).toEqual([]);
    expect((activation.plugin as unknown as { loaded: boolean }).loaded).toBe(true);
    expect((activation.plugin as unknown as { onloadCalls: number }).onloadCalls).toBe(1);
    (activation.plugin as unknown as { _events: Array<() => void> })._events[0]();
    expect(cleanupCalls).toBe(1);
  });

  it("rejects a malformed core export and a mismatched host registry", () => {
    const manifest = { id: "easy-sync" } as PluginManifest;
    const bootstrap = new Plugin({} as App, manifest);

    expect(() => activateDeferredPlugin(bootstrap, {})).toThrow(
      "did not export a plugin constructor",
    );
    expect(() => activateDeferredPlugin(bootstrap, { default: FakeRealPlugin })).toThrow(
      "not the registered plugin instance",
    );
  });
});
