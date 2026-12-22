import type { EventHandler } from '../whatsapp/worker.js';
import type { WhatsAppProvider } from '../whatsapp/types.js';
import type { IngestStore } from './store.js';

const RECENT_STATUS_MS = 5 * 60 * 1000;

export interface ProcessorOptions {
  log?: (info: Record<string, unknown>, msg: string) => void;
}

/**
 * Builds the function the background worker runs for each saved webhook event:
 * raw payload -> provider-neutral events -> customers, conversations and messages.
 *
 * Saving is idempotent, so if this throws halfway and the event is retried,
 * the messages that were already saved are simply recognised as duplicates.
 */
export function createEventHandler(
  provider: WhatsAppProvider,
  ingest: IngestStore,
  opts: ProcessorOptions = {},
): EventHandler {
  return async (event) => {
    const parsed = provider.parseWebhook(event.payload);
    for (const e of parsed) {
      if (e.kind === 'message') {
        const result = await ingest.ingestMessage(e.message, provider.name);
        opts.log?.(
          {
            outcome: result.outcome,
            customerCreated: result.customerCreated,
            conversationCreated: result.conversationCreated,
            identityConflict: result.identityConflict,
          },
          'whatsapp message ingested',
        );
        if (result.identityConflict) {
          opts.log?.({ externalId: e.message.externalId }, 'phone and WhatsApp user ID match different customers; not merged');
        }
      }
      if (e.kind === 'status') {
        const outcome = await ingest.applyStatus(e.status);
        opts.log?.({ outcome, status: e.status.status, externalId: e.status.externalId }, 'whatsapp status applied');
        // A "delivered" can beat our own "message sent" bookkeeping by a moment. If the update is
        // fresh, fail on purpose so the worker retries it shortly. Older unknowns are just skipped.
        if (outcome === 'not_found' && Date.now() - e.status.timestamp.getTime() < RECENT_STATUS_MS) {
          throw new Error(`Status for ${e.status.externalId} arrived before the message was saved; will retry`);
        }
      }
    }
  };
}
