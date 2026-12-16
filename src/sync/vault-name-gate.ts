/**
 * Sync-round gate adapter for cloud repository-name following.
 *
 * Keeps the executor's wiring to one call: the gate owns the durable pending
 * row, one-shot notice wording/priority and the zero-file-action stop result.
 */

import type { LocaleStrings } from "../i18n/types";
import type { PendingIssue } from "./state-manager";
import { SyncActionType, type SyncScope } from "./types";
import {
  VAULT_NAME_PENDING_ISSUE_PATH,
  type VaultNameFollowingController,
} from "./vault-name-following";

const VAULT_RENAME_NOTICE_PRIORITY = 40;

interface VaultNameGateState {
  readonly isV2StateActive: boolean;
  readonly remoteScope: SyncScope | null;
  readonly pendingIssues: readonly PendingIssue[];
  reconcilePendingIssues(
    issues: PendingIssue[],
    resolvedPaths: Iterable<string>,
  ): Promise<void>;
}

interface VaultNameGateNotice {
  key: string;
  message: string;
  priority: number;
  durationMs: number;
  category: "safety";
}

interface VaultNameGateDeps {
  controller: VaultNameFollowingController | null;
  state: VaultNameGateState;
  t: (key: keyof LocaleStrings, params?: Record<string, string | number>) => string;
  showNotice: (notice: VaultNameGateNotice) => unknown;
  warn?: (message: string, data: Record<string, unknown>) => void;
  log?: (message: string, data: Record<string, unknown>) => void;
  /** Present only for the post-scope-creation admission check of a first sync. */
  scopeOverride?: SyncScope;
  failClosedOnFallback?: boolean;
}

interface VaultNameGateResult {
  vaultNameFollowingPending?: boolean;
  message: string;
}

export async function runVaultNameFollowingGate<
  T extends VaultNameGateResult,
>(
  deps: VaultNameGateDeps,
  result: T,
): Promise<{ terminated: T } | { terminated: null }> {
  const { controller, state, t, showNotice } = deps;
  if (!controller) return { terminated: null };
  const scope = deps.scopeOverride
    ?? (state.isV2StateActive ? state.remoteScope : null);
  if (!scope) return { terminated: null };
  const outcome = await controller.evaluate(scope);
  if (outcome.kind === "fallback-existing-recovery") {
    const fallbackReason = outcome.reason;
    deps.warn?.("vault-name gate deferred to the existing recovery path", {
      reason: fallbackReason,
      mutations: 0,
    });
    if (
      deps.failClosedOnFallback === true
      || fallbackReason !== "vault-folder-unavailable"
    ) {
      throw new Error(`Cloud repository name is unavailable (${fallbackReason})`);
    }
    await state.reconcilePendingIssues([], [VAULT_NAME_PENDING_ISSUE_PATH]);
    return { terminated: null };
  }
  if (outcome.kind === "proceed") {
    await state.reconcilePendingIssues([], [VAULT_NAME_PENDING_ISSUE_PATH]);
    if (outcome.successNoticeName) {
      showNotice({
        key: "vault-rename-success",
        message: t("notice.vaultRename.success", {
          name: outcome.successNoticeName,
        }),
        priority: VAULT_RENAME_NOTICE_PRIORITY,
        durationMs: 8_000,
        category: "safety",
      });
    }
    return { terminated: null };
  }
  const external = outcome.kind === "external-cloud-rename";
  const issueCode = external
    ? "vault-name-external" as const
    : outcome.kind === "wait-local-rename"
      ? "vault-name-following" as const
      : "vault-name-occupied" as const;
  const targetName = external ? outcome.liveName : outcome.targetName;
  const originalName = external
    ? outcome.canonicalName
    : outcome.kind === "rename-occupied"
      ? outcome.originalName
      : undefined;
  const existing = state.pendingIssues.find(
    (issue) => issue.path === VAULT_NAME_PENDING_ISSUE_PATH,
  );
  const sameRow = existing?.issueCode === issueCode
    && existing.vaultRename?.targetName === targetName
    && existing.vaultRename?.originalName === originalName;
  const issue: PendingIssue = {
    path: VAULT_NAME_PENDING_ISSUE_PATH,
    actionType: SyncActionType.RetryLater,
    issueCode,
    reason: t(
      external
        ? "syncView.vaultRename.externalLine1"
        : outcome.kind === "wait-local-rename"
          ? "syncView.vaultRename.followLine1"
          : "syncView.vaultRename.occupiedLine1",
      external
        ? { target: targetName, original: originalName ?? "" }
        : { target: targetName },
    ),
    updatedAt: sameRow && existing ? existing.updatedAt : Date.now(),
    vaultRename: {
      targetName,
      ...(originalName !== undefined ? { originalName } : {}),
    },
  };
  await state.reconcilePendingIssues([issue], []);
  if (outcome.shouldNotify) {
    showNotice({
      key: outcome.kind === "wait-local-rename"
        ? "vault-rename-follow"
        : outcome.kind === "rename-occupied"
          ? "vault-rename-occupied"
          : "vault-rename-external",
      message: t(
        external
          ? "notice.vaultRename.external"
          : outcome.kind === "wait-local-rename"
            ? "notice.vaultRename.follow"
            : "notice.vaultRename.occupied",
        { name: targetName },
      ),
      priority: VAULT_RENAME_NOTICE_PRIORITY,
      durationMs: 8_000,
      category: "safety",
    });
  }
  result.vaultNameFollowingPending = true;
  result.message = t("result.vaultRenamePending");
  deps.log?.("sync round waiting on vault rename", {
    outcome: outcome.kind,
    mutations: 0,
  });
  return { terminated: result };
}
