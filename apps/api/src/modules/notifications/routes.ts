import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { currentUser, requireAuth } from '../auth/guards.js';
import type { NotificationStore } from './store.js';

const idParams = z.object({ id: z.string().uuid() });

/** Each employee only ever sees their own notifications. */
export async function notificationRoutes(app: FastifyInstance, deps: { notifications: NotificationStore }): Promise<void> {
  const { notifications } = deps;
  app.get('/notifications', { preHandler: requireAuth }, async (request) => notifications.list(currentUser(request).id, 50));
  app.post('/notifications/read-all', { preHandler: requireAuth }, async (request) => ({ marked: await notifications.markAllRead(currentUser(request).id) }));
  app.post('/notifications/:id/read', { preHandler: requireAuth }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid notification id' });
    if (!(await notifications.markRead(currentUser(request).id, params.data.id))) return reply.code(404).send({ error: 'Notification not found' });
    return reply.code(204).send();
  });
}
