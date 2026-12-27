import type { Setting, SettingDefinitionPage } from "obsidian";
import {
  resolveWebDavConnectionStatus,
  type WebDavCloudConnectionV1,
} from "../../../cloud/cloud-settings";
import type EasySyncPlugin from "../../../main";
import {
  handleAuthEntryAction,
  resolveAuthEntryPresentation,
} from "../../auth-entry-flow";
import type { I18nFn } from "../../confirm-modal";
import { applyDestructiveButton } from "../../destructive-button";
import { applyAccountQuotaChip } from "../../settings-page-rows";
import { renderSyncModeRow, resolveAccountDisplayName } from "../sync-mode";

/**
 * 根级「登录」页（2026-11-10 窄列表改版）：账号行与同步模式行原样搬进子页，
 * 根级只留一条入口行；行尾透登录状态（每行最多一个现值）。
 */
export function buildLoginPage(
  t: I18nFn,
  plugin: EasySyncPlugin,
): SettingDefinitionPage {
  const auth = plugin.auth;
  const authEntry = resolveAuthEntryPresentation({
    isInitializing: auth?.isInitializing ?? false,
    isPending: auth?.isPending ?? false,
    isDevicePending: (auth?.deviceAttempt ?? null) !== null,
  });
  // 验证中／初始化中不下发现值：此时既不能写「未登录」，也不该写「已登录」。
  const settling = (auth?.isInitializing ?? false) || (auth?.isPending ?? false);
  const loggedIn = auth?.authState.isLoggedIn === true;
  // 账号展示名：昵称优先，空白／不可见昵称回退账号名（邮箱/UPN），都不可见才「未知」。
  const accountLabel = loggedIn
    ? resolveAccountDisplayName(
      auth.authState.displayName,
      auth.authState.accountName,
      t("general.unknown"),
    )
    : "";
  // WebDAV 入口 2026-11-28 用户拍板迁回登录页（推翻 2026-11-24 的「暂放维护
  // → 实验性」）：两朵云的状态在同一页可见，OneDrive 已登录不再像唯一入口。
  // 登录页同时需要「WebDAV 是否已部署」来判断 OneDrive 登录按钮的主次与
  // 同步模式行是否出现。
  // 部分测试替身只提供被点到的成员：云端字段用可选访问，缺省＝未配置。
  const webdavConnection = plugin.cloudSettings?.webdav ?? null;
  const webdavStatus = resolveWebDavConnectionStatus(
    webdavConnection,
    plugin.hasSavedWebDavPassword === true,
  );
  // 这一行是否「已部署」（＝能用来同步）。判据与状态载体同一口径：连接测试
  // 通过才算就绪；未测试／失败都不算——失败的行点进去是重新登录，不是停用。
  const webdavDeployed = webdavStatus === "connected";
  const webdavActive = (plugin.cloudSettings?.provider ?? "onedrive") === "webdav"
    && webdavConnection !== null;
  // 根级行尾按**活动云端**的就绪事实（2026-11-28 用户拍板）：
  // - WebDAV 活动：已连接只写云名「WebDAV」——手机根级值列宽放不下
  //   「WebDAV 已连接」（2026-11-28 用户复看截断后拍板），连接状态由警示
  //   角标表达；没连接仍写「未登录」。
  // - OneDrive 活动：已登录直接写账号名（2026-11-10 点名，不写「已登录」）；
  //   未登录写「未登录」；验证中／初始化中留空。
  const displayValue = webdavActive
    ? webdavDeployed
      ? t("settings.loginPage.value.webdavConnected")
      : t("settings.loginPage.value.loggedOut")
    : settling
      ? undefined
      : loggedIn
        ? accountLabel
        : t("settings.loginPage.value.loggedOut");
  // 警示角标只跟活动云端是否就绪（2026-11-28；此前只看 OneDrive 会话，
  // WebDAV 已连接仍亮「未登录」）。OneDrive 验证中／初始化中不亮。
  const warning = webdavActive
    ? !webdavDeployed
    : !settling && !loggedIn;
  // 同步模式行：OneDrive 走现役判据；WebDAV 已连接时才出现（未连接没有可
  // 同步的对象）。两条件取或，OneDrive 行为不变。
  const syncModeVisible = (): boolean =>
    plugin.auth?.authState.isLoggedIn === true || webdavDeployed;
  return {
    type: "page",
    name: t("settings.loginPage.name"),
    ...(displayValue ? { displayValue } : {}),
    ...(warning ? { status: "warning" as const } : {}),
    items: [
      {
        name: t("settings.account.name"),
        desc: auth?.isSessionPending
          ? t("settings.account.desc.connecting")
          : loggedIn
            ? webdavActive
              // 2026-11-28.04：WebDAV 正在使用时，OneDrive 会话保留但退为次要
              // （点「切换」即可切回，不用重新登录）。不再第二行「已登录」＋
              // 红按钮并列，读起来像双登录。
              ? t("settings.account.desc.loggedInInactive", {
                name: accountLabel,
              })
              : t("settings.account.desc.loggedIn", {
                name: accountLabel,
              })
            : t(authEntry.descriptionKey),
        render: (setting) => {
          // The host's update() re-runs render on the same Setting without
          // rebuilding the row: reset our control slot before appending so the
          // button is not stacked a second time.
          setting.controlEl.empty();
          setting.addButton((btn) => {
            if (auth?.authState.isLoggedIn) {
              if (webdavActive) {
                // 非活动云端：只挂「切换」（普通按钮）——等价于停用 WebDAV，
                // 不删 OneDrive 令牌；退出登录要先切回来再做。
                btn.setButtonText(t("settings.account.switchTo"))
                  .onClick(() => {
                    void (async () => {
                      await plugin.deactivateCloudAndRestoreOneDrive();
                    })();
                  });
                return;
              }
              // 已登录＝已部署：这里挂的是「退出登录」，与「停用」同档的破坏性
              // 动作（用户 2026-11-23：停用／退出登录都挂宿主特殊按钮样式）。
              applyDestructiveButton(btn)
                .setButtonText(t("settings.account.logout"))
                .onClick(() => {
                  void (async () => {
                    await plugin.logoutUser();
                  })();
                });
            } else {
              btn.setButtonText(t(authEntry.labelKey));
              // 另一个云端已在用时，这行的「登录」降为普通按钮：屏幕上只该有
              // 一个主操作，否则用户不知道哪个才是「现在要点的」。
              if (authEntry.cta && !webdavDeployed) btn.setCta();
              if (authEntry.disabled) {
                btn.setDisabled(true);
              } else {
                btn.onClick(() => {
                  void handleAuthEntryAction(plugin);
                });
              }
            }
          });
          // 详情句尾的只读容量 chip（2026-12-01）：只在登录页真正渲染时读取；
          // 缓存、TTL 与账号键在 plugin.refreshDriveQuota()。
          applyAccountQuotaChip(setting, t, plugin);
        },
      },
      {
        // WebDAV 行紧跟账号行：两朵云平级展示（2026-11-28 迁回，见
        // DECISIONS 2026-11-28）。行实现与维护页时期逐字相同。
        name: t("settings.webdav.connection.name"),
        desc: describeWebDavConnection(t, webdavStatus, webdavConnection, webdavActive),
        render: (setting) => renderWebDavConnectionRow(setting, t, plugin),
      },
      {
        name: t("settings.syncMode.name"),
        // 片⑥ 模式行：账号行之下，同一份行实现；WebDAV 已连接时同样可见。
        visible: syncModeVisible,
        render: (setting) => {
          renderSyncModeRow(setting, t, plugin);
        },
      },
    ],
  };
}

/** WebDAV 连接行说明：只写连接状态，不带上次测试时间
 *  （用户 2026-11-20 批注：不写上次测试时间）。
 *
 *  「试验性」标注在行名上（2026-11-22 用户拍板，取代 2026-11-21 挂说明句的
 *  落点）：说明句只回答「现在连上没有」，标注说的是这项能力本身，与当前
 *  连接状态无关。非活动云端在已连接时补「（当前未使用）」，与 OneDrive
 *  退场态的说明句对称（2026-11-28.07）。 */
function describeWebDavConnection(
  t: I18nFn,
  status: ReturnType<typeof resolveWebDavConnectionStatus> | null,
  connection: WebDavCloudConnectionV1 | null,
  active: boolean,
): string {
  if (status === "connected") {
    return t(
      active
        ? "settings.webdav.connection.desc.connected"
        : "settings.webdav.connection.desc.connectedInactive",
      { host: webdavHostLabel(connection) },
    );
  }
  if (status === "failed") {
    return t("settings.webdav.connection.desc.failed", {
      reason: webDavFailureReasonText(t, connection),
    });
  }
  return t("settings.webdav.connection.desc.unconfigured");
}

interface WebDavConnectionFacts {
  readonly connection: WebDavCloudConnectionV1 | null;
  readonly status: ReturnType<typeof resolveWebDavConnectionStatus>;
  readonly deployed: boolean;
  readonly active: boolean;
  readonly anyCloudDeployed: boolean;
}

/** 维护页 WebDAV 行与登录页账号行共用的状态事实；只在渲染时读，不写状态。 */
function webDavConnectionFacts(plugin: EasySyncPlugin): WebDavConnectionFacts {
  const connection = plugin.cloudSettings?.webdav ?? null;
  const status = resolveWebDavConnectionStatus(
    connection,
    plugin.hasSavedWebDavPassword === true,
  );
  const deployed = status === "connected";
  const loggedIn = plugin.auth?.authState.isLoggedIn === true;
  return {
    connection,
    status,
    deployed,
    active: plugin.cloudSettings?.provider === "webdav",
    anyCloudDeployed: loggedIn || deployed,
  };
}

/**
 * 登录页的 WebDAV 入口行（2026-11-28 从「维护 → 实验性」迁回）。
 *
 * 按钮语义：使用中挂「停用」；已连接但未使用挂「切换」（与 OneDrive 行的
 * 退场态同一个词，2026-11-28.07；切换是意图提示，点击仍打开配置弹窗并保持
 * 「保存即测试」，不在此处做一键直切）；未连接挂「登录」。两个云端都没部署
 * 时「登录」是主按钮。配置弹窗负责保存与连接测试（见 `openWebDavConfig`）。
 */
function renderWebDavConnectionRow(
  setting: Setting,
  t: I18nFn,
  plugin: EasySyncPlugin,
): void {
  const facts = webDavConnectionFacts(plugin);
  // Same idempotency contract as the other rows: update() re-runs this on the
  // existing node, so the control slot must be reset before `addButton`.
  setting.controlEl.empty();
  setting.addButton((btn) => {
    if (facts.active) {
      // 正在使用：唯一的动作是停用——保留配置与账本，只把活动云端交还
      // OneDrive。改地址＝先停用再登录（用户 2026-11-23 拍板 A）。
      applyDestructiveButton(btn)
        .setButtonText(t("settings.webdav.connection.button.disable"))
        .onClick(() => {
          void (async () => {
            await plugin.deactivateCloudAndRestoreOneDrive();
          })();
        });
      return;
    }
    if (facts.deployed) {
      // 已连接但未使用：与 OneDrive 行退场态同一个词「切换」——它表达的是
      // 「你现在在用另一朵云」，不是一键直切；点击仍进配置弹窗（保存即测试）。
      btn.setButtonText(t("settings.webdav.connection.button.switch"))
        .onClick(() => {
          void plugin.openWebDavConfig();
        });
      return;
    }
    // 未连接／连接失败：与账号行同一个词「登录」。
    btn.setButtonText(t("settings.webdav.connection.button.login"))
      .onClick(() => {
        void plugin.openWebDavConfig();
      });
    if (!facts.anyCloudDeployed) btn.setCta();
  });
}

/** 失败类别 → 一句中性原因；类别来自持久化的 `lastTest.failureKind`。 */
function webDavFailureReasonText(
  t: I18nFn,
  connection: WebDavCloudConnectionV1 | null,
): string {
  const kind = connection?.lastTest?.failureKind ?? "unknown";
  return t(`settings.cloudTest.failed.${kind}`);
}

/** 只显示 host:port，不显示路径与查询串。 */
function webdavHostLabel(connection: WebDavCloudConnectionV1 | null): string {
  const url = connection?.coordinates.url ?? "";
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
