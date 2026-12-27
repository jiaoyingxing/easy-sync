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
import {
  compatClearTimeout,
  compatSetTimeout,
  describeError,
  type TimeoutHandle,
} from "../obsidian-compat";
import type { WebDavCapabilityProfile } from "../providers/webdav/webdav-probe";
import type { WebDavRemoteSafetyStash } from "../providers/webdav/webdav-provider";
import { createWebDavRemoteSafetyStash } from "../cloud/webdav-safety-archive";
import { getEasySyncPaths } from "../obsidian-compat";

type WebDavRuntime = ReturnType<
  typeof import("../cloud/webdav-runtime").createWebDavRuntime
>;

/** 登录成功后切回 OneDrive 遇忙时的安静重试节奏；与自动同步的默认防抖同档。 */
const ONE_DRIVE_ACTIVATION_RETRY_MS = 7_000;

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
  /** 登录成功后的自动切换失败（保存出错等）时给出一次失败提示。 */
  notifyOneDriveActivationFailed(): void;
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
  /** 执行器上实际安装的 WebDAV runtime；runtime 被替换后不再与 `webdavRuntime` 相同。 */
  private activeWebDavRuntime: WebDavRuntime | null = null;
  /** 已确认“登录 OneDrive 后切回”，等登录成功兑换。 */
  private pendingOneDriveActivation = false;
  /**
   * P1-7 的 `/me` 瞬态失败会把登录尝试标成 failed → `isPending` 变 false，
   * 但会话仍是可恢复的待校验态（`isSessionPending`）。记住“我们等的失败尝试
   * 仍然开着”，才能把稍后的显式取消（尝试被移除）与仍在等待重试区分开。
   */
  private oneDriveActivationWaitingOnFailedAttempt = false;
  /**
   * 当前 WebDAV runtime 上成功写入账本的账号 id（`scope.accountId`）；未绑定
   * 或绑定失败时为 null。必须按**真实账号**核对而不是只看布尔值：
   * resetSyncState／StateManager.reset 会清空 `boundAccountId`，若 latch 仍
   * 视为已绑定就会跳过重绑，后续提交拿空账号撞上 scope 完整性闸（C4）。
   */
  private webDavIdentityBoundAccountId: string | null = null;
  /** 轻量档危险动作本机留底（惰性建一次以串行化索引写入）。 */
  private webDavSafetyStash: WebDavRemoteSafetyStash | null = null;
  /** 登录意图正在兑换成切换：防止登录状态回调重入同一个切换。 */
  private oneDriveActivationInFlight = false;
  private oneDriveActivationRetryTimer: TimeoutHandle | null = null;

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
  private async bindActiveCloudIdentity(accountId: string): Promise<boolean> {
    const state = this.state;
    if (!state || accountId.length === 0) return false;
    try {
      await state.bindAccount(accountId);
      return true;
    } catch (error) {
      // 登记失败不阻断本轮：账本身份是「下一次提交能用」的前提，不是同步
      // 本身的前提，而且下一轮会重试。
      this.diag.warn(
        "state",
        "cloud identity binding failed; the next round retries",
        describeError(error),
      );
      return false;
    }
  }

  /**
   * 绑定是否仍然成立（C4）：上次成功写入的账号与本次 scope 一致，且账本当前
   * 的 `boundAccountId` 仍是它。`resetSyncState`／`StateManager.reset` 清空
   * 账本身份后，这里返回 false，下一轮 `ensureWebDavSyncReady` 会重新登记。
   */
  private webDavIdentityIsBound(accountId: string): boolean {
    return this.webDavIdentityBoundAccountId === accountId
      && this.state?.boundAccountId === accountId;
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

  /** 轻量档危险动作本机留底：按当前库的插件目录惰性建一次并复用。 */
  private getWebDavSafetyStash(): WebDavRemoteSafetyStash | undefined {
    const vault = this.app?.vault;
    const adapter = vault?.adapter;
    if (!vault || !adapter) return undefined;
    if (!this.webDavSafetyStash) {
      const paths = getEasySyncPaths(vault);
      this.webDavSafetyStash = createWebDavRemoteSafetyStash({
        adapter,
        pluginDir: paths.pluginDir,
        tmpDir: paths.tmpDir,
      });
    }
    return this.webDavSafetyStash;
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
          readCommittedScope: () => this.ports.getState()?.remoteScope ?? null,
          // 2026-11-29：保存配置时已经完整探测过；同一份服务器结论在画像
          // 有效期内直接复用，首次同步不再重复整套探测请求。
          readCapabilityProfile: () =>
            this.webDavConnectionController.readWebDavCapabilityProfile(),
          writeCapabilityProfile: (profile) =>
            this.webDavConnectionController.writeWebDavCapabilityProfile(profile),
          pluginVersion: this.manifest.version,
          ...(this.getWebDavSafetyStash()
            ? { remoteSafetyStash: this.getWebDavSafetyStash() }
            : {}),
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

    if (
      this.activeSyncProviderKind === "webdav"
      && this.activeWebDavRuntime === runtime
    ) {
      // C4：首次绑定失败后，早退分支仍要每轮重试把身份写进账本；否则
      // `boundAccountId` 永远为空，每一轮都被自己的绑定闸拒绝直到重启。
      // 账本被重置清空 `boundAccountId` 后同样要重绑：latch 记的是上次成功
      // 写入的账号，必须与账本当前值一致才算绑定仍在。
      if (!this.webDavIdentityIsBound(connection.scope.accountId)) {
        const bound = await this.bindActiveCloudIdentity(
          connection.scope.accountId,
        );
        this.webDavIdentityBoundAccountId = bound
          ? connection.scope.accountId
          : null;
      }
      return true;
    }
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
    const bound = await this.bindActiveCloudIdentity(
      connection.scope.accountId,
    );
    this.webDavIdentityBoundAccountId = bound
      ? connection.scope.accountId
      : null;
    this.activeSyncProviderKind = "webdav";
    this.activeWebDavRuntime = runtime;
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
    this.webDavIdentityBoundAccountId = null;
    this.activeWebDavRuntime = null;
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
    this.webDavIdentityBoundAccountId = null;
    this.activeSyncProviderKind = "onedrive";
    this.activeWebDavRuntime = null;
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
    options: Readonly<{ silentBusy?: boolean }> = {},
  ): Promise<boolean> {
    if (this.cloudSettings.provider === provider) return true;
    if (this.isSyncPathBusy()) {
      if (options.silentBusy !== true) this.showSyncModeBusyNotice();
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
    // 切换已落定：此前积压的「登录后切回 OneDrive」意图不再需要重试或
    // 在后续登录回调里把用户刚切到的云端又切回去。
    this.clearPendingOneDriveActivation();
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
    if (confirmed) {
      this.pendingOneDriveActivation = true;
      this.oneDriveActivationWaitingOnFailedAttempt = false;
    }
    return confirmed;
  }

  /**
   * 登录 OneDrive 成功后完成激活（`confirmCloudActivation` 已点过「切换」）。
   *
   * 意图必须保留到登录尝试真正有结果：
   * - 成功（已登录且会话校验完成）→ 兑换成切换；
   * - 仍在等（等待回调／设备码，或 P1-7 的 `/me` 瞬态失败：尝试已标 failed、
   *   `isPending` 已 false，但会话仍可恢复且失败尝试还开着）→ 保留；
   * - 登出、登录前即失败/取消、或失败尝试被用户显式取消 → 清掉意图，
   *   下一次恢复出来的会话不该替用户做切换决定。
   */
  handleOneDriveActivationProgress(): void {
    if (!this.pendingOneDriveActivation) return;
    const auth = this.auth;
    if (!auth) return;
    if (auth.authState.isLoggedIn) {
      if (auth.isInitializing) return;
      if (!auth.isSessionPending) {
        this.oneDriveActivationWaitingOnFailedAttempt = false;
        void this.completeOneDriveActivation();
        return;
      }
      // P1-7：`/me` 瞬态失败后 isPending=false、isSessionPending=true。失败的
      // 登录尝试仍开着（等待重试或身份恢复）就保留确认意图；稍后 /me 或凭据
      // 绑定成功会再次回调这里，届时 `isSessionPending` 为 false 并完成切换。
      if (this.hasOpenLoginAttempt(auth)) {
        this.oneDriveActivationWaitingOnFailedAttempt = true;
        return;
      }
      // 上一拍还在等那个失败尝试、这一拍它消失了而会话依旧未校验：用户显式
      // 取消了尝试（取消会移除 pending 而不清除已存 token 的会话）。
      if (this.oneDriveActivationWaitingOnFailedAttempt) {
        this.clearPendingOneDriveActivation();
      }
      return;
    }
    if (!auth.isPending) {
      // 登出，或登录在拿到 token 之前就终态失败／取消。
      this.clearPendingOneDriveActivation();
    }
  }

  /** 是否仍有一个可恢复的登录尝试开着（等待中／失败待重试）。 */
  private hasOpenLoginAttempt(auth: AuthModule): boolean {
    return auth.isPending
      || auth.browserAttemptFailed
      || auth.deviceAttempt?.phase === "failed";
  }

  /** 卸载时丢弃尚未落定的登录意图与重试定时器。 */
  dispose(): void {
    this.clearPendingOneDriveActivation();
  }

  private clearOneDriveActivationRetryTimer(): void {
    if (this.oneDriveActivationRetryTimer === null) return;
    compatClearTimeout(this.oneDriveActivationRetryTimer);
    this.oneDriveActivationRetryTimer = null;
  }

  private clearPendingOneDriveActivation(): void {
    this.pendingOneDriveActivation = false;
    this.oneDriveActivationWaitingOnFailedAttempt = false;
    this.clearOneDriveActivationRetryTimer();
  }

  /**
   * C5：登录意图的兑换必须保留到切换真正落定。同步路径忙时不能丢掉意图，
   * 也不能让 `void` 调用把保存失败变成未处理拒绝：遇忙安静重排，保存出错
   * 则捕获、告知失败并清掉意图（避免无限重试）。
   *
   * 排队重试期间会话退回待校验（P1-7）或 auth 暂不可读时不消费意图：等下一次
   * 认证状态回调重新进入这里；只有登出才清掉它。
   */
  private async completeOneDriveActivation(
    silentBusy = false,
  ): Promise<void> {
    if (!this.pendingOneDriveActivation || this.oneDriveActivationInFlight) {
      return;
    }
    const auth = this.auth;
    if (!auth) return;
    if (!auth.authState.isLoggedIn) {
      // 排队重试期间用户登出：意图作废。
      this.clearPendingOneDriveActivation();
      return;
    }
    if (auth.isSessionPending) {
      // 会话退回待校验（P1-7 的 /me 瞬态失败）：保留意图，等校验成功的回调。
      return;
    }
    this.clearOneDriveActivationRetryTimer();
    if (!this.isWebDavSyncActive()) {
      this.clearPendingOneDriveActivation();
      return;
    }
    this.oneDriveActivationInFlight = true;
    try {
      let switched = false;
      try {
        switched = await this.switchActiveCloud("onedrive", { silentBusy });
      } catch (error) {
        this.clearPendingOneDriveActivation();
        this.diag.warn(
          "state",
          "OneDrive activation switch after login failed",
          describeError(error),
        );
        try {
          this.ports.notifyOneDriveActivationFailed();
        } catch {
          // 提示面异常不能反过来逃逸成未处理拒绝。
        }
        return;
      }
      if (switched) {
        this.clearPendingOneDriveActivation();
        return;
      }
      // 同步路径被占用：保留意图，空闲后再试。首次尝试已由 switch 给出
      // 忙碌提示，后续重试保持安静，避免定时重复弹同一句。
      this.scheduleOneDriveActivationRetry();
    } finally {
      this.oneDriveActivationInFlight = false;
    }
  }

  private scheduleOneDriveActivationRetry(): void {
    if (
      !this.pendingOneDriveActivation
      || this.oneDriveActivationRetryTimer !== null
    ) return;
    this.oneDriveActivationRetryTimer = compatSetTimeout(() => {
      this.oneDriveActivationRetryTimer = null;
      void this.completeOneDriveActivation(true);
    }, ONE_DRIVE_ACTIVATION_RETRY_MS);
  }
}
