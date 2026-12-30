import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { AuthPendingModal } from "../src/ui/auth-pending-modal";
import { createMockElement } from "./__mocks__/obsidian";
import { functionBody } from "./helpers/source-scope";

interface FakeAuthState {
  browserAttemptFailed?: boolean;
  browserAttemptSucceeded?: boolean;
}

function makeModal(auth: FakeAuthState, show: ReturnType<typeof vi.fn>) {
  const modal = new AuthPendingModal(
    {} as never,
    "pending-title",
    "pending-message",
    "复制登录链接",
    "重新打开登录页面",
    "取消登录",
    undefined,
    undefined,
    {
      auth: {
        browserAttemptFailed: auth.browserAttemptFailed ?? false,
        browserAttemptSucceeded: auth.browserAttemptSucceeded ?? false,
      },
      noticeCenter: { show },
      t: ((key: string) => key) as never,
    },
  );
  return modal;
}

/** Let the modal create its own message element while keeping a handle on it,
 *  so the failure rewrite is observed through the element the production code
 *  actually holds (no private-field splice). */
function interceptMessageElement(modal: AuthPendingModal) {
  const messageEl = createMockElement();
  const setText = vi.spyOn(messageEl, "setText");
  const createEl = vi.spyOn(modal.contentEl, "createEl");
  createEl.mockImplementation((tag: string) =>
    tag === "p" ? messageEl : createMockElement(),
  );
  return { messageEl, setText, createEl };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("AuthPendingModal auto-completion", () => {
  it("auto-closes with a success notice once login completes — no manual recheck", async () => {
    vi.useFakeTimers();
    const show = vi.fn();
    const modal = makeModal({ browserAttemptSucceeded: true }, show);
    let settled: { action: string } | null = null;
    void modal.awaitAction().then((result) => {
      settled = result;
    });

    await vi.advanceTimersByTimeAsync(1000);

    expect(show).toHaveBeenCalledWith(expect.objectContaining({
      key: "settings-login-success",
    }));
    expect(settled).toEqual({ action: "dismiss" });
  });

  it("keeps waiting while the redirect has not landed", async () => {
    vi.useFakeTimers();
    const show = vi.fn();
    const modal = makeModal({}, show);
    let settled: { action: string } | null = null;
    void modal.awaitAction().then((result) => {
      settled = result;
    });

    await vi.advanceTimersByTimeAsync(1000);

    expect(show).not.toHaveBeenCalled();
    expect(settled).toBeNull();
    modal.close();
  });

  it("does not confirm success from isLoggedIn alone while /me is still pending", async () => {
    // The token is stored before `/me` binds the account, so isLoggedIn flips
    // first. Only the settled success signal may close the modal and announce
    // success; otherwise a later `/me` failure would leave no failure exit.
    vi.useFakeTimers();
    const show = vi.fn();
    const modal = makeModal(
      { browserAttemptFailed: false, browserAttemptSucceeded: false },
      show,
    );
    let settled: { action: string } | null = null;
    void modal.awaitAction().then((result) => {
      settled = result;
    });

    await vi.advanceTimersByTimeAsync(1000);

    expect(show).not.toHaveBeenCalled();
    expect(settled).toBeNull();
    modal.close();
  });

  it("removes the manual recheck affordance and wires the state tick", () => {
    const source = readFileSync("src/ui/auth-pending-modal.ts", "utf8");
    // 收窄：同名标记在文件里还出现在导入行，绑到真正建立计时的函数体上。
    const onOpenBody = functionBody(source, "onOpen(): void");
    expect(source).not.toContain("recheck");
    expect(source).not.toContain("settings.account.recheck");
    expect(onOpenBody).toContain("compatSetInterval");
    expect(source).toContain("compatClearInterval(this.authTick)");
  });
});

describe("AuthPendingModal browser-attempt failure", () => {
  function makeFailedModal(show: ReturnType<typeof vi.fn>) {
    return makeModal(
      { browserAttemptFailed: true, browserAttemptSucceeded: false },
      show,
    );
  }

  it("surfaces the failure once with a notice and the rewritten waiting text — modal stays open for retry", async () => {
    vi.useFakeTimers();
    const show = vi.fn();
    const modal = makeFailedModal(show);
    let settled: { action: string } | null = null;
    const { setText } = interceptMessageElement(modal);
    void modal.awaitAction().then((result) => {
      settled = result;
    });

    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(1000);

    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith(expect.objectContaining({
      key: "auth-pending-failed",
      priority: expect.any(Number),
    }));
    expect(setText).toHaveBeenCalledTimes(1);
    expect(setText).toHaveBeenCalledWith("settings.account.pendingFailed");
    expect(settled).toBeNull();
    modal.close();
  });

  it("keeps the success path untouched when no failure is flagged", async () => {
    vi.useFakeTimers();
    const show = vi.fn();
    const modal = makeModal({}, show);

    await vi.advanceTimersByTimeAsync(1000);

    expect(show).not.toHaveBeenCalled();
    modal.close();
  });
});
