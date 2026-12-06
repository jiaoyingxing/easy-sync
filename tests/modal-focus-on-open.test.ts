/**
 * 打开弹窗时不抢焦点（2026-12-01 用户实测：详情卡一打开就把焦点落在「取消」
 * 上，带 3px focus-visible 环，看起来像已经选了东西）。
 *
 * 契约放在基类 `EasySyncModal` 上而不是逐个子类：此前 `keepModalFocusOnBody`
 * 只有 23 个弹窗里的 5 个调用过，漏一个就复发这种错。这里钉三件事：
 *  1. 任何子类打开后焦点都被收回弹窗本体（`tabindex="-1"` + microtask 取焦）；
 *  2. 从没写过焦点代码的子类也自动获得——也就是「忘记调用」不可能再发生；
 *  3. 主动要求首焦点的弹窗（找回弹窗的搜索框）可以把这条规则关掉。
 */
import { describe, expect, it, vi } from "vitest";
import { EasySyncModal } from "../src/ui/easy-sync-modal";

/** 一个不写任何焦点代码的子类——正是「忘记调用」的那类弹窗。 */
class PlainProbeModal extends EasySyncModal {
  onOpen(): void {
    this.contentEl.createEl("button", { text: "取消" });
  }
}

/** 声明自己管焦点的子类（找回弹窗的桌面搜索框就是这个形状）。 */
class OwnFocusProbeModal extends EasySyncModal {
  onOpen(): void {
    this.keepBodyFocusOnOpen = false;
    this.contentEl.createEl("input");
  }
}

/** 打开后把焦点交给自己的桩，用来观测谁最后拥有焦点。 */
function withFocusSpy(modal: EasySyncModal): {
  bodyFocus: ReturnType<typeof vi.fn>;
  ownFocus: ReturnType<typeof vi.fn>;
} {
  const bodyFocus = vi.fn();
  const ownFocus = vi.fn();
  (modal.contentEl as unknown as { focus: unknown }).focus = bodyFocus;
  modal.open();
  const input = modal.contentEl.children?.[0] as
    | { focus?: unknown }
    | undefined;
  if (input) input.focus = ownFocus;
  return { bodyFocus, ownFocus };
}

/** 等 microtask 落定（keepModalFocusOnBody 用的是 queueMicrotask）。 */
async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("modal focus on open", () => {
  it("pulls focus onto the body for a subclass that never asked for it", async () => {
    const modal = new PlainProbeModal({} as never);
    const { bodyFocus } = withFocusSpy(modal);
    await flushMicrotasks();

    expect(bodyFocus).toHaveBeenCalledTimes(1);
    // `tabindex="-1"` is what keeps the body out of the host's
    // "first focusable" query while still being focusable programmatically.
    expect(modal.contentEl.getAttribute("tabindex")).toBe("-1");
  });

  it("does not take focus when the subclass declares its own intent", async () => {
    // The recovery modal focuses its search box on desktop. If the base class
    // yanked focus back afterwards, the search box would silently stop
    // receiving keystrokes.
    const modal = new OwnFocusProbeModal({} as never);
    const { bodyFocus } = withFocusSpy(modal);
    await flushMicrotasks();

    expect(bodyFocus).not.toHaveBeenCalled();
  });

  it("still applies the rule when a subclass overrides open() for gating", async () => {
    // Detail-family modals override `open()` for single-instance gating and
    // then call `super.open()`. That path must not skip the focus rule.
    class GatedProbeModal extends EasySyncModal {
      opened = false;

      override open(): void {
        this.opened = true;
        super.open();
      }

      onOpen(): void {
        this.contentEl.createEl("button", { text: "取消" });
      }
    }
    const modal = new GatedProbeModal({} as never);
    const { bodyFocus } = withFocusSpy(modal);
    await flushMicrotasks();

    expect(modal.opened).toBe(true);
    expect(bodyFocus).toHaveBeenCalledTimes(1);
  });

  it("applies to the cloud-only detail card, the modal that reported the bug", async () => {
    const { CloudOnlyDetailModal } = await import(
      "../src/ui/cloud-only-detail-modal"
    );
    const modal = new CloudOnlyDetailModal(
      {} as never,
      { path: "附件/report.pdf", size: 4 * 1024 * 1024, providerLabel: "OneDrive" },
      (key: string) => key,
    );
    const bodyFocus = vi.fn();
    (modal.contentEl as unknown as { focus: unknown }).focus = bodyFocus;
    modal.open();
    await flushMicrotasks();

    expect(bodyFocus).toHaveBeenCalledTimes(1);
    expect(modal.contentEl.getAttribute("tabindex")).toBe("-1");
    modal.close();
  });
});
