import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPgAlertStore } from '../alerts/pgAlertStore.js';
import { runAlertCheck } from '../alerts/service.js';
import { createPgNotificationStore } from '../notifications/pgNotificationStore.js';
import { dbEnabled, dbUrl, makeHarness, minsAgo } from '../../testing/pgHarness.js';

describe.skipIf(!dbEnabled)('removing a WhatsApp number (real database)', () => {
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
  const numberId = async (providerId: string) => (await pool.query('SELECT id FROM business_numbers WHERE provider_phone_number_id = $1', [providerId])).rows[0].id as string;
  const inbox = async () => (await h.call('manager', 'GET', '/conversations')).json().conversations as { customerName: string }[];
  const pipeline = async () => ((await h.call('manager', 'GET', '/pipeline')).json().customers as { name: string }[]).map((c) => c.name);

  async function seed() {
    // Asha only ever wrote to number A. Ravi wrote to A and B. Both are assigned and have notes, flags and alerts.
    const asha = await h.firstContact({ businessNumberId: 'A', timestamp: minsAgo(100), contact: { phone: '+919800000001', name: 'Asha' } });
    const ravi = await h.firstContact({ businessNumberId: 'A', timestamp: minsAgo(100), contact: { phone: '+919800000055', name: 'Ravi' } });
    await h.ingest.ingestMessage(h.msg({ businessNumberId: 'B', timestamp: minsAgo(90), contact: { phone: '+919800000055', name: 'Ravi' } }), 'mock');
    for (const c of [asha, ravi]) {
      await h.call('manager', 'PUT', `/customers/${c.customerId}/owner`, { userId: h.ids.kiran });
      await h.call('kiran', 'POST', `/conversations/${c.conversationId}/notes`, { body: 'note', mentionUserIds: [h.ids.priya] });
      const m = (await pool.query('SELECT id FROM messages WHERE conversation_id = $1 LIMIT 1', [c.conversationId])).rows[0].id;
      await h.call('kiran', 'POST', `/messages/${m}/flags`, { flag: 'attention' });
      await pool.query("INSERT INTO follow_ups (customer_id, conversation_id, due_at, created_by_id) VALUES ($1, $2, now() + interval '1 day', $3)", [c.customerId, c.conversationId, h.ids.kiran]).catch(() => undefined);
    }
    await runAlertCheck({ alerts: createPgAlertStore(pool), notifications: createPgNotificationStore(pool), users: h.stores.users });
    return { asha, ravi };
  }

  it('removes the number, its chats, its alerts, and customers who only ever used it', async () => {
    const { asha } = await seed();
    expect((await inbox()).length).toBe(3);
    expect((await h.call('admin', 'DELETE', `/numbers/${await numberId('A')}`)).statusCode).toBe(204);

    expect((await inbox()).map((c) => c.customerName)).toEqual(['Ravi']); // only Ravi's chat on B is left
    expect(await pipeline()).toEqual(['Ravi']); // Asha is gone from the pipeline too
    const stage = (await h.call('manager', 'GET', '/pipeline')).json().stages as { customerCount: number }[];
    expect(stage.reduce((n, x) => n + x.customerCount, 0)).toBe(1); // the stage counts match what the board shows
    expect((await pool.query('SELECT count(*)::int n FROM customers WHERE id = $1', [asha.customerId])).rows[0].n).toBe(1); // hidden, not deleted
    const alerts = (await h.call('manager', 'GET', '/alerts')).json().alerts as { customerName: string }[];
    expect(alerts.map((a) => a.customerName)).toEqual(['Ravi']);
    // no notification may point at a chat that no longer exists
    const dangling = await pool.query("SELECT count(*)::int n FROM notifications WHERE link LIKE 'conversation:%' AND substr(link, 14)::uuid NOT IN (SELECT id FROM conversations)");
    expect(dangling.rows[0].n).toBe(0);
  });

  it('keeps everything about a client who still has chats on another number, and nobody is duplicated if they write again', async () => {
    const { ravi } = await seed();
    await h.call('admin', 'DELETE', `/numbers/${await numberId('A')}`);
    const card = (await h.call('manager', 'GET', `/customers/${ravi.customerId}`)).json();
    expect(card.customer ?? card).toBeTruthy();
    expect((await h.call('kiran', 'GET', '/conversations?mine=1')).json().conversations).toHaveLength(1);
    expect((await pool.query("SELECT count(*)::int n FROM internal_notes WHERE customer_id = $1", [ravi.customerId])).rows[0].n).toBeGreaterThan(0);
    await h.ingest.ingestMessage(h.msg({ businessNumberId: 'B', contact: { phone: '+919800000055', name: 'Ravi' } }), 'mock');
    expect((await pool.query("SELECT count(*)::int n FROM customers WHERE phone = '+919800000055'")).rows[0].n).toBe(1);
  });

  it('removing a number nobody has chatted on works, and a second delete is a clean 404', async () => {
    await h.firstContact({ businessNumberId: 'EMPTY', contact: { phone: '+919800000077', name: 'x' } });
    await pool.query('DELETE FROM conversations');
    const id = await numberId('EMPTY');
    expect((await h.call('admin', 'DELETE', `/numbers/${id}`)).statusCode).toBe(204);
    expect((await h.call('admin', 'DELETE', `/numbers/${id}`)).statusCode).toBe(404);
    expect((await h.call('manager', 'DELETE', `/numbers/${id}`)).statusCode).toBe(403);
  });
});
