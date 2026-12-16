import { strFromU8, unzlibSync } from "fflate";
import { Plugin, type App, type PluginManifest } from "obsidian";

type DeferredPluginConstructor = new (
  app: App,
  manifest: PluginManifest,
) => Plugin;

interface HostPluginInternals {
  _events?: Array<() => void>;
}

interface DeferredPluginActivation {
  plugin: Plugin;
  loading: void | Promise<void>;
}

/** Host Obsidian module bridge read by the deferred core's virtual import. */
export const HOST_OBSIDIAN_GLOBAL_KEY = "__EASY_SYNC_HOST_OBSIDIAN__";

/** Decode the deferred plugin payload embedded in the release entry. */
export function decodeDeferredCoreSource(encoded: string): string {
  const binary = atob(encoded);
  const compressed = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    compressed[index] = binary.charCodeAt(index);
  }
  return strFromU8(unzlibSync(compressed));
}

/**
 * Import the real plugin as an ES module from a short-lived Blob URL.
 *
 * The bundle maps every `obsidian` import in the deferred core to the bridge
 * installed by the bootstrap entry, which stays available across overlapping
 * reload imports.
 */
export async function importDeferredCoreModule(
  source: string,
): Promise<unknown> {
  let moduleUrl: string | null = null;
  try {
    moduleUrl = URL.createObjectURL(
      new Blob([source], { type: "text/javascript" }),
    );
    // eslint-disable-next-line no-unsanitized/method -- URL is an in-memory Blob of the plugin's own bundled payload, never external input.
    return await import(/* @vite-ignore */ moduleUrl);
  } finally {
    if (moduleUrl !== null) URL.revokeObjectURL(moduleUrl);
  }
}

/**
 * Construct and load the real plugin on behalf of the small host-facing entry.
 *
 * Obsidian registered the bootstrap instance with the plugin manager. Swap
 * that registry entry to the real instance before its `onload` runs, and carry
 * over the cleanup callbacks Obsidian registered on the bootstrap (notably the
 * stylesheet removal), so reload/unload behaves like a conventionally loaded
 * plugin.
 */
export function activateDeferredPlugin(
  bootstrap: Plugin,
  coreModule: unknown,
): DeferredPluginActivation {
  const RealPlugin = resolveDeferredPluginConstructor(coreModule);
  const realPlugin = new RealPlugin(bootstrap.app, bootstrap.manifest);
  if (!(realPlugin instanceof Plugin)) {
    throw new Error("EasySync core module did not construct a Plugin instance");
  }
  moveHostCleanupRegistrations(bootstrap, realPlugin);
  replaceRegisteredPlugin(bootstrap, realPlugin);
  return { plugin: realPlugin, loading: realPlugin.load() };
}

function resolveDeferredPluginConstructor(
  coreModule: unknown,
): DeferredPluginConstructor {
  const candidate = coreModule !== null && typeof coreModule === "object"
    && "default" in coreModule
    ? (coreModule as { default?: unknown }).default
    : coreModule;
  if (typeof candidate !== "function") {
    throw new Error("EasySync core module did not export a plugin constructor");
  }
  return candidate as DeferredPluginConstructor;
}

function moveHostCleanupRegistrations(
  bootstrap: Plugin,
  realPlugin: Plugin,
): void {
  const source = bootstrap as Plugin & HostPluginInternals;
  const target = realPlugin as Plugin & HostPluginInternals;
  const pending = source._events;
  if (!Array.isArray(pending) || pending.length === 0) return;
  target._events = [...(target._events ?? []), ...pending];
  source._events = [];
}

function replaceRegisteredPlugin(bootstrap: Plugin, realPlugin: Plugin): void {
  const registry = (
    bootstrap.app as unknown as {
      plugins?: { plugins?: Record<string, Plugin> };
    }
  ).plugins?.plugins;
  if (!registry || registry[bootstrap.manifest.id] !== bootstrap) {
    throw new Error("EasySync bootstrap is not the registered plugin instance");
  }
  registry[bootstrap.manifest.id] = realPlugin;
}
