/**
 * Remotely Save 仓库迁移接线：首次同步前的旧仓识别、采用询问、目标预检、
 * 搬迁事务与设备标记落盘。
 *
 * 边界：本模块只做状态与流程编排。弹框、Notice、i18n 文案与
 * `OneDriveDriveUnavailableError` 的分类留在装配根，经端口回调进入；迁移
 * 标记 `rsAdoptionMarker` 由装配根持久化，这里只经 getter／setter／persist
 * 端口读写。本模块不 import `src/ui/`，也不认识具体云端实现（`OneDriveClient`
 * 仅为纯类型依赖）。
 */
import { describeError } from "../obsidian-compat";
import type { OneDriveClient } from "../onedrive/client";
import type { DiagnosticLogger } from "./diagnostic-logger";
import {
  probeRsMigrationDestination,
  runRsMigrationTransaction,
} from "./rs-migration-transaction";

/** 设备本地的采用标记：确认过的搬迁事务已把旧仓内容放进本库 `files/`，
 *  后续新激活在 V2 权威提交前继续按相同内容播种基线。它不是同步权威，
 *  重置时故意保留（已采用的内容仍在云端目录里）。 */
export interface RsAdoptionMarker {
  vaultName: string;
  sourceVaultDirId: string;
  strategy: "moved" | "copied";
  completedAt: number;
}

/** 装配根负责渲染的三条 RS 告知；key、文案与优先级不在控制器内。 */
export type RsMigrationNoticeKind = "detect" | "no-one-drive" | "detect-failed";

/**
 * 装配根注入的能力，全部是活读取口或回调。
 *
 * 插件构造后仍会替换 `diag`／`state`／`onedrive`，测试也会在
 * `new EasySyncPlugin()` 之后换桩；任何构造时快照都会读到空值或旧对象。
 */
export interface RsMigrationControllerPorts {
  // OneDrive 访问与首同步资格门：客户端、与加入询问共用的资格门、库名。
  getOneDrive(): OneDriveClient | null;
  getCloudInquiryDeps(): { onedrive: OneDriveClient } | null;
  getVaultName(): string;

  // 同步状态与设备标记。标记由装配根持久化：同步派发、设置加载与加入询问
  // 也读它，控制器不持有该字段。
  getState(): { planReviewActive: boolean } | null;
  hasCompletedSyncState(): boolean;
  getMarker(): RsAdoptionMarker | null;
  setMarker(marker: RsAdoptionMarker | null): void;
  persistMarker(marker: RsAdoptionMarker | null): Promise<void>;

  // 入口取消。信号每次入口都换新，必须现读；结束动作由装配根收起侧栏与
  // 状态栏，控制器只决定何时调用。
  isEntryCancellationAborted(): boolean;
  endEntryCancellation(): void;

  // 诊断与失败分类。具体云端错误类型不跨层：`OneDriveDriveUnavailableError`
  // 的判定与全字段日志留在装配根，控制器只消费布尔结果。
  getDiag(): DiagnosticLogger;
  isDriveUnavailableError(error: unknown): boolean;
  logDriveUnavailable(error: unknown): void;

  // 通知与弹框回调。文案、优先级、按钮与 i18n 全部留在装配根。
  showNotice(kind: RsMigrationNoticeKind): void;
  showOfferModal(vaultName: string): Promise<{ action: "migrate" | "fresh-sync" | "dismiss" }>;
  showFailureModal(destinationBlocked: boolean): Promise<{ action: "retry" | "fresh-sync" | "dismiss" }>;
}

/**
 * RS 迁移的采用决策点。
 *
 * 控制器无字段状态、无定时器、无监听，不参与 onload／onunload；所有资格门、
 * 取消信号与标记都经端口现取。这样做是因为这些事实在插件生命周期里会变，
 * 而控制器构造早于 `onedrive`／`state` 的创建。
 */
export class RsMigrationController {
  constructor(private readonly ports: RsMigrationControllerPorts) {}

  /**
   * 登录后的一次性旧仓提示：只在依赖就绪、已登录、从未完成同步、无待审计划
   * 且没有采用标记时检测；检测失败只记诊断，绝不向用户抛错。
   *
   * 返回是否占用本次登录的一次性提示位；true 时加入询问让位。
   */
  async offerNoticeAfterFreshLogin(): Promise<boolean> {
    try {
      const onedrive = this.ports.getOneDrive();
      const state = this.ports.getState();
      if (!onedrive || !state) return false;
      if (
        this.ports.getMarker()
        || this.ports.hasCompletedSyncState()
        || state.planReviewActive
      ) return false;
      const detected = await onedrive.detectRemotelySaveRepository(
        this.ports.getVaultName(),
      );
      if (!detected) return false;
      this.ports.showNotice("detect");
      return true;
    } catch (error) {
      this.ports.getDiag().warn(
        "state",
        "Remotely Save detection after login failed",
        describeError(error),
      );
      return false;
    }
  }

  /**
   * 首同步前的 RS 采用决策点。只在从未完成同步、已登录、依赖就绪且无待审
   * 计划时运行；检测命中同名旧仓后先做目标目录预检，再进入采用／失败弹框。
   *
   * 三种结局：`"migrated"`＝搬迁事务完成，本轮按采用选项派发；`"fresh"`＝
   * 走普通首同步；`"abort"`＝本轮到此结束，采用选择保留到下一次首同步触发。
   *
   * 入口取消只中止只读检测与预检；弹框与写事务一旦开始就不可取消——写一半
   * 停下比等一会更危险。
   */
  async maybeRunOffer(): Promise<"migrated" | "fresh" | "abort"> {
    if (this.ports.getMarker()) return "migrated";
    const deps = this.ports.getCloudInquiryDeps();
    if (!deps) return "fresh";
    const vaultName = this.ports.getVaultName();
    let detected: Awaited<
      ReturnType<OneDriveClient["detectRemotelySaveRepository"]>
    >;
    try {
      // GET /me/drive 是未开通过 OneDrive 的授权账号的自动建盘入口；下面的
      // 根目录列举不保证这点，新账号会一直 404 在这里。
      await deps.onedrive.ensureDriveAvailable();
      detected = await deps.onedrive.detectRemotelySaveRepository(vaultName);
    } catch (error) {
      // 入口取消是用户自己按的，不是检测失败：不出失败提示，只留诊断。
      if (this.ports.isEntryCancellationAborted()) {
        this.ports.getDiag().log(
          "state",
          "Remotely Save detection aborted by the sync-entry cancel",
          { mutations: 0 },
        );
        return "abort";
      }
      // 账号级不可用与普通网络失败要分开：前者给专门说明与 12 秒告知，
      // 后者保留采用窗口，避免把一次网络抖动当成“没有旧仓”。
      if (this.ports.isDriveUnavailableError(error)) {
        this.ports.logDriveUnavailable(error);
        this.ports.showNotice("no-one-drive");
        return "abort";
      }
      // 检测失败不等于没有旧仓：保留选择，补一条告知，避免面板闪一下又回
      // 原样（用户会以为点击没生效）。
      this.ports.getDiag().warn(
        "state",
        "Remotely Save detection failed; first sync deferred",
        describeError(error),
      );
      this.ports.showNotice("detect-failed");
      return "abort";
    }
    if (!detected) {
      // 只读检测段到此结束；后面的弹框与搬迁写事务不可取消。
      this.ports.endEntryCancellation();
      return "fresh";
    }

    // 目标目录预检：`files/` 已有内容时迁移必然失败，不把「迁移」摆到用户
    // 面前。预检仍属只读准备期，可被取消；探测失败保持原样，写事务的非空
    // 守卫仍是最终闸门。
    const destination = await probeRsMigrationDestination(
      deps.onedrive,
      vaultName,
    );
    if (this.ports.isEntryCancellationAborted()) {
      this.ports.getDiag().log(
        "state",
        "EasySync destination pre-check aborted by the sync-entry cancel",
        { mutations: 0 },
      );
      return "abort";
    }
    // 只读检测段到此结束；后面的弹框与搬迁写事务不可取消。
    this.ports.endEntryCancellation();
    if (destination.status === "unknown") {
      this.ports.getDiag().warn(
        "state",
        "EasySync destination pre-check failed; the migration offer keeps its normal shape",
        { reason: destination.reason, mutations: 0 },
      );
    }
    if (destination.status === "non-empty") {
      // 目标非空是持久状态，不是暂时失败：用无 retry 的两出口形态，不给
      // 用户一个注定再失败的“重试”。
      const unavailable = await this.ports.showFailureModal(true);
      return unavailable.action === "fresh-sync" ? "fresh" : "abort";
    }

    // 关闭＝本轮作废，采用选择保留到下一次首同步触发。
    const offer = await this.ports.showOfferModal(vaultName);
    if (offer.action === "dismiss") return "abort";
    if (offer.action === "fresh-sync") return "fresh";

    try {
      // 先建 App Folder 布局（`files/` 是搬移目标），再跑事务。
      const scope = await deps.onedrive.initVaultScope(vaultName);
      const outcome = await runRsMigrationTransaction({
        onedrive: deps.onedrive,
        vaultName,
        filesRootId: scope.filesRootId,
      });
      if (outcome.status === "moved" || outcome.status === "copied") {
        // 先写内存标记再落盘：本轮派发立即按采用选项走；落盘失败不回滚已经
        // 采用的云端内容，下一轮会重新检测。
        this.ports.setMarker(outcome.marker);
        await this.ports.persistMarker(outcome.marker);
        this.ports.getDiag().log("state", "Remotely Save adoption transaction completed", {
          strategy: outcome.status,
          adoptedCount: outcome.adoptedCount,
          mutations: 0,
        });
        return "migrated";
      }
      if (outcome.status === "empty-source" || outcome.status === "not-found") {
        return "fresh";
      }
      this.ports.getDiag().warn("state", "Remotely Save adoption transaction failed", {
        status: outcome.status,
        reason: outcome.reason,
        mutations: 0,
      });
      // `destination-not-empty` 是持久状态，不是暂时失败：用无 retry 的形态；
      // 其余失败给重试出口，重试仍会重新检测与预检。
      const destinationBlocked = outcome.status === "destination-not-empty";
      const failure = await this.ports.showFailureModal(destinationBlocked);
      return failure.action === "fresh-sync" ? "fresh" : "abort";
    } catch (error) {
      // 事务抛错时保留采用选择，下一轮可重试。
      this.ports.getDiag().warn(
        "state",
        "Remotely Save adoption transaction threw; the choice is preserved",
        describeError(error),
      );
      return "abort";
    }
  }
}
