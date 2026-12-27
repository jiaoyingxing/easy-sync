/**
 * Coalesces local vault hint writes (device-local move/delete evidence owned
 * by StateManager).
 *
 * Obsidian emits one rename event for a folder and one for every descendant,
 * so a single folder rename can produce a burst of hint records. The first
 * queued job enqueues one commit immediately, so later state commits cannot
 * overtake the hint; every job that arrives before that commit's mutator runs
 * joins the same batch. Jobs run in arrival order against the data produced
 * by the previous job (chained renames still see their predecessor) and every
 * caller resolves only after the commit that contains it succeeds.
 */
interface HintWriteOutcome<TData, TResult> {
  next: TData;
  result: TResult;
}

interface PendingHintJob<TData, TResult> {
  build: (current: TData) => HintWriteOutcome<TData, TResult>;
  resolve: (result: TResult) => void;
  reject: (error: unknown) => void;
}

export class LocalHintWriteBatcher<TData, TResult> {
  private readonly pending: PendingHintJob<TData, TResult>[] = [];
  private scheduled = false;

  constructor(
    private readonly commit: (build: (current: TData) => TData) => Promise<void>,
  ) {}

  queue(
    build: (current: TData) => HintWriteOutcome<TData, TResult>,
  ): Promise<TResult> {
    return new Promise<TResult>((resolve, reject) => {
      this.pending.push({ build, resolve, reject });
      if (this.scheduled) return;
      this.scheduled = true;
      let jobs: PendingHintJob<TData, TResult>[] = [];
      const outcomes: Array<{
        job: PendingHintJob<TData, TResult>;
        result: TResult;
        changed: boolean;
      }> = [];
      let commitPromise: Promise<void>;
      try {
        commitPromise = this.commit((current) => {
          jobs = this.pending.splice(0);
          this.scheduled = false;
          let next = current;
          for (const job of jobs) {
            const before = next;
            const outcome = job.build(next);
            next = outcome.next;
            outcomes.push({
              job,
              result: outcome.result,
              changed: outcome.next !== before,
            });
          }
          return next;
        });
      } catch (error) {
        this.scheduled = false;
        const failed = [...jobs, ...this.pending.splice(0)];
        for (const job of failed) job.reject(error);
        return;
      }
      void commitPromise.then(
        () => {
          for (const outcome of outcomes) outcome.job.resolve(outcome.result);
        },
        (error: unknown) => {
          const handled = new Set<PendingHintJob<TData, TResult>>();
          for (const outcome of outcomes) {
            handled.add(outcome.job);
            if (outcome.changed) outcome.job.reject(error);
            else outcome.job.resolve(outcome.result);
          }
          for (const job of jobs) {
            if (!handled.has(job)) job.reject(error);
          }
        },
      );
    });
  }
}

/** Insert or replace one hint in a remoteId-sorted list without re-sorting. */
export function insertHintSortedByRemoteId<T extends { remoteId: string }>(
  sortedHints: T[],
  next: T,
): T[] {
  let low = 0;
  let high = sortedHints.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (sortedHints[mid].remoteId.localeCompare(next.remoteId) < 0) low = mid + 1;
    else high = mid;
  }
  sortedHints.splice(low, 0, next);
  return sortedHints;
}
