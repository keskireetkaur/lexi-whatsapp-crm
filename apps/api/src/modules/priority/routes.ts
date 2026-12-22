import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit/audit.js';
import { currentUser, requireAuth, requireRole } from '../auth/guards.js';
import type { Stores } from '../auth/store.js';
import { LABEL, LABEL_TO_LEVEL, rulesSchema } from './rules.js';
import { recomputePriorities } from './service.js';
import type { PriorityStore } from './store.js';

const idParams = z.object({ id: z.string().uuid() });
const overrideBody = z.object({
  level: z.enum(['P1', 'P2', 'P3', 'P4']).nullable(),
  reason: z.string().trim().max(300).default(''),
  /** Hours from now. Leave out to keep it until someone removes it. */
  expiresInHours: z.number().int().min(1).max(24 * 90).optional(),
});
const queueQuery = z.object({ mine: z.enum(['1', '0']).optional() });

export async function priorityRoutes(app: FastifyInstance, deps: { priority: PriorityStore; stores: Stores }): Promise<void> {
  const { priority, stores } = deps;

  // "Who needs a reply first": chats waiting for a reply, most urgent customer first.
  app.get('/priority/queue', { preHandler: requireAuth }, async (request, reply) => {
    const q = queueQuery.safeParse(request.query);
    if (!q.success) return reply.code(400).send({ error: 'Invalid filter' });
    const now = new Date();
    let rows = await priority.queue(now);
    if (q.data.mine === '1') rows = rows.filter((r) => r.ownerId === currentUser(request).id);
    return { queue: rows.map((r, i) => ({ ...r, rank: i + 1, label: LABEL[r.priority], waitingMinutes: Math.floor((now.getTime() - r.awaitingSince.getTime()) / 60000) })) };
  });

  app.get('/settings/priority', { preHandler: requireAuth }, async () => ({ rules: await priority.getRules(), ...(await priority.stageAndTagNames()) }));

  app.put('/settings/priority', { preHandler: requireRole('admin') }, async (request, reply) => {
    const body = rulesSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'Check the numbers: whole numbers only' });
    await priority.setRules(body.data);
    await audit(stores, { actorUserId: currentUser(request).id, action: 'settings.priority', details: body.data });
    const rescored = await recomputePriorities(priority);
    return { rules: body.data, rescored };
  });

  // A manager's or admin's manual choice. It stays until removed or until it expires, and always needs a reason.
  app.put('/customers/:id/priority', { preHandler: requireRole('manager', 'admin') }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = overrideBody.safeParse(request.body);
    if (!params.success) return reply.code(400).send({ error: 'Invalid customer id' });
    if (!body.success) return reply.code(400).send({ error: 'Invalid priority' });
    const me = currentUser(request);
    const id = params.data.id;
    if (body.data.level === null) {
      const done = await priority.clearOverride(id);
      if (!done) return reply.code(404).send({ error: 'Customer not found' });
      await audit(stores, { actorUserId: me.id, action: 'customer.priority_override_removed', entityType: 'customer', entityId: id, details: { before: done.before } });
    } else {
      if (body.data.reason.length < 3) return reply.code(400).send({ error: 'Give a short reason for the override' });
      const until = body.data.expiresInHours ? new Date(Date.now() + body.data.expiresInHours * 3_600_000) : null;
      const level = LABEL_TO_LEVEL[body.data.level]!;
      const done = await priority.setOverride(id, { level, reason: body.data.reason, byId: me.id, until });
      if (!done) return reply.code(404).send({ error: 'Customer not found' });
      await audit(stores, { actorUserId: me.id, action: 'customer.priority_overridden', entityType: 'customer', entityId: id, details: { before: done.before, after: level, reason: body.data.reason, until } });
    }
    await recomputePriorities(priority, [id]);
    const row = (await priority.loadSignals(new Date(), [id]))[0];
    return { priority: row?.stored.priority, reason: row?.stored.reason };
  });
}
