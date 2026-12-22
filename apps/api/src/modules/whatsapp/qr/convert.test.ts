import type { WAMessage } from '@whiskeysockets/baileys';
import { describe, expect, it } from 'vitest';
import { convertMessage } from './convert.js';

const NUM = '919800000001';
const base = (over: Record<string, unknown> = {}): WAMessage =>
  ({ key: { remoteJid: '919876543210@s.whatsapp.net', id: 'ABC123DEF456', fromMe: false }, message: { conversation: 'hello' }, messageTimestamp: 1_800_000_000, pushName: 'Asha', ...over }) as WAMessage;
const ctx = (over = {}) => ({ businessNumberId: NUM, source: 'live' as const, ...over });

describe('converting WhatsApp messages', () => {
  it('converts a plain text message from a customer', async () => {
    const r = await convertMessage(base(), ctx());
    expect(r?.message).toMatchObject({
      externalId: 'ABC123DEF456',
      businessNumberId: NUM,
      direction: 'inbound',
      type: 'text',
      text: 'hello',
      source: 'live',
      contact: { phone: '+919876543210', name: 'Asha' },
      businessDisplayPhone: `+${NUM}`,
    });
    expect(r?.message.timestamp.toISOString()).toBe(new Date(1_800_000_000 * 1000).toISOString());
    expect(r?.hasMedia).toBe(false);
  });

  it('reads extended text and unwraps disappearing-message wrappers', async () => {
    const wrapped = base({ message: { ephemeralMessage: { message: { extendedTextMessage: { text: 'wrapped' } } } } });
    expect((await convertMessage(wrapped, ctx()))?.message.text).toBe('wrapped');
  });

  it('keeps media details and marks it as downloadable', async () => {
    const r = await convertMessage(base({ message: { documentMessage: { mimetype: 'application/pdf', fileName: 'quote.pdf', caption: 'Here' } } }), ctx());
    expect(r).toMatchObject({ hasMedia: true, message: { type: 'document', text: 'Here', mediaMimeType: 'application/pdf', mediaFilename: 'quote.pdf' } });
    const img = await convertMessage(base({ message: { imageMessage: { mimetype: 'image/jpeg' } } }), ctx());
    expect(img?.message).toMatchObject({ type: 'image', text: undefined });
  });

  it('labels a message sent from the phone as an echo, but leaves history alone', async () => {
    const mine = base({ key: { remoteJid: '919876543210@s.whatsapp.net', id: 'MINE1234', fromMe: true } });
    expect((await convertMessage(mine, ctx()))?.message).toMatchObject({ direction: 'outbound', source: 'echo', contact: { name: undefined } });
    expect((await convertMessage(mine, ctx({ source: 'history' })))?.message.source).toBe('history');
  });

  it('skips groups, status updates, channels, reactions and empty messages', async () => {
    for (const jid of ['120363@g.us', 'status@broadcast', '1203@newsletter', '123@broadcast']) {
      expect(await convertMessage(base({ key: { remoteJid: jid, id: 'X1234567' } }), ctx())).toBeNull();
    }
    expect(await convertMessage(base({ message: { reactionMessage: { text: '👍' } } }), ctx())).toBeNull();
    expect(await convertMessage(base({ message: { protocolMessage: { type: 0 } } }), ctx())).toBeNull();
    expect(await convertMessage(base({ message: null }), ctx())).toBeNull();
  });

  it('uses the phone WhatsApp supplies next to a LID address', async () => {
    const m = base({ key: { remoteJid: '99887766@lid', remoteJidAlt: '919876543210@s.whatsapp.net', id: 'LID12345', fromMe: false } });
    expect((await convertMessage(m, ctx()))?.message.contact).toMatchObject({ phone: '+919876543210', bsuid: 'lid:99887766' });
  });

  it('looks the phone up when only a LID is given, and falls back to the LID alone', async () => {
    const m = base({ key: { remoteJid: '99887766@lid', id: 'LID12345', fromMe: false } });
    const found = await convertMessage(m, ctx({ resolvePn: async () => '919811112222@s.whatsapp.net' }));
    expect(found?.message.contact.phone).toBe('+919811112222');
    const unknown = await convertMessage(m, ctx({ resolvePn: async () => null }));
    expect(unknown?.message.contact).toMatchObject({ phone: undefined, bsuid: 'lid:99887766' });
  });
});
