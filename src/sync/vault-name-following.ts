/**
 * Cloud repository-name following for stable-identity vaults (OneDrive).
 *
 * The registry is the single place that answers "who currently owns which
 * cloud vault name". A vault's canonical name is only changed after:
 *  1. a conditional registry write records the rename intent and reserves the
 *     target name against every other active vault;
 *  2. the vault folder is renamed by its stable driveItem id and read back;
 *  3. a second conditional registry write publishes the new canonical name.
 *
 * Other devices whose local vault root still has the old name wait before any
 * scan, plan or file mutation. The plugin never renames the active vault root
 * itself; the user does that in the host vault manager and reopens the vault.
 * Devices that already have the canonical name confirm the new revision and
 * release retained old names only after every registered device has followed.
 */

import { isRecord } from "../obsidian-compat";
import {
  RemoteError,
  RemoteErrorType,
} from "../remote/errors";
import type { LocaleStrings } from "../i18n/types";
import { resolveVaultDirectoryNaming } from "./provider-naming-policy";
import type { DriveItem, RemoteVaultScope } from "./provider-types";
import type {
  ObservedVaultDirectory,
  VaultRepositoryInventory,
  SyncProviderV2,
} from "./sync-provider";
import type { PlanReviewAuthorization, SyncScope } from "./types";

const VAULT_NAME_REGISTRY_VERSION = 1 as const;
const MAX_FOLLOWING_STEPS = 16;
/** Unique row key for the durable vault-name notice row. Never a file path. */
export const VAULT_NAME_PENDING_ISSUE_PATH = "__easy_sync_vault_name__";

/** Plugin-owned LAN signaling artifacts that may appear in a pristine first-sync scaffold. */
const FIRST_SYNC_LAN_CONTROL_NAMES = new Set([
  "lan-pairing-v1.json",
  "lan-presence",
  "lan-signal",
]);

/** Read-only explanation for a refused first-sync repository name. */
export type VaultNameUnavailableDetail =
  | { reason: "retained-name"; oldName: string; currentName: string }
  | { reason: "rename-in-progress"; name: string }
  | { reason: "unregistered-folder"; name: string }
  | { reason: "abnormal-folder" }
  | { reason: "generic"; name: string };

/** Execution-time reason a first remote scope could not be acquired. */
export type FirstRemoteScopeNameUnavailableReason =
  | "claimed"
  | "name-taken"
  | "not-joinable";

/** Durable rows that mean a name gate result still owns the vault. */
export function isVaultNameBlockingIssueCode(
  code: string | undefined,
): boolean {
  return code === "vault-name-following"
    || code === "vault-name-occupied"
    || code === "vault-name-external";
}

/** Reuse the existing wait-row wording; side actions must not mutate files
 *  before the host-side rename lets the gate pass. */
export function vaultNameSideActionBlockedNotice(
  t: (key: keyof LocaleStrings) => string,
  pendingIssues: readonly { issueCode?: string }[] | undefined,
): { key: string; message: string; priority: number; category: "safety" } | null {
  if (!pendingIssues?.some((issue) => isVaultNameBlockingIssueCode(issue.issueCode))) {
    return null;
  }
  return {
    key: "side-action-gateway:vault-rename-pending",
    message: t("result.vaultRenamePending"),
    priority: 40,
    category: "safety",
  };
}

interface VaultNameRenameIntentV1 {
  /** The revision the canonical name will have after this intent commits. */
  revision: number;
  fromName: string;
  toName: string;
  /** True only when returning to the immediately previous canonical name. */
  undo: boolean;
  initiatedBy: string;
  /** Folder version the intent observed. If the folder changes to neither side
   *  of the intent before this version, another device resolved it first;
   *  cancel the stale intent instead of overriding that result. */
  expectedFolderETag?: string;
  /** Local-initiator renames already have the target local name. External
   *  adoption does not, so it must not count its device as confirmed. */
  confirmInitiator: boolean;
}

interface VaultNameEntryV1 {
  canonicalName: string;
  revision: number;
  /** Canonical name immediately before the current revision (undo target). */
  previousName: string | null;
  /** Old names reserved against use by other vaults until every device follows. */
  retainedNames: string[];
  /** deviceId → highest canonical revision this device confirmed locally. */
  devices: Record<string, number>;
  /** In-flight rename; while non-null the canonicalName is still the old one. */
  intent: VaultNameRenameIntentV1 | null;
  /** Whether the last committed canonical-name change was an undo. Devices
   *  that followed the undone name keep the durable row without a new Notice. */
  lastChangeWasUndo: boolean;
}

export interface VaultNameRegistryV1 {
  version: typeof VAULT_NAME_REGISTRY_VERSION;
  vaults: Record<string, VaultNameEntryV1>;
}

export interface VaultNameLocalStateV1 {
  version: 1;
  /** Stable per-device id stored with this vault's local plugin data. */
  deviceId: string;
  /** accountId|driveId|vaultFolderId|filesRootId this confirmation belongs to. */
  scopeKey: string;
  confirmedName: string;
  confirmedRevision: number;
  /** First-discovery waiting Notice was already shown in this wait episode. */
  waitNoticeActive: boolean;
  /** Occupied target already announced for this local attempt. */
  occupiedNoticeFor: string | null;
  /** Target this device initiated; cleared after the success Notice is due. */
  initiatedTarget: string | null;
  /** External cloud folder name already announced; distinct from waitNoticeActive. */
  externalNoticeFor: string | null;
}

export interface VaultNameLocalStateStore {
  read(): Promise<unknown>;
  write(state: VaultNameLocalStateV1): Promise<void>;
}

type VaultNameFallbackReason =
  | "vault-folder-unavailable"
  | "baseline-name-occupied"
  | "external-cloud-rename"
  | "invalid-intent"
  | "registry-did-not-converge";

type VaultNameGateOutcome =
  | { kind: "proceed"; successNoticeName?: string }
  | {
      kind: "wait-local-rename";
      targetName: string;
      shouldNotify: boolean;
    }
  | {
      kind: "rename-occupied";
      targetName: string;
      originalName: string;
      shouldNotify: boolean;
    }
  | {
      kind: "external-cloud-rename";
      canonicalName: string;
      liveName: string;
      shouldNotify: boolean;
    }
  | { kind: "fallback-existing-recovery"; reason: VaultNameFallbackReason };

interface RegistrySnapshot {
  id: string;
  eTag: string;
  registry: VaultNameRegistryV1;
}

type NamingProvider = NonNullable<SyncProviderV2["vaultNaming"]>;

/** One repository-name identity key: only ASCII/Unicode case is folded. No
 *  NFC/NFD, width or lookalike folding is applied. */
function vaultNameKey(name: string): string {
  return name.toLowerCase();
}

/**
 * Logical vault name used by the registry and local comparison. Legacy
 * OneDrive storage directories carry a literal percent-encoded folder name;
 * they represent the decoded display name everywhere outside URL building.
 */
function vaultDisplayName(name: string): string {
  return resolveVaultDirectoryNaming(name).display;
}

export function createVaultNameRegistry(): VaultNameRegistryV1 {
  return { version: VAULT_NAME_REGISTRY_VERSION, vaults: {} };
}

export function createVaultNameEntry(name: string): VaultNameEntryV1 {
  return {
    canonicalName: vaultDisplayName(name),
    revision: 1,
    previousName: null,
    retainedNames: [],
    devices: {},
    intent: null,
    lastChangeWasUndo: false,
  };
}

export function cloneVaultNameRegistry(
  registry: VaultNameRegistryV1,
): VaultNameRegistryV1 {
  return JSON.parse(JSON.stringify(registry)) as VaultNameRegistryV1;
}

/** Stable serialization so only real state changes produce a new eTag. */
export function serializeVaultNameRegistry(
  registry: VaultNameRegistryV1,
): string {
  const vaults: Record<string, VaultNameEntryV1> = {};
  for (const vaultId of Object.keys(registry.vaults).sort()) {
    const entry = registry.vaults[vaultId];
    const devices: Record<string, number> = {};
    for (const deviceId of Object.keys(entry.devices).sort()) {
      devices[deviceId] = entry.devices[deviceId];
    }
    vaults[vaultId] = {
      canonicalName: vaultDisplayName(entry.canonicalName),
      revision: entry.revision,
      previousName: entry.previousName === null
        ? null
        : vaultDisplayName(entry.previousName),
      retainedNames: entry.retainedNames.map(vaultDisplayName),
      devices,
      intent: entry.intent
        ? {
            revision: entry.intent.revision,
            fromName: vaultDisplayName(entry.intent.fromName),
            toName: vaultDisplayName(entry.intent.toName),
            undo: entry.intent.undo,
            initiatedBy: entry.intent.initiatedBy,
            ...(entry.intent.expectedFolderETag !== undefined
              ? { expectedFolderETag: entry.intent.expectedFolderETag }
              : {}),
            confirmInitiator: entry.intent.confirmInitiator,
          }
        : null,
      lastChangeWasUndo: entry.lastChangeWasUndo,
    };
  }
  return JSON.stringify({ version: VAULT_NAME_REGISTRY_VERSION, vaults }, null, 2);
}

export function parseVaultNameRegistry(content: string): VaultNameRegistryV1 {
  const parsed: unknown = JSON.parse(content);
  if (
    !isRecord(parsed)
    || parsed.version !== VAULT_NAME_REGISTRY_VERSION
    || !isRecord(parsed.vaults)
  ) {
    throw new Error("Vault name registry has an unsupported shape");
  }
  const vaults: Record<string, VaultNameEntryV1> = {};
  for (const [vaultId, raw] of Object.entries(parsed.vaults)) {
    if (!vaultId || !isRecord(raw)) {
      throw new Error("Vault name registry entry is invalid");
    }
    const canonicalName = raw.canonicalName;
    const revision = raw.revision;
    const previousName = raw.previousName;
    const retainedNames = raw.retainedNames;
    const devices = raw.devices;
    const intent = raw.intent;
    const lastChangeWasUndo = raw.lastChangeWasUndo;
    if (
      typeof canonicalName !== "string"
      || canonicalName.length === 0
      || typeof revision !== "number"
      || !Number.isSafeInteger(revision)
      || revision < 1
      || !(typeof previousName === "string" || previousName === null)
      || !Array.isArray(retainedNames)
      || !retainedNames.every((name) => typeof name === "string" && name.length > 0)
      || !isRecord(devices)
      || !Object.values(devices).every(
        (value) => typeof value === "number"
          && Number.isSafeInteger(value)
          && value >= 0,
      )
      || typeof lastChangeWasUndo !== "boolean"
    ) {
      throw new Error("Vault name registry entry is invalid");
    }
    let parsedIntent: VaultNameRenameIntentV1 | null = null;
    if (intent !== null) {
      const expectedFolderETag = isRecord(intent)
        ? intent.expectedFolderETag
        : undefined;
      const confirmInitiator = isRecord(intent) && intent.confirmInitiator !== undefined
        ? intent.confirmInitiator
        : true;
      if (
        !isRecord(intent)
        || intent.revision !== revision + 1
        || intent.fromName !== canonicalName
        || typeof intent.toName !== "string"
        || intent.toName.length === 0
        || typeof intent.undo !== "boolean"
        || typeof intent.initiatedBy !== "string"
        || intent.initiatedBy.length === 0
        || !(expectedFolderETag === undefined || typeof expectedFolderETag === "string")
        || typeof confirmInitiator !== "boolean"
      ) {
        throw new Error("Vault name rename intent is invalid");
      }
      parsedIntent = {
        revision: intent.revision,
        fromName: vaultDisplayName(intent.fromName),
        toName: vaultDisplayName(intent.toName),
        undo: intent.undo,
        initiatedBy: intent.initiatedBy,
        ...(expectedFolderETag !== undefined
          ? { expectedFolderETag }
          : {}),
        confirmInitiator,
      };
    }
    const normalizedDevices: Record<string, number> = {};
    for (const [deviceId, value] of Object.entries(devices)) {
      if (!deviceId) throw new Error("Vault name registry device is invalid");
      normalizedDevices[deviceId] = value as number;
    }
    const normalizedRetainedNames: string[] = [];
    for (const retained of retainedNames) {
      if (typeof retained !== "string" || retained.length === 0) {
        throw new Error("Vault name registry retained name is invalid");
      }
      normalizedRetainedNames.push(vaultDisplayName(retained));
    }
    vaults[vaultId] = {
      canonicalName: vaultDisplayName(canonicalName),
      revision,
      previousName: previousName === null ? null : vaultDisplayName(previousName),
      retainedNames: normalizedRetainedNames,
      devices: normalizedDevices,
      intent: parsedIntent,
      lastChangeWasUndo,
    };
  }
  const registry: VaultNameRegistryV1 = {
    version: VAULT_NAME_REGISTRY_VERSION,
    vaults,
  };
  assertNoCrossVaultNameCollisions(registry);
  return registry;
}

function assertNoCrossVaultNameCollisions(registry: VaultNameRegistryV1): void {
  const claimed = new Map<string, string>();
  const claim = (name: string, vaultId: string) => {
    const key = vaultNameKey(vaultDisplayName(name));
    const owner = claimed.get(key);
    if (owner !== undefined && owner !== vaultId) {
      throw new Error("Vault name registry contains a duplicate name claim");
    }
    claimed.set(key, vaultId);
  };
  for (const [vaultId, entry] of Object.entries(registry.vaults)) {
    claim(entry.canonicalName, vaultId);
    for (const retained of entry.retainedNames) claim(retained, vaultId);
    if (entry.intent) claim(entry.intent.toName, vaultId);
  }
}

/**
 * True when another live vault currently owns the name or has reserved it.
 * `liveDirectories` catches legacy/unregistered vault folders that already
 * exist in `vaults/`; the same vault's own folder is never an occupant.
 */
function isVaultNameOccupied(
  registry: VaultNameRegistryV1,
  selfVaultId: string,
  targetName: string,
  liveDirectories: readonly Pick<DriveItem, "id" | "name">[] = [],
): boolean {
  const targetKey = vaultNameKey(vaultDisplayName(targetName));
  for (const [vaultId, entry] of Object.entries(registry.vaults)) {
    if (vaultId === selfVaultId) continue;
    if (vaultNameKey(vaultDisplayName(entry.canonicalName)) === targetKey) {
      return true;
    }
    if (entry.retainedNames.some(
      (name) => vaultNameKey(vaultDisplayName(name)) === targetKey,
    )) {
      return true;
    }
    if (
      entry.intent
      && vaultNameKey(vaultDisplayName(entry.intent.toName)) === targetKey
    ) {
      return true;
    }
  }
  for (const directory of liveDirectories) {
    if (directory.id === selfVaultId) continue;
    if (
      typeof directory.name === "string"
      && vaultNameKey(vaultDisplayName(directory.name)) === targetKey
    ) {
      return true;
    }
  }
  return false;
}

function vaultNameEntryClaimsKey(entry: VaultNameEntryV1, key: string): boolean {
  return vaultNameKey(vaultDisplayName(entry.canonicalName)) === key
    || entry.retainedNames.some(
      (name) => vaultNameKey(vaultDisplayName(name)) === key,
    )
    || (
      entry.intent !== null
      && vaultNameKey(vaultDisplayName(entry.intent.toName)) === key
    );
}

function registryClaimsVaultName(
  registry: VaultNameRegistryV1,
  key: string,
): boolean {
  return Object.values(registry.vaults).some(
    (entry) => vaultNameEntryClaimsKey(entry, key),
  );
}

/**
 * Explain which registry claim blocked a fresh first-sync name. A retained
 * name is only advertised as joinable when its owner's current name is an
 * observed active repository; stale registry entries keep the generic exit.
 */
function describeRegistryNameClaim(
  registry: VaultNameRegistryV1,
  key: string,
  liveNames: readonly string[],
  requestedName: string,
): VaultNameUnavailableDetail {
  const entries = Object.values(registry.vaults);
  for (const entry of entries) {
    if (entry.intent
      && vaultNameKey(vaultDisplayName(entry.intent.toName)) === key) {
      return {
        reason: "rename-in-progress",
        name: vaultDisplayName(entry.intent.toName),
      };
    }
  }
  for (const entry of entries) {
    const retained = entry.retainedNames.find(
      (candidate) => vaultNameKey(vaultDisplayName(candidate)) === key,
    );
    if (retained === undefined) continue;
    const currentName = vaultDisplayName(entry.canonicalName);
    if (liveNames.includes(currentName)) {
      return {
        reason: "retained-name",
        oldName: vaultDisplayName(retained),
        currentName,
      };
    }
    return { reason: "generic", name: requestedName };
  }
  return { reason: "generic", name: requestedName };
}

/** The entry a first sync wrote before its protocol or any user file existed. */
function isInitialFirstSyncEntry(entry: VaultNameEntryV1, key: string): boolean {
  return vaultNameKey(vaultDisplayName(entry.canonicalName)) === key
    && entry.revision === 1
    && entry.previousName === null
    && entry.retainedNames.length === 0
    && entry.intent === null;
}

function allRegisteredDevicesConfirmed(entry: VaultNameEntryV1): boolean {
  return Object.values(entry.devices).every(
    (revision) => revision >= entry.revision,
  );
}

/** Release every retained historical name together once all devices are on
 *  the current canonical revision. No timeout or manual release exists. */
function releaseConfirmedVaultNames(entry: VaultNameEntryV1): boolean {
  if (entry.retainedNames.length === 0) return false;
  if (!allRegisteredDevicesConfirmed(entry)) return false;
  entry.retainedNames = [];
  return true;
}

function defaultLocalState(deviceId: string): VaultNameLocalStateV1 {
  return {
    version: 1,
    deviceId,
    scopeKey: "",
    confirmedName: "",
    confirmedRevision: 0,
    waitNoticeActive: false,
    occupiedNoticeFor: null,
    initiatedTarget: null,
    externalNoticeFor: null,
  };
}

function normalizeLocalState(
  raw: unknown,
  scopeKey: string,
): VaultNameLocalStateV1 {
  const candidate = isRecord(raw) ? raw : null;
  const rawDeviceId = typeof candidate?.deviceId === "string"
    && candidate.deviceId.length > 0
    ? candidate.deviceId
    : "";
  const deviceId = rawDeviceId || createVaultNameDeviceId();
  const externalNoticeFor = isRecord(raw)
    && (typeof raw.externalNoticeFor === "string" || raw.externalNoticeFor === null)
    ? raw.externalNoticeFor
    : null;
  if (
    !candidate
    || candidate.version !== 1
    || rawDeviceId === ""
    || candidate.scopeKey !== scopeKey
    || typeof candidate.confirmedName !== "string"
    || typeof candidate.confirmedRevision !== "number"
    || !Number.isSafeInteger(candidate.confirmedRevision)
    || candidate.confirmedRevision < 0
    || typeof candidate.waitNoticeActive !== "boolean"
    || !(typeof candidate.occupiedNoticeFor === "string"
      || candidate.occupiedNoticeFor === null)
    || !(typeof candidate.initiatedTarget === "string"
      || candidate.initiatedTarget === null)
  ) {
    return { ...defaultLocalState(deviceId), scopeKey };
  }
  return {
    version: 1,
    deviceId,
    scopeKey,
    confirmedName: vaultDisplayName(candidate.confirmedName),
    confirmedRevision: candidate.confirmedRevision,
    waitNoticeActive: candidate.waitNoticeActive,
    occupiedNoticeFor: candidate.occupiedNoticeFor === null
      ? null
      : vaultDisplayName(candidate.occupiedNoticeFor),
    initiatedTarget: candidate.initiatedTarget === null
      ? null
      : vaultDisplayName(candidate.initiatedTarget),
    externalNoticeFor: externalNoticeFor === null
      ? null
      : vaultDisplayName(externalNoticeFor),
  };
}

function sameLocalState(
  left: VaultNameLocalStateV1,
  right: VaultNameLocalStateV1,
): boolean {
  return left.version === right.version
    && left.deviceId === right.deviceId
    && left.scopeKey === right.scopeKey
    && left.confirmedName === right.confirmedName
    && left.confirmedRevision === right.confirmedRevision
    && left.waitNoticeActive === right.waitNoticeActive
    && left.occupiedNoticeFor === right.occupiedNoticeFor
    && left.initiatedTarget === right.initiatedTarget
    && left.externalNoticeFor === right.externalNoticeFor;
}

function createVaultNameDeviceId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
}

function vaultScopeKey(scope: SyncScope): string {
  return [
    scope.accountId,
    scope.driveId,
    scope.vaultFolderId,
    scope.filesRootId,
  ].join("|");
}

function isCasConflict(error: unknown): boolean {
  return error instanceof RemoteError && (
    error.type === RemoteErrorType.Conflict
    || error.type === RemoteErrorType.PreconditionFailed
    || error.statusCode === 409
    || error.statusCode === 412
  );
}

/** The complete first-sync name decision. `offer` carries the whole observed
 *  live-repository list and whether this same observation permits a new name;
 *  callers present that fact rather than reading the cloud again. */
export type FirstSyncVaultNameDecision = (
  | { kind: "join-existing" }
  | { kind: "resume-incomplete" }
  | {
      kind: "offer";
      repositories: string[];
      canCreateFresh: true;
    }
  | {
      kind: "offer";
      repositories: string[];
      canCreateFresh: false;
      /** Active cloud repository whose name differs only by letter case. */
      caseConflictName: string;
    }
  | { kind: "create-fresh" }
  | { kind: "unavailable"; detail: VaultNameUnavailableDetail }
  | { kind: "unverified" }
) & { observationDegraded?: true };

/** Result of a first-scope admission. `fresh` never adopts a name winner;
 *  `existing` only accepts an exact live/resumable directory. */
type FirstRemoteScopeAdmission =
  | { kind: "ready"; scope: RemoteVaultScope }
  | {
      kind: "name-unavailable";
      reason: FirstRemoteScopeNameUnavailableReason;
    };

/** Run-level signal that a first-scope name was refused by admission. */
export class FirstRemoteScopeNameUnavailableError extends Error {
  constructor(readonly reason: FirstRemoteScopeNameUnavailableReason) {
    super("Cloud repository name is unavailable");
    this.name = "FirstRemoteScopeNameUnavailableError";
  }
}

type PendingActivationReviewInspection =
  | { kind: "none" }
  | { kind: "active"; scope: SyncScope }
  | { kind: "stale"; scope: SyncScope }
  | { kind: "unreadable"; error: unknown };

/**
 * Validate the cloud directory identity bound to a pending first-sync /
 * cloud-join review. A reachable folder that no longer matches the bound
 * vault/files identity or the current local name is stale; transport/auth
 * failures stay retryable and keep the review. Other review kinds are not
 * scope-identity reviews and return `none`.
 */
export async function inspectPendingActivationReview(input: {
  authorization: PlanReviewAuthorization | null;
  localName: string;
  restoreScope:
    | ((vaultName: string, scope: RemoteVaultScope) => Promise<RemoteVaultScope>)
    | null;
  isStaleError: (error: unknown) => boolean;
}): Promise<PendingActivationReviewInspection> {
  const authorization = input.authorization;
  if (
    !authorization
    || (authorization.reviewKind !== "v2-first-sync"
      && authorization.reviewKind !== "v2-cloud-join")
    || input.restoreScope === null
  ) return { kind: "none" };
  const expected: RemoteVaultScope = {
    driveId: authorization.scope.driveId,
    vaultFolderId: authorization.scope.vaultFolderId,
    filesRootId: authorization.scope.filesRootId,
  };
  try {
    const restored = await input.restoreScope(input.localName, expected);
    return restored.driveId === expected.driveId
      && restored.vaultFolderId === expected.vaultFolderId
      && restored.filesRootId === expected.filesRootId
      ? { kind: "active", scope: authorization.scope }
      : { kind: "stale", scope: authorization.scope };
  } catch (error) {
    return input.isStaleError(error)
      ? { kind: "stale", scope: authorization.scope }
      : { kind: "unreadable", error };
  }
}

/** Step 02's single first-scope route. Only a provider without stable naming
 *  and the separately authorized Remotely Save adoption keep a legacy path. */
export async function acquireFirstRemoteScopeForRound(args: {
  provider: SyncProviderV2;
  controller: VaultNameFollowingController | null;
  vaultName: string;
  intent: "existing" | "fresh" | undefined;
  rsAdoptionPending: boolean;
  /** The pending first-sync scope created/selected while preparing the plan. */
  pendingScope?: RemoteVaultScope;
  /** Reviewed first-sync/cloud-join authorization, whose scope stays bound. */
  reviewed?: PlanReviewAuthorization;
}): Promise<RemoteVaultScope> {
  if (!args.provider.vaultNaming) {
    return await args.provider.initVaultScope(args.vaultName);
  }
  if (args.intent === undefined && args.rsAdoptionPending) {
    return await args.provider.initVaultScope(args.vaultName);
  }
  // Confirmation and plan recalculation reuse the exact cloud folder already
  // bound to the pending plan. They never re-admit it by name: a pending folder
  // that cannot be restored is a stale plan, not a fresh name decision.
  const pending = args.pendingScope
    ?? (args.reviewed
      && (args.reviewed.reviewKind === "v2-first-sync"
        || args.reviewed.reviewKind === "v2-cloud-join")
      ? args.reviewed.scope
      : undefined);
  if (args.intent === undefined && pending) {
    const expected = pending;
    const restored = await args.provider.restoreVaultScopeByIdentity(
      args.vaultName,
      {
        driveId: expected.driveId,
        vaultFolderId: expected.vaultFolderId,
        filesRootId: expected.filesRootId,
      },
      { allowCaseOnlyVaultName: true },
    );
    if (
      restored.driveId === expected.driveId
      && restored.vaultFolderId === expected.vaultFolderId
      && restored.filesRootId === expected.filesRootId
    ) return restored;
    throw new Error("Pending cloud repository scope identity changed before confirmation");
  }
  if (!args.controller) {
    throw new Error("Cloud repository name admission is unavailable");
  }
  const admission = await args.controller.acquireFirstRemoteScope(
    args.vaultName,
    args.intent ?? "existing",
  );
  if (admission.kind === "name-unavailable") {
    throw new FirstRemoteScopeNameUnavailableError(admission.reason);
  }
  return admission.scope;
}

/**
 * Evaluates and persists the cloud-name gate before a sync round scans or
 * plans anything. The first outcome that needs user action is durable in the
 * shared registry and the local confirmation store before it is returned.
 */
export class VaultNameFollowingController {
  constructor(
    private readonly provider: SyncProviderV2,
    private readonly getLocalName: () => string,
    private readonly localStore: VaultNameLocalStateStore,
  ) {}

  async evaluate(scope: SyncScope): Promise<VaultNameGateOutcome> {
    if ((scope.providerKind ?? "onedrive") !== "onedrive") {
      return { kind: "proceed" };
    }
    const naming = this.provider.vaultNaming;
    if (!naming) return { kind: "proceed" };
    const vaultId = scope.vaultFolderId;
    const scopeKey = vaultScopeKey(scope);
    let local = normalizeLocalState(await this.localStore.read(), scopeKey);
    let cachedSnapshot: RegistrySnapshot | null = null;
    const currentCachedSnapshot = (): RegistrySnapshot | null => cachedSnapshot;

    for (let step = 0; step < MAX_FOLLOWING_STEPS; step += 1) {
      // The live folder is re-read every iteration. The registry snapshot is
      // reused after our own successful writes and reloaded on a CAS conflict.
      const liveFolder = await this.provider.getDriveItemMetadataById(vaultId);
      if (!liveFolder || liveFolder.id !== vaultId || !liveFolder.folder || !liveFolder.name) {
        return { kind: "fallback-existing-recovery", reason: "vault-folder-unavailable" };
      }
      // Legacy storage directories keep a literal percent-encoded folder name;
      // every registry/local comparison uses the decoded display name.
      const liveName = vaultDisplayName(liveFolder.name);
      // Our own successful writes already carry the new eTag/registry; only a
      // CAS conflict discards that snapshot and forces a remote re-read.
      const reusableSnapshot = currentCachedSnapshot();
      const snapshot: RegistrySnapshot | null = reusableSnapshot?.eTag
        ? reusableSnapshot
        : await this.readRegistrySnapshot(naming);
      cachedSnapshot = snapshot;
      if (!snapshot) {
        const registry = createVaultNameRegistry();
        registry.vaults[vaultId] = createVaultNameEntry(liveName);
        const content = serializeVaultNameRegistry(registry);
        let created: { id: string; eTag: string };
        try {
          created = await naming.createVaultNameRegistry(content);
        } catch (error) {
          if (isCasConflict(error)) continue;
          throw error;
        }
        cachedSnapshot = { ...created, registry };
        continue;
      }

      const registry = snapshot.registry;
      const entry = registry.vaults[vaultId];
      if (!entry) {
        const liveDirs = await naming.listVaultDirectories();
        if (isVaultNameOccupied(registry, vaultId, liveName, liveDirs)) {
          return { kind: "fallback-existing-recovery", reason: "baseline-name-occupied" };
        }
        const next = cloneVaultNameRegistry(registry);
        next.vaults[vaultId] = createVaultNameEntry(liveName);
        const write = await this.writeRegistry(naming, snapshot, next);
        if (write === "conflict") continue;
        continue;
      }

      if (entry.intent) {
        const intent = entry.intent;
        if (liveName === intent.toName) {
          const next = cloneVaultNameRegistry(registry);
          const nextEntry = next.vaults[vaultId];
          nextEntry.canonicalName = intent.toName;
          nextEntry.revision = intent.revision;
          nextEntry.previousName = intent.fromName;
          nextEntry.retainedNames = [
            ...nextEntry.retainedNames.filter(
              (name) => vaultNameKey(name) !== vaultNameKey(intent.toName),
            ),
            ...(vaultNameKey(intent.fromName) === vaultNameKey(intent.toName)
              ? []
              : [intent.fromName]),
          ];
          if (
            intent.confirmInitiator !== false
            && intent.initiatedBy in nextEntry.devices
          ) {
            nextEntry.devices[intent.initiatedBy] = Math.max(
              nextEntry.devices[intent.initiatedBy] ?? 0,
              intent.revision,
            );
          }
          nextEntry.intent = null;
          nextEntry.lastChangeWasUndo = intent.undo;
          releaseConfirmedVaultNames(nextEntry);
          const write = await this.writeRegistry(naming, snapshot, next);
          if (write === "conflict") continue;
          continue;
        }
        if (
          intent.expectedFolderETag !== undefined
          && liveFolder.eTag !== intent.expectedFolderETag
        ) {
          // The folder moved outside this intent (for example another device
          // restored it). Drop only the stale intent and re-read live facts.
          const next = cloneVaultNameRegistry(registry);
          next.vaults[vaultId].intent = null;
          const write = await this.writeRegistry(naming, snapshot, next);
          if (write === "conflict") continue;
          continue;
        }
        if (liveName === intent.fromName) {
          const liveDirs = await naming.listVaultDirectories();
          if (isVaultNameOccupied(registry, vaultId, intent.toName, liveDirs)) {
            const next = cloneVaultNameRegistry(registry);
            next.vaults[vaultId].intent = null;
            const write = await this.writeRegistry(naming, snapshot, next);
            if (write === "conflict") continue;
            continue;
          }
          try {
            await this.provider.renameItem(
              this.getLocalName(),
              "",
              intent.toName,
              vaultId,
              liveFolder.eTag ?? "",
            );
          } catch (error) {
            if (isCasConflict(error)) continue;
            throw error;
          }
          continue;
        }
        return { kind: "fallback-existing-recovery", reason: "external-cloud-rename" };
      }

      if (liveName !== entry.canonicalName) {
        const shouldNotify = local.externalNoticeFor !== liveName;
        const nextLocal: VaultNameLocalStateV1 = {
          ...local,
          waitNoticeActive: false,
          occupiedNoticeFor: null,
          initiatedTarget: null,
          externalNoticeFor: liveName,
        };
        if (!sameLocalState(local, nextLocal)) {
          await this.localStore.write(nextLocal);
          local = nextLocal;
        }
        return {
          kind: "external-cloud-rename",
          canonicalName: entry.canonicalName,
          liveName,
          shouldNotify,
        };
      }
      const canonical = entry.canonicalName;
      const localName = vaultDisplayName(this.getLocalName());

      if (!(local.deviceId in entry.devices)) {
        const next = cloneVaultNameRegistry(registry);
        next.vaults[vaultId].devices[local.deviceId] =
          localName === canonical
            ? entry.revision
            : local.confirmedRevision > 0 && local.confirmedName === canonical
              ? Math.min(local.confirmedRevision, entry.revision)
              : 0;
        const write = await this.writeRegistry(naming, snapshot, next);
        if (write === "conflict") continue;
        continue;
      }

      if (localName === canonical) {
        const successNoticeDue = local.initiatedTarget === canonical
          && local.confirmedRevision < entry.revision;
        const nextLocal: VaultNameLocalStateV1 = {
          ...local,
          confirmedName: canonical,
          confirmedRevision: entry.revision,
          waitNoticeActive: false,
          occupiedNoticeFor: null,
          initiatedTarget: null,
          externalNoticeFor: null,
        };
        if (!sameLocalState(local, nextLocal)) {
          await this.localStore.write(nextLocal);
          local = nextLocal;
        }
        const needsConfirmation = (entry.devices[local.deviceId] ?? 0) < entry.revision;
        if (needsConfirmation) {
          const next = cloneVaultNameRegistry(registry);
          const nextEntry = next.vaults[vaultId];
          nextEntry.devices[local.deviceId] = Math.max(
            nextEntry.devices[local.deviceId] ?? 0,
            entry.revision,
          );
          releaseConfirmedVaultNames(nextEntry);
          const write = await this.writeRegistry(naming, snapshot, next);
          if (write === "conflict") continue;
        } else if (releaseConfirmedVaultNames(entry)) {
          const next = cloneVaultNameRegistry(registry);
          const nextEntry = next.vaults[vaultId];
          nextEntry.retainedNames = [];
          const write = await this.writeRegistry(naming, snapshot, next);
          if (write === "conflict") continue;
        }
        return {
          kind: "proceed",
          ...(successNoticeDue ? { successNoticeName: canonical } : {}),
        };
      }

      const isInitiator = local.confirmedRevision > 0
        && local.confirmedName === canonical
        && !local.waitNoticeActive;
      if (isInitiator) {
        const liveDirs = await naming.listVaultDirectories();
        if (isVaultNameOccupied(registry, vaultId, localName, liveDirs)) {
          const shouldNotify = local.occupiedNoticeFor !== localName;
          const nextLocal: VaultNameLocalStateV1 = {
            ...local,
            occupiedNoticeFor: localName,
            waitNoticeActive: false,
            initiatedTarget: null,
            externalNoticeFor: null,
          };
          if (!sameLocalState(local, nextLocal)) {
            await this.localStore.write(nextLocal);
            local = nextLocal;
          }
          return {
            kind: "rename-occupied",
            targetName: localName,
            originalName: canonical,
            shouldNotify,
          };
        }
        const isUndo = entry.previousName === localName;
        const nextLocal: VaultNameLocalStateV1 = {
          ...local,
          occupiedNoticeFor: null,
          waitNoticeActive: false,
          initiatedTarget: isUndo ? null : localName,
          externalNoticeFor: null,
        };
        if (!sameLocalState(local, nextLocal)) {
          await this.localStore.write(nextLocal);
          local = nextLocal;
        }
        const next = cloneVaultNameRegistry(registry);
        const nextEntry = next.vaults[vaultId];
        if (isVaultNameOccupied(next, vaultId, localName)) {
          // A registry writer won a concurrent reservation after the live
          // directory probe; do not write an intent against an occupied name.
          continue;
        }
        nextEntry.intent = {
          revision: nextEntry.revision + 1,
          fromName: nextEntry.canonicalName,
          toName: localName,
          undo: isUndo,
          initiatedBy: local.deviceId,
          ...(liveFolder.eTag !== undefined
            ? { expectedFolderETag: liveFolder.eTag }
            : {}),
          confirmInitiator: true,
        };
        const write = await this.writeRegistry(naming, snapshot, next);
        if (write === "conflict") continue;
        continue;
      }

      const shouldNotify = !local.waitNoticeActive;
      const suppressUndoNotice = entry.lastChangeWasUndo
        && local.confirmedRevision >= entry.revision - 1;
      const freshDevice = local.confirmedRevision === 0;
      const nextLocal: VaultNameLocalStateV1 = {
        ...local,
        ...(freshDevice ? { confirmedName: localName } : {}),
        waitNoticeActive: true,
        occupiedNoticeFor: null,
        initiatedTarget: null,
        externalNoticeFor: null,
      };
      if (!sameLocalState(local, nextLocal)) {
        await this.localStore.write(nextLocal);
        local = nextLocal;
      }
      return {
        kind: "wait-local-rename",
        targetName: canonical,
        shouldNotify: shouldNotify && !suppressUndoNotice,
      };
    }
    return { kind: "fallback-existing-recovery", reason: "registry-did-not-converge" };
  }

  /** Single first-sync name observation. It owns the exact/case-only/occupied
   *  distinctions so callers never re-read the cloud to answer a sub-question. */
  async inspectFirstSyncVaultName(
    name: string,
  ): Promise<FirstSyncVaultNameDecision> {
    const naming = this.provider.vaultNaming;
    if (!naming) return { kind: "create-fresh" };
    const displayName = vaultDisplayName(name);
    let inventory: VaultRepositoryInventory;
    try {
      inventory = await naming.observeVaultRepositories(displayName);
    } catch {
      return await this.inspectFirstSyncVaultNameWithoutInventory(
        naming,
        displayName,
        true,
      );
    }
    if (inventory.kind === "exact-live") return { kind: "join-existing" };
    try {
      if (inventory.kind === "listing-missing") {
        if (inventory.exactProbe === "unknown") return { kind: "unverified" };
        return await this.inspectFirstSyncVaultNameWithoutInventory(
          naming,
          displayName,
          false,
        );
      }
      const directories = inventory.directories;
      if (directories.some(
        (directory) => directory.live
          && directory.displayName === displayName,
      )) return { kind: "join-existing" };
      if (inventory.exactProbe === "unknown") return { kind: "unverified" };
      if (directories.some(
        (directory) => directory.displayName === displayName,
      )) return await this.classifyFirstSyncDirectory(displayName, directories);
      const key = vaultNameKey(displayName);
      const caseOnly = directories.filter(
        (directory) => vaultNameKey(directory.displayName) === key,
      );
      const liveNames = directories
        .filter((directory) => directory.live)
        .map((directory) => directory.displayName);
      if (caseOnly.length > 0) {
        const caseConflict = caseOnly.find((directory) => directory.live);
        return caseConflict
          ? {
              kind: "offer",
              repositories: liveNames,
              canCreateFresh: false,
              caseConflictName: caseConflict.displayName,
            }
          : { kind: "unavailable", detail: { reason: "abnormal-folder" } };
      }
      const snapshot = await this.readRegistrySnapshot(naming);
      if (snapshot && registryClaimsVaultName(snapshot.registry, key)) {
        return {
          kind: "unavailable",
          detail: describeRegistryNameClaim(
            snapshot.registry,
            key,
            liveNames,
            displayName,
          ),
        };
      }
      return liveNames.length > 0
        ? { kind: "offer", repositories: liveNames, canCreateFresh: true }
        : { kind: "create-fresh" };
    } catch {
      return { kind: "unverified" };
    }
  }

  /** Exact directory that is not live: only a pristine same-name scaffold may
   *  be resumed. Case-only directories stay occupied and never enter here as
   *  an exact display-name match. */
  private async classifyFirstSyncDirectory(
    displayName: string,
    directories: readonly ObservedVaultDirectory[],
  ): Promise<FirstSyncVaultNameDecision> {
    const key = vaultNameKey(displayName);
    const sameNameDirectories = directories.filter(
      (directory) => vaultNameKey(directory.displayName) === key,
    );
    if (sameNameDirectories.length === 0) {
      const snapshot = await this.readRegistrySnapshot(
        this.provider.vaultNaming!,
      );
      return !snapshot || !registryClaimsVaultName(snapshot.registry, key)
        ? { kind: "create-fresh" }
        : {
            kind: "unavailable",
            detail: describeRegistryNameClaim(
              snapshot.registry,
              key,
              directories
                .filter((candidate) => candidate.live)
                .map((candidate) => candidate.displayName),
              displayName,
            ),
          };
    }
    if (sameNameDirectories.length > 1) {
      return { kind: "unavailable", detail: { reason: "abnormal-folder" } };
    }
    const directory = sameNameDirectories[0];
    if (directory.displayName !== displayName) {
      return { kind: "unavailable", detail: { reason: "abnormal-folder" } };
    }
    const naming = this.provider.vaultNaming!;
    const snapshot = await this.readRegistrySnapshot(naming);
    const ownEntry = snapshot?.registry.vaults[directory.id];
    if (ownEntry && !isInitialFirstSyncEntry(ownEntry, key)) {
      return { kind: "unavailable", detail: { reason: "abnormal-folder" } };
    }
    if (
      snapshot
      && Object.entries(snapshot.registry.vaults).some(
        ([vaultId, entry]) => vaultId !== directory.id
          && vaultNameEntryClaimsKey(entry, key),
      )
    ) {
      return { kind: "unavailable", detail: { reason: "abnormal-folder" } };
    }
    const scaffold = await this.inspectFirstSyncScaffold(directory.id);
    if (scaffold === "unknown") return { kind: "unverified" };
    if (scaffold === "blocked") {
      return { kind: "unavailable", detail: { reason: "abnormal-folder" } };
    }
    if (scaffold === "empty" || ownEntry !== undefined) {
      return { kind: "resume-incomplete" };
    }
    return {
      kind: "unavailable",
      detail: { reason: "unregistered-folder", name: displayName },
    };
  }

  /** Preserve the old best-effort path when detection itself failed (or the
   *  listing stayed 404): exact probe first, then list/enumeration only when
   *  the probe says absent. It never offers other repositories, matching the
   *  fallback's conservative original behavior. */
  private async inspectFirstSyncVaultNameWithoutInventory(
    naming: NonNullable<SyncProviderV2["vaultNaming"]>,
    displayName: string,
    degraded: boolean,
  ): Promise<FirstSyncVaultNameDecision> {
    const decorate = (outcome: FirstSyncVaultNameDecision) =>
      degraded ? { ...outcome, observationDegraded: true as const } : outcome;
    try {
      const live = await naming.probeLiveRepositoryForVaultName(displayName);
      if (live === "live") return decorate({ kind: "join-existing" });
      if (live === "unknown") return decorate({ kind: "unverified" });
      const directories = (await naming.listVaultDirectories()).flatMap(
        (directory): ObservedVaultDirectory[] => typeof directory.name === "string"
          ? [{
              id: directory.id,
              displayName: vaultDisplayName(directory.name),
              live: false,
            }]
          : [],
      );
      return decorate(await this.classifyFirstSyncDirectory(
        displayName,
        directories,
      ));
    } catch {
      return decorate({ kind: "unverified" });
    }
  }

  /** A same-name directory is reusable only as a pristine first-sync scaffold:
   *  either empty, or files already written there are covered by its initial
   *  name-registry entry. Any other root entry or non-empty control dir is
   *  historical/unknown state and stays fail-closed. */
  private async inspectFirstSyncScaffold(
    directoryId: string,
  ): Promise<"empty" | "files-only" | "blocked" | "unknown"> {
    let root: DriveItem[];
    try {
      root = await this.provider.listFolderChildrenById(directoryId);
    } catch {
      return "unknown";
    }
    let hasFiles = false;
    for (const child of root) {
      if (child.name === "files" && child.folder) {
        let files: DriveItem[];
        try {
          files = await this.provider.listFolderChildrenById(child.id);
        } catch {
          return "unknown";
        }
        if (files.length > 0) hasFiles = true;
      } else if (child.name === ".easy-sync" && child.folder) {
        let control: DriveItem[];
        try {
          control = await this.provider.listFolderChildrenById(child.id);
        } catch {
          return "unknown";
        }
        if (control.some((entry) => !FIRST_SYNC_LAN_CONTROL_NAMES.has(entry.name ?? ""))) {
          return "blocked";
        }
      } else {
        return "blocked";
      }
    }
    return hasFiles ? "files-only" : "empty";
  }

  /** New-repository admission: re-read name ownership, then create the vault
   *  folder create-only. A directory race returns name-taken without adopting
   *  the winner or letting a later registration transfer look like ownership. */
  async beginFreshVaultScope(name: string): Promise<FirstRemoteScopeAdmission> {
    const naming = this.provider.vaultNaming;
    if (!naming) {
      throw new Error("Cloud repository name admission is unavailable");
    }
    const displayName = vaultDisplayName(name);
    const key = vaultNameKey(displayName);
    const directories = await naming.listVaultDirectories();
    if (directories.some(
      (directory) => typeof directory.name === "string"
        && vaultNameKey(vaultDisplayName(directory.name)) === key,
    )) {
      return { kind: "name-unavailable", reason: "claimed" };
    }
    const snapshot = await this.readRegistrySnapshot(naming);
    if (snapshot && registryClaimsVaultName(snapshot.registry, key)) {
      return { kind: "name-unavailable", reason: "claimed" };
    }
    // A transport/server failure here may have created the folder before its
    // answer was lost. Leave the error to the caller's confirmed-rebuild retry
    // path instead of reporting a clean "name unavailable" or adopting a winner.
    const created = await naming.createFreshVaultScope(displayName);
    return created.kind === "name-taken"
      ? { kind: "name-unavailable", reason: "name-taken" }
      : { kind: "ready", scope: created.scope };
  }

  /** Execution-time admission for a first remote scope. The first-sync entry
   *  already showed any offer; this re-observe still stops when the chosen
   *  route became unsafe while the user was answering. */
  async acquireFirstRemoteScope(
    name: string,
    intent: "existing" | "fresh",
  ): Promise<FirstRemoteScopeAdmission> {
    const naming = this.provider.vaultNaming;
    if (!naming) {
      throw new Error("Cloud repository name admission is unavailable");
    }
    if (intent === "fresh") return await this.beginFreshVaultScope(name);
    const decision = await this.inspectFirstSyncVaultName(name);
    if (decision.kind === "unverified") {
      // A failed read is not proof of an occupied name; keep it retryable
      // instead of sending the user to the rename/occupied prompt.
      throw new Error(
        "Cloud repository name could not be verified; try again later",
      );
    }
    if (decision.kind !== "join-existing" && decision.kind !== "resume-incomplete") {
      return {
        kind: "name-unavailable",
        reason: "not-joinable",
      };
    }
    return {
      kind: "ready",
      scope: await this.provider.initVaultScope(name),
    };
  }

  /**
   * User's choice for an externally renamed cloud folder. Both choices
   * re-read live facts first; restore renames by stable id + If-Match, adopt
   * writes an intent against the live folder version and lets the normal gate
   * publish it. A stale intent is cancelled by the expected folder eTag when
   * the other device's choice already changed the folder.
   */
  async resolveExternalCloudRename(
    scope: SyncScope,
    choice: "restore" | "adopt",
  ): Promise<"resolved" | "adopt-occupied" | "restore-occupied" | "changed"> {
    const naming = this.provider.vaultNaming;
    if (!naming) return "changed";
    const vaultId = scope.vaultFolderId;
    const scopeKey = vaultScopeKey(scope);
    let local = normalizeLocalState(await this.localStore.read(), scopeKey);
    for (let step = 0; step < MAX_FOLLOWING_STEPS; step += 1) {
      const liveFolder = await this.provider.getDriveItemMetadataById(vaultId);
      if (!liveFolder || liveFolder.id !== vaultId || !liveFolder.folder || !liveFolder.name) {
        return "changed";
      }
      const liveName = vaultDisplayName(liveFolder.name);
      const snapshot = await this.readRegistrySnapshot(naming);
      if (!snapshot) return "changed";
      const registry = snapshot.registry;
      const entry = registry.vaults[vaultId];
      if (!entry) return "changed";
      if (liveName === entry.canonicalName) return "resolved";
      if (entry.intent) {
        if (entry.intent.toName === liveName) return "resolved";
        if (entry.intent.fromName === liveName) return "changed";
      }
      if (choice === "restore") {
        const liveDirs = await naming.listVaultDirectories();
        if (isVaultNameOccupied(registry, vaultId, entry.canonicalName, liveDirs)) {
          return "restore-occupied";
        }
        try {
          await this.provider.renameItem(
            this.getLocalName(),
            "",
            entry.canonicalName,
            vaultId,
            liveFolder.eTag ?? "",
          );
        } catch (error) {
          if (isCasConflict(error)) continue;
          throw error;
        }
        continue;
      }
      const targetName = liveName;
      const liveDirs = await naming.listVaultDirectories();
      if (isVaultNameOccupied(registry, vaultId, targetName, liveDirs)) {
        return "adopt-occupied";
      }
      const next = cloneVaultNameRegistry(registry);
      const nextEntry = next.vaults[vaultId];
      nextEntry.intent = {
        revision: nextEntry.revision + 1,
        fromName: nextEntry.canonicalName,
        toName: targetName,
        undo: false,
        initiatedBy: local.deviceId,
        ...(liveFolder.eTag !== undefined
          ? { expectedFolderETag: liveFolder.eTag }
          : {}),
        confirmInitiator: false,
      };
      const write = await this.writeRegistry(naming, snapshot, next);
      if (write === "conflict") continue;
      const nextLocal: VaultNameLocalStateV1 = {
        ...local,
        waitNoticeActive: false,
        occupiedNoticeFor: null,
        initiatedTarget: null,
        externalNoticeFor: null,
      };
      if (!sameLocalState(local, nextLocal)) {
        await this.localStore.write(nextLocal);
        local = nextLocal;
      }
      return "resolved";
    }
    return "changed";
  }

  /**
   * Reset / stop-sync deregistration: remove this device from the active
   * waiting set so it no longer blocks old-name release, then forget the
   * local confirmation. Best effort on the network — if the registry write
   * fails, clearing the local confirmation still lets the next sync
   * re-register this same device id and confirm the current revision.
   */
  async unregisterCurrentDevice(): Promise<void> {
    const raw = await this.localStore.read();
    const candidate = isRecord(raw) ? raw : null;
    const deviceId = typeof candidate?.deviceId === "string"
      ? candidate.deviceId
      : "";
    const rawScopeKey = typeof candidate?.scopeKey === "string"
      ? candidate.scopeKey
      : "";
    const vaultId = rawScopeKey.split("|")[2] ?? "";
    if (!deviceId) return;
    let failure: unknown = null;
    try {
      const naming = this.provider.vaultNaming;
      if (!naming || !vaultId) return;
      for (let step = 0; step < MAX_FOLLOWING_STEPS; step += 1) {
        const snapshot = await this.readRegistrySnapshot(naming);
        if (!snapshot) break;
        const entry = snapshot.registry.vaults[vaultId];
        if (!entry || !(deviceId in entry.devices)) break;
        const next = cloneVaultNameRegistry(snapshot.registry);
        const nextEntry = next.vaults[vaultId];
        delete nextEntry.devices[deviceId];
        releaseConfirmedVaultNames(nextEntry);
        const write = await this.writeRegistry(naming, snapshot, next);
        if (write === "conflict") continue;
        break;
      }
    } catch (error) {
      failure = error;
    } finally {
      await this.localStore.write({
        ...defaultLocalState(deviceId),
        scopeKey: "",
      });
    }
    if (failure) {
      throw failure instanceof Error
        ? failure
        : new Error("Vault name deregistration failed");
    }
  }

  /**
   * The user explicitly confirmed creating a new cloud repository because the
   * committed one and its current path were both missing. Hand the old
   * vault identity's shared name record to the newly created identity in the
   * same CAS registry so the next round does not reject the new repository as
   * another vault's occupied name. The old entry is retired by replacement,
   * never left behind as a same-name claimant.
   */
  async transferMissingVaultRegistration(input: {
    previousVaultId: string;
    nextVaultId: string;
    nextName: string;
  }): Promise<void> {
    const naming = this.provider.vaultNaming;
    if (!naming) return;
    const { previousVaultId, nextVaultId } = input;
    const nextName = vaultDisplayName(input.nextName);
    if (!previousVaultId || !nextVaultId || previousVaultId === nextVaultId) {
      return;
    }
    for (let step = 0; step < MAX_FOLLOWING_STEPS; step += 1) {
      const snapshot = await this.readRegistrySnapshot(naming);
      if (!snapshot) return;
      if (snapshot.registry.vaults[nextVaultId]) {
        if (!snapshot.registry.vaults[previousVaultId]) return;
        throw new Error(
          "Cloud repository name registration has both old and new identities",
        );
      }
      const previous = snapshot.registry.vaults[previousVaultId];
      if (!previous) return;
      const next = cloneVaultNameRegistry(snapshot.registry);
      delete next.vaults[previousVaultId];
      const moved = structuredClone(previous);
      moved.intent = null;
      if (moved.canonicalName !== nextName) {
        const previousCanonical = moved.canonicalName;
        moved.revision += 1;
        moved.previousName = previousCanonical;
        moved.canonicalName = nextName;
        moved.lastChangeWasUndo = false;
        if (
          vaultNameKey(previousCanonical) !== vaultNameKey(nextName)
          && !moved.retainedNames.some(
            (name) => vaultNameKey(name) === vaultNameKey(previousCanonical),
          )
        ) {
          moved.retainedNames.push(previousCanonical);
        }
      }
      next.vaults[nextVaultId] = moved;
      const write = await this.writeRegistry(naming, snapshot, next);
      if (write === "conflict") continue;
      return;
    }
    throw new Error(
      "Cloud repository name registration did not converge after transfer",
    );
  }

  private async readRegistrySnapshot(
    naming: NamingProvider,
  ): Promise<RegistrySnapshot | null> {
    const raw = await naming.readVaultNameRegistry();
    if (!raw) return null;
    return {
      id: raw.id,
      eTag: raw.eTag,
      registry: parseVaultNameRegistry(raw.content),
    };
  }

  private async writeRegistry(
    naming: NamingProvider,
    snapshot: RegistrySnapshot,
    next: VaultNameRegistryV1,
  ): Promise<"written" | "conflict"> {
    const content = serializeVaultNameRegistry(next);
    try {
      const result = await naming.updateVaultNameRegistry(
        snapshot.id,
        snapshot.eTag,
        content,
      );
      snapshot.eTag = result.eTag;
      snapshot.registry = next;
      return "written";
    } catch (error) {
      if (isCasConflict(error)) {
        // Force the next loop iteration to reload instead of reusing the
        // stale optimistic snapshot.
        snapshot.eTag = "";
        return "conflict";
      }
      throw error;
    }
  }
}
