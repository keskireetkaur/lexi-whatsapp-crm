export interface StageRow {
  id: string;
  name: string;
  position: number;
  isActive: boolean;
  customerCount: number;
}

export interface TagRow {
  id: string;
  name: string;
  isActive: boolean;
  customerCount: number;
}

export interface CustomerDetail {
  id: string;
  name: string | null;
  organization: string | null;
  email: string | null;
  phone: string | null;
  notes: string | null;
  stageId: string;
  stageName: string;
  priority: string;
  priorityReason: string | null;
  priorityOverridden: boolean;
  /** The first agent who replied to this customer (managers and admins never count). */
  openedByName: string | null;
  lastInteractionAt: Date | null;
  createdAt: Date;
  tags: { id: string; name: string }[];
  conversations: { id: string; numberLabel: string; status: string; unreadCount: number; lastMessageAt: Date | null }[];
}

export interface PipelineCard {
  id: string;
  name: string | null;
  organization: string | null;
  phone: string | null;
  stageId: string;
  priority: string;
  lastInteractionAt: Date | null;
  unreadCount: number;
  tags: { id: string; name: string }[];
  numbers: string[];
  /** All the client's WhatsApp numbers. */
  contactPhones: string[];
  ownerId: string | null;
  ownerName: string | null;
  /** The conversation to open from the board (the one with the latest activity). */
  conversationId: string | null;
}

export interface PipelineFilter {
  numberId?: string;
  tagId?: string;
  q?: string;
  /** Only clients assigned to this employee. */
  ownerId?: string;
}

export interface HistoryEntry {
  kind: 'stage' | 'tag';
  at: Date;
  actorType: 'user' | 'ai' | 'system';
  actorName: string | null;
  /** Stage: the reason given. Tag: "added" or "removed". */
  detail: string | null;
  /** Stage: the previous stage. */
  fromName: string | null;
  /** Stage: the new stage. Tag: the tag name. */
  toName: string;
}

export type SetStageResult = 'ok' | 'unchanged' | 'no_customer' | 'no_stage';
export type TagChangeResult = 'ok' | 'unchanged' | 'no_customer' | 'no_tag';
export type StageAdminResult = 'ok' | 'not_found' | 'in_use' | 'last_active' | 'name_taken';

export interface CustomerStore {
  get(id: string): Promise<CustomerDetail | null>;
  update(id: string, patch: { name?: string | null; organization?: string | null; email?: string | null; notes?: string | null }): Promise<boolean>;
  setStage(id: string, stageId: string, actorUserId: string, reason: string | null): Promise<SetStageResult>;
  addTag(id: string, tagId: string, actorUserId: string): Promise<TagChangeResult>;
  removeTag(id: string, tagId: string, actorUserId: string): Promise<TagChangeResult>;
  history(id: string): Promise<HistoryEntry[]>;
  pipeline(filter: PipelineFilter): Promise<PipelineCard[]>;

  // Lists an admin can change.
  listStages(): Promise<StageRow[]>;
  createStage(name: string): Promise<{ result: 'ok' | 'name_taken'; stage?: StageRow }>;
  updateStage(id: string, patch: { name?: string; isActive?: boolean }): Promise<StageAdminResult>;
  moveStage(id: string, direction: 'up' | 'down'): Promise<StageAdminResult>;
  listTags(): Promise<TagRow[]>;
  createTag(name: string): Promise<{ result: 'ok' | 'name_taken'; tag?: TagRow }>;
  updateTag(id: string, patch: { name?: string; isActive?: boolean }): Promise<StageAdminResult>;
}
