import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { currentUser, requireAuth } from '../auth/guards.js';
import type { TypingTracker } from './typing.js';

const idParams = z.object({ id: z.string().uuid() });

export async function presenceRoutes(app: FastifyInstance, deps: { typing: TypingTracker }): Promise<void> {
  // The reply box pings this every few seconds while someone types.
  app.post('/conversations/:id/typing', { preHandler: requireAuth }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid conversation id' });
    const me = currentUser(request);
    deps.typing.ping(params.data.id, { id: me.id, name: me.name });
    return reply.code(204).send();
  });
  // Sent (or cleared) their message: stop showing them as typing.
  app.delete('/conversations/:id/typing', { preHandler: requireAuth }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid conversation id' });
    deps.typing.clear(params.data.id, currentUser(request).id);
    return reply.code(204).send();
  });
  app.get('/conversations/:id/typing', { preHandler: requireAuth }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid conversation id' });
    return { typing: deps.typing.others(params.data.id, currentUser(request).id) };
  });
}
