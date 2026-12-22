export const FLAGS = ['attention', 'clarification', 'follow_up', 'input_needed'] as const;
export type Flag = (typeof FLAGS)[number];

export interface NoteRow {
  id: string;
  customerId: string;
  conversationId: string | null;
  /** Set when the note is attached to one particular message. */
  messageId: string | null;
  flag: Flag | null;
  resolvedAt: Date | null;
  resolvedByName: string | null;
  authorId: string;
  authorName: string;
  body: string;
  createdAt: Date;
  /** Colleagues tagged on this note, and who tagged them. */
  mentions: { id: string; name: string; taggedById: string | null; taggedByName: string | null }[];
}

export interface ConversationContext {
  conversationId: string;
  customerId: string;
  customerName: string | null;
  ownerId: string | null;
}

export interface MessageContext extends ConversationContext {
  messageId: string;
  direction: 'inbound' | 'outbound';
  preview: string | null;
}

/**
 * Internal team notes. They live in their own tables, are shown only inside the CRM, and are never passed to a
 * WhatsApp provider, so a customer can never receive them.
 */
export interface NotesStore {
  conversationContext(conversationId: string): Promise<ConversationContext | null>;
  messageContext(messageId: string): Promise<MessageContext | null>;
  create(input: { customerId: string; conversationId: string; messageId?: string | null; flag?: Flag | null; authorId: string; body: string; mentionUserIds: string[] }): Promise<NoteRow>;
  /** Marks a flag/comment resolved (userId) or open again (null). */
  setResolved(id: string, userId: string | null): Promise<boolean>;
  listForConversation(conversationId: string): Promise<NoteRow[]>;
  get(id: string): Promise<NoteRow | null>;
  delete(id: string): Promise<boolean>;
}
