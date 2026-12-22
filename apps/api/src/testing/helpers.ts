import type { LightMyRequestResponse } from 'fastify';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { hashPassword } from '../modules/auth/password.js';
import type { Role } from '../modules/auth/store.js';
import { signBody } from '../modules/whatsapp/signature.js';
import { createMemoryStores } from './memoryStores.js';
import { createMemoryWebhookEvents } from './memoryWebhookEvents.js';

export const TEST_PASSWORD = 'correct-horse-battery';

export async function setupTestApp() {
  const stores = createMemoryStores();
  const events = createMemoryWebhookEvents();
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  });
  const app = buildApp(config, { stores, webhookEvents: events });
  const passwordHash = await hashPassword(TEST_PASSWORD);

  async function addUser(email: string, role: Role, name = email) {
    return stores.users.create({ email, name, role, passwordHash });
  }

  /** Sends a webhook the way WhatsApp would. Pass `signature` to override the signature. */
  async function postWebhook(payload: unknown, opts: { raw?: string; signature?: string | null } = {}) {
    const raw = opts.raw ?? JSON.stringify(payload);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    const signature = opts.signature === undefined ? signBody(config.WHATSAPP_APP_SECRET, raw) : opts.signature;
    if (signature !== null) headers['x-hub-signature-256'] = signature;
    return app.inject({ method: 'POST', url: '/webhooks/whatsapp', headers, payload: raw });
  }

  return { app, stores, events, config, addUser, postWebhook };
}

export type TestApp = Awaited<ReturnType<typeof setupTestApp>>['app'];

/** Pulls "lexi_session=..." out of a login response so it can be sent back as a cookie. */
export function cookieFrom(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  return String(first ?? '').split(';')[0] ?? '';
}

export async function loginAs(app: TestApp, email: string, password = TEST_PASSWORD): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { email, password } });
  if (res.statusCode !== 200) throw new Error(`login failed in test helper: ${res.statusCode}`);
  return cookieFrom(res);
}
