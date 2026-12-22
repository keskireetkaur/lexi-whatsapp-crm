import { describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { loadConfig } from '../../config.js';
import { cookieFrom, TEST_PASSWORD } from '../../testing/helpers.js';
import { createMemoryStores } from '../../testing/memoryStores.js';
import { hashPassword } from '../auth/password.js';
import type { ConversationStore, ConversationSummary } from '../conversations/store.js';
import { MockProvider } from '../whatsapp/mockProvider.js';
import type { SendTemplateInput, SendTextInput, WhatsAppProvider } from '../whatsapp/types.js';
import type { OutboundStore, SendTarget } from './store.js';

const CONV = '11111111-1111-1111-1111-111111111111';
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000);

/** Behaves like a QR-linked number: no 24-hour rule, and it can send read receipts. */
class QrLikeProvider implements WhatsAppProvider {
  readonly name = 'baileys';
  readonly enforcesServiceWindow = false;
  private readonly inner = new MockProvider('secret-1234');
  receipts: Array<{ businessNumberId: string; keys: { externalId: string; remoteJid: string | null; to: string }[] }> = [];
  failReceipts = false;
  verifyRequest(headers: Record<string, string | string[] | undefined>, rawBody: string) {
    return this.inner.verifyRequest(headers, rawBody);
  }
  parseWebhook(payload: unknown) {
    return this.inner.parseWebhook(payload);
  }
  sendText(input: SendTextInput) {
    return this.inner.sendText(input);
  }
  sendTemplate(input: SendTemplateInput) {
    return this.inner.sendTemplate(input);
  }
  checkNumber(id: string) {
    return this.inner.checkNumber(id);
  }
  downloadMedia(id: string) {
    return this.inner.downloadMedia(id);
  }
  async markRead(input: { businessNumberId: string; keys: { externalId: string; remoteJid: string | null; to: string }[] }) {
    if (this.failReceipts) throw new Error('not connected');
    this.receipts.push(input);
  }
}

function outboundStore(target: Partial<SendTarget> = {}) {
  const sent: string[] = [];
  const readCalls: string[] = [];
  const store: OutboundStore = {
    async getSendTarget(id) {
      if (id !== CONV) return null;
      return {
        conversationId: CONV,
        customerId: 'cust-1',
        customerPhone: '+919876543210',
        providerNumberId: '919800000001',
        numberStatus: 'connected',
        lastInboundAt: hoursAgo(30),
        ...target,
      };
    },
    async createPending() {
      return { messageId: 'msg-1' };
    },
    async markSent(_id, externalId) {
      sent.push(externalId);
    },
    async markFailed() {},
    async getMessageForRetry() {
      return null;
    },
    async beginRetry() {
      return null;
    },
    async markConversationRead(id) {
      readCalls.push(id);
      return [
        { externalId: 'IN000001', remoteJid: '99887766@lid' },
        { externalId: 'IN000002', remoteJid: null },
      ];
    },
    async getSetting() {
      return null;
    },
    async setSetting() {},
  };
  return { store, sent, readCalls };
}

async function setup(provider: WhatsAppProvider, target: Partial<SendTarget> = {}, conv?: ConversationSummary) {
  const stores = createMemoryStores();
  const out = outboundStore(target);
  const conversations: ConversationStore | undefined = conv
    ? {
        async list() {
          return [conv];
        },
        async get() {
          return conv;
        },
        async messages() {
          return [];
        },
        async markRead() {
          return true;
        },
        async resolve() {
          return true;
        },
        async reopen() {
          return true;
        },
        async latestOutboundExternalId() {
          return null;
        },
      }
    : undefined;
  const config = loadConfig({ NODE_ENV: 'test', DATABASE_URL: 'postgresql://u:p@localhost:5432/db' });
  const app = buildApp(config, { stores, outbound: out.store, provider, conversations });
  await stores.users.create({ email: 'a@x.test', name: 'A', role: 'agent', passwordHash: await hashPassword(TEST_PASSWORD) });
  const cookie = cookieFrom(await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'a@x.test', password: TEST_PASSWORD } }));
  const call = (method: 'GET' | 'POST', url: string, payload?: object) => app.inject({ method, url, payload, headers: { cookie } });
  return { call, out };
}

describe('replying from a QR-linked number', () => {
  it('can reply even when the customer wrote more than 24 hours ago', async () => {
    const provider = new QrLikeProvider();
    const { call } = await setup(provider);
    const res = await call('POST', `/conversations/${CONV}/messages`, { text: 'Sorry for the delay' });
    expect(res.statusCode).toBe(201);
  });

  it('can reply even to a customer who never wrote first', async () => {
    const { call } = await setup(new QrLikeProvider(), { lastInboundAt: null });
    expect((await call('POST', `/conversations/${CONV}/messages`, { text: 'Hello!' })).statusCode).toBe(201);
  });

  it('marks the chat read and sends read receipts to the customer after replying', async () => {
    const provider = new QrLikeProvider();
    const { call, out } = await setup(provider);
    await call('POST', `/conversations/${CONV}/messages`, { text: 'hi' });
    expect(out.readCalls).toEqual([CONV]);
    expect(provider.receipts).toEqual([
      {
        businessNumberId: '919800000001',
        keys: [
          { externalId: 'IN000001', remoteJid: '99887766@lid', to: '919876543210' },
          { externalId: 'IN000002', remoteJid: null, to: '919876543210' },
        ],
      },
    ]);
  });

  it('still counts the reply as sent when read receipts fail', async () => {
    const provider = new QrLikeProvider();
    provider.failReceipts = true;
    const { call, out } = await setup(provider);
    const res = await call('POST', `/conversations/${CONV}/messages`, { text: 'hi' });
    expect(res.statusCode).toBe(201);
    expect(out.sent).toHaveLength(1);
  });

  it('keeps the 24-hour rule for providers that have it', async () => {
    const { call } = await setup(new MockProvider('secret-1234'));
    const res = await call('POST', `/conversations/${CONV}/messages`, { text: 'hi' });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('window_closed');
  });

  it('the conversation screen sees the reply window as always open', async () => {
    const conv: ConversationSummary = {
      id: CONV,
      customerId: 'c1',
      customerName: 'Asha',
      customerPhone: '+919876543210', hasAddress: true, contactPhone: '+919876543210', contactLabel: null, ownerId: null, ownerName: null, priority: 'low', priorityReason: null,
      numberId: 'n1',
      numberLabel: 'Sales',
      numberStatus: 'connected',
      status: 'open',
      unreadCount: 0,
      lastMessageAt: hoursAgo(50),
      lastInboundAt: hoursAgo(50),
      lastMessagePreview: 'Hi',
      lastMessageDirection: 'inbound',
    };
    const qr = await setup(new QrLikeProvider(), {}, conv);
    expect((await qr.call('GET', '/conversations')).json().conversations[0]).toMatchObject({ windowOpen: true, windowExpiresAt: null });
    const meta = await setup(new MockProvider('secret-1234'), {}, conv);
    expect((await meta.call('GET', '/conversations')).json().conversations[0]).toMatchObject({ windowOpen: false });
  });
});
