export interface NumberRow {
  id: string;
  label: string;
  displayPhone: string;
  provider: string;
  providerNumberId: string;
  status: 'pending' | 'connected' | 'disconnected';
  conversationCount: number;
  lastMessageAt: Date | null;
}

export interface NumberStore {
  list(): Promise<NumberRow[]>;
  get(id: string): Promise<NumberRow | null>;
  /** Adds the number, or if we already know it (e.g. it was auto-added by a first message) updates it. Always ends "connected". */
  connect(input: { label: string; displayPhone: string; provider: string; providerNumberId: string }): Promise<NumberRow>;
  setStatus(id: string, status: NumberRow['status']): Promise<void>;
  rename(id: string, label: string): Promise<void>;
  /**
   * Permanently removes the number together with its conversations and messages.
   * Customers are kept (they may have chats on other numbers); only their "first contact number" is cleared.
   */
  remove(id: string): Promise<void>;
}
