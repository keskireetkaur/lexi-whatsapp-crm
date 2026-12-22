import pg from 'pg';
import { buildApp, type AppDeps } from '../app.js';
import { loadConfig } from '../config.js';
import { hashPassword } from '../modules/auth/password.js';
import { createPgStores } from '../modules/auth/pgStores.js';
import type { Role } from '../modules/auth/store.js';
import { createPgIngestStore } from '../modules/ingest/pgIngestStore.js';
import { MockProvider } from '../modules/whatsapp/mockProvider.js';
import type { NormalizedMessage, SendTextInput } from '../modules/whatsapp/types.js';
import { cookieFrom, TEST_PASSWORD } from './helpers.js';

/** Real-database tests run only when TEST_DATABASE_URL points at a database whose name contains "test". */
export const dbUrl = process.env.TEST_DATABASE_URL;
export const dbEnabled = Boolean(dbUrl) && new URL(dbUrl!).pathname.includes('test');

export class SpyProvider extends MockProvider {
  texts: SendTextInput[] = [];
  failWith: string | null = null;
  constructor() {
    super('secret-1234');
  }
  override async sendText(input: SendTextInput) {
    if (this.failWith) throw new Error(this.failWith);
    this.texts.push(input);
    return super.sendText(input);
  }
}

export const minsAgo = (m: number) => new Date(Date.now() - m * 60_000);
export const inMins = (m: number) => new Date(Date.now() + m * 60_000);
export const ASHA = '+919800000001';
export const ASHA_OFFICE = '+919800000002';

/** A fresh app on the real database, with admin / manager / kiran / priya users and a login-aware request helper. */
export async function makeHarness(pool: pg.Pool, extraDeps: AppDeps = {}) {
  await pool.query('TRUNCATE messages, conversations, customers, business_numbers, notifications, internal_notes CASCADE');
  await pool.query("DELETE FROM app_settings WHERE key IN ('alert_thresholds', 'priority_rules')");
  await pool.query("DELETE FROM users WHERE email LIKE '%@wf.test'");
  const provider = new SpyProvider();
  const app = buildApp(loadConfig({ NODE_ENV: 'test', DATABASE_URL: 'postgresql://u:p@localhost:5432/db' }), { pool, provider, ...extraDeps });
  const stores = createPgStores(pool);
  const passwordHash = await hashPassword(TEST_PASSWORD);
  const ids: Record<string, string> = {};
  for (const [short, role] of [['admin', 'admin'], ['manager', 'manager'], ['kiran', 'agent'], ['priya', 'agent']] as [string, Role][]) {
    ids[short] = (await stores.users.create({ email: `${short}@wf.test`, name: short[0]!.toUpperCase() + short.slice(1), role, passwordHash })).id;
  }
  const cookies = new Map<string, string>();
  async function call(who: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, payload?: unknown) {
    if (!cookies.has(who)) {
      const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: `${who}@wf.test`, password: TEST_PASSWORD } });
      cookies.set(who, cookieFrom(res));
    }
    return app.inject({ method, url: path, payload: payload as object, headers: { cookie: cookies.get(who)! } });
  }
  const ingest = createPgIngestStore(pool);
  const msg = (over: Partial<NormalizedMessage> = {}): NormalizedMessage => ({
    externalId: `wamid.${Math.random().toString(36).slice(2)}`,
    businessNumberId: '919000000001',
    direction: 'inbound',
    type: 'text',
    text: 'hello',
    timestamp: new Date(),
    source: 'live',
    contact: { phone: ASHA, name: 'Asha Verma' },
    ...over,
  });
  /** A client's first message; returns ids. */
  async function firstContact(over: Partial<NormalizedMessage> = {}) {
    const r = await ingest.ingestMessage(msg(over), 'mock');
    return { customerId: r.customerId, conversationId: r.conversationId };
  }
  return { app, provider, ids, call, ingest, msg, firstContact, stores };
}
