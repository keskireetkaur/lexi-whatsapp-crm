import { readFile } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { requireAuth } from '../auth/guards.js';

// apps/api/public/app.html, found relative to this file (works from src/ and from dist/).
const PAGE = new URL('../../../public/app.html', import.meta.url);

export async function uiRoutes(app: FastifyInstance, deps: { provider: string }): Promise<void> {
  let cached: string | undefined;

  app.get('/', async (_request, reply) => reply.redirect('/app'));

  app.get('/app', async (_request, reply) => {
    cached ??= await readFile(PAGE, 'utf8');
    return reply
      .header('content-type', 'text/html; charset=utf-8')
      .header(
        'content-security-policy',
        "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
      )
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'no-store')
      .send(cached);
  });

  // Lets the screen show a "demo mode" badge and the demo tools only when they apply.
  app.get('/system/info', { preHandler: requireAuth }, async () => ({
    provider: deps.provider,
    demoTools: deps.provider === 'mock',
  }));
}
