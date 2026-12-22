import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPgIngestStore } from '../../ingest/pgIngestStore.js';
import { createPgNumberStore } from '../../numbers/pgNumberStore.js';
import { createPgOutboundStore } from '../../outbound/pgOutboundStore.js';
import type { NormalizedMessage } from '../types.js';
import { usePgAuthState } from './authState.js';
import { createPgSessionStore } from './pgSessionStore.js';

/** Real-database tests. Same rules as the other pg tests: TEST_DATABASE_URL, name must contain "test". */
const url = process.env.TEST_DATABASE_URL;
const enabled = Boolean(url) && new URL(url!).pathname.includes('test');

describe.skipIf(!enabled)('QR session storage and reply behaviour (real database)', () => {
  let pool: pg.Pool;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: url });
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE wa_auth_keys, wa_sessions, messages, conversations, customers, business_numbers CASCADE');
  });

  it('creates, updates, lists and deletes sessions', async () => {
    const s = createPgSessionStore(pool);
    const row = await s.create('Sales');
    expect(row).toMatchObject({ label: 'Sales', status: 'pairing', phone: null });
    await s.update(row.id, { status: 'connected', phone: '919800000001', lastConnectedAt: new Date() });
    expect(await s.get(row.id)).toMatchObject({ status: 'connected', phone: '919800000001' });
    expect(await s.get('not-a-uuid')).toBeNull();
    expect(await s.list()).toHaveLength(1);
    await s.delete(row.id);
    expect(await s.list()).toHaveLength(0);
  });

  it('allows a phone to be linked once, unless the earlier link was logged out', async () => {
    const s = createPgSessionStore(pool);
    const a = await s.create('A');
    const b = await s.create('B');
    await s.update(a.id, { phone: '919800000001', status: 'connected' });
    await expect(s.update(b.id, { phone: '919800000001', status: 'connected' })).rejects.toThrow();
    expect((await s.findActiveByPhone('919800000001', b.id))?.id).toBe(a.id);
    await s.update(a.id, { status: 'logged_out' });
    await s.update(b.id, { phone: '919800000001', status: 'connected' });
    expect(await s.findActiveByPhone('919800000001', b.id)).toBeNull();
  });

  it('keeps login keys encrypted, restores them, and deletes them with the session', async () => {
    const s = createPgSessionStore(pool);
    const row = await s.create('Sales');
    const key = randomBytes(32);
    const first = await usePgAuthState(s, row.id, key);
    await first.saveCreds();
    await first.state.keys.set({ 'pre-key': { '1': { public: Buffer.from([1]), private: Buffer.from([2]) } } });

    const raw = await pool.query("SELECT value FROM wa_auth_keys WHERE session_id = $1 AND type = 'creds'", [row.id]);
    expect(raw.rows[0].value.toString('utf8')).not.toContain('noiseKey');

    const again = await usePgAuthState(s, row.id, key);
    expect(again.state.creds.registrationId).toBe(first.state.creds.registrationId);
    expect(Object.keys(await again.state.keys.get('pre-key', ['1', '2']))).toEqual(['1']);
    await again.state.keys.set({ 'pre-key': { '1': null } });
    expect(Object.keys(await again.state.keys.get('pre-key', ['1']))).toEqual([]);

    await s.delete(row.id);
    expect((await pool.query('SELECT count(*)::int AS n FROM wa_auth_keys')).rows[0].n).toBe(0);
  });

  const msg = (over: Partial<NormalizedMessage> = {}): NormalizedMessage => ({
    externalId: `WA${Math.random().toString(36).slice(2, 10).toUpperCase()}`,
    businessNumberId: '919800000001',
    direction: 'inbound',
    type: 'text',
    text: 'hello',
    contact: { phone: '+919876543210', name: 'Asha' },
    timestamp: new Date(),
    source: 'live',
    businessDisplayPhone: '+919800000001',
    raw: { key: { remoteJid: '99887766@lid', fromMe: false } },
    ...over,
  });
  const unread = async () => (await pool.query('SELECT unread_count, status FROM conversations')).rows[0];

  it('stores messages for a QR number, and a reply typed on the phone clears the unread count', async () => {
    const ingest = createPgIngestStore(pool);
    const t0 = Date.now() - 60_000;
    await ingest.ingestMessage(msg({ timestamp: new Date(t0) }), 'baileys');
    await ingest.ingestMessage(msg({ timestamp: new Date(t0 + 1000) }), 'baileys');
    expect(await unread()).toEqual({ unread_count: 2, status: 'new' });
    await ingest.ingestMessage(msg({ direction: 'outbound', source: 'echo', timestamp: new Date(t0 + 5000) }), 'baileys');
    expect(await unread()).toEqual({ unread_count: 0, status: 'pending_customer' });
    expect((await pool.query("SELECT provider FROM business_numbers")).rows).toEqual([{ provider: 'baileys' }]);
  });

  it('history and late-arriving old replies never change the unread count', async () => {
    const ingest = createPgIngestStore(pool);
    const t0 = Date.now() - 60_000;
    await ingest.ingestMessage(msg({ timestamp: new Date(t0) }), 'baileys');
    await ingest.ingestMessage(msg({ direction: 'outbound', source: 'history', timestamp: new Date(t0 + 1000) }), 'baileys');
    await ingest.ingestMessage(msg({ direction: 'outbound', source: 'echo', timestamp: new Date(t0 - 5000) }), 'baileys'); // older than the last message
    expect((await unread()).unread_count).toBe(1);
  });

  it('marks a conversation read and returns the addresses needed for blue ticks', async () => {
    const ingest = createPgIngestStore(pool);
    const t0 = Date.now() - 60_000;
    await ingest.ingestMessage(msg({ externalId: 'IN000001', timestamp: new Date(t0) }), 'baileys');
    await ingest.ingestMessage(msg({ externalId: 'OUT00001', direction: 'outbound', source: 'echo', timestamp: new Date(t0 + 1000) }), 'baileys');
    await ingest.ingestMessage(msg({ externalId: 'IN000002', timestamp: new Date(t0 + 2000) }), 'baileys');
    expect((await unread()).unread_count).toBe(1);
    const convId = (await pool.query('SELECT id FROM conversations')).rows[0].id;
    const keys = await createPgOutboundStore(pool).markConversationRead!(convId);
    expect(keys.map((k) => k.externalId).sort()).toEqual(['IN000001', 'IN000002']);
    expect(keys[0]!.remoteJid).toBe('99887766@lid');
    expect((await unread()).unread_count).toBe(0);
  });

  it('keeps a renamed number name when the session reconnects', async () => {
    const numbers = createPgNumberStore(pool);
    const n = await numbers.connect({ label: 'Sales', displayPhone: '+919800000001', provider: 'baileys', providerNumberId: '919800000001' });
    await numbers.rename(n.id, 'Renamed');
    await numbers.setStatus(n.id, 'connected');
    expect((await numbers.get(n.id))?.label).toBe('Renamed');
  });
});
