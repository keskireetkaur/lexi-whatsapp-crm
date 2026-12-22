import type { FastifyInstance } from 'fastify';
import type { Pool } from '../../db/pool.js';

export async function healthRoutes(app: FastifyInstance, opts: { pool?: Pool }): Promise<void> {
  app.get('/health', async () => ({
    status: 'ok',
    uptimeSeconds: Math.round(process.uptime()),
    time: new Date().toISOString(),
  }));

  const pool = opts.pool;
  if (pool) {
    app.get('/health/db', async (_req, reply) => {
      try {
        await pool.query('SELECT 1');
        return { status: 'ok' };
      } catch (err) {
        app.log.error(err);
        reply.code(503);
        return { status: 'error', message: 'Database unreachable' };
      }
    });
  }
}
