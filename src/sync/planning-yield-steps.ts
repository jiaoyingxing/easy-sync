/**
 * Cooperative host-yield checkpoints for the pure planning kernels.
 *
 * Planning runs several whole-vault loops (remote hierarchy projection, folder
 * evidence, action composition). A single synchronous call over 10k entries
 * still blocks the Obsidian UI thread for tens to hundreds of milliseconds, so
 * those kernels are written as generators that emit `"stage"` between phases
 * and `"chunk"` inside long loops. Synchronous callers drain the generator with
 * no waiting (identical result and timing semantics); the executor drains the
 * async path, which yields to the host after every stage and whenever a chunk
 * checkpoint arrives more than the 8 ms budget after the previous yield.
 */

export type PlanningYieldPoint = "stage" | "chunk";

export type PlanningYieldHost = () => Promise<void>;

const YIELD_BUDGET_MS = 8;

/** Drain a planning generator without yielding (sync API compatibility). */
export function runPlanningStepsSync<T>(
  steps: Generator<PlanningYieldPoint, T, void>,
): T {
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
  }
}

/**
 * Drain a planning generator on the executor path, yielding to the host at
 * most once per 8 ms across stage and chunk checkpoints. Small vaults finish
 * inside a single turn; a long stage is bounded by the largest yield-free
 * stage (the stage itself is split with chunk checkpoints where it scales
 * with vault size).
 */
export async function runPlanningStepsAsync<T>(
  steps: Generator<PlanningYieldPoint, T, void>,
  yieldHost: PlanningYieldHost,
): Promise<T> {
  let lastYieldAt = performance.now();
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
    const now = performance.now();
    if (now - lastYieldAt >= YIELD_BUDGET_MS) {
      await yieldHost();
      lastYieldAt = performance.now();
    }
  }
}
