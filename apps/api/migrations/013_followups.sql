-- 013: follow-ups. The table already exists; these two columns record who finished one and how often it was snoozed.
ALTER TABLE follow_ups ADD COLUMN completed_by_id uuid REFERENCES users (id);
ALTER TABLE follow_ups ADD COLUMN snoozed_count int NOT NULL DEFAULT 0;
CREATE INDEX follow_ups_customer_idx ON follow_ups (customer_id, status);
