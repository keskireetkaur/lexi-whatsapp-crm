export interface SendTarget {
  conversationId: string;
  customerId: string;
  /** E.164 like +919876543210. Null if we only know the customer by WhatsApp user ID. */
  customerPhone: string | null;
  /** The chat's own WhatsApp address from its latest message (e.g. "1234@lid"). Lets us reply when there is no phone. */
  remoteJid?: string | null;
  /** The provider's ID for the Lexi number this conversation belongs to. */
  providerNumberId: string;
  numberStatus: string;
  lastInboundAt: Date | null;
}

export interface RetryInfo {
  messageId: string;
  conversationId: string;
  body: string;
  status: string;
  /** Still "pending" after 2 minutes: the send was interrupted (e.g. a restart). */
  isStalePending?: boolean;
  /** Template messages cannot be rebuilt from the saved text. */
  isTemplate: boolean;
}

export interface OutboundStore {
  getSendTarget(conversationId: string): Promise<SendTarget | null>;
  /**
   * Saves the outgoing message as "pending" BEFORE we contact WhatsApp, so it is never lost
   * and always has a sender. WhatsApp's own ID is added once the send succeeds.
   */
  createPending(input: { conversationId: string; userId: string; body: string }): Promise<{ messageId: string; clientRef?: string }>;
  /** What a retry needs to know about a message. Null if there is no such dashboard-sent message. */
  getMessageForRetry(messageId: string): Promise<RetryInfo | null>;
  /**
   * Atomically turns a FAILED (or interrupted) message back into "pending". Returns null if it is not retryable, so two
   * quick clicks can never send it twice. Reuses the same row: no duplicate message.
   */
  beginRetry(messageId: string): Promise<{ clientRef?: string } | null>;
  /** Records WhatsApp's ID, marks the message sent, and updates the conversation (now waiting on the customer). */
  markSent(messageId: string, externalId: string): Promise<void>;
  markFailed(messageId: string, error: string): Promise<void>;
  /**
   * QR-linked numbers: replying marks the chat read for everyone. Clears the unread count and returns
   * the customer's recent messages so read receipts (blue ticks) can be sent.
   */
  markConversationRead?(conversationId: string): Promise<{ externalId: string; remoteJid: string | null }[]>;
  getSetting(key: string): Promise<unknown>;
  setSetting(key: string, value: unknown): Promise<void>;
}
