import type { Pool } from '../../db/pool.js';
import type { CustomerDetail, CustomerStore, HistoryEntry, PipelineCard, StageRow, TagRow } from './store.js';

const isUuid = (s: string) => /^[0-9a-f-]{36}$/i.test(s);
const isUniqueViolation = (err: unknown) => (err as { code?: string }).code === '23505';
const likePattern = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

const toStage = (r: Record<string, any>): StageRow => ({ id: r.id, name: r.name, position: r.position, isActive: r.is_active, customerCount: r.customer_count });
const toTag = (r: Record<string, any>): TagRow => ({ id: r.id, name: r.name, isActive: r.is_active, customerCount: r.customer_count });

/**
 * A client is shown in the pipeline only while it has a chat on a number that still exists. When a number is removed its chats
 * are deleted, so clients who only ever used it drop out (nothing about them is deleted, and they return if they write again).
 */
const HAS_LIVE_CHAT = (alias: string) =>
  `EXISTS (SELECT 1 FROM conversations lc JOIN business_numbers lb ON lb.id = lc.business_number_id WHERE lc.customer_id = ${alias}.id AND lb.status <> 'disconnected')`;

const STAGE_SELECT = `SELECT s.id, s.name, s.position, s.is_active,
  (SELECT count(*) FROM customers c WHERE c.stage_id = s.id AND c.merged_into_id IS NULL AND ${HAS_LIVE_CHAT('c')})::int AS customer_count FROM stages s`;
const TAG_SELECT = `SELECT t.id, t.name, t.is_active,
  (SELECT count(*) FROM customer_requirements cr WHERE cr.tag_id = t.id)::int AS customer_count FROM requirement_tags t`;

export function createPgCustomerStore(pool: Pool): CustomerStore {
  return {
    async get(id): Promise<CustomerDetail | null> {
      if (!isUuid(id)) return null;
      const res = await pool.query(
        `SELECT cu.id, cu.name, cu.organization, cu.email, cu.phone, cu.notes, cu.stage_id, st.name AS stage_name,
                cu.priority, cu.priority_reason, cu.priority_overridden, cu.last_interaction_at, cu.created_at, ob.name AS opened_by_name
         FROM customers cu JOIN stages st ON st.id = cu.stage_id LEFT JOIN users ob ON ob.id = cu.opened_by_id
         WHERE cu.id = $1 AND cu.merged_into_id IS NULL`,
        [id],
      );
      const r = res.rows[0];
      if (!r) return null;
      const [tags, convs] = await Promise.all([
        pool.query('SELECT t.id, t.name FROM customer_requirements cr JOIN requirement_tags t ON t.id = cr.tag_id WHERE cr.customer_id = $1 ORDER BY t.name', [id]),
        pool.query(
          `SELECT co.id, bn.label, co.status, co.unread_count, co.last_message_at
           FROM conversations co JOIN business_numbers bn ON bn.id = co.business_number_id
           WHERE co.customer_id = $1 AND bn.status <> 'disconnected' ORDER BY co.last_message_at DESC NULLS LAST`,
          [id],
        ),
      ]);
      return {
        id: r.id,
        name: r.name,
        organization: r.organization,
        email: r.email,
        phone: r.phone,
        notes: r.notes,
        stageId: r.stage_id,
        stageName: r.stage_name,
        priority: r.priority,
        priorityReason: r.priority_reason,
        priorityOverridden: r.priority_overridden,
        openedByName: r.opened_by_name,
        lastInteractionAt: r.last_interaction_at,
        createdAt: r.created_at,
        tags: tags.rows,
        conversations: convs.rows.map((c) => ({ id: c.id, numberLabel: c.label, status: c.status, unreadCount: c.unread_count, lastMessageAt: c.last_message_at })),
      };
    },

    async update(id, patch) {
      if (!isUuid(id)) return false;
      const cols = { name: 'name', organization: 'organization', email: 'email', notes: 'notes' } as const;
      const sets: string[] = [];
      const values: unknown[] = [id];
      for (const key of Object.keys(cols) as (keyof typeof cols)[]) {
        if (patch[key] === undefined) continue;
        values.push(patch[key]);
        sets.push(`${cols[key]} = $${values.length}`);
      }
      if (sets.length === 0) return (await pool.query('SELECT 1 FROM customers WHERE id = $1 AND merged_into_id IS NULL', [id])).rows.length > 0;
      const res = await pool.query(`UPDATE customers SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 AND merged_into_id IS NULL RETURNING id`, values);
      return res.rows.length > 0;
    },

    async setStage(id, stageId, actorUserId, reason) {
      if (!isUuid(id)) return 'no_customer';
      if (!isUuid(stageId)) return 'no_stage';
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const cur = await c.query<{ stage_id: string }>('SELECT stage_id FROM customers WHERE id = $1 AND merged_into_id IS NULL FOR UPDATE', [id]);
        if (!cur.rows[0]) {
          await c.query('ROLLBACK');
          return 'no_customer';
        }
        const target = await c.query('SELECT 1 FROM stages WHERE id = $1 AND is_active', [stageId]);
        if (!target.rows[0]) {
          await c.query('ROLLBACK');
          return 'no_stage';
        }
        if (cur.rows[0].stage_id === stageId) {
          await c.query('ROLLBACK');
          return 'unchanged';
        }
        await c.query('UPDATE customers SET stage_id = $2, updated_at = now() WHERE id = $1', [id, stageId]);
        await c.query(
          `INSERT INTO stage_history (customer_id, from_stage_id, to_stage_id, actor_type, actor_user_id, reason)
           VALUES ($1, $2, $3, 'user', $4, $5)`,
          [id, cur.rows[0].stage_id, stageId, actorUserId, reason],
        );
        await c.query('COMMIT');
        return 'ok';
      } catch (err) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        c.release();
      }
    },

    async addTag(id, tagId, actorUserId) {
      if (!isUuid(id)) return 'no_customer';
      if (!isUuid(tagId)) return 'no_tag';
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        if (!(await c.query('SELECT 1 FROM customers WHERE id = $1 AND merged_into_id IS NULL', [id])).rows[0]) {
          await c.query('ROLLBACK');
          return 'no_customer';
        }
        if (!(await c.query('SELECT 1 FROM requirement_tags WHERE id = $1 AND is_active', [tagId])).rows[0]) {
          await c.query('ROLLBACK');
          return 'no_tag';
        }
        const ins = await c.query('INSERT INTO customer_requirements (customer_id, tag_id, added_by_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING tag_id', [id, tagId, actorUserId]);
        if (ins.rows.length === 0) {
          await c.query('ROLLBACK');
          return 'unchanged';
        }
        await c.query(`INSERT INTO requirement_history (customer_id, tag_id, action, actor_type, actor_user_id) VALUES ($1, $2, 'added', 'user', $3)`, [id, tagId, actorUserId]);
        await c.query('COMMIT');
        return 'ok';
      } catch (err) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        c.release();
      }
    },

    async removeTag(id, tagId, actorUserId) {
      if (!isUuid(id)) return 'no_customer';
      if (!isUuid(tagId)) return 'no_tag';
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const del = await c.query('DELETE FROM customer_requirements WHERE customer_id = $1 AND tag_id = $2 RETURNING tag_id', [id, tagId]);
        if (del.rows.length === 0) {
          await c.query('ROLLBACK');
          return 'unchanged';
        }
        await c.query(`INSERT INTO requirement_history (customer_id, tag_id, action, actor_type, actor_user_id) VALUES ($1, $2, 'removed', 'user', $3)`, [id, tagId, actorUserId]);
        await c.query('COMMIT');
        return 'ok';
      } catch (err) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        c.release();
      }
    },

    async history(id): Promise<HistoryEntry[]> {
      if (!isUuid(id)) return [];
      const res = await pool.query(
        `SELECT * FROM (
           SELECT 'stage' AS kind, sh.created_at AS at, sh.actor_type, u.name AS actor_name, sh.reason AS detail, fs.name AS from_name, ts.name AS to_name
           FROM stage_history sh
           LEFT JOIN stages fs ON fs.id = sh.from_stage_id
           JOIN stages ts ON ts.id = sh.to_stage_id
           LEFT JOIN users u ON u.id = sh.actor_user_id
           WHERE sh.customer_id = $1
           UNION ALL
           SELECT 'tag', rh.created_at, rh.actor_type, u.name, rh.action, NULL, t.name
           FROM requirement_history rh
           JOIN requirement_tags t ON t.id = rh.tag_id
           LEFT JOIN users u ON u.id = rh.actor_user_id
           WHERE rh.customer_id = $1
         ) h ORDER BY at DESC LIMIT 100`,
        [id],
      );
      return res.rows.map((r) => ({ kind: r.kind, at: r.at, actorType: r.actor_type, actorName: r.actor_name, detail: r.detail, fromName: r.from_name, toName: r.to_name }));
    },

    async pipeline(filter): Promise<PipelineCard[]> {
      const res = await pool.query(
        `SELECT cu.id, cu.name, cu.organization, cu.phone, cu.stage_id, cu.priority, cu.last_interaction_at,
                COALESCE((SELECT sum(co.unread_count) FROM conversations co JOIN business_numbers bn ON bn.id = co.business_number_id WHERE co.customer_id = cu.id AND bn.status <> 'disconnected'), 0)::int AS unread,
                COALESCE((SELECT json_agg(json_build_object('id', t.id, 'name', t.name) ORDER BY t.name)
                          FROM customer_requirements cr JOIN requirement_tags t ON t.id = cr.tag_id WHERE cr.customer_id = cu.id), '[]'::json) AS tags,
                COALESCE((SELECT array_agg(DISTINCT bn.label) FROM conversations co JOIN business_numbers bn ON bn.id = co.business_number_id WHERE co.customer_id = cu.id AND bn.status <> 'disconnected'), '{}') AS numbers,
                (SELECT co.id FROM conversations co JOIN business_numbers bn ON bn.id = co.business_number_id WHERE co.customer_id = cu.id AND bn.status <> 'disconnected' ORDER BY co.last_message_at DESC NULLS LAST LIMIT 1) AS conversation_id,
                COALESCE((SELECT array_agg(cc.phone ORDER BY cc.is_primary DESC, cc.created_at) FROM customer_contacts cc WHERE cc.customer_id = cu.id AND cc.phone IS NOT NULL), '{}') AS contact_phones,
                cu.owner_id, ou.name AS owner_name
         FROM customers cu
         LEFT JOIN users ou ON ou.id = cu.owner_id
         WHERE cu.merged_into_id IS NULL
           AND ${HAS_LIVE_CHAT('cu')}
           AND ($1::uuid IS NULL OR EXISTS (SELECT 1 FROM conversations co JOIN business_numbers bn ON bn.id = co.business_number_id WHERE co.customer_id = cu.id AND co.business_number_id = $1 AND bn.status <> 'disconnected'))
           AND ($2::uuid IS NULL OR EXISTS (SELECT 1 FROM customer_requirements cr WHERE cr.customer_id = cu.id AND cr.tag_id = $2))
           AND ($3::text IS NULL OR cu.name ILIKE $3 OR cu.phone ILIKE $3 OR cu.organization ILIKE $3
                OR EXISTS (SELECT 1 FROM customer_contacts sc WHERE sc.customer_id = cu.id AND sc.phone ILIKE $3))
           AND ($5::uuid IS NULL OR cu.owner_id = $5)
         ORDER BY cu.last_interaction_at DESC NULLS LAST
         LIMIT $4`,
        [filter.numberId ?? null, filter.tagId ?? null, filter.q ? likePattern(filter.q) : null, 500, filter.ownerId ?? null],
      );
      return res.rows.map((r) => ({
        id: r.id,
        name: r.name,
        organization: r.organization,
        phone: r.phone,
        stageId: r.stage_id,
        priority: r.priority,
        lastInteractionAt: r.last_interaction_at,
        unreadCount: r.unread,
        tags: r.tags,
        numbers: r.numbers,
        contactPhones: r.contact_phones,
        ownerId: r.owner_id,
        ownerName: r.owner_name,
        conversationId: r.conversation_id,
      }));
    },

    async listStages() {
      return (await pool.query(`${STAGE_SELECT} ORDER BY s.position, s.name`)).rows.map(toStage);
    },

    async createStage(name) {
      try {
        const res = await pool.query<{ id: string }>(
          `INSERT INTO stages (name, position) VALUES ($1, COALESCE((SELECT max(position) FROM stages), 0) + 1) RETURNING id`,
          [name],
        );
        const row = (await pool.query(`${STAGE_SELECT} WHERE s.id = $1`, [res.rows[0]!.id])).rows[0];
        return { result: 'ok', stage: toStage(row) };
      } catch (err) {
        if (isUniqueViolation(err)) return { result: 'name_taken' };
        throw err;
      }
    },

    async updateStage(id, patch) {
      if (!isUuid(id)) return 'not_found';
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const cur = await c.query<{ is_active: boolean }>('SELECT is_active FROM stages WHERE id = $1 FOR UPDATE', [id]);
        if (!cur.rows[0]) {
          await c.query('ROLLBACK');
          return 'not_found';
        }
        if (patch.isActive === false && cur.rows[0].is_active) {
          const used = await c.query('SELECT 1 FROM customers WHERE stage_id = $1 AND merged_into_id IS NULL LIMIT 1', [id]);
          if (used.rows[0]) {
            await c.query('ROLLBACK');
            return 'in_use';
          }
          const others = await c.query('SELECT 1 FROM stages WHERE is_active AND id <> $1 LIMIT 1', [id]);
          if (!others.rows[0]) {
            await c.query('ROLLBACK');
            return 'last_active';
          }
        }
        if (patch.name !== undefined) await c.query('UPDATE stages SET name = $2 WHERE id = $1', [id, patch.name]);
        if (patch.isActive !== undefined) await c.query('UPDATE stages SET is_active = $2 WHERE id = $1', [id, patch.isActive]);
        await c.query('COMMIT');
        return 'ok';
      } catch (err) {
        await c.query('ROLLBACK').catch(() => undefined);
        if (isUniqueViolation(err)) return 'name_taken';
        throw err;
      } finally {
        c.release();
      }
    },

    async moveStage(id, direction) {
      if (!isUuid(id)) return 'not_found';
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const all = (await c.query<{ id: string; position: number }>('SELECT id, position FROM stages ORDER BY position, name FOR UPDATE')).rows;
        const i = all.findIndex((s) => s.id === id);
        if (i < 0) {
          await c.query('ROLLBACK');
          return 'not_found';
        }
        const j = direction === 'up' ? i - 1 : i + 1;
        if (j >= 0 && j < all.length) {
          // Re-number everything so ties can never make the order ambiguous.
          const order = all.map((s) => s.id);
          [order[i], order[j]] = [order[j]!, order[i]!];
          for (let p = 0; p < order.length; p++) await c.query('UPDATE stages SET position = $2 WHERE id = $1', [order[p], p + 1]);
        }
        await c.query('COMMIT');
        return 'ok';
      } catch (err) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        c.release();
      }
    },

    async listTags() {
      return (await pool.query(`${TAG_SELECT} ORDER BY t.name`)).rows.map(toTag);
    },

    async createTag(name) {
      try {
        const res = await pool.query<{ id: string }>('INSERT INTO requirement_tags (name) VALUES ($1) RETURNING id', [name]);
        const row = (await pool.query(`${TAG_SELECT} WHERE t.id = $1`, [res.rows[0]!.id])).rows[0];
        return { result: 'ok', tag: toTag(row) };
      } catch (err) {
        if (isUniqueViolation(err)) return { result: 'name_taken' };
        throw err;
      }
    },

    async updateTag(id, patch) {
      if (!isUuid(id)) return 'not_found';
      try {
        if (patch.name !== undefined) await pool.query('UPDATE requirement_tags SET name = $2 WHERE id = $1', [id, patch.name]);
        if (patch.isActive !== undefined) await pool.query('UPDATE requirement_tags SET is_active = $2 WHERE id = $1', [id, patch.isActive]);
        return (await pool.query('SELECT 1 FROM requirement_tags WHERE id = $1', [id])).rows[0] ? 'ok' : 'not_found';
      } catch (err) {
        if (isUniqueViolation(err)) return 'name_taken';
        throw err;
      }
    },
  };
}
