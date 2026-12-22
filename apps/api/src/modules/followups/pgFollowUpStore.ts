import type { Pool } from '../../db/pool.js';
import type { FollowUpRow, FollowUpStore } from './store.js';

const SELECT = `SELECT f.id, f.customer_id, cu.name AS customer_name, COALESCE(cu.phone, (SELECT cc.phone FROM customer_contacts cc WHERE cc.customer_id = cu.id AND cc.phone IS NOT NULL ORDER BY cc.is_primary DESC LIMIT 1)) AS customer_phone,
  f.conversation_id, f.assignee_id, au.name AS assignee_name, cb.name AS created_by_name, f.description, f.due_at, f.status, f.snoozed_count,
  f.completed_at, ub.name AS completed_by_name, f.created_at
  FROM follow_ups f JOIN customers cu ON cu.id = f.customer_id
  LEFT JOIN users au ON au.id = f.assignee_id LEFT JOIN users cb ON cb.id = f.created_by_id LEFT JOIN users ub ON ub.id = f.completed_by_id`;

const toRow = (r: Record<string, any>): FollowUpRow => ({
  id: r.id, customerId: r.customer_id, customerName: r.customer_name, customerPhone: r.customer_phone, conversationId: r.conversation_id,
  assigneeId: r.assignee_id, assigneeName: r.assignee_name, createdByName: r.created_by_name, description: r.description, dueAt: r.due_at,
  status: r.status, snoozedCount: r.snoozed_count, completedAt: r.completed_at, completedByName: r.completed_by_name, createdAt: r.created_at,
});

export function createPgFollowUpStore(pool: Pool): FollowUpStore {
  const get = async (id: string) => {
    const res = await pool.query(`${SELECT} WHERE f.id = $1`, [id]);
    return res.rows[0] ? toRow(res.rows[0]) : null;
  };
  return {
    get,
    async customerExists(id) {
      return (await pool.query('SELECT 1 FROM customers WHERE id = $1 AND merged_into_id IS NULL', [id])).rows.length > 0;
    },
    async create(i) {
      const res = await pool.query(
        'INSERT INTO follow_ups (customer_id, conversation_id, assignee_id, description, due_at, created_by_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
        [i.customerId, i.conversationId, i.assigneeId, i.description, i.dueAt, i.createdById],
      );
      return get(res.rows[0].id);
    },
    async list(f) {
      const where = ['cu.merged_into_id IS NULL'];
      const p: unknown[] = [];
      const add = (sql: string, v: unknown) => { p.push(v); where.push(sql.replace('?', `$${p.length}`)); };
      if (f.assigneeId) add('f.assignee_id = ?', f.assigneeId);
      if (f.customerId) add('f.customer_id = ?', f.customerId);
      if (f.view === 'done') where.push("f.status = 'done'");
      else {
        where.push("f.status = 'pending'");
        if (f.view === 'overdue') add('f.due_at < ?', f.now);
        if (f.view === 'today') { add('f.due_at >= ?', f.now); add('f.due_at <= ?', f.endOfToday); }
        if (f.view === 'upcoming') add('f.due_at > ?', f.endOfToday);
      }
      const order = f.view === 'done' ? 'f.completed_at DESC' : 'f.due_at ASC';
      return (await pool.query(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT 500`, p)).rows.map(toRow);
    },
    async complete(id, userId) {
      return (await pool.query("UPDATE follow_ups SET status = 'done', completed_at = now(), completed_by_id = $2 WHERE id = $1 AND status = 'pending' RETURNING id", [id, userId])).rows.length > 0;
    },
    async snooze(id, dueAt) {
      return (await pool.query("UPDATE follow_ups SET due_at = $2, snoozed_count = snoozed_count + 1 WHERE id = $1 AND status = 'pending' RETURNING id", [id, dueAt])).rows.length > 0;
    },
    async reassign(id, assigneeId) {
      return (await pool.query("UPDATE follow_ups SET assignee_id = $2 WHERE id = $1 AND status = 'pending' RETURNING id", [id, assigneeId])).rows.length > 0;
    },
    async listDue(now) {
      return (await pool.query(`${SELECT} WHERE f.status = 'pending' AND f.due_at <= $1 AND cu.merged_into_id IS NULL`, [now])).rows.map(toRow);
    },
  };
}
