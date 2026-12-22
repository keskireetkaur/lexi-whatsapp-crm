import { describe, expect, it } from 'vitest';
import { TEST_PASSWORD, cookieFrom, loginAs, setupTestApp } from '../../testing/helpers.js';

describe('auth routes', () => {
  it('logs in, sets a protected cookie, and never returns the password hash', async () => {
    const { app, addUser } = await setupTestApp();
    await addUser('admin@lexi.test', 'admin');
    const res = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: 'ADMIN@lexi.test', password: TEST_PASSWORD },
    });
    expect(res.statusCode).toBe(200);
    expect(String(res.headers['set-cookie'])).toContain('HttpOnly');
    expect(res.json().user.email).toBe('admin@lexi.test');
    expect(res.body).not.toContain('passwordHash');
    expect(res.body).not.toContain('scrypt');
  });

  it('gives the same error for a wrong password and an unknown email', async () => {
    const { app, addUser } = await setupTestApp();
    await addUser('a@lexi.test', 'agent');
    const wrong = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'a@lexi.test', password: 'nope-nope-nope' } });
    const unknown = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'x@lexi.test', password: 'nope-nope-nope' } });
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(wrong.json().error).toBe(unknown.json().error);
  });

  it('protects /auth/me and allows it with a valid session', async () => {
    const { app, addUser } = await setupTestApp();
    await addUser('a@lexi.test', 'agent');
    expect((await app.inject({ method: 'GET', url: '/auth/me' })).statusCode).toBe(401);
    const cookie = await loginAs(app, 'a@lexi.test');
    const me = await app.inject({ method: 'GET', url: '/auth/me', headers: { cookie } });
    expect(me.statusCode).toBe(200);
    expect(me.json().user.role).toBe('agent');
  });

  it('logout ends the session', async () => {
    const { app, addUser } = await setupTestApp();
    await addUser('a@lexi.test', 'agent');
    const cookie = await loginAs(app, 'a@lexi.test');
    await app.inject({ method: 'POST', url: '/auth/logout', headers: { cookie } });
    expect((await app.inject({ method: 'GET', url: '/auth/me', headers: { cookie } })).statusCode).toBe(401);
  });

  it('does not let a deactivated user log in', async () => {
    const { app, stores, addUser } = await setupTestApp();
    const user = await addUser('a@lexi.test', 'agent');
    await stores.users.update(user.id, { isActive: false });
    const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'a@lexi.test', password: TEST_PASSWORD } });
    expect(res.statusCode).toBe(401);
  });

  it('blocks an email after 5 failed attempts', async () => {
    const { app, addUser } = await setupTestApp();
    await addUser('a@lexi.test', 'agent');
    for (let i = 0; i < 5; i++) {
      await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'a@lexi.test', password: 'wrong-wrong-wrong' } });
    }
    const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'a@lexi.test', password: TEST_PASSWORD } });
    expect(res.statusCode).toBe(429);
  });

  it('changes password, logs out old sessions, and keeps this device logged in', async () => {
    const { app, addUser } = await setupTestApp();
    await addUser('a@lexi.test', 'agent');
    const oldCookie = await loginAs(app, 'a@lexi.test');
    const res = await app.inject({
      method: 'POST',
      url: '/auth/change-password',
      headers: { cookie: oldCookie },
      payload: { currentPassword: TEST_PASSWORD, newPassword: 'a-brand-new-password' },
    });
    expect(res.statusCode).toBe(200);
    const newCookie = cookieFrom(res);
    expect((await app.inject({ method: 'GET', url: '/auth/me', headers: { cookie: oldCookie } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/auth/me', headers: { cookie: newCookie } })).statusCode).toBe(200);
    const oldLogin = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'a@lexi.test', password: TEST_PASSWORD } });
    expect(oldLogin.statusCode).toBe(401);
  });

  it('writes login events to the audit log', async () => {
    const { app, stores, addUser } = await setupTestApp();
    await addUser('a@lexi.test', 'agent');
    await loginAs(app, 'a@lexi.test');
    expect(stores.auditLog.some((e) => e.action === 'login')).toBe(true);
  });
});
