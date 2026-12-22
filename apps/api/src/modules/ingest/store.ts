import type { NormalizedMessage, NormalizedStatus } from '../whatsapp/types.js';

export interface IngestResult {
  /** "duplicate" means this exact WhatsApp message was already saved, so nothing changed. */
  outcome: 'stored' | 'duplicate';
  customerId: string;
  conversationId: string;
  customerCreated: boolean;
  conversationCreated: boolean;
  /**
   * The phone number matched one customer and the WhatsApp user ID matched a different one.
   * We keep the phone match and do not merge automatically. An admin merge tool comes later.
   */
  identityConflict: boolean;
}

export type StatusOutcome = 'updated' | 'ignored' | 'not_found';

export interface MediaInfo {
  mediaId: string;
  mimeType: string | null;
  filename: string | null;
}

export interface IngestedMessageRow {
  messageId: string;
  conversationId: string;
  externalId: string | null;
  direction: 'inbound' | 'outbound';
  type: string;
  body: string | null;
  status: string;
  mediaId: string | null;
  source: string;
  sentAt: Date;
  customerName: string | null;
  customerPhone: string | null;
  numberLabel: string;
  conversationStatus: string;
  unreadCount: number;
}

export interface IngestCounts {
  businessNumbers: number;
  customers: number;
  conversations: number;
  messages: number;
}

export interface IngestStore {
  /** Saves one message, creating the business number, customer and conversation if needed. Safe to repeat. */
  ingestMessage(message: NormalizedMessage, provider: string): Promise<IngestResult>;
  /**
   * Applies a delivery update (sent / delivered / read / failed) to one of OUR outgoing messages.
   * Statuses only move forward, so a late "sent" never undoes "read".
   * "not_found" = we have no outgoing message with that ID; "ignored" = it was out of date.
   */
  applyStatus(status: NormalizedStatus): Promise<StatusOutcome>;
  /** Looks up the file details for a media message, or null if the message has none. */
  findMedia(messageId: string): Promise<MediaInfo | null>;
  listRecentMessages(limit: number): Promise<IngestedMessageRow[]>;
  counts(): Promise<IngestCounts>;
}
