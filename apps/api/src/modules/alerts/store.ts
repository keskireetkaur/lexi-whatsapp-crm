import type { Thresholds } from './thresholds.js';

/** A conversation whose latest customer message has not been answered. */
export interface AwaitingRow {
  conversationId: string;
  customerId: string;
  customerName: string | null;
  contactPhone: string | null;
  numberLabel: string;
  ownerId: string | null;
  ownerName: string | null;
  /** When the oldest unanswered customer message arrived. */
  awaitingSince: Date;
  /** The highest level already notified for this wait. */
  alertLevel: number;
}

export interface DownNumber {
  id: string;
  label: string;
  displayPhone: string | null;
  /** When its status last changed, i.e. when it went down. */
  since: Date;
}

export interface AlertStore {
  /** WhatsApp numbers that are currently disconnected. */
  listDownNumbers(): Promise<DownNumber[]>;
  /** Every open conversation waiting for a reply (resolved chats and disconnected numbers excluded). */
  listAwaiting(): Promise<AwaitingRow[]>;
  /** Records that a level was reached. Succeeds only if it is higher than before and the same message is still waiting. */
  raiseLevel(conversationId: string, level: number, awaitingSince: Date): Promise<boolean>;
  getThresholds(): Promise<Thresholds>;
  setThresholds(t: Thresholds): Promise<void>;
}
