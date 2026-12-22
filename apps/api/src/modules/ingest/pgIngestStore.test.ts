import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MockProvider } from '../whatsapp/mockProvider.js';
import { buildInboundTextPayload } from '../whatsapp/samplePayloads.js';
import type { NormalizedMessage } from '../whatsapp/types.js';
import { createPgIngestStore } from './pgIngestStore.js';
import { createEventHandler } from './processor.js';

/**
 * These tests run against a REAL Postgres database, so they only run when TEST_DATABASE_URL is set.
 * That database must already be migrated, and its name must contain "test" because
 * the tests wipe the customer, conversation, message and number tables.
 * NEVER point this at your real (Neon) database.
 */
const url = process.env.TEST_DATABASE_URL;
const dbName = url ? new URL(url).pathname.replace('/', '') : '';
const enabled = Boolean(url) && dbName.includes('test');

describe.skipIf(!enabled)('pg ingest store (real database)', () => {
  let pool: pg.Pool;
  const store = () => createPgIngestStore(pool);

  const msg = (over: Partial<NormalizedMessage> & { phone?: string; bsuid?: string; name?: string } = {}): NormalizedMessage => {
    const { phone, bsuid, name, ...rest } = over;
    return {
      externalId: `wamid.${Math.random().toString(36).slice(2)}`,
      businessNumberId: 'num-A',
      direction: 'inbound',
      type: 'text',
      text: 'hello',
      timestamp: new Date('2026-01-01T10:00:00Z'),
      source: 'live',
      contact: { phone: phone ?? '+919876543210', bsuid, name },
      ...rest,
    };
  };

  const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    (await pool.query(sql, params)).rows[0] as T;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: url, max: 10 });
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE messages, conversations, customers, business_numbers CASCADE');
  });
  afterAll(async () => {
    await pool.end();
  });

  it('creates the number, customer, conversation and message from the first message', async () => {
    const r = await store().ingestMessage(msg({ name: 'Asha' }), 'mock');
    expect(r).toMatchObject({ outcome: 'stored', customerCreated: true, conversationCreated: true });
    const c = await one<{ name: string; phone: string; stage: string }>(
      'SELECT c.name, c.phone, s.name AS stage FROM customers c JOIN stages s ON s.id = c.stage_id',
    );
    expect(c).toEqual({ name: 'Asha', phone: '+919876543210', stage: 'New Lead' });
    const conv = await one<{ status: string; unread_count: number }>('SELECT status, unread_count FROM conversations');
    expect(conv).toEqual({ status: 'new', unread_count: 1 });
    expect(await store().counts()).toEqual({ businessNumbers: 1, customers: 1, conversations: 1, messages: 1 });
  });

  it('adds later messages to the same customer and conversation', async () => {
    await store().ingestMessage(msg({ timestamp: new Date('2026-01-01T10:00:00Z') }), 'mock');
    const r = await store().ingestMessage(msg({ timestamp: new Date('2026-01-01T10:05:00Z') }), 'mock');
    expect(r).toMatchObject({ customerCreated: false, conversationCreated: false });
    expect(await store().counts()).toEqual({ businessNumbers: 1, customers: 1, conversations: 1, messages: 2 });
    const conv = await one<{ unread_count: number; last_message_at: Date }>('SELECT unread_count, last_message_at FROM conversations');
    expect(conv.unread_count).toBe(2);
    expect(conv.last_message_at.toISOString()).toBe('2026-01-01T10:05:00.000Z');
  });

  it('ignores a message it has already saved (duplicate protection)', async () => {
    const m = msg({ externalId: 'wamid.SAME' });
    await store().ingestMessage(m, 'mock');
    const again = await store().ingestMessage(m, 'mock');
    expect(again.outcome).toBe('duplicate');
    expect(await store().counts()).toMatchObject({ messages: 1 });
    expect((await one<{ unread_count: number }>('SELECT unread_count FROM conversations')).unread_count).toBe(1);
  });

  it('keeps one customer but two conversations when they message two of our numbers', async () => {
    await store().ingestMessage(msg({ businessNumberId: 'num-A' }), 'mock');
    await store().ingestMessage(msg({ businessNumberId: 'num-B' }), 'mock');
    expect(await store().counts()).toEqual({ businessNumbers: 2, customers: 1, conversations: 2, messages: 2 });
  });

  it('never creates two customers when the same new customer arrives at once', async () => {
    await Promise.all(
      Array.from({ length: 8 }, (_, i) => store().ingestMessage(msg({ externalId: `wamid.race${i}` }), 'mock')),
    );
    expect(await store().counts()).toMatchObject({ customers: 1, conversations: 1, messages: 8 });
    expect((await one<{ unread_count: number }>('SELECT unread_count FROM conversations')).unread_count).toBe(8);
  });

  it('recognises a customer first seen by WhatsApp user ID once their phone number appears', async () => {
    await store().ingestMessage(msg({ contact: { bsuid: 'US.123' } }), 'mock');
    const r = await store().ingestMessage(msg({ contact: { bsuid: 'US.123', phone: '+919876543210' } }), 'mock');
    expect(r.customerCreated).toBe(false);
    expect(await store().counts()).toMatchObject({ customers: 1 });
    expect(await one('SELECT phone, bsuid FROM customers')).toEqual({ phone: '+919876543210', bsuid: 'US.123' });
  });

  it('reports a conflict instead of merging two different customers', async () => {
    await store().ingestMessage(msg({ contact: { phone: '+911111111111' } }), 'mock');
    await store().ingestMessage(msg({ contact: { bsuid: 'US.999' } }), 'mock');
    const r = await store().ingestMessage(msg({ contact: { phone: '+911111111111', bsuid: 'US.999' } }), 'mock');
    expect(r.identityConflict).toBe(true);
    expect(await store().counts()).toMatchObject({ customers: 2 });
  });

  it('never overwrites a name an employee already set', async () => {
    await store().ingestMessage(msg({ name: 'Asha' }), 'mock');
    await pool.query("UPDATE customers SET name = 'Asha Verma (Verma & Co)'");
    await store().ingestMessage(msg({ name: 'ashu' }), 'mock');
    expect((await one<{ name: string }>('SELECT name FROM customers')).name).toBe('Asha Verma (Verma & Co)');
  });

  it('sets status: customer wrote -> pending_us, we replied -> pending_customer', async () => {
    await store().ingestMessage(msg({ timestamp: new Date('2026-01-01T10:00:00Z') }), 'mock');
    await store().ingestMessage(msg({ direction: 'outbound', source: 'echo', timestamp: new Date('2026-01-01T10:01:00Z') }), 'mock');
    expect((await one<{ status: string }>('SELECT status FROM conversations')).status).toBe('pending_customer');
    await store().ingestMessage(msg({ timestamp: new Date('2026-01-01T10:02:00Z') }), 'mock');
    expect((await one<{ status: string; last_inbound_at: Date }>('SELECT status, last_inbound_at FROM conversations')).status).toBe('pending_us');
  });

  it('history and late-arriving old messages do not add unread or change the status', async () => {
    await store().ingestMessage(msg({ timestamp: new Date('2026-01-02T10:00:00Z') }), 'mock'); // unread 1
    await store().ingestMessage(msg({ source: 'history', timestamp: new Date('2025-06-01T10:00:00Z') }), 'mock');
    await store().ingestMessage(msg({ direction: 'outbound', timestamp: new Date('2026-01-01T09:00:00Z') }), 'mock'); // older, late
    const conv = await one<{ status: string; unread_count: number; last_message_at: Date }>(
      'SELECT status, unread_count, last_message_at FROM conversations',
    );
    expect(conv.status).toBe('new');
    expect(conv.unread_count).toBe(1);
    expect(conv.last_message_at.toISOString()).toBe('2026-01-02T10:00:00.000Z');
    expect(await store().counts()).toMatchObject({ messages: 3 });
  });

  it('rolls everything back if the message cannot be saved', async () => {
    await expect(store().ingestMessage(msg({ type: 'bogus' as never }), 'mock')).rejects.toThrow();
    expect(await store().counts()).toEqual({ businessNumbers: 0, customers: 0, conversations: 0, messages: 0 });
  });

  describe('delivery statuses', () => {
    const status = (externalId: string, st: 'sent' | 'delivered' | 'read' | 'failed', error?: string) => ({
      externalId,
      status: st,
      timestamp: new Date('2026-01-01T11:00:00Z'),
      errorMessage: error,
    });
    const outbound = (externalId: string) =>
      store().ingestMessage(msg({ externalId, direction: 'outbound', source: 'echo' }), 'mock');
    const current = async (externalId: string) =>
      one<{ status: string; error: string | null }>('SELECT status, error FROM messages WHERE external_id = $1', [externalId]);

    it('moves our outgoing message forward: sent, delivered, read', async () => {
      await outbound('wamid.OUT1');
      expect(await store().applyStatus(status('wamid.OUT1', 'delivered'))).toBe('updated');
      expect((await current('wamid.OUT1')).status).toBe('delivered');
      expect(await store().applyStatus(status('wamid.OUT1', 'read'))).toBe('updated');
      expect((await current('wamid.OUT1')).status).toBe('read');
    });

    it('never moves backwards when updates arrive out of order', async () => {
      await outbound('wamid.OUT2');
      await store().applyStatus(status('wamid.OUT2', 'read'));
      expect(await store().applyStatus(status('wamid.OUT2', 'delivered'))).toBe('ignored');
      expect(await store().applyStatus(status('wamid.OUT2', 'sent'))).toBe('ignored');
      expect(await store().applyStatus(status('wamid.OUT2', 'failed', 'late'))).toBe('ignored');
      expect((await current('wamid.OUT2')).status).toBe('read');
    });

    it('records why a message failed', async () => {
      await outbound('wamid.OUT3');
      await store().applyStatus(status('wamid.OUT3', 'failed', 'Re-engagement message'));
      expect(await current('wamid.OUT3')).toEqual({ status: 'failed', error: 'Re-engagement message' });
    });

    it('says not_found for unknown messages and leaves customer messages alone', async () => {
      expect(await store().applyStatus(status('wamid.NOPE', 'read'))).toBe('not_found');
      await store().ingestMessage(msg({ externalId: 'wamid.IN1' }), 'mock');
      expect(await store().applyStatus(status('wamid.IN1', 'read'))).toBe('not_found');
      expect((await current('wamid.IN1')).status).toBe('received');
    });
  });

  it('keeps media details and can look them up by message id', async () => {
    await store().ingestMessage(
      msg({ type: 'document', text: 'nda.pdf', mediaId: 'media-77', mediaMimeType: 'application/pdf', mediaFilename: 'nda.pdf' }),
      'mock',
    );
    const row = await one<{ id: string }>('SELECT id FROM messages');
    expect(await store().findMedia(row.id)).toEqual({ mediaId: 'media-77', mimeType: 'application/pdf', filename: 'nda.pdf' });
    await store().ingestMessage(msg({ externalId: 'wamid.plain' }), 'mock');
    const plain = await one<{ id: string }>("SELECT id FROM messages WHERE external_id = 'wamid.plain'");
    expect(await store().findMedia(plain.id)).toBeNull();
    expect(await store().findMedia('not-a-uuid')).toBeNull();
  });

  it('works end to end from a WhatsApp-shaped payload', async () => {
    const handle = createEventHandler(new MockProvider('secret-1234'), store());
    const payload = buildInboundTextPayload({ phoneNumberId: 'pn-9', displayPhone: '15551230000', waId: '919000000001', name: 'Ravi', text: 'Need a demo' });
    await handle({ id: 'e', provider: 'whatsapp', payload, attempts: 1 });
    await handle({ id: 'e', provider: 'whatsapp', payload, attempts: 2 }); // retry of the same event
    const rows = await store().listRecentMessages(10);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ body: 'Need a demo', customerName: 'Ravi', customerPhone: '+919000000001', conversationStatus: 'new', unreadCount: 1 });
    expect((await one<{ display_phone: string }>('SELECT display_phone FROM business_numbers')).display_phone).toBe('15551230000');
  });
});
