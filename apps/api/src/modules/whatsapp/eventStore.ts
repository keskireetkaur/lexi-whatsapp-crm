import type { Pool } from '../../db/pool.js';

export interface StoredWebhookEvent {
  id: string;
  provider: string;
  payload: unknown;
  attempts: number;
}

export interface RecentWebhookEvent {
  id: string;
  receivedAt: Date;
  processedAt: Date | null;
  attempts: number;
  error: string | null;
  payloadPreview: string;
}

export interface WebhookEventStore {
  /** Saves a raw event. Returns inserted=false if the exact same event was already saved. */
  insertIfNew(provider: string, dedupeKey: string, payload: unknown): Promise<{ inserted: boolean }>;
  /** Takes up to `limit` unprocessed events that are due, and counts an attempt on each. */
  claimBatch(limit: number, maxAttempts: number): Promise<StoredWebhookEvent[]>;
  markProcessed(id: string): Promise<void>;
  markFailed(id: string, error: string): Promise<void>;
  /** Events that failed too many times and will not be retried. */
  countStuck(maxAttempts: number): Promise<number>;
  listRecent(limit: number): Promise<RecentWebhookEvent[]>;
}

type ClaimRow = { id: string; provider: string; payload: unknown; attempts: number; received_at: Date };
type RecentRow = {
  id: string;
  received_at: Date;
  processed_at: Date | null;
  attempts: number;
  error: string | null;
  payload: unknown;
};

export function createPgWebhookEventStore(pool: Pool): WebhookEventStore {
  return {
    async insertIfNew(provider, dedupeKey, payload) {
      const res = await pool.query(
        `INSERT INTO webhook_events (provider, dedupe_key, payload)
         VALUES ($1, $2, $3::jsonb)
         ON CONFLICT (provider, dedupe_key) DO NOTHING
         RETURNING id`,
        [provider, dedupeKey, JSON.stringify(payload)],
      );
      return { inserted: res.rows.length > 0 };
    },

    async claimBatch(limit, maxAttempts) {
      // The retry delay grows with each attempt: 30s, 2min, 4.5min, 8min, ...
      const res = await pool.query<ClaimRow>(
        `UPDATE webhook_events
         SET attempts = attempts + 1,
             next_attempt_at = now() + interval '30 seconds' * (attempts + 1) * (attempts + 1)
         WHERE id IN (
           SELECT id FROM webhook_events
           WHERE processed_at IS NULL AND attempts < $1 AND next_attempt_at <= now()
           ORDER BY received_at
           LIMIT $2
           FOR UPDATE SKIP LOCKED
         )
         RETURNING id, provider, payload, attempts, received_at`,
        [maxAttempts, limit],
      );
      return res.rows
        .sort((a, b) => a.received_at.getTime() - b.received_at.getTime())
        .map((r) => ({ id: r.id, provider: r.provider, payload: r.payload, attempts: r.attempts }));
    },

    async markProcessed(id) {
      await pool.query('UPDATE webhook_events SET processed_at = now(), error = NULL WHERE id = $1', [id]);
    },

    async markFailed(id, error) {
      await pool.query('UPDATE webhook_events SET error = $2 WHERE id = $1', [id, error]);
    },

    async countStuck(maxAttempts) {
      const res = await pool.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM webhook_events WHERE processed_at IS NULL AND attempts >= $1',
        [maxAttempts],
      );
      return Number(res.rows[0]?.count ?? 0);
    },

    async listRecent(limit) {
      const res = await pool.query<RecentRow>(
        `SELECT id, received_at, processed_at, attempts, error, payload
         FROM webhook_events ORDER BY received_at DESC LIMIT $1`,
        [limit],
      );
      return res.rows.map((r) => ({
        id: r.id,
        receivedAt: r.received_at,
        processedAt: r.processed_at,
        attempts: r.attempts,
        error: r.error,
        payloadPreview: JSON.stringify(r.payload).slice(0, 300),
      }));
    },
  };
}
