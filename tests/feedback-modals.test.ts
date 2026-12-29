import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { Setting, TextAreaComponent, ToggleComponent } from "obsidian";
import { FeedbackChoiceModal } from "../src/ui/feedback-choice-modal";
import { FeedbackGuideModal } from "../src/ui/feedback-guide-modal";
import { FeedbackComposeModal } from "../src/ui/feedback-compose-modal";

type RecordedEl = HTMLElement & {
  classList: { contains(token: string): boolean };
  textContent: string;
  children: unknown[];
  __click?: (event?: unknown) => void;
};

function ensureListeners(child: HTMLElement): void {
  const el = child as unknown as Record<string, unknown>;
  if (typeof el.addEventListener !== "function") {
    el.addEventListener = (type: string, handler: (event?: unknown) => void) => {
      if (type === "click") el.__click = handler;
    };
  }
}

function installRecorder(el: HTMLElement): void {
  const self = el as unknown as Record<string, unknown>;
  const origCreateEl = el.createEl.bind(el);
  const origCreateDiv = el.createDiv.bind(el);
  const origCreateSpan = el.createSpan.bind(el);
  const origAppendChild = el.appendChild.bind(el);
  const push = (child: unknown): void => {
    const list = el.children as unknown[];
    if (!list.includes(child)) list.push(child);
  };
  const applyFields = (
    child: RecordedEl,
    fields?: string | { text?: string; cls?: string },
  ): void => {
    const cls = typeof fields === "string" ? fields : fields?.cls;
    if (cls) {
      for (const token of cls.split(" ")) child.classList.add(token);
    }
    if (typeof fields === "object" && fields?.text) {
      child.setText(fields.text);
    }
  };
  self.createEl = (tag: string, options?: { text?: string; cls?: string }) => {
    const child = origCreateEl(tag, options as never) as RecordedEl;
    ensureListeners(child);
    applyFields(child, options);
    push(child);
    installRecorder(child);
    return child;
  };
  self.createDiv = (fields?: string | { text?: string; cls?: string }) => {
    const child = origCreateDiv() as RecordedEl;
    ensureListeners(child);
    applyFields(child, fields);
    push(child);
    installRecorder(child);
    return child;
  };
  self.createSpan = (fields?: string | { text?: string; cls?: string }) => {
    const child = origCreateSpan(fields as never) as RecordedEl;
    ensureListeners(child);
    applyFields(child, fields);
    push(child);
    installRecorder(child);
    return child;
  };
  self.appendChild = (child: unknown) => {
    push(child);
    ensureListeners(child as HTMLElement);
    return origAppendChild(child as never);
  };
}

function textOf(el: RecordedEl): string {
  const children = (el.children ?? []) as unknown as RecordedEl[];
  return `${el.textContent ?? ""}${children.map(textOf).join("")}`;
}

const T = (key: string, params?: Record<string, string | number>): string =>
  params ? `${key}:${JSON.stringify(params)}` : key;

describe("FeedbackChoiceModal", () => {
  it("renders the mail (recommended), issue, and DM rows in order", () => {
    const modal = new FeedbackChoiceModal({} as never, T, true);
    installRecorder(modal.contentEl);
    modal.onOpen();
    const rows = (modal.contentEl.children as unknown as RecordedEl[])
      .filter((child) => child.classList.contains("easy-sync-auth-method-option"));
    expect(rows).toHaveLength(3);
    expect(rows.map(textOf)).toEqual([
      "feedback.choice.mail.titlefeedback.choice.mail.desc",
      "feedback.choice.issue.titlefeedback.choice.issue.desc",
      "feedback.choice.dm.titlefeedback.choice.dm.desc",
    ]);
    expect(modal.contentEl.classList.contains("easy-sync-auth-method-modal")).toBe(true);
  });

  it("drops the recommended wording when one-click mail is unavailable", () => {
    const modal = new FeedbackChoiceModal({} as never, T, false);
    installRecorder(modal.contentEl);
    modal.onOpen();
    const rows = (modal.contentEl.children as unknown as RecordedEl[])
      .filter((child) => child.classList.contains("easy-sync-auth-method-option"));
    expect(textOf(rows[0])).toBe(
      "feedback.choice.mailManual.titlefeedback.choice.mailManual.desc",
    );
  });

  it("settles the clicked option", async () => {
    const modal = new FeedbackChoiceModal({} as never, T, true);
    installRecorder(modal.contentEl);
    const result = modal.awaitAction();
    const rows = (modal.contentEl.children as unknown as RecordedEl[])
      .filter((child) => child.classList.contains("easy-sync-auth-method-option"));
    rows[1].__click?.();
    await expect(result).resolves.toBe("issue");
  });
});

describe("FeedbackGuideModal", () => {
  it("renders steps with no footer buttons", () => {
    const modal = new FeedbackGuideModal({} as never, T);
    installRecorder(modal.contentEl);
    modal.onOpen();
    const text = textOf(modal.contentEl as unknown as RecordedEl);
    expect(text).toContain("feedback.guide.intro");
    expect(text).toContain("feedback.guide.step1");
    expect(text).toContain("feedback.guide.step2");
    expect(text).toContain("feedback.guide.step3");
    expect(text).toContain("feedback.guide.privacy");
    const buttons = (modal.contentEl.children as unknown as RecordedEl[])
      .filter((child) => child.classList.contains("modal-button-container"));
    expect(buttons).toHaveLength(0);
  });
});

it("reserves the focus-ring width on the compose modal scroll container", () => {
  const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
  const rule = css.match(/\.easy-sync-feedback-compose-modal \.modal-content\s*\{([^}]*)\}/u);
  expect(rule).not.toBeNull();
  expect(rule![1]).toMatch(/padding-block:\s*3px/u);
  expect(rule![1]).toMatch(/padding-inline:\s*3px/u);
  expect(rule![1]).not.toMatch(/padding-bottom/u);
});

describe("FeedbackComposeModal", () => {
  const report = {
    fileName: "EasySync 诊断报告 2026-12-29 123456.md",
    bytes: new Uint8Array([1, 2, 3]),
  };

  function resetComponents(): void {
    Setting.instances.length = 0;
    TextAreaComponent.instances.length = 0;
    ToggleComponent.instances.length = 0;
  }

  function build(sendResult: { ok: true } | { ok: false; message: string } = { ok: true }) {
    resetComponents();
    const send = vi.fn(async () => sendResult);
    const modal = new FeedbackComposeModal({
      app: {} as never,
      t: T,
      report,
      reportFailed: false,
      send,
    });
    installRecorder(modal.contentEl);
    const result = modal.awaitAction();
    const internals = modal as unknown as {
      statusEl: HTMLDivElement;
      sendButton: { buttonEl: HTMLButtonElement };
      handleSend(): Promise<void>;
    };
    return { modal, send, result, internals };
  }

  it("renders the native setting rows, textarea, toggle, and shared divided footer", () => {
    const { modal, internals } = build();
    expect(Setting.instances.map((setting) => setting.name)).toEqual([
      "feedback.compose.messageTitle",
      "feedback.compose.screenshotsTitle",
      "feedback.compose.attachReport",
    ]);
    expect(Setting.instances[1].desc).toBe("feedback.compose.screenshotsDesc");
    expect(Setting.instances[2].desc).toBe("feedback.compose.privacyNote");
    expect(TextAreaComponent.instances).toHaveLength(1);
    expect(TextAreaComponent.instances[0].inputEl.rows).toBe(4);
    expect(ToggleComponent.instances).toHaveLength(1);
    expect(ToggleComponent.instances[0].value).toBe(true);
    expect(modal.contentEl.classList.contains("easy-sync-settings-modal")).toBe(false);
    const footer = (modal.contentEl.children as unknown as RecordedEl[])
      .filter((child) => child.classList.contains("modal-button-container"));
    expect(footer).toHaveLength(1);
    expect(footer[0].classList.contains("easy-sync-modal-footer")).toBe(true);
    expect(footer[0].classList.contains("is-divided")).toBe(true);
    expect(internals.statusEl).toBeTruthy();
  });

  it("sends the report and typed message, then settles true", async () => {
    const { send, result, internals } = build();
    await TextAreaComponent.instances[0].triggerChange("sync stuck");
    await internals.handleSend();
    await expect(result).resolves.toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    const [draft] = send.mock.calls[0] as unknown as [{
      message: string;
      attachReport: boolean;
      report: typeof report;
      screenshots: unknown[];
    }];
    expect(draft.message).toBe("sync stuck");
    expect(draft.attachReport).toBe(true);
    expect(draft.report).toEqual(report);
    expect(draft.screenshots).toEqual([]);
  });

  it("keeps the modal open with the server-provided message on failure", async () => {
    const { send, result, internals } = build({ ok: false, message: "nope" });
    await TextAreaComponent.instances[0].triggerChange("still here");
    await internals.handleSend();
    expect(send).toHaveBeenCalledTimes(1);
    expect(internals.statusEl.textContent).toBe("nope");
    expect(internals.statusEl.classList.contains("is-error")).toBe(true);
    // Not settled yet.
    await expect(Promise.race([result, Promise.resolve("pending")])).resolves.toBe("pending");
  });

  it("shows the report-failed line and disables the toggle/send until text exists when no report is available", async () => {
    resetComponents();
    const modal = new FeedbackComposeModal({
      app: {} as never,
      t: T,
      report: null,
      reportFailed: true,
      send: async () => ({ ok: true }),
    });
    installRecorder(modal.contentEl);
    modal.onOpen();
    const internals = modal as unknown as {
      statusEl: HTMLDivElement;
      sendButton: { buttonEl: HTMLButtonElement };
    };
    expect(internals.statusEl.textContent).toBe("feedback.compose.error.reportFailed");
    expect(internals.sendButton.buttonEl.disabled).toBe(true);
    expect(ToggleComponent.instances[0].value).toBe(false);
    expect(ToggleComponent.instances[0].disabled).toBe(true);
    await TextAreaComponent.instances[0].triggerChange("hello");
    expect(internals.sendButton.buttonEl.disabled).toBe(false);
  });
});
