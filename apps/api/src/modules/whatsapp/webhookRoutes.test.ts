import { describe, expect, it } from 'vitest';
import { loginAs, setupTestApp } from '../../testing/helpers.js';
import { signBody } from './signature.js';
import { buildInboundTextPayload } from './samplePayloads.js';

const message = () =>
  buildInboundTextPayload({ phoneNumberId: 'test-number-1', waId: '919876543210', text: 'Hello, demo please' });

describe('webhook verification handshake (GET)', () => {
  it('echoes the challenge when the token is right', async () => {
    const { app, config } = await setupTestApp();
    const res = await app.inject({
      method: 'GET',
      url: `/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${config.WHATSAPP_VERIFY_TOKEN}&hub.challenge=12345`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('12345');
  });

  it('refuses a wrong token or missing parameters', async () => {
    const { app } = await setupTestApp();
    const wrong = await app.inject({
      method: 'GET',
      url: '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=nope-nope&hub.challenge=1',
    });
    expect(wrong.statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/webhooks/whatsapp' })).statusCode).toBe(403);
  });
});

describe('receiving webhooks (POST)', () => {
  it('saves a correctly signed message', async () => {
    const { postWebhook, events } = await setupTestApp();
    const res = await postWebhook(message());
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, duplicate: false });
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0]?.processedAt).toBeNull();
  });

  it('ignores an identical resend instead of saving it twice', async () => {
    const { postWebhook, events } = await setupTestApp();
    const raw = JSON.stringify(message());
    await postWebhook(null, { raw });
    const again = await postWebhook(null, { raw });
    expect(again.statusCode).toBe(200);
    expect(again.json().duplicate).toBe(true);
    expect(events.rows).toHaveLength(1);
  });

  it('rejects a bad, wrong-secret, or missing signature and saves nothing', async () => {
    const { postWebhook, events } = await setupTestApp();
    const payload = message();
    expect((await postWebhook(payload, { signature: 'sha256=deadbeef' })).statusCode).toBe(401);
    expect((await postWebhook(payload, { signature: signBody('some-other-secret', JSON.stringify(payload)) })).statusCode).toBe(401);
    expect((await postWebhook(payload, { signature: null })).statusCode).toBe(401);
    expect(events.rows).toHaveLength(0);
  });

  it('rejects a body that was changed after signing', async () => {
    const { postWebhook, config, events } = await setupTestApp();
    const raw = JSON.stringify(message());
    const res = await postWebhook(null, { raw: raw + ' ', signature: signBody(config.WHATSAPP_APP_SECRET, raw) });
    expect(res.statusCode).toBe(401);
    expect(events.rows).toHaveLength(0);
  });

  it('answers 400 for signed text that is not JSON', async () => {
    const { postWebhook, events } = await setupTestApp();
    const res = await postWebhook(null, { raw: 'this is not json' });
    expect(res.statusCode).toBe(400);
    expect(events.rows).toHaveLength(0);
  });

  it('acknowledges but does not save payloads that are not WhatsApp events', async () => {
    const { postWebhook, events } = await setupTestApp();
    const res = await postWebhook({ object: 'page', entry: [] });
    expect(res.statusCode).toBe(200);
    expect(res.json().ignored).toBe(true);
    expect(events.rows).toHaveLength(0);
  });

  it('does not break normal JSON routes such as login', async () => {
    const { app, addUser } = await setupTestApp();
    await addUser('a@lexi.test', 'agent');
    const cookie = await loginAs(app, 'a@lexi.test');
    expect(cookie).toContain('lexi_session=');
  });
});

describe('admin view of saved events', () => {
  it('is visible to admins only', async () => {
    const { app, addUser, postWebhook } = await setupTestApp();
    await addUser('admin@lexi.test', 'admin');
    await addUser('agent@lexi.test', 'agent');
    await postWebhook(message());

    const adminCookie = await loginAs(app, 'admin@lexi.test');
    const agentCookie = await loginAs(app, 'agent@lexi.test');

    const ok = await app.inject({ method: 'GET', url: '/webhooks/whatsapp/events', headers: { cookie: adminCookie } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().events).toHaveLength(1);

    expect((await app.inject({ method: 'GET', url: '/webhooks/whatsapp/events', headers: { cookie: agentCookie } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/webhooks/whatsapp/events' })).statusCode).toBe(401);
  });
});
