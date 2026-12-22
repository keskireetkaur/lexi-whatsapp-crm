-- 008: safe retry of failed replies without duplicates.
-- client_ref is the message id we hand to WhatsApp; re-sending with the same id lets WhatsApp drop a duplicate.
ALTER TABLE messages ADD COLUMN client_ref text;
ALTER TABLE messages ADD COLUMN attempts int NOT NULL DEFAULT 0;
