export type Role = 'admin' | 'manager' | 'agent';
export const ROLES: readonly Role[] = ['admin', 'manager', 'agent'];

export interface UserRecord {
  id: string;
  email: string;
  name: string;
  role: Role;
  isActive: boolean;
  createdAt: Date;
}

export interface UserWithHash extends UserRecord {
  passwordHash: string;
}

export class EmailTakenError extends Error {
  constructor() {
    super('A user with this email already exists');
  }
}

export interface UserStore {
  findByEmail(email: string): Promise<UserWithHash | null>;
  findById(id: string): Promise<UserRecord | null>;
  list(): Promise<UserRecord[]>;
  /** Throws EmailTakenError if the email is already used. */
  create(input: { email: string; name: string; passwordHash: string; role: Role }): Promise<UserRecord>;
  update(id: string, patch: { name?: string; role?: Role; isActive?: boolean }): Promise<UserRecord | null>;
  setPassword(id: string, passwordHash: string): Promise<void>;
  countActiveAdmins(): Promise<number>;
}

export interface SessionStore {
  create(userId: string, tokenHash: string, expiresAt: Date): Promise<void>;
  /** Returns the user only if the session exists, is not expired, and the user is active. */
  findUserByTokenHash(tokenHash: string): Promise<UserRecord | null>;
  delete(tokenHash: string): Promise<void>;
  deleteAllForUser(userId: string): Promise<void>;
}

export interface AuditEntry {
  actorUserId: string | null;
  action: string;
  entityType?: string;
  entityId?: string;
  details?: unknown;
}

export interface AuditStore {
  record(entry: AuditEntry): Promise<void>;
}

export interface Stores {
  users: UserStore;
  sessions: SessionStore;
  audit: AuditStore;
}
