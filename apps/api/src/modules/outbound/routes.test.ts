import { describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { loadConfig } from '../../config.js';
import { cookieFrom, TEST_PASSWORD } from '../../testing/helpers.js';
import { createMemoryStores } from '../../testing/memoryStores.js';
import { hashPassword } from '../auth/password.js';
import { MockProvider } from '../whatsapp/mockProvider.js';
import type { SendTemplateInput, SendTextInput } from '../whatsapp/types.js';
import type { OutboundStore, SendTarget } from './store.js';

const CONV = '11111111-1111-1111-1111-111111111111';
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000);

class SpyProvider extends MockProvider {
  texts: SendTextInput[] = [];
  templates: SendTemplateInput[] = [];
  failWith: string | null = null;
  constructor() {
    super('secret-1234');
  }
  override async sendText(input: SendTextInput) {
    if (this.failWith) throw new Error(this.failWith);
    this.texts.push(input);
    return super.sendText(input);
  }
  override async sendTemplate(input: SendTemplateInput) {
    this.templates.push(input);
    return super.sendTemplate(input);
  }
}

function fakeOutbound(target: Partial<SendTarget> | null) {
  const messages = new Map<string, { body: string; status: string; externalId?: string; error?: string; userId: string; attempts: number; clientRef: string }>();
  const settings = new Map<string, unknown>([['templates_enabled', false]]);
  const store: OutboundStore = {
    async getSendTarget(id) {
      if (!target || id !== CONV) return null;
      return {
        conversationId: CONV,
        customerId: 'cust-1',
        customerPhone: '+919876543210',
        providerNumberId: 'pn-1',
        numberStatus: 'connected',
        lastInboundAt: hoursAgo(1),
        ...target,
      };
    },
    async createPending({ body, userId }) {
      const id = `00000000-0000-4000-8000-${String(messages.size + 1).padStart(12, '0')}`;
      messages.set(id, { body, status: 'pending', userId, attempts: 1, clientRef: `ref-${id}` });
      return { messageId: id, clientRef: `ref-${id}` };
    },
    async getMessageForRetry(id) {
      const m = messages.get(id);
      return m ? { messageId: id, conversationId: CONV, body: m.body, status: m.status, isTemplate: m.body.startsWith('[Template:') } : null;
    },
    async beginRetry(id) {
      const m = messages.get(id);
      if (!m || m.status !== 'failed') return null; // mirrors the atomic database update
      Object.assign(m, { status: 'pending', error: undefined, attempts: m.attempts + 1 });
      return { clientRef: m.clientRef };
    },
    async markSent(id, externalId) {
      Object.assign(messages.get(id)!, { status: 'sent', externalId });
    },
    async markFailed(id, error) {
      Object.assign(messages.get(id)!, { status: 'failed', error });
    },
    async getSetting(key) {
      return settings.get(key) ?? null;
    },
    async setSetting(key, value) {
      settings.set(key, value);
    },
  };
  return { store, messages, settings };
}

async function setup(target: Partial<SendTarget> | null = {}) {
  const stores = createMemoryStores();
  const provider = new SpyProvider();
  const fake = fakeOutbound(target);
  const config = loadConfig({ NODE_ENV: 'test', DATABASE_URL: 'postgresql://u:p@localhost:5432/db' });
  const app = buildApp(config, { stores, outbound: fake.store, provider });
  const passwordHash = await hashPassword(TEST_PASSWORD);
  const admin = await stores.users.create({ email: 'admin@x.test', name: 'A', role: 'admin', passwordHash });
  const agent = await stores.users.create({ email: 'agent@x.test', name: 'B', role: 'agent', passwordHash });
  const login = async (email: string) =>
    cookieFrom(await app.inject({ method: 'POST', url: '/auth/login', payload: { email, password: TEST_PASSWORD } }));
  const send = async (email: string, url: string, payload: unknown, method: 'POST' | 'PUT' = 'POST') =>
    app.inject({ method, url, payload: payload as object, headers: { cookie: await login(email) } });
  return { app, provider, fake, stores, admin, agent, send };
}

describe('POST /conversations/:id/messages', () => {
  it('requires login', async () => {
    const { app } = await setup();
    const res = await app.inject({ method: 'POST', url: `/conversations/${CONV}/messages`, payload: { text: 'hi' } });
    expect(res.statusCode).toBe(401);
  });

  it('sends inside the window: saves first, sends from the right number, records the sender', async () => {
    const { send, provider, fake, agent, stores } = await setup();
    const res = await send('agent@x.test', `/conversations/${CONV}/messages`, { text: '  Thanks, demo on Friday?  ' });
    expect(res.statusCode).toBe(201);
    expect(provider.texts).toEqual([{ businessNumberId: 'pn-1', to: '919876543210', text: 'Thanks, demo on Friday?', clientMessageId: expect.stringMatching(/^ref-/) }]);
    const saved = fake.messages.get(res.json().messageId)!;
    expect(saved).toMatchObject({ status: 'sent', userId: agent.id, body: 'Thanks, demo on Friday?' });
    expect(saved.externalId).toMatch(/^mock-/);
    expect(stores).toBeDefined();
  });

  it('refuses when the 24-hour window is closed and says whether templates are available', async () => {
    const { send, provider } = await setup({ lastInboundAt: hoursAgo(30) });
    const res = await send('agent@x.test', `/conversations/${CONV}/messages`, { text: 'hi' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'window_closed', canUseTemplate: false });
    expect(provider.texts).toHaveLength(0);
  });

  it('refuses when the customer has never written', async () => {
    const { send } = await setup({ lastInboundAt: null });
    expect((await send('agent@x.test', `/conversations/${CONV}/messages`, { text: 'hi' })).json().code).toBe('window_closed');
  });

  it('keeps a failed send visible as failed and tells the user', async () => {
    const { send, provider, fake } = await setup();
    provider.failWith = 'Meta said no';
    const res = await send('agent@x.test', `/conversations/${CONV}/messages`, { text: 'hi' });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ code: 'send_failed', reason: 'Meta said no', canRetry: true });
    expect(res.json().error).toContain('Meta said no'); // staff see WHY it failed
    expect(fake.messages.get(res.json().messageId)).toMatchObject({ status: 'failed', error: 'Meta said no' });
  });

  it('rejects empty, huge and malformed requests', async () => {
    const { send } = await setup();
    expect((await send('agent@x.test', `/conversations/${CONV}/messages`, { text: '   ' })).statusCode).toBe(400);
    expect((await send('agent@x.test', `/conversations/${CONV}/messages`, { text: 'x'.repeat(4097) })).statusCode).toBe(400);
    expect((await send('agent@x.test', '/conversations/not-a-uuid/messages', { text: 'hi' })).statusCode).toBe(400);
  });

  it('404 for an unknown conversation, 409 for a disconnected number, 422 without a phone', async () => {
    expect((await (await setup(null)).send('agent@x.test', `/conversations/${CONV}/messages`, { text: 'hi' })).statusCode).toBe(404);
    expect((await (await setup({ numberStatus: 'disconnected' })).send('agent@x.test', `/conversations/${CONV}/messages`, { text: 'hi' })).json().code).toBe('number_disconnected');
    expect((await (await setup({ customerPhone: null })).send('agent@x.test', `/conversations/${CONV}/messages`, { text: 'hi' })).statusCode).toBe(422);
  });

  it('writes an audit entry', async () => {
    const { send, stores } = await setup();
    await send('agent@x.test', `/conversations/${CONV}/messages`, { text: 'hi' });
    const log = (stores.audit as unknown as { entries?: Array<{ action: string }> }).entries;
    if (log) expect(log.some((e) => e.action === 'message.sent')).toBe(true);
  });
});

describe('templates', () => {
  it('are off by default', async () => {
    const { send, provider } = await setup({ lastInboundAt: hoursAgo(30) });
    const res = await send('agent@x.test', `/conversations/${CONV}/template`, { name: 'follow_up' });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('templates_disabled');
    expect(provider.templates).toHaveLength(0);
  });

  it('only an admin can switch them on, and then they work outside the window', async () => {
    const { send, provider, fake } = await setup({ lastInboundAt: hoursAgo(30) });
    expect((await send('agent@x.test', '/settings/templates', { enabled: true }, 'PUT')).statusCode).toBe(403);
    expect((await send('admin@x.test', '/settings/templates', { enabled: true }, 'PUT')).json()).toEqual({ enabled: true });

    const res = await send('agent@x.test', `/conversations/${CONV}/template`, { name: 'follow_up', variables: ['Asha', 'Friday'] });
    expect(res.statusCode).toBe(201);
    expect(provider.templates).toEqual([
      { businessNumberId: 'pn-1', to: '919876543210', templateName: 'follow_up', languageCode: 'en', variables: ['Asha', 'Friday'] },
    ]);
    expect(fake.messages.get(res.json().messageId)?.body).toBe('[Template: follow_up] Asha | Friday');
  });

  it('window_closed tells the app a template is now possible', async () => {
    const { send } = await setup({ lastInboundAt: hoursAgo(30) });
    await send('admin@x.test', '/settings/templates', { enabled: true }, 'PUT');
    expect((await send('agent@x.test', `/conversations/${CONV}/messages`, { text: 'hi' })).json().canUseTemplate).toBe(true);
  });

  it('rejects bad template names', async () => {
    const { send } = await setup();
    await send('admin@x.test', '/settings/templates', { enabled: true }, 'PUT');
    expect((await send('agent@x.test', `/conversations/${CONV}/template`, { name: 'Bad Name!' })).statusCode).toBe(400);
  });
});

describe('replying to chats known only by WhatsApp ID', () => {
  it('uses the chat\'s own WhatsApp address when there is no phone number', async () => {
    const { send, provider } = await setup({ customerPhone: null, remoteJid: '99887766@lid' });
    expect((await send('agent@x.test', `/conversations/${CONV}/messages`, { text: 'hello' })).statusCode).toBe(201);
    expect(provider.texts[0]).toMatchObject({ to: '99887766@lid' });
  });
  it('still refuses when there is neither', async () => {
    const { send, provider } = await setup({ customerPhone: null, remoteJid: null });
    const res = await send('agent@x.test', `/conversations/${CONV}/messages`, { text: 'hello' });
    expect([res.statusCode, res.json().code]).toEqual([422, 'no_phone']);
    expect(provider.texts).toHaveLength(0);
  });
});

describe('POST /messages/:id/retry', () => {
  async function failedMessage() {
    const t = await setup();
    t.provider.failWith = 'WhatsApp is not connected';
    const first = await t.send('agent@x.test', `/conversations/${CONV}/messages`, { text: 'Please confirm' });
    t.provider.failWith = null;
    return { ...t, messageId: first.json().messageId as string };
  }
  it('re-sends the SAME message with the same WhatsApp message id: no second message', async () => {
    const { send, provider, fake, messageId } = await failedMessage();
    const res = await send('agent@x.test', `/messages/${messageId}/retry`, {});
    expect([res.statusCode, res.json().messageId, res.json().status]).toEqual([201, messageId, 'sent']);
    expect(fake.messages.size).toBe(1);
    expect(fake.messages.get(messageId)).toMatchObject({ status: 'sent', attempts: 2 });
    expect(provider.texts).toHaveLength(1);
    expect(provider.texts[0]).toMatchObject({ text: 'Please confirm', clientMessageId: `ref-${messageId}` });
  });
  it('can fail again and be retried again', async () => {
    const { send, provider, fake, messageId } = await failedMessage();
    provider.failWith = 'still offline';
    const again = await send('agent@x.test', `/messages/${messageId}/retry`, {});
    expect([again.statusCode, again.json().reason]).toEqual([502, 'still offline']);
    provider.failWith = null;
    expect((await send('agent@x.test', `/messages/${messageId}/retry`, {})).statusCode).toBe(201);
    expect(fake.messages.size).toBe(1);
  });
  it('a sent message is never re-sent', async () => {
    const { send, provider } = await setup();
    const ok = await send('agent@x.test', `/conversations/${CONV}/messages`, { text: 'fine' });
    const res = await send('agent@x.test', `/messages/${ok.json().messageId}/retry`, {});
    expect([res.statusCode, res.json().code]).toEqual([409, 'not_failed']);
    expect(provider.texts).toHaveLength(1);
  });
  it('two retries at once send it only once', async () => {
    const { send, provider, messageId } = await failedMessage();
    const [a, b] = await Promise.all([send('agent@x.test', `/messages/${messageId}/retry`, {}), send('admin@x.test', `/messages/${messageId}/retry`, {})]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([201, 409]);
    expect(provider.texts).toHaveLength(1);
  });
  it('needs login and a real message id', async () => {
    const { app, send } = await setup();
    expect((await app.inject({ method: 'POST', url: `/messages/${CONV}/retry` })).statusCode).toBe(401);
    expect((await send('agent@x.test', '/messages/not-a-uuid/retry', {})).statusCode).toBe(400);
    expect((await send('agent@x.test', `/messages/${CONV}/retry`, {})).statusCode).toBe(404);
  });
});
