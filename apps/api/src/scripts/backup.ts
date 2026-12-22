// Saves a full copy of the database (and the downloaded media files) into ./backups. Never deletes or changes anything.
// Needs the PostgreSQL command-line tools (pg_dump). Run: npm run backup
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const url = process.env.DATABASE_URL;
if (!url) { console.error('DATABASE_URL is not set. Run this with: npm run backup'); process.exit(1); }

const d = new Date();
const two = (n: number) => String(n).padStart(2, '0');
const stamp = `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`; // local time
const dir = process.env.BACKUP_DIR || './backups';
mkdirSync(dir, { recursive: true });
const file = join(dir, `lexi-${stamp}.dump`);

const r = spawnSync('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', `--file=${file}`, `--dbname=${url}`], { stdio: ['ignore', 'inherit', 'inherit'] });
if (r.error && (r.error as NodeJS.ErrnoException).code === 'ENOENT') {
  console.error('pg_dump was not found. Install the PostgreSQL tools (https://www.postgresql.org/download/), then try again.\nIf your database is on Neon you can also use its built-in backups and restore (see LAUNCH.md).');
  process.exit(1);
}
if (r.status !== 0) { console.error('The backup failed. Nothing was changed. See the message above.'); process.exit(r.status ?? 1); }
console.log(`Database saved: ${file} (${Math.round(statSync(file).size / 1024)} KB)`);

const media = process.env.MEDIA_DIR || './data/media';
if (existsSync(media)) {
  const out = join(dir, `lexi-${stamp}-media`);
  cpSync(media, out, { recursive: true });
  console.log(`Media files copied: ${out}`);
}
console.log('Keep this file somewhere safe, away from this computer. Restoring is described in LAUNCH.md.');
