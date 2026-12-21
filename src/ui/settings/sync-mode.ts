import { Notice, type Setting } from "obsidian";
import type EasySyncPlugin from "../../main";
import { syncModeGateInputLiteral } from "../../sync/sync-mode-transition";
import type { SyncDirection } from "../../sync/sync-direction";
import type { I18nFn } from "../confirm-modal";
import { SyncModeDisableModal } from "../sync-mode-disable-modal";
import { SyncModeGateModal } from "../sync-mode-gate-modal";

/**
 * 片⑥ 同步模式行（声明式账号组唯一实现）。
 *
 * 只承担模式选择：下拉改变即走门槛/关闭弹框，确认后才经设置事务写入；
 * 取消或忙碌（返回 false）就把下拉拨回当前模式。逐字使用文案稿
 * `settings.syncMode.*`（含每个选项的说明句）。
 */
export function renderSyncModeRow(
  setting: Setting,
  t: I18nFn,
  plugin: EasySyncPlugin,
): void {
  // 2026-11-28 B：路径身份服务（WebDAV）也提供单向同步，但云端删除保留确认行
  // （计划层把「改名＝删除+新建」里的删除挡在确认前）。说明句按云端分档；
  // 「为什么以前只有双向」的长句随支持落地退场。
  const pathIdentity = isPathIdentitySyncActive(plugin);
  // update() re-runs this callback on the same Setting node: reset our own
  // slots first (control slot and the self-drawn desc hint) so controls and
  // hints are not appended a second time.
  setting.controlEl.empty();
  for (const stale of Array.from(
    setting.descEl.querySelectorAll(".easy-sync-sync-mode-hint"),
  )) {
    stale.remove();
  }
  const hintEl = setting.descEl.createDiv({
    cls: "easy-sync-sync-mode-hint",
  });
  const renderHint = (): void => {
    hintEl.setText(
      t(plugin.syncDirection === "one-way"
        ? pathIdentity
          ? "settings.syncMode.hint.onewayConfirmDeletes"
          : "settings.syncMode.hint.oneway"
        : "settings.syncMode.hint.twoway"),
    );
  };
  setting
    .setName(t("settings.syncMode.name"))
    .addDropdown((dropdown) => {
      dropdown.addOption("two-way", t("settings.syncMode.option.twoway"));
      dropdown.addOption("one-way", t("settings.syncMode.option.oneway"));
      dropdown
        .setValue(plugin.syncDirection)
        .onChange(async (value) => {
          const previous = plugin.syncDirection;
          const next: SyncDirection =
            value === "one-way" ? "one-way" : "two-way";
          const applied = await applySyncModeSelection(plugin, t, next);
          // 取消／忙碌／写入失败：下拉拨回当前模式（不静默失败）。
          if (!applied) dropdown.setValue(previous);
          renderHint();
        });
    });
  renderHint();
}

/**
 * 当前云端是否以**路径**作为文件身份（WebDAV V1；S3 的 key 代理身份同理）。
 *
 * 只用于选择单向的说明句与门槛文案（云端删除是否需确认），不再决定选项是否
 * 出现（2026-11-28 B：路径身份同样支持单向）。
 */
function isPathIdentitySyncActive(plugin: EasySyncPlugin): boolean {
  return plugin.cloudSettings?.provider === "webdav"
    && plugin.cloudSettings.webdav !== null;
}

/**
 * 片⑥ 模式选择：先弹对应告知弹框（开启＝手输门槛；关闭＝数量告知），
 * 确认后走 `plugin.updateSyncDirection` 的设置事务。返回 false＝未生效
 * （取消／忙碌／写入失败），调用方把下拉拨回。
 */
async function applySyncModeSelection(
  plugin: EasySyncPlugin,
  t: I18nFn,
  next: SyncDirection,
): Promise<boolean> {
  if (next === plugin.syncDirection) return true;
  const operationEpoch = plugin.captureOperationEpoch();
  if (next === "one-way") {
    const pathIdentity = isPathIdentitySyncActive(plugin);
    const counts = await plugin.getSyncModeGateCounts();
    // 2026-11-28 B：路径身份云端的单向会保留云端删除确认行，既有待确认删除
    // 不再需要在切换前清账，因此不作为门槛阻挡。
    const gateCounts = pathIdentity
      ? { ...counts, blockedDeletes: 0 }
      : counts;
    const confirmed = await new SyncModeGateModal(
      plugin.app,
      t,
      gateCounts,
      syncModeGateInputLiteral(plugin.i18n.language),
      pathIdentity,
    ).awaitDecision();
    if (!confirmed) return false;
  } else {
    const confirmed = await new SyncModeDisableModal(
      plugin.app,
      t,
      plugin.getSyncModeDisableCounts(),
    ).awaitDecision();
    if (!confirmed) return false;
  }
  try {
    return await plugin.updateSyncDirection(next, operationEpoch);
  } catch {
    new Notice(t("notice.settingsSaveFailed"));
    return false;
  }
}

/**
 * 账号昵称只用于展示。纯空白、零宽与「填充字符」（全角空格、U+3164 等常被
 * 用户当成空昵称的写法）在界面上等于空白，会让设置页行尾和账号行说明看起来
 * 像没加载；这类昵称回退到账号名（邮箱/UPN），两者都不可见才用兜底文案
 * （2026-11-19 用户反馈）。
 */
const INVISIBLE_ACCOUNT_NAME_CHARS =
  /[\p{Cc}\p{Cf}\u115F\u1160\u2800\u3164\uFFA0]/gu;

function visibleAccountName(raw: string | undefined): string {
  return (raw ?? "").replace(INVISIBLE_ACCOUNT_NAME_CHARS, "").trim();
}

export function resolveAccountDisplayName(
  displayName: string | undefined,
  accountName: string | undefined,
  fallback: string,
): string {
  return visibleAccountName(displayName)
    || visibleAccountName(accountName)
    || fallback;
}
