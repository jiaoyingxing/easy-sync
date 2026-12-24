/**
 * Durable repository-rename row and host-vault-manager actions.
 *
 * Uses the existing pending-row carrier (tree row, reason, action chips) and
 * the host's own vault manager. EasySync never closes the active vault window
 * or renames its root on the user's behalf.
 */

import { setIcon, type App } from "obsidian";
import { describeError } from "../obsidian-compat";
import type { LocaleStrings } from "../i18n/types";
import type { PendingIssue } from "../sync/state-manager";
import type { SyncScope } from "../sync/types";
import {
  isVaultNameBlockingIssueCode,
  VAULT_NAME_PENDING_ISSUE_PATH,
  type FirstSyncVaultNameDecision,
  type VaultNameFollowingController,
} from "../sync/vault-name-following";
import { SyncPlanAlertModal } from "./confirm-modal";
import { NOTICE_PRIORITY } from "./notice-center";

type BoundTranslator = (
  key: keyof LocaleStrings,
  params?: Record<string, string | number>,
) => string;

interface RenameNoticeCenter {
  show(request: {
    key: string;
    message: string;
    priority: number;
  }): unknown;
}

export function isVaultRenameIssueCode(
  code: string | undefined,
): boolean {
  return isVaultNameBlockingIssueCode(code);
}

export function openHostVaultManager(app: unknown): void {
  const commands = (app as {
    commands?: { executeCommandById?: (id: string) => unknown };
  })?.commands;
  commands?.executeCommandById?.("app:open-vault");
}

export async function copyVaultRenameName(
  name: string,
  noticeCenter: RenameNoticeCenter,
  t: BoundTranslator,
): Promise<void> {
  try {
    const clipboard = navigator?.clipboard;
    if (!clipboard?.writeText) throw new Error("Clipboard API is unavailable");
    await clipboard.writeText(name);
    noticeCenter.show({
      key: "vault-rename-name-copied",
      message: t("vaultJoin.nameCopied"),
      priority: 30,
    });
  } catch {
    noticeCenter.show({
      key: "vault-rename-name-copy-unavailable",
      message: t("vaultJoin.copyUnavailable"),
      priority: 50,
    });
  }
}

/** One-button blocking note for a fresh vault name claimed in the cloud. */
export function presentVaultNameUnavailableModal(
  app: App,
  t: BoundTranslator,
  name: string,
): void {
  new SyncPlanAlertModal(
    app,
    t("vaultJoin.nameUnavailableTitle"),
    [t("vaultJoin.nameUnavailable", { name })],
    t("syncView.vaultRename.goRename"),
    () => openHostVaultManager(app),
  ).open();
}

interface FirstSyncVaultNameEntryDeps {
  controller: VaultNameFollowingController | null;
  app: App;
  name: string;
  t: BoundTranslator;
  noticeCenter: RenameNoticeCenter | null;
  diag: {
    warn(category: string, message: string, detail: unknown): void;
  };
  isCancelled?: () => boolean;
  /** Optional prefetched observation from the shared first-sync entry read. */
  inspection?: Promise<FirstSyncVaultNameDecision>;
}

/** Presentation adapter for the unified first-sync name observation: it only
 *  shows the existing modal/notice for an unavailable or unknown result. */
export async function resolveFirstSyncVaultNameForEntry(
  deps: FirstSyncVaultNameEntryDeps,
): Promise<FirstSyncVaultNameDecision> {
  if (!deps.controller) return { kind: "create-fresh" };
  if (deps.isCancelled?.()) return { kind: "unverified" };
  let decision: FirstSyncVaultNameDecision = { kind: "unverified" };
  let failure: unknown;
  try {
    decision = await (deps.inspection
      ?? deps.controller.inspectFirstSyncVaultName(deps.name));
  } catch (error) {
    failure = error;
  }
  if (deps.isCancelled?.()) return { kind: "unverified" };
  if (decision.kind === "unavailable") {
    presentVaultNameUnavailableModal(deps.app, deps.t, deps.name);
  } else if (decision.kind === "unverified") {
    deps.diag.warn(
      "state",
      "EasySync repository name could not be verified; first sync deferred",
      failure === undefined ? { mutations: 0 } : describeError(failure),
    );
    deps.noticeCenter?.show({
      key: "first-sync-vault-name-unverified",
      message: deps.t("notice.vaultRename.actionFailed"),
      priority: NOTICE_PRIORITY.failure,
    });
  }
  return decision;
}

interface VaultRenameExternalChoiceDeps {
  controller: VaultNameFollowingController;
  scope: SyncScope;
  acquireSyncLock(): boolean;
  releaseSyncLock(): void;
  showBusy(): void;
  ensureStateLoaded(): Promise<void>;
  state: {
    readonly pendingIssues: readonly PendingIssue[];
    reconcilePendingIssues(
      issues: PendingIssue[],
      resolvedPaths: Iterable<string>,
    ): Promise<void>;
  } | null;
  t: BoundTranslator;
  showNotice(request: {
    key: string;
    message: string;
    priority: number;
  }): unknown;
  diagWarn(error: unknown): void;
  startManualSync(): Promise<void>;
}

/** Serialize the user's restore/adopt choice with sync and then run a fresh
 *  round so the cloud-name gate owns the actual transition and follow-up UI. */
export async function runVaultNameExternalChoice(
  choice: "restore" | "adopt",
  deps: VaultRenameExternalChoiceDeps,
): Promise<void> {
  if (deps.acquireSyncLock()) {
    deps.showBusy();
    return;
  }
  try {
    let outcome: Awaited<
      ReturnType<VaultNameFollowingController["resolveExternalCloudRename"]>
    >;
    try {
      await deps.ensureStateLoaded();
      outcome = await deps.controller.resolveExternalCloudRename(deps.scope, choice);
    } catch (error) {
      deps.diagWarn(error);
      deps.showNotice({
        key: "vault-rename-action-failed",
        message: deps.t("notice.vaultRename.actionFailed"),
        priority: 50,
      });
      return;
    }
    const row = deps.state?.pendingIssues.find(
      (issue) => issue.path === VAULT_NAME_PENDING_ISSUE_PATH,
    );
    if (outcome === "adopt-occupied" || outcome === "restore-occupied") {
      const name = outcome === "adopt-occupied"
        ? row?.vaultRename?.targetName ?? ""
        : row?.vaultRename?.originalName ?? "";
      deps.showNotice({
        key: outcome === "adopt-occupied"
          ? "vault-rename-adopt-occupied"
          : "vault-rename-restore-occupied",
        message: deps.t(
          outcome === "adopt-occupied"
            ? "notice.vaultRename.adoptOccupied"
            : "notice.vaultRename.restoreOccupied",
          { name },
        ),
        priority: 50,
      });
      return;
    }
  } finally {
    deps.releaseSyncLock();
  }
  await deps.startManualSync();
}

export function renderVaultRenamePendingIssue(args: {
  details: HTMLElement;
  summary: HTMLElement;
  issue: PendingIssue;
  t: BoundTranslator;
  isMobile: boolean;
  onOpenVaultManager: () => void;
  onCopyName: (name: string) => Promise<void>;
  onResolveExternal?: (
    actions: HTMLElement,
    choice: "restore" | "adopt",
  ) => void;
}): void {
  const {
    details, summary, issue, t, isMobile, onOpenVaultManager, onCopyName,
    onResolveExternal,
  } = args;
  const targetName = issue.vaultRename?.targetName ?? "";
  const originalName = issue.vaultRename?.originalName ?? "";
  const occupied = issue.issueCode === "vault-name-occupied";
  const external = issue.issueCode === "vault-name-external";
  const icon = summary.createSpan("easy-sync-tree-status-icon");
  setIcon(icon, "alert-triangle");
  summary.createSpan("easy-sync-tree-label").setText(
    t(external
      ? "syncView.vaultRename.externalTitle"
      : "syncView.vaultRename.title"),
  );
  summary.createSpan("easy-sync-tree-chip").setText(
    t(
      occupied
        ? "syncView.vaultRename.nameOccupied"
        : "syncView.vaultRename.nameDiffers",
    ),
  );
  const body = details.createDiv("easy-sync-tree-item-body");
  if (external) {
    body.createDiv("easy-sync-item-reason").setText(
      t("syncView.vaultRename.externalLine1", {
        target: targetName,
        original: originalName,
      }),
    );
    body.createDiv("easy-sync-item-reason").setText(
      t("syncView.vaultRename.externalLine2"),
    );
  } else if (occupied) {
    body.createDiv("easy-sync-item-reason").setText(
      t("syncView.vaultRename.occupiedLine1", { target: targetName }),
    );
    body.createDiv("easy-sync-item-reason").setText(
      t("syncView.vaultRename.occupiedLine2", { original: originalName }),
    );
  } else {
    body.createDiv("easy-sync-item-reason").setText(
      t("syncView.vaultRename.followLine1", { target: targetName }),
    );
    body.createDiv("easy-sync-item-reason").setText(
      t("syncView.vaultRename.followLine2"),
    );
    if (!isMobile) {
      body.createDiv("easy-sync-item-reason").setText(
        t("syncView.vaultRename.desktopCloseHint"),
      );
    }
  }
  const actions = body.createDiv("easy-sync-item-actions");
  const button = (text: string, cls: string, onClick: () => void) => {
    const chip = actions.createEl("button", {
      cls: `easy-sync-action-chip${cls}`,
      attr: { type: "button" },
      text,
    });
    chip.addEventListener("click", onClick);
  };
  if (external) {
    button(t("syncView.vaultRename.restore"), " is-accent", () => {
      onResolveExternal?.(actions, "restore");
    });
    button(t("syncView.vaultRename.adopt"), " is-accent", () => {
      onResolveExternal?.(actions, "adopt");
    });
  } else {
    button(t("syncView.vaultRename.goRename"), " is-accent", onOpenVaultManager);
  }
  if (!occupied && !external) {
    button(t("syncView.vaultRename.copyNewName"), "", () => {
      void onCopyName(targetName);
    });
  }
}
