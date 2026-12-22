import type { Pool } from '../../db/pool.js';
import type { AlertStore, AwaitingRow } from './store.js';
import { parseThresholds } from './thresholds.js';

const KEY = 'alert_thresholds';

export function createPgAlertStore(pool: Pool): AlertStore {
  return {
    async listAwaiting() {
      const res = await pool.query(
        `SELECT co.id, co.customer_id, cu.name AS customer_name, cc.phone AS contact_phone, bn.label AS number_label,
                cu.owner_id, ou.name AS owner_name, co.awaiting_since, co.alert_level
         FROM conversations co
         JOIN customers cu ON cu.id = co.customer_id
         JOIN customer_contacts cc ON cc.id = co.contact_id
         JOIN business_numbers bn ON bn.id = co.business_number_id
         LEFT JOIN users ou ON ou.id = cu.owner_id
         WHERE co.awaiting_since IS NOT NULL AND co.status <> 'resolved' AND bn.status <> 'disconnected'
         ORDER BY co.awaiting_since`,
      );
      return res.rows.map((r): AwaitingRow => ({
        conversationId: r.id, customerId: r.customer_id, customerName: r.customer_name, contactPhone: r.contact_phone, numberLabel: r.number_label,
        ownerId: r.owner_id, ownerName: r.owner_name, awaitingSince: r.awaiting_since, alertLevel: r.alert_level,
      }));
    },
    async listDownNumbers() {
      const res = await pool.query("SELECT id, label, display_phone, updated_at FROM business_numbers WHERE status = 'disconnected'");
      return res.rows.map((r) => ({ id: r.id, label: r.label, displayPhone: r.display_phone, since: r.updated_at }));
    },
    async raiseLevel(conversationId, level, awaitingSince) {
      const res = await pool.query("UPDATE conversations SET alert_level = $2, alert_raised_at = now() WHERE id = $1 AND alert_level < $2 AND date_trunc('milliseconds', awaiting_since) = $3 RETURNING id", [conversationId, level, awaitingSince]);
      return res.rows.length > 0;
    },
    async getThresholds() {
      return parseThresholds((await pool.query('SELECT value FROM app_settings WHERE key = $1', [KEY])).rows[0]?.value);
    },
    async setThresholds(t) {
      await pool.query(`INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [KEY, JSON.stringify(t)]);
    },
  };
}
