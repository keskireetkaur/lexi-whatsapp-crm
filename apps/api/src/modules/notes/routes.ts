import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit/audit.js';
import { currentUser, requireAuth } from '../auth/guards.js';
import type { Stores } from '../auth/store.js';
import type { NotificationStore } from '../notifications/store.js';
import { extractHandles, type UsernameStore } from '../usernames/store.js';
import { FLAGS, type NotesStore } from './store.js';

const idParams = z.object({ id: z.string().uuid() });
const mentionIds = z.array(z.string().uuid()).max(10).default([]);
const commentBody = z.object({ body: z.string().trim().min(1, 'Write a comment').max(2000), mentionUserIds: mentionIds });
const flagBody = z.object({ flag: z.enum(FLAGS), note: z.string().trim().max(2000).default(''), mentionUserIds: mentionIds });
const resolveBody = z.object({ resolved: z.boolean() });
const FLAG_LABEL: Record<string, string> = { attention: 'needs attention', clarification: 'needs clarification', follow_up: 'needs follow-up', input_needed: 'needs input' };

/**
 * Internal team communication. Everything here stays inside the CRM: it is stored in its own tables and this module
 * has no access to any WhatsApp provider, so nothing written here can ever reach a customer.
 */
export async function noteRoutes(app: FastifyInstance, deps: { notes: NotesStore; stores: Stores; notifications: NotificationStore; usernames?: UsernameStore }): Promise<void> {
  const { notes, stores, notifications, usernames } = deps;

  /** Ticked colleagues plus anyone written as @username in the text. Returns an error message for an @name nobody has. */
  async function taggedFrom(ids: string[], text: string): Promise<{ ids: string[] } | { error: string }> {
    const all = new Set(ids);
    const handles = usernames ? extractHandles(text) : [];
    if (handles.length) {
      const found = await usernames!.resolve(handles);
      const missing = handles.filter((h) => !found.some((f) => f.username === h));
      if (missing.length) return { error: `Nobody has the username @${missing[0]}. Check the spelling.` };
      for (const f of found) all.add(f.id);
    }
    if (all.size > 10) return { error: 'You can tag at most 10 people in one note' };
    return { ids: [...all] };
  }

  /** Colleagues you can tag. Open to every employee (the /users list is admin and manager only). */
  app.get('/team', { preHandler: requireAuth }, async () => {
    const handles = new Map((usernames ? await usernames.listAll() : []).map((x) => [x.id, x.username]));
    return { team: (await stores.users.list()).filter((u) => u.isActive).map((u) => ({ id: u.id, name: u.name, role: u.role, username: handles.get(u.id) ?? null })) };
  });

  app.get('/conversations/:id/notes', { preHandler: requireAuth }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid conversation id' });
    if (!(await notes.conversationContext(params.data.id))) return reply.code(404).send({ error: 'Conversation not found' });
    return { notes: await notes.listForConversation(params.data.id) };
  });

  // A comment on the conversation, optionally tagging colleagues. Tagged colleagues get an internal notification.
  app.post('/conversations/:id/notes', { preHandler: requireAuth }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = commentBody.safeParse(request.body);
    if (!params.success) return reply.code(400).send({ error: 'Invalid conversation id' });
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'Invalid comment' });
    const ctx = await notes.conversationContext(params.data.id);
    if (!ctx) return reply.code(404).send({ error: 'Conversation not found' });
    const t = await taggedFrom(body.data.mentionUserIds, body.data.body);
    if ('error' in t) return reply.code(422).send({ error: t.error });
    const tagged = t.ids;
    for (const id of tagged) {
      const u = await stores.users.findById(id);
      if (!u || !u.isActive) return reply.code(422).send({ error: 'One of the people you tagged does not exist or is switched off' });
    }
    const me = currentUser(request);
    const note = await notes.create({ customerId: ctx.customerId, conversationId: ctx.conversationId, authorId: me.id, body: body.data.body, mentionUserIds: tagged });
    for (const userId of tagged.filter((id) => id !== me.id)) {
      await notifications.create({ userId, type: 'mention', title: `${me.name} tagged you on ${ctx.customerName ?? 'a client'}`, body: body.data.body, link: `conversation:${ctx.conversationId}` });
    }
    await audit(stores, { actorUserId: me.id, action: 'note.created', entityType: 'conversation', entityId: ctx.conversationId, details: { noteId: note.id, tagged } });
    return reply.code(201).send({ note });
  });

  // Flag ONE message (incoming or outgoing) for attention, clarification, follow-up or input; optionally tag colleagues.
  app.post('/messages/:id/flags', { preHandler: requireAuth }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = flagBody.safeParse(request.body);
    if (!params.success) return reply.code(400).send({ error: 'Invalid message id' });
    if (!body.success) return reply.code(400).send({ error: `Flag must be one of: ${FLAGS.join(', ')}` });
    const ctx = await notes.messageContext(params.data.id);
    if (!ctx) return reply.code(404).send({ error: 'Message not found' });
    const t = await taggedFrom(body.data.mentionUserIds, body.data.note);
    if ('error' in t) return reply.code(422).send({ error: t.error });
    const tagged = t.ids;
    for (const id of tagged) {
      const u = await stores.users.findById(id);
      if (!u || !u.isActive) return reply.code(422).send({ error: 'One of the people you tagged does not exist or is switched off' });
    }
    const me = currentUser(request);
    const note = await notes.create({ customerId: ctx.customerId, conversationId: ctx.conversationId, messageId: ctx.messageId, flag: body.data.flag, authorId: me.id, body: body.data.note, mentionUserIds: tagged });
    // Tagged colleagues are told. So is the client's assigned employee, unless they flagged it themselves or were already tagged.
    const told = new Set(tagged.filter((id) => id !== me.id));
    const title = `${me.name} flagged a message from ${ctx.customerName ?? 'a client'}: ${FLAG_LABEL[body.data.flag]}`;
    const text = [ctx.preview, body.data.note].filter(Boolean).join(' — ');
    for (const userId of told) await notifications.create({ userId, type: 'mention', title, body: text, link: `conversation:${ctx.conversationId}` });
    if (ctx.ownerId && ctx.ownerId !== me.id && !told.has(ctx.ownerId)) await notifications.create({ userId: ctx.ownerId, type: 'flag', title, body: text, link: `conversation:${ctx.conversationId}` });
    await audit(stores, { actorUserId: me.id, action: 'message.flagged', entityType: 'message', entityId: ctx.messageId, details: { flag: body.data.flag, noteId: note.id, tagged } });
    return reply.code(201).send({ note });
  });

  // Mark a flag or comment as dealt with, or open it again.
  app.post('/notes/:id/resolve', { preHandler: requireAuth }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = resolveBody.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: 'Send {"resolved": true} or {"resolved": false}' });
    if (!(await notes.setResolved(params.data.id, body.data.resolved ? currentUser(request).id : null))) return reply.code(404).send({ error: 'Note not found' });
    return { note: await notes.get(params.data.id) };
  });

  // Delete a note: its author or an admin.
  app.delete('/notes/:id', { preHandler: requireAuth }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid note id' });
    const note = await notes.get(params.data.id);
    if (!note) return reply.code(404).send({ error: 'Note not found' });
    const me = currentUser(request);
    if (note.authorId !== me.id && me.role !== 'admin') return reply.code(403).send({ error: 'Only the author or an admin can delete a note' });
    await notes.delete(note.id);
    await audit(stores, { actorUserId: me.id, action: 'note.deleted', entityType: 'conversation', entityId: note.conversationId ?? undefined, details: { noteId: note.id } });
    return reply.code(204).send();
  });
}
