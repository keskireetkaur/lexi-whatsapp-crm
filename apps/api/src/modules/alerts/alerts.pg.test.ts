import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dbEnabled, dbUrl, makeHarness, minsAgo } from '../../testing/pgHarness.js';
import { createPgNotificationStore } from '../notifications/pgNotificationStore.js';
import { createPgAlertStore } from './pgAlertStore.js';
import { runAlertCheck } from './service.js';

describe.skipIf(!dbEnabled)('feature: three-level unanswered-message alerts (real database)', () => {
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
  const check = (at = new Date()) => runAlertCheck({ alerts: createPgAlertStore(pool), notifications: createPgNotificationStore(pool), users: h.stores.users }, at);
  const alertsFor = async (who: string) => ((await h.call(who, 'GET', '/notifications')).json().notifications as { type: string; title: string; readAt: string | null }[]).filter((n) => n.type === 'unanswered_message');
  const unread = async (who: string) => (await alertsFor(who)).filter((n) => !n.readAt);
  /** A client assigned to Kiran whose message arrived `ago` minutes ago. */
  async function waitingClient(ago: number) {
    const { customerId, conversationId } = await h.firstContact({ timestamp: minsAgo(ago) });
    await h.call('manager', 'PUT', `/customers/${customerId}/owner`, { userId: h.ids.kiran });
    return { customerId, conversationId };
  }

  it('does nothing before 1 hour, then raises level 1 to the assigned employee only', async () => {
    await waitingClient(59);
    expect((await check()).raised).toBe(0);
    expect(await alertsFor('kiran')).toHaveLength(0);
    await pool.query("UPDATE conversations SET awaiting_since = now() - interval '61 minutes'");
    expect((await check()).raised).toBe(1);
    const k = await alertsFor('kiran');
    expect(k).toHaveLength(1);
    expect(k[0]!.title).toMatch(/^Reminder: no reply to Asha Verma for 1h 1m/);
    expect(await alertsFor('manager')).toHaveLength(0);
    expect(await alertsFor('admin')).toHaveLength(0);
    expect(await alertsFor('priya')).toHaveLength(0); // not their client
  });

  it('escalates: level 2 adds managers, level 3 adds admins, and never repeats a level', async () => {
    const { conversationId } = await waitingClient(61);
    const wait = (m: number) => pool.query("UPDATE conversations SET awaiting_since = now() - make_interval(mins => $1) WHERE id = $2", [m, conversationId]);
    await check();
    await check();
    await check();
    expect(await alertsFor('kiran')).toHaveLength(1); // re-running does not duplicate
    await wait(181);
    expect((await check()).raised).toBe(1);
    expect((await alertsFor('manager')).map((n) => n.title.split(':')[0])).toEqual(['Urgent']);
    expect(await alertsFor('admin')).toHaveLength(0);
    await wait(481);
    await check();
    await check();
    expect((await alertsFor('admin')).map((n) => n.title.split(':')[0])).toEqual(['Critical']);
    expect((await alertsFor('kiran')).map((n) => n.title.split(':')[0]).sort()).toEqual(['Critical', 'Reminder', 'Urgent']);
    expect((await pool.query('SELECT alert_level FROM conversations WHERE id = $1', [conversationId])).rows[0].alert_level).toBe(3);
  });

  it('two concurrent checks produce one alert per person (no duplicates)', async () => {
    await waitingClient(70);
    await Promise.all([check(), check(), check()]);
    expect(await alertsFor('kiran')).toHaveLength(1);
  });

  it('a reply from the CRM stops the alerts and marks the notifications read', async () => {
    const { conversationId } = await waitingClient(200);
    await check();
    expect(await unread('kiran')).toHaveLength(1);
    expect((await h.call('kiran', 'POST', `/conversations/${conversationId}/messages`, { text: 'Sorry for the wait!' })).statusCode).toBe(201);
    const row = (await pool.query('SELECT awaiting_since, alert_level FROM conversations WHERE id = $1', [conversationId])).rows[0];
    expect(row).toMatchObject({ awaiting_since: null, alert_level: 0 });
    expect(await unread('kiran')).toHaveLength(0);
    expect(await unread('manager')).toHaveLength(0);
    expect((await check(new Date(Date.now() + 86_400_000))).raised).toBe(0); // a day later: still quiet
  });

  it('a reply typed on the phone also stops them; the customer writing again starts a fresh wait with fresh alerts', async () => {
    const { conversationId } = await waitingClient(90);
    await check();
    await h.ingest.ingestMessage(h.msg({ direction: 'outbound', text: 'on it', timestamp: minsAgo(1) }), 'mock');
    expect((await pool.query('SELECT awaiting_since FROM conversations WHERE id = $1', [conversationId])).rows[0].awaiting_since).toBeNull();
    expect(await unread('kiran')).toHaveLength(0);
    await h.ingest.ingestMessage(h.msg({ text: 'hello again?', timestamp: minsAgo(0.1) }), 'mock');
    await pool.query("UPDATE conversations SET awaiting_since = now() - interval '65 minutes' WHERE id = $1", [conversationId]);
    await check();
    expect(await unread('kiran')).toHaveLength(1); // a new level-1 alert for the new unanswered message
    expect(await alertsFor('kiran')).toHaveLength(2);
  });

  it('measures from the OLDEST unanswered message, ignores history imports, and old messages arriving late', async () => {
    const { conversationId } = await h.firstContact({ timestamp: minsAgo(120) });
    await h.ingest.ingestMessage(h.msg({ timestamp: minsAgo(10) }), 'mock'); // newer message must not reset the clock
    const waited = async () => Math.round((Date.now() - (await pool.query('SELECT awaiting_since FROM conversations WHERE id = $1', [conversationId])).rows[0].awaiting_since.getTime()) / 60000);
    expect(await waited()).toBe(120);
    await h.ingest.ingestMessage(h.msg({ source: 'history', timestamp: minsAgo(500) }), 'mock');
    await h.ingest.ingestMessage(h.msg({ timestamp: minsAgo(300) }), 'mock'); // late-arriving old message
    expect(await waited()).toBe(120);
    const hist = await h.firstContact({ source: 'history', timestamp: minsAgo(900), contact: { phone: '+919800000077', name: 'Old chat' } });
    expect((await pool.query('SELECT awaiting_since FROM conversations WHERE id = $1', [hist.conversationId])).rows[0].awaiting_since).toBeNull();
  });

  it('with nobody assigned, managers and admins are told from level 1; resolved chats are skipped', async () => {
    const { conversationId } = await h.firstContact({ timestamp: minsAgo(65) });
    await check();
    expect(await alertsFor('manager')).toHaveLength(1);
    expect(await alertsFor('admin')).toHaveLength(1);
    expect(await alertsFor('kiran')).toHaveLength(0);
    await pool.query("UPDATE conversations SET status = 'resolved', alert_level = 0 WHERE id = $1", [conversationId]);
    await pool.query("UPDATE conversations SET awaiting_since = now() - interval '600 minutes' WHERE id = $1", [conversationId]);
    expect((await check()).raised).toBe(0);
  });

  it('GET /alerts lists pending conversations, most urgent first, filterable to mine', async () => {
    const a = await waitingClient(70);
    const b = await h.firstContact({ timestamp: minsAgo(500), contact: { phone: '+919800000055', name: 'Ravi' } });
    await h.call('manager', 'PUT', `/customers/${b.customerId}/owner`, { userId: h.ids.priya });
    await h.firstContact({ timestamp: minsAgo(30), contact: { phone: '+919800000066', name: 'Fresh' } }); // under 1 hour: not an alert
    const all = (await h.call('kiran', 'GET', '/alerts')).json();
    expect(all.alerts.map((x: { level: number; customerName: string }) => [x.level, x.customerName])).toEqual([[3, 'Ravi'], [1, 'Asha Verma']]);
    expect(all.counts).toEqual({ 1: 1, 2: 0, 3: 1 });
    expect(all.levelNames).toEqual({ 1: 'Reminder', 2: 'Urgent', 3: 'Critical' });
    const mine = (await h.call('kiran', 'GET', '/alerts?mine=1')).json();
    expect(mine.alerts.map((x: { conversationId: string }) => x.conversationId)).toEqual([a.conversationId]);
  });

  it('thresholds are configurable by admins only, validated, and used by the next check', async () => {
    expect((await h.call('kiran', 'GET', '/settings/alerts')).json().thresholds).toEqual({ level1: 60, level2: 180, level3: 480 });
    expect((await h.call('manager', 'PUT', '/settings/alerts', { level1: 5, level2: 10, level3: 20 })).statusCode).toBe(403);
    expect((await h.call('admin', 'PUT', '/settings/alerts', { level1: 20, level2: 10, level3: 30 })).statusCode).toBe(400);
    await waitingClient(15);
    expect((await check()).raised).toBe(0);
    expect((await h.call('admin', 'PUT', '/settings/alerts', { level1: 10, level2: 30, level3: 60 })).statusCode).toBe(200);
    expect((await check()).raised).toBe(1);
    expect((await alertsFor('kiran'))[0]!.title).toMatch(/^Reminder/);
    expect((await pool.query("SELECT 1 FROM audit_log WHERE action = 'settings.alerts'")).rowCount).toBeGreaterThan(0);
  });
});

describe.skipIf(!dbEnabled)('FR-12.1 notifications: new message and number disconnected (real database)', () => {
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
  const notice = async (at = new Date()) => (await import('./service.js')).runNoticeCheck({ alerts: createPgAlertStore(pool), notifications: createPgNotificationStore(pool), users: h.stores.users }, at);
  const got = async (who: string, type: string) => ((await h.call(who, 'GET', '/notifications')).json().notifications as { type: string; title: string; readAt: string | null }[]).filter((n) => n.type === type);

  it('a new message tells the client\'s owner once; unassigned chats tell managers and admins', async () => {
    const mine = await h.firstContact({ timestamp: minsAgo(2), contact: { phone: '+919800000001', name: 'Asha' } });
    await h.call('manager', 'PUT', `/customers/${mine.customerId}/owner`, { userId: h.ids.kiran });
    await h.firstContact({ timestamp: minsAgo(2), contact: { phone: '+919800000002', name: 'Nobody Owns' } });
    expect((await notice()).newMessages).toBe(3); // Kiran + (manager, admin)
    expect((await notice()).newMessages).toBe(0); // no repeat
    expect((await got('kiran', 'new_message')).map((n) => n.title)).toEqual(['New message from Asha']);
    expect((await got('manager', 'new_message')).map((n) => n.title)).toEqual(['New message from Nobody Owns']);
    expect((await got('admin', 'new_message')).map((n) => n.title)).toEqual(['New message from Nobody Owns']);
    expect(await got('priya', 'new_message')).toHaveLength(0);
  });

  it('after a reply, the customer writing again is a new message; history and old chats are not announced', async () => {
    const { customerId, conversationId } = await h.firstContact({ timestamp: minsAgo(2) });
    await h.call('manager', 'PUT', `/customers/${customerId}/owner`, { userId: h.ids.kiran });
    await notice();
    await h.call('kiran', 'POST', `/conversations/${conversationId}/messages`, { text: 'hello' });
    await h.ingest.ingestMessage(h.msg({ text: 'one more thing', timestamp: new Date() }), 'mock');
    await notice();
    expect(await got('kiran', 'new_message')).toHaveLength(2);
    await h.firstContact({ timestamp: minsAgo(60 * 30), contact: { phone: '+919800000077', name: 'Old' } });
    await h.firstContact({ source: 'history', timestamp: minsAgo(3), contact: { phone: '+919800000078', name: 'Imported' } });
    expect((await notice()).newMessages).toBe(0);
  });

  it('a number that stays disconnected tells managers and admins once per outage, not for a brief blip', async () => {
    await h.firstContact({ timestamp: minsAgo(1) });
    const id = (await pool.query('SELECT id FROM business_numbers LIMIT 1')).rows[0].id;
    await pool.query("UPDATE business_numbers SET status = 'disconnected', updated_at = now() WHERE id = $1", [id]);
    expect((await notice()).numbersDown).toBe(0); // just dropped: maybe a blip
    const later = new Date(Date.now() + 3 * 60_000);
    expect((await notice(later)).numbersDown).toBe(2);
    expect((await notice(later)).numbersDown).toBe(0);
    expect((await got('admin', 'number_down'))[0]!.title).toMatch(/^WhatsApp number disconnected: /);
    expect(await got('kiran', 'number_down')).toHaveLength(0);
    await pool.query("UPDATE business_numbers SET status = 'connected', updated_at = now() WHERE id = $1", [id]);
    expect((await notice(later)).numbersDown).toBe(0);
    await pool.query("UPDATE business_numbers SET status = 'disconnected', updated_at = now() WHERE id = $1", [id]);
    expect((await notice(new Date(Date.now() + 3 * 60_000))).numbersDown).toBe(2); // a second outage is announced again
  });
});
