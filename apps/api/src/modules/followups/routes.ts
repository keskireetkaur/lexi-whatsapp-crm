import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit/audit.js';
import { currentUser, requireAuth } from '../auth/guards.js';
import type { Stores } from '../auth/store.js';
import type { NotificationStore } from '../notifications/store.js';
import type { FollowUpStore } from './store.js';

const idParams = z.object({ id: z.string().uuid() });
const createBody = z.object({
  customerId: z.string().uuid(),
  conversationId: z.string().uuid().nullish(),
  description: z.string().trim().min(1, 'Write what needs to be followed up').max(1000),
  dueAt: z.coerce.date(),
  assigneeId: z.string().uuid().optional(),
});
const snoozeBody = z.object({ until: z.coerce.date().optional(), minutes: z.number().int().min(1).max(60 * 24 * 60).optional() }).refine((b) => b.until || b.minutes, { message: 'Say when to bring it back' });
const reassignBody = z.object({ assigneeId: z.string().uuid() });
const listQuery = z.object({ view: z.enum(['overdue', 'today', 'upcoming', 'done', 'open']).default('open'), mine: z.enum(['1', '0']).optional(), customerId: z.string().uuid().optional() });

/** End of today in the server's day (the office clock). */
const endOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);

export async function followUpRoutes(app: FastifyInstance, deps: { followUps: FollowUpStore; stores: Stores; notifications: NotificationStore; recompute?: (customerId: string) => Promise<void> }): Promise<void> {
  const { followUps, stores, notifications } = deps;
  const touch = (customerId: string) => deps.recompute?.(customerId).catch(() => undefined);

  app.get('/follow-ups', { preHandler: requireAuth }, async (request, reply) => {
    const q = listQuery.safeParse(request.query);
    if (!q.success) return reply.code(400).send({ error: 'Invalid filter' });
    const now = new Date();
    const rows = await followUps.list({ view: q.data.view, assigneeId: q.data.mine === '1' ? currentUser(request).id : undefined, customerId: q.data.customerId, now, endOfToday: endOfDay(now) });
    const overdue = rows.filter((r) => r.status === 'pending' && r.dueAt < now).length;
    return { followUps: rows, overdue, now };
  });

  app.post('/follow-ups', { preHandler: requireAuth }, async (request, reply) => {
    const body = createBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'Invalid follow-up' });
    if (!(await followUps.customerExists(body.data.customerId))) return reply.code(404).send({ error: 'Customer not found' });
    const me = currentUser(request);
    const assigneeId = body.data.assigneeId ?? me.id;
    const assignee = await stores.users.findById(assigneeId);
    if (!assignee || !assignee.isActive) return reply.code(422).send({ error: 'That person does not exist or is switched off' });
    const row = await followUps.create({ customerId: body.data.customerId, conversationId: body.data.conversationId ?? null, assigneeId, description: body.data.description, dueAt: body.data.dueAt, createdById: me.id });
    if (!row) return reply.code(500).send({ error: 'Could not save the follow-up' });
    await audit(stores, { actorUserId: me.id, action: 'follow_up.created', entityType: 'follow_up', entityId: row.id, details: { customerId: row.customerId, assigneeId, dueAt: row.dueAt, description: row.description } });
    if (assigneeId !== me.id) {
      await notifications.create({ userId: assigneeId, type: 'follow_up', title: `${me.name} gave you a follow-up for ${row.customerName ?? row.customerPhone ?? 'a customer'}`, body: row.description, link: `customer:${row.customerId}`, dedupeKey: `followup-assigned:${row.id}:${assigneeId}` });
    }
    await touch(row.customerId);
    return reply.code(201).send({ followUp: row });
  });

  /** Anyone can act on a follow-up they are assigned or created; managers and admins on any. */
  async function load(request: any, reply: any) {
    const params = idParams.safeParse(request.params);
    if (!params.success) { reply.code(400).send({ error: 'Invalid follow-up id' }); return null; }
    const row = await followUps.get(params.data.id);
    if (!row) { reply.code(404).send({ error: 'Follow-up not found' }); return null; }
    if (row.status !== 'pending') { reply.code(409).send({ error: 'This follow-up is already finished', code: 'not_pending' }); return null; }
    return row;
  }

  app.post('/follow-ups/:id/complete', { preHandler: requireAuth }, async (request, reply) => {
    const row = await load(request, reply); if (!row) return;
    const me = currentUser(request);
    if (!(await followUps.complete(row.id, me.id))) return reply.code(409).send({ error: 'This follow-up is already finished', code: 'not_pending' });
    await audit(stores, { actorUserId: me.id, action: 'follow_up.completed', entityType: 'follow_up', entityId: row.id, details: { customerId: row.customerId, wasOverdue: row.dueAt < new Date() } });
    await touch(row.customerId);
    return { followUp: await followUps.get(row.id) };
  });

  app.post('/follow-ups/:id/snooze', { preHandler: requireAuth }, async (request, reply) => {
    const body = snoozeBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'Invalid time' });
    const row = await load(request, reply); if (!row) return;
    const until = body.data.until ?? new Date(Date.now() + body.data.minutes! * 60_000);
    if (until.getTime() <= Date.now()) return reply.code(422).send({ error: 'Pick a time in the future' });
    const me = currentUser(request);
    if (!(await followUps.snooze(row.id, until))) return reply.code(409).send({ error: 'This follow-up is already finished', code: 'not_pending' });
    await audit(stores, { actorUserId: me.id, action: 'follow_up.snoozed', entityType: 'follow_up', entityId: row.id, details: { customerId: row.customerId, from: row.dueAt, to: until } });
    await touch(row.customerId);
    return { followUp: await followUps.get(row.id) };
  });

  app.post('/follow-ups/:id/reassign', { preHandler: requireAuth }, async (request, reply) => {
    const body = reassignBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'Choose who it goes to' });
    const row = await load(request, reply); if (!row) return;
    const target = await stores.users.findById(body.data.assigneeId);
    if (!target || !target.isActive) return reply.code(422).send({ error: 'That person does not exist or is switched off' });
    const me = currentUser(request);
    if (!(await followUps.reassign(row.id, target.id))) return reply.code(409).send({ error: 'This follow-up is already finished', code: 'not_pending' });
    await audit(stores, { actorUserId: me.id, action: 'follow_up.reassigned', entityType: 'follow_up', entityId: row.id, details: { customerId: row.customerId, from: row.assigneeId, to: target.id } });
    if (target.id !== me.id) {
      await notifications.create({ userId: target.id, type: 'follow_up', title: `${me.name} passed you a follow-up for ${row.customerName ?? row.customerPhone ?? 'a customer'}`, body: row.description, link: `customer:${row.customerId}`, dedupeKey: `followup-assigned:${row.id}:${target.id}:${Date.now()}` });
    }
    return { followUp: await followUps.get(row.id) };
  });
}
