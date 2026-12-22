import { randomBytes } from 'node:crypto';
import { DisconnectReason } from '@whiskeysockets/baileys';
import { describe, expect, it } from 'vitest';
import { createMemoryIngest, createMemoryNumberStore, createMemorySessionStore } from '../../../testing/memoryWa.js';
import { ConnectionManager, type SocketLike } from './manager.js';

const flush = (ms = 15) => new Promise((r) => setTimeout(r, ms));
/** Waits until a condition is true (up to 5 seconds), so slow computers do not cause false failures. */
async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 250; i++) {
    if (await check()) return;
    await flush(20);
  }
  throw new Error('Timed out waiting for the condition');
}
const PHONE = '919800000001';
const boom = (statusCode: number) => ({ output: { statusCode } });

class FakeSocket implements SocketLike {
  listeners = new Map<string, ((arg: any) => void)[]>();
  user: SocketLike['user'] = { id: `${PHONE}:7@s.whatsapp.net` };
  sent: { jid: string; text: string; id?: string }[] = [];
  reads: unknown[] = [];
  loggedOut = false;
  ended = false;
  ev = { on: (event: string, cb: (arg: any) => void) => void this.listeners.set(event, [...(this.listeners.get(event) ?? []), cb]) };
  emit(event: string, arg: unknown) {
    for (const cb of this.listeners.get(event) ?? []) cb(arg);
  }
  async sendMessage(jid: string, content: { text: string }, options?: { messageId?: string }) {
    this.sent.push({ jid, text: content.text, id: options?.messageId });
    return { key: { id: options?.messageId } };
  }
  async readMessages(keys: unknown[]) {
    this.reads.push(...keys);
  }
  async logout() {
    this.loggedOut = true;
  }
  end() {
    this.ended = true;
  }
}

function setup(opts: { sendGapMs?: number; reconnectBaseMs?: number; maxQrRounds?: number } = {}) {
  const sessions = createMemorySessionStore();
  const numbers = createMemoryNumberStore();
  const ingest = createMemoryIngest();
  const sockets: FakeSocket[] = [];
  const logs: string[] = [];
  const manager = new ConnectionManager({
    sessions,
    numbers,
    ingest,
    encryptionKey: randomBytes(32),
    mediaDir: '/tmp/lexi-test-media',
    makeSocket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    log: (_l, _i, msg) => logs.push(msg),
    sendGapMs: 0,
    reconnectBaseMs: 5,
    ...opts,
  });
  const latest = () => sockets[sockets.length - 1]!;
  /** Links a number and completes the pairing, like an admin scanning the QR. */
  async function linked(label = 'Sales') {
    const row = await manager.link(label);
    latest().emit('connection.update', { connection: 'open' });
    await flush();
    return row;
  }
  return { manager, sessions, numbers, ingest, sockets, latest, logs, linked };
}

const text = (id: string, over: Record<string, unknown> = {}) => ({
  key: { remoteJid: '919876543210@s.whatsapp.net', id, fromMe: false },
  message: { conversation: `msg ${id}` },
  messageTimestamp: Math.floor(Date.now() / 1000),
  pushName: 'Asha',
  ...over,
});

describe('linking a number by QR', () => {
  it('shows a QR image while waiting for the scan', async () => {
    const t = setup();
    const row = await t.manager.link('Sales line');
    t.latest().emit('connection.update', { qr: '2@fakeqrdata,abc,def' });
    await until(async () => Boolean((await t.manager.list())[0]?.qrDataUrl));
    const [s] = await t.manager.list();
    expect(s).toMatchObject({ id: row.id, label: 'Sales line', status: 'pairing', phone: null });
    expect(s!.qrDataUrl).toMatch(/^data:image\/png;base64,/);
  });

  it('becomes connected after the scan, and creates the business number', async () => {
    const t = setup();
    const row = await t.linked('Sales line');
    const [s] = await t.manager.list();
    expect(s).toMatchObject({ id: row.id, status: 'connected', phone: PHONE, qrDataUrl: null });
    expect(t.numbers.rows).toEqual([expect.objectContaining({ provider: 'baileys', providerNumberId: PHONE, displayPhone: `+${PHONE}`, label: 'Sales line', status: 'connected' })]);
  });

  it('reconnects straight away when WhatsApp asks for a restart right after the scan', async () => {
    const t = setup();
    await t.manager.link('A');
    t.latest().emit('connection.update', { connection: 'close', lastDisconnect: { error: boom(DisconnectReason.restartRequired) } });
    await flush();
    expect(t.sockets).toHaveLength(2);
  });

  it('gives up on the QR after a few unscanned rounds', async () => {
    const t = setup({ maxQrRounds: 2 });
    await t.manager.link('A');
    for (let i = 0; i < 2; i++) {
      t.latest().emit('connection.update', { qr: `2@qr${i}` });
      await until(async () => (await t.sessions.list())[0]?.status === 'pairing');
      await flush(150); // let the QR image finish drawing before the connection closes
      t.latest().emit('connection.update', { connection: 'close', lastDisconnect: { error: boom(DisconnectReason.timedOut) } });
      await flush();
    }
    expect((await t.manager.list())[0]!.status).toBe('qr_expired');
    expect(t.sockets).toHaveLength(2);
  });

  it('does not retry forever when WhatsApp cannot be reached at all', async () => {
    const t = setup({ reconnectBaseMs: 1 });
    await t.manager.link('A');
    for (let i = 0; i < 12; i++) {
      t.latest().emit('connection.update', { connection: 'close', lastDisconnect: { error: boom(DisconnectReason.connectionClosed) } });
      await flush(80);
    }
    const [s] = await t.manager.list();
    expect(s).toMatchObject({ status: 'qr_expired', lastError: expect.stringContaining('Could not reach WhatsApp') });
    expect(t.sockets.length).toBeLessThanOrEqual(8);
  });

  it('refuses to link the same phone twice', async () => {
    const t = setup();
    await t.linked('First');
    await t.manager.link('Second');
    const second = t.latest();
    second.emit('connection.update', { connection: 'open' });
    await flush();
    const rows = await t.manager.list();
    expect(rows.find((r) => r.label === 'Second')).toMatchObject({ status: 'logged_out', lastError: expect.stringContaining('already linked') });
    expect(second.loggedOut).toBe(true);
    expect(rows.find((r) => r.label === 'First')!.status).toBe('connected');
  });
});

describe('chat history right after linking', () => {
  it('keeps history that arrives while the link is still being finished', async () => {
    const t = setup();
    await t.manager.link('Sales');
    const sock = t.latest();
    // WhatsApp sends history immediately after the connection opens, without waiting for us.
    sock.emit('connection.update', { connection: 'open' });
    sock.emit('messaging-history.set', { messages: [text('EARLY001', { messageTimestamp: 1_700_000_100 }), text('EARLY002', { messageTimestamp: 1_700_000_200 })], isLatest: true });
    await until(() => t.ingest.messages.length === 2);
    expect(t.ingest.messages.map((m) => [m.externalId, m.source])).toEqual([['EARLY001', 'history'], ['EARLY002', 'history']]);
  });
});

describe('staying connected', () => {
  it('retries with a pause after a network drop, and marks the number back as connected', async () => {
    const t = setup();
    await t.linked();
    t.latest().emit('connection.update', { connection: 'close', lastDisconnect: { error: boom(DisconnectReason.connectionLost) } });
    await flush(2);
    expect(t.numbers.rows[0]!.status).toBe('disconnected');
    expect((await t.manager.list())[0]!.status).toBe('reconnecting');
    await flush(30);
    expect(t.sockets).toHaveLength(2);
    t.latest().emit('connection.update', { connection: 'open' });
    await flush();
    expect(t.numbers.rows[0]!.status).toBe('connected');
    expect((await t.manager.list())[0]!.status).toBe('connected');
  });

  it('does not reconnect after being unlinked from the phone, and wipes the saved login', async () => {
    const t = setup();
    const row = await t.linked();
    t.latest().emit('connection.update', { connection: 'close', lastDisconnect: { error: boom(DisconnectReason.loggedOut) } });
    await flush(30);
    expect(t.sockets).toHaveLength(1);
    expect(await t.sessions.get(row.id)).toMatchObject({ status: 'logged_out' });
    expect([...t.sessions.keys.keys()].filter((k) => k.startsWith(row.id))).toHaveLength(0);
    expect(t.numbers.rows[0]!.status).toBe('disconnected');
  });

  it('does not fight another connection that replaced it', async () => {
    const t = setup();
    await t.linked();
    t.latest().emit('connection.update', { connection: 'close', lastDisconnect: { error: boom(DisconnectReason.connectionReplaced) } });
    await flush(30);
    expect(t.sockets).toHaveLength(1);
    expect((await t.manager.list())[0]!.status).toBe('disconnected');
  });

  it('restores linked numbers on server start, and marks half-finished links as expired', async () => {
    const t = setup();
    const done = await t.linked('Done');
    await t.sessions.create('Never scanned');
    const t2 = { ...t };
    const manager2 = new ConnectionManager({
      sessions: t.sessions, numbers: t.numbers, ingest: t.ingest, encryptionKey: randomBytes(32), mediaDir: '/tmp/x', sendGapMs: 0,
      makeSocket: () => { const s = new FakeSocket(); t2.sockets.push(s); return s; },
    });
    await manager2.startAll();
    const rows = await t.sessions.list();
    expect(rows.find((r) => r.label === 'Never scanned')!.status).toBe('qr_expired');
    expect(rows.find((r) => r.id === done.id)!.status).toBe('connecting');
    expect(t.sockets).toHaveLength(2);
  });
});

describe('receiving', () => {
  it('saves a new customer message as live and inbound', async () => {
    const t = setup();
    await t.linked();
    t.latest().emit('messages.upsert', { type: 'notify', messages: [text('IN000001')] });
    await flush();
    expect(t.ingest.messages).toEqual([expect.objectContaining({ externalId: 'IN000001', direction: 'inbound', source: 'live', businessNumberId: PHONE, text: 'msg IN000001' })]);
  });

  it('saves a reply typed on the phone as an echo', async () => {
    const t = setup();
    await t.linked();
    t.latest().emit('messages.upsert', { type: 'notify', messages: [text('PH000001', { key: { remoteJid: '919876543210@s.whatsapp.net', id: 'PH000001', fromMe: true } })] });
    await flush();
    expect(t.ingest.messages[0]).toMatchObject({ direction: 'outbound', source: 'echo' });
  });

  it('saves old messages as history, oldest first, even when delivered newest first', async () => {
    const t = setup();
    await t.linked();
    const old = (id: string, ts: number) => text(id, { messageTimestamp: ts });
    t.latest().emit('messaging-history.set', { messages: [old('H3000003', 1_700_000_300), old('H1000001', 1_700_000_100), old('H2000002', 1_700_000_200)] });
    await flush(30);
    expect(t.ingest.messages.map((m) => m.externalId)).toEqual(['H1000001', 'H2000002', 'H3000003']);
    expect(t.ingest.messages.every((m) => m.source === 'history')).toBe(true);
  });

  it('treats an "append" message from long ago as history, but a fresh one as live', async () => {
    const t = setup();
    await t.linked();
    t.latest().emit('messages.upsert', { type: 'append', messages: [text('OLD00001', { messageTimestamp: 1_700_000_000 }), text('NEW00001')] });
    await flush();
    expect(t.ingest.messages.map((m) => [m.externalId, m.source])).toEqual([['OLD00001', 'history'], ['NEW00001', 'live']]);
  });

  it('ignores groups', async () => {
    const t = setup();
    await t.linked();
    t.latest().emit('messages.upsert', { type: 'notify', messages: [text('GRP00001', { key: { remoteJid: '1203@g.us', id: 'GRP00001', fromMe: false } })] });
    await flush();
    expect(t.ingest.messages).toHaveLength(0);
  });

  it('keeps going when one message cannot be saved', async () => {
    const t = setup();
    await t.linked();
    const original = t.ingest.ingestMessage.bind(t.ingest);
    let calls = 0;
    t.ingest.ingestMessage = async (m, p) => { if (calls++ === 0) throw new Error('db hiccup'); return original(m, p); };
    t.latest().emit('messages.upsert', { type: 'notify', messages: [text('BAD00001'), text('OK000001')] });
    await flush();
    expect(t.ingest.messages.map((m) => m.externalId)).toEqual(['OK000001']);
    expect(t.logs).toContain('could not save WhatsApp message');
  });

  it('stores delivery updates for messages we sent', async () => {
    const t = setup();
    await t.linked();
    t.latest().emit('messages.update', [
      { key: { id: 'OUT00001', fromMe: true }, update: { status: 3 } },
      { key: { id: 'OUT00001', fromMe: true }, update: { status: 4 } },
      { key: { id: 'OUT00001', fromMe: true }, update: { status: 1 } }, // pending: ignored
      { key: { id: 'IN000001', fromMe: false }, update: { status: 4 } }, // not ours: ignored
    ]);
    await flush();
    expect(t.ingest.statuses.map((s) => [s.externalId, s.status])).toEqual([['OUT00001', 'delivered'], ['OUT00001', 'read']]);
  });

  it('ignores events from a socket that has already been replaced', async () => {
    const t = setup();
    await t.linked();
    const stale = t.latest();
    stale.emit('connection.update', { connection: 'close', lastDisconnect: { error: boom(DisconnectReason.restartRequired) } });
    await flush();
    stale.emit('messages.upsert', { type: 'notify', messages: [text('STALE001')] });
    await flush();
    expect(t.ingest.messages).toHaveLength(0);
  });
});

describe('sending', () => {
  it('sends from the right number with a known message id, and does not save its own echo twice', async () => {
    const t = setup();
    await t.linked();
    const { externalId } = await t.manager.sendText(PHONE, '919876543210', 'Hi there');
    expect(t.latest().sent).toEqual([{ jid: '919876543210@s.whatsapp.net', text: 'Hi there', id: externalId }]);
    // WhatsApp echoes our own send back as an incoming event; the dashboard already saved it.
    t.latest().emit('messages.upsert', { type: 'append', messages: [text(externalId, { key: { remoteJid: '919876543210@s.whatsapp.net', id: externalId, fromMe: true } })] });
    await flush();
    expect(t.ingest.messages).toHaveLength(0);
  });

  it('sends to a full WhatsApp address (customer known only by LID) as given', async () => {
    const t = setup();
    await t.linked();
    await t.manager.sendText(PHONE, '55512345@lid', 'Hello');
    expect(t.latest().sent[0]!.jid).toBe('55512345@lid');
  });

  it('uses the caller\'s message id so a retry carries the same id; an unsafe id is replaced', async () => {
    const t = setup();
    await t.linked();
    const a = await t.manager.sendText(PHONE, '919876543210', 'x', '3EB0ABCDEF0123456789ABCDEF012345');
    const b = await t.manager.sendText(PHONE, '919876543210', 'x', '3EB0ABCDEF0123456789ABCDEF012345');
    expect([a.externalId, b.externalId]).toEqual(['3EB0ABCDEF0123456789ABCDEF012345', '3EB0ABCDEF0123456789ABCDEF012345']);
    expect((await t.manager.sendText(PHONE, '919876543210', 'y', 'bad id!')).externalId).not.toBe('bad id!');
  });

  it('refuses to send while the number is not connected', async () => {
    const t = setup();
    await t.linked();
    t.latest().emit('connection.update', { connection: 'close', lastDisconnect: { error: boom(DisconnectReason.connectionLost) } });
    await flush(2);
    await expect(t.manager.sendText(PHONE, '919876543210', 'Hi')).rejects.toThrow(/not connected/);
    await expect(t.manager.sendText('910000000000', '919876543210', 'Hi')).rejects.toThrow(/not connected/);
  });

  it('keeps a pause between messages from the same number', async () => {
    const t = setup({ sendGapMs: 60 });
    await t.linked();
    const started = Date.now();
    await Promise.all([t.manager.sendText(PHONE, '919876543210', 'one'), t.manager.sendText(PHONE, '919876543210', 'two')]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(55);
    expect(t.latest().sent.map((s) => s.text)).toEqual(['one', 'two']);
  });

  it('sends read receipts, using the customer address WhatsApp originally gave', async () => {
    const t = setup();
    await t.linked();
    await t.manager.markRead(PHONE, [
      { externalId: 'IN000001', remoteJid: '99887766@lid', to: '919876543210' },
      { externalId: 'IN000002', remoteJid: null, to: '919876543210' },
    ]);
    expect(t.latest().reads).toEqual([
      { remoteJid: '99887766@lid', id: 'IN000001', fromMe: false },
      { remoteJid: '919876543210@s.whatsapp.net', id: 'IN000002', fromMe: false },
    ]);
  });
});

describe('unlinking', () => {
  it('logs the device out of WhatsApp and removes the saved login', async () => {
    const t = setup();
    const row = await t.linked();
    const sock = t.latest();
    expect(await t.manager.unlink(row.id)).toBe(true);
    expect(sock.loggedOut).toBe(true);
    expect(await t.sessions.get(row.id)).toBeNull();
    expect(t.numbers.rows[0]!.status).toBe('disconnected');
    expect(await t.manager.unlink(row.id)).toBe(false);
  });
});
