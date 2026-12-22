import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit/audit.js';
import { currentUser, requireAuth } from '../auth/guards.js';
import type { Stores } from '../auth/store.js';
import { normalizePhone } from '../whatsapp/phone.js';
import type { ClientStore } from './store.js';

const idParams = z.object({ id: z.string().uuid() });
const contactParams = z.object({ id: z.string().uuid(), contactId: z.string().uuid() });
const ownerBody = z.object({ userId: z.string().uuid().nullable() });
const addBody = z.object({
  phone: z.string().trim().min(1).max(30),
  label: z.string().trim().max(60).optional().transform((v) => (v ? v : null)),
  /** True only after the employee confirmed that a client profile already owning this number may be merged in. */
  merge: z.boolean().optional(),
});

/** Called after a client is assigned to someone else. Lets the notifications module tell them (wired in app.ts). */
export type AssignedHook = (info: { customerId: string; customerName: string | null; assigneeId: string; byName: string }) => Promise<void>;

export async function clientRoutes(app: FastifyInstance, deps: { clients: ClientStore; stores: Stores; onAssigned?: AssignedHook }): Promise<void> {
  const { clients, stores } = deps;

  // Who the client is assigned to, and every WhatsApp number linked to the client.
  app.get('/customers/:id/numbers', { preHandler: requireAuth }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid customer id' });
    const info = await clients.get(params.data.id);
    if (!info) return reply.code(404).send({ error: 'Customer not found' });
    return info;
  });

  // Assign or unassign a client. Admins and managers can assign anyone; an agent can only take an unassigned client or release their own.
  app.put('/customers/:id/owner', { preHandler: requireAuth }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = ownerBody.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: 'Choose an employee, or null to unassign' });
    const me = currentUser(request);
    const info = await clients.get(params.data.id);
    if (!info) return reply.code(404).send({ error: 'Customer not found' });
    const target = body.data.userId;
    if (target) {
      const user = await stores.users.findById(target);
      if (!user || !user.isActive) return reply.code(422).send({ error: 'That employee does not exist or is switched off' });
    }
    if (me.role === 'agent') {
      const takingFree = !info.owner && target === me.id;
      const releasingOwn = info.owner?.id === me.id && target === null;
      if (!takingFree && !releasingOwn) return reply.code(403).send({ error: 'Agents can only take an unassigned client or release their own. Ask a manager to assign clients to others.' });
    }
    const done = await clients.setOwner(params.data.id, target);
    if (!done) return reply.code(404).send({ error: 'Customer not found' });
    if (info.owner?.id !== target) {
      await audit(stores, { actorUserId: me.id, action: 'customer.assigned', entityType: 'customer', entityId: params.data.id, details: { from: done.previousOwnerId, to: target } });
      if (target && target !== me.id) await deps.onAssigned?.({ customerId: params.data.id, customerName: done.customerName, assigneeId: target, byName: me.name });
    }
    return clients.get(params.data.id);
  });

  // Link another WhatsApp number to the client.
  app.post('/customers/:id/numbers', { preHandler: requireAuth }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = addBody.safeParse(request.body);
    if (!params.success) return reply.code(400).send({ error: 'Invalid customer id' });
    if (!body.success) return reply.code(400).send({ error: 'Enter a phone number' });
    const phone = normalizePhone(body.data.phone);
    if (!phone) return reply.code(400).send({ error: 'That does not look like a full international number, e.g. +91 98765 43210' });

    const r = await clients.addContact(params.data.id, { phone, label: body.data.label ?? null }, body.data.merge === true);
    if (r.result === 'no_customer') return reply.code(404).send({ error: 'Customer not found' });
    if (r.result === 'already_linked') return reply.code(409).send({ code: 'already_linked', error: 'That number is already linked to this client' });
    if (r.result === 'in_use') {
      return reply.code(409).send({
        code: 'number_in_use',
        error: `${phone} already has its own client profile${r.other.name ? ` (${r.other.name})` : ''} with ${r.other.conversationCount} chat(s). Link it anyway to merge that profile into this client.`,
        other: r.other,
      });
    }
    await audit(stores, {
      actorUserId: currentUser(request).id,
      action: r.result === 'merged' ? 'customer.number_linked_merged' : 'customer.number_linked',
      entityType: 'customer',
      entityId: params.data.id,
      details: { phone, ...(r.result === 'merged' ? { movedConversations: r.movedConversations, mergedCustomerName: r.mergedCustomerName } : {}) },
    });
    return reply.code(201).send({ ...(await clients.get(params.data.id)), merged: r.result === 'merged' ? { movedConversations: r.movedConversations } : null });
  });

  app.delete('/customers/:id/numbers/:contactId', { preHandler: requireAuth }, async (request, reply) => {
    const params = contactParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid id' });
    const r = await clients.removeContact(params.data.id, params.data.contactId);
    if (r === 'not_found') return reply.code(404).send({ error: 'Number not found on this client' });
    if (r === 'primary') return reply.code(409).send({ code: 'primary', error: 'The main number cannot be removed' });
    if (r === 'has_chats') return reply.code(409).send({ code: 'has_chats', error: 'This number already has chats, so it cannot be unlinked without losing the chat history' });
    await audit(stores, { actorUserId: currentUser(request).id, action: 'customer.number_unlinked', entityType: 'customer', entityId: params.data.id, details: { contactId: params.data.contactId } });
    return clients.get(params.data.id);
  });
}
