import { afterEach, describe, expect, it, vi } from "vitest";
import { Platform } from "obsidian";
import {
  bindModalKeyboardDismissal,
  bindModalKeyboardInset,
} from "../src/ui/easy-sync-modal";

afterEach(() => {
  Platform.isMobile = false;
  vi.unstubAllGlobals();
});

class FakeElement {
  tagName: string;
  parentElement: FakeElement | null = null;
  readonly attributes: Record<string, string> = {};
  blur = vi.fn();
  bottom = 0;
  private readonly listeners = new Map<string, (event: unknown) => void>();

  constructor(tagName: string) {
    this.tagName = tagName;
  }

  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null;
  }

  matches(selector: string): boolean {
    return selector.split(",").some((part) =>
      part.trim().toUpperCase() === this.tagName.toUpperCase()
    );
  }

  getBoundingClientRect(): { bottom: number } {
    return { bottom: this.bottom };
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, listener);
  }

  removeEventListener(type: string): void {
    this.listeners.delete(type);
  }

  emit(type: string, event: unknown): void {
    this.listeners.get(type)?.(event);
  }
}

describe("modal keyboard helpers stay with the modal's own window", () => {
  it("never dismisses a field from the foreign global document", () => {
    Platform.isMobile = true;
    const ownField = new FakeElement("INPUT");
    const root = new FakeElement("DIV");
    const ownDocument = { activeElement: null as FakeElement | null };
    Object.assign(root, { ownerDocument: ownDocument });
    const globalField = new FakeElement("INPUT");
    vi.stubGlobal("document", { activeElement: globalField });
    const modal = { contentEl: root } as unknown as Parameters<
      typeof bindModalKeyboardDismissal
    >[0];

    const dispose = bindModalKeyboardDismissal(modal);
    ownDocument.activeElement = ownField;
    root.emit("click", { target: root });

    expect(ownField.blur).toHaveBeenCalledTimes(1);
    expect(globalField.blur).not.toHaveBeenCalled();

    ownDocument.activeElement = null;
    root.emit("click", { target: root });
    expect(globalField.blur).not.toHaveBeenCalled();
    dispose();
  });

  it("sizes and tracks fields with the owning window's HTMLElement type", () => {
    Platform.isMobile = true;
    // A different global constructor would make a cross-window `instanceof
    // HTMLElement` fail; the owner window's constructor is the correct one.
    vi.stubGlobal("HTMLElement", class ForeignHTMLElement {});
    const win = {
      innerHeight: 800,
      HTMLElement: FakeElement,
      getComputedStyle: () => ({ getPropertyValue: () => "0" }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      requestAnimationFrame: vi.fn((callback: FrameRequestCallback) => {
        frames.push(callback);
        return frames.length;
      }),
      cancelAnimationFrame: vi.fn(),
    };
    const frames: FrameRequestCallback[] = [];
    const field = new FakeElement("INPUT");
    field.bottom = 850;
    const doc = {
      documentElement: {},
      activeElement: field,
      defaultView: win,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const style = new Map<string, string>();
    const scrollEl = {
      ownerDocument: doc,
      scrollHeight: 500,
      clientHeight: 500,
      scrollTop: 0,
      style: {
        setProperty: (name: string, value: string) => style.set(name, value),
        removeProperty: (name: string) => style.delete(name),
      },
      addClass: vi.fn(),
      removeClass: vi.fn(),
      contains: (value: unknown) => value === field,
    };

    const dispose = bindModalKeyboardInset(
      scrollEl as unknown as HTMLElement,
    );
    expect(frames).toHaveLength(1);
    frames.shift()!(0);

    expect(style.get("--easy-sync-keyboard-inset")).toBe("58px");
    expect(scrollEl.scrollTop).toBe(58);
    // The focused field is still recognized by the tick loop, so it keeps
    // requesting frames for the host keyboard animation.
    expect(frames).toHaveLength(1);

    dispose();
    expect(win.cancelAnimationFrame).toHaveBeenCalledTimes(1);
  });
});
