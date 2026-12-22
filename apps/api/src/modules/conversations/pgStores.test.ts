import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPgIngestStore } from '../ingest/pgIngestStore.js';
import { createPgNumberStore } from '../numbers/pgNumberStore.js';
import { createPgOutboundStore } from '../outbound/pgOutboundStore.js';
import type { NormalizedMessage } from '../whatsapp/types.js';
import { createPgConversationStore } from './pgConversationStore.js';

// Real-database tests (see pgIngestStore.test.ts for the rules).
const url = process.env.TEST_DATABASE_URL;
const enabled = Boolean(url) && new URL(url!).pathname.includes('test');

describe.skipIf(!enabled)('conversation + number stores (real database)', () => {
  let pool: pg.Pool;
  const ingest = () => createPgIngestStore(pool);
  const convs = () => createPgConversationStore(pool);
  const nums = () => createPgNumberStore(pool);

  const msg = (over: Partial<NormalizedMessage> = {}): NormalizedMessage => ({
    externalId: `wamid.${Math.random().toString(36).slice(2)}`,
    businessNumberId: 'num-A',
    direction: 'inbound',
    type: 'text',
    text: 'hello',
    timestamp: new Date(),
    source: 'live',
    contact: { phone: '+919876543210', name: 'Asha Verma' },
    ...over,
  });

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: url, max: 5 });
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE messages, conversations, customers, business_numbers CASCADE');
    await pool.query("DELETE FROM users WHERE email = 'agent@t.test'");
  });
  afterAll(async () => {
    await pool.end();
  });

  it('lists newest conversation first with the last message as a preview', async () => {
    await ingest().ingestMessage(msg({ contact: { phone: '+911111111111', name: 'Older' }, text: 'old one', timestamp: new Date('2026-01-01T10:00:00Z') }), 'mock');
    await ingest().ingestMessage(msg({ contact: { phone: '+912222222222', name: 'Newer' }, text: 'x'.repeat(200), timestamp: new Date('2026-01-02T10:00:00Z') }), 'mock');
    const list = await convs().list({ limit: 10 });
    expect(list.map((c) => c.customerName)).toEqual(['Newer', 'Older']);
    expect(list[0]!.lastMessagePreview).toHaveLength(91); // 90 chars + ellipsis
    expect(list[1]).toMatchObject({ lastMessagePreview: 'old one', lastMessageDirection: 'inbound', unreadCount: 1, status: 'new', numberStatus: 'pending' });
  });

  it('shows a media message as [image] when it has no caption', async () => {
    await ingest().ingestMessage(msg({ type: 'image', text: undefined, mediaId: 'm1' }), 'mock');
    expect((await convs().list({ limit: 10 }))[0]!.lastMessagePreview).toBe('[image]');
  });

  it('filters by number, status and search (name or phone), and treats % literally', async () => {
    await ingest().ingestMessage(msg({ businessNumberId: 'num-A' }), 'mock');
    await ingest().ingestMessage(msg({ businessNumberId: 'num-B', contact: { phone: '+913333333333', name: 'Ravi 50%' } }), 'mock');
    const numA = (await nums().list()).find((n) => n.providerNumberId === 'num-A')!;
    expect((await convs().list({ limit: 10, numberId: numA.id })).map((c) => c.customerName)).toEqual(['Asha Verma']);
    expect((await convs().list({ limit: 10, q: 'asha' })).length).toBe(1);
    expect((await convs().list({ limit: 10, q: '3333' })).map((c) => c.customerName)).toEqual(['Ravi 50%']);
    expect((await convs().list({ limit: 10, q: '50%' })).length).toBe(1);
    expect((await convs().list({ limit: 10, q: '%' })).length).toBe(1); // only the name containing a literal %
    expect((await convs().list({ limit: 10, status: 'pending_us' })).length).toBe(0);
    expect((await convs().list({ limit: 10, status: 'new' })).length).toBe(2);
  });

  it('returns a thread oldest first, limited to the latest N, with who sent each reply', async () => {
    const first = await ingest().ingestMessage(msg({ text: 'one', timestamp: new Date('2026-01-01T10:00:00Z') }), 'mock');
    await ingest().ingestMessage(msg({ text: 'two', timestamp: new Date('2026-01-01T10:01:00Z') }), 'mock');
    const user = (await pool.query("INSERT INTO users (email, name, password_hash, role) VALUES ('agent@t.test', 'Priya', 'x', 'agent') RETURNING id")).rows[0];
    const out = createPgOutboundStore(pool);
    const { messageId } = await out.createPending({ conversationId: first.conversationId, userId: user.id, body: 'three' });
    await out.markSent(messageId, 'wamid.OUT');
    const all = await convs().messages(first.conversationId, 200);
    expect(all.map((m) => m.body)).toEqual(['one', 'two', 'three']);
    expect(all[2]).toMatchObject({ direction: 'outbound', status: 'sent', sentByName: 'Priya', source: 'dashboard' });
    expect((await convs().messages(first.conversationId, 2)).map((m) => m.body)).toEqual(['two', 'three']);
    expect(await convs().latestOutboundExternalId(first.conversationId)).toBe('wamid.OUT');
  });

  it('marks read, and is safe with bad or unknown ids', async () => {
    const r = await ingest().ingestMessage(msg(), 'mock');
    expect(await convs().markRead(r.conversationId)).toBe(true);
    expect((await convs().get(r.conversationId))!.unreadCount).toBe(0);
    expect(await convs().markRead('00000000-0000-0000-0000-000000000000')).toBe(false);
    expect(await convs().markRead('nope')).toBe(false);
    expect(await convs().get('nope')).toBeNull();
    expect(await convs().messages('nope', 10)).toEqual([]);
  });

  it('resolve and reopen, and a new customer message reopens it by itself', async () => {
    const first = await ingest().ingestMessage(msg({ timestamp: new Date('2026-01-01T10:00:00Z') }), 'mock');
    const id = first.conversationId;
    const status = async () => (await convs().get(id))!.status;

    expect(await convs().resolve(id)).toBe(true);
    expect(await status()).toBe('resolved');
    expect(await convs().reopen(id)).toBe(true);
    expect(await status()).toBe('pending_us'); // the customer spoke last

    const user = (await pool.query("INSERT INTO users (email, name, password_hash, role) VALUES ('agent@t.test', 'Priya', 'x', 'agent') RETURNING id")).rows[0];
    const out = createPgOutboundStore(pool);
    const { messageId } = await out.createPending({ conversationId: id, userId: user.id, body: 'reply' });
    await out.markSent(messageId, 'wamid.R1');
    await convs().resolve(id);
    expect(await convs().reopen(id)).toBe(true);
    expect(await status()).toBe('pending_customer'); // we spoke last

    await convs().resolve(id);
    await ingest().ingestMessage(msg({ timestamp: new Date() }), 'mock');
    expect(await status()).toBe('pending_us'); // customer wrote again: reopened automatically

    expect(await convs().resolve('00000000-0000-0000-0000-000000000000')).toBe(false);
    expect(await convs().reopen('nope')).toBe(false);
  });

  it('connecting a number we already auto-added updates it instead of duplicating it', async () => {
    await ingest().ingestMessage(msg({ businessNumberId: '7794189252778687' }), 'mock'); // auto-added as "Unnamed number ..."
    const row = await nums().connect({ label: 'Sales line', displayPhone: '+1 555 179 7781', provider: 'mock', providerNumberId: '7794189252778687' });
    expect(row).toMatchObject({ label: 'Sales line', status: 'connected', conversationCount: 1 });
    expect(await nums().list()).toHaveLength(1);
    await nums().setStatus(row.id, 'disconnected');
    await nums().rename(row.id, 'Renamed');
    expect(await nums().get(row.id)).toMatchObject({ status: 'disconnected', label: 'Renamed' });
    expect(await nums().get('nope')).toBeNull();
  });

  it('hides chats of a disconnected number, and shows them again once it reconnects', async () => {
    await ingest().ingestMessage(msg({ businessNumberId: 'num-A', contact: { phone: '+911111111111', name: 'On A' } }), 'mock');
    await ingest().ingestMessage(msg({ businessNumberId: 'num-B', contact: { phone: '+912222222222', name: 'On B' } }), 'mock');
    const [a] = (await nums().list()).filter((n) => n.providerNumberId === 'num-A');
    const [chatA] = (await convs().list({ limit: 10 })).filter((c) => c.numberId === a!.id);

    await nums().setStatus(a!.id, 'disconnected');
    const visible = await convs().list({ limit: 10 });
    expect(visible.map((c) => c.customerName)).toEqual(['On B']);
    expect(await convs().list({ limit: 10, numberId: a!.id })).toEqual([]);
    expect(await convs().get(chatA!.id)).toBeNull();

    await nums().setStatus(a!.id, 'connected');
    expect(await convs().list({ limit: 10 })).toHaveLength(2);
    expect(await convs().get(chatA!.id)).not.toBeNull();
  });

  it('removes a number with its chats and messages, but keeps customers and other numbers\' chats', async () => {
    // Asha writes to both numbers; Ravi only to num-A.
    await ingest().ingestMessage(msg({ businessNumberId: 'num-A', text: 'to A' }), 'mock');
    await ingest().ingestMessage(msg({ businessNumberId: 'num-B', text: 'to B' }), 'mock');
    await ingest().ingestMessage(msg({ businessNumberId: 'num-A', contact: { phone: '+913333333333', name: 'Ravi' } }), 'mock');
    const [numA, numB] = ['num-A', 'num-B'].map((id) => nums().list().then((l) => l.find((n) => n.providerNumberId === id)!));
    const a = (await numA)!;
    const b = (await numB)!;
    expect(a.conversationCount).toBe(2);
    // a QR session pointing at the number must not block the delete either
    await pool.query("INSERT INTO wa_sessions (label, status, business_number_id) VALUES ('A line', 'logged_out', $1)", [a.id]);
    expect(Number((await pool.query('SELECT count(*) FROM customers WHERE first_contact_number_id = $1', [a.id])).rows[0].count)).toBeGreaterThan(0);

    await nums().remove(a.id);

    expect(await nums().get(a.id)).toBeNull();
    expect((await nums().list()).map((n) => n.providerNumberId)).toEqual(['num-B']);
    expect((await nums().get(b.id))!.conversationCount).toBe(1); // the chat on the other number survives
    expect(Number((await pool.query('SELECT count(*) FROM messages')).rows[0].count)).toBe(1); // only "to B" is left
    expect(Number((await pool.query('SELECT count(*) FROM customers')).rows[0].count)).toBe(2); // nobody is deleted
    expect(Number((await pool.query('SELECT count(*) FROM customers WHERE first_contact_number_id = $1', [a.id])).rows[0].count)).toBe(0);
    expect((await pool.query('SELECT business_number_id FROM wa_sessions')).rows[0].business_number_id).toBeNull();
  });
});
