import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit/audit.js';
import { currentUser, requireAuth, requireRole } from '../auth/guards.js';
import type { Stores } from '../auth/store.js';
import { toAlert } from './service.js';
import type { AlertStore } from './store.js';
import { LEVEL_NAMES, thresholdsSchema } from './thresholds.js';

const listQuery = z.object({ mine: z.enum(['1', '0']).optional() });

export async function alertRoutes(app: FastifyInstance, deps: { alerts: AlertStore; stores: Stores }): Promise<void> {
  const { alerts, stores } = deps;

  // Conversations waiting for a reply that have reached at least level 1, most urgent first.
  app.get('/alerts', { preHandler: requireAuth }, async (request, reply) => {
    const q = listQuery.safeParse(request.query);
    if (!q.success) return reply.code(400).send({ error: 'Invalid filter' });
    const now = new Date();
    const thresholds = await alerts.getThresholds();
    let rows = (await alerts.listAwaiting()).map((r) => toAlert(r, thresholds, now)).filter((a) => a.level > 0);
    if (q.data.mine === '1') rows = rows.filter((a) => a.ownerId === currentUser(request).id);
    rows.sort((a, b) => b.level - a.level || b.minutesWaiting - a.minutesWaiting);
    const counts = { 1: 0, 2: 0, 3: 0 };
    rows.forEach((a) => (counts[a.level as 1 | 2 | 3] += 1));
    return { thresholds, levelNames: LEVEL_NAMES, counts, alerts: rows };
  });

  app.get('/settings/alerts', { preHandler: requireAuth }, async () => ({ thresholds: await alerts.getThresholds(), levelNames: LEVEL_NAMES }));

  app.put('/settings/alerts', { preHandler: requireRole('admin') }, async (request, reply) => {
    const body = thresholdsSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'Enter whole minutes for level1, level2 and level3' });
    await alerts.setThresholds(body.data);
    await audit(stores, { actorUserId: currentUser(request).id, action: 'settings.alerts', details: body.data });
    return { thresholds: body.data };
  });
}
