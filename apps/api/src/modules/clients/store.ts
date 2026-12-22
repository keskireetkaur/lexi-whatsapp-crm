export interface ContactRow {
  id: string;
  phone: string | null;
  /** WhatsApp's internal id, when the phone is not known. */
  bsuid: string | null;
  label: string | null;
  isPrimary: boolean;
  conversationCount: number;
}

export interface ClientInfo {
  customerId: string;
  name: string | null;
  owner: { id: string; name: string } | null;
  /** Every WhatsApp number linked to this client. */
  contacts: ContactRow[];
}

export type AddContactResult =
  | { result: 'ok'; contact: ContactRow }
  | { result: 'merged'; contact: ContactRow; mergedCustomerName: string | null; movedConversations: number }
  | { result: 'no_customer' }
  | { result: 'already_linked' }
  /** The number already belongs to a different client. Linking it needs the caller to confirm a merge. */
  | { result: 'in_use'; other: { id: string; name: string | null; conversationCount: number } };

export type RemoveContactResult = 'ok' | 'not_found' | 'primary' | 'has_chats';

export interface ClientStore {
  get(customerId: string): Promise<ClientInfo | null>;
  /** Sets or clears (null) the assigned employee. Returns null if the client does not exist. */
  setOwner(customerId: string, ownerId: string | null): Promise<{ previousOwnerId: string | null; customerName: string | null } | null>;
  /**
   * Links another WhatsApp number to the client. If that number already has its own client profile and `merge` is true,
   * that profile is folded into this one (chats, notes, numbers move over), so no duplicate profile is left behind.
   */
  addContact(customerId: string, input: { phone: string; label: string | null }, merge: boolean): Promise<AddContactResult>;
  /** The main number and numbers that already have chats cannot be removed (that would orphan chat history). */
  removeContact(customerId: string, contactId: string): Promise<RemoveContactResult>;
}
