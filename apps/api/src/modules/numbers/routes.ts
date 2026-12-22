import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Config } from '../../config.js';
import { audit } from '../audit/audit.js';
import { currentUser, requireAuth, requireRole } from '../auth/guards.js';
import type { Stores } from '../auth/store.js';
import { ProviderError } from '../whatsapp/metaProvider.js';
import type { ConnectionManager } from '../whatsapp/qr/manager.js';
import type { WhatsAppProvider } from '../whatsapp/types.js';
import type { NumberStore } from './store.js';

const idParams = z.object({ id: z.string().uuid() });
const connectBody = z.object({
  label: z.string().trim().min(1).max(80),
  // The "Phone number ID" Meta shows next to the number: digits only. It is NOT the phone number itself.
  providerNumberId: z.string().trim().regex(/^\d{5,30}$/, 'The Phone number ID is a long number made of digits only'),
});
const renameBody = z.object({ label: z.string().trim().min(1).max(80) });

export async function numberRoutes(
  app: FastifyInstance,
  deps: { numbers: NumberStore; provider: WhatsAppProvider; stores: Stores; config: Config; manager?: ConnectionManager },
): Promise<void> {
  const { numbers, provider, stores, config, manager } = deps;

  app.get('/numbers', { preHandler: requireAuth }, async () => ({ numbers: await numbers.list() }));

  // What an admin must paste into Meta's dashboard. The verify token is a secret, so admins only.
  app.get('/numbers/setup', { preHandler: requireRole('admin') }, async () => ({
    provider: provider.name,
    webhookPath: '/webhooks/whatsapp',
    verifyToken: config.WHATSAPP_VERIFY_TOKEN,
    graphVersion: config.WHATSAPP_GRAPH_VERSION,
  }));

  // Connect a number: check with WhatsApp that the ID and token really work, then save it.
  app.post('/numbers', { preHandler: requireRole('admin') }, async (request, reply) => {
    const body = connectBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'Invalid request' });

    let check;
    try {
      check = await provider.checkNumber(body.data.providerNumberId);
    } catch (err) {
      if (err instanceof ProviderError) {
        return reply.code(422).send({ code: 'check_failed', error: `WhatsApp said: ${err.message}` });
      }
      throw err;
    }
    const row = await numbers.connect({
      label: body.data.label,
      displayPhone: check.displayPhone,
      provider: provider.name,
      providerNumberId: body.data.providerNumberId,
    });
    await audit(stores, {
      actorUserId: currentUser(request).id,
      action: 'number.connected',
      entityType: 'business_number',
      entityId: row.id,
      details: { providerNumberId: body.data.providerNumberId },
    });
    return reply.code(201).send({ number: row, verifiedName: check.verifiedName ?? null });
  });

  // Re-test an existing number. Only a clear refusal from WhatsApp marks it disconnected;
  // a network hiccup must not lock staff out of replying.
  app.post('/numbers/:id/check', { preHandler: requireRole('admin') }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid number id' });
    const row = await numbers.get(params.data.id);
    if (!row) return reply.code(404).send({ error: 'Number not found' });
    try {
      await provider.checkNumber(row.providerNumberId);
      await numbers.setStatus(row.id, 'connected');
      return { ok: true, number: await numbers.get(row.id) };
    } catch (err) {
      if (!(err instanceof ProviderError)) throw err;
      const refused = err.status !== undefined && err.status >= 400 && err.status < 500;
      if (refused) await numbers.setStatus(row.id, 'disconnected');
      return { ok: false, error: err.message, number: await numbers.get(row.id) };
    }
  });

  app.patch('/numbers/:id', { preHandler: requireRole('admin') }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = renameBody.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: 'A name is required' });
    if (!(await numbers.get(params.data.id))) return reply.code(404).send({ error: 'Number not found' });
    await numbers.rename(params.data.id, body.data.label);
    return { number: await numbers.get(params.data.id) };
  });

  // Remove a number for good: unlink it from WhatsApp if it was linked by QR, then delete it and its chats.
  app.delete('/numbers/:id', { preHandler: requireRole('admin') }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid number id' });
    const row = await numbers.get(params.data.id);
    if (!row) return reply.code(404).send({ error: 'Number not found' });

    if (manager) {
      // Log the number out of WhatsApp and drop its saved login. Never blocks the removal if WhatsApp is unreachable.
      const phone = row.providerNumberId;
      const linked = (await manager.list()).filter((s) => s.businessNumberId === row.id || (row.provider === 'baileys' && s.phone === phone));
      for (const session of linked) await manager.unlink(session.id);
    }
    await numbers.remove(row.id);
    await audit(stores, {
      actorUserId: currentUser(request).id,
      action: 'number.removed',
      entityType: 'business_number',
      entityId: row.id,
      details: { label: row.label, displayPhone: row.displayPhone, providerNumberId: row.providerNumberId, conversationsDeleted: row.conversationCount },
    });
    return reply.code(204).send();
  });
}
