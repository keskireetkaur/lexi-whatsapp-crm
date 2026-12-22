import { describe, expect, it } from 'vitest';
import { TEST_PASSWORD, loginAs, setupTestApp } from '../../testing/helpers.js';

const newUser = { email: 'new@lexi.test', name: 'New Person', role: 'agent', password: 'a-good-password-1' };

describe('user management', () => {
  it('lets an admin create an agent who can then log in', async () => {
    const { app, addUser } = await setupTestApp();
    await addUser('admin@lexi.test', 'admin');
    const cookie = await loginAs(app, 'admin@lexi.test');
    const res = await app.inject({ method: 'POST', url: '/users', headers: { cookie }, payload: newUser });
    expect(res.statusCode).toBe(201);
    expect(res.body).not.toContain('passwordHash');
    const login = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: newUser.email, password: newUser.password } });
    expect(login.statusCode).toBe(200);
  });

  it('refuses agents and anonymous users', async () => {
    const { app, addUser } = await setupTestApp();
    await addUser('agent@lexi.test', 'agent');
    const cookie = await loginAs(app, 'agent@lexi.test');
    expect((await app.inject({ method: 'POST', url: '/users', headers: { cookie }, payload: newUser })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/users', payload: newUser })).statusCode).toBe(401);
  });

  it('rejects duplicate emails and weak passwords', async () => {
    const { app, addUser } = await setupTestApp();
    await addUser('admin@lexi.test', 'admin');
    const cookie = await loginAs(app, 'admin@lexi.test');
    await app.inject({ method: 'POST', url: '/users', headers: { cookie }, payload: newUser });
    expect((await app.inject({ method: 'POST', url: '/users', headers: { cookie }, payload: newUser })).statusCode).toBe(409);
    const weak = await app.inject({ method: 'POST', url: '/users', headers: { cookie }, payload: { ...newUser, email: 'w@lexi.test', password: 'short' } });
    expect(weak.statusCode).toBe(400);
  });

  it('lets managers view the user list but not create users', async () => {
    const { app, addUser } = await setupTestApp();
    await addUser('manager@lexi.test', 'manager');
    const cookie = await loginAs(app, 'manager@lexi.test');
    expect((await app.inject({ method: 'GET', url: '/users', headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/users', headers: { cookie }, payload: newUser })).statusCode).toBe(403);
  });

  it('never removes the last active admin', async () => {
    const { app, addUser } = await setupTestApp();
    const admin = await addUser('admin@lexi.test', 'admin');
    const cookie = await loginAs(app, 'admin@lexi.test');
    const demote = await app.inject({ method: 'PATCH', url: `/users/${admin.id}`, headers: { cookie }, payload: { role: 'agent' } });
    expect(demote.statusCode).toBe(400);
    const deactivate = await app.inject({ method: 'PATCH', url: `/users/${admin.id}`, headers: { cookie }, payload: { isActive: false } });
    expect(deactivate.statusCode).toBe(400);
  });

  it('allows demoting another admin when one remains', async () => {
    const { app, addUser } = await setupTestApp();
    await addUser('admin@lexi.test', 'admin');
    const second = await addUser('admin2@lexi.test', 'admin');
    const cookie = await loginAs(app, 'admin@lexi.test');
    const res = await app.inject({ method: 'PATCH', url: `/users/${second.id}`, headers: { cookie }, payload: { role: 'manager' } });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.role).toBe('manager');
  });

  it('logs out a user immediately when they are deactivated', async () => {
    const { app, addUser } = await setupTestApp();
    await addUser('admin@lexi.test', 'admin');
    const agent = await addUser('agent@lexi.test', 'agent');
    const adminCookie = await loginAs(app, 'admin@lexi.test');
    const agentCookie = await loginAs(app, 'agent@lexi.test');
    expect((await app.inject({ method: 'GET', url: '/auth/me', headers: { cookie: agentCookie } })).statusCode).toBe(200);
    await app.inject({ method: 'PATCH', url: `/users/${agent.id}`, headers: { cookie: adminCookie }, payload: { isActive: false } });
    expect((await app.inject({ method: 'GET', url: '/auth/me', headers: { cookie: agentCookie } })).statusCode).toBe(401);
  });

  it('lets an admin reset a password', async () => {
    const { app, addUser } = await setupTestApp();
    await addUser('admin@lexi.test', 'admin');
    const agent = await addUser('agent@lexi.test', 'agent');
    const cookie = await loginAs(app, 'admin@lexi.test');
    const res = await app.inject({ method: 'POST', url: `/users/${agent.id}/reset-password`, headers: { cookie }, payload: { password: 'reset-password-123' } });
    expect(res.statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'agent@lexi.test', password: TEST_PASSWORD } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'agent@lexi.test', password: 'reset-password-123' } })).statusCode).toBe(200);
  });

  it('rejects a malformed user id', async () => {
    const { app, addUser } = await setupTestApp();
    await addUser('admin@lexi.test', 'admin');
    const cookie = await loginAs(app, 'admin@lexi.test');
    const res = await app.inject({ method: 'PATCH', url: '/users/not-a-uuid', headers: { cookie }, payload: { name: 'x' } });
    expect(res.statusCode).toBe(400);
  });
});
