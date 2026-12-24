import { Notice } from "obsidian";
import {
  compatClearTimeout,
  compatSetTimeout,
  type TimeoutHandle,
} from "../obsidian-compat";

export const NOTICE_PRIORITY = {
  info: 10,
  progress: 20,
  action: 30,
  attention: 40,
  failure: 50,
  critical: 60,
} as const;

export type EasySyncNoticeMessage = string | DocumentFragment;
type EasySyncNoticeMessageSource =
  | EasySyncNoticeMessage
  | ((native: boolean) => EasySyncNoticeMessage);

/**
 * Notice category declared by call sites. Only `ambient` requests participate
 * in the user-configurable notification-popups level filter; `safety` and the
 * default (feedback) always display.
 */
type EasySyncNoticeCategory = "ambient" | "safety";

/** User-facing notification popups level (per-device, persisted in data.json). */
export type EasySyncNotificationPopupsLevel = "all" | "important" | "off";

export interface EasySyncNoticeHandle {
  noticeEl?: HTMLElement;
  messageEl?: HTMLElement;
  /** Runtime-only on Obsidian 1.16.2; used to tell whether the host already closed a native notice. */
  isHidden?(): boolean;
  setMessage(message: EasySyncNoticeMessage): unknown;
  hide(): void;
}

interface EasySyncNoticeRequest {
  key: string;
  message: EasySyncNoticeMessageSource;
  priority: number;
  /** Zero keeps the notice visible until it is replaced or cleared. */
  durationMs?: number;
  className?: string;
  /** Keep the latest request so it can return after a short preemption. */
  resumable?: boolean;
  /**
   * `"ambient"`: sync-lifecycle notices filtered by the popups level;
   * `"safety"`: critical reminders that must always show; absent: feedback
   * (click results) that always shows.
   */
  category?: EasySyncNoticeCategory;
}

type EasySyncNoticeFactory = (
  message: EasySyncNoticeMessage,
  durationMs: number,
) => EasySyncNoticeHandle;

interface ActiveNotice {
  request: EasySyncNoticeRequest;
  handle: EasySyncNoticeHandle;
}

const DEFAULT_NOTICE_DURATION_MS = 5_000;

/**
 * Obsidian 1.16.2 installs `Notice.nativePresenter` on every iOS/Android app
 * as soon as native chrome is offered — also while the user has turned the
 * native interface off. Actual native presentation requires the host body's
 * `has-native-chrome` class, which the host toggles with that setting. When
 * it is absent the host renders page notices, so keep the existing
 * page-rendered path (message shape, classes, timers) instead of guessing
 * from the presenter's presence alone.
 */
function hasNativeNoticePresenter(): boolean {
  if (
    typeof activeDocument === "undefined"
    || activeDocument.body?.classList?.contains("has-native-chrome") !== true
  ) return false;
  const notice = Notice as unknown as {
    nativePresenter?: unknown;
    prototype?: { isHidden?: unknown };
  };
  return typeof notice.nativePresenter === "function"
    && typeof notice.prototype?.isHidden === "function";
}

/**
 * Thin display mutex for EasySync floating notices.
 *
 * Callers retain ownership of wording, rendering, duration and business state.
 * Page-rendered hosts keep the single visible slot, priority, deduplication,
 * expiration and restoration of a resumable progress notice. On Obsidian
 * 1.16.2 native mobile notices the host owns display timing; this class keeps
 * the same priority/drop rules for transient notices, keeps one persistent
 * progress notice, and reads the host's hidden state to retire a transient.
 */
export class EasySyncNoticeCenter {
  private active: ActiveNotice | null = null;
  private nativeTransient: ActiveNotice | null = null;
  private nativeProgress: ActiveNotice | null = null;
  private expiryTimer: TimeoutHandle | null = null;
  private resumable: EasySyncNoticeRequest | null = null;
  private notificationPopups: EasySyncNotificationPopupsLevel;
  private disposed = false;
  private readonly nativeNoticeAvailable: () => boolean;
  private lastNativeMode: boolean;

  constructor(
    private readonly factory: EasySyncNoticeFactory = (message, durationMs) =>
      new Notice(message, durationMs),
    initialNotificationPopups: EasySyncNotificationPopupsLevel = "all",
    nativeNoticeAvailable: () => boolean = hasNativeNoticePresenter,
  ) {
    this.notificationPopups = initialNotificationPopups;
    this.nativeNoticeAvailable = nativeNoticeAvailable;
    this.lastNativeMode = nativeNoticeAvailable();
  }

  private isNativeMode(): boolean {
    return this.nativeNoticeAvailable();
  }

  /** Drop handles that belonged to the other display path after a live toggle. */
  private hideStaleModeHandles(native: boolean): void {
    if (native === this.lastNativeMode) return;
    this.lastNativeMode = native;
    if (native) {
      this.hideActive();
      this.resumable = null;
    } else {
      this.hideNativeTransient();
      this.hideNativeProgress();
    }
  }

  get activeKey(): string | null {
    if (this.isNativeMode()) {
      return this.liveNativeTransient()?.request.key
        ?? this.nativeProgress?.request.key
        ?? null;
    }
    return this.active?.request.key ?? null;
  }

  /**
   * Change the notification popups level. An active ambient request that no
   * longer qualifies is hidden immediately; a stored resumable ambient request
   * that no longer qualifies is dropped so it cannot resurface after the next
   * preempting notice expires.
   */
  setNotificationPopups(level: EasySyncNotificationPopupsLevel): void {
    this.notificationPopups = level;
    const native = this.isNativeMode();
    this.hideStaleModeHandles(native);
    if (native) {
      const transient = this.liveNativeTransient();
      if (transient && !this.isAmbientAllowed(transient.request)) {
        this.hideNativeTransient();
      }
      if (this.nativeProgress && !this.isAmbientAllowed(this.nativeProgress.request)) {
        this.hideNativeProgress();
      }
      return;
    }
    if (this.active && !this.isAmbientAllowed(this.active.request)) {
      this.hideActive();
    }
    if (this.resumable && !this.isAmbientAllowed(this.resumable)) {
      this.resumable = null;
    }
  }

  show(request: EasySyncNoticeRequest): boolean {
    if (this.disposed) return false;
    // Filter ambient requests before any slot or resumable state is touched:
    // a rejected request never occupies the slot and never restores.
    if (!this.isAmbientAllowed(request)) return false;
    const normalized = { ...request };
    const native = this.isNativeMode();
    this.hideStaleModeHandles(native);
    if (native) return this.showNative(normalized);
    if (normalized.resumable) this.resumable = normalized;

    if (this.active?.request.key === normalized.key) {
      const previousClassName = this.active.request.className;
      this.active.request = normalized;
      this.applyClasses(this.active.handle, normalized.className, previousClassName);
      this.active.handle.setMessage(this.materialize(normalized.message, false));
      this.scheduleExpiry(normalized);
      return true;
    }

    if (this.active && normalized.priority < this.active.request.priority) {
      return false;
    }

    this.hideActive();
    this.display(normalized);
    return true;
  }

  clear(key: string): void {
    if (this.nativeProgress?.request.key === key) this.hideNativeProgress();
    if (this.nativeTransient?.request.key === key) this.hideNativeTransient();
    if (this.resumable?.key === key) this.resumable = null;
    if (this.active?.request.key === key) this.hideActive();
  }

  dispose(): void {
    this.disposed = true;
    this.resumable = null;
    this.hideNativeTransient();
    this.hideNativeProgress();
    this.hideActive();
  }

  private isAmbientAllowed(request: EasySyncNoticeRequest): boolean {
    if (request.category !== "ambient") return true;
    switch (this.notificationPopups) {
      case "off":
        return false;
      case "important":
        return request.priority >= NOTICE_PRIORITY.attention;
      default:
        return true;
    }
  }

  private showNative(request: EasySyncNoticeRequest): boolean {
    if (request.resumable) return this.showNativeProgress(request);

    const active = this.liveNativeTransient();
    if (active && active.request.key === request.key) {
      this.hideNativeTransient();
      this.displayNativeTransient(request);
      return true;
    }
    if (active && request.priority < active.request.priority) return false;
    if (
      !active
      && this.nativeProgress
      && request.priority < this.nativeProgress.request.priority
    ) {
      return false;
    }
    if (active) this.hideNativeTransient();
    this.displayNativeTransient(request);
    return true;
  }

  private showNativeProgress(request: EasySyncNoticeRequest): boolean {
    const message = this.materialize(request.message, true);
    if (this.nativeProgress?.request.key === request.key) {
      if (this.nativeProgress.handle.isHidden?.() !== true) {
        this.nativeProgress.request = request;
        this.nativeProgress.handle.setMessage(message);
        return true;
      }
      // The user dismissed this notice (or the host dropped it); rebuild the
      // persistent progress handle instead of updating a dead one.
      this.nativeProgress = null;
    }
    if (this.nativeProgress) this.hideNativeProgress();
    const durationMs = request.durationMs ?? DEFAULT_NOTICE_DURATION_MS;
    const handle = this.factory(message, durationMs);
    this.nativeProgress = { request, handle };
    return true;
  }

  private displayNativeTransient(request: EasySyncNoticeRequest): void {
    const durationMs = request.durationMs ?? DEFAULT_NOTICE_DURATION_MS;
    const handle = this.factory(
      this.materialize(request.message, true),
      durationMs,
    );
    this.nativeTransient = { request, handle };
  }

  private liveNativeTransient(): ActiveNotice | null {
    if (this.nativeTransient?.handle.isHidden?.()) {
      this.nativeTransient = null;
    }
    return this.nativeTransient;
  }

  private hideNativeTransient(): void {
    if (this.nativeTransient) this.nativeTransient.handle.hide();
    this.nativeTransient = null;
  }

  private hideNativeProgress(): void {
    if (this.nativeProgress) this.nativeProgress.handle.hide();
    this.nativeProgress = null;
  }

  private display(request: EasySyncNoticeRequest): void {
    const handle = this.factory(this.materialize(request.message, false), 0);
    this.applyClasses(handle, request.className);
    this.active = { request, handle };
    this.scheduleExpiry(request);
  }

  private materialize(
    message: EasySyncNoticeRequest["message"],
    native: boolean,
  ): EasySyncNoticeMessage {
    return typeof message === "function" ? message(native) : message;
  }

  private applyClasses(
    handle: EasySyncNoticeHandle,
    className?: string,
    previousClassName?: string,
  ): void {
    const element = handle.noticeEl ?? handle.messageEl;
    if (!element) return;
    element.classList.add("easy-sync-notice");
    if (previousClassName && previousClassName !== className) {
      element.classList.remove(previousClassName);
    }
    if (className) element.classList.add(className);
  }

  private scheduleExpiry(request: EasySyncNoticeRequest): void {
    compatClearTimeout(this.expiryTimer);
    this.expiryTimer = null;
    const durationMs = request.durationMs ?? DEFAULT_NOTICE_DURATION_MS;
    if (durationMs <= 0) return;
    this.expiryTimer = compatSetTimeout(() => {
      this.expiryTimer = null;
      const expiredKey = this.active?.request.key;
      this.hideActive();
      if (this.resumable && this.resumable.key !== expiredKey) {
        this.display(this.resumable);
      }
    }, durationMs);
  }

  private hideActive(): void {
    compatClearTimeout(this.expiryTimer);
    this.expiryTimer = null;
    if (this.active) {
      this.hideImmediately(this.active.handle);
      this.active.handle.hide();
    }
    this.active = null;
  }

  /**
   * Obsidian keeps a hidden Notice in the DOM briefly for its exit animation.
   * Collapse the old host before creating the replacement so two EasySync
   * messages never compete visually during that transition.
   */
  private hideImmediately(handle: EasySyncNoticeHandle): void {
    const element = handle.noticeEl ?? handle.messageEl;
    if (!element) return;
    element.classList.add("easy-sync-notice-hidden");
    const host = typeof element.closest === "function"
      ? element.closest<HTMLElement>(".notice")
      : null;
    if (host && host !== element) host.classList.add("easy-sync-notice-hidden");
  }
}
