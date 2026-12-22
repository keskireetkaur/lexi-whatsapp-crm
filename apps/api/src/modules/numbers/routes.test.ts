import { describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { loadConfig } from '../../config.js';
import { cookieFrom, TEST_PASSWORD } from '../../testing/helpers.js';
import { createMemoryStores } from '../../testing/memoryStores.js';
import { hashPassword } from '../auth/password.js';
import { ProviderError } from '../whatsapp/metaProvider.js';
import { MockProvider } from '../whatsapp/mockProvider.js';
import type { ConnectionManager } from '../whatsapp/qr/manager.js';
import type { NumberCheck } from '../whatsapp/types.js';
import type { NumberRow, NumberStore } from './store.js';

class FakeProvider extends MockProvider {
  next: NumberCheck | Error = { displayPhone: '+1 555 179 7781', verifiedName: 'Lexi Test' };
  checked: string[] = [];
  constructor() {
    super('secret-1234');
  }
  override async checkNumber(id: string): Promise<NumberCheck> {
    this.checked.push(id);
    if (this.next instanceof Error) throw this.next;
    return this.next;
  }
}

function fakeNumbers() {
  const rows = new Map<string, NumberRow>();
  const store: NumberStore = {
    async list() {
      return [...rows.values()];
    },
    async get(id) {
      return rows.get(id) ?? null;
    },
    async connect(i) {
      const existing = [...rows.values()].find((r) => r.providerNumberId === i.providerNumberId);
      const row: NumberRow = {
        id: existing?.id ?? `00000000-0000-0000-0000-00000000000${rows.size + 1}`,
        label: i.label,
        displayPhone: i.displayPhone,
        provider: i.provider,
        providerNumberId: i.providerNumberId,
        status: 'connected',
        conversationCount: 0,
        lastMessageAt: null,
      };
      rows.set(row.id, row);
      return row;
    },
    async setStatus(id, status) {
      rows.get(id)!.status = status;
    },
    async rename(id, label) {
      rows.get(id)!.label = label;
    },
    async remove(id) {
      rows.delete(id);
    },
  };
  return { store, rows };
}

async function setup(manager?: ConnectionManager) {
  const stores = createMemoryStores();
  const provider = new FakeProvider();
  const fake = fakeNumbers();
  const config = loadConfig({ NODE_ENV: 'test', DATABASE_URL: 'postgresql://u:p@localhost:5432/db' });
  const app = buildApp(config, { stores, numbers: fake.store, provider, waManager: manager });
  const passwordHash = await hashPassword(TEST_PASSWORD);
  await stores.users.create({ email: 'admin@x.test', name: 'A', role: 'admin', passwordHash });
  await stores.users.create({ email: 'agent@x.test', name: 'B', role: 'agent', passwordHash });
  const call = async (email: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) => {
    const cookie = cookieFrom(await app.inject({ method: 'POST', url: '/auth/login', payload: { email, password: TEST_PASSWORD } }));
    return app.inject({ method, url, payload, headers: { cookie } });
  };
  return { call, provider, fake };
}

describe('numbers', () => {
  it('any employee can list, only admins can connect', async () => {
    const { call } = await setup();
    expect((await call('agent@x.test', 'GET', '/numbers')).statusCode).toBe(200);
    expect((await call('agent@x.test', 'POST', '/numbers', { label: 'x', providerNumberId: '12345678' })).statusCode).toBe(403);
    expect((await call('agent@x.test', 'GET', '/numbers/setup')).statusCode).toBe(403);
  });

  it('checks the number with WhatsApp before saving it, using the number WhatsApp reports', async () => {
    const { call, provider, fake } = await setup();
    const res = await call('admin@x.test', 'POST', '/numbers', { label: ' Sales line ', providerNumberId: '7794189252778687' });
    expect(res.statusCode).toBe(201);
    expect(provider.checked).toEqual(['7794189252778687']);
    expect(res.json().number).toMatchObject({ label: 'Sales line', displayPhone: '+1 555 179 7781', status: 'connected', provider: 'mock' });
    expect(res.json().verifiedName).toBe('Lexi Test');
    expect(fake.rows.size).toBe(1);
  });

  it('saves nothing and shows WhatsApp\'s reason when the check fails', async () => {
    const { call, provider, fake } = await setup();
    provider.next = new ProviderError('Invalid OAuth access token', 401, 190);
    const res = await call('admin@x.test', 'POST', '/numbers', { label: 'Sales', providerNumberId: '12345678' });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ code: 'check_failed', error: 'WhatsApp said: Invalid OAuth access token' });
    expect(fake.rows.size).toBe(0);
  });

  it('rejects an ID that is not digits (people paste the phone number by mistake)', async () => {
    const { call, provider } = await setup();
    const res = await call('admin@x.test', 'POST', '/numbers', { label: 'Sales', providerNumberId: '+91 98765 43210' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/digits only/);
    expect(provider.checked).toHaveLength(0);
  });

  it('re-check: connected on success, disconnected only when WhatsApp clearly refuses, untouched on network trouble', async () => {
    const { call, provider } = await setup();
    const id = (await call('admin@x.test', 'POST', '/numbers', { label: 'Sales', providerNumberId: '12345678' })).json().number.id;

    provider.next = new ProviderError('Unsupported get request', 400, 100);
    let r = (await call('admin@x.test', 'POST', `/numbers/${id}/check`)).json();
    expect(r).toMatchObject({ ok: false, number: { status: 'disconnected' } });

    provider.next = new ProviderError('Could not reach WhatsApp (network problem)');
    await call('admin@x.test', 'POST', `/numbers/${id}/check`);
    r = (await call('admin@x.test', 'GET', '/numbers')).json().numbers[0];
    expect(r.status).toBe('disconnected'); // unchanged by the network error

    provider.next = { displayPhone: '+1' };
    r = (await call('admin@x.test', 'POST', `/numbers/${id}/check`)).json();
    expect(r).toMatchObject({ ok: true, number: { status: 'connected' } });
  });

  it('a network error alone does not disconnect a working number', async () => {
    const { call, provider } = await setup();
    const id = (await call('admin@x.test', 'POST', '/numbers', { label: 'Sales', providerNumberId: '12345678' })).json().number.id;
    provider.next = new ProviderError('WhatsApp did not answer in time');
    const r = (await call('admin@x.test', 'POST', `/numbers/${id}/check`)).json();
    expect(r.ok).toBe(false);
    expect(r.number.status).toBe('connected');
  });

  it('shows admins the webhook setup values and lets them rename', async () => {
    const { call } = await setup();
    const setup1 = (await call('admin@x.test', 'GET', '/numbers/setup')).json();
    expect(setup1).toMatchObject({ provider: 'mock', webhookPath: '/webhooks/whatsapp' });
    expect(setup1.verifyToken).toBeTruthy();
    const id = (await call('admin@x.test', 'POST', '/numbers', { label: 'Old', providerNumberId: '12345678' })).json().number.id;
    expect((await call('admin@x.test', 'PATCH', `/numbers/${id}`, { label: 'New name' })).json().number.label).toBe('New name');
    expect((await call('admin@x.test', 'PATCH', `/numbers/${id}`, { label: '' })).statusCode).toBe(400);
  });

  it('admins can remove a number; it is gone from the list', async () => {
    const { call, fake } = await setup();
    const id = (await call('admin@x.test', 'POST', '/numbers', { label: 'Old line', providerNumberId: '12345678' })).json().number.id;
    expect((await call('admin@x.test', 'DELETE', `/numbers/${id}`)).statusCode).toBe(204);
    expect(fake.rows.size).toBe(0);
    expect((await call('admin@x.test', 'GET', '/numbers')).json().numbers).toEqual([]);
  });

  it('only admins can remove a number, and a missing or malformed id is rejected', async () => {
    const { call, fake } = await setup();
    const id = (await call('admin@x.test', 'POST', '/numbers', { label: 'Keep', providerNumberId: '12345678' })).json().number.id;
    expect((await call('agent@x.test', 'DELETE', `/numbers/${id}`)).statusCode).toBe(403);
    expect(fake.rows.size).toBe(1);
    expect((await call('admin@x.test', 'DELETE', '/numbers/not-a-uuid')).statusCode).toBe(400);
    expect((await call('admin@x.test', 'DELETE', '/numbers/11111111-1111-4111-8111-111111111111')).statusCode).toBe(404);
  });

  it('removing a QR-linked number also unlinks its WhatsApp session', async () => {
    const unlinked: string[] = [];
    const manager = {
      async list() {
        return [
          { id: 'sess-a', businessNumberId: '00000000-0000-0000-0000-000000000001', phone: '919800000001' },
          { id: 'sess-b', businessNumberId: '00000000-0000-0000-0000-000000000002', phone: '919800000002' },
        ];
      },
      async unlink(id: string) {
        unlinked.push(id);
        return true;
      },
    } as unknown as ConnectionManager;
    const { call, fake } = await setup(manager);
    await call('admin@x.test', 'POST', '/numbers', { label: 'Sales', providerNumberId: '12345678' });
    const id = [...fake.rows.keys()][0]!;
    expect(id).toBe('00000000-0000-0000-0000-000000000001');
    expect((await call('admin@x.test', 'DELETE', `/numbers/${id}`)).statusCode).toBe(204);
    expect(unlinked).toEqual(['sess-a']); // the other number's session is untouched
    expect(fake.rows.size).toBe(0);
  });
});
