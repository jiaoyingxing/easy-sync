/**
 * 设置页（1.13+ 声明式页面）行实现。
 *
 * 每个函数把一行设置装配到一个宿主 `Setting` 上，供 `settings-tab.ts` 的
 * 声明式页面调用；写入一律走现役 plugin API，文案一律复用现役 i18n 键。
 * 本模块是设置页行与排除/大文件工具的单一实现（<1.13 弹框轨道已随
 * 1.6.8 的 1.13.4 门槛退场，2026-11-07）。
 *
 * 宿主边界：`update()` 会重跑行渲染回调但不重建行节点（Resojot 1.13.7 实测），
 * 因此每个 applier 先把本行自己拥有的槽位复位（控件槽 `controlEl` 与自绘
 * desc 槽）再重画，保证反复重跑不重复追加。
 */
import {
  ExtraButtonComponent,
  FuzzySuggestModal,
  Notice,
  setIcon,
  Setting,
  TFolder,
} from "obsidian";
import type { DropdownComponent, TextComponent } from "obsidian";
import type EasySyncPlugin from "../main";
import type { CommunityPluginInventoryItem } from "../sync/community-plugin-inventory";
import type { SyncPathSettings } from "../main";
import { SyncPathSettingsUpdateError } from "../sync/sync-path-settings-error";
import { isPluginSelected } from "../sync/community-plugin-sync-policy";
import { cloneCommunityPluginSyncPolicy } from "../sync/community-plugin-sync-policy";
import {
  updateAllCommunityPluginSelections,
  type CommunityPluginSelectionColumn,
} from "../sync/community-plugin-selection-update";
import {
  MAX_FILE_SIZE_PRESET_OPTIONS_MB,
  UNLIMITED_MAX_FILE_SIZE_MB,
} from "../sync/types";
import {
  LAN_ACCELERATION_THRESHOLD_OPTIONS_MB,
  normalizeLanAccelerationThresholdMb,
} from "../sync/lan-acceleration";
import {
  isPathExcludedByFolders,
  normalizeExcludedFolders,
} from "../sync/local-scanner";
import { getConfigDir } from "../obsidian-compat";
import { ConfirmModal, type I18nFn } from "./confirm-modal";
import type { StatusIconLegendRow } from "./status-icon-legend";
import { ConfigSyncModal, isCommunityPluginRowHidden } from "./config-sync-modal";
import {
  formatDriveQuotaBytes,
  type DriveQuotaSnapshot,
} from "../onedrive/drive-quota";

/** 每个页面宿主自持一份的钩子（声明式页面用；弹框不经过本模块）。 */
export interface SettingsPageRowHost {
  readonly plugin: EasySyncPlugin;
  readonly t: I18nFn;
  /** 结构性变化后的宿主刷新（声明式＝`update()`）。 */
  refresh(): void;
  /** 已落盘的排除项变更（设置页在 `hide()` 统一触发计划重算）。 */
  noteExclusionChange(): void;
}

/** 幂等的自绘 desc 槽：按目标类名复用宿主节点，先清空再交给调用方重画。 */
function ensureDescSlot(setting: Setting, cls: string): HTMLElement {
  const existing = setting.descEl.querySelector<HTMLElement>(`:scope > .${cls}`);
  if (existing) {
    existing.empty();
    return existing;
  }
  return setting.descEl.createDiv({ cls });
}

/** 说明句的落点：`.setting-item-description` 文本元素（宿主形状随版本略有差异时回退到 descEl）。 */
function descTextEl(setting: Setting): HTMLElement {
  return setting.descEl.querySelector<HTMLElement>(
    ":scope > .setting-item-description",
  ) ?? setting.descEl;
}

/**
 * 登录页 OneDrive 账号行行名旁的只读容量 chip。
 *
 * 形态与「社区插件」两行一致（2026-12-01 用户复看后拍板）：chip 挂在
 * `nameEl`，行名容器加 `easy-sync-settings-name-with-chip`（flex+gap 间距），
 * chip 类复用 `.easy-sync-plugin-selection-chip`，文字沿用「同步：13/41」的
 * 「标签：数值」形状。
 *
 * 只在账号行 render 时调用：宿主打开登录页才渲染该行，这就是「打开设置页
 * 读取一次」的入口（`getSettingDefinitions()` 在加载时还会被搜索索引调用，
 * 不能放在那里）。`setName` 会重写 nameEl（真机 1.13 实测：先挂的 chip 会被
 * 冲掉），所以每次 render 先 setName 复位再挂 chip；异步返回时再核对账号与
 * 节点存活。
 *
 * 未登录、初始化/验证中或账号尚未绑定时不显示也不请求——账号未绑定时读数
 * 可能属于另一个账号。缓存与节流在 `DriveQuotaCache`，本函数不持有状态。
 */
export function applyAccountQuotaChip(
  setting: Setting,
  t: I18nFn,
  plugin: EasySyncPlugin,
): void {
  setting.setName(t("settings.account.name"));
  const auth = plugin.auth;
  const accountId = auth?.authState.accountId ?? "";
  if (
    auth?.authState.isLoggedIn !== true
    || (auth.isInitializing ?? false)
    || (auth.isPending ?? false)
    || !accountId
  ) return;
  setting.nameEl.addClass("easy-sync-settings-name-with-chip");
  const renderChip = (snapshot: DriveQuotaSnapshot | null): void => {
    if (!snapshot || snapshot.total <= 0) return;
    let chip = setting.nameEl.querySelector<HTMLElement>(
      ":scope > .easy-sync-plugin-selection-chip",
    );
    if (!chip) {
      chip = setting.nameEl.createSpan("easy-sync-plugin-selection-chip");
    }
    chip.setText(
      t("settings.account.storage.chip", {
        used: formatDriveQuotaBytes(snapshot.used),
        total: formatDriveQuotaBytes(snapshot.total),
      }),
    );
  };
  const cached = plugin.readDriveQuotaSnapshot();
  if (cached) renderChip(cached);
  void plugin.refreshDriveQuota().then((snapshot) => {
    if (
      !snapshot
      || snapshot.accountId !== (plugin.auth?.authState.accountId ?? "")
    ) return;
    if (setting.nameEl.isConnected === false) return;
    renderChip(snapshot);
  });
}

/** 同步范围族写入失败的统一提示（与弹框 `showSyncPathSettingsError` 同口径）。 */
function noticeForSyncPathSettingsError(
  plugin: EasySyncPlugin,
  error: unknown,
): void {
  const key = error instanceof SyncPathSettingsUpdateError
    ? error.code === "busy"
      ? "notice.syncPathSettings.busy"
      : "notice.syncPathSettings.recovery"
    : "notice.syncPathSettings.failed";
  new Notice(plugin.i18n.t(key));
}

// ===========================================================================
// 排除与大型文件工具（原 <1.13 弹框实现，随旧轨退场迁入；现役唯一入口在本页行）
// ===========================================================================

export interface SyncExclusionFolderCandidate {
  path: string;
}

export function buildSyncExclusionFolderCandidates(
  localFolderPaths: readonly string[],
  remoteFolderPaths: readonly string[],
  excludedFolders: readonly string[],
  configDir: string,
): SyncExclusionFolderCandidate[] {
  const unique = new Map<string, SyncExclusionFolderCandidate>();
  for (const candidate of [...localFolderPaths, ...remoteFolderPaths]) {
    const [normalized] = normalizeExcludedFolders([candidate], configDir);
    if (
      !normalized
      || isPathExcludedByFolders(normalized, excludedFolders)
    ) continue;
    const key = normalized.toLocaleLowerCase("en-US");
    if (!unique.has(key)) unique.set(key, { path: normalized });
  }
  return [...unique.values()].sort(
    (left, right) => left.path.localeCompare(right.path),
  );
}

type MaxFileSizeSelection =
  | { kind: "preset"; value: number }
  | { kind: "unlimited" }
  | { kind: "custom" };

export function resolveMaxFileSizeSelection(currentMb: number): MaxFileSizeSelection {
  if (currentMb === UNLIMITED_MAX_FILE_SIZE_MB) return { kind: "unlimited" };
  if (MAX_FILE_SIZE_PRESET_OPTIONS_MB.includes(currentMb)) {
    return { kind: "preset", value: currentMb };
  }
  return { kind: "custom" };
}

/** Accepts only positive whole MiB values; everything else is a visible rejection. */
export function parseMaxFileSizeInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number.parseInt(trimmed, 10);
  return value > 0 ? value : null;
}

class SyncExclusionFolderPicker
  extends FuzzySuggestModal<SyncExclusionFolderCandidate> {
  constructor(
    private plugin: EasySyncPlugin,
    private remoteFolderPaths: readonly string[],
    private onChoose: (folder: SyncExclusionFolderCandidate) => void,
  ) {
    super(plugin.app);
    this.setPlaceholder(plugin.i18n.t("settings.syncExclusion.pickerPlaceholder"));
  }

  getItems(): SyncExclusionFolderCandidate[] {
    const configDir = getConfigDir(this.plugin.app.vault);
    const localFolderPaths = this.plugin.app.vault.getAllLoadedFiles()
      .filter((file): file is TFolder => file instanceof TFolder)
      .map((folder) => folder.path);
    return buildSyncExclusionFolderCandidates(
      localFolderPaths,
      this.remoteFolderPaths,
      this.plugin.excludedFolders,
      configDir,
    );
  }

  getItemText(folder: SyncExclusionFolderCandidate): string {
    return folder.path;
  }

  onChooseItem(folder: SyncExclusionFolderCandidate): void {
    this.onChoose(folder);
  }
}

/**
 * 按需打开文件夹排除选择器（设置页行专用入口；候选由调用方先取好，
 * 因为选择器的候选读取是同步的）。
 */
export function openSyncExclusionFolderPicker(
  plugin: EasySyncPlugin,
  remoteFolderPaths: readonly string[],
  onChoose: (folder: SyncExclusionFolderCandidate) => void,
): void {
  new SyncExclusionFolderPicker(plugin, remoteFolderPaths, onChoose).open();
}

interface ExclusionChipOptions {
  disabled?: boolean;
  removeLabel: (path: string) => string;
  onRemove: (path: string) => Promise<boolean>;
}

export function renderExcludedFolderChips(
  containerEl: HTMLElement,
  paths: readonly string[],
  options: ExclusionChipOptions,
): void {
  containerEl.empty();
  containerEl.addClass("easy-sync-exclusion-chips");
  containerEl.setAttribute("role", "list");

  for (const path of paths) {
    const chipEl = containerEl.createDiv({
      cls: "easy-sync-exclusion-chip",
      attr: { role: "listitem" },
    });
    chipEl.createSpan({
      cls: "easy-sync-exclusion-chip-label",
      text: path,
    });

    let removing = false;
    const removeLabel = options.removeLabel(path);
    const removeButton = new ExtraButtonComponent(chipEl)
      .setIcon("x")
      .setTooltip(removeLabel)
      .setDisabled(options.disabled ?? false)
      .onClick(async () => {
        if (removing) return;
        removing = true;
        removeButton.setDisabled(true);
        const removed = await options.onRemove(path);
        if (!removed && removeButton.extraSettingsEl.isConnected) {
          removing = false;
          removeButton.setDisabled(options.disabled ?? false);
        }
      });
    removeButton.extraSettingsEl.addClass("easy-sync-exclusion-chip-remove");
    removeButton.extraSettingsEl.setAttribute("aria-label", removeLabel);
  }
}

export async function updateExcludedFoldersFromUi(
  plugin: EasySyncPlugin,
  paths: readonly string[],
): Promise<boolean> {
  try {
    await plugin.updateExcludedFolders(paths);
    return true;
  } catch (error) {
    noticeForSyncPathSettingsError(plugin, error);
    return false;
  }
}

// ===========================================================================
// 同步范围页
// ===========================================================================

export interface ScopeToggleRowConfig {
  key: string;
  get: () => boolean;
  patch: (value: boolean) => Partial<SyncPathSettings>;
}

/** 范围开关行（核心插件／编辑器设置／外观设置／主题与代码片段／快捷键／书签）。 */
export function applyScopeToggleRow(
  setting: Setting,
  host: SettingsPageRowHost,
  config: ScopeToggleRowConfig,
): void {
  const { plugin, t } = host;
  setting.controlEl.empty();
  setting
    .setName(t(`${config.key}.name`))
    .setDesc(t(`${config.key}.desc`))
    .addToggle((toggle) => {
      toggle.setValue(config.get()).onChange(async (value) => {
        const previous = config.get();
        toggle.setDisabled(true);
        try {
          await plugin.updateSyncPathSettings(config.patch(value));
        } catch (error) {
          toggle.setValue(previous);
          noticeForSyncPathSettingsError(plugin, error);
        } finally {
          toggle.setDisabled(false);
        }
      });
    });
}

interface ScopeInventoryCache {
  revision: number;
  items: CommunityPluginInventoryItem[] | null;
  pending: Promise<CommunityPluginInventoryItem[]> | null;
}

/** 社区插件范围缓存：按主插件的库存 revision 失效，并合并同一 revision 的加载。 */
const scopeInventoryCache = new WeakMap<EasySyncPlugin, ScopeInventoryCache>();

function scopeInventoryEntry(plugin: EasySyncPlugin): ScopeInventoryCache {
  const revision = plugin.getCommunityPluginInventoryRevision();
  const cached = scopeInventoryCache.get(plugin);
  if (cached && cached.revision === revision) return cached;
  const entry: ScopeInventoryCache = {
    revision,
    items: null,
    pending: null,
  };
  scopeInventoryCache.set(plugin, entry);
  return entry;
}

function readyScopeInventory(
  plugin: EasySyncPlugin,
): CommunityPluginInventoryItem[] | null {
  const entry = scopeInventoryEntry(plugin);
  if (entry.items !== null) return entry.items;
  void loadScopeInventory(plugin).catch(() => {
    // 清单加载失败：保持 chip 隐藏（与弹框同口径，错误由管理面承接）。
  });
  return null;
}

function loadScopeInventory(
  plugin: EasySyncPlugin,
): Promise<CommunityPluginInventoryItem[]> {
  const entry = scopeInventoryEntry(plugin);
  if (entry.items !== null) return Promise.resolve(entry.items);
  if (entry.pending === null) {
    const revision = entry.revision;
    entry.pending = plugin.getCommunityPluginInventory().then(
      (items) => {
        if (entry.revision === revision) {
          entry.items = items;
          entry.pending = null;
        }
        return items;
      },
      (error: unknown) => {
        if (entry.revision === revision) entry.pending = null;
        throw error;
      },
    );
  }
  return entry.pending;
}

function isScopeParticipationEnabled(
  plugin: EasySyncPlugin,
  pluginId: string,
  column: CommunityPluginSelectionColumn,
): boolean {
  const filesEnabled = plugin.isCommunityPluginFilesParticipationEnabled(pluginId);
  if (column === "files") return filesEnabled;
  return plugin.syncPluginData
    && filesEnabled
    && isPluginSelected(plugin.communityPluginSyncPolicy.data, pluginId);
}

/** 社区插件／社区插件数据行：管理齿轮＋开关＋选项 chip（与弹框同口径）。 */
export function applyCommunityPluginScopeRow(
  setting: Setting,
  host: SettingsPageRowHost,
  column: CommunityPluginSelectionColumn,
): void {
  const { plugin, t } = host;
  let busy = false;
  let pending: boolean | null = null;
  setting.controlEl.empty();
  const getEnabled = (): boolean =>
    column === "files" ? plugin.syncCommunityPlugins : plugin.syncPluginData;

  let toggleRef: { setValue: (v: boolean) => unknown; setDisabled: (v: boolean) => unknown } | null = null;
  let manageRef: { setDisabled: (v: boolean) => unknown } | null = null;

  const setChipText = (text: string): void => {
    chipEl.setText(text);
    if (text === "") chipEl.addClass("is-hidden");
    else chipEl.removeClass("is-hidden");
  };

  const computeChipText = (): string => {
    const inventory = readyScopeInventory(plugin);
    if (inventory === null) {
      void loadScopeInventory(plugin).then(
        () => renderChip(),
        () => undefined,
      );
      return "";
    }
    const cleaned = plugin.getCommunityPluginCloudCleanupMarkers();
    const cleanedPluginIds = new Set(
      cleaned.map((marker) => marker.pluginId),
    );
    const rows = (column === "files"
      ? inventory
      : inventory.filter((item) =>
        isScopeParticipationEnabled(plugin, item.id, "files")))
      .filter((item) => !isCommunityPluginRowHidden({
        column,
        item,
        cleanedPluginIds,
      }));
    if (rows.length === 0) return "";
    const enabledCount = rows.filter((item) =>
      isScopeParticipationEnabled(plugin, item.id, column)).length;
    return t("settings.communityPlugins.selectionSummary", {
      enabled: enabledCount,
      total: rows.length,
    });
  };

  const renderChip = (): void => {
    const enabled = pending ?? getEnabled();
    const active = enabled && !busy;
    if (!active) {
      setChipText("");
      return;
    }
    setChipText(computeChipText());
  };

  const refreshRow = (): void => {
    const enabled = pending ?? getEnabled();
    toggleRef?.setValue(enabled);
    toggleRef?.setDisabled(busy);
    manageRef?.setDisabled(busy);
    renderChip();
  };

  // 行类与弹框同源（styles.css 的 .setting-item-name flex+gap），没有它 chip
  // 会紧贴行名。chip 挂点必须在最后一次 setName 之后：setName 会重写 nameEl
  // 内容，先挂上去的 chip 节点会被冲掉（真机 1.13：同步 chip 消失）；
  // update() 重跑时同样由 setName 先清场再重建。
  setting.setClass("easy-sync-community-plugin-scope-setting");
  setting
    .setName(t(`${column === "files" ? "settings.syncCommunityPlugins" : "settings.syncPluginData"}.name`))
    .setDesc(t(`${column === "files" ? "settings.syncCommunityPlugins" : "settings.syncPluginData"}.desc`))
    .addButton((button) => {
      manageRef = button;
      button
        .setIcon("settings")
        .setTooltip(t(
          column === "files"
            ? "settings.communityPlugins.manage.files"
            : "settings.communityPlugins.manage.data",
        ))
        .onClick(() => {
          new ConfigSyncModal(
            plugin,
            column === "files" ? "community-plugin-files" : "community-plugin-data",
            () => {
              scopeInventoryCache.delete(plugin);
              renderChip();
            },
          ).open();
        });
      button.buttonEl.addClass("clickable-icon");
      button.buttonEl.setAttribute(
        "aria-label",
        t(
          column === "files"
            ? "settings.communityPlugins.manage.files"
            : "settings.communityPlugins.manage.data",
        ),
      );
    })
    .addToggle((toggle) => {
      toggleRef = toggle;
      toggle.setValue(getEnabled()).onChange((value) => {
        void (async () => {
          if (busy) return;
          // 宿主重绘触发的 onChange（值已一致）不是用户动作。
          if (value === getEnabled()) return;
          if (column === "data" && value && !plugin.syncCommunityPlugins) {
            refreshRow();
            new Notice(t("notice.communityPlugins.enableFilesFirst"));
            return;
          }
          const requiresExperimentalConfirmation = column === "data" && value;
          if (!requiresExperimentalConfirmation) pending = value;
          busy = true;
          refreshRow();
          try {
            if (column === "files") {
              await plugin.updateCommunityPluginFilesScope(value);
              return;
            }
            const inventory = value
              ? await loadScopeInventory(plugin)
              : readyScopeInventory(plugin) ?? [];
            const knownPluginIds = inventory
              .filter((item) =>
                isScopeParticipationEnabled(plugin, item.id, "files")
                && (
                  item.dataLocally
                  || item.dataRemotely
                  || item.dataHistoricallyPresent === true
                ))
              .map((item) => item.id);
            if (requiresExperimentalConfirmation) {
              const confirmed = await new ConfirmModal(
                plugin.app,
                t("settings.communityPlugins.data.experimentalConfirmTitle"),
                t("settings.communityPlugins.data.experimentalConfirm"),
                t("confirm.cancel"),
                t,
                {
                  steps: [
                    t(
                      "settings.communityPlugins.data.experimentalBulkStep.shared",
                    ),
                    t("settings.communityPlugins.data.experimentalBulkStep.replace"),
                    t("settings.communityPlugins.data.experimentalBulkStep.conflict"),
                  ],
                  warning: t("settings.communityPlugins.data.experimentalWarning"),
                  // Accept key = the dialog's only action → solid tier
                  // (2026-11-27 second pass). No file is deleted, but "the
                  // other device's edits are lost" is stated in the steps, and
                  // that loss is what the solid red reads as.
                  danger: "destroy",
                },
              ).awaitConfirm();
              if (!confirmed) return;
              pending = value;
              refreshRow();
            }
            const next = updateAllCommunityPluginSelections(
              {
                filesEnabled: plugin.syncCommunityPlugins,
                dataEnabled: plugin.syncPluginData,
                policy: cloneCommunityPluginSyncPolicy(plugin.communityPluginSyncPolicy),
              },
              column,
              value,
              knownPluginIds,
            );
            await plugin.updateSyncPathSettings({
              syncCommunityPlugins: next.filesEnabled,
              syncPluginData: next.dataEnabled,
              communityPluginSyncPolicy: next.policy,
            });
          } catch (error) {
            noticeForSyncPathSettingsError(plugin, error);
          } finally {
            scopeInventoryCache.delete(plugin);
            pending = null;
            busy = false;
            refreshRow();
          }
        })();
      });
    });

  const chipEl = setting.nameEl.createSpan("easy-sync-plugin-selection-chip");
  chipEl.addClass("is-hidden");
  renderChip();
}

/** 不同步的文件夹行：添加按钮（候选按需拉取）＋可移除 chips。 */
export function applyExcludedFoldersRow(
  setting: Setting,
  host: SettingsPageRowHost,
): void {
  const { plugin, t } = host;
  let loading = false;
  setting
    .setName(t("settings.syncExclusion.folders.name"))
    .setDesc(t("settings.syncExclusion.folders.desc"))
    .controlEl.empty();

  const renderChips = (): void => {
    const descriptionEl = descTextEl(setting);
    if (plugin.excludedFolders.length === 0) {
      descriptionEl.setText(
        `${t("settings.syncExclusion.folders.desc")}${t("settings.syncExclusion.empty")}`,
      );
      return;
    }
    descriptionEl.setText(t("settings.syncExclusion.folders.desc"));
    const chipHost = ensureDescSlot(setting, "easy-sync-exclusion-chips-host");
    renderExcludedFolderChips(chipHost, plugin.excludedFolders, {
      removeLabel: (path) => t("settings.syncExclusion.removeFolder", { path }),
      onRemove: async (path) => {
        const saved = await updateExcludedFoldersFromUi(
          plugin,
          plugin.excludedFolders.filter((current) => current !== path),
        );
        if (saved) {
          host.noteExclusionChange();
          renderChips();
          // 根级入口的「排除 {n} 项」现值随之重估（声明式＝update()）。
          host.refresh();
        }
        return saved;
      },
    });
  };

  setting
    .addButton((button) => {
      button.setButtonText(t("settings.syncExclusion.add")).onClick(() => {
        void (async () => {
          if (loading) return;
          loading = true;
          button.setDisabled(true);
          try {
            const snapshot = await plugin.createSyncExclusionFolderSnapshot();
            openSyncExclusionFolderPicker(
              plugin,
              snapshot.remoteFolderPaths,
              (folder) => {
                void (async () => {
                  const saved = await updateExcludedFoldersFromUi(
                    plugin,
                    [...plugin.excludedFolders, folder.path],
                  );
                  if (saved) {
                    host.noteExclusionChange();
                    renderChips();
                    // 根级入口的「排除 {n} 项」现值随之重估（声明式＝update()）。
                    host.refresh();
                  }
                })();
              },
            );
          } catch (error) {
            plugin.diag.warn(
              "state",
              "failed to prepare cloud folder exclusion candidates",
              error,
            );
            // 失败回退沿用现役：以本机候选打开选择器。
            openSyncExclusionFolderPicker(plugin, [], (folder) => {
              void (async () => {
                const saved = await updateExcludedFoldersFromUi(
                  plugin,
                  [...plugin.excludedFolders, folder.path],
                );
                if (saved) {
                  host.noteExclusionChange();
                  renderChips();
                  // 根级入口的「排除 {n} 项」现值随之重估（声明式＝update()）。
                  host.refresh();
                }
              })();
            });
          } finally {
            loading = false;
            button.setDisabled(false);
          }
        })();
      });
    });
  renderChips();
}

/** 不同步的大文件行（预设下拉＋自定义输入；超限文件不参与同步）。 */
export function applyMaxFileSizeRow(
  setting: Setting,
  host: SettingsPageRowHost,
): void {
  const { plugin, t } = host;
  setting.controlEl.empty();
  let textRef: TextComponent | null = null;
  let dropdownRef: DropdownComponent | null = null;
  let descEl: HTMLElement | null = null;
  const descText = (): string =>
    plugin.syncMaxFileSizeMb === UNLIMITED_MAX_FILE_SIZE_MB
      ? t("settings.maxFileSize.descUnlimited")
      : t("settings.maxFileSize.desc", { size: `${plugin.syncMaxFileSizeMb} MB` });

  const syncDropdown = (): void => {
    const selection = resolveMaxFileSizeSelection(plugin.syncMaxFileSizeMb);
    dropdownRef?.setValue(
      selection.kind === "preset" ? String(selection.value) : selection.kind,
    );
  };
  const refreshDesc = (): void => {
    if (descEl) descEl.setText(descText());
  };
  const syncCustomText = (): void => {
    if (!textRef) return;
    const selection = resolveMaxFileSizeSelection(plugin.syncMaxFileSizeMb);
    textRef.inputEl.hidden = selection.kind !== "custom";
    textRef.setValue(
      selection.kind === "custom" ? String(plugin.syncMaxFileSizeMb) : "",
    );
    syncDropdown();
    refreshDesc();
  };
  const persist = async (value: number): Promise<void> => {
    const previous = plugin.syncMaxFileSizeMb;
    plugin.syncMaxFileSizeMb = value;
    try {
      await plugin.saveSyncSettings();
    } catch {
      plugin.syncMaxFileSizeMb = previous;
      plugin.applyMaxFileSize();
      syncDropdown();
      new Notice(t("notice.settingsSaveFailed"));
      return;
    }
    plugin.applyMaxFileSize();
    refreshDesc();
  };

  setting
    .setName(t("settings.maxFileSize.name"))
    .setDesc(descText())
    .addText((text) => {
      textRef = text;
      const selection = resolveMaxFileSizeSelection(plugin.syncMaxFileSizeMb);
      text.setValue(selection.kind === "custom" ? String(plugin.syncMaxFileSizeMb) : "");
      text.setPlaceholder(t("settings.maxFileSize.customPlaceholder"));
      text.inputEl.inputMode = "numeric";
      text.inputEl.hidden = selection.kind !== "custom";
      text.inputEl.setAttribute(
        "aria-label",
        t("settings.maxFileSize.customPlaceholder"),
      );
      text.inputEl.addEventListener("blur", () => {
        if (parseMaxFileSizeInput(text.getValue()) === null) {
          new Notice(t("settings.maxFileSize.invalidValue"));
          text.setValue(
            plugin.syncMaxFileSizeMb > 0 ? String(plugin.syncMaxFileSizeMb) : "",
          );
        }
        syncCustomText();
      });
      text.onChange((raw) => {
        const parsed = parseMaxFileSizeInput(raw);
        if (parsed !== null) void persist(parsed);
      });
    })
    .addDropdown((dropdown) => {
      dropdownRef = dropdown;
      for (const preset of MAX_FILE_SIZE_PRESET_OPTIONS_MB) {
        dropdown.addOption(
          String(preset),
          t("settings.maxFileSize.optionMb", { size: preset }),
        );
      }
      dropdown.addOption("unlimited", t("settings.maxFileSize.optionUnlimited"));
      dropdown.addOption("custom", t("settings.maxFileSize.optionCustom"));
      syncDropdown();
      dropdown.onChange((value) => {
        if (value === "custom") {
          if (textRef) {
            textRef.inputEl.hidden = false;
            textRef.inputEl.focus();
          }
          return;
        }
        if (textRef) textRef.inputEl.hidden = true;
        const next = value === "unlimited"
          ? UNLIMITED_MAX_FILE_SIZE_MB
          : Number.parseInt(value, 10);
        if (!Number.isFinite(next)) return;
        void persist(next);
      });
    });
  descEl = descTextEl(setting);
  refreshDesc();
}

// ===========================================================================
// 自动同步页
// ===========================================================================

/** 定时同步滑条（0＝关闭该项；滑条填充与数值读出由宿主 1.13+ 自绘）。 */
export function applySyncIntervalRow(
  setting: Setting,
  host: SettingsPageRowHost,
): void {
  const { plugin, t } = host;
  setting.controlEl.empty();
  let lastValue = plugin.syncInterval;
  let descEl: HTMLElement | null = null;
  const describe = (minutes: number): string =>
    minutes === 0
      ? t("settings.syncInterval.disabledDesc")
      : t("settings.syncInterval.desc", { minutes });
  const renderDesc = (): void => descEl?.setText(describe(lastValue));

  setting
    .setName(t("settings.syncInterval.name"))
    .setDesc(describe(lastValue))
    .addSlider((slider) => {
      slider
        .setLimits(0, 10, 1)
        .setValue(plugin.syncInterval)
        .onChange(async (value) => {
          lastValue = value;
          renderDesc();
          const previous = plugin.syncInterval;
          plugin.syncInterval = value;
          try {
            await plugin.saveSyncSettings();
          } catch {
            plugin.syncInterval = previous;
            lastValue = previous;
            slider.setValue(previous);
            renderDesc();
            new Notice(t("notice.settingsSaveFailed"));
            return;
          }
          plugin.restartAutoSync();
          host.refresh();
        });
    });
  descEl = descTextEl(setting);
  renderDesc();
}

/** 修改后触发同步滑条（0＝关闭该项；滑条填充与数值读出由宿主 1.13+ 自绘）。 */
export function applyAutoSyncChangeDelayRow(
  setting: Setting,
  host: SettingsPageRowHost,
): void {
  const { plugin, t } = host;
  setting.controlEl.empty();
  let lastValue = plugin.autoSyncChangeDelaySeconds;
  let descEl: HTMLElement | null = null;
  const describe = (seconds: number): string =>
    seconds === 0
      ? t("settings.autoSyncChangeDelay.disabledDesc")
      : t("settings.autoSyncChangeDelay.desc", { seconds });
  const renderDesc = (): void => descEl?.setText(describe(lastValue));

  setting
    .setName(t("settings.autoSyncChangeDelay.name"))
    .setDesc(describe(lastValue))
    .addSlider((slider) => {
      slider
        .setLimits(0, 10, 1)
        .setValue(plugin.autoSyncChangeDelaySeconds)
        .onChange(async (value) => {
          lastValue = value;
          renderDesc();
          const previous = plugin.autoSyncChangeDelaySeconds;
          const masterWasOn = plugin.isAutoSyncMasterEnabled();
          plugin.setAutoSyncChangeDelaySeconds(value);
          try {
            await plugin.saveSyncSettings();
          } catch {
            plugin.setAutoSyncChangeDelaySeconds(previous);
            lastValue = previous;
            slider.setValue(previous);
            renderDesc();
            new Notice(t("notice.settingsSaveFailed"));
            return;
          }
          // 延迟通道翻转总开关（最后一条通道开/关）时重挂自动同步面；
          // 普通微调保留在途脏窗口，不重挂。
          if (plugin.isAutoSyncMasterEnabled() !== masterWasOn) {
            plugin.restartAutoSync();
          }
          host.refresh();
        });
    });
  descEl = descTextEl(setting);
  renderDesc();
}

/** 启动后立即同步开关（默认开启；翻总开关时与两条滑条同规重挂自动同步面）。 */
export function applyAutoSyncOnStartupRow(
  setting: Setting,
  host: SettingsPageRowHost,
): void {
  const { plugin, t } = host;
  setting.controlEl.empty();
  setting
    .setName(t("settings.autoSyncOnStartup.name"))
    .setDesc(t("settings.autoSyncOnStartup.desc"))
    .addToggle((toggle) => {
      toggle
        .setValue(plugin.autoSyncOnStartup)
        .onChange(async (value) => {
          const previous = plugin.autoSyncOnStartup;
          const masterWasOn = plugin.isAutoSyncMasterEnabled();
          plugin.setAutoSyncOnStartup(value);
          try {
            await plugin.saveSyncSettings();
          } catch {
            plugin.setAutoSyncOnStartup(previous);
            toggle.setValue(previous);
            new Notice(t("notice.settingsSaveFailed"));
            return;
          }
          // 本通道可以独自决定总开关（它是唯一开着、或最后关掉的通道时）：
          // 翻转总开关时与两条滑条同规重挂自动同步面，普通微调不动。
          if (plugin.isAutoSyncMasterEnabled() !== masterWasOn) {
            plugin.restartAutoSync();
          }
          host.refresh();
        });
    });
}

/** 自动处理开关行（policy 键直接落盘，失败回滚）。 */
export function applyAutomaticHandlingRow(
  setting: Setting,
  host: SettingsPageRowHost,
  policyKey: "autoDeleteLocalFiles" | "mergeNonOverlappingText",
): void {
  const { plugin, t } = host;
  setting.controlEl.empty();
  setting
    .setName(t(`settings.automaticHandling.${policyKey}.name`))
    .setDesc(t(`settings.automaticHandling.${policyKey}.desc`))
    .addToggle((toggle) => {
      toggle
        .setValue(plugin.automaticHandlingPolicy[policyKey])
        .onChange(async (value) => {
          try {
            await plugin.updateAutomaticHandlingPolicy({
              ...plugin.automaticHandlingPolicy,
              [policyKey]: value,
            });
          } catch {
            // 写入失败时策略已在内存回滚，直接读现值把控件拨回。
            toggle.setValue(plugin.automaticHandlingPolicy[policyKey]);
            new Notice(t("notice.settingsSaveFailed"));
          }
        });
    });
}

// ===========================================================================
// 显示页
// ===========================================================================

/** 通知横幅档位行（下拉＋档位说明句）。 */
export function applyNotificationPopupsRow(
  setting: Setting,
  host: SettingsPageRowHost,
): void {
  const { plugin, t } = host;
  setting.controlEl.empty();
  const hintEl = ensureDescSlot(setting, "easy-sync-notification-popups-hint");
  const renderHint = (): void => {
    hintEl.setText(t(`settings.notificationPopups.hint.${plugin.notificationPopups}`));
  };
  setting
    .setName(t("settings.notificationPopups.name"))
    .addDropdown((dropdown) => {
      dropdown
        .addOption("all", t("settings.notificationPopups.option.all"))
        .addOption("important", t("settings.notificationPopups.option.important"))
        .addOption("off", t("settings.notificationPopups.option.off"))
        .setValue(plugin.notificationPopups)
        .onChange(async (value) => {
          const previous = plugin.notificationPopups;
          plugin.notificationPopups =
            value === "important" || value === "off" ? value : "all";
          try {
            await plugin.saveSyncSettings();
          } catch {
            plugin.notificationPopups = previous;
            dropdown.setValue(previous);
            new Notice(t("notice.settingsSaveFailed"));
            return;
          }
          plugin.applyNotificationPopups();
          renderHint();
          // 根级「显示」入口的现值随档位重估。
          host.refresh();
        });
    });
    renderHint();
}

/** 状态图标开关行。跨端同一个开关：桌面常规 UI 控制本插件状态项显隐，移动端
 *  UI 形态（含桌面 `app.emulateMobile()`）控制宿主隐藏状态栏的强显。 */
export function applyStatusIconRow(
  setting: Setting,
  host: SettingsPageRowHost,
): void {
  const { plugin, t } = host;
  setting.controlEl.empty();
  setting
    .setName(t("settings.statusIcon.name"))
    .setDesc(t("settings.statusIcon.desc"))
    .addToggle((toggle) => {
      toggle
        .setValue(plugin.statusIcon)
        .onChange(async (value) => {
          const previous = plugin.statusIcon;
          plugin.statusIcon = value;
          try {
            await plugin.saveSyncSettings();
          } catch {
            // 写入失败时内存已回滚，直接读现值把控件拨回。
            plugin.statusIcon = previous;
            toggle.setValue(previous);
            new Notice(t("notice.settingsSaveFailed"));
            return;
          }
          plugin.applyStatusIcon();
        });
    });
}

/**
 * 「图标含义」说明组里的一行（2026-11-29 用户拍板）：裸图标（着色按真实状态）
 * ＋ 一行文字。
 *
 * 与「我的其他插件」那行的差别是用户点名的三条：**不带背景块**、**图标颜色
 * 按实际状态**、**只有一行文字**（那行是图标＋名称／简介＋chevron 三件套）。
 * 图标与着色组由 `STATUS_ICON_LEGEND_ROWS` 提供，本函数只负责画。
 */
export function renderStatusIconLegendRow(
  setting: Setting,
  row: StatusIconLegendRow,
  t: I18nFn,
): void {
  setting.settingEl.empty();
  setting.settingEl.addClass("easy-sync-status-legend-row");
  setting.settingEl.setAttribute("aria-hidden", "false");
  const iconEl = setting.settingEl.createSpan({
    cls: "easy-sync-status-legend-icon",
  });
  // 着色组走与状态栏同一套 `.is-*` 类名：连接中不落组＝中性灰，与真实一致。
  if (row.group) {
    iconEl.addClass(`is-${row.group}`);
  }
  setIcon(iconEl, row.iconId);
  setting.settingEl.createSpan({
    cls: "easy-sync-status-legend-text",
    text: t(`settings.statusIconLegend.row.${row.key}`),
  });
}

/**
 * S4 维护页「实验性」组：局域网加速开关。开关只改下载字节来源，默认开（实验性保留）；
 * 关掉后已注入的 dev 下载源也不会被使用（运行时门在客户端与执行器各一道）。
 */
export function applyLanAccelerationRow(
  setting: Setting,
  host: SettingsPageRowHost,
): void {
  const { plugin, t } = host;
  setting.controlEl.empty();
  setting
    .setName(t("settings.lanAcceleration.name"))
    .setDesc(t("settings.lanAcceleration.desc"))
    .addToggle((toggle) => {
      toggle.setValue(plugin.lanAccelerationEnabled).onChange(async (value) => {
        const previous = plugin.lanAccelerationEnabled;
        plugin.lanAccelerationEnabled = value;
        try {
          await plugin.saveSyncSettings();
        } catch {
          plugin.lanAccelerationEnabled = previous;
          toggle.setValue(previous);
          new Notice(t("notice.settingsSaveFailed"));
          return;
        }
        plugin.applyLanAccelerationRuntime();
        // 阈值行按开关显隐：结构性变化走宿主 update()。
        host.refresh();
      });
    });
}

/** S4 触发文件大小下拉；开关关闭时整行由声明侧 visible 隐藏。 */
export function applyLanAccelerationThresholdRow(
  setting: Setting,
  host: SettingsPageRowHost,
): void {
  const { plugin, t } = host;
  setting.controlEl.empty();
  setting
    .setName(t("settings.lanAccelerationThreshold.name"))
    .setDesc(t("settings.lanAccelerationThreshold.desc"))
    .addDropdown((dropdown) => {
      for (const option of LAN_ACCELERATION_THRESHOLD_OPTIONS_MB) {
        dropdown.addOption(
          String(option),
          option === 0
            ? t("settings.lanAccelerationThreshold.optionAll")
            : t("settings.lanAccelerationThreshold.optionMb", { size: option }),
        );
      }
      dropdown
        .setValue(String(plugin.lanAccelerationThresholdMb))
        .onChange(async (value) => {
          const previous = plugin.lanAccelerationThresholdMb;
          const next = normalizeLanAccelerationThresholdMb(Number(value));
          plugin.lanAccelerationThresholdMb = next;
          try {
            await plugin.saveSyncSettings();
          } catch {
            plugin.lanAccelerationThresholdMb = previous;
            dropdown.setValue(String(previous));
            new Notice(t("notice.settingsSaveFailed"));
            return;
          }
          plugin.applyLanAccelerationRuntime();
        });
    });
}

// ===========================================================================
// 维护页
// ===========================================================================

/**
 * 件③ 反转入口：「不再提醒的本机文件」行（名＋说明＋一个按钮）。按钮只清空忽略
 * 记忆（忽略记忆本来就只影响提醒）；不并入「重置同步状态」——重置仍是最后
 * 兜底，不吸收常规动作。行本身的显示条件由页面声明侧判定（单向且计数 > 0）。
 */
export function applyLocalOnlyIgnoredRow(
  setting: Setting,
  host: SettingsPageRowHost,
): void {
  const { plugin, t } = host;
  setting.controlEl.empty();
  setting
    .setName(t("settings.localOnlyIgnored.name"))
    .setDesc(t("settings.localOnlyIgnored.desc", {
      count: plugin.getIgnoredLocalOnlyCount(),
    }))
    .addButton((button) => {
      button.setButtonText(t("settings.localOnlyIgnored.button")).onClick(() => {
        void (async () => {
          try {
            await plugin.clearLocalOnlyIgnores();
            // 清空后这一行按条件自己退场（说明里的计数也随宿主重画重估）。
            host.refresh();
          } catch (error) {
            // 写入失败时忽略记忆仍在：必须说一声，否则按钮看起来毫无反应。
            plugin.diag?.warn?.("state", "clear local-only ignores failed", {
              error: error instanceof Error
                ? `${error.name}: ${error.message}`
                : String(error),
            });
            new Notice(t("notice.localOnly.clearFailed"));
          }
        })();
      });
    });
}
