/**
 * Obsidian API mock for unit testing: the sync runtime surface plus the modal,
 * settings-component and DOM stubs the UI tests need. Not a minimal mock — the
 * original sync-only description is obsolete.
 */

import { vi } from "vitest";

// Vault mock — returned by app.vault
export interface Vault {
  adapter: DataAdapter;
  getFiles(): TFile[];
  getAllLoadedFiles?(): TAbstractFile[];
  getName(): string;
}

// Minimal DataAdapter
export interface DataAdapter {
  read(path: string): Promise<string>;
  readBinary(path: string): Promise<ArrayBuffer>;
  writeBinary(path: string, data: ArrayBuffer): Promise<void>;
  appendBinary(path: string, data: ArrayBuffer): Promise<void>;
  remove(path: string): Promise<void>;
  mkdir(path: string): Promise<void>;
  rename(path: string, newPath: string): Promise<void>;
  exists(path: string, sensitive?: boolean): Promise<boolean>;
  stat(path: string): Promise<FileStats | null>;
}

export class TAbstractFile {
  path: string;

  constructor(path = "") {
    this.path = path;
  }
}

// Minimal TFile / TFolder
export class TFile extends TAbstractFile {}

export class TFolder extends TAbstractFile {}

// FileStats
export interface FileStats {
  size: number;
  mtime?: number;
}

// Platform — static platform detection (desktop defaults for tests)
export const Platform = {
  isMobile: false,
  isDesktop: true,
  isDesktopApp: true,
  isMobileApp: false,
  isTablet: false,
};

// getLanguage — Obsidian's UI language (tests override per case; "" = unavailable)
export const getLanguage = vi.fn((): string => "");

// FileSystemAdapter — desktop vault adapter with an inspectable base path
export class FileSystemAdapter {
  constructor(private readonly mockBasePath = "") {}
  getBasePath(): string {
    return this.mockBasePath;
  }
}

export const apiVersion = "1.13.4";
export const requireApiVersion = vi.fn((_version: string) => true);

// Notice — constructor shows a notification
export class Notice {
  /** Every notice created in this test process; tests that assert feedback
   *  reset it before/after. */
  static created: Array<{
    message: string | DocumentFragment;
    duration?: number;
    messageClasses: string[];
  }> = [];
  readonly messageClasses: string[] = [];
  noticeEl = {
    classList: {
      add: (...tokens: string[]) => { this.messageClasses.push(...tokens); },
      remove: (..._tokens: string[]) => undefined,
    },
  } as unknown as HTMLElement;
  messageEl = this.noticeEl;
  hidden = false;

  constructor(message: string | DocumentFragment, duration?: number) {
    Notice.created.push({ message, duration, messageClasses: this.messageClasses });
  }
  setMessage(_message: string | DocumentFragment): this { return this; }
  hide(): void { this.hidden = true; }
}

export class ProgressBarComponent {
  static instances: ProgressBarComponent[] = [];
  private value = 0;

  constructor(readonly containerEl: HTMLElement) {
    ProgressBarComponent.instances.push(this);
  }

  getValue(): number { return this.value; }
  setValue(value: number): this {
    this.value = value;
    return this;
  }
}

/** Minimal DOM element stub for UI unit tests (no jsdom installed).
 *  Supports the handful of DOM operations EasySync modal code uses. */
export function createMockElement(): HTMLElement {
  const classTokens = new Set<string>();
  const element: Record<string, unknown> = {
    classList: {
      add: (...tokens: string[]) => {
        for (const token of tokens) classTokens.add(token);
      },
      remove: (...tokens: string[]) => {
        for (const token of tokens) classTokens.delete(token);
      },
      contains: (token: string) => classTokens.has(token),
    },
    children: [] as unknown[],
    dataset: {} as Record<string, string>,
    innerHTML: "",
    textContent: "",
    // Last click handler registered via `addEventListener("click", …)`. Modal
    // suites drive a control by calling it; see the note there.
    __click: undefined as ((event?: unknown) => void) | undefined,
    style: {} as Record<string, string>,
  };
  element.empty = () => {
    element.innerHTML = "";
    element.children = [];
    return element;
  };
  // Focus/blur are no-ops: the stub never participates in real focus flow,
  // but keepModalFocusOnBody calls focus() in a microtask after onOpen.
  element.focus = () => undefined;
  element.blur = () => undefined;
  // Element-level class helpers share the classList token set, mirroring the
  // real DOM (Obsidian's addClass writes through to classList).
  element.addClass = (...tokens: string[]) => {
    for (const token of tokens) classTokens.add(token);
    return element;
  };
  element.removeClass = (...tokens: string[]) => {
    for (const token of tokens) classTokens.delete(token);
    return element;
  };
  element.toggleClass = (token: string, on?: boolean) => {
    if (on === undefined ? !classTokens.has(token) : on) classTokens.add(token);
    else classTokens.delete(token);
    return element;
  };
    const attributes = new Map<string, string>();
    element.setAttribute = (name: string, value: string) => {
      attributes.set(name, String(value));
      return element;
    };
    element.getAttribute = (name: string) => attributes.get(name) ?? null;
    element.removeAttribute = (name: string) => {
      attributes.delete(name);
      return element;
    };
    // Real setText writes through to the text, mirroring the DOM so tests
    // can assert readout text.
    element.setText = (value: string | DocumentFragment) => {
      if (typeof value === "string") element.textContent = value;
      return element;
    };
    element.createDiv = () => createMockElement();
    // Real createSpan accepts a class string or a DomElementInfo; record
    // both so tests can assert the created span's class and text.
    element.createSpan = (fields?: string | { cls?: string; text?: string }) => {
      const span = createMockElement();
      const cls = typeof fields === "string" ? fields : fields?.cls;
      if (cls) {
        for (const token of cls.split(" ")) span.classList.add(token);
      }
      const text = typeof fields === "string" ? undefined : fields?.text;
      if (text !== undefined) span.setText(text);
      return span;
    };
  element.createEl = () => createMockElement();
  element.appendChild = (_child: unknown) => element;
  element.closest = () => null;
  element.querySelector = () => null;
  element.querySelectorAll = () => [] as unknown[];
  // Real elements accept listeners; the stub records them so tests can drive
  // a handler directly. Without this, a modal that builds a clickable control
  // in `onOpen` could not be opened at all in tests — and since the Modal stub
  // now runs `onOpen()` (as the host does), that gap became reachable.
  //
  // `__click` mirrors the single-handler shorthand the modal tests use to
  // drive a row/button. It is written here rather than in each test file
  // because several suites install a private `ensureListeners` shim that only
  // fires when `addEventListener` is *missing* — now that the stub provides
  // one, those shims go quiet and every click-driven case would silently stop
  // exercising the handler.
  element.listeners = [] as Array<{
    type: string;
    fn: (event: unknown) => void;
    capture: boolean;
  }>;
  element.addEventListener = (
    type: string,
    fn: (event: unknown) => void,
    capture?: boolean | AddEventListenerOptions,
  ) => {
    (element.listeners as Array<{ type: string; fn: (event: unknown) => void; capture: boolean }>)
      .push({ type, fn, capture: capture === true });
    // A suite may already have installed its own `__click` (the WebDAV config
    // tests wrap `ButtonComponent.onClick` to record the instance and forward
    // the handler's promise). Overwriting it here would silently replace a
    // helper that returns a value with one that does not, which is precisely
    // the contract those tests pin.
    if (type === "click" && element.__click === undefined) {
      element.__click = fn;
    }
  };
  element.removeEventListener = () => undefined;
  // 官方动态样式口子（obsidianmd/no-static-styles-assignment 指向它）。
  element.setCssProps = (props: Record<string, string>) => {
    Object.assign(element.style as Record<string, string>, props);
  };
  element.isConnected = false;
  return element as unknown as HTMLElement;
}

export class Modal {
  contentEl: HTMLElement = createMockElement();
  containerEl: HTMLElement = createMockElement();
  modalEl: HTMLElement = createMockElement();
  // 官方标题槽：找回弹框把手机端返回键（官方锚点）挂在这里。
  titleEl: HTMLElement = createMockElement();

  constructor(_app?: App) {}
  setTitle(_title: string): void {}
  /**
   * The host runs `onOpen()` as part of `open()` — that is the whole point of
   * the hook, and code that reads state set up in `onOpen` (the base class's
   * `keepBodyFocusOnOpen` flag) depends on the ordering. An empty stub hid a
   * real ordering bug in the tests, so mirror the host: open, then let the
   * subclass build its body.
   */
  open(): void {
    this.onOpen();
  }
  close(): void {
    this.onClose();
  }
  onOpen(): void {}
  onClose(): void {}
}

export abstract class FuzzySuggestModal<T> extends Modal {
  abstract getItems(): T[];
  abstract getItemText(item: T): string;
  abstract onChooseItem(item: T, evt: MouseEvent | KeyboardEvent): void;
  setPlaceholder(_placeholder: string): this { return this; }
  setInstructions(_instructions: Array<{ command: string; purpose: string }>): this { return this; }
}

/**
 * Markdown rendering stubs for the sidebar's inline update-notes block.
 * The real renderer needs the Obsidian app/DOM; unit tests only need the
 * named exports to exist so modules importing `sync-view` / `main` load.
 */
export class Component {
  load(): void {}
  unload(): void {}
}

export class MarkdownRenderChild extends Component {
  readonly containerEl: HTMLElement;

  constructor(containerEl: HTMLElement) {
    super();
    this.containerEl = containerEl;
  }
}

export const MarkdownRenderer = {
  render: vi.fn(
    async (
      _app: unknown,
      markdown: string,
      el: HTMLElement,
    ): Promise<void> => {
      el.textContent = markdown;
    },
  ),
};

// requestUrl — used by OneDrive client
export interface RequestUrlResponse {
  status: number;
  headers: Record<string, string>;
  json?: unknown;
  text?: string;
  arrayBuffer?: ArrayBuffer;
}

export function requestUrl(_opts: {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | ArrayBuffer;
  contentType?: string;
}): Promise<RequestUrlResponse> {
  return Promise.resolve({
    status: 200,
    headers: {},
    json: null,
  });
}

export const activeWindow = {
  setTimeout: (handler: () => unknown, timeout?: number) =>
    setTimeout(handler, timeout) as unknown as number,
  clearTimeout: (handle: number) => {
    clearTimeout(handle);
  },
  setInterval: (handler: () => unknown, timeout?: number) =>
    setInterval(handler, timeout) as unknown as number,
  clearInterval: (handle: number) => {
    clearInterval(handle);
  },
  requestAnimationFrame: (callback: FrameRequestCallback) =>
    setTimeout(() => callback(Date.now()), 16) as unknown as number,
  cancelAnimationFrame: (handle: number) => {
    clearTimeout(handle);
  },
} as unknown as Window;

if (typeof (globalThis as { window?: Window }).window === "undefined") {
  (globalThis as { window?: Window }).window = activeWindow;
}

// Plugin base class
export class Plugin {
  app: App;
  manifest: { id: string; dir?: string };

  constructor(app?: App, manifest?: { id: string; dir?: string }) {
    this.app = app ?? {
      vault: {
        adapter: {} as DataAdapter,
        getFiles: () => [],
        getName: () => "testVault",
      },
      workspace: {
        getLeavesOfType: () => [],
        getLeftLeaf: () => null,
        revealLeaf: () => undefined,
      } as unknown as Workspace,
    };
    this.manifest = manifest ?? { id: "easy-sync", dir: ".obsidian/plugins/easy-sync" };
  }

  loadData(): Promise<unknown> {
    return Promise.resolve({});
  }

  saveData(_data: unknown): Promise<void> {
    return Promise.resolve();
  }

  addRibbonIcon(_icon: string, _title: string, _callback: () => void): HTMLElement {
    return document.createElement("div");
  }

  addStatusBarItem(): HTMLElement {
    return document.createElement("div");
  }

  addCommand(_command: unknown): void {}

  addSettingTab(_tab: unknown): void {}

  registerView(_type: string, _creator: (leaf: WorkspaceLeaf) => unknown): void {}

  registerEvent(_eventRef: unknown): void {}

  registerDomEvent(
    _el: unknown,
    _type: string,
    _callback: unknown,
    _options?: unknown,
  ): void {}

  registerObsidianProtocolHandler(_action: string, _handler: (params: unknown) => void): void {}
}

export class PluginSettingTab {
  containerEl: HTMLElement = createMockElement();

  constructor(public app: App, public plugin: Plugin) {}

  display(): void {}
  hide(): void {}
}

/**
 * Attach the Obsidian-style element helpers that production code calls on
 * HTMLElement (addClass / toggleClass / …) onto a real DOM node, when the test
 * environment provides one. The Node test environment has no DOM; there the
 * callers fall back to the bare element stub below. Existing helper
 * implementations (real Obsidian host) are left untouched.
 */
function augmentRealElement(el: HTMLElement): HTMLElement {
  const extended = el as HTMLElement & Record<string, unknown>;
  if (typeof extended.classList !== "object" || extended.classList === null) {
    const tokens = new Set<string>();
    extended.classList = {
      add: (...added: string[]) => {
        for (const token of added) tokens.add(token);
      },
      remove: (...removed: string[]) => {
        for (const token of removed) tokens.delete(token);
      },
      contains: (token: string) => tokens.has(token),
    } as unknown as DOMTokenList;
  }
  const classList = extended.classList as unknown as {
    add: (...tokens: string[]) => void;
  };
  if (typeof extended.addClass !== "function") {
    extended.addClass = (...tokens: string[]) => {
      classList.add(...tokens);
      return el;
    };
  }
  if (typeof extended.removeClass !== "function") {
    extended.removeClass = (...tokens: string[]) => {
      el.classList.remove(...tokens);
      return el;
    };
  }
  if (typeof extended.toggleClass !== "function") {
    extended.toggleClass = (token: string, force?: boolean) => {
      const tokens = extended.classList as unknown as {
        contains(token: string): boolean;
        add(...tokens: string[]): void;
        remove(...tokens: string[]): void;
      };
      const on = force === undefined ? !tokens.contains(token) : force;
      if (on) tokens.add(token);
      else tokens.remove(token);
      return el;
    };
  }
  if (typeof extended.setText !== "function") {
    extended.setText = (text: string | DocumentFragment) => {
      el.textContent = text as string;
      return el;
    };
  }
  if (typeof extended.getText !== "function") {
    extended.getText = () => el.textContent ?? "";
  }
  if (typeof extended.createDiv !== "function") {
    extended.createDiv = (cls?: string) => {
      const child = document.createElement("div");
      if (cls) child.className = cls;
      el.appendChild(child);
      return child;
    };
  }
  if (typeof extended.createSpan !== "function") {
    extended.createSpan = (cls?: string) => {
      const child = document.createElement("span");
      if (cls) child.className = cls;
      el.appendChild(child);
      return child;
    };
  }
  if (typeof extended.createEl !== "function") {
    extended.createEl = (
      tag: keyof HTMLElementTagNameMap,
      fields?: { cls?: string; text?: string },
    ) => {
      const child = document.createElement(tag);
      if (fields?.cls) child.className = fields.cls;
      if (fields?.text !== undefined) child.textContent = fields.text;
      el.appendChild(child);
      return child;
    };
  }
  return el;
}

/**
 * Renders a `<button>` through the container's own createEl, mirroring the
 * host's ButtonComponent: modal tests read the real classList of footer
 * buttons, and the recording wrappers tests install on contentEl.createEl
 * keep structure assertions working. A plain-DOM fallback covers containers
 * without createEl.
 */
export class ButtonComponent {
  buttonEl: HTMLButtonElement;

  constructor(containerEl?: HTMLElement) {
    const candidate = containerEl as unknown as
      | { createEl?: (tag: string) => HTMLElement; appendChild?: (c: unknown) => unknown }
      | undefined;
    let button: HTMLElement;
    if (typeof candidate?.createEl === "function") {
      button = augmentRealElement(candidate.createEl("button"));
    } else if (typeof document !== "undefined") {
      button = augmentRealElement(document.createElement("button"));
      candidate?.appendChild?.(button);
    } else {
      // No DOM in this test environment: fall back to the bare element stub.
      button = createMockElement();
      candidate?.appendChild?.(button);
    }
    this.buttonEl = button as HTMLButtonElement;
  }

  setButtonText(text: string): this {
    this.buttonEl.textContent = text;
    return this;
  }

  setClass(cls: string): this {
    this.buttonEl.classList.add(...cls.split(/\s+/).filter(Boolean));
    return this;
  }

  setIcon(_icon: string): this { return this; }
  setTooltip(_tooltip: string): this { return this; }
  setDisabled(disabled: boolean): this {
    this.buttonEl.disabled = disabled;
    return this;
  }
  setWarning(): this {
    this.buttonEl.classList.add("mod-warning");
    return this;
  }
  // NOTE: `setDestructive` exists on Obsidian 1.13.0+ hosts; minAppVersion
  // is 1.13.4, so production may rely on it unconditionally. Production
  // code must still go through `applyDestructiveButton`
  // (src/ui/destructive-button.ts) rather than calling
  // `button.setDestructive()` directly, so the destructive style stays in
  // one place.
  setDestructive(): this {
    this.buttonEl.classList.add("mod-warning");
    return this;
  }
  setCta(): this {
    this.buttonEl.classList.add("mod-cta");
    return this;
  }
  onClick(callback: () => void | Promise<void>): this {
    const el = this.buttonEl as unknown as {
      addEventListener?: (type: string, cb: () => void) => void;
    };
    el.addEventListener?.("click", () => {
      void callback();
    });
    return this;
  }
}

export class ToggleComponent {
  static instances: ToggleComponent[] = [];
  value = false;
  disabled = false;
  toggleEl = createMockElement();
  private onChangeCallback: ((value: boolean) => void | Promise<void>) | null = null;

  constructor(_containerEl: HTMLElement) {
    ToggleComponent.instances.push(this);
  }
  setValue(value: boolean): this {
    this.value = value;
    return this;
  }
  setDisabled(disabled: boolean): this {
    this.disabled = disabled;
    return this;
  }
  onChange(callback: (value: boolean) => void | Promise<void>): this {
    this.onChangeCallback = callback;
    return this;
  }
  /** Test helper: invoke the registered onChange callback. */
  triggerChange(value: boolean): void | Promise<void> {
    if (!this.onChangeCallback) {
      throw new Error("ToggleComponent.onChange was never registered");
    }
    return this.onChangeCallback(value);
  }
}

export class ExtraButtonComponent {
  extraSettingsEl: HTMLElement = createMockElement();

  constructor(_containerEl: HTMLElement) {}
  setIcon(_icon: string): this { return this; }
  setTooltip(_tooltip: string): this { return this; }
  onClick(_callback: () => void | Promise<void>): this { return this; }
}

/** Element shape behind the mock sliderEl, mirroring a real range input. */
interface MockSliderElement {
  closest: (selector: string) => HTMLElement | null;
  min: string;
  max: string;
  valueAsNumber: number;
  parentElement: HTMLElement;
  before: (el: HTMLElement) => void;
  addEventListener: (type: string, callback: (event?: unknown) => void) => void;
  style: { setProperty: (name: string, value: string) => void };
  __fire: (type: string) => void;
  __cssProps: Record<string, string>;
}

export class SliderComponent {
  static instances: SliderComponent[] = [];
  /** Test hook: pre-create a host-style `.slider-value` readout (1.13+). */
  static simulateHostValueReadout = false;
  sliderEl: HTMLInputElement;
  private mockEl: MockSliderElement;
  private onChangeCallback: ((value: number) => void | Promise<void>) | null = null;
  value = 0;

  constructor(_containerEl: HTMLElement) {
    const listeners: Record<string, (event?: unknown) => void> = {};
    const cssProps: Record<string, string> = {};
    // The control container starts with the input as its only child — the
    // old-host shape, where SliderComponent ships no value readout. With
    // simulateHostValueReadout the container also gets a host-style element
    // ahead of the input and a querySelector that finds it, mirroring 1.13+.
    const parent = createMockElement();
    const mockEl: MockSliderElement = {
      closest: (_selector: string): HTMLElement | null => null,
      min: "0",
      max: "100",
      valueAsNumber: 0,
      parentElement: parent as unknown as HTMLElement,
      before: (el: HTMLElement) => {
        const children = parent.children as unknown[];
        const index = children.indexOf(mockEl as unknown as HTMLElement);
        children.splice(index === -1 ? children.length : index, 0, el);
      },
      addEventListener: (type: string, callback: (event?: unknown) => void) => {
        listeners[type] = callback;
      },
      style: {
        setProperty: (name: string, value: string) => {
          cssProps[name] = value;
        },
      },
      // Test hook: dispatch a recorded DOM listener (e.g. input).
      __fire: (type: string) => listeners[type]?.(),
      __cssProps: cssProps,
    };
    (parent.children as unknown[]).push(mockEl as unknown as HTMLElement);
    if (SliderComponent.simulateHostValueReadout) {
      const hostEl = createMockElement();
      hostEl.addClass("slider-value");
      mockEl.before(hostEl as unknown as HTMLElement);
      (parent as unknown as {
        querySelector: (selector: string) => HTMLElement | null;
      }).querySelector = (selector: string) =>
        selector.includes("slider-value")
          ? (parent.children[0] as HTMLElement)
          : null;
    }
    this.mockEl = mockEl;
    this.sliderEl = this.mockEl as unknown as HTMLInputElement;
    SliderComponent.instances.push(this);
  }
  setLimits(min: number, max: number, _step: number): this {
    // The slider fill paint reads min/max off the element; keep them in sync.
    this.mockEl.min = String(min);
    this.mockEl.max = String(max);
    return this;
  }
  setValue(value: number): this {
    this.value = value;
    this.mockEl.valueAsNumber = value;
    return this;
  }
  setDisabled(_disabled: boolean): this { return this; }
  onChange(callback: (value: number) => void | Promise<void>): this {
    this.onChangeCallback = callback;
    return this;
  }
  /** Test helper: invoke the registered onChange callback. */
  triggerChange(value: number): void | Promise<void> {
    if (!this.onChangeCallback) {
      throw new Error("SliderComponent.onChange was never registered");
    }
    return this.onChangeCallback(value);
  }
  /** Test helper: read a recorded inline CSS custom property ("" when unset). */
  getInlineCssProp(name: string): string {
    return this.mockEl.__cssProps[name] ?? "";
  }
  /** Test helper: simulate an input event (drag), optionally moving the value. */
  fireInput(value?: number): void {
    if (value !== undefined) {
      this.mockEl.valueAsNumber = value;
    }
    this.mockEl.__fire("input");
  }
}

export class TextComponent {
  static instances: TextComponent[] = [];
  inputEl: HTMLInputElement;
  private onChangeCallback: ((value: string) => void | Promise<void>) | null = null;
  value = "";

  constructor(_containerEl: HTMLElement) {
    const listeners: Record<string, (event?: unknown) => void> = {};
    this.inputEl = {
      hidden: false,
      inputMode: "",
      focus: () => {},
      setAttribute: () => {},
      addEventListener: (type: string, callback: (event?: unknown) => void) => {
        listeners[type] = callback;
      },
      // Test hook: dispatch a recorded DOM listener (e.g. blur).
      __fire: (type: string) => listeners[type]?.(),
    } as unknown as HTMLInputElement;
    (this.inputEl as unknown as Record<string, unknown>).__listeners = listeners;
    TextComponent.instances.push(this);
  }
  setPlaceholder(_placeholder: string): this { return this; }
  setValue(value: string): this {
    this.value = value;
    return this;
  }
  getValue(): string { return this.value; }
  onChange(callback: (value: string) => void | Promise<void>): this {
    this.onChangeCallback = callback;
    return this;
  }
  async triggerChange(value: string): Promise<void> {
    this.value = value;
    await this.onChangeCallback?.(value);
  }
}

export class TextAreaComponent {
  static instances: TextAreaComponent[] = [];
  inputEl: HTMLTextAreaElement;
  private onChangeCallback: ((value: string) => void | Promise<void>) | null = null;
  value = "";

  constructor(_containerEl: HTMLElement) {
    const listeners: Record<string, (event?: unknown) => void> = {};
    this.inputEl = {
      rows: 2,
      disabled: false,
      focus: () => {},
      setAttribute: () => {},
      addEventListener: (type: string, callback: (event?: unknown) => void) => {
        listeners[type] = callback;
      },
      __fire: (type: string) => listeners[type]?.(),
    } as unknown as HTMLTextAreaElement;
    TextAreaComponent.instances.push(this);
  }
  setPlaceholder(_placeholder: string): this { return this; }
  setValue(value: string): this {
    this.value = value;
    return this;
  }
  getValue(): string { return this.value; }
  setDisabled(disabled: boolean): this {
    this.inputEl.disabled = disabled;
    return this;
  }
  onChange(callback: (value: string) => void | Promise<void>): this {
    this.onChangeCallback = callback;
    return this;
  }
  onChanged(): void {
    void this.onChangeCallback?.(this.value);
  }
  /** Test helper: invoke the registered onChange callback. */
  async triggerChange(value: string): Promise<void> {
    this.value = value;
    await this.onChangeCallback?.(value);
  }
}

export class DropdownComponent {
  static instances: DropdownComponent[] = [];
  selectEl = {
    closest: (_selector: string): HTMLElement | null => null,
  } as unknown as HTMLSelectElement;
  private onChangeCallback: ((value: string) => void | Promise<void>) | null = null;
  value = "";

  constructor(_containerEl: HTMLElement) {
    DropdownComponent.instances.push(this);
  }
  addOption(_value: string, _display: string): this { return this; }
  addOptions(_options: Record<string, string>): this { return this; }
  setValue(value: string): this {
    this.value = value;
    return this;
  }
  setDisabled(_disabled: boolean): this { return this; }
  onChange(callback: (value: string) => void | Promise<void>): this {
    this.onChangeCallback = callback;
    return this;
  }
  async triggerChange(value: string): Promise<void> {
    this.value = value;
    await this.onChangeCallback?.(value);
  }
}

/** Search box used by the recovery modal's list pane (host renders the input
 *  inside the component's own container). */
export class SearchComponent {
  static instances: SearchComponent[] = [];
  inputEl: HTMLInputElement;
  value = "";
  private onChangeCallback: ((value: string) => void | Promise<void>) | null = null;

  constructor(readonly containerEl: HTMLElement) {
    this.inputEl = {
      id: "",
      setAttribute: () => {},
      addEventListener: () => {},
      // Test hook: the recovery modal focuses the search box on desktop open.
      focus: vi.fn(),
    } as unknown as HTMLInputElement;
    SearchComponent.instances.push(this);
  }
  setPlaceholder(_placeholder: string): this { return this; }
  setValue(value: string): this {
    this.value = value;
    return this;
  }
  getValue(): string { return this.value; }
  onChange(callback: (value: string) => void | Promise<void>): this {
    this.onChangeCallback = callback;
    return this;
  }
  /** Test helper: invoke the registered onChange callback. */
  async triggerChange(value: string): Promise<void> {
    this.value = value;
    await this.onChangeCallback?.(value);
  }
}

export class Setting {
  static instances: Setting[] = [];
  name: string | null = null;
  desc: string | null = null;
  descEl: HTMLElement = createMockElement();
  nameEl: HTMLElement = createMockElement();
  infoEl: HTMLElement = createMockElement();
  controlEl: HTMLElement = createMockElement();
  settingEl: HTMLElement = createMockElement();

  constructor(_containerEl: HTMLElement) {
    Setting.instances.push(this);
  }
  setName(name: string): this {
    this.name = name;
    return this;
  }
  setDesc(desc: string | DocumentFragment): this {
    this.desc = typeof desc === "string" ? desc : desc.textContent ?? "";
    return this;
  }
  /** 宿主 1.13.0 起的字段级错误态：标红该行并在下方显示红字。 */
  errorEl: HTMLElement | null = null;
  setErrorMessage(message: string | null): this {
    this.errorEl = message === null ? null : createMockElement();
    return this;
  }
  setClass(_cls: string): this { return this; }
  addButton(callback: (component: ButtonComponent) => void): this {
    callback(new ButtonComponent({} as HTMLElement));
    return this;
  }
  addExtraButton(callback: (component: ExtraButtonComponent) => void): this {
    callback(new ExtraButtonComponent({} as HTMLElement));
    return this;
  }
  addToggle(callback: (component: ToggleComponent) => void): this {
    callback(new ToggleComponent({} as HTMLElement));
    return this;
  }
  addText(callback: (component: TextComponent) => void): this {
    callback(new TextComponent({} as HTMLElement));
    return this;
  }
  addTextArea(callback: (component: TextAreaComponent) => void): this {
    callback(new TextAreaComponent({} as HTMLElement));
    return this;
  }
  addSlider(callback: (component: SliderComponent) => void): this {
    callback(new SliderComponent({} as HTMLElement));
    return this;
  }
  addDropdown(callback: (component: DropdownComponent) => void): this {
    callback(new DropdownComponent({} as HTMLElement));
    return this;
  }
}

export class SettingGroup {
  static instances: SettingGroup[] = [];
  heading: string | null = null;
  classes: string[] = [];
  settings: Setting[] = [];

  constructor(public containerEl: HTMLElement) {
    SettingGroup.instances.push(this);
  }
  setHeading(text: string): this {
    this.heading = text;
    return this;
  }
  addClass(...classes: string[]): this {
    this.classes.push(...classes.flatMap((value) => value.split(/\s+/).filter(Boolean)));
    return this;
  }
  addSetting(callback: (setting: Setting) => void): this {
    const setting = new Setting(this.containerEl);
    this.settings.push(setting);
    callback(setting);
    return this;
  }
}

export interface App {
  vault: Vault;
  workspace: Workspace;
}

export interface Workspace {
  getLeavesOfType(_type: string): unknown[];
  getLeftLeaf?(_split: boolean): WorkspaceLeaf | null;
  revealLeaf?(_leaf: WorkspaceLeaf): void;
}

export class WorkspaceLeaf {}

export class ItemView {
  contentEl: HTMLElement = document.createElement("div");

  constructor(_leaf: WorkspaceLeaf) {}
}

export function setIcon(_el: HTMLElement, _icon: string): void {}

/** Registers a custom glyph id; the real host exposes this since 1.0. */
export const registeredIcons = new Map<string, string>();
export function addIcon(iconId: string, svgContent: string): void {
  registeredIcons.set(iconId, svgContent);
}

/**
 * The host's icon inventory. The mock starts empty, which models a host that
 * ships no Lucide glyphs at all — the state that exercises the fallback path.
 * Tests that need "the host has this icon" push the id in.
 */
export function getIconIds(): string[] {
  return [...registeredIcons.keys()];
}

export function setTooltip(_el: HTMLElement, _tooltip: string): void {}
