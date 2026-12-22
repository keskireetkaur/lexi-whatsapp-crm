import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit/audit.js';
import { currentUser, requireAuth, requireRole } from '../auth/guards.js';
import type { Stores } from '../auth/store.js';
import type { WhatsAppProvider } from '../whatsapp/types.js';
import type { OutboundStore, SendTarget } from './store.js';
import { serviceWindow } from './window.js';

const idParams = z.object({ id: z.string().uuid() });
// WhatsApp allows up to 4096 characters in a text message.
const textBody = z.object({ text: z.string().trim().min(1).max(4096) });
const templateBody = z.object({
  name: z.string().regex(/^[a-z0-9_]{1,512}$/, 'Template names use lowercase letters, numbers and underscores'),
  language: z.string().regex(/^[a-z]{2}(_[A-Z]{2})?$/).default('en'),
  variables: z.array(z.string().min(1).max(1024)).max(10).default([]),
});
const settingBody = z.object({ enabled: z.boolean() });

const TEMPLATES_KEY = 'templates_enabled';

export async function outboundRoutes(
  app: FastifyInstance,
  deps: { outbound: OutboundStore; provider: WhatsAppProvider; stores: Stores },
): Promise<void> {
  const { outbound, provider, stores } = deps;

  const templatesEnabled = async () => (await outbound.getSetting(TEMPLATES_KEY)) === true;

  /** Checks that this conversation can be sent to at all. Returns the target, or sends the error reply. */
  async function loadTarget(id: string, reply: FastifyReply): Promise<SendTarget | null> {
    const target = await outbound.getSendTarget(id);
    if (!target) {
      void reply.code(404).send({ error: 'Conversation not found' });
      return null;
    }
    if (target.numberStatus === 'disconnected') {
      void reply.code(409).send({ code: 'number_disconnected', error: 'This WhatsApp number is disconnected' });
      return null;
    }
    if (!target.customerPhone && !target.remoteJid) {
      void reply.code(422).send({
        code: 'no_phone',
        error: 'This customer has no phone number on file, so we cannot message them yet',
      });
      return null;
    }
    return target;
  }

  /** The phone when we have it, otherwise the chat's own WhatsApp address (customers WhatsApp knows only by ID). */
  const addressOf = (t: SendTarget) => (t.customerPhone ? t.customerPhone.replace('+', '') : t.remoteJid!);

  /** Saves first, sends second, records the result. A failed send stays visible as "failed" and can be retried. */
  async function saveAndSend(
    request: Parameters<typeof currentUser>[0],
    reply: FastifyReply,
    target: SendTarget,
    savedBody: string,
    send: (clientRef?: string) => Promise<{ externalId: string }>,
    auditAction: string,
  ) {
    const { messageId, clientRef } = await outbound.createPending({ conversationId: target.conversationId, userId: currentUser(request).id, body: savedBody });
    return deliver(request, reply, target, messageId, () => send(clientRef), auditAction);
  }

  /** Sends an already-saved (pending) message and records the outcome. Shared by first sends and retries. */
  async function deliver(
    request: Parameters<typeof currentUser>[0],
    reply: FastifyReply,
    target: SendTarget,
    messageId: string,
    send: () => Promise<{ externalId: string }>,
    auditAction: string,
  ) {
    const user = currentUser(request);
    let externalId: string;
    try {
      ({ externalId } = await send());
    } catch (err) {
      const message = (err as Error).message || 'Unknown error';
      request.log.error({ err: message, messageId }, 'WhatsApp send failed');
      await outbound.markFailed(messageId, message);
      // Staff need the real reason (number offline, WhatsApp refused...) to fix the problem.
      return reply.code(502).send({ code: 'send_failed', error: `Message not sent: ${message}`, reason: message, messageId, canRetry: true });
    }
    await outbound.markSent(messageId, externalId);
    // QR-linked numbers: replying marks the whole chat read, so it leaves everyone's Unread list.
    if (provider.markRead && outbound.markConversationRead) {
      try {
        const keys = await outbound.markConversationRead(target.conversationId);
        await provider.markRead({ businessNumberId: target.providerNumberId, keys: keys.map((k) => ({ ...k, to: (target.customerPhone ?? '').replace('+', '') })) });
      } catch (err) {
        request.log.warn({ err: (err as Error).message }, 'could not send read receipts');
      }
    }
    await audit(stores, { actorUserId: user.id, action: auditAction, entityType: 'conversation', entityId: target.conversationId, details: { messageId } });
    return reply.code(201).send({ messageId, externalId, status: 'sent' });
  }

  // Free-form reply. Only allowed inside the 24-hour window.
  app.post('/conversations/:id/messages', { preHandler: requireAuth }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = textBody.safeParse(request.body);
    if (!params.success) return reply.code(400).send({ error: 'Invalid conversation id' });
    if (!body.success) return reply.code(400).send({ error: 'Message text must be 1 to 4096 characters' });

    const target = await loadTarget(params.data.id, reply);
    if (!target) return;

    const win = serviceWindow(target.lastInboundAt);
    if (provider.enforcesServiceWindow !== false && !win.open) {
      return reply.code(409).send({
        code: 'window_closed',
        error: 'The 24-hour reply window is closed. Only a template message can be sent until the customer writes again.',
        canUseTemplate: await templatesEnabled(),
      });
    }

    return saveAndSend(
      request,
      reply,
      target,
      body.data.text,
      (clientRef) => provider.sendText({ businessNumberId: target.providerNumberId, to: addressOf(target), text: body.data.text, clientMessageId: clientRef }),
      'message.sent',
    );
  });

  // Template message. Works outside the window but costs money, so it is OFF unless an admin enables it.
  app.post('/conversations/:id/template', { preHandler: requireAuth }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = templateBody.safeParse(request.body);
    if (!params.success) return reply.code(400).send({ error: 'Invalid conversation id' });
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'Invalid template request' });

    if (!(await templatesEnabled())) {
      return reply.code(403).send({
        code: 'templates_disabled',
        error: 'Template messages are switched off because Meta charges for them. An admin can enable them.',
      });
    }
    const target = await loadTarget(params.data.id, reply);
    if (!target) return;

    const t = body.data;
    const savedBody = `[Template: ${t.name}]${t.variables.length ? ' ' + t.variables.join(' | ') : ''}`;
    return saveAndSend(
      request,
      reply,
      target,
      savedBody,
      () =>
        provider.sendTemplate({
          businessNumberId: target.providerNumberId,
          to: addressOf(target),
          templateName: t.name,
          languageCode: t.language,
          variables: t.variables,
        }),
      'message.template_sent',
    );
  });

  // Retry a message that failed to send. It reuses the SAME message (no second bubble) and, where possible, the same
  // WhatsApp message id; only one retry can run at a time, so it cannot be delivered twice.
  app.post('/messages/:id/retry', { preHandler: requireAuth }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid message id' });
    const msg = await outbound.getMessageForRetry(params.data.id);
    if (!msg) return reply.code(404).send({ error: 'Message not found' });
    if (msg.status !== 'failed' && !(msg.status === 'pending' && msg.isStalePending)) {
      return reply.code(409).send({ code: 'not_failed', error: msg.status === 'pending' ? 'This message is already being sent' : 'Only a message that failed can be retried', status: msg.status });
    }
    if (msg.isTemplate) return reply.code(422).send({ code: 'template_retry', error: 'Template messages cannot be retried here. Send the template again.' });
    const target = await loadTarget(msg.conversationId, reply);
    if (!target) return;
    if (provider.enforcesServiceWindow !== false && !serviceWindow(target.lastInboundAt).open) {
      return reply.code(409).send({ code: 'window_closed', error: 'The 24-hour reply window is closed, so this message can no longer be sent.', canUseTemplate: await templatesEnabled() });
    }
    const began = await outbound.beginRetry(msg.messageId);
    if (!began) return reply.code(409).send({ code: 'already_retrying', error: 'This message is already being sent' });
    return deliver(request, reply, target, msg.messageId, () => provider.sendText({ businessNumberId: target.providerNumberId, to: addressOf(target), text: msg.body, clientMessageId: began.clientRef }), 'message.retried');
  });

  app.get('/settings/templates', { preHandler: requireAuth }, async () => ({ enabled: await templatesEnabled() }));

  app.put('/settings/templates', { preHandler: requireRole('admin') }, async (request, reply) => {
    const body = settingBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'Send {"enabled": true} or {"enabled": false}' });
    await outbound.setSetting(TEMPLATES_KEY, body.data.enabled);
    await audit(stores, {
      actorUserId: currentUser(request).id,
      action: 'settings.templates',
      details: { enabled: body.data.enabled },
    });
    return { enabled: body.data.enabled };
  });
}
