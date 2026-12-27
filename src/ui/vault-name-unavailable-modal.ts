/**
 * Unified lightweight alert for a refused EasySync repository name.
 *
 * Every cause uses one title and one plain-paragraph body with a shared native
 * footer. The notice decides the visible copy and button labels; callers own
 * the actions after the modal settles (open vault manager, reopen the join
 * list, or retry sync).
 */
import type { App } from "obsidian";
import type { LocaleStrings } from "../i18n/types";
import type { VaultNameUnavailableDetail } from "../sync/vault-name-following";
import {
  addEasySyncFooterButton,
  createEasySyncModalFooter,
  EasySyncModal,
} from "./easy-sync-modal";

export type VaultNameUnavailableNotice =
  | VaultNameUnavailableDetail
  | { reason: "case-conflict"; conflictName: string }
  | { reason: "name-taken" }
  | { reason: "state-changed" };

type VaultNameUnavailableAction = "primary" | "secondary" | "dismiss";

interface VaultNameUnavailableViews {
  title: string;
  paragraphs: readonly string[];
  primaryLabel: string;
  secondaryLabel?: string;
}

type Translate = (
  key: keyof LocaleStrings,
  params?: Record<string, string | number>,
) => string;

/** Resolve one notice into already-localized copy; no view text is built by hand. */
export function buildVaultNameUnavailableViews(
  t: Translate,
  notice: VaultNameUnavailableNotice,
): VaultNameUnavailableViews {
  const title = t("vaultJoin.nameUnavailableTitle");
  const goRename = t("syncView.vaultRename.goRename");
  const retrySync = t("vaultJoin.nameUnavailable.retrySync");
  switch (notice.reason) {
    case "case-conflict":
      return {
        title,
        paragraphs: [
          t("vaultJoin.nameUnavailable.caseConflict", {
            conflict: notice.conflictName,
          }),
          t("vaultJoin.nameUnavailable.caseConflictNext", {
            conflict: notice.conflictName,
          }),
          t("vaultJoin.nameUnavailable.caseConflictNew"),
        ],
        primaryLabel: t("vaultJoin.offerJoinTitle"),
        secondaryLabel: goRename,
      };
    case "retained-name":
      return {
        title,
        paragraphs: [
          t("vaultJoin.nameUnavailable.retainedName", {
            oldName: notice.oldName,
            currentName: notice.currentName,
          }),
          t("vaultJoin.nameUnavailable.retainedNameJoin", {
            currentName: notice.currentName,
          }),
          t("vaultJoin.nameUnavailable.retainedNameOtherwise"),
        ],
        primaryLabel: goRename,
      };
    case "rename-in-progress":
      return {
        title,
        paragraphs: [
          t("vaultJoin.nameUnavailable.renameInProgress", {
            name: notice.name,
          }),
          t("vaultJoin.nameUnavailable.renameInProgressNext"),
          t("vaultJoin.nameUnavailable.renameInProgressFallback"),
        ],
        primaryLabel: retrySync,
        secondaryLabel: goRename,
      };
    case "name-taken":
      return {
        title,
        paragraphs: [
          t("vaultJoin.nameUnavailable.nameTaken"),
          t("vaultJoin.nameUnavailable.nameTakenEffect"),
          t("vaultJoin.nameUnavailable.nameTakenNext"),
        ],
        primaryLabel: retrySync,
        secondaryLabel: goRename,
      };
    case "state-changed":
      return {
        title,
        paragraphs: [
          t("vaultJoin.nameUnavailable.stateChanged"),
          t("vaultJoin.nameUnavailable.stateChangedEffect"),
          t("vaultJoin.nameUnavailable.stateChangedNext"),
          t("vaultJoin.nameUnavailable.stateChangedFallback"),
        ],
        primaryLabel: retrySync,
        secondaryLabel: goRename,
      };
    case "unregistered-folder":
      return {
        title,
        paragraphs: [
          t("vaultJoin.nameUnavailable.unregisteredFolder", {
            name: notice.name,
          }),
          t("vaultJoin.nameUnavailable.unregisteredFolderEffect"),
          t("vaultJoin.nameUnavailable.unregisteredFolderNext"),
          t("vaultJoin.nameUnavailable.unregisteredFolderOldFolder"),
        ],
        primaryLabel: goRename,
      };
    case "abnormal-folder":
      return {
        title,
        paragraphs: [
          t("vaultJoin.nameUnavailable.abnormalFolder"),
          t("vaultJoin.nameUnavailable.abnormalFolderEffect"),
          t("vaultJoin.nameUnavailable.abnormalFolderNext"),
          t("vaultJoin.nameUnavailable.abnormalFolderFallback"),
        ],
        primaryLabel: goRename,
      };
    case "generic":
      return {
        title,
        paragraphs: [
          t("vaultJoin.nameUnavailable.generic", { name: notice.name }),
          t("vaultJoin.nameUnavailable.genericEffect"),
          t("vaultJoin.nameUnavailable.genericNext"),
          t("vaultJoin.nameUnavailable.genericNextStep"),
        ],
        primaryLabel: goRename,
      };
  }
}

export class VaultNameUnavailableModal extends EasySyncModal<VaultNameUnavailableAction> {
  constructor(
    app: App,
    private readonly t: Translate,
    private readonly notice: VaultNameUnavailableNotice,
  ) {
    super(app);
  }

  awaitAction(): Promise<VaultNameUnavailableAction> {
    return this.awaitResult();
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.modalEl.addClass("easy-sync-prompt-modal");
    const views = buildVaultNameUnavailableViews(this.t, this.notice);
    this.setTitle(views.title);

    // Plain host paragraphs keep normal body type and separate spacing between
    // the fact and the next step; no secondary-description class inside a modal.
    for (const paragraph of views.paragraphs) {
      contentEl.createEl("p", { text: paragraph });
    }

    const footer = createEasySyncModalFooter(contentEl);
    if (views.secondaryLabel !== undefined) {
      addEasySyncFooterButton(footer, {
        label: views.secondaryLabel,
        onClick: () => {
          this.settle("secondary");
        },
      });
    }
    addEasySyncFooterButton(footer, {
      label: views.primaryLabel,
      variant: "cta",
      onClick: () => {
        this.settle("primary");
      },
    });
  }

  override onClose(): void {
    this.takePendingResolve()?.("dismiss");
  }
}
