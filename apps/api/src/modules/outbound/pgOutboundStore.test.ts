import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPgIngestStore } from '../ingest/pgIngestStore.js';
import type { NormalizedMessage } from '../whatsapp/types.js';
import { createPgOutboundStore } from './pgOutboundStore.js';

// Real-database tests. Only run when TEST_DATABASE_URL points at a migrated database whose name contains "test".
const url = process.env.TEST_DATABASE_URL;
const enabled = Boolean(url) && new URL(url!).pathname.includes('test');

describe.skipIf(!enabled)('pg outbound store (real database)', () => {
  let pool: pg.Pool;
  const ingest = () => createPgIngestStore(pool);
  const outbound = () => createPgOutboundStore(pool);
  const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0] as T;

  const inbound = (over: Partial<NormalizedMessage> = {}): NormalizedMessage => ({
    externalId: `wamid.${Math.random().toString(36).slice(2)}`,
    businessNumberId: 'num-A',
    direction: 'inbound',
    type: 'text',
    text: 'hello',
    timestamp: new Date(),
    source: 'live',
    contact: { phone: '+919876543210', name: 'Asha' },
    ...over,
  });

  async function setupConversation(timestamp = new Date()) {
    const r = await ingest().ingestMessage(inbound({ timestamp }), 'mock');
    const user = await one<{ id: string }>(
      "INSERT INTO users (email, name, password_hash, role) VALUES ('agent@t.test', 'Agent', 'x', 'agent') RETURNING id",
    );
    return { conversationId: r.conversationId, userId: user.id };
  }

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

  it('finds what is needed to send: phone, provider number id and the last customer message time', async () => {
    const t = new Date('2026-02-01T09:00:00Z');
    const { conversationId } = await setupConversation(t);
    const target = await outbound().getSendTarget(conversationId);
    expect(target).toMatchObject({ customerPhone: '+919876543210', providerNumberId: 'num-A', numberStatus: 'pending' });
    expect(target?.lastInboundAt?.toISOString()).toBe(t.toISOString());
    expect(await outbound().getSendTarget('00000000-0000-0000-0000-000000000000')).toBeNull();
  });

  it('saves a pending message with its sender, then marks it sent and updates the conversation', async () => {
    const { conversationId, userId } = await setupConversation();
    const { messageId } = await outbound().createPending({ conversationId, userId, body: 'Reply' });
    expect(await one('SELECT status, external_id, sent_by_user_id, source FROM messages WHERE id = $1', [messageId])).toEqual({
      status: 'pending',
      external_id: null,
      sent_by_user_id: userId,
      source: 'dashboard',
    });

    await outbound().markSent(messageId, 'wamid.OUT1');
    expect(await one('SELECT status, external_id FROM messages WHERE id = $1', [messageId])).toEqual({ status: 'sent', external_id: 'wamid.OUT1' });
    const conv = await one<{ status: string; last_outbound_at: Date | null }>('SELECT status, last_outbound_at FROM conversations');
    expect(conv.status).toBe('pending_customer');
    expect(conv.last_outbound_at).not.toBeNull();
  });

  it('a later delivery status from WhatsApp finds the message we sent', async () => {
    const { conversationId, userId } = await setupConversation();
    const { messageId } = await outbound().createPending({ conversationId, userId, body: 'Reply' });
    await outbound().markSent(messageId, 'wamid.OUT2');
    const outcome = await ingest().applyStatus({ externalId: 'wamid.OUT2', status: 'delivered', timestamp: new Date() });
    expect(outcome).toBe('updated');
  });

  it('a failed send is recorded and does not touch the conversation', async () => {
    const { conversationId, userId } = await setupConversation();
    const { messageId } = await outbound().createPending({ conversationId, userId, body: 'Reply' });
    await outbound().markFailed(messageId, 'Meta said no');
    expect(await one('SELECT status, error FROM messages WHERE id = $1', [messageId])).toEqual({ status: 'failed', error: 'Meta said no' });
    expect((await one<{ status: string }>('SELECT status FROM conversations')).status).toBe('new');
  });

  it('marking sent twice, or after a failure, changes nothing', async () => {
    const { conversationId, userId } = await setupConversation();
    const { messageId } = await outbound().createPending({ conversationId, userId, body: 'Reply' });
    await outbound().markFailed(messageId, 'boom');
    await outbound().markSent(messageId, 'wamid.LATE');
    expect((await one<{ status: string }>('SELECT status FROM messages WHERE id = $1', [messageId])).status).toBe('failed');
  });

  it('templates are off by default; settings can be switched and read back', async () => {
    expect(await outbound().getSetting('templates_enabled')).toBe(false);
    await outbound().setSetting('templates_enabled', true);
    expect(await outbound().getSetting('templates_enabled')).toBe(true);
    await outbound().setSetting('templates_enabled', false);
    expect(await outbound().getSetting('nope')).toBeNull();
  });

  it('retry: only a failed message flips back to pending, once, keeping the same row and WhatsApp id', async () => {
    const { conversationId, userId } = await setupConversation();
    const { messageId, clientRef } = await outbound().createPending({ conversationId, userId, body: 'Reply' });
    expect(clientRef).toMatch(/^3EB0[0-9A-F]{28}$/);
    expect(await outbound().beginRetry(messageId)).toBeNull(); // still pending (not stale): cannot be retried
    await outbound().markFailed(messageId, 'offline');
    const [a, b] = await Promise.all([outbound().beginRetry(messageId), outbound().beginRetry(messageId)]);
    expect([a, b].filter(Boolean)).toHaveLength(1); // two clicks, one winner
    expect(([a, b].find(Boolean) as { clientRef: string }).clientRef).toBe(clientRef); // never got an id: same one re-sent
    expect(await one('SELECT status, attempts, error FROM messages WHERE id = $1', [messageId])).toEqual({ status: 'pending', attempts: 2, error: null });
    await outbound().markSent(messageId, 'WA1');
    expect(await outbound().beginRetry(messageId)).toBeNull(); // sent: never again
    expect((await one<{ n: string }>("SELECT count(*) AS n FROM messages WHERE direction = 'outbound'")).n).toBe('1');
  });

  it('retry: an interrupted send (pending for over 2 minutes) can be retried', async () => {
    const { conversationId, userId } = await setupConversation();
    const { messageId } = await outbound().createPending({ conversationId, userId, body: 'Reply' });
    await pool.query("UPDATE messages SET sent_at = now() - interval '5 minutes' WHERE id = $1", [messageId]);
    expect((await outbound().getMessageForRetry(messageId))?.isStalePending).toBe(true);
    expect(await outbound().beginRetry(messageId)).not.toBeNull();
  });

  it('finds the chat\'s own WhatsApp address so a customer with no phone can be replied to', async () => {
    const r = await ingest().ingestMessage(inbound({ contact: { bsuid: 'lid:555', name: 'No Phone' }, raw: { key: { remoteJid: '555@lid', id: 'X', fromMe: false } } }), 'mock');
    expect(await outbound().getSendTarget(r.conversationId)).toMatchObject({ customerPhone: null, remoteJid: '555@lid' });
  });
});
