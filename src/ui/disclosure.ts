/**
 * Shared native disclosure used by the folder-subtree review and the
 * unfinished-operation evidence block.
 *
 * The host's default `<details>` summary renders at body size, which reads as
 * a heading and competes with the decision below it. This helper keeps the
 * native element (keyboard, screen readers and mobile all keep working) but
 * applies the shared 13px muted summary and the host's own chevron icon, which
 * swaps on toggle. Both call sites must use this helper so the disclosure
 * never drifts back to two different visual weights.
 */
import { setIcon } from "obsidian";

export function createEasySyncDisclosure(
  parent: HTMLElement,
  summaryText: string,
  extraClass?: string,
): HTMLDetailsElement {
  const details = parent.createEl("details", {
    cls: "easy-sync-disclosure",
  });
  if (extraClass) details.addClass(extraClass);
  const summary = details.createEl("summary");
  const icon = summary.createSpan({ cls: "easy-sync-disclosure-icon" });
  setIcon(icon, "chevron-right");
  summary.createSpan({ text: summaryText });
  details.addEventListener("toggle", () => {
    setIcon(icon, details.open ? "chevron-down" : "chevron-right");
  });
  return details;
}
