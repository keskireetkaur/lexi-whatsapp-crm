import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPgAlertStore } from '../modules/alerts/pgAlertStore.js';
import { runAlertCheck } from '../modules/alerts/service.js';
import { createPgNotificationStore } from '../modules/notifications/pgNotificationStore.js';
import { dbEnabled, dbUrl, makeHarness, minsAgo } from './pgHarness.js';

/** The five features working together, the way a real day would go. */
describe.skipIf(!dbEnabled)('end to end: client with two numbers, assignment, alerts, tagging, flags, failed reply and retry', () => {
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

  it('runs the whole workflow', async () => {
    const check = (at = new Date()) => runAlertCheck({ alerts: createPgAlertStore(pool), notifications: createPgNotificationStore(pool), users: h.stores.users }, at);
    const types = async (who: string) => ((await h.call(who, 'GET', '/notifications')).json().notifications as { type: string; readAt: string | null }[]).filter((n) => !n.readAt).map((n) => n.type).sort();

    // 1. Asha writes from two different numbers: ONE client profile, both chats under it.
    const first = await h.firstContact({ timestamp: minsAgo(100), text: 'Need a quote' });
    const customerId = first.customerId;
    expect((await h.call('kiran', 'POST', `/customers/${customerId}/numbers`, { phone: '+919800000002', label: 'Office' })).statusCode).toBe(201);
    const second = await h.ingest.ingestMessage(h.msg({ contact: { phone: '+919800000002', name: 'Asha Verma' }, text: 'Writing from my office line', timestamp: minsAgo(80) }), 'mock');
    expect(second.customerId).toBe(customerId);
    expect((await pool.query("SELECT count(*)::int n FROM customers WHERE merged_into_id IS NULL")).rows[0].n).toBe(1);
    expect((await h.call('kiran', 'GET', `/conversations?customerId=${customerId}`)).json().conversations).toHaveLength(2);

    // 2. Assigned to Kiran: Kiran sees both chats under "my clients", Priya sees none.
    await h.call('manager', 'PUT', `/customers/${customerId}/owner`, { userId: h.ids.kiran });
    expect((await h.call('kiran', 'GET', '/conversations?mine=1')).json().conversations).toHaveLength(2);
    expect((await h.call('priya', 'GET', '/conversations?mine=1')).json().conversations).toHaveLength(0);
    expect(await types('kiran')).toEqual(['assignment']);

    // 3. Both chats are unanswered: Kiran gets one reminder per chat (level 1).
    await check();
    expect((await types('kiran')).filter((t) => t === 'unanswered_message')).toHaveLength(2);
    expect(await types('manager')).toEqual([]);

    // 4. Kiran flags the exact message and tags the manager; Priya is tagged on a note. Nothing reaches WhatsApp.
    const thread = (await h.call('kiran', 'GET', `/conversations/${first.conversationId}`)).json().messages as { id: string }[];
    await h.call('kiran', 'POST', `/messages/${thread[0]!.id}/flags`, { flag: 'input_needed', note: 'Pricing?', mentionUserIds: [h.ids.manager] });
    await h.call('kiran', 'POST', `/conversations/${first.conversationId}/notes`, { body: 'FYI', mentionUserIds: [h.ids.priya] });
    expect(await types('manager')).toEqual(['mention']);
    expect(await types('priya')).toEqual(['mention']);
    expect(h.provider.texts).toHaveLength(0);

    // 5. Time passes: level 2 reaches the manager, level 3 the admin.
    await pool.query("UPDATE conversations SET awaiting_since = now() - interval '200 minutes' WHERE id = $1", [first.conversationId]);
    await check();
    expect(await types('manager')).toContain('unanswered_message');
    await pool.query("UPDATE conversations SET awaiting_since = now() - interval '500 minutes' WHERE id = $1", [first.conversationId]);
    await check();
    expect(await types('admin')).toEqual(['unanswered_message']);

    // 6. The reply fails: shown as failed, history kept, alert NOT cleared. Retry delivers it once.
    h.provider.failWith = 'network down';
    const failed = await h.call('kiran', 'POST', `/conversations/${first.conversationId}/messages`, { text: 'Here is your quote' });
    expect(failed.statusCode).toBe(502);
    expect(failed.json()).toMatchObject({ canRetry: true, reason: expect.stringContaining('network down') });
    expect((await pool.query('SELECT awaiting_since FROM conversations WHERE id = $1', [first.conversationId])).rows[0].awaiting_since).not.toBeNull();
    h.provider.failWith = null;
    const retried = await h.call('kiran', 'POST', `/messages/${failed.json().messageId}/retry`);
    expect(retried.statusCode).toBe(201);
    expect((await h.call('kiran', 'POST', `/messages/${failed.json().messageId}/retry`)).statusCode).toBe(409); // a second click cannot duplicate
    expect(h.provider.texts).toHaveLength(1);
    expect((await pool.query("SELECT count(*)::int n FROM messages WHERE direction = 'outbound'")).rows[0].n).toBe(1);

    // 7. Reply sent: this chat's alerts stop and are cleared; the OTHER chat of the same client still waits.
    expect((await pool.query('SELECT awaiting_since, alert_level FROM conversations WHERE id = $1', [first.conversationId])).rows[0]).toMatchObject({ awaiting_since: null, alert_level: 0 });
    expect((await h.call('admin', 'GET', '/alerts')).json().alerts.map((a: { conversationId: string }) => a.conversationId)).not.toContain(first.conversationId);
    expect((await check(new Date(Date.now() + 3 * 86_400_000))).raised).toBe(1); // only the second chat is still waiting
    expect(h.provider.texts).toHaveLength(1); // alerts and notes never message the customer
  });
});
