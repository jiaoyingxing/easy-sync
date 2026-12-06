/**
 * 云端激活与切换控制器（刀 4 最后一簇）。
 *
 * 承接 WebDAV 运行时引导、provider 整实例替换、云端切换、切换确认与
 * “登录 OneDrive 后切回”的登录意图。共享事实 `isWebDavSyncActive`、状态重读
 * `reloadStateForActiveBook` 与 `webdavRuntime` 句柄仍留装配根；本模块只经
 * 构造端口读写，不接收插件实例、不从 `../main` 取运行时值。
 *
 * 顺序硬约束：切换时先写内存设置与首轮手动标记 → 保存 → 失败回滚 →
 * 丢弃 WebDAV runtime → 重读账本 → 刷新设置页；provider 替换只有在
 * `executor.setProvider()` 成功后才写 `activeSyncProviderKind`。
 */
import type { App } from "obsidian";
import type { AuthModule } from "../auth/auth-module";
import type { CloudSettingsV1 } from "../cloud/cloud-settings";
import type { DiagnosticLogger } from "../sync/diagnostic-logger";
import type { OneDriveClient } from "../onedrive/client";
import type { StateManager } from "../sync/state-manager";
import type { SyncExecutor } from "../sync/sync-executor";
import type { I18n } from "../i18n/index";
import { describeError } from "../obsidian-compat";
import type { WebDavCapabilityProfile } from "../providers/webdav/webdav-probe";

type WebDavRuntime = ReturnType<
  typeof import("../cloud/webdav-runtime").createWebDavRuntime
>;

/** 控制器与装配根之间的 28 个活读取闭包。 */
export interface CloudActivationControllerPorts {
  // 共享设置（4）
  getCloudSettings(): CloudSettingsV1;
  setCloudSettings(next: CloudSettingsV1): void;
  getActivationFirstManualPending(): boolean;
  setActivationFirstManualPending(value: boolean): void;

  // 运行时句柄（2）
  getWebDavRuntime(): WebDavRuntime | null;
  setWebDavRuntime(next: WebDavRuntime | null): void;

  // 共享事实与引擎（8）
  isWebDavActive(): boolean;
  getAuth(): AuthModule | null;
  getSyncExecutor(): SyncExecutor | null;
  getOneDrive(): OneDriveClient | null;
  getState(): StateManager | null;
  ensureStateLoaded(): Promise<void>;
  hasCompletedSyncState(): boolean;

  // 持久化与守卫（4）
  saveSyncSettings(): Promise<void>;
  isSyncPathBusy(): boolean;
  reloadStateForActiveBook(): Promise<void>;
  refreshSettings(): void;

  // 界面出口（5）
  showSyncBusyHint(): void;
  showSyncModeBusyNotice(): void;
  getApp(): App;
  getI18n(): Pick<I18n, "t">;
  getDiag(): Pick<DiagnosticLogger, "warn" | "log">;

  // 运行时协作者（5）
  readCapabilityProfile(): Promise<WebDavCapabilityProfile | null>;
  writeCapabilityProfile(profile: WebDavCapabilityProfile): Promise<void>;
  reportSyncUnavailable(error: unknown): void;
  getPluginVersion(): string;
  applyLanAccelerationRuntime(): void;
  applyLanSourceOwnership(): void;
}

export class CloudActivationController {
  /** 执行器当前挂的 provider 窄标记；只有 setProvider 成功后才写。 */
  private activeSyncProviderKind: "onedrive" | "webdav" | null = null;
  /** 已确认“登录 OneDrive 后切回”，等登录成功兑换。 */
  private pendingOneDriveActivation = false;

  constructor(private readonly ports: CloudActivationControllerPorts) {}

  // ---- 端口的同名 getter／包装；方法体因此可逐字保留 ----

  private get cloudSettings(): CloudSettingsV1 {
    return this.ports.getCloudSettings();
  }

  private set cloudSettings(next: CloudSettingsV1) {
    this.ports.setCloudSettings(next);
  }

  private get activationFirstManualPending(): boolean {
    return this.ports.getActivationFirstManualPending();
  }

  private set activationFirstManualPending(value: boolean) {
    this.ports.setActivationFirstManualPending(value);
  }

  private get webdavRuntime(): WebDavRuntime | null {
    return this.ports.getWebDavRuntime();
  }

  private set webdavRuntime(next: WebDavRuntime | null) {
    this.ports.setWebDavRuntime(next);
  }

  private get syncExecutor(): SyncExecutor | null {
    return this.ports.getSyncExecutor();
  }

  private get auth(): AuthModule | null {
    return this.ports.getAuth();
  }

  private get onedrive(): OneDriveClient | null {
    return this.ports.getOneDrive();
  }

  private get state(): StateManager | null {
    return this.ports.getState();
  }

  private get app(): App {
    return this.ports.getApp();
  }

  private get i18n(): Pick<I18n, "t"> {
    return this.ports.getI18n();
  }

  private get diag(): Pick<DiagnosticLogger, "warn" | "log"> {
    return this.ports.getDiag();
  }

  private get manifest(): { version: string } {
    return { version: this.ports.getPluginVersion() };
  }

  private get settingsTab(): { refreshSyncState(): void } {
    return { refreshSyncState: () => this.ports.refreshSettings() };
  }

  private get webDavConnectionController(): {
    readWebDavCapabilityProfile(): Promise<WebDavCapabilityProfile | null>;
    writeWebDavCapabilityProfile(profile: WebDavCapabilityProfile): Promise<void>;
    reportWebDavSyncUnavailable(error: unknown): void;
  } {
    return {
      readWebDavCapabilityProfile: () => this.ports.readCapabilityProfile(),
      writeWebDavCapabilityProfile: (profile) =>
        this.ports.writeCapabilityProfile(profile),
      reportWebDavSyncUnavailable: (error) =>
        this.ports.reportSyncUnavailable(error),
    };
  }

  private get lanController(): {
    applyAccelerationRuntime(): void;
    applySourceOwnership(): void;
  } {
    return {
      applyAccelerationRuntime: () => this.ports.applyLanAccelerationRuntime(),
      applySourceOwnership: () => this.ports.applyLanSourceOwnership(),
    };
  }

  private isWebDavSyncActive(): boolean {
    return this.ports.isWebDavActive();
  }

  private ensureStateLoaded(): Promise<void> {
    return this.ports.ensureStateLoaded();
  }

  private hasCompletedSyncState(): boolean {
    return this.ports.hasCompletedSyncState();
  }

  private isSyncPathBusy(): boolean {
    return this.ports.isSyncPathBusy();
  }

  private reloadStateForActiveBook(): Promise<void> {
    return this.ports.reloadStateForActiveBook();
  }

  private saveSyncSettings(): Promise<void> {
    return this.ports.saveSyncSettings();
  }

  private showSyncBusyHint(): void {
    this.ports.showSyncBusyHint();
  }

  private showSyncModeBusyNotice(): void {
    this.ports.showSyncModeBusyNotice();
  }

  /**
   * 两个云端各有自己的身份来源，但写的是**同一个**账本位置：
   * - OneDrive：登录态的账号 id（`authState.accountId`）；
   * - WebDAV：地址＋用户名的指纹（`credentialBindingId`，也是 `scope.accountId`）。
   *
   * 界面永不出现「账号」这个词：对 WebDAV 用户这只是「这台设备连的是哪个
   * 网盘」的内部记号。
   *
   * 只管「写进去」：冲突判据与未结恢复的拦截都在 `checkAccountBinding`。
   */
  private async bindActiveCloudIdentity(accountId: string): Promise<void> {
    const state = this.state;
    if (!state || accountId.length === 0) return;
    try {
      await state.bindAccount(accountId);
    } catch (error) {
      // 登记失败不阻断本轮：账本身份是「下一次提交能用」的前提，不是同步
      // 本身的前提，而且下一轮会重试。
      this.diag.warn(
        "state",
        "cloud identity binding failed; the next round retries",
        describeError(error),
      );
    }
  }

  /**
   * F5：三个状态载体（状态栏／侧栏／Ribbon）只消费这一份事实，不再各自读
   * 「微软是否登录」。
   *
   * WebDAV 激活时 OneDrive 的登录态与它无关——从没登录过微软的库也能正常
   * 同步、显示就绪；只有停用回 OneDrive 后才重新看登录态。字段刻意与
   * `authState` 同名同义，让调用点的既有表达式原样成立：WebDAV 给出
   * 「已登录（＝已配置）、非冷启动、无待校验会话、无设备码等待」的中性值，
   * OneDrive 逐字返回现役 auth 事实，因此 OneDrive 下的行为零变化。
   */
  activeCloudReadiness(): {
    provider: "onedrive" | "webdav";
    initializing: boolean;
    loggedIn: boolean;
    loginPending: boolean;
    sessionPending: boolean;
  } {
    if (this.isWebDavSyncActive()) {
      return {
        provider: "webdav",
        initializing: false,
        loggedIn: true,
        loginPending: false,
        sessionPending: false,
      };
    }
    const auth = this.auth;
    return {
      provider: "onedrive",
      initializing: auth?.isInitializing ?? false,
      loggedIn: auth?.authState.isLoggedIn ?? false,
      loginPending: auth?.isPending ?? false,
      sessionPending: auth?.isSessionPending ?? false,
    };
  }

  /**
   * WebDAV 同步前的准备（W2b-1c）。
   *
   * 把运行时引导结果装到执行器上：provider 换成本次的 WebDAV provider，
   * scope 作为 `providerScope` 供首同步写五字段。任何失败都不进入同步轮，
   * 只用一句现役文案说清原因（不新增界面）。
   *
   * 返回 true＝执行器已挂好 WebDAV，可以继续走同步入口。
   */
  async ensureWebDavSyncReady(): Promise<boolean> {
    const executor = this.syncExecutor;
    if (!executor) return false;
    let runtime = this.webdavRuntime;
    if (!runtime) {
      try {
        const { createWebDavRuntime } = await import("../cloud/webdav-runtime");
        const { createCloudSecrets } = await import("../cloud/cloud-secrets");
        const { createRequestUrlWebDavTransport } = await import(
          "../providers/webdav/webdav-probe"
        );
        const secrets = createCloudSecrets(this.app.secretStorage ?? null);
        runtime = createWebDavRuntime({
          coordinates: this.cloudSettings.webdav?.coordinates ?? null,
          readPassword: () => secrets.readWebDavPassword(),
          transport: createRequestUrlWebDavTransport(),
          vaultName: this.app.vault.getName(),
          localStatePresent: () => this.hasCompletedSyncState(),
          // 2026-11-29：保存配置时已经完整探测过；同一份服务器结论在画像
          // 有效期内直接复用，首次同步不再重复整套探测请求。
          readCapabilityProfile: () =>
            this.webDavConnectionController.readWebDavCapabilityProfile(),
          writeCapabilityProfile: (profile) =>
            this.webDavConnectionController.writeWebDavCapabilityProfile(profile),
          pluginVersion: this.manifest.version,
          // W2b-2：「重建未确认」标记。引导真的重建了账本时由运行时写入，
          // 一轮真的成功同步后清除；存在期间身份推断与自动删除保持关闭。
          // 读写都经 StateManager：与其它设备本地状态同一份内存副本，不会
          // 出现「刚写完却读不到」的半状态。
          ledgerTrust: {
            read: async () => this.state?.webDavLedgerRebuildMarker ?? null,
            write: async (marker) => {
              await this.state?.replaceWebDavLedgerRebuildMarker(marker);
            },
            clear: async () => {
              await this.state?.replaceWebDavLedgerRebuildMarker(null);
            },
          },
        });
        this.webdavRuntime = runtime;
      } catch (error) {
        this.webDavConnectionController.reportWebDavSyncUnavailable(error);
        return false;
      }
    }

    let connection: Awaited<ReturnType<typeof runtime.connect>>;
    try {
      connection = await runtime.connect();
    } catch (error) {
      this.webDavConnectionController.reportWebDavSyncUnavailable(error);
      return false;
    }

    if (this.activeSyncProviderKind === "webdav") return true;
    if (!executor.setProvider(connection.provider, connection.scope)) {
      // 有轮次在跑：不硬切，也不静默继续（那会用 OneDrive 引擎跑 WebDAV 配置）。
      this.showSyncBusyHint();
      return false;
    }
    // F2 绑定闭环：把「这个库属于谁」登记到账本上。
    //
    // WebDAV 的身份是地址＋用户名的指纹（`scope.accountId`，即
    // `credentialBindingId`），本来就在 scope 里算好了（`buildWebDavScopeFields`），
    // 只是从来没有被写进账本——整个 WebDAV 分流都跳过了账号绑定闸。后果是
    // 账上的身份是空串，`isSyncScope` 要求非空，于是每一轮提交都被自己的
    // 完整性校验拒绝：能扫描、能算计划，就是落不了账。
    //
    // 登记点刻意放在「引导成功、执行器已挂好 provider」之后：此刻 scope 是
    // 真实探测出来的，不是配置里推的，登记失败也只是下一轮重试，不会挡住同步。
    await this.bindActiveCloudIdentity(connection.scope.accountId);
    this.activeSyncProviderKind = "webdav";
    this.diag.log("execute", "sync provider switched to webdav", {
      root: connection.rootLabel,
      identityState: connection.identityState,
    });
    // S2（2026-11-29）：LAN 加速装到新激活的 WebDAV provider，并清掉
    // OneDrive 侧的源（「切走时清源」边界）；重复连接时配置幂等。
    this.lanController.applyAccelerationRuntime();
    return true;
  }

  /** 丢弃 WebDAV 运行时与执行器上的 provider（改配置／切回 OneDrive 时）。 */
  invalidateWebDavRuntime(): void {
    this.webdavRuntime?.invalidate();
    this.webdavRuntime = null;
    if (this.activeSyncProviderKind === "webdav") {
      this.restoreOneDriveProvider();
    }
  }

  /** 把执行器换回构造时的 OneDrive provider（没有在跑的轮次时）。 */
  private restoreOneDriveProvider(): void {
    const executor = this.syncExecutor;
    const onedrive = this.onedrive;
    if (!executor || !onedrive) return;
    if (!executor.setProvider(onedrive, undefined)) return;
    this.activeSyncProviderKind = "onedrive";
    this.diag.log("execute", "sync provider restored to onedrive");
    // S2（2026-11-29）：LAN 加速装回 OneDrive，并清掉 WebDAV 侧的源。
    this.lanController.applySourceOwnership();
  }

  /**
   * `startManualSync` 的“从 WebDAV 切回 OneDrive”条件块；两行体逐字保留。
   */
  restoreOneDriveProviderIfNeeded(): void {
    if (this.activeSyncProviderKind === "webdav") this.restoreOneDriveProvider();
  }

  /**
   * F3 停用：把活动云端交还 OneDrive，**配置与账本都留着**。
   *
   * 这是设计稿 §5.1 里唯一没有写入通路的动作。原先只有
   * `writeConnection(null)`（会连地址密码一起删）和「保存配置即激活」，所以
   * 「停用」在代码里根本表达不出来。`writeCloudSettings` 本来就支持
   * `{provider:"onedrive", webdav:{...}}` 这个形状（只有两边都空才删字段），
   * 缺的只是调用方——就是这里。
   *
   * 守卫复用现役谓词（与模式切换同一套）：有轮次在跑／有权锁／有未结算恢复
   * 都不许切，并按现役文案指名实际阻塞者。停用不弹确认、不写任何账。
   *
   * 返回 true＝已停用。
   */
  async deactivateCloudAndRestoreOneDrive(): Promise<boolean> {
    if (this.cloudSettings.provider !== "webdav") return false;
    return this.switchActiveCloud("onedrive");
  }

  /**
   * F3-c 真正切换活动云端（两个方向共用）。
   *
   * 与停用的差别只在入口是否弹手输确认；守卫、写入、账本重建完全同一条路。
   * **必须重建状态**：账本换了，内存里的 `state` 还是旧账的内容；不重读的话
   * 下一次 `updatePluginData` 会把旧账写进新账本（数据零丢失优先级下这是
   * 最不能接受的一类污染）。
   *
   * 守卫（2026-11-28 收窄）：只拦「正在跑一轮或别的操作占着同步路径」
   * （`isSyncPathBusy`）。**未结算恢复不再拦云端切换**——恢复账本按云端各存
   * 一份，切走后原地保留、切回来继续；旧行为让「云端卡在未完成操作」时连
   * 停用都点不了（用户 2026-11-28 实测）。改同步方向（`updateSyncDirection`）
   * 仍保留未结算恢复这道闸：方向会改变那些 intent 的结算语义。
   *
   * 返回 true＝已切换或本来就在目标云端。
   */
  async switchActiveCloud(
    provider: "onedrive" | "webdav",
  ): Promise<boolean> {
    if (this.cloudSettings.provider === provider) return true;
    if (this.isSyncPathBusy()) {
      this.showSyncModeBusyNotice();
      return false;
    }
    const previous = this.cloudSettings;
    const previousFirstManual = this.activationFirstManualPending;
    this.cloudSettings = { provider, webdav: previous.webdav };
    // 首轮必须手动：切换后的自动轮一律让路，直到一轮手动同步成功跑完。
    this.activationFirstManualPending = true;
    try {
      await this.saveSyncSettings();
    } catch (error) {
      this.cloudSettings = previous;
      this.activationFirstManualPending = previousFirstManual;
      throw error;
    }
    // 运行时与执行器换到新云端；账本目录由 provider 派生，随后必须重读。
    this.invalidateWebDavRuntime();
    // 2026-11-28：切换本身已落盘，重读/刷新失败不能让调用方误判「没切」。
    try {
      await this.reloadStateForActiveBook();
    } catch (error) {
      this.diag.warn(
        "state",
        "state reload after cloud switch failed",
        describeError(error),
      );
    }
    try {
      this.settingsTab?.refreshSyncState();
    } catch (error) {
      this.diag.warn(
        "state",
        "settings refresh after cloud switch failed",
        describeError(error),
      );
    }
    return true;
  }

  /**
   * 该不该弹「切换同步方式」确认（2026-12-01）。
   *
   * 判据＝**本机在当前活动云端真的同步过**。`provider !== "webdav"` 只说明
   * 设置里写着 OneDrive，那是出厂默认值：全新用户从来没同步过、也没有任何
   * 账本，第一次挑 WebDAV 却被问「切换」，就是把默认值当成既成事实。
   *
   * 读账本要用 `ensureStateLoaded`：冷启动时它是后台任务，这个入口可能先到。
   * 读失败按「没同步过」处理——少弹一次确认只多一次填表，而多弹一次是在问
   * 一件没有发生的事；真正防止误覆盖的是保存并测试通过后才切换。
   */
  async shouldConfirmCloudActivation(): Promise<boolean> {
    try {
      await this.ensureStateLoaded();
    } catch {
      return false;
    }
    return this.hasCompletedSyncState();
  }

  /**
   * A8 手输确认的本体（纯确认，不记任何意图）。
   *
   * 两个入口共用：WebDAV 侧在打开配置弹窗之前，OneDrive 侧在开始登录之前。
   * 调用方决定要不要弹（「只在真正要切过去时」，判据见上）。
   *
   * `toWebDav` 决定正文是否补一句「还在测试阶段」（2026-12-01）：切向
   * OneDrive 时写它没有意义，反而把已经降级的云端说得像原因。
   */
  async confirmCloudActivation(options: {
    readonly toWebDav: boolean;
  }): Promise<boolean> {
    const { CloudSwitchGateModal } = await import(
      "./cloud-switch-gate-modal"
    );
    return new CloudSwitchGateModal(
      this.app,
      this.i18n.t.bind(this.i18n),
      { toWebDav: options.toWebDav },
    ).awaitDecision();
  }

  /**
   * 登录入口（`auth-entry-flow`）用的确认：确认后才把「切回 OneDrive」的
   * 意图记下来，等登录成功那一刻兑换成切换。WebDAV 不在用时无需确认。
   */
  async confirmOneDriveActivation(): Promise<boolean> {
    if (!this.isWebDavSyncActive()) return true;
    const confirmed = await this.confirmCloudActivation({ toWebDav: false });
    if (confirmed) this.pendingOneDriveActivation = true;
    return confirmed;
  }

  /**
   * 登录 OneDrive 成功后完成激活（`confirmCloudActivation` 已点过「切换」）。
   *
   * 取消／失败时清掉意图：下一次恢复出来的会话不该替用户做切换决定。
   */
  handleOneDriveActivationProgress(): void {
    if (!this.pendingOneDriveActivation) return;
    const auth = this.auth;
    if (!auth) return;
    if (auth.authState.isLoggedIn && !auth.isSessionPending) {
      void this.completeOneDriveActivation();
      return;
    }
    if (!auth.isPending) this.pendingOneDriveActivation = false;
  }

  private async completeOneDriveActivation(): Promise<void> {
    if (!this.pendingOneDriveActivation) return;
    this.pendingOneDriveActivation = false;
    if (!this.isWebDavSyncActive()) return;
    await this.switchActiveCloud("onedrive");
  }
}
