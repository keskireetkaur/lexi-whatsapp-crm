-- 012: unanswered-message alerts.
-- awaiting_since: arrival of the customer's OLDEST message that nobody has answered yet. NULL = nothing is waiting.
-- alert_level: highest level already notified for this wait (0-3). Existing conversations start at "not waiting",
-- so deploying this never fires a burst of alerts about old chats.
ALTER TABLE conversations ADD COLUMN awaiting_since timestamptz;
ALTER TABLE conversations ADD COLUMN alert_level smallint NOT NULL DEFAULT 0 CHECK (alert_level BETWEEN 0 AND 3);
ALTER TABLE conversations ADD COLUMN alert_raised_at timestamptz;
CREATE INDEX conversations_awaiting_idx ON conversations (awaiting_since) WHERE awaiting_since IS NOT NULL;
