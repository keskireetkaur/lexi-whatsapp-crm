import type { Pool } from '../../db/pool.js';
import { LEVELS, parseRules, type Level } from './rules.js';
import type { PriorityStore, QueueRow, SignalRow } from './store.js';

const KEY = 'priority_rules';
const LIVE_CHAT = `co.status <> 'resolved' AND bn.status <> 'disconnected'`;

export function createPgPriorityStore(pool: Pool): PriorityStore {
  return {
    async getRules() {
      return parseRules((await pool.query('SELECT value FROM app_settings WHERE key = $1', [KEY])).rows[0]?.value);
    },
    async setRules(r) {
      await pool.query(`INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [KEY, JSON.stringify(r)]);
    },
    async loadSignals(now, ids) {
      const res = await pool.query(
        `SELECT cu.id, cu.priority, cu.priority_score, cu.priority_reason, cu.priority_overridden, cu.priority_override_level, cu.priority_override_reason, cu.priority_override_until,
                ob.name AS override_by_name, st.name AS stage_name,
                COALESCE((SELECT array_agg(t.name) FROM customer_requirements cr JOIN requirement_tags t ON t.id = cr.tag_id WHERE cr.customer_id = cu.id), '{}') AS tags,
                (SELECT min(co.awaiting_since) FROM conversations co JOIN business_numbers bn ON bn.id = co.business_number_id WHERE co.customer_id = cu.id AND co.awaiting_since IS NOT NULL AND ${LIVE_CHAT}) AS awaiting_since,
                (SELECT count(*) FROM follow_ups f WHERE f.customer_id = cu.id AND f.status = 'pending' AND f.due_at > $1)::int AS pending_n,
                (SELECT count(*) FROM follow_ups f WHERE f.customer_id = cu.id AND f.status = 'pending' AND f.due_at <= $1)::int AS overdue_n
         FROM customers cu JOIN stages st ON st.id = cu.stage_id LEFT JOIN users ob ON ob.id = cu.priority_override_by_id
         WHERE cu.merged_into_id IS NULL AND ($2::uuid[] IS NULL OR cu.id = ANY($2::uuid[]))`,
        [now, ids ?? null],
      );
      return res.rows.map((r): SignalRow => ({
        customerId: r.id,
        stored: { priority: r.priority, score: r.priority_score, reason: r.priority_reason },
        stageName: r.stage_name,
        tags: r.tags,
        awaitingSince: r.awaiting_since,
        pendingFollowUps: r.pending_n,
        overdueFollowUps: r.overdue_n,
        override: r.priority_overridden && r.priority_override_level ? { level: r.priority_override_level, reason: r.priority_override_reason ?? '', byName: r.override_by_name, until: r.priority_override_until } : null,
      }));
    },
    async apply(row, c) {
      const c2 = await pool.connect();
      try {
        await c2.query('BEGIN');
        const cur = (await c2.query('SELECT priority, priority_score, priority_reason, priority_overridden FROM customers WHERE id = $1 FOR UPDATE', [row.customerId])).rows[0];
        if (!cur) { await c2.query('ROLLBACK'); return false; }
        const changed = cur.priority !== c.level || cur.priority_score !== c.score || cur.priority_reason !== c.reason || (c.overrideExpired && cur.priority_overridden);
        if (!changed) { await c2.query('ROLLBACK'); return false; }
        await c2.query(
          `UPDATE customers SET priority = $2, priority_score = $3, priority_reason = $4,
             priority_overridden = CASE WHEN $5 THEN false ELSE priority_overridden END,
             priority_override_level = CASE WHEN $5 THEN NULL ELSE priority_override_level END,
             priority_override_until = CASE WHEN $5 THEN NULL ELSE priority_override_until END
           WHERE id = $1`,
          [row.customerId, c.level, c.score, c.reason, c.overrideExpired],
        );
        if (cur.priority !== c.level || c.overrideExpired) {
          await c2.query("INSERT INTO priority_history (customer_id, from_priority, to_priority, score, actor_type, reason) VALUES ($1, $2, $3, $4, 'system', $5)", [row.customerId, cur.priority, c.level, c.score, c.overrideExpired ? `Manager override expired. ${c.reason}` : c.reason]);
        }
        await c2.query('COMMIT');
        return true;
      } catch (err) {
        await c2.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        c2.release();
      }
    },
    async setOverride(id, o) {
      const cur = (await pool.query('SELECT priority FROM customers WHERE id = $1 AND merged_into_id IS NULL', [id])).rows[0];
      if (!cur) return null;
      await pool.query(
        `UPDATE customers SET priority_overridden = true, priority_override_level = $2, priority_override_reason = $3, priority_override_by_id = $4, priority_override_until = $5 WHERE id = $1`,
        [id, o.level, o.reason, o.byId, o.until],
      );
      await pool.query("INSERT INTO priority_history (customer_id, from_priority, to_priority, actor_type, actor_user_id, reason) VALUES ($1, $2, $3, 'user', $4, $5)", [id, cur.priority, o.level, o.byId, `Override: ${o.reason}`]);
      return { before: cur.priority as Level };
    },
    async clearOverride(id) {
      const cur = (await pool.query('SELECT priority, priority_overridden FROM customers WHERE id = $1 AND merged_into_id IS NULL', [id])).rows[0];
      if (!cur) return null;
      await pool.query('UPDATE customers SET priority_overridden = false, priority_override_level = NULL, priority_override_until = NULL, priority_override_reason = NULL WHERE id = $1', [id]);
      return { before: cur.priority as Level };
    },
    async queue(now) {
      const res = await pool.query(
        `SELECT co.id AS conversation_id, cu.id AS customer_id, cu.name, cc.phone AS contact_phone, bn.label AS number_label, cu.owner_id, ou.name AS owner_name,
                cu.priority, cu.priority_score, cu.priority_reason, cu.priority_overridden, co.awaiting_since,
                (SELECT count(*) FROM follow_ups f WHERE f.customer_id = cu.id AND f.status = 'pending' AND f.due_at <= $1)::int AS overdue_n
         FROM conversations co JOIN customers cu ON cu.id = co.customer_id JOIN customer_contacts cc ON cc.id = co.contact_id
         JOIN business_numbers bn ON bn.id = co.business_number_id LEFT JOIN users ou ON ou.id = cu.owner_id
         WHERE co.awaiting_since IS NOT NULL AND ${LIVE_CHAT} AND cu.merged_into_id IS NULL
         ORDER BY CASE cu.priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, cu.priority_score DESC, co.awaiting_since ASC LIMIT 500`,
        [now],
      );
      return res.rows.map((r): QueueRow => ({
        conversationId: r.conversation_id, customerId: r.customer_id, customerName: r.name, contactPhone: r.contact_phone, numberLabel: r.number_label, ownerId: r.owner_id, ownerName: r.owner_name,
        priority: r.priority, score: r.priority_score, reason: r.priority_reason, overridden: r.priority_overridden, awaitingSince: r.awaiting_since, overdueFollowUps: r.overdue_n,
      }));
    },
    async stageAndTagNames() {
      const [s, t] = await Promise.all([pool.query('SELECT name FROM stages WHERE is_active ORDER BY position'), pool.query('SELECT name FROM requirement_tags WHERE is_active ORDER BY name')]);
      return { stages: s.rows.map((r) => r.name), tags: t.rows.map((r) => r.name) };
    },
  };
}
void LEVELS;
