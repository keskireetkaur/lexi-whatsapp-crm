-- 009: a client (customers row) can have several WhatsApp numbers; every chat belongs to one of them.
-- Assignment already exists as customers.owner_id (001_init.sql). Existing data is kept: every client gets its
-- current number as its main number, and every chat is linked to it.
CREATE TABLE customer_contacts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  phone       text,                     -- normalized E.164
  bsuid       text,                     -- WhatsApp user id ("lid:...") when the phone is not known
  label       text,                     -- e.g. "Office", "Personal"
  is_primary  boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (phone IS NOT NULL OR bsuid IS NOT NULL)
);
-- One WhatsApp number can belong to only one client: this is what prevents duplicate client profiles.
CREATE UNIQUE INDEX customer_contacts_phone_unique ON customer_contacts (phone) WHERE phone IS NOT NULL;
CREATE UNIQUE INDEX customer_contacts_bsuid_unique ON customer_contacts (bsuid) WHERE bsuid IS NOT NULL;
CREATE INDEX customer_contacts_customer_idx ON customer_contacts (customer_id);

INSERT INTO customer_contacts (customer_id, phone, bsuid, is_primary)
SELECT id, phone, bsuid, true FROM customers WHERE merged_into_id IS NULL AND (phone IS NOT NULL OR bsuid IS NOT NULL);

ALTER TABLE conversations ADD COLUMN contact_id uuid REFERENCES customer_contacts (id);
UPDATE conversations co SET contact_id = cc.id FROM customer_contacts cc WHERE cc.customer_id = co.customer_id AND cc.is_primary;
-- Chats of clients already merged away (or without any number) get a placeholder number so nothing is lost.
INSERT INTO customer_contacts (customer_id, label, bsuid, is_primary)
SELECT DISTINCT co.customer_id, 'Merged', 'merged:' || co.customer_id::text, true FROM conversations co WHERE co.contact_id IS NULL;
UPDATE conversations co SET contact_id = cc.id FROM customer_contacts cc WHERE co.contact_id IS NULL AND cc.customer_id = co.customer_id AND cc.is_primary;
ALTER TABLE conversations ALTER COLUMN contact_id SET NOT NULL;
ALTER TABLE conversations DROP CONSTRAINT conversations_customer_id_business_number_id_key;
CREATE UNIQUE INDEX conversations_thread_unique ON conversations (customer_id, business_number_id, contact_id);
CREATE INDEX conversations_contact_idx ON conversations (contact_id);
