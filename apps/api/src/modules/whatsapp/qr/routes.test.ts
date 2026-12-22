import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { qrRoutes } from './routes.js';

const h = vi.hoisted(() => ({ audits: [] as Array<Record<string, unknown>> }));
vi.mock('../../audit/audit.js', () => ({
  audit: async (_stores: unknown, entry: Record<string, unknown>) => {
    h.audits.push(entry);
  },
}));

const ID = '11111111-1111-4111-8111-111111111111';

function fakeManager(over: Record<string, unknown> = {}) {
  return {
    calls: [] as string[],
    async list() {
      return [{ id: ID, label: 'Sales', status: 'pairing', phone: null, lastError: null, lastConnectedAt: null, createdAt: new Date(), businessNumberId: null, qrDataUrl: 'data:image/png;base64,AAAA' }];
    },
    async link(label: string) {
      this.calls.push(`link:${label}`);
      return { id: ID, label, status: 'pairing' };
    },
    async refreshQr(id: string) {
      this.calls.push(`qr:${id}`);
      return true;
    },
    async unlink(id: string) {
      this.calls.push(`unlink:${id}`);
      return true;
    },
    ...over,
  };
}

async function build(manager = fakeManager()) {
  const app = Fastify();
  app.decorateRequest('user', null);
  // Test-only login: the x-role header decides who is "signed in".
  app.addHook('onRequest', async (req) => {
    const role = req.headers['x-role'];
    if (role) (req as any).user = { id: 'user-1', email: 'a@b.c', name: 'A', role, isActive: true };
  });
  await app.register(qrRoutes, { manager: manager as any, stores: {} as any });
  return { app, manager };
}

beforeEach(() => {
  h.audits.length = 0;
});

describe('QR session routes', () => {
  it('requires sign-in', async () => {
    const { app } = await build();
    expect((await app.inject({ method: 'GET', url: '/wa/sessions' })).statusCode).toBe(401);
  });

  it('shows the QR code to admins only', async () => {
    const { app } = await build();
    const admin = (await app.inject({ method: 'GET', url: '/wa/sessions', headers: { 'x-role': 'admin' } })).json();
    expect(admin.sessions[0]).toMatchObject({ id: ID, label: 'Sales', status: 'pairing', phone: null });
    expect(admin.sessions[0].qrDataUrl).toMatch(/^data:image\/png/);
    const agent = (await app.inject({ method: 'GET', url: '/wa/sessions', headers: { 'x-role': 'agent' } })).json();
    expect(agent.sessions[0].qrDataUrl).toBeNull();
  });

  it('formats the phone with a plus sign', async () => {
    const m = fakeManager({ async list() { return [{ id: ID, label: 'S', status: 'connected', phone: '919800000001', lastError: null, lastConnectedAt: null, qrDataUrl: null }]; } });
    const { app } = await build(m);
    const r = (await app.inject({ method: 'GET', url: '/wa/sessions', headers: { 'x-role': 'admin' } })).json();
    expect(r.sessions[0].phone).toBe('+919800000001');
  });

  it('only admins can start linking, and the name is required', async () => {
    const { app, manager } = await build();
    expect((await app.inject({ method: 'POST', url: '/wa/sessions', headers: { 'x-role': 'agent' }, payload: { label: 'X' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/wa/sessions', headers: { 'x-role': 'admin' }, payload: { label: '  ' } })).statusCode).toBe(400);
    const ok = await app.inject({ method: 'POST', url: '/wa/sessions', headers: { 'x-role': 'admin' }, payload: { label: ' Sales ' } });
    expect(ok.statusCode).toBe(201);
    expect(manager.calls).toEqual(['link:Sales']);
    expect(h.audits[0]).toMatchObject({ action: 'number.link_started', entityId: ID });
  });

  it('refreshes a QR code, or says there is nothing to refresh', async () => {
    const { app } = await build();
    expect((await app.inject({ method: 'POST', url: `/wa/sessions/${ID}/qr`, headers: { 'x-role': 'admin' } })).statusCode).toBe(204);
    expect((await app.inject({ method: 'POST', url: '/wa/sessions/nope/qr', headers: { 'x-role': 'admin' } })).statusCode).toBe(400);
    const { app: app2 } = await build(fakeManager({ async refreshQr() { return false; } }));
    expect((await app2.inject({ method: 'POST', url: `/wa/sessions/${ID}/qr`, headers: { 'x-role': 'admin' } })).statusCode).toBe(404);
  });

  it('unlinks, audits it, and handles unknown ids', async () => {
    const { app, manager } = await build();
    expect((await app.inject({ method: 'DELETE', url: `/wa/sessions/${ID}`, headers: { 'x-role': 'agent' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: `/wa/sessions/${ID}`, headers: { 'x-role': 'admin' } })).statusCode).toBe(204);
    expect(manager.calls).toEqual([`unlink:${ID}`]);
    expect(h.audits[0]).toMatchObject({ action: 'number.unlinked', entityId: ID });
    const { app: app2 } = await build(fakeManager({ async unlink() { return false; } }));
    expect((await app2.inject({ method: 'DELETE', url: `/wa/sessions/${ID}`, headers: { 'x-role': 'admin' } })).statusCode).toBe(404);
  });
});
