import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Notice } from "obsidian";
import {
  EasySyncNoticeCenter,
  NOTICE_PRIORITY,
  type EasySyncNoticeHandle,
} from "../src/ui/notice-center";

class FakeClassList {
  readonly values = new Set<string>();

  add(...tokens: string[]): void {
    for (const token of tokens) this.values.add(token);
  }

  remove(...tokens: string[]): void {
    for (const token of tokens) this.values.delete(token);
  }
}

class FakeNotice implements EasySyncNoticeHandle {
  readonly hostClassList = new FakeClassList();
  readonly messageClassList = new FakeClassList();
  readonly noticeEl = {
    classList: this.messageClassList,
    style: { setProperty: () => undefined },
    closest: () => ({
      classList: this.hostClassList,
      style: { setProperty: () => undefined },
    }),
  } as unknown as HTMLElement;
  readonly messages: Array<string | DocumentFragment>;
  hidden = false;

  constructor(message: string | DocumentFragment) {
    this.messages = [message];
  }

  setMessage(message: string | DocumentFragment): this {
    this.messages.push(message);
    return this;
  }

  hide(): void {
    this.hidden = true;
  }
}

describe("EasySyncNoticeCenter", () => {
  const created: FakeNotice[] = [];
  let center: EasySyncNoticeCenter;

  beforeEach(() => {
    vi.useFakeTimers();
    created.length = 0;
    center = new EasySyncNoticeCenter((message) => {
      const notice = new FakeNotice(message);
      created.push(notice);
      return notice;
    });
  });

  afterEach(() => {
    center.dispose();
    vi.useRealTimers();
  });

  it("updates the same event in place instead of creating duplicate notices", () => {
    center.show({
      key: "sync-progress",
      message: "1/3",
      priority: NOTICE_PRIORITY.progress,
      durationMs: 0,
      resumable: true,
    });
    center.show({
      key: "sync-progress",
      message: "2/3",
      priority: NOTICE_PRIORITY.progress,
      durationMs: 0,
      resumable: true,
    });

    expect(created).toHaveLength(1);
    expect(created[0].messages).toEqual(["1/3", "2/3"]);
  });

  it("lets higher priority replace the active notice and drops lower priority work", () => {
    expect(center.show({
      key: "sync-progress",
      message: "progress",
      priority: NOTICE_PRIORITY.progress,
      durationMs: 0,
    })).toBe(true);
    expect(center.show({
      key: "sync-failed",
      message: "failed",
      priority: NOTICE_PRIORITY.failure,
      durationMs: 2_000,
    })).toBe(true);
    expect(center.show({
      key: "sync-complete",
      message: "complete",
      priority: NOTICE_PRIORITY.info,
      durationMs: 2_000,
    })).toBe(false);

    expect(created).toHaveLength(2);
    expect(created[0].hidden).toBe(true);
    expect(created[0].messageClassList.values).toContain("easy-sync-notice-hidden");
    expect(created[0].hostClassList.values).toContain("easy-sync-notice-hidden");
    expect(created[1].messages).toEqual(["failed"]);
  });

  it("lets the latest notice replace another event at the same priority", () => {
    center.show({
      key: "conflict:first.md",
      message: "first",
      priority: NOTICE_PRIORITY.action,
      durationMs: 2_000,
    });
    center.show({
      key: "conflict:second.md",
      message: "second",
      priority: NOTICE_PRIORITY.action,
      durationMs: 2_000,
    });

    expect(created).toHaveLength(2);
    expect(created[0].hidden).toBe(true);
    expect(created[1].messages).toEqual(["second"]);
  });

  it("restores the latest resumable progress after a short higher-priority notice", () => {
    center.show({
      key: "sync-progress",
      message: "1/3",
      priority: NOTICE_PRIORITY.progress,
      durationMs: 0,
      resumable: true,
    });
    center.show({
      key: "action-result",
      message: "saved",
      priority: NOTICE_PRIORITY.action,
      durationMs: 2_000,
    });
    expect(center.show({
      key: "sync-progress",
      message: "2/3",
      priority: NOTICE_PRIORITY.progress,
      durationMs: 0,
      resumable: true,
    })).toBe(false);

    vi.advanceTimersByTime(2_000);

    expect(created).toHaveLength(3);
    expect(created[1].hidden).toBe(true);
    expect(created[2].messages).toEqual(["2/3"]);
  });

  it("does not queue stale lower-priority notices", () => {
    center.show({
      key: "sync-failed",
      message: "failed",
      priority: NOTICE_PRIORITY.failure,
      durationMs: 2_000,
    });
    center.show({
      key: "settings-saved",
      message: "saved",
      priority: NOTICE_PRIORITY.info,
      durationMs: 2_000,
    });

    vi.advanceTimersByTime(2_000);

    expect(created).toHaveLength(1);
    expect(created[0].hidden).toBe(true);
    expect(center.activeKey).toBeNull();
  });

  it("clears resumable progress so terminal results cannot revive it", () => {
    center.show({
      key: "sync-progress",
      message: "1/3",
      priority: NOTICE_PRIORITY.progress,
      durationMs: 0,
      resumable: true,
    });
    center.show({
      key: "sync-failed",
      message: "failed",
      priority: NOTICE_PRIORITY.failure,
      durationMs: 2_000,
    });
    center.clear("sync-progress");

    vi.advanceTimersByTime(2_000);

    expect(created).toHaveLength(2);
    expect(center.activeKey).toBeNull();
  });

  it("keeps ambient notices visible by default (all level)", () => {
    expect(center.show({
      key: "ambient-info",
      message: "m",
      priority: NOTICE_PRIORITY.info,
      category: "ambient",
    })).toBe(true);
    expect(center.activeKey).toBe("ambient-info");
  });

  it("rejects low-priority ambient requests under the important level", () => {
    center.setNotificationPopups("important");

    expect(center.show({
      key: "ambient-low",
      message: "m",
      priority: NOTICE_PRIORITY.action,
      category: "ambient",
    })).toBe(false);
    expect(created).toHaveLength(0);
    expect(center.activeKey).toBeNull();

    expect(center.show({
      key: "ambient-attention",
      message: "m",
      priority: NOTICE_PRIORITY.attention,
      category: "ambient",
    })).toBe(true);
    expect(center.activeKey).toBe("ambient-attention");

    expect(center.show({
      key: "ambient-failure",
      message: "m",
      priority: NOTICE_PRIORITY.failure,
      category: "ambient",
    })).toBe(true);
    expect(created).toHaveLength(2);
  });

  it("keeps safety and feedback visible under the off level", () => {
    center.setNotificationPopups("off");

    expect(center.show({
      key: "feedback",
      message: "saved",
      priority: NOTICE_PRIORITY.info,
    })).toBe(true);
    expect(center.show({
      key: "safety",
      message: "blocked",
      priority: NOTICE_PRIORITY.info,
      category: "safety",
    })).toBe(true);

    // Even a critical ambient request is rejected and cannot preempt.
    expect(center.show({
      key: "ambient-critical",
      message: "m",
      priority: NOTICE_PRIORITY.critical,
      category: "ambient",
    })).toBe(false);
    expect(created).toHaveLength(2);
    expect(center.activeKey).toBe("safety");
  });

  it("rejected ambient requests never occupy the slot or write resumable state", () => {
    center.setNotificationPopups("off");
    expect(center.show({
      key: "sync-progress",
      message: "progress",
      priority: NOTICE_PRIORITY.progress,
      durationMs: 0,
      resumable: true,
      category: "ambient",
    })).toBe(false);
    expect(created).toHaveLength(0);
    expect(center.activeKey).toBeNull();

    expect(center.show({
      key: "action-result",
      message: "saved",
      priority: NOTICE_PRIORITY.action,
      durationMs: 1_000,
    })).toBe(true);
    expect(created).toHaveLength(1);

    vi.advanceTimersByTime(1_000);
    expect(created[0].hidden).toBe(true);
    expect(center.activeKey).toBeNull();
    // The rejected ambient progress never resurfaced.
    expect(created).toHaveLength(1);
  });

  it("hides a displayed ambient notice immediately when the level tightens", () => {
    center.show({
      key: "sync-progress",
      message: "progress",
      priority: NOTICE_PRIORITY.progress,
      durationMs: 0,
      resumable: true,
      category: "ambient",
    });
    expect(center.activeKey).toBe("sync-progress");

    center.setNotificationPopups("important");
    expect(center.activeKey).toBeNull();
    expect(created[0].hidden).toBe(true);

    // A qualifying ambient request still shows at the new level.
    expect(center.show({
      key: "sync-result:conflicts",
      message: "conflicts",
      priority: NOTICE_PRIORITY.attention,
      category: "ambient",
    })).toBe(true);
    expect(center.activeKey).toBe("sync-result:conflicts");

    center.setNotificationPopups("off");
    expect(center.activeKey).toBeNull();
    expect(created[1].hidden).toBe(true);
  });

  it("drops a stored resumable ambient request when the level tightens", () => {
    center.show({
      key: "sync-progress",
      message: "1/3",
      priority: NOTICE_PRIORITY.progress,
      durationMs: 0,
      resumable: true,
      category: "ambient",
    });
    center.show({
      key: "action-result",
      message: "saved",
      priority: NOTICE_PRIORITY.action,
      durationMs: 1_000,
    });

    center.setNotificationPopups("off");
    vi.advanceTimersByTime(1_000);

    expect(created).toHaveLength(2);
    expect(created[1].hidden).toBe(true);
    expect(center.activeKey).toBeNull();
  });

  it("refuses new notices after dispose", () => {
    center.dispose();

    expect(center.show({
      key: "after-dispose",
      message: "late",
      priority: NOTICE_PRIORITY.info,
    })).toBe(false);
    expect(created).toHaveLength(0);
    expect(center.activeKey).toBeNull();
  });

  it("accepts the initial level through the constructor", () => {
    const strictCenter = new EasySyncNoticeCenter((message) => {
      const notice = new FakeNotice(message);
      created.push(notice);
      return notice;
    }, "off");

    expect(strictCenter.show({
      key: "ambient-critical",
      message: "m",
      priority: NOTICE_PRIORITY.critical,
      category: "ambient",
    })).toBe(false);
    expect(created).toHaveLength(0);
  strictCenter.dispose();
  });
});

class NativeFakeNotice extends FakeNotice {
  readonly durationMs: number;

  constructor(message: string | DocumentFragment, durationMs = 0) {
    super(message);
    this.durationMs = durationMs;
  }

  isHidden(): boolean {
    return this.hidden;
  }
}

describe("EasySyncNoticeCenter native route", () => {
  const created: NativeFakeNotice[] = [];
  let center: EasySyncNoticeCenter;

  beforeEach(() => {
    vi.useFakeTimers();
    created.length = 0;
    center = new EasySyncNoticeCenter(
      (message, durationMs) => {
        const notice = new NativeFakeNotice(message, durationMs);
        created.push(notice);
        return notice;
      },
      "all",
      () => true,
    );
  });

  afterEach(() => {
    center.dispose();
    vi.useRealTimers();
  });

  const progressRequest = (text: string) => ({
    key: "sync-progress",
    message: (native: boolean) => native ? `native ${text}` : `page ${text}`,
    priority: NOTICE_PRIORITY.progress,
    durationMs: 0,
    resumable: true,
    category: "ambient" as const,
  });

  it("uses plain host notices and host durations while keeping priority and drop rules", () => {
    expect(center.show({
      key: "sync-failed",
      message: "failed",
      priority: NOTICE_PRIORITY.failure,
      durationMs: 2_000,
    })).toBe(true);
    expect(created).toHaveLength(1);
    expect(created[0].durationMs).toBe(2_000);
    expect(created[0].messages).toEqual(["failed"]);
    expect(created[0].hostClassList.values.size).toBe(0);
    expect(created[0].messageClassList.values.size).toBe(0);

    expect(center.show({
      key: "info-dropped",
      message: "late info",
      priority: NOTICE_PRIORITY.info,
      durationMs: 1_000,
    })).toBe(false);
    expect(created).toHaveLength(1);

    expect(center.show({
      key: "sync-failed-again",
      message: "failed again",
      priority: NOTICE_PRIORITY.failure,
      durationMs: 1_500,
    })).toBe(true);
    expect(created).toHaveLength(2);
    expect(created[0].hidden).toBe(true);

    // The host auto-dismisses the active native notice.
    created[1].hidden = true;
    expect(center.show({
      key: "info-fresh",
      message: "fresh info",
      priority: NOTICE_PRIORITY.info,
      durationMs: 1_000,
    })).toBe(true);
    expect(created).toHaveLength(3);
    expect(created[1].hidden).toBe(true);
    expect(created[2].messages).toEqual(["fresh info"]);
  });

  it("keeps one persistent progress notice while a transient appears and clears only its own handle", () => {
    expect(center.show(progressRequest("one"))).toBe(true);
    expect(created).toHaveLength(1);
    expect(created[0].durationMs).toBe(0);
    expect(created[0].messages).toEqual(["native one"]);

    expect(center.show(progressRequest("two"))).toBe(true);
    expect(created).toHaveLength(1);
    expect(created[0].messages).toEqual(["native one", "native two"]);

    expect(center.show({
      key: "action-result",
      message: "saved",
      priority: NOTICE_PRIORITY.action,
      durationMs: 1_000,
    })).toBe(true);
    expect(created).toHaveLength(2);
    expect(created[0].hidden).toBe(false);
    expect(created[1].messages).toEqual(["saved"]);

    expect(center.show({
      key: "info-during",
      message: "later",
      priority: NOTICE_PRIORITY.info,
      durationMs: 1_000,
    })).toBe(false);

    created[1].hidden = true;
    expect(center.activeKey).toBe("sync-progress");
    expect(center.show({
      key: "info-after",
      message: "later",
      priority: NOTICE_PRIORITY.info,
      durationMs: 1_000,
    })).toBe(false);

    center.clear("sync-progress");
    expect(created[0].hidden).toBe(true);
    expect(center.activeKey).toBeNull();
  });

  it("replaces a same-key transient with the latest content and a fresh host duration", () => {
    center.show({
      key: "busy",
      message: "first",
      priority: NOTICE_PRIORITY.action,
      durationMs: 1_000,
    });
    center.show({
      key: "busy",
      message: "second",
      priority: NOTICE_PRIORITY.action,
      durationMs: 1_000,
    });

    expect(created).toHaveLength(2);
    expect(created[0].hidden).toBe(true);
    expect(created[1].messages).toEqual(["second"]);
    expect(created[1].durationMs).toBe(1_000);
  });

  it("hides a displayed ambient native notice when the level tightens", () => {
    center.show(progressRequest("one"));
    expect(created[0].hidden).toBe(false);

    center.setNotificationPopups("important");
    expect(created[0].hidden).toBe(true);
    expect(center.activeKey).toBeNull();

    expect(center.show({
      key: "feedback",
      message: "saved",
      priority: NOTICE_PRIORITY.info,
      durationMs: 1_000,
    })).toBe(true);
    expect(created).toHaveLength(2);
    expect(created[1].messages).toEqual(["saved"]);
  });

  it("rebuilds a hidden persistent progress notice instead of updating a dead handle", () => {
    expect(center.show(progressRequest("one"))).toBe(true);
    expect(created).toHaveLength(1);
    created[0].hidden = true;

    expect(center.show(progressRequest("two"))).toBe(true);
    expect(created).toHaveLength(2);
    expect(created[0].hidden).toBe(true);
    expect(created[1].hidden).toBe(false);
    expect(created[1].messages).toEqual(["native two"]);
  });
});

describe("EasySyncNoticeCenter native availability detection", () => {
  it("uses the page path when the host presenter exists but native chrome is off", () => {
    const noticeConstructor = Notice as unknown as { nativePresenter?: unknown };
    const noticePrototype = Notice.prototype as unknown as { isHidden?: unknown };
    const previousPresenter = noticeConstructor.nativePresenter;
    const previousIsHidden = noticePrototype.isHidden;
    let nativeChrome = false;
    vi.stubGlobal("activeDocument", {
      body: {
        classList: {
          contains: (token: string) =>
            token === "has-native-chrome" && nativeChrome,
        },
      },
    });
    noticeConstructor.nativePresenter = () => null;
    noticePrototype.isHidden = () => false;
    try {
      const messages: Array<string | DocumentFragment> = [];
      const center = new EasySyncNoticeCenter(
        (message) => {
          messages.push(message);
          return new FakeNotice(message);
        },
      );
      const request = (key: string) => ({
        key,
        message: (native: boolean) => native ? `native ${key}` : `page ${key}`,
        priority: NOTICE_PRIORITY.progress,
        durationMs: 0,
        resumable: true,
        category: "ambient" as const,
      });

      center.show(request("off"));
      expect(messages).toEqual(["page off"]);

      nativeChrome = true;
      center.show(request("on"));
      expect(messages).toEqual(["page off", "native on"]);
      center.dispose();
    } finally {
      vi.unstubAllGlobals();
      if (previousPresenter === undefined) delete noticeConstructor.nativePresenter;
      else noticeConstructor.nativePresenter = previousPresenter;
      if (previousIsHidden === undefined) delete noticePrototype.isHidden;
      else noticePrototype.isHidden = previousIsHidden;
    }
  });
});
