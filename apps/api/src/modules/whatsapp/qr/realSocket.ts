import makeWASocket, { Browsers, downloadMediaMessage, makeCacheableSignalKeyStore } from '@whiskeysockets/baileys';
import type { SocketFactory } from './manager.js';

type ILogger = NonNullable<Parameters<typeof makeWASocket>[0]['logger']>;

/** Baileys is chatty. We only pass warnings and errors on. */
export function makeBaileysLogger(log: (level: 'warn' | 'error', info: unknown, msg?: string) => void): ILogger {
  const logger: ILogger = {
    level: 'warn',
    child: () => logger,
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: (obj, msg) => log('warn', obj, msg),
    error: (obj, msg) => log('error', obj, msg),
  };
  return logger;
}

/** Builds the real WhatsApp connection, the same kind WhatsApp Web uses. */
export function createRealSocketFactory(logger: ILogger): SocketFactory {
  return (state) => {
    const sock = makeWASocket({
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
      browser: Browsers.macOS('Desktop'),
      logger,
      syncFullHistory: true, // ask for as much past chat history as WhatsApp will give
      markOnlineOnConnect: false, // so the phones keep getting their normal notifications
      generateHighQualityLinkPreview: false,
      getMessage: async () => undefined,
    });
    return {
      ev: sock.ev,
      get user() {
        return sock.user;
      },
      sendMessage: (jid, content, opts) => sock.sendMessage(jid, content, opts),
      readMessages: (keys) => sock.readMessages(keys),
      logout: (msg) => sock.logout(msg),
      end: (err) => sock.end(err),
      lidToPhone: (lid) => sock.signalRepository.lidMapping.getPNForLID(lid),
      downloadMedia: async (msg) =>
        (await downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage })) as Buffer,
    };
  };
}
