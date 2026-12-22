/**
 * Once a conversation is no longer waiting for us (an employee replied, from the CRM or from the phone), its
 * "unanswered" notifications are marked read. Runs in the same transaction that cleared conversations.awaiting_since.
 * $1 = conversation id.
 */
export const CLEAR_ALERT_NOTIFICATIONS_SQL = `
  UPDATE notifications SET read_at = now()
  WHERE type = 'unanswered_message' AND link = 'conversation:' || ($1::uuid)::text AND read_at IS NULL
    AND EXISTS (SELECT 1 FROM conversations WHERE id = $1::uuid AND awaiting_since IS NULL)`;
