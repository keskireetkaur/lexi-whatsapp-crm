import type { NotificationStore } from '../notifications/store.js';
import type { FollowUpStore } from './store.js';

export interface FollowUpJobDeps {
  followUps: FollowUpStore;
  notifications: NotificationStore;
}

/**
 * Reminds the assignee once when a follow-up falls due. Snoozing moves the due time, which gives a new reminder key,
 * so the reminder returns after the snooze. A follow-up nobody is assigned to is skipped (it has no one to remind).
 */
export async function runFollowUpCheck(deps: FollowUpJobDeps, now = new Date()): Promise<{ reminded: number }> {
  let reminded = 0;
  for (const f of await deps.followUps.listDue(now)) {
    if (!f.assigneeId) continue;
    const who = f.customerName ?? f.customerPhone ?? 'a customer';
    const created = await deps.notifications.create({
      userId: f.assigneeId,
      type: 'follow_up',
      title: `Follow-up overdue: ${who}`,
      body: f.description,
      link: `customer:${f.customerId}`,
      dedupeKey: `followup-due:${f.id}:${f.dueAt.getTime()}`,
    });
    if (created) reminded += 1;
  }
  return { reminded };
}

export function startFollowUpJob(deps: FollowUpJobDeps, log: (msg: string, err?: unknown) => void, everyMs = 60_000): () => void {
  const tick = () => runFollowUpCheck(deps).catch((err) => log('Follow-up reminder check failed', err));
  void tick();
  const timer = setInterval(tick, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
