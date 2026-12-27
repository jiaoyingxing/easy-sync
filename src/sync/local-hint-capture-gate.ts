/**
 * 同步入口的本地提示落盘闸。
 *
 * Obsidian 的 delete/rename 事件回调由宿主异步触发，文件夹提示要先读状态并
 * 落盘；文件子事件的 dirty hint 却会立刻武装自动同步定时器。同步入口在这里
 * 等所有在途提示落定后再规划，避免慢 saveData 下自动轮越过尚未落盘的提示。
 * 只跟踪 Promise，不决定提示内容或重试；失败由提示回调自行记录并结束。
 */
export class LocalHintCaptureGate {
  private readonly pending = new Set<Promise<unknown>>();

  track<T>(work: Promise<T>): Promise<T> {
    this.pending.add(work);
    const remove = (): void => {
      this.pending.delete(work);
    };
    void work.then(remove, remove);
    return work;
  }

  async wait(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending]);
    }
  }
}
