-- 001_init.sql
-- Core schema for the WhatsApp CRM. Text columns with CHECK constraints are used
-- instead of Postgres enums so values are easy to change in later migrations.
-- Notes for the app code:
--   * "updated_at" is set by the application on each update.
--   * First-open ownership must be done atomically:
--       UPDATE conversations SET opened_by_id = $1, opened_at = now()
--       WHERE id = $2 AND opened_by_id IS NULL;
--   * messages.external_id and customers.phone/bsuid use PARTIAL unique indexes.

-- ---------- people who use the system ----------
CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL,
  name          text NOT NULL,
  password_hash text NOT NULL,
  role          text NOT NULL CHECK (role IN ('admin', 'manager', 'agent')),
  is_active     boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_unique ON users (lower(email));

-- ---------- Lexi's WhatsApp numbers ----------
CREATE TABLE business_numbers (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label                    text NOT NULL,
  display_phone            text NOT NULL,
  provider                 text NOT NULL DEFAULT 'mock' CHECK (provider IN ('mock', 'meta')),
  provider_phone_number_id text NOT NULL,
  status                   text NOT NULL DEFAULT 'pending'
                           CHECK (status IN ('pending', 'connected', 'disconnected')),
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_phone_number_id)
);

-- ---------- configurable lists ----------
CREATE TABLE stages (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL UNIQUE,
  position   int  NOT NULL,
  is_active  boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE requirement_tags (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL UNIQUE,
  is_active  boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app_settings (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ---------- customers ----------
CREATE TABLE customers (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                    text,
  organization            text,
  email                   text,
  phone                   text,   -- normalized E.164, may be missing
  bsuid                   text,   -- WhatsApp business-scoped user id, may be missing
  username                text,
  first_contact_number_id uuid REFERENCES business_numbers (id),
  stage_id                uuid NOT NULL REFERENCES stages (id),
  priority                text NOT NULL DEFAULT 'low'
                          CHECK (priority IN ('critical', 'high', 'medium', 'low')),
  priority_score          int  NOT NULL DEFAULT 0,
  priority_overridden     boolean NOT NULL DEFAULT false,
  priority_reason         text,
  owner_id                uuid REFERENCES users (id),
  notes                   text,
  last_interaction_at     timestamptz,
  next_followup_at        timestamptz,
  merged_into_id          uuid REFERENCES customers (id),
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CHECK (phone IS NOT NULL OR bsuid IS NOT NULL)
);
CREATE UNIQUE INDEX customers_phone_unique ON customers (phone)
  WHERE phone IS NOT NULL AND merged_into_id IS NULL;
CREATE UNIQUE INDEX customers_bsuid_unique ON customers (bsuid)
  WHERE bsuid IS NOT NULL AND merged_into_id IS NULL;
CREATE INDEX customers_stage_idx    ON customers (stage_id);
CREATE INDEX customers_priority_idx ON customers (priority);
CREATE INDEX customers_owner_idx    ON customers (owner_id);
CREATE INDEX customers_last_interaction_idx ON customers (last_interaction_at DESC);

CREATE TABLE customer_requirements (
  customer_id uuid NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  tag_id      uuid NOT NULL REFERENCES requirement_tags (id),
  added_by_id uuid REFERENCES users (id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, tag_id)
);

-- ---------- conversations and messages ----------
CREATE TABLE conversations (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id        uuid NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  business_number_id uuid NOT NULL REFERENCES business_numbers (id),
  status             text NOT NULL DEFAULT 'new'
                     CHECK (status IN ('new', 'open', 'pending_customer', 'pending_us',
                                       'followup_required', 'resolved')),
  opened_by_id       uuid REFERENCES users (id),   -- first employee to open it
  opened_at          timestamptz,
  owner_id           uuid REFERENCES users (id),   -- accountable employee
  unread_count       int NOT NULL DEFAULT 0,
  last_message_at    timestamptz,
  last_inbound_at    timestamptz,                  -- drives the 24-hour service window
  last_outbound_at   timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (customer_id, business_number_id)
);
CREATE INDEX conversations_unopened_idx ON conversations (last_message_at DESC)
  WHERE opened_by_id IS NULL;
CREATE INDEX conversations_owner_idx  ON conversations (owner_id);
CREATE INDEX conversations_status_idx ON conversations (status);
CREATE INDEX conversations_number_idx ON conversations (business_number_id);
CREATE INDEX conversations_last_message_idx ON conversations (last_message_at DESC);

CREATE TABLE messages (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id   uuid NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  external_id       text,   -- provider message id; used to prevent duplicates
  direction         text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  type              text NOT NULL DEFAULT 'text'
                    CHECK (type IN ('text', 'image', 'document', 'audio', 'video', 'other')),
  body              text,
  media_id          text,
  source            text NOT NULL DEFAULT 'live'
                    CHECK (source IN ('live', 'history', 'echo', 'dashboard')),
  sent_by_user_id   uuid REFERENCES users (id),
  status            text NOT NULL DEFAULT 'received'
                    CHECK (status IN ('received', 'pending', 'sent', 'delivered', 'read', 'failed')),
  status_updated_at timestamptz,
  error             text,
  sent_at           timestamptz NOT NULL,           -- time on the provider side
  raw               jsonb,                          -- original payload, for debugging
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX messages_external_id_unique ON messages (external_id)
  WHERE external_id IS NOT NULL;
CREATE INDEX messages_conversation_time_idx ON messages (conversation_id, sent_at);

CREATE TABLE internal_notes (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id     uuid NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  conversation_id uuid REFERENCES conversations (id) ON DELETE SET NULL,
  author_id       uuid NOT NULL REFERENCES users (id),
  body            text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX internal_notes_customer_idx ON internal_notes (customer_id, created_at DESC);

-- ---------- incoming webhook log (duplicate protection + retries) ----------
CREATE TABLE webhook_events (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider     text NOT NULL,
  dedupe_key   text NOT NULL,
  payload      jsonb NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  attempts     int NOT NULL DEFAULT 0,
  error        text,
  UNIQUE (provider, dedupe_key)
);
CREATE INDEX webhook_events_unprocessed_idx ON webhook_events (received_at)
  WHERE processed_at IS NULL;

-- ---------- history tables (who changed what, and why) ----------
CREATE TABLE assignment_history (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  from_user_id    uuid REFERENCES users (id),
  to_user_id      uuid REFERENCES users (id),
  changed_by_id   uuid REFERENCES users (id),
  reason          text,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE stage_history (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id   uuid NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  from_stage_id uuid REFERENCES stages (id),
  to_stage_id   uuid NOT NULL REFERENCES stages (id),
  actor_type    text NOT NULL CHECK (actor_type IN ('user', 'ai', 'system')),
  actor_user_id uuid REFERENCES users (id),
  reason        text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stage_history_customer_idx ON stage_history (customer_id, created_at DESC);

CREATE TABLE priority_history (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id   uuid NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  from_priority text,
  to_priority   text NOT NULL,
  score         int,
  actor_type    text NOT NULL CHECK (actor_type IN ('user', 'ai', 'system')),
  actor_user_id uuid REFERENCES users (id),
  reason        text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX priority_history_customer_idx ON priority_history (customer_id, created_at DESC);

CREATE TABLE requirement_history (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id   uuid NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  tag_id        uuid NOT NULL REFERENCES requirement_tags (id),
  action        text NOT NULL CHECK (action IN ('added', 'removed')),
  actor_type    text NOT NULL CHECK (actor_type IN ('user', 'ai', 'system')),
  actor_user_id uuid REFERENCES users (id),
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- ---------- follow-ups ----------
CREATE TABLE follow_ups (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id     uuid NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  conversation_id uuid REFERENCES conversations (id) ON DELETE SET NULL,
  assignee_id     uuid REFERENCES users (id),
  description     text NOT NULL,
  due_at          timestamptz NOT NULL,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'cancelled')),
  source          text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'ai')),
  completed_at    timestamptz,
  created_by_id   uuid REFERENCES users (id),
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX follow_ups_due_idx ON follow_ups (status, due_at);
CREATE INDEX follow_ups_assignee_idx ON follow_ups (assignee_id, status);

-- ---------- AI recommendations (kept next to human corrections) ----------
CREATE TABLE ai_recommendations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id     uuid NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  conversation_id uuid REFERENCES conversations (id) ON DELETE SET NULL,
  kind            text NOT NULL CHECK (kind IN ('stage', 'priority', 'requirement', 'summary',
                                                'followup', 'intent', 'escalation')),
  payload         jsonb NOT NULL,
  confidence      numeric(4, 3) CHECK (confidence >= 0 AND confidence <= 1),
  status          text NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'accepted', 'corrected', 'dismissed')),
  correction      jsonb,
  reviewed_by_id  uuid REFERENCES users (id),
  reviewed_at     timestamptz,
  model           text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_recommendations_pending_idx ON ai_recommendations (customer_id, kind)
  WHERE status = 'pending';

-- ---------- notifications and audit trail ----------
CREATE TABLE notifications (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  type       text NOT NULL,
  title      text NOT NULL,
  body       text,
  link       text,
  read_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_user_idx ON notifications (user_id, read_at, created_at DESC);

CREATE TABLE audit_log (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  action        text NOT NULL,
  entity_type   text,
  entity_id     text,
  details       jsonb,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_time_idx ON audit_log (created_at DESC);
