import { isJidBroadcast, isJidGroup, isJidNewsletter, isLidUser, jidDecode, normalizeMessageContent, toNumber, type WAMessage } from '@whiskeysockets/baileys';
import { normalizePhone } from '../phone.js';
import type { MessageSource, MessageType, NormalizedMessage } from '../types.js';

export interface ConvertContext {
  /** Digits of the Lexi number the message belongs to. */
  businessNumberId: string;
  source: MessageSource;
  /** Looks up the phone behind a WhatsApp "LID" address, when WhatsApp did not include it. */
  resolvePn?: (lidJid: string) => Promise<string | null | undefined>;
}

export interface Converted {
  message: NormalizedMessage;
  /** True for image, video, audio and document messages whose file can be downloaded. */
  hasMedia: boolean;
}

const asText = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);

/** Reads what kind of message this is, and its text. Returns null for things we do not store (reactions, protocol messages...). */
function readContent(msg: WAMessage): { type: MessageType; text?: string; mime?: string; filename?: string; hasMedia: boolean } | null {
  const c = normalizeMessageContent(msg.message);
  if (!c) return null;
  if (asText(c.conversation)) return { type: 'text', text: c.conversation!, hasMedia: false };
  if (asText(c.extendedTextMessage?.text)) return { type: 'text', text: c.extendedTextMessage!.text!, hasMedia: false };
  if (c.imageMessage) return { type: 'image', text: asText(c.imageMessage.caption), mime: asText(c.imageMessage.mimetype), hasMedia: true };
  if (c.videoMessage) return { type: 'video', text: asText(c.videoMessage.caption), mime: asText(c.videoMessage.mimetype), hasMedia: true };
  if (c.audioMessage) return { type: 'audio', mime: asText(c.audioMessage.mimetype), hasMedia: true };
  if (c.documentMessage) {
    return {
      type: 'document',
      text: asText(c.documentMessage.caption),
      mime: asText(c.documentMessage.mimetype),
      filename: asText(c.documentMessage.fileName),
      hasMedia: true,
    };
  }
  if (c.stickerMessage) return { type: 'other', text: '[Sticker]', hasMedia: false };
  if (c.locationMessage || c.liveLocationMessage) return { type: 'other', text: '[Location]', hasMedia: false };
  if (c.contactMessage || c.contactsArrayMessage) return { type: 'other', text: '[Contact card]', hasMedia: false };
  if (c.pollCreationMessage) return { type: 'other', text: '[Poll]', hasMedia: false };
  return null; // reactions, deletions, key exchange, etc.
}

/** Turns one Baileys message into our provider-neutral shape, or null if it should be skipped. */
export async function convertMessage(msg: WAMessage, ctx: ConvertContext): Promise<Converted | null> {
  const jid = msg.key.remoteJid;
  const externalId = msg.key.id;
  if (!jid || !externalId) return null;
  // Groups, broadcast lists, status updates and channels are out of scope.
  if (isJidGroup(jid) || isJidBroadcast(jid) || isJidNewsletter(jid) || jid === 'status@broadcast') return null;

  const content = readContent(msg);
  if (!content) return null;

  let pnJid: string | undefined;
  let lid: string | undefined;
  if (jid.endsWith('@s.whatsapp.net')) {
    pnJid = jid;
  } else if (isLidUser(jid)) {
    lid = jid;
    const alt = msg.key.remoteJidAlt;
    if (alt?.endsWith('@s.whatsapp.net')) pnJid = alt;
    else {
      const found = await ctx.resolvePn?.(jid).catch(() => undefined);
      if (found) pnJid = found.includes('@') ? found : `${found}@s.whatsapp.net`;
    }
  } else {
    return null;
  }

  const phone = pnJid ? normalizePhone(jidDecode(pnJid)?.user) : undefined;
  const bsuid = lid ? `lid:${jidDecode(lid)?.user}` : undefined;
  if (!phone && !bsuid) return null;

  const fromMe = Boolean(msg.key.fromMe);
  const seconds = toNumber(msg.messageTimestamp as number | undefined);
  const message: NormalizedMessage = {
    externalId,
    businessNumberId: ctx.businessNumberId,
    direction: fromMe ? 'outbound' : 'inbound',
    contact: { phone, bsuid, name: fromMe ? undefined : asText(msg.pushName) },
    type: content.type,
    text: content.text,
    mediaMimeType: content.mime,
    mediaFilename: content.filename,
    timestamp: seconds > 0 ? new Date(seconds * 1000) : new Date(),
    // Something we sent from the phone itself is an "echo" of our own reply.
    source: fromMe && ctx.source === 'live' ? 'echo' : ctx.source,
    businessDisplayPhone: `+${ctx.businessNumberId}`,
    // Kept small: the address is needed later to send read receipts.
    raw: { key: { remoteJid: jid, id: externalId, fromMe }, pushName: msg.pushName ?? null },
  };
  return { message, hasMedia: content.hasMedia };
}
