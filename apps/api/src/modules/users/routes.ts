import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit/audit.js';
import { currentUser, publicUser, requireRole } from '../auth/guards.js';
import { checkPasswordPolicy, hashPassword } from '../auth/password.js';
import { EmailTakenError, ROLES, type Stores } from '../auth/store.js';

const roleSchema = z.enum(ROLES as [string, ...string[]]) as unknown as z.ZodType<'admin' | 'manager' | 'agent'>;

const idParams = z.object({ id: z.string().uuid() });

const createBody = z.object({
  email: z.string().trim().email().max(254),
  name: z.string().trim().min(1).max(120),
  role: roleSchema,
  password: z.string().max(200),
});

const patchBody = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    role: roleSchema.optional(),
    isActive: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update' });

const resetBody = z.object({ password: z.string().max(200) });

export async function userRoutes(app: FastifyInstance, deps: { stores: Stores }): Promise<void> {
  const { stores } = deps;

  app.get('/users', { preHandler: requireRole('admin', 'manager') }, async () => {
    const users = await stores.users.list();
    return { users: users.map(publicUser) };
  });

  app.post('/users', { preHandler: requireRole('admin') }, async (request, reply) => {
    const parsed = createBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Email, name, role and password are required' });
    }
    const policyError = checkPasswordPolicy(parsed.data.password);
    if (policyError) return reply.code(400).send({ error: policyError });

    try {
      const user = await stores.users.create({
        email: parsed.data.email.toLowerCase(),
        name: parsed.data.name,
        role: parsed.data.role,
        passwordHash: await hashPassword(parsed.data.password),
      });
      await audit(stores, {
        actorUserId: currentUser(request).id,
        action: 'user_created',
        entityType: 'user',
        entityId: user.id,
        details: { email: user.email, role: user.role },
      });
      return reply.code(201).send({ user: publicUser(user) });
    } catch (err) {
      if (err instanceof EmailTakenError) {
        return reply.code(409).send({ error: err.message });
      }
      throw err;
    }
  });

  app.patch('/users/:id', { preHandler: requireRole('admin') }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = patchBody.safeParse(request.body);
    if (!params.success) return reply.code(400).send({ error: 'Invalid user id' });
    if (!body.success) return reply.code(400).send({ error: 'Nothing valid to update' });

    const me = currentUser(request);
    const target = await stores.users.findById(params.data.id);
    if (!target) return reply.code(404).send({ error: 'User not found' });

    const patch = body.data;
    const losingAdmin =
      target.role === 'admin' &&
      target.isActive &&
      ((patch.role !== undefined && patch.role !== 'admin') || patch.isActive === false);

    if (losingAdmin) {
      if (target.id === me.id) {
        return reply.code(400).send({ error: 'You cannot remove your own admin access. Ask another admin.' });
      }
      if ((await stores.users.countActiveAdmins()) <= 1) {
        return reply.code(400).send({ error: 'There must be at least one active admin' });
      }
    }

    const updated = await stores.users.update(target.id, patch);
    if (!updated) return reply.code(404).send({ error: 'User not found' });

    if (patch.isActive === false) await stores.sessions.deleteAllForUser(target.id);

    await audit(stores, {
      actorUserId: me.id,
      action: 'user_updated',
      entityType: 'user',
      entityId: target.id,
      details: { changes: patch, previousRole: target.role },
    });
    return { user: publicUser(updated) };
  });

  app.post('/users/:id/reset-password', { preHandler: requireRole('admin') }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = resetBody.safeParse(request.body);
    if (!params.success) return reply.code(400).send({ error: 'Invalid user id' });
    if (!body.success) return reply.code(400).send({ error: 'A new password is required' });
    const policyError = checkPasswordPolicy(body.data.password);
    if (policyError) return reply.code(400).send({ error: policyError });

    const target = await stores.users.findById(params.data.id);
    if (!target) return reply.code(404).send({ error: 'User not found' });

    await stores.users.setPassword(target.id, await hashPassword(body.data.password));
    await stores.sessions.deleteAllForUser(target.id);
    await audit(stores, {
      actorUserId: currentUser(request).id,
      action: 'password_reset',
      entityType: 'user',
      entityId: target.id,
    });
    return { ok: true };
  });
}
