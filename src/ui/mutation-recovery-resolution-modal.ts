import type { App } from "obsidian";
import { compareCommunityPluginVersions } from "../sync/community-plugin-bundle";
import type {
  CommunityPluginBundleFilePresentationV1,
  CommunityPluginBundleManifestIdentityV1,
  CommunityPluginBundleReviewBlockReasonV1,
  ManualMutationResolutionChoiceV1,
  ManualMutationResolutionLocalFactV1,
  ManualMutationResolutionRemoteFactV1,
  ManualMutationResolutionSnapshotV1,
} from "../sync/types";
import { ConfirmModal, type I18nFn } from "./confirm-modal";
import { createEasySyncDisclosure } from "./disclosure";
import { EasySyncModal } from "./easy-sync-modal";
import { computeDisplayDiff } from "../diff-engine";
import {
  resolveOrdinaryResolutionActions,
} from "./mutation-recovery-presentation";
import {
  MAX_FALLBACK_PREVIEW_LINES,
  MAX_TEXT_DIFF_BYTES_PER_SIDE,
  renderDisplayDiff,
  sameVisibleText,
} from "./diff-view-renderer";
import {
  FileComparisonModal,
  formatFileSize,
  type FileComparisonAction,
  type FileComparisonRow,
} from "./file-comparison-modal";
import {
  formatUserDateTimeFull,
  type UserTimeLanguage,
} from "./user-time-format";

type MutationResolutionSnapshot = Readonly<ManualMutationResolutionSnapshotV1>;
type MutationResolutionSnapshotInput =
  | MutationResolutionSnapshot
  | Promise<MutationResolutionSnapshot | null>;

function isSnapshotPromise(
  input: MutationResolutionSnapshotInput,
): input is Promise<MutationResolutionSnapshot | null> {
  return typeof (input as Promise<MutationResolutionSnapshot | null>).then
    === "function";
}

function fileFactText(
  fact: Readonly<
    ManualMutationResolutionLocalFactV1 | ManualMutationResolutionRemoteFactV1
  > | undefined,
  t: I18nFn,
  language: UserTimeLanguage,
): string {
  if (!fact?.exists) return t("syncView.mutationResolution.missing");
  const size = fact.size !== undefined ? formatFileSize(fact.size) : "—";
  if (
    fact.mtime !== undefined
    && Number.isFinite(fact.mtime)
    && fact.mtime > 0
  ) {
    return t("syncView.mutationResolution.presentWithTime", {
      size,
      time: formatUserDateTimeFull(fact.mtime, language),
    });
  }
  return t("syncView.mutationResolution.present", { size });
}

function factIsNewer(
  fact: Readonly<
    ManualMutationResolutionLocalFactV1 | ManualMutationResolutionRemoteFactV1
  > | undefined,
  other: Readonly<
    ManualMutationResolutionLocalFactV1 | ManualMutationResolutionRemoteFactV1
  > | undefined,
): boolean {
  return fact?.exists === true
    && other?.exists === true
    && fact.mtime !== undefined
    && other.mtime !== undefined
    && Number.isFinite(fact.mtime)
    && Number.isFinite(other.mtime)
    && fact.mtime > 0
    && other.mtime > 0
    && fact.mtime > other.mtime;
}

function bundleReasonText(
  reason: CommunityPluginBundleReviewBlockReasonV1,
  t: I18nFn,
): string {
  return t(`syncView.pluginBundleReview.reason.${reason}`);
}

/** Whether a bundle keep-side choice needs the version-mismatch confirmation.
 *  Uses the same SemVer comparison as the plan-level guard (finding ②) and
 *  proceeds without confirmation for unparseable versions (comparison null),
 *  keeping the gate best-effort like the guard. Pure so the downgrade /
 *  overwrite gate has a behaviour-level test. */
export function requiresBundleVersionConfirmation(
  choice: ManualMutationResolutionChoiceV1,
  comparison: number | null,
): boolean {
  if (comparison === null) return false;
  return (choice === "keep-remote" && comparison > 0)
    || (choice === "keep-local" && comparison < 0);
}

/** Local side value shown in the bundle overview (version for manifest, mtime for others). */
function bundleLocalText(
  fact: Readonly<ManualMutationResolutionLocalFactV1> | undefined,
  file: Readonly<CommunityPluginBundleFilePresentationV1> | undefined,
  t: I18nFn,
  language: UserTimeLanguage,
): string {
  if (!fact?.exists) return t("syncView.mutationResolution.missing");
  if (
    file?.localMtime !== undefined
    && Number.isFinite(file.localMtime)
    && file.localMtime > 0
  ) {
    return formatUserDateTimeFull(file.localMtime, language);
  }
  return fact.size !== undefined ? formatFileSize(fact.size) : "—";
}

/** Remote side value shown in the bundle overview. */
function bundleRemoteText(
  fact: Readonly<ManualMutationResolutionRemoteFactV1> | undefined,
  file: Readonly<CommunityPluginBundleFilePresentationV1> | undefined,
  t: I18nFn,
  language: UserTimeLanguage,
): string {
  if (!fact?.exists) return t("syncView.mutationResolution.missing");
  if (
    file?.remoteMtime !== undefined
    && Number.isFinite(file.remoteMtime)
    && file.remoteMtime > 0
  ) {
    return formatUserDateTimeFull(file.remoteMtime, language);
  }
  return fact.size !== undefined ? formatFileSize(fact.size) : "—";
}

/** One side's declared manifest identity as it reads inside a sentence:
 *  the display name when the manifest carries one, then the logical id. */
function bundleManifestIdentityText(
  identity: Readonly<CommunityPluginBundleManifestIdentityV1>,
  t: I18nFn,
): string {
  const name = identity.name?.trim();
  return name && name !== identity.id
    ? t("syncView.pluginBundleReview.identityWithName", {
        name,
        id: identity.id,
      })
    : identity.id;
}

/**
 * Recovery-specific adapter for the shared local/cloud comparison surface.
 * It only returns a reviewed choice; the ledger recheck and mutations remain
 * in SyncExecutor.
 */
export class MutationRecoveryResolutionModal extends FileComparisonModal<ManualMutationResolutionChoiceV1 | null> {
  /** Set when the modal closed while the snapshot promise was still loading;
   *  the late `onOpen` continuation must not render into a closed modal. */
  private loadAbandoned = false;
  private snapshot: MutationResolutionSnapshot | null;
  private pendingSnapshot: Promise<MutationResolutionSnapshot | null> | null;
  private snapshotUnavailable = false;

  constructor(
    app: App,
    snapshot: MutationResolutionSnapshotInput,
    private readonly t: I18nFn,
    private readonly language: UserTimeLanguage,
    private readonly getFileDiff?: (
      pluginId: string,
      path: string,
    ) => Promise<BundleFileDiffData | null>,
  ) {
    super(app);
    this.snapshot = isSnapshotPromise(snapshot) ? null : snapshot;
    this.pendingSnapshot = isSnapshotPromise(snapshot) ? snapshot : null;
  }

  awaitChoice(): Promise<ManualMutationResolutionChoiceV1 | null> {
    return this.awaitResult();
  }

  /** One review modal at a time: same target rejected, another replaces. A
   *  promise-snapshot open has no target yet, so its key is null and a second
   *  promise-snapshot open is rejected instead of replacing. */
  override open(): void {
    const key = this.snapshot?.path ?? null;
    if (!this.takeOverSingleInstance(key, { replace: true })) {
      // The awaiting caller registered its resolver before open(); settle as
      // "nothing chosen" instead of leaving the promise hanging.
      this.settle(null);
      return;
    }
    super.open();
  }

  async onOpen(): Promise<void> {
    await super.onOpen();
    const pendingSnapshot = this.pendingSnapshot;
    if (!pendingSnapshot) return;

    let snapshot: MutationResolutionSnapshot | null = null;
    try {
      snapshot = await pendingSnapshot;
    } catch {
      this.snapshotUnavailable = true;
    }
    if (this.loadAbandoned) return;

    this.pendingSnapshot = null;
    this.snapshot = snapshot;
    if (!snapshot) this.snapshotUnavailable = true;
    await this.refreshComparison();
  }

  protected renderComparison(): void {
    const body = this.comparisonBodyEl;
    const snapshot = this.snapshot;
    if (!snapshot) {
      // Loading / unavailable: keep the official modal-title slot stable, only
      // the body copy switches. No bottom actions — the host close X is the
      // only exit (a lone "cancel" button here is meaningless).
      this.setTitle(this.t("syncView.pluginBundleReview.title"));
      body.createEl("p", {
        text: this.t(this.snapshotUnavailable
          ? "syncView.pluginBundleReview.loadUnavailable"
          : "syncView.pluginBundleReview.loading"),
        cls: "easy-sync-detail-reason",
      });
      return;
    }

    const bundle = snapshot.bundleReview;
    this.setTitle(this.t(bundle
      ? "syncView.pluginBundleReview.title"
      : "syncView.mutationResolution.title"));
    if (bundle) {
      body.createEl("p", {
        text: this.t("syncView.pluginBundleReview.description", {
          name: bundle.displayName ?? bundle.pluginId,
        }),
        cls: "easy-sync-detail-reason",
      });
    }

    if (bundle) {
      this.renderBundleOverview(snapshot);
    } else {
      // One line states why this review exists. It sits in the body, not the
      // collapsed evidence: the relabelled actions are operations, so nothing
      // else on the first screen explains the interrupted outcome. The path
      // stays in the table only (2026-08-16 P1 decision), so no {path} here.
      body.createEl("p", {
        text: this.t("syncView.mutationResolution.description"),
        cls: "easy-sync-detail-reason",
      });
      this.renderComparisonTable(
        this.t("syncView.mutationResolution.localTitle"),
        this.t("syncView.mutationResolution.remoteTitle"),
        this.buildComparisonRows(),
      ).addClass("easy-sync-comparison-path-table");
      const details = createEasySyncDisclosure(
        body,
        this.t("syncView.mutationResolution.technicalDetails"),
        "easy-sync-comparison-evidence",
      );
      const detailList = details.createEl("ul");
      detailList.createEl("li", {
        text: this.t("syncView.mutationResolution.previousAction", {
          action: this.t(
            `syncView.mutationResolution.action.${snapshot.previousAction}`,
          ),
        }),
      });
      detailList.createEl("li", {
        text: this.t("syncView.mutationResolution.operationId", {
          value: snapshot.sourceOperationId,
        }),
      });
      // 每条事实一行：长哈希本来就折行，分行后不需要任何分隔符，也不
      // 依赖中英标点差异（2026-12-10 用户同意：中间点改成分行展示）。
      for (const fact of snapshot.local.filter((item) => item.exists)) {
        const row = detailList.createEl("li");
        row.createDiv({ text: fact.path });
        row.createDiv({ text: `SHA-256 ${fact.hash}` });
      }
      for (const fact of snapshot.remote.filter((item) => item.exists)) {
        const row = detailList.createEl("li");
        row.createDiv({ text: fact.path });
        row.createDiv({ text: `ID ${fact.driveId}` });
        row.createDiv({ text: `eTag ${fact.eTag}` });
        row.createDiv({ text: `SHA-256 ${fact.hash}` });
      }
    }

    if (bundle) {
      this.renderBundleResolutionContent({ body, snapshot, bundle });
      return;
    }

    // Ordinary entries only keep the executable actions; the unavailable
    // side is not rendered as a disabled button. DOM order: the cancel exit
    // first (secondary), then the operations with the CTA last — phones show
    // the CTA on top via the host's column-reverse.
    const ordinaryActions: FileComparisonAction[] = [];
    const labelledActions = resolveOrdinaryResolutionActions(snapshot);
    if (labelledActions) {
      // The label is the operation the button performs, so "keep" can never
      // be shown for an empty side (2026-10-25); move records reuse the same
      // matrix over their two paths (2026-10-31).
      for (const action of labelledActions) {
        ordinaryActions.push({
          label: this.t(action.labelKey),
          ...(action.variant ? { variant: action.variant } : {}),
          onClick: () => this.settle(action.choice),
        });
      }
    }
    if (ordinaryActions.length === 0) {
      const localCount = snapshot.local.filter((fact) => fact.exists).length;
      const remoteCount = snapshot.remote.filter((fact) => fact.exists).length;
      // Never instruct a delete when the engine cannot settle the result:
      // the 2026-10-31 field case lost the local copy to exactly that advice.
      const contentDiverged = Boolean(snapshot.sourcePath)
        && localCount === 1
        && remoteCount === 1;
      body.createEl("p", {
        text: !snapshot.sourcePath
          ? this.t("syncView.mutationResolution.noAvailableActions")
          : contentDiverged
            ? this.t("syncView.mutationResolution.noAvailableActionsMoveDiverged")
            : this.t("syncView.mutationResolution.noAvailableActionsMoveMismatch", {
                localCount,
                remoteCount,
              }),
        cls: "easy-sync-detail-reason",
      });
    } else if (ordinaryActions.length === 1) {
      body.createEl("p", {
        text: this.t("syncView.mutationResolution.singleActionHint"),
        cls: "easy-sync-detail-reason",
      });
    }
    this.renderFileComparisonActions([
      {
        label: this.t("confirm.defer"),
        onClick: () => this.settle(null),
      },
      ...ordinaryActions,
    ]);
  }

  /**
   * Bundle-side comparison body: the identity-mismatch notice (or the two
   * direction-unavailable lines plus the read-only sentence) and the
   * keep-side / cancel actions.
   *
   * Contract: `body` is the live comparison body element (threaded by
   * reference, never cloned); `snapshot` and the narrowed `bundle` are
   * read-only inputs. The caller keeps its `if (bundle)` guard and returns
   * right after the call, so this phase returns void — nothing is produced
   * or rebound here, and no field has to flow back.
   */
  private renderBundleResolutionContent(args: {
    body: HTMLElement;
    snapshot: MutationResolutionSnapshot;
    bundle: NonNullable<MutationResolutionSnapshot["bundleReview"]>;
  }): void {
    const { body, snapshot, bundle } = args;
    // The directory holds two different plugins on the two sides. Both sides
    // are complete bundles, so each keep-side choice is executable — but the
    // user must see WHICH plugins they are choosing between, otherwise a
    // keep-side click silently replaces one plugin with another. The notice
    // names both identities in place of the two generic "side unavailable"
    // lines (those only appear when a direction really is unavailable).
    const localIdentity = snapshot.bundlePresentation?.localIdentity ?? null;
    const remoteIdentity = snapshot.bundlePresentation?.remoteIdentity ?? null;
    const identityDrifted = Boolean(
      localIdentity
      && remoteIdentity
      && localIdentity.id !== remoteIdentity.id,
    );
    if (identityDrifted) {
      body.createEl("p", {
        text: this.t("syncView.pluginBundleReview.identityMismatchNotice", {
          local: bundleManifestIdentityText(localIdentity!, this.t),
          remote: bundleManifestIdentityText(remoteIdentity!, this.t),
        }),
        cls: "easy-sync-comparison-unavailable",
      });
    } else {
      if (!bundle.local.available && bundle.local.reason) {
        body.createEl("p", {
          text: this.t("syncView.pluginBundleReview.directionUnavailable", {
            side: this.t("syncView.mutationResolution.localTitle"),
            reason: bundleReasonText(bundle.local.reason, this.t),
          }),
          cls: "easy-sync-comparison-unavailable",
        });
      }
      if (!bundle.remote.available && bundle.remote.reason) {
        body.createEl("p", {
          text: this.t("syncView.pluginBundleReview.directionUnavailable", {
            side: this.t("syncView.mutationResolution.remoteTitle"),
            reason: bundleReasonText(bundle.remote.reason, this.t),
          }),
          cls: "easy-sync-comparison-unavailable",
        });
      }
      if (!bundle.executionReady) {
        body.createEl("p", {
          text: this.t("syncView.pluginBundleReview.readOnly"),
          cls: "easy-sync-comparison-unavailable",
        });
      }
    }
    const executableChoices = bundle.executableChoices ?? [];
    this.renderFileComparisonActions([
      {
        label: this.t("confirm.defer"),
        onClick: () => this.settle(null),
      },
      {
        label: this.t("syncView.conflict.keepLocal"),
        className: "easy-sync-detail-action-local",
        disabled: !executableChoices.includes("keep-local")
          || !snapshot.keepLocal.available,
        onClick: () => {
          void this.confirmDowngradeIfNeeded(snapshot, "keep-local");
        },
      },
      {
        label: this.t("syncView.conflict.keepRemote"),
        className: "easy-sync-detail-action-remote",
        disabled: !executableChoices.includes("keep-remote")
          || !snapshot.keepRemote.available,
        onClick: () => {
          void this.confirmDowngradeIfNeeded(snapshot, "keep-remote");
        },
      },
    ]);
  }

  override onClose(): void {
    this.loadAbandoned = true;
    this.releaseSingleInstance();
    this.takePendingResolve()?.(null);
  }

  /**
   * Bundle overview: a flat four-column table (file / local / remote /
   * action). The manifest row is always first because it carries the version
   * numbers. Files proven identical from metadata show a muted "identical"
   * marker instead of a "view diff" action; the newer/larger side of a
   * differing row is highlighted with the shared accent color.
   */
  private renderBundleOverview(snapshot: MutationResolutionSnapshot): void {
    const bundle = snapshot.bundleReview!;
    const presentation = snapshot.bundlePresentation;
    const localVersion = presentation?.localVersion ?? null;
    const remoteVersion = presentation?.remoteVersion ?? null;
    // The manifest row goes first (it shows the version numbers); the other
    // members keep their canonical order.
    const orderedPaths = [...bundle.memberPaths].sort((left, right) => {
      const leftIsManifest = left.endsWith("/manifest.json");
      const rightIsManifest = right.endsWith("/manifest.json");
      if (leftIsManifest !== rightIsManifest) return leftIsManifest ? -1 : 1;
      return left.localeCompare(right);
    });
    const table = this.comparisonBodyEl.createEl(
      "table",
      "easy-sync-metadata-table easy-sync-bundle-overview",
    );
    const thead = table.createEl("thead");
    const headerRow = thead.createEl("tr");
    headerRow.createEl("th", { text: this.t("conflictDetail.file") });
    headerRow.createEl("th", { text: this.t("conflictDetail.localLabel") });
    headerRow.createEl("th", { text: this.t("conflictDetail.remoteLabel") });
    headerRow.createEl("th", { text: this.t("syncView.pluginBundleReview.review") });

    const tbody = table.createEl("tbody");
    for (const path of orderedPaths) {
      this.renderBundleOverviewRow({
        path,
        tbody,
        snapshot,
        presentation,
        localVersion,
        remoteVersion,
      });
    }
  }

  /**
   * One bundle-overview row: the name cell, the two value cells (with the
   * newer/larger accent signal) and the diff action or identical marker.
   * The container, snapshot and derived versions come from the caller so
   * the row renders exactly as it did inline.
   */
  private renderBundleOverviewRow(args: {
    path: string;
    tbody: HTMLElement;
    snapshot: MutationResolutionSnapshot;
    presentation: MutationResolutionSnapshot["bundlePresentation"];
    localVersion: string | null;
    remoteVersion: string | null;
  }): void {
    const {
      path,
      tbody,
      snapshot,
      presentation,
      localVersion,
      remoteVersion,
    } = args;
    const row = tbody.createEl("tr");
    const fileName = path.slice(path.lastIndexOf("/") + 1);
    const nameCell = row.createEl("td");
    // Narrow tables: prefer breaking member names after their dots.
    fileName.split(".").forEach((part, index) => {
      if (index > 0) {
        nameCell.appendText(".");
        nameCell.createEl("wbr");
      }
      nameCell.appendText(part);
    });

    const local = snapshot.local.find((fact) => fact.path === path);
    const remote = snapshot.remote.find((fact) => fact.path === path);
    const file = presentation?.files.find((entry) => entry.path === path);

    // Version is only shown for the manifest row; other files show the
    // modified time (matching the "outer = version + mtime" layering).
    const isManifest = fileName === "manifest.json";
    const identical = Boolean(
      local?.exists
      && remote?.exists
      && local.hash === remote.hash,
    );
    const localValue = identical
      ? "—"
      : isManifest && localVersion !== null
        ? this.t("syncView.pluginBundleReview.version", { version: localVersion })
        : bundleLocalText(local, file, this.t, this.language);
    const remoteValue = identical
      ? "—"
      : isManifest && remoteVersion !== null
        ? this.t("syncView.pluginBundleReview.version", { version: remoteVersion })
        : bundleRemoteText(remote, file, this.t, this.language);
    const localCell = row.createEl("td", "easy-sync-meta-col-local");
    localCell.setText(localValue);
    const remoteCell = row.createEl("td", "easy-sync-meta-col-remote");
    remoteCell.setText(remoteValue);

    // Identical rows carry no comparison signal — the "两端一致" marker in
    // the action column already says everything.
    if (!identical) {
      // Manifest: the newer version side gets the accent signal (same as
      // the ordinary conflict-detail metadata table).
      if (isManifest && localVersion !== null && remoteVersion !== null) {
        const comparison = compareCommunityPluginVersions(localVersion, remoteVersion);
        if (comparison !== null && comparison > 0) localCell.addClass("easy-sync-meta-highlight");
        else if (comparison !== null && comparison < 0) remoteCell.addClass("easy-sync-meta-highlight");
      } else {
        const localMtime = file?.localMtime;
        const remoteMtime = file?.remoteMtime;
        if (
          localMtime !== undefined
          && remoteMtime !== undefined
          && localMtime !== remoteMtime
        ) {
          if (localMtime > remoteMtime) localCell.addClass("easy-sync-meta-highlight");
          else remoteCell.addClass("easy-sync-meta-highlight");
        } else {
          const localSize = local?.exists ? local.size : undefined;
          const remoteSize = remote?.exists ? remote.size : undefined;
          if (
            localSize !== undefined
            && remoteSize !== undefined
            && localSize !== remoteSize
          ) {
            if (localSize > remoteSize) localCell.addClass("easy-sync-meta-highlight");
            else remoteCell.addClass("easy-sync-meta-highlight");
          }
        }
      }
    }

    const actionCell = row.createEl("td");
    const canDiff = Boolean(
      local?.exists
      && remote?.exists
      && local.hash !== remote.hash,
    );
    if (canDiff) {
      const button = actionCell.createEl("button", {
        cls: "easy-sync-bundle-diff-link",
        text: this.t("syncView.pluginBundleReview.viewDiff"),
      });
      button.addEventListener("click", () => {
        void this.openBundleFileDiff(snapshot, path);
      });
    } else if (local?.exists && remote?.exists) {
      // Byte-identical on both sides: nothing to review for this member.
      actionCell.createSpan("easy-sync-bundle-identical").setText(
        this.t("syncView.pluginBundleReview.fileIdentical"),
      );
    }
  }

  /**
   * Open a standalone single-file diff dialog (the "sub-dialog") immediately;
   * the diff data loads asynchronously inside the dialog so the user is not
   * left waiting on the overview. It reuses the ordinary conflict-detail
   * loading copy and the shared bounded diff renderer; there are no decision
   * buttons — only the host close X.
   */
  private openBundleFileDiff(
    snapshot: MutationResolutionSnapshot,
    path: string,
  ): void {
    const pluginId = snapshot.bundleReview?.pluginId ?? "";
    const getFileDiff = this.getFileDiff;
    const modal = new BundleFileDiffModal(
      this.app,
      this.t,
      this.language,
      path,
      getFileDiff
        ? () => getFileDiff(pluginId, path)
        : () => Promise.resolve(null),
    );
    modal.open();
  }

  private buildComparisonRows(): FileComparisonRow[] {
    const snapshot = this.snapshot;
    if (!snapshot) return [];
    const paths = new Set([
      ...snapshot.local.map((fact) => fact.path),
      ...snapshot.remote.map((fact) => fact.path),
    ]);
    const newerSuffix = this.t("conflictDetail.newer");
    return [...paths].map((path) => {
      const local = snapshot.local.find((fact) => fact.path === path);
      const remote = snapshot.remote.find((fact) => fact.path === path);
      return {
        label: path,
        local: `${fileFactText(local, this.t, this.language)}${
          factIsNewer(local, remote) ? ` ${newerSuffix}` : ""
        }`,
        remote: `${fileFactText(remote, this.t, this.language)}${
          factIsNewer(remote, local) ? ` ${newerSuffix}` : ""
        }`,
      };
    });
  }

  /**
   * Version-mismatch confirmation for bundle choices.
   *
   * - keep-remote with remote version < local version: the cloud bundle is
   *   older, so choosing it rolls the local plugin back — require confirmation.
   * - keep-local with local version < remote version: the local bundle is
   *   older, so choosing it overwrites the newer cloud bundle — require
   *   confirmation.
   * Any other choice proceeds directly.
   */
  private async confirmDowngradeIfNeeded(
    snapshot: MutationResolutionSnapshot,
    choice: ManualMutationResolutionChoiceV1,
  ): Promise<void> {
    const presentation = snapshot.bundlePresentation;
    const localVersion = presentation?.localVersion ?? null;
    const remoteVersion = presentation?.remoteVersion ?? null;
    if (localVersion === null || remoteVersion === null) {
      this.settle(choice);
      return;
    }
    // Single SemVer comparison for both the downgrade and the overwrite gate
    // (review 2026-09-02 finding ②): the modal previously used a lenient
    // segment parser that disagreed with the strictly-SemVer plan-level guard
    // on build metadata / pre-release combinations. Unparseable versions
    // compare as null → no confirmation (guard stays best-effort).
    const comparison = compareCommunityPluginVersions(localVersion, remoteVersion);
    if (!requiresBundleVersionConfirmation(choice, comparison)) {
      this.settle(choice);
      return;
    }
    const isDowngradeChoice = choice === "keep-remote";
    const titleKey = isDowngradeChoice
      ? "confirm.pluginDowngradeTitle"
      : "confirm.pluginUpgradeTitle";
    const messageKey = isDowngradeChoice
      ? "confirm.pluginDowngradeMessage"
      : "confirm.pluginUpgradeMessage";
    const confirmed = await new ConfirmModal(
      this.app,
      this.t(titleKey),
      this.t("confirm.confirm"),
      this.t("confirm.cancel"),
      this.t,
      {
        message: this.t(messageKey, {
          local: this.t("syncView.pluginBundleReview.version", { version: localVersion }),
          remote: this.t("syncView.pluginBundleReview.version", { version: remoteVersion }),
        }),
        // Either direction overwrites the whole plugin bundle, so the losing
        // side is replaced: destroy tier.
        messageClass: "modal-title",
        danger: "destroy",
      },
    ).awaitConfirm();
    if (!confirmed) return;
    this.settle(choice);
  }
}

/** Read-only single-file diff data returned by the plugin (executor). */
interface BundleFileDiffData {
  localText: string;
  remoteText: string;
  localMtime?: number;
  remoteMtime?: number;
  localSize: number;
  remoteSize: number;
  /** True when either side is not valid UTF-8 text (binary content). */
  binary?: boolean;
}

/**
 * Standalone single-file diff dialog opened from the community-plugin bundle
 * overview. It reuses the ordinary conflict-detail surface (metadata table +
 * bounded line diff + the same loading copy); the only exit is the host
 * modal close button. No decision actions live here — the whole-bundle choice
 * stays on the parent modal.
 */
class BundleFileDiffModal extends EasySyncModal {
  constructor(
    app: App,
    private readonly t: I18nFn,
    private readonly language: UserTimeLanguage,
    private readonly path: string,
    private readonly loadData: () => Promise<BundleFileDiffData | null>,
  ) {
    super(app);
  }

  async onOpen(): Promise<void> {
    this.contentEl.empty();
    this.contentEl.addClass("easy-sync-conflict-detail");
    const body = this.contentEl.createDiv("easy-sync-conflict-body");

    this.setTitle(this.t("syncView.pluginBundleReview.diffTitle", {
      name: this.path.slice(this.path.lastIndexOf("/") + 1),
    }));
    const loadingEl = body.createDiv("easy-sync-detail-loading");
    loadingEl.setText(this.t("conflictDetail.summaryComparing"));

    let data: BundleFileDiffData | null;
    try {
      data = await this.loadData();
    } catch {
      data = null;
    }
    if (!data) {
      // Same degraded copy as the ordinary conflict detail dialog: the
      // remote content could not be fetched/comparsed, not that the reviewed
      // facts changed.
      loadingEl.remove();
      body.createDiv("easy-sync-remote-unavailable").setText(
        this.t("conflictDetail.remoteComparisonUnavailable"),
      );
      return;
    }
    if (data.binary) {
      // Either side is binary / non-text — same notice as the ordinary
      // conflict detail dialog.
      loadingEl.remove();
      body.createDiv("easy-sync-binary-notice").setText(
        this.t("conflictDetail.binaryFile"),
      );
      return;
    }
    if (data.localText === data.remoteText) {
      loadingEl.remove();
      body.createDiv("easy-sync-detail-identical").setText(
        this.t("conflictDetail.identical"),
      );
      return;
    }
    if (sameVisibleText(data.localText, data.remoteText)) {
      // Bytes differ but the visible text is identical (line endings /
      // encoding) — same copy as the ordinary conflict detail dialog.
      loadingEl.remove();
      body.createDiv("easy-sync-detail-format-difference").setText(
        this.t("conflictDetail.textSameBytesDifferent"),
      );
      return;
    }

    // Metadata table (reuses the ordinary conflict-detail two-column table).
    this.renderMetadataTable(body, data);

    const overBudget =
      data.localSize > MAX_TEXT_DIFF_BYTES_PER_SIDE
      || data.remoteSize > MAX_TEXT_DIFF_BYTES_PER_SIDE;
    if (overBudget) {
      loadingEl.remove();
      body.createDiv("easy-sync-diff-truncated").setText(
        this.t("conflictDetail.textDiffByteLimit", {
          limit: formatFileSize(MAX_TEXT_DIFF_BYTES_PER_SIDE),
        }),
      );
      body.createEl("h4", { text: this.t("conflictDetail.localPreview") });
      this.renderTextPreview(body, data.localText);
      return;
    }

    const diff = computeDisplayDiff(data.localText, data.remoteText);
    body.createEl("h4", {
      text: diff.complete
        ? this.t("conflictDetail.diffTitle") +
          ` (${this.t("conflictDetail.diffAdded", { count: diff.addedCount })}, ${this.t("conflictDetail.diffRemoved", { count: diff.removedCount })})`
        : this.t("conflictDetail.diffTitle") +
          ` (${this.t("conflictDetail.diffRegionsLocated", { count: diff.parts.length })})`,
    });
    renderDisplayDiff(body, diff);
    loadingEl.remove();
  }

  private renderTextPreview(container: HTMLElement, content: string): void {
    const lines = content.split("\n");
    const shown = Math.min(lines.length, MAX_FALLBACK_PREVIEW_LINES);
    if (shown < lines.length) {
      container.createDiv("easy-sync-diff-truncated").setText(
        this.t("conflictDetail.previewTruncated", { shown, total: lines.length }),
      );
    }
    const preview = container.createDiv("easy-sync-content-preview");
    const pre = preview.createEl("pre");
    pre.createEl("code", { text: lines.slice(0, shown).join("\n") });
  }

  private renderMetadataTable(
    body: HTMLElement,
    data: BundleFileDiffData,
  ): void {
    const table = body.createEl("table", "easy-sync-metadata-table");
    const thead = table.createEl("thead");
    const headerRow = thead.createEl("tr");
    headerRow.createEl("th");
    headerRow.createEl("th", { text: this.t("syncView.mutationResolution.localTitle") });
    headerRow.createEl("th", { text: this.t("syncView.mutationResolution.remoteTitle") });

    // Same "newer / larger side" accent signal as the ordinary conflict
    // detail metadata table (ConflictDetailModal.renderMetadata).
    const localMtime = data.localMtime;
    const remoteMtime = data.remoteMtime;
    const localIsNewer = localMtime !== undefined
      && remoteMtime !== undefined
      && localMtime > remoteMtime;
    const remoteIsNewer = localMtime !== undefined
      && remoteMtime !== undefined
      && remoteMtime > localMtime;
    const localLarger = data.localSize > data.remoteSize;
    const remoteLarger = data.remoteSize > data.localSize;

    const tbody = table.createEl("tbody");
    const mtimeRow = tbody.createEl("tr");
    mtimeRow.createEl("td", {
      text: this.t("conflictDetail.modifiedTime"),
    });
    const localMtimeCell = mtimeRow.createEl("td", "easy-sync-meta-col-local");
    localMtimeCell.setText(this.formatMtime(localMtime));
    const remoteMtimeCell = mtimeRow.createEl("td", "easy-sync-meta-col-remote");
    remoteMtimeCell.setText(this.formatMtime(remoteMtime));
    if (localIsNewer) localMtimeCell.addClass("easy-sync-meta-highlight");
    if (remoteIsNewer) remoteMtimeCell.addClass("easy-sync-meta-highlight");

    const sizeRow = tbody.createEl("tr");
    sizeRow.createEl("td", { text: this.t("conflictDetail.fileSize") });
    const localSizeCell = sizeRow.createEl("td", "easy-sync-meta-col-local");
    localSizeCell.setText(formatFileSize(data.localSize));
    const remoteSizeCell = sizeRow.createEl("td", "easy-sync-meta-col-remote");
    remoteSizeCell.setText(formatFileSize(data.remoteSize));
    if (localLarger) localSizeCell.addClass("easy-sync-meta-highlight");
    if (remoteLarger) remoteSizeCell.addClass("easy-sync-meta-highlight");
  }

  private formatMtime(mtime: number | undefined): string {
    return mtime !== undefined && Number.isFinite(mtime) && mtime > 0
      ? formatUserDateTimeFull(mtime, this.language)
      : "—";
  }
}
