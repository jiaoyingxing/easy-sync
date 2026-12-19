import { setIcon } from "obsidian";
import type { LocaleStrings } from "../i18n/types";

type MissingRepositoryTranslator = (
  key: keyof LocaleStrings,
  params?: Record<string, string | number>,
) => string;

/**
 * The sidebar's durable "cloud repository missing" prompt. It is not a sync
 * plan: the two buttons retry the connection or open the new-repository gate.
 * Only the new-repository action may lead to creation; retry is read-only.
 */
export function renderMissingCloudRepositorySection(
  container: HTMLElement,
  t: MissingRepositoryTranslator,
  actions: {
    onRetry: () => void;
    onCreate: () => void;
  },
): void {
  const section = container.createDiv("easy-sync-section");
  section.setAttribute("role", "group");
  section.setAttribute("aria-label", t("syncView.cloudRepoMissing.title"));
  const panel = section.createDiv(
    "easy-sync-section-body easy-sync-section-content",
  );
  const object = panel.createDiv("easy-sync-plan-object");
  const head = object.createDiv("easy-sync-plan-object-head");
  const icon = head.createSpan("easy-sync-plan-object-icon");
  setIcon(icon, "alert-triangle");
  head.createSpan("easy-sync-plan-object-title").setText(
    t("syncView.cloudRepoMissing.title"),
  );
  object.createDiv("easy-sync-plan-object-desc").setText(
    t("syncView.cloudRepoMissing.description"),
  );
  const actionRow = object.createDiv(
    "easy-sync-item-actions easy-sync-plan-object-actions",
  );
  const retry = actionRow.createEl("button", {
    cls: "easy-sync-action-chip is-accent",
    attr: { type: "button" },
    text: t("syncView.cloudRepoMissing.retry"),
  });
  retry.addEventListener("click", () => actions.onRetry());
  const create = actionRow.createEl("button", {
    cls: "easy-sync-action-chip",
    attr: { type: "button" },
    text: t("syncView.cloudRepoMissing.create"),
  });
  create.addEventListener("click", () => actions.onCreate());
}
