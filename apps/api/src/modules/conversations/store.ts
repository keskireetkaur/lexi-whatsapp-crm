export interface ConversationSummary {
  id: string;
  customerId: string;
  customerName: string | null;
  customerPhone: string | null;
  /** False when we have neither a phone nor a WhatsApp address for this chat, so replying is impossible. */
  hasAddress: boolean;
  /** The client number this chat is with (a client can have several). */
  contactPhone: string | null;
  contactLabel: string | null;
  /** The employee this client is assigned to. */
  ownerId: string | null;
  ownerName: string | null;
  /** The client's priority (critical = P1 ... low = P4) and the plain-words reason for it. */
  priority: string;
  priorityReason: string | null;
  numberId: string;
  numberLabel: string;
  numberStatus: string;
  status: string;
  unreadCount: number;
  lastMessageAt: Date | null;
  lastInboundAt: Date | null;
  lastMessagePreview: string | null;
  lastMessageDirection: 'inbound' | 'outbound' | null;
}

export interface ThreadMessage {
  id: string;
  direction: 'inbound' | 'outbound';
  type: string;
  body: string | null;
  status: string;
  source: string;
  sentAt: Date;
  hasMedia: boolean;
  mediaFilename: string | null;
  error: string | null;
  sentByName: string | null;
}

export interface ConversationFilter {
  numberId?: string;
  status?: string;
  q?: string;
  /** Only clients assigned to this employee. */
  ownerId?: string;
  /** Only chats of this client. */
  customerId?: string;
  limit: number;
}

export interface ConversationStore {
  list(filter: ConversationFilter): Promise<ConversationSummary[]>;
  get(id: string): Promise<ConversationSummary | null>;
  /** The latest `limit` messages, oldest first. */
  messages(conversationId: string, limit: number): Promise<ThreadMessage[]>;
  markRead(id: string): Promise<boolean>;
  /** Marks the conversation resolved. Returns false if it does not exist. */
  resolve(id: string): Promise<boolean>;
  /**
   * Brings a resolved conversation back: "needs reply" if the customer spoke last,
   * "waiting for customer" if we did, "new" if nobody has written yet. Returns false if it does not exist.
   */
  reopen(id: string): Promise<boolean>;
  latestOutboundExternalId(conversationId: string): Promise<string | null>;
}
