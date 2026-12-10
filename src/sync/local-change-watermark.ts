/**
 * 本机改动水位线（2026-11-29「待同步」状态的事实层）。
 *
 * 与 `AutoSyncDirtyHint` 的分工：那个提示只为「修改后触发」通道排定自动轮，
 * 通道关闭时连标记都不产生；而「待同步」恰恰主要服务没有自动通道的配置，
 * 因此必须有一条不被自动同步设置门住的记录。这里只存事实，不做呈现判断：
 *
 * - `hasPendingChange`：是否存在尚未被健康同步覆盖的本机改动；
 * - `lastChangeAt`：最近一次观察到的同步范围内本机改动（诊断与落盘用）；
 * - `roundStartedAt`：最近一轮同步开始的时间。
 *
 * 为什么不用「改动时间 > lastSyncTime」判断：`lastSyncTime` 记的是轮次**结束**
 * 时间。改动发生在轮中时，这一轮扫描没看到它，但轮次仍会健康完成、把
 * `lastSyncTime` 推到改动之后——单纯比较会把没同步的改动读成已同步。所以由
 * 水位线自己维护「是否已覆盖」：只有一轮在改动之后开始、又健康完成，才清掉。
 *
 * 水位线是设备本地事实：落盘只为重启后还能说出「改过但没同步」，不参与
 * 云端同步，也不构成第二套同步状态。落盘值非零即视为仍有未同步改动；一轮
 * 干净同步后调用方会把键删掉，所以退出时同步过的改动不会在下次启动重亮。
 *
 * 谁算「本机改动」由调用方决定：插件自己的写盘／改名／建夹／擦除由
 * `SelfLocalOperations` 拦在事件入口，不会走到这里（2026-12：否则每次下载
 * 完成都会点亮「待同步」）。宿主把未保存正文合并进我们的写入是例外，那份
 * 额外正文会照常记进来。
 */
export class LocalChangeWatermark {
  private changeAt = 0;
  private pending = false;
  private roundStartedAtValue = 0;

  get lastChangeAt(): number {
    return this.changeAt;
  }

  get hasPendingChange(): boolean {
    return this.pending;
  }

  get roundStartedAt(): number {
    return this.roundStartedAtValue;
  }

  /**
   * 用落盘值补水（重启路径）。只接受有限正数；落盘值本身就是"上会话结束
   * 时仍未同步"的证据（干净同步会把键删掉）。
   */
  hydrate(persisted: unknown): void {
    if (typeof persisted !== "number" || !Number.isFinite(persisted)) return;
    if (persisted <= 0) return;
    this.pending = true;
    this.changeAt = Math.max(this.changeAt, Math.floor(persisted));
  }

  /** 记录一次观察到的同步范围内本机改动。 */
  mark(now = Date.now()): void {
    this.pending = true;
    this.changeAt = Math.max(this.changeAt, now);
  }

  /** 记录一轮同步的开始时间（执行器真正开跑前调用）。 */
  markRoundStarted(now = Date.now()): void {
    this.roundStartedAtValue = now;
  }

  /**
   * 一轮结束后结算：只有「本轮健康完成（`lastSyncTime` 已推进到本轮开始
   * 之后）」且「最后改动早于本轮开始」时，才认为改动已被覆盖。返回 true
   * 表示水位线被清空（调用方负责同步落盘）；轮次失败/取消、或改动发生在
   * 轮中时保留，下一轮再补。
   */
  settleAfterHealthyRound(lastSyncTime: number): boolean {
    if (!this.pending) return false;
    if (this.roundStartedAtValue <= 0) return false;
    if (lastSyncTime < this.roundStartedAtValue) return false;
    if (this.changeAt > this.roundStartedAtValue) return false;
    this.pending = false;
    this.changeAt = 0;
    return true;
  }

  /** 重置等显式清空（调用方随后要同步落盘）。 */
  clear(): void {
    this.pending = false;
    this.changeAt = 0;
  }
}
