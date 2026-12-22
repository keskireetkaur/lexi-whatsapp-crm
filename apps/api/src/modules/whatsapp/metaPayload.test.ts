import { describe, expect, it } from 'vitest';
import { parseMetaWebhook } from './metaPayload.js';
import { buildInboundMediaPayload, buildInboundTextPayload, buildStatusPayload } from './samplePayloads.js';

describe('parseMetaWebhook', () => {
  it('reads a text message', () => {
    const events = parseMetaWebhook(
      buildInboundTextPayload({
        phoneNumberId: 'pn-1',
        displayPhone: '15551234567',
        waId: '919876543210',
        name: 'Asha',
        text: 'Hello',
        messageId: 'wamid.ONE',
        timestamp: 1_700_000_000,
      }),
    );
    expect(events).toHaveLength(1);
    const e = events[0]!;
    if (e.kind !== 'message') throw new Error('expected a message');
    expect(e.message).toMatchObject({
      externalId: 'wamid.ONE',
      businessNumberId: 'pn-1',
      businessDisplayPhone: '15551234567',
      direction: 'inbound',
      type: 'text',
      text: 'Hello',
      source: 'live',
      contact: { phone: '+919876543210', name: 'Asha' },
    });
    expect(e.message.timestamp.toISOString()).toBe('2023-11-14T22:13:20.000Z');
  });

  it('reads a delivery status', () => {
    const events = parseMetaWebhook(
      buildStatusPayload({ phoneNumberId: 'pn-1', messageId: 'wamid.OUT', recipientId: '919876543210', status: 'delivered' }),
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'status', status: { externalId: 'wamid.OUT', status: 'delivered' } });
  });

  it('reads images with captions, documents, location and reactions', () => {
    const base = buildInboundTextPayload({ phoneNumberId: 'pn-1', waId: '919876543210', text: 'x' });
    const value = base.entry[0]!.changes[0]!.value as unknown as { messages: unknown[] };
    value.messages = [
      { from: '919876543210', id: 'm1', timestamp: '1700000000', type: 'image', image: { id: 'media-1', caption: 'my contract' } },
      { from: '919876543210', id: 'm2', timestamp: '1700000001', type: 'document', document: { id: 'media-2', filename: 'nda.pdf' } },
      { from: '919876543210', id: 'm3', timestamp: '1700000002', type: 'location', location: { latitude: 1.5, longitude: 2.5, name: 'Office' } },
      { from: '919876543210', id: 'm4', timestamp: '1700000003', type: 'reaction', reaction: { emoji: '👍' } },
      { from: '919876543210', id: 'm5', timestamp: '1700000004', type: 'interactive', interactive: { button_reply: { title: 'Yes please' } } },
      { from: '919876543210', id: 'm6', timestamp: '1700000005', type: 'audio', audio: { id: 'media-3' } },
    ];
    const msgs = parseMetaWebhook(base).flatMap((e) => (e.kind === 'message' ? [e.message] : []));
    expect(msgs.map((m) => [m.type, m.text, m.mediaId])).toEqual([
      ['image', 'my contract', 'media-1'],
      ['document', 'nda.pdf', 'media-2'],
      ['other', '[Location] Office', undefined],
      ['other', '[Reaction] 👍', undefined],
      ['text', 'Yes please', undefined],
      ['audio', undefined, 'media-3'],
    ]);
  });

  it('keeps a customer who has a WhatsApp user ID but no usable phone number', () => {
    const p = buildInboundTextPayload({ phoneNumberId: 'pn-1', waId: 'US.13491208655302741918', text: 'hi' });
    const value = p.entry[0]!.changes[0]!.value as unknown as { messages: Array<Record<string, unknown>> };
    value.messages[0]!.from_user_id = 'US.13491208655302741918';
    const e = parseMetaWebhook(p)[0]!;
    if (e.kind !== 'message') throw new Error('expected a message');
    expect(e.message.contact.phone).toBeUndefined();
    expect(e.message.contact.bsuid).toBe('US.13491208655302741918');
  });

  it('skips messages it cannot attribute and never throws on junk', () => {
    expect(parseMetaWebhook(null)).toEqual([]);
    expect(parseMetaWebhook('nope')).toEqual([]);
    expect(parseMetaWebhook({ entry: 'x' })).toEqual([]);
    expect(parseMetaWebhook({ entry: [null, { changes: [{ field: 'messages', value: null }] }] })).toEqual([]);
    // no phone_number_id: we cannot tell which business number it is for
    const p = buildInboundTextPayload({ phoneNumberId: 'pn-1', waId: '919876543210', text: 'hi' });
    delete (p.entry[0]!.changes[0]!.value.metadata as Partial<{ phone_number_id: string }>).phone_number_id;
    expect(parseMetaWebhook(p)).toEqual([]);
  });

  it('ignores fields it does not handle yet', () => {
    const p = buildInboundTextPayload({ phoneNumberId: 'pn-1', waId: '919876543210', text: 'hi' });
    (p.entry[0]!.changes[0] as { field: string }).field = 'history';
    expect(parseMetaWebhook(p)).toEqual([]);
  });

  it('returns every message when one request carries several', () => {
    const p = buildInboundTextPayload({ phoneNumberId: 'pn-1', waId: '919876543210', text: 'one', messageId: 'a' });
    const value = p.entry[0]!.changes[0]!.value as unknown as { messages: unknown[] };
    value.messages.push({ from: '919876543210', id: 'b', timestamp: '1700000000', type: 'text', text: { body: 'two' } });
    expect(parseMetaWebhook(p)).toHaveLength(2);
  });

  it('keeps the file type and name of media messages', () => {
    const e = parseMetaWebhook(
      buildInboundMediaPayload({ phoneNumberId: 'pn-1', waId: '919876543210', kind: 'document', mediaId: 'm9', filename: 'nda.pdf' }),
    )[0]!;
    if (e.kind !== 'message') throw new Error('expected a message');
    expect(e.message).toMatchObject({ type: 'document', mediaId: 'm9', mediaMimeType: 'application/pdf', mediaFilename: 'nda.pdf', text: 'nda.pdf' });
  });
});
