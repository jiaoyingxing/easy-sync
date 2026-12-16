/**
 * VaultJoinRepositoryListModal — the second step of the EasySync repository
 * join offer (carrier 20261003-2128 R1): lists the joinable cloud repository
 * names so the user can copy one and rename this vault to it. The rows arrive
 * pre-loaded (the offer already ran the full detection), so there is no
 * loading state; clicking a row copies its name, with the same feedback
 * pattern as the login device-code modal (success / unavailable notices).
 *
 * The guide is two steps instead of one sentence (2026-12-01): the old single
 * paragraph packed rename, case-sensitivity, no-re-upload and copy into one
 * breath, and users could not tell what to do first. Mechanism explanations
 * were dropped — the copy icon already shows how to copy. The shared footer's
 * primary action opens the host vault manager, reusing the rename-follow row's
 * “前往更名” wording and command so the user can leave for the rename directly.
 */
import { setIcon, type App } from "obsidian";
import {
  addEasySyncFooterButton,
  createEasySyncModalFooter,
  EasySyncModal,
} from "./easy-sync-modal";
import { NOTICE_PRIORITY, type EasySyncNoticeCenter } from "./notice-center";
import { openHostVaultManager } from "./vault-rename-row";

interface VaultJoinRepositoryListViews {
  title: string;
  /** 两步行进说明：改名 → 重新同步。分点展示，不再合成一整句。 */
  guideSteps: readonly string[];
  empty: string;
  rows: string[];
  copiedNotice: string;
  copyUnavailableNotice: string;
  /** 「前往更名」：与仓库改名跟随共用同一文案与宿主仓库管理命令。 */
  openVaultManagerLabel: string;
}

export class VaultJoinRepositoryListModal extends EasySyncModal {
  constructor(
    private readonly hostApp: App,
    private views: VaultJoinRepositoryListViews,
    private noticeCenter: EasySyncNoticeCenter,
  ) {
    super(hostApp);
  }

  awaitAction(): Promise<void> {
    return this.awaitResult();
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("easy-sync-auth-method-modal");
    this.setTitle(this.views.title);

    const steps = contentEl.createEl("ul", {
      cls: "easy-sync-vault-join-steps",
    });
    for (const step of this.views.guideSteps) {
      steps.createEl("li", { text: step });
    }
    if (this.views.rows.length === 0) {
      contentEl.createEl("p", { text: this.views.empty });
      return;
    }
    const list = contentEl.createDiv({ cls: "easy-sync-vault-join-list" });
    for (const name of this.views.rows) {
      const row = list.createEl("button", {
        cls: "easy-sync-vault-join-repo-row",
        type: "button",
      });
      row.createSpan({
        text: name,
        cls: "easy-sync-vault-join-repo-name",
      });
      const copyIcon = row.createSpan({
        cls: "easy-sync-vault-join-repo-copy",
      });
      setIcon(copyIcon, "copy");
      row.addEventListener("click", () => {
        void this.copyName(name);
      });
    }
    const footer = createEasySyncModalFooter(contentEl, { divided: true });
    addEasySyncFooterButton(footer, {
      label: this.views.openVaultManagerLabel,
      variant: "cta",
      onClick: () => {
        openHostVaultManager(this.hostApp);
      },
    });
  }

  override onClose(): void {
    this.takePendingResolve()?.();
  }

  private async copyName(name: string): Promise<void> {
    try {
      const clipboard = navigator?.clipboard;
      if (!clipboard?.writeText) {
        throw new Error("Clipboard API is unavailable");
      }
      await clipboard.writeText(name);
      this.noticeCenter.show({
        key: "vault-join-name-copied",
        message: this.views.copiedNotice,
        priority: NOTICE_PRIORITY.action,
      });
    } catch {
      this.noticeCenter.show({
        key: "vault-join-name-copy-unavailable",
        message: this.views.copyUnavailableNotice,
        priority: NOTICE_PRIORITY.failure,
      });
    }
  }
}
