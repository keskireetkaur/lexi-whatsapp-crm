import type { Pool } from '../../db/pool.js';
import {
  EmailTakenError,
  type Role,
  type Stores,
  type UserRecord,
  type UserWithHash,
} from './store.js';

type UserRow = {
  id: string;
  email: string;
  name: string;
  role: Role;
  is_active: boolean;
  created_at: Date;
};
type UserWithHashRow = UserRow & { password_hash: string };

const COLUMNS = 'id, email, name, role, is_active, created_at';

const toUser = (r: UserRow): UserRecord => ({
  id: r.id,
  email: r.email,
  name: r.name,
  role: r.role,
  isActive: r.is_active,
  createdAt: r.created_at,
});

export function createPgStores(pool: Pool): Stores {
  return {
    users: {
      async findByEmail(email) {
        const res = await pool.query<UserWithHashRow>(
          `SELECT ${COLUMNS}, password_hash FROM users WHERE lower(email) = lower($1)`,
          [email],
        );
        const row = res.rows[0];
        if (!row) return null;
        const user: UserWithHash = { ...toUser(row), passwordHash: row.password_hash };
        return user;
      },

      async findById(id) {
        const res = await pool.query<UserRow>(`SELECT ${COLUMNS} FROM users WHERE id = $1`, [id]);
        const row = res.rows[0];
        return row ? toUser(row) : null;
      },

      async list() {
        const res = await pool.query<UserRow>(`SELECT ${COLUMNS} FROM users ORDER BY created_at`);
        return res.rows.map(toUser);
      },

      async create(input) {
        try {
          const res = await pool.query<UserRow>(
            `INSERT INTO users (email, name, password_hash, role)
             VALUES ($1, $2, $3, $4) RETURNING ${COLUMNS}`,
            [input.email, input.name, input.passwordHash, input.role],
          );
          return toUser(res.rows[0] as UserRow);
        } catch (err) {
          if ((err as { code?: string }).code === '23505') throw new EmailTakenError();
          throw err;
        }
      },

      async update(id, patch) {
        const sets: string[] = [];
        const values: unknown[] = [];
        if (patch.name !== undefined) {
          values.push(patch.name);
          sets.push(`name = $${values.length}`);
        }
        if (patch.role !== undefined) {
          values.push(patch.role);
          sets.push(`role = $${values.length}`);
        }
        if (patch.isActive !== undefined) {
          values.push(patch.isActive);
          sets.push(`is_active = $${values.length}`);
        }
        if (sets.length === 0) {
          const res = await pool.query<UserRow>(`SELECT ${COLUMNS} FROM users WHERE id = $1`, [id]);
          const row = res.rows[0];
          return row ? toUser(row) : null;
        }
        sets.push('updated_at = now()');
        values.push(id);
        const res = await pool.query<UserRow>(
          `UPDATE users SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING ${COLUMNS}`,
          values,
        );
        const row = res.rows[0];
        return row ? toUser(row) : null;
      },

      async setPassword(id, passwordHash) {
        await pool.query('UPDATE users SET password_hash = $1, updated_at = now() WHERE id = $2', [
          passwordHash,
          id,
        ]);
      },

      async countActiveAdmins() {
        const res = await pool.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM users WHERE role = 'admin' AND is_active`,
        );
        return Number(res.rows[0]?.count ?? 0);
      },
    },

    sessions: {
      async create(userId, tokenHash, expiresAt) {
        await pool.query(
          'INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)',
          [tokenHash, userId, expiresAt],
        );
      },

      async findUserByTokenHash(tokenHash) {
        const res = await pool.query<UserRow>(
          `SELECT u.id, u.email, u.name, u.role, u.is_active, u.created_at
           FROM sessions s JOIN users u ON u.id = s.user_id
           WHERE s.token_hash = $1 AND s.expires_at > now() AND u.is_active`,
          [tokenHash],
        );
        const row = res.rows[0];
        return row ? toUser(row) : null;
      },

      async delete(tokenHash) {
        await pool.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
      },

      async deleteAllForUser(userId) {
        await pool.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
      },
    },

    audit: {
      async record(entry) {
        await pool.query(
          `INSERT INTO audit_log (actor_user_id, action, entity_type, entity_id, details)
           VALUES ($1, $2, $3, $4, $5::jsonb)`,
          [
            entry.actorUserId,
            entry.action,
            entry.entityType ?? null,
            entry.entityId ?? null,
            entry.details === undefined ? null : JSON.stringify(entry.details),
          ],
        );
      },
    },
  };
}
