import type { Pool } from '../../db/pool.js';
import type { UsernameStore } from './store.js';

export function createPgUsernameStore(pool: Pool): UsernameStore {
  return {
    async get(userId) {
      return (await pool.query('SELECT username FROM users WHERE id = $1', [userId])).rows[0]?.username ?? null;
    },
    async set(userId, username) {
      try {
        await pool.query('UPDATE users SET username = $2, updated_at = now() WHERE id = $1', [userId, username]);
        return 'ok';
      } catch (e: any) {
        if (e?.code === '23505') return 'taken';
        throw e;
      }
    },
    async listAll() {
      return (await pool.query('SELECT id, username FROM users WHERE username IS NOT NULL')).rows;
    },
    async resolve(usernames) {
      if (!usernames.length) return [];
      return (await pool.query('SELECT id, lower(username) AS username FROM users WHERE is_active AND lower(username) = ANY($1)', [usernames])).rows;
    },
  };
}
