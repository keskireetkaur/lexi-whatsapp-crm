import { randomBytes } from 'node:crypto';
import type { Pool } from '../../db/pool.js';
import { CLEAR_ALERT_NOTIFICATIONS_SQL } from '../alerts/clear.js';
import type { OutboundStore, SendTarget } from './store.js';

/** Shaped like WhatsApp's own message ids, so it is accepted as one. */
const newClientRef = () => `3EB0${randomBytes(14).toString('hex').toUpperCase()}`;

export function createPgOutboundStore(pool: Pool): OutboundStore {
  return {
    async getSendTarget(conversationId): Promise<SendTarget | null> {
      const res = await pool.query(
        `SELECT co.id AS conversation_id, co.customer_id, COALESCE(cc.phone, cu.phone) AS customer_phone,
                bn.provider_phone_number_id, bn.status AS number_status, co.last_inbound_at,
                (SELECT m.raw->'key'->>'remoteJid' FROM messages m
                 WHERE m.conversation_id = co.id AND m.raw->'key'->>'remoteJid' IS NOT NULL
                 ORDER BY m.sent_at DESC LIMIT 1) AS remote_jid
         FROM conversations co
         JOIN customers cu ON cu.id = co.customer_id
         JOIN customer_contacts cc ON cc.id = co.contact_id
         JOIN business_numbers bn ON bn.id = co.business_number_id
         WHERE co.id = $1`,
        [conversationId],
      );
      const r = res.rows[0];
      if (!r) return null;
      return {
        conversationId: r.conversation_id,
        customerId: r.customer_id,
        customerPhone: r.customer_phone,
        remoteJid: r.remote_jid,
        providerNumberId: r.provider_phone_number_id,
        numberStatus: r.number_status,
        lastInboundAt: r.last_inbound_at,
      };
    },

    async createPending({ conversationId, userId, body }) {
      const clientRef = newClientRef();
      const res = await pool.query<{ id: string }>(
        `INSERT INTO messages (conversation_id, direction, type, body, source, sent_by_user_id, status, sent_at, client_ref, attempts)
         VALUES ($1, 'outbound', 'text', $2, 'dashboard', $3, 'pending', now(), $4, 1)
         RETURNING id`,
        [conversationId, body, userId, clientRef],
      );
      return { messageId: res.rows[0]!.id, clientRef };
    },

    async getMessageForRetry(messageId) {
      if (!/^[0-9a-f-]{36}$/i.test(messageId)) return null;
      const r = (
        await pool.query(
          `SELECT id, conversation_id, body, status, (status = 'pending' AND sent_at < now() - interval '2 minutes') AS stale
           FROM messages WHERE id = $1 AND direction = 'outbound' AND source = 'dashboard'`,
          [messageId],
        )
      ).rows[0];
      if (!r) return null;
      return { messageId: r.id, conversationId: r.conversation_id, body: r.body ?? '', status: r.status, isStalePending: r.stale, isTemplate: String(r.body ?? '').startsWith('[Template:') };
    },

    async beginRetry(messageId) {
      // One atomic statement: only a failed/interrupted message flips back to pending, so a double click cannot send twice.
      // If the failed attempt never got an id from WhatsApp, the SAME client_ref is re-sent; otherwise a fresh one is used.
      const res = await pool.query<{ client_ref: string }>(
        `UPDATE messages SET
           status = 'pending', error = NULL, status_updated_at = now(), sent_at = now(), attempts = attempts + 1,
           client_ref = CASE WHEN external_id IS NULL AND client_ref IS NOT NULL THEN client_ref ELSE $2 END,
           external_id = NULL
         WHERE id = $1 AND direction = 'outbound' AND source = 'dashboard'
           AND (status = 'failed' OR (status = 'pending' AND sent_at < now() - interval '2 minutes'))
         RETURNING client_ref`,
        [messageId, newClientRef()],
      );
      return res.rows[0] ? { clientRef: res.rows[0].client_ref } : null;
    },

    async markSent(messageId, externalId) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        // Only a still-pending message can be marked sent. This also protects against a status that
        // already moved it further along.
        const upd = await c.query<{ conversation_id: string; sent_at: Date; sent_by_user_id: string | null }>(
          `UPDATE messages SET external_id = $2, status = 'sent', status_updated_at = now(), error = NULL
           WHERE id = $1 AND status = 'pending'
           RETURNING conversation_id, sent_at, sent_by_user_id`,
          [messageId, externalId],
        );
        const row = upd.rows[0];
        if (row) {
          await c.query(
            `UPDATE conversations SET
               status = 'pending_customer',
               last_message_at  = GREATEST(last_message_at,  $2::timestamptz),
               last_outbound_at = GREATEST(last_outbound_at, $2::timestamptz),
               awaiting_since = NULL, alert_level = 0, -- answered: stop the unanswered-message alerts
               updated_at = now()
             WHERE id = $1`,
            [row.conversation_id, row.sent_at],
          );
          await c.query(CLEAR_ALERT_NOTIFICATIONS_SQL, [row.conversation_id]);
          await c.query(
            `UPDATE customers SET last_interaction_at = GREATEST(last_interaction_at, $2::timestamptz), updated_at = now()
             WHERE id = (SELECT customer_id FROM conversations WHERE id = $1)`,
            [row.conversation_id, row.sent_at],
          );
          // First agent to reply "opens" the customer. Managers and admins replying never claim one.
          if (row.sent_by_user_id) {
            await c.query(
              `UPDATE customers SET opened_by_id = $2 WHERE opened_by_id IS NULL AND id = (SELECT customer_id FROM conversations WHERE id = $1)
                 AND EXISTS (SELECT 1 FROM users WHERE id = $2 AND role = 'agent')`,
              [row.conversation_id, row.sent_by_user_id],
            );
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

    async markFailed(messageId, error) {
      await pool.query(
        `UPDATE messages SET status = 'failed', status_updated_at = now(), error = $2
         WHERE id = $1 AND status = 'pending'`,
        [messageId, error.slice(0, 1000)],
      );
    },

    async markConversationRead(conversationId) {
      await pool.query('UPDATE conversations SET unread_count = 0, updated_at = now() WHERE id = $1', [conversationId]);
      const res = await pool.query<{ external_id: string; remote_jid: string | null }>(
        `SELECT external_id, raw->'key'->>'remoteJid' AS remote_jid
         FROM messages
         WHERE conversation_id = $1 AND direction = 'inbound' AND external_id IS NOT NULL
         ORDER BY sent_at DESC LIMIT 50`,
        [conversationId],
      );
      return res.rows.map((r) => ({ externalId: r.external_id, remoteJid: r.remote_jid }));
    },

    async getSetting(key) {
      const res = await pool.query('SELECT value FROM app_settings WHERE key = $1', [key]);
      return res.rows[0]?.value ?? null;
    },

    async setSetting(key, value) {
      await pool.query(
        `INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [key, JSON.stringify(value)],
      );
    },
  };
}
