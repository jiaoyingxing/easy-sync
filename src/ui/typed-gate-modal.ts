/**
 * TypedGateModal — 要求用户逐字输入一段短语才放行的确认门槛。
 *
 * 抽自两处已经各自实现一遍的同形弹框（切云端 `CloudSwitchGateModal`、切单向
 * `SyncModeGateModal`）：形态＝一段说明＋一个手输项＋底栏，输入与提示短语
 * 逐字一致之前主按钮不可用。三处调用方只提供文案与短语，不各写一套结算。
 *
 * 门槛不降：逐字精确匹配（不 trim、不归一化），输入不符时按钮保持禁用且
 * 不弹报错句——「输入不符」由确认不可用表达（定稿键表无该提示句）。
 * Esc／点外部／右上角关闭＝取消，绝不返回 true。
 */
import { Setting, type App } from "obsidian";
import {
  addEasySyncFooterButton,
  bindModalKeyboardDismissal,
  createEasySyncModalFooter,
  EasySyncModal,
} from "./easy-sync-modal";
import type { I18nFn } from "./confirm-modal";

interface TypedGateViews {
  title: string;
  /** 正文之前额外的一句（如「这个云端还在测试阶段」），没有则省略。 */
  leadingWarning?: string;
  message: string;
  /** 手输项上方的一句提示，占位符 `phrase` 由本弹框注入。 */
  inputLabel: (phrase: string) => string;
  /** 必须逐字打出来的短语。 */
  phrase: string;
  confirmLabel: string;
  cancelLabel: string;
}

export class TypedGateModal extends EasySyncModal<boolean> {
  private confirmed = false;
  private keyboardDispose: (() => void) | null = null;

  constructor(
    app: App,
    private readonly views: TypedGateViews,
  ) {
    super(app);
  }

  /** 打开并等待：true＝逐字匹配后确认，false＝取消／关闭。 */
  awaitDecision(): Promise<boolean> {
    return this.awaitResult();
  }

  onOpen(): void {
    const { contentEl } = this;
    const views = this.views;
    contentEl.empty();
    this.titleEl.setText(views.title);
    if (views.leadingWarning) {
      contentEl.createEl("p", { text: views.leadingWarning });
    }
    contentEl.createEl("p", { text: views.message });

    let confirmBtn: ReturnType<typeof addEasySyncFooterButton> | null = null;
    new Setting(contentEl)
      .setName(views.inputLabel(views.phrase))
      .addText((text) => {
        text.onChange((value) => {
          confirmBtn?.setDisabled(value !== views.phrase);
        });
      });

    const footer = createEasySyncModalFooter(contentEl, { divided: true });
    addEasySyncFooterButton(footer, {
      label: views.cancelLabel,
      onClick: () => this.settle(false),
    });
    confirmBtn = addEasySyncFooterButton(footer, {
      label: views.confirmLabel,
      variant: "cta",
      onClick: () => {
        this.confirmed = true;
        this.settle(true);
      },
    });
    confirmBtn.setDisabled(true);

    this.keyboardDispose = bindModalKeyboardDismissal(this);
  }

  onClose(): void {
    this.keyboardDispose?.();
    this.keyboardDispose = null;
    this.contentEl.empty();
    // 直接关掉（Esc／点外部／右上角）＝取消。
    if (!this.confirmed) this.takePendingResolve()?.(false);
  }
}

/**
 * 按 i18n 键取一段门槛文案。门槛短语本身随语言变化（中文「新建仓库」／
 * 英文「Create repository」），所以提示句与短语必须成对取自同一语言。
 */
export function typedGateViews(
  t: I18nFn,
  keys: {
    title: string;
    /** 可选的正文前提示键。 */
    leadingWarning?: string;
    message: string;
    input: string;
    phrase: string;
    confirm: string;
    cancel: string;
  },
): TypedGateViews {
  const phrase = t(keys.phrase);
  return {
    title: t(keys.title),
    ...(keys.leadingWarning
      ? { leadingWarning: t(keys.leadingWarning) }
      : {}),
    message: t(keys.message),
    inputLabel: (value) => t(keys.input, { phrase: value }),
    phrase,
    confirmLabel: t(keys.confirm),
    cancelLabel: t(keys.cancel),
  };
}
