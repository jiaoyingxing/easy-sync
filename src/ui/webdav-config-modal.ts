/**
 * WebDAV 配置弹窗（C2）。
 *
 * 形状照 Resojot 服务商弹窗：标题＋四个字段＋底部「取消／保存」。没有说明段、
 * 没有字段解释、没有「测试连接」按钮——保存即测试（用户 2026-11-20 批注）。
 *
 * 交互合同：
 * - 保存：先校验坐标，再写凭据（SecretStorage），然后做一次连接测试；
 *   测试通过才落 `lastTest.ok`，失败写 `lastTest.ok=false` 并保持弹窗不关。
 *   进行中按钮走宿主 `mod-loading`（文字隐去＋转圈），弹窗内另有一行常驻
 *   状态文字「正在验证连接…」；失败原因也留在这行里（2026-11-28 用户要求
 *   「弹窗里直接写」，取代 2026-11-20「不写专门文字、原因只走 Notice」）。
 *   **保存回调返回 Promise 而不是 `void`**：宿主 `ButtonComponent.onClick`
 *   会用自己的加载态包住整个返回值；返回 `undefined` 会让类在下一个微任务
 *   就被摘掉（2026-11-28 真机反馈：按钮只剩不可点、没有转圈）。
 * - 取消／Esc／点外部：直接关闭，不保存任何输入（没有「即改即生效」）。
 * - 已保存密码时密码框留空＝保留旧密码；填了新密码＝轮换（先递增凭据版本，
 *   让旧测试结果立即失效，再写 SecretStorage）。
 *
 * 弹窗不直接碰 `main.ts` 的设置状态：所有落盘与测试都通过注入的
 * `submit` 回调，便于单测与后续接线复用同一份界面。
 */
import {
  Notice,
  Setting,
  requireApiVersion,
  type App,
  type TextComponent,
} from "obsidian";
import {
  addEasySyncFooterButton,
  bindModalKeyboardInset,
  bindModalKeyboardDismissal,
  createEasySyncModalFooter,
  EasySyncModal,
} from "./easy-sync-modal";
import {
  validateWebDavCoordinates,
  type WebDavCloudCoordinatesV1,
} from "../cloud/cloud-settings";

type I18nTranslate = (key: string, params?: Record<string, string | number>) => string;

/**
 * 首次配置时预填的根路径（用户 2026-11-23 拍板）。
 *
 * 不是界面文案而是**远端目录名**：它同时是 EasySync 认领这块远端的地址，
 * 所以刻意用产品名而非中文词——换语言不该让同步根改名。用户可清空或改写。
 */
const WEBDAV_DEFAULT_ROOT_PREFIX = "EasySync";

/** 提交结果：界面只关心「成功关闭／失败留窗并说原因」。 */
type WebDavConfigSubmitResult =
  | { readonly ok: true }
  | {
    readonly ok: false;
    /** 已本地化的一句话；界面放进常驻状态行，失败时弹窗不关闭。 */
    readonly message: string;
    /**
     * 可选：这句话属于「根路径」字段本身（例如这个文件夹已经被占用）。
     *
     * 给了它就挂到该行的宿主原生错误态（`Setting.setErrorMessage`，1.13.0
     * 起提供，调用处按该版本守卫）——标红那一行＋下方红字。状态行同时保留
     * 同一句话，即时可见。
     */
    readonly rootPrefixError?: string;
  };

/** 提交入参：用户在弹窗里填的原始值（未规范化）。 */
interface WebDavConfigDraft {
  readonly url: string;
  readonly username: string;
  readonly rootPrefix: string;
  /** 空串＝保留已保存的密码。 */
  readonly password: string;
}

interface WebDavConfigModalOptions {
  readonly app: App;
  readonly t: I18nTranslate;
  /** 已保存的坐标；没有则为空表单。 */
  readonly coordinates: WebDavCloudCoordinatesV1 | null;
  /** 本机是否已保存密码（只用于决定占位提示，不显示任何尾号）。 */
  readonly hasSavedPassword: boolean;
  /**
   * 保存并测试。实现方负责：校验通过后的凭据写入、连接测试与持久化；
   * 返回值只决定界面是关闭还是留窗。
   *
   * 第二个参数是**过程汇报口**：实现方在连接测试的不同阶段调用它，弹窗
   * 把状态行换成「正在验证连接（2/6）：测试条件写入…」这样的一句话。
   * 有了它，用户至少能看到还在动、还差几步，而不是一条不动的文字卡很久
   * （2026-11-29 用户反馈）。
   */
  readonly submit: (
    draft: WebDavConfigDraft,
    report: WebDavConfigProgressReporter,
  ) => Promise<WebDavConfigSubmitResult>;
}

/**
 * 提交期的过程汇报口。
 *
 * 只报**阶段**：连接测试进行到哪一步（阶段键由探针给，界面负责翻成人话）。
 * 「命中了已测过的配置」这件事也用一个阶段（`reuse:verify`）表达，不再单独
 * 开一个 kind——否则同一句话会被说两遍（2026-11-29 review 收敛）。
 */
export interface WebDavConfigProgressReporter {
  (update: { readonly kind: "stage"; readonly stage: string }): void;
}

export class WebDavConfigModal extends EasySyncModal<boolean> {
  private readonly options: WebDavConfigModalOptions;
  private urlField: TextComponent | null = null;
  private usernameField: TextComponent | null = null;
  private passwordField: TextComponent | null = null;
  private rootPrefixField: TextComponent | null = null;
  /** 根路径那一行的 Setting：宿主原生错误态挂在行上（标红＋下方红字）。 */
  private rootPrefixRow: Setting | null = null;
  private saveButton: HTMLButtonElement | null = null;
  private cancelButton: HTMLButtonElement | null = null;
  /** 提交期与失败原因的唯一常驻载体（2026-11-28 用户要求看得见）。 */
  private statusEl: HTMLDivElement | null = null;
  private submitting = false;

  constructor(options: WebDavConfigModalOptions) {
    super(options.app);
    this.options = options;
  }

  /** 打开并等待：true＝保存成功，false＝取消／关闭。 */
  openAndWait(): Promise<boolean> {
    return this.awaitResult();
  }

  onOpen(): void {
    const { contentEl } = this;
    const { t } = this.options;
    contentEl.empty();
    this.modalEl.addClass("easy-sync-webdav-config-modal");
    this.titleEl.setText(t("settings.webdav.config.title"));

    // 两段式骨架（照 Resojot 服务商弹窗）：表单段自己滚动，动作段是它的
    // **兄弟**、在滚动区外面。底栏绝不能放进滚动区再用 sticky 浮起来——
    // 键盘一弹底栏就盖住最后一行，字段还会从它底下滑过去（2026-11-21
    // 用户手机截图）。
    const formEl = contentEl.createDiv("easy-sync-webdav-config-form");

    // 裸 Setting 行直接铺在表单段：与宿主自家弹窗（删除确认／授权）同形，
    // 透明底＋行间细分线；不再包 SettingGroup（那会给整块铺底色）。
    const coordinates = this.options.coordinates;
    this.urlField = this.addTextRow(
      formEl,
      t("settings.webdav.url.name"),
      coordinates?.url ?? "",
      (input) => {
        input.type = "text";
        input.inputMode = "url";
        input.autocapitalize = "off";
        input.spellcheck = false;
      },
    );
    this.usernameField = this.addTextRow(
      formEl,
      t("settings.webdav.username.name"),
      coordinates?.username ?? "",
      (input) => {
        input.type = "text";
        input.autocapitalize = "off";
        input.spellcheck = false;
      },
    );
    this.passwordField = this.addTextRow(
      formEl,
      t("settings.webdav.password.name"),
      "",
      (input) => {
        input.type = "password";
        input.autocomplete = "off";
        input.spellcheck = false;
        input.autocapitalize = "off";
      },
      this.options.hasSavedPassword
        ? t("settings.webdav.password.keep")
        : undefined,
    );
    this.rootPrefixField = this.addTextRow(
      formEl,
      t("settings.webdav.rootPrefix.name"),
      // A6（用户 2026-11-23「可以默认一个目录吗？然后用户可以自己改。比如
      // 默认创建一个名为 EasySync 的目录？」）：**只在首次配置时**预填。
      // 已保存过的坐标一律原样带回——连「用户当初特意清空成集合根」也算数，
      // 用 `??` 而不是 `||` 就是为了区分「没有坐标」和「根路径是空串」。
      coordinates === null
        ? WEBDAV_DEFAULT_ROOT_PREFIX
        : coordinates.rootPrefix,
      (input) => {
        input.type = "text";
        input.autocapitalize = "off";
        input.spellcheck = false;
        // 用户一动手就撤掉上一次的错误态：红框是对这一份输入的判断，
        // 不是对上一次点击的记账。
        input.addEventListener("input", () => {
          this.setRootPrefixError(null);
        });
      },
      undefined,
      (row) => {
        this.rootPrefixRow = row;
      },
    );

    // 状态行：验证中与失败原因都留在这里，不再只靠会消失的 Notice。
    // 预留一行高度（styles.css 的 min-height），出现文字时卡片不跳。
    const statusEl = contentEl.createDiv("easy-sync-webdav-config-status");
    statusEl.setAttribute("aria-live", "polite");
    this.statusEl = statusEl;

    // 动作段在滚动区外面：它占自己的高度，卡片再矮也不会盖住字段。
    const actionsEl = contentEl.createDiv("easy-sync-webdav-config-actions");
    const footer = createEasySyncModalFooter(actionsEl);
    const cancel = addEasySyncFooterButton(footer, {
      label: t("settings.cloudConfig.cancel"),
      onClick: () => {
        if (this.submitting) return;
        this.settle(false);
      },
    });
    this.cancelButton = cancel.buttonEl;
    const save = addEasySyncFooterButton(footer, {
      label: t("settings.cloudConfig.save"),
      variant: "cta",
      // 必须把 Promise 交给宿主：`ButtonComponent.onClick` 自己会包一层
      // 「挂 `mod-loading` → await 返回值 → 摘掉」。回调返回 `undefined`
      // 时它在下一个微任务就摘类，整个连接测试期间只剩禁用、没有转圈
      // （2026-11-28 真机反馈；`setSubmitting` 的手动类只服务不包这层的
      // 老宿主）。
      onClick: () => this.handleSave(),
    });
    this.saveButton = save.buttonEl;

    // 焦点收回弹窗本体由基类 EasySyncModal.open() 统一处理（2026-12-01），
    // 这里不再重复调用。
    // 手机软键盘：按「聚焦字段实际被盖住多少」给表单滚动段补滚动余量。
    // 弹窗本身位置与尺寸始终不动（2026-11-22 用户要求）。
    this.keyboardInsetDispose = bindModalKeyboardInset(formEl);
    this.keyboardDispose = bindModalKeyboardDismissal(this);
  }

  onClose(): void {
    // Esc / backdrop / the window X close the modal without going through
    // `settle`; an awaiting `openAndWait()` must still resolve false instead of
    // hanging forever. `settle` nulls the resolver first, so a real save or
    // cancel choice cannot be overwritten here.
    this.takePendingResolve()?.(false);
    this.keyboardDispose?.();
    this.keyboardDispose = null;
    this.keyboardInsetDispose?.();
    this.keyboardInsetDispose = null;
    this.statusEl = null;
    this.contentEl.empty();
  }

  private keyboardDispose: (() => void) | null = null;
  private keyboardInsetDispose: (() => void) | null = null;

  private addTextRow(
    container: HTMLElement,
    name: string,
    value: string,
    configure: (input: HTMLInputElement) => void,
    placeholder?: string,
    /** 拿到这一行的 （宿主错误态只能用行对象设置）。 */
    captureRow?: (row: Setting) => void,
  ): TextComponent {
    let created: TextComponent | null = null;
    const row = new Setting(container);
    captureRow?.(row);
    row
      .setName(name)
      .addText((text) => {
        created = text;
        configure(text.inputEl);
        if (placeholder) text.setPlaceholder(placeholder);
        text.setValue(value);
        // 提交时才读取；输入过程不落盘、不校验。
        text.onChange(() => undefined);
      });
    return created as unknown as TextComponent;
  }

  /** 保存：校验 → 提交 → 成功关闭／失败留窗并说原因。 */
  private async handleSave(): Promise<void> {
    if (this.submitting) return;
    const { t, submit } = this.options;
    const draft: WebDavConfigDraft = {
      url: this.urlField?.getValue?.() ?? "",
      username: this.usernameField?.getValue?.() ?? "",
      rootPrefix: this.rootPrefixField?.getValue?.() ?? "",
      password: this.passwordField?.getValue?.() ?? "",
    };
    // 上一次的错误态属于上一次的输入，这次点击重新判断。
    this.setRootPrefixError(null);
    const requiredProblem = this.validateDraft(draft);
    if (requiredProblem) {
      this.setStatus(requiredProblem, true);
      return;
    }

    this.setStatus(t("settings.webdav.config.testing"), false);
    this.setSubmitting(true);
    // 阶段汇报口：只改状态行，不碰按钮与表单（它们同步禁用在上面那次调用）。
    const report: WebDavConfigProgressReporter = (update) => {
      if (!this.submitting) return;
      const key = `settings.webdav.config.stage.${update.stage}`;
      const line = t(key);
      // 缺翻译时 `t` 会回退成 key 原文；那种情况下宁可显示通用那句，
      // 也不要把 `settings.webdav.config.stage.xxx` 这种内部标识甩给用户。
      this.setStatus(
        line === key ? t("settings.webdav.config.testing") : line,
        false,
      );
    };
    try {
      const result = await submit(draft, report);
      if (result.ok) {
        this.setStatus("", false);
        new Notice(t("settings.cloudConfig.saved"), 4000);
        this.settle(true);
        return;
      }
      if (result.rootPrefixError) {
        // 这个文件夹的问题挂在该字段上：标红那一行＋下方红字（用户 2026-11-23
        // 说这个机制「非常好，可以作为 UI 储备」）。宿主原生能力，不新增样式。
        this.setRootPrefixError(result.rootPrefixError);
      }
      // 失败：配置不落盘、弹窗保持原状。原因留在常驻状态行里，不再只靠
      // 会消失的 Notice（2026-11-28 用户要求把结果写进弹窗）。
      this.setStatus(result.message, true);
    } catch {
      this.setStatus(t("settings.cloudConfig.saveFailed"), true);
    } finally {
      this.setSubmitting(false);
    }
  }

  private setRootPrefixError(message: string | null): void {
    // 商店 no-unsupported-api 只认可包住调用的正向守卫；改回早退会让静态
    // Error 复发。1.13 以下的宿主不会走到 setErrorMessage。
    if (requireApiVersion("1.13.0")) {
      this.rootPrefixRow?.setErrorMessage(message);
    }
  }

  /** 状态行是提交期与失败原因的唯一常驻载体；空串＝清空。 */
  private setStatus(text: string, isError: boolean): void {
    if (!this.statusEl) return;
    this.statusEl.setText(text);
    this.statusEl.toggleClass("is-error", isError);
  }

  /** 本地前置校验：不完整或不合法就不提交、不发请求。 */
  private validateDraft(draft: WebDavConfigDraft): string | null {
    const { t } = this.options;
    const validated = validateWebDavCoordinates({
      url: draft.url,
      username: draft.username,
      rootPrefix: draft.rootPrefix,
    });
    if (validated.error === "urlInvalid") return t("settings.cloudConfig.urlInvalid");
    if (validated.error === "usernameInvalid") {
      return t("settings.cloudConfig.usernameInvalid");
    }
    if (validated.error === "rootPrefixInvalid") {
      return t("settings.cloudConfig.rootPrefixInvalid");
    }
    const needsPassword = draft.password.trim().length > 0
      || !this.options.hasSavedPassword;
    if (needsPassword && draft.password.length === 0) {
      return t("settings.cloudConfig.passwordRequired");
    }
    return null;
  }

  /**
   * 提交期间：整个表单与两个按钮都不可用，保存按钮挂宿主 `mod-loading`
   * （文字隐去＋居中转圈）。不改按钮文字——用户批注明确不要专门文案。
   */
  private setSubmitting(submitting: boolean): void {
    this.submitting = submitting;
    for (const field of [
      this.urlField,
      this.usernameField,
      this.passwordField,
      this.rootPrefixField,
    ]) {
      if (field) field.inputEl.disabled = submitting;
    }
    if (this.cancelButton) this.cancelButton.disabled = submitting;
    if (this.saveButton) {
      this.saveButton.disabled = submitting;
      this.saveButton.toggleClass("mod-loading", submitting);
    }
  }
}
