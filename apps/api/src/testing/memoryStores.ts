import { randomUUID } from 'node:crypto';
import {
  EmailTakenError,
  type AuditEntry,
  type Stores,
  type UserRecord,
  type UserWithHash,
} from '../modules/auth/store.js';

export type MemoryStores = Stores & { auditLog: AuditEntry[] };

const strip = ({ passwordHash: _passwordHash, ...user }: UserWithHash): UserRecord => user;

/** In-memory version of the database stores, for fast tests with no database. */
export function createMemoryStores(): MemoryStores {
  const users = new Map<string, UserWithHash>();
  const sessions = new Map<string, { userId: string; expiresAt: Date }>();
  const auditLog: AuditEntry[] = [];

  return {
    auditLog,
    users: {
      async findByEmail(email) {
        return [...users.values()].find((u) => u.email.toLowerCase() === email.toLowerCase()) ?? null;
      },
      async findById(id) {
        const u = users.get(id);
        return u ? strip(u) : null;
      },
      async list() {
        return [...users.values()].map(strip);
      },
      async create(input) {
        if ([...users.values()].some((u) => u.email.toLowerCase() === input.email.toLowerCase())) {
          throw new EmailTakenError();
        }
        const user: UserWithHash = {
          id: randomUUID(),
          email: input.email,
          name: input.name,
          role: input.role,
          isActive: true,
          createdAt: new Date(),
          passwordHash: input.passwordHash,
        };
        users.set(user.id, user);
        return strip(user);
      },
      async update(id, patch) {
        const u = users.get(id);
        if (!u) return null;
        if (patch.name !== undefined) u.name = patch.name;
        if (patch.role !== undefined) u.role = patch.role;
        if (patch.isActive !== undefined) u.isActive = patch.isActive;
        return strip(u);
      },
      async setPassword(id, passwordHash) {
        const u = users.get(id);
        if (u) u.passwordHash = passwordHash;
      },
      async countActiveAdmins() {
        return [...users.values()].filter((u) => u.role === 'admin' && u.isActive).length;
      },
    },
    sessions: {
      async create(userId, tokenHash, expiresAt) {
        sessions.set(tokenHash, { userId, expiresAt });
      },
      async findUserByTokenHash(tokenHash) {
        const s = sessions.get(tokenHash);
        if (!s || s.expiresAt.getTime() <= Date.now()) return null;
        const u = users.get(s.userId);
        return u && u.isActive ? strip(u) : null;
      },
      async delete(tokenHash) {
        sessions.delete(tokenHash);
      },
      async deleteAllForUser(userId) {
        for (const [hash, s] of sessions) if (s.userId === userId) sessions.delete(hash);
      },
    },
    audit: {
      async record(entry) {
        auditLog.push(entry);
      },
    },
  };
}
