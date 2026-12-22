import type { Pool } from '../../../db/pool.js';
import type { SessionPatch, SessionStore, WaSessionRow } from './sessionStore.js';

const COLS = 'id, label, status, phone, business_number_id, last_error, created_at, last_connected_at';
const toRow = (r: Record<string, any>): WaSessionRow => ({
  id: r.id,
  label: r.label,
  status: r.status,
  phone: r.phone,
  businessNumberId: r.business_number_id,
  lastError: r.last_error,
  createdAt: r.created_at,
  lastConnectedAt: r.last_connected_at,
});

const COLUMN_FOR: Record<keyof SessionPatch, string> = {
  status: 'status',
  phone: 'phone',
  businessNumberId: 'business_number_id',
  lastError: 'last_error',
  lastConnectedAt: 'last_connected_at',
};
const isUuid = (s: string) => /^[0-9a-f-]{36}$/i.test(s);

export function createPgSessionStore(pool: Pool): SessionStore {
  return {
    async create(label) {
      const res = await pool.query(`INSERT INTO wa_sessions (label) VALUES ($1) RETURNING ${COLS}`, [label]);
      return toRow(res.rows[0]);
    },
    async list() {
      return (await pool.query(`SELECT ${COLS} FROM wa_sessions ORDER BY created_at`)).rows.map(toRow);
    },
    async get(id) {
      if (!isUuid(id)) return null;
      const r = (await pool.query(`SELECT ${COLS} FROM wa_sessions WHERE id = $1`, [id])).rows[0];
      return r ? toRow(r) : null;
    },
    async update(id, patch) {
      const sets: string[] = [];
      const values: unknown[] = [id];
      for (const key of Object.keys(patch) as (keyof SessionPatch)[]) {
        values.push(patch[key] === undefined ? null : patch[key]);
        sets.push(`${COLUMN_FOR[key]} = $${values.length}`);
      }
      if (sets.length === 0) return;
      await pool.query(`UPDATE wa_sessions SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, values);
    },
    async delete(id) {
      await pool.query('DELETE FROM wa_sessions WHERE id = $1', [id]);
    },
    async findActiveByPhone(phone, excludeId) {
      const r = (
        await pool.query(`SELECT ${COLS} FROM wa_sessions WHERE phone = $1 AND id <> $2 AND status <> 'logged_out'`, [phone, excludeId])
      ).rows[0];
      return r ? toRow(r) : null;
    },
    async getKeys(sessionId, type, ids) {
      const out = new Map<string, Buffer>();
      if (ids.length === 0) return out;
      const res = await pool.query<{ id: string; value: Buffer }>(
        'SELECT id, value FROM wa_auth_keys WHERE session_id = $1 AND type = $2 AND id = ANY($3::text[])',
        [sessionId, type, ids],
      );
      for (const r of res.rows) out.set(r.id, r.value);
      return out;
    },
    async setKeys(sessionId, entries) {
      if (entries.length === 0) return;
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        for (const e of entries) {
          if (e.value) {
            await c.query(
              `INSERT INTO wa_auth_keys (session_id, type, id, value) VALUES ($1, $2, $3, $4)
               ON CONFLICT (session_id, type, id) DO UPDATE SET value = EXCLUDED.value`,
              [sessionId, e.type, e.id, e.value],
            );
          } else {
            await c.query('DELETE FROM wa_auth_keys WHERE session_id = $1 AND type = $2 AND id = $3', [sessionId, e.type, e.id]);
          }
        }
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        c.release();
      }
    },
    async clearKeys(sessionId) {
      await pool.query('DELETE FROM wa_auth_keys WHERE session_id = $1', [sessionId]);
    },
  };
}
