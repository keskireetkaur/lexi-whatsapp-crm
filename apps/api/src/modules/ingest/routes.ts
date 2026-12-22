import type { FastifyInstance } from 'fastify';
import { requireAuth, requireRole } from '../auth/guards.js';
import type { WhatsAppProvider } from '../whatsapp/types.js';
import type { IngestStore } from './store.js';

export async function ingestRoutes(
  app: FastifyInstance,
  deps: { ingest: IngestStore; provider: WhatsAppProvider },
): Promise<void> {
  // For admins while we build: see what the processor has saved. The real inbox arrives in Phase 2.
  app.get('/webhooks/whatsapp/ingested', { preHandler: requireRole('admin') }, async (request) => {
    const raw = Number((request.query as { limit?: string }).limit);
    const limit = Number.isFinite(raw) && raw > 0 ? Math.min(raw, 100) : 20;
    const [counts, messages] = await Promise.all([deps.ingest.counts(), deps.ingest.listRecentMessages(limit)]);
    return { counts, messages };
  });

  // Any logged-in employee can open the file behind an image, document, audio or video message.
  app.get('/messages/:id/media', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const info = await deps.ingest.findMedia(id);
    if (!info) return reply.code(404).send({ error: 'This message has no media' });

    let file;
    try {
      file = await deps.provider.downloadMedia(info.mediaId);
    } catch (err) {
      request.log.error({ err: (err as Error).message, messageId: id }, 'media download failed');
      return reply.code(502).send({ error: 'Could not fetch the file from WhatsApp. It may have expired.' });
    }

    const safeName = (info.filename ?? 'file').replace(/[^\w.\- ]/g, '_');
    return reply
      .header('content-type', file.mimeType || info.mimeType || 'application/octet-stream')
      .header('content-disposition', `inline; filename="${safeName}"`)
      .header('x-content-type-options', 'nosniff')
      .send(file.data);
  });
}
