import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { Setting, TextAreaComponent, ToggleComponent } from "obsidian";
import { FeedbackChoiceModal } from "../src/ui/feedback-choice-modal";
import { FeedbackGuideModal } from "../src/ui/feedback-guide-modal";
import { FeedbackComposeModal } from "../src/ui/feedback-compose-modal";
import { EasySyncModal, createEasySyncModalFormShell } from "../src/ui/easy-sync-modal";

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

function recordedChildren(el: HTMLElement): RecordedEl[] {
  return (el.children as unknown as RecordedEl[]) ?? [];
}

const T = (key: string, params?: Record<string, string | number>): string =>
  params ? `${key}:${JSON.stringify(params)}` : key;

class FormShellProbeModal extends EasySyncModal {
  shell: ReturnType<typeof createEasySyncModalFormShell> | null = null;

  onOpen(): void {
    this.shell = createEasySyncModalFormShell(this, {
      rootClassName: "easy-sync-probe-modal",
    });
  }
}

describe("createEasySyncModalFormShell", () => {
  it("builds form, status, fixed actions and footer in order without a divider by default", () => {
    const modal = new FormShellProbeModal({} as never);
    installRecorder(modal.contentEl);
    modal.open();
    expect(modal.modalEl.classList.contains("easy-sync-modal-form-shell")).toBe(true);
    expect(modal.modalEl.classList.contains("easy-sync-probe-modal")).toBe(true);
    const children = recordedChildren(modal.contentEl);
    expect(children.map((child) =>
      child.classList.contains("easy-sync-modal-form-section--form")
        ? "form"
        : child.classList.contains("easy-sync-modal-form-status")
          ? "status"
          : child.classList.contains("easy-sync-modal-form-section--actions")
            ? "actions"
            : "other")).toEqual(["form", "status", "actions"]);
    expect(children[0].classList.contains("easy-sync-modal-form-section")).toBe(true);
    expect(children[1].getAttribute("aria-live")).toBe("polite");
    expect(children[2].classList.contains("easy-sync-modal-form-section")).toBe(true);
    const footer = recordedChildren(children[2])[0];
    expect(footer.classList.contains("modal-button-container")).toBe(true);
    expect(footer.classList.contains("easy-sync-modal-footer")).toBe(true);
    expect(footer.classList.contains("is-divided")).toBe(false);
    expect(typeof modal.shell?.keyboardInsetDispose).toBe("function");
  });
});

describe("FeedbackChoiceModal", () => {
  it("renders the mail (recommended), issue, and DM rows in order", () => {
    const modal = new FeedbackChoiceModal({} as never, T, true);
    installRecorder(modal.contentEl);
    modal.onOpen();
    const rows = recordedChildren(modal.contentEl)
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
    const rows = recordedChildren(modal.contentEl)
      .filter((child) => child.classList.contains("easy-sync-auth-method-option"));
    expect(textOf(rows[0])).toBe(
      "feedback.choice.mailManual.titlefeedback.choice.mailManual.desc",
    );
  });

  it("settles the clicked option", async () => {
    const modal = new FeedbackChoiceModal({} as never, T, true);
    installRecorder(modal.contentEl);
    const result = modal.awaitAction();
    const rows = recordedChildren(modal.contentEl)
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
    const buttons = recordedChildren(modal.contentEl)
      .filter((child) => child.classList.contains("modal-button-container"));
    expect(buttons).toHaveLength(0);
  });
});

function readStyles(): string {
  return readFileSync(new URL("../styles.css", import.meta.url), "utf8");
}

function readSource(relativePath: string): string {
  return readFileSync(new URL(`../${relativePath}`, import.meta.url), "utf8");
}

it("keeps host content padding and reserves the focus-ring width on the compose form scroll segment", () => {
  const css = readStyles();
  // 2026-12-30 用户手机截图：3px 环宽内衬曾直接写在 .modal-content 上，
  // 把宿主手机端 16px 内衬整条盖掉（桌面因 .modal 另有 16px 没暴露）。
  // 共享长表单壳把环宽只挂在真正裁切的表单滚动段，按根类变量取 3px（混排按钮）。
  const content = css.match(
    /\.easy-sync-modal-form-shell \.modal-content\s*\{([^}]*)\}/su,
  )?.[1] ?? "";
  expect(content).not.toMatch(/(?:^|[;\s])padding(?:-block|-inline)?\s*:/u);
  expect(content).toMatch(/overflow:\s*hidden/u);
  const form = css.match(/\.easy-sync-modal-form-section--form\s*\{([^}]*)\}/su)?.[1] ?? "";
  expect(form).toMatch(/overflow-y:\s*auto/u);
  expect(form).toMatch(/padding-block:\s*var\(--easy-sync-modal-form-ring\)/u);
  expect(form).toMatch(/padding-inline:\s*var\(--easy-sync-modal-form-ring\)/u);
  expect(form).not.toMatch(/padding-bottom/u);
  const feedbackRing = css.match(/\.easy-sync-feedback-compose-modal\s*\{([^}]*)\}/su)?.[1] ?? "";
  expect(feedbackRing).toMatch(/--easy-sync-modal-form-ring:\s*3px/u);
});

it("keeps the two-section skeleton so the footer stays outside the scroll area", () => {
  const source = readSource("src/ui/feedback-compose-modal.ts");
  expect(source).toContain("createEasySyncModalFormShell(this");
  expect(source).toMatch(/rootClassName:\s*"easy-sync-feedback-compose-modal"/u);
  expect(source).toMatch(/dividedFooter:\s*true/u);
  expect(source).not.toContain("easy-sync-feedback-compose-form");
  expect(source).not.toContain("easy-sync-feedback-compose-actions");
  expect(source).not.toContain("easy-sync-settings-modal");
  const styles = readStyles();
  const actions = styles.match(
    /\.easy-sync-modal-form-section--actions\s*\{([^}]*)\}/su,
  )?.[1] ?? "";
  expect(actions).toMatch(/flex:\s*0 0 auto/u);
});

it("lays the compose phone footer buttons out in one row", () => {
  // 长表单共享壳：宿主手机端竖排把发送/取消叠成两行，费高度又看着眼花；
  // 容器改回 row 并占满动作段整行，按钮同行等宽，规则挂在共享动作段类。
  const styles = readStyles();
  const scope = ".easy-sync-modal-form-section--actions .easy-sync-modal-footer";
  const row = styles.match(
    new RegExp(`body\\.is-phone ${scope.replace(/\./g, "\\.")}[^{]*\\{([^}]*)\\}`, "su"),
  )?.[1] ?? "";
  expect(row).toMatch(/flex:\s*1 1 auto/u);
  expect(row).toMatch(/flex-direction:\s*row/u);
  expect(row).toMatch(/align-items:\s*center/u);
  const button = styles.match(
    new RegExp(`body\\.is-phone ${scope.replace(/\./g, "\\.")} button[^{]*\\{([^}]*)\\}`, "su"),
  )?.[1] ?? "";
  expect(button).toMatch(/flex:\s*1 1 0/u);
  expect(button).toMatch(/width:\s*auto/u);
  expect(button).toMatch(/min-width:\s*0/u);
  const cancel = styles.match(
    new RegExp(
      `body\\.is-phone ${scope.replace(/\./g, "\\.")} button\\.mod-cancel[^{]*\\{([^}]*)\\}`,
      "su",
    ),
  )?.[1] ?? "";
  expect(cancel).toMatch(/margin-top:\s*0/u);
  expect(styles).toMatch(
    new RegExp(`body\\.is-mobile ${scope.replace(/\./g, "\\.")}[^{]*\\{[^}]*flex-direction:\\s*row`, "su"),
  );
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
    expect(modal.modalEl.classList.contains("easy-sync-feedback-compose-modal")).toBe(true);
    expect(modal.modalEl.classList.contains("easy-sync-modal-form-shell")).toBe(true);
    expect(modal.modalEl.classList.contains("easy-sync-settings-modal")).toBe(false);
    const children = recordedChildren(modal.contentEl);
    expect(children.map((child) =>
      child.classList.contains("easy-sync-modal-form-section--form")
        ? "form"
        : child.classList.contains("easy-sync-modal-form-status")
          ? "status"
          : child.classList.contains("easy-sync-modal-form-section--actions")
            ? "actions"
            : "other")).toEqual(["form", "status", "actions"]);
    const actions = children.find((child) =>
      child.classList.contains("easy-sync-modal-form-section--actions"));
    const footer = recordedChildren(actions as RecordedEl)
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
