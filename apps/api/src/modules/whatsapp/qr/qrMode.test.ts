import { describe, expect, it } from 'vitest';
import { buildApp } from '../../../app.js';
import { loadConfig } from '../../../config.js';
import { cookieFrom, TEST_PASSWORD } from '../../../testing/helpers.js';
import { createMemoryStores } from '../../../testing/memoryStores.js';
import { hashPassword } from '../../auth/password.js';
import type { ConversationStore, ConversationSummary } from '../../conversations/store.js';
import type { OutboundStore } from '../../outbound/store.js';
import type { WhatsAppProvider } from '../types.js';
import type { ConnectionManager } from './manager.js';

const CONV = '11111111-1111-1111-1111-111111111111';
const SESSION = '22222222-2222-2222-2222-222222222222';

function fakeProvider() {
  const calls = { texts: [] as unknown[], reads: [] as any[] };
  const provider: WhatsAppProvider = {
    name: 'baileys',
    enforcesServiceWindow: false,
    verifyRequest: () => false,
    parseWebhook: () => [],
    async sendText(i) {
      calls.texts.push(i);
      return { externalId: 'WA-OUT-1' };
    },
    async sendTemplate() {
      throw new Error('no templates');
    },
    async checkNumber() {
      return { displayPhone: '+919800000001' };
    },
    async downloadMedia() {
      return { data: Buffer.from('x'), mimeType: 'image/png' };
    },
    async markRead(i) {
      calls.reads.push(i);
    },
  };
  return { provider, calls };
}

async function setup(opts: { readFails?: boolean } = {}) {
  const stores = createMemoryStores();
  const { provider, calls } = fakeProvider();
  const events: string[] = [];
  const outbound: OutboundStore = {
    async getSendTarget() {
      // The customer last wrote 3 days ago: a closed window on Meta, but fine here.
      return { conversationId: CONV, customerId: 'c', customerPhone: '+919876543210', providerNumberId: '919800000001', numberStatus: 'connected', lastInboundAt: new Date(Date.now() - 72 * 3600_000) };
    },
    async createPending() {
      return { messageId: 'm1' };
    },
    async markSent() {
      events.push('markSent');
    },
    async markFailed() {},
    async getMessageForRetry() {
      return null;
    },
    async beginRetry() {
      return null;
    },
    async markConversationRead() {
      events.push('markRead');
      if (opts.readFails) throw new Error('db down');
      return [{ externalId: 'IN1', remoteJid: '99@lid' }];
    },
    async getSetting() {
      return false;
    },
    async setSetting() {},
  };
  const summary: ConversationSummary = {
    id: CONV, customerId: 'c', customerName: 'Asha', customerPhone: '+919876543210', hasAddress: true, contactPhone: '+919876543210', contactLabel: null, ownerId: null, ownerName: null, priority: 'low', priorityReason: null, numberId: 'n', numberLabel: 'Sales', numberStatus: 'connected',
    status: 'pending_us', unreadCount: 2, lastMessageAt: new Date(), lastInboundAt: new Date(Date.now() - 72 * 3600_000), lastMessagePreview: 'Hi', lastMessageDirection: 'inbound',
  };
  const conversations: ConversationStore = {
    async list() { return [summary]; },
    async get() { return summary; },
    async messages() { return []; },
    async markRead() { return true; },
    async resolve() { return true; },
    async reopen() { return true; },
    async latestOutboundExternalId() { return null; },
  };
  const managerCalls: string[] = [];
  const manager = {
    async list() { return [{ id: SESSION, label: 'Sales', status: 'pairing', phone: null, lastError: null, lastConnectedAt: null, qrDataUrl: 'data:image/png;base64,AAAA' }]; },
    async link(label: string) { managerCalls.push(`link:${label}`); return { id: SESSION, label, status: 'pairing' }; },
    async refreshQr(id: string) { managerCalls.push(`qr:${id}`); return true; },
    async unlink(id: string) { managerCalls.push(`unlink:${id}`); return true; },
  } as unknown as ConnectionManager;

  const config = loadConfig({ NODE_ENV: 'test', DATABASE_URL: 'postgresql://u:p@localhost:5432/db' });
  const app = buildApp(config, { stores, outbound, conversations, provider, waManager: manager });
  const hash = await hashPassword(TEST_PASSWORD);
  await stores.users.create({ email: 'admin@x.test', name: 'A', role: 'admin', passwordHash: hash });
  await stores.users.create({ email: 'agent@x.test', name: 'B', role: 'agent', passwordHash: hash });
  const call = async (email: string, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) => {
    const login = await app.inject({ method: 'POST', url: '/auth/login', payload: { email, password: TEST_PASSWORD } });
    return app.inject({ method, url, payload, headers: { cookie: cookieFrom(login) } });
  };
  return { call, calls, events, managerCalls };
}

describe('QR-linked numbers: replying', () => {
  it('lets an employee reply to a chat the customer wrote in days ago (no 24-hour rule)', async () => {
    const t = await setup();
    const res = await t.call('agent@x.test', 'POST', `/conversations/${CONV}/messages`, { text: 'Hello again' });
    expect(res.statusCode).toBe(201);
    expect(t.calls.texts).toEqual([{ businessNumberId: '919800000001', to: '919876543210', text: 'Hello again' }]);
  });

  it('marks the chat read for everyone after a reply, and sends blue ticks', async () => {
    const t = await setup();
    await t.call('agent@x.test', 'POST', `/conversations/${CONV}/messages`, { text: 'Hi' });
    expect(t.events).toEqual(['markSent', 'markRead']);
    expect(t.calls.reads).toEqual([{ businessNumberId: '919800000001', keys: [{ externalId: 'IN1', remoteJid: '99@lid', to: '919876543210' }] }]);
  });

  it('still succeeds if read receipts fail', async () => {
    const t = await setup({ readFails: true });
    const res = await t.call('agent@x.test', 'POST', `/conversations/${CONV}/messages`, { text: 'Hi' });
    expect(res.statusCode).toBe(201);
  });

  it('shows the reply box as always open', async () => {
    const t = await setup();
    const res = await t.call('agent@x.test', 'GET', `/conversations/${CONV}`);
    expect(res.json().conversation).toMatchObject({ windowOpen: true, windowExpiresAt: null });
  });
});

describe('QR-linked numbers: linking screen API', () => {
  it('requires login', async () => {
    const t = await setup();
    const login = await t.call('nobody@x.test', 'GET', '/wa/sessions');
    expect(login.statusCode).toBe(401);
  });

  it('shows the QR code to admins only', async () => {
    const t = await setup();
    expect((await t.call('admin@x.test', 'GET', '/wa/sessions')).json().sessions[0].qrDataUrl).toMatch(/^data:image/);
    const agentView = (await t.call('agent@x.test', 'GET', '/wa/sessions')).json().sessions[0];
    expect(agentView.qrDataUrl).toBeNull();
    expect(agentView.status).toBe('pairing');
  });

  it('lets only admins link, refresh and unlink', async () => {
    const t = await setup();
    expect((await t.call('agent@x.test', 'POST', '/wa/sessions', { label: 'X' })).statusCode).toBe(403);
    expect((await t.call('agent@x.test', 'DELETE', `/wa/sessions/${SESSION}`)).statusCode).toBe(403);
    expect((await t.call('admin@x.test', 'POST', '/wa/sessions', { label: '  ' })).statusCode).toBe(400);
    expect((await t.call('admin@x.test', 'POST', '/wa/sessions', { label: 'Sales line' })).statusCode).toBe(201);
    expect((await t.call('admin@x.test', 'POST', `/wa/sessions/${SESSION}/qr`)).statusCode).toBe(204);
    expect((await t.call('admin@x.test', 'DELETE', `/wa/sessions/${SESSION}`)).statusCode).toBe(204);
    expect((await t.call('admin@x.test', 'DELETE', '/wa/sessions/not-a-uuid')).statusCode).toBe(400);
    expect(t.managerCalls).toEqual(['link:Sales line', `qr:${SESSION}`, `unlink:${SESSION}`]);
  });
});
