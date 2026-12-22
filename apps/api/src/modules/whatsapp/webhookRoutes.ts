import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Config } from '../../config.js';
import { requireRole } from '../auth/guards.js';
import type { WebhookEventStore } from './eventStore.js';
import { safeEqualStrings } from './signature.js';
import type { WhatsAppProvider } from './types.js';

export interface WebhookDeps {
  config: Config;
  provider: WhatsAppProvider;
  events: WebhookEventStore;
}

function isWhatsAppPayload(p: unknown): boolean {
  if (typeof p !== 'object' || p === null) return false;
  const o = p as { object?: unknown; entry?: unknown };
  return o.object === 'whatsapp_business_account' && Array.isArray(o.entry);
}

export async function webhookRoutes(app: FastifyInstance, deps: WebhookDeps): Promise<void> {
  // Signature checking needs the EXACT bytes WhatsApp sent, so inside this plugin only,
  // JSON bodies are kept as a raw string and parsed by hand below.
  try {
    app.removeContentTypeParser('application/json');
  } catch {
    // nothing to remove
  }
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => {
    done(null, body);
  });

  // WhatsApp calls this once when you register the webhook, to prove you own it.
  app.get('/webhooks/whatsapp', async (request, reply) => {
    const q = request.query as Record<string, string | undefined>;
    const token = q['hub.verify_token'];
    const challenge = q['hub.challenge'];
    if (
      q['hub.mode'] === 'subscribe' &&
      token &&
      challenge &&
      safeEqualStrings(token, deps.config.WHATSAPP_VERIFY_TOKEN)
    ) {
      return reply.code(200).type('text/plain').send(challenge);
    }
    return reply.code(403).send({ error: 'Verification failed' });
  });

  // Every message and status update arrives here. Check it, save it, answer fast.
  // The real work happens later, in the background (Batch 1.2).
  app.post('/webhooks/whatsapp', { bodyLimit: 10 * 1024 * 1024 }, async (request, reply) => {
    const rawBody = typeof request.body === 'string' ? request.body : '';

    if (!deps.provider.verifyRequest(request.headers, rawBody)) {
      return reply.code(401).send({ error: 'Invalid signature' });
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return reply.code(400).send({ error: 'Body is not valid JSON' });
    }

    if (!isWhatsAppPayload(payload)) {
      return reply.code(200).send({ ok: true, ignored: true });
    }

    // WhatsApp resends the identical body if it does not hear back, so a hash of it catches repeats.
    const dedupeKey = createHash('sha256').update(rawBody).digest('hex');
    const { inserted } = await deps.events.insertIfNew('whatsapp', dedupeKey, payload);
    return reply.code(200).send({ ok: true, duplicate: !inserted });
  });

  // For admins: see the latest saved events.
  app.get('/webhooks/whatsapp/events', { preHandler: requireRole('admin') }, async (request) => {
    const raw = Number((request.query as { limit?: string }).limit);
    const limit = Number.isFinite(raw) && raw > 0 ? Math.min(raw, 100) : 20;
    return { events: await deps.events.listRecent(limit) };
  });
}
