export type NotificationType = 'unanswered_message' | 'mention' | 'flag' | 'assignment' | 'follow_up' | 'new_message' | 'number_down';

export interface NotificationRow {
  id: string;
  type: string;
  title: string;
  body: string | null;
  /** Where clicking it goes, e.g. "conversation:<uuid>". */
  link: string | null;
  readAt: Date | null;
  createdAt: Date;
}

export interface NewNotification {
  userId: string;
  type: NotificationType;
  title: string;
  body?: string | null;
  link?: string | null;
  /** The same key for the same user is stored only once. */
  dedupeKey?: string;
}

/** Internal in-app notifications for employees. Nothing here is ever sent to a customer. */
export interface NotificationStore {
  /** Returns false when a notification with the same dedupeKey already exists. */
  create(n: NewNotification): Promise<boolean>;
  list(userId: string, limit: number): Promise<{ notifications: NotificationRow[]; unread: number }>;
  markRead(userId: string, id: string): Promise<boolean>;
  markAllRead(userId: string): Promise<number>;
}
