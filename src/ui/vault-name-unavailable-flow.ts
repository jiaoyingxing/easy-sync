/**
 * Navigation for the lightweight repository-name-unavailable alert.
 *
 * The host supplies only narrow collaborators: the alert chooses the visible
 * exits, then this flow opens the host vault manager, reopens the existing
 * join list, or asks the host to retry on a later turn after the current run
 * has released its lock. No repository state is written here.
 */
import type { App } from "obsidian";
import type { LocaleStrings } from "../i18n/types";
import { compatSetTimeout } from "../obsidian-compat";
import type { FirstRemoteScopeNameUnavailableReason } from "../sync/vault-name-following";
import type { EasySyncNoticeCenter } from "./notice-center";
import { VaultJoinRepositoryListModal } from "./vault-join-repository-list-modal";
import {
  VaultNameUnavailableModal,
  type VaultNameUnavailableNotice,
} from "./vault-name-unavailable-modal";
import { openHostVaultManager } from "./vault-rename-row";

type Translate = (
  key: keyof LocaleStrings,
  params?: Record<string, string | number>,
) => string;

interface VaultNameUnavailableHost {
  readonly app: App;
  readonly i18n: { t: Translate };
  readonly noticeCenter: EasySyncNoticeCenter;
  startManualSync(): Promise<void>;
}

/** One alert flow for in-flow inspect details and run-level refusal reasons. */
export async function presentVaultNameUnavailableFlow(
  host: VaultNameUnavailableHost,
  notice: VaultNameUnavailableNotice,
  joinRepositories: readonly string[] = [],
): Promise<void> {
  const t: Translate = (key, params) => host.i18n.t(key, params);
  const action = await new VaultNameUnavailableModal(
    host.app,
    t,
    notice,
  ).awaitAction();
  if (action === "dismiss") return;
  if (action === "secondary") {
    openHostVaultManager(host.app);
    return;
  }
  switch (notice.reason) {
    case "case-conflict":
      await openVaultJoinRepositoryList(host, joinRepositories);
      return;
    case "rename-in-progress":
    case "name-taken":
    case "state-changed":
      compatSetTimeout(() => {
        void host.startManualSync();
      }, 0);
      return;
    default:
      openHostVaultManager(host.app);
  }
}

/** Run-level refusals map to the agreed D/E exits; an unclassified legacy flag stays generic. */
export function presentRunLevelVaultNameUnavailable(
  host: VaultNameUnavailableHost,
  reason: FirstRemoteScopeNameUnavailableReason | undefined,
): Promise<void> {
  const notice: VaultNameUnavailableNotice =
    reason === "name-taken"
      ? { reason: "name-taken" }
      : reason === "claimed" || reason === "not-joinable"
        ? { reason: "state-changed" }
        : { reason: "generic", name: host.app.vault.getName() };
  return presentVaultNameUnavailableFlow(host, notice);
}

/** Open the existing repo-name list from the already-observed repositories. */
export async function openVaultJoinRepositoryList(
  host: Pick<VaultNameUnavailableHost, "app" | "i18n" | "noticeCenter">,
  repositories: readonly string[],
): Promise<void> {
  const t: Translate = (key, params) => host.i18n.t(key, params);
  await new VaultJoinRepositoryListModal(host.app, {
    title: t("vaultJoin.listTitle"),
    guideSteps: [
      t("vaultJoin.listGuideStepRename"),
      t("vaultJoin.listGuideStepSync"),
    ],
    empty: t("vaultJoin.listEmpty"),
    rows: [...repositories],
    copiedNotice: t("vaultJoin.nameCopied"),
    copyUnavailableNotice: t("vaultJoin.copyUnavailable"),
    openVaultManagerLabel: t("syncView.vaultRename.goRename"),
  }, host.noticeCenter).awaitAction();
}
