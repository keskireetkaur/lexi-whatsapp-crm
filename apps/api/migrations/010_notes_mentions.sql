-- 010: internal comments with @mentions, and notification de-duplication.
-- internal_notes (001) already exists with author_id, customer_id, conversation_id. Notes live ONLY in these tables
-- and are never passed to a WhatsApp provider, so they can never reach a customer.
CREATE TABLE internal_note_mentions (
  note_id    uuid NOT NULL REFERENCES internal_notes (id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,   -- who was tagged
  tagged_by  uuid REFERENCES users (id),                              -- who tagged them
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (note_id, user_id)
);
CREATE INDEX internal_note_mentions_user_idx ON internal_note_mentions (user_id);
CREATE INDEX internal_notes_conversation_idx ON internal_notes (conversation_id, created_at);

-- Lets background jobs run twice without notifying twice.
ALTER TABLE notifications ADD COLUMN dedupe_key text;
CREATE UNIQUE INDEX notifications_dedupe_unique ON notifications (user_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
