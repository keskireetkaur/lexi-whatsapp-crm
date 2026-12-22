import type { Computed, CustomerSignals, Level, Rules } from './rules.js';

export interface SignalRow extends CustomerSignals {
  customerId: string;
  stored: { priority: Level; score: number; reason: string | null };
}

export interface QueueRow {
  conversationId: string;
  customerId: string;
  customerName: string | null;
  contactPhone: string | null;
  numberLabel: string;
  ownerId: string | null;
  ownerName: string | null;
  priority: Level;
  score: number;
  reason: string | null;
  overridden: boolean;
  awaitingSince: Date;
  overdueFollowUps: number;
}

export interface PriorityStore {
  getRules(): Promise<Rules>;
  setRules(r: Rules): Promise<void>;
  /** The inputs for scoring: all customers, or just these. */
  loadSignals(now: Date, customerIds?: string[]): Promise<SignalRow[]>;
  /** Saves a recomputed priority when something changed; logs level changes. Returns true if anything was written. */
  apply(row: SignalRow, c: Computed): Promise<boolean>;
  setOverride(customerId: string, o: { level: Level; reason: string; byId: string; until: Date | null }): Promise<{ before: Level } | null>;
  clearOverride(customerId: string): Promise<{ before: Level } | null>;
  /** Chats waiting for a reply, most urgent customer first. */
  queue(now: Date): Promise<QueueRow[]>;
  stageAndTagNames(): Promise<{ stages: string[]; tags: string[] }>;
}
