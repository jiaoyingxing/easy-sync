import { ButtonComponent, requireApiVersion } from "obsidian";

/**
 * Two destructive tiers, chosen by consequence rather than by where the button
 * sits (2026-11-27 user decision):
 *
 * - `applyDestructivePrimaryButton` — the action deletes user files or
 *   overwrites the only surviving copy. Renders as the host's solid tier
 *   (`setDestructive().setCta()`: filled red, white label).
 * - `applyDestructiveButton` — the action only clears rebuildable local
 *   state, unbinds a cloud, or signs out. Renders as the host's tinted tier
 *   (`setDestructive()` alone: 10% red wash, red label).
 *
 * Both go through `ButtonComponent.setDestructive()` on Obsidian 1.13.0+.
 * The old-host fallback uses an EasySync-owned class rather than the retired
 * `mod-warning` class: the host demotes `.is-mobile button.mod-warning` to a
 * neutral fill, so that fallback reads as grey on phones.
 */
function applyDestructiveTier(button: ButtonComponent): void {
  if (requireApiVersion("1.13.0")) {
    button.setDestructive();
    return;
  }
  button.buttonEl.addClass("easy-sync-destructive-legacy");
}

export function applyDestructiveButton(button: ButtonComponent): ButtonComponent {
  applyDestructiveTier(button);
  return button;
}

/** Solid destructive tier — for actions that destroy user files. */
export function applyDestructivePrimaryButton(
  button: ButtonComponent,
): ButtonComponent {
  applyDestructiveTier(button);
  button.setCta();
  return button;
}
