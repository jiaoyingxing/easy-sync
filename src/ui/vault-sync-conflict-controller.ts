/**
 * Competing-physically-syncing-source warning controller.
 *
 * Owns the once-per-session / local-day snooze state and chooses the existing
 * "sync conflict risk" modal (manual and first sync) or Notice (automatic
 * sync). Detection lives in `cloud-client-environment`; this module does not
 * disable plugins, block sync or write sync state.
 */

import type { App } from "obsidian";
import { describeError, type HostPlatformFacts } from "../obsidian-compat";
import type { LocaleStrings } from "../i18n/types";
import {
  detectVaultSyncConflictSources,
  type VaultSyncConflictSources,
} from "../sync/cloud-client-environment";
import type { DiagnosticLogger } from "../sync/diagnostic-logger";
import type { SyncMode } from "../sync/sync-executor";
import { NOTICE_PRIORITY, type EasySyncNoticeCenter } from "./notice-center";
import { VaultCloudClientWarningModal } from "./vault-cloud-client-warning-modal";

type Translate = (
  key: keyof LocaleStrings,
  params?: Record<string, string | number>,
) => string;

interface VaultSyncConflictControllerPorts {
  getApp(): App;
  getPlatformFacts(): HostPlatformFacts;
  getManifestId(): string;
  getI18n(): { t: Translate };
  getNoticeCenter(): Pick<EasySyncNoticeCenter, "show">;
  getDiag(): Pick<DiagnosticLogger, "log" | "warn">;
  saveSyncSettings(): Promise<void>;
}

export class VaultSyncConflictController {
  private shown = false;
  private snoozeDate = "";

  constructor(private readonly ports: VaultSyncConflictControllerPorts) {}

  hydrateSnoozeDate(value: unknown): void {
    if (typeof value === "string") this.snoozeDate = value;
  }

  getSnoozeDate(): string {
    return this.snoozeDate;
  }

  clearSnoozeDate(): void {
    this.snoozeDate = "";
  }

  async warnIfNeeded(mode: SyncMode): Promise<void> {
    if (this.shown) return;
    if (this.snoozeDate === this.localDateKey()) {
      this.shown = true;
      return;
    }
    try {
      const app = this.ports.getApp();
      const conflict = detectVaultSyncConflictSources(
        app.vault,
        this.ports.getPlatformFacts(),
        app,
        this.ports.getManifestId(),
      );
      const hasPathConflict = conflict.path.detected
        && conflict.path.service !== null;
      const hasPluginConflict = conflict.plugins.plugins.length > 0;
      if (!hasPathConflict && !hasPluginConflict) {
        this.shown = true;
        return;
      }
      if (hasPathConflict) {
        this.ports.getDiag().log(
          "state",
          "vault located inside a cloud client sync folder",
          {
            service: conflict.path.service,
            signature: conflict.path.signature,
          },
        );
      }
      if (hasPluginConflict) {
        this.ports.getDiag().log(
          "state",
          "enabled sync plugins can modify this vault",
          { plugins: conflict.plugins.plugins.map((plugin) => plugin.id) },
        );
      }
      const message = this.buildMessage(conflict);
      let presented = false;
      if (mode !== "auto" && !this.hasOpenModal()) {
        presented = await this.presentModal(message);
      }
      if (!presented) {
        presented = this.ports.getNoticeCenter().show({
          key: "vault-cloud-client-warning",
          message,
          priority: NOTICE_PRIORITY.attention,
          durationMs: 10_000,
          category: "safety",
        });
      }
      if (presented) this.shown = true;
    } catch (error) {
      this.ports.getDiag().warn(
        "state",
        "vault cloud client detection failed",
        describeError(error),
      );
    }
  }

  private buildMessage(conflict: VaultSyncConflictSources): string {
    const i18n = this.ports.getI18n();
    const t = i18n.t.bind(i18n);
    const parts: string[] = [];
    if (conflict.path.detected && conflict.path.service) {
      parts.push(t(`notice.vaultCloudClient.${conflict.path.service}`));
    }
    if (conflict.plugins.plugins.length > 0) {
      const names = conflict.plugins.plugins
        .map((plugin) => plugin.name)
        .join(t("notice.vaultCloudClient.pluginListSeparator"));
      parts.push(t("notice.vaultCloudClient.syncPlugins", { plugins: names }));
    }
    return parts.join(" ");
  }

  private hasOpenModal(): boolean {
    return typeof activeDocument !== "undefined"
      && activeDocument.querySelector(".modal-container") !== null;
  }

  private async presentModal(message: string): Promise<boolean> {
    const previousShown = this.shown;
    this.shown = true;
    try {
      const i18n = this.ports.getI18n();
      const t = i18n.t.bind(i18n);
      const modal = new VaultCloudClientWarningModal(
        this.ports.getApp(),
        t("vaultCloudClientWarning.title"),
        message,
        t("vaultCloudClientWarning.snoozeToday"),
        () => {
          this.snoozeVaultCloudClientWarningForToday();
        },
      );
      await modal.awaitDismiss();
      return true;
    } catch (error) {
      this.shown = previousShown;
      this.ports.getDiag().warn(
        "state",
        "vault cloud client warning modal failed to open",
        describeError(error),
      );
      return false;
    }
  }

  private localDateKey(now = new Date()): string {
    const month = String(now.getMonth() + 1).padStart(2, "0");
    const day = String(now.getDate()).padStart(2, "0");
    return `${now.getFullYear()}-${month}-${day}`;
  }

  private snoozeVaultCloudClientWarningForToday(): void {
    const today = this.localDateKey();
    if (this.snoozeDate === today) return;
    const previous = this.snoozeDate;
    this.snoozeDate = today;
    void this.ports.saveSyncSettings().catch((error) => {
      this.snoozeDate = previous;
      this.ports.getDiag().warn(
        "state",
        "vault cloud client warning snooze save failed",
        describeError(error),
      );
    });
  }
}
