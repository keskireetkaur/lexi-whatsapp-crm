import { computePriority } from './rules.js';
import type { PriorityStore } from './store.js';

/** Recomputes priority for the given customers (or everyone). Returns how many changed. */
export async function recomputePriorities(store: PriorityStore, customerIds?: string[], now = new Date()): Promise<number> {
  const rules = await store.getRules();
  let changed = 0;
  for (const row of await store.loadSignals(now, customerIds)) {
    if (await store.apply(row, computePriority(row, rules, now))) changed += 1;
  }
  return changed;
}

/** Priority depends on the clock (how long someone has waited), so it is re-scored every minute. */
export function startPriorityJob(store: PriorityStore, log: (msg: string, err?: unknown) => void, everyMs = 60_000): () => void {
  const tick = () => recomputePriorities(store).catch((err) => log('Priority rescoring failed', err));
  void tick();
  const timer = setInterval(tick, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
