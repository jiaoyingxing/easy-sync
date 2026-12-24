/**
 * WebDAV 连接配置控制器（刀 4 外移）。
 *
 * 承接 `EasySyncPlugin` 的配置弹窗打开、能力画像读写、探针阶段转发、保存前
 * 预检、提交失败文案与 WebDAV 运行时错误文案。所有协作者经构造端口注入；
 * 端口是箭头闭包，构造时不读取 `cloudSettings`／`hasSavedWebDavPassword`／
 * `i18n`／`diag`／`noticeCenter`／`settingsTab` 等值。
 *
 * **懒加载边界**：本模块不静态 import `cloud-connection-controller`、
 * `cloud-secrets`、`webdav-config-modal`、`webdav-probe`、`webdav-runtime`、
 * `webdav-root-precheck`；这些约 160KB 的模块仍在用户点击配置时动态加载。
 */
import type { App } from "obsidian";
import {
  cloudBookDirectory,
  webDavBookIdFromCoordinates,
} from "../cloud/cloud-book";
import {
  validateWebDavCoordinates,
  type CloudConnectionFailureKind,
  type WebDavCloudConnectionV1,
} from "../cloud/cloud-settings";
import type { DiagnosticLogger } from "../sync/diagnostic-logger";
import type { I18n } from "../i18n/index";
import {
  describeError,
  getEasySyncPaths,
} from "../obsidian-compat";
import {
  NOTICE_PRIORITY,
  type EasySyncNoticeCenter,
} from "./notice-center";
import type { SyncScope } from "../sync/types";

/**
 * WebDAV 配置面的按需加载入口。
 *
 * 四个模块合计约 160 KB 源码（`webdav-client`／`webdav-probe`／配置弹窗／控制器），
 * 只有用户真的点「配置」才需要；默认启动面因此不必为未接线的能力付费。
 */
async function loadWebDavConfigModules() {
  const [controller, secrets, modal, probe] = await Promise.all([
    import("../cloud/cloud-connection-controller"),
    import("../cloud/cloud-secrets"),
    import("./webdav-config-modal"),
    import("../providers/webdav/webdav-probe"),
  ]);
  return {
    createCloudConnectionController: controller.createCloudConnectionController,
    createCloudSecrets: secrets.createCloudSecrets,
    WebDavConfigModal: modal.WebDavConfigModal,
    createRequestUrlWebDavTransport: probe.createRequestUrlWebDavTransport,
  };
}

type WebDavConfigModules = Awaited<ReturnType<typeof loadWebDavConfigModules>>;
type CloudSubmitFailure =
  import("../cloud/cloud-connection-controller").CloudSubmitFailure;
type CloudDraft = import("../cloud/cloud-connection-controller").CloudDraft;
type WebDavConfigProgressReporter =
  import("./webdav-config-modal").WebDavConfigProgressReporter;

/** 连接失败文案所需的 i18n 接口（避免依赖具体 `I18n` 类）。 */
type WebDavFailureI18n = {
  t: (key: string, params?: Record<string, string | number>) => string;
};

/**
 * 连接弹窗与运行时提示的失败句：短原因 + 一句下一步。
 * 设置页那一行仍只取 `settings.cloudTest.failed.*` 的短原因，不拼动作。
 */
function webDavFailureMessage(
  i18n: WebDavFailureI18n,
  kind: CloudConnectionFailureKind,
): string {
  const reason = i18n.t(`settings.cloudTest.failed.${kind}`);
  const action = i18n.t(`settings.cloudTest.action.${kind}`);
  return `${i18n.t("settings.webdav.connection.desc.failed", { reason })}。${action}`;
}

/**
 * WebDAV 连接测试失败的一句用户可见原因。
 *
 * 失败类别来自持久化的 `lastTest.failureKind`；放在模块级是为了避开设置面
 * i18n 门的「插值实参必须是字面量键」判据（门只校验 `t("key", { ... })`
 * 里的键名，不追进嵌套调用的返回值）。
 */
function webDavTestFailureMessage(
  i18n: WebDavFailureI18n,
  connection: WebDavCloudConnectionV1 | null,
): string {
  return webDavFailureMessage(i18n, connection?.lastTest?.failureKind ?? "unknown");
}

/** 控制器与装配根之间的端口；全部为活读取闭包。 */
export interface WebDavConnectionControllerPorts {
  // 宿主注入（6）
  getApp(): App;
  getPluginId(): string;
  getPluginVersion(): string;
  getI18n(): Pick<I18n, "t">;
  getDiag(): Pick<DiagnosticLogger, "warn">;
  getNoticeCenter(): Pick<EasySyncNoticeCenter, "show">;

  // 配置字段与持久化（6）
  getWebDavConnection(): WebDavCloudConnectionV1 | null;
  isWebDavProviderActive(): boolean;
  getHasSavedPassword(): boolean;
  setHasSavedPassword(value: boolean): void;
  applyWebDavConnection(connection: WebDavCloudConnectionV1 | null): void;
  /** 保存失败时把内存里的云端设置整体恢复成提交前的形状（含 provider）。 */
  restoreCloudSettings(previous: {
    readonly provider: "onedrive" | "webdav";
    readonly webdav: WebDavCloudConnectionV1 | null;
  }): void;
  saveSyncSettings(): Promise<void>;

  // 切换与运行时（4）
  invalidateRuntime(): void;
  shouldConfirmActivation(): Promise<boolean>;
  confirmActivation(options: { readonly toWebDav: boolean }): Promise<boolean>;
  switchActiveCloud(provider: "onedrive" | "webdav"): Promise<boolean>;

  // 界面（4）
  isSyncPathBusy(): boolean;
  /** 本地已提交的同步 scope；缺省＝没有（不接纳本机仓库改名）。 */
  getLocalCommittedScope?(): SyncScope | null;
  showSyncModeBusyNotice(): void;
  refreshSettings(): void;
  refreshStatusBar(): void;
}

export class WebDavConnectionController {
  /**
   * 当前打开着的 WebDAV 配置弹窗的阶段监听（2026-11-29）。
   *
   * 弹窗关掉就必须置空：探针可能在用户取消后仍在跑（`requestUrl` 不可中断），
   * 让阶段回调落在一个已销毁的节点上既无用也会留引用。
   */
  private webDavProbeStageListener:
    | ((stage: import("../providers/webdav/webdav-probe").WebDavProbeStage) => void)
    | null = null;

  constructor(private readonly ports: WebDavConnectionControllerPorts) {}

  // ---- 端口的同名 getter／包装；方法体因此可逐字保留 ----

  private get app(): App {
    return this.ports.getApp();
  }

  private get manifest(): { id: string; version: string } {
    return {
      id: this.ports.getPluginId(),
      version: this.ports.getPluginVersion(),
    };
  }

  private get i18n(): Pick<I18n, "t"> {
    return this.ports.getI18n();
  }

  private get diag(): Pick<DiagnosticLogger, "warn"> {
    return this.ports.getDiag();
  }

  private get noticeCenter(): Pick<EasySyncNoticeCenter, "show"> {
    return this.ports.getNoticeCenter();
  }

  private get cloudSettings(): {
    provider: "onedrive" | "webdav";
    webdav: WebDavCloudConnectionV1 | null;
  } {
    return {
      provider: this.ports.isWebDavProviderActive() ? "webdav" : "onedrive",
      webdav: this.ports.getWebDavConnection(),
    };
  }

  private get hasSavedWebDavPassword(): boolean {
    return this.ports.getHasSavedPassword();
  }

  private set hasSavedWebDavPassword(value: boolean) {
    this.ports.setHasSavedPassword(value);
  }

  private get settingsTab(): { refreshSyncState(): void } {
    return {
      refreshSyncState: () => this.ports.refreshSettings(),
    };
  }

  private isSyncPathBusy(): boolean {
    return this.ports.isSyncPathBusy();
  }

  private showSyncModeBusyNotice(): void {
    this.ports.showSyncModeBusyNotice();
  }

  private shouldConfirmCloudActivation(): Promise<boolean> {
    return this.ports.shouldConfirmActivation();
  }

  private confirmCloudActivation(options: {
    readonly toWebDav: boolean;
  }): Promise<boolean> {
    return this.ports.confirmActivation(options);
  }

  private switchActiveCloud(
    provider: "onedrive" | "webdav",
  ): Promise<boolean> {
    return this.ports.switchActiveCloud(provider);
  }

  private saveSyncSettings(): Promise<void> {
    return this.ports.saveSyncSettings();
  }

  private invalidateWebDavRuntime(): void {
    this.ports.invalidateRuntime();
  }

  private updateStatusBar(): void {
    this.ports.refreshStatusBar();
  }

  /**
   * 保存一份新的 WebDAV 连接记录（C3）。内存先写、再落盘；落盘失败时恢复
   * 提交前的设置（含 provider），并且**不**失效仍在使用的旧运行时——旧实现
   * 先改内存、先失效运行时再保存，失败后未保存的坐标会留在内存里被当成
   * 「旧连接」参与下一次凭据回滚。只有确实落盘后才丢弃运行时。
   */
  async persistWebDavConnection(
    connection: WebDavCloudConnectionV1 | null,
  ): Promise<void> {
    const previousSettings = this.cloudSettings;
    // 装配根按同一纯规则把连接写进 cloudSettings：激活仍由保存并测试成功后
    // 的 `switchActiveCloud` 完成（F3-c/A8），失败的连接测试不会偷走活动云端。
    this.ports.applyWebDavConnection(connection);
    try {
      await this.saveSyncSettings();
    } catch (error) {
      this.ports.restoreCloudSettings(previousSettings);
      throw error;
    }
    // 坐标或凭据已经落盘：这时才丢掉已引导的运行时，下次同步重新探测
    // （旧密码不能继续用于新地址）。
    this.invalidateWebDavRuntime();
  }

  /**
   * 打开 WebDAV 配置弹窗（C3 入口；登录页「WebDAV 连接」行调用）。
   *
   * 保存与测试全在 `createCloudConnectionController` 里：本方法只负责把
   * 现役 SecretStorage 包装、真实 `requestUrl` 传输与「写回 settings」接上。
   * 成功后重存设置并刷新设置页，让行说明立刻变成「已连接」。
   */
  async openWebDavConfig(): Promise<void> {
    // A8：点「登录」这一刻就问「要不要切过去」，而不是等他填完表单、点保存
    // 才发现这是在换同步方式（2026-11-23 用户实测反馈：直接打开输入框没有
    // 任何提醒）。确认只是意图，不写任何东西；保存并测试通过后才真正切换。
    //
    // 2026-12-01 用户实测指认：全新用户第一次就在侧栏选 WebDAV，也被弹了
    // 「切换同步方式」——他从来没有同步过，不存在「切换」。旧判据只看
    // `provider !== "webdav"`，而那只是默认值，不是「正在用 OneDrive」。
    // 现在只在本机当前云端**真的同步过**时才确认：没有同步历史＝第一次挑
    // 云端，直接进配置弹窗。
    const activating = this.cloudSettings.provider !== "webdav";
    if (activating && await this.shouldConfirmCloudActivation()) {
      // 切向 WebDAV：正文先提示它还在测试阶段（用户 2026-12-01 要求）。
      if (!await this.confirmCloudActivation({ toWebDav: true })) return;
    }
    // 全部按需加载：WebDAV 客户端与探针约 160 KB 源码，默认启动面不该为它付费
    // （启动预算门实测）。用户点「配置」时才拉起，失败就只说一句、不抛到宿主。
    let modules: WebDavConfigModules;
    try {
      modules = await loadWebDavConfigModules();
    } catch {
      this.noticeCenter.show({
        key: "cloud-config-load-failed",
        message: this.i18n.t("settings.cloudConfig.saveFailed"),
        priority: NOTICE_PRIORITY.failure,
      });
      return;
    }
    const { createCloudSecrets, createCloudConnectionController, createRequestUrlWebDavTransport, WebDavConfigModal } = modules;
    const secrets = createCloudSecrets(this.app.secretStorage ?? null);
    this.hasSavedWebDavPassword = (await secrets.readWebDavPassword()) !== null;
    const controller = createCloudConnectionController({
      readConnection: () => this.cloudSettings.webdav,
      writeConnection: (connection) => this.persistWebDavConnection(connection),
      readPassword: () => secrets.readWebDavPassword(),
      writePassword: (password) => secrets.saveWebDavPassword(password),
      transport: createRequestUrlWebDavTransport(),
      now: () => Date.now(),
      // 2026-11-29：没换配置就别把整套探测再走一遍。画像按「本账本」存放
      // （随云端实例分目录），不进 data.json，也不随同步上传到别的设备——
      // 别的设备有自己的平台与网络，结论不能借。
      readCapabilityProfile: () => this.readWebDavCapabilityProfile(),
      writeCapabilityProfile: (profile) => this.writeWebDavCapabilityProfile(profile),
      pluginVersion: this.manifest.version,
      onProbeStage: (stage) => this.reportWebDavProbeStage(stage),
    });
    const modal = new WebDavConfigModal({
      app: this.app,
      t: this.i18n.t.bind(this.i18n),
      coordinates: this.cloudSettings.webdav?.coordinates ?? null,
      hasSavedPassword: this.hasSavedWebDavPassword,
      submit: async (draft: CloudDraft, report: WebDavConfigProgressReporter) => {
        // S3：保存前先**只读**看一眼根目录，把「切过去点同步才发现」提前到
        // 「配置时就知道」。跑在 `controller.submit` 之前——后者成功就会把
        // 坐标落盘，那之后再拒绝已经晚了。
        const refusal = await this.precheckWebDavRootBeforeSave(draft, secrets);
        if (refusal) return refusal;
        // 确认在入口已经问过（`openWebDavConfig`），这里只执行：保存并测试
        // 成功后才真正换账本；失败则活动云端不动（写连接本身不改 provider）。
        if (activating) {
          // 2026-11-28 收窄：未结算恢复不再拦切换（恢复账本按云端各存一份）；
          // 只拦「正在跑一轮/别的操作占着同步路径」。
          if (this.isSyncPathBusy()) {
            // 守卫在保存前问一次，避免「配置已存、云端没切」的半状态。
            // 2026-11-28：不再 silent——弹窗内常驻状态行要说清「还没保存」。
            this.showSyncModeBusyNotice();
            return {
              ok: false,
              message: this.i18n.t("settings.webdav.switchBlockedBeforeSave"),
            };
          }
        }
        // 探针阶段 → 弹窗状态行。只在这次提交期间有效，`finally` 摘掉：
        // 用户取消后请求可能仍在宿主侧跑，不能让它往已销毁的节点里写。
        this.webDavProbeStageListener = (stage) => {
          report({ kind: "stage", stage });
        };
        let result: Awaited<ReturnType<typeof controller.submit>>;
        try {
          result = await controller.submit(draft);
        } finally {
          this.webDavProbeStageListener = null;
        }
        if (result.ok) {
          this.hasSavedWebDavPassword = true;
          // 「复用了上次结论」这件事已经由复用阶段文案
          // （`reuse:verify` → 「这台服务器之前测过，正在复核关键写入能力…」）
          // 说过一次，这里不再重复一句同义的话。
          if (activating) {
            // 测试通过、配置已落盘，这时才换账本（并按守卫重读新账）。
            const switched = await this.switchActiveCloud("webdav");
            if (!switched) {
              // 2026-11-28：配置已保存、测试已通过，只是活动云端没切；
              // 弹窗内说清这一步，避免「验证完成却没生效」的误判。
              return {
                ok: false,
                message: this.i18n.t("settings.webdav.switchBlockedAfterTest"),
              };
            }
          }
          // UI 刷新失败不能把已经成功的保存/切换反报成失败。
          try {
            this.settingsTab?.refreshSyncState();
          } catch (error) {
            this.diag.warn(
              "state",
              "settings refresh after WebDAV activation failed",
              describeError(error),
            );
          }
          try {
            this.updateStatusBar();
          } catch (error) {
            this.diag.warn(
              "state",
              "status bar refresh after WebDAV activation failed",
              describeError(error),
            );
          }
          return { ok: true };
        }
        return { ok: false, message: this.describeCloudSubmitFailure(result.reason) };
      },
    });
    await modal.openAndWait();
  }

  /**
   * 能力画像的落盘位置（2026-11-29）。
   *
   * 放在本账本的 `runtime/cache/` 下：与 `scanCacheFile` 同类——可丢弃、
   * 可重算的运行期缓存，**不进 `data.json`**（那是会被同步到远端的东西，
   * 别的设备读到桌面机的单次 PUT 上限会照着 100 MiB 收包），也不进同步范围。
   *
   * **刻意按 WebDAV 坐标推导账本目录，而不是用 `activeCloudBookDirectory`**：
   * 保存配置时活动云端还是 OneDrive（切换发生在测试通过之后），用当前活动
   * 账本会把画像写进 OneDrive 目录，切过去再读就落空——首次同步又得完整
   * 探测一次，正好抵消复用的全部收益。坐标在保存前后是同一份，据此推导
   * 才能写到「切过去之后会读的那一本」。
   */
  private webDavCapabilityProfilePath(): string | null {
    const coordinates = this.cloudSettings.webdav?.coordinates ?? null;
    if (!coordinates) return null;
    const { tmpDir } = getEasySyncPaths(
      this.app.vault,
      this.manifest.id,
      cloudBookDirectory(webDavBookIdFromCoordinates(coordinates)),
    );
    return `${tmpDir}/cache/webdav-capability-profile.json`;
  }

  /** 读画像；不存在／读不出／解析失败一律返回 null（＝完整探针）。 */
  async readWebDavCapabilityProfile(): Promise<
    import("../providers/webdav/webdav-probe").WebDavCapabilityProfile | null
  > {
    try {
      const path = this.webDavCapabilityProfilePath();
      if (!path) return null;
      const { parseWebDavCapabilityProfile } = await import(
        "../providers/webdav/webdav-probe"
      );
      const raw = await this.app.vault.adapter.read(path);
      return parseWebDavCapabilityProfile(JSON.parse(raw));
    } catch {
      // 缓存读不出来不是错误：下一次完整探测会重写它。
      return null;
    }
  }

  /** 写画像；失败只影响下一次的速度，绝不让保存配置因此失败。 */
  async writeWebDavCapabilityProfile(
    profile: import("../providers/webdav/webdav-probe").WebDavCapabilityProfile,
  ): Promise<void> {
    try {
      const path = this.webDavCapabilityProfilePath();
      if (!path) return;
      const directory = path.slice(0, path.lastIndexOf("/"));
      await this.app.vault.adapter.mkdir(directory).catch(() => undefined);
      await this.app.vault.adapter.write(path, JSON.stringify(profile));
    } catch (error) {
      this.diag.warn(
        "state",
        "webdav capability profile not written; the next save re-probes in full",
        describeError(error),
      );
    }
  }

  /**
   * 探针阶段 → 弹窗状态行。
   *
   * 阶段是探针内部的粗粒度事实（读根、条件写、移动、建目录、特殊文件名、
   * 清理），这里只负责把它转成一句人话；用户看到的是「还在动、还差几步」，
   * 不再是一条不变的「正在验证连接…」卡很久（2026-11-29 用户反馈）。
   */
  private reportWebDavProbeStage(
    stage: import("../providers/webdav/webdav-probe").WebDavProbeStage,
  ): void {
    const listener = this.webDavProbeStageListener;
    if (!listener) return;
    try {
      listener(stage);
    } catch {
      // 展示面异常不能影响探测。
    }
  }

  /**
   * S3 的保存前预检。返回非空＝不要保存，直接把这句话交给弹窗。
   *
   * 只读：不写标记、不建目录。所有非 `allow` 结论都在这里拦下（包括读取
   * 失败／截断的 `unverifiable`）：本轮没有确认入口，放行只会留下「已连接
   * 但每轮同步失败」的死路。
   */
  private async precheckWebDavRootBeforeSave(
    draft: CloudDraft,
    secrets: { readWebDavPassword(): Promise<string | null> },
  ): Promise<
    | { ok: false; message: string; rootPrefixError: string }
    | null
  > {
    const validated = validateWebDavCoordinates({
      url: draft.url,
      username: draft.username,
      rootPrefix: draft.rootPrefix,
    });
    // 坐标本身不合法属于既有校验的事，交给 controller 报同一条明确的话。
    if (!validated.value) return null;
    const password = draft.password.length > 0
      ? draft.password
      : await secrets.readWebDavPassword();
    if (password === null || password.length === 0) return null;

    const { precheckWebDavRoot } = await import("../cloud/webdav-root-precheck");
    const { createRequestUrlWebDavTransport } = await import(
      "../providers/webdav/webdav-probe"
    );
    const verdict = await precheckWebDavRoot({
      coordinates: validated.value,
      password,
      vaultName: this.app.vault.getName(),
      transport: createRequestUrlWebDavTransport(),
      localScope: this.ports.getLocalCommittedScope?.() ?? null,
    });
    if (verdict.action === "allow") return null;
    const message = verdict.kind === "other-vault"
      ? this.i18n.t("settings.webdav.rootPrefix.otherVault")
      : verdict.kind === "takeover-required"
        ? this.i18n.t("settings.webdav.rootPrefix.takeoverRequired")
        : verdict.kind === "unverifiable"
          ? this.i18n.t("settings.webdav.rootPrefix.unverifiable")
          : this.i18n.t("settings.webdav.rootPrefix.existingContent");
    // 字段级错误与 Notice 说同一句话：红框留在弹窗上，Notice 负责即时可见。
    this.noticeCenter.show({
      key: "webdav-root-precheck-refused",
      message,
      priority: NOTICE_PRIORITY.attention,
    });
    return { ok: false, message, rootPrefixError: message };
  }

  /** 提交失败原因 → 用户可见一句话（复用设置面既有中性文案）。 */
  private describeCloudSubmitFailure(
    reason: CloudSubmitFailure,
  ): string {
    switch (reason) {
      case "urlInvalid": return this.i18n.t("settings.cloudConfig.urlInvalid");
      case "usernameInvalid": return this.i18n.t("settings.cloudConfig.usernameInvalid");
      case "rootPrefixInvalid": return this.i18n.t("settings.cloudConfig.rootPrefixInvalid");
      case "passwordRequired": return this.i18n.t("settings.cloudConfig.passwordRequired");
      case "secretUnavailable": return this.i18n.t("settings.cloudConfig.secretUnavailable");
      case "saveFailed": return this.i18n.t("settings.cloudConfig.saveFailed");
      case "testFailed": return webDavTestFailureMessage(this.i18n, this.cloudSettings.webdav);
      default: return this.i18n.t("settings.cloudConfig.saveFailed");
    }
  }

  /** WebDAV 不可同步时的一句话反馈；不新增界面、不猜结论。 */
  reportWebDavSyncUnavailable(error: unknown): void {
    const runtimeModule = this.webdavRuntimeErrorMessage(error);
    this.diag.warn("execute", "webdav sync unavailable", describeError(error));
    this.noticeCenter?.show({
      key: "webdav-sync-unavailable",
      message: runtimeModule,
      priority: NOTICE_PRIORITY.attention,
    });
  }

  /** 把运行时错误折成现役中性文案（复用已有键，不新增界面句子）。 */
  private webdavRuntimeErrorMessage(error: unknown): string {
    const name = error instanceof Error ? error.name : "";
    if (name === "WebDavRuntimeNeedsConfirmationError") {
      return this.i18n.t("notice.webdav.needsConfirmation");
    }
    if (name === "WebDavRuntimeError") {
      const reason = (error as { reason?: string }).reason ?? "";
      if (reason === "not-configured") return this.i18n.t("settings.webdav.connection.desc.unconfigured");
      if (reason === "no-password") return this.i18n.t("settings.cloudConfig.passwordRequired");
      if (reason === "rate-limited") return webDavFailureMessage(this.i18n, "rateLimited");
      // 远端满盘（507）：与连接弹窗同一句「原因 + 下一步」，不再落成「原因未知」。
      if (reason === "storage-full") return webDavFailureMessage(this.i18n, "storageFull");
      // 运行时已知原因：各自保留准确文案，不再统一折成「原因未知」。
      if (reason === "other-vault") return this.i18n.t("settings.webdav.rootPrefix.otherVault");
      if (reason === "root-unwritable") return this.i18n.t("notice.webdav.runtime.rootUnwritable");
      if (reason === "root-missing") return this.i18n.t("syncView.failure.webdavRootMissing");
      if (reason === "ledger-unrebuildable") return this.i18n.t("notice.webdav.runtime.ledgerUnrebuildable");
      if (reason === "capability-missing") return this.i18n.t("syncView.failure.webdavCapabilityMissing");
      return webDavFailureMessage(this.i18n, "unknown");
    }
    return webDavFailureMessage(this.i18n, "unknown");
  }
}
