import type { Stores, UserRecord } from '../auth/store.js';
import type { NotificationStore } from '../notifications/store.js';
import type { AlertStore, AwaitingRow } from './store.js';
import { LEVEL_NAMES, levelFor, type AlertLevel, type Thresholds } from './thresholds.js';

export interface AlertDeps {
  alerts: AlertStore;
  notifications: NotificationStore;
  users: Pick<Stores['users'], 'list'>;
}

export const minutesWaiting = (since: Date, now: Date) => Math.max(0, Math.floor((now.getTime() - since.getTime()) / 60000));

export function formatWait(mins: number): string {
  const h = Math.floor(mins / 60);
  return h > 0 ? `${h}h ${mins % 60}m` : `${mins}m`;
}

/**
 * Who is told, widening with urgency: level 1 the assigned employee, level 2 + managers, level 3 + admins.
 * A client nobody (active) is assigned to has no one to chase it, so managers and admins are told from level 1.
 */
export function alertRecipients(level: AlertLevel, ownerId: string | null, users: UserRecord[]): string[] {
  const active = users.filter((u) => u.isActive);
  const ids = new Set<string>();
  const owner = ownerId ? active.find((u) => u.id === ownerId) : undefined;
  if (owner) ids.add(owner.id);
  if (!owner || level >= 2) active.filter((u) => u.role === 'manager').forEach((u) => ids.add(u.id));
  if (!owner || level >= 3) active.filter((u) => u.role === 'admin').forEach((u) => ids.add(u.id));
  return [...ids];
}

/** The live list view: the level is computed from the thresholds right now. */
export function toAlert(row: AwaitingRow, t: Thresholds, now: Date) {
  const mins = minutesWaiting(row.awaitingSince, now);
  return { ...row, minutesWaiting: mins, level: levelFor(mins, t) };
}

/**
 * One pass of the alert job: for every conversation still waiting for a reply, works out the level reached and, when it
 * is higher than the level already notified, notifies the right employees ONCE for that level. Replying clears the wait,
 * so answered conversations never appear here again.
 */
export async function runAlertCheck(deps: AlertDeps, now = new Date()): Promise<{ raised: number }> {
  const thresholds = await deps.alerts.getThresholds();
  const waiting = await deps.alerts.listAwaiting();
  if (waiting.length === 0) return { raised: 0 };
  const users = await deps.users.list();
  let raised = 0;
  for (const row of waiting) {
    const mins = minutesWaiting(row.awaitingSince, now);
    const level = levelFor(mins, thresholds);
    if (level === 0 || level <= row.alertLevel) continue;
    if (!(await deps.alerts.raiseLevel(row.conversationId, level, row.awaitingSince))) continue; // someone else got there first
    raised += 1;
    const who = row.customerName ?? row.contactPhone ?? 'a customer';
    for (const userId of alertRecipients(level, row.ownerId, users)) {
      await deps.notifications.create({
        userId,
        type: 'unanswered_message',
        title: `${LEVEL_NAMES[level as 1 | 2 | 3]}: no reply to ${who} for ${formatWait(mins)}`,
        body: `${row.numberLabel}${row.ownerName ? ` · assigned to ${row.ownerName}` : ' · not assigned to anyone'}`,
        link: `conversation:${row.conversationId}`,
        // One notification per person, per unanswered message, per level: never a duplicate.
        dedupeKey: `alert:${row.conversationId}:${row.awaitingSince.getTime()}:${level}`,
      });
    }
  }
  return { raised };
}

/** A number must stay disconnected this long before anyone is told (WhatsApp drops and reconnects for a few seconds now and then). */
export const NUMBER_DOWN_GRACE_MS = 2 * 60_000;
/** Chats that started waiting longer ago than this are not announced as "new" (they are covered by the alert levels). */
const NEW_MESSAGE_WINDOW_MS = 24 * 3_600_000;

/**
 * FR-12.1 notifications:
 * - a customer's message starts waiting for a reply: tell the client's owner (managers and admins if nobody owns it), once per wait;
 * - a number has stayed disconnected: tell managers and admins, once per outage.
 */
export async function runNoticeCheck(deps: AlertDeps, now = new Date()): Promise<{ newMessages: number; numbersDown: number }> {
  const users = await deps.users.list();
  let newMessages = 0;
  let numbersDown = 0;
  for (const row of await deps.alerts.listAwaiting()) {
    if (now.getTime() - row.awaitingSince.getTime() > NEW_MESSAGE_WINDOW_MS) continue;
    const who = row.customerName ?? row.contactPhone ?? 'a customer';
    for (const userId of alertRecipients(1, row.ownerId, users)) {
      const created = await deps.notifications.create({
        userId, type: 'new_message', title: `New message from ${who}`,
        body: `${row.numberLabel}${row.ownerName ? '' : ' · not assigned to anyone'}`, link: `conversation:${row.conversationId}`,
        dedupeKey: `new:${row.conversationId}:${row.awaitingSince.getTime()}`,
      });
      if (created) newMessages += 1;
    }
  }
  for (const n of await deps.alerts.listDownNumbers()) {
    if (now.getTime() - n.since.getTime() < NUMBER_DOWN_GRACE_MS) continue;
    for (const u of users.filter((x) => x.isActive && (x.role === 'admin' || x.role === 'manager'))) {
      const created = await deps.notifications.create({
        userId: u.id, type: 'number_down', title: `WhatsApp number disconnected: ${n.label}`,
        body: 'Customers cannot be answered from this number until it is linked again.', link: 'numbers', dedupeKey: `numdown:${n.id}:${n.since.getTime()}`,
      });
      if (created) numbersDown += 1;
    }
  }
  return { newMessages, numbersDown };
}

/** Starts the background check: once straight away, then every minute. Returns a function that stops it. */
export function startAlertJob(deps: AlertDeps, log: (msg: string, err?: unknown) => void, everyMs = 60_000): () => void {
  const tick = () => runAlertCheck(deps).then(() => runNoticeCheck(deps)).catch((err) => log('Unanswered-message alert check failed', err));
  void tick();
  const timer = setInterval(tick, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
