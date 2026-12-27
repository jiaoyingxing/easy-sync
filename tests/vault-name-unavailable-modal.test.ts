/**
 * Lightweight repository-name-unavailable prompt: plain host paragraphs keep
 * normal body type and intentionally separate the fact from the next step;
 * only standard shared-footer buttons are rendered, secondary before primary.
 */
import { describe, expect, it } from "vitest";
import { I18n } from "../src/i18n";
import {
  VaultNameUnavailableModal,
  type VaultNameUnavailableNotice,
} from "../src/ui/vault-name-unavailable-modal";

type RecordedEl = HTMLElement & {
  classList: { contains(token: string): boolean };
  children: unknown[];
  textContent: string;
  __tag?: string;
  __click?: () => void;
};

function instrument(el: HTMLElement): void {
  const target = el as unknown as Record<string, unknown> & {
    children: unknown[];
  };
  if (target.__instrumented) return;
  target.__instrumented = true;
  const record = (child: RecordedEl): RecordedEl => {
    instrument(child);
    if (!target.children.includes(child)) target.children.push(child);
    return child;
  };
  const applyFields = (
    child: RecordedEl,
    fields?: string | { cls?: string; text?: string },
  ): void => {
    const cls = typeof fields === "string" ? fields : fields?.cls;
    if (cls) {
      for (const token of cls.split(" ")) child.classList.add(token);
    }
    const text = typeof fields === "string" ? undefined : fields?.text;
    if (text !== undefined) child.setText(text);
  };
  const origCreateEl = el.createEl.bind(el);
  target.createEl = (
    tag: string,
    options?: { cls?: string; text?: string },
  ): RecordedEl => {
    const child = origCreateEl() as RecordedEl;
    child.__tag = tag;
    applyFields(child, options);
    instrument(child);
    return record(child);
  };
  const origCreateDiv = el.createDiv.bind(el);
  target.createDiv = (
    fields?: string | { cls?: string; text?: string },
  ): RecordedEl => {
    const child = origCreateDiv(fields) as RecordedEl;
    applyFields(child, fields);
    instrument(child);
    return record(child);
  };
  target.appendChild = (child: unknown): unknown => {
    return record(child as RecordedEl);
  };
}

function buildModal(notice: VaultNameUnavailableNotice): {
  modal: VaultNameUnavailableModal;
  footer: RecordedEl;
} {
  const i18n = new I18n("zh-cn");
  const modal = new VaultNameUnavailableModal(
    {} as never,
    i18n.t.bind(i18n),
    notice,
  );
  instrument(modal.contentEl);
  modal.onOpen();
  const children = modal.contentEl.children as RecordedEl[];
  return { modal, footer: children[children.length - 1] };
}

describe("VaultNameUnavailableModal", () => {
  it("uses one prompt shell, plain normal paragraphs and a shared native footer", () => {
    const { modal, footer } = buildModal({
      reason: "name-taken",
    });
    const children = modal.contentEl.children as RecordedEl[];

    expect(modal.modalEl.classList.contains("easy-sync-prompt-modal")).toBe(true);
    expect(children).toHaveLength(4);
    expect(children[0].__tag).toBe("p");
    expect(children[1].__tag).toBe("p");
    expect(children[2].__tag).toBe("p");
    expect(children[0].className ?? "").toBe("");
    expect(children[1].className ?? "").toBe("");
    expect(children[2].className ?? "").toBe("");
    expect(children[0].textContent).toContain("这个名字刚被占用");
    expect(children[1].textContent).toContain("本轮没有新建仓库");
    expect(children[2].textContent).toContain("请稍后重试");
    expect(footer.classList.contains("modal-button-container")).toBe(true);
    expect(footer.classList.contains("easy-sync-modal-footer")).toBe(true);
    expect(children.some(
      (child) => child.classList.contains("easy-sync-auth-method-option"),
    )).toBe(false);
  });

  it("renders plain rename secondary before CTA for the case conflict", async () => {
    const { modal, footer } = buildModal({
      reason: "case-conflict",
      conflictName: "notes",
    });
    const buttons = footer.children as RecordedEl[];
    expect(buttons).toHaveLength(2);
    expect(buttons[0].textContent).toBe("前往更名");
    expect(buttons[0].classList.contains("mod-cancel")).toBe(true);
    expect(buttons[1].textContent).toBe("加入云端仓库");
    expect(buttons[1].classList.contains("mod-cta")).toBe(true);

    const pending = modal.awaitAction();
    buttons[0].__click?.();
    await expect(pending).resolves.toBe("secondary");
  });

  it("maps each retryable notice to rename secondary and retry CTA", async () => {
    for (const notice of [
      { reason: "rename-in-progress", name: "Work" },
      { reason: "name-taken" },
      { reason: "state-changed" },
    ] as VaultNameUnavailableNotice[]) {
      const { modal, footer } = buildModal(notice);
      const buttons = footer.children as RecordedEl[];
      expect(buttons.map((button) => button.textContent)).toEqual([
        "前往更名",
        "重试同步",
      ]);
      expect(buttons[0].classList.contains("mod-cancel")).toBe(true);
      expect(buttons[1].classList.contains("mod-cta")).toBe(true);
      const pending = modal.awaitAction();
      buttons[1].__click?.();
      await expect(pending).resolves.toBe("primary");
    }
  });

  it("uses only one rename CTA for retained, unregistered, abnormal and generic notices", async () => {
    for (const notice of [
      {
        reason: "retained-name",
        oldName: "Old",
        currentName: "Current",
      },
      { reason: "unregistered-folder", name: "Work" },
      { reason: "abnormal-folder" },
      { reason: "generic", name: "Work" },
    ] as VaultNameUnavailableNotice[]) {
      const { modal, footer } = buildModal(notice);
      const buttons = footer.children as RecordedEl[];
      expect(buttons.map((button) => button.textContent)).toEqual(["前往更名"]);
      expect(buttons[0].classList.contains("mod-cta")).toBe(true);
      const pending = modal.awaitAction();
      buttons[0].__click?.();
      await expect(pending).resolves.toBe("primary");
    }
  });

  it("treats closing without a button choice as dismiss", async () => {
    const { modal } = buildModal({ reason: "generic", name: "Work" });
    const pending = modal.awaitAction();
    modal.onClose();
    await expect(pending).resolves.toBe("dismiss");
  });
});
