import type { Pool } from '../../db/pool.js';
import type { AddContactResult, ClientInfo, ClientStore, ContactRow } from './store.js';

const UUID = /^[0-9a-f-]{36}$/i;
const CONTACT_SELECT = `
  SELECT cc.id, cc.phone, cc.bsuid, cc.label, cc.is_primary,
         (SELECT count(*) FROM conversations co WHERE co.contact_id = cc.id)::int AS conversation_count
  FROM customer_contacts cc`;
const toContact = (r: Record<string, any>): ContactRow => ({ id: r.id, phone: r.phone, bsuid: r.bsuid, label: r.label, isPrimary: r.is_primary, conversationCount: r.conversation_count });

export function createPgClientStore(pool: Pool): ClientStore {
  return {
    async get(customerId): Promise<ClientInfo | null> {
      if (!UUID.test(customerId)) return null;
      const cu = (await pool.query('SELECT cu.id, cu.name, cu.owner_id, u.name AS owner_name FROM customers cu LEFT JOIN users u ON u.id = cu.owner_id WHERE cu.id = $1 AND cu.merged_into_id IS NULL', [customerId])).rows[0];
      if (!cu) return null;
      const contacts = await pool.query(`${CONTACT_SELECT} WHERE cc.customer_id = $1 ORDER BY cc.is_primary DESC, cc.created_at`, [customerId]);
      return { customerId: cu.id, name: cu.name, owner: cu.owner_id ? { id: cu.owner_id, name: cu.owner_name } : null, contacts: contacts.rows.map(toContact) };
    },

    async setOwner(customerId, ownerId) {
      if (!UUID.test(customerId)) return null;
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const cur = (await c.query('SELECT owner_id, name FROM customers WHERE id = $1 AND merged_into_id IS NULL FOR UPDATE', [customerId])).rows[0];
        if (!cur) {
          await c.query('ROLLBACK');
          return null;
        }
        await c.query('UPDATE customers SET owner_id = $2, updated_at = now() WHERE id = $1', [customerId, ownerId]);
        await c.query('COMMIT');
        return { previousOwnerId: cur.owner_id, customerName: cur.name };
      } catch (err) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        c.release();
      }
    },

    async addContact(customerId, { phone, label }, merge): Promise<AddContactResult> {
      if (!UUID.test(customerId)) return { result: 'no_customer' };
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        if (!(await c.query('SELECT id FROM customers WHERE id = $1 AND merged_into_id IS NULL FOR UPDATE', [customerId])).rows[0]) {
          await c.query('ROLLBACK');
          return { result: 'no_customer' };
        }
        const found = (
          await c.query(
            `SELECT cc.id, cc.customer_id, cu.name, (SELECT count(*) FROM conversations co WHERE co.customer_id = cu.id)::int AS chats
             FROM customer_contacts cc JOIN customers cu ON cu.id = cc.customer_id
             WHERE cc.phone = $1 AND cu.merged_into_id IS NULL`,
            [phone],
          )
        ).rows[0];

        let result: AddContactResult;
        if (!found) {
          const ins = await c.query<{ id: string }>('INSERT INTO customer_contacts (customer_id, phone, label, is_primary) VALUES ($1, $2, $3, false) RETURNING id', [customerId, phone, label]);
          result = { result: 'ok', contact: toContact((await c.query(`${CONTACT_SELECT} WHERE cc.id = $1`, [ins.rows[0]!.id])).rows[0]) };
        } else if (found.customer_id === customerId) {
          await c.query('ROLLBACK');
          return { result: 'already_linked' };
        } else if (!merge) {
          await c.query('ROLLBACK');
          return { result: 'in_use', other: { id: found.customer_id, name: found.name, conversationCount: found.chats } };
        } else {
          const other = found.customer_id as string;
          await c.query('SELECT id FROM customers WHERE id = $1 FOR UPDATE', [other]);
          // Each chat belongs to a client NUMBER and that number moves with it, so chats can never collide.
          await c.query('UPDATE customer_contacts SET customer_id = $1, is_primary = false WHERE customer_id = $2', [customerId, other]);
          const moved = await c.query('UPDATE conversations SET customer_id = $1 WHERE customer_id = $2', [customerId, other]);
          for (const t of ['internal_notes', 'follow_ups', 'ai_recommendations']) await c.query(`UPDATE ${t} SET customer_id = $1 WHERE customer_id = $2`, [customerId, other]);
          await c.query('INSERT INTO customer_requirements (customer_id, tag_id, added_by_id) SELECT $1, tag_id, added_by_id FROM customer_requirements WHERE customer_id = $2 ON CONFLICT DO NOTHING', [customerId, other]);
          await c.query(
            `UPDATE customers m SET name = COALESCE(m.name, o.name), organization = COALESCE(m.organization, o.organization), email = COALESCE(m.email, o.email),
               owner_id = COALESCE(m.owner_id, o.owner_id), last_interaction_at = GREATEST(m.last_interaction_at, o.last_interaction_at), updated_at = now()
             FROM customers o WHERE m.id = $1 AND o.id = $2`,
            [customerId, other],
          );
          await c.query('UPDATE customers SET merged_into_id = $1, updated_at = now() WHERE id = $2', [customerId, other]);
          if (label) await c.query('UPDATE customer_contacts SET label = $2 WHERE id = $1', [found.id, label]);
          result = { result: 'merged', contact: toContact((await c.query(`${CONTACT_SELECT} WHERE cc.id = $1`, [found.id])).rows[0]), mergedCustomerName: found.name, movedConversations: moved.rowCount ?? 0 };
        }
        await c.query('COMMIT');
        return result;
      } catch (err) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        c.release();
      }
    },

    async removeContact(customerId, contactId) {
      if (!UUID.test(customerId) || !UUID.test(contactId)) return 'not_found';
      const r = (await pool.query(`${CONTACT_SELECT} WHERE cc.id = $1 AND cc.customer_id = $2`, [contactId, customerId])).rows[0];
      if (!r) return 'not_found';
      if (r.is_primary) return 'primary';
      if (r.conversation_count > 0) return 'has_chats';
      await pool.query('DELETE FROM customer_contacts WHERE id = $1', [contactId]);
      return 'ok';
    },
  };
}
