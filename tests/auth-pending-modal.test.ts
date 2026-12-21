import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { AuthPendingModal } from "../src/ui/auth-pending-modal";
import type { AuthModule } from "../src/auth/auth-module";
import { functionBody } from "./helpers/source-scope";

function makeModal(loggedIn: boolean, show: ReturnType<typeof vi.fn>) {
  const auth = {
    authState: { isLoggedIn: loggedIn },
    browserAttemptSucceeded: loggedIn,
  } as unknown as AuthModule;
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
      auth,
      noticeCenter: { show },
      t: ((key: string) => key) as never,
    },
  );
  return modal;
}

describe("AuthPendingModal auto-completion", () => {
  it("auto-closes with a success notice once login completes — no manual recheck", async () => {
    const show = vi.fn();
    const modal = makeModal(true, show);
    let settled: { action: string } | null = null;
    void modal.awaitAction().then((result) => {
      settled = result;
    });

    (modal as unknown as { onAuthTick: () => void }).onAuthTick();
    await Promise.resolve();

    expect(show).toHaveBeenCalledWith(expect.objectContaining({
      key: "settings-login-success",
    }));
    expect(settled).toEqual({ action: "dismiss" });
  });

  it("keeps waiting while the redirect has not landed", async () => {
    const show = vi.fn();
    const modal = makeModal(false, show);
    let settled: { action: string } | null = null;
    void modal.awaitAction().then((result) => {
      settled = result;
    });

    (modal as unknown as { onAuthTick: () => void }).onAuthTick();
    await Promise.resolve();

    expect(show).not.toHaveBeenCalled();
    expect(settled).toBeNull();
  });

  it("does not confirm success from isLoggedIn alone while /me is still pending", async () => {
    // The token is stored before `/me` binds the account, so isLoggedIn flips
    // first. Only the settled success signal may close the modal and announce
    // success; otherwise a later `/me` failure would leave no failure exit.
    const show = vi.fn();
    const auth = {
      authState: { isLoggedIn: true, accountId: "" },
      browserAttemptFailed: false,
      browserAttemptSucceeded: false,
    } as unknown as AuthModule;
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
        auth,
        noticeCenter: { show },
        t: ((key: string) => key) as never,
      },
    );
    let settled: { action: string } | null = null;
    void modal.awaitAction().then((result) => {
      settled = result;
    });

    (modal as unknown as { onAuthTick: () => void }).onAuthTick();
    await Promise.resolve();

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
    const auth = {
      authState: { isLoggedIn: false },
      browserAttemptFailed: true,
    } as unknown as AuthModule;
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
        auth,
        noticeCenter: { show },
        t: ((key: string) => key) as never,
      },
    );
    return modal;
  }

  it("surfaces the failure once with a notice and the rewritten waiting text — modal stays open for retry", async () => {
    const show = vi.fn();
    const modal = makeFailedModal(show);
    let settled: { action: string } | null = null;
    void modal.awaitAction().then((result) => {
      settled = result;
    });
    // Substitute the message element AFTER `awaitAction()` opened the modal:
    // the host runs `onOpen()` from `open()` (and the test double now mirrors
    // that), so a stub installed beforehand would be replaced by the real one.
    const messageEl = { setText: vi.fn() };
    (modal as unknown as { messageEl: unknown }).messageEl = messageEl;

    const tick = () => (modal as unknown as { onAuthTick: () => void }).onAuthTick();
    tick();
    await Promise.resolve();
    tick();
    await Promise.resolve();

    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith(expect.objectContaining({
      key: "auth-pending-failed",
      priority: expect.any(Number),
    }));
    expect(messageEl.setText).toHaveBeenCalledTimes(1);
    expect(messageEl.setText).toHaveBeenCalledWith("settings.account.pendingFailed");
    expect(settled).toBeNull();
  });

  it("keeps the success path untouched when no failure is flagged", async () => {
    const show = vi.fn();
    const modal = makeModal(false, show);
    (modal as unknown as { messageEl: unknown }).messageEl = { setText: vi.fn() };

    (modal as unknown as { onAuthTick: () => void }).onAuthTick();
    await Promise.resolve();

    expect(show).not.toHaveBeenCalled();
  });
});
