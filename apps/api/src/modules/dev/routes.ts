import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Config } from '../../config.js';
import { requireRole } from '../auth/guards.js';
import type { ConversationStore } from '../conversations/store.js';
import type { OutboundStore } from '../outbound/store.js';
import { buildInboundMediaPayload, buildInboundTextPayload, buildStatusPayload } from '../whatsapp/samplePayloads.js';
import { signBody } from '../whatsapp/signature.js';

const inboundBody = z.object({
  name: z.string().trim().max(80).default('Demo Customer'),
  phone: z.string().regex(/^\d{8,15}$/, 'Digits only, with country code, e.g. 919876543210'),
  text: z.string().trim().min(1).max(1000),
  kind: z.enum(['text', 'image']).default('text'),
  numberId: z.string().trim().min(1).max(40).default('test-number-1'),
});
const statusBody = z.object({
  conversationId: z.string().uuid(),
  status: z.enum(['delivered', 'read']),
});

/**
 * DEMO TOOLS. Only registered when the fake WhatsApp provider is in use (never in production).
 * They push fake customer messages through the REAL webhook, so the whole pipeline is exercised.
 */
export async function devRoutes(
  app: FastifyInstance,
  deps: { config: Config; conversations: ConversationStore; outbound: OutboundStore },
): Promise<void> {
  const { config, conversations, outbound } = deps;

  async function postToWebhook(payload: unknown) {
    const raw = JSON.stringify(payload);
    return app.inject({
      method: 'POST',
      url: '/webhooks/whatsapp',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': signBody(config.WHATSAPP_APP_SECRET, raw) },
      payload: raw,
    });
  }

  app.post('/dev/simulate-inbound', { preHandler: requireRole('admin') }, async (request, reply) => {
    const body = inboundBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'Invalid request' });
    const b = body.data;
    const common = { phoneNumberId: b.numberId, waId: b.phone, name: b.name };
    const res = await postToWebhook(
      b.kind === 'image' ? buildInboundMediaPayload({ ...common, kind: 'image', caption: b.text }) : buildInboundTextPayload({ ...common, text: b.text }),
    );
    return reply.code(res.statusCode === 200 ? 200 : 502).send({ ok: res.statusCode === 200 });
  });

  // Pretend WhatsApp says our latest reply in this conversation was delivered / read.
  app.post('/dev/simulate-status', { preHandler: requireRole('admin') }, async (request, reply) => {
    const body = statusBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'Invalid request' });
    const target = await outbound.getSendTarget(body.data.conversationId);
    const externalId = await conversations.latestOutboundExternalId(body.data.conversationId);
    if (!target || !externalId) return reply.code(404).send({ error: 'No sent reply in this conversation yet' });
    const res = await postToWebhook(
      buildStatusPayload({
        phoneNumberId: target.providerNumberId,
        messageId: externalId,
        recipientId: (target.customerPhone ?? '').replace('+', ''),
        status: body.data.status,
      }),
    );
    return reply.code(res.statusCode === 200 ? 200 : 502).send({ ok: res.statusCode === 200 });
  });
}
