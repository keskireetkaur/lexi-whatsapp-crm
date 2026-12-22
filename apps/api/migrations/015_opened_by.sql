-- 015: "opened by" = the first agent who replied to a customer. Managers and admins never claim a customer (FR-11.5).
ALTER TABLE customers ADD COLUMN opened_by_id uuid REFERENCES users (id);
-- Customers that already have a reply from an agent: the earliest agent reply is who opened them.
UPDATE customers cu SET opened_by_id = x.uid FROM (
  SELECT DISTINCT ON (co.customer_id) co.customer_id, m.sent_by_user_id AS uid
  FROM messages m JOIN conversations co ON co.id = m.conversation_id JOIN users u ON u.id = m.sent_by_user_id
  WHERE m.direction = 'outbound' AND m.sent_by_user_id IS NOT NULL AND u.role = 'agent'
  ORDER BY co.customer_id, m.sent_at ASC
) x WHERE cu.id = x.customer_id AND cu.opened_by_id IS NULL;
