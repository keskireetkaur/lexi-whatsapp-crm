import { describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { loadConfig } from '../../config.js';
import { cookieFrom, TEST_PASSWORD } from '../../testing/helpers.js';
import { createMemoryStores } from '../../testing/memoryStores.js';
import { createMemoryWebhookEvents } from '../../testing/memoryWebhookEvents.js';
import { hashPassword } from '../auth/password.js';
import type { ConversationStore } from '../conversations/store.js';
import type { OutboundStore } from '../outbound/store.js';

const stubConversations = {} as ConversationStore;
const stubOutbound = {} as OutboundStore;

async function setup(env: Record<string, string> = {}) {
  const stores = createMemoryStores();
  const events = createMemoryWebhookEvents();
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
    ...env,
  });
  const app = buildApp(config, { stores, webhookEvents: events, conversations: stubConversations, outbound: stubOutbound });
  const hash = await hashPassword(TEST_PASSWORD);
  await stores.users.create({ email: 'admin@x.test', name: 'A', role: 'admin', passwordHash: hash });
  await stores.users.create({ email: 'agent@x.test', name: 'B', role: 'agent', passwordHash: hash });
  const post = async (email: string, url: string, payload: object) => {
    const cookie = cookieFrom(await app.inject({ method: 'POST', url: '/auth/login', payload: { email, password: TEST_PASSWORD } }));
    return app.inject({ method: 'POST', url, payload, headers: { cookie } });
  };
  return { post, events };
}

describe('demo tools', () => {
  it('push a fake customer message through the real signed webhook', async () => {
    const { post, events } = await setup();
    const res = await post('admin@x.test', '/dev/simulate-inbound', { phone: '919876543210', name: 'Asha', text: 'Need a demo' });
    expect(res.statusCode).toBe(200);
    expect(events.rows).toHaveLength(1);
    expect(JSON.stringify(events.rows[0])).toContain('Need a demo');
  });

  it('can send an image message', async () => {
    const { post, events } = await setup();
    await post('admin@x.test', '/dev/simulate-inbound', { phone: '919876543210', text: 'photo', kind: 'image' });
    expect(JSON.stringify(events.rows[0])).toContain('"type":"image"');
  });

  it('are for admins only and validate input', async () => {
    const { post } = await setup();
    expect((await post('agent@x.test', '/dev/simulate-inbound', { phone: '919876543210', text: 'x' })).statusCode).toBe(403);
    expect((await post('admin@x.test', '/dev/simulate-inbound', { phone: 'abc', text: 'x' })).statusCode).toBe(400);
  });

  it('do not exist with the real WhatsApp connection', async () => {
    const { post } = await setup({
      WHATSAPP_PROVIDER: 'meta',
      WHATSAPP_ACCESS_TOKEN: 'EAAB-token-1234',
      WHATSAPP_APP_SECRET: 'a-real-app-secret',
    });
    expect((await post('admin@x.test', '/dev/simulate-inbound', { phone: '919876543210', text: 'x' })).statusCode).toBe(404);
  });
});
