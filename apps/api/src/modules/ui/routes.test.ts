import { describe, expect, it } from 'vitest';
import { setupTestApp } from '../../testing/helpers.js';

describe('web screen', () => {
  it('serves the page with strict security headers, no login needed to load it', async () => {
    const { app } = await setupTestApp();
    const res = await app.inject({ method: 'GET', url: '/app' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(res.headers['content-security-policy']).toContain("default-src 'self'");
    expect(res.body).toContain('Lexi WhatsApp CRM');
  });

  it('sends / to the screen', async () => {
    const { app } = await setupTestApp();
    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/app');
  });

  it('keeps system info behind login', async () => {
    const { app } = await setupTestApp();
    expect((await app.inject({ method: 'GET', url: '/system/info' })).statusCode).toBe(401);
  });
});
