import type { Config } from '../../config.js';
import { MetaCloudProvider } from './metaProvider.js';
import { MockProvider } from './mockProvider.js';
import type { WhatsAppProvider } from './types.js';

export type * from './types.js';

export function createProvider(config: Config): WhatsAppProvider {
  switch (config.WHATSAPP_PROVIDER) {
    case 'mock':
      return new MockProvider(config.WHATSAPP_APP_SECRET);
    case 'baileys':
      // This provider owns live connections, so there must be exactly one. src/index.ts creates it.
      throw new Error('The QR (baileys) provider is created in src/index.ts and passed to buildApp');
    case 'meta':
      return new MetaCloudProvider({
        appSecret: config.WHATSAPP_APP_SECRET,
        accessToken: config.WHATSAPP_ACCESS_TOKEN!, // config validation guarantees it
        graphVersion: config.WHATSAPP_GRAPH_VERSION,
      });
  }
}
