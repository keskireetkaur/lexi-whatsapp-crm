-- 011: a note can be attached to ONE message and carry a flag (attention / clarification / follow-up / input needed).
-- message_id NULL = a comment on the whole conversation (010). Deleting a message or chat removes its flags.
ALTER TABLE internal_notes ADD COLUMN message_id uuid REFERENCES messages (id) ON DELETE CASCADE;
ALTER TABLE internal_notes ADD COLUMN flag text CHECK (flag IN ('attention', 'clarification', 'follow_up', 'input_needed'));
ALTER TABLE internal_notes ADD COLUMN resolved_at timestamptz;
ALTER TABLE internal_notes ADD COLUMN resolved_by_id uuid REFERENCES users (id);
CREATE INDEX internal_notes_message_idx ON internal_notes (message_id) WHERE message_id IS NOT NULL;
