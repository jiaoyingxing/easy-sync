import * as hostObsidian from "obsidian";
import { Plugin } from "obsidian";
import {
  activateDeferredPlugin,
  decodeDeferredCoreSource,
  HOST_OBSIDIAN_GLOBAL_KEY,
  importDeferredCoreModule,
} from "./deferred-plugin-bootstrap";

declare const __EASY_SYNC_CORE_DEFLATE_BASE64__: string, __EASY_SYNC_BUILD_STAMP__: string | undefined;

(window as unknown as Record<string, unknown>)[HOST_OBSIDIAN_GLOBAL_KEY] =
  hostObsidian;

interface HostPluginWithCss extends Plugin {
  loadCSS?: (this: Plugin) => Promise<void>;
}

/**
 * Host-facing plugin entry.
 *
 * Only the release bootstrap lives in the eagerly evaluated part of `main.js`.
 * The real plugin is stored as a compressed ES module payload and imported
 * once Obsidian reaches layout-ready, following the host's load-time guidance
 * to keep heavy work out of `onload`.
 */
export default class extends Plugin {
  /**
   * Plain-text stamp in the release entry: self-sync ordering reads build
   * stamps from main.js text, which cannot see the compressed core payload.
   */
  static readonly entryBuildStamp =
    typeof __EASY_SYNC_BUILD_STAMP__ === "string"
      ? __EASY_SYNC_BUILD_STAMP__
      : null;
  private started = false;
  private cancelled = false;
  private realPlugin: Plugin | null = null;

  async onload(): Promise<void> {
    this.register(() => {
      this.cancelled = true;
    });
    const workspace = this.app.workspace as typeof this.app.workspace & {
      layoutReady?: boolean;
    };
    if (workspace.layoutReady === true) {
      await this.activateDeferredCore();
      return;
    }
    workspace.onLayoutReady(() => {
      return this.activateDeferredCore().catch((error: unknown) => {
        console.error("EasySync deferred core failed to start", error);
      });
    });
  }

  async loadCSS(): Promise<void> {
    const loadCSS = (Plugin.prototype as HostPluginWithCss).loadCSS;
    if (typeof loadCSS !== "function") return;
    await loadCSS.call(this.realPlugin ?? this);
  }

  private async activateDeferredCore(): Promise<void> {
    if (this.started || this.cancelled) return;
    this.started = true;
    const source = decodeDeferredCoreSource(__EASY_SYNC_CORE_DEFLATE_BASE64__);
    const coreModule = await importDeferredCoreModule(source);
    if (this.cancelled) return;
    const activation = activateDeferredPlugin(this, coreModule);
    this.realPlugin = activation.plugin;
    if (activation.loading && typeof activation.loading.then === "function") {
      await activation.loading;
    }
  }
}
