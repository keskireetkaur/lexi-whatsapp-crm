-- 004_webhook_retry.sql
-- Lets failed webhook events be retried later with a growing delay.
ALTER TABLE webhook_events ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT now();
DROP INDEX IF EXISTS webhook_events_unprocessed_idx;
CREATE INDEX webhook_events_pending_idx ON webhook_events (next_attempt_at)
  WHERE processed_at IS NULL;
