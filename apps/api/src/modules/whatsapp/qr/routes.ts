import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../../audit/audit.js';
import { currentUser, requireAuth, requireRole } from '../../auth/guards.js';
import type { Stores } from '../../auth/store.js';
import type { ConnectionManager } from './manager.js';

const idParams = z.object({ id: z.string().uuid() });
const linkBody = z.object({ label: z.string().trim().min(1, 'Give the number a name').max(80) });

/** Linking numbers by QR code. Everyone signed in can see status; only admins see QR codes and can link or unlink. */
export async function qrRoutes(app: FastifyInstance, deps: { manager: ConnectionManager; stores: Stores }): Promise<void> {
  const { manager, stores } = deps;

  app.get('/wa/sessions', { preHandler: requireAuth }, async (request) => {
    const isAdmin = currentUser(request).role === 'admin';
    const rows = await manager.list();
    return {
      sessions: rows.map((r) => ({
        id: r.id,
        label: r.label,
        status: r.status,
        phone: r.phone ? `+${r.phone}` : null,
        lastError: r.lastError,
        lastConnectedAt: r.lastConnectedAt,
        qrDataUrl: isAdmin ? r.qrDataUrl : null, // a QR code gives full access to the number, so admins only
      })),
    };
  });

  app.post('/wa/sessions', { preHandler: requireRole('admin') }, async (request, reply) => {
    const body = linkBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'Invalid request' });
    const row = await manager.link(body.data.label);
    await audit(stores, { actorUserId: currentUser(request).id, action: 'number.link_started', entityType: 'wa_session', entityId: row.id });
    return reply.code(201).send({ session: { id: row.id, label: row.label, status: row.status } });
  });

  app.post('/wa/sessions/:id/qr', { preHandler: requireRole('admin') }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid id' });
    if (!(await manager.refreshQr(params.data.id))) return reply.code(404).send({ error: 'Nothing to refresh: this number is already linked or does not exist' });
    return reply.code(204).send();
  });

  app.delete('/wa/sessions/:id', { preHandler: requireRole('admin') }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid id' });
    if (!(await manager.unlink(params.data.id))) return reply.code(404).send({ error: 'Not found' });
    await audit(stores, { actorUserId: currentUser(request).id, action: 'number.unlinked', entityType: 'wa_session', entityId: params.data.id });
    return reply.code(204).send();
  });
}
