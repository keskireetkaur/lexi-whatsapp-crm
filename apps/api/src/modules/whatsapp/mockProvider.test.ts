import { describe, expect, it } from 'vitest';
import { MockProvider } from './mockProvider.js';
import { signBody } from './signature.js';

describe('MockProvider', () => {
  it('sends without touching WhatsApp and returns an id', async () => {
    const p = new MockProvider('secret-1234');
    const res = await p.sendText({ businessNumberId: 'n1', to: '911234567890', text: 'hi' });
    expect(res.externalId).toMatch(/^mock-/);
  });

  it('verifies webhook signatures', () => {
    const p = new MockProvider('secret-1234');
    const body = '{"a":1}';
    expect(p.verifyRequest({ 'x-hub-signature-256': signBody('secret-1234', body) }, body)).toBe(true);
    expect(p.verifyRequest({ 'x-hub-signature-256': signBody('wrong-secret', body) }, body)).toBe(false);
    expect(p.verifyRequest({}, body)).toBe(false);
  });
});

describe('MockProvider media', () => {
  it('returns a real PNG picture', async () => {
    const f = await new MockProvider('secret-1234').downloadMedia('any');
    expect(f.mimeType).toBe('image/png');
    expect([...f.data.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(f.data.readUInt32BE(16)).toBe(240); // width in the header
  });
});
