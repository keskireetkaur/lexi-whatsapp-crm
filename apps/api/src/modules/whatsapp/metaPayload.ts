import { normalizePhone } from './phone.js';
import type { MessageType, NormalizedEvent, NormalizedMessage, NormalizedStatus } from './types.js';

/**
 * Reads the JSON that WhatsApp's Cloud API sends to the webhook and returns
 * provider-neutral events. Anything unexpected is skipped instead of throwing, so one odd
 * message can never block the good ones that arrived in the same request.
 *
 * Batch 1.2 handles the "messages" field (incoming messages and status updates).
 * Echoes of phone-sent messages and history sync arrive in Batch 1.3 / 1.5.
 */

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function toDate(v: unknown): Date {
  const seconds = Number(v);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : new Date();
}

interface Extracted {
  type: MessageType;
  text?: string;
  mediaId?: string;
  mimeType?: string;
  filename?: string;
}

function extractContent(m: Obj): Extracted {
  const type = str(m.type) ?? 'unknown';
  const body = isObj(m[type]) ? (m[type] as Obj) : {};

  switch (type) {
    case 'text':
      return { type: 'text', text: str(body.body) };
    case 'image':
    case 'video':
      return { type, text: str(body.caption), mediaId: str(body.id), mimeType: str(body.mime_type) };
    case 'audio':
      return { type: 'audio', mediaId: str(body.id), mimeType: str(body.mime_type) };
    case 'document':
      return {
        type: 'document',
        text: str(body.caption) ?? str(body.filename),
        mediaId: str(body.id),
        mimeType: str(body.mime_type),
        filename: str(body.filename),
      };
    case 'sticker':
      return { type: 'other', text: '[Sticker]', mediaId: str(body.id), mimeType: str(body.mime_type) };
    case 'button':
      return { type: 'text', text: str(body.text) };
    case 'interactive': {
      const reply = isObj(body.button_reply) ? body.button_reply : isObj(body.list_reply) ? body.list_reply : {};
      return { type: 'text', text: str((reply as Obj).title) };
    }
    case 'location': {
      const label = [str(body.name), str(body.address)].filter(Boolean).join(', ');
      return { type: 'other', text: `[Location] ${label || `${String(body.latitude)}, ${String(body.longitude)}`}` };
    }
    case 'contacts':
      return { type: 'other', text: '[Shared contact]' };
    case 'reaction':
      return { type: 'other', text: `[Reaction] ${str(body.emoji) ?? ''}`.trim() };
    default:
      return { type: 'other', text: '[Unsupported message type]' };
  }
}

const STATUSES = new Set(['sent', 'delivered', 'read', 'failed']);

export function parseMetaWebhook(payload: unknown): NormalizedEvent[] {
  const events: NormalizedEvent[] = [];
  if (!isObj(payload)) return events;

  for (const entry of arr(payload.entry)) {
    if (!isObj(entry)) continue;
    for (const change of arr(entry.changes)) {
      if (!isObj(change) || change.field !== 'messages' || !isObj(change.value)) continue;
      const value = change.value;
      const metadata = isObj(value.metadata) ? value.metadata : {};
      const businessNumberId = str(metadata.phone_number_id);
      if (!businessNumberId) continue; // cannot tell which of Lexi's numbers this is for
      const businessDisplayPhone = str(metadata.display_phone_number);

      // Customer names come in a separate "contacts" list, matched to messages by wa_id.
      const profiles = new Map<string, { name?: string; bsuid?: string }>();
      for (const c of arr(value.contacts)) {
        if (!isObj(c)) continue;
        const waId = str(c.wa_id);
        if (!waId) continue;
        profiles.set(waId, {
          name: isObj(c.profile) ? str(c.profile.name) : undefined,
          bsuid: str(c.user_id),
        });
      }

      for (const m of arr(value.messages)) {
        if (!isObj(m)) continue;
        const externalId = str(m.id);
        const from = str(m.from);
        if (!externalId || !from) continue;
        const profile = profiles.get(from);
        const phone = normalizePhone(from);
        const bsuid = str(m.from_user_id) ?? profile?.bsuid;
        if (!phone && !bsuid) continue; // no way to identify the customer
        const content = extractContent(m);
        const message: NormalizedMessage = {
          externalId,
          businessNumberId,
          businessDisplayPhone,
          direction: 'inbound',
          contact: { phone, bsuid, name: profile?.name },
          type: content.type,
          text: content.text,
          mediaId: content.mediaId,
          mediaMimeType: content.mimeType,
          mediaFilename: content.filename,
          timestamp: toDate(m.timestamp),
          source: 'live',
          raw: m,
        };
        events.push({ kind: 'message', message });
      }

      for (const s of arr(value.statuses)) {
        if (!isObj(s)) continue;
        const externalId = str(s.id);
        const status = str(s.status);
        if (!externalId || !status || !STATUSES.has(status)) continue;
        const firstError = arr(s.errors).find(isObj) as Obj | undefined;
        const st: NormalizedStatus = {
          externalId,
          status: status as NormalizedStatus['status'],
          timestamp: toDate(s.timestamp),
          errorMessage: firstError ? (str(firstError.message) ?? str(firstError.title)) : undefined,
        };
        events.push({ kind: 'status', status: st });
      }
    }
  }
  return events;
}
