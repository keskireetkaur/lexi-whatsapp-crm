import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const DB = 'postgresql://u:p@localhost:5432/db';

describe('loadConfig', () => {
  it('applies defaults', () => {
    const c = loadConfig({ DATABASE_URL: DB });
    expect(c.PORT).toBe(3001);
    expect(c.WHATSAPP_PROVIDER).toBe('mock');
  });

  it('throws a readable error when DATABASE_URL is missing', () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
  });

  it('refuses to start in production with the development webhook secrets', () => {
    expect(() => loadConfig({ DATABASE_URL: DB, NODE_ENV: 'production' })).toThrow(/WHATSAPP_APP_SECRET/);
  });

  it('accepts real webhook secrets in production', () => {
    const c = loadConfig({
      DATABASE_URL: DB,
      NODE_ENV: 'production',
      WHATSAPP_APP_SECRET: 'a-real-secret-value',
      WHATSAPP_VERIFY_TOKEN: 'a-real-verify-token',
    });
    expect(c.NODE_ENV).toBe('production');
  });

  it('needs an access token and the real app secret to use the real WhatsApp connection', () => {
    expect(() => loadConfig({ DATABASE_URL: DB, WHATSAPP_PROVIDER: 'meta' })).toThrow(/WHATSAPP_ACCESS_TOKEN/);
    expect(() => loadConfig({ DATABASE_URL: DB, WHATSAPP_PROVIDER: 'meta', WHATSAPP_ACCESS_TOKEN: 'EAAB-token-1234' })).toThrow(/WHATSAPP_APP_SECRET/);
    const ok = loadConfig({
      DATABASE_URL: DB,
      WHATSAPP_PROVIDER: 'meta',
      WHATSAPP_ACCESS_TOKEN: 'EAAB-token-1234',
      WHATSAPP_APP_SECRET: 'a-real-app-secret',
    });
    expect(ok.WHATSAPP_GRAPH_VERSION).toBe('v23.0');
  });
});

describe('QR-linked numbers config', () => {
  const base = { NODE_ENV: 'test', DATABASE_URL: 'postgresql://u:p@localhost:5432/db', WHATSAPP_PROVIDER: 'baileys' };
  it('requires the encryption key', () => {
    expect(() => loadConfig(base)).toThrow(/SESSION_ENCRYPTION_KEY/);
  });
  it('rejects a malformed key and accepts a 64-character hex key', () => {
    expect(() => loadConfig({ ...base, SESSION_ENCRYPTION_KEY: 'abc' })).toThrow(/64 hex/);
    expect(loadConfig({ ...base, SESSION_ENCRYPTION_KEY: 'ab'.repeat(32) }).MEDIA_DIR).toBe('./data/media');
  });
});
