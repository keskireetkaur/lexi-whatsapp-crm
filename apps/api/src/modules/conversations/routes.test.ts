import { describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { loadConfig } from '../../config.js';
import { cookieFrom, TEST_PASSWORD } from '../../testing/helpers.js';
import { createMemoryStores } from '../../testing/memoryStores.js';
import { hashPassword } from '../auth/password.js';
import type { ConversationFilter, ConversationStore, ConversationSummary } from './store.js';

const ID = '11111111-1111-1111-1111-111111111111';
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000);

const summary = (over: Partial<ConversationSummary> = {}): ConversationSummary => ({
  id: ID,
  customerId: 'c1',
  customerName: 'Asha',
  customerPhone: '+919876543210',
  hasAddress: true,
  contactPhone: '+919876543210',
  contactLabel: null,
  ownerId: null,
  ownerName: null, priority: 'low', priorityReason: null,
  numberId: 'n1',
  numberLabel: 'Sales',
  numberStatus: 'connected',
  status: 'new',
  unreadCount: 2,
  lastMessageAt: hoursAgo(1),
  lastInboundAt: hoursAgo(1),
  lastMessagePreview: 'Hi',
  lastMessageDirection: 'inbound',
  ...over,
});

async function setup(conv: ConversationSummary | null = summary()) {
  const filters: ConversationFilter[] = [];
  const read: string[] = [];
  const actions: string[] = [];
  const store: ConversationStore = {
    async list(f) {
      filters.push(f);
      return conv ? [conv] : [];
    },
    async get(id) {
      return conv && id === conv.id ? conv : null;
    },
    async messages() {
      return [];
    },
    async markRead(id) {
      read.push(id);
      return conv !== null && id === conv.id;
    },
    async resolve(id) {
      actions.push(`resolve:${id}`);
      return conv !== null && id === conv.id;
    },
    async reopen(id) {
      actions.push(`reopen:${id}`);
      return conv !== null && id === conv.id;
    },
    async latestOutboundExternalId() {
      return null;
    },
  };
  const stores = createMemoryStores();
  const config = loadConfig({ NODE_ENV: 'test', DATABASE_URL: 'postgresql://u:p@localhost:5432/db' });
  const app = buildApp(config, { stores, conversations: store });
  await stores.users.create({ email: 'a@x.test', name: 'A', role: 'agent', passwordHash: await hashPassword(TEST_PASSWORD) });
  const cookie = cookieFrom(await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'a@x.test', password: TEST_PASSWORD } }));
  const call = (method: 'GET' | 'POST', url: string, anon = false, payload?: object) =>
    app.inject({ method, url, payload, headers: anon ? {} : { cookie } });
  return { call, filters, read, actions };
}

describe('conversation routes', () => {
  it('require login', async () => {
    const { call } = await setup();
    expect((await call('GET', '/conversations', true)).statusCode).toBe(401);
    expect((await call('GET', `/conversations/${ID}`, true)).statusCode).toBe(401);
    expect((await call('POST', `/conversations/${ID}/read`, true)).statusCode).toBe(401);
  });

  it('list adds whether the 24-hour window is open', async () => {
    const { call } = await setup(summary({ lastInboundAt: hoursAgo(2) }));
    const c = (await call('GET', '/conversations')).json().conversations[0];
    expect(c).toMatchObject({ customerName: 'Asha', windowOpen: true });
    expect(new Date(c.windowExpiresAt).getTime()).toBeGreaterThan(Date.now());
    const closed = (await (await setup(summary({ lastInboundAt: hoursAgo(30) }))).call('GET', '/conversations')).json().conversations[0];
    expect(closed.windowOpen).toBe(false);
  });

  it('passes filters through and validates them', async () => {
    const { call, filters } = await setup();
    await call('GET', `/conversations?numberId=${ID}&status=pending_us&q=%20asha%20&limit=10`);
    expect(filters[0]).toEqual({ numberId: ID, status: 'pending_us', q: 'asha', limit: 10 });
    expect((await call('GET', '/conversations?status=bogus')).statusCode).toBe(400);
    expect((await call('GET', '/conversations?numberId=nope')).statusCode).toBe(400);
    expect((await call('GET', '/conversations?limit=9999')).statusCode).toBe(400);
  });

  it('opens one conversation with its messages, or 404 / 400', async () => {
    const { call } = await setup();
    const ok = await call('GET', `/conversations/${ID}`);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ conversation: { id: ID, windowOpen: true }, messages: [] });
    expect((await call('GET', '/conversations/22222222-2222-2222-2222-222222222222')).statusCode).toBe(404);
    expect((await call('GET', '/conversations/not-a-uuid')).statusCode).toBe(400);
  });

  it('marks a conversation read', async () => {
    const { call, read } = await setup();
    expect((await call('POST', `/conversations/${ID}/read`)).statusCode).toBe(204);
    expect(read).toEqual([ID]);
    expect((await call('POST', '/conversations/22222222-2222-2222-2222-222222222222/read')).statusCode).toBe(404);
  });

  it('resolves and reopens, and refuses anything else', async () => {
    const { call, actions } = await setup();
    expect((await call('POST', `/conversations/${ID}/status`, true, { action: 'resolve' })).statusCode).toBe(401);
    const r = await call('POST', `/conversations/${ID}/status`, false, { action: 'resolve' });
    expect(r.statusCode).toBe(200);
    expect(r.json().conversation.id).toBe(ID);
    expect((await call('POST', `/conversations/${ID}/status`, false, { action: 'reopen' })).statusCode).toBe(200);
    expect(actions).toEqual([`resolve:${ID}`, `reopen:${ID}`]);
    expect((await call('POST', `/conversations/${ID}/status`, false, { action: 'delete' })).statusCode).toBe(400);
    expect((await call('POST', '/conversations/22222222-2222-2222-2222-222222222222/status', false, { action: 'resolve' })).statusCode).toBe(404);
  });
});
