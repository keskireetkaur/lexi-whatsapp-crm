import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ASHA, ASHA_OFFICE, dbEnabled, dbUrl, makeHarness } from '../../testing/pgHarness.js';

describe.skipIf(!dbEnabled)('feature: client assignment and several WhatsApp numbers (real database)', () => {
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
  const count = async (sql: string) => Number((await pool.query(sql)).rows[0].count);

  it('a client can have several numbers; chats from any of them land on the same profile', async () => {
    const { customerId } = await h.firstContact();
    const link = await h.call('kiran', 'POST', `/customers/${customerId}/numbers`, { phone: '+91 98000 00002', label: 'Office' });
    expect(link.statusCode).toBe(201);
    expect(link.json().contacts.map((c: { phone: string }) => c.phone)).toEqual([ASHA, ASHA_OFFICE]);

    const second = await h.ingest.ingestMessage(h.msg({ contact: { phone: ASHA_OFFICE, name: 'Asha (office)' }, text: 'from my office phone' }), 'mock');
    expect(second.customerId).toBe(customerId);
    expect(second.customerCreated).toBe(false);
    expect(await count('SELECT count(*) FROM customers')).toBe(1); // no duplicate profile

    const chats = (await h.call('kiran', 'GET', `/conversations?customerId=${customerId}`)).json().conversations;
    expect(chats.map((c: { contactPhone: string }) => c.contactPhone).sort()).toEqual([ASHA, ASHA_OFFICE]);
    expect((await h.call('kiran', 'GET', `/customers/${customerId}`)).json().customer.conversations).toHaveLength(2);
  });

  it('keeps two client numbers on the SAME Lexi number as separate chats, and replies to the right phone', async () => {
    const a = await h.firstContact();
    await h.call('kiran', 'POST', `/customers/${a.customerId}/numbers`, { phone: ASHA_OFFICE });
    const b = await h.ingest.ingestMessage(h.msg({ contact: { phone: ASHA_OFFICE } }), 'mock');
    expect(b.conversationId).not.toBe(a.conversationId);
    expect((await h.call('kiran', 'POST', `/conversations/${b.conversationId}/messages`, { text: 'to office' })).statusCode).toBe(201);
    expect((await h.call('kiran', 'POST', `/conversations/${a.conversationId}/messages`, { text: 'to mobile' })).statusCode).toBe(201);
    expect(h.provider.texts.map((t) => [t.to, t.text])).toEqual([[ASHA_OFFICE.slice(1), 'to office'], [ASHA.slice(1), 'to mobile']]);
  });

  it('asks before merging a number that already has its own profile, then moves every chat across', async () => {
    const a = await h.firstContact({ businessNumberId: '919000000001' });
    const b = await h.ingest.ingestMessage(h.msg({ businessNumberId: '919000000002', contact: { phone: ASHA_OFFICE, name: 'A. Verma' } }), 'mock');
    expect(b.customerId).not.toBe(a.customerId);

    const refused = await h.call('kiran', 'POST', `/customers/${a.customerId}/numbers`, { phone: ASHA_OFFICE });
    expect([refused.statusCode, refused.json().code]).toEqual([409, 'number_in_use']);
    expect(await count('SELECT count(*) FROM customers WHERE merged_into_id IS NULL')).toBe(2); // nothing changed yet

    const merged = await h.call('kiran', 'POST', `/customers/${a.customerId}/numbers`, { phone: ASHA_OFFICE, merge: true });
    expect([merged.statusCode, merged.json().merged]).toEqual([201, { movedConversations: 1 }]);
    expect(await count('SELECT count(*) FROM customers WHERE merged_into_id IS NULL')).toBe(1);
    expect((await h.call('kiran', 'GET', `/conversations?customerId=${a.customerId}`)).json().conversations).toHaveLength(2);
    const cards = (await h.call('kiran', 'GET', '/pipeline')).json().customers;
    expect(cards).toHaveLength(1);
    expect(cards[0].contactPhones).toEqual([ASHA, ASHA_OFFICE]);
    expect((await h.ingest.ingestMessage(h.msg({ contact: { phone: ASHA_OFFICE } }), 'mock')).customerId).toBe(a.customerId);
  });

  it('rejects bad numbers, repeats, and unlinking a main number or one that has chats', async () => {
    const { customerId } = await h.firstContact();
    expect((await h.call('kiran', 'POST', `/customers/${customerId}/numbers`, { phone: 'abc' })).statusCode).toBe(400);
    expect((await h.call('kiran', 'POST', `/customers/${customerId}/numbers`, { phone: ASHA })).json().code).toBe('already_linked');
    const [main, office] = (await h.call('kiran', 'POST', `/customers/${customerId}/numbers`, { phone: ASHA_OFFICE })).json().contacts;
    expect((await h.call('kiran', 'DELETE', `/customers/${customerId}/numbers/${main.id}`)).json().code).toBe('primary');
    await h.ingest.ingestMessage(h.msg({ contact: { phone: ASHA_OFFICE } }), 'mock');
    expect((await h.call('kiran', 'DELETE', `/customers/${customerId}/numbers/${office.id}`)).json().code).toBe('has_chats');
    const spare = (await h.call('kiran', 'POST', `/customers/${customerId}/numbers`, { phone: '+919800000003' })).json().contacts[2];
    expect((await h.call('kiran', 'DELETE', `/customers/${customerId}/numbers/${spare.id}`)).statusCode).toBe(200);
  });

  it('assigns a client; the employee sees ALL its numbers and chats under "my clients"', async () => {
    const a = await h.firstContact();
    await h.call('kiran', 'POST', `/customers/${a.customerId}/numbers`, { phone: ASHA_OFFICE });
    await h.ingest.ingestMessage(h.msg({ contact: { phone: ASHA_OFFICE } }), 'mock');
    await h.ingest.ingestMessage(h.msg({ contact: { phone: '+919811111111', name: 'Someone Else' } }), 'mock');

    const assigned = await h.call('manager', 'PUT', `/customers/${a.customerId}/owner`, { userId: h.ids.kiran });
    expect(assigned.json().owner).toMatchObject({ id: h.ids.kiran, name: 'Kiran' });
    const mine = (await h.call('kiran', 'GET', '/conversations?mine=1')).json().conversations;
    expect(mine).toHaveLength(2);
    expect(mine.every((c: { ownerName: string }) => c.ownerName === 'Kiran')).toBe(true);
    expect((await h.call('priya', 'GET', '/conversations?mine=1')).json().conversations).toHaveLength(0);
    expect((await h.call('kiran', 'GET', '/pipeline?mine=1')).json().customers.map((c: { id: string }) => c.id)).toEqual([a.customerId]);
    expect((await h.call('kiran', 'GET', '/conversations')).json().conversations).toHaveLength(3); // everyone's visibility is unchanged
  });

  it('limits agents to taking an unassigned client or releasing their own', async () => {
    const { customerId } = await h.firstContact();
    const put = (who: string, userId: string | null) => h.call(who, 'PUT', `/customers/${customerId}/owner`, { userId });
    expect((await put('priya', h.ids.kiran!)).statusCode).toBe(403);
    expect((await put('priya', h.ids.priya!)).statusCode).toBe(200);
    expect((await put('kiran', h.ids.kiran!)).statusCode).toBe(403);
    expect((await put('priya', null)).statusCode).toBe(200);
    expect((await put('admin', h.ids.kiran!)).statusCode).toBe(200);
    expect((await put('admin', '00000000-0000-4000-8000-000000000000')).statusCode).toBe(422);
  });

  it('finds a client by any of its numbers', async () => {
    const { customerId } = await h.firstContact();
    await h.call('kiran', 'POST', `/customers/${customerId}/numbers`, { phone: ASHA_OFFICE });
    await h.ingest.ingestMessage(h.msg({ contact: { phone: ASHA_OFFICE } }), 'mock');
    expect((await h.call('kiran', 'GET', '/pipeline?q=9800000002')).json().customers).toHaveLength(1);
    expect((await h.call('kiran', 'GET', '/conversations?q=9800000002')).json().conversations.length).toBeGreaterThan(0);
  });
});
