/**
 * Final approved bilingual copy for the repository-name-unavailable prompt.
 * The source facts for each variant live in vault-name-following and
 * vault-join-offer tests; this file pins the user-visible wording and actions.
 */
import { describe, expect, it } from "vitest";
import { I18n } from "../src/i18n";
import {
  buildVaultNameUnavailableViews,
  type VaultNameUnavailableNotice,
} from "../src/ui/vault-name-unavailable-modal";

function views(language: "zh-cn" | "en", notice: VaultNameUnavailableNotice) {
  const i18n = new I18n(language);
  return buildVaultNameUnavailableViews(
    i18n.t.bind(i18n),
    notice,
  );
}

describe("repository name unavailable final copy (zh-cn)", () => {
  it("A — active case-only repository", () => {
    expect(views("zh-cn", {
      reason: "case-conflict",
      conflictName: "notes",
    })).toEqual({
      title: "仓库名称不可用",
      paragraphs: [
        "云端已有正在使用的仓库“notes”，和本机只差大小写，不能作为新仓库创建。",
        "想加入它，请把本机仓库改名为“notes”。",
        "想新建独立仓库，请换一个没用过的新名字，并作为新仓库同步。",
      ],
      primaryLabel: "加入云端仓库",
      secondaryLabel: "前往更名",
    });
  });

  it("B — retained old name of an active repository", () => {
    expect(views("zh-cn", {
      reason: "retained-name",
      oldName: "旧名",
      currentName: "现名",
    })).toEqual({
      title: "仓库名称不可用",
      paragraphs: [
        "“旧名”是云端仓库“现名”的旧名，等其他设备也改用“现名”后才会释放。",
        "想加入它，请把本机仓库改名为“现名”。",
        "否则，请换一个没用过的名字。",
      ],
      primaryLabel: "前往更名",
    });
  });

  it("C — rename in progress", () => {
    expect(views("zh-cn", {
      reason: "rename-in-progress",
      name: "新名字",
    })).toEqual({
      title: "仓库名称不可用",
      paragraphs: [
        "云端有仓库正在改名为“新名字”，这个名字现在不能用。",
        "请稍后重新同步。",
        "如果仍然不行，请换一个没用过的名字，或生成诊断报告反馈。",
      ],
      primaryLabel: "重试同步",
      secondaryLabel: "前往更名",
    });
  });

  it("D — create-name race", () => {
    expect(views("zh-cn", { reason: "name-taken" })).toEqual({
      title: "仓库名称不可用",
      paragraphs: [
        "创建云端仓库时，这个名字刚被占用。",
        "本轮没有新建仓库，也没有同步文件。",
        "请稍后重试，或者换一个没用过的名字再同步。",
      ],
      primaryLabel: "重试同步",
      secondaryLabel: "前往更名",
    });
  });

  it("E — execution-time state change", () => {
    expect(views("zh-cn", { reason: "state-changed" })).toEqual({
      title: "仓库名称不可用",
      paragraphs: [
        "开始同步前再次核对时，这个名字在云端的可用状态已经和刚才不同了。",
        "本轮没有新建仓库，也没有同步文件。",
        "请稍后重试。",
        "如果仍不行，可以换一个没用过的名字，或生成诊断报告反馈。",
      ],
      primaryLabel: "重试同步",
      secondaryLabel: "前往更名",
    });
  });

  it("F — unregistered same-name folder holding files", () => {
    expect(views("zh-cn", {
      reason: "unregistered-folder",
      name: "工作库",
    })).toEqual({
      title: "仓库名称不可用",
      paragraphs: [
        "云端已有同名目录“工作库”，但不是 EasySync 正常创建和同步的仓库。",
        "为保护两边文件，本轮没有接管、覆盖或删除它。",
        "如果本机内容完整，请换一个没用过的名字再同步。",
        "原云端目录不会被自动删除。",
      ],
      primaryLabel: "前往更名",
    });
  });

  it("G — abnormal, conflicting or multiple folders", () => {
    expect(views("zh-cn", { reason: "abnormal-folder" })).toEqual({
      title: "仓库名称不可用",
      paragraphs: [
        "云端与这个名字对应的目录状态异常、互相冲突，或存在多个同名目录（仅大小写不同也算），EasySync 无法确定该用哪一个。",
        "本轮没有改动任何文件。",
        "请保留本机内容和备份，不要重置同步状态或删除云端目录。",
        "换一个没用过的名字另起同步，或生成诊断报告反馈。",
      ],
      primaryLabel: "前往更名",
    });
  });

  it("H — generic fallback", () => {
    expect(views("zh-cn", {
      reason: "generic",
      name: "工作库",
    })).toEqual({
      title: "仓库名称不可用",
      paragraphs: [
        "“工作库”目前在云端不可用。",
        "本轮没有新建仓库，也没有同步文件。",
        "请保留本机内容和备份。",
        "换一个没用过的名字再同步，或生成诊断报告反馈。",
      ],
      primaryLabel: "前往更名",
    });
  });
});

describe("repository name unavailable final copy (en)", () => {
  it("A — active case-only repository", () => {
    expect(views("en", {
      reason: "case-conflict",
      conflictName: "notes",
    })).toEqual({
      title: "Repository name unavailable",
      paragraphs: [
        "The cloud already has an active repository “notes” whose name differs from this vault only in letter case. This name cannot be used to create a new repository.",
        "To join it, rename this vault to “notes”.",
        "To create an independent repository, choose a new name that has never been used, and sync it as a new repository.",
      ],
      primaryLabel: "Join a cloud repository",
      secondaryLabel: "Go to rename",
    });
  });

  it("B — retained old name of an active repository", () => {
    expect(views("en", {
      reason: "retained-name",
      oldName: "Old name",
      currentName: "Current name",
    })).toEqual({
      title: "Repository name unavailable",
      paragraphs: [
        "“Old name” is an old name of the cloud repository “Current name”. It will be released only after the other devices have also switched to “Current name”.",
        "To join it, rename this vault to “Current name”.",
        "Otherwise, choose a name that has never been used.",
      ],
      primaryLabel: "Go to rename",
    });
  });

  it("C — rename in progress", () => {
    expect(views("en", {
      reason: "rename-in-progress",
      name: "New name",
    })).toEqual({
      title: "Repository name unavailable",
      paragraphs: [
        "A cloud repository is being renamed to “New name”. This name cannot be used right now.",
        "Try syncing again later.",
        "If it still does not work, choose a name that has never been used, or generate a diagnostic report and share it when reporting the problem.",
      ],
      primaryLabel: "Retry sync",
      secondaryLabel: "Go to rename",
    });
  });

  it("D — create-name race", () => {
    expect(views("en", { reason: "name-taken" })).toEqual({
      title: "Repository name unavailable",
      paragraphs: [
        "This name was just taken while the cloud repository was being created.",
        "No repository was created and no files were synced in this round.",
        "Try again later, or choose a name that has never been used and sync again.",
      ],
      primaryLabel: "Retry sync",
      secondaryLabel: "Go to rename",
    });
  });

  it("E — execution-time state change", () => {
    expect(views("en", { reason: "state-changed" })).toEqual({
      title: "Repository name unavailable",
      paragraphs: [
        "On a final check before sync began, the cloud status of this name was no longer what it had been a moment ago.",
        "No repository was created and no files were synced in this round.",
        "Try again later.",
        "If it still does not work, choose a name that has never been used, or generate a diagnostic report and share it when reporting the problem.",
      ],
      primaryLabel: "Retry sync",
      secondaryLabel: "Go to rename",
    });
  });

  it("F — unregistered same-name folder holding files", () => {
    expect(views("en", {
      reason: "unregistered-folder",
      name: "Work",
    })).toEqual({
      title: "Repository name unavailable",
      paragraphs: [
        "The cloud already has a folder named “Work”, but it is not a repository that EasySync created and syncs normally.",
        "To protect the files on both sides, EasySync did not take it over, overwrite it, or delete it in this round.",
        "If your local content is complete, choose a name that has never been used and sync again.",
        "The old cloud folder is not deleted automatically.",
      ],
      primaryLabel: "Go to rename",
    });
  });

  it("G — abnormal, conflicting or multiple folders", () => {
    expect(views("en", { reason: "abnormal-folder" })).toEqual({
      title: "Repository name unavailable",
      paragraphs: [
        "The cloud folder for this name has an unexpected state, conflicts with another folder, or there are multiple folders with the same name (letter-case differences count). EasySync cannot determine which one to use.",
        "No files were changed in this round.",
        "Keep your local content and backup. Do not reset sync state or delete cloud folders.",
        "Choose a name that has never been used to start a separate sync, or generate a diagnostic report and share it when reporting the problem.",
      ],
      primaryLabel: "Go to rename",
    });
  });

  it("H — generic fallback", () => {
    expect(views("en", {
      reason: "generic",
      name: "Work",
    })).toEqual({
      title: "Repository name unavailable",
      paragraphs: [
        "“Work” is currently unavailable in the cloud.",
        "No repository was created and no files were synced in this round.",
        "Keep your local content and backup.",
        "Choose a name that has never been used and sync again, or generate a diagnostic report and share it when reporting the problem.",
      ],
      primaryLabel: "Go to rename",
    });
  });
});
