import type { Pool } from '../../db/pool.js';
import type { ConversationFilter, ConversationStore, ConversationSummary, ThreadMessage } from './store.js';

const SELECT = `
  SELECT co.id, co.customer_id, cu.name AS customer_name, cu.phone AS customer_phone,
         cc.phone AS contact_phone, cc.label AS contact_label, cu.owner_id, ou.name AS owner_name, cu.priority, cu.priority_reason,
         (cu.phone IS NOT NULL OR EXISTS (SELECT 1 FROM messages jm WHERE jm.conversation_id = co.id AND jm.raw->'key'->>'remoteJid' IS NOT NULL)) AS has_address,
         co.business_number_id, bn.label AS number_label, bn.status AS number_status,
         co.status, co.unread_count, co.last_message_at, co.last_inbound_at,
         lm.body AS lm_body, lm.type AS lm_type, lm.direction AS lm_direction
  FROM conversations co
  JOIN customers cu ON cu.id = co.customer_id
  JOIN business_numbers bn ON bn.id = co.business_number_id
  JOIN customer_contacts cc ON cc.id = co.contact_id
  LEFT JOIN users ou ON ou.id = cu.owner_id
  LEFT JOIN LATERAL (
    SELECT m.body, m.type, m.direction FROM messages m
    WHERE m.conversation_id = co.id ORDER BY m.sent_at DESC, m.created_at DESC LIMIT 1
  ) lm ON true`;

const UUID = /^[0-9a-f-]{36}$/i;

function preview(body: string | null, type: string | null): string | null {
  if (body) return body.length > 90 ? `${body.slice(0, 90)}…` : body;
  return type ? `[${type}]` : null;
}

const toSummary = (r: Record<string, any>): ConversationSummary => ({
  id: r.id,
  customerId: r.customer_id,
  customerName: r.customer_name,
  customerPhone: r.customer_phone,
  hasAddress: r.has_address,
  contactPhone: r.contact_phone,
  contactLabel: r.contact_label,
  ownerId: r.owner_id,
  ownerName: r.owner_name,
  priority: r.priority,
  priorityReason: r.priority_reason,
  numberId: r.business_number_id,
  numberLabel: r.number_label,
  numberStatus: r.number_status,
  status: r.status,
  unreadCount: r.unread_count,
  lastMessageAt: r.last_message_at,
  lastInboundAt: r.last_inbound_at,
  lastMessagePreview: preview(r.lm_body, r.lm_type),
  lastMessageDirection: r.lm_direction,
});

/** Escapes % and _ so a search for "50%" does not match everything. */
const likePattern = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export function createPgConversationStore(pool: Pool): ConversationStore {
  return {
    async list(f: ConversationFilter) {
      const res = await pool.query(
        `${SELECT}
         WHERE bn.status <> 'disconnected'
           AND ($1::uuid IS NULL OR co.business_number_id = $1)
           AND ($2::text IS NULL OR co.status = $2)
           AND ($3::text IS NULL OR cu.name ILIKE $3 OR cu.phone ILIKE $3
                OR EXISTS (SELECT 1 FROM customer_contacts sc WHERE sc.customer_id = cu.id AND sc.phone ILIKE $3))
           AND ($5::uuid IS NULL OR cu.owner_id = $5)
           AND ($6::uuid IS NULL OR co.customer_id = $6)
         ORDER BY co.last_message_at DESC NULLS LAST, co.created_at DESC
         LIMIT $4`,
        [f.numberId ?? null, f.status ?? null, f.q ? likePattern(f.q) : null, f.limit, f.ownerId ?? null, f.customerId ?? null],
      );
      return res.rows.map(toSummary);
    },

    async get(id) {
      if (!UUID.test(id)) return null;
      const r = (await pool.query(`${SELECT} WHERE co.id = $1 AND bn.status <> 'disconnected'`, [id])).rows[0];
      return r ? toSummary(r) : null;
    },

    async messages(conversationId, limit): Promise<ThreadMessage[]> {
      if (!UUID.test(conversationId)) return [];
      const res = await pool.query(
        `SELECT * FROM (
           SELECT m.id, m.direction, m.type, m.body, m.status, m.source, m.sent_at, m.created_at,
                  (m.media_id IS NOT NULL) AS has_media, m.media_filename, m.error, u.name AS sent_by
           FROM messages m LEFT JOIN users u ON u.id = m.sent_by_user_id
           WHERE m.conversation_id = $1
           ORDER BY m.sent_at DESC, m.created_at DESC LIMIT $2
         ) t ORDER BY sent_at ASC, created_at ASC`,
        [conversationId, limit],
      );
      return res.rows.map((r) => ({
        id: r.id,
        direction: r.direction,
        type: r.type,
        body: r.body,
        status: r.status,
        source: r.source,
        sentAt: r.sent_at,
        hasMedia: r.has_media,
        mediaFilename: r.media_filename,
        error: r.error,
        sentByName: r.sent_by,
      }));
    },

    async markRead(id) {
      if (!UUID.test(id)) return false;
      const res = await pool.query('UPDATE conversations SET unread_count = 0 WHERE id = $1 RETURNING id', [id]);
      return res.rows.length > 0;
    },

    async resolve(id) {
      if (!UUID.test(id)) return false;
      const res = await pool.query("UPDATE conversations SET status = 'resolved', updated_at = now() WHERE id = $1 RETURNING id", [id]);
      return res.rows.length > 0;
    },

    async reopen(id) {
      if (!UUID.test(id)) return false;
      const res = await pool.query(
        `UPDATE conversations co SET updated_at = now(), status = CASE
           WHEN lm.direction = 'inbound'  THEN 'pending_us'
           WHEN lm.direction = 'outbound' THEN 'pending_customer'
           ELSE 'new' END
         FROM (SELECT $1::uuid AS id) x
         LEFT JOIN LATERAL (
           SELECT m.direction FROM messages m WHERE m.conversation_id = x.id
           ORDER BY m.sent_at DESC, m.created_at DESC LIMIT 1
         ) lm ON true
         WHERE co.id = x.id
         RETURNING co.id`,
        [id],
      );
      return res.rows.length > 0;
    },

    async latestOutboundExternalId(conversationId) {
      if (!UUID.test(conversationId)) return null;
      const res = await pool.query(
        `SELECT external_id FROM messages
         WHERE conversation_id = $1 AND direction = 'outbound' AND external_id IS NOT NULL
         ORDER BY sent_at DESC, created_at DESC LIMIT 1`,
        [conversationId],
      );
      return res.rows[0]?.external_id ?? null;
    },
  };
}
