import type { Pool } from '../../db/pool.js';
import type { NoteRow, NotesStore } from './store.js';

const UUID = /^[0-9a-f-]{36}$/i;

const SELECT = `
  SELECT n.id, n.customer_id, n.conversation_id, n.message_id, n.flag, n.resolved_at, ru.name AS resolved_by_name, n.author_id, au.name AS author_name, n.body, n.created_at,
         COALESCE((SELECT json_agg(json_build_object('id', mu.id, 'name', mu.name, 'taggedById', nm.tagged_by, 'taggedByName', tu.name) ORDER BY mu.name)
                   FROM internal_note_mentions nm JOIN users mu ON mu.id = nm.user_id LEFT JOIN users tu ON tu.id = nm.tagged_by
                   WHERE nm.note_id = n.id), '[]'::json) AS mentions
  FROM internal_notes n JOIN users au ON au.id = n.author_id LEFT JOIN users ru ON ru.id = n.resolved_by_id`;

const toNote = (r: Record<string, any>): NoteRow => ({
  id: r.id, customerId: r.customer_id, conversationId: r.conversation_id, messageId: r.message_id, flag: r.flag, resolvedAt: r.resolved_at, resolvedByName: r.resolved_by_name, authorId: r.author_id, authorName: r.author_name, body: r.body, createdAt: r.created_at, mentions: r.mentions,
});

export function createPgNotesStore(pool: Pool): NotesStore {
  return {
    async conversationContext(conversationId) {
      if (!UUID.test(conversationId)) return null;
      const r = (await pool.query('SELECT co.id, co.customer_id, cu.name, cu.owner_id FROM conversations co JOIN customers cu ON cu.id = co.customer_id WHERE co.id = $1', [conversationId])).rows[0];
      return r ? { conversationId: r.id, customerId: r.customer_id, customerName: r.name, ownerId: r.owner_id } : null;
    },

    async messageContext(messageId) {
      if (!UUID.test(messageId)) return null;
      const r = (
        await pool.query(
          `SELECT m.id AS message_id, m.direction, m.body, m.type, co.id AS conversation_id, co.customer_id, cu.name, cu.owner_id
           FROM messages m JOIN conversations co ON co.id = m.conversation_id JOIN customers cu ON cu.id = co.customer_id WHERE m.id = $1`,
          [messageId],
        )
      ).rows[0];
      if (!r) return null;
      const preview = r.body ? (r.body.length > 80 ? `${r.body.slice(0, 80)}…` : r.body) : `[${r.type}]`;
      return { messageId: r.message_id, direction: r.direction, preview, conversationId: r.conversation_id, customerId: r.customer_id, customerName: r.name, ownerId: r.owner_id };
    },

    async setResolved(id, userId) {
      if (!UUID.test(id)) return false;
      const res = await pool.query('UPDATE internal_notes SET resolved_at = CASE WHEN $2::uuid IS NULL THEN NULL ELSE now() END, resolved_by_id = $2 WHERE id = $1 RETURNING id', [id, userId]);
      return res.rows.length > 0;
    },

    async create(input) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const ins = await c.query<{ id: string }>('INSERT INTO internal_notes (customer_id, conversation_id, message_id, flag, author_id, body) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id', [input.customerId, input.conversationId, input.messageId ?? null, input.flag ?? null, input.authorId, input.body]);
        const id = ins.rows[0]!.id;
        for (const userId of new Set(input.mentionUserIds)) {
          await c.query('INSERT INTO internal_note_mentions (note_id, user_id, tagged_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [id, userId, input.authorId]);
        }
        await c.query('COMMIT');
        return toNote((await pool.query(`${SELECT} WHERE n.id = $1`, [id])).rows[0]);
      } catch (err) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        c.release();
      }
    },

    async listForConversation(conversationId) {
      if (!UUID.test(conversationId)) return [];
      return (await pool.query(`${SELECT} WHERE n.conversation_id = $1 ORDER BY n.created_at`, [conversationId])).rows.map(toNote);
    },

    async get(id) {
      if (!UUID.test(id)) return null;
      const r = (await pool.query(`${SELECT} WHERE n.id = $1`, [id])).rows[0];
      return r ? toNote(r) : null;
    },

    async delete(id) {
      if (!UUID.test(id)) return false;
      return (await pool.query('DELETE FROM internal_notes WHERE id = $1 RETURNING id', [id])).rows.length > 0;
    },
  };
}
