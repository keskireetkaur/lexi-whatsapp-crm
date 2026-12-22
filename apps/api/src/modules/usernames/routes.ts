import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit/audit.js';
import { currentUser, requireAuth } from '../auth/guards.js';
import type { Stores } from '../auth/store.js';
import { USERNAME_RE, type UsernameStore } from './store.js';

const body = z.object({ username: z.string().trim().toLowerCase().regex(USERNAME_RE, 'Use 3 to 30 letters, numbers, dots, dashes or underscores, starting with a letter or number') });

/** Your own username, the handle colleagues type after @ to tag you in internal notes. */
export async function usernameRoutes(app: FastifyInstance, deps: { usernames: UsernameStore; stores: Stores }): Promise<void> {
  const { usernames, stores } = deps;
  app.get('/me/username', { preHandler: requireAuth }, async (request) => ({ username: await usernames.get(currentUser(request).id) }));
  app.put('/me/username', { preHandler: requireAuth }, async (request, reply) => {
    const parsed = body.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid username' });
    const me = currentUser(request);
    if ((await usernames.set(me.id, parsed.data.username)) === 'taken') return reply.code(409).send({ error: 'That username is already taken. Try another.' });
    await audit(stores, { actorUserId: me.id, action: 'user.username_set', entityType: 'user', entityId: me.id, details: { username: parsed.data.username } });
    return { username: parsed.data.username };
  });
}
