/**
 * 插件自身本机操作的一次性登记（写入 / 改名 / 建夹 / 删除）。
 *
 * 宿主在我们动过文件之后仍会发出 vault create／modify／rename／delete 事件，
 * 而这些操作对应的检查点已经由发起它的同步步骤提交。事件因此不是「用户改了
 * 本机」：它既不该点亮「待同步」（`LocalChangeWatermark`），也不该排一轮
 * 自动同步（`AutoSyncDirtyHint`）。2026-10-28 只对删除做了这件事，写入和改名
 * 一直被当成用户改动——于是「云端改了、本机只是下载下来」也会亮起橙色时钟
 * （2026-12 用户反馈，1.7.4 起可见）。
 *
 * 一次操作登记**一组**路径、只认领**一条**事件：改名与大小写别名一次会牵动
 * 两个拼写，宿主只报其中一条；按组消费才能保证另一拼写不会残留成下一次真实
 * 改动的挡箭牌。
 *
 * 时序：登记必须早于宿主写入本身，事件才能被认领（与自身删除同一条要求）。
 *
 * 唯一的例外是宿主把编辑器里未保存的正文合并进了我们的写入（写入器判为
 * `merged-tail`）：那份额外正文是真实的本机改动，调用方必须撤回登记，让它
 * 照常点亮并进入下一轮上传（`DECISIONS` 2026-09-23 第 9 点②）。
 *
 * 条目一次性消费并带 TTL：宿主偶发不发事件时自行过期，不会长期挡住真实改动。
 */
export class SelfLocalOperations {
  private readonly operations = new Map<number, {
    paths: Set<string>;
    expiresAt: number;
  }>();
  private nextId = 1;

  constructor(private readonly ttlMs: number) {}

  /**
   * `begin` records an operation; `merged` / `not-landed` withdraw it. The
   * caller supplies `onMerged` for the one case that must still count.
   */
  apply(
    paths: string | readonly string[],
    event: "begin" | "merged" | "not-landed",
    onMerged?: (path: string) => void,
  ): void {
    if (event === "begin") {
      this.note(paths);
      return;
    }
    const single = typeof paths === "string" ? paths : paths[0];
    this.forget(single);
    if (event === "merged") onMerged?.(single);
  }

  /** 登记一次插件自己的本机操作；同一组里的拼写共享同一条认领额度。 */
  note(paths: string | readonly string[], now = Date.now()): void {
    this.prune(now);
    const set = new Set(typeof paths === "string" ? [paths] : paths);
    if (set.size === 0) return;
    this.operations.set(this.nextId++, { paths: set, expiresAt: now + this.ttlMs });
  }

  /** 撤回登记（宿主合并了未保存正文、或写入没有落地时用）。 */
  forget(path: string): void {
    for (const [id, operation] of this.operations) {
      if (operation.paths.has(path)) this.operations.delete(id);
    }
  }

  /** 一次性认领：只有插件自己的那条事件会命中，之后同路径再改照常算改动。 */
  consume(path: string, now = Date.now()): boolean {
    for (const [id, operation] of this.operations) {
      if (!operation.paths.has(path)) continue;
      this.operations.delete(id);
      return operation.expiresAt > now;
    }
    return false;
  }

  private prune(now: number): void {
    for (const [id, operation] of this.operations) {
      if (operation.expiresAt <= now) this.operations.delete(id);
    }
  }
}
