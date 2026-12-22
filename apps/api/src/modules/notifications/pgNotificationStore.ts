import type { Pool } from '../../db/pool.js';
import type { NotificationRow, NotificationStore } from './store.js';

const UUID = /^[0-9a-f-]{36}$/i;
const toRow = (r: Record<string, any>): NotificationRow => ({ id: r.id, type: r.type, title: r.title, body: r.body, link: r.link, readAt: r.read_at, createdAt: r.created_at });

export function createPgNotificationStore(pool: Pool): NotificationStore {
  return {
    async create(n) {
      const res = await pool.query(
        `INSERT INTO notifications (user_id, type, title, body, link, dedupe_key) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (user_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING RETURNING id`,
        [n.userId, n.type, n.title.slice(0, 200), n.body?.slice(0, 500) ?? null, n.link ?? null, n.dedupeKey ?? null],
      );
      return res.rows.length > 0;
    },
    async list(userId, limit) {
      const [rows, unread] = await Promise.all([
        pool.query('SELECT * FROM notifications WHERE user_id = $1 ORDER BY (read_at IS NULL) DESC, created_at DESC LIMIT $2', [userId, limit]),
        pool.query('SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL', [userId]),
      ]);
      return { notifications: rows.rows.map(toRow), unread: unread.rows[0].n };
    },
    async markRead(userId, id) {
      if (!UUID.test(id)) return false;
      const res = await pool.query('UPDATE notifications SET read_at = COALESCE(read_at, now()) WHERE id = $1 AND user_id = $2 RETURNING id', [id, userId]);
      return res.rows.length > 0;
    },
    async markAllRead(userId) {
      const res = await pool.query('UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL', [userId]);
      return res.rowCount ?? 0;
    },
  };
}
