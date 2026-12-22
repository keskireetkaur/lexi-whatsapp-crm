import type pg from 'pg';
import type { Pool } from '../../db/pool.js';
import { CLEAR_ALERT_NOTIFICATIONS_SQL } from '../alerts/clear.js';
import type { NormalizedMessage, NormalizedStatus } from '../whatsapp/types.js';
import type { IngestCounts, IngestedMessageRow, IngestResult, IngestStore, MediaInfo, StatusOutcome } from './store.js';

type Client = pg.PoolClient;

async function resolveBusinessNumber(c: Client, m: NormalizedMessage, provider: string): Promise<string> {
  // A number we have never seen is added as "pending" so that no message is ever lost.
  // An admin can rename it later. The no-op update is only there so RETURNING gives the id back.
  const res = await c.query<{ id: string }>(
    `INSERT INTO business_numbers (label, display_phone, provider, provider_phone_number_id, status)
     VALUES ($1, $2, $3, $4, 'pending')
     ON CONFLICT (provider, provider_phone_number_id)
     DO UPDATE SET provider_phone_number_id = EXCLUDED.provider_phone_number_id
     RETURNING id`,
    [`Unnamed number ${m.businessNumberId}`, m.businessDisplayPhone ?? m.businessNumberId, provider, m.businessNumberId],
  );
  return res.rows[0]!.id;
}

interface Found {
  customerId: string;
  /** The client number the message came from, when we already know it. */
  contactId?: string;
}

/** Who owns a phone or WhatsApp id: first among the clients' linked numbers, then the legacy customer columns. */
async function findOwner(c: Client, column: 'phone' | 'bsuid', value?: string): Promise<Found | undefined> {
  if (!value) return undefined;
  const via = await c.query<{ id: string; customer_id: string }>(
    `SELECT cc.id, cc.customer_id FROM customer_contacts cc JOIN customers cu ON cu.id = cc.customer_id
     WHERE cc.${column} = $1 AND cu.merged_into_id IS NULL`,
    [value],
  );
  if (via.rows[0]) return { customerId: via.rows[0].customer_id, contactId: via.rows[0].id };
  const legacy = await c.query<{ id: string }>(`SELECT id FROM customers WHERE ${column} = $1 AND merged_into_id IS NULL`, [value]);
  return legacy.rows[0] ? { customerId: legacy.rows[0].id } : undefined;
}

async function resolveCustomer(
  c: Client,
  m: NormalizedMessage,
  numberId: string,
): Promise<{ id: string; contactId: string; created: boolean; identityConflict: boolean }> {
  const { phone, bsuid, name } = m.contact;
  if (!phone && !bsuid) throw new Error('Message has no phone number or WhatsApp user ID');

  let byPhone = await findOwner(c, 'phone', phone);
  let byBsuid = await findOwner(c, 'bsuid', bsuid);
  let existing = byPhone ?? byBsuid;
  const identityConflict = Boolean(byPhone && byBsuid && byPhone.customerId !== byBsuid.customerId);

  if (!existing) {
    const stage = await c.query<{ id: string }>('SELECT id FROM stages WHERE is_active ORDER BY position LIMIT 1');
    const stageId = stage.rows[0]?.id;
    if (!stageId) throw new Error('No active lifecycle stage exists. Add one before receiving messages.');
    const inserted = await c.query<{ id: string }>(
      `INSERT INTO customers (name, phone, bsuid, first_contact_number_id, stage_id) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING id`,
      [name ?? null, phone ?? null, bsuid ?? null, numberId, stageId],
    );
    if (inserted.rows[0]) {
      const contact = await c.query<{ id: string }>(
        'INSERT INTO customer_contacts (customer_id, phone, bsuid, is_primary) VALUES ($1, $2, $3, true) RETURNING id',
        [inserted.rows[0].id, phone ?? null, bsuid ?? null],
      );
      return { id: inserted.rows[0].id, contactId: contact.rows[0]!.id, created: true, identityConflict: false };
    }
    // Another request created the same customer a moment ago. Use theirs.
    byPhone = await findOwner(c, 'phone', phone);
    byBsuid = await findOwner(c, 'bsuid', bsuid);
    existing = byPhone ?? byBsuid;
    if (!existing) throw new Error('Could not create or find the customer');
  }

  // A customer from before client numbers existed may have no number record yet.
  let contactId = existing.contactId;
  if (!contactId) {
    const made = await c.query<{ id: string }>(
      `INSERT INTO customer_contacts (customer_id, phone, bsuid, is_primary)
       VALUES ($1, $2, $3, NOT EXISTS (SELECT 1 FROM customer_contacts WHERE customer_id = $1)) ON CONFLICT DO NOTHING RETURNING id`,
      [existing.customerId, phone ?? null, identityConflict ? null : (bsuid ?? null)],
    );
    contactId = made.rows[0]?.id;
    if (!contactId) {
      contactId = (await c.query<{ id: string }>('SELECT id FROM customer_contacts WHERE customer_id = $1 AND (phone = $2 OR bsuid = $3) LIMIT 1', [existing.customerId, phone ?? null, bsuid ?? null])).rows[0]?.id;
    }
    if (!contactId) throw new Error('Could not find or create the client number');
  }

  // Fill in details we did not have. Existing values are never overwritten, so a name an employee typed stays.
  const contact = await c.query<{ is_primary: boolean }>(
    'UPDATE customer_contacts SET phone = COALESCE(phone, $2), bsuid = COALESCE(bsuid, $3) WHERE id = $1 RETURNING is_primary',
    [contactId, phone && !(byPhone && byPhone.contactId !== contactId) ? phone : null, identityConflict ? null : (bsuid ?? null)],
  );
  await c.query(
    `UPDATE customers SET
       phone = CASE WHEN $5 THEN COALESCE(phone, $2) ELSE phone END,
       bsuid = CASE WHEN $5 THEN COALESCE(bsuid, $3) ELSE bsuid END,
       name = COALESCE(name, $4), updated_at = now()
     WHERE id = $1`,
    [existing.customerId, phone ?? null, identityConflict ? null : (bsuid ?? null), name ?? null, contact.rows[0]?.is_primary ?? true],
  );
  return { id: existing.customerId, contactId, created: false, identityConflict };
}

export function createPgIngestStore(pool: Pool): IngestStore {
  return {
    async ingestMessage(m, provider): Promise<IngestResult> {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');

        const numberId = await resolveBusinessNumber(c, m, provider);
        const customer = await resolveCustomer(c, m, numberId);

        // xmax = 0 is how Postgres tells us the row was just inserted rather than already there.
        const conv = await c.query<{ id: string; created: boolean }>(
          `INSERT INTO conversations (customer_id, business_number_id, contact_id)
           VALUES ($1, $2, $3)
           ON CONFLICT (customer_id, business_number_id, contact_id)
           DO UPDATE SET updated_at = now()
           RETURNING id, (xmax = 0) AS created`,
          [customer.id, numberId, customer.contactId],
        );
        const conversationId = conv.rows[0]!.id;
        const conversationCreated = conv.rows[0]!.created;

        const status = m.direction === 'inbound' ? 'received' : 'sent';
        const inserted = await c.query(
          `INSERT INTO messages (conversation_id, external_id, direction, type, body, media_id, media_mime_type, media_filename, source, status, sent_at, raw)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)
           ON CONFLICT (external_id) WHERE external_id IS NOT NULL DO NOTHING
           RETURNING id`,
          [
            conversationId,
            m.externalId,
            m.direction,
            m.type,
            m.text ?? null,
            m.mediaId ?? null,
            m.mediaMimeType ?? null,
            m.mediaFilename ?? null,
            m.source,
            status,
            m.timestamp,
            m.raw === undefined ? null : JSON.stringify(m.raw),
          ],
        );

        if (inserted.rows.length === 0) {
          await c.query('COMMIT');
          return {
            outcome: 'duplicate',
            customerId: customer.id,
            conversationId,
            customerCreated: customer.created,
            conversationCreated,
            identityConflict: customer.identityConflict,
          };
        }

        // Update the conversation. Rules:
        //  - history imports never add unread counts or change the status
        //  - a message older than the latest one (arrived late) never changes the status
        //  - customer wrote: "new" stays "new", anything else becomes "pending_us" (we owe a reply)
        //  - we wrote: "pending_customer" (waiting for them), and the unread count goes back to 0
        await c.query(
          `UPDATE conversations SET
             status = CASE
               WHEN $4::text = 'history' THEN status
               WHEN last_message_at IS NOT NULL AND $2::timestamptz < last_message_at THEN status
               WHEN $3::text = 'inbound' THEN (CASE WHEN status = 'new' THEN 'new' ELSE 'pending_us' END)
               ELSE 'pending_customer'
             END,
             unread_count = CASE
               WHEN $4::text = 'history' THEN unread_count
               WHEN last_message_at IS NOT NULL AND $2::timestamptz < last_message_at THEN unread_count
               WHEN $3::text = 'inbound' THEN unread_count + 1
               ELSE 0 -- a reply, even one typed on the phone, clears the unread count
             END,
             -- The oldest customer message not answered yet. A reply (even typed on the phone) clears it.
             awaiting_since = CASE
               WHEN $4::text = 'history' THEN awaiting_since
               WHEN last_message_at IS NOT NULL AND $2::timestamptz < last_message_at THEN awaiting_since
               WHEN $3::text = 'inbound' THEN COALESCE(awaiting_since, $2::timestamptz)
               ELSE NULL
             END,
             alert_level = CASE
               WHEN $4::text = 'history' THEN alert_level
               WHEN last_message_at IS NOT NULL AND $2::timestamptz < last_message_at THEN alert_level
               WHEN $3::text = 'inbound' THEN alert_level
               ELSE 0
             END,
             last_message_at  = GREATEST(last_message_at, $2::timestamptz),
             last_inbound_at  = CASE WHEN $3::text = 'inbound'  THEN GREATEST(last_inbound_at,  $2::timestamptz) ELSE last_inbound_at END,
             last_outbound_at = CASE WHEN $3::text = 'outbound' THEN GREATEST(last_outbound_at, $2::timestamptz) ELSE last_outbound_at END,
             updated_at = now()
           WHERE id = $1`,
          [conversationId, m.timestamp, m.direction, m.source],
        );
        await c.query(
          `UPDATE customers SET last_interaction_at = GREATEST(last_interaction_at, $2::timestamptz), updated_at = now()
           WHERE id = $1`,
          [customer.id, m.timestamp],
        );
        if (m.direction === 'outbound') await c.query(CLEAR_ALERT_NOTIFICATIONS_SQL, [conversationId]);

        await c.query('COMMIT');
        return {
          outcome: 'stored',
          customerId: customer.id,
          conversationId,
          customerCreated: customer.created,
          conversationCreated,
          identityConflict: customer.identityConflict,
        };
      } catch (err) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        c.release();
      }
    },

    async applyStatus(s: NormalizedStatus): Promise<StatusOutcome> {
      // Ranking keeps statuses moving forward only: pending < sent < failed < delivered < read.
      const rank = (col: string) =>
        `(CASE ${col} WHEN 'pending' THEN 0 WHEN 'sent' THEN 1 WHEN 'failed' THEN 2 WHEN 'delivered' THEN 3 WHEN 'read' THEN 4 ELSE -1 END)`;
      const updated = await pool.query(
        `UPDATE messages
         SET status = $2, status_updated_at = $3,
             error = CASE WHEN $2 = 'failed' THEN $4 ELSE error END
         WHERE external_id = $1 AND direction = 'outbound' AND ${rank('$2::text')} > ${rank('status')}
         RETURNING id`,
        [s.externalId, s.status, s.timestamp, s.errorMessage ?? null],
      );
      if (updated.rows.length > 0) return 'updated';
      const exists = await pool.query(
        "SELECT 1 FROM messages WHERE external_id = $1 AND direction = 'outbound'",
        [s.externalId],
      );
      return exists.rows.length > 0 ? 'ignored' : 'not_found';
    },

    async findMedia(messageId): Promise<MediaInfo | null> {
      // A malformed id must give "not found", not a database error.
      if (!/^[0-9a-f-]{36}$/i.test(messageId)) return null;
      const res = await pool.query(
        'SELECT media_id, media_mime_type, media_filename FROM messages WHERE id = $1 AND media_id IS NOT NULL',
        [messageId],
      );
      const r = res.rows[0];
      return r ? { mediaId: r.media_id, mimeType: r.media_mime_type, filename: r.media_filename } : null;
    },

    async listRecentMessages(limit): Promise<IngestedMessageRow[]> {
      const res = await pool.query(
        `SELECT m.id AS message_id, m.conversation_id, m.external_id, m.direction, m.type, m.body, m.status, m.media_id, m.source, m.sent_at,
                cu.name AS customer_name, cu.phone AS customer_phone,
                bn.label AS number_label, co.status AS conversation_status, co.unread_count
         FROM messages m
         JOIN conversations co ON co.id = m.conversation_id
         JOIN customers cu ON cu.id = co.customer_id
         JOIN business_numbers bn ON bn.id = co.business_number_id
         ORDER BY m.sent_at DESC, m.created_at DESC
         LIMIT $1`,
        [limit],
      );
      return res.rows.map((r) => ({
        messageId: r.message_id,
        conversationId: r.conversation_id,
        externalId: r.external_id,
        direction: r.direction,
        type: r.type,
        body: r.body,
        status: r.status,
        mediaId: r.media_id,
        source: r.source,
        sentAt: r.sent_at,
        customerName: r.customer_name,
        customerPhone: r.customer_phone,
        numberLabel: r.number_label,
        conversationStatus: r.conversation_status,
        unreadCount: r.unread_count,
      }));
    },

    async counts(): Promise<IngestCounts> {
      const res = await pool.query(
        `SELECT (SELECT count(*) FROM business_numbers)::int AS business_numbers,
                (SELECT count(*) FROM customers)::int        AS customers,
                (SELECT count(*) FROM conversations)::int    AS conversations,
                (SELECT count(*) FROM messages)::int         AS messages`,
      );
      const r = res.rows[0];
      return {
        businessNumbers: r.business_numbers,
        customers: r.customers,
        conversations: r.conversations,
        messages: r.messages,
      };
    },
  };
}
