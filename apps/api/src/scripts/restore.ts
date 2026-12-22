// Restores a backup into a NEW, EMPTY database. It refuses to touch a database that already has tables,
// so it can never overwrite live data. Run: npm run restore -- <backup-file> <empty-database-url>
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import pg from 'pg';

const [file, target] = process.argv.slice(2);
if (!file || !target) { console.error('Usage: npm run restore -- <backup-file.dump> <url-of-a-new-empty-database>'); process.exit(1); }
if (!existsSync(file)) { console.error(`Backup file not found: ${file}`); process.exit(1); }
if (target === process.env.DATABASE_URL) { console.error('That is your live database. Restore into a new, empty one instead.'); process.exit(1); }

const pool = new pg.Pool({ connectionString: target, max: 1 });
try {
  const n = Number((await pool.query("SELECT count(*) AS n FROM information_schema.tables WHERE table_schema = 'public'")).rows[0].n);
  if (n > 0) { console.error(`The target database already has ${n} tables. Create a new empty database and use that. Nothing was changed.`); process.exit(1); }
} finally { await pool.end(); }

const r = spawnSync('pg_restore', ['--no-owner', '--no-privileges', '--exit-on-error', `--dbname=${target}`, file], { stdio: ['ignore', 'inherit', 'inherit'] });
if (r.error && (r.error as NodeJS.ErrnoException).code === 'ENOENT') { console.error('pg_restore was not found. Install the PostgreSQL tools, then try again.'); process.exit(1); }
if (r.status !== 0) { console.error('The restore failed part-way. Drop that target database and try again with a fresh one.'); process.exit(r.status ?? 1); }

const check = new pg.Pool({ connectionString: target, max: 1 });
try {
  for (const t of ['users', 'customers', 'conversations', 'messages', 'business_numbers']) {
    console.log(`${t}: ${(await check.query(`SELECT count(*) AS n FROM ${t}`)).rows[0].n} rows`);
  }
} finally { await check.end(); }
console.log('Restore finished. To use it, point DATABASE_URL in apps/api/.env at this database.');
