import type { Pool } from '../../db/pool.js';
import type { NumberRow, NumberStore } from './store.js';

const SELECT = `
  SELECT bn.id, bn.label, bn.display_phone, bn.provider, bn.provider_phone_number_id, bn.status,
         (SELECT count(*) FROM conversations co WHERE co.business_number_id = bn.id)::int AS conversation_count,
         (SELECT max(co.last_message_at) FROM conversations co WHERE co.business_number_id = bn.id) AS last_message_at
  FROM business_numbers bn`;

const toRow = (r: Record<string, any>): NumberRow => ({
  id: r.id,
  label: r.label,
  displayPhone: r.display_phone,
  provider: r.provider,
  providerNumberId: r.provider_phone_number_id,
  status: r.status,
  conversationCount: r.conversation_count,
  lastMessageAt: r.last_message_at,
});

export function createPgNumberStore(pool: Pool): NumberStore {
  return {
    async list() {
      return (await pool.query(`${SELECT} ORDER BY bn.created_at`)).rows.map(toRow);
    },
    async get(id) {
      if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
      const r = (await pool.query(`${SELECT} WHERE bn.id = $1`, [id])).rows[0];
      return r ? toRow(r) : null;
    },
    async connect({ label, displayPhone, provider, providerNumberId }) {
      const res = await pool.query<{ id: string }>(
        `INSERT INTO business_numbers (label, display_phone, provider, provider_phone_number_id, status)
         VALUES ($1, $2, $3, $4, 'connected')
         ON CONFLICT (provider, provider_phone_number_id)
         DO UPDATE SET label = EXCLUDED.label, display_phone = EXCLUDED.display_phone, status = 'connected', updated_at = now()
         RETURNING id`,
        [label, displayPhone, provider, providerNumberId],
      );
      return (await this.get(res.rows[0]!.id))!;
    },
    async setStatus(id, status) {
      await pool.query('UPDATE business_numbers SET status = $2, updated_at = now() WHERE id = $1', [id, status]);
    },
    async rename(id, label) {
      await pool.query('UPDATE business_numbers SET label = $2, updated_at = now() WHERE id = $1', [id, label]);
    },
    async remove(id) {
      // Several tables point at business_numbers without ON DELETE CASCADE, so clear them in order, all or nothing.
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query('UPDATE customers SET first_contact_number_id = NULL WHERE first_contact_number_id = $1', [id]);
        await c.query('UPDATE wa_sessions SET business_number_id = NULL WHERE business_number_id = $1', [id]);
        // Messages, assignment history etc. go with the conversation (ON DELETE CASCADE); notes and follow-ups keep their customer.
        // Alerts and mention notifications that point at these chats would be dead links.
        await c.query(
          "DELETE FROM notifications WHERE link LIKE 'conversation:%' AND substr(link, 14)::uuid IN (SELECT id FROM conversations WHERE business_number_id = $1)",
          [id],
        );
        await c.query('DELETE FROM conversations WHERE business_number_id = $1', [id]);
        await c.query('DELETE FROM business_numbers WHERE id = $1', [id]);
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        c.release();
      }
    },
  };
}
