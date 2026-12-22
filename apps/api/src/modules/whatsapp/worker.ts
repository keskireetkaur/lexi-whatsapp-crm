import type { StoredWebhookEvent, WebhookEventStore } from './eventStore.js';

export type EventHandler = (event: StoredWebhookEvent) => Promise<void>;

export interface WorkerOptions {
  batchSize?: number;
  maxAttempts?: number;
  intervalMs?: number;
  onError?: (event: StoredWebhookEvent, err: unknown) => void;
}

/** Handles one round of pending events. A failing event never stops the others. */
export async function processPending(
  store: WebhookEventStore,
  handler: EventHandler,
  opts: WorkerOptions = {},
): Promise<{ processed: number; failed: number }> {
  const events = await store.claimBatch(opts.batchSize ?? 20, opts.maxAttempts ?? 5);
  let processed = 0;
  let failed = 0;
  for (const event of events) {
    try {
      await handler(event);
      await store.markProcessed(event.id);
      processed++;
    } catch (err) {
      failed++;
      await store.markFailed(event.id, (err as Error).message.slice(0, 1000));
      opts.onError?.(event, err);
    }
  }
  return { processed, failed };
}

/** Polls for pending events every couple of seconds. stop() waits for the current round to finish. */
export function startWorker(store: WebhookEventStore, handler: EventHandler, opts: WorkerOptions = {}) {
  const intervalMs = opts.intervalMs ?? 2000;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let current: Promise<void> = Promise.resolve();

  const tick = async (): Promise<void> => {
    if (stopped) return;
    try {
      await processPending(store, handler, opts);
    } catch (err) {
      console.error('Webhook worker error:', (err as Error).message);
    }
    if (!stopped) {
      timer = setTimeout(() => {
        current = tick();
      }, intervalMs);
    }
  };
  current = tick();

  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await current;
    },
  };
}
