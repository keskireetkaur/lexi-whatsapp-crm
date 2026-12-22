import Fastify from 'fastify';
import type { Config } from './config.js';
import type { Pool } from './db/pool.js';
import { installAuth } from './modules/auth/guards.js';
import { createPgStores } from './modules/auth/pgStores.js';
import { authRoutes } from './modules/auth/routes.js';
import type { Stores } from './modules/auth/store.js';
import { createPgIngestStore } from './modules/ingest/pgIngestStore.js';
import { customerRoutes } from './modules/customers/routes.js';
import { createPgCustomerStore } from './modules/customers/pgCustomerStore.js';
import type { CustomerStore } from './modules/customers/store.js';
import { conversationRoutes } from './modules/conversations/routes.js';
import { createPgConversationStore } from './modules/conversations/pgConversationStore.js';
import type { ConversationStore } from './modules/conversations/store.js';
import { clientRoutes } from './modules/clients/routes.js';
import { createPgClientStore } from './modules/clients/pgClientStore.js';
import type { ClientStore } from './modules/clients/store.js';
import { installHardening } from './modules/security/hardening.js';
import { noteRoutes } from './modules/notes/routes.js';
import { usernameRoutes } from './modules/usernames/routes.js';
import { createPgUsernameStore } from './modules/usernames/pgUsernameStore.js';
import type { UsernameStore } from './modules/usernames/store.js';
import { createPgNotesStore } from './modules/notes/pgNotesStore.js';
import type { NotesStore } from './modules/notes/store.js';
import { notificationRoutes } from './modules/notifications/routes.js';
import { createPgNotificationStore } from './modules/notifications/pgNotificationStore.js';
import type { NotificationStore } from './modules/notifications/store.js';
import { presenceRoutes } from './modules/presence/routes.js';
import { TypingTracker } from './modules/presence/typing.js';
import { priorityRoutes } from './modules/priority/routes.js';
import { createPgPriorityStore } from './modules/priority/pgPriorityStore.js';
import { recomputePriorities } from './modules/priority/service.js';
import type { PriorityStore } from './modules/priority/store.js';
import { followUpRoutes } from './modules/followups/routes.js';
import { createPgFollowUpStore } from './modules/followups/pgFollowUpStore.js';
import type { FollowUpStore } from './modules/followups/store.js';
import { alertRoutes } from './modules/alerts/routes.js';
import { createPgAlertStore } from './modules/alerts/pgAlertStore.js';
import type { AlertStore } from './modules/alerts/store.js';
import { devRoutes } from './modules/dev/routes.js';
import { numberRoutes } from './modules/numbers/routes.js';
import { createPgNumberStore } from './modules/numbers/pgNumberStore.js';
import type { NumberStore } from './modules/numbers/store.js';
import { uiRoutes } from './modules/ui/routes.js';
import { outboundRoutes } from './modules/outbound/routes.js';
import { createPgOutboundStore } from './modules/outbound/pgOutboundStore.js';
import type { OutboundStore } from './modules/outbound/store.js';
import type { WhatsAppProvider } from './modules/whatsapp/types.js';
import type { ConnectionManager } from './modules/whatsapp/qr/manager.js';
import { qrRoutes } from './modules/whatsapp/qr/routes.js';
import { ingestRoutes } from './modules/ingest/routes.js';
import type { IngestStore } from './modules/ingest/store.js';
import { healthRoutes } from './modules/health/routes.js';
import { userRoutes } from './modules/users/routes.js';
import { createPgWebhookEventStore, type WebhookEventStore } from './modules/whatsapp/eventStore.js';
import { createProvider } from './modules/whatsapp/index.js';
import { webhookRoutes } from './modules/whatsapp/webhookRoutes.js';

export interface AppDeps {
  pool?: Pool;
  /** Tests pass in-memory stores here instead of a database pool. */
  stores?: Stores;
  webhookEvents?: WebhookEventStore;
  ingest?: IngestStore;
  outbound?: OutboundStore;
  numbers?: NumberStore;
  conversations?: ConversationStore;
  customers?: CustomerStore;
  /** Client assignment and linked WhatsApp numbers. */
  clients?: ClientStore;
  /** Unanswered-message alert levels. */
  alerts?: AlertStore;
  followUps?: FollowUpStore;
  priority?: PriorityStore;
  /** In-app notifications for employees. */
  notifications?: NotificationStore;
  /** Internal comments, @mentions and message flags. */
  notes?: NotesStore;
  usernames?: UsernameStore;
  /** Tests pass a fake provider here. For QR-linked numbers, src/index.ts passes the one real provider. */
  provider?: WhatsAppProvider;
  /** Present only for QR-linked numbers (WHATSAPP_PROVIDER=baileys). */
  waManager?: ConnectionManager;
}

export function buildApp(config: Config, deps: AppDeps = {}) {
  const app = Fastify({
    trustProxy: config.TRUST_PROXY,
    logger:
      config.NODE_ENV === 'test'
        ? false
        : { level: config.LOG_LEVEL, redact: ['req.headers.authorization', 'req.headers.cookie'] },
  });

  const stores = deps.stores ?? (deps.pool ? createPgStores(deps.pool) : undefined);
  const webhookEvents =
    deps.webhookEvents ?? (deps.pool ? createPgWebhookEventStore(deps.pool) : undefined);

  const provider = deps.provider ?? createProvider(config);
  const outbound = deps.outbound ?? (deps.pool ? createPgOutboundStore(deps.pool) : undefined);
  const numbers = deps.numbers ?? (deps.pool ? createPgNumberStore(deps.pool) : undefined);
  const conversations = deps.conversations ?? (deps.pool ? createPgConversationStore(deps.pool) : undefined);
  const customers = deps.customers ?? (deps.pool ? createPgCustomerStore(deps.pool) : undefined);
  const clients = deps.clients ?? (deps.pool ? createPgClientStore(deps.pool) : undefined);
  const notifications = deps.notifications ?? (deps.pool ? createPgNotificationStore(deps.pool) : undefined);
  const notes = deps.notes ?? (deps.pool ? createPgNotesStore(deps.pool) : undefined);
  const usernames = deps.usernames ?? (deps.pool ? createPgUsernameStore(deps.pool) : undefined);
  const priority = deps.priority ?? (deps.pool ? createPgPriorityStore(deps.pool) : undefined);
  const followUps = deps.followUps ?? (deps.pool ? createPgFollowUpStore(deps.pool) : undefined);
  const alerts = deps.alerts ?? (deps.pool ? createPgAlertStore(deps.pool) : undefined);
  const ingest = deps.ingest ?? (deps.pool ? createPgIngestStore(deps.pool) : undefined);

  installHardening(app, config);
  app.register(healthRoutes, { pool: deps.pool });

  if (stores) {
    installAuth(app, stores); // must come before the routes that use it
    app.register(authRoutes, { config, stores });
    app.register(userRoutes, { stores });
  }

  if (webhookEvents && provider.name !== 'baileys') {
    app.register(webhookRoutes, { config, provider, events: webhookEvents });
  }
  if (ingest && stores) {
    app.register(ingestRoutes, { ingest, provider });
  }
  if (outbound && stores) {
    app.register(outboundRoutes, { outbound, provider, stores });
  }
  if (numbers && stores) {
    app.register(numberRoutes, { numbers, provider, stores, config, manager: deps.waManager });
  }
  if (conversations && stores) {
    app.register(conversationRoutes, { conversations, stores, alwaysOpen: provider.enforcesServiceWindow === false });
  }
  if (customers && stores) {
    app.register(customerRoutes, { customers, stores });
  }
  if (clients && stores) {
    app.register(clientRoutes, {
      clients,
      stores,
      // Tell the employee when a client is assigned to them.
      onAssigned: notifications
        ? async (i) => void (await notifications.create({ userId: i.assigneeId, type: 'assignment', title: `${i.byName} assigned a client to you`, body: i.customerName ?? 'A client', link: `customer:${i.customerId}` }))
        : undefined,
    });
  }
  if (followUps && notifications && stores) {
    app.register(followUpRoutes, { followUps, stores, notifications, recompute: priority ? (id) => recomputePriorities(priority, [id]).then(() => undefined) : undefined });
  }
  app.register(presenceRoutes, { typing: new TypingTracker() });
  if (priority && stores) {
    app.register(priorityRoutes, { priority, stores });
  }
  if (alerts && stores) {
    app.register(alertRoutes, { alerts, stores });
  }
  if (notifications && stores) {
    app.register(notificationRoutes, { notifications });
  }
  if (notes && notifications && stores) {
    app.register(noteRoutes, { notes, stores, notifications, usernames });
    if (usernames) app.register(usernameRoutes, { usernames, stores });
  }
  if (deps.waManager && stores) {
    app.register(qrRoutes, { manager: deps.waManager, stores });
  }
  // Demo tools: only with the fake provider, never in production.
  if (provider.name === 'mock' && config.NODE_ENV !== 'production' && conversations && outbound && stores) {
    app.register(devRoutes, { config, conversations, outbound });
  }
  app.register(uiRoutes, { provider: provider.name });
  // Later batches register: statuses and media (1.3), sending (1.4), inbox API (2.x), ...

  return app;
}
