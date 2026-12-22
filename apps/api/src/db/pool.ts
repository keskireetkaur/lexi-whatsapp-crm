import pg from 'pg';
import type { Config } from '../config.js';

export type Pool = pg.Pool;

export function createPool(config: Config): Pool {
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 10 });
  // Hosted databases can drop idle connections. Log it instead of crashing the app.
  pool.on('error', (err) => {
    console.error('Idle database connection error:', err.message);
  });
  return pool;
}
