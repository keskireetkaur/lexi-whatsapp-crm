-- 007_qr_sessions.sql
-- Numbers linked by scanning a QR code (like WhatsApp Web).
-- Link credentials are stored ENCRYPTED (AES-256-GCM); the key lives only in the .env file.

ALTER TABLE business_numbers DROP CONSTRAINT business_numbers_provider_check;
ALTER TABLE business_numbers ADD CONSTRAINT business_numbers_provider_check
  CHECK (provider IN ('mock', 'meta', 'baileys'));

CREATE TABLE wa_sessions (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label              text NOT NULL,
  status             text NOT NULL DEFAULT 'pairing'
                     CHECK (status IN ('pairing', 'connecting', 'connected', 'reconnecting',
                                       'disconnected', 'logged_out', 'qr_expired')),
  phone              text,                              -- digits only, known once the QR is scanned
  business_number_id uuid REFERENCES business_numbers (id),
  last_error         text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  last_connected_at  timestamptz
);
-- The same phone can only be linked once at a time.
CREATE UNIQUE INDEX wa_sessions_phone_unique ON wa_sessions (phone)
  WHERE phone IS NOT NULL AND status <> 'logged_out';

CREATE TABLE wa_auth_keys (
  session_id uuid  NOT NULL REFERENCES wa_sessions (id) ON DELETE CASCADE,
  type       text  NOT NULL,
  id         text  NOT NULL,
  value      bytea NOT NULL,                            -- encrypted
  PRIMARY KEY (session_id, type, id)
);
