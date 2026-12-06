import { Setting, type App } from "obsidian";
import type { I18nFn } from "./confirm-modal";
import {
  addEasySyncFooterButton,
  createEasySyncModalFooter,
  EasySyncModal,
} from "./easy-sync-modal";
import { applyDestructivePrimaryButton } from "./destructive-button";
import { createEasySyncDisclosure } from "./disclosure";
import type {
  EmptyFolderResolutionSnapshotV1,
  FolderLocationResolutionSnapshotV1,
  FolderSubtreeReviewSnapshotV1,
} from "../sync/empty-folder-resolution";

type EmptyFolderResolutionChoice =
  | { action: "restore" }
  | { action: "bind"; candidatePath: string }
  | { action: "delete" }
  | { action: "delete-subtree" }
  | { action: "keep-local-location" }
  | { action: "keep-remote-location" };

export class EmptyFolderResolutionModal extends EasySyncModal<EmptyFolderResolutionChoice | null> {
  constructor(
    app: App,
    private readonly snapshot: Readonly<
      EmptyFolderResolutionSnapshotV1
      | FolderSubtreeReviewSnapshotV1
      | FolderLocationResolutionSnapshotV1
    >,
    private readonly t: I18nFn,
    /** The delete option's consequence line, resolved by the caller from the
     *  active provider and Obsidian's trash setting. This modal shows one
     *  destructive button without a second gate, so the line must state where
     *  the folder goes instead of repeating the safety checks. */
    private readonly deleteDestination: string,
  ) {
    super(app);
  }

  awaitChoice(): Promise<EmptyFolderResolutionChoice | null> {
    return this.awaitResult();
  }

  /** One resolution modal at a time: same path rejected, another replaces. */
  override open(): void {
    const key = (this.snapshot as { path?: string }).path ?? null;
    if (!this.takeOverSingleInstance(key, { replace: true })) {
      this.settle(null);
      return;
    }
    super.open();
  }

  onOpen(): void {
    const { contentEl, modalEl } = this;
    contentEl.empty();
    modalEl.addClass("easy-sync-empty-folder-modal", "easy-sync-modal-wide");
    if ("localPath" in this.snapshot) {
      this.renderLocationReview(contentEl);
      return;
    }
    if ("members" in this.snapshot) {
      this.renderSubtreeReview(contentEl);
      return;
    }
    this.setTitle(this.t("syncView.emptyFolder.title"));
    contentEl.createEl("p", {
      text: this.t("syncView.emptyFolder.description", {
        path: this.snapshot.path,
      }),
      cls: "setting-item-description",
    });

    new Setting(contentEl)
      .setName(this.t("syncView.emptyFolder.restoreTitle"))
      .setDesc(this.t("delete.restoreFolderDescription"))
      .addButton((button) => button
        .setButtonText(this.t("syncView.emptyFolder.restore"))
        .setCta()
        .onClick(() => this.settle({ action: "restore" })));

    if (this.snapshot.candidatePaths.length > 0) {
      const candidatePaths = this.snapshot.candidatePaths;
      let selectedCandidate = candidatePaths[0];
      const bindSetting = new Setting(contentEl)
        .setName(this.t("syncView.emptyFolder.bindTitle"))
        .setDesc(this.t("syncView.emptyFolder.bindDescription"));
      bindSetting.addDropdown((dropdown) => {
        for (const candidatePath of candidatePaths) {
          dropdown.addOption(candidatePath, candidatePath);
        }
        dropdown.setValue(selectedCandidate);
        dropdown.onChange((value) => {
          selectedCandidate = value;
        });
      });
      bindSetting.addButton((button) => button
        .setButtonText(this.t("syncView.emptyFolder.bind"))
        .onClick(() => this.settle({
          action: "bind",
          candidatePath: selectedCandidate,
        })));
    }

    const deleteSetting = new Setting(contentEl)
      .setName(this.snapshot.remoteETag
        ? this.t("syncView.emptyFolder.delete")
        : this.t("syncView.emptyFolder.deleteUnavailable"))
      .setDesc(this.snapshot.remoteETag
        ? this.deleteDestination
        : this.t("syncView.emptyFolder.deleteUnavailableDescription"));
    if (this.snapshot.remoteETag) {
      // Deletes the cloud folder that other devices still see: solid tier.
      deleteSetting.addButton((button) => applyDestructivePrimaryButton(button)
        .setButtonText(this.t("syncView.emptyFolder.deleteConfirm"))
        .onClick(() => this.settle({ action: "delete" })));
    }

    this.renderCancelFooter(contentEl);
  }

  /** The three review shapes share one cancel-only footer (divided: the
   *  interactive rows above it decide, the footer only exits). */
  private renderCancelFooter(contentEl: HTMLElement): void {
    const actions = createEasySyncModalFooter(contentEl, { divided: true });
    addEasySyncFooterButton(actions, {
      label: this.t("confirm.cancel"),
      onClick: () => this.settle(null),
    });
  }

  private renderLocationReview(contentEl: HTMLElement): void {
    if (!("localPath" in this.snapshot)) return;
    const snapshot = this.snapshot;
    this.setTitle(this.t("syncView.folderLocation.title"));
    contentEl.createEl("p", {
      text: this.t("syncView.folderLocation.description", {
        path: snapshot.path,
      }),
      cls: "setting-item-description",
    });
    new Setting(contentEl)
      .setName(this.t("syncView.folderLocation.localTitle"))
      .setDesc(snapshot.localPath)
      .addButton((button) => button
        .setButtonText(this.t("syncView.folderLocation.keepLocal"))
        .onClick(() => this.settle({ action: "keep-local-location" })));
    new Setting(contentEl)
      .setName(this.t("syncView.folderLocation.remoteTitle"))
      .setDesc(snapshot.remotePath)
      .addButton((button) => button
        .setButtonText(this.t("syncView.folderLocation.keepRemote"))
        .onClick(() => this.settle({ action: "keep-remote-location" })));
    this.renderCancelFooter(contentEl);
  }

  private renderSubtreeReview(contentEl: HTMLElement): void {
    if (!("members" in this.snapshot)) return;
    const snapshot = this.snapshot;
    // 本机删掉的文件夹里只剩仅云端文件：这是用户删除文件夹时看不见的东西，
    // 两个选项各自说清后果（一起删云端／下载回本机），不沿用「恢复/删除」的
    // 通用措辞，避免把「删掉唯一副本」说成一次普通删除。
    const released = "releasedPaths" in snapshot
      ? snapshot.releasedPaths ?? []
      : [];
    const releasedMode = released.length > 0;
    this.setTitle(this.t("syncView.folderSubtree.title"));
    const folders = snapshot.members.filter((member) => member.kind === "folder");
    const files = snapshot.members.filter((member) => member.kind === "file");
    contentEl.createEl("p", {
      text: this.t("syncView.folderSubtree.description", {
        path: snapshot.path,
        folders: folders.length,
        files: files.length,
      }),
      cls: "setting-item-description",
    });
    const details = createEasySyncDisclosure(
      contentEl,
      this.t("syncView.folderSubtree.summary"),
    );
    const list = details.createEl("ul");
    for (const member of snapshot.members) {
      list.createEl("li", { text: member.path });
    }
    new Setting(contentEl)
      .setName(this.t(releasedMode
        ? "syncView.folderSubtree.releasedRestoreTitle"
        : "syncView.folderSubtree.restoreTitle"))
      .setDesc(this.t("delete.restoreFolderDescription"))
      .addButton((button) => button
        .setButtonText(this.t("syncView.folderSubtree.restore"))
        .setCta()
        .onClick(() => this.settle({ action: "restore" })));
    const root = snapshot.members[0];
    const deleteSetting = new Setting(contentEl)
      .setName(root?.remoteETag
        ? this.t(releasedMode
          ? "syncView.folderSubtree.releasedDeleteTitle"
          : "syncView.folderSubtree.deleteTitle")
        : this.t("syncView.folderSubtree.deleteUnavailableTitle"))
      .setDesc(root?.remoteETag
        ? this.deleteDestination
        : this.t("syncView.folderSubtree.deleteUnavailableDescription"));
    if (root?.remoteETag) {
      // Deletes the cloud subtree that other devices still see: solid tier.
      deleteSetting.addButton((button) => applyDestructivePrimaryButton(button)
        .setButtonText(this.t("syncView.folderSubtree.delete"))
        .onClick(() => this.settle({ action: "delete-subtree" })));
    }
    this.renderCancelFooter(contentEl);
  }

  override onClose(): void {
    this.releaseSingleInstance();
    this.takePendingResolve()?.(null);
  }
}
