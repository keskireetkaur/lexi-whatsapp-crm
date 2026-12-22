import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit/audit.js';
import { currentUser, requireAuth, requireRole } from '../auth/guards.js';
import type { Stores } from '../auth/store.js';
import type { CustomerStore } from './store.js';

const idParams = z.object({ id: z.string().uuid() });
const tagParams = z.object({ id: z.string().uuid(), tagId: z.string().uuid() });
/** Empty text means "clear this field". */
const optionalText = (max: number) => z.string().trim().max(max).transform((v) => (v === '' ? null : v)).nullable().optional();

const patchBody = z
  .object({
    name: optionalText(120),
    organization: optionalText(160),
    email: z
      .string()
      .trim()
      .max(200)
      .transform((v) => (v === '' ? null : v))
      .pipe(z.string().email('That is not a valid email address').nullable())
      .optional(),
    notes: optionalText(5000),
  })
  .strict();
const stageBody = z.object({ stageId: z.string().uuid(), reason: optionalText(500) });
const tagBody = z.object({ tagId: z.string().uuid() });
const pipelineQuery = z.object({
  numberId: z.string().uuid().optional(),
  tagId: z.string().uuid().optional(),
  q: z.string().trim().max(100).optional(),
  mine: z.enum(['1', '0']).optional(),
});
const nameBody = z.object({ name: z.string().trim().min(1, 'A name is required').max(80) });
const listPatch = z
  .object({ name: z.string().trim().min(1).max(80).optional(), isActive: z.boolean().optional() })
  .refine((v) => v.name !== undefined || v.isActive !== undefined, 'Nothing to change');
const moveBody = z.object({ direction: z.enum(['up', 'down']) });

export async function customerRoutes(app: FastifyInstance, deps: { customers: CustomerStore; stores: Stores }): Promise<void> {
  const { customers, stores } = deps;
  const actor = (request: Parameters<typeof currentUser>[0]) => currentUser(request).id;

  // ---------- customer profile ----------
  app.get('/customers/:id', { preHandler: requireAuth }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid customer id' });
    const c = await customers.get(params.data.id);
    if (!c) return reply.code(404).send({ error: 'Customer not found' });
    return { customer: c, history: await customers.history(c.id) };
  });

  app.patch('/customers/:id', { preHandler: requireAuth }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = patchBody.safeParse(request.body);
    if (!params.success) return reply.code(400).send({ error: 'Invalid customer id' });
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'Invalid request' });
    if (!(await customers.update(params.data.id, body.data))) return reply.code(404).send({ error: 'Customer not found' });
    await audit(stores, { actorUserId: actor(request), action: 'customer.updated', entityType: 'customer', entityId: params.data.id, details: { fields: Object.keys(body.data) } });
    return { customer: await customers.get(params.data.id), history: await customers.history(params.data.id) };
  });

  app.put('/customers/:id/stage', { preHandler: requireAuth }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = stageBody.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: 'Choose a stage' });
    const result = await customers.setStage(params.data.id, body.data.stageId, actor(request), body.data.reason ?? null);
    if (result === 'no_customer') return reply.code(404).send({ error: 'Customer not found' });
    if (result === 'no_stage') return reply.code(422).send({ error: 'That stage does not exist or is switched off' });
    if (result === 'ok') {
      await audit(stores, { actorUserId: actor(request), action: 'customer.stage_changed', entityType: 'customer', entityId: params.data.id, details: { stageId: body.data.stageId } });
    }
    return { customer: await customers.get(params.data.id), history: await customers.history(params.data.id) };
  });

  app.post('/customers/:id/tags', { preHandler: requireAuth }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = tagBody.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: 'Choose a tag' });
    const result = await customers.addTag(params.data.id, body.data.tagId, actor(request));
    if (result === 'no_customer') return reply.code(404).send({ error: 'Customer not found' });
    if (result === 'no_tag') return reply.code(422).send({ error: 'That tag does not exist or is switched off' });
    if (result === 'ok') await audit(stores, { actorUserId: actor(request), action: 'customer.tag_added', entityType: 'customer', entityId: params.data.id, details: { tagId: body.data.tagId } });
    return { customer: await customers.get(params.data.id), history: await customers.history(params.data.id) };
  });

  app.delete('/customers/:id/tags/:tagId', { preHandler: requireAuth }, async (request, reply) => {
    const params = tagParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid id' });
    const result = await customers.removeTag(params.data.id, params.data.tagId, actor(request));
    if (result === 'no_customer') return reply.code(404).send({ error: 'Customer not found' });
    if (result === 'ok') await audit(stores, { actorUserId: actor(request), action: 'customer.tag_removed', entityType: 'customer', entityId: params.data.id, details: { tagId: params.data.tagId } });
    return { customer: await customers.get(params.data.id), history: await customers.history(params.data.id) };
  });

  // ---------- pipeline board ----------
  app.get('/pipeline', { preHandler: requireAuth }, async (request, reply) => {
    const q = pipelineQuery.safeParse(request.query);
    if (!q.success) return reply.code(400).send({ error: 'Invalid filter' });
    const [stages, cards] = await Promise.all([customers.listStages(), customers.pipeline({ numberId: q.data.numberId, tagId: q.data.tagId, q: q.data.q || undefined, ownerId: q.data.mine === '1' ? actor(request) : undefined })]);
    return { stages: stages.filter((s) => s.isActive), customers: cards };
  });

  // ---------- lists an admin can change ----------
  app.get('/stages', { preHandler: requireAuth }, async () => ({ stages: await customers.listStages() }));
  app.get('/tags', { preHandler: requireAuth }, async () => ({ tags: await customers.listTags() }));

  const adminResult = (result: string, reply: FastifyReply) => {
    if (result === 'not_found') return reply.code(404).send({ error: 'Not found' });
    if (result === 'name_taken') return reply.code(409).send({ error: 'That name is already used' });
    if (result === 'in_use') return reply.code(409).send({ error: 'Customers are still in this stage. Move them to another stage first.' });
    if (result === 'last_active') return reply.code(409).send({ error: 'At least one stage must stay switched on' });
    return null;
  };

  app.post('/stages', { preHandler: requireRole('admin') }, async (request, reply) => {
    const body = nameBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'Invalid request' });
    const r = await customers.createStage(body.data.name);
    if (r.result !== 'ok') return adminResult(r.result, reply);
    await audit(stores, { actorUserId: actor(request), action: 'stage.created', entityType: 'stage', entityId: r.stage!.id, details: { name: body.data.name } });
    return reply.code(201).send({ stage: r.stage });
  });

  app.patch('/stages/:id', { preHandler: requireRole('admin') }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = listPatch.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: body.success ? 'Invalid id' : (body.error.issues[0]?.message ?? 'Invalid request') });
    const r = await customers.updateStage(params.data.id, body.data);
    if (r !== 'ok') return adminResult(r, reply);
    await audit(stores, { actorUserId: actor(request), action: 'stage.updated', entityType: 'stage', entityId: params.data.id, details: body.data });
    return { stages: await customers.listStages() };
  });

  app.post('/stages/:id/move', { preHandler: requireRole('admin') }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = moveBody.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: 'Direction must be "up" or "down"' });
    const r = await customers.moveStage(params.data.id, body.data.direction);
    if (r !== 'ok') return adminResult(r, reply);
    await audit(stores, { actorUserId: actor(request), action: 'stage.moved', entityType: 'stage', entityId: params.data.id, details: body.data });
    return { stages: await customers.listStages() };
  });

  app.post('/tags', { preHandler: requireRole('admin') }, async (request, reply) => {
    const body = nameBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'Invalid request' });
    const r = await customers.createTag(body.data.name);
    if (r.result !== 'ok') return adminResult(r.result, reply);
    await audit(stores, { actorUserId: actor(request), action: 'tag.created', entityType: 'requirement_tag', entityId: r.tag!.id, details: { name: body.data.name } });
    return reply.code(201).send({ tag: r.tag });
  });

  app.patch('/tags/:id', { preHandler: requireRole('admin') }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = listPatch.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: body.success ? 'Invalid id' : (body.error.issues[0]?.message ?? 'Invalid request') });
    const r = await customers.updateTag(params.data.id, body.data);
    if (r !== 'ok') return adminResult(r, reply);
    await audit(stores, { actorUserId: actor(request), action: 'tag.updated', entityType: 'requirement_tag', entityId: params.data.id, details: body.data });
    return { tags: await customers.listTags() };
  });
}
