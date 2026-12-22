import { describe, expect, it } from 'vitest';
import { MetaCloudProvider, ProviderError } from './metaProvider.js';
import { buildInboundTextPayload } from './samplePayloads.js';
import { signBody } from './signature.js';

interface Call {
  url: string;
  init: RequestInit;
}

/** A fake internet: records every request and answers with whatever the test queued. */
function fakeNet(...responses: Array<Response | Error>) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (!next) throw new Error('unexpected extra request');
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const make = (net: ReturnType<typeof fakeNet>) =>
  new MetaCloudProvider({ appSecret: 'app-secret-1', accessToken: 'TOKEN-123456', graphVersion: 'v23.0', fetchImpl: net.fetchImpl });

describe('MetaCloudProvider', () => {
  it('sends text to the right URL with the token and the documented body', async () => {
    const net = fakeNet(json({ messaging_product: 'whatsapp', messages: [{ id: 'wamid.ABC' }] }));
    const res = await make(net).sendText({ businessNumberId: '1234567890', to: '919876543210', text: 'Hello' });
    expect(res).toEqual({ externalId: 'wamid.ABC' });
    expect(net.calls[0]!.url).toBe('https://graph.facebook.com/v23.0/1234567890/messages');
    expect(net.calls[0]!.init.method).toBe('POST');
    expect((net.calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer TOKEN-123456');
    expect(JSON.parse(net.calls[0]!.init.body as string)).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '919876543210',
      type: 'text',
      text: { body: 'Hello' },
    });
  });

  it('sends templates with body parameters, or none', async () => {
    const net = fakeNet(json({ messages: [{ id: 'w1' }] }), json({ messages: [{ id: 'w2' }] }));
    const p = make(net);
    await p.sendTemplate({ businessNumberId: '1', to: '91', templateName: 'follow_up', languageCode: 'en', variables: ['Asha', 'Friday'] });
    await p.sendTemplate({ businessNumberId: '1', to: '91', templateName: 'hello_world', languageCode: 'en_US', variables: [] });
    expect(JSON.parse(net.calls[0]!.init.body as string).template).toEqual({
      name: 'follow_up',
      language: { code: 'en' },
      components: [{ type: 'body', parameters: [{ type: 'text', text: 'Asha' }, { type: 'text', text: 'Friday' }] }],
    });
    expect(JSON.parse(net.calls[1]!.init.body as string).template).toEqual({ name: 'hello_world', language: { code: 'en_US' } });
  });

  it("turns Meta's error into a readable message, never including the token", async () => {
    const net = fakeNet(json({ error: { message: 'Error validating access token: Session has expired', code: 190 } }, 401));
    const err = await make(net).sendText({ businessNumberId: '1', to: '91', text: 'x' }).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.message).toContain('Session has expired');
    expect(err.status).toBe(401);
    expect(err.code).toBe(190);
    expect(String(err.message)).not.toContain('TOKEN-123456');
  });

  it('includes the extra detail Meta gives', async () => {
    const net = fakeNet(json({ error: { message: 'Recipient not allowed', code: 131030, error_data: { details: 'add them to the allowed list' } } }, 400));
    const err = await make(net).sendText({ businessNumberId: '1', to: '91', text: 'x' }).catch((e) => e);
    expect(err.message).toBe('Recipient not allowed (add them to the allowed list)');
  });

  it('reports network failures and timeouts in plain words', async () => {
    const down = await make(fakeNet(new TypeError('fetch failed'))).sendText({ businessNumberId: '1', to: '91', text: 'x' }).catch((e) => e);
    expect(down.message).toMatch(/network problem/);
    const slow = Object.assign(new Error('t'), { name: 'TimeoutError' });
    const timeout = await make(fakeNet(slow)).sendText({ businessNumberId: '1', to: '91', text: 'x' }).catch((e) => e);
    expect(timeout.message).toMatch(/did not answer in time/);
  });

  it('fails if WhatsApp says OK but gives no message ID', async () => {
    const err = await make(fakeNet(json({ messages: [] }))).sendText({ businessNumberId: '1', to: '91', text: 'x' }).catch((e) => e);
    expect(err.message).toMatch(/no message ID/);
  });

  it('checks a number by asking WhatsApp for its details', async () => {
    const net = fakeNet(json({ display_phone_number: '+1 555-179-7781', verified_name: 'Lexi Test', id: '1' }));
    expect(await make(net).checkNumber('7794189252778687')).toEqual({ displayPhone: '+1 555-179-7781', verifiedName: 'Lexi Test' });
    expect(net.calls[0]!.url).toBe('https://graph.facebook.com/v23.0/7794189252778687?fields=display_phone_number,verified_name');
  });

  it('check fails clearly for a wrong ID or token', async () => {
    const net = fakeNet(json({ error: { message: 'Unsupported get request. Object with ID 123 does not exist', code: 100 } }, 400));
    await expect(make(net).checkNumber('123')).rejects.toThrow(/does not exist/);
  });

  it('downloads media in two steps and sends the token on both', async () => {
    const net = fakeNet(
      json({ url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1', mime_type: 'image/jpeg', id: 'm1' }),
      new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
    );
    const file = await make(net).downloadMedia('m1');
    expect(file.mimeType).toBe('image/jpeg');
    expect([...file.data]).toEqual([1, 2, 3]);
    expect(net.calls[0]!.url).toBe('https://graph.facebook.com/v23.0/m1');
    expect((net.calls[1]!.init.headers as Record<string, string>).authorization).toBe('Bearer TOKEN-123456');
  });

  it('refuses a media address that is not https', async () => {
    const net = fakeNet(json({ url: 'http://evil.example/x', mime_type: 'image/png' }));
    await expect(make(net).downloadMedia('m1')).rejects.toThrow(/unusable media address/);
  });

  it('verifies webhook signatures with the app secret and parses real payloads', () => {
    const p = make(fakeNet());
    const body = JSON.stringify(buildInboundTextPayload({ phoneNumberId: 'pn', waId: '919876543210', text: 'hi' }));
    expect(p.verifyRequest({ 'x-hub-signature-256': signBody('app-secret-1', body) }, body)).toBe(true);
    expect(p.verifyRequest({ 'x-hub-signature-256': signBody('other', body) }, body)).toBe(false);
    expect(p.parseWebhook(JSON.parse(body))).toHaveLength(1);
    expect(p.name).toBe('meta');
  });
});
