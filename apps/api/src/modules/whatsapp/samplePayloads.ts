import { randomBytes } from 'node:crypto';

/** Builds payloads in the same shape WhatsApp really sends. Used by tests and the simulator. */

export interface InboundTextOptions {
  phoneNumberId: string;
  displayPhone?: string;
  wabaId?: string;
  waId: string;
  name?: string;
  text: string;
  messageId?: string;
  timestamp?: number;
}

export function newMessageId(): string {
  return `wamid.SIM${randomBytes(10).toString('hex').toUpperCase()}`;
}

export function buildInboundTextPayload(o: InboundTextOptions) {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: o.wabaId ?? 'SIM_WABA_ID',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: {
                display_phone_number: o.displayPhone ?? '15550000001',
                phone_number_id: o.phoneNumberId,
              },
              contacts: [{ profile: { name: o.name ?? 'Test Customer' }, wa_id: o.waId }],
              messages: [
                {
                  from: o.waId,
                  id: o.messageId ?? newMessageId(),
                  timestamp: String(o.timestamp ?? Math.floor(Date.now() / 1000)),
                  type: 'text',
                  text: { body: o.text },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

export interface StatusOptions {
  phoneNumberId: string;
  displayPhone?: string;
  wabaId?: string;
  messageId: string;
  recipientId: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  timestamp?: number;
}

export function buildStatusPayload(o: StatusOptions) {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: o.wabaId ?? 'SIM_WABA_ID',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: {
                display_phone_number: o.displayPhone ?? '15550000001',
                phone_number_id: o.phoneNumberId,
              },
              statuses: [
                {
                  id: o.messageId,
                  status: o.status,
                  timestamp: String(o.timestamp ?? Math.floor(Date.now() / 1000)),
                  recipient_id: o.recipientId,
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

export interface InboundMediaOptions extends Omit<InboundTextOptions, 'text'> {
  kind: 'image' | 'document';
  mediaId?: string;
  caption?: string;
  filename?: string;
  mimeType?: string;
}

export function buildInboundMediaPayload(o: InboundMediaOptions) {
  const payload = buildInboundTextPayload({ ...o, text: '' });
  const message = payload.entry[0]!.changes[0]!.value.messages[0]! as Record<string, unknown>;
  delete message.text;
  message.type = o.kind;
  message[o.kind] = {
    id: o.mediaId ?? `SIMMEDIA${randomBytes(6).toString('hex')}`,
    mime_type: o.mimeType ?? (o.kind === 'image' ? 'image/jpeg' : 'application/pdf'),
    ...(o.caption ? { caption: o.caption } : {}),
    ...(o.filename ? { filename: o.filename } : {}),
  };
  return payload;
}
