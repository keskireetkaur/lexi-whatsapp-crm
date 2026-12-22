import { describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { loadConfig } from '../../config.js';
import { RequestLimiter, launchWarnings } from './hardening.js';

const base = { DATABASE_URL: 'postgresql://u:p@localhost:5432/db', NODE_ENV: 'test' };

describe('security headers', () => {
  it('are on every response, including errors', async () => {
    const app = buildApp(loadConfig(base));
    for (const url of ['/health', '/nope']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
      expect(res.headers['strict-transport-security']).toBeUndefined();
    }
    await app.close();
  });
  it('turn on strict transport security in production only', async () => {
    const app = buildApp(loadConfig({ ...base, NODE_ENV: 'production', WHATSAPP_APP_SECRET: 'real-secret-1234', WHATSAPP_VERIFY_TOKEN: 'real-token-1234' }));
    expect((await app.inject({ method: 'GET', url: '/health' })).headers['strict-transport-security']).toContain('max-age');
    await app.close();
  });
});

describe('request limit', () => {
  it('counts per window and resets', () => {
    let t = 0;
    const l = new RequestLimiter(3, () => t);
    expect([l.hit('a'), l.hit('a'), l.hit('a')]).toEqual([0, 0, 0]);
    expect(l.hit('a')).toBeGreaterThan(0);
    expect(l.hit('b')).toBe(0);
    t = 61_000;
    expect(l.hit('a')).toBe(0);
  });
  it('answers 429 with Retry-After past the limit, but never for health or webhooks', async () => {
    const app = buildApp(loadConfig({ ...base, RATE_LIMIT_PER_MIN: '3' }));
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await app.inject({ method: 'GET', url: '/api-probe' })).statusCode);
    expect(codes).toEqual([404, 404, 404, 429, 429]);
    const blocked = await app.inject({ method: 'GET', url: '/api-probe' });
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    for (let i = 0; i < 10; i++) expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/webhooks/whatsapp' })).statusCode).not.toBe(429);
    await app.close();
  });
  it('can be switched off', async () => {
    const app = buildApp(loadConfig({ ...base, RATE_LIMIT_PER_MIN: '0' }));
    for (let i = 0; i < 20; i++) expect((await app.inject({ method: 'GET', url: '/api-probe' })).statusCode).toBe(404);
    await app.close();
  });
});

describe('launchWarnings', () => {
  it('flags risky production settings and is quiet when all is well', () => {
    const risky = launchWarnings(loadConfig({ ...base, NODE_ENV: 'production', WHATSAPP_APP_SECRET: 'real-secret-1234', WHATSAPP_VERIFY_TOKEN: 'real-token-1234', DATABASE_URL: 'postgresql://u:p@localhost:5432/db' }));
    expect(risky.join(' ')).toMatch(/mock/);
    expect(risky.join(' ')).toMatch(/TRUST_PROXY/);
    expect(risky.join(' ')).toMatch(/this machine/);
    const good = launchWarnings(loadConfig({ NODE_ENV: 'production', DATABASE_URL: 'postgresql://u:p@db.neon.tech/x', WHATSAPP_PROVIDER: 'baileys', SESSION_ENCRYPTION_KEY: 'a'.repeat(64), WHATSAPP_APP_SECRET: 'real-secret-1234', WHATSAPP_VERIFY_TOKEN: 'real-token-1234', TRUST_PROXY: 'true' }));
    expect(good).toEqual([]);
  });
});
