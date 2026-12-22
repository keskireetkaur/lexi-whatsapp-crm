import { readdir } from 'node:fs/promises';

/** Migration files look like 001_init.sql, 002_seed_defaults.sql, ... */
export const MIGRATION_NAME = /^\d{3}_[a-z0-9_]+\.sql$/;

export async function listMigrationFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir);
  const files = entries.filter((f) => f.endsWith('.sql')).sort();
  for (const f of files) {
    if (!MIGRATION_NAME.test(f)) {
      throw new Error(`Bad migration file name: ${f} (expected something like 003_add_thing.sql)`);
    }
  }
  return files;
}
