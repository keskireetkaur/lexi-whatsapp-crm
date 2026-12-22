import { describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { loadConfig } from '../../config.js';
import { cookieFrom, TEST_PASSWORD } from '../../testing/helpers.js';
import { createMemoryStores } from '../../testing/memoryStores.js';
import { hashPassword } from '../auth/password.js';
import type { CustomerStore } from './store.js';

const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';
const detail = { id: A, name: 'Asha', organization: null, email: null, phone: '+919876543210', notes: null, stageId: B, stageName: 'New Lead', priority: 'low', priorityReason: null, priorityOverridden: false, openedByName: null, lastInteractionAt: null, createdAt: new Date(), tags: [], conversations: [] };

async function setup(over: Partial<Record<keyof CustomerStore, unknown>> = {}) {
  const calls: unknown[][] = [];
  const rec = (name: string, result: unknown) => async (...args: unknown[]) => {
    calls.push([name, ...args]);
    return result;
  };
  const customers = {
    get: rec('get', detail),
    update: rec('update', true),
    setStage: rec('setStage', 'ok'),
    addTag: rec('addTag', 'ok'),
    removeTag: rec('removeTag', 'ok'),
    history: rec('history', []),
    pipeline: rec('pipeline', []),
    listStages: rec('listStages', [{ id: B, name: 'New Lead', position: 1, isActive: true, customerCount: 1 }, { id: A, name: 'Old', position: 2, isActive: false, customerCount: 0 }]),
    createStage: rec('createStage', { result: 'ok', stage: { id: A, name: 'X', position: 3, isActive: true, customerCount: 0 } }),
    updateStage: rec('updateStage', 'ok'),
    moveStage: rec('moveStage', 'ok'),
    listTags: rec('listTags', []),
    createTag: rec('createTag', { result: 'ok', tag: { id: A, name: 'T', isActive: true, customerCount: 0 } }),
    updateTag: rec('updateTag', 'ok'),
    ...over,
  } as unknown as CustomerStore;
  const stores = createMemoryStores();
  const audits: string[] = [];
  const origRecord = stores.audit.record.bind(stores.audit);
  stores.audit.record = async (e) => { audits.push(e.action); return origRecord(e); };
  const config = loadConfig({ NODE_ENV: 'test', DATABASE_URL: 'postgresql://u:p@localhost:5432/db' });
  const app = buildApp(config, { stores, customers });
  const hash = await hashPassword(TEST_PASSWORD);
  await stores.users.create({ email: 'admin@x.test', name: 'A', role: 'admin', passwordHash: hash });
  await stores.users.create({ email: 'agent@x.test', name: 'B', role: 'agent', passwordHash: hash });
  const call = async (email: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) => {
    const login = await app.inject({ method: 'POST', url: '/auth/login', payload: { email, password: TEST_PASSWORD } });
    return app.inject({ method, url, payload, headers: { cookie: cookieFrom(login) } });
  };
  return { call, calls, audits };
}

describe('customer profile', () => {
  it('requires login', async () => {
    const { call } = await setup();
    expect((await call('nobody@x.test', 'GET', `/customers/${A}`)).statusCode).toBe(401);
  });

  it('returns the profile with its history, and 404/400 for bad ids', async () => {
    const t = await setup({ get: async (id: string) => (id === A ? detail : null) });
    const ok = await t.call('agent@x.test', 'GET', `/customers/${A}`);
    expect(ok.json()).toMatchObject({ customer: { name: 'Asha' }, history: [] });
    expect((await t.call('agent@x.test', 'GET', `/customers/${B}`)).statusCode).toBe(404);
    expect((await t.call('agent@x.test', 'GET', '/customers/nope')).statusCode).toBe(400);
  });

  it('lets any employee edit details; empty text clears a field; unknown fields are refused', async () => {
    const t = await setup();
    const res = await t.call('agent@x.test', 'PATCH', `/customers/${A}`, { name: '  Asha Rao ', organization: '', email: 'asha@firm.test' });
    expect(res.statusCode).toBe(200);
    expect(t.calls.find((c) => c[0] === 'update')).toEqual(['update', A, { name: 'Asha Rao', organization: null, email: 'asha@firm.test' }]);
    expect(t.audits).toContain('customer.updated');
    expect((await t.call('agent@x.test', 'PATCH', `/customers/${A}`, { email: 'not-an-email' })).statusCode).toBe(400);
    expect((await t.call('agent@x.test', 'PATCH', `/customers/${A}`, { priority: 'high' })).statusCode).toBe(400);
  });
});

describe('stage and tags on a customer', () => {
  it('changes the stage with a reason, records who did it, and audits', async () => {
    const t = await setup();
    const res = await t.call('agent@x.test', 'PUT', `/customers/${A}/stage`, { stageId: B, reason: 'Asked for a demo' });
    expect(res.statusCode).toBe(200);
    const call = t.calls.find((c) => c[0] === 'setStage')!;
    expect(call.slice(1, 3)).toEqual([A, B]);
    expect(call[4]).toBe('Asked for a demo');
    expect(t.audits).toContain('customer.stage_changed');
  });

  it('does not audit a change that changed nothing, and explains refusals', async () => {
    expect((await (await setup({ setStage: async () => 'unchanged' })).call('agent@x.test', 'PUT', `/customers/${A}/stage`, { stageId: B })).statusCode).toBe(200);
    const none = await setup({ setStage: async () => 'unchanged' });
    await none.call('agent@x.test', 'PUT', `/customers/${A}/stage`, { stageId: B });
    expect(none.audits).not.toContain('customer.stage_changed');
    expect((await (await setup({ setStage: async () => 'no_stage' })).call('agent@x.test', 'PUT', `/customers/${A}/stage`, { stageId: B })).statusCode).toBe(422);
    expect((await (await setup({ setStage: async () => 'no_customer' })).call('agent@x.test', 'PUT', `/customers/${A}/stage`, { stageId: B })).statusCode).toBe(404);
    expect((await (await setup()).call('agent@x.test', 'PUT', `/customers/${A}/stage`, {})).statusCode).toBe(400);
  });

  it('adds and removes tags', async () => {
    const t = await setup();
    expect((await t.call('agent@x.test', 'POST', `/customers/${A}/tags`, { tagId: B })).statusCode).toBe(200);
    expect((await t.call('agent@x.test', 'DELETE', `/customers/${A}/tags/${B}`)).statusCode).toBe(200);
    expect(t.audits).toEqual(expect.arrayContaining(['customer.tag_added', 'customer.tag_removed']));
    expect((await (await setup({ addTag: async () => 'no_tag' })).call('agent@x.test', 'POST', `/customers/${A}/tags`, { tagId: B })).statusCode).toBe(422);
  });
});

describe('pipeline board', () => {
  it('shows only active stages and passes filters through', async () => {
    const t = await setup();
    const res = await t.call('agent@x.test', 'GET', `/pipeline?numberId=${A}&tagId=${B}&q=%20asha%20`);
    expect(res.json().stages.map((s: { name: string }) => s.name)).toEqual(['New Lead']);
    expect(t.calls.find((c) => c[0] === 'pipeline')![1]).toEqual({ numberId: A, tagId: B, q: 'asha' });
    expect((await t.call('agent@x.test', 'GET', '/pipeline?numberId=bad')).statusCode).toBe(400);
  });
});

describe('managing stages and tags', () => {
  it('lets everyone read the lists, but only admins change them', async () => {
    const t = await setup();
    expect((await t.call('agent@x.test', 'GET', '/stages')).statusCode).toBe(200);
    expect((await t.call('agent@x.test', 'GET', '/tags')).statusCode).toBe(200);
    for (const [method, url, body] of [['POST', '/stages', { name: 'X' }], ['PATCH', `/stages/${A}`, { isActive: false }], ['POST', `/stages/${A}/move`, { direction: 'up' }], ['POST', '/tags', { name: 'X' }], ['PATCH', `/tags/${A}`, { name: 'Y' }]] as const) {
      expect((await t.call('agent@x.test', method, url, body)).statusCode).toBe(403);
    }
  });

  it('creates, renames, hides and moves stages as admin, with audit entries', async () => {
    const t = await setup();
    expect((await t.call('admin@x.test', 'POST', '/stages', { name: ' Proposal ' })).statusCode).toBe(201);
    expect((await t.call('admin@x.test', 'PATCH', `/stages/${A}`, { name: 'Renamed' })).statusCode).toBe(200);
    expect((await t.call('admin@x.test', 'POST', `/stages/${A}/move`, { direction: 'down' })).statusCode).toBe(200);
    expect((await t.call('admin@x.test', 'POST', '/stages', { name: ' ' })).statusCode).toBe(400);
    expect((await t.call('admin@x.test', 'PATCH', `/stages/${A}`, {})).statusCode).toBe(400);
    expect(t.audits).toEqual(expect.arrayContaining(['stage.created', 'stage.updated', 'stage.moved']));
    expect(t.calls.find((c) => c[0] === 'createStage')![1]).toBe('Proposal');
  });

  it('explains why a stage or name is refused', async () => {
    const inUse = await setup({ updateStage: async () => 'in_use' });
    const r = await inUse.call('admin@x.test', 'PATCH', `/stages/${A}`, { isActive: false });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatch(/Move them/);
    expect((await (await setup({ updateStage: async () => 'last_active' })).call('admin@x.test', 'PATCH', `/stages/${A}`, { isActive: false })).json().error).toMatch(/At least one/);
    expect((await (await setup({ createTag: async () => ({ result: 'name_taken' }) })).call('admin@x.test', 'POST', '/tags', { name: 'Dup' })).statusCode).toBe(409);
    expect((await (await setup({ updateTag: async () => 'not_found' })).call('admin@x.test', 'PATCH', `/tags/${A}`, { name: 'Y' })).statusCode).toBe(404);
  });
});
