import { randomUUID } from 'node:crypto';
import type { RecentWebhookEvent, StoredWebhookEvent, WebhookEventStore } from '../modules/whatsapp/eventStore.js';

interface Row {
  id: string;
  provider: string;
  dedupeKey: string;
  payload: unknown;
  receivedAt: Date;
  processedAt: Date | null;
  attempts: number;
  error: string | null;
}

export type MemoryWebhookEvents = WebhookEventStore & { rows: Row[] };

/** In-memory version for tests. (It retries immediately; the real one waits between attempts.) */
export function createMemoryWebhookEvents(): MemoryWebhookEvents {
  const rows: Row[] = [];
  return {
    rows,
    async insertIfNew(provider, dedupeKey, payload) {
      if (rows.some((r) => r.provider === provider && r.dedupeKey === dedupeKey)) {
        return { inserted: false };
      }
      rows.push({
        id: randomUUID(),
        provider,
        dedupeKey,
        payload,
        receivedAt: new Date(),
        processedAt: null,
        attempts: 0,
        error: null,
      });
      return { inserted: true };
    },
    async claimBatch(limit, maxAttempts) {
      const due = rows.filter((r) => r.processedAt === null && r.attempts < maxAttempts).slice(0, limit);
      due.forEach((r) => (r.attempts += 1));
      return due.map<StoredWebhookEvent>((r) => ({
        id: r.id,
        provider: r.provider,
        payload: r.payload,
        attempts: r.attempts,
      }));
    },
    async markProcessed(id) {
      const r = rows.find((x) => x.id === id);
      if (r) {
        r.processedAt = new Date();
        r.error = null;
      }
    },
    async markFailed(id, error) {
      const r = rows.find((x) => x.id === id);
      if (r) r.error = error;
    },
    async countStuck(maxAttempts) {
      return rows.filter((r) => r.processedAt === null && r.attempts >= maxAttempts).length;
    },
    async listRecent(limit) {
      return rows
        .slice()
        .reverse()
        .slice(0, limit)
        .map<RecentWebhookEvent>((r) => ({
          id: r.id,
          receivedAt: r.receivedAt,
          processedAt: r.processedAt,
          attempts: r.attempts,
          error: r.error,
          payloadPreview: JSON.stringify(r.payload).slice(0, 300),
        }));
    },
  };
}
