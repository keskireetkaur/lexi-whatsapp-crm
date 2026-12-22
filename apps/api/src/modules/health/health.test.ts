import { describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { loadConfig } from '../../config.js';
import type { Pool } from '../../db/pool.js';

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
});

describe('GET /health', () => {
  it('returns ok', async () => {
    const app = buildApp(config);
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('ok');
    await app.close();
  });
});

describe('GET /health/db', () => {
  it('returns ok when the database answers', async () => {
    const pool = { query: async () => ({ rows: [] }) } as unknown as Pool;
    const app = buildApp(config, { pool });
    const res = await app.inject({ method: 'GET', url: '/health/db' });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('returns 503 when the database is down', async () => {
    const pool = {
      query: async () => {
        throw new Error('down');
      },
    } as unknown as Pool;
    const app = buildApp(config, { pool });
    const res = await app.inject({ method: 'GET', url: '/health/db' });
    expect(res.statusCode).toBe(503);
    await app.close();
  });
});
