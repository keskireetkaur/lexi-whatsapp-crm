import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit/audit.js';
import { currentUser, requireAuth } from '../auth/guards.js';
import type { Stores } from '../auth/store.js';
import { serviceWindow } from '../outbound/window.js';
import type { ConversationStore, ConversationSummary } from './store.js';

const idParams = z.object({ id: z.string().uuid() });
const listQuery = z.object({
  numberId: z.string().uuid().optional(),
  status: z.enum(['new', 'open', 'pending_customer', 'pending_us', 'followup_required', 'resolved']).optional(),
  q: z.string().trim().max(100).optional(),
  /** "1" = only clients assigned to me. */
  mine: z.enum(['1', '0']).optional(),
  customerId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

/** Adds what the screen needs to decide whether the reply box is usable. */
function withWindow(c: ConversationSummary, alwaysOpen = false) {
  if (alwaysOpen) return { ...c, windowOpen: true, windowExpiresAt: null };
  const w = serviceWindow(c.lastInboundAt);
  return { ...c, windowOpen: w.open, windowExpiresAt: w.expiresAt };
}

const actionBody = z.object({ action: z.enum(['resolve', 'reopen']) });

export async function conversationRoutes(
  app: FastifyInstance,
  deps: { conversations: ConversationStore; stores: Stores; /** QR-linked numbers have no 24-hour reply rule. */ alwaysOpen?: boolean },
): Promise<void> {
  const { conversations, stores } = deps;
  const win = (c: ConversationSummary) => withWindow(c, deps.alwaysOpen);

  app.get('/conversations', { preHandler: requireAuth }, async (request, reply) => {
    const q = listQuery.safeParse(request.query);
    if (!q.success) return reply.code(400).send({ error: 'Invalid filter' });
    const { mine, ...filter } = q.data;
    const rows = await conversations.list({ ...filter, q: filter.q || undefined, ownerId: mine === '1' ? currentUser(request).id : undefined });
    return { conversations: rows.map(win) };
  });

  app.get('/conversations/:id', { preHandler: requireAuth }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid conversation id' });
    const conv = await conversations.get(params.data.id);
    if (!conv) return reply.code(404).send({ error: 'Conversation not found' });
    return { conversation: win(conv), messages: await conversations.messages(conv.id, 200) };
  });

  // Opening a conversation clears its unread count. (Who "owns" it is added in Batch 2.3.)
  app.post('/conversations/:id/read', { preHandler: requireAuth }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid conversation id' });
    if (!(await conversations.markRead(params.data.id))) return reply.code(404).send({ error: 'Conversation not found' });
    return reply.code(204).send();
  });

  // Mark a conversation resolved, or bring it back. A new customer message also reopens it by itself.
  app.post('/conversations/:id/status', { preHandler: requireAuth }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = actionBody.safeParse(request.body);
    if (!params.success) return reply.code(400).send({ error: 'Invalid conversation id' });
    if (!body.success) return reply.code(400).send({ error: 'Action must be "resolve" or "reopen"' });
    const done = body.data.action === 'resolve' ? await conversations.resolve(params.data.id) : await conversations.reopen(params.data.id);
    if (!done) return reply.code(404).send({ error: 'Conversation not found' });
    await audit(stores, {
      actorUserId: currentUser(request).id,
      action: body.data.action === 'resolve' ? 'conversation.resolved' : 'conversation.reopened',
      entityType: 'conversation',
      entityId: params.data.id,
    });
    const conv = await conversations.get(params.data.id);
    return { conversation: conv ? win(conv) : null };
  });
}
