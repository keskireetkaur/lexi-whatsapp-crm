/**
 * Provider-neutral WhatsApp shapes.
 * The rest of the app (inbox, customers, pipeline, AI) ONLY uses these types,
 * never Meta's raw payloads. That is what lets us swap the connection method later.
 */

export type MessageType = 'text' | 'image' | 'document' | 'audio' | 'video' | 'other';

/** Where the message came from: a live webhook, a history import, or sent outside our system. */
export type MessageSource = 'live' | 'history' | 'echo';

export interface ContactRef {
  /** Normalized phone number. May be missing: WhatsApp can omit it for some users. */
  phone?: string;
  /** WhatsApp business-scoped user ID, when provided. */
  bsuid?: string;
  name?: string;
}

export interface NormalizedMessage {
  /** The provider's unique message ID. Used to prevent duplicates. */
  externalId: string;
  /** Which of Lexi's numbers this belongs to (provider's phone number ID). */
  businessNumberId: string;
  direction: 'inbound' | 'outbound';
  contact: ContactRef;
  type: MessageType;
  text?: string;
  mediaId?: string;
  mediaMimeType?: string;
  mediaFilename?: string;
  timestamp: Date;
  source: MessageSource;
  /** The business number's own display phone, when the provider includes it. */
  businessDisplayPhone?: string;
  /** The provider's original message object, kept for debugging. */
  raw?: unknown;
}

export interface NormalizedStatus {
  externalId: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  timestamp: Date;
  errorMessage?: string;
}

export type NormalizedEvent =
  | { kind: 'message'; message: NormalizedMessage }
  | { kind: 'status'; status: NormalizedStatus };

export interface SendTextInput {
  businessNumberId: string;
  /** A phone number (digits) or, for QR-linked numbers, a full WhatsApp address such as "1234@lid". */
  to: string;
  text: string;
  /** Our own id for this message. A retry re-sends the same id so WhatsApp can recognise a duplicate. */
  clientMessageId?: string;
}

export interface SendTemplateInput {
  businessNumberId: string;
  to: string;
  templateName: string;
  languageCode: string;
  variables: string[];
}

export interface NumberCheck {
  /** The number as WhatsApp shows it, e.g. "+1 555 179 7781". */
  displayPhone: string;
  /** The verified business name, when the provider returns one. */
  verifiedName?: string;
}

export interface WhatsAppProvider {
  readonly name: string;
  /** False for QR-linked numbers: there is no 24-hour reply rule, so replies are always allowed. Default: true. */
  readonly enforcesServiceWindow?: boolean;
  /** Sends read receipts so the customer sees blue ticks. Only some providers support it. */
  markRead?(input: { businessNumberId: string; keys: { externalId: string; remoteJid: string | null; to: string }[] }): Promise<void>;
  /** Checks that an incoming webhook really came from the provider. */
  verifyRequest(headers: Record<string, string | string[] | undefined>, rawBody: string): boolean;
  /** Turns a raw webhook body into provider-neutral events. */
  parseWebhook(payload: unknown): NormalizedEvent[];
  sendText(input: SendTextInput): Promise<{ externalId: string }>;
  /** Sends a pre-approved template message. Needed to message someone outside the 24-hour window. Charged by Meta. */
  sendTemplate(input: SendTemplateInput): Promise<{ externalId: string }>;
  /** Asks the provider whether we can use this number (right ID, token allowed to use it). Throws with a readable message if not. */
  checkNumber(providerNumberId: string): Promise<NumberCheck>;
  /** Fetches the actual file behind a media message. Media is downloaded on demand, not copied at receive time. */
  downloadMedia(mediaId: string): Promise<DownloadedMedia>;
}

export interface DownloadedMedia {
  data: Buffer;
  mimeType: string;
}
