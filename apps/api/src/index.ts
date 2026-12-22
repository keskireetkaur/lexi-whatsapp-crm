import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { launchWarnings } from './modules/security/hardening.js';
import { createPgAlertStore } from './modules/alerts/pgAlertStore.js';
import { createPgFollowUpStore } from './modules/followups/pgFollowUpStore.js';
import { createPgPriorityStore } from './modules/priority/pgPriorityStore.js';
import { startPriorityJob } from './modules/priority/service.js';
import { startFollowUpJob } from './modules/followups/service.js';
import { startAlertJob } from './modules/alerts/service.js';
import { createPgStores } from './modules/auth/pgStores.js';
import { createPgNotificationStore } from './modules/notifications/pgNotificationStore.js';
import { createPgIngestStore } from './modules/ingest/pgIngestStore.js';
import { createEventHandler } from './modules/ingest/processor.js';
import { createPgNumberStore } from './modules/numbers/pgNumberStore.js';
import { createPgWebhookEventStore } from './modules/whatsapp/eventStore.js';
import { createProvider } from './modules/whatsapp/index.js';
import { parseEncryptionKey } from './modules/whatsapp/qr/crypto.js';
import { ConnectionManager } from './modules/whatsapp/qr/manager.js';
import { createPgSessionStore } from './modules/whatsapp/qr/pgSessionStore.js';
import { BaileysProvider } from './modules/whatsapp/qr/provider.js';
import { createRealSocketFactory, makeBaileysLogger } from './modules/whatsapp/qr/realSocket.js';
import { startWorker } from './modules/whatsapp/worker.js';

const config = loadConfig();
const pool = createPool(config);

// Two ways to reach WhatsApp:
//  - QR-linked numbers ("baileys"): a live connection per number, like WhatsApp Web.
//  - Meta's official API or the demo mock: messages arrive as webhooks, handled by the worker below.
let manager: ConnectionManager | undefined;
let logFn: (level: 'info' | 'warn' | 'error', info: Record<string, unknown>, msg: string) => void = () => undefined;
const provider =
  config.WHATSAPP_PROVIDER === 'baileys'
    ? (() => {
        manager = new ConnectionManager({
          sessions: createPgSessionStore(pool),
          numbers: createPgNumberStore(pool),
          ingest: createPgIngestStore(pool),
          encryptionKey: parseEncryptionKey(config.SESSION_ENCRYPTION_KEY!), // config validation guarantees it
          mediaDir: config.MEDIA_DIR,
          makeSocket: createRealSocketFactory(
            makeBaileysLogger((level, info, msg) => logFn(level, typeof info === 'object' && info ? (info as Record<string, unknown>) : { info }, msg ?? 'baileys')),
          ),
          log: (level, info, msg) => logFn(level, info, msg),
        });
        return new BaileysProvider(manager);
      })()
    : createProvider(config);

const app = buildApp(config, { pool, provider, waManager: manager });
logFn = (level, info, msg) => app.log[level](info, msg);
for (const w of launchWarnings(config)) app.log.warn(w);

// The background worker turns saved webhook events into customers, conversations and messages.
const worker =
  provider.name === 'baileys'
    ? null
    : startWorker(
        createPgWebhookEventStore(pool),
        createEventHandler(provider, createPgIngestStore(pool), { log: (info, msg) => app.log.info(info, msg) }),
        { onError: (event, err) => app.log.error({ eventId: event.id, err: (err as Error).message }, 'failed to process webhook event') },
      );

// Once a minute: finds customer messages nobody has answered and raises the three alert levels.
const stopAlerts = startAlertJob(
  { alerts: createPgAlertStore(pool), notifications: createPgNotificationStore(pool), users: createPgStores(pool).users },
  (msg, err) => app.log.error({ err: (err as Error | undefined)?.message }, msg),
);

const stopFollowUps = startFollowUpJob(
  { followUps: createPgFollowUpStore(pool), notifications: createPgNotificationStore(pool) },
  (msg, err) => app.log.error({ err: (err as Error | undefined)?.message }, msg),
);

const stopPriority = startPriorityJob(
  createPgPriorityStore(pool),
  (msg, err) => app.log.error({ err: (err as Error | undefined)?.message }, msg),
);

async function main() {
  try {
    await app.listen({ port: config.PORT, host: '0.0.0.0' });
    // Reconnect every number that was linked before. Failures are logged, never fatal.
    await manager?.startAll().catch((err) => app.log.error({ err: (err as Error).message }, 'could not restart WhatsApp connections'));
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    stopAlerts();
    stopFollowUps();
    stopPriority();
    await worker?.stop();
    await manager?.shutdown();
    await app.close();
    await pool.end();
    process.exit(0);
  });
}

void main();
