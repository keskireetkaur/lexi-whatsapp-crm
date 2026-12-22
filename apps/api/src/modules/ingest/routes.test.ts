import { describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { loadConfig } from '../../config.js';
import { cookieFrom, TEST_PASSWORD } from '../../testing/helpers.js';
import { hashPassword } from '../auth/password.js';
import { createMemoryStores } from '../../testing/memoryStores.js';
import { MockProvider } from '../whatsapp/mockProvider.js';
import type { IngestStore, MediaInfo } from './store.js';

async function setup() {
  const stores = createMemoryStores();
  const ingest: IngestStore = {
    async ingestMessage() {
      throw new Error('not used');
    },
    async applyStatus() {
      return 'ignored';
    },
    async findMedia(id): Promise<MediaInfo | null> {
      return id === '11111111-1111-1111-1111-111111111111' ? { mediaId: 'media-1', mimeType: 'image/jpeg', filename: 'a b/../c.jpg' } : null;
    },
    async listRecentMessages() {
      return [];
    },
    async counts() {
      return { businessNumbers: 1, customers: 2, conversations: 3, messages: 4 };
    },
  };
  const config = loadConfig({ NODE_ENV: 'test', DATABASE_URL: 'postgresql://u:p@localhost:5432/db' });
  const app = buildApp(config, { stores, ingest });
  const passwordHash = await hashPassword(TEST_PASSWORD);
  await stores.users.create({ email: 'admin@x.test', name: 'A', role: 'admin', passwordHash });
  await stores.users.create({ email: 'agent@x.test', name: 'B', role: 'agent', passwordHash });
  const login = async (email: string) =>
    cookieFrom(await app.inject({ method: 'POST', url: '/auth/login', payload: { email, password: TEST_PASSWORD } }));
  return { app, login };
}

describe('GET /webhooks/whatsapp/ingested', () => {
  it('requires login', async () => {
    const { app } = await setup();
    expect((await app.inject({ method: 'GET', url: '/webhooks/whatsapp/ingested' })).statusCode).toBe(401);
  });

  it('is for admins only', async () => {
    const { app, login } = await setup();
    const res = await app.inject({ method: 'GET', url: '/webhooks/whatsapp/ingested', headers: { cookie: await login('agent@x.test') } });
    expect(res.statusCode).toBe(403);
  });

  it('shows counts and messages to an admin', async () => {
    const { app, login } = await setup();
    const res = await app.inject({ method: 'GET', url: '/webhooks/whatsapp/ingested', headers: { cookie: await login('admin@x.test') } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ counts: { businessNumbers: 1, customers: 2, conversations: 3, messages: 4 }, messages: [] });
  });
});

describe('GET /messages/:id/media', () => {
  const id = '11111111-1111-1111-1111-111111111111';

  it('requires login', async () => {
    const { app } = await setup();
    expect((await app.inject({ method: 'GET', url: `/messages/${id}/media` })).statusCode).toBe(401);
  });

  it('gives any logged-in employee the file, with safe headers', async () => {
    const { app, login } = await setup();
    const res = await app.inject({ method: 'GET', url: `/messages/${id}/media`, headers: { cookie: await login('agent@x.test') } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png'); // what the provider actually returned
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-disposition']).toBe('inline; filename="a b_.._c.jpg"');
    expect(res.rawPayload.length).toBeGreaterThan(10);
  });

  it('says 404 for a message with no media', async () => {
    const { app, login } = await setup();
    const res = await app.inject({ method: 'GET', url: '/messages/22222222-2222-2222-2222-222222222222/media', headers: { cookie: await login('agent@x.test') } });
    expect(res.statusCode).toBe(404);
  });
});
