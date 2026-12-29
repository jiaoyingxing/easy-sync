import { setIcon, setTooltip, type IconName } from "obsidian";

/** Labels and handlers shared by the legacy in-page toolbar and the native More menu. */
export interface SyncViewToolbarLabels {
  history: string;
  settings: string;
  feedback: string;
  openScopeManage: string;
  expandAll: string;
  collapseAll: string;
}

export interface SyncViewToolbarActionHandlers {
  onHistory: () => void;
  onSettings: () => void;
  onFeedback: () => void;
  onOpenScopeManage: () => void;
  onToggleAllDetails: () => void;
}

interface NativeViewToolbarButtons {
  history: HTMLButtonElement;
  collapse: HTMLButtonElement;
}

/**
 * Obsidian 1.16.2 on a phone with Native interface on presents sidebar view
 * actions through the host's native More options button. Registering through
 * ItemView.addAction lets the host own that menu and its safe-area placement;
 * hand-built `.nav-header` rows stay underneath the native bar.
 */
export function usesHostNativeViewActions(
  app: unknown,
  isMobile: boolean,
): boolean {
  if (!isMobile) return false;
  const nativeChrome = (app as {
    nativeChrome?: { isShown?: () => boolean };
  } | null | undefined)?.nativeChrome;
  return typeof nativeChrome?.isShown === "function" && nativeChrome.isShown();
}

/**
 * Register the five actions through the public ItemView API. addAction
 * prepends, so register in reverse visible order: history, feedback, settings,
 * scope management, expand/collapse.
 */
export function registerHostNativeViewActions(
  addAction: (
    icon: IconName,
    title: string,
    callback: (evt: MouseEvent) => unknown,
  ) => HTMLElement,
  labels: SyncViewToolbarLabels,
  expand: boolean,
  handlers: SyncViewToolbarActionHandlers,
): NativeViewToolbarButtons {
  const add = (icon: IconName, title: string, callback: () => void) =>
    addAction(icon, title, callback) as HTMLButtonElement;
  const collapse = add(
    expand ? "chevrons-up-down" : "chevrons-down-up",
    expand ? labels.expandAll : labels.collapseAll,
    handlers.onToggleAllDetails,
  );
  add(
    "sliders-horizontal",
    labels.openScopeManage,
    handlers.onOpenScopeManage,
  );
  add("settings", labels.settings, handlers.onSettings);
  add("circle-question-mark", labels.feedback, handlers.onFeedback);
  const history = add("history", labels.history, handlers.onHistory);
  return { history, collapse };
}

export function updateNativeHistoryButtonPresentation(
  button: HTMLButtonElement | null,
  expanded: boolean,
): void {
  if (!button) return;
  button.setAttr("aria-pressed", String(expanded));
  button.toggleClass("is-active", expanded);
}

/** The native drawer's bottom strip reserves the bar's safe area and is the
 *  live anchor for the mobile speed chip after the hand-built toolbar leaves. */
export function findNativeDrawerBottomAnchor(
  contentEl: HTMLElement,
): HTMLElement | null {
  const drawer = typeof contentEl.closest === "function"
    ? contentEl.closest<HTMLElement>(".workspace-drawer")
    : null;
  return drawer?.querySelector<HTMLElement>(".workspace-drawer-bottom-strip")
    ?? null;
}

export function updateToolbarCollapseButton(
  button: HTMLButtonElement | null,
  expand: boolean,
  labels: Pick<SyncViewToolbarLabels, "expandAll" | "collapseAll">,
): void {
  if (!button) return;
  const icon = expand ? "chevrons-up-down" : "chevrons-down-up";
  const label = expand ? labels.expandAll : labels.collapseAll;
  setIcon(button, icon);
  setTooltip(button, label);
  button.ariaLabel = label;
}

function createLegacyIconButton(
  container: HTMLElement,
  icon: string,
  label: string,
  onClick: () => void,
  pressed?: boolean,
): HTMLButtonElement {
  const button = container.createEl("button", {
    cls: "clickable-icon nav-action-button",
    attr: { "aria-label": label, type: "button" },
  });
  if (pressed !== undefined) {
    button.setAttr("aria-pressed", String(pressed));
    button.toggleClass("is-active", pressed);
  }
  setIcon(button, icon);
  setTooltip(button, label);
  button.addEventListener("click", onClick);
  return button;
}

/** The pre-native sidebar toolbar: desktop keeps this exact in-page host takeover;
 *  mobile without Native interface also keeps it as the only visible action row. */
export function renderLegacySyncViewToolbar(
  container: HTMLElement,
  labels: SyncViewToolbarLabels,
  state: { historyExpanded: boolean; expand: boolean },
  handlers: SyncViewToolbarActionHandlers,
): { collapse: HTMLButtonElement } {
  const toolbar = container.createDiv("nav-header");
  const buttons = toolbar.createDiv("nav-buttons-container");
  createLegacyIconButton(
    buttons,
    "history",
    labels.history,
    handlers.onHistory,
    state.historyExpanded,
  );
  createLegacyIconButton(
    buttons,
    "circle-question-mark",
    labels.feedback,
    handlers.onFeedback,
  );
  createLegacyIconButton(buttons, "settings", labels.settings, handlers.onSettings);
  createLegacyIconButton(
    buttons,
    "sliders-horizontal",
    labels.openScopeManage,
    handlers.onOpenScopeManage,
  );
  const collapse = createLegacyIconButton(
    buttons,
    state.expand ? "chevrons-up-down" : "chevrons-down-up",
    state.expand ? labels.expandAll : labels.collapseAll,
    handlers.onToggleAllDetails,
  );
  return { collapse };
}
