import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dbEnabled, dbUrl, makeHarness, minsAgo } from '../../testing/pgHarness.js';
import { TypingTracker } from './typing.js';

describe('typing tracker (FR-11.7)', () => {
  it('shows others only, expires by itself, and clears when they send', () => {
    const t = new TypingTracker(8000);
    t.ping('c1', { id: 'u1', name: 'Kiran' }, 1000);
    t.ping('c1', { id: 'u2', name: 'Priya' }, 1000);
    expect(t.others('c1', 'u1', 2000)).toEqual([{ userId: 'u2', name: 'Priya' }]);
    expect(t.others('c2', 'u1', 2000)).toEqual([]);
    expect(t.others('c1', 'u1', 8999)).toEqual([{ userId: 'u2', name: 'Priya' }]);
    expect(t.others('c1', 'u1', 9001)).toEqual([]);
    t.ping('c1', { id: 'u2', name: 'Priya' }, 10000);
    t.clear('c1', 'u2');
    expect(t.others('c1', 'u1', 10001)).toEqual([]);
  });
});

describe.skipIf(!dbEnabled)('feature: ownership and conflict indicator (real database)', () => {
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

  it('the first AGENT to reply opens the customer; managers and admins never claim one; it never changes', async () => {
    const { customerId, conversationId } = await h.firstContact({ timestamp: minsAgo(30) });
    const opened = async () => (await h.call('admin', 'GET', `/customers/${customerId}`)).json().customer.openedByName;
    expect(await opened()).toBeNull();
    expect((await h.call('manager', 'POST', `/conversations/${conversationId}/messages`, { text: 'Manager here' })).statusCode).toBe(201);
    expect(await opened()).toBeNull(); // the manager's reply does not claim it
    expect((await h.call('admin', 'POST', `/conversations/${conversationId}/messages`, { text: 'Admin here' })).statusCode).toBe(201);
    expect(await opened()).toBeNull();
    await h.call('kiran', 'POST', `/conversations/${conversationId}/messages`, { text: 'Kiran replying' });
    expect(await opened()).toBe('Kiran');
    await h.call('priya', 'POST', `/conversations/${conversationId}/messages`, { text: 'Priya replying later' });
    expect(await opened()).toBe('Kiran'); // first agent stays
  });

  it('a FAILED reply does not open the customer', async () => {
    const { customerId, conversationId } = await h.firstContact({ timestamp: minsAgo(30) });
    h.provider.failWith = 'down';
    await h.call('kiran', 'POST', `/conversations/${conversationId}/messages`, { text: 'will fail' });
    expect((await h.call('admin', 'GET', `/customers/${customerId}`)).json().customer.openedByName).toBeNull();
  });

  it('opened-by is separate from the assigned owner, and reassigning keeps its history in the audit log', async () => {
    const { customerId } = await h.firstContact({ timestamp: minsAgo(30) });
    await h.call('manager', 'PUT', `/customers/${customerId}/owner`, { userId: h.ids.kiran });
    await h.call('manager', 'PUT', `/customers/${customerId}/owner`, { userId: h.ids.priya });
    const rows = (await pool.query("SELECT details FROM audit_log WHERE action = 'customer.assigned' AND entity_id = $1 ORDER BY created_at", [customerId])).rows;
    expect(rows).toHaveLength(2);
    expect((await h.call('admin', 'GET', `/customers/${customerId}`)).json().customer.openedByName).toBeNull();
  });

  it('typing: others see who is typing in the same conversation, and sending clears it', async () => {
    const { conversationId } = await h.firstContact({ timestamp: minsAgo(5) });
    expect((await h.call('priya', 'POST', `/conversations/${conversationId}/typing`)).statusCode).toBe(204);
    expect((await h.call('kiran', 'GET', `/conversations/${conversationId}/typing`)).json().typing).toEqual([{ userId: h.ids.priya, name: 'Priya' }]);
    expect((await h.call('priya', 'GET', `/conversations/${conversationId}/typing`)).json().typing).toEqual([]); // not shown to herself
    expect((await h.call('priya', 'DELETE', `/conversations/${conversationId}/typing`)).statusCode).toBe(204);
    expect((await h.call('kiran', 'GET', `/conversations/${conversationId}/typing`)).json().typing).toEqual([]);
    expect((await h.call('kiran', 'POST', '/conversations/nope/typing')).statusCode).toBe(400);
  });
});
