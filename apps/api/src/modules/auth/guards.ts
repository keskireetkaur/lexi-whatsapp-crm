import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { SESSION_COOKIE, parseCookies } from './cookies.js';
import type { Role, Stores, UserRecord } from './store.js';
import { hashToken } from './tokens.js';

declare module 'fastify' {
  interface FastifyRequest {
    user: UserRecord | null;
  }
}

/** Adds request.user (or null) to every request. Call this BEFORE registering routes. */
export function installAuth(app: FastifyInstance, stores: Stores): void {
  app.decorateRequest('user', null);
  app.addHook('onRequest', async (request) => {
    const token = parseCookies(request.headers.cookie)[SESSION_COOKIE];
    if (!token) return;
    request.user = await stores.sessions.findUserByTokenHash(hashToken(token));
  });
}

export async function requireAuth(request: FastifyRequest, reply: FastifyReply) {
  if (!request.user) {
    return reply.code(401).send({ error: 'Not logged in' });
  }
}

export function requireRole(...roles: Role[]) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) return reply.code(401).send({ error: 'Not logged in' });
    if (!roles.includes(request.user.role)) {
      return reply.code(403).send({ error: 'You do not have permission to do this' });
    }
  };
}

/** For handlers behind requireAuth / requireRole. */
export function currentUser(request: FastifyRequest): UserRecord {
  if (!request.user) throw new Error('currentUser called on an unauthenticated request');
  return request.user;
}

export function publicUser(u: UserRecord) {
  return { id: u.id, email: u.email, name: u.name, role: u.role, isActive: u.isActive };
}
