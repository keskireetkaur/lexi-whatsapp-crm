import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Config } from '../../config.js';
import { audit } from '../audit/audit.js';
import { SESSION_COOKIE, clearSessionCookie, parseCookies, sessionCookie } from './cookies.js';
import { currentUser, publicUser, requireAuth } from './guards.js';
import { LoginLimiter } from './loginLimiter.js';
import { checkPasswordPolicy, dummyHash, hashPassword, verifyPassword } from './password.js';
import type { Stores } from './store.js';
import { SESSION_TTL_SECONDS, generateToken, hashToken } from './tokens.js';

export interface AuthDeps {
  config: Config;
  stores: Stores;
  limiter?: LoginLimiter;
}

const loginBody = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(200),
});

const changePasswordBody = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: z.string().max(200),
});

export async function authRoutes(app: FastifyInstance, deps: AuthDeps): Promise<void> {
  const { config, stores } = deps;
  const limiter = deps.limiter ?? new LoginLimiter();
  const secure = config.NODE_ENV === 'production';

  async function startSession(userId: string, reply: import('fastify').FastifyReply) {
    const token = generateToken();
    const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000);
    await stores.sessions.create(userId, hashToken(token), expiresAt);
    reply.header('Set-Cookie', sessionCookie(token, SESSION_TTL_SECONDS, secure));
  }

  app.post('/auth/login', async (request, reply) => {
    const parsed = loginBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'A valid email and a password are required' });
    }
    const email = parsed.data.email.toLowerCase();
    const key = `${request.ip}|${email}`;
    if (limiter.isBlocked(key)) {
      return reply.code(429).send({ error: 'Too many failed attempts. Try again in 15 minutes.' });
    }

    const user = await stores.users.findByEmail(email);
    const hash = user?.passwordHash ?? (await dummyHash());
    const passwordOk = await verifyPassword(parsed.data.password, hash);

    if (!user || !user.isActive || !passwordOk) {
      limiter.recordFailure(key);
      await audit(stores, { actorUserId: null, action: 'login_failed', details: { email } });
      return reply.code(401).send({ error: 'Invalid email or password' });
    }

    limiter.reset(key);
    await startSession(user.id, reply);
    await audit(stores, { actorUserId: user.id, action: 'login' });
    return { user: publicUser(user) };
  });

  app.post('/auth/logout', async (request, reply) => {
    const token = parseCookies(request.headers.cookie)[SESSION_COOKIE];
    if (token) await stores.sessions.delete(hashToken(token));
    if (request.user) await audit(stores, { actorUserId: request.user.id, action: 'logout' });
    reply.header('Set-Cookie', clearSessionCookie(secure));
    return { ok: true };
  });

  app.get('/auth/me', { preHandler: requireAuth }, async (request) => {
    return { user: publicUser(currentUser(request)) };
  });

  app.post('/auth/change-password', { preHandler: requireAuth }, async (request, reply) => {
    const parsed = changePasswordBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Current password and new password are required' });
    }
    const policyError = checkPasswordPolicy(parsed.data.newPassword);
    if (policyError) return reply.code(400).send({ error: policyError });

    const me = currentUser(request);
    const record = await stores.users.findByEmail(me.email);
    if (!record || !(await verifyPassword(parsed.data.currentPassword, record.passwordHash))) {
      return reply.code(400).send({ error: 'Current password is incorrect' });
    }

    await stores.users.setPassword(me.id, await hashPassword(parsed.data.newPassword));
    // Log out everywhere else, then keep this device logged in with a fresh session.
    await stores.sessions.deleteAllForUser(me.id);
    await startSession(me.id, reply);
    await audit(stores, { actorUserId: me.id, action: 'password_changed', entityType: 'user', entityId: me.id });
    return { ok: true };
  });
}
