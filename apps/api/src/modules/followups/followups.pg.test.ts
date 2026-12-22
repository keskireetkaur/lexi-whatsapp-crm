import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dbEnabled, dbUrl, inMins, makeHarness, minsAgo } from '../../testing/pgHarness.js';
import { createPgFollowUpStore } from './pgFollowUpStore.js';
import { createPgNotificationStore } from '../notifications/pgNotificationStore.js';
import { runFollowUpCheck } from './service.js';

describe.skipIf(!dbEnabled)('feature: follow-ups (real database)', () => {
  let pool: pg.Pool;
  let h: Awaited<ReturnType<typeof makeHarness>>;
  let customerId: string;
  let conversationId: string;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: dbUrl, max: 5 });
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    h = await makeHarness(pool);
    ({ customerId, conversationId } = await h.firstContact({ timestamp: minsAgo(5) }));
  });
  const run = (at = new Date()) => runFollowUpCheck({ followUps: createPgFollowUpStore(pool), notifications: createPgNotificationStore(pool) }, at);
  const make = async (who: string, due: Date, extra: Record<string, unknown> = {}) => {
    const res = await h.call(who, 'POST', '/follow-ups', { customerId, description: 'Call back with the quote', dueAt: due.toISOString(), ...extra });
    expect(res.statusCode).toBe(201);
    return res.json().followUp as { id: string; assigneeName: string; status: string };
  };
  const notifs = async (who: string) => ((await h.call(who, 'GET', '/notifications')).json().notifications as { type: string; title: string }[]).filter((n) => n.type === 'follow_up');

  it('creates a follow-up with a due date, reason and assignee (defaults to me), and validates input', async () => {
    const f = await make('kiran', inMins(60));
    expect(f).toMatchObject({ assigneeName: 'Kiran', status: 'pending' });
    expect((await h.call('kiran', 'POST', '/follow-ups', { customerId, description: '  ', dueAt: inMins(5) })).statusCode).toBe(400);
    expect((await h.call('kiran', 'POST', '/follow-ups', { customerId, description: 'x', dueAt: 'nonsense' })).statusCode).toBe(400);
    expect((await h.call('kiran', 'POST', '/follow-ups', { customerId: '11111111-1111-4111-8111-111111111111', description: 'x', dueAt: inMins(5) })).statusCode).toBe(404);
    await pool.query("UPDATE users SET is_active = false WHERE email = 'priya@wf.test'");
    expect((await h.call('kiran', 'POST', '/follow-ups', { customerId, description: 'x', dueAt: inMins(5), assigneeId: h.ids.priya })).statusCode).toBe(422);
    await pool.query("UPDATE users SET is_active = true WHERE email = 'priya@wf.test'");
    expect((await h.call('kiran', 'GET', '/follow-ups')).statusCode).toBe(200);
  });

  it('assigning to a colleague notifies them', async () => {
    await make('kiran', inMins(60), { assigneeId: h.ids.priya, conversationId });
    expect((await notifs('priya')).map((n) => n.title)).toEqual([expect.stringMatching(/^Kiran gave you a follow-up for Asha/)]);
    expect(await notifs('kiran')).toHaveLength(0);
  });

  it('lists overdue / today / upcoming / done, mine only, and highlights overdue with a count', async () => {
    const overdue = await make('kiran', minsAgo(120), { description: 'old' });
    await make('kiran', inMins(30), { description: 'soon' });
    await make('kiran', new Date(Date.now() + 3 * 86_400_000), { description: 'later' });
    await make('priya', minsAgo(10), { description: 'priya overdue' });
    const view = async (v: string, extra = '') => (await h.call('kiran', 'GET', `/follow-ups?view=${v}${extra}`)).json();
    expect((await view('overdue')).followUps.map((f: { description: string }) => f.description).sort()).toEqual(['old', 'priya overdue']);
    expect((await view('overdue', '&mine=1')).followUps.map((f: { description: string }) => f.description)).toEqual(['old']);
    expect((await view('upcoming')).followUps.map((f: { description: string }) => f.description)).toEqual(['later']);
    expect((await view('open')).followUps).toHaveLength(4);
    expect((await view('open', '&mine=1')).overdue).toBe(1);
    expect((await h.call('kiran', 'GET', `/follow-ups?view=open&customerId=${customerId}`)).json().followUps).toHaveLength(4);
    await h.call('kiran', 'POST', `/follow-ups/${overdue.id}/complete`);
    expect((await view('done')).followUps.map((f: { description: string }) => f.description)).toEqual(['old']);
    expect((await view('overdue', '&mine=1')).followUps).toHaveLength(0);
  });

  it('complete, snooze and reassign work once, are logged, and refuse finished ones', async () => {
    const f = await make('kiran', minsAgo(30));
    const snoozed = await h.call('priya', 'POST', `/follow-ups/${f.id}/snooze`, { minutes: 120 });
    expect(snoozed.statusCode).toBe(200);
    expect(snoozed.json().followUp.snoozedCount).toBe(1);
    expect(new Date(snoozed.json().followUp.dueAt).getTime()).toBeGreaterThan(Date.now() + 110 * 60_000);
    expect((await h.call('kiran', 'POST', `/follow-ups/${f.id}/snooze`, { until: minsAgo(5) })).statusCode).toBe(422);
    expect((await h.call('kiran', 'POST', `/follow-ups/${f.id}/snooze`, {})).statusCode).toBe(400);
    expect((await h.call('kiran', 'POST', `/follow-ups/${f.id}/reassign`, { assigneeId: h.ids.priya })).json().followUp.assigneeName).toBe('Priya');
    expect((await notifs('priya')).some((n) => /passed you a follow-up/.test(n.title))).toBe(true);
    const done = await h.call('priya', 'POST', `/follow-ups/${f.id}/complete`);
    expect(done.json().followUp).toMatchObject({ status: 'done', completedByName: 'Priya' });
    for (const [path, body] of [['complete', undefined], ['snooze', { minutes: 5 }], ['reassign', { assigneeId: h.ids.kiran }]] as const) {
      const res = await h.call('kiran', 'POST', `/follow-ups/${f.id}/${path}`, body);
      expect([res.statusCode, res.json().code]).toEqual([409, 'not_pending']);
    }
    expect((await h.call('kiran', 'POST', '/follow-ups/not-an-id/complete')).statusCode).toBe(400);
    const actions = (await pool.query("SELECT action FROM audit_log WHERE entity_id = $1 ORDER BY created_at", [f.id])).rows.map((r) => r.action);
    expect(actions).toEqual(['follow_up.created', 'follow_up.snoozed', 'follow_up.reassigned', 'follow_up.completed']);
  });

  it('reminds the assignee once when due; a snooze brings the reminder back; completed ones never remind', async () => {
    const f = await make('kiran', inMins(30));
    expect((await run()).reminded).toBe(0);
    expect((await run(inMins(31))).reminded).toBe(1);
    expect((await run(inMins(32))).reminded).toBe(0); // no duplicate
    expect((await notifs('kiran')).map((n) => n.title)).toEqual(['Follow-up overdue: Asha Verma']);
    await h.call('kiran', 'POST', `/follow-ups/${f.id}/snooze`, { minutes: 60 });
    expect((await run(inMins(31))).reminded).toBe(0);
    expect((await run(inMins(61))).reminded).toBe(1);
    expect(await notifs('kiran')).toHaveLength(2);
    await h.call('kiran', 'POST', `/follow-ups/${f.id}/complete`);
    expect((await run(inMins(999))).reminded).toBe(0);
  });
});
