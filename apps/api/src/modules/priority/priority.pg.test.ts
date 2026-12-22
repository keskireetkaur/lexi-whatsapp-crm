import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dbEnabled, dbUrl, makeHarness, minsAgo } from '../../testing/pgHarness.js';
import { createPgPriorityStore } from './pgPriorityStore.js';
import { DEFAULT_RULES } from './rules.js';
import { recomputePriorities } from './service.js';

describe.skipIf(!dbEnabled)('feature: priority (real database)', () => {
  let pool: pg.Pool;
  let h: Awaited<ReturnType<typeof makeHarness>>;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: dbUrl, max: 5 });
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    h = await makeHarness(pool);
  });
  const store = () => createPgPriorityStore(pool);
  const rescore = (ids?: string[]) => recomputePriorities(store(), ids);
  const prio = async (customerId: string) => (await pool.query('SELECT priority, priority_score, priority_reason, priority_overridden FROM customers WHERE id = $1', [customerId])).rows[0];
  const stage = async (name: string) => (await pool.query('SELECT id FROM stages WHERE name = $1', [name])).rows[0].id as string;

  it('rescoring raises priority as the wait grows, shows the reason, and logs level changes', async () => {
    const { customerId, conversationId } = await h.firstContact({ timestamp: minsAgo(5) });
    await h.call('manager', 'PUT', `/customers/${customerId}/stage`, { stageId: await stage('Interested') });
    await rescore();
    expect(await prio(customerId)).toMatchObject({ priority: 'medium', priority_score: 20 }); // 20 meets the P3 cutoff
    await pool.query("UPDATE conversations SET awaiting_since = now() - interval '200 minutes' WHERE id = $1", [conversationId]);
    await rescore();
    const p = await prio(customerId);
    expect(p).toMatchObject({ priority: 'high', priority_score: 50 });
    expect(p.priority_reason).toBe('P2: Stage: Interested (+20) · Waiting over 3h for a reply (+30)');
    await pool.query("UPDATE conversations SET awaiting_since = now() - interval '500 minutes' WHERE id = $1", [conversationId]);
    await rescore();
    expect((await prio(customerId)).priority).toBe('critical');
    const hist = (await pool.query('SELECT from_priority, to_priority, actor_type FROM priority_history WHERE customer_id = $1 ORDER BY created_at', [customerId])).rows;
    expect(hist.map((r) => `${r.from_priority}>${r.to_priority}:${r.actor_type}`)).toEqual(['low>medium:system', 'medium>high:system', 'high>critical:system']);
    expect(await rescore()).toBe(0); // nothing changed, nothing written
  });

  it('a reply drops the wait part of the priority again', async () => {
    const { customerId, conversationId } = await h.firstContact({ timestamp: minsAgo(600) });
    await h.call('manager', 'PUT', `/customers/${customerId}/owner`, { userId: h.ids.kiran });
    await rescore();
    expect((await prio(customerId)).priority).toBe('critical');
    await h.call('kiran', 'POST', `/conversations/${conversationId}/messages`, { text: 'Sorry, here you go' });
    await rescore();
    expect((await prio(customerId)).priority).toBe('low');
  });

  it('overdue follow-ups raise priority immediately, and finishing them lowers it', async () => {
    const { customerId } = await h.firstContact({ timestamp: minsAgo(5) });
    await h.call('manager', 'PUT', `/customers/${customerId}/stage`, { stageId: await stage('Demo Requested') });
    await rescore();
    expect((await prio(customerId)).priority_score).toBe(30);
    const fu = (await h.call('kiran', 'POST', '/follow-ups', { customerId, description: 'call', dueAt: minsAgo(10).toISOString() })).json().followUp;
    expect(await prio(customerId)).toMatchObject({ priority: 'high', priority_score: 60 }); // recomputed by the route, no waiting for the job
    expect((await prio(customerId)).priority_reason).toContain('Follow-up overdue (+30)');
    await h.call('kiran', 'POST', `/follow-ups/${fu.id}/complete`);
    expect((await prio(customerId)).priority_score).toBe(30);
  });

  it('managers and admins can override with a reason; agents cannot; it is audited and survives rescoring', async () => {
    const { customerId } = await h.firstContact({ timestamp: minsAgo(5) });
    const put = (who: string, body: object) => h.call(who, 'PUT', `/customers/${customerId}/priority`, body);
    expect((await put('kiran', { level: 'P1', reason: 'because' })).statusCode).toBe(403);
    expect((await put('manager', { level: 'P1', reason: '' })).statusCode).toBe(400);
    expect((await put('manager', { level: 'P9', reason: 'abc' })).statusCode).toBe(400);
    const res = await put('manager', { level: 'P1', reason: 'Big account, renewing' });
    expect(res.statusCode).toBe(200);
    expect(res.json().priority).toBe('critical');
    expect(res.json().reason).toMatch(/^Set to P1 by Manager: Big account, renewing\. The rules alone say P4/);
    await rescore();
    expect((await prio(customerId))).toMatchObject({ priority: 'critical', priority_overridden: true });
    expect((await pool.query("SELECT details->>'reason' r FROM audit_log WHERE action = 'customer.priority_overridden' AND entity_id = $1", [customerId])).rows[0].r).toBe('Big account, renewing');
    const removed = await put('admin', { level: null });
    expect(removed.statusCode).toBe(200);
    expect(await prio(customerId)).toMatchObject({ priority: 'low', priority_overridden: false });
    expect((await put('manager', { level: 'P2', reason: 'x1' })).statusCode).toBe(400);
    expect((await h.call('manager', 'PUT', '/customers/11111111-1111-4111-8111-111111111111/priority', { level: 'P1', reason: 'abc' })).statusCode).toBe(404);
  });

  it('an override that expires goes back to the rules by itself, and says so in the history', async () => {
    const { customerId } = await h.firstContact({ timestamp: minsAgo(5) });
    await h.call('manager', 'PUT', `/customers/${customerId}/priority`, { level: 'P1', reason: 'for one day', expiresInHours: 24 });
    await pool.query("UPDATE customers SET priority_override_until = now() - interval '1 minute' WHERE id = $1", [customerId]);
    await rescore();
    expect(await prio(customerId)).toMatchObject({ priority: 'low', priority_overridden: false });
    const last = (await pool.query('SELECT reason FROM priority_history WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 1', [customerId])).rows[0].reason;
    expect(last).toMatch(/^Manager override expired/);
  });

  it('the queue lists chats waiting for a reply, most urgent first, and can show only mine', async () => {
    const a = await h.firstContact({ timestamp: minsAgo(70), contact: { phone: '+919800000001', name: 'Low' } });
    await h.firstContact({ timestamp: minsAgo(600), contact: { phone: '+919800000002', name: 'Urgent' } });
    const c = await h.firstContact({ timestamp: minsAgo(100), contact: { phone: '+919800000003', name: 'Boosted' } });
    await h.call('manager', 'PUT', `/customers/${c.customerId}/priority`, { level: 'P1', reason: 'VIP' });
    await h.call('manager', 'PUT', `/customers/${a.customerId}/owner`, { userId: h.ids.kiran });
    await h.ingest.ingestMessage(h.msg({ direction: 'outbound', contact: { phone: '+919800000099', name: 'Answered' }, text: 'x', timestamp: minsAgo(1) }), 'mock');
    await rescore();
    const q = (await h.call('kiran', 'GET', '/priority/queue')).json().queue as { customerName: string; label: string; rank: number; waitingMinutes: number }[];
    expect(q.map((r) => r.customerName)).toEqual(['Urgent', 'Boosted', 'Low']);
    expect(q.map((r) => r.label)).toEqual(['P1', 'P1', 'P3']);
    expect(q[0]).toMatchObject({ rank: 1 });
    expect(q[0]!.waitingMinutes).toBeGreaterThanOrEqual(599);
    expect((await h.call('kiran', 'GET', '/priority/queue?mine=1')).json().queue.map((r: { customerName: string }) => r.customerName)).toEqual(['Low']);
  });

  it('rules are configurable by admins only, validated, audited, and rescore everyone', async () => {
    const { customerId } = await h.firstContact({ timestamp: minsAgo(5) });
    await rescore();
    expect((await prio(customerId)).priority).toBe('low');
    const got = (await h.call('kiran', 'GET', '/settings/priority')).json();
    expect(got.rules).toEqual(DEFAULT_RULES);
    expect(got.stages).toContain('Interested');
    const custom = { ...DEFAULT_RULES, stageWeights: { ...DEFAULT_RULES.stageWeights, 'New Lead': 95 } };
    expect((await h.call('manager', 'PUT', '/settings/priority', custom)).statusCode).toBe(403);
    expect((await h.call('admin', 'PUT', '/settings/priority', { ...custom, cutoffs: { p1: 10, p2: 20, p3: 30 } })).statusCode).toBe(400);
    const ok = await h.call('admin', 'PUT', '/settings/priority', custom);
    expect([ok.statusCode, ok.json().rescored]).toEqual([200, 1]);
    expect((await prio(customerId)).priority).toBe('critical');
    expect((await pool.query("SELECT 1 FROM audit_log WHERE action = 'settings.priority'")).rowCount).toBeGreaterThan(0);
  });
});
