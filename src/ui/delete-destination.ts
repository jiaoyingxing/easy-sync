/**
 * One sentence stating where a deletion puts the bytes.
 *
 * This is the only consequence every deletion dialog needs to show: it is the
 * one fact the user cannot infer from the row, and it changes with the cloud
 * provider (OneDrive has a recycle bin, WebDAV does not) and with Obsidian's
 * own "Deleted files" setting for local deletions (system trash, Obsidian
 * trash, or permanent). Dialogs keep the title and the action word; this
 * helper supplies the body line so every delete confirmation says the same
 * thing the same way.
 */
import type { Vault } from "obsidian";
import type { I18nFn } from "./confirm-modal";

type DeleteSubject = "file" | "folder" | "localFiles";

type TrashOption = "system" | "local" | "none";

function readTrashOption(vault: Vault): TrashOption {
  // `getConfig` is the host's documented settings read; it is not part of the
  // public Vault typings, so cast exactly like the language detection does.
  // Keep the call on the vault receiver: the host implementation reads
  // `this.config`, so extracting the method first turns it into an unbound
  // call that throws on every render of a pending-delete row (2026-12-03
  // field: sync panel body blank with six pending deletes).
  // The cast uses a method signature (not a function-typed property) so the
  // repo's `@typescript-eslint/unbound-method` gate would reject a future
  // extraction instead of letting it slip through.
  const option = (
    vault as Vault & { getConfig?(key: string): string | undefined }
  ).getConfig?.("trashOption");
  // Obsidian's default is the system trash. An unknown value keeps that
  // default instead of claiming a permanence the host did not confirm.
  return option === "local" || option === "none" ? option : "system";
}

/**
 * The body line for a local deletion. `subject` selects the noun (file,
 * folder, or the batch's "local files"); the destination follows the host's
 * current trash setting.
 */
export function localDeleteDestinationLine(
  vault: Vault,
  subject: DeleteSubject,
  t: I18nFn,
): string {
  const option = readTrashOption(vault);
  const key = option === "local"
    ? "delete.destination.local.obsidianTrash"
    : option === "none"
      ? "delete.destination.local.permanent"
      : "delete.destination.local.systemTrash";
  return t(key, { subject: t(`delete.subject.${subject}`) });
}

/**
 * The body line for a cloud deletion. OneDrive moves the item to its recycle
 * bin; WebDAV has no recycle bin, so the line says "permanently deleted".
 * `subject` selects file/folder; the helper adds the "cloud" qualifier for
 * WebDAV, where the side is not obvious from the provider name alone.
 */
export function cloudDeleteDestinationLine(
  provider: "onedrive" | "webdav",
  subject: Exclude<DeleteSubject, "localFiles">,
  t: I18nFn,
): string {
  if (subject === "folder") {
    return t(provider === "webdav"
      ? "delete.destination.cloud.webDavFolder"
      : "delete.destination.cloud.oneDriveFolder");
  }
  const key = provider === "webdav"
    ? "delete.destination.cloud.webDav"
    : "delete.destination.cloud.oneDrive";
  const subjectKey = provider === "webdav" ? "cloudFile" : "file";
  return t(key, { subject: t(`delete.subject.${subjectKey}`) });
}
