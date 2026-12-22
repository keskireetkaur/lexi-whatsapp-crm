export interface FollowUpRow {
  id: string;
  customerId: string;
  customerName: string | null;
  customerPhone: string | null;
  conversationId: string | null;
  assigneeId: string | null;
  assigneeName: string | null;
  createdByName: string | null;
  description: string;
  dueAt: Date;
  status: 'pending' | 'done' | 'cancelled';
  snoozedCount: number;
  completedAt: Date | null;
  completedByName: string | null;
  createdAt: Date;
}

export type FollowUpView = 'overdue' | 'today' | 'upcoming' | 'done' | 'open';

export interface FollowUpStore {
  create(input: { customerId: string; conversationId: string | null; assigneeId: string; description: string; dueAt: Date; createdById: string }): Promise<FollowUpRow | null>;
  get(id: string): Promise<FollowUpRow | null>;
  /** `view` open = everything pending. Overdue first, then by due date. */
  list(filter: { view: FollowUpView; assigneeId?: string; customerId?: string; now: Date; endOfToday: Date }): Promise<FollowUpRow[]>;
  /** Pending only. Returns false if it was already finished by someone else. */
  complete(id: string, userId: string): Promise<boolean>;
  snooze(id: string, dueAt: Date): Promise<boolean>;
  reassign(id: string, assigneeId: string): Promise<boolean>;
  /** Pending follow-ups that are due now, for reminders. */
  listDue(now: Date): Promise<FollowUpRow[]>;
  customerExists(id: string): Promise<boolean>;
}
